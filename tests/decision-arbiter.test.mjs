import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { appendDecisionLog, evaluatePanel, maxTier } from "../src/arbiter-eval.mjs";
import { buildDecisionPayload, decideGate, runDecisionGate } from "../src/decision-gate.mjs";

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

test("4. 정책 선호·설계 트레이드오프면 RUN_BLIND_PANEL(Argon + Astra 2인 패널)을 배정한다", () => {
  const res = decideGate(makeGateAnswers());
  assert.equal(res.route, "RUN_BLIND_PANEL");
  assert.equal(res.tier, "TIER_1");
  assert.equal(res.runBlindPanel, true);
  assert.equal(res.panels.panelistA.model, "gemini-4-argon-high");
  assert.equal(res.panels.panelistB.model, "gpt-6.2-astra");
  assert.equal(res.panels.panelistB.fallbackModel, "gpt-6.2-sol");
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
    panelA: makePanel("opus-5.5", { recommended_tier: "TIER_0", evidence_gaps: [] }),
    panelB: makePanel("astra-6.2", { recommended_tier: "TIER_0", evidence_gaps: [] }),
    mode: "shadow",
  });
  assert.equal(verdict.verdict, "RECOMMEND_TO_OWNER");
  assert.equal(verdict.autoApproved, false);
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
        panelA: makePanel("argon-4", { recommended_tier: "TIER_0" }),
        panelB: makePanel("astra-6.2", { recommended_tier: "TIER_0" }),
        // @ts-expect-error 잘못된 mode 검증
        mode: "shadow_typo",
      }),
    /유효하지 않은 mode/
  );
  assert.throws(
    () =>
      evaluatePanel({
        gateTier: "TIER_0",
        panelA: makePanel("argon-4", { recommended_tier: "TIER_0" }),
        panelB: makePanel("argon-4", { recommended_tier: "TIER_0" }),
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

test("8. tier0_auto 모드에서 TIER_0 만장일치 + 근거 공백 0건이면 AUTO_APPROVE_TIER_0을 반환한다", () => {
  const verdict = evaluatePanel({
    gateTier: "TIER_0",
    panelA: makePanel("opus-5.5", { recommended_tier: "TIER_0", evidence_gaps: [] }),
    panelB: makePanel("astra-6.2", { recommended_tier: "TIER_0", evidence_gaps: [] }),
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
    panelA: makePanel("opus-5.5", { recommended_tier: "TIER_2" }),
    panelB: makePanel("astra-6.2", { recommended_tier: "TIER_0" }),
    mode: "tier0_auto",
  });
  assert.equal(verdict.verdict, "LOCK_OWNER_APPROVAL_ONLY");
  assert.equal(verdict.autoApproved, false);
});

test("10. 패널 불일치 시 3차 워커 없이 즉시 ESCALATE_OWNER_SPLIT(DISAGREE_2)로 소유자에게 회부한다", () => {
  const needOwner = evaluatePanel({
    gateTier: "TIER_1",
    panelA: makePanel("argon-4", { choice: "opt1" }),
    panelB: makePanel("astra-6.2", { choice: "opt2" }),
    mode: "tier0_auto",
  });
  assert.equal(needOwner.verdict, "ESCALATE_OWNER_SPLIT");
  assert.equal(needOwner.consensus, "DISAGREE_2");
  assert.equal(needOwner.needsTiebreaker, false);
  assert.equal(needOwner.requiresUserApproval, true);
  assert.equal(needOwner.recommendedChoice, null);
  assert.equal(needOwner.counterarguments.length, 2);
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
  assert.equal(gate.panels.panelistA.model, "gemini-4-argon-high");

  const verdict = evaluatePanel({
    gateTier: "TIER_2",
    panelA: makePanel("opus-5.5", { choice: "opt1", recommended_tier: "TIER_1" }),
    panelB: makePanel("astra-6.2", { choice: "opt1", recommended_tier: "TIER_1" }),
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
        panelA: makePanel("argon-4", { recommended_tier: "TIER_0" }),
        panelB: makePanel("astra-6.2", { recommended_tier: "TIER_0" }),
        // @ts-expect-error 잘못된 mode 검증
        mode: "shadow_typo",
      }),
    /유효하지 않은 mode/
  );
  assert.throws(
    () =>
      evaluatePanel({
        gateTier: "TIER_0",
        panelA: makePanel("argon-4", { recommended_tier: "TIER_0" }),
        panelB: makePanel("argon-4", { recommended_tier: "TIER_0" }),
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
