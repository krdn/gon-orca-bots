import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runPostCloseSync } from "../src/post-close-sync.mjs";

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
    assert.equal(res.balancePrimed, true);
    assert.equal(res.runId, "run_abc123");
    assert.equal(res.escalateToOrchestrator, false);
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
