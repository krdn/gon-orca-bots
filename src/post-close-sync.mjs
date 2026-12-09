#!/usr/bin/env node
/**
 * gon-stock03 평일 15:40 장후 시세·마스터 동기화 및 장후 마감 지표 기록 결정론적 실행 헬퍼 (post-close-sync.mjs).
 *
 * 설계 목적 (Opus 5.5 × Astra 6.2 교차 검증 및 krdn/gon-stock03#416 반영):
 * - Orca `--precheck`는 타임아웃·비정상 종료 시 조용히 스킵(`skipped_precheck`)되므로 러너로 사용하지 않고
 *   `krx-trading-day` 휴장일 판정만 맡긴다(필요 시 `--check-krx-day` 옵션으로 내부 KRX 휴장일 가드도 병행 가능).
 * - 대신 에이전트(`gon-stock03-ops`)가 여러 턴에 걸쳐 `curl`·`kis/check`·`sync`·폴링·`morning/close`를 반복하지 않도록
 *   전체 HTTP 시퀀스를 단일 결정론 스크립트 1회 호출로 압축한다.
 * - `POST /api/data/sync` 성공(또는 `ALREADY_SYNCED`) 직후 당일 `GET /api/morning`을 조회해
 *   `report !== null && close === null`인 경우에만 `POST /api/morning/close`를 정확히 1회 호출한다.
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
 * 타임아웃이 적용된 JSON HTTP 요청을 수행한다.
 * @param {typeof fetch} fetchImpl
 * @param {string} url
 * @param {RequestInit & { timeoutMs?: number }} [init]
 */
