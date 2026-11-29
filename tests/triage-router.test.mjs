import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  BUILTIN_PROFILES,
  buildJevPayload,
  buildQuestions,
  classifyFilesByPath,
  decideRoute,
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
  });
  assert.equal(decision.reviewWorker, null);
});

test("4. kis_order_ledger + needs_argon_design_audit >= 0.7 이면 Carbon 구현, Claude Opus 5.5 이종 가문 리뷰와 단일 KIS 잠금을 설정한다", () => {
  const decision = decideRoute(
    makeAnswers({
      work_stage: { choice: "feature_impl" },
      risk_domain: { choice: "kis_order_ledger" },
      needs_argon_design_audit: { noul: 0.88 },
    })
  );
  assert.equal(decision.action, "DISPATCH_ISOLATED_WORKER");
  assert.equal(decision.worktreeMode, "new-child");
  assert.deepEqual(decision.primaryWorker, {
    agent: "antigravity",
    model: "gemini-4-carbon-high",
    effort: "high",
  });
  assert.deepEqual(decision.reviewWorker, {
    agent: "antigravity",
    model: "claude-opus-5-5-high",
    effort: "high",
  });
  assert.equal(decision.argonDesignAudit, true);
  assert.equal(decision.singleKisSessionLock, true);
});

test("5. kis_order_ledger + planning_design 이면 Carbon 주 설계에 Claude Opus 5.5 이종 가문 교차 리뷰로 자기 리뷰를 방지한다", () => {
  const decision = decideRoute(
    makeAnswers({
      work_stage: { choice: "planning_design" },
      risk_domain: { choice: "kis_order_ledger" },
      needs_argon_design_audit: { noul: 0.8 },
    })
  );
  assert.equal(decision.action, "DISPATCH_ISOLATED_WORKER");
  assert.deepEqual(decision.primaryWorker, {
    agent: "antigravity",
    model: "gemini-4-carbon-high",
    effort: "high",
  });
  assert.deepEqual(decision.reviewWorker, {
    agent: "antigravity",
    model: "claude-opus-5-5-high",
    effort: "high",
  });
  assert.equal(decision.primaryWorker.model.includes("gemini"), true);
  assert.equal(decision.reviewWorker.model.includes("claude"), true);
});

test("6. ui_ux_frontend 이면 Neon 구현, Claude Sonnet 5.5 이종 가문 교차 리뷰, Orca 브라우저 사용을 활성화한다", () => {
  const decision = decideRoute(
    makeAnswers({
      work_stage: { choice: "feature_impl" },
      risk_domain: { choice: "ui_ux_frontend" },
    })
  );
  assert.equal(decision.action, "DISPATCH_ISOLATED_WORKER");
  assert.deepEqual(decision.primaryWorker, {
    agent: "antigravity",
    model: "gemini-4-neon-high",
    effort: "high",
  });
  assert.deepEqual(decision.reviewWorker, {
    agent: "antigravity",
    model: "claude-sonnet-5-5-high",
    effort: "high",
  });
  assert.equal(
    decision.reason,
    "UI/UX 화면 작업으로 Neon 구현·Orca 브라우저 실측과 Claude Sonnet 5.5 이종 가문 교차 리뷰 배정"
  );
  assert.equal(decision.useOrcaBrowser, true);
  assert.equal(decision.singleKisSessionLock, false);
});

test("7. docs_chore + 낮은 설계 감사 확률(needs_argon_design_audit < 0.7)이면 DISPATCH_LIGHTWEIGHT로 Hydrogen 경량 워커를 배정한다", () => {
  const decision = decideRoute(
    makeAnswers({
      work_stage: { choice: "maintenance_ops" },
      risk_domain: { choice: "docs_chore" },
      needs_argon_design_audit: { noul: 0.1 },
    })
  );
  assert.equal(decision.action, "DISPATCH_LIGHTWEIGHT");
  assert.equal(decision.worktreeMode, "new-child");
  assert.deepEqual(decision.primaryWorker, {
    agent: "antigravity",
    model: "gemini-4-hydrogen-medium",
    effort: "medium",
  });
  assert.equal(decision.reviewWorker, null);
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
});

