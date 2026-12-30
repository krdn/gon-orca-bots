import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { appendDecisionLog, evaluatePanel, extractDecisionLogMeta, maxTier } from "../src/arbiter-eval.mjs";
import {
  buildDecisionPayload,
  buildPanelModelCliArgs,
  decideGate,
  deriveRiskClassFromFiles,
  evaluateAdvisoryFastTrackEligibility,
  PANEL_PROFILES,
  QUESTIONS,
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
