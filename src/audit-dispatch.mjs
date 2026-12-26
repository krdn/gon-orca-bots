#!/usr/bin/env node
/**
 * 리뷰·패널 워커 안전 디스패치 래퍼 (`audit-dispatch.mjs`).
 *
 * Phase 1 (P0) Fail-Closed 불변식:
 * 1. `model-policy.json` SSOT 기준으로 `plan_type` (`plus` | `pro`) 및 effort 상한(non-pro `high` 상한,
 *    `pro` 고위험 한정 `xhigh`, `max`/`ultra`/`persistent` 하드 차단)을 결정론 코드로 사전 검사한다.
 * 2. 할당량 사다리: Codex `weekly > 0.20 && 5h > 0.20` (1순위 `gpt-6.3-astra high`) →
 *    Antigravity 무료 3P Opus `3p-weekly >= 0.25 && 3p-5h >= 0.20` (2순위 `claude-opus-5-5-high`, `allow3pSonnet: false`) →
 *    `Gemini 4 Carbon High` (3순위, 원 작성자 `Carbon` 시 `Neon XHigh` / `gemini-5h < 0.35` 시 `Neon High` 반전 + `sameFamilyFallback` 가드).
 * 3. 허용 저장소 allowlist(`krdn/ai-dev-atlas` 포함) 및 포크 PR(`isCrossRepository`) 안전 가드를 강제한다.
 * 4. 모든 3P 호출에 `--settings '{"useG1Credits":false}'` (`useG1Credits: false`)와 읽기 전용 샌드박스·600초 타임아웃을 코드 레벨에서 강제 주입한다.
 * 5. 출력 검증기(`Citation-or-Downgrade`): `Astra`/`Opus`의 `Blocker`/`Major` 판정에 ① 고정 `headRefOid`, ② `파일:라인` diff 원문,
 *    ③ 위반 규칙, ④ 검증 실행 출력 또는 반례가 모두 없으면 비차단 `UNVERIFIED_NIT`로 자동 강등한다.
 * 6. `Carbon-Medium`(95.8%) 팩트 심판 게이트 및 고위험 `Executable Review`(`isCrossRepository === false` 한정) 연동 훅을 제공한다.
 */

import { pathToFileURL } from "node:url";

import {
  ANTI_HALLUCINATION_GUARDS,
  DEFAULT_MODEL_POLICY,
  buildBotSetCliArgs,
  buildWorkerCliArgs,
  evaluateAntigravityTier,
  evaluateCodexEffortGuard,
  loadModelPolicy,
  redactDeep,
} from "./model-advisor.mjs";
import { readRegularFileNoFollow } from "./rsi-guard.mjs";

/** 디스패치 응답 스키마 식별자 */
export const AUDIT_DISPATCH_SCHEMA = "audit-dispatch/1";

/** 출력 근거 검증(`Citation-or-Downgrade`) 스키마 식별자 */
export const AUDIT_FINDINGS_VERIFICATION_SCHEMA = "audit-findings-verification/1";

/** `Carbon-Medium` 팩트 심판 훅 스키마 식별자 */
export const FACT_JUDGE_DISPATCH_SCHEMA = "audit-fact-judge/1";

/** 고위험 `Executable Review` 게이트 스키마 식별자 */
export const EXECUTABLE_REVIEW_GATE_SCHEMA = "audit-executable-review-gate/1";

/** 리뷰·패널 워커 고정 최대 타임아웃 (600초) */
export const DEFAULT_DISPATCH_TIMEOUT_MS = 600_000;

