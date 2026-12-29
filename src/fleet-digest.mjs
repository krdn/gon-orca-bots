#!/usr/bin/env node
/**
 * 0-토큰 Fail-Closed 멀티프로젝트 통합 관제 모듈 (`src/fleet-digest.mjs`).
 *
 * Astra 6.3 × Carbon 4 2인 블라인드 교차 검토 수정 합의 반영:
 * 1. 원자적 하트비트 영수증(`writeHeartbeatReceipt`, `evaluateHeartbeats`):
 *    - `jobId` 엄격 화이트리스트 검증 및 경로 탈출 차단, `0700`/`0600` 권한, 임시 파일+`renameSync` 원자적 교체, 쓰기 전 비밀값 패턴 차단.
 *    - `ok` / `failed` / `stale` / `missing` 4상태 Fail-Closed 판정.
 * 2. 거짓 초록(False Green) 방지 통합 요약(`digest`):
 *    - `orca automations list`·`runs`(페이지네이션)·하트비트 영수증을 조인하여 run이 `completed`여도 영수증이 `failed`이거나 `exitCode !== 0`이면 `FAILED`로 강등.
 *    - 전 봇 `Needs you`를 `uid` 중복 제거 집계하되 본문/프롬프트 원문은 저장하지 않으며, 조회 실패 봇은 `unknownSources`에 기록.
 *    - 2축 포트폴리오(`live-exposed`/`local-runtime` 보안 영구 노출 + 소프트 WIP `2+1` + 14일 LRU 접기) 평가.
 * 3. 저장소 명시 강제 실시간 브리핑(`brief`):
 *    - `--repo` 미지정 시 기본 저장소 폴백 없이 즉시 `exit 2`(`explicit_repo_required`) 반환.
 *    - `STATE.md`/`docs/STATE.md` 마지막 커밋 대비 HEAD 지연이 3커밋 초과이면 `stateWatermark: "STALE"` 경고.
 *    - `.project-atlas` 존재 시 2KB 상한(`hardGate` 우선) 요약 연계.
 * 4. OS 외부 Dead-Man's Switch(`watchdog`):
 *    - 종료 코드 계약: `0`(정상·완전 조회), `1`(경보 필요), `2`(조회 실패·파싱 오류 등 불완전 검사 Fail-Closed).
 * 5. 비식별 마스킹 가드(`redactSensitiveText`):
 *    - 사설 IPv4, 로컬 홈 절대 경로, 흔한 토큰 패턴을 기본 마스킹(`--no-redact` 명시 시만 원본 로컬 확인).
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
import { resolveProjectContext } from "./project-registry.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** 모듈 스키마 버전 */
export const SCHEMA_VERSION = 1;

/** 허용되는 하트비트 jobId 패턴 (영숫자 시작, 영숫자/점/밑줄/하이픈 허용, 경로 탈출 금지) */
export const SAFE_JOB_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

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

/** 사설 IPv4 마스킹 정규식 (RFC1918: 192.168.0.0/16, 10.0.0.0/8, 172.16.0.0/12) */
const PRIVATE_IPV4_RE =
  /(?<![\d.])(?:192\.168\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|10\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)|172\.(?:1[6-9]|2\d|3[01])\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d))(?![\d.])/g;

/** POSIX 로컬 홈 절대 경로(`/home/<user>`, `/Users/<user>`) 마스킹 정규식 */
const POSIX_HOME_PATH_RE = /\/(?:home|Users)\/[A-Za-z0-9._-]+(?=\/|$|[^A-Za-z0-9._-])/g;

