#!/usr/bin/env node
/**
 * 0-토큰 Fail-Closed 멀티프로젝트 통합 관제 모듈 (`src/fleet-digest.mjs`).
 *
 * Astra 6.3 × Carbon 4 교차 검토 및 R2 감사(Major 11 · Minor 4 · Nit 1) 반영:
 * 1. 원자적 하트비트 영수증(`writeHeartbeatReceipt`, `evaluateHeartbeats`):
 *    - `jobId` 엄격 화이트리스트 검증 및 경로 탈출 차단, `0700`/`0600` 권한, 임시 파일+`renameSync` 원자적 교체.
 *    - `timestamp` 엄격 ISO-8601 검증 및 모든 입력 필드 비밀값·토큰 패턴 사전 차단, 출력 허용 필드 화이트리스트 + 기본 마스킹.
 *    - 영수증 읽기·파싱·스키마 오류(`invalid`)는 업무 실패(`exit 1`)와 분리해 `unknownSources`·`exit 2`(Fail-Closed)로 전파.
 *    - SLA 초과는 반올림 전 원시 밀리초(`ageMs > slaHours * 3600_000`)로 엄격 판정.
 * 2. 거짓 초록(False Green) 방지 통합 요약(`digest`):
 *    - `orca automations list`·`runs`(페이지네이션 상한·커서 순환·빈 페이지+커서 Fail-Closed)·하트비트 영수증을
 *      최악 상태 우선(`failed > stale > missing > invalid > skipped > ok`)으로 조인해 거짓 초록을 강등.
 *    - `bot list`의 `unreachable` 및 손상 행(automations/runs/bots/items)을 조용히 버리지 않고 `unknownSources` 기록.
 *    - 비활성 자동화(`enabled === false`)라도 `--expected-jobs` 필수 영수증 누락·지연 경보는 소거 금지.
 *    - GitHub `gh pr/issue list` 빈 stdout 및 `--limit` 절단 가능성을 Fail-Closed(`unknownSources`)로 감지.
 *    - 2축 포트폴리오 보호 계층(`live-exposed`/`local-runtime`) 필수 검증 및 보안 영구 노출 강제.
 * 3. 저장소 명시 강제 실시간 브리핑(`brief`):
 *    - `--repo` 미지정 시 기본 저장소 폴백 없이 즉시 `exit 2`(`explicit_repo_required`) 반환.
 *    - `--repo`와 `--repo-path` 충돌(레지스트리·워크스페이스·Git origin·Atlas projectId) 시 즉시 `exit 2`(`repo_path_mismatch`) 차단.
 *    - `STATE.md`/`docs/STATE.md` 3커밋 초과 시 `stateWatermark: "STALE"`, `.project-atlas` 최종 직렬화 2KB(`<= 2048B`) 상한 강제.
 * 4. OS 외부 Dead-Man's Switch(`watchdog`):
 *    - 기본 Orca CLI 폴백을 `orca-ide`로 고정(Linux GNOME 스크린 리더 `/usr/bin/orca` 오실행 방지).
 *    - 종료 코드 계약: `0`(정상·완전 조회), `1`(경보 필요), `2`(조회 실패·파싱/스키마/런타임 오류 등 불완전 검사 Fail-Closed).
 */

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { DEFAULT_QUERY_MAX_BYTES, queryAtlas } from "./project-atlas-core.mjs";
import { REGISTERED_PROJECTS, resolveProjectContext } from "./project-registry.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** 모듈 스키마 버전 */
export const SCHEMA_VERSION = 1;

/** 기본 Orca CLI 실행 파일명 (Linux `/usr/bin/orca` 스크린 리더 오실행 방지) */
export const DEFAULT_ORCA_CLI_BIN = "orca-ide";

/** 기본 GitHub CLI 조회 상한 */
export const DEFAULT_GH_LIST_LIMIT = 100;

/** 허용되는 하트비트 jobId 패턴 (영숫자 시작, 영숫자/점/밑줄/하이픈 허용, 경로 탈출 금지) */
export const SAFE_JOB_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

/** 엄격한 ISO-8601 타임스탬프 정규식 */
export const STRICT_ISO_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-]\d{2}:\d{2})$/;

/** `owner/repo` 저장소 식별자 정규식 */
const OWNER_REPO_RE = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/i;

/** JavaScript Date 유효 최대 epoch ms 범위 */
const MAX_VALID_DATE_MS = 8_640_000_000_000_000;

/** `STATE.md` 드리프트 허용 최대 커밋 수(초과 시 `STALE`) */
export const STATE_DRIFT_MAX_COMMITS = 3;

/** 영수증 단일 파일 최대 허용 크기 (64 KiB) */
const MAX_RECEIPT_BYTES = 64 * 1024;

/** 포트폴리오 JSON 파일 최대 허용 크기 (256 KiB) */
const MAX_PORTFOLIO_BYTES = 256 * 1024;

/** 영수증 미래 시각 허용 오차 (1시간) */
const MAX_FUTURE_SKEW_MS = 60 * 60 * 1000;

/** 기본 `Needs you` 장기 대기 경보 임계 시간(시간) */
export const DEFAULT_NEEDS_YOU_STALE_HOURS = 24;

/** 기본 `Live-Exposed` 보안 PR 방치 경보 임계 시간(시간) */
export const DEFAULT_SECURITY_PR_STALE_HOURS = 24;

/** 기본 정기 자동화 미실행·지연 유예 시간(분, 12시간) */
export const DEFAULT_MISSED_RUN_GRACE_MINUTES = 720;

/** 미인식 rrule/cron 시 보수적 기본 주기(7일, ms) */
export const DEFAULT_SCHEDULE_CADENCE_MS = 7 * 24 * 3_600_000;

/** 커밋 휴면과 무관하게 보안 경보를 영구 노출해야 하는 운영 노출 계층 */
export const PROTECTED_EXPOSURE_TIERS = Object.freeze(new Set(["live-exposed", "local-runtime"]));

/** 허용되는 영수증 상태 열거값 */
export const VALID_HEARTBEAT_STATUSES = Object.freeze(new Set(["ok", "failed", "skipped"]));

/** 허용되는 포트폴리오 노출 계층 순서 */
export const EXPOSURE_TIER_ORDER = Object.freeze([
  "live-exposed",
  "local-runtime",
  "static-public",
  "non-runtime",
]);

/** 복수 영수증 조인 시 최악 상태 우선순위 (숫자가 클수록 우선) */
const HEARTBEAT_SEVERITY_RANK = Object.freeze({
  failed: 5,
  stale: 4,
  missing: 3,
  invalid: 2,
  skipped: 1,
  ok: 0,
});

/** 시크릿·토큰 탐지 및 마스킹 규칙 (원문은 로그·오류 메시지에 절대 반향하지 않음) */
const SECRET_RULES = Object.freeze([
  {
    name: "GITHUB_TOKEN",
    pattern: /(?:ghp_|gho_|ghu_|ghs_|ghr_|github_pat_)[A-Za-z0-9_]{3,}/g,
  },
  {
    name: "API_SECRET_KEY",
    pattern: /\bsk-[A-Za-z0-9_-]{3,}/g,
  },
  {
    name: "BEARER_TOKEN",
    pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{3,}/gi,
  },
  {
    name: "SLACK_TOKEN",
    pattern: /\b(?:xox[a-z]-|xapp-)[A-Za-z0-9-]{4,}/g,
  },
  {
    name: "GOOGLE_API_KEY",
    pattern: /\bAIza[0-9A-Za-z_-]{10,}/g,
  },
  {
    name: "AWS_ACCESS_KEY",
    pattern: /\bAKIA[0-9A-Z]{16}\b/g,
  },
  {
    name: "GITLAB_TOKEN",
    pattern: /\bglpat-[A-Za-z0-9_-]{8,}/g,
  },
  {
    name: "NPM_TOKEN",
    pattern: /\bnpm_[A-Za-z0-9]{10,}/g,
  },
  {
    name: "PRIVATE_KEY",
    pattern: /-----BEGIN\s+[A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END\s+[A-Z0-9 ]*PRIVATE KEY-----|$)/g,
  },
  {
    name: "JWT_TOKEN",
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
  },
  {
    name: "CREDENTIAL_URL",
    pattern: /([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^@\s]+@/gi,
    replaceWith: "$1[REDACTED_SECRET]@",
  },
]);

/** 사설 IPv4 마스킹 정규식 (문장 끝 마침표 `10.1.2.3.` 포함, 5옥텟 `10.1.2.3.4` 배제) */
const PRIVATE_IPV4_RE =
  /(?<![\d.])(?:192\.168\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|10\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|172\.(?:1[6-9]|2\d|3[01])\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d))(?!(?:\d|\.\d))/g;

/** macOS 공백 포함 `/Users/First Last/...` 홈 경로 마스킹 정규식 */
const POSIX_USERS_SPACED_HOME_PATH_RE =
  /\/Users\/[^\s/"'`<>|;:()[\]{},=\x00-\x1f]+(?: [^\s/"'`<>|;:()[\]{},=\x00-\x1f]+){1,2}(?=\/)/gu;

/** POSIX 로컬 홈 절대 경로(`/home/<user>`, `/Users/<user>`, 비ASCII 유니코드 사용자명 포함) 마스킹 정규식 */
const POSIX_HOME_PATH_RE = /\/(?:home|Users)\/[^\s/"'`<>|;:()[\]{},=\x00-\x1f]+/gu;

/** Windows 공백 포함 `C:\Users\First Last\...` 홈 경로 마스킹 정규식 */
const WIN_USERS_SPACED_HOME_PATH_RE =
  /[A-Za-z]:[\\/]+Users[\\/]+[^\s\\/"'`<>|;:()[\]{},=\x00-\x1f]+(?: [^\s\\/"'`<>|;:()[\]{},=\x00-\x1f]+){1,2}(?=[\\/])/gu;

/** Windows 로컬 홈 절대 경로(`C:\Users\<user>`, 비ASCII 포함) 마스킹 정규식 */
const WIN_HOME_PATH_RE = /[A-Za-z]:[\\/]+Users[\\/]+[^\s\\/"'`<>|;:()[\]{},=\x00-\x1f]+/gu;

/**
 * 기준 홈 디렉터리를 해석한다 (`GON_ORCA_BOTS_HOME` 격리 테스트 지원).
 * @param {string} [homeDir]
 * @returns {string}
 */
export function resolveHomeDir(homeDir) {
  return path.resolve(homeDir || process.env.GON_ORCA_BOTS_HOME || os.homedir());
}

/**
 * 기본 하트비트 영수증 저장 디렉터리 경로를 반환한다.
 * @param {string} [homeDir]
 * @returns {string}
 */
export function resolveDefaultHeartbeatsDir(homeDir) {
  return path.join(resolveHomeDir(homeDir), ".local/state/gon-orca-bots/heartbeats");
}

/**
 * 현재 기준 시각(epoch ms)을 반환한다.
 * @param {Date | number | string | (() => Date | number) | undefined} nowInput
 * @returns {number}
 */
function resolveNowMs(nowInput) {
  if (typeof nowInput === "function") {
    return resolveNowMs(nowInput());
  }
  if (nowInput instanceof Date) {
    const ms = nowInput.getTime();
    if (Number.isFinite(ms)) return ms;
  }
  if (typeof nowInput === "number" && Number.isFinite(nowInput) && Math.abs(nowInput) <= MAX_VALID_DATE_MS) {
    return nowInput;
  }
  if (typeof nowInput === "string" && nowInput.trim()) {
    const parsed = Date.parse(nowInput);
    if (Number.isFinite(parsed) && Math.abs(parsed) <= MAX_VALID_DATE_MS) return parsed;
  }
  return Date.now();
}

/**
 * 엄격한 ISO-8601 타임스탬프 형식 및 실존 달력 날짜 여부를 검증한다.
 * @param {unknown} raw
 * @returns {{ ok: true, ms: number, iso: string } | { ok: false, reason: string }}
 */
export function parseStrictIsoTimestamp(raw) {
  if (typeof raw !== "string") {
    return { ok: false, reason: "timestamp는 문자열이어야 합니다." };
  }
  const trimmed = raw.trim();
  const m = trimmed.match(STRICT_ISO_TIMESTAMP_RE);
  if (!m) {
    return {
      ok: false,
      reason: "timestamp는 엄격한 ISO-8601 형식(YYYY-MM-DDTHH:mm:ss(.sss)?(Z|±HH:MM))이어야 합니다.",
    };
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const tz = m[8];

  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    return { ok: false, reason: "timestamp 날짜 또는 시각 구성 요소가 유효 범위를 벗어났습니다." };
  }
  const cal = new Date(Date.UTC(year, month - 1, day));
  if (cal.getUTCFullYear() !== year || cal.getUTCMonth() !== month - 1 || cal.getUTCDate() !== day) {
    return { ok: false, reason: "timestamp가 실존하지 않는 달력 날짜입니다." };
  }
  if (tz !== "Z") {
    const tzHour = Number(tz.slice(1, 3));
    const tzMin = Number(tz.slice(4, 6));
    if (tzHour > 23 || tzMin > 59) {
      return { ok: false, reason: "timestamp 타임존 오프셋이 유효하지 않습니다." };
    }
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms) || Math.abs(ms) > MAX_VALID_DATE_MS) {
    return { ok: false, reason: "timestamp를 유효한 epoch 시각으로 변환할 수 없습니다." };
  }
  return { ok: true, ms, iso: new Date(ms).toISOString() };
}

/**
 * 문자열 내 비밀값·토큰 패턴 존재 여부를 탐지한다(원문 문자열은 반환하지 않음).
 * @param {unknown} text
 * @returns {string[]} 감지된 규칙 이름 목록
 */
export function detectSecretPatterns(text) {
  if (typeof text !== "string" || !text) return [];
  /** @type {string[]} */
  const matched = [];
  for (const rule of SECRET_RULES) {
    rule.pattern.lastIndex = 0;
    if (rule.pattern.test(text)) {
      matched.push(rule.name);
    }
    rule.pattern.lastIndex = 0;
  }
  return matched;
}

/**
 * 문자열 내 사설 IPv4, 로컬 홈 절대 경로, 흔한 토큰·비밀값 패턴을 비식별 마스킹한다.
 * - 사설 IPv4(문장 끝 마침표 포함) -> `[REDACTED_IP]`
 * - `/home/<user>`, `/Users/<user>` (비ASCII 및 공백 포함 사용자명 지원) -> `~`
 * - 토큰·비밀값(`ghp_`, `gho_`, `sk-`, `Bearer ` 등) -> `[REDACTED_SECRET]`
 *
 * @param {unknown} input
 * @returns {string}
 */
export function redactSensitiveText(input) {
  if (input === null || input === undefined) return "";
  let out = String(input);
  for (const rule of SECRET_RULES) {
    rule.pattern.lastIndex = 0;
    out = out.replace(rule.pattern, rule.replaceWith ?? "[REDACTED_SECRET]");
    rule.pattern.lastIndex = 0;
  }
  out = out.replace(PRIVATE_IPV4_RE, "[REDACTED_IP]");
  out = out.replace(POSIX_USERS_SPACED_HOME_PATH_RE, "~");
  out = out.replace(POSIX_HOME_PATH_RE, "~");
  out = out.replace(WIN_USERS_SPACED_HOME_PATH_RE, "~");
  out = out.replace(WIN_HOME_PATH_RE, "~");
  return out;
}

/**
 * 임의 객체·배열 내 모든 문자열 값을 재귀적으로 비식별 마스킹한다.
 * @template T
 * @param {T} value
 * @param {boolean} [enabled=true]
 * @returns {T}
 */
export function redactDeep(value, enabled = true) {
  if (!enabled) return value;
  if (typeof value === "string") {
    return /** @type {any} */ (redactSensitiveText(value));
  }
  if (Array.isArray(value)) {
    return /** @type {any} */ (value.map((item) => redactDeep(item, true)));
  }
  if (value && typeof value === "object") {
    /** @type {Record<string, unknown>} */
    const out = {};
    for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (value))) {
      out[k] = redactDeep(v, true);
    }
    return /** @type {any} */ (out);
  }
  return value;
}

/**
 * 하트비트 `jobId`를 엄격 검증하여 경로 탈출(`..`, `/`, `\`, 숨김 파일, 제어문자)을 차단한다.
 * @param {unknown} rawJobId
 * @returns {string}
 */
export function validateJobId(rawJobId) {
  if (typeof rawJobId !== "string") {
    const err = new Error("jobId는 비어 있지 않은 문자열이어야 합니다.");
    err.code = "INVALID_JOB_ID";
    throw err;
  }
  if (/[\x00-\x1f\x7f]/.test(rawJobId)) {
    const err = new Error("jobId에 제어 문자 또는 NUL 문자를 포함할 수 없습니다.");
    err.code = "INVALID_JOB_ID";
    throw err;
  }
  const jobId = rawJobId.trim();
  if (
    !jobId ||
    jobId === "." ||
    jobId === ".." ||
    jobId.includes("..") ||
    jobId.includes("/") ||
    jobId.includes("\\") ||
    !SAFE_JOB_ID_RE.test(jobId)
  ) {
    const safeSample = redactSensitiveText(jobId.slice(0, 48));
    const err = new Error(
      `유효하지 않거나 안전하지 않은 jobId입니다([a-zA-Z0-9._-]+, 경로 탈출 금지): '${safeSample}'`
    );
    err.code = "INVALID_JOB_ID";
    throw err;
  }
  return jobId;
}

/**
 * 기본 외부 프로세스 실행기 (`shell: false` 고정).
 * @param {string} cmd
 * @param {string[]} args
 * @param {{ cwd?: string, timeout?: number, maxBuffer?: number, env?: NodeJS.ProcessEnv }} [opts]
 * @returns {{ ok: boolean, status: number | null, stdout: string, stderr: string, error: string | null, timedOut: boolean }}
 */
export function defaultRunCommand(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    cwd: opts.cwd,
    env: opts.env,
    encoding: "utf8",
    shell: false,
    timeout: opts.timeout ?? 20000,
    maxBuffer: opts.maxBuffer ?? 8 * 1024 * 1024,
  });
  const timedOut = Boolean(res.error && /** @type {any} */ (res.error).code === "ETIMEDOUT");
  const errorMsg = res.error
    ? res.error instanceof Error
      ? res.error.message
      : String(res.error)
    : res.status !== 0
      ? (res.stderr || "").trim() || `종료 코드 ${res.status}`
      : null;
  return {
    ok: !res.error && res.status === 0,
    status: res.status ?? null,
    stdout: typeof res.stdout === "string" ? res.stdout : "",
    stderr: typeof res.stderr === "string" ? res.stderr : "",
    error: errorMsg,
    timedOut,
  };
}

