#!/usr/bin/env node
/**
 * RSI 2단계 평가 예제 — Stage 2: 무워크트리 격리 채점 스크립트 (`score-subject.mjs`).
 *
 * 보안·격리 원칙:
 * - 본 스크립트는 워크트리가 `--tmpfs`로 완전히 가려진(`maskWorktree: true`) 샌드박스 안에서 실행되며,
 *   호스트가 작성한 읽기 전용 `{CAPTURE_FILE}`(`0444`)과 정답 라벨만 대조해 채점 결과를 출력한다.
 * - `rsi-runner`의 동결 부트스트랩(`__rsi_eval_bootstrap.mjs`)이 `await import(...)` 완료 직후
 *   비공개 fd 3으로 256-bit `nonce` 봉투를 전송하므로, **내부에서 조기 `process.exit(0)`을 호출하지 않고**
 *   단일 JSON 객체 1개만 `stdout`에 출력한 뒤 정상 반환한다.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Train 분할 정답 라벨 테이블.
 * 실제 운영 Holdout 정답은 절대 저장소에 커밋하지 않고 외부 `--holdout-dir`(`{HOLDOUT_DIR}`)에서 읽는다.
 * @type {Readonly<Record<string, { label: "positive" | "negative", expectedProb: number }>>}
 */
export const TRAIN_GOLDEN_LABELS = Object.freeze({
  t1: Object.freeze({ label: "positive", expectedProb: 0.90 }),
  t2: Object.freeze({ label: "negative", expectedProb: 0.10 }),
  t3: Object.freeze({ label: "positive", expectedProb: 0.82 }),
  t4: Object.freeze({ label: "negative", expectedProb: 0.25 }),
  t5: Object.freeze({ label: "positive", expectedProb: 0.78 }),
});

/**
 * Hard Gate 실패 시 반환할 표준 0점 결과 객체를 생성한다.
 * @returns {{
 *   totalScore: number,
 *   deterministicScore: number,
 *   hardGatesPassed: boolean,
 *   components: Array<{ id: string, kind: "deterministic", normalizedScore: number, weight: number }>,
 *   metricVector: { case_accuracy: number, calibration_quality: number },
 * }}
 */
function buildFailedScoreResult() {
  return {
    totalScore: 0,
    deterministicScore: 0,
    hardGatesPassed: false,
    components: [
      { id: "case_accuracy", kind: "deterministic", normalizedScore: 0, weight: 0.7 },
      { id: "calibration_quality", kind: "deterministic", normalizedScore: 0, weight: 0.3 },
    ],
    metricVector: {
      case_accuracy: 0,
      calibration_quality: 0,
    },
  };
}

/**
 * 지정된 split에 맞는 정답 라벨 맵을 로드한다.
 * `holdout` 분할은 반드시 외부 `holdoutDir/holdout-labels.json`에서 읽으며, 파일 부재 시 null을 반환한다.
 *
 * @param {"train" | "holdout"} split
 * @param {string | undefined} holdoutDir
 * @returns {Record<string, { label: string, expectedProb: number }> | null}
 */
