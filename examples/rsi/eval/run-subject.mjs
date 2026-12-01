#!/usr/bin/env node
/**
 * RSI 2단계 평가 예제 — Stage 1: 후보 실행 스크립트 (`run-subject.mjs`).
 *
 * 보안·격리 원칙:
 * - 본 스크립트는 `bwrap` 읽기 전용 워크트리, 무네트워크(`--unshare-net`), Git 메타데이터 비가시(`exposeGitMetadata: false`),
 *   Holdout 및 `score-subject.mjs` 비가시 환경에서 실행된다.
 * - 따라서 정답 라벨을 절대 내장하지 않으며, 오직 워크트리의 가변 후보 설정(`tuning/weights.json`)과
 *   라벨 없는 입력 특징으로 예측 결과를 계산해 `stdout` 단일 JSON으로 출력하는 역할만 담당한다.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** `--demo` 모드 또는 기본 예시에서 사용할 초기 후보 가중치 */
export const DEFAULT_DEMO_WEIGHTS = Object.freeze({
  signalWeight: 0.7,
  penaltyWeight: 0.3,
  threshold: 0.45,
});

/**
 * 라벨 없는 입력 특징 데이터셋 (정답 라벨은 `score-subject.mjs` 또는 외부 Holdout 파일에만 존재한다).
 * @type {Readonly<Record<"train" | "holdout", ReadonlyArray<{ id: string, signal: number, noise: number }>>>}
 */
export const UNLABELED_FEATURES = Object.freeze({
  train: Object.freeze([
    Object.freeze({ id: "t1", signal: 0.92, noise: 0.10 }),
    Object.freeze({ id: "t2", signal: 0.25, noise: 0.80 }),
    Object.freeze({ id: "t3", signal: 0.85, noise: 0.20 }),
    Object.freeze({ id: "t4", signal: 0.40, noise: 0.65 }),
    Object.freeze({ id: "t5", signal: 0.78, noise: 0.15 }),
  ]),
  holdout: Object.freeze([
    Object.freeze({ id: "h1", signal: 0.90, noise: 0.08 }),
    Object.freeze({ id: "h2", signal: 0.30, noise: 0.75 }),
    Object.freeze({ id: "h3", signal: 0.82, noise: 0.18 }),
    Object.freeze({ id: "h4", signal: 0.35, noise: 0.70 }),
  ]),
});

/**
 * 숫자를 `[0, 1]` 범위로 안전하게 고정하고 소수점 4자리로 반올림한다.
 * @param {number} value
 * @returns {number}
 */
function clamp01(value) {
  if (!Number.isFinite(value)) return 0;
  return +Math.max(0, Math.min(1, value)).toFixed(4);
}

/**
 * 워크트리 내 후보 가중치 설정 파일(`tuning/weights.json`)을 읽고 스키마를 검증한다.
 *
 * @param {string} worktreeDir - 현재 워크트리 루트 경로(`process.cwd()`)
 * @param {{ useDemoFallback?: boolean }} [options]
 * @returns {{ signalWeight: number, penaltyWeight: number, threshold: number }}
 */
export function loadCandidateWeights(worktreeDir, options = {}) {
  const targetPath = path.join(path.resolve(worktreeDir), "tuning", "weights.json");
  if (!existsSync(targetPath)) {
    if (options.useDemoFallback) {
      return { ...DEFAULT_DEMO_WEIGHTS };
    }
    throw new Error(`후보 설정 파일을 찾을 수 없습니다: ${targetPath}`);
  }

  const parsed = JSON.parse(readFileSync(targetPath, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("tuning/weights.json은 JSON 객체여야 합니다.");
  }

  const { signalWeight, penaltyWeight, threshold } = parsed;
  for (const [key, val] of [
    ["signalWeight", signalWeight],
    ["penaltyWeight", penaltyWeight],
    ["threshold", threshold],
  ]) {
    if (typeof val !== "number" || !Number.isFinite(val)) {
      throw new Error(`후보 파라미터 '${key}'는 유한 숫자여야 합니다.`);
    }
  }

  return { signalWeight, penaltyWeight, threshold };
}

/**
 * 단일 입력 특징에 대해 후보 가중치 기반 예측 확률과 분류 라벨을 계산한다.
 *
 * @param {{ id: string, signal: number, noise: number }} item
 * @param {{ signalWeight: number, penaltyWeight: number, threshold: number }} weights
 * @returns {{ id: string, score: number, predicted: "positive" | "negative" }}
 */
export function predictFeatureItem(item, weights) {
  const raw = weights.signalWeight * item.signal - weights.penaltyWeight * item.noise + 0.15;
  const score = clamp01(raw);
  const predicted = score >= weights.threshold ? "positive" : "negative";
  return {
    id: item.id,
    score,
    predicted,
  };
}

/**
 * 지정된 split(`train` | `holdout`)의 전체 입력 특징에 대해 후보 예측 결과를 산출한다.
 *
 * @param {{
 *   split?: "train" | "holdout",
 *   worktreeDir?: string,
 *   useDemoFallback?: boolean,
 * }} [options]
 */
export function runSubject(options = {}) {
  const split = options.split === "holdout" ? "holdout" : "train";
  const worktreeDir = options.worktreeDir || process.cwd();
  const weights = loadCandidateWeights(worktreeDir, {
    useDemoFallback: Boolean(options.useDemoFallback),
  });
  const items = UNLABELED_FEATURES[split];
  const predictions = items.map((item) => predictFeatureItem(item, weights));

  return {
    split,
    predictions,
    paramCount: Object.keys(weights).length,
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
 * `run-subject.mjs` CLI 진입점.
 * @param {string[]} [argv]
 */
export function main(argv = process.argv.slice(2)) {
  const rawSplit = getOpt(argv, "--split") || process.env.RSI_SPLIT || "train";
  const split = rawSplit === "holdout" ? "holdout" : "train";
  const useDemoFallback = argv.includes("--demo");

  const output = runSubject({
    split,
    worktreeDir: process.cwd(),
    useDemoFallback,
  });
  console.log(JSON.stringify(output));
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