/**
 * 하트비트 영수증을 원자적으로 기록한다(`0700` 디렉터리, `0600` 임시파일 + `renameSync`).
 * 쓰기 전 `jobId` 경로 탈출 검증, `timestamp` 엄격 ISO-8601 검증 및 모든 문자열 필드 비밀값·토큰 차단을 수행한다.
 *
 * @param {{
 *   jobId: string,
 *   status?: "ok" | "failed" | "skipped",
 *   exitCode?: number,
 *   timestamp?: string,
 *   slaHours?: number,
 *   failCount?: number,
 *   summary?: string,
 *   source?: string,
 *   automationId?: string | null,
 *   heartbeatsDir?: string,
 *   homeDir?: string,
 *   now?: Date | number | (() => Date | number),
 * }} options
 * @returns {{ ok: true, path: string, receipt: Record<string, unknown> }}
 */
export function writeHeartbeatReceipt(options) {
  if (!options || typeof options !== "object") {
    throw new Error("writeHeartbeatReceipt 옵션 객체가 필요합니다.");
  }

  // 원문 반향 없이 모든 문자열 입력의 비밀값·토큰 패턴을 최우선 차단
  const preScanFields = [
    ["jobId", options.jobId],
    ["status", options.status],
    ["timestamp", options.timestamp],
    ["summary", options.summary],
    ["source", options.source],
    ["automationId", options.automationId],
  ];
  for (const [fieldName, fieldVal] of preScanFields) {
    if (typeof fieldVal !== "string") continue;
    const detected = detectSecretPatterns(fieldVal);
    if (detected.length > 0) {
      const err = new Error(
        `보안 차단: 영수증 필드(${fieldName})에 비밀값·토큰 패턴(${detected.join(", ")})이 포함되어 쓰기를 거부했습니다.`
      );
      err.code = "SECRET_DETECTED";
      throw err;
    }
  }

  const jobId = validateJobId(options.jobId);
  const exitCode = options.exitCode === undefined ? 0 : Number(options.exitCode);
  if (!Number.isInteger(exitCode)) {
    throw new Error("exitCode는 정수여야 합니다.");
  }

  const failCount = options.failCount === undefined ? 0 : Number(options.failCount);
  if (!Number.isInteger(failCount) || failCount < 0) {
    throw new Error("failCount는 0 이상의 정수여야 합니다.");
  }

  const slaHours = options.slaHours === undefined ? 24 : Number(options.slaHours);
  if (!Number.isFinite(slaHours) || slaHours <= 0) {
    throw new Error("slaHours는 0보다 큰 유한 숫자여야 합니다.");
  }

  const derivedStatus = exitCode !== 0 || failCount > 0 ? "failed" : "ok";
  let status = derivedStatus;
  if (options.status !== undefined) {
    if (typeof options.status !== "string") {
      throw new Error("유효하지 않은 status입니다(문자열 ok|failed|skipped 필수).");
    }
    const normalizedStatus = options.status.trim().toLowerCase();
    if (!VALID_HEARTBEAT_STATUSES.has(normalizedStatus)) {
      throw new Error("유효하지 않은 status입니다(ok|failed|skipped만 허용).");
    }
    status = normalizedStatus;
  }

  const nowMs = resolveNowMs(options.now);
  let timestamp;
  if (options.timestamp !== undefined && options.timestamp !== null && String(options.timestamp).trim() !== "") {
    const parsedTs = parseStrictIsoTimestamp(options.timestamp);
    if (!parsedTs.ok) {
      const err = new Error(`유효하지 않은 timestamp 형식입니다: ${parsedTs.reason}`);
      err.code = "INVALID_TIMESTAMP";
      throw err;
    }
    timestamp = parsedTs.iso;
  } else {
    timestamp = new Date(nowMs).toISOString();
  }

  const summary = typeof options.summary === "string" ? options.summary.trim().slice(0, 500) : "";
  const source =
    typeof options.source === "string" && options.source.trim()
      ? options.source.trim().slice(0, 100)
      : "cli";
  const automationId =
    typeof options.automationId === "string" && options.automationId.trim()
      ? options.automationId.trim().slice(0, 128)
      : undefined;

  const heartbeatsDir = path.resolve(
    options.heartbeatsDir || resolveDefaultHeartbeatsDir(options.homeDir)
  );
  if (existsSync(heartbeatsDir)) {
    const dirStat = lstatSync(heartbeatsDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      const err = new Error("보안 차단: heartbeatsDir가 심볼릭 링크이거나 디렉터리가 아닙니다.");
      err.code = "UNSAFE_HEARTBEATS_DIR";
      throw err;
    }
  } else {
    mkdirSync(heartbeatsDir, { recursive: true, mode: 0o700 });
  }
  chmodSync(heartbeatsDir, 0o700);

  const realDir = realpathSync(heartbeatsDir);
  const targetPath = path.join(realDir, `${jobId}.json`);
  const dirPrefix = realDir.endsWith(path.sep) ? realDir : `${realDir}${path.sep}`;
  if (!targetPath.startsWith(dirPrefix)) {
    const err = new Error("보안 차단: 영수증 저장 경로가 허용 디렉터리를 벗어났습니다.");
    err.code = "PATH_TRAVERSAL_BLOCKED";
    throw err;
  }

  if (existsSync(targetPath)) {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      const err = new Error(`보안 차단: 대상 영수증 경로가 심볼릭 링크이거나 정규 파일이 아닙니다: ${jobId}.json`);
      err.code = "UNSAFE_TARGET_FILE";
      throw err;
    }
  }

  /** @type {Record<string, unknown>} */
  const receipt = {
    schemaVersion: SCHEMA_VERSION,
    jobId,
    status,
    exitCode,
    timestamp,
    slaHours,
    failCount,
    summary,
    source,
  };
  if (automationId) {
    receipt.automationId = automationId;
  }

  const payload = `${JSON.stringify(receipt, null, 2)}\n`;
  const tmpName = `.tmp-${jobId}-${process.pid}-${randomBytes(6).toString("hex")}.json`;
  const tmpPath = path.join(realDir, tmpName);
  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (typeof fsConstants.O_NOFOLLOW === "number" ? fsConstants.O_NOFOLLOW : 0);

  let fd = null;
  try {
    fd = openSync(tmpPath, openFlags, 0o600);
    writeSync(fd, payload, 0, "utf8");
    closeSync(fd);
    fd = null;
    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // 무시
      }
    }
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // 무시
    }
    throw err;
  }

  return { ok: true, path: targetPath, receipt };
}

/**
 * 영수증 객체에서 허용된 스키마 필드만 추출한다(미허용 임의 extra 필드 출력 누출 차단).
 * @param {Record<string, any>} receipt
 * @returns {Record<string, unknown>}
 */
function pickAllowedReceiptFields(receipt) {
  /** @type {Record<string, unknown>} */
  const clean = {
    schemaVersion: receipt.schemaVersion,
    jobId: receipt.jobId,
    status: receipt.status,
    exitCode: receipt.exitCode,
    timestamp: receipt.timestamp,
    slaHours: receipt.slaHours,
    failCount: receipt.failCount,
    summary: typeof receipt.summary === "string" ? receipt.summary : "",
    source: typeof receipt.source === "string" ? receipt.source : "",
  };
  if (typeof receipt.automationId === "string" && receipt.automationId.trim()) {
    clean.automationId = receipt.automationId.trim();
  }
  return clean;
}

/**
 * 단일 영수증 객체를 스키마·SLA(원시 ms)·실패 규칙에 따라 평가한다.
 * - 스키마/타입/버전/시각 오류 -> `evalStatus: "invalid"`, `isParseOrSchemaError: true` (watchdog exit 2)
 * - `exitCode !== 0 || failCount > 0 || status === "failed"` -> `evalStatus: "failed"` (exit 1)
 * - `ageMs > slaHours * 3600_000` (반올림 전 원시 ms 비교) -> `evalStatus: "stale"` (exit 1)
 * - `status === "skipped"` -> `evalStatus: "skipped"`
 * - 그 외 -> `evalStatus: "ok"`
 *
 * @param {Record<string, any>} receipt
 * @param {number} nowMs
 * @returns {{
 *   evalStatus: "ok" | "skipped" | "failed" | "stale" | "invalid",
 *   isParseOrSchemaError: boolean,
 *   ageHours: number | null,
 *   ageMs: number | null,
 *   reason: string | null,
 * }}
 */
function evaluateSingleReceiptObject(receipt, nowMs) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    return {
      evalStatus: "invalid",
      isParseOrSchemaError: true,
      ageHours: null,
      ageMs: null,
      reason: "영수증 루트가 JSON 객체가 아닙니다.",
    };
  }
  if (receipt.schemaVersion !== SCHEMA_VERSION) {
    return {
      evalStatus: "invalid",
      isParseOrSchemaError: true,
      ageHours: null,
      ageMs: null,
      reason: `지원하지 않는 영수증 schemaVersion(${String(receipt.schemaVersion)})입니다.`,
    };
  }
  // 엄격한 string 타입 검증 (["failed"] 등 배열·객체의 문자열 변환 우회 차단)
  if (typeof receipt.status !== "string" || !VALID_HEARTBEAT_STATUSES.has(receipt.status)) {
    return {
      evalStatus: "invalid",
      isParseOrSchemaError: true,
      ageHours: null,
      ageMs: null,
      reason: `유효하지 않은 영수증 status 타입 또는 값(type=${typeof receipt.status})입니다.`,
    };
  }
  if (typeof receipt.exitCode !== "number" || !Number.isInteger(receipt.exitCode)) {
    return {
      evalStatus: "invalid",
      isParseOrSchemaError: true,
      ageHours: null,
      ageMs: null,
      reason: "영수증 exitCode가 정수가 아닙니다.",
    };
  }
  if (typeof receipt.failCount !== "number" || !Number.isInteger(receipt.failCount) || receipt.failCount < 0) {
    return {
      evalStatus: "invalid",
      isParseOrSchemaError: true,
      ageHours: null,
      ageMs: null,
      reason: "영수증 failCount가 0 이상 정수가 아닙니다.",
    };
  }
  if (typeof receipt.slaHours !== "number" || !Number.isFinite(receipt.slaHours) || receipt.slaHours <= 0) {
    return {
      evalStatus: "invalid",
      isParseOrSchemaError: true,
      ageHours: null,
      ageMs: null,
      reason: "영수증 slaHours가 양수가 아닙니다.",
    };
  }

  const parsedTs = parseStrictIsoTimestamp(receipt.timestamp);
  if (!parsedTs.ok) {
    return {
      evalStatus: "invalid",
      isParseOrSchemaError: true,
      ageHours: null,
      ageMs: null,
      reason: `영수증 timestamp 스키마 오류: ${parsedTs.reason}`,
    };
  }
  if (parsedTs.ms - nowMs > MAX_FUTURE_SKEW_MS) {
    return {
      evalStatus: "invalid",
      isParseOrSchemaError: true,
      ageHours: null,
      ageMs: null,
      reason: "영수증 timestamp가 허용 미래 오차(1시간)를 초과했습니다.",
    };
  }

  const ageMs = Math.max(0, nowMs - parsedTs.ms);
  const slaMs = receipt.slaHours * 3_600_000;
  const ageHours = Number((ageMs / 3_600_000).toFixed(2));

  if (receipt.exitCode !== 0 || receipt.failCount > 0 || receipt.status === "failed") {
    const parts = [];
    if (receipt.status === "failed") parts.push("status=failed");
    if (receipt.exitCode !== 0) parts.push(`exitCode=${receipt.exitCode}`);
    if (receipt.failCount > 0) parts.push(`failCount=${receipt.failCount}`);
    return {
      evalStatus: "failed",
      isParseOrSchemaError: false,
      ageHours,
      ageMs,
      reason: `실행 실패 감지(${parts.join(", ")})`,
    };
  }

  // Minor 2: 반올림 전 원시 밀리초 비교로 24시간 1초 경과 영수증 누락 차단
  if (ageMs > slaMs) {
    return {
      evalStatus: "stale",
      isParseOrSchemaError: false,
      ageHours,
      ageMs,
      reason: `SLA 초과(경과 ${ageMs}ms > 기준 ${slaMs}ms, 약 ${ageHours}시간)`,
    };
  }

  if (receipt.status === "skipped") {
    return { evalStatus: "skipped", isParseOrSchemaError: false, ageHours, ageMs, reason: null };
  }

  return { evalStatus: "ok", isParseOrSchemaError: false, ageHours, ageMs, reason: null };
}

/**
 * 영수증 디렉터리 전체와 필수 SLA `expectedJobs`를 대조 평가한다.
 * - 읽기·파싱·스키마 오류는 `errors[]`와 `evalStatus: "invalid"`로 분리해 Fail-Closed(`exit 2`)로 전파한다.
 * - 출력 영수증은 허용 필드 화이트리스트만 노출하며 기본적으로 비식별 마스킹한다.
 *
 * @param {{
 *   heartbeatsDir?: string,
 *   expectedJobs?: string[],
 *   homeDir?: string,
 *   redact?: boolean,
 *   now?: Date | number | (() => Date | number),
 * }} [options]
 */
export function evaluateHeartbeats(options = {}) {
  const nowMs = resolveNowMs(options.now);
  const redact = options.redact !== false;
  const heartbeatsDir = path.resolve(
    options.heartbeatsDir || resolveDefaultHeartbeatsDir(options.homeDir)
  );
  const expectedJobs = Array.isArray(options.expectedJobs)
    ? [...new Set(options.expectedJobs.map((s) => String(s).trim()).filter(Boolean))]
    : [];

  /** @type {Map<string, any>} */
  const jobMap = new Map();
  /** @type {string[]} */
  const errors = [];
  let dirExists = false;

  if (existsSync(heartbeatsDir)) {
    let dirStat;
    try {
      dirStat = lstatSync(heartbeatsDir);
    } catch (err) {
      errors.push(`영수증 디렉터리 상태 조회 실패: ${err instanceof Error ? err.message : String(err)}`);
      dirStat = null;
    }

    if (dirStat) {
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        errors.push(`보안 차단: 영수증 디렉터리가 심볼릭 링크이거나 디렉터리가 아닙니다: ${heartbeatsDir}`);
      } else {
        dirExists = true;
        let entries = [];
        try {
          entries = readdirSync(heartbeatsDir)
            .filter((f) => f.endsWith(".json") && !f.startsWith("."))
            .sort();
        } catch (err) {
          errors.push(`영수증 디렉터리 읽기 실패: ${err instanceof Error ? err.message : String(err)}`);
        }

        for (const fileName of entries) {
          const stem = fileName.slice(0, -5);
          const fullPath = path.join(heartbeatsDir, fileName);

          let st;
          try {
            st = lstatSync(fullPath);
          } catch (err) {
            const reason = `영수증(${fileName}) 파일 상태 확인 실패: ${err instanceof Error ? err.message : String(err)}`;
            errors.push(reason);
            jobMap.set(stem, {
              jobId: stem,
              evalStatus: "invalid",
              ageHours: null,
              ageMs: null,
              slaHours: null,
              receipt: null,
              reason,
            });
            continue;
          }

          if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_RECEIPT_BYTES) {
            const reason = `영수증(${fileName}): 심볼릭 링크·비정규 파일 또는 크기 상한(64KiB) 초과`;
            errors.push(reason);
            jobMap.set(stem, {
              jobId: stem,
              evalStatus: "invalid",
              ageHours: null,
              ageMs: null,
              slaHours: null,
              receipt: null,
              reason,
            });
            continue;
          }

          let parsed;
          try {
            parsed = JSON.parse(readFileSync(fullPath, "utf8"));
          } catch (err) {
            const reason = `영수증(${fileName}) JSON 파싱 실패: ${err instanceof Error ? err.message : String(err)}`;
            errors.push(reason);
            jobMap.set(stem, {
              jobId: stem,
              evalStatus: "invalid",
              ageHours: null,
              ageMs: null,
              slaHours: null,
              receipt: null,
              reason,
            });
            continue;
          }

          let validJobId;
          try {
            validJobId = validateJobId(parsed?.jobId);
          } catch (err) {
            const reason = `영수증(${fileName}) jobId 스키마 오류: ${err instanceof Error ? err.message : String(err)}`;
            errors.push(reason);
            jobMap.set(stem, {
              jobId: stem,
              evalStatus: "invalid",
              ageHours: null,
              ageMs: null,
              slaHours: null,
              receipt: null,
              reason,
            });
            continue;
          }

          if (validJobId !== stem) {
            const reason = `영수증 파일명(${stem})과 내부 jobId(${validJobId}) 불일치`;
            errors.push(reason);
            jobMap.set(stem, {
              jobId: stem,
              evalStatus: "invalid",
              ageHours: null,
              ageMs: null,
              slaHours: typeof parsed.slaHours === "number" ? parsed.slaHours : null,
              receipt: null,
              reason,
            });
            continue;
          }

          const evalRes = evaluateSingleReceiptObject(parsed, nowMs);
          if (evalRes.isParseOrSchemaError) {
            errors.push(`영수증(${fileName}) 스키마 오류: ${evalRes.reason}`);
            jobMap.set(validJobId, {
              jobId: validJobId,
              evalStatus: "invalid",
              ageHours: null,
              ageMs: null,
              slaHours: null,
              receipt: null,
              reason: evalRes.reason,
            });
            continue;
          }

          jobMap.set(validJobId, {
            jobId: validJobId,
            evalStatus: evalRes.evalStatus,
            ageHours: evalRes.ageHours,
            ageMs: evalRes.ageMs,
            slaHours: parsed.slaHours,
            receipt: pickAllowedReceiptFields(parsed),
            reason: evalRes.reason,
          });
        }
      }
    }
  }

  for (const expRaw of expectedJobs) {
    let expId;
    try {
      expId = validateJobId(expRaw);
    } catch (err) {
      const reason = `expectedJobs 항목 스키마 오류: ${err instanceof Error ? err.message : String(err)}`;
      errors.push(reason);
      jobMap.set(expRaw, {
        jobId: expRaw,
        evalStatus: "invalid",
        ageHours: null,
        ageMs: null,
        slaHours: null,
        receipt: null,
        reason,
      });
      continue;
    }
    if (!jobMap.has(expId)) {
      jobMap.set(expId, {
        jobId: expId,
        evalStatus: "missing",
        ageHours: null,
        ageMs: null,
        slaHours: null,
        receipt: null,
        reason: "필수 SLA 영수증이 존재하지 않습니다.",
      });
    }
  }

  const jobs = [...jobMap.values()].sort((a, b) => (a.jobId < b.jobId ? -1 : a.jobId > b.jobId ? 1 : 0));
  const counts = {
    total: jobs.length,
    ok: 0,
    skipped: 0,
    failed: 0,
    stale: 0,
    missing: 0,
    invalid: 0,
  };
  for (const j of jobs) {
    if (j.evalStatus in counts) {
      counts[j.evalStatus] += 1;
    }
  }

  const result = {
    ok:
      errors.length === 0 &&
      counts.invalid === 0 &&
      counts.failed === 0 &&
      counts.stale === 0 &&
      counts.missing === 0,
    dirExists,
    heartbeatsDir,
    checkedAt: new Date(nowMs).toISOString(),
    counts,
    hasAlerts: counts.failed + counts.stale + counts.missing > 0,
    hasParseErrors: errors.length > 0 || counts.invalid > 0,
    errors,
    jobs,
  };

  return redactDeep(result, redact);
}

