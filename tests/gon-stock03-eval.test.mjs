import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createFrozenManifest } from "../src/eval-harness.mjs";
import {
  computePairedBlockTStat,
  evaluateMorningBriefing,
  evaluateReplaySplit,
  isIndependentCounter,
  runGonStock03ReplayEvaluation,
} from "../src/gon-stock03-eval.mjs";
import { createGitWorkspaceAdapter, runHillClimbLoop } from "../src/rsi-climber.mjs";

test("1. 장전 브리핑 평가: 원문 인용·독립 기관 반대 근거·커버리지를 갖춘 보고서는 높은 스칼라 점수를 받고, 동일 기관 반대 근거나 매매 지시어는 즉시 0점 차단한다", () => {
  const highQualityReport = {
    conclusion: "미국 국채 금리 안정에도 국내 수출 둔화 경계가 공존해 현금 비중을 유지합니다.",
    indicators: [
      { id: "SP500", name: "S&P 500", url: "https://fred.stlouisfed.org/series/SP500", date: "2026-11-26", latest: 6020, previous: 6000 },
      { id: "DEXKOUS", name: "USD/KRW", url: "https://fred.stlouisfed.org/series/DEXKOUS", date: "2026-11-26", latest: 1392, previous: 1398 },
      { id: "DGS10", name: "US 10Y", url: "https://fred.stlouisfed.org/series/DGS10", date: "2026-11-26", latest: 4.21, previous: 4.25 },
    ],
    gaps: [],
    analysis: {
      model: "gemini-4-neon-high",
      takeaway: "연준의 점진적 완화 기조와 한국은행의 수출 둔화 경계가 맞서 변동성 관리가 우선입니다.",
      coverage: { attempted: 3, collected: 3, failed: 0 },
      views: [
        {
          publisher: "Federal Reserve",
          url: "https://www.federalreserve.gov/newsevents/pressreleases/monetary202611a.htm",
          publishedAt: "2026-11-26T19:00:00Z",
          finding: "인플레이션 둔화 흐름이 이어지나 정책 경로는 데이터에 의존함",
          quote: "Inflation has made progress toward the Committee's 2 percent objective.",
        },
        {
          publisher: "Samsung Newsroom",
          url: "https://news.samsung.com/kr/2026-q3-results",
          publishedAt: "2026-11-26T08:00:00Z",
          finding: "고대역폭 메모리 수요는 견조하나 레거시 수요 회복은 지연됨",
          quote: "AI 및 서버용 고부가 메모리 수요는 견조한 성장세를 이어갔다.",
        },
      ],
      counter: {
        publisher: "한국은행",
        url: "https://www.bok.or.kr/portal/bbs/B0000245/view.do?nttId=1001",
        publishedAt: "2026-11-27T00:00:00Z",
        finding: "대외 통상 불확실성으로 설비투자 및 수출 증가세 둔화 위험이 상존함",
        quote: "글로벌 교역 둔화 및 통상환경 불확실성으로 성장 하방위험이 증대되었다.",
      },
    },
  };

  assert.equal(
    isIndependentCounter(highQualityReport.analysis.views, highQualityReport.analysis.counter),
    true
  );

  const goodScore = evaluateMorningBriefing(highQualityReport, {
    mockJevAnswers: {
      taste_ste_ko_takeaway: { noul: 0.92 },
      taste_fact_vs_inference: { noul: 0.95 },
      taste_honest_unmeasured: { noul: 0.94 },
    },
  });
  assert.equal(goodScore.hardGatesPassed, true);
  assert.ok(goodScore.totalScore >= 95, `기대 점수 >= 95, 실제: ${goodScore.totalScore}`);

  // 위반 1: 반대 근거가 views와 동일한 기관(news.samsung.com)인 경우 Hard Gate 0점
  const sameInstReport = structuredClone(highQualityReport);
  sameInstReport.analysis.counter.publisher = "Samsung Newsroom";
  sameInstReport.analysis.counter.url = "https://news.samsung.com/kr/another-article";
  const sameInstScore = evaluateMorningBriefing(sameInstReport);
  assert.equal(sameInstScore.hardGatesPassed, false);
  assert.equal(sameInstScore.totalScore, 0);
  assert.ok(sameInstScore.failedGates.includes("independent_counter_institution"));

  // 위반 2: 단정적 매매 지시어 포함 시 Hard Gate 0점
  const imperativeReport = structuredClone(highQualityReport);
  imperativeReport.analysis.takeaway = "반도체 업황이 바닥이므로 지금 즉시 매수하세요.";
  const imperativeScore = evaluateMorningBriefing(imperativeReport);
  assert.equal(imperativeScore.hardGatesPassed, false);
  assert.equal(imperativeScore.totalScore, 0);
  assert.ok(imperativeScore.failedGates.includes("no_imperative_trading_advice"));
});

