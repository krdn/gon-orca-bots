import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  ANTI_HALLUCINATION_GUARDS,
  DEFAULT_MODEL_POLICY,
  MODEL_POLICY_SCHEMA,
  applyLiveOverlay,
  buildBotSetCliArgs,
  buildCliSyntax,
  buildCodexPrimaryCandidate,
  buildGeminiInvertedCandidate,
  buildWorkerCliArgs,
  collectOAuthProfile,
  evaluateAntigravityTier,
  evaluateAvailability,
  evaluateCodexEffortGuard,
  extractLatestOrcaSeriesPoint,
  isRetiredSonnetModel,
  loadModelPolicy,
  normalizeCodexQuotaWindow,
  normalizePolicyConfig,
  parseAgyUsageJson,
  parseOrcaAccountList,
  readCodexLatestRateLimits,
  recommendModels,
} from "../src/model-advisor.mjs";
import {
  buildFactJudgeDispatch,
  evaluateExecutableReviewGate,
  evaluateFactAdjudicationEligibility,
  prepareAuditDispatch,
  runExecutableReview,
  verifyAuditFindings,
} from "../src/audit-dispatch.mjs";

const AS_OF = "2026-12-26T15:00:00+09:00";

function makeHomeWithCodex(tmpDir, { planType = "plus", used5h = 10, usedWeekly = 15, skipCodexSession = false } = {}) {
  const home = path.join(tmpDir, "home");
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  writeFileSync(
    path.join(home, ".codex/config.toml"),
    'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "high"\n',
    "utf8"
  );
  if (!skipCodexSession) {
    const sessDir = path.join(home, ".codex/sessions/2026/12/26");
    mkdirSync(sessDir, { recursive: true });
    const futureReset = Math.floor(Date.parse("2026-12-27T15:00:00+09:00") / 1000);
    const rateLimits = {
      limit_id: "codex",
      primary: { used_percent: used5h, window_minutes: 300, resets_at: futureReset },
      secondary: { used_percent: usedWeekly, window_minutes: 10080, resets_at: futureReset + 400000 },
    };
    if (planType !== null && planType !== undefined) {
      rateLimits.plan_type = planType;
    }
    writeFileSync(
      path.join(sessDir, "rollout-p1.jsonl"),
      `${JSON.stringify({ type: "event_msg", payload: { type: "token_count", rate_limits: rateLimits } })}\n`,
      "utf8"
    );
  }
  return home;
}

function makeRunner({
  gemWeekly = 0.75,
  gem5h = 0.75,
  w3p = 0.6,
  h3p = 0.5,
  w3pReset = "2027-01-01T00:00:00Z",
  orcaAccounts = "Managed Antigravity accounts (1):\n  user-1 (active)\n",
} = {}) {
  return (cmd, args) => {
    const key = `${cmd}:${args.join(" ")}`;
    if (key === "agy:models") {
      return {
        ok: true,
        status: 0,
        stdout: [
          "gemini-4-carbon-high\tGemini 4 Carbon (High)",
          "gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
          "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
          "gemini-4-neon-high\tGemini 4 Neon (High)",
          "gemini-helium-high\tGemini Helium (High)",
          "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
          "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
          "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
        ].join("\n"),
        stderr: "",
      };
    }
    if (key === "agy:usage --json") {
      return {
        ok: true,
        status: 0,
        stdout: JSON.stringify({
          groups: [
            {
              id: "gemini",
              buckets: [
                { id: "gemini-weekly", window: "weekly", remaining_fraction: gemWeekly, reset_time: "2027-01-02T00:00:00Z", disabled: false },
                { id: "gemini-5h", window: "5h", remaining_fraction: gem5h, reset_time: "2026-12-26T20:00:00+09:00", disabled: false },
              ],
            },
            {
              id: "claude-and-gpt",
              buckets: [
                { id: "3p-weekly", window: "weekly", remaining_fraction: w3p, reset_time: w3pReset, disabled: false },
                { id: "3p-5h", window: "5h", remaining_fraction: h3p, reset_time: "2026-12-26T20:00:00+09:00", disabled: false },
              ],
            },
          ],
        }),
        stderr: "",
      };
    }
    if (key === "orca:account list") {
      return { ok: true, status: 0, stdout: orcaAccounts, stderr: "" };
    }
    if (key === "claude:auth status") {
      return { ok: true, status: 0, stdout: JSON.stringify({ loggedIn: false }), stderr: "" };
    }
    if (key === "codex:login status") {
      return { ok: true, status: 0, stdout: "Logged in using ChatGPT", stderr: "" };
    }
    if (key === "opencode:auth list") {
      return { ok: true, status: 0, stdout: "Credentials\n└ 0 credentials\n", stderr: "" };
    }
    if (key === "opencode:models") {
      return { ok: true, status: 0, stdout: "", stderr: "" };
    }
    return { ok: false, status: 1, stdout: "", stderr: "unknown" };
  };
}

test("p1-1. model-policy.json SSOT 스키마·불변식·허용 저장소(krdn/ai-dev-atlas 포함)를 검증한다", () => {
  const loaded = loadModelPolicy();
  assert.equal(loaded.schema, MODEL_POLICY_SCHEMA);
  assert.equal(loaded.version, "2026-12-26");
  assert.equal(loaded.providers.claude, "disabled");
  assert.equal(loaded.providers.opencode, "disabled");
  assert.equal(loaded.providers.codex, "enabled");
  assert.equal(loaded.guardrails.allow3pSonnet, false);
  assert.equal(loaded.guardrails.useG1Credits, false);
  assert.equal(loaded.guardrails.blockOnSubscriptionError, true);
  assert.deepEqual(loaded.guardrails.codexAllowedPlanTypes, ["plus", "pro"]);
  assert.deepEqual(loaded.trackA.allowedReviewerFamilies, ["openai", "anthropic"]);
  assert.ok(loaded.allowedRepositories.includes("krdn/ai-dev-atlas"));
  assert.ok(loaded.allowedRepositories.includes("krdn/gon-orca-bots"));
  assert.equal(ANTI_HALLUCINATION_GUARDS.carbonMediumFactJudge.model, "gemini-4-carbon-medium");
  assert.equal(ANTI_HALLUCINATION_GUARDS.carbonMediumFactJudge.nonHallucinationPct, 95.8);
  assert.equal(DEFAULT_MODEL_POLICY.reviewLadder.tier2ThreePOpus.min3pWeeklyInclusive, 0.25);
});

test("p1-2. Antigravity Ultra 3축 티어(effectiveTier=min(weekly,5h))·5%p 히스테리시스·역할별 모델 매핑을 검증한다", () => {
  // Green (weekly>=0.50 & 5h>=0.35)
  const greenImpl = evaluateAntigravityTier({ weeklyFraction: 0.5, burst5hFraction: 0.35, role: "implementation" });
  assert.equal(greenImpl.effectiveTier, "green");
  assert.equal(greenImpl.roleModel.model, "gemini-4-neon-xhigh");
  assert.deepEqual(greenImpl.roleModel.cliArgs, ["--agent", "antigravity", "--model", "gemini-4-neon-xhigh"]);
  assert.deepEqual(greenImpl.roleModel.botSetCliArgs, [
    "--agent",
    "antigravity",
    "--model",
    "gemini-4-neon",
    "--effort",
    "xhigh",
  ]);
  assert.equal(greenImpl.rsiPaused, false);
  assert.equal(greenImpl.autoInvokeBlocked, false);

  assert.equal(
    evaluateAntigravityTier({ weeklyFraction: 0.7, burst5hFraction: 0.7, role: "security_infra_db" }).roleModel.model,
    "gemini-4-carbon-high"
  );
  assert.equal(
    evaluateAntigravityTier({ weeklyFraction: 0.7, burst5hFraction: 0.7, role: "fact_judge" }).roleModel.model,
    "gemini-4-carbon-medium"
  );
  assert.equal(
    evaluateAntigravityTier({ weeklyFraction: 0.7, burst5hFraction: 0.7, role: "coordinator_router" }).roleModel.model,
    "gemini-4-hydrogen-high"
  );
  assert.equal(
    evaluateAntigravityTier({ weeklyFraction: 0.7, burst5hFraction: 0.7, role: "docs_chore" }).roleModel.model,
    "gemini-4-hydrogen-high"
  );
  assert.equal(
    evaluateAntigravityTier({ weeklyFraction: 0.35, burst5hFraction: 0.35, role: "non_urgent" }).roleModel.model,
    "gemini-helium-high"
  );

  // min(weeklyTier, burst5hTier): weekly Green(0.80) + 5h Yellow(0.34) -> Yellow
  const burstBrake = evaluateAntigravityTier({ weeklyFraction: 0.8, burst5hFraction: 0.34, role: "implementation" });
  assert.equal(burstBrake.weeklyTier, "green");
  assert.equal(burstBrake.burst5hTier, "yellow");
  assert.equal(burstBrake.effectiveTier, "yellow");
  assert.equal(burstBrake.roleModel.model, "gemini-4-neon-high");

  // 5%p 히스테리시스: previousTier="yellow"에서 weekly=0.52(<0.55)는 Yellow 유지, 0.55 이상에서 Green 복귀
  const stayYellow = evaluateAntigravityTier({
    weeklyFraction: 0.52,
    burst5hFraction: 0.6,
    previousTier: "yellow",
    role: "implementation",
  });
  assert.equal(stayYellow.effectiveTier, "yellow");
  assert.equal(stayYellow.hysteresisPoints, 0.05);

  const recoverGreen = evaluateAntigravityTier({
    weeklyFraction: 0.55,
    burst5hFraction: 0.4,
    previousTier: "yellow",
    role: "implementation",
  });
  assert.equal(recoverGreen.effectiveTier, "green");

  // Red: RSI 일시 정지, 일반 helium-high, 고위험 읽기 carbon-medium
  const redGen = evaluateAntigravityTier({ weeklyFraction: 0.15, burst5hFraction: 0.5, role: "implementation" });
  assert.equal(redGen.effectiveTier, "red");
  assert.equal(redGen.roleModel.model, "gemini-helium-high");
  assert.equal(redGen.rsiPaused, true);
  assert.equal(redGen.autoInvokeBlocked, false);

  const redHigh = evaluateAntigravityTier({ weeklyFraction: 0.5, burst5hFraction: 0.15, role: "security_infra_db" });
  assert.equal(redHigh.effectiveTier, "red");
  assert.equal(redHigh.roleModel.model, "gemini-4-carbon-medium");

  // Critical: weekly < 0.05 OR 5h < 0.10 -> 자동 호출 차단
  const critWeekly = evaluateAntigravityTier({ weeklyFraction: 0.049, burst5hFraction: 0.8 });
  assert.equal(critWeekly.effectiveTier, "critical");
  assert.equal(critWeekly.autoInvokeBlocked, true);
  assert.equal(critWeekly.roleModel, null);

  const crit5h = evaluateAntigravityTier({ weeklyFraction: 0.8, burst5hFraction: 0.099 });
  assert.equal(crit5h.effectiveTier, "critical");
  assert.equal(crit5h.autoInvokeBlocked, true);
});

