import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_MAX_WAIT_MS,
  DEFAULT_MORNING_TIMEOUT_MS,
  DEFAULT_SYNC_LIMIT,
  FINAL_POLL_MIN_TIMEOUT_MS,
  MAX_MAX_WAIT_MS,
  MAX_RESPONSE_BYTES,
  MAX_STATE_RESPONSE_BYTES,
  MIN_MAX_WAIT_MS,
  POLL_REQUEST_MAX_TIMEOUT_MS,
  computeFinalPollTimeoutMs,
  computePollTimeoutMs,
  parseCliArgs,
  parseMaxWaitMsArg,
  runPostCloseSync,
  sanitizeErrorText,
} from "../src/post-close-sync.mjs";

async function waitForCondition(predicate, timeoutMs = 2_000, stepMs = 20) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  return predicate();
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const POST_CLOSE_SYNC_CLI = path.resolve(__dirname, "../src/post-close-sync.mjs");

const FORBIDDEN_PATH_PREFIXES = [
  "/api/morning/approve",
  "/api/morning/carry",
  "/api/morning/add",
  "/api/kis/order",
  "/api/kis/orders",
  "/api/kis/strategies/run",
  "/api/autopilot/arm",
];

/**
 * 실제 `gon-stock03` `GET /api/morning` 응답 스키마와 일치하는 mock 페이로드를 생성한다.
 * (`MorningClose`에는 `id` 필드가 존재하지 않음)
 *
 * @param {{
 *   report?: { id: string, day: string, approvedAt?: string | null, cash?: number | null, equity?: number | null, holdings?: unknown[], candidates?: unknown[] } | null,
 *   close?: { at?: string, equity?: number, change?: number, hold: number | null, difference?: number | null, contribution?: unknown, positions?: unknown[], predictions?: unknown[] } | null,
 *   closeWarning?: { missing: true, reason: "missing" | "incomplete", canClose: boolean, reasonCode: string, reasons: string[] } | null,
 *   approval?: { allowed: boolean, reasons: string[] },
 * }} [fields]
 */
function buildMorningPayload(fields = {}) {
  const report = fields.report ?? null;
  const close = fields.close ?? null;
  return {
    run: null,
    pendingCarry: null,
    carry: [],
    days: report ? [report.day] : [],
    close,
    closeWarning: fields.closeWarning ?? null,
    scan: { status: "idle" },
    approval: fields.approval ?? { allowed: false, reasons: [] },
    report,
    additions: [],
    signals: [],
  };
}

/**
 * 실제 `MorningClose` 객체(id 필드 없음)를 생성한다.
 * @param {number | null} hold
 */
function buildMorningCloseRecord(hold = 10200000) {
  return {
    contribution: null,
    positions: [],
    at: "2026-12-09T06:40:00.000Z",
    equity: 10300000,
    change: 100000,
    hold,
    difference: hold === null ? null : 10300000 - hold,
    predictions: [],
  };
}

/**
 * 로컬 루프백(`127.0.0.1`, 동적 포트 `0`) mock gon-stock03 HTTP 서버를 기동한다.
 * 모든 요청 경로·헤더·본문을 기록하며 금지 경로 접촉 여부를 추적한다.
 *
 * @param {{
 *   stateGet?: (req: any, url: URL) => Promise<{ status: number, body?: unknown, rawString?: string }> | { status: number, body?: unknown, rawString?: string },
 *   morningGet?: (req: any, url: URL) => Promise<{ status: number, body: unknown, delayMs?: number, rawString?: string }> | { status: number, body: unknown, delayMs?: number, rawString?: string },
 *   morningClosePost?: (req: any, parsedBody: any) => Promise<{ status: number, body: unknown, delayMs?: number }> | { status: number, body: unknown, delayMs?: number },
 *   syncPost?: (req: any, parsedBody: any) => { status: number, body: unknown },
 *   syncPollGet?: (pollCount: number) => { status: number, body: unknown },
 * }} handlers
 */
