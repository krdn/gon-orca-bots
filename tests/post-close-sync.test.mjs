import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runPostCloseSync, sanitizeErrorText } from "../src/post-close-sync.mjs";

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
 * 로컬 루프백(`127.0.0.1`, 동적 포트 `0`) mock gon-stock03 HTTP 서버를 기동한다.
 * 모든 요청 경로·헤더·본문을 기록하며 금지 경로 접촉 여부를 추적한다.
 *
 * @param {{
 *   morningGet?: (req: any, url: URL) => Promise<{ status: number, body: unknown, delayMs?: number }> | { status: number, body: unknown, delayMs?: number },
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
        : { status: 200, body: { report: null, close: null } };
      if (out.delayMs) {
        await new Promise((r) => setTimeout(r, out.delayMs));
      }
      if (!res.writableEnded) {
        sendJson(out.status, out.body);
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
        return new Response(JSON.stringify({ report: null, close: null }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const res = await runPostCloseSync({
      stateFile,
      isoDate: "2026-11-28",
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
        return new Response(JSON.stringify({ report: null, close: null }), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const res = await runPostCloseSync({
      stateFile,
      isoDate: "2026-11-30",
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
      body: {
        report: { id: reportId, day: "2026-12-09", cash: 77777777, equity: 88888888 },
        close: null,
      },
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

test("5. [시나리오 2] report !== null && close !== null이면 POST /api/morning/close를 0회 호출한다 (멱등 already_closed)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "post-close-sync-s2-"));
  const reportId = "550e8400-e29b-41d4-a716-446655440002";
  const server = await startMockStock03Server({
    morningGet: () => ({
      status: 200,
      body: {
        report: { id: reportId, day: "2026-12-09" },
        close: { id: reportId, hold: 10200000, equity: 10300000 },
      },
    }),
  });

  try {
    const stateFile = path.join(tmpDir, "state.json");
    const res = await runPostCloseSync({
      baseUrl: server.baseUrl,
      stateFile,
      isoDate: "2026-12-09",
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
      body: { report: null, close: null },
    }),
  });

  try {
    const stateFile = path.join(tmpDir, "state.json");
    const res = await runPostCloseSync({
      baseUrl: server.baseUrl,
      stateFile,
      isoDate: "2026-12-09",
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
  const secretToken = "ghp_SuperSecretTokenValue1234567890";
  const secretJwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJraXMifQ.sigSecret999";
  const secretAppKey = "PSkIsAppKeySecret98765";
  const secretAccount = "50123456-01";

  // 4-a) POST /api/morning/close HTTP 500 + 시크릿 포함 오류 응답 + CLI 종료코드 1 검증
  const server500 = await startMockStock03Server({
    morningGet: () => ({
      status: 200,
      body: { report: { id: reportId, day: "2026-12-09" }, close: null },
    }),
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
      body: { report: { id: reportId, day: "2026-12-09" }, close: null },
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
      body: { report: { id: reportId, day: "2026-12-09" }, close: null },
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

    // 4-a CLI 하위 프로세스 종료코드 1 및 격리 stateFile 검증 (부모 이벤트 루프의 mock 서버 응답을 위해 비동기 spawn 사용)
    const cliProc = await new Promise((resolve, reject) => {
      const child = spawn(
        process.execPath,
        [
          POST_CLOSE_SYNC_CLI,
          "--base-url",
          server500.baseUrl,
          "--iso-date",
          "2026-12-09",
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

test("8. [시나리오 5] 승인·주문·무장 호출 0건, KRX 휴장일·스킵 가드, ALREADY_SYNCED 멱등 마감 및 sanitizeErrorText 단위 검증", async () => {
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

  // 3) ALREADY_SYNCED(409) 재실행 시 누락된 morning/close만 1회 보완하는 mock 서버
  const serverAlreadySynced = await startMockStock03Server({
    syncPost: () => ({
      status: 409,
      body: { reasonCode: "ALREADY_SYNCED" },
    }),
    morningGet: () => ({
      status: 200,
      body: { report: { id: reportId, day: "2026-12-09" }, close: null },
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
      pollIntervalMs: 10,
    });
    assert.equal(resSkipped.ok, true);
    assert.equal(resSkipped.status, "skipped");
    assert.equal(resSkipped.morningClose.attempted, false);
    assert.equal(resSkipped.morningClose.status, "skipped_sync_not_succeeded");
    assert.equal(
      serverSkipped.requests.filter((r) => r.pathname.startsWith("/api/morning")).length,
      0
    );
    serverSkipped.assertNoForbiddenCalls();

    // ALREADY_SYNCED 재실행 시 GET /api/morning 1회 + POST /api/morning/close 1회, 금지 경로 0건
    const resAlready = await runPostCloseSync({
      baseUrl: serverAlreadySynced.baseUrl,
      stateFile,
      isoDate: "2026-12-09",
    });
    assert.equal(resAlready.ok, true);
    assert.equal(resAlready.status, "ALREADY_SYNCED");
    assert.equal(resAlready.syncOk, true);
    assert.equal(resAlready.morningClose.ok, true);
    assert.equal(resAlready.morningClose.attempted, true);
    assert.equal(resAlready.morningClose.status, "closed");
    assert.equal(
      serverAlreadySynced.requests.filter((r) => r.method === "POST" && r.pathname === "/api/morning/close").length,
      1
    );
    serverAlreadySynced.assertNoForbiddenCalls();

    // sanitizeErrorText 단위 검증 (URL userinfo, 쿼리 시크릿, JSON 키, 계좌번호, 멀티라인 제거)
    const rawDirty =
      'http://admin:pass123@127.0.0.1/api?api_key=XYZ999&token=ABC888\n{"appsecret":"TopSecretVal"}\t계좌번호: 50123456-01';
    const cleaned = sanitizeErrorText(rawDirty);
    for (const leaked of ["admin:pass123", "XYZ999", "ABC888", "TopSecretVal", "50123456-01", "\n", "\t"]) {
      assert.equal(cleaned.includes(leaked), false, `sanitizeErrorText 누수: ${leaked}`);
    }
    assert.equal(cleaned.includes("[REDACTED]"), true);
  } finally {
    await Promise.all([serverSkipped.close(), serverAlreadySynced.close()]);
    await rm(tmpDir, { recursive: true, force: true });
  }
});