const HEX_OID_RE = /^[a-f0-9]{7,40}$/i;
const FILE_LINE_REF_RE = /(?:^|[\s(`"'[])([A-Za-z0-9_./-]+\.[A-Za-z0-9_+-]+):(\d+)(?:-\d+)?(?=$|[\s)`"',;\]])/m;

/**
 * 저장소 식별자를 정규 소문자 `owner/repo` 형태로 변환한다.
 * @param {unknown} rawRepo
 * @returns {string}
 */
export function normalizeRepoKey(rawRepo) {
  if (typeof rawRepo !== "string") return "";
  const cleaned = rawRepo
    .trim()
    .toLowerCase()
    .replace(/^github:/, "")
    .replace(/^https?:\/\/github\.com\//, "")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
  const aliases = {
    "gon-stock03": "krdn/gon-stock03",
    "gon-orca-bots": "krdn/gon-orca-bots",
    "orca-chat-tts": "krdn/orca-chat-tts",
    "ai-dev-atlas": "krdn/ai-dev-atlas",
  };
  return aliases[cleaned] || cleaned;
}

/**
 * 작성 모델 문자열(`Author-Agent`)로부터 가문을 판별한다.
 * @param {unknown} rawAuthorAgent
 * @returns {"google" | "openai" | "anthropic" | "unknown"}
 */
function detectAuthorFamily(rawAuthorAgent) {
  if (typeof rawAuthorAgent !== "string") return "unknown";
  const s = rawAuthorAgent
    .trim()
    .replace(/^author[-_\s]*agent\s*:\s*/i, "")
    .trim()
    .toLowerCase();
  if (!s) return "unknown";
  if (s.includes("claude") || s.includes("anthropic")) return "anthropic";
  if (s.includes("codex") || s.includes("openai") || s.includes("gpt-") || s.includes("astra")) {
    return "openai";
  }
  if (
    s.includes("gemini") ||
    s.includes("google") ||
    s.includes("orchestrator") ||
    /\b(?:carbon|neon|argon|helium|hydrogen)\b/i.test(s) ||
    s === "antigravity"
  ) {
    return "google";
  }
  return "unknown";
}

/**
 * 유한한 `[0, 1]` 범위 잔여율 숫자를 검증 반환한다(누락·오류 시 `null`).
 * @param {unknown} raw
 * @returns {number | null}
 */
function parseValidFraction(raw) {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 1) {
    return null;
  }
  return raw;
}

/**
 * 실패 차단 응답 객체를 생성한다.
 * @param {string} code
 * @param {string} reason
 * @param {Record<string, unknown>} [extra]
 */
function buildBlockedDispatch(code, reason, extra = {}) {
  return redactDeep({
    ok: false,
    schema: AUDIT_DISPATCH_SCHEMA,
    blocked: true,
    code,
    reason,
    dispatch: null,
    ...extra,
  });
}

/**
 * 리뷰·패널 워커 기동 전 모든 정책 불변식을 결정론 코드로 검사(Fail-Closed)하고
 * 안전 샌드박스·600초 타임아웃·3P `useG1Credits: false`가 강제 주입된 디스패치 명세를 반환한다.
 *
 * @param {{
 *   task?: "pr_review" | "decision_panel",
 *   repo?: string,
 *   project?: string,
 *   risk?: "standard" | "high",
 *   authorAgent?: string | null,
 *   isCrossRepository?: boolean,
 *   trustedAuthor?: boolean,
 *   executableReview?: boolean,
 *   requestedModel?: string | null,
 *   requestedEffort?: string | null,
 *   useG1Credits?: boolean,
 *   timeoutMs?: number,
 *   subscriptionErrorBlocked?: boolean,
 *   codex?: {
 *     planType?: string | null,
 *     weeklyFraction?: number | null,
 *     fiveHourFraction?: number | null,
 *     oauthEligible?: boolean,
 *     cooldownActive?: boolean,
 *     sourceError?: boolean,
 *   } | null,
 *   antigravity3p?: {
 *     weeklyFraction?: number | null,
 *     fiveHourFraction?: number | null,
 *     fiveHourDisabled?: boolean,
 *     oauthEligible?: boolean,
 *     cooldownActive?: boolean,
 *     sourceError?: boolean,
 *   } | null,
 *   antigravityGemini?: {
 *     weeklyFraction?: number | null,
 *     fiveHourFraction?: number | null,
 *     oauthEligible?: boolean,
 *     cooldownActive?: boolean,
 *     sourceError?: boolean,
 *   } | null,
 * }} request
 * @param {{ policy?: any, policyPath?: string, allowedRepositories?: string[] }} [options]
 */
export function prepareAuditDispatch(request, options = {}) {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    return buildBlockedDispatch("INVALID_REQUEST", "디스패치 요청 객체가 비어 있거나 유효하지 않습니다.");
  }

  const policy = options.policy || (options.policyPath ? loadModelPolicy(options.policyPath) : DEFAULT_MODEL_POLICY);
  const task = request.task === "decision_panel" ? "decision_panel" : "pr_review";
  const risk = request.risk === "high" ? "high" : "standard";

  // 1) 허용 저장소 allowlist 검사 (Fail-Closed)
  const allowlist = new Set(
    (Array.isArray(options.allowedRepositories) ? options.allowedRepositories : policy.allowedRepositories || []).map(
      normalizeRepoKey
    )
  );
  const normalizedRepo = normalizeRepoKey(request.repo || request.project || "");
  if (!normalizedRepo || !allowlist.has(normalizedRepo)) {
    return buildBlockedDispatch(
      "REPO_NOT_IN_ALLOWLIST",
      `허용 저장소(allowlist)에 등록되지 않은 대상입니다: ${normalizedRepo || "(미지정)"}`,
      { repo: normalizedRepo || null, allowedRepositories: [...allowlist] }
    );
  }

  // 2) 유료 G1 크레딧 활성화 시도 원천 봉쇄
  if (request.useG1Credits === true) {
    return buildBlockedDispatch(
      "G1_CREDITS_FORBIDDEN",
      "모든 3P 호출은 useG1Credits: false가 강제되며 유료 G1 크레딧 사용은 영구 금지됩니다."
    );
  }

  // 3) 퇴출된 Sonnet 5.5 명시 요청 차단 (allow3pSonnet: false)
  const reqModelLower = typeof request.requestedModel === "string" ? request.requestedModel.trim().toLowerCase() : "";
  if (reqModelLower && reqModelLower.includes("claude-sonnet-5-5")) {
    return buildBlockedDispatch(
      "THREE_P_SONNET_RETIRED",
      "allow3pSonnet: false 정책에 따라 Claude Sonnet 5.5의 감사·패널 투입은 영구 금지됩니다."
    );
  }

  // 4) 포크 PR(isCrossRepository) 안전 차단/가드 (Fail-Closed)
  const isCrossRepository = request.isCrossRepository;
  if (request.executableReview === true && isCrossRepository !== false) {
    return buildBlockedDispatch(
      "FORK_PR_EXECUTABLE_REVIEW_BLOCKED",
      "고위험 Executable Review는 isCrossRepository === false인 내부 신뢰 PR에만 허용됩니다(포크·미확인 PR 차단).",
      { repo: normalizedRepo, isCrossRepository: isCrossRepository ?? null }
    );
  }
  const allowLocalExecution = Boolean(
    request.executableReview === true && isCrossRepository === false && request.trustedAuthor === true && risk === "high"
  );

  // 5) 타임아웃 강제 (항상 1..600000ms 범위, 기본 600초)
  const effectiveTimeoutMs =
    Number.isInteger(request.timeoutMs) && request.timeoutMs > 0
      ? Math.min(request.timeoutMs, DEFAULT_DISPATCH_TIMEOUT_MS)
      : DEFAULT_DISPATCH_TIMEOUT_MS;

  const sandbox = Object.freeze({
    readOnly: true,
    worktree: "current",
    timeoutMs: effectiveTimeoutMs,
    allowProductCodeMutation: false,
    allowLocalExecution,
    forbidForkExecution: true,
  });

  const authorAgentRaw = typeof request.authorAgent === "string" ? request.authorAgent.trim() : "";
  const authorFamily = detectAuthorFamily(authorAgentRaw);
  const effectiveRisk = task === "pr_review" && authorFamily === "unknown" ? "high" : risk;

  // 6) 명시적 Codex effort 위반 사전 하드 차단 (호출자가 금지된 xhigh/max/ultra 요청 시 Fail-Closed)
  const reqEffortLower = typeof request.requestedEffort === "string" ? request.requestedEffort.trim().toLowerCase() : "";
  if (reqEffortLower && (!reqModelLower || reqModelLower.includes("astra") || reqModelLower.startsWith("gpt-"))) {
    const blockedGlobal = new Set(policy.guardrails?.codexBlockedEfforts || ["max", "ultra", "persistent"]);
    if (blockedGlobal.has(reqEffortLower)) {
      return buildBlockedDispatch(
        "CODEX_EFFORT_HARD_BLOCKED",
        `Codex effort '${reqEffortLower}'는 요금제와 무관하게 영구 하드 차단됩니다(허용 상한: non-pro high, pro 고위험 한정 xhigh).`,
        { requestedEffort: reqEffortLower }
      );
    }
    if (reqEffortLower === "xhigh") {
      const codexPlan = typeof request.codex?.planType === "string" ? request.codex.planType.trim().toLowerCase() : "";
      if (codexPlan !== "pro") {
        return buildBlockedDispatch(
          "CODEX_EFFORT_CAP_EXCEEDED",
          `plan_type='${codexPlan || "unknown"}'에서는 Codex effort가 high 상한으로 고정되며 xhigh는 하드 차단됩니다.`,
          { planType: codexPlan || null, requestedEffort: reqEffortLower, maxEffort: "high" }
        );
      }
      if (effectiveRisk !== "high") {
        return buildBlockedDispatch(
          "CODEX_XHIGH_HIGH_RISK_ONLY",
          "plan_type === 'pro'에서도 Codex xhigh는 고위험(risk: high) 작업에만 선택 허용됩니다.",
          { planType: codexPlan, requestedEffort: reqEffortLower, risk: effectiveRisk }
        );
      }
    }
  }

  /** @type {string[]} */
  const warnings = [];
  /** @type {string[]} */
  const reasons = [];
  if (isCrossRepository === true) {
    warnings.push("포크 PR(isCrossRepository: true): 로컬 코드 실행 및 Executable Review를 영구 차단하고 읽기 전용 diff 감사만 허용합니다.");
  }

  // Gemini 잔여량 평가 (3순위 반전 감속 및 반대 가문 선정용)
  const gemWeekly = parseValidFraction(request.antigravityGemini?.weeklyFraction);
  const gem5h = parseValidFraction(request.antigravityGemini?.fiveHourFraction);
  const gemCooldown = Boolean(request.antigravityGemini?.cooldownActive);
  const gemOauthOk = request.antigravityGemini?.oauthEligible !== false && !request.antigravityGemini?.sourceError;
  const gemTierInfo = evaluateAntigravityTier({
    weeklyFraction: gemWeekly,
    burst5hFraction: gem5h,
    failClosedOnUnknown: false,
  });
  const gemCriticalBlocked =
    !gemOauthOk ||
    gemCooldown ||
    (gemWeekly !== null && gemWeekly < 0.05) ||
    (gem5h !== null && gem5h < 0.1);

  // 7) OpenAI / Anthropic 작성 PR → 반대 가문 Google Gemini 선정
  if (task === "pr_review" && (authorFamily === "openai" || authorFamily === "anthropic")) {
    if (gemCriticalBlocked) {
      return buildBlockedDispatch(
        "ALL_REVIEWERS_UNAVAILABLE_CRITICAL",
        "반대 가문 Antigravity Gemini가 Critical 임계치 미만 또는 비가용 상태여서 자동 호출을 차단합니다."
      );
    }
    const isHigh = effectiveRisk === "high";
    const gem5hBelowBrake = gem5h === null || gem5h < 0.35;
    const model = isHigh
      ? "gemini-4-carbon-high"
      : gem5hBelowBrake
        ? "gemini-4-neon-high"
        : "gemini-4-neon-xhigh";
    const effort = model === "gemini-4-neon-xhigh" ? "xhigh" : "high";
    const cliArgs = buildWorkerCliArgs({ agent: "antigravity", model, effort, timeoutMs: effectiveTimeoutMs });
    const botSetCliArgs = buildBotSetCliArgs({ agent: "antigravity", model, effort });
    return redactDeep({
      ok: true,
      schema: AUDIT_DISPATCH_SCHEMA,
      policyVersion: policy.version,
      blocked: false,
      repo: normalizedRepo,
      task,
      risk: effectiveRisk,
      tier: "opposite_google",
      sandbox,
      dispatch: {
        provider: "antigravity",
        agent: "antigravity",
        family: "google",
        model,
        effort,
        timeoutMs: effectiveTimeoutMs,
        cliArgs,
        botSetCliArgs,
        sameFamilyFallback: false,
        requiresTrackAOnFallback: false,
        requiresOwnerConfirmationOnFallback: false,
        requiresEvidenceCitation: false,
      },
      factJudgeHook: buildFactJudgeDispatch({ repo: normalizedRepo, headRefOid: null }),
      executableReviewGate: evaluateExecutableReviewGate({
        repo: normalizedRepo,
        risk: effectiveRisk,
        isCrossRepository,
        trustedAuthor: request.trustedAuthor === true,
      }),
      reasons: [`${authorFamily} 작성 PR이므로 반대 가문 Antigravity ${model}로 교차 감사를 배정했습니다.`],
      warnings,
    });
  }

  // 8) 1순위: Codex Plus/Pro gpt-6.3-astra (weekly > 0.20 AND 5h > 0.20, 미확인 시 Fail-Closed)
  const tier1Cfg = policy.reviewLadder.tier1Codex;
  const codexWeekly = parseValidFraction(request.codex?.weeklyFraction);
  const codex5h = parseValidFraction(request.codex?.fiveHourFraction);
  const codexPlanType =
    typeof request.codex?.planType === "string" && request.codex.planType.trim()
      ? request.codex.planType.trim().toLowerCase()
      : null;
  const codexEffortGuard = evaluateCodexEffortGuard({
    planType: codexPlanType,
    requestedEffort: reqEffortLower || tier1Cfg.defaultEffort,
    risk: effectiveRisk,
    allowCodexAstra: true,
    allowedPlanTypes: tier1Cfg.allowedPlanTypes,
  });

  let codexSkipReason = null;
  if (!request.codex || request.codex.sourceError === true) {
    codexSkipReason = "fail_closed:codex_source_unknown_or_error";
  } else if (request.codex.oauthEligible === false) {
    codexSkipReason = "oauth:codex_ineligible";
  } else if (request.codex.cooldownActive === true) {
    codexSkipReason = "cooldown:codex_active";
  } else if (!codexEffortGuard.allowed) {
    codexSkipReason = codexEffortGuard.reason;
  } else if (codexWeekly === null || codex5h === null) {
    codexSkipReason = "fail_closed:codex_quota_unknown";
  } else if (codexWeekly <= tier1Cfg.minWeeklyExclusive) {
    codexSkipReason = "quota:codex_weekly_at_or_below_0.20";
  } else if (codex5h <= tier1Cfg.min5hExclusive) {
    codexSkipReason = "quota:codex_5h_at_or_below_0.20";
  }

  if (!codexSkipReason) {
    const effort = codexEffortGuard.effectiveEffort || "high";
    const cliArgs = buildWorkerCliArgs({
      agent: "codex",
      model: tier1Cfg.model,
      effort,
      timeoutMs: effectiveTimeoutMs,
    });
    const botSetCliArgs = buildBotSetCliArgs({
      agent: "codex",
      model: tier1Cfg.model,
      effort,
    });
    reasons.push(
      `1순위 Codex ${tier1Cfg.model}(plan_type=${codexEffortGuard.planType}, effort=${effort}, weekly=${codexWeekly}, 5h=${codex5h})를 선택했습니다.`
    );
    return redactDeep({
      ok: true,
      schema: AUDIT_DISPATCH_SCHEMA,
      policyVersion: policy.version,
      blocked: false,
      repo: normalizedRepo,
      task,
      risk: effectiveRisk,
      tier: "tier1_codex_astra",
      sandbox,
      dispatch: {
        provider: "codex",
        agent: "codex",
        family: "openai",
        model: tier1Cfg.model,
        effort,
        planType: codexEffortGuard.planType,
        effortCap: codexEffortGuard.maxEffort,
        timeoutMs: effectiveTimeoutMs,
        cliArgs,
        botSetCliArgs,
        sameFamilyFallback: false,
        requiresTrackAOnFallback: false,
        requiresOwnerConfirmationOnFallback: false,
        requiresEvidenceCitation: true,
        citationGuard: ANTI_HALLUCINATION_GUARDS.citationOrDowngrade,
      },
      factJudgeHook: buildFactJudgeDispatch({ repo: normalizedRepo, headRefOid: null }),
      executableReviewGate: evaluateExecutableReviewGate({
        repo: normalizedRepo,
        risk: effectiveRisk,
        isCrossRepository,
        trustedAuthor: request.trustedAuthor === true,
      }),
      reasons,
      warnings,
    });
  }

  reasons.push(`1순위 Codex 미충족(${codexSkipReason})으로 2순위 무료 3P Opus를 평가합니다.`);

  // 9) 2순위: Antigravity 무료 3P claude-opus-5-5-high (3p-weekly >= 0.25 AND 3p-5h >= 0.20, useG1Credits: false 강제)
  const tier2Cfg = policy.reviewLadder.tier2ThreePOpus;
  const threePWeekly = parseValidFraction(request.antigravity3p?.weeklyFraction);
  const threeP5h = parseValidFraction(request.antigravity3p?.fiveHourFraction);
  const threeP5hDisabled = request.antigravity3p?.fiveHourDisabled === true;

  let threePSkipReason = null;
  if (request.subscriptionErrorBlocked === true) {
    threePSkipReason = "subscription_error_blocked";
    warnings.push("구독 결제/인증 오류(blockOnSubscriptionError)로 3P 우회를 차단했습니다.");
  } else if (!request.antigravity3p || request.antigravity3p.sourceError === true) {
    threePSkipReason = "fail_closed:3p_source_unknown_or_error";
  } else if (request.antigravity3p.oauthEligible === false) {
    threePSkipReason = "oauth:3p_ineligible";
  } else if (request.antigravity3p.cooldownActive === true) {
    threePSkipReason = "cooldown:3p_active";
  } else if (threePWeekly === null) {
    threePSkipReason = "fail_closed:3p_weekly_unknown";
  } else if (threePWeekly < tier2Cfg.hardCircuitBreakerBelowWeekly) {
    threePSkipReason = "quota:3p_hard_circuit_breaker_below_0.05";
  } else if (threePWeekly < tier2Cfg.min3pWeeklyInclusive) {
    threePSkipReason = "quota:3p_frozen_below_0.25";
  } else if (!threeP5hDisabled && threeP5h === null) {
    threePSkipReason = "fail_closed:3p_5h_unknown";
  } else if (!threeP5hDisabled && threeP5h !== null && threeP5h < tier2Cfg.min3p5hInclusive) {
    threePSkipReason = "quota:3p_5h_below_0.20";
  }

  if (!threePSkipReason) {
    const cliArgs = buildWorkerCliArgs({
      agent: "antigravity",
      model: tier2Cfg.model,
      effort: tier2Cfg.effort,
      timeoutMs: effectiveTimeoutMs,
      is3p: true,
      useG1Credits: false,
    });
    const botSetCliArgs = buildBotSetCliArgs({
      agent: "antigravity",
      model: tier2Cfg.model,
      effort: tier2Cfg.effort,
    });
    reasons.push(
      `2순위 무료 3P 중간 쿠션 ${tier2Cfg.model}(3p-weekly=${threePWeekly}, useG1Credits:false, allow3pSonnet:false)를 선택했습니다.`
    );
    return redactDeep({
      ok: true,
      schema: AUDIT_DISPATCH_SCHEMA,
      policyVersion: policy.version,
      blocked: false,
      repo: normalizedRepo,
      task,
      risk: effectiveRisk,
      tier: "tier2_free_3p_opus",
      sandbox,
      dispatch: {
        provider: "antigravity",
        agent: "antigravity",
        family: "anthropic",
        model: tier2Cfg.model,
        effort: tier2Cfg.effort,
        quotaBucket: "3p-weekly",
        allow3pSonnet: false,
        useG1Credits: false,
        settings: { useG1Credits: false },
        timeoutMs: effectiveTimeoutMs,
        cliArgs,
        botSetCliArgs,
        sameFamilyFallback: false,
        requiresTrackAOnFallback: false,
        requiresOwnerConfirmationOnFallback: false,
        requiresEvidenceCitation: true,
        citationGuard: ANTI_HALLUCINATION_GUARDS.citationOrDowngrade,
      },
      factJudgeHook: buildFactJudgeDispatch({ repo: normalizedRepo, headRefOid: null }),
      executableReviewGate: evaluateExecutableReviewGate({
        repo: normalizedRepo,
        risk: effectiveRisk,
        isCrossRepository,
        trustedAuthor: request.trustedAuthor === true,
      }),
      reasons,
      warnings,
    });
  }

  reasons.push(`2순위 3P Opus 미충족(${threePSkipReason})으로 3순위 Gemini 폴백을 평가합니다.`);

  // 10) 3순위: Gemini 4 Carbon High 즉시 교체 (작성자 Carbon 시 Neon XHigh / 5h < 0.35 시 Neon High 반전)
  if (gemCriticalBlocked) {
    return buildBlockedDispatch(
      "ALL_REVIEWERS_UNAVAILABLE_CRITICAL",
      "Codex·3P Opus·Antigravity Gemini가 모두 불가하거나 Critical 임계치 미만이어서 자동 호출을 차단합니다.",
      { codexSkipReason, threePSkipReason, antigravityTier: gemTierInfo.effectiveTier }
    );
  }

  const tier3Cfg = policy.reviewLadder.tier3GeminiFallback;
  const authorLower = authorAgentRaw.toLowerCase();
  const isCarbonAuthor =
    authorLower.includes("carbon") || authorLower.includes("gemini-pro-orchestrator");
  const burst5hDegraded = gem5h === null || gem5h < tier3Cfg.invertedDegradeBelow5h;

  let fbModel = tier3Cfg.defaultModel;
  let fbEffort = tier3Cfg.defaultEffort;
  if (isCarbonAuthor) {
    if (burst5hDegraded) {
      fbModel = tier3Cfg.invertedModelDegraded;
      fbEffort = tier3Cfg.invertedEffortDegraded;
    } else {
      fbModel = tier3Cfg.invertedModelGreen;
      fbEffort = tier3Cfg.invertedEffortGreen;
    }
  }

  const cliArgs = buildWorkerCliArgs({
    agent: "antigravity",
    model: fbModel,
    effort: fbEffort,
    timeoutMs: effectiveTimeoutMs,
  });
  const botSetCliArgs = buildBotSetCliArgs({
    agent: "antigravity",
    model: fbModel,
    effort: fbEffort,
  });

  warnings.push(
    "동일 가문 폴백 감사(sameFamilyFallback: true): Track A 2인 심사 및 소유자 확인 가드가 필수 유지됩니다."
  );
  reasons.push(
    isCarbonAuthor
      ? `3순위 셀프 리뷰 방지 반전으로 ${fbModel}(gemini-5h=${gem5h ?? "unknown"})을 배치했습니다.`
      : `3순위 즉시 교체 모델로 ${fbModel}을 배치했습니다.`
  );

  return redactDeep({
    ok: true,
    schema: AUDIT_DISPATCH_SCHEMA,
    policyVersion: policy.version,
    blocked: false,
    repo: normalizedRepo,
    task,
    risk: effectiveRisk,
    tier: "tier3_gemini_fallback",
    sandbox,
    dispatch: {
      provider: "antigravity",
      agent: "antigravity",
      family: "google",
      model: fbModel,
      effort: fbEffort,
      timeoutMs: effectiveTimeoutMs,
      cliArgs,
      botSetCliArgs,
      sameFamilyFallback: true,
      requiresTrackAOnFallback: true,
      requiresOwnerConfirmationOnFallback: true,
      requiresEvidenceCitation: false,
    },
    factJudgeHook: buildFactJudgeDispatch({ repo: normalizedRepo, headRefOid: null }),
    executableReviewGate: evaluateExecutableReviewGate({
      repo: normalizedRepo,
      risk: effectiveRisk,
      isCrossRepository,
      trustedAuthor: request.trustedAuthor === true,
    }),
    reasons,
    warnings,
  });
}

/**
 * `Citation-or-Downgrade` 출력 검증기.
 * `Astra`/`Opus`의 `Blocker`/`Major` 판정에 아래 4대 근거가 하나라도 누락·불일치하면
 * 비차단 `UNVERIFIED_NIT`로 자동 강등한다:
 * ① 고정 `headRefOid` (기대 PR OID 지정 시 일치 필수)
 * ② `파일:라인` diff 원문
 * ③ 위반 규칙
 * ④ 검증 실행 출력 또는 재현 반례
 *
 * @param {{
 *   reviewerModel?: string,
 *   expectedHeadRefOid?: string | null,
 *   findings?: Array<Record<string, any>>,
 * }} payload
 * @param {{ enforceAllModels?: boolean }} [options]
 */
export function verifyAuditFindings(payload, options = {}) {
  const rec = payload && typeof payload === "object" ? payload : {};
  const reviewerModel = typeof rec.reviewerModel === "string" ? rec.reviewerModel.trim() : "";
  const reviewerLower = reviewerModel.toLowerCase();
  const expectedOid =
    typeof rec.expectedHeadRefOid === "string" && HEX_OID_RE.test(rec.expectedHeadRefOid.trim())
      ? rec.expectedHeadRefOid.trim().toLowerCase()
      : null;
  const targetModels = ANTI_HALLUCINATION_GUARDS.citationOrDowngrade.targetModels.map((m) => m.toLowerCase());
  const appliesCitationGuard =
    Boolean(options.enforceAllModels) ||
    !reviewerLower ||
    targetModels.some((t) => reviewerLower === t || reviewerLower.includes("astra") || reviewerLower.includes("opus"));

  const rawFindings = Array.isArray(rec.findings) ? rec.findings : [];
  const normalizedFindings = [];
  let blockerCount = 0;
  let majorCount = 0;
  let unverifiedNitCount = 0;
  let downgradedCount = 0;

  for (let i = 0; i < rawFindings.length; i += 1) {
    const f = rawFindings[i] && typeof rawFindings[i] === "object" ? rawFindings[i] : {};
    const origSeverityRaw = typeof f.severity === "string" ? f.severity.trim() : "Nit";
    const origUpper = origSeverityRaw.toUpperCase();
    const isBlockingSeverity = origUpper === "BLOCKER" || origUpper === "MAJOR";

    const findingOid = typeof f.headRefOid === "string" ? f.headRefOid.trim().toLowerCase() : "";
    const fileLineDiff = typeof f.fileLineDiff === "string" ? f.fileLineDiff.trim() : "";
    const violatedRule = typeof f.violatedRule === "string" ? f.violatedRule.trim() : "";
    const verificationOutput = typeof f.verificationOutput === "string" ? f.verificationOutput.trim() : "";
    const counterexample = typeof f.counterexample === "string" ? f.counterexample.trim() : "";

    /** @type {string[]} */
    const missingEvidence = [];
    if (!HEX_OID_RE.test(findingOid)) {
      missingEvidence.push("headRefOid");
    } else if (expectedOid && findingOid !== expectedOid && !expectedOid.startsWith(findingOid) && !findingOid.startsWith(expectedOid)) {
      missingEvidence.push("headRefOid_mismatch");
    }
    const hasFileLine = FILE_LINE_REF_RE.test(fileLineDiff);
    const diffRemainder = fileLineDiff.replace(FILE_LINE_REF_RE, "").trim();
    const hasDiffBody =
      diffRemainder.length >= 3 && (fileLineDiff.includes("\n") || /[+-]/.test(fileLineDiff) || diffRemainder.length >= 6);
    if (!fileLineDiff || !hasFileLine || !hasDiffBody) {
      missingEvidence.push("fileLineDiff");
    }
    if (!violatedRule) {
      missingEvidence.push("violatedRule");
    }
    if (!verificationOutput && !counterexample) {
      missingEvidence.push("verificationOutputOrCounterexample");
    }

    if (appliesCitationGuard && isBlockingSeverity && missingEvidence.length > 0) {
      downgradedCount += 1;
      unverifiedNitCount += 1;
      normalizedFindings.push({
        id: f.id || `finding-${i + 1}`,
        title: typeof f.title === "string" ? f.title : "",
        severity: "UNVERIFIED_NIT",
        originalSeverity: origSeverityRaw,
        downgraded: true,
        blocking: false,
        citationVerified: false,
        missingEvidence,
      });
    } else {
      if (origUpper === "BLOCKER") blockerCount += 1;
      else if (origUpper === "MAJOR") majorCount += 1;
      else if (origUpper === "UNVERIFIED_NIT") unverifiedNitCount += 1;

      normalizedFindings.push({
        id: f.id || `finding-${i + 1}`,
        title: typeof f.title === "string" ? f.title : "",
        severity: origSeverityRaw,
        originalSeverity: origSeverityRaw,
        downgraded: false,
        blocking: isBlockingSeverity,
        citationVerified: isBlockingSeverity ? missingEvidence.length === 0 : true,
        missingEvidence: isBlockingSeverity ? missingEvidence : [],
      });
    }
  }

  const verdict = blockerCount === 0 && majorCount === 0 ? "PASS" : "REQUEST_CHANGES";
  return redactDeep({
    ok: true,
    schema: AUDIT_FINDINGS_VERIFICATION_SCHEMA,
    reviewerModel: reviewerModel || null,
    expectedHeadRefOid: expectedOid,
    appliesCitationGuard,
    verdict,
    blockerCount,
    majorCount,
    unverifiedNitCount,
    downgradedCount,
    citationVerified: downgradedCount === 0,
    findings: normalizedFindings,
  });
}

/**
 * 분쟁 블로커의 API/버전 환각 진위를 단발 대조하는 `Carbon-Medium`(95.8%) 팩트 심판 게이트 명세를 생성한다.
 *
 * @param {{
 *   repo?: string,
 *   headRefOid?: string | null,
 *   disputedFindingId?: string | null,
 *   targetFiles?: string[],
 *   lockfiles?: string[],
 * }} [request]
 */
export function buildFactJudgeDispatch(request = {}) {
  const cfg = ANTI_HALLUCINATION_GUARDS.carbonMediumFactJudge;
  const cliArgs = buildWorkerCliArgs({
    agent: cfg.agent,
    model: cfg.model,
    effort: cfg.effort,
    timeoutMs: DEFAULT_DISPATCH_TIMEOUT_MS,
  });
  const botSetCliArgs = buildBotSetCliArgs({
    agent: cfg.agent,
    model: cfg.model,
    effort: cfg.effort,
  });
  return redactDeep({
    ok: true,
    schema: FACT_JUDGE_DISPATCH_SCHEMA,
    repo: normalizeRepoKey(request.repo || "") || null,
    headRefOid: typeof request.headRefOid === "string" ? request.headRefOid.trim() : null,
    disputedFindingId: typeof request.disputedFindingId === "string" ? request.disputedFindingId.trim() : null,
    agent: cfg.agent,
    model: cfg.model,
    effort: cfg.effort,
    nonHallucinationPct: cfg.nonHallucinationPct,
    singleShotReadOnly: true,
    consumesWatchPrRetry: false,
    targetFiles: Array.isArray(request.targetFiles) ? request.targetFiles.filter((x) => typeof x === "string") : [],
    lockfiles: Array.isArray(request.lockfiles) ? request.lockfiles.filter((x) => typeof x === "string") : [],
    cliArgs,
    botSetCliArgs,
  });
}

/**
 * 고위험 `Executable Review` 실행 적격 여부를 Fail-Closed 판정한다.
 * 포크 PR(`isCrossRepository !== false`), 비신뢰 작성자, 미허용 저장소, 비고위험 PR은 즉시 차단한다.
 *
 * @param {{
 *   repo?: string,
 *   risk?: "standard" | "high",
 *   isCrossRepository?: boolean,
 *   trustedAuthor?: boolean,
 *   offlineEnvEnforced?: boolean,
 * }} [request]
 * @param {{ policy?: any }} [options]
 */
export function evaluateExecutableReviewGate(request = {}, options = {}) {
  const policy = options.policy || DEFAULT_MODEL_POLICY;
  const allowlist = new Set((policy.allowedRepositories || []).map(normalizeRepoKey));
  const repo = normalizeRepoKey(request.repo || "");
  /** @type {string[]} */
  const reasons = [];

  if (!repo || !allowlist.has(repo)) reasons.push("repo_not_in_allowlist");
  if (request.isCrossRepository !== false) reasons.push("is_cross_repository_must_be_false");
  if (request.trustedAuthor !== true) reasons.push("trusted_author_required");
  if (request.risk !== "high") reasons.push("high_risk_only");
  if (request.offlineEnvEnforced === false) reasons.push("offline_sqlx_env_required");

  const allowed = reasons.length === 0;
  return redactDeep({
    ok: true,
    schema: EXECUTABLE_REVIEW_GATE_SCHEMA,
    allowed,
    repo: repo || null,
    isCrossRepository: request.isCrossRepository ?? null,
    trustedAuthor: request.trustedAuthor === true,
    risk: request.risk || "standard",
    requiredEnv: {
      SQLX_OFFLINE: "true",
      stripSecrets: true,
    },
    timeoutMs: DEFAULT_DISPATCH_TIMEOUT_MS,
    readOnlyWorktreeRequired: true,
    blockedReasons: reasons,
  });
}

/**
 * CLI 인자에서 JSON 페이로드를 읽는다 (`--file` 또는 `--json`).
 * @param {string[]} args
 */
function loadJsonPayloadArg(args) {
  let filePath = null;
  let inlineJson = null;
  let compact = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--compact") compact = true;
    else if (a === "--file" && i + 1 < args.length) {
      filePath = args[i + 1];
      i += 1;
    } else if (a === "--json" && i + 1 < args.length) {
      inlineJson = args[i + 1];
      i += 1;
    } else {
      throw new Error(`알 수 없는 옵션입니다: ${a}`);
    }
  }
  if (!filePath && !inlineJson) {
    throw new Error("--file <json> 또는 --json <payload>가 필요합니다.");
  }
  const raw = filePath ? readRegularFileNoFollow(filePath).buffer.toString("utf8") : String(inlineJson);
  return { payload: JSON.parse(raw), compact };
}

/**
 * CLI 진입점.
 * @param {string[]} [argv]
 * @param {{ stdout?: (s: string) => void, stderr?: (s: string) => void }} [options]
 * @returns {number}
 */
export function main(argv = process.argv.slice(2), options = {}) {
  const writeOut = options.stdout || ((s) => process.stdout.write(s));
  const writeErr = options.stderr || ((s) => process.stderr.write(s));

  if (!Array.isArray(argv) || argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    writeOut(
      [
        "사용법: audit-dispatch <subcommand> (--file <json> | --json <str>) [--compact]",
        "",
        "서브커맨드:",
        "  prepare          리뷰·패널 워커 안전 디스패치 사전 검사 및 CLI 조립 (Fail-Closed)",
        "  verify-findings  Astra/Opus 출력 근거 검증기 (Citation-or-Downgrade)",
        "  fact-judge       Carbon-Medium(95.8%) 분쟁 블로커 팩트 심판 명세 생성",
        "  executable-gate  고위험 Executable Review 실행 적격성 판정 (isCrossRepository === false)",
        "",
      ].join("\n")
    );
    return 0;
  }

  const sub = argv[0];
  try {
    const { payload, compact } = loadJsonPayloadArg(argv.slice(1));
    let result;
    if (sub === "prepare") result = prepareAuditDispatch(payload);
    else if (sub === "verify-findings") result = verifyAuditFindings(payload);
    else if (sub === "fact-judge") result = buildFactJudgeDispatch(payload);
    else if (sub === "executable-gate") result = evaluateExecutableReviewGate(payload);
    else {
      writeErr(`알 수 없는 서브커맨드입니다: ${sub}\n`);
      return 2;
    }
    writeOut(compact ? `${JSON.stringify(result)}\n` : `${JSON.stringify(result, null, 2)}\n`);
    if (sub === "prepare" && !result.ok) return 1;
    return 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    writeErr(`audit-dispatch 오류: ${msg}\n`);
    return 2;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  process.exitCode = main(process.argv.slice(2));
}