test("p1-3. Codex plan_type(plus|pro) effort 상한 가드 및 미확인 소스 fail-closed를 검증한다", () => {
  // plus: high 허용, xhigh/max/ultra 하드 차단
  const plusHigh = evaluateCodexEffortGuard({ planType: "plus", requestedEffort: "high", risk: "high" });
  assert.equal(plusHigh.allowed, true);
  assert.equal(plusHigh.effectiveEffort, "high");
  assert.equal(plusHigh.maxEffort, "high");

  for (const blockedEff of ["xhigh", "max", "ultra", "persistent"]) {
    const res = evaluateCodexEffortGuard({ planType: "plus", requestedEffort: blockedEff, risk: "high" });
    assert.equal(res.allowed, false, `plus에서 ${blockedEff} 차단 필수`);
  }

  // pro: 고위험에만 xhigh 선택 허용, standard xhigh 차단, max/ultra 계속 하드 차단
  const proHighXhigh = evaluateCodexEffortGuard({ planType: "pro", requestedEffort: "xhigh", risk: "high" });
  assert.equal(proHighXhigh.allowed, true);
  assert.equal(proHighXhigh.effectiveEffort, "xhigh");
  assert.equal(proHighXhigh.maxEffort, "xhigh");

  const proStdXhigh = evaluateCodexEffortGuard({ planType: "pro", requestedEffort: "xhigh", risk: "standard" });
  assert.equal(proStdXhigh.allowed, false);

  for (const blockedEff of ["max", "ultra"]) {
    const res = evaluateCodexEffortGuard({ planType: "pro", requestedEffort: blockedEff, risk: "high" });
    assert.equal(res.allowed, false, `pro에서도 ${blockedEff} 하드 차단 필수`);
  }

  // 미확인/비허용 plan_type -> fail-closed
  for (const badPlan of [null, "", "unknown", "free", "team"]) {
    const res = evaluateCodexEffortGuard({ planType: badPlan, requestedEffort: "high", risk: "high" });
    assert.equal(res.allowed, false, `plan_type=${String(badPlan)} fail-closed 차단 필수`);
  }
});

test("p1-4. Orca CLI 구문 경계(workerStart vs botSet) 및 3P useG1Credits:false 주입을 검증한다", () => {
  // workerStart: gemini-4-neon-xhigh는 --effort 생략
  const wsXhigh = buildWorkerCliArgs({ agent: "antigravity", model: "gemini-4-neon", effort: "xhigh" });
  assert.deepEqual(wsXhigh, ["--agent", "antigravity", "--model", "gemini-4-neon-xhigh"]);
  assert.equal(wsXhigh.includes("--effort"), false);

  // botSet: --model gemini-4-neon --effort xhigh 수용 형식
  const bsXhigh = buildBotSetCliArgs({ agent: "antigravity", model: "gemini-4-neon-xhigh", effort: "xhigh" });
  assert.deepEqual(bsXhigh, ["--agent", "antigravity", "--model", "gemini-4-neon", "--effort", "xhigh"]);

  // 3P Opus: workerStart에 --settings '{"useG1Credits":false}' 강제 주입
  const syntax3p = buildCliSyntax({
    agent: "antigravity",
    model: "claude-opus-5-5-high",
    effort: "high",
    is3p: true,
    useG1Credits: false,
    timeoutMs: 600000,
  });
  assert.deepEqual(syntax3p.workerStart, [
    "--agent",
    "antigravity",
    "--model",
    "claude-opus-5-5-high",
    "--effort",
    "high",
    "--settings",
    '{"useG1Credits":false}',
    "--timeout-ms",
    "600000",
  ]);
  assert.deepEqual(syntax3p.botSet, [
    "--agent",
    "antigravity",
    "--model",
    "claude-opus-5-5",
    "--effort",
    "high",
  ]);
});

