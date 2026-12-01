import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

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

test("docs-rsi-2. examples/rsi/eval/run-subject.mjs와 score-subject.mjs의 문법 및 Train·Holdout 결정론 점수 산출이 정상 동작한다", async () => {
  const subjectScript = path.join(REPO_ROOT, "examples/rsi/eval/run-subject.mjs");
  const scorerScript = path.join(REPO_ROOT, "examples/rsi/eval/score-subject.mjs");

  // 1) Node.js 문법 검사(--check)
  execFileSync(process.execPath, ["--check", subjectScript], { encoding: "utf8" });
  execFileSync(process.execPath, ["--check", scorerScript], { encoding: "utf8" });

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

  for (const requiredToken of ["rsi-runner", "rsi-reflect", "RSI_GUIDE_AND_PLAYBOOK.md", "17종"]) {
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

test("docs-rsi-4. docs/RSI_GUIDE_AND_PLAYBOOK.md · README.md · examples/rsi/README.md의 모든 내부 상대 링크가 실재 파일/디렉터리를 가리킨다", () => {
  const targetDocs = [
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
