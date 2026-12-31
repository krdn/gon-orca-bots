import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { appendDecisionLog, evaluatePanel, extractDecisionLogMeta, maxTier } from "../src/arbiter-eval.mjs";
import {
  buildDecisionPayload,
  buildPanelModelCliArgs,
  DEGRADED_SAME_FAMILY_COUNTERARGUMENT_CHECKLIST,
  DEGRADED_SAME_FAMILY_WARNING_TAG,
  decideGate,
  deriveRiskClassFromFiles,
  evaluateAdvisoryFastTrackEligibility,
  evaluateDegradedSameFamilyFastTrackEligibility,
  findCachedAdvisoryDecision,
  normalizeAdvisoryPrRefs,
  PANEL_PROFILES,
  QUESTIONS,
  resolveStrictCanonicalProjectKey,
  runDecisionGate,
} from "../src/decision-gate.mjs";
import { auditDecisionLedgers } from "../src/token-audit.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");

/**
 * 테스트용 Jev Stage 1 응답 헬퍼.
 * @param {Record<string, any>} overrides
 */
function makeGateAnswers(overrides = {}) {
  return {
    touches_hard_gate: { noul: 0.05 },
    is_easily_reversible: { noul: 0.85 },
    missing_blocking_fact: { noul: 0.1 },
    is_policy_preference: { noul: 0.8 },
    needs_multi_model_panel: { noul: 0.85 },
    decision_category: { choice: "operational_policy" },
    ...overrides,
  };
}

function makePanel(panelist, overrides = {}) {
  return {
    panelist,
    choice: "opt1",
    confidence: 0.85,
    recommended_tier: "TIER_1",
    rationale: "근거 요약",
    must_have_conditions: ["조건 A"],
    strongest_counterargument: `${panelist} 반대 논거`,
    evidence_gaps: [],
    ...overrides,
  };
}

test("1. Hard Gate 확률 >= 0.3 이면 TIER_2 LOCK_OWNER_APPROVAL_ONLY로 영구 잠금한다", () => {
  const res = decideGate(makeGateAnswers({ touches_hard_gate: { noul: 0.34 } }));
  assert.equal(res.route, "LOCK_OWNER_APPROVAL_ONLY");
  assert.equal(res.tier, "TIER_2");
  assert.equal(res.requiresUserApproval, true);
  assert.equal(res.runBlindPanel, false);
  assert.equal(res.devilAdvocateOnly, true);
});

test("2. 객관적 핵심 사실 누락(missing_blocking_fact >= 0.7)이면 NEED_FACT_CHECK를 반환한다", () => {
  const res = decideGate(makeGateAnswers({ missing_blocking_fact: { noul: 0.78 } }));
  assert.equal(res.route, "NEED_FACT_CHECK");
  assert.equal(res.runBlindPanel, false);
});

test("3. 가역적 + 저위험 chore + 정책 선호 아님 + 패널 불필요면 FAST_PATH_SINGLE(TIER_0)로 간다", () => {
  const res = decideGate(
    makeGateAnswers({
      is_easily_reversible: { noul: 0.92 },
      is_policy_preference: { noul: 0.12 },
      needs_multi_model_panel: { noul: 0.15 },
      decision_category: { choice: "low_risk_chore" },
    })
  );
  assert.equal(res.route, "FAST_PATH_SINGLE");
  assert.equal(res.tier, "TIER_0");
  assert.equal(res.requiresUserApproval, false);
});

test("4. 정책 선호·설계 트레이드오프면 RUN_BLIND_PANEL(Phase 1 SSOT: Gemini 4 × Codex GPT-6.3-Astra / 무료 3P Opus 2인 이종 패널)을 배정한다", () => {
  const res = decideGate(makeGateAnswers());
  assert.equal(res.route, "RUN_BLIND_PANEL");
  assert.equal(res.tier, "TIER_1");
  assert.equal(res.runBlindPanel, true);
  assert.deepEqual(res.panels.panelistA, {
    id: "carbon-4",
    standardId: "neon-4-xhigh",
    agent: "antigravity",
    model: "gemini-4-carbon-high",
    standardModel: "gemini-4-neon-xhigh",
    yellowStandardModel: "gemini-4-neon-high",
    redStandardModel: "gemini-helium-high",
    effort: "high",
    standardEffort: "xhigh",
    cliArgs: ["--model", "gemini-4-carbon-high", "--effort", "high"],
    standardCliArgs: ["--model", "gemini-4-neon-xhigh"],
    standardBotSetCliArgs: ["--model", "gemini-4-neon", "--effort", "xhigh"],
    yellowStandardCliArgs: ["--model", "gemini-4-neon-high", "--effort", "high"],
    lens: "아키텍처·정책 일관성·시스템 리스크",
  });
  assert.deepEqual(res.panels.panelistB, {
    id: "astra-6.3",
    standardId: "astra-6.3",
    agent: "codex",
    model: "gpt-6.3-astra",
    standardModel: "gpt-6.3-astra",
    effort: "high",
    cliArgs: ["--model", "gpt-6.3-astra", "--effort", "high"],
    standardCliArgs: ["--model", "gpt-6.3-astra", "--effort", "high"],
    allowedPlanTypes: ["plus", "pro"],
    minCodexWeeklyFraction: 0.2,
    minCodex5hFraction: 0.2,
    nonProMaxEffort: "high",
    proHighRiskMaxEffort: "xhigh",
    blockedEfforts: ["max", "ultra", "persistent"],
    allowCodexAstra: true,
    allow3pOpus: true,
    allow3pSonnet: false,
    max3pModel: "claude-opus-5-5-high",
    min3pWeeklyOpusFraction: 0.25,
    min3p5hFraction: 0.2,
    useG1Credits: false,
    blockOnSubscriptionError: true,
    secondaryFallback: {
      agent: "antigravity",
      model: "claude-opus-5-5-high",
      effort: "high",
      quotaBucket: "3p-weekly",
      min3pWeeklyOpusFraction: 0.25,
      min3p5hFraction: 0.2,
      allow3pOpus: true,
      allow3pSonnet: false,
      useG1Credits: false,
      blockOnSubscriptionError: true,
      cliArgs: ["--model", "claude-opus-5-5-high", "--effort", "high", "--settings", '{"useG1Credits":false}'],
    },
    tertiaryFallback: {
      agent: "antigravity",
      model: "gemini-4-neon-xhigh",
      standardModel: "gemini-4-carbon-high",
      degradedModel: "gemini-4-neon-high",
      effort: "xhigh",
      standardEffort: "high",
      cliArgs: ["--model", "gemini-4-neon-xhigh"],
      standardCliArgs: ["--model", "gemini-4-carbon-high", "--effort", "high"],
      sameFamilyFallback: true,
      requiresTrackAOnFallback: true,
      requiresOwnerConfirmationOnFallback: true,
    },
    fallbackAgent: "antigravity",
    fallbackModel: "claude-opus-5-5-high",
    fallbackEffort: "high",
    fallbackCliArgs: ["--model", "claude-opus-5-5-high", "--effort", "high", "--settings", '{"useG1Credits":false}'],
    emergencyOnly: false,
    maxCodexModel: "gpt-6.3-astra",
    sameFamilyFallback: false,
    lens: "구현 타당성·보안 경계·엣지 케이스·반대 논거",
  });
  assert.equal("tiebreakerC" in res.panels, false);
});

test("5. 민감 키(token/secret/cano 등)는 buildDecisionPayload에서 즉시 차단한다", () => {
  assert.throws(
    () => buildDecisionPayload({ case_id: "x", nested: { api_key: "dummy" } }),
    /보안 경계 위반/
  );
  const failed = runDecisionGate({ case_id: "x", KIS_CANO: "12345678" });
  assert.equal(failed.ok, false);
  assert.equal(failed.gate.route, "ERROR_FALLBACK_MANUAL");
  assert.equal(failed.gate.tier, "TIER_2");
});

test("6. 존재하지 않는 Jev 바이너리는 fail-closed TIER_2를 반환한다", () => {
  const res = runDecisionGate({ case_id: "test" }, { jevBin: "/nonexistent/jev" });
  assert.equal(res.ok, false);
  assert.equal(res.gate.route, "ERROR_FALLBACK_MANUAL");
  assert.equal(res.gate.tier, "TIER_2");
  assert.equal(res.gate.requiresUserApproval, true);
});

test("7. Shadow 모드에서는 TIER_0 만장일치여도 자동 승인하지 않고 RECOMMEND_TO_OWNER를 반환한다", () => {
  const verdict = evaluatePanel({
    gateTier: "TIER_0",
    panelA: makePanel("carbon-4", { recommended_tier: "TIER_0", evidence_gaps: [] }),
    panelB: makePanel("opus-5.5", { recommended_tier: "TIER_0", evidence_gaps: [] }),
    mode: "shadow",
  });
  assert.equal(verdict.verdict, "RECOMMEND_TO_OWNER");
  assert.equal(verdict.autoApproved, false);
});

test("8. tier0_auto 모드에서 TIER_0 만장일치 + 근거 공백 0건이면 AUTO_APPROVE_TIER_0을 반환한다", () => {
  const verdict = evaluatePanel({
    gateTier: "TIER_0",
    panelA: makePanel("carbon-4", { recommended_tier: "TIER_0", evidence_gaps: [] }),
    panelB: makePanel("opus-5.5", { recommended_tier: "TIER_0", evidence_gaps: [] }),
    mode: "tier0_auto",
  });
  assert.equal(verdict.verdict, "AUTO_APPROVE_TIER_0");
  assert.equal(verdict.autoApproved, true);
  assert.equal(verdict.requiresUserApproval, false);
});

test("9. 보수적 maxTier: 어느 한 패널이라도 TIER_2면 만장일치여도 LOCK_OWNER_APPROVAL_ONLY로 잠근다", () => {
  assert.equal(maxTier("TIER_0", "TIER_2", "TIER_1"), "TIER_2");
  const verdict = evaluatePanel({
    gateTier: "TIER_0",
    panelA: makePanel("carbon-4", { recommended_tier: "TIER_2" }),
    panelB: makePanel("opus-5.5", { recommended_tier: "TIER_0" }),
    mode: "tier0_auto",
  });
  assert.equal(verdict.verdict, "LOCK_OWNER_APPROVAL_ONLY");
  assert.equal(verdict.autoApproved, false);
});

test("10. 패널 불일치 시 3차 워커 없이 즉시 ESCALATE_OWNER_SPLIT(DISAGREE_2)로 소유자에게 회부한다", () => {
  const needOwner = evaluatePanel({
    gateTier: "TIER_1",
    panelA: makePanel("carbon-4", { choice: "opt1" }),
    panelB: makePanel("opus-5.5", { choice: "opt2" }),
    mode: "tier0_auto",
  });
  assert.equal(needOwner.verdict, "ESCALATE_OWNER_SPLIT");
  assert.equal(needOwner.consensus, "DISAGREE_2");
  assert.equal(needOwner.needsTiebreaker, false);
  assert.equal(needOwner.requiresUserApproval, true);
  assert.equal(needOwner.recommendedChoice, null);
  assert.equal(needOwner.counterarguments.length, 2);

  // 현행 carbon-4 / neon-4 × opus-5.5 / sonnet-5.5 및 과거 레거시(argon-4 · astra-6.2) ID 모두 정상 합의 판정
  const carbonOpusUnanimous = evaluatePanel({
    gateTier: "TIER_1",
    panelA: makePanel("carbon-4", { choice: "opt1", recommended_tier: "TIER_1" }),
    panelB: makePanel("opus-5.5", { choice: "opt1", recommended_tier: "TIER_1" }),
    mode: "delegated",
    delegatedAllowed: true,
  });
  assert.equal(carbonOpusUnanimous.verdict, "AUTO_APPROVE_DELEGATED_TIER_1");
  assert.equal(carbonOpusUnanimous.consensus, "UNANIMOUS_2");

  const legacyUnanimous = evaluatePanel({
    gateTier: "TIER_1",
    panelA: makePanel("argon-4", { choice: "opt1", recommended_tier: "TIER_1" }),
    panelB: makePanel("astra-6.2", { choice: "opt1", recommended_tier: "TIER_1" }),
    mode: "delegated",
    delegatedAllowed: true,
  });
  assert.equal(legacyUnanimous.verdict, "AUTO_APPROVE_DELEGATED_TIER_1");
  assert.equal(legacyUnanimous.consensus, "UNANIMOUS_2");
});

