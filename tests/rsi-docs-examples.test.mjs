import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync } from "node:fs";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { detectSandbox } from "../src/rsi-exec.mjs";
import { parseProgramMarkdown, validateProgramContract } from "../src/rsi-program.mjs";
import { DEFAULT_COMPRESSION_BUDGETS, evaluateCompressionGate } from "../src/rsi-reflect.mjs";
import { parseStrictEvaluationJson } from "../src/rsi-runner.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

/**
 * 마크다운 본문(코드펜스 및 인라인 코드 제외)에서 내부 상대 파일 링크 경로 목록을 추출한다.
 * @param {string} markdownText
 * @returns {Array<{ rawTarget: string, cleanPath: string }>}
 */
function extractRelativeMarkdownLinks(markdownText) {
  const lines = markdownText.replace(/\r\n/g, "\n").split("\n");
  /** @type {string[]} */
  const proseLines = [];
  let activeFence = null;

  for (const line of lines) {
    if (!activeFence) {
      const openMatch = line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (openMatch) {
        activeFence = { ch: openMatch[1][0], len: openMatch[1].length };
        continue;
      }
      proseLines.push(line);
    } else {
      const closeRe = new RegExp(`^ {0,3}${activeFence.ch}{${activeFence.len},}[ \\t]*$`);
      if (closeRe.test(line)) {
        activeFence = null;
      }
    }
  }

  const prose = proseLines.join("\n").replace(/`[^`\n]*`/g, "");
  /** @type {Array<{ rawTarget: string, cleanPath: string }>} */
  const found = [];
  const linkRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let match;
  while ((match = linkRe.exec(prose)) !== null) {
    const rawTarget = match[1].trim();
    if (
      !rawTarget ||
      rawTarget.startsWith("#") ||
      /^(?:https?:|mailto:|tel:|data:|file:|conversation:)/i.test(rawTarget)
    ) {
      continue;
    }
    const cleanPath = decodeURIComponent(rawTarget.split("#")[0].split("?")[0]);
    if (!cleanPath) continue;
    found.push({ rawTarget, cleanPath });
  }
  return found;
}

test("docs-rsi-1. examples/rsi/program.example.md가 parseProgramMarkdown 및 validateProgramContract 계약을 통과하고 참조 평가기가 실재한다", () => {
  const programPath = path.join(REPO_ROOT, "examples/rsi/program.example.md");
  const rawMd = readFileSync(programPath, "utf8");

  const parsed = parseProgramMarkdown(rawMd);
  assert.equal(parsed.contract.schemaVersion, "rsi-program/1");
  assert.equal(parsed.contract.evaluation.requireDeterministicGain, true);
  assert.ok(parsed.contract.evaluation.train.subject, "train.subject 필수");
  assert.ok(parsed.contract.evaluation.train.scorer, "train.scorer 필수");
  assert.ok(parsed.contract.evaluation.holdout?.subject, "holdout.subject 필수");
  assert.ok(parsed.contract.evaluation.holdout?.scorer, "holdout.scorer 필수");
  assert.ok(parsed.instructions.length > 0, "마크다운 변이 지시문 본문 필수");
  assert.match(parsed.programSha256, /^[a-f0-9]{64}$/);

  const jsonFenceMatch = rawMd.match(/```json\n([\s\S]*?)\n```/);
  assert.ok(jsonFenceMatch, "단일 ```json 코드펜스 추출 가능해야 함");
  const validated = validateProgramContract(JSON.parse(jsonFenceMatch[1]));
  assert.deepEqual(validated, parsed.contract);

  for (const relPath of validated.frozen.repoPaths) {
    const absPath = path.join(REPO_ROOT, relPath);
    assert.equal(existsSync(absPath), true, `frozen.repoPaths 참조 파일 누락: ${relPath}`);
  }
});

