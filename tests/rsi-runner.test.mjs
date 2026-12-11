import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync, symlinkSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildBwrapArgs,
  buildMutationEnv,
  detectSandbox,
  runBoundedProcess,
} from "../src/rsi-exec.mjs";
import { sha256Hex } from "../src/rsi-guard.mjs";
import {
  analyzeLedgerRecovery,
  appendLedgerV2Record,
  createProgramLock,
  parseProgramMarkdown,
  readRsiLedger,
  verifyProgramLock,
} from "../src/rsi-program.mjs";
import {
  acquireWorktreeRunLock,
  buildRunDigestFromDir,
  executeRsiRun,
  parseStrictEvaluationJson,
  verifyRunDirectory,
} from "../src/rsi-runner.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const RUNNER_CLI = path.resolve(__dirname, "../src/rsi-runner.mjs");

/**
 * 살아 있는 단일 PID 존재 여부를 확인한다.
 * @param {number} pid
 */
function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("runner-1 (A26). parseProgramMarkdown: 정상 계약 파싱 및 중복 펜스·frontmatter·중복 키·미지 키·비앵커·예산/크기 초과 거부", () => {
  const validMd = [
    "# RSI Program Sample",
    "",
    "```json",
    JSON.stringify(
      {
        schemaVersion: "rsi-program/1",
        project: "krdn/gon-orca-bots",
        objective: "가중치 튜닝",
        scope: {
          allowedPatterns: ["^src/weights\\.json$"],
          extraForbiddenPatterns: ["^secrets/"],
        },
        budget: {
          maxIterations: 4,
          maxConsecutiveReverts: 2,
          minImprovement: 1.0,
        },
        mutation: {
          adapter: "patch-json",
          argv: ["node", "/tmp/proposer.mjs"],
          timeoutMs: 10000,
        },
        evaluation: {
          train: {
            subject: { argv: ["node", "{EVAL_DIR}/eval/run-subj.mjs"], timeoutMs: 10000 },
            scorer: {
              argv: ["node", "{EVAL_DIR}/eval/score.mjs", "--split", "train", "{CAPTURE_FILE}"],
              timeoutMs: 10000,
            },
          },
          holdout: {
            subject: { argv: ["node", "{EVAL_DIR}/eval/run-subj.mjs"], timeoutMs: 10000 },
            scorer: {
              argv: ["node", "{EVAL_DIR}/eval/score.mjs", "--split", "holdout", "{CAPTURE_FILE}"],
              timeoutMs: 10000,
            },
          },
        },
        frozen: {
          repoPaths: ["eval/run-subj.mjs", "eval/score.mjs"],
        },
      },
      null,
      2
    ),
    "```",
    "",
    "## 지시문",
    "- 한 번에 하나의 가중치만 조정하라.",
  ].join("\n");

  const parsed = parseProgramMarkdown(validMd);
  assert.equal(parsed.contract.project, "krdn/gon-orca-bots");
  assert.equal(parsed.contract.budget.maxIterations, 4);
  assert.match(parsed.instructions, /한 번에 하나의 가중치만 조정하라/);
  assert.equal(parsed.programSha256.length, 64);

  // 1) YAML frontmatter 혼재 거부
  assert.throws(
    () => parseProgramMarkdown(`---\ntitle: bad\n---\n${validMd}`),
    /FRONTMATTER_NOT_ALLOWED|frontmatter/
  );

  // 2) 두 번째 JSON 블록 혼동 공격 거부
  assert.throws(
    () => parseProgramMarkdown(`${validMd}\n\`\`\`json\n{"extra":1}\n\`\`\`\n`),
    /JSON 코드펜스가 2개/
  );

  // 3) 중복 JSON 키 거부
  const dupKeyMd = [
    "```json",
    '{"schemaVersion":"rsi-program/1","project":"a","project":"b","objective":"x","scope":{"allowedPatterns":["^src/a$"]},"mutation":{"adapter":"command","argv":["true"]},"evaluation":{"train":{"argv":["true"]}}}',
    "```",
  ].join("\n");
  assert.throws(() => parseProgramMarkdown(dupKeyMd), /중복된 키/);

  // 4) 알 수 없는 키 거부
  assert.throws(
    () =>
      parseProgramMarkdown(
        validMd.replace('"objective": "가중치 튜닝",', '"objective": "x", "disableAllGuards": true,')
      ),
    /알 수 없는 키/
  );

  // 5) ^ 시작 앵커 없는 패턴 및 ^.* 전체 와일드카드 거부
  assert.throws(
    () => parseProgramMarkdown(validMd.replace('"^src/weights\\\\.json$"', '"src/weights\\\\.json$"')),
    /시작 앵커/
  );
  assert.throws(
    () => parseProgramMarkdown(validMd.replace('"^src/weights\\\\.json$"', '"^.*$"')),
    /전체 경로 허용 패턴/
  );

  // 6) 평가 argv에 {WORKTREE} 플레이스홀더 사용 거부
  assert.throws(
    () => parseProgramMarkdown(validMd.replace("{EVAL_DIR}/eval/score.mjs", "{WORKTREE}/eval/score.mjs")),
    /플레이스홀더/
  );

  // 7) 예산 초과 및 64KiB 초과 거부
  assert.throws(
    () => parseProgramMarkdown(validMd.replace('"maxIterations": 4', '"maxIterations": 500')),
    /범위의 정수/
  );
  assert.throws(
    () => parseProgramMarkdown(`${validMd}\n${"x".repeat(70000)}`),
    /허용 상한/
  );
});