test("9. resolveCrossReviewer는 순수 Antigravity 내에서 Gemini ↔ Claude 반대 가문 감사자를 대칭 반환하고 KIS 도메인은 CI 인프라 생략을 금지한다", () => {
  const forGeminiHigh = resolveCrossReviewer("antigravity|gemini-4-neon-high");
  assert.deepEqual(forGeminiHigh, {
    agent: "antigravity",
    model: "claude-opus-5-5-high",
    fallbackModel: "claude-sonnet-5-5-high",
    effort: "high",
  });

  const forGeminiStandard = resolveCrossReviewer("gemini", { highRisk: false });
  assert.deepEqual(forGeminiStandard, {
    agent: "antigravity",
    model: "claude-sonnet-5-5-high",
    fallbackModel: "gemini-4-carbon-high",
    effort: "high",
  });

  const forClaudeHigh = resolveCrossReviewer("antigravity|claude-opus-5-5-high");
  assert.deepEqual(forClaudeHigh, {
    agent: "antigravity",
    model: "gemini-4-carbon-high",
    fallbackModel: "gemini-4-neon-xhigh",
    effort: "high",
  });

  const forClaudeStandard = resolveCrossReviewer("claude-sonnet-5-5-high", { highRisk: false });
  assert.deepEqual(forClaudeStandard, {
    agent: "antigravity",
    model: "gemini-4-neon-high",
    fallbackModel: "gemini-4-neon-xhigh",
    effort: "high",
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
  assert.equal(kisCi.primaryWorker?.model, "gemini-4-carbon-high");
  assert.equal(kisCi.reviewWorker?.model, "claude-opus-5-5-high");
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
  assert.equal(prSecurity.decision.singleKisSessionLock, true);
  assert.equal(prSecurity.decision.reviewWorker?.agent, "antigravity");
  assert.equal(prSecurity.decision.reviewWorker?.model, "claude-opus-5-5-high");

  const prDocs = runTriage(
    { event: "pr_opened", files: ["docs/STATE.md"] },
    { jevBin: "/nonexistent/jev" }
  );
  assert.equal(prDocs.ok, true);
  assert.equal(prDocs.decision.action, "DISPATCH_LIGHTWEIGHT");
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

test("17. backend_general 일반 작업은 Neon 구현·Claude Sonnet 5.5 리뷰를 배정하고, needs_argon_design_audit >= 0.7 시 Neon XHigh 구현·Claude Opus 5.5 리뷰로 승격한다", () => {
  const standardBackend = decideRoute(
    makeAnswers({
      work_stage: { choice: "feature_impl" },
      risk_domain: { choice: "backend_general" },
      needs_argon_design_audit: { noul: 0.15 },
    })
  );
  assert.equal(standardBackend.action, "DISPATCH_ISOLATED_WORKER");
  assert.deepEqual(standardBackend.primaryWorker, {
    agent: "antigravity",
    model: "gemini-4-neon-high",
    effort: "high",
  });
  assert.deepEqual(standardBackend.reviewWorker, {
    agent: "antigravity",
    model: "claude-sonnet-5-5-high",
    effort: "high",
  });
  assert.equal(standardBackend.argonDesignAudit, false);
  assert.equal(
    standardBackend.reason,
    "일반 백엔드·테스트 작업으로 Neon 구현과 Claude Sonnet 5.5 이종 가문 교차 리뷰 배정"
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
  });
  assert.deepEqual(backendWithDesignAudit.reviewWorker, {
    agent: "antigravity",
    model: "claude-opus-5-5-high",
    effort: "high",
  });
  assert.equal(backendWithDesignAudit.argonDesignAudit, true);
  assert.equal(
    backendWithDesignAudit.reason,
    "대형 설계 감사가 포함된 백엔드 작업으로 Neon XHigh 구현과 Claude Opus 5.5 이종 가문 교차 리뷰 배정"
  );

  const docsWithDesignAudit = decideRoute(
    makeAnswers({
      work_stage: { choice: "planning_design" },
      risk_domain: { choice: "docs_chore" },
      needs_argon_design_audit: { noul: 0.85 },
    })
  );
  assert.deepEqual(docsWithDesignAudit.primaryWorker, {
    agent: "antigravity",
    model: "gemini-4-neon-xhigh",
    effort: "xhigh",
  });
  assert.deepEqual(docsWithDesignAudit.reviewWorker, {
    agent: "antigravity",
    model: "claude-opus-5-5-high",
    effort: "high",
  });
  assert.equal(docsWithDesignAudit.argonDesignAudit, true);
  assert.equal(
    docsWithDesignAudit.reason,
    "대형 설계·마이그레이션 감사가 포함되어 Neon XHigh 정밀 작성과 Claude Opus 5.5 이종 가문 교차 리뷰로 승격 배정"
  );
});
