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
  buildBotSetCliArgs,
  buildCliSyntax,
  buildWorkerCliArgs,
  collectOAuthProfile,
  evaluateAntigravityTier,
  evaluateCodexEffortGuard,
  loadModelPolicy,
  recommendModels,
} from "../src/model-advisor.mjs";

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