test("docs-rsi-2. examples/rsi/eval/run-subject.mjs · score-subject.mjs · propose-weights-patch.mjs 문법 및 결정론 점수 산출이 정상 동작한다", async () => {
  const subjectScript = path.join(REPO_ROOT, "examples/rsi/eval/run-subject.mjs");
  const scorerScript = path.join(REPO_ROOT, "examples/rsi/eval/score-subject.mjs");
  const proposerScript = path.join(REPO_ROOT, "examples/rsi/propose-weights-patch.mjs");

  // 1) Node.js 문법 검사(--check)
  execFileSync(process.execPath, ["--check", subjectScript], { encoding: "utf8" });
  execFileSync(process.execPath, ["--check", scorerScript], { encoding: "utf8" });
  execFileSync(process.execPath, ["--check", proposerScript], { encoding: "utf8" });

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-rsi-example-test-"));
  try {
    const worktreeDir = path.join(tmpDir, "wt");
    const holdoutDir = path.join(tmpDir, "holdout");
    await mkdir(path.join(worktreeDir, "tuning"), { recursive: true });
    await mkdir(holdoutDir, { recursive: true });

    await writeFile(
      path.join(worktreeDir, "tuning/weights.json"),
      JSON.stringify({ signalWeight: 0.72, penaltyWeight: 0.28, threshold: 0.45 }, null, 2),
      "utf8"
    );
    await writeFile(
      path.join(holdoutDir, "holdout-labels.json"),
      JSON.stringify(
        {
          h1: { label: "positive", expectedProb: 0.88 },
          h2: { label: "negative", expectedProb: 0.15 },
          h3: { label: "positive", expectedProb: 0.78 },
          h4: { label: "negative", expectedProb: 0.20 },
        },
        null,
        2
      ),
      "utf8"
    );

    // 2) Train 결정론 2회 실행 및 바이트 일치 확인
    const runTrainOnce = async () => {
      const subjOut = execFileSync(process.execPath, [subjectScript, "--split", "train"], {
        cwd: worktreeDir,
        encoding: "utf8",
      });
      const capFile = path.join(tmpDir, "capture-train.json");
      await writeFile(
        capFile,
        JSON.stringify({
          exitCode: 0,
          signal: null,
          timedOut: false,
          truncated: false,
          durationMs: 3.5,
          stdout: subjOut,
          stderr: "",
        }),
        "utf8"
      );
      return execFileSync(process.execPath, [scorerScript, "--capture", capFile, "--split", "train"], {
        encoding: "utf8",
      });
    };

    const trainRaw1 = await runTrainOnce();
    const trainRaw2 = await runTrainOnce();
    assert.equal(trainRaw1, trainRaw2, "동일 입력에 대한 Train 채점 출력은 100% 결정론적이어야 함");

    const parsedTrain = parseStrictEvaluationJson(trainRaw1, "train");
    assert.equal(parsedTrain.valid, true);
    assert.equal(parsedTrain.hardGatesPassed, true);
    assert.ok(parsedTrain.totalScore > 0 && parsedTrain.totalScore <= 100);
    assert.equal(parsedTrain.deterministicScore, parsedTrain.totalScore);
    assert.deepEqual(Object.keys(parsedTrain.metricVector).sort(), [
      "calibration_quality",
      "case_accuracy",
    ]);

    // 3) Holdout 결정론 채점 확인
    const holdoutSubjOut = execFileSync(process.execPath, [subjectScript, "--split", "holdout"], {
      cwd: worktreeDir,
      encoding: "utf8",
    });
    const holdoutCapFile = path.join(tmpDir, "capture-holdout.json");
    await writeFile(
      holdoutCapFile,
      JSON.stringify({
        exitCode: 0,
        signal: null,
        timedOut: false,
        truncated: false,
        durationMs: 2.1,
        stdout: holdoutSubjOut,
        stderr: "",
      }),
      "utf8"
    );
    const holdoutRaw = execFileSync(
      process.execPath,
      [scorerScript, "--capture", holdoutCapFile, "--split", "holdout", "--holdout-dir", holdoutDir],
      { encoding: "utf8" }
    );
    const parsedHoldout = parseStrictEvaluationJson(holdoutRaw, "holdout");
    assert.equal(parsedHoldout.valid, true);
    assert.equal(parsedHoldout.hardGatesPassed, true);
    assert.ok(parsedHoldout.totalScore > 0 && parsedHoldout.totalScore <= 100);
    assert.equal(parsedHoldout.deterministicScore, parsedHoldout.totalScore);

    // 4) 비정상 subject 캡처(exitCode !== 0)는 Hard Gate 실패(0점)로 차단
    const failedCapFile = path.join(tmpDir, "capture-fail.json");
    await writeFile(
      failedCapFile,
      JSON.stringify({ exitCode: 1, signal: null, timedOut: false, truncated: false, stdout: "", stderr: "err" }),
      "utf8"
    );
    const failedRaw = execFileSync(
      process.execPath,
      [scorerScript, "--capture", failedCapFile, "--split", "train"],
      { encoding: "utf8" }
    );
    const parsedFail = parseStrictEvaluationJson(failedRaw, "train");
    assert.equal(parsedFail.valid, true);
    assert.equal(parsedFail.hardGatesPassed, false);
    assert.equal(parsedFail.totalScore, 0);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("docs-rsi-3. templates/gon-orca-bots.SKILL.md가 압축 게이트 예산(<= 12288B, <= 250줄)과 필수 RSI CLI 키워드를 충족한다", () => {
  const skillPath = path.join(REPO_ROOT, "templates/gon-orca-bots.SKILL.md");
  const skillText = readFileSync(skillPath, "utf8");
  const byteLen = Buffer.byteLength(skillText, "utf8");
  const lineCount = skillText.replace(/\r\n/g, "\n").replace(/\n$/, "").split("\n").length;

  assert.ok(
    byteLen <= DEFAULT_COMPRESSION_BUDGETS["SKILL.md"].maxBytes,
    `SKILL.md 크기(${byteLen}B)가 상한(${DEFAULT_COMPRESSION_BUDGETS["SKILL.md"].maxBytes}B)을 초과함`
  );
  assert.ok(
    lineCount <= DEFAULT_COMPRESSION_BUDGETS["SKILL.md"].maxLines,
    `SKILL.md 줄 수(${lineCount}줄)가 상한(${DEFAULT_COMPRESSION_BUDGETS["SKILL.md"].maxLines}줄)을 초과함`
  );

  // 동일 본문 기준 압축 게이트 절대 상한 검증
  const gate = evaluateCompressionGate({
    path: "templates/gon-orca-bots.SKILL.md",
    before: skillText,
    after: skillText,
    scoreGain: 0,
  });
  assert.equal(gate.pass, true, `압축 게이트 실패: ${JSON.stringify(gate)}`);

  for (const requiredToken of [
    "rsi-runner",
    "rsi-reflect",
    "--split-salt-file",
    "--out-holdout-queue",
    "RSI_GUIDE_AND_PLAYBOOK.md",
    "model-advisor",
    "project-atlas",
    "22종",
  ]) {
    assert.equal(
      skillText.includes(requiredToken),
      true,
      `templates/gon-orca-bots.SKILL.md에 필수 키워드('${requiredToken}')가 누락됨`
    );
  }

  const optSoulText = readFileSync(path.join(REPO_ROOT, "templates/orca-optimizer.SOUL.md"), "utf8");
  for (const requiredToken of ["rsi-runner.mjs", "rsi-reflect.mjs", "RSI_GUIDE_AND_PLAYBOOK.md"]) {
    assert.equal(
      optSoulText.includes(requiredToken),
      true,
      `templates/orca-optimizer.SOUL.md에 필수 키워드('${requiredToken}')가 누락됨`
    );
  }
});

test("docs-rsi-4. docs/RSI_QUICK_USAGE.md · docs/RSI_GUIDE_AND_PLAYBOOK.md · README.md · examples/rsi/README.md의 모든 내부 상대 링크가 실재 파일/디렉터리를 가리킨다", () => {
  const targetDocs = [
    path.join(REPO_ROOT, "docs/RSI_QUICK_USAGE.md"),
    path.join(REPO_ROOT, "docs/RSI_GUIDE_AND_PLAYBOOK.md"),
    path.join(REPO_ROOT, "README.md"),
    path.join(REPO_ROOT, "examples/rsi/README.md"),
  ];

  for (const docPath of targetDocs) {
    assert.equal(existsSync(docPath), true, `문서 파일 누락: ${docPath}`);
    const content = readFileSync(docPath, "utf8");
    const links = extractRelativeMarkdownLinks(content);
    assert.ok(links.length > 0, `내부 상대 링크가 최소 1개 이상 존재해야 함: ${docPath}`);

    const docDir = path.dirname(docPath);
    for (const { rawTarget, cleanPath } of links) {
      const resolved = path.resolve(docDir, cleanPath);
      assert.ok(
        resolved === REPO_ROOT || resolved.startsWith(`${REPO_ROOT}${path.sep}`),
        `저장소 루트 외부로 탈출하는 링크 감지(${path.relative(REPO_ROOT, docPath)}): ${rawTarget}`
      );
      assert.equal(
        existsSync(resolved),
        true,
        `깨진 내부 상대 링크(${path.relative(REPO_ROOT, docPath)}): '${rawTarget}' -> ${resolved}`
      );
    }
  }
});

test("docs-rsi-5. examples/rsi Quickstart 배치 그대로 실제 rsi-runner.mjs lock · run · verify · digest E2E가 KEEP >= 1 및 점수 상승으로 통과한다", async () => {
  const runnerCli = path.join(REPO_ROOT, "src/rsi-runner.mjs");
  const sandboxAvail = detectSandbox().available;
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "gon-rsi-quickstart-e2e-"));

  try {
    const originRepo = path.join(tmpRoot, "origin-repo");
    const linkedWt = path.join(tmpRoot, "linked-wt");
    const holdoutDir = path.join(tmpRoot, "sealed-holdout");
    const stateDir = path.join(tmpRoot, "rsi-state");
    const lockRunDir = path.join(stateDir, "lock-check-run");

    await mkdir(originRepo, { recursive: true });
    await mkdir(holdoutDir, { recursive: true });
    await mkdir(stateDir, { recursive: true });

    // 1) 임시 Git 저장소 초기화 및 링크 자식 워크트리(rsi/example-tune) 생성
    execFileSync("git", ["init", "-b", "main"], { cwd: originRepo });
    execFileSync("git", ["config", "user.email", "rsi-e2e@localhost"], { cwd: originRepo });
    execFileSync("git", ["config", "user.name", "RSI E2E"], { cwd: originRepo });
    await writeFile(path.join(originRepo, "README.md"), "# Example Target Repo\n", "utf8");
    execFileSync("git", ["add", "README.md"], { cwd: originRepo });
    execFileSync("git", ["commit", "-m", "chore: initial commit"], { cwd: originRepo });

    execFileSync("git", ["worktree", "add", "-b", "rsi/example-tune", linkedWt, "main"], {
      cwd: originRepo,
    });

    // 2) examples/rsi/README.md Quickstart 안내 그대로 원본 예제 파일 4종 + 초기 tuning/weights.json 배치·커밋
    await mkdir(path.join(linkedWt, "examples/rsi/eval"), { recursive: true });
    await mkdir(path.join(linkedWt, "tuning"), { recursive: true });
    copyFileSync(
      path.join(REPO_ROOT, "examples/rsi/program.example.md"),
      path.join(linkedWt, "examples/rsi/program.example.md")
    );
    copyFileSync(
      path.join(REPO_ROOT, "examples/rsi/propose-weights-patch.mjs"),
      path.join(linkedWt, "examples/rsi/propose-weights-patch.mjs")
    );
    copyFileSync(
      path.join(REPO_ROOT, "examples/rsi/eval/run-subject.mjs"),
      path.join(linkedWt, "examples/rsi/eval/run-subject.mjs")
    );
    copyFileSync(
      path.join(REPO_ROOT, "examples/rsi/eval/score-subject.mjs"),
      path.join(linkedWt, "examples/rsi/eval/score-subject.mjs")
    );
    await writeFile(
      path.join(linkedWt, "tuning/weights.json"),
      `${JSON.stringify({ signalWeight: 0.5, penaltyWeight: 0.1, threshold: 0.55 }, null, 2)}\n`,
      "utf8"
    );
    execFileSync("git", ["add", "examples/rsi", "tuning/weights.json"], { cwd: linkedWt });
    execFileSync("git", ["commit", "-m", "chore(rsi): add quickstart example bundle"], {
      cwd: linkedWt,
    });

    // 3) 외부 Holdout 정답셋 배치 (Git·워크트리 외부)
    const holdoutLabelsPath = path.join(holdoutDir, "holdout-labels.json");
    await writeFile(
      holdoutLabelsPath,
      `${JSON.stringify(
        {
          h1: { label: "positive", expectedProb: 0.9 },
          h2: { label: "negative", expectedProb: 0.15 },
          h3: { label: "positive", expectedProb: 0.8 },
          h4: { label: "negative", expectedProb: 0.2 },
        },
        null,
        2
      )}\n`,
      "utf8"
    );
    await chmod(holdoutLabelsPath, 0o400);

    // 4) rsi-runner.mjs lock 사전 계약 잠금 검증
    const lockProc = spawnSync(
      process.execPath,
      [
        runnerCli,
        "lock",
        "--worktree",
        linkedWt,
        "--program-ref",
        "HEAD:examples/rsi/program.example.md",
        "--run-dir",
        lockRunDir,
        "--compact",
      ],
      { encoding: "utf8", timeout: 30000 }
    );
    assert.equal(lockProc.status, 0, `rsi-runner lock 실패: ${lockProc.stdout}\n${lockProc.stderr}`);
    const lockOut = JSON.parse(lockProc.stdout.trim());
    assert.equal(lockOut.ok, true);
    assert.equal(lockOut.project, "krdn/example-service");

    // 5) 실제 rsi-runner.mjs run 실행 (bwrap 가용 시 커널 샌드박스 강제)
    const runArgs = [
      runnerCli,
      "run",
      "--worktree",
      linkedWt,
      "--program-ref",
      "HEAD:examples/rsi/program.example.md",
      "--state-dir",
      stateDir,
      "--holdout-dir",
      holdoutDir,
      "--compact",
      ...(sandboxAvail ? [] : ["--allow-unsandboxed"]),
    ];
    const runProc = spawnSync(process.execPath, runArgs, {
      encoding: "utf8",
      timeout: 60000,
    });
    assert.equal(runProc.status, 0, `rsi-runner run 실패: ${runProc.stdout}\n${runProc.stderr}`);

    const runOut = JSON.parse(runProc.stdout.trim());
    assert.equal(runOut.ok, true);
    assert.equal(runOut.exitCode, 0);
    assert.ok(runOut.keptCount >= 1, `최소 1회 KEEP 기대(실제=${runOut.keptCount})`);
    assert.equal(runOut.errorCount, 0);
    assert.ok(
      runOut.finalScore > runOut.initialScore,
      `점수 상승 기대(initial=${runOut.initialScore}, final=${runOut.finalScore})`
    );
    assert.ok(runOut.totalImprovement > 0, `totalImprovement > 0 기대(실제=${runOut.totalImprovement})`);
    assert.equal(runOut.stopReason, "NO_MORE_HYPOTHESES");
    if (sandboxAvail) {
      assert.equal(existsSync(path.join(runOut.runDir, "program.lock.json")), true);
    }

    // 최종 워크트리 tuning/weights.json이 개선 파라미터로 커밋되었는지 확인
    const finalWeights = JSON.parse(readFileSync(path.join(linkedWt, "tuning/weights.json"), "utf8"));
    assert.deepEqual(finalWeights, { signalWeight: 0.85, penaltyWeight: 0.25, threshold: 0.5 });

    // 6) rsi-runner.mjs verify 사후 무결성 검증 통과 단언
    const verifyProc = spawnSync(
      process.execPath,
      [runnerCli, "verify", "--run-dir", runOut.runDir, "--worktree", linkedWt, "--compact"],
      { encoding: "utf8", timeout: 30000 }
    );
    assert.equal(
      verifyProc.status,
      0,
      `rsi-runner verify 실패: ${verifyProc.stdout}\n${verifyProc.stderr}`
    );
    const verifyOut = JSON.parse(verifyProc.stdout.trim());
    assert.equal(verifyOut.ok, true);
    assert.deepEqual(verifyOut.issues, []);

    // 7) rsi-runner.mjs digest 3줄 성적표 생성 검증
    const digestProc = spawnSync(
      process.execPath,
      [runnerCli, "digest", "--run-dir", runOut.runDir, "--compact"],
      { encoding: "utf8", timeout: 30000 }
    );
    assert.equal(digestProc.status, 0, `rsi-runner digest 실패: ${digestProc.stderr}`);
    const digestOut = JSON.parse(digestProc.stdout.trim());
    assert.equal(digestOut.runId, runOut.runId);
    assert.match(digestOut.digest, /점수 \+/);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test("docs-rsi-6. docs/RSI_QUICK_USAGE.md의 모든 bash 코드블록이 bash -n을 통과하고 실제 스키마·명령별 필수 플래그·상호 링크 정합성을 충족한다", () => {
  const quickDocPath = path.join(REPO_ROOT, "docs/RSI_QUICK_USAGE.md");
  const quickText = readFileSync(quickDocPath, "utf8");

  // 1) 모든 ```bash 코드블록 추출 및 bash -n 구문 유효성 검증
  const bashBlocks = [];
  const bashFenceRe = /^```bash[ \t]*\n([\s\S]*?)^```[ \t]*$/gm;
  let fenceMatch;
  while ((fenceMatch = bashFenceRe.exec(quickText.replace(/\r\n/g, "\n"))) !== null) {
    bashBlocks.push(fenceMatch[1]);
  }
  assert.ok(bashBlocks.length > 0, "docs/RSI_QUICK_USAGE.md에 ```bash 코드블록이 최소 1개 이상 필요함");

  for (let i = 0; i < bashBlocks.length; i += 1) {
    const checkProc = spawnSync("bash", ["-n"], {
      input: bashBlocks[i],
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(
      checkProc.status,
      0,
      `docs/RSI_QUICK_USAGE.md bash 코드블록 #${i + 1} 구문 오류(bash -n 실패): ${checkProc.stderr}`
    );
  }

  // 2) 줄바꿈(\) 이어쓰기를 결합한 논리 명령 단위로 서브커맨드 + 필수 플래그 결합 검증
  const logicalCommands = bashBlocks.flatMap((block) =>
    block
      .replace(/\\\n[ \t]*/g, " ")
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"))
  );

  const findMatchingCommands = (scriptName, subcommand) => {
    const cmdRe = new RegExp(`\\b${scriptName.replace(".", "\\.")}["']?\\s+${subcommand}\\b`);
    return logicalCommands.filter((cmd) => cmdRe.test(cmd));
  };

  /** @type {Array<{ script: string, sub: string, requiredFlags: string[] }>} */
  const commandSpecs = [
    { script: "rsi-runner.mjs", sub: "lock", requiredFlags: ["--worktree", "--program-ref"] },
    {
      script: "rsi-runner.mjs",
      sub: "run",
      requiredFlags: ["--worktree", "--program-ref", "--holdout-dir"],
    },
    { script: "rsi-runner.mjs", sub: "verify", requiredFlags: ["--run-dir", "--worktree"] },
    { script: "rsi-runner.mjs", sub: "digest", requiredFlags: ["--run-dir"] },
    { script: "rsi-runner.mjs", sub: "recover", requiredFlags: ["--run-dir", "--worktree"] },
    {
      script: "rsi-reflect.mjs",
      sub: "summarize",
      requiredFlags: ["--as-of", "--split-salt-file", "--out-holdout-queue"],
    },
    {
      script: "rsi-reflect.mjs",
      sub: "check-budget",
      requiredFlags: ["--path", "--before-file", "--after-file"],
    },
  ];

  for (const spec of commandSpecs) {
    const matched = findMatchingCommands(spec.script, spec.sub);
    assert.ok(
      matched.length > 0,
      `docs/RSI_QUICK_USAGE.md bash 블록에 '${spec.script} ${spec.sub}' 명령이 누락됨`
    );
    const allHaveFlags = matched.every((cmd) =>
      spec.requiredFlags.every((flag) => new RegExp(`(?:^|\\s)${flag}(?:\\s|$)`).test(cmd))
    );
    assert.equal(
      allHaveFlags,
      true,
      `'${spec.script} ${spec.sub}'의 모든 명령에 필수 플래그(${spec.requiredFlags.join(", ")}) 결합이 충족되어야 함: ${matched.join(" | ")}`
    );
  }

  // run --dry-run 사전 점검 명령과 본 실행 명령 2개 이상 각각에 필수 플래그 결합 검증
  const runCmds = findMatchingCommands("rsi-runner.mjs", "run");
  assert.ok(
    runCmds.length >= 2,
    `rsi-runner.mjs run 명령은 --dry-run 및 본 실행 최소 2건 이상이어야 함(실제=${runCmds.length})`
  );
  assert.equal(
    runCmds.every((cmd) =>
      ["--worktree", "--program-ref", "--holdout-dir"].every((flag) =>
        new RegExp(`(?:^|\\s)${flag}(?:\\s|$)`).test(cmd)
      )
    ),
    true,
    `모든 rsi-runner.mjs run 명령 각각에 --worktree/--program-ref/--holdout-dir 필수: ${runCmds.join(" | ")}`
  );
  assert.ok(
    runCmds.some((cmd) => /\s--dry-run(?:\s|$)/.test(cmd)),
    "rsi-runner.mjs run --dry-run 사전 점검 명령이 누락됨"
  );
  assert.ok(
    runCmds.some((cmd) => !/\s--dry-run(?:\s|$)/.test(cmd)),
    "rsi-runner.mjs run 본 실행 명령이 누락됨"
  );

  // check-budget 안전 임시 파일(mktemp + trap) 및 RUN_DIR 미설정 시 즉시 실패 가드 검증
  const allBashText = bashBlocks.join("\n");
  assert.equal(allBashText.includes("mktemp"), true, "check-budget 예제에 mktemp 사용 필요");
  assert.equal(allBashText.includes("trap "), true, "check-budget 예제에 trap 정리 구문 필요");
  assert.equal(
    allBashText.includes("/tmp/before-skill.md"),
    false,
    "고정 경로 /tmp/before-skill.md 덮어쓰기 패턴 금지"
  );
  assert.equal(
    allBashText.includes("${RUN_DIR:?"),
    true,
    "RUN_DIR 추출 실패/미설정 시 즉시 중단하는 : \"${RUN_DIR:?...}\" 가드 필요"
  );
  assert.equal(
    allBashText.includes("${RUN_DIR:-"),
    false,
    "RUN_DIR 누락 시 고정 예시 경로로 폴백(${RUN_DIR:-...})하는 패턴 금지"
  );

  // 3) 실제 rsi-program/1 스키마 필드명, 경로 일반화, 상호 링크 정합성 검증
  for (const requiredToken of [
    "scope.allowedPatterns",
    "scope.extraForbiddenPatterns",
    "frozen.repoPaths",
    "antiBloat",
    "budget",
    "evaluation",
    "07:45",
    "./RSI_GUIDE_AND_PLAYBOOK.md",
    "./INSTALLATION_GUIDE.md",
    "../examples/rsi/README.md",
    "../examples/rsi/pilot-web-profile/program.md",
  ]) {
    assert.equal(
      quickText.includes(requiredToken),
      true,
      `docs/RSI_QUICK_USAGE.md에 필수 정합성 키워드('${requiredToken}')가 누락됨`
    );
  }

  for (const forbiddenToken of ["mutablePaths", "immutablePaths", "/home/gon"]) {
    assert.equal(
      quickText.includes(forbiddenToken),
      false,
      `docs/RSI_QUICK_USAGE.md에 금지/하드코딩 토큰('${forbiddenToken}')이 포함됨`
    );
  }

  const readmeText = readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
  const playbookText = readFileSync(path.join(REPO_ROOT, "docs/RSI_GUIDE_AND_PLAYBOOK.md"), "utf8");
  assert.equal(
    readmeText.includes("./docs/RSI_QUICK_USAGE.md"),
    true,
    "README.md에 ./docs/RSI_QUICK_USAGE.md 상호 링크가 누락됨"
  );
  assert.equal(
    playbookText.includes("./RSI_QUICK_USAGE.md"),
    true,
    "docs/RSI_GUIDE_AND_PLAYBOOK.md에 ./RSI_QUICK_USAGE.md 상호 링크가 누락됨"
  );
});