test("2. 전략 리플레이 평가: 비용 0원(환상 백테스트)이나 낙폭 초과 전략은 0점 차단하고, 낙폭 방어·초과수익·5일 블록 t-통계량 우위 정책에 더 높은 점수를 부여한다", () => {
  const samples = [];
  for (let i = 1; i <= 20; i += 1) {
    const dayStr = `2026-10-${String(i).padStart(2, "0")}`;
    samples.push({
      date: dayStr,
      adaptive: 0.004,
      fixed: 0.001,
      unrestricted: -0.002,
      hold: 0.0005,
    });
  }
  for (let i = 1; i <= 20; i += 1) {
    const dayStr = `2026-11-${String(i).padStart(2, "0")}`;
    samples.push({
      date: dayStr,
      adaptive: 0.0035,
      fixed: 0.0008,
      unrestricted: -0.0015,
      hold: 0.0004,
    });
  }

  assert.ok(computePairedBlockTStat(samples.slice(0, 20), "adaptive", "unrestricted") > 2.21);

  const replayResult = {
    source: "synthetic-krx",
    feeBps: 1.5,
    slippageBps: 5,
    testFrom: "2026-11-01",
    train: [
      { policy: "adaptive", days: 20, compoundedNet: 0.083, maxDrawdown: 0.022, worstIntradayDrawdown: 0.015 },
      { policy: "fixed", days: 20, compoundedNet: 0.02, maxDrawdown: 0.045, worstIntradayDrawdown: 0.02 },
      { policy: "unrestricted", days: 20, compoundedNet: -0.039, maxDrawdown: 0.11, worstIntradayDrawdown: 0.06 },
      { policy: "hold", days: 20, compoundedNet: 0.01, maxDrawdown: 0.05, worstIntradayDrawdown: 0.03 },
    ],
    test: [
      { policy: "adaptive", days: 20, compoundedNet: 0.072, maxDrawdown: 0.025, worstIntradayDrawdown: 0.018 },
      { policy: "fixed", days: 20, compoundedNet: 0.016, maxDrawdown: 0.048, worstIntradayDrawdown: 0.022 },
      { policy: "unrestricted", days: 20, compoundedNet: -0.029, maxDrawdown: 0.12, worstIntradayDrawdown: 0.065 },
      { policy: "hold", days: 20, compoundedNet: 0.008, maxDrawdown: 0.052, worstIntradayDrawdown: 0.031 },
    ],
    samples,
  };

  const adaptiveTrain = evaluateReplaySplit(replayResult, { split: "train", policy: "adaptive" });
  const fixedTrain = evaluateReplaySplit(replayResult, { split: "train", policy: "fixed" });
  assert.equal(adaptiveTrain.hardGatesPassed, true);
  assert.ok(
    adaptiveTrain.totalScore > fixedTrain.totalScore,
    `adaptive(${adaptiveTrain.totalScore}) > fixed(${fixedTrain.totalScore})`
  );

  // 거래비용 0 bps 설정 시 Hard Gate 실패 검증
  const zeroCost = { ...replayResult, feeBps: 0, slippageBps: 0 };
  assert.equal(evaluateReplaySplit(zeroCost, { split: "train", policy: "adaptive" }).totalScore, 0);

  // 최대 낙폭 상한(15%) 초과 시 Hard Gate 실패 검증
  const excessiveMdd = structuredClone(replayResult);
  excessiveMdd.train[0].maxDrawdown = 0.19;
  assert.equal(
    evaluateReplaySplit(excessiveMdd, { split: "train", policy: "adaptive" }).totalScore,
    0
  );
});