test("p1-5. 3단계 사다리 전 분기(Codex >20% → 3P Opus >=25%&>=20% → Carbon/Neon 반전 + Critical 차단 + 48h 잉여 회수 + fail-closed)를 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "p1-ladder-"));
  try {
    // A) Tier 1: Codex Plus weekly=0.21(>0.20) & 5h=0.21(>0.20) -> gpt-6.3-astra high
    const homeA = makeHomeWithCodex(path.join(tmp, "a"), { planType: "plus", used5h: 79, usedWeekly: 79 });
    const runnerA = makeRunner({ w3p: 0.5, h3p: 0.5 });
    await collectOAuthProfile({ home: homeA, asOf: AS_OF, skipBenchmarks: true, runner: runnerA });
    const recA = recommendModels({
      home: homeA,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-neon-xhigh",
      runner: runnerA,
    });
    assert.equal(recA.selected.agent, "codex");
    assert.equal(recA.selected.model, "gpt-6.3-astra");
    assert.equal(recA.selected.effort, "high");
    assert.equal(recA.selected.planType, "plus");
    assert.equal(recA.secondary.model, "claude-opus-5-5-high");
    assert.equal(recA.secondary.useG1Credits, false);
    assert.ok(recA.secondary.cliArgs.includes('{"useG1Credits":false}'));

    // B) Tier 1 경계(=0.20은 >0.20 미충족) -> Tier 2 무료 3P Opus (3p-weekly=0.25, 3p-5h=0.20)
    const homeB = makeHomeWithCodex(path.join(tmp, "b"), { planType: "plus", used5h: 80, usedWeekly: 50 });
    const runnerB = makeRunner({ w3p: 0.25, h3p: 0.2 });
    await collectOAuthProfile({ home: homeB, asOf: AS_OF, skipBenchmarks: true, runner: runnerB });
    const recB = recommendModels({
      home: homeB,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "antigravity|gemini-4-neon-xhigh",
      runner: runnerB,
    });
    assert.equal(recB.primary.availableNow, false);
    assert.equal(recB.selected.agent, "antigravity");
    assert.equal(recB.selected.model, "claude-opus-5-5-high");
    assert.equal(recB.selected.useG1Credits, false);
    assert.equal(recB.selected.allow3pSonnet, false);

    // C) Fail-closed: plan_type 누락 -> Codex 차단 -> Tier 2 3P Opus로 안전 이동
    const homeUnknownPlan = makeHomeWithCodex(path.join(tmp, "unk"), { planType: null, used5h: 10, usedWeekly: 10 });
    await collectOAuthProfile({ home: homeUnknownPlan, asOf: AS_OF, skipBenchmarks: true, runner: runnerB });
    const recUnk = recommendModels({
      home: homeUnknownPlan,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-neon-xhigh",
      runner: runnerB,
    });
    assert.equal(recUnk.primary.availableNow, false);
    assert.equal(recUnk.selected.model, "claude-opus-5-5-high");

    // D) Tier 2 동결(3p-weekly=0.249 < 0.25) -> Sonnet 강등 없이 즉시 Tier 3 Carbon High (비-Carbon 작성자)
    const runnerFrozen3p = makeRunner({ gemWeekly: 0.7, gem5h: 0.7, w3p: 0.249, h3p: 0.8 });
    const recD = recommendModels({
      home: homeB,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-neon-xhigh",
      runner: runnerFrozen3p,
    });
    assert.equal(recD.selected.model, "gemini-4-carbon-high");
    assert.equal(recD.sameFamilyFallback, true);
    assert.equal(recD.requiresTrackAOnFallback, true);
    assert.equal(recD.requiresOwnerConfirmationOnFallback, true);
    assert.equal(recD.failClosed, true);

    // E) Tier 3 셀프 리뷰 방지 예외: Carbon 작성자 -> gemini-4-neon-xhigh (5h>=0.35), gemini-4-neon-high (5h<0.35)
    const recECarbonGreen = recommendModels({
      home: homeB,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-carbon-high",
      runner: runnerFrozen3p,
    });
    assert.equal(recECarbonGreen.selected.model, "gemini-4-neon-xhigh");
    assert.equal(recECarbonGreen.selected.cliArgs.includes("--effort"), false);
    assert.deepEqual(recECarbonGreen.selected.botSetCliArgs, [
      "--agent",
      "antigravity",
      "--model",
      "gemini-4-neon",
      "--effort",
      "xhigh",
    ]);

    const runnerCarbonLow5h = makeRunner({ gemWeekly: 0.7, gem5h: 0.34, w3p: 0.2, h3p: 0.1 });
    const recECarbonLow5h = recommendModels({
      home: homeB,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-carbon-high",
      runner: runnerCarbonLow5h,
    });
    assert.equal(recECarbonLow5h.selected.model, "gemini-4-neon-high");
    assert.equal(recECarbonLow5h.selected.effort, "high");

    // F) 리셋 48시간 이내 3p-weekly >= 0.50 잉여 회수 플래그 확인
    const runnerSurplus = makeRunner({
      w3p: 0.55,
      h3p: 0.5,
      w3pReset: "2026-12-27T15:00:00+09:00", // 24h 이내
    });
    const recSurplus = recommendModels({
      home: homeB,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "antigravity|gemini-4-neon-xhigh",
      runner: runnerSurplus,
    });
    assert.equal(recSurplus.surplusRecoveryEligible, true);

    // G) Gemini Critical (<0.05 weekly or <0.10 5h) + Codex/3P 불가 -> 자동 호출 전면 차단
    const runnerCritical = makeRunner({ gemWeekly: 0.04, gem5h: 0.5, w3p: 0.04, h3p: 0.0 });
    const recCrit = recommendModels({
      home: homeB,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-neon-xhigh",
      runner: runnerCritical,
    });
    assert.equal(recCrit.antigravityTier.effectiveTier, "critical");
    assert.equal(recCrit.allReviewersUnavailable, true);
    assert.equal(recCrit.autoApproveBlocked, true);
    assert.equal(recCrit.selected, null);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("p1-6. [1R Major 4 회귀] 활성 계정 plan_type 최우선 적용, 비활성 Pro 폴백 차단 및 실측 Plus/Free의 저장 Pro 덮어쓰기를 검증한다", async () => {
  // 1) parseOrcaAccountList: 활성 계정에 plan_type이 없으면 비활성 계정의 plan_type=pro로 절대 폴백 금지
  const parsedMulti = parseOrcaAccountList("Managed Codex accounts (2):\nA (active)\nB plan_type=pro");
  assert.equal(parsedMulti.codexPlanType, null);

  const parsedActivePlus = parseOrcaAccountList(
    "Managed Codex accounts (2):\nA (active) plan_type=plus\nB plan_type=pro"
  );
  assert.equal(parsedActivePlus.codexPlanType, "plus");

  const parsedSingle = parseOrcaAccountList("Managed Codex accounts (1):\nA plan_type=plus");
  assert.equal(parsedSingle.codexPlanType, "plus");

  // 2) evaluateAvailability: 저장 effectivePlanTier='pro'보다 최신 실측 quota.planType='plus' 최우선 -> xhigh 차단
  const asOfMs = Date.parse("2026-12-26T00:00:00Z");
  const availPlus = evaluateAvailability(
    {
      policies: { antigravity: "enabled", claude: "disabled", codex: "enabled", opencode: "disabled" },
      guardrails: DEFAULT_MODEL_POLICY.guardrails,
      providers: {
        codex: {
          oauthEligible: true,
          effectivePlanTier: "pro",
          detectedPlanTier: "pro",
          quota: {
            planType: "plus",
            primary: { remainingFraction: 0.6, resetTime: "2026-12-26T05:00:00Z" },
            secondary: { remainingFraction: 0.7, resetTime: "2027-01-01T00:00:00Z" },
          },
        },
      },
    },
    [],
    asOfMs
  );
  assert.equal(availPlus.codex.planType, "plus");
  assert.equal(availPlus.codex.availableNow, true);
  const effortGuard = evaluateCodexEffortGuard({
    risk: "high",
    requestedEffort: "xhigh",
    planType: availPlus.codex.planType,
  });
  assert.equal(effortGuard.allowed, false);

  // 3) 저장 effectivePlanTier='pro', 실측 quota.planType='free' -> availableNow: false / Astra 차단
  const availFree = evaluateAvailability(
    {
      policies: { antigravity: "enabled", claude: "disabled", codex: "enabled", opencode: "disabled" },
      guardrails: DEFAULT_MODEL_POLICY.guardrails,
      providers: {
        codex: {
          oauthEligible: true,
          effectivePlanTier: "pro",
          detectedPlanTier: "pro",
          quota: {
            planType: "free",
            primary: { remainingFraction: 0.6, resetTime: "2026-12-26T05:00:00Z" },
            secondary: { remainingFraction: 0.7, resetTime: "2027-01-01T00:00:00Z" },
          },
        },
      },
    },
    [],
    asOfMs
  );
  assert.equal(availFree.codex.planType, "free");
  assert.equal(availFree.codex.availableNow, false);

  // 4) applyLiveOverlay: 기존 detectedPlanTier='pro'가 있어도 최신 세션 plan_type='plus'로 덮어씀
  const tmp = await mkdtemp(path.join(os.tmpdir(), "p1-major4-"));
  try {
    const home = makeHomeWithCodex(tmp, { planType: "plus", used5h: 10, usedWeekly: 10 });
    const runner = makeRunner();
    const collected = await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner });
    const staleProProfile = structuredClone(collected.profile);
    staleProProfile.providers.codex.detectedPlanTier = "pro";
    staleProProfile.providers.codex.effectivePlanTier = "pro";
    staleProProfile.manualPlanOverrides = { codex: "pro" };
    const overlaid = applyLiveOverlay(staleProProfile, { home, asOf: AS_OF, runner });
    assert.equal(overlaid.profile.providers.codex.detectedPlanTier, "plus");
    assert.equal(overlaid.profile.providers.codex.effectivePlanTier, "plus");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("p1-7. [1R Major 5·6 회귀] 3P·Codex 두 창 실측 필수·만료 차단 및 Gemini 미확인/범위 초과 Fail-Closed 차단을 검증한다", () => {
  const asOfMs = Date.parse("2026-12-26T00:00:00Z");

  // Major 5-1) Antigravity OAuth 유효 + quota: null -> opusAvailable: false, geminiAvailable: false
  const noQuota = evaluateAvailability(
    {
      policies: { antigravity: "enabled", claude: "disabled", codex: "enabled", opencode: "disabled" },
      guardrails: DEFAULT_MODEL_POLICY.guardrails,
      providers: {
        antigravity: { oauthEligible: true, quota: null },
      },
    },
    [],
    asOfMs
  );
  assert.equal(noQuota.antigravity3p.opusAvailable, false);
  assert.equal(noQuota.antigravity3p.availableNow, false);
  assert.equal(noQuota.antigravityGemini.availableNow, false);

  // Major 5-2) 3p-weekly 0.5만 존재(3p-5h 누락 또는 disabled) -> opusAvailable: false
  for (const h3p of [undefined, { remainingFraction: 0, disabled: true }]) {
    const partial3p = evaluateAvailability(
      {
        policies: { antigravity: "enabled", claude: "disabled", codex: "enabled", opencode: "disabled" },
        guardrails: DEFAULT_MODEL_POLICY.guardrails,
        providers: {
          antigravity: {
            oauthEligible: true,
            quota: {
              "3p-weekly": { remainingFraction: 0.5, resetTime: "2027-01-01T00:00:00Z", disabled: false },
              ...(h3p ? { "3p-5h": h3p } : {}),
            },
          },
        },
      },
      [],
      asOfMs
    );
    assert.equal(partial3p.antigravity3p.opusAvailable, false);
    assert.equal(partial3p.antigravity3p.availableNow, false);
  }

  // Major 5-3) 3p-weekly 0.04(과거 resetTime 12/24), 5h 0.7 -> 리셋 경과만으로 가용 허용 금지
  const elapsed3p = evaluateAvailability(
    {
      policies: { antigravity: "enabled", claude: "disabled", codex: "enabled", opencode: "disabled" },
      guardrails: DEFAULT_MODEL_POLICY.guardrails,
      providers: {
        antigravity: {
          oauthEligible: true,
          quota: {
            "3p-weekly": { remainingFraction: 0.04, resetTime: "2026-12-24T01:00:00Z", disabled: false },
            "3p-5h": { remainingFraction: 0.7, resetTime: "2026-12-26T05:00:00Z", disabled: false },
          },
        },
      },
    },
    [],
    asOfMs
  );
  assert.equal(elapsed3p.antigravity3p.opusAvailable, false);
  assert.equal(elapsed3p.antigravity3p.availableNow, false);

  // Major 5-4) Codex Plus 5h 0.6, weekly 0.1(과거 resetTime 12/25) -> availableNow: false
  const elapsedCodex = evaluateAvailability(
    {
      policies: { antigravity: "enabled", claude: "disabled", codex: "enabled", opencode: "disabled" },
      guardrails: DEFAULT_MODEL_POLICY.guardrails,
      providers: {
        codex: {
          oauthEligible: true,
          quota: {
            planType: "plus",
            primary: { remainingFraction: 0.6, resetTime: "2026-12-26T05:00:00Z" },
            secondary: { remainingFraction: 0.1, resetTime: "2026-12-25T00:00:00Z" },
          },
        },
      },
    },
    [],
    asOfMs
  );
  assert.equal(elapsedCodex.codex.availableNow, false);

  // Major 6) evaluateAntigravityTier 빈 입력({}) 및 [0, 1] 범위 이탈 -> autoInvokeBlocked: true
  const emptyTier = evaluateAntigravityTier({});
  assert.equal(emptyTier.autoInvokeBlocked, true);
  assert.equal(emptyTier.effectiveTier, "critical");
  assert.equal(emptyTier.roleModel, null);

  for (const bad of [
    { weeklyFraction: 2, burst5hFraction: 5 },
    { weeklyFraction: -0.1, burst5hFraction: 0.5 },
    { weeklyFraction: 0.8, burst5hFraction: 1.5 },
    { weeklyFraction: Number.NaN, burst5hFraction: 0.8 },
  ]) {
    const res = evaluateAntigravityTier(bad);
    assert.equal(res.autoInvokeBlocked, true);
    assert.equal(res.quotaInvalid, true);
    assert.equal(res.roleModel, null);
  }
});

test("p1-8. [R2 Major 4 회귀] 신규 Codex 관측의 planType이 null이면 과거 Pro(quota/detected/effective/수동) 승계를 차단하고 xhigh·Astra를 거부한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "p1-r2-major4-"));
  try {
    const home = path.join(tmp, "home");
    mkdirSync(path.join(home, ".codex/sessions/2026/12/26"), { recursive: true });
    writeFileSync(
      path.join(home, ".codex/config.toml"),
      'model = "gpt-6.3-astra"\nmodel_reasoning_effort = "high"\n',
      "utf8"
    );
    const futureReset = Math.floor(Date.parse("2027-01-01T00:00:00Z") / 1000);
    // 신규 세션 관측: 잔여 0.7(used_percent 30)이나 plan_type이 null
    writeFileSync(
      path.join(home, ".codex/sessions/2026/12/26/rollout-null-plan.jsonl"),
      `${JSON.stringify({
        timestamp: "2026-12-26T05:50:00Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            plan_type: null,
            primary: { used_percent: 30, window_minutes: 300, resets_at: futureReset },
            secondary: { used_percent: 30, window_minutes: 10080, resets_at: futureReset },
          },
        },
      })}\n`,
      "utf8"
    );

    const staleProProfile = {
      schema: "model-advisor-profile/1",
      collectedAt: AS_OF,
      policies: { antigravity: "enabled", claude: "disabled", codex: "enabled", opencode: "disabled" },
      manualPlanOverrides: { codex: "pro" },
      guardrails: structuredClone(DEFAULT_MODEL_POLICY.guardrails),
      providers: {
        codex: {
          oauthEligible: true,
          detectedPlanTier: "pro",
          effectivePlanTier: "pro",
          planTierSource: "live_quota_observed",
          quota: {
            planType: "pro",
            primary: { remainingFraction: 0.7, resetTime: "2027-01-01T00:00:00Z" },
            secondary: { remainingFraction: 0.7, resetTime: "2027-01-01T00:00:00Z" },
          },
        },
      },
    };

    const runner = makeRunner();
    const overlaid = applyLiveOverlay(staleProProfile, { home, asOf: AS_OF, runner });
    const codexProv = overlaid.profile.providers.codex;
    assert.notEqual(codexProv.planTierSource, "live_quota_observed");
    assert.equal(codexProv.quota.planType, null);
    assert.equal(codexProv.detectedPlanTier, null);
    assert.equal(codexProv.effectivePlanTier, null);

    const asOfMs = Date.parse(AS_OF);
    const avail = evaluateAvailability(overlaid.profile, overlaid.activeCooldowns, asOfMs);
    assert.notEqual(avail.codex.planType, "pro");
    assert.equal(avail.codex.planType, null);
    assert.equal(avail.codex.availableNow, false);

    const cand = buildCodexPrimaryCandidate(overlaid.profile, avail, "pr_review", "high", {
      requestedCodexEffort: "xhigh",
    });
    assert.equal(cand.availableNow, false);
    assert.notEqual(cand.planType, "pro");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("p1-9. [R2 Major 5·6 회귀] 원시 수집기 범위 검증(무클램프)·반올림 전 판정·프로필 하한 약화 차단 및 Gemini 범위 밖 차단 전수 검증", async () => {
  const asOfMs = Date.parse("2026-12-26T00:00:00Z");

  // 1) normalizeCodexQuotaWindow: null / -10 / 101 / "" / false -> remainingFraction: null, invalid: true & availableNow: false
  for (const badUsed of [null, undefined, -10, 101, "", false, Number.NaN]) {
    const win = normalizeCodexQuotaWindow({ used_percent: badUsed, resets_at: 1798761600, window_minutes: 300 });
    assert.equal(win.remainingFraction, null, `used_percent=${String(badUsed)}은 null이어야 함`);
    assert.equal(win.invalid, true, `used_percent=${String(badUsed)}은 invalid=true여야 함`);

    const avail = evaluateAvailability(
      {
        policies: { antigravity: "enabled", claude: "disabled", codex: "enabled", opencode: "disabled" },
        guardrails: DEFAULT_MODEL_POLICY.guardrails,
        providers: {
          codex: {
            oauthEligible: true,
            quota: {
              planType: "plus",
              primary: win,
              secondary: { remainingFraction: 0.7, resetTime: "2027-01-01T00:00:00Z" },
            },
          },
        },
      },
      [],
      asOfMs
    );
    assert.equal(avail.codex.availableNow, false, `used_percent=${String(badUsed)} 결합 시 codex 차단 필수`);
  }

  // 2) parseAgyUsageJson: 3P 주간 0.24999는 0.25로 반올림하지 않고 정확히 유지해 Opus 차단
  const agyBorderline = parseAgyUsageJson(
    JSON.stringify({
      command: {
        data: {
          groups: [
            {
              name: "3P",
              buckets: [
                { id: "3p-weekly", window: "weekly", remaining_fraction: 0.24999, reset_time: "2027-01-01T00:00:00Z", disabled: false },
                { id: "3p-5h", window: "5h", remaining_fraction: 0.2, reset_time: "2027-01-01T00:00:00Z", disabled: false },
              ],
            },
          ],
        },
      },
    })
  );
  assert.equal(agyBorderline.ok, true);
  assert.equal(agyBorderline.buckets["3p-weekly"].remainingFraction, 0.24999);
  const availBorderline = evaluateAvailability(
    {
      policies: { antigravity: "enabled", claude: "disabled", codex: "enabled", opencode: "disabled" },
      guardrails: DEFAULT_MODEL_POLICY.guardrails,
      providers: { antigravity: { oauthEligible: true, quota: agyBorderline.buckets } },
    },
    [],
    asOfMs
  );
  assert.equal(availBorderline.antigravity3p.opusAvailable, false);
  assert.equal(availBorderline.antigravity3p.availableNow, false);

  // 3) normalizePolicyConfig + evaluateAvailability: 프로필 guardrails로 SSOT 하한 약화(0.1) 시도 차단
  const weakenedCfg = normalizePolicyConfig({
    policies: { antigravity: "enabled", claude: "disabled", codex: "enabled", opencode: "disabled" },
    guardrails: {
      minCodexWeeklyFraction: 0.1,
      minCodex5hFraction: 0.05,
      min3pWeeklyOpusFraction: 0.1,
      min3p5hFraction: 0.05,
      min3pWeeklyFraction: 0.01,
    },
  });
  assert.equal(weakenedCfg.guardrails.minCodexWeeklyFraction, 0.2);
  assert.equal(weakenedCfg.guardrails.minCodex5hFraction, 0.2);
  assert.equal(weakenedCfg.guardrails.min3pWeeklyOpusFraction, 0.25);
  assert.equal(weakenedCfg.guardrails.min3p5hFraction, 0.2);
  assert.equal(weakenedCfg.guardrails.min3pWeeklyFraction, 0.05);

  const availWeakened = evaluateAvailability(
    {
      policies: weakenedCfg.policies,
      guardrails: {
        // 직접 약화 객체를 넘겨도 evaluateAvailability가 SSOT 하한 미만 완화를 거부해야 함
        ...DEFAULT_MODEL_POLICY.guardrails,
        minCodexWeeklyFraction: 0.1,
        min3pWeeklyOpusFraction: 0.1,
      },
      providers: {
        codex: {
          oauthEligible: true,
          quota: {
            planType: "plus",
            primary: { remainingFraction: 0.7, resetTime: "2027-01-01T00:00:00Z" },
            secondary: { remainingFraction: 0.15, resetTime: "2027-01-01T00:00:00Z" },
          },
        },
        antigravity: {
          oauthEligible: true,
          quota: {
            "3p-weekly": { remainingFraction: 0.15, resetTime: "2027-01-01T00:00:00Z", disabled: false },
            "3p-5h": { remainingFraction: 0.7, resetTime: "2027-01-01T00:00:00Z", disabled: false },
          },
        },
      },
    },
    [],
    asOfMs
  );
  assert.equal(availWeakened.codex.availableNow, false);
  assert.equal(availWeakened.antigravity3p.opusAvailable, false);
  assert.equal(availWeakened.antigravity3p.availableNow, false);

  // 4) Major 6: parseAgyUsageJson -> applyLiveOverlay -> evaluateAvailability -> buildGeminiInvertedCandidate
  //    Gemini 범위 밖(2, 5 및 음수 -0.2)을 1/0으로 클램프하지 않고 무효 유지·자동 배정 차단
  for (const [wVal, hVal] of [
    [2, 5],
    [-0.2, 0.8],
    [0.8, -0.1],
  ]) {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "p1-r2-major6-"));
    try {
      const home = makeHomeWithCodex(tmp, { skipCodexSession: true });
      const badGemRunner = makeRunner({ gemWeekly: wVal, gem5h: hVal, w3p: 0.0, h3p: 0.0 });
      const baseProfile = {
        schema: "model-advisor-profile/1",
        collectedAt: AS_OF,
        policies: { antigravity: "enabled", claude: "disabled", codex: "disabled", opencode: "disabled" },
        guardrails: structuredClone(DEFAULT_MODEL_POLICY.guardrails),
        providers: {
          antigravity: { oauthEligible: true, quota: null },
        },
      };
      const overlaid = applyLiveOverlay(baseProfile, { home, asOf: AS_OF, runner: badGemRunner });
      const avail = evaluateAvailability(overlaid.profile, overlaid.activeCooldowns, Date.parse(AS_OF));
      assert.equal(avail.antigravityGemini.availableNow, false, `Gemini (${wVal},${hVal}) availableNow=false 필수`);
      assert.equal(avail.antigravityTier.autoInvokeBlocked, true, `Gemini (${wVal},${hVal}) autoInvokeBlocked=true 필수`);
      if (wVal < 0 || wVal > 1) {
        assert.equal(avail.antigravityGemini.weeklyFraction, null);
      }
      if (hVal < 0 || hVal > 1) {
        assert.equal(avail.antigravityGemini.burst5hFraction, null);
      }
      const invertedCand = buildGeminiInvertedCandidate("google", "high", avail, true, overlaid.profile, "pr_review");
      assert.equal(invertedCand.availableNow, false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
});

test("p1-10. [R3 Major 4 회귀] 최신 소스 planType=null 시 오래된 타 소스 Pro 승계 차단(양방향 대칭·시각 미확인 충돌 포함)", async () => {
  const T_ISO = "2026-12-26T00:00:00Z";
  const T_MS = Date.parse(T_ISO);
  const T_SEC = Math.floor(T_MS / 1000);
  const T_MINUS_1H_ISO = "2026-12-25T23:00:00Z";
  const T_MINUS_1H_SEC = Math.floor(Date.parse(T_MINUS_1H_ISO) / 1000);
  const RESET_SEC = Math.floor(Date.parse("2027-01-01T00:00:00Z") / 1000);

  const makeBaseProfile = () => ({
    schema: "model-advisor-profile/1",
    collectedAt: T_ISO,
    policies: { antigravity: "enabled", claude: "disabled", codex: "enabled", opencode: "disabled" },
    manualPlanOverrides: { codex: "pro" },
    guardrails: structuredClone(DEFAULT_MODEL_POLICY.guardrails),
    providers: {
      codex: {
        oauthEligible: true,
        detectedPlanTier: "pro",
        effectivePlanTier: "pro",
        planTierSource: "live_quota_observed",
        quota: {
          planType: "pro",
          primary: { remainingFraction: 0.7, resetTime: "2027-01-01T00:00:00Z" },
          secondary: { remainingFraction: 0.7, resetTime: "2027-01-01T00:00:00Z" },
        },
      },
    },
  });

  const runner = makeRunner();

  // 1) T 시점 Codex 세션(plan_type: null) + T-1h 오래된 Orca 기록(plan_type: "pro") -> Pro 승계·xhigh 차단
  {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "p1-r3-m4-a-"));
    try {
      const home = path.join(tmp, "home");
      mkdirSync(path.join(home, ".codex/sessions/2026/12/26"), { recursive: true });
      mkdirSync(path.join(home, ".config/orca"), { recursive: true });
      writeFileSync(
        path.join(home, ".codex/sessions/2026/12/26/rollout-latest.jsonl"),
        `${JSON.stringify({
          timestamp: T_ISO,
          type: "event_msg",
          payload: {
            type: "token_count",
            rate_limits: {
              limit_id: "codex",
              plan_type: null,
              primary: { used_percent: 30, window_minutes: 300, resets_at: RESET_SEC },
              secondary: { used_percent: 30, window_minutes: 10080, resets_at: RESET_SEC },
            },
          },
        })}\n`,
        "utf8"
      );
      writeFileSync(
        path.join(home, ".config/orca/orca-usage-readings.json"),
        JSON.stringify({
          version: 1,
          plan_type: "pro",
          series: {
            "local|codex|default|session": { windowMinutes: 300, points: [[T_MINUS_1H_SEC, 30, RESET_SEC]] },
            "local|codex|default|weekly": { windowMinutes: 10080, points: [[T_MINUS_1H_SEC, 30, RESET_SEC]] },
          },
        }),
        "utf8"
      );

      const merged = readCodexLatestRateLimits(home, T_MS);
      assert.equal(merged.planType, null);
      assert.equal(merged.planTypeSource, "latest_source_plan_unknown");

      const overlaid = applyLiveOverlay(makeBaseProfile(), { home, asOf: T_ISO, runner });
      assert.equal(overlaid.profile.providers.codex.quota.planType, null);
      assert.notEqual(overlaid.profile.providers.codex.planTierSource, "live_quota_observed");
      assert.equal(overlaid.profile.providers.codex.effectivePlanTier, null);

      const avail = evaluateAvailability(overlaid.profile, overlaid.activeCooldowns, T_MS);
      assert.equal(avail.codex.planType, null);
      assert.equal(avail.codex.availableNow, false);

      const cand = buildCodexPrimaryCandidate(overlaid.profile, avail, "pr_review", "high", {
        requestedCodexEffort: "xhigh",
      });
      assert.equal(cand.availableNow, false);
      assert.notEqual(cand.effort, "xhigh");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  // 2) 대칭 케이스: T 시점 Orca 기록(plan_type: null 또는 키 생략) + T-1h 오래된 세션(plan_type: "pro") -> 동일 차단
  for (const explicitNull of [true, false]) {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "p1-r3-m4-sym-"));
    try {
      const home = path.join(tmp, "home");
      mkdirSync(path.join(home, ".codex/sessions/2026/12/25"), { recursive: true });
      mkdirSync(path.join(home, ".config/orca"), { recursive: true });
      writeFileSync(
        path.join(home, ".codex/sessions/2026/12/25/rollout-old-pro.jsonl"),
        `${JSON.stringify({
          timestamp: T_MINUS_1H_ISO,
          type: "event_msg",
          payload: {
            type: "token_count",
            rate_limits: {
              limit_id: "codex",
              plan_type: "pro",
              primary: { used_percent: 30, window_minutes: 300, resets_at: RESET_SEC },
              secondary: { used_percent: 30, window_minutes: 10080, resets_at: RESET_SEC },
            },
          },
        })}\n`,
        "utf8"
      );
      const orcaPayload = {
        version: 1,
        ...(explicitNull ? { plan_type: null } : {}),
        series: {
          "local|codex|default|session": { windowMinutes: 300, points: [[T_SEC, 30, RESET_SEC]] },
          "local|codex|default|weekly": { windowMinutes: 10080, points: [[T_SEC, 30, RESET_SEC]] },
        },
      };
      writeFileSync(
        path.join(home, ".config/orca/orca-usage-readings.json"),
        JSON.stringify(orcaPayload),
        "utf8"
      );

      const overlaid = applyLiveOverlay(makeBaseProfile(), { home, asOf: T_ISO, runner });
      assert.equal(overlaid.profile.providers.codex.quota.planType, null);
      assert.notEqual(overlaid.profile.providers.codex.planTierSource, "live_quota_observed");
      assert.equal(overlaid.profile.providers.codex.effectivePlanTier, null);

      const avail = evaluateAvailability(overlaid.profile, overlaid.activeCooldowns, T_MS);
      assert.equal(avail.codex.availableNow, false);

      const cand = buildCodexPrimaryCandidate(overlaid.profile, avail, "pr_review", "high", {
        requestedCodexEffort: "xhigh",
      });
      assert.equal(cand.availableNow, false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  // 3) 관측 시각 비교 불가(세션 timestamp 누락) + 등급 충돌(plus vs pro) -> Fail-Closed 차단
  {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "p1-r3-m4-conflict-"));
    try {
      const home = path.join(tmp, "home");
      mkdirSync(path.join(home, ".codex/sessions/2026/12/26"), { recursive: true });
      mkdirSync(path.join(home, ".config/orca"), { recursive: true });
      writeFileSync(
        path.join(home, ".codex/sessions/2026/12/26/rollout-notime.jsonl"),
        `${JSON.stringify({
          type: "event_msg",
          payload: {
            type: "token_count",
            rate_limits: {
              limit_id: "codex",
              plan_type: "plus",
              primary: { used_percent: 30, window_minutes: 300, resets_at: RESET_SEC },
              secondary: { used_percent: 30, window_minutes: 10080, resets_at: RESET_SEC },
            },
          },
        })}\n`,
        "utf8"
      );
      writeFileSync(
        path.join(home, ".config/orca/orca-usage-readings.json"),
        JSON.stringify({
          version: 1,
          plan_type: "pro",
          series: {
            "local|codex|default|session": { windowMinutes: 300, points: [[T_SEC, 30, RESET_SEC]] },
            "local|codex|default|weekly": { windowMinutes: 10080, points: [[T_SEC, 30, RESET_SEC]] },
          },
        }),
        "utf8"
      );

      const merged = readCodexLatestRateLimits(home, T_MS);
      assert.equal(merged.planType, null);
      assert.equal(merged.planTypeSource, "plan_type_conflict");

      const overlaid = applyLiveOverlay(makeBaseProfile(), { home, asOf: T_ISO, runner });
      const avail = evaluateAvailability(overlaid.profile, overlaid.activeCooldowns, T_MS);
      assert.equal(avail.codex.planType, null);
      assert.equal(avail.codex.availableNow, false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
});

test("p1-11. [R3 Major 5 회귀] extractLatestOrcaSeriesPoint 최신 표본 오류(101/-5/null) 시 과거 정상 표본 부활 차단 및 최신 정상 대조군 검증", async () => {
  const T_ISO = "2026-12-26T00:00:00Z";
  const T_MS = Date.parse(T_ISO);
  const RESET_SEC = 1798761600; // 2027-01-01T00:00:00Z
  const KEY_5H = "local|codex|default|session";
  const KEY_WK = "local|codex|default|weekly";

  // 1) 최신 표본이 101 / -5 / null 이면 과거 정상(30)으로 부활 금지 -> remainingFraction: null, invalid: true, availableNow: false
  for (const badLatest of [101, -5, null, Number.NaN, "30"]) {
    const series = {
      [KEY_5H]: {
        windowMinutes: 300,
        points: [
          [1798243140, 30, RESET_SEC],
          [1798243200, badLatest, RESET_SEC],
        ],
      },
      [KEY_WK]: {
        windowMinutes: 10080,
        points: [[1798243200, 30, RESET_SEC]],
      },
    };
    const pt = extractLatestOrcaSeriesPoint(series, KEY_5H, 300);
    assert.ok(pt, `최신 무효 표본(${String(badLatest)})도 객체로 반환되어야 함`);
    assert.equal(pt.observedAtMs, 1798243200000);
    assert.equal(pt.window.remainingFraction, null);
    assert.equal(pt.window.invalid, true);

    const tmp = await mkdtemp(path.join(os.tmpdir(), "p1-r3-m5-"));
    try {
      const home = path.join(tmp, "home");
      mkdirSync(path.join(home, ".config/orca"), { recursive: true });
      writeFileSync(
        path.join(home, ".config/orca/orca-usage-readings.json"),
        JSON.stringify({ version: 1, plan_type: "plus", series }),
        "utf8"
      );
      const baseProfile = {
        schema: "model-advisor-profile/1",
        collectedAt: T_ISO,
        policies: { antigravity: "enabled", claude: "disabled", codex: "enabled", opencode: "disabled" },
        guardrails: structuredClone(DEFAULT_MODEL_POLICY.guardrails),
        providers: { codex: { oauthEligible: true, detectedPlanTier: "plus", effectivePlanTier: "plus", quota: null } },
      };
      const overlaid = applyLiveOverlay(baseProfile, { home, asOf: T_ISO, runner: makeRunner() });
      const avail = evaluateAvailability(overlaid.profile, overlaid.activeCooldowns, T_MS);
      assert.equal(avail.codex.availableNow, false, `최신 표본 ${String(badLatest)} 시 codex 차단 필수`);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  // 2) 대조군: 이전 표본이 101이고 최신 표본이 정상 30이면 remainingFraction=0.7, invalid=false
  const validLatestSeries = {
    [KEY_5H]: {
      windowMinutes: 300,
      points: [
        [1798243140, 101, RESET_SEC],
        [1798243200, 30, RESET_SEC],
      ],
    },
  };
  const validPt = extractLatestOrcaSeriesPoint(validLatestSeries, KEY_5H, 300);
  assert.ok(validPt);
  assert.equal(validPt.observedAtMs, 1798243200000);
  assert.equal(validPt.window.remainingFraction, 0.7);
  assert.equal(validPt.window.invalid, false);
});

test("p1-12. [R4 Major 4 회귀] Orca 창별(session vs weekly) 등급·시각 일치 및 collectOAuthProfile 충돌 후 offline=true Pro/xhigh 차단", async () => {
  const T_SEC = 1798243200; // 2026-12-26T00:00:00Z
  const T_ISO = "2026-12-26T00:00:00Z";
  const RESET_SEC = 1798761600; // 2027-01-01T00:00:00Z
  const KEY_5H = "local|codex|default|session";
  const KEY_WK = "local|codex|default|weekly";

  // 1) Orca session(T-60, plan_type: pro) + weekly(T, plan_type: plus) -> 최신 weekly plus 채택, 고위험 xhigh 차단
  {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "p1-r4-m4-win-plus-"));
    try {
      const home = path.join(tmp, "home");
      mkdirSync(path.join(home, ".config/orca"), { recursive: true });
      writeFileSync(
        path.join(home, ".config/orca/orca-usage-readings.json"),
        JSON.stringify({
          version: 1,
          series: {
            [KEY_5H]: { windowMinutes: 300, plan_type: "pro", points: [[T_SEC - 60, 30, RESET_SEC]] },
            [KEY_WK]: { windowMinutes: 10080, plan_type: "plus", points: [[T_SEC, 30, RESET_SEC]] },
          },
        }),
        "utf8"
      );
      const runner = makeRunner({ gemWeekly: 0.0, gem5h: 0.0, w3p: 0.0, h3p: 0.0 });
      await collectOAuthProfile({ home, asOf: T_ISO, skipBenchmarks: true, runner });
      const rec = recommendModels({
        home,
        asOf: T_ISO,
        task: "pr_review",
        risk: "high",
        authorAgent: "antigravity|gemini-4-neon-xhigh",
        requestedCodexEffort: "xhigh",
        runner,
      });
      assert.equal(rec.primary.planType, "plus");
      assert.equal(rec.primary.availableNow, false);
      assert.notEqual(rec.selected?.effort, "xhigh");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  // 2) Orca session(T-60, plan_type: pro) + weekly(T, plan_type: null 또는 생략) -> planType: null, availableNow: false, 선택 없음
  for (const weeklyFieldMode of ["explicit_null", "omitted"]) {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "p1-r4-m4-win-null-"));
    try {
      const home = path.join(tmp, "home");
      mkdirSync(path.join(home, ".config/orca"), { recursive: true });
      writeFileSync(
        path.join(home, ".config/orca/orca-usage-readings.json"),
        JSON.stringify({
          version: 1,
          series: {
            [KEY_5H]: { windowMinutes: 300, plan_type: "pro", points: [[T_SEC - 60, 30, RESET_SEC]] },
            [KEY_WK]: {
              windowMinutes: 10080,
              ...(weeklyFieldMode === "explicit_null" ? { plan_type: null } : {}),
              points: [[T_SEC, 30, RESET_SEC]],
            },
          },
        }),
        "utf8"
      );
      const runner = makeRunner({ gemWeekly: 0.0, gem5h: 0.0, w3p: 0.0, h3p: 0.0 });
      await collectOAuthProfile({ home, asOf: T_ISO, skipBenchmarks: true, runner });
      const rec = recommendModels({
        home,
        asOf: T_ISO,
        task: "pr_review",
        risk: "high",
        authorAgent: "antigravity|gemini-4-neon-xhigh",
        requestedCodexEffort: "xhigh",
        runner,
      });
      assert.equal(rec.primary.planType, null, `${weeklyFieldMode}: planType=null 필수`);
      assert.equal(rec.primary.availableNow, false, `${weeklyFieldMode}: availableNow=false 필수`);
      assert.equal(rec.selected, null, `${weeklyFieldMode}: selected=null 필수`);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  // 3) T 세션 Plus + T Orca Pro 충돌 + orca account list plan=pro -> 수집 및 offline=true 추천 모두 xhigh·Astra 차단
  {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "p1-r4-m4-offline-"));
    try {
      const home = path.join(tmp, "home");
      mkdirSync(path.join(home, ".codex/sessions/2026/12/26"), { recursive: true });
      mkdirSync(path.join(home, ".config/orca"), { recursive: true });
      writeFileSync(
        path.join(home, ".codex/sessions/2026/12/26/rollout-plus.jsonl"),
        `${JSON.stringify({
          timestamp: T_ISO,
          type: "event_msg",
          payload: {
            type: "token_count",
            rate_limits: {
              limit_id: "codex",
              plan_type: "plus",
              primary: { used_percent: 30, window_minutes: 300, resets_at: RESET_SEC },
              secondary: { used_percent: 30, window_minutes: 10080, resets_at: RESET_SEC },
            },
          },
        })}\n`,
        "utf8"
      );
      writeFileSync(
        path.join(home, ".config/orca/orca-usage-readings.json"),
        JSON.stringify({
          version: 1,
          plan_type: "pro",
          series: {
            [KEY_5H]: { windowMinutes: 300, points: [[T_SEC, 30, RESET_SEC]] },
            [KEY_WK]: { windowMinutes: 10080, points: [[T_SEC, 30, RESET_SEC]] },
          },
        }),
        "utf8"
      );

      const baseRunner = makeRunner({ gemWeekly: 0.0, gem5h: 0.0, w3p: 0.0, h3p: 0.0 });
      const runnerWithProAccount = (cmd, args) => {
        if (cmd === "orca" && args.join(" ") === "account list") {
          return {
            ok: true,
            status: 0,
            stdout: "Managed Codex accounts (1):\nfixture (active) plan=pro\n",
            stderr: "",
          };
        }
        return baseRunner(cmd, args);
      };

      const collected = await collectOAuthProfile({
        home,
        asOf: T_ISO,
        skipBenchmarks: true,
        runner: runnerWithProAccount,
      });
      const codexProv = collected.profile.providers.codex;
      assert.equal(codexProv.detectedPlanTier, null);
      assert.equal(codexProv.quota.planType, null);
      assert.notEqual(codexProv.planTierSource, "live_quota_observed");
      assert.equal(codexProv.effectivePlanTier, null);

      const offlineRec = recommendModels({
        home,
        asOf: T_ISO,
        offline: true,
        task: "pr_review",
        risk: "high",
        authorAgent: "antigravity|gemini-4-neon-xhigh",
        requestedCodexEffort: "xhigh",
        runner: runnerWithProAccount,
      });
      assert.equal(offlineRec.primary.availableNow, false);
      assert.equal(offlineRec.primary.planType, null);
      assert.equal(offlineRec.selected, null);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }
});

test("p1-13. [R4 Major 5 회귀] 길이 1 최신 표본([T])도 1단계 시각 비교에 포함해 직전 정상 표본 부활을 차단한다", async () => {
  const T_SEC = 1798243200; // 2026-12-26T00:00:00Z
  const T_ISO = "2026-12-26T00:00:00Z";
  const RESET_SEC = 1798761600;
  const KEY_5H = "local|codex|default|session";
  const KEY_WK = "local|codex|default|weekly";

  const series = {
    [KEY_WK]: { windowMinutes: 10080, points: [[T_SEC, 30, RESET_SEC]] },
    [KEY_5H]: {
      windowMinutes: 300,
      points: [
        [T_SEC - 60, 30, RESET_SEC],
        [T_SEC],
      ],
    },
  };
  const pt = extractLatestOrcaSeriesPoint(series, KEY_5H, 300);
  assert.ok(pt);
  assert.equal(pt.window.observedAt, "2026-12-26T00:00:00.000Z");
  assert.equal(pt.window.remainingFraction, null);
  assert.equal(pt.window.invalid, true);

  const tmp = await mkdtemp(path.join(os.tmpdir(), "p1-r4-m5-len1-"));
  try {
    const home = path.join(tmp, "home");
    mkdirSync(path.join(home, ".config/orca"), { recursive: true });
    writeFileSync(
      path.join(home, ".config/orca/orca-usage-readings.json"),
      JSON.stringify({ version: 1, plan_type: "plus", series }),
      "utf8"
    );
    const runner = makeRunner({ gemWeekly: 0.0, gem5h: 0.0, w3p: 0.0, h3p: 0.0 });
    await collectOAuthProfile({ home, asOf: T_ISO, skipBenchmarks: true, runner });
    const rec = recommendModels({
      home,
      asOf: T_ISO,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-neon-xhigh",
      requestedCodexEffort: "high",
      runner,
    });
    assert.equal(rec.primary.availableNow, false);
    assert.equal(rec.selected, null);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("p1-14. [R1 Major 3 회귀] 퇴출 claude-sonnet-5-5 무조건 차단 및 partial/malformed policy 무예외 SSOT 기본값·Fail-Closed 구조화 반환을 검증한다", () => {
  // 1) isRetiredSonnetModel 무조건 판별 및 손상 비문자열 안전성
  assert.equal(isRetiredSonnetModel("claude-sonnet-5-5"), true);
  assert.equal(isRetiredSonnetModel("claude-sonnet-5-5-high"), true);
  assert.equal(isRetiredSonnetModel("CLAUDE-SONNET-5.5"), true);
  assert.equal(isRetiredSonnetModel("claude-opus-5-5-high"), false);
  assert.equal(isRetiredSonnetModel(null), false);
  assert.equal(isRetiredSonnetModel({ toString: 0 }), false);

  // 2) evaluateAntigravityTier: partial policy -> SSOT 기본값 병합(무예외)
  const partialTier = evaluateAntigravityTier({
    weeklyFraction: 0.75,
    burst5hFraction: 0.65,
    role: "fact_judge",
    policy: {},
  });
  assert.equal(partialTier.effectiveTier, "green");
  assert.equal(partialTier.autoInvokeBlocked, false);
  assert.equal(partialTier.roleModel.model, "gemini-4-carbon-medium");

  const partialCustomRole = evaluateAntigravityTier({
    weeklyFraction: 0.75,
    burst5hFraction: 0.65,
    role: "fact_judge",
    policy: {
      antigravityUltra: {
        roles: { green: { fact_judge: { agent: "antigravity", model: "gemini-4-carbon-low", botModel: "gemini-4-carbon", effort: "low" } } },
      },
    },
  });
  assert.equal(partialCustomRole.effectiveTier, "green");
  assert.equal(partialCustomRole.roleModel.model, "gemini-4-carbon-low");

  // 3) evaluateAntigravityTier: malformed policy / 손상 임계치 / 주입된 Sonnet -> throw 없이 Fail-Closed 구조화 반환
  const malformedPolicies = [
    "corrupt",
    42,
    [],
    { antigravityUltra: "bad" },
    { antigravityUltra: { thresholds: "bad" } },
    { antigravityUltra: { thresholds: { green: { minWeekly: "oops" } } } },
    { antigravityUltra: { thresholds: { green: { minWeekly: 2 } } } },
    { antigravityUltra: { roles: [] } },
    { antigravityUltra: { roles: { green: "bad" } } },
    { antigravityUltra: { roles: { green: { fact_judge: { agent: "", model: "" } } } } },
  ];
  for (const badPol of malformedPolicies) {
    const res = evaluateAntigravityTier({
      weeklyFraction: 0.8,
      burst5hFraction: 0.8,
      role: "fact_judge",
      policy: badPol,
    });
    assert.equal(res.effectiveTier, "critical");
    assert.equal(res.autoInvokeBlocked, true);
    assert.equal(res.roleModel, null);
    assert.equal(res.policyInvalid, true);
    assert.equal(res.reason, "malformed_model_policy");
  }

  const injectedSonnetTier = evaluateAntigravityTier({
    weeklyFraction: 0.8,
    burst5hFraction: 0.8,
    role: "implementation",
    policy: {
      guardrails: { allow3pSonnet: true },
      antigravityUltra: {
        roles: { green: { implementation: { agent: "antigravity", model: "claude-sonnet-5-5-high", effort: "high" } } },
      },
    },
  });
  assert.equal(injectedSonnetTier.autoInvokeBlocked, true);
  assert.equal(injectedSonnetTier.roleModel, null);
  assert.equal(injectedSonnetTier.reason, "retired_sonnet_forbidden");

  // 4) buildWorkerCliArgs / buildBotSetCliArgs: partial·malformed policy·손상 입력·프로토타입 키·Antigravity Sonnet 무예외 안전 동작
  assert.deepEqual(buildWorkerCliArgs(null), []);
  assert.deepEqual(buildWorkerCliArgs({ agent: { toString: 0 }, model: "gemini-4-neon-xhigh" }), []);
  assert.deepEqual(
    buildWorkerCliArgs({ agent: "antigravity", model: "gemini-4-neon", effort: "xhigh", policy: {} }),
    ["--agent", "antigravity", "--model", "gemini-4-neon-xhigh"]
  );
  assert.deepEqual(
    buildWorkerCliArgs({
      agent: "antigravity",
      model: "claude-opus-5-5-high",
      effort: "high",
      is3p: true,
      policy: { cliSyntax: { antigravity: { workerStart: { threePInjectsSettings: ["bad-array"] } } } },
    }),
    ["--agent", "antigravity", "--model", "claude-opus-5-5-high", "--effort", "high", "--settings", '{"useG1Credits":false}']
  );
  assert.deepEqual(
    buildWorkerCliArgs({ agent: "antigravity", model: "claude-sonnet-5-5-high", effort: "high", policy: { guardrails: { allow3pSonnet: true } } }),
    []
  );

  assert.deepEqual(buildBotSetCliArgs(null), []);
  assert.deepEqual(buildBotSetCliArgs({ agent: "antigravity", model: { toString: 0 } }), []);
  assert.deepEqual(
    buildBotSetCliArgs({ agent: "antigravity", model: "gemini-4-neon-xhigh", policy: {} }),
    ["--agent", "antigravity", "--model", "gemini-4-neon", "--effort", "xhigh"]
  );
  assert.deepEqual(
    buildBotSetCliArgs({ agent: "antigravity", model: "gemini-4-neon-xhigh", policy: "malformed" }),
    ["--agent", "antigravity", "--model", "gemini-4-neon", "--effort", "xhigh"]
  );
  assert.deepEqual(
    buildBotSetCliArgs({ agent: "antigravity", model: "toString", policy: {} }),
    ["--agent", "antigravity", "--model", "toString"]
  );
  assert.deepEqual(
    buildBotSetCliArgs({ agent: "antigravity", model: "claude-sonnet-5-5-high", policy: { guardrails: { allow3pSonnet: true } } }),
    []
  );

  // 5) audit-dispatch: 주입 정책으로 Tier 2 / fact-judge에 Sonnet 배정 시도 -> 무조건 차단, partial/malformed 정책 무예외
  const injectedTier2Sonnet = prepareAuditDispatch(
    {
      repo: "krdn/gon-orca-bots",
      risk: "high",
      authorAgent: "antigravity|gemini-4-neon-xhigh",
      codex: { planType: "plus", weeklyFraction: 0.1, fiveHourFraction: 0.1 },
      antigravity3p: { weeklyFraction: 0.5, fiveHourFraction: 0.5 },
      antigravityGemini: { weeklyFraction: 0.8, fiveHourFraction: 0.8 },
    },
    {
      policy: {
        guardrails: { allow3pSonnet: true },
        reviewLadder: { tier2ThreePOpus: { model: "claude-sonnet-5-5-high" } },
      },
    }
  );
  assert.equal(injectedTier2Sonnet.ok, false);
  assert.equal(injectedTier2Sonnet.code, "THREE_P_SONNET_RETIRED");

  const partialDispatch = prepareAuditDispatch(
    {
      repo: "krdn/gon-orca-bots",
      risk: "high",
      authorAgent: "antigravity|gemini-4-neon-xhigh",
      codex: { planType: "plus", weeklyFraction: 0.8, fiveHourFraction: 0.8 },
    },
    { policy: {} }
  );
  assert.equal(partialDispatch.ok, true);
  assert.equal(partialDispatch.dispatch.model, "gpt-6.3-astra");

  const malformedDispatch = prepareAuditDispatch({ repo: "krdn/gon-orca-bots" }, { policy: "bad" });
  assert.equal(malformedDispatch.ok, false);
  assert.equal(malformedDispatch.code, "MALFORMED_MODEL_POLICY");

  const injectedFactJudgeSonnet = buildFactJudgeDispatch(
    { repo: "krdn/gon-orca-bots", mode: "preview" },
    { policy: { guardrails: { allow3pSonnet: true }, antiHallucinationGuards: { carbonMediumFactJudge: { model: "claude-sonnet-5-5-high" } } } }
  );
  assert.equal(injectedFactJudgeSonnet.ok, false);
  assert.equal(injectedFactJudgeSonnet.code, "THREE_P_SONNET_RETIRED");
});

test("p1-15. [R2 M8·m1 회귀] Tier 1 퇴출 모델/비허용 agent 주입 거부, 전 에이전트 Sonnet CLI 차단, 파일·객체 정책 손상 입력 일관 Fail-Closed를 검증한다", async () => {
  // 1) M8: buildWorkerCliArgs / buildBotSetCliArgs는 codex 포함 모든 에이전트에서 퇴출 Sonnet 차단
  assert.deepEqual(
    buildWorkerCliArgs({ agent: "codex", model: "claude-sonnet-5-5-high", effort: "high" }),
    []
  );
  assert.deepEqual(
    buildBotSetCliArgs({ agent: "codex", model: "claude-sonnet-5-5-high", effort: "high" }),
    []
  );

  // Tier 1 정책에 퇴출 모델(claude-sonnet-5-5-high) 또는 비허용 agent 주입 시 즉시 거부(ok:true / cliArgs:[] 금지)
  const baseTier1Req = {
    repo: "krdn/gon-orca-bots",
    risk: "high",
    authorAgent: "antigravity|gemini-4-neon-xhigh",
    codex: { planType: "plus", weeklyFraction: 0.8, fiveHourFraction: 0.8 },
    antigravityGemini: { weeklyFraction: 0.8, fiveHourFraction: 0.8 },
  };
  const tier1Sonnet = prepareAuditDispatch(baseTier1Req, {
    policy: {
      reviewLadder: { tier1Codex: { model: "claude-sonnet-5-5-high" } },
    },
  });
  assert.equal(tier1Sonnet.ok, false);
  assert.equal(tier1Sonnet.code, "THREE_P_SONNET_RETIRED");

  const tier1SonnetAgy = prepareAuditDispatch(baseTier1Req, {
    policy: {
      reviewLadder: { tier1Codex: { agent: "antigravity", model: "claude-sonnet-5-5-high" } },
    },
  });
  assert.equal(tier1SonnetAgy.ok, false);
  assert.equal(tier1SonnetAgy.code, "THREE_P_SONNET_RETIRED");

  const tier1WrongAgent = prepareAuditDispatch(baseTier1Req, {
    policy: {
      reviewLadder: { tier1Codex: { agent: "antigravity", model: "gpt-6.3-astra" } },
    },
  });
  assert.equal(tier1WrongAgent.ok, false);
  assert.equal(tier1WrongAgent.code, "DISPATCH_AGENT_NOT_ALLOWED");

  // Tier 2 / Tier 3 비허용 agent 주입도 거부
  const tier2WrongAgent = prepareAuditDispatch(
    {
      ...baseTier1Req,
      codex: { planType: "plus", weeklyFraction: 0.1, fiveHourFraction: 0.1 },
      antigravity3p: { weeklyFraction: 0.5, fiveHourFraction: 0.5 },
    },
    { policy: { reviewLadder: { tier2ThreePOpus: { agent: "codex" } } } }
  );
  assert.equal(tier2WrongAgent.ok, false);
  assert.equal(tier2WrongAgent.code, "DISPATCH_AGENT_NOT_ALLOWED");

  // 2) m1: 정책 파일과 직접 주입 객체 모두 동일한 스키마 검증기로 손상 중첩 타입을 구조화 거부(TypeError 금지)
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "p1-15-m1-"));
  try {
    const badAllowFile = path.join(tmpDir, "bad-allow.json");
    const badAllowObj = structuredClone(DEFAULT_MODEL_POLICY);
    badAllowObj.allowedRepositories = "krdn/gon-orca-bots";
    writeFileSync(badAllowFile, JSON.stringify(badAllowObj), "utf8");

    assert.throws(() => loadModelPolicy(badAllowFile), (err) => err?.code === "INVALID_MODEL_POLICY");

    const faFileRes = evaluateFactAdjudicationEligibility(
      { repo: "krdn/gon-orca-bots" },
      { policyPath: badAllowFile }
    );
    assert.equal(faFileRes.ok, false);
    assert.equal(faFileRes.code, "MALFORMED_MODEL_POLICY");

    const gateFileRes = evaluateExecutableReviewGate(
      { repo: "krdn/gon-orca-bots", risk: "high", isCrossRepository: false, trustedAuthor: true },
      { policyPath: badAllowFile }
    );
    assert.equal(gateFileRes.ok, false);
    assert.equal(gateFileRes.code, "MALFORMED_MODEL_POLICY");

    const execFileRes = await runExecutableReview(
      { repo: "krdn/gon-orca-bots", risk: "high", isCrossRepository: false, trustedAuthor: true },
      { policyPath: badAllowFile }
    );
    assert.equal(execFileRes.ok, false);
    assert.equal(execFileRes.code, "MALFORMED_MODEL_POLICY");

    const dispatchFileRes = prepareAuditDispatch({ repo: "krdn/gon-orca-bots" }, { policyPath: badAllowFile });
    assert.equal(dispatchFileRes.ok, false);
    assert.equal(dispatchFileRes.code, "MALFORMED_MODEL_POLICY");

    const verifyFileRes = verifyAuditFindings({ findings: [] }, { policyPath: badAllowFile });
    assert.equal(verifyFileRes.ok, false);
    assert.equal(verifyFileRes.errorCode, "MALFORMED_MODEL_POLICY");

    // 직접 주입 codexBlockedEfforts: 1 -> TypeError 없이 MALFORMED_MODEL_POLICY
    const badEffortsRes = prepareAuditDispatch(
      { ...baseTier1Req, requestedEffort: "high" },
      { policy: { guardrails: { codexBlockedEfforts: 1 } } }
    );
    assert.equal(badEffortsRes.ok, false);
    assert.equal(badEffortsRes.code, "MALFORMED_MODEL_POLICY");

    // enabled: "false" -> 게이트와 실행기 모두 동일하게 MALFORMED_MODEL_POLICY로 거부
    const badEnabledPol = { antiHallucinationGuards: { highRiskExecutableReview: { enabled: "false" } } };
    const gateBadEnabled = evaluateExecutableReviewGate(
      { repo: "krdn/gon-orca-bots", risk: "high", isCrossRepository: false, trustedAuthor: true },
      { policy: badEnabledPol }
    );
    const execBadEnabled = await runExecutableReview(
      { repo: "krdn/gon-orca-bots", risk: "high", isCrossRepository: false, trustedAuthor: true },
      { policy: badEnabledPol }
    );
    assert.equal(gateBadEnabled.ok, false);
    assert.equal(gateBadEnabled.code, "MALFORMED_MODEL_POLICY");
    assert.equal(execBadEnabled.ok, false);
    assert.equal(execBadEnabled.code, "MALFORMED_MODEL_POLICY");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("p1-16. [R3 Minor M8·Minor m1 회귀] 직접 CLI 생성기의 claude Sonnet/비허용 agent 차단, evaluateAntigravityTier 비허용 agent 차단, 파일 tier1Codex 누락 구조화 거부를 검증한다", async () => {
  // 1) Minor M8: 직접 CLI 생성기 호출에서 agent:"claude" + Sonnet 및 agent:"other" + Astra 모두 빈 배열 차단
  assert.deepEqual(
    buildWorkerCliArgs({ agent: "claude", model: "claude-sonnet-5-5-high", effort: "high" }),
    []
  );
  assert.deepEqual(
    buildBotSetCliArgs({ agent: "claude", model: "claude-sonnet-5-5-high", effort: "high" }),
    []
  );
  assert.deepEqual(
    buildWorkerCliArgs({ agent: "other", model: "gpt-6.3-astra", effort: "high" }),
    []
  );
  assert.deepEqual(
    buildBotSetCliArgs({ agent: "other", model: "gpt-6.3-astra", effort: "high" }),
    []
  );

  // evaluateAntigravityTier에서 green.fact_judge.agent="other" 주입 시 autoInvokeBlocked=true + policyInvalid=true
  const badAgentTier = evaluateAntigravityTier({
    weeklyFraction: 0.85,
    burst5hFraction: 0.85,
    role: "fact_judge",
    policy: {
      antigravityUltra: {
        roles: {
          green: {
            fact_judge: { agent: "other", model: "gemini-4-carbon-medium", effort: "medium" },
          },
        },
      },
    },
  });
  assert.equal(badAgentTier.autoInvokeBlocked, true);
  assert.equal(badAgentTier.roleModel, null);
  assert.equal(badAgentTier.effectiveTier, "critical");
  assert.equal(badAgentTier.policyInvalid, true);
  assert.equal(badAgentTier.reason, "malformed_model_policy");

  // 2) Minor m1: 정책 파일에서 reviewLadder.tier1Codex 삭제 시 loadModelPolicy 및 prepareAuditDispatch가 TypeError 없이 구조화 거부
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "p1-16-m1-"));
  try {
    const missingTier1File = path.join(tmpDir, "missing-tier1.json");
    const polObj = structuredClone(DEFAULT_MODEL_POLICY);
    delete polObj.reviewLadder.tier1Codex;
    writeFileSync(missingTier1File, JSON.stringify(polObj), "utf8");

    assert.throws(() => loadModelPolicy(missingTier1File), (err) => err?.code === "INVALID_MODEL_POLICY");

    const dispatchRes = prepareAuditDispatch(
      {
        repo: "krdn/gon-orca-bots",
        risk: "high",
        authorAgent: "antigravity|gemini-4-neon-xhigh",
        codex: { planType: "plus", weeklyFraction: 0.8, fiveHourFraction: 0.8 },
      },
      { policyPath: missingTier1File }
    );
    assert.equal(dispatchRes.ok, false);
    assert.equal(dispatchRes.code, "MALFORMED_MODEL_POLICY");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
