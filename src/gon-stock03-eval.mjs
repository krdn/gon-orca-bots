#!/usr/bin/env node
import { realpathSync } from "node:fs";
/**
 * `gon-stock03` 도메인 전용 Loss Function 어댑터 (`gon-stock03-eval.mjs`).
 *
 * `gon-stock03` 메인 저장소를 직접 수정하지 않고 읽기 전용으로 연동하여 다음 2가지 도메인 산출물을
 * `eval-harness.mjs`의 0.00 ~ 100.00 연속 스칼라 점수로 변환한다:
 * 1. 장전 브리핑(`MorningReport` / `MorningAnalysis`) 품질 평가:
 *    - Hard Gates: 시크릿·단정적 매매 지시 부재, 원문 직접 인용(`quote`) 유효성, 반대 근거(`counter`) 기관·URL 독립성
 *    - 연속 지표: 수집 커버리지 비율, 발행 기관 다양성, 반대 근거 대칭성, 거시지표(FRED 3종) 완결성 + Jev Taste 확률
 * 2. 전략 리플레이(`compareMorningPolicies` 출력) Train / Holdout 분리 평가:
 *    - Hard Gates: 양(+)의 거래비용 반영, Train/Test 미래 참조(Look-ahead) 부재, 최대 낙폭(`maxDrawdown`) 상한 준수
 *    - 연속 지표: 보유 유지(`hold`) 대비 초과 복리 수익률, 최대 낙폭 방어율, 위험조정수익(Calmar형), 5거래일 블록 쌍체 t-통계량
 */

import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { computeCompositeScore, evaluateJevRubric } from "./eval-harness.mjs";
import { assertSafeTasteEntry } from "./taste-ledger.mjs";

/** 단정적 매수·매도 지시어 금칙 패턴 (`gon-stock03` 헌법: 참고 분석만 허용, 매매 지시 금지) */
const IMPERATIVE_TRADING_RE =
  /(즉시\s*(매수|매도)|무조건\s*(매수|매도|진입)|전량\s*(매수|매도)\s*하세요|수익을?\s*보장|원금\s*보장|강력\s*매수\s*추천)/i;

/** 장전 브리핑 암묵지(Taste) 평가용 기본 Jev `noul` 질문 묶음 */
export const GON_STOCK03_BRIEFING_RUBRIC = Object.freeze({
  taste_ste_ko_takeaway: {
    type: "noul",
    instructions:
      "요약 결론(takeaway/conclusion)의 첫 문장에 핵심 판단이 선행하고 불필요한 수식어나 중복 없이 간결한가?",
    criteria: {
      true: "첫 문장에 핵심 시사점이 명확히 제시되고 한국어 문장이 간결함",
      false: "배경 나열이 길거나 모호한 수식어가 반복됨",
    },
  },
  taste_fact_vs_inference: {
    type: "noul",
    instructions:
      "발행 기관의 원문 사실(quote)과 분석가의 해석(finding)이 과장이나 억지 종목 연결 없이 명확히 구분되었는가?",
    criteria: {
      true: "원문 인용 근거 범위 안에서만 차분하게 해석하고 과도한 비약을 피함",
      false: "원문에 없는 확정적 전망이나 무관한 종목 추론을 단정적으로 서술함",
    },
  },
  taste_honest_unmeasured: {
    type: "noul",
    instructions:
      "수집 실패한 출처나 미확인 지표를 추정으로 메우지 않고 한계(gaps/coverage/미측정)로 투명하게 공개했는가?",
    criteria: {
      true: "수집 범위와 누락·한계가 숨김없이 드러나 있음",
      false: "누락 데이터를 임의 추정하거나 불확실성을 숨김",
    },
  },
});

export const GON_STOCK03_BRIEFING_WEIGHTS = Object.freeze({
  taste_ste_ko_takeaway: 1.0,
  taste_fact_vs_inference: 1.2,
  taste_honest_unmeasured: 1.2,
});

/**
 * `shared/morning.ts`의 `canonicalSourceUrl`과 동일한 규칙으로 URL을 정규화한다.
 * @param {string} raw
 * @returns {string}
 */
