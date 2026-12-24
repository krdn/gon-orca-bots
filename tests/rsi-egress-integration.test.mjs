import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { parseProgramMarkdown } from "../src/rsi-program.mjs";
import { buildRunDigestFromDir, executeRsiRun, verifyRunDirectory } from "../src/rsi-runner.mjs";
import { createSandboxBackend } from "../src/sandbox-runtime.mjs";

function makeBaseProgramMd(mutationOverride) {
  const contract = {
    schemaVersion: "rsi-program/1",
    project: "egress-test-proj",
    objective: "무자격증명 Egress 통합 검증",
    scope: { allowedPatterns: ["^src/value\\.txt$"] },
    budget: { maxIterations: 1, minImprovement: 0.1 },
    mutation: mutationOverride,
    evaluation: {
      train: {
        subject: { argv: ["node", "{EVAL_DIR}/eval/subject.mjs"], timeoutMs: 10000 },
        scorer: { argv: ["node", "{EVAL_DIR}/eval/scorer.mjs", "{CAPTURE_FILE}"], timeoutMs: 10000 },
        parser: "json-stdout",
      },
      requireDeterministicGain: true,
    },
    frozen: { repoPaths: ["eval/subject.mjs", "eval/scorer.mjs"] },
  };
  return `# Test RSI Program\n\n\`\`\`json\n${JSON.stringify(contract, null, 2)}\n\`\`\`\n\n지시문 본문\n`;
}

test("rsi-egress-1. rsi-program: egress-gateway 스키마 검증, authRoBinds 상호배타 차단, secretEnv passEnv 차단, shared 보안 경고 기록", () => {
  // 1) 정상 egress-gateway 계약 파싱
  const validMd = makeBaseProgramMd({
    adapter: "agent-cli",
    argvTemplate: ["node", "-e", "console.log('RSI_NO_MORE_HYPOTHESES')"],
    network: "egress-gateway",
    egressPolicy: {
      routes: [
        {
          id: "llm",
          upstreamOrigin: "https://api.example.com",
          allowedMethods: ["POST"],
          allowedPathPrefixes: ["/v1/messages"],
          auth: { headerName: "x-api-key", secretEnv: "HOST_LLM_CRED" },
        },
      ],
    },
    routeEnvMap: { LLM_BASE_URL: "llm" },
  });
  const parsed = parseProgramMarkdown(validMd);
  assert.equal(parsed.contract.mutation.network, "egress-gateway");
  assert.deepEqual(parsed.contract.securityWarnings, []);
  assert.equal(parsed.contract.mutation.egressPolicy.routes.length, 1);

  // 2) egress-gateway + authRoBinds 상호배타 Fail-Closed 차단
  assert.throws(
    () =>
      parseProgramMarkdown(
        makeBaseProgramMd({
          adapter: "agent-cli",
          argvTemplate: ["node", "-e", "0"],
          network: "egress-gateway",
          authRoBinds: ["/home/example/.claude"],
          egressPolicy: {
            routes: [{ id: "llm", upstreamOrigin: "https://api.example.com", allowedPathPrefixes: ["/v1"] }],
          },
        })
      ),
    (err) => err?.code === "FORBIDDEN_AUTH_RO_BIND_WITH_EGRESS"
  );

  // 3) egress-gateway secretEnv를 passEnv로 우회 전달 시도 -> FORBIDDEN_SECRET_ENV_IN_SANDBOX 차단
  assert.throws(
    () =>
      parseProgramMarkdown(
        makeBaseProgramMd({
          adapter: "agent-cli",
          argvTemplate: ["node", "-e", "0"],
          network: "egress-gateway",
          passEnv: ["HOST_LLM_CRED"],
          egressPolicy: {
            routes: [
              {
                id: "llm",
                upstreamOrigin: "https://api.example.com",
                allowedPathPrefixes: ["/v1"],
                auth: { headerName: "x-api-key", secretEnv: "HOST_LLM_CRED" },
              },
            ],
          },
        })
      ),
    (err) => err?.code === "FORBIDDEN_SECRET_ENV_IN_SANDBOX"
  );

  // 4) 하위 호환 shared 네트워크 사용 시 보안 경고(securityWarnings) 명시 기록
  const sharedParsed = parseProgramMarkdown(
    makeBaseProgramMd({
      adapter: "agent-cli",
      argvTemplate: ["node", "-e", "0"],
      network: "shared",
    })
  );
  assert.deepEqual(sharedParsed.contract.securityWarnings, [
    "SHARED_HOST_NETNS_EXPOSES_LOOPBACK_AND_ABSTRACT_SOCKETS",
  ]);
});