async function startMockStock03Server(handlers = {}) {
  /** @type {Array<{ method: string, pathname: string, search: string, headers: Record<string, string | string[] | undefined>, body: unknown }>} */
  const requests = [];
  let pollCount = 0;

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || "/", "http://127.0.0.1");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks).toString("utf8");
    let parsedBody = null;
    try {
      parsedBody = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      parsedBody = rawBody;
    }

    requests.push({
      method: req.method || "GET",
      pathname: url.pathname,
      search: url.search,
      headers: req.headers,
      body: parsedBody,
    });

    const sendJson = (status, payload) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(typeof payload === "string" ? payload : JSON.stringify(payload));
    };

    if (req.method === "GET" && url.pathname === "/api/state") {
      if (handlers.stateGet) {
        const out = await handlers.stateGet(req, url);
        sendJson(out.status, out.rawString !== undefined ? out.rawString : out.body);
        return;
      }
      sendJson(200, { connection: { configured: true, balance: { ok: true, cash: 50000000 } } });
      return;
    }

    // 루프백 POST 요청은 X-Workbench: local + application/json 필수 (server/http.ts 계약 일치)
    if (req.method === "POST") {
      const wb = req.headers["x-workbench"];
      const ct = String(req.headers["content-type"] || "");
      if (wb !== "local" || !ct.startsWith("application/json")) {
        sendJson(403, { error: "워크스페이스 요청 검증에 실패했습니다." });
        return;
      }
    }

    if (req.method === "POST" && url.pathname === "/api/kis/check") {
      sendJson(200, { ok: true, balance: { cash: 50000000, accountNo: "50123456-01" } });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/data/sync") {
      if (handlers.syncPost) {
        const out = handlers.syncPost(req, parsedBody);
        sendJson(out.status, out.body);
        return;
      }
      sendJson(202, { runId: "run_mock_01" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/data/sync") {
      pollCount += 1;
      if (handlers.syncPollGet) {
        const out = handlers.syncPollGet(pollCount);
        sendJson(out.status, out.body);
        return;
      }
      sendJson(200, {
        active: null,
        runs: [
          {
            runId: "run_mock_01",
            status: "succeeded",
            targetDate: "2026-12-09",
            masterRefreshed: true,
            calendarVerified: true,
            totalSymbols: 10,
            succeededSymbols: 10,
            failedSymbols: 0,
            reasonCode: null,
          },
        ],
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/morning") {
      const out = handlers.morningGet
        ? await handlers.morningGet(req, url)
        : { status: 200, body: buildMorningPayload() };
      if (out.delayMs) {
        await new Promise((r) => setTimeout(r, out.delayMs));
      }
      if (!res.writableEnded) {
        sendJson(out.status, out.rawString !== undefined ? out.rawString : out.body);
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/morning/close") {
      const out = handlers.morningClosePost
        ? await handlers.morningClosePost(req, parsedBody)
        : { status: 200, body: { message: "장후 계좌와 보유 유지 결과를 기록했습니다." } };
      if (out.delayMs) {
        await new Promise((r) => setTimeout(r, out.delayMs));
      }
      if (!res.writableEnded) {
        sendJson(out.status, out.body);
      }
      return;
    }

    sendJson(404, { error: "not found" });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    requests,
    assertNoForbiddenCalls() {
      const forbiddenHits = requests.filter((r) =>
        FORBIDDEN_PATH_PREFIXES.some((prefix) => r.pathname === prefix || r.pathname.startsWith(`${prefix}/`))
      );
      assert.deepEqual(forbiddenHits, [], `금지 엔드포인트 호출이 감지됨: ${JSON.stringify(forbiddenHits)}`);
    },
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

test("1. 4304 미기동 시 단발(1일차)은 escalateToOrchestrator=false, 연속 2거래일 이상이면 true를 반환한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "post-close-sync-"));
  try {
    const stateFile = path.join(tmpDir, "state.json");
    const failingFetch = async () => {
      throw new Error("connect ECONNREFUSED 127.0.0.1:4304");
    };

    const day1 = await runPostCloseSync({
      stateFile,
      isoDate: "2026-11-27",
      now: new Date("2026-11-27T15:40:00+09:00"),
      fetchImpl: failingFetch,
    });
    assert.equal(day1.status, "4304_DOWN");
    assert.equal(day1.consecutiveDownDays, 1);
    assert.equal(day1.escalateToOrchestrator, false);
    assert.equal(day1.morningClose.attempted, false);
    assert.equal(day1.morningClose.status, "skipped_server_down");

    const day2 = await runPostCloseSync({
      stateFile,
      isoDate: "2026-11-30",
      now: new Date("2026-11-30T15:40:00+09:00"),
      fetchImpl: failingFetch,
    });
    assert.equal(day2.status, "4304_DOWN");
    assert.equal(day2.consecutiveDownDays, 2);
    assert.equal(day2.escalateToOrchestrator, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("2. balance 비어 있을 때 kis/check 선행 호출 후 sync 완료 폴링 결과를 잔고 노출 없이 반환한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "post-close-sync-ok-"));
  try {
    const stateFile = path.join(tmpDir, "state.json");
    const calls = [];
    let pollCount = 0;

    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      calls.push(`${init.method || "GET"} ${u}`);
      if (u.endsWith("/api/state")) {
        return new Response(
          JSON.stringify({
            connection: { configured: true, balance: null },
          }),
          { status: 200 }
        );
      }
      if (u.endsWith("/api/kis/check")) {
        return new Response(
          JSON.stringify({ ok: true, secretBalanceShouldNotLeak: 99999999 }),
          { status: 200 }
        );
      }
      if (u.endsWith("/api/data/sync") && init.method === "POST") {
        return new Response(JSON.stringify({ runId: "run_abc123" }), { status: 202 });
      }
      if (u.includes("/api/data/sync?limit=5")) {
        pollCount += 1;
        if (pollCount === 1) {
          return new Response(
            JSON.stringify({ active: { runId: "run_abc123" }, runs: [] }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            active: null,
            runs: [
              {
                runId: "run_abc123",
                status: "succeeded",
                targetDate: "2026-11-28",
                masterRefreshed: true,
                calendarVerified: true,
                totalSymbols: 10,
                succeededSymbols: 10,
                failedSymbols: 0,
                reasonCode: null,
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.includes("/api/morning")) {
        return new Response(JSON.stringify(buildMorningPayload()), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const res = await runPostCloseSync({
      stateFile,
      isoDate: "2026-11-28",
      now: new Date("2026-11-28T15:40:00+09:00"),
      pollIntervalMs: 10,
      fetchImpl: mockFetch,
    });
    assert.equal(res.ok, true);
    assert.equal(res.status, "succeeded");
    assert.equal(res.syncOk, true);
    assert.equal(res.balancePrimed, true);
    assert.equal(res.runId, "run_abc123");
    assert.equal(res.escalateToOrchestrator, false);
    assert.equal(res.morningClose.status, "morning_report_missing");
    assert.equal(JSON.stringify(res).includes("99999999"), false);
    assert.deepEqual(calls.slice(0, 3), [
      "GET http://127.0.0.1:4304/api/state",
      "POST http://127.0.0.1:4304/api/kis/check",
      "POST http://127.0.0.1:4304/api/data/sync",
    ]);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("3. startedRunId가 존재할 때 다른 이전 runs[0]을 오채택하지 않고 정확한 runId 완료까지 대기한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "post-close-sync-runid-"));
  try {
    const stateFile = path.join(tmpDir, "state.json");
    let pollCount = 0;

    const mockFetch = async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith("/api/state")) {
        return new Response(JSON.stringify({ connection: { configured: true, balance: { ok: true } } }), {
          status: 200,
        });
      }
      if (u.endsWith("/api/data/sync") && init.method === "POST") {
        return new Response(JSON.stringify({ runId: "run_target_2" }), { status: 202 });
      }
      if (u.includes("/api/data/sync?limit=5")) {
        pollCount += 1;
        if (pollCount === 1) {
          // 이전 실행 결과(run_old_1)만 보이고 active가 잠시 null이어도 오채택하면 안 됨
          return new Response(
            JSON.stringify({
              active: null,
              runs: [{ runId: "run_old_1", status: "failed", reasonCode: "STALE_RUN" }],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            active: null,
            runs: [
              { runId: "run_target_2", status: "succeeded", targetDate: "2026-11-30", totalSymbols: 5, succeededSymbols: 5, failedSymbols: 0 },
              { runId: "run_old_1", status: "failed", reasonCode: "STALE_RUN" },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.includes("/api/morning")) {
        return new Response(JSON.stringify(buildMorningPayload()), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const res = await runPostCloseSync({
      stateFile,
      isoDate: "2026-11-30",
      now: new Date("2026-11-30T15:40:00+09:00"),
      pollIntervalMs: 10,
      fetchImpl: mockFetch,
    });
    assert.equal(pollCount, 2);
    assert.equal(res.ok, true);
    assert.equal(res.runId, "run_target_2");
    assert.equal(res.status, "succeeded");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("4. [시나리오 1] 로컬 mock 서버에서 report !== null && close === null이면 POST /api/morning/close를 정확히 1회 호출한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "post-close-sync-s1-"));
  const reportId = "550e8400-e29b-41d4-a716-446655440001";
  const server = await startMockStock03Server({
    morningGet: () => ({
      status: 200,
      body: buildMorningPayload({
        report: {
          id: reportId,
          day: "2026-12-09",
          approvedAt: null,
          cash: 77777777,
          equity: 88888888,
          holdings: [],
          candidates: [],
        },
        close: null,
        closeWarning: null,
        approval: { allowed: false, reasons: [] },
      }),
    }),
    morningClosePost: (_req, body) => {
      assert.deepEqual(body, { id: reportId });
      return {
        status: 200,
        body: { message: "장후 계좌와 보유 유지 결과를 기록했습니다.", cash: 77777777 },
      };
    },
  });

  try {
    const stateFile = path.join(tmpDir, "state.json");
    const res = await runPostCloseSync({
      baseUrl: server.baseUrl,
      stateFile,
      isoDate: "2026-12-09",
      now: new Date("2026-12-09T15:40:00+09:00"),
      pollIntervalMs: 10,
    });

    assert.equal(res.ok, true);
    assert.equal(res.status, "succeeded");
    assert.equal(res.syncOk, true);
    assert.equal(res.syncStatus, "succeeded");
    assert.equal(res.escalateToOrchestrator, false);
    assert.deepEqual(res.morningClose, {
      ok: true,
      attempted: true,
      status: "closed",
      httpStatus: 200,
      reportId,
      reasonCode: null,
      reason: null,
    });

    // POST /api/morning/close 정확히 1회 + 루프백 헤더 검증 + 잔고 비노출
    const morningGets = server.requests.filter((r) => r.method === "GET" && r.pathname === "/api/morning");
    const morningCloses = server.requests.filter((r) => r.method === "POST" && r.pathname === "/api/morning/close");
    assert.equal(morningGets.length, 1);
    assert.equal(morningGets[0].search, "?day=2026-12-09");
    assert.equal(morningCloses.length, 1);
    assert.equal(morningCloses[0].headers["x-workbench"], "local");
    assert.equal(morningCloses[0].headers["content-type"], "application/json");
    assert.deepEqual(morningCloses[0].body, { id: reportId });

    const serialized = JSON.stringify(res);
    assert.equal(serialized.includes("77777777"), false);
    assert.equal(serialized.includes("88888888"), false);
    server.assertNoForbiddenCalls();
  } finally {
    await server.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("5. [시나리오 2] report !== null && close !== null (hold 확정)이면 POST /api/morning/close를 0회 호출한다 (멱등 already_closed)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "post-close-sync-s2-"));
  const reportId = "550e8400-e29b-41d4-a716-446655440002";
  const server = await startMockStock03Server({
    morningGet: () => ({
      status: 200,
      body: buildMorningPayload({
        report: {
          id: reportId,
          day: "2026-12-09",
          approvedAt: null,
          cash: 5000000,
          equity: 10200000,
          holdings: [],
          candidates: [],
        },
        close: buildMorningCloseRecord(10200000),
        closeWarning: null,
      }),
    }),
  });

  try {
    const stateFile = path.join(tmpDir, "state.json");
    const res = await runPostCloseSync({
      baseUrl: server.baseUrl,
      stateFile,
      isoDate: "2026-12-09",
      now: new Date("2026-12-09T15:40:00+09:00"),
      pollIntervalMs: 10,
    });

    assert.equal(res.ok, true);
    assert.equal(res.status, "succeeded");
    assert.equal(res.syncOk, true);
    assert.equal(res.escalateToOrchestrator, false);
    assert.equal(res.morningClose.ok, true);
    assert.equal(res.morningClose.attempted, false);
    assert.equal(res.morningClose.status, "already_closed");
    assert.equal(res.morningClose.reportId, reportId);

    const morningCloses = server.requests.filter((r) => r.method === "POST" && r.pathname === "/api/morning/close");
    assert.equal(morningCloses.length, 0);
    assert.equal(JSON.stringify(res).includes("10200000"), false);
    server.assertNoForbiddenCalls();
  } finally {
    await server.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("6. [시나리오 3] report === null이면 POST /api/morning/close를 0회 호출하고 morning_report_missing 사유를 기록한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "post-close-sync-s3-"));
  const server = await startMockStock03Server({
    morningGet: () => ({
      status: 200,
      body: buildMorningPayload({ report: null, close: null }),
    }),
  });

  try {
    const stateFile = path.join(tmpDir, "state.json");
    const res = await runPostCloseSync({
      baseUrl: server.baseUrl,
      stateFile,
      isoDate: "2026-12-09",
      now: new Date("2026-12-09T15:40:00+09:00"),
      pollIntervalMs: 10,
    });

    assert.equal(res.ok, true);
    assert.equal(res.status, "succeeded");
    assert.equal(res.syncOk, true);
    assert.equal(res.escalateToOrchestrator, false);
    assert.equal(res.morningClose.ok, true);
    assert.equal(res.morningClose.attempted, false);
    assert.equal(res.morningClose.status, "morning_report_missing");
    assert.equal(res.morningClose.reasonCode, "MORNING_REPORT_MISSING");
    assert.equal(res.morningClose.reportId, null);
    assert.ok(typeof res.morningClose.reason === "string" && res.morningClose.reason.length > 0);

    const morningCloses = server.requests.filter((r) => r.method === "POST" && r.pathname === "/api/morning/close");
    assert.equal(morningCloses.length, 0);
    server.assertNoForbiddenCalls();
  } finally {
    await server.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("7. [시나리오 4] POST /api/morning/close 4xx·5xx·타임아웃 및 GET /api/morning 실패 시 안전 실패·시크릿 마스킹·종료코드 1 계약을 보장한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "post-close-sync-s4-"));
  const reportId = "550e8400-e29b-41d4-a716-446655440004";
  const todayKst = new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const secretToken = "ghp_SuperSecretTokenValue1234567890";
  const secretJwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJraXMifQ.sigSecret999";
  const secretAppKey = "PSkIsAppKeySecret98765";
  const secretAccount = "50123456-01";

  // 4-a) POST /api/morning/close HTTP 500 + 시크릿 포함 오류 응답 + CLI 종료코드 1 검증
  const server500 = await startMockStock03Server({
    morningGet: (_req, url) => {
      const reqDay = url.searchParams.get("day") || todayKst;
      return {
        status: 200,
        body: buildMorningPayload({
          report: { id: reportId, day: reqDay, approvedAt: null, cash: 1000000, equity: 1000000 },
          close: null,
        }),
      };
    },
    morningClosePost: () => ({
      status: 500,
      body: {
        code: "CLOSE_STORAGE_ERR",
        error: `KIS 실패 Bearer ${secretJwt} appkey=${secretAppKey} token=${secretToken} 계좌 ${secretAccount}`,
      },
    }),
  });

  // 4-b) POST /api/morning/close HTTP 400 검증
  const server400 = await startMockStock03Server({
    morningGet: () => ({
      status: 200,
      body: buildMorningPayload({
        report: { id: reportId, day: "2026-12-09", approvedAt: null, cash: 1000000, equity: 1000000 },
        close: null,
      }),
    }),
    morningClosePost: () => ({
      status: 400,
      body: { error: "당일 계획과 공식 거래시간을 확인하세요." },
    }),
  });

  // 4-c) POST /api/morning/close 타임아웃 검증
  const serverTimeout = await startMockStock03Server({
    morningGet: () => ({
      status: 200,
      body: buildMorningPayload({
        report: { id: reportId, day: "2026-12-09", approvedAt: null, cash: 1000000, equity: 1000000 },
        close: null,
      }),
    }),
    morningClosePost: () => ({
      status: 200,
      delayMs: 250,
      body: { message: "too late" },
    }),
  });

  // 4-d) GET /api/morning HTTP 503 실패 시 POST /api/morning/close 0회 호출 및 시크릿 마스킹
  const serverGetFail = await startMockStock03Server({
    morningGet: () => ({
      status: 503,
      body: { error: `upstream failed appsecret=${secretAppKey} account=${secretAccount}` },
    }),
  });

  try {
    const stateFile = path.join(tmpDir, "state.json");

    // 4-a API 호출 검증
    const res500 = await runPostCloseSync({
      baseUrl: server500.baseUrl,
      stateFile,
      isoDate: "2026-12-09",
      now: new Date("2026-12-09T15:40:00+09:00"),
      pollIntervalMs: 10,
    });
    assert.equal(res500.ok, false);
    assert.equal(res500.status, "MORNING_CLOSE_FAILED");
    assert.equal(res500.syncOk, true);
    assert.equal(res500.syncStatus, "succeeded");
    assert.equal(res500.escalateToOrchestrator, true);
    assert.equal(res500.morningClose.ok, false);
    assert.equal(res500.morningClose.attempted, true);
    assert.equal(res500.morningClose.status, "morning_close_http_error");
    assert.equal(res500.morningClose.httpStatus, 500);
    assert.equal(res500.morningClose.reasonCode, "CLOSE_STORAGE_ERR");
    assert.equal(res500.morningClose.reportId, reportId);

    const out500 = JSON.stringify(res500);
    for (const secret of [secretToken, secretJwt, secretAppKey, secretAccount]) {
      assert.equal(out500.includes(secret), false, `시크릿 비노출 위반: ${secret}`);
    }
    assert.equal(out500.includes("[REDACTED]"), true);
    server500.assertNoForbiddenCalls();

    // 4-a CLI 하위 프로세스 종료코드 1 및 격리 stateFile 검증 (당일 KST 기준)
    const cliProc = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          POST_CLOSE_SYNC_CLI,
          "--base-url",
          server500.baseUrl,
          "--iso-date",
          todayKst,
          "--state-file",
          path.join(tmpDir, "cli-state.json"),
          "--poll-interval-ms",
          "10",
        ],
        { env: { ...process.env, HOME: tmpDir }, stdio: ["ignore", "pipe", "pipe"] }
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
    assert.equal(cliProc.status, 1, `CLI는 MORNING_CLOSE_FAILED 시 종료코드 1이어야 함: ${cliProc.stdout}`);
    const cliJson = JSON.parse(cliProc.stdout.trim());
    assert.equal(cliJson.ok, false);
    assert.equal(cliJson.status, "MORNING_CLOSE_FAILED");
    assert.equal(cliJson.syncOk, true);
    assert.equal(cliJson.syncStatus, "succeeded");
    for (const secret of [secretToken, secretJwt, secretAppKey, secretAccount]) {
      assert.equal(cliProc.stdout.includes(secret), false);
    }

    // 4-b HTTP 400 검증
    const res400 = await runPostCloseSync({
      baseUrl: server400.baseUrl,
      stateFile,
      isoDate: "2026-12-09",
      now: new Date("2026-12-09T15:40:00+09:00"),
      pollIntervalMs: 10,
    });
    assert.equal(res400.ok, false);
    assert.equal(res400.status, "MORNING_CLOSE_FAILED");
    assert.equal(res400.syncOk, true);
    assert.equal(res400.morningClose.status, "morning_close_http_error");
    assert.equal(res400.morningClose.httpStatus, 400);
    server400.assertNoForbiddenCalls();

    // 4-c 타임아웃 검증
    const resTimeout = await runPostCloseSync({
      baseUrl: serverTimeout.baseUrl,
      stateFile,
      isoDate: "2026-12-09",
      now: new Date("2026-12-09T15:40:00+09:00"),
      pollIntervalMs: 10,
      morningTimeoutMs: 60,
    });
    assert.equal(resTimeout.ok, false);
    assert.equal(resTimeout.status, "MORNING_CLOSE_FAILED");
    assert.equal(resTimeout.syncOk, true);
    assert.equal(resTimeout.escalateToOrchestrator, true);
    assert.equal(resTimeout.morningClose.ok, false);
    assert.equal(resTimeout.morningClose.attempted, true);
    assert.equal(resTimeout.morningClose.status, "morning_close_timeout");
    assert.equal(resTimeout.morningClose.httpStatus, null);
    assert.equal(resTimeout.morningClose.reasonCode, "TIMEOUT");
    serverTimeout.assertNoForbiddenCalls();

    // 4-d GET /api/morning 503 실패 검증
    const resGetFail = await runPostCloseSync({
      baseUrl: serverGetFail.baseUrl,
      stateFile,
      isoDate: "2026-12-09",
      now: new Date("2026-12-09T15:40:00+09:00"),
      pollIntervalMs: 10,
    });
    assert.equal(resGetFail.ok, false);
    assert.equal(resGetFail.status, "MORNING_CLOSE_FAILED");
    assert.equal(resGetFail.syncOk, true);
    assert.equal(resGetFail.morningClose.attempted, false);
    assert.equal(resGetFail.morningClose.status, "morning_fetch_http_error");
    assert.equal(resGetFail.morningClose.httpStatus, 503);
    assert.equal(JSON.stringify(resGetFail).includes(secretAppKey), false);
    assert.equal(JSON.stringify(resGetFail).includes(secretAccount), false);
    const getFailCloseCalls = serverGetFail.requests.filter(
      (r) => r.method === "POST" && r.pathname === "/api/morning/close"
    );
    assert.equal(getFailCloseCalls.length, 0);
    serverGetFail.assertNoForbiddenCalls();
  } finally {
    await Promise.all([server500.close(), server400.close(), serverTimeout.close(), serverGetFail.close()]);
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("8. [시나리오 5 · Major 1] 승인·주문·무장 0건, KRX 휴장일·스킵 가드, 실제 동일일 재실행(새 run → already_closed) 및 409 COLLECTION_ACTIVE 실패를 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "post-close-sync-s5-"));
  const reportId = "550e8400-e29b-41d4-a716-446655440005";

  // 1) KRX 휴장일 픽스처 준비
  const calendarFile = path.join(tmpDir, "krx-calendar.ts");
  await writeFile(
    calendarFile,
    "export const isCalendarSnapshotFresh = (y: number) => y === 2026;\nconst holidays = new Set('0101 1225'.split(' '));\n",
    "utf8"
  );

  // 2) BEFORE_CLOSE_BUFFER(status: skipped) mock 서버
  const serverSkipped = await startMockStock03Server({
    syncPost: () => ({
      status: 200,
      body: { runId: "run_skip_1", status: "skipped", reasonCode: "BEFORE_CLOSE_BUFFER" },
    }),
    syncPollGet: () => ({
      status: 200,
      body: {
        active: null,
        runs: [{ runId: "run_skip_1", status: "skipped", reasonCode: "BEFORE_CLOSE_BUFFER" }],
      },
    }),
  });

  // 3) 실제 동일일 재실행 경로(1차: 새 run succeeded → closed, 2차: 새 run succeeded → already_closed)
  let rerunSeq = 0;
  let storedClose = null;
  const serverRerun = await startMockStock03Server({
    syncPost: () => {
      rerunSeq += 1;
      return { status: 202, body: { runId: `run_rerun_${rerunSeq}` } };
    },
    syncPollGet: () => ({
      status: 200,
      body: {
        active: null,
        runs: [
          {
            runId: `run_rerun_${rerunSeq}`,
            status: "succeeded",
            targetDate: "2026-12-09",
            masterRefreshed: true,
            calendarVerified: true,
            totalSymbols: 10,
            succeededSymbols: 10,
            failedSymbols: 0,
            reasonCode: null,
          },
        ],
      },
    }),
    morningGet: () => ({
      status: 200,
      body: buildMorningPayload({
        report: { id: reportId, day: "2026-12-09", approvedAt: null, cash: 5000000, equity: 10200000 },
        close: storedClose,
        closeWarning: null,
      }),
    }),
    morningClosePost: () => {
      storedClose = buildMorningCloseRecord(10200000);
      return { status: 200, body: { message: "장후 계좌와 보유 유지 결과를 기록했습니다." } };
    },
  });

  // 4) 실제 409 COLLECTION_ACTIVE 응답은 하드 실패(ok: false, 에스컬레이션)로 처리
  const serverConflict = await startMockStock03Server({
    syncPost: () => ({
      status: 409,
      body: { reasonCode: "COLLECTION_ACTIVE", error: "다른 시세 수집이 진행 중입니다." },
    }),
  });

  try {
    const stateFile = path.join(tmpDir, "state.json");

    // KRX 확정 공휴일(2026-12-25) & 주말(2026-12-12) 가드: HTTP 요청 0건으로 즉시 스킵
    for (const nonTradingDate of ["2026-12-12", "2026-12-25"]) {
      const resGuard = await runPostCloseSync({
        baseUrl: serverSkipped.baseUrl,
        stateFile,
        isoDate: nonTradingDate,
        now: new Date(`${nonTradingDate}T15:40:00+09:00`),
        checkKrxTradingDay: true,
        calendarPath: calendarFile,
      });
      assert.equal(resGuard.ok, true);
      assert.equal(resGuard.status, "NON_TRADING_DAY");
      assert.equal(resGuard.escalateToOrchestrator, false);
      assert.equal(resGuard.morningClose.attempted, false);
      assert.equal(resGuard.morningClose.status, "skipped_non_trading_day");
    }
    assert.equal(serverSkipped.requests.length, 0, "KRX 비거래일 가드 통과 전 HTTP 요청이 발생하면 안 됨");

    // sync status === "skipped" (BEFORE_CLOSE_BUFFER) 시 /api/morning* 호출 0건
    const resSkipped = await runPostCloseSync({
      baseUrl: serverSkipped.baseUrl,
      stateFile,
      isoDate: "2026-12-09",
      now: new Date("2026-12-09T15:40:00+09:00"),
      pollIntervalMs: 10,
    });
    assert.equal(resSkipped.ok, true);
    assert.equal(resSkipped.status, "skipped");
    assert.equal(resSkipped.morningClose.attempted, false);
    assert.equal(resSkipped.morningClose.status, "skipped_sync_not_succeeded");
    assert.equal(serverSkipped.requests.filter((r) => r.pathname.startsWith("/api/morning")).length, 0);
    serverSkipped.assertNoForbiddenCalls();

    // 실제 동일일 2회 연속 실행: 1회차 closed, 2회차 새 run succeeded → already_closed (총 POST /api/morning/close === 1)
    const run1 = await runPostCloseSync({
      baseUrl: serverRerun.baseUrl,
      stateFile,
      isoDate: "2026-12-09",
      now: new Date("2026-12-09T15:40:00+09:00"),
      pollIntervalMs: 10,
    });
    assert.equal(run1.ok, true);
    assert.equal(run1.runId, "run_rerun_1");
    assert.equal(run1.morningClose.status, "closed");
    assert.equal(run1.morningClose.attempted, true);

    const run2 = await runPostCloseSync({
      baseUrl: serverRerun.baseUrl,
      stateFile,
      isoDate: "2026-12-09",
      now: new Date("2026-12-09T15:42:00+09:00"),
      pollIntervalMs: 10,
    });
    assert.equal(run2.ok, true);
    assert.equal(run2.runId, "run_rerun_2");
    assert.equal(run2.morningClose.status, "already_closed");
    assert.equal(run2.morningClose.attempted, false);
    assert.equal(
      serverRerun.requests.filter((r) => r.method === "POST" && r.pathname === "/api/morning/close").length,
      1
    );
    serverRerun.assertNoForbiddenCalls();

    // 409 COLLECTION_ACTIVE는 하드 실패 + /api/morning* 호출 0건
    const resConflict = await runPostCloseSync({
      baseUrl: serverConflict.baseUrl,
      stateFile,
      isoDate: "2026-12-09",
      now: new Date("2026-12-09T15:40:00+09:00"),
    });
    assert.equal(resConflict.ok, false);
    assert.equal(resConflict.status, "COLLECTION_ACTIVE");
    assert.equal(resConflict.escalateToOrchestrator, true);
    assert.equal(resConflict.morningClose.attempted, false);
    assert.equal(serverConflict.requests.filter((r) => r.pathname.startsWith("/api/morning")).length, 0);
    serverConflict.assertNoForbiddenCalls();

    // sanitizeErrorText 단위 검증 (URL userinfo, 쿼리 시크릿, JSON 키, 계좌번호, 멀티라인 제거)
    const rawDirty =
      'http://admin:pass123@127.0.0.1/api?api_key=XYZ999&token=ABC888\n{"appsecret":"TopSecretVal"}\t계좌번호: 50123456-01';
    const cleaned = sanitizeErrorText(rawDirty);
    for (const leaked of ["admin:pass123", "XYZ999", "ABC888", "TopSecretVal", "50123456-01", "\n", "\t"]) {
      assert.equal(cleaned.includes(leaked), false, `sanitizeErrorText 누수: ${leaked}`);
    }
    assert.equal(cleaned.includes("[REDACTED]"), true);
  } finally {
    await Promise.all([serverSkipped.close(), serverRerun.close(), serverConflict.close()]);
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("9. [Major 2 · Minor 1] 미완성 마감(close.hold === null) 재마감 1회 허용 및 closeWarning.canClose === false 사전 스킵을 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "post-close-sync-r1-m2-"));
  const reportId = "550e8400-e29b-41d4-a716-446655440009";

  // 1) close.hold === null (미완성 마감) + closeWarning.canClose === true → 재마감 1회 호출
  const serverIncomplete = await startMockStock03Server({
    morningGet: () => ({
      status: 200,
      body: buildMorningPayload({
        report: { id: reportId, day: "2026-12-09", approvedAt: "2026-12-09T00:05:00.000Z", cash: 5000000, equity: 10200000 },
        close: buildMorningCloseRecord(null),
        closeWarning: {
          missing: true,
          reason: "incomplete",
          canClose: true,
          reasonCode: "MISSING_CLOSE",
          reasons: ["보유 유지 평가액이 없어 장후 마감이 미완성입니다."],
        },
      }),
    }),
    morningClosePost: (_req, body) => {
      assert.deepEqual(body, { id: reportId });
      return { status: 200, body: { message: "장후 계좌와 보유 유지 결과를 기록했습니다." } };
    },
  });

  // 2) closeWarning.canClose === false (예: MISSING_BALANCE) → 400 실패 없이 morning_close_blocked 스킵
  const serverBlocked = await startMockStock03Server({
    morningGet: () => ({
      status: 200,
      body: buildMorningPayload({
        report: { id: reportId, day: "2026-12-09", approvedAt: "2026-12-09T00:05:00.000Z", cash: null, equity: null },
        close: null,
        closeWarning: {
          missing: true,
          reason: "missing",
          canClose: false,
          reasonCode: "MISSING_BALANCE",
          reasons: ["장후 마감 기록이 없습니다.", "장전 잔고가 없어 마감할 수 없습니다."],
        },
      }),
    }),
  });

  try {
    const stateFile = path.join(tmpDir, "state.json");

    const resIncomplete = await runPostCloseSync({
      baseUrl: serverIncomplete.baseUrl,
      stateFile,
      isoDate: "2026-12-09",
      now: new Date("2026-12-09T15:40:00+09:00"),
      pollIntervalMs: 10,
    });
    assert.equal(resIncomplete.ok, true);
    assert.equal(resIncomplete.status, "succeeded");
    assert.equal(resIncomplete.morningClose.ok, true);
    assert.equal(resIncomplete.morningClose.attempted, true);
    assert.equal(resIncomplete.morningClose.status, "closed");
    assert.equal(
      serverIncomplete.requests.filter((r) => r.method === "POST" && r.pathname === "/api/morning/close").length,
      1
    );
    serverIncomplete.assertNoForbiddenCalls();

    const resBlocked = await runPostCloseSync({
      baseUrl: serverBlocked.baseUrl,
      stateFile,
      isoDate: "2026-12-09",
      now: new Date("2026-12-09T15:40:00+09:00"),
      pollIntervalMs: 10,
    });
    assert.equal(resBlocked.ok, true);
    assert.equal(resBlocked.status, "succeeded");
    assert.equal(resBlocked.escalateToOrchestrator, false);
    assert.equal(resBlocked.morningClose.ok, true);
    assert.equal(resBlocked.morningClose.attempted, false);
    assert.equal(resBlocked.morningClose.status, "morning_close_blocked");
    assert.equal(resBlocked.morningClose.reasonCode, "MISSING_BALANCE");
    assert.equal(
      serverBlocked.requests.filter((r) => r.method === "POST" && r.pathname === "/api/morning/close").length,
      0
    );
    serverBlocked.assertNoForbiddenCalls();
  } finally {
    await Promise.all([serverIncomplete.close(), serverBlocked.close()]);
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("10. [Major 3 · Minor 2·3 · Nit 1·2] 폴링 타임아웃(SYNC_TIMEOUT), 기본 타임아웃 60s, 당일 외 isoDate·report.day 불일치 스킵 및 1MiB 응답 상한을 검증한다", async () => {
  assert.equal(DEFAULT_MORNING_TIMEOUT_MS, 60_000);
  assert.equal(MAX_RESPONSE_BYTES, 1024 * 1024);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "post-close-sync-r1-m3-"));
  const reportId = "550e8400-e29b-41d4-a716-446655440010";

  // 1) 폴링 타임아웃(계속 running 상태 유지) → SYNC_TIMEOUT 실패·에스컬레이션
  const serverRunningTimeout = await startMockStock03Server({
    syncPost: () => ({ status: 202, body: { runId: "run_stuck_1" } }),
    syncPollGet: () => ({
      status: 200,
      body: {
        active: { runId: "run_stuck_1", status: "running" },
        runs: [{ runId: "run_stuck_1", status: "running", targetDate: "2026-12-09" }],
      },
    }),
  });

  // 2) report.day 불일치 방어 (요청 2026-12-09, 응답 report.day 2026-12-08)
  const serverDateMismatch = await startMockStock03Server({
    morningGet: () => ({
      status: 200,
      body: buildMorningPayload({
        report: { id: reportId, day: "2026-12-08", approvedAt: null, cash: 5000000, equity: 10200000 },
        close: null,
      }),
    }),
  });

  // 3) 응답 본문 크기 상한 초과(1 MiB 초과) 방어
  const oversizedPayload = JSON.stringify({
    report: { id: reportId, day: "2026-12-09", pad: "A".repeat(MAX_RESPONSE_BYTES + 1024) },
    close: null,
  });
  const serverOversized = await startMockStock03Server({
    morningGet: () => ({
      status: 200,
      rawString: oversizedPayload,
    }),
  });

  try {
    const stateFile = path.join(tmpDir, "state.json");

    // 10-a) 폴링 타임아웃 → SYNC_TIMEOUT (ok: false, escalateToOrchestrator: true, /api/morning* 0회)
    let pollTimeoutClockMs = 1_000_000;
    const resPollTimeout = await runPostCloseSync({
      baseUrl: serverRunningTimeout.baseUrl,
      stateFile,
      isoDate: "2026-12-09",
      now: new Date("2026-12-09T15:40:00+09:00"),
      pollIntervalMs: 250,
      maxWaitMs: 1_000,
      nowMsImpl: () => pollTimeoutClockMs,
      sleepImpl: async (ms) => {
        pollTimeoutClockMs += ms;
      },
    });
    assert.equal(resPollTimeout.ok, false);
    assert.equal(resPollTimeout.status, "SYNC_TIMEOUT");
    assert.equal(resPollTimeout.syncOk, false);
    assert.equal(resPollTimeout.syncStatus, "SYNC_TIMEOUT");
    assert.equal(resPollTimeout.reasonCode, "SYNC_TIMEOUT");
    assert.equal(resPollTimeout.escalateToOrchestrator, true);
    assert.equal(resPollTimeout.morningClose.attempted, false);
    assert.equal(resPollTimeout.morningClose.status, "skipped_sync_failed");
    assert.equal(
      serverRunningTimeout.requests.filter((r) => r.pathname.startsWith("/api/morning")).length,
      0
    );
    serverRunningTimeout.assertNoForbiddenCalls();

    // 10-b) 당일 외 --iso-date (요청 2026-12-08, 당일 KST 2026-12-09) → skipped_non_today + /api/morning* 0회
    const resNonToday = await runPostCloseSync({
      baseUrl: serverDateMismatch.baseUrl,
      stateFile,
      isoDate: "2026-12-08",
      now: new Date("2026-12-09T15:40:00+09:00"),
      pollIntervalMs: 10,
    });
    assert.equal(resNonToday.ok, true);
    assert.equal(resNonToday.status, "succeeded");
    assert.equal(resNonToday.escalateToOrchestrator, false);
    assert.equal(resNonToday.morningClose.attempted, false);
    assert.equal(resNonToday.morningClose.status, "skipped_non_today");
    assert.equal(resNonToday.morningClose.reasonCode, "NON_TODAY_ISO_DATE");
    assert.equal(serverDateMismatch.requests.filter((r) => r.pathname.startsWith("/api/morning")).length, 0);

    // 10-c) report.day !== isoDate 방어 → morning_report_date_mismatch + POST /api/morning/close 0회
    const resMismatch = await runPostCloseSync({
      baseUrl: serverDateMismatch.baseUrl,
      stateFile,
      isoDate: "2026-12-09",
      now: new Date("2026-12-09T15:40:00+09:00"),
      pollIntervalMs: 10,
    });
    assert.equal(resMismatch.ok, true);
    assert.equal(resMismatch.status, "succeeded");
    assert.equal(resMismatch.morningClose.attempted, false);
    assert.equal(resMismatch.morningClose.status, "morning_report_date_mismatch");
    assert.equal(resMismatch.morningClose.reasonCode, "REPORT_DATE_MISMATCH");
    assert.equal(
      serverDateMismatch.requests.filter((r) => r.method === "POST" && r.pathname === "/api/morning/close").length,
      0
    );
    serverDateMismatch.assertNoForbiddenCalls();

    // 10-d) 1 MiB 초과 응답 본문 상한 방어 → RESPONSE_TOO_LARGE + POST /api/morning/close 0회
    const resOversized = await runPostCloseSync({
      baseUrl: serverOversized.baseUrl,
      stateFile,
      isoDate: "2026-12-09",
      now: new Date("2026-12-09T15:40:00+09:00"),
      pollIntervalMs: 10,
    });
    assert.equal(resOversized.ok, false);
    assert.equal(resOversized.status, "MORNING_CLOSE_FAILED");
    assert.equal(resOversized.syncOk, true);
    assert.equal(resOversized.morningClose.attempted, false);
    assert.equal(resOversized.morningClose.status, "morning_fetch_error");
    assert.equal(resOversized.morningClose.reasonCode, "RESPONSE_TOO_LARGE");
    assert.equal(
      serverOversized.requests.filter((r) => r.method === "POST" && r.pathname === "/api/morning/close").length,
      0
    );
    serverOversized.assertNoForbiddenCalls();
  } finally {
    await Promise.all([
      serverRunningTimeout.close(),
      serverDateMismatch.close(),
      serverOversized.close(),
    ]);
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("11. [R2 보완] GET /api/state는 1 MiB 초과(16 MiB 이내) 응답을 정상 통과시키고 상한 초과 시 4304_DOWN이 아닌 STATE_RESPONSE_TOO_LARGE(종료코드 1·즉시 에스컬레이션)로 분류한다", async () => {
  assert.equal(MAX_STATE_RESPONSE_BYTES, 16 * 1024 * 1024);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "post-close-sync-r2-state-"));
  const reportId = "550e8400-e29b-41d4-a716-446655440011";

  // 1) 1.2 MiB 크기의 실제 /api/state(최대 1000건 이벤트 모사) → MAX_STATE_RESPONSE_BYTES(16 MiB) 이내 정상 통과
  const largeValidStateRaw = JSON.stringify({
    connection: { configured: true, balance: { ok: true, cash: 50000000 } },
    events: Array.from({ length: 1000 }, (_, i) => ({
      id: `evt-${i}`,
      message: "E".repeat(1200),
    })),
  });
  assert.ok(
    Buffer.byteLength(largeValidStateRaw, "utf8") > MAX_RESPONSE_BYTES,
    "테스트 픽스처 /api/state 크기가 1 MiB를 초과해야 함"
  );
  assert.ok(
    Buffer.byteLength(largeValidStateRaw, "utf8") < MAX_STATE_RESPONSE_BYTES,
    "테스트 픽스처 /api/state 크기가 16 MiB 이내여야 함"
  );

  const serverLargeValidState = await startMockStock03Server({
    stateGet: () => ({ status: 200, rawString: largeValidStateRaw }),
    morningGet: () => ({
      status: 200,
      body: buildMorningPayload({
        report: { id: reportId, day: "2026-12-09", approvedAt: null, cash: 5000000, equity: 10200000 },
        close: null,
      }),
    }),
  });

  // 2) 16 MiB 초과 /api/state 응답 → STATE_RESPONSE_TOO_LARGE(ok: false, escalate: true, CLI exit 1)
  const overLimitStateRaw = `{"connection":{"configured":true},"pad":"${"S".repeat(MAX_STATE_RESPONSE_BYTES + 2048)}"}`;
  const serverOverState = await startMockStock03Server({
    stateGet: () => ({ status: 200, rawString: overLimitStateRaw }),
  });

  try {
    const validStateFile = path.join(tmpDir, "valid-state.json");
    const resLargeValid = await runPostCloseSync({
      baseUrl: serverLargeValidState.baseUrl,
      stateFile: validStateFile,
      isoDate: "2026-12-09",
      now: new Date("2026-12-09T15:40:00+09:00"),
      pollIntervalMs: 10,
    });
    assert.equal(resLargeValid.ok, true);
    assert.equal(resLargeValid.status, "succeeded");
    assert.equal(resLargeValid.syncOk, true);
    assert.equal(resLargeValid.morningClose.status, "closed");
    assert.equal(resLargeValid.morningClose.attempted, true);
    serverLargeValidState.assertNoForbiddenCalls();

    // 상한 초과(커스텀 stateMaxResponseBytes 및 기본 16 MiB 초과) → 4304_DOWN 오분류 금지, 즉시 에스컬레이션
    const overStateFile = path.join(tmpDir, "over-state.json");
    const resOver = await runPostCloseSync({
      baseUrl: serverLargeValidState.baseUrl,
      stateFile: overStateFile,
      isoDate: "2026-12-09",
      now: new Date("2026-12-09T15:40:00+09:00"),
      stateMaxResponseBytes: 1024,
    });
    assert.equal(resOver.ok, false);
    assert.equal(resOver.status, "STATE_RESPONSE_TOO_LARGE");
    assert.equal(resOver.syncOk, false);
    assert.equal(resOver.syncStatus, "STATE_RESPONSE_TOO_LARGE");
    assert.equal(resOver.escalateToOrchestrator, true);
    assert.equal(resOver.morningClose.attempted, false);
    assert.equal(resOver.morningClose.reasonCode, "STATE_RESPONSE_TOO_LARGE");
    assert.equal(existsSync(overStateFile), false, "STATE_RESPONSE_TOO_LARGE 시 4304_DOWN 연일 상태를 기록하면 안 됨");

    // CLI 하위 프로세스에서도 기본 16 MiB 초과 시 종료코드 1 + STATE_RESPONSE_TOO_LARGE 검증
    const cliProc = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          POST_CLOSE_SYNC_CLI,
          "--base-url",
          serverOverState.baseUrl,
          "--state-file",
          path.join(tmpDir, "cli-over-state.json"),
        ],
        { env: { ...process.env, HOME: tmpDir }, stdio: ["ignore", "pipe", "pipe"] }
      );
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (chunk) => {
        stdout += String(chunk);
      });
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
    assert.equal(cliProc.status, 1, `STATE_RESPONSE_TOO_LARGE는 종료코드 1이어야 함: ${cliProc.stdout}`);
    const cliJson = JSON.parse(cliProc.stdout.trim());
    assert.equal(cliJson.ok, false);
    assert.equal(cliJson.status, "STATE_RESPONSE_TOO_LARGE");
    assert.equal(cliJson.escalateToOrchestrator, true);
    assert.equal(serverOverState.requests.filter((r) => r.pathname !== "/api/state").length, 0);
    serverOverState.assertNoForbiddenCalls();
  } finally {
    await Promise.all([serverLargeValidState.close(), serverOverState.close()]);
    await rm(tmpDir, { recursive: true, force: true });
  }
});

/**
 * `post-close-sync.mjs` CLI를 격리된 HOME 환경에서 실행하고 종료 코드·stdout·stderr를 수집한다.
 * @param {string[]} cliArgs
 * @param {string} homeDir
 */
function runPostCloseSyncCli(cliArgs, homeDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [POST_CLOSE_SYNC_CLI, ...cliArgs], {
      env: { ...process.env, HOME: homeDir },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("12. [item:535 PR-2] 기본 limit=35·maxWaitMs=180_000 정렬 및 명시적 --limit 하위 호환을 검증한다", async () => {
  assert.equal(DEFAULT_SYNC_LIMIT, 35);
  assert.equal(DEFAULT_MAX_WAIT_MS, 180_000);
  assert.equal(MIN_MAX_WAIT_MS, 1_000);
  assert.equal(MAX_MAX_WAIT_MS, 1_800_000);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "post-close-sync-535-defaults-"));
  const server = await startMockStock03Server();

  try {
    const stateFile = path.join(tmpDir, "state.json");

    // 1) 기본 호출: limit 생략 시 POST /api/data/sync에 limit=35 전송
    const resDefault = await runPostCloseSync({
      baseUrl: server.baseUrl,
      stateFile,
      isoDate: "2026-12-10",
      now: new Date("2026-12-10T15:40:00+09:00"),
      pollIntervalMs: 10,
    });
    assert.equal(resDefault.ok, true);
    assert.equal(resDefault.status, "succeeded");

    const syncPosts = () => server.requests.filter((r) => r.method === "POST" && r.pathname === "/api/data/sync");
    assert.equal(syncPosts().length, 1);
    assert.deepEqual(syncPosts()[0].body, {
      trigger: "post_close",
      limit: 35,
      includeMaster: true,
    });

    // 2) 명시적 --limit 30 CLI 인자 하위 호환 (기존 값 30 전달 확인)
    const cliCompat = await runPostCloseSyncCli(
      [
        "--base-url",
        server.baseUrl,
        "--limit",
        "30",
        "--iso-date",
        "2026-12-08",
        "--state-file",
        path.join(tmpDir, "cli-compat-state.json"),
        "--poll-interval-ms",
        "10",
      ],
      tmpDir
    );
    assert.equal(cliCompat.status, 0, `명시적 --limit 30 CLI 실행 실패: ${cliCompat.stdout} ${cliCompat.stderr}`);
    assert.equal(syncPosts().length, 2);
    assert.deepEqual(syncPosts()[1].body, {
      trigger: "post_close",
      limit: 30,
      includeMaster: true,
    });

    // 3) CLI --limit 생략 시 기본값 35 전송 확인
    const cliDefault = await runPostCloseSyncCli(
      [
        "--base-url",
        server.baseUrl,
        "--iso-date",
        "2026-12-08",
        "--state-file",
        path.join(tmpDir, "cli-default-state.json"),
        "--poll-interval-ms",
        "10",
      ],
      tmpDir
    );
    assert.equal(cliDefault.status, 0, `기본 CLI 실행 실패: ${cliDefault.stdout} ${cliDefault.stderr}`);
    assert.equal(syncPosts().length, 3);
    assert.deepEqual(syncPosts()[2].body, {
      trigger: "post_close",
      limit: 35,
      includeMaster: true,
    });

    // 4) --help 출력에 정렬된 기본값(--limit 35, --max-wait-ms 180000) 노출 확인
    const helpProc = await runPostCloseSyncCli(["--help"], tmpDir);
    assert.equal(helpProc.status, 0);
    assert.equal(helpProc.stdout.includes("--limit 35"), true);
    assert.equal(helpProc.stdout.includes("--max-wait-ms 180000"), true);
    server.assertNoForbiddenCalls();

    // 5) runPostCloseSync 런타임 기본 maxWaitMs(180_000ms) 동작 검증 (가상 시계·sleep)
    let fakeNowTimeout = 0;
    const timeoutSleeps = [];
    const mockRunningFetch = async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith("/api/state")) {
        return new Response(JSON.stringify({ connection: { configured: true, balance: { ok: true } } }), {
          status: 200,
        });
      }
      if (u.endsWith("/api/data/sync") && init.method === "POST") {
        return new Response(JSON.stringify({ runId: "run_default_wait_timeout" }), { status: 202 });
      }
      if (u.includes("/api/data/sync?limit=5")) {
        return new Response(
          JSON.stringify({
            active: { runId: "run_default_wait_timeout", status: "running" },
            runs: [{ runId: "run_default_wait_timeout", status: "running" }],
          }),
          { status: 200 }
        );
      }
      return new Response("not found", { status: 404 });
    };
    const resDefaultRuntimeTimeout = await runPostCloseSync({
      stateFile: path.join(tmpDir, "runtime-default-timeout-state.json"),
      isoDate: "2026-12-10",
      now: new Date("2026-12-10T15:40:00+09:00"),
      pollIntervalMs: 60_000,
      fetchImpl: mockRunningFetch,
      nowMsImpl: () => fakeNowTimeout,
      sleepImpl: async (ms) => {
        timeoutSleeps.push(ms);
        fakeNowTimeout += ms;
      },
    });
    assert.deepEqual(timeoutSleeps, [60_000, 60_000, 60_000]);
    assert.equal(fakeNowTimeout, 180_000);
    assert.equal(resDefaultRuntimeTimeout.ok, false);
    assert.equal(resDefaultRuntimeTimeout.status, "SYNC_TIMEOUT");
    assert.match(resDefaultRuntimeTimeout.reason, /180000ms/);

    // 6) maxWaitMs 생략 시 t = 179_500에 완료되는 작업은 기존 60s/90s가 아닌 180s까지 대기해 성공 수거
    let fakeNowLateSuccess = 0;
    const mockLateSuccessFetch = async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith("/api/state")) {
        return new Response(JSON.stringify({ connection: { configured: true, balance: { ok: true } } }), {
          status: 200,
        });
      }
      if (u.endsWith("/api/data/sync") && init.method === "POST") {
        return new Response(JSON.stringify({ runId: "run_default_wait_ok" }), { status: 202 });
      }
      if (u.includes("/api/data/sync?limit=5")) {
        if (fakeNowLateSuccess < 179_500) {
          return new Response(
            JSON.stringify({
              active: { runId: "run_default_wait_ok", status: "running" },
              runs: [{ runId: "run_default_wait_ok", status: "running" }],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            active: null,
            runs: [
              {
                runId: "run_default_wait_ok",
                status: "succeeded",
                targetDate: "2026-12-10",
                masterRefreshed: true,
                calendarVerified: true,
                totalSymbols: 35,
                succeededSymbols: 35,
                failedSymbols: 0,
                reasonCode: null,
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (u.includes("/api/morning")) {
        return new Response(JSON.stringify(buildMorningPayload()), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };
    const resDefaultRuntimeOk = await runPostCloseSync({
      stateFile: path.join(tmpDir, "runtime-default-ok-state.json"),
      isoDate: "2026-12-10",
      now: new Date("2026-12-10T15:40:00+09:00"),
      pollIntervalMs: 59_900,
      fetchImpl: mockLateSuccessFetch,
      nowMsImpl: () => fakeNowLateSuccess,
      sleepImpl: async (ms) => {
        fakeNowLateSuccess += ms;
      },
    });
    assert.equal(fakeNowLateSuccess, 179_700);
    assert.equal(resDefaultRuntimeOk.ok, true);
    assert.equal(resDefaultRuntimeOk.status, "succeeded");
    assert.equal(resDefaultRuntimeOk.runId, "run_default_wait_ok");
  } finally {
    await server.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("13. [item:535 PR-2] --max-wait-ms 정상 파싱과 형식·범위 오류 거부(비정상 종료·시크릿 마스킹)를 검증한다", async () => {
  // 1) 단위 파싱 정상 케이스 (하한·기본·상한·= 구문·생략)
  assert.equal(parseMaxWaitMsArg("1000"), 1_000);
  assert.equal(parseMaxWaitMsArg("180000"), 180_000);
  assert.equal(parseMaxWaitMsArg("1800000"), 1_800_000);

  const parsedSpace = parseCliArgs(["--max-wait-ms", "240000", "--limit", "40"]);
  assert.equal(parsedSpace.maxWaitMs, 240_000);
  assert.equal(parsedSpace.limit, 40);

  const parsedEq = parseCliArgs(["--max-wait-ms=120000", "--limit=25"]);
  assert.equal(parsedEq.maxWaitMs, 120_000);
  assert.equal(parsedEq.limit, 25);

  const parsedOmitted = parseCliArgs([]);
  assert.equal(parsedOmitted.maxWaitMs, undefined);
  assert.equal(parsedOmitted.limit, undefined);

  // 2) 단위 파싱 오류 케이스 (누락·음수·0·하한 미만·상한 초과·소수·문자열·지수표기)
  const invalidArgVectors = [
    ["--max-wait-ms"],
    ["--max-wait-ms="],
    ["--max-wait-ms", ""],
    ["--max-wait-ms", "--check-krx-day"],
    ["--max-wait-ms", "0"],
    ["--max-wait-ms", "-5000"],
    ["--max-wait-ms", "999"],
    ["--max-wait-ms", "1800001"],
    ["--max-wait-ms", "999999999999"],
    ["--max-wait-ms", "12.5"],
    ["--max-wait-ms", "abc"],
    ["--max-wait-ms", "180000ms"],
    ["--max-wait-ms", "1e5"],
  ];
  for (const argv of invalidArgVectors) {
    assert.throws(
      () => parseCliArgs(argv),
      (err) => err instanceof Error && err.code === "INVALID_MAX_WAIT_MS" && err.message.includes("--max-wait-ms"),
      `잘못된 인자 ${JSON.stringify(argv)}는 INVALID_MAX_WAIT_MS로 거부되어야 함`
    );
  }

  // 3) 프로그래밍 API runPostCloseSync의 잘못된 maxWaitMs(범위 미달·초과·0·음수·NaN·Infinity·비숫자) 거부 및 경계 허용 검증
  let rejectedFetchCalls = 0;
  for (const badMaxWaitMs of [
    999,
    1_800_001,
    0,
    -1,
    -100,
    Number.NaN,
    Number.POSITIVE_INFINITY,
    Number.NEGATIVE_INFINITY,
    "1000",
  ]) {
    await assert.rejects(
      () =>
        runPostCloseSync({
          maxWaitMs: badMaxWaitMs,
          fetchImpl: async () => {
            rejectedFetchCalls += 1;
            throw new Error("should not call fetch");
          },
        }),
      (err) => err instanceof Error && err.code === "INVALID_MAX_WAIT_MS",
      `잘못된 API maxWaitMs(${String(badMaxWaitMs)})는 INVALID_MAX_WAIT_MS로 거부되어야 함`
    );
  }
  assert.equal(rejectedFetchCalls, 0);

  const tmpBoundaryDir = await mkdtemp(path.join(os.tmpdir(), "post-close-sync-bounds-"));
  try {
    for (const validBoundaryMs of [MIN_MAX_WAIT_MS, MAX_MAX_WAIT_MS]) {
      const resBoundary = await runPostCloseSync({
        stateFile: path.join(tmpBoundaryDir, `state-${validBoundaryMs}.json`),
        isoDate: "2026-12-10",
        now: new Date("2026-12-10T15:40:00+09:00"),
        maxWaitMs: validBoundaryMs,
        fetchImpl: async (url, init = {}) => {
          const u = String(url);
          if (u.endsWith("/api/state")) {
            return new Response(JSON.stringify({ connection: { configured: true, balance: { ok: true } } }), {
              status: 200,
            });
          }
          if (u.endsWith("/api/data/sync") && init.method === "POST") {
            return new Response(
              JSON.stringify({ run: { runId: `run_b_${validBoundaryMs}`, status: "succeeded" } }),
              { status: 200 }
            );
          }
          if (u.includes("/api/data/sync?limit=5")) {
            return new Response(
              JSON.stringify({
                active: null,
                runs: [{ runId: `run_b_${validBoundaryMs}`, status: "succeeded" }],
              }),
              { status: 200 }
            );
          }
          if (u.includes("/api/morning")) {
            return new Response(JSON.stringify(buildMorningPayload()), { status: 200 });
          }
          return new Response("not found", { status: 404 });
        },
      });
      assert.equal(resBoundary.ok, true);
      assert.equal(resBoundary.status, "succeeded");
    }
  } finally {
    await rm(tmpBoundaryDir, { recursive: true, force: true });
  }

  // 4) 실제 CLI 하위 프로세스: 잘못된 --max-wait-ms 입력 시 비정상 종료(exit 1)·명확한 에러·HTTP 0회·시크릿 마스킹
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "post-close-sync-535-invalid-"));
  const server = await startMockStock03Server();
  const secretToken = "ghp_SuperSecretTokenValue1234567890";

  try {
    for (const cliArgs of [
      ["--base-url", server.baseUrl, "--max-wait-ms", "999"],
      ["--base-url", server.baseUrl, "--max-wait-ms", "1800001"],
      ["--base-url", server.baseUrl, "--max-wait-ms", "abc"],
      ["--base-url", server.baseUrl, "--max-wait-ms"],
      ["--base-url", server.baseUrl, `--max-wait-ms=${secretToken}`],
    ]) {
      const proc = await runPostCloseSyncCli(cliArgs, tmpDir);
      assert.equal(proc.status, 1, `잘못된 CLI 인자 ${JSON.stringify(cliArgs)}는 exit 1이어야 함`);
      assert.ok(proc.stderr.includes("--max-wait-ms"), `stderr에 명확한 에러 메시지 누락: ${proc.stderr}`);
      const outJson = JSON.parse(proc.stdout.trim());
      assert.equal(outJson.ok, false);
      assert.equal(outJson.status, "INVALID_MAX_WAIT_MS");
      assert.equal(outJson.reasonCode, "INVALID_MAX_WAIT_MS");
      assert.equal(outJson.escalateToOrchestrator, true);
      assert.ok(typeof outJson.reason === "string" && outJson.reason.includes("--max-wait-ms"));
      assert.equal(proc.stdout.includes(secretToken), false, "stdout에 시크릿 원문이 노출되면 안 됨");
      assert.equal(proc.stderr.includes(secretToken), false, "stderr에 시크릿 원문이 노출되면 안 됨");
    }
    assert.equal(server.requests.length, 0, "잘못된 --max-wait-ms 입력 시 서버로 HTTP 요청을 보내면 안 됨");
  } finally {
    await server.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("14. [item:535 PR-2 · 체크리스트 #6] SYNC_TIMEOUT은 클라이언트 폴링 대기만 타임아웃되며 로컬 4304 서버 비동기 작업은 중단되지 않고 계속 진행됨을 실측 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "post-close-sync-535-c6-"));

  // 서버 측 비동기 동기화 작업을 실제로 지연 완료시키는 mock 4304 서버 생성 헬퍼
  const createAsyncSyncServer = async (runId, completeAfterMs) => {
    let serverJobCompleted = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let bgTimer = null;
    const server = await startMockStock03Server({
      syncPost: () => {
        serverJobCompleted = false;
        bgTimer = setTimeout(() => {
          serverJobCompleted = true;
        }, completeAfterMs);
        return { status: 202, body: { runId } };
      },
      syncPollGet: () => {
        if (!serverJobCompleted) {
          return {
            status: 200,
            body: {
              active: { runId, status: "running" },
              runs: [{ runId, status: "running", targetDate: "2026-12-10" }],
            },
          };
        }
        return {
          status: 200,
          body: {
            active: null,
            runs: [
              {
                runId,
                status: "succeeded",
                targetDate: "2026-12-10",
                masterRefreshed: true,
                calendarVerified: true,
                totalSymbols: 35,
                succeededSymbols: 35,
                failedSymbols: 0,
                reasonCode: null,
              },
            ],
          },
        };
      },
    });
    return {
      server,
      isCompleted: () => serverJobCompleted,
      cleanup: async () => {
        if (bgTimer) clearTimeout(bgTimer);
        await server.close();
      },
    };
  };

  const apiMock = await createAsyncSyncServer("run_async_bg_api", 150);
  const cliMock = await createAsyncSyncServer("run_async_bg_cli", 2_000);

  try {
    const stateFile = path.join(tmpDir, "state.json");

    // 1) 프로그래밍 API: 유효 maxWaitMs(1000ms) + 가상 시계로 ~5ms 내 SYNC_TIMEOUT 반환 + 서버 비동기 계속 진행 검증
    let apiClockMs = 0;
    const resTimeout = await runPostCloseSync({
      baseUrl: apiMock.server.baseUrl,
      stateFile,
      isoDate: "2026-12-10",
      now: new Date("2026-12-10T15:40:00+09:00"),
      pollIntervalMs: 250,
      maxWaitMs: 1_000,
      nowMsImpl: () => apiClockMs,
      sleepImpl: async (ms) => {
        apiClockMs += ms;
      },
    });
    assert.equal(resTimeout.ok, false);
    assert.equal(resTimeout.status, "SYNC_TIMEOUT");
    assert.equal(resTimeout.syncOk, false);
    assert.equal(resTimeout.syncStatus, "SYNC_TIMEOUT");
    assert.equal(resTimeout.reasonCode, "SYNC_TIMEOUT");
    assert.equal(resTimeout.escalateToOrchestrator, true);
    assert.equal(resTimeout.timeoutScope, "client_polling_only");
    assert.equal(resTimeout.serverSyncMayStillBeRunning, true);
    assert.equal(typeof resTimeout.reason, "string");
    assert.match(resTimeout.reason, /로컬 4304 서버/);
    assert.match(resTimeout.reason, /중단되지 않고/);
    assert.match(resTimeout.reason, /백그라운드/);
    assert.match(resTimeout.reason, /GET \/api\/data\/sync\?limit=5/);
    assert.match(resTimeout.morningClose.reason, /중단되지 않고/);
    assert.equal(resTimeout.morningClose.attempted, false);
    assert.equal(resTimeout.morningClose.status, "skipped_sync_failed");
    assert.equal(apiMock.isCompleted(), false, "클라이언트 타임아웃 직후에는 서버 비동기 작업이 아직 진행 중이어야 함");
    assert.equal(
      apiMock.server.requests.filter((r) => r.pathname.startsWith("/api/morning")).length,
      0
    );
    apiMock.server.assertNoForbiddenCalls();

    // 클라이언트 타임아웃 반환 이후 서버 비동기 작업이 중단 없이 독립 완료되는지 실측 확인
    assert.equal(
      await waitForCondition(() => apiMock.isCompleted(), 2_000),
      true,
      "클라이언트 타임아웃 이후에도 서버 비동기 작업이 완료되어야 함"
    );
    const afterRes = await fetch(`${apiMock.server.baseUrl}/api/data/sync?limit=5`);
    const afterBody = await afterRes.json();
    assert.equal(afterBody.active, null);
    assert.equal(afterBody.runs[0].runId, "run_async_bg_api");
    assert.equal(afterBody.runs[0].status, "succeeded");
    assert.equal(afterBody.runs[0].totalSymbols, 35);

    // 2) CLI 하위 프로세스: --max-wait-ms 1000 초과 시 exit 1 + SYNC_TIMEOUT + 서버 비동기 독립 완료 실측
    const cliProc = await runPostCloseSyncCli(
      [
        "--base-url",
        cliMock.server.baseUrl,
        "--iso-date",
        "2026-12-10",
        "--state-file",
        path.join(tmpDir, "cli-c6-state.json"),
        "--poll-interval-ms",
        "100",
        "--max-wait-ms",
        "1000",
      ],
      tmpDir
    );
    assert.equal(cliProc.status, 1, `CLI SYNC_TIMEOUT은 exit 1이어야 함: ${cliProc.stdout}`);
    const cliJson = JSON.parse(cliProc.stdout.trim());
    assert.equal(cliJson.ok, false);
    assert.equal(cliJson.status, "SYNC_TIMEOUT");
    assert.equal(cliJson.reasonCode, "SYNC_TIMEOUT");
    assert.equal(cliJson.timeoutScope, "client_polling_only");
    assert.equal(cliJson.serverSyncMayStillBeRunning, true);
    assert.match(cliJson.reason, /중단되지 않고/);
    assert.match(cliJson.morningClose.reason, /중단되지 않고/);
    assert.equal(cliMock.isCompleted(), false, "CLI 타임아웃 종료 직후 서버 작업은 계속 실행 중이어야 함");

    // CLI 종료 후 서버 백그라운드 작업 독립 완료 확인 (조건 대기 폴링으로 CI 타이밍 플레이크 제거)
    assert.equal(
      await waitForCondition(() => cliMock.isCompleted(), 3_000),
      true,
      "CLI 타임아웃 이후에도 서버 백그라운드 작업이 완료되어야 함"
    );
    const cliAfterRes = await fetch(`${cliMock.server.baseUrl}/api/data/sync?limit=5`);
    const cliAfterBody = await cliAfterRes.json();
    assert.equal(cliAfterBody.active, null);
    assert.equal(cliAfterBody.runs[0].runId, "run_async_bg_cli");
    assert.equal(cliAfterBody.runs[0].status, "succeeded");
    cliMock.server.assertNoForbiddenCalls();
  } finally {
    await Promise.all([apiMock.cleanup(), cliMock.cleanup()]);
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("15. [#18 Minor 1] pollIntervalMs > maxWaitMs 클램핑 sleep 직후 +1ms 지터·정각 경계 1회 최종 폴링 성공 및 불필요한 중복 호출 금지를 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "post-close-sync-m1-"));
  try {
    const createMockFetch = (behavior) => {
      let pollCount = 0;
      const fetchImpl = async (url, init = {}) => {
        const u = String(url);
        if (u.endsWith("/api/state")) {
          return new Response(JSON.stringify({ connection: { configured: true, balance: { ok: true } } }), {
            status: 200,
          });
        }
        if (u.endsWith("/api/data/sync") && init.method === "POST") {
          return new Response(JSON.stringify({ runId: "run_m1_test" }), { status: 202 });
        }
        if (u.includes("/api/data/sync?limit=5")) {
          pollCount += 1;
          return behavior(pollCount);
        }
        if (u.includes("/api/morning")) {
          return new Response(JSON.stringify(buildMorningPayload()), { status: 200 });
        }
        return new Response("not found", { status: 404 });
      };
      return { fetchImpl, getPollCount: () => pollCount };
    };

    // 15-a) pollIntervalMs(5000) > maxWaitMs(1000) 클램핑 sleep 후 +1ms 지터로 deadline 초과 시 1회 최종 폴링으로 성공 수거
    let nowJitter = 10_000;
    const sleepsJitter = [];
    const mockJitter = createMockFetch((pollCount) => {
      if (pollCount === 1) {
        return new Response(
          JSON.stringify({
            active: { runId: "run_m1_test", status: "running" },
            runs: [{ runId: "run_m1_test", status: "running" }],
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          active: null,
          runs: [{ runId: "run_m1_test", status: "succeeded", targetDate: "2026-12-10" }],
        }),
        { status: 200 }
      );
    });
    const resJitter = await runPostCloseSync({
      stateFile: path.join(tmpDir, "s-a.json"),
      isoDate: "2026-12-10",
      now: new Date("2026-12-10T15:40:00+09:00"),
      pollIntervalMs: 5_000,
      maxWaitMs: 1_000,
      fetchImpl: mockJitter.fetchImpl,
      nowMsImpl: () => nowJitter,
      sleepImpl: async (ms) => {
        sleepsJitter.push(ms);
        nowJitter += ms + 1;
      },
    });
    assert.deepEqual(sleepsJitter, [1_000]);
    assert.equal(nowJitter, 11_001);
    assert.equal(mockJitter.getPollCount(), 2);
    assert.equal(resJitter.ok, true);
    assert.equal(resJitter.status, "succeeded");

    // 15-b) 정각(0ms 지터, now === deadline) 도착 시에도 1회 최종 폴링으로 성공 수거하고 중복 호출 없음
    let nowExact = 20_000;
    const sleepsExact = [];
    const mockExact = createMockFetch((pollCount) => {
      if (pollCount === 1) {
        return new Response(
          JSON.stringify({
            active: { runId: "run_m1_test", status: "running" },
            runs: [{ runId: "run_m1_test", status: "running" }],
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          active: null,
          runs: [{ runId: "run_m1_test", status: "succeeded", targetDate: "2026-12-10" }],
        }),
        { status: 200 }
      );
    });
    const resExact = await runPostCloseSync({
      stateFile: path.join(tmpDir, "s-b.json"),
      isoDate: "2026-12-10",
      now: new Date("2026-12-10T15:40:00+09:00"),
      pollIntervalMs: 5_000,
      maxWaitMs: 1_000,
      fetchImpl: mockExact.fetchImpl,
      nowMsImpl: () => nowExact,
      sleepImpl: async (ms) => {
        sleepsExact.push(ms);
        nowExact += ms;
      },
    });
    assert.deepEqual(sleepsExact, [1_000]);
    assert.equal(nowExact, 21_000);
    assert.equal(mockExact.getPollCount(), 2);
    assert.equal(resExact.ok, true);
    assert.equal(resExact.status, "succeeded");

    // 15-c) 첫 폴링 도중 remainingMs <= 0이 되어 sleep을 전혀 수행하지 않은 경우 불필요한 최종 폴링 금지
    let nowNoSleep = 30_000;
    const sleepsNone = [];
    const mockNoSleep = createMockFetch(() => {
      nowNoSleep += 1_050;
      return new Response(
        JSON.stringify({
          active: { runId: "run_m1_test", status: "running" },
          runs: [{ runId: "run_m1_test", status: "running" }],
        }),
        { status: 200 }
      );
    });
    const resNoSleep = await runPostCloseSync({
      stateFile: path.join(tmpDir, "s-c.json"),
      isoDate: "2026-12-10",
      now: new Date("2026-12-10T15:40:00+09:00"),
      pollIntervalMs: 5_000,
      maxWaitMs: 1_000,
      fetchImpl: mockNoSleep.fetchImpl,
      nowMsImpl: () => nowNoSleep,
      sleepImpl: async (ms) => {
        sleepsNone.push(ms);
        nowNoSleep += ms;
      },
    });
    assert.deepEqual(sleepsNone, []);
    assert.equal(mockNoSleep.getPollCount(), 1);
    assert.equal(resNoSleep.ok, false);
    assert.equal(resNoSleep.status, "SYNC_TIMEOUT");

    // 15-d) 첫 폴링에서 이미 완료된 경우 추가 폴링·sleep 미호출
    const sleepsImmediate = [];
    const mockImmediate = createMockFetch(() => {
      return new Response(
        JSON.stringify({
          active: null,
          runs: [{ runId: "run_m1_test", status: "succeeded", targetDate: "2026-12-10" }],
        }),
        { status: 200 }
      );
    });
    const resImmediate = await runPostCloseSync({
      stateFile: path.join(tmpDir, "s-d.json"),
      isoDate: "2026-12-10",
      now: new Date("2026-12-10T15:40:00+09:00"),
      pollIntervalMs: 5_000,
      maxWaitMs: 1_000,
      fetchImpl: mockImmediate.fetchImpl,
      nowMsImpl: () => 40_000,
      sleepImpl: async (ms) => {
        sleepsImmediate.push(ms);
      },
    });
    assert.deepEqual(sleepsImmediate, []);
    assert.equal(mockImmediate.getPollCount(), 1);
    assert.equal(resImmediate.ok, true);
    assert.equal(resImmediate.status, "succeeded");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("16. [#18 Minor 2] 폴링 HTTP 요청 timeoutMs의 잔여 데드라인 클램핑과 최종 폴링 짧은 상한 적용을 검증한다", async () => {
  // 16-a) 단위 계산기 검증
  assert.equal(POLL_REQUEST_MAX_TIMEOUT_MS, 8_000);
  assert.equal(FINAL_POLL_MIN_TIMEOUT_MS, 250);
  assert.equal(computePollTimeoutMs(180_000), 8_000);
  assert.equal(computePollTimeoutMs(8_000), 8_000);
  assert.equal(computePollTimeoutMs(3_500), 3_500);
  assert.equal(computePollTimeoutMs(80), 80);
  assert.equal(computePollTimeoutMs(1), 1);
  assert.equal(computePollTimeoutMs(0), 1);
  assert.equal(computePollTimeoutMs(-10), 1);

  assert.equal(computeFinalPollTimeoutMs(10, 1_000), 250);
  assert.equal(computeFinalPollTimeoutMs(2_000, 180_000), 2_000);
  assert.equal(computeFinalPollTimeoutMs(5_000, 1_000), 1_000);
  assert.equal(computeFinalPollTimeoutMs(15_000, 180_000), 8_000);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "post-close-sync-m2-"));
  try {
    // 16-b) 런타임 루프 내 잔여 데드라인(80ms) 클램핑으로 8000ms 매달림 없이 abort됨을 실측 검증
    let nowLoopClamp = 0;
    let pollCountLoop = 0;
    let poll2Aborted = false;
    let poll2ElapsedMs = 0;
    const resLoopClamp = await runPostCloseSync({
      stateFile: path.join(tmpDir, "clamp-loop.json"),
      isoDate: "2026-12-10",
      now: new Date("2026-12-10T15:40:00+09:00"),
      pollIntervalMs: 100,
      maxWaitMs: 1_000,
      nowMsImpl: () => nowLoopClamp,
      sleepImpl: async (ms) => {
        nowLoopClamp += ms;
      },
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u.endsWith("/api/state")) {
          return new Response(JSON.stringify({ connection: { configured: true, balance: { ok: true } } }), {
            status: 200,
          });
        }
        if (u.endsWith("/api/data/sync") && init.method === "POST") {
          return new Response(JSON.stringify({ runId: "run_clamp_loop" }), { status: 202 });
        }
        if (u.includes("/api/data/sync?limit=5")) {
          pollCountLoop += 1;
          if (pollCountLoop === 1) {
            nowLoopClamp = 820;
            return new Response(
              JSON.stringify({
                active: { runId: "run_clamp_loop", status: "running" },
                runs: [{ runId: "run_clamp_loop", status: "running" }],
              }),
              { status: 200 }
            );
          }
          if (pollCountLoop === 2) {
            const started = Date.now();
            return new Promise((_resolve, reject) => {
              const onAbort = () => {
                poll2Aborted = true;
                poll2ElapsedMs = Date.now() - started;
                const err = new Error("aborted");
                err.name = "AbortError";
                reject(err);
              };
              if (init.signal?.aborted) {
                onAbort();
                return;
              }
              init.signal?.addEventListener("abort", onAbort, { once: true });
            });
          }
          return new Response(
            JSON.stringify({
              active: { runId: "run_clamp_loop", status: "running" },
              runs: [{ runId: "run_clamp_loop", status: "running" }],
            }),
            { status: 200 }
          );
        }
        return new Response("not found", { status: 404 });
      },
    });
    assert.equal(poll2Aborted, true, "잔여 80ms 시점의 Poll 2는 8000ms 대기 없이 Abort되어야 함");
    assert.ok(poll2ElapsedMs < 1_000, `Poll 2 클램핑 타임아웃이 1000ms 미만이어야 함(실측=${poll2ElapsedMs}ms)`);
    assert.equal(resLoopClamp.ok, false);
    assert.equal(resLoopClamp.status, "SYNC_TIMEOUT");

    // 16-c) 런타임 최종 1회 확인 폴링도 finalPollTimeoutMs(250ms) 상한으로 클램핑되어 8000ms 매달림 없이 종료
    let nowFinalClamp = 0;
    let pollCountFinal = 0;
    let finalPollAborted = false;
    const finalStart = Date.now();
    const resFinalClamp = await runPostCloseSync({
      stateFile: path.join(tmpDir, "clamp-final.json"),
      isoDate: "2026-12-10",
      now: new Date("2026-12-10T15:40:00+09:00"),
      pollIntervalMs: 50,
      maxWaitMs: 1_000,
      nowMsImpl: () => nowFinalClamp,
      sleepImpl: async (ms) => {
        nowFinalClamp += ms + 1;
      },
      fetchImpl: async (url, init = {}) => {
        const u = String(url);
        if (u.endsWith("/api/state")) {
          return new Response(JSON.stringify({ connection: { configured: true, balance: { ok: true } } }), {
            status: 200,
          });
        }
        if (u.endsWith("/api/data/sync") && init.method === "POST") {
          return new Response(JSON.stringify({ runId: "run_clamp_final" }), { status: 202 });
        }
        if (u.includes("/api/data/sync?limit=5")) {
          pollCountFinal += 1;
          if (pollCountFinal === 1) {
            nowFinalClamp = 990;
            return new Response(
              JSON.stringify({
                active: { runId: "run_clamp_final", status: "running" },
                runs: [{ runId: "run_clamp_final", status: "running" }],
              }),
              { status: 200 }
            );
          }
          return new Promise((_resolve, reject) => {
            const onAbort = () => {
              finalPollAborted = true;
              const err = new Error("aborted");
              err.name = "AbortError";
              reject(err);
            };
            if (init.signal?.aborted) {
              onAbort();
              return;
            }
            init.signal?.addEventListener("abort", onAbort, { once: true });
          });
        }
        return new Response("not found", { status: 404 });
      },
    });
    const finalElapsedMs = Date.now() - finalStart;
    assert.equal(pollCountFinal, 2);
    assert.equal(finalPollAborted, true, "최종 1회 폴링도 finalPollTimeoutMs(250ms) 상한에서 Abort되어야 함");
    assert.ok(finalElapsedMs < 1_500, `최종 폴링 전체 시간이 1500ms 미만이어야 함(실측=${finalElapsedMs}ms)`);
    assert.equal(resFinalClamp.ok, false);
    assert.equal(resFinalClamp.status, "SYNC_TIMEOUT");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