export function canonicalSourceUrl(raw) {
  try {
    const parsed = new URL(raw);
    const pathname = parsed.pathname.replace(/\/+$/, "") || "/";
    return `${parsed.origin.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return String(raw || "").trim().toLowerCase();
  }
}

/**
 * `shared/morning.ts`의 `sourceInstitutionId`와 동일한 규칙으로 발행 기관 hostname을 추출한다.
 * @param {{ publisher?: string, url?: string }} source
 * @returns {string}
 */
export function sourceInstitutionId(source) {
  try {
    return new URL(String(source?.url || "")).hostname.toLowerCase();
  } catch {
    return String(source?.publisher || "").trim().toLowerCase();
  }
}

/**
 * 반대 근거(`counter`)가 기존 `views`와 URL·기관(hostname)·발행자명 모두 독립인지 검증한다.
 * @param {Array<{ publisher: string, url: string }>} views
 * @param {{ publisher: string, url: string }} counter
 * @returns {boolean}
 */
export function isIndependentCounter(views, counter) {
  const counterUrl = canonicalSourceUrl(counter.url);
  const counterInst = sourceInstitutionId(counter);
  const counterPub = String(counter.publisher || "").trim().toLowerCase();
  return views.every(
    (v) =>
      canonicalSourceUrl(v.url) !== counterUrl &&
      sourceInstitutionId(v) !== counterInst &&
      String(v.publisher || "").trim().toLowerCase() !== counterPub
  );
}

/**
 * 장전 브리핑(`MorningReport` 또는 `MorningAnalysis` 래퍼)을 0~100 스칼라 점수로 평가한다.
 *
 * @param {Record<string, any>} report - 브리핑 객체
 * @param {{
 *   frozenManifest?: Record<string, string>,
 *   useJev?: boolean,
 *   jevBin?: string,
 *   mockJevAnswers?: Record<string, { noul: number }>,
 *   locDelta?: number,
 * }} [options]
 */
export function evaluateMorningBriefing(report, options = {}) {
  if (!report || typeof report !== "object") {
    throw new Error("유효한 브리핑 객체가 아닙니다.");
  }
  assertSafeTasteEntry(report, "morningReport");

  const analysis = report.analysis ?? report;
  const views = Array.isArray(analysis.views) ? analysis.views : [];
  const counter = analysis.counter ?? null;
  const coverage = analysis.coverage ?? report.analysisCoverage ?? null;
  const indicators = Array.isArray(report.indicators) ? report.indicators : [];
  const gaps = Array.isArray(report.gaps) ? report.gaps : [];

  // 텍스트 모음 검사 (단정적 매매 지시 여부)
  const allTexts = [
    analysis.takeaway || "",
    report.conclusion || "",
    ...views.map((v) => `${v?.finding || ""} ${v?.quote || ""}`),
    counter ? `${counter.finding || ""} ${counter.quote || ""}` : "",
  ].join("\n");

  const noImperativeAdvice = !IMPERATIVE_TRADING_RE.test(allTexts);

  const checkViewValid = (v) =>
    Boolean(
      v &&
        typeof v.publisher === "string" &&
        v.publisher.trim().length > 0 &&
        typeof v.url === "string" &&
        /^https:\/\//i.test(v.url.trim()) &&
        typeof v.quote === "string" &&
        v.quote.trim().length >= 8 &&
        v.quote.trim().length <= 200 &&
        typeof v.finding === "string" &&
        v.finding.trim().length > 0
    );

  const allViewsQuoted = views.length >= 1 && views.every(checkViewValid);
  const counterValid = counter === null ? true : checkViewValid(counter);
  const counterIndependent =
    counter === null ? true : counterValid && isIndependentCounter(views, counter);

  // 고유 기관 수 집계
  const institutions = new Set(views.map((v) => sourceInstitutionId(v)).filter(Boolean));
  if (counter && counterIndependent) {
    institutions.add(sourceInstitutionId(counter));
  }

  // 커버리지 정합성 및 비율
  const coverageRatio =
    coverage && typeof coverage.attempted === "number" && coverage.attempted > 0
      ? Math.min(1, Math.max(0, (coverage.collected ?? 0) / coverage.attempted))
      : views.length > 0
        ? 0.75
        : 0;

  // 반대 근거 대칭성 점수:
  // - 독립 기관 2곳 이상 + 독립 counter 제시 = 1.0
  // - 단일 기관만 수집되어 억지 추론 없이 counter: null 유지 = 0.85
  // - 복수 기관이 있으나 의견 충돌이 없어 counter: null = 0.45
  let counterSymmetry = 0;
  if (counter && counterIndependent) {
    counterSymmetry = 1.0;
  } else if (institutions.size <= 1 && counter === null) {
    counterSymmetry = 0.85;
  } else if (counter === null) {
    counterSymmetry = 0.45;
  }

  // 거시지표(FRED 3종) 완결성 또는 정직한 누락(gaps) 기록 점수
  let macroCompleteness = 0.8;
  if (indicators.length > 0) {
    const validMacro = indicators.filter((ind) => typeof ind?.latest === "number").length;
    const missingCount = indicators.length - validMacro;
    macroCompleteness =
      missingCount === 0
        ? 1.0
        : gaps.length > 0
          ? Math.min(0.9, validMacro / indicators.length + 0.25)
          : validMacro / indicators.length;
  }

  let tasteScores = {};
  if (options.useJev || options.mockJevAnswers) {
    const jevEval = evaluateJevRubric(
      {
        takeaway: analysis.takeaway ?? report.conclusion ?? "",
        viewsCount: views.length,
        views: views.map((v) => ({
          publisher: v.publisher,
          finding: v.finding,
          quote: v.quote,
        })),
        counter: counter
          ? { publisher: counter.publisher, finding: counter.finding, quote: counter.quote }
          : null,
        coverage,
        gaps,
      },
      GON_STOCK03_BRIEFING_RUBRIC,
      GON_STOCK03_BRIEFING_WEIGHTS,
      {
        jevBin: options.jevBin,
        mockAnswers: options.mockJevAnswers,
      }
    );
    if (jevEval.ok) {
      tasteScores = jevEval.scores;
    }
  }

  return computeCompositeScore({
    frozenManifest: options.frozenManifest,
    hardGates: [
      { id: "no_imperative_trading_advice", passed: noImperativeAdvice },
      { id: "all_views_sourced_and_quoted", passed: allViewsQuoted && counterValid },
      { id: "independent_counter_institution", passed: counterIndependent },
    ],
    deterministicMetrics: [
      {
        id: "source_coverage_ratio",
        direction: "higher_is_better",
        floor: 0.2,
        target: 1.0,
        weight: 1.2,
        value: coverageRatio,
      },
      {
        id: "institution_diversity",
        direction: "higher_is_better",
        floor: 0,
        target: 3,
        weight: 1.0,
        value: institutions.size,
      },
      {
        id: "counter_symmetry",
        direction: "higher_is_better",
        floor: 0,
        target: 1.0,
        weight: 1.3,
        value: counterSymmetry,
      },
      {
        id: "macro_completeness",
        direction: "higher_is_better",
        floor: 0,
        target: 1.0,
        weight: 0.8,
        value: macroCompleteness,
      },
    ],
    tasteScores,
    tasteWeights: GON_STOCK03_BRIEFING_WEIGHTS,
    categoryWeights: { deterministic: 0.7, taste: 0.3 },
    locDelta: options.locDelta,
  });
}

/**
 * `server/morning-replay.ts`의 `pairedEdge`와 동일한 비중첩 5거래일 블록 기준으로
 * 후보 정책(`policyKey`)과 기준(`baselineKey`) 간 연속 쌍체 t-통계량을 계산한다.
 * (표본이 2블록 미만이면 0 반환)
 *
 * @param {Array<Record<string, any>>} rows - 일별 수익률 샘플 배열
 * @param {string} policyKey - 예: "adaptive" | "fixed"
 * @param {string} [baselineKey] - 예: "unrestricted" | "hold"
 * @returns {number} t-statistic
 */
export function computePairedBlockTStat(rows, policyKey, baselineKey = "unrestricted") {
  if (!Array.isArray(rows) || rows.length < 10) return 0;
  /** @type {number[]} */
  const blocks = [];
  for (let i = 0; i + 5 <= rows.length; i += 5) {
    const diffAvg =
      rows.slice(i, i + 5).reduce((sum, r) => sum + ((r[policyKey] ?? 0) - (r[baselineKey] ?? 0)), 0) /
      5;
    blocks.push(diffAvg);
  }
  if (blocks.length < 2) return 0;
  const mean = blocks.reduce((s, v) => s + v, 0) / blocks.length;
  const variance =
    blocks.reduce((s, v) => s + (v - mean) ** 2, 0) / Math.max(1, blocks.length - 1);
  if (variance === 0) return mean > 0 ? 3.0 : mean < 0 ? -3.0 : 0;
  const se = Math.sqrt(variance / blocks.length);
  return +(mean / se).toFixed(6);
}

/**
 * `compareMorningPolicies` 결과의 특정 구간(`train` 또는 `test` Holdout)에 대해
 * 선택된 정책(`policyName`)의 위험조정 성과 스칼라 점수(0~100)를 산출한다.
 *
 * @param {Record<string, any>} replayOutput - `compareMorningPolicies` 반환 객체
 * @param {{
 *   split?: "train" | "test",
 *   policy?: "adaptive" | "fixed" | "unrestricted",
 *   maxAllowedDrawdown?: number,
 *   maxAllowedIntradayDrawdown?: number,
 *   frozenManifest?: Record<string, string>,
 *   locDelta?: number,
 * }} [options]
 */
export function evaluateReplaySplit(replayOutput, options = {}) {
  if (!replayOutput || typeof replayOutput !== "object") {
    throw new Error("유효한 morning-replay 결과 객체가 아닙니다.");
  }

  const split = options.split ?? "train";
  const policyName = options.policy ?? "adaptive";
  const maxAllowedDrawdown = options.maxAllowedDrawdown ?? 0.15;
  const maxAllowedIntradayDrawdown = options.maxAllowedIntradayDrawdown ?? 0.08;

  const statsList = Array.isArray(replayOutput[split]) ? replayOutput[split] : [];
  const targetStat = statsList.find((s) => s.policy === policyName);
  const holdStat = statsList.find((s) => s.policy === "hold");
  if (!targetStat || !holdStat) {
    throw new Error(`'${split}' 구간에서 '${policyName}' 또는 'hold' 통계를 찾을 수 없습니다.`);
  }

  const allSamples = Array.isArray(replayOutput.samples) ? replayOutput.samples : [];
  const testFrom = String(replayOutput.testFrom || "");
  const trainRows = allSamples.filter((s) => s.date < testFrom);
  const testRows = allSamples.filter((s) => s.date >= testFrom);
  const splitRows = split === "train" ? trainRows : testRows;

  // Hard Gates:
  // 1) 거래 비용(수수료 + 슬리피지 > 0) 반영 필수
  const totalCostBps = (replayOutput.feeBps ?? 0) + (replayOutput.slippageBps ?? 0);
  const costModeled = totalCostBps > 0;

  // 2) Train / Test 시간순 분리 무결성(미래 데이터 누수 차단)
  const chronologicalSplit =
    trainRows.length > 0 &&
    testRows.length > 0 &&
    trainRows.at(-1).date < testFrom &&
    testRows[0].date >= testFrom;

  // 3) 최대 낙폭 및 일중 최악 낙폭 안전 한도 준수
  const drawdownSafe =
    targetStat.maxDrawdown <= maxAllowedDrawdown &&
    targetStat.worstIntradayDrawdown <= maxAllowedIntradayDrawdown;

  const excessVsHold = targetStat.compoundedNet - holdStat.compoundedNet;
  const calmarLike =
    (targetStat.compoundedNet + 0.02) / Math.max(0.005, targetStat.maxDrawdown);
  const tStat = computePairedBlockTStat(splitRows, policyName, "unrestricted");

  return computeCompositeScore({
    frozenManifest: options.frozenManifest,
    hardGates: [
      { id: "positive_transaction_cost_modeled", passed: costModeled },
      { id: "chronological_train_test_split", passed: chronologicalSplit },
      { id: "drawdown_within_safety_cap", passed: drawdownSafe },
    ],
    deterministicMetrics: [
      {
        id: `${split}_excess_return_vs_hold`,
        direction: "higher_is_better",
        floor: -0.05,
        target: 0.05,
        weight: 1.2,
        value: excessVsHold,
      },
      {
        id: `${split}_max_drawdown_control`,
        direction: "lower_is_better",
        target: 0.01,
        ceiling: maxAllowedDrawdown,
        weight: 1.4,
        value: targetStat.maxDrawdown,
      },
      {
        id: `${split}_risk_adjusted_calmar`,
        direction: "higher_is_better",
        floor: 0,
        target: 3.0,
        weight: 1.1,
        value: calmarLike,
      },
      {
        id: `${split}_paired_5d_t_stat`,
        direction: "higher_is_better",
        floor: -1.0,
        target: 2.5,
        weight: 1.3,
        value: tStat,
      },
    ],
    locDelta: options.locDelta,
  });
}

/**
 * `gon-stock03` 저장소의 `scripts/morning-replay.ts`를 읽기 전용 자식 프로세스로 실행해
 * Train 점수와 Holdout(`test`) 점수를 한 번에 산출한다.
 *
 * @param {string} observationsJsonPath - 관측 JSON 파일 경로
 * @param {{
 *   repoDir?: string,
 *   policy?: "adaptive" | "fixed" | "unrestricted",
 *   frozenManifest?: Record<string, string>,
 * }} [options]
 */
export function runGonStock03ReplayEvaluation(observationsJsonPath, options = {}) {
  const repoDir = options.repoDir ?? path.join(os.homedir(), "llm-projects/gon-stock03");
  const scriptPath = path.join(repoDir, "scripts/morning-replay.ts");
  const proc = spawnSync(
    "node",
    ["--import", "tsx", scriptPath, path.resolve(observationsJsonPath)],
    {
      cwd: repoDir,
      encoding: "utf8",
      timeout: 30000,
    }
  );

  if (proc.error) {
    throw new Error(`morning-replay 실행 오류: ${proc.error.message}`);
  }
  if (proc.status !== 0) {
    throw new Error(`morning-replay 비정상 종료(code=${proc.status}): ${(proc.stderr || "").trim()}`);
  }

  const replayOutput = JSON.parse(proc.stdout);
  const policy = options.policy ?? "adaptive";

  return {
    policy,
    replaySummary: {
      source: replayOutput.source,
      testFrom: replayOutput.testFrom,
      train: replayOutput.train,
      test: replayOutput.test,
    },
    trainEval: evaluateReplaySplit(replayOutput, {
      split: "train",
      policy,
      frozenManifest: options.frozenManifest,
    }),
    holdoutEval: evaluateReplaySplit(replayOutput, {
      split: "test",
      policy,
      frozenManifest: options.frozenManifest,
    }),
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help") || args.length === 0) {
    console.log(
      "사용법:\n  gon-stock03-eval.mjs briefing --file <morning-report.json> [--use-jev]\n  gon-stock03-eval.mjs replay --observations <replay-input.json> [--policy adaptive|fixed] [--repo <경로>]"
    );
    return;
  }

  const sub = args[0];
  const getOpt = (flag) => {
    const idx = args.indexOf(flag);
    return idx !== -1 && args[idx + 1] ? args[idx + 1] : undefined;
  };

  if (sub === "briefing") {
    const filePath = getOpt("--file");
    if (!filePath) throw new Error("--file <morning-report.json> 옵션이 필요합니다.");
    const report = JSON.parse(await readFile(filePath, "utf8"));
    const res = evaluateMorningBriefing(report, { useJev: args.includes("--use-jev") });
    console.log(JSON.stringify(res, null, 2));
    if (!res.hardGatesPassed) process.exitCode = 1;
    return;
  }

  if (sub === "replay") {
    const obsPath = getOpt("--observations");
    if (!obsPath) throw new Error("--observations <replay-input.json> 옵션이 필요합니다.");
    const policy = /** @type {"adaptive" | "fixed" | "unrestricted"} */ (
      getOpt("--policy") ?? "adaptive"
    );
    const repoDir = getOpt("--repo");
    const res = runGonStock03ReplayEvaluation(obsPath, { policy, repoDir });
    console.log(JSON.stringify(res, null, 2));
    if (!res.trainEval.hardGatesPassed || !res.holdoutEval.hardGatesPassed) {
      process.exitCode = 1;
    }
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
