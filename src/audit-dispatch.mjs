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
 * 6. Phase 2 (P1): `Carbon-Medium`(95.8%) 단발 팩트 심판 프로토콜(`fact-adjudication.mjs`) 및 고위험 신뢰 동일 저장소
 *    `Executable Review` 격리 읽기 전용 워크트리 실행·불변 증거 수락 검증(`executable-review.mjs`)을 통합한다.
 */

import { pathToFileURL } from "node:url";

import {
  EXECUTABLE_REVIEW_EVIDENCE_SCHEMA,
  EXECUTABLE_REVIEW_VALIDATION_SCHEMA,
  canonicalJsonStringify,
  createImmutableExecutableEvidence,
  isSensitiveExecRepoPath,
  normalizeExecRepoPath,
  parseFileLineSpec,
  persistImmutableEvidence,
  runExecutableReview,
  validateExecutableReviewResult,
  verifyImmutableExecutableEvidence,
} from "./executable-review.mjs";
import {
  FACT_ADJUDICATION_DECISION_SCHEMA,
  FACT_ADJUDICATION_PACKET_SCHEMA,
  FACT_ADJUDICATION_RESULT_SCHEMA,
  applyFactAdjudicationDecision,
  buildFactAdjudicationPrompt,
  collectFactAdjudicationEvidence,
  evaluateFactAdjudicationEligibility,
  extractLockfileDefinitions,
  isSensitiveRepoPath,
  prepareFactAdjudication,
  runFactAdjudication,
  verifyFactAdjudicationResult,
} from "./fact-adjudication.mjs";
import {
  ANTI_HALLUCINATION_GUARDS,
  DEFAULT_MODEL_POLICY,
  buildBotSetCliArgs,
  buildWorkerCliArgs,
  evaluateAntigravityTier,
  evaluateCodexEffortGuard,
  evaluateDualWindowQuota,
  isResetTimeElapsed,
  isRetiredSonnetModel,
  isValidQuotaFraction,
  loadModelPolicy,
  redactDeep,
  validateModelPolicyStructure,
} from "./model-advisor.mjs";
import { readRegularFileNoFollow } from "./rsi-guard.mjs";

