#!/usr/bin/env node
/**
 * gon-stock03 평일 15:40 장후 시세·마스터 동기화 및 장후 마감 지표 기록 결정론적 실행 헬퍼 (post-close-sync.mjs).
 *
 * 설계 목적 (Opus 5.5 × Astra 6.2 교차 검증 및 krdn/gon-stock03#416 반영):
 * - Orca `--precheck`는 타임아웃·비정상 종료 시 조용히 스킵(`skipped_precheck`)되므로 러너로 사용하지 않고
 *   `krx-trading-day` 휴장일 판정만 맡긴다(필요 시 `--check-krx-day` 옵션으로 내부 KRX 휴장일 가드도 병행 가능).
 * - 대신 에이전트(`gon-stock03-ops`)가 여러 턴에 걸쳐 `curl`·`kis/check`·`sync`·폴링·`morning/close`를 반복하지 않도록
 *   전체 HTTP 시퀀스를 단일 결정론 스크립트 1회 호출로 압축한다.
 * - `POST /api/data/sync` 성공(`succeeded`) 직후 당일(KST) `GET /api/morning`을 조회해
 *   `report !== null && (close === null || close.hold == null)`이고 `closeWarning?.canClose !== false`인 경우에만
 *   `POST /api/morning/close`를 정확히 1회 호출한다.
 * - 수동 기동 서버(4304)가 닫혀 있는 `4304_DOWN` 단발 발생 시에는 총괄(`dev-orchestrator`)의 고비용 세션을
 *   깨우지 않고 연속 2거래일 이상 `4304_DOWN`이거나 실제 동기화·장후 마감 실패일 때만 에스컬레이션 플래그를 켠다.
 * - 보안·안전 불변식:
 *   1) 계좌번호·잔고 금액·토큰·비밀값은 절대 출력이나 상태 파일에 저장하지 않는다(오류 문구 포함 마스킹).
 *   2) 주문 승인(`/api/morning/approve`), 주문 발주, 이월 감시 기동, 전략 무장(`/api/autopilot/arm`) 경로는 절대 호출하지 않는다.
 */

import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, realpathSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { evaluateKrxTradingDayPrecheck } from "./automation-precheck.mjs";

export const DEFAULT_BASE_URL = "http://127.0.0.1:4304";
export const DEFAULT_STATE_FILE = path.join(
  os.homedir(),
  ".orca/bots/gon-stock03-ops/memory/post-close-sync-state.json"
);
export const SCOPE_NOTICE = "우선 범위 수집 기준(범위 밖 미검증)";
export const DEFAULT_SYNC_LIMIT = 35;
export const DEFAULT_MAX_WAIT_MS = 180_000;
export const MIN_MAX_WAIT_MS = 1_000;
export const MAX_MAX_WAIT_MS = 1_800_000;
export const DEFAULT_MORNING_TIMEOUT_MS = 60_000;
export const MAX_RESPONSE_BYTES = 1024 * 1024;
export const MAX_STATE_RESPONSE_BYTES = 16 * 1024 * 1024;
export const POLL_REQUEST_MAX_TIMEOUT_MS = 8_000;
export const FINAL_POLL_MIN_TIMEOUT_MS = 250;

/**
 * 루프 내 폴링 HTTP 요청의 `timeoutMs`를 `[1, min(8000, remainingBeforePoll)]`로 클램핑한다.
 * @param {number} remainingBeforePoll
 * @returns {number}
 */
export function computePollTimeoutMs(remainingBeforePoll) {
  if (typeof remainingBeforePoll !== "number" || !Number.isFinite(remainingBeforePoll)) {
    return POLL_REQUEST_MAX_TIMEOUT_MS;
  }
  return Math.max(1, Math.min(POLL_REQUEST_MAX_TIMEOUT_MS, Math.floor(remainingBeforePoll)));
}

/**
 * 클램핑 sleep 직후 최종 1회 확인 폴링의 `timeoutMs`를 합리적 짧은 상한으로 계산한다.
 * @param {number} pollIntervalMs
 * @param {number} [maxWaitMs]
 * @returns {number}
 */
export function computeFinalPollTimeoutMs(pollIntervalMs, maxWaitMs = MAX_MAX_WAIT_MS) {
  const interval =
    typeof pollIntervalMs === "number" && Number.isFinite(pollIntervalMs) && pollIntervalMs > 0
      ? pollIntervalMs
      : 2000;
  const waitCap =
    typeof maxWaitMs === "number" && Number.isFinite(maxWaitMs) && maxWaitMs > 0
      ? maxWaitMs
      : POLL_REQUEST_MAX_TIMEOUT_MS;
  return Math.min(POLL_REQUEST_MAX_TIMEOUT_MS, waitCap, Math.max(FINAL_POLL_MIN_TIMEOUT_MS, interval));
}

const MAX_REASON_LENGTH = 300;
const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const KNOWN_TOKEN_RE =
  /\b(?:gh[po]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|sk-(?:ant-)?[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{12,}|xox[baprs]-[A-Za-z0-9-]{8,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]*)?)\b/g;
const URL_USERINFO_RE = /(https?:\/\/)([^/\s:@]+):([^/\s@]+)@/gi;
const URL_SECRET_PARAM_RE =
  /([?&](?:token|secret|key|api_?key|app_?key|app_?secret|access_?token|password|cano|account)=)([^&\s#]+)/gi;
const SECRET_KV_RE =
  /(["']?)\b(app_?key|app_?secret|api_?key|access_?token|refresh_?token|auth(?:orization)?|secret|token|password|passwd|cookie|set-cookie|cano|acnt_prdt_cd|account_?no|account)\b\1(\s*[:=]\s*["']?)([^"'\s,;}\]]+)/gi;
const KIS_ACCOUNT_RE = /\b\d{8}-\d{2}\b/g;
const KR_ACCOUNT_RE = /(계좌(?:번호)?\s*[:=]?\s*)(\d{6,14}(?:-\d{2})?)/g;