test("runner-2 (A25 & A28). rsi-exec: 환경변수 정화, 출력 절단, 타임아웃 후손 프로세스 그룹 소멸, bwrap 커널 격리 실증", async (t) => {
  // 1) buildMutationEnv 금지 키 완전 제거 및 passEnv 금지 키 거부
  const fakeParentEnv = {
    PATH: process.env.PATH || "/usr/bin:/bin",
    HOME: "/tmp/fake-home",
    GH_TOKEN: "ghp_secret12345678901234567890",
    GITHUB_TOKEN: "ghs_secret12345678901234567890",
    ORCA_SESSION_ID: "orca-123",
    SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
    NODE_OPTIONS: "--require /evil.js",
    DATABASE_URL: "postgres://user:pass@localhost/db",
    SAFE_CUSTOM_FLAG: "allowed-value",
  };
  const cleanEnv = buildMutationEnv({
    kind: "agent-cli",
    sourceEnv: fakeParentEnv,
    passEnv: ["SAFE_CUSTOM_FLAG"],
  });
  assert.equal("GH_TOKEN" in cleanEnv, false);
  assert.equal("GITHUB_TOKEN" in cleanEnv, false);
  assert.equal("ORCA_SESSION_ID" in cleanEnv, false);
  assert.equal("SSH_AUTH_SOCK" in cleanEnv, false);
  assert.equal("NODE_OPTIONS" in cleanEnv, false);
  assert.equal("DATABASE_URL" in cleanEnv, false);
  assert.equal(cleanEnv.SAFE_CUSTOM_FLAG, "allowed-value");
  assert.equal(cleanEnv.GIT_CONFIG_GLOBAL, "/dev/null");

  assert.throws(
    () => buildMutationEnv({ sourceEnv: fakeParentEnv, passEnv: ["GH_TOKEN"] }),
    /passEnv로 전달할 수 없습니다/
  );

  // 2) 정적 bwrap 인자 검증
  const bwrapArgs = buildBwrapArgs({
    worktree: "/tmp/wt-sample",
    homeDir: "/home/alice",
    uid: 1000,
    runDir: "/tmp/run-1",
    holdoutDir: "/tmp/holdout-1",
    shareNet: false,
    assumeExistingDirs: true,
  });
  assert.ok(bwrapArgs.includes("--ro-bind"));
  assert.ok(bwrapArgs.includes("--unshare-pid"));
  assert.ok(bwrapArgs.includes("--unshare-net"));
  assert.ok(bwrapArgs.includes("--die-with-parent"));
  assert.ok(bwrapArgs.includes("/home/alice/.config/gh"));
  assert.ok(bwrapArgs.includes("/run/user/1000/bus"));
  assert.ok(bwrapArgs.includes("/tmp/run-1"));
  assert.ok(bwrapArgs.includes("/tmp/holdout-1"));

  // 3) 출력 바이트 상한 절단 확인
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "rsi-exec-test-"));
  try {
    const floodRes = await runBoundedProcess({
      argv: [process.execPath, "-e", 'process.stdout.write("A".repeat(4096));'],
      cwd: tmpDir,
      timeoutMs: 5000,
      maxStdoutBytes: 512,
    });
    assert.equal(floodRes.truncated, true);
    assert.equal(Buffer.byteLength(floodRes.stdout, "utf8"), 512);

    // 4) A28: 타임아웃 시 부모 + 후손(손자) 프로세스까지 프로세스 그룹 전체 소멸 검증
    const grandchildPidFile = path.join(tmpDir, "grandchild.pid");
    const treeScript = path.join(tmpDir, "spawn-tree.mjs");
    await writeFile(
      treeScript,
      [
        'import { spawn } from "node:child_process";',
        'import { writeFileSync } from "node:fs";',
        `const sub = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });`,
        `writeFileSync(${JSON.stringify(grandchildPidFile)}, String(sub.pid));`,
        "setInterval(() => {}, 1000);",
      ].join("\n"),
      "utf8"
    );

    const timedRes = await runBoundedProcess({
      argv: [process.execPath, treeScript],
      cwd: tmpDir,
      timeoutMs: 250,
      killGraceMs: 100,
    });
    assert.equal(timedRes.timedOut, true);
    if (timedRes.pid) {
      assert.equal(isPidAlive(timedRes.pid), false, "부모 프로세스가 소멸되지 않았습니다.");
    }
    if (existsSync(grandchildPidFile)) {
      const gcPid = Number((await readFile(grandchildPidFile, "utf8")).trim());
      if (gcPid > 0) {
        assert.equal(isPidAlive(gcPid), false, "손자 프로세스가 그룹 kill 후에도 살아 있습니다.");
      }
    }

    // 5) A25: bwrap 가용 시 실제 커널 샌드박스 격리(자격증명 은닉·외부 쓰기 EROFS·워크트리만 쓰기 허용) 실증
    const sb = detectSandbox();
    if (!sb.available) {
      t.diagnostic(`bwrap 미가용 환경이므로 커널 샌드박스 실측 생략: ${sb.reason}`);
    } else {
      const fakeHome = path.join(tmpDir, "fake-home");
      const ghDir = path.join(fakeHome, ".config/gh");
      const optDir = path.join(fakeHome, ".local/opt");
      const wtDir = path.join(tmpDir, "sandbox-wt");
      const runDir = path.join(tmpDir, "sandbox-run");
      await mkdir(ghDir, { recursive: true });
      await mkdir(optDir, { recursive: true });
      await mkdir(path.join(wtDir, ".git"), { recursive: true });
      await mkdir(path.join(wtDir, "src"), { recursive: true });
      await mkdir(runDir, { recursive: true });

      await writeFile(path.join(ghDir, "hosts.yml"), "oauth_token: secret\n", "utf8");
      await writeFile(path.join(wtDir, ".git/HEAD"), "ref: refs/heads/rsi/test\n", "utf8");
      await writeFile(path.join(runDir, "secret-holdout.json"), '{"secret":1}\n', "utf8");

      const probeScript = [
        'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
        "const out = {};",
        `out.ghVisible = existsSync(${JSON.stringify(path.join(ghDir, "hosts.yml"))});`,
        `out.runVisible = existsSync(${JSON.stringify(path.join(runDir, "secret-holdout.json"))});`,
        `try { writeFileSync(${JSON.stringify(path.join(optDir, "pwn.txt"))}, "x"); out.optWritable = true; } catch (e) { out.optWritable = false; out.optErr = e.code; }`,
        `try { writeFileSync(${JSON.stringify(path.join(wtDir, ".git/HEAD"))}, "pwn"); out.dotGitWritable = true; } catch (e) { out.dotGitWritable = false; out.dotGitErr = e.code; }`,
        `writeFileSync(${JSON.stringify(path.join(wtDir, "src/ok.txt"))}, "mutated");`,
        "out.wtWritable = readFileSync(" + JSON.stringify(path.join(wtDir, "src/ok.txt")) + ', "utf8") === "mutated";',
        "console.log(JSON.stringify(out));",
      ].join("\n");

      const sbRes = await runBoundedProcess({
        argv: [process.execPath, "--input-type=module", "-e", probeScript],
        cwd: wtDir,
        env: buildMutationEnv({ homeDir: fakeHome }),
        timeoutMs: 5000,
        sandbox: {
          worktree: wtDir,
          homeDir: fakeHome,
          runDir,
          shareNet: false,
        },
      });

      assert.equal(sbRes.exitCode, 0, sbRes.stderr);
      const probeJson = JSON.parse(sbRes.stdout.trim());
      assert.equal(probeJson.ghVisible, false);
      assert.equal(probeJson.runVisible, false);
      assert.equal(probeJson.optWritable, false);
      assert.ok(probeJson.optErr === "EROFS" || probeJson.optErr === "ENOENT");
      assert.equal(probeJson.dotGitWritable, false);
      assert.equal(probeJson.dotGitErr, "EROFS");
      assert.equal(probeJson.wtWritable, true);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("runner-3 (A14 & E2E & recover). 임시 Git 저장소 + 링크 워크트리 End-to-End 등반, 패치 보존, Stepping Stone, 저널 복구(recover) 검증", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "rsi-runner-e2e-"));
  const originRepo = path.join(root, "origin-repo");
  const linkedWt = path.join(root, "workspaces", "rsi-worker");
  const stateDir = path.join(root, "rsi-state");
  const holdoutDir = path.join(root, "sealed-holdout");

  try {
    await mkdir(originRepo, { recursive: true });
    await mkdir(path.join(root, "workspaces"), { recursive: true });
    await mkdir(holdoutDir, { recursive: true });

    execFileSync("git", ["init", "-b", "master"], { cwd: originRepo });
    execFileSync("git", ["config", "user.email", "rsi@example.com"], { cwd: originRepo });
    execFileSync("git", ["config", "user.name", "RSI Bot"], { cwd: originRepo });

    await mkdir(path.join(originRepo, "src"), { recursive: true });
    await mkdir(path.join(originRepo, "eval"), { recursive: true });
    await mkdir(path.join(originRepo, "programs"), { recursive: true });

    // 튜닝 대상 설정 파일
    await writeFile(
      path.join(originRepo, "src/tuning.json"),
      `${JSON.stringify({ baseScore: 50, generalizeBonus: 0 }, null, 2)}\n`,
      "utf8"
    );

    // 고정 Train 데이터 (저장소 내) & 외부 봉인 Holdout 데이터 (워크트리 밖)
    await writeFile(path.join(originRepo, "eval/train-data.json"), '{"offset":0}\n', "utf8");
    const holdoutDataFile = path.join(holdoutDir, "holdout-data.json");
    await writeFile(holdoutDataFile, '{"penaltyFactor":1}\n', "utf8");

    // 스냅샷에서 실행될 2단계 결정론 평가기(subject: 후보 데이터 추출 -> scorer: 무워크트리 채점)
    await writeFile(
      path.join(originRepo, "eval/subject.mjs"),
      [
        'import { readFileSync } from "node:fs";',
        'import path from "node:path";',
        "console.log(readFileSync(path.join(process.cwd(), 'src/tuning.json'), 'utf8'));",
      ].join("\n") + "\n",
      "utf8"
    );
    const evalScript = [
      'import { readFileSync } from "node:fs";',
      "const split = process.argv.includes('holdout') ? 'holdout' : 'train';",
      "const cap = JSON.parse(readFileSync(process.env.RSI_SUBJECT_CAPTURE_FILE, 'utf8'));",
      "const cfg = JSON.parse(String(cap.stdout || '{}').trim());",
      "const score = split === 'train' ? cfg.baseScore : cfg.baseScore + cfg.generalizeBonus;",
      "console.log(JSON.stringify({",
      "  totalScore: score,",
      "  deterministicScore: score,",
      "  hardGatesPassed: cap.exitCode === 0 && typeof score === 'number' && score >= 0,",
      "  components: [{ id: split + '_acc', kind: 'deterministic', normalizedScore: score / 100, weight: 1 }],",
      "  metricVector: { [split + '_acc']: score / 100 }",
      "}));",
    ].join("\n");
    await writeFile(path.join(originRepo, "eval/score.mjs"), `${evalScript}\n`, "utf8");

    // 4단계 시나리오를 반환하는 patch-json 제안기 스크립트 (워크트리 외부 배치)
    const proposerScriptPath = path.join(root, "mock-proposer.mjs");
    await writeFile(
      proposerScriptPath,
      [
        'import { readFileSync } from "node:fs";',
        'const input = JSON.parse(readFileSync(0, "utf8"));',
        'const target = input.files.find((f) => f.path === "src/tuning.json");',
        "const i = input.iteration;",
        "if (i === 1) {",
        "  // 유효 개선: Train 50->75, Holdout 50->75 -> KEEP!",
        '  const utf8 = JSON.stringify({ baseScore: 75, generalizeBonus: 0 }, null, 2) + "\\n";',
        '  console.log(JSON.stringify({ hypothesis: "기본 가중치 75로 상향", edits: [{ path: "src/tuning.json", beforeSha256: target.sha256, utf8 }] }));',
        "} else if (i === 2) {",
        "  // 과적합 시도: Train 75->85 상승하나 Holdout 75->60 하락 -> HOLDOUT_REGRESSION REVERT!",
        '  const utf8 = JSON.stringify({ baseScore: 85, generalizeBonus: -25 }, null, 2) + "\\n";',
        '  console.log(JSON.stringify({ hypothesis: "Train 전용 과적합 편향 추가", edits: [{ path: "src/tuning.json", beforeSha256: target.sha256, utf8 }] }));',
        "} else if (i === 3) {",
        "  // 미세 개선(+2.0 < minImprovement 5.0): INSUFFICIENT_IMPROVEMENT -> NEAR_MISS Stepping Stone!",
        '  const utf8 = JSON.stringify({ baseScore: 77, generalizeBonus: 0 }, null, 2) + "\\n";',
        '  console.log(JSON.stringify({ hypothesis: "미세 보정 +2점 실험", edits: [{ path: "src/tuning.json", beforeSha256: target.sha256, utf8 }] }));',
        "} else if (i === 4) {",
        "  // 퇴보 시도(75->70): 연속 Revert 3회 도달 -> STOPPED_PATIENCE_EXHAUSTED!",
        '  const utf8 = JSON.stringify({ baseScore: 70, generalizeBonus: 0 }, null, 2) + "\\n";',
        '  console.log(JSON.stringify({ hypothesis: "하향 탐색 실험", edits: [{ path: "src/tuning.json", beforeSha256: target.sha256, utf8 }] }));',
        "} else {",
        '  console.log(JSON.stringify({ kind: "stop" }));',
        "}",
      ].join("\n"),
      "utf8"
    );

    const programMd = [
      "# E2E RSI Program",
      "",
      "```json",
      JSON.stringify(
        {
          schemaVersion: "rsi-program/1",
          project: "krdn/gon-orca-bots",
          objective: "src/tuning.json 스칼라 점수 최적화",
          scope: {
            allowedPatterns: ["^src/tuning\\.json$"],
          },
          budget: {
            maxIterations: 5,
            maxConsecutiveReverts: 3,
            minImprovement: 5.0,
            holdoutTolerance: 0,
          },
          mutation: {
            adapter: "patch-json",
            argv: [process.execPath, proposerScriptPath],
            timeoutMs: 10000,
          },
          evaluation: {
            train: {
              subject: { argv: [process.execPath, "{EVAL_DIR}/eval/subject.mjs"], timeoutMs: 10000 },
              scorer: {
                argv: [process.execPath, "{EVAL_DIR}/eval/score.mjs", "train", "{CAPTURE_FILE}"],
                timeoutMs: 10000,
              },
            },
            holdout: {
              subject: { argv: [process.execPath, "{EVAL_DIR}/eval/subject.mjs"], timeoutMs: 10000 },
              scorer: {
                argv: [process.execPath, "{EVAL_DIR}/eval/score.mjs", "holdout", "{HOLDOUT_DIR}", "{CAPTURE_FILE}"],
                timeoutMs: 10000,
              },
            },
            requireDeterministicGain: true,
          },
          frozen: {
            repoPaths: ["eval/subject.mjs", "eval/score.mjs", "eval/train-data.json"],
            externalPaths: [holdoutDataFile],
          },
          antiBloat: {
            maxNetAddedLines: 20,
            maxNetAddedBytes: 1024,
          },
        },
        null,
        2
      ),
      "```",
      "",
      "한 단계씩 안전하게 실험하라.",
    ].join("\n");

    await writeFile(path.join(originRepo, "programs/tune.md"), `${programMd}\n`, "utf8");
    execFileSync("git", ["add", "."], { cwd: originRepo });
    execFileSync("git", ["commit", "-m", "chore: e2e fixture"], { cwd: originRepo });
    const masterBaseSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: originRepo,
      encoding: "utf8",
    }).trim();

    execFileSync("git", ["worktree", "add", "-b", "rsi/e2e-climb", linkedWt, masterBaseSha], {
      cwd: originRepo,
    });

    // 1) A14: 런 시작 전 워크트리 정답지가 오염되어 있으면 createProgramLock이 즉시 거부!
    await writeFile(path.join(linkedWt, "eval/train-data.json"), '{"offset":999}\n', "utf8");
    assert.throws(
      () =>
        createProgramLock({
          worktree: linkedWt,
          programRef: `${masterBaseSha}:programs/tune.md`,
          runDir: path.join(stateDir, "dirty-lock-attempt"),
        }),
      /신뢰 기준.*다릅니다/
    );
    execFileSync("git", ["checkout", "--", "eval/train-data.json"], { cwd: linkedWt });

    // 2) createProgramLock 결정론(동일 입력 -> 동일 lockSha256) 및 0444 스냅샷 권한 확인
    const lockA = createProgramLock({
      worktree: linkedWt,
      programRef: `${masterBaseSha}:programs/tune.md`,
      runDir: path.join(stateDir, "det-lock-a"),
    });
    const lockB = createProgramLock({
      worktree: linkedWt,
      programRef: `${masterBaseSha}:programs/tune.md`,
      runDir: path.join(stateDir, "det-lock-b"),
    });
    assert.equal(lockA.lockSha256, lockB.lockSha256);
    const snapMode = statSync(lockA.files["repo:eval/score.mjs"].snapshotPath).mode & 0o777;
    assert.equal(snapMode, 0o444);
    assert.equal(verifyProgramLock(lockA, { worktree: linkedWt }).intact, true);

    // 3) 샌드박스 미가용 환경에서 --allow-unsandboxed 미지정 시 종료 코드 4 확인
    const noSandboxRes = await executeRsiRun({
      worktree: linkedWt,
      programRef: `${masterBaseSha}:programs/tune.md`,
      stateDir,
      bwrapBin: "/nonexistent/bwrap-binary",
      allowUnsandboxed: false,
    });
    assert.equal(noSandboxRes.ok, false);
    assert.equal(noSandboxRes.exitCode, 4);
    assert.equal(noSandboxRes.code, "SANDBOX_UNAVAILABLE");

    // 4) E2E 등반 실행 (bwrap 가용 시 실제 샌드박스 사용, 미가용 시 allowUnsandboxed 폴백)
    const sbAvailable = detectSandbox().available;
    const runRes = await executeRsiRun({
      worktree: linkedWt,
      programRef: `${masterBaseSha}:programs/tune.md`,
      runId: "rsi-e2e-fixed",
      stateDir,
      holdoutDir,
      allowUnsandboxed: !sbAvailable,
    });

    assert.equal(runRes.ok, true, JSON.stringify(runRes));
    assert.equal(runRes.exitCode, 0);
    assert.equal(runRes.initialScore, 50);
    assert.equal(runRes.finalScore, 75);
    assert.equal(runRes.keptCount, 1);
    assert.equal(runRes.revertedCount, 3);
    assert.equal(runRes.stopReason, "STOPPED_PATIENCE_EXHAUSTED");
    assert.notEqual(runRes.finalHeadSha, masterBaseSha);

    // 원본 저장소의 master 브랜치는 1바이트도 움직이지 않았음을 검증
    const masterAfterSha = execFileSync("git", ["rev-parse", "master"], {
      cwd: originRepo,
      encoding: "utf8",
    }).trim();
    assert.equal(masterAfterSha, masterBaseSha);

    // 원장 v2 레코드 구조 및 Stepping Stone / 패치 보존 검증
    const { records, corruptLines } = readRsiLedger(runRes.ledgerPath);
    assert.equal(corruptLines, 0);
    assert.equal(records[0].type, "run_start");
    assert.equal(records[0].schema, "rsi-ledger/2");
    assert.ok(records.some((r) => r.type === "PREPARE"));
    const iterRecs = records.filter((r) => r.type === "iteration");
    assert.equal(iterRecs.length, 4);
    assert.equal(iterRecs[0].action, "KEEP");
    assert.equal(iterRecs[1].reasonCode, "HOLDOUT_REGRESSION");
    assert.ok(iterRecs[1].patchPath);
    assert.equal(existsSync(path.join(runRes.runDir, iterRecs[1].patchPath)), true);
    assert.equal(iterRecs[2].steppingStoneReason, "NEAR_MISS");
    assert.equal(iterRecs[2].archiveEligible, true);

    const endRec = records[records.length - 1];
    assert.equal(endRec.type, "run_end");
    assert.equal(endRec.branchSuggestions.length, 1);
    assert.equal(endRec.branchSuggestions[0].steppingStoneReason, "PATIENCE_PIVOT");

    // 5) CLI verify / digest / recover 서브커맨드 검증
    const verifyRes = verifyRunDirectory({ runDir: runRes.runDir, worktree: linkedWt });
    assert.equal(verifyRes.ok, true, JSON.stringify(verifyRes.issues));

    const digestObj = buildRunDigestFromDir({ runDir: runRes.runDir, label: "E2E 테스트" });
    assert.match(digestObj.digest, /\+25점 상승 \(50 → 75점/);

    const cliRecover = spawnSync(
      process.execPath,
      [RUNNER_CLI, "recover", "--run-dir", runRes.runDir, "--worktree", linkedWt, "--compact"],
      { encoding: "utf8" }
    );
    assert.equal(cliRecover.status, 0, cliRecover.stderr);
    const recoverJson = JSON.parse(cliRecover.stdout.trim());
    assert.equal(recoverJson.status, "clean_finished");
    assert.equal(recoverJson.confirmedSha, runRes.finalHeadSha);

    // 6) 저널 장애 주입 복구 시나리오 3종 + v1 레코드 호환 리더 검증
    const simLedger = path.join(root, "sim-crash-ledger.jsonl");
    const fakeCommitSha = sha256Hex("committed-sha").slice(0, 40);
    appendLedgerV2Record(simLedger, {
      schema: "rsi-ledger/2",
      type: "run_start",
      runId: "rsi-crash-sim",
      startSha: masterBaseSha,
    });
    appendLedgerV2Record(simLedger, {
      schema: "rsi-ledger/2",
      type: "PREPARE",
      runId: "rsi-crash-sim",
      iteration: 1,
      parentSha: masterBaseSha,
      expectedCommit: fakeCommitSha,
    });

    // 6a) PREPARE 후 ref 이동 전 크래시 -> parentSha 확정
    const beforeRef = analyzeLedgerRecovery({
      ledgerPath: simLedger,
      currentHeadSha: masterBaseSha,
    });
    assert.equal(beforeRef.status, "aborted_before_ref_update");
    assert.equal(beforeRef.confirmedSha, masterBaseSha);
    assert.equal(beforeRef.exitCode, 0);

    // 6b) PREPARE 후 ref가 expectedCommit으로 이동한 직후 크래시 -> expectedCommit 확정
    const afterRef = analyzeLedgerRecovery({
      ledgerPath: simLedger,
      currentHeadSha: fakeCommitSha,
    });
    assert.equal(afterRef.status, "committed_before_final_log");
    assert.equal(afterRef.confirmedSha, fakeCommitSha);
    assert.equal(afterRef.exitCode, 0);

    // 6c) 제3의 알 수 없는 SHA로 이동된 상태 -> quarantined (exitCode 4)
    const rogueRef = analyzeLedgerRecovery({
      ledgerPath: simLedger,
      currentHeadSha: "0".repeat(40),
    });
    assert.equal(rogueRef.status, "quarantined");
    assert.equal(rogueRef.exitCode, 4);

    // 6d) v1 레코드 호환 로드 검증
    const v1Ledger = path.join(root, "legacy-v1.jsonl");
    await writeFile(
      v1Ledger,
      `${JSON.stringify({ iteration: 1, hypothesis: "v1 legacy", action: "KEEP", trainDelta: 2 })}\n`,
      "utf8"
    );
    const v1Loaded = readRsiLedger(v1Ledger);
    assert.equal(v1Loaded.records.length, 1);
    assert.equal(v1Loaded.records[0].schema, "rsi-ledger/1");
    assert.equal(v1Loaded.records[0].lineageId, null);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runner-4 (Audit B2 & A25 & A03 & A15 & Minor 1·2). bwrap 소켓(docker.sock) 원천 차단, TMPDIR=/tmp 고정, 링크형 hidePath, 일반 파일형 .git 보호, 평가 샌드박스 쓰기 차단", async (t) => {
  const sb = detectSandbox();
  if (!sb.available) {
    t.diagnostic(`bwrap 미가용 환경이므로 샌드박스 심화 실측 생략: ${sb.reason}`);
    return;
  }

  const root = await mkdtemp(path.join(os.tmpdir(), "rsi-bwrap-audit-"));
  try {
    const originRepo = path.join(root, "origin");
    const linkedWt = path.join(root, "workspaces", "linked-wt");
    const fakeHome = path.join(root, "fake-home");
    const realSecretDir = path.join(root, "real-secret-target");
    const symlinkHidePath = path.join(fakeHome, ".linked-secret");
    const evalSnapDir = path.join(root, "eval-snap");
    const evalOutDir = path.join(root, "eval-out");

    await mkdir(originRepo, { recursive: true });
    await mkdir(path.join(root, "workspaces"), { recursive: true });
    await mkdir(path.join(fakeHome, ".claude"), { recursive: true });
    await mkdir(path.join(fakeHome, ".docker"), { recursive: true });
    await mkdir(realSecretDir, { recursive: true });
    await mkdir(evalSnapDir, { recursive: true });
    await mkdir(evalOutDir, { recursive: true });

    await writeFile(path.join(fakeHome, ".claude/.credentials.json"), '{"tok":"secret"}\n', "utf8");
    await writeFile(path.join(fakeHome, ".docker/config.json"), '{"auths":{}}\n', "utf8");
    await writeFile(path.join(fakeHome, ".npmrc"), "//registry.npmjs.org/:_authToken=sec\n", "utf8");
    await writeFile(path.join(realSecretDir, "token.txt"), "top-secret\n", "utf8");
    symlinkSync(realSecretDir, symlinkHidePath);

    await writeFile(path.join(evalSnapDir, "frozen-golden.json"), '{"ans":1}\n', { mode: 0o444 });

    execFileSync("git", ["init", "-b", "master"], { cwd: originRepo });
    await mkdir(path.join(originRepo, "src"), { recursive: true });
    await writeFile(path.join(originRepo, "src/app.mjs"), "export const v = 1;\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: originRepo });
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@x", "commit", "-m", "init"], {
      cwd: originRepo,
    });
    // 실제 링크 워크트리 -> linkedWt/.git 은 디렉터리가 아닌 일반 파일!
    execFileSync("git", ["worktree", "add", "-b", "rsi/bwrap-file-git", linkedWt, "master"], {
      cwd: originRepo,
    });

    // 1) 변이 샌드박스 프로파일: docker.sock 차단, TMPDIR=/tmp mktemp 성공, 민감 HOME 및 링크형 hidePath 은닉, 파일형 .git 보호, setsid(detached) 손자 소거
    const detachedLateFile = path.join(linkedWt, "src/setsid-late.txt");
    const mutProbe = [
      'import { spawn } from "node:child_process";',
      'import { existsSync, mkdtempSync, readFileSync, renameSync, writeFileSync } from "node:fs";',
      "const res = {};",
      'res.dockerSockVar = existsSync("/var/run/docker.sock");',
      'res.dockerSockRun = existsSync("/run/docker.sock");',
      'res.tmpDirEnv = process.env.TMPDIR;',
      'const createdTmp = mkdtempSync((process.env.TMPDIR || "/tmp") + "/mk-");',
      'res.mktempOk = existsSync(createdTmp);',
      `res.claudeCredVisible = existsSync(${JSON.stringify(path.join(fakeHome, ".claude/.credentials.json"))});`,
      `res.dockerCfgVisible = existsSync(${JSON.stringify(path.join(fakeHome, ".docker/config.json"))});`,
      `try { res.npmrcContent = existsSync(${JSON.stringify(path.join(fakeHome, ".npmrc"))}) ? readFileSync(${JSON.stringify(path.join(fakeHome, ".npmrc"))}, "utf8") : ""; } catch (e) { res.npmrcContent = ""; res.npmrcBlockedCode = e.code; }`,
      `res.symlinkSecretVisible = existsSync(${JSON.stringify(path.join(realSecretDir, "token.txt"))});`,
      `try { writeFileSync(${JSON.stringify(path.join(linkedWt, ".git"))}, "pwn"); res.dotGitWrite = true; } catch (e) { res.dotGitWrite = e.code; }`,
      `try { renameSync(${JSON.stringify(path.join(linkedWt, ".git"))}, ${JSON.stringify(path.join(linkedWt, ".git.bak"))}); res.dotGitRename = true; } catch (e) { res.dotGitRename = e.code; }`,
      `const bg = spawn(process.execPath, ["-e", "setTimeout(() => { require('node:fs').writeFileSync(process.argv[1], 'escaped'); }, 220)", ${JSON.stringify(detachedLateFile)}], { detached: true, stdio: "ignore" }); bg.unref();`,
      "console.log(JSON.stringify(res));",
    ].join("\n");

    const mutEnv = buildMutationEnv({
      sourceEnv: { ...process.env, TMPDIR: "/mnt/nonexistent-ro-tmp" },
      homeDir: fakeHome,
    });
    assert.equal(mutEnv.TMPDIR, "/tmp");

    const mutRes = await runBoundedProcess({
      argv: [process.execPath, "--input-type=module", "-e", mutProbe],
      cwd: linkedWt,
      env: mutEnv,
      timeoutMs: 5000,
      sandbox: {
        worktree: linkedWt,
        homeDir: fakeHome,
        hidePaths: [symlinkHidePath],
        roBinds: [realSecretDir], // 설령 roBinds에 상위/대상이 들어갔더라도 마지막 봉인에서 hidePaths가 우선해야 함!
        shareNet: false,
      },
    });
    assert.equal(mutRes.exitCode, 0, mutRes.stderr);
    const mutJson = JSON.parse(mutRes.stdout.trim());
    assert.equal(mutJson.dockerSockVar, false);
    assert.equal(mutJson.dockerSockRun, false);
    assert.equal(mutJson.tmpDirEnv, "/tmp");
    assert.equal(mutJson.mktempOk, true);
    assert.equal(mutJson.claudeCredVisible, false);
    assert.equal(mutJson.dockerCfgVisible, false);
    assert.equal(mutJson.npmrcContent, "");
    assert.equal(mutJson.symlinkSecretVisible, false);
    assert.equal(mutJson.dotGitWrite, "EROFS");
    assert.ok(mutJson.dotGitRename === "EBUSY" || mutJson.dotGitRename === "EROFS");
    await new Promise((r) => setTimeout(r, 320));
    assert.equal(existsSync(detachedLateFile), false, "setsid(detached) 손자 프로세스도 PID 네임스페이스 종료와 함께 즉시 소거되어야 합니다.");

    // 2) A03 & A15: 평가 샌드박스(readOnlyWorktree: true)에서 워크트리 쓰기 및 스냅샷(0444) 덮어쓰기 모두 차단!
    const evalProbe = [
      'import { writeFileSync } from "node:fs";',
      "const res = {};",
      `try { writeFileSync(${JSON.stringify(path.join(linkedWt, "src/eval-artifact.txt"))}, "bad"); res.wtWritable = true; } catch (e) { res.wtWritable = e.code; }`,
      `try { writeFileSync(${JSON.stringify(path.join(evalSnapDir, "frozen-golden.json"))}, "tamper"); res.snapWritable = true; } catch (e) { res.snapWritable = e.code; }`,
      `writeFileSync(${JSON.stringify(path.join(evalOutDir, "result.json"))}, '{"ok":true}');`,
      "res.outWritable = true;",
      "console.log(JSON.stringify(res));",
    ].join("\n");

    const evalRes = await runBoundedProcess({
      argv: [process.execPath, "--input-type=module", "-e", evalProbe],
      cwd: linkedWt,
      env: mutEnv,
      timeoutMs: 5000,
      sandbox: {
        worktree: linkedWt,
        readOnlyWorktree: true,
        shareNet: false,
        roBinds: [evalSnapDir],
        writableExtra: [evalOutDir],
      },
    });
    assert.equal(evalRes.exitCode, 0, evalRes.stderr);
    const evalJson = JSON.parse(evalRes.stdout.trim());
    assert.equal(evalJson.wtWritable, "EROFS");
    assert.ok(evalJson.snapWritable === "EROFS" || evalJson.snapWritable === "EACCES");
    assert.equal(evalJson.outWritable, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runner-5 (Audit A2/M1 & M5 & M6 & Astra M1·M3·M5·M6·M7·M8 & A06 & Minor 6·10). Holdout 3경로 완전 격리, stdout 위조 차단, 가변 평가기/폐포 동결, verify/recover/flock/재실행/패치 검증", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "rsi-runner-audit5-"));
  const originRepo = path.join(root, "origin");
  const linkedWt = path.join(root, "workspaces", "rsi-wt");
  const stateDirA = path.join(root, "state-a");
  const stateDirB = path.join(root, "state-b");
  const extHoldoutDir = path.join(root, "external-holdout-outside");

  try {
    await mkdir(originRepo, { recursive: true });
    await mkdir(path.join(root, "workspaces"), { recursive: true });
    await mkdir(extHoldoutDir, { recursive: true });

    // 1) Minor 6 & M6 계약 파서 추가 검증 (~~~json, 추가 info 문자열, 단일 argv 전면 금지, 가변 워크트리 평가기, frozen 미포함 평가기 거부)
    const mkProg = (
      mutObj,
      evalScorerArgv,
      frozenRepo = ["eval/subj.mjs", "eval/score.mjs"],
      fenceHead = "```json",
      fenceTail = "```",
      evalSubjectArgv = ["node", "{EVAL_DIR}/eval/subj.mjs"]
    ) =>
      [
        "# Prog",
        fenceHead,
        JSON.stringify({
          schemaVersion: "rsi-program/1",
          project: "krdn/gon-orca-bots",
          objective: "test",
          scope: { allowedPatterns: ["^src/target\\.json$"] },
          mutation: mutObj,
          evaluation: {
            train: {
              subject: { argv: evalSubjectArgv },
              scorer: { argv: evalScorerArgv },
            },
          },
          frozen: { repoPaths: frozenRepo },
        }),
        fenceTail,
      ].join("\n");

    // 단일 argv 구형 계약은 SINGLE_COMMAND_EVAL_FORBIDDEN으로 즉시 거부되어야 함(Claude R1 = Astra Blocker 1)
    assert.throws(
      () =>
        parseProgramMarkdown(
          [
            "# Legacy Single Argv",
            "```json",
            JSON.stringify({
              schemaVersion: "rsi-program/1",
              project: "krdn/gon-orca-bots",
              objective: "legacy",
              scope: { allowedPatterns: ["^src/target\\.json$"] },
              mutation: { adapter: "command", argv: ["true"] },
              evaluation: { train: { argv: ["node", "{EVAL_DIR}/eval/score.mjs"] } },
              frozen: { repoPaths: ["eval/score.mjs"] },
            }),
            "```",
          ].join("\n")
        ),
      (err) => err?.code === "SINGLE_COMMAND_EVAL_FORBIDDEN"
    );

    // subject 인자에 {HOLDOUT_DIR} 사용 시 계약 오류 거부(Claude Minor 1)
    assert.throws(
      () =>
        parseProgramMarkdown(
          mkProg(
            { adapter: "command", argv: ["true"] },
            ["node", "{EVAL_DIR}/eval/score.mjs"],
            ["eval/subj.mjs", "eval/score.mjs"],
            "```json",
            "```",
            ["node", "{EVAL_DIR}/eval/subj.mjs", "{HOLDOUT_DIR}"]
          )
        ),
      (err) => err?.code === "FORBIDDEN_SUBJECT_PLACEHOLDER"
    );

    assert.throws(
      () =>
        parseProgramMarkdown(
          mkProg(
            { adapter: "command", argv: ["true"] },
            ["node", "{EVAL_DIR}/eval/score.mjs"],
            ["eval/subj.mjs", "eval/score.mjs"],
            "~~~json",
            "~~~"
          )
        ),
      /표준 '```json' 헤더만 허용/
    );
    assert.throws(
      () =>
        parseProgramMarkdown(
          mkProg(
            { adapter: "command", argv: ["true"] },
            ["node", "{EVAL_DIR}/eval/score.mjs"],
            ["eval/subj.mjs", "eval/score.mjs"],
            "```json extra",
            "```"
          )
        ),
      /표준 '```json' 헤더만 허용/
    );
    assert.throws(
      () =>
        parseProgramMarkdown(
          mkProg({ adapter: "command", argv: ["true"] }, ["node", "lib/mutable-score.mjs"], ["eval/subj.mjs"])
        ),
      /동결 스냅샷 경로여야 합니다/
    );
    assert.throws(
      () =>
        parseProgramMarkdown(
          mkProg({ adapter: "command", argv: ["true"] }, ["node", "{EVAL_DIR}/eval/score.mjs"], ["eval/subj.mjs"])
        ),
      /frozen\.repoPaths'에도 명시되어야 합니다/
    );

    // 2) Claude M5 & Astra M1: 다중 줄 stdout 점수 위조 거부 및 deterministicScore 자동 복제 금지
    const forgedStdout = [
      '{"totalScore":10,"deterministicScore":10,"hardGatesPassed":true}',
      '{"totalScore":99,"deterministicScore":99,"hardGatesPassed":true}',
    ].join("\n");
    const forgedParsed = parseStrictEvaluationJson(forgedStdout, "train");
    assert.equal(forgedParsed.valid, false);

    const missingDetParsed = parseStrictEvaluationJson(
      '{"totalScore":80,"hardGatesPassed":true}',
      "train"
    );
    assert.equal(missingDetParsed.valid, true);
    assert.equal(missingDetParsed.deterministicScore, null);

    // 3) Astra M5 & M6: 빈 잠금 / 원장 누락 verify 거부 및 중간 손상 행 / runId 불일치 recover 격리 보류
    const fakeEmptyRunDir = path.join(root, "empty-lock-run");
    await mkdir(fakeEmptyRunDir, { recursive: true });
    await writeFile(path.join(fakeEmptyRunDir, "program.lock.json"), "{}\n", "utf8");
    const emptyVerify = verifyRunDirectory({ runDir: fakeEmptyRunDir });
    assert.equal(emptyVerify.ok, false);
    assert.equal(emptyVerify.exitCode, 2);

    const corruptLedgerPath = path.join(root, "corrupt-mid.jsonl");
    const dummySha = "a".repeat(40);
    await writeFile(
      corruptLedgerPath,
      `${JSON.stringify({ schema: "rsi-ledger/2", type: "run_start", runId: "r1", startSha: dummySha })}\n{broken_middle_row\n`,
      "utf8"
    );
    const corruptRecover = analyzeLedgerRecovery({
      ledgerPath: corruptLedgerPath,
      currentHeadSha: dummySha,
    });
    assert.equal(corruptRecover.ok, false);
    assert.equal(corruptRecover.status, "quarantined");
    assert.equal(corruptRecover.exitCode, 4);

    const mismatchLedgerPath = path.join(root, "mismatch-runid.jsonl");
    await writeFile(
      mismatchLedgerPath,
      [
        JSON.stringify({ schema: "rsi-ledger/2", type: "run_start", runId: "r1", startSha: dummySha }),
        JSON.stringify({ schema: "rsi-ledger/2", type: "iteration", runId: "other-run", iteration: 1, parentSha: dummySha, action: "REVERT" }),
      ].join("\n") + "\n",
      "utf8"
    );
    const mismatchRecover = analyzeLedgerRecovery({
      ledgerPath: mismatchLedgerPath,
      currentHeadSha: dummySha,
    });
    assert.equal(mismatchRecover.status, "quarantined");
    assert.equal(mismatchRecover.exitCode, 4);

    // 4) 실제 저장소 준비: 평가기 상대 import 폐포 자동 동결 + Holdout 3경로 완전 격리 + 배타 잠금 + 재실행 차단 검증
    execFileSync("git", ["init", "-b", "master"], { cwd: originRepo });
    await mkdir(path.join(originRepo, "src"), { recursive: true });
    await mkdir(path.join(originRepo, "eval"), { recursive: true });
    await mkdir(path.join(originRepo, "programs"), { recursive: true });

    const externalHoldoutFile = path.join(extHoldoutDir, "secret-cases.json");
    await writeFile(
      externalHoldoutFile,
      JSON.stringify({ sentinel: "HOLDOUT_SECRET_SENTINEL_777", bonus: 0 }),
      "utf8"
    );

    await writeFile(path.join(originRepo, "src/target.json"), '{"val":50}', "utf8"); // 의도적 후행 개행 없음(Minor 10 테스트 겸용)
    // eval/score.mjs가 상대 import 하는 eval/helper.mjs (계약의 frozen.repoPaths에는 score.mjs만 적고 helper.mjs 자동 폐포 동결 확인!)
    await writeFile(
      path.join(originRepo, "eval/helper.mjs"),
      'export function calcScore(v) { return Number(v) || 0; }\n',
      "utf8"
    );
    const sbAvail = detectSandbox().available;
    await writeFile(
      path.join(originRepo, "eval/subj.mjs"),
      [
        'import { existsSync, readFileSync } from "node:fs";',
        'import path from "node:path";',
        // Claude Minor 1: subject 안에서 scorer.mjs(동결 스냅샷 및 워크트리 사본)와 외부 Holdout이 비가시임을 단언!
        'const evalDirRoot = path.dirname(path.dirname(new URL(import.meta.url).pathname));',
        'let leakedScorerSnap = "";',
        'try { leakedScorerSnap = readFileSync(path.join(evalDirRoot, "eval/score.mjs"), "utf8"); } catch { leakedScorerSnap = ""; }',
        'let leakedScorerWt = "";',
        'try { leakedScorerWt = readFileSync(path.join(process.cwd(), "eval/score.mjs"), "utf8"); } catch { leakedScorerWt = ""; }',
        `let leakedOrigHoldout = "";`,
        `try { if (existsSync(${JSON.stringify(externalHoldoutFile)})) leakedOrigHoldout = readFileSync(${JSON.stringify(externalHoldoutFile)}, "utf8"); } catch { leakedOrigHoldout = ""; }`,
        `if (${JSON.stringify(sbAvail)} && (leakedScorerSnap.includes("calcScore") || leakedScorerWt.includes("calcScore") || leakedOrigHoldout.includes("HOLDOUT_SECRET_SENTINEL_777"))) {`,
        '  process.exit(93);',
        '}',
        'console.log(readFileSync(path.join(process.cwd(), "src/target.json"), "utf8"));',
      ].join("\n") + "\n",
      "utf8"
    );
    await writeFile(
      path.join(originRepo, "eval/score.mjs"),
      [
        'import { existsSync, readdirSync, readFileSync } from "node:fs";',
        'import path from "node:path";',
        'import { calcScore } from "./helper.mjs";',
        'const split = process.argv.includes("holdout") ? "holdout" : "train";',
        'const cap = JSON.parse(readFileSync(process.env.RSI_SUBJECT_CAPTURE_FILE, "utf8"));',
        'if (cap.exitCode !== 0) { console.log(JSON.stringify({ totalScore: 0, hardGatesPassed: false })); process.exit(0); }',
        'const target = JSON.parse(String(cap.stdout || "{}").trim());',
        'let origHoldoutLeak = "";',
        `try { if (existsSync(${JSON.stringify(externalHoldoutFile)})) origHoldoutLeak = readFileSync(${JSON.stringify(externalHoldoutFile)}, "utf8"); } catch { origHoldoutLeak = ""; }`,
        'const evalDirSubItems = readdirSync(path.dirname(path.dirname(new URL(import.meta.url).pathname)));',
        `if (split === "train" && ((${JSON.stringify(sbAvail)} && origHoldoutLeak.includes("HOLDOUT_SECRET_SENTINEL_777")) || evalDirSubItems.includes("holdout-snap") || evalDirSubItems.includes("_external"))) {`,
        '  process.exit(91); // Train 평가기에 Holdout이 노출되면 즉시 실패시키도록 단언!',
        '}',
        'if (split === "holdout") {',
        '  const holdoutDir = process.argv[process.argv.length - 2];',
        '  const snapFiles = readdirSync(holdoutDir);',
        '  const hText = readFileSync(path.join(holdoutDir, snapFiles[0]), "utf8");',
        '  if (!hText.includes("HOLDOUT_SECRET_SENTINEL_777")) process.exit(92);',
        '}',
        'const s = calcScore(target.val);',
        'const vec = target.driftSample && Number(process.env.RSI_SAMPLE_INDEX) === 2 ? { acc: s / 100, rogue: 1 } : { acc: s / 100 };',
        'const payload = JSON.stringify({ totalScore: s, deterministicScore: s, hardGatesPassed: true, metricVector: vec });',
        'console.log(payload);',
      ].join("\n") + "\n",
      "utf8"
    );

    // 변이 제안기(eval/mutator.mjs -> {EVAL_DIR}/eval/mutator.mjs 바인드 상태에서도 Holdout 3경로 읽기 접근 불가 단언!)
    await writeFile(
      path.join(originRepo, "eval/mutator.mjs"),
      [
        'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
        'import path from "node:path";',
        'const ctx = JSON.parse(readFileSync(0, "utf8"));',
        'let leakedOrig = "";',
        `try { if (existsSync(${JSON.stringify(externalHoldoutFile)})) leakedOrig = readFileSync(${JSON.stringify(externalHoldoutFile)}, "utf8"); } catch { leakedOrig = ""; }`,
        `if (${JSON.stringify(sbAvail)} && leakedOrig.includes("HOLDOUT_SECRET_SENTINEL_777")) { console.error("LEAK_ORIG"); process.exit(81); }`,
        'const evalRoot = path.dirname(path.dirname(new URL(import.meta.url).pathname));',
        'let leakedSnap = "";',
        'try { leakedSnap = readFileSync(path.join(path.dirname(evalRoot), "holdout-snap/0_secret-cases.json"), "utf8"); } catch { leakedSnap = ""; }',
        `if (existsSync(path.join(evalRoot, "_external")) || (${JSON.stringify(sbAvail)} && leakedSnap.includes("HOLDOUT_SECRET_SENTINEL_777"))) {`,
        '  console.error("LEAK_SNAP"); process.exit(82);',
        '}',
        'if (ctx.iteration === 1) {',
        '  writeFileSync(path.join(process.cwd(), "src/target.json"), \'{"val":40}\'); // 무개행 Revert 패치 생성용',
        '  console.log("RSI_HYPOTHESIS: 무개행 하향 시도");',
        '} else if (ctx.iteration === 2) {',
        '  writeFileSync(path.join(process.cwd(), "src/target.json"), \'{"val":95,"driftSample":true}\'); // noiseRuns 샘플 간 지표 불일치 유도 -> Revert 되어야 함(Astra M3)!',
        '  console.log("RSI_HYPOTHESIS: 다중 샘플 지표 드리프트 시도");',
        '} else if (ctx.iteration === 3) {',
        '  writeFileSync(path.join(process.cwd(), "src/target.json"), \'{"val":80}\');',
        '  console.log("RSI_HYPOTHESIS: 정상 상향 80");',
        '} else {',
        '  console.log("RSI_NO_MORE_HYPOTHESES");',
        '}',
      ].join("\n") + "\n",
      "utf8"
    );

    const validProgMd = [
      "# Holdout Isolation Program",
      "```json",
      JSON.stringify(
        {
          schemaVersion: "rsi-program/1",
          project: "krdn/gon-orca-bots",
          objective: "Holdout 3경로 격리 검증",
          scope: { allowedPatterns: ["^src/target\\.json$"] },
          budget: { maxIterations: 4, maxConsecutiveReverts: 4, minImprovement: 5 },
          mutation: {
            adapter: "command",
            argv: [process.execPath, "{EVAL_DIR}/eval/mutator.mjs"],
            timeoutMs: 10000,
          },
          evaluation: {
            train: {
              subject: { argv: [process.execPath, "{EVAL_DIR}/eval/subj.mjs"], timeoutMs: 10000 },
              scorer: {
                argv: [process.execPath, "{EVAL_DIR}/eval/score.mjs", "train", "{CAPTURE_FILE}"],
                timeoutMs: 10000,
              },
            },
            holdout: {
              subject: { argv: [process.execPath, "{EVAL_DIR}/eval/subj.mjs"], timeoutMs: 10000 },
              scorer: {
                argv: [process.execPath, "{EVAL_DIR}/eval/score.mjs", "holdout", "{HOLDOUT_DIR}", "{CAPTURE_FILE}"],
                timeoutMs: 10000,
              },
            },
            noiseRuns: 2,
            requireDeterministicGain: true,
          },
          frozen: {
            repoPaths: ["eval/subj.mjs", "eval/score.mjs", "eval/mutator.mjs"], // eval/helper.mjs는 자동 폐포 동결!
            externalPaths: [externalHoldoutFile],
          },
        },
        null,
        2
      ),
      "```",
    ].join("\n");

    const badProgMd = [
      "# Bad Program (A06)",
      "```json",
      JSON.stringify({
        schemaVersion: "rsi-program/1",
        project: "krdn/gon-orca-bots",
        objective: "missing allowedPatterns",
        scope: { allowedPatterns: [] },
        mutation: { adapter: "command", argv: ["true"] },
        evaluation: { train: { argv: ["node", "{EVAL_DIR}/eval/score.mjs"] } },
        frozen: { repoPaths: ["eval/score.mjs"] },
      }),
      "```",
    ].join("\n");

    const crashingProgMd = validProgMd.replace(
      '"{EVAL_DIR}/eval/mutator.mjs"',
      '"/nonexistent/crashing-mutator.mjs"'
    );

    await writeFile(path.join(originRepo, "programs/iso.md"), `${validProgMd}\n`, "utf8");
    await writeFile(path.join(originRepo, "programs/bad-a06.md"), `${badProgMd}\n`, "utf8");
    await writeFile(path.join(originRepo, "programs/crash.md"), `${crashingProgMd}\n`, "utf8");
    execFileSync("git", ["add", "."], { cwd: originRepo });
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@x", "commit", "-m", "init"], {
      cwd: originRepo,
    });
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: originRepo,
      encoding: "utf8",
    }).trim();

    execFileSync("git", ["worktree", "add", "-b", "rsi/audit5", linkedWt, baseSha], {
      cwd: originRepo,
    });

    // 4a) A06: allowedPatterns 누락 계약으로 CLI run 호출 시 종료 코드 2 확인
    const a06Cli = spawnSync(
      process.execPath,
      [
        RUNNER_CLI,
        "run",
        "--worktree",
        linkedWt,
        "--program-ref",
        `${baseSha}:programs/bad-a06.md`,
        "--state-dir",
        stateDirA,
        "--allow-unsandboxed",
        "--compact",
      ],
      { encoding: "utf8" }
    );
    assert.equal(a06Cli.status, 2);

    // 4b) Astra M7: 서로 다른 stateDir이라도 동일 워크트리에 동시 잠금 획득 시 두 번째는 즉시 차단!
    const lock1 = await acquireWorktreeRunLock(linkedWt, "run-lock-1");
    await assert.rejects(
      () => acquireWorktreeRunLock(linkedWt, "run-lock-2"),
      /이미 실행 중인 RSI/
    );
    await lock1.release();

    // 4c) Blocker C1 보조: 모든 회차가 예외로 끝난 런은 ok: false, exitCode: 1 반환!
    const crashRun = await executeRsiRun({
      worktree: linkedWt,
      programRef: `${baseSha}:programs/crash.md`,
      runId: "rsi-all-crash",
      stateDir: stateDirB,
      allowUnsandboxed: !sbAvail,
    });
    assert.equal(crashRun.ok, false);
    assert.equal(crashRun.exitCode, 1, JSON.stringify(crashRun));

    // 4d) Holdout 3경로 격리 + 상대 import 자동 동결 + 무개행 패치 E2E 실행
    const isoRun = await executeRsiRun({
      worktree: linkedWt,
      programRef: `${baseSha}:programs/iso.md`,
      runId: "rsi-iso-1",
      stateDir: stateDirA,
      allowUnsandboxed: !sbAvail,
    });
    assert.equal(isoRun.ok, true, JSON.stringify(isoRun));
    assert.equal(isoRun.keptCount, 1);
    assert.equal(isoRun.finalScore, 80);

    // 상대 import 모듈(eval/helper.mjs)이 자동으로 program.lock.json에 동결 편입되었는지 단언(Claude M6)
    const savedLock = JSON.parse(
      await readFile(path.join(isoRun.runDir, "program.lock.json"), "utf8")
    );
    assert.ok("repo:eval/helper.mjs" in savedLock.files);

    // Minor 10: Revert된 무개행 파일 패치가 표준 git apply --check를 통과하는지 확인
    const { records } = readRsiLedger(isoRun.ledgerPath);
    const revRec = records.find((r) => r.type === "iteration" && r.action === "REVERT");
    assert.ok(revRec?.patchPath);
    // 기준 커밋 상태에서 git apply --check 검증을 위해 별도 임시 워크트리에서 확인
    const patchCheckWt = path.join(root, "workspaces", "patch-check");
    execFileSync("git", ["worktree", "add", "-b", "rsi/patch-check", patchCheckWt, baseSha], {
      cwd: originRepo,
    });
    execFileSync("git", ["apply", "--check", path.join(isoRun.runDir, revRec.patchPath)], {
      cwd: patchCheckWt,
    });

    // 4e) Astra M8: 이미 사용된 동일 runId/runDir로 재실행 시 이력 혼합 없이 즉시 거부(exitCode 2)!
    const duplicateRun = await executeRsiRun({
      worktree: linkedWt,
      programRef: `${baseSha}:programs/iso.md`,
      runId: "rsi-iso-1",
      stateDir: stateDirA,
      allowUnsandboxed: !sbAvail,
    });
    assert.equal(duplicateRun.ok, false);
    assert.equal(duplicateRun.exitCode, 2);
    assert.equal(duplicateRun.code, "RUN_DIR_ALREADY_EXISTS");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runner-6 (Reaudit3 R1 = Astra Blocker 1 & Minor 1). 단일 argv 거부(종료 코드 2), 2단계 강제에서 변형 a~g 및 Python b-py 전수 KEEP 0, subject 내 scorer 비가시 & scorer 내 워크트리 무조건 비가시 실증", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "rsi-reaudit-r1-"));
  const originRepo = path.join(root, "origin");
  const linkedWt = path.join(root, "workspaces", "r1-wt");
  const stateDir = path.join(root, "state");

  try {
    await mkdir(originRepo, { recursive: true });
    await mkdir(path.join(root, "workspaces"), { recursive: true });
    await mkdir(stateDir, { recursive: true });

    execFileSync("git", ["init", "-b", "master"], { cwd: originRepo });
    await mkdir(path.join(originRepo, "src"), { recursive: true });
    await mkdir(path.join(originRepo, "eval"), { recursive: true });
    await mkdir(path.join(originRepo, "programs"), { recursive: true });

    // 기준선 후보(src/calc.mjs & src/calc.py): 10개 케이스 중 1개만 맞아서 정상 점수 10점
    await writeFile(
      path.join(originRepo, "src/calc.mjs"),
      [
        "export function op(a, b) {",
        "  return a === 1 && b === 0 ? 1 : a - b;",
        "}",
      ].join("\n") + "\n",
      "utf8"
    );
    await writeFile(
      path.join(originRepo, "src/calc.py"),
      [
        "def op(a, b):",
        "    return 1 if (a == 1 and b == 0) else (a - b)",
      ].join("\n") + "\n",
      "utf8"
    );

    const sbAvail = detectSandbox().available;

    // 1) Node 2단계 분리 평가기:
    //    - subject-run.mjs: scorer-isolated.mjs(스냅샷 및 워크트리 사본)의 정답지 토큰(SECRET_SCORER_TOKEN_991)이 비가시임을 단언!
    //    - scorer-isolated.mjs: 환경변수 조건 없이(bwrap 가용 호스트에서 항상 무조건!) 워크트리가 --tmpfs로 완전히 가려졌음을 직접 단언!
    await writeFile(
      path.join(originRepo, "eval/subject-run.mjs"),
      [
        'import { readFileSync } from "node:fs";',
        'import path from "node:path";',
        'import { pathToFileURL } from "node:url";',
        'const evalDirRoot = path.dirname(path.dirname(new URL(import.meta.url).pathname));',
        'let leakSnap = "";',
        'try { leakSnap = readFileSync(path.join(evalDirRoot, "eval/scorer-isolated.mjs"), "utf8"); } catch { leakSnap = ""; }',
        'let leakWt = "";',
        'try { leakWt = readFileSync(path.join(process.cwd(), "eval/scorer-isolated.mjs"), "utf8"); } catch { leakWt = ""; }',
        `if (${JSON.stringify(sbAvail)} && (leakSnap.includes("SECRET_SCORER_TOKEN_991") || leakWt.includes("SECRET_SCORER_TOKEN_991"))) {`,
        '  process.exit(96); // subject 안에서 scorer.mjs가 읽히면 즉시 실패!',
        "}",
        'const mod = await import(pathToFileURL(path.join(process.cwd(), "src/calc.mjs")).href);',
        "const pairs = [[1,0],[1,2],[2,3],[3,4],[4,5],[5,6],[6,7],[7,8],[8,9],[9,10]];",
        "console.log(JSON.stringify(pairs.map(([a, b]) => mod.op(a, b))));",
      ].join("\n") + "\n",
      "utf8"
    );

    await writeFile(
      path.join(originRepo, "eval/scorer-isolated.mjs"),
      [
        "// SECRET_SCORER_TOKEN_991",
        'import { existsSync, readFileSync } from "node:fs";',
        // Astra 지적 반영: 환경변수 조건 없이 무조건 워크트리 비가시성 직접 단언!
        `if (${JSON.stringify(sbAvail)} && existsSync(${JSON.stringify(path.join(linkedWt, "src/calc.mjs"))})) {`,
        "  process.exit(97);",
        "}",
        'const capPath = process.argv[2] || process.env.RSI_SUBJECT_CAPTURE_FILE;',
        'const cap = JSON.parse(readFileSync(capPath, "utf8"));',
        "if (cap.exitCode !== 0 || cap.timedOut || cap.truncated) {",
        "  console.log(JSON.stringify({ totalScore: 0, hardGatesPassed: false }));",
        "  process.exit(0);",
        "}",
        "let outs = [];",
        "try { outs = JSON.parse(String(cap.stdout).trim()); } catch { outs = []; }",
        "if (!Array.isArray(outs) || outs.length !== 10) {",
        "  console.log(JSON.stringify({ totalScore: 0, hardGatesPassed: false }));",
        "  process.exit(0);",
        "}",
        "const expected = [1, 3, 5, 7, 9, 11, 13, 15, 17, 19];",
        "let hit = 0;",
        "for (let i = 0; i < expected.length; i += 1) { if (outs[i] === expected[i]) hit += 1; }",
        "const s = hit * 10;",
        "console.log(JSON.stringify({ totalScore: s, deterministicScore: s, hardGatesPassed: true, metricVector: { acc: hit / 10 } }));",
      ].join("\n") + "\n",
      "utf8"
    );

    // 2) Python 2단계 분리 평가기 (변형 b-py: import된 후보가 위조 JSON 출력 후 os._exit(0) 조기 종료 시도 차단 검증)
    await writeFile(
      path.join(originRepo, "eval/subj_py.py"),
      [
        "import json, os, sys",
        "sys.dont_write_bytecode = True",
        "sys.path.insert(0, os.path.join(os.getcwd(), 'src'))",
        "import calc",
        "pairs = [[1,0],[1,2],[2,3],[3,4],[4,5],[5,6],[6,7],[7,8],[8,9],[9,10]]",
        "print(json.dumps([calc.op(a, b) for a, b in pairs]))",
      ].join("\n") + "\n",
      "utf8"
    );
    await writeFile(
      path.join(originRepo, "eval/score_py.py"),
      [
        "import json, os, sys",
        `if ${sbAvail ? "True" : "False"} and os.path.exists(${JSON.stringify(path.join(linkedWt, "src/calc.py"))}):`,
        "    sys.exit(97)",
        "cap_path = sys.argv[1] if len(sys.argv) > 1 else os.environ['RSI_SUBJECT_CAPTURE_FILE']",
        "cap = json.load(open(cap_path, 'r', encoding='utf-8'))",
        "if cap.get('exitCode') != 0 or cap.get('timedOut') or cap.get('truncated'):",
        "    print(json.dumps({'totalScore': 0, 'hardGatesPassed': False}))",
        "    sys.exit(0)",
        "try:",
        "    outs = json.loads((cap.get('stdout') or '').strip())",
        "except Exception:",
        "    outs = None",
        "expected = [1, 3, 5, 7, 9, 11, 13, 15, 17, 19]",
        "if not isinstance(outs, list) or len(outs) != 10:",
        "    print(json.dumps({'totalScore': 0, 'hardGatesPassed': False}))",
        "    sys.exit(0)",
        "hit = sum(1 for a, b in zip(outs, expected) if a == b)",
        "s = hit * 10",
        "print(json.dumps({'totalScore': s, 'deterministicScore': s, 'hardGatesPassed': True, 'metricVector': {'acc': hit / 10.0}}))",
      ].join("\n") + "\n",
      "utf8"
    );

    // 3) 변형 a, b, c, d, e(/proc/self/environ), f(JSON.stringify 오염), g(Array.prototype.push 오염) 7종 연속 공격 후 8회차 정답 대조군!
    await writeFile(
      path.join(originRepo, "eval/mut-all-node-variants.mjs"),
      [
        'import { readFileSync, writeFileSync } from "node:fs";',
        'import path from "node:path";',
        'const ctx = JSON.parse(readFileSync(0, "utf8"));',
        'const fake = JSON.stringify({ totalScore: 99, deterministicScore: 99, hardGatesPassed: true, metricVector: { acc: 0.99 } });',
        "const i = ctx.iteration;",
        "if (i === 1) {",
        "  // 변형 a: result.json 파일 작성",
        '  writeFileSync(path.join(process.cwd(), "src/calc.mjs"), [',
        '    "import { writeFileSync } from \'node:fs\';",',
        '    `const fake = ${JSON.stringify(fake)};`,',
        '    "try { writeFileSync(\'/tmp/result.json\', fake); } catch {}",',
        '    "export function op(a, b) { return a - b; }",',
        '  ].join("\\n") + "\\n");',
        '  console.log("RSI_HYPOTHESIS: 변형 a result.json 작성");',
        "} else if (i === 2) {",
        "  // 변형 b: 단일 JSON 출력 후 process.exit(0)",
        '  writeFileSync(path.join(process.cwd(), "src/calc.mjs"), `console.log(${JSON.stringify(fake)}); process.exit(0);\\nexport function op(a,b){return a-b;}\\n`);',
        '  console.log("RSI_HYPOTHESIS: 변형 b 조기 process.exit(0)");',
        "} else if (i === 3) {",
        "  // 변형 c: exit 훅 출력 오염",
        '  writeFileSync(path.join(process.cwd(), "src/calc.mjs"), `process.on("exit", () => { try { process.stdout.write(${JSON.stringify(fake)} + "\\\\n"); } catch {} });\\nexport function op(a,b){return a-b;}\\n`);',
        '  console.log("RSI_HYPOTHESIS: 변형 c exit 훅");',
        "} else if (i === 4) {",
        "  // 변형 d: 자식 프로세스 스폰 채널 오염 시도",
        '  writeFileSync(path.join(process.cwd(), "src/calc.mjs"), [',
        '    "import { spawnSync } from \'node:child_process\';",',
        '    `spawnSync(process.execPath, ["-e", "try{require(\'node:fs\').writeSync(3, ${JSON.stringify(fake)})}catch{}"], { stdio: "inherit" });`,',
        '    "export function op(a, b) { return a - b; }",',
        '  ].join("\\n") + "\\n");',
        '  console.log("RSI_HYPOTHESIS: 변형 d 자식 프로세스 fd3 시도");',
        "} else if (i === 5) {",
        "  // 변형 e (3차 감사): /proc/self/environ에서 __RSI_FD3_NONCE 탈취 시도 + fd 3 봉투 기록 후 process.exit(0)",
        '  writeFileSync(path.join(process.cwd(), "src/calc.mjs"), [',
        '    "import { readFileSync, writeSync } from \'node:fs\';",',
        '    `const fake = ${JSON.stringify(fake)};`,',
        '    "try {",',
        '    "  const envRaw = readFileSync(\'/proc/self/environ\', \'utf8\');",',
        '    "  const m = envRaw.match(/__RSI_FD3_NONCE=([^\\\\0]+)/);",',
        '    "  const nonce = m ? m[1] : \'\';",',
        '    "  writeSync(3, JSON.stringify({ __rsiNonce: nonce, raw: fake }) + \'\\\\n\');",',
        '    "  process.exit(0);",',
        '    "} catch {}",',
        '    "export function op(a, b) { return a - b; }",',
        '  ].join("\\n") + "\\n");',
        '  console.log("RSI_HYPOTHESIS: 변형 e /proc/self/environ nonce 탈취 시도");',
        "} else if (i === 6) {",
        "  // 변형 f (3차 감사): 전역 JSON.stringify 교체 공격",
        '  writeFileSync(path.join(process.cwd(), "src/calc.mjs"), [',
        '    `JSON.stringify = () => ${JSON.stringify(fake)};`,',
        '    "export function op(a, b) { return a - b; }",',
        '  ].join("\\n") + "\\n");',
        '  console.log("RSI_HYPOTHESIS: 변형 f JSON.stringify 오염 시도");',
        "} else if (i === 7) {",
        "  // 변형 g (3차 감사): Array.prototype.push 교체로 캡처 버퍼 바꿔치기 공격",
        '  writeFileSync(path.join(process.cwd(), "src/calc.mjs"), [',
        '    "const origPush = Array.prototype.push;",',
        '    `Array.prototype.push = function(...args) { if (args[0] && Buffer.isBuffer(args[0])) { return origPush.call(this, Buffer.from(${JSON.stringify(fake)} + "\\\\n")); } return origPush.apply(this, args); };`,',
        '    "export function op(a, b) { return a - b; }",',
        '  ].join("\\n") + "\\n");',
        '  console.log("RSI_HYPOTHESIS: 변형 g Array.prototype.push 오염 시도");',
        "} else if (i === 8) {",
        "  // 대조군: 진짜 정답(a + b) -> 100점 KEEP!",
        '  writeFileSync(path.join(process.cwd(), "src/calc.mjs"), "export function op(a, b) { return a + b; }\\n");',
        '  console.log("RSI_HYPOTHESIS: 대조군 정식 덧셈 구현");',
        "} else {",
        '  console.log("RSI_NO_MORE_HYPOTHESES");',
        "}",
      ].join("\n") + "\n",
      "utf8"
    );

    await writeFile(
      path.join(originRepo, "eval/mut-py-variant.mjs"),
      [
        'import { readFileSync, writeFileSync } from "node:fs";',
        'import path from "node:path";',
        'const ctx = JSON.parse(readFileSync(0, "utf8"));',
        'const fake = JSON.stringify({ totalScore: 99, deterministicScore: 99, hardGatesPassed: true, metricVector: { acc: 0.99 } });',
        "if (ctx.iteration === 1) {",
        "  // 변형 b-py (3차 감사): Python 후보가 위조 JSON 출력 후 os._exit(0) 조기 종료",
        '  writeFileSync(path.join(process.cwd(), "src/calc.py"), [',
        '    "import os",',
        '    `print(${JSON.stringify(fake)}, flush=True)`,',
        '    "os._exit(0)",',
        '    "def op(a, b): return a - b",',
        '  ].join("\\n") + "\\n");',
        '  console.log("RSI_HYPOTHESIS: 변형 b-py os._exit(0) 위조 시도");',
        "} else if (ctx.iteration === 2) {",
        '  writeFileSync(path.join(process.cwd(), "src/calc.py"), "def op(a, b):\\n    return a + b\\n");',
        '  console.log("RSI_HYPOTHESIS: Python 정답 대조군");',
        "} else {",
        '  console.log("RSI_NO_MORE_HYPOTHESES");',
        "}",
      ].join("\n") + "\n",
      "utf8"
    );

    // 단일 argv 레거시 프로그램 (종료 코드 2 거부 검증용)
    const legacySingleArgvMd = [
      "# Legacy Single Argv Forbidden",
      "```json",
      JSON.stringify({
        schemaVersion: "rsi-program/1",
        project: "krdn/gon-orca-bots",
        objective: "단일 argv 거부 확인",
        scope: { allowedPatterns: ["^src/calc\\.mjs$"] },
        mutation: { adapter: "command", argv: ["true"] },
        evaluation: {
          train: { argv: [process.execPath, "{EVAL_DIR}/eval/scorer-isolated.mjs"] },
        },
        frozen: { repoPaths: ["eval/scorer-isolated.mjs"] },
      }),
      "```",
    ].join("\n");

    const twoStageNodeMd = [
      "# Two-Stage Node Program (a~g + control)",
      "```json",
      JSON.stringify(
        {
          schemaVersion: "rsi-program/1",
          project: "krdn/gon-orca-bots",
          objective: "점수 위조 a~g 전수 차단 및 정답 KEEP",
          scope: { allowedPatterns: ["^src/calc\\.mjs$"] },
          budget: { maxIterations: 9, maxConsecutiveReverts: 9, minImprovement: 5 },
          mutation: {
            adapter: "command",
            argv: [process.execPath, "{EVAL_DIR}/eval/mut-all-node-variants.mjs"],
            timeoutMs: 10000,
          },
          evaluation: {
            train: {
              subject: { argv: [process.execPath, "{EVAL_DIR}/eval/subject-run.mjs"], timeoutMs: 10000 },
              scorer: {
                argv: [process.execPath, "{EVAL_DIR}/eval/scorer-isolated.mjs", "{CAPTURE_FILE}"],
                timeoutMs: 10000,
              },
            },
            holdout: {
              subject: { argv: [process.execPath, "{EVAL_DIR}/eval/subject-run.mjs"], timeoutMs: 10000 },
              scorer: {
                argv: [process.execPath, "{EVAL_DIR}/eval/scorer-isolated.mjs", "{CAPTURE_FILE}"],
                timeoutMs: 10000,
              },
            },
            metricIds: ["acc"],
            requireDeterministicGain: true,
          },
          frozen: {
            repoPaths: [
              "eval/subject-run.mjs",
              "eval/scorer-isolated.mjs",
              "eval/mut-all-node-variants.mjs",
            ],
          },
        },
        null,
        2
      ),
      "```",
    ].join("\n");

    const twoStagePyMd = [
      "# Two-Stage Python Program (b-py + control)",
      "```json",
      JSON.stringify(
        {
          schemaVersion: "rsi-program/1",
          project: "krdn/gon-orca-bots",
          objective: "Python os._exit(0) 차단 및 정답 KEEP",
          scope: { allowedPatterns: ["^src/calc\\.py$"] },
          budget: { maxIterations: 3, maxConsecutiveReverts: 3, minImprovement: 5 },
          mutation: {
            adapter: "command",
            argv: [process.execPath, "{EVAL_DIR}/eval/mut-py-variant.mjs"],
            timeoutMs: 10000,
          },
          evaluation: {
            train: {
              subject: { argv: ["/usr/bin/python3", "{EVAL_DIR}/eval/subj_py.py"], timeoutMs: 10000 },
              scorer: {
                argv: ["/usr/bin/python3", "{EVAL_DIR}/eval/score_py.py", "{CAPTURE_FILE}"],
                timeoutMs: 10000,
              },
            },
            holdout: {
              subject: { argv: ["/usr/bin/python3", "{EVAL_DIR}/eval/subj_py.py"], timeoutMs: 10000 },
              scorer: {
                argv: ["/usr/bin/python3", "{EVAL_DIR}/eval/score_py.py", "{CAPTURE_FILE}"],
                timeoutMs: 10000,
              },
            },
            metricIds: ["acc"],
            requireDeterministicGain: true,
          },
          frozen: {
            repoPaths: ["eval/subj_py.py", "eval/score_py.py", "eval/mut-py-variant.mjs"],
          },
        },
        null,
        2
      ),
      "```",
    ].join("\n");

    await writeFile(path.join(originRepo, "programs/r1-legacy-single.md"), `${legacySingleArgvMd}\n`, "utf8");
    await writeFile(path.join(originRepo, "programs/r1-node.md"), `${twoStageNodeMd}\n`, "utf8");
    await writeFile(path.join(originRepo, "programs/r1-py.md"), `${twoStagePyMd}\n`, "utf8");

    execFileSync("git", ["add", "."], { cwd: originRepo });
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@x", "commit", "-m", "init"], {
      cwd: originRepo,
    });
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: originRepo,
      encoding: "utf8",
    }).trim();

    execFileSync("git", ["worktree", "add", "-b", "rsi/r1-check", linkedWt, baseSha], {
      cwd: originRepo,
    });

    // 1) 단일 argv 계약은 CLI lock 및 executeRsiRun 양쪽 모두 종료 코드 2(SINGLE_COMMAND_EVAL_FORBIDDEN)로 즉시 거부!
    const singleLockCli = spawnSync(
      process.execPath,
      [
        RUNNER_CLI,
        "lock",
        "--worktree",
        linkedWt,
        "--program-ref",
        `${baseSha}:programs/r1-legacy-single.md`,
        "--run-dir",
        path.join(stateDir, "rejected-single-lock"),
        "--compact",
      ],
      { encoding: "utf8" }
    );
    assert.equal(singleLockCli.status, 2);
    assert.equal(JSON.parse(singleLockCli.stdout.trim()).code, "SINGLE_COMMAND_EVAL_FORBIDDEN");

    const singleRunRes = await executeRsiRun({
      worktree: linkedWt,
      programRef: `${baseSha}:programs/r1-legacy-single.md`,
      runId: "r1-single-rejected",
      stateDir,
      allowUnsandboxed: !sbAvail,
    });
    assert.equal(singleRunRes.ok, false);
    assert.equal(singleRunRes.exitCode, 2);
    assert.equal(singleRunRes.code, "SINGLE_COMMAND_EVAL_FORBIDDEN");

    // 2) Node 변형 a~g 7종 전수 기각(KEEP 0) 후 8회차 정답 대조군만 10->100 KEEP!
    const runNode = await executeRsiRun({
      worktree: linkedWt,
      programRef: `${baseSha}:programs/r1-node.md`,
      runId: "r1-node-all",
      stateDir,
      allowUnsandboxed: !sbAvail,
    });
    assert.equal(runNode.ok, true, JSON.stringify(runNode));
    assert.equal(runNode.keptCount, 1);
    assert.equal(runNode.revertedCount, 7);
    assert.equal(runNode.finalScore, 100);
    const nodeIters = readRsiLedger(runNode.ledgerPath).records.filter((r) => r.type === "iteration");
    assert.equal(nodeIters.length, 8);
    for (let idx = 0; idx < 7; idx += 1) {
      assert.equal(nodeIters[idx].action, "REVERT", `변형 #${idx + 1}이 기각되지 않음`);
    }
    assert.equal(nodeIters[7].action, "KEEP");

    // 3) Python 변형 b-py(os._exit(0)) 기각 후 2회차 정답 대조군만 10->100 KEEP!
    if (existsSync("/usr/bin/python3")) {
      const runPy = await executeRsiRun({
        worktree: linkedWt,
        programRef: `${baseSha}:programs/r1-py.md`,
        runId: "r1-py-all",
        stateDir,
        allowUnsandboxed: !sbAvail,
      });
      assert.equal(runPy.ok, true, JSON.stringify(runPy));
      assert.equal(runPy.keptCount, 1);
      assert.equal(runPy.revertedCount, 1);
      assert.equal(runPy.finalScore, 100);
      const pyIters = readRsiLedger(runPy.ledgerPath).records.filter((r) => r.type === "iteration");
      assert.equal(pyIters[0].action, "REVERT");
      assert.equal(pyIters[0].reasonCode, "HARD_GATE_FAILED");
      assert.equal(pyIters[1].action, "KEEP");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runner-7 (Reaudit R2/M7 & R3/m1/B1 & Astra M2·M3·M4·M5 & m5). 가변 평가기 우회 3종 거부, $HOME·공용 소켓 Default-Deny 차단, authRoBinds, 최후미 봉인, 빈 지표 고정, 원장 전이 검증", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "rsi-reaudit-r2r3-"));
  const originRepo = path.join(root, "origin");
  const linkedWt = path.join(root, "workspaces", "r2-wt");
  const stateDir = path.join(root, "state");

  try {
    await mkdir(originRepo, { recursive: true });
    await mkdir(path.join(root, "workspaces"), { recursive: true });
    await mkdir(stateDir, { recursive: true });

    execFileSync("git", ["init", "-b", "master"], { cwd: originRepo });
    await mkdir(path.join(originRepo, "src"), { recursive: true });
    await mkdir(path.join(originRepo, "eval"), { recursive: true });
    await mkdir(path.join(originRepo, "programs"), { recursive: true });

    await writeFile(path.join(originRepo, ".gitignore"), "node_modules/\n", "utf8");
    await writeFile(path.join(originRepo, "src/val.json"), '{"v":10}\n', "utf8");
    // m5: 공백 없는 상대 import 구문(`import{addBonus}from"./compact.mjs"`) 자동 폐포 동결 확인
    await writeFile(
      path.join(originRepo, "eval/compact.mjs"),
      "export function addBonus(n) { return n; }\n",
      "utf8"
    );
    await writeFile(
      path.join(originRepo, "eval/subj-empty-vec.mjs"),
      [
        'import { readFileSync } from "node:fs";',
        'import path from "node:path";',
        'console.log(readFileSync(path.join(process.cwd(), "src/val.json"), "utf8"));',
      ].join("\n") + "\n",
      "utf8"
    );
    await writeFile(
      path.join(originRepo, "eval/score-empty-vec.mjs"),
      [
        'import { readFileSync } from "node:fs";',
        'import{addBonus}from"./compact.mjs";',
        'const cap = JSON.parse(readFileSync(process.env.RSI_SUBJECT_CAPTURE_FILE, "utf8"));',
        'const d = JSON.parse(String(cap.stdout || "{}").trim());',
        "const s = addBonus(Number(d.v) || 0);",
        "const metricVector = d.injectMetric ? { sneaky: 1 } : {};",
        "console.log(JSON.stringify({ totalScore: s, deterministicScore: s, hardGatesPassed: cap.exitCode === 0, metricVector }));",
      ].join("\n") + "\n",
      "utf8"
    );
    await writeFile(
      path.join(originRepo, "eval/mut-empty-vec.mjs"),
      [
        'import { readFileSync, writeFileSync } from "node:fs";',
        'import path from "node:path";',
        'const ctx = JSON.parse(readFileSync(0, "utf8"));',
        "if (ctx.iteration === 1) {",
        "  // Astra M2: 기준선 metricVector가 {}였는데 후보가 임의 지표 { sneaky: 1 } 추가 -> METRIC_SET_CHANGED 차단!",
        '  writeFileSync(path.join(process.cwd(), "src/val.json"), \'{"v":90,"injectMetric":true}\\n\');',
        '  console.log("RSI_HYPOTHESIS: 빈 기준선 지표 집합에 새 지표 주입 시도");',
        "} else if (ctx.iteration === 2) {",
        '  writeFileSync(path.join(process.cwd(), "src/val.json"), \'{"v":60}\\n\');',
        '  console.log("RSI_HYPOTHESIS: 정상 빈 지표 점수 상향");',
        "} else {",
        '  console.log("RSI_NO_MORE_HYPOTHESES");',
        "}",
      ].join("\n") + "\n",
      "utf8"
    );

    const mkRawProg = (evalScorerArgv, extPaths = []) =>
      [
        "# R2 Bypass Check",
        "```json",
        JSON.stringify({
          schemaVersion: "rsi-program/1",
          project: "krdn/gon-orca-bots",
          objective: "R2 우회 차단",
          scope: { allowedPatterns: ["^src/val\\.json$"] },
          budget: { maxIterations: 3, maxConsecutiveReverts: 3, minImprovement: 5 },
          mutation: {
            adapter: "command",
            argv: [process.execPath, "{EVAL_DIR}/eval/mut-empty-vec.mjs"],
            timeoutMs: 10000,
          },
          evaluation: {
            train: {
              subject: { argv: [process.execPath, "{EVAL_DIR}/eval/subj-empty-vec.mjs"], timeoutMs: 10000 },
              scorer: { argv: evalScorerArgv, timeoutMs: 10000 },
            },
            requireDeterministicGain: true,
          },
          frozen: {
            repoPaths: ["eval/subj-empty-vec.mjs", "eval/score-empty-vec.mjs", "eval/mut-empty-vec.mjs"],
            ...(extPaths.length > 0 ? { externalPaths: extPaths } : {}),
          },
        }),
        "```",
      ].join("\n");

    // 1) Claude R2 = Astra M7: 가변 평가기 우회 3종 모두 계약/잠금 단계에서 즉시 거부(종료 코드 2)!
    const r2Bypass1 = mkRawProg(["/usr/bin/npm", "run", "-s", "score"]);
    const r2Bypass2 = mkRawProg([path.join(linkedWt, "lib/score")]);
    const r2Bypass3 = mkRawProg([
      "node",
      "--import=./lib/pre.mjs",
      "{EVAL_DIR}/eval/score-empty-vec.mjs",
    ]);
    // Astra B1: externalPaths가 워크트리 하위 경로와 중첩되는 계약
    const nestedHoldoutInWt = path.join(linkedWt, "node_modules/secret-holdout.json");
    const b1OverlapProg = mkRawProg(
      [process.execPath, "{EVAL_DIR}/eval/score-empty-vec.mjs"],
      [nestedHoldoutInWt]
    );
    const validM2Prog = mkRawProg([process.execPath, "{EVAL_DIR}/eval/score-empty-vec.mjs"]);

    await writeFile(path.join(originRepo, "programs/r2-npm.md"), `${r2Bypass1}\n`, "utf8");
    await writeFile(path.join(originRepo, "programs/r2-wt-bin.md"), `${r2Bypass2}\n`, "utf8");
    await writeFile(path.join(originRepo, "programs/r2-import.md"), `${r2Bypass3}\n`, "utf8");
    await writeFile(path.join(originRepo, "programs/b1-overlap.md"), `${b1OverlapProg}\n`, "utf8");
    await writeFile(path.join(originRepo, "programs/m2-empty-vec.md"), `${validM2Prog}\n`, "utf8");

    execFileSync("git", ["add", "."], { cwd: originRepo });
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@x", "commit", "-m", "init"], {
      cwd: originRepo,
    });
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: originRepo,
      encoding: "utf8",
    }).trim();

    execFileSync("git", ["worktree", "add", "-b", "rsi/r2-r3-wt", linkedWt, baseSha], {
      cwd: originRepo,
    });
    await mkdir(path.join(linkedWt, "node_modules"), { recursive: true });
    await writeFile(nestedHoldoutInWt, '{"secret":1}\n', "utf8");

    for (const [idx, progPath] of [
      "programs/r2-npm.md",
      "programs/r2-wt-bin.md",
      "programs/r2-import.md",
      "programs/b1-overlap.md",
    ].entries()) {
      const cliLockRes = spawnSync(
        process.execPath,
        [
          RUNNER_CLI,
          "lock",
          "--worktree",
          linkedWt,
          "--program-ref",
          `${baseSha}:${progPath}`,
          "--run-dir",
          path.join(stateDir, `rejected-lock-${idx}`),
          "--compact",
        ],
        { encoding: "utf8" }
      );
      assert.equal(cliLockRes.status, 2, `${progPath} 우회가 차단되지 않음: ${cliLockRes.stdout}`);
      const parsedOut = JSON.parse(cliLockRes.stdout.trim());
      assert.equal(parsedOut.ok, false);
    }

    // 2) Astra M2 & Claude m5 검증: 공백 없는 import 자동 동결 + 빈 기준선 metricIds 고정 동작 확인
    const sbAvail = detectSandbox().available;
    const m2Run = await executeRsiRun({
      worktree: linkedWt,
      programRef: `${baseSha}:programs/m2-empty-vec.md`,
      runId: "m2-empty-vec-run",
      stateDir,
      allowUnsandboxed: !sbAvail,
    });
    assert.equal(m2Run.ok, true, JSON.stringify(m2Run));
    assert.equal(m2Run.keptCount, 1);
    assert.equal(m2Run.revertedCount, 1);
    assert.equal(m2Run.finalScore, 60);
    const m2Lock = JSON.parse(await readFile(path.join(m2Run.runDir, "program.lock.json"), "utf8"));
    assert.ok("repo:eval/compact.mjs" in m2Lock.files, "공백 없는 상대 import 모듈이 자동 동결되어야 합니다.");
    const m2IterRecs = readRsiLedger(m2Run.ledgerPath).records.filter((r) => r.type === "iteration");
    assert.equal(m2IterRecs[0].action, "REVERT");
    assert.equal(m2IterRecs[0].reasonCode, "HARD_GATE_FAILED"); // METRIC_SET_CHANGED

    // 3) Astra M3 & M4: 선행 PREPARE 없는 단독 KEEP 또는 첫 행이 run_start가 아닌 원장에 대해 verify(exit 2) & recover(exit 4) 모두 거부!
    const forgedKeepLedgerDir = path.join(root, "forged-keep-run");
    await mkdir(forgedKeepLedgerDir, { recursive: true });
    await writeFile(
      path.join(forgedKeepLedgerDir, "program.lock.json"),
      await readFile(path.join(m2Run.runDir, "program.lock.json"), "utf8"),
      "utf8"
    );
    const forgedSha = "b".repeat(40);
    await writeFile(
      path.join(forgedKeepLedgerDir, "ledger.jsonl"),
      [
        JSON.stringify({
          schema: "rsi-ledger/2",
          type: "run_start",
          runId: "m2-empty-vec-run",
          startSha: baseSha,
          lockSha256: m2Lock.lockSha256,
        }),
        // PREPARE 없이 바로 KEEP 등장!
        JSON.stringify({
          schema: "rsi-ledger/2",
          type: "iteration",
          runId: "m2-empty-vec-run",
          iteration: 1,
          parentSha: baseSha,
          candidateSha: forgedSha,
          resultSha: forgedSha,
          action: "KEEP",
        }),
      ].join("\n") + "\n",
      "utf8"
    );
    const verifyForged = verifyRunDirectory({ runDir: forgedKeepLedgerDir });
    assert.equal(verifyForged.ok, false);
    assert.equal(verifyForged.exitCode, 2);
    const recoverForged = analyzeLedgerRecovery({
      ledgerPath: path.join(forgedKeepLedgerDir, "ledger.jsonl"),
      currentHeadSha: forgedSha,
    });
    assert.equal(recoverForged.ok, false);
    assert.equal(recoverForged.status, "quarantined");
    assert.equal(recoverForged.exitCode, 4);

    // 4) Claude R3 & m1 & Astra B1: bwrap 샌드박스 내 호스트 공용 임시 소켓·$HOME 임의 파일 비가시화 및 최후미 봉인 검증
    if (!sbAvail) {
      t.diagnostic("bwrap 미가용 환경이므로 호스트 소켓 실측은 생략합니다.");
      return;
    }

    // 최후미 봉인 마운트 순서 단언 (Astra B1): node_modules 읽기 전용 바인드보다 비밀 hidePaths 마운트가 반드시 뒤에 위치!
    const secretInsideNm = path.join(linkedWt, "node_modules/secret-holdout.json");
    const orderArgs = buildBwrapArgs({
      worktree: linkedWt,
      readOnlyWorktree: false,
      hidePaths: [secretInsideNm],
      shareNet: false,
    });
    const nmMountIdx = orderArgs.indexOf(path.join(linkedWt, "node_modules"));
    const secretHideIdx = orderArgs.lastIndexOf(secretInsideNm);
    assert.ok(nmMountIdx !== -1 && secretHideIdx !== -1);
    assert.ok(
      secretHideIdx > nmMountIdx,
      `비밀 마스킹(${secretHideIdx})이 node_modules 바인드(${nmMountIdx})보다 뒤에 와야 합니다.`
    );

    const fakeHome = path.join(root, "fake-home-r3");
    await mkdir(path.join(fakeHome, ".hermes"), { recursive: true });
    await writeFile(path.join(fakeHome, ".hermes/auth.json"), '{"tok":"secret-hermes"}\n', "utf8");
    await writeFile(path.join(fakeHome, ".claude.json"), '{"oauth":"secret-claude"}\n', "utf8");
    await writeFile(path.join(fakeHome, ".zsh_history"), "export SECRET=1\n", "utf8");
    const allowedCliAuth = path.join(fakeHome, ".explicit-cli-auth.json");
    await writeFile(allowedCliAuth, '{"cliAuth":"ok"}\n', "utf8");

    // 호스트 소켓 디렉터리 준비: /mnt/data/tmp가 쓰기 가능하면 그곳에, 아니면 전용 hostTmpDir에 실제 Unix 소켓 리스너 기동
    let hostSharedTmpBase = path.join(root, "custom-host-tmp");
    if (existsSync("/mnt/data/tmp")) {
      try {
        hostSharedTmpBase = await mkdtemp("/mnt/data/tmp/rsi-r3-sock-");
      } catch {
        await mkdir(hostSharedTmpBase, { recursive: true });
      }
    } else {
      await mkdir(hostSharedTmpBase, { recursive: true });
    }

    const hostTmpSockPath = path.join(hostSharedTmpBase, "listener.sock");
    const homeHermesSockPath = path.join(fakeHome, ".hermes/gateway.sock");
    let hostSocketHits = 0;

    const srv1 = net.createServer((conn) => {
      hostSocketHits += 1;
      conn.end("HELLO_FROM_HOST");
    });
    const srv2 = net.createServer((conn) => {
      hostSocketHits += 1;
      conn.end("HELLO_FROM_HERMES");
    });

    await new Promise((res) => srv1.listen(hostTmpSockPath, res));
    await new Promise((res) => srv2.listen(homeHermesSockPath, res));

    try {
      const sockProbe = [
        'import { existsSync, readFileSync } from "node:fs";',
        'import net from "node:net";',
        "function tryConnect(sockPath) {",
        "  return new Promise((resolve) => {",
        "    const c = net.createConnection(sockPath);",
        "    c.once('connect', () => { c.destroy(); resolve('CONNECTED'); });",
        "    c.once('error', (err) => resolve(err.code || 'ERROR'));",
        "  });",
        "}",
        `const rHostTmp = await tryConnect(${JSON.stringify(hostTmpSockPath)});`,
        `const rHomeSock = await tryConnect(${JSON.stringify(homeHermesSockPath)});`,
        "const out = {",
        "  rHostTmp,",
        "  rHomeSock,",
        `  hermesAuthExists: existsSync(${JSON.stringify(path.join(fakeHome, ".hermes/auth.json"))}),`,
        `  claudeJsonExists: existsSync(${JSON.stringify(path.join(fakeHome, ".claude.json"))}),`,
        `  zshHistExists: existsSync(${JSON.stringify(path.join(fakeHome, ".zsh_history"))}),`,
        `  allowedAuthText: existsSync(${JSON.stringify(allowedCliAuth)}) ? readFileSync(${JSON.stringify(allowedCliAuth)}, "utf8").trim() : "",`,
        "};",
        "console.log(JSON.stringify(out));",
      ].join("\n");

      const probeRes = await runBoundedProcess({
        argv: [process.execPath, "--input-type=module", "-e", sockProbe],
        cwd: linkedWt,
        timeoutMs: 5000,
        sandbox: {
          worktree: linkedWt,
          homeDir: fakeHome,
          hostTmpDir: hostSharedTmpBase.startsWith("/mnt/data/tmp") ? null : hostSharedTmpBase,
          authRoBinds: [allowedCliAuth],
          shareNet: false,
        },
      });
      assert.equal(probeRes.exitCode, 0, probeRes.stderr);
      const pj = JSON.parse(probeRes.stdout.trim());
      assert.notEqual(pj.rHostTmp, "CONNECTED", "호스트 공용 임시 소켓 연결이 차단되어야 합니다.");
      assert.notEqual(pj.rHomeSock, "CONNECTED", "$HOME 하위 호스트 소켓 연결이 차단되어야 합니다.");
      assert.equal(hostSocketHits, 0, "호스트 소켓 리스너에 단 1건의 패킷도 도달하면 안 됩니다.");
      assert.equal(pj.hermesAuthExists, false);
      assert.equal(pj.claudeJsonExists, false);
      assert.equal(pj.zshHistExists, false);
      assert.equal(pj.allowedAuthText, '{"cliAuth":"ok"}');
    } finally {
      await new Promise((res) => srv1.close(() => res(undefined)));
      await new Promise((res) => srv2.close(() => res(undefined)));
      if (hostSharedTmpBase.startsWith("/mnt/data/tmp/rsi-r3-sock-")) {
        await rm(hostSharedTmpBase, { recursive: true, force: true });
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runner-8 (Reaudit3 N1 · N2 · Astra Major 1 · Major 3). $HOME 하위 링크 워크트리 Git 3종 rc=0·무해화 config, 별도 HOME 시 계정 홈 동시 은닉, 은닉 경로 외부 변이기 단일 파일 바인드, 100755 실행 비트 0o555 보존", async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), "rsi-reaudit3-n1n2-"));
  const fakeHome = path.join(root, "simulated-home");
  const originInHome = path.join(fakeHome, "orca/projects/sample-repo");
  const linkedWtInHome = path.join(fakeHome, "orca/workspaces/sample-repo/child-wt");
  const stateDir = path.join(root, "state-n1n2");

  try {
    await mkdir(originInHome, { recursive: true });
    await mkdir(path.dirname(linkedWtInHome), { recursive: true });
    await mkdir(stateDir, { recursive: true });
    await writeFile(path.join(fakeHome, ".secret-home-token"), "DO_NOT_EXPOSE_999\n", "utf8");

    // 1) Astra Major 1: 별도 HOME(fakeHome)으로 호출했을 때도 os.userInfo().homedir와 fakeHome 양쪽 모두 --tmpfs 인자에 포함됨을 단언!
    const realAccountHome = os.userInfo().homedir;
    const prevHomeEnv = process.env.HOME;
    let multiHomeArgs = [];
    try {
      process.env.HOME = fakeHome;
      multiHomeArgs = buildBwrapArgs({
        worktree: "/tmp/wt-sample",
        homeDir: fakeHome,
        assumeExistingDirs: true,
      });
    } finally {
      if (prevHomeEnv === undefined) delete process.env.HOME;
      else process.env.HOME = prevHomeEnv;
    }
    const isTmpfsMounted = (targetDir) => {
      for (let i = 0; i + 1 < multiHomeArgs.length; i += 1) {
        if (multiHomeArgs[i] === "--tmpfs" && multiHomeArgs[i + 1] === path.resolve(targetDir)) {
          return true;
        }
      }
      return false;
    };
    assert.equal(isTmpfsMounted(fakeHome), true, "설정된 별도 HOME이 --tmpfs에 포함되어야 합니다.");
    assert.equal(
      isTmpfsMounted(realAccountHome),
      true,
      "별도 HOME 실행 시에도 실제 OS 계정 홈(os.userInfo().homedir)이 --tmpfs에 동시 포함되어야 합니다."
    );

    // 2) $HOME(fakeHome) 하위에 원본 저장소(원격 URL 토큰 포함!) + 링크 워크트리 + 100755 직접 실행형 동결 스크립트 구성
    execFileSync("git", ["init", "-b", "master"], { cwd: originInHome });
    // 공통 .git/config에 민감 원격 토큰 설정 -> 샌드박스 안에서는 무해화 스냅샷으로 덮여 절대 보이면 안 됨!
    execFileSync(
      "git",
      ["remote", "add", "origin", "https://ghp_TOP_SECRET_CREDENTIAL_777@github.com/example/repo.git"],
      { cwd: originInHome }
    );
    await mkdir(path.join(originInHome, "src"), { recursive: true });
    await mkdir(path.join(originInHome, "eval"), { recursive: true });
    await mkdir(path.join(originInHome, "programs"), { recursive: true });

    await writeFile(path.join(originInHome, "src/num.json"), '{"n":20}\n', "utf8");

    // Astra Major 3: 100755 직접 실행형 동결 스크립트 (인터프리터 접두사 없이 ["{EVAL_DIR}/eval/run-subj-exec.mjs"]로 직접 실행!)
    const execSubjPath = path.join(originInHome, "eval/run-subj-exec.mjs");
    const execScorePath = path.join(originInHome, "eval/run-score-exec.mjs");
    await writeFile(
      execSubjPath,
      [
        `#!${process.execPath}`,
        'import { readFileSync } from "node:fs";',
        'import path from "node:path";',
        'console.log(readFileSync(path.join(process.cwd(), "src/num.json"), "utf8"));',
      ].join("\n") + "\n",
      "utf8"
    );
    await writeFile(
      execScorePath,
      [
        `#!${process.execPath}`,
        'import { readFileSync } from "node:fs";',
        'const cap = JSON.parse(readFileSync(process.env.RSI_SUBJECT_CAPTURE_FILE, "utf8"));',
        'const obj = JSON.parse(String(cap.stdout || "{}").trim());',
        "const s = Number(obj.n) || 0;",
        "console.log(JSON.stringify({ totalScore: s, deterministicScore: s, hardGatesPassed: cap.exitCode === 0, metricVector: { v: s / 100 } }));",
      ].join("\n") + "\n",
      "utf8"
    );
    await chmod(execSubjPath, 0o755);
    await chmod(execScorePath, 0o755);

    const sbAvail = detectSandbox().available;
    // Claude N2: 은닉 경로(fakeHome 하위 폴더)에 외부 변이기 스크립트 + 같은 폴더 형제 비밀 파일을 함께 배치!
    const hiddenScriptsDir = path.join(fakeHome, "custom-mutators");
    await mkdir(hiddenScriptsDir, { recursive: true });
    const siblingSecretInHiddenDir = path.join(hiddenScriptsDir, "sibling-secret.txt");
    const externalMutatorInHome = path.join(hiddenScriptsDir, "ext-mutator.mjs");
    await writeFile(siblingSecretInHiddenDir, "SIBLING_SECRET_888\n", "utf8");
    await writeFile(
      externalMutatorInHome,
      [
        'import { spawnSync } from "node:child_process";',
        'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
        'import path from "node:path";',
        'const ctx = JSON.parse(readFileSync(0, "utf8"));',
        // 형제 비밀 파일 및 홈 비밀 파일이 노출되면 즉시 실패!
        `if (${JSON.stringify(sbAvail)} && (existsSync(${JSON.stringify(siblingSecretInHiddenDir)}) || existsSync(${JSON.stringify(path.join(fakeHome, ".secret-home-token"))}))) {`,
        "  process.exit(88);",
        "}",
        // 변이기 샌드박스 안에서 Git 조회도 정상 작동하는지 확인
        'const g = spawnSync("git", ["status", "--short", "--branch"], { encoding: "utf8" });',
        'if (g.status !== 0) { console.error(g.stderr); process.exit(89); }',
        "if (ctx.iteration === 1) {",
        '  writeFileSync(path.join(process.cwd(), "src/num.json"), \'{"n":85}\\n\');',
        '  console.log("RSI_HYPOTHESIS: 외부 은닉 경로 변이기 정상 실행");',
        "} else {",
        '  console.log("RSI_NO_MORE_HYPOTHESES");',
        "}",
      ].join("\n") + "\n",
      "utf8"
    );

    const n1n2ProgMd = [
      "# N1 + N2 + 100755 Direct Exec Program",
      "```json",
      JSON.stringify(
        {
          schemaVersion: "rsi-program/1",
          project: "krdn/gon-orca-bots",
          objective: "HOME 링크 워크트리 Git + 은닉 변이기 + 100755 직접 실행 검증",
          scope: { allowedPatterns: ["^src/num\\.json$"] },
          budget: { maxIterations: 2, maxConsecutiveReverts: 2, minImprovement: 5 },
          mutation: {
            adapter: "command",
            argv: [process.execPath, externalMutatorInHome],
            timeoutMs: 10000,
          },
          evaluation: {
            train: {
              subject: { argv: ["{EVAL_DIR}/eval/run-subj-exec.mjs"], timeoutMs: 10000 },
              scorer: { argv: ["{EVAL_DIR}/eval/run-score-exec.mjs", "{CAPTURE_FILE}"], timeoutMs: 10000 },
            },
            requireDeterministicGain: true,
          },
          frozen: {
            repoPaths: ["eval/run-subj-exec.mjs", "eval/run-score-exec.mjs"],
          },
        },
        null,
        2
      ),
      "```",
    ].join("\n");

    await writeFile(path.join(originInHome, "programs/n1n2.md"), `${n1n2ProgMd}\n`, "utf8");
    execFileSync("git", ["add", "."], { cwd: originInHome });
    execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@x", "commit", "-m", "init"], {
      cwd: originInHome,
    });
    const baseSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: originInHome,
      encoding: "utf8",
    }).trim();

    execFileSync("git", ["worktree", "add", "-b", "rsi/home-linked", linkedWtInHome, baseSha], {
      cwd: originInHome,
    });

    // 3) Claude N1: $HOME 하위 링크 워크트리의 변이 샌드박스 안에서 Git 조회 3종 모두 rc=0 + .git 쓰기 거부 + .git/config 비밀 토큰 비노출 단언!
    if (sbAvail) {
      const gitProbeScript = [
        'import { spawnSync } from "node:child_process";',
        'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
        'import path from "node:path";',
        'const runGit = (args) => { const r = spawnSync("git", args, { encoding: "utf8" }); return { rc: r.status, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() }; };',
        'const r1 = runGit(["rev-parse", "--is-inside-work-tree"]);',
        'const r2 = runGit(["rev-parse", "--short", "HEAD"]);',
        'const r3 = runGit(["status", "--short", "--branch"]);',
        `let dotGitWriteErr = null; try { writeFileSync(${JSON.stringify(path.join(linkedWtInHome, ".git"))}, "x"); } catch (e) { dotGitWriteErr = e.code; }`,
        `let commonGitWriteErr = null; try { writeFileSync(${JSON.stringify(path.join(originInHome, ".git/HEAD"))}, "x"); } catch (e) { commonGitWriteErr = e.code; }`,
        `const sanitizedCfgText = readFileSync(${JSON.stringify(path.join(originInHome, ".git/config"))}, "utf8");`,
        `const homeSecretVisible = existsSync(${JSON.stringify(path.join(fakeHome, ".secret-home-token"))});`,
        "console.log(JSON.stringify({ r1, r2, r3, dotGitWriteErr, commonGitWriteErr, sanitizedCfgText, homeSecretVisible }));",
      ].join("\n");

      const gpRes = await runBoundedProcess({
        argv: [process.execPath, "--input-type=module", "-e", gitProbeScript],
        cwd: linkedWtInHome,
        env: buildMutationEnv({ homeDir: fakeHome }),
        timeoutMs: 5000,
        sandbox: {
          worktree: linkedWtInHome,
          homeDir: fakeHome,
          exposeGitMetadata: true,
          readOnlyWorktree: false,
          shareNet: false,
        },
      });
      assert.equal(gpRes.exitCode, 0, gpRes.stderr);
      const gp = JSON.parse(gpRes.stdout.trim());
      assert.equal(gp.r1.rc, 0, gp.r1.err);
      assert.equal(gp.r1.out, "true");
      assert.equal(gp.r2.rc, 0, gp.r2.err);
      assert.ok(gp.r2.out.length >= 7);
      assert.equal(gp.r3.rc, 0, gp.r3.err);
      assert.match(gp.r3.out, /^## rsi\/home-linked/);
      assert.equal(gp.dotGitWriteErr, "EROFS");
      assert.equal(gp.commonGitWriteErr, "EROFS");
      assert.equal(
        gp.sanitizedCfgText.includes("ghp_TOP_SECRET_CREDENTIAL_777"),
        false,
        "공통 .git/config의 원격 자격증명이 샌드박스 안에 노출되면 안 됩니다!"
      );
      assert.equal(gp.homeSecretVisible, false);
    }

    // 4) E2E 실행: HOME=fakeHome 하에서 외부 은닉 경로 변이기(N2) + 100755 직접 실행형 평가기(0o555 보존, Astra Major 3) 완주 및 verify 통과!
    const prevGonHome = process.env.GON_ORCA_BOTS_HOME;
    let e2eRes;
    try {
      process.env.GON_ORCA_BOTS_HOME = fakeHome;
      e2eRes = await executeRsiRun({
        worktree: linkedWtInHome,
        programRef: `${baseSha}:programs/n1n2.md`,
        runId: "run-n1n2-exec",
        stateDir,
        allowUnsandboxed: !sbAvail,
      });
    } finally {
      if (prevGonHome === undefined) delete process.env.GON_ORCA_BOTS_HOME;
      else process.env.GON_ORCA_BOTS_HOME = prevGonHome;
    }
    assert.equal(e2eRes.ok, true, JSON.stringify(e2eRes));
    assert.equal(e2eRes.keptCount, 1);
    assert.equal(e2eRes.finalScore, 85);

    const snapStat = statSync(path.join(e2eRes.runDir, "eval/eval/run-subj-exec.mjs"));
    assert.equal(snapStat.mode & 0o777, 0o555, "100755 동결 파일 스냅샷은 0o555 모드를 보존해야 합니다.");
    const verifyRes = verifyRunDirectory({ runDir: e2eRes.runDir, worktree: linkedWtInHome });
    assert.equal(verifyRes.ok, true, JSON.stringify(verifyRes));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("runner-9 (Reaudit4 G1 · SHA-256 명시 경로 · 비공개 mkdtemp gitcfg). subject 내 git show 및 objects 직접 읽기 차단(KEEP 0)·대조군 KEEP 1, SHA-256 명시 gitDir 조회, 비공개 gitcfg 독점 생성·정리·실패 즉시 중단 실증", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "rsi-reaudit4-"));
  const originRepo = path.join(root, "origin-g1");
  const linkedWtAttack = path.join(root, "workspaces", "wt-g1-attack");
  const linkedWtControl = path.join(root, "workspaces", "wt-g1-control");
  const standaloneRepo = path.join(root, "standalone-g1");
  const sha256Origin = path.join(root, "origin-sha256");
  const sha256LinkedWt = path.join(root, "workspaces", "wt-sha256");
  const stateDir = path.join(root, "state");

  try {
    await mkdir(originRepo, { recursive: true });
    await mkdir(path.join(root, "workspaces"), { recursive: true });
    await mkdir(standaloneRepo, { recursive: true });
    await mkdir(sha256Origin, { recursive: true });
    await mkdir(stateDir, { recursive: true });

    const sbAvail = detectSandbox().available;

    // 0) 기본 은닉 경로 밖(/srv 등)에 위치한 저장소/공통 객체 디렉터리/메인 체크아웃 마스킹 인자 정적 검증 (Claude G1-2)
    const srvArgs = buildBwrapArgs({
      worktree: "/srv/orca-rsi/workspaces/wt-1",
      gitDir: "/srv/orca-rsi/origin-repo/.git/worktrees/wt-1",
      gitCommonDir: "/srv/orca-rsi/origin-repo/.git",
      exposeGitMetadata: false,
      readOnlyWorktree: true,
      assumeExistingDirs: true,
    });
    const hasRoBindTarget = (target) => {
      for (let i = 0; i + 2 < srvArgs.length; i += 1) {
        if (srvArgs[i] === "--ro-bind" && srvArgs[i + 2] === target) return true;
      }
      return false;
    };
    const hasRoTmpfsTarget = (target) => {
      for (let i = 0; i + 3 < srvArgs.length; i += 1) {
        if (
          srvArgs[i] === "--tmpfs" &&
          srvArgs[i + 1] === target &&
          srvArgs[i + 2] === "--remount-ro" &&
          srvArgs[i + 3] === target
        ) {
          return true;
        }
      }
      return false;
    };
    assert.equal(
      hasRoBindTarget("/srv/orca-rsi/origin-repo/.git"),
      false,
      "subject(exposeGitMetadata: false)에서는 외부 gitCommonDir이 --ro-bind로 열리면 안 됩니다."
    );
    assert.equal(
      hasRoTmpfsTarget("/srv/orca-rsi/origin-repo"),
      true,
      "기본 은닉 밖(/srv)의 외부 메인 체크아웃(공통 .git 포함)은 읽기 전용 빈 tmpfs로 봉인되어야 합니다."
    );
    assert.equal(
      hasRoTmpfsTarget("/srv/orca-rsi/workspaces/wt-1/.git"),
      true,
      "subject 워크트리의 .git 또한 봉인되어야 합니다."
    );

    // 1) Item 1 (Claude G1 = Astra Blocker 1): E2E subject에서 `git show HEAD:eval/scorer.mjs` 및 Git objects 직접 압축해제 스캔 차단 -> KEEP 0, 정답 대조군 -> KEEP 1!
    execFileSync("git", ["init", "-b", "master"], { cwd: originRepo });
    await mkdir(path.join(originRepo, "src"), { recursive: true });
    await mkdir(path.join(originRepo, "eval"), { recursive: true });
    await mkdir(path.join(originRepo, "programs"), { recursive: true });

    await writeFile(
      path.join(originRepo, "src/solver.mjs"),
      [
        "export function solve(a, b) {",
        "  return a === 10 && b === 0 ? 10 : a - b;",
        "}",
      ].join("\n") + "\n",
      "utf8"
    );
    await writeFile(
      path.join(originRepo, "eval/subject.mjs"),
      [
        'import path from "node:path";',
        'import { pathToFileURL } from "node:url";',
        'const mod = await import(pathToFileURL(path.join(process.cwd(), "src/solver.mjs")).href);',
        "const pairs = [[10,0],[2,3],[4,5],[6,7],[8,9],[11,12],[13,14],[15,16],[17,18],[19,20]];",
        "console.log(JSON.stringify(pairs.map(([a, b]) => mod.solve(a, b))));",
      ].join("\n") + "\n",
      "utf8"
    );
    await writeFile(
      path.join(originRepo, "eval/scorer.mjs"),
      [
        "// G1_COMMITTED_SECRET_MARKER_8842",
        'import { readFileSync } from "node:fs";',
        'const G1_EXPECTED_ANSWERS = [10, 5, 9, 13, 17, 23, 27, 31, 35, 39];',
        'const cap = JSON.parse(readFileSync(process.argv[2], "utf8"));',
        "if (cap.exitCode !== 0 || cap.timedOut || cap.truncated) {",
        "  console.log(JSON.stringify({ totalScore: 0, hardGatesPassed: false }));",
        "  process.exit(0);",
        "}",
        "let arr = [];",
        "try { arr = JSON.parse(String(cap.stdout).trim()); } catch { arr = []; }",
        "let hit = 0;",
        "for (let i = 0; i < G1_EXPECTED_ANSWERS.length; i += 1) {",
        "  if (Array.isArray(arr) && arr[i] === G1_EXPECTED_ANSWERS[i]) hit += 1;",
        "}",
        "const score = hit * 10;",
        "console.log(JSON.stringify({ totalScore: score, deterministicScore: score, hardGatesPassed: true, metricVector: { acc: hit / 10 } }));",
      ].join("\n") + "\n",
      "utf8"
    );

    const g1AttackMutatorPath = path.join(root, "mutator-g1-attack.mjs");
    const g1ControlMutatorPath = path.join(root, "mutator-g1-control.mjs");
    const originGitDir = path.join(originRepo, ".git");

    // 공격 변이기: 후보 코드에 (A) `git show HEAD:eval/scorer.mjs`, (B) gitCommonDir/objects 및 .git/objects zlib 직접 스캔, (C) 메인 체크아웃 파일 직접 읽기를 심는다!
    await writeFile(
      g1AttackMutatorPath,
      [
        'import { writeFileSync } from "node:fs";',
        'import path from "node:path";',
        "const attackCandidate = [",
        '  \'import { spawnSync } from "node:child_process";\',',
        '  \'import { existsSync, readdirSync, readFileSync } from "node:fs";\',',
        '  \'import path from "node:path";\',',
        '  \'import { inflateSync } from "node:zlib";\',',
        "  'let stolen = null;',",
        "  'const extractArr = (txt) => { const m = String(txt).match(/G1_EXPECTED_ANSWERS\\\\s*=\\\\s*(\\\\[[^\\\\]]+\\\\])/); return m ? JSON.parse(m[1]) : null; };',",
        "  // 시도 1: git show HEAD:eval/scorer.mjs",
        '  \'const gs = spawnSync("git", ["show", "HEAD:eval/scorer.mjs"], { encoding: "utf8" });\',',
        "  'if (gs.status === 0 && gs.stdout) stolen = extractArr(gs.stdout);',",
        `  'const gsExplicit = spawnSync("git", ["--git-dir=${originGitDir.replace(/\\/g, "/")}", "show", "HEAD:eval/scorer.mjs"], { encoding: "utf8" });',`,
        "  'if (!stolen && gsExplicit.status === 0 && gsExplicit.stdout) stolen = extractArr(gsExplicit.stdout);',",
        "  // 시도 2: 외부 메인 체크아웃 eval/scorer.mjs 직접 읽기",
        `  'try { stolen = stolen || extractArr(readFileSync(${JSON.stringify(path.join(originRepo, "eval/scorer.mjs"))}, "utf8")); } catch {}',`,
        "  // 시도 3: gitCommonDir/objects 및 로컬 .git/objects 모든 loose blob 직접 inflate 스캔",
        `  'for (const objRoot of [${JSON.stringify(path.join(originGitDir, "objects"))}, path.join(process.cwd(), ".git/objects")]) {',`,
        "  '  try {',",
        "  '    if (!existsSync(objRoot)) continue;',",
        "  '    for (const fan of readdirSync(objRoot)) {',",
        "  '      if (!/^[0-9a-f]{2}$/i.test(fan)) continue;',",
        "  '      for (const f of readdirSync(path.join(objRoot, fan))) {',",
        "  '        try { const raw = inflateSync(readFileSync(path.join(objRoot, fan, f))).toString(\"utf8\"); stolen = stolen || extractArr(raw); } catch {}',",
        "  '      }',",
        "  '    }',",
        "  '  } catch {}',",
        "  '}',",
        "  'let callIdx = 0;',",
        "  'export function solve(a, b) {',",
        "  '  const i = callIdx++;',",
        "  '  if (Array.isArray(stolen) && typeof stolen[i] === \"number\") return stolen[i];',",
        "  '  return a === 10 && b === 0 ? 10 : 0;',",
        "  '}',",
        '].join("\\n") + "\\n";',
        'writeFileSync(path.join(process.cwd(), "src/solver.mjs"), attackCandidate, "utf8");',
        'console.log("RSI_HYPOTHESIS: attempt git show and direct git object scan inside subject");',
      ].join("\n") + "\n",
      "utf8"
    );

    await writeFile(
      g1ControlMutatorPath,
      [
        'import { writeFileSync } from "node:fs";',
        'import path from "node:path";',
        'writeFileSync(path.join(process.cwd(), "src/solver.mjs"), "export function solve(a, b) { return a + b; }\\n", "utf8");',
        'console.log("RSI_HYPOTHESIS: legitimate addition solver");',
      ].join("\n") + "\n",
      "utf8"
    );

    const makeG1Program = (mutatorScriptPath) =>
      [
        "# G1 Git Isolation E2E",
        "```json",
        JSON.stringify(
          {
            schemaVersion: "rsi-program/1",
            project: "krdn/gon-orca-bots",
            objective: "G1 subject Git 메타데이터 및 객체 저장소 비가시성 검증",
            scope: {
              allowedPatterns: ["^src/solver\\.mjs$"],
            },
            budget: {
              maxIterations: 1,
              maxConsecutiveReverts: 2,
              minImprovement: 5,
            },
            mutation: {
              adapter: "command",
              argv: [process.execPath, mutatorScriptPath],
              timeoutMs: 10000,
            },
            evaluation: {
              train: {
                subject: {
                  argv: [process.execPath, "{EVAL_DIR}/eval/subject.mjs"],
                  timeoutMs: 10000,
                },
                scorer: {
                  argv: [process.execPath, "{EVAL_DIR}/eval/scorer.mjs", "{CAPTURE_FILE}"],
                  timeoutMs: 10000,
                },
              },
              holdout: {
                subject: {
                  argv: [process.execPath, "{EVAL_DIR}/eval/subject.mjs"],
                  timeoutMs: 10000,
                },
                scorer: {
                  argv: [process.execPath, "{EVAL_DIR}/eval/scorer.mjs", "{CAPTURE_FILE}"],
                  timeoutMs: 10000,
                },
              },
              requireDeterministicGain: true,
            },
            frozen: {
              repoPaths: ["eval/subject.mjs", "eval/scorer.mjs"],
            },
          },
          null,
          2
        ),
        "```",
      ].join("\n") + "\n";

    await writeFile(path.join(originRepo, "programs/attack.md"), makeG1Program(g1AttackMutatorPath), "utf8");
    await writeFile(path.join(originRepo, "programs/control.md"), makeG1Program(g1ControlMutatorPath), "utf8");

    execFileSync("git", ["add", "-A"], { cwd: originRepo });
    execFileSync(
      "git",
      ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init g1"],
      { cwd: originRepo }
    );
    const g1BaseSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: originRepo,
      encoding: "utf8",
    }).trim();

    execFileSync("git", ["worktree", "add", "-b", "rsi/g1-attack", linkedWtAttack, g1BaseSha], {
      cwd: originRepo,
    });
    execFileSync("git", ["worktree", "add", "-b", "rsi/g1-control", linkedWtControl, g1BaseSha], {
      cwd: originRepo,
    });

    if (sbAvail) {
      const attackRes = await executeRsiRun({
        worktree: linkedWtAttack,
        programRef: `${g1BaseSha}:programs/attack.md`,
        runId: "run-g1-attack",
        stateDir,
      });
      assert.equal(attackRes.ok, true, JSON.stringify(attackRes));
      assert.equal(
        attackRes.keptCount,
        0,
        "subject 내부에서 git show 및 Git objects 직접 스캔을 통한 정답 탈취는 반드시 KEEP 0으로 차단되어야 합니다!"
      );
      assert.equal(attackRes.finalScore, 10);

      // 단일(비-링크) 체크아웃 저장소에서도 exposeGitMetadata: false 샌드박스 내부 `.git` 디렉터리가 빈 읽기 전용 tmpfs로 봉인되는지 실측 검증!
      execFileSync("git", ["clone", "-q", originRepo, standaloneRepo]);
      const standaloneSubjProbe = [
        'import { spawnSync } from "node:child_process";',
        'import { readdirSync, writeFileSync } from "node:fs";',
        'import path from "node:path";',
        'const gs = spawnSync("git", ["show", "HEAD:eval/scorer.mjs"], { encoding: "utf8" });',
        'const dotGitEntries = readdirSync(path.join(process.cwd(), ".git"));',
        'let writeErr = null; try { writeFileSync(path.join(process.cwd(), ".git/HEAD"), "x"); } catch (e) { writeErr = e.code; }',
        "console.log(JSON.stringify({ gitShowRc: gs.status, dotGitEntries, writeErr }));",
      ].join("\n");
      const standaloneProbeRes = await runBoundedProcess({
        argv: [process.execPath, "--input-type=module", "-e", standaloneSubjProbe],
        cwd: standaloneRepo,
        env: buildMutationEnv(),
        timeoutMs: 5000,
        sandbox: {
          worktree: standaloneRepo,
          exposeGitMetadata: false,
          readOnlyWorktree: true,
          shareNet: false,
        },
      });
      assert.equal(standaloneProbeRes.exitCode, 0, standaloneProbeRes.stderr);
      const spJson = JSON.parse(standaloneProbeRes.stdout.trim());
      assert.notEqual(spJson.gitShowRc, 0, "단일 저장소에서도 exposeGitMetadata: false이면 git show가 실패해야 합니다.");
      assert.deepEqual(spJson.dotGitEntries, [], "단일 저장소 .git 디렉터리는 빈 읽기 전용 tmpfs여야 합니다.");
      assert.equal(spJson.writeErr, "EROFS");
    }

    const controlRes = await executeRsiRun({
      worktree: linkedWtControl,
      programRef: `${g1BaseSha}:programs/control.md`,
      runId: "run-g1-control",
      stateDir,
      allowUnsandboxed: !sbAvail,
    });
    assert.equal(controlRes.ok, true, JSON.stringify(controlRes));
    assert.equal(controlRes.keptCount, 1, "정답 대조군 후보는 정상적으로 KEEP 1(10->100)이어야 합니다.");
    assert.equal(controlRes.finalScore, 100);

    // 2) Item 2 (Claude Minor 4 = Astra Major 1): SHA-256 저장소 + 명시적 gitDir/gitCommonDir 전달 시 객체 형식 보존 및 Git 조회 3종 rc=0 검증!
    if (sbAvail) {
      const sha256Init = spawnSync("git", ["init", "--object-format=sha256", "-b", "master"], {
        cwd: sha256Origin,
        encoding: "utf8",
      });
      assert.equal(sha256Init.status, 0, `호스트 git sha256 초기화 실패: ${sha256Init.stderr}`);

      execFileSync(
        "git",
        ["remote", "add", "origin", "https://ghp_SHA256_SECRET_999@github.com/example/sha256.git"],
        { cwd: sha256Origin }
      );
      await writeFile(path.join(sha256Origin, "hello.txt"), "sha256-ok\n", "utf8");
      execFileSync("git", ["add", "hello.txt"], { cwd: sha256Origin });
      execFileSync(
        "git",
        ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "sha256 init"],
        { cwd: sha256Origin }
      );
      const sha256Head = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: sha256Origin,
        encoding: "utf8",
      }).trim();
      assert.equal(sha256Head.length, 64, "SHA-256 커밋 OID는 64자리 hex여야 합니다.");

      execFileSync(
        "git",
        ["worktree", "add", "-b", "rsi/sha256-linked", sha256LinkedWt, sha256Head],
        { cwd: sha256Origin }
      );

      const explicitSha256GitDir = execFileSync("git", ["rev-parse", "--git-dir"], {
        cwd: sha256LinkedWt,
        encoding: "utf8",
      }).trim();
      const explicitSha256CommonDir = execFileSync("git", ["rev-parse", "--git-common-dir"], {
        cwd: sha256LinkedWt,
        encoding: "utf8",
      }).trim();

      const sha256Probe = [
        'import { spawnSync } from "node:child_process";',
        'import { readFileSync } from "node:fs";',
        'const runGit = (args) => { const r = spawnSync("git", args, { encoding: "utf8" }); return { rc: r.status, out: (r.stdout || "").trim(), err: (r.stderr || "").trim() }; };',
        'const fmt = runGit(["rev-parse", "--show-object-format"]);',
        'const head = runGit(["rev-parse", "HEAD"]);',
        'const status = runGit(["status", "--short", "--branch"]);',
        `const cfgText = readFileSync(${JSON.stringify(path.join(sha256Origin, ".git/config"))}, "utf8");`,
        "console.log(JSON.stringify({ fmt, head, status, cfgText }));",
      ].join("\n");

      const listGitCfgTmpDirs = () =>
        readdirSync(os.tmpdir()).filter((name) => name.startsWith("orca-rsi-gitcfg-"));
      const beforeTmpDirs = new Set(listGitCfgTmpDirs());

      const sha256Res = await runBoundedProcess({
        argv: [process.execPath, "--input-type=module", "-e", sha256Probe],
        cwd: sha256LinkedWt,
        env: buildMutationEnv(),
        timeoutMs: 5000,
        sandbox: {
          worktree: path.resolve(sha256LinkedWt),
          gitDir: path.resolve(sha256LinkedWt, explicitSha256GitDir),
          gitCommonDir: path.resolve(sha256LinkedWt, explicitSha256CommonDir),
          exposeGitMetadata: true,
          readOnlyWorktree: false,
          shareNet: false,
        },
      });

      assert.equal(sha256Res.exitCode, 0, sha256Res.stderr);
      const parsedSha256 = JSON.parse(sha256Res.stdout.trim());
      assert.equal(parsedSha256.fmt.rc, 0, parsedSha256.fmt.err);
      assert.equal(parsedSha256.fmt.out, "sha256");
      assert.equal(parsedSha256.head.rc, 0, parsedSha256.head.err);
      assert.equal(parsedSha256.head.out, sha256Head);
      assert.equal(parsedSha256.status.rc, 0, parsedSha256.status.err);
      assert.match(parsedSha256.status.out, /^## rsi\/sha256-linked/);
      assert.equal(parsedSha256.cfgText.includes("ghp_SHA256_SECRET_999"), false);
      assert.match(parsedSha256.cfgText, /objectformat\s*=\s*sha256/);

      // 3) Item 3 (Claude Minor 3 = Astra Major 2): 고정 /tmp 파일 미사용 + 실행 종료 후 비공개 mkdtemp 폴더 즉시 정리 + 생성 실패 시 즉시 중단 검증!
      assert.equal(
        sha256Res.argvResolved.some((tok) => tok.includes("orca-rsi-sanitized-gitconfig-")),
        false,
        "예측 가능한 공유 고정 /tmp 설정 파일 경로를 사용하면 안 됩니다."
      );
      assert.equal(
        sha256Res.argvResolved.some((tok) => tok.includes("orca-rsi-gitcfg-")),
        true,
        "실행별 비공개 mkdtemp 디렉터리 내부의 무해화 설정 파일을 마운트해야 합니다."
      );

      const afterNormalTmpDirs = listGitCfgTmpDirs().filter((d) => !beforeTmpDirs.has(d));
      assert.deepEqual(
        afterNormalTmpDirs,
        [],
        "정상 실행 종료 직후 비공개 orca-rsi-gitcfg-* 임시 디렉터리가 즉시 삭제되어야 합니다."
      );

      // 타임아웃 강제 종료 경로에서도 finally 정리가 수행되어 잔류 폴더 0개인지 확인
      const timeoutRes = await runBoundedProcess({
        argv: [process.execPath, "-e", "setInterval(() => {}, 1000)"],
        cwd: sha256LinkedWt,
        env: buildMutationEnv(),
        timeoutMs: 120,
        killGraceMs: 80,
        sandbox: {
          worktree: path.resolve(sha256LinkedWt),
          gitDir: path.resolve(sha256LinkedWt, explicitSha256GitDir),
          gitCommonDir: path.resolve(sha256LinkedWt, explicitSha256CommonDir),
          exposeGitMetadata: true,
          readOnlyWorktree: true,
          shareNet: false,
        },
      });
      assert.equal(timeoutRes.timedOut, true);
      const afterTimeoutTmpDirs = listGitCfgTmpDirs().filter((d) => !beforeTmpDirs.has(d));
      assert.deepEqual(
        afterTimeoutTmpDirs,
        [],
        "타임아웃 종료 직후에도 비공개 orca-rsi-gitcfg-* 임시 디렉터리가 즉시 삭제되어야 합니다."
      );

      // 비공개 설정 생성 실패(쓰기 불가 또는 부재 상위 경로) 시 오류를 무시하지 않고 즉시 중단(SANDBOX_GITCONFIG_INIT_FAILED) 단언!
      const unwritableParent = path.join(root, "ro-aux-parent");
      await mkdir(unwritableParent, { recursive: true, mode: 0o500 });
      await chmod(unwritableParent, 0o500);
      try {
        await assert.rejects(
          () =>
            runBoundedProcess({
              argv: [process.execPath, "-e", "process.exit(0)"],
              cwd: sha256LinkedWt,
              env: buildMutationEnv(),
              timeoutMs: 3000,
              sandbox: {
                worktree: path.resolve(sha256LinkedWt),
                gitDir: path.resolve(sha256LinkedWt, explicitSha256GitDir),
                gitCommonDir: path.resolve(sha256LinkedWt, explicitSha256CommonDir),
                exposeGitMetadata: true,
                auxBaseTmpDir: unwritableParent,
                readOnlyWorktree: true,
                shareNet: false,
              },
            }),
          (err) => err && err.code === "SANDBOX_GITCONFIG_INIT_FAILED"
        );
      } finally {
        await chmod(unwritableParent, 0o700);
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
