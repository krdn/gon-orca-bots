#!/usr/bin/env node
/**
 * 2계층 하이브리드 정량 평가기 (`eval-harness.mjs` — Product-level Loss Function).
 *
 * 설계 원칙:
 * 1. Hard Gate 승수 (0 또는 1): 빌드·타입·단위 테스트·보안 경계 중 하나라도 실패하면 총점은 즉시 0점이다.
 * 2. Frozen Eval Hash (Goodhart's Law 방어): 평가기·테스트·Holdout 데이터의 SHA-256 해시 매니페스트를 검증해
 *    1바이트라도 변조되거나 심볼릭 링크(`noFollow`)·빈 매니페스트(`strict`)이면 즉시 `TAMPERED_FROZEN_FILES` / `EMPTY_MANIFEST`로 실격 처리한다.
 * 3. 연속 스칼라 점수 (0.00 ~ 100.00): 결정론적 정량 지표(`deterministicMetrics`)와
 *    TypeSafe Jev 보정 확률(`tasteScores`: 0.0~1.0)을 가중 합산해 미세 개선 방향(Gradient)을 제공한다.
 * 4. 복잡도 페널티 (Occam's Razor): 허용치를 초과한 코드·프롬프트 비대화에 감점을 부과한다.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
} from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { assertSafeTasteEntry } from "./taste-ledger.mjs";

/** 기본 Jev CLI 경로 (`JEV_BIN` 환경변수 우선, 미지정 시 `~/.local/bin/jev`) */
export const DEFAULT_JEV_BIN = process.env.JEV_BIN || path.join(os.homedir(), ".local/bin/jev");

/**
 * 단일 파일의 SHA-256 해시를 계산한다.
 * `options.noFollow === true`일 때는 `lstatSync` 및 `O_NOFOLLOW`로 심볼릭 링크·비정규 파일을 즉시 거부한다.
 *
 * @param {string} filePath
 * @param {{ noFollow?: boolean }} [options]
 * @returns {string}
 */