/**
 * 2축 포트폴리오 설정 파일(`profiles/live-exposed-portfolio.json`)을 로드·엄격 검증한다.
 * - `live-exposed`·`local-runtime` 보호 계층은 필수 존재·유효 배열·1건 이상이어야 하며 누락·손상 시 Fail-Closed 예외를 던진다.
 * - 보호 계층은 설정 변조 시에도 `suppressSecurityAlerts: false` 불변식을 강제한다.
 *
 * @param {{ portfolioPath?: string }} [options]
 */
export function loadPortfolioConfig(options = {}) {
  const candidates = options.portfolioPath
    ? [path.resolve(options.portfolioPath)]
    : [
        path.resolve(__dirname, "..", "profiles", "live-exposed-portfolio.json"),
        path.resolve(__dirname, "profiles", "live-exposed-portfolio.json"),
      ];

  let chosenPath = null;
  for (const c of candidates) {
    if (existsSync(c)) {
      chosenPath = c;
      break;
    }
  }
  if (!chosenPath) {
    const err = new Error(
      `포트폴리오 설정 파일(live-exposed-portfolio.json)을 찾을 수 없습니다(${candidates.join(", ")}).`
    );
    err.code = "PORTFOLIO_NOT_FOUND";
    throw err;
  }

  const st = lstatSync(chosenPath);
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_PORTFOLIO_BYTES) {
    const err = new Error(`보안 차단: 포트폴리오 파일이 심볼릭 링크이거나 크기 상한을 초과했습니다: ${chosenPath}`);
    err.code = "UNSAFE_PORTFOLIO_FILE";
    throw err;
  }

  const raw = JSON.parse(readFileSync(chosenPath, "utf8"));
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    const err = new Error("포트폴리오 JSON 루트가 객체가 아닙니다.");
    err.code = "PORTFOLIO_INVALID_SCHEMA";
    throw err;
  }
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    const err = new Error(`지원하지 않는 포트폴리오 schemaVersion입니다: ${String(raw.schemaVersion)}`);
    err.code = "PORTFOLIO_INVALID_SCHEMA";
    throw err;
  }
  if (!raw.exposure || typeof raw.exposure !== "object" || Array.isArray(raw.exposure)) {
    const err = new Error("포트폴리오 exposure 섹션이 누락되었습니다.");
    err.code = "PORTFOLIO_INVALID_SCHEMA";
    throw err;
  }
  if (!raw.codingPolicy || typeof raw.codingPolicy !== "object" || Array.isArray(raw.codingPolicy)) {
    const err = new Error("포트폴리오 codingPolicy 섹션이 누락되었습니다.");
    err.code = "PORTFOLIO_INVALID_SCHEMA";
    throw err;
  }

  /** @type {string[]} */
  const policyWarnings = [];
  /** @type {Record<string, { label: string, suppressSecurityAlerts: boolean, repos: string[] }>} */
  const normalizedExposure = {};

  for (const tier of EXPOSURE_TIER_ORDER) {
    const isProtected = PROTECTED_EXPOSURE_TIERS.has(tier);
    const spec = raw.exposure[tier];

    if (spec === undefined) {
      if (isProtected) {
        const err = new Error(`필수 보호 계층('${tier}')이 포트폴리오 exposure에 누락되었습니다.`);
        err.code = "PORTFOLIO_INVALID_SCHEMA";
        throw err;
      }
      normalizedExposure[tier] = {
        label: tier,
        suppressSecurityAlerts: true,
        repos: [],
      };
      continue;
    }

    if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
      const err = new Error(`포트폴리오 exposure.${tier} 정의가 유효한 객체가 아닙니다.`);
      err.code = "PORTFOLIO_INVALID_SCHEMA";
      throw err;
    }
    if (!Array.isArray(spec.repos)) {
      const err = new Error(`포트폴리오 exposure.${tier}.repos는 배열이어야 합니다.`);
      err.code = "PORTFOLIO_INVALID_SCHEMA";
      throw err;
    }

    /** @type {string[]} */
    const cleanedRepos = [];
    for (const rawEntry of spec.repos) {
      if (typeof rawEntry !== "string" || !OWNER_REPO_RE.test(rawEntry.trim())) {
        const err = new Error(`포트폴리오 exposure.${tier}.repos에 유효하지 않은 owner/repo 항목이 포함되어 있습니다.`);
        err.code = "PORTFOLIO_INVALID_SCHEMA";
        throw err;
      }
      cleanedRepos.push(rawEntry.trim().toLowerCase());
    }
    const repos = [...new Set(cleanedRepos)];
    if (isProtected && repos.length === 0) {
      const err = new Error(`필수 보호 계층('${tier}')의 repos 목록이 비어 있습니다(1건 이상 필수).`);
      err.code = "PORTFOLIO_INVALID_SCHEMA";
      throw err;
    }

    let suppressSecurityAlerts = Boolean(spec.suppressSecurityAlerts);
    if (isProtected && suppressSecurityAlerts) {
      policyWarnings.push(
        `정책 강제 보정: '${tier}' 계층은 보안 경보 숨김이 영구 금지되어 suppressSecurityAlerts=false로 고정했습니다.`
      );
      suppressSecurityAlerts = false;
    }
    normalizedExposure[tier] = {
      label: typeof spec.label === "string" ? spec.label : tier,
      suppressSecurityAlerts,
      repos,
    };
  }

  const rawFeatureCap = raw.codingPolicy.activeFeatureSoftCap;
  const rawHotfixCap = raw.codingPolicy.hotfixFastLaneSoftCap;
  const rawLruDays = raw.codingPolicy.lruAutoFoldDays;
  if (
    typeof rawFeatureCap !== "number" ||
    !Number.isFinite(rawFeatureCap) ||
    rawFeatureCap < 0 ||
    typeof rawHotfixCap !== "number" ||
    !Number.isFinite(rawHotfixCap) ||
    rawHotfixCap < 0 ||
    typeof rawLruDays !== "number" ||
    !Number.isFinite(rawLruDays) ||
    rawLruDays <= 0
  ) {
    const err = new Error(
      "포트폴리오 codingPolicy 필수 숫자 필드(activeFeatureSoftCap, hotfixFastLaneSoftCap, lruAutoFoldDays)가 누락되거나 유효하지 않습니다."
    );
    err.code = "PORTFOLIO_INVALID_SCHEMA";
    throw err;
  }

  if (raw.codingPolicy.activeRepos !== undefined && !Array.isArray(raw.codingPolicy.activeRepos)) {
    const err = new Error("포트폴리오 codingPolicy.activeRepos는 배열이어야 합니다.");
    err.code = "PORTFOLIO_INVALID_SCHEMA";
    throw err;
  }
  const activeRepos = Array.isArray(raw.codingPolicy.activeRepos)
    ? [...new Set(raw.codingPolicy.activeRepos.map((r) => String(r).trim().toLowerCase()).filter(Boolean))]
    : [];

  return {
    schemaVersion: SCHEMA_VERSION,
    filePath: chosenPath,
    profile: typeof raw.profile === "string" ? raw.profile : "live-exposed-portfolio",
    exposure: normalizedExposure,
    codingPolicy: {
      activeFeatureSoftCap: rawFeatureCap,
      hotfixFastLaneSoftCap: rawHotfixCap,
      totalSoftCap: rawFeatureCap + rawHotfixCap,
      lruAutoFoldDays: rawLruDays,
      activeRepos,
    },
    policyWarnings,
  };
}

/**
 * 2축 포트폴리오 정책(운영 노출도 보호 + 소프트 WIP `2+1` + 14일 LRU 접기)을 평가한다.
 *
 * @param {ReturnType<typeof loadPortfolioConfig>} portfolio
 * @param {{
 *   repoActivity?: Record<string, { lastCommitAt?: string, dormantDays?: number, openSecurityPrs?: number, openPrs?: number, openIssues?: number, composeFailed?: boolean }> | Array<Record<string, any>>,
 *   now?: Date | number | (() => Date | number),
 * }} [options]
 */
export function evaluatePortfolio(portfolio, options = {}) {
  const nowMs = resolveNowMs(options.now);
  const { activeFeatureSoftCap, hotfixFastLaneSoftCap, totalSoftCap, lruAutoFoldDays, activeRepos: configuredActive } =
    portfolio.codingPolicy;

  /** @type {Map<string, Record<string, any>>} */
  const activityByRepo = new Map();
  if (Array.isArray(options.repoActivity)) {
    for (const item of options.repoActivity) {
      if (item && typeof item.repo === "string" && item.repo.trim()) {
        activityByRepo.set(item.repo.trim().toLowerCase(), item);
      }
    }
  } else if (options.repoActivity && typeof options.repoActivity === "object") {
    for (const [k, v] of Object.entries(options.repoActivity)) {
      if (k.trim() && v && typeof v === "object") {
        activityByRepo.set(k.trim().toLowerCase(), v);
      }
    }
  }

  const configuredActiveSet = new Set(configuredActive);
  /** @type {Map<string, { exposure: string, suppressSecurityAlerts: boolean }>} */
  const repoTierMap = new Map();
  for (const tier of EXPOSURE_TIER_ORDER) {
    const spec = portfolio.exposure[tier];
    if (!spec) continue;
    for (const repo of spec.repos) {
      if (!repoTierMap.has(repo)) {
        repoTierMap.set(repo, {
          exposure: tier,
          suppressSecurityAlerts: PROTECTED_EXPOSURE_TIERS.has(tier) ? false : Boolean(spec.suppressSecurityAlerts),
        });
      }
    }
  }

  for (const repo of activityByRepo.keys()) {
    if (!repoTierMap.has(repo)) {
      repoTierMap.set(repo, { exposure: "unclassified", suppressSecurityAlerts: false });
    }
  }

  /** @type {Array<Record<string, any>>} */
  const repos = [];
  /** @type {string[]} */
  const activeRepos = [];
  /** @type {string[]} */
  const lruFoldedRepos = [];
  /** @type {string[]} */
  const protectedSecurityRepos = [];

  for (const [repo, meta] of [...repoTierMap.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    const act = activityByRepo.get(repo) || null;
    let dormantDays = null;
    if (act && typeof act.dormantDays === "number" && Number.isFinite(act.dormantDays)) {
      dormantDays = Math.max(0, Number(act.dormantDays.toFixed(1)));
    } else if (act && typeof act.lastCommitAt === "string" && act.lastCommitAt.trim()) {
      const ts = Date.parse(act.lastCommitAt);
      if (Number.isFinite(ts)) {
        dormantDays = Math.max(0, Number(((nowMs - ts) / 86400000).toFixed(1)));
      }
    }

    const isProtectedTier = PROTECTED_EXPOSURE_TIERS.has(meta.exposure);
    const isActive = dormantDays !== null ? dormantDays <= lruAutoFoldDays : configuredActiveSet.has(repo);
    const codingDormant = dormantDays !== null ? dormantDays > lruAutoFoldDays : !isActive;
    const lruFolded =
      !isProtectedTier && meta.suppressSecurityAlerts && dormantDays !== null && dormantDays > lruAutoFoldDays;
    const securityVisible = isProtectedTier ? true : !lruFolded;

    if (isActive) activeRepos.push(repo);
    if (lruFolded) lruFoldedRepos.push(repo);
    if (isProtectedTier) protectedSecurityRepos.push(repo);

    repos.push({
      repo,
      exposure: meta.exposure,
      dormantDays,
      isActive,
      codingDormant,
      securityVisible,
      lruFolded,
      openSecurityPrs: typeof act?.openSecurityPrs === "number" ? act.openSecurityPrs : null,
      openPrs: typeof act?.openPrs === "number" ? act.openPrs : null,
      openIssues: typeof act?.openIssues === "number" ? act.openIssues : null,
      composeFailed: Boolean(act?.composeFailed),
    });
  }

  const activeCount = activeRepos.length;
  const wipSoftCapExceeded = activeCount > totalSoftCap;
  const wipWarning = wipSoftCapExceeded
    ? `최근 ${lruAutoFoldDays}일 활성 저장소가 ${activeCount}개로 소프트 상한 ${totalSoftCap}(기능 ${activeFeatureSoftCap}+핫픽스 ${hotfixFastLaneSoftCap})을 초과했습니다.`
    : null;

  return {
    schemaVersion: SCHEMA_VERSION,
    codingPolicy: {
      activeFeatureSoftCap,
      hotfixFastLaneSoftCap,
      totalSoftCap,
      lruAutoFoldDays,
    },
    activeRepos,
    activeCount,
    wipSoftCapExceeded,
    wipWarning,
    lruFoldedRepos,
    protectedSecurityRepos,
    policyWarnings: [...portfolio.policyWarnings],
    repos,
  };
}

/**
 * Orca CLI JSON 응답(`{ ok, result }` 래퍼 또는 직접 객체)을 안전하게 언래핑한다.
 * @param {string} stdout
 * @param {string} label
 * @returns {{ ok: true, data: any } | { ok: false, error: string }}
 */
function parseOrcaJsonResponse(stdout, label) {
  if (typeof stdout !== "string" || !stdout.trim()) {
    return { ok: false, error: `${label} 출력이 비어 있습니다.` };
  }
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    return {
      ok: false,
      error: `${label} JSON 파싱 실패: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    if (parsed.ok === false) {
      return {
        ok: false,
        error: `${label} 응답 오류: ${typeof parsed.error === "string" ? parsed.error : "ok=false"}`,
      };
    }
    if ("result" in parsed && parsed.result !== undefined) {
      return { ok: true, data: parsed.result };
    }
  }
  return { ok: true, data: parsed };
}

/**
 * `gh pr/issue list --json` 출력을 빈 출력 거부·JSON 배열 검증·상한 절단 감지 규칙으로 파싱한다.
 * @param {{ ok: boolean, stdout: string, error: string | null }} res
 * @param {string} label
 * @param {number} limit
 * @returns {{ ok: true, items: any[], truncated: boolean } | { ok: false, items: null, truncated: false, error: string }}
 */
function parseGhJsonArrayOutput(res, label, limit) {
  if (!res.ok) {
    return { ok: false, items: null, truncated: false, error: res.error || `${label} 실패` };
  }
  const trimmed = typeof res.stdout === "string" ? res.stdout.trim() : "";
  if (!trimmed) {
    return {
      ok: false,
      items: null,
      truncated: false,
      error: `${label} 출력이 비어 있습니다(빈 stdout — 파싱 실패).`,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    return {
      ok: false,
      items: null,
      truncated: false,
      error: `${label} JSON 파싱 실패: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!Array.isArray(parsed)) {
    return {
      ok: false,
      items: null,
      truncated: false,
      error: `${label} 결과가 JSON 배열이 아닙니다.`,
    };
  }
  return {
    ok: true,
    items: parsed,
    truncated: parsed.length >= limit,
  };
}

/**
 * Orca 자동화를 정기(`scheduled`)·이벤트(`event`)·일회(`once`)로 분류한다.
 * @param {Record<string, any>} auto
 * @returns {"scheduled" | "event" | "once"}
 */
function classifyAutomationCategory(auto) {
  if (auto && auto.once !== undefined && auto.once !== null && auto.once !== false) {
    return "once";
  }
  if (Array.isArray(auto?.on) && auto.on.length > 0) {
    return "event";
  }
  if (
    (typeof auto?.rrule === "string" && auto.rrule.trim().length > 0) ||
    (typeof auto?.cron === "string" && auto.cron.trim().length > 0)
  ) {
    return "scheduled";
  }
  return "once";
}

/**
 * RRULE `BYDAY` 값이 평일 전용(월~금, 주말 제외)인지 판별한다.
 * @param {string} bydayRaw
 * @returns {boolean}
 */
function isWeekdayOnlyByDay(bydayRaw) {
  if (typeof bydayRaw !== "string" || !bydayRaw.trim()) return false;
  const upper = bydayRaw.toUpperCase().replace(/\s+/g, "");
  if (upper === "MO..FR" || upper === "MO-FR") return true;
  const tokens = upper
    .split(",")
    .map((t) => t.replace(/^[+-]?\d+/, ""))
    .filter(Boolean);
  if (tokens.length === 0) return false;
  const set = new Set(tokens);
  const weekdays = ["MO", "TU", "WE", "TH", "FR"];
  return weekdays.every((d) => set.has(d)) && !set.has("SA") && !set.has("SU");
}

/**
 * 정기 자동화의 `rrule`(또는 `cron`)으로부터 1주기 밀리초(`cadenceMs`)를 결정론적으로 산출한다.
 * - `HOURLY`: `1h * interval`
 * - `DAILY`: `24h * interval`
 * - 평일(`BYDAY=MO..FR` / `MO,TU,WE,TH,FR` 또는 cron `1-5`): 주말 공백 포함 `72h`
 * - `WEEKLY`: `7d * interval`
 * - `MONTHLY`: `32d * interval`
 * - 미인식 규칙: 보수적 기본값 `7d`
 *
 * @param {Record<string, any> | string | null | undefined} autoOrSpec
 * @returns {number}
 */
export function computeAutomationCadenceMs(autoOrSpec) {
  const HOUR_MS = 3_600_000;
  const DAY_MS = 24 * HOUR_MS;
  const rawSpec =
    typeof autoOrSpec === "string"
      ? autoOrSpec.trim()
      : typeof autoOrSpec?.rrule === "string" && autoOrSpec.rrule.trim()
        ? autoOrSpec.rrule.trim()
        : typeof autoOrSpec?.cron === "string" && autoOrSpec.cron.trim()
          ? autoOrSpec.cron.trim()
          : "";
  if (!rawSpec) return DEFAULT_SCHEDULE_CADENCE_MS;

  const spec = rawSpec.replace(/^RRULE:/i, "").trim();

  if (/\bFREQ=/i.test(spec)) {
    /** @type {Map<string, string>} */
    const parts = new Map();
    for (const seg of spec.split(";")) {
      const eq = seg.indexOf("=");
      if (eq === -1) continue;
      const k = seg.slice(0, eq).trim().toUpperCase();
      const v = seg.slice(eq + 1).trim();
      if (k && v) parts.set(k, v);
    }
    const freq = (parts.get("FREQ") || "").toUpperCase();
    const intervalStr = parts.get("INTERVAL");
    const interval =
      intervalStr && /^\d+$/.test(intervalStr) && Number(intervalStr) >= 1
        ? Number(intervalStr)
        : 1;
    const byday = parts.get("BYDAY") || "";

    if ((freq === "DAILY" || freq === "WEEKLY") && interval === 1 && isWeekdayOnlyByDay(byday)) {
      return 72 * HOUR_MS;
    }

    if (freq === "HOURLY") return HOUR_MS * interval;
    if (freq === "DAILY") return DAY_MS * interval;
    if (freq === "WEEKLY") return 7 * DAY_MS * interval;
    if (freq === "MONTHLY") return 32 * DAY_MS * interval;
    return DEFAULT_SCHEDULE_CADENCE_MS;
  }

  const cronFields = spec.split(/\s+/);
  if (cronFields.length === 5) {
    const [, hourF, domF, monF, dowF] = cronFields;
    if (/^(?:1-5|MON-FRI|1,2,3,4,5)$/i.test(dowF) && domF === "*" && monF === "*") {
      return 72 * HOUR_MS;
    }
    if ((hourF === "*" || /^\*\/(\d+)$/.test(hourF)) && domF === "*" && monF === "*" && dowF === "*") {
      const step = hourF === "*" ? 1 : Math.max(1, Number(hourF.slice(2)));
      return step * HOUR_MS;
    }
    if (domF === "*" && monF === "*" && dowF === "*") {
      return DAY_MS;
    }
    if (domF === "*" && monF === "*" && dowF !== "*") {
      return 7 * DAY_MS;
    }
    if (domF !== "*" && monF === "*") {
      return 32 * DAY_MS;
    }
  }

  return DEFAULT_SCHEDULE_CADENCE_MS;
}

/**
 * 자동화 미실행·지연 유예 시간(ms)을 반환한다(기본 720분 = 12시간).
 * @param {Record<string, any>} auto
 * @returns {number}
 */
function resolveMissedRunGraceMs(auto) {
  const raw = auto?.missedRunGraceMinutes;
  const mins =
    typeof raw === "number" && Number.isFinite(raw) && raw >= 0
      ? raw
      : DEFAULT_MISSED_RUN_GRACE_MINUTES;
  return mins * 60_000;
}

/**
 * 자동화 정의에서 대응 하트비트 `jobId` 후보 키 목록을 추출한다.
 * @param {Record<string, any>} auto
 * @returns {string[]}
 */
function extractAutomationHeartbeatKeys(auto) {
  /** @type {string[]} */
  const keys = [];
  if (typeof auto?.jobId === "string" && auto.jobId.trim()) {
    keys.push(auto.jobId.trim());
  }
  if (typeof auto?.id === "string" && auto.id.trim()) {
    keys.push(auto.id.trim());
  }
  for (const field of [auto?.prompt, auto?.precheck]) {
    if (typeof field !== "string" || !field) continue;
    const match = field.match(/--job(?:=|\s+)([a-zA-Z0-9][a-zA-Z0-9._-]{0,127})/);
    if (match) keys.push(match[1]);
  }
  return [...new Set(keys)];
}

/**
 * 타임스탬프(숫자 epoch ms 또는 ISO 문자열)를 유효 Date 범위 내 epoch ms로 변환한다.
 * @param {unknown} value
 * @returns {number | null}
 */
function toEpochMs(value) {
  if (typeof value === "number") {
    if (!Number.isFinite(value) || Math.abs(value) > MAX_VALID_DATE_MS) return null;
    return value;
  }
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed) && Math.abs(parsed) <= MAX_VALID_DATE_MS) return parsed;
  }
  return null;
}