test("rsi-egress-2. [E2E] rsi-runner egress-gateway 모드: 변이 단계만 UDS 시크릿 주입 통과, subject/scorer는 network:none 불변, egress-audit.jsonl 무비밀 검증", async () => {
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "gob-rsi-egress-e2e-"));
  const mainRepo = path.join(tmpBase, "main-repo");
  const linkedWt = path.join(tmpBase, "wt-rsi");
  const stateDir = path.join(tmpBase, "state");
  const hostSecret = "RSI_EGRESS_SUPER_SECRET_777";

  let upstreamAuthHeader = "";
  const mockUpstream = http.createServer((req, res) => {
    upstreamAuthHeader = String(req.headers.authorization || "");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ nextValue: "100" }));
  });
  await new Promise((r) => mockUpstream.listen(0, "127.0.0.1", r));
  const upstreamPort = /** @type {net.AddressInfo} */ (mockUpstream.address()).port;

  try {
    await mkdir(path.join(mainRepo, "src"), { recursive: true });
    await mkdir(path.join(mainRepo, "eval"), { recursive: true });

    writeFileSync(path.join(mainRepo, "src/value.txt"), "10\n", "utf8");

    // 변이 커맨드: Egress 게이트웨이 경유로 새 값을 조회하되 내부 env에 시크릿 0B 확인
    writeFileSync(
      path.join(mainRepo, "eval/mutate.mjs"),
      `import { writeFileSync } from "node:fs";
const envDump = JSON.stringify(process.env);
if (envDump.includes(${JSON.stringify(hostSecret)}) || Object.prototype.hasOwnProperty.call(process.env, "RSI_UPSTREAM_CRED")) {
  process.stderr.write("SECRET_LEAKED_IN_MUTATION_ENV");
  process.exit(9);
}
const resp = await fetch(process.env.EGRESS_ROUTE_ADVISOR_URL + "/v1/suggest", {
  headers: { "x-egress-session": process.env.EGRESS_SESSION_STUB },
});
if (resp.status !== 200) {
  process.stderr.write("BAD_STATUS_" + resp.status);
  process.exit(8);
}
const data = await resp.json();
writeFileSync("src/value.txt", String(data.nextValue) + "\\n", "utf8");
console.log("RSI_HYPOTHESIS: Egress 게이트웨이 응답 기반 개선값 적용");
`,
      "utf8"
    );

    // Subject: network: "none" 불변 검증 — /run/egress/gateway.sock 미존재 + EGRESS_GATEWAY_URL 미설정
    writeFileSync(
      path.join(mainRepo, "eval/subject.mjs"),
      `import { existsSync, readFileSync } from "node:fs";
const val = Number(readFileSync("src/value.txt", "utf8").trim());
const hasSocket = existsSync("/run/egress/gateway.sock");
const hasEnv = Boolean(process.env.EGRESS_GATEWAY_URL || process.env.EGRESS_SESSION_STUB);
console.log(JSON.stringify({ val, hasSocket, hasEnv }));
`,
      "utf8"
    );

    // Scorer: subject/scorer 모두 egress 미연결 + 점수 산출
    writeFileSync(
      path.join(mainRepo, "eval/scorer.mjs"),
      `import { existsSync, readFileSync } from "node:fs";
const cap = JSON.parse(readFileSync(process.argv[2], "utf8"));
const sub = JSON.parse(cap.stdout.trim());
const scorerHasSocket = existsSync("/run/egress/gateway.sock");
const okIsolation = !sub.hasSocket && !sub.hasEnv && !scorerHasSocket;
console.log(JSON.stringify({
  totalScore: okIsolation ? sub.val : 0,
  deterministicScore: okIsolation ? sub.val : 0,
  hardGatesPassed: okIsolation,
  components: [{ id: "isolation_val", score: okIsolation ? sub.val : 0 }],
}));
`,
      "utf8"
    );

    const progMd = makeBaseProgramMd({
      adapter: "command",
      argv: ["node", "{EVAL_DIR}/eval/mutate.mjs"],
      network: "egress-gateway",
      egressPolicy: {
        routes: [
          {
            id: "advisor",
            upstreamOrigin: `http://127.0.0.1:${upstreamPort}`,
            allowedMethods: ["GET"],
            allowedPathPrefixes: ["/v1"],
            auth: {
              headerName: "Authorization",
              prefix: "Bearer ",
              secretEnv: "RSI_UPSTREAM_CRED",
            },
          },
        ],
      },
    });
    // mutate.mjs도 frozen repoPaths에 포함해 {EVAL_DIR}/eval/mutate.mjs로 스냅샷
    const progWithMutate = progMd.replace(
      '"eval/subject.mjs",\n      "eval/scorer.mjs"',
      '"eval/subject.mjs",\n      "eval/scorer.mjs",\n      "eval/mutate.mjs"'
    );
    writeFileSync(path.join(mainRepo, "program.md"), progWithMutate, "utf8");

    const git = (cwd, args) =>
      execFileSync("git", args, {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@localhost",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@localhost",
        },
      });

    git(mainRepo, ["init"]);
    git(mainRepo, ["add", "."]);
    git(mainRepo, ["commit", "-m", "chore: init rsi egress test"]);
    git(mainRepo, ["worktree", "add", "-b", "rsi/egress-test", linkedWt, "HEAD"]);

    // M-1: bwrap 미설치 환경에서는 allowUnsandboxed: true를 주더라도 egress-gateway가 우회되지 않고
    // exitCode 4 (EGRESS_REQUIRES_SANDBOX)로 Fail-Closed 종료됨을 환경 무관하게 검증
    const unsandboxedRefused = await executeRsiRun({
      worktree: linkedWt,
      programRef: "HEAD:program.md",
      stateDir: path.join(tmpBase, "state-no-bwrap"),
      bwrapBin: "/nonexistent/bwrap-missing",
      allowUnsandboxed: true,
      egressHostEnv: { RSI_UPSTREAM_CRED: hostSecret },
      allowInsecureLoopbackForTest: true,
    });
    assert.equal(unsandboxedRefused.ok, false);
    assert.equal(unsandboxedRefused.exitCode, 4);
    assert.equal(unsandboxedRefused.code, "EGRESS_REQUIRES_SANDBOX");

    const bwrapProbe = await createSandboxBackend("bwrap").probe();
    if (bwrapProbe.available) {
      const res = await executeRsiRun({
        worktree: linkedWt,
        programRef: "HEAD:program.md",
        stateDir,
        egressHostEnv: { RSI_UPSTREAM_CRED: hostSecret },
        allowInsecureLoopbackForTest: true,
      });

      assert.equal(res.ok, true, `RSI egress 실행 실패: ${JSON.stringify(res)}`);
      assert.equal(res.keptCount, 1);
      assert.equal(res.initialScore, 10);
      assert.equal(res.finalScore, 100);
      assert.equal(upstreamAuthHeader, `Bearer ${hostSecret}`);
      assert.deepEqual(res.securityWarnings, []);

      // egress-audit.jsonl 존재 및 무비밀(0바이트 시크릿) 확인
      assert.ok(res.egressAuditPath && existsSync(res.egressAuditPath));
      const auditText = readFileSync(res.egressAuditPath, "utf8");
      assert.equal(auditText.includes(hostSecret), false, "egress-audit.jsonl에 시크릿이 기록되어서는 안 됨");
      const entries = auditText.trim().split("\n").map((l) => JSON.parse(l));
      assert.ok(entries.some((e) => e.routeId === "advisor" && e.statusCode === 200));

      // 사후 무결성 검증 및 다이제스트 확인
      const verified = verifyRunDirectory({ runDir: res.runDir, worktree: linkedWt });
      assert.equal(verified.ok, true, `verifyRunDirectory 실패: ${JSON.stringify(verified.issues)}`);
      const digest = buildRunDigestFromDir({ runDir: res.runDir });
      assert.deepEqual(digest.securityWarnings, []);
    } else {
      // bwrap 미설치 CI 러너: 기본 모드(SANDBOX_UNAVAILABLE) 및 allowUnsandboxed(EGRESS_REQUIRES_SANDBOX) 모두 exit 4 Fail-Closed
      const noSandboxRes = await executeRsiRun({
        worktree: linkedWt,
        programRef: "HEAD:program.md",
        stateDir,
        egressHostEnv: { RSI_UPSTREAM_CRED: hostSecret },
        allowInsecureLoopbackForTest: true,
      });
      assert.equal(noSandboxRes.ok, false);
      assert.equal(noSandboxRes.exitCode, 4);
      assert.equal(noSandboxRes.code, "SANDBOX_UNAVAILABLE");
    }
  } finally {
    await new Promise((r) => mockUpstream.close(r));
    await rm(tmpBase, { recursive: true, force: true });
  }
});