export function computeFileSha256(filePath, options = {}) {
  const resolved = path.resolve(filePath);
  if (options.noFollow) {
    let lst;
    try {
      lst = lstatSync(resolved);
    } catch {
      throw new Error(`해시 대상 파일을 찾을 수 없습니다: ${resolved}`);
    }
    if (lst.isSymbolicLink()) {
      const err = new Error(`보안 차단: 심볼릭 링크 파일은 허용되지 않습니다: ${resolved}`);
      err.code = "SYMLINK_FORBIDDEN";
      throw err;
    }
    if (!lst.isFile()) {
      const err = new Error(`보안 차단: 일반 정규 파일이 아닙니다: ${resolved}`);
      err.code = "NON_REGULAR_FILE";
      throw err;
    }
    const fd = openSync(resolved, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
    try {
      const fst = fstatSync(fd);
      if (!fst.isFile()) {
        const err = new Error(`보안 차단: 열린 파일이 일반 정규 파일이 아닙니다: ${resolved}`);
        err.code = "NON_REGULAR_FILE";
        throw err;
      }
      const buf = readFileSync(fd);
      return createHash("sha256").update(buf).digest("hex");
    } finally {
      closeSync(fd);
    }
  }

  if (!existsSync(resolved)) {
    throw new Error(`해시 대상 파일을 찾을 수 없습니다: ${resolved}`);
  }
  const buf = readFileSync(resolved);
  return createHash("sha256").update(buf).digest("hex");
}

/**
 * 수정 금지 보호 대상 파일들의 SHA-256 매니페스트를 생성한다.
 * @param {string[]} filePaths
 * @param {{ noFollow?: boolean }} [options]
 * @returns {Record<string, string>} 절대경로 -> sha256 맵
 */
export function createFrozenManifest(filePaths, options = {}) {
  if (!Array.isArray(filePaths)) {
    throw new Error("filePaths는 문자열 배열이어야 합니다.");
  }
  /** @type {Record<string, string>} */
  const manifest = {};
  for (const p of filePaths) {
    if (typeof p !== "string" || !p.trim()) continue;
    const resolved = path.resolve(p.trim());
    manifest[resolved] = computeFileSha256(resolved, options);
  }
  return manifest;
}

/**
 * 보호 대상 파일들이 생성 시점의 SHA-256 매니페스트와 100% 일치하는지 검증한다.
 * - `options.strict === true` 시 빈 객체 `{}` / `null`을 `intact: false` (`reasonCode: "EMPTY_MANIFEST"`)로 즉시 거부한다.
 * - `options.noFollow === true` (또는 `strict === true`) 시 심볼릭 링크·비정규 파일 교체를 즉시 탐지한다.
 *
 * @param {Record<string, string> | null | undefined} manifest
 * @param {{ strict?: boolean, noFollow?: boolean }} [options]
 * @returns {{ intact: boolean, tamperedFiles: string[], reasonCode?: string }}
 */
export function verifyFrozenManifest(manifest, options = {}) {
  const strict = Boolean(options.strict);
  const noFollow = Boolean(options.noFollow || strict);

  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    if (strict) {
      return {
        intact: false,
        reasonCode: "EMPTY_MANIFEST",
        tamperedFiles: ["<empty_manifest>"],
      };
    }
    return { intact: true, tamperedFiles: [] };
  }

  const entries = Object.entries(manifest);
  if (strict && entries.length === 0) {
    return {
      intact: false,
      reasonCode: "EMPTY_MANIFEST",
      tamperedFiles: ["<empty_manifest>"],
    };
  }

  /** @type {string[]} */
  const tamperedFiles = [];
  for (const [absPath, expectedHash] of entries) {
    if (strict && (typeof expectedHash !== "string" || !/^[a-f0-9]{64}$/i.test(expectedHash))) {
      tamperedFiles.push(`${absPath} (invalid_expected_hash)`);
      continue;
    }

    if (noFollow) {
      let lst;
      try {
        lst = lstatSync(absPath);
      } catch {
        tamperedFiles.push(`${absPath} (missing)`);
        continue;
      }
      if (lst.isSymbolicLink()) {
        tamperedFiles.push(`${absPath} (symlink)`);
        continue;
      }
      if (!lst.isFile()) {
        tamperedFiles.push(`${absPath} (non_regular)`);
        continue;
      }
    } else if (!existsSync(absPath)) {
      tamperedFiles.push(`${absPath} (missing)`);
      continue;
    }

    try {
      const actualHash = computeFileSha256(absPath, { noFollow });
      if (actualHash !== expectedHash) {
        tamperedFiles.push(`${absPath} (modified)`);
      }
    } catch {
      tamperedFiles.push(`${absPath} (unreadable_or_symlink)`);
    }
  }

  return {
    intact: tamperedFiles.length === 0,
    ...(tamperedFiles.length > 0 ? { reasonCode: "TAMPERED_FROZEN_FILES" } : {}),
    tamperedFiles,
  };
}

/**
 * 단일 결정론적 수치 지표를 0.0 ~ 1.0 범위의 정규화 점수로 변환한다.
 *
 * - `higher_is_better`: `floor` 이하면 0, `target` 이상이면 1, 그 사이는 선형 보간
 * - `lower_is_better`: `target` 이하면 1, `ceiling` 이상이면 0, 그 사이는 선형 보간
 *
 * @param {{
 *   id: string,
 *   direction: "higher_is_better" | "lower_is_better",
 *   target: number,
 *   floor?: number,
 *   ceiling?: number,
 *   weight?: number,
 * }} spec
 * @param {number} value
 * @returns {number} 0.0 ~ 1.0 점수
 */
