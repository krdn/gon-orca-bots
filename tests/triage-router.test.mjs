import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test, { after } from "node:test";
import { fileURLToPath } from "node:url";

// 개발 장비 실제 ~/.local/state/gon-orca-bots/model-advisor 및 실시간 agy 프로브로부터
// 기존 정적 라우터 단위·CLI 테스트를 완전 격리한다(m-3).
const PREV_GON_ORCA_BOTS_HOME = process.env.GON_ORCA_BOTS_HOME;
const ISOLATED_ADVISOR_HOME = mkdtempSync(path.join(os.tmpdir(), "triage-router-test-home-"));
process.env.GON_ORCA_BOTS_HOME = ISOLATED_ADVISOR_HOME;
after(() => {
  if (PREV_GON_ORCA_BOTS_HOME === undefined) {
    delete process.env.GON_ORCA_BOTS_HOME;
  } else {
    process.env.GON_ORCA_BOTS_HOME = PREV_GON_ORCA_BOTS_HOME;
  }
  rmSync(ISOLATED_ADVISOR_HOME, { recursive: true, force: true });
});
import { PURE_DOC_ALLOW_PATTERN as SCORER_PURE_DOC_ALLOW_PATTERN } from "../examples/rsi/pilot-web-profile/eval/score-routing.mjs";
import { scanProjectDirectory } from "../src/project-registry.mjs";
import {
  BUILTIN_PROFILES,
  BUNDLED_STANDARD_WEB_DOCKER_STATUS,
  EMBEDDED_STANDARD_WEB_DOCKER_PROFILE,
  MAX_TRIAGE_FILES,
  MAX_TRIAGE_PATH_LENGTH,
  PURE_DOC_ALLOW_PATTERN,
  applyModelAdvisorReviewOverlay,
  buildJevPayload,
  buildQuestions,
  buildWorkerModelCliArgs,
  classifyExecutionTrust,
  classifyFilesByPath,
  decideRoute,
  detectAuthorModelFamily,
  detectGeminiSubmodel,
  extractAuthorAgentFromState,
  isAntigravityXHighSuffixModel,
  isOrchestratorModel,
  loadBundledStandardWebDockerProfile,
  loadProfile,
  parseCliArgs,
  resolveCrossReviewer,
  runTriage,
} from "../src/triage-router.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

/**
 * 테스트용 Jev 응답 객체를 조립하는 헬퍼.
 * @param {object} overrides - 덮어쓸 필드
 * @returns {Record<string, any>}
 */
function makeAnswers(overrides = {}) {
  return {
    work_stage: { choice: "feature_impl" },
    risk_domain: { choice: "backend_general" },
    touches_hard_gate: { noul: 0.05 },
    needs_argon_design_audit: { noul: 0.1 },
    ci_is_infra_or_flaky: { noul: 0.05 },
    ...overrides,
  };
}

test("1. Hard Gate 확률 >= 0.7 이면 BLOCK_REQUIRE_USER_APPROVAL로 차단한다", () => {
  const decision = decideRoute(
    makeAnswers({
      risk_domain: { choice: "kis_order_ledger" },
      touches_hard_gate: { noul: 0.91 },
    })
  );
  assert.equal(decision.action, "BLOCK_REQUIRE_USER_APPROVAL");
  assert.equal(decision.requiresUserApproval, true);
  assert.equal(decision.worktreeMode, "none");
  assert.equal(decision.primaryWorker, null);
  assert.equal(decision.reviewWorker, null);
  assert.equal(decision.secondaryReviewWorker, null);
  assert.equal(decision.fallbackReviewWorker, null);
  assert.equal(decision.singleKisSessionLock, true);
});

test("2. Hard Gate 확률이 0.3-0.7 중간 구간이면 ASK_USER_CLARIFICATION을 반환한다", () => {
  const decision = decideRoute(
    makeAnswers({
      touches_hard_gate: { noul: 0.5 },
    })
  );
  assert.equal(decision.action, "ASK_USER_CLARIFICATION");
  assert.equal(decision.requiresUserApproval, true);
  assert.equal(decision.worktreeMode, "none");
  assert.equal(decision.primaryWorker, null);
  assert.equal(decision.secondaryReviewWorker, null);
});

test("3. bug_ci_debug + ci_is_infra_or_flaky >= 0.7 이면 INSPECT_AND_RERUN_CI와 Hydrogen 경량 워커를 반환한다", () => {
  const decision = decideRoute(
    makeAnswers({
      work_stage: { choice: "bug_ci_debug" },
      ci_is_infra_or_flaky: { noul: 0.85 },
    })
  );
  assert.equal(decision.action, "INSPECT_AND_RERUN_CI");
  assert.equal(decision.requiresUserApproval, false);
  assert.equal(decision.worktreeMode, "none");
  assert.deepEqual(decision.primaryWorker, {
    agent: "antigravity",
    model: "gemini-4-hydrogen-medium",
    effort: "medium",
    cliArgs: ["--model", "gemini-4-hydrogen-medium", "--effort", "medium"],
  });
  assert.equal(decision.reviewWorker, null);
  assert.equal(decision.secondaryReviewWorker, null);
  assert.equal(decision.fallbackReviewWorker, null);
});

test("4. kis_order_ledger + needs_argon_design_audit >= 0.7 이면 Carbon 구현, 로컬 Claude Opus 5.5 리뷰·Gemini 폴백과 단일 KIS 잠금을 설정한다", () => {
  const decision = decideRoute(
    makeAnswers({
      work_stage: { choice: "feature_impl" },
      risk_domain: { choice: "kis_order_ledger" },
      needs_argon_design_audit: { noul: 0.88 },
    })
  );
  assert.equal(decision.action, "DISPATCH_ISOLATED_WORKER");
  assert.equal(decision.targetBot, "bot:dev-core");
  assert.equal(decision.reviewBot, "bot:dev-reviewer");
  assert.equal(decision.worktreeMode, "new-child");
  assert.deepEqual(decision.primaryWorker, {
    agent: "antigravity",
    model: "gemini-4-carbon-high",
    effort: "high",
    cliArgs: ["--model", "gemini-4-carbon-high", "--effort", "high"],
  });
  assert.deepEqual(decision.reviewWorker, {
    agent: "codex",
    model: "gpt-6.3-astra",
    effort: "high",
    sameFamilyFallback: false,
    allowedPlanTypes: ["plus", "pro"],
    minCodexWeeklyFraction: 0.2,
    minCodex5hFraction: 0.2,
    nonProMaxEffort: "high",
    allow3pSonnet: false,
    cliArgs: ["--model", "gpt-6.3-astra", "--effort", "high"],
  });
  assert.deepEqual(decision.secondaryReviewWorker, {
    agent: "antigravity",
    model: "claude-opus-5-5-high",
    effort: "high",
    sameFamilyFallback: false,
    quotaBucket: "3p-weekly",
    max3pModel: "claude-opus-5-5-high",
    allow3pSonnet: false,
    useG1Credits: false,
    settings: { useG1Credits: false },
    blockOnSubscriptionError: true,
    cliArgs: [
      "--model",
      "claude-opus-5-5-high",
      "--effort",
      "high",
      "--settings",
      '{"useG1Credits":false}',
    ],
  });
  assert.deepEqual(decision.fallbackReviewWorker, {
    agent: "antigravity",
    model: "gemini-4-neon-xhigh",
    effort: "xhigh",
    sameFamilyFallback: true,
    requiresTrackAOnFallback: true,
    requiresOwnerConfirmationOnFallback: true,
  });
  assert.notEqual(decision.fallbackReviewWorker.model, decision.primaryWorker.model);
  assert.equal(decision.argonDesignAudit, true);
  assert.equal(decision.singleKisSessionLock, true);
  assert.equal(decision.exclusiveLockPath, "/tmp/gon-stock03-kis.lock");
});

test("5. kis_order_ledger + planning_design 이면 Carbon 주 설계에 Codex GPT-6.3-Astra · 무료 3P Claude Opus 5.5 이종 가문 교차 리뷰로 자기 리뷰를 방지한다", () => {
  const decision = decideRoute(
    makeAnswers({
      work_stage: { choice: "planning_design" },
      risk_domain: { choice: "kis_order_ledger" },
      needs_argon_design_audit: { noul: 0.8 },
    })
  );
  assert.equal(decision.action, "DISPATCH_ISOLATED_WORKER");
  assert.equal(decision.targetBot, "bot:dev-core");
  assert.equal(decision.reviewBot, "bot:dev-reviewer");
  assert.deepEqual(decision.primaryWorker, {
    agent: "antigravity",
    model: "gemini-4-carbon-high",
    effort: "high",
    cliArgs: ["--model", "gemini-4-carbon-high", "--effort", "high"],
  });
  assert.deepEqual(decision.reviewWorker, {
    agent: "codex",
    model: "gpt-6.3-astra",
    effort: "high",
    sameFamilyFallback: false,
    allowedPlanTypes: ["plus", "pro"],
    minCodexWeeklyFraction: 0.2,
    minCodex5hFraction: 0.2,
    nonProMaxEffort: "high",
    allow3pSonnet: false,
    cliArgs: ["--model", "gpt-6.3-astra", "--effort", "high"],
  });
  assert.deepEqual(decision.secondaryReviewWorker, {
    agent: "antigravity",
    model: "claude-opus-5-5-high",
    effort: "high",
    sameFamilyFallback: false,
    quotaBucket: "3p-weekly",
    max3pModel: "claude-opus-5-5-high",
    allow3pSonnet: false,
    useG1Credits: false,
    settings: { useG1Credits: false },
    blockOnSubscriptionError: true,
    cliArgs: [
      "--model",
      "claude-opus-5-5-high",
      "--effort",
      "high",
      "--settings",
      '{"useG1Credits":false}',
    ],
  });
  assert.deepEqual(decision.fallbackReviewWorker, {
    agent: "antigravity",
    model: "gemini-4-neon-xhigh",
    effort: "xhigh",
    sameFamilyFallback: true,
    requiresTrackAOnFallback: true,
    requiresOwnerConfirmationOnFallback: true,
  });
  assert.notEqual(decision.fallbackReviewWorker.model, decision.primaryWorker.model);
  assert.equal(decision.primaryWorker.model.includes("gemini"), true);
  assert.equal(decision.reviewWorker.model.includes("astra"), true);
});

test("6. ui_ux_frontend 이면 단독 Gemini 4 Neon High 구현, Codex GPT-6.3-Astra · 무료 3P Claude Opus 5.5 이종 교차 리뷰·Carbon High 폴백, Orca 브라우저 사용을 활성화한다", () => {
  const decision = decideRoute(
    makeAnswers({
      work_stage: { choice: "feature_impl" },
      risk_domain: { choice: "ui_ux_frontend" },
    })
  );
  assert.equal(decision.action, "DISPATCH_ISOLATED_WORKER");
  assert.equal(decision.targetBot, "bot:dev-core");
  assert.equal(decision.reviewBot, "bot:dev-reviewer");
  assert.deepEqual(decision.primaryWorker, {
    agent: "antigravity",
    model: "gemini-4-neon-high",
    effort: "high",
    cliArgs: ["--model", "gemini-4-neon-high", "--effort", "high"],
  });
  assert.deepEqual(decision.reviewWorker, {
    agent: "codex",
    model: "gpt-6.3-astra",
    effort: "high",
    sameFamilyFallback: false,
    allowedPlanTypes: ["plus", "pro"],
    minCodexWeeklyFraction: 0.2,
    minCodex5hFraction: 0.2,
    nonProMaxEffort: "high",
    allow3pSonnet: false,
    cliArgs: ["--model", "gpt-6.3-astra", "--effort", "high"],
  });
  assert.deepEqual(decision.secondaryReviewWorker, {
    agent: "antigravity",
    model: "claude-opus-5-5-high",
    effort: "high",
    sameFamilyFallback: false,
    quotaBucket: "3p-weekly",
    max3pModel: "claude-opus-5-5-high",
    allow3pSonnet: false,
    useG1Credits: false,
    settings: { useG1Credits: false },
    blockOnSubscriptionError: true,
    cliArgs: [
      "--model",
      "claude-opus-5-5-high",
      "--effort",
      "high",
      "--settings",
      '{"useG1Credits":false}',
    ],
  });
  assert.deepEqual(decision.fallbackReviewWorker, {
    agent: "antigravity",
    model: "gemini-4-carbon-high",
    effort: "high",
    sameFamilyFallback: true,
    requiresTrackAOnFallback: true,
    requiresOwnerConfirmationOnFallback: true,
  });
  assert.notEqual(decision.fallbackReviewWorker.model, decision.primaryWorker.model);
  assert.equal(
    decision.reason,
    "UI/UX 화면 작업으로 Gemini 4 Neon High 구현·Orca 브라우저 실측과 Codex GPT-6.3-Astra 이종 가문 교차 리뷰 배정"
  );
  assert.equal(decision.useOrcaBrowser, true);
  assert.equal(decision.singleKisSessionLock, false);
});

test("7. docs_chore + 낮은 설계 감사 확률(needs_argon_design_audit < 0.7)이면 DISPATCH_LIGHTWEIGHT로 dev-core와 Hydrogen 경량 워커를 배정한다", () => {
  const decision = decideRoute(
    makeAnswers({
      work_stage: { choice: "maintenance_ops" },
      risk_domain: { choice: "docs_chore" },
      needs_argon_design_audit: { noul: 0.1 },
    })
  );
  assert.equal(decision.action, "DISPATCH_LIGHTWEIGHT");
  assert.equal(decision.targetBot, "bot:dev-core");
  assert.equal(decision.worktreeMode, "new-child");
  assert.deepEqual(decision.primaryWorker, {
    agent: "antigravity",
    model: "gemini-4-hydrogen-medium",
    effort: "medium",
    cliArgs: ["--model", "gemini-4-hydrogen-medium", "--effort", "medium"],
  });
  assert.equal(decision.reviewWorker, null);
  assert.equal(decision.secondaryReviewWorker, null);
  assert.equal(decision.fallbackReviewWorker, null);
});

test("8. runTriage에 존재하지 않는 바이너리를 넘기면 fail-closed ERROR_FALLBACK_MANUAL을 반환한다", () => {
  const payload = buildJevPayload({
    title: "테스트 입력",
    emptyStr: "   ",
    emptyArr: [],
    nullVal: null,
  });
  assert.deepEqual(payload.state, { title: "테스트 입력" });

  const result = runTriage(
    { title: "테스트 요청" },
    { jevBin: "/nonexistent/path/to/jev-missing" }
  );
  assert.equal(result.ok, false);
  assert.equal(result.decision.action, "ERROR_FALLBACK_MANUAL");
  assert.equal(result.decision.requiresUserApproval, true);
  assert.equal(result.decision.secondaryReviewWorker, null);
});

test("9. resolveCrossReviewer는 1순위 Codex gpt-6.3-astra·2순위 무료 3P Opus(useG1Credits:false)·3순위 서브모델 반전 Gemini 폴백과 Claude/Codex 작성물 Gemini 반전 감사를 대칭 반환하고 KIS 도메인은 CI 인프라 생략을 금지한다", () => {
  const expectedSecondary3pOpus = {
    agent: "antigravity",
    model: "claude-opus-5-5-high",
    effort: "high",
    sameFamilyFallback: false,
    quotaBucket: "3p-weekly",
    max3pModel: "claude-opus-5-5-high",
    allow3pSonnet: false,
    useG1Credits: false,
    settings: { useG1Credits: false },
    blockOnSubscriptionError: true,
    cliArgs: [
      "--model",
      "claude-opus-5-5-high",
      "--effort",
      "high",
      "--settings",
      '{"useG1Credits":false}',
    ],
  };

  // 고위험 Carbon 작성물 -> 1순위 Codex gpt-6.3-astra(high), 2순위 무료 3P Opus(useG1Credits:false), 3순위 Neon XHigh 반전 + Track A/소유자 확인 가드
  const forGeminiCarbonHigh = resolveCrossReviewer("antigravity|gemini-4-carbon-high");
  assert.deepEqual(forGeminiCarbonHigh, {
    agent: "codex",
    model: "gpt-6.3-astra",
    fallbackModel: "gemini-4-neon-xhigh",
    effort: "high",
    sameFamilyFallback: false,
    allowedPlanTypes: ["plus", "pro"],
    minCodexWeeklyFraction: 0.2,
    minCodex5hFraction: 0.2,
    nonProMaxEffort: "high",
    allow3pSonnet: false,
    cliArgs: ["--model", "gpt-6.3-astra", "--effort", "high"],
    secondaryReviewWorker: expectedSecondary3pOpus,
    fallbackReviewWorker: {
      agent: "antigravity",
      model: "gemini-4-neon-xhigh",
      effort: "xhigh",
      sameFamilyFallback: true,
      requiresTrackAOnFallback: true,
      requiresOwnerConfirmationOnFallback: true,
    },
  });

  // 고위험 서브모델 미특정 Gemini 작성물 -> 3순위 최후 폴백 Carbon High (Carbon 작성물만 Neon XHigh 반전)
  const forGeminiGenericHigh = resolveCrossReviewer("gemini");
  assert.equal(forGeminiGenericHigh.model, "gpt-6.3-astra");
  assert.equal(forGeminiGenericHigh.fallbackReviewWorker.model, "gemini-4-carbon-high");

  // 고위험 Neon 작성물(예: 대형 설계 Neon XHigh) -> 3순위 폴백은 Carbon High + Track A/소유자 확인 가드
  const forGeminiNeonHigh = resolveCrossReviewer("antigravity|gemini-4-neon-high");
  assert.deepEqual(forGeminiNeonHigh, {
    agent: "codex",
    model: "gpt-6.3-astra",
    fallbackModel: "gemini-4-carbon-high",
    effort: "high",
    sameFamilyFallback: false,
    allowedPlanTypes: ["plus", "pro"],
    minCodexWeeklyFraction: 0.2,
    minCodex5hFraction: 0.2,
    nonProMaxEffort: "high",
    allow3pSonnet: false,
    cliArgs: ["--model", "gpt-6.3-astra", "--effort", "high"],
    secondaryReviewWorker: expectedSecondary3pOpus,
    fallbackReviewWorker: {
      agent: "antigravity",
      model: "gemini-4-carbon-high",
      effort: "high",
      sameFamilyFallback: true,
      requiresTrackAOnFallback: true,
      requiresOwnerConfirmationOnFallback: true,
    },
  });

  // 일반 미특정 Gemini 작성물 -> Sonnet 퇴출, SSOT 3단계 사다리(Codex Astra → 무료 3P Opus → Carbon High)
  const forGeminiStandard = resolveCrossReviewer("gemini", { highRisk: false });
  assert.deepEqual(forGeminiStandard, {
    agent: "codex",
    model: "gpt-6.3-astra",
    fallbackModel: "gemini-4-carbon-high",
    effort: "high",
    sameFamilyFallback: false,
    allowedPlanTypes: ["plus", "pro"],
    minCodexWeeklyFraction: 0.2,
    minCodex5hFraction: 0.2,
    nonProMaxEffort: "high",
    allow3pSonnet: false,
    cliArgs: ["--model", "gpt-6.3-astra", "--effort", "high"],
    secondaryReviewWorker: expectedSecondary3pOpus,
    fallbackReviewWorker: {
      agent: "antigravity",
      model: "gemini-4-carbon-high",
      effort: "high",
      sameFamilyFallback: true,
      requiresTrackAOnFallback: true,
      requiresOwnerConfirmationOnFallback: true,
    },
  });

  const forGeminiCarbonStandard = resolveCrossReviewer("antigravity|gemini-4-carbon-high", {
    highRisk: false,
  });
  assert.deepEqual(forGeminiCarbonStandard.secondaryReviewWorker, expectedSecondary3pOpus);
  assert.deepEqual(forGeminiCarbonStandard.fallbackReviewWorker, {
    agent: "antigravity",
    model: "gemini-4-neon-xhigh",
    effort: "xhigh",
    sameFamilyFallback: true,
    requiresTrackAOnFallback: true,
    requiresOwnerConfirmationOnFallback: true,
  });

  const forClaudeHigh = resolveCrossReviewer("antigravity|claude-opus-5-5-high");
  assert.deepEqual(forClaudeHigh, {
    agent: "antigravity",
    model: "gemini-4-carbon-high",
    fallbackModel: "gemini-4-neon-xhigh",
    effort: "high",
    secondaryReviewWorker: null,
    fallbackReviewWorker: {
      agent: "antigravity",
      model: "gemini-4-neon-xhigh",
      effort: "xhigh",
      sameFamilyFallback: false,
      requiresTrackAOnFallback: true,
    },
  });

  const forClaudeStandard = resolveCrossReviewer("claude-sonnet-5-5-high", { highRisk: false });
  assert.deepEqual(forClaudeStandard, {
    agent: "antigravity",
    model: "gemini-4-neon-high",
    fallbackModel: "gemini-4-hydrogen-high",
    effort: "high",
    secondaryReviewWorker: null,
    fallbackReviewWorker: {
      agent: "antigravity",
      model: "gemini-4-hydrogen-high",
      effort: "high",
      sameFamilyFallback: false,
      requiresTrackAOnFallback: true,
    },
  });

  const forCodexStandard = resolveCrossReviewer("codex|gpt-6.2-sol", { highRisk: false });
  assert.deepEqual(forCodexStandard, forClaudeStandard);

  const kisCi = decideRoute(
    makeAnswers({
      work_stage: { choice: "bug_ci_debug" },
      risk_domain: { choice: "kis_order_ledger" },
      ci_is_infra_or_flaky: { noul: 0.9 },
    })
  );
  assert.equal(kisCi.action, "DISPATCH_ISOLATED_WORKER");
  assert.equal(kisCi.singleKisSessionLock, true);
  assert.equal(kisCi.exclusiveLockPath, "/tmp/gon-stock03-kis.lock");
  assert.equal(kisCi.primaryWorker?.model, "gemini-4-carbon-high");
  assert.deepEqual(kisCi.reviewWorker, {
    agent: "codex",
    model: "gpt-6.3-astra",
    effort: "high",
    sameFamilyFallback: false,
    allowedPlanTypes: ["plus", "pro"],
    minCodexWeeklyFraction: 0.2,
    minCodex5hFraction: 0.2,
    nonProMaxEffort: "high",
    allow3pSonnet: false,
    cliArgs: ["--model", "gpt-6.3-astra", "--effort", "high"],
  });
  assert.deepEqual(kisCi.secondaryReviewWorker, expectedSecondary3pOpus);
  assert.deepEqual(kisCi.fallbackReviewWorker, {
    agent: "antigravity",
    model: "gemini-4-neon-xhigh",
    effort: "xhigh",
    sameFamilyFallback: true,
    requiresTrackAOnFallback: true,
    requiresOwnerConfirmationOnFallback: true,
  });
});

