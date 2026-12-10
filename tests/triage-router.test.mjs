import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BUILTIN_PROFILES,
  buildJevPayload,
  buildQuestions,
  buildWorkerModelCliArgs,
  classifyFilesByPath,
  decideRoute,
  detectAuthorModelFamily,
  extractAuthorAgentFromState,
  isOrchestratorModel,
  loadProfile,
  parseCliArgs,
  resolveCrossReviewer,
  runTriage,
} from "../src/triage-router.mjs";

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
    agent: "claude",
    model: "claude-opus-5-5",
    effort: "high",
    timeoutMs: 600000,
    cliArgs: ["--model", "claude-opus-5-5", "--effort", "high"],
  });
  assert.deepEqual(decision.secondaryReviewWorker, {
    agent: "antigravity",
    model: "claude-opus-5-5-high",
    effort: "high",
    sameFamilyFallback: false,
    quotaBucket: "3p-weekly",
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

test("5. kis_order_ledger + planning_design 이면 Carbon 주 설계에 로컬 Claude Opus 5.5 이종 가문 교차 리뷰로 자기 리뷰를 방지한다", () => {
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
    agent: "claude",
    model: "claude-opus-5-5",
    effort: "high",
    timeoutMs: 600000,
    cliArgs: ["--model", "claude-opus-5-5", "--effort", "high"],
  });
  assert.deepEqual(decision.secondaryReviewWorker, {
    agent: "antigravity",
    model: "claude-opus-5-5-high",
    effort: "high",
    sameFamilyFallback: false,
    quotaBucket: "3p-weekly",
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
  assert.equal(decision.reviewWorker.model.includes("claude"), true);
});

test("6. ui_ux_frontend 이면 Orchestrator(Neon) 구현, 로컬 Claude Sonnet 5.5 이종 가문 교차 리뷰·Carbon 서브모델 반전 폴백, Orca 브라우저 사용을 활성화한다", () => {
  const decision = decideRoute(
    makeAnswers({
      work_stage: { choice: "feature_impl" },
      risk_domain: { choice: "ui_ux_frontend" },
    })
  );
  assert.equal(decision.action, "DISPATCH_ISOLATED_WORKER");
  assert.equal(decision.targetBot, "bot:dev-ui");
  assert.equal(decision.reviewBot, "bot:dev-reviewer");
  assert.deepEqual(decision.primaryWorker, {
    agent: "antigravity",
    model: "gemini-pro-orchestrator-neon",
    effort: null,
    cliArgs: ["--model", "gemini-pro-orchestrator-neon"],
  });
  assert.deepEqual(decision.reviewWorker, {
    agent: "claude",
    model: "claude-sonnet-5-5",
    effort: "high",
    timeoutMs: 600000,
    cliArgs: ["--model", "claude-sonnet-5-5", "--effort", "high"],
  });
  assert.deepEqual(decision.secondaryReviewWorker, {
    agent: "antigravity",
    model: "claude-sonnet-5-5-high",
    effort: "high",
    sameFamilyFallback: false,
    quotaBucket: "3p-weekly",
  });
  assert.deepEqual(decision.fallbackReviewWorker, {
    agent: "antigravity",
    model: "gemini-4-carbon-high",
    effort: "high",
    sameFamilyFallback: true,
    requiresTrackAOnFallback: false,
    requiresOwnerConfirmationOnFallback: true,
  });
  assert.notEqual(decision.fallbackReviewWorker.model, decision.primaryWorker.model);
  assert.equal(
    decision.reason,
    "UI/UX 화면 작업으로 Orchestrator(Neon) 구현·Orca 브라우저 실측과 Claude Sonnet 5.5 이종 가문 교차 리뷰 배정"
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

test("9. resolveCrossReviewer는 로컬 Claude CLI 우선·Antigravity 3P 2순위·Carbon↔Neon 서브모델 반전 Gemini 3순위 폴백과 Claude 작성물 Gemini 반전 감사를 대칭 반환하고 KIS 도메인은 CI 인프라 생략을 금지한다", () => {
  // 고위험 Carbon 작성물 -> 2순위 Antigravity 3P Opus, 3순위 폴백은 Neon XHigh로 서브모델 반전 + Track A/소유자 확인 가드
  const forGeminiCarbonHigh = resolveCrossReviewer("antigravity|gemini-4-carbon-high");
  assert.deepEqual(forGeminiCarbonHigh, {
    agent: "claude",
    model: "claude-opus-5-5",
    fallbackModel: "gemini-4-neon-xhigh",
    effort: "high",
    timeoutMs: 600000,
    secondaryReviewWorker: {
      agent: "antigravity",
      model: "claude-opus-5-5-high",
      effort: "high",
      sameFamilyFallback: false,
      quotaBucket: "3p-weekly",
    },
    fallbackReviewWorker: {
      agent: "antigravity",
      model: "gemini-4-neon-xhigh",
      effort: "xhigh",
      sameFamilyFallback: true,
      requiresTrackAOnFallback: true,
      requiresOwnerConfirmationOnFallback: true,
    },
  });

  // 고위험 서브모델 미특정 Gemini 작성물 -> Carbon 주구현 가정으로 Neon XHigh 반전
  const forGeminiGenericHigh = resolveCrossReviewer("gemini");
  assert.deepEqual(forGeminiGenericHigh, forGeminiCarbonHigh);

  // 고위험 Neon 작성물(예: 대형 설계 Neon XHigh) -> 2순위 Antigravity 3P Opus, 3순위 폴백은 Carbon High로 서브모델 반전 + Track A/소유자 확인 가드
  const forGeminiNeonHigh = resolveCrossReviewer("antigravity|gemini-4-neon-high");
  assert.deepEqual(forGeminiNeonHigh, {
    agent: "claude",
    model: "claude-opus-5-5",
    fallbackModel: "gemini-4-carbon-high",
    effort: "high",
    timeoutMs: 600000,
    secondaryReviewWorker: {
      agent: "antigravity",
      model: "claude-opus-5-5-high",
      effort: "high",
      sameFamilyFallback: false,
      quotaBucket: "3p-weekly",
    },
    fallbackReviewWorker: {
      agent: "antigravity",
      model: "gemini-4-carbon-high",
      effort: "high",
      sameFamilyFallback: true,
      requiresTrackAOnFallback: true,
      requiresOwnerConfirmationOnFallback: true,
    },
  });

  // 일반 Neon/미특정 Gemini 작성물 -> 2순위 Antigravity 3P Sonnet, 3순위 폴백은 Carbon High로 서브모델 반전 + requiresTrackAOnFallback: false + 소유자 확인 가드
  const forGeminiStandard = resolveCrossReviewer("gemini", { highRisk: false });
  assert.deepEqual(forGeminiStandard, {
    agent: "claude",
    model: "claude-sonnet-5-5",
    fallbackModel: "gemini-4-carbon-high",
    effort: "high",
    timeoutMs: 600000,
    secondaryReviewWorker: {
      agent: "antigravity",
      model: "claude-sonnet-5-5-high",
      effort: "high",
      sameFamilyFallback: false,
      quotaBucket: "3p-weekly",
    },
    fallbackReviewWorker: {
      agent: "antigravity",
      model: "gemini-4-carbon-high",
      effort: "high",
      sameFamilyFallback: true,
      requiresTrackAOnFallback: false,
      requiresOwnerConfirmationOnFallback: true,
    },
  });

  const forGeminiCarbonStandard = resolveCrossReviewer("antigravity|gemini-4-carbon-high", {
    highRisk: false,
  });
  assert.deepEqual(forGeminiCarbonStandard.secondaryReviewWorker, {
    agent: "antigravity",
    model: "claude-sonnet-5-5-high",
    effort: "high",
    sameFamilyFallback: false,
    quotaBucket: "3p-weekly",
  });
  assert.deepEqual(forGeminiCarbonStandard.fallbackReviewWorker, {
    agent: "antigravity",
    model: "gemini-4-neon-xhigh",
    effort: "xhigh",
    sameFamilyFallback: true,
    requiresTrackAOnFallback: false,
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
    },
  });

  const forClaudeStandard = resolveCrossReviewer("claude-sonnet-5-5-high", { highRisk: false });
  assert.deepEqual(forClaudeStandard, {
    agent: "antigravity",
    model: "gemini-4-neon-xhigh",
    fallbackModel: "gemini-4-neon-high",
    effort: "xhigh",
    secondaryReviewWorker: null,
    fallbackReviewWorker: {
      agent: "antigravity",
      model: "gemini-4-neon-high",
      effort: "high",
      sameFamilyFallback: false,
    },
  });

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
    agent: "claude",
    model: "claude-opus-5-5",
    effort: "high",
    timeoutMs: 600000,
    cliArgs: ["--model", "claude-opus-5-5", "--effort", "high"],
  });
  assert.deepEqual(kisCi.secondaryReviewWorker, {
    agent: "antigravity",
    model: "claude-opus-5-5-high",
    effort: "high",
    sameFamilyFallback: false,
    quotaBucket: "3p-weekly",
  });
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
    { jevBin: "/nonexistent/jev" }
  );
  assert.equal(prSecurity.ok, true);
  assert.equal(prSecurity.model, "deterministic-path-router");
  assert.equal(prSecurity.decision.targetBot, "bot:dev-core");
  assert.equal(prSecurity.decision.reviewBot, "bot:dev-reviewer");
  assert.equal(prSecurity.decision.singleKisSessionLock, true);
  assert.equal(prSecurity.decision.exclusiveLockPath, "/tmp/gon-stock03-kis.lock");
  assert.equal(prSecurity.decision.reviewWorker?.agent, "claude");
  assert.equal(prSecurity.decision.reviewWorker?.model, "claude-opus-5-5");
  assert.deepEqual(prSecurity.decision.secondaryReviewWorker, {
    agent: "antigravity",
    model: "claude-opus-5-5-high",
    effort: "high",
    sameFamilyFallback: false,
    quotaBucket: "3p-weekly",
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
    model: "gemini-pro-orchestrator",
    effort: null,
    cliArgs: ["--model", "gemini-pro-orchestrator"],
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

test("17. backend_general 일반 작업은 Orchestrator(Neon)·로컬 Claude Sonnet 5.5 리뷰를 배정하고, needs_argon_design_audit >= 0.7 시 Orchestrator(Carbon)·로컬 Claude Opus 5.5 리뷰로 승격한다", () => {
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
    model: "gemini-pro-orchestrator-neon",
    effort: null,
    cliArgs: ["--model", "gemini-pro-orchestrator-neon"],
  });
  assert.deepEqual(standardBackend.reviewWorker, {
    agent: "claude",
    model: "claude-sonnet-5-5",
    effort: "high",
    timeoutMs: 600000,
    cliArgs: ["--model", "claude-sonnet-5-5", "--effort", "high"],
  });
  assert.deepEqual(standardBackend.secondaryReviewWorker, {
    agent: "antigravity",
    model: "claude-sonnet-5-5-high",
    effort: "high",
    sameFamilyFallback: false,
    quotaBucket: "3p-weekly",
  });
  assert.deepEqual(standardBackend.fallbackReviewWorker, {
    agent: "antigravity",
    model: "gemini-4-carbon-high",
    effort: "high",
    sameFamilyFallback: true,
    requiresTrackAOnFallback: false,
    requiresOwnerConfirmationOnFallback: true,
  });
  assert.notEqual(standardBackend.fallbackReviewWorker.model, standardBackend.primaryWorker.model);
  assert.equal(standardBackend.argonDesignAudit, false);
  assert.equal(
    standardBackend.reason,
    "일반 백엔드·테스트 작업으로 Orchestrator(Neon) 구현과 Claude Sonnet 5.5 이종 가문 교차 리뷰 배정"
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
    model: "gemini-pro-orchestrator",
    effort: null,
    cliArgs: ["--model", "gemini-pro-orchestrator"],
  });
  assert.deepEqual(backendWithDesignAudit.reviewWorker, {
    agent: "claude",
    model: "claude-opus-5-5",
    effort: "high",
    timeoutMs: 600000,
    cliArgs: ["--model", "claude-opus-5-5", "--effort", "high"],
  });
  assert.deepEqual(backendWithDesignAudit.secondaryReviewWorker, {
    agent: "antigravity",
    model: "claude-opus-5-5-high",
    effort: "high",
    sameFamilyFallback: false,
    quotaBucket: "3p-weekly",
  });
  assert.deepEqual(backendWithDesignAudit.fallbackReviewWorker, {
    agent: "antigravity",
    model: "gemini-4-neon-xhigh",
    effort: "xhigh",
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
    "대형 설계 감사가 포함된 백엔드 작업으로 Orchestrator(Carbon) 구현과 Claude Opus 5.5 이종 가문 교차 리뷰 배정"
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
    model: "gemini-pro-orchestrator",
    effort: null,
    cliArgs: ["--model", "gemini-pro-orchestrator"],
  });
  assert.deepEqual(docsWithDesignAudit.reviewWorker, {
    agent: "claude",
    model: "claude-opus-5-5",
    effort: "high",
    timeoutMs: 600000,
    cliArgs: ["--model", "claude-opus-5-5", "--effort", "high"],
  });
  assert.deepEqual(docsWithDesignAudit.secondaryReviewWorker, {
    agent: "antigravity",
    model: "claude-opus-5-5-high",
    effort: "high",
    sameFamilyFallback: false,
    quotaBucket: "3p-weekly",
  });
  assert.deepEqual(docsWithDesignAudit.fallbackReviewWorker, {
    agent: "antigravity",
    model: "gemini-4-neon-xhigh",
    effort: "xhigh",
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
    "대형 설계·마이그레이션 감사가 포함되어 Orchestrator(Carbon) 정밀 작성과 Claude Opus 5.5 이종 가문 교차 리뷰로 승격 배정"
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

  // 4) UI/UX 대형 설계 감사 경로도 Orchestrator(Carbon) + Opus 5.5 + Neon XHigh 폴백으로 승격
  const uiDesignAudit = decideRoute(
    makeAnswers({
      work_stage: { choice: "feature_impl" },
      risk_domain: { choice: "ui_ux_frontend" },
      needs_argon_design_audit: { noul: 0.85 },
    })
  );
  assert.deepEqual(uiDesignAudit.primaryWorker, {
    agent: "antigravity",
    model: "gemini-pro-orchestrator",
    effort: null,
    cliArgs: ["--model", "gemini-pro-orchestrator"],
  });
  assert.deepEqual(buildWorkerModelCliArgs(uiDesignAudit.primaryWorker), [
    "--model",
    "gemini-pro-orchestrator",
  ]);
  assert.equal(uiDesignAudit.reviewWorker?.model, "claude-opus-5-5");
  assert.equal(uiDesignAudit.secondaryReviewWorker?.model, "claude-opus-5-5-high");
  assert.equal(uiDesignAudit.fallbackReviewWorker?.model, "gemini-4-neon-xhigh");
  assert.equal(uiDesignAudit.fallbackReviewWorker?.requiresTrackAOnFallback, true);
});

test("19. Author-Agent 작성 모델 가문 판별(gemini-pro-orchestrator*) 및 일반 Sonnet 5.5 vs 고위험 Opus 5.5 반전 감사 배정을 검증한다", () => {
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
  assert.equal(detectAuthorModelFamily(""), "unknown");
  assert.equal(detectAuthorModelFamily("dependabot[bot]"), "unknown");

  // 2) resolveCrossReviewer: Orchestrator(Neon) 일반 vs 고위험, Orchestrator(Carbon) 고위험, 미기재/외부 고위험 승격
  const neonStd = resolveCrossReviewer("antigravity|gemini-pro-orchestrator-neon", { highRisk: false });
  assert.equal(neonStd.agent, "claude");
  assert.equal(neonStd.model, "claude-sonnet-5-5");
  assert.equal(neonStd.timeoutMs, 600000);
  assert.equal(neonStd.secondaryReviewWorker?.model, "claude-sonnet-5-5-high");
  assert.equal(neonStd.fallbackReviewWorker.model, "gemini-4-carbon-high");
  assert.equal(neonStd.fallbackReviewWorker.requiresTrackAOnFallback, false);

  const neonHigh = resolveCrossReviewer("antigravity|gemini-pro-orchestrator-neon", { highRisk: true });
  assert.equal(neonHigh.model, "claude-opus-5-5");
  assert.equal(neonHigh.secondaryReviewWorker?.model, "claude-opus-5-5-high");
  assert.equal(neonHigh.fallbackReviewWorker.model, "gemini-4-carbon-high");
  assert.equal(neonHigh.fallbackReviewWorker.requiresTrackAOnFallback, true);

  const carbonOrch = resolveCrossReviewer("antigravity|gemini-pro-orchestrator");
  assert.equal(carbonOrch.model, "claude-opus-5-5");
  assert.equal(carbonOrch.secondaryReviewWorker?.model, "claude-opus-5-5-high");
  assert.equal(carbonOrch.fallbackReviewWorker.model, "gemini-4-neon-xhigh");
  assert.equal(carbonOrch.fallbackReviewWorker.requiresTrackAOnFallback, true);

  const carbonDisplayStd = resolveCrossReviewer("Orchestrator (Carbon)", { highRisk: false });
  assert.equal(carbonDisplayStd.model, "claude-sonnet-5-5");
  assert.equal(carbonDisplayStd.fallbackReviewWorker.model, "gemini-4-neon-xhigh");

  const argonOrch = resolveCrossReviewer("gemini-pro-orchestrator-argon");
  assert.equal(argonOrch.model, "claude-opus-5-5");
  assert.equal(argonOrch.fallbackReviewWorker.model, "gemini-4-neon-xhigh");

  const externalUnknown = resolveCrossReviewer("dependabot[bot]", { highRisk: false });
  assert.equal(externalUnknown.model, "claude-opus-5-5");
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
    { jevBin: "/nonexistent/jev" }
  );
  assert.equal(prNeonStd.ok, true);
  assert.equal(prNeonStd.decision.authorModelFamily, "google");
  assert.equal(prNeonStd.decision.primaryWorker?.model, "gemini-pro-orchestrator-neon");
  assert.equal(prNeonStd.decision.primaryWorker?.effort, null);
  assert.equal(prNeonStd.decision.reviewWorker?.agent, "claude");
  assert.equal(prNeonStd.decision.reviewWorker?.model, "claude-sonnet-5-5");
  assert.equal(prNeonStd.decision.secondaryReviewWorker?.model, "claude-sonnet-5-5-high");
  assert.equal(prNeonStd.decision.fallbackReviewWorker?.model, "gemini-4-carbon-high");

  const prCarbonCrit = runTriage(
    {
      repo: "krdn/gon-orca-bots",
      event: "pr_opened",
      files: ["docker-compose.yml"],
      body: "Project: krdn/gon-orca-bots\nAuthor-Agent: antigravity|gemini-pro-orchestrator\nOrchestrator-Item: #556\n",
    },
    { profile: "standard-web-docker", jevBin: "/nonexistent/jev" }
  );
  assert.equal(prCarbonCrit.decision.authorModelFamily, "google");
  assert.equal(prCarbonCrit.decision.reviewWorker?.model, "claude-opus-5-5");
  assert.equal(prCarbonCrit.decision.fallbackReviewWorker?.model, "gemini-4-neon-xhigh");

  const prClaudeFallbackStd = runTriage(
    {
      repo: "krdn/orca-chat-tts",
      event: "pr_opened",
      files: ["bin/orca-tts"],
      authorAgent: "antigravity|claude-sonnet-5-5-high",
    },
    { jevBin: "/nonexistent/jev" }
  );
  assert.equal(prClaudeFallbackStd.decision.authorModelFamily, "anthropic");
  assert.equal(prClaudeFallbackStd.decision.reviewWorker?.agent, "antigravity");
  assert.equal(prClaudeFallbackStd.decision.reviewWorker?.model, "gemini-4-neon-xhigh");

  const prExternalStdFile = runTriage(
    {
      repo: "krdn/orca-chat-tts",
      event: "pr_opened",
      files: ["bin/orca-tts"],
      authorAgent: "dependabot[bot]",
    },
    { jevBin: "/nonexistent/jev" }
  );
  assert.equal(prExternalStdFile.decision.authorModelFamily, "unknown");
  assert.equal(prExternalStdFile.decision.reviewWorker?.model, "claude-opus-5-5");
  assert.equal(prExternalStdFile.decision.secondaryReviewWorker?.model, "claude-opus-5-5-high");
});

test("20. [B1·M1 회귀 1] isExternalAuthor: true이면 본문 및 구조화 Author-Agent 스푸핑을 최우선 무시하고 Claude Opus 5.5를 유지한다", () => {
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
    const res = runTriage(state, { jevBin: "/nonexistent/jev" });
    assert.equal(res.ok, true);
    assert.equal(res.decision.authorModelFamily, "unknown");
    assert.equal(res.decision.authorAgent, null);
    assert.deepEqual(res.decision.reviewWorker, {
      agent: "claude",
      model: "claude-opus-5-5",
      effort: "high",
      timeoutMs: 600000,
      cliArgs: ["--model", "claude-opus-5-5", "--effort", "high"],
    });
    assert.equal(res.decision.secondaryReviewWorker?.model, "claude-opus-5-5-high");
    assert.equal(res.decision.fallbackReviewWorker?.requiresTrackAOnFallback, true);
    assert.equal(res.decision.fallbackReviewWorker?.requiresOwnerConfirmationOnFallback, true);
    assert.match(res.decision.reason, /Claude Opus 5\.5/);
    assert.match(res.decision.reason, /claude-opus-5-5/);
    assert.doesNotMatch(res.decision.reason, /Claude Sonnet 5\.5/);
  }
});

test("21. [B1·M1 회귀 2] isCrossRepository: true 포크 PR은 본문·필드 Author-Agent: claude 스푸핑을 차단하고 Claude Opus 5.5를 유지한다", () => {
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
    const res = runTriage(state, { jevBin: "/nonexistent/jev" });
    assert.equal(res.ok, true);
    assert.equal(res.decision.authorModelFamily, "unknown");
    assert.equal(res.decision.authorAgent, null);
    assert.equal(res.decision.reviewWorker?.agent, "claude");
    assert.equal(res.decision.reviewWorker?.model, "claude-opus-5-5");
    assert.equal(res.decision.secondaryReviewWorker?.model, "claude-opus-5-5-high");
    assert.equal(res.decision.fallbackReviewWorker?.requiresTrackAOnFallback, true);
    assert.equal(res.decision.fallbackReviewWorker?.requiresOwnerConfirmationOnFallback, true);
    assert.match(res.decision.reason, /claude-opus-5-5/);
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
    { jevBin: "/nonexistent/jev" }
  );
  assert.equal(internalFencedPr.ok, true);
  assert.equal(internalFencedPr.decision.authorModelFamily, undefined);
  assert.equal(internalFencedPr.decision.reviewWorker?.agent, "claude");
  assert.equal(internalFencedPr.decision.reviewWorker?.model, "claude-sonnet-5-5");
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
      { jevBin: "/nonexistent/jev" }
    );
    assert.equal(kisSpoof.ok, true);
    assert.equal(kisSpoof.decision.authorModelFamily, "unknown");
    assert.equal(kisSpoof.decision.authorAgent, null);
    assert.equal(kisSpoof.decision.reviewWorker?.agent, "claude");
    assert.equal(kisSpoof.decision.reviewWorker?.model, "claude-opus-5-5");
    assert.notEqual(kisSpoof.decision.reviewWorker?.model, kisSpoof.decision.primaryWorker?.model);
    assert.equal(kisSpoof.decision.secondaryReviewWorker?.model, "claude-opus-5-5-high");
    assert.equal(kisSpoof.decision.fallbackReviewWorker?.requiresTrackAOnFallback, true);
    assert.equal(kisSpoof.decision.fallbackReviewWorker?.requiresOwnerConfirmationOnFallback, true);
    assert.match(kisSpoof.decision.reason, /claude-opus-5-5/);
  }

  // 2) 일반 도메인에서도 isCrossRepository 확인 없이 본문 문자열 단독 claude 반전 시도 시 Fail-Closed 차단
  const unverifiedStdBodyClaude = runTriage(
    {
      repo: "krdn/orca-chat-tts",
      event: "pr_opened",
      files: ["bin/orca-tts"],
      body: "Author-Agent: claude\n",
    },
    { jevBin: "/nonexistent/jev" }
  );
  assert.equal(unverifiedStdBodyClaude.decision.authorModelFamily, "unknown");
  assert.equal(unverifiedStdBodyClaude.decision.reviewWorker?.model, "claude-opus-5-5");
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
    { profile: "standard-web-docker", jevBin: "/nonexistent/jev" }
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
    { jevBin: "/nonexistent/jev" }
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

  for (const d of [backendStd, uiStd, secInfra, designAudit]) {
    assert.equal(d.primaryWorker?.effort, null);
    assert.deepEqual(d.primaryWorker?.cliArgs, ["--model", d.primaryWorker?.model]);
    assert.equal(d.primaryWorker?.cliArgs?.includes("--effort"), false);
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