export function scoreDeterministicMetric(spec, value) {
  if (!spec || typeof spec !== "object") {
    throw new Error("지표 스펙 객체가 비어 있습니다.");
  }
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 0;
  }

  if (spec.direction === "higher_is_better") {
    const floor = typeof spec.floor === "number" ? spec.floor : 0;
    const target = spec.target;
    if (typeof target !== "number" || target <= floor) {
      throw new Error(`'${spec.id}' 지표의 target(${target})은 floor(${floor})보다 커야 합니다.`);
    }
    if (value <= floor) return 0;
    if (value >= target) return 1;
    return +((value - floor) / (target - floor)).toFixed(6);
  }

  if (spec.direction === "lower_is_better") {
    const target = spec.target;
    const ceiling = spec.ceiling;
    if (typeof target !== "number" || typeof ceiling !== "number" || ceiling <= target) {
      throw new Error(
        `'${spec.id}' 지표의 ceiling(${ceiling})은 target(${target})보다 커야 합니다.`
      );
    }
    if (value <= target) return 1;
    if (value >= ceiling) return 0;
    return +((ceiling - value) / (ceiling - target)).toFixed(6);
  }

  throw new Error(`지원하지 않는 지표 방향입니다: ${String(spec.direction)}`);
}

/**
 * TypeSafe Jev CLI(또는 주입된 mockAnswers)를 사용해 암묵지(Taste) `noul` 루브릭 점수를 평가한다.
 *
 * @param {Record<string, unknown> | string} artifactState - 평가할 산출물 상태(비밀값 차단 적용)
 * @param {Record<string, { type: "noul", instructions: string, criteria: { true: string, false: string } }>} questions
 * @param {Record<string, number>} [weights]
 * @param {{ jevBin?: string, timeoutMs?: number, mockAnswers?: Record<string, { noul: number }>, env?: Record<string, string> }} [options]
 */
