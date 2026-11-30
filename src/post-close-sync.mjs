#!/usr/bin/env node
/**
 * gon-stock03 평일 15:40 장후 시세·마스터 동기화 결정론적 실행 헬퍼 (post-close-sync.mjs).
 *
 * 설계 목적 (Opus 5.5 × Astra 6.2 교차 검증 반영):
 * - Orca `--precheck`는 타임아웃·비정상 종료 시 조용히 스킵(`skipped_precheck`)되므로 러너로 사용하지 않고
 *   `krx-trading-day` 휴장일 판정만 맡긴다.
 * - 대신 에이전트(`gon-stock03-ops`)가 여러 턴에 걸쳐 `curl`·`kis/check`·`sync`·폴링 루프를 반복하지 않도록
 *   전체 HTTP 시퀀스와 폴링을 단일 결정론 스크립트 1회 호출로 압축한다.
 * - 수동 기동 서버(4304)가 닫혀 있는 `4304_DOWN` 단발 발생 시에는 총괄(`gon-stock03-orchestrator`)의 고비용 세션을
 *   깨우지 않고 연속 2거래일 이상 `4304_DOWN`이거나 실제 동기화 실패(`failed`/`partial`)일 때만 에스컬레이션 플래그를 켠다.
 * - 보안 불변식: 계좌번호·잔고 금액·비밀값은 절대 출력이나 상태 파일에 저장하지 않는다.
 */

import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, realpathSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_BASE_URL = "http://127.0.0.1:4304";
export const DEFAULT_STATE_FILE = path.join(
  os.homedir(),
  ".orca/bots/gon-stock03-ops/memory/post-close-sync-state.json"
);
export const SCOPE_NOTICE = "우선 범위 수집 기준(범위 밖 미검증)";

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
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetchImpl(url, { ...rest, signal: ctrl.signal });
    const text = await res.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { httpOk: res.ok, httpStatus: res.status, body };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 장후 시세·마스터 동기화 전체 시퀀스를 실행한다.
 *
 * @param {{
 *   baseUrl?: string,
 *   stateFile?: string,
 *   isoDate?: string,
 *   limit?: number,
 *   pollIntervalMs?: number,
 *   maxWaitMs?: number,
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
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;

  // 1. 4304 상태 읽기 확인 (미기동 시 자동 기동·DB 직접 접근 절대 금지)
  let stateRes;
  try {
    stateRes = await requestJson(fetchImpl, `${baseUrl}/api/state`, { timeoutMs: 5000 });
  } catch {
    const consecutiveDownDays = updateDownStreakState(stateFile, isoDate, true);
    return {
      ok: false,
      status: "4304_DOWN",
      isoDate,
      consecutiveDownDays,
      escalateToOrchestrator: consecutiveDownDays >= 2,
      scopeNotice: SCOPE_NOTICE,
      reason: "로컬 4304 API 미기동(연결 실패) — 자동 기동 없이 누락 기록",
    };
  }

  if (!stateRes.httpOk || !stateRes.body) {
    const consecutiveDownDays = updateDownStreakState(stateFile, isoDate, true);
    return {
      ok: false,
      status: "4304_DOWN",
      httpStatus: stateRes.httpStatus,
      isoDate,
      consecutiveDownDays,
      escalateToOrchestrator: consecutiveDownDays >= 2,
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
      isoDate,
      escalateToOrchestrator: false,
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
      isoDate,
      balancePrimed,
      escalateToOrchestrator: true,
      scopeNotice: SCOPE_NOTICE,
      reason: `POST /api/data/sync 호출 오류: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const trigBody = syncTriggerRes.body || {};
  if (!syncTriggerRes.httpOk && syncTriggerRes.httpStatus !== 202) {
    const reasonCode = String(
      trigBody.reasonCode || trigBody.code || trigBody.error || `HTTP_${syncTriggerRes.httpStatus}`
    );
    const nonErrorSkips = new Set([
      "KIS_UNCONFIGURED",
      "ALREADY_SYNCED",
      "NON_TRADING_DAY",
    ]);
    const isHardIssue = !nonErrorSkips.has(reasonCode);
    return {
      ok: !isHardIssue,
      status: reasonCode,
      httpStatus: syncTriggerRes.httpStatus,
      isoDate,
      balancePrimed,
      escalateToOrchestrator: isHardIssue,
      scopeNotice: SCOPE_NOTICE,
    };
  }

  const startedRunId = trigBody?.run?.runId ?? trigBody?.runId ?? null;

  // 4. active === null이 될 때까지 완료 폴링
  const deadline = Date.now() + maxWaitMs;
  let latestRun = trigBody?.run || null;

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

  const status = String(latestRun?.status || "unknown");
  const isFailure = status === "failed" || status === "partial" || status === "unknown";

  return {
    ok: !isFailure,
    status,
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
    escalateToOrchestrator: isFailure,
    scopeNotice: SCOPE_NOTICE,
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    console.log("사용법: post-close-sync.mjs [--base-url http://127.0.0.1:4304] [--limit 30]");
    return;
  }
  let baseUrl;
  let limit;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--base-url") baseUrl = args[++i];
    else if (args[i] === "--limit") limit = Number(args[++i] || 30);
  }
  const result = await runPostCloseSync({ baseUrl, limit });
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
        reason: err instanceof Error ? err.message : String(err),
      })
    );
    process.exitCode = 1;
  });
}