test("10. PR 이벤트 경로 결정론 단락은 Jev 없이도 공급망·보안·문서 경로를 정확히 분기한다", () => {
  assert.equal(classifyFilesByPath([".github/workflows/ci.yml"])?.domain, "backend_general");
  assert.equal(classifyFilesByPath(["package.json"])?.domain, "backend_general");
  assert.equal(classifyFilesByPath(["vite.config.ts"])?.domain, "kis_order_ledger");
  assert.equal(classifyFilesByPath(["docs/STATE.md"])?.domain, "docs_chore");

  const prSecurity = runTriage(
    { event: "pr_opened", files: [{ path: "vite.config.ts" }, { path: "docs/STATE.md" }] },
    { jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  assert.equal(prSecurity.ok, true);
  assert.equal(prSecurity.model, "deterministic-path-router");
  assert.equal(prSecurity.decision.targetBot, "bot:dev-core");
  assert.equal(prSecurity.decision.reviewBot, "bot:dev-reviewer");
  assert.equal(prSecurity.decision.singleKisSessionLock, true);
  assert.equal(prSecurity.decision.exclusiveLockPath, "/tmp/gon-stock03-kis.lock");
  assert.equal(prSecurity.decision.reviewWorker?.agent, "codex");
  assert.equal(prSecurity.decision.reviewWorker?.model, "gpt-6.3-astra");
  assert.deepEqual(prSecurity.decision.secondaryReviewWorker, {
    agent: "antigravity",
    model: "claude-opus-5-5-high",
    effort: "high",
    sameFamilyFallback: false,
    quotaBucket: "3p-weekly",
    max3pModel: "claude-opus-5-5-high",
    allow3pSonnet: false,
    useG1Credits: false,
    settings: { useG1Credits: false },
    blockOnSubscriptionError: true,
    cliArgs: [
      "--model",
      "claude-opus-5-5-high",
      "--effort",
      "high",
      "--settings",
      '{"useG1Credits":false}',
    ],
  });
  assert.deepEqual(prSecurity.decision.fallbackReviewWorker, {
    agent: "antigravity",
    model: "gemini-4-neon-xhigh",
    effort: "xhigh",
    sameFamilyFallback: true,
    requiresTrackAOnFallback: true,
    requiresOwnerConfirmationOnFallback: true,
  });

  const prDocs = runTriage(
    { event: "pr_opened", files: ["docs/STATE.md"] },
    { jevBin: "/nonexistent/jev" }
  );
  assert.equal(prDocs.ok, true);
  assert.equal(prDocs.decision.action, "DISPATCH_LIGHTWEIGHT");
  assert.equal(prDocs.decision.targetBot, "bot:dev-core");
  assert.equal(prDocs.decision.secondaryReviewWorker, null);
});

test("11. standard-web-docker 프로파일은 Dockerfile/docker-compose/prisma 경로를 security_infra_db 고위험 경계와 설계 감사로 분류한다", () => {
  const dockerClass = classifyFilesByPath(
    ["docker-compose.yml", "src/pages/Home.tsx"],
    "standard-web-docker"
  );
  assert.equal(dockerClass?.domain, "security_infra_db");
  assert.equal(dockerClass?.designAudit, true);

  const prDocker = runTriage(
    { event: "pr_opened", files: ["docker-compose.yml", "src/auth/session.ts"] },
    { profile: "standard-web-docker", jevBin: "/nonexistent/jev" }
  );
  assert.equal(prDocker.ok, true);
  assert.equal(prDocker.profile, "standard-web-docker");
  assert.equal(prDocker.decision.action, "DISPATCH_ISOLATED_WORKER");
  assert.equal(prDocker.decision.targetBot, "bot:standard-web-docker-core");
  assert.equal(prDocker.decision.reviewBot, "bot:standard-web-docker-reviewer");
  assert.deepEqual(prDocker.decision.primaryWorker, {
    agent: "antigravity",
    model: "gemini-4-carbon-high",
    effort: "high",
    cliArgs: ["--model", "gemini-4-carbon-high", "--effort", "high"],
  });
  assert.equal(prDocker.decision.exclusiveResourceLock, true);
  assert.equal(prDocker.decision.exclusiveLockName, "singleDeployOrDbLock");
  assert.equal(prDocker.decision.singleKisSessionLock, false);
  assert.equal(prDocker.decision.argonDesignAudit, true);
});

test("12. minimal-3bot 경량 프로파일은 ui·ops 봇이 null일 때 자동으로 core 봇으로 폴백 배정한다", () => {
  const uiDecision = decideRoute(
    makeAnswers({
      work_stage: { choice: "feature_impl" },
      risk_domain: { choice: "ui_ux_frontend" },
    }),
    "minimal-3bot"
  );
  assert.equal(uiDecision.profile, "minimal-3bot");
  assert.equal(uiDecision.targetBot, "bot:minimal-3bot-core");
  assert.equal(uiDecision.reviewBot, "bot:minimal-3bot-reviewer");
  assert.equal(uiDecision.useOrcaBrowser, true);

  const docsDecision = decideRoute(
    makeAnswers({
      work_stage: { choice: "maintenance_ops" },
      risk_domain: { choice: "docs_chore" },
    }),
    "minimal-3bot"
  );
  assert.equal(docsDecision.action, "DISPATCH_LIGHTWEIGHT");
  assert.equal(docsDecision.targetBot, "bot:minimal-3bot-core");
  assert.equal(docsDecision.reviewBot, null);
});

test("13. 외부 커스텀 JSON 프로파일(--config)을 로드해 동적 질문과 경로 라우팅을 수행한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "triage-profile-"));
  try {
    const customConfigPath = path.join(tmpDir, "payment-api.json");
    await writeFile(
      customConfigPath,
      JSON.stringify({
        project: "payment-api",
        criticalDomainKey: "billing_vault",
        exclusiveLockKey: "singleLedgerLock",
        bots: {
          orchestrator: "bot:payment-api-orchestrator",
          core: "bot:payment-api-core",
          ui: null,
          reviewer: "bot:payment-api-reviewer",
          ops: null,
        },
        descriptions: {
          criticalDomain: "카드 결제 빌링키 금고 및 정산 원장",
        },
        pathRules: {
          critical: ["^services/billing/", "^infra/vault/"],
          backend: ["^services/", "^package\\.json$"],
          ui: ["^admin-ui/"],
          designAudit: ["^infra/vault/schema\\.sql$"],
        },
      }),
      "utf8"
    );

    const loaded = loadProfile({ configPath: customConfigPath });
    assert.equal(loaded.project, "payment-api");
    assert.equal(loaded.criticalDomainKey, "billing_vault");

    const q = buildQuestions(loaded);
    assert.ok("billing_vault" in q.risk_domain.criteria);
    assert.match(q.risk_domain.criteria.billing_vault, /빌링키 금고/);

    const prRes = runTriage(
      { event: "pr_opened", files: ["infra/vault/schema.sql"] },
      { configPath: customConfigPath, jevBin: "/nonexistent/jev" }
    );
    assert.equal(prRes.ok, true);
    assert.equal(prRes.profile, "payment-api");
    assert.equal(prRes.decision.targetBot, "bot:payment-api-core");
    assert.equal(prRes.decision.reviewBot, "bot:payment-api-reviewer");
    assert.equal(prRes.decision.argonDesignAudit, true);
    assert.equal(prRes.decision.exclusiveResourceLock, true);
    assert.equal(prRes.decision.exclusiveLockName, "singleLedgerLock");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("14. 존재하지 않는 프로파일이나 잘못된 정규식 프로파일은 예외 없이 fail-closed(ERROR_FALLBACK_MANUAL)로 안전하게 차단한다", () => {
  const unknownRes = runTriage(
    { event: "pr_opened", files: ["README.md"] },
    { profile: "non-existent-project-profile" }
  );
  assert.equal(unknownRes.ok, false);
  assert.equal(unknownRes.decision.action, "ERROR_FALLBACK_MANUAL");
  assert.equal(unknownRes.decision.requiresUserApproval, true);

  const badRegexRes = runTriage(
    { event: "pr_opened", files: ["README.md"] },
    {
      profile: {
        project: "broken-regex",
        pathRules: { critical: ["[invalid-regex"] },
      },
    }
  );
  assert.equal(badRegexRes.ok, false);
  assert.equal(badRegexRes.decision.action, "ERROR_FALLBACK_MANUAL");
});

test("15. parseCliArgs는 --profile, --config, --list-profiles, --compact 옵션을 정확히 파싱한다", () => {
  const parsed = parseCliArgs([
    "--profile",
    "standard-web-docker",
    "--config=/tmp/custom.json",
    "--list-profiles",
    "--compact",
    "--state",
    '{"event":"pr_opened"}',
  ]);
  assert.equal(parsed.profile, "standard-web-docker");
  assert.equal(parsed.config, "/tmp/custom.json");
  assert.equal(parsed.listProfiles, true);
  assert.equal(parsed.compact, true);
  assert.equal(parsed.state, '{"event":"pr_opened"}');
  assert.ok(Object.keys(BUILTIN_PROFILES).includes("gon-stock03"));
  assert.ok(Object.keys(BUILTIN_PROFILES).includes("standard-web-docker"));
  assert.ok(Object.keys(BUILTIN_PROFILES).includes("minimal-3bot"));
});

test("16. 미분류 실행/인프라 파일(Dockerfile, .github/actions/*) 및 rename 이전 경로는 절대 docs_chore로 빠지지 않고, docs/plans 단독 매칭은 planDocOnlyDesignAudit으로 구분한다", () => {
  // 회귀 검증: Dockerfile, .github/actions/* 가 docs_chore 로 빠지면 안 됨
  const dockerInStock = classifyFilesByPath(["Dockerfile"], "gon-stock03");
  assert.equal(dockerInStock?.domain, "backend_general");
  const ghActionInStock = classifyFilesByPath([".github/actions/setup/action.yml"], "gon-stock03");
  assert.equal(ghActionInStock?.domain, "backend_general");

  // rename 전후 경로 모두 검사
  const renamedSecret = classifyFilesByPath(
    [{ filename: "docs/notes.md", previous_filename: "scripts/infisical-dev.ts" }],
    "gon-stock03"
  );
  assert.equal(renamedSecret?.domain, "kis_order_ledger");

  // Opus 5.5 발굴 회귀 검증: docs/plans/strategy-rules.md 단독 매칭 vs server/store.ts 매칭 구분
  const planOnly = classifyFilesByPath(
    ["server/strategy-engine.ts", "docs/plans/strategy-rules.md"],
    "gon-stock03"
  );
  assert.equal(planOnly?.domain, "backend_general");
  assert.equal(planOnly?.designAudit, true);
  assert.equal(planOnly?.planDocOnlyDesignAudit, true);
  assert.deepEqual(planOnly?.designAuditReasons, ["plan_doc"]);

  const storeChange = classifyFilesByPath(
    ["server/store.ts", "docs/plans/strategy-rules.md"],
    "gon-stock03"
  );
  assert.equal(storeChange?.domain, "kis_order_ledger");
  assert.equal(storeChange?.designAudit, true);
  assert.equal(storeChange?.planDocOnlyDesignAudit, false);
  assert.deepEqual(storeChange?.designAuditReasons, ["code_or_schema", "plan_doc"]);
});

test("17. backend_general 일반 작업은 단독 Gemini 4 Neon High·로컬 Claude Sonnet 5.5 리뷰를 배정하고, needs_argon_design_audit >= 0.7 시 단독 Gemini 4 Neon XHigh·로컬 Claude Opus 5.5 리뷰로 승격한다", () => {
  const standardBackend = decideRoute(
    makeAnswers({
      work_stage: { choice: "feature_impl" },
      risk_domain: { choice: "backend_general" },
      needs_argon_design_audit: { noul: 0.15 },
    })
  );
  assert.equal(standardBackend.action, "DISPATCH_ISOLATED_WORKER");
  assert.equal(standardBackend.targetBot, "bot:dev-core");
  assert.equal(standardBackend.reviewBot, "bot:dev-reviewer");
  assert.deepEqual(standardBackend.primaryWorker, {
    agent: "antigravity",
    model: "gemini-4-neon-high",
    effort: "high",
    cliArgs: ["--model", "gemini-4-neon-high", "--effort", "high"],
  });
  assert.deepEqual(standardBackend.reviewWorker, {
    agent: "codex",
    model: "gpt-6.3-astra",
    effort: "high",
    sameFamilyFallback: false,
    allowedPlanTypes: ["plus", "pro"],
    minCodexWeeklyFraction: 0.2,
    minCodex5hFraction: 0.2,
    nonProMaxEffort: "high",
    allow3pSonnet: false,
    cliArgs: ["--model", "gpt-6.3-astra", "--effort", "high"],
  });
  assert.deepEqual(standardBackend.secondaryReviewWorker, {
    agent: "antigravity",
    model: "claude-opus-5-5-high",
    effort: "high",
    sameFamilyFallback: false,
    quotaBucket: "3p-weekly",
    max3pModel: "claude-opus-5-5-high",
    allow3pSonnet: false,
    useG1Credits: false,
    settings: { useG1Credits: false },
    blockOnSubscriptionError: true,
    cliArgs: [
      "--model",
      "claude-opus-5-5-high",
      "--effort",
      "high",
      "--settings",
      '{"useG1Credits":false}',
    ],
  });
  assert.deepEqual(standardBackend.fallbackReviewWorker, {
    agent: "antigravity",
    model: "gemini-4-carbon-high",
    effort: "high",
    sameFamilyFallback: true,
    requiresTrackAOnFallback: true,
    requiresOwnerConfirmationOnFallback: true,
  });
  assert.notEqual(standardBackend.fallbackReviewWorker.model, standardBackend.primaryWorker.model);
  assert.equal(standardBackend.argonDesignAudit, false);
  assert.equal(
    standardBackend.reason,
    "일반 백엔드·테스트 작업으로 Gemini 4 Neon High 구현과 Codex GPT-6.3-Astra 이종 가문 교차 리뷰 배정"
  );

  const backendWithDesignAudit = decideRoute(
    makeAnswers({
      work_stage: { choice: "feature_impl" },
      risk_domain: { choice: "backend_general" },
      needs_argon_design_audit: { noul: 0.82 },
    })
  );
  assert.deepEqual(backendWithDesignAudit.primaryWorker, {
    agent: "antigravity",
    model: "gemini-4-neon-xhigh",
    effort: "xhigh",
    cliArgs: ["--model", "gemini-4-neon-xhigh"],
  });
  assert.deepEqual(backendWithDesignAudit.reviewWorker, {
    agent: "codex",
    model: "gpt-6.3-astra",
    effort: "high",
    sameFamilyFallback: false,
    allowedPlanTypes: ["plus", "pro"],
    minCodexWeeklyFraction: 0.2,
    minCodex5hFraction: 0.2,
    nonProMaxEffort: "high",
    allow3pSonnet: false,
    cliArgs: ["--model", "gpt-6.3-astra", "--effort", "high"],
  });
  assert.deepEqual(backendWithDesignAudit.secondaryReviewWorker, {
    agent: "antigravity",
    model: "claude-opus-5-5-high",
    effort: "high",
    sameFamilyFallback: false,
    quotaBucket: "3p-weekly",
    max3pModel: "claude-opus-5-5-high",
    allow3pSonnet: false,
    useG1Credits: false,
    settings: { useG1Credits: false },
    blockOnSubscriptionError: true,
    cliArgs: [
      "--model",
      "claude-opus-5-5-high",
      "--effort",
      "high",
      "--settings",
      '{"useG1Credits":false}',
    ],
  });
  assert.deepEqual(backendWithDesignAudit.fallbackReviewWorker, {
    agent: "antigravity",
    model: "gemini-4-carbon-high",
    effort: "high",
    sameFamilyFallback: true,
    requiresTrackAOnFallback: true,
    requiresOwnerConfirmationOnFallback: true,
  });
  assert.notEqual(
    backendWithDesignAudit.fallbackReviewWorker.model,
    backendWithDesignAudit.primaryWorker.model
  );
  assert.equal(backendWithDesignAudit.argonDesignAudit, true);
  assert.equal(
    backendWithDesignAudit.reason,
    "대형 설계 감사가 포함된 비금융·비보안 백엔드 작업으로 Gemini 4 Neon XHigh 구현과 Codex GPT-6.3-Astra 이종 가문 교차 리뷰 배정"
  );

  const docsWithDesignAudit = decideRoute(
    makeAnswers({
      work_stage: { choice: "planning_design" },
      risk_domain: { choice: "docs_chore" },
      needs_argon_design_audit: { noul: 0.85 },
    })
  );
  assert.equal(docsWithDesignAudit.targetBot, "bot:dev-core");
  assert.deepEqual(docsWithDesignAudit.primaryWorker, {
    agent: "antigravity",
    model: "gemini-4-neon-xhigh",
    effort: "xhigh",
    cliArgs: ["--model", "gemini-4-neon-xhigh"],
  });
  assert.deepEqual(docsWithDesignAudit.reviewWorker, {
    agent: "codex",
    model: "gpt-6.3-astra",
    effort: "high",
    sameFamilyFallback: false,
    allowedPlanTypes: ["plus", "pro"],
    minCodexWeeklyFraction: 0.2,
    minCodex5hFraction: 0.2,
    nonProMaxEffort: "high",
    allow3pSonnet: false,
    cliArgs: ["--model", "gpt-6.3-astra", "--effort", "high"],
  });
  assert.deepEqual(docsWithDesignAudit.secondaryReviewWorker, {
    agent: "antigravity",
    model: "claude-opus-5-5-high",
    effort: "high",
    sameFamilyFallback: false,
    quotaBucket: "3p-weekly",
    max3pModel: "claude-opus-5-5-high",
    allow3pSonnet: false,
    useG1Credits: false,
    settings: { useG1Credits: false },
    blockOnSubscriptionError: true,
    cliArgs: [
      "--model",
      "claude-opus-5-5-high",
      "--effort",
      "high",
      "--settings",
      '{"useG1Credits":false}',
    ],
  });
  assert.deepEqual(docsWithDesignAudit.fallbackReviewWorker, {
    agent: "antigravity",
    model: "gemini-4-carbon-high",
    effort: "high",
    sameFamilyFallback: true,
    requiresTrackAOnFallback: true,
    requiresOwnerConfirmationOnFallback: true,
  });
  assert.notEqual(
    docsWithDesignAudit.fallbackReviewWorker.model,
    docsWithDesignAudit.primaryWorker.model
  );
  assert.equal(docsWithDesignAudit.argonDesignAudit, true);
  assert.equal(
    docsWithDesignAudit.reason,
    "대형 설계 감사가 포함되어 Gemini 4 Neon XHigh 정밀 작성과 Codex GPT-6.3-Astra 이종 가문 교차 리뷰로 승격 배정"
  );
});

test("18. Orchestrator 배정 시 effort === null 및 buildWorkerModelCliArgs --effort 생략 가드와 kis_order_ledger·docs_chore 단독 예외를 검증한다", () => {
  // 1) isOrchestratorModel 양성/음성 판정
  for (const orchId of [
    "gemini-pro-orchestrator",
    "gemini-pro-orchestrator-neon",
    "gemini-pro-orchestrator-argon",
    "antigravity|gemini-pro-orchestrator-neon",
    "Author-Agent: antigravity|gemini-pro-orchestrator",
    "Orchestrator (Neon)",
    "Orchestrator (Carbon)",
  ]) {
    assert.equal(isOrchestratorModel(orchId), true, `Orchestrator 모델 인식 실패: ${orchId}`);
  }
  for (const singleId of [
    "gemini-4-carbon-high",
    "gemini-4-neon-high",
    "gemini-4-hydrogen-medium",
    "dev-orchestrator",
    "bot:dev-orchestrator",
    "claude-sonnet-5-5",
    "",
    null,
    undefined,
  ]) {
    assert.equal(isOrchestratorModel(singleId), false, `단독 모델 오인식: ${String(singleId)}`);
  }

  // 2) buildWorkerModelCliArgs: Orchestrator 계열(명시 effort: null 및 방어 케이스 effort: "high")은 --effort 미포함
  assert.deepEqual(
    buildWorkerModelCliArgs({ agent: "antigravity", model: "gemini-pro-orchestrator-neon", effort: null }),
    ["--model", "gemini-pro-orchestrator-neon"]
  );
  assert.deepEqual(
    buildWorkerModelCliArgs({ agent: "antigravity", model: "gemini-pro-orchestrator", effort: "high" }),
    ["--model", "gemini-pro-orchestrator"]
  );
  assert.deepEqual(
    buildWorkerModelCliArgs({ agent: "antigravity", model: "Orchestrator (Neon)", effort: "xhigh" }),
    ["--model", "Orchestrator (Neon)"]
  );
  assert.deepEqual(buildWorkerModelCliArgs(null), []);

  // 3) KIS 원장·단순 문서·감사 단독 모델은 --effort 유지
  const kisDecision = decideRoute(
    makeAnswers({
      work_stage: { choice: "feature_impl" },
      risk_domain: { choice: "kis_order_ledger" },
      needs_argon_design_audit: { noul: 0.1 },
    })
  );
  assert.deepEqual(kisDecision.primaryWorker, {
    agent: "antigravity",
    model: "gemini-4-carbon-high",
    effort: "high",
    cliArgs: ["--model", "gemini-4-carbon-high", "--effort", "high"],
  });
  assert.deepEqual(buildWorkerModelCliArgs(kisDecision.primaryWorker), [
    "--model",
    "gemini-4-carbon-high",
    "--effort",
    "high",
  ]);

  const docsDecision = decideRoute(
    makeAnswers({
      work_stage: { choice: "maintenance_ops" },
      risk_domain: { choice: "docs_chore" },
      needs_argon_design_audit: { noul: 0.1 },
    })
  );
  assert.deepEqual(docsDecision.primaryWorker, {
    agent: "antigravity",
    model: "gemini-4-hydrogen-medium",
    effort: "medium",
    cliArgs: ["--model", "gemini-4-hydrogen-medium", "--effort", "medium"],
  });
  assert.deepEqual(buildWorkerModelCliArgs(docsDecision.primaryWorker), [
    "--model",
    "gemini-4-hydrogen-medium",
    "--effort",
    "medium",
  ]);
  assert.deepEqual(buildWorkerModelCliArgs({ agent: "claude", model: "claude-sonnet-5-5", effort: "high" }), [
    "--model",
    "claude-sonnet-5-5",
    "--effort",
    "high",
  ]);

  // 4) 비금융·비보안 UI/UX 대형 설계 감사 경로는 단독 Neon XHigh + Opus 5.5 + 3P Sonnet 상한 + Carbon High 반전 폴백으로 분기
  const uiDesignAudit = decideRoute(
    makeAnswers({
      work_stage: { choice: "feature_impl" },
      risk_domain: { choice: "ui_ux_frontend" },
      needs_argon_design_audit: { noul: 0.85 },
    })
  );
  assert.deepEqual(uiDesignAudit.primaryWorker, {
    agent: "antigravity",
    model: "gemini-4-neon-xhigh",
    effort: "xhigh",
    cliArgs: ["--model", "gemini-4-neon-xhigh"],
  });
  assert.deepEqual(buildWorkerModelCliArgs(uiDesignAudit.primaryWorker), [
    "--model",
    "gemini-4-neon-xhigh",
  ]);
  assert.equal(uiDesignAudit.reviewWorker?.model, "gpt-6.3-astra");
  assert.equal(uiDesignAudit.secondaryReviewWorker?.model, "claude-opus-5-5-high");
  assert.equal(uiDesignAudit.fallbackReviewWorker?.model, "gemini-4-carbon-high");
  assert.equal(uiDesignAudit.fallbackReviewWorker?.requiresTrackAOnFallback, true);
});

test("19. Author-Agent 작성 모델 가문 판별(gemini-pro-orchestrator*·codex) 및 3단계 이종 감사 사다리를 검증한다", () => {
  // 1) detectAuthorModelFamily 가문 판별
  for (const g of [
    "gemini-pro-orchestrator",
    "gemini-pro-orchestrator-neon",
    "gemini-pro-orchestrator-argon",
    "antigravity|gemini-pro-orchestrator-neon",
    "Author-Agent: antigravity|gemini-pro-orchestrator",
    "Orchestrator (Neon)",
    "Orchestrator (Carbon)",
  ]) {
    assert.equal(detectAuthorModelFamily(g), "google", `Google 가문 판별 실패: ${g}`);
  }
  assert.equal(detectAuthorModelFamily("antigravity|claude-sonnet-5-5-high"), "anthropic");
  assert.equal(detectAuthorModelFamily("claude-opus-5-5"), "anthropic");
  assert.equal(detectAuthorModelFamily("codex|gpt-6.2-sol"), "openai");
  assert.equal(detectAuthorModelFamily(""), "unknown");
  assert.equal(detectAuthorModelFamily("dependabot[bot]"), "unknown");

  // 2) resolveCrossReviewer: Orchestrator(Neon) 일반 vs 고위험, Orchestrator(Carbon), 미기재/외부 -> 모두 SSOT 사다리(Astra → 3P Opus → Carbon/Neon)
  const neonStd = resolveCrossReviewer("antigravity|gemini-pro-orchestrator-neon", { highRisk: false });
  assert.equal(neonStd.agent, "codex");
  assert.equal(neonStd.model, "gpt-6.3-astra");
  assert.equal(neonStd.secondaryReviewWorker?.agent, "antigravity");
  assert.equal(neonStd.secondaryReviewWorker?.model, "claude-opus-5-5-high");
  assert.ok(neonStd.secondaryReviewWorker?.cliArgs.includes('{"useG1Credits":false}'));
  assert.equal(neonStd.fallbackReviewWorker.model, "gemini-4-carbon-high");
  assert.equal(neonStd.fallbackReviewWorker.requiresTrackAOnFallback, true);

  const neonHigh = resolveCrossReviewer("antigravity|gemini-pro-orchestrator-neon", { highRisk: true });
  assert.equal(neonHigh.model, "gpt-6.3-astra");
  assert.equal(neonHigh.secondaryReviewWorker?.model, "claude-opus-5-5-high");
  assert.equal(neonHigh.fallbackReviewWorker.model, "gemini-4-carbon-high");
  assert.equal(neonHigh.fallbackReviewWorker.requiresTrackAOnFallback, true);

  const carbonOrch = resolveCrossReviewer("antigravity|gemini-pro-orchestrator");
  assert.equal(carbonOrch.model, "gpt-6.3-astra");
  assert.equal(carbonOrch.secondaryReviewWorker?.model, "claude-opus-5-5-high");
  assert.equal(carbonOrch.fallbackReviewWorker.model, "gemini-4-neon-xhigh");
  assert.equal(carbonOrch.fallbackReviewWorker.requiresTrackAOnFallback, true);

  const carbonDisplayStd = resolveCrossReviewer("Orchestrator (Carbon)", { highRisk: false });
  assert.equal(carbonDisplayStd.model, "gpt-6.3-astra");
  assert.equal(carbonDisplayStd.fallbackReviewWorker.model, "gemini-4-neon-xhigh");

  const argonOrch = resolveCrossReviewer("gemini-pro-orchestrator-argon");
  assert.equal(argonOrch.model, "gpt-6.3-astra");
  assert.equal(argonOrch.fallbackReviewWorker.model, "gemini-4-carbon-high");

  const externalUnknown = resolveCrossReviewer("dependabot[bot]", { highRisk: false });
  assert.equal(externalUnknown.model, "gpt-6.3-astra");
  assert.equal(externalUnknown.secondaryReviewWorker?.model, "claude-opus-5-5-high");
  assert.equal(externalUnknown.fallbackReviewWorker.requiresTrackAOnFallback, true);

  // 3) extractAuthorAgentFromState 및 runTriage PR 이벤트 연동
  const bodySample =
    "Project: krdn/gon-orca-bots\nAuthor-Agent: antigravity|gemini-pro-orchestrator-neon\nOrchestrator-Item: #556\n";
  assert.deepEqual(extractAuthorAgentFromState({ body: bodySample }), {
    present: true,
    value: "antigravity|gemini-pro-orchestrator-neon",
  });

  const prNeonStd = runTriage(
    {
      repo: "krdn/orca-chat-tts",
      event: "pr_opened",
      files: ["bin/orca-tts"],
      body: bodySample,
    },
    { jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  assert.equal(prNeonStd.ok, true);
  assert.equal(prNeonStd.decision.authorModelFamily, "google");
  assert.equal(prNeonStd.decision.primaryWorker?.model, "gemini-4-neon-high");
  assert.equal(prNeonStd.decision.primaryWorker?.effort, "high");
  assert.equal(prNeonStd.decision.reviewWorker?.agent, "codex");
  assert.equal(prNeonStd.decision.reviewWorker?.model, "gpt-6.3-astra");
  assert.equal(prNeonStd.decision.secondaryReviewWorker?.model, "claude-opus-5-5-high");
  assert.equal(prNeonStd.decision.fallbackReviewWorker?.model, "gemini-4-carbon-high");

  const prCarbonCrit = runTriage(
    {
      repo: "krdn/gon-orca-bots",
      event: "pr_opened",
      files: ["docker-compose.yml"],
      body: "Project: krdn/gon-orca-bots\nAuthor-Agent: antigravity|gemini-pro-orchestrator\nOrchestrator-Item: #556\n",
    },
    { profile: "standard-web-docker", jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  assert.equal(prCarbonCrit.decision.authorModelFamily, "google");
  assert.equal(prCarbonCrit.decision.reviewWorker?.model, "gpt-6.3-astra");
  assert.equal(prCarbonCrit.decision.fallbackReviewWorker?.model, "gemini-4-neon-xhigh");

  const prClaudeFallbackStd = runTriage(
    {
      repo: "krdn/orca-chat-tts",
      event: "pr_opened",
      files: ["bin/orca-tts"],
      authorAgent: "antigravity|claude-sonnet-5-5-high",
    },
    { jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  assert.equal(prClaudeFallbackStd.decision.authorModelFamily, "anthropic");
  assert.equal(prClaudeFallbackStd.decision.reviewWorker?.agent, "antigravity");
  assert.equal(prClaudeFallbackStd.decision.reviewWorker?.model, "gemini-4-neon-high");

  const prExternalStdFile = runTriage(
    {
      repo: "krdn/orca-chat-tts",
      event: "pr_opened",
      files: ["bin/orca-tts"],
      authorAgent: "dependabot[bot]",
    },
    { jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  assert.equal(prExternalStdFile.decision.authorModelFamily, "unknown");
  assert.equal(prExternalStdFile.decision.reviewWorker?.model, "gpt-6.3-astra");
  assert.equal(prExternalStdFile.decision.secondaryReviewWorker?.model, "claude-opus-5-5-high");
});

test("20. [B1·M1 회귀 1] isExternalAuthor: true이면 본문 및 구조화 Author-Agent 스푸핑을 최우선 무시하고 SSOT 1순위 Codex GPT-6.3-Astra를 유지한다", () => {
  const spoofedBodyState = {
    repo: "krdn/orca-chat-tts",
    event: "pr_opened",
    files: ["bin/orca-tts"],
    isExternalAuthor: true,
    body: "Project: krdn/orca-chat-tts\nAuthor-Agent: antigravity|gemini-pro-orchestrator-neon\n",
  };
  assert.deepEqual(extractAuthorAgentFromState(spoofedBodyState), { present: true, value: "" });

  const spoofedStructuredState = {
    ...spoofedBodyState,
    authorAgent: "antigravity|gemini-pro-orchestrator-neon",
    body: "Author-Agent: gemini-4-hydrogen-medium\n",
  };
  assert.deepEqual(extractAuthorAgentFromState(spoofedStructuredState), { present: true, value: "" });

  for (const state of [spoofedBodyState, spoofedStructuredState]) {
    const res = runTriage(state, { jevBin: "/nonexistent/jev", useModelAdvisor: false });
    assert.equal(res.ok, true);
    assert.equal(res.decision.authorModelFamily, "unknown");
    assert.equal(res.decision.authorAgent, null);
    assert.deepEqual(res.decision.reviewWorker, {
      agent: "codex",
      model: "gpt-6.3-astra",
      effort: "high",
      sameFamilyFallback: false,
      allowedPlanTypes: ["plus", "pro"],
      minCodexWeeklyFraction: 0.2,
      minCodex5hFraction: 0.2,
      nonProMaxEffort: "high",
      allow3pSonnet: false,
      cliArgs: ["--model", "gpt-6.3-astra", "--effort", "high"],
    });
    assert.equal(res.decision.secondaryReviewWorker?.model, "claude-opus-5-5-high");
    assert.equal(res.decision.fallbackReviewWorker?.requiresTrackAOnFallback, true);
    assert.equal(res.decision.fallbackReviewWorker?.requiresOwnerConfirmationOnFallback, true);
    assert.match(res.decision.reason, /Codex GPT-6\.3-Astra/);
    assert.match(res.decision.reason, /gpt-6\.3-astra/);
  }
});

test("21. [B1·M1 회귀 2] isCrossRepository: true 포크 PR은 본문·필드 Author-Agent: claude 스푸핑을 차단하고 SSOT Codex GPT-6.3-Astra를 유지한다", () => {
  const forkStdBody = {
    repo: "krdn/orca-chat-tts",
    event: "pr_opened",
    files: ["bin/orca-tts"],
    isCrossRepository: true,
    body: "Author-Agent: claude\n",
  };
  const forkKisBody = {
    repo: "krdn/gon-stock03",
    event: "pr_opened",
    files: ["server/kis.ts"],
    isCrossRepository: true,
    body: "Author-Agent: claude\n",
  };
  const forkStructured = {
    repo: "krdn/orca-chat-tts",
    event: "pr_opened",
    files: ["bin/orca-tts"],
    isCrossRepository: true,
    authorAgent: "claude-opus-5-5",
  };

  for (const state of [forkStdBody, forkKisBody, forkStructured]) {
    assert.deepEqual(extractAuthorAgentFromState(state), { present: true, value: "" });
    const res = runTriage(state, { jevBin: "/nonexistent/jev", useModelAdvisor: false });
    assert.equal(res.ok, true);
    assert.equal(res.decision.authorModelFamily, "unknown");
    assert.equal(res.decision.authorAgent, null);
    assert.equal(res.decision.reviewWorker?.agent, "codex");
    assert.equal(res.decision.reviewWorker?.model, "gpt-6.3-astra");
    assert.equal(res.decision.secondaryReviewWorker?.model, "claude-opus-5-5-high");
    assert.equal(res.decision.fallbackReviewWorker?.requiresTrackAOnFallback, true);
    assert.equal(res.decision.fallbackReviewWorker?.requiresOwnerConfirmationOnFallback, true);
    assert.match(res.decision.reason, /gpt-6\.3-astra/);
  }
});

test("22. [B1 회귀 3] PR 본문 코드펜스·인용줄·들여쓰기·HTML주석·15줄 이후의 Author-Agent 문자열은 무시하고 충돌 헤더는 Fail-Closed 처리한다", () => {
  const ignoredBodies = [
    "```md\nAuthor-Agent: claude\n```\n",
    "~~~text\nAuthor-Agent: claude\n~~~\n",
    "```\nAuthor-Agent: claude\n",
    "> Author-Agent: claude\n",
    "  >> Author-Agent: claude\n",
    "    Author-Agent: claude\n",
    "<!--\nAuthor-Agent: claude\n-->\n",
    `${"\n".repeat(15)}Author-Agent: claude\n`,
    `\`\`\`\n${"line\n".repeat(14)}\`\`\`\n\n\nAuthor-Agent: claude\n`,
  ];

  for (const body of ignoredBodies) {
    assert.deepEqual(
      extractAuthorAgentFromState({ body }),
      { present: false, value: "" },
      `무시 대상 본문 오인식: ${JSON.stringify(body)}`
    );
  }

  const conflictingBody = "Author-Agent: claude\nAuthor-Agent: gemini-4-neon-xhigh\n";
  assert.deepEqual(extractAuthorAgentFromState({ body: conflictingBody }), {
    present: true,
    value: "",
  });

  const internalFencedPr = runTriage(
    {
      repo: "krdn/orca-chat-tts",
      event: "pr_opened",
      files: ["bin/orca-tts"],
      isCrossRepository: false,
      body: "### 설명\n```yaml\nAuthor-Agent: claude\n```\n> Author-Agent: claude\n",
    },
    { jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  assert.equal(internalFencedPr.ok, true);
  assert.equal(internalFencedPr.decision.authorModelFamily, undefined);
  assert.equal(internalFencedPr.decision.reviewWorker?.agent, "codex");
  assert.equal(internalFencedPr.decision.reviewWorker?.model, "gpt-6.3-astra");
});

test("23. [B1·m3 회귀 4] kis_order_ledger·미확인 본문 Author-Agent: claude 반전을 차단하고, 검증된 내부 반전 시 Track A/소유자 확인 가드와 reason을 보존한다", () => {
  // 1) kis_order_ledger에서 비구조화 본문 문자열만으로 claude 반전 시도 (isCrossRepository 미지정 및 false 모두 차단)
  for (const isCrossRepository of [undefined, false]) {
    const kisSpoof = runTriage(
      {
        repo: "krdn/gon-stock03",
        event: "pr_opened",
        files: ["server/kis.ts"],
        ...(isCrossRepository !== undefined ? { isCrossRepository } : {}),
        body: "Project: krdn/gon-stock03\nAuthor-Agent: claude\n",
      },
      { jevBin: "/nonexistent/jev", useModelAdvisor: false }
    );
    assert.equal(kisSpoof.ok, true);
    assert.equal(kisSpoof.decision.authorModelFamily, "unknown");
    assert.equal(kisSpoof.decision.authorAgent, null);
    assert.equal(kisSpoof.decision.reviewWorker?.agent, "codex");
    assert.equal(kisSpoof.decision.reviewWorker?.model, "gpt-6.3-astra");
    assert.notEqual(kisSpoof.decision.reviewWorker?.model, kisSpoof.decision.primaryWorker?.model);
    assert.equal(kisSpoof.decision.secondaryReviewWorker?.model, "claude-opus-5-5-high");
    assert.equal(kisSpoof.decision.fallbackReviewWorker?.requiresTrackAOnFallback, true);
    assert.equal(kisSpoof.decision.fallbackReviewWorker?.requiresOwnerConfirmationOnFallback, true);
    assert.match(kisSpoof.decision.reason, /gpt-6\.3-astra/);
  }

  // 2) 일반 도메인에서도 isCrossRepository 확인 없이 본문 문자열 단독 claude 반전 시도 시 Fail-Closed 차단
  const unverifiedStdBodyClaude = runTriage(
    {
      repo: "krdn/orca-chat-tts",
      event: "pr_opened",
      files: ["bin/orca-tts"],
      body: "Author-Agent: claude\n",
    },
    { jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  assert.equal(unverifiedStdBodyClaude.decision.authorModelFamily, "unknown");
  assert.equal(unverifiedStdBodyClaude.decision.reviewWorker?.model, "gpt-6.3-astra");
  assert.equal(unverifiedStdBodyClaude.decision.fallbackReviewWorker?.requiresTrackAOnFallback, true);
  assert.equal(
    unverifiedStdBodyClaude.decision.fallbackReviewWorker?.requiresOwnerConfirmationOnFallback,
    true
  );

  // 3) 검증된 내부 고위험 비-KIS PR(본문) 및 kis_order_ledger 명시 구조화 authorAgent -> Gemini 반전 시 가드·reason 일치
  const verifiedDockerClaude = runTriage(
    {
      event: "pr_opened",
      files: ["docker-compose.yml"],
      isCrossRepository: false,
      isExternalAuthor: false,
      body: "Author-Agent: claude-opus-5-5\n",
    },
    { profile: "standard-web-docker", jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  const structuredKisClaude = runTriage(
    {
      repo: "krdn/gon-stock03",
      event: "pr_opened",
      files: ["server/kis.ts"],
      isCrossRepository: false,
      isExternalAuthor: false,
      authorAgent: "claude-opus-5-5",
    },
    { jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  for (const res of [verifiedDockerClaude, structuredKisClaude]) {
    assert.equal(res.decision.authorModelFamily, "anthropic");
    assert.deepEqual(res.decision.reviewWorker, {
      agent: "antigravity",
      model: "gemini-4-carbon-high",
      effort: "high",
      cliArgs: ["--model", "gemini-4-carbon-high", "--effort", "high"],
    });
    assert.equal(res.decision.secondaryReviewWorker, null);
    assert.equal(res.decision.fallbackReviewWorker?.requiresTrackAOnFallback, true);
    assert.equal(res.decision.fallbackReviewWorker?.requiresOwnerConfirmationOnFallback, true);
    assert.match(res.decision.reason, /gemini-4-carbon-high/);
    assert.doesNotMatch(res.decision.reason, /Claude Opus 5\.5/);
  }
});

test("24. [m2·n1 회귀 5] primaryWorker.cliArgs는 Orchestrator에 --effort를 제외하고 단독 모델에 포함하며 isOrchestratorModel 표시명을 일관 판별한다", () => {
  const backendStd = decideRoute(
    makeAnswers({
      work_stage: { choice: "feature_impl" },
      risk_domain: { choice: "backend_general" },
      needs_argon_design_audit: { noul: 0.1 },
    })
  );
  const uiStd = decideRoute(
    makeAnswers({
      work_stage: { choice: "feature_impl" },
      risk_domain: { choice: "ui_ux_frontend" },
      needs_argon_design_audit: { noul: 0.1 },
    })
  );
  const secInfra = decideRoute(
    makeAnswers({
      work_stage: { choice: "feature_impl" },
      risk_domain: { choice: "security_infra_db" },
      needs_argon_design_audit: { noul: 0.8 },
    }),
    "standard-web-docker"
  );
  const designAudit = decideRoute(
    makeAnswers({
      work_stage: { choice: "planning_design" },
      risk_domain: { choice: "backend_general" },
      needs_argon_design_audit: { noul: 0.9 },
    })
  );

  for (const [d, expectedEffort, expectedCliArgs] of [
    [backendStd, "high", ["--model", backendStd.primaryWorker?.model, "--effort", "high"]],
    [uiStd, "high", ["--model", uiStd.primaryWorker?.model, "--effort", "high"]],
    [secInfra, "high", ["--model", secInfra.primaryWorker?.model, "--effort", "high"]],
    [designAudit, "xhigh", ["--model", "gemini-4-neon-xhigh"]],
  ]) {
    assert.equal(d.primaryWorker?.effort, expectedEffort);
    assert.deepEqual(d.primaryWorker?.cliArgs, expectedCliArgs);
    assert.equal(isOrchestratorModel(d.primaryWorker?.model), false);
    assert.ok(d.reviewWorker?.cliArgs?.includes("--effort"));
  }

  const kisDirect = decideRoute(
    makeAnswers({
      work_stage: { choice: "feature_impl" },
      risk_domain: { choice: "kis_order_ledger" },
      needs_argon_design_audit: { noul: 0.1 },
    })
  );
  const docsDirect = decideRoute(
    makeAnswers({
      work_stage: { choice: "maintenance_ops" },
      risk_domain: { choice: "docs_chore" },
      needs_argon_design_audit: { noul: 0.1 },
    })
  );
  const ciDirect = decideRoute(
    makeAnswers({
      work_stage: { choice: "bug_ci_debug" },
      risk_domain: { choice: "backend_general" },
      ci_is_infra_or_flaky: { noul: 0.9 },
    })
  );

  for (const d of [kisDirect, docsDirect, ciDirect]) {
    assert.ok(typeof d.primaryWorker?.effort === "string" && d.primaryWorker.effort.length > 0);
    assert.deepEqual(d.primaryWorker?.cliArgs, [
      "--model",
      d.primaryWorker?.model,
      "--effort",
      d.primaryWorker?.effort,
    ]);
    assert.equal(d.primaryWorker?.cliArgs?.includes("--effort"), true);
  }

  // Nit n1: Orchestrator (Neon|Carbon|Argon)만 허용하고 비유효 표시명 차단
  for (const valid of [
    "Orchestrator (Neon)",
    "Orchestrator (Carbon)",
    "Orchestrator (Argon)",
    "antigravity|Orchestrator (Argon)",
  ]) {
    assert.equal(isOrchestratorModel(valid), true, `유효 Orchestrator 표시명 거부됨: ${valid}`);
  }
  for (const invalid of ["Orchestrator (Claude)", "Orchestrator (Unknown)", "Orchestrator ()"]) {
    assert.equal(isOrchestratorModel(invalid), false, `비유효 Orchestrator 표시명 오인식: ${invalid}`);
  }
});

test("25. [#11 Minor-1] 고위험·일반 백엔드·UI·문서(대형설계)·resolveCrossReviewer 전 경로에서 fallbackReviewWorker.requiresTrackAOnFallback === true를 통일 보장한다", () => {
  const routes = [
    ["kis_order_ledger", makeAnswers({ risk_domain: { choice: "kis_order_ledger" }, needs_argon_design_audit: { noul: 0.1 } })],
    ["security_infra_db", makeAnswers({ risk_domain: { choice: "security_infra_db" }, needs_argon_design_audit: { noul: 0.1 } }), "standard-web-docker"],
    ["backend_std", makeAnswers({ risk_domain: { choice: "backend_general" }, needs_argon_design_audit: { noul: 0.1 } })],
    ["backend_design", makeAnswers({ risk_domain: { choice: "backend_general" }, needs_argon_design_audit: { noul: 0.9 } })],
    ["ui_std", makeAnswers({ risk_domain: { choice: "ui_ux_frontend" }, needs_argon_design_audit: { noul: 0.1 } })],
    ["ui_design", makeAnswers({ risk_domain: { choice: "ui_ux_frontend" }, needs_argon_design_audit: { noul: 0.9 } })],
    ["docs_design", makeAnswers({ risk_domain: { choice: "docs_chore" }, needs_argon_design_audit: { noul: 0.9 } })],
  ];

  for (const [label, answers, profileName] of routes) {
    const decision = decideRoute(answers, profileName);
    assert.ok(decision.fallbackReviewWorker, `${label}: fallbackReviewWorker 필수`);
    assert.equal(
      decision.fallbackReviewWorker.requiresTrackAOnFallback,
      true,
      `${label}: requiresTrackAOnFallback === true 필수`
    );
    assert.equal(
      decision.fallbackReviewWorker.requiresOwnerConfirmationOnFallback,
      true,
      `${label}: requiresOwnerConfirmationOnFallback === true 필수`
    );
  }

  // 저위험 docs_chore는 리뷰 및 폴백 워커가 null
  const docsLight = decideRoute(
    makeAnswers({ risk_domain: { choice: "docs_chore" }, needs_argon_design_audit: { noul: 0.1 } })
  );
  assert.equal(docsLight.fallbackReviewWorker, null);

  // resolveCrossReviewer 전 가문·위험도 조합 검증
  for (const [author, opts] of [
    ["antigravity|gemini-pro-orchestrator-neon", { highRisk: false }],
    ["antigravity|gemini-pro-orchestrator", { highRisk: true }],
    ["gemini-4-carbon-high", { highRisk: false }],
    ["gemini-4-neon-high", { highRisk: true }],
    ["claude-sonnet-5-5-high", { highRisk: false }],
    ["claude-opus-5-5", { highRisk: true }],
    ["unknown-bot", { highRisk: false }],
  ]) {
    const cr = resolveCrossReviewer(author, opts);
    assert.equal(
      cr.fallbackReviewWorker.requiresTrackAOnFallback,
      true,
      `resolveCrossReviewer(${author}, ${JSON.stringify(opts)}) requiresTrackAOnFallback === true 필수`
    );
  }

  // runTriage PR 이벤트 일반 백엔드/UI/문서설계/고위험 전 경로 검증
  for (const [label, files, authorAgent] of [
    ["pr_backend", ["src/lib/worker.ts"], "antigravity|gemini-pro-orchestrator-neon"],
    ["pr_ui", ["src/components/Card.tsx"], "antigravity|gemini-pro-orchestrator-neon"],
    ["pr_docs_plan", ["docs/plans/roadmap.md"], "antigravity|gemini-pro-orchestrator"],
    ["pr_critical_claude", ["docker-compose.yml"], "claude-opus-5-5"],
  ]) {
    const res = runTriage(
      {
        repo: "krdn/gon-orca-bots",
        event: "pr_opened",
        files,
        isCrossRepository: false,
        isExternalAuthor: false,
        authorAgent,
      },
      { profile: "standard-web-docker", jevBin: "/nonexistent/jev" }
    );
    assert.equal(res.ok, true, `${label}: runTriage 성공 필수`);
    assert.equal(
      res.decision.fallbackReviewWorker?.requiresTrackAOnFallback,
      true,
      `${label}: runTriage fallbackReviewWorker.requiresTrackAOnFallback === true 필수`
    );
  }
});

test("26. [#7 ReDoS Fail-Closed] 초장문(4KB/16KB/64KB) 및 과다 파일 수 입력은 정규식 전 단락으로 20ms 이내에 보수적 고위험 리뷰(Fail-Closed)를 반환한다", () => {
  assert.equal(MAX_TRIAGE_PATH_LENGTH, 1024);
  assert.equal(MAX_TRIAGE_FILES, 500);

  // 1) 4KB · 16KB · 64KB 적대적 반복 입력("db/ai/".repeat(...))
  for (const [label, repeatCount] of [
    ["4KB", 700],
    ["16KB", 2800],
    ["64KB", 11000],
  ]) {
    const hostilePath = `${"db/ai/".repeat(repeatCount)}README.md`;
    assert.ok(hostilePath.length > MAX_TRIAGE_PATH_LENGTH);

    const t0 = performance.now();
    const cls = classifyFilesByPath([hostilePath], "standard-web-docker");
    const clsMs = performance.now() - t0;
    assert.ok(clsMs < 20, `${label} classifyFilesByPath 실행 시간 상한(20ms) 초과: ${clsMs.toFixed(2)}ms`);
    assert.equal(cls?.domain, "security_infra_db", `${label}: docs_chore 하향 금지, criticalDomainKey 유지 필수`);
    assert.equal(cls?.designAudit, true);
    assert.equal(cls?.failClosed, true);
    assert.equal(cls?.failClosedReason, "MAX_TRIAGE_PATH_LENGTH_EXCEEDED");
    assert.deepEqual(cls?.paths, []);

    const t1 = performance.now();
    const triaged = runTriage(
      { event: "pr_opened", files: [hostilePath] },
      { profile: "standard-web-docker", jevBin: "/nonexistent/jev", useModelAdvisor: false }
    );
    const triageMs = performance.now() - t1;
    assert.ok(triageMs < 20, `${label} runTriage 실행 시간 상한(20ms) 초과: ${triageMs.toFixed(2)}ms`);
    assert.equal(triaged.ok, true);
    assert.equal(triaged.decision.action, "DISPATCH_ISOLATED_WORKER");
    assert.notEqual(triaged.decision.reviewBot, null);
    assert.equal(triaged.decision.reviewWorker?.agent, "codex");
    assert.equal(triaged.decision.reviewWorker?.model, "gpt-6.3-astra");
    assert.equal(triaged.decision.fallbackReviewWorker?.requiresTrackAOnFallback, true);
    assert.equal(triaged.decision.failClosed, true);
    assert.equal(triaged.decision.failClosedReason, "MAX_TRIAGE_PATH_LENGTH_EXCEEDED");
  }

  // 2) 길이 경계값: 1024자 순수 문서 허용 vs 1025자 Fail-Closed, 객체 previous_filename 초과 차단
  const doc1024 = `${"a".repeat(1024 - "docs/.md".length + 1)}`;
  const valid1024Path = `docs/${"d".repeat(1024 - "docs/".length - ".md".length)}.md`;
  assert.equal(valid1024Path.length, 1024);
  assert.ok(doc1024.length > 0);
  const res1024 = classifyFilesByPath([valid1024Path], "standard-web-docker");
  assert.equal(res1024?.domain, "docs_chore");
  assert.equal(res1024?.failClosed, undefined);

  const over1025Path = `docs/${"d".repeat(1025 - "docs/".length - ".md".length)}.md`;
  assert.equal(over1025Path.length, 1025);
  const res1025 = classifyFilesByPath([over1025Path], "standard-web-docker");
  assert.equal(res1025?.domain, "security_infra_db");
  assert.equal(res1025?.failClosed, true);
  assert.equal(res1025?.failClosedReason, "MAX_TRIAGE_PATH_LENGTH_EXCEEDED");

  const objPrevOver = classifyFilesByPath(
    [{ filename: "README.md", previous_filename: "db/ai/".repeat(700) }],
    "gon-stock03"
  );
  assert.equal(objPrevOver?.domain, "kis_order_ledger");
  assert.equal(objPrevOver?.failClosed, true);
  assert.equal(objPrevOver?.failClosedReason, "MAX_TRIAGE_PATH_LENGTH_EXCEEDED");

  // 3) 파일 수 상한 경계값: 500건 허용 vs 501건 및 300쌍 rename 객체(600경로) Fail-Closed
  const docs500 = Array.from({ length: 500 }, (_, i) => `docs/file-${i}.md`);
  const res500 = classifyFilesByPath(docs500, "standard-web-docker");
  assert.equal(res500?.domain, "docs_chore");
  assert.equal(res500?.failClosed, undefined);

  const docs501 = Array.from({ length: 501 }, (_, i) => `docs/file-${i}.md`);
  const tCount = performance.now();
  const res501 = classifyFilesByPath(docs501, "standard-web-docker");
  const countMs = performance.now() - tCount;
  assert.ok(countMs < 20, `501건 상한 단락 시간 초과: ${countMs.toFixed(2)}ms`);
  assert.equal(res501?.domain, "security_infra_db");
  assert.equal(res501?.failClosed, true);
  assert.equal(res501?.failClosedReason, "MAX_TRIAGE_FILES_EXCEEDED");

  const rename300 = Array.from({ length: 300 }, (_, i) => ({
    path: `docs/new-${i}.md`,
    previous_filename: `docs/old-${i}.md`,
  }));
  const resRename300 = runTriage(
    { event: "pr_opened", files: rename300 },
    { profile: "standard-web-docker", jevBin: "/nonexistent/jev" }
  );
  assert.equal(resRename300.decision.action, "DISPATCH_ISOLATED_WORKER");
  assert.notEqual(resRename300.decision.reviewWorker, null);
  assert.equal(resRename300.decision.failClosed, true);
  assert.equal(resRename300.decision.failClosedReason, "MAX_TRIAGE_FILES_EXCEEDED");
});

test("27. [#7 SSOT·로드 실패 Fail-Closed] BUILTIN_PROFILES와 profiles/*.json 100% 동등성 및 로드 실패 시 경고·보수적 리뷰 강제를 검증한다", async () => {
  // 1) standard-web-docker · gon-stock03 · minimal-3bot JSON SSOT 동등성 검증
  const diskStd = JSON.parse(readFileSync(path.join(REPO_ROOT, "profiles/standard-web-docker.json"), "utf8"));
  const diskStock = JSON.parse(readFileSync(path.join(REPO_ROOT, "profiles/gon-stock03.json"), "utf8"));
  const diskMin = JSON.parse(readFileSync(path.join(REPO_ROOT, "profiles/minimal-3bot.json"), "utf8"));

  assert.equal(BUNDLED_STANDARD_WEB_DOCKER_STATUS.ok, true);
  assert.equal(BUNDLED_STANDARD_WEB_DOCKER_STATUS.source, "file");
  assert.equal(BUNDLED_STANDARD_WEB_DOCKER_STATUS.failClosedForceReview, false);
  assert.deepEqual(EMBEDDED_STANDARD_WEB_DOCKER_PROFILE, diskStd);
  assert.deepEqual(BUILTIN_PROFILES["standard-web-docker"], diskStd);
  assert.deepEqual(BUILTIN_PROFILES["gon-stock03"], diskStock);
  assert.deepEqual(BUILTIN_PROFILES["minimal-3bot"], diskMin);

  // 2) 프로파일 파일 누락 / JSON 손상 시 명시적 경고 + 보수적 리뷰 강제(Fail-Closed)
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "triage-ssot-failclosed-"));
  try {
    const emptyDir = path.join(tmpDir, "empty-profiles");
    const corruptDir = path.join(tmpDir, "corrupt-profiles");
    const standaloneDir = path.join(tmpDir, "standalone");
    const standaloneCorruptDir = path.join(tmpDir, "standalone-corrupt");
    await mkdir(emptyDir, { recursive: true });
    await mkdir(corruptDir, { recursive: true });
    await mkdir(standaloneDir, { recursive: true });
    await mkdir(path.join(standaloneCorruptDir, "profiles"), { recursive: true });
    await writeFile(path.join(corruptDir, "standard-web-docker.json"), "{ invalid-json", "utf8");

    for (const badDir of [emptyDir, corruptDir]) {
      const status = loadBundledStandardWebDockerProfile({ candidateDirs: [badDir], silent: true });
      assert.equal(status.ok, false);
      assert.equal(status.source, "embedded_fallback_fail_closed");
      assert.equal(status.failClosedForceReview, true);
      assert.ok(typeof status.warning === "string" && status.warning.includes("경고"));
      assert.deepEqual(status.profile, EMBEDDED_STANDARD_WEB_DOCKER_PROFILE);

      const originalWarn = console.warn;
      /** @type {string[]} */
      const capturedWarnings = [];
      console.warn = (...args) => {
        capturedWarnings.push(args.map(String).join(" "));
      };
      let triaged;
      try {
        triaged = runTriage(
          { event: "pr_opened", files: ["README.md"] },
          { profile: "standard-web-docker", profilesDir: badDir, jevBin: "/nonexistent/jev", useModelAdvisor: false }
        );
      } finally {
        console.warn = originalWarn;
      }

      assert.ok(capturedWarnings.length >= 1, "로드 실패 시 명시적 경고 출력 필수");
      assert.equal(triaged.ok, true);
      assert.equal(triaged.profileLoadDegraded, true);
      assert.ok(Array.isArray(triaged.warnings) && triaged.warnings.length >= 1);
      assert.equal(triaged.decision.action, "DISPATCH_ISOLATED_WORKER", "docs_chore 완화 금지");
      assert.notEqual(triaged.decision.reviewBot, null);
      assert.equal(triaged.decision.reviewWorker?.agent, "codex");
      assert.equal(triaged.decision.reviewWorker?.model, "gpt-6.3-astra");
      assert.equal(triaged.decision.fallbackReviewWorker?.requiresTrackAOnFallback, true);
      assert.equal(triaged.decision.failClosed, true);
      assert.equal(triaged.decision.failClosedReason, "PROFILE_LOAD_FALLBACK_FAIL_CLOSED");
    }

    // 3) 단독 스크립트 서브프로세스 시뮬레이션(profiles/ 누락 및 손상 JSON)
    for (const [label, targetDir, withCorruptFile] of [
      ["missing-profiles", standaloneDir, false],
      ["corrupt-profiles", standaloneCorruptDir, true],
    ]) {
      await copyFile(path.join(REPO_ROOT, "src/triage-router.mjs"), path.join(targetDir, "triage-router.mjs"));
      await copyFile(path.join(REPO_ROOT, "src/project-registry.mjs"), path.join(targetDir, "project-registry.mjs"));
      if (withCorruptFile) {
        await writeFile(
          path.join(targetDir, "profiles/standard-web-docker.json"),
          "{ broken",
          "utf8"
        );
      }

      const proc = spawnSync(
        process.execPath,
        [
          path.join(targetDir, "triage-router.mjs"),
          "--profile",
          "standard-web-docker",
          "--compact",
          "--state",
          JSON.stringify({ event: "pr_opened", files: ["README.md"] }),
        ],
        { encoding: "utf8", env: { ...process.env, JEV_BIN: "/nonexistent/jev" } }
      );
      assert.equal(proc.status, 0, `${label} stderr=${proc.stderr}`);
      assert.match(proc.stderr, /경고:.*standard-web-docker/, `${label}: stderr 경고 필수`);
      const out = JSON.parse(proc.stdout.trim());
      assert.equal(out.ok, true);
      assert.equal(out.profileLoadDegraded, true);
      assert.equal(out.decision.action, "DISPATCH_ISOLATED_WORKER");
      assert.notEqual(out.decision.reviewWorker, null);
      assert.equal(out.decision.failClosed, true);
      assert.equal(out.decision.failClosedReason, "PROFILE_LOAD_FALLBACK_FAIL_CLOSED");
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("28. [#7 PURE_DOC_ALLOW_PATTERN 정밀화] 코드 확장자(license.ts·README.js·changelog.py·docs/helper.ts)를 배제하고 순수 문서·표준 파일명만 허용한다", () => {
  assert.equal(PURE_DOC_ALLOW_PATTERN.source, SCORER_PURE_DOC_ALLOW_PATTERN.source);
  assert.equal(PURE_DOC_ALLOW_PATTERN.flags, SCORER_PURE_DOC_ALLOW_PATTERN.flags);

  const nonDocPaths = [
    "license.ts",
    "README.js",
    "changelog.py",
    "docs/helper.ts",
    "docs/license.ts",
    "docs/README.js",
    "contributing.sh",
    "notice.json",
    "authors.cjs",
    ".github/LICENSE",
    ".github/README.md",
    ".github/workflows/ci.yml",
    "packages/sub/.github/README.md",
    ".claude/commands/deploy.md",
    ".agents/skills/foo/SKILL.md",
    ".cursor/rules/policy.md",
    ".husky/README",
    "./.github/PULL_REQUEST_TEMPLATE.md",
    "a/../.github/README.md",
    "../README.md",
    ".github\\README.md",
    "a\\..\\.github\\README.md",
    "src\\auth\\prompts\\system.md",
    ".md",
    "docs/.md",
  ];

  for (const filePath of nonDocPaths) {
    assert.equal(
      PURE_DOC_ALLOW_PATTERN.test(filePath),
      false,
      `비-문서 파일이 PURE_DOC_ALLOW_PATTERN에 매칭되면 안 됨: ${filePath}`
    );
    for (const profileName of ["gon-stock03", "standard-web-docker", "minimal-3bot"]) {
      const cls = classifyFilesByPath([filePath], profileName);
      assert.notEqual(
        cls?.domain,
        "docs_chore",
        `[${profileName}] 코드/설정 파일 '${filePath}'가 docs_chore로 오분류됨`
      );
      const triaged = runTriage(
        { event: "pr_opened", files: [filePath] },
        { profile: profileName, jevBin: "/nonexistent/jev" }
      );
      assert.equal(triaged.ok, true);
      assert.notEqual(triaged.decision.reviewWorker, null, `[${profileName}] '${filePath}' 리뷰 생략 금지`);
    }
  }

  const pureDocPaths = [
    "README.md",
    "docs/guide.mdx",
    "docs/guide.markdown",
    "docs/guide.txt",
    "docs/guide.rst",
    "docs/guide.adoc",
    "docs/guide.asciidoc",
    "LICENSE",
    "README",
    "CHANGELOG",
    "CONTRIBUTING",
    "NOTICE",
    "AUTHORS",
    "COPYING",
    "packages/foo/LICENSE",
    "docs/README.MD",
    "docs/v1.2/guide.md",
  ];

  for (const filePath of pureDocPaths) {
    assert.equal(
      PURE_DOC_ALLOW_PATTERN.test(filePath),
      true,
      `순수 문서 파일이 PURE_DOC_ALLOW_PATTERN에서 누락됨: ${filePath}`
    );
    const cls = classifyFilesByPath([filePath], "standard-web-docker");
    assert.equal(cls?.domain, "docs_chore", `순수 문서 '${filePath}'는 docs_chore여야 함`);
  }
});

test("29. [PR #25 R1 Major-2] 무인자 프로파일(state.project / --require-explicit-project)의 로드 실패 Fail-Closed 및 options.profilesDir 격리를 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "triage-noarg-profile-failclosed-"));
  try {
    const stdOnlyDir = path.join(tmpDir, "std-only");
    const emptyDir = path.join(tmpDir, "empty-dir");
    const corruptDir = path.join(tmpDir, "corrupt-dir");
    const standaloneMinMissingDir = path.join(tmpDir, "standalone-min-missing");
    await mkdir(stdOnlyDir, { recursive: true });
    await mkdir(emptyDir, { recursive: true });
    await mkdir(corruptDir, { recursive: true });
    await mkdir(path.join(standaloneMinMissingDir, "profiles"), { recursive: true });

    await copyFile(
      path.join(REPO_ROOT, "profiles/standard-web-docker.json"),
      path.join(stdOnlyDir, "standard-web-docker.json")
    );
    await writeFile(path.join(corruptDir, "standard-web-docker.json"), "{ invalid-json", "utf8");
    await copyFile(
      path.join(REPO_ROOT, "src/triage-router.mjs"),
      path.join(standaloneMinMissingDir, "triage-router.mjs")
    );
    await copyFile(
      path.join(REPO_ROOT, "src/project-registry.mjs"),
      path.join(standaloneMinMissingDir, "project-registry.mjs")
    );
    await copyFile(
      path.join(REPO_ROOT, "profiles/standard-web-docker.json"),
      path.join(standaloneMinMissingDir, "profiles/standard-web-docker.json")
    );

    const captureWarnTriage = (state, opts) => {
      const originalWarn = console.warn;
      /** @type {string[]} */
      const warnings = [];
      console.warn = (...args) => {
        warnings.push(args.map(String).join(" "));
      };
      try {
        return { res: runTriage(state, opts), warnings };
      } finally {
        console.warn = originalWarn;
      }
    };

    // 1) standard-web-docker.json만 있고 minimal-3bot.json이 누락된 profilesDir -> minimal-3bot 내장 SSOT 폴백 + 경고 + 보수적 리뷰 강제
    const minRes = captureWarnTriage(
      { project: "minimal-3bot", event: "pr_opened", files: ["README.md"] },
      { profilesDir: stdOnlyDir, jevBin: "/nonexistent/jev", useModelAdvisor: false }
    );
    assert.ok(minRes.warnings.length >= 1, "minimal-3bot 누락 시 명시적 경고 필수");
    assert.match(minRes.warnings[0], /minimal-3bot/);
    assert.equal(minRes.res.ok, true);
    assert.equal(minRes.res.profile, "minimal-3bot");
    assert.equal(minRes.res.profileLoadDegraded, true);
    assert.equal(minRes.res.decision.action, "DISPATCH_ISOLATED_WORKER");
    assert.equal(minRes.res.decision.targetBot, "bot:minimal-3bot-core");
    assert.equal(minRes.res.decision.reviewBot, "bot:minimal-3bot-reviewer");
    assert.equal(minRes.res.decision.reviewWorker?.agent, "codex");
    assert.equal(minRes.res.decision.reviewWorker?.model, "gpt-6.3-astra");
    assert.equal(minRes.res.decision.fallbackReviewWorker?.requiresTrackAOnFallback, true);
    assert.equal(minRes.res.decision.failClosed, true);
    assert.equal(minRes.res.decision.failClosedReason, "PROFILE_LOAD_FALLBACK_FAIL_CLOSED");

    // 2) 빈 profilesDir -> 저장소 ../profiles 우회 차단 및 Fail-Closed
    const emptyRes = captureWarnTriage(
      { project: "standard-web-docker", event: "pr_opened", files: ["README.md"] },
      { profilesDir: emptyDir, jevBin: "/nonexistent/jev" }
    );
    assert.ok(emptyRes.warnings.length >= 1, "빈 profilesDir 시 명시적 경고 필수");
    assert.equal(emptyRes.res.ok, true);
    assert.equal(emptyRes.res.profile, "standard-web-docker");
    assert.equal(emptyRes.res.profileLoadDegraded, true);
    assert.equal(emptyRes.res.decision.action, "DISPATCH_ISOLATED_WORKER");
    assert.equal(emptyRes.res.decision.failClosed, true);
    assert.equal(emptyRes.res.decision.failClosedReason, "PROFILE_LOAD_FALLBACK_FAIL_CLOSED");

    // 3) 손상된 standard-web-docker.json -> --profile 명시 경로와 100% 동일 계약
    const corruptNoArg = captureWarnTriage(
      { project: "standard-web-docker", event: "pr_opened", files: ["README.md"] },
      { profilesDir: corruptDir, jevBin: "/nonexistent/jev" }
    );
    const corruptExplicit = captureWarnTriage(
      { event: "pr_opened", files: ["README.md"] },
      { profile: "standard-web-docker", profilesDir: corruptDir, jevBin: "/nonexistent/jev" }
    );
    assert.ok(corruptNoArg.warnings.length >= 1);
    assert.equal(corruptNoArg.res.ok, true);
    assert.equal(corruptNoArg.res.profileLoadDegraded, true);
    assert.equal(corruptNoArg.res.decision.action, corruptExplicit.res.decision.action);
    assert.equal(corruptNoArg.res.decision.reviewWorker?.model, corruptExplicit.res.decision.reviewWorker?.model);
    assert.equal(corruptNoArg.res.decision.failClosed, true);
    assert.equal(corruptNoArg.res.decision.failClosedReason, "PROFILE_LOAD_FALLBACK_FAIL_CLOSED");

    // 4) 단독 서브프로세스 --require-explicit-project + minimal-3bot 누락 시 stderr 경고 및 Fail-Closed 확인
    const proc = spawnSync(
      process.execPath,
      [
        path.join(standaloneMinMissingDir, "triage-router.mjs"),
        "--require-explicit-project",
        "--compact",
        "--state",
        JSON.stringify({ project: "minimal-3bot", event: "pr_opened", files: ["README.md"] }),
      ],
      { encoding: "utf8", env: { ...process.env, JEV_BIN: "/nonexistent/jev" } }
    );
    assert.equal(proc.status, 0, `stderr=${proc.stderr}`);
    assert.match(proc.stderr, /경고:.*minimal-3bot/, "서브프로세스 stderr 경고 필수");
    const out = JSON.parse(proc.stdout.trim());
    assert.equal(out.ok, true);
    assert.equal(out.profile, "minimal-3bot");
    assert.equal(out.profileLoadDegraded, true);
    assert.equal(out.decision.action, "DISPATCH_ISOLATED_WORKER");
    assert.equal(out.decision.failClosed, true);
    assert.equal(out.decision.failClosedReason, "PROFILE_LOAD_FALLBACK_FAIL_CLOSED");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("30. [Item #591 Option A 회귀] decideRoute 전 분기 단독 Gemini 4 복귀, 3P Sonnet 상한·구독 오류 차단, carbon↔neon 교차 반전 및 레거시 Orchestrator 호환을 검증한다", () => {
  const domains = [
    ["gon-stock03", "kis_order_ledger"],
    ["standard-web-docker", "security_infra_db"],
    ["gon-stock03", "ui_ux_frontend"],
    ["gon-stock03", "backend_general"],
    ["gon-stock03", "docs_chore"],
  ];
  const stages = ["planning_design", "feature_impl", "bug_ci_debug", "review_verify", "maintenance_ops"];

  for (const [profileName, riskDomain] of domains) {
    for (const workStage of stages) {
      for (const designNoul of [0.1, 0.85]) {
        const decision = decideRoute(
          makeAnswers({
            work_stage: { choice: workStage },
            risk_domain: { choice: riskDomain },
            needs_argon_design_audit: { noul: designNoul },
          }),
          profileName
        );
        if (decision.primaryWorker) {
          assert.doesNotMatch(
            decision.primaryWorker.model,
            /gemini-pro-orchestrator/i,
            `${profileName}/${riskDomain}/${workStage}/${designNoul}: Orchestrator 자동 기동 금지`
          );
        }
        if (decision.reviewWorker) {
          assert.equal(decision.reviewWorker.agent, "codex");
          assert.equal(decision.reviewWorker.model, "gpt-6.3-astra");
          assert.equal(decision.reviewWorker.effort, "high");
          assert.equal(decision.reviewWorker.allow3pSonnet, false);
        }
        if (decision.secondaryReviewWorker) {
          assert.deepEqual(decision.secondaryReviewWorker, {
            agent: "antigravity",
            model: "claude-opus-5-5-high",
            effort: "high",
            sameFamilyFallback: false,
            quotaBucket: "3p-weekly",
            max3pModel: "claude-opus-5-5-high",
            allow3pSonnet: false,
            useG1Credits: false,
            settings: { useG1Credits: false },
            blockOnSubscriptionError: true,
            cliArgs: [
              "--model",
              "claude-opus-5-5-high",
              "--effort",
              "high",
              "--settings",
              '{"useG1Credits":false}',
            ],
          });
        }
      }
    }
  }

  // resolveCrossReviewer + applyAuthorAgentCrossReview: 1순위 Codex Astra + 2순위 무료 3P Opus(useG1Credits:false) + 3순위 반전 Gemini
  const carbonCross = resolveCrossReviewer("antigravity|gemini-4-carbon-high", { highRisk: true });
  assert.equal(carbonCross.model, "gpt-6.3-astra");
  assert.equal(carbonCross.allow3pSonnet, false);
  assert.equal(carbonCross.secondaryReviewWorker?.agent, "antigravity");
  assert.equal(carbonCross.secondaryReviewWorker?.model, "claude-opus-5-5-high");
  assert.equal(carbonCross.secondaryReviewWorker?.useG1Credits, false);
  assert.equal(carbonCross.secondaryReviewWorker?.blockOnSubscriptionError, true);
  assert.equal(carbonCross.fallbackReviewWorker.model, "gemini-4-neon-xhigh");

  const neonCross = resolveCrossReviewer("antigravity|gemini-4-neon-high", { highRisk: false });
  assert.equal(neonCross.model, "gpt-6.3-astra");
  assert.equal(neonCross.secondaryReviewWorker?.model, "claude-opus-5-5-high");
  assert.equal(neonCross.fallbackReviewWorker.model, "gemini-4-carbon-high");

  // 레거시 Author-Agent: gemini-pro-orchestrator-neon 하위 호환 -> google 가문 인식 + Carbon High 폴백 + SSOT 사다리
  assert.equal(detectAuthorModelFamily("Author-Agent: gemini-pro-orchestrator-neon"), "google");
  const legacyPr = runTriage(
    {
      repo: "krdn/gon-orca-bots",
      event: "pr_opened",
      files: ["src/triage-router.mjs"],
      body: "Project: krdn/gon-orca-bots\nAuthor-Agent: gemini-pro-orchestrator-neon\nOrchestrator-Item: #591\n",
    },
    { jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  assert.equal(legacyPr.ok, true);
  assert.equal(legacyPr.decision.authorModelFamily, "google");
  assert.equal(legacyPr.decision.primaryWorker?.model, "gemini-4-neon-high");
  assert.equal(legacyPr.decision.reviewWorker?.model, "gpt-6.3-astra");
  assert.equal(legacyPr.decision.secondaryReviewWorker?.model, "claude-opus-5-5-high");
  assert.equal(legacyPr.decision.secondaryReviewWorker?.blockOnSubscriptionError, true);
  assert.equal(legacyPr.decision.fallbackReviewWorker?.model, "gemini-4-carbon-high");

  // unknown 작성자 고위험 승격: 1순위 Codex Astra + 2순위 무료 3P Opus(blockOnSubscriptionError: true, useG1Credits: false)
  const unknownPr = runTriage(
    {
      repo: "krdn/gon-orca-bots",
      event: "pr_opened",
      files: ["src/triage-router.mjs"],
      isExternalAuthor: true,
    },
    { jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  assert.equal(unknownPr.decision.reviewWorker?.model, "gpt-6.3-astra");
  assert.equal(unknownPr.decision.secondaryReviewWorker?.model, "claude-opus-5-5-high");
  assert.equal(unknownPr.decision.secondaryReviewWorker?.blockOnSubscriptionError, true);
});

test("32. [Item #601 회귀 가드] 비금융·비보안 대형 구현은 Neon XHigh(xhigh), 고위험 경계(KIS·보안·DB 마이그레이션·build.rs)는 Carbon High(high), 일반은 Neon High(high)로 분기한다", () => {
  // 1) 비금융·비보안 대형 구현·리팩터링·설계(argonDesignAudit === true) -> gemini-4-neon-xhigh (effort: xhigh) + Carbon High 반전 폴백
  for (const domain of ["backend_general", "ui_ux_frontend", "docs_chore"]) {
    const dec = decideRoute(
      makeAnswers({
        work_stage: { choice: "feature_impl" },
        risk_domain: { choice: domain },
        needs_argon_design_audit: { noul: 0.9 },
      }),
      "standard-web-docker"
    );
    assert.equal(dec.argonDesignAudit, true);
    assert.deepEqual(dec.primaryWorker, {
      agent: "antigravity",
      model: "gemini-4-neon-xhigh",
      effort: "xhigh",
      cliArgs: ["--model", "gemini-4-neon-xhigh"],
    });
    assert.equal(dec.reviewWorker?.agent, "codex");
    assert.equal(dec.reviewWorker?.model, "gpt-6.3-astra");
    assert.equal(dec.reviewWorker?.allow3pSonnet, false);
    assert.equal(dec.secondaryReviewWorker?.agent, "antigravity");
    assert.equal(dec.secondaryReviewWorker?.model, "claude-opus-5-5-high");
    assert.equal(dec.secondaryReviewWorker?.useG1Credits, false);
    assert.equal(dec.secondaryReviewWorker?.blockOnSubscriptionError, true);
    assert.equal(dec.fallbackReviewWorker?.model, "gemini-4-carbon-high");
    assert.equal(dec.fallbackReviewWorker?.effort, "high");
    assert.notEqual(dec.fallbackReviewWorker?.model, dec.primaryWorker.model);
  }

  // PR 경로 단락: 비금융·비보안 대형 설계 문서(docs/plans/*) -> Neon XHigh (xhigh)
  const designPlanPr = runTriage(
    { event: "pr_opened", files: ["docs/plans/feature-refactor.md"] },
    { profile: "standard-web-docker", jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  assert.equal(designPlanPr.ok, true);
  assert.equal(designPlanPr.decision.argonDesignAudit, true);
  assert.deepEqual(designPlanPr.decision.primaryWorker, {
    agent: "antigravity",
    model: "gemini-4-neon-xhigh",
    effort: "xhigh",
    cliArgs: ["--model", "gemini-4-neon-xhigh"],
  });
  assert.equal(designPlanPr.decision.fallbackReviewWorker?.model, "gemini-4-carbon-high");

  // 2) 고위험 경계: kis_order_ledger, security_infra_db, DB 마이그레이션, build.rs -> gemini-4-carbon-high (effort: high) 유지
  const highRiskPrCases = [
    { profile: "gon-stock03", files: ["server/kis-client.ts"], label: "kis_order_ledger" },
    { profile: "standard-web-docker", files: ["src/auth/session.ts"], label: "security_infra_db" },
    { profile: "standard-web-docker", files: ["migrations/20261213_add_orders.sql"], label: "DB 마이그레이션(SQL)" },
    { profile: "standard-web-docker", files: ["prisma/schema.prisma"], label: "DB 마이그레이션(Prisma)" },
    { profile: "standard-web-docker", files: ["crates/api/build.rs"], label: "Rust build.rs" },
  ];
  for (const tc of highRiskPrCases) {
    const res = runTriage(
      { event: "pr_opened", files: tc.files },
      { profile: tc.profile, jevBin: "/nonexistent/jev", useModelAdvisor: false }
    );
    assert.equal(res.ok, true, `${tc.label} 트리아지 실패`);
    assert.deepEqual(
      res.decision.primaryWorker,
      {
        agent: "antigravity",
        model: "gemini-4-carbon-high",
        effort: "high",
        cliArgs: ["--model", "gemini-4-carbon-high", "--effort", "high"],
      },
      `${tc.label}는 gemini-4-carbon-high (effort: high) 유지 필수`
    );
    assert.equal(res.decision.reviewWorker?.agent, "codex");
    assert.equal(res.decision.reviewWorker?.model, "gpt-6.3-astra");
    assert.equal(res.decision.secondaryReviewWorker?.agent, "antigravity");
    assert.equal(res.decision.secondaryReviewWorker?.model, "claude-opus-5-5-high");
    assert.equal(res.decision.fallbackReviewWorker?.model, "gemini-4-neon-xhigh");
  }

  // 3) 일반 백엔드·UI -> gemini-4-neon-high (effort: high), 단순 문서 -> gemini-4-hydrogen-medium (effort: medium) 유지
  for (const domain of ["backend_general", "ui_ux_frontend"]) {
    const std = decideRoute(
      makeAnswers({
        work_stage: { choice: "feature_impl" },
        risk_domain: { choice: domain },
        needs_argon_design_audit: { noul: 0.1 },
      }),
      "standard-web-docker"
    );
    assert.equal(std.argonDesignAudit, false);
    assert.deepEqual(std.primaryWorker, {
      agent: "antigravity",
      model: "gemini-4-neon-high",
      effort: "high",
      cliArgs: ["--model", "gemini-4-neon-high", "--effort", "high"],
    });
  }
  const simpleDocs = decideRoute(
    makeAnswers({
      work_stage: { choice: "maintenance_ops" },
      risk_domain: { choice: "docs_chore" },
      needs_argon_design_audit: { noul: 0.05 },
    }),
    "standard-web-docker"
  );
  assert.deepEqual(simpleDocs.primaryWorker, {
    agent: "antigravity",
    model: "gemini-4-hydrogen-medium",
    effort: "medium",
    cliArgs: ["--model", "gemini-4-hydrogen-medium", "--effort", "medium"],
  });

  // 4) [PR #29 R3 회귀] Antigravity -xhigh 접미 모델은 cliArgs에 --effort를 중복 추가하지 않음(메타 effort: "xhigh"는 유지)
  assert.deepEqual(
    buildWorkerModelCliArgs({ agent: "antigravity", model: "gemini-4-neon-xhigh", effort: "xhigh" }),
    ["--model", "gemini-4-neon-xhigh"]
  );
  assert.deepEqual(
    buildWorkerModelCliArgs({ agent: "antigravity", model: "gemini-4-hydrogen-xhigh", effort: "xhigh" }),
    ["--model", "gemini-4-hydrogen-xhigh"]
  );
  assert.deepEqual(
    buildWorkerModelCliArgs({ model: "gemini-4-neon-xhigh", effort: "xhigh" }),
    ["--model", "gemini-4-neon-xhigh"]
  );
  assert.equal(
    buildWorkerModelCliArgs({ agent: "antigravity", model: "gemini-4-neon-xhigh", effort: "xhigh" }).includes("--effort"),
    false
  );
});

test("34. [PR #30 R1 M1 & N1 회귀] lock 없는 프로파일 핵심 고위험 도메인의 isCriticalDomain·highRisk 반전 감사 및 detectAuthorModelFamily sol 오탐 방지를 검증한다", () => {
  const locklessProfile = {
    project: "lockless-security-app",
    criticalDomainKey: "security_infra_db",
    exclusiveLockKey: null,
    bots: {
      orchestrator: "bot:dev-orchestrator",
      core: "bot:dev-core",
      ui: "bot:dev-core",
      reviewer: "bot:dev-reviewer",
      ops: "bot:dev-core",
    },
    pathRules: {
      critical: [/^infra\//i, /^auth\//i],
      ui: [/^src\/ui\//i],
      docsOnly: [/^docs\//i],
    },
  };

  // 1) decideRoute 모든 분기에 boolean isCriticalDomain 일관 포함
  const criticalDecision = decideRoute(
    makeAnswers({
      work_stage: { choice: "feature_impl" },
      risk_domain: { choice: "security_infra_db" },
      needs_argon_design_audit: { noul: 0.05 },
    }),
    locklessProfile
  );
  assert.equal(criticalDecision.isCriticalDomain, true);
  assert.equal(criticalDecision.exclusiveResourceLock, false);
  assert.equal(criticalDecision.argonDesignAudit, false);

  const stdDecision = decideRoute(
    makeAnswers({
      work_stage: { choice: "feature_impl" },
      risk_domain: { choice: "backend_general" },
      needs_argon_design_audit: { noul: 0.05 },
    }),
    locklessProfile
  );
  assert.equal(stdDecision.isCriticalDomain, false);

  const hardGateDecision = decideRoute(
    makeAnswers({
      risk_domain: { choice: "security_infra_db" },
      touches_hard_gate: { noul: 0.95 },
    }),
    locklessProfile
  );
  assert.equal(hardGateDecision.isCriticalDomain, true);

  const docsDecision = decideRoute(
    makeAnswers({
      work_stage: { choice: "maintenance_ops" },
      risk_domain: { choice: "docs_chore" },
      needs_argon_design_audit: { noul: 0.05 },
    }),
    locklessProfile
  );
  assert.equal(docsDecision.isCriticalDomain, false);

  // 2) exclusiveLockKey: null 프로파일에서 security_infra_db + argonDesignAudit: false일 때
  //    Claude/Codex 작성 PR이 applyAuthorAgentCrossReview를 거쳐 gemini-4-carbon-high 반전 감사를 배정받는다.
  for (const authorAgent of ["claude|claude-sonnet-5-5", "codex|gpt-6.2-sol"]) {
    const prRes = runTriage(
      {
        event: "pr_opened",
        project: "lockless-security-app",
        authorAgent,
        files: ["auth/token-verifier.ts"],
      },
      { profile: locklessProfile, useModelAdvisor: false }
    );
    assert.equal(prRes.decision.isCriticalDomain, true);
    assert.equal(prRes.decision.exclusiveResourceLock, false);
    assert.equal(prRes.decision.argonDesignAudit, false);
    assert.equal(prRes.decision.reviewWorker.agent, "antigravity");
    assert.equal(
      prRes.decision.reviewWorker.model,
      "gemini-4-carbon-high",
      `lockless 고위험 ${authorAgent} PR은 gemini-4-carbon-high 반전 감사 필수`
    );
    assert.equal(prRes.decision.fallbackReviewWorker?.model, "gemini-4-neon-xhigh");
  }

  // 3) N1: detectAuthorModelFamily는 모델 ID 문맥의 OpenAI/Codex만 openai로 판별하고 일반 영단어 sol/astra는 오탐하지 않는다.
  for (const openaiVal of [
    "codex|gpt-6.2-sol",
    "gpt-6.3-astra",
    "Codex (GPT-6.2-Sol)",
    "openai/gpt-5.4",
    "o3-mini",
    "astra-6.2",
  ]) {
    assert.equal(detectAuthorModelFamily(openaiVal), "openai", `openai 판별 유지 필수: ${openaiVal}`);
  }
  for (const nonOpenaiVal of ["sol", "sol-bot", "Team Sol", "sol/developer", "astra"]) {
    assert.equal(detectAuthorModelFamily(nonOpenaiVal), "unknown", `일반 영단어 오탐 금지: ${nonOpenaiVal}`);
  }
});

test("35. [Gemini Helium 1-A 회귀] helium 1급 서브모델·가문 판별, -xhigh --effort 중복 방지 및 Carbon/Neon/Helium 반전 가드 불변을 검증한다", () => {
  // 1) detectGeminiSubmodel: gemini-helium-* (-4- 없음) 및 접두사 정규화
  for (const heliumVal of [
    "gemini-helium-high",
    "gemini-helium-medium",
    "gemini-helium-xhigh",
    "gemini-helium",
    "antigravity|gemini-helium-high",
    "Author-Agent: antigravity|gemini-helium-xhigh",
    "Gemini Helium (High)",
  ]) {
    assert.equal(detectGeminiSubmodel(heliumVal), "helium", `helium 서브모델 인식 필수: ${heliumVal}`);
  }
  assert.equal(detectGeminiSubmodel("gemini-4-carbon-high"), "carbon");
  assert.equal(detectGeminiSubmodel("gemini-4-neon-xhigh"), "neon");
  assert.equal(detectGeminiSubmodel("gemini-4-hydrogen-high"), "hydrogen");
  assert.equal(detectGeminiSubmodel("claude-sonnet-5-5-high"), null);

  // 2) detectAuthorModelFamily: helium 가문 google 분류
  for (const googleVal of [
    "gemini-helium-high",
    "gemini-helium-xhigh",
    "antigravity|gemini-helium-medium",
    "Helium XHigh",
    "helium",
  ]) {
    assert.equal(detectAuthorModelFamily(googleVal), "google", `google 가문 분류 필수: ${googleVal}`);
  }

  // 3) gemini-helium-xhigh (-xhigh 접미사, -4- 없음) --effort 중복 방지 호환성
  assert.equal(isAntigravityXHighSuffixModel("gemini-helium-xhigh", "antigravity"), true);
  assert.equal(isAntigravityXHighSuffixModel("antigravity|gemini-helium-xhigh"), true);
  assert.equal(isAntigravityXHighSuffixModel("gemini-helium-high", "antigravity"), false);
  assert.deepEqual(
    buildWorkerModelCliArgs({ agent: "antigravity", model: "gemini-helium-xhigh", effort: "xhigh" }),
    ["--model", "gemini-helium-xhigh"]
  );
  assert.deepEqual(
    buildWorkerModelCliArgs({ agent: "antigravity", model: "gemini-helium-high", effort: "high" }),
    ["--model", "gemini-helium-high", "--effort", "high"]
  );

  // 4) Carbon / Neon / Helium 간 동일 가문 반전 및 3대 표식 절대 불변
  const heliumHighCross = resolveCrossReviewer("antigravity|gemini-helium-high", { highRisk: true });
  assert.equal(heliumHighCross.model, "gpt-6.3-astra");
  assert.equal(heliumHighCross.fallbackReviewWorker.model, "gemini-4-carbon-high");
  assert.equal(heliumHighCross.fallbackReviewWorker.sameFamilyFallback, true);
  assert.equal(heliumHighCross.fallbackReviewWorker.requiresTrackAOnFallback, true);
  assert.equal(heliumHighCross.fallbackReviewWorker.requiresOwnerConfirmationOnFallback, true);

  const heliumStdCross = resolveCrossReviewer("antigravity|gemini-helium-high", { highRisk: false });
  assert.equal(heliumStdCross.model, "gpt-6.3-astra");
  assert.equal(heliumStdCross.fallbackReviewWorker.model, "gemini-4-neon-high");
  assert.equal(heliumStdCross.fallbackReviewWorker.sameFamilyFallback, true);
  assert.equal(heliumStdCross.fallbackReviewWorker.requiresTrackAOnFallback, true);
  assert.equal(heliumStdCross.fallbackReviewWorker.requiresOwnerConfirmationOnFallback, true);

  const heliumXHighPr = runTriage(
    {
      event: "pr_opened",
      project: "krdn/gon-orca-bots",
      authorAgent: "antigravity|gemini-helium-xhigh",
      files: ["src/triage-router.mjs"],
      isCrossRepository: false,
      isExternalAuthor: false,
    },
    { profile: "standard-web-docker", useModelAdvisor: false }
  );
  assert.equal(heliumXHighPr.decision.authorModelFamily, "google");
  assert.equal(heliumXHighPr.decision.reviewWorker.model, "gpt-6.3-astra");
  assert.equal(heliumXHighPr.decision.fallbackReviewWorker.model, "gemini-4-neon-high");
  assert.equal(heliumXHighPr.decision.fallbackReviewWorker.sameFamilyFallback, true);
  assert.equal(heliumXHighPr.decision.fallbackReviewWorker.requiresTrackAOnFallback, true);
  assert.equal(heliumXHighPr.decision.fallbackReviewWorker.requiresOwnerConfirmationOnFallback, true);
  assert.equal(heliumXHighPr.decision.executionIsolation.tier, "fast_path");
  assert.equal(heliumXHighPr.decision.executionIsolation.sandboxRequired, false);
});

test("36. 실행 신뢰 등급 분류(classifyExecutionTrust): 신뢰 내부 Fast-Path 무회귀 및 외부 포크·웹수집·서드파티 MCP untrusted_sandbox 격리 판정", () => {
  // 1) 신뢰 내부 PR: fast_path 유지, 기존 action/worktreeMode 100% 불변
  const trustedPr = runTriage(
    {
      event: "pr_opened",
      project: "krdn/gon-orca-bots",
      files: ["src/triage-router.mjs"],
      isFork: false,
      authorAssociation: "OWNER",
    },
    { profile: "standard-web-docker", jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  assert.equal(trustedPr.ok, true);
  assert.equal(trustedPr.decision.action, "DISPATCH_ISOLATED_WORKER");
  assert.equal(trustedPr.decision.worktreeMode, "new-child");
  assert.deepEqual(trustedPr.decision.executionIsolation, {
    tier: "fast_path",
    sandboxRequired: false,
    recommendedBackend: "none",
    networkPolicy: "host",
    recommendedProfile: null,
    zeroCredentialsInSandbox: false,
    reasons: [],
  });

  // 2) 외부 포크 PR (isFork: true) -> untrusted_sandbox + fork-pr-verify (network: none, 시크릿 0B)
  const forkPr = runTriage(
    {
      event: "pr_opened",
      project: "krdn/gon-orca-bots",
      files: ["src/triage-router.mjs"],
      isFork: true,
      authorAssociation: "FIRST_TIME_CONTRIBUTOR",
    },
    { profile: "standard-web-docker", jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  assert.equal(forkPr.ok, true);
  assert.equal(forkPr.decision.executionIsolation.tier, "untrusted_sandbox");
  assert.equal(forkPr.decision.executionIsolation.sandboxRequired, true);
  assert.equal(forkPr.decision.executionIsolation.recommendedBackend, "bwrap");
  assert.equal(forkPr.decision.executionIsolation.networkPolicy, "none");
  assert.equal(forkPr.decision.executionIsolation.recommendedProfile, "fork-pr-verify");
  assert.equal(forkPr.decision.executionIsolation.zeroCredentialsInSandbox, true);
  assert.ok(forkPr.decision.executionIsolation.reasons.includes("external_fork_pr"));
  assert.ok(forkPr.decision.executionIsolation.reasons.includes("external_author_first_time_contributor"));

  // 3) headRepo != baseRepo 교차 저장소 PR 감지
  const crossRepoTrust = classifyExecutionTrust({
    event: "pr_opened",
    headRepo: "outsider/gon-orca-bots",
    baseRepo: "krdn/gon-orca-bots",
  });
  assert.equal(crossRepoTrust.tier, "untrusted_sandbox");
  assert.equal(crossRepoTrust.recommendedProfile, "fork-pr-verify");

  // 4) 웹 수집기 워크로드 -> web-fetch-isolated + egress-gateway
  const webTrust = classifyExecutionTrust({ workloadKind: "web_scraper" });
  assert.equal(webTrust.tier, "untrusted_sandbox");
  assert.equal(webTrust.recommendedProfile, "web-fetch-isolated");
  assert.equal(webTrust.networkPolicy, "egress-gateway");
  assert.equal(webTrust.zeroCredentialsInSandbox, true);

  // 5) 서드파티 MCP 워크로드 -> mcp-untrusted + egress-gateway
  const mcpTrust = classifyExecutionTrust({ workloadKind: "third_party_mcp" });
  assert.equal(mcpTrust.tier, "untrusted_sandbox");
  assert.equal(mcpTrust.recommendedProfile, "mcp-untrusted");
  assert.equal(mcpTrust.networkPolicy, "egress-gateway");
  assert.equal(mcpTrust.zeroCredentialsInSandbox, true);

  // 6) [R2 m-1] 무효/오류 입력 및 Fail-Closed 폴백은 fast_path가 아닌 untrusted_sandbox(Fail-Closed) 반환
  for (const invalidInput of [null, undefined, "raw-text", [], 123]) {
    const fc = classifyExecutionTrust(invalidInput);
    assert.equal(fc.tier, "untrusted_sandbox");
    assert.equal(fc.sandboxRequired, true);
    assert.equal(fc.networkPolicy, "none");
    assert.equal(fc.zeroCredentialsInSandbox, true);
  }
  const jevFailRes = runTriage(
    { event: "manual_task", project: "krdn/gon-orca-bots" },
    { profile: "standard-web-docker", jevBin: "/nonexistent/jev-r2-test", useModelAdvisor: false }
  );
  assert.equal(jevFailRes.ok, false);
  assert.equal(jevFailRes.decision.executionIsolation.tier, "untrusted_sandbox");
  assert.equal(jevFailRes.decision.executionIsolation.sandboxRequired, true);
  assert.equal(jevFailRes.decision.executionIsolation.zeroCredentialsInSandbox, true);

  // 7) [R2 m-1] MANNEQUIN · isBot · author.is_bot · dependabot 작성자 신호 -> untrusted_sandbox
  const mannequinTrust = classifyExecutionTrust({
    event: "pr_opened",
    authorAssociation: "MANNEQUIN",
  });
  assert.equal(mannequinTrust.tier, "untrusted_sandbox");
  assert.ok(mannequinTrust.reasons.includes("external_author_mannequin"));

  const botFlagTrust = classifyExecutionTrust({ event: "pr_opened", isBot: true });
  assert.equal(botFlagTrust.tier, "untrusted_sandbox");
  assert.equal(botFlagTrust.sandboxRequired, true);

  const authorBotTrust = classifyExecutionTrust({
    event: "pr_opened",
    author: { is_bot: true, login: "renovate[bot]" },
  });
  assert.equal(authorBotTrust.tier, "untrusted_sandbox");

  const dependabotTrust = classifyExecutionTrust({
    event: "pr_opened",
    author: { login: "dependabot[bot]" },
  });
  assert.equal(dependabotTrust.tier, "untrusted_sandbox");
  assert.ok(dependabotTrust.reasons.includes("bot_author_dependabot"));
});

test("37. [1R Major 7 회귀] 정적 경로·static_fallback 전 구간에서 claude-sonnet-5-5 퇴출 및 3P useG1Credits:false 강제 주입을 검증한다", () => {
  // 1) 일반 Gemini PR(highRisk: false) -> claude-sonnet-5-5-high 절대 미반환, 1순위 Astra → 2순위 3P Opus(--settings useG1Credits:false)
  const stdCross = resolveCrossReviewer("antigravity|gemini-4-neon-high", { highRisk: false });
  assert.notEqual(stdCross.model, "claude-sonnet-5-5-high");
  assert.equal(stdCross.agent, "codex");
  assert.equal(stdCross.model, "gpt-6.3-astra");
  assert.equal(stdCross.secondaryReviewWorker.agent, "antigravity");
  assert.equal(stdCross.secondaryReviewWorker.model, "claude-opus-5-5-high");
  assert.equal(stdCross.secondaryReviewWorker.useG1Credits, false);
  assert.ok(stdCross.secondaryReviewWorker.cliArgs.includes("--settings"));
  assert.ok(stdCross.secondaryReviewWorker.cliArgs.includes('{"useG1Credits":false}'));

  // 2) 프로파일 부재 static_fallback 시에도 Sonnet 미반환 + quotaUnverifiedFailClosed 경고 메타 기록
  const fallbackRes = runTriage(
    {
      repo: "krdn/gon-orca-bots",
      event: "pr_opened",
      files: ["src/triage-router.mjs"],
      authorAgent: "antigravity|gemini-4-neon-high",
    },
    { advisorHome: "/nonexistent/advisor-home-major7", advisorOffline: true }
  );
  assert.equal(fallbackRes.ok, true);
  assert.equal(fallbackRes.decision.reviewAdvisor.source, "static_fallback");
  assert.equal(fallbackRes.decision.reviewAdvisor.quotaUnverifiedFailClosed, true);
  assert.equal(fallbackRes.decision.reviewAdvisor.ownerEscalationRequired, true);
  assert.notEqual(fallbackRes.decision.reviewWorker?.model, "claude-sonnet-5-5-high");
  assert.equal(fallbackRes.decision.reviewWorker?.model, "gpt-6.3-astra");
  assert.ok(fallbackRes.decision.secondaryReviewWorker?.cliArgs.includes('{"useG1Credits":false}'));

  // 3) 구 Sonnet 정적 워커 객체가 직접 오버레이에 주입돼도 SSOT 필터가 차단(null + retiredModelBlocked: true)
  const legacyInjected = applyModelAdvisorReviewOverlay(
    {
      action: "DISPATCH_ISOLATED_WORKER",
      reviewWorker: { agent: "antigravity", model: "claude-sonnet-5-5-high", effort: "high" },
      secondaryReviewWorker: null,
      fallbackReviewWorker: null,
    },
    { project: "krdn/gon-orca-bots", event: "pr_opened", files: ["src/x.mjs"] },
    { advisorHome: "/nonexistent/advisor-home-major7", advisorOffline: true }
  );
  assert.equal(legacyInjected.reviewWorker, null);
  assert.equal(legacyInjected.reviewAdvisor.retiredModelBlocked, true);

  // 4) [R2 Major 7 회귀] static_fallback 시 Opus 기존 CLI의 useG1Credits:true 재구성 + 3순위 fallbackReviewWorker Sonnet 제거
  const r2LegacyOverlay = applyModelAdvisorReviewOverlay(
    {
      action: "DISPATCH_ISOLATED_WORKER",
      reviewWorker: {
        agent: "antigravity",
        model: "claude-opus-5-5-high",
        effort: "high",
        useG1Credits: true,
        cliArgs: ["--model", "claude-opus-5-5-high", "--settings", '{"useG1Credits":true}'],
      },
      secondaryReviewWorker: {
        agent: "antigravity",
        model: "claude-opus-5-5-high",
        effort: "high",
        cliArgs: ["--model", "claude-opus-5-5-high", '--settings={"useG1Credits":true,"custom":1}'],
      },
      fallbackReviewWorker: {
        agent: "antigravity",
        model: "claude-sonnet-5-5-high",
        effort: "high",
      },
    },
    { project: "krdn/gon-orca-bots", event: "pr_opened", files: ["src/x.mjs"] },
    { advisorHome: "/nonexistent/advisor-home-major7-r2", advisorOffline: true }
  );
  assert.equal(r2LegacyOverlay.reviewAdvisor.source, "static_fallback");
  assert.equal(r2LegacyOverlay.reviewAdvisor.retiredModelBlocked, true);
  assert.equal(r2LegacyOverlay.reviewWorker.useG1Credits, false);
  assert.equal(r2LegacyOverlay.reviewWorker.settings.useG1Credits, false);
  assert.equal(
    r2LegacyOverlay.reviewWorker.cliArgs.some((a) => String(a).includes('"useG1Credits":true')),
    false,
    "기존 CLI의 useG1Credits:true는 반드시 제거돼야 함"
  );
  assert.ok(r2LegacyOverlay.reviewWorker.cliArgs.includes('{"useG1Credits":false}'));

  // --settings=... 형태도 useG1Credits:false로 강제 덮어쓰고 안전 키는 보존
  const secSettingsIdx = r2LegacyOverlay.secondaryReviewWorker.cliArgs.indexOf("--settings");
  assert.ok(secSettingsIdx >= 0);
  const parsedSecSettings = JSON.parse(r2LegacyOverlay.secondaryReviewWorker.cliArgs[secSettingsIdx + 1]);
  assert.equal(parsedSecSettings.useG1Credits, false);
  assert.equal(parsedSecSettings.custom, 1);

  // 3순위 fallbackReviewWorker를 포함한 3슬롯 모두 퇴출 Sonnet 0건
  assert.equal(r2LegacyOverlay.fallbackReviewWorker, null);
  for (const slot of [
    r2LegacyOverlay.reviewWorker,
    r2LegacyOverlay.secondaryReviewWorker,
    r2LegacyOverlay.fallbackReviewWorker,
  ]) {
    assert.equal(Boolean(slot && /claude-sonnet-5-5/i.test(String(slot.model || ""))), false);
  }
});

test("38. [R3 Major 7 회귀] static_fallback 3슬롯의 worker.model↔cliArgs 불일치·CLI 내 Sonnet 및 비-3P 유료 G1 설정을 완전 차단한다", () => {
  const mismatchOverlay = applyModelAdvisorReviewOverlay(
    {
      action: "DISPATCH_ISOLATED_WORKER",
      reviewWorker: {
        agent: "antigravity",
        model: "claude-opus-5-5-high",
        effort: "high",
        cliArgs: ["--model", "claude-sonnet-5-5-high"],
      },
      secondaryReviewWorker: {
        agent: "antigravity",
        model: "gemini-4-neon-high",
        effort: "high",
        cliArgs: ["--model", "claude-opus-5-5-high", "--settings", '{"useG1Credits":true}'],
      },
      fallbackReviewWorker: {
        agent: "antigravity",
        model: "claude-opus-5-5-high",
        effort: "high",
        cliArgs: ["--model=claude-sonnet-5-5-high"],
      },
    },
    { project: "krdn/gon-orca-bots", event: "pr_opened", files: ["src/x.mjs"] },
    { advisorHome: "/nonexistent/advisor-home-major7-r3", advisorOffline: true }
  );

  assert.equal(mismatchOverlay.reviewAdvisor.source, "static_fallback");

  const slots = [
    mismatchOverlay.reviewWorker,
    mismatchOverlay.secondaryReviewWorker,
    mismatchOverlay.fallbackReviewWorker,
  ];
  for (const slot of slots) {
    assert.ok(slot, "유효한 SSOT 모델 슬롯은 정규화되어 유지되어야 함");
    const args = slot.cliArgs || [];
    // 1) 퇴출 Sonnet 토큰 0건
    assert.equal(
      args.some((t) => /claude-sonnet-5-5/i.test(String(t))),
      false,
      `CLI에 Sonnet 잔존 금지: ${JSON.stringify(args)}`
    );
    // 2) useG1Credits:true 0건
    assert.equal(
      args.some((t) => /"useG1Credits"\s*:\s*true/i.test(String(t))),
      false,
      `CLI에 useG1Credits:true 잔존 금지: ${JSON.stringify(args)}`
    );
    // 3) --model 인자가 정확히 1회이며 worker.model과 일치
    const modelFlags = args.filter((t) => t === "--model" || String(t).startsWith("--model="));
    assert.equal(modelFlags.length, 1);
    const modelIdx = args.indexOf("--model");
    assert.ok(modelIdx >= 0);
    assert.equal(args[modelIdx + 1], slot.model);
  }

  // 1·3순위 3P Opus 슬롯은 단일 useG1Credits:false 강제
  for (const opusSlot of [mismatchOverlay.reviewWorker, mismatchOverlay.fallbackReviewWorker]) {
    assert.equal(opusSlot.model, "claude-opus-5-5-high");
    assert.equal(opusSlot.useG1Credits, false);
    const sIdx = opusSlot.cliArgs.indexOf("--settings");
    assert.ok(sIdx >= 0);
    assert.deepEqual(JSON.parse(opusSlot.cliArgs[sIdx + 1]), { useG1Credits: false });
  }

  // 2순위 Gemini 슬롯은 --model gemini-4-neon-high로 정규화되고 유료 G1 --settings 완전 제거
  assert.equal(mismatchOverlay.secondaryReviewWorker.model, "gemini-4-neon-high");
  assert.equal(mismatchOverlay.secondaryReviewWorker.cliArgs.includes("--settings"), false);
  assert.equal(mismatchOverlay.secondaryReviewWorker.cliArgs.includes("claude-opus-5-5-high"), false);

  // [R4 신규 Minor N1 회귀] 3슬롯 모두 구형 CLI의 --agent codex / --agent=codex 불일치 플래그 완전 제거
  const agentMismatchOverlay = applyModelAdvisorReviewOverlay(
    {
      action: "DISPATCH_ISOLATED_WORKER",
      reviewWorker: {
        agent: "antigravity",
        model: "claude-opus-5-5-high",
        effort: "high",
        cliArgs: ["--agent", "codex"],
      },
      secondaryReviewWorker: {
        agent: "antigravity",
        model: "claude-opus-5-5-high",
        effort: "high",
        cliArgs: ["--agent=codex"],
      },
      fallbackReviewWorker: {
        agent: "antigravity",
        model: "claude-opus-5-5-high",
        effort: "high",
        cliArgs: ["--agent", "codex", "--agent=codex"],
      },
    },
    { project: "krdn/gon-orca-bots", event: "pr_opened", files: ["src/x.mjs"] },
    { advisorHome: "/nonexistent/advisor-home-r4-n1", advisorOffline: true }
  );
  for (const slot of [
    agentMismatchOverlay.reviewWorker,
    agentMismatchOverlay.secondaryReviewWorker,
    agentMismatchOverlay.fallbackReviewWorker,
  ]) {
    assert.ok(slot);
    assert.equal(slot.agent, "antigravity");
    assert.equal(slot.cliArgs.includes("--agent"), false);
    assert.equal(slot.cliArgs.some((t) => String(t).startsWith("--agent=")), false);
    assert.equal(slot.cliArgs.includes("codex"), false);
    assert.deepEqual(slot.cliArgs, [
      "--model",
      "claude-opus-5-5-high",
      "--effort",
      "high",
      "--settings",
      '{"useG1Credits":false}',
    ]);
  }
});

test("42. [Wave 1B-1] dev-ui 일몰(bot:dev-core + useOrcaBrowser:true), twin-steward 및 security-warden 전문 봇 정밀 분기와 Hard Gate·일반 보안 코드 bot:dev-core 유지를 검증한다", () => {
  // 1) gon-stock03 일반 UI -> bot:dev-core + useOrcaBrowser: true (classifyFilesByPath 4도메인 출력 불변)
  const stockUiPr = runTriage(
    { repo: "krdn/gon-stock03", event: "pr_opened", files: ["src/components/OrderPanel.tsx"] },
    { jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  assert.equal(stockUiPr.ok, true);
  assert.equal(stockUiPr.fileClassification?.domain, "ui_ux_frontend");
  assert.equal(stockUiPr.decision.targetBot, "bot:dev-core");
  assert.equal(stockUiPr.decision.useOrcaBrowser, true);

  // 2) 타 저장소 순수 온톨로지 경로(!isCriticalDomain) -> bot:twin-steward
  const stockOntologyPr = runTriage(
    {
      repo: "krdn/gon-stock03",
      event: "pr_opened",
      files: ["src/pages/ontology/Overview.tsx", "tests/browser/ontology.spec.ts"],
    },
    { jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  assert.equal(stockOntologyPr.ok, true);
  assert.equal(stockOntologyPr.fileClassification?.domain, "ui_ux_frontend");
  assert.equal(stockOntologyPr.decision.targetBot, "bot:twin-steward");
  assert.equal(stockOntologyPr.decision.useOrcaBrowser, true);

  const genericOntologyDirPr = runTriage(
    {
      repo: "krdn/gon-orca-bots",
      event: "pr_opened",
      files: ["ontology/graph.json"],
    },
    { jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  assert.equal(genericOntologyDirPr.ok, true);
  assert.equal(genericOntologyDirPr.fileClassification?.domain, "backend_general");
  assert.equal(genericOntologyDirPr.decision.targetBot, "bot:twin-steward");

  // 3) 온톨로지 혼합 변경(비온톨로지 UI·KIS 핵심 경로·auth 핵심 경로) -> bot:dev-core 유지
  const mixedOntologyUi = runTriage(
    {
      repo: "krdn/gon-stock03",
      event: "pr_opened",
      files: ["src/pages/ontology/Overview.tsx", "src/pages/Dashboard.tsx"],
    },
    { jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  assert.equal(mixedOntologyUi.decision.targetBot, "bot:dev-core");
  assert.equal(mixedOntologyUi.decision.useOrcaBrowser, true);

  const ontologyPlusKis = runTriage(
    {
      repo: "krdn/gon-stock03",
      event: "pr_opened",
      files: ["src/pages/ontology/Overview.tsx", "server/kis/order.ts"],
    },
    { jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  assert.equal(ontologyPlusKis.fileClassification?.domain, "kis_order_ledger");
  assert.equal(ontologyPlusKis.decision.targetBot, "bot:dev-core");

  const criticalAuthOntology = runTriage(
    {
      repo: "krdn/gon-orca-bots",
      event: "pr_opened",
      files: ["src/auth/ontology.ts"],
    },
    { jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  assert.equal(criticalAuthOntology.fileClassification?.domain, "security_infra_db");
  assert.equal(criticalAuthOntology.decision.isCriticalDomain, true);
  assert.equal(criticalAuthOntology.decision.targetBot, "bot:dev-core");

  // 4) security-warden 경로 분기: 변경 파일 전수가 decepticon-defense 스킬 경로일 때만 bot:security-warden
  for (const skillFile of [
    ".agents/skills/decepticon-defense/SKILL.md",
    ".claude/skills/decepticon-defense/rules.yaml",
    "skills/decepticon-defense/SKILL.md",
    "nested/skills/decepticon-defense/audit.sh",
  ]) {
    const secSkillPr = runTriage(
      { repo: "krdn/gon-orca-bots", event: "pr_opened", files: [skillFile] },
      { jevBin: "/nonexistent/jev", useModelAdvisor: false }
    );
    assert.equal(secSkillPr.ok, true, skillFile);
    assert.equal(secSkillPr.decision.targetBot, "bot:security-warden", `${skillFile} -> bot:security-warden`);
  }

  // decepticon-defense + 일반 파일 혼합 PR -> bot:dev-core 유지
  const mixedSecSkillPr = runTriage(
    {
      repo: "krdn/gon-orca-bots",
      event: "pr_opened",
      files: [".agents/skills/decepticon-defense/SKILL.md", "Dockerfile"],
    },
    { jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  assert.equal(mixedSecSkillPr.decision.targetBot, "bot:dev-core");

  // 5) security-warden 구조화 event/workloadKind 4종 분기 및 Hard Gate 최우선 차단
  for (const ev of ["security_drift", "security_audit", "decepticon_sync", "host_hardening_audit"]) {
    const byEvent = decideRoute(
      makeAnswers({
        work_stage: { choice: "maintenance_ops" },
        risk_domain: { choice: "kis_order_ledger" },
        touches_hard_gate: { noul: 0.05 },
      }),
      "gon-stock03",
      { event: ev }
    );
    assert.equal(byEvent.targetBot, "bot:security-warden", `event=${ev}`);

    const byWorkload = decideRoute(
      makeAnswers({
        work_stage: { choice: "review_verify" },
        risk_domain: { choice: "backend_general" },
        touches_hard_gate: { noul: 0.05 },
      }),
      "gon-stock03",
      { workloadKind: ev }
    );
    assert.equal(byWorkload.targetBot, "bot:security-warden", `workloadKind=${ev}`);

    // Hard Gate 접촉 시 security-warden으로 보내지 않고 BLOCK_REQUIRE_USER_APPROVAL(targetBot: null) 유지
    const blockedHardGate = decideRoute(
      makeAnswers({
        work_stage: { choice: "maintenance_ops" },
        risk_domain: { choice: "kis_order_ledger" },
        touches_hard_gate: { noul: 0.9 },
      }),
      "gon-stock03",
      { event: ev }
    );
    assert.equal(blockedHardGate.action, "BLOCK_REQUIRE_USER_APPROVAL");
    assert.equal(blockedHardGate.targetBot, null);
  }

  // 6) 일반 저장소 보안·금융 코드 PR(server/auth/*, Dockerfile, server/kis.ts)은 절대 security-warden으로 가지 않고 bot:dev-core 유지
  for (const [repo, file] of [
    ["krdn/gon-orca-bots", "server/auth/login.ts"],
    ["krdn/gon-orca-bots", "Dockerfile"],
    ["krdn/gon-stock03", "server/kis.ts"],
  ]) {
    const codePr = runTriage(
      { repo, event: "pr_opened", workloadKind: "security_audit", files: [file] },
      { jevBin: "/nonexistent/jev", useModelAdvisor: false }
    );
    assert.equal(codePr.ok, true, `${repo}:${file}`);
    assert.equal(codePr.decision.targetBot, "bot:dev-core", `${repo}:${file} 코드 PR은 bot:dev-core 유지 필수`);
  }
});

test("43. [PR #47 1R 감사 M7 · Minor 2·3 · Nit 1 회귀] 백슬래시 인증 경로 우회 차단, 비정상 파일 항목(null/{}) 전문 봇 차단, 구현 단계 security_audit 차단 및 paleontology 오매칭 방지를 검증한다", () => {
  // M7: 백슬래시·대문자 변형 인증 온톨로지 경로가 security_infra_db를 우회해 twin-steward로 빠지지 않고 bot:dev-core 유지
  for (const authOntologyPath of ["src/auth/ontology.ts", "src\\auth\\ontology.ts", "SRC/AUTH/ONTOLOGY.TS"]) {
    const res = runTriage(
      { repo: "krdn/gon-orca-bots", event: "pr_opened", files: [authOntologyPath] },
      { jevBin: "/nonexistent/jev", useModelAdvisor: false }
    );
    assert.equal(res.ok, true, authOntologyPath);
    assert.equal(res.decision.targetBot, "bot:dev-core", `M7(${authOntologyPath}) -> bot:dev-core 필수`);
  }

  // Minor 2: 원본 files 배열에 null / {} 등 비정상 항목이 섞여 있으면 전문 봇 분기 차단(bot:dev-core 유지)
  const badSecFiles = runTriage(
    {
      repo: "krdn/gon-orca-bots",
      event: "pr_opened",
      files: ["skills/decepticon-defense/SKILL.md", null],
    },
    { jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  assert.equal(badSecFiles.ok, true);
  assert.equal(badSecFiles.decision.targetBot, "bot:dev-core");

  const badTwinFiles = runTriage(
    {
      repo: "krdn/gon-orca-bots",
      event: "pr_opened",
      files: ["src/ontology/model.ts", {}],
    },
    { jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  assert.equal(badTwinFiles.ok, true);
  assert.equal(badTwinFiles.decision.targetBot, "bot:dev-core");

  // Minor 3: files 생략 + event=security_audit + workStage=feature_impl/bug_ci_debug -> bot:dev-core (읽기 감사 단계만 security-warden)
  for (const implStage of ["feature_impl", "bug_ci_debug"]) {
    const implRes = decideRoute(
      makeAnswers({
        work_stage: { choice: implStage },
        risk_domain: { choice: "backend_general" },
        touches_hard_gate: { noul: 0.05 },
      }),
      "gon-stock03",
      { event: "security_audit" }
    );
    assert.equal(implRes.targetBot, "bot:dev-core", `Minor 3(${implStage}) -> bot:dev-core 필수`);
  }
  const readOnlyAuditRes = decideRoute(
    makeAnswers({
      work_stage: { choice: "maintenance_ops" },
      risk_domain: { choice: "backend_general" },
      touches_hard_gate: { noul: 0.05 },
    }),
    "gon-stock03",
    { event: "security_audit" }
  );
  assert.equal(readOnlyAuditRes.targetBot, "bot:security-warden");

  // Nit 1: E2E 온톨로지 단어 경계 매칭 (paleontology.spec.ts 오매칭 차단 vs 3d-ontology.spec.ts 정상 매칭)
  const paleoRes = runTriage(
    {
      repo: "krdn/gon-stock03",
      event: "pr_opened",
      files: ["tests/browser/paleontology.spec.ts"],
    },
    { jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  assert.equal(paleoRes.ok, true);
  assert.equal(paleoRes.fileClassification?.domain, "ui_ux_frontend");
  assert.equal(paleoRes.decision.targetBot, "bot:dev-core");
  assert.equal(paleoRes.decision.useOrcaBrowser, true);

  const validE2eOntology = runTriage(
    {
      repo: "krdn/gon-stock03",
      event: "pr_opened",
      files: ["tests/browser/3d-ontology.spec.ts"],
    },
    { jevBin: "/nonexistent/jev", useModelAdvisor: false }
  );
  assert.equal(validE2eOntology.ok, true);
  assert.equal(validE2eOntology.decision.targetBot, "bot:twin-steward");
});

test("44. [PR #47 R2 감사 Major G · Minor 1 회귀] 내부 /./ · 중복 // · 백슬래시 인증 온톨로지 경로의 security_infra_db 일관 분류(bot:dev-core) 및 구현 단계 decepticon-defense 스킬 파일 security-warden 차단을 검증한다", () => {
  // Major G: classifyFilesByPath와 specialist(isPureOntologyPath)가 동일한 정규화 경로로 critical을 판정해 twin-steward 오배정 0건 보장
  const dotSlashBypassPaths = [
    "src/./auth/ontology.json",
    "src//auth/ontology.json",
    "src/./auth/ontology.css",
    "src\\auth\\ontology.ts",
  ];
  for (const p of dotSlashBypassPaths) {
    const classified = classifyFilesByPath([p], "standard-web-docker");
    assert.equal(classified?.domain, "security_infra_db", `Major G classify(${p}) -> security_infra_db 필수`);

    for (const repo of ["krdn/gon-orca-bots", "krdn/ai-dev-atlas"]) {
      const res = runTriage(
        { repo, event: "pr_opened", files: [p] },
        { jevBin: "/nonexistent/jev", useModelAdvisor: false }
      );
      assert.equal(res.ok, true, `${repo}:${p}`);
      assert.equal(
        res.fileClassification?.domain,
        "security_infra_db",
        `Major G runTriage(${repo}, ${p}) domain=security_infra_db 필수`
      );
      assert.equal(
        res.decision.targetBot,
        "bot:dev-core",
        `Major G runTriage(${repo}, ${p}) targetBot=bot:dev-core 필수 (twin-steward 금지)`
      );
    }

    // decideRoute 직접 호출 시에도 specialistMatchesCritical이 동일하게 twin-steward 차단
    const directRes = decideRoute(
      makeAnswers({
        work_stage: { choice: "feature_impl" },
        risk_domain: { choice: "ui_ux_frontend" },
        touches_hard_gate: { noul: 0.05 },
      }),
      "standard-web-docker",
      { files: [p] }
    );
    assert.equal(directRes.targetBot, "bot:standard-web-docker-ui");
    assert.notEqual(directRes.targetBot, "bot:twin-steward");
  }

  // Minor 1: feature_impl / bug_ci_debug 구현·디버깅 단계에서는 decepticon-defense 스킬 파일 경로도 읽기 전용 security-warden으로 보내지 않고 bot:dev-core 유지
  for (const implStage of ["feature_impl", "bug_ci_debug"]) {
    const skillImplRes = decideRoute(
      makeAnswers({
        work_stage: { choice: implStage },
        risk_domain: { choice: "backend_general" },
        touches_hard_gate: { noul: 0.05 },
      }),
      "gon-stock03",
      { event: "security_audit", files: ["skills/decepticon-defense/SKILL.md"] }
    );
    assert.equal(
      skillImplRes.targetBot,
      "bot:dev-core",
      `Minor 1(${implStage} + skills/decepticon-defense/SKILL.md) -> bot:dev-core 필수`
    );

    const skillOnlyImplRes = decideRoute(
      makeAnswers({
        work_stage: { choice: implStage },
        risk_domain: { choice: "docs_chore" },
        touches_hard_gate: { noul: 0.05 },
      }),
      "gon-stock03",
      { files: [".agents/skills/decepticon-defense/SKILL.md"] }
    );
    assert.equal(
      skillOnlyImplRes.targetBot,
      "bot:dev-core",
      `Minor 1(${implStage} + .agents/skills/decepticon-defense/SKILL.md) -> bot:dev-core 필수`
    );
  }

  // review_verify / maintenance_ops 단계에서는 기존대로 bot:security-warden 유지
  for (const auditStage of ["review_verify", "maintenance_ops"]) {
    const auditRes = decideRoute(
      makeAnswers({
        work_stage: { choice: auditStage },
        risk_domain: { choice: "docs_chore" },
        touches_hard_gate: { noul: 0.05 },
      }),
      "gon-stock03",
      { files: ["skills/decepticon-defense/SKILL.md"] }
    );
    assert.equal(auditRes.targetBot, "bot:security-warden", `Minor 1(${auditStage}) -> bot:security-warden 유지`);
  }
});

test("45. [PR #47 R3 감사 Major 2 회귀] -Web/-UI 접미사 포함 대소문자 변형 인증 온톨로지 경로(Auth-Web/AUTH-UI/./AUTH-Web)가 security_infra_db → bot:dev-core로 일관 분류된다", () => {
  const stdBase = loadProfile("standard-web-docker");
  const stdDevCoreProfile = {
    ...stdBase,
    bots: { ...stdBase.bots, core: "bot:dev-core", ui: "bot:dev-core" },
  };
  const authWebPaths = [
    "src/Auth-Web/ontology.ts",
    "src/AUTH-UI/ontology.ts",
    "src/./AUTH-Web/ontology.ts",
  ];
  for (const p of authWebPaths) {
    const classified = classifyFilesByPath([p], "standard-web-docker");
    assert.equal(
      classified?.domain,
      "security_infra_db",
      `R3 Major 2 classify(${p}) -> security_infra_db 필수`
    );

    const stdRes = runTriage(
      { event: "pr_opened", files: [p] },
      { profile: stdDevCoreProfile, jevBin: "/nonexistent/jev", useModelAdvisor: false }
    );
    assert.equal(stdRes.ok, true, `standard-web-docker:${p}`);
    assert.equal(
      stdRes.fileClassification?.domain,
      "security_infra_db",
      `R3 Major 2 runTriage(standard-web-docker, ${p}) -> security_infra_db 필수`
    );
    assert.equal(
      stdRes.decision.targetBot,
      "bot:dev-core",
      `R3 Major 2 runTriage(standard-web-docker, ${p}) -> bot:dev-core 필수 (twin-steward 금지)`
    );

    // decideRoute 직접 호출(risk_domain=backend_general, 검토 단계)에서도 specialistMatchesCritical로 twin-steward 차단
    const directRes = decideRoute(
      makeAnswers({
        work_stage: { choice: "review_verify" },
        risk_domain: { choice: "backend_general" },
        touches_hard_gate: { noul: 0.05 },
      }),
      stdDevCoreProfile,
      { event: "pr_opened", files: [p] }
    );
    assert.equal(directRes.targetBot, "bot:dev-core", `R3 Major 2 decideRoute(${p}) -> bot:dev-core 필수`);
  }

  // 동적 스캔 저장소(krdn/gon-orca-bots, krdn/ai-dev-atlas)에서도 대소문자 변형 인증 온톨로지 경로 차단 검증
  for (const p of ["src/AUTH/ontology.ts", "src/./Auth/ontology.ts", ...authWebPaths]) {
    for (const repo of ["krdn/gon-orca-bots", "krdn/ai-dev-atlas"]) {
      const res = runTriage(
        { repo, event: "pr_opened", files: [p] },
        { jevBin: "/nonexistent/jev", useModelAdvisor: false }
      );
      assert.equal(res.ok, true, `${repo}:${p}`);
      assert.equal(res.fileClassification?.domain, "security_infra_db", `${repo}:${p} -> security_infra_db`);
      assert.equal(res.decision.targetBot, "bot:dev-core", `${repo}:${p} -> bot:dev-core`);
    }
  }
});

test("46. [PR #47 R4 감사 Major 1 회귀] scanProjectDirectory 동적 스캔 프로필(node-ts)에서도 Auth-Web/AUTH-UI/./AUTH-Web 3종이 security_infra_db → bot:dev-core로 분류된다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "triage-r4-dynamic-scan-"));
  try {
    await writeFile(path.join(tmpDir, "package.json"), "{}", "utf8");
    const dynamicProfile = scanProjectDirectory(tmpDir, {
      projectSlug: "gon-orca-bots",
      canonicalRepoKey: "krdn/gon-orca-bots",
    });
    assert.equal(dynamicProfile.project, "gon-orca-bots");

    const authWebPaths = [
      "src/Auth-Web/ontology.ts",
      "src/AUTH-UI/ontology.ts",
      "src/./AUTH-Web/ontology.ts",
    ];
    for (const p of authWebPaths) {
      const res = runTriage(
        { event: "pr_opened", files: [p] },
        { profile: dynamicProfile, jevBin: "/nonexistent/jev", useModelAdvisor: false }
      );
      assert.equal(res.ok, true, `dynamic(${p})`);
      assert.equal(
        res.fileClassification?.domain,
        "security_infra_db",
        `R4 Major 1 dynamic(${p}) -> security_infra_db 필수`
      );
      assert.equal(
        res.decision.targetBot,
        "bot:dev-core",
        `R4 Major 1 dynamic(${p}) -> bot:dev-core 필수 (twin-steward 금지)`
      );
    }

    // 비인증 일반 단어(author)는 오탐하지 않음
    const authorRes = runTriage(
      { event: "pr_opened", files: ["src/author/ontology.ts"] },
      { profile: dynamicProfile, jevBin: "/nonexistent/jev", useModelAdvisor: false }
    );
    assert.equal(authorRes.ok, true);
    assert.notEqual(authorRes.fileClassification?.domain, "security_infra_db");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