/**
 * 타임스탬프를 범위 안전한 ISO 문자열로 정규화한다 (`RangeError` 원천 방지).
 * @param {unknown} value
 * @returns {string | null}
 */
function toIsoStringOrNull(value) {
  const ms = toEpochMs(value);
  if (ms === null) return null;
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

/**
 * 두 영수증 평가 결과를 최악 상태 우선(`failed > stale > missing > invalid > skipped > ok`, 동순위 시 최신 시각)으로 비교한다.
 * @param {Record<string, any>} a
 * @param {Record<string, any>} b
 * @returns {number}
 */
function compareHeartbeatsByWorstFirst(a, b) {
  const rankA = HEARTBEAT_SEVERITY_RANK[a?.evalStatus] ?? 0;
  const rankB = HEARTBEAT_SEVERITY_RANK[b?.evalStatus] ?? 0;
  if (rankA !== rankB) return rankB - rankA;
  const tsA = toEpochMs(a?.receipt?.timestamp) ?? -1;
  const tsB = toEpochMs(b?.receipt?.timestamp) ?? -1;
  if (tsA !== tsB) return tsB - tsA;
  const idA = String(a?.jobId ?? "");
  const idB = String(b?.jobId ?? "");
  return idA < idB ? -1 : idA > idB ? 1 : 0;
}

/**
 * GitHub PR 객체가 보안·Dependabot·취약점 대응 PR인지 판별한다.
 * @param {Record<string, any>} pr
 * @returns {boolean}
 */
function isSecurityPr(pr) {
  const authorLogin = String(pr?.author?.login ?? pr?.author ?? "").toLowerCase();
  if (authorLogin.includes("dependabot") || authorLogin.includes("renovate")) {
    return true;
  }
  const labels = Array.isArray(pr?.labels)
    ? pr.labels.map((l) => String(typeof l === "string" ? l : l?.name ?? "").toLowerCase())
    : [];
  if (labels.some((l) => /security|dependabot|dependencies|vulnerability|cve|보안/.test(l))) {
    return true;
  }
  const title = String(pr?.title ?? "");
  return /\b(?:security|cve-\d{4}-\d+|dependabot|vulnerability|ghsa-)\b|보안/i.test(title);
}

/**
 * 0-토큰 통합 관제 다이제스트를 수집한다 (`digest` 서브커맨드 코어).
 *
 * @param {{
 *   heartbeatsDir?: string,
 *   portfolioPath?: string,
 *   expectedJobs?: string[],
 *   offline?: boolean,
 *   redact?: boolean,
 *   orcaBin?: string,
 *   ghBin?: string,
 *   ghLimit?: number,
 *   maxRunPages?: number,
 *   maxItemPages?: number,
 *   topN?: number,
 *   needsYouStaleHours?: number,
 *   securityPrAlertHours?: number,
 *   githubRepos?: string[],
 *   repoActivity?: Record<string, any> | Array<Record<string, any>>,
 *   homeDir?: string,
 *   now?: Date | number | (() => Date | number),
 * }} [options]
 * @param {{
 *   runCommand?: typeof defaultRunCommand,
 *   env?: NodeJS.ProcessEnv,
 *   now?: Date | number | (() => Date | number),
 * }} [deps]
 */
export function collectFleetDigest(options = {}, deps = {}) {
  const runCommand = deps.runCommand || defaultRunCommand;
  const env = deps.env || process.env;
  const nowMs = resolveNowMs(options.now ?? deps.now);
  const nowDate = new Date(nowMs);
  const redact = options.redact !== false;
  const offline = Boolean(options.offline);
  const envOrcaBin = typeof env.ORCA_CLI_COMMAND === "string" ? env.ORCA_CLI_COMMAND.trim() : "";
  const orcaBin =
    (typeof options.orcaBin === "string" && options.orcaBin.trim()) || envOrcaBin || DEFAULT_ORCA_CLI_BIN;
  const ghBin = options.ghBin || "gh";
  const ghLimit =
    Number.isInteger(options.ghLimit) && options.ghLimit > 0 ? options.ghLimit : DEFAULT_GH_LIST_LIMIT;
  const maxRunPages = Number.isInteger(options.maxRunPages) && options.maxRunPages > 0 ? options.maxRunPages : 5;
  const maxItemPages = Number.isInteger(options.maxItemPages) && options.maxItemPages > 0 ? options.maxItemPages : 5;
  const topN = Number.isInteger(options.topN) && options.topN > 0 ? options.topN : 5;
  const needsYouStaleHours =
    typeof options.needsYouStaleHours === "number" && Number.isFinite(options.needsYouStaleHours)
      ? options.needsYouStaleHours
      : DEFAULT_NEEDS_YOU_STALE_HOURS;
  const securityPrAlertHours =
    typeof options.securityPrAlertHours === "number" && Number.isFinite(options.securityPrAlertHours)
      ? options.securityPrAlertHours
      : DEFAULT_SECURITY_PR_STALE_HOURS;

  const expectedJobsSet = new Set(
    Array.isArray(options.expectedJobs)
      ? options.expectedJobs.map((s) => String(s).trim()).filter(Boolean)
      : []
  );

  /** @type {Array<{ source: string, target?: string, reason: string }>} */
  const unknownSources = [];
  /** @type {Array<{ severity: "critical" | "high" | "warn", code: string, target: string, message: string }>} */
  const alerts = [];
  /** @type {Array<{ severity: "advisory", code: string, target: string, message: string }>} */
  const advisories = [];

  // 1. 포트폴리오 로드 (보호 계층 누락·형식 오류 시 Fail-Closed)
  let portfolioConfig = null;
  let portfolioValid = true;
  try {
    portfolioConfig = loadPortfolioConfig({ portfolioPath: options.portfolioPath });
  } catch (err) {
    portfolioValid = false;
    unknownSources.push({
      source: "portfolio",
      reason: err instanceof Error ? err.message : String(err),
    });
    portfolioConfig = {
      schemaVersion: SCHEMA_VERSION,
      filePath: null,
      profile: "fallback-empty",
      exposure: {
        "live-exposed": { label: "홈 서버 상시 운영 저장소", suppressSecurityAlerts: false, repos: [] },
        "local-runtime": { label: "로컬 PC 상시 DB·컨테이너 구동 저장소", suppressSecurityAlerts: false, repos: [] },
        "static-public": { label: "정적 공개 웹 저장소", suppressSecurityAlerts: false, repos: [] },
        "non-runtime": { label: "도구·라이브러리·인프라 저장소", suppressSecurityAlerts: true, repos: [] },
      },
      codingPolicy: {
        activeFeatureSoftCap: 2,
        hotfixFastLaneSoftCap: 1,
        totalSoftCap: 3,
        lruAutoFoldDays: 14,
        activeRepos: [],
      },
      policyWarnings: [],
    };
  }

  // 2. 하트비트 영수증 평가 (읽기/파싱/스키마 오류는 unknownSources로 분리)
  const heartbeats = evaluateHeartbeats({
    heartbeatsDir: options.heartbeatsDir,
    expectedJobs: options.expectedJobs,
    homeDir: options.homeDir,
    redact,
    now: nowMs,
  });
  for (const hbErr of heartbeats.errors) {
    unknownSources.push({ source: "heartbeats", reason: hbErr });
  }

  /** @type {Map<string, any>} */
  const hbByJobId = new Map();
  /** @type {Map<string, Array<any>>} */
  const hbByAutomationId = new Map();
  for (const job of heartbeats.jobs) {
    hbByJobId.set(job.jobId, job);
    const linkedAutoId = job.receipt?.automationId;
    if (typeof linkedAutoId === "string" && linkedAutoId.trim()) {
      const key = linkedAutoId.trim();
      const list = hbByAutomationId.get(key) || [];
      list.push(job);
      hbByAutomationId.set(key, list);
    }
  }

  // 3. Orca 자동화 목록 및 실행 이력(페이지네이션 Fail-Closed) 조회
  /** @type {Array<Record<string, any>>} */
  const automationsRaw = [];
  const autoListRes = runCommand(orcaBin, ["automations", "list", "--json"]);
  if (!autoListRes.ok) {
    unknownSources.push({
      source: "orca.automations.list",
      reason: autoListRes.error || "orca automations list 실패",
    });
  } else {
    const parsedList = parseOrcaJsonResponse(autoListRes.stdout, "orca automations list");
    if (!parsedList.ok) {
      unknownSources.push({ source: "orca.automations.list", reason: parsedList.error });
    } else {
      const rawArray = Array.isArray(parsedList.data)
        ? parsedList.data
        : Array.isArray(parsedList.data?.automations)
          ? parsedList.data.automations
          : null;
      if (!rawArray) {
        unknownSources.push({
          source: "orca.automations.list",
          reason: "automations 배열 필드를 찾을 수 없습니다.",
        });
      } else {
        let malformedAutomations = 0;
        for (const a of rawArray) {
          if (!a || typeof a !== "object" || Array.isArray(a) || typeof a.id !== "string" || !a.id.trim()) {
            malformedAutomations += 1;
            continue;
          }
          automationsRaw.push(a);
        }
        if (malformedAutomations > 0) {
          unknownSources.push({
            source: "orca.automations.list",
            reason: `필수 필드(id)가 누락되거나 손상된 자동화 행 ${malformedAutomations}건`,
          });
        }
      }
    }
  }

  /** @type {Array<Record<string, any>>} */
  const allRuns = [];
  const seenRunCursors = new Set();
  let runCursor = null;
  let runPagesFetched = 0;

  while (runPagesFetched < maxRunPages) {
    const args = ["automations", "runs", "--limit", "100", "--json"];
    if (runCursor) {
      args.splice(args.length - 1, 0, "--cursor", runCursor);
    }
    const runsRes = runCommand(orcaBin, args);
    runPagesFetched += 1;

    if (!runsRes.ok) {
      unknownSources.push({
        source: "orca.automations.runs",
        reason: runsRes.error || "orca automations runs 실패",
      });
      break;
    }

    const parsedRuns = parseOrcaJsonResponse(runsRes.stdout, "orca automations runs");
    if (!parsedRuns.ok) {
      unknownSources.push({ source: "orca.automations.runs", reason: parsedRuns.error });
      break;
    }

    const pageRuns = Array.isArray(parsedRuns.data)
      ? parsedRuns.data
      : Array.isArray(parsedRuns.data?.runs)
        ? parsedRuns.data.runs
        : null;
    if (!pageRuns) {
      unknownSources.push({
        source: "orca.automations.runs",
        reason: "runs 배열 필드를 찾을 수 없습니다.",
      });
      break;
    }

    allRuns.push(...pageRuns);

    const rawNextCursor = parsedRuns.data?.nextCursor;
    if (rawNextCursor !== undefined && rawNextCursor !== null && typeof rawNextCursor !== "string") {
      unknownSources.push({
        source: "orca.automations.runs",
        reason: "유효하지 않은 nextCursor 타입이 반환되었습니다.",
      });
      break;
    }
    const nextCursor = typeof rawNextCursor === "string" && rawNextCursor.trim() ? rawNextCursor.trim() : null;

    if (!nextCursor) {
      break;
    }
    if (pageRuns.length === 0) {
      unknownSources.push({
        source: "orca.automations.runs",
        reason: "빈 페이지와 함께 후속 nextCursor가 반환되어 완전 조회를 보장할 수 없습니다.",
      });
      break;
    }
    if (seenRunCursors.has(nextCursor)) {
      unknownSources.push({
        source: "orca.automations.runs",
        reason: "중복 nextCursor 순환이 감지되어 실행 이력 페이지네이션을 중단했습니다.",
      });
      break;
    }
    if (runPagesFetched >= maxRunPages) {
      unknownSources.push({
        source: "orca.automations.runs",
        reason: `최대 페이지 상한(${maxRunPages})에 도달했으나 미조회 nextCursor가 남아 있습니다.`,
      });
      break;
    }

    seenRunCursors.add(nextCursor);
    runCursor = nextCursor;
  }

  /** @type {Map<string, Record<string, any>>} */
  const latestRunByAutoId = new Map();
  let malformedRuns = 0;
  let invalidRunTimestamps = 0;
  for (const run of allRuns) {
    if (
      !run ||
      typeof run !== "object" ||
      Array.isArray(run) ||
      typeof run.automationId !== "string" ||
      !run.automationId.trim() ||
      typeof run.status !== "string" ||
      !run.status.trim()
    ) {
      malformedRuns += 1;
      continue;
    }
    const autoId = run.automationId.trim();
    const rawTsVal = run.startedAt ?? run.createdAt ?? run.scheduledFor;
    const curTs = toEpochMs(rawTsVal);
    if (rawTsVal !== undefined && rawTsVal !== null && curTs === null) {
      invalidRunTimestamps += 1;
    }
    const prev = latestRunByAutoId.get(autoId);
    const prevTs = prev ? toEpochMs(prev.startedAt ?? prev.createdAt ?? prev.scheduledFor) ?? -1 : -1;
    if (!prev || (curTs ?? 0) > prevTs) {
      latestRunByAutoId.set(autoId, run);
    }
  }
  if (malformedRuns > 0) {
    unknownSources.push({
      source: "orca.automations.runs",
      reason: `필수 필드(automationId)가 누락되거나 손상된 실행 행 ${malformedRuns}건`,
    });
  }
  if (invalidRunTimestamps > 0) {
    unknownSources.push({
      source: "orca.automations.runs",
      reason: `유효 Date 범위를 벗어난 실행 시각 행 ${invalidRunTimestamps}건`,
    });
  }

  /** 실제 경보를 발생시킨 영수증 ID 집합 (중복 경보 방지용 — 미경보 영수증은 소거하지 않음) */
  /** @type {Set<string>} */
  const alertedHeartbeatIds = new Set();
  const categorized = {
    scheduled: [],
    event: [],
    once: [],
  };

  for (const auto of automationsRaw) {
    const autoId = auto.id.trim();
    const autoName = typeof auto.name === "string" && auto.name.trim() ? auto.name.trim() : autoId;
    const isEnabled = auto.enabled !== false;
    const category = classifyAutomationCategory(auto);
    const latestRun = latestRunByAutoId.get(autoId) || null;

    // 동일 automationId 및 jobId 후보에 대응하는 모든 영수증을 최악 상태 우선으로 병합
    /** @type {Map<string, any>} */
    const matchedMap = new Map();
    for (const hb of hbByAutomationId.get(autoId) || []) {
      matchedMap.set(hb.jobId, hb);
    }
    for (const candidateKey of extractAutomationHeartbeatKeys(auto)) {
      if (hbByJobId.has(candidateKey)) {
        const hb = hbByJobId.get(candidateKey);
        matchedMap.set(hb.jobId, hb);
      }
    }
    const matchedList = [...matchedMap.values()].sort(compareHeartbeatsByWorstFirst);
    const matchedHb = matchedList[0] || null;

    const rawRunStatus = latestRun ? String(latestRun.status ?? "unknown").toLowerCase() : "never_run";
    const precheck = latestRun?.precheckResult ?? null;
    const precheckTimedOut = Boolean(precheck?.timedOut);
    const precheckHasError =
      Boolean(precheck?.error) ||
      (typeof precheck?.exitCode === "number" && precheck.exitCode !== 0 && precheck.exitCode !== 1);

    let effectiveStatus = rawRunStatus.toUpperCase();
    let falseGreenDetected = false;
    let statusReason = null;
    const cadenceMs = category === "scheduled" ? computeAutomationCadenceMs(auto) : null;
    const graceMs = category === "scheduled" ? resolveMissedRunGraceMs(auto) : null;
    const latestRunMs = toEpochMs(latestRun?.startedAt ?? latestRun?.createdAt ?? latestRun?.scheduledFor);

    // 거짓 초록(False Green) 방지: 최악 상태 영수증이 failed 또는 exitCode !== 0이면 FAILED 강등
    const hbFailed =
      matchedHb &&
      matchedHb.evalStatus === "failed";
    const hbInvalid = matchedHb && matchedHb.evalStatus === "invalid";
    const hbRequiredSlaViolation =
      matchedHb &&
      (matchedHb.evalStatus === "stale" || matchedHb.evalStatus === "missing") &&
      (isEnabled || expectedJobsSet.has(matchedHb.jobId));

    if (hbFailed) {
      effectiveStatus = "FAILED";
      alertedHeartbeatIds.add(matchedHb.jobId);
      if (rawRunStatus === "completed") {
        falseGreenDetected = true;
        statusReason = `거짓 초록(False Green) 차단: Orca run은 completed이나 영수증(${matchedHb.jobId})이 실패(${matchedHb.reason || "failed"})`;
        alerts.push({
          severity: "critical",
          code: "FALSE_GREEN_HEARTBEAT_FAILED",
          target: autoName,
          message: statusReason,
        });
      } else {
        statusReason = `영수증(${matchedHb.jobId}) 실패: ${matchedHb.reason || "failed"}`;
        alerts.push({
          severity: "critical",
          code: "HEARTBEAT_FAILED",
          target: autoName,
          message: statusReason,
        });
      }
    } else if (hbInvalid) {
      // 파싱/스키마 오류는 heartbeats.errors -> unknownSources(exit 2)로 전파되므로 업무 FAILED로 오분류하지 않음
      effectiveStatus = "INVALID_RECEIPT";
      statusReason = `영수증(${matchedHb.jobId}) 파싱·스키마 오류: ${matchedHb.reason || "invalid"}`;
    } else if (hbRequiredSlaViolation) {
      alertedHeartbeatIds.add(matchedHb.jobId);
      if (matchedHb.evalStatus === "stale") {
        effectiveStatus = "STALE";
        statusReason = `영수증(${matchedHb.jobId}) SLA 지연: ${matchedHb.reason}`;
        alerts.push({
          severity: "high",
          code: "HEARTBEAT_STALE",
          target: autoName,
          message: statusReason,
        });
      } else {
        effectiveStatus = "MISSING";
        statusReason = `영수증(${matchedHb.jobId}) 미존재`;
        alerts.push({
          severity: "critical",
          code: "HEARTBEAT_MISSING",
          target: autoName,
          message: statusReason,
        });
      }
    } else if (!isEnabled) {
      effectiveStatus = "DISABLED";
    } else if (rawRunStatus === "dispatch_failed" || rawRunStatus === "failed" || rawRunStatus === "error") {
      effectiveStatus = "FAILED";
      statusReason = `자동화 실행 실패(${rawRunStatus})${latestRun?.error ? `: ${String(latestRun.error).slice(0, 160)}` : ""}`;
      alerts.push({
        severity: "critical",
        code: rawRunStatus === "dispatch_failed" ? "AUTOMATION_DISPATCH_FAILED" : "AUTOMATION_RUN_FAILED",
        target: autoName,
        message: statusReason,
      });
    } else if (precheckTimedOut || precheckHasError) {
      effectiveStatus = "PRECHECK_ERROR";
      statusReason = precheckTimedOut
        ? "precheck 시간 초과(timedOut)"
        : `precheck 오류(exitCode=${String(precheck?.exitCode ?? "unknown")}${precheck?.error ? `, ${String(precheck.error).slice(0, 120)}` : ""})`;
      alerts.push({
        severity: "high",
        code: precheckTimedOut ? "PRECHECK_TIMEOUT" : "PRECHECK_ERROR",
        target: autoName,
        message: statusReason,
      });
    } else if (rawRunStatus === "never_run" && category === "scheduled") {
      const nextRunMs = toEpochMs(auto.nextRunAt);
      const dtstartMs = toEpochMs(auto.dtstart);
      const createdAtMs = toEpochMs(auto.createdAt);
      const baseMs = dtstartMs ?? createdAtMs;

      const hasInvalidExplicitTs =
        (auto.nextRunAt !== undefined && auto.nextRunAt !== null && nextRunMs === null) ||
        (auto.dtstart !== undefined && auto.dtstart !== null && dtstartMs === null) ||
        (auto.createdAt !== undefined && auto.createdAt !== null && createdAtMs === null);

      if (nextRunMs === null && baseMs === null) {
        effectiveStatus = "NEVER_RUN_UNKNOWN";
        statusReason =
          "활성 정기 자동화가 never_run 상태이나 nextRunAt·dtstart·createdAt 타임스탬프가 모두 누락되거나 파싱 불가합니다(Fail-Closed).";
        unknownSources.push({
          source: "orca.automations.schedule",
          target: autoName,
          reason: statusReason,
        });
      } else {
        if (hasInvalidExplicitTs) {
          unknownSources.push({
            source: "orca.automations.schedule",
            target: autoName,
            reason: "활성 정기 자동화의 일부 스케줄 타임스탬프 필드가 파싱 불가합니다(Fail-Closed).",
          });
        }
        const condSchedulerStopped = nextRunMs !== null && nowMs > nextRunMs + /** @type {number} */ (graceMs);
        const condRolloverOverdue =
          baseMs !== null && nowMs - baseMs > /** @type {number} */ (cadenceMs) + /** @type {number} */ (graceMs);

        if (condSchedulerStopped || condRolloverOverdue) {
          effectiveStatus = "NEVER_RUN_OVERDUE";
          const reasons = [];
          if (condSchedulerStopped) reasons.push("nextRunAt + 유예 시각 초과(스케줄러 정지 의심)");
          if (condRolloverOverdue) {
            const budgetHours = Number((((/** @type {number} */ (cadenceMs)) + (/** @type {number} */ (graceMs))) / 3_600_000).toFixed(1));
            reasons.push(`dtstart/createdAt 기준 1주기+유예(${budgetHours}h) 경과 후 실행 이력 0건(롤오버 방어)`);
          }
          statusReason = `활성 정기 자동화 미실행(never_run) 초과: ${reasons.join(" / ")}`;
          alerts.push({
            severity: "high",
            code: "AUTOMATION_NEVER_RUN",
            target: autoName,
            message: statusReason,
          });
        } else {
          effectiveStatus = "PENDING_FIRST_RUN";
          statusReason = "활성 정기 자동화가 첫 예정 실행 시각(또는 유예 기간) 미도래 상태입니다.";
          advisories.push({
            severity: "advisory",
            code: "AUTOMATION_PENDING_FIRST_RUN",
            target: autoName,
            message: statusReason,
          });
        }
      }
    } else if (rawRunStatus === "completed" || rawRunStatus === "skipped_precheck") {
      if (
        category === "scheduled" &&
        latestRunMs !== null &&
        nowMs - latestRunMs >= /** @type {number} */ (cadenceMs) + /** @type {number} */ (graceMs)
      ) {
        effectiveStatus = "SCHEDULE_STALE";
        const elapsedHours = Number(((nowMs - latestRunMs) / 3_600_000).toFixed(1));
        const budgetHours = Number((((/** @type {number} */ (cadenceMs)) + (/** @type {number} */ (graceMs))) / 3_600_000).toFixed(1));
        statusReason = `활성 정기 자동화 마지막 실행이 ${elapsedHours}시간 전으로 주기+유예(${budgetHours}시간)를 초과했습니다.`;
        alerts.push({
          severity: "high",
          code: "AUTOMATION_SCHEDULE_STALE",
          target: autoName,
          message: statusReason,
        });
      } else {
        effectiveStatus = rawRunStatus === "completed" ? "OK" : "SKIPPED_PRECHECK";
      }
    }

    if (isEnabled && category === "scheduled" && !matchedHb) {
      advisories.push({
        severity: "advisory",
        code: "HEARTBEAT_UNLINKED",
        target: autoName,
        message: `활성 정기 자동화(${autoName})에 연결된 하트비트 영수증이 없습니다.`,
      });
    }

    const record = {
      id: autoId,
      name: autoName,
      category,
      enabled: isEnabled,
      rrule: typeof auto.rrule === "string" ? auto.rrule : null,
      nextRunAt: toIsoStringOrNull(auto.nextRunAt),
      cadenceHours: cadenceMs !== null ? Number((cadenceMs / 3_600_000).toFixed(2)) : null,
      latestRunId: latestRun?.id ?? null,
      latestRunAt: toIsoStringOrNull(latestRun?.startedAt ?? latestRun?.createdAt ?? latestRun?.scheduledFor),
      runStatus: rawRunStatus,
      effectiveStatus,
      falseGreenDetected,
      heartbeatJobId: matchedHb?.jobId ?? null,
      heartbeatStatus: matchedHb?.evalStatus ?? null,
      matchedHeartbeatJobIds: matchedList.map((h) => h.jobId),
      precheckTimedOut,
      precheckHasError,
      reason: statusReason,
    };
    categorized[category].push(record);
  }

  // 아직 경보가 발생하지 않은 모든 실패·지연·누락 하트비트(단독 OS 크론, expectedJobs, 복수 매칭 잔여분 등) 경보 반영
  for (const hb of heartbeats.jobs) {
    if (alertedHeartbeatIds.has(hb.jobId)) continue;
    if (hb.evalStatus === "failed") {
      alertedHeartbeatIds.add(hb.jobId);
      alerts.push({
        severity: "critical",
        code: "HEARTBEAT_FAILED",
        target: hb.jobId,
        message: `영수증(${hb.jobId}) 실패: ${hb.reason || "failed"}`,
      });
    } else if (hb.evalStatus === "stale") {
      alertedHeartbeatIds.add(hb.jobId);
      alerts.push({
        severity: "high",
        code: "HEARTBEAT_STALE",
        target: hb.jobId,
        message: `영수증(${hb.jobId}) SLA 지연: ${hb.reason || "stale"}`,
      });
    } else if (hb.evalStatus === "missing") {
      alertedHeartbeatIds.add(hb.jobId);
      alerts.push({
        severity: "critical",
        code: "HEARTBEAT_MISSING",
        target: hb.jobId,
        message: `필수 영수증(${hb.jobId}) 미존재`,
      });
    }
  }

  // 4. 전 봇 판단 대기(Needs you) 집계, unreachable·손상 행 Fail-Closed, uid 중복 제거
  /** @type {Array<{ id: string, name: string, paused: boolean }>} */
  const bots = [];
  const botListRes = runCommand(orcaBin, ["bot", "list", "--json"]);
  if (!botListRes.ok) {
    unknownSources.push({
      source: "orca.bot.list",
      reason: botListRes.error || "orca bot list 실패",
    });
  } else {
    const parsedBots = parseOrcaJsonResponse(botListRes.stdout, "orca bot list");
    if (!parsedBots.ok) {
      unknownSources.push({ source: "orca.bot.list", reason: parsedBots.error });
    } else {
      // unreachable 필드 Fail-Closed 검사
      const unreachable = parsedBots.data?.unreachable;
      if (unreachable !== undefined && unreachable !== null) {
        if (!Array.isArray(unreachable)) {
          unknownSources.push({
            source: "orca.bot.list",
            reason: "unreachable 필드가 배열이 아닙니다.",
          });
        } else if (unreachable.length > 0) {
          unknownSources.push({
            source: "orca.bot.list",
            reason: `도달 불가(unreachable) 봇/호스트 ${unreachable.length}건 감지`,
          });
        }
      }

      const botArray = Array.isArray(parsedBots.data)
        ? parsedBots.data
        : Array.isArray(parsedBots.data?.bots)
          ? parsedBots.data.bots
          : null;
      if (!botArray) {
        unknownSources.push({
          source: "orca.bot.list",
          reason: "bots 배열 필드를 찾을 수 없습니다.",
        });
      } else {
        let malformedBots = 0;
        for (const b of botArray) {
          if (!b || typeof b !== "object" || Array.isArray(b) || typeof b.name !== "string" || !b.name.trim()) {
            malformedBots += 1;
            continue;
          }
          bots.push({
            id: String(b.id ?? ""),
            name: b.name.trim(),
            paused: Boolean(b.paused),
          });
        }
        if (malformedBots > 0) {
          unknownSources.push({
            source: "orca.bot.list",
            reason: `필수 필드(name)가 누락되거나 손상된 봇 행 ${malformedBots}건`,
          });
        }
      }
    }
  }

  /** @type {Map<string, Record<string, any>>} */
  const needsYouByUid = new Map();
  let queriedBotsCount = 0;

  for (const bot of bots) {
    let itemCursor = null;
    let itemPages = 0;
    const seenItemCursors = new Set();
    let botFailed = false;
    let malformedItemsForBot = 0;

    while (itemPages < maxItemPages) {
      const args = ["bot", "item", "list", "--bot", bot.name, "--status", "needs_you", "--limit", "100", "--json"];
      if (itemCursor) {
        args.splice(args.length - 1, 0, "--cursor", itemCursor);
      }
      const itemRes = runCommand(orcaBin, args);
      itemPages += 1;

      if (!itemRes.ok) {
        unknownSources.push({
          source: "orca.bot.item.list",
          target: bot.name,
          reason: itemRes.error || "봇 아이템 조회 실패",
        });
        botFailed = true;
        break;
      }

      const parsedItems = parseOrcaJsonResponse(itemRes.stdout, `orca bot item list (${bot.name})`);
      if (!parsedItems.ok) {
        unknownSources.push({
          source: "orca.bot.item.list",
          target: bot.name,
          reason: parsedItems.error,
        });
        botFailed = true;
        break;
      }

      const items = Array.isArray(parsedItems.data)
        ? parsedItems.data
        : Array.isArray(parsedItems.data?.items)
          ? parsedItems.data.items
          : null;
      if (!items) {
        unknownSources.push({
          source: "orca.bot.item.list",
          target: bot.name,
          reason: "items 배열 필드를 찾을 수 없습니다.",
        });
        botFailed = true;
        break;
      }

      for (const item of items) {
        const hasValidId =
          item &&
          typeof item === "object" &&
          !Array.isArray(item) &&
          ((typeof item.uid === "string" && item.uid.trim().length > 0) ||
            (typeof item.number === "number" && Number.isFinite(item.number)) ||
            (typeof item.id === "string" && item.id.trim().length > 0));
        if (!hasValidId) {
          malformedItemsForBot += 1;
          continue;
        }
        const uid =
          typeof item.uid === "string" && item.uid.trim()
            ? item.uid.trim()
            : `${bot.name}#${String(item.number ?? item.id)}`;
        if (needsYouByUid.has(uid)) continue;

        const createdMs = toEpochMs(item.createdAt ?? item.updatedAt);
        const ageHours =
          createdMs !== null ? Math.max(0, Number(((nowMs - createdMs) / 3600000).toFixed(2))) : null;

        // 본문(description/question/doneMeans/closeNote)은 절대 저장하지 않음
        needsYouByUid.set(uid, {
          uid,
          number: item.number ?? null,
          botName: bot.name,
          title: typeof item.title === "string" ? item.title.trim().slice(0, 200) : "(제목 없음)",
          createdAt: toIsoStringOrNull(item.createdAt),
          updatedAt: toIsoStringOrNull(item.updatedAt),
          ageHours,
        });
      }

      const rawNextCursor = parsedItems.data?.nextCursor;
      if (rawNextCursor !== undefined && rawNextCursor !== null && typeof rawNextCursor !== "string") {
        unknownSources.push({
          source: "orca.bot.item.list",
          target: bot.name,
          reason: "유효하지 않은 nextCursor 타입이 반환되었습니다.",
        });
        botFailed = true;
        break;
      }
      const nextCursor = typeof rawNextCursor === "string" && rawNextCursor.trim() ? rawNextCursor.trim() : null;

      if (!nextCursor) {
        break;
      }
      if (items.length === 0) {
        unknownSources.push({
          source: "orca.bot.item.list",
          target: bot.name,
          reason: "빈 페이지와 함께 후속 nextCursor가 반환되었습니다.",
        });
        botFailed = true;
        break;
      }
      if (seenItemCursors.has(nextCursor)) {
        unknownSources.push({
          source: "orca.bot.item.list",
          target: bot.name,
          reason: "중복 nextCursor 순환이 감지되어 아이템 페이지네이션을 중단했습니다.",
        });
        botFailed = true;
        break;
      }
      if (itemPages >= maxItemPages) {
        unknownSources.push({
          source: "orca.bot.item.list",
          target: bot.name,
          reason: `최대 페이지 상한(${maxItemPages})에 도달했으나 미조회 nextCursor가 남아 있습니다.`,
        });
        botFailed = true;
        break;
      }

      seenItemCursors.add(nextCursor);
      itemCursor = nextCursor;
    }

    if (malformedItemsForBot > 0) {
      unknownSources.push({
        source: "orca.bot.item.list",
        target: bot.name,
        reason: `필수 식별 필드가 누락되거나 손상된 아이템 행 ${malformedItemsForBot}건`,
      });
      botFailed = true;
    }

    if (!botFailed) {
      queriedBotsCount += 1;
    }
  }

  const needsYouItems = [...needsYouByUid.values()].sort((a, b) => (b.ageHours ?? -1) - (a.ageHours ?? -1));
  for (const item of needsYouItems) {
    if (typeof item.ageHours === "number" && item.ageHours >= needsYouStaleHours) {
      alerts.push({
        severity: "warn",
        code: "NEEDS_YOU_STALE",
        target: `${item.botName}#${item.number ?? item.uid.slice(0, 8)}`,
        message: `장기 판단 대기(${item.ageHours}시간): [${item.botName}] ${item.title}`,
      });
    }
  }

  // 5. GitHub 열린 이슈/PR 및 Live-Exposed 보안 PR 요약 (--offline 시 unknown, 빈 출력·한도 절단 Fail-Closed)
  /** @type {Record<string, any>} */
  let githubSummary;
  /** @type {Map<string, Record<string, any>>} */
  const mergedRepoActivity = new Map();

  if (Array.isArray(options.repoActivity)) {
    for (const item of options.repoActivity) {
      if (item && typeof item.repo === "string" && item.repo.trim()) {
        mergedRepoActivity.set(item.repo.trim().toLowerCase(), { ...item });
      }
    }
  } else if (options.repoActivity && typeof options.repoActivity === "object") {
    for (const [k, v] of Object.entries(options.repoActivity)) {
      if (k.trim() && v && typeof v === "object") {
        mergedRepoActivity.set(k.trim().toLowerCase(), { ...v });
      }
    }
  }

  if (offline) {
    githubSummary = {
      status: "unknown",
      offline: true,
      reason: "오프라인 모드(--offline)로 GitHub 조회 생략",
      totals: null,
      liveExposedSecurityPrs: [],
      repos: [],
    };
  } else {
    const hasExplicitGithubRepos = Array.isArray(options.githubRepos);
    const targetGithubRepos = hasExplicitGithubRepos
      ? [...new Set(options.githubRepos.map((r) => String(r).trim().toLowerCase()).filter(Boolean))]
      : [
          ...new Set([
            ...(portfolioConfig.exposure["live-exposed"]?.repos ?? []),
            ...(portfolioConfig.exposure["local-runtime"]?.repos ?? []),
          ]),
        ];

    if (!hasExplicitGithubRepos && targetGithubRepos.length === 0 && portfolioValid) {
      unknownSources.push({
        source: "portfolio",
        reason: "보호 대상(live-exposed/local-runtime) GitHub 저장소가 0건입니다.",
      });
    }

    /** @type {Array<Record<string, any>>} */
    const repoSummaries = [];
    /** @type {Array<Record<string, any>>} */
    const liveExposedSecurityPrs = [];
    let totalOpenPrs = 0;
    let totalOpenIssues = 0;
    let totalSecurityPrs = 0;
    let ghFailures = 0;
    let anyGhTruncated = false;

    for (const repo of targetGithubRepos) {
      const prRes = runCommand(ghBin, [
        "pr",
        "list",
        "-R",
        repo,
        "--state",
        "open",
        "--limit",
        String(ghLimit),
        "--json",
        "number,title,author,labels,createdAt,updatedAt,isDraft",
      ]);

      const parsedPrs = parseGhJsonArrayOutput(prRes, "gh pr list", ghLimit);
      let prs = null;
      let prsTruncated = false;
      if (!parsedPrs.ok) {
        ghFailures += 1;
        unknownSources.push({
          source: "gh.pr.list",
          target: repo,
          reason: parsedPrs.error,
        });
      } else {
        prs = parsedPrs.items;
        prsTruncated = parsedPrs.truncated;
        if (prsTruncated) {
          anyGhTruncated = true;
          ghFailures += 1;
          unknownSources.push({
            source: "gh.pr.list",
            target: repo,
            reason: `PR 조회 결과가 상한(${ghLimit}건)에 도달해 절단 가능성이 있습니다(전체 미확인 — Fail-Closed).`,
          });
        }
      }

      const issueRes = runCommand(ghBin, [
        "issue",
        "list",
        "-R",
        repo,
        "--state",
        "open",
        "--limit",
        String(ghLimit),
        "--json",
        "number,title,labels,createdAt,updatedAt",
      ]);

      const parsedIssues = parseGhJsonArrayOutput(issueRes, "gh issue list", ghLimit);
      let issues = null;
      let issuesTruncated = false;
      if (!parsedIssues.ok) {
        ghFailures += 1;
        unknownSources.push({
          source: "gh.issue.list",
          target: repo,
          reason: parsedIssues.error,
        });
      } else {
        issues = parsedIssues.items;
        issuesTruncated = parsedIssues.truncated;
        if (issuesTruncated) {
          anyGhTruncated = true;
          ghFailures += 1;
          unknownSources.push({
            source: "gh.issue.list",
            target: repo,
            reason: `이슈 조회 결과가 상한(${ghLimit}건)에 도달해 절단 가능성이 있습니다(전체 미확인 — Fail-Closed).`,
          });
        }
      }

      const secPrs = Array.isArray(prs) ? prs.filter(isSecurityPr) : [];
      if (Array.isArray(prs)) totalOpenPrs += prs.length;
      if (Array.isArray(issues)) totalOpenIssues += issues.length;
      totalSecurityPrs += secPrs.length;

      for (const sp of secPrs) {
        const createdMs = toEpochMs(sp.createdAt ?? sp.updatedAt);
        const ageHours =
          createdMs !== null ? Math.max(0, Number(((nowMs - createdMs) / 3600000).toFixed(2))) : null;
        const entry = {
          repo,
          number: sp.number ?? null,
          title: typeof sp.title === "string" ? sp.title.trim().slice(0, 200) : "(제목 없음)",
          author: typeof sp.author === "string" ? sp.author : sp.author?.login ?? "unknown",
          isDraft: Boolean(sp.isDraft),
          createdAt: toIsoStringOrNull(sp.createdAt),
          ageHours,
        };
        liveExposedSecurityPrs.push(entry);
        if (ageHours === null || ageHours >= securityPrAlertHours) {
          alerts.push({
            severity: "high",
            code: "LIVE_EXPOSED_SECURITY_PR_STALE",
            target: `${repo}#${entry.number ?? "?"}`,
            message: `Live-Exposed 보안·Dependabot PR 방치(${ageHours ?? "unknown"}시간): ${entry.title}`,
          });
        }
      }

      const prevAct = mergedRepoActivity.get(repo) || {};
      mergedRepoActivity.set(repo, {
        ...prevAct,
        openPrs: Array.isArray(prs) ? prs.length : prevAct.openPrs ?? null,
        openIssues: Array.isArray(issues) ? issues.length : prevAct.openIssues ?? null,
        openSecurityPrs: Array.isArray(prs) ? secPrs.length : prevAct.openSecurityPrs ?? null,
      });

      repoSummaries.push({
        repo,
        openPrCount: Array.isArray(prs) ? prs.length : null,
        openIssueCount: Array.isArray(issues) ? issues.length : null,
        openSecurityPrCount: Array.isArray(prs) ? secPrs.length : null,
        truncated: prsTruncated || issuesTruncated,
        topPrs: Array.isArray(prs)
          ? prs.slice(0, topN).map((p) => ({
              number: p.number ?? null,
              title: typeof p.title === "string" ? p.title.trim().slice(0, 160) : "",
              isDraft: Boolean(p.isDraft),
              isSecurity: isSecurityPr(p),
            }))
          : [],
      });
    }

    githubSummary = {
      status: ghFailures === 0 && (hasExplicitGithubRepos || targetGithubRepos.length > 0) ? "ok" : "partial",
      offline: false,
      truncated: anyGhTruncated,
      totals: {
        checkedRepos: targetGithubRepos.length,
        openPrs: totalOpenPrs,
        openIssues: totalOpenIssues,
        openSecurityPrs: totalSecurityPrs,
      },
      liveExposedSecurityPrs: liveExposedSecurityPrs.slice(0, topN),
      liveExposedSecurityPrTotalCount: liveExposedSecurityPrs.length,
      repos: repoSummaries,
    };
  }

  // 6. 2축 포트폴리오 & WIP 소프트 상한 평가
  const portfolio = evaluatePortfolio(portfolioConfig, {
    repoActivity: Object.fromEntries(mergedRepoActivity.entries()),
    now: nowMs,
  });

  if (portfolio.wipSoftCapExceeded && portfolio.wipWarning) {
    advisories.push({
      severity: "advisory",
      code: "WIP_SOFT_CAP_EXCEEDED",
      target: "portfolio",
      message: portfolio.wipWarning,
    });
  }

  // 심각도 순 정렬 (critical -> high -> warn)
  const severityRank = { critical: 0, high: 1, warn: 2 };
  alerts.sort((a, b) => (severityRank[a.severity] ?? 9) - (severityRank[b.severity] ?? 9));

  const complete = unknownSources.length === 0;
  const rawDigest = {
    schemaVersion: SCHEMA_VERSION,
    generatedAt: nowDate.toISOString(),
    redacted: redact,
    complete,
    ok: complete && alerts.length === 0,
    alerts,
    advisories,
    unknownSources,
    automations: {
      counts: {
        total: automationsRaw.length,
        scheduled: categorized.scheduled.length,
        event: categorized.event.length,
        once: categorized.once.length,
        falseGreen: [...categorized.scheduled, ...categorized.event, ...categorized.once].filter(
          (a) => a.falseGreenDetected
        ).length,
      },
      runsFetched: allRuns.length,
      runPagesFetched,
      scheduled: categorized.scheduled,
      event: categorized.event,
      once: categorized.once,
    },
    heartbeats,
    needsYou: {
      totalCount: needsYouItems.length,
      botsDiscovered: bots.length,
      botsQueried: queriedBotsCount,
      topItems: needsYouItems.slice(0, topN),
      items: needsYouItems,
    },
    portfolio,
    github: githubSummary,
  };

  return redactDeep(rawDigest, redact);
}

/**
 * 통합 관제 다이제스트 객체를 한국어 STE-KO 마크다운 요약으로 렌더링한다.
 * @param {ReturnType<typeof collectFleetDigest>} digest
 * @param {{ redact?: boolean }} [options]
 * @returns {string}
 */
export function renderDigestMarkdown(digest, options = {}) {
  const shouldRedact = options.redact !== false;
  const safe = (v) => (shouldRedact ? redactSensitiveText(v) : String(v ?? ""));

  /** @type {string[]} */
  const lines = [];
  lines.push("# 통합 관제 다이제스트 (Fail-Closed)");
  lines.push("");
  lines.push(
    `- 생성 시각: ${safe(digest.generatedAt)} | 완전 조회: ${digest.complete ? "예" : "아니오(Fail-Closed)"} | 즉시 경보: ${digest.alerts.length}건`
  );
  lines.push("");

  lines.push("## 1. 즉시 경보 (Alerts)");
  if (digest.alerts.length === 0 && digest.unknownSources.length === 0) {
    lines.push("- 즉시 경보 없음.");
  } else {
    for (const a of digest.alerts) {
      lines.push(`- [${a.severity.toUpperCase()}] (${a.code}) ${safe(a.target)}: ${safe(a.message)}`);
    }
    for (const u of digest.unknownSources) {
      const target = u.target ? ` (${safe(u.target)})` : "";
      lines.push(`- [UNKNOWN] ${safe(u.source)}${target}: ${safe(u.reason)}`);
    }
  }
  lines.push("");

  lines.push("## 2. 자동화 실행 · 영수증 조인");
  const ac = digest.automations.counts;
  const hc = digest.heartbeats.counts;
  lines.push(
    `- 자동화 총 ${ac.total}건 (정기 ${ac.scheduled} · 이벤트 ${ac.event} · 일회 ${ac.once} · 거짓 초록 차단 ${ac.falseGreen}건)`
  );
  lines.push(
    `- 영수증 총 ${hc.total}건 (정상 ${hc.ok} · 스킵 ${hc.skipped} · 실패 ${hc.failed} · 지연 ${hc.stale} · 누락 ${hc.missing} · 손상 ${hc.invalid ?? 0})`
  );
  for (const [label, list] of [
    ["정기", digest.automations.scheduled],
    ["이벤트", digest.automations.event],
    ["일회", digest.automations.once],
  ]) {
    if (list.length === 0) continue;
    for (const item of list.slice(0, 8)) {
      const fg = item.falseGreenDetected ? " [FALSE_GREEN]" : "";
      lines.push(
        `  - [${label}] ${safe(item.name)}: ${item.effectiveStatus}${fg} (run=${item.runStatus}, hb=${item.heartbeatStatus ?? "none"})`
      );
    }
  }
  lines.push("");

  lines.push("## 3. 전 봇 판단 대기 (Needs you)");
  lines.push(
    `- 총 ${digest.needsYou.totalCount}건 (탐색 봇 ${digest.needsYou.botsDiscovered}개 중 ${digest.needsYou.botsQueried}개 조회 완료)`
  );
  for (const item of digest.needsYou.topItems) {
    const age = item.ageHours !== null ? `${item.ageHours}h` : "unknown";
    lines.push(`  - #${item.number ?? "?"} [${safe(item.botName)}] ${safe(item.title)} (${age})`);
  }
  lines.push("");

  lines.push("## 4. 2축 포트폴리오 (Live-Exposed 보호 · WIP 소프트 상한)");
  const pf = digest.portfolio;
  lines.push(
    `- 최근 ${pf.codingPolicy.lruAutoFoldDays}일 활성: ${pf.activeCount}/${pf.codingPolicy.totalSoftCap}개${pf.wipSoftCapExceeded ? " (소프트 상한 초과)" : ""}`
  );
  lines.push(
    `- 보안 영구 노출 보호 저장소: ${pf.protectedSecurityRepos.length}개 | 14일 LRU 접기 대상: ${pf.lruFoldedRepos.length}개`
  );
  if (pf.wipWarning) {
    lines.push(`- [권고] ${safe(pf.wipWarning)}`);
  }
  lines.push("");

  lines.push("## 5. GitHub 열린 이슈 · 보안 PR");
  if (digest.github.status === "unknown") {
    lines.push(`- 상태: unknown (${safe(digest.github.reason || "조회 생략")})`);
  } else {
    const t = digest.github.totals;
    lines.push(
      `- 대상 저장소 ${t.checkedRepos}개 | 열린 PR ${t.openPrs}건 (보안·Dependabot ${t.openSecurityPrs}건) | 열린 이슈 ${t.openIssues}건`
    );
    for (const sp of digest.github.liveExposedSecurityPrs) {
      lines.push(
        `  - [보안 PR] ${safe(sp.repo)}#${sp.number ?? "?"} ${safe(sp.title)} (${sp.ageHours ?? "unknown"}h)`
      );
    }
  }

  const joined = `${lines.join("\n")}\n`;
  return shouldRedact ? redactSensitiveText(joined) : joined;
}

/**
 * Git 원격 URL 문자열에서 `owner/repo` 정규 키를 추출한다.
 * @param {string} rawUrl
 * @returns {{ owner: string, repo: string, canonicalKey: string } | null}
 */
function parseGithubRemoteOrigin(rawUrl) {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  const m = trimmed.match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i);
  if (!m) return null;
  const owner = m[1].toLowerCase();
  const repo = m[2].toLowerCase();
  return { owner, repo, canonicalKey: `${owner}/${repo}` };
}

