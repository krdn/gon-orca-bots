import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_CLAUDE_PROJECTS_DIR,
  DEFAULT_ORCA_AGY_SESSIONS_DIR,
  EMBEDDED_FALLBACK_ROLE_PROFILE,
  auditBotPromptSizes,
  auditDecisionLedgers,
  classifyAntigravityRole,
  computeClaudeEffectiveTokens,
  computeEffectiveTokens,
  loadBundledTokenAuditRoleProfile,
  parseAntigravitySessionDir,
  parseClaudeSessionFile,
  parseCodexSessionFile,
  readTranscriptRoleHeaderSync,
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

test("4. Antigravity 확장: orcaAgySessionsDir 2단계 스캔, 루트 간 realpath 중복 차단, cutoffMs 필터, 미상 모델 전환 무시 및 modelSwitchZeroCacheWarnings·coldStartBloatWarnings를 검증한다", async () => {
  assert.ok(DEFAULT_ORCA_AGY_SESSIONS_DIR.endsWith(path.join(".config", "orca", "agy-sessions")));
  assert.ok(DEFAULT_CLAUDE_PROJECTS_DIR.endsWith(path.join(".claude", "projects")));

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "token-audit-orca-agy-"));
  try {
    const agyBrainDir = path.join(tmpDir, "agy-brain");
    const orcaAgyDir = path.join(tmpDir, "orca-agy-sessions");
    const cid1 = path.join(orcaAgyDir, "sid-1/brain/cid-1");
    const logs1 = path.join(cid1, ".system_generated/logs");
    await mkdir(logs1, { recursive: true });
    await mkdir(agyBrainDir, { recursive: true });

    const nowMs = Date.now();
    const oldIso = new Date(nowMs - 10 * 24 * 60 * 60 * 1000).toISOString();
    const recentIso = new Date(nowMs - 60 * 60 * 1000).toISOString();

    const tfLines = [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: oldIso,
        content: "Command Working Directory: /home/gon/orca/workspaces/gon-orca-bots/saithe\n",
      }),
      // 기간 외 과거 턴 -> cutoffMs로 제외되어야 함
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: oldIso,
        model: "gemini-4-neon-high",
        input_tokens: 99999,
        cache_read_tokens: 0,
        output_tokens: 500,
      }),
      // 기간 내 첫 턴 (콜드스타트 60,000 >= 50,000)
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        created_at: recentIso,
        model: "gemini-4-neon-high",
        input_tokens: 20000,
        cache_read_tokens: 40000,
        output_tokens: 1000,
      }),
      // missing / "unknown" 모델 행 -> 모델 전환으로 집계 금지
      JSON.stringify({
        step_index: 3,
        type: "PLANNER_RESPONSE",
        created_at: recentIso,
        model: "unknown",
        input_tokens: 1000,
        cache_read_tokens: 0,
        output_tokens: 100,
      }),
      JSON.stringify({
        step_index: 4,
        type: "PLANNER_RESPONSE",
        created_at: recentIso,
        input_tokens: 500,
        cache_read_tokens: 0,
        output_tokens: 50,
      }),
      // 같은 known 모델(neon-high)로 돌아옴 -> 전환 아님
      JSON.stringify({
        step_index: 5,
        type: "PLANNER_RESPONSE",
        created_at: recentIso,
        model: "gemini-4-neon-high",
        input_tokens: 1000,
        cache_read_tokens: 5000,
        output_tokens: 200,
      }),
      // 다른 known 모델(carbon-high)로 전환 + cache_read_tokens === 0 -> 1회 관측
      JSON.stringify({
        step_index: 6,
        type: "PLANNER_RESPONSE",
        created_at: recentIso,
        model: "gemini-4-carbon-high",
        input_tokens: 12000,
        cache_read_tokens: 0,
        output_tokens: 400,
      }),
    ];
    await writeFile(path.join(logs1, "transcript.jsonl"), tfLines.join("\n"), "utf8");

    // agyBrainDir에 동일 디렉터리 심볼릭 링크 -> realpathSync 중복 차단 검증
    await symlink(cid1, path.join(agyBrainDir, "cid-1-link"));

    const cutoffMs = nowMs - 7 * 24 * 60 * 60 * 1000;
    const parsed = parseAntigravitySessionDir(cid1, { cutoffMs });
    assert.ok(parsed);
    assert.equal(parsed.role, "worker:gon-orca-bots-ag");
    assert.equal(parsed.turns, 5); // step 2,3,4,5,6 (step 1 제외)
    assert.equal(parsed.firstTurnContextTokens, 60000);
    assert.equal(parsed.modelSwitchCount, 1);
    assert.equal(parsed.modelSwitchZeroCacheCount, 1);
    assert.equal(parsed.modelSwitchUncachedTokens, 12000);
    assert.equal(parsed.byModel["gemini-4-neon-high"].turns, 2);
    assert.equal(parsed.byModel["gemini-4-carbon-high"].turns, 1);
    assert.equal(parsed.byModel.unknown.turns, 2);

    const report = runTokenAudit({
      days: 7,
      codexDir: null,
      agyBrainDir,
      orcaAgySessionsDir: orcaAgyDir,
      claudeProjectsDir: null,
      botsDir: path.join(tmpDir, "no-bots"),
      decisionsDir: path.join(tmpDir, "no-dec"),
    });
    assert.equal(report.ok, true);
    assert.equal(report.totalsByProvider.antigravity.sessions, 1); // 중복 합산 0건
    assert.equal(report.hygiene.modelSwitchZeroCacheWarnings.length, 1);
    assert.equal(report.hygiene.modelSwitchZeroCacheWarnings[0].modelSwitchZeroCacheCount, 1);
    assert.equal(report.hygiene.modelSwitchZeroCacheWarnings[0].modelSwitchUncachedTokens, 12000);
    assert.equal(report.hygiene.coldStartBloatWarnings.length, 1);
    assert.equal(report.hygiene.coldStartBloatWarnings[0].firstTurnContextTokens, 60000);
    const modelSum = report.modelBreakdown
      .filter((m) => m.provider === "antigravity")
      .reduce((acc, m) => acc + m.effectiveTokens, 0);
    assert.equal(modelSum, report.totalsByProvider.antigravity.effectiveTokens);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("5. Claude CLI 파서: message.id 스트리밍 중복 제거, 1h 캐시 생성 보존, <synthetic>/구독 오류 격리 및 합계 정합성을 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "token-audit-claude-"));
  try {
    const revProjDir = path.join(tmpDir, "-home-gon--orca-bots-dev-reviewer");
    const synthProjDir = path.join(tmpDir, "-home-gon-orca-workspaces-gon-orca-bots");
    await mkdir(revProjDir, { recursive: true });
    await mkdir(synthProjDir, { recursive: true });

    const nowMs = Date.now();
    const oldIso = new Date(nowMs - 14 * 24 * 60 * 60 * 1000).toISOString();
    const recentIso = new Date(nowMs - 30 * 60 * 1000).toISOString();

    // 1) 정상 리뷰 세션 + 스트리밍 중복 + 기간 외 턴 + 1h 캐시 + 인라인 synthetic 오류 1건
    const reviewFile = path.join(revProjDir, "sess-review.jsonl");
    const reviewLines = [
      JSON.stringify({
        type: "user",
        cwd: "/home/gon/.orca/bots/dev-reviewer",
        timestamp: recentIso,
        message: { role: "user", content: "독립 교차 감사 수행" },
      }),
      // 기간 외 과거 턴 -> 제외
      JSON.stringify({
        type: "assistant",
        timestamp: oldIso,
        uuid: "u-old",
        message: {
          id: "msg_old",
          model: "claude-opus-5-5",
          usage: { input_tokens: 50000, output_tokens: 1000 },
        },
      }),
      // 동일 message.id 스트리밍 중간 스냅샷 (덮어써져야 함)
      JSON.stringify({
        type: "assistant",
        timestamp: recentIso,
        uuid: "u-1a",
        message: {
          id: "msg_1",
          model: "claude-opus-5-5",
          usage: {
            input_tokens: 1000,
            cache_creation_input_tokens: 4000,
            cache_creation: { ephemeral_5m_input_tokens: 3000, ephemeral_1h_input_tokens: 1000 },
            cache_read_input_tokens: 50000,
            output_tokens: 50,
          },
        },
      }),
      // 동일 message.id 최종 스냅샷 (채택)
      JSON.stringify({
        type: "assistant",
        timestamp: recentIso,
        uuid: "u-1b",
        message: {
          id: "msg_1",
          model: "claude-opus-5-5",
          usage: {
            input_tokens: 1000,
            cache_creation_input_tokens: 4000,
            cache_creation: { ephemeral_5m_input_tokens: 3000, ephemeral_1h_input_tokens: 1000 },
            cache_read_input_tokens: 50000,
            output_tokens: 600,
          },
        },
      }),
      // API 오류 / <synthetic> 턴 -> 정상 토큰에서 제외, syntheticErrorTurns만 증가
      JSON.stringify({
        type: "assistant",
        timestamp: recentIso,
        uuid: "u-err",
        isApiErrorMessage: true,
        message: {
          id: "msg_err",
          model: "<synthetic>",
          content: [{ type: "text", text: "Your payment is past due. Please update your subscription." }],
          usage: { input_tokens: 80000, output_tokens: 100 },
        },
      }),
    ];
    await writeFile(reviewFile, reviewLines.join("\n"), "utf8");

    // 2) <synthetic> 전용 세션 -> 정상 세션·coldStartBloatWarnings에서 제외, 오류 카운트만 집계
    const synthOnlyFile = path.join(synthProjDir, "sess-synth-only.jsonl");
    const synthOnlyLines = [
      JSON.stringify({
        type: "user",
        cwd: "/home/gon/orca/workspaces/gon-orca-bots/saithe",
        timestamp: recentIso,
        message: { role: "user", content: "테스트" },
      }),
      JSON.stringify({
        type: "assistant",
        timestamp: recentIso,
        uuid: "u-synth-only",
        isApiErrorMessage: true,
        message: {
          id: "msg_synth_only",
          model: "<synthetic>",
          content: "Authentication error: subscription expired",
          usage: { input_tokens: 90000, output_tokens: 10 },
        },
      }),
    ];
    await writeFile(synthOnlyFile, synthOnlyLines.join("\n"), "utf8");

    const cutoffMs = nowMs - 7 * 24 * 60 * 60 * 1000;
    const parsedRev = parseClaudeSessionFile(reviewFile, { cutoffMs });
    assert.ok(parsedRev);
    assert.equal(parsedRev.role, "worker:dev-reviewer");
    assert.equal(parsedRev.model, "claude-opus-5-5");
    assert.equal(parsedRev.turns, 1);
    assert.equal(parsedRev.freshInputTokens, 1000);
    assert.equal(parsedRev.cacheCreationTokens, 4000);
    assert.equal(parsedRev.cacheCreation5mInputTokens, 3000);
    assert.equal(parsedRev.cacheCreation1hInputTokens, 1000);
    assert.equal(parsedRev.cachedInputTokens, 50000);
    assert.equal(parsedRev.outputTokens, 600);
    assert.equal(parsedRev.rawTotalTokens, 55600);
    assert.equal(
      parsedRev.effectiveTokens,
      computeClaudeEffectiveTokens({ input: 1000, cacheCreation: 4000, cacheRead: 50000, output: 600 })
    );
    assert.equal(parsedRev.effectiveTokens, 11600); // 1000 + 5000 + 5000 + 600
    assert.equal(parsedRev.firstTurnContextTokens, 55000);
    assert.equal(parsedRev.syntheticErrorTurns, 1);
    assert.equal(parsedRev.subscriptionErrorTurns, 1);

    const parsedSynth = parseClaudeSessionFile(synthOnlyFile, { cutoffMs });
    assert.ok(parsedSynth);
    assert.equal(parsedSynth.role, "worker:gon-orca-bots-claude");
    assert.equal(parsedSynth.turns, 0);
    assert.equal(parsedSynth.firstTurnContextTokens, 0);
    assert.equal(parsedSynth.effectiveTokens, 0);
    assert.equal(parsedSynth.syntheticErrorTurns, 1);
    assert.equal(parsedSynth.subscriptionErrorTurns, 1);

    const report = runTokenAudit({
      days: 7,
      codexDir: null,
      agyBrainDir: null,
      orcaAgySessionsDir: null,
      claudeProjectsDir: tmpDir,
      botsDir: path.join(tmpDir, "no-bots"),
      decisionsDir: path.join(tmpDir, "no-dec"),
    });
    assert.equal(report.ok, true);
    assert.ok(report.providerFormulas.claude.includes("1.25"));
    assert.ok(report.providerFormulas.claude.includes("cacheCreation1hInputTokens"));
    assert.equal(report.totalsByProvider.claude.sessions, 1); // synth-only 제외
    assert.equal(report.totalsByProvider.claude.effectiveTokens, 11600);
    assert.equal(report.totalsByProvider.claude.cacheCreation1hInputTokens, 1000);
    assert.equal(report.hygiene.claudeSyntheticErrorCount, 2);
    assert.equal(report.hygiene.claudeSubscriptionErrorCount, 2);
    // coldStartBloatWarnings는 정상 리뷰 세션(55,000)만 포함, synth-only(90,000) 제외
    assert.equal(report.hygiene.coldStartBloatWarnings.length, 1);
    assert.equal(report.hygiene.coldStartBloatWarnings[0].role, "worker:dev-reviewer");
    const claudeModelSum = report.modelBreakdown
      .filter((m) => m.provider === "claude")
      .reduce((acc, m) => acc + m.effectiveTokens, 0);
    const claudeRoleSum = report.roleBreakdown
      .filter((r) => r.provider === "claude")
      .reduce((acc, r) => acc + r.effectiveTokens, 0);
    assert.equal(claudeModelSum, report.totalsByProvider.claude.effectiveTokens);
    assert.equal(claudeRoleSum, report.totalsByProvider.claude.effectiveTokens);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("6. 엄격한 테스트 격리: codexDir·agyBrainDir·null만 전달 시 호스트 $HOME의 orcaAgySessionsDir·claudeProjectsDir를 스캔하지 않는다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "token-audit-iso-"));
  try {
    const emptyDir = path.join(tmpDir, "empty");
    await mkdir(emptyDir, { recursive: true });

    // codexDir만 지정 + agyBrainDir: null -> orcaAgySessionsDir·claudeProjectsDir 자동 null 격리
    const codexOnly = runTokenAudit({
      days: 7,
      codexDir: emptyDir,
      agyBrainDir: null,
      botsDir: emptyDir,
      decisionsDir: emptyDir,
    });
    assert.equal(codexOnly.ok, true);
    assert.deepEqual(codexOnly.totalsByProvider, {});
    assert.deepEqual(codexOnly.roleBreakdown, []);
    assert.equal(codexOnly.hygiene.claudeSyntheticErrorCount, 0);

    // agyBrainDir만 지정 + codexDir: null -> orcaAgySessionsDir·claudeProjectsDir 자동 null 격리
    const agyOnly = runTokenAudit({
      days: 7,
      codexDir: null,
      agyBrainDir: emptyDir,
      botsDir: emptyDir,
      decisionsDir: emptyDir,
    });
    assert.equal(agyOnly.ok, true);
    assert.deepEqual(agyOnly.totalsByProvider, {});
    assert.deepEqual(agyOnly.roleBreakdown, []);

    // 전 소스 명시적 null
    const allNull = runTokenAudit({
      days: 7,
      codexDir: null,
      agyBrainDir: null,
      orcaAgySessionsDir: null,
      claudeProjectsDir: null,
      botsDir: emptyDir,
      decisionsDir: emptyDir,
    });
    assert.equal(allNull.ok, true);
    assert.deepEqual(allNull.totalsByProvider, {});
    assert.deepEqual(allNull.modelBreakdown, []);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("7. Antigravity 모델 전환 턴에서 cache_read_tokens가 생략된 경우 0-캐시 오탐으로 집계하지 않는다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "token-audit-ag-missing-cache-"));
  try {
    const sessDir = path.join(tmpDir, "sess-switch-omit");
    const logDir = path.join(sessDir, ".system_generated/logs");
    await mkdir(logDir, { recursive: true });
    const recentIso = new Date(Date.now() - 30 * 60 * 1000).toISOString();

    const tfLines = [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: recentIso,
        content: "Command Working Directory: /home/gon/orca/workspaces/gon-orca-bots/saithe\n",
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: recentIso,
        model: "gemini-4-neon-high",
        input_tokens: 10000,
        cache_read_tokens: 20000,
        output_tokens: 300,
      }),
      // 모델 전환 턴이지만 cache_read_tokens 필드가 생략(undefined)됨 -> modelSwitchCount만 1, 0-캐시 관측은 0
      JSON.stringify({
        step_index: 2,
        type: "PLANNER_RESPONSE",
        created_at: recentIso,
        model: "gemini-4-carbon-high",
        input_tokens: 15000,
        output_tokens: 400,
      }),
    ];
    await writeFile(path.join(logDir, "transcript.jsonl"), tfLines.join("\n"), "utf8");

    const parsed = parseAntigravitySessionDir(sessDir);
    assert.ok(parsed);
    assert.equal(parsed.turns, 2);
    assert.equal(parsed.modelSwitchCount, 1);
    assert.equal(parsed.modelSwitchZeroCacheCount, 0);
    assert.equal(parsed.modelSwitchUncachedTokens, 0);
    assert.equal(parsed.cachedInputTokens, 20000);
    assert.equal(parsed.uncachedInputTokens, 25000);

    const report = runTokenAudit({
      days: 7,
      codexDir: null,
      agyBrainDir: tmpDir,
      orcaAgySessionsDir: null,
      claudeProjectsDir: null,
      botsDir: path.join(tmpDir, "no-bots"),
      decisionsDir: path.join(tmpDir, "no-dec"),
    });
    assert.equal(report.ok, true);
    assert.deepEqual(report.hygiene.modelSwitchZeroCacheWarnings, []);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("8. Claude 세션에서 <synthetic> 오류와 정상 어시스턴트 사용량 엔트리가 동일 message.id를 공유해도 순서와 무관하게 양쪽 모두 정확히 보존된다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "token-audit-claude-shared-id-"));
  try {
    const projDir = path.join(tmpDir, "-home-gon--orca-bots-dev-reviewer");
    await mkdir(projDir, { recursive: true });
    const recentIso = new Date(Date.now() - 20 * 60 * 1000).toISOString();

    // (1) synthetic 오류 먼저, 동일 message.id 정상 턴 나중
    const synthBeforeNormalFile = path.join(projDir, "sess-synth-first.jsonl");
    await writeFile(
      synthBeforeNormalFile,
      [
        JSON.stringify({
          type: "user",
          cwd: "/home/gon/.orca/bots/dev-reviewer",
          timestamp: recentIso,
          message: { role: "user", content: "독립 교차 감사" },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: recentIso,
          uuid: "u-err-1",
          isApiErrorMessage: true,
          message: {
            id: "msg_shared_1",
            model: "<synthetic>",
            content: [{ type: "text", text: "Your payment is past due." }],
            usage: { input_tokens: 70000, output_tokens: 10 },
          },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: recentIso,
          uuid: "u-ok-1",
          message: {
            id: "msg_shared_1",
            model: "claude-sonnet-5-5",
            usage: { input_tokens: 15, output_tokens: 5 },
          },
        }),
      ].join("\n"),
      "utf8"
    );

    // (2) 정상 턴 먼저, 동일 message.id synthetic 오류 나중
    const normalBeforeSynthFile = path.join(projDir, "sess-normal-first.jsonl");
    await writeFile(
      normalBeforeSynthFile,
      [
        JSON.stringify({
          type: "user",
          cwd: "/home/gon/.orca/bots/dev-reviewer",
          timestamp: recentIso,
          message: { role: "user", content: "독립 교차 감사 2" },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: recentIso,
          uuid: "u-ok-2",
          message: {
            id: "msg_shared_2",
            model: "claude-sonnet-5-5",
            usage: { input_tokens: 15, cache_read_input_tokens: 100, output_tokens: 7 },
          },
        }),
        JSON.stringify({
          type: "assistant",
          timestamp: recentIso,
          uuid: "u-err-2",
          isApiErrorMessage: true,
          message: {
            id: "msg_shared_2",
            model: "<synthetic>",
            content: [{ type: "text", text: "Transient API error" }],
            usage: { input_tokens: 80000, output_tokens: 20 },
          },
        }),
      ].join("\n"),
      "utf8"
    );

    const parsedFirst = parseClaudeSessionFile(synthBeforeNormalFile);
    assert.ok(parsedFirst);
    assert.equal(parsedFirst.turns, 1);
    assert.equal(parsedFirst.freshInputTokens, 15);
    assert.equal(parsedFirst.inputTokens, 15);
    assert.equal(parsedFirst.outputTokens, 5);
    assert.equal(parsedFirst.syntheticErrorTurns, 1);
    assert.equal(parsedFirst.subscriptionErrorTurns, 1);

    const parsedSecond = parseClaudeSessionFile(normalBeforeSynthFile);
    assert.ok(parsedSecond);
    assert.equal(parsedSecond.turns, 1);
    assert.equal(parsedSecond.freshInputTokens, 15);
    assert.equal(parsedSecond.cachedInputTokens, 100);
    assert.equal(parsedSecond.inputTokens, 115);
    assert.equal(parsedSecond.outputTokens, 7);
    assert.equal(parsedSecond.syntheticErrorTurns, 1);
    assert.equal(parsedSecond.subscriptionErrorTurns, 0);

    const report = runTokenAudit({
      days: 7,
      codexDir: null,
      agyBrainDir: null,
      orcaAgySessionsDir: null,
      claudeProjectsDir: tmpDir,
      botsDir: path.join(tmpDir, "no-bots"),
      decisionsDir: path.join(tmpDir, "no-dec"),
    });
    assert.equal(report.ok, true);
    assert.equal(report.totalsByProvider.claude.sessions, 2);
    assert.equal(report.totalsByProvider.claude.turns, 2);
    assert.equal(report.totalsByProvider.claude.uncachedInputTokens, 30);
    assert.equal(report.totalsByProvider.claude.cachedInputTokens, 100);
    assert.equal(report.totalsByProvider.claude.outputTokens, 12);
    const revRole = report.roleBreakdown.find((r) => r.provider === "claude" && r.role === "worker:dev-reviewer");
    assert.ok(revRole);
    assert.equal(revRole.turns, 2);
    assert.equal(revRole.inputTokens, 130);
    assert.equal(report.hygiene.claudeSyntheticErrorCount, 2);
    assert.equal(report.hygiene.claudeSubscriptionErrorCount, 1);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("9. Antigravity 모델 전환 턴에서 음수 센티널·null·문자열·NaN cache_read_tokens는 0-캐시 오탐에서 제외하고 명시적 0만 집계한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "token-audit-ag-sentinel-cache-"));
  try {
    const recentIso = new Date(Date.now() - 25 * 60 * 1000).toISOString();

    /**
     * 모델 전환 턴의 cache_read_tokens 값을 바꿔가며 Antigravity 세션 디렉터리를 생성한다.
     * @param {string} name
     * @param {unknown} switchCacheRead
     * @returns {Promise<string>}
     */
    const createSwitchSession = async (name, switchCacheRead) => {
      const sessDir = path.join(tmpDir, name);
      const logDir = path.join(sessDir, ".system_generated/logs");
      await mkdir(logDir, { recursive: true });
      const tfLines = [
        JSON.stringify({
          step_index: 0,
          type: "USER_INPUT",
          created_at: recentIso,
          content: "Command Working Directory: /home/gon/orca/workspaces/gon-orca-bots/saithe\n",
        }),
        JSON.stringify({
          step_index: 1,
          type: "PLANNER_RESPONSE",
          created_at: recentIso,
          model: "gemini-4-neon-high",
          input_tokens: 10000,
          cache_read_tokens: 20000,
          output_tokens: 300,
        }),
        JSON.stringify({
          step_index: 2,
          type: "PLANNER_RESPONSE",
          created_at: recentIso,
          model: "gemini-4-carbon-high",
          input_tokens: 15000,
          cache_read_tokens: switchCacheRead,
          output_tokens: 400,
        }),
      ];
      await writeFile(path.join(logDir, "transcript.jsonl"), tfLines.join("\n"), "utf8");
      return sessDir;
    };

    // JSON 직렬화 시 NaN은 null로 저장되므로 문자열 "NaN"과 Number.NaN 케이스를 함께 검증한다.
    const nonExplicitCases = [
      { name: "sess-switch-neg1", value: -1 },
      { name: "sess-switch-null", value: null },
      { name: "sess-switch-str0", value: "0" },
      { name: "sess-switch-str-nan", value: "NaN" },
      { name: "sess-switch-nan", value: Number.NaN },
    ];

    for (const tc of nonExplicitCases) {
      const sessDir = await createSwitchSession(tc.name, tc.value);
      const parsed = parseAntigravitySessionDir(sessDir);
      assert.ok(parsed, `case ${tc.name} should parse`);
      assert.equal(parsed.turns, 2, `case ${tc.name} turns`);
      assert.equal(parsed.modelSwitchCount, 1, `case ${tc.name} modelSwitchCount`);
      assert.equal(parsed.modelSwitchZeroCacheCount, 0, `case ${tc.name} modelSwitchZeroCacheCount`);
      assert.equal(parsed.modelSwitchUncachedTokens, 0, `case ${tc.name} modelSwitchUncachedTokens`);
      assert.ok(parsed.cachedInputTokens >= 0, `case ${tc.name} cachedInputTokens non-negative`);
      assert.equal(parsed.cachedInputTokens, 20000, `case ${tc.name} cachedInputTokens`);
      assert.equal(parsed.uncachedInputTokens, 25000, `case ${tc.name} uncachedInputTokens`);
    }

    // 명시적 숫자 0은 기존대로 모델 전환 0-캐시로 정확히 집계되어야 한다.
    const explicitZeroDir = await createSwitchSession("sess-switch-explicit-0", 0);
    const parsedZero = parseAntigravitySessionDir(explicitZeroDir);
    assert.ok(parsedZero);
    assert.equal(parsedZero.turns, 2);
    assert.equal(parsedZero.modelSwitchCount, 1);
    assert.equal(parsedZero.modelSwitchZeroCacheCount, 1);
    assert.equal(parsedZero.modelSwitchUncachedTokens, 15000);
    assert.equal(parsedZero.cachedInputTokens, 20000);
    assert.equal(parsedZero.uncachedInputTokens, 25000);

    const report = runTokenAudit({
      days: 7,
      codexDir: null,
      agyBrainDir: tmpDir,
      orcaAgySessionsDir: null,
      claudeProjectsDir: null,
      botsDir: path.join(tmpDir, "no-bots"),
      decisionsDir: path.join(tmpDir, "no-dec"),
    });
    assert.equal(report.ok, true);
    assert.equal(report.hygiene.modelSwitchZeroCacheWarnings.length, 1);
    assert.equal(report.hygiene.modelSwitchZeroCacheWarnings[0].provider, "antigravity");
    assert.equal(report.hygiene.modelSwitchZeroCacheWarnings[0].model, "gemini-4-carbon-high");
    assert.equal(report.hygiene.modelSwitchZeroCacheWarnings[0].modelSwitchCount, 1);
    assert.equal(report.hygiene.modelSwitchZeroCacheWarnings[0].modelSwitchZeroCacheCount, 1);
    assert.equal(report.hygiene.modelSwitchZeroCacheWarnings[0].modelSwitchUncachedTokens, 15000);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("10. [RSI token-audit-roles] dispatched worker의 Track A 코디네이터 오분류 차단, 브랜치명 함정 방어, 누락 봇 및 JSON 이스케이프 인터랙티브 분리를 검증한다", () => {
  // 1) Track A·코디네이터 문자열이 섞인 dispatched worker는 절대 coordinator:*로 오분류되지 않는다.
  assert.equal(
    classifyAntigravityRole(
      "You are a dispatched worker. Your task ID is: task_1. Track A 통과 후 krdn/gon-orca-bots의 스키마를 보강하라."
    ),
    "worker:gon-orca-bots-ag"
  );
  assert.equal(
    classifyAntigravityRole(
      "You are a dispatched worker. Your task ID is: task_2. krdn/gon-stock03#451 R2 증분 델타 재감사 요청. Track A 포함."
    ),
    "worker:dev-reviewer"
  );
  assert.equal(
    classifyAntigravityRole(
      "You are a dispatched worker. Your task ID is: task_3. 브랜치 krdn/alpha-forward-paper-slice1..HEAD 기준으로 krdn/gon-stock03 원장을 검증하라."
    ),
    "worker:gon-stock03-ag"
  );
  assert.equal(
    classifyAntigravityRole("You are a dispatched worker. Your task ID is: task_4. 일반 로그 요약."),
    "worker:antigravity"
  );

  // 2) 누락 현행 봇 코디네이터 시그니처 분류
  assert.equal(
    classifyAntigravityRole(
      "/home/gon/llm-projects/gon-stock03 저장소의 평일 장전 점검을 읽기 전용으로 수행한다."
    ),
    "coordinator:gon-stock03-ops"
  );
  assert.equal(
    classifyAntigravityRole("orca orchestration send --to bot:model-advisor --chat new"),
    "coordinator:model-advisor"
  );
  assert.equal(
    classifyAntigravityRole(
      "Subject: [gon-stock03] #460 선행 TIER_1 2인 블라인드 설계 심사 요청"
    ),
    "coordinator:decision-arbiter"
  );
  assert.equal(
    classifyAntigravityRole(
      "Subject: [gon-stock03] PR #391 원문 독립 교차 재감사 요청"
    ),
    "coordinator:dev-reviewer"
  );
  assert.equal(
    classifyAntigravityRole(
      "Subject: [gon-stock03] 프론트엔드 18개 라우트 정적 실측 요청"
    ),
    "coordinator:dev-ui"
  );

  // 3) 직접 리포(/orca/projects, 중첩 /dev/apps) 및 JSON 이스케이프 소유자 인터랙티브 분리
  assert.equal(
    classifyAntigravityRole("Command Working Directory: /home/gon/orca/projects/gon-orca-bots\n상태 확인"),
    "direct:gon-orca-bots-repo"
  );
  assert.equal(
    classifyAntigravityRole("Command Working Directory: /home/gon/dev/apps/ai-signalcraft\n의존성 점검"),
    "direct:ai-signalcraft-repo"
  );
  assert.equal(
    classifyAntigravityRole(
      '{"type":"USER_INPUT","content":"<USER_REQUEST>\\n/grill-me 아키텍처 시각화 방향을 논의하자."}'
    ),
    "interactive:owner"
  );
  assert.equal(
    classifyAntigravityRole("<USER_REQUEST> 오늘 점심 메뉴 추천해 줘."),
    "other:antigravity"
  );
});

test("11. [RSI token-audit-roles] SSOT 프로파일 로드와 심볼릭 링크·손상 JSON 시 내장 폴백 안전성을 검증한다", async () => {
  const loaded = loadBundledTokenAuditRoleProfile();
  assert.equal(loaded.ok, true);
  assert.equal(loaded.source, "file");
  assert.ok(loaded.filePath?.endsWith(path.join("profiles", "token-audit-roles.json")));

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "token-audit-role-profile-"));
  try {
    // 손상 JSON 폴백
    const badDir = path.join(tmpDir, "bad");
    await mkdir(badDir, { recursive: true });
    await writeFile(path.join(badDir, "token-audit-roles.json"), "{broken json", "utf8");
    const badRes = loadBundledTokenAuditRoleProfile({ candidateDirs: [badDir] });
    assert.equal(badRes.ok, false);
    assert.equal(badRes.source, "embedded_fallback");

    // 심볼릭 링크 거부 및 폴백
    const symDir = path.join(tmpDir, "sym");
    await mkdir(symDir, { recursive: true });
    await symlink(loaded.filePath, path.join(symDir, "token-audit-roles.json"));
    const symRes = loadBundledTokenAuditRoleProfile({ candidateDirs: [symDir] });
    assert.equal(symRes.ok, false);
    assert.equal(symRes.source, "embedded_fallback");

    // 디스크 SSOT 프로파일과 내장 폴백 100% 구조 동등성 검증
    const diskProfile = JSON.parse(await readFile(loaded.filePath, "utf8"));
    assert.deepEqual(diskProfile, EMBEDDED_FALLBACK_ROLE_PROFILE);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("12. [PR #35 R2 하드닝] cwdDirectPrefixes 비정상 원소 Fail-Closed 폴백과 interactiveRules 선형 ReDoS 방어를 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "token-audit-r2-hardening-"));
  try {
    const base = structuredClone(EMBEDDED_FALLBACK_ROLE_PROFILE);
    const invalidCases = [
      { ...base, cwdDirectPrefixes: [null] },
      { ...base, cwdDirectPrefixes: [{ segment: "", fallbackSlug: "x" }] },
      { ...base, cwdDirectPrefixes: [{ segment: "/", fallbackSlug: "x" }] },
      { ...base, cwdDirectPrefixes: [{ segment: "/dev/", fallbackSlug: "" }] },
      { ...base, cwdDirectPrefixes: [{ segment: "/dev/", fallbackSlug: "dev", nestedGroups: [123] }] },
    ];
    for (let i = 0; i < invalidCases.length; i += 1) {
      const dir = path.join(tmpDir, `bad-prefix-${i}`);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "token-audit-roles.json"), JSON.stringify(invalidCases[i]), "utf8");
      const res = loadBundledTokenAuditRoleProfile({ candidateDirs: [dir] });
      assert.equal(res.ok, false, `비정상 cwdDirectPrefixes 케이스 ${i}는 거부되어야 함`);
      assert.equal(res.source, "embedded_fallback");
      // 직접 override 전달 시에도 TypeError 없이 내장 폴백으로 안전 분류
      assert.equal(
        classifyAntigravityRole(
          "Command Working Directory: /home/gon/orca/projects/gon-orca-bots\n점검",
          invalidCases[i]
        ),
        "direct:gon-orca-bots-repo"
      );
    }

    // 공백 50,000자 반복 입력에서도 인접 수량자 역추적 없이 선형 시간(<100ms) 내 반환
    const hostileInput = `<USER_REQUEST>${" ".repeat(50000)}/not-a-slash-command`;
    const started = performance.now();
    const role = classifyAntigravityRole(hostileInput);
    const elapsedMs = performance.now() - started;
    assert.equal(role, "other:antigravity");
    assert.ok(elapsedMs < 100, `선형 정규식 응답 시간 초과: ${elapsedMs.toFixed(2)}ms`);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("13. [Wave 1A] 30KB 초과 프롬프트 뒤쪽 dispatched worker 마커 절단 회귀 방지, Track A 광범위 오분류 차단 및 신규 3봇(twin-steward·security-warden·해결사) 분류를 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "token-audit-wave1a-"));
  try {
    // 1) 30KB 초과 프롬프트 앞쪽에 Track A, 32KB 뒤에 "You are a dispatched Orca worker"가 위치한 세션
    const sessDir = path.join(tmpDir, "sess-over-30kb-worker");
    const logDir = path.join(sessDir, ".system_generated/logs");
    await mkdir(logDir, { recursive: true });
    const recentIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const longPadding = "A".repeat(32 * 1024);
    const fullContent = [
      "사전 컨텍스트 요약: Track A 조건부 단락 및 감사 규약 참조.",
      longPadding,
      "You are a dispatched Orca worker.",
      "Your task ID is: task_wave1a_30kb",
      "대상 저장소: krdn/gon-orca-bots 모듈 개선을 수행하라.",
    ].join("\n");

    const truncatedTranscript = [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: recentIso,
        content: fullContent.slice(0, 4000),
        truncated_fields: ["content"],
      }),
      JSON.stringify({
        step_index: 1,
        type: "PLANNER_RESPONSE",
        created_at: recentIso,
        model: "gemini-4-neon-xhigh",
        input_tokens: 4000,
        cache_read_tokens: 10000,
        output_tokens: 500,
      }),
    ];
    const fullTranscript = [
      JSON.stringify({
        step_index: 0,
        type: "USER_INPUT",
        created_at: recentIso,
        content: fullContent,
      }),
      truncatedTranscript[1],
      // 후속 GENERIC 도구 출력에 코디네이터 시그니처가 들어 있어도 헤더로 섞이지 않아야 함
      JSON.stringify({
        step_index: 2,
        type: "GENERIC",
        created_at: recentIso,
        content: "Command Working Directory: /home/gon/.orca/bots/decision-arbiter\nto bot:decision-arbiter",
      }),
    ];
    await writeFile(path.join(logDir, "transcript.jsonl"), truncatedTranscript.join("\n"), "utf8");
    await writeFile(path.join(logDir, "transcript_full.jsonl"), fullTranscript.join("\n"), "utf8");

    const extractedHead = readTranscriptRoleHeaderSync(path.join(logDir, "transcript_full.jsonl"));
    assert.ok(extractedHead.includes("You are a dispatched Orca worker"));
    assert.equal(extractedHead.includes("to bot:decision-arbiter"), false);

    const parsed = parseAntigravitySessionDir(sessDir);
    assert.ok(parsed);
    assert.equal(parsed.role, "worker:gon-orca-bots-ag");
    assert.notEqual(parsed.role, "coordinator:decision-arbiter");
    assert.equal(parsed.turns, 1);
    assert.equal(parsed.effectiveTokens, 5500);

    // 2) SYSTEM_MESSAGE(line 0) + 32KB USER_INPUT(line 1) 조합도 정확히 워커로 분류
    const sessSysDir = path.join(tmpDir, "sess-sys-then-user");
    const logSysDir = path.join(sessSysDir, ".system_generated/logs");
    await mkdir(logSysDir, { recursive: true });
    await writeFile(
      path.join(logSysDir, "transcript.jsonl"),
      [
        JSON.stringify({ step_index: 0, type: "SYSTEM_MESSAGE", created_at: recentIso, content: "system init" }),
        JSON.stringify({
          step_index: 1,
          type: "USER_INPUT",
          created_at: recentIso,
          content: "Track A 체크...",
          truncated_fields: ["content"],
        }),
        truncatedTranscript[1],
      ].join("\n"),
      "utf8"
    );
    await writeFile(
      path.join(logSysDir, "transcript_full.jsonl"),
      [
        JSON.stringify({ step_index: 0, type: "SYSTEM_MESSAGE", created_at: recentIso, content: "system init" }),
        JSON.stringify({
          step_index: 1,
          type: "USER_INPUT",
          created_at: recentIso,
          content: `Track A 참고\n${"B".repeat(31 * 1024)}\nYou are a dispatched Orca worker.\nPR diff 독립 교차 감사 수행`,
        }),
        truncatedTranscript[1],
      ].join("\n"),
      "utf8"
    );
    const parsedSys = parseAntigravitySessionDir(sessSysDir);
    assert.ok(parsedSys);
    assert.equal(parsedSys.role, "worker:dev-reviewer");

    // 3) 단독 "Track A" 문구만 있는 일반 프롬프트는 coordinator:decision-arbiter로 오분류되지 않음
    assert.equal(
      classifyAntigravityRole("오늘 Track A 구조 정리 초안을 검토해 줘."),
      "other:antigravity"
    );
    assert.equal(
      classifyAntigravityRole("orca orchestration send --to bot:decision-arbiter --chat new"),
      "coordinator:decision-arbiter"
    );
    assert.equal(
      classifyAntigravityRole("# decision-arbiter\n사안 심사를 시작한다."),
      "coordinator:decision-arbiter"
    );

    // 4) 신규 3봇 규칙 분류 검증 (twin-steward · security-warden · bot/해결사)
    assert.equal(
      classifyAntigravityRole("orca orchestration send --to bot:twin-steward --chat new"),
      "coordinator:twin-steward"
    );
    assert.equal(
      classifyAntigravityRole("# twin-steward\n3D 디지털 트윈 드리프트 점검"),
      "coordinator:twin-steward"
    );
    assert.equal(
      classifyAntigravityRole("orca orchestration send --to bot:security-warden --chat new"),
      "coordinator:security-warden"
    );
    assert.equal(
      classifyAntigravityRole("# security-warden\n호스트 보안 감사 수행"),
      "coordinator:security-warden"
    );
    assert.equal(
      classifyAntigravityRole('From dev-orchestrator to "bot:해결사": 장애 원인 파악'),
      "coordinator:bot"
    );
    assert.equal(
      classifyAntigravityRole("orca orchestration send --to bot:해결사 --chat new"),
      "coordinator:bot"
    );
    assert.equal(
      classifyAntigravityRole("# 해결사\n긴급 디버깅 착수"),
      "coordinator:bot"
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