/** Windows 로컬 홈 절대 경로(`C:\Users\<user>`) 마스킹 정규식 */
const WIN_HOME_PATH_RE = /[A-Za-z]:[\\/]+Users[\\/]+[A-Za-z0-9._-]+(?=[\\/]|$|[^A-Za-z0-9._-])/g;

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
    return nowInput.getTime();
  }
  if (typeof nowInput === "number" && Number.isFinite(nowInput)) {
    return nowInput;
  }
  if (typeof nowInput === "string" && nowInput.trim()) {
    const parsed = Date.parse(nowInput);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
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
 * - 사설 IPv4 -> `[REDACTED_IP]`
 * - `/home/<user>`, `/Users/<user>` -> `~`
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
  out = out.replace(POSIX_HOME_PATH_RE, "~");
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
    const err = new Error(
      `유효하지 않거나 안전하지 않은 jobId입니다([a-zA-Z0-9._-]+, 경로 탈출 금지): '${jobId.slice(0, 64)}'`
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
 * 쓰기 전 `jobId` 경로 탈출 검증 및 비밀값·토큰 패턴 차단을 수행한다.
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

  const jobId = validateJobId(options.jobId);
  const exitCode = options.exitCode === undefined ? 0 : Number(options.exitCode);
  if (!Number.isInteger(exitCode)) {
    throw new Error(`exitCode는 정수여야 합니다(현재=${String(options.exitCode)}).`);
  }

  const failCount = options.failCount === undefined ? 0 : Number(options.failCount);
  if (!Number.isInteger(failCount) || failCount < 0) {
    throw new Error(`failCount는 0 이상의 정수여야 합니다(현재=${String(options.failCount)}).`);
  }

  const slaHours = options.slaHours === undefined ? 24 : Number(options.slaHours);
  if (!Number.isFinite(slaHours) || slaHours <= 0) {
    throw new Error(`slaHours는 0보다 큰 유한 숫자여야 합니다(현재=${String(options.slaHours)}).`);
  }

  const derivedStatus = exitCode !== 0 || failCount > 0 ? "failed" : "ok";
  const status = options.status === undefined ? derivedStatus : String(options.status).trim().toLowerCase();
  if (!VALID_HEARTBEAT_STATUSES.has(status)) {
    throw new Error(`유효하지 않은 status입니다(ok|failed|skipped): '${status}'`);
  }

  const nowMs = resolveNowMs(options.now);
  const timestamp =
    typeof options.timestamp === "string" && options.timestamp.trim()
      ? options.timestamp.trim()
      : new Date(nowMs).toISOString();
  if (!Number.isFinite(Date.parse(timestamp))) {
    throw new Error(`유효하지 않은 timestamp 형식입니다: '${timestamp}'`);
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

  // 쓰기 전 비밀값·토큰 패턴 사전 차단 (원문 비반향)
  const fieldsToScan = [
    ["jobId", jobId],
    ["summary", summary],
    ["source", source],
    ...(automationId ? [["automationId", automationId]] : []),
  ];
  for (const [fieldName, fieldVal] of fieldsToScan) {
    const detected = detectSecretPatterns(fieldVal);
    if (detected.length > 0) {
      const err = new Error(
        `보안 차단: 영수증 필드(${fieldName})에 비밀값·토큰 패턴(${detected.join(", ")})이 포함되어 쓰기를 거부했습니다.`
      );
      err.code = "SECRET_DETECTED";
      throw err;
    }
  }

  const heartbeatsDir = path.resolve(
    options.heartbeatsDir || resolveDefaultHeartbeatsDir(options.homeDir)
  );
  if (existsSync(heartbeatsDir)) {
    const dirStat = lstatSync(heartbeatsDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      const err = new Error(`보안 차단: heartbeatsDir가 심볼릭 링크이거나 디렉터리가 아닙니다: ${heartbeatsDir}`);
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
 * 단일 영수증 객체를 SLA 및 실패 규칙에 따라 평가한다.
 * - `exitCode !== 0 || failCount > 0 || status === "failed"` -> `"failed"`
 * - `ageHours > slaHours` -> `"stale"`
 * - `status === "skipped"` -> `"skipped"`
 * - 그 외 -> `"ok"`
 *
 * @param {Record<string, any>} receipt
 * @param {number} nowMs
 * @returns {{ evalStatus: "ok" | "skipped" | "failed" | "stale", ageHours: number | null, reason: string | null }}
 */
function evaluateSingleReceiptObject(receipt, nowMs) {
  if (!receipt || typeof receipt !== "object" || Array.isArray(receipt)) {
    return { evalStatus: "failed", ageHours: null, reason: "영수증 루트가 JSON 객체가 아닙니다." };
  }
  if (receipt.schemaVersion !== SCHEMA_VERSION) {
    return {
      evalStatus: "failed",
      ageHours: null,
      reason: `지원하지 않는 영수증 schemaVersion(${String(receipt.schemaVersion)})입니다.`,
    };
  }
  if (!VALID_HEARTBEAT_STATUSES.has(String(receipt.status))) {
    return {
      evalStatus: "failed",
      ageHours: null,
      reason: `유효하지 않은 영수증 status(${String(receipt.status)})입니다.`,
    };
  }
  if (typeof receipt.exitCode !== "number" || !Number.isInteger(receipt.exitCode)) {
    return { evalStatus: "failed", ageHours: null, reason: "영수증 exitCode가 정수가 아닙니다." };
  }
  if (typeof receipt.failCount !== "number" || !Number.isInteger(receipt.failCount) || receipt.failCount < 0) {
    return { evalStatus: "failed", ageHours: null, reason: "영수증 failCount가 0 이상 정수가 아닙니다." };
  }
  if (typeof receipt.slaHours !== "number" || !Number.isFinite(receipt.slaHours) || receipt.slaHours <= 0) {
    return { evalStatus: "failed", ageHours: null, reason: "영수증 slaHours가 양수가 아닙니다." };
  }

  const tsMs = typeof receipt.timestamp === "string" ? Date.parse(receipt.timestamp) : Number.NaN;
  if (!Number.isFinite(tsMs)) {
    return { evalStatus: "failed", ageHours: null, reason: "영수증 timestamp가 유효한 ISO 시각이 아닙니다." };
  }
  if (tsMs - nowMs > MAX_FUTURE_SKEW_MS) {
    return { evalStatus: "failed", ageHours: null, reason: "영수증 timestamp가 허용 미래 오차(1시간)를 초과했습니다." };
  }

  const ageHours = Math.max(0, Number(((nowMs - tsMs) / 3600000).toFixed(2)));

  if (receipt.exitCode !== 0 || receipt.failCount > 0 || receipt.status === "failed") {
    const parts = [];
    if (receipt.status === "failed") parts.push("status=failed");
    if (receipt.exitCode !== 0) parts.push(`exitCode=${receipt.exitCode}`);
    if (receipt.failCount > 0) parts.push(`failCount=${receipt.failCount}`);
    return {
      evalStatus: "failed",
      ageHours,
      reason: `실행 실패 감지(${parts.join(", ")})`,
    };
  }

  if (ageHours > receipt.slaHours) {
    return {
      evalStatus: "stale",
      ageHours,
      reason: `SLA 초과(경과 ${ageHours}시간 > 기준 ${receipt.slaHours}시간)`,
    };
  }

  if (receipt.status === "skipped") {
    return { evalStatus: "skipped", ageHours, reason: null };
  }

  return { evalStatus: "ok", ageHours, reason: null };
}

/**
 * 영수증 디렉터리 전체와 필수 SLA `expectedJobs`를 대조 평가한다.
 *
 * @param {{
 *   heartbeatsDir?: string,
 *   expectedJobs?: string[],
 *   homeDir?: string,
 *   now?: Date | number | (() => Date | number),
 * }} [options]
 */
export function evaluateHeartbeats(options = {}) {
  const nowMs = resolveNowMs(options.now);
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
          entries = readdirSync(heartbeatsDir).filter((f) => f.endsWith(".json") && !f.startsWith(".")).sort();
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
            jobMap.set(stem, {
              jobId: stem,
              evalStatus: "failed",
              ageHours: null,
              slaHours: null,
              receipt: null,
              reason: `파일 상태 확인 실패: ${err instanceof Error ? err.message : String(err)}`,
            });
            continue;
          }

          if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_RECEIPT_BYTES) {
            jobMap.set(stem, {
              jobId: stem,
              evalStatus: "failed",
              ageHours: null,
              slaHours: null,
              receipt: null,
              reason: "심볼릭 링크·비정규 파일 또는 크기 상한(64KiB) 초과 영수증",
            });
            continue;
          }

          let parsed;
          try {
            parsed = JSON.parse(readFileSync(fullPath, "utf8"));
          } catch (err) {
            jobMap.set(stem, {
              jobId: stem,
              evalStatus: "failed",
              ageHours: null,
              slaHours: null,
              receipt: null,
              reason: `영수증 JSON 파싱 실패: ${err instanceof Error ? err.message : String(err)}`,
            });
            continue;
          }

          let validJobId;
          try {
            validJobId = validateJobId(parsed?.jobId);
          } catch (err) {
            jobMap.set(stem, {
              jobId: stem,
              evalStatus: "failed",
              ageHours: null,
              slaHours: null,
              receipt: null,
              reason: err instanceof Error ? err.message : String(err),
            });
            continue;
          }

          if (validJobId !== stem) {
            jobMap.set(stem, {
              jobId: stem,
              evalStatus: "failed",
              ageHours: null,
              slaHours: typeof parsed.slaHours === "number" ? parsed.slaHours : null,
              receipt: parsed,
              reason: `영수증 파일명(${stem})과 내부 jobId(${validJobId}) 불일치`,
            });
            continue;
          }

          const evalRes = evaluateSingleReceiptObject(parsed, nowMs);
          jobMap.set(validJobId, {
            jobId: validJobId,
            evalStatus: evalRes.evalStatus,
            ageHours: evalRes.ageHours,
            slaHours: typeof parsed.slaHours === "number" ? parsed.slaHours : null,
            receipt: parsed,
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
      jobMap.set(expRaw, {
        jobId: expRaw,
        evalStatus: "failed",
        ageHours: null,
        slaHours: null,
        receipt: null,
        reason: err instanceof Error ? err.message : String(err),
      });
      continue;
    }
    if (!jobMap.has(expId)) {
      jobMap.set(expId, {
        jobId: expId,
        evalStatus: "missing",
        ageHours: null,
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
  };
  for (const j of jobs) {
    if (j.evalStatus in counts) {
      counts[j.evalStatus] += 1;
    }
  }

  return {
    ok: errors.length === 0 && counts.failed === 0 && counts.stale === 0 && counts.missing === 0,
    dirExists,
    heartbeatsDir,
    checkedAt: new Date(nowMs).toISOString(),
    counts,
    hasAlerts: counts.failed + counts.stale + counts.missing > 0,
    errors,
    jobs,
  };
}

/**
 * 2축 포트폴리오 설정 파일(`profiles/live-exposed-portfolio.json`)을 로드·검증한다.
 * `live-exposed`·`local-runtime` 계층은 설정 변조 시에도 `suppressSecurityAlerts: false` 불변식을 강제한다.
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
    throw new Error("포트폴리오 JSON 루트가 객체가 아닙니다.");
  }
  if (raw.schemaVersion !== SCHEMA_VERSION) {
    throw new Error(`지원하지 않는 포트폴리오 schemaVersion입니다: ${String(raw.schemaVersion)}`);
  }
  if (!raw.exposure || typeof raw.exposure !== "object" || Array.isArray(raw.exposure)) {
    throw new Error("포트폴리오 exposure 섹션이 누락되었습니다.");
  }
  if (!raw.codingPolicy || typeof raw.codingPolicy !== "object" || Array.isArray(raw.codingPolicy)) {
    throw new Error("포트폴리오 codingPolicy 섹션이 누락되었습니다.");
  }

  /** @type {string[]} */
  const policyWarnings = [];
  /** @type {Record<string, { label: string, suppressSecurityAlerts: boolean, repos: string[] }>} */
  const normalizedExposure = {};

  for (const tier of EXPOSURE_TIER_ORDER) {
    const spec = raw.exposure[tier];
    if (!spec || typeof spec !== "object") {
      normalizedExposure[tier] = {
        label: tier,
        suppressSecurityAlerts: !PROTECTED_EXPOSURE_TIERS.has(tier),
        repos: [],
      };
      continue;
    }
    const repos = Array.isArray(spec.repos)
      ? [...new Set(spec.repos.map((r) => String(r).trim().toLowerCase()).filter(Boolean))]
      : [];
    let suppressSecurityAlerts = Boolean(spec.suppressSecurityAlerts);
    if (PROTECTED_EXPOSURE_TIERS.has(tier) && suppressSecurityAlerts) {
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

  const activeFeatureSoftCap = Number(raw.codingPolicy.activeFeatureSoftCap ?? 2);
  const hotfixFastLaneSoftCap = Number(raw.codingPolicy.hotfixFastLaneSoftCap ?? 1);
  const lruAutoFoldDays = Number(raw.codingPolicy.lruAutoFoldDays ?? 14);
  if (
    !Number.isFinite(activeFeatureSoftCap) ||
    activeFeatureSoftCap < 0 ||
    !Number.isFinite(hotfixFastLaneSoftCap) ||
    hotfixFastLaneSoftCap < 0 ||
    !Number.isFinite(lruAutoFoldDays) ||
    lruAutoFoldDays <= 0
  ) {
    throw new Error("포트폴리오 codingPolicy 숫자 정책 값이 유효하지 않습니다.");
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
      activeFeatureSoftCap,
      hotfixFastLaneSoftCap,
      totalSoftCap: activeFeatureSoftCap + hotfixFastLaneSoftCap,
      lruAutoFoldDays,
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
    // live-exposed / local-runtime은 커밋 휴면 일수와 무관하게 보안 경보 숨김·LRU 접기 영구 금지
    const lruFolded = !isProtectedTier && meta.suppressSecurityAlerts && dormantDays !== null && dormantDays > lruAutoFoldDays;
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
  if (typeof auto?.rrule === "string" && auto.rrule.trim().length > 0) {
    return "scheduled";
  }
  return "once";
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
 * 타임스탬프(숫자 epoch ms 또는 ISO 문자열)를 epoch ms로 변환한다.
 * @param {unknown} value
 * @returns {number | null}
 */
function toEpochMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/**
 * 타임스탬프를 ISO 문자열로 정규화한다.
 * @param {unknown} value
 * @returns {string | null}
 */
function toIsoStringOrNull(value) {
  const ms = toEpochMs(value);
  return ms !== null ? new Date(ms).toISOString() : null;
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
 *   now?: Date | number | (() => Date | number),
 * }} [deps]
 */
export function collectFleetDigest(options = {}, deps = {}) {
  const runCommand = deps.runCommand || defaultRunCommand;
  const nowMs = resolveNowMs(options.now ?? deps.now);
  const nowDate = new Date(nowMs);
  const redact = options.redact !== false;
  const offline = Boolean(options.offline);
  const orcaBin = options.orcaBin || process.env.ORCA_CLI_COMMAND || "orca";
  const ghBin = options.ghBin || "gh";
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

  /** @type {Array<{ source: string, target?: string, reason: string }>} */
  const unknownSources = [];
  /** @type {Array<{ severity: "critical" | "high" | "warn", code: string, target: string, message: string }>} */
  const alerts = [];
  /** @type {Array<{ severity: "advisory", code: string, target: string, message: string }>} */
  const advisories = [];

  // 1. 포트폴리오 로드
  let portfolioConfig = null;
  try {
    portfolioConfig = loadPortfolioConfig({ portfolioPath: options.portfolioPath });
  } catch (err) {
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

  // 2. 하트비트 영수증 평가
  const heartbeats = evaluateHeartbeats({
    heartbeatsDir: options.heartbeatsDir,
    expectedJobs: options.expectedJobs,
    homeDir: options.homeDir,
    now: nowMs,
  });
  for (const hbErr of heartbeats.errors) {
    unknownSources.push({ source: "heartbeats", reason: hbErr });
  }

  /** @type {Map<string, any>} */
  const hbByJobId = new Map();
  /** @type {Map<string, any>} */
  const hbByAutomationId = new Map();
  for (const job of heartbeats.jobs) {
    hbByJobId.set(job.jobId, job);
    const linkedAutoId = job.receipt?.automationId;
    if (typeof linkedAutoId === "string" && linkedAutoId.trim()) {
      hbByAutomationId.set(linkedAutoId.trim(), job);
    }
  }

  // 3. Orca 자동화 목록 및 실행 이력(페이지네이션) 조회
  /** @type {Array<Record<string, any>>} */
  let automationsRaw = [];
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
    } else if (Array.isArray(parsedList.data)) {
      automationsRaw = parsedList.data;
    } else if (Array.isArray(parsedList.data?.automations)) {
      automationsRaw = parsedList.data.automations;
    } else {
      unknownSources.push({
        source: "orca.automations.list",
        reason: "automations 배열 필드를 찾을 수 없습니다.",
      });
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
    const nextCursor =
      typeof parsedRuns.data?.nextCursor === "string" && parsedRuns.data.nextCursor.trim()
        ? parsedRuns.data.nextCursor.trim()
        : null;
    if (!nextCursor || pageRuns.length === 0 || seenRunCursors.has(nextCursor)) {
      break;
    }
    seenRunCursors.add(nextCursor);
    runCursor = nextCursor;
  }

  /** @type {Map<string, Record<string, any>>} */
  const latestRunByAutoId = new Map();
  for (const run of allRuns) {
    const autoId = typeof run?.automationId === "string" ? run.automationId : null;
    if (!autoId) continue;
    const prev = latestRunByAutoId.get(autoId);
    const curTs = toEpochMs(run.startedAt ?? run.createdAt ?? run.scheduledFor) ?? 0;
    const prevTs = prev ? toEpochMs(prev.startedAt ?? prev.createdAt ?? prev.scheduledFor) ?? 0 : -1;
    if (!prev || curTs > prevTs) {
      latestRunByAutoId.set(autoId, run);
    }
  }

  /** @type {Set<string>} */
  const matchedHeartbeatIds = new Set();
  const categorized = {
    scheduled: [],
    event: [],
    once: [],
  };

  for (const auto of automationsRaw) {
    const autoId = String(auto?.id ?? "");
    const autoName = String(auto?.name ?? autoId);
    const isEnabled = auto?.enabled !== false;
    const category = classifyAutomationCategory(auto);
    const latestRun = latestRunByAutoId.get(autoId) || null;

    // 하트비트 조인
    let matchedHb = hbByAutomationId.get(autoId) || null;
    if (!matchedHb) {
      for (const candidateKey of extractAutomationHeartbeatKeys(auto)) {
        if (hbByJobId.has(candidateKey)) {
          matchedHb = hbByJobId.get(candidateKey);
          break;
        }
      }
    }
    if (matchedHb) {
      matchedHeartbeatIds.add(matchedHb.jobId);
    }

    const rawRunStatus = latestRun ? String(latestRun.status ?? "unknown").toLowerCase() : "never_run";
    const precheck = latestRun?.precheckResult ?? null;
    const precheckTimedOut = Boolean(precheck?.timedOut);
    const precheckHasError =
      Boolean(precheck?.error) ||
      (typeof precheck?.exitCode === "number" && precheck.exitCode !== 0 && precheck.exitCode !== 1);

    let effectiveStatus = rawRunStatus.toUpperCase();
    let falseGreenDetected = false;
    let statusReason = null;

    // 거짓 초록(False Green) 방지: Orca run은 completed여도 영수증이 failed 또는 exitCode !== 0이면 FAILED 강등
    const hbFailed =
      matchedHb &&
      (matchedHb.evalStatus === "failed" ||
        (matchedHb.receipt && matchedHb.receipt.exitCode !== 0));

    if (hbFailed) {
      effectiveStatus = "FAILED";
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
    } else if (matchedHb && matchedHb.evalStatus === "stale") {
      effectiveStatus = "STALE";
      statusReason = `영수증(${matchedHb.jobId}) SLA 지연: ${matchedHb.reason}`;
      alerts.push({
        severity: "high",
        code: "HEARTBEAT_STALE",
        target: autoName,
        message: statusReason,
      });
    } else if (matchedHb && matchedHb.evalStatus === "missing") {
      effectiveStatus = "MISSING";
      statusReason = `영수증(${matchedHb.jobId}) 미존재`;
      alerts.push({
        severity: "critical",
        code: "HEARTBEAT_MISSING",
        target: autoName,
        message: statusReason,
      });
    } else if (rawRunStatus === "completed") {
      effectiveStatus = "OK";
    } else if (rawRunStatus === "skipped_precheck") {
      effectiveStatus = "SKIPPED_PRECHECK";
    }

    // 프롬프트 및 출력 스냅샷 원문은 절대 저장하지 않고 안전 메타데이터만 보관
    const record = {
      id: autoId,
      name: autoName,
      category,
      enabled: isEnabled,
      rrule: typeof auto?.rrule === "string" ? auto.rrule : null,
      latestRunId: latestRun?.id ?? null,
      latestRunAt: toIsoStringOrNull(latestRun?.startedAt ?? latestRun?.createdAt ?? latestRun?.scheduledFor),
      runStatus: rawRunStatus,
      effectiveStatus,
      falseGreenDetected,
      heartbeatJobId: matchedHb?.jobId ?? null,
      heartbeatStatus: matchedHb?.evalStatus ?? null,
      precheckTimedOut,
      precheckHasError,
      reason: statusReason,
    };
    categorized[category].push(record);
  }

  // 자동화에 직접 매칭되지 않은 단독 하트비트(OS 크론, expectedJobs 등) 경보 반영
  for (const hb of heartbeats.jobs) {
    if (matchedHeartbeatIds.has(hb.jobId)) continue;
    if (hb.evalStatus === "failed") {
      alerts.push({
        severity: "critical",
        code: "HEARTBEAT_FAILED",
        target: hb.jobId,
        message: `영수증(${hb.jobId}) 실패: ${hb.reason || "failed"}`,
      });
    } else if (hb.evalStatus === "stale") {
      alerts.push({
        severity: "high",
        code: "HEARTBEAT_STALE",
        target: hb.jobId,
        message: `영수증(${hb.jobId}) SLA 지연: ${hb.reason || "stale"}`,
      });
    } else if (hb.evalStatus === "missing") {
      alerts.push({
        severity: "critical",
        code: "HEARTBEAT_MISSING",
        target: hb.jobId,
        message: `필수 영수증(${hb.jobId}) 미존재`,
      });
    }
  }

  // 4. 전 봇 판단 대기(Needs you) 집계 및 uid 중복 제거 (본문/프롬프트 저장 금지)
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
        for (const b of botArray) {
          if (b && typeof b.name === "string" && b.name.trim()) {
            bots.push({
              id: String(b.id ?? ""),
              name: b.name.trim(),
              paused: Boolean(b.paused),
            });
          }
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
        if (!item || typeof item !== "object") continue;
        const uid =
          typeof item.uid === "string" && item.uid.trim()
            ? item.uid.trim()
            : `${bot.name}#${String(item.number ?? item.id ?? "unknown")}`;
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

      const nextCursor =
        typeof parsedItems.data?.nextCursor === "string" && parsedItems.data.nextCursor.trim()
          ? parsedItems.data.nextCursor.trim()
          : null;
      if (!nextCursor || items.length === 0 || seenItemCursors.has(nextCursor)) {
        break;
      }
      seenItemCursors.add(nextCursor);
      itemCursor = nextCursor;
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

  // 5. GitHub 열린 이슈/PR 및 Live-Exposed 보안 PR 요약 (--offline 시 unknown)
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
    const targetGithubRepos = Array.isArray(options.githubRepos)
      ? [...new Set(options.githubRepos.map((r) => String(r).trim().toLowerCase()).filter(Boolean))]
      : [
          ...new Set([
            ...(portfolioConfig.exposure["live-exposed"]?.repos ?? []),
            ...(portfolioConfig.exposure["local-runtime"]?.repos ?? []),
          ]),
        ];

    /** @type {Array<Record<string, any>>} */
    const repoSummaries = [];
    /** @type {Array<Record<string, any>>} */
    const liveExposedSecurityPrs = [];
    let totalOpenPrs = 0;
    let totalOpenIssues = 0;
    let totalSecurityPrs = 0;
    let ghFailures = 0;

    for (const repo of targetGithubRepos) {
      const prRes = runCommand(ghBin, [
        "pr",
        "list",
        "-R",
        repo,
        "--state",
        "open",
        "--limit",
        "100",
        "--json",
        "number,title,author,labels,createdAt,updatedAt,isDraft",
      ]);

      let prs = null;
      if (!prRes.ok) {
        ghFailures += 1;
        unknownSources.push({
          source: "gh.pr.list",
          target: repo,
          reason: prRes.error || "gh pr list 실패",
        });
      } else {
        try {
          const parsedPrs = JSON.parse(prRes.stdout || "[]");
          if (Array.isArray(parsedPrs)) {
            prs = parsedPrs;
          } else {
            ghFailures += 1;
            unknownSources.push({
              source: "gh.pr.list",
              target: repo,
              reason: "gh pr list 결과가 배열이 아닙니다.",
            });
          }
        } catch (err) {
          ghFailures += 1;
          unknownSources.push({
            source: "gh.pr.list",
            target: repo,
            reason: `gh pr list JSON 파싱 실패: ${err instanceof Error ? err.message : String(err)}`,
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
        "100",
        "--json",
        "number,title,labels,createdAt,updatedAt",
      ]);

      let issues = null;
      if (!issueRes.ok) {
        ghFailures += 1;
        unknownSources.push({
          source: "gh.issue.list",
          target: repo,
          reason: issueRes.error || "gh issue list 실패",
        });
      } else {
        try {
          const parsedIssues = JSON.parse(issueRes.stdout || "[]");
          if (Array.isArray(parsedIssues)) {
            issues = parsedIssues;
          } else {
            ghFailures += 1;
            unknownSources.push({
              source: "gh.issue.list",
              target: repo,
              reason: "gh issue list 결과가 배열이 아닙니다.",
            });
          }
        } catch (err) {
          ghFailures += 1;
          unknownSources.push({
            source: "gh.issue.list",
            target: repo,
            reason: `gh issue list JSON 파싱 실패: ${err instanceof Error ? err.message : String(err)}`,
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
      status: ghFailures === 0 ? "ok" : "partial",
      offline: false,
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
    `- 영수증 총 ${hc.total}건 (정상 ${hc.ok} · 스킵 ${hc.skipped} · 실패 ${hc.failed} · 지연 ${hc.stale} · 누락 ${hc.missing})`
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
 * 저장소 명시 강제 실시간 0-토큰 프로젝트 브리핑을 생성한다 (`brief` 서브커맨드 코어).
 * - `--repo` 미지정 시 절대 기본 폴백하지 않고 `exitCode: 2`, `errorCode: "explicit_repo_required"`를 반환한다.
 * - `docs/STATE.md` 또는 `STATE.md`의 마지막 커밋 대비 HEAD 차이가 3커밋 초과이면 `stateWatermark: "STALE"`을 반환한다.
 *
 * @param {{
 *   repo?: string,
 *   repoPath?: string,
 *   offline?: boolean,
 *   redact?: boolean,
 *   gitBin?: string,
 *   ghBin?: string,
 *   portfolioPath?: string,
 *   topN?: number,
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

  // project-registry.mjs로 저장소 정규 키·기본 경로 해석 (명시 강제)
  const resolved = resolveProjectContext(
    { repo: rawRepo },
    { requireExplicitProject: true, allowDynamicScan: false }
  );
  if (!resolved.ok) {
    return {
      ok: false,
      exitCode: 2,
      errorCode: "invalid_repo",
      error: resolved.error || "저장소 식별자를 해석할 수 없습니다.",
    };
  }

  const targetRepoPath = options.repoPath
    ? path.resolve(options.repoPath)
    : resolved.repoPath
      ? path.resolve(resolved.repoPath)
      : null;

  // 포트폴리오 노출 계층 조회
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
  } catch {
    // 포트폴리오 조회 불가 시 보수적으로 securityVisible=true 유지
  }

  // 로컬 Git 상태 및 STATE.md 드리프트 워터마크 검사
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
        gitSummary.dirtyFilesCount = statusRes.ok
          ? statusRes.stdout
              .split(/\r?\n/)
              .map((l) => l.trimEnd())
              .filter(Boolean).length
          : null;
        gitSummary.recentCommits = logRes.ok
          ? logRes.stdout
              .split(/\r?\n/)
              .map((l) => l.trim())
              .filter(Boolean)
          : [];

        // docs/STATE.md 우선, 없으면 STATE.md 확인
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
          const stateCommit = stateCommitRes.ok ? stateCommitRes.stdout.trim() : "";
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
            }
          }
        }
      } else {
        gitSummary.error = branchRes.error || headRes.error || "Git 저장소 조회 실패";
      }

      // .project-atlas 연계 (<= 2KB, hardGate 최우선)
      const atlasDir = path.join(targetRepoPath, ".project-atlas");
      if (existsSync(path.join(atlasDir, "meta.json"))) {
        try {
          const slice = queryAtlas(atlasDir, {
            maxBytes: DEFAULT_QUERY_MAX_BYTES,
            compact: true,
          });
          const serializedBytes = Buffer.byteLength(JSON.stringify(slice), "utf8");
          atlasSummary = {
            available: true,
            projectId: slice.projectId,
            basis: slice.basis,
            bytes: serializedBytes,
            truncated: slice.truncated,
            hardGateNodes: (slice.nodes ?? []).filter((n) => n.hardGate),
            nodes: slice.nodes ?? [],
            decisions: slice.decisions ?? [],
          };
        } catch (err) {
          atlasSummary = {
            available: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }
    } else {
      gitSummary.error = "저장소 경로가 심볼릭 링크이거나 디렉터리가 아닙니다.";
    }
  } else {
    gitSummary.error = targetRepoPath
      ? `로컬 저장소 경로가 존재하지 않습니다: ${targetRepoPath}`
      : "등록된 로컬 저장소 경로가 없습니다(--repo-path로 지정 가능).";
  }

  // GitHub 열린 PR/이슈 요약 (오프라인 시 unknown)
  /** @type {Record<string, any>} */
  let githubSummary;
  const isRemoteGithubRepo =
    resolved.canonicalRepoKey.includes("/") && !resolved.canonicalRepoKey.startsWith("local/");

  if (offline || !isRemoteGithubRepo) {
    githubSummary = {
      status: "unknown",
      offline,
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
      "100",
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
      "100",
      "--json",
      "number,title,labels,createdAt",
    ]);

    let prs = null;
    let issues = null;
    const ghErrors = [];

    if (prRes.ok) {
      try {
        const parsed = JSON.parse(prRes.stdout || "[]");
        if (Array.isArray(parsed)) prs = parsed;
        else ghErrors.push("gh pr list 응답 형식 오류");
      } catch (err) {
        ghErrors.push(`gh pr list 파싱 실패: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      ghErrors.push(`gh pr list 실패: ${prRes.error || "unknown"}`);
    }

    if (issueRes.ok) {
      try {
        const parsed = JSON.parse(issueRes.stdout || "[]");
        if (Array.isArray(parsed)) issues = parsed;
        else ghErrors.push("gh issue list 응답 형식 오류");
      } catch (err) {
        ghErrors.push(`gh issue list 파싱 실패: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      ghErrors.push(`gh issue list 실패: ${issueRes.error || "unknown"}`);
    }

    const secPrs = Array.isArray(prs) ? prs.filter(isSecurityPr) : [];
    githubSummary = {
      status: ghErrors.length === 0 ? "ok" : "unknown",
      offline: false,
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

  const rawBrief = {
    ok: true,
    exitCode: 0,
    schemaVersion: SCHEMA_VERSION,
    generatedAt: new Date(nowMs).toISOString(),
    redacted: redact,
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

  if (!brief.ok) {
    return `# 프로젝트 브리핑 오류\n\n- 오류(${safe(brief.errorCode)}): ${safe(brief.error)}\n`;
  }

  const lines = [
    `# 프로젝트 브리핑: ${safe(brief.project.canonicalRepoKey)}`,
    "",
    `- 노출 계층: ${brief.project.exposure} (보안 경보 노출=${brief.project.securityVisible ? "유지" : "접힘"}) | 경로: ${safe(brief.project.repoPath ?? "미지정")}`,
  ];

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
    lines.push(
      `- .project-atlas: ${safe(brief.atlas.projectId)} (${brief.atlas.bytes}B, Hard Gate ${brief.atlas.hardGateNodes.length}개)`
    );
    for (const hg of brief.atlas.hardGateNodes) {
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
 * - `2`: 소스 조회 실패·파싱 오류 등 불완전 검사(Fail-Closed — 절대 `0` 반환 금지)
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
    summary = `정상: 자동화·영수증·전 봇 관제 경보 0건이며 전체 소스를 완전 조회했습니다.`;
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
  heartbeat  write --job <id> --exit-code <n> --sla-hours <h> [--fail-count <n>] [--status ok|failed|skipped] [--summary <text>] [--source <text>] [--automation-id <id>] [--heartbeats-dir <dir>] [--compact]
  heartbeat  check [--expected-jobs <csv>] [--heartbeats-dir <dir>] [--compact]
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
    bool: ["--compact", "-h", "--help"],
  },
  "heartbeat:check": {
    value: ["--expected-jobs", "--heartbeats-dir"],
    bool: ["--compact", "-h", "--help"],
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
 * @param {Parameters<typeof collectFleetDigest>[1] & { homeDir?: string }} [deps]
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
      sub === "heartbeat"
        ? `알 수 없는 heartbeat 하위 명령입니다('${subAction}'): 'heartbeat write' 또는 'heartbeat check'를 사용하세요.`
        : `알 수 없는 하위 명령입니다: ${sub}\n\n${HELP_TEXT.trimEnd()}`
    );
    return 2;
  }

  let flags;
  try {
    flags = parseFlags(rest, spec);
  } catch (err) {
    errOut(err instanceof Error ? err.message : String(err));
    return 2;
  }

  if (flags.has("-h") || flags.has("--help")) {
    out(HELP_TEXT.trimEnd());
    return 0;
  }

  const compact = flags.has("--compact");

  try {
    if (sub === "heartbeat") {
      if (subAction === "write") {
        const job = flags.last("--job");
        if (!job) {
          throw new Error("heartbeat write 필수 옵션 누락: --job <id>");
        }
        const exitCodeRaw = flags.last("--exit-code");
        const slaHoursRaw = flags.last("--sla-hours");
        const failCountRaw = flags.last("--fail-count");
        const res = writeHeartbeatReceipt({
          jobId: job,
          exitCode: exitCodeRaw !== undefined ? Number(exitCodeRaw) : 0,
          slaHours: slaHoursRaw !== undefined ? Number(slaHoursRaw) : 24,
          failCount: failCountRaw !== undefined ? Number(failCountRaw) : 0,
          status: /** @type {any} */ (flags.last("--status")),
          summary: flags.last("--summary", ""),
          source: flags.last("--source", "cli"),
          automationId: flags.last("--automation-id"),
          timestamp: flags.last("--timestamp"),
          heartbeatsDir: flags.last("--heartbeats-dir"),
          homeDir: deps.homeDir,
          now: deps.now,
        });
        out(formatJson(res, compact));
        return 0;
      }

      if (subAction === "check") {
        const res = evaluateHeartbeats({
          expectedJobs: flags.listCsv("--expected-jobs"),
          heartbeatsDir: flags.last("--heartbeats-dir"),
          homeDir: deps.homeDir,
          now: deps.now,
        });
        out(formatJson(res, compact));
        if (res.errors.length > 0) return 2;
        return res.hasAlerts ? 1 : 0;
      }
    }

    if (sub === "digest") {
      const format = (flags.last("--format", "json") || "json").toLowerCase();
      if (format !== "json" && format !== "md") {
        throw new Error(`유효하지 않은 --format 값입니다(json|md): '${format}'`);
      }
      const redact = !flags.has("--no-redact");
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
        throw new Error(`유효하지 않은 --format 값입니다(json|md): '${format}'`);
      }
      const redact = !flags.has("--no-redact");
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
        throw new Error(`유효하지 않은 --format 값입니다(md|json): '${format}'`);
      }
      const redact = !flags.has("--no-redact");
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
    errOut(
      formatJson(
        {
          ok: false,
          error: err instanceof Error ? err.message : String(err),
          code: /** @type {any} */ (err)?.code ?? "RUNTIME_ERROR",
        },
        compact
      )
    );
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