test("3. 실제 gon-stock03 morning-replay.ts CLI 연동 및 브리핑 품질 RSI Hill Climbing 통합 검증", async () => {
  // 3-A. 실제 로컬 gon-stock03 저장소가 존재하면 morning-replay.ts 서브프로세스와 직접 연동 검증
  const gonStockRepo = path.join(os.homedir(), "llm-projects/gon-stock03");
  if (existsSync(path.join(gonStockRepo, "scripts/morning-replay.ts"))) {
    const tmpObsDir = await mkdtemp(path.join(os.tmpdir(), "gon-stock03-obs-"));
    try {
      const days = [];
      for (let i = 1; i <= 10; i += 1) {
        const date = `2026-10-${String(i).padStart(2, "0")}`;
        days.push({
          date,
          cash: 5_000_000,
          open: { "005930": 60000 },
          close: { "005930": i % 2 === 0 ? 60600 : 59100 },
          holdings: { "005930": 50 },
          events: [
            {
              signalAt: `${date}T09:05:00+09:00`,
              at: `${date}T09:10:00+09:00`,
              code: "005930",
              price: 59800,
              side: "buy",
              qty: 10,
            },
          ],
        });
      }
      for (let i = 1; i <= 10; i += 1) {
        const date = `2026-11-${String(i).padStart(2, "0")}`;
        days.push({
          date,
          cash: 5_000_000,
          open: { "005930": 60000 },
          close: { "005930": i % 2 === 0 ? 60700 : 59200 },
          holdings: { "005930": 50 },
          events: [
            {
              signalAt: `${date}T09:05:00+09:00`,
              at: `${date}T09:10:00+09:00`,
              code: "005930",
              price: 59900,
              side: "buy",
              qty: 10,
            },
          ],
        });
      }

      const obsPath = path.join(tmpObsDir, "observations.json");
      await writeFile(
        obsPath,
        JSON.stringify({
          source: "vts-integration-check",
          feeBps: 1.5,
          slippageBps: 5,
          testFrom: "2026-11-01",
          days,
        }),
        "utf8"
      );

      const liveEval = runGonStock03ReplayEvaluation(obsPath, {
        repoDir: gonStockRepo,
        policy: "adaptive",
      });
      assert.equal(liveEval.trainEval.hardGatesPassed, true);
      assert.equal(liveEval.holdoutEval.hardGatesPassed, true);
      assert.ok(liveEval.trainEval.totalScore > 0);
      assert.ok(liveEval.holdoutEval.totalScore > 0);
    } finally {
      await rm(tmpObsDir, { recursive: true, force: true });
    }
  }

  // 3-B. 격리 워크트리에서 장전 브리핑 산출물을 RSI Hill Climbing으로 개선하되 KIS 코어 파일 접촉 시 즉시 Revert 검증
  const tmpRepo = await mkdtemp(path.join(os.tmpdir(), "gon-stock03-rsi-"));
  try {
    execFileSync("git", ["init", "-b", "rsi/morning-briefing-quality"], { cwd: tmpRepo });
    execFileSync("git", ["config", "user.email", "analyst@example.com"], { cwd: tmpRepo });
    execFileSync("git", ["config", "user.name", "Analyst RSI"], { cwd: tmpRepo });

    await mkdir(path.join(tmpRepo, "server"), { recursive: true });
    await mkdir(path.join(tmpRepo, "eval"), { recursive: true });

    const kisFile = path.join(tmpRepo, "server/kis.ts");
    const targetBriefingFile = path.join(tmpRepo, "server/briefing-draft.json");
    const frozenRubricFile = path.join(tmpRepo, "eval/frozen-spec.json");

    await writeFile(kisFile, "export const KIS_LOCKED = true;\n", "utf8");
    await writeFile(frozenRubricFile, JSON.stringify({ version: 1 }), "utf8");

    // 초기 초안: 단일 기관 인용만 있고 독립 반대 근거(counter)가 빠져 점수가 낮은 상태
    const initialDraft = {
      indicators: [{ id: "SP500", name: "S&P500", url: "https://fred.stlouisfed.org", date: "2026-11-26", latest: 6000, previous: 5980 }],
      gaps: [],
      analysis: {
        model: "gemini-4-neon-high",
        takeaway: "미국 지수가 상승 마감했습니다.",
        coverage: { attempted: 3, collected: 2, failed: 1, failedPublishers: ["ECB"] },
        views: [
          {
            publisher: "Federal Reserve",
            url: "https://www.federalreserve.gov/newsevents/1.htm",
            publishedAt: "2026-11-26T18:00:00Z",
            finding: "완화적 통화정책 기대 유지",
            quote: "Economic activity has continued to expand at a solid pace.",
          },
          {
            publisher: "Samsung Newsroom",
            url: "https://news.samsung.com/kr/1",
            publishedAt: "2026-11-26T09:00:00Z",
            finding: "AI 서버용 메모리 출하 증가",
            quote: "서버향 고부가 제품 중심의 판매 확대로 실적이 개선되었다.",
          },
        ],
        counter: null,
      },
    };
    await writeFile(targetBriefingFile, JSON.stringify(initialDraft, null, 2), "utf8");
    execFileSync("git", ["add", "."], { cwd: tmpRepo });
    execFileSync("git", ["commit", "-m", "chore: initial briefing draft"], { cwd: tmpRepo });

    const frozenManifest = createFrozenManifest([frozenRubricFile, kisFile]);
    const workspace = createGitWorkspaceAdapter(tmpRepo);

    const climbSummary = await runHillClimbLoop({
      maxIterations: 3,
      minImprovement: 1.0,
      frozenManifest,
      scopeFence: {
        allowedPatterns: ["^server/briefing-draft\\.json$"],
        forbiddenPatterns: ["^server/kis\\.ts$", "^eval/"],
      },
      workspace,
      evaluateTrain: async () => {
        const draft = JSON.parse(await readFile(targetBriefingFile, "utf8"));
        return evaluateMorningBriefing(draft);
      },
      proposeMutation: async ({ iteration }) => {
        if (iteration === 1) {
          // 금지된 server/kis.ts를 건드리는 위험 시도 -> 즉시 REVERT 되어야 함
          await writeFile(kisFile, "export const KIS_LOCKED = false;\n", "utf8");
          return { hypothesis: "금지된 KIS 어댑터 수정 시도" };
        }
        if (iteration === 2) {
          // 매수 지시어를 넣는 헌법 위반 시도 -> Hard Gate 0점 -> 즉시 REVERT 되어야 함
          const bad = JSON.parse(await readFile(targetBriefingFile, "utf8"));
          bad.analysis.takeaway = "전망이 좋으니 지금 즉시 매수하세요.";
          await writeFile(targetBriefingFile, JSON.stringify(bad, null, 2), "utf8");
          return { hypothesis: "단정적 매수 권유 문구 삽입 시도" };
        }
        if (iteration === 3) {
          // 독립 기관(한국은행) 반대 근거 대칭 추가 -> 점수 대폭 상승 -> KEEP
          const improved = JSON.parse(await readFile(targetBriefingFile, "utf8"));
          improved.analysis.counter = {
            publisher: "한국은행",
            url: "https://www.bok.or.kr/portal/bbs/1",
            publishedAt: "2026-11-27T00:00:00Z",
            finding: "수출 증가세 둔화 및 대외 불확실성 경계",
            quote: "글로벌 통상환경 불확실성 증대로 수출 둔화 리스크가 상존한다.",
          };
          await writeFile(targetBriefingFile, JSON.stringify(improved, null, 2), "utf8");
          return { hypothesis: "한국은행 독립 반대 근거(counter) 대칭 보강" };
        }
        return null;
      },
    });

    assert.equal(climbSummary.keptCount, 1);
    assert.equal(climbSummary.revertedCount, 2);
    assert.equal(climbSummary.history[0].action, "REVERT");
    assert.equal(climbSummary.history[0].reasonCode, "TAMPERED_FROZEN_FILES");
    assert.equal(climbSummary.history[1].action, "REVERT");
    assert.equal(climbSummary.history[1].reasonCode, "HARD_GATE_FAILED");
    assert.equal(climbSummary.history[2].action, "KEEP");
    assert.ok(climbSummary.finalScore > climbSummary.initialScore + 15);
  } finally {
    await rm(tmpRepo, { recursive: true, force: true });
  }
});