test("11. appendDecisionLog는 KST 월별 JSONL 파일에 결정 감사 로그를 기록한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "decision-arbiter-"));
  try {
    const filePath = await appendDecisionLog(
      tmpDir,
      { caseId: "item5_q1", verdict: "RECOMMEND_TO_OWNER" },
      new Date("2026-11-26T12:00:00Z")
    );
    assert.ok(filePath.endsWith("2026-11.jsonl"));
    const content = await readFile(filePath, "utf8");
    const parsed = JSON.parse(content.trim());
    assert.equal(parsed.caseId, "item5_q1");
    assert.equal(parsed.loggedAtKst, "2026-11-26T21:00:00+09:00");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("12. Track A(advisoryOnly: true)는 Jev 상태에서 플래그를 제외하고 TIER_2 잠금을 유지한 채 블라인드 패널을 허용한다", () => {
  const payload = buildDecisionPayload({ case_id: "pr215_merge", advisoryOnly: true });
  assert.equal("advisoryOnly" in payload.state, false);
  assert.equal(payload.state.case_id, "pr215_merge");

  const gate = decideGate(makeGateAnswers({ touches_hard_gate: { noul: 0.92 } }), {
    advisoryOnly: true,
  });
  assert.equal(gate.route, "RUN_ADVISORY_PANEL_LOCKED");
  assert.equal(gate.tier, "TIER_2");
  assert.equal(gate.requiresUserApproval, true);
  assert.equal(gate.runBlindPanel, true);
  assert.equal(gate.devilAdvocateOnly, true);
  assert.equal(gate.panels.panelistA.id, "carbon-4");
  assert.equal(gate.panels.panelistA.standardId, "neon-4-xhigh");
  assert.equal(gate.panels.panelistA.agent, "antigravity");
  assert.equal(gate.panels.panelistA.model, "gemini-4-carbon-high");
  assert.equal(gate.panels.panelistA.standardModel, "gemini-4-neon-xhigh");
  assert.equal(gate.panels.panelistB.id, "astra-6.3");
  assert.equal(gate.panels.panelistB.agent, "codex");
  assert.equal(gate.panels.panelistB.model, "gpt-6.3-astra");
  assert.equal(gate.panels.panelistB.effort, "high");
  assert.equal(gate.panels.panelistB.fallbackAgent, "antigravity");
  assert.equal(gate.panels.panelistB.fallbackModel, "claude-opus-5-5-high");
  assert.equal(gate.panels.panelistB.secondaryFallback.allow3pSonnet, false);
  assert.equal(gate.panels.panelistB.secondaryFallback.useG1Credits, false);
  assert.equal(gate.panels.panelistB.tertiaryFallback.sameFamilyFallback, true);
  assert.equal(gate.panels.panelistB.tertiaryFallback.requiresOwnerConfirmationOnFallback, true);
  assert.equal(gate.panels.panelistB.allow3pOpus, true);
  assert.equal(gate.panels.panelistB.allow3pSonnet, false);
  assert.equal(gate.panels.panelistB.max3pModel, "claude-opus-5-5-high");
  assert.equal(gate.panels.panelistB.blockOnSubscriptionError, true);

  const verdict = evaluatePanel({
    gateTier: "TIER_2",
    panelA: makePanel("carbon-4", { choice: "opt1", recommended_tier: "TIER_1" }),
    panelB: makePanel("opus-5.5", { choice: "opt1", recommended_tier: "TIER_1" }),
    mode: "tier0_auto",
  });
  assert.equal(verdict.verdict, "LOCK_OWNER_APPROVAL_ONLY");
  assert.equal(verdict.autoApproved, false);
  assert.equal(verdict.requiresUserApproval, true);
  // hardGate가 낮게(0.05) 나와도 advisoryOnly=true면 절대 FAST_PATH_SINGLE로 빠지지 않고 TIER_2 잠금을 유지해야 함
  const lowHgAdvisory = decideGate(
    makeGateAnswers({
      touches_hard_gate: { noul: 0.05 },
      is_easily_reversible: { noul: 0.95 },
      is_policy_preference: { noul: 0.05 },
      needs_multi_model_panel: { noul: 0.05 },
      decision_category: { choice: "low_risk_chore" },
    }),
    { advisoryOnly: true }
  );
  assert.equal(lowHgAdvisory.route, "RUN_ADVISORY_PANEL_LOCKED");
  assert.equal(lowHgAdvisory.tier, "TIER_2");
  assert.equal(lowHgAdvisory.requiresUserApproval, true);

  // mode 오타나 동일 패널 ID 중복 입력은 즉시 차단해야 함
  assert.throws(
    () =>
      evaluatePanel({
        gateTier: "TIER_0",
        panelA: makePanel("carbon-4", { recommended_tier: "TIER_0" }),
        panelB: makePanel("opus-5.5", { recommended_tier: "TIER_0" }),
        // @ts-expect-error 잘못된 mode 검증
        mode: "shadow_typo",
      }),
    /유효하지 않은 mode/
  );
  assert.throws(
    () =>
      evaluatePanel({
        gateTier: "TIER_0",
        panelA: makePanel("carbon-4", { recommended_tier: "TIER_0" }),
        panelB: makePanel("carbon-4", { recommended_tier: "TIER_0" }),
        mode: "tier0_auto",
      }),
    /독립 패널 위반/
  );
});

test("13. runDecisionGate는 advisoryOnly=true일 때 Jev 장애와 무관하게 즉시 잠금 패널을 반환하되 민감 키는 차단한다", () => {
  const bypass = runDecisionGate(
    { case_id: "pr228_merge", advisoryOnly: true },
    { jevBin: "/nonexistent/jev-should-not-be-called" }
  );
  assert.equal(bypass.ok, true);
  assert.equal(bypass.model, "deterministic-advisory-bypass");
  assert.equal(bypass.gate.route, "RUN_ADVISORY_PANEL_LOCKED");
  assert.equal(bypass.gate.tier, "TIER_2");
  assert.equal(bypass.gate.requiresUserApproval, true);
  assert.equal(bypass.gate.runBlindPanel, true);

  const secretBlocked = runDecisionGate(
    { case_id: "pr228_merge", advisoryOnly: true, api_key: "leaked" },
    { jevBin: "/nonexistent/jev" }
  );
  assert.equal(secretBlocked.ok, false);
  assert.equal(secretBlocked.gate.route, "ERROR_FALLBACK_MANUAL");
});

test("14. PR 식별자가 전혀 없는 선행 설계 질의에 advisoryOnly=true가 오용되면 즉시 거부한다", () => {
  const misused = runDecisionGate(
    {
      caseId: "gon-stock03-item108-stage4-arch",
      subject: "[Item #108] 전략 스튜디오 4단계 아키텍처 설계 심사",
      advisoryOnly: true,
    },
    { jevBin: "/nonexistent/jev" }
  );
  assert.equal(misused.ok, false);
  assert.equal(misused.gate.route, "ERROR_FALLBACK_MANUAL");
  assert.equal(misused.gate.tier, "TIER_2");
  assert.match(misused.error, /PR 병합 사전 심사 전용/);
});

test("15. 원장 멱등 캐시(--ledger)는 동일 PR/스택 + headSha 또는 patchId의 만장일치 Track A만 캐시 적중하고 단독→스택 부분 일치는 차단한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "arbiter-cache-"));
  try {
    await appendDecisionLog(
      tmpDir,
      {
        caseId: "gon-stock03-pr247-solo",
        project: "krdn/gon-stock03",
        advisoryOnly: true,
        prNumber: 247,
        headSha: "c271514e0e203dac7fa0285cb61300ee7decfacb",
        patchId: "patch_pr247_v1",
        stage3: {
          verdict: "LOCK_OWNER_APPROVAL_ONLY",
          consensus: "UNANIMOUS_2",
          recommendedChoice: "opt1",
          mustHaveConditions: ["조건1"],
          counterarguments: [{ panelist: "argon-4", choice: "opt1", text: "반론1" }],
          evidenceGaps: [],
        },
      },
      new Date("2026-11-28T01:00:00Z")
    );

    // 1) 정확히 동일한 PR #247 (update-branch로 headSha가 바뀌어도 patchId가 동일하면 캐시 적중!)
    const hitByPatchId = runDecisionGate(
      {
        caseId: "gon-stock03-pr247-recheck",
        project: "krdn/gon-stock03",
        advisoryOnly: true,
        prNumber: 247,
        headSha: "9999999e0e203dac7fa0285cb61300ee7decfacb",
        patchId: "patch_pr247_v1",
      },
      { ledgerPath: tmpDir, jevBin: "/nonexistent/jev" }
    );
    assert.equal(hitByPatchId.ok, true);
    assert.equal(hitByPatchId.gate.route, "CACHED_ADVISORY_LOCKED");
    assert.equal(hitByPatchId.gate.tier, "TIER_2");
    assert.equal(hitByPatchId.gate.requiresUserApproval, true);
    assert.equal(hitByPatchId.gate.runBlindPanel, false);
    assert.equal(hitByPatchId.cachedAdvisory.recommendedChoice, "opt1");

    // 2) 단독 PR #247 결과로 스택 PR(#247 + #248)을 적중시키면 절대 안 됨(부분 적중 차단)
    const stackMiss = runDecisionGate(
      {
        caseId: "gon-stock03-pr247-248-stack",
        project: "krdn/gon-stock03",
        advisoryOnly: true,
        prs: [
          { prNumber: 247, headSha: "c271514e0e203dac7fa0285cb61300ee7decfacb" },
          { prNumber: 248, headSha: "3151f04440cc8e6505616a8f85dcf1a11ce5f929" },
        ],
      },
      { ledgerPath: tmpDir, jevBin: "/nonexistent/jev" }
    );
    assert.equal(stackMiss.ok, true);
    assert.equal(stackMiss.gate.route, "RUN_ADVISORY_PANEL_LOCKED");
    assert.equal(stackMiss.gate.runBlindPanel, true);

    // 2.5) project 불일치(한쪽 project 누락 포함) 시 타 저장소 캐시 오적중을 차단해야 함
    const projectMiss = runDecisionGate(
      {
        caseId: "other-repo-pr247",
        advisoryOnly: true,
        prNumber: 247,
        headSha: "c271514e0e203dac7fa0285cb61300ee7decfacb",
        patchId: "patch_pr247_v1",
      },
      { ledgerPath: tmpDir, jevBin: "/nonexistent/jev" }
    );
    assert.equal(projectMiss.gate.route, "RUN_ADVISORY_PANEL_LOCKED");
    assert.equal(projectMiss.gate.runBlindPanel, true);

    // 3) Fail-Closed 검증: 동일 PR·patchId에 최신 DISAGREE_2 행이 추가되면 과거 UNANIMOUS_2를 반환하지 않고 캐시 미스 처리해야 함
    await appendDecisionLog(
      tmpDir,
      {
        caseId: "gon-stock03-pr247-disagree-latest",
        project: "krdn/gon-stock03",
        advisoryOnly: true,
        prNumber: 247,
        headSha: "c271514e0e203dac7fa0285cb61300ee7decfacb",
        patchId: "patch_pr247_v1",
        stage3: {
          verdict: "LOCK_OWNER_APPROVAL_ONLY",
          consensus: "DISAGREE_2",
          recommendedChoice: null,
        },
      },
      new Date("2026-11-28T02:00:00Z")
    );

    const blockedAfterDisagree = runDecisionGate(
      {
        caseId: "gon-stock03-pr247-recheck-after-disagree",
        project: "krdn/gon-stock03",
        advisoryOnly: true,
        prNumber: 247,
        headSha: "c271514e0e203dac7fa0285cb61300ee7decfacb",
        patchId: "patch_pr247_v1",
      },
      { ledgerPath: tmpDir, jevBin: "/nonexistent/jev" }
    );
    assert.equal(blockedAfterDisagree.gate.route, "RUN_ADVISORY_PANEL_LOCKED");
    assert.equal(blockedAfterDisagree.gate.runBlindPanel, true);

    // 4) Fail-Closed 검증: 최신 행이 degradedPanel=true여도 과거 UNANIMOUS_2로 건너뛰지 않고 캐시 미스 처리해야 함
    await appendDecisionLog(
      tmpDir,
      {
        caseId: "gon-stock03-pr247-degraded-latest",
        project: "krdn/gon-stock03",
        advisoryOnly: true,
        degradedPanel: true,
        prNumber: 247,
        headSha: "c271514e0e203dac7fa0285cb61300ee7decfacb",
        patchId: "patch_pr247_v1",
        stage3: {
          verdict: "LOCK_OWNER_APPROVAL_ONLY",
          consensus: "UNANIMOUS_2",
          recommendedChoice: "opt1",
        },
      },
      new Date("2026-11-28T03:00:00Z")
    );

    const blockedAfterDegraded = runDecisionGate(
      {
        caseId: "gon-stock03-pr247-recheck-after-degraded",
        project: "krdn/gon-stock03",
        advisoryOnly: true,
        prNumber: 247,
        headSha: "c271514e0e203dac7fa0285cb61300ee7decfacb",
        patchId: "patch_pr247_v1",
      },
      { ledgerPath: tmpDir, jevBin: "/nonexistent/jev" }
    );
    assert.equal(blockedAfterDegraded.gate.route, "RUN_ADVISORY_PANEL_LOCKED");
    assert.equal(blockedAfterDegraded.gate.runBlindPanel, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("16. evaluatePanel은 서로 다른 사건(case_id 불일치)의 패널 결과가 섞이면 즉시 예외로 차단한다", () => {
  assert.throws(
    () =>
      evaluatePanel({
        caseId: "case_X",
        gateTier: "TIER_1",
        panelA: makePanel("carbon-4", { case_id: "case_X" }),
        panelB: makePanel("opus-5.5", { case_id: "case_Y" }),
        mode: "delegated",
        delegatedAllowed: true,
      }),
    /사건 결속 위반/
  );
  assert.throws(
    () =>
      evaluatePanel({
        caseId: "case_EXPECTED",
        gateTier: "TIER_1",
        panelA: makePanel("carbon-4", { case_id: "case_OTHER" }),
        panelB: makePanel("opus-5.5", { case_id: "case_OTHER" }),
        mode: "delegated",
        delegatedAllowed: true,
      }),
    /사건 결속 위반/
  );
});

test("17. Track A 조건부 단락(FAST_TRACK_OWNER_APPROVAL_LOCKED): 엄격한 Fail-Closed · 지문/heteroAudit 일치 · 금융/보안 도메인 패널 유지 검증", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "arbiter-fast-track-"));
  const baseValidFastTrack = {
    caseId: "item547-pr17-solo",
    project: "krdn/gon-orca-bots",
    advisoryOnly: true,
    prNumber: 17,
    headSha: "1111111222222233333333444444445555555566",
    riskClass: "backend_general",
    independentHeteroAuditPassed: true,
    sameFamilyFallback: false,
    destructiveMigration: false,
    multiPrStackConflict: false,
    auditDisagreement: false,
    heteroAudit: {
      reviewerFamily: "anthropic",
      verdict: "PASS",
      blocker: 0,
      major: 0,
      auditedHeadSha: "1111111222222233333333444444445555555566",
      citationVerified: true,
    },
  };
  try {
    // 1) 정상 단락: 비금융·비보안 단일 PR(auditedHeadSha) 및 2개 스택 PR(auditedPrs)
    const soloFastTrack = runDecisionGate(baseValidFastTrack, { jevBin: "/nonexistent/jev" });
    assert.equal(soloFastTrack.ok, true);
    assert.equal(soloFastTrack.model, "deterministic-advisory-fast-track");
    assert.equal(soloFastTrack.gate.route, "FAST_TRACK_OWNER_APPROVAL_LOCKED");
    assert.equal(soloFastTrack.gate.tier, "TIER_2");
    assert.equal(soloFastTrack.gate.gateTier, "TIER_2");
    assert.equal(soloFastTrack.gate.requiresUserApproval, true);
    assert.equal(soloFastTrack.gate.autoApproved, false);
    assert.equal(soloFastTrack.gate.runBlindPanel, false);
    assert.equal(soloFastTrack.gate.panels, null);
    assert.equal(soloFastTrack.fastTrack?.panelSkipped, true);
    assert.equal(soloFastTrack.fastTrack?.prCount, 1);
    assert.equal(soloFastTrack.fastTrack?.riskClass, "backend_general");
    assert.match(soloFastTrack.gate.reason, /패널 중복 가동 생략/);

    const twoPrFastTrack = runDecisionGate(
      {
        caseId: "item547-pr17-18-stack",
        project: "krdn/gon-orca-bots",
        advisoryOnly: true,
        riskClass: "ui_ux_frontend",
        prs: [
          { prNumber: 17, headSha: "aaaaaaa1111111" },
          { prNumber: 18, patchId: "patch_pr18_v2" },
        ],
        independentHeteroAuditPassed: true,
        sameFamilyFallback: false,
        destructiveMigration: false,
        multiPrStackConflict: false,
        auditDisagreement: false,
        heteroAudit: {
          reviewerFamily: "anthropic",
          verdict: "PASS",
          blocker: 0,
          major: 0,
          citationVerified: true,
          auditedPrs: [
            { prNumber: 17, headSha: "aaaaaaa1111111" },
            { prNumber: 18, patchId: "patch_pr18_v2" },
          ],
        },
      },
      { jevBin: "/nonexistent/jev" }
    );
    assert.equal(twoPrFastTrack.gate.route, "FAST_TRACK_OWNER_APPROVAL_LOCKED");
    assert.equal(twoPrFastTrack.gate.gateTier, "TIER_2");
    assert.equal(twoPrFastTrack.gate.requiresUserApproval, true);
    assert.equal(twoPrFastTrack.fastTrack?.prCount, 2);

    // 2) 하위 호환 & Fail-Closed 거부 가드 전수 검증 (생략, true, 도메인, 지문 불일치, 레거시 힌트 단독, 3건 이상)
    const rejectCases = [
      { label: "independentHeteroAuditPassed 생략", state: { ...baseValidFastTrack, independentHeteroAuditPassed: undefined } },
      { label: "sameFamilyFallback 생략(Fail-Closed)", state: { ...baseValidFastTrack, sameFamilyFallback: undefined } },
      { label: "destructiveMigration 생략(Fail-Closed)", state: { ...baseValidFastTrack, destructiveMigration: undefined } },
      { label: "multiPrStackConflict 생략(Fail-Closed)", state: { ...baseValidFastTrack, multiPrStackConflict: undefined } },
      { label: "auditDisagreement 생략(Fail-Closed)", state: { ...baseValidFastTrack, auditDisagreement: undefined } },
      { label: "sameFamilyFallback=true", state: { ...baseValidFastTrack, sameFamilyFallback: true } },
      { label: "destructiveMigration=true", state: { ...baseValidFastTrack, destructiveMigration: true } },
      { label: "multiPrStackConflict=true", state: { ...baseValidFastTrack, multiPrStackConflict: true } },
      { label: "auditDisagreement=true", state: { ...baseValidFastTrack, auditDisagreement: true } },
      { label: "riskClass 누락(Fail-Closed)", state: { ...baseValidFastTrack, riskClass: undefined } },
      { label: "금융 도메인 kis_order_ledger", state: { ...baseValidFastTrack, riskClass: "kis_order_ledger" } },
      { label: "보안 도메인 security_infra_db", state: { ...baseValidFastTrack, riskClass: "security_infra_db" } },
      { label: "heteroAudit 누락", state: { ...baseValidFastTrack, heteroAudit: undefined } },
      {
        label: "heteroAudit reviewerFamily 불일치(google)",
        state: { ...baseValidFastTrack, heteroAudit: { ...baseValidFastTrack.heteroAudit, reviewerFamily: "google" } },
      },
      {
        label: "heteroAudit major > 0",
        state: { ...baseValidFastTrack, heteroAudit: { ...baseValidFastTrack.heteroAudit, major: 1 } },
      },
      {
        label: "heteroAudit 지문(headSha) 불일치",
        state: { ...baseValidFastTrack, heteroAudit: { ...baseValidFastTrack.heteroAudit, auditedHeadSha: "99999998888888" } },
      },
      {
        label: "PR 지문 7자 미만",
        state: {
          ...baseValidFastTrack,
          headSha: "123456",
          heteroAudit: { ...baseValidFastTrack.heteroAudit, auditedHeadSha: "123456" },
        },
      },
      {
        label: "hasLegacyPrTextHint 단독 패킷(entries 0건)",
        state: {
          case_id: "pr228_merge",
          project: "krdn/gon-orca-bots",
          advisoryOnly: true,
          riskClass: "backend_general",
          independentHeteroAuditPassed: true,
          sameFamilyFallback: false,
          destructiveMigration: false,
          multiPrStackConflict: false,
          auditDisagreement: false,
          heteroAudit: { reviewerFamily: "anthropic", verdict: "PASS", blocker: 0, major: 0, auditedHeadSha: "11111112222222" },
        },
      },
      {
        label: "정규화 prs 3건 이상",
        state: {
          ...baseValidFastTrack,
          prNumber: undefined,
          headSha: undefined,
          prs: [
            { prNumber: 17, headSha: "aaaaaaa1111111" },
            { prNumber: 18, headSha: "bbbbbbb2222222" },
            { prNumber: 19, headSha: "ccccccc3333333" },
          ],
          heteroAudit: {
            reviewerFamily: "anthropic",
            verdict: "PASS",
            blocker: 0,
            major: 0,
            auditedPrs: [
              { prNumber: 17, headSha: "aaaaaaa1111111" },
              { prNumber: 18, headSha: "bbbbbbb2222222" },
              { prNumber: 19, headSha: "ccccccc3333333" },
            ],
          },
        },
      },
    ];
    for (const tc of rejectCases) {
      const blocked = runDecisionGate(tc.state, { jevBin: "/nonexistent/jev" });
      assert.equal(
        blocked.gate.route,
        "RUN_ADVISORY_PANEL_LOCKED",
        `${tc.label} 조건에서는 반드시 RUN_ADVISORY_PANEL_LOCKED로 단락을 거부해야 함`
      );
      assert.equal(blocked.gate.tier, "TIER_2");
      assert.equal(blocked.gate.runBlindPanel, true);
    }

    // 3) 유효 원장 캐시가 있으면 금융 도메인·단락 거부 조건이어도 기존 CACHED_ADVISORY_LOCKED 재사용
    await appendDecisionLog(
      tmpDir,
      {
        caseId: "item547-cached-pr20",
        project: "krdn/gon-orca-bots",
        advisoryOnly: true,
        prNumber: 20,
        headSha: "ddddddd4444444",
        stage3: {
          verdict: "LOCK_OWNER_APPROVAL_ONLY",
          consensus: "UNANIMOUS_2",
          recommendedChoice: "opt1",
          mustHaveConditions: ["조건 유지"],
          counterarguments: [],
          evidenceGaps: [],
        },
      },
      new Date("2026-12-10T01:00:00Z")
    );
    const cacheOverReject = runDecisionGate(
      {
        ...baseValidFastTrack,
        caseId: "item547-cached-pr20-recheck",
        prNumber: 20,
        headSha: "ddddddd4444444",
        riskClass: "kis_order_ledger",
      },
      { ledgerPath: tmpDir, jevBin: "/nonexistent/jev" }
    );
    assert.equal(cacheOverReject.gate.route, "CACHED_ADVISORY_LOCKED");

    // 4) decideGate 직접 호출 시에도 Fail-Closed 단락 허용/거부가 동일하게 동작한다
    const directFast = decideGate(makeGateAnswers({ touches_hard_gate: { noul: 0.95 } }), {
      advisoryOnly: true,
      prNumber: 17,
      headSha: "11111112222222",
      riskClass: "backend_general",
      independentHeteroAuditPassed: true,
      sameFamilyFallback: false,
      destructiveMigration: false,
      multiPrStackConflict: false,
      auditDisagreement: false,
      heteroAudit: {
        reviewerFamily: "anthropic",
        verdict: "PASS",
        blocker: 0,
        major: 0,
        auditedHeadSha: "11111112222222",
        citationVerified: true,
      },
    });
    assert.equal(directFast.route, "FAST_TRACK_OWNER_APPROVAL_LOCKED");
    assert.equal(directFast.gateTier, "TIER_2");
    assert.equal(directFast.requiresUserApproval, true);
    assert.equal(directFast.runBlindPanel, false);

    const directReject = decideGate(makeGateAnswers({ touches_hard_gate: { noul: 0.95 } }), {
      advisoryOnly: true,
      prNumber: 17,
      headSha: "11111112222222",
      riskClass: "security_infra_db",
      independentHeteroAuditPassed: true,
      sameFamilyFallback: false,
      destructiveMigration: false,
      multiPrStackConflict: false,
      auditDisagreement: false,
      heteroAudit: {
        reviewerFamily: "anthropic",
        verdict: "PASS",
        blocker: 0,
        major: 0,
        auditedHeadSha: "11111112222222",
        citationVerified: true,
      },
    });
    assert.equal(directReject.route, "RUN_ADVISORY_PANEL_LOCKED");
    assert.equal(directReject.runBlindPanel, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("20. [Phase 1 SSOT 계약 정렬] PANEL_PROFILES는 Sonnet 5.5를 퇴출하고 Panelist A(Carbon/Neon XHigh) · Panelist B(1순위 Codex Astra high → 2순위 무료 3P Opus useG1Credits:false → 3순위 반전 Gemini 4) 3단계 사다리를 보존한다", () => {
  // 1) 퇴출된 claude-sonnet-5-5 완전 제거
  const serialized = JSON.stringify(PANEL_PROFILES);
  assert.doesNotMatch(
    serialized,
    /claude-sonnet-5-5/,
    "PANEL_PROFILES에 퇴출된 claude-sonnet-5-5가 포함되면 안 됨"
  );

  // 2) Panelist B: 1순위 Codex Plus/Pro gpt-6.3-astra(high) → 2순위 무료 3P Opus(useG1Credits:false, >=25%) → 3순위 반전 Gemini
  assert.equal(PANEL_PROFILES.panelistB.agent, "codex");
  assert.equal(PANEL_PROFILES.panelistB.model, "gpt-6.3-astra");
  assert.equal(PANEL_PROFILES.panelistB.effort, "high");
  assert.deepEqual(PANEL_PROFILES.panelistB.allowedPlanTypes, ["plus", "pro"]);
  assert.equal(PANEL_PROFILES.panelistB.minCodexWeeklyFraction, 0.2);
  assert.equal(PANEL_PROFILES.panelistB.minCodex5hFraction, 0.2);
  assert.equal(PANEL_PROFILES.panelistB.nonProMaxEffort, "high");
  assert.equal(PANEL_PROFILES.panelistB.allow3pOpus, true);
  assert.equal(PANEL_PROFILES.panelistB.allow3pSonnet, false);
  assert.equal(PANEL_PROFILES.panelistB.useG1Credits, false);
  assert.equal(PANEL_PROFILES.panelistB.blockOnSubscriptionError, true);
  assert.equal(PANEL_PROFILES.panelistB.secondaryFallback.agent, "antigravity");
  assert.equal(PANEL_PROFILES.panelistB.secondaryFallback.model, "claude-opus-5-5-high");
  assert.equal(PANEL_PROFILES.panelistB.secondaryFallback.effort, "high");
  assert.equal(PANEL_PROFILES.panelistB.secondaryFallback.min3pWeeklyOpusFraction, 0.25);
  assert.equal(PANEL_PROFILES.panelistB.secondaryFallback.min3p5hFraction, 0.2);
  assert.equal(PANEL_PROFILES.panelistB.secondaryFallback.useG1Credits, false);
  assert.ok(PANEL_PROFILES.panelistB.secondaryFallback.cliArgs.includes('{"useG1Credits":false}'));
  assert.equal(PANEL_PROFILES.panelistB.tertiaryFallback.agent, "antigravity");
  assert.equal(PANEL_PROFILES.panelistB.tertiaryFallback.model, "gemini-4-neon-xhigh");
  assert.equal(PANEL_PROFILES.panelistB.tertiaryFallback.standardModel, "gemini-4-carbon-high");
  assert.equal(PANEL_PROFILES.panelistB.tertiaryFallback.sameFamilyFallback, true);
  assert.equal(PANEL_PROFILES.panelistB.tertiaryFallback.requiresTrackAOnFallback, true);
  assert.equal(PANEL_PROFILES.panelistB.tertiaryFallback.requiresOwnerConfirmationOnFallback, true);
  assert.equal(PANEL_PROFILES.panelistB.tertiaryFallback.cliArgs.includes("--effort"), false);

  // 3) Panelist A 계약: 고위험 Carbon High, 표준 Green Neon XHigh(worker-start --effort 생략, bot set --model gemini-4-neon --effort xhigh)
  assert.equal(PANEL_PROFILES.panelistA.agent, "antigravity");
  assert.equal(PANEL_PROFILES.panelistA.model, "gemini-4-carbon-high");
  assert.equal(PANEL_PROFILES.panelistA.effort, "high");
  assert.equal(PANEL_PROFILES.panelistA.standardModel, "gemini-4-neon-xhigh");
  assert.deepEqual(PANEL_PROFILES.panelistA.cliArgs, ["--model", "gemini-4-carbon-high", "--effort", "high"]);
  assert.deepEqual(PANEL_PROFILES.panelistA.standardCliArgs, ["--model", "gemini-4-neon-xhigh"]);
  assert.deepEqual(PANEL_PROFILES.panelistA.standardBotSetCliArgs, ["--model", "gemini-4-neon", "--effort", "xhigh"]);
  assert.deepEqual(
    buildPanelModelCliArgs({ agent: "antigravity", model: "gemini-4-hydrogen-xhigh", effort: "xhigh" }),
    ["--model", "gemini-4-hydrogen-xhigh"]
  );
  assert.deepEqual(
    buildPanelModelCliArgs({ agent: "antigravity", model: "gemini-4-neon", effort: "xhigh" }),
    ["--model", "gemini-4-neon-xhigh"]
  );
});

test("21. [Jev 질문 정합성·보정 계약] QUESTIONS는 퇴출된 Sonnet 5.5 문구를 배제하고 현행 패널(Codex Astra / 무료 3P Opus) 및 6종 원자적 경계 기준을 보존한다", () => {
  const keys = Object.keys(QUESTIONS);
  assert.deepEqual(keys, [
    "touches_hard_gate",
    "is_easily_reversible",
    "missing_blocking_fact",
    "is_policy_preference",
    "needs_multi_model_panel",
    "decision_category",
  ]);
  const serialized = JSON.stringify(QUESTIONS);
  assert.equal(/sonnet\s*5\.5/i.test(serialized), false, "QUESTIONS에 퇴출된 Sonnet 5.5 문구가 남아 있으면 안 됨");
  assert.match(QUESTIONS.needs_multi_model_panel.instructions, /Gemini 4 Neon\/Carbon/);
  assert.match(QUESTIONS.needs_multi_model_panel.instructions, /GPT-6\.3-Astra/);
  assert.match(QUESTIONS.needs_multi_model_panel.instructions, /Claude Opus 5\.5/);
  assert.match(QUESTIONS.touches_hard_gate.criteria.true, /대기·보류여도 실행 선택지가 있으면 true/);
  assert.match(QUESTIONS.missing_blocking_fact.criteria.false, /요약 문서는 사실 누락이 아님/);
  assert.match(QUESTIONS.is_policy_preference.criteria.false, /오타 수정/);
});

test("22. [Phase 1 Track A 정합화] heteroAudit.reviewerFamily는 openai·anthropic 모두 허용하되 근거 인용 미충족은 Fail-Closed 거부하며 ai-dev-atlas 별칭을 정규화한다", () => {
  const basePacket = {
    caseId: "phase1-track-a-openai",
    project: "ai-dev-atlas",
    advisoryOnly: true,
    prNumber: 42,
    headSha: "abcdef1234567890abcdef1234567890abcdef12",
    riskClass: "backend_general",
    independentHeteroAuditPassed: true,
    sameFamilyFallback: false,
    destructiveMigration: false,
    multiPrStackConflict: false,
    auditDisagreement: false,
  };

  // 1) openai 가문 + 근거 인용 충족 -> FAST_TRACK_OWNER_APPROVAL_LOCKED 허용
  const openaiPass = runDecisionGate(
    {
      ...basePacket,
      heteroAudit: {
        reviewerFamily: "openai",
        verdict: "PASS",
        blocker: 0,
        major: 0,
        auditedHeadSha: basePacket.headSha,
        citationVerified: true,
        evidenceCitation: { verified: true, missingFields: [] },
      },
    },
    { jevBin: "/nonexistent/jev" }
  );
  assert.equal(openaiPass.gate.route, "FAST_TRACK_OWNER_APPROVAL_LOCKED");
  assert.equal(openaiPass.gate.tier, "TIER_2");
  assert.equal(openaiPass.gate.requiresUserApproval, true);
  assert.equal(openaiPass.gate.runBlindPanel, false);

  // 2) anthropic 가문 + 근거 인용 충족 -> FAST_TRACK_OWNER_APPROVAL_LOCKED 허용
  const anthropicPass = runDecisionGate(
    {
      ...basePacket,
      heteroAudit: {
        reviewerFamily: "anthropic",
        verdict: "PASS",
        blocker: 0,
        major: 0,
        auditedHeadSha: basePacket.headSha,
        citationVerified: true,
      },
    },
    { jevBin: "/nonexistent/jev" }
  );
  assert.equal(anthropicPass.gate.route, "FAST_TRACK_OWNER_APPROVAL_LOCKED");

  // 3) 근거 인용 미충족(citationVerified: false / unverifiedFindingsCount > 0 / evidenceCitation.verified: false) -> Fail-Closed 거부
  const badCitationCases = [
    { reviewerFamily: "openai", verdict: "PASS", blocker: 0, major: 0, auditedHeadSha: basePacket.headSha, citationVerified: false },
    { reviewerFamily: "anthropic", verdict: "PASS", blocker: 0, major: 0, auditedHeadSha: basePacket.headSha, evidenceCitationVerified: false },
    { reviewerFamily: "openai", verdict: "PASS", blocker: 0, major: 0, auditedHeadSha: basePacket.headSha, unverifiedFindingsCount: 1 },
    { reviewerFamily: "openai", verdict: "PASS", blocker: 0, major: 0, auditedHeadSha: basePacket.headSha, evidenceCitation: { verified: false, missingFields: ["headRefOid"] } },
    { reviewerFamily: "openai", verdict: "PASS", blocker: 0, major: 0, auditedHeadSha: basePacket.headSha, citationsRequired: true },
  ];
  for (const heteroAudit of badCitationCases) {
    const blocked = runDecisionGate({ ...basePacket, heteroAudit }, { jevBin: "/nonexistent/jev" });
    assert.equal(blocked.gate.route, "RUN_ADVISORY_PANEL_LOCKED");
    assert.equal(blocked.gate.runBlindPanel, true);
  }
});

test("23. [1R Major 1 회귀] citationsRequired 생략·false 및 인용 증명 생략·모순 값 시 openai·anthropic 모두 Track A 단락을 Fail-Closed 거부한다", () => {
  const fixedSha = "cfc4ce634c2af6be035c0cd0168454ed3423ca7a";
  const entries = [{ prNumber: 42, headSha: fixedSha, patchId: "" }];

  for (const reviewerFamily of ["openai", "anthropic"]) {
    // 1) citationsRequired 생략 + 인용 증명 생략 -> 정책(requireEvidenceCitation: true) 기준 거부
    const omitted = evaluateAdvisoryFastTrackEligibility({
      independentHeteroAuditPassed: true,
      sameFamilyFallback: false,
      destructiveMigration: false,
      multiPrStackConflict: false,
      auditDisagreement: false,
      riskClass: "backend_general",
      entries,
      heteroAudit: {
        reviewerFamily,
        verdict: "PASS",
        blocker: 0,
        major: 0,
        auditedHeadSha: fixedSha,
      },
    });
    assert.equal(omitted.eligible, false, `${reviewerFamily}: 인용 증명 생략 시 단락 차단 필수`);
    assert.equal(omitted.citationVerified, false);

    // 2) 호출자가 임의로 citationsRequired: false 전달해도 정책 우회 불가
    const forcedFalse = evaluateAdvisoryFastTrackEligibility({
      independentHeteroAuditPassed: true,
      sameFamilyFallback: false,
      destructiveMigration: false,
      multiPrStackConflict: false,
      auditDisagreement: false,
      riskClass: "backend_general",
      entries,
      heteroAudit: {
        reviewerFamily,
        verdict: "PASS",
        blocker: 0,
        major: 0,
        auditedHeadSha: fixedSha,
        citationsRequired: false,
      },
    });
    assert.equal(forcedFalse.eligible, false);
    assert.equal(forcedFalse.citationVerified, false);

    // 3) 긍정 플래그와 모순 값(downgradedCount > 0, unverifiedFindings > 0 등) 동시 전달 시 거부
    for (const contradictory of [
      { citationVerified: true, downgradedCount: 1 },
      { citationVerified: true, unverifiedFindings: 1 },
      { citationVerified: true, unverifiedFindings: ["F-1"] },
      { citationVerified: true, evidenceCitation: { verified: false, missingFields: ["headRefOid"] } },
    ]) {
      const res = evaluateAdvisoryFastTrackEligibility({
        independentHeteroAuditPassed: true,
        sameFamilyFallback: false,
        destructiveMigration: false,
        multiPrStackConflict: false,
        auditDisagreement: false,
        riskClass: "backend_general",
        entries,
        heteroAudit: {
          reviewerFamily,
          verdict: "PASS",
          blocker: 0,
          major: 0,
          auditedHeadSha: fixedSha,
          ...contradictory,
        },
      });
      assert.equal(res.eligible, false);
      assert.equal(res.citationVerified, false);
    }

    // 4) runDecisionGate 경유 시에도 패널 경로(RUN_ADVISORY_PANEL_LOCKED)로 회부
    const gateRes = runDecisionGate(
      {
        caseId: `pr42-major1-${reviewerFamily}`,
        project: "krdn/gon-orca-bots",
        advisoryOnly: true,
        prNumber: 42,
        headSha: fixedSha,
        riskClass: "backend_general",
        independentHeteroAuditPassed: true,
        sameFamilyFallback: false,
        destructiveMigration: false,
        multiPrStackConflict: false,
        auditDisagreement: false,
        heteroAudit: {
          reviewerFamily,
          verdict: "PASS",
          blocker: 0,
          major: 0,
          auditedHeadSha: fixedSha,
        },
      },
      { jevBin: "/nonexistent/jev" }
    );
    assert.equal(gateRes.gate.route, "RUN_ADVISORY_PANEL_LOCKED");
    assert.equal(gateRes.gate.runBlindPanel, true);
  }
});

test("24. [R2 신규 Minor N1 회귀] trackAPolicy.requireEvidenceCitation=false 정책 면제 시 인용 증명 생략은 citationVerified=false/citationRequired=false로 구분한다", () => {
  const fixedSha = "89a4510d9ff346580a9e677d9a685fe602772c34";
  const entries = [{ prNumber: 42, headSha: fixedSha, patchId: "" }];

  for (const reviewerFamily of ["openai", "anthropic"]) {
    // 1) 정책 면제 + 인용 증명 생략 -> eligible=true이지만 citationVerified=false, citationRequired=false, status=waived_by_policy
    const waived = evaluateAdvisoryFastTrackEligibility({
      independentHeteroAuditPassed: true,
      sameFamilyFallback: false,
      destructiveMigration: false,
      multiPrStackConflict: false,
      auditDisagreement: false,
      riskClass: "backend_general",
      entries,
      trackAPolicy: { requireEvidenceCitation: false },
      heteroAudit: {
        reviewerFamily,
        verdict: "PASS",
        blocker: 0,
        major: 0,
        auditedHeadSha: fixedSha,
      },
    });
    assert.equal(waived.eligible, true, `${reviewerFamily}: 정책 면제 시 eligible=true`);
    assert.equal(waived.citationVerified, false, `${reviewerFamily}: 증명 생략 시 citationVerified=false 필수`);
    assert.equal(waived.citationRequired, false, `${reviewerFamily}: citationRequired=false 필수`);
    assert.equal(waived.citationStatus, "waived_by_policy");

    // 2) 정책 면제 + 명시적 인용 증명 포함 -> eligible=true, citationVerified=true, citationRequired=false, status=verified
    const verified = evaluateAdvisoryFastTrackEligibility({
      independentHeteroAuditPassed: true,
      sameFamilyFallback: false,
      destructiveMigration: false,
      multiPrStackConflict: false,
      auditDisagreement: false,
      riskClass: "backend_general",
      entries,
      trackAPolicy: { requireEvidenceCitation: false },
      heteroAudit: {
        reviewerFamily,
        verdict: "PASS",
        blocker: 0,
        major: 0,
        auditedHeadSha: fixedSha,
        citationVerified: true,
      },
    });
    assert.equal(verified.eligible, true);
    assert.equal(verified.citationVerified, true);
    assert.equal(verified.citationRequired, false);
    assert.equal(verified.citationStatus, "verified");

    // 3) 정책 면제여도 모순된 값(citationVerified:false 또는 downgradedCount>0)은 Fail-Closed 거부
    const contradicted = evaluateAdvisoryFastTrackEligibility({
      independentHeteroAuditPassed: true,
      sameFamilyFallback: false,
      destructiveMigration: false,
      multiPrStackConflict: false,
      auditDisagreement: false,
      riskClass: "backend_general",
      entries,
      trackAPolicy: { requireEvidenceCitation: false },
      heteroAudit: {
        reviewerFamily,
        verdict: "PASS",
        blocker: 0,
        major: 0,
        auditedHeadSha: fixedSha,
        downgradedCount: 1,
      },
    });
    assert.equal(contradicted.eligible, false);
    assert.equal(contradicted.citationVerified, false);
    assert.equal(contradicted.citationStatus, "contradictory");
  }
});

test("25. [R3 Major R3-1 & Minor N3 회귀] 손상된 evidenceCitation.missingFields(비배열) 차단 및 적격성 거절 시 인용 상태 일치를 검증한다", () => {
  const fixedSha = "7133ba71f7c2662bb4174c3bad292584fa1ddfe7";
  const otherSha = "0000000000000000000000000000000000000000";
  const entries = [{ prNumber: 42, headSha: fixedSha, patchId: "" }];
  const baseAnswers = makeGateAnswers();

  for (const reviewerFamily of ["openai", "anthropic"]) {
    // 1) Major R3-1: evidenceCitation.missingFields가 비배열(문자열·숫자·객체·불리언·null)이면 Track A 단락 거부 -> 2인 패널 유지
    for (const badMissingFields of ["headRefOid", 1, {}, true, null]) {
      const heteroAudit = {
        reviewerFamily,
        verdict: "PASS",
        blocker: 0,
        major: 0,
        auditedHeadSha: fixedSha,
        evidenceCitation: { verified: true, missingFields: badMissingFields },
      };
      const elig = evaluateAdvisoryFastTrackEligibility({
        independentHeteroAuditPassed: true,
        sameFamilyFallback: false,
        destructiveMigration: false,
        multiPrStackConflict: false,
        auditDisagreement: false,
        riskClass: "backend_general",
        entries,
        heteroAudit,
      });
      assert.equal(elig.eligible, false, `${reviewerFamily} missingFields=${JSON.stringify(badMissingFields)} 차단 필수`);
      assert.equal(elig.citationVerified, false);
      assert.equal(elig.citationStatus, "contradictory");

      const gate = decideGate(baseAnswers, {
        advisoryOnly: true,
        independentHeteroAuditPassed: true,
        sameFamilyFallback: false,
        destructiveMigration: false,
        multiPrStackConflict: false,
        auditDisagreement: false,
        riskClass: "backend_general",
        entries,
        heteroAudit,
      });
      assert.equal(gate.route, "RUN_ADVISORY_PANEL_LOCKED");
      assert.equal(gate.runBlindPanel, true);
    }

    // 2) Minor N3: 실제 인용 증명이 성공했으나 적격성(verdict/major/auditedHeadSha) 거절 시 citationVerified=true & citationStatus="verified" 일치
    const rejectionCases = [
      { verdict: "REQUEST_CHANGES", blocker: 0, major: 1, auditedHeadSha: fixedSha, citationVerified: true },
      { verdict: "PASS", blocker: 0, major: 1, auditedHeadSha: fixedSha, citationVerified: true },
      { verdict: "PASS", blocker: 0, major: 0, auditedHeadSha: otherSha, citationVerified: true },
    ];
    for (const badAudit of rejectionCases) {
      const res = evaluateAdvisoryFastTrackEligibility({
        independentHeteroAuditPassed: true,
        sameFamilyFallback: false,
        destructiveMigration: false,
        multiPrStackConflict: false,
        auditDisagreement: false,
        riskClass: "backend_general",
        entries,
        heteroAudit: { reviewerFamily, ...badAudit },
      });
      assert.equal(res.eligible, false);
      assert.equal(res.citationVerified, true);
      assert.equal(res.citationStatus, "verified");
    }
  }
});

test("26. [Wave 1A] 경로 기반 Fail-Closed riskClass 강제 승격, 비금융 gon-stock03 단락 + --append-log 멱등 기록(duplicatePrShaCount===0), sameFamilyFallback 2인 패널 불변 및 arbiter-eval 메타 보존을 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "decision-gate-wave1a-"));
  const fixedSha = "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b";
  const baseAudit = {
    reviewerFamily: "openai",
    verdict: "PASS",
    blocker: 0,
    major: 0,
    auditedHeadSha: fixedSha,
    citationVerified: true,
    evidenceCitation: { verified: true, missingFields: [] },
  };
  try {
    // ① gon-stock03 패킷에 server/kis/order.ts 포함 + 호출자 riskClass: "standard" -> 강제 kis_order_ledger 승격 및 FAST_TRACK 차단
    const kisOverridden = runDecisionGate(
      {
        caseId: "stock03-pr501-kis-override",
        project: "krdn/gon-stock03",
        advisoryOnly: true,
        prNumber: 501,
        headSha: fixedSha,
        riskClass: "standard",
        files: ["docs/STATE.md", "server/kis/order.ts"],
        independentHeteroAuditPassed: true,
        sameFamilyFallback: false,
        destructiveMigration: false,
        multiPrStackConflict: false,
        auditDisagreement: false,
        heteroAudit: baseAudit,
      },
      { jevBin: "/nonexistent/jev", appendLogDir: tmpDir }
    );
    assert.equal(kisOverridden.ok, true);
    assert.equal(kisOverridden.derivedRiskClass, "kis_order_ledger");
    assert.equal(kisOverridden.riskClassOverridden, true);
    assert.equal(kisOverridden.gate.derivedRiskClass, "kis_order_ledger");
    assert.equal(kisOverridden.gate.riskClassOverridden, true);
    assert.equal(kisOverridden.gate.route, "RUN_ADVISORY_PANEL_LOCKED");
    assert.equal(kisOverridden.gate.runBlindPanel, true);
    assert.equal(kisOverridden.appendResult?.written, false);
    assert.equal(kisOverridden.appendResult?.reason, "not_fast_track");

    // 표준 웹·Docker 프로젝트에서 Dockerfile 포함 + caller riskClass: "standard" -> security_infra_db 강제 승격
    const dockerOverride = deriveRiskClassFromFiles(["README.md", "deploy/Dockerfile.prod"], {
      project: "krdn/ai-dev-atlas",
      callerRiskClass: "standard",
    });
    assert.equal(dockerOverride.derivedRiskClass, "security_infra_db");
    assert.equal(dockerOverride.effectiveRiskClass, "security_infra_db");
    assert.equal(dockerOverride.riskClassOverridden, true);

    // ② gon-stock03 순수 docs/STATE.md(비금융·비보안) + 이종 가문 PASS + sameFamilyFallback: false -> FAST_TRACK_OWNER_APPROVAL_LOCKED + --append-log 1회 기록
    const docsPacket = {
      caseId: "stock03-pr502-docs-only",
      project: "krdn/gon-stock03",
      advisoryOnly: true,
      prNumber: 502,
      headSha: fixedSha,
      files: ["docs/STATE.md", "src/pages/ontology/Overview.tsx", "tests/browser/ontology.spec.ts"],
      independentHeteroAuditPassed: true,
      sameFamilyFallback: false,
      destructiveMigration: false,
      multiPrStackConflict: false,
      auditDisagreement: false,
      heteroAudit: baseAudit,
    };
    const cliScript = path.join(REPO_ROOT, "src/decision-gate.mjs");
    const firstCli = spawnSync(
      process.execPath,
      [cliScript, "--append-log", tmpDir, "--compact", "--state", JSON.stringify(docsPacket)],
      { encoding: "utf8" }
    );
    assert.equal(firstCli.status, 0, firstCli.stderr);
    const firstRes = JSON.parse(firstCli.stdout.trim());
    assert.equal(firstRes.ok, true);
    assert.equal(firstRes.gate.route, "FAST_TRACK_OWNER_APPROVAL_LOCKED");
    assert.equal(firstRes.gate.tier, "TIER_2");
    assert.equal(firstRes.gate.runBlindPanel, false);
    assert.equal(firstRes.derivedRiskClass, "ui_ux_frontend");
    assert.equal(firstRes.riskClassOverridden, false);
    assert.equal(firstRes.appendResult?.written, true);
    assert.equal(firstRes.appendResult?.reason, "fast_track_recorded");
    assert.ok(firstRes.appendResult?.filePath?.endsWith(".jsonl"));

    // ③ 동일 패킷 재실행 -> CACHED_ADVISORY_LOCKED + 중복 행 미기록(duplicatePrShaCount === 0)
    const secondCli = spawnSync(
      process.execPath,
      [cliScript, "--ledger", tmpDir, "--append-log", tmpDir, "--compact", "--state", JSON.stringify(docsPacket)],
      { encoding: "utf8" }
    );
    assert.equal(secondCli.status, 0, secondCli.stderr);
    const secondRes = JSON.parse(secondCli.stdout.trim());
    assert.equal(secondRes.ok, true);
    assert.equal(secondRes.gate.route, "CACHED_ADVISORY_LOCKED");
    assert.equal(secondRes.gate.runBlindPanel, false);
    assert.equal(secondRes.cachedAdvisory?.cachedFromRoute, "FAST_TRACK_OWNER_APPROVAL_LOCKED");
    assert.equal(secondRes.appendResult?.written, false);
    assert.equal(secondRes.appendResult?.reason, "cached_advisory_hit");

    const ledgerAudit = auditDecisionLedgers(tmpDir);
    assert.equal(ledgerAudit.totalRecords, 1);
    assert.equal(ledgerAudit.duplicatePrShaCount, 0);

    // ④ sameFamilyFallback: true 시 순수 문서 경로라도 2인 패널 강제 계약 100% 유지
    const sameFamBlocked = runDecisionGate(
      {
        ...docsPacket,
        caseId: "stock03-pr503-same-family",
        prNumber: 503,
        sameFamilyFallback: true,
      },
      { jevBin: "/nonexistent/jev", ledgerPath: tmpDir, appendLogDir: tmpDir }
    );
    assert.equal(sameFamBlocked.gate.route, "RUN_ADVISORY_PANEL_LOCKED");
    assert.equal(sameFamBlocked.gate.runBlindPanel, true);
    assert.equal(sameFamBlocked.appendResult?.written, false);

    // ⑤ arbiter-eval 원장 메타 화이트리스트에 riskClass · sameFamilyFallback · reviewerFamily 보존 검증
    const meta = extractDecisionLogMeta({
      caseId: "arbiter-meta-1",
      project: "krdn/gon-stock03",
      riskClass: "kis_order_ledger",
      sameFamilyFallback: true,
      reviewerFamily: "google",
    });
    assert.equal(meta.riskClass, "kis_order_ledger");
    assert.equal(meta.sameFamilyFallback, true);
    assert.equal(meta.reviewerFamily, "google");

    const arbiterDir = await mkdtemp(path.join(os.tmpdir(), "arbiter-meta-cli-"));
    try {
      const arbiterCli = path.join(REPO_ROOT, "src/arbiter-eval.mjs");
      const arbiterInput = {
        caseId: "arbiter-cli-meta-check",
        project: "krdn/gon-stock03",
        advisoryOnly: true,
        prNumber: 504,
        headSha: fixedSha,
        riskClass: "kis_order_ledger",
        sameFamilyFallback: false,
        reviewerFamily: "openai",
        gateTier: "TIER_2",
        panelA: makePanel("carbon-4", { case_id: "arbiter-cli-meta-check", choice: "approve_merge" }),
        panelB: makePanel("astra-6.3", { case_id: "arbiter-cli-meta-check", choice: "approve_merge" }),
      };
      const evalRes = spawnSync(
        process.execPath,
        [arbiterCli, "--append-log", arbiterDir, "--compact"],
        { input: JSON.stringify(arbiterInput), encoding: "utf8" }
      );
      assert.equal(evalRes.status, 0, evalRes.stderr);
      const kst = new Date(Date.now() + 9 * 60 * 60 * 1000);
      const ym = kst.toISOString().slice(0, 7);
      const logged = JSON.parse((await readFile(path.join(arbiterDir, `${ym}.jsonl`), "utf8")).trim());
      assert.equal(logged.riskClass, "kis_order_ledger");
      assert.equal(logged.sameFamilyFallback, false);
      assert.equal(logged.reviewerFamily, "openai");
    } finally {
      await rm(arbiterDir, { recursive: true, force: true });
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("27. [Wave 1B-1] 비금융·비보안 sameFamilyFallback 경보 직행(DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED) 10대 Fail-Closed 경계, deriveRiskClassFromFiles 합집합 보안 홀 봉쇄, 캐시 격리 및 profilesDir 전달 일관성을 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "decision-gate-wave1b1-"));
  const customProfilesDir = path.join(tmpDir, "custom-profiles");
  const ledgerDir = path.join(tmpDir, "ledger");
  const fixedSha = "f1e2d3c4b5a697887766554433221100ffeeddcc";

  const makeValidDegradedPacket = (overrides = {}) => ({
    caseId: "wave1b1-pr901-degraded",
    project: "krdn/gon-stock03",
    advisoryOnly: true,
    prNumber: 901,
    headSha: fixedSha,
    files: ["docs/STATE.md", "src/pages/ontology/Overview.tsx"],
    sameFamilyFallback: true,
    sameFamilyAuditPassed: true,
    destructiveMigration: false,
    multiPrStackConflict: false,
    auditDisagreement: false,
    sameFamilyAudit: {
      reviewerFamily: "google",
      authorModel: "antigravity|gemini-4-neon-xhigh",
      reviewerModel: "gemini-4-carbon-high",
      verdict: "PASS",
      blocker: 0,
      major: 0,
      auditedHeadSha: fixedSha,
      citationVerified: true,
      evidenceCitation: { verified: true, missingFields: [] },
    },
    ...overrides,
  });

  try {
    // 0) 보안 홀 봉쇄: project/repo 누락(!canonicalProject) 시에도 gon-stock03 + standard-web-docker 합집합 규칙 적용
    const missingProjKis = deriveRiskClassFromFiles(["docs/STATE.md", "server/kis/order.ts"], {
      callerRiskClass: "standard",
    });
    assert.equal(missingProjKis.matchedCritical, true);
    assert.equal(missingProjKis.derivedRiskClass, "kis_order_ledger");
    assert.equal(missingProjKis.effectiveRiskClass, "kis_order_ledger");
    assert.equal(missingProjKis.riskClassOverridden, true);

    const missingProjDocker = deriveRiskClassFromFiles(["README.md", "Dockerfile"], {
      callerRiskClass: "standard",
    });
    assert.equal(missingProjDocker.matchedCritical, true);
    assert.equal(missingProjDocker.derivedRiskClass, "security_infra_db");
    assert.equal(missingProjDocker.effectiveRiskClass, "security_infra_db");
    assert.equal(missingProjDocker.riskClassOverridden, true);

    // 1) 정상 경보 직행: 8대 조건 충족 -> DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED + 경보 태그·4항목 체크리스트 + 원장 기록
    const validPacket = makeValidDegradedPacket();
    const okRes = runDecisionGate(validPacket, {
      jevBin: "/nonexistent/jev",
      appendLogDir: ledgerDir,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.model, "deterministic-advisory-degraded-same-family");
    assert.equal(okRes.gate.route, "DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED");
    assert.equal(okRes.gate.tier, "TIER_2");
    assert.equal(okRes.gate.gateTier, "TIER_2");
    assert.equal(okRes.gate.requiresUserApproval, true);
    assert.equal(okRes.gate.autoApproved, false);
    assert.equal(okRes.gate.runBlindPanel, false);
    assert.equal(okRes.gate.devilAdvocateOnly, true);
    assert.equal(okRes.gate.panels, null);
    assert.equal(okRes.gate.degradedSameFamilyAudit, true);
    assert.equal(okRes.gate.warningTag, DEGRADED_SAME_FAMILY_WARNING_TAG);
    assert.ok(okRes.gate.reason.startsWith(DEGRADED_SAME_FAMILY_WARNING_TAG));
    assert.equal(okRes.gate.counterargumentChecklist.length, 4);
    assert.deepEqual(
      okRes.gate.counterargumentChecklist,
      [...DEGRADED_SAME_FAMILY_COUNTERARGUMENT_CHECKLIST]
    );
    assert.equal(okRes.degradedFastTrack?.degradedSameFamilyAudit, true);
    assert.equal(okRes.degradedFastTrack?.warningTag, DEGRADED_SAME_FAMILY_WARNING_TAG);
    assert.deepEqual(
      okRes.degradedFastTrack?.counterargumentChecklist,
      [...DEGRADED_SAME_FAMILY_COUNTERARGUMENT_CHECKLIST]
    );
    assert.equal(okRes.appendResult?.written, true);
    assert.equal(okRes.appendResult?.reason, "degraded_same_family_recorded");

    const ledgerContent = await readFile(okRes.appendResult.filePath, "utf8");
    const loggedRec = JSON.parse(ledgerContent.trim());
    assert.equal(loggedRec.route, "DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED");
    assert.equal(loggedRec.degradedSameFamilyAudit, true);
    assert.equal(loggedRec.warningTag, DEGRADED_SAME_FAMILY_WARNING_TAG);
    assert.equal(loggedRec.sameFamilyFallback, true);
    assert.equal(loggedRec.reviewerFamily, "google");
    assert.deepEqual(
      loggedRec.stage3.counterarguments,
      [...DEGRADED_SAME_FAMILY_COUNTERARGUMENT_CHECKLIST]
    );

    // 순수 이종 단락 함수는 오염 없이 sameFamilyFallback: true를 계속 거부해야 함
    const pureHeteroCheck = evaluateAdvisoryFastTrackEligibility({
      independentHeteroAuditPassed: true,
      sameFamilyFallback: true,
      destructiveMigration: false,
      multiPrStackConflict: false,
      auditDisagreement: false,
      riskClass: "docs_chore",
      files: ["docs/STATE.md"],
      project: "krdn/gon-stock03",
      entries: [{ prNumber: 901, headSha: fixedSha, patchId: "" }],
      heteroAudit: validPacket.sameFamilyAudit,
    });
    assert.equal(pureHeteroCheck.eligible, false);

    // independentHeteroAuditPassed: true + heteroAudit 대체 입력 및 2건 스택 PR도 정상 허용
    const twoPrStackRes = runDecisionGate(
      {
        caseId: "wave1b1-pr902-903-degraded-stack",
        project: "krdn/gon-orca-bots",
        advisoryOnly: true,
        files: ["README.md", "docs/GUIDE.md"],
        prs: [
          { prNumber: 902, headSha: "aaaaaaa1111111" },
          { prNumber: 903, patchId: "patch_pr903_ok" },
        ],
        sameFamilyFallback: true,
        independentHeteroAuditPassed: true,
        destructiveMigration: false,
        multiPrStackConflict: false,
        auditDisagreement: false,
        heteroAudit: {
          reviewerFamily: "google",
          authorModel: "gemini-4-carbon-high",
          reviewerModel: "gemini-4-neon-xhigh",
          verdict: "PASS",
          blocker: 0,
          major: 0,
          citationVerified: true,
          auditedPrs: [
            { prNumber: 902, headSha: "aaaaaaa1111111" },
            { prNumber: 903, patchId: "patch_pr903_ok" },
          ],
        },
      },
      { jevBin: "/nonexistent/jev" }
    );
    assert.equal(twoPrStackRes.gate.route, "DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED");
    assert.equal(twoPrStackRes.degradedFastTrack?.prCount, 2);

    // 2) 원장 멱등 캐시 격리:
    // 2-a) 동일 degraded 요청 재질의(sameFamilyFallback: true + 비핵심 files[]) -> CACHED_ADVISORY_LOCKED + 무손실 복원 + 중복 append 차단
    const degradedCacheHit = runDecisionGate(validPacket, {
      jevBin: "/nonexistent/jev",
      ledgerPath: ledgerDir,
      appendLogDir: ledgerDir,
    });
    assert.equal(degradedCacheHit.gate.route, "CACHED_ADVISORY_LOCKED");
    assert.equal(
      degradedCacheHit.cachedAdvisory?.cachedFromRoute,
      "DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED"
    );
    assert.equal(degradedCacheHit.cachedAdvisory?.warningTag, DEGRADED_SAME_FAMILY_WARNING_TAG);
    assert.deepEqual(
      degradedCacheHit.cachedAdvisory?.counterargumentChecklist,
      [...DEGRADED_SAME_FAMILY_COUNTERARGUMENT_CHECKLIST]
    );
    assert.equal(degradedCacheHit.gate.degradedSameFamilyAudit, true);
    assert.equal(degradedCacheHit.gate.warningTag, DEGRADED_SAME_FAMILY_WARNING_TAG);
    assert.ok(degradedCacheHit.gate.reason.startsWith(DEGRADED_SAME_FAMILY_WARNING_TAG));
    assert.deepEqual(
      degradedCacheHit.gate.counterargumentChecklist,
      [...DEGRADED_SAME_FAMILY_COUNTERARGUMENT_CHECKLIST]
    );
    assert.equal(degradedCacheHit.appendResult?.written, false);
    assert.equal(auditDecisionLedgers(ledgerDir).duplicatePrShaCount, 0);

    // 2-b) 이종 쿼터 회복 후 일반 요청(sameFamilyFallback: false / 생략) -> 절대 degraded 캐시 적중 금지(null)
    for (const recoveredFlags of [{ sameFamilyFallback: false }, { sameFamilyFallback: undefined }]) {
      const recoveredState = { ...validPacket, ...recoveredFlags };
      assert.equal(
        findCachedAdvisoryDecision(recoveredState, ledgerDir),
        null,
        `이종 회복 후(${JSON.stringify(recoveredFlags)}) degraded 캐시 적중 금지`
      );
      const gateRecovered = runDecisionGate(recoveredState, {
        jevBin: "/nonexistent/jev",
        ledgerPath: ledgerDir,
      });
      assert.notEqual(gateRecovered.gate.route, "CACHED_ADVISORY_LOCKED");
      assert.equal(gateRecovered.gate.route, "RUN_ADVISORY_PANEL_LOCKED");
    }

    // 2-c) sameFamilyFallback: true여도 files 누락·핵심 경로 포함 시 캐시 미스
    assert.equal(
      findCachedAdvisoryDecision({ ...validPacket, files: undefined }, ledgerDir),
      null
    );
    assert.equal(
      findCachedAdvisoryDecision({ ...validPacket, files: ["docs/STATE.md", "server/kis/order.ts"] }, ledgerDir),
      null
    );

    // 3) 10대 Fail-Closed 경계 전수 거부 검증 (하나라도 미충족 -> RUN_ADVISORY_PANEL_LOCKED)
    const over500Files = Array.from({ length: 501 }, (_, i) => `docs/f${i}.md`);
    const over1024Path = `docs/${"a".repeat(1025)}.md`;
    const failClosedCases = [
      { label: "files undefined", packet: makeValidDegradedPacket({ files: undefined }) },
      { label: "files null", packet: makeValidDegradedPacket({ files: null }) },
      { label: "files 빈 배열 []", packet: makeValidDegradedPacket({ files: [] }) },
      { label: "files 비배열", packet: makeValidDegradedPacket({ files: "docs/STATE.md" }) },
      { label: "files .. 트래버설(중간)", packet: makeValidDegradedPacket({ files: ["docs/../README.md"] }) },
      { label: "files .. 트래버설(상위)", packet: makeValidDegradedPacket({ files: ["../etc/passwd"] }) },
      { label: "files 500건 초과", packet: makeValidDegradedPacket({ files: over500Files }) },
      { label: "files 1024자 초과", packet: makeValidDegradedPacket({ files: [over1024Path] }) },
      { label: "project/repo 누락", packet: makeValidDegradedPacket({ project: undefined }) },
      {
        label: "KIS 금융 파일 1건 포함",
        packet: makeValidDegradedPacket({ files: ["docs/STATE.md", "server/kis/order.ts"] }),
      },
      {
        label: "보안 Dockerfile 1건 포함",
        packet: makeValidDegradedPacket({
          project: "krdn/gon-orca-bots",
          files: ["README.md", "Dockerfile"],
        }),
      },
      {
        label: "호출자 고위험 riskClass 하향 금지",
        packet: makeValidDegradedPacket({ riskClass: "kis_order_ledger" }),
      },
      {
        label: "호출자 critical_core 하향 금지",
        packet: makeValidDegradedPacket({ riskClass: "critical_core" }),
      },
      {
        label: "destructiveMigration=true",
        packet: makeValidDegradedPacket({ destructiveMigration: true }),
      },
      {
        label: "auditDisagreement=true",
        packet: makeValidDegradedPacket({ auditDisagreement: true }),
      },
      {
        label: "multiPrStackConflict=true",
        packet: makeValidDegradedPacket({ multiPrStackConflict: true }),
      },
      {
        label: "sameFamilyAuditPassed=false (independentHeteroAuditPassed=true여도 거부)",
        packet: makeValidDegradedPacket({
          sameFamilyAuditPassed: false,
          independentHeteroAuditPassed: true,
        }),
      },
      {
        label: "prs 3건 이상",
        packet: makeValidDegradedPacket({
          prNumber: undefined,
          headSha: undefined,
          prs: [
            { prNumber: 1, headSha: "1111111111" },
            { prNumber: 2, headSha: "2222222222" },
            { prNumber: 3, headSha: "3333333333" },
          ],
          sameFamilyAudit: {
            ...validPacket.sameFamilyAudit,
            auditedHeadSha: undefined,
            auditedPrs: [
              { prNumber: 1, headSha: "1111111111" },
              { prNumber: 2, headSha: "2222222222" },
              { prNumber: 3, headSha: "3333333333" },
            ],
          },
        }),
      },
      {
        label: "citationVerified=false",
        packet: makeValidDegradedPacket({
          sameFamilyAudit: { ...validPacket.sameFamilyAudit, citationVerified: false },
        }),
      },
      {
        label: "citationVerified 누락",
        packet: makeValidDegradedPacket({
          sameFamilyAudit: {
            reviewerFamily: "google",
            authorModel: "gemini-4-neon-xhigh",
            reviewerModel: "gemini-4-carbon-high",
            verdict: "PASS",
            blocker: 0,
            major: 0,
            auditedHeadSha: fixedSha,
          },
        }),
      },
      {
        label: "동일 Gemini 서브모델 셀프 리뷰(carbon===carbon)",
        packet: makeValidDegradedPacket({
          sameFamilyAudit: {
            ...validPacket.sameFamilyAudit,
            authorModel: "antigravity|gemini-4-carbon-high",
            reviewerModel: "gemini-4-carbon-medium",
          },
        }),
      },
      {
        label: "동일 Gemini 서브모델 셀프 리뷰(neon===neon)",
        packet: makeValidDegradedPacket({
          sameFamilyAudit: {
            ...validPacket.sameFamilyAudit,
            authorModel: "antigravity|gemini-4-neon-xhigh",
            reviewerModel: "gemini-4-neon-high",
          },
        }),
      },
      {
        label: "audit.sameFamilyFallback=false 모순",
        packet: makeValidDegradedPacket({
          sameFamilyAudit: { ...validPacket.sameFamilyAudit, sameFamilyFallback: false },
        }),
      },
      {
        label: "reviewerFamily !== google",
        packet: makeValidDegradedPacket({
          sameFamilyAudit: { ...validPacket.sameFamilyAudit, reviewerFamily: "openai" },
        }),
      },
      {
        label: "major > 0",
        packet: makeValidDegradedPacket({
          sameFamilyAudit: { ...validPacket.sameFamilyAudit, major: 1 },
        }),
      },
      {
        label: "지문 불일치",
        packet: makeValidDegradedPacket({
          sameFamilyAudit: { ...validPacket.sameFamilyAudit, auditedHeadSha: "0000000000000" },
        }),
      },
    ];

    for (const tc of failClosedCases) {
      const res = runDecisionGate(tc.packet, { jevBin: "/nonexistent/jev" });
      assert.equal(
        res.gate.route,
        "RUN_ADVISORY_PANEL_LOCKED",
        `[Fail-Closed 거부 필수] ${tc.label} -> 실제=${res.gate.route}`
      );
      assert.equal(res.gate.runBlindPanel, true, `${tc.label}: 2인 패널 필수`);
    }

    // waived_by_policy 불허: evaluateDegradedSameFamilyFastTrackEligibility는 trackAPolicy 면제를 절대 수용하지 않음
    const waivedAttempt = evaluateDegradedSameFamilyFastTrackEligibility({
      ...validPacket,
      entries: [{ prNumber: 901, headSha: fixedSha, patchId: "" }],
      trackAPolicy: { requireEvidenceCitation: false },
      sameFamilyAudit: {
        reviewerFamily: "google",
        authorModel: "gemini-4-neon-xhigh",
        reviewerModel: "gemini-4-carbon-high",
        verdict: "PASS",
        blocker: 0,
        major: 0,
        auditedHeadSha: fixedSha,
      },
    });
    assert.equal(waivedAttempt.eligible, false);
    assert.equal(waivedAttempt.citationVerified, false);

    // 4) PR #46 Nit #2: findCachedAdvisoryDecision 및 runDecisionGate 전반 profilesDir 전달 일관성 검증
    await mkdir(customProfilesDir, { recursive: true });
    await writeFile(
      path.join(customProfilesDir, "standard-web-docker.json"),
      JSON.stringify({
        project: "standard-web-docker",
        criticalDomainKey: "security_infra_db",
        pathRules: { critical: ["^custom-vault/"] },
      }),
      "utf8"
    );
    const customLedgerDir = path.join(tmpDir, "custom-ledger");
    const customPrPacket = {
      caseId: "nit2-profiles-dir-pr910",
      project: "krdn/gon-orca-bots",
      advisoryOnly: true,
      prNumber: 910,
      headSha: fixedSha,
      files: ["docs/README.md"],
      independentHeteroAuditPassed: true,
      sameFamilyFallback: false,
      destructiveMigration: false,
      multiPrStackConflict: false,
      auditDisagreement: false,
      heteroAudit: {
        reviewerFamily: "openai",
        verdict: "PASS",
        blocker: 0,
        major: 0,
        auditedHeadSha: fixedSha,
        citationVerified: true,
      },
    };
    const recordedCustom = runDecisionGate(customPrPacket, {
      jevBin: "/nonexistent/jev",
      appendLogDir: customLedgerDir,
      profilesDir: customProfilesDir,
    });
    assert.equal(recordedCustom.gate.route, "FAST_TRACK_OWNER_APPROVAL_LOCKED");

    const customVaultProbe = { ...customPrPacket, files: ["custom-vault/secret-config.ts"] };
    // 기본 프로파일에서는 custom-vault/가 비핵심이나, customProfilesDir 전달 시 핵심 경로로 판정되어 캐시 미스 필수
    assert.equal(
      findCachedAdvisoryDecision(customVaultProbe, customLedgerDir, {
        profilesDir: customProfilesDir,
      }),
      null
    );
    const gateWithCustomProfiles = runDecisionGate(customVaultProbe, {
      jevBin: "/nonexistent/jev",
      ledgerPath: customLedgerDir,
      profilesDir: customProfilesDir,
    });
    assert.equal(gateWithCustomProfiles.gate.route, "RUN_ADVISORY_PANEL_LOCKED");
    assert.equal(gateWithCustomProfiles.derivedRiskClass, "security_infra_db");

    // 5) arbiter-eval DECISION_LOG_META_KEYS 신규 4종 메타 보존 검증
    const meta = extractDecisionLogMeta({
      caseId: "arbiter-wave1b1-meta",
      project: "krdn/gon-stock03",
      riskClass: "ui_ux_frontend",
      derivedRiskClass: "ui_ux_frontend",
      riskClassOverridden: false,
      sameFamilyFallback: true,
      degradedSameFamilyAudit: true,
      warningTag: DEGRADED_SAME_FAMILY_WARNING_TAG,
      reviewerFamily: "google",
    });
    assert.equal(meta.degradedSameFamilyAudit, true);
    assert.equal(meta.warningTag, DEGRADED_SAME_FAMILY_WARNING_TAG);
    assert.equal(meta.derivedRiskClass, "ui_ux_frontend");
    assert.equal(meta.riskClassOverridden, false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("28. [PR #47 1R 감사 M1~M6 · Minor 1 회귀] 프로젝트 키 충돌/형식오류, 대소문자·URL인코딩 우회, 캐시 현재요청 선검증, 공백/레거시/상충 모델, waived_by_policy 대체필드, 모순·손상 원장 행 격리를 전수 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "decision-gate-pr47-r2-"));
  const ledgerDir = path.join(tmpDir, "ledger");
  const fixedSha = "f1e2d3c4b5a697887766554433221100ffeeddcc";

  const makeValid = (overrides = {}) => ({
    caseId: "pr47-r2-pr901",
    project: "krdn/gon-stock03",
    advisoryOnly: true,
    prNumber: 901,
    headSha: fixedSha,
    files: ["docs/STATE.md"],
    sameFamilyFallback: true,
    sameFamilyAuditPassed: true,
    destructiveMigration: false,
    multiPrStackConflict: false,
    auditDisagreement: false,
    sameFamilyAudit: {
      reviewerFamily: "google",
      authorModel: "antigravity|gemini-4-neon-xhigh",
      reviewerModel: "gemini-4-carbon-high",
      verdict: "PASS",
      blocker: 0,
      major: 0,
      auditedHeadSha: fixedSha,
      citationVerified: true,
      evidenceCitation: { verified: true, missingFields: [] },
    },
    ...overrides,
  });

  try {
    // M1: 유효하지 않거나 충돌하는 프로젝트 키 -> 합집합 KIS 규칙 적용 및 직행 거부(RUN_ADVISORY_PANEL_LOCKED)
    const m1Cases = [
      { label: "후행 슬래시", patch: { project: "krdn/gon-stock03/" } },
      { label: "객체 {}", patch: { project: {} } },
      { label: "URL 문자열", patch: { project: "https://github.com/krdn/gon-stock03" } },
      {
        label: "project/repo 충돌",
        patch: { project: "krdn/gon-orca-bots", repo: "krdn/gon-stock03" },
      },
    ];
    for (const tc of m1Cases) {
      assert.equal(resolveStrictCanonicalProjectKey(tc.patch).ok, false, `M1(${tc.label}) strict key 거부 필수`);
      const kisRisk = deriveRiskClassFromFiles(["server/kis.ts"], {
        ...tc.patch,
        callerRiskClass: "standard",
      });
      assert.equal(kisRisk.matchedCritical, true, `M1(${tc.label}) 합집합 KIS 탐지 필수`);
      assert.equal(kisRisk.derivedRiskClass, "kis_order_ledger", `M1(${tc.label}) kis_order_ledger 승격 필수`);

      const kisGate = runDecisionGate(
        makeValid({ ...tc.patch, files: ["server/kis.ts"] }),
        { jevBin: "/nonexistent/jev" }
      );
      assert.equal(kisGate.gate.route, "RUN_ADVISORY_PANEL_LOCKED", `M1(${tc.label}) KIS 패널 강제`);

      const docsGate = runDecisionGate(
        makeValid({ ...tc.patch, files: ["docs/STATE.md"] }),
        { jevBin: "/nonexistent/jev" }
      );
      assert.equal(docsGate.gate.route, "RUN_ADVISORY_PANEL_LOCKED", `M1(${tc.label}) 비정규 프로젝트 직행 거부`);
    }

    // 정상 직행 1건 원장 기록(M2·M3·M6·Minor 1 캐시 회귀 기준선)
    const validPacket = makeValid();
    const recorded = runDecisionGate(validPacket, {
      jevBin: "/nonexistent/jev",
      appendLogDir: ledgerDir,
    });
    assert.equal(recorded.gate.route, "DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED");
    assert.equal(recorded.appendResult?.written, true);

    // M2: 대소문자 변형 및 URL 퍼센트 인코딩 경로 -> critical 탐지, 패널 강제, 캐시 미스
    const m2Paths = ["SERVER/KIS.ts", "DOCKERFILE", "server%2Fkis.ts", "docs/%2e%2e/server/kis.ts"];
    for (const p of m2Paths) {
      const noProjRisk = deriveRiskClassFromFiles([p]);
      assert.equal(noProjRisk.matchedCritical, true, `M2(${p}) 프로젝트 생략 시에도 critical 필수`);

      const stockRisk = deriveRiskClassFromFiles([p], { project: "krdn/gon-stock03" });
      assert.equal(stockRisk.matchedCritical, true, `M2(${p}) stock 프로젝트 critical 필수`);

      const pkt = makeValid({ files: [p] });
      assert.equal(findCachedAdvisoryDecision(pkt, ledgerDir), null, `M2(${p}) 캐시 미스 필수`);
      const gateRes = runDecisionGate(pkt, { jevBin: "/nonexistent/jev", ledgerPath: ledgerDir });
      assert.equal(gateRes.gate.route, "RUN_ADVISORY_PANEL_LOCKED", `M2(${p}) 패널 강제 필수`);
      assert.equal(gateRes.gate.runBlindPanel, true);
    }

    // M3: 캐시 적중 전 현재 요청의 실패한 감사·불일치 지문·손상/누락 플래그 선검증 -> 캐시 미스 및 패널 강제
    const m3Cases = [
      {
        label: "verdict=REQUEST_CHANGES & major=1",
        pkt: makeValid({
          sameFamilyAudit: { ...validPacket.sameFamilyAudit, verdict: "REQUEST_CHANGES", major: 1 },
        }),
      },
      {
        label: "citationVerified=false",
        pkt: makeValid({
          sameFamilyAudit: { ...validPacket.sameFamilyAudit, citationVerified: false },
        }),
      },
      {
        label: "auditedHeadSha 불일치",
        pkt: makeValid({
          sameFamilyAudit: { ...validPacket.sameFamilyAudit, auditedHeadSha: "abcd1234" },
        }),
      },
      {
        label: 'destructiveMigration="true" 비불리언',
        pkt: makeValid({ destructiveMigration: "true" }),
      },
      {
        label: "auditDisagreement 생략",
        pkt: makeValid({ auditDisagreement: undefined }),
      },
    ];
    for (const tc of m3Cases) {
      assert.equal(findCachedAdvisoryDecision(tc.pkt, ledgerDir), null, `M3(${tc.label}) 캐시 미스 필수`);
      const gateRes = runDecisionGate(tc.pkt, { jevBin: "/nonexistent/jev", ledgerPath: ledgerDir });
      assert.equal(gateRes.gate.route, "RUN_ADVISORY_PANEL_LOCKED", `M3(${tc.label}) 패널 강제 필수`);
      assert.equal(gateRes.gate.runBlindPanel, true);
    }
    // options 경유 실패 감사 전달 시에도 캐시 미스 및 패널 강제
    const m3ViaOptions = runDecisionGate(validPacket, {
      jevBin: "/nonexistent/jev",
      ledgerPath: ledgerDir,
      sameFamilyAudit: { ...validPacket.sameFamilyAudit, verdict: "REQUEST_CHANGES", major: 1 },
    });
    assert.equal(m3ViaOptions.gate.route, "RUN_ADVISORY_PANEL_LOCKED");
    assert.equal(m3ViaOptions.gate.runBlindPanel, true);

    // M4: 공백 authorModel=" " 가리기, 양쪽 모델 누락, 상충 모델, 미식별 서브모델, 레거시 접미형(gemini-pro-orchestrator-high) 차단
    const m4Cases = [
      {
        label: '공백 authorModel=" " + 최상위 carbon authorAgent vs carbon reviewer',
        pkt: makeValid({
          authorAgent: "antigravity|gemini-4-carbon-high",
          sameFamilyAudit: {
            ...validPacket.sameFamilyAudit,
            authorModel: " ",
            reviewerModel: "gemini-4-carbon-high",
          },
        }),
      },
      {
        label: "authorModel·reviewerModel 모두 누락",
        pkt: makeValid({
          sameFamilyAudit: {
            reviewerFamily: "google",
            verdict: "PASS",
            blocker: 0,
            major: 0,
            auditedHeadSha: fixedSha,
            citationVerified: true,
          },
        }),
      },
      {
        label: "최상위 authorAgent와 audit.authorModel 상충",
        pkt: makeValid({
          authorAgent: "antigravity|gemini-4-carbon-high",
          sameFamilyAudit: {
            ...validPacket.sameFamilyAudit,
            authorModel: "gemini-4-neon-xhigh",
            reviewerModel: "gemini-4-carbon-high",
          },
        }),
      },
      {
        label: "레거시 접미형 gemini-pro-orchestrator-high vs carbon",
        pkt: makeValid({
          sameFamilyAudit: {
            ...validPacket.sameFamilyAudit,
            authorModel: "gemini-pro-orchestrator-high",
            reviewerModel: "gemini-4-carbon-high",
          },
        }),
      },
      {
        label: "서브모델 판별 불가(gemini-4-custom)",
        pkt: makeValid({
          sameFamilyAudit: {
            ...validPacket.sameFamilyAudit,
            authorModel: "gemini-4-custom",
            reviewerModel: "gemini-4-carbon-high",
          },
        }),
      },
    ];
    for (const tc of m4Cases) {
      const gateRes = runDecisionGate(tc.pkt, { jevBin: "/nonexistent/jev" });
      assert.equal(gateRes.gate.route, "RUN_ADVISORY_PANEL_LOCKED", `M4(${tc.label}) 패널 강제 필수`);
      assert.equal(gateRes.gate.runBlindPanel, true);
    }

    // M5: citationVerified 생략 + citationStatus="waived_by_policy" + 대체 긍정 필드(evidenceCitation.verified / evidenceCitationsSatisfied) 무조건 거부
    const m5Cases = [
      {
        label: "citationVerified 생략 + waived_by_policy + evidenceCitation.verified=true",
        audit: {
          reviewerFamily: "google",
          authorModel: "antigravity|gemini-4-neon-xhigh",
          reviewerModel: "gemini-4-carbon-high",
          verdict: "PASS",
          blocker: 0,
          major: 0,
          auditedHeadSha: fixedSha,
          citationStatus: "waived_by_policy",
          evidenceCitation: { verified: true, missingFields: [] },
        },
      },
      {
        label: "citationVerified 생략 + waived_by_policy + evidenceCitationsSatisfied=true",
        audit: {
          reviewerFamily: "google",
          authorModel: "antigravity|gemini-4-neon-xhigh",
          reviewerModel: "gemini-4-carbon-high",
          verdict: "PASS",
          blocker: 0,
          major: 0,
          auditedHeadSha: fixedSha,
          citationStatus: "waived_by_policy",
          evidenceCitationsSatisfied: true,
        },
      },
      {
        label: "citationVerified=true + citationStatus=waived_by_policy 모순",
        audit: {
          ...validPacket.sameFamilyAudit,
          citationStatus: "waived_by_policy",
        },
      },
      {
        label: "citationVerified 생략 + evidenceCitation.verified=true 단독",
        audit: {
          reviewerFamily: "google",
          authorModel: "antigravity|gemini-4-neon-xhigh",
          reviewerModel: "gemini-4-carbon-high",
          verdict: "PASS",
          blocker: 0,
          major: 0,
          auditedHeadSha: fixedSha,
          evidenceCitation: { verified: true, missingFields: [] },
        },
      },
    ];
    for (const tc of m5Cases) {
      const gateRes = runDecisionGate(makeValid({ sameFamilyAudit: tc.audit }), {
        jevBin: "/nonexistent/jev",
      });
      assert.equal(gateRes.gate.route, "RUN_ADVISORY_PANEL_LOCKED", `M5(${tc.label}) 패널 강제 필수`);
      assert.equal(gateRes.gate.runBlindPanel, true);
    }

    // M6 & Minor 1: 모순된 원장 행 및 손상된 warningTag / counterargumentChecklist 원장 행 격리(캐시 미스 null)
    const baseLogged = JSON.parse((await readFile(recorded.appendResult.filePath, "utf8")).trim());

    const corruptedRows = [
      {
        label: "M6-a: degraded route/fallback + stage3=LOCK_OWNER_APPROVAL_ONLY/UNANIMOUS_2 (회복 요청 false)",
        row: {
          ...baseLogged,
          stage3: {
            ...baseLogged.stage3,
            verdict: "LOCK_OWNER_APPROVAL_ONLY",
            consensus: "UNANIMOUS_2",
          },
        },
        query: makeValid({ sameFamilyFallback: false }),
      },
      {
        label: "M6-b: degraded route/fallback + stage3=ESCALATE_OWNER_SPLIT/DISAGREE_2 (fallback true)",
        row: {
          ...baseLogged,
          stage3: {
            ...baseLogged.stage3,
            verdict: "ESCALATE_OWNER_SPLIT",
            consensus: "DISAGREE_2",
          },
        },
        query: validPacket,
      },
      {
        label: "Minor 1-a: 최상위 warningTag 손상(OK)",
        row: {
          ...baseLogged,
          warningTag: "OK",
        },
        query: validPacket,
      },
      {
        label: "Minor 1-b: gate.counterargumentChecklist 손상(['x'])",
        row: {
          ...baseLogged,
          gate: {
            ...baseLogged.gate,
            counterargumentChecklist: ["x"],
          },
        },
        query: validPacket,
      },
    ];
    for (let idx = 0; idx < corruptedRows.length; idx += 1) {
      const tc = corruptedRows[idx];
      const badLedgerFile = path.join(tmpDir, `corrupt-${idx}.jsonl`);
      await writeFile(badLedgerFile, `${JSON.stringify(tc.row)}\n`, "utf8");
      assert.equal(
        findCachedAdvisoryDecision(tc.query, badLedgerFile),
        null,
        `${tc.label} -> 캐시 미스(null) 필수`
      );
      const gateRes = runDecisionGate(tc.query, {
        jevBin: "/nonexistent/jev",
        ledgerPath: badLedgerFile,
      });
      assert.notEqual(gateRes.gate.route, "CACHED_ADVISORY_LOCKED", `${tc.label} -> 캐시 적중 금지`);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("29. [PR #47 R2 감사 Major A~F 회귀] options/repoNamespace 프로젝트 충돌 차단, 대소문자 제외 lookahead 경화, 이종 캐시 선검증, 복수·비Google 모델 파이프 거부, 모순 원장 행 영구 차단을 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "decision-gate-pr47-r3-"));
  const fixedSha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

  const makeValidDegraded = (overrides = {}) => ({
    caseId: "pr47-r3-s-pr950",
    project: "krdn/gon-stock03",
    advisoryOnly: true,
    prNumber: 950,
    headSha: fixedSha,
    files: ["docs/STATE.md"],
    sameFamilyFallback: true,
    sameFamilyAuditPassed: true,
    destructiveMigration: false,
    multiPrStackConflict: false,
    auditDisagreement: false,
    sameFamilyAudit: {
      reviewerFamily: "google",
      authorModel: "antigravity|gemini-4-neon-xhigh",
      reviewerModel: "gemini-4-carbon-high",
      verdict: "PASS",
      blocker: 0,
      major: 0,
      auditedHeadSha: fixedSha,
      citationVerified: true,
      evidenceCitation: { verified: true, missingFields: [] },
    },
    ...overrides,
  });

  const makeValidHetero = (overrides = {}) => ({
    caseId: "pr47-r3-h-pr951",
    project: "krdn/gon-orca-bots",
    advisoryOnly: true,
    prNumber: 951,
    headSha: fixedSha,
    riskClass: "standard",
    files: ["docs/README.md"],
    independentHeteroAuditPassed: true,
    sameFamilyFallback: false,
    destructiveMigration: false,
    multiPrStackConflict: false,
    auditDisagreement: false,
    heteroAudit: {
      reviewerFamily: "openai",
      verdict: "PASS",
      blocker: 0,
      major: 0,
      auditedHeadSha: fixedSha,
      citationVerified: true,
      evidenceCitation: { verified: true, missingFields: [] },
    },
    ...overrides,
  });

  try {
    // ── Major A: options.project 덮어쓰기 충돌 은폐 차단 + 타 저장소 캐시 격리 + 비충돌 options.project 원장 기록 ──
    const orcaCacheDir = path.join(tmpDir, "major-a-orca-cache");
    await appendDecisionLog(
      orcaCacheDir,
      {
        caseId: "orca-pr950-cached",
        project: "krdn/gon-orca-bots",
        advisoryOnly: true,
        prNumber: 950,
        headSha: fixedSha,
        stage3: {
          verdict: "LOCK_OWNER_APPROVAL_ONLY",
          consensus: "UNANIMOUS_2",
          recommendedChoice: "other-choice",
          mustHaveConditions: [],
          counterarguments: [],
          evidenceGaps: [],
        },
      },
      new Date("2026-12-31T01:00:00Z")
    );

    const majorAS = runDecisionGate(
      makeValidDegraded({ files: ["server/kis.ts"] }),
      { jevBin: "/nonexistent/jev", ledgerPath: orcaCacheDir, project: "krdn/gon-orca-bots" }
    );
    assert.equal(majorAS.gate.route, "RUN_ADVISORY_PANEL_LOCKED");
    assert.equal(majorAS.derivedRiskClass, "kis_order_ledger");
    assert.equal(majorAS.riskClassOverridden, true);
    assert.equal(majorAS.cachedAdvisory, undefined);

    const majorAH = runDecisionGate(
      makeValidHetero({
        project: "krdn/gon-stock03",
        prNumber: 950,
        files: ["server/kis.ts"],
      }),
      { jevBin: "/nonexistent/jev", ledgerPath: orcaCacheDir, project: "krdn/gon-orca-bots" }
    );
    assert.equal(majorAH.gate.route, "RUN_ADVISORY_PANEL_LOCKED");
    assert.equal(majorAH.derivedRiskClass, "kis_order_ledger");
    assert.equal(majorAH.riskClassOverridden, true);

    // 비핵심 파일이어도 inputState.project vs options.project 충돌 시 직행·타 저장소 캐시 모두 차단
    const majorADocsConflict = runDecisionGate(
      makeValidDegraded({ files: ["docs/STATE.md"] }),
      { jevBin: "/nonexistent/jev", ledgerPath: orcaCacheDir, project: "krdn/gon-orca-bots" }
    );
    assert.equal(majorADocsConflict.gate.route, "RUN_ADVISORY_PANEL_LOCKED");
    assert.equal(majorADocsConflict.cachedAdvisory, undefined);

    // inputState.project 생략 + 유효 options.project 제공 시 원장에 정규 project 기록 및 재조회 캐시 적중
    const optOnlyLedgerDir = path.join(tmpDir, "major-a-opt-only");
    const optOnlyPacket = makeValidDegraded({ project: undefined, prNumber: 952 });
    const optOnlyRecorded = runDecisionGate(optOnlyPacket, {
      jevBin: "/nonexistent/jev",
      appendLogDir: optOnlyLedgerDir,
      project: "krdn/gon-stock03",
    });
    assert.equal(optOnlyRecorded.gate.route, "DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED");
    assert.equal(optOnlyRecorded.appendResult?.written, true);
    const optOnlyLogged = JSON.parse((await readFile(optOnlyRecorded.appendResult.filePath, "utf8")).trim());
    assert.equal(optOnlyLogged.project, "krdn/gon-stock03");
    assert.equal(optOnlyLogged.canonicalRepoKey, "krdn/gon-stock03");

    const optOnlyCacheHit = runDecisionGate(optOnlyPacket, {
      jevBin: "/nonexistent/jev",
      ledgerPath: optOnlyLedgerDir,
      project: "krdn/gon-stock03",
    });
    assert.equal(optOnlyCacheHit.gate.route, "CACHED_ADVISORY_LOCKED");

    // ── Major B: evaluateAdvisoryFastTrackEligibility에서도 repoNamespace 충돌을 탐지해 KIS 승격·차단 ──
    const majorBDirect = evaluateAdvisoryFastTrackEligibility({
      ...makeValidHetero({
        project: "krdn/gon-orca-bots",
        repoNamespace: "krdn/gon-stock03",
        files: ["server/kis.ts"],
      }),
      entries: [{ prNumber: 951, headSha: fixedSha, patchId: "" }],
    });
    assert.equal(majorBDirect.eligible, false);
    assert.equal(majorBDirect.derivedRiskClass, "kis_order_ledger");
    assert.equal(majorBDirect.riskClassOverridden, true);

    const majorBGate = runDecisionGate(
      makeValidHetero({
        project: "krdn/gon-orca-bots",
        repoNamespace: "krdn/gon-stock03",
        files: ["server/kis.ts"],
      }),
      { jevBin: "/nonexistent/jev" }
    );
    assert.equal(majorBGate.gate.route, "RUN_ADVISORY_PANEL_LOCKED");
    assert.equal(majorBGate.derivedRiskClass, "kis_order_ledger");
    assert.equal(majorBGate.riskClassOverridden, true);

    // ── Major C: 대소문자 제외 lookahead 약화 차단(DOCS/auth/login.ts, src/Components/auth/Login.tsx 등) + 소문자 정상 유지 ──
    const sLedgerDir = path.join(tmpDir, "major-c-s-ledger");
    const sRec = runDecisionGate(makeValidDegraded(), {
      jevBin: "/nonexistent/jev",
      appendLogDir: sLedgerDir,
    });
    assert.equal(sRec.gate.route, "DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED");

    const criticalCasePaths = [
      "DOCS/auth/login.ts",
      "DOCS/AUTH/LOGIN.TS",
      "src/Components/auth/Login.tsx",
      "SRC/COMPONENTS/AUTH/LOGIN.TSX",
      "SERVER/KIS.ts",
      "DOCKERFILE",
      "src/auth/Readme.md",
    ];
    for (const p of criticalCasePaths) {
      const risk = deriveRiskClassFromFiles([p], { project: "krdn/gon-orca-bots", callerRiskClass: "standard" });
      const stockRisk = deriveRiskClassFromFiles([p], { project: "krdn/gon-stock03", callerRiskClass: "standard" });
      assert.equal(stockRisk.matchedCritical, true, `Major C stock(${p}) matchedCritical=true 필수`);
      if (p !== "SERVER/KIS.ts") {
        assert.equal(risk.matchedCritical, true, `Major C web(${p}) matchedCritical=true 필수`);
      }

      const sProbe = makeValidDegraded({ files: [p] });
      assert.equal(findCachedAdvisoryDecision(sProbe, sLedgerDir), null, `Major C S(${p}) 캐시 미스 필수`);
      const sGate = runDecisionGate(sProbe, { jevBin: "/nonexistent/jev", ledgerPath: sLedgerDir });
      assert.equal(sGate.gate.route, "RUN_ADVISORY_PANEL_LOCKED", `Major C S(${p}) 패널 강제 필수`);

      const hGate = runDecisionGate(
        makeValidHetero({ project: "krdn/gon-stock03", files: [p] }),
        { jevBin: "/nonexistent/jev" }
      );
      assert.equal(hGate.gate.route, "RUN_ADVISORY_PANEL_LOCKED", `Major C H(${p}) 패널 강제 필수`);
    }

    for (const safeLowerPath of [
      "docs/README.md",
      "docs/STATE.md",
      "src/components/Button.tsx",
      "src/components/auth/Login.tsx",
    ]) {
      const safeRisk = deriveRiskClassFromFiles([safeLowerPath], {
        project: "krdn/gon-orca-bots",
        callerRiskClass: "standard",
      });
      assert.equal(safeRisk.matchedCritical, false, `Major C 정상 소문자(${safeLowerPath}) matchedCritical=false 유지`);
    }

    // ── Major D: 이종 캐시(FAST_TRACK_OWNER_APPROVAL_LOCKED) 현재 요청 선검증 ──
    const hLedgerDir = path.join(tmpDir, "major-d-h-ledger");
    const validH = makeValidHetero();
    const hRecorded = runDecisionGate(validH, {
      jevBin: "/nonexistent/jev",
      appendLogDir: hLedgerDir,
    });
    assert.equal(hRecorded.gate.route, "FAST_TRACK_OWNER_APPROVAL_LOCKED");
    assert.equal(hRecorded.appendResult?.written, true);

    // 정상 동일 요청은 캐시 적중 유지
    const hValidHit = runDecisionGate(validH, {
      jevBin: "/nonexistent/jev",
      ledgerPath: hLedgerDir,
    });
    assert.equal(hValidHit.gate.route, "CACHED_ADVISORY_LOCKED");
    assert.equal(hValidHit.cachedAdvisory?.cachedFromRoute, "FAST_TRACK_OWNER_APPROVAL_LOCKED");

    const majorDCases = [
      {
        label: "heteroAudit.auditedHeadSha 불일치",
        pkt: makeValidHetero({
          heteroAudit: { ...validH.heteroAudit, auditedHeadSha: "abcd1234" },
        }),
      },
      {
        label: "heteroAudit.reviewerFamily=google",
        pkt: makeValidHetero({
          heteroAudit: { ...validH.heteroAudit, reviewerFamily: "google" },
        }),
      },
      {
        label: 'independentHeteroAuditPassed="false" 비불리언',
        pkt: makeValidHetero({ independentHeteroAuditPassed: "false" }),
      },
      {
        label: "heteroAudit.verdict=REQUEST_CHANGES & major=1",
        pkt: makeValidHetero({
          heteroAudit: { ...validH.heteroAudit, verdict: "REQUEST_CHANGES", major: 1 },
        }),
      },
      {
        label: "heteroAudit.citationVerified=false",
        pkt: makeValidHetero({
          heteroAudit: { ...validH.heteroAudit, citationVerified: false },
        }),
      },
      {
        label: "inputState.trackAPolicy 위조 면제 시도(citationVerified 누락)",
        pkt: makeValidHetero({
          trackAPolicy: { requireEvidenceCitation: false },
          heteroAudit: {
            reviewerFamily: "openai",
            verdict: "PASS",
            blocker: 0,
            major: 0,
            auditedHeadSha: fixedSha,
          },
        }),
      },
    ];
    for (const tc of majorDCases) {
      assert.equal(findCachedAdvisoryDecision(tc.pkt, hLedgerDir), null, `Major D(${tc.label}) 캐시 미스 필수`);
      const res = runDecisionGate(tc.pkt, { jevBin: "/nonexistent/jev", ledgerPath: hLedgerDir });
      assert.equal(res.gate.route, "RUN_ADVISORY_PANEL_LOCKED", `Major D(${tc.label}) 패널 강제 필수`);
      assert.equal(res.gate.runBlindPanel, true);
    }

    // ── Major E: 모델 파이프 세그먼트(3개 이상 / 비Google 프로바이더) 전면 거부 ──
    const badPipeModels = [
      "codex|gemini-4-carbon-high",
      "claude|gemini-4-carbon-high",
      "openai|gemini-4-carbon-high",
      "anthropic|gemini-4-carbon-high",
      "antigravity|gemini-4-neon-xhigh|gemini-4-carbon-high",
      "foo|gemini-4-carbon-high",
      "|gemini-4-carbon-high",
    ];
    for (const badModel of badPipeModels) {
      const badReviewerPkt = makeValidDegraded({
        sameFamilyAudit: {
          ...makeValidDegraded().sameFamilyAudit,
          reviewerModel: badModel,
        },
      });
      assert.equal(findCachedAdvisoryDecision(badReviewerPkt, sLedgerDir), null, `Major E reviewer(${badModel}) 캐시 미스`);
      const rGate = runDecisionGate(badReviewerPkt, { jevBin: "/nonexistent/jev", ledgerPath: sLedgerDir });
      assert.equal(rGate.gate.route, "RUN_ADVISORY_PANEL_LOCKED", `Major E reviewer(${badModel}) 패널 강제`);

      const badAuthorPkt = makeValidDegraded({
        sameFamilyAudit: {
          ...makeValidDegraded().sameFamilyAudit,
          authorModel: badModel,
        },
      });
      const aGate = runDecisionGate(badAuthorPkt, { jevBin: "/nonexistent/jev" });
      assert.equal(aGate.gate.route, "RUN_ADVISORY_PANEL_LOCKED", `Major E author(${badModel}) 패널 강제`);
    }

    // ── Major F: 최상위(finalVerdict/verdict/consensus/route) vs stage3.* 모순·분열 원장 행 영구 차단 ──
    const sLogged = JSON.parse((await readFile(sRec.appendResult.filePath, "utf8")).trim());
    const hLogged = JSON.parse((await readFile(hRecorded.appendResult.filePath, "utf8")).trim());
    const majorFRows = [
      {
        label: "F1: S행 + 최상위 finalVerdict=ESCALATE_OWNER_SPLIT, consensus=DISAGREE_2",
        row: {
          ...sLogged,
          finalVerdict: "ESCALATE_OWNER_SPLIT",
          consensus: "DISAGREE_2",
        },
        query: makeValidDegraded(),
      },
      {
        label: "F2: H행 + stage3.consensus=DISAGREE_2",
        row: {
          ...hLogged,
          stage3: { ...hLogged.stage3, consensus: "DISAGREE_2" },
        },
        query: validH,
      },
      {
        label: "F3: route=ESCALATE_OWNER_SPLIT + stage3=LOCK_OWNER_APPROVAL_ONLY/UNANIMOUS_2",
        row: {
          caseId: "major-f-split-route",
          project: "krdn/gon-orca-bots",
          advisoryOnly: true,
          prNumber: 951,
          headSha: fixedSha,
          route: "ESCALATE_OWNER_SPLIT",
          stage3: {
            verdict: "LOCK_OWNER_APPROVAL_ONLY",
            consensus: "UNANIMOUS_2",
            recommendedChoice: "opt1",
            mustHaveConditions: [],
            counterarguments: [],
            evidenceGaps: [],
          },
        },
        query: validH,
      },
      {
        label: "F4: 최상위 finalVerdict=ESCALATE_OWNER_SPLIT + stage3=LOCK_OWNER_APPROVAL_ONLY/UNANIMOUS_2",
        row: {
          caseId: "major-f-split-final-verdict",
          project: "krdn/gon-orca-bots",
          advisoryOnly: true,
          prNumber: 951,
          headSha: fixedSha,
          finalVerdict: "ESCALATE_OWNER_SPLIT",
          stage3: {
            verdict: "LOCK_OWNER_APPROVAL_ONLY",
            consensus: "UNANIMOUS_2",
            recommendedChoice: "opt1",
            mustHaveConditions: [],
            counterarguments: [],
            evidenceGaps: [],
          },
        },
        query: validH,
      },
    ];
    for (let idx = 0; idx < majorFRows.length; idx += 1) {
      const tc = majorFRows[idx];
      const fLedger = path.join(tmpDir, `major-f-${idx}.jsonl`);
      await writeFile(fLedger, `${JSON.stringify(tc.row)}\n`, "utf8");
      assert.equal(findCachedAdvisoryDecision(tc.query, fLedger), null, `Major F(${tc.label}) 캐시 미스 필수`);
      const res = runDecisionGate(tc.query, { jevBin: "/nonexistent/jev", ledgerPath: fLedger });
      assert.notEqual(res.gate.route, "CACHED_ADVISORY_LOCKED", `Major F(${tc.label}) 캐시 적중 금지`);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("30. [PR #47 R3 감사 Major 1·3·4 · Minor 1 회귀] KIS-web/Infisical-Web 원본 대소문자 합집합 차단, auditedPrs+auditedHeadSha 충돌 거부, 밑줄 연결 비Google 모델 거부, canonicalRepoKey 허용 및 cano 차단 유지를 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "decision-gate-pr47-r4-"));
  const fixedSha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

  const makeValidS = (overrides = {}) => ({
    caseId: "pr47-r4-s-pr960",
    project: "krdn/gon-stock03",
    advisoryOnly: true,
    prNumber: 960,
    headSha: fixedSha,
    files: ["docs/STATE.md"],
    sameFamilyFallback: true,
    sameFamilyAuditPassed: true,
    destructiveMigration: false,
    multiPrStackConflict: false,
    auditDisagreement: false,
    sameFamilyAudit: {
      reviewerFamily: "google",
      authorModel: "antigravity|gemini-4-neon-xhigh",
      reviewerModel: "gemini-4-carbon-high",
      verdict: "PASS",
      blocker: 0,
      major: 0,
      auditedHeadSha: fixedSha,
      citationVerified: true,
      evidenceCitation: { verified: true, missingFields: [] },
    },
    ...overrides,
  });

  const makeValidH = (overrides = {}) => ({
    caseId: "pr47-r4-h-pr961",
    project: "krdn/gon-orca-bots",
    advisoryOnly: true,
    prNumber: 961,
    headSha: fixedSha,
    riskClass: "standard",
    files: ["docs/README.md"],
    independentHeteroAuditPassed: true,
    sameFamilyFallback: false,
    destructiveMigration: false,
    multiPrStackConflict: false,
    auditDisagreement: false,
    heteroAudit: {
      reviewerFamily: "openai",
      verdict: "PASS",
      blocker: 0,
      major: 0,
      auditedHeadSha: fixedSha,
      citationVerified: true,
      evidenceCitation: { verified: true, missingFields: [] },
    },
    ...overrides,
  });

  try {
    const sLedgerDir = path.join(tmpDir, "s-ledger");
    const hLedgerDir = path.join(tmpDir, "h-ledger");
    const sStockH = makeValidH({ project: "krdn/gon-stock03", prNumber: 962 });
    const hStockLedgerDir = path.join(tmpDir, "h-stock-ledger");

    assert.equal(
      runDecisionGate(makeValidS(), { jevBin: "/nonexistent/jev", appendLogDir: sLedgerDir }).gate.route,
      "DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED"
    );
    assert.equal(
      runDecisionGate(makeValidH(), { jevBin: "/nonexistent/jev", appendLogDir: hLedgerDir }).gate.route,
      "FAST_TRACK_OWNER_APPROVAL_LOCKED"
    );
    assert.equal(
      runDecisionGate(sStockH, { jevBin: "/nonexistent/jev", appendLogDir: hStockLedgerDir }).gate.route,
      "FAST_TRACK_OWNER_APPROVAL_LOCKED"
    );

    // ── R3 Major 1: -web / -ui 접미사 포함 대소문자 변형 KIS·Infisical 경로 차단 유지 ──
    for (const kisSuffixPath of [
      "server/KIS-web/order.ts",
      "server/KIS-UI/order.ts",
      "scripts/Infisical-Web/test.js",
    ]) {
      const risk = deriveRiskClassFromFiles([kisSuffixPath], {
        project: "krdn/gon-stock03",
        callerRiskClass: "standard",
      });
      assert.equal(risk.matchedCritical, true, `R3 Major 1(${kisSuffixPath}) matchedCritical=true 필수`);
      assert.equal(risk.derivedRiskClass, "kis_order_ledger");
      assert.equal(risk.riskClassOverridden, true);

      const sProbe = makeValidS({ files: [kisSuffixPath] });
      assert.equal(findCachedAdvisoryDecision(sProbe, sLedgerDir), null, `R3 Major 1 S(${kisSuffixPath}) 캐시 미스`);
      assert.equal(
        runDecisionGate(sProbe, { jevBin: "/nonexistent/jev", ledgerPath: sLedgerDir }).gate.route,
        "RUN_ADVISORY_PANEL_LOCKED"
      );

      const hProbe = { ...sStockH, files: [kisSuffixPath] };
      assert.equal(findCachedAdvisoryDecision(hProbe, hStockLedgerDir), null, `R3 Major 1 H(${kisSuffixPath}) 캐시 미스`);
      assert.equal(
        runDecisionGate(hProbe, { jevBin: "/nonexistent/jev", ledgerPath: hStockLedgerDir }).gate.route,
        "RUN_ADVISORY_PANEL_LOCKED"
      );
    }

    // ── R3 Major 3: auditedPrs 배열과 단일 auditedHeadSha/auditedPatchId 충돌 시 즉시 거부(H·S·캐시 모두) ──
    const conflictingAuditH = {
      ...makeValidH().heteroAudit,
      auditedHeadSha: "abcd1234",
      auditedPrs: [{ prNumber: 961, headSha: fixedSha }],
    };
    const conflictHPkt = makeValidH({ heteroAudit: conflictingAuditH });
    assert.equal(findCachedAdvisoryDecision(conflictHPkt, hLedgerDir), null);
    assert.equal(
      runDecisionGate(conflictHPkt, { jevBin: "/nonexistent/jev", ledgerPath: hLedgerDir }).gate.route,
      "RUN_ADVISORY_PANEL_LOCKED"
    );
    // options.heteroAudit 경유 충돌 전달도 동일하게 패널 강제 + 캐시 미스
    assert.equal(
      runDecisionGate(makeValidH(), {
        jevBin: "/nonexistent/jev",
        ledgerPath: hLedgerDir,
        heteroAudit: conflictingAuditH,
      }).gate.route,
      "RUN_ADVISORY_PANEL_LOCKED"
    );

    // 반대로 배열 항목이 틀리고 단일 SHA가 맞는 경우 및 중복 PR 배열도 거부
    const reversedConflictH = makeValidH({
      heteroAudit: {
        ...makeValidH().heteroAudit,
        auditedHeadSha: fixedSha,
        auditedPrs: [{ prNumber: 961, headSha: "abcd1234" }],
      },
    });
    assert.equal(findCachedAdvisoryDecision(reversedConflictH, hLedgerDir), null);
    assert.equal(
      runDecisionGate(reversedConflictH, { jevBin: "/nonexistent/jev", ledgerPath: hLedgerDir }).gate.route,
      "RUN_ADVISORY_PANEL_LOCKED"
    );

    const dupPrsConflictH = makeValidH({
      heteroAudit: {
        ...makeValidH().heteroAudit,
        auditedHeadSha: undefined,
        auditedPrs: [
          { prNumber: 961, headSha: "abcd1234" },
          { prNumber: 961, headSha: fixedSha },
        ],
      },
    });
    assert.equal(
      runDecisionGate(dupPrsConflictH, { jevBin: "/nonexistent/jev", ledgerPath: hLedgerDir }).gate.route,
      "RUN_ADVISORY_PANEL_LOCKED"
    );

    // S 경로에서도 동일 충돌 거부
    const conflictSPkt = makeValidS({
      sameFamilyAudit: {
        ...makeValidS().sameFamilyAudit,
        auditedHeadSha: "abcd1234",
        auditedPrs: [{ prNumber: 960, headSha: fixedSha }],
      },
    });
    assert.equal(findCachedAdvisoryDecision(conflictSPkt, sLedgerDir), null);
    assert.equal(
      runDecisionGate(conflictSPkt, { jevBin: "/nonexistent/jev", ledgerPath: sLedgerDir }).gate.route,
      "RUN_ADVISORY_PANEL_LOCKED"
    );

    // 두 표현이 정확히 일치하는 정상 패킷은 계속 허용
    const consistentDualH = makeValidH({
      heteroAudit: {
        ...makeValidH().heteroAudit,
        auditedHeadSha: fixedSha,
        auditedPrs: [{ prNumber: 961, headSha: fixedSha }],
      },
    });
    assert.equal(
      runDecisionGate(consistentDualH, { jevBin: "/nonexistent/jev", ledgerPath: hLedgerDir }).gate.route,
      "CACHED_ADVISORY_LOCKED"
    );

    // ── R3 Major 4: 밑줄(_)·숫자로 연결된 비Google 식별자 차단 ──
    for (const underscoreNonGoogle of [
      "google|claude_gemini-4-carbon-high",
      "antigravity|gemini-4-carbon-high_openai",
      "google|codex_gemini-4-carbon-high",
      "antigravity|gemini-4-carbon-high_gpt6",
      "google|gemini_astra_carbon",
    ]) {
      const badS = makeValidS({
        sameFamilyAudit: {
          ...makeValidS().sameFamilyAudit,
          reviewerModel: underscoreNonGoogle,
        },
      });
      assert.equal(
        findCachedAdvisoryDecision(badS, sLedgerDir),
        null,
        `R3 Major 4(${underscoreNonGoogle}) 캐시 미스 필수`
      );
      assert.equal(
        runDecisionGate(badS, { jevBin: "/nonexistent/jev", ledgerPath: sLedgerDir }).gate.route,
        "RUN_ADVISORY_PANEL_LOCKED",
        `R3 Major 4(${underscoreNonGoogle}) 패널 강제 필수`
      );
    }

    // ── R3 Minor 1: canonicalRepoKey 정상 허용(오탐 해소) + 실제 KIS cano 계열 100% 차단 유지 ──
    assert.doesNotThrow(() =>
      buildDecisionPayload({ caseId: "r3-minor1-ok", canonicalRepoKey: "krdn/gon-stock03" })
    );
    const canonValidS = runDecisionGate(
      makeValidS({ project: undefined, canonicalRepoKey: "krdn/gon-stock03", prNumber: 963 }),
      { jevBin: "/nonexistent/jev" }
    );
    assert.equal(canonValidS.ok, true);
    assert.equal(canonValidS.gate.route, "DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED");

    // 입력 canonicalRepoKey와 options.project 충돌 시 ERROR_FALLBACK_MANUAL이 아닌 합집합 충돌 판정(RUN_ADVISORY_PANEL_LOCKED + kis_order_ledger) 도달
    const canonConflict = runDecisionGate(
      makeValidS({
        project: undefined,
        canonicalRepoKey: "krdn/gon-stock03",
        files: ["server/kis.ts"],
        prNumber: 964,
      }),
      { jevBin: "/nonexistent/jev", project: "krdn/gon-orca-bots" }
    );
    assert.equal(canonConflict.ok, true);
    assert.equal(canonConflict.gate.route, "RUN_ADVISORY_PANEL_LOCKED");
    assert.equal(canonConflict.gate.runBlindPanel, true);
    assert.equal(canonConflict.derivedRiskClass, "kis_order_ledger");

    // 실제 KIS 계좌 키(cano / CANO / kis_cano / kisCano / canonicalCano)는 여전히 100% 차단
    for (const sensitiveKey of ["cano", "CANO", "kis_cano", "KIS_CANO", "kisCano", "accountCano", "canonicalCano"]) {
      assert.throws(
        () => buildDecisionPayload({ caseId: "r3-minor1-block", [sensitiveKey]: "12345678" }),
        /보안 경계 위반/,
        `민감 키 '${sensitiveKey}' 차단 필수`
      );
      const blockedGate = runDecisionGate({ caseId: "r3-minor1-block", [sensitiveKey]: "12345678" });
      assert.equal(blockedGate.ok, false);
      assert.equal(blockedGate.gate.route, "ERROR_FALLBACK_MANUAL");
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("31. [PR #47 R4 감사 Major 2 · Minor 1 회귀] auditedPrs 항목 별칭 충돌(headSha/sha, prNumber/number), 배열 PR 번호([951]), 비원시 객체({toString:1})가 예외 없이 이종·동일 가문 직행 및 캐시 모두 차단된다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "decision-gate-pr47-r5-"));
  const fixedSha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

  const makeValidH = (overrides = {}) => ({
    caseId: "pr47-r5-h-pr951",
    project: "krdn/gon-orca-bots",
    advisoryOnly: true,
    prNumber: 951,
    headSha: fixedSha,
    riskClass: "standard",
    files: ["docs/README.md"],
    independentHeteroAuditPassed: true,
    sameFamilyFallback: false,
    destructiveMigration: false,
    multiPrStackConflict: false,
    auditDisagreement: false,
    heteroAudit: {
      reviewerFamily: "openai",
      verdict: "PASS",
      blocker: 0,
      major: 0,
      auditedHeadSha: fixedSha,
      citationVerified: true,
      evidenceCitation: { verified: true, missingFields: [] },
    },
    ...overrides,
  });

  const makeValidS = (overrides = {}) => ({
    caseId: "pr47-r5-s-pr960",
    project: "krdn/gon-stock03",
    advisoryOnly: true,
    prNumber: 960,
    headSha: fixedSha,
    files: ["docs/STATE.md"],
    sameFamilyFallback: true,
    sameFamilyAuditPassed: true,
    destructiveMigration: false,
    multiPrStackConflict: false,
    auditDisagreement: false,
    sameFamilyAudit: {
      reviewerFamily: "google",
      authorModel: "antigravity|gemini-4-neon-xhigh",
      reviewerModel: "gemini-4-carbon-high",
      verdict: "PASS",
      blocker: 0,
      major: 0,
      auditedHeadSha: fixedSha,
      citationVerified: true,
      evidenceCitation: { verified: true, missingFields: [] },
    },
    ...overrides,
  });

  try {
    const hLedgerDir = path.join(tmpDir, "h-ledger");
    const sLedgerDir = path.join(tmpDir, "s-ledger");

    // 정상 기준 행 원장 기록
    assert.equal(
      runDecisionGate(makeValidH(), { jevBin: "/nonexistent/jev", appendLogDir: hLedgerDir }).gate.route,
      "FAST_TRACK_OWNER_APPROVAL_LOCKED"
    );
    assert.equal(
      runDecisionGate(makeValidS(), { jevBin: "/nonexistent/jev", appendLogDir: sLedgerDir }).gate.route,
      "DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED"
    );

    // 정상 별칭 단일 제공({ number, sha })은 기존대로 허용 및 캐시 적중
    const validAliasH = makeValidH({
      heteroAudit: {
        ...makeValidH().heteroAudit,
        auditedPrs: [{ number: 951, sha: fixedSha }],
      },
    });
    assert.equal(
      runDecisionGate(validAliasH, { jevBin: "/nonexistent/jev" }).gate.route,
      "FAST_TRACK_OWNER_APPROVAL_LOCKED"
    );
    assert.equal(
      runDecisionGate(validAliasH, { jevBin: "/nonexistent/jev", ledgerPath: hLedgerDir }).gate.route,
      "CACHED_ADVISORY_LOCKED"
    );

    // R4 Major 2 · Minor 1 4대 반례: 이종(H)·동일 가문(S)·원장 캐시·options 경유 모두 예외 없이 거부
    const buildCounterexamples = (prNum) => [
      {
        label: "headSha/sha 별칭 충돌",
        auditPatch: { auditedPrs: [{ prNumber: prNum, headSha: fixedSha, sha: "abcd1234" }] },
      },
      {
        label: "prNumber/number 별칭 충돌",
        auditPatch: { auditedPrs: [{ prNumber: prNum, number: prNum + 1, headSha: fixedSha }] },
      },
      {
        label: "배열 PR 번호([prNum]) 강제 변환 차단",
        auditPatch: { auditedPrs: [{ prNumber: [prNum], headSha: fixedSha }] },
      },
      {
        label: "비원시 단일 prNumber={toString:1} 예외 없이 차단",
        auditPatch: {
          prNumber: { toString: 1 },
          auditedPrs: [{ prNumber: prNum, headSha: fixedSha }],
        },
      },
      {
        label: "patchId/patch_id 별칭 충돌",
        auditPatch: {
          auditedPrs: [
            { prNumber: prNum, headSha: fixedSha, patchId: "patch_aaa1111", patch_id: "patch_bbb2222" },
          ],
        },
      },
    ];

    for (const tc of buildCounterexamples(951)) {
      const badAuditH = { ...makeValidH().heteroAudit, ...tc.auditPatch };
      const pktH = makeValidH({ heteroAudit: badAuditH });
      assert.doesNotThrow(() => {
        assert.equal(findCachedAdvisoryDecision(pktH, hLedgerDir), null, `H cache(${tc.label}) 미스 필수`);
        assert.equal(
          runDecisionGate(pktH, { jevBin: "/nonexistent/jev" }).gate.route,
          "RUN_ADVISORY_PANEL_LOCKED",
          `H direct(${tc.label}) 패널 필수`
        );
        assert.equal(
          runDecisionGate(pktH, { jevBin: "/nonexistent/jev", ledgerPath: hLedgerDir }).gate.route,
          "RUN_ADVISORY_PANEL_LOCKED",
          `H ledger(${tc.label}) 패널 필수`
        );
        assert.equal(
          runDecisionGate(makeValidH(), {
            jevBin: "/nonexistent/jev",
            ledgerPath: hLedgerDir,
            heteroAudit: badAuditH,
          }).gate.route,
          "RUN_ADVISORY_PANEL_LOCKED",
          `H options(${tc.label}) 패널 필수`
        );
      }, `H(${tc.label}) 예외 미발생 필수`);
    }

    for (const tc of buildCounterexamples(960)) {
      const badAuditS = { ...makeValidS().sameFamilyAudit, ...tc.auditPatch };
      const pktS = makeValidS({ sameFamilyAudit: badAuditS });
      assert.doesNotThrow(() => {
        assert.equal(findCachedAdvisoryDecision(pktS, sLedgerDir), null, `S cache(${tc.label}) 미스 필수`);
        assert.equal(
          runDecisionGate(pktS, { jevBin: "/nonexistent/jev" }).gate.route,
          "RUN_ADVISORY_PANEL_LOCKED",
          `S direct(${tc.label}) 패널 필수`
        );
        assert.equal(
          runDecisionGate(pktS, { jevBin: "/nonexistent/jev", ledgerPath: sLedgerDir }).gate.route,
          "RUN_ADVISORY_PANEL_LOCKED",
          `S ledger(${tc.label}) 패널 필수`
        );
        assert.equal(
          runDecisionGate(makeValidS(), {
            jevBin: "/nonexistent/jev",
            ledgerPath: sLedgerDir,
            sameFamilyAudit: badAuditS,
          }).gate.route,
          "RUN_ADVISORY_PANEL_LOCKED",
          `S options(${tc.label}) 패널 필수`
        );
      }, `S(${tc.label}) 예외 미발생 필수`);
    }

    // 최상위 inputState에 손상된 PR 번호({toString:1}, [951])를 넣어도 TypeError 없이 안전 차단
    for (const badTopPr of [{ toString: 1 }, [951]]) {
      assert.doesNotThrow(() => {
        const res = runDecisionGate(makeValidH({ prNumber: badTopPr }), { jevBin: "/nonexistent/jev" });
        assert.equal(res.ok, false);
        assert.equal(res.gate.route, "ERROR_FALLBACK_MANUAL");
      });
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("32. [PR #47 R5 감사 Major 1~3 회귀] 감사 증거 문자열 PR 번호 거부, prNumbers 손상 시 스택 축소 차단(invalid:true), 손상 최신 분열 행의 과거 캐시 재적중 차단을 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "decision-gate-pr47-r6-"));
  const fixedSha = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";

  const makeValidH = (overrides = {}) => ({
    caseId: "pr47-r6-h-pr951",
    project: "krdn/gon-orca-bots",
    advisoryOnly: true,
    prNumber: 951,
    headSha: fixedSha,
    riskClass: "standard",
    files: ["docs/README.md"],
    independentHeteroAuditPassed: true,
    sameFamilyFallback: false,
    destructiveMigration: false,
    multiPrStackConflict: false,
    auditDisagreement: false,
    heteroAudit: {
      reviewerFamily: "openai",
      verdict: "PASS",
      blocker: 0,
      major: 0,
      auditedHeadSha: fixedSha,
      citationVerified: true,
      evidenceCitation: { verified: true, missingFields: [] },
    },
    ...overrides,
  });

  const makeValidS = (overrides = {}) => ({
    caseId: "pr47-r6-s-pr960",
    project: "krdn/gon-stock03",
    advisoryOnly: true,
    prNumber: 960,
    headSha: fixedSha,
    files: ["docs/STATE.md"],
    sameFamilyFallback: true,
    sameFamilyAuditPassed: true,
    destructiveMigration: false,
    multiPrStackConflict: false,
    auditDisagreement: false,
    sameFamilyAudit: {
      reviewerFamily: "google",
      authorModel: "antigravity|gemini-4-neon-xhigh",
      reviewerModel: "gemini-4-carbon-high",
      verdict: "PASS",
      blocker: 0,
      major: 0,
      auditedHeadSha: fixedSha,
      citationVerified: true,
      evidenceCitation: { verified: true, missingFields: [] },
    },
    ...overrides,
  });

  try {
    const hLedgerDir = path.join(tmpDir, "h-ledger");
    const sLedgerDir = path.join(tmpDir, "s-ledger");

    assert.equal(
      runDecisionGate(makeValidH(), { jevBin: "/nonexistent/jev", appendLogDir: hLedgerDir }).gate.route,
      "FAST_TRACK_OWNER_APPROVAL_LOCKED"
    );
    assert.equal(
      runDecisionGate(makeValidS(), { jevBin: "/nonexistent/jev", appendLogDir: sLedgerDir }).gate.route,
      "DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED"
    );

    // ── R5 Major 1: 감사 증거(heteroAudit/sameFamilyAudit)의 숫자 문자열 PR 번호 및 정수+문자열 혼합 전면 거부 ──
    const stringPrCases = (prNum) => [
      { label: "auditedPrs prNumber 문자열", patch: { auditedPrs: [{ prNumber: String(prNum), headSha: fixedSha }] } },
      { label: "auditedPrs 공백 포함 문자열", patch: { auditedPrs: [{ prNumber: ` ${prNum} `, headSha: fixedSha }] } },
      { label: "auditedPrs number 문자열", patch: { auditedPrs: [{ number: String(prNum), sha: fixedSha }] } },
      { label: "정수 prNumber + 문자열 pr 혼합", patch: { auditedPrs: [{ prNumber: prNum, pr: String(prNum), headSha: fixedSha }] } },
      { label: "단일 audit.prNumber 문자열", patch: { prNumber: String(prNum) } },
    ];
    for (const tc of stringPrCases(951)) {
      const badAuditH = { ...makeValidH().heteroAudit, ...tc.patch };
      const pktH = makeValidH({ heteroAudit: badAuditH });
      assert.equal(findCachedAdvisoryDecision(pktH, hLedgerDir), null, `R5 M1 H cache(${tc.label}) 미스 필수`);
      assert.equal(
        runDecisionGate(pktH, { jevBin: "/nonexistent/jev" }).gate.route,
        "RUN_ADVISORY_PANEL_LOCKED",
        `R5 M1 H direct(${tc.label}) 패널 필수`
      );
      assert.equal(
        runDecisionGate(pktH, { jevBin: "/nonexistent/jev", ledgerPath: hLedgerDir }).gate.route,
        "RUN_ADVISORY_PANEL_LOCKED",
        `R5 M1 H ledger(${tc.label}) 패널 필수`
      );
      assert.equal(
        runDecisionGate(makeValidH(), {
          jevBin: "/nonexistent/jev",
          ledgerPath: hLedgerDir,
          heteroAudit: badAuditH,
        }).gate.route,
        "RUN_ADVISORY_PANEL_LOCKED",
        `R5 M1 H options(${tc.label}) 패널 필수`
      );
    }
    for (const tc of stringPrCases(960)) {
      const badAuditS = { ...makeValidS().sameFamilyAudit, ...tc.patch };
      const pktS = makeValidS({ sameFamilyAudit: badAuditS });
      assert.equal(findCachedAdvisoryDecision(pktS, sLedgerDir), null, `R5 M1 S cache(${tc.label}) 미스 필수`);
      assert.equal(
        runDecisionGate(pktS, { jevBin: "/nonexistent/jev" }).gate.route,
        "RUN_ADVISORY_PANEL_LOCKED",
        `R5 M1 S direct(${tc.label}) 패널 필수`
      );
      assert.equal(
        runDecisionGate(pktS, { jevBin: "/nonexistent/jev", ledgerPath: sLedgerDir }).gate.route,
        "RUN_ADVISORY_PANEL_LOCKED",
        `R5 M1 S ledger(${tc.label}) 패널 필수`
      );
    }

    // ── R5 Major 2: prNumbers에 손상 항목([952] 등) 포함 시 단일 PR 축소 차단(전체 참조 invalid:true) ──
    const corruptStackH = makeValidH({
      prNumber: undefined,
      headSha: undefined,
      prNumbers: [951, [952]],
      headShas: { "951": fixedSha, "952": "abcdef1234" },
    });
    const normH = normalizeAdvisoryPrRefs(corruptStackH);
    assert.equal(normH.invalid, true);
    assert.deepEqual(normH.entries, []);
    assert.equal(findCachedAdvisoryDecision(corruptStackH, hLedgerDir), null);
    const gateStackHNoLedger = runDecisionGate(corruptStackH, { jevBin: "/nonexistent/jev" });
    assert.notEqual(gateStackHNoLedger.gate.route, "FAST_TRACK_OWNER_APPROVAL_LOCKED");
    assert.notEqual(gateStackHNoLedger.gate.route, "CACHED_ADVISORY_LOCKED");
    const gateStackHWithLedger = runDecisionGate(corruptStackH, {
      jevBin: "/nonexistent/jev",
      ledgerPath: hLedgerDir,
    });
    assert.notEqual(gateStackHWithLedger.gate.route, "FAST_TRACK_OWNER_APPROVAL_LOCKED");
    assert.notEqual(gateStackHWithLedger.gate.route, "CACHED_ADVISORY_LOCKED");

    const corruptStackS = makeValidS({
      prNumber: undefined,
      headSha: undefined,
      prNumbers: [960, [961]],
      headShas: { "960": fixedSha, "961": "abcdef1234" },
    });
    const normS = normalizeAdvisoryPrRefs(corruptStackS);
    assert.equal(normS.invalid, true);
    assert.deepEqual(normS.entries, []);
    assert.equal(findCachedAdvisoryDecision(corruptStackS, sLedgerDir), null);
    const gateStackSWithLedger = runDecisionGate(corruptStackS, {
      jevBin: "/nonexistent/jev",
      ledgerPath: sLedgerDir,
    });
    assert.notEqual(gateStackSWithLedger.gate.route, "DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED");
    assert.notEqual(gateStackSWithLedger.gate.route, "CACHED_ADVISORY_LOCKED");

    // ── R5 Major 3: 최신 분열 행에 별칭 충돌(sha:"abcd1234")·손상이 있어도 과거 직행 행 재적중 차단 ──
    // 타 PR(888)·타 프로젝트 손상 행은 무관하므로 정상 PR 951 캐시를 유지해야 함
    await appendDecisionLog(
      hLedgerDir,
      {
        caseId: "other-pr888-corrupt-row",
        project: "krdn/gon-orca-bots",
        advisoryOnly: true,
        prNumber: 888,
        headSha: fixedSha,
        sha: "abcd1234",
        stage3: { verdict: "ESCALATE_OWNER_SPLIT", consensus: "DISAGREE_2" },
      },
      new Date("2026-12-31T02:00:00Z")
    );
    await appendDecisionLog(
      hLedgerDir,
      {
        caseId: "other-repo-pr951-corrupt-row",
        project: "krdn/other-repo",
        advisoryOnly: true,
        prNumber: 951,
        headSha: fixedSha,
        sha: "abcd1234",
        stage3: { verdict: "ESCALATE_OWNER_SPLIT", consensus: "DISAGREE_2" },
      },
      new Date("2026-12-31T02:01:00Z")
    );
    assert.equal(
      findCachedAdvisoryDecision(makeValidH(), hLedgerDir)?.cachedFromRoute,
      "FAST_TRACK_OWNER_APPROVAL_LOCKED",
      "무관한 타 PR·타 저장소 손상 행은 정상 PR 951 캐시에 영향을 주지 않아야 함"
    );

    // 같은 프로젝트·같은 PR 951의 최신 분열 행에 sha:"abcd1234" 별칭 충돌 추가 -> 과거 직행 행 재적중 즉시 차단(null)
    await appendDecisionLog(
      hLedgerDir,
      {
        caseId: "pr47-r6-h-pr951-split-corrupt-sha",
        project: "krdn/gon-orca-bots",
        advisoryOnly: true,
        prNumber: 951,
        headSha: fixedSha,
        sha: "abcd1234",
        stage3: { verdict: "ESCALATE_OWNER_SPLIT", consensus: "DISAGREE_2" },
      },
      new Date("2026-12-31T02:02:00Z")
    );
    assert.equal(findCachedAdvisoryDecision(makeValidH(), hLedgerDir), null);
    assert.notEqual(
      runDecisionGate(makeValidH(), { jevBin: "/nonexistent/jev", ledgerPath: hLedgerDir }).gate.route,
      "CACHED_ADVISORY_LOCKED"
    );

    // S 경로에서도 동일하게 최신 PR 960 분열+별칭 충돌 행이 과거 S 직행 행 재적중을 차단해야 함
    await appendDecisionLog(
      sLedgerDir,
      {
        caseId: "pr47-r6-s-pr960-split-corrupt-sha",
        project: "krdn/gon-stock03",
        advisoryOnly: true,
        prNumber: 960,
        headSha: fixedSha,
        sha: "abcd1234",
        stage3: { verdict: "ESCALATE_OWNER_SPLIT", consensus: "DISAGREE_2" },
      },
      new Date("2026-12-31T02:03:00Z")
    );
    assert.equal(findCachedAdvisoryDecision(makeValidS(), sLedgerDir), null);
    assert.notEqual(
      runDecisionGate(makeValidS(), { jevBin: "/nonexistent/jev", ledgerPath: sLedgerDir }).gate.route,
      "CACHED_ADVISORY_LOCKED"
    );

    // 동일 프로젝트의 PR 번호 판별 불가 손상 행(prNumber:{toString:1})도 과거 캐시 재적중을 즉시 차단해야 함
    const unparseableLedgerDir = path.join(tmpDir, "unparseable-pr-ledger");
    assert.equal(
      runDecisionGate(makeValidH(), { jevBin: "/nonexistent/jev", appendLogDir: unparseableLedgerDir }).gate.route,
      "FAST_TRACK_OWNER_APPROVAL_LOCKED"
    );
    await appendDecisionLog(
      unparseableLedgerDir,
      {
        caseId: "pr47-r6-unparseable-pr",
        project: "krdn/gon-orca-bots",
        advisoryOnly: true,
        prNumber: { toString: 1 },
        headSha: fixedSha,
        stage3: { verdict: "ESCALATE_OWNER_SPLIT", consensus: "DISAGREE_2" },
      },
      new Date("2026-12-31T02:04:00Z")
    );
    assert.equal(findCachedAdvisoryDecision(makeValidH(), unparseableLedgerDir), null);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