/**
 * 오류·로그 문자열에서 토큰·API 키·계좌번호 등 민감 정보를 마스킹하고 단일 행으로 정제한다.
 * @param {unknown} raw
 * @returns {string}
 */
export function sanitizeErrorText(raw) {
  const text = raw instanceof Error ? raw.message : String(raw ?? "");
  let cleaned = text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  if (!cleaned) return "";
  cleaned = cleaned
    .replace(URL_USERINFO_RE, "$1[REDACTED]:[REDACTED]@")
    .replace(URL_SECRET_PARAM_RE, "$1[REDACTED]")
    .replace(BEARER_RE, "$1 [REDACTED]")
    .replace(KNOWN_TOKEN_RE, "[REDACTED]")
    .replace(SECRET_KV_RE, "$1$2$1$3[REDACTED]")
    .replace(KIS_ACCOUNT_RE, "[REDACTED]")
    .replace(KR_ACCOUNT_RE, "$1[REDACTED]");
  if (cleaned.length > MAX_REASON_LENGTH) {
    return `${cleaned.slice(0, MAX_REASON_LENGTH)}...`;
  }
  return cleaned;
}

/**
 * 상태·오류 코드를 안전한 식별자 범위로 정제한다.
 * @param {unknown} raw
 * @param {string} fallback
 * @returns {string}
 */
function sanitizeReasonCode(raw, fallback) {
  if (typeof raw !== "string") return fallback;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || !/^[A-Za-z0-9._-]+$/.test(trimmed)) {
    return fallback;
  }
  return trimmed;
}

/**
 * 리포트 ID가 `gon-stock03` `idInput` 계약(1~80자 비공백 문자열)에 부합하는지 검증한다.
 * @param {unknown} rawId
 * @returns {string | null}
 */