/**
 * `brief`에서 명시된 `--repo`와 로컬 `--repo-path`의 실제 프로젝트 식별자가 충돌하는지 검증한다.
 * (레지스트리 경로·워크스페이스 경로·Git origin URL·`.project-atlas/meta.json` 교차 대조)
 *
 * @param {{ slug: string, canonicalRepoKey: string }} resolvedByRepo
 * @param {string} targetRepoPath
 * @param {typeof defaultRunCommand} runCommand
 * @param {string} gitBin
 * @param {string} [homeDir]
 * @returns {string | null} 충돌 시 오류 사유, 일치/충돌 없음 시 null
 */
function detectRepoPathConflict(resolvedByRepo, targetRepoPath, runCommand, gitBin, homeDir) {
  const normPath = path.resolve(targetRepoPath);
  const expectedKey = resolvedByRepo.canonicalRepoKey.toLowerCase();
  const expectedSlug = resolvedByRepo.slug.toLowerCase();
  const isLocalExpected = expectedKey.startsWith("local/");

  // 1) 등록 프로젝트 메인/워크스페이스 경로 대조
  for (const reg of Object.values(REGISTERED_PROJECTS)) {
    const regRepoPath = path.resolve(reg.repoPath);
    const regWsRoot = path.resolve(reg.workspaceRoot);
    const inReg =
      normPath === regRepoPath ||
      normPath.startsWith(`${regRepoPath}${path.sep}`) ||
      normPath === regWsRoot ||
      normPath.startsWith(`${regWsRoot}${path.sep}`);
    if (inReg) {
      const regKey = reg.canonicalRepoKey.toLowerCase();
      if ((isLocalExpected && reg.slug !== expectedSlug) || (!isLocalExpected && regKey !== expectedKey)) {
        return `저장소 경로 충돌: --repo='${resolvedByRepo.canonicalRepoKey}'이나 --repo-path는 등록 프로젝트 '${reg.canonicalRepoKey}' 경로에 속합니다.`;
      }
    }
  }

  // 2) `<HOME>/orca/workspaces/<slug>/...` 워크스페이스 경로 대조
  const wsPrefix = `${path.join(resolveHomeDir(homeDir), "orca/workspaces")}${path.sep}`;
  if (normPath.startsWith(wsPrefix)) {
    const segs = normPath.slice(wsPrefix.length).split(path.sep).filter(Boolean);
    if (segs.length >= 1) {
      const wsSlug = segs[0].toLowerCase();
      if (wsSlug !== expectedSlug) {
        return `저장소 경로 충돌: --repo='${resolvedByRepo.canonicalRepoKey}'이나 --repo-path 워크스페이스 슬러그는 '${wsSlug}'입니다.`;
      }
    }
  }

  // 3) Git remote.origin.url 대조
  let confirmedByOrigin = false;
  const originRes = runCommand(gitBin, ["-C", normPath, "config", "--get", "remote.origin.url"]);
  if (originRes.ok && originRes.stdout.trim()) {
    const remote = parseGithubRemoteOrigin(originRes.stdout);
    if (remote) {
      if ((isLocalExpected && remote.repo !== expectedSlug) || (!isLocalExpected && remote.canonicalKey !== expectedKey)) {
        return `저장소 경로 충돌: --repo='${resolvedByRepo.canonicalRepoKey}'이나 --repo-path의 Git origin은 '${remote.canonicalKey}'입니다.`;
      }
      confirmedByOrigin = true;
    }
  }

  // 4) `.project-atlas/meta.json`의 project.id 대조
  let confirmedByAtlas = false;
  const metaPath = path.join(normPath, ".project-atlas", "meta.json");
  if (existsSync(metaPath)) {
    try {
      const st = lstatSync(metaPath);
      if (!st.isSymbolicLink() && st.isFile() && st.size <= MAX_PORTFOLIO_BYTES) {
        const meta = JSON.parse(readFileSync(metaPath, "utf8"));
        const atlasProjId = typeof meta?.project?.id === "string" ? meta.project.id.trim().toLowerCase() : "";
        if (atlasProjId && atlasProjId !== expectedSlug) {
          return `저장소 경로 충돌: --repo='${resolvedByRepo.canonicalRepoKey}'이나 --repo-path의 .project-atlas projectId는 '${atlasProjId}'입니다.`;
        }
        if (atlasProjId && atlasProjId === expectedSlug) {
          confirmedByAtlas = true;
        }
      }
    } catch {
      // 손상된 atlas meta는 이후 atlas 로드 단계에서 unknownSources로 노출됨
    }
  }

  // 5) 원격 origin·아틀라스·워크스페이스 매칭이 모두 없는 독립 로컬 디렉터리는 디렉터리 슬러그 대조
  const inWorkspaceRoot = normPath.startsWith(wsPrefix);
  if (!confirmedByOrigin && !confirmedByAtlas && !inWorkspaceRoot) {
    const dirSlug = path.basename(normPath).toLowerCase();
    if (dirSlug !== expectedSlug) {
      return `저장소 경로 충돌: --repo='${resolvedByRepo.canonicalRepoKey}'(slug='${expectedSlug}')이나 --repo-path 디렉터리 슬러그는 '${dirSlug}'입니다.`;
    }
  }

  return null;
}

