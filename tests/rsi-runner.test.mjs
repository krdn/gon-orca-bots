import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
  buildRunDigestFromDir,
  executeRsiRun,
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
          train: { argv: ["node", "{EVAL_DIR}/eval/score.mjs", "--split", "train"], timeoutMs: 10000 },
          holdout: { argv: ["node", "{EVAL_DIR}/eval/score.mjs", "--split", "holdout"], timeoutMs: 10000 },
        },
        frozen: {
          repoPaths: ["eval/score.mjs"],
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
      assert.equal(probeJson.optErr, "EROFS");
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

    // 스냅샷에서 실행될 결정론 평가기 스크립트
    const evalScript = [
      'import { readFileSync } from "node:fs";',
      'import path from "node:path";',
      "const split = process.argv.includes('holdout') ? 'holdout' : 'train';",
      "const cfg = JSON.parse(readFileSync(path.join(process.cwd(), 'src/tuning.json'), 'utf8'));",
      "const score = split === 'train' ? cfg.baseScore : cfg.baseScore + cfg.generalizeBonus;",
      "console.log(JSON.stringify({",
      "  totalScore: score,",
      "  deterministicScore: score,",
      "  hardGatesPassed: typeof score === 'number' && score >= 0,",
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
              argv: [process.execPath, "{EVAL_DIR}/eval/score.mjs", "train"],
              timeoutMs: 10000,
            },
            holdout: {
              argv: [process.execPath, "{EVAL_DIR}/eval/score.mjs", "holdout", "{HOLDOUT_DIR}"],
              timeoutMs: 10000,
            },
            requireDeterministicGain: true,
          },
          frozen: {
            repoPaths: ["eval/score.mjs", "eval/train-data.json"],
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