function validateReportId(rawId) {
  if (typeof rawId !== "string") return null;
  const trimmed = rawId.trim();
  if (!trimmed || trimmed.length > 80 || /[\s\r\n\0]/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * 예외가 요청 타임아웃/중단(Abort/Timeout)에 의한 것인지 판별한다.
 * @param {unknown} err
 * @returns {boolean}
 */
function isTimeoutError(err) {
  if (!err || typeof err !== "object") return false;
  const e = /** @type {{ name?: unknown, code?: unknown, message?: unknown }} */ (err);
  if (e.name === "TimeoutError" || e.name === "AbortError" || e.code === "ETIMEDOUT" || e.code === "ABORT_ERR") {
    return true;
  }
  return typeof e.message === "string" && /\b(?:timeout|timed out|aborted)\b/i.test(e.message);
}

/**
 * KST 기준 오늘 날짜(`YYYY-MM-DD`)를 반환한다.
 * @param {Date} [now]
 */
function getKstDate(now = new Date()) {
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return kst.toISOString().slice(0, 10);
}

/**
 * 연속 `4304_DOWN` 거래일 상태를 갱신하고 연속 일수를 반환한다(비밀값 미포함).
 * @param {string} stateFile
 * @param {string} isoDate
 * @param {boolean} isDown
 */
export function updateDownStreakState(stateFile, isoDate, isDown) {
  /** @type {{ downDates: string[], lastHealthyDate: string | null }} */
  let state = { downDates: [], lastHealthyDate: null };
  try {
    if (existsSync(stateFile)) {
      const parsed = JSON.parse(readFileSync(stateFile, "utf8"));
      if (Array.isArray(parsed?.downDates)) {
        state.downDates = parsed.downDates.filter((d) => typeof d === "string").slice(-10);
      }
      if (typeof parsed?.lastHealthyDate === "string") {
        state.lastHealthyDate = parsed.lastHealthyDate;
      }
    }
  } catch {
    // 상태 파일 손상 시 초기화
  }

  if (isDown) {
    if (!state.downDates.includes(isoDate)) {
      state.downDates.push(isoDate);
      state.downDates.sort();
      state.downDates = state.downDates.slice(-10);
    }
  } else {
    state.downDates = [];
    state.lastHealthyDate = isoDate;
  }

  try {
    const dir = path.dirname(stateFile);
    mkdirSync(dir, { recursive: true });
    const tmpFile = `${stateFile}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmpFile, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    renameSync(tmpFile, stateFile);
  } catch {
    // 파일 기록 실패 시에도 동기화 보고는 계속 진행
  }

  return state.downDates.length;
}

/**
 * 응답 본문을 지정된 바이트 상한(`maxBytes`) 안에서 안전하게 읽는다.
 * 상한을 초과하면 스트림을 즉시 취소하고 `RESPONSE_TOO_LARGE` 오류를 발생시킨다.
 * @param {Response} res
 * @param {number} maxBytes
 * @returns {Promise<string>}
 */
async function readLimitedResponseText(res, maxBytes) {
  const contentLengthHeader = res.headers?.get?.("content-length");
  if (contentLengthHeader != null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await res.body?.cancel?.().catch(() => {});
      const err = new Error(`응답 본문 크기 상한(${maxBytes}B) 초과`);
      err.code = "RESPONSE_TOO_LARGE";
      throw err;
    }
  }
  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = value instanceof Uint8Array ? value : Buffer.from(value);
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        const err = new Error(`응답 본문 크기 상한(${maxBytes}B) 초과`);
        err.code = "RESPONSE_TOO_LARGE";
        throw err;
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks, totalBytes).toString("utf8");
  }
  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    const err = new Error(`응답 본문 크기 상한(${maxBytes}B) 초과`);
    err.code = "RESPONSE_TOO_LARGE";
    throw err;
  }
  return text;
}

/**
 * 타임아웃 및 응답 크기 상한이 적용된 JSON HTTP 요청을 수행한다.
 * @param {typeof fetch} fetchImpl
 * @param {string} url
 * @param {RequestInit & { timeoutMs?: number, maxBytes?: number }} [init]
 */
async function requestJson(fetchImpl, url, init = {}) {
  const { timeoutMs = 8000, maxBytes = MAX_RESPONSE_BYTES, ...rest } = init;
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  try {
    const res = await fetchImpl(url, { ...rest, signal: ctrl.signal });
    const text = await readLimitedResponseText(res, maxBytes);
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { httpOk: res.ok, httpStatus: res.status, body, rawText: text };
  } catch (err) {
    if (timedOut) {
      const timeoutErr = new Error(`요청 시간 초과(${timeoutMs}ms)`);
      timeoutErr.name = "TimeoutError";
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 당일 `GET /api/morning`을 조회해 `report !== null && (close === null || close.hold == null)`이고
 * `closeWarning?.canClose !== false`인 경우에만 `POST /api/morning/close`를 정확히 1회 호출한다.
 * 주문 승인(`/api/morning/approve`), 주문 발주, 전략 무장(`/api/autopilot/arm`)은 절대 호출하지 않는다.
 *
 * @param {{
 *   baseUrl: string,
 *   isoDate: string,
 *   workbenchHeaders: Record<string, string>,
 *   fetchImpl: typeof fetch,
 *   morningTimeoutMs?: number,
 *   maxResponseBytes?: number,
 * }} params
 */
export async function runMorningCloseCheck({
  baseUrl,
  isoDate,
  workbenchHeaders,
  fetchImpl,
  morningTimeoutMs = DEFAULT_MORNING_TIMEOUT_MS,
  maxResponseBytes = MAX_RESPONSE_BYTES,
}) {
  const morningUrl = /^\d{4}-\d{2}-\d{2}$/.test(isoDate)
    ? `${baseUrl}/api/morning?day=${encodeURIComponent(isoDate)}`
    : `${baseUrl}/api/morning`;

  // 1. 당일 GET /api/morning 조회
  let morningRes;
  try {
    morningRes = await requestJson(fetchImpl, morningUrl, {
      method: "GET",
      headers: { Accept: "application/json" },
      timeoutMs: morningTimeoutMs,
      maxBytes: maxResponseBytes,
    });
  } catch (err) {
    const timedOut = isTimeoutError(err);
    const isTooLarge = Boolean(err && typeof err === "object" && err.code === "RESPONSE_TOO_LARGE");
    return {
      ok: false,
      attempted: false,
      status: timedOut ? "morning_fetch_timeout" : "morning_fetch_error",
      httpStatus: null,
      reportId: null,
      reasonCode: timedOut ? "TIMEOUT" : isTooLarge ? "RESPONSE_TOO_LARGE" : "REQUEST_ERROR",
      reason: sanitizeErrorText(
        `GET /api/morning 조회 실패: ${err instanceof Error ? err.message : String(err)}`
      ),
    };
  }

  if (!morningRes.httpOk) {
    const errBody = morningRes.body && typeof morningRes.body === "object" ? morningRes.body : {};
    const reasonCode = sanitizeReasonCode(
      errBody.reasonCode ?? errBody.code,
      `HTTP_${morningRes.httpStatus}`
    );
    const errDetail = errBody.error ?? errBody.message ?? morningRes.rawText ?? `HTTP ${morningRes.httpStatus}`;
    return {
      ok: false,
      attempted: false,
      status: "morning_fetch_http_error",
      httpStatus: morningRes.httpStatus,
      reportId: null,
      reasonCode,
      reason: sanitizeErrorText(`GET /api/morning 비정상 응답(HTTP ${morningRes.httpStatus}): ${errDetail}`),
    };
  }

  if (!morningRes.body || typeof morningRes.body !== "object" || Array.isArray(morningRes.body)) {
    return {
      ok: false,
      attempted: false,
      status: "morning_fetch_invalid_body",
      httpStatus: morningRes.httpStatus,
      reportId: null,
      reasonCode: "INVALID_JSON",
      reason: "GET /api/morning 응답 본문이 유효한 JSON 객체가 아닙니다.",
    };
  }

  const { report, close, closeWarning } = morningRes.body;

  // 2. report === null이면 close를 호출하지 않고 누락 사유를 구조화 기록한다.
  if (report == null) {
    return {
      ok: true,
      attempted: false,
      status: "morning_report_missing",
      httpStatus: morningRes.httpStatus,
      reportId: null,
      reasonCode: "MORNING_REPORT_MISSING",
      reason: "당일 장전 리포트(report)가 없어 POST /api/morning/close를 호출하지 않았습니다.",
    };
  }

  const reportId = validateReportId(report?.id);

  // 2b. 조회된 리포트 일자(report.day)가 요청 일자(isoDate)와 다르면 안전 스킵한다.
  if (typeof report.day === "string" && report.day.trim() && report.day.trim() !== isoDate) {
    return {
      ok: true,
      attempted: false,
      status: "morning_report_date_mismatch",
      httpStatus: morningRes.httpStatus,
      reportId,
      reasonCode: "REPORT_DATE_MISMATCH",
      reason: sanitizeErrorText(
        `조회된 리포트 일자(${report.day})가 요청 일자(${isoDate})와 달라 POST /api/morning/close를 생략했습니다.`
      ),
    };
  }

  // 3. close 키가 누락되었거나 비정상 타입이면 무작정 마감 호출하지 않고 실패로 기록한다.
  if (close === undefined) {
    return {
      ok: false,
      attempted: false,
      status: "morning_fetch_invalid_body",
      httpStatus: morningRes.httpStatus,
      reportId,
      reasonCode: "MISSING_CLOSE_FIELD",
      reason: "GET /api/morning 응답에 close 필드가 누락되어 마감 호출을 생략했습니다.",
    };
  }
  if (close !== null && (typeof close !== "object" || Array.isArray(close))) {
    return {
      ok: false,
      attempted: false,
      status: "morning_fetch_invalid_body",
      httpStatus: morningRes.httpStatus,
      reportId,
      reasonCode: "INVALID_CLOSE_FIELD",
      reason: "GET /api/morning 응답의 close 필드 형식이 올바르지 않습니다.",
    };
  }

  // 4. 이미 완성된 마감(close !== null && close.hold != null)이면 중복 호출하지 않는다(멱등 already_closed).
  //    반면 close.hold == null(미완성 마감)은 서버(server/http.ts·store.ts) 정책과 동일하게 재마감을 허용한다.
  if (close !== null && close.hold !== null && close.hold !== undefined) {
    return {
      ok: true,
      attempted: false,
      status: "already_closed",
      httpStatus: morningRes.httpStatus,
      reportId,
      reasonCode: "ALREADY_CLOSED",
      reason: "당일 장후 마감(close)이 이미 기록되어 있어 중복 호출을 생략했습니다.",
    };
  }

  // 5. closeWarning이 존재하고 canClose === false이면 무의미한 400 실패·반복 에스컬레이션을 막기 위해 사전 스킵한다.
  //    (미승인 관찰 리포트 등 closeWarning == null인 경우는 정상 진행)
  if (closeWarning && typeof closeWarning === "object" && closeWarning.canClose === false) {
    const blockedCode = sanitizeReasonCode(closeWarning.reasonCode, "CLOSE_BLOCKED");
    const blockedReason =
      Array.isArray(closeWarning.reasons) && closeWarning.reasons.length > 0
        ? closeWarning.reasons.filter((r) => typeof r === "string" && r.trim()).join(" / ")
        : `장후 마감 불가 조건(${blockedCode})으로 POST /api/morning/close를 생략했습니다.`;
    return {
      ok: true,
      attempted: false,
      status: "morning_close_blocked",
      httpStatus: morningRes.httpStatus,
      reportId,
      reasonCode: blockedCode,
      reason: sanitizeErrorText(blockedReason),
    };
  }

  if (!reportId) {
    return {
      ok: false,
      attempted: false,
      status: "morning_report_id_missing",
      httpStatus: morningRes.httpStatus,
      reportId: null,
      reasonCode: "MISSING_REPORT_ID",
      reason: "당일 장전 리포트의 유효한 id가 없어 POST /api/morning/close를 호출하지 않았습니다.",
    };
  }

  // 6. report !== null && (close === null || close.hold == null) → POST /api/morning/close 정확히 1회 호출
  let closeRes;
  try {
    closeRes = await requestJson(fetchImpl, `${baseUrl}/api/morning/close`, {
      method: "POST",
      headers: workbenchHeaders,
      body: JSON.stringify({ id: reportId }),
      timeoutMs: morningTimeoutMs,
      maxBytes: maxResponseBytes,
    });
  } catch (err) {
    const timedOut = isTimeoutError(err);
    const isTooLarge = Boolean(err && typeof err === "object" && err.code === "RESPONSE_TOO_LARGE");
    return {
      ok: false,
      attempted: true,
      status: timedOut ? "morning_close_timeout" : "morning_close_error",
      httpStatus: null,
      reportId,
      reasonCode: timedOut ? "TIMEOUT" : isTooLarge ? "RESPONSE_TOO_LARGE" : "REQUEST_ERROR",
      reason: sanitizeErrorText(
        `POST /api/morning/close 호출 실패: ${err instanceof Error ? err.message : String(err)}`
      ),
    };
  }

  if (!closeRes.httpOk) {
    const errBody = closeRes.body && typeof closeRes.body === "object" ? closeRes.body : {};
    const reasonCode = sanitizeReasonCode(
      errBody.reasonCode ?? errBody.code,
      `HTTP_${closeRes.httpStatus}`
    );
    const errDetail = errBody.error ?? errBody.message ?? closeRes.rawText ?? `HTTP ${closeRes.httpStatus}`;
    return {
      ok: false,
      attempted: true,
      status: "morning_close_http_error",
      httpStatus: closeRes.httpStatus,
      reportId,
      reasonCode,
      reason: sanitizeErrorText(
        `POST /api/morning/close 실패(HTTP ${closeRes.httpStatus}): ${errDetail}`
      ),
    };
  }

  return {
    ok: true,
    attempted: true,
    status: "closed",
    httpStatus: closeRes.httpStatus,
    reportId,
    reasonCode: null,
    reason: null,
  };
}

/**
 * 장후 시세·마스터 동기화 및 조건부 장후 마감 지표 기록 전체 시퀀스를 실행한다.
 *
 * 종료·오류 계약:
 * - `POST /api/data/sync` 성공(`succeeded`) 직후 당일 KST(`isoDate === todayKst`)에 한해 `GET /api/morning`을 조회해
 *   `report !== null && (close === null || close.hold == null)`이고 `closeWarning?.canClose !== false`이면
 *   `POST /api/morning/close`를 정확히 1회 호출한다.
 * - 당일 외 `--iso-date` 지정 시에는 `skipped_non_today`로 마감 호출을 생략한다.
 * - 기본 동기화 종목 상한은 `DEFAULT_SYNC_LIMIT = 35`, 기본 폴링 제한 시간은 `DEFAULT_MAX_WAIT_MS = 180_000`(3분)이다.
 * - 폴링 제한 시간(`maxWaitMs`) 초과 시 `SYNC_TIMEOUT`(`ok: false`, `timeoutScope: "client_polling_only"`, `serverSyncMayStillBeRunning: true`, `escalateToOrchestrator: true`, 종료 코드 `1`)으로 처리한다.
 *   이때 클라이언트 폴링 대기만 타임아웃되며 로컬 4304 서버의 비동기 동기화 작업은 중단되지 않고 서버 백그라운드에서 계속 진행 중일 수 있다.
 * - `data/sync`는 성공(`syncOk: true`)했으나 `GET /api/morning` 또는 `POST /api/morning/close`가 실패하면
 *   `ok: false`, `status: "MORNING_CLOSE_FAILED"`, `syncOk: true`, `syncStatus` 보존, `escalateToOrchestrator: true`를 반환하고
 *   CLI는 종료 코드 `1`로 종료한다.
 * - `report === null`(`morning_report_missing`), 완성 마감 존재(`already_closed`), `closeWarning.canClose === false`(`morning_close_blocked`),
 *   리포트 일자 불일치(`morning_report_date_mismatch`), 당일 외 일자(`skipped_non_today`)는 정상 스킵(`ok: true`, 종료 코드 `0`)으로 기록한다.
 *
 * @param {{
 *   baseUrl?: string,
 *   stateFile?: string,
 *   isoDate?: string,
 *   now?: Date,
 *   limit?: number,
 *   pollIntervalMs?: number,
 *   maxWaitMs?: number,
 *   morningTimeoutMs?: number,
 *   maxResponseBytes?: number,
 *   stateMaxResponseBytes?: number,
 *   checkKrxTradingDay?: boolean,
 *   calendarPath?: string,
 *   holidaysPath?: string,
 *   fetchImpl?: typeof fetch,
 *   nowMsImpl?: () => number,
 *   sleepImpl?: (ms: number) => Promise<void>,
 * }} [options]
 */
export async function runPostCloseSync(options = {}) {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const stateFile = options.stateFile ?? DEFAULT_STATE_FILE;
  const todayKst = getKstDate(options.now ?? new Date());
  const isoDate = options.isoDate ?? todayKst;
  const limit = options.limit ?? DEFAULT_SYNC_LIMIT;
  const pollIntervalMs = options.pollIntervalMs ?? 2000;
  const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  if (
    typeof maxWaitMs !== "number" ||
    !Number.isFinite(maxWaitMs) ||
    maxWaitMs < MIN_MAX_WAIT_MS ||
    maxWaitMs > MAX_MAX_WAIT_MS
  ) {
    const err = new Error(
      `maxWaitMs는 ${MIN_MAX_WAIT_MS}~${MAX_MAX_WAIT_MS}ms 범위의 유한한 양의 숫자여야 합니다.`
    );
    err.code = "INVALID_MAX_WAIT_MS";
    throw err;
  }
  const morningTimeoutMs = options.morningTimeoutMs ?? DEFAULT_MORNING_TIMEOUT_MS;
  const maxResponseBytes = options.maxResponseBytes ?? MAX_RESPONSE_BYTES;
  const stateMaxResponseBytes = options.stateMaxResponseBytes ?? MAX_STATE_RESPONSE_BYTES;
  const checkKrxTradingDay = Boolean(options.checkKrxTradingDay);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const nowMsImpl = typeof options.nowMsImpl === "function" ? options.nowMsImpl : Date.now;
  const sleepImpl =
    typeof options.sleepImpl === "function"
      ? options.sleepImpl
      : (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  // 0. (선택) KRX 휴장일·주말 내부 사전 가드 — 확정 비거래일이면 API 호출 없이 즉시 스킵
  if (checkKrxTradingDay) {
    const precheck = evaluateKrxTradingDayPrecheck({
      isoDate,
      calendarPath: options.calendarPath,
      holidaysPath: options.holidaysPath,
    });
    if (precheck.shouldSkip) {
      return {
        ok: true,
        status: "NON_TRADING_DAY",
        syncOk: true,
        syncStatus: "NON_TRADING_DAY",
        isoDate,
        escalateToOrchestrator: false,
        morningClose: {
          ok: true,
          attempted: false,
          status: "skipped_non_trading_day",
          httpStatus: null,
          reportId: null,
          reasonCode: "NON_TRADING_DAY",
          reason: precheck.reason,
        },
        scopeNotice: SCOPE_NOTICE,
        reason: precheck.reason,
      };
    }
  }

  // 1. 4304 상태 읽기 확인 (미기동 시 자동 기동·DB 직접 접근 절대 금지)
  //    GET /api/state는 전체 상태와 최대 1000건 이벤트를 포함해 1 MiB를 넘을 수 있으므로 별도 상한(기본 16 MiB)을 적용한다.
  let stateRes;
  try {
    stateRes = await requestJson(fetchImpl, `${baseUrl}/api/state`, {
      timeoutMs: 5000,
      maxBytes: stateMaxResponseBytes,
    });
  } catch (err) {
    if (err && typeof err === "object" && err.code === "RESPONSE_TOO_LARGE") {
      return {
        ok: false,
        status: "STATE_RESPONSE_TOO_LARGE",
        syncOk: false,
        syncStatus: "STATE_RESPONSE_TOO_LARGE",
        isoDate,
        escalateToOrchestrator: true,
        morningClose: {
          ok: true,
          attempted: false,
          status: "skipped_sync_failed",
          httpStatus: null,
          reportId: null,
          reasonCode: "STATE_RESPONSE_TOO_LARGE",
          reason: "GET /api/state 응답 크기 상한 초과로 장후 마감 호출을 생략했습니다.",
        },
        scopeNotice: SCOPE_NOTICE,
        reason: sanitizeErrorText(
          `GET /api/state 응답 본문이 크기 상한(${stateMaxResponseBytes}B)을 초과했습니다.`
        ),
      };
    }
    const consecutiveDownDays = updateDownStreakState(stateFile, isoDate, true);
    return {
      ok: false,
      status: "4304_DOWN",
      syncOk: false,
      syncStatus: "4304_DOWN",
      isoDate,
      consecutiveDownDays,
      escalateToOrchestrator: consecutiveDownDays >= 2,
      morningClose: {
        ok: true,
        attempted: false,
        status: "skipped_server_down",
        httpStatus: null,
        reportId: null,
        reasonCode: "4304_DOWN",
        reason: "로컬 4304 미기동으로 장후 마감 호출을 생략했습니다.",
      },
      scopeNotice: SCOPE_NOTICE,
      reason: "로컬 4304 API 미기동(연결 실패) — 자동 기동 없이 누락 기록",
    };
  }

  if (!stateRes.httpOk || !stateRes.body) {
    const consecutiveDownDays = updateDownStreakState(stateFile, isoDate, true);
    return {
      ok: false,
      status: "4304_DOWN",
      syncOk: false,
      syncStatus: "4304_DOWN",
      httpStatus: stateRes.httpStatus,
      isoDate,
      consecutiveDownDays,
      escalateToOrchestrator: consecutiveDownDays >= 2,
      morningClose: {
        ok: true,
        attempted: false,
        status: "skipped_server_down",
        httpStatus: null,
        reportId: null,
        reasonCode: "4304_DOWN",
        reason: "로컬 4304 /api/state 비정상 응답으로 장후 마감 호출을 생략했습니다.",
      },
      scopeNotice: SCOPE_NOTICE,
      reason: `로컬 4304 /api/state 비정상 응답(HTTP ${stateRes.httpStatus})`,
    };
  }

  updateDownStreakState(stateFile, isoDate, false);
  const conn = stateRes.body?.connection || {};
  const configured = Boolean(conn.configured);
  const hasBalance = Boolean(conn.balance);

  if (!configured) {
    return {
      ok: true,
      status: "KIS_UNCONFIGURED",
      syncOk: true,
      syncStatus: "KIS_UNCONFIGURED",
      isoDate,
      escalateToOrchestrator: false,
      morningClose: {
        ok: true,
        attempted: false,
        status: "skipped_kis_unconfigured",
        httpStatus: null,
        reportId: null,
        reasonCode: "KIS_UNCONFIGURED",
        reason: "KIS 미설정 상태로 장후 마감 호출을 생략했습니다.",
      },
      scopeNotice: SCOPE_NOTICE,
      reason: "KIS 연결 미설정(configured === false) — 장후 동기화 스킵",
    };
  }

  const workbenchHeaders = {
    "X-Workbench": "local",
    "Content-Type": "application/json",
  };

  // 2. balance 캐시가 비어 있으면 /api/kis/check 1회 호출(잔고·계좌 데이터는 절대 저장/출력하지 않음)
  let balancePrimed = false;
  if (!hasBalance) {
    try {
      const checkRes = await requestJson(fetchImpl, `${baseUrl}/api/kis/check`, {
        method: "POST",
        headers: workbenchHeaders,
        body: "{}",
        timeoutMs: 15000,
        maxBytes: maxResponseBytes,
      });
      balancePrimed = checkRes.httpOk;
    } catch {
      balancePrimed = false;
    }
  }

  // 3. /api/data/sync 단일 호출
  let syncTriggerRes;
  try {
    syncTriggerRes = await requestJson(fetchImpl, `${baseUrl}/api/data/sync`, {
      method: "POST",
      headers: workbenchHeaders,
      body: JSON.stringify({ trigger: "post_close", limit, includeMaster: true }),
      timeoutMs: 15000,
      maxBytes: maxResponseBytes,
    });
  } catch (err) {
    return {
      ok: false,
      status: "SYNC_REQUEST_ERROR",
      syncOk: false,
      syncStatus: "SYNC_REQUEST_ERROR",
      isoDate,
      balancePrimed,
      escalateToOrchestrator: true,
      morningClose: {
        ok: true,
        attempted: false,
        status: "skipped_sync_failed",
        httpStatus: null,
        reportId: null,
        reasonCode: "SYNC_REQUEST_ERROR",
        reason: "POST /api/data/sync 요청 오류로 장후 마감 호출을 생략했습니다.",
      },
      scopeNotice: SCOPE_NOTICE,
      reason: sanitizeErrorText(
        `POST /api/data/sync 호출 오류: ${err instanceof Error ? err.message : String(err)}`
      ),
    };
  }

  const trigBody = syncTriggerRes.body || {};
  if (!syncTriggerRes.httpOk && syncTriggerRes.httpStatus !== 202) {
    const reasonCode = sanitizeReasonCode(
      trigBody.reasonCode || trigBody.code || trigBody.error,
      `HTTP_${syncTriggerRes.httpStatus}`
    );
    const nonErrorSkips = new Set([
      "KIS_UNCONFIGURED",
      "NON_TRADING_DAY",
    ]);
    const isHardIssue = !nonErrorSkips.has(reasonCode);

    const skipStatus =
      reasonCode === "NON_TRADING_DAY"
        ? "skipped_non_trading_day"
        : isHardIssue
          ? "skipped_sync_failed"
          : "skipped_sync_not_succeeded";

    return {
      ok: !isHardIssue,
      status: reasonCode,
      syncOk: !isHardIssue,
      syncStatus: reasonCode,
      httpStatus: syncTriggerRes.httpStatus,
      isoDate,
      balancePrimed,
      morningClose: {
        ok: true,
        attempted: false,
        status: skipStatus,
        httpStatus: null,
        reportId: null,
        reasonCode,
        reason: `시세 동기화 상태(${reasonCode})로 장후 마감 호출을 생략했습니다.`,
      },
      escalateToOrchestrator: isHardIssue,
      scopeNotice: SCOPE_NOTICE,
    };
  }

  const startedRunId = trigBody?.run?.runId ?? trigBody?.runId ?? null;

  // 4. active === null 및 비-running 종료 상태가 될 때까지 완료 폴링
  const deadline = nowMsImpl() + maxWaitMs;
  let latestRun = trigBody?.run || (trigBody?.runId && trigBody?.status ? trigBody : null);
  let pollCompleted = false;
  let sleptAfterLastPoll = false;
  const finalPollTimeoutMs = computeFinalPollTimeoutMs(pollIntervalMs, maxWaitMs);

  const pollOnce = async (pollTimeoutMs) => {
    const pollRes = await requestJson(fetchImpl, `${baseUrl}/api/data/sync?limit=5`, {
      timeoutMs: pollTimeoutMs,
      maxBytes: maxResponseBytes,
    }).catch(() => null);

    if (pollRes?.httpOk && pollRes.body) {
      const active = pollRes.body.active ?? null;
      const runs = Array.isArray(pollRes.body.runs) ? pollRes.body.runs : [];
      if (startedRunId) {
        // 다른 작업의 이전 runs[0]을 오채택하지 않도록 정확한 runId만 매칭한다.
        const exact = runs.find((r) => r?.runId === startedRunId);
        if (exact) latestRun = exact;
      } else if (runs.length > 0) {
        latestRun = runs[0];
      }
      if (
        active === null &&
        latestRun &&
        latestRun.status !== "running" &&
        (!startedRunId || latestRun.runId === startedRunId)
      ) {
        pollCompleted = true;
        return true;
      }
    }
    return false;
  };

  while (nowMsImpl() < deadline) {
    sleptAfterLastPoll = false;
    const remainingBeforePoll = deadline - nowMsImpl();
    const pollTimeoutMs = computePollTimeoutMs(remainingBeforePoll);
    if (await pollOnce(pollTimeoutMs)) {
      break;
    }
    const remainingMs = deadline - nowMsImpl();
    if (remainingMs <= 0) break;
    const isClampedToDeadline = remainingMs <= pollIntervalMs;
    const sleepMs = Math.max(0, isClampedToDeadline ? remainingMs : pollIntervalMs);
    sleptAfterLastPoll = true;
    await sleepImpl(sleepMs);
    if (isClampedToDeadline) break;
  }

  // 클램핑 sleep(또는 sleep 중 타이머 지터로 deadline 초과) 직후 미완료라면
  // 직전에 완료된 실행을 1ms 경계 차로 놓치지 않도록 최종 1회 확인 폴링을 수행한다.
  // 처음부터 remainingMs <= 0으로 sleep하지 않았거나 이미 완료된 경우에는 중복 호출하지 않는다.
  if (!pollCompleted && sleptAfterLastPoll) {
    await pollOnce(finalPollTimeoutMs);
  }

  const timedOutPolling = !pollCompleted || latestRun?.status === "running";
  const syncStatus = timedOutPolling ? "SYNC_TIMEOUT" : String(latestRun?.status || "unknown");
  const isSyncFailure = timedOutPolling || (syncStatus !== "succeeded" && syncStatus !== "skipped");
  const syncOk = !isSyncFailure;

  // 5. 시세 동기화 성공(succeeded) 직후 당일(KST) GET /api/morning → 조건부 1회 POST /api/morning/close 정렬
  let morningClose;
  if (syncStatus === "succeeded") {
    if (isoDate !== todayKst) {
      morningClose = {
        ok: true,
        attempted: false,
        status: "skipped_non_today",
        httpStatus: null,
        reportId: null,
        reasonCode: "NON_TODAY_ISO_DATE",
        reason: `대상 일자(${isoDate})가 당일 KST(${todayKst})와 달라 POST /api/morning/close를 생략했습니다.`,
      };
    } else {
      morningClose = await runMorningCloseCheck({
        baseUrl,
        isoDate,
        workbenchHeaders,
        fetchImpl,
        morningTimeoutMs,
        maxResponseBytes,
      });
    }
  } else if (syncStatus === "skipped" && latestRun?.reasonCode === "NON_TRADING_DAY") {
    morningClose = {
      ok: true,
      attempted: false,
      status: "skipped_non_trading_day",
      httpStatus: null,
      reportId: null,
      reasonCode: "NON_TRADING_DAY",
      reason: "비거래일 동기화 스킵으로 장후 마감 호출을 생략했습니다.",
    };
  } else {
    morningClose = {
      ok: true,
      attempted: false,
      status: isSyncFailure ? "skipped_sync_failed" : "skipped_sync_not_succeeded",
      httpStatus: null,
      reportId: null,
      reasonCode: timedOutPolling ? "SYNC_TIMEOUT" : latestRun?.reasonCode ?? null,
      reason: timedOutPolling
        ? `폴링 대기 시간 초과(${maxWaitMs}ms)로 장후 마감 호출을 생략했습니다(로컬 4304 서버의 비동기 동기화 작업은 중단되지 않고 서버 백그라운드에서 계속 진행 중일 수 있음).`
        : isSyncFailure
          ? `시세 동기화 실패(${syncStatus})로 장후 마감 호출을 생략했습니다.`
          : `시세 동기화 상태(${syncStatus})로 장후 마감 호출을 생략했습니다.`,
    };
  }

  const overallOk = syncOk && morningClose.ok;
  const overallStatus = syncOk && !morningClose.ok ? "MORNING_CLOSE_FAILED" : syncStatus;

  return {
    ok: overallOk,
    status: overallStatus,
    syncOk,
    syncStatus,
    isoDate,
    balancePrimed,
    runId: latestRun?.runId ?? startedRunId,
    targetDate: latestRun?.targetDate ?? null,
    masterRefreshed: Boolean(latestRun?.masterRefreshed),
    calendarVerified: Boolean(latestRun?.calendarVerified),
    totalSymbols: latestRun?.totalSymbols ?? null,
    succeededSymbols: latestRun?.succeededSymbols ?? null,
    failedSymbols: latestRun?.failedSymbols ?? null,
    reasonCode: timedOutPolling ? "SYNC_TIMEOUT" : latestRun?.reasonCode ?? null,
    ...(timedOutPolling
      ? {
          timeoutScope: "client_polling_only",
          serverSyncMayStillBeRunning: true,
          reason: `폴링 클라이언트 대기 시간 초과(${maxWaitMs}ms): 로컬 4304 서버의 비동기 동기화 작업은 중단되지 않고 서버 백그라운드에서 계속 진행 중일 수 있습니다. GET /api/data/sync?limit=5로 실제 완료 여부를 확인하세요.`,
        }
      : {}),
    morningClose,
    escalateToOrchestrator: !overallOk,
    scopeNotice: SCOPE_NOTICE,
  };
}

/**
 * CLI `--max-wait-ms` 인자를 양의 정수(ms) 및 허용 범위(`MIN_MAX_WAIT_MS`~`MAX_MAX_WAIT_MS`)로 검증·파싱한다.
 * @param {unknown} rawValue
 * @returns {number}
 */
export function parseMaxWaitMsArg(rawValue) {
  if (typeof rawValue !== "string" || rawValue.length === 0) {
    const err = new Error(
      `--max-wait-ms 값이 필요합니다(${MIN_MAX_WAIT_MS}~${MAX_MAX_WAIT_MS}ms 범위의 양의 정수).`
    );
    err.code = "INVALID_MAX_WAIT_MS";
    throw err;
  }
  if (!/^\d+$/.test(rawValue)) {
    const err = new Error(
      `--max-wait-ms는 ${MIN_MAX_WAIT_MS}~${MAX_MAX_WAIT_MS}ms 범위의 양의 정수여야 합니다(입력: ${sanitizeErrorText(rawValue)}).`
    );
    err.code = "INVALID_MAX_WAIT_MS";
    throw err;
  }
  const parsed = Number(rawValue);
  if (!Number.isSafeInteger(parsed) || parsed < MIN_MAX_WAIT_MS || parsed > MAX_MAX_WAIT_MS) {
    const err = new Error(
      `--max-wait-ms는 ${MIN_MAX_WAIT_MS}~${MAX_MAX_WAIT_MS}ms 범위의 양의 정수여야 합니다(입력: ${sanitizeErrorText(rawValue)}).`
    );
    err.code = "INVALID_MAX_WAIT_MS";
    throw err;
  }
  return parsed;
}

/**
 * `post-close-sync.mjs` CLI 인자 배열을 파싱·검증한다.
 * @param {string[]} args
 */
export function parseCliArgs(args) {
  if (args.includes("-h") || args.includes("--help")) {
    return { help: true };
  }
  let baseUrl;
  let limit;
  let isoDate;
  let stateFile;
  let pollIntervalMs;
  let maxWaitMs;
  let morningTimeoutMs;
  let checkKrxTradingDay = false;
  let calendarPath;
  let holidaysPath;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--base-url") baseUrl = args[++i];
    else if (arg === "--limit") limit = Number(args[++i] || DEFAULT_SYNC_LIMIT);
    else if (arg.startsWith("--limit=")) limit = Number(arg.slice("--limit=".length) || DEFAULT_SYNC_LIMIT);
    else if (arg === "--iso-date") isoDate = args[++i];
    else if (arg === "--state-file") stateFile = args[++i];
    else if (arg === "--poll-interval-ms") pollIntervalMs = Number(args[++i] || 2000);
    else if (arg === "--max-wait-ms") {
      const raw = i + 1 < args.length ? args[++i] : undefined;
      maxWaitMs = parseMaxWaitMsArg(raw);
    } else if (arg.startsWith("--max-wait-ms=")) {
      maxWaitMs = parseMaxWaitMsArg(arg.slice("--max-wait-ms=".length));
    } else if (arg === "--morning-timeout-ms") morningTimeoutMs = Number(args[++i] || DEFAULT_MORNING_TIMEOUT_MS);
    else if (arg === "--check-krx-day") checkKrxTradingDay = true;
    else if (arg === "--calendar-file") calendarPath = args[++i];
    else if (arg === "--holidays-file") holidaysPath = args[++i];
  }
  return {
    help: false,
    baseUrl,
    limit,
    isoDate,
    stateFile,
    pollIntervalMs,
    maxWaitMs,
    morningTimeoutMs,
    checkKrxTradingDay,
    calendarPath,
    holidaysPath,
  };
}

async function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  if (parsed.help) {
    console.log(
      `사용법: post-close-sync.mjs [--base-url http://127.0.0.1:4304] [--limit ${DEFAULT_SYNC_LIMIT}] [--iso-date YYYY-MM-DD] [--state-file <path>] [--poll-interval-ms 2000] [--max-wait-ms ${DEFAULT_MAX_WAIT_MS}] [--morning-timeout-ms ${DEFAULT_MORNING_TIMEOUT_MS}] [--check-krx-day] [--calendar-file <path>] [--holidays-file <path>]`
    );
    return;
  }
  const result = await runPostCloseSync({
    baseUrl: parsed.baseUrl,
    limit: parsed.limit,
    isoDate: parsed.isoDate,
    stateFile: parsed.stateFile,
    pollIntervalMs: parsed.pollIntervalMs,
    maxWaitMs: parsed.maxWaitMs,
    morningTimeoutMs: parsed.morningTimeoutMs,
    checkKrxTradingDay: parsed.checkKrxTradingDay,
    calendarPath: parsed.calendarPath,
    holidaysPath: parsed.holidaysPath,
  });
  console.log(JSON.stringify(result));
  if (!result.ok && result.status !== "4304_DOWN") {
    process.exitCode = 1;
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  pathToFileURL((() => { try { return realpathSync(process.argv[1]); } catch { return path.resolve(process.argv[1]); } })()).href === import.meta.url;

if (isDirectRun) {
  main().catch((err) => {
    const status =
      err && typeof err === "object" && typeof err.code === "string" && err.code.startsWith("INVALID_")
        ? err.code
        : "UNEXPECTED_ERROR";
    const reason = sanitizeErrorText(err instanceof Error ? err.message : String(err));
    if (status !== "UNEXPECTED_ERROR") {
      console.error(reason);
    }
    console.log(
      JSON.stringify({
        ok: false,
        status,
        reasonCode: status,
        escalateToOrchestrator: true,
        scopeNotice: SCOPE_NOTICE,
        reason,
      })
    );
    process.exitCode = 1;
  });
}