/**
 * `.project-atlas` 슬라이스를 중복 없이 최종 직렬화 JSON 2KB(`<= maxBytes`) 이하로 패킹한다.
 * (`hardGate` 노드 우선 유지, `dataNotice`·`omittedHardGates` 보존)
 *
 * @param {string} atlasDir
 * @param {number} [maxBytes=2048]
 */
function buildCompactAtlasSummary(atlasDir, maxBytes = DEFAULT_QUERY_MAX_BYTES) {
  const sliceBudget = Math.max(256, maxBytes - 256);
  const slice = queryAtlas(atlasDir, {
    maxBytes: sliceBudget,
    compact: true,
  });

  const nodes = (slice.nodes ?? []).map((n) => ({ ...n }));
  const decisions = (slice.decisions ?? []).map((d) => ({ ...d }));
  const omittedHardGates = Array.isArray(slice.omittedHardGates) ? [...slice.omittedHardGates] : [];

  /** @type {Record<string, any>} */
  const summary = {
    available: true,
    projectId: slice.projectId,
    basis: slice.basis,
    dataNotice: slice.dataNotice ?? null,
    omittedHardGates,
    hardGateIds: nodes.filter((n) => n.hardGate).map((n) => n.id),
    truncated: slice.truncated ?? 0,
    bytes: 0,
    nodes,
    decisions,
  };

  const measure = () => {
    summary.bytes = 0;
    const approx = Buffer.byteLength(JSON.stringify(summary), "utf8");
    summary.bytes = approx;
    const exact = Buffer.byteLength(JSON.stringify(summary), "utf8");
    summary.bytes = exact;
    return exact;
  };

  while (measure() > maxBytes && summary.decisions.length > 0) {
    summary.decisions.pop();
    summary.truncated += 1;
  }

  while (measure() > maxBytes) {
    const nonHgIdx = [...summary.nodes].reverse().findIndex((n) => !n.hardGate);
    if (nonHgIdx === -1) break;
    const actualIdx = summary.nodes.length - 1 - nonHgIdx;
    summary.nodes.splice(actualIdx, 1);
    summary.truncated += 1;
  }

  if (measure() > maxBytes) {
    for (const n of summary.nodes) {
      if (typeof n.oneLine === "string" && n.oneLine.length > 24) {
        n.oneLine = `${n.oneLine.slice(0, 21)}...`;
      }
      if (measure() <= maxBytes) break;
    }
  }

  summary.hardGateIds = summary.nodes.filter((n) => n.hardGate).map((n) => n.id);
  measure();
  return summary;
}

