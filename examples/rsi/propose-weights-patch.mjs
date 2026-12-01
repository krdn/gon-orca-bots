#!/usr/bin/env node
/**
 * RSI `patch-json` 어댑터 스타터 제안기 예제 (`propose-weights-patch.mjs`).
 *
 * 동작 프로토콜 (`src/rsi-exec.mjs` `createPatchJsonAdapter` 100% 호환):
 * - 입력(`stdin`): `{ v: 1, iteration, baselineTrainScore, lowestComponents, history, instructions, files: [{ path, sha256, utf8 }] }`
 * - 출력(`stdout`):
 *   - 개선 후보 제안 시: `{ kind: "patch", hypothesis, edits: [{ path, beforeSha256, utf8 }] }`
 *   - 추가 개선 후보가 없거나 목표 파라미터에 도달했을 때: `{ kind: "stop", hypothesis: null }`
 * - 보안 원칙: 워크트리 읽기 전용 + 무네트워크(`--unshare-net`) 환경에서 순수 Node.js 표준 모듈만 사용하며
 *   파일을 직접 수정하지 않고 검증 가능한 JSON 패치 명세만 반환한다.
 */

import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** 튜닝 대상 저장소 상대 경로 */
export const TARGET_WEIGHTS_PATH = "tuning/weights.json";

/** 1회차에 점진 적용할 개선 목표 가중치 후보 */
export const IMPROVED_WEIGHTS = Object.freeze({
  signalWeight: 0.85,
  penaltyWeight: 0.25,
  threshold: 0.5,
});

/**
 * `patch-json` 어댑터로부터 전달된 `stdin` 페이로드를 분석해 단일 가설 패치 또는 중단 명세를 생성한다.
 *
 * @param {{
 *   v?: number,
 *   iteration?: number,
 *   baselineTrainScore?: number,
 *   lowestComponents?: Array<{ id: string, normalizedScore: number, weight: number }>,
 *   history?: Array<Record<string, unknown>>,
 *   files?: Array<{ path: string, sha256: string, utf8: string }>,
 * }} payload
 * @returns {{
 *   kind: "patch" | "stop",
 *   hypothesis: string | null,
 *   edits?: Array<{ path: string, beforeSha256: string, utf8: string }>,
 * }}
 */
export function buildWeightsPatchProposal(payload) {
  const iteration = typeof payload?.iteration === "number" ? payload.iteration : 1;
  const files = Array.isArray(payload?.files) ? payload.files : [];
  const targetFile = files.find((f) => f && f.path === TARGET_WEIGHTS_PATH);

  if (!targetFile || typeof targetFile.utf8 !== "string" || typeof targetFile.sha256 !== "string") {
    return { kind: "stop", hypothesis: null };
  }

  let current;
  try {
    current = JSON.parse(targetFile.utf8);
  } catch {
    return { kind: "stop", hypothesis: null };
  }

  if (!current || typeof current !== "object" || Array.isArray(current)) {
    return { kind: "stop", hypothesis: null };
  }

  // 이미 목표 파라미터에 도달했거나 2회차 이후 추가 가설이 없으면 깔끔히 중단
  const alreadyTuned =
    current.signalWeight === IMPROVED_WEIGHTS.signalWeight &&
    current.penaltyWeight === IMPROVED_WEIGHTS.penaltyWeight &&
    current.threshold === IMPROVED_WEIGHTS.threshold;

  if (alreadyTuned || iteration > 1) {
    return { kind: "stop", hypothesis: null };
  }

  const nextWeights = {
    signalWeight: IMPROVED_WEIGHTS.signalWeight,
    penaltyWeight: IMPROVED_WEIGHTS.penaltyWeight,
    threshold: IMPROVED_WEIGHTS.threshold,
  };
  const nextUtf8 = `${JSON.stringify(nextWeights, null, 2)}\n`;

  const weakestId =
    Array.isArray(payload?.lowestComponents) && payload.lowestComponents[0]?.id
      ? String(payload.lowestComponents[0].id)
      : "calibration_quality";

  return {
    kind: "patch",
    hypothesis: `약점 지표(${weakestId}) 개선을 위해 signalWeight 0.85·penaltyWeight 0.25·threshold 0.50으로 보정`,
    edits: [
      {
        path: TARGET_WEIGHTS_PATH,
        beforeSha256: targetFile.sha256,
        utf8: nextUtf8,
      },
    ],
  };
}

/**
 * `propose-weights-patch.mjs` CLI 진입점.
 */
export function main() {
  const rawStdin = readFileSync(0, "utf8").trim();
  if (!rawStdin) {
    console.log(JSON.stringify({ kind: "stop", hypothesis: null }));
    return;
  }

  const payload = JSON.parse(rawStdin);
  const proposal = buildWeightsPatchProposal(payload);
  console.log(JSON.stringify(proposal));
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