async function requestJson(fetchImpl, url, init = {}) {
  const { timeoutMs = 8000, ...rest } = init;
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  try {
    const res = await fetchImpl(url, { ...rest, signal: ctrl.signal });
    const text = await res.text();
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
 * 당일 `GET /api/morning`을 조회해 `report !== null && close === null`인 경우에만
 * `POST /api/morning/close`를 정확히 1회 호출한다.
 * 주문 승인(`/api/morning/approve`), 주문 발주, 전략 무장(`/api/autopilot/arm`)은 절대 호출하지 않는다.
 *
 * @param {{
 *   baseUrl: string,
 *   isoDate: string,
 *   workbenchHeaders: Record<string, string>,
 *   fetchImpl: typeof fetch,
 *   morningTimeoutMs?: number,
 * }} params
 */
export async function runMorningCloseCheck({
  baseUrl,
  isoDate,
  workbenchHeaders,
  fetchImpl,
  morningTimeoutMs = 15000,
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
    });
  } catch (err) {
    const timedOut = isTimeoutError(err);
    return {
      ok: false,
      attempted: false,
      status: timedOut ? "morning_fetch_timeout" : "morning_fetch_error",
      httpStatus: null,
      reportId: null,
      reasonCode: timedOut ? "TIMEOUT" : "REQUEST_ERROR",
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

  const { report, close } = morningRes.body;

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

  // 3. 이미 close !== null이면 중복 호출하지 않는다(멱등 already_closed).
  if (close !== null && close !== undefined) {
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

  // close 키 자체가 누락된 비정상 응답은 무작정 마감 호출하지 않고 실패로 기록한다.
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

  // 4. report !== null && close === null → POST /api/morning/close 정확히 1회 호출
  let closeRes;
  try {
    closeRes = await requestJson(fetchImpl, `${baseUrl}/api/morning/close`, {
      method: "POST",
      headers: workbenchHeaders,
      body: JSON.stringify({ id: reportId }),
      timeoutMs: morningTimeoutMs,
    });
  } catch (err) {
    const timedOut = isTimeoutError(err);
    return {
      ok: false,
      attempted: true,
      status: timedOut ? "morning_close_timeout" : "morning_close_error",
      httpStatus: null,
      reportId,
      reasonCode: timedOut ? "TIMEOUT" : "REQUEST_ERROR",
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
 * - `POST /api/data/sync` 성공(`succeeded` 또는 `ALREADY_SYNCED`) 직후 당일 `GET /api/morning`을 조회해
 *   `report !== null && close === null`이면 `POST /api/morning/close`를 정확히 1회 호출한다.
 * - `data/sync`는 성공(`syncOk: true`)했으나 `GET /api/morning` 또는 `POST /api/morning/close`가 실패하면
 *   `ok: false`, `status: "MORNING_CLOSE_FAILED"`, `syncOk: true`, `syncStatus` 보존, `escalateToOrchestrator: true`를 반환하고
 *   CLI는 종료 코드 `1`로 종료한다.
 * - `report === null`(`morning_report_missing`) 또는 이미 마감됨(`already_closed`)은 정상 스킵(`ok: true`, 종료 코드 `0`)으로 기록한다.
 *
 * @param {{
 *   baseUrl?: string,
 *   stateFile?: string,
 *   isoDate?: string,
 *   limit?: number,
 *   pollIntervalMs?: number,
 *   maxWaitMs?: number,
 *   morningTimeoutMs?: number,
 *   checkKrxTradingDay?: boolean,
 *   calendarPath?: string,
 *   holidaysPath?: string,
 *   fetchImpl?: typeof fetch,
 * }} [options]
 */
export async function runPostCloseSync(options = {}) {
  const baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
  const stateFile = options.stateFile ?? DEFAULT_STATE_FILE;
  const isoDate = options.isoDate ?? getKstDate();
  const limit = options.limit ?? 30;
  const pollIntervalMs = options.pollIntervalMs ?? 2000;
  const maxWaitMs = options.maxWaitMs ?? 90000;
  const morningTimeoutMs = options.morningTimeoutMs ?? 15000;
  const checkKrxTradingDay = Boolean(options.checkKrxTradingDay);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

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
  let stateRes;
  try {
    stateRes = await requestJson(fetchImpl, `${baseUrl}/api/state`, { timeoutMs: 5000 });
  } catch {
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
      "ALREADY_SYNCED",
      "NON_TRADING_DAY",
    ]);
    const isHardIssue = !nonErrorSkips.has(reasonCode);

    // ALREADY_SYNCED인 경우 동일 거래일 재실행 시 누락된 장후 마감 지표만 멱등 보완한다.
    if (reasonCode === "ALREADY_SYNCED") {
      const morningClose = await runMorningCloseCheck({
        baseUrl,
        isoDate,
        workbenchHeaders,
        fetchImpl,
        morningTimeoutMs,
      });
      const overallOk = morningClose.ok;
      return {
        ok: overallOk,
        status: overallOk ? reasonCode : "MORNING_CLOSE_FAILED",
        syncOk: true,
        syncStatus: reasonCode,
        httpStatus: syncTriggerRes.httpStatus,
        isoDate,
        balancePrimed,
        morningClose,
        escalateToOrchestrator: !overallOk,
        scopeNotice: SCOPE_NOTICE,
      };
    }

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

  // 4. active === null이 될 때까지 완료 폴링
  const deadline = Date.now() + maxWaitMs;
  let latestRun = trigBody?.run || (trigBody?.runId && trigBody?.status ? trigBody : null);

  while (Date.now() <= deadline) {
    const pollRes = await requestJson(fetchImpl, `${baseUrl}/api/data/sync?limit=5`, {
      timeoutMs: 8000,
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
      if (active === null && latestRun && (!startedRunId || latestRun.runId === startedRunId)) {
        break;
      }
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  const syncStatus = String(latestRun?.status || "unknown");
  const isSyncFailure = syncStatus === "failed" || syncStatus === "partial" || syncStatus === "unknown";
  const syncOk = !isSyncFailure;

  // 5. 시세 동기화 성공(succeeded) 직후 당일 GET /api/morning → 조건부 1회 POST /api/morning/close 정렬
  let morningClose;
  if (syncStatus === "succeeded") {
    morningClose = await runMorningCloseCheck({
      baseUrl,
      isoDate,
      workbenchHeaders,
      fetchImpl,
      morningTimeoutMs,
    });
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
      reasonCode: latestRun?.reasonCode ?? null,
      reason: isSyncFailure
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
    reasonCode: latestRun?.reasonCode ?? null,
    morningClose,
    escalateToOrchestrator: !overallOk,
    scopeNotice: SCOPE_NOTICE,
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    console.log(
      "사용법: post-close-sync.mjs [--base-url http://127.0.0.1:4304] [--limit 30] [--iso-date YYYY-MM-DD] [--state-file <path>] [--poll-interval-ms 2000] [--morning-timeout-ms 15000] [--check-krx-day] [--calendar-file <path>] [--holidays-file <path>]"
    );
    return;
  }
  let baseUrl;
  let limit;
  let isoDate;
  let stateFile;
  let pollIntervalMs;
  let morningTimeoutMs;
  let checkKrxTradingDay = false;
  let calendarPath;
  let holidaysPath;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--base-url") baseUrl = args[++i];
    else if (args[i] === "--limit") limit = Number(args[++i] || 30);
    else if (args[i] === "--iso-date") isoDate = args[++i];
    else if (args[i] === "--state-file") stateFile = args[++i];
    else if (args[i] === "--poll-interval-ms") pollIntervalMs = Number(args[++i] || 2000);
    else if (args[i] === "--morning-timeout-ms") morningTimeoutMs = Number(args[++i] || 15000);
    else if (args[i] === "--check-krx-day") checkKrxTradingDay = true;
    else if (args[i] === "--calendar-file") calendarPath = args[++i];
    else if (args[i] === "--holidays-file") holidaysPath = args[++i];
  }
  const result = await runPostCloseSync({
    baseUrl,
    limit,
    isoDate,
    stateFile,
    pollIntervalMs,
    morningTimeoutMs,
    checkKrxTradingDay,
    calendarPath,
    holidaysPath,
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
    console.log(
      JSON.stringify({
        ok: false,
        status: "UNEXPECTED_ERROR",
        escalateToOrchestrator: true,
        scopeNotice: SCOPE_NOTICE,
        reason: sanitizeErrorText(err instanceof Error ? err.message : String(err)),
      })
    );
    process.exitCode = 1;
  });
}
