import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  auditBotPromptSizes,
  auditDecisionLedgers,
  computeEffectiveTokens,
  parseAntigravitySessionDir,
  parseCodexSessionFile,
  runTokenAudit,
} from "../src/token-audit.mjs";

test("1. Codex 세션 파서는 중간 스냅샷을 중복 합산하지 않고 마지막 누적 스냅샷만 채택한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "token-audit-cx-"));
  try {
    const sf = path.join(tmpDir, "rollout.jsonl");
    const lines = [
      JSON.stringify({
        type: "session_meta",
        payload: { cwd: "/home/gon/orca/workspaces/gon-stock03/pr250-codex-review" },
      }),
      JSON.stringify({
        type: "turn_context",
        payload: { model: "gpt-6.2-astra", effort: "high" },
      }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "user", content: "독립 교차 감사" },
      }),
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 50000,
              cached_input_tokens: 40000,
              output_tokens: 1000,
              reasoning_output_tokens: 400,
            },
          },
        },
      }),
      JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          info: {
            total_token_usage: {
              input_tokens: 110000,
              cached_input_tokens: 100000,
              output_tokens: 3000,
              reasoning_output_tokens: 800,
            },
          },
        },
      }),
    ];
    await writeFile(sf, lines.join("\n"), "utf8");

    const res = parseCodexSessionFile(sf);
    assert.ok(res);
    assert.equal(res.role, "worker:codex-review");
    assert.equal(res.turns, 2);
    assert.equal(res.inputTokens, 110000);
    assert.equal(res.cachedInputTokens, 100000);
    assert.equal(res.uncachedInputTokens, 10000);
    assert.equal(res.outputTokens, 3000);
    // reasoning(800)이 중복 가산되지 않아야 함
    assert.equal(res.rawTotalTokens, 113000);
    assert.equal(
      res.effectiveTokens,
      computeEffectiveTokens({ uncachedInput: 10000, cachedInput: 100000, output: 3000 })
    );
    assert.equal(res.effectiveTokens, 23000);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("2. Antigravity 파서는 transcript_full을 이중 합산하지 않고 레거시(argon-4) 및 현행 Panelist A/B(carbon-4·neon-4·opus-5.5·sonnet-5.5) 워커를 모두 정확히 귀속한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "token-audit-ag-"));
  try {
    const cases = [
      {
        dir: "sess-argon",
        content:
          'Command Working Directory: /home/gon/.orca/bots/decision-arbiter\nYour task ID is: t1\nPanelist A {"panelist":"argon-4"}',
        model: "gemini-4-argon-high",
      },
      {
        dir: "sess-carbon",
        content:
          'Command Working Directory: /home/gon/.orca/bots/decision-arbiter\nYour task ID is: t2\nPanelist A {"panelist":"carbon-4"}',
        model: "gemini-4-carbon-high",
      },
      {
        dir: "sess-opus",
        content:
          'Command Working Directory: /home/gon/.orca/bots/decision-arbiter\nYour task ID is: t3\nPanelist B {"panelist":"opus-5.5"}',
        model: "claude-opus-5-5-high",
      },
      {
        dir: "sess-sonnet",
        content:
          'Command Working Directory: /home/gon/.orca/bots/decision-arbiter\nYour task ID is: t4\nPanelist B {"panelist":"sonnet-5.5"}',
        model: "claude-sonnet-5-5-high",
      },
      {
        dir: "sess-neon",
        content:
          'Command Working Directory: /home/gon/.orca/bots/decision-arbiter\nYour task ID is: t5\n{"panelist":"neon-4"}',
        model: "gemini-4-neon-xhigh",
      },
    ];

    for (const item of cases) {
      const logDir = path.join(tmpDir, `${item.dir}/.system_generated/logs`);
      await mkdir(logDir, { recursive: true });
      const tfLines = [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          content: item.content,
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          model: item.model,
          input_tokens: 5000,
          cache_read_tokens: 30000,
          output_tokens: 500,
        }),
        // 동일 step_index 중복 라인은 무시되어야 함
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          model: item.model,
          input_tokens: 5000,
          cache_read_tokens: 30000,
          output_tokens: 500,
        }),
      ];
      await writeFile(path.join(logDir, "transcript.jsonl"), tfLines.join("\n"), "utf8");
      // transcript_full.jsonl이 존재해도 토큰이 2배로 합산되지 않아야 함
      await writeFile(path.join(logDir, "transcript_full.jsonl"), tfLines.join("\n"), "utf8");

      const parsed = parseAntigravitySessionDir(path.join(tmpDir, item.dir));
      assert.ok(parsed);
      assert.equal(parsed.role, "panel:decision-arbiter-antigravity");
      assert.equal(parsed.model, item.model);
      assert.equal(parsed.turns, 1);
      assert.equal(parsed.uncachedInputTokens, 5000);
      assert.equal(parsed.cachedInputTokens, 30000);
      assert.equal(parsed.inputTokens, 35000);
      assert.equal(parsed.outputTokens, 500);
      assert.equal(parsed.effectiveTokens, 8500);
    }

    const aggregated = runTokenAudit({
      days: 7,
      codexDir: path.join(tmpDir, "none"),
      agyBrainDir: tmpDir,
      botsDir: path.join(tmpDir, "none-bots"),
      decisionsDir: path.join(tmpDir, "none-decisions"),
    });
    assert.equal(aggregated.ok, true);
    const panelBucket = aggregated.roleBreakdown.find(
      (b) => b.role === "panel:decision-arbiter-antigravity"
    );
    assert.ok(panelBucket);
    assert.equal(panelBucket.sessions, 5);
    assert.equal(panelBucket.effectiveTokens, 8500 * 5);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("3. 원장 및 MEMORY 위생 감사는 PR 없는 advisoryOnly 오용과 중복 SHA, 비대해진 MEMORY.md를 탐지한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "token-audit-hyg-"));
  try {
    const botsDir = path.join(tmpDir, "bots");
    const b1 = path.join(botsDir, "orch");
    await mkdir(b1, { recursive: true });
    await writeFile(path.join(b1, "bot.json"), JSON.stringify({ name: "orch" }), "utf8");
    await writeFile(path.join(b1, "MEMORY.md"), "x".repeat(4500), "utf8");

    const decDir = path.join(tmpDir, "decisions");
    await mkdir(decDir, { recursive: true });
    await writeFile(
      path.join(decDir, "2026-11.jsonl"),
      [
        JSON.stringify({ caseId: "gon-stock03-item108-stage4-arch", advisoryOnly: true }),
        JSON.stringify({ caseId: "pr247-solo", advisoryOnly: true, prNumber: 247, headSha: "c271514e0e20" }),
        JSON.stringify({
          caseId: "pr247-248-stack",
          advisoryOnly: true,
          prs: [
            { prNumber: 247, headSha: "c271514e0e20" },
            { prNumber: 248, headSha: "3151f04440cc" },
          ],
        }),
        JSON.stringify({
          caseId: "pr257-single-with-prs-array",
          advisoryOnly: true,
          prNumber: 257,
          headSha: "f4145395d04f",
          prs: [{ prNumber: 257, headSha: "f4145395d04f" }],
        }),
      ].join("\n"),
      "utf8"
    );

    const promptRes = auditBotPromptSizes(botsDir, 3000);
    assert.equal(promptRes.memoryWarnings.length, 1);
    assert.equal(promptRes.memoryWarnings[0].botName, "orch");

    const ledgerRes = auditDecisionLedgers(decDir);
    assert.equal(ledgerRes.totalRecords, 4);
    assert.equal(ledgerRes.advisoryWithoutPrCount, 1);
    assert.equal(ledgerRes.duplicatePrShaCount, 1);
    assert.equal(ledgerRes.duplicatePrShaKeys[0].key, "247@c271514e0e20");

    const full = runTokenAudit({
      days: 7,
      codexDir: path.join(tmpDir, "none"),
      agyBrainDir: path.join(tmpDir, "none2"),
      botsDir,
      decisionsDir: decDir,
    });
    assert.equal(full.ok, true);
    assert.equal(full.hygiene.memoryWarnings.length, 1);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