export function loadExpectedLabels(split, holdoutDir) {
  if (split === "train") {
    return { ...TRAIN_GOLDEN_LABELS };
  }
  if (!holdoutDir) return null;

  const candidatePath = path.join(path.resolve(holdoutDir), "holdout-labels.json");
  if (!existsSync(candidatePath)) return null;

  const parsed = JSON.parse(readFileSync(candidatePath, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  return parsed;
}

/**
 * 호스트가 직렬화한 `subject` 캡처 객체를 검증·채점하여 `parseStrictEvaluationJson` 호환 결과를 반환한다.
 *
 * @param {{
 *   exitCode?: number | null,
 *   signal?: string | null,
 *   timedOut?: boolean,
 *   truncated?: boolean,
 *   stdout?: string,
 *   stderr?: string,
 * }} captureObj
 * @param {Record<string, { label: string, expectedProb: number }>} expectedLabels
 */
export function evaluateCapturedOutput(captureObj, expectedLabels) {
  if (
    !captureObj ||
    typeof captureObj !== "object" ||
    captureObj.exitCode !== 0 ||
    captureObj.signal ||
    captureObj.timedOut ||
    captureObj.truncated
  ) {
    return buildFailedScoreResult();
  }

  let subjectPayload;
  try {
    subjectPayload = JSON.parse(String(captureObj.stdout || "").trim());
  } catch {
    return buildFailedScoreResult();
  }

  const predictions = Array.isArray(subjectPayload?.predictions)
    ? subjectPayload.predictions
    : null;
  const expectedIds = Object.keys(expectedLabels || {});
  if (!predictions || expectedIds.length === 0 || predictions.length !== expectedIds.length) {
    return buildFailedScoreResult();
  }

  /** @type {Map<string, { score: number, predicted: string }>} */
  const predById = new Map();
  for (const item of predictions) {
    if (
      !item ||
      typeof item !== "object" ||
      typeof item.id !== "string" ||
      typeof item.predicted !== "string" ||
      typeof item.score !== "number" ||
      !Number.isFinite(item.score) ||
      item.score < 0 ||
      item.score > 1
    ) {
      return buildFailedScoreResult();
    }
    predById.set(item.id, { score: item.score, predicted: item.predicted });
  }

  let correctCount = 0;
  let totalAbsErr = 0;

  for (const id of expectedIds) {
    const pred = predById.get(id);
    const gold = expectedLabels[id];
    if (!pred || !gold) {
      return buildFailedScoreResult();
    }
    if (pred.predicted === gold.label) {
      correctCount += 1;
    }
    totalAbsErr += Math.abs(pred.score - Number(gold.expectedProb));
  }

  const caseAccuracy = +(correctCount / expectedIds.length).toFixed(4);
  const meanAbsErr = totalAbsErr / expectedIds.length;
  const calibrationQuality = +Math.max(0, Math.min(1, 1 - meanAbsErr)).toFixed(4);
  const totalScore = +(100 * (0.7 * caseAccuracy + 0.3 * calibrationQuality)).toFixed(4);

  return {
    totalScore,
    deterministicScore: totalScore,
    hardGatesPassed: true,
    components: [
      { id: "case_accuracy", kind: "deterministic", normalizedScore: caseAccuracy, weight: 0.7 },
      {
        id: "calibration_quality",
        kind: "deterministic",
        normalizedScore: calibrationQuality,
        weight: 0.3,
      },
    ],
    metricVector: {
      case_accuracy: caseAccuracy,
      calibration_quality: calibrationQuality,
    },
  };
}

/**
 * CLI 인자에서 플래그 값을 추출한다.
 * @param {string[]} args
 * @param {string} flag
 */
function getOpt(args, flag) {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--")
    ? args[idx + 1]
    : undefined;
}

/**
 * `score-subject.mjs` CLI 진입점.
 * @param {string[]} [argv]
 */
export function main(argv = process.argv.slice(2)) {
  const capturePath =
    getOpt(argv, "--capture") ||
    (argv[0] && !argv[0].startsWith("--") ? argv[0] : undefined) ||
    process.env.RSI_SUBJECT_CAPTURE_FILE;
  const rawSplit = getOpt(argv, "--split") || process.env.RSI_SPLIT || "train";
  const split = rawSplit === "holdout" ? "holdout" : "train";
  const holdoutDir = getOpt(argv, "--holdout-dir");

  if (!capturePath || !existsSync(capturePath)) {
    console.log(JSON.stringify(buildFailedScoreResult()));
    return;
  }

  const labels = loadExpectedLabels(split, holdoutDir);
  if (!labels) {
    console.log(JSON.stringify(buildFailedScoreResult()));
    return;
  }

  let captureObj = null;
  try {
    captureObj = JSON.parse(readFileSync(capturePath, "utf8"));
  } catch {
    console.log(JSON.stringify(buildFailedScoreResult()));
    return;
  }

  const result = evaluateCapturedOutput(captureObj, labels);
  console.log(JSON.stringify(result));
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  pathToFileURL(
    (() => {
      try {
        return realpathSync(process.argv[1]);
      } catch {
        return path.resolve(process.argv[1]);
      }
    })()
  ).href === import.meta.url;

if (isDirectRun) {
  main();
}