/**
 * 저장소 명시 강제 실시간 0-토큰 프로젝트 브리핑을 생성한다 (`brief` 서브커맨드 코어).
 * - `--repo` 미지정 시 기본 폴백 없이 `exitCode: 2`, `errorCode: "explicit_repo_required"` 반환.
 * - `--repo`와 `--repo-path` 충돌 시 `exitCode: 2`, `errorCode: "repo_path_mismatch"` 반환.
 * - `docs/STATE.md` 또는 `STATE.md`의 마지막 커밋 대비 HEAD 차이가 3커밋 초과이면 `stateWatermark: "STALE"`.
 * - 포트폴리오·Git 로그·Atlas·GitHub(온라인 빈 stdout/상한 절단) 오류는 `unknownSources`와 `complete: false`로 노출.
 *
 * @param {{
 *   repo?: string,
 *   repoPath?: string,
 *   offline?: boolean,
 *   redact?: boolean,
 *   gitBin?: string,
 *   ghBin?: string,
 *   ghLimit?: number,
 *   portfolioPath?: string,
 *   topN?: number,
 *   homeDir?: string,
 *   now?: Date | number | (() => Date | number),
 * }} [options]
 * @param {{
 *   runCommand?: typeof defaultRunCommand,
 *   now?: Date | number | (() => Date | number),
 * }} [deps]
 */
export function collectProjectBrief(options = {}, deps = {}) {
  const runCommand = deps.runCommand || defaultRunCommand;
  const nowMs = resolveNowMs(options.now ?? deps.now);
  const redact = options.redact !== false;
  const offline = Boolean(options.offline);
  const gitBin = options.gitBin || "git";
  const ghBin = options.ghBin || "gh";
  const ghLimit =
    Number.isInteger(options.ghLimit) && options.ghLimit > 0 ? options.ghLimit : DEFAULT_GH_LIST_LIMIT;
  const topN = Number.isInteger(options.topN) && options.topN > 0 ? options.topN : 5;

  const rawRepo = typeof options.repo === "string" ? options.repo.trim() : "";
  if (!rawRepo) {
    return {
      ok: false,
      exitCode: 2,
      errorCode: "explicit_repo_required",
      error: "--repo <slug-or-owner/repo> 지정이 필수입니다(기본 저장소 폴백 금지).",
    };
  }

  const resolved = resolveProjectContext(
    { repo: rawRepo },
    { requireExplicitProject: true, allowDynamicScan: false }
  );
  if (!resolved.ok) {
    return redactDeep(
      {
        ok: false,
        exitCode: 2,
        errorCode: "invalid_repo",
        error: resolved.error || "저장소 식별자를 해석할 수 없습니다.",
      },
      redact
    );
  }

  const targetRepoPath = options.repoPath
    ? path.resolve(options.repoPath)
    : resolved.repoPath
      ? path.resolve(resolved.repoPath)
      : null;

  // Major 10: --repo와 명시적 --repo-path 간 프로젝트 충돌 차단
  if (options.repoPath && targetRepoPath && existsSync(targetRepoPath)) {
    const st = lstatSync(targetRepoPath);
    if (st.isDirectory() && !st.isSymbolicLink()) {
      const conflictReason = detectRepoPathConflict(
        resolved,
        targetRepoPath,
        runCommand,
        gitBin,
        options.homeDir
      );
      if (conflictReason) {
        return redactDeep(
          {
            ok: false,
            exitCode: 2,
            errorCode: "repo_path_mismatch",
            error: conflictReason,
          },
          redact
        );
      }
    }
  }

  /** @type {Array<{ source: string, target?: string, reason: string }>} */
  const unknownSources = [];

  // 포트폴리오 노출 계층 조회 (실패 은닉 금지 -> unknownSources 기록)
  let exposureTier = "unclassified";
  let securityVisible = true;
  try {
    const pf = loadPortfolioConfig({ portfolioPath: options.portfolioPath });
    const evaluated = evaluatePortfolio(pf, { now: nowMs });
    const found = evaluated.repos.find((r) => r.repo === resolved.canonicalRepoKey);
    if (found) {
      exposureTier = found.exposure;
      securityVisible = found.securityVisible;
    }
  } catch (err) {
    unknownSources.push({
      source: "portfolio",
      reason: err instanceof Error ? err.message : String(err),
    });
  }

  /** @type {Record<string, any>} */
  const gitSummary = {
    available: false,
    branch: null,
    headSha: null,
    dirtyFilesCount: null,
    recentCommits: [],
    error: null,
  };
  /** @type {Record<string, any>} */
  const stateWatermarkInfo = {
    stateFile: null,
    stateWatermark: "MISSING",
    stateCommit: null,
    behindCommits: null,
    maxFreshCommits: STATE_DRIFT_MAX_COMMITS,
    warning: null,
  };
  /** @type {Record<string, any>} */
  let atlasSummary = {
    available: false,
    reason: "저장소 내 .project-atlas 미존재",
  };

  if (targetRepoPath && existsSync(targetRepoPath)) {
    const repoStat = lstatSync(targetRepoPath);
    if (repoStat.isDirectory() && !repoStat.isSymbolicLink()) {
      const branchRes = runCommand(gitBin, ["-C", targetRepoPath, "rev-parse", "--abbrev-ref", "HEAD"]);
      const headRes = runCommand(gitBin, ["-C", targetRepoPath, "rev-parse", "--short", "HEAD"]);
      const statusRes = runCommand(gitBin, ["-C", targetRepoPath, "status", "--porcelain"]);
      const logRes = runCommand(gitBin, ["-C", targetRepoPath, "log", "-n", "5", "--oneline"]);

      if (branchRes.ok && headRes.ok) {
        gitSummary.available = true;
        gitSummary.branch = branchRes.stdout.trim();
        gitSummary.headSha = headRes.stdout.trim();
        if (statusRes.ok) {
          gitSummary.dirtyFilesCount = statusRes.stdout
            .split(/\r?\n/)
            .map((l) => l.trimEnd())
            .filter(Boolean).length;
        } else {
          unknownSources.push({
            source: "git.status",
            reason: statusRes.error || "git status 실패",
          });
        }
        if (logRes.ok) {
          gitSummary.recentCommits = logRes.stdout
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean);
        } else {
          unknownSources.push({
            source: "git.log",
            reason: logRes.error || "git log 실패",
          });
        }

        const stateCandidates = ["docs/STATE.md", "STATE.md"];
        let foundStateRel = null;
        for (const rel of stateCandidates) {
          const full = path.join(targetRepoPath, rel);
          if (existsSync(full)) {
            const st = lstatSync(full);
            if (!st.isSymbolicLink() && st.isFile()) {
              foundStateRel = rel;
              break;
            }
          }
        }

        if (foundStateRel) {
          stateWatermarkInfo.stateFile = foundStateRel;
          const stateCommitRes = runCommand(gitBin, [
            "-C",
            targetRepoPath,
            "log",
            "-n",
            "1",
            "--format=%H",
            "--",
            foundStateRel,
          ]);
          if (!stateCommitRes.ok) {
            // Minor 4: Git 로그 조회 실패를 UNTRACKED로 오표기하지 않고 UNKNOWN + unknownSources 기록
            stateWatermarkInfo.stateWatermark = "UNKNOWN";
            stateWatermarkInfo.warning = `${foundStateRel} Git 로그 조회에 실패했습니다.`;
            unknownSources.push({
              source: "git.state_log",
              reason: stateCommitRes.error || "STATE.md git log 조회 실패",
            });
          } else {
            const stateCommit = stateCommitRes.stdout.trim();
            if (!stateCommit) {
              stateWatermarkInfo.stateWatermark = "UNTRACKED";
              stateWatermarkInfo.warning = `${foundStateRel}가 아직 Git 커밋에 기록되지 않았습니다.`;
            } else {
              stateWatermarkInfo.stateCommit = stateCommit.slice(0, 12);
              const revCountRes = runCommand(gitBin, [
                "-C",
                targetRepoPath,
                "rev-list",
                "--count",
                `${stateCommit}..HEAD`,
              ]);
              const behind = revCountRes.ok ? Number.parseInt(revCountRes.stdout.trim(), 10) : Number.NaN;
              if (Number.isInteger(behind) && behind >= 0) {
                stateWatermarkInfo.behindCommits = behind;
                if (behind > STATE_DRIFT_MAX_COMMITS) {
                  stateWatermarkInfo.stateWatermark = "STALE";
                  stateWatermarkInfo.warning = `${foundStateRel}가 HEAD보다 ${behind}커밋 뒤처져 있습니다(허용 상한 ${STATE_DRIFT_MAX_COMMITS}커밋 초과 — 거짓 기억 주입 주의).`;
                } else {
                  stateWatermarkInfo.stateWatermark = "FRESH";
                }
              } else {
                stateWatermarkInfo.stateWatermark = "UNKNOWN";
                stateWatermarkInfo.warning = "STATE.md 커밋 지연 수 계산에 실패했습니다.";
                unknownSources.push({
                  source: "git.state_rev_list",
                  reason: revCountRes.error || "git rev-list --count 실패",
                });
              }
            }
          }
        }
      } else {
        gitSummary.error = branchRes.error || headRes.error || "Git 저장소 조회 실패";
        unknownSources.push({
          source: "git.rev_parse",
          reason: gitSummary.error,
        });
      }

      // .project-atlas 연계 (최종 직렬화 JSON <= 2048B, hardGate 우선, dataNotice·omittedHardGates 보존)
      const atlasDir = path.join(targetRepoPath, ".project-atlas");
      if (existsSync(path.join(atlasDir, "meta.json"))) {
        try {
          atlasSummary = buildCompactAtlasSummary(atlasDir, DEFAULT_QUERY_MAX_BYTES);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          atlasSummary = { available: false, error: reason };
          unknownSources.push({ source: "project-atlas", reason });
        }
      }
    } else {
      gitSummary.error = "저장소 경로가 심볼릭 링크이거나 디렉터리가 아닙니다.";
      unknownSources.push({ source: "git.repo_path", reason: gitSummary.error });
    }
  } else {
    gitSummary.error = targetRepoPath
      ? `로컬 저장소 경로가 존재하지 않습니다: ${targetRepoPath}`
      : "등록된 로컬 저장소 경로가 없습니다(--repo-path로 지정 가능).";
    unknownSources.push({ source: "git.repo_path", reason: gitSummary.error });
  }

  // GitHub 열린 PR/이슈 요약 (오프라인 시 unknown, 온라인 빈 출력·한도 절단 Fail-Closed)
  /** @type {Record<string, any>} */
  let githubSummary;
  const isRemoteGithubRepo =
    resolved.canonicalRepoKey.includes("/") && !resolved.canonicalRepoKey.startsWith("local/");

  if (offline || !isRemoteGithubRepo) {
    githubSummary = {
      status: "unknown",
      offline,
      truncated: false,
      reason: offline
        ? "오프라인 모드(--offline)로 GitHub 조회 생략"
        : "GitHub 원격 owner/repo 식별자가 없어 조회 생략",
      openPrCount: null,
      openIssueCount: null,
      openSecurityPrCount: null,
      topPrs: [],
      topIssues: [],
    };
  } else {
    const prRes = runCommand(ghBin, [
      "pr",
      "list",
      "-R",
      resolved.canonicalRepoKey,
      "--state",
      "open",
      "--limit",
      String(ghLimit),
      "--json",
      "number,title,author,labels,createdAt,isDraft",
    ]);
    const issueRes = runCommand(ghBin, [
      "issue",
      "list",
      "-R",
      resolved.canonicalRepoKey,
      "--state",
      "open",
      "--limit",
      String(ghLimit),
      "--json",
      "number,title,labels,createdAt",
    ]);

    const parsedPrs = parseGhJsonArrayOutput(prRes, "gh pr list", ghLimit);
    const parsedIssues = parseGhJsonArrayOutput(issueRes, "gh issue list", ghLimit);
    /** @type {string[]} */
    const ghErrors = [];
    let prs = null;
    let issues = null;
    let ghTruncated = false;

    if (!parsedPrs.ok) {
      ghErrors.push(parsedPrs.error);
      unknownSources.push({ source: "gh.pr.list", target: resolved.canonicalRepoKey, reason: parsedPrs.error });
    } else {
      prs = parsedPrs.items;
      if (parsedPrs.truncated) {
        ghTruncated = true;
        const msg = `PR 조회 결과가 상한(${ghLimit}건)에 도달해 절단 가능성이 있습니다(Fail-Closed).`;
        ghErrors.push(msg);
        unknownSources.push({ source: "gh.pr.list", target: resolved.canonicalRepoKey, reason: msg });
      }
    }

    if (!parsedIssues.ok) {
      ghErrors.push(parsedIssues.error);
      unknownSources.push({ source: "gh.issue.list", target: resolved.canonicalRepoKey, reason: parsedIssues.error });
    } else {
      issues = parsedIssues.items;
      if (parsedIssues.truncated) {
        ghTruncated = true;
        const msg = `이슈 조회 결과가 상한(${ghLimit}건)에 도달해 절단 가능성이 있습니다(Fail-Closed).`;
        ghErrors.push(msg);
        unknownSources.push({ source: "gh.issue.list", target: resolved.canonicalRepoKey, reason: msg });
      }
    }

    const secPrs = Array.isArray(prs) ? prs.filter(isSecurityPr) : [];
    githubSummary = {
      status: ghErrors.length === 0 ? "ok" : "unknown",
      offline: false,
      truncated: ghTruncated,
      errors: ghErrors,
      openPrCount: Array.isArray(prs) ? prs.length : null,
      openIssueCount: Array.isArray(issues) ? issues.length : null,
      openSecurityPrCount: Array.isArray(prs) ? secPrs.length : null,
      topPrs: Array.isArray(prs)
        ? prs.slice(0, topN).map((p) => ({
            number: p.number ?? null,
            title: typeof p.title === "string" ? p.title.trim().slice(0, 160) : "",
            isDraft: Boolean(p.isDraft),
            isSecurity: isSecurityPr(p),
          }))
        : [],
      topIssues: Array.isArray(issues)
        ? issues.slice(0, topN).map((it) => ({
            number: it.number ?? null,
            title: typeof it.title === "string" ? it.title.trim().slice(0, 160) : "",
          }))
        : [],
    };
  }

  const complete = unknownSources.length === 0;
  const rawBrief = {
    ok: complete,
    complete,
    exitCode: complete ? 0 : 2,
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date(nowMs).toISOString(),
    redacted: redact,
    unknownSources,
    project: {
      slug: resolved.slug,
      canonicalRepoKey: resolved.canonicalRepoKey,
      repoPath: targetRepoPath,
      exposure: exposureTier,
      securityVisible,
    },
    git: gitSummary,
    stateWatermark: stateWatermarkInfo.stateWatermark,
    stateDrift: stateWatermarkInfo,
    atlas: atlasSummary,
    github: githubSummary,
  };

  return redactDeep(rawBrief, redact);
}

/**
 * 프로젝트 브리핑 결과를 한국어 STE-KO 마크다운으로 렌더링한다.
 * @param {ReturnType<typeof collectProjectBrief>} brief
 * @param {{ redact?: boolean }} [options]
 * @returns {string}
 */