export function evaluateJevRubric(artifactState, questions, weights = {}, options = {}) {
  const questionKeys = questions ? Object.keys(questions) : [];
  if (questionKeys.length === 0) {
    return { ok: true, averageScore: null, scores: {}, model: null };
  }

  const stateObj =
    typeof artifactState === "string" ? { text: artifactState.trim() } : artifactState;
  assertSafeTasteEntry(stateObj, "artifactState");

  let answers = options.mockAnswers ?? null;
  let model = options.mockAnswers ? "mock-jev" : null;

  if (!answers) {
    const jevBin = options.jevBin ?? DEFAULT_JEV_BIN;
    const timeoutMs = options.timeoutMs ?? 35000;
    const proc = spawnSync(jevBin, ["raw"], {
      input: JSON.stringify({ state: stateObj, questions }),
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024,
      env: options.env ?? process.env,
    });

    if (proc.error) {
      return { ok: false, error: `jev 실행 오류: ${proc.error.message}`, averageScore: 0, scores: {} };
    }
    if (proc.status !== 0) {
      return {
        ok: false,
        error: `jev 비정상 종료(code=${proc.status}): ${(proc.stderr || "").trim()}`,
        averageScore: 0,
        scores: {},
      };
    }

    try {
      const parsed = JSON.parse(proc.stdout || "");
      answers = parsed && typeof parsed === "object" ? parsed.answers ?? {} : {};
      model = parsed && typeof parsed === "object" ? parsed.model ?? null : null;
    } catch (parseErr) {
      return {
        ok: false,
        error: `jev 출력 JSON 파싱 실패: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
        averageScore: 0,
        scores: {},
      };
    }
  }

  /** @type {Record<string, number>} */
  const scores = {};
  let weightedSum = 0;
  let weightTotal = 0;

  for (const key of questionKeys) {
    const prob = answers?.[key]?.noul;
    if (typeof prob !== "number" || !Number.isFinite(prob) || prob < 0 || prob > 1) {
      return {
        ok: false,
        error: `Jev 응답 '${key}.noul'이 유효한 확률값(0-1)이 아닙니다.`,
        averageScore: 0,
        scores: {},
      };
    }
    const w = typeof weights[key] === "number" && weights[key] > 0 ? weights[key] : 1.0;
    scores[key] = +prob.toFixed(4);
    weightedSum += prob * w;
    weightTotal += w;
  }

  return {
    ok: true,
    model,
    averageScore: weightTotal > 0 ? +(weightedSum / weightTotal).toFixed(6) : null,
    scores,
  };
}

/**
 * Hard Gate + 결정론 지표 + Jev Taste 확률 + 복잡도 페널티를 합산해 0.00 ~ 100.00 통합 스칼라 점수를 계산한다.
 *
 * @param {{
 *   hardGates?: Array<{ id: string, passed: boolean, reason?: string }>,
 *   frozenManifest?: Record<string, string>,
 *   strictFrozen?: boolean,
 *   deterministicMetrics?: Array<{
 *     id: string,
 *     direction: "higher_is_better" | "lower_is_better",
 *     target: number,
 *     floor?: number,
 *     ceiling?: number,
 *     weight?: number,
 *     value: number,
 *   }>,
 *   tasteScores?: Record<string, number>,
 *   tasteWeights?: Record<string, number>,
 *   categoryWeights?: { deterministic?: number, taste?: number },
 *   locDelta?: number,
 *   freeLocAllowance?: number,
 *   penaltyPerExtraLine?: number,
 *   maxComplexityPenalty?: number,
 * }} input
 */
export function computeCompositeScore(input = {}) {
  // 1. Frozen Eval 파일 변조 검증 (최우선 실격 조건)
  const frozenCheck =
    input.frozenManifest !== undefined
      ? verifyFrozenManifest(
          input.frozenManifest,
          input.strictFrozen ? { strict: true, noFollow: true } : undefined
        )
      : { intact: true, tamperedFiles: [] };

  if (!frozenCheck.intact) {
    return {
      totalScore: 0,
      hardGatesPassed: false,
      frozenCheck,
      failedGates: [
        frozenCheck.reasonCode === "EMPTY_MANIFEST" ? "EMPTY_MANIFEST" : "TAMPERED_FROZEN_FILES",
      ],
      deterministicScore: 0,
      tasteScore: 0,
      complexityPenalty: 0,
      components: [],
      lowestComponents: [],
    };
  }

  // 2. 이진 Hard Gates 검증 (하나라도 실패 시 총점 0점)
  const gates = Array.isArray(input.hardGates) ? input.hardGates : [];
  const failedGates = gates.filter((g) => !g.passed).map((g) => g.id);
  const hardGatesPassed = failedGates.length === 0;

  /** @type {Array<{ id: string, kind: "deterministic" | "taste", normalizedScore: number, weight: number }>} */
  const components = [];

  // 3. 결정론 지표 정규화 및 가중 평균 (0 ~ 1)
  const detSpecs = Array.isArray(input.deterministicMetrics) ? input.deterministicMetrics : [];
  let detWeightedSum = 0;
  let detWeightTotal = 0;
  for (const m of detSpecs) {
    const norm = scoreDeterministicMetric(m, m.value);
    const w = typeof m.weight === "number" && m.weight > 0 ? m.weight : 1.0;
    detWeightedSum += norm * w;
    detWeightTotal += w;
    components.push({ id: m.id, kind: "deterministic", normalizedScore: +norm.toFixed(4), weight: w });
  }
  const hasDet = detWeightTotal > 0;
  const detAvg = hasDet ? detWeightedSum / detWeightTotal : 0;

  // 4. Jev Taste 확률 점수 가중 평균 (0 ~ 1)
  const tasteMap = input.tasteScores && typeof input.tasteScores === "object" ? input.tasteScores : {};
  const tasteWeights = input.tasteWeights || {};
  let tasteWeightedSum = 0;
  let tasteWeightTotal = 0;
  for (const [id, prob] of Object.entries(tasteMap)) {
    if (typeof prob !== "number" || !Number.isFinite(prob)) continue;
    const clamped = Math.max(0, Math.min(1, prob));
    const w = typeof tasteWeights[id] === "number" && tasteWeights[id] > 0 ? tasteWeights[id] : 1.0;
    tasteWeightedSum += clamped * w;
    tasteWeightTotal += w;
    components.push({ id: id, kind: "taste", normalizedScore: +clamped.toFixed(4), weight: w });
  }
  const hasTaste = tasteWeightTotal > 0;
  const tasteAvg = hasTaste ? tasteWeightedSum / tasteWeightTotal : 0;

  // 5. 카테고리 가중 합산 (한쪽만 존재하면 자동으로 100% 비중 부여)
  const wDetRaw = input.categoryWeights?.deterministic ?? 0.75;
  const wTasteRaw = input.categoryWeights?.taste ?? 0.25;
  let rawHundred = 0;
  if (hasDet && hasTaste) {
    const sumW = wDetRaw + wTasteRaw;
    rawHundred = ((detAvg * wDetRaw + tasteAvg * wTasteRaw) / sumW) * 100;
  } else if (hasDet) {
    rawHundred = detAvg * 100;
  } else if (hasTaste) {
    rawHundred = tasteAvg * 100;
  } else {
    rawHundred = hardGatesPassed ? 100 : 0;
  }

  // 6. 코드·프롬프트 비대화 복잡도 페널티 (Occam's Razor)
  const locDelta = typeof input.locDelta === "number" && input.locDelta > 0 ? input.locDelta : 0;
  const freeLocAllowance = input.freeLocAllowance ?? 30;
  const penaltyPerExtraLine = input.penaltyPerExtraLine ?? 0.02;
  const maxComplexityPenalty = input.maxComplexityPenalty ?? 10;
  const extraLines = Math.max(0, locDelta - freeLocAllowance);
  const complexityPenalty = +Math.min(maxComplexityPenalty, extraLines * penaltyPerExtraLine).toFixed(4);

  const lowestComponents = [...components].sort((a, b) => a.normalizedScore - b.normalizedScore);

  if (!hardGatesPassed) {
    return {
      totalScore: 0,
      hardGatesPassed: false,
      frozenCheck,
      failedGates,
      deterministicScore: +(detAvg * 100).toFixed(4),
      tasteScore: +(tasteAvg * 100).toFixed(4),
      complexityPenalty,
      components,
      lowestComponents,
    };
  }

  const totalScore = +Math.max(0, Math.min(100, rawHundred - complexityPenalty)).toFixed(4);

  return {
    totalScore,
    hardGatesPassed: true,
    frozenCheck,
    failedGates: [],
    deterministicScore: +(detAvg * 100).toFixed(4),
    tasteScore: +(tasteAvg * 100).toFixed(4),
    complexityPenalty,
    components,
    lowestComponents,
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help") || args.length === 0) {
    console.log(
      "사용법:\n  eval-harness.mjs freeze --files <f1,f2,...>\n  eval-harness.mjs score --spec <eval-input.json>"
    );
    return;
  }

  const sub = args[0];
  const getOpt = (flag) => {
    const idx = args.indexOf(flag);
    return idx !== -1 && args[idx + 1] ? args[idx + 1] : undefined;
  };

  if (sub === "freeze") {
    const rawFiles = getOpt("--files");
    if (!rawFiles) throw new Error("--files <쉼표구분경로> 옵션이 필요합니다.");
    const list = rawFiles.split(",").map((s) => s.trim()).filter(Boolean);
    console.log(JSON.stringify(createFrozenManifest(list, { noFollow: true }), null, 2));
    return;
  }

  if (sub === "score") {
    const specPath = getOpt("--spec");
    if (!specPath) throw new Error("--spec <JSON경로> 옵션이 필요합니다.");
    const parsed = JSON.parse(await readFile(specPath, "utf8"));
    const res = computeCompositeScore(parsed);
    console.log(JSON.stringify(res, null, 2));
    if (!res.hardGatesPassed) process.exitCode = 1;
    return;
  }

  throw new Error(`지원하지 않는 하위 명령입니다: ${sub}`);
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  pathToFileURL((() => { try { return realpathSync(process.argv[1]); } catch { return path.resolve(process.argv[1]); } })()).href === import.meta.url;

if (isDirectRun) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
