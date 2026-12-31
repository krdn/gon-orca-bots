#!/usr/bin/env node
/**
 * OAuth 전용 AI 모델·요금제·할당량 수집 및 0-토큰 실시간 보정 추천 모듈 (`model-advisor.mjs`).
 *
 * 설계 불변식 (Orchestrator-Item #593 · 1단계 PR-A):
 * 1. OAuth 구독형 모델만 대상으로 하며 API 종량제 공급자·모델과 독립 `gemini` CLI는 제외한다.
 * 2. 무비밀·무PII 원칙: 원본 자격증명 파일(`.credentials.json`, `auth.json` 등)을 절대 열람하지 않고
 *    이메일·조직 ID·토큰 패턴이 저장·출력되지 않도록 방어적 레닥션을 통과시킨다.
 * 3. 의존성 경계: Node.js `>=20.0.0` 내장 모듈과 `./rsi-guard.mjs`(`readRegularFileNoFollow`, `sha256Hex`)만
 *    import한다. `scripts/install.mjs`는 import하지 않는다.
 * 4. 경로 감옥·원자적 쓰기: 모든 상태 파일(`profile.json`, `cooldowns.json`, `profile-summary.md`)은
 *    `<home>/.local/state/gon-orca-bots/model-advisor/` 하위로 제한하며 심볼릭 링크·경로 탈출(`..`)·비정규 파일을
 *    거부하고 디렉터리 `0700`·파일 `0600` 및 같은 폴더 atomic rename을 강제한다.
 * 5. PR #26(Option A) 호환 가드: 기본 3P 상한 `claude-sonnet-5-5-high`, `min3pWeeklyFraction: 0.10`,
 *    결제/인증 오류 시 3P 우회 차단(`blockOnSubscriptionError: true`), 동일 가문 폴백 서브모델 반전을 준수한다.
 */

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { readRegularFileNoFollow, sha256Hex } from "./rsi-guard.mjs";

/** 단일 정책 진실 원천(SSOT) 스키마 식별자 */
export const MODEL_POLICY_SCHEMA = "model-policy-ssot/1";

/** 기본 `model-policy.json` 파일 경로 */
export const DEFAULT_MODEL_POLICY_PATH = fileURLToPath(new URL("./model-policy.json", import.meta.url));

/** 프로파일 저장 스키마 식별자 */
export const PROFILE_SCHEMA = "model-advisor-profile/1";

/** 쿨다운 저장 스키마 식별자 */
export const COOLDOWNS_SCHEMA = "model-advisor-cooldowns/1";

/** 추천 출력 스키마 식별자 */
export const RECOMMENDATION_SCHEMA = "model-advisor-recommendation/1";

/** 상태 요약 스키마 식별자 */
const STATUS_SCHEMA = "model-advisor-status/1";

/** Artificial Analysis 공식 평가 출처 고정 URL 목록 (SSRF 방지용 단일 허용 호스트) */
export const ARTIFICIAL_ANALYSIS_URLS = Object.freeze({
  homepage: "https://artificialanalysis.ai",
  apiModels: "https://artificialanalysis.ai/api/v2/language/models",
  leaderboardModels: "https://artificialanalysis.ai/leaderboards/models",
  modelBase: "https://artificialanalysis.ai/models",
});

const AA_ALLOWED_HOST = "artificialanalysis.ai";
const AA_DEFAULT_TIMEOUT_MS = 10_000;
const AA_DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const AA_MAX_API_PAGES = 10;
const AA_API_PAGE_SIZE = 100;
const AA_MAX_REDIRECTS = 3;
const KNOWN_AA_EFFORTS = new Set(["max", "xhigh", "high", "medium", "low", "persistent"]);
const DEFAULT_AA_EFFORT_PRIORITY = Object.freeze([
  "high",
  "xhigh",
  "max",
  "medium",
  "persistent",
  null,
  "low",
]);

/** 허용 쿨다운 사유 목록 */
export const DEFAULT_COOLDOWN_REASONS = Object.freeze([
  "usage_limit",
  "billing_error",
  "auth_error",
  "manual",
]);

const VALID_PROVIDERS = new Set(["antigravity", "claude", "codex", "opencode"]);
const VALID_POLICY_MODES = new Set(["enabled", "active", "emergency_only", "disabled"]);
const VALID_TASKS = new Set(["pr_review", "decision_panel", "design_consult"]);
const VALID_RISKS = new Set(["standard", "high"]);
const VALID_COOLDOWN_REASON_SET = new Set(DEFAULT_COOLDOWN_REASONS);

/** 상태 디렉터리 감옥 세그먼트 */
const STATE_JAIL_SEGMENTS = Object.freeze([".local", "state", "gon-orca-bots", "model-advisor"]);

/** 상태 감옥 내 쓰기 허용 파일 화이트리스트 */
const ALLOWED_STATE_FILES = new Set(["profile.json", "cooldowns.json", "profile-summary.md"]);

/** 최대 읽기 크기 제한 (상태 파일 2 MiB, Orca 사용량 기록 4 MiB, Codex 세션 JSONL 8 MiB) */
const MAX_STATE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_ORCA_USAGE_READINGS_BYTES = 4 * 1024 * 1024;
const MAX_CODEX_SESSION_BYTES = 8 * 1024 * 1024;
const MAX_CODEX_SESSION_SCAN_FILES = 15;

/** Orca 실시간 사용량 기록 파일(`~/.config/orca/orca-usage-readings.json`) Codex 시리즈 키 */
const ORCA_USAGE_CODEX_SESSION_KEY = "local|codex|default|session";
const ORCA_USAGE_CODEX_WEEKLY_KEY = "local|codex|default|weekly";

/** Antigravity 3P Claude 모델 기준선 (Claude Sonnet 5.5 영구 퇴출, Opus 단독) */
const DEFAULT_3P_OPUS_MODEL = "claude-opus-5-5-high";

/** 타임존 오프셋(`Z` 또는 `±HH:MM`) 필수 ISO-8601 검증 정규식 */
const STRICT_ISO_TZ_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):(\d{2}))$/;

/** 외부 CLI 화이트리스트 (고정 인자만 실행, 계정 전환 및 독립 gemini CLI 제외) */
const ALLOWED_CLI_PROBES = Object.freeze({
  "agy:models": Object.freeze({ cmd: "agy", args: Object.freeze(["models"]), timeoutMs: 15000 }),
  "agy:usage": Object.freeze({
    cmd: "agy",
    args: Object.freeze(["usage", "--json"]),
    timeoutMs: 15000,
  }),
  "orca:account:list": Object.freeze({
    cmd: "orca",
    args: Object.freeze(["account", "list"]),
    timeoutMs: 10000,
  }),
  "claude:auth:status": Object.freeze({
    cmd: "claude",
    args: Object.freeze(["auth", "status"]),
    timeoutMs: 10000,
  }),
  "codex:login:status": Object.freeze({
    cmd: "codex",
    args: Object.freeze(["login", "status"]),
    timeoutMs: 10000,
  }),
  "opencode:auth:list": Object.freeze({
    cmd: "opencode",
    args: Object.freeze(["auth", "list"]),
    timeoutMs: 15000,
  }),
  "opencode:models": Object.freeze({
    cmd: "opencode",
    args: Object.freeze(["models"]),
    timeoutMs: 20000,
  }),
});

/** 민감 키 이름 차단 목록 (대소문자 무시 부분 일치용 소문자 Set) */
const FORBIDDEN_SECRET_KEYS = new Set([
  "email",
  "orgid",
  "orgname",
  "storedloginorganizationuuid",
  "accesstoken",
  "refreshtoken",
  "idtoken",
  "apikey",
  "secret",
  "password",
  "passwd",
  "token",
  "credentials",
  "authtoken",
  "sessiontoken",
  "privatekey",
  "uuid",
]);

/** 보안 위반 에러 코드 (데이터 손상 폴백 시에도 절대 삼키지 않고 전파) */
const SECURITY_ERROR_CODES = new Set([
  "INVALID_HOME_PATH",
  "INVALID_STATE_DIR",
  "PATH_TRAVERSAL_FORBIDDEN",
  "OUTSIDE_STATE_JAIL",
  "SYMLINK_FORBIDDEN",
  "NON_REGULAR_FILE",
  "NOT_A_DIRECTORY",
  "HOME_UNAVAILABLE",
  "INVALID_STATE_FILENAME",
  "COMMAND_NOT_ALLOWED",
  "SSRF_URL_FORBIDDEN",
]);

/**
 * 객체를 재귀적으로 동결한다.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepFreeze(value) {
  if (!value || typeof value !== "object") return value;
  if (!Object.isFrozen(value)) {
    Object.freeze(value);
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    const child = /** @type {Record<string, unknown>} */ (value)[key];
    if (child && typeof child === "object" && !Object.isFrozen(child)) {
      deepFreeze(child);
    }
  }
  return value;
}

/** 작업별 Artificial Analysis 평가 지표 기본 가중치 */
export const DEFAULT_AA_TASK_WEIGHTS = deepFreeze({
  pr_review: {
    intelligenceIndex: 0.35,
    frontierCode2: 0.30,
    terminalBench41: 0.25,
    nonHallucination: 0.10,
  },
  decision_panel: {
    intelligenceIndex: 0.50,
    frontierCode2: 0.20,
    terminalBench41: 0.15,
    nonHallucination: 0.15,
  },
  design_consult: {
    intelligenceIndex: 0.50,
    nonHallucination: 0.25,
    frontierCode2: 0.25,
  },
});

/**
 * `model-policy.json` 및 인메모리 부분 정책 객체의 중첩 스키마·타입을 공통 검증한다(Fail-Closed · m1).
 * 파일 로드(`requireSchema: true`)와 직접 정책 객체 주입이 동일한 구조 검증기를 공유한다.
 *
 * @param {unknown} rawPolicy
 * @param {{ requireSchema?: boolean }} [options]
 * @returns {{ ok: true } | { ok: false, reason: string }}
 */
export function validateModelPolicyStructure(rawPolicy, options = {}) {
  const isPlain = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
  const isNonEmptyStr = (v) => typeof v === "string" && v.trim().length > 0;
  const isNonEmptyStrArr = (v) => Array.isArray(v) && v.every(isNonEmptyStr);
  const isUnitFrac = (v) => typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= 1;
  const isPosInt = (v) => Number.isInteger(v) && v > 0;
  const isNonNegInt = (v) => Number.isInteger(v) && v >= 0;

  if (!isPlain(rawPolicy)) {
    return { ok: false, reason: "model policy는 평문 객체여야 합니다." };
  }
  if (options.requireSchema) {
    if (rawPolicy.schema !== MODEL_POLICY_SCHEMA) {
      return { ok: false, reason: `model-policy.json 스키마(${MODEL_POLICY_SCHEMA})가 유효하지 않습니다.` };
    }
    // Minor m1: 전체 정책 파일 로드 시 필수 최상위·중첩 섹션 누락을 즉시 구조화 거부한다.
    if (rawPolicy.allowedRepositories === undefined) {
      return { ok: false, reason: "policy.allowedRepositories는 필수입니다." };
    }
    if (!isPlain(rawPolicy.providers) || !isNonEmptyStr(rawPolicy.providers.antigravity)) {
      return { ok: false, reason: "policy.providers.antigravity는 필수입니다." };
    }
    if (!isPlain(rawPolicy.guardrails)) {
      return { ok: false, reason: "policy.guardrails는 필수 객체입니다." };
    }
    if (!isPlain(rawPolicy.reviewLadder)) {
      return { ok: false, reason: "policy.reviewLadder는 필수 객체입니다." };
    }
    for (const tierKey of ["tier1Codex", "tier2ThreePOpus", "tier3GeminiFallback"]) {
      if (!isPlain(rawPolicy.reviewLadder[tierKey])) {
        return { ok: false, reason: `policy.reviewLadder.${tierKey}는 필수 객체입니다.` };
      }
    }
    const reqT1 = rawPolicy.reviewLadder.tier1Codex;
    if (
      !isNonEmptyStr(reqT1.agent) ||
      !isNonEmptyStr(reqT1.model) ||
      !isNonEmptyStr(reqT1.defaultEffort) ||
      !isNonEmptyStrArr(reqT1.allowedPlanTypes) ||
      !isUnitFrac(reqT1.minWeeklyExclusive) ||
      !isUnitFrac(reqT1.min5hExclusive)
    ) {
      return { ok: false, reason: "policy.reviewLadder.tier1Codex의 필수 필드가 누락되었거나 유효하지 않습니다." };
    }
    const reqT2 = rawPolicy.reviewLadder.tier2ThreePOpus;
    if (
      !isNonEmptyStr(reqT2.agent) ||
      !isNonEmptyStr(reqT2.model) ||
      !isNonEmptyStr(reqT2.effort) ||
      !isUnitFrac(reqT2.min3pWeeklyInclusive) ||
      !isUnitFrac(reqT2.min3p5hInclusive) ||
      !isUnitFrac(reqT2.hardCircuitBreakerBelowWeekly)
    ) {
      return { ok: false, reason: "policy.reviewLadder.tier2ThreePOpus의 필수 필드가 누락되었거나 유효하지 않습니다." };
    }
    const reqT3 = rawPolicy.reviewLadder.tier3GeminiFallback;
    if (
      !isNonEmptyStr(reqT3.agent) ||
      !isNonEmptyStr(reqT3.defaultModel) ||
      !isNonEmptyStr(reqT3.defaultEffort) ||
      !isNonEmptyStr(reqT3.invertedModelGreen) ||
      !isNonEmptyStr(reqT3.invertedEffortGreen) ||
      !isNonEmptyStr(reqT3.invertedModelDegraded) ||
      !isNonEmptyStr(reqT3.invertedEffortDegraded) ||
      !isUnitFrac(reqT3.invertedDegradeBelow5h)
    ) {
      return { ok: false, reason: "policy.reviewLadder.tier3GeminiFallback의 필수 필드가 누락되었거나 유효하지 않습니다." };
    }
    if (!isPlain(rawPolicy.antiHallucinationGuards)) {
      return { ok: false, reason: "policy.antiHallucinationGuards는 필수 객체입니다." };
    }
    for (const guardKey of ["citationOrDowngrade", "carbonMediumFactJudge", "highRiskExecutableReview"]) {
      if (!isPlain(rawPolicy.antiHallucinationGuards[guardKey])) {
        return { ok: false, reason: `policy.antiHallucinationGuards.${guardKey}는 필수 객체입니다.` };
      }
    }
    if (
      !isPlain(rawPolicy.antigravityUltra) ||
      !isPlain(rawPolicy.antigravityUltra.thresholds) ||
      !isPlain(rawPolicy.antigravityUltra.roles)
    ) {
      return { ok: false, reason: "policy.antigravityUltra(thresholds/roles)는 필수 객체입니다." };
    }
  }
  if (rawPolicy.allowedRepositories !== undefined && !isNonEmptyStrArr(rawPolicy.allowedRepositories)) {
    return { ok: false, reason: "policy.allowedRepositories는 비어 있지 않은 문자열 배열이어야 합니다." };
  }
  if (rawPolicy.providers !== undefined) {
    if (!isPlain(rawPolicy.providers)) {
      return { ok: false, reason: "policy.providers는 객체여야 합니다." };
    }
    if (rawPolicy.providers.antigravity !== undefined && !isNonEmptyStr(rawPolicy.providers.antigravity)) {
      return { ok: false, reason: "policy.providers.antigravity는 문자열이어야 합니다." };
    }
  }
  if (rawPolicy.guardrails !== undefined) {
    if (!isPlain(rawPolicy.guardrails)) {
      return { ok: false, reason: "policy.guardrails는 객체여야 합니다." };
    }
    const g = rawPolicy.guardrails;
    for (const key of ["codexBlockedEfforts", "codexAllowedPlanTypes"]) {
      if (g[key] !== undefined && !isNonEmptyStrArr(g[key])) {
        return { ok: false, reason: `policy.guardrails.${key}는 비어 있지 않은 문자열 배열이어야 합니다.` };
      }
    }
    for (const key of [
      "burst5hBrakeThreshold",
      "min3pWeeklyFraction",
      "min3pWeeklyOpusFraction",
      "min3p5hFraction",
      "minCodexWeeklyFraction",
      "minCodex5hFraction",
      "hysteresisPoints",
    ]) {
      if (g[key] !== undefined && !isUnitFrac(g[key])) {
        return { ok: false, reason: `policy.guardrails.${key}는 [0, 1] 범위 유한 숫자여야 합니다.` };
      }
    }
    for (const key of [
      "allow3pOpus",
      "allow3pSonnet",
      "useG1Credits",
      "blockOnSubscriptionError",
      "allowCodexAstra",
    ]) {
      if (g[key] !== undefined && typeof g[key] !== "boolean") {
        return { ok: false, reason: `policy.guardrails.${key}는 boolean이어야 합니다.` };
      }
    }
  }
  if (rawPolicy.reviewLadder !== undefined) {
    if (!isPlain(rawPolicy.reviewLadder)) {
      return { ok: false, reason: "policy.reviewLadder는 객체여야 합니다." };
    }
    const rl = rawPolicy.reviewLadder;
    if (rl.tier1Codex !== undefined) {
      if (!isPlain(rl.tier1Codex)) return { ok: false, reason: "policy.reviewLadder.tier1Codex는 객체여야 합니다." };
      for (const k of ["agent", "model", "defaultEffort"]) {
        if (rl.tier1Codex[k] !== undefined && !isNonEmptyStr(rl.tier1Codex[k])) {
          return { ok: false, reason: `policy.reviewLadder.tier1Codex.${k}는 비어 있지 않은 문자열이어야 합니다.` };
        }
      }
      if (rl.tier1Codex.allowedPlanTypes !== undefined && !isNonEmptyStrArr(rl.tier1Codex.allowedPlanTypes)) {
        return { ok: false, reason: "policy.reviewLadder.tier1Codex.allowedPlanTypes는 문자열 배열이어야 합니다." };
      }
      for (const k of ["minWeeklyExclusive", "min5hExclusive"]) {
        if (rl.tier1Codex[k] !== undefined && !isUnitFrac(rl.tier1Codex[k])) {
          return { ok: false, reason: `policy.reviewLadder.tier1Codex.${k}는 [0, 1] 숫자여야 합니다.` };
        }
      }
    }
    if (rl.tier2ThreePOpus !== undefined) {
      if (!isPlain(rl.tier2ThreePOpus)) {
        return { ok: false, reason: "policy.reviewLadder.tier2ThreePOpus는 객체여야 합니다." };
      }
      for (const k of ["agent", "model", "botModel", "effort"]) {
        if (rl.tier2ThreePOpus[k] !== undefined && !isNonEmptyStr(rl.tier2ThreePOpus[k])) {
          return { ok: false, reason: `policy.reviewLadder.tier2ThreePOpus.${k}는 비어 있지 않은 문자열이어야 합니다.` };
        }
      }
      for (const k of ["min3pWeeklyInclusive", "min3p5hInclusive", "hardCircuitBreakerBelowWeekly"]) {
        if (rl.tier2ThreePOpus[k] !== undefined && !isUnitFrac(rl.tier2ThreePOpus[k])) {
          return { ok: false, reason: `policy.reviewLadder.tier2ThreePOpus.${k}는 [0, 1] 숫자여야 합니다.` };
        }
      }
    }
    if (rl.tier3GeminiFallback !== undefined) {
      if (!isPlain(rl.tier3GeminiFallback)) {
        return { ok: false, reason: "policy.reviewLadder.tier3GeminiFallback는 객체여야 합니다." };
      }
      for (const k of [
        "agent",
        "defaultModel",
        "defaultBotModel",
        "defaultEffort",
        "invertedModelGreen",
        "invertedBotModelGreen",
        "invertedEffortGreen",
        "invertedModelDegraded",
        "invertedBotModelDegraded",
        "invertedEffortDegraded",
      ]) {
        if (rl.tier3GeminiFallback[k] !== undefined && !isNonEmptyStr(rl.tier3GeminiFallback[k])) {
          return {
            ok: false,
            reason: `policy.reviewLadder.tier3GeminiFallback.${k}는 비어 있지 않은 문자열이어야 합니다.`,
          };
        }
      }
      if (
        rl.tier3GeminiFallback.invertedDegradeBelow5h !== undefined &&
        !isUnitFrac(rl.tier3GeminiFallback.invertedDegradeBelow5h)
      ) {
        return {
          ok: false,
          reason: "policy.reviewLadder.tier3GeminiFallback.invertedDegradeBelow5h는 [0, 1] 숫자여야 합니다.",
        };
      }
    }
  }
  if (rawPolicy.antiHallucinationGuards !== undefined) {
    if (!isPlain(rawPolicy.antiHallucinationGuards)) {
      return { ok: false, reason: "policy.antiHallucinationGuards는 객체여야 합니다." };
    }
    const ag = rawPolicy.antiHallucinationGuards;
    if (ag.citationOrDowngrade !== undefined) {
      if (!isPlain(ag.citationOrDowngrade)) {
        return { ok: false, reason: "policy.antiHallucinationGuards.citationOrDowngrade는 객체여야 합니다." };
      }
      const c = ag.citationOrDowngrade;
      if (c.enabled !== undefined && typeof c.enabled !== "boolean") {
        return { ok: false, reason: "policy.antiHallucinationGuards.citationOrDowngrade.enabled는 boolean이어야 합니다." };
      }
      for (const k of ["targetModels", "enforcedSeverities", "requiredFields"]) {
        if (c[k] !== undefined && !isNonEmptyStrArr(c[k])) {
          return { ok: false, reason: `policy.antiHallucinationGuards.citationOrDowngrade.${k}는 문자열 배열이어야 합니다.` };
        }
      }
      if (c.downgradeTo !== undefined && !isNonEmptyStr(c.downgradeTo)) {
        return { ok: false, reason: "policy.antiHallucinationGuards.citationOrDowngrade.downgradeTo는 문자열이어야 합니다." };
      }
    }
    if (ag.carbonMediumFactJudge !== undefined) {
      if (!isPlain(ag.carbonMediumFactJudge)) {
        return { ok: false, reason: "policy.antiHallucinationGuards.carbonMediumFactJudge는 객체여야 합니다." };
      }
      const fj = ag.carbonMediumFactJudge;
      for (const k of ["enabled", "oneShot", "readOnly", "consumesWatchPrRetry"]) {
        if (fj[k] !== undefined && typeof fj[k] !== "boolean") {
          return { ok: false, reason: `policy.antiHallucinationGuards.carbonMediumFactJudge.${k}는 boolean이어야 합니다.` };
        }
      }
      if (fj.maxRetries !== undefined && !isNonNegInt(fj.maxRetries)) {
        return { ok: false, reason: "policy.antiHallucinationGuards.carbonMediumFactJudge.maxRetries는 0 이상 정수여야 합니다." };
      }
      for (const k of ["timeoutMs", "maxEvidenceFileBytes", "maxLockfileBytes", "maxCitedFiles"]) {
        if (fj[k] !== undefined && !isPosInt(fj[k])) {
          return { ok: false, reason: `policy.antiHallucinationGuards.carbonMediumFactJudge.${k}는 양의 정수여야 합니다.` };
        }
      }
      for (const k of ["agent", "model", "botModel", "effort", "downgradeTo"]) {
        if (fj[k] !== undefined && !isNonEmptyStr(fj[k])) {
          return { ok: false, reason: `policy.antiHallucinationGuards.carbonMediumFactJudge.${k}는 비어 있지 않은 문자열이어야 합니다.` };
        }
      }
      for (const k of ["allowedReviewerModels", "enforcedSeverities", "allowedDisputeCategories", "allowedLockfiles"]) {
        if (fj[k] !== undefined && !isNonEmptyStrArr(fj[k])) {
          return { ok: false, reason: `policy.antiHallucinationGuards.carbonMediumFactJudge.${k}는 문자열 배열이어야 합니다.` };
        }
      }
    }
    if (ag.highRiskExecutableReview !== undefined) {
      if (!isPlain(ag.highRiskExecutableReview)) {
        return { ok: false, reason: "policy.antiHallucinationGuards.highRiskExecutableReview는 객체여야 합니다." };
      }
      const ex = ag.highRiskExecutableReview;
      for (const k of [
        "enabled",
        "requireSameRepository",
        "isCrossRepository",
        "requireTrustedAuthor",
        "requireOfflineEnv",
        "readOnlySandbox",
        "isolatedWorktree",
      ]) {
        if (ex[k] !== undefined && typeof ex[k] !== "boolean") {
          return { ok: false, reason: `policy.antiHallucinationGuards.highRiskExecutableReview.${k}는 boolean이어야 합니다.` };
        }
      }
      for (const k of ["timeoutMs", "maxOutputBytes", "maxTargetFileBytes"]) {
        if (ex[k] !== undefined && !isPosInt(ex[k])) {
          return { ok: false, reason: `policy.antiHallucinationGuards.highRiskExecutableReview.${k}는 양의 정수여야 합니다.` };
        }
      }
      if (ex.requiredEvidenceFields !== undefined && !isNonEmptyStrArr(ex.requiredEvidenceFields)) {
        return {
          ok: false,
          reason: "policy.antiHallucinationGuards.highRiskExecutableReview.requiredEvidenceFields는 문자열 배열이어야 합니다.",
        };
      }
    }
  }
  if (rawPolicy.antigravityUltra !== undefined) {
    if (!isPlain(rawPolicy.antigravityUltra)) {
      return { ok: false, reason: "policy.antigravityUltra는 객체여야 합니다." };
    }
    const au = rawPolicy.antigravityUltra;
    if (au.hysteresisPoints !== undefined && !isUnitFrac(au.hysteresisPoints)) {
      return { ok: false, reason: "policy.antigravityUltra.hysteresisPoints는 [0, 1] 숫자여야 합니다." };
    }
    if (au.thresholds !== undefined) {
      if (!isPlain(au.thresholds)) {
        return { ok: false, reason: "policy.antigravityUltra.thresholds는 객체여야 합니다." };
      }
      for (const tierName of ["green", "yellow", "red"]) {
        const t = au.thresholds[tierName];
        if (t !== undefined) {
          if (!isPlain(t)) {
            return { ok: false, reason: `policy.antigravityUltra.thresholds.${tierName}는 객체여야 합니다.` };
          }
          for (const boundKey of ["minWeekly", "reenterWeekly", "min5h", "reenter5h"]) {
            if (t[boundKey] !== undefined && !isUnitFrac(t[boundKey])) {
              return {
                ok: false,
                reason: `policy.antigravityUltra.thresholds.${tierName}.${boundKey}는 [0, 1] 숫자여야 합니다.`,
              };
            }
          }
        }
      }
    }
    if (au.roles !== undefined) {
      if (!isPlain(au.roles)) {
        return { ok: false, reason: "policy.antigravityUltra.roles는 객체여야 합니다." };
      }
      for (const tierName of ["green", "yellow", "red", "critical"]) {
        if (au.roles[tierName] !== undefined && !isPlain(au.roles[tierName])) {
          return { ok: false, reason: `policy.antigravityUltra.roles.${tierName}는 객체여야 합니다.` };
        }
      }
    }
  }
  return { ok: true };
}

/**
 * 단일 정책 진실 원천(`model-policy.json`)을 심볼릭 링크 차단(`readRegularFileNoFollow`)으로 안전하게 로드한다.
 * @param {string} [policyPath]
 */
export function loadModelPolicy(policyPath = DEFAULT_MODEL_POLICY_PATH) {
  const { buffer } = readRegularFileNoFollow(policyPath, { maxBytes: MAX_STATE_FILE_BYTES });
  const parsed = JSON.parse(buffer.toString("utf8"));
  const schemaCheck = validateModelPolicyStructure(parsed, { requireSchema: true });
  if (!schemaCheck.ok) {
    throw makeError("INVALID_MODEL_POLICY", `${schemaCheck.reason}: ${policyPath}`);
  }
  return deepFreeze(parsed);
}

/** 로드된 기본 모델 정책 SSOT (`src/model-policy.json`) */
export const DEFAULT_MODEL_POLICY = loadModelPolicy();

/** 비환각 3중 가드 SSOT 정책 객체 */
export const ANTI_HALLUCINATION_GUARDS = DEFAULT_MODEL_POLICY.antiHallucinationGuards;

/** 기본 정책 기준선 (`model-policy.json` SSOT 기반: Ultra 3축 · Codex Plus/Pro Astra high 1순위 · 무료 3P Opus 2순위 · Carbon High 3순위) */
export const DEFAULT_ADVISOR_POLICY = deepFreeze({
  providers: {
    antigravity: DEFAULT_MODEL_POLICY.providers.antigravity,
    claude: DEFAULT_MODEL_POLICY.providers.claude,
    codex: DEFAULT_MODEL_POLICY.providers.codex,
    opencode: DEFAULT_MODEL_POLICY.providers.opencode,
  },
  guardrails: {
    allow3pOpus: DEFAULT_MODEL_POLICY.guardrails.allow3pOpus,
    allow3pSonnet: DEFAULT_MODEL_POLICY.guardrails.allow3pSonnet,
    max3pModel: DEFAULT_MODEL_POLICY.guardrails.max3pModel,
    min3pWeeklyFraction: DEFAULT_MODEL_POLICY.guardrails.min3pWeeklyFraction,
    min3pWeeklyOpusFraction: DEFAULT_MODEL_POLICY.guardrails.min3pWeeklyOpusFraction,
    min3p5hFraction: DEFAULT_MODEL_POLICY.guardrails.min3p5hFraction,
    useG1Credits: false,
    blockOnSubscriptionError: DEFAULT_MODEL_POLICY.guardrails.blockOnSubscriptionError,
    allowCodexAstra: DEFAULT_MODEL_POLICY.guardrails.allowCodexAstra,
    maxCodexModel: DEFAULT_MODEL_POLICY.guardrails.maxCodexModel,
    codexAllowedPlanTypes: [...DEFAULT_MODEL_POLICY.guardrails.codexAllowedPlanTypes],
    minCodexWeeklyFraction: DEFAULT_MODEL_POLICY.guardrails.minCodexWeeklyFraction,
    minCodex5hFraction: DEFAULT_MODEL_POLICY.guardrails.minCodex5hFraction,
    burst5hBrakeThreshold: DEFAULT_MODEL_POLICY.guardrails.burst5hBrakeThreshold,
    hysteresisPoints: DEFAULT_MODEL_POLICY.guardrails.hysteresisPoints,
    codexNonProMaxEffort: DEFAULT_MODEL_POLICY.guardrails.codexNonProMaxEffort,
    codexProHighRiskMaxEffort: DEFAULT_MODEL_POLICY.guardrails.codexProHighRiskMaxEffort,
    codexBlockedEfforts: [...DEFAULT_MODEL_POLICY.guardrails.codexBlockedEfforts],
  },
  staleProfileDays: DEFAULT_MODEL_POLICY.staleProfileDays ?? 7,
});

/**
 * `codex / gpt-6.2-sol` 비상 검증 선택 시 낮은 비환각률(38.9%)을 보완하기 위한
 * 원문·diff·테스트 근거 인용 필수 가드 메타데이터.
 */
export const SOL_EVIDENCE_CITATION_GUARD = deepFreeze({
  required: true,
  model: "gpt-6.2-sol",
  nonHallucinationBaselinePct: 38.9,
  requiredCitations: ["source_excerpt", "diff_hunk", "test_output"],
  guidance:
    "Codex GPT-6.2-Sol(비환각률 38.9%) 비상 검증 시 모든 지적·판정에 원문(source)·diff·테스트 실행 근거 인용이 필수입니다.",
});

/** `codex: emergency_only` 비상 슬롯 배정에서 제외되는 비고위험/경량 작업 카테고리 */
const CODEX_EMERGENCY_EXCLUDED_CATEGORIES = Object.freeze(
  new Set([
    "docs_chore",
    "docs_format",
    "lightweight_reverify",
    "reverify",
    "lightweight",
  ])
);

/**
 * 로케일에 비의존적인 코드포인트 문자열 비교기.
 * @param {string | null | undefined} a
 * @param {string | null | undefined} b
 * @returns {number}
 */
function cmpStr(a, b) {
  const sa = String(a ?? "");
  const sb = String(b ?? "");
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/**
 * 구조화된 에러 객체를 생성한다.
 * @param {string} code
 * @param {string} message
 * @returns {Error & { code: string }}
 */
function makeError(code, message) {
  const err = /** @type {Error & { code: string }} */ (new Error(message));
  err.code = code;
  return err;
}

/**
 * 원시 `[0, 1]` 범위 할당량 숫자를 변환·클램프·반올림 없이 엄격 검증한다.
 * 비숫자(`null`, `undefined`, 문자열, 불리언, `NaN`, `Infinity`) 및 `[0, 1]` 범위 밖 값은
 * 절대 `0`/`1`로 클램프하지 않고 무효(`{ ok: false, value: null }`)로 반환한다(Fail-Closed).
 * @param {unknown} raw
 * @returns {{ ok: boolean, value: number | null }}
 */
function parseStrictQuotaFraction(raw) {
  if (typeof raw !== "number" || !Number.isFinite(raw) || raw < 0 || raw > 1) {
    return { ok: false, value: null };
  }
  return { ok: true, value: raw };
}

/** ANSI 터미널 제어/색상 이스케이프 시퀀스 제거용 정규식 */
const ANSI_ESCAPE_RE =
  /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

/**
 * ANSI 제어/색상 이스케이프 시퀀스를 제거한다.
 * @param {unknown} input
 * @returns {string}
 */
function stripAnsi(input) {
  return String(input ?? "").replace(ANSI_ESCAPE_RE, "");
}

/**
 * 텍스트에 포함된 토큰·JWT·이메일 패턴을 방어적으로 레닥션한다.
 * @param {unknown} input
 * @returns {string}
 */
export function redactText(input) {
  if (input === null || input === undefined) return "";
  return String(input)
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, "Bearer [REDACTED]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}\b/g, "[REDACTED_JWT]")
    .replace(/\b(?:sk|sk-ant|sk-proj)-[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_KEY]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{10,}\b/g, "[REDACTED_TOKEN]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]{10,}\b/g, "[REDACTED_TOKEN]")
    .replace(/\bAIza[0-9A-Za-z_-]{10,}\b/g, "[REDACTED_API_KEY]")
    .replace(/\baa_[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_API_KEY]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]");
}

/**
 * 객체 트리를 순회하며 민감 키를 폐기하고 문자열 값을 레닥션한다.
 * 순환 참조 객체/배열 입력 시 스택 초과(RangeError) 대신 `"[REDACTED_CIRCULAR]"`를 반환한다.
 * @template T
 * @param {T} node
 * @param {WeakSet<object>} [seen]
 * @returns {T}
 */
export function redactDeep(node, seen = new WeakSet()) {
  if (node === null || node === undefined) return node;
  if (typeof node === "string") {
    return /** @type {T} */ (redactText(node));
  }
  if (typeof node !== "object") return node;
  if (seen.has(node)) {
    return /** @type {T} */ ("[REDACTED_CIRCULAR]");
  }
  seen.add(node);
  try {
    if (Array.isArray(node)) {
      return /** @type {T} */ (node.map((item) => redactDeep(item, seen)));
    }
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (FORBIDDEN_SECRET_KEYS.has(k.toLowerCase())) {
        continue;
      }
      out[k] = redactDeep(v, seen);
    }
    return /** @type {T} */ (out);
  } finally {
    seen.delete(node);
  }
}

/**
 * 타임존 오프셋(`Z` 또는 `±HH:MM`)이 포함된 ISO-8601 시각을 엄격 검증한다.
 * @param {string} raw
 * @param {string} [flagName]
 * @returns {{ iso: string, ms: number }}
 */
function parseStrictIsoWithTz(raw, flagName = "--as-of") {
  if (typeof raw !== "string" || !raw.trim()) {
    throw makeError(
      "INVALID_ISO_TIMESTAMP",
      `${flagName} 인자는 타임존 오프셋(Z 또는 ±HH:MM)이 포함된 ISO-8601 문자열이어야 합니다.`
    );
  }
  const s = raw.trim();
  const m = STRICT_ISO_TZ_RE.exec(s);
  if (!m) {
    throw makeError(
      "INVALID_ISO_TIMESTAMP",
      `${flagName} 형식이 올바르지 않습니다(Z 또는 ±HH:MM 필수).`
    );
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = m[6] ? Number(m[6]) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw makeError("INVALID_ISO_TIMESTAMP", `${flagName} 날짜/시각 범위가 올바르지 않습니다.`);
  }
  if (m[8] !== "Z") {
    const tzH = Number(m[10]);
    const tzM = Number(m[11]);
    if (tzH > 23 || tzM > 59) {
      throw makeError("INVALID_ISO_TIMESTAMP", `${flagName} 타임존 오프셋 범위가 올바르지 않습니다.`);
    }
  }
  const checkUtc = new Date(Date.UTC(year, month - 1, day));
  if (
    checkUtc.getUTCFullYear() !== year ||
    checkUtc.getUTCMonth() !== month - 1 ||
    checkUtc.getUTCDate() !== day
  ) {
    throw makeError("INVALID_ISO_TIMESTAMP", `${flagName} 달력 날짜가 존재하지 않습니다.`);
  }
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) {
    throw makeError("INVALID_ISO_TIMESTAMP", `${flagName} 파싱에 실패했습니다.`);
  }
  return { iso: s, ms };
}

/**
 * 선택 ISO-8601+TZ 시각 문자열을 엄격 검증(`parseStrictIsoWithTz`) 후 정규화한다(잘못된 값이면 null).
 * 비엄격 문자열(예: `"12"`, 타임존 누락 문자열)을 거부해 Fail-Closed 경계를 유지한다.
 * @param {unknown} raw
 * @returns {string | null}
 */
export function sanitizeIsoOrNull(raw) {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = parseStrictIsoWithTz(raw, "timestamp");
    return new Date(parsed.ms).toISOString();
  } catch {
    return null;
  }
}

/**
 * 기준 홈 디렉터리를 검증하고 realpath로 해석한다.
 * @param {string | { home?: string, homeDir?: string, stateDir?: string }} [options]
 * @returns {{ homeRaw: string, homeReal: string, jailRoot: string }}
 */
function resolveHomeAndJailRoot(options = {}) {
  const opts = typeof options === "string" ? { home: options } : options || {};
  const rawHome =
    opts.home ?? opts.homeDir ?? process.env.GON_ORCA_BOTS_HOME ?? os.homedir();
  if (typeof rawHome !== "string" || !rawHome.trim() || rawHome.includes("\0")) {
    throw makeError("INVALID_HOME_PATH", "홈 디렉터리 경로가 비어 있거나 잘못되었습니다.");
  }
  if (rawHome.split(/[\\/]+/).includes("..")) {
    throw makeError("PATH_TRAVERSAL_FORBIDDEN", "홈 경로에 상위 디렉터리 이동('..')은 허용되지 않습니다.");
  }
  const homeAbs = path.resolve(rawHome);
  let homeReal;
  try {
    const st = lstatSync(homeAbs);
    if (st.isSymbolicLink()) {
      throw makeError("SYMLINK_FORBIDDEN", "홈 디렉터리 경로가 심볼릭 링크이므로 거부되었습니다.");
    }
    if (!st.isDirectory()) {
      throw makeError("NOT_A_DIRECTORY", "홈 디렉터리 경로가 디렉터리가 아닙니다.");
    }
    homeReal = realpathSync(homeAbs);
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && SECURITY_ERROR_CODES.has(String(err.code))) {
      throw err;
    }
    throw makeError("HOME_UNAVAILABLE", "기준 홈 디렉터리가 존재하지 않거나 접근할 수 없습니다.");
  }
  const jailRoot = path.join(homeReal, ...STATE_JAIL_SEGMENTS);
  return { homeRaw: rawHome, homeReal, jailRoot };
}

/**
 * 상태 디렉터리 경로(`<home>/.local/state/gon-orca-bots/model-advisor`)를
 * 경로 탈출·심볼릭 링크 없이 검증하여 반환한다.
 *
 * @param {string | { home?: string, homeDir?: string, stateDir?: string }} [options]
 * @returns {string}
 */
export function resolveStateDir(options = {}) {
  const opts = typeof options === "string" ? { home: options } : options || {};
  const { homeReal, jailRoot } = resolveHomeAndJailRoot(opts);

  let targetDir = jailRoot;
  let extraSegments = [];
  if (opts.stateDir !== undefined && opts.stateDir !== null) {
    if (typeof opts.stateDir !== "string" || !opts.stateDir.trim() || opts.stateDir.includes("\0")) {
      throw makeError("INVALID_STATE_DIR", "stateDir 경로가 비어 있거나 잘못되었습니다.");
    }
    if (opts.stateDir.split(/[\\/]+/).includes("..")) {
      throw makeError("PATH_TRAVERSAL_FORBIDDEN", "stateDir 경로에 상위 이동('..')은 허용되지 않습니다.");
    }
    const homeAbs = path.resolve(
      opts.home ?? opts.homeDir ?? process.env.GON_ORCA_BOTS_HOME ?? os.homedir()
    );
    const absState = path.resolve(opts.stateDir);
    let mapped = absState;
    if (absState === homeAbs || absState.startsWith(`${homeAbs}${path.sep}`)) {
      mapped = path.join(homeReal, path.relative(homeAbs, absState));
    }
    const rel = path.relative(jailRoot, mapped);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw makeError("OUTSIDE_STATE_JAIL", "상태 디렉터리가 허용된 감옥 경계를 벗어났습니다.");
    }
    targetDir = mapped;
    extraSegments = rel ? rel.split(path.sep).filter(Boolean) : [];
  }

  // 홈 루트부터 상태 감옥 구성 요소까지 존재하는 모든 세그먼트에 심볼릭 링크·비디렉터리 거부
  const segments = [...STATE_JAIL_SEGMENTS, ...extraSegments];
  let cur = homeReal;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
        break;
      }
      throw makeError("STAT_ERROR", "상태 디렉터리 경로 상태를 확인할 수 없습니다.");
    }
    if (st.isSymbolicLink()) {
      throw makeError("SYMLINK_FORBIDDEN", "상태 디렉터리 경로에 심볼릭 링크가 포함되어 거부되었습니다.");
    }
    if (!st.isDirectory()) {
      throw makeError("NOT_A_DIRECTORY", "상태 디렉터리 경로 구성 요소가 디렉터리가 아닙니다.");
    }
  }

  return targetDir;
}

/**
 * 상태 디렉터리를 심볼릭 링크 없이 생성하고 말단 폴더를 `0700` 권한으로 강제한다.
 * @param {{ home?: string, homeDir?: string, stateDir?: string }} [options]
 * @returns {string}
 */
function ensureStateDir0700(options = {}) {
  const { homeReal, jailRoot } = resolveHomeAndJailRoot(options);
  const targetDir = resolveStateDir(options);
  const relFromHome = path.relative(homeReal, targetDir);
  const segments = relFromHome.split(path.sep).filter(Boolean);
  const jailDepth = STATE_JAIL_SEGMENTS.length - 1;

  let cur = homeReal;
  for (let i = 0; i < segments.length; i += 1) {
    cur = path.join(cur, segments[i]);
    const isPrivateDir = i >= jailDepth || cur === jailRoot || cur.startsWith(`${jailRoot}${path.sep}`);
    let st = null;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
        mkdirSync(cur, { mode: isPrivateDir ? 0o700 : 0o755 });
        if (isPrivateDir) chmodSync(cur, 0o700);
        continue;
      }
      throw makeError("MKDIR_ERROR", "상태 디렉터리 생성에 실패했습니다.");
    }
    if (st.isSymbolicLink()) {
      throw makeError("SYMLINK_FORBIDDEN", "상태 디렉터리 경로에 심볼릭 링크가 감지되었습니다.");
    }
    if (!st.isDirectory()) {
      throw makeError("NOT_A_DIRECTORY", "상태 디렉터리 위치에 디렉터리가 아닌 항목이 존재합니다.");
    }
    if (isPrivateDir) {
      chmodSync(cur, 0o700);
    }
  }

  return targetDir;
}

/**
 * 버퍼 전체를 디스크에 기록한다(부분 쓰기 방지).
 * @param {number} fd
 * @param {Buffer} buf
 */
function writeAllSync(fd, buf) {
  let offset = 0;
  while (offset < buf.length) {
    const written = writeSync(fd, buf, offset, buf.length - offset, offset);
    if (!Number.isInteger(written) || written <= 0) {
      throw makeError("SHORT_WRITE", "파일 기록 중 부분 쓰기가 발생했습니다.");
    }
    offset += written;
  }
}

/**
 * 허용된 상태 파일을 `0600` 권한으로 같은 폴더 임시 파일 + atomic rename 방식으로 저장한다.
 * @param {string} fileName
 * @param {string | Buffer} content
 * @param {{ home?: string, homeDir?: string, stateDir?: string }} [options]
 * @returns {string}
 */
function atomicWriteStateFile0600(fileName, content, options = {}) {
  if (!ALLOWED_STATE_FILES.has(fileName)) {
    throw makeError("INVALID_STATE_FILENAME", `허용되지 않은 상태 파일 이름입니다: ${fileName}`);
  }
  const stateDir = ensureStateDir0700(options);
  const targetPath = path.join(stateDir, fileName);

  let st = null;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if (!err || typeof err !== "object" || !("code" in err) || err.code !== "ENOENT") {
      throw makeError("STAT_ERROR", "대상 상태 파일 상태를 확인할 수 없습니다.");
    }
  }
  if (st) {
    if (st.isSymbolicLink()) {
      throw makeError("SYMLINK_FORBIDDEN", "대상 상태 파일이 심볼릭 링크이므로 거부되었습니다.");
    }
    if (!st.isFile()) {
      throw makeError("NON_REGULAR_FILE", "대상 상태 파일이 일반 정규 파일이 아닙니다.");
    }
  }

  const tmpName = `.${fileName}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  const tmpPath = path.join(stateDir, tmpName);
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW || 0);
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");

  let created = false;
  try {
    const fd = openSync(tmpPath, flags, 0o600);
    created = true;
    try {
      writeAllSync(fd, buf);
      fchmodSync(fd, 0o600);
    } finally {
      closeSync(fd);
    }
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, targetPath);
    chmodSync(targetPath, 0o600);
    created = false;
  } finally {
    if (created) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // 임시 파일 정리 실패 무시
      }
    }
  }

  return targetPath;
}

/**
 * 상태 디렉터리 내 허용 파일을 심볼릭 링크 없이 안전하게 읽는다.
 * @param {string} fileName
 * @param {{ home?: string, homeDir?: string, stateDir?: string }} [options]
 * @returns {{ exists: boolean, path: string, text: string | null }}
 */
function readStateFileNoFollow(fileName, options = {}) {
  if (!ALLOWED_STATE_FILES.has(fileName)) {
    throw makeError("INVALID_STATE_FILENAME", `허용되지 않은 상태 파일 이름입니다: ${fileName}`);
  }
  const stateDir = resolveStateDir(options);
  const targetPath = path.join(stateDir, fileName);

  let st;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return { exists: false, path: targetPath, text: null };
    }
    throw makeError("STAT_ERROR", "상태 파일 상태를 확인할 수 없습니다.");
  }
  if (st.isSymbolicLink()) {
    throw makeError("SYMLINK_FORBIDDEN", "상태 파일이 심볼릭 링크이므로 거부되었습니다.");
  }
  if (!st.isFile()) {
    throw makeError("NON_REGULAR_FILE", "상태 파일이 일반 정규 파일이 아닙니다.");
  }
  if (st.size > MAX_STATE_FILE_BYTES) {
    throw makeError("FILE_TOO_LARGE", "상태 파일 크기가 허용 상한을 초과했습니다.");
  }
  const { buffer } = readRegularFileNoFollow(targetPath);
  return { exists: true, path: targetPath, text: buffer.toString("utf8") };
}

/**
 * 홈 디렉터리 하위의 안전한 일반 파일(심볼릭 링크 금지)을 읽는다.
 * @param {string} homeReal
 * @param {string[]} relSegments
 * @param {number} maxBytes
 * @returns {{ ok: boolean, exists: boolean, text: string | null, reason: string | null }}
 */
function safeReadHomeRelativeFile(homeReal, relSegments, maxBytes) {
  let cur = homeReal;
  for (let i = 0; i < relSegments.length; i += 1) {
    const seg = relSegments[i];
    if (!seg || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\")) {
      return { ok: false, exists: false, text: null, reason: "PATH_TRAVERSAL_FORBIDDEN" };
    }
    cur = path.join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
        return { ok: false, exists: false, text: null, reason: "NOT_FOUND" };
      }
      return { ok: false, exists: false, text: null, reason: "STAT_ERROR" };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, exists: true, text: null, reason: "SYMLINK_FORBIDDEN" };
    }
    const isLast = i === relSegments.length - 1;
    if (!isLast && !st.isDirectory()) {
      return { ok: false, exists: true, text: null, reason: "NOT_A_DIRECTORY" };
    }
    if (isLast) {
      if (!st.isFile()) {
        return { ok: false, exists: true, text: null, reason: "NON_REGULAR_FILE" };
      }
      if (st.size > maxBytes) {
        return { ok: false, exists: true, text: null, reason: "FILE_TOO_LARGE" };
      }
    }
  }
  const { buffer } = readRegularFileNoFollow(cur);
  return { ok: true, exists: true, text: buffer.toString("utf8"), reason: null };
}

/**
 * 화이트리스트에 등록된 외부 CLI 명령만 실행한다(`shell: false`).
 * @param {keyof typeof ALLOWED_CLI_PROBES} probeKey
 * @param {Function | null | undefined} customRunner
 * @returns {{ ok: boolean, status: number | null, stdout: string, stderr: string, errorCode: string | null, errorMessage: string | null }}
 */
function runWhitelistedProbe(probeKey, customRunner) {
  const spec = ALLOWED_CLI_PROBES[probeKey];
  if (!spec) {
    throw makeError("COMMAND_NOT_ALLOWED", `허용되지 않은 외부 명령 프로브입니다: ${String(probeKey)}`);
  }
  const args = [...spec.args];
  if (typeof customRunner === "function") {
    const res = customRunner(spec.cmd, args, { timeoutMs: spec.timeoutMs, shell: false });
    if (!res || typeof res !== "object") {
      return {
        ok: false,
        status: null,
        stdout: "",
        stderr: "",
        errorCode: "EMPTY_RUNNER_RESULT",
        errorMessage: "runner가 유효한 결과를 반환하지 않았습니다.",
      };
    }
    const status = res.status !== undefined ? res.status : res.ok === false ? 1 : 0;
    const ok = res.ok !== undefined ? Boolean(res.ok) : status === 0 && !res.errorCode;
    return {
      ok,
      status,
      stdout: stripAnsi(res.stdout),
      stderr: stripAnsi(res.stderr),
      errorCode: res.errorCode ? String(res.errorCode) : null,
      errorMessage: res.errorMessage ? redactText(res.errorMessage) : null,
    };
  }

  const execRes = spawnSync(spec.cmd, args, {
    shell: false,
    encoding: "utf8",
    timeout: spec.timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  });
  const errorCode =
    execRes.error && typeof execRes.error === "object" && "code" in execRes.error
      ? String(execRes.error.code)
      : execRes.error
        ? "SPAWN_ERROR"
        : null;
  const ok = !execRes.error && execRes.status === 0;
  return {
    ok,
    status: execRes.status,
    stdout: stripAnsi(execRes.stdout),
    stderr: stripAnsi(execRes.stderr),
    errorCode,
    errorMessage: execRes.error ? redactText(execRes.error.message || String(execRes.error)) : null,
  };
}

/**
 * 0..1 범위의 가드레일 비율 값을 안전하게 정규화한다(누락·null·빈 문자열·불리언·범위 이탈 시 기본값 반환).
 * `minFloor`가 지정되면 SSOT 정책 하한보다 약한(작은) 값은 허용하지 않고 `Math.max(minFloor, value)`로 강제 고정한다.
 * @param {unknown} raw
 * @param {number} fallback
 * @param {number | null} [minFloor]
 * @returns {number}
 */
function normalizeFractionGuardrail(raw, fallback, minFloor = null) {
  const floor =
    typeof minFloor === "number" && Number.isFinite(minFloor) && minFloor >= 0 && minFloor <= 1
      ? minFloor
      : null;
  const safeFallback = floor !== null ? Math.max(floor, fallback) : fallback;
  if (raw === undefined || raw === null || raw === "" || typeof raw === "boolean") {
    return safeFallback;
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0 || num > 1) {
    return safeFallback;
  }
  return floor !== null ? Math.max(floor, num) : num;
}

/**
 * 기본 정책과 가드레일 객체를 안전하게 정규화·병합한다.
 * @param {any} existingProfile
 * @returns {{ policies: Record<string, string>, manualPlanOverrides: Record<string, string>, guardrails: Record<string, any> }}
 */
export function normalizePolicyConfig(existingProfile) {
  const policies = { ...DEFAULT_ADVISOR_POLICY.providers };
  const rawPolicies = existingProfile?.policies;
  if (rawPolicies && typeof rawPolicies === "object" && !Array.isArray(rawPolicies)) {
    for (const p of VALID_PROVIDERS) {
      if (VALID_POLICY_MODES.has(rawPolicies[p])) {
        policies[p] = rawPolicies[p] === "active" ? "enabled" : rawPolicies[p];
      }
    }
  }

  /** @type {Record<string, string>} */
  const manualPlanOverrides = {};
  const rawOverrides = existingProfile?.manualPlanOverrides;
  if (rawOverrides && typeof rawOverrides === "object" && !Array.isArray(rawOverrides)) {
    for (const p of VALID_PROVIDERS) {
      if (typeof rawOverrides[p] === "string" && rawOverrides[p].trim()) {
        manualPlanOverrides[p] = redactText(rawOverrides[p].trim());
      }
    }
  }

  const rawGuardrails = existingProfile?.guardrails;
  const allow3pOpus =
    typeof rawGuardrails?.allow3pOpus === "boolean"
      ? rawGuardrails.allow3pOpus
      : DEFAULT_ADVISOR_POLICY.guardrails.allow3pOpus;
  // SSOT 영구 퇴출 정책: 저장 프로파일에 구 allow3pSonnet: true가 남아 있어도 항상 false로 강제 고정한다.
  const allow3pSonnet = false;
  const allowCodexAstra =
    typeof rawGuardrails?.allowCodexAstra === "boolean"
      ? rawGuardrails.allowCodexAstra
      : DEFAULT_ADVISOR_POLICY.guardrails.allowCodexAstra;
  const ssotAllowedPlanSet = new Set(DEFAULT_ADVISOR_POLICY.guardrails.codexAllowedPlanTypes);
  const rawAllowedPlans = Array.isArray(rawGuardrails?.codexAllowedPlanTypes)
    ? rawGuardrails.codexAllowedPlanTypes
        .filter((x) => typeof x === "string" && x.trim())
        .map((x) => x.trim().toLowerCase())
        .filter((x) => ssotAllowedPlanSet.has(x))
    : null;
  const codexAllowedPlanTypes =
    rawAllowedPlans && rawAllowedPlans.length > 0
      ? rawAllowedPlans
      : [...DEFAULT_ADVISOR_POLICY.guardrails.codexAllowedPlanTypes];
  const rawMax3p =
    typeof rawGuardrails?.max3pModel === "string" && rawGuardrails.max3pModel.trim()
      ? rawGuardrails.max3pModel.trim()
      : null;
  const sanitizedMax3p =
    rawMax3p && !/claude-sonnet-5-5|\bsonnet\b/i.test(rawMax3p) ? rawMax3p : null;
  const guardrails = {
    allow3pOpus,
    allow3pSonnet,
    max3pModel: allow3pOpus ? sanitizedMax3p || DEFAULT_3P_OPUS_MODEL : null,
    min3pWeeklyFraction: normalizeFractionGuardrail(
      rawGuardrails?.min3pWeeklyFraction,
      DEFAULT_ADVISOR_POLICY.guardrails.min3pWeeklyFraction,
      DEFAULT_ADVISOR_POLICY.guardrails.min3pWeeklyFraction
    ),
    min3pWeeklyOpusFraction: normalizeFractionGuardrail(
      rawGuardrails?.min3pWeeklyOpusFraction,
      DEFAULT_ADVISOR_POLICY.guardrails.min3pWeeklyOpusFraction,
      DEFAULT_ADVISOR_POLICY.guardrails.min3pWeeklyOpusFraction
    ),
    min3p5hFraction: normalizeFractionGuardrail(
      rawGuardrails?.min3p5hFraction,
      DEFAULT_ADVISOR_POLICY.guardrails.min3p5hFraction,
      DEFAULT_ADVISOR_POLICY.guardrails.min3p5hFraction
    ),
    useG1Credits: false,
    blockOnSubscriptionError:
      typeof rawGuardrails?.blockOnSubscriptionError === "boolean"
        ? rawGuardrails.blockOnSubscriptionError
        : DEFAULT_ADVISOR_POLICY.guardrails.blockOnSubscriptionError,
    allowCodexAstra,
    maxCodexModel:
      typeof rawGuardrails?.maxCodexModel === "string" && rawGuardrails.maxCodexModel.trim()
        ? rawGuardrails.maxCodexModel.trim()
        : allowCodexAstra
          ? "gpt-6.3-astra"
          : "gpt-6.2-sol",
    codexAllowedPlanTypes,
    minCodexWeeklyFraction: normalizeFractionGuardrail(
      rawGuardrails?.minCodexWeeklyFraction,
      DEFAULT_ADVISOR_POLICY.guardrails.minCodexWeeklyFraction,
      DEFAULT_ADVISOR_POLICY.guardrails.minCodexWeeklyFraction
    ),
    minCodex5hFraction: normalizeFractionGuardrail(
      rawGuardrails?.minCodex5hFraction,
      DEFAULT_ADVISOR_POLICY.guardrails.minCodex5hFraction,
      DEFAULT_ADVISOR_POLICY.guardrails.minCodex5hFraction
    ),
    burst5hBrakeThreshold: normalizeFractionGuardrail(
      rawGuardrails?.burst5hBrakeThreshold,
      DEFAULT_ADVISOR_POLICY.guardrails.burst5hBrakeThreshold,
      DEFAULT_ADVISOR_POLICY.guardrails.burst5hBrakeThreshold
    ),
    hysteresisPoints: normalizeFractionGuardrail(
      rawGuardrails?.hysteresisPoints,
      DEFAULT_ADVISOR_POLICY.guardrails.hysteresisPoints,
      DEFAULT_ADVISOR_POLICY.guardrails.hysteresisPoints
    ),
    codexNonProMaxEffort: DEFAULT_ADVISOR_POLICY.guardrails.codexNonProMaxEffort,
    codexProHighRiskMaxEffort: DEFAULT_ADVISOR_POLICY.guardrails.codexProHighRiskMaxEffort,
    codexBlockedEfforts: [...DEFAULT_ADVISOR_POLICY.guardrails.codexBlockedEfforts],
  };
  if (!guardrails.allow3pOpus) {
    guardrails.max3pModel = null;
  }
  if (!guardrails.allowCodexAstra) {
    guardrails.maxCodexModel = "gpt-6.2-sol";
  }

  return { policies, manualPlanOverrides, guardrails };
}

/**
 * 저장된 프로파일(`profile.json`)을 안전하게 읽고 스키마를 검증한다.
 * 파일 누락이나 JSON/스키마 손상 시 예외 대신 구조화된 폴백 상태를 반환하며,
 * 심볼릭 링크·경로 탈출 등 보안 위반은 즉시 예외를 전파한다.
 *
 * @param {string | { home?: string, homeDir?: string, stateDir?: string }} [options]
 * @returns {{ ok: boolean, exists: boolean, reason: string | null, profile: any }}
 */
export function loadProfileSafe(options = {}) {
  const res = readStateFileNoFollow("profile.json", options);
  if (!res.exists) {
    return { ok: false, exists: false, reason: "PROFILE_NOT_FOUND", profile: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(String(res.text));
  } catch {
    return { ok: false, exists: true, reason: "PROFILE_CORRUPTED_JSON", profile: null };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, exists: true, reason: "PROFILE_INVALID_TYPE", profile: null };
  }
  if (parsed.schema !== PROFILE_SCHEMA) {
    return { ok: false, exists: true, reason: "PROFILE_SCHEMA_MISMATCH", profile: null };
  }
  if (!parsed.providers || typeof parsed.providers !== "object" || Array.isArray(parsed.providers)) {
    return { ok: false, exists: true, reason: "PROFILE_MISSING_PROVIDERS", profile: null };
  }
  return { ok: true, exists: true, reason: null, profile: parsed };
}

/**
 * 저장된 쿨다운 파일(`cooldowns.json`)을 안전하게 읽는다.
 * @param {{ home?: string, homeDir?: string, stateDir?: string }} [options]
 * @returns {{ ok: boolean, exists: boolean, warning: string | null, entries: Array<{ provider: string, reason: string, until: string, setAt: string, note: string | null }> }}
 */
function loadCooldownsSafe(options = {}) {
  const res = readStateFileNoFollow("cooldowns.json", options);
  if (!res.exists) {
    return { ok: true, exists: false, warning: null, entries: [] };
  }
  let parsed;
  try {
    parsed = JSON.parse(String(res.text));
  } catch {
    return {
      ok: false,
      exists: true,
      warning: "cooldowns.json JSON 파싱 실패로 쿨다운 기록을 건너뛰었습니다.",
      entries: [],
    };
  }
  if (!parsed || typeof parsed !== "object" || parsed.schema !== COOLDOWNS_SCHEMA || !Array.isArray(parsed.entries)) {
    return {
      ok: false,
      exists: true,
      warning: "cooldowns.json 스키마 불일치로 쿨다운 기록을 건너뛰었습니다.",
      entries: [],
    };
  }
  const entries = [];
  for (const item of parsed.entries) {
    if (!item || typeof item !== "object") continue;
    const provider = String(item.provider ?? "");
    const reason = String(item.reason ?? "manual");
    const until = typeof item.until === "string" ? item.until : "";
    const untilMs = Date.parse(until);
    if (!VALID_PROVIDERS.has(provider) || !Number.isFinite(untilMs)) continue;
    entries.push({
      provider,
      reason: VALID_COOLDOWN_REASON_SET.has(reason) ? reason : "manual",
      until,
      setAt: sanitizeIsoOrNull(item.setAt) || new Date(0).toISOString(),
      note: typeof item.note === "string" && item.note.trim() ? redactText(item.note.trim()) : null,
    });
  }
  return { ok: true, exists: true, warning: null, entries };
}

/**
 * `agy models` 출력을 가문별로 분류 파싱한다.
 * @param {string} stdout
 */
function parseAgyModels(stdout) {
  /** @type {Array<{ id: string, displayName: string, family: string, quotaGroup: string, is3p: boolean }>} */
  const models = [];
  const seen = new Set();
  for (const rawLine of String(stdout ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^fetching\b/i.test(line)) continue;
    let id = "";
    let displayName = "";
    if (line.includes("\t")) {
      const idx = line.indexOf("\t");
      id = line.slice(0, idx).trim();
      displayName = line.slice(idx + 1).trim();
    } else {
      const m = /^([a-z0-9._-]+)\s{2,}(.+)$/i.exec(line);
      if (m) {
        id = m[1].trim();
        displayName = m[2].trim();
      } else if (/^[a-z0-9._-]+$/i.test(line)) {
        id = line;
        displayName = line;
      }
    }
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const lower = id.toLowerCase();
    let family = "unknown";
    let quotaGroup = "3p";
    let is3p = true;
    if (lower.startsWith("gemini") || lower.includes("orchestrator")) {
      family = "google";
      quotaGroup = "gemini";
      is3p = false;
    } else if (lower.startsWith("claude")) {
      family = "anthropic";
      quotaGroup = "3p";
      is3p = true;
    } else if (lower.startsWith("gpt")) {
      family = "openai";
      quotaGroup = "3p";
      is3p = true;
    }
    models.push({
      id,
      displayName: redactText(displayName || id),
      family,
      quotaGroup,
      is3p,
    });
  }
  const catalogByFamily = {
    google: models.filter((m) => m.family === "google").map((m) => m.id),
    anthropic: models.filter((m) => m.family === "anthropic").map((m) => m.id),
    openai: models.filter((m) => m.family === "openai").map((m) => m.id),
  };
  return { models, catalogByFamily };
}

/**
 * `agy usage --json` 출력에서 4대 버킷(`gemini-weekly`, `gemini-5h`, `3p-weekly`, `3p-5h`)을 파싱한다.
 * @param {string} stdout
 */
export function parseAgyUsageJson(stdout) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout ?? ""));
  } catch {
    return { ok: false, buckets: null, warning: "agy usage --json JSON 파싱 실패" };
  }
  const groups =
    parsed?.command?.data?.groups ??
    parsed?.data?.groups ??
    parsed?.groups ??
    null;
  if (!Array.isArray(groups)) {
    return { ok: false, buckets: null, warning: "agy usage --json 응답에 groups 배열이 없습니다." };
  }
  /** @type {Record<string, { id: string, window: string | null, remainingFraction: number | null, invalid?: boolean, resetTime: string | null, disabled: boolean }>} */
  const buckets = {};
  for (const grp of groups) {
    if (!grp || !Array.isArray(grp.buckets)) continue;
    for (const b of grp.buckets) {
      if (!b || typeof b.id !== "string") continue;
      const id = b.id.trim();
      const rawFrac = b.remaining_fraction !== undefined ? b.remaining_fraction : b.remainingFraction;
      const parsedFrac = parseStrictQuotaFraction(rawFrac);
      buckets[id] = {
        id,
        window: typeof b.window === "string" ? b.window : null,
        remainingFraction: parsedFrac.value,
        ...(parsedFrac.ok ? {} : { invalid: true }),
        resetTime: sanitizeIsoOrNull(b.reset_time ?? b.resetTime),
        disabled: Boolean(b.disabled),
      };
    }
  }
  return { ok: true, buckets, warning: null };
}

/**
 * `orca account list` 출력에서 Antigravity 관리 계정 메타 및 Codex 활성 요금제(`plus`/`pro`)만 비식별 추출한다.
 * 활성(`(active)`) 계정이 존재하면 반드시 해당 활성 계정의 `plan_type`만 채택하며,
 * 활성 계정에 등급이 없거나 다중 계정에서 활성 표기가 모호할 때 비활성 계정 등급으로 절대 폴백하지 않는다(Fail-Closed).
 * @param {string} stdout
 */
export function parseOrcaAccountList(stdout) {
  const lines = String(stdout ?? "").split(/\r?\n/);
  let section = null;
  let managedAccountCount = 0;
  let hasActiveAccount = false;
  /** @type {number | null} */
  let codexHeaderCount = null;
  let codexEntryLines = 0;
  let codexHasActiveLine = false;
  let codexActiveConflict = false;
  /** @type {string | null} */
  let codexActivePlanType = null;
  /** @type {string | null} */
  let codexSingleEntryPlanType = null;

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const agyHeaderMatch = /^Managed Antigravity accounts\s*\((\d+)\)\s*:/i.exec(trimmed);
    if (agyHeaderMatch) {
      section = "antigravity";
      managedAccountCount = Number(agyHeaderMatch[1]);
      continue;
    }
    if (/^No managed Antigravity accounts/i.test(trimmed)) {
      section = "antigravity";
      managedAccountCount = 0;
      continue;
    }
    const codexHeaderMatch = /^Managed Codex accounts\s*\((\d+)\)\s*:/i.exec(trimmed);
    if (codexHeaderMatch) {
      section = "codex";
      codexHeaderCount = Number(codexHeaderMatch[1]);
      continue;
    }
    if (/^No managed Codex accounts/i.test(trimmed)) {
      section = "codex";
      codexHeaderCount = 0;
      continue;
    }
    if (/^(?:No managed|Managed )/i.test(trimmed)) {
      section = "other";
      continue;
    }
    if (!trimmed) continue;

    if (section === "antigravity") {
      if (/\(active\)/i.test(trimmed)) {
        hasActiveAccount = true;
      }
    } else if (section === "codex") {
      codexEntryLines += 1;
      const isActiveLine = /\(active\)/i.test(trimmed);
      if (isActiveLine) {
        codexHasActiveLine = true;
      }
      const planMatch =
        /\bplan(?:_type|Type)?\s*[:=]\s*(plus|pro|team|enterprise|free)\b/i.exec(trimmed) ||
        /\((plus|pro|team|enterprise|free)(?:\s*,|\s*\))/i.exec(trimmed) ||
        /\bchatgpt\s+(plus|pro)\b/i.exec(trimmed);
      if (planMatch) {
        const normalizedPlan = planMatch[1].toLowerCase();
        if (isActiveLine) {
          if (codexActivePlanType && codexActivePlanType !== normalizedPlan) {
            codexActiveConflict = true;
            codexActivePlanType = null;
          } else if (!codexActiveConflict) {
            codexActivePlanType = normalizedPlan;
          }
        } else if (codexEntryLines === 1 && !codexSingleEntryPlanType) {
          codexSingleEntryPlanType = normalizedPlan;
        }
      }
    }
  }

  let resolvedCodexPlanType = null;
  if (codexHasActiveLine) {
    resolvedCodexPlanType = codexActiveConflict ? null : codexActivePlanType;
  } else if (codexEntryLines === 1 && (codexHeaderCount === null || codexHeaderCount === 1)) {
    resolvedCodexPlanType = codexSingleEntryPlanType;
  }

  return {
    managedAccountCount,
    hasActiveAccount,
    codexPlanType: resolvedCodexPlanType,
  };
}

/**
 * `claude auth status` 출력에서 PII를 폐기하고 OAuth 적격 여부·요금제 등급만 추출한다.
 * @param {string} stdout
 * @param {number} asOfMs
 */
function parseClaudeAuthStatus(stdout, asOfMs) {
  let parsed;
  try {
    parsed = JSON.parse(String(stdout ?? ""));
  } catch {
    return {
      ok: false,
      oauthEligible: false,
      loggedIn: false,
      authMethod: null,
      detectedPlanTier: null,
      loginExpiresAt: null,
      expired: false,
      warning: "claude auth status JSON 파싱 실패",
    };
  }
  const loggedIn = parsed?.loggedIn === true;
  const authMethod =
    typeof parsed?.authMethod === "string" ? redactText(parsed.authMethod.trim()) : null;
  const storedClaudeAiLogin = parsed?.storedClaudeAiLogin === true;
  const loginExpiresAt = sanitizeIsoOrNull(parsed?.loginExpiresAt);
  const expiresMs = loginExpiresAt ? Date.parse(loginExpiresAt) : NaN;
  const expired = Number.isFinite(expiresMs) && expiresMs <= asOfMs;

  const isApiKey = Boolean(authMethod && /api[_-]?key|console/i.test(authMethod));
  const isOAuthMethod = Boolean(
    (authMethod && (authMethod.toLowerCase() === "claude.ai" || authMethod.toLowerCase().includes("oauth"))) ||
      storedClaudeAiLogin
  );
  const oauthEligible = loggedIn && isOAuthMethod && !isApiKey && !expired;

  const rawTier =
    typeof parsed?.planTier === "string" && parsed.planTier.trim()
      ? parsed.planTier.trim()
      : typeof parsed?.subscriptionType === "string" && parsed.subscriptionType.trim()
        ? parsed.subscriptionType.trim()
        : null;
  const detectedPlanTier = rawTier ? redactText(rawTier.toLowerCase()) : null;

  return {
    ok: true,
    oauthEligible,
    loggedIn,
    authMethod,
    detectedPlanTier,
    loginExpiresAt,
    expired,
    warning: expired ? "claude OAuth 로그인이 만료되었습니다." : null,
  };
}

/**
 * `<home>/.codex/config.toml`에서 허용된 비비밀 3개 키만 정규식 파싱한다.
 * @param {string} tomlText
 */
function parseCodexConfigTomlSafe(tomlText) {
  /** @type {{ model: string | null, modelReasoningEffort: string | null, modelContextWindow: number | null }} */
  const out = {
    model: null,
    modelReasoningEffort: null,
    modelContextWindow: null,
  };
  for (const rawLine of String(tomlText ?? "").split(/\r?\n/)) {
    const noComment = rawLine.replace(/#.*$/, "").trim();
    if (!noComment || noComment.startsWith("[")) continue;
    const m = /^(model|model_reasoning_effort|model_context_window)\s*=\s*(.+)$/.exec(noComment);
    if (!m) continue;
    const key = m[1];
    let val = m[2].trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1).trim();
    }
    if (key === "model" && val) {
      out.model = redactText(val);
    } else if (key === "model_reasoning_effort" && val) {
      out.modelReasoningEffort = redactText(val.toLowerCase());
    } else if (key === "model_context_window") {
      const n = Number(val);
      if (Number.isSafeInteger(n) && n > 0) {
        out.modelContextWindow = n;
      }
    }
  }
  return out;
}

/**
 * Codex `rate_limits` 한 개 윈도우를 정규화한다.
 * `used_percent`는 변환 전 `typeof === "number" && Number.isFinite && [0, 100]`를 엄격 검증하며,
 * `null`·비숫자·범위 밖 값은 절대 `0`/`1`로 클램프하지 않고 `remainingFraction: null, invalid: true`로 차단한다.
 * @param {any} win
 */
export function normalizeCodexQuotaWindow(win) {
  if (!win || typeof win !== "object") return null;
  const rawUsed = win.used_percent;
  const validUsed =
    typeof rawUsed === "number" &&
    Number.isFinite(rawUsed) &&
    rawUsed >= 0 &&
    rawUsed <= 100;
  const usedPercent = validUsed ? rawUsed : null;
  const remainingFraction = validUsed ? (100 - rawUsed) / 100 : null;
  const rawReset = win.resets_at;
  const validReset =
    typeof rawReset === "number" && Number.isFinite(rawReset) && rawReset > 0;
  const resetTime = validReset
    ? new Date(rawReset < 1e12 ? rawReset * 1000 : rawReset).toISOString()
    : null;
  const rawWinMin = win.window_minutes;
  const windowMinutes =
    typeof rawWinMin === "number" && Number.isFinite(rawWinMin) && rawWinMin > 0
      ? rawWinMin
      : null;
  return {
    usedPercent,
    remainingFraction,
    ...(validUsed ? {} : { invalid: true }),
    windowMinutes,
    resetTime,
  };
}

/**
 * `<home>/.codex/sessions` 하위 최근 JSONL 파일들에서 `rate_limits` 메타만 안전하게 추출한다.
 * 대화 본문/프롬프트는 절대 추출·저장하지 않는다.
 *
 * @param {string} homeReal
 * @returns {{ found: boolean, quota: any, planType: string | null, warning: string | null }}
 */
function readCodexSessionRateLimits(homeReal) {
  const codexDir = path.join(homeReal, ".codex");
  const sessionsDir = path.join(codexDir, "sessions");
  try {
    const codexSt = lstatSync(codexDir);
    if (codexSt.isSymbolicLink() || !codexSt.isDirectory()) {
      return {
        found: false,
        quota: null,
        planType: null,
        warning: codexSt.isSymbolicLink() ? "codex_dir_symlink_skipped" : null,
      };
    }
    const sessSt = lstatSync(sessionsDir);
    if (sessSt.isSymbolicLink()) {
      return { found: false, quota: null, planType: null, warning: "codex_sessions_symlink_skipped" };
    }
    if (!sessSt.isDirectory()) {
      return { found: false, quota: null, planType: null, warning: null };
    }
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return { found: false, quota: null, planType: null, warning: null };
    }
    return { found: false, quota: null, planType: null, warning: "codex_sessions_stat_error" };
  }

  /** @type {Array<{ path: string, mtimeMs: number }>} */
  const jsonlFiles = [];
  /**
   * @param {string} dir
   * @param {number} depth
   */
  function walk(dir, depth) {
    if (depth > 5) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => cmpStr(a.name, b.name));
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const full = path.join(dir, ent.name);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full, depth + 1);
      } else if (st.isFile() && ent.name.endsWith(".jsonl") && st.size <= MAX_CODEX_SESSION_BYTES) {
        jsonlFiles.push({ path: full, mtimeMs: st.mtimeMs });
      }
    }
  }

  walk(sessionsDir, 0);
  jsonlFiles.sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : cmpStr(b.path, a.path)));

  let fallbackRecord = null;
  for (const fileInfo of jsonlFiles.slice(0, MAX_CODEX_SESSION_SCAN_FILES)) {
    let text;
    try {
      text = readRegularFileNoFollow(fileInfo.path).buffer.toString("utf8");
    } catch {
      continue;
    }
    const lines = text.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i];
      if (!line || !line.includes("rate_limits")) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const rl = obj?.payload?.rate_limits ?? obj?.rate_limits ?? null;
      if (!rl || typeof rl !== "object") continue;
      const primary = normalizeCodexQuotaWindow(rl.primary);
      const secondary = normalizeCodexQuotaWindow(rl.secondary);
      const planType =
        typeof rl.plan_type === "string" && rl.plan_type.trim()
          ? redactText(rl.plan_type.trim().toLowerCase())
          : null;
      const limitId =
        typeof rl.limit_id === "string" && rl.limit_id.trim() ? redactText(rl.limit_id.trim()) : null;
      const reachedType =
        typeof rl.rate_limit_reached_type === "string" && rl.rate_limit_reached_type.trim()
          ? redactText(rl.rate_limit_reached_type.trim())
          : null;
      const record = {
        observedAt: sanitizeIsoOrNull(obj?.timestamp),
        limitId,
        primary,
        secondary,
        planType,
        rateLimitReachedType: reachedType,
        spendControlReached: rl.spend_control_reached === true,
      };
      if (primary || secondary || planType || reachedType) {
        return { found: true, quota: record, planType, warning: null };
      }
      if (!fallbackRecord) {
        fallbackRecord = record;
      }
    }
  }

  if (fallbackRecord) {
    return { found: true, quota: fallbackRecord, planType: fallbackRecord.planType, warning: null };
  }
  return { found: false, quota: null, planType: null, warning: null };
}

/**
 * `orca-usage-readings.json`의 단일 시리즈(`{ windowMinutes, points: [[tsSec, usedPct, resetSec|null], ...] }`)에서
 * 가장 최신 시점 표본을 먼저 선택한 뒤 수치 유효성(`[0, 100]`)을 검증한다.
 * - 최신 시점 표본의 `usedPct`가 범위 밖(`101`, `-5`)·`null`·비수치이면 과거 정상 표본을 절대 복원하지 않고
 *   `{ remainingFraction: null, invalid: true }`로 Fail-Closed 반환한다.
 *
 * @param {Record<string, any>} seriesObj
 * @param {string} key
 * @param {number} defaultWindowMinutes
 * @returns {{ window: { usedPercent: number | null, remainingFraction: number | null, invalid: boolean, reason?: string, windowMinutes: number, resetTime: string | null, observedAt: string, source: "orca_usage_readings" }, observedAtMs: number } | null}
 */
export function extractLatestOrcaSeriesPoint(seriesObj, key, defaultWindowMinutes) {
  if (!seriesObj || typeof seriesObj !== "object" || !Object.prototype.hasOwnProperty.call(seriesObj, key)) {
    return null;
  }
  const entry = seriesObj[key];
  if (!entry || typeof entry !== "object" || !Array.isArray(entry.points) || entry.points.length === 0) {
    return null;
  }
  const wmNum = Number(entry.windowMinutes);
  const windowMinutes = Number.isFinite(wmNum) && wmNum > 0 ? wmNum : defaultWindowMinutes;

  // 1단계: 유효한 타임스탬프(ts)를 가진 표본(길이 1 `[T]` 포함) 중 가장 최신 시각(동률 시 마지막 요소)의 표본을 먼저 선택한다.
  /** @type {{ observedAtMs: number, hasUsedField: boolean, usedRaw: unknown, resetRaw: unknown } | null} */
  let latest = null;
  for (const pt of entry.points) {
    if (!Array.isArray(pt) || pt.length < 1) continue;
    const tsRaw = pt[0];
    if (typeof tsRaw !== "number" || !Number.isFinite(tsRaw) || tsRaw <= 0) continue;
    const observedAtMs = tsRaw < 1e12 ? Math.round(tsRaw * 1000) : Math.round(tsRaw);
    const obsDate = new Date(observedAtMs);
    if (!Number.isFinite(obsDate.getTime())) continue;
    if (!latest || observedAtMs >= latest.observedAtMs) {
      latest = {
        observedAtMs,
        hasUsedField: pt.length >= 2,
        usedRaw: pt.length >= 2 ? pt[1] : undefined,
        resetRaw: pt.length >= 3 ? pt[2] : null,
      };
    }
  }

  if (!latest) return null;

  let resetTime = null;
  if (
    latest.resetRaw !== null &&
    latest.resetRaw !== undefined &&
    latest.resetRaw !== "" &&
    typeof latest.resetRaw !== "boolean"
  ) {
    const resetNum = Number(latest.resetRaw);
    if (Number.isFinite(resetNum) && resetNum > 0) {
      const resetMs = resetNum < 1e12 ? Math.round(resetNum * 1000) : Math.round(resetNum);
      const resetDate = new Date(resetMs);
      if (Number.isFinite(resetDate.getTime())) {
        resetTime = resetDate.toISOString();
      }
    }
  }

  // 2단계: 선택된 최신 표본의 사용률만 검증한다(누락 `[T]`·오류 시 과거 정상 표본 부활·클램프 금지).
  const validUsed =
    latest.hasUsedField &&
    typeof latest.usedRaw === "number" &&
    Number.isFinite(latest.usedRaw) &&
    latest.usedRaw >= 0 &&
    latest.usedRaw <= 100;

  if (!validUsed) {
    return {
      observedAtMs: latest.observedAtMs,
      window: {
        usedPercent: null,
        remainingFraction: null,
        invalid: true,
        reason: "invalid_latest_sample_used_percent",
        windowMinutes,
        resetTime,
        observedAt: new Date(latest.observedAtMs).toISOString(),
        source: "orca_usage_readings",
      },
    };
  }

  const usedPercent = /** @type {number} */ (latest.usedRaw);
  return {
    observedAtMs: latest.observedAtMs,
    window: {
      usedPercent,
      remainingFraction: (100 - usedPercent) / 100,
      invalid: false,
      windowMinutes,
      resetTime,
      observedAt: new Date(latest.observedAtMs).toISOString(),
      source: "orca_usage_readings",
    },
  };
}

/**
 * Orca가 5분 주기로 기록하는 `<home>/.config/orca/orca-usage-readings.json`에서
 * Codex 5시간(`local|codex|default|session`) 및 주간(`local|codex|default|weekly`) 최신 포인트를
 * 심볼릭 링크·경로 탈출·크기 상한을 검증하며 안전하게 읽는다.
 *
 * @param {string} homeReal
 * @returns {{ found: boolean, primary: any, secondary: any, primaryObservedMs: number | null, secondaryObservedMs: number | null, planType: string | null, hasExplicitPlanField: boolean, warning: string | null }}
 */
function readOrcaCodexUsageReadings(homeReal) {
  const empty = {
    found: false,
    primary: null,
    secondary: null,
    primaryObservedMs: null,
    secondaryObservedMs: null,
    planType: null,
    hasExplicitPlanField: false,
    planTypeConflict: false,
    warning: null,
  };
  let readRes;
  try {
    readRes = safeReadHomeRelativeFile(
      homeReal,
      [".config", "orca", "orca-usage-readings.json"],
      MAX_ORCA_USAGE_READINGS_BYTES
    );
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String(err.code) : "READ_ERROR";
    return { ...empty, warning: `orca_usage_readings_${code.toLowerCase()}` };
  }
  if (!readRes.ok || readRes.text === null) {
    if (readRes.reason === "NOT_FOUND") {
      return empty;
    }
    return { ...empty, warning: `orca_usage_readings_${String(readRes.reason || "READ_ERROR").toLowerCase()}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(readRes.text);
  } catch {
    return { ...empty, warning: "orca_usage_readings_invalid_json" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || !parsed.series || typeof parsed.series !== "object" || Array.isArray(parsed.series)) {
    return { ...empty, warning: "orca_usage_readings_invalid_schema" };
  }

  const hasKey = (obj, k) => Boolean(obj && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, k));
  const normalizePlanVal = (raw) =>
    typeof raw === "string" && raw.trim() ? redactText(raw.trim().toLowerCase()) : null;

  /**
   * 단일 객체에서 `plan_type`/`planType`을 추출하고 동일 객체 내 두 키 간 충돌 여부를 판별한다.
   * @param {any} obj
   * @returns {{ hasField: boolean, plan: string | null, conflict: boolean }}
   */
  const extractObjPlan = (obj) => {
    if (!obj || typeof obj !== "object") return { hasField: false, plan: null, conflict: false };
    const hasSnake = hasKey(obj, "plan_type");
    const hasCamel = hasKey(obj, "planType");
    if (!hasSnake && !hasCamel) return { hasField: false, plan: null, conflict: false };
    const pSnake = hasSnake ? normalizePlanVal(obj.plan_type) : undefined;
    const pCamel = hasCamel ? normalizePlanVal(obj.planType) : undefined;
    if (hasSnake && hasCamel && pSnake !== pCamel) {
      return { hasField: true, plan: null, conflict: true };
    }
    return { hasField: true, plan: (hasSnake ? pSnake : pCamel) ?? null, conflict: false };
  };

  const rootPlanMeta = extractObjPlan(parsed);
  const codexSubPlanMeta = extractObjPlan(parsed?.codex);
  let topHasField = false;
  let topPlan = null;
  let topConflict = false;
  if (rootPlanMeta.conflict || codexSubPlanMeta.conflict) {
    topHasField = true;
    topConflict = true;
  } else if (rootPlanMeta.hasField && codexSubPlanMeta.hasField) {
    topHasField = true;
    if (rootPlanMeta.plan && codexSubPlanMeta.plan && rootPlanMeta.plan === codexSubPlanMeta.plan) {
      topPlan = rootPlanMeta.plan;
    } else if (rootPlanMeta.plan === null && codexSubPlanMeta.plan === null) {
      topPlan = null;
    } else {
      topConflict = true;
    }
  } else if (rootPlanMeta.hasField) {
    topHasField = true;
    topPlan = rootPlanMeta.plan;
  } else if (codexSubPlanMeta.hasField) {
    topHasField = true;
    topPlan = codexSubPlanMeta.plan;
  }

  const sessSeries = parsed.series[ORCA_USAGE_CODEX_SESSION_KEY];
  const weekSeries = parsed.series[ORCA_USAGE_CODEX_WEEKLY_KEY];
  const sessMeta = extractObjPlan(sessSeries);
  const weekMeta = extractObjPlan(weekSeries);

  const sessionPt = extractLatestOrcaSeriesPoint(parsed.series, ORCA_USAGE_CODEX_SESSION_KEY, 300);
  const weeklyPt = extractLatestOrcaSeriesPoint(parsed.series, ORCA_USAGE_CODEX_WEEKLY_KEY, 10080);
  const sessObsMs = sessionPt?.observedAtMs ?? null;
  const weekObsMs = weeklyPt?.observedAtMs ?? null;
  const hasSessWin = Boolean(sessionPt || sessMeta.hasField);
  const hasWeekWin = Boolean(weeklyPt || weekMeta.hasField);

  // 창별(session vs weekly) 관측 시각과 등급을 짝지어 가장 최신 창의 등급만 채택한다(오래된 창의 Pro 폴백 금지).
  let seriesHasExplicit = false;
  /** @type {string | null} */
  let seriesPlan = null;
  let seriesConflict = false;

  if (sessMeta.conflict || weekMeta.conflict) {
    seriesHasExplicit = true;
    seriesConflict = true;
  } else if (hasSessWin && hasWeekWin) {
    const bothTimed =
      typeof sessObsMs === "number" &&
      Number.isFinite(sessObsMs) &&
      typeof weekObsMs === "number" &&
      Number.isFinite(weekObsMs);
    if (bothTimed) {
      if (weekObsMs > sessObsMs) {
        if (weekMeta.plan) {
          seriesHasExplicit = true;
          seriesPlan = weekMeta.plan;
        } else if (weekMeta.hasField || sessMeta.hasField) {
          // 최신 weekly 창이 plan_type: null이거나 필드가 생략되었으면 오래된 session의 Pro/등급으로 폴백하지 않음
          seriesHasExplicit = true;
          seriesPlan = null;
        }
      } else if (sessObsMs > weekObsMs) {
        if (sessMeta.plan) {
          seriesHasExplicit = true;
          seriesPlan = sessMeta.plan;
        } else if (sessMeta.hasField || weekMeta.hasField) {
          seriesHasExplicit = true;
          seriesPlan = null;
        }
      } else {
        // 두 창 관측 시각 동률
        if (sessMeta.plan && weekMeta.plan) {
          seriesHasExplicit = true;
          if (sessMeta.plan === weekMeta.plan) {
            seriesPlan = sessMeta.plan;
          } else {
            seriesPlan = null;
            seriesConflict = true;
          }
        } else if (sessMeta.hasField || weekMeta.hasField) {
          seriesHasExplicit = true;
          seriesPlan = null;
          if (sessMeta.plan || weekMeta.plan) {
            seriesConflict = true;
          }
        }
      }
    } else {
      // 두 창 관측 시각 비교 불가
      if (sessMeta.plan && weekMeta.plan && sessMeta.plan === weekMeta.plan) {
        seriesHasExplicit = true;
        seriesPlan = sessMeta.plan;
      } else if (sessMeta.hasField || weekMeta.hasField) {
        seriesHasExplicit = true;
        seriesPlan = null;
        seriesConflict = true;
      }
    }
  } else if (hasSessWin) {
    seriesHasExplicit = sessMeta.hasField;
    seriesPlan = sessMeta.plan;
  } else if (hasWeekWin) {
    seriesHasExplicit = weekMeta.hasField;
    seriesPlan = weekMeta.plan;
  }

  // 최상위 plan_type과 창별 최신 plan_type을 대조(충돌 시 Fail-Closed)
  let planType = null;
  let hasExplicitPlanField = false;
  let planTypeConflict = false;
  if (topConflict || seriesConflict) {
    planType = null;
    hasExplicitPlanField = true;
    planTypeConflict = true;
  } else if (topHasField && seriesHasExplicit) {
    hasExplicitPlanField = true;
    if (topPlan && seriesPlan && topPlan === seriesPlan) {
      planType = topPlan;
    } else if (topPlan === null && seriesPlan === null) {
      planType = null;
    } else {
      planType = null;
      planTypeConflict = true;
    }
  } else if (seriesHasExplicit) {
    hasExplicitPlanField = true;
    planType = seriesPlan;
  } else if (topHasField) {
    hasExplicitPlanField = true;
    planType = topPlan;
  }

  if (!sessionPt && !weeklyPt && !planType && !hasExplicitPlanField) {
    return empty;
  }
  return {
    found: Boolean(sessionPt || weeklyPt || planType || hasExplicitPlanField),
    primary: sessionPt?.window || null,
    secondary: weeklyPt?.window || null,
    primaryObservedMs: sessObsMs,
    secondaryObservedMs: weekObsMs,
    planType,
    hasExplicitPlanField,
    planTypeConflict,
    warning: null,
  };
}

/**
 * 로컬 Codex 세션 JSONL 윈도우와 Orca 사용량 기록 윈도우 중 유효·최신 소스를 선택한다.
 * - 한쪽만 `resetTime <= asOfMs`로 만료된 경우 만료되지 않은(활성) 소스를 우선한다.
 * - 둘 다 활성이거나 둘 다 만료된 경우 `observedAtMs`가 더 최신인 소스를 우선한다(동률 시 Orca 우선 — 공유자 사용분 반영).
 *
 * @param {any} sessionWin
 * @param {number | null} sessionObsMs
 * @param {any} orcaWin
 * @param {number | null} orcaObsMs
 * @param {number} asOfMs
 * @returns {{ window: any, source: "codex_session" | "orca_usage_readings" | null, observedAtMs: number | null, supersededSession: boolean }}
 */
function pickFresherCodexWindow(sessionWin, sessionObsMs, orcaWin, orcaObsMs, asOfMs) {
  if (!sessionWin && !orcaWin) {
    return { window: null, source: null, observedAtMs: null, supersededSession: false };
  }
  if (!sessionWin) {
    return { window: orcaWin, source: "orca_usage_readings", observedAtMs: orcaObsMs, supersededSession: true };
  }
  if (!orcaWin) {
    return {
      window: { ...sessionWin, source: "codex_session" },
      source: "codex_session",
      observedAtMs: sessionObsMs,
      supersededSession: false,
    };
  }

  const sMs = Number.isFinite(sessionObsMs) ? /** @type {number} */ (sessionObsMs) : -Infinity;
  const oMs = Number.isFinite(orcaObsMs) ? /** @type {number} */ (orcaObsMs) : -Infinity;
  // 최신 시점 표본 자체가 손상(invalid: true)된 경우 과거 정상 창으로 부활시키지 않는다(Fail-Closed).
  if (orcaWin.invalid === true && oMs >= sMs) {
    return {
      window: orcaWin,
      source: "orca_usage_readings",
      observedAtMs: orcaObsMs,
      supersededSession: oMs > sMs,
    };
  }
  if (sessionWin.invalid === true && sMs > oMs) {
    return {
      window: { ...sessionWin, source: "codex_session" },
      source: "codex_session",
      observedAtMs: sessionObsMs,
      supersededSession: false,
    };
  }

  const sessExpired = isResetTimeElapsed(sessionWin.resetTime, asOfMs);
  const orcaExpired = isResetTimeElapsed(orcaWin.resetTime, asOfMs);
  if (sessExpired && !orcaExpired) {
    return { window: orcaWin, source: "orca_usage_readings", observedAtMs: orcaObsMs, supersededSession: true };
  }
  if (!sessExpired && orcaExpired) {
    return {
      window: { ...sessionWin, source: "codex_session" },
      source: "codex_session",
      observedAtMs: sessionObsMs,
      supersededSession: false,
    };
  }

  if (oMs >= sMs) {
    return {
      window: orcaWin,
      source: "orca_usage_readings",
      observedAtMs: orcaObsMs,
      supersededSession: oMs > sMs,
    };
  }
  return {
    window: { ...sessionWin, source: "codex_session" },
    source: "codex_session",
    observedAtMs: sessionObsMs,
    supersededSession: false,
  };
}

/**
 * 로컬 `<home>/.codex/sessions/*.jsonl`과 Orca `<home>/.config/orca/orca-usage-readings.json`을
 * 윈도우별(5h/weekly) 최신·유효 소스로 병합해 반환한다.
 *
 * @param {string} homeReal
 * @param {number} [asOfMs]
 * @returns {{ found: boolean, quota: any, planType: string | null, warning: string | null, warnings: string[] }}
 */
export function readCodexLatestRateLimits(homeReal, asOfMs = Date.now()) {
  const sessRes = readCodexSessionRateLimits(homeReal);
  const orcaRes = readOrcaCodexUsageReadings(homeReal);

  /** @type {string[]} */
  const warnings = [];
  if (sessRes.warning) warnings.push(sessRes.warning);
  if (orcaRes.warning) warnings.push(orcaRes.warning);

  if (!sessRes.found && !orcaRes.found) {
    return { found: false, quota: null, planType: null, warning: warnings[0] || null, warnings };
  }

  const sq = sessRes.quota || null;
  const rawSessObs = sq?.observedAt ? Date.parse(sq.observedAt) : NaN;
  const sessionObsMs = Number.isFinite(rawSessObs) ? rawSessObs : null;

  const pickedPrimary = pickFresherCodexWindow(
    sq?.primary || null,
    sessionObsMs,
    orcaRes.primary,
    orcaRes.primaryObservedMs,
    asOfMs
  );
  const pickedSecondary = pickFresherCodexWindow(
    sq?.secondary || null,
    sessionObsMs,
    orcaRes.secondary,
    orcaRes.secondaryObservedMs,
    asOfMs
  );

  // 과거 세션의 rateLimitReachedType이 더 최신 Orca 활성 윈도우로 대체된 경우 허위 영구 차단을 방지한다.
  let rateLimitReachedType = sq?.rateLimitReachedType ?? null;
  if (rateLimitReachedType && orcaRes.found) {
    const reachedLower = String(rateLimitReachedType).toLowerCase();
    const mentionsPrimary = /(?:^|[_-])(primary|5h|hourly|short)(?:$|[_-])/.test(reachedLower);
    const mentionsSecondary = /(?:^|[_-])(secondary|weekly|7d|week)(?:$|[_-])/.test(reachedLower);
    const primaryReplacedFresh =
      pickedPrimary.supersededSession &&
      pickedPrimary.window &&
      !isResetTimeElapsed(pickedPrimary.window.resetTime, asOfMs);
    const secondaryReplacedFresh =
      pickedSecondary.supersededSession &&
      pickedSecondary.window &&
      !isResetTimeElapsed(pickedSecondary.window.resetTime, asOfMs);
    if (mentionsPrimary && !mentionsSecondary && primaryReplacedFresh) {
      rateLimitReachedType = null;
    } else if (mentionsSecondary && !mentionsPrimary && secondaryReplacedFresh) {
      rateLimitReachedType = null;
    } else if (primaryReplacedFresh && secondaryReplacedFresh) {
      rateLimitReachedType = null;
    } else if (
      !mentionsPrimary &&
      !mentionsSecondary &&
      primaryReplacedFresh &&
      (!sq?.secondary || isResetTimeElapsed(sq.secondary.resetTime, asOfMs))
    ) {
      rateLimitReachedType = null;
    }
  }

  const candidateObs = [sessionObsMs, pickedPrimary.observedAtMs, pickedSecondary.observedAtMs].filter(
    (v) => typeof v === "number" && Number.isFinite(v)
  );
  const latestObsMs = candidateObs.length > 0 ? Math.max(...candidateObs) : null;

  const orcaObsCandidates = [orcaRes.primaryObservedMs, orcaRes.secondaryObservedMs].filter(
    (v) => typeof v === "number" && Number.isFinite(v)
  );
  const orcaObsMs = orcaObsCandidates.length > 0 ? Math.max(...orcaObsCandidates) : null;
  const sessPlan = typeof sessRes.planType === "string" && sessRes.planType.trim() ? sessRes.planType.trim().toLowerCase() : null;
  const orcaPlan = typeof orcaRes.planType === "string" && orcaRes.planType.trim() ? orcaRes.planType.trim().toLowerCase() : null;

  // 최신 시점 관측 소스 우선 결정 (최신 소스의 planType이 null이면 과거 소스의 Pro 등 이전 등급 승계 금지 · 시각 미비교/충돌 시 Fail-Closed)
  /** @type {string | null} */
  let effectivePlanType = null;
  /** @type {string | null} */
  let planTypeSource = null;

  if (sessRes.found && !orcaRes.found) {
    effectivePlanType = sessPlan;
    planTypeSource = sessPlan ? "codex_session" : "latest_source_plan_unknown";
  } else if (orcaRes.found && !sessRes.found) {
    if (orcaRes.planTypeConflict) {
      effectivePlanType = null;
      planTypeSource = "plan_type_conflict";
      warnings.push("Orca 사용량 기록 내부의 요금제(창별/최상위)가 충돌해 Fail-Closed 차단했습니다.");
    } else {
      effectivePlanType = orcaPlan;
      planTypeSource = orcaPlan ? "orca_usage_readings" : "latest_source_plan_unknown";
    }
  } else if (sessRes.found && orcaRes.found) {
    const bothTimed =
      typeof sessionObsMs === "number" &&
      Number.isFinite(sessionObsMs) &&
      typeof orcaObsMs === "number" &&
      Number.isFinite(orcaObsMs);

    if (!bothTimed) {
      // 관측 시각 비교 불가: 두 소스가 동일한 유효 planType에 합의할 때만 인정하고, 누락·충돌 시 Fail-Closed
      if (orcaRes.planTypeConflict) {
        effectivePlanType = null;
        planTypeSource = "plan_type_conflict";
        warnings.push("Orca 사용량 기록 내부 요금제가 충돌해 Fail-Closed 차단했습니다.");
      } else if (sessPlan && orcaPlan && sessPlan === orcaPlan) {
        effectivePlanType = sessPlan;
        planTypeSource = "codex_session";
      } else if (sessPlan && orcaPlan && sessPlan !== orcaPlan) {
        effectivePlanType = null;
        planTypeSource = "plan_type_conflict";
        warnings.push(
          `codex 세션(${sessPlan})과 Orca 기록(${orcaPlan})의 관측 시각을 비교할 수 없고 요금제가 충돌해 Fail-Closed 차단했습니다.`
        );
      } else {
        effectivePlanType = null;
        planTypeSource = "plan_type_timestamp_unverified";
        warnings.push(
          "codex 세션과 Orca 기록의 관측 시각을 비교할 수 없고 한쪽 요금제가 미확인이어서 이전 등급 승계를 차단했습니다(Fail-Closed)."
        );
      }
    } else if (sessionObsMs > orcaObsMs) {
      // Codex 세션이 최신: 세션 planType이 null이면 오래된 Orca Pro 등으로 절대 폴백하지 않음
      if (sessPlan) {
        effectivePlanType = sessPlan;
        planTypeSource = "codex_session";
      } else {
        effectivePlanType = null;
        planTypeSource = "latest_source_plan_unknown";
        if (orcaPlan) {
          warnings.push(
            `최신 codex 세션에 plan_type이 없어 오래된 Orca 기록(${orcaPlan}) 승계를 차단했습니다(Fail-Closed).`
          );
        }
      }
    } else if (orcaObsMs > sessionObsMs) {
      // Orca 기록이 최신
      if (orcaRes.planTypeConflict) {
        effectivePlanType = null;
        planTypeSource = "plan_type_conflict";
        warnings.push("최신 Orca 사용량 기록 내부 요금제가 충돌해 Fail-Closed 차단했습니다.");
      } else if (orcaPlan) {
        effectivePlanType = orcaPlan;
        planTypeSource = "orca_usage_readings";
      } else if (orcaRes.hasExplicitPlanField) {
        // 최신 Orca 기록이 plan_type: null을 명시한 경우 오래된 세션 등급 승계 금지
        effectivePlanType = null;
        planTypeSource = "latest_source_plan_unknown";
        if (sessPlan) {
          warnings.push(
            `최신 Orca 기록의 plan_type이 null이어서 오래된 codex 세션(${sessPlan}) 승계를 차단했습니다(Fail-Closed).`
          );
        }
      } else if (sessPlan === "pro") {
        // Orca 기록에 plan_type 필드가 없더라도 최신 확인 없이 오래된 세션의 Pro(xhigh) 권한을 승계하지 않음
        effectivePlanType = null;
        planTypeSource = "latest_source_plan_unknown";
        warnings.push(
          "최신 Orca 기록에 plan_type이 없어 오래된 codex 세션의 pro 등급 승계를 차단했습니다(Fail-Closed)."
        );
      } else {
        // Orca 네이티브 스키마(plan_type 필드 미포함)에서 비-Pro(예: plus/free) 직전 세션 등급만 제한 보존
        effectivePlanType = sessPlan;
        planTypeSource = sessPlan ? "codex_session" : "latest_source_plan_unknown";
      }
    } else {
      // 관측 시각 동률(sessionObsMs === orcaObsMs)
      if (orcaRes.planTypeConflict) {
        effectivePlanType = null;
        planTypeSource = "plan_type_conflict";
        warnings.push("동일 시점 Orca 사용량 기록 내부 요금제가 충돌해 Fail-Closed 차단했습니다.");
      } else if (sessPlan && orcaPlan) {
        if (sessPlan === orcaPlan) {
          effectivePlanType = sessPlan;
          planTypeSource = "codex_session";
        } else {
          effectivePlanType = null;
          planTypeSource = "plan_type_conflict";
          warnings.push(
            `동일 시점 codex 세션(${sessPlan})과 Orca 기록(${orcaPlan})의 요금제가 충돌해 Fail-Closed 차단했습니다.`
          );
        }
      } else if (!sessPlan && orcaPlan) {
        // 세션에 plan_type이 비어 있는 상태에서 동률 Orca 등급으로 권한 상향 금지
        effectivePlanType = null;
        planTypeSource = "latest_source_plan_unknown";
        warnings.push(
          `동일 시점 codex 세션의 plan_type이 null이어서 Orca 기록(${orcaPlan}) 승계를 차단했습니다(Fail-Closed).`
        );
      } else if (sessPlan && orcaRes.hasExplicitPlanField && !orcaPlan) {
        effectivePlanType = null;
        planTypeSource = "latest_source_plan_unknown";
        warnings.push(
          `동일 시점 Orca 기록의 plan_type이 null이어서 codex 세션(${sessPlan}) 승계를 차단했습니다(Fail-Closed).`
        );
      } else if (sessPlan === "pro" && !orcaPlan) {
        effectivePlanType = null;
        planTypeSource = "latest_source_plan_unknown";
        warnings.push(
          "동일 시점 Orca 기록에 plan_type 확인이 없어 pro 등급 승계를 차단했습니다(Fail-Closed)."
        );
      } else {
        effectivePlanType = sessPlan;
        planTypeSource = sessPlan ? "codex_session" : "latest_source_plan_unknown";
      }
    }
  }

  const mergedQuota = {
    observedAt: latestObsMs !== null ? new Date(latestObsMs).toISOString() : sq?.observedAt ?? null,
    limitId: sq?.limitId ?? null,
    primary: pickedPrimary.window,
    secondary: pickedSecondary.window,
    planType: effectivePlanType,
    planTypeSource,
    rateLimitReachedType,
    spendControlReached: sq?.spendControlReached === true,
    sources: {
      primary: pickedPrimary.source,
      secondary: pickedSecondary.source,
    },
  };

  return {
    found: true,
    quota: mergedQuota,
    planType: effectivePlanType,
    planTypeSource,
    warning: warnings[0] || null,
    warnings,
  };
}

/**
 * `codex login status` 및 로컬 비비밀 설정/세션·Orca 사용량·계정 메타를 수집한다.
 * @param {string} homeReal
 * @param {Function | null | undefined} runner
 * @param {number} [asOfMs]
 * @param {{ codexPlanType?: string | null } | null} [accountMeta]
 */
function collectCodexProvider(homeReal, runner, asOfMs = Date.now(), accountMeta = null) {
  const probe = runWhitelistedProbe("codex:login:status", runner);
  const combined = `${probe.stdout}\n${probe.stderr}`.trim();
  const isChatGptOAuth = /logged\s+in\s+using\s+chatgpt/i.test(combined);
  const isApiKey = /api\s*key/i.test(combined);
  const oauthEligible = probe.ok && isChatGptOAuth && !isApiKey;

  let configMeta = { model: null, modelReasoningEffort: null, modelContextWindow: null };
  const cfgRead = safeReadHomeRelativeFile(homeReal, [".codex", "config.toml"], MAX_STATE_FILE_BYTES);
  if (cfgRead.ok && cfgRead.text !== null) {
    configMeta = parseCodexConfigTomlSafe(cfgRead.text);
  }

  const rateResult = readCodexLatestRateLimits(homeReal, asOfMs);
  const UNRESOLVED_LIVE_PLAN_SOURCES = new Set([
    "plan_type_conflict",
    "latest_source_plan_unknown",
    "plan_type_timestamp_unverified",
  ]);
  const livePlanUnresolved =
    Boolean(rateResult.found) &&
    !rateResult.planType &&
    UNRESOLVED_LIVE_PLAN_SOURCES.has(String(rateResult.planTypeSource || ""));

  // 병합 단계에서 이미 충돌·최신 미확인으로 판정된 경우 accountMeta(plan=pro 등)으로 절대 폴백하지 않는다(Fail-Closed).
  const detectedPlanTier = livePlanUnresolved
    ? null
    : rateResult.planType || accountMeta?.codexPlanType || null;
  const models = [];
  if (oauthEligible) {
    const primaryModel = configMeta.model || "gpt-6.3-astra";
    for (const m of [primaryModel, "gpt-6.3-astra", "gpt-6.2-sol", "gpt-5.4", "gpt-5.3-codex"]) {
      if (m && !models.includes(m)) models.push(m);
    }
  }

  /** @type {string[]} */
  const warnings = [];
  if (!probe.ok && probe.errorCode) {
    warnings.push(`codex probe failed: ${probe.errorCode}`);
  }
  if (cfgRead.reason && cfgRead.reason !== "NOT_FOUND") {
    warnings.push(`codex config warning: ${cfgRead.reason}`);
  }
  if (Array.isArray(rateResult.warnings) && rateResult.warnings.length > 0) {
    warnings.push(...rateResult.warnings);
  } else if (rateResult.warning) {
    warnings.push(rateResult.warning);
  }

  const quota = rateResult.quota
    ? {
        ...rateResult.quota,
        planType: livePlanUnresolved
          ? null
          : rateResult.quota.planType || accountMeta?.codexPlanType || null,
        planTypeSource: livePlanUnresolved
          ? rateResult.planTypeSource
          : rateResult.quota.planTypeSource || (accountMeta?.codexPlanType ? "orca_account_list" : null),
      }
    : null;

  return {
    provider: {
      provider: "codex",
      oauthEligible,
      authMethod: oauthEligible ? "chatgpt_oauth" : isApiKey ? "api_key_excluded" : "not_logged_in",
      detectedPlanTier,
      ...(livePlanUnresolved
        ? {
            livePlanObservedMissing: true,
            livePlanUnresolvedSource: rateResult.planTypeSource,
          }
        : {}),
      configuredModel: configMeta.model,
      configuredReasoningEffort: configMeta.modelReasoningEffort,
      configuredContextWindow: configMeta.modelContextWindow,
      family: "openai",
      models,
      quota,
    },
    excludedNonOauthCount: isApiKey ? 1 : 0,
    excludedProviderNames: isApiKey ? ["codex:api_key"] : [],
    warnings,
  };
}

/**
 * `opencode auth list`의 Credentials/Environment 섹션을 분리 파싱한다.
 * @param {string} stdout
 */
function parseOpencodeAuthList(stdout) {
  /** @type {Array<{ name: string, prefix: string, authType: string }>} */
  const oauthProviders = [];
  /** @type {string[]} */
  const excludedProviders = [];
  let section = "unknown";

  for (const rawLine of String(stdout ?? "").split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (/Credentials\b/i.test(trimmed)) {
      section = "credentials";
      continue;
    }
    if (/Environment\b/i.test(trimmed)) {
      section = "environment";
      continue;
    }
    const bulletMatch = /^●\s+(.+)$/.exec(trimmed);
    if (!bulletMatch) continue;
    const body = bulletMatch[1].trim();
    if (section === "environment") {
      excludedProviders.push(`env:${redactText(body)}`);
      continue;
    }
    const tokens = body.split(/\s+/);
    if (tokens.length >= 2) {
      const authType = tokens[tokens.length - 1].toLowerCase();
      const name = tokens.slice(0, -1).join(" ");
      const prefix = name.toLowerCase().replace(/\s+/g, "-");
      if (authType === "oauth") {
        oauthProviders.push({ name: redactText(name), prefix, authType: "oauth" });
      } else {
        excludedProviders.push(`${prefix}:${authType}`);
      }
    } else if (body) {
      excludedProviders.push(redactText(body));
    }
  }

  return { oauthProviders, excludedProviders };
}

/**
 * `opencode models` 출력에서 OAuth 공급자 접두사 모델만 채택하고 비OAuth/무료 프리셋은 제외한다.
 * @param {string} stdout
 * @param {Set<string>} allowedPrefixes
 */
function parseOpencodeModels(stdout, allowedPrefixes) {
  /** @type {Record<string, string[]>} */
  const modelsByPrefix = {};
  const excludedPrefixSet = new Set();
  let excludedModelCount = 0;

  for (const rawLine of String(stdout ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("[")) continue;
    const slashIdx = line.indexOf("/");
    if (slashIdx <= 0) continue;
    const prefix = line.slice(0, slashIdx).trim().toLowerCase();
    const modelId = line.trim();
    if (!prefix || !modelId || /\s/.test(modelId)) continue;

    if (allowedPrefixes.has(prefix)) {
      if (!modelsByPrefix[prefix]) modelsByPrefix[prefix] = [];
      if (!modelsByPrefix[prefix].includes(modelId)) {
        modelsByPrefix[prefix].push(modelId);
      }
    } else {
      excludedPrefixSet.add(prefix);
      excludedModelCount += 1;
    }
  }

  return {
    modelsByPrefix,
    excludedProviderPrefixes: [...excludedPrefixSet].sort(cmpStr),
    excludedModelCount,
  };
}

/**
 * `opencode` OAuth 공급자 및 검증된 모델만 수집한다.
 * @param {Function | null | undefined} runner
 */
function collectOpencodeProvider(runner) {
  const authProbe = runWhitelistedProbe("opencode:auth:list", runner);
  const modelsProbe = runWhitelistedProbe("opencode:models", runner);
  const warnings = [];
  if (!authProbe.ok && authProbe.errorCode) {
    warnings.push(`opencode auth probe failed: ${authProbe.errorCode}`);
  }
  if (!modelsProbe.ok && modelsProbe.errorCode) {
    warnings.push(`opencode models probe failed: ${modelsProbe.errorCode}`);
  }

  const parsedAuth = authProbe.ok
    ? parseOpencodeAuthList(authProbe.stdout)
    : { oauthProviders: [], excludedProviders: [] };
  const allowedPrefixes = new Set(parsedAuth.oauthProviders.map((p) => p.prefix));
  const parsedModels = modelsProbe.ok
    ? parseOpencodeModels(modelsProbe.stdout, allowedPrefixes)
    : { modelsByPrefix: {}, excludedProviderPrefixes: [], excludedModelCount: 0 };

  const oauthModels = Object.keys(parsedModels.modelsByPrefix)
    .sort(cmpStr)
    .flatMap((prefix) => parsedModels.modelsByPrefix[prefix]);

  return {
    provider: {
      provider: "opencode",
      oauthEligible: parsedAuth.oauthProviders.length > 0,
      authMethod: parsedAuth.oauthProviders.length > 0 ? "oauth" : "none",
      detectedPlanTier: null,
      oauthProviderSlugs: parsedAuth.oauthProviders.map((p) => p.prefix).sort(cmpStr),
      modelsByPrefix: parsedModels.modelsByPrefix,
      models: oauthModels,
    },
    excludedNonOauthCount: parsedAuth.excludedProviders.length + parsedModels.excludedModelCount,
    excludedProviderPrefixes: parsedModels.excludedProviderPrefixes,
    excludedCredentialSources: parsedAuth.excludedProviders,
    warnings,
  };
}

/**
 * `antigravity` 모델 카탈로그·할당량·계정 메타를 수집한다.
 * @param {Function | null | undefined} runner
 */
function collectAntigravityProvider(runner) {
  const modelsProbe = runWhitelistedProbe("agy:models", runner);
  const usageProbe = runWhitelistedProbe("agy:usage", runner);
  const accountProbe = runWhitelistedProbe("orca:account:list", runner);
  const warnings = [];

  if (!modelsProbe.ok && modelsProbe.errorCode) {
    warnings.push(`agy models probe failed: ${modelsProbe.errorCode}`);
  }
  if (!usageProbe.ok && usageProbe.errorCode) {
    warnings.push(`agy usage probe failed: ${usageProbe.errorCode}`);
  }
  if (!accountProbe.ok && accountProbe.errorCode) {
    warnings.push(`orca account list probe failed: ${accountProbe.errorCode}`);
  }

  const parsedModels = modelsProbe.ok
    ? parseAgyModels(modelsProbe.stdout)
    : { models: [], catalogByFamily: { google: [], anthropic: [], openai: [] } };

  const parsedUsage = usageProbe.ok
    ? parseAgyUsageJson(usageProbe.stdout)
    : { ok: false, buckets: null, warning: null };
  if (parsedUsage.warning) warnings.push(parsedUsage.warning);

  const accountMeta = accountProbe.ok
    ? parseOrcaAccountList(accountProbe.stdout)
    : { managedAccountCount: 0, hasActiveAccount: false };

  if (accountMeta.managedAccountCount > 1) {
    warnings.push(
      `Antigravity 관리 계정이 ${accountMeta.managedAccountCount}개이며 현재 활성 계정 기준으로만 조회합니다(임의 계정 전환 금지).`
    );
  }

  const oauthEligible =
    accountMeta.hasActiveAccount ||
    parsedModels.models.length > 0 ||
    Boolean(parsedUsage.ok && parsedUsage.buckets);

  return {
    provider: {
      provider: "antigravity",
      oauthEligible,
      authMethod: "antigravity_oauth",
      detectedPlanTier: null,
      managedAccountCount: accountMeta.managedAccountCount,
      hasActiveAccount: accountMeta.hasActiveAccount,
      models: parsedModels.models,
      catalogByFamily: parsedModels.catalogByFamily,
      quota: parsedUsage.buckets,
    },
    accountMeta,
    warnings,
  };
}

/**
 * `claude` OAuth 상태·요금제·모델 카탈로그를 수집한다.
 * @param {number} asOfMs
 * @param {Function | null | undefined} runner
 */
function collectClaudeProvider(asOfMs, runner) {
  const probe = runWhitelistedProbe("claude:auth:status", runner);
  const warnings = [];
  if (!probe.ok && probe.errorCode) {
    warnings.push(`claude auth probe failed: ${probe.errorCode}`);
  }
  const parsed = probe.ok
    ? parseClaudeAuthStatus(probe.stdout, asOfMs)
    : {
        ok: false,
        oauthEligible: false,
        loggedIn: false,
        authMethod: null,
        detectedPlanTier: null,
        loginExpiresAt: null,
        expired: false,
        warning: null,
      };
  if (parsed.warning) warnings.push(parsed.warning);

  return {
    provider: {
      provider: "claude",
      oauthEligible: parsed.oauthEligible,
      loggedIn: parsed.loggedIn,
      authMethod: parsed.authMethod,
      detectedPlanTier: parsed.detectedPlanTier,
      loginExpiresAt: parsed.loginExpiresAt,
      expired: parsed.expired,
      family: "anthropic",
      models: parsed.oauthEligible ? ["claude-opus-5-5", "claude-sonnet-5-5"] : [],
    },
    excludedNonOauthCount: parsed.loggedIn && !parsed.oauthEligible ? 1 : 0,
    warnings,
  };
}

/**
 * 각 공급자의 `effectivePlanTier`와 미확인 요금제 목록(`missingPlanTiers`)을 산출한다.
 * @param {Record<string, any>} providers
 * @param {Record<string, string>} manualPlanOverrides
 * @returns {string[]}
 */
function computeEffectivePlansAndMissing(providers, manualPlanOverrides) {
  /** @type {string[]} */
  const missingPlanTiers = [];
  for (const name of [...VALID_PROVIDERS].sort(cmpStr)) {
    const p = providers[name];
    if (!p || typeof p !== "object") continue;
    const override = manualPlanOverrides[name] || null;
    const liveQuotaPlan =
      name === "codex" && typeof p.quota?.planType === "string" && p.quota.planType.trim()
        ? p.quota.planType.trim().toLowerCase()
        : null;
    const detected = typeof p.detectedPlanTier === "string" && p.detectedPlanTier.trim() ? p.detectedPlanTier.trim() : null;
    let effective = null;
    let planTierSource = "unknown";
    const unresolvedSources = new Set([
      "plan_type_conflict",
      "latest_source_plan_unknown",
      "plan_type_timestamp_unverified",
      "live_quota_plan_unknown",
    ]);
    const unresolvedSource =
      unresolvedSources.has(String(p.livePlanUnresolvedSource || ""))
        ? String(p.livePlanUnresolvedSource)
        : unresolvedSources.has(String(p.quota?.planTypeSource || ""))
          ? String(p.quota.planTypeSource)
          : null;
    if (name === "codex" && liveQuotaPlan) {
      // Codex는 실시간 관측된 quota.planType이 수동 설정·구 캐시보다 항상 최우선이다(권한 상향 차단).
      effective = liveQuotaPlan;
      planTierSource = "live_quota_observed";
    } else if (name === "codex" && (p.livePlanObservedMissing === true || unresolvedSource)) {
      // 신규 관측에 plan_type이 null/충돌/미확인인 경우 과거 detectedPlanTier·수동 오버라이드 승계를 금지한다(Fail-Closed).
      effective = null;
      planTierSource = unresolvedSource || "live_quota_plan_unknown";
    } else if (name === "codex" && detected) {
      effective = detected.toLowerCase();
      planTierSource = "cli_detected";
    } else {
      effective = override || detected || null;
      planTierSource = override ? "manual_override" : detected ? "cli_detected" : "unknown";
    }
    p.effectivePlanTier = effective;
    p.planTierSource = planTierSource;
    if (p.oauthEligible === true && !effective) {
      missingPlanTiers.push(name);
    }
  }
  return missingPlanTiers;
}

/**
 * 공급자별 5시간·주간 잔여율 표시 문자열을 생성한다.
 * @param {string} name
 * @param {any} p
 * @returns {{ h5: string, wk: string }}
 */
function formatProviderQuotaCells(name, p) {
  let h5 = "-";
  let wk = "-";
  if (name === "antigravity" && p?.quota) {
    const g5 = p.quota["gemini-5h"];
    const gw = p.quota["gemini-weekly"];
    const p3w = p.quota["3p-weekly"];
    h5 = g5?.remainingFraction != null ? `Gemini ${Math.round(g5.remainingFraction * 100)}%` : "-";
    wk = `Gemini ${gw?.remainingFraction != null ? `${Math.round(gw.remainingFraction * 100)}%` : "-"} / 3P ${
      p3w?.remainingFraction != null ? `${Math.round(p3w.remainingFraction * 100)}%` : "-"
    }`;
  } else if (name === "codex" && p?.quota) {
    h5 = p.quota.primary?.remainingFraction != null ? `${Math.round(p.quota.primary.remainingFraction * 100)}%` : "-";
    wk = p.quota.secondary?.remainingFraction != null ? `${Math.round(p.quota.secondary.remainingFraction * 100)}%` : "-";
  }
  return { h5, wk };
}

/**
 * 공급자별 Markdown 요약 표 행 배열을 생성한다.
 * @param {Record<string, any>} providers
 * @param {Record<string, string>} policies
 * @param {Array<{ provider: string, reason: string, until: string }> | null} activeCooldowns
 * @returns {string[]}
 */
function buildProviderMarkdownTable(providers, policies, activeCooldowns = null) {
  const includeCooldown = Array.isArray(activeCooldowns);
  const activeByProvider = new Map();
  if (includeCooldown) {
    for (const cd of activeCooldowns) {
      activeByProvider.set(cd.provider, `${cd.reason} (~${cd.until})`);
    }
  }
  const lines = includeCooldown
    ? [
        "| 공급자 | 정책 | OAuth 적격 | 요금제 | 5시간 잔여 | 주간 잔여 | 활성 쿨다운 |",
        "| --- | --- | --- | --- | --- | --- | --- |",
      ]
    : [
        "| 공급자 | 정책 | OAuth 적격 | 요금제 | 5시간 잔여 | 주간 잔여 |",
        "| --- | --- | --- | --- | --- | --- |",
      ];
  for (const name of ["antigravity", "claude", "codex", "opencode"]) {
    const p = providers?.[name] || {};
    const policy = policies?.[name] || DEFAULT_ADVISOR_POLICY.providers[name];
    const plan = p.effectivePlanTier || "미확인";
    const { h5, wk } = formatProviderQuotaCells(name, p);
    const cols = [name, policy, p.oauthEligible ? "예" : "아니오", plan, h5, wk];
    if (includeCooldown) {
      cols.push(activeByProvider.get(name) || "없음");
    }
    lines.push(`| ${cols.join(" | ")} |`);
  }
  return lines;
}

/**
 * 유한 숫자를 반환하고 `null`/`undefined`/빈 문자열/불리언/NaN은 `null`로 반환한다.
 * (`Number(null) === 0` 오변환 방지)
 * @param {unknown} raw
 * @returns {number | null}
 */
function finiteNumberOrNull(raw) {
  if (raw === null || raw === undefined || raw === "" || typeof raw === "boolean") return null;
  const num = Number(raw);
  return Number.isFinite(num) ? num : null;
}

/**
 * 숫자를 소수점 4자리로 반올림한다.
 * @param {number} num
 * @returns {number}
 */
function round4(num) {
  return Math.round(num * 10000) / 10000;
}

/**
 * 숫자를 소수점 6자리로 반올림한다.
 * @param {number} num
 * @returns {number}
 */
function round6(num) {
  return Math.round(num * 1000000) / 1000000;
}

/**
 * `[0, 1]` 비율 지표(또는 `0~100` 백분율)를 `0..1` 범위로 정규화한다.
 * @param {unknown} raw
 * @returns {number | null}
 */
function normalizeRatioMetric(raw) {
  const num = finiteNumberOrNull(raw);
  if (num === null || num < 0) return null;
  const ratio = num > 1 && num <= 100 ? num / 100 : num;
  return round6(Math.max(0, Math.min(1, ratio)));
}

/**
 * 3:1(입력 3 : 출력 1) 1M 토큰 혼합 단가를 계산한다.
 * @param {number | null} inputPrice
 * @param {number | null} outputPrice
 * @returns {number | null}
 */
function computeBlendedPrice1m(inputPrice, outputPrice) {
  if (
    inputPrice === null ||
    outputPrice === null ||
    !Number.isFinite(inputPrice) ||
    !Number.isFinite(outputPrice) ||
    inputPrice < 0 ||
    outputPrice < 0
  ) {
    return null;
  }
  return round4((3 * inputPrice + outputPrice) / 4);
}

/**
 * 모델 ID가 2-Phase Orchestrator 래퍼 모델(`gemini-pro-orchestrator*`)인지 판별한다.
 * @param {unknown} modelId
 * @returns {boolean}
 */
function isOrchestratorModel(modelId) {
  if (typeof modelId !== "string") return false;
  const raw = modelId.trim().toLowerCase();
  if (!raw) return false;
  const slashIdx = raw.indexOf("/");
  const stripped = slashIdx >= 0 ? raw.slice(slashIdx + 1) : raw;
  return /^gemini-pro-orchestrator(?:$|-)/.test(stripped) || stripped.includes("orchestrator");
}

/**
 * 슬러그 비교를 위해 트림·소문자화 및 점(`.`)→하이픈(`-`) 정규화를 수행한다.
 * @param {unknown} raw
 * @returns {string}
 */
function normalizeModelSlug(raw) {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/\./g, "-");
}

/**
 * Artificial Analysis 카탈로그 항목의 `suffix`/`shortName`/`name`에서 정규화된 effort 토큰을 추출한다.
 * 예: `"High, Default Fallback"` -> `"high"`, `"Claude Sonnet 5.5 (high)"` -> `"high"`.
 *
 * @param {{ effort?: unknown, suffix?: unknown, shortName?: unknown, name?: unknown }} entry
 * @returns {string | null}
 */
function extractAaCatalogEffort(entry) {
  if (typeof entry?.effort === "string") {
    const direct = entry.effort.trim().toLowerCase();
    if (KNOWN_AA_EFFORTS.has(direct)) return direct;
  }
  if (typeof entry?.suffix === "string" && entry.suffix.trim()) {
    const parts = entry.suffix
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    if (parts.length > 0 && KNOWN_AA_EFFORTS.has(parts[0])) {
      return parts[0];
    }
    for (const part of parts) {
      if (KNOWN_AA_EFFORTS.has(part)) return part;
    }
  }
  for (const label of [entry?.shortName, entry?.name]) {
    if (typeof label !== "string") continue;
    const parenMatch = /\(([^()]+)\)\s*$/.exec(label.trim());
    if (!parenMatch) continue;
    const innerParts = parenMatch[1]
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
    for (const part of innerParts) {
      if (KNOWN_AA_EFFORTS.has(part)) return part;
    }
  }
  return null;
}

/**
 * 요청 대상 URL이 허용된 `https://artificialanalysis.ai` 단일 호스트인지 SSRF 방지 검증한다.
 * @param {unknown} rawUrl
 * @returns {URL}
 */
function assertAllowedArtificialAnalysisUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl ?? ""));
  } catch {
    throw makeError("SSRF_URL_FORBIDDEN", "Artificial Analysis URL 형식이 유효하지 않습니다.");
  }
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== AA_ALLOWED_HOST ||
    parsed.port !== "" ||
    parsed.username !== "" ||
    parsed.password !== ""
  ) {
    throw makeError(
      "SSRF_URL_FORBIDDEN",
      `허용되지 않은 외부 URL 요청이 차단되었습니다(허용 호스트: https://${AA_ALLOWED_HOST}).`
    );
  }
  return parsed;
}

/**
 * 문자열 내 API 키 원문과 토큰/PII 패턴을 모두 제거한다.
 * @param {unknown} text
 * @param {string | null | undefined} secret
 * @returns {string}
 */
function scrubSecretFromText(text, secret) {
  let out = String(text ?? "");
  if (typeof secret === "string" && secret.trim().length >= 4) {
    out = out.split(secret.trim()).join("[REDACTED_API_KEY]");
  }
  return redactText(out);
}

/**
 * HTTP 응답 본문을 최대 바이트 상한(`maxBytes`) 이내에서 스트림/버퍼 단위로 안전하게 읽는다.
 * @param {any} res
 * @param {number} maxBytes
 * @returns {Promise<string>}
 */
async function readResponseTextWithCap(res, maxBytes) {
  const rawCl = res?.headers?.get?.("content-length");
  if (rawCl !== null && rawCl !== undefined && String(rawCl).trim() !== "") {
    const contentLength = Number(rawCl);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      try {
        await res?.body?.cancel?.();
      } catch {
        // 스트림 취소 실패 무시
      }
      throw makeError("RESPONSE_TOO_LARGE", `응답 Content-Length가 허용 상한(${maxBytes}B)을 초과했습니다.`);
    }
  }

  if (res?.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    /** @type {Uint8Array[]} */
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            try {
              await reader.cancel();
            } catch {
              // 스트림 취소 실패 무시
            }
            throw makeError("RESPONSE_TOO_LARGE", `응답 스트림 크기가 허용 상한(${maxBytes}B)을 초과했습니다.`);
          }
          chunks.push(value);
        }
      }
    } finally {
      try {
        reader.releaseLock?.();
      } catch {
        // 락 해제 실패 무시
      }
    }
    return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8");
  }

  if (typeof res?.arrayBuffer === "function") {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw makeError("RESPONSE_TOO_LARGE", `응답 본문 크기가 허용 상한(${maxBytes}B)을 초과했습니다.`);
    }
    return Buffer.from(ab).toString("utf8");
  }

  if (typeof res?.text === "function") {
    const text = String(await res.text());
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw makeError("RESPONSE_TOO_LARGE", `응답 텍스트 크기가 허용 상한(${maxBytes}B)을 초과했습니다.`);
    }
    return text;
  }

  throw makeError("INVALID_HTTP_RESPONSE", "응답 본문을 읽을 수 없습니다.");
}

/**
 * 리다이렉트 도메인 이탈·타임아웃·응답 크기 상한을 강제해 Artificial Analysis HTTPS 요청을 수행한다.
 * @param {string} rawUrl
 * @param {{ fetchFn: Function, headers?: Record<string, string>, timeoutMs: number, maxBytes: number }} opts
 * @returns {Promise<{ status: number, ok: boolean, url: string, text: string }>}
 */
async function fetchSafeArtificialAnalysis(rawUrl, opts) {
  let currentUrl = assertAllowedArtificialAnalysisUrl(rawUrl).toString();
  let currentHeaders = opts.headers ? { ...opts.headers } : {};

  for (let hop = 0; hop <= AA_MAX_REDIRECTS; hop += 1) {
    assertAllowedArtificialAnalysisUrl(currentUrl);
    const res = await opts.fetchFn(currentUrl, {
      method: "GET",
      headers: currentHeaders,
      redirect: "manual",
      signal: AbortSignal.timeout(opts.timeoutMs),
    });

    if (!res || typeof res !== "object") {
      throw makeError("EMPTY_HTTP_RESPONSE", "HTTP 응답 객체가 비어 있습니다.");
    }
    if (typeof res.url === "string" && res.url.trim()) {
      assertAllowedArtificialAnalysisUrl(res.url);
    }

    const status = Number(res.status ?? 0);
    if (status >= 300 && status < 400) {
      const loc = res?.headers?.get?.("location");
      try {
        await res?.body?.cancel?.();
      } catch {
        // 리다이렉트 본문 취소 무시
      }
      if (!loc || typeof loc !== "string" || !loc.trim()) {
        throw makeError("SSRF_REDIRECT_FORBIDDEN", "리다이렉트 Location 헤더가 누락되어 차단되었습니다.");
      }
      let nextParsed;
      try {
        nextParsed = new URL(loc.trim(), currentUrl);
      } catch {
        throw makeError("SSRF_REDIRECT_FORBIDDEN", "잘못된 리다이렉트 URL이 차단되었습니다.");
      }
      try {
        assertAllowedArtificialAnalysisUrl(nextParsed.toString());
      } catch {
        throw makeError("SSRF_REDIRECT_FORBIDDEN", "허용 호스트 외부로의 리다이렉트가 차단되었습니다.");
      }
      if (hop === AA_MAX_REDIRECTS) {
        throw makeError("TOO_MANY_REDIRECTS", "리다이렉트 횟수가 허용 상한을 초과했습니다.");
      }
      if (!nextParsed.pathname.startsWith("/api/v2/")) {
        delete currentHeaders["x-api-key"];
      }
      currentUrl = nextParsed.toString();
      continue;
    }

    const text = await readResponseTextWithCap(res, opts.maxBytes);
    const ok = typeof res.ok === "boolean" ? res.ok : status >= 200 && status < 300;
    return {
      status,
      ok,
      url: typeof res.url === "string" && res.url.trim() ? res.url : currentUrl,
      text,
    };
  }

  throw makeError("TOO_MANY_REDIRECTS", "리다이렉트 처리 상한을 초과했습니다.");
}

/**
 * 문자열 내 Next.js RSC 청크(`self.__next_f.push([1,"..."])`)를 선형 시간(`O(n)`)으로 추출·디코드한다.
 * @param {string} html
 * @returns {string[]}
 */
function extractNextRscChunksLinear(html) {
  /** @type {string[]} */
  const chunks = [];
  const marker = "self.__next_f.push(";
  let pos = 0;

  while (pos < html.length) {
    const start = html.indexOf(marker, pos);
    if (start === -1) break;
    let cursor = start + marker.length;

    while (cursor < html.length && /\s/.test(html[cursor])) cursor += 1;
    if (html[cursor] !== "[") {
      pos = cursor + 1;
      continue;
    }
    cursor += 1;
    while (cursor < html.length && /\s/.test(html[cursor])) cursor += 1;
    if (html[cursor] !== "1") {
      pos = cursor + 1;
      continue;
    }
    cursor += 1;
    while (cursor < html.length && /\s/.test(html[cursor])) cursor += 1;
    if (html[cursor] !== ",") {
      pos = cursor + 1;
      continue;
    }
    cursor += 1;
    while (cursor < html.length && /\s/.test(html[cursor])) cursor += 1;
    if (html[cursor] !== '"') {
      pos = cursor + 1;
      continue;
    }

    const strStart = cursor;
    cursor += 1;
    let escaped = false;
    let strEnd = -1;
    while (cursor < html.length) {
      const ch = html[cursor];
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        strEnd = cursor;
        break;
      }
      cursor += 1;
    }
    if (strEnd === -1) break;

    let closeCursor = strEnd + 1;
    while (closeCursor < html.length && /\s/.test(html[closeCursor])) closeCursor += 1;
    if (html[closeCursor] !== "]") {
      pos = strEnd + 1;
      continue;
    }
    closeCursor += 1;
    while (closeCursor < html.length && /\s/.test(html[closeCursor])) closeCursor += 1;
    if (html[closeCursor] !== ")") {
      pos = strEnd + 1;
      continue;
    }

    try {
      const decoded = JSON.parse(html.slice(strStart, strEnd + 1));
      if (typeof decoded === "string") {
        chunks.push(decoded);
      }
    } catch {
      // 손상된 단일 청크는 건너뛰고 다음 청크 탐색
    }
    pos = closeCursor + 1;
  }

  return chunks;
}

/**
 * 결합된 RSC 페이로드 문자열에서 괄호 균형(`[`/`]`)을 추적해 JSON 배열 끝 인덱스를 찾는다.
 * @param {string} text
 * @param {number} startIdx
 * @returns {number}
 */
function findBalancedJsonArrayEnd(text, startIdx) {
  let depth = 0;
  let inStr = false;
  let escaped = false;
  for (let i = startIdx; i < text.length; i += 1) {
    const ch = text[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '"') {
      inStr = true;
    } else if (ch === "[") {
      depth += 1;
    } else if (ch === "]") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

/**
 * Artificial Analysis 원시 모델 객체를 내부 표준 카탈로그 엔트리로 정규화한다.
 * @param {any} raw
 * @param {"api_v2" | "public_leaderboard"} sourceKind
 * @param {string} fetchedAt
 * @returns {any | null}
 */
function normalizeAaCatalogEntry(raw, sourceKind, fetchedAt) {
  if (!raw || typeof raw !== "object") return null;

  const rawReleaseSlug =
    typeof raw.release?.slug === "string" && raw.release.slug.trim()
      ? raw.release.slug.trim()
      : typeof raw.slug === "string" && raw.slug.trim()
        ? raw.slug.trim()
        : null;
  if (!rawReleaseSlug) return null;

  const normalizedRawSlug = normalizeModelSlug(rawReleaseSlug);
  let releaseSlug = normalizedRawSlug;
  let effort = extractAaCatalogEffort(raw);

  // API v2 등 단일 slug 끝에 effort 접미사가 붙은 경우 base releaseSlug·effort 분리
  if (sourceKind === "api_v2" && !raw.release?.slug) {
    const effortTail = /^(.*?)-(max|xhigh|high|medium|low|persistent)$/.exec(normalizedRawSlug);
    if (effortTail && effortTail[1]) {
      if (!effort) effort = effortTail[2];
      releaseSlug = effortTail[1];
    }
  }

  const evals = raw.evaluations && typeof raw.evaluations === "object" ? raw.evaluations : {};
  const scores = raw.scores && typeof raw.scores === "object" ? raw.scores : {};
  const pricing = raw.pricing && typeof raw.pricing === "object" ? raw.pricing : {};

  const intelligenceIndex = finiteNumberOrNull(
    raw.intelligenceIndex ??
      evals.artificial_analysis_intelligence_index ??
      evals.intelligence_index ??
      evals.intelligenceIndex
  );
  const terminalBench41 = normalizeRatioMetric(
    scores["terminalbench-4-1"] ??
      evals["terminalbench-4-1"] ??
      evals.terminalbench_4_1 ??
      evals.terminal_bench_4_1
  );
  const frontierCode2 = normalizeRatioMetric(
    scores["frontiercode-2-0"] ??
      evals["frontiercode-2-0"] ??
      evals.frontiercode_2_0 ??
      evals.frontier_code_2_0
  );
  const nonHallucination = normalizeRatioMetric(
    scores["omniscience-non-hallucination"] ??
      evals["omniscience-non-hallucination"] ??
      evals.omniscience_non_hallucination ??
      evals.non_hallucination
  );
  const longContextReasoning = normalizeRatioMetric(
    scores["artificial-analysis-long-context-reasoning"] ??
      evals["artificial-analysis-long-context-reasoning"] ??
      evals.artificial_analysis_long_context_reasoning ??
      evals.long_context_reasoning
  );
  const contextWindowTokens = finiteNumberOrNull(
    raw.contextWindowTokens ?? raw.context_window_tokens
  );
  const price1mInputTokens = finiteNumberOrNull(
    raw.price1mInputTokens ?? pricing.price_1m_input_tokens ?? pricing.price1mInputTokens
  );
  const price1mOutputTokens = finiteNumberOrNull(
    raw.price1mOutputTokens ?? pricing.price_1m_output_tokens ?? pricing.price1mOutputTokens
  );
  const blendedPrice1m = computeBlendedPrice1m(price1mInputTokens, price1mOutputTokens);

  const name = typeof raw.name === "string" && raw.name.trim() ? redactText(raw.name.trim()) : releaseSlug;
  const shortName =
    typeof raw.shortName === "string" && raw.shortName.trim()
      ? redactText(raw.shortName.trim())
      : typeof raw.short_name === "string" && raw.short_name.trim()
        ? redactText(raw.short_name.trim())
        : name;
  const suffix = typeof raw.suffix === "string" && raw.suffix.trim() ? redactText(raw.suffix.trim()) : null;
  const modelCreatorName =
    typeof raw.modelCreatorName === "string" && raw.modelCreatorName.trim()
      ? redactText(raw.modelCreatorName.trim())
      : typeof raw.model_creator?.name === "string" && raw.model_creator.name.trim()
        ? redactText(raw.model_creator.name.trim())
        : null;

  return {
    id: raw.id != null ? String(raw.id) : `${releaseSlug}${effort ? `:${effort}` : ""}`,
    releaseSlug,
    name,
    shortName,
    suffix,
    effort,
    modelCreatorName,
    intelligenceIndex,
    terminalBench41,
    frontierCode2,
    nonHallucination,
    longContextReasoning,
    contextWindowTokens,
    price1mInputTokens,
    price1mOutputTokens,
    blendedPrice1m,
    sourceUrl: `${ARTIFICIAL_ANALYSIS_URLS.modelBase}/${releaseSlug}`,
    sourceKind,
    fetchedAt,
  };
}

/**
 * Artificial Analysis 공개 리더보드 HTML(`self.__next_f.push`)에서 모델 카탈로그 배열을 파싱·정규화한다.
 *
 * @param {string} html
 * @param {{ fetchedAt?: string }} [options]
 * @returns {Array<any>}
 */
export function parseArtificialAnalysisLeaderboardHtml(html, options = {}) {
  if (typeof html !== "string" || !html.trim()) {
    throw makeError("AA_INVALID_HTML", "Artificial Analysis 리더보드 HTML 문자열이 비어 있습니다.");
  }
  const fetchedAt = sanitizeIsoOrNull(options.fetchedAt) || new Date().toISOString();
  const chunks = extractNextRscChunksLinear(html);
  if (chunks.length === 0) {
    throw makeError("AA_RSC_CHUNKS_NOT_FOUND", "리더보드 HTML에서 Next.js RSC 청크를 찾지 못했습니다.");
  }
  const combined = chunks.join("");

  let pos = 0;
  while (pos < combined.length) {
    const idx = combined.indexOf('[{"id":"', pos);
    if (idx === -1) break;
    const end = findBalancedJsonArrayEnd(combined, idx);
    if (end !== -1) {
      const slice = combined.slice(idx, end);
      if (slice.includes('"release":{"slug":') && slice.includes('"intelligenceIndex"')) {
        try {
          const parsed = JSON.parse(slice);
          if (Array.isArray(parsed) && parsed.length > 0) {
            const entries = [];
            for (const item of parsed) {
              const normalized = normalizeAaCatalogEntry(item, "public_leaderboard", fetchedAt);
              if (normalized) entries.push(normalized);
            }
            if (entries.length > 0) {
              return entries;
            }
          }
        } catch {
          // 잘못된 후보 배열은 건너뛰고 다음 후보 탐색
        }
      }
    }
    pos = idx + 1;
  }

  throw makeError(
    "AA_LEADERBOARD_ARRAY_NOT_FOUND",
    "리더보드 RSC 페이로드에서 유효한 모델 배열을 찾지 못했습니다."
  );
}

/**
 * 기존 `profile.json`에서 유효한 Artificial Analysis 모델별 스냅샷 맵을 추출한다.
 * @param {any} cachedProfile
 * @returns {Record<string, Record<string, any>> | null}
 */
function extractCachedAaSnapshots(cachedProfile) {
  if (!cachedProfile || typeof cachedProfile !== "object") return null;
  const providers = cachedProfile.providers;
  if (!providers || typeof providers !== "object") return null;

  /** @type {Record<string, Record<string, any>>} */
  const byProvider = {};
  let totalMatched = 0;
  for (const pName of VALID_PROVIDERS) {
    const pObj = providers[pName];
    if (!pObj || typeof pObj !== "object") continue;
    /** @type {Record<string, any>} */
    const modelMap = {};
    if (pObj.artificialAnalysis && typeof pObj.artificialAnalysis === "object") {
      for (const [modelId, snap] of Object.entries(pObj.artificialAnalysis)) {
        if (snap && typeof snap === "object" && snap.matched === true) {
          modelMap[modelId] = { ...structuredClone(snap), sourceKind: "cached_snapshot" };
          totalMatched += 1;
        }
      }
    }
    if (pName === "antigravity" && Array.isArray(pObj.models)) {
      for (const m of pObj.models) {
        if (
          m &&
          typeof m === "object" &&
          typeof m.id === "string" &&
          !modelMap[m.id] &&
          m.artificialAnalysis?.matched === true
        ) {
          modelMap[m.id] = { ...structuredClone(m.artificialAnalysis), sourceKind: "cached_snapshot" };
          totalMatched += 1;
        }
      }
    }
    if (Object.keys(modelMap).length > 0) {
      byProvider[pName] = modelMap;
    }
  }
  const hasValidSource =
    cachedProfile.benchmarkSource &&
    typeof cachedProfile.benchmarkSource === "object" &&
    cachedProfile.benchmarkSource.mode !== "static_fallback";
  return totalMatched > 0 || hasValidSource ? byProvider : null;
}

/**
 * 3단계 우선순위(공식 Data API v2 -> 공개 리더보드 스냅샷 -> Fail-Open 캐시/정적 폴백)로
 * Artificial Analysis 벤치마크 카탈로그를 수집한다.
 *
 * @param {{
 *   fetchFn?: Function,
 *   apiKey?: string,
 *   skipBenchmarks?: boolean,
 *   offline?: boolean,
 *   cachedProfile?: any,
 *   asOf?: string,
 *   timeoutMs?: number,
 *   maxBytes?: number,
 *   apiUrl?: string,
 *   leaderboardUrl?: string,
 * }} [options]
 * @returns {Promise<{
 *   ok: boolean,
 *   mode: "api_v2" | "public_leaderboard" | "cached_snapshot" | "static_fallback",
 *   fetchedAt: string | null,
 *   catalog: Array<any>,
 *   cachedSnapshots: Record<string, Record<string, any>> | null,
 *   benchmarkSource: {
 *     provider: string,
 *     homepage: string,
 *     leaderboardUrl: string,
 *     apiUrl: string,
 *     mode: string,
 *     fetchedAt: string | null,
 *     totalCatalogModels: number,
 *     matchedLocalModels: number,
 *     warnings: string[],
 *   }
 * }>}
 */
export async function fetchArtificialAnalysisBenchmarks(options = {}) {
  const apiUrl = options.apiUrl || ARTIFICIAL_ANALYSIS_URLS.apiModels;
  const leaderboardUrl = options.leaderboardUrl || ARTIFICIAL_ANALYSIS_URLS.leaderboardModels;
  assertAllowedArtificialAnalysisUrl(apiUrl);
  assertAllowedArtificialAnalysisUrl(leaderboardUrl);

  const asOfIso = options.asOf
    ? parseStrictIsoWithTz(options.asOf, "--as-of").iso
    : new Date().toISOString();
  const timeoutMs =
    Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
      ? Number(options.timeoutMs)
      : AA_DEFAULT_TIMEOUT_MS;
  const maxBytes =
    Number.isFinite(Number(options.maxBytes)) && Number(options.maxBytes) > 0
      ? Number(options.maxBytes)
      : AA_DEFAULT_MAX_BYTES;
  const fetchFn = typeof options.fetchFn === "function" ? options.fetchFn : globalThis.fetch;
  const rawApiKey =
    options.skipBenchmarks || options.offline
      ? null
      : options.apiKey === ""
        ? null
        : (options.apiKey ?? process.env.ARTIFICIAL_ANALYSIS_API_KEY);
  const apiKey = typeof rawApiKey === "string" && rawApiKey.trim() ? rawApiKey.trim() : null;

  /** @type {string[]} */
  const warnings = [];

  const buildFallbackResult = (reasonMsg) => {
    if (reasonMsg) warnings.push(scrubSecretFromText(reasonMsg, apiKey));
    const cachedSnapshots = extractCachedAaSnapshots(options.cachedProfile);
    if (cachedSnapshots) {
      const prev = options.cachedProfile?.benchmarkSource || {};
      const fetchedAt = sanitizeIsoOrNull(prev.fetchedAt) || null;
      const totalCatalogModels =
        finiteNumberOrNull(prev.totalCatalogModels) !== null
          ? Math.max(0, Math.trunc(Number(prev.totalCatalogModels)))
          : 0;
      const matchedLocalModels = Object.values(cachedSnapshots).reduce(
        (sum, mMap) => sum + Object.keys(mMap).length,
        0
      );
      return redactDeep({
        ok: true,
        mode: "cached_snapshot",
        fetchedAt,
        catalog: [],
        cachedSnapshots,
        benchmarkSource: {
          provider: "Artificial Analysis",
          homepage: ARTIFICIAL_ANALYSIS_URLS.homepage,
          leaderboardUrl: ARTIFICIAL_ANALYSIS_URLS.leaderboardModels,
          apiUrl: ARTIFICIAL_ANALYSIS_URLS.apiModels,
          mode: "cached_snapshot",
          fetchedAt,
          totalCatalogModels,
          matchedLocalModels,
          warnings,
        },
      });
    }
    return redactDeep({
      ok: true,
      mode: "static_fallback",
      fetchedAt: null,
      catalog: [],
      cachedSnapshots: null,
      benchmarkSource: {
        provider: "Artificial Analysis",
        homepage: ARTIFICIAL_ANALYSIS_URLS.homepage,
        leaderboardUrl: ARTIFICIAL_ANALYSIS_URLS.leaderboardModels,
        apiUrl: ARTIFICIAL_ANALYSIS_URLS.apiModels,
        mode: "static_fallback",
        fetchedAt: null,
        totalCatalogModels: 0,
        matchedLocalModels: 0,
        warnings,
      },
    });
  };

  if (options.skipBenchmarks || options.offline) {
    return buildFallbackResult("벤치마크 외부 조회를 생략했습니다(--skip-benchmarks/--offline).");
  }
  if (typeof fetchFn !== "function") {
    return buildFallbackResult("fetch API를 사용할 수 없어 폴백합니다.");
  }

  // 1순위: 공식 Data API v2 (API 키가 있을 때만 시도)
  if (apiKey) {
    try {
      /** @type {Array<any>} */
      const catalog = [];
      for (let page = 1; page <= AA_MAX_API_PAGES; page += 1) {
        const pageUrl = new URL(apiUrl);
        pageUrl.searchParams.set("page", String(page));
        pageUrl.searchParams.set("page_size", String(AA_API_PAGE_SIZE));
        const res = await fetchSafeArtificialAnalysis(pageUrl.toString(), {
          fetchFn,
          headers: {
            "x-api-key": apiKey,
            accept: "application/json",
          },
          timeoutMs,
          maxBytes,
        });
        if (!res.ok) {
          throw makeError("AA_API_HTTP_ERROR", `API v2 HTTP ${res.status} 응답`);
        }
        let parsed;
        try {
          parsed = JSON.parse(res.text);
        } catch {
          throw makeError("AA_API_JSON_ERROR", "API v2 JSON 파싱 실패");
        }
        const rows = Array.isArray(parsed?.data) ? parsed.data : [];
        if (rows.length === 0) break;
        for (const item of rows) {
          const normalized = normalizeAaCatalogEntry(item, "api_v2", asOfIso);
          if (normalized) catalog.push(normalized);
        }
        const pagination = parsed?.pagination;
        const hasMore =
          pagination && typeof pagination.has_more === "boolean"
            ? pagination.has_more
            : pagination && Number.isFinite(Number(pagination.total_pages))
              ? page < Number(pagination.total_pages)
              : false;
        if (!hasMore) break;
      }
      if (catalog.length === 0) {
        throw makeError("AA_API_EMPTY", "API v2 응답에 모델 데이터가 없습니다.");
      }
      return redactDeep({
        ok: true,
        mode: "api_v2",
        fetchedAt: asOfIso,
        catalog,
        cachedSnapshots: null,
        benchmarkSource: {
          provider: "Artificial Analysis",
          homepage: ARTIFICIAL_ANALYSIS_URLS.homepage,
          leaderboardUrl: ARTIFICIAL_ANALYSIS_URLS.leaderboardModels,
          apiUrl: ARTIFICIAL_ANALYSIS_URLS.apiModels,
          mode: "api_v2",
          fetchedAt: asOfIso,
          totalCatalogModels: catalog.length,
          matchedLocalModels: 0,
          warnings,
        },
      });
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? String(err.code) : "AA_API_FAIL";
      const msg = err instanceof Error ? err.message : String(err);
      warnings.push(
        scrubSecretFromText(
          `Artificial Analysis API v2 조회 실패(${code})로 공개 리더보드 폴백: ${msg}`,
          apiKey
        )
      );
    }
  }

  // 2순위: 공개 리더보드 스냅샷
  try {
    const res = await fetchSafeArtificialAnalysis(leaderboardUrl, {
      fetchFn,
      headers: {
        accept: "text/html,application/xhtml+xml",
      },
      timeoutMs,
      maxBytes,
    });
    if (!res.ok) {
      throw makeError("AA_LEADERBOARD_HTTP_ERROR", `공개 리더보드 HTTP ${res.status} 응답`);
    }
    const catalog = parseArtificialAnalysisLeaderboardHtml(res.text, { fetchedAt: asOfIso });
    return redactDeep({
      ok: true,
      mode: "public_leaderboard",
      fetchedAt: asOfIso,
      catalog,
      cachedSnapshots: null,
      benchmarkSource: {
        provider: "Artificial Analysis",
        homepage: ARTIFICIAL_ANALYSIS_URLS.homepage,
        leaderboardUrl: ARTIFICIAL_ANALYSIS_URLS.leaderboardModels,
        apiUrl: ARTIFICIAL_ANALYSIS_URLS.apiModels,
        mode: "public_leaderboard",
        fetchedAt: asOfIso,
        totalCatalogModels: catalog.length,
        matchedLocalModels: 0,
        warnings,
      },
    });
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String(err.code) : "AA_LB_FAIL";
    const msg = err instanceof Error ? err.message : String(err);
    return buildFallbackResult(`Artificial Analysis 공개 리더보드 조회 실패(${code}): ${msg}`);
  }
}

/**
 * 로컬 OAuth 모델 ID를 정규화해 Artificial Analysis 카탈로그 엔트리와 매칭한다.
 * `gemini-pro-orchestrator*` 2-Phase 래퍼 모델은 평가 풀에서 제외한다.
 *
 * @param {string} localModelId
 * @param {Array<any> | { catalog?: Array<any>, models?: Array<any> }} aaCatalog
 * @param {{ preferredEffort?: string | null, sourceKind?: string, fetchedAt?: string | null }} [options]
 * @returns {any}
 */
export function matchArtificialAnalysisModel(localModelId, aaCatalog, options = {}) {
  if (isOrchestratorModel(localModelId)) {
    return {
      matched: false,
      wrapperModel: true,
      excludedFromAdvisoryPool: true,
      reason: "2-Phase Orchestrator wrapper excluded from review/consult pool",
    };
  }
  if (typeof localModelId !== "string" || !localModelId.trim()) {
    return {
      matched: false,
      wrapperModel: false,
      excludedFromAdvisoryPool: false,
      reason: "invalid_model_id",
    };
  }

  const catalog = Array.isArray(aaCatalog)
    ? aaCatalog
    : Array.isArray(aaCatalog?.catalog)
      ? aaCatalog.catalog
      : Array.isArray(aaCatalog?.models)
        ? aaCatalog.models
        : [];
  if (catalog.length === 0) {
    return {
      matched: false,
      wrapperModel: false,
      excludedFromAdvisoryPool: false,
      reason: "empty_catalog",
    };
  }

  const raw = localModelId.trim();
  const slashIdx = raw.indexOf("/");
  const withoutPrefix = slashIdx >= 0 ? raw.slice(slashIdx + 1) : raw;
  const fullSlug = normalizeModelSlug(withoutPrefix);
  const effortMatch = /^(.*?)-(max|xhigh|high|medium|low|persistent)$/.exec(fullSlug);

  let baseSlug = effortMatch && effortMatch[1] ? effortMatch[1] : fullSlug;
  let localEffort = effortMatch && effortMatch[1] ? effortMatch[2] : null;

  /** @param {string} slug */
  const findByReleaseSlug = (slug) =>
    catalog.filter((entry) => {
      if (!entry || typeof entry !== "object") return false;
      const entrySlug = normalizeModelSlug(
        entry.releaseSlug ?? entry.release?.slug ?? entry.slug ?? ""
      );
      return entrySlug === slug;
    });

  let candidates = findByReleaseSlug(baseSlug);
  if (candidates.length === 0 && fullSlug !== baseSlug) {
    candidates = findByReleaseSlug(fullSlug);
    if (candidates.length > 0) {
      baseSlug = fullSlug;
      localEffort = null;
    }
  }
  if (candidates.length === 0) {
    return {
      matched: false,
      wrapperModel: false,
      excludedFromAdvisoryPool: false,
      reason: "no_matching_release_slug",
    };
  }

  const preferredRaw =
    typeof options.preferredEffort === "string" ? options.preferredEffort.trim().toLowerCase() : null;
  const preferredEffort = preferredRaw && KNOWN_AA_EFFORTS.has(preferredRaw) ? preferredRaw : null;

  /** @type {Array<string | null>} */
  const priorityList = [];
  const pushPriority = (eff) => {
    if (!priorityList.includes(eff)) priorityList.push(eff);
  };
  if (localEffort) {
    pushPriority(localEffort);
    pushPriority(null);
    for (const e of DEFAULT_AA_EFFORT_PRIORITY) pushPriority(e);
  } else {
    if (preferredEffort) pushPriority(preferredEffort);
    for (const e of DEFAULT_AA_EFFORT_PRIORITY) pushPriority(e);
  }

  const scoredCandidates = candidates.map((entry) => {
    const effort = extractAaCatalogEffort(entry);
    const pIdx = priorityList.indexOf(effort);
    const ii = finiteNumberOrNull(
      entry.intelligenceIndex ?? entry.evaluations?.artificial_analysis_intelligence_index
    );
    const isNonReasoning =
      typeof entry.suffix === "string" && entry.suffix.toLowerCase().includes("non-reasoning");
    return {
      entry,
      effort,
      effortRank: pIdx >= 0 ? pIdx : priorityList.length + 1,
      hasIi: ii !== null ? 0 : 1,
      reasoningRank: isNonReasoning ? 1 : 0,
      ii: ii ?? -1,
    };
  });

  scoredCandidates.sort(
    (a, b) =>
      a.effortRank - b.effortRank ||
      a.hasIi - b.hasIi ||
      a.reasoningRank - b.reasoningRank ||
      b.ii - a.ii ||
      cmpStr(a.entry.id, b.entry.id)
  );

  const chosen = scoredCandidates[0].entry;
  const chosenEffort = scoredCandidates[0].effort;
  const releaseSlug = normalizeModelSlug(
    chosen.releaseSlug ?? chosen.release?.slug ?? chosen.slug ?? baseSlug
  );
  const price1mInputTokens = finiteNumberOrNull(
    chosen.price1mInputTokens ?? chosen.pricing?.price_1m_input_tokens
  );
  const price1mOutputTokens = finiteNumberOrNull(
    chosen.price1mOutputTokens ?? chosen.pricing?.price_1m_output_tokens
  );
  const blendedPrice1m =
    finiteNumberOrNull(chosen.blendedPrice1m) ??
    computeBlendedPrice1m(price1mInputTokens, price1mOutputTokens);

  const terminalBench41 = normalizeRatioMetric(
    chosen.terminalBench41 ??
      chosen.scores?.["terminalbench-4-1"] ??
      chosen.evaluations?.terminalbench_4_1
  );
  const frontierCode2 = normalizeRatioMetric(
    chosen.frontierCode2 ??
      chosen.scores?.["frontiercode-2-0"] ??
      chosen.evaluations?.frontiercode_2_0
  );
  const nonHallucination = normalizeRatioMetric(
    chosen.nonHallucination ??
      chosen.scores?.["omniscience-non-hallucination"] ??
      chosen.evaluations?.omniscience_non_hallucination
  );
  const longContextReasoning = normalizeRatioMetric(
    chosen.longContextReasoning ??
      chosen.scores?.["artificial-analysis-long-context-reasoning"] ??
      chosen.evaluations?.artificial_analysis_long_context_reasoning
  );

  return {
    matched: true,
    aaId: chosen.id != null ? String(chosen.id) : null,
    releaseSlug,
    shortName:
      typeof chosen.shortName === "string" && chosen.shortName.trim()
        ? redactText(chosen.shortName.trim())
        : typeof chosen.name === "string" && chosen.name.trim()
          ? redactText(chosen.name.trim())
          : releaseSlug,
    effort: chosenEffort,
    sourceUrl: `${ARTIFICIAL_ANALYSIS_URLS.modelBase}/${releaseSlug}`,
    sourceKind: options.sourceKind || chosen.sourceKind || "public_leaderboard",
    fetchedAt: options.fetchedAt ?? chosen.fetchedAt ?? null,
    intelligenceIndex: finiteNumberOrNull(
      chosen.intelligenceIndex ?? chosen.evaluations?.artificial_analysis_intelligence_index
    ),
    terminalBench41,
    frontierCode2,
    nonHallucination,
    longContextReasoning,
    contextWindowTokens: finiteNumberOrNull(
      chosen.contextWindowTokens ?? chosen.context_window_tokens
    ),
    price1mInputTokens,
    price1mOutputTokens,
    blendedPrice1m,
  };
}

/**
 * Artificial Analysis 지표(`aaMetrics`)로부터 작업별(`pr_review`, `decision_panel`, `design_consult`)
 * 결측치 정규화 품질 점수(`aaQualityScore`)와 3:1 단가 효율 점수(`aaEfficiencyScore`)를 계산한다.
 *
 * @param {any} aaMetrics
 * @param {{ task?: "pr_review" | "decision_panel" | "design_consult", weights?: Record<string, number> }} [options]
 * @returns {any}
 */
export function computeArtificialAnalysisTaskScores(aaMetrics, options = {}) {
  const metrics = aaMetrics && typeof aaMetrics === "object" ? aaMetrics : {};
  const blendedPrice1m =
    finiteNumberOrNull(metrics.blendedPrice1m) ??
    computeBlendedPrice1m(
      finiteNumberOrNull(metrics.price1mInputTokens),
      finiteNumberOrNull(metrics.price1mOutputTokens)
    );

  /** @type {Record<string, number | null>} */
  const metricValues = {
    intelligenceIndex: finiteNumberOrNull(metrics.intelligenceIndex),
    frontierCode2:
      metrics.frontierCode2 !== undefined && metrics.frontierCode2 !== null
        ? normalizeRatioMetric(metrics.frontierCode2)
        : null,
    terminalBench41:
      metrics.terminalBench41 !== undefined && metrics.terminalBench41 !== null
        ? normalizeRatioMetric(metrics.terminalBench41)
        : null,
    nonHallucination:
      metrics.nonHallucination !== undefined && metrics.nonHallucination !== null
        ? normalizeRatioMetric(metrics.nonHallucination)
        : null,
  };
  if (metricValues.frontierCode2 !== null) metricValues.frontierCode2 *= 100;
  if (metricValues.terminalBench41 !== null) metricValues.terminalBench41 *= 100;
  if (metricValues.nonHallucination !== null) metricValues.nonHallucination *= 100;

  /**
   * @param {Record<string, number>} taskWeights
   */
  const scoreSingleTask = (taskWeights) => {
    /** @type {string[]} */
    const usedMetrics = [];
    /** @type {Record<string, number>} */
    const rawAvailableWeights = {};
    let weightSum = 0;
    let weightedSum = 0;

    for (const [metricName, weight] of Object.entries(taskWeights)) {
      const val = metricValues[metricName];
      const w = finiteNumberOrNull(weight);
      if (val === null || w === null || w <= 0) continue;
      usedMetrics.push(metricName);
      rawAvailableWeights[metricName] = w;
      weightSum += w;
      weightedSum += val * w;
    }

    if (usedMetrics.length === 0 || weightSum <= 0) {
      return {
        hasAaScore: false,
        aaQualityScore: null,
        aaEfficiencyScore: null,
        blendedPrice1m,
        usedMetrics: [],
        normalizedWeights: {},
      };
    }

    /** @type {Record<string, number>} */
    const normalizedWeights = {};
    for (const metricName of usedMetrics) {
      normalizedWeights[metricName] = round6(rawAvailableWeights[metricName] / weightSum);
    }

    const aaQualityScore = round4(weightedSum / weightSum);
    const penalty =
      blendedPrice1m !== null && blendedPrice1m > 0
        ? 12 * Math.log2(Math.max(1, blendedPrice1m / 4))
        : 0;
    const aaEfficiencyScore = round4(aaQualityScore - penalty);

    return {
      hasAaScore: true,
      aaQualityScore,
      aaEfficiencyScore,
      blendedPrice1m,
      usedMetrics,
      normalizedWeights,
    };
  };

  /** @type {Record<string, any>} */
  const byTask = {};
  for (const taskName of ["pr_review", "decision_panel", "design_consult"]) {
    const taskWeights =
      options.task === taskName && options.weights && typeof options.weights === "object"
        ? options.weights
        : DEFAULT_AA_TASK_WEIGHTS[taskName];
    byTask[taskName] = scoreSingleTask(taskWeights);
  }

  if (options.task && VALID_TASKS.has(options.task)) {
    const primary = byTask[options.task];
    return {
      task: options.task,
      hasAaScore: primary.hasAaScore,
      aaQualityScore: primary.aaQualityScore,
      aaEfficiencyScore: primary.aaEfficiencyScore,
      blendedPrice1m: primary.blendedPrice1m,
      usedMetrics: primary.usedMetrics,
      normalizedWeights: primary.normalizedWeights,
      tasks: byTask,
      pr_review: byTask.pr_review,
      decision_panel: byTask.decision_panel,
      design_consult: byTask.design_consult,
    };
  }

  const anyScored = Object.values(byTask).some((t) => t.hasAaScore);
  return {
    hasAaScore: anyScored,
    blendedPrice1m,
    tasks: byTask,
    pr_review: byTask.pr_review,
    decision_panel: byTask.decision_panel,
    design_consult: byTask.design_consult,
  };
}

/**
 * 마크다운 표용 Artificial Analysis 출처 요약 문자열을 생성한다.
 * @param {any} benchmarkSource
 * @returns {string}
 */
function formatBenchmarkSourceLine(benchmarkSource) {
  const bs = benchmarkSource && typeof benchmarkSource === "object" ? benchmarkSource : {};
  const mode = bs.mode || "static_fallback";
  const fetchedAt = bs.fetchedAt || "미수집";
  const total = finiteNumberOrNull(bs.totalCatalogModels) ?? 0;
  const matched = finiteNumberOrNull(bs.matchedLocalModels) ?? 0;
  return `- **출처**: Artificial Analysis (${ARTIFICIAL_ANALYSIS_URLS.homepage}) · 모드 \`${mode}\` · 기준 시각 ${fetchedAt} · 카탈로그 ${total}종 / 로컬 매칭 ${matched}종`;
}

/**
 * 프로파일 내 모델별 Artificial Analysis 지표 마크다운 표 행 배열을 생성한다.
 * @param {Record<string, any>} providers
 * @returns {string[]}
 */
function buildAaModelsMarkdownTable(providers) {
  const fmtNum = (val, digits = 2) => {
    const n = finiteNumberOrNull(val);
    return n === null ? "-" : n.toFixed(digits);
  };
  const fmtPct = (val) => {
    const n = finiteNumberOrNull(val);
    return n === null ? "-" : `${(n * 100).toFixed(1)}%`;
  };
  const fmtPrice = (val) => {
    const n = finiteNumberOrNull(val);
    return n === null ? "-" : `$${n.toFixed(2)}`;
  };

  /** @type {Array<{ provider: string, model: string, aa: any }>} */
  const rows = [];
  for (const pName of ["antigravity", "claude", "codex", "opencode"]) {
    const p = providers?.[pName];
    if (!p || typeof p !== "object") continue;
    const aaMap = p.artificialAnalysis && typeof p.artificialAnalysis === "object" ? p.artificialAnalysis : {};
    const modelIds = Array.isArray(p.models)
      ? p.models.map((m) => (typeof m === "string" ? m : m?.id)).filter(Boolean)
      : [];
    for (const id of modelIds) {
      if (isOrchestratorModel(id)) continue;
      const aa = aaMap[id] || null;
      if (pName === "opencode" && !aa?.matched) continue;
      rows.push({ provider: pName, model: id, aa: aa?.matched ? aa : null });
    }
  }

  if (rows.length === 0) return [];

  const lines = [
    "## 모델별 Artificial Analysis 평가 지표",
    "",
    "| 공급자 | 모델 | AAII | FrontierCode 2.0 | Terminal-Bench 4.1 | 비환각률 | 3:1 단가($/1M) | 출처 URL |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
  ];
  for (const row of rows) {
    const aa = row.aa;
    const urlCell = aa?.sourceUrl ? aa.sourceUrl : "-";
    lines.push(
      `| ${row.provider} | ${row.model} | ${fmtNum(aa?.intelligenceIndex, 2)} | ${fmtPct(aa?.frontierCode2)} | ${fmtPct(aa?.terminalBench41)} | ${fmtPct(aa?.nonHallucination)} | ${fmtPrice(aa?.blendedPrice1m)} | ${urlCell} |`
    );
  }
  return lines;
}

/**
 * 수집 프로파일과 가드레일에 대한 한국어 요약 마크다운을 생성한다.
 * @param {any} profile
 * @returns {string}
 */
function formatCollectedProfileMarkdown(profile) {
  const lines = [
    "# OAuth 모델 프로파일 요약 (`model-advisor`)",
    "",
    formatBenchmarkSourceLine(profile.benchmarkSource),
    `- **수집 시각**: ${profile.collectedAt || "미수집"}`,
    `- **스키마**: \`${profile.schema}\``,
    `- **미확인 요금제 (\`missingPlanTiers\`)**: ${
      profile.missingPlanTiers?.length ? profile.missingPlanTiers.join(", ") : "없음"
    }`,
    `- **제외된 비OAuth 항목**: ${profile.excludedNonOauthSummary?.totalExcludedCount ?? 0}건 (독립 \`gemini\` CLI 미지원·API 종량제 제외)`,
    "",
    ...buildProviderMarkdownTable(profile.providers || {}, profile.policies || {}, null),
  ];
  const aaTable = buildAaModelsMarkdownTable(profile.providers || {});
  if (aaTable.length > 0) {
    lines.push("", ...aaTable);
  }
  lines.push(
    "",
    `- **가드레일**: \`allow3pOpus=${String(profile.guardrails?.allow3pOpus)}\`, \`max3pModel=${profile.guardrails?.max3pModel}\`, \`min3pWeeklyFraction=${profile.guardrails?.min3pWeeklyFraction}\`, \`min3pWeeklyOpusFraction=${profile.guardrails?.min3pWeeklyOpusFraction ?? DEFAULT_ADVISOR_POLICY.guardrails.min3pWeeklyOpusFraction}\`, \`blockOnSubscriptionError=${String(profile.guardrails?.blockOnSubscriptionError)}\`, \`allowCodexAstra=${String(profile.guardrails?.allowCodexAstra ?? false)}\`, \`maxCodexModel=${profile.guardrails?.maxCodexModel ?? DEFAULT_ADVISOR_POLICY.guardrails.maxCodexModel}\`, \`minCodex5hFraction=${profile.guardrails?.minCodex5hFraction ?? DEFAULT_ADVISOR_POLICY.guardrails.minCodex5hFraction}\``
  );
  return `${redactText(lines.join("\n"))}\n`;
}

/**
 * 로컬 OAuth AI 모델·요금제·할당량 및 Artificial Analysis 평가 지표를 수집·분석하여 저장한다(`--dry-run` 시 무저장).
 *
 * @param {{
 *   asOf?: string,
 *   home?: string,
 *   homeDir?: string,
 *   stateDir?: string,
 *   planOverrides?: Record<string, string>,
 *   writeSummary?: boolean,
 *   dryRun?: boolean,
 *   skipBenchmarks?: boolean,
 *   offline?: boolean,
 *   apiKey?: string,
 *   runner?: Function,
 *   fetchFn?: Function,
 *   benchmarkFetcher?: Function,
 * }} [options]
 * @returns {Promise<any>}
 */
export async function collectOAuthProfile(options = {}) {
  const { homeReal } = resolveHomeAndJailRoot(options);
  const asOfInfo = options.asOf
    ? parseStrictIsoWithTz(options.asOf, "--as-of")
    : { iso: new Date().toISOString(), ms: Date.now() };

  // 기존 프로파일이 존재하면 정책·수동 요금제·가드레일·캐시 스냅샷을 보존해 병합
  const existingLoad = loadProfileSafe(options);
  const existingProfile = existingLoad.ok ? existingLoad.profile : null;
  const merged = normalizePolicyConfig(existingProfile);

  if (options.planOverrides && typeof options.planOverrides === "object") {
    for (const [k, v] of Object.entries(options.planOverrides)) {
      const pName = String(k).trim().toLowerCase();
      if (!VALID_PROVIDERS.has(pName)) {
        throw makeError("INVALID_PROVIDER", `지원하지 않는 공급자입니다: ${k}`);
      }
      if (typeof v !== "string" || !v.trim()) {
        throw makeError("INVALID_PLAN_TIER", `요금제 등급이 비어 있습니다: ${k}`);
      }
      merged.manualPlanOverrides[pName] = redactText(v.trim());
    }
  }

  const agyRes = collectAntigravityProvider(options.runner);
  const claudeRes = collectClaudeProvider(asOfInfo.ms, options.runner);
  const codexRes = collectCodexProvider(homeReal, options.runner, asOfInfo.ms, agyRes.accountMeta);
  const opencodeRes = collectOpencodeProvider(options.runner);

  const providers = {
    antigravity: agyRes.provider,
    claude: claudeRes.provider,
    codex: codexRes.provider,
    opencode: opencodeRes.provider,
  };
  const missingPlanTiers = computeEffectivePlansAndMissing(providers, merged.manualPlanOverrides);

  // Artificial Analysis 1회 벤치마크 수집(테스트 시 benchmarkFetcher 또는 fetchFn DI 지원)
  const rawEffectiveApiKey =
    options.skipBenchmarks || options.offline
      ? null
      : options.apiKey === ""
        ? null
        : (options.apiKey ?? process.env.ARTIFICIAL_ANALYSIS_API_KEY);
  const effectiveApiKey =
    typeof rawEffectiveApiKey === "string" && rawEffectiveApiKey.trim()
      ? rawEffectiveApiKey.trim()
      : null;

  const benchmarkRes =
    typeof options.benchmarkFetcher === "function"
      ? await options.benchmarkFetcher({
          asOf: asOfInfo.iso,
          skipBenchmarks: Boolean(options.skipBenchmarks),
          offline: Boolean(options.offline),
          cachedProfile: existingProfile,
          apiKey: effectiveApiKey,
          fetchFn: options.fetchFn,
        })
      : await fetchArtificialAnalysisBenchmarks({
          asOf: asOfInfo.iso,
          skipBenchmarks: Boolean(options.skipBenchmarks),
          offline: Boolean(options.offline),
          cachedProfile: existingProfile,
          apiKey: effectiveApiKey,
          fetchFn: options.fetchFn,
        });

  const aaMode = benchmarkRes?.mode || "static_fallback";
  const aaCatalog = Array.isArray(benchmarkRes?.catalog) ? benchmarkRes.catalog : [];
  const cachedSnapshots =
    benchmarkRes?.cachedSnapshots && typeof benchmarkRes.cachedSnapshots === "object"
      ? benchmarkRes.cachedSnapshots
      : null;

  let matchedLocalModels = 0;

  /**
   * 공급자의 각 모델 ID를 AA 카탈로그 또는 캐시 스냅샷과 매칭한다.
   * @param {string} pName
   * @param {string} modelId
   * @param {string | null} preferredEffort
   */
  const resolveAaForModel = (pName, modelId, preferredEffort) => {
    if (isOrchestratorModel(modelId)) {
      return matchArtificialAnalysisModel(modelId, aaCatalog);
    }
    if (aaCatalog.length > 0) {
      const m = matchArtificialAnalysisModel(modelId, aaCatalog, {
        preferredEffort,
        sourceKind: aaMode,
        fetchedAt: benchmarkRes?.fetchedAt || asOfInfo.iso,
      });
      if (m.matched) matchedLocalModels += 1;
      return m;
    }
    if (aaMode === "cached_snapshot" && cachedSnapshots?.[pName]?.[modelId]) {
      const snap = { ...structuredClone(cachedSnapshots[pName][modelId]), sourceKind: "cached_snapshot" };
      if (snap.matched) matchedLocalModels += 1;
      return snap;
    }
    return null;
  };

  // Antigravity 모델 매칭
  /** @type {Record<string, any>} */
  const agyAaMap = {};
  for (const mObj of providers.antigravity.models || []) {
    const resolved = resolveAaForModel("antigravity", mObj.id, null);
    if (resolved) {
      agyAaMap[mObj.id] = resolved;
      mObj.artificialAnalysis = resolved;
      if (resolved.wrapperModel) {
        mObj.wrapperModel = true;
        mObj.excludedFromAdvisoryPool = true;
      }
    }
  }
  providers.antigravity.artificialAnalysis = agyAaMap;

  // Claude / Codex / OpenCode 매칭 (기존 string[] models 배열 구조 유지)
  for (const [pName, preferredEffort] of [
    ["claude", "high"],
    ["codex", providers.codex.configuredReasoningEffort || "high"],
    ["opencode", "high"],
  ]) {
    /** @type {Record<string, any>} */
    const aaMap = {};
    for (const modelId of providers[pName].models || []) {
      const resolved = resolveAaForModel(pName, modelId, preferredEffort);
      if (resolved && (resolved.matched || resolved.wrapperModel)) {
        aaMap[modelId] = resolved;
      }
    }
    providers[pName].artificialAnalysis = aaMap;
  }

  const benchmarkSource = {
    provider: "Artificial Analysis",
    homepage: ARTIFICIAL_ANALYSIS_URLS.homepage,
    leaderboardUrl: ARTIFICIAL_ANALYSIS_URLS.leaderboardModels,
    apiUrl: ARTIFICIAL_ANALYSIS_URLS.apiModels,
    mode: aaMode,
    fetchedAt: benchmarkRes?.benchmarkSource?.fetchedAt ?? benchmarkRes?.fetchedAt ?? null,
    totalCatalogModels:
      finiteNumberOrNull(benchmarkRes?.benchmarkSource?.totalCatalogModels) ?? aaCatalog.length,
    matchedLocalModels,
    warnings: Array.isArray(benchmarkRes?.benchmarkSource?.warnings)
      ? benchmarkRes.benchmarkSource.warnings.map((w) => scrubSecretFromText(w, effectiveApiKey))
      : [],
  };

  const allWarnings = [
    ...agyRes.warnings,
    ...claudeRes.warnings,
    ...codexRes.warnings,
    ...opencodeRes.warnings,
    ...benchmarkSource.warnings,
  ].map((w) => scrubSecretFromText(w, effectiveApiKey));

  const totalExcluded =
    claudeRes.excludedNonOauthCount +
    codexRes.excludedNonOauthCount +
    opencodeRes.excludedNonOauthCount;

  const profile = redactDeep({
    schema: PROFILE_SCHEMA,
    collectedAt: asOfInfo.iso,
    benchmarkSource,
    policies: merged.policies,
    manualPlanOverrides: merged.manualPlanOverrides,
    guardrails: merged.guardrails,
    missingPlanTiers,
    excludedNonOauthSummary: {
      totalExcludedCount: totalExcluded,
      standaloneGeminiCliExcluded: true,
      opencodeNonOauthPrefixes: opencodeRes.excludedProviderPrefixes,
      opencodeNonOauthCredentials: opencodeRes.excludedCredentialSources,
      codexExcludedSources: codexRes.excludedProviderNames,
    },
    providers,
    warnings: allWarnings,
  });

  let profilePath = null;
  let summaryPath = null;
  if (!options.dryRun) {
    profilePath = atomicWriteStateFile0600(
      "profile.json",
      `${JSON.stringify(profile, null, 2)}\n`,
      options
    );
    if (options.writeSummary) {
      summaryPath = atomicWriteStateFile0600(
        "profile-summary.md",
        formatCollectedProfileMarkdown(profile),
        options
      );
    }
  }

  return redactDeep({
    ok: true,
    schema: PROFILE_SCHEMA,
    dryRun: Boolean(options.dryRun),
    profilePath: profilePath ? "~/.local/state/gon-orca-bots/model-advisor/profile.json" : null,
    summaryPath: summaryPath ? "~/.local/state/gon-orca-bots/model-advisor/profile-summary.md" : null,
    profile,
  });
}

/**
 * 저장된 프로파일에 0-토큰 실시간 잔여량(`agy usage`, 최근 `codex` 세션 `rate_limits`)과
 * 활성 쿨다운 창(`cooldowns.json`)을 보정한 복사본을 반환한다.
 *
 * @param {any} profile
 * @param {{
 *   asOf?: string,
 *   home?: string,
 *   homeDir?: string,
 *   stateDir?: string,
 *   offline?: boolean,
 *   runner?: Function,
 * }} [options]
 * @returns {{
 *   profile: any,
 *   activeCooldowns: Array<{ provider: string, reason: string, until: string, setAt: string, note: string | null }>,
 *   expiredCooldownCount: number,
 *   liveOverlayApplied: boolean,
 *   liveOverlayWarnings: string[],
 * }}
 */
export function applyLiveOverlay(profile, options = {}) {
  const { homeReal } = resolveHomeAndJailRoot(options);
  const asOfInfo = options.asOf
    ? parseStrictIsoWithTz(options.asOf, "--as-of")
    : { iso: new Date().toISOString(), ms: Date.now() };
  const offline = Boolean(options.offline);

  const cloned = structuredClone(profile && typeof profile === "object" ? profile : {});
  if (!cloned.providers || typeof cloned.providers !== "object") {
    cloned.providers = {};
  }
  /** @type {string[]} */
  const liveOverlayWarnings = [];

  const cooldownLoad = loadCooldownsSafe(options);
  if (cooldownLoad.warning) {
    liveOverlayWarnings.push(cooldownLoad.warning);
  }
  const activeCooldowns = [];
  let expiredCooldownCount = 0;
  for (const entry of cooldownLoad.entries) {
    const untilMs = Date.parse(entry.until);
    if (Number.isFinite(untilMs) && untilMs > asOfInfo.ms) {
      activeCooldowns.push(entry);
    } else {
      expiredCooldownCount += 1;
    }
  }

  let liveOverlayApplied = false;
  if (!offline) {
    // 1) Antigravity 실시간 할당량 보정
    const agyUsageProbe = runWhitelistedProbe("agy:usage", options.runner);
    if (agyUsageProbe.ok) {
      const parsed = parseAgyUsageJson(agyUsageProbe.stdout);
      if (parsed.ok && parsed.buckets) {
        if (!cloned.providers.antigravity) cloned.providers.antigravity = {};
        cloned.providers.antigravity.quota = parsed.buckets;
        liveOverlayApplied = true;
      } else if (parsed.warning) {
        liveOverlayWarnings.push(`실시간 agy usage 파싱 실패(스냅샷 유지): ${parsed.warning}`);
      }
    } else {
      liveOverlayWarnings.push(
        `실시간 agy usage 조회 실패(스냅샷 유지): ${agyUsageProbe.errorCode || `exit_${agyUsageProbe.status}`}`
      );
    }

    // 2) 최근 Codex 세션 rate_limits 및 Orca 실시간 사용량 기록 병합 보정
    const codexLive = readCodexLatestRateLimits(homeReal, asOfInfo.ms);
    if (Array.isArray(codexLive.warnings) && codexLive.warnings.length > 0) {
      for (const w of codexLive.warnings) {
        liveOverlayWarnings.push(`실시간 codex 보정 경고: ${w}`);
      }
    } else if (codexLive.warning) {
      liveOverlayWarnings.push(`실시간 codex 세션 보정 경고: ${codexLive.warning}`);
    }
    if (codexLive.found && codexLive.quota) {
      if (!cloned.providers.codex) cloned.providers.codex = {};
      const prevQuota = cloned.providers.codex.quota || {};
      const livePlanType =
        (typeof codexLive.planType === "string" && codexLive.planType.trim()
          ? codexLive.planType.trim().toLowerCase()
          : null) ||
        (typeof codexLive.quota.planType === "string" && codexLive.quota.planType.trim()
          ? codexLive.quota.planType.trim().toLowerCase()
          : null);
      // 신규 관측에서 planType이 미확인(null)일 때 과거 prevQuota.planType(구 Pro 등)을 절대 승계하지 않는다.
      cloned.providers.codex.quota = {
        ...codexLive.quota,
        planType: livePlanType ?? null,
        limitId: codexLive.quota.limitId ?? prevQuota.limitId ?? null,
      };
      if (livePlanType) {
        // 최신 실측 plan_type으로 기존 detectedPlanTier를 덮어써 과거 Pro 잔존 오염을 차단한다.
        cloned.providers.codex.detectedPlanTier = livePlanType;
        cloned.providers.codex.livePlanObservedMissing = false;
        cloned.providers.codex.livePlanUnresolvedSource = null;
      } else {
        // 신규 관측에 등급이 없으면 과거 detectedPlanTier·effectivePlanTier 승계를 차단(Fail-Closed)한다.
        cloned.providers.codex.detectedPlanTier = null;
        cloned.providers.codex.effectivePlanTier = null;
        cloned.providers.codex.livePlanObservedMissing = true;
        cloned.providers.codex.livePlanUnresolvedSource =
          codexLive.planTypeSource || "live_quota_plan_unknown";
        liveOverlayWarnings.push(
          "실시간 codex 할당량 관측에 plan_type이 없어 과거 저장 요금제(quota/detected/effective) 승계를 차단했습니다(Fail-Closed)."
        );
      }
      liveOverlayApplied = true;
    }
  }

  const normalizedCfg = normalizePolicyConfig(cloned);
  cloned.policies = normalizedCfg.policies;
  cloned.manualPlanOverrides = normalizedCfg.manualPlanOverrides;
  cloned.guardrails = normalizedCfg.guardrails;
  cloned.missingPlanTiers = computeEffectivePlansAndMissing(
    cloned.providers,
    cloned.manualPlanOverrides
  );

  return redactDeep({
    profile: cloned,
    activeCooldowns,
    expiredCooldownCount,
    liveOverlayApplied,
    liveOverlayWarnings,
  });
}

/**
 * 프로파일 미수집 또는 손상 시 사용할 정적 기본 폴백 프로파일을 생성한다.
 * @param {string} asOfIso
 */
function buildStaticFallbackProfile(asOfIso) {
  return {
    schema: PROFILE_SCHEMA,
    collectedAt: null,
    generatedFallbackAt: asOfIso,
    benchmarkSource: {
      provider: "Artificial Analysis",
      homepage: ARTIFICIAL_ANALYSIS_URLS.homepage,
      leaderboardUrl: ARTIFICIAL_ANALYSIS_URLS.leaderboardModels,
      apiUrl: ARTIFICIAL_ANALYSIS_URLS.apiModels,
      mode: "static_fallback",
      fetchedAt: null,
      totalCatalogModels: 0,
      matchedLocalModels: 0,
      warnings: [],
    },
    policies: { ...DEFAULT_ADVISOR_POLICY.providers },
    manualPlanOverrides: {},
    guardrails: { ...DEFAULT_ADVISOR_POLICY.guardrails },
    missingPlanTiers: ["antigravity", "claude"],
    providers: {
      antigravity: {
        provider: "antigravity",
        oauthEligible: true,
        authMethod: "static_default",
        detectedPlanTier: null,
        effectivePlanTier: null,
        models: [
          { id: "gemini-4-carbon-high", family: "google", quotaGroup: "gemini", is3p: false },
          { id: "gemini-4-neon-xhigh", family: "google", quotaGroup: "gemini", is3p: false },
          { id: "gemini-4-neon-high", family: "google", quotaGroup: "gemini", is3p: false },
          { id: "gemini-helium-xhigh", family: "google", quotaGroup: "gemini", is3p: false },
          { id: "gemini-helium-high", family: "google", quotaGroup: "gemini", is3p: false },
          { id: "claude-opus-5-5-high", family: "anthropic", quotaGroup: "3p", is3p: true },
        ],
        catalogByFamily: {
          google: [
            "gemini-4-carbon-high",
            "gemini-4-neon-xhigh",
            "gemini-4-neon-high",
            "gemini-helium-xhigh",
            "gemini-helium-high",
          ],
          anthropic: ["claude-opus-5-5-high"],
          openai: [],
        },
        quota: null,
      },
      claude: {
        provider: "claude",
        oauthEligible: true,
        authMethod: "static_default",
        detectedPlanTier: null,
        effectivePlanTier: null,
        family: "anthropic",
        models: ["claude-opus-5-5", "claude-sonnet-5-5"],
      },
      codex: {
        provider: "codex",
        oauthEligible: false,
        authMethod: "static_default",
        detectedPlanTier: null,
        effectivePlanTier: null,
        family: "openai",
        models: [],
        quota: null,
      },
      opencode: {
        provider: "opencode",
        oauthEligible: false,
        authMethod: "static_default",
        detectedPlanTier: null,
        effectivePlanTier: null,
        oauthProviderSlugs: [],
        modelsByPrefix: {},
        models: [],
      },
    },
  };
}

/**
 * 작성 모델 문자열(`Author-Agent`)로부터 모델 가문을 판별한다.
 * @param {unknown} rawAuthorAgent
 * @returns {"anthropic" | "google" | "openai" | "unknown"}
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
 * Antigravity Ultra 3축 티어(`green` | `yellow` | `red` | `critical`)를
 * `effectiveTier = min(weeklyTier, burst5hTier)` + 5%p 히스테리시스로 평가한다.
 *
/**
 * 유한한 `[0, 1]` 범위 잔여율 숫자인지 검증한다.
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isValidQuotaFraction(raw) {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= 1;
}

/**
 * 주간(weekly)·5시간(5h) 두 창 할당량의 실측값 존재, 유효 범위(`[0, 1]`), 비활성 아님(`!disabled`),
 * 미만료(`!resetTimeElapsed`) 및 임계치 충족을 공통 순수 함수로 Fail-Closed 검증한다.
 *
 * @param {{
 *   weekly?: { remainingFraction?: unknown, disabled?: unknown, resetTime?: unknown } | null,
 *   fiveHour?: { remainingFraction?: unknown, disabled?: unknown, resetTime?: unknown } | null,
 *   asOfMs?: number,
 *   minWeekly: number,
 *   min5h: number,
 *   inclusive?: boolean,
 *   hardWeeklyFloor?: number | null,
 *   prefix?: string,
 * }} params
 */
export function evaluateDualWindowQuota(params) {
  const {
    weekly = null,
    fiveHour = null,
    asOfMs = Date.now(),
    minWeekly,
    min5h,
    inclusive = true,
    hardWeeklyFloor = null,
    prefix = "quota",
  } = params || {};
  /** @type {string[]} */
  const warnings = [];

  if (!weekly || typeof weekly !== "object") {
    return {
      ok: false,
      reason: `fail_closed:${prefix}_weekly_unknown`,
      hardBlocked: false,
      weeklyFrozen: false,
      weeklyFraction: null,
      fiveHourFraction: null,
      warnings,
    };
  }
  if (weekly.disabled === true) {
    return {
      ok: false,
      reason: `fail_closed:${prefix}_weekly_disabled`,
      hardBlocked: false,
      weeklyFrozen: false,
      weeklyFraction: null,
      fiveHourFraction: null,
      warnings,
    };
  }
  if (!isValidQuotaFraction(weekly.remainingFraction)) {
    return {
      ok: false,
      reason: `fail_closed:${prefix}_weekly_unknown`,
      hardBlocked: false,
      weeklyFrozen: false,
      weeklyFraction: null,
      fiveHourFraction: null,
      warnings,
    };
  }
  const weeklyVal = /** @type {number} */ (weekly.remainingFraction);

  if (!fiveHour || typeof fiveHour !== "object") {
    return {
      ok: false,
      reason: `fail_closed:${prefix}_5h_unknown`,
      hardBlocked: false,
      weeklyFrozen: false,
      weeklyFraction: weeklyVal,
      fiveHourFraction: null,
      warnings,
    };
  }
  if (fiveHour.disabled === true) {
    return {
      ok: false,
      reason: `fail_closed:${prefix}_5h_disabled`,
      hardBlocked: false,
      weeklyFrozen: false,
      weeklyFraction: weeklyVal,
      fiveHourFraction: null,
      warnings,
    };
  }
  if (!isValidQuotaFraction(fiveHour.remainingFraction)) {
    return {
      ok: false,
      reason: `fail_closed:${prefix}_5h_unknown`,
      hardBlocked: false,
      weeklyFrozen: false,
      weeklyFraction: weeklyVal,
      fiveHourFraction: null,
      warnings,
    };
  }
  const fiveHourVal = /** @type {number} */ (fiveHour.remainingFraction);

  // 리셋 예정 시각 경과 시: 과거 스냅샷은 만료되었고 새 잔여량을 확인하기 전이므로 자동 허용 금지(Fail-Closed)
  if (isResetTimeElapsed(weekly.resetTime, asOfMs)) {
    warnings.push(
      `${prefix} weekly 스냅샷의 resetTime(${weekly.resetTime})이 기준 시각보다 경과해 만료되었습니다(실시간 재수집 전 Fail-Closed 차단).`
    );
    return {
      ok: false,
      reason: `fail_closed:${prefix}_weekly_reset_elapsed`,
      hardBlocked: false,
      weeklyFrozen: false,
      weeklyFraction: weeklyVal,
      fiveHourFraction: fiveHourVal,
      warnings,
    };
  }
  if (isResetTimeElapsed(fiveHour.resetTime, asOfMs)) {
    warnings.push(
      `${prefix} 5h 스냅샷의 resetTime(${fiveHour.resetTime})이 기준 시각보다 경과해 만료되었습니다(실시간 재수집 전 Fail-Closed 차단).`
    );
    return {
      ok: false,
      reason: `fail_closed:${prefix}_5h_reset_elapsed`,
      hardBlocked: false,
      weeklyFrozen: false,
      weeklyFraction: weeklyVal,
      fiveHourFraction: fiveHourVal,
      warnings,
    };
  }

  if (typeof hardWeeklyFloor === "number" && Number.isFinite(hardWeeklyFloor) && weeklyVal < hardWeeklyFloor) {
    return {
      ok: false,
      reason: `quota:${prefix}_hard_circuit_breaker_below_${hardWeeklyFloor}`,
      hardBlocked: true,
      weeklyFrozen: true,
      weeklyFraction: weeklyVal,
      fiveHourFraction: fiveHourVal,
      warnings,
    };
  }

  if (inclusive) {
    if (weeklyVal < minWeekly) {
      return {
        ok: false,
        reason: `quota:${prefix}_weekly_below_threshold`,
        hardBlocked: false,
        weeklyFrozen: true,
        weeklyFraction: weeklyVal,
        fiveHourFraction: fiveHourVal,
        warnings,
      };
    }
    if (fiveHourVal <= 0) {
      return {
        ok: false,
        reason: `quota:${prefix}_5h_exhausted`,
        hardBlocked: false,
        weeklyFrozen: false,
        weeklyFraction: weeklyVal,
        fiveHourFraction: fiveHourVal,
        warnings,
      };
    }
    if (fiveHourVal < min5h) {
      return {
        ok: false,
        reason: `quota:${prefix}_5h_below_threshold`,
        hardBlocked: false,
        weeklyFrozen: false,
        weeklyFraction: weeklyVal,
        fiveHourFraction: fiveHourVal,
        warnings,
      };
    }
  } else {
    if (weeklyVal <= 0) {
      return {
        ok: false,
        reason: `quota:${prefix}_weekly_exhausted`,
        hardBlocked: false,
        weeklyFrozen: false,
        weeklyFraction: weeklyVal,
        fiveHourFraction: fiveHourVal,
        warnings,
      };
    }
    if (weeklyVal <= minWeekly) {
      return {
        ok: false,
        reason: `quota:${prefix}_weekly_below_threshold`,
        hardBlocked: false,
        weeklyFrozen: false,
        weeklyFraction: weeklyVal,
        fiveHourFraction: fiveHourVal,
        warnings,
      };
    }
    if (fiveHourVal <= 0) {
      return {
        ok: false,
        reason: `quota:${prefix}_5h_exhausted`,
        hardBlocked: false,
        weeklyFrozen: false,
        weeklyFraction: weeklyVal,
        fiveHourFraction: fiveHourVal,
        warnings,
      };
    }
    if (fiveHourVal <= min5h) {
      return {
        ok: false,
        reason: `quota:${prefix}_5h_below_threshold`,
        hardBlocked: false,
        weeklyFrozen: false,
        weeklyFraction: weeklyVal,
        fiveHourFraction: fiveHourVal,
        warnings,
      };
    }
  }

  return {
    ok: true,
    reason: null,
    hardBlocked: false,
    weeklyFrozen: false,
    weeklyFraction: weeklyVal,
    fiveHourFraction: fiveHourVal,
    warnings,
  };
}

/**
 * Antigravity Ultra 3축 잔여량 티어를 결정론적으로 계산한다.
 * - 기본 Fail-Closed(`failClosedOnUnknown !== false`): 두 축 중 하나라도 미확인·범위 밖(`[0, 1]` 이탈)이면
 *   `effectiveTier: "critical"`, `autoInvokeBlocked: true`로 자동 배정을 차단한다.
 * - 범위 밖(`w < 0`, `w > 1`, `NaN`, 비숫자) 값은 `failClosedOnUnknown` 옵션과 무관하게 항상 차단한다.
 *
 * @param {{
 *   weeklyFraction?: number | null,
 *   burst5hFraction?: number | null,
 *   previousTier?: "green" | "yellow" | "red" | "critical" | null,
 *   role?: string,
 *   failClosedOnUnknown?: boolean,
 * }} [params]
 */
/**
 * 일반 plain object 여부를 판별한다(null·배열·원시값 제외).
 * @param {unknown} val
 * @returns {val is Record<string, any>}
 */
function isPlainPolicyObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

/**
 * 안전 문자열 트림 헬퍼(`{ toString: 0 }`, `Object.create(null)` 방어).
 * @param {unknown} val
 * @returns {string}
 */
function safePolicyTrim(val) {
  return typeof val === "string" ? val.trim() : "";
}

/**
 * 퇴출된 `claude-sonnet-5-5*` 모델 여부를 정책 주입·부분 정책과 무관하게 무조건(unconditional) 판별한다.
 * @param {unknown} rawModel
 * @returns {boolean}
 */
export function isRetiredSonnetModel(rawModel) {
  if (typeof rawModel !== "string") return false;
  const lower = rawModel.trim().toLowerCase();
  if (!lower) return false;
  return /claude-sonnet-5[.-]5|\bsonnet-5[.-]5\b/i.test(lower);
}

/**
 * `evaluateAntigravityTier`가 partial·malformed `policy` 입력에서도 예외(TypeError)를 던지지 않고
 * SSOT 기본값 병합 또는 fail-closed 구조화 결과로 안전하게 판정하도록 정책을 해석한다.
 *
 * @param {unknown} rawPolicy
 * @returns {{ ok: true, ultra: any, effectivePolicy: any } | { ok: false, reason: string }}
 */
function resolveAntigravityUltraPolicy(rawPolicy) {
  const defaultUltra = DEFAULT_MODEL_POLICY.antigravityUltra;
  if (rawPolicy === undefined || rawPolicy === null) {
    return { ok: true, ultra: defaultUltra, effectivePolicy: DEFAULT_MODEL_POLICY };
  }
  if (!isPlainPolicyObject(rawPolicy)) {
    return { ok: false, reason: "malformed_model_policy" };
  }
  if (rawPolicy.antigravityUltra !== undefined && !isPlainPolicyObject(rawPolicy.antigravityUltra)) {
    return { ok: false, reason: "malformed_model_policy" };
  }

  const rawUltra = rawPolicy.antigravityUltra || {};
  if (rawUltra.thresholds !== undefined && !isPlainPolicyObject(rawUltra.thresholds)) {
    return { ok: false, reason: "malformed_model_policy" };
  }
  if (rawUltra.roles !== undefined && !isPlainPolicyObject(rawUltra.roles)) {
    return { ok: false, reason: "malformed_model_policy" };
  }
  if (rawUltra.hysteresisPoints !== undefined && !isValidQuotaFraction(rawUltra.hysteresisPoints)) {
    return { ok: false, reason: "malformed_model_policy" };
  }

  const rawTh = rawUltra.thresholds || {};
  const mergedThresholds = {};
  for (const tierName of ["green", "yellow", "red"]) {
    const defTier = defaultUltra.thresholds[tierName];
    const overTier = rawTh[tierName];
    if (overTier !== undefined && !isPlainPolicyObject(overTier)) {
      return { ok: false, reason: "malformed_model_policy" };
    }
    const mergedTier = { ...defTier };
    if (overTier) {
      for (const boundKey of ["minWeekly", "reenterWeekly", "min5h", "reenter5h"]) {
        if (overTier[boundKey] !== undefined) {
          if (!isValidQuotaFraction(overTier[boundKey])) {
            return { ok: false, reason: "malformed_model_policy" };
          }
          mergedTier[boundKey] = overTier[boundKey];
        }
      }
    }
    mergedThresholds[tierName] = mergedTier;
  }

  const rawRoles = rawUltra.roles || {};
  const mergedRoles = {};
  for (const tierName of ["green", "yellow", "red", "critical"]) {
    const defRoleTable = defaultUltra.roles?.[tierName] || {};
    const overRoleTable = rawRoles[tierName];
    if (overRoleTable !== undefined && !isPlainPolicyObject(overRoleTable)) {
      return { ok: false, reason: "malformed_model_policy" };
    }
    mergedRoles[tierName] = overRoleTable ? { ...defRoleTable, ...overRoleTable } : { ...defRoleTable };
  }

  const mergedUltra = {
    ...defaultUltra,
    ...rawUltra,
    hysteresisPoints:
      rawUltra.hysteresisPoints !== undefined ? rawUltra.hysteresisPoints : defaultUltra.hysteresisPoints,
    thresholds: mergedThresholds,
    roles: mergedRoles,
  };
  return {
    ok: true,
    ultra: mergedUltra,
    effectivePolicy: {
      ...DEFAULT_MODEL_POLICY,
      ...rawPolicy,
      antigravityUltra: mergedUltra,
    },
  };
}

export function evaluateAntigravityTier(params = {}) {
  const safeParams = isPlainPolicyObject(params) ? params : {};
  const tierRank = { critical: 0, red: 1, yellow: 2, green: 3 };
  const rankToTier = ["critical", "red", "yellow", "green"];

  const rawPrev = safePolicyTrim(safeParams.previousTier).toLowerCase() || null;
  const prevRank = rawPrev && Object.prototype.hasOwnProperty.call(tierRank, rawPrev) ? tierRank[rawPrev] : null;
  const failClosedOnUnknown = safeParams.failClosedOnUnknown !== false;
  const roleKey = safePolicyTrim(safeParams.role) || "implementation";

  const rawW = safeParams.weeklyFraction;
  const rawH = safeParams.burst5hFraction;
  const weeklyInvalid = rawW !== undefined && rawW !== null && !isValidQuotaFraction(rawW);
  const burst5hInvalid = rawH !== undefined && rawH !== null && !isValidQuotaFraction(rawH);
  const w = isValidQuotaFraction(rawW) ? /** @type {number} */ (rawW) : null;
  const h = isValidQuotaFraction(rawH) ? /** @type {number} */ (rawH) : null;
  const quotaInvalid = weeklyInvalid || burst5hInvalid;
  const quotaUnknown = w === null || h === null;

  const resolvedPolicy = resolveAntigravityUltraPolicy(safeParams.policy);
  if (!resolvedPolicy.ok) {
    return {
      effectiveTier: "critical",
      weeklyTier: "critical",
      burst5hTier: "critical",
      weeklyFraction: w,
      burst5hFraction: h,
      quotaUnknown,
      quotaInvalid,
      policyInvalid: true,
      reason: resolvedPolicy.reason,
      previousTier: rawPrev && Object.prototype.hasOwnProperty.call(tierRank, rawPrev) ? rawPrev : null,
      lockOnceAtTaskStart: true,
      hysteresisPoints: DEFAULT_MODEL_POLICY.antigravityUltra.hysteresisPoints,
      rsiPaused: true,
      autoInvokeBlocked: true,
      role: roleKey,
      roleModel: null,
    };
  }

  const ultra = resolvedPolicy.ultra;
  const policy = resolvedPolicy.effectivePolicy;
  const th = ultra.thresholds;

  /**
   * 단일 축의 티어 랭크를 5%p 상향 복귀 히스테리시스를 포함해 산출한다.
   * @param {number | null} val
   * @param {boolean} invalid
   * @param {{ green: number, reGreen: number, yellow: number, reYellow: number, red: number, reRed: number }} bounds
   */
  const computeAxisRank = (val, invalid, bounds) => {
    if (invalid) {
      return 0;
    }
    if (val === null) {
      return failClosedOnUnknown ? 0 : 2;
    }
    // 기본(하향 포함) 임계치
    let baseRank = 0;
    if (val >= bounds.green) baseRank = 3;
    else if (val >= bounds.yellow) baseRank = 2;
    else if (val >= bounds.red) baseRank = 1;
    else baseRank = 0;

    if (prevRank === null || baseRank <= prevRank) {
      return baseRank;
    }
    // 상향 복귀 시 5%p 히스테리시스 적용 (예: 50% 미만 강등 / 55% 이상 복귀)
    let recovered = prevRank;
    if (prevRank < 1 && val >= bounds.reRed) recovered = 1;
    if (recovered < 2 && val >= bounds.reYellow) recovered = 2;
    if (recovered < 3 && val >= bounds.reGreen) recovered = 3;
    return Math.min(baseRank, recovered);
  };

  const weeklyRank = computeAxisRank(w, weeklyInvalid, {
    green: th.green.minWeekly,
    reGreen: th.green.reenterWeekly,
    yellow: th.yellow.minWeekly,
    reYellow: th.yellow.reenterWeekly,
    red: th.red.minWeekly,
    reRed: th.red.reenterWeekly,
  });
  const burst5hRank = computeAxisRank(h, burst5hInvalid, {
    green: th.green.min5h,
    reGreen: th.green.reenter5h,
    yellow: th.yellow.min5h,
    reYellow: th.yellow.reenter5h,
    red: th.red.min5h,
    reRed: th.red.reenter5h,
  });

  const effectiveRank = Math.min(weeklyRank, burst5hRank);
  const weeklyTier = rankToTier[weeklyRank];
  const burst5hTier = rankToTier[burst5hRank];
  const effectiveTier = rankToTier[effectiveRank];
  const rsiPaused = effectiveTier === "red" || effectiveTier === "critical";
  const autoInvokeBlocked = effectiveTier === "critical";
  const reason = autoInvokeBlocked
    ? quotaInvalid || quotaUnknown
      ? "gemini_quota_unknown_or_invalid"
      : "gemini_quota_critical"
    : null;

  const roleTable = ultra.roles?.[effectiveTier] || {};
  const hasExplicitRole = Object.prototype.hasOwnProperty.call(roleTable, roleKey);
  const rawRoleCandidate = !autoInvokeBlocked
    ? hasExplicitRole
      ? roleTable[roleKey]
      : roleTable.implementation
    : null;
  let roleSpec = null;
  let roleBlockReason = null;
  if (!autoInvokeBlocked) {
    if (!isPlainPolicyObject(rawRoleCandidate)) {
      roleBlockReason = "malformed_model_policy";
    } else {
      const rAgent = safePolicyTrim(rawRoleCandidate.agent);
      const rModel = safePolicyTrim(rawRoleCandidate.model);
      const rBotModel = safePolicyTrim(rawRoleCandidate.botModel) || null;
      const rEffort = safePolicyTrim(rawRoleCandidate.effort) || null;
      if (!rAgent || !rModel || rAgent.toLowerCase() !== "antigravity") {
        roleBlockReason = "malformed_model_policy";
      } else if (isRetiredSonnetModel(rModel) || isRetiredSonnetModel(rBotModel)) {
        roleBlockReason = "retired_sonnet_forbidden";
      } else {
        roleSpec = {
          agent: rAgent,
          model: rModel,
          botModel: rBotModel,
          effort: rEffort,
        };
      }
    }
  }

  let cliArgs = roleSpec
    ? buildWorkerCliArgs({ agent: roleSpec.agent, model: roleSpec.model, effort: roleSpec.effort, policy })
    : [];
  let botSetCliArgs = roleSpec
    ? buildBotSetCliArgs({ agent: roleSpec.agent, model: roleSpec.model, effort: roleSpec.effort, policy })
    : [];
  if (roleSpec && (cliArgs.length === 0 || botSetCliArgs.length === 0)) {
    roleBlockReason = "malformed_model_policy";
    roleSpec = null;
    cliArgs = [];
    botSetCliArgs = [];
  }

  const effectiveAutoInvokeBlocked = autoInvokeBlocked || Boolean(roleBlockReason);
  const effectiveReason = roleBlockReason || reason;

  return {
    effectiveTier: roleBlockReason ? "critical" : effectiveTier,
    weeklyTier,
    burst5hTier,
    weeklyFraction: w,
    burst5hFraction: h,
    quotaUnknown,
    quotaInvalid,
    ...(roleBlockReason === "malformed_model_policy" ? { policyInvalid: true } : {}),
    reason: effectiveReason,
    previousTier: rawPrev && Object.prototype.hasOwnProperty.call(tierRank, rawPrev) ? rawPrev : null,
    lockOnceAtTaskStart: true,
    hysteresisPoints: ultra.hysteresisPoints,
    rsiPaused: rsiPaused || effectiveAutoInvokeBlocked,
    autoInvokeBlocked: effectiveAutoInvokeBlocked,
    role: roleKey,
    roleModel: roleSpec
      ? {
          agent: roleSpec.agent,
          model: roleSpec.model,
          botModel: roleSpec.botModel,
          effort: roleSpec.effort,
          cliArgs,
          botSetCliArgs,
        }
      : null,
  };
}

/**
 * Codex `plan_type` (`plus` | `pro`) 기반 effort 상한 가드를 결정론적으로 검증한다(Fail-Closed).
 * - `plan_type` 미확인/오류/미지원: 즉시 차단(`allowed: false`).
 * - `plan_type !== "pro"` (예: `"plus"`): `high` 상한 고정, `xhigh`/`max`/`ultra`/`persistent` 하드 차단.
 * - `plan_type === "pro"`: 고위험(`risk === "high"`)에 한해 `xhigh` 선택 허용, `max`/`ultra`/`persistent` 하드 차단.
 *
 * @param {{
 *   planType?: string | null,
 *   requestedEffort?: string | null,
 *   risk?: "standard" | "high",
 *   allowCodexAstra?: boolean,
 *   allowedPlanTypes?: string[],
 * }} [params]
 */
export function evaluateCodexEffortGuard(params = {}) {
  const tier1 = DEFAULT_MODEL_POLICY.reviewLadder.tier1Codex;
  const allowedPlans = new Set(
    Array.isArray(params.allowedPlanTypes) && params.allowedPlanTypes.length > 0
      ? params.allowedPlanTypes.map((p) => String(p).trim().toLowerCase())
      : tier1.allowedPlanTypes
  );
  const blockedGlobal = new Set(DEFAULT_MODEL_POLICY.guardrails.codexBlockedEfforts || ["max", "ultra", "persistent"]);
  const rawPlan = typeof params.planType === "string" ? params.planType.trim().toLowerCase() : "";
  const risk = params.risk === "high" ? "high" : "standard";
  const allowCodexAstra = params.allowCodexAstra !== false;
  const defaultEffort = allowCodexAstra ? tier1.defaultEffort : "medium";
  const rawReq = typeof params.requestedEffort === "string" ? params.requestedEffort.trim().toLowerCase() : "";
  const requestedEffort = rawReq || defaultEffort;

  if (!rawPlan || !allowedPlans.has(rawPlan)) {
    return {
      allowed: false,
      planType: rawPlan || null,
      requestedEffort,
      effectiveEffort: null,
      maxEffort: null,
      reason: "fail_closed:codex_plan_type_unknown",
    };
  }
  if (blockedGlobal.has(requestedEffort)) {
    return {
      allowed: false,
      planType: rawPlan,
      requestedEffort,
      effectiveEffort: null,
      maxEffort: rawPlan === "pro" && risk === "high" ? "xhigh" : "high",
      reason: "codex_effort_hard_blocked",
    };
  }
  if (rawPlan !== "pro") {
    if (requestedEffort === "xhigh") {
      return {
        allowed: false,
        planType: rawPlan,
        requestedEffort,
        effectiveEffort: null,
        maxEffort: "high",
        reason: "codex_non_pro_effort_cap_high",
      };
    }
    const allowedNonPro = new Set(["low", "medium", "high"]);
    if (!allowedNonPro.has(requestedEffort)) {
      return {
        allowed: false,
        planType: rawPlan,
        requestedEffort,
        effectiveEffort: null,
        maxEffort: "high",
        reason: "codex_effort_invalid",
      };
    }
    return {
      allowed: true,
      planType: rawPlan,
      requestedEffort,
      effectiveEffort: requestedEffort,
      maxEffort: "high",
      reason: null,
    };
  }
  // plan_type === "pro"
  if (requestedEffort === "xhigh" && risk !== "high") {
    return {
      allowed: false,
      planType: rawPlan,
      requestedEffort,
      effectiveEffort: null,
      maxEffort: "high",
      reason: "codex_xhigh_high_risk_only",
    };
  }
  const allowedPro = new Set(["low", "medium", "high", "xhigh"]);
  if (!allowedPro.has(requestedEffort)) {
    return {
      allowed: false,
      planType: rawPlan,
      requestedEffort,
      effectiveEffort: null,
      maxEffort: risk === "high" ? "xhigh" : "high",
      reason: "codex_effort_invalid",
    };
  }
  return {
    allowed: true,
    planType: rawPlan,
    requestedEffort,
    effectiveEffort: requestedEffort,
    maxEffort: risk === "high" ? "xhigh" : "high",
    reason: null,
  };
}

/**
 * 워커 기동(`orca orchestration worker-start`)용 표준 `cliArgs` 배열을 조립한다.
 * - Antigravity `xhigh` 모델은 실측 Orca CLI 제약에 따라 접미 모델명(`gemini-4-neon-xhigh` 등)만 전달하고 `--effort`를 생략한다.
 *   (`worker-start --agent antigravity --model gemini-4-neon --effort xhigh`는 invalid_argument 거부됨)
 * - 모든 Antigravity 3P(`claude-*` 또는 `quotaBucket === "3p-weekly"`/`useG1Credits === false`) 호출에는
 *   `--settings '{"useG1Credits":false}'`를 강제 주입한다.
 * @param {{ agent: string, model: string, effort?: string | null, timeoutMs?: number | null, is3p?: boolean, quotaBucket?: string | null, useG1Credits?: boolean | null }} worker
 * @returns {string[]}
 */
export function buildWorkerCliArgs(worker) {
  if (!isPlainPolicyObject(worker)) return [];
  const defaultAgySyntax = DEFAULT_MODEL_POLICY.cliSyntax?.antigravity?.workerStart || {};
  const rawAgySyntax = isPlainPolicyObject(worker.policy) &&
    isPlainPolicyObject(worker.policy.cliSyntax) &&
    isPlainPolicyObject(worker.policy.cliSyntax.antigravity) &&
    isPlainPolicyObject(worker.policy.cliSyntax.antigravity.workerStart)
      ? worker.policy.cliSyntax.antigravity.workerStart
      : {};
  const agySyntax = { ...defaultAgySyntax, ...rawAgySyntax };

  const ALLOWED_CLI_AGENTS = new Set(["antigravity", "codex", "claude", "opencode"]);
  const agent = safePolicyTrim(worker.agent);
  const agentLower = agent.toLowerCase();
  let model = safePolicyTrim(worker.model);
  const effort = safePolicyTrim(worker.effort) || null;
  if (!agent || !model || !ALLOWED_CLI_AGENTS.has(agentLower)) return [];

  // 퇴출 claude-sonnet-5-5*는 명시적 내부 로컬 Claude CLI 재가입 호환 플래그(allowLocalClaudeCompat) 외 모든 호출에서 무조건 차단 (Minor M8)
  const allowDirectLocalClaude =
    worker.allowLocalClaudeCompat === true &&
    agentLower === "claude" &&
    model.toLowerCase() === "claude-sonnet-5-5";
  if (isRetiredSonnetModel(model) && !allowDirectLocalClaude) {
    return [];
  }

  // 실측 CLI 경계: worker-start에서 antigravity + xhigh는 반드시 `<base>-xhigh` 접미 모델명을 쓰고 `--effort` 생략
  if (
    agentLower === "antigravity" &&
    agySyntax.xhighUsesSuffixedModelOmitEffort !== false &&
    effort &&
    effort.toLowerCase() === "xhigh" &&
    !/-xhigh$/i.test(model)
  ) {
    model = `${model.replace(/-(?:low|medium|high)$/i, "")}-xhigh`;
  }

  const args = ["--agent", agent, "--model", model];
  const isAntigravityXHigh =
    agentLower === "antigravity" &&
    agySyntax.xhighUsesSuffixedModelOmitEffort !== false &&
    /-xhigh$/i.test(model);
  if (effort && !isAntigravityXHigh && agySyntax.nonXhighIncludesEffortFlag !== false) {
    args.push("--effort", effort);
  }

  const isAntigravity3p =
    agentLower === "antigravity" &&
    (worker.is3p === true ||
      worker.quotaBucket === "3p-weekly" ||
      worker.useG1Credits === false ||
      /^claude-/i.test(model));
  if (isAntigravity3p) {
    const injectedSettings = {
      ...(isPlainPolicyObject(agySyntax.threePInjectsSettings) ? agySyntax.threePInjectsSettings : {}),
      useG1Credits: false,
    };
    args.push("--settings", JSON.stringify(injectedSettings));
  }

  if (Number.isInteger(worker.timeoutMs) && worker.timeoutMs > 0) {
    args.push("--timeout-ms", String(worker.timeoutMs));
  }
  return args;
}

/**
 * 봇 기본 설정(`orca bot set`)용 표준 `cliArgs` 배열을 조립한다.
 * - `orca agent models --agent antigravity --json` 및 실측 `orca bot set` 기준에 따라
 *   `gemini-4-neon-xhigh` 등은 기본 모델 ID(`gemini-4-neon`) + `--effort xhigh` 형태로 변환한다.
 * @param {{ agent: string, model: string, effort?: string | null, policy?: any }} worker
 * @returns {string[]}
 */
export function buildBotSetCliArgs(worker) {
  if (!isPlainPolicyObject(worker)) return [];
  const defaultModelMap = DEFAULT_MODEL_POLICY.cliSyntax?.antigravity?.botSet?.modelIdMap || {};
  const overrideModelMap =
    isPlainPolicyObject(worker.policy) &&
    isPlainPolicyObject(worker.policy.cliSyntax) &&
    isPlainPolicyObject(worker.policy.cliSyntax.antigravity) &&
    isPlainPolicyObject(worker.policy.cliSyntax.antigravity.botSet) &&
    isPlainPolicyObject(worker.policy.cliSyntax.antigravity.botSet.modelIdMap)
      ? worker.policy.cliSyntax.antigravity.botSet.modelIdMap
      : null;

  const ALLOWED_CLI_AGENTS = new Set(["antigravity", "codex", "claude", "opencode"]);
  const agent = safePolicyTrim(worker.agent);
  const agentLower = agent.toLowerCase();
  const rawModel = safePolicyTrim(worker.model);
  const rawEffort = safePolicyTrim(worker.effort) || null;
  if (!agent || !rawModel || !ALLOWED_CLI_AGENTS.has(agentLower)) return [];

  // 퇴출 claude-sonnet-5-5*는 명시적 내부 로컬 Claude CLI 재가입 호환 플래그(allowLocalClaudeCompat) 외 모든 호출에서 무조건 차단 (Minor M8)
  const allowDirectLocalClaude =
    worker.allowLocalClaudeCompat === true &&
    agentLower === "claude" &&
    rawModel.toLowerCase() === "claude-sonnet-5-5";
  if (isRetiredSonnetModel(rawModel) && !allowDirectLocalClaude) {
    return [];
  }

  if (agentLower === "antigravity") {
    const lookupMapped = (map, key) => {
      if (!isPlainPolicyObject(map)) return null;
      if (Object.prototype.hasOwnProperty.call(map, key) && isPlainPolicyObject(map[key])) {
        const entry = map[key];
        const m = safePolicyTrim(entry.model);
        const e = safePolicyTrim(entry.effort) || null;
        if (m && !isRetiredSonnetModel(m)) return { model: m, effort: e };
      }
      return null;
    };
    const mapped =
      lookupMapped(overrideModelMap, rawModel) ||
      lookupMapped(overrideModelMap, rawModel.toLowerCase()) ||
      lookupMapped(defaultModelMap, rawModel) ||
      lookupMapped(defaultModelMap, rawModel.toLowerCase());
    if (mapped) {
      const eff = rawEffort || mapped.effort;
      return eff
        ? ["--agent", "antigravity", "--model", mapped.model, "--effort", eff]
        : ["--agent", "antigravity", "--model", mapped.model];
    }
    const suffixMatch = /^(.+)-(xhigh|high|medium|low)$/i.exec(rawModel);
    if (suffixMatch) {
      return [
        "--agent",
        "antigravity",
        "--model",
        suffixMatch[1],
        "--effort",
        rawEffort || suffixMatch[2].toLowerCase(),
      ];
    }
    return rawEffort
      ? ["--agent", "antigravity", "--model", rawModel, "--effort", rawEffort]
      : ["--agent", "antigravity", "--model", rawModel];
  }

  const args = ["--agent", agent, "--model", rawModel];
  if (rawEffort) {
    args.push("--effort", rawEffort);
  }
  return args;
}

/**
 * `workerStart` 및 `botSet` 양쪽 CLI 인자 세트를 함께 반환한다.
 * @param {{ agent: string, model: string, effort?: string | null, timeoutMs?: number | null, is3p?: boolean, quotaBucket?: string | null, useG1Credits?: boolean | null }} worker
 */
export function buildCliSyntax(worker) {
  return {
    workerStart: buildWorkerCliArgs(worker),
    botSet: buildBotSetCliArgs(worker),
  };
}

/**
 * 공급자의 가장 엄격한 활성 쿨다운 항목을 찾는다.
 * @param {Array<any>} activeCooldowns
 * @param {string} provider
 */
function findMostSevereCooldown(activeCooldowns, provider) {
  const rank = { billing_error: 0, auth_error: 1, usage_limit: 2, manual: 3 };
  const matches = activeCooldowns.filter((c) => c.provider === provider);
  if (matches.length === 0) return null;
  matches.sort((a, b) => (rank[a.reason] ?? 9) - (rank[b.reason] ?? 9));
  return matches[0];
}

/**
 * 스냅샷 버킷의 `resetTime`이 엄격 ISO-8601+TZ 형식이며 기준 시각(`asOfMs`) 이하로 이미 경과했는지 판별한다.
 * 비엄격·타임존 누락·잘못된 시각은 Fail-Closed로 `false`(차단 유지)를 반환한다.
 * @param {string | null | undefined} resetTime
 * @param {number} asOfMs
 * @returns {boolean}
 */
export function isResetTimeElapsed(resetTime, asOfMs) {
  if (typeof resetTime !== "string" || !resetTime.trim() || !Number.isFinite(asOfMs)) {
    return false;
  }
  try {
    const parsed = parseStrictIsoWithTz(resetTime, "resetTime");
    return parsed.ms <= asOfMs;
  } catch {
    return false;
  }
}

/**
 * 현재 보정된 프로파일과 활성 쿨다운을 바탕으로 공급자/버킷별 가용성을 Fail-Closed 평가한다.
 * - 3P Opus(`3p-weekly >= 0.25` AND `3p-5h >= 0.20`), Codex(`weekly > 0.20` AND `5h > 0.20`),
 *   Antigravity Gemini 모두 두 창 실측값 존재·`[0, 1]` 범위·`!disabled`·미만료(`!resetTimeElapsed`)가 필수다.
 * - 리셋 예정 시각 경과 스냅샷은 새 잔여량 재수집 전까지 자동 허용하지 않고 Fail-Closed 차단한다.
 * - Codex 요금제는 최신 실측 `quota.planType`을 저장 `effectivePlanTier`/수동 설정보다 최우선 적용한다.
 * @param {any} profile
 * @param {Array<any>} activeCooldowns
 * @param {number} [asOfMs]
 */
export function evaluateAvailability(profile, activeCooldowns, asOfMs = Date.now()) {
  const policies = profile.policies || DEFAULT_ADVISOR_POLICY.providers;
  const guardrails = profile.guardrails || DEFAULT_ADVISOR_POLICY.guardrails;
  const providers = profile.providers || {};
  /** @type {string[]} */
  const warnings = [];

  const claudeCooldown = findMostSevereCooldown(activeCooldowns, "claude");
  const agyCooldown = findMostSevereCooldown(activeCooldowns, "antigravity");
  const codexCooldown = findMostSevereCooldown(activeCooldowns, "codex");
  const opencodeCooldown = findMostSevereCooldown(activeCooldowns, "opencode");

  const subscriptionErrorBlocked = Boolean(
    guardrails.blockOnSubscriptionError !== false &&
      claudeCooldown &&
      (claudeCooldown.reason === "billing_error" || claudeCooldown.reason === "auth_error")
  );

  // 1) 로컬 Claude
  const claudeP = providers.claude || {};
  let claudeAvailable = true;
  let claudeBlockedReason = null;
  if (policies.claude === "disabled") {
    claudeAvailable = false;
    claudeBlockedReason = "policy:disabled";
  } else if (!claudeP.oauthEligible) {
    claudeAvailable = false;
    claudeBlockedReason = claudeP.expired ? "oauth:expired" : "oauth:ineligible";
  } else if (claudeCooldown) {
    claudeAvailable = false;
    claudeBlockedReason = `cooldown:${claudeCooldown.reason}`;
  }

  // 2) Antigravity 3P (무료 3P Opus 단독 중간 쿠션: 3p-weekly >= 0.25 & 3p-5h >= 0.20, 두 창 실측 필수, allow3pSonnet 영구 false)
  const agyP = providers.antigravity || {};
  const agyQuota = agyP.quota || null;
  const allow3pSonnet = false;
  const min3pWeeklyHard = normalizeFractionGuardrail(
    guardrails.min3pWeeklyFraction,
    DEFAULT_ADVISOR_POLICY.guardrails.min3pWeeklyFraction,
    DEFAULT_ADVISOR_POLICY.guardrails.min3pWeeklyFraction
  );
  const min3pWeeklyOpus = normalizeFractionGuardrail(
    guardrails.min3pWeeklyOpusFraction,
    DEFAULT_ADVISOR_POLICY.guardrails.min3pWeeklyOpusFraction,
    DEFAULT_ADVISOR_POLICY.guardrails.min3pWeeklyOpusFraction
  );
  const min3p5h = normalizeFractionGuardrail(
    guardrails.min3p5hFraction,
    DEFAULT_ADVISOR_POLICY.guardrails.min3p5hFraction,
    DEFAULT_ADVISOR_POLICY.guardrails.min3p5hFraction
  );
  let threePAvailable = true;
  let threePBlockedReason = null;
  let threePWeeklyDepleted = false;
  let threePWeeklyFrozen = false;
  let surplusRecoveryEligible = false;
  let threePOpusAvailable = guardrails.allow3pOpus === true;
  let threePOpusDowngradedReason = threePOpusAvailable ? null : "guardrail:allow3pOpus_false";

  if (policies.antigravity === "disabled") {
    threePAvailable = false;
    threePOpusAvailable = false;
    threePBlockedReason = "policy:disabled";
  } else if (!agyP.oauthEligible) {
    threePAvailable = false;
    threePOpusAvailable = false;
    threePBlockedReason = "oauth:ineligible";
  } else if (agyCooldown) {
    threePAvailable = false;
    threePOpusAvailable = false;
    threePBlockedReason = `cooldown:${agyCooldown.reason}`;
  } else if (subscriptionErrorBlocked) {
    threePAvailable = false;
    threePOpusAvailable = false;
    threePBlockedReason = `subscription_error_blocked:${claudeCooldown.reason}`;
  } else if (!agyQuota || typeof agyQuota !== "object") {
    threePAvailable = false;
    threePOpusAvailable = false;
    threePBlockedReason = "fail_closed:3p_quota_unknown";
  } else {
    const w3p = agyQuota["3p-weekly"];
    const h3p = agyQuota["3p-5h"];
    const dual3p = evaluateDualWindowQuota({
      weekly: w3p,
      fiveHour: h3p,
      asOfMs,
      minWeekly: min3pWeeklyOpus,
      min5h: min3p5h,
      inclusive: true,
      hardWeeklyFloor: min3pWeeklyHard,
      prefix: "3p",
    });
    if (dual3p.warnings.length > 0) {
      warnings.push(...dual3p.warnings);
    }
    if (!dual3p.ok) {
      threePAvailable = false;
      threePOpusAvailable = false;
      threePWeeklyDepleted =
        dual3p.hardBlocked ||
        (dual3p.weeklyFraction !== null && dual3p.weeklyFraction <= min3pWeeklyHard);
      threePWeeklyFrozen = dual3p.weeklyFrozen;
      threePBlockedReason = dual3p.reason;
      threePOpusDowngradedReason = dual3p.reason;
    }

    // 리셋 48시간 이내 >= 0.50 잉여 회수 로직(두 창 정상 통과 + 동결 임계치 >= 0.25 정합)
    const surplusCfg = DEFAULT_MODEL_POLICY.reviewLadder?.tier2ThreePOpus?.surplusRecovery;
    if (
      surplusCfg?.enabled &&
      threePAvailable &&
      threePOpusAvailable &&
      w3p &&
      dual3p.weeklyFraction !== null &&
      dual3p.weeklyFraction >= Math.max(surplusCfg.minRemainingFraction ?? 0.5, min3pWeeklyOpus) &&
      typeof w3p.resetTime === "string"
    ) {
      try {
        const resetMs = parseStrictIsoWithTz(w3p.resetTime, "resetTime").ms;
        const hoursLeft = (resetMs - asOfMs) / 3_600_000;
        if (hoursLeft > 0 && hoursLeft <= (surplusCfg.withinResetHours ?? 48)) {
          surplusRecoveryEligible = true;
        }
      } catch {
        // 비엄격 resetTime은 잉여 회수 미적용
      }
    }
  }
  if (!threePAvailable || (!threePOpusAvailable && !allow3pSonnet)) {
    threePAvailable = false;
    threePOpusAvailable = false;
    if (!threePBlockedReason) {
      threePBlockedReason = threePOpusDowngradedReason || "guardrail:3p_unavailable";
    }
  }

  // 3) Antigravity Gemini (Ultra 3축 이중 가드 + 미확인/범위밖/만료 Fail-Closed 차단)
  let geminiAvailable = true;
  let geminiBlockedReason = null;
  let geminiWeeklyEffective = null;
  let gemini5hEffective = null;
  if (policies.antigravity === "disabled") {
    geminiAvailable = false;
    geminiBlockedReason = "policy:disabled";
  } else if (!agyP.oauthEligible) {
    geminiAvailable = false;
    geminiBlockedReason = "oauth:ineligible";
  } else if (agyCooldown) {
    geminiAvailable = false;
    geminiBlockedReason = `cooldown:${agyCooldown.reason}`;
  } else if (!agyQuota || typeof agyQuota !== "object") {
    geminiAvailable = false;
    geminiBlockedReason = "fail_closed:gemini_quota_unknown";
  } else {
    const gw = agyQuota["gemini-weekly"];
    const g5 = agyQuota["gemini-5h"];
    const gwElapsed = isResetTimeElapsed(gw?.resetTime, asOfMs);
    const g5Elapsed = isResetTimeElapsed(g5?.resetTime, asOfMs);

    if (gwElapsed) {
      warnings.push(
        `Antigravity gemini-weekly 스냅샷의 resetTime(${gw.resetTime})이 기준 시각보다 경과해 만료되었습니다(실시간 재수집 전 Fail-Closed 차단).`
      );
    }
    if (g5Elapsed) {
      warnings.push(
        `Antigravity gemini-5h 스냅샷의 resetTime(${g5.resetTime})이 기준 시각보다 경과해 만료되었습니다(실시간 재수집 전 Fail-Closed 차단).`
      );
    }

    geminiWeeklyEffective =
      gw && !gw.disabled && !gwElapsed && isValidQuotaFraction(gw.remainingFraction)
        ? gw.remainingFraction
        : null;
    gemini5hEffective =
      g5 && !g5.disabled && !g5Elapsed && isValidQuotaFraction(g5.remainingFraction)
        ? g5.remainingFraction
        : null;

    if (geminiWeeklyEffective === null || gemini5hEffective === null) {
      geminiAvailable = false;
      geminiBlockedReason =
        gwElapsed || g5Elapsed
          ? "fail_closed:gemini_reset_elapsed"
          : "fail_closed:gemini_quota_unknown";
    } else if (geminiWeeklyEffective < 0.05) {
      geminiAvailable = false;
      geminiBlockedReason =
        geminiWeeklyEffective <= 0
          ? "quota:gemini-weekly_exhausted"
          : "quota:gemini_critical_auto_invoke_blocked";
    } else if (gemini5hEffective < 0.1) {
      geminiAvailable = false;
      geminiBlockedReason =
        gemini5hEffective <= 0
          ? "quota:gemini-5h_exhausted"
          : "quota:gemini_critical_auto_invoke_blocked";
    }
  }
  const antigravityTier = evaluateAntigravityTier({
    weeklyFraction: geminiWeeklyEffective,
    burst5hFraction: gemini5hEffective,
    failClosedOnUnknown: true,
  });
  if (antigravityTier.autoInvokeBlocked) {
    geminiAvailable = false;
    if (!geminiBlockedReason) {
      geminiBlockedReason =
        antigravityTier.quotaInvalid || antigravityTier.quotaUnknown
          ? "fail_closed:gemini_quota_unknown_or_invalid"
          : "quota:gemini_critical_auto_invoke_blocked";
    }
  }

  // 4) Codex (최신 실측 quota.planType 최우선 · Plus/Pro 허용 · weekly > 0.20 & 5h > 0.20 두 창 실측 필수 · 만료 Fail-Closed)
  const codexP = providers.codex || {};
  const liveQuotaPlan =
    typeof codexP.quota?.planType === "string" && codexP.quota.planType.trim()
      ? codexP.quota.planType.trim().toLowerCase()
      : null;
  const detectedCodexPlan =
    typeof codexP.detectedPlanTier === "string" && codexP.detectedPlanTier.trim()
      ? codexP.detectedPlanTier.trim().toLowerCase()
      : null;
  const storedEffectivePlan =
    typeof codexP.effectivePlanTier === "string" && codexP.effectivePlanTier.trim()
      ? codexP.effectivePlanTier.trim().toLowerCase()
      : null;

  const unresolvedCodexPlanSources = new Set([
    "live_quota_plan_unknown",
    "plan_type_conflict",
    "latest_source_plan_unknown",
    "plan_type_timestamp_unverified",
  ]);
  let codexPlanType = null;
  let codexPlanConflictBlocked = false;
  if (liveQuotaPlan) {
    codexPlanType = liveQuotaPlan;
    if (storedEffectivePlan && storedEffectivePlan !== liveQuotaPlan) {
      warnings.push(
        `Codex 저장 effectivePlanTier(${storedEffectivePlan})보다 최신 실측 quota.planType(${liveQuotaPlan})을 최우선 적용했습니다.`
      );
    }
  } else if (
    codexP.livePlanObservedMissing === true ||
    unresolvedCodexPlanSources.has(String(codexP.planTierSource || "")) ||
    unresolvedCodexPlanSources.has(String(codexP.livePlanUnresolvedSource || "")) ||
    unresolvedCodexPlanSources.has(String(codexP.quota?.planTypeSource || "")) ||
    (codexP.planTierSource === "live_quota_observed" && !liveQuotaPlan)
  ) {
    // 최신 실시간 관측에 plan_type이 누락된 경우 이전 detected/effective/수동 설정으로 승계하지 않는다(Fail-Closed).
    codexPlanType = null;
    warnings.push(
      "Codex 최신 할당량 관측에 plan_type이 누락되어 이전 요금제 승계를 차단했습니다(Fail-Closed)."
    );
  } else if (detectedCodexPlan) {
    codexPlanType = detectedCodexPlan;
    if (storedEffectivePlan && storedEffectivePlan !== detectedCodexPlan) {
      warnings.push(
        `Codex 저장 effectivePlanTier(${storedEffectivePlan})보다 실측 detectedPlanTier(${detectedCodexPlan})을 우선 적용했습니다.`
      );
    }
  } else if (storedEffectivePlan) {
    // 수동 오버라이드 단독으로는 Pro(xhigh) 권한 상향을 허용하지 않는다(Fail-Closed).
    if (codexP.planTierSource === "manual_override" && storedEffectivePlan === "pro") {
      codexPlanConflictBlocked = true;
      codexPlanType = null;
      warnings.push(
        "Codex 실측 plan_type 없이 수동 설정(manual_override=pro)만으로 권한을 상향할 수 없어 Fail-Closed 차단했습니다."
      );
    } else {
      codexPlanType = storedEffectivePlan;
    }
  }

  const ssotAllowedPlanSet = new Set(DEFAULT_ADVISOR_POLICY.guardrails.codexAllowedPlanTypes);
  const allowedCodexPlans = new Set(
    Array.isArray(guardrails.codexAllowedPlanTypes) && guardrails.codexAllowedPlanTypes.length > 0
      ? guardrails.codexAllowedPlanTypes
          .map((p) => String(p).trim().toLowerCase())
          .filter((p) => ssotAllowedPlanSet.has(p))
      : DEFAULT_ADVISOR_POLICY.guardrails.codexAllowedPlanTypes
  );
  if (allowedCodexPlans.size === 0) {
    for (const p of DEFAULT_ADVISOR_POLICY.guardrails.codexAllowedPlanTypes) {
      allowedCodexPlans.add(p);
    }
  }
  const minCodexWeekly = normalizeFractionGuardrail(
    guardrails.minCodexWeeklyFraction,
    DEFAULT_ADVISOR_POLICY.guardrails.minCodexWeeklyFraction,
    DEFAULT_ADVISOR_POLICY.guardrails.minCodexWeeklyFraction
  );
  const minCodex5h = normalizeFractionGuardrail(
    guardrails.minCodex5hFraction,
    DEFAULT_ADVISOR_POLICY.guardrails.minCodex5hFraction,
    DEFAULT_ADVISOR_POLICY.guardrails.minCodex5hFraction
  );
  const strictCodexGate = policies.codex === "enabled" && guardrails.allowCodexAstra !== false;

  let codexAvailable = true;
  let codexBlockedReason = null;
  if (policies.codex === "disabled") {
    codexAvailable = false;
    codexBlockedReason = "policy:disabled";
  } else if (!codexP.oauthEligible) {
    codexAvailable = false;
    codexBlockedReason = "oauth:ineligible";
  } else if (codexCooldown) {
    codexAvailable = false;
    codexBlockedReason = `cooldown:${codexCooldown.reason}`;
  } else if (codexPlanConflictBlocked) {
    codexAvailable = false;
    codexBlockedReason = "fail_closed:codex_manual_pro_escalation_blocked";
  } else if (strictCodexGate && (!codexPlanType || !allowedCodexPlans.has(codexPlanType))) {
    // 실측 plan_type 미확인/오류/미지원(예: free) 시 Fail-Closed
    codexAvailable = false;
    codexBlockedReason = codexPlanType
      ? `fail_closed:codex_plan_type_disallowed:${codexPlanType}`
      : "fail_closed:codex_plan_type_unknown";
  } else if (!codexP.quota || typeof codexP.quota !== "object") {
    // 할당량 소스 미확인 시 Fail-Closed
    codexAvailable = false;
    codexBlockedReason = "fail_closed:codex_quota_unknown";
  } else {
    const cp = codexP.quota.primary;
    const cs = codexP.quota.secondary;
    if (codexP.quota.rateLimitReachedType) {
      codexAvailable = false;
      codexBlockedReason = `quota:${codexP.quota.rateLimitReachedType}`;
      if (isResetTimeElapsed(cp?.resetTime, asOfMs) || isResetTimeElapsed(cs?.resetTime, asOfMs)) {
        warnings.push(
          `Codex 세션 스냅샷의 resetTime이 경과했으나 새 잔여량 재수집 전까지 소진 상태(${codexP.quota.rateLimitReachedType})를 Fail-Closed 유지합니다.`
        );
      }
    } else {
      const dualCodex = evaluateDualWindowQuota({
        weekly: cs,
        fiveHour: cp,
        asOfMs,
        minWeekly: minCodexWeekly,
        min5h: minCodex5h,
        inclusive: false,
        prefix: "codex",
      });
      if (dualCodex.warnings.length > 0) {
        warnings.push(...dualCodex.warnings);
      }
      if (!dualCodex.ok) {
        codexAvailable = false;
        codexBlockedReason = dualCodex.reason;
      }
    }
  }

  // 5) OpenCode OAuth
  const opencodeP = providers.opencode || {};
  let opencodeAvailable = true;
  let opencodeBlockedReason = null;
  if (policies.opencode === "disabled") {
    opencodeAvailable = false;
    opencodeBlockedReason = "policy:disabled";
  } else if (!opencodeP.oauthEligible || !Array.isArray(opencodeP.models) || opencodeP.models.length === 0) {
    opencodeAvailable = false;
    opencodeBlockedReason = "oauth:ineligible";
  } else if (opencodeCooldown) {
    opencodeAvailable = false;
    opencodeBlockedReason = `cooldown:${opencodeCooldown.reason}`;
  }

  return {
    subscriptionErrorBlocked,
    warnings,
    antigravityTier,
    claude: { availableNow: claudeAvailable, blockedReason: claudeBlockedReason, cooldown: claudeCooldown },
    antigravity3p: {
      availableNow: threePAvailable,
      blockedReason: threePBlockedReason,
      weeklyDepleted: threePWeeklyDepleted,
      weeklyFrozen: threePWeeklyFrozen,
      surplusRecoveryEligible,
      cooldown: agyCooldown,
      opusAvailable: threePAvailable && threePOpusAvailable,
      opusDowngradedReason: threePOpusDowngradedReason,
    },
    antigravityGemini: {
      availableNow: geminiAvailable,
      blockedReason: geminiBlockedReason,
      cooldown: agyCooldown,
      weeklyFraction: geminiWeeklyEffective,
      burst5hFraction: gemini5hEffective,
      tier: antigravityTier.effectiveTier,
    },
    codex: {
      availableNow: codexAvailable,
      blockedReason: codexBlockedReason,
      cooldown: codexCooldown,
      planType: codexPlanType,
    },
    opencode: { availableNow: opencodeAvailable, blockedReason: opencodeBlockedReason, cooldown: opencodeCooldown },
  };
}

/**
 * 표준 워커 후보 객체를 생성한다.
 * @param {{
 *   provider: string,
 *   agent: string,
 *   model: string,
 *   effort: string | null,
 *   timeoutMs?: number | null,
 *   family: string,
 *   availableNow: boolean,
 *   blockedReason?: string | null,
 *   sameFamilyFallback?: boolean,
 *   requiresTrackAOnFallback?: boolean,
 *   requiresOwnerConfirmationOnFallback?: boolean,
 *   quotaBucket?: string | null,
 *   max3pModel?: string | null,
 *   blockOnSubscriptionError?: boolean,
 *   emergencyOnly?: boolean,
 *   maxCodexModel?: string | null,
 * }} spec
 */
function makeCandidate(spec) {
  const timeoutMs = Number.isInteger(spec.timeoutMs) ? spec.timeoutMs : null;
  const is3p =
    spec.quotaBucket === "3p-weekly" ||
    spec.useG1Credits === false ||
    (String(spec.agent || "").trim().toLowerCase() === "antigravity" &&
      String(spec.family || "").trim().toLowerCase() === "anthropic");
  const allowLocalClaudeCompat =
    String(spec.provider || "").trim().toLowerCase() === "claude" &&
    String(spec.agent || "").trim().toLowerCase() === "claude" &&
    String(spec.model || "").trim().toLowerCase() === "claude-sonnet-5-5";
  const cliArgs = buildWorkerCliArgs({
    agent: spec.agent,
    model: spec.model,
    effort: spec.effort,
    timeoutMs,
    is3p,
    quotaBucket: spec.quotaBucket ?? null,
    useG1Credits: is3p ? false : null,
    allowLocalClaudeCompat,
  });
  const botSetCliArgs = buildBotSetCliArgs({
    agent: spec.agent,
    model: spec.model,
    effort: spec.effort,
    allowLocalClaudeCompat,
  });
  const candidate = {
    provider: spec.provider,
    agent: spec.agent,
    model: spec.model,
    effort: spec.effort ?? null,
    timeoutMs,
    cliArgs,
    botSetCliArgs,
    cliSyntax: {
      workerStart: [...cliArgs],
      botSet: [...botSetCliArgs],
    },
    family: spec.family,
    availableNow: Boolean(spec.availableNow),
    blockedReason: spec.blockedReason ?? null,
    sameFamilyFallback: Boolean(spec.sameFamilyFallback),
  };
  if (spec.quotaBucket !== undefined) candidate.quotaBucket = spec.quotaBucket;
  if (spec.max3pModel !== undefined) candidate.max3pModel = spec.max3pModel;
  if (is3p) {
    candidate.useG1Credits = false;
    candidate.settings = { useG1Credits: false };
  }
  if (spec.allow3pSonnet !== undefined) {
    candidate.allow3pSonnet = Boolean(spec.allow3pSonnet);
  }
  if (spec.surplusRecoveryEligible !== undefined) {
    candidate.surplusRecoveryEligible = Boolean(spec.surplusRecoveryEligible);
  }
  if (spec.blockOnSubscriptionError !== undefined) {
    candidate.blockOnSubscriptionError = Boolean(spec.blockOnSubscriptionError);
  }
  if (spec.emergencyOnly !== undefined) {
    candidate.emergencyOnly = Boolean(spec.emergencyOnly);
  }
  if (spec.maxCodexModel !== undefined) {
    candidate.maxCodexModel = spec.maxCodexModel;
  }
  if (spec.planType !== undefined) {
    candidate.planType = spec.planType;
  }
  if (spec.effortCap !== undefined) {
    candidate.effortCap = spec.effortCap;
  }
  if (spec.requiresEvidenceCitation !== undefined) {
    candidate.requiresEvidenceCitation = Boolean(spec.requiresEvidenceCitation);
  }
  if (Array.isArray(spec.evidenceCitationRequirements) && spec.evidenceCitationRequirements.length > 0) {
    candidate.evidenceCitationRequirements = [...spec.evidenceCitationRequirements];
  }
  if (spec.requiresTrackAOnFallback !== undefined) {
    candidate.requiresTrackAOnFallback = Boolean(spec.requiresTrackAOnFallback);
  }
  if (spec.requiresOwnerConfirmationOnFallback !== undefined) {
    candidate.requiresOwnerConfirmationOnFallback = Boolean(spec.requiresOwnerConfirmationOnFallback);
  }
  candidate.aaScore = spec.aaScore ?? null;
  candidate.aaMetrics = spec.aaMetrics ?? null;
  candidate.sourceUrl = spec.sourceUrl ?? null;
  return candidate;
}

/**
 * 모델 ID에서 effort 접미사(`high`/`xhigh`/`max`/`medium`/`low`/`persistent`)를 추출한다.
 * @param {string} modelId
 * @returns {string | null}
 */
function extractLocalModelEffort(modelId) {
  const m = /-(max|xhigh|high|medium|low|persistent)$/i.exec(String(modelId ?? "").trim());
  return m ? m[1].toLowerCase() : null;
}

/**
 * 저장된 프로파일에서 특정 공급자/모델의 Artificial Analysis 매칭 정보를 조회한다.
 * @param {any} profile
 * @param {string} provider
 * @param {string} modelId
 * @returns {any | null}
 */
function lookupModelAaMetrics(profile, provider, modelId) {
  const pObj = profile?.providers?.[provider];
  if (!pObj || typeof pObj !== "object") return null;
  const fromMap = pObj.artificialAnalysis?.[modelId];
  if (fromMap && typeof fromMap === "object" && fromMap.matched === true) {
    return fromMap;
  }
  if (provider === "antigravity" && Array.isArray(pObj.models)) {
    const found = pObj.models.find(
      (m) => m && typeof m === "object" && m.id === modelId && m.artificialAnalysis?.matched === true
    );
    if (found) return found.artificialAnalysis;
  }
  return null;
}

/**
 * 추천 후보 객체에 `aaScore`, `aaMetrics`, `sourceUrl` 필드를 일관되게 부착한다.
 * @param {any} candidate
 * @param {any | null} aaMetrics
 * @param {"pr_review" | "decision_panel" | "design_consult"} task
 * @param {"standard" | "high"} effectiveRisk
 * @returns {any}
 */
function attachAaFields(candidate, aaMetrics, task, effectiveRisk) {
  if (!candidate || typeof candidate !== "object") return candidate;
  if (!aaMetrics || aaMetrics.matched !== true) {
    candidate.aaScore = null;
    candidate.aaMetrics = null;
    candidate.sourceUrl = null;
    return candidate;
  }
  const scored = computeArtificialAnalysisTaskScores(aaMetrics, { task });
  const aaScore = scored.hasAaScore
    ? effectiveRisk === "high"
      ? scored.aaQualityScore
      : scored.aaEfficiencyScore
    : null;
  candidate.aaScore = aaScore;
  candidate.aaMetrics = {
    intelligenceIndex: finiteNumberOrNull(aaMetrics.intelligenceIndex),
    frontierCode2: finiteNumberOrNull(aaMetrics.frontierCode2),
    terminalBench41: finiteNumberOrNull(aaMetrics.terminalBench41),
    nonHallucination: finiteNumberOrNull(aaMetrics.nonHallucination),
    blendedPrice1m: finiteNumberOrNull(aaMetrics.blendedPrice1m),
  };
  candidate.sourceUrl =
    typeof aaMetrics.sourceUrl === "string" && aaMetrics.sourceUrl.trim()
      ? aaMetrics.sourceUrl.trim()
      : aaMetrics.releaseSlug
        ? `${ARTIFICIAL_ANALYSIS_URLS.modelBase}/${aaMetrics.releaseSlug}`
        : null;
  return candidate;
}

/**
 * 허용된 후보 목록을 Artificial Analysis 작업별 점수(`high` -> 품질, `standard` -> 3:1 효율)로 정렬한다.
 * AA 매칭이 없는 후보는 뒤로 배치하며, 전체가 미매칭이면 기존 정적 티어 순서(`staticTierRank`)를 유지한다.
 * `opts.enforceStaticTierFirst === true`인 경우(예: 고위험 `pr_review` 로컬 Claude 풀,
 * 표준 위험 `decision_panel`·`design_consult` Google `Neon` 하한 풀)에는
 * AA 매칭 여부나 점수 역전보다 정적 티어(`staticTierRank`)를 최우선으로 보장해 하향 정렬을 차단한다.
 *
 * @param {Array<{ candidate: any, aaMetrics: any | null, staticTierRank: number }>} items
 * @param {"pr_review" | "decision_panel" | "design_consult"} task
 * @param {"standard" | "high"} effectiveRisk
 * @param {{ enforceStaticTierFirst?: boolean }} [opts]
 * @returns {Array<any>}
 */
function rankCandidatesByAa(items, task, effectiveRisk, opts = {}) {
  const enforceStaticTierFirst = Boolean(opts?.enforceStaticTierFirst);
  const enriched = items.map((item) => {
    const scored = item.aaMetrics?.matched
      ? computeArtificialAnalysisTaskScores(item.aaMetrics, { task })
      : null;
    return {
      ...item,
      scored,
      hasAa: scored?.hasAaScore ? 0 : 1,
      quality: scored?.aaQualityScore ?? -Infinity,
      efficiency: scored?.aaEfficiencyScore ?? -Infinity,
      tb41: finiteNumberOrNull(item.aaMetrics?.terminalBench41) ?? -Infinity,
      ii: finiteNumberOrNull(item.aaMetrics?.intelligenceIndex) ?? -Infinity,
    };
  });

  enriched.sort((a, b) => {
    if (enforceStaticTierFirst && a.staticTierRank !== b.staticTierRank) {
      return a.staticTierRank - b.staticTierRank;
    }
    if (a.hasAa !== b.hasAa) return a.hasAa - b.hasAa;
    if (a.hasAa === 0 && b.hasAa === 0) {
      if (effectiveRisk === "high") {
        if (b.quality !== a.quality) return b.quality - a.quality;
        if (b.tb41 !== a.tb41) return b.tb41 - a.tb41;
        if (b.ii !== a.ii) return b.ii - a.ii;
      } else {
        if (b.efficiency !== a.efficiency) return b.efficiency - a.efficiency;
        if (b.quality !== a.quality) return b.quality - a.quality;
        if (b.ii !== a.ii) return b.ii - a.ii;
      }
    }
    if (a.staticTierRank !== b.staticTierRank) return a.staticTierRank - b.staticTierRank;
    return cmpStr(a.candidate.model, b.candidate.model);
  });

  return enriched.map((entry) => attachAaFields(entry.candidate, entry.aaMetrics, task, effectiveRisk));
}

/**
 * Antigravity Google(Gemini) 허용 모델 풀을 AA 점수로 정렬해 반환한다(2-Phase 오케스트레이터 제외).
 * @param {any} profile
 * @param {any} avail
 * @param {"pr_review" | "decision_panel" | "design_consult"} task
 * @param {"standard" | "high"} effectiveRisk
 * @param {{ baseStaticRank?: number }} [opts]
 * @returns {Array<any>}
 */
function buildGoogleCandidatePool(profile, avail, task, effectiveRisk, opts = {}) {
  const baseRank = opts.baseStaticRank ?? 0;
  const agyP = profile?.providers?.antigravity || {};
  const rawModels = Array.isArray(agyP.models) ? agyP.models : [];
  /** @type {string[]} */
  const modelIds = [];
  for (const m of rawModels) {
    const id = typeof m === "string" ? m : m?.id;
    if (!id || isOrchestratorModel(id)) continue;
    const fam = typeof m === "object" && m.family ? m.family : id.toLowerCase().startsWith("gemini") ? "google" : "unknown";
    if (fam === "google" && !modelIds.includes(id)) {
      modelIds.push(id);
    }
  }
  if (modelIds.length === 0) {
    modelIds.push(
      "gemini-4-carbon-high",
      "gemini-4-neon-xhigh",
      "gemini-4-neon-high",
      "gemini-helium-xhigh",
      "gemini-helium-high",
      "gemini-4-hydrogen-high"
    );
  }

  // Antigravity Ultra 3축 티어 연동:
  // - high 위험: Green/Yellow -> Carbon High, Red -> Carbon Medium(고위험 읽기)
  // - standard: Green(weekly>=50% & 5h>=35%) -> Neon XHigh, Yellow -> Neon High(xhigh·Carbon 억제), Red -> Helium High
  const ultraTier = avail?.antigravityTier?.effectiveTier ?? "yellow";
  let effectiveModelIds = modelIds;
  if (effectiveRisk !== "high") {
    if (ultraTier === "green") {
      const nonCarbonIds = modelIds.filter((id) => !/(?:^|-)carbon(?:$|-)/i.test(id));
      if (nonCarbonIds.length > 0) effectiveModelIds = nonCarbonIds;
    } else if (ultraTier === "red") {
      const redIds = modelIds.filter((id) => !/(?:^|-)carbon-high$/i.test(id) && !/-xhigh$/i.test(id));
      if (redIds.length > 0) effectiveModelIds = redIds;
    } else {
      const standardDietIds = modelIds.filter(
        (id) => !/(?:^|-)carbon(?:$|-)/i.test(id) && !/-xhigh$/i.test(id)
      );
      if (standardDietIds.length > 0) {
        effectiveModelIds = standardDietIds;
      } else {
        const nonCarbonIds = modelIds.filter((id) => !/(?:^|-)carbon(?:$|-)/i.test(id));
        if (nonCarbonIds.length > 0) effectiveModelIds = nonCarbonIds;
      }
    }
  } else if (ultraTier === "red") {
    const redHighIds = modelIds.filter((id) => !/(?:^|-)carbon-high$/i.test(id) && !/-xhigh$/i.test(id));
    if (redHighIds.length > 0) effectiveModelIds = redHighIds;
  }

  /** @param {string} id */
  const getStaticRank = (id) => {
    const lower = id.toLowerCase();
    if (effectiveRisk === "high") {
      if (ultraTier === "red") {
        if (lower === "gemini-4-carbon-medium") return 0;
        if (lower === "gemini-helium-high") return 1;
        if (lower === "gemini-4-neon-high") return 2;
        if (lower === "gemini-4-hydrogen-high") return 4;
      }
      if (lower === "gemini-4-carbon-high") return 0;
      if (lower === "gemini-4-neon-xhigh") return 1;
      if (lower === "gemini-4-neon-high") return 2;
      if (lower === "gemini-helium-xhigh") return 3;
      if (lower === "gemini-4-carbon-medium") return 4;
      if (lower === "gemini-helium-high") return 5;
      if (lower === "gemini-4-hydrogen-high") return 8;
    } else if (ultraTier === "green") {
      if (lower === "gemini-4-neon-xhigh") return 0;
      if (lower === "gemini-4-neon-high") return 1;
      if (lower === "gemini-helium-high") return 2;
      if (lower === "gemini-4-hydrogen-high") return 3;
      if (lower === "gemini-helium-xhigh") return 4;
      if (lower === "gemini-4-carbon-high") return 6;
    } else if (ultraTier === "red") {
      if (lower === "gemini-helium-high") return 0;
      if (lower === "gemini-4-carbon-medium") return 1;
      if (lower === "gemini-4-hydrogen-high") return 2;
      if (lower === "gemini-4-neon-high") return 3;
    } else {
      if (lower === "gemini-4-neon-high") return 0;
      if (lower === "gemini-helium-high") return 1;
      if (lower === "gemini-4-hydrogen-high") return 2;
      if (lower === "gemini-4-neon-xhigh") return 3;
      if (lower === "gemini-helium-xhigh") return 4;
      if (lower === "gemini-4-carbon-high") return 6;
    }
    const eff = extractLocalModelEffort(lower);
    if (eff === "xhigh" || eff === "high" || eff === "max") return 10;
    if (eff === "medium") {
      if (effectiveRisk !== "high" && (task === "design_consult" || task === "decision_panel")) {
        if (/(?:^|-)neon(?:$|-)/i.test(lower)) return 20;
        if (/(?:^|-)helium(?:$|-)/i.test(lower)) return 21;
        if (/(?:^|-)hydrogen(?:$|-)/i.test(lower)) return 22;
      }
      return 25;
    }
    if (effectiveRisk !== "high" && (task === "design_consult" || task === "decision_panel")) {
      if (/(?:^|-)neon(?:$|-)/i.test(lower)) return 30;
      if (/(?:^|-)helium(?:$|-)/i.test(lower)) return 31;
      if (/(?:^|-)hydrogen(?:$|-)/i.test(lower)) return 32;
    }
    return 35;
  };

  const items = effectiveModelIds.map((modelId) => ({
    candidate: makeCandidate({
      provider: "antigravity",
      agent: "antigravity",
      model: modelId,
      effort: extractLocalModelEffort(modelId) || "high",
      family: "google",
      availableNow: avail.antigravityGemini.availableNow,
      blockedReason: avail.antigravityGemini.blockedReason,
      sameFamilyFallback: false,
    }),
    aaMetrics: lookupModelAaMetrics(profile, "antigravity", modelId),
    staticTierRank: baseRank + getStaticRank(modelId),
  }));

  const enforceStaticTierFirst =
    effectiveRisk !== "high" || ultraTier === "red";
  return rankCandidatesByAa(items, task, effectiveRisk, { enforceStaticTierFirst });
}

/**
 * 로컬 OAuth Claude 허용 모델 풀을 AA 점수로 정렬해 반환한다.
 * @param {any} profile
 * @param {any} avail
 * @param {"pr_review" | "decision_panel" | "design_consult"} task
 * @param {"standard" | "high"} effectiveRisk
 * @param {{ baseStaticRank?: number }} [opts]
 * @returns {Array<any>}
 */
function buildLocalClaudePool(profile, avail, task, effectiveRisk, opts = {}) {
  const baseRank = opts.baseStaticRank ?? 0;
  const claudeP = profile?.providers?.claude || {};
  const rawModels = Array.isArray(claudeP.models) && claudeP.models.length > 0
    ? claudeP.models
    : ["claude-opus-5-5", "claude-sonnet-5-5"];

  /** @type {string[]} */
  const modelIds = [];
  for (const m of rawModels) {
    const id = typeof m === "string" ? m : m?.id;
    if (id && !isOrchestratorModel(id) && !modelIds.includes(id)) {
      modelIds.push(id);
    }
  }
  if (modelIds.length === 0) {
    modelIds.push("claude-opus-5-5", "claude-sonnet-5-5");
  }

  /** @param {string} id */
  const getStaticRank = (id) => {
    const lower = id.toLowerCase();
    if (effectiveRisk === "high") {
      if (lower.includes("opus")) return 0;
      if (lower.includes("sonnet")) return 1;
      return 5;
    }
    if (lower.includes("sonnet")) return 0;
    if (lower.includes("opus")) return 1;
    return 5;
  };

  const items = modelIds.map((modelId) => ({
    candidate: makeCandidate({
      provider: "claude",
      agent: "claude",
      model: modelId,
      effort: "high",
      timeoutMs: 600000,
      family: "anthropic",
      availableNow: avail.claude.availableNow,
      blockedReason: avail.claude.blockedReason,
      sameFamilyFallback: false,
    }),
    aaMetrics: lookupModelAaMetrics(profile, "claude", modelId),
    staticTierRank: baseRank + getStaticRank(modelId),
  }));

  const enforceStaticTierFirst = task === "pr_review" && effectiveRisk === "high";
  return rankCandidatesByAa(items, task, effectiveRisk, { enforceStaticTierFirst });
}

/**
 * Antigravity 3P 후보 풀을 SSOT 가드(`allow3pOpus`, `allow3pSonnet: false`, `useG1Credits: false`, `blockOnSubscriptionError`) 준수 하에 정렬 반환한다.
 * @param {any} profile
 * @param {any} guardrails
 * @param {"standard" | "high"} effectiveRisk
 * @param {any} avail
 * @param {"pr_review" | "decision_panel" | "design_consult"} task
 * @returns {Array<any>}
 */
function build3pClaudePoolCandidates(profile, guardrails, effectiveRisk, avail, task) {
  if (avail.subscriptionErrorBlocked) {
    return [];
  }
  const allow3pOpus = guardrails.allow3pOpus === true;
  // SSOT 퇴출 정책: allow3pSonnet은 어떤 경로에서도 항상 false로 고정한다.
  const allow3pSonnet = false;
  const canUseOpus = allow3pOpus && avail.antigravity3p?.opusAvailable === true;

  if (!canUseOpus) {
    // Sonnet 5.5 퇴출(allow3pSonnet: false) 상태에서 Opus 미충족/동결 시 빈 풀 대신 비가용 Opus 메타 1건 반환
    if (!allow3pOpus) return [];
    const blockedOpusModel =
      typeof guardrails.max3pModel === "string" && !/sonnet/i.test(guardrails.max3pModel)
        ? guardrails.max3pModel
        : DEFAULT_3P_OPUS_MODEL;
    const blockedOpus = makeCandidate({
      provider: "antigravity",
      agent: "antigravity",
      model: blockedOpusModel,
      effort: "high",
      timeoutMs: 600000,
      family: "anthropic",
      availableNow: false,
      blockedReason:
        avail.antigravity3p?.blockedReason ||
        avail.antigravity3p?.opusDowngradedReason ||
        "quota:3p-weekly_frozen_below_0.25",
      sameFamilyFallback: false,
      quotaBucket: "3p-weekly",
      max3pModel: blockedOpusModel,
      allow3pSonnet: false,
      surplusRecoveryEligible: false,
      blockOnSubscriptionError: guardrails.blockOnSubscriptionError !== false,
      requiresEvidenceCitation: true,
      evidenceCitationRequirements: [...ANTI_HALLUCINATION_GUARDS.citationOrDowngrade.requiredFields],
    });
    return [attachAaFields(blockedOpus, lookupModelAaMetrics(profile, "antigravity", blockedOpus.model), task, effectiveRisk)];
  }

  const effectiveMax3pModel =
    typeof guardrails.max3pModel === "string" && !/sonnet/i.test(guardrails.max3pModel)
      ? guardrails.max3pModel
      : DEFAULT_3P_OPUS_MODEL;
  const agyP = profile?.providers?.antigravity || {};
  const rawModels = Array.isArray(agyP.models) ? agyP.models : [];

  /** @type {string[]} */
  const candidateIds = [];
  for (const m of rawModels) {
    const id = typeof m === "string" ? m : m?.id;
    if (!id || isOrchestratorModel(id)) continue;
    const is3pAnthropic =
      typeof m === "object"
        ? m.is3p === true && m.family === "anthropic"
        : id.toLowerCase().startsWith("claude-");
    if (!is3pAnthropic) continue;
    // 퇴출 모델 claude-sonnet-5-5* 영구 배제
    if (/claude-sonnet-5-5|\bsonnet\b/i.test(id)) continue;
    if (!candidateIds.includes(id)) candidateIds.push(id);
  }
  if (candidateIds.length === 0) {
    candidateIds.push(DEFAULT_3P_OPUS_MODEL);
  }

  const items = candidateIds.map((modelId) => {
    const lower = modelId.toLowerCase();
    let staticTierRank = 10;
    if (canUseOpus && lower === DEFAULT_3P_OPUS_MODEL) {
      staticTierRank = 0;
    } else if (lower === effectiveMax3pModel.toLowerCase()) {
      staticTierRank = 1;
    } else if (lower.includes("high")) {
      staticTierRank = 3;
    }
    const isOpus = lower.includes("opus");
    return {
      candidate: makeCandidate({
        provider: "antigravity",
        agent: "antigravity",
        model: modelId,
        effort: extractLocalModelEffort(modelId) || "high",
        timeoutMs: 600000,
        family: "anthropic",
        availableNow: avail.antigravity3p.availableNow,
        blockedReason: avail.antigravity3p.blockedReason,
        sameFamilyFallback: false,
        quotaBucket: "3p-weekly",
        max3pModel: effectiveMax3pModel,
        allow3pSonnet,
        surplusRecoveryEligible: Boolean(avail.antigravity3p?.surplusRecoveryEligible),
        blockOnSubscriptionError: guardrails.blockOnSubscriptionError !== false,
        ...(isOpus
          ? {
              requiresEvidenceCitation: true,
              evidenceCitationRequirements: [...ANTI_HALLUCINATION_GUARDS.citationOrDowngrade.requiredFields],
            }
          : {}),
      }),
      aaMetrics: lookupModelAaMetrics(profile, "antigravity", modelId),
      staticTierRank,
    };
  });

  return rankCandidatesByAa(items, task, effectiveRisk, { enforceStaticTierFirst: canUseOpus });
}

/**
 * `opencode` 모델 ID에서 `/` 뒤 모델 슬러그를 최우선으로 가문을 판별하고,
 * 미매칭 시에만 `/` 앞 공급자 접두사로 폴백한다.
 * (`github-copilot/gemini-*`, `google-vertex/gemini-*` 등 집계형 공급자 누출 차단)
 *
 * @param {string} modelId
 * @param {string} [fallbackPrefix]
 * @returns {string}
 */
function inferOpencodeModelFamily(modelId, fallbackPrefix = "") {
  const raw = String(modelId ?? "").trim().toLowerCase();
  const firstSlash = raw.indexOf("/");
  const rawPrefix = (
    firstSlash > 0 ? raw.slice(0, firstSlash) : String(fallbackPrefix ?? "").trim().toLowerCase()
  ).trim();
  const lastSlash = raw.lastIndexOf("/");
  const slug = (lastSlash >= 0 ? raw.slice(lastSlash + 1) : raw).trim();

  if (slug) {
    if (slug.startsWith("gemini")) return "google";
    if (slug.startsWith("claude")) return "anthropic";
    if (/^(?:gpt|codex)/.test(slug) || /^o[134](?:$|[-_./\d])/.test(slug)) return "openai";
  }

  if (rawPrefix === "google" || rawPrefix.startsWith("google-")) return "google";
  if (rawPrefix === "anthropic" || rawPrefix.startsWith("anthropic-")) return "anthropic";
  if (rawPrefix === "openai" || rawPrefix.startsWith("openai-")) return "openai";
  return rawPrefix || "unknown";
}

/** `allowCodexAstra === false`일 때 `maxCodexModel`(`gpt-6.2-sol`) 이하로 허용할 Codex 모델 화이트리스트 */
const CODEX_CAP_ALLOWED_MODELS = Object.freeze(
  new Set(["gpt-6.2-sol", "gpt-6.1-terra", "gpt-5.4", "gpt-5.3-codex"])
);

/**
 * `allowCodexAstra === false` 가드레일 하에서 Codex 모델이 상한(`maxCodexModel`) 이하 화이트리스트에 속하는지 판별한다.
 * @param {string} modelId
 * @param {string} maxCodexModel
 * @returns {boolean}
 */
function isCodexModelWithinCap(modelId, maxCodexModel) {
  const normalized = String(modelId ?? "").trim().toLowerCase();
  if (!normalized) return false;
  if (/\bastra\b/i.test(normalized.replace(/[._-]/g, " "))) return false;
  const cap = String(maxCodexModel || DEFAULT_ADVISOR_POLICY.guardrails.maxCodexModel)
    .trim()
    .toLowerCase();
  return normalized === cap || CODEX_CAP_ALLOWED_MODELS.has(normalized);
}

/**
 * `3p-weekly <= min3pWeeklyFraction(5%)` 긴급 구간 및 단순 문서·서식·경량 재검증(`docs_chore` 등)에서
 * `codex: emergency_only` 비상 슬롯 허용 경계를 판별한다.
 * - `3p-weekly <= 5%` 고갈 구간에서는 고위험 금융·보안 PR(`pr_review` high) 및 고위험 블라인드 패널(`decision_panel` high: `Carbon A + Sol B`)만 방어한다.
 * - `docs_chore` 및 경량/비고위험 재검증에는 `codex` 비상 슬롯을 배정하지 않는다.
 *
 * @param {{
 *   policies: Record<string, string>,
 *   avail: any,
 *   guardrails: any,
 *   task: "pr_review" | "decision_panel" | "design_consult",
 *   effectiveRisk: "standard" | "high",
 *   riskDomain?: string | null,
 *   workCategory?: string | null,
 * }} params
 */
function evaluateCodexEmergencyBoundary(params) {
  const { policies, avail, guardrails, task, effectiveRisk, riskDomain, workCategory } = params;
  const mode = policies?.codex ?? DEFAULT_ADVISOR_POLICY.providers.codex;
  const normDomain = typeof riskDomain === "string" ? riskDomain.trim().toLowerCase() : "";
  const normCategory = typeof workCategory === "string" ? workCategory.trim().toLowerCase() : "";
  const isWeeklyDepleted = Boolean(avail?.antigravity3p?.weeklyDepleted);
  const thresholdPct = Math.round(
    normalizeFractionGuardrail(
      guardrails?.min3pWeeklyFraction,
      DEFAULT_ADVISOR_POLICY.guardrails.min3pWeeklyFraction,
      DEFAULT_ADVISOR_POLICY.guardrails.min3pWeeklyFraction
    ) * 100
  );

  if (mode === "enabled") {
    return {
      allowEmergencyCodex: true,
      mode,
      threePWeeklyDepleted: isWeeklyDepleted,
      blockedReason: null,
      warning: null,
    };
  }
  if (mode !== "emergency_only") {
    return {
      allowEmergencyCodex: false,
      mode,
      threePWeeklyDepleted: isWeeklyDepleted,
      blockedReason: "policy:disabled",
      warning: null,
    };
  }
  if (
    (normDomain && CODEX_EMERGENCY_EXCLUDED_CATEGORIES.has(normDomain)) ||
    (normCategory && CODEX_EMERGENCY_EXCLUDED_CATEGORIES.has(normCategory))
  ) {
    const label = normCategory || normDomain;
    return {
      allowEmergencyCodex: false,
      mode,
      threePWeeklyDepleted: isWeeklyDepleted,
      blockedReason: "codex_emergency_excluded_non_high_risk",
      warning: `단순 문서·서식·경량 재검증(${label})에는 codex 비상 슬롯을 배정하지 않습니다(codex_emergency_excluded_non_high_risk).`,
    };
  }
  if (isWeeklyDepleted) {
    const isHighRiskEmergencyScope =
      (task === "pr_review" || task === "decision_panel") && effectiveRisk === "high";
    if (!isHighRiskEmergencyScope) {
      return {
        allowEmergencyCodex: false,
        mode,
        threePWeeklyDepleted: true,
        blockedReason: "codex_emergency_reserved_for_high_risk_on_3p_depletion",
        warning: `3p-weekly <= ${thresholdPct}% 긴급 구간에서 codex 비상 슬롯은 고위험 PR 및 고위험 블라인드 패널(Carbon A + Sol B)에만 한정됩니다(codex_emergency_reserved_for_high_risk_on_3p_depletion).`,
      };
    }
  }
  return {
    allowEmergencyCodex: true,
    mode,
    threePWeeklyDepleted: isWeeklyDepleted,
    blockedReason: null,
    warning: null,
  };
}

/**
 * 작성자와 반대 가문인 허용된 `codex` / `opencode` 이종 후보 목록을 생성한다.
 * @param {any} profile
 * @param {any} avail
 * @param {string} excludeFamily
 * @param {{ allowedPolicyModes?: Set<string>, baseStaticRank?: number, allowEmergencyCodex?: boolean }} [opts]
 * @returns {Array<{ candidate: any, aaMetrics: any | null, staticTierRank: number }>}
 */
function buildAllowedCrossFamilyItems(profile, avail, excludeFamily, opts = {}) {
  const allowedModes = opts.allowedPolicyModes || VALID_POLICY_MODES;
  const baseRank = opts.baseStaticRank ?? 0;
  const allowEmergencyCodex = opts.allowEmergencyCodex !== false;
  const policies = profile?.policies || DEFAULT_ADVISOR_POLICY.providers;
  const guardrails = profile?.guardrails || DEFAULT_ADVISOR_POLICY.guardrails;
  const allowCodexAstra = guardrails.allowCodexAstra === true;
  const maxCodexModel = guardrails.maxCodexModel || DEFAULT_ADVISOR_POLICY.guardrails.maxCodexModel;
  /** @type {Array<{ candidate: any, aaMetrics: any | null, staticTierRank: number }>} */
  const items = [];

  const codexPermittedByBoundary = policies.codex !== "emergency_only" || allowEmergencyCodex;
  if (
    excludeFamily !== "openai" &&
    avail.codex.availableNow &&
    allowedModes.has(policies.codex) &&
    codexPermittedByBoundary
  ) {
    const codexP = profile.providers.codex || {};
    const configured = codexP.configuredModel || null;
    const rawList = Array.isArray(codexP.models) && codexP.models.length > 0
      ? codexP.models
      : [configured || maxCodexModel];
    /** @type {string[]} */
    const codexModels = [];
    for (const m of rawList) {
      if (typeof m !== "string" || !m.trim() || isOrchestratorModel(m)) continue;
      // Codex 상한 가드레일: allowCodexAstra === false일 때 maxCodexModel 및 하위 화이트리스트 모델만 엄격 허용한다.
      if (!allowCodexAstra && !isCodexModelWithinCap(m, maxCodexModel)) continue;
      if (!codexModels.includes(m)) {
        codexModels.push(m);
      }
    }
    if (!allowCodexAstra && codexModels.length === 0) {
      codexModels.push(maxCodexModel);
    }
    const effortGuard = allowCodexAstra
      ? evaluateCodexEffortGuard({
          planType: avail.codex?.planType,
          requestedEffort: opts.requestedCodexEffort || null,
          risk: opts.effectiveRisk || "standard",
          allowCodexAstra: true,
          allowedPlanTypes: guardrails.codexAllowedPlanTypes,
        })
      : { allowed: true, planType: avail.codex?.planType || null, effectiveEffort: "medium", maxEffort: "medium", reason: null };

    if (effortGuard.allowed) {
      const effort = effortGuard.effectiveEffort || (allowCodexAstra ? "high" : "medium");
      const emergencyOnly = policies.codex === "emergency_only";
      const effectiveMaxCodex = allowCodexAstra ? "gpt-6.3-astra" : maxCodexModel;
      codexModels.forEach((modelId, idx) => {
        const lower = modelId.toLowerCase();
        const isAstraModel = lower === "gpt-6.3-astra";
        const isCapModel = lower === maxCodexModel.toLowerCase();
        const isSolModel = lower === "gpt-6.2-sol";
        const staticTierRank = allowCodexAstra
          ? baseRank + (isAstraModel ? 0 : configured && modelId === configured ? 1 : idx + 2)
          : baseRank + (isCapModel ? 0 : idx + 1);
        items.push({
          candidate: makeCandidate({
            provider: "codex",
            agent: "codex",
            model: modelId,
            effort,
            timeoutMs: 600000,
            family: "openai",
            availableNow: true,
            sameFamilyFallback: false,
            emergencyOnly,
            maxCodexModel: effectiveMaxCodex,
            planType: effortGuard.planType,
            effortCap: effortGuard.maxEffort,
            ...(isSolModel
              ? {
                  requiresEvidenceCitation: true,
                  evidenceCitationRequirements: [...SOL_EVIDENCE_CITATION_GUARD.requiredCitations],
                }
              : isAstraModel
                ? {
                    requiresEvidenceCitation: true,
                    evidenceCitationRequirements: [...ANTI_HALLUCINATION_GUARDS.citationOrDowngrade.requiredFields],
                  }
                : {}),
            requiresTrackAOnFallback: false,
            requiresOwnerConfirmationOnFallback: false,
          }),
          aaMetrics: lookupModelAaMetrics(profile, "codex", modelId),
          staticTierRank,
        });
      });
    }
  }

  if (avail.opencode.availableNow && allowedModes.has(policies.opencode)) {
    const modelsByPrefix = profile.providers.opencode?.modelsByPrefix || {};
    let idx = 0;
    for (const prefix of Object.keys(modelsByPrefix).sort(cmpStr)) {
      const modelList = modelsByPrefix[prefix];
      if (!Array.isArray(modelList)) continue;
      for (const modelId of modelList) {
        if (typeof modelId !== "string" || !modelId.trim() || isOrchestratorModel(modelId)) continue;
        const fam = inferOpencodeModelFamily(modelId, prefix);
        if (fam === excludeFamily) continue;
        items.push({
          candidate: makeCandidate({
            provider: "opencode",
            agent: "opencode",
            model: modelId,
            effort: null,
            family: fam,
            availableNow: true,
            sameFamilyFallback: false,
            requiresTrackAOnFallback: false,
            requiresOwnerConfirmationOnFallback: false,
          }),
          aaMetrics: lookupModelAaMetrics(profile, "opencode", modelId),
          staticTierRank: baseRank + 50 + idx,
        });
        idx += 1;
      }
    }
  }

  return items;
}

/**
 * 작성자와 반대 가문인 허용된 `codex` / `opencode` 이종 후보 1순위를 선택한다.
 * @param {any} profile
 * @param {any} avail
 * @param {string} excludeFamily
 * @param {"pr_review" | "decision_panel" | "design_consult"} [task]
 * @param {"standard" | "high"} [effectiveRisk]
 * @returns {any | null}
 */
function pickAllowedCrossFamilyExtra(
  profile,
  avail,
  excludeFamily,
  task = "pr_review",
  effectiveRisk = "standard",
  opts = {}
) {
  const items = buildAllowedCrossFamilyItems(profile, avail, excludeFamily, { ...opts, effectiveRisk });
  if (items.length === 0) return null;
  const ranked = rankCandidatesByAa(items, task, effectiveRisk, { enforceStaticTierFirst: Boolean(opts.enforceStaticTierFirst) });
  return ranked[0] || null;
}

/**
 * 1순위 Codex `gpt-6.3-astra` 후보 객체를 생성한다(불가 시에도 정확한 `blockedReason`을 포함한 구조화 후보 반환).
 * @param {any} profile
 * @param {any} avail
 * @param {"pr_review" | "decision_panel" | "design_consult"} task
 * @param {"standard" | "high"} effectiveRisk
 * @param {{ requestedCodexEffort?: string | null }} [opts]
 */
export function buildCodexPrimaryCandidate(profile, avail, task, effectiveRisk, opts = {}) {
  const guardrails = profile?.guardrails || DEFAULT_ADVISOR_POLICY.guardrails;
  const effortGuard = evaluateCodexEffortGuard({
    planType: avail.codex?.planType,
    requestedEffort: opts.requestedCodexEffort || null,
    risk: effectiveRisk,
    allowCodexAstra: guardrails.allowCodexAstra !== false,
    allowedPlanTypes: guardrails.codexAllowedPlanTypes,
  });
  const canUseCodex = Boolean(avail.codex?.availableNow && effortGuard.allowed);
  const blockedReason = !avail.codex?.availableNow
    ? avail.codex?.blockedReason || "codex_unavailable"
    : !effortGuard.allowed
      ? effortGuard.reason
      : null;
  const model = guardrails.allowCodexAstra !== false ? "gpt-6.3-astra" : guardrails.maxCodexModel || "gpt-6.2-sol";
  const effort = effortGuard.effectiveEffort || (guardrails.allowCodexAstra !== false ? "high" : "medium");
  const cand = makeCandidate({
    provider: "codex",
    agent: "codex",
    model,
    effort,
    timeoutMs: 600000,
    family: "openai",
    availableNow: canUseCodex,
    blockedReason,
    sameFamilyFallback: false,
    emergencyOnly: false,
    maxCodexModel: model,
    planType: effortGuard.planType,
    effortCap: effortGuard.maxEffort,
    requiresEvidenceCitation: true,
    evidenceCitationRequirements:
      model === "gpt-6.2-sol"
        ? [...SOL_EVIDENCE_CITATION_GUARD.requiredCitations]
        : [...ANTI_HALLUCINATION_GUARDS.citationOrDowngrade.requiredFields],
    requiresTrackAOnFallback: false,
    requiresOwnerConfirmationOnFallback: false,
  });
  return attachAaFields(cand, lookupModelAaMetrics(profile, "codex", model), task, effectiveRisk);
}

/**
 * 3순위 Gemini 폴백 후보를 생성한다.
 * - 기본 교체: `antigravity / gemini-4-carbon-high` (`effort: "high"`).
 * - 셀프 리뷰 방지 예외: 원 작성자(`Author-Agent`)가 이미 `gemini-4-carbon*`(레거시 `gemini-pro-orchestrator` 포함)인 경우에만
 *   `gemini-4-neon-xhigh`(단, `gemini-5h < 0.35`이면 `gemini-4-neon-high` / `high`로 감속)로 자동 반전한다.
 * - 동종 가문 폴백 가드(`sameFamilyFallback`, `requiresTrackAOnFallback`, `requiresOwnerConfirmationOnFallback`)를 절대 완화하지 않는다.
 * @param {string} authorAgentRaw
 * @param {"standard" | "high"} effectiveRisk
 * @param {any} avail
 * @param {boolean} sameFamily
 * @param {any} [profile]
 * @param {"pr_review" | "decision_panel" | "design_consult"} [task]
 */
export function buildGeminiInvertedCandidate(
  authorAgentRaw,
  effectiveRisk,
  avail,
  sameFamily,
  profile = null,
  task = "pr_review"
) {
  const s = String(authorAgentRaw ?? "").trim().toLowerCase();
  const pipeIdx = s.lastIndexOf("|");
  const modelPart = (pipeIdx >= 0 ? s.slice(pipeIdx + 1) : s).trim();
  const isCarbon = modelPart === "gemini-pro-orchestrator" || s.includes("carbon");
  const burst5h = avail?.antigravityGemini?.burst5hFraction ?? null;
  const burst5hDegraded = !isValidQuotaFraction(burst5h) || /** @type {number} */ (burst5h) < 0.35;

  let model;
  let effort;
  if (isCarbon) {
    if (burst5hDegraded) {
      model = "gemini-4-neon-high";
      effort = "high";
    } else {
      model = "gemini-4-neon-xhigh";
      effort = "xhigh";
    }
  } else {
    model = "gemini-4-carbon-high";
    effort = "high";
  }
  const cand = makeCandidate({
    provider: "antigravity",
    agent: "antigravity",
    model,
    effort,
    timeoutMs: 600000,
    family: "google",
    availableNow: avail.antigravityGemini.availableNow,
    blockedReason: avail.antigravityGemini.blockedReason,
    sameFamilyFallback: sameFamily,
    requiresTrackAOnFallback: sameFamily,
    requiresOwnerConfirmationOnFallback: sameFamily,
  });
  return attachAaFields(cand, lookupModelAaMetrics(profile, "antigravity", model), task, effectiveRisk);
}

/**
 * 3P 후보 모델을 Option A 가드(`allow3pOpus`, `max3pModel`)에 맞춰 선택한다.
 * @param {any} guardrails
 * @param {"standard" | "high"} effectiveRisk
 * @param {any} avail
 * @param {any} [profile]
 * @param {"pr_review" | "decision_panel" | "design_consult"} [task]
 */
function build3pClaudeCandidate(
  guardrails,
  effectiveRisk,
  avail,
  profile = null,
  task = "pr_review"
) {
  const pool = build3pClaudePoolCandidates(profile, guardrails, effectiveRisk, avail, task);
  return pool[0] || null;
}

/**
 * 정책상 `disabled`이지만 로컬 OAuth에 존재하고 AA 점수가 산출된 상위 후보 목록(최대 5개)을 생성한다.
 * 자동 추천 슬롯에는 절대 편입하지 않고 참고용으로만 반환한다.
 *
 * @param {any} profile
 * @param {"pr_review" | "decision_panel" | "design_consult"} task
 * @param {"standard" | "high"} effectiveRisk
 * @returns {Array<{ provider: string, model: string, policyMode: "disabled", aaScore: number, intelligenceIndex: number | null, sourceUrl: string | null }>}
 */
function buildPolicyBlockedTopCandidates(profile, task, effectiveRisk) {
  const policies = profile?.policies || DEFAULT_ADVISOR_POLICY.providers;
  const providers = profile?.providers || {};
  /** @type {Array<{ provider: string, model: string, policyMode: "disabled", aaScore: number, quality: number, intelligenceIndex: number | null, sourceUrl: string | null }>} */
  const candidates = [];
  const seen = new Set();

  for (const pName of ["codex", "opencode", "claude", "antigravity"]) {
    if (policies[pName] !== "disabled") continue;
    const pObj = providers[pName];
    if (!pObj || pObj.oauthEligible !== true) continue;

    const rawModels = Array.isArray(pObj.models) ? pObj.models : [];
    for (const m of rawModels) {
      const modelId = typeof m === "string" ? m : m?.id;
      if (!modelId || isOrchestratorModel(modelId)) continue;
      const dedupKey = `${pName}:${modelId}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      const aa = lookupModelAaMetrics(profile, pName, modelId);
      if (!aa || aa.matched !== true) continue;
      const scored = computeArtificialAnalysisTaskScores(aa, { task });
      if (!scored.hasAaScore) continue;
      const aaScore =
        effectiveRisk === "high" ? scored.aaQualityScore : scored.aaEfficiencyScore;
      if (aaScore === null) continue;

      candidates.push({
        provider: pName,
        model: modelId,
        policyMode: "disabled",
        aaScore,
        quality: scored.aaQualityScore ?? aaScore,
        intelligenceIndex: finiteNumberOrNull(aa.intelligenceIndex),
        sourceUrl:
          typeof aa.sourceUrl === "string" && aa.sourceUrl.trim()
            ? aa.sourceUrl.trim()
            : aa.releaseSlug
              ? `${ARTIFICIAL_ANALYSIS_URLS.modelBase}/${aa.releaseSlug}`
              : null,
      });
    }
  }

  candidates.sort(
    (a, b) =>
      b.aaScore - a.aaScore ||
      b.quality - a.quality ||
      (b.intelligenceIndex ?? -Infinity) - (a.intelligenceIndex ?? -Infinity) ||
      cmpStr(a.provider, b.provider) ||
      cmpStr(a.model, b.model)
  );

  return candidates.slice(0, 5).map(({ quality: _q, ...rest }) => rest);
}

/**
 * `recommend` 응답 최상위 `evaluationBasis` 메타 객체를 생성한다.
 * @param {any} profile
 * @param {"pr_review" | "decision_panel" | "design_consult"} task
 * @param {"standard" | "high"} effectiveRisk
 */
function buildEvaluationBasis(profile, task, effectiveRisk) {
  const bs =
    profile?.benchmarkSource && typeof profile.benchmarkSource === "object"
      ? profile.benchmarkSource
      : {};
  return {
    primarySource: `Artificial Analysis (${ARTIFICIAL_ANALYSIS_URLS.homepage})`,
    sourceMode: bs.mode || "static_fallback",
    fetchedAt: bs.fetchedAt || null,
    riskMode: effectiveRisk === "high" ? "quality_first" : "efficiency_adjusted",
    formula:
      effectiveRisk === "high"
        ? "normalized_weighted_sum(DEFAULT_AA_TASK_WEIGHTS[task])"
        : "aaQualityScore - 12 * log2(max(1, blendedPrice1m / 4))",
    weights: { ...DEFAULT_AA_TASK_WEIGHTS[task] },
  };
}

/**
 * 저장 프로파일 + 0-토큰 실시간 보정을 기반으로 작업별 최적 모델 추천 체인을 반환한다.
 * 프로파일이 없거나 손상되어도 예외 없이 안전한 정적 기본 체인으로 폴백한다.
 *
 * @param {{
 *   task: "pr_review" | "decision_panel" | "design_consult",
 *   risk?: "standard" | "high",
 *   authorAgent?: string,
 *   asOf?: string,
 *   home?: string,
 *   homeDir?: string,
 *   stateDir?: string,
 *   offline?: boolean,
 *   runner?: Function,
 *   profile?: any,
 * }} options
 * @returns {any}
 */
export function recommendModels(options = {}) {
  const task = options?.task;
  if (typeof task !== "string" || !VALID_TASKS.has(task)) {
    throw makeError("INVALID_TASK", "지원하는 --task 값은 pr_review, decision_panel, design_consult입니다.");
  }
  const risk = options?.risk ?? "standard";
  if (!VALID_RISKS.has(risk)) {
    throw makeError("INVALID_RISK", "지원하는 --risk 값은 standard 또는 high입니다.");
  }
  const asOfInfo = options.asOf
    ? parseStrictIsoWithTz(options.asOf, "--as-of")
    : { iso: new Date().toISOString(), ms: Date.now() };

  // 경로 감옥 사전 검증 (보안 오류 전파)
  resolveStateDir(options);

  let fallbackToStaticDefaults = false;
  let profileLoadReason = null;
  let baseProfile = options.profile;

  if (!baseProfile) {
    const loaded = loadProfileSafe(options);
    if (loaded.ok && loaded.profile) {
      baseProfile = loaded.profile;
    } else {
      fallbackToStaticDefaults = true;
      profileLoadReason = loaded.reason;
      baseProfile = buildStaticFallbackProfile(asOfInfo.iso);
    }
  }

  const overlay = applyLiveOverlay(baseProfile, {
    asOf: asOfInfo.iso,
    home: options.home,
    homeDir: options.homeDir,
    stateDir: options.stateDir,
    offline: Boolean(options.offline || (fallbackToStaticDefaults && options.skipLiveOverlayOnFallback)),
    runner: options.runner,
  });
  const profile = overlay.profile;
  const avail = evaluateAvailability(profile, overlay.activeCooldowns, asOfInfo.ms);
  const guardrails = profile.guardrails;
  const warnings = [...overlay.liveOverlayWarnings, ...avail.warnings];
  const reasons = [];

  if (fallbackToStaticDefaults) {
    warnings.push(`저장 프로파일 불가(${profileLoadReason})로 정적 기본 안전 체인으로 폴백했습니다.`);
  }
  if (Array.isArray(profile.missingPlanTiers) && profile.missingPlanTiers.length > 0) {
    warnings.push(`미확인 요금제 공급자: ${profile.missingPlanTiers.join(", ")}`);
  }

  const authorAgentRaw = typeof options.authorAgent === "string" ? options.authorAgent.trim() : "";
  const authorFamily = detectAuthorFamily(authorAgentRaw);
  const effectiveRisk = task === "pr_review" && authorFamily === "unknown" ? "high" : risk;
  const riskDomain = typeof options.riskDomain === "string" ? options.riskDomain.trim() : null;
  const workCategory = typeof options.workCategory === "string" ? options.workCategory.trim() : null;
  const requestedCodexEffort =
    typeof options.requestedCodexEffort === "string" && options.requestedCodexEffort.trim()
      ? options.requestedCodexEffort.trim().toLowerCase()
      : null;
  const antigravityTier = evaluateAntigravityTier({
    weeklyFraction: avail.antigravityGemini.weeklyFraction,
    burst5hFraction: avail.antigravityGemini.burst5hFraction,
    previousTier: options.previousTier ?? null,
    role: riskDomain || (effectiveRisk === "high" ? "security_infra_db" : "implementation"),
  });
  avail.antigravityTier = antigravityTier;
  avail.antigravityGemini.tier = antigravityTier.effectiveTier;
  const codexEmergencyBoundary = evaluateCodexEmergencyBoundary({
    policies: profile.policies || DEFAULT_ADVISOR_POLICY.providers,
    avail,
    guardrails,
    task,
    effectiveRisk,
    riskDomain,
    workCategory,
  });
  if (codexEmergencyBoundary.warning) {
    warnings.push(codexEmergencyBoundary.warning);
    reasons.push(codexEmergencyBoundary.warning);
  }
  const evaluationBasis = buildEvaluationBasis(profile, task, effectiveRisk);
  const policyBlockedTopCandidates = buildPolicyBlockedTopCandidates(profile, task, effectiveRisk);

  if (task === "pr_review") {
    let primary = null;
    let secondary = null;
    let fallback = null;
    let opusFloorPreserved = false;

    const policies = profile.policies || DEFAULT_ADVISOR_POLICY.providers;
    if (authorFamily === "anthropic" || authorFamily === "openai") {
      // Claude / Codex(OpenAI) 작성물 → 반대 가문 Google Gemini 풀에서 Ultra 티어·AA 기준 선정
      const googlePool = buildGoogleCandidatePool(profile, avail, task, effectiveRisk);
      primary = googlePool[0];
      secondary = null;
      const extraCross = pickAllowedCrossFamilyExtra(profile, avail, authorFamily, task, effectiveRisk, {
        allowEmergencyCodex: codexEmergencyBoundary.allowEmergencyCodex,
        requestedCodexEffort,
      });
      if (extraCross) {
        fallback = extraCross;
      } else if (googlePool.length > 1) {
        fallback = googlePool[1];
      } else {
        const fbModel =
          effectiveRisk === "high"
            ? "gemini-4-neon-xhigh"
            : primary?.model === "gemini-4-neon-high"
              ? "gemini-helium-high"
              : "gemini-4-neon-high";
        fallback = attachAaFields(
          makeCandidate({
            provider: "antigravity",
            agent: "antigravity",
            model: fbModel,
            effort: effectiveRisk === "high" ? "xhigh" : "high",
            family: "google",
            availableNow: avail.antigravityGemini.availableNow,
            blockedReason: avail.antigravityGemini.blockedReason,
            sameFamilyFallback: false,
          }),
          lookupModelAaMetrics(profile, "antigravity", fbModel),
          task,
          effectiveRisk
        );
      }
      reasons.push(
        authorFamily === "anthropic"
          ? "Anthropic(Claude) 작성 PR이므로 반대 가문 Antigravity Gemini 4 모델을 1순위로 배정했습니다."
          : "OpenAI(Codex) 작성 PR이므로 반대 가문 Antigravity Gemini 4 모델을 1순위로 배정했습니다."
      );
    } else if (policies.claude !== "disabled") {
      // 로컬 Claude 활성화(재가입 등) 하위 호환 체인: 1순위 로컬 Claude, 2순위 3P(가드 통과 시), 3순위 허용 이종 또는 반전 Gemini
      const localClaudePool = buildLocalClaudePool(profile, avail, task, effectiveRisk);
      primary = localClaudePool[0];
      if (effectiveRisk === "high" && primary && String(primary.model || "").toLowerCase().includes("opus")) {
        const aaWouldDowngrade = localClaudePool.slice(1).some((cand) => {
          if (!cand || String(cand.model || "").toLowerCase().includes("opus")) return false;
          if (cand.aaScore === null || cand.aaScore === undefined) return false;
          if (primary.aaScore === null || primary.aaScore === undefined) return true;
          return cand.aaScore > primary.aaScore;
        });
        if (aaWouldDowngrade) {
          opusFloorPreserved = true;
          warnings.push("high_risk_opus_floor_preserved");
        }
      }

      secondary = build3pClaudeCandidate(guardrails, effectiveRisk, avail, profile, task);

      const extraCross = pickAllowedCrossFamilyExtra(profile, avail, authorFamily, task, effectiveRisk, {
        allowEmergencyCodex: codexEmergencyBoundary.allowEmergencyCodex,
        requestedCodexEffort,
      });
      if (extraCross) {
        fallback = extraCross;
        reasons.push(`정책으로 허용된 이종 가문(${extraCross.provider}/${extraCross.model})을 대체 폴백으로 배치했습니다.`);
      } else {
        const isSameFamily = authorFamily === "google" || authorFamily === "unknown";
        fallback = buildGeminiInvertedCandidate(
          authorAgentRaw,
          effectiveRisk,
          avail,
          isSameFamily,
          profile,
          task
        );
      }

      if (avail.subscriptionErrorBlocked) {
        warnings.push("로컬 Claude 결제/인증 오류 쿨다운으로 Antigravity 3P 우회가 차단되었습니다(blockOnSubscriptionError).");
        reasons.push("Option A 가드에 따라 결제/인증 오류 시 3P 우회를 차단(secondary: null)했습니다.");
      } else if (!avail.antigravity3p.availableNow && avail.antigravity3p.blockedReason) {
        reasons.push(`Antigravity 3P 후보 비가용(${avail.antigravity3p.blockedReason}).`);
      } else if (
        effectiveRisk === "high" &&
        guardrails.allow3pOpus === true &&
        guardrails.allow3pSonnet === true &&
        avail.antigravity3p.opusDowngradedReason === "quota:3p-weekly_below_opus_threshold"
      ) {
        const opusMsg = `Antigravity 3p-weekly 잔여량이 Opus 임계치(${guardrails.min3pWeeklyOpusFraction}) 미만이어서 고위험 3P 모델을 claude-sonnet-5-5-high로 자동 강등했습니다(3p_opus_downgraded_to_sonnet).`;
        warnings.push(opusMsg);
        reasons.push(opusMsg);
      }
    } else if (policies.codex === "enabled" && guardrails.allowCodexAstra !== false) {
      // Phase 1 SSOT 확정 3단계 우선 사다리 (claude=disabled, codex=enabled, allowCodexAstra=true, allow3pSonnet=false):
      // 1순위 Codex Plus/Pro gpt-6.3-astra (weekly > 20% & 5h > 20%, non-pro high 상한)
      // → 2순위 Antigravity 무료 3P claude-opus-5-5-high (3p-weekly >= 25% & 3p-5h >= 20%, useG1Credits:false, Sonnet 퇴출)
      // → 3순위 Gemini 4 Carbon High (Carbon 작성 시 Neon XHigh / 5h<35% Neon High 반전 + sameFamilyFallback 가드)
      primary = buildCodexPrimaryCandidate(profile, avail, task, effectiveRisk, { requestedCodexEffort });
      secondary = build3pClaudeCandidate(guardrails, effectiveRisk, avail, profile, task);
      const opencodeFallback =
        policies.opencode === "enabled" && avail.opencode.availableNow
          ? pickAllowedCrossFamilyExtra(profile, avail, authorFamily, task, effectiveRisk, {
              allowedPolicyModes: new Set(["enabled"]),
              allowEmergencyCodex: false,
            })
          : null;
      const isSameFamily = authorFamily === "google" || authorFamily === "unknown";
      fallback =
        opencodeFallback && opencodeFallback.provider === "opencode"
          ? opencodeFallback
          : buildGeminiInvertedCandidate(
              authorAgentRaw,
              effectiveRisk,
              avail,
              isSameFamily,
              profile,
              task
            );

      if (primary.availableNow) {
        reasons.push(
          `1순위 이종 가문 Codex(${primary.model}, effort: ${primary.effort}, plan: ${primary.planType})를 배정했습니다.`
        );
      } else if (primary.blockedReason) {
        reasons.push(`1순위 Codex 비가용(${primary.blockedReason})으로 2순위 무료 3P Opus 쿠션을 평가합니다.`);
      }
      if (avail.subscriptionErrorBlocked) {
        warnings.push("로컬 Claude 결제/인증 오류 쿨다운으로 Antigravity 3P 우회가 차단되었습니다(blockOnSubscriptionError).");
        reasons.push("Option A 가드에 따라 결제/인증 오류 시 3P 우회를 차단(secondary: null)했습니다.");
      } else if (!avail.antigravity3p.availableNow && avail.antigravity3p.blockedReason) {
        reasons.push(`2순위 Antigravity 무료 3P Opus 비가용(${avail.antigravity3p.blockedReason}).`);
      } else if (secondary && secondary.availableNow) {
        reasons.push(
          `2순위 무료 3P 중간 쿠션으로 ${secondary.model}(useG1Credits:false, allow3pSonnet:false)를 배치했습니다.`
        );
      }
    } else {
      // 하위 호환 정책(codex: emergency_only/disabled 또는 allowCodexAstra: false 명시 오버라이드):
      // 1순위 Antigravity 3P → 2순위 Codex/OpenCode 이종 → 3순위 서브모델 반전 Gemini
      primary = build3pClaudeCandidate(guardrails, effectiveRisk, avail, profile, task);
      secondary = pickAllowedCrossFamilyExtra(profile, avail, authorFamily, task, effectiveRisk, {
        allowEmergencyCodex: codexEmergencyBoundary.allowEmergencyCodex,
        requestedCodexEffort,
      });
      const isSameFamily = authorFamily === "google" || authorFamily === "unknown";
      fallback = buildGeminiInvertedCandidate(
        authorAgentRaw,
        effectiveRisk,
        avail,
        isSameFamily,
        profile,
        task
      );

      if (avail.subscriptionErrorBlocked) {
        warnings.push("로컬 Claude 결제/인증 오류 쿨다운으로 Antigravity 3P 우회가 차단되었습니다(blockOnSubscriptionError).");
        reasons.push("Option A 가드에 따라 결제/인증 오류 시 3P 우회를 차단(primary: null)했습니다.");
      } else if (!avail.antigravity3p.availableNow && avail.antigravity3p.blockedReason) {
        reasons.push(`Antigravity 3P 후보 비가용(${avail.antigravity3p.blockedReason}).`);
      } else if (
        effectiveRisk === "high" &&
        guardrails.allow3pOpus === true &&
        guardrails.allow3pSonnet === true &&
        avail.antigravity3p.opusDowngradedReason === "quota:3p-weekly_below_opus_threshold"
      ) {
        const opusMsg = `Antigravity 3p-weekly 잔여량이 Opus 임계치(${guardrails.min3pWeeklyOpusFraction}) 미만이어서 고위험 3P 모델을 claude-sonnet-5-5-high로 자동 강등했습니다(3p_opus_downgraded_to_sonnet).`;
        warnings.push(opusMsg);
        reasons.push(opusMsg);
      }
      if (secondary) {
        reasons.push(
          `3P 소진 시 2순위 비상 이종 가문으로 ${secondary.provider}/${secondary.model}(effort: ${secondary.effort ?? "medium"})을 배치했습니다.`
        );
      }
    }

    let selected = null;
    if (primary && primary.availableNow) selected = primary;
    else if (secondary && secondary.availableNow) selected = secondary;
    else if (fallback && fallback.availableNow) selected = fallback;

    const selectedModelLower = String(selected?.model || "").toLowerCase();
    const selectedIsSol = Boolean(selected && selected.provider === "codex" && selectedModelLower === "gpt-6.2-sol");
    const selectedNeedsCitationGuard = Boolean(
      selected &&
        (selectedModelLower === "gpt-6.3-astra" || selectedModelLower.startsWith("claude-opus-5-5"))
    );
    const evidenceCitationGuard = selectedIsSol
      ? SOL_EVIDENCE_CITATION_GUARD
      : selectedNeedsCitationGuard
        ? ANTI_HALLUCINATION_GUARDS.citationOrDowngrade
        : null;
    if (selectedIsSol) {
      const citationMsg =
        "codex_sol_evidence_citation_required: Codex gpt-6.2-sol(비환각률 38.9%) 비상 검증 선택 — 모든 지적·판정에 원문·diff·테스트 근거 인용이 필수입니다.";
      warnings.push(citationMsg);
      reasons.push(citationMsg);
    }

    if (selected && selected.sameFamilyFallback) {
      warnings.push("동일 가문 폴백 감사: Track A 교차 확인 및 소유자 확인 가드가 필요합니다.");
      reasons.push("이종 가문(Codex · 무료 3P Opus · 허용 외부 OAuth) 가용 모델이 없어 서브모델 반전 Gemini 폴백을 선택했습니다.");
    } else if (!selected) {
      warnings.push("가용한 리뷰 모델이 모두 소진/차단되어 소유자 에스컬레이션이 필요합니다.");
    } else {
      reasons.push(`최종 선택된 리뷰 워커: ${selected.agent}/${selected.model}.`);
    }

    const topSameFamilyFallback = Boolean(selected?.sameFamilyFallback);
    const topRequiresTrackA = topSameFamilyFallback
      ? Boolean(selected?.requiresTrackAOnFallback ?? true)
      : false;
    const topRequiresOwnerConfirmation = topSameFamilyFallback
      ? Boolean(selected?.requiresOwnerConfirmationOnFallback ?? true)
      : false;

    const allReviewersUnavailable = !selected;
    const availableNow = Boolean(selected);
    const independentCrossFamilyRequired = effectiveRisk === "high";
    const independentCrossFamilyAvailable = Boolean(
      selected && !selected.sameFamilyFallback && selected.availableNow
    );
    const failClosed = Boolean(independentCrossFamilyRequired && !independentCrossFamilyAvailable);
    const failClosedReason = failClosed
      ? "independent_cross_family_unavailable_fail_closed"
      : null;
    if (failClosed) {
      const failClosedMsg =
        "independent_cross_family_unavailable_fail_closed: 독립 가문 검증 필수 경계에서 Codex와 3P가 모두 불가하여 자동 승인을 보류(Fail-Closed)하고 소유자 확인을 요구합니다.";
      warnings.push(failClosedMsg);
      reasons.push(failClosedMsg);
    }
    const autoApproveBlocked = Boolean(allReviewersUnavailable || topSameFamilyFallback || failClosed);
    const ownerEscalationRequired = Boolean(
      allReviewersUnavailable || topRequiresOwnerConfirmation || failClosed
    );

    return redactDeep({
      ok: true,
      schema: RECOMMENDATION_SCHEMA,
      policySchema: MODEL_POLICY_SCHEMA,
      policyVersion: DEFAULT_MODEL_POLICY.version,
      task,
      asOf: asOfInfo.iso,
      risk,
      effectiveRisk,
      authorAgent: authorAgentRaw || null,
      authorFamily,
      profileCollectedAt: profile.collectedAt || null,
      profileLoadReason: fallbackToStaticDefaults ? profileLoadReason : null,
      fallbackToStaticDefaults,
      liveOverlayApplied: overlay.liveOverlayApplied,
      liveOverlayWarnings: overlay.liveOverlayWarnings,
      antigravityTier,
      surplusRecoveryEligible: Boolean(avail.antigravity3p?.surplusRecoveryEligible),
      subscriptionErrorBlocked: avail.subscriptionErrorBlocked,
      sameFamilyFallback: topSameFamilyFallback,
      requiresTrackAOnFallback: topRequiresTrackA,
      requiresOwnerConfirmationOnFallback: topRequiresOwnerConfirmation,
      opusFloorPreserved,
      allReviewersUnavailable,
      availableNow,
      ownerEscalationRequired,
      autoApproveBlocked,
      failClosed,
      failClosedReason,
      codexEmergencyBoundary,
      evidenceCitationGuard,
      antiHallucinationGuards: ANTI_HALLUCINATION_GUARDS,
      evaluationBasis,
      selected,
      primary,
      secondary,
      fallback,
      policyBlockedTopCandidates,
      reasons,
      warnings,
      guardrails,
    });
  }

  if (task === "decision_panel") {
    const googlePool = buildGoogleCandidatePool(profile, avail, task, effectiveRisk);
    const panelistA = googlePool[0];

    const policies = profile.policies || DEFAULT_ADVISOR_POLICY.providers;
    const localClaudePool = buildLocalClaudePool(profile, avail, task, effectiveRisk);
    const codexPrimaryB =
      policies.codex === "enabled" && guardrails.allowCodexAstra !== false
        ? buildCodexPrimaryCandidate(profile, avail, task, effectiveRisk, { requestedCodexEffort })
        : null;
    const enabledCrossItems = [];
    if (avail.claude.availableNow && policies.claude === "enabled") {
      localClaudePool.forEach((cand, idx) => {
        enabledCrossItems.push({
          candidate: cand,
          aaMetrics: lookupModelAaMetrics(profile, "claude", cand.model),
          staticTierRank: idx,
        });
      });
    }
    const enabledExternalItems = buildAllowedCrossFamilyItems(profile, avail, "google", {
      allowedPolicyModes: new Set(["enabled"]),
      baseStaticRank: 100,
      effectiveRisk,
      requestedCodexEffort,
    });
    enabledCrossItems.push(...enabledExternalItems);
    const rankedPrimaryB = rankCandidatesByAa(enabledCrossItems, task, effectiveRisk);
    const threePB = build3pClaudeCandidate(guardrails, effectiveRisk, avail, profile, task);
    const extraCrossB = pickAllowedCrossFamilyExtra(profile, avail, "google", task, effectiveRisk, {
      allowEmergencyCodex: codexEmergencyBoundary.allowEmergencyCodex,
      requestedCodexEffort,
    });
    const degradedGeminiB = buildGeminiInvertedCandidate(
      panelistA.model,
      effectiveRisk,
      avail,
      true,
      profile,
      task
    );

    let panelistB = null;
    let crossFamilyDegraded = false;
    if (policies.claude === "enabled" && avail.claude.availableNow && localClaudePool[0]?.availableNow) {
      panelistB = localClaudePool[0];
      reasons.push("패널 B로 로컬 OAuth Claude CLI를 배정했습니다.");
    } else if (codexPrimaryB && codexPrimaryB.availableNow) {
      panelistB = codexPrimaryB;
      reasons.push(
        `패널 B 1순위로 Codex(${codexPrimaryB.model}, effort: ${codexPrimaryB.effort}, plan: ${codexPrimaryB.planType})를 배정했습니다.`
      );
    } else if (
      (policies.codex !== "enabled" || guardrails.allowCodexAstra === false) &&
      rankedPrimaryB.length > 0 &&
      rankedPrimaryB[0].availableNow
    ) {
      panelistB = rankedPrimaryB[0];
      reasons.push(`패널 B로 정책 허용 이종 가문(${panelistB.provider}/${panelistB.model})을 AA 평가 순위 기반으로 배정했습니다.`);
    } else if (threePB && threePB.availableNow) {
      panelistB = threePB;
      reasons.push(`Codex/로컬 Claude 불가로 무료 3P 중간 쿠션(${threePB.model}, useG1Credits:false)을 패널 B로 배정했습니다.`);
      if (
        effectiveRisk === "high" &&
        guardrails.allow3pOpus === true &&
        guardrails.allow3pSonnet === true &&
        avail.antigravity3p.opusDowngradedReason === "quota:3p-weekly_below_opus_threshold"
      ) {
        const opusMsg = `Antigravity 3p-weekly 잔여량이 Opus 임계치(${guardrails.min3pWeeklyOpusFraction}) 미만이어서 고위험 3P 패널 모델을 claude-sonnet-5-5-high로 자동 강등했습니다(3p_opus_downgraded_to_sonnet).`;
        warnings.push(opusMsg);
        reasons.push(opusMsg);
      }
    } else if (extraCrossB && extraCrossB.availableNow) {
      panelistB = extraCrossB;
      reasons.push(`정책 허용 이종 가문(${extraCrossB.provider}/${extraCrossB.model})을 패널 B로 배정했습니다.`);
    } else {
      panelistB = degradedGeminiB;
      crossFamilyDegraded = true;
      warnings.push("이종 가문(OpenAI/Anthropic) 가용 모델 소진으로 동일 가문(Gemini) 패널로 저하되었습니다(crossFamilyDegraded).");
      reasons.push("이종 가문이 모두 소진·차단되어 패널 A와 서브모델 반전한 Gemini를 패널 B로 배치했습니다.");
    }

    const panelistBModelLower = String(panelistB?.model || "").toLowerCase();
    const panelistBIsSol = Boolean(panelistB && panelistB.provider === "codex" && panelistBModelLower === "gpt-6.2-sol");
    const panelistBNeedsCitationGuard = Boolean(
      panelistB &&
        (panelistBModelLower === "gpt-6.3-astra" || panelistBModelLower.startsWith("claude-opus-5-5"))
    );
    const evidenceCitationGuard = panelistBIsSol
      ? SOL_EVIDENCE_CITATION_GUARD
      : panelistBNeedsCitationGuard
        ? ANTI_HALLUCINATION_GUARDS.citationOrDowngrade
        : null;
    if (panelistBIsSol) {
      const citationMsg =
        "codex_sol_evidence_citation_required: 고위험 블라인드 패널 B로 Codex gpt-6.2-sol(비환각률 38.9%) 비상 선택 — 모든 판정에 원문·diff·테스트 근거 인용이 필수입니다.";
      warnings.push(citationMsg);
      reasons.push(citationMsg);
    }

    if (avail.subscriptionErrorBlocked) {
      warnings.push("로컬 Claude 결제/인증 오류 쿨다운으로 3P 패널 우회가 차단되었습니다.");
    }
    if (!panelistA?.availableNow || !panelistB?.availableNow) {
      warnings.push(
        "의사결정 패널 슬롯 중 비가용 모델이 있어 전체 2인 패널을 구성할 수 없습니다(소유자 에스컬레이션 필요)."
      );
    }

    const panelSameFamilyFallback = Boolean(panelistB?.sameFamilyFallback);
    const panelRequiresTrackA = panelSameFamilyFallback
      ? Boolean(panelistB?.requiresTrackAOnFallback ?? true)
      : false;
    const panelRequiresOwnerConfirmation = panelSameFamilyFallback
      ? Boolean(panelistB?.requiresOwnerConfirmationOnFallback ?? true)
      : false;
    const independentCrossFamilyRequired = effectiveRisk === "high";
    const independentCrossFamilyAvailable = Boolean(
      panelistA?.availableNow &&
        panelistB?.availableNow &&
        !crossFamilyDegraded &&
        !panelSameFamilyFallback
    );
    const failClosed = Boolean(independentCrossFamilyRequired && !independentCrossFamilyAvailable);
    const failClosedReason = failClosed
      ? "independent_cross_family_unavailable_fail_closed"
      : null;
    if (failClosed) {
      const failClosedMsg =
        "independent_cross_family_unavailable_fail_closed: 고위험 블라인드 패널에서 Codex와 3P가 모두 불가하여 자동 승인을 보류(Fail-Closed)하고 소유자 확인을 요구합니다.";
      warnings.push(failClosedMsg);
      reasons.push(failClosedMsg);
    }
    const autoApproveBlocked = Boolean(
      !panelistA?.availableNow ||
        !panelistB?.availableNow ||
        crossFamilyDegraded ||
        panelSameFamilyFallback ||
        failClosed
    );
    const ownerEscalationRequired = Boolean(autoApproveBlocked || panelRequiresOwnerConfirmation);

    const thirdPartyAdvisory = {
      availableNow: Boolean(avail.antigravity3p?.opusAvailable && !avail.subscriptionErrorBlocked),
      agent: "antigravity",
      model: DEFAULT_3P_OPUS_MODEL,
      effort: "high",
      useG1Credits: false,
      cliArgs: buildWorkerCliArgs({
        agent: "antigravity",
        model: DEFAULT_3P_OPUS_MODEL,
        effort: "high",
        is3p: true,
        timeoutMs: 600000,
      }),
      tier1NonHighRiskSplitOnly: true,
      neverAutoApproveTier2: true,
    };

    return redactDeep({
      ok: true,
      schema: RECOMMENDATION_SCHEMA,
      policySchema: MODEL_POLICY_SCHEMA,
      policyVersion: DEFAULT_MODEL_POLICY.version,
      task,
      asOf: asOfInfo.iso,
      risk,
      effectiveRisk,
      profileCollectedAt: profile.collectedAt || null,
      profileLoadReason: fallbackToStaticDefaults ? profileLoadReason : null,
      fallbackToStaticDefaults,
      liveOverlayApplied: overlay.liveOverlayApplied,
      liveOverlayWarnings: overlay.liveOverlayWarnings,
      antigravityTier,
      surplusRecoveryEligible: Boolean(avail.antigravity3p?.surplusRecoveryEligible),
      subscriptionErrorBlocked: avail.subscriptionErrorBlocked,
      crossFamilyDegraded,
      sameFamilyFallback: panelSameFamilyFallback,
      requiresTrackAOnFallback: panelRequiresTrackA,
      requiresOwnerConfirmationOnFallback: panelRequiresOwnerConfirmation,
      ownerEscalationRequired,
      autoApproveBlocked,
      failClosed,
      failClosedReason,
      codexEmergencyBoundary,
      evidenceCitationGuard,
      antiHallucinationGuards: ANTI_HALLUCINATION_GUARDS,
      evaluationBasis,
      panelistA,
      panelistB,
      thirdPartyAdvisory,
      panel: {
        panelistA,
        panelistB,
        crossFamilyDegraded,
      },
      policyBlockedTopCandidates,
      reasons,
      warnings,
      guardrails,
    });
  }

  // task === "design_consult"
  const consultPolicies = profile.policies || DEFAULT_ADVISOR_POLICY.providers;
  const googleConsultPool = buildGoogleCandidatePool(profile, avail, task, effectiveRisk, { baseStaticRank: 0 });
  const localClaudeConsultPool = buildLocalClaudePool(profile, avail, task, effectiveRisk, { baseStaticRank: 50 });
  const enabledConsultExternal = buildAllowedCrossFamilyItems(profile, avail, "__none__", {
    allowedPolicyModes: new Set(["enabled"]),
    baseStaticRank: 100,
    effectiveRisk,
    requestedCodexEffort,
  });

  /** @type {Array<{ candidate: any, aaMetrics: any | null, staticTierRank: number }>} */
  const enabledAvailableConsultItems = [];
  if (consultPolicies.antigravity === "enabled" && avail.antigravityGemini.availableNow) {
    googleConsultPool.forEach((cand, idx) => {
      enabledAvailableConsultItems.push({
        candidate: cand,
        aaMetrics: lookupModelAaMetrics(profile, "antigravity", cand.model),
        staticTierRank: idx,
      });
    });
  }
  if (consultPolicies.claude === "enabled" && avail.claude.availableNow) {
    localClaudeConsultPool.forEach((cand, idx) => {
      enabledAvailableConsultItems.push({
        candidate: cand,
        aaMetrics: lookupModelAaMetrics(profile, "claude", cand.model),
        staticTierRank: 50 + idx,
      });
    });
  }
  enabledAvailableConsultItems.push(...enabledConsultExternal);

  const rankedConsultPrimary = rankCandidatesByAa(enabledAvailableConsultItems, task, effectiveRisk);
  const emergencyCrossConsult = pickAllowedCrossFamilyExtra(
    profile,
    avail,
    rankedConsultPrimary[0]?.family || "google",
    task,
    effectiveRisk,
    { allowEmergencyCodex: codexEmergencyBoundary.allowEmergencyCodex, requestedCodexEffort }
  );
  const threePConsult = build3pClaudeCandidate(guardrails, effectiveRisk, avail, profile, task);

  let primaryConsult = null;
  let counterpart = null;

  const applyStandardNeonFloor =
    effectiveRisk !== "high" &&
    consultPolicies.antigravity === "enabled" &&
    avail.antigravityGemini.availableNow &&
    googleConsultPool.length > 0;

  if (rankedConsultPrimary.length > 0) {
    primaryConsult = applyStandardNeonFloor ? googleConsultPool[0] : rankedConsultPrimary[0];
    reasons.push(`주 설계 협의 모델로 ${primaryConsult.model}(요금제·잔여 할당량·AA 기준 확인됨)을 선정했습니다.`);

    const codexPrimaryConsult =
      consultPolicies.codex === "enabled" && guardrails.allowCodexAstra !== false
        ? buildCodexPrimaryCandidate(profile, avail, task, effectiveRisk, { requestedCodexEffort })
        : null;
    const crossEnabled = rankedConsultPrimary.filter((c) => c.family !== primaryConsult.family);
    if (
      primaryConsult.family !== "openai" &&
      codexPrimaryConsult &&
      codexPrimaryConsult.availableNow
    ) {
      counterpart = codexPrimaryConsult;
      reasons.push(
        `반대 관점 검증용 2순위로 Codex(${codexPrimaryConsult.model}, effort: ${codexPrimaryConsult.effort})를 배정했습니다.`
      );
    } else if (crossEnabled.length > 0) {
      counterpart = crossEnabled[0];
      reasons.push(`반대 관점 검증용 2순위로 ${counterpart.provider}/${counterpart.model}을 배정했습니다.`);
    } else if (primaryConsult.family !== "anthropic" && threePConsult && threePConsult.availableNow) {
      counterpart = threePConsult;
      reasons.push(`반대 관점 검증용 2순위로 Antigravity 무료 3P(${threePConsult.model}, useG1Credits:false)를 배정했습니다.`);
    } else {
      const emergencyOther = pickAllowedCrossFamilyExtra(
        profile,
        avail,
        primaryConsult.family,
        task,
        effectiveRisk,
        { allowEmergencyCodex: codexEmergencyBoundary.allowEmergencyCodex, requestedCodexEffort }
      );
      if (emergencyOther) {
        counterpart = emergencyOther;
        reasons.push(`반대 관점 검증용 2순위로 정책 허용 ${emergencyOther.provider}/${emergencyOther.model}을 배정했습니다.`);
      } else {
        warnings.push("설계 협의용 반대 가문 가용 모델이 없어 단일 가문 주 모델만 반환합니다.");
      }
    }
  } else if (emergencyCrossConsult) {
    primaryConsult = emergencyCrossConsult;
    counterpart = null;
    warnings.push("Antigravity·Claude 모두 비가용 상태여서 정책 허용 이종 모델을 주 모델로 배정했습니다.");
  } else {
    primaryConsult = googleConsultPool[0];
    warnings.push("모든 설계 협의 모델이 비가용 상태입니다.");
  }

  const consultUsesSol = Boolean(
    (primaryConsult &&
      primaryConsult.provider === "codex" &&
      String(primaryConsult.model || "").toLowerCase() === "gpt-6.2-sol") ||
      (counterpart &&
        counterpart.provider === "codex" &&
        String(counterpart.model || "").toLowerCase() === "gpt-6.2-sol")
  );
  if (consultUsesSol) {
    const citationMsg =
      "codex_sol_evidence_citation_required: Codex gpt-6.2-sol(비환각률 38.9%) 선택 — 원문·diff·테스트 근거 인용이 필수입니다.";
    warnings.push(citationMsg);
    reasons.push(citationMsg);
  }

  return redactDeep({
    ok: true,
    schema: RECOMMENDATION_SCHEMA,
    policySchema: MODEL_POLICY_SCHEMA,
    policyVersion: DEFAULT_MODEL_POLICY.version,
    antigravityTier,
    surplusRecoveryEligible: Boolean(avail.antigravity3p?.surplusRecoveryEligible),
    codexEmergencyBoundary,
    evidenceCitationGuard: consultUsesSol ? SOL_EVIDENCE_CITATION_GUARD : null,
    antiHallucinationGuards: ANTI_HALLUCINATION_GUARDS,
    task,
    asOf: asOfInfo.iso,
    risk,
    effectiveRisk,
    profileCollectedAt: profile.collectedAt || null,
    profileLoadReason: fallbackToStaticDefaults ? profileLoadReason : null,
    fallbackToStaticDefaults,
    liveOverlayApplied: overlay.liveOverlayApplied,
    liveOverlayWarnings: overlay.liveOverlayWarnings,
    subscriptionErrorBlocked: avail.subscriptionErrorBlocked,
    evaluationBasis,
    primary: primaryConsult,
    counterpart,
    policyBlockedTopCandidates,
    reasons,
    warnings,
    guardrails,
  });
}

/**
 * 공급자 정책(`enabled` / `emergency_only` / `disabled`), 수동 요금제, 글로벌 가드레일을 원자적으로 갱신한다.
 *
 * @param {{
 *   provider: "antigravity" | "claude" | "codex" | "opencode",
 *   mode?: "enabled" | "emergency_only" | "disabled",
 *   plan?: string,
 *   allow3pOpus?: boolean,
 *   min3pWeekly?: number,
 *   min3pWeeklyOpus?: number,
 *   allowCodexAstra?: boolean,
 *   minCodex5h?: number,
 *   home?: string,
 *   homeDir?: string,
 *   stateDir?: string,
 *   asOf?: string,
 * }} options
 * @returns {any}
 */
export function updateProviderPolicy(options = {}) {
  const provider = typeof options?.provider === "string" ? options.provider.trim().toLowerCase() : "";
  if (!VALID_PROVIDERS.has(provider)) {
    throw makeError("INVALID_PROVIDER", "--provider는 antigravity, claude, codex, opencode 중 하나여야 합니다.");
  }

  const hasMode = options.mode !== undefined && options.mode !== null;
  const hasPlan = options.plan !== undefined && options.plan !== null;
  const hasOpus = options.allow3pOpus !== undefined && options.allow3pOpus !== null;
  const hasSonnet = options.allow3pSonnet !== undefined && options.allow3pSonnet !== null;
  const hasMinWeekly = options.min3pWeekly !== undefined && options.min3pWeekly !== null;
  const hasMinWeeklyOpus = options.min3pWeeklyOpus !== undefined && options.min3pWeeklyOpus !== null;
  const hasMin3p5h = options.min3p5h !== undefined && options.min3p5h !== null;
  const hasCodexAstra = options.allowCodexAstra !== undefined && options.allowCodexAstra !== null;
  const hasMinCodexWeekly = options.minCodexWeekly !== undefined && options.minCodexWeekly !== null;
  const hasMinCodex5h = options.minCodex5h !== undefined && options.minCodex5h !== null;
  if (
    !hasMode &&
    !hasPlan &&
    !hasOpus &&
    !hasSonnet &&
    !hasMinWeekly &&
    !hasMinWeeklyOpus &&
    !hasMin3p5h &&
    !hasCodexAstra &&
    !hasMinCodexWeekly &&
    !hasMinCodex5h
  ) {
    throw makeError(
      "MISSING_POLICY_CHANGE",
      "--mode, --plan, --allow-3p-opus, --allow-3p-sonnet, --min-3p-weekly, --min-3p-weekly-opus, --min-3p-5h, --allow-codex-astra, --min-codex-weekly, --min-codex-5h 중 하나 이상이 필요합니다."
    );
  }

  if (hasMode && !VALID_POLICY_MODES.has(options.mode)) {
    throw makeError("INVALID_POLICY_MODE", "--mode는 enabled, active, emergency_only, disabled 중 하나여야 합니다.");
  }
  if (hasPlan && (typeof options.plan !== "string" || !options.plan.trim())) {
    throw makeError("INVALID_PLAN_TIER", "--plan 값은 비어 있지 않은 문자열이어야 합니다.");
  }
  if (hasOpus && typeof options.allow3pOpus !== "boolean") {
    throw makeError("INVALID_GUARDRAIL", "--allow-3p-opus 값은 true 또는 false여야 합니다.");
  }
  if (hasSonnet && typeof options.allow3pSonnet !== "boolean") {
    throw makeError("INVALID_GUARDRAIL", "--allow-3p-sonnet 값은 true 또는 false여야 합니다.");
  }
  if (hasCodexAstra && typeof options.allowCodexAstra !== "boolean") {
    throw makeError("INVALID_GUARDRAIL", "--allow-codex-astra 값은 true 또는 false여야 합니다.");
  }
  if (hasMinWeekly) {
    const num = options.min3pWeekly === "" || typeof options.min3pWeekly === "boolean" ? NaN : Number(options.min3pWeekly);
    if (!Number.isFinite(num) || num < 0 || num > 1) {
      throw makeError("INVALID_GUARDRAIL", "--min-3p-weekly 값은 0 이상 1 이하의 숫자여야 합니다.");
    }
  }
  if (hasMinWeeklyOpus) {
    const num =
      options.min3pWeeklyOpus === "" || typeof options.min3pWeeklyOpus === "boolean"
        ? NaN
        : Number(options.min3pWeeklyOpus);
    if (!Number.isFinite(num) || num < 0 || num > 1) {
      throw makeError("INVALID_GUARDRAIL", "--min-3p-weekly-opus 값은 0 이상 1 이하의 숫자여야 합니다.");
    }
  }
  if (hasMin3p5h) {
    const num = options.min3p5h === "" || typeof options.min3p5h === "boolean" ? NaN : Number(options.min3p5h);
    if (!Number.isFinite(num) || num < 0 || num > 1) {
      throw makeError("INVALID_GUARDRAIL", "--min-3p-5h 값은 0 이상 1 이하의 숫자여야 합니다.");
    }
  }
  if (hasMinCodexWeekly) {
    const num =
      options.minCodexWeekly === "" || typeof options.minCodexWeekly === "boolean"
        ? NaN
        : Number(options.minCodexWeekly);
    if (!Number.isFinite(num) || num < 0 || num > 1) {
      throw makeError("INVALID_GUARDRAIL", "--min-codex-weekly 값은 0 이상 1 이하의 숫자여야 합니다.");
    }
  }
  if (hasMinCodex5h) {
    const num =
      options.minCodex5h === "" || typeof options.minCodex5h === "boolean"
        ? NaN
        : Number(options.minCodex5h);
    if (!Number.isFinite(num) || num < 0 || num > 1) {
      throw makeError("INVALID_GUARDRAIL", "--min-codex-5h 값은 0 이상 1 이하의 숫자여야 합니다.");
    }
  }

  const asOfInfo = options.asOf
    ? parseStrictIsoWithTz(options.asOf, "--as-of")
    : { iso: new Date().toISOString(), ms: Date.now() };

  resolveStateDir(options);
  const loaded = loadProfileSafe(options);
  const profile =
    loaded.ok && loaded.profile
      ? structuredClone(loaded.profile)
      : buildStaticFallbackProfile(asOfInfo.iso);

  const normalized = normalizePolicyConfig(profile);
  if (hasMode) {
    normalized.policies[provider] = options.mode === "active" ? "enabled" : options.mode;
  }
  if (hasPlan) {
    normalized.manualPlanOverrides[provider] = redactText(options.plan.trim());
  }
  /** @type {string[]} */
  const policyWarnings = [];
  /** @type {string[]} */
  const retiredOptionsIgnored = [];
  if (hasOpus) {
    normalized.guardrails.allow3pOpus = options.allow3pOpus;
    normalized.guardrails.max3pModel = options.allow3pOpus ? DEFAULT_3P_OPUS_MODEL : null;
  }
  // SSOT 퇴출 정책: 호환 옵션 allow3pSonnet을 파싱하더라도 항상 false로 강제 고정한다.
  normalized.guardrails.allow3pSonnet = false;
  if (hasSonnet && options.allow3pSonnet === true) {
    retiredOptionsIgnored.push("allow3pSonnet");
    policyWarnings.push(
      "SSOT 퇴출 정책(allow3pSonnet: false)에 따라 allow3pSonnet=true 호환 요청을 무시하고 false로 강제 고정했습니다."
    );
  }
  if (hasMinWeekly) {
    const reqVal = Number(options.min3pWeekly);
    const floor = DEFAULT_ADVISOR_POLICY.guardrails.min3pWeeklyFraction;
    normalized.guardrails.min3pWeeklyFraction = Math.max(floor, reqVal);
    if (reqVal < floor) {
      policyWarnings.push(`SSOT 하한 보호: min3pWeeklyFraction(${reqVal})을 하한(${floor})으로 강제 고정했습니다.`);
    }
  }
  if (hasMinWeeklyOpus) {
    const reqVal = Number(options.min3pWeeklyOpus);
    const floor = DEFAULT_ADVISOR_POLICY.guardrails.min3pWeeklyOpusFraction;
    normalized.guardrails.min3pWeeklyOpusFraction = Math.max(floor, reqVal);
    if (reqVal < floor) {
      policyWarnings.push(`SSOT 하한 보호: min3pWeeklyOpusFraction(${reqVal})을 하한(${floor})으로 강제 고정했습니다.`);
    }
  }
  if (hasMin3p5h) {
    const reqVal = Number(options.min3p5h);
    const floor = DEFAULT_ADVISOR_POLICY.guardrails.min3p5hFraction;
    normalized.guardrails.min3p5hFraction = Math.max(floor, reqVal);
    if (reqVal < floor) {
      policyWarnings.push(`SSOT 하한 보호: min3p5hFraction(${reqVal})을 하한(${floor})으로 강제 고정했습니다.`);
    }
  }
  if (hasCodexAstra) {
    normalized.guardrails.allowCodexAstra = options.allowCodexAstra;
    normalized.guardrails.maxCodexModel = options.allowCodexAstra
      ? "gpt-6.3-astra"
      : "gpt-6.2-sol";
  }
  if (hasMinCodexWeekly) {
    const reqVal = Number(options.minCodexWeekly);
    const floor = DEFAULT_ADVISOR_POLICY.guardrails.minCodexWeeklyFraction;
    normalized.guardrails.minCodexWeeklyFraction = Math.max(floor, reqVal);
    if (reqVal < floor) {
      policyWarnings.push(`SSOT 하한 보호: minCodexWeeklyFraction(${reqVal})을 하한(${floor})으로 강제 고정했습니다.`);
    }
  }
  if (hasMinCodex5h) {
    const reqVal = Number(options.minCodex5h);
    const floor = DEFAULT_ADVISOR_POLICY.guardrails.minCodex5hFraction;
    normalized.guardrails.minCodex5hFraction = Math.max(floor, reqVal);
    if (reqVal < floor) {
      policyWarnings.push(`SSOT 하한 보호: minCodex5hFraction(${reqVal})을 하한(${floor})으로 강제 고정했습니다.`);
    }
  }

  profile.schema = PROFILE_SCHEMA;
  profile.policies = normalized.policies;
  profile.manualPlanOverrides = normalized.manualPlanOverrides;
  profile.guardrails = normalized.guardrails;
  profile.policyUpdatedAt = asOfInfo.iso;
  profile.missingPlanTiers = computeEffectivePlansAndMissing(
    profile.providers,
    profile.manualPlanOverrides
  );

  const sanitized = redactDeep(profile);
  atomicWriteStateFile0600("profile.json", `${JSON.stringify(sanitized, null, 2)}\n`, options);

  return redactDeep({
    ok: true,
    schema: PROFILE_SCHEMA,
    provider,
    policies: sanitized.policies,
    manualPlanOverrides: sanitized.manualPlanOverrides,
    guardrails: sanitized.guardrails,
    missingPlanTiers: sanitized.missingPlanTiers,
    ...(retiredOptionsIgnored.length > 0 ? { retiredOptionsIgnored } : {}),
    ...(policyWarnings.length > 0 ? { warnings: policyWarnings } : {}),
    profilePath: "~/.local/state/gon-orca-bots/model-advisor/profile.json",
  });
}

/**
 * 공급자 쿨다운을 설정하거나 해제해 `cooldowns.json`에 원자적으로 저장한다.
 *
 * @param {{
 *   provider: "antigravity" | "claude" | "codex" | "opencode",
 *   action: "set" | "clear",
 *   reason?: "usage_limit" | "billing_error" | "auth_error" | "manual",
 *   until?: string,
 *   note?: string,
 *   home?: string,
 *   homeDir?: string,
 *   stateDir?: string,
 *   asOf?: string,
 * }} options
 * @returns {any}
 */
export function updateCooldown(options = {}) {
  const provider = typeof options?.provider === "string" ? options.provider.trim().toLowerCase() : "";
  if (!VALID_PROVIDERS.has(provider)) {
    throw makeError("INVALID_PROVIDER", "--provider는 antigravity, claude, codex, opencode 중 하나여야 합니다.");
  }
  const action = options?.action;
  if (action !== "set" && action !== "clear") {
    throw makeError("INVALID_COOLDOWN_ACTION", "--set 또는 --clear 중 하나를 지정해야 합니다.");
  }

  const asOfInfo = options.asOf
    ? parseStrictIsoWithTz(options.asOf, "--as-of")
    : { iso: new Date().toISOString(), ms: Date.now() };

  resolveStateDir(options);
  const existing = loadCooldownsSafe(options);
  let entries = existing.entries.filter((e) => e.provider !== provider);

  if (action === "set") {
    const reason = typeof options.reason === "string" ? options.reason.trim() : "";
    if (!VALID_COOLDOWN_REASON_SET.has(reason)) {
      throw makeError(
        "INVALID_COOLDOWN_REASON",
        "--reason은 usage_limit, billing_error, auth_error, manual 중 하나여야 합니다."
      );
    }
    const untilInfo = parseStrictIsoWithTz(options.until, "--until");
    const note =
      typeof options.note === "string" && options.note.trim()
        ? redactText(options.note.trim()).slice(0, 500)
        : null;
    entries.push({
      provider,
      reason,
      until: untilInfo.iso,
      setAt: asOfInfo.iso,
      note,
    });
  }

  entries = entries.sort((a, b) => cmpStr(a.provider, b.provider) || cmpStr(a.until, b.until));
  const payload = redactDeep({
    schema: COOLDOWNS_SCHEMA,
    updatedAt: asOfInfo.iso,
    entries,
  });

  atomicWriteStateFile0600("cooldowns.json", `${JSON.stringify(payload, null, 2)}\n`, options);

  return redactDeep({
    ok: true,
    schema: COOLDOWNS_SCHEMA,
    action,
    provider,
    updatedAt: payload.updatedAt,
    entries: payload.entries,
    cooldownsPath: "~/.local/state/gon-orca-bots/model-advisor/cooldowns.json",
  });
}

/**
 * 현재 상태 보고서를 조회한다(`status` 서브커맨드 내부 로직).
 * @param {{ asOf?: string, home?: string, homeDir?: string, stateDir?: string, live?: boolean, runner?: Function }} [options]
 */
function buildStatusReport(options = {}) {
  const asOfInfo = options.asOf
    ? parseStrictIsoWithTz(options.asOf, "--as-of")
    : { iso: new Date().toISOString(), ms: Date.now() };
  resolveStateDir(options);

  const loaded = loadProfileSafe(options);
  if (!loaded.ok || !loaded.profile || !loaded.profile.collectedAt) {
    const cooldownLoad = loadCooldownsSafe(options);
    const activeCooldowns = cooldownLoad.entries.filter((e) => Date.parse(e.until) > asOfInfo.ms);
    return redactDeep({
      ok: true,
      schema: STATUS_SCHEMA,
      collected: false,
      collectedAt: null,
      asOf: asOfInfo.iso,
      staleWarning: false,
      ageDays: null,
      reason: loaded.ok ? "PROFILE_NOT_COLLECTED_YET" : loaded.reason,
      activeCooldowns,
      missingPlanTiers: [],
      guardrails: loaded.ok ? loaded.profile.guardrails : DEFAULT_ADVISOR_POLICY.guardrails,
      policies: loaded.ok ? loaded.profile.policies : DEFAULT_ADVISOR_POLICY.providers,
      providers: loaded.ok ? loaded.profile.providers : null,
      liveOverlayApplied: false,
      liveOverlayWarnings: cooldownLoad.warning ? [cooldownLoad.warning] : [],
      message: "수집된 OAuth 모델 프로파일이 없습니다. `model-advisor collect`를 먼저 실행하세요.",
    });
  }

  const overlay = applyLiveOverlay(loaded.profile, {
    asOf: asOfInfo.iso,
    home: options.home,
    homeDir: options.homeDir,
    stateDir: options.stateDir,
    offline: !options.live,
    runner: options.runner,
  });
  const profile = overlay.profile;
  const collectedMs = Date.parse(profile.collectedAt);
  const staleLimitMs = DEFAULT_ADVISOR_POLICY.staleProfileDays * 24 * 60 * 60 * 1000;
  const ageMs = Number.isFinite(collectedMs) ? Math.max(0, asOfInfo.ms - collectedMs) : 0;
  const ageDays = Math.round((ageMs / (24 * 60 * 60 * 1000)) * 100) / 100;
  const staleWarning = Number.isFinite(collectedMs) && ageMs > staleLimitMs;

  return redactDeep({
    ok: true,
    schema: STATUS_SCHEMA,
    collected: true,
    collectedAt: profile.collectedAt,
    asOf: asOfInfo.iso,
    ageDays,
    staleWarning,
    benchmarkSource: profile.benchmarkSource || null,
    liveOverlayApplied: overlay.liveOverlayApplied,
    liveOverlayWarnings: overlay.liveOverlayWarnings,
    activeCooldowns: overlay.activeCooldowns,
    missingPlanTiers: profile.missingPlanTiers || [],
    policies: profile.policies,
    guardrails: profile.guardrails,
    providers: profile.providers,
    warnings: [
      ...(profile.warnings || []),
      ...(staleWarning ? [`수집 프로파일이 ${DEFAULT_ADVISOR_POLICY.staleProfileDays}일을 초과했습니다(${ageDays}일 경과). 재수집을 권장합니다.`] : []),
    ],
  });
}

/**
 * 상태 보고서를 가독성 높은 한국어 Markdown 요약으로 직렬화한다.
 * @param {any} statusReport
 * @returns {string}
 */
export function formatStatusMarkdown(statusReport) {
  if (!statusReport || typeof statusReport !== "object" || !statusReport.collected) {
    const msg = statusReport?.message || "수집된 OAuth 모델 프로파일이 없습니다.";
    return `${redactText(`# OAuth 모델 어드바이저 상태\n\n- **상태**: 미수집\n- **안내**: ${msg}`)}\n`;
  }

  const lines = [
    "# OAuth 모델 어드바이저 상태",
    "",
    formatBenchmarkSourceLine(statusReport.benchmarkSource),
    `- **기준 시각**: ${statusReport.asOf}`,
    `- **수집 시각**: ${statusReport.collectedAt} (${statusReport.ageDays ?? 0}일 경과${statusReport.staleWarning ? " · **노후 경고(7일 초과)**" : ""})`,
    `- **실시간 보정**: ${statusReport.liveOverlayApplied ? "적용됨" : "스냅샷 + 쿨다운만 반영"}`,
    `- **미확인 요금제**: ${statusReport.missingPlanTiers?.length ? statusReport.missingPlanTiers.join(", ") : "없음"}`,
    "",
    ...buildProviderMarkdownTable(
      statusReport.providers || {},
      statusReport.policies || {},
      statusReport.activeCooldowns || []
    ),
  ];

  const aaTable = buildAaModelsMarkdownTable(statusReport.providers || {});
  if (aaTable.length > 0) {
    lines.push("", ...aaTable);
  }

  const g = statusReport.guardrails || DEFAULT_ADVISOR_POLICY.guardrails;
  lines.push(
    "",
    `- **Option A 가드레일**: \`allow3pOpus=${String(g.allow3pOpus)}\`, \`max3pModel=${g.max3pModel}\`, \`min3pWeeklyFraction=${g.min3pWeeklyFraction}\`, \`min3pWeeklyOpusFraction=${g.min3pWeeklyOpusFraction ?? DEFAULT_ADVISOR_POLICY.guardrails.min3pWeeklyOpusFraction}\`, \`blockOnSubscriptionError=${String(g.blockOnSubscriptionError)}\`, \`allowCodexAstra=${String(g.allowCodexAstra ?? false)}\`, \`maxCodexModel=${g.maxCodexModel ?? DEFAULT_ADVISOR_POLICY.guardrails.maxCodexModel}\`, \`minCodex5hFraction=${g.minCodex5hFraction ?? DEFAULT_ADVISOR_POLICY.guardrails.minCodex5hFraction}\``
  );

  const combinedWarnings = [
    ...(statusReport.warnings || []),
    ...(statusReport.liveOverlayWarnings || []),
  ];
  if (combinedWarnings.length > 0) {
    lines.push("", "## 경고");
    for (const w of combinedWarnings) {
      lines.push(`- ${w}`);
    }
  }

  return `${redactText(lines.join("\n"))}\n`;
}

/**
 * CLI 옵션 인자에서 값 하나를 소비한다.
 * @param {string[]} argv
 * @param {number} idx
 * @param {string} flag
 */
function takeArgValue(argv, idx, flag) {
  if (idx + 1 >= argv.length || argv[idx + 1].startsWith("--")) {
    throw makeError("MISSING_OPTION_VALUE", `${flag} 옵션에 값이 필요합니다.`);
  }
  return argv[idx + 1];
}

/**
 * 도움말 텍스트를 반환한다.
 */
function getUsageText() {
  return [
    "사용법: model-advisor <subcommand> [options]",
    "",
    "서브커맨드:",
    "  collect    [--as-of <ISO>] [--home <dir>] [--plan-override <p=tier>...] [--write-summary] [--dry-run] [--skip-benchmarks] [--offline] [--compact]",
    "  recommend  --task <pr_review|decision_panel|design_consult> [--risk <standard|high>] [--author-agent <str>] [--as-of <ISO>] [--home <dir>] [--offline] [--compact]",
    "  status     [--home <dir>] [--as-of <ISO>] [--live] [--format json|md] [--compact]",
    "  policy     --provider <antigravity|claude|codex|opencode> [--mode <enabled|emergency_only|disabled>] [--plan <tier>] [--allow-3p-opus <true|false>] [--min-3p-weekly <0..1>] [--min-3p-weekly-opus <0..1>] [--allow-codex-astra <true|false>] [--min-codex-5h <0..1>] [--home <dir>] [--as-of <ISO>] [--compact]",
    "  cooldown   --provider <antigravity|claude|codex|opencode> (--set --reason <usage_limit|billing_error|auth_error|manual> --until <ISO> [--note <text>] | --clear) [--home <dir>] [--as-of <ISO>] [--compact]",
    "",
  ].join("\n");
}

/**
 * CLI 진입점 함수.
 *
 * @param {string[]} [argv]
 * @param {{
 *   runner?: Function,
 *   fetchFn?: Function,
 *   benchmarkFetcher?: Function,
 *   apiKey?: string,
 *   stdout?: (s: string) => void,
 *   stderr?: (s: string) => void,
 * }} [options]
 * @returns {Promise<number>} 종료 코드 (`0`: 성공, `2`: 인자/입력/보안 오류)
 */
export async function main(argv = process.argv.slice(2), options = {}) {
  const writeOut = options.stdout || ((s) => process.stdout.write(s));
  const writeErr = options.stderr || ((s) => process.stderr.write(s));

  const formatJson = (obj, compact) =>
    compact ? `${JSON.stringify(obj)}\n` : `${JSON.stringify(obj, null, 2)}\n`;

  if (!Array.isArray(argv) || argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    writeOut(getUsageText());
    return 0;
  }

  const subcommand = argv[0];
  const rest = argv.slice(1);
  let compact = false;

  try {
    if (subcommand === "collect") {
      /** @type {Record<string, string>} */
      const planOverrides = {};
      let asOf;
      let home;
      let writeSummary = false;
      let dryRun = false;
      let skipBenchmarks = false;
      let offline = false;

      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i];
        if (arg === "--compact") compact = true;
        else if (arg === "--write-summary") writeSummary = true;
        else if (arg === "--dry-run") dryRun = true;
        else if (arg === "--skip-benchmarks") skipBenchmarks = true;
        else if (arg === "--offline") offline = true;
        else if (arg === "--as-of") {
          asOf = takeArgValue(rest, i, "--as-of");
          i += 1;
        } else if (arg === "--home") {
          home = takeArgValue(rest, i, "--home");
          i += 1;
        } else if (arg === "--plan-override") {
          const pair = takeArgValue(rest, i, "--plan-override");
          i += 1;
          const eq = pair.indexOf("=");
          if (eq <= 0 || eq === pair.length - 1) {
            throw makeError("INVALID_PLAN_OVERRIDE", "--plan-override 형식은 <provider=tier>여야 합니다.");
          }
          planOverrides[pair.slice(0, eq).trim().toLowerCase()] = pair.slice(eq + 1).trim();
        } else {
          throw makeError("UNKNOWN_OPTION", `알 수 없는 collect 옵션입니다: ${arg}`);
        }
      }

      const res = await collectOAuthProfile({
        asOf,
        home,
        planOverrides,
        writeSummary,
        dryRun,
        skipBenchmarks,
        offline,
        apiKey: options.apiKey,
        runner: options.runner,
        fetchFn: options.fetchFn,
        benchmarkFetcher: options.benchmarkFetcher,
      });
      writeOut(formatJson(res, compact));
      return 0;
    }

    if (subcommand === "recommend") {
      let task;
      let risk = "standard";
      let authorAgent;
      let riskDomain;
      let workCategory;
      let asOf;
      let home;
      let offline = false;

      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i];
        if (arg === "--compact") compact = true;
        else if (arg === "--offline") offline = true;
        else if (arg === "--task") {
          task = takeArgValue(rest, i, "--task");
          i += 1;
        } else if (arg === "--risk") {
          risk = takeArgValue(rest, i, "--risk");
          i += 1;
        } else if (arg === "--author-agent") {
          authorAgent = takeArgValue(rest, i, "--author-agent");
          i += 1;
        } else if (arg === "--risk-domain") {
          riskDomain = takeArgValue(rest, i, "--risk-domain");
          i += 1;
        } else if (arg === "--work-category") {
          workCategory = takeArgValue(rest, i, "--work-category");
          i += 1;
        } else if (arg === "--as-of") {
          asOf = takeArgValue(rest, i, "--as-of");
          i += 1;
        } else if (arg === "--home") {
          home = takeArgValue(rest, i, "--home");
          i += 1;
        } else {
          throw makeError("UNKNOWN_OPTION", `알 수 없는 recommend 옵션입니다: ${arg}`);
        }
      }

      const res = recommendModels({
        task,
        risk,
        authorAgent,
        ...(riskDomain ? { riskDomain } : {}),
        ...(workCategory ? { workCategory } : {}),
        asOf,
        home,
        offline,
        runner: options.runner,
      });
      writeOut(formatJson(res, compact));
      return 0;
    }

    if (subcommand === "status") {
      let home;
      let asOf;
      let live = false;
      let format = "json";

      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i];
        if (arg === "--compact") compact = true;
        else if (arg === "--live") live = true;
        else if (arg === "--home") {
          home = takeArgValue(rest, i, "--home");
          i += 1;
        } else if (arg === "--as-of") {
          asOf = takeArgValue(rest, i, "--as-of");
          i += 1;
        } else if (arg === "--format") {
          format = takeArgValue(rest, i, "--format");
          i += 1;
          if (format !== "json" && format !== "md") {
            throw makeError("INVALID_FORMAT", "--format은 json 또는 md여야 합니다.");
          }
        } else {
          throw makeError("UNKNOWN_OPTION", `알 수 없는 status 옵션입니다: ${arg}`);
        }
      }

      const report = buildStatusReport({ home, asOf, live, runner: options.runner });
      if (format === "md") {
        writeOut(formatStatusMarkdown(report));
      } else {
        writeOut(formatJson(report, compact));
      }
      return 0;
    }

    if (subcommand === "policy") {
      let provider;
      let mode;
      let plan;
      let allow3pOpus;
      let allow3pSonnet;
      let min3pWeekly;
      let min3pWeeklyOpus;
      let min3p5h;
      let allowCodexAstra;
      let minCodexWeekly;
      let minCodex5h;
      let home;
      let asOf;

      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i];
        if (arg === "--compact") compact = true;
        else if (arg === "--provider") {
          provider = takeArgValue(rest, i, "--provider");
          i += 1;
        } else if (arg === "--mode") {
          mode = takeArgValue(rest, i, "--mode");
          i += 1;
        } else if (arg === "--plan") {
          plan = takeArgValue(rest, i, "--plan");
          i += 1;
        } else if (arg === "--allow-3p-opus") {
          const rawBool = takeArgValue(rest, i, "--allow-3p-opus").trim().toLowerCase();
          i += 1;
          if (rawBool === "true") allow3pOpus = true;
          else if (rawBool === "false") allow3pOpus = false;
          else throw makeError("INVALID_GUARDRAIL", "--allow-3p-opus 값은 true 또는 false여야 합니다.");
        } else if (arg === "--allow-3p-sonnet") {
          const rawBool = takeArgValue(rest, i, "--allow-3p-sonnet").trim().toLowerCase();
          i += 1;
          if (rawBool === "true") allow3pSonnet = true;
          else if (rawBool === "false") allow3pSonnet = false;
          else throw makeError("INVALID_GUARDRAIL", "--allow-3p-sonnet 값은 true 또는 false여야 합니다.");
        } else if (arg === "--min-3p-weekly") {
          const rawNum = takeArgValue(rest, i, "--min-3p-weekly");
          i += 1;
          min3pWeekly = rawNum.trim() === "" ? NaN : Number(rawNum);
        } else if (arg === "--min-3p-weekly-opus") {
          const rawNum = takeArgValue(rest, i, "--min-3p-weekly-opus");
          i += 1;
          min3pWeeklyOpus = rawNum.trim() === "" ? NaN : Number(rawNum);
        } else if (arg === "--min-3p-5h") {
          const rawNum = takeArgValue(rest, i, "--min-3p-5h");
          i += 1;
          min3p5h = rawNum.trim() === "" ? NaN : Number(rawNum);
        } else if (arg === "--allow-codex-astra") {
          const rawBool = takeArgValue(rest, i, "--allow-codex-astra").trim().toLowerCase();
          i += 1;
          if (rawBool === "true") allowCodexAstra = true;
          else if (rawBool === "false") allowCodexAstra = false;
          else throw makeError("INVALID_GUARDRAIL", "--allow-codex-astra 값은 true 또는 false여야 합니다.");
        } else if (arg === "--min-codex-weekly") {
          const rawNum = takeArgValue(rest, i, "--min-codex-weekly");
          i += 1;
          minCodexWeekly = rawNum.trim() === "" ? NaN : Number(rawNum);
        } else if (arg === "--min-codex-5h") {
          const rawNum = takeArgValue(rest, i, "--min-codex-5h");
          i += 1;
          minCodex5h = rawNum.trim() === "" ? NaN : Number(rawNum);
        } else if (arg === "--home") {
          home = takeArgValue(rest, i, "--home");
          i += 1;
        } else if (arg === "--as-of") {
          asOf = takeArgValue(rest, i, "--as-of");
          i += 1;
        } else {
          throw makeError("UNKNOWN_OPTION", `알 수 없는 policy 옵션입니다: ${arg}`);
        }
      }

      const res = updateProviderPolicy({
        provider,
        mode,
        plan,
        allow3pOpus,
        allow3pSonnet,
        min3pWeekly,
        min3pWeeklyOpus,
        min3p5h,
        allowCodexAstra,
        minCodexWeekly,
        minCodex5h,
        home,
        asOf,
      });
      writeOut(formatJson(res, compact));
      return 0;
    }

    if (subcommand === "cooldown") {
      let provider;
      let action;
      let reason;
      let until;
      let note;
      let home;
      let asOf;

      for (let i = 0; i < rest.length; i += 1) {
        const arg = rest[i];
        if (arg === "--compact") compact = true;
        else if (arg === "--set") {
          if (action === "clear") throw makeError("CONFLICTING_OPTIONS", "--set과 --clear는 함께 사용할 수 없습니다.");
          action = "set";
        } else if (arg === "--clear") {
          if (action === "set") throw makeError("CONFLICTING_OPTIONS", "--set과 --clear는 함께 사용할 수 없습니다.");
          action = "clear";
        } else if (arg === "--provider") {
          provider = takeArgValue(rest, i, "--provider");
          i += 1;
        } else if (arg === "--reason") {
          reason = takeArgValue(rest, i, "--reason");
          i += 1;
        } else if (arg === "--until") {
          until = takeArgValue(rest, i, "--until");
          i += 1;
        } else if (arg === "--note") {
          note = takeArgValue(rest, i, "--note");
          i += 1;
        } else if (arg === "--home") {
          home = takeArgValue(rest, i, "--home");
          i += 1;
        } else if (arg === "--as-of") {
          asOf = takeArgValue(rest, i, "--as-of");
          i += 1;
        } else {
          throw makeError("UNKNOWN_OPTION", `알 수 없는 cooldown 옵션입니다: ${arg}`);
        }
      }

      const res = updateCooldown({
        provider,
        action,
        reason,
        until,
        note,
        home,
        asOf,
      });
      writeOut(formatJson(res, compact));
      return 0;
    }

    throw makeError("UNKNOWN_SUBCOMMAND", `지원하지 않는 서브커맨드입니다: ${subcommand}`);
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String(err.code) : "CLI_ERROR";
    const message = redactText(err instanceof Error ? err.message : String(err));
    writeErr(formatJson({ ok: false, error: { code, message } }, true));
    return 2;
  }
}

/**
 * 비신뢰 내부 `request`/`payload` 객체에서 일괄 금지할 신뢰 호출자 전용 옵션 9종(R4-4·R5-m1·R7).
 */
export const CLI_FORBIDDEN_INNER_TRUSTED_OPTIONS = Object.freeze([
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
 * CLI 전 계층에서 존재 시 엄격 불리언(`typeof v === "boolean"`)만 허용하는 신뢰/격리 키(R7).
 */
export const CLI_STRICT_BOOLEAN_KEYS = Object.freeze([
  "requireKernelSandbox",
  "isCrossRepository",
  "trustedAuthor",
  "requireExpectedHeadRefOid",
  "enforceAllModels",
  "requireExecutableReview",
  "consumesWatchPrRetry",
  "offlineEnvEnforced",
  "requireDefectReproduced",
]);

/**
 * `audit-dispatch` · `executable-review` · `fact-adjudication` 전 CLI 서브커맨드가 공유하는
 * 단일 엄격 CLI 엔벨로프 파서(R7).
 *
 * 강제 불변식:
 * 1. `options`·`innerKey`·`secondaryInnerKey` 존재 시 평문 객체 검증.
 * 2. 지정된 불리언 신뢰 키(`booleanKeys`)는 모든 계층에서 엄격 `typeof v === "boolean"`만 허용(문자열·숫자·null·객체 즉시 차단).
 * 3. 신뢰 다이제스트 키(`digestKeys`)의 평면 최상위·내부 객체 주입 차단(`UNTRUSTED_DIGEST_INJECTION`) 및 `options`↔바깥 충돌 차단(`TRUSTED_DIGESTS_CONFLICT`).
 * 4. 비신뢰 내부 객체(`inner` / `secondary`)의 금지 옵션(`forbiddenInnerKeys` / `forbiddenSecondaryKeys`) 즉시 차단.
 * 5. `Object.hasOwn` 기반 계층 추출(`??` null 삼킴 원천 차단) 및 `optionKeys`/`contextKeys`의 전 계층(평면 포함 `outer`↔`options`↔`inner`↔`secondary`) 충돌 즉시 Fail-Closed 거부.
 *
 * @param {unknown} payload
 * @param {{
 *   innerKey?: string | null,
 *   requirePlainInner?: boolean,
 *   secondaryInnerKey?: string | null,
 *   optionKeys?: readonly string[],
 *   allowNullOptionKeys?: readonly string[],
 *   digestKeys?: readonly string[],
 *   forbiddenInnerKeys?: readonly string[],
 *   forbiddenSecondaryKeys?: readonly string[],
 *   contextKeys?: readonly string[],
 *   booleanKeys?: readonly string[],
 *   nonEmptyStringKeys?: readonly string[],
 *   aliasPairs?: readonly [string, string][],
 *   invalidCode?: string,
 *   innerInvalidCode?: string,
 *   conflictCode?: string,
 *   contextConflictCode?: string,
 *   aliasConflictCode?: string,
 *   normalizeKey?: (key: string, val: unknown) => unknown,
 * }} [spec]
 */
export function parseStrictCliEnvelope(payload, spec = {}) {
  const invalidCode = spec.invalidCode || "INVALID_CLI_OPTIONS";
  const innerInvalidCode = spec.innerInvalidCode || "INVALID_REQUEST";
  const conflictCode = spec.conflictCode || "CLI_OPTION_CONFLICT";
  const contextConflictCode = spec.contextConflictCode || conflictCode;
  const aliasConflictCode = spec.aliasConflictCode || "CLI_OPTION_CONFLICT";
  const allowNullSet = new Set(spec.allowNullOptionKeys || []);
  // R8 Minor 2: CLI_STRICT_BOOLEAN_KEYS를 전 CLI 기본 불리언 검증 목록으로 자동 적용
  const booleanSet = new Set([...CLI_STRICT_BOOLEAN_KEYS, ...(spec.booleanKeys || [])]);
  // R8 Minor 4: repoPath/worktreePath 존재 시 비어 있지 않은 문자열만 허용
  const nonEmptyStringSet = new Set(
    spec.nonEmptyStringKeys !== undefined ? spec.nonEmptyStringKeys : ["repoPath", "worktreePath"]
  );
  const contextKeySet = new Set(spec.contextKeys || []);
  const norm = typeof spec.normalizeKey === "function" ? spec.normalizeKey : (_k, v) => v;

  const valsEq = (a, b) => {
    if (Array.isArray(a) && Array.isArray(b)) {
      return a.length === b.length && a.every((v, idx) => v === b[idx]);
    }
    return a === b;
  };

  if (!isPlainPolicyObject(payload)) {
    return {
      ok: true,
      hasInner: false,
      hasSecondary: false,
      target: payload,
      secondary: null,
      cliOptions: {},
      mergedContext: {},
    };
  }

  if (Object.hasOwn(payload, "options") && payload.options !== undefined && !isPlainPolicyObject(payload.options)) {
    return { ok: false, code: invalidCode, reason: "CLI 입력의 options 필드는 객체여야 합니다." };
  }
  const optObj = isPlainPolicyObject(payload.options) ? payload.options : {};

  const innerKey = spec.innerKey || null;
  const hasInner = Boolean(innerKey && Object.hasOwn(payload, innerKey) && payload[innerKey] !== undefined);
  if (hasInner && spec.requirePlainInner !== false && !isPlainPolicyObject(payload[innerKey])) {
    return { ok: false, code: innerInvalidCode, reason: `CLI 입력의 ${innerKey} 필드는 객체여야 합니다.` };
  }
  const innerObj = hasInner && isPlainPolicyObject(payload[innerKey]) ? payload[innerKey] : null;
  const target = hasInner ? payload[innerKey] : payload;

  const secondaryKey = spec.secondaryInnerKey || null;
  const hasSecondary = Boolean(secondaryKey && Object.hasOwn(payload, secondaryKey) && payload[secondaryKey] !== undefined);
  if (hasSecondary && !isPlainPolicyObject(payload[secondaryKey])) {
    return { ok: false, code: invalidCode, reason: `CLI 입력의 ${secondaryKey} 필드는 객체여야 합니다.` };
  }
  const secondaryObj = hasSecondary ? payload[secondaryKey] : null;

  // 1) 비신뢰 내부 객체 금지 키 검사 (inner / secondary)
  if (innerObj && Array.isArray(spec.forbiddenInnerKeys)) {
    for (const k of spec.forbiddenInnerKeys) {
      if (Object.hasOwn(innerObj, k) && innerObj[k] !== undefined) {
        return {
          ok: false,
          code: invalidCode,
          reason: `비신뢰 내부 ${innerKey}에서 신뢰 옵션(${k})을 지정할 수 없습니다.`,
        };
      }
    }
  }
  if (secondaryObj && Array.isArray(spec.forbiddenSecondaryKeys)) {
    for (const k of spec.forbiddenSecondaryKeys) {
      if (Object.hasOwn(secondaryObj, k) && secondaryObj[k] !== undefined) {
        return {
          ok: false,
          code: invalidCode,
          reason: `내부 ${secondaryKey}에서 신뢰 옵션(${k})을 지정할 수 없습니다.`,
        };
      }
    }
  }

  // 2) 전 계층 엄격 원시 타입 검사 (불리언 신뢰 키 + 비어 있지 않은 경로 문자열 키)
  const layers = [
    { name: "options", obj: optObj },
    { name: "outer", obj: payload },
  ];
  if (innerObj) layers.push({ name: innerKey, obj: innerObj });
  if (secondaryObj) layers.push({ name: secondaryKey, obj: secondaryObj });

  if (booleanSet.size > 0) {
    for (const key of booleanSet) {
      for (const layer of layers) {
        if (Object.hasOwn(layer.obj, key) && layer.obj[key] !== undefined && typeof layer.obj[key] !== "boolean") {
          return {
            ok: false,
            code: invalidCode,
            reason: `CLI 신뢰 옵션(${layer.name}.${key})은 엄격한 boolean이어야 합니다.`,
          };
        }
      }
    }
  }
  if (nonEmptyStringSet.size > 0) {
    for (const key of nonEmptyStringSet) {
      for (const layer of layers) {
        if (
          Object.hasOwn(layer.obj, key) &&
          layer.obj[key] !== undefined &&
          (typeof layer.obj[key] !== "string" || !layer.obj[key].trim())
        ) {
          return {
            ok: false,
            code: invalidCode,
            reason: `CLI 경로 옵션(${layer.name}.${key})은 비어 있지 않은 문자열이어야 합니다.`,
          };
        }
      }
    }
  }

  /** @type {Record<string, unknown>} */
  const cliOptions = {};

  // 3) 신뢰 다이제스트 키 검사(평면 최상위·내부 주입 차단 + options↔바깥 충돌 차단)
  if (Array.isArray(spec.digestKeys)) {
    for (const k of spec.digestKeys) {
      if (innerObj && Object.hasOwn(innerObj, k) && innerObj[k] !== undefined) {
        return {
          ok: false,
          code: "UNTRUSTED_DIGEST_INJECTION",
          reason: `비신뢰 내부 ${innerKey}에서 ${k}를 지정할 수 없습니다.`,
        };
      }
      if (!hasInner && Object.hasOwn(payload, k) && payload[k] !== undefined) {
        return {
          ok: false,
          code: "UNTRUSTED_DIGEST_INJECTION",
          reason: `평면 비신뢰 입력 최상위에서 ${k}를 지정할 수 없습니다(분리된 options 또는 래퍼 계층 필수).`,
        };
      }
      const hasOpt = Object.hasOwn(optObj, k) && optObj[k] !== undefined;
      const hasOuter = hasInner && Object.hasOwn(payload, k) && payload[k] !== undefined;
      if ((hasOpt && optObj[k] === null) || (hasOuter && payload[k] === null)) {
        return { ok: false, code: invalidCode, reason: `CLI 옵션(${k})에 null을 지정할 수 없습니다.` };
      }
      if (hasOpt && hasOuter && !valsEq(optObj[k], payload[k])) {
        return {
          ok: false,
          code: "TRUSTED_DIGESTS_CONFLICT",
          reason: `CLI 신뢰 다이제스트(${k})가 options와 바깥 입력 간 충돌합니다.`,
        };
      }
      if (hasOpt) cliOptions[k] = optObj[k];
      else if (hasOuter) cliOptions[k] = payload[k];
    }
  }

  // 4) 신뢰 호출자 옵션 키 검사(options ↔ outer 충돌 및 null 차단, Object.hasOwn 유지; R8 Minor 1: contextKey 충돌은 contextConflictCode 일관 반환)
  if (Array.isArray(spec.optionKeys)) {
    for (const k of spec.optionKeys) {
      const hasOpt = Object.hasOwn(optObj, k) && optObj[k] !== undefined;
      const hasOuter = Object.hasOwn(payload, k) && payload[k] !== undefined;
      if (hasOpt && hasOuter && !valsEq(norm(k, optObj[k]), norm(k, payload[k]))) {
        return {
          ok: false,
          code: contextKeySet.has(k) ? contextConflictCode : conflictCode,
          reason: `CLI 신뢰 옵션(${k})이 options와 바깥 입력 간 충돌합니다.`,
        };
      }
      if (!allowNullSet.has(k) && ((hasOpt && optObj[k] === null) || (hasOuter && payload[k] === null))) {
        return { ok: false, code: invalidCode, reason: `CLI 옵션(${k})에 null을 지정할 수 없습니다.` };
      }
      if (hasOpt) cliOptions[k] = optObj[k];
      else if (hasOuter) cliOptions[k] = payload[k];
    }
  }

  // 5) 전 계층 실행/신뢰 컨텍스트 충돌 검사 (평면 outer↔options 포함, wrapped outer↔options↔inner↔secondary 전수 대조)
  /** @type {Record<string, unknown>} */
  const mergedContext = {};
  if (Array.isArray(spec.contextKeys)) {
    for (const k of spec.contextKeys) {
      /** @type {Array<{ src: string, raw: unknown, normalized: unknown }>} */
      const entries = [];
      if (Object.hasOwn(optObj, k) && optObj[k] !== undefined) {
        entries.push({ src: "options", raw: optObj[k], normalized: norm(k, optObj[k]) });
      }
      if (Object.hasOwn(payload, k) && payload[k] !== undefined) {
        entries.push({ src: "outer", raw: payload[k], normalized: norm(k, payload[k]) });
      }
      if (innerObj && Object.hasOwn(innerObj, k) && innerObj[k] !== undefined) {
        entries.push({ src: innerKey, raw: innerObj[k], normalized: norm(k, innerObj[k]) });
      }
      if (secondaryObj && Object.hasOwn(secondaryObj, k) && secondaryObj[k] !== undefined) {
        entries.push({ src: secondaryKey, raw: secondaryObj[k], normalized: norm(k, secondaryObj[k]) });
      }
      if (entries.length === 0) continue;
      for (let i = 1; i < entries.length; i += 1) {
        if (!valsEq(entries[0].normalized, entries[i].normalized)) {
          return {
            ok: false,
            code: contextConflictCode,
            reason: `CLI 신뢰 컨텍스트(${k})가 계층 간 충돌합니다(${entries[0].src} vs ${entries[i].src}).`,
          };
        }
      }
      mergedContext[k] = entries[0].raw;
    }
  }

  // 6) R8 Major A3: 별칭 경로 쌍(예: repoPath ↔ worktreePath)이 동시 지정되고 실제 경로가 다르면 충돌 거부
  if (Array.isArray(spec.aliasPairs)) {
    for (const [keyA, keyB] of spec.aliasPairs) {
      const valA = Object.hasOwn(cliOptions, keyA)
        ? cliOptions[keyA]
        : Object.hasOwn(mergedContext, keyA)
          ? mergedContext[keyA]
          : undefined;
      const valB = Object.hasOwn(cliOptions, keyB)
        ? cliOptions[keyB]
        : Object.hasOwn(mergedContext, keyB)
          ? mergedContext[keyB]
          : undefined;
      if (valA !== undefined && valB !== undefined) {
        const normA = typeof valA === "string" ? path.resolve(valA.trim()) : valA;
        const normB = typeof valB === "string" ? path.resolve(valB.trim()) : valB;
        if (!valsEq(normA, normB)) {
          return {
            ok: false,
            code: aliasConflictCode,
            reason: `CLI 별칭 옵션(${keyA} vs ${keyB})이 서로 다른 경로를 지정해 충돌합니다.`,
          };
        }
      }
    }
  }

  return {
    ok: true,
    hasInner,
    hasSecondary,
    target,
    secondary: secondaryObj,
    cliOptions,
    mergedContext,
  };
}

const isDirectEntry = (() => {
  if (typeof process.argv[1] !== "string" || !process.argv[1]) return false;
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  }
})();

if (isDirectEntry) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      const code = err && typeof err === "object" && "code" in err ? String(err.code) : "CLI_ERROR";
      const message = redactText(err instanceof Error ? err.message : String(err));
      process.stderr.write(`${JSON.stringify({ ok: false, error: { code, message } })}\n`);
      process.exitCode = 2;
    });
}