export function renderBriefMarkdown(brief, options = {}) {
  const shouldRedact = options.redact !== false;
  const safe = (v) => (shouldRedact ? redactSensitiveText(v) : String(v ?? ""));

  if (!brief.project) {
    return `# 프로젝트 브리핑 오류\n\n- 오류(${safe(brief.errorCode)}): ${safe(brief.error)}\n`;
  }

  const lines = [
    `# 프로젝트 브리핑: ${safe(brief.project.canonicalRepoKey)}`,
    "",
    `- 완전 조회: ${brief.complete ? "예" : "아니오(Fail-Closed)"} | 노출 계층: ${brief.project.exposure} (보안 경보 노출=${brief.project.securityVisible ? "유지" : "접힘"}) | 경로: ${safe(brief.project.repoPath ?? "미지정")}`,
  ];

  if (Array.isArray(brief.unknownSources) && brief.unknownSources.length > 0) {
    lines.push("- [UNKNOWN] 미확인 소스:");
    for (const u of brief.unknownSources) {
      const target = u.target ? ` (${safe(u.target)})` : "";
      lines.push(`  - ${safe(u.source)}${target}: ${safe(u.reason)}`);
    }
  }

  if (brief.git.available) {
    lines.push(
      `- Git: 브랜치 \`${safe(brief.git.branch)}\` (${safe(brief.git.headSha)}) | 미커밋 파일 ${brief.git.dirtyFilesCount ?? "unknown"}개`
    );
    if (brief.git.recentCommits.length > 0) {
      lines.push("- 최근 커밋:");
      for (const c of brief.git.recentCommits) {
        lines.push(`  - ${safe(c)}`);
      }
    }
  } else {
    lines.push(`- Git: 조회 불가 (${safe(brief.git.error ?? "unknown")})`);
  }

  lines.push(
    `- STATE 워터마크: **${brief.stateWatermark}** (파일=${safe(brief.stateDrift.stateFile ?? "없음")}, 지연 커밋=${brief.stateDrift.behindCommits ?? "N/A"})`
  );
  if (brief.stateDrift.warning) {
    lines.push(`  - 경고: ${safe(brief.stateDrift.warning)}`);
  }

  if (brief.atlas.available) {
    const hgNodes = (brief.atlas.nodes ?? []).filter((n) => n.hardGate);
    lines.push(
      `- .project-atlas: ${safe(brief.atlas.projectId)} (${brief.atlas.bytes}B, Hard Gate ${hgNodes.length}개)`
    );
    for (const hg of hgNodes) {
      lines.push(`  - [Hard Gate] ${safe(hg.id)}: ${safe(hg.oneLine)}`);
    }
  } else {
    lines.push(`- .project-atlas: 미연계 (${safe(brief.atlas.error ?? brief.atlas.reason ?? "없음")})`);
  }

  if (brief.github.status === "unknown") {
    lines.push(`- GitHub: unknown (${safe(brief.github.reason ?? (brief.github.errors || []).join("; "))})`);
  } else {
    lines.push(
      `- GitHub: 열린 PR ${brief.github.openPrCount}건(보안 ${brief.github.openSecurityPrCount}건) | 열린 이슈 ${brief.github.openIssueCount}건`
    );
  }

  const out = `${lines.join("\n")}\n`;
  return shouldRedact ? redactSensitiveText(out) : out;
}

/**
 * OS 외부 일일 Dead-Man's Switch(`watchdog`)를 실행하고 종료 코드 계약(`0`/`1`/`2`)을 판정한다.
 * - `0`: 치명·경고 경보 0건 & 조회 완전(`complete: true`)
 * - `1`: 경보 필요(영수증 failed/stale/missing, dispatch_failed, False Green, Live-Exposed 보안 PR 방치, 장기 Needs you 등)
 * - `2`: 소스 조회 실패·파싱/스키마 오류 등 불완전 검사(Fail-Closed — 절대 `0` 반환 금지)
 *
 * @param {Parameters<typeof collectFleetDigest>[0]} [options]
 * @param {Parameters<typeof collectFleetDigest>[1]} [deps]
 */
export function runWatchdog(options = {}, deps = {}) {
  const redact = options.redact !== false;
  const digest = collectFleetDigest(options, deps);

  /** @type {0 | 1 | 2} */
  let exitCode;
  /** @type {"OK" | "ALERT" | "INCOMPLETE_FAIL_CLOSED"} */
  let status;
  let summary;

  if (!digest.complete) {
    exitCode = 2;
    status = "INCOMPLETE_FAIL_CLOSED";
    const srcList = digest.unknownSources
      .slice(0, 3)
      .map((u) => (u.target ? `${u.source}(${u.target})` : u.source))
      .join(", ");
    summary = `불완전 검사(Fail-Closed): 조회 실패 소스 ${digest.unknownSources.length}건(${srcList}), 감지 경보 ${digest.alerts.length}건. 관제 경로를 점검하세요.`;
  } else if (digest.alerts.length > 0) {
    exitCode = 1;
    status = "ALERT";
    const topAlerts = digest.alerts
      .slice(0, 3)
      .map((a) => `${a.code}[${a.target}]`)
      .join(", ");
    summary = `관제 경보 ${digest.alerts.length}건: ${topAlerts}. 즉시 확인하세요.`;
  } else {
    exitCode = 0;
    status = "OK";
    summary = "정상: 자동화·영수증·전 봇 관제 경보 0건이며 전체 소스를 완전 조회했습니다.";
  }

  if (redact) {
    summary = redactSensitiveText(summary);
  }

  return {
    ok: exitCode === 0,
    exitCode,
    status,
    complete: digest.complete,
    generatedAt: digest.generatedAt,
    summary,
    alertCount: digest.alerts.length,
    advisoryCount: digest.advisories.length,
    unknownSourceCount: digest.unknownSources.length,
    alerts: digest.alerts,
    advisories: digest.advisories,
    unknownSources: digest.unknownSources,
    digest,
  };
}

const HELP_TEXT = `사용법: fleet-digest <subcommand> [options]

하위 명령:
  digest     [--format json|md] [--offline] [--heartbeats-dir <dir>] [--portfolio <file>] [--expected-jobs <csv>] [--no-redact] [--compact]
  brief      --repo <slug-or-owner/repo> [--require-explicit] [--repo-path <path>] [--offline] [--portfolio <file>] [--format json|md] [--no-redact] [--compact]
  heartbeat  write --job <id> --exit-code <n> --sla-hours <h> [--fail-count <n>] [--status ok|failed|skipped] [--summary <text>] [--source <text>] [--automation-id <id>] [--timestamp <ISO>] [--heartbeats-dir <dir>] [--compact]
  heartbeat  check [--expected-jobs <csv>] [--heartbeats-dir <dir>] [--no-redact] [--compact]
  watchdog   [--expected-jobs <csv>] [--heartbeats-dir <dir>] [--portfolio <file>] [--offline] [--format md|json] [--no-redact] [--compact]
`;

/** 서브커맨드별 허용 옵션 화이트리스트 */
const SUBCOMMAND_FLAGS = Object.freeze({
  digest: {
    value: ["--format", "--heartbeats-dir", "--portfolio", "--expected-jobs", "--top-n"],
    bool: ["--offline", "--no-redact", "--compact", "-h", "--help"],
  },
  brief: {
    value: ["--repo", "--repo-path", "--portfolio", "--format", "--top-n"],
    bool: ["--require-explicit", "--offline", "--no-redact", "--compact", "-h", "--help"],
  },
  "heartbeat:write": {
    value: [
      "--job",
      "--exit-code",
      "--sla-hours",
      "--fail-count",
      "--status",
      "--summary",
      "--source",
      "--automation-id",
      "--timestamp",
      "--heartbeats-dir",
    ],
    bool: ["--no-redact", "--compact", "-h", "--help"],
  },
  "heartbeat:check": {
    value: ["--expected-jobs", "--heartbeats-dir"],
    bool: ["--no-redact", "--compact", "-h", "--help"],
  },
  watchdog: {
    value: ["--expected-jobs", "--heartbeats-dir", "--portfolio", "--format"],
    bool: ["--offline", "--no-redact", "--compact", "-h", "--help"],
  },
});

/**
 * CLI 플래그를 화이트리스트 기반으로 엄격 파싱한다.
 * @param {string[]} tokens
 * @param {{ value: readonly string[], bool: readonly string[] }} spec
 */
function parseFlags(tokens, spec) {
  /** @type {Record<string, string[]>} */
  const values = {};
  /** @type {Set<string>} */
  const booleans = new Set();
  const allowedValue = new Set(spec.value);
  const allowedBool = new Set(spec.bool);

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok.startsWith("-")) {
      throw new Error(`예상치 못한 위치 인자입니다: ${tok}`);
    }
    const eqIdx = tok.indexOf("=");
    if (eqIdx !== -1) {
      const key = tok.slice(0, eqIdx);
      const val = tok.slice(eqIdx + 1);
      if (allowedBool.has(key)) {
        throw new Error(`불리언 옵션에는 값을 지정할 수 없습니다: ${key}`);
      }
      if (!allowedValue.has(key)) {
        throw new Error(`알 수 없는 옵션입니다: ${key}`);
      }
      if (!values[key]) values[key] = [];
      values[key].push(val);
      continue;
    }
    if (allowedBool.has(tok)) {
      booleans.add(tok);
      continue;
    }
    if (!allowedValue.has(tok)) {
      throw new Error(`알 수 없는 옵션입니다: ${tok}`);
    }
    const next = tokens[i + 1];
    if (next === undefined || (next.startsWith("--") && (allowedValue.has(next) || allowedBool.has(next)))) {
      throw new Error(`옵션 값이 누락되었습니다: ${tok}`);
    }
    if (!values[tok]) values[tok] = [];
    values[tok].push(next);
    i += 1;
  }

  return {
    has: (flag) => booleans.has(flag),
    last: (flag, fallback = undefined) => {
      const arr = values[flag];
      return arr && arr.length > 0 ? arr[arr.length - 1] : fallback;
    },
    listCsv: (flag) => {
      const arr = values[flag] ?? [];
      return arr
        .flatMap((v) => v.split(","))
        .map((s) => s.trim())
        .filter(Boolean);
    },
  };
}

/**
 * CLI 인자 오류 객체를 생성한다 (`exitCode: 2`).
 * @param {string} message
 * @param {string} [code]
 */
function createCliArgError(message, code = "INVALID_CLI_ARGS") {
  const err = new Error(message);
  err.code = code;
  err.exitCode = 2;
  return err;
}

/**
 * JSON 출력 포맷터.
 * @param {unknown} obj
 * @param {boolean} compact
 * @returns {string}
 */
function formatJson(obj, compact) {
  return compact ? JSON.stringify(obj) : JSON.stringify(obj, null, 2);
}

/**
 * `fleet-digest` CLI 진입점 (단위 테스트에서도 `io`·`deps` 주입으로 직접 호출 가능).
 *
 * @param {string[]} argv
 * @param {{ stdout?: (line: string) => void, stderr?: (line: string) => void }} [io]
 * @param {Parameters<typeof collectFleetDigest>[1] & { homeDir?: string, orcaBin?: string, ghBin?: string, gitBin?: string }} [deps]
 * @returns {number} 종료 코드
 */
export function runCli(argv, io = {}, deps = {}) {
  const out = io.stdout ?? ((line) => console.log(line));
  const errOut = io.stderr ?? ((line) => console.error(line));

  if (argv.length === 0 || argv[0] === "-h" || argv[0] === "--help") {
    out(HELP_TEXT.trimEnd());
    return 0;
  }

  const sub = argv[0];
  let rest = argv.slice(1);
  let subAction = "";
  if (sub === "heartbeat") {
    subAction = rest[0] ?? "";
    rest = rest.slice(1);
  }

  const commandKey = sub === "heartbeat" ? `heartbeat:${subAction}` : sub;
  const spec = /** @type {Record<string, { value: readonly string[], bool: readonly string[] }>} */ (
    SUBCOMMAND_FLAGS
  )[commandKey];
  if (!spec) {
    errOut(
      redactSensitiveText(
        sub === "heartbeat"
          ? `알 수 없는 heartbeat 하위 명령입니다('${subAction}'): 'heartbeat write' 또는 'heartbeat check'를 사용하세요.`
          : `알 수 없는 하위 명령입니다: ${sub}\n\n${HELP_TEXT.trimEnd()}`
      )
    );
    return 2;
  }

  let flags;
  try {
    flags = parseFlags(rest, spec);
  } catch (err) {
    errOut(redactSensitiveText(err instanceof Error ? err.message : String(err)));
    return 2;
  }

  if (flags.has("-h") || flags.has("--help")) {
    out(HELP_TEXT.trimEnd());
    return 0;
  }

  const compact = flags.has("--compact");
  const redact = !flags.has("--no-redact");

  try {
    if (sub === "heartbeat") {
      if (subAction === "write") {
        const job = flags.last("--job");
        if (job === undefined || !job.trim()) {
          throw createCliArgError("heartbeat write 필수 옵션 누락 또는 빈 값: --job <id>");
        }
        const exitCodeRaw = flags.last("--exit-code");
        if (exitCodeRaw === undefined || !exitCodeRaw.trim()) {
          throw createCliArgError("heartbeat write 필수 옵션 누락 또는 빈 값: --exit-code <n>");
        }
        const exitCodeNum = Number(exitCodeRaw.trim());
        if (!Number.isInteger(exitCodeNum)) {
          throw createCliArgError("heartbeat write --exit-code는 정수여야 합니다.");
        }

        const slaHoursRaw = flags.last("--sla-hours");
        if (slaHoursRaw === undefined || !slaHoursRaw.trim()) {
          throw createCliArgError("heartbeat write 필수 옵션 누락 또는 빈 값: --sla-hours <h>");
        }
        const slaHoursNum = Number(slaHoursRaw.trim());
        if (!Number.isFinite(slaHoursNum) || slaHoursNum <= 0) {
          throw createCliArgError("heartbeat write --sla-hours는 0보다 큰 숫자여야 합니다.");
        }

        const failCountRaw = flags.last("--fail-count");
        let failCountNum = 0;
        if (failCountRaw !== undefined) {
          if (!failCountRaw.trim()) {
            throw createCliArgError("heartbeat write --fail-count 값이 비어 있습니다.");
          }
          failCountNum = Number(failCountRaw.trim());
          if (!Number.isInteger(failCountNum) || failCountNum < 0) {
            throw createCliArgError("heartbeat write --fail-count는 0 이상의 정수여야 합니다.");
          }
        }

        const res = writeHeartbeatReceipt({
          jobId: job,
          exitCode: exitCodeNum,
          slaHours: slaHoursNum,
          failCount: failCountNum,
          status: /** @type {any} */ (flags.last("--status")),
          summary: flags.last("--summary", ""),
          source: flags.last("--source", "cli"),
          automationId: flags.last("--automation-id"),
          timestamp: flags.last("--timestamp"),
          heartbeatsDir: flags.last("--heartbeats-dir"),
          homeDir: deps.homeDir,
          now: deps.now,
        });
        out(formatJson(redactDeep(res, redact), compact));
        return 0;
      }

      if (subAction === "check") {
        const res = evaluateHeartbeats({
          expectedJobs: flags.listCsv("--expected-jobs"),
          heartbeatsDir: flags.last("--heartbeats-dir"),
          homeDir: deps.homeDir,
          redact,
          now: deps.now,
        });
        out(formatJson(res, compact));
        if (res.hasParseErrors) return 2;
        return res.hasAlerts ? 1 : 0;
      }
    }

    if (sub === "digest") {
      const format = (flags.last("--format", "json") || "json").toLowerCase();
      if (format !== "json" && format !== "md") {
        throw createCliArgError(`유효하지 않은 --format 값입니다(json|md): '${format}'`);
      }
      const topNRaw = flags.last("--top-n");
      const digest = collectFleetDigest(
        {
          offline: flags.has("--offline"),
          heartbeatsDir: flags.last("--heartbeats-dir"),
          portfolioPath: flags.last("--portfolio"),
          expectedJobs: flags.listCsv("--expected-jobs"),
          topN: topNRaw ? Number(topNRaw) : undefined,
          redact,
          orcaBin: deps.orcaBin,
          ghBin: deps.ghBin,
          homeDir: deps.homeDir,
          now: deps.now,
        },
        deps
      );
      if (format === "md") {
        out(renderDigestMarkdown(digest, { redact }).trimEnd());
      } else {
        out(formatJson(digest, compact));
      }
      return digest.complete ? 0 : 2;
    }

    if (sub === "brief") {
      const format = (flags.last("--format", "json") || "json").toLowerCase();
      if (format !== "json" && format !== "md") {
        throw createCliArgError(`유효하지 않은 --format 값입니다(json|md): '${format}'`);
      }
      const topNRaw = flags.last("--top-n");
      const brief = collectProjectBrief(
        {
          repo: flags.last("--repo"),
          repoPath: flags.last("--repo-path"),
          portfolioPath: flags.last("--portfolio"),
          offline: flags.has("--offline"),
          topN: topNRaw ? Number(topNRaw) : undefined,
          redact,
          gitBin: deps.gitBin,
          ghBin: deps.ghBin,
          homeDir: deps.homeDir,
          now: deps.now,
        },
        deps
      );
      if (format === "md") {
        out(renderBriefMarkdown(brief, { redact }).trimEnd());
      } else {
        out(formatJson(brief, compact));
      }
      return brief.exitCode ?? (brief.ok ? 0 : 2);
    }

    if (sub === "watchdog") {
      const explicitFormat = flags.last("--format");
      const format = (explicitFormat || (compact ? "json" : "md")).toLowerCase();
      if (format !== "json" && format !== "md") {
        throw createCliArgError(`유효하지 않은 --format 값입니다(md|json): '${format}'`);
      }
      const wd = runWatchdog(
        {
          expectedJobs: flags.listCsv("--expected-jobs"),
          heartbeatsDir: flags.last("--heartbeats-dir"),
          portfolioPath: flags.last("--portfolio"),
          offline: flags.has("--offline"),
          redact,
          orcaBin: deps.orcaBin,
          ghBin: deps.ghBin,
          homeDir: deps.homeDir,
          now: deps.now,
        },
        deps
      );

      if (format === "json") {
        const compactPayload = {
          ok: wd.ok,
          exitCode: wd.exitCode,
          status: wd.status,
          complete: wd.complete,
          generatedAt: wd.generatedAt,
          summary: wd.summary,
          alertCount: wd.alertCount,
          advisoryCount: wd.advisoryCount,
          unknownSourceCount: wd.unknownSourceCount,
          alerts: wd.alerts,
          advisories: wd.advisories,
          unknownSources: wd.unknownSources,
        };
        out(formatJson(compactPayload, compact));
      } else {
        const lines = [wd.summary];
        for (const a of wd.alerts.slice(0, 5)) {
          lines.push(`- [${a.severity.toUpperCase()}] (${a.code}) ${a.target}: ${a.message}`);
        }
        for (const u of wd.unknownSources.slice(0, 5)) {
          const t = u.target ? ` (${u.target})` : "";
          lines.push(`- [UNKNOWN] ${u.source}${t}: ${u.reason}`);
        }
        out(lines.join("\n"));
      }
      return wd.exitCode;
    }

    return 2;
  } catch (err) {
    // Major 8 + Minor 4: 오류 메시지 기본 마스킹 및 watchdog/digest/brief 미처리 예외 exit 2(Fail-Closed)
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = redact ? redactSensitiveText(rawMsg) : rawMsg;
    errOut(
      formatJson(
        {
          ok: false,
          error: safeMsg,
          code: /** @type {any} */ (err)?.code ?? "RUNTIME_ERROR",
        },
        compact
      )
    );
    if (typeof /** @type {any} */ (err)?.exitCode === "number") {
      return /** @type {any} */ (err).exitCode;
    }
    if (sub === "watchdog" || sub === "digest" || sub === "brief") {
      return 2;
    }
    return 1;
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  }
})();

if (isDirectRun) {
  process.exitCode = runCli(process.argv.slice(2));
}