export {
  EXECUTABLE_REVIEW_EVIDENCE_SCHEMA,
  EXECUTABLE_REVIEW_VALIDATION_SCHEMA,
  FACT_ADJUDICATION_DECISION_SCHEMA,
  FACT_ADJUDICATION_PACKET_SCHEMA,
  FACT_ADJUDICATION_RESULT_SCHEMA,
  applyFactAdjudicationDecision,
  buildFactAdjudicationPrompt,
  canonicalJsonStringify,
  collectFactAdjudicationEvidence,
  createImmutableExecutableEvidence,
  evaluateFactAdjudicationEligibility,
  extractLockfileDefinitions,
  isSensitiveExecRepoPath,
  isSensitiveRepoPath,
  parseFileLineSpec,
  persistImmutableEvidence,
  prepareFactAdjudication,
  runExecutableReview,
  runFactAdjudication,
  validateExecutableReviewResult,
  verifyFactAdjudicationResult,
  verifyImmutableExecutableEvidence,
};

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
const FULL_HEX_OID_RE = /^[a-f0-9]{40}$/i;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const FILE_LINE_REF_RE = /(?:^|[\s(`"'[])([A-Za-z0-9_./-]+\.[A-Za-z0-9_+-]+):(\d{1,10})(?:-(\d{1,10}))?(?=$|[\s)`"',;\]])/m;

/**
 * 선택적 `allowedRepositories` 옵션 타입을 검증한다(빈 배열 `[]`은 모든 저장소 차단 축소 제한으로 허용).
 * @param {unknown} raw
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
function validateOptionalAllowedRepositories(raw) {
  if (raw === undefined) return { ok: true };
  if (!Array.isArray(raw) || raw.some((r) => typeof r !== "string" || !r.trim())) {
    return { ok: false, reason: "options.allowedRepositories는 비어 있지 않은 문자열 배열(또는 축소 빈 배열 [])이어야 합니다." };
  }
  return { ok: true };
}

/**
 * SSOT 정책 allowlist를 권위 기준으로 고정하고, 옵션 `allowedRepositories`는 정책과의 교집합(축소)만 허용한다(R3-3·R4-3).
 * @param {any} policy
 * @param {unknown} optionsAllowed
 * @returns {Set<string>}
 */
function resolveEffectiveAuditAllowlist(policy, optionsAllowed) {
  const policySet = new Set(
    (Array.isArray(policy?.allowedRepositories) ? policy.allowedRepositories : [])
      .map(normalizeRepoKey)
      .filter(Boolean)
  );
  if (!Array.isArray(optionsAllowed)) return policySet;
  const intersected = new Set();
  for (const r of optionsAllowed) {
    const key = normalizeRepoKey(r);
    if (key && policySet.has(key)) intersected.add(key);
  }
  return intersected;
}

/**
 * 일반 plain object 여부를 판별한다.
 * @param {unknown} val
 * @returns {val is Record<string, any>}
 */
function isPlainAuditObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

/**
 * `audit-dispatch` 정책 객체를 안전하게 해석한다(partial 평문 객체는 SSOT 기본값 병합, malformed 입력은 Fail-Closed 반환).
 * @param {{ policy?: unknown, policyPath?: string }} [options]
 * @returns {{ ok: true, policy: any } | { ok: false, code: string, reason: string }}
 */
function resolveAuditPolicySafe(options = {}) {
  if (options?.policy !== undefined && options.policy !== null) {
    const schemaCheck = validateModelPolicyStructure(options.policy);
    if (!schemaCheck.ok) {
      return { ok: false, code: "MALFORMED_MODEL_POLICY", reason: schemaCheck.reason };
    }
    const raw = options.policy;
    const defLadder = DEFAULT_MODEL_POLICY.reviewLadder;
    const rawLadder = raw.reviewLadder || {};
    const defGuards = DEFAULT_MODEL_POLICY.antiHallucinationGuards;
    const rawGuards = raw.antiHallucinationGuards || {};
    return {
      ok: true,
      policy: {
        ...DEFAULT_MODEL_POLICY,
        ...raw,
        guardrails: {
          ...DEFAULT_MODEL_POLICY.guardrails,
          ...(isPlainAuditObject(raw.guardrails) ? raw.guardrails : {}),
          allow3pSonnet: false,
          useG1Credits: false,
        },
        reviewLadder: {
          tier1Codex: {
            ...defLadder.tier1Codex,
            ...(isPlainAuditObject(rawLadder.tier1Codex) ? rawLadder.tier1Codex : {}),
          },
          tier2ThreePOpus: {
            ...defLadder.tier2ThreePOpus,
            ...(isPlainAuditObject(rawLadder.tier2ThreePOpus) ? rawLadder.tier2ThreePOpus : {}),
            allow3pSonnet: false,
          },
          tier3GeminiFallback: {
            ...defLadder.tier3GeminiFallback,
            ...(isPlainAuditObject(rawLadder.tier3GeminiFallback) ? rawLadder.tier3GeminiFallback : {}),
          },
        },
        antiHallucinationGuards: {
          citationOrDowngrade: {
            ...defGuards.citationOrDowngrade,
            ...(isPlainAuditObject(rawGuards.citationOrDowngrade) ? rawGuards.citationOrDowngrade : {}),
          },
          carbonMediumFactJudge: {
            ...defGuards.carbonMediumFactJudge,
            ...(isPlainAuditObject(rawGuards.carbonMediumFactJudge) ? rawGuards.carbonMediumFactJudge : {}),
          },
          highRiskExecutableReview: {
            ...defGuards.highRiskExecutableReview,
            ...(isPlainAuditObject(rawGuards.highRiskExecutableReview) ? rawGuards.highRiskExecutableReview : {}),
          },
        },
        allowedRepositories: raw.allowedRepositories ?? DEFAULT_MODEL_POLICY.allowedRepositories,
      },
    };
  }
  if (options?.policyPath !== undefined && options.policyPath !== null) {
    if (typeof options.policyPath !== "string" || !options.policyPath.trim()) {
      return { ok: false, code: "MALFORMED_MODEL_POLICY", reason: "policyPath는 비어 있지 않은 문자열이어야 합니다." };
    }
    try {
      return { ok: true, policy: loadModelPolicy(options.policyPath.trim()) };
    } catch (err) {
      return {
        ok: false,
        code: "MALFORMED_MODEL_POLICY",
        reason: `model-policy 로드 실패: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  return { ok: true, policy: DEFAULT_MODEL_POLICY };
}

/**
 * 모든 배정 티어(opposite_google / Tier 1 / Tier 2 / Tier 3 / fact_judge)의 최종 에이전트·모델·CLI 인자를 공통 검증한다(M8).
 * 퇴출 Sonnet, 비허용 에이전트, 빈 `cliArgs`/`botSetCliArgs`가 절대 `ok: true`로 승인되지 않도록 Fail-Closed 차단한다.
 *
 * @param {{
 *   expectedAgent: "codex" | "antigravity",
 *   agent: unknown,
 *   model: unknown,
 *   botModel?: unknown,
 *   effort?: string | null,
 *   timeoutMs?: number | null,
 *   is3p?: boolean,
 *   useG1Credits?: boolean,
 *   policy: any,
 * }} spec
 * @returns {{ ok: true, agent: string, model: string, cliArgs: string[], botSetCliArgs: string[] } | { ok: false, code: string, reason: string }}
 */
function validateAndBuildFinalDispatchCli(spec) {
  const agent = typeof spec.agent === "string" ? spec.agent.trim() : "";
  const model = typeof spec.model === "string" ? spec.model.trim() : "";
  const botModel = typeof spec.botModel === "string" ? spec.botModel.trim() : "";
  if (isRetiredSonnetModel(model) || isRetiredSonnetModel(botModel)) {
    return {
      ok: false,
      code: "THREE_P_SONNET_RETIRED",
      reason: "퇴출된 Claude Sonnet 5.5는 어떤 티어·정책 주입으로도 배정할 수 없습니다.",
    };
  }
  if (!agent || agent.toLowerCase() !== spec.expectedAgent) {
    return {
      ok: false,
      code: "DISPATCH_AGENT_NOT_ALLOWED",
      reason: `허용되지 않은 배정 에이전트입니다(기대=${spec.expectedAgent}, 실제=${agent || "(미지정)"}).`,
    };
  }
  if (!model) {
    return {
      ok: false,
      code: "MALFORMED_MODEL_POLICY",
      reason: "배정 모델 이름이 비어 있습니다.",
    };
  }
  const cliArgs = buildWorkerCliArgs({
    agent,
    model,
    effort: spec.effort,
    timeoutMs: spec.timeoutMs,
    is3p: spec.is3p,
    useG1Credits: spec.useG1Credits,
    policy: spec.policy,
  });
  const botSetCliArgs = buildBotSetCliArgs({
    agent,
    model,
    effort: spec.effort,
    policy: spec.policy,
  });
  if (!Array.isArray(cliArgs) || cliArgs.length === 0 || !Array.isArray(botSetCliArgs) || botSetCliArgs.length === 0) {
    return {
      ok: false,
      code: "DISPATCH_CLI_ARGS_INVALID",
      reason: `유효한 워커/봇 CLI 인자를 생성할 수 없어 배정을 거부합니다(agent=${agent}, model=${model}).`,
    };
  }
  return { ok: true, agent, model, cliArgs, botSetCliArgs };
}

/**
 * 저장소 내부 안전 상대 경로만 허용한다(길이·깊이·세그먼트 상한 + 민감 경로 차단, O(N) 선형).
 * @param {unknown} rawPath
 * @returns {string | null}
 */
function normalizeRepoRelativePath(rawPath) {
  const clean = normalizeExecRepoPath(rawPath);
  if (!clean || isSensitiveExecRepoPath(clean)) return null;
  return clean;
}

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
  return isValidQuotaFraction(raw) ? /** @type {number} */ (raw) : null;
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

  const resolvedPolicy = resolveAuditPolicySafe(options);
  if (!resolvedPolicy.ok) {
    return buildBlockedDispatch(resolvedPolicy.code, resolvedPolicy.reason);
  }
  const policy = resolvedPolicy.policy;
  const task = request.task === "decision_panel" ? "decision_panel" : "pr_review";
  const risk = request.risk === "high" ? "high" : "standard";

  // 1) 허용 저장소 allowlist 검사 (Fail-Closed · R3-3·R4-3: 정책 allowlist 권위 기준 교집합 고정)
  const allowOptCheck = validateOptionalAllowedRepositories(options.allowedRepositories);
  if (!allowOptCheck.ok) {
    return buildBlockedDispatch("INVALID_ALLOWED_REPOSITORIES", allowOptCheck.reason);
  }
  const allowlist = resolveEffectiveAuditAllowlist(policy, options.allowedRepositories);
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

  // 3) 퇴출된 Sonnet 5.5 명시 요청 무조건 차단 (주입·부분 정책으로 우회 불가)
  const reqModelLower = typeof request.requestedModel === "string" ? request.requestedModel.trim().toLowerCase() : "";
  if (isRetiredSonnetModel(reqModelLower)) {
    return buildBlockedDispatch(
      "THREE_P_SONNET_RETIRED",
      "allow3pSonnet: false 정책에 따라 Claude Sonnet 5.5의 감사·패널 투입은 영구 금지됩니다."
    );
  }

  const authorAgentRaw = typeof request.authorAgent === "string" ? request.authorAgent.trim() : "";
  const authorFamily = detectAuthorFamily(authorAgentRaw);
  const effectiveRisk = task === "pr_review" && authorFamily === "unknown" ? "high" : risk;

  // 입력 headRefOid 검증 (전달된 경우 유효 HEX OID 필수, factJudgeHook에 전달)
  let normalizedHeadRefOid = null;
  if (request.headRefOid !== undefined && request.headRefOid !== null) {
    if (typeof request.headRefOid !== "string" || !HEX_OID_RE.test(request.headRefOid.trim())) {
      return buildBlockedDispatch(
        "INVALID_HEAD_REF_OID",
        "유효하지 않은 headRefOid 형식입니다(7~40자 16진수 SHA 필수).",
        { repo: normalizedRepo, headRefOid: request.headRefOid }
      );
    }
    normalizedHeadRefOid = request.headRefOid.trim().toLowerCase();
  }

  // 4) 단일 진실 게이트(evaluateExecutableReviewGate) 기반 포크·오프라인·실행 허가 통합 검사 (Fail-Closed)
  const isCrossRepository = request.isCrossRepository;
  const executableReviewGate = evaluateExecutableReviewGate(
    {
      repo: normalizedRepo,
      risk: effectiveRisk,
      isCrossRepository,
      trustedAuthor: request.trustedAuthor === true,
      offlineEnvEnforced: request.offlineEnvEnforced,
    },
    { policy, allowedRepositories: options.allowedRepositories }
  );

  // 5) 타임아웃 강제 (항상 1..600000ms 범위, 기본 600초)
  const effectiveTimeoutMs =
    Number.isInteger(request.timeoutMs) && request.timeoutMs > 0
      ? Math.min(request.timeoutMs, DEFAULT_DISPATCH_TIMEOUT_MS)
      : DEFAULT_DISPATCH_TIMEOUT_MS;

  const allowLocalExecution = Boolean(
    request.executableReview === true && executableReviewGate.allowed === true
  );

  const sandbox = Object.freeze({
    readOnly: true,
    worktree: "current",
    timeoutMs: effectiveTimeoutMs,
    allowProductCodeMutation: false,
    allowLocalExecution,
    forbidForkExecution: true,
  });

  if (request.executableReview === true && executableReviewGate.allowed !== true) {
    const code =
      isCrossRepository !== false
        ? "FORK_PR_EXECUTABLE_REVIEW_BLOCKED"
        : "EXECUTABLE_REVIEW_GATE_DENIED";
    const reason =
      isCrossRepository !== false
        ? "고위험 Executable Review는 isCrossRepository === false인 내부 신뢰 PR에만 허용됩니다(포크·미확인 PR 차단)."
        : `고위험 Executable Review 게이트 조건을 충족하지 못해 실행을 Fail-Closed 차단했습니다: ${executableReviewGate.blockedReasons.join(", ")}`;
    return buildBlockedDispatch(code, reason, {
      repo: normalizedRepo,
      isCrossRepository: isCrossRepository ?? null,
      sandbox,
      executableReviewGate,
      reasons: executableReviewGate.blockedReasons,
    });
  }

  const factJudgeHook = buildFactJudgeDispatch(
    {
      repo: normalizedRepo,
      headRefOid: normalizedHeadRefOid,
      mode: "preview",
    },
    { policy, allowedRepositories: options.allowedRepositories }
  );

  // 6) 명시적 Codex effort 위반 사전 하드 차단 (호출자가 금지된 xhigh/max/ultra 요청 시 Fail-Closed)
  const reqEffortLower = typeof request.requestedEffort === "string" ? request.requestedEffort.trim().toLowerCase() : "";
  if (reqEffortLower && (!reqModelLower || reqModelLower.includes("astra") || reqModelLower.startsWith("gpt-"))) {
    const blockedGlobal = new Set(
      Array.isArray(policy.guardrails?.codexBlockedEfforts)
        ? policy.guardrails.codexBlockedEfforts
        : ["max", "ultra", "persistent"]
    );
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

  const asOfMs =
    typeof options.asOfMs === "number" && Number.isFinite(options.asOfMs)
      ? options.asOfMs
      : typeof request.asOf === "string" && Number.isFinite(Date.parse(request.asOf))
        ? Date.parse(request.asOf)
        : Date.now();

  // Gemini 잔여량 평가 (공통 evaluateAntigravityTier Fail-Closed 판정 사용 — 미확인/범위 초과/만료 자동 배정 차단)
  const gemInput = request.antigravityGemini;
  const gemOauthOk =
    Boolean(gemInput) &&
    typeof gemInput === "object" &&
    gemInput.oauthEligible !== false &&
    gemInput.sourceError !== true;
  const gemCooldown = Boolean(gemInput?.cooldownActive);
  const gemWeeklyElapsed = isResetTimeElapsed(gemInput?.weeklyResetTime, asOfMs);
  const gem5hElapsed = isResetTimeElapsed(gemInput?.fiveHourResetTime, asOfMs);
  const gemWeeklyRaw = gemInput?.weeklyDisabled === true || gemWeeklyElapsed ? null : gemInput?.weeklyFraction;
  const gem5hRaw = gemInput?.fiveHourDisabled === true || gem5hElapsed ? null : gemInput?.fiveHourFraction;
  const gemTierInfo = evaluateAntigravityTier({
    weeklyFraction: gemWeeklyRaw,
    burst5hFraction: gem5hRaw,
    failClosedOnUnknown: true,
    policy,
  });
  const gemWeekly = gemTierInfo.weeklyFraction;
  const gem5h = gemTierInfo.burst5hFraction;
  const gemCriticalBlocked =
    !gemOauthOk ||
    gemCooldown ||
    gemWeeklyElapsed ||
    gem5hElapsed ||
    gemTierInfo.autoInvokeBlocked;

  // 7) OpenAI / Anthropic 작성 PR → 반대 가문 Google Gemini 선정
  if (task === "pr_review" && (authorFamily === "openai" || authorFamily === "anthropic")) {
    if (gemCriticalBlocked) {
      return buildBlockedDispatch(
        "ALL_REVIEWERS_UNAVAILABLE_CRITICAL",
        "반대 가문 Antigravity Gemini 잔여량이 미확인·범위 밖·만료 또는 Critical 임계치 미만이어서 자동 호출을 Fail-Closed 차단합니다.",
        {
          repo: normalizedRepo,
          sandbox,
          executableReviewGate,
          antigravityTier: gemTierInfo.effectiveTier,
          geminiReason: gemTierInfo.reason,
        }
      );
    }
    const isHigh = effectiveRisk === "high";
    const brakeThreshold =
      typeof policy.guardrails?.burst5hBrakeThreshold === "number"
        ? policy.guardrails.burst5hBrakeThreshold
        : 0.35;
    const gem5hBelowBrake = !isValidQuotaFraction(gem5h) || /** @type {number} */ (gem5h) < brakeThreshold;
    const oppositeRole = isHigh
      ? policy.antigravityUltra?.roles?.green?.security_infra_db || DEFAULT_MODEL_POLICY.antigravityUltra.roles.green.security_infra_db
      : gem5hBelowBrake
        ? policy.antigravityUltra?.roles?.yellow?.implementation || DEFAULT_MODEL_POLICY.antigravityUltra.roles.yellow.implementation
        : policy.antigravityUltra?.roles?.green?.implementation || DEFAULT_MODEL_POLICY.antigravityUltra.roles.green.implementation;
    const agent = oppositeRole?.agent || "antigravity";
    const model = oppositeRole?.model;
    const effort = oppositeRole?.effort;
    const validatedCli = validateAndBuildFinalDispatchCli({
      expectedAgent: "antigravity",
      agent,
      model,
      botModel: oppositeRole?.botModel,
      effort,
      timeoutMs: effectiveTimeoutMs,
      policy,
    });
    if (!validatedCli.ok) {
      return buildBlockedDispatch(validatedCli.code, validatedCli.reason, { repo: normalizedRepo });
    }
    const { cliArgs, botSetCliArgs } = validatedCli;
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
      factJudgeHook,
      executableReviewGate,
      reasons: [`${authorFamily} 작성 PR이므로 반대 가문 Antigravity ${model}로 교차 감사를 배정했습니다.`],
      warnings,
    });
  }

  // 8) 1순위: Codex Plus/Pro gpt-6.3-astra (weekly > 0.20 AND 5h > 0.20 두 창 실측 필수, 미확인/만료 시 Fail-Closed)
  const tier1Cfg = policy.reviewLadder?.tier1Codex;
  if (!isPlainAuditObject(tier1Cfg)) {
    return buildBlockedDispatch("MALFORMED_MODEL_POLICY", "policy.reviewLadder.tier1Codex 섹션이 누락되었거나 손상되었습니다.", {
      repo: normalizedRepo,
    });
  }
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
  if (!request.codex || typeof request.codex !== "object" || request.codex.sourceError === true) {
    codexSkipReason = "fail_closed:codex_source_unknown_or_error";
  } else if (request.codex.oauthEligible === false) {
    codexSkipReason = "oauth:codex_ineligible";
  } else if (request.codex.cooldownActive === true) {
    codexSkipReason = "cooldown:codex_active";
  } else if (!codexEffortGuard.allowed) {
    codexSkipReason = codexEffortGuard.reason;
  } else {
    const dualCodex = evaluateDualWindowQuota({
      weekly: {
        remainingFraction: request.codex.weeklyFraction,
        disabled: request.codex.weeklyDisabled === true,
        resetTime: request.codex.weeklyResetTime ?? null,
      },
      fiveHour: {
        remainingFraction: request.codex.fiveHourFraction,
        disabled: request.codex.fiveHourDisabled === true,
        resetTime: request.codex.fiveHourResetTime ?? null,
      },
      asOfMs,
      minWeekly: tier1Cfg.minWeeklyExclusive,
      min5h: tier1Cfg.min5hExclusive,
      inclusive: false,
      prefix: "codex",
    });
    if (dualCodex.warnings.length > 0) warnings.push(...dualCodex.warnings);
    if (!dualCodex.ok) {
      codexSkipReason = dualCodex.reason;
    }
  }

  if (!codexSkipReason) {
    const effort = codexEffortGuard.effectiveEffort || tier1Cfg.defaultEffort;
    const validatedCli = validateAndBuildFinalDispatchCli({
      expectedAgent: "codex",
      agent: tier1Cfg.agent,
      model: tier1Cfg.model,
      botModel: tier1Cfg.botModel,
      effort,
      timeoutMs: effectiveTimeoutMs,
      policy,
    });
    if (!validatedCli.ok) {
      return buildBlockedDispatch(validatedCli.code, validatedCli.reason, { repo: normalizedRepo });
    }
    const { cliArgs, botSetCliArgs } = validatedCli;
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
        provider: tier1Cfg.provider || tier1Cfg.agent,
        agent: tier1Cfg.agent,
        family: tier1Cfg.family,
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
        citationGuard: policy.antiHallucinationGuards?.citationOrDowngrade || ANTI_HALLUCINATION_GUARDS.citationOrDowngrade,
      },
      factJudgeHook,
      executableReviewGate,
      reasons,
      warnings,
    });
  }

  reasons.push(`1순위 Codex 미충족(${codexSkipReason})으로 2순위 무료 3P Opus를 평가합니다.`);

  // 9) 2순위: Antigravity 무료 3P claude-opus-5-5-high (3p-weekly >= 0.25 AND 3p-5h >= 0.20 두 창 실측 필수, fiveHourDisabled/누락/만료 Fail-Closed)
  const tier2Cfg = policy.reviewLadder.tier2ThreePOpus;
  const threePWeekly = parseValidFraction(request.antigravity3p?.weeklyFraction);

  let threePSkipReason = null;
  if (request.subscriptionErrorBlocked === true) {
    threePSkipReason = "subscription_error_blocked";
    warnings.push("구독 결제/인증 오류(blockOnSubscriptionError)로 3P 우회를 차단했습니다.");
  } else if (!request.antigravity3p || typeof request.antigravity3p !== "object" || request.antigravity3p.sourceError === true) {
    threePSkipReason = "fail_closed:3p_source_unknown_or_error";
  } else if (request.antigravity3p.oauthEligible === false) {
    threePSkipReason = "oauth:3p_ineligible";
  } else if (request.antigravity3p.cooldownActive === true) {
    threePSkipReason = "cooldown:3p_active";
  } else {
    const dual3p = evaluateDualWindowQuota({
      weekly: {
        remainingFraction: request.antigravity3p.weeklyFraction,
        disabled: request.antigravity3p.weeklyDisabled === true,
        resetTime: request.antigravity3p.weeklyResetTime ?? null,
      },
      fiveHour: {
        remainingFraction: request.antigravity3p.fiveHourFraction,
        disabled: request.antigravity3p.fiveHourDisabled === true,
        resetTime: request.antigravity3p.fiveHourResetTime ?? null,
      },
      asOfMs,
      minWeekly: tier2Cfg.min3pWeeklyInclusive,
      min5h: tier2Cfg.min3p5hInclusive,
      inclusive: true,
      hardWeeklyFloor: tier2Cfg.hardCircuitBreakerBelowWeekly,
      prefix: "3p",
    });
    if (dual3p.warnings.length > 0) warnings.push(...dual3p.warnings);
    if (!dual3p.ok) {
      threePSkipReason = dual3p.reason;
    }
  }

  if (!threePSkipReason) {
    const validatedCli = validateAndBuildFinalDispatchCli({
      expectedAgent: "antigravity",
      agent: tier2Cfg.agent,
      model: tier2Cfg.model,
      botModel: tier2Cfg.botModel,
      effort: tier2Cfg.effort,
      timeoutMs: effectiveTimeoutMs,
      is3p: true,
      useG1Credits: false,
      policy,
    });
    if (!validatedCli.ok) {
      return buildBlockedDispatch(validatedCli.code, validatedCli.reason, { repo: normalizedRepo });
    }
    const { cliArgs, botSetCliArgs } = validatedCli;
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
        provider: tier2Cfg.provider || tier2Cfg.agent,
        agent: tier2Cfg.agent,
        family: tier2Cfg.family,
        model: tier2Cfg.model,
        effort: tier2Cfg.effort,
        quotaBucket: tier2Cfg.quotaBucket || "3p-weekly",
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
        citationGuard: policy.antiHallucinationGuards?.citationOrDowngrade || ANTI_HALLUCINATION_GUARDS.citationOrDowngrade,
      },
      factJudgeHook,
      executableReviewGate,
      reasons,
      warnings,
    });
  }

  reasons.push(`2순위 3P Opus 미충족(${threePSkipReason})으로 3순위 Gemini 폴백을 평가합니다.`);

  // 10) 3순위: Gemini 4 Carbon High 즉시 교체 (작성자 Carbon 시 Neon XHigh / 5h < 0.35 시 Neon High 반전)
  if (gemCriticalBlocked) {
    return buildBlockedDispatch(
      "ALL_REVIEWERS_UNAVAILABLE_CRITICAL",
      "Codex·3P Opus·Antigravity Gemini가 모두 불가하거나 잔여량 미확인/Critical 상태여서 자동 호출을 Fail-Closed 차단합니다.",
      {
        repo: normalizedRepo,
        sandbox,
        executableReviewGate,
        codexSkipReason,
        threePSkipReason,
        antigravityTier: gemTierInfo.effectiveTier,
        geminiReason: gemTierInfo.reason,
      }
    );
  }

  const tier3Cfg = policy.reviewLadder.tier3GeminiFallback;
  const authorLower = authorAgentRaw.toLowerCase();
  const isCarbonAuthor =
    authorLower.includes("carbon") || authorLower.includes("gemini-pro-orchestrator");
  const burst5hDegraded = !isValidQuotaFraction(gem5h) || /** @type {number} */ (gem5h) < tier3Cfg.invertedDegradeBelow5h;

  let fbModel = tier3Cfg.defaultModel;
  let fbBotModel = tier3Cfg.defaultBotModel;
  let fbEffort = tier3Cfg.defaultEffort;
  if (isCarbonAuthor) {
    if (burst5hDegraded) {
      fbModel = tier3Cfg.invertedModelDegraded;
      fbBotModel = tier3Cfg.invertedBotModelDegraded;
      fbEffort = tier3Cfg.invertedEffortDegraded;
    } else {
      fbModel = tier3Cfg.invertedModelGreen;
      fbBotModel = tier3Cfg.invertedBotModelGreen;
      fbEffort = tier3Cfg.invertedEffortGreen;
    }
  }

  const validatedCli = validateAndBuildFinalDispatchCli({
    expectedAgent: "antigravity",
    agent: tier3Cfg.agent,
    model: fbModel,
    botModel: fbBotModel,
    effort: fbEffort,
    timeoutMs: effectiveTimeoutMs,
    policy,
  });
  if (!validatedCli.ok) {
    return buildBlockedDispatch(validatedCli.code, validatedCli.reason, { repo: normalizedRepo });
  }
  const { cliArgs, botSetCliArgs } = validatedCli;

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
    factJudgeHook,
    executableReviewGate,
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
  const buildInvalid = (code, reason, extra = {}) =>
    redactDeep({
      ok: false,
      schema: AUDIT_FINDINGS_VERIFICATION_SCHEMA,
      reviewerModel: extra.reviewerModel ?? null,
      expectedHeadRefOid: null,
      appliesCitationGuard: extra.appliesCitationGuard ?? true,
      verdict: extra.verdict || "INVALID_INPUT",
      errorCode: code,
      error: reason,
      blockerCount: 0,
      majorCount: 0,
      unverifiedNitCount: 0,
      downgradedCount: 0,
      citationVerified: false,
      executableReviewAccepted: false,
      findings: [],
      ...extra,
    });

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return buildInvalid("INVALID_PAYLOAD", "감사 결과 페이로드는 비어 있지 않은 JSON 객체여야 합니다.");
  }
  if (options !== undefined && options !== null && !isPlainAuditObject(options)) {
    return buildInvalid("INVALID_VERIFY_OPTIONS", "verifyAuditFindings options는 평문 객체여야 합니다.");
  }
  const safeOptions = isPlainAuditObject(options) ? options : {};
  if (
    safeOptions.repoPath !== undefined &&
    (typeof safeOptions.repoPath !== "string" || !safeOptions.repoPath.trim())
  ) {
    return buildInvalid("INVALID_VERIFY_OPTIONS", "options.repoPath는 비어 있지 않은 문자열이어야 합니다.");
  }
  if (
    safeOptions.policyPath !== undefined &&
    (typeof safeOptions.policyPath !== "string" || !safeOptions.policyPath.trim())
  ) {
    return buildInvalid("INVALID_VERIFY_OPTIONS", "options.policyPath는 비어 있지 않은 문자열이어야 합니다.");
  }
  if (
    safeOptions.expectedCanonicalDigestSha256 !== undefined &&
    (typeof safeOptions.expectedCanonicalDigestSha256 !== "string" ||
      !SHA256_RE.test(safeOptions.expectedCanonicalDigestSha256.trim()))
  ) {
    return buildInvalid(
      "INVALID_VERIFY_OPTIONS",
      "options.expectedCanonicalDigestSha256는 64자 16진수 SHA-256 문자열이어야 합니다."
    );
  }
  if (safeOptions.trustedEvidenceDigests !== undefined) {
    const rawDigests =
      safeOptions.trustedEvidenceDigests instanceof Set
        ? [...safeOptions.trustedEvidenceDigests]
        : safeOptions.trustedEvidenceDigests;
    if (
      !Array.isArray(rawDigests) ||
      rawDigests.length === 0 ||
      rawDigests.some((d) => typeof d !== "string" || !SHA256_RE.test(d.trim()))
    ) {
      return buildInvalid(
        "INVALID_VERIFY_OPTIONS",
        "options.trustedEvidenceDigests는 64자 16진수 SHA-256 비어 있지 않은 배열이어야 합니다."
      );
    }
  }
  for (const boolOpt of [
    "enforceAllModels",
    "requireExpectedHeadRefOid",
    "requireExecutableReview",
    "requireKernelSandbox",
  ]) {
    if (safeOptions[boolOpt] !== undefined && typeof safeOptions[boolOpt] !== "boolean") {
      return buildInvalid("INVALID_VERIFY_OPTIONS", `options.${boolOpt}는 boolean이어야 합니다.`);
    }
  }
  if (
    safeOptions.allowedRepositories !== undefined &&
    (!Array.isArray(safeOptions.allowedRepositories) ||
      safeOptions.allowedRepositories.some((r) => typeof r !== "string" || !r.trim()))
  ) {
    return buildInvalid("INVALID_VERIFY_OPTIONS", "options.allowedRepositories는 비어 있지 않은 문자열 배열이어야 합니다.");
  }

  const rec = payload;
  const resolvedPolicy = resolveAuditPolicySafe(safeOptions);
  if (!resolvedPolicy.ok) {
    return buildInvalid(resolvedPolicy.code, resolvedPolicy.reason);
  }
  const policy = resolvedPolicy.policy;
  const citationCfg = policy.antiHallucinationGuards?.citationOrDowngrade || ANTI_HALLUCINATION_GUARDS.citationOrDowngrade;
  const downgradeTo = citationCfg.downgradeTo || "UNVERIFIED_NIT";
  const reviewerModel = typeof rec.reviewerModel === "string" ? rec.reviewerModel.trim() : "";
  const reviewerLower = reviewerModel.toLowerCase();
  const targetModels = (Array.isArray(citationCfg.targetModels) ? citationCfg.targetModels : []).map((m) =>
    String(m).toLowerCase()
  );
  const appliesCitationGuard =
    Boolean(safeOptions.enforceAllModels) ||
    !reviewerLower ||
    targetModels.some((t) => reviewerLower === t || reviewerLower.includes("astra") || reviewerLower.includes("opus"));
  const requireExecutableReview = rec.requireExecutableReview === true || safeOptions.requireExecutableReview === true;
  const requireKernelSandbox = rec.requireKernelSandbox === true || safeOptions.requireKernelSandbox === true;

  // M1·R5-M1: 신뢰된 호출자 옵션(options)을 페이로드(rec)보다 우선하고, 상·하위 신뢰 조건 충돌 및 비정상 타입/null을 모두 감지한다.
  const hasOptRepo = safeOptions.expectedRepo !== undefined;
  const hasRecRepo = rec.expectedRepo !== undefined;
  const normOptRepo = hasOptRepo && typeof safeOptions.expectedRepo === "string" ? normalizeRepoKey(safeOptions.expectedRepo) : null;
  const normRecRepo = hasRecRepo && typeof rec.expectedRepo === "string" ? normalizeRepoKey(rec.expectedRepo) : null;
  const callerRepoConflict =
    (hasOptRepo && !normOptRepo) ||
    (hasRecRepo && !normRecRepo) ||
    Boolean(hasOptRepo && hasRecRepo && normOptRepo !== normRecRepo);
  const expectedRepo = hasOptRepo ? normOptRepo : normRecRepo;

  const hasOptCross = safeOptions.isCrossRepository !== undefined;
  const hasRecCross = rec.isCrossRepository !== undefined;
  const callerCrossConflict =
    (hasOptCross && typeof safeOptions.isCrossRepository !== "boolean") ||
    (hasRecCross && typeof rec.isCrossRepository !== "boolean") ||
    (hasOptCross && hasRecCross && safeOptions.isCrossRepository !== rec.isCrossRepository);
  const callerIsCrossRepository = hasOptCross ? safeOptions.isCrossRepository : rec.isCrossRepository;

  const hasOptTrusted = safeOptions.trustedAuthor !== undefined;
  const hasRecTrusted = rec.trustedAuthor !== undefined;
  const callerTrustedConflict =
    (hasOptTrusted && typeof safeOptions.trustedAuthor !== "boolean") ||
    (hasRecTrusted && typeof rec.trustedAuthor !== "boolean") ||
    (hasOptTrusted && hasRecTrusted && safeOptions.trustedAuthor !== rec.trustedAuthor);
  const callerTrustedAuthor = hasOptTrusted ? safeOptions.trustedAuthor : rec.trustedAuthor;

  // 1) findings 배열 및 각 항목의 필수 severity 엄격 검증
  //    (비배열 손상 입력 또는 누락·비문자열·오타 severity의 빈 PASS/Nit 강하 원천 차단)
  const ALLOWED_AUDIT_SEVERITIES = new Map([
    ["BLOCKER", "Blocker"],
    ["MAJOR", "Major"],
    ["MINOR", "Minor"],
    ["NIT", "Nit"],
    ["UNVERIFIED_NIT", "UNVERIFIED_NIT"],
  ]);
  if (!Array.isArray(rec.findings)) {
    return buildInvalid(
      "INVALID_FINDINGS_ARRAY",
      "findings 필드는 반드시 배열이어야 합니다(비배열 손상 입력은 PASS로 허용할 수 없습니다).",
      { reviewerModel: reviewerModel || null, appliesCitationGuard }
    );
  }
  const describeUntrustedValue = (val) => {
    if (val === null) return "null";
    if (val === undefined) return "undefined";
    if (typeof val === "string") return val.length > 80 ? `${val.slice(0, 80)}...` : val;
    if (typeof val === "number" || typeof val === "boolean") return `${val}`;
    if (Array.isArray(val)) return `array(length=${val.length})`;
    return `type:${typeof val}`;
  };

  for (let i = 0; i < rec.findings.length; i += 1) {
    const item = rec.findings[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      return buildInvalid(
        "INVALID_FINDING_ENTRY",
        `findings[${i}] 항목이 유효한 객체가 아닙니다.`,
        { reviewerModel: reviewerModel || null, appliesCitationGuard }
      );
    }
    const rawSev = typeof item.severity === "string" ? item.severity.trim() : "";
    if (!rawSev || !ALLOWED_AUDIT_SEVERITIES.has(rawSev.toUpperCase())) {
      return buildInvalid(
        "INVALID_FINDING_SEVERITY",
        `findings[${i}].severity가 허용된 심각도(Blocker|Major|Minor|Nit|UNVERIFIED_NIT)가 아닙니다: ${describeUntrustedValue(item.severity)}`,
        { reviewerModel: reviewerModel || null, appliesCitationGuard }
      );
    }
  }

  // 2) expectedHeadRefOid 유효성 검증 (R4-2: 호출자 options.expectedHeadRefOid 최우선 및 내부 불일치 즉시 거부)
  let optOid = null;
  if (safeOptions.expectedHeadRefOid !== undefined) {
    if (typeof safeOptions.expectedHeadRefOid !== "string" || !HEX_OID_RE.test(safeOptions.expectedHeadRefOid.trim())) {
      return buildInvalid(
        "INVALID_EXPECTED_HEAD_REF_OID",
        `options.expectedHeadRefOid가 유효한 7~40자 16진수 SHA 형식이 아닙니다: ${describeUntrustedValue(safeOptions.expectedHeadRefOid)}`,
        { reviewerModel: reviewerModel || null, appliesCitationGuard }
      );
    }
    optOid = safeOptions.expectedHeadRefOid.trim().toLowerCase();
  }
  let recOid = null;
  if (rec.expectedHeadRefOid !== undefined) {
    if (typeof rec.expectedHeadRefOid !== "string" || !HEX_OID_RE.test(rec.expectedHeadRefOid.trim())) {
      return buildInvalid(
        "INVALID_EXPECTED_HEAD_REF_OID",
        `expectedHeadRefOid가 유효한 7~40자 16진수 SHA 형식이 아닙니다: ${describeUntrustedValue(rec.expectedHeadRefOid)}`,
        { reviewerModel: reviewerModel || null, appliesCitationGuard }
      );
    }
    recOid = rec.expectedHeadRefOid.trim().toLowerCase();
  }
  if (optOid && recOid && optOid !== recOid) {
    return buildInvalid(
      "CALLER_TRUST_CONTEXT_CONFLICT",
      `호출자 기대 expectedHeadRefOid(${optOid})와 페이로드 expectedHeadRefOid(${recOid})가 충돌합니다.`,
      { reviewerModel: reviewerModel || null, appliesCitationGuard }
    );
  }
  // R5-M1: 실행 증거 유무(findings: [] 포함)와 무관하게 상위 신뢰 3필드(expectedRepo/isCrossRepository/trustedAuthor) 충돌·오염 시 즉시 Fail-Closed 거부
  const callerTrustConflicts = [];
  if (callerRepoConflict) callerTrustConflicts.push("caller_expected_repo_conflict");
  if (callerCrossConflict) callerTrustConflicts.push("caller_is_cross_repository_conflict");
  if (callerTrustedConflict) callerTrustConflicts.push("caller_trusted_author_conflict");
  if (callerTrustConflicts.length > 0) {
    return buildInvalid(
      "CALLER_TRUST_CONTEXT_CONFLICT",
      `호출자 상위 신뢰 컨텍스트와 페이로드 신뢰 조건이 충돌합니다(${callerTrustConflicts.join(", ")}).`,
      {
        reviewerModel: reviewerModel || null,
        appliesCitationGuard,
        executableReviewAccepted: false,
        failedChecks: callerTrustConflicts,
      }
    );
  }
  // R6 M2: 증거 없는 무결함(findings: []) 경로 진입 전에도 유효 allowedRepositories(빈 배열 [] 포함)를 강제 적용한다.
  const effectiveAllowlist = resolveEffectiveAuditAllowlist(policy, safeOptions.allowedRepositories);
  if (
    (expectedRepo !== null && !effectiveAllowlist.has(expectedRepo)) ||
    (Array.isArray(safeOptions.allowedRepositories) && safeOptions.allowedRepositories.length === 0)
  ) {
    return buildInvalid(
      "REPO_NOT_IN_ALLOWLIST",
      expectedRepo !== null
        ? `검증 대상 저장소(${expectedRepo})가 유효 허용 저장소 목록에 없습니다.`
        : "호출자가 허용 저장소를 빈 목록([])으로 제한하여 모든 저장소 검증을 Fail-Closed 차단합니다.",
      {
        reviewerModel: reviewerModel || null,
        appliesCitationGuard,
        executableReviewAccepted: false,
        failedChecks: ["repo_not_in_allowlist"],
      }
    );
  }
  const expectedOid = optOid ?? recOid ?? null;
  if (!expectedOid && (safeOptions.requireExpectedHeadRefOid === true || rec.findings.length === 0)) {
    return buildInvalid(
      "MISSING_EXPECTED_HEAD_REF_OID",
      "무결함 PASS 또는 정책 필수 검증에는 유효한 expectedHeadRefOid가 반드시 필요합니다.",
      { reviewerModel: reviewerModel || null, appliesCitationGuard, verdict: "UNVERIFIED" }
    );
  }

  // 2.5) 최상위 executableReviewEvidence가 첨부된 경우 리뷰어 가문·appliesCitationGuard와 무관하게 수락 전 Fail-Closed 검증
  let topLevelExecutableReview = null;
  if (rec.executableReviewEvidence !== undefined && rec.executableReviewEvidence !== null) {
    const topTrustConflicts = [];
    if (callerRepoConflict) topTrustConflicts.push("caller_expected_repo_conflict");
    if (callerCrossConflict) topTrustConflicts.push("caller_is_cross_repository_conflict");
    if (callerTrustedConflict) topTrustConflicts.push("caller_trusted_author_conflict");
    topLevelExecutableReview = acceptExecutableReviewResult(
      rec.executableReviewEvidence,
      {
        expectedHeadRefOid: expectedOid,
        expectedRepo,
        isCrossRepository: callerIsCrossRepository,
        trustedAuthor: callerTrustedAuthor,
        requireDefectReproduced: true,
        requireKernelSandbox,
        expectedCanonicalDigestSha256: safeOptions.expectedCanonicalDigestSha256,
        trustedEvidenceDigests: safeOptions.trustedEvidenceDigests,
        repoPath: safeOptions.repoPath,
      },
      { policy, allowedRepositories: safeOptions.allowedRepositories }
    );
    if (!topLevelExecutableReview.accepted || topTrustConflicts.length > 0) {
      const failedChecks = [...(topLevelExecutableReview.failedChecks || []), ...topTrustConflicts];
      return buildInvalid(
        topLevelExecutableReview.accepted ? "CALLER_TRUST_CONTEXT_CONFLICT" : topLevelExecutableReview.code || "INVALID_EXECUTABLE_REVIEW",
        topLevelExecutableReview.accepted
          ? `호출자 상위 신뢰 조건 충돌(${topTrustConflicts.join(", ")})로 최상위 Executable Review 증거를 거부합니다.`
          : `첨부된 최상위 Executable Review 증거 검증 실패: ${topLevelExecutableReview.reason}`,
        {
          reviewerModel: reviewerModel || null,
          appliesCitationGuard,
          verdict: "INVALID_EXECUTABLE_REVIEW",
          executableReviewAccepted: false,
          failedChecks,
        }
      );
    }
  }

  const rawFindings = rec.findings;
  const normalizedFindings = [];
  let blockerCount = 0;
  let majorCount = 0;
  let unverifiedNitCount = 0;
  let downgradedCount = 0;
  let unverifiedBlockingCount = 0;
  let invalidExecutableReviewCount = 0;
  let missingExecutableReviewCount = 0;
  let verifiedExecutableReviewCount = 0;

  for (let i = 0; i < rawFindings.length; i += 1) {
    const f = rawFindings[i];
    const origUpper = f.severity.trim().toUpperCase();
    const origSeverityRaw = ALLOWED_AUDIT_SEVERITIES.get(origUpper) || f.severity.trim();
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
    const fileLineMatch = FILE_LINE_REF_RE.exec(fileLineDiff);
    const hasFileLine = Boolean(fileLineMatch);
    const diffRemainder = fileLineDiff.replace(FILE_LINE_REF_RE, "").trim();
    const hasDiffBody =
      diffRemainder.length >= 3 && (fileLineDiff.includes("\n") || /[+-]/.test(fileLineDiff) || diffRemainder.length >= 6);
    if (!fileLineDiff || !hasFileLine || !hasDiffBody) {
      missingEvidence.push("fileLineDiff");
    }
    if (!violatedRule) {
      missingEvidence.push("violatedRule");
    }

    // finding의 file/line 결합 정보 추출(fileLineDiff 또는 명시적 fileLine 필드)
    let boundFile = null;
    let boundLineStart = null;
    let boundLineEnd = null;
    if (fileLineMatch) {
      boundFile = normalizeExecRepoPath(fileLineMatch[1]);
      boundLineStart = Number(fileLineMatch[2]);
      boundLineEnd = fileLineMatch[3] ? Number(fileLineMatch[3]) : boundLineStart;
    } else if (f.fileLine !== undefined && f.fileLine !== null) {
      const parsedExplicit = parseFileLineSpec(f.fileLine);
      if (parsedExplicit.ok) {
        boundFile = parsedExplicit.file;
        boundLineStart = parsedExplicit.lineStart;
        boundLineEnd = parsedExplicit.lineEnd;
      }
    }

    // Phase 2 P1: appliesCitationGuard와 독립된 모델 무관 Executable Review 검증(Astra/Opus/Carbon 전 경로 강제)
    let executableReviewVerified = null;
    let executableReviewDigestSha256 = null;
    let executableReviewRejection = null;
    let executableReviewFailed = false;
    const hasExecEvidence = f.executableReviewEvidence !== undefined && f.executableReviewEvidence !== null;
    if (hasExecEvidence) {
      // M1·R3-1: 하위 finding 필드가 상위 신뢰 조건을 덮어쓰지 못하도록 차단하고 신뢰 다이제스트 기대값을 전달한다.
      const execVal = acceptExecutableReviewResult(
        f.executableReviewEvidence,
        {
          expectedHeadRefOid: expectedOid,
          expectedRepo: expectedRepo !== null ? expectedRepo : f.repo,
          isCrossRepository: callerIsCrossRepository,
          trustedAuthor: callerTrustedAuthor,
          expectedFile: boundFile ?? undefined,
          expectedLineStart: boundLineStart ?? undefined,
          expectedLineEnd: boundLineEnd ?? undefined,
          requireDefectReproduced: true,
          requireKernelSandbox,
          expectedCanonicalDigestSha256: safeOptions.expectedCanonicalDigestSha256,
          trustedEvidenceDigests: safeOptions.trustedEvidenceDigests,
          repoPath: safeOptions.repoPath,
        },
        { policy, allowedRepositories: safeOptions.allowedRepositories }
      );
      /** @type {string[]} */
      const bindingFailures = [];
      if (callerRepoConflict) bindingFailures.push("caller_expected_repo_conflict");
      if (callerCrossConflict) bindingFailures.push("caller_is_cross_repository_conflict");
      if (callerTrustedConflict) bindingFailures.push("caller_trusted_author_conflict");
      if (!boundFile || !Number.isSafeInteger(boundLineStart) || boundLineStart < 1) {
        bindingFailures.push("finding_file_line_missing");
      }
      if (!HEX_OID_RE.test(findingOid)) {
        bindingFailures.push("finding_head_ref_oid_missing");
      } else if (
        execVal.headRefOid &&
        findingOid !== execVal.headRefOid &&
        !execVal.headRefOid.startsWith(findingOid) &&
        !findingOid.startsWith(execVal.headRefOid)
      ) {
        bindingFailures.push("finding_head_ref_oid_mismatch");
      }
      if (f.repo !== undefined && f.repo !== null) {
        const normFindingRepo = normalizeRepoKey(f.repo);
        if (!normFindingRepo) {
          bindingFailures.push("finding_repo_invalid");
        } else {
          if (expectedRepo !== null && normFindingRepo !== expectedRepo) {
            bindingFailures.push("finding_repo_conflicts_with_expected_repo");
          }
          if (execVal.repo && normFindingRepo !== execVal.repo) {
            bindingFailures.push("finding_repo_mismatch");
          }
        }
      }
      if (f.isCrossRepository !== undefined) {
        if (f.isCrossRepository !== false) {
          bindingFailures.push("finding_is_cross_repository_must_be_false");
        }
        if (callerIsCrossRepository !== undefined && f.isCrossRepository !== callerIsCrossRepository) {
          bindingFailures.push("finding_is_cross_repository_conflict");
        }
      }
      if (f.trustedAuthor !== undefined) {
        if (f.trustedAuthor !== true) {
          bindingFailures.push("finding_trusted_author_required");
        }
        if (callerTrustedAuthor !== undefined && f.trustedAuthor !== callerTrustedAuthor) {
          bindingFailures.push("finding_trusted_author_conflict");
        }
      }

      if (execVal.accepted && bindingFailures.length === 0) {
        executableReviewVerified = true;
        executableReviewDigestSha256 = execVal.evidenceDigestSha256;
        verifiedExecutableReviewCount += 1;
      } else {
        executableReviewVerified = false;
        executableReviewFailed = true;
        const combinedFailedChecks = [...(execVal.failedChecks || []), ...bindingFailures];
        executableReviewRejection = {
          code: execVal.accepted ? "EXECUTABLE_REVIEW_BINDING_MISMATCH" : execVal.code,
          failedChecks: combinedFailedChecks,
          reason: execVal.accepted
            ? `Executable Review 증거와 finding 메타데이터 결속 불일치(${bindingFailures.join(", ")}).`
            : execVal.reason,
        };
        invalidExecutableReviewCount += 1;
        missingEvidence.push("executableReviewEvidence_invalid");
      }
    } else if (requireExecutableReview && isBlockingSeverity) {
      executableReviewVerified = false;
      executableReviewFailed = true;
      missingExecutableReviewCount += 1;
      missingEvidence.push("executableReviewEvidence");
    }

    if (!verificationOutput && !counterexample && executableReviewVerified !== true) {
      missingEvidence.push("verificationOutputOrCounterexample");
    }

    const execExtra = hasExecEvidence || (requireExecutableReview && isBlockingSeverity)
      ? {
          executableReviewVerified,
          ...(executableReviewDigestSha256 ? { executableReviewDigestSha256 } : {}),
          ...(executableReviewRejection ? { executableReviewRejection } : {}),
        }
      : {};

    // 모델 무관 Executable Review 실패(위조/변조 또는 requireExecutableReview 누락)는 appliesCitationGuard와 분리하여 전 모델 강등
    const shouldDowngradeForCitation = appliesCitationGuard && isBlockingSeverity && missingEvidence.length > 0;
    const shouldDowngradeForExecutableReview = isBlockingSeverity && executableReviewFailed;
    if (shouldDowngradeForCitation || shouldDowngradeForExecutableReview) {
      downgradedCount += 1;
      unverifiedNitCount += 1;
      normalizedFindings.push({
        id: f.id || `finding-${i + 1}`,
        title: typeof f.title === "string" ? f.title : "",
        severity: downgradeTo,
        originalSeverity: origSeverityRaw,
        downgraded: true,
        blocking: false,
        citationVerified: false,
        missingEvidence,
        ...execExtra,
      });
    } else {
      if (origUpper === "BLOCKER") blockerCount += 1;
      else if (origUpper === "MAJOR") majorCount += 1;
      else if (origUpper === "UNVERIFIED_NIT") unverifiedNitCount += 1;

      const findingCitationOk = isBlockingSeverity
        ? missingEvidence.length === 0
        : executableReviewVerified !== false;
      if (isBlockingSeverity && !findingCitationOk) {
        unverifiedBlockingCount += 1;
      }

      normalizedFindings.push({
        id: f.id || `finding-${i + 1}`,
        title: typeof f.title === "string" ? f.title : "",
        severity: origSeverityRaw,
        originalSeverity: origSeverityRaw,
        downgraded: false,
        blocking: isBlockingSeverity,
        citationVerified: findingCitationOk,
        missingEvidence: isBlockingSeverity || executableReviewVerified === false ? missingEvidence : [],
        ...execExtra,
      });
    }
  }

  const executableReviewAccepted = invalidExecutableReviewCount === 0 && missingExecutableReviewCount === 0;
  const hasInvalidExecEvidence = invalidExecutableReviewCount > 0;
  const verdict = hasInvalidExecEvidence
    ? "INVALID_EXECUTABLE_REVIEW"
    : blockerCount === 0 && majorCount === 0
      ? "PASS"
      : "REQUEST_CHANGES";
  const citationVerified =
    Boolean(expectedOid) &&
    downgradedCount === 0 &&
    unverifiedBlockingCount === 0 &&
    unverifiedNitCount === 0 &&
    executableReviewAccepted;
  return redactDeep({
    ok: !hasInvalidExecEvidence,
    schema: AUDIT_FINDINGS_VERIFICATION_SCHEMA,
    reviewerModel: reviewerModel || null,
    expectedHeadRefOid: expectedOid,
    appliesCitationGuard,
    verdict,
    ...(hasInvalidExecEvidence
      ? {
          errorCode: "INVALID_EXECUTABLE_REVIEW",
          error: `첨부된 finding Executable Review 증거 검증 실패(${invalidExecutableReviewCount}건)로 Fail-Closed 거부합니다.`,
        }
      : {}),
    blockerCount,
    majorCount,
    unverifiedNitCount,
    downgradedCount,
    citationVerified,
    executableReviewAccepted,
    verifiedExecutableReviewCount,
    invalidExecutableReviewCount,
    missingExecutableReviewCount,
    ...(topLevelExecutableReview ? { topLevelExecutableReview } : {}),
    findings: normalizedFindings,
  });
}

/**
 * 분쟁 블로커의 API/버전 환각 진위를 단발 대조하는 `Carbon-Medium`(95.8%) 팩트 심판 게이트 명세를 생성한다.
 * - `mode: "preview"`는 실행 불가 템플릿 미리보기(`executable: false`)이며,
 * - 기본 실행 모드(`mode: "executable"`)는 허용 저장소 allowlist, 40자 전체 `headRefOid`,
 *   분쟁 ID(`disputeId`/`disputedFindingId`/`findingId`), 저장소 내부 상대 경로 `targetFiles`를 모두 검증한다.
 *
 * @param {{
 *   repo?: string,
 *   headRefOid?: string | null,
 *   disputeId?: string | null,
 *   disputedFindingId?: string | null,
 *   findingId?: string | null,
 *   targetFiles?: string[],
 *   lockfiles?: string[],
 *   mode?: "preview" | "executable",
 * }} [request]
 * @param {{ policy?: any, allowedRepositories?: string[] }} [options]
 */
export function buildFactJudgeDispatch(request = {}, options = {}) {
  const req = request && typeof request === "object" && !Array.isArray(request) ? request : {};
  const resolvedPolicy = resolveAuditPolicySafe(options);
  if (!resolvedPolicy.ok) {
    return redactDeep({
      ok: false,
      schema: FACT_JUDGE_DISPATCH_SCHEMA,
      mode: req.mode === "preview" ? "preview" : "executable",
      executable: false,
      blocked: true,
      code: resolvedPolicy.code,
      reasons: [resolvedPolicy.code.toLowerCase()],
      repo: null,
      headRefOid: null,
      disputeId: null,
      disputedFindingId: null,
      targetFiles: [],
      lockfiles: [],
    });
  }
  const policy = resolvedPolicy.policy;
  const allowOptCheck = validateOptionalAllowedRepositories(options.allowedRepositories);
  const mode = req.mode === "preview" ? "preview" : "executable";
  const buildBlockedJudge = (code, extraReasons = []) =>
    redactDeep({
      ok: false,
      schema: FACT_JUDGE_DISPATCH_SCHEMA,
      mode,
      executable: false,
      blocked: true,
      code,
      reasons: extraReasons.length > 0 ? extraReasons : [code.toLowerCase()],
      repo: null,
      headRefOid: null,
      disputeId: null,
      disputedFindingId: null,
      targetFiles: [],
      lockfiles: [],
    });
  if (!allowOptCheck.ok) {
    return buildBlockedJudge("INVALID_ALLOWED_REPOSITORIES");
  }
  const allowlist = resolveEffectiveAuditAllowlist(policy, options.allowedRepositories);

  const cfg = policy.antiHallucinationGuards?.carbonMediumFactJudge;
  if (!isPlainAuditObject(cfg)) {
    return buildBlockedJudge("MALFORMED_MODEL_POLICY");
  }
  // R3-4: fact-judge 실행 배정 경로도 enabled / antigravity provider / 단발·읽기 전용 불변식 / priorAttempts를 전수 검증한다.
  if (cfg.oneShot !== true || cfg.maxRetries !== 0 || cfg.readOnly !== true || cfg.consumesWatchPrRetry !== false) {
    return buildBlockedJudge("FACT_JUDGE_POLICY_INVARIANT_VIOLATION");
  }
  if (cfg.enabled !== true) {
    return buildBlockedJudge("FACT_JUDGE_DISABLED_BY_POLICY");
  }
  if (policy?.providers?.antigravity !== "enabled") {
    return buildBlockedJudge("ANTIGRAVITY_PROVIDER_DISABLED");
  }
  if (req.priorAdjudicationAttempts !== undefined) {
    if (!Number.isInteger(req.priorAdjudicationAttempts) || req.priorAdjudicationAttempts < 0) {
      return buildBlockedJudge("INVALID_PRIOR_ATTEMPTS");
    }
    if (req.priorAdjudicationAttempts !== 0) {
      return buildBlockedJudge("ONE_SHOT_LIMIT_EXCEEDED");
    }
  }
  const timeoutMs = Number.isInteger(cfg.timeoutMs) && cfg.timeoutMs > 0 ? cfg.timeoutMs : DEFAULT_DISPATCH_TIMEOUT_MS;
  const validatedCli = validateAndBuildFinalDispatchCli({
    expectedAgent: "antigravity",
    agent: cfg.agent,
    model: cfg.model,
    botModel: cfg.botModel,
    effort: cfg.effort,
    timeoutMs,
    policy,
  });
  if (!validatedCli.ok) {
    return buildBlockedJudge(validatedCli.code);
  }
  const { cliArgs, botSetCliArgs } = validatedCli;

  const normalizedRepo = normalizeRepoKey(req.repo || "");
  const rawOid = typeof req.headRefOid === "string" ? req.headRefOid.trim().toLowerCase() : null;
  const rawDisputeId =
    (typeof req.disputeId === "string" && req.disputeId.trim()) ||
    (typeof req.disputedFindingId === "string" && req.disputedFindingId.trim()) ||
    (typeof req.findingId === "string" && req.findingId.trim()) ||
    null;

  /** @type {string[]} */
  const reasons = [];
  if (!normalizedRepo || !allowlist.has(normalizedRepo)) {
    reasons.push("repo_not_in_allowlist");
  }

  /** @type {string[]} */
  const normalizedTargetFiles = [];
  if (req.targetFiles !== undefined) {
    if (!Array.isArray(req.targetFiles)) {
      reasons.push("invalid_target_files_array");
    } else {
      for (const f of req.targetFiles) {
        const clean = normalizeRepoRelativePath(f);
        if (!clean) {
          reasons.push("invalid_target_file_path");
          break;
        }
        if (!normalizedTargetFiles.includes(clean)) normalizedTargetFiles.push(clean);
      }
    }
  }

  /** @type {string[]} */
  const normalizedLockfiles = [];
  if (req.lockfiles !== undefined) {
    if (!Array.isArray(req.lockfiles)) {
      reasons.push("invalid_lockfiles_array");
    } else {
      for (const lf of req.lockfiles) {
        const clean = normalizeRepoRelativePath(lf);
        if (!clean) {
          reasons.push("invalid_lockfile_path");
          break;
        }
        if (!normalizedLockfiles.includes(clean)) normalizedLockfiles.push(clean);
      }
    }
  }

  if (mode === "preview") {
    if (req.headRefOid !== undefined && req.headRefOid !== null && (!rawOid || !HEX_OID_RE.test(rawOid))) {
      reasons.push("invalid_head_ref_oid");
    }
    if (reasons.length > 0) {
      return redactDeep({
        ok: false,
        schema: FACT_JUDGE_DISPATCH_SCHEMA,
        mode: "preview",
        executable: false,
        blocked: true,
        code: "INVALID_FACT_JUDGE_REQUEST",
        reasons,
        repo: normalizedRepo || null,
        headRefOid: null,
        disputeId: rawDisputeId,
        disputedFindingId: rawDisputeId,
        targetFiles: [],
        lockfiles: [],
      });
    }
    return redactDeep({
      ok: true,
      schema: FACT_JUDGE_DISPATCH_SCHEMA,
      mode: "preview",
      executable: false,
      blocked: false,
      repo: normalizedRepo,
      headRefOid: rawOid || null,
      disputeId: rawDisputeId,
      disputedFindingId: rawDisputeId,
      agent: cfg.agent,
      model: cfg.model,
      effort: cfg.effort,
      nonHallucinationPct: cfg.nonHallucinationPct,
      singleShotReadOnly: true,
      consumesWatchPrRetry: false,
      targetFiles: normalizedTargetFiles,
      lockfiles: normalizedLockfiles,
      cliArgs,
      botSetCliArgs,
    });
  }

  // mode === "executable": 실행 가능 팩트 심판 명세는 4대 경계 전수 필수
  if (!rawOid || !FULL_HEX_OID_RE.test(rawOid)) {
    reasons.push("invalid_or_missing_head_ref_oid");
  }
  if (!rawDisputeId) {
    reasons.push("missing_dispute_id");
  }
  if (normalizedTargetFiles.length === 0 && !reasons.includes("invalid_target_file_path") && !reasons.includes("invalid_target_files_array")) {
    reasons.push("missing_target_files");
  }

  if (reasons.length > 0) {
    return redactDeep({
      ok: false,
      schema: FACT_JUDGE_DISPATCH_SCHEMA,
      mode: "executable",
      executable: false,
      blocked: true,
      code: "INVALID_FACT_JUDGE_REQUEST",
      reasons,
      repo: normalizedRepo || null,
      headRefOid: rawOid && FULL_HEX_OID_RE.test(rawOid) ? rawOid : null,
      disputeId: rawDisputeId,
      disputedFindingId: rawDisputeId,
      targetFiles: [],
      lockfiles: [],
    });
  }

  return redactDeep({
    ok: true,
    schema: FACT_JUDGE_DISPATCH_SCHEMA,
    mode: "executable",
    executable: true,
    blocked: false,
    repo: normalizedRepo,
    headRefOid: rawOid,
    disputeId: rawDisputeId,
    disputedFindingId: rawDisputeId,
    agent: cfg.agent,
    model: cfg.model,
    effort: cfg.effort,
    nonHallucinationPct: cfg.nonHallucinationPct,
    singleShotReadOnly: true,
    consumesWatchPrRetry: false,
    targetFiles: normalizedTargetFiles,
    lockfiles: normalizedLockfiles,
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
 * @param {{ policy?: any, allowedRepositories?: string[] }} [options]
 */
export function evaluateExecutableReviewGate(request = {}, options = {}) {
  const resolvedPolicy = resolveAuditPolicySafe(options);
  if (!resolvedPolicy.ok) {
    return redactDeep({
      ok: false,
      schema: EXECUTABLE_REVIEW_GATE_SCHEMA,
      allowed: false,
      code: resolvedPolicy.code,
      reason: resolvedPolicy.reason,
      repo: null,
      isCrossRepository: request?.isCrossRepository ?? null,
      trustedAuthor: request?.trustedAuthor === true,
      offlineEnvEnforced: request?.offlineEnvEnforced !== false,
      risk: request?.risk || "standard",
      requiredEnv: { SQLX_OFFLINE: "true", stripSecrets: true },
      timeoutMs: DEFAULT_DISPATCH_TIMEOUT_MS,
      readOnlyWorktreeRequired: true,
      blockedReasons: ["malformed_model_policy"],
    });
  }
  const policy = resolvedPolicy.policy;
  const execCfg = policy.antiHallucinationGuards?.highRiskExecutableReview || {};
  const allowOptCheck = validateOptionalAllowedRepositories(options.allowedRepositories);
  if (!allowOptCheck.ok) {
    return redactDeep({
      ok: false,
      schema: EXECUTABLE_REVIEW_GATE_SCHEMA,
      allowed: false,
      code: "INVALID_ALLOWED_REPOSITORIES",
      reason: allowOptCheck.reason,
      repo: null,
      isCrossRepository: request?.isCrossRepository ?? null,
      trustedAuthor: request?.trustedAuthor === true,
      offlineEnvEnforced: request?.offlineEnvEnforced !== false,
      risk: request?.risk || "standard",
      requiredEnv: { SQLX_OFFLINE: "true", stripSecrets: true },
      timeoutMs: DEFAULT_DISPATCH_TIMEOUT_MS,
      readOnlyWorktreeRequired: true,
      blockedReasons: ["invalid_allowed_repositories"],
    });
  }
  const allowlist = resolveEffectiveAuditAllowlist(policy, options.allowedRepositories);
  const repo = normalizeRepoKey(request.repo || "");
  /** @type {string[]} */
  const reasons = [];

  if (execCfg.enabled !== true) reasons.push("executable_review_disabled_by_policy");
  if (!repo || !allowlist.has(repo)) reasons.push("repo_not_in_allowlist");
  if (request.isCrossRepository !== false) reasons.push("is_cross_repository_must_be_false");
  if (request.trustedAuthor !== true) reasons.push("trusted_author_required");
  if (request.risk !== "high") reasons.push("high_risk_only");
  if (request.offlineEnvEnforced === false) reasons.push("offline_sqlx_env_required");

  const allowed = reasons.length === 0;
  const timeoutMs =
    Number.isInteger(execCfg.timeoutMs) && execCfg.timeoutMs > 0 ? execCfg.timeoutMs : DEFAULT_DISPATCH_TIMEOUT_MS;
  return redactDeep({
    ok: true,
    schema: EXECUTABLE_REVIEW_GATE_SCHEMA,
    allowed,
    repo: repo || null,
    isCrossRepository: request.isCrossRepository ?? null,
    trustedAuthor: request.trustedAuthor === true,
    offlineEnvEnforced: request.offlineEnvEnforced !== false,
    risk: request.risk || "standard",
    requiredEnv: {
      SQLX_OFFLINE: "true",
      stripSecrets: true,
    },
    timeoutMs,
    readOnlyWorktreeRequired: execCfg.readOnlySandbox !== false,
    blockedReasons: reasons,
  });
}

/**
 * `audit-dispatch` 수락 게이트: `Executable Review` 불변 증거를 수락하기 전
 * ① 저장소 신뢰 게이트(`evaluateExecutableReviewGate`), ② 불변 봉인 해시, ③ 40자 `headRefOid`,
 * ④ `파일:라인`, ⑤ 격리 읽기 전용 명령 출력을 모두 Fail-Closed 검증한다.
 *
 * @param {unknown} evidence
 * @param {Parameters<typeof validateExecutableReviewResult>[1]} [expectation]
 * @param {Parameters<typeof validateExecutableReviewResult>[2]} [options]
 */
export function acceptExecutableReviewResult(evidence, expectation = {}, options = {}) {
  const result = validateExecutableReviewResult(evidence, expectation, options);
  if (!result.ok || !result.accepted) {
    return result;
  }
  const ev = /** @type {Record<string, any>} */ (evidence);
  const exp = isPlainAuditObject(expectation) ? expectation : {};
  const effectiveIsCrossRepo =
    exp.isCrossRepository !== undefined
      ? exp.isCrossRepository === false && ev.repoTrust?.isCrossRepository === false
        ? false
        : true
      : ev.repoTrust?.isCrossRepository;
  const effectiveTrustedAuthor =
    exp.trustedAuthor !== undefined
      ? exp.trustedAuthor === true && ev.repoTrust?.trustedAuthor === true
      : ev.repoTrust?.trustedAuthor;
  const effectiveRepo =
    exp.expectedRepo !== undefined && exp.expectedRepo !== null
      ? normalizeRepoKey(exp.expectedRepo) === normalizeRepoKey(ev.repo)
        ? ev.repo
        : ""
      : ev.repo;
  const gate = evaluateExecutableReviewGate(
    {
      repo: effectiveRepo,
      risk: ev.repoTrust?.risk,
      isCrossRepository: effectiveIsCrossRepo,
      trustedAuthor: effectiveTrustedAuthor,
      offlineEnvEnforced: ev.repoTrust?.offlineEnvEnforced,
    },
    options
  );
  if (!gate.allowed) {
    return redactDeep({
      ok: false,
      schema: EXECUTABLE_REVIEW_VALIDATION_SCHEMA,
      accepted: false,
      code: "EXECUTABLE_REVIEW_GATE_DENIED",
      reason: `Executable Review 저장소 신뢰 게이트 거부(${gate.blockedReasons.join(", ")}).`,
      failedChecks: gate.blockedReasons,
      evidenceDigestSha256: null,
      repo: gate.repo,
      headRefOid: result.headRefOid,
      fileLine: result.fileLine,
    });
  }
  return redactDeep({
    ...result,
    gate,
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

/** 비신뢰 내부 `request`/`payload` 객체에서 일괄 거부할 신뢰 호출자 전용 옵션 9종(R4-4·R5-m1) */
const FORBIDDEN_INNER_TRUSTED_OPTIONS = Object.freeze([
  "policyPath",
  "allowedRepositories",
  "repoPath",
  "enforceAllModels",
  "requireExpectedHeadRefOid",
  "requireExecutableReview",
  "requireKernelSandbox",
  "expectedCanonicalDigestSha256",
  "trustedEvidenceDigests",
]);

/**
 * `options`와 바깥 `payload`에서 키 존재 여부(`Object.hasOwn`) 기준으로 값을 추출한다(R5-M2).
 * `??` 연산자로 명시적 `null`이 삼켜져 기본 정책으로 복원되는 것을 원천 방지한다.
 * @param {Record<string, unknown>} optObj
 * @param {unknown} outerObj
 * @param {string} key
 * @param {boolean} [allowOuter]
 */
function pickCliOption(optObj, outerObj, key, allowOuter = true) {
  if (isPlainAuditObject(optObj) && Object.hasOwn(optObj, key) && optObj[key] !== undefined) {
    return optObj[key];
  }
  if (allowOuter && isPlainAuditObject(outerObj) && Object.hasOwn(outerObj, key) && outerObj[key] !== undefined) {
    return outerObj[key];
  }
  return undefined;
}

/**
 * CLI 래퍼 입력(`{ request, options, ... }`)에서 신뢰 호출자 옵션과 내부 요청을 일관 분리한다(R4-3·R4-4·Minor R3-4·R5-m1).
 * - 내부 `request` 안의 신뢰 호출자 전용 옵션 9종 지정을 모두 명시 거부한다.
 * - 혼합 래퍼(`{ request: J, priorAdjudicationAttempts: 1 }`)의 바깥 `priorAdjudicationAttempts`를 누락 없이 검사·전파한다.
 * @param {unknown} payload
 * @param {{ propagatePriorAttempts?: boolean }} [cfg]
 */
function extractWrappedCliRequest(payload, cfg = {}) {
  if (!isPlainAuditObject(payload)) {
    return { ok: true, request: payload, cliOptions: {} };
  }
  if (payload.options !== undefined && !isPlainAuditObject(payload.options)) {
    return { ok: false, code: "INVALID_CLI_OPTIONS", reason: "CLI options 필드는 객체여야 합니다." };
  }
  const hasWrappedReq = payload.request !== undefined;
  if (hasWrappedReq && !isPlainAuditObject(payload.request)) {
    return { ok: false, code: "INVALID_REQUEST", reason: "CLI request 필드는 객체여야 합니다." };
  }
  const optObj = isPlainAuditObject(payload.options) ? payload.options : {};
  const baseReq = hasWrappedReq ? { ...payload.request } : payload;

  if (hasWrappedReq) {
    for (const forbiddenInner of FORBIDDEN_INNER_TRUSTED_OPTIONS) {
      if (baseReq[forbiddenInner] !== undefined) {
        return {
          ok: false,
          code: "INVALID_CLI_OPTIONS",
          reason: `비신뢰 내부 request에서 신뢰 옵션(${forbiddenInner})을 지정할 수 없습니다.`,
        };
      }
    }
    // Minor R3-4: 혼합 래퍼의 바깥 priorAdjudicationAttempts가 버려지지 않도록 전파·충돌 차단
    if (cfg.propagatePriorAttempts && payload.priorAdjudicationAttempts !== undefined) {
      const outerPrior = payload.priorAdjudicationAttempts;
      const innerPrior = baseReq.priorAdjudicationAttempts;
      if (innerPrior === undefined) {
        baseReq.priorAdjudicationAttempts = outerPrior;
      } else if (innerPrior !== outerPrior) {
        if (outerPrior !== 0) {
          baseReq.priorAdjudicationAttempts = outerPrior;
        } else {
          baseReq.priorAdjudicationAttempts = innerPrior;
        }
      }
    }
  }

  const valuesEqual = (a, b) => {
    if (Array.isArray(a) && Array.isArray(b)) {
      return a.length === b.length && a.every((v, idx) => v === b[idx]);
    }
    return a === b;
  };
  /** @type {Record<string, unknown>} */
  const cliOptions = {};
  for (const key of ["policyPath", "allowedRepositories", "asOfMs", "worktreePath", "evidenceSnapshots"]) {
    const hasOpt = Object.hasOwn(optObj, key) && optObj[key] !== undefined;
    const hasOuter = Object.hasOwn(payload, key) && payload[key] !== undefined;
    if (hasOpt && hasOuter && !valuesEqual(optObj[key], payload[key])) {
      return {
        ok: false,
        code: "INVALID_CLI_OPTIONS",
        reason: `CLI 옵션(${key})이 options와 바깥 입력 간 충돌합니다.`,
      };
    }
    if (key !== "allowedRepositories" && ((hasOpt && optObj[key] === null) || (hasOuter && payload[key] === null))) {
      return {
        ok: false,
        code: "INVALID_CLI_OPTIONS",
        reason: `CLI 옵션(${key})에 null을 지정할 수 없습니다.`,
      };
    }
    if (hasOpt) cliOptions[key] = optObj[key];
    else if (hasOuter) cliOptions[key] = payload[key];
  }
  return { ok: true, request: baseReq, cliOptions };
}

/**
 * `verify-findings` CLI 페이로드에서 신뢰 호출자 옵션·상위 신뢰 조건과 비신뢰 내부 페이로드를 엄격 분리한다(M2·R3-1~3·R4-1~4).
 * - 신뢰 전용 옵션(`policyPath`, `allowedRepositories`, `expectedCanonicalDigestSha256`, `trustedEvidenceDigests`):
 *   감싼 입력의 비신뢰 내부 `payload` 지정은 원천 거부한다(R4-4).
 * - 신뢰 다이제스트(`expectedCanonicalDigestSha256`, `trustedEvidenceDigests`):
 *   평면 `findings` 제출 최상위 주입도 거부하며 분리된 `options` 또는 감싼 바깥 계층만 허용한다(R4-1).
 * - 상위 신뢰 4필드(`expectedHeadRefOid`, `expectedRepo`, `isCrossRepository`, `trustedAuthor`):
 *   바깥 래퍼와 `options`를 모두 최우선 반영하고 계층 충돌 시 즉시 거부한다(R4-2).
 * - `allowedRepositories`는 정책 SSOT와의 교집합(축소 제한)으로 API까지 전달한다(R4-3).
 * @param {unknown} payload
 */
function extractVerifyFindingsCliInput(payload) {
  if (!isPlainAuditObject(payload)) {
    return { ok: true, targetPayload: payload, verifyOptions: {} };
  }
  if (payload.payload !== undefined && !isPlainAuditObject(payload.payload)) {
    return {
      ok: false,
      code: "INVALID_VERIFY_OPTIONS",
      reason: "verify-findings CLI 입력의 payload 필드는 객체여야 합니다.",
    };
  }
  if (payload.options !== undefined && !isPlainAuditObject(payload.options)) {
    return {
      ok: false,
      code: "INVALID_VERIFY_OPTIONS",
      reason: "verify-findings CLI 입력의 options 필드는 객체여야 합니다.",
    };
  }
  const hasWrapped = isPlainAuditObject(payload.payload);
  const targetPayload = hasWrapped ? payload.payload : payload;
  const explicitOpts = isPlainAuditObject(payload.options) ? payload.options : {};
  /** @type {Record<string, unknown>} */
  const verifyOptions = {};

  const valuesEqual = (a, b) => {
    if (Array.isArray(a) && Array.isArray(b)) {
      return a.length === b.length && a.every((v, idx) => v === b[idx]);
    }
    return a === b;
  };

  // 1) 검증 엄격화 옵션: 비신뢰 내부 payload.payload 지정 원천 차단(R4-4) + options/바깥 충돌·null 덮어쓰기 Fail-Closed
  for (const key of [
    "repoPath",
    "enforceAllModels",
    "requireExpectedHeadRefOid",
    "requireExecutableReview",
    "requireKernelSandbox",
  ]) {
    if (hasWrapped && targetPayload[key] !== undefined) {
      return {
        ok: false,
        code: "INVALID_VERIFY_OPTIONS",
        reason: `비신뢰 내부 payload에서 신뢰 검증 옵션(${key})을 지정할 수 없습니다.`,
      };
    }
    const candidates = [];
    if (explicitOpts[key] !== undefined) candidates.push({ src: "options", val: explicitOpts[key] });
    if (payload[key] !== undefined) candidates.push({ src: "outer", val: payload[key] });
    if (candidates.length === 0) continue;
    for (const c of candidates) {
      if (c.val === null) {
        return {
          ok: false,
          code: "INVALID_VERIFY_OPTIONS",
          reason: `verify-findings CLI 옵션(${c.src}.${key})에 null을 지정할 수 없습니다.`,
        };
      }
    }
    for (let i = 1; i < candidates.length; i += 1) {
      if (!valuesEqual(candidates[0].val, candidates[i].val)) {
        return {
          ok: false,
          code: "INVALID_VERIFY_OPTIONS",
          reason: `verify-findings CLI 옵션(${key})이 계층 간 충돌합니다(${candidates[0].src} vs ${candidates[i].src}).`,
        };
      }
    }
    verifyOptions[key] = candidates[0].val;
  }

  // 2) R4-3·R4-4: 신뢰 정책·축소 목록 옵션(policyPath, allowedRepositories) — 비신뢰 내부 payload.payload 지정 원천 차단
  for (const callerKey of ["policyPath", "allowedRepositories"]) {
    if (hasWrapped && targetPayload[callerKey] !== undefined) {
      return {
        ok: false,
        code: "INVALID_VERIFY_OPTIONS",
        reason: `비신뢰 내부 payload에서 ${callerKey}를 지정할 수 없습니다.`,
      };
    }
    const hasOpt = explicitOpts[callerKey] !== undefined;
    const hasOuter = payload[callerKey] !== undefined;
    if ((hasOpt && explicitOpts[callerKey] === null) || (hasOuter && payload[callerKey] === null)) {
      return {
        ok: false,
        code: "INVALID_VERIFY_OPTIONS",
        reason: `verify-findings CLI 옵션(${callerKey})에 null을 지정할 수 없습니다.`,
      };
    }
    if (hasOpt && hasOuter && !valuesEqual(explicitOpts[callerKey], payload[callerKey])) {
      return {
        ok: false,
        code: "INVALID_VERIFY_OPTIONS",
        reason: `verify-findings CLI 옵션(${callerKey})이 options와 바깥 입력 간 충돌합니다.`,
      };
    }
    if (hasOpt) verifyOptions[callerKey] = explicitOpts[callerKey];
    else if (hasOuter) verifyOptions[callerKey] = payload[callerKey];
  }

  // 3) R3-1·R4-1: 신뢰 다이제스트 기대값 — 비신뢰 내부 payload 및 평면 findings 최상위 주입 모두 원천 차단
  for (const digestKey of ["expectedCanonicalDigestSha256", "trustedEvidenceDigests"]) {
    if (hasWrapped && targetPayload[digestKey] !== undefined) {
      return {
        ok: false,
        code: "UNTRUSTED_DIGEST_INJECTION",
        reason: `비신뢰 내부 payload에서 ${digestKey}를 지정할 수 없습니다.`,
      };
    }
    if (!hasWrapped && payload[digestKey] !== undefined) {
      return {
        ok: false,
        code: "UNTRUSTED_DIGEST_INJECTION",
        reason: `평면 비신뢰 findings 페이로드 최상위에서 ${digestKey}를 지정할 수 없습니다(분리된 options 또는 래퍼 계층 필수).`,
      };
    }
    const hasOpt = explicitOpts[digestKey] !== undefined;
    const hasOuter = hasWrapped && payload[digestKey] !== undefined;
    if (hasOpt && hasOuter && !valuesEqual(explicitOpts[digestKey], payload[digestKey])) {
      return {
        ok: false,
        code: "TRUSTED_DIGESTS_CONFLICT",
        reason: `verify-findings CLI 신뢰 다이제스트(${digestKey})가 options와 바깥 입력 간 충돌합니다.`,
      };
    }
    if (hasOpt) verifyOptions[digestKey] = explicitOpts[digestKey];
    else if (hasOuter) verifyOptions[digestKey] = payload[digestKey];
  }

  // 4) R3-2·R4-2: 상위 신뢰 4필드(expectedHeadRefOid / expectedRepo / isCrossRepository / trustedAuthor)
  for (const trustKey of ["expectedHeadRefOid", "expectedRepo", "isCrossRepository", "trustedAuthor"]) {
    const hasOpt = explicitOpts[trustKey] !== undefined;
    const hasOuter = hasWrapped && payload[trustKey] !== undefined;
    if (hasOpt && hasOuter) {
      const normVal = (v) => {
        if (trustKey === "expectedRepo") return normalizeRepoKey(v);
        if (trustKey === "expectedHeadRefOid") return typeof v === "string" ? v.trim().toLowerCase() : v;
        return v;
      };
      if (normVal(explicitOpts[trustKey]) !== normVal(payload[trustKey])) {
        return {
          ok: false,
          code: "CALLER_TRUST_CONTEXT_CONFLICT",
          reason: `verify-findings CLI 상위 신뢰 조건(${trustKey})이 options와 바깥 래퍼 간 충돌합니다.`,
        };
      }
    }
    if (hasOpt) verifyOptions[trustKey] = explicitOpts[trustKey];
    else if (hasOuter) verifyOptions[trustKey] = payload[trustKey];
  }

  return { ok: true, targetPayload, verifyOptions };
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
        "  prepare                   리뷰·패널 워커 안전 디스패치 사전 검사 및 CLI 조립 (Fail-Closed)",
        "  verify-findings           Astra/Opus 출력 근거 검증기 (Citation-or-Downgrade + Executable Review 증거 검증)",
        "  fact-judge                Carbon-Medium(95.8%) 분쟁 블로커 팩트 심판 명세 생성",
        "  fact-adjudicate           Carbon-Medium 단발 팩트 심판 패킷 생성(인용 소스·락파일 격리 추출)",
        "  verify-fact-adjudication  팩트 심판 결과 검증 및 watch-pr 수정 시도 소모 전 결정 산출",
        "  executable-gate           고위험 Executable Review 실행 적격성 판정 (isCrossRepository === false)",
        "  verify-executable-review  Executable Review 불변 증거 수락 검증(headRefOid·파일:라인·출력·저장소 신뢰)",
        "",
      ].join("\n")
    );
    return 0;
  }

  const sub = argv[0];
  try {
    const { payload, compact } = loadJsonPayloadArg(argv.slice(1));
    let result;
    // R4-3·R4-4: 모든 CLI 서브커맨드는 신뢰 옵션 계층만 추출하고 allowedRepositories는 정책 SSOT와의 교집합(축소)으로만 전달한다.
    if (sub === "prepare") {
      const ext = extractWrappedCliRequest(payload);
      result = ext.ok
        ? prepareAuditDispatch(ext.request, {
            policyPath: ext.cliOptions.policyPath,
            allowedRepositories: ext.cliOptions.allowedRepositories,
            asOfMs: ext.cliOptions.asOfMs,
          })
        : buildBlockedDispatch(ext.code, ext.reason);
    } else if (sub === "verify-findings") {
      const extracted = extractVerifyFindingsCliInput(payload);
      if (!extracted.ok) {
        result = redactDeep({
          ok: false,
          schema: AUDIT_FINDINGS_VERIFICATION_SCHEMA,
          reviewerModel: null,
          expectedHeadRefOid: null,
          appliesCitationGuard: true,
          verdict: "INVALID_INPUT",
          errorCode: extracted.code,
          error: extracted.reason,
          blockerCount: 0,
          majorCount: 0,
          unverifiedNitCount: 0,
          downgradedCount: 0,
          citationVerified: false,
          executableReviewAccepted: false,
          findings: [],
        });
      } else {
        result = verifyAuditFindings(extracted.targetPayload, extracted.verifyOptions);
      }
    } else if (sub === "fact-judge") {
      const ext = extractWrappedCliRequest(payload, { propagatePriorAttempts: true });
      result = ext.ok
        ? buildFactJudgeDispatch(ext.request, {
            policyPath: ext.cliOptions.policyPath,
            allowedRepositories: ext.cliOptions.allowedRepositories,
          })
        : redactDeep({
            ok: false,
            schema: FACT_JUDGE_DISPATCH_SCHEMA,
            mode: "executable",
            executable: false,
            blocked: true,
            code: ext.code,
            reasons: [ext.code.toLowerCase()],
            reason: ext.reason,
            repo: null,
            headRefOid: null,
            disputeId: null,
            disputedFindingId: null,
            targetFiles: [],
            lockfiles: [],
          });
    } else if (sub === "fact-adjudicate") {
      const ext = extractWrappedCliRequest(payload, { propagatePriorAttempts: true });
      result = ext.ok
        ? prepareFactAdjudication(ext.request, {
            worktreePath: ext.cliOptions.worktreePath,
            evidenceSnapshots: ext.cliOptions.evidenceSnapshots,
            policyPath: ext.cliOptions.policyPath,
            allowedRepositories: ext.cliOptions.allowedRepositories,
          })
        : redactDeep({
            ok: false,
            schema: FACT_ADJUDICATION_PACKET_SCHEMA,
            eligible: false,
            blocked: true,
            code: ext.code,
            reason: ext.reason,
            evidence: null,
            prompt: null,
          });
    } else if (sub === "verify-fact-adjudication") {
      if (isPlainAuditObject(payload) && payload.options !== undefined && !isPlainAuditObject(payload.options)) {
        result = redactDeep({
          ok: false,
          verification: { ok: false, verified: false, code: "INVALID_CLI_OPTIONS", reason: "options는 객체여야 합니다." },
          decision: { ok: false, blocking: true, code: "INVALID_CLI_OPTIONS", watchPrAction: "BLOCKED_FAIL_CLOSED" },
        });
      } else {
        const optObj = isPlainAuditObject(payload?.options) ? payload.options : {};
        const valsEq = (a, b) =>
          Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((v, i) => v === b[i]) : a === b;
        let optErr = null;
        for (const k of [
          "repoPath",
          "worktreePath",
          "policyPath",
          "allowedRepositories",
          "expectedPacketBindingSha256",
          "trustedPacketBindings",
          "expectedRepo",
          "expectedHeadRefOid",
          "expectedDisputeId",
          "expectedFindingFileLine",
        ]) {
          if (optObj[k] !== undefined && payload?.[k] !== undefined && !valsEq(optObj[k], payload[k])) {
            optErr = `verify-fact-adjudication CLI 옵션(${k})이 options와 바깥 입력 간 충돌합니다.`;
            break;
          }
          if (k !== "allowedRepositories" && (optObj[k] === null || payload?.[k] === null)) {
            optErr = `verify-fact-adjudication CLI 옵션(${k})에 null을 지정할 수 없습니다.`;
            break;
          }
        }
        if (optErr) {
          result = redactDeep({
            ok: false,
            verification: {
              ok: false,
              verified: false,
              code: "INVALID_CLI_OPTIONS",
              reason: optErr,
            },
            decision: { ok: false, blocking: true, code: "INVALID_CLI_OPTIONS", watchPrAction: "BLOCKED_FAIL_CLOSED" },
          });
        } else {
          const pickedRepoPath = pickCliOption(optObj, payload, "repoPath");
          const pickedWorktreePath = pickCliOption(optObj, payload, "worktreePath");
          const verifyOpts = {
            repoPath: pickedRepoPath !== undefined ? pickedRepoPath : pickedWorktreePath,
            policyPath: pickCliOption(optObj, payload, "policyPath"),
            allowedRepositories: pickCliOption(optObj, payload, "allowedRepositories"),
            expectedPacketBindingSha256: pickCliOption(optObj, payload, "expectedPacketBindingSha256"),
            trustedPacketBindings: pickCliOption(optObj, payload, "trustedPacketBindings"),
            expectedRepo: pickCliOption(optObj, payload, "expectedRepo"),
            expectedHeadRefOid: pickCliOption(optObj, payload, "expectedHeadRefOid"),
            expectedDisputeId: pickCliOption(optObj, payload, "expectedDisputeId"),
            expectedFindingFileLine: pickCliOption(optObj, payload, "expectedFindingFileLine"),
          };
          const verification = verifyFactAdjudicationResult(payload.prepared, payload.judgeOutput, verifyOpts);
          const decision = applyFactAdjudicationDecision(payload.prepared, verification, payload.watchPrState, verifyOpts);
          result = { ok: verification.ok && decision.ok, verification, decision };
        }
      }
    } else if (sub === "executable-gate") {
      const ext = extractWrappedCliRequest(payload);
      result = ext.ok
        ? evaluateExecutableReviewGate(ext.request, {
            policyPath: ext.cliOptions.policyPath,
            allowedRepositories: ext.cliOptions.allowedRepositories,
          })
        : redactDeep({
            ok: false,
            schema: EXECUTABLE_REVIEW_GATE_SCHEMA,
            allowed: false,
            code: ext.code,
            reason: ext.reason,
            repo: null,
            blockedReasons: [ext.code.toLowerCase()],
          });
    } else if (sub === "verify-executable-review") {
      const hasWrappedEv = isPlainAuditObject(payload) && payload.evidence !== undefined;
      if (isPlainAuditObject(payload) && payload.options !== undefined && !isPlainAuditObject(payload.options)) {
        result = redactDeep({
          ok: false,
          schema: EXECUTABLE_REVIEW_VALIDATION_SCHEMA,
          accepted: false,
          code: "INVALID_CLI_OPTIONS",
          reason: "verify-executable-review CLI 입력의 options 필드는 객체여야 합니다.",
          failedChecks: ["invalid_cli_options"],
          evidenceDigestSha256: null,
          repo: null,
          headRefOid: null,
          fileLine: null,
        });
      }
      const optObj = isPlainAuditObject(payload?.options) ? payload.options : {};
      if (
        !result &&
        !hasWrappedEv &&
        isPlainAuditObject(payload) &&
        (payload.expectedCanonicalDigestSha256 !== undefined || payload.trustedEvidenceDigests !== undefined)
      ) {
        result = redactDeep({
          ok: false,
          schema: EXECUTABLE_REVIEW_VALIDATION_SCHEMA,
          accepted: false,
          code: "UNTRUSTED_DIGEST_INJECTION",
          reason: "평면 비신뢰 증거 입력에서는 expectedCanonicalDigestSha256/trustedEvidenceDigests를 지정할 수 없습니다.",
          failedChecks: ["untrusted_digest_injection"],
          evidenceDigestSha256: null,
          repo: null,
          headRefOid: null,
          fileLine: null,
        });
      }
      if (!result && isPlainAuditObject(payload)) {
        const valsEq = (a, b) =>
          Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((v, i) => v === b[i]) : a === b;
        for (const k of ["expectedCanonicalDigestSha256", "trustedEvidenceDigests"]) {
          if (hasWrappedEv && optObj[k] !== undefined && payload[k] !== undefined && !valsEq(optObj[k], payload[k])) {
            result = redactDeep({
              ok: false,
              schema: EXECUTABLE_REVIEW_VALIDATION_SCHEMA,
              accepted: false,
              code: "TRUSTED_DIGESTS_CONFLICT",
              reason: `verify-executable-review CLI 신뢰 다이제스트(${k})가 options와 바깥 입력 간 충돌합니다.`,
              failedChecks: ["trusted_digests_conflict"],
              evidenceDigestSha256: null,
              repo: null,
              headRefOid: null,
              fileLine: null,
            });
            break;
          }
        }
        if (!result) {
          for (const k of ["policyPath", "allowedRepositories", "requireKernelSandbox"]) {
            if (optObj[k] !== undefined && payload[k] !== undefined && !valsEq(optObj[k], payload[k])) {
              result = redactDeep({
                ok: false,
                schema: EXECUTABLE_REVIEW_VALIDATION_SCHEMA,
                accepted: false,
                code: "INVALID_CLI_OPTIONS",
                reason: `verify-executable-review CLI 옵션(${k})이 options와 바깥 입력 간 충돌합니다.`,
                failedChecks: ["invalid_cli_options"],
                evidenceDigestSha256: null,
                repo: null,
                headRefOid: null,
                fileLine: null,
              });
              break;
            }
          }
        }
      }
      if (!result) {
        const nullRejectedKey = ["policyPath", "requireKernelSandbox", "expectedCanonicalDigestSha256", "trustedEvidenceDigests"].find(
          (k) => optObj[k] === null || (hasWrappedEv && payload[k] === null)
        );
        if (nullRejectedKey) {
          result = redactDeep({
            ok: false,
            schema: EXECUTABLE_REVIEW_VALIDATION_SCHEMA,
            accepted: false,
            code: "INVALID_CLI_OPTIONS",
            reason: `verify-executable-review CLI 옵션(${nullRejectedKey})에 null을 지정할 수 없습니다.`,
            failedChecks: ["invalid_cli_options"],
            evidenceDigestSha256: null,
            repo: null,
            headRefOid: null,
            fileLine: null,
          });
        } else {
          // R5-M2: Object.hasOwn 기반 pickCliOption을 사용해 options.allowedRepositories: null 등이 ??로 삼켜지지 않게 전달
          result = acceptExecutableReviewResult(
            Object.hasOwn(payload, "evidence") ? payload.evidence : payload,
            Object.hasOwn(payload, "expectation") ? payload.expectation : payload,
            {
              policyPath: pickCliOption(optObj, payload, "policyPath"),
              allowedRepositories: pickCliOption(optObj, payload, "allowedRepositories"),
              requireKernelSandbox: pickCliOption(optObj, payload, "requireKernelSandbox"),
              expectedCanonicalDigestSha256: pickCliOption(optObj, payload, "expectedCanonicalDigestSha256", hasWrappedEv),
              trustedEvidenceDigests: pickCliOption(optObj, payload, "trustedEvidenceDigests", hasWrappedEv),
            }
          );
        }
      }
    } else {
      writeErr(`알 수 없는 서브커맨드입니다: ${sub}\n`);
      return 2;
    }
    writeOut(compact ? `${JSON.stringify(result)}\n` : `${JSON.stringify(result, null, 2)}\n`);
    if (!result.ok) return 1;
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
