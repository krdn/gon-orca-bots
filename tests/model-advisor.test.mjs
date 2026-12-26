import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  ARTIFICIAL_ANALYSIS_URLS,
  COOLDOWNS_SCHEMA,
  DEFAULT_AA_TASK_WEIGHTS,
  DEFAULT_ADVISOR_POLICY,
  DEFAULT_COOLDOWN_REASONS,
  PROFILE_SCHEMA,
  RECOMMENDATION_SCHEMA,
  SOL_EVIDENCE_CITATION_GUARD,
  applyLiveOverlay,
  collectOAuthProfile,
  computeArtificialAnalysisTaskScores,
  fetchArtificialAnalysisBenchmarks,
  formatStatusMarkdown,
  loadProfileSafe,
  main,
  matchArtificialAnalysisModel,
  normalizePolicyConfig,
  parseArtificialAnalysisLeaderboardHtml,
  recommendModels,
  redactDeep,
  redactText,
  resolveStateDir,
  sanitizeIsoOrNull,
  updateCooldown,
  updateProviderPolicy,
} from "../src/model-advisor.mjs";
import { computeImportClosure } from "../src/rsi-guard.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const CLI_PATH = path.join(REPO_ROOT, "src/model-advisor.mjs");

const AS_OF = "2026-12-12T15:00:00+09:00";

/**
 * 표준 모의 CLI 응답을 반환하는 runner를 생성한다.
 * 호출 내역을 `calls`에 기록해 화이트리스트 준수 여부를 검증할 수 있다.
 *
 * @param {{
 *   agyModels?: string,
 *   agyUsageJson?: any,
 *   agyUsageStatus?: number,
 *   orcaAccounts?: string,
 *   claudeAuth?: any,
 *   codexStatusText?: string,
 *   codexStatusStderr?: string,
 *   codexExit?: number,
 *   opencodeAuth?: string,
 *   opencodeModels?: string,
 * }} [overrides]
 */
function createMockRunner(overrides = {}) {
  /** @type {Array<{ cmd: string, args: string[] }>} */
  const calls = [];

  const defaultUsage = overrides.agyUsageJson ?? {
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.65, reset_time: "2026-12-19T03:00:00Z" },
              { id: "gemini-5h", window: "5h", remaining_fraction: 0.8, reset_time: "2026-12-12T19:00:00Z" },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 0.5, reset_time: "2026-12-19T04:00:00Z" },
              { id: "3p-5h", window: "5h", remaining_fraction: 0.9, reset_time: "2026-12-12T19:00:00Z" },
            ],
          },
        ],
      },
    },
  };

  const runner = (cmd, args) => {
    calls.push({ cmd, args: [...args] });
    const key = `${cmd}:${args.join(" ")}`;
    if (key === "agy:models") {
      return {
        ok: true,
        status: 0,
        stdout:
          overrides.agyModels ??
          [
            "gemini-4-neon-high\tGemini 4 Neon (High)",
            "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
            "gemini-4-carbon-high\tGemini 4 Carbon (High)",
            "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
            "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
            "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
          ].join("\n"),
        stderr: "",
      };
    }
    if (key === "agy:usage --json") {
      const status = overrides.agyUsageStatus ?? 0;
      if (status !== 0) {
        return { ok: false, status, stdout: "", stderr: "usage error", errorCode: "MOCK_FAIL" };
      }
      return {
        ok: true,
        status: 0,
        stdout: typeof defaultUsage === "string" ? defaultUsage : JSON.stringify(defaultUsage),
        stderr: "",
      };
    }
    if (key === "orca:account list") {
      return {
        ok: true,
        status: 0,
        stdout:
          overrides.orcaAccounts ??
          [
            "No managed Claude accounts.",
            "  system  System default (active)",
            "",
            "Managed Antigravity accounts (2):",
            "  11111111-2222-3333-4444-555555555555  secret-user1@example.com",
            "  aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee  secret-active@example.com (active)",
          ].join("\n"),
        stderr: "",
      };
    }
    if (key === "claude:auth status") {
      const payload = overrides.claudeAuth ?? {
        loggedIn: true,
        authMethod: "claude.ai",
        subscriptionType: "pro",
        planTier: "pro",
        loginExpiresAt: "2026-12-27T03:43:30.954Z",
        storedClaudeAiLogin: true,
        email: "private-owner@example.com",
        orgId: "org_secret_12345",
        orgName: "Secret Org",
        storedLoginOrganizationUuid: "99999999-8888-7777-6666-555555555555",
      };
      return {
        ok: true,
        status: 0,
        stdout: typeof payload === "string" ? payload : JSON.stringify(payload),
        stderr: "",
      };
    }
    if (key === "codex:login status") {
      const code = overrides.codexExit ?? 0;
      return {
        ok: code === 0,
        status: code,
        stdout: overrides.codexStatusText ?? "",
        stderr: overrides.codexStatusStderr ?? "Logged in using ChatGPT",
      };
    }
    if (key === "opencode:auth list") {
      return {
        ok: true,
        status: 0,
        stdout:
          overrides.opencodeAuth ??
          [
            "┌  Credentials ~/.local/share/opencode/auth.json",
            "│",
            "●  Google \x1b[90moauth",
            "│",
            "●  OpenAI \x1b[90moauth",
            "│",
            "●  Anthropic \x1b[90moauth",
            "│",
            "●  kimi-for-coding \x1b[90mapi",
            "│",
            "└  4 credentials",
            "",
            "┌  Environment",
            "│",
            "●  Amazon Bedrock \x1b[90mAWS_REGION",
            "│",
            "●  OpenRouter \x1b[90mOPENROUTER_API_KEY",
            "│",
            "●  OpenAI \x1b[90mOPENAI_API_KEY",
            "│",
            "└  3 environment variables",
          ].join("\n"),
        stderr: "",
      };
    }
    if (key === "opencode:models") {
      return {
        ok: true,
        status: 0,
        stdout:
          overrides.opencodeModels ??
          [
            "[claude-mem] OpenCode plugin loading (directory: /tmp)",
            "opencode/big-pickle",
            "amazon-bedrock/anthropic.claude-opus-5-5",
            "openrouter/anthropic/claude-opus-5",
            "kimi-for-coding/k2",
            "openai/gpt-5.2",
            "google/gemini-3-flash-preview",
            "anthropic/claude-sonnet-5-5",
          ].join("\n"),
        stderr: "",
      };
    }
    throw new Error(`예기치 않은 외부 명령 호출: ${key}`);
  };

  return { runner, calls };
}

/**
 * 격리된 임시 홈과 안전한 Codex 설정/세션 픽스처를 생성한다.
 * @param {string} baseDir
 * @param {{ withCodexFiles?: boolean, withLockedCreds?: boolean }} [opts]
 */
function setupMockHome(baseDir, opts = {}) {
  const home = path.join(baseDir, "home");
  mkdirSync(home, { recursive: true });

  if (opts.withCodexFiles !== false) {
    mkdirSync(path.join(home, ".codex/sessions/2026/12/12"), { recursive: true });
    writeFileSync(
      path.join(home, ".codex/config.toml"),
      [
        'model = "gpt-6.3-astra"',
        'model_reasoning_effort = "medium"',
        "model_context_window = 872000",
        'secret_hint = "sk-should-not-be-read-1234567890"',
      ].join("\n"),
      "utf8"
    );
    // 최신 파일에는 빈 premium 행만 있고, 이전 파일에 실제 codex rate_limits가 있는 실제 패턴 재현
    writeFileSync(
      path.join(home, ".codex/sessions/2026/12/12/rollout-latest.jsonl"),
      `${JSON.stringify({
        timestamp: "2026-12-12T05:50:00Z",
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "premium",
            primary: null,
            secondary: null,
            plan_type: null,
          },
        },
      })}\n`,
      "utf8"
    );
    writeFileSync(
      path.join(home, ".codex/sessions/2026/12/12/rollout-codex.jsonl"),
      [
        JSON.stringify({
          timestamp: "2026-12-12T05:30:00Z",
          type: "response_item",
          payload: { text: "대화 본문은 절대 저장되면 안 됩니다 owner@secret.test" },
        }),
        JSON.stringify({
          timestamp: "2026-12-12T05:40:00Z",
          type: "event_msg",
          payload: {
            type: "token_count",
            rate_limits: {
              limit_id: "codex",
              primary: { used_percent: 45, window_minutes: 300, resets_at: 1797072165 },
              secondary: { used_percent: 10, window_minutes: 10080, resets_at: 1797658965 },
              plan_type: "plus",
              rate_limit_reached_type: null,
            },
          },
        }),
      ].join("\n"),
      "utf8"
    );
  }

  if (opts.withLockedCreds) {
    mkdirSync(path.join(home, ".claude"), { recursive: true });
    mkdirSync(path.join(home, ".codex"), { recursive: true });
    mkdirSync(path.join(home, ".local/share/opencode"), { recursive: true });
    const credPaths = [
      path.join(home, ".claude/.credentials.json"),
      path.join(home, ".codex/auth.json"),
      path.join(home, ".local/share/opencode/auth.json"),
    ];
    for (const p of credPaths) {
      writeFileSync(p, '{"accessToken":"sk-ant-never-read-1234567890"}', "utf8");
      chmodSync(p, 0o000);
    }
  }

  return home;
}

test("ma-1. OAuth 전용 필터링 및 API 종량제·codex API 키·독립 gemini CLI 제외를 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t1-"));
  try {
    const home = setupMockHome(tmp);
    const { runner, calls } = createMockRunner();
    const res = await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner });

    assert.equal(res.ok, true);
    assert.equal(res.schema, PROFILE_SCHEMA);

    const oc = res.profile.providers.opencode;
    assert.equal(oc.oauthEligible, true);
    assert.deepEqual(oc.oauthProviderSlugs, ["anthropic", "google", "openai"]);
    assert.deepEqual(oc.models, [
      "anthropic/claude-sonnet-5-5",
      "google/gemini-3-flash-preview",
      "openai/gpt-5.2",
    ]);
    assert.equal(oc.models.some((m) => m.startsWith("amazon-bedrock/")), false);
    assert.equal(oc.models.some((m) => m.startsWith("openrouter/")), false);
    assert.equal(oc.models.some((m) => m.startsWith("kimi-for-coding/")), false);
    assert.equal(oc.models.some((m) => m.startsWith("opencode/")), false);
    assert.ok(res.profile.excludedNonOauthSummary.opencodeNonOauthPrefixes.includes("amazon-bedrock"));
    assert.ok(res.profile.excludedNonOauthSummary.opencodeNonOauthPrefixes.includes("openrouter"));
    assert.ok(res.profile.excludedNonOauthSummary.opencodeNonOauthPrefixes.includes("kimi-for-coding"));
    assert.equal(res.profile.excludedNonOauthSummary.standaloneGeminiCliExcluded, true);

    // 독립 gemini CLI 및 orca account select 절대 미호출 확인
    assert.equal(calls.some((c) => c.cmd === "gemini"), false);
    assert.equal(calls.some((c) => c.cmd === "orca" && c.args.includes("select")), false);

    // codex API 키 로그인 차단 검증
    const apiKeyMock = createMockRunner({ codexStatusStderr: "Logged in using API key" });
    const res2 = await collectOAuthProfile({ home, asOf: AS_OF, dryRun: true, skipBenchmarks: true, runner: apiKeyMock.runner });
    assert.equal(res2.profile.providers.codex.oauthEligible, false);
    assert.equal(res2.profile.providers.codex.authMethod, "api_key_excluded");
    assert.equal(res2.profile.providers.codex.models.length, 0);
    assert.ok(res2.profile.excludedNonOauthSummary.codexExcludedSources.includes("codex:api_key"));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-2. 무비밀·무PII 저장, 원본 0000 자격증명 파일 미접근 및 쿨다운 레닥션을 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t2-"));
  const credPaths = [];
  try {
    const home = setupMockHome(tmp, { withLockedCreds: true });
    credPaths.push(
      path.join(home, ".claude/.credentials.json"),
      path.join(home, ".codex/auth.json"),
      path.join(home, ".local/share/opencode/auth.json")
    );
    const { runner } = createMockRunner();
    const res = await collectOAuthProfile({ home, asOf: AS_OF, writeSummary: true, skipBenchmarks: true, runner });
    assert.equal(res.ok, true);

    const stateDir = resolveStateDir({ home });
    const profileRaw = readFileSync(path.join(stateDir, "profile.json"), "utf8");
    const summaryRaw = readFileSync(path.join(stateDir, "profile-summary.md"), "utf8");

    for (const forbidden of [
      "private-owner@example.com",
      "secret-user1@example.com",
      "secret-active@example.com",
      "org_secret_12345",
      "Secret Org",
      "99999999-8888-7777-6666-555555555555",
      "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
      "sk-ant-never-read",
      "sk-should-not-be-read",
      "owner@secret.test",
      "대화 본문",
    ]) {
      assert.equal(profileRaw.includes(forbidden), false, `profile.json에 민감정보 노출: ${forbidden}`);
      assert.equal(summaryRaw.includes(forbidden), false, `summary.md에 민감정보 노출: ${forbidden}`);
    }

    assert.equal(res.profile.providers.antigravity.managedAccountCount, 2);
    assert.equal(res.profile.providers.antigravity.hasActiveAccount, true);

    // 쿨다운 메모 내 이메일·토큰 레닥션 확인
    const cd = updateCooldown({
      home,
      asOf: AS_OF,
      provider: "claude",
      action: "set",
      reason: "manual",
      until: "2026-12-12T18:00:00+09:00",
      note: "Contact admin@corp.example with sk-secret-abcdef12345 and ghp_1234567890abcdef",
    });
    assert.equal(cd.entries[0].note.includes("admin@corp.example"), false);
    assert.equal(cd.entries[0].note.includes("sk-secret-abcdef12345"), false);
    assert.equal(cd.entries[0].note.includes("ghp_1234567890abcdef"), false);
  } finally {
    for (const p of credPaths) {
      try {
        chmodSync(p, 0o600);
      } catch {}
    }
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-3. codex·opencode 기본 disabled, policy 즉시 해금 및 재수집 시 기존 설정 보존을 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t3-"));
  try {
    const home = setupMockHome(tmp, { withCodexFiles: false });
    const { runner } = createMockRunner();

    // 1차 수집: Phase 1 SSOT 기본 정책(antigravity: enabled, claude: disabled, codex: enabled, opencode: disabled) 및 가드레일 검증
    const first = await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner });
    assert.deepEqual(first.profile.policies, {
      antigravity: "enabled",
      claude: "disabled",
      codex: "enabled",
      opencode: "disabled",
    });
    assert.equal(first.profile.guardrails.allowCodexAstra, true);
    assert.equal(first.profile.guardrails.maxCodexModel, "gpt-6.3-astra");
    assert.equal(first.profile.guardrails.allow3pOpus, true);
    assert.equal(first.profile.guardrails.allow3pSonnet, false);
    assert.equal(first.profile.guardrails.minCodexWeeklyFraction, 0.2);
    assert.equal(first.profile.guardrails.minCodex5hFraction, 0.2);
    assert.equal(first.profile.guardrails.min3pWeeklyFraction, 0.05);
    assert.equal(first.profile.guardrails.min3pWeeklyOpusFraction, 0.25);
    assert.equal(first.profile.guardrails.min3p5hFraction, 0.2);
    assert.ok(first.profile.missingPlanTiers.includes("codex"));
    assert.ok(first.profile.missingPlanTiers.includes("antigravity"));
    assert.ok(first.profile.missingPlanTiers.includes("opencode"));
    assert.equal(first.profile.missingPlanTiers.includes("claude"), false);

    // policy 명령으로 codex 정책·요금제 수동 보정 + 가드레일 수정
    const pol = updateProviderPolicy({
      home,
      asOf: AS_OF,
      provider: "codex",
      mode: "enabled",
      plan: "plus",
      allow3pOpus: true,
      min3pWeekly: 0.25,
      allowCodexAstra: true,
    });
    assert.equal(pol.policies.codex, "enabled");
    assert.equal(pol.manualPlanOverrides.codex, "plus");
    assert.equal(pol.guardrails.allow3pOpus, true);
    assert.equal(pol.guardrails.min3pWeeklyFraction, 0.25);
    assert.equal(pol.guardrails.allowCodexAstra, true);
    assert.equal(pol.guardrails.maxCodexModel, "gpt-6.3-astra");
    assert.equal(pol.missingPlanTiers.includes("codex"), false);

    // 2차 재수집: 기존 정책·수동 요금제·가드레일 보존 + --plan-override 추가 병합
    const second = await collectOAuthProfile({
      home,
      asOf: AS_OF,
      planOverrides: { antigravity: "ultra" },
      skipBenchmarks: true,
      runner,
    });
    assert.equal(second.profile.policies.codex, "enabled");
    assert.equal(second.profile.manualPlanOverrides.codex, "plus");
    assert.equal(second.profile.manualPlanOverrides.antigravity, "ultra");
    assert.equal(second.profile.guardrails.allow3pOpus, true);
    assert.equal(second.profile.guardrails.min3pWeeklyFraction, 0.25);
    assert.equal(second.profile.guardrails.allowCodexAstra, true);
    assert.equal(second.profile.missingPlanTiers.includes("codex"), false);
    assert.equal(second.profile.missingPlanTiers.includes("antigravity"), false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-4. 2계층 실시간 보정(applyLiveOverlay), --offline 및 프로브 실패 Fail-Open 경고를 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t4-"));
  try {
    const home = setupMockHome(tmp);
    const initialMock = createMockRunner();
    const collected = await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner: initialMock.runner });

    // 만료된 쿨다운 1건 + 활성 쿨다운 1건 등록
    updateCooldown({
      home,
      asOf: AS_OF,
      provider: "opencode",
      action: "set",
      reason: "manual",
      until: "2026-12-12T14:00:00+09:00", // AS_OF(15:00) 기준 이미 만료
    });
    updateCooldown({
      home,
      asOf: AS_OF,
      provider: "claude",
      action: "set",
      reason: "usage_limit",
      until: "2026-12-12T18:00:00+09:00", // 활성
    });

    // 실시간 프로브가 3p-weekly를 0.85로 갱신한 상태
    const liveMock = createMockRunner({
      agyUsageJson: {
        command: {
          data: {
            groups: [
              {
                name: "Gemini",
                buckets: [
                  { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.9, reset_time: "2026-12-19T00:00:00Z" },
                  { id: "gemini-5h", window: "5h", remaining_fraction: 0.9, reset_time: "2026-12-12T19:00:00Z" },
                ],
              },
              {
                name: "3P",
                buckets: [
                  { id: "3p-weekly", window: "weekly", remaining_fraction: 0.85, reset_time: "2026-12-19T00:00:00Z" },
                  { id: "3p-5h", window: "5h", disabled: true, remaining_fraction: 1 },
                ],
              },
            ],
          },
        },
      },
    });

    const liveRes = applyLiveOverlay(collected.profile, {
      home,
      asOf: AS_OF,
      offline: false,
      runner: liveMock.runner,
    });
    assert.equal(liveRes.liveOverlayApplied, true);
    assert.equal(liveRes.profile.providers.antigravity.quota["3p-weekly"].remainingFraction, 0.85);
    assert.equal(liveRes.profile.providers.codex.quota.limitId, "codex");
    assert.equal(liveRes.profile.providers.codex.quota.primary.remainingFraction, 0.55);
    assert.equal(liveRes.activeCooldowns.length, 1);
    assert.equal(liveRes.activeCooldowns[0].provider, "claude");
    assert.equal(liveRes.expiredCooldownCount, 1);

    // --offline: 외부 runner 호출 0회, 스냅샷 유지, 쿨다운 반영
    const offlineMock = createMockRunner();
    const offlineRes = applyLiveOverlay(collected.profile, {
      home,
      asOf: AS_OF,
      offline: true,
      runner: offlineMock.runner,
    });
    assert.equal(offlineMock.calls.length, 0);
    assert.equal(offlineRes.liveOverlayApplied, false);
    assert.equal(offlineRes.profile.providers.antigravity.quota["3p-weekly"].remainingFraction, 0.5);
    assert.equal(offlineRes.activeCooldowns.length, 1);

    // 프로브 실패 시 스냅샷 유지 + liveOverlayWarnings 기록
    const failingMock = createMockRunner({ agyUsageStatus: 1 });
    const failRes = applyLiveOverlay(collected.profile, {
      home,
      asOf: AS_OF,
      offline: false,
      runner: failingMock.runner,
    });
    assert.equal(failRes.profile.providers.antigravity.quota["3p-weekly"].remainingFraction, 0.5);
    assert.ok(failRes.liveOverlayWarnings.length > 0);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-5. pr_review·decision_panel·design_consult 작업별 추천 체인 및 cliArgs·timeoutMs를 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t5-"));
  try {
    const home = setupMockHome(tmp);
    const { runner } = createMockRunner();
    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner });

    // 1) pr_review: Phase 1 SSOT 기본 정책(claude: disabled, codex: enabled Plus/Pro Astra)에서 Gemini 작성 standard -> 1순위 Codex gpt-6.3-astra(high), 2순위 무료 3P Opus(useG1Credits:false)
    const revGemStd = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "antigravity|gemini-4-neon-high",
      runner,
    });
    assert.equal(revGemStd.schema, RECOMMENDATION_SCHEMA);
    assert.equal(revGemStd.authorFamily, "google");
    assert.equal(revGemStd.effectiveRisk, "standard");
    assert.equal(revGemStd.selected.agent, "codex");
    assert.equal(revGemStd.selected.model, "gpt-6.3-astra");
    assert.equal(revGemStd.selected.effort, "high");
    assert.equal(revGemStd.selected.planType, "plus");
    assert.equal(revGemStd.selected.effortCap, "high");
    assert.equal(revGemStd.selected.sameFamilyFallback, false);
    assert.deepEqual(revGemStd.selected.cliArgs, [
      "--agent",
      "codex",
      "--model",
      "gpt-6.3-astra",
      "--effort",
      "high",
      "--timeout-ms",
      "600000",
    ]);
    assert.equal(revGemStd.secondary.agent, "antigravity");
    assert.equal(revGemStd.secondary.model, "claude-opus-5-5-high");
    assert.equal(revGemStd.secondary.quotaBucket, "3p-weekly");
    assert.equal(revGemStd.secondary.useG1Credits, false);
    assert.deepEqual(revGemStd.secondary.cliArgs, [
      "--agent",
      "antigravity",
      "--model",
      "claude-opus-5-5-high",
      "--effort",
      "high",
      "--settings",
      '{"useG1Credits":false}',
      "--timeout-ms",
      "600000",
    ]);

    // 2) pr_review: unknown 작성 standard 요청 -> high 승격 -> 1순위 Codex gpt-6.3-astra, 2순위 무료 3P Opus
    const revUnknown = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "",
      runner,
    });
    assert.equal(revUnknown.authorFamily, "unknown");
    assert.equal(revUnknown.effectiveRisk, "high");
    assert.equal(revUnknown.selected.agent, "codex");
    assert.equal(revUnknown.selected.model, "gpt-6.3-astra");
    assert.equal(revUnknown.secondary.model, "claude-opus-5-5-high");

    // 3) pr_review: Claude 작성 high -> Antigravity Gemini Carbon High
    const revClaudeHigh = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "claude|claude-opus-5-5",
      runner,
    });
    assert.equal(revClaudeHigh.authorFamily, "anthropic");
    assert.equal(revClaudeHigh.selected.agent, "antigravity");
    assert.equal(revClaudeHigh.selected.model, "gemini-4-carbon-high");
    assert.equal(revClaudeHigh.secondary, null);

    // 4) decision_panel: 정상 이종 2인 패널 (Phase 1 SSOT: Carbon High × Codex gpt-6.3-astra high)
    const panelOk = recommendModels({
      home,
      asOf: AS_OF,
      task: "decision_panel",
      risk: "high",
      runner,
    });
    assert.equal(panelOk.panelistA.model, "gemini-4-carbon-high");
    assert.equal(panelOk.panelistB.agent, "codex");
    assert.equal(panelOk.panelistB.model, "gpt-6.3-astra");
    assert.equal(panelOk.panelistB.effort, "high");
    assert.equal(panelOk.crossFamilyDegraded, false);

    // 5) design_consult: primary + counterpart(Codex gpt-6.3-astra) + reasons
    const consult = recommendModels({
      home,
      asOf: AS_OF,
      task: "design_consult",
      risk: "high",
      runner,
    });
    assert.equal(consult.primary.agent, "antigravity");
    assert.equal(consult.primary.model, "gemini-4-carbon-high");
    assert.equal(consult.counterpart.agent, "codex");
    assert.equal(consult.counterpart.model, "gpt-6.3-astra");
    assert.ok(Array.isArray(consult.reasons) && consult.reasons.length >= 2);

    // 6) 로컬 claude: enabled 재가입 시 기존 로컬 Claude CLI 1순위·timeoutMs=600000 하위 호환 검증
    updateProviderPolicy({ home, asOf: AS_OF, provider: "claude", mode: "enabled" });
    const revLocalClaude = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "antigravity|gemini-4-neon-high",
      runner,
    });
    assert.equal(revLocalClaude.selected.agent, "claude");
    assert.equal(revLocalClaude.selected.model, "claude-sonnet-5-5");
    assert.equal(revLocalClaude.selected.timeoutMs, 600000);
    assert.deepEqual(revLocalClaude.selected.cliArgs, [
      "--agent",
      "claude",
      "--model",
      "claude-sonnet-5-5",
      "--effort",
      "high",
      "--timeout-ms",
      "600000",
    ]);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-6. PR #26 Option A 호환 가드(3P Sonnet 상한, 0.10 임계, 결제오류 차단, 서브모델 반전 폴백)를 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t6-"));
  try {
    const home = setupMockHome(tmp);
    const { runner } = createMockRunner();
    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner });
    // 로컬 Claude 재가입(enabled) + codex disabled + allow3pSonnet: true 호환 호출 시에도 SSOT 퇴출 가드가 allow3pSonnet: false를 강제함
    updateProviderPolicy({ home, asOf: AS_OF, provider: "claude", mode: "enabled" });
    updateProviderPolicy({ home, asOf: AS_OF, provider: "codex", mode: "disabled", allowCodexAstra: false });
    const retiredRes = updateProviderPolicy({
      home,
      asOf: AS_OF,
      provider: "antigravity",
      allow3pOpus: false,
      allow3pSonnet: true,
      min3pWeekly: 0.05,
    });
    assert.equal(retiredRes.guardrails.allow3pSonnet, false);
    assert.equal(retiredRes.guardrails.max3pModel, null);
    assert.ok(retiredRes.retiredOptionsIgnored?.includes("allow3pSonnet"));

    // A) 로컬 claude usage_limit 시 allow3pOpus: false & allow3pSonnet: false(퇴출) -> 3P Sonnet 절대 반환 금지, Carbon→Neon XHigh 반전 폴백
    updateCooldown({
      home,
      asOf: AS_OF,
      provider: "claude",
      action: "set",
      reason: "usage_limit",
      until: "2026-12-12T20:00:00+09:00",
    });
    const usageLimitNoOpus = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-carbon-high",
      runner,
    });
    assert.equal(usageLimitNoOpus.subscriptionErrorBlocked, false);
    assert.notEqual(usageLimitNoOpus.selected.model, "claude-sonnet-5-5-high");
    assert.equal(usageLimitNoOpus.selected.model, "gemini-4-neon-xhigh");
    assert.equal(usageLimitNoOpus.sameFamilyFallback, true);

    // allow3pOpus: true일 때 usage_limit -> 2순위 무료 3P claude-opus-5-5-high + useG1Credits: false 강제 주입
    updateProviderPolicy({ home, asOf: AS_OF, provider: "antigravity", allow3pOpus: true });
    const usageLimitRec = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-carbon-high",
      runner,
    });
    assert.equal(usageLimitRec.subscriptionErrorBlocked, false);
    assert.equal(usageLimitRec.selected.agent, "antigravity");
    assert.equal(usageLimitRec.selected.model, "claude-opus-5-5-high");
    assert.equal(usageLimitRec.secondary.max3pModel, "claude-opus-5-5-high");
    assert.equal(usageLimitRec.selected.useG1Credits, false);
    assert.equal(usageLimitRec.sameFamilyFallback, false);

    // B) 3p-weekly === 0.05 경계값 -> 3P 차단 & Carbon 작성자 반전 Neon XHigh 동일 가문 폴백
    const boundaryMock = createMockRunner({
      agyUsageJson: {
        command: {
          data: {
            groups: [
              {
                name: "Gemini",
                buckets: [
                  { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.7 },
                  { id: "gemini-5h", window: "5h", remaining_fraction: 0.7 },
                ],
              },
              {
                name: "3P",
                buckets: [
                  { id: "3p-weekly", window: "weekly", remaining_fraction: 0.05 },
                  { id: "3p-5h", window: "5h", remaining_fraction: 1, disabled: true },
                ],
              },
            ],
          },
        },
      },
    });
    const carbonAuthorFallback = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-carbon-high",
      runner: boundaryMock.runner,
    });
    assert.equal(carbonAuthorFallback.secondary.availableNow, false);
    assert.ok(
      carbonAuthorFallback.secondary.blockedReason === "fail_closed:3p_5h_disabled" ||
        carbonAuthorFallback.secondary.blockedReason === "quota:3p_weekly_below_threshold"
    );
    assert.equal(carbonAuthorFallback.selected.model, "gemini-4-neon-xhigh");
    assert.equal(carbonAuthorFallback.selected.effort, "xhigh");
    assert.deepEqual(carbonAuthorFallback.selected.cliArgs, [
      "--agent",
      "antigravity",
      "--model",
      "gemini-4-neon-xhigh",
      "--timeout-ms",
      "600000",
    ]);
    assert.equal(carbonAuthorFallback.selected.cliArgs.includes("--effort"), false);
    assert.equal(carbonAuthorFallback.sameFamilyFallback, true);
    assert.equal(carbonAuthorFallback.requiresTrackAOnFallback, true);
    assert.equal(carbonAuthorFallback.requiresOwnerConfirmationOnFallback, true);

    // Neon 작성자 standard -> 3순위 최후 폴백 Carbon High
    const neonAuthorFallback = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "antigravity|gemini-4-neon-high",
      runner: boundaryMock.runner,
    });
    assert.equal(neonAuthorFallback.selected.model, "gemini-4-carbon-high");
    assert.equal(neonAuthorFallback.sameFamilyFallback, true);

    // decision_panel에서도 이종 가문 모두 소진 시 crossFamilyDegraded: true
    const panelDegraded = recommendModels({
      home,
      asOf: AS_OF,
      task: "decision_panel",
      risk: "high",
      runner: boundaryMock.runner,
    });
    assert.equal(panelDegraded.crossFamilyDegraded, true);
    assert.equal(panelDegraded.panelistB.model, "gemini-4-neon-xhigh");

    // C) billing_error / auth_error 쿨다운 시 3p-weekly가 0.5로 남아 있어도 3P 우회 차단(secondary: null)
    for (const errReason of ["billing_error", "auth_error"]) {
      updateCooldown({
        home,
        asOf: AS_OF,
        provider: "claude",
        action: "set",
        reason: errReason,
        until: "2026-12-12T22:00:00+09:00",
      });
      const blockedRec = recommendModels({
        home,
        asOf: AS_OF,
        task: "pr_review",
        risk: "high",
        authorAgent: "antigravity|gemini-4-carbon-high",
        runner,
      });
      assert.equal(blockedRec.subscriptionErrorBlocked, true);
      assert.equal(blockedRec.secondary, null);
      assert.equal(blockedRec.selected.model, "gemini-4-neon-xhigh");
      assert.equal(blockedRec.sameFamilyFallback, true);
    }

    // D) codex를 emergency_only로 해금하면 3P 차단 상황에서 codex를 이종 가문 대체로 선택 (기본 allowCodexAstra: false -> gpt-6.2-sol 상한)
    updateProviderPolicy({ home, asOf: AS_OF, provider: "codex", mode: "emergency_only" });
    const withCodex = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-carbon-high",
      runner,
    });
    assert.equal(withCodex.selected.provider, "codex");
    assert.equal(withCodex.selected.model, "gpt-6.2-sol");
    assert.equal(withCodex.selected.effort, "medium");
    assert.equal(withCodex.sameFamilyFallback, false);

    // E) allow3pOpus: true 설정 + usage_limit 시 고위험 3P Opus 허용
    updateProviderPolicy({ home, asOf: AS_OF, provider: "antigravity", allow3pOpus: true });
    updateCooldown({
      home,
      asOf: AS_OF,
      provider: "claude",
      action: "set",
      reason: "usage_limit",
      until: "2026-12-12T22:00:00+09:00",
    });
    const opus3p = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-carbon-high",
      runner,
    });
    assert.equal(opus3p.selected.agent, "antigravity");
    assert.equal(opus3p.selected.model, "claude-opus-5-5-high");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-7. 프로파일 누락, 손상 JSON, 스키마 불일치 시 Fail-Safe 정적 기본 폴백을 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t7-"));
  try {
    const emptyHome = path.join(tmp, "empty-home");
    mkdirSync(emptyHome, { recursive: true });
    const { runner } = createMockRunner();

    // 1) 빈 홈(프로파일 미존재)
    const missingLoad = loadProfileSafe({ home: emptyHome });
    assert.equal(missingLoad.ok, false);
    assert.equal(missingLoad.reason, "PROFILE_NOT_FOUND");
    const recMissing = recommendModels({
      home: emptyHome,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-neon-high",
      offline: true,
    });
    assert.equal(recMissing.ok, true);
    assert.equal(recMissing.fallbackToStaticDefaults, true);
    // 1R Major 5·6 Fail-Closed: offline + 프로파일/할당량 미확인(quota: null) 시 자동 배정 차단
    assert.equal(recMissing.antigravityTier.autoInvokeBlocked, true);
    assert.equal(recMissing.allReviewersUnavailable, true);
    assert.equal(recMissing.autoApproveBlocked, true);
    assert.equal(recMissing.selected, null);

    // 2) 손상 JSON
    const stateDir = resolveStateDir({ home: emptyHome });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(path.join(stateDir, "profile.json"), "{not-valid-json", "utf8");
    const recCorrupt = recommendModels({
      home: emptyHome,
      asOf: AS_OF,
      task: "decision_panel",
      risk: "standard",
      runner,
    });
    assert.equal(recCorrupt.ok, true);
    assert.equal(recCorrupt.fallbackToStaticDefaults, true);
    assert.equal(recCorrupt.panelistA.model, "gemini-4-neon-xhigh");

    // 3) 잘못된 schema
    writeFileSync(
      path.join(stateDir, "profile.json"),
      JSON.stringify({ schema: "wrong-schema/999", providers: {} }),
      "utf8"
    );
    const recMismatch = recommendModels({
      home: emptyHome,
      asOf: AS_OF,
      task: "design_consult",
      risk: "standard",
      offline: true,
    });
    assert.equal(recMismatch.ok, true);
    assert.equal(recMismatch.fallbackToStaticDefaults, true);
    assert.equal(recMismatch.primary.agent, "antigravity");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-8. 경로 감옥(.. 탈출·외부 stateDir·심볼릭 링크 거부) 및 상태 폴더 0700·파일 0600 권한을 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t8-"));
  try {
    const home = setupMockHome(tmp);
    const { runner } = createMockRunner();

    // .. 탈출 거부
    assert.throws(() => resolveStateDir({ home: `${home}/../escape` }), /상위/);
    assert.throws(() => resolveStateDir({ home, stateDir: `${home}/.local/state/../../evil` }), /상위/);
    assert.throws(() => resolveStateDir({ home, stateDir: path.join(tmp, "outside") }), /경계/);

    // 정상 쓰기 후 권한 검증 (디렉터리 0700, 모든 파일 0600)
    await collectOAuthProfile({ home, asOf: AS_OF, writeSummary: true, skipBenchmarks: true, runner });
    updateCooldown({
      home,
      asOf: AS_OF,
      provider: "claude",
      action: "set",
      reason: "manual",
      until: "2026-12-13T00:00:00+09:00",
    });
    const stateDir = resolveStateDir({ home });
    assert.equal(statSync(stateDir).mode & 0o777, 0o700);
    for (const f of ["profile.json", "cooldowns.json", "profile-summary.md"]) {
      const full = path.join(stateDir, f);
      assert.equal(existsSync(full), true);
      assert.equal(statSync(full).mode & 0o777, 0o600);
    }

    // profile.json 심볼릭 링크 교체 시 읽기·추천·쓰기 모두 거부
    const symHome = path.join(tmp, "sym-home");
    mkdirSync(path.join(symHome, ".local/state/gon-orca-bots/model-advisor"), { recursive: true });
    const realTarget = path.join(tmp, "outside-target.json");
    writeFileSync(realTarget, "{}", "utf8");
    symlinkSync(
      realTarget,
      path.join(symHome, ".local/state/gon-orca-bots/model-advisor/profile.json")
    );
    assert.throws(() => loadProfileSafe({ home: symHome }), /심볼릭 링크/);
    assert.throws(
      () => recommendModels({ home: symHome, asOf: AS_OF, task: "pr_review", offline: true }),
      /심볼릭 링크/
    );

    // 상태 디렉터리 자체가 심볼릭 링크인 경우 거부
    const symDirHome = path.join(tmp, "sym-dir-home");
    mkdirSync(path.join(symDirHome, ".local/state/gon-orca-bots"), { recursive: true });
    symlinkSync(tmp, path.join(symDirHome, ".local/state/gon-orca-bots/model-advisor"));
    assert.throws(() => resolveStateDir({ home: symDirHome }), /심볼릭 링크/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-9. CLI 서브커맨드 종료 코드, 7일 노후 경고 Markdown, 및 ./rsi-guard.mjs 외 로컬 의존성 0개를 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t9-"));
  try {
    const home = setupMockHome(tmp);
    const { runner } = createMockRunner();

    const invoke = async (argv) => {
      let stdout = "";
      let stderr = "";
      const exitCode = await main(argv, {
        runner,
        stdout: (s) => {
          stdout += s;
        },
        stderr: (s) => {
          stderr += s;
        },
      });
      return { exitCode, stdout, stderr };
    };

    // collect --dry-run (파일 미생성)
    const dry = await invoke(["collect", "--home", home, "--as-of", AS_OF, "--dry-run", "--skip-benchmarks", "--compact"]);
    assert.equal(dry.exitCode, 0);
    const dryJson = JSON.parse(dry.stdout);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.profilePath, null);
    assert.equal(existsSync(path.join(resolveStateDir({ home }), "profile.json")), false);

    // collect --write-summary
    const col = await invoke(["collect", "--home", home, "--as-of", AS_OF, "--write-summary", "--skip-benchmarks", "--compact"]);
    assert.equal(col.exitCode, 0);
    assert.equal(JSON.parse(col.stdout).summaryPath, "~/.local/state/gon-orca-bots/model-advisor/profile-summary.md");

    // status --format md (8일 경과 시 staleWarning: true)
    const staleAsOf = "2026-12-20T16:00:00+09:00";
    const stJsonRun = await invoke(["status", "--home", home, "--as-of", staleAsOf, "--compact"]);
    assert.equal(stJsonRun.exitCode, 0);
    const stJson = JSON.parse(stJsonRun.stdout);
    assert.equal(stJson.staleWarning, true);

    const stMdRun = await invoke(["status", "--home", home, "--as-of", staleAsOf, "--format", "md"]);
    assert.equal(stMdRun.exitCode, 0);
    assert.ok(stMdRun.stdout.includes("노후 경고(7일 초과)"));
    assert.ok(stMdRun.stdout.includes("| antigravity |"));

    // formatStatusMarkdown 직접 호출 검증
    assert.ok(formatStatusMarkdown({ collected: false }).includes("미수집"));

    // policy + cooldown --set / --clear + recommend
    const polRun = await invoke(["policy", "--home", home, "--as-of", AS_OF, "--provider", "codex", "--mode", "enabled", "--plan", "pro", "--compact"]);
    assert.equal(polRun.exitCode, 0);
    assert.equal(JSON.parse(polRun.stdout).policies.codex, "enabled");

    const cdSet = await invoke([
      "cooldown",
      "--home",
      home,
      "--as-of",
      AS_OF,
      "--provider",
      "claude",
      "--set",
      "--reason",
      "usage_limit",
      "--until",
      "2026-12-12T20:00:00+09:00",
      "--compact",
    ]);
    assert.equal(cdSet.exitCode, 0);
    assert.equal(JSON.parse(cdSet.stdout).schema, COOLDOWNS_SCHEMA);

    const recRun = await invoke([
      "recommend",
      "--home",
      home,
      "--as-of",
      AS_OF,
      "--task",
      "pr_review",
      "--risk",
      "high",
      "--author-agent",
      "antigravity|gemini-4-carbon-high",
      "--offline",
      "--compact",
    ]);
    assert.equal(recRun.exitCode, 0);
    assert.equal(JSON.parse(recRun.stdout).selected.model, "gpt-6.3-astra");

    const cdClear = await invoke(["cooldown", "--home", home, "--as-of", AS_OF, "--provider", "claude", "--clear", "--compact"]);
    assert.equal(cdClear.exitCode, 0);
    assert.equal(JSON.parse(cdClear.stdout).entries.length, 0);

    // 잘못된 인자 -> exitCode 2
    assert.equal((await invoke(["recommend", "--home", home, "--task", "invalid_task"])).exitCode, 2);
    assert.equal(
      (await invoke(["cooldown", "--home", home, "--provider", "claude", "--set", "--reason", "manual", "--until", "2026-12-12T10:00:00"])).exitCode,
      2
    );
    assert.equal((await invoke(["unknown-cmd"])).exitCode, 2);

    // 실제 서브프로세스 실행 검증 (--help) + 심볼릭 링크 경유(bin 시뮬레이션) 실행 검증
    const child = spawnSync("node", [CLI_PATH, "--help"], { encoding: "utf8", shell: false });
    assert.equal(child.status, 0);
    assert.ok(child.stdout.includes("model-advisor"));

    const binDir = path.join(tmp, "bin");
    mkdirSync(binDir, { recursive: true });
    const symlinkCli = path.join(binDir, "model-advisor-bin.mjs");
    symlinkSync(CLI_PATH, symlinkCli);
    const symChild = spawnSync("node", [symlinkCli, "--help"], { encoding: "utf8", shell: false });
    assert.equal(symChild.status, 0);
    assert.ok(symChild.stdout.includes("model-advisor"));

    // 의존성 폐포 검증: ./rsi-guard.mjs 외 로컬 모듈(scripts/install.mjs 등) 미참조
    const closure = computeImportClosure([CLI_PATH], { relativeTo: REPO_ROOT });
    assert.deepEqual(closure, ["src/model-advisor.mjs", "src/rsi-guard.mjs"]);
    assert.equal(DEFAULT_ADVISOR_POLICY.guardrails.max3pModel, "claude-opus-5-5-high");
    assert.ok(DEFAULT_COOLDOWN_REASONS.includes("billing_error"));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

/**
 * 테스트용 Next.js RSC(`self.__next_f.push`) 리더보드 HTML 픽스처를 생성한다.
 * @param {Array<any>} models
 */
function buildMockLeaderboardHtml(models) {
  const payload = JSON.stringify({
    decoy: [{ id: "decoy-1", name: "not a model array" }],
    quoteExample: 'escaped "quote" test',
    rows: models,
  });
  const splitAt = Math.floor(payload.length / 2);
  const c1 = JSON.stringify(`0:${payload.slice(0, splitAt)}`);
  const c2 = JSON.stringify(payload.slice(splitAt));
  return [
    "<!doctype html><html><head><title>Leaderboard</title></head><body>",
    `<script>self.__next_f.push([1,${c1}])</script>`,
    `<script>self.__next_f.push([1,${c2}])</script>`,
    "</body></html>",
  ].join("");
}

/**
 * 표준 Artificial Analysis 모델 카탈로그 픽스처를 생성한다.
 */
function buildMockAaRawModels() {
  return [
    {
      id: "aa-gem-carbon-high",
      release: { slug: "gemini-4-carbon", name: "Gemini 4 Carbon" },
      name: "Gemini 4 Carbon (High)",
      shortName: "Gemini 4 Carbon (high)",
      suffix: "High",
      modelCreatorName: "Google",
      intelligenceIndex: 60.13,
      contextWindowTokens: 1000000,
      price1mInputTokens: 4,
      price1mOutputTokens: 20,
      scores: {
        "terminalbench-4-1": 0.662,
        "frontiercode-2-0": 0.406,
        "omniscience-non-hallucination": 0.886,
        "artificial-analysis-long-context-reasoning": 0.82,
      },
    },
    {
      id: "aa-gem-neon-xhigh",
      release: { slug: "gemini-4-neon", name: "Gemini 4 Neon" },
      name: "Gemini 4 Neon (Xhigh)",
      shortName: "Gemini 4 Neon (xhigh)",
      suffix: "Xhigh",
      modelCreatorName: "Google",
      intelligenceIndex: 62.5,
      contextWindowTokens: 1000000,
      price1mInputTokens: 6,
      price1mOutputTokens: 30,
      scores: {
        "terminalbench-4-1": 0.68,
        "frontiercode-2-0": 0.46,
        "omniscience-non-hallucination": 0.87,
        "artificial-analysis-long-context-reasoning": 0.81,
      },
    },
    {
      id: "aa-gem-neon-high",
      release: { slug: "gemini-4-neon", name: "Gemini 4 Neon" },
      name: "Gemini 4 Neon (High)",
      shortName: "Gemini 4 Neon (high)",
      suffix: "High",
      modelCreatorName: "Google",
      intelligenceIndex: 59.82,
      contextWindowTokens: 1000000,
      price1mInputTokens: 3,
      price1mOutputTokens: 15,
      scores: {
        "terminalbench-4-1": 0.636,
        "frontiercode-2-0": 0.433,
        "omniscience-non-hallucination": 0.861,
      },
    },
    {
      id: "aa-gem-hydrogen-high",
      release: { slug: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
      name: "Gemini 4 Hydrogen (High)",
      shortName: "Gemini 4 Hydrogen (high)",
      suffix: "High",
      modelCreatorName: "Google",
      intelligenceIndex: 55.5,
      contextWindowTokens: 1000000,
      price1mInputTokens: 1.5,
      price1mOutputTokens: 7.5,
      scores: {
        "terminalbench-4-1": 0.59,
        "frontiercode-2-0": 0.42,
        "omniscience-non-hallucination": 0.92,
      },
    },
    {
      id: "aa-claude-opus-max",
      release: { slug: "claude-opus-5-5", name: "Claude Opus 5.5" },
      name: "Claude Opus 5.5 (Max, Default Fallback)",
      shortName: "Claude Opus 5.5 (max)",
      suffix: "Max, Default Fallback",
      modelCreatorName: "Anthropic",
      intelligenceIndex: 59.12,
      contextWindowTokens: 1000000,
      price1mInputTokens: 4,
      price1mOutputTokens: 20,
      scores: {
        "terminalbench-4-1": 0.591,
        "frontiercode-2-0": 0.469,
        "omniscience-non-hallucination": 0.497,
      },
    },
    {
      id: "aa-claude-opus-high",
      release: { slug: "claude-opus-5-5", name: "Claude Opus 5.5" },
      name: "Claude Opus 5.5 (High, Default Fallback)",
      shortName: "Claude Opus 5.5 (high)",
      suffix: "High, Default Fallback",
      modelCreatorName: "Anthropic",
      intelligenceIndex: 54.8,
      contextWindowTokens: 1000000,
      price1mInputTokens: 4,
      price1mOutputTokens: 20,
      scores: {
        "terminalbench-4-1": 0.561,
        "frontiercode-2-0": 0.359,
        "omniscience-non-hallucination": 0.361,
      },
    },
    {
      id: "aa-claude-sonnet-high",
      release: { slug: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
      name: "Claude Sonnet 5.5 (High, Default Fallback)",
      shortName: "Claude Sonnet 5.5 (high)",
      suffix: "High, Default Fallback",
      modelCreatorName: "Anthropic",
      intelligenceIndex: 53.2,
      contextWindowTokens: 1000000,
      price1mInputTokens: 2,
      price1mOutputTokens: 10,
      scores: {
        "terminalbench-4-1": 0.52,
        "frontiercode-2-0": 0.35,
        "omniscience-non-hallucination": 0.55,
      },
    },
    {
      id: "aa-gpt-6-3-astra-high",
      release: { slug: "gpt-6-3-astra", name: "GPT-6.3 Astra" },
      name: "GPT-6.3 Astra (High)",
      shortName: "GPT-6.3 Astra (high)",
      suffix: "High",
      modelCreatorName: "OpenAI",
      intelligenceIndex: 63.0,
      contextWindowTokens: 1000000,
      price1mInputTokens: 12,
      price1mOutputTokens: 60,
      scores: {
        "terminalbench-4-1": 0.65,
        "frontiercode-2-0": 0.48,
        "omniscience-non-hallucination": 0.5,
      },
    },
    {
      id: "aa-gpt-6-3-astra-medium",
      release: { slug: "gpt-6-3-astra", name: "GPT-6.3 Astra" },
      name: "GPT-6.3 Astra (Medium)",
      shortName: "GPT-6.3 Astra (medium)",
      suffix: "Medium",
      modelCreatorName: "OpenAI",
      intelligenceIndex: 57.2,
      contextWindowTokens: 1000000,
      price1mInputTokens: 12,
      price1mOutputTokens: 60,
      scores: {
        "terminalbench-4-1": 0.61,
        "frontiercode-2-0": 0.45,
        "omniscience-non-hallucination": 0.5,
      },
    },
    {
      id: "aa-gpt-6-2-sol-high",
      release: { slug: "gpt-6-2-sol", name: "GPT-6.2 Sol" },
      name: "GPT-6.2 Sol (High)",
      shortName: "GPT-6.2 Sol (high)",
      suffix: "High",
      modelCreatorName: "OpenAI",
      intelligenceIndex: 56.8,
      contextWindowTokens: 1000000,
      price1mInputTokens: 2,
      price1mOutputTokens: 10,
      scores: {
        "terminalbench-4-1": 0.59,
        "frontiercode-2-0": 0.42,
        "omniscience-non-hallucination": 0.45,
      },
    },
  ];
}

test("ma-10. API v2 2페이지 페이지네이션, 무비밀 키 가드 및 실패 시 공개 리더보드 자동 폴백을 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t10-"));
  try {
    const home = setupMockHome(tmp);
    const { runner } = createMockRunner();
    const secretApiKey = "aa_secret_test_key_987654321";
    /** @type {Array<{ url: string, apiKeyHeader: string | null }>} */
    const fetchCalls = [];

    const apiMockFetch = async (url, init = {}) => {
      const headers = init.headers || {};
      fetchCalls.push({ url: String(url), apiKeyHeader: headers["x-api-key"] || null });
      const u = new URL(String(url));
      const page = Number(u.searchParams.get("page") || "1");
      if (u.pathname === "/api/v2/language/models") {
        const body =
          page === 1
            ? {
                pagination: { page: 1, page_size: 100, total_pages: 2, has_more: true },
                data: [
                  {
                    id: "api-gem-carbon-high",
                    slug: "gemini-4-carbon-high",
                    name: "Gemini 4 Carbon (High)",
                    model_creator: { name: "Google" },
                    context_window_tokens: 1000000,
                    evaluations: { artificial_analysis_intelligence_index: 60.1 },
                    pricing: { price_1m_input_tokens: 4, price_1m_output_tokens: 20 },
                  },
                ],
              }
            : {
                pagination: { page: 2, page_size: 100, total_pages: 2, has_more: false },
                data: [
                  {
                    id: "api-claude-opus",
                    slug: "claude-opus-5-5",
                    name: "Claude Opus 5.5 (High)",
                    model_creator: { name: "Anthropic" },
                    context_window_tokens: 1000000,
                    evaluations: { artificial_analysis_intelligence_index: 54.5 },
                    pricing: { price_1m_input_tokens: 4, price_1m_output_tokens: 20 },
                  },
                ],
              };
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      throw new Error(`예기치 않은 URL 호출: ${url}`);
    };

    const collected = await collectOAuthProfile({
      home,
      asOf: AS_OF,
      apiKey: secretApiKey,
      writeSummary: true,
      runner,
      fetchFn: apiMockFetch,
    });

    assert.equal(fetchCalls.length, 2);
    assert.equal(fetchCalls[0].apiKeyHeader, secretApiKey);
    assert.equal(fetchCalls[1].apiKeyHeader, secretApiKey);
    assert.equal(collected.profile.benchmarkSource.mode, "api_v2");
    assert.equal(collected.profile.benchmarkSource.totalCatalogModels, 2);
    assert.ok(collected.profile.benchmarkSource.matchedLocalModels >= 2);
    assert.equal(
      collected.profile.providers.antigravity.artificialAnalysis["gemini-4-carbon-high"].intelligenceIndex,
      60.1
    );

    const stateDir = resolveStateDir({ home });
    const profileRaw = readFileSync(path.join(stateDir, "profile.json"), "utf8");
    const summaryRaw = readFileSync(path.join(stateDir, "profile-summary.md"), "utf8");
    const serializedRes = JSON.stringify(collected);
    for (const text of [profileRaw, summaryRaw, serializedRes]) {
      assert.equal(text.includes(secretApiKey), false, "API 키가 저장 파일 또는 출력에 노출되었습니다.");
    }

    // API v2가 429 실패 + 에러에 키가 포함된 상황에서도 공개 리더보드로 자동 폴백하며 키를 노출하지 않음
    const leaderboardHtml = buildMockLeaderboardHtml(buildMockAaRawModels());
    const fallbackFetch = async (url) => {
      const u = new URL(String(url));
      if (u.pathname === "/api/v2/language/models") {
        return new Response(`rate limited for ${secretApiKey}`, { status: 429 });
      }
      if (u.pathname === "/leaderboards/models") {
        return new Response(leaderboardHtml, { status: 200, headers: { "content-type": "text/html" } });
      }
      throw new Error(`unexpected ${url}`);
    };

    const fbBench = await fetchArtificialAnalysisBenchmarks({
      asOf: AS_OF,
      apiKey: secretApiKey,
      fetchFn: fallbackFetch,
    });
    assert.equal(fbBench.mode, "public_leaderboard");
    assert.equal(fbBench.catalog.length, buildMockAaRawModels().length);
    assert.ok(fbBench.benchmarkSource.warnings.some((w) => w.includes("AA_API_HTTP_ERROR")));
    assert.equal(JSON.stringify(fbBench).includes(secretApiKey), false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-11. 공개 리더보드 Next.js RSC 파싱, 슬러그·suffix 정규화 및 2-Phase 오케스트레이터 제외를 검증한다", () => {
  const html = buildMockLeaderboardHtml(buildMockAaRawModels());
  const catalog = parseArtificialAnalysisLeaderboardHtml(html, { fetchedAt: AS_OF });
  assert.equal(catalog.length, buildMockAaRawModels().length);

  // gpt-6.3-astra -> gpt-6-3-astra (점->하이픈 치환, effort 미지정 시 high 우선)
  const astraHigh = matchArtificialAnalysisModel("gpt-6.3-astra", catalog);
  assert.equal(astraHigh.matched, true);
  assert.equal(astraHigh.releaseSlug, "gpt-6-3-astra");
  assert.equal(astraHigh.effort, "high");
  assert.equal(astraHigh.sourceUrl, "https://artificialanalysis.ai/models/gpt-6-3-astra");
  assert.equal(astraHigh.blendedPrice1m, 24);

  const astraMed = matchArtificialAnalysisModel("gpt-6.3-astra", catalog, { preferredEffort: "medium" });
  assert.equal(astraMed.matched, true);
  assert.equal(astraMed.effort, "medium");

  // 공급자 접두사 제거 + 점->하이픈
  const solMatch = matchArtificialAnalysisModel("openai/gpt-6.2-sol", catalog);
  assert.equal(solMatch.matched, true);
  assert.equal(solMatch.releaseSlug, "gpt-6-2-sol");
  assert.equal(solMatch.blendedPrice1m, 4);

  // "High, Default Fallback" / "Max, Default Fallback" suffix 정규화
  const opusDefault = matchArtificialAnalysisModel("claude-opus-5-5", catalog);
  assert.equal(opusDefault.matched, true);
  assert.equal(opusDefault.effort, "high");

  const opusMax = matchArtificialAnalysisModel("claude-opus-5-5", catalog, { preferredEffort: "max" });
  assert.equal(opusMax.matched, true);
  assert.equal(opusMax.effort, "max");

  // 2-Phase Orchestrator 래퍼 제외
  const orch = matchArtificialAnalysisModel("gemini-pro-orchestrator-neon", catalog);
  assert.deepEqual(orch, {
    matched: false,
    wrapperModel: true,
    excludedFromAdvisoryPool: true,
    reason: "2-Phase Orchestrator wrapper excluded from review/consult pool",
  });
});

test("ma-12. 작업별 AA 점수화, high/standard 순위 전환, policyBlockedTopCandidates 및 Option A 최우선을 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t12-"));
  try {
    // 1) computeArtificialAnalysisTaskScores: 가중치·결측치 정규화·3:1 단가 효율 공식
    const freeApiOnlyIi = computeArtificialAnalysisTaskScores(
      { intelligenceIndex: 58.2, blendedPrice1m: 4 },
      { task: "pr_review" }
    );
    assert.equal(freeApiOnlyIi.hasAaScore, true);
    assert.deepEqual(freeApiOnlyIi.usedMetrics, ["intelligenceIndex"]);
    assert.deepEqual(freeApiOnlyIi.normalizedWeights, { intelligenceIndex: 1 });
    assert.equal(freeApiOnlyIi.aaQualityScore, 58.2);
    assert.equal(freeApiOnlyIi.aaEfficiencyScore, 58.2);

    const expensiveScores = computeArtificialAnalysisTaskScores({
      intelligenceIndex: 60,
      frontierCode2: 0.5,
      terminalBench41: 0.6,
      nonHallucination: 0.8,
      price1mInputTokens: 8,
      price1mOutputTokens: 40,
    });
    assert.equal(expensiveScores.blendedPrice1m, 16);
    assert.equal(expensiveScores.pr_review.aaQualityScore, 59);
    // 16 / 4 = 4 => log2(4) = 2 => 59 - 12 * 2 = 35
    assert.equal(expensiveScores.pr_review.aaEfficiencyScore, 35);
    assert.equal(
      DEFAULT_AA_TASK_WEIGHTS.design_consult.intelligenceIndex +
        DEFAULT_AA_TASK_WEIGHTS.design_consult.nonHallucination +
        DEFAULT_AA_TASK_WEIGHTS.design_consult.frontierCode2,
      1
    );

    // 2) 라이브 모사 카탈로그로 수집 후 recommendModels 순위 검증
    const home = setupMockHome(tmp);
    const { runner } = createMockRunner();
    const html = buildMockLeaderboardHtml(buildMockAaRawModels());
    const collected = await collectOAuthProfile({
      home,
      asOf: AS_OF,
      writeSummary: true,
      runner,
      fetchFn: async () => new Response(html, { status: 200 }),
    });

    assert.equal(collected.profile.benchmarkSource.mode, "public_leaderboard");
    const summaryMd = readFileSync(path.join(resolveStateDir({ home }), "profile-summary.md"), "utf8");
    assert.ok(summaryMd.includes("Artificial Analysis (https://artificialanalysis.ai)"));
    for (const col of ["AAII", "FrontierCode 2.0", "Terminal-Bench 4.1", "비환각률", "3:1 단가($/1M)", "출처 URL"]) {
      assert.ok(summaryMd.includes(col), `summary.md에 컬럼 누락: ${col}`);
    }

    // Claude 작성 PR: high -> gemini-4-neon-xhigh (최고 품질), standard -> Ultra Green gemini-4-neon-xhigh (Yellow 시 gemini-4-neon-high)
    // 정책상 disabled인 로컬 claude 후보는 policyBlockedTopCandidates에 기록된다
    updateProviderPolicy({ home, asOf: AS_OF, provider: "codex", mode: "emergency_only", allowCodexAstra: false });
    const revHigh = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "claude|claude-opus-5-5",
      offline: true,
      runner,
    });
    assert.equal(revHigh.evaluationBasis.primarySource, "Artificial Analysis (https://artificialanalysis.ai)");
    assert.equal(revHigh.evaluationBasis.riskMode, "quality_first");
    assert.equal(revHigh.selected.model, "gemini-4-neon-xhigh");
    assert.ok(typeof revHigh.selected.aaScore === "number");
    assert.equal(revHigh.selected.sourceUrl, "https://artificialanalysis.ai/models/gemini-4-neon");
    assert.ok(revHigh.policyBlockedTopCandidates.some((c) => c.provider === "claude" && c.policyMode === "disabled"));
    assert.notEqual(revHigh.selected.provider, "codex");

    const revStd = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "claude|claude-opus-5-5",
      offline: true,
      runner,
    });
    assert.equal(revStd.evaluationBasis.riskMode, "efficiency_adjusted");
    assert.equal(revStd.selected.model, "gemini-4-neon-xhigh");

    // design_consult: disabled인 claude는 policyBlockedTopCandidates에만, emergency_only인 codex는 primary/counterpart 미편입
    const consultDisabled = recommendModels({
      home,
      asOf: AS_OF,
      task: "design_consult",
      risk: "high",
      offline: true,
      runner,
    });
    assert.notEqual(consultDisabled.primary.provider, "codex");
    assert.notEqual(consultDisabled.counterpart?.provider, "codex");
    assert.ok(consultDisabled.policyBlockedTopCandidates.length > 0);

    // codex 해금(enabled) 시 allowCodexAstra: false이면 high에서도 gpt-6.2-sol 상한 유지; allowCodexAstra: true 명시 시만 Astra 허용
    updateProviderPolicy({ home, asOf: AS_OF, provider: "codex", mode: "enabled" });
    const panelHighCodexCapped = recommendModels({
      home,
      asOf: AS_OF,
      task: "decision_panel",
      risk: "high",
      offline: true,
      runner,
    });
    assert.equal(panelHighCodexCapped.panelistA.model, "gemini-4-neon-xhigh");
    assert.equal(panelHighCodexCapped.panelistB.provider, "codex");
    assert.equal(panelHighCodexCapped.panelistB.model, "gpt-6.2-sol");
    assert.equal(panelHighCodexCapped.panelistB.effort, "medium");

    updateProviderPolicy({ home, asOf: AS_OF, provider: "codex", allowCodexAstra: true });
    const panelHighCodex = recommendModels({
      home,
      asOf: AS_OF,
      task: "decision_panel",
      risk: "high",
      offline: true,
      runner,
    });
    assert.equal(panelHighCodex.panelistA.model, "gemini-4-neon-xhigh");
    assert.equal(panelHighCodex.panelistB.provider, "codex");
    assert.equal(panelHighCodex.panelistB.model, "gpt-6.3-astra");

    const panelStdCodex = recommendModels({
      home,
      asOf: AS_OF,
      task: "decision_panel",
      risk: "standard",
      offline: true,
      runner,
    });
    assert.equal(panelStdCodex.panelistB.provider, "codex");
    assert.equal(panelStdCodex.panelistB.model, "gpt-6.3-astra");

    // Option A 최우선 가드 검증: claude enabled + codex 차단 + claude usage_limit 시에도 퇴출 Sonnet 5.5는 반환 불가(allow3pOpus: true 시 3P Opus만 허용)
    updateProviderPolicy({ home, asOf: AS_OF, provider: "claude", mode: "enabled" });
    updateProviderPolicy({ home, asOf: AS_OF, provider: "codex", mode: "disabled", allow3pOpus: true, allow3pSonnet: true, allowCodexAstra: false });
    updateCooldown({
      home,
      asOf: AS_OF,
      provider: "claude",
      action: "set",
      reason: "usage_limit",
      until: "2026-12-12T22:00:00+09:00",
    });
    const optionAGuard = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-carbon-high",
      offline: true,
      runner,
    });
    assert.equal(optionAGuard.selected.agent, "antigravity");
    assert.equal(optionAGuard.selected.model, "claude-opus-5-5-high");
    assert.equal(optionAGuard.selected.allow3pSonnet, false);

    // billing_error 시 3P 완전 차단
    updateCooldown({
      home,
      asOf: AS_OF,
      provider: "claude",
      action: "set",
      reason: "billing_error",
      until: "2026-12-12T22:00:00+09:00",
    });
    const billingBlocked = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-carbon-high",
      offline: true,
      runner,
    });
    assert.equal(billingBlocked.subscriptionErrorBlocked, true);
    assert.equal(billingBlocked.secondary, null);

    // status --format md 검증
    let mdOut = "";
    const statusCode = await main(["status", "--home", home, "--as-of", AS_OF, "--format", "md"], {
      runner,
      stdout: (s) => {
        mdOut += s;
      },
    });
    assert.equal(statusCode, 0);
    assert.ok(mdOut.includes("Artificial Analysis (https://artificialanalysis.ai)"));
    assert.ok(mdOut.includes("## 모델별 Artificial Analysis 평가 지표"));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-13. Fail-Open 캐시 보존 -> 정적 폴백 및 recommend 시 0-네트워크(fetch 0회)를 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t13-"));
  const originalFetch = globalThis.fetch;
  try {
    const home = setupMockHome(tmp);
    const { runner } = createMockRunner();
    const html = buildMockLeaderboardHtml(buildMockAaRawModels());

    // 1) 1차 정상 수집
    const first = await collectOAuthProfile({
      home,
      asOf: AS_OF,
      runner,
      fetchFn: async () => new Response(html, { status: 200 }),
    });
    assert.equal(first.profile.benchmarkSource.mode, "public_leaderboard");

    // 2) 2차 수집 시 네트워크 오류 -> cached_snapshot 보존
    const second = await collectOAuthProfile({
      home,
      asOf: AS_OF,
      runner,
      fetchFn: async () => new Response("upstream error", { status: 503 }),
    });
    assert.equal(second.profile.benchmarkSource.mode, "cached_snapshot");
    assert.ok(second.profile.benchmarkSource.matchedLocalModels > 0);
    assert.equal(
      second.profile.providers.antigravity.artificialAnalysis["gemini-4-carbon-high"].sourceKind,
      "cached_snapshot"
    );

    // 3) 캐시 없는 새 홈에서 실패 -> static_fallback
    const emptyHome = path.join(tmp, "empty-home");
    mkdirSync(emptyHome, { recursive: true });
    const staticRes = await collectOAuthProfile({
      home: emptyHome,
      asOf: AS_OF,
      runner,
      fetchFn: async () => new Response("bad html", { status: 500 }),
    });
    assert.equal(staticRes.profile.benchmarkSource.mode, "static_fallback");
    assert.equal(staticRes.profile.benchmarkSource.totalCatalogModels, 0);
    assert.equal(staticRes.profile.benchmarkSource.matchedLocalModels, 0);

    // 4) recommendModels 및 recommend CLI 호출 시 globalThis.fetch 절대 미호출(0-네트워크)
    let fetchAttempted = false;
    globalThis.fetch = async () => {
      fetchAttempted = true;
      throw new Error("recommend 단계에서 네트워크 호출이 발생했습니다.");
    };

    const rec = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "claude|claude-opus-5-5",
      runner,
    });
    assert.equal(rec.ok, true);
    assert.equal(fetchAttempted, false);

    let cliOut = "";
    const cliExit = await main(
      ["recommend", "--home", home, "--as-of", AS_OF, "--task", "decision_panel", "--compact"],
      {
        runner,
        stdout: (s) => {
          cliOut += s;
        },
      }
    );
    assert.equal(cliExit, 0);
    assert.equal(JSON.parse(cliOut).ok, true);
    assert.equal(fetchAttempted, false);
  } finally {
    globalThis.fetch = originalFetch;
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-14. SSRF URL/리다이렉트 차단 및 8MB 응답 크기 상한 보안 가드를 검증한다", async () => {
  // 1) 허용 호스트 외 URL 즉시 거부 + fetchFn 0회 호출
  let evilCalled = 0;
  const spyFetch = async () => {
    evilCalled += 1;
    return new Response("ok", { status: 200 });
  };

  for (const badUrl of [
    "https://evil.example/leaderboards/models",
    "http://artificialanalysis.ai/leaderboards/models",
    "https://artificialanalysis.ai.evil.com/leaderboards/models",
    "https://user:pass@artificialanalysis.ai/leaderboards/models",
  ]) {
    await assert.rejects(
      () => fetchArtificialAnalysisBenchmarks({ leaderboardUrl: badUrl, fetchFn: spyFetch }),
      (err) => err?.code === "SSRF_URL_FORBIDDEN"
    );
  }
  assert.equal(evilCalled, 0);

  // 2) 302 외부 리다이렉트 차단
  /** @type {string[]} */
  const requestedUrls = [];
  const redirectFetch = async (url) => {
    requestedUrls.push(String(url));
    return {
      status: 302,
      ok: false,
      url: String(url),
      headers: new Headers({ location: "https://evil.example/steal" }),
      body: { cancel: async () => {} },
    };
  };
  const redirectRes = await fetchArtificialAnalysisBenchmarks({ asOf: AS_OF, fetchFn: redirectFetch });
  assert.equal(redirectRes.mode, "static_fallback");
  assert.deepEqual(requestedUrls, [ARTIFICIAL_ANALYSIS_URLS.leaderboardModels]);
  assert.ok(redirectRes.benchmarkSource.warnings.some((w) => w.includes("SSRF_REDIRECT_FORBIDDEN")));

  // 3) Content-Length 상한 초과 + 스트림 바이트 상한 초과 차단 (cancel 호출 검증)
  let clCancelled = false;
  const clTooLarge = await fetchArtificialAnalysisBenchmarks({
    asOf: AS_OF,
    maxBytes: 1024,
    fetchFn: async () => ({
      status: 200,
      ok: true,
      url: ARTIFICIAL_ANALYSIS_URLS.leaderboardModels,
      headers: new Headers({ "content-length": "2048" }),
      body: {
        cancel: async () => {
          clCancelled = true;
        },
      },
    }),
  });
  assert.equal(clCancelled, true);
  assert.equal(clTooLarge.mode, "static_fallback");
  assert.ok(clTooLarge.benchmarkSource.warnings.some((w) => w.includes("RESPONSE_TOO_LARGE")));

  let streamCancelled = false;
  const streamTooLarge = await fetchArtificialAnalysisBenchmarks({
    asOf: AS_OF,
    maxBytes: 512,
    fetchFn: async () => ({
      status: 200,
      ok: true,
      url: ARTIFICIAL_ANALYSIS_URLS.leaderboardModels,
      headers: new Headers(),
      body: {
        getReader() {
          let readCount = 0;
          return {
            read: async () => {
              readCount += 1;
              if (readCount <= 3) return { done: false, value: new Uint8Array(300) };
              return { done: true, value: undefined };
            },
            cancel: async () => {
              streamCancelled = true;
            },
            releaseLock: () => {},
          };
        },
      },
    }),
  });
  assert.equal(streamCancelled, true);
  assert.equal(streamTooLarge.mode, "static_fallback");
  assert.ok(streamTooLarge.benchmarkSource.warnings.some((w) => w.includes("RESPONSE_TOO_LARGE")));
});

test("ma-15. [Minor-1] resetTime <= asOfMs 경과 시 Codex 및 Antigravity 과거 소진 스냅샷을 해제하고 경고를 병기한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t15-"));
  try {
    const home = setupMockHome(tmp);
    const { runner } = createMockRunner({
      agyUsageJson: {
        groups: [
          {
            id: "gemini",
            buckets: [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0, reset_time: "2026-12-12T10:00:00+09:00", disabled: false },
              { id: "gemini-5h", window: "5h", remaining_fraction: 0, reset_time: "2026-12-12T12:00:00+09:00", disabled: false },
            ],
          },
          {
            id: "claude-and-gpt",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 0.05, reset_time: "2026-12-12T11:00:00+09:00", disabled: false },
              { id: "3p-5h", window: "5h", remaining_fraction: 0, reset_time: "2026-12-12T14:00:00+09:00", disabled: false },
            ],
          },
        ],
      },
    });
    // Codex 세션 로그를 과거 resetTime으로 작성 (AS_OF = 2026-12-12T15:00:00+09:00)
    const pastEpochSec = Math.floor(Date.parse("2026-12-12T13:00:00+09:00") / 1000);
    const codexSessDir = path.join(home, ".codex/sessions/2026/12/12");
    mkdirSync(codexSessDir, { recursive: true });
    writeFileSync(
      path.join(codexSessDir, "rollout-expired.jsonl"),
      `${JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            plan_type: "plus",
            rate_limit_reached_type: "5h_limit",
            primary: { used_percent: 100, window_minutes: 300, resets_at: pastEpochSec },
            secondary: { used_percent: 100, window_minutes: 10080, resets_at: pastEpochSec },
          },
        },
      })}\n`,
      "utf8"
    );

    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner });
    updateProviderPolicy({ home, asOf: AS_OF, provider: "codex", mode: "enabled" });

    // 1R Major 5 Fail-Closed: resetTime이 경과했더라도 재수집 전(--offline)에는 새 잔여량 미확인이므로 자동 허용 금지 + 만료 경고 병기
    const recOffline = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "antigravity|gemini-4-carbon-high",
      offline: true,
    });
    assert.equal(recOffline.primary.provider, "codex");
    assert.equal(recOffline.primary.availableNow, false);
    assert.equal(recOffline.secondary.agent, "antigravity");
    assert.equal(recOffline.secondary.model, "claude-opus-5-5-high");
    assert.equal(recOffline.secondary.availableNow, false);
    assert.equal(recOffline.selected, null);
    assert.equal(recOffline.allReviewersUnavailable, true);
    assert.ok(recOffline.warnings.some((w) => w.includes("3p") && w.includes("경과")));
    assert.ok(recOffline.warnings.some((w) => w.includes("Codex") && w.includes("경과")));

    // 반대로 미래 resetTime이 남은 Codex는 계속 차단 유지 + 신선한 3P Opus 실측 시에만 2순위 무료 3P Opus로 자동 전환
    const futureEpochSec = Math.floor(Date.parse("2026-12-13T15:00:00+09:00") / 1000);
    writeFileSync(
      path.join(codexSessDir, "rollout-future.jsonl"),
      `${JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            plan_type: "plus",
            rate_limit_reached_type: "weekly_limit",
            primary: { used_percent: 100, window_minutes: 300, resets_at: pastEpochSec },
            secondary: { used_percent: 100, window_minutes: 10080, resets_at: futureEpochSec },
          },
        },
      })}\n`,
      "utf8"
    );
    const freshRunner = createMockRunner({
      agyUsageJson: {
        groups: [
          {
            id: "gemini",
            buckets: [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.7, reset_time: "2026-12-19T00:00:00Z", disabled: false },
              { id: "gemini-5h", window: "5h", remaining_fraction: 0.7, reset_time: "2026-12-12T20:00:00+09:00", disabled: false },
            ],
          },
          {
            id: "claude-and-gpt",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 0.6, reset_time: "2026-12-19T00:00:00Z", disabled: false },
              { id: "3p-5h", window: "5h", remaining_fraction: 0.6, reset_time: "2026-12-12T20:00:00+09:00", disabled: false },
            ],
          },
        ],
      },
    }).runner;
    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner: freshRunner });
    const recFutureCodex = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "antigravity|gemini-4-carbon-high",
      offline: true,
    });
    assert.equal(recFutureCodex.primary.provider, "codex");
    assert.equal(recFutureCodex.primary.availableNow, false);
    assert.equal(recFutureCodex.selected.agent, "antigravity");
    assert.equal(recFutureCodex.selected.model, "claude-opus-5-5-high");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-16. [Minor-2] opencode 집계형 공급자는 '/' 뒤 모델 슬러그로 가문을 최우선 판별해 동일 가문 누출을 차단한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t16-"));
  try {
    const home = setupMockHome(tmp);
    // Case A: github-copilot과 google-vertex에 Gemini 모델만 존재 -> Google 작성 PR에 절대 이종으로 누출 불가
    const mockOnlyGoogle = createMockRunner({
      opencodeAuth: [
        "┌  Credentials ~/.local/share/opencode/auth.json",
        "●  github-copilot \x1b[90moauth",
        "●  google-vertex \x1b[90moauth",
        "└  2 credentials",
      ].join("\n"),
      opencodeModels: [
        "github-copilot/gemini-4-neon-high",
        "google-vertex/gemini-4-carbon-high",
      ].join("\n"),
    });
    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner: mockOnlyGoogle.runner });
    updateProviderPolicy({ home, asOf: AS_OF, provider: "codex", mode: "disabled" });
    updateProviderPolicy({ home, asOf: AS_OF, provider: "opencode", mode: "enabled" });
    updateCooldown({
      home,
      asOf: AS_OF,
      provider: "claude",
      action: "set",
      reason: "billing_error",
      until: "2026-12-12T20:00:00+09:00",
    });

    const recBlockedLeak = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "antigravity|gemini-4-carbon-high",
      offline: true,
    });
    assert.equal(recBlockedLeak.selected.provider, "antigravity");
    assert.equal(recBlockedLeak.selected.sameFamilyFallback, true);
    assert.equal(recBlockedLeak.sameFamilyFallback, true);
    assert.equal(recBlockedLeak.requiresTrackAOnFallback, true);

    // Case B: github-copilot에 gemini + claude + o3-mini 혼재 -> Google 작성 PR엔 claude/o3-mini만 허용
    const mockMixed = createMockRunner({
      opencodeAuth: [
        "┌  Credentials ~/.local/share/opencode/auth.json",
        "●  github-copilot \x1b[90moauth",
        "└  1 credentials",
      ].join("\n"),
      opencodeModels: [
        "github-copilot/gemini-4-neon-high",
        "github-copilot/claude-sonnet-5-5",
        "github-copilot/o3-mini",
      ].join("\n"),
    });
    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner: mockMixed.runner });

    const recGooglePr = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "antigravity|gemini-4-carbon-high",
      offline: true,
    });
    assert.equal(recGooglePr.selected.provider, "opencode");
    assert.equal(recGooglePr.selected.model, "github-copilot/claude-sonnet-5-5");
    assert.equal(recGooglePr.selected.family, "anthropic");
    assert.equal(recGooglePr.sameFamilyFallback, false);

    // Anthropic 작성 PR에서는 github-copilot/claude-sonnet-5-5가 제외되고 google/openai 슬러그만 허용됨
    const recClaudePr = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "claude|claude-opus-5-5",
      offline: true,
    });
    assert.notEqual(recClaudePr.fallback?.model, "github-copilot/claude-sonnet-5-5");
    assert.ok(["google", "openai"].includes(recClaudePr.fallback.family));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-17. [Minor-3] pr_review·decision_panel 최상위 플래그 계약 통일 및 패널 비가용 경고를 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t17-"));
  try {
    const home = setupMockHome(tmp);
    const { runner } = createMockRunner();
    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner });

    // 1) pr_review 정상 이종 선택(Phase 1 SSOT 1순위 Codex gpt-6.3-astra) -> 최상위 false, fallback 슬롯 자체는 true 보존
    const prHealthy = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-carbon-high",
      offline: true,
    });
    assert.equal(prHealthy.selected.agent, "codex");
    assert.equal(prHealthy.selected.model, "gpt-6.3-astra");
    assert.equal(prHealthy.secondary.model, "claude-opus-5-5-high");
    assert.equal(prHealthy.sameFamilyFallback, false);
    assert.equal(prHealthy.requiresTrackAOnFallback, false);
    assert.equal(prHealthy.requiresOwnerConfirmationOnFallback, false);
    assert.equal(prHealthy.fallback.sameFamilyFallback, true);
    assert.equal(prHealthy.fallback.requiresTrackAOnFallback, true);
    assert.equal(prHealthy.fallback.requiresOwnerConfirmationOnFallback, true);

    // 2) decision_panel 정상 이종 패널 -> 최상위 false
    const panelHealthy = recommendModels({
      home,
      asOf: AS_OF,
      task: "decision_panel",
      risk: "high",
      offline: true,
    });
    assert.equal(panelHealthy.sameFamilyFallback, false);
    assert.equal(panelHealthy.requiresTrackAOnFallback, false);
    assert.equal(panelHealthy.requiresOwnerConfirmationOnFallback, false);
    assert.equal(panelHealthy.panelistA.availableNow, true);
    assert.equal(panelHealthy.panelistB.availableNow, true);

    // 3) decision_panel에서 Antigravity 쿨다운 -> panelistA 비가용 경고 추가
    updateCooldown({
      home,
      asOf: AS_OF,
      provider: "antigravity",
      action: "set",
      reason: "usage_limit",
      until: "2026-12-12T20:00:00+09:00",
    });
    const panelUnavailable = recommendModels({
      home,
      asOf: AS_OF,
      task: "decision_panel",
      risk: "high",
      offline: true,
    });
    assert.equal(panelUnavailable.panelistA.availableNow, false);
    assert.ok(panelUnavailable.warnings.some((w) => w.includes("비가용") && w.includes("에스컬레이션")));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-18. [Nit-1] redactText aa_ 키 레닥션과 collectOAuthProfile ARTIFICIAL_ANALYSIS_API_KEY 환경변수 폴백을 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t18-"));
  const prevEnvKey = process.env.ARTIFICIAL_ANALYSIS_API_KEY;
  try {
    const home = setupMockHome(tmp);
    const { runner } = createMockRunner();
    const envSecret = "aa_env_secret_token_20261212";

    // 1) cooldown --note에 aa_ 키가 들어가도 저장물 및 반환값에서 레닥션됨
    const cdRes = updateCooldown({
      home,
      asOf: AS_OF,
      provider: "claude",
      action: "set",
      reason: "manual",
      until: "2026-12-12T20:00:00+09:00",
      note: `debug key=${envSecret}`,
    });
    const cdFileRaw = readFileSync(path.join(resolveStateDir({ home }), "cooldowns.json"), "utf8");
    assert.equal(JSON.stringify(cdRes).includes(envSecret), false);
    assert.equal(cdFileRaw.includes(envSecret), false);
    assert.ok(cdFileRaw.includes("[REDACTED_API_KEY]"));

    // 2) collectOAuthProfile 환경변수 폴백 & --offline 시 미전달 검증
    process.env.ARTIFICIAL_ANALYSIS_API_KEY = envSecret;
    /** @type {Array<string | null>} */
    const receivedHeaders = [];
    const envFetch = async (url, init = {}) => {
      const headers = init.headers || {};
      receivedHeaders.push(headers["x-api-key"] || null);
      return new Response(
        JSON.stringify({
          pagination: { page: 1, page_size: 100, total_pages: 1, has_more: false },
          data: [
            {
              id: "api-gem-carbon-high",
              slug: "gemini-4-carbon-high",
              name: "Gemini 4 Carbon (High)",
              model_creator: { name: "Google" },
              context_window_tokens: 1000000,
              evaluations: { artificial_analysis_intelligence_index: 61.2 },
              pricing: { price_1m_input_tokens: 4, price_1m_output_tokens: 20 },
            },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    const collectedOnline = await collectOAuthProfile({
      home,
      asOf: AS_OF,
      writeSummary: true,
      runner,
      fetchFn: envFetch,
    });
    assert.equal(collectedOnline.profile.benchmarkSource.mode, "api_v2");
    assert.deepEqual(receivedHeaders, [envSecret]);
    const stateDir = resolveStateDir({ home });
    assert.equal(readFileSync(path.join(stateDir, "profile.json"), "utf8").includes(envSecret), false);
    assert.equal(readFileSync(path.join(stateDir, "profile-summary.md"), "utf8").includes(envSecret), false);
    assert.equal(JSON.stringify(collectedOnline).includes(envSecret), false);

    // --offline 모드에서는 환경변수 키를 읽거나 외부 fetch하지 않음
    let offlineSawKey = null;
    const collectedOffline = await collectOAuthProfile({
      home,
      asOf: AS_OF,
      offline: true,
      runner,
      benchmarkFetcher: async (opts) => {
        offlineSawKey = opts.apiKey;
        return { mode: "static_fallback", catalog: [], benchmarkSource: { mode: "static_fallback", warnings: [] } };
      },
    });
    assert.equal(offlineSawKey, null);
    assert.equal(collectedOffline.profile.benchmarkSource.mode, "static_fallback");
  } finally {
    if (prevEnvKey === undefined) {
      delete process.env.ARTIFICIAL_ANALYSIS_API_KEY;
    } else {
      process.env.ARTIFICIAL_ANALYSIS_API_KEY = prevEnvKey;
    }
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-19. [M-1] pr_review 고위험 로컬 Claude 풀은 AA 미매칭·점수 역전에도 claude-opus-5-5 하한을 최우선 유지한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t19-"));
  try {
    // ① Sonnet만 AA 매칭, Opus 미매칭
    {
      const home = setupMockHome(path.join(tmp, "unmatched"));
      const { runner } = createMockRunner();
      await collectOAuthProfile({
        home,
        asOf: AS_OF,
        apiKey: "aa_dummy_key_ma19_unmatched",
        runner,
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              pagination: { page: 1, page_size: 100, total_pages: 1, has_more: false },
              data: [
                {
                  id: "aa-sonnet",
                  slug: "claude-sonnet-5-5",
                  name: "Claude Sonnet 5.5",
                  model_creator: { name: "Anthropic" },
                  evaluations: { artificial_analysis_intelligence_index: 75 },
                  pricing: { price_1m_input_tokens: 3, price_1m_output_tokens: 15 },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          ),
      });
      updateProviderPolicy({ home, asOf: AS_OF, provider: "claude", mode: "enabled" });

      const recHigh = recommendModels({
        home,
        asOf: AS_OF,
        task: "pr_review",
        risk: "high",
        authorAgent: "antigravity|gemini-4-carbon-high",
        offline: true,
      });
      assert.equal(recHigh.selected.model, "claude-opus-5-5");
      assert.equal(recHigh.primary.model, "claude-opus-5-5");
      assert.equal(recHigh.opusFloorPreserved, true);
      assert.ok(recHigh.warnings.includes("high_risk_opus_floor_preserved"));

      // 표준 위험도에서는 기존대로 Sonnet 허용
      const recStd = recommendModels({
        home,
        asOf: AS_OF,
        task: "pr_review",
        risk: "standard",
        authorAgent: "antigravity|gemini-4-carbon-high",
        offline: true,
      });
      assert.equal(recStd.selected.model, "claude-sonnet-5-5");
    }

    // ② Sonnet AA 점수가 Opus보다 높은 역전 상황
    {
      const home = setupMockHome(path.join(tmp, "inverted"));
      const { runner } = createMockRunner();
      await collectOAuthProfile({
        home,
        asOf: AS_OF,
        apiKey: "aa_dummy_key_ma19_inverted",
        runner,
        fetchFn: async () =>
          new Response(
            JSON.stringify({
              pagination: { page: 1, page_size: 100, total_pages: 1, has_more: false },
              data: [
                {
                  id: "aa-sonnet",
                  slug: "claude-sonnet-5-5",
                  name: "Claude Sonnet 5.5",
                  model_creator: { name: "Anthropic" },
                  evaluations: { artificial_analysis_intelligence_index: 92 },
                  pricing: { price_1m_input_tokens: 3, price_1m_output_tokens: 15 },
                },
                {
                  id: "aa-opus",
                  slug: "claude-opus-5-5",
                  name: "Claude Opus 5.5",
                  model_creator: { name: "Anthropic" },
                  evaluations: { artificial_analysis_intelligence_index: 70 },
                  pricing: { price_1m_input_tokens: 15, price_1m_output_tokens: 75 },
                },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } }
          ),
      });
      updateProviderPolicy({ home, asOf: AS_OF, provider: "claude", mode: "enabled" });

      const recHigh = recommendModels({
        home,
        asOf: AS_OF,
        task: "pr_review",
        risk: "high",
        authorAgent: "antigravity|gemini-4-carbon-high",
        offline: true,
      });
      assert.equal(recHigh.selected.model, "claude-opus-5-5");
      assert.equal(recHigh.opusFloorPreserved, true);
      assert.ok(recHigh.warnings.includes("high_risk_opus_floor_preserved"));
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-20. [m-4] Codex rateLimitReachedType 창의 resetTime이 부분 누락·null이면 Fail-Closed로 차단을 유지한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t20-"));
  try {
    const pastEpochSec = Math.floor(Date.parse("2026-12-12T12:00:00+09:00") / 1000);

    // ① weekly_limit 도달 상태인데 primary만 경과하고 secondary.resets_at이 null 누락 -> Fail-Closed 차단 유지
    {
      const home = setupMockHome(path.join(tmp, "sec-null"));
      const { runner } = createMockRunner();
      const codexSessDir = path.join(home, ".codex/sessions/2026/12/12");
      mkdirSync(codexSessDir, { recursive: true });
      writeFileSync(
        path.join(codexSessDir, "rollout-partial-null.jsonl"),
        `${JSON.stringify({
          type: "event_msg",
          payload: {
            type: "token_count",
            rate_limits: {
              limit_id: "codex",
              plan_type: "plus",
              rate_limit_reached_type: "weekly_limit",
              primary: { used_percent: 50, window_minutes: 300, resets_at: pastEpochSec },
              secondary: { used_percent: 100, window_minutes: 10080, resets_at: null },
            },
          },
        })}\n`,
        "utf8"
      );
      await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner });
      updateProviderPolicy({ home, asOf: AS_OF, provider: "codex", mode: "enabled" });
      updateCooldown({
        home,
        asOf: AS_OF,
        provider: "claude",
        action: "set",
        reason: "billing_error",
        until: "2026-12-12T20:00:00+09:00",
      });

      const rec = recommendModels({
        home,
        asOf: AS_OF,
        task: "pr_review",
        risk: "standard",
        authorAgent: "antigravity|gemini-4-carbon-high",
        offline: true,
      });
      assert.notEqual(rec.fallback.provider, "codex");
    }

    // ② 5h_limit 도달 상태인데 primary 객체가 아예 누락되고 secondary만 경과 -> Fail-Closed 차단 유지
    {
      const home = setupMockHome(path.join(tmp, "pri-missing"));
      const { runner } = createMockRunner();
      const codexSessDir = path.join(home, ".codex/sessions/2026/12/12");
      mkdirSync(codexSessDir, { recursive: true });
      writeFileSync(
        path.join(codexSessDir, "rollout-pri-missing.jsonl"),
        `${JSON.stringify({
          type: "event_msg",
          payload: {
            type: "token_count",
            rate_limits: {
              limit_id: "codex",
              plan_type: "plus",
              rate_limit_reached_type: "5h_limit",
              secondary: { used_percent: 20, window_minutes: 10080, resets_at: pastEpochSec },
            },
          },
        })}\n`,
        "utf8"
      );
      await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner });
      updateProviderPolicy({ home, asOf: AS_OF, provider: "codex", mode: "enabled" });
      updateCooldown({
        home,
        asOf: AS_OF,
        provider: "claude",
        action: "set",
        reason: "billing_error",
        until: "2026-12-12T20:00:00+09:00",
      });

      const rec = recommendModels({
        home,
        asOf: AS_OF,
        task: "pr_review",
        risk: "standard",
        authorAgent: "antigravity|gemini-4-carbon-high",
        offline: true,
      });
      assert.notEqual(rec.fallback.provider, "codex");
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-21. [m-5] sanitizeIsoOrNull 및 resetTime 경과 판정은 비엄격 문자열('12', TZ 누락)을 거부해 Fail-Closed 동작한다", async () => {
  assert.equal(sanitizeIsoOrNull("12"), null);
  assert.equal(sanitizeIsoOrNull("2026-12-12"), null);
  assert.equal(sanitizeIsoOrNull("2026-12-12T10:00:00"), null);
  assert.equal(sanitizeIsoOrNull("not-a-date"), null);
  assert.equal(sanitizeIsoOrNull("2026-12-12T10:00:00Z"), "2026-12-12T10:00:00.000Z");
  assert.equal(sanitizeIsoOrNull("2026-12-12T19:00:00+09:00"), "2026-12-12T10:00:00.000Z");

  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t21-"));
  try {
    const home = setupMockHome(tmp);
    const { runner } = createMockRunner({
      agyUsageJson: {
        groups: [
          {
            id: "gemini",
            buckets: [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.9, reset_time: "2026-12-19T00:00:00Z", disabled: false },
              { id: "gemini-5h", window: "5h", remaining_fraction: 0.9, reset_time: "2026-12-12T20:00:00Z", disabled: false },
            ],
          },
          {
            id: "claude-and-gpt",
            buckets: [
              // 비엄격 "12" 및 타임존 누락 문자열은 경과 해제되지 않고 Fail-Closed 차단 유지
              { id: "3p-weekly", window: "weekly", remaining_fraction: 0.05, reset_time: "12", disabled: false },
              { id: "3p-5h", window: "5h", remaining_fraction: 0, reset_time: "2026-12-12T10:00:00", disabled: false },
            ],
          },
        ],
      },
    });
    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner });
    updateProviderPolicy({ home, asOf: AS_OF, provider: "codex", mode: "disabled" });

    // 수집 단계에서 이미 null 정규화됐는지 + profile.json에 비엄격 값이 직접 주입돼도 차단 유지되는지 이중 검증
    const profilePath = path.join(resolveStateDir({ home }), "profile.json");
    const rawProfile = JSON.parse(readFileSync(profilePath, "utf8"));
    assert.equal(rawProfile.providers.antigravity.quota["3p-weekly"].resetTime, null);
    assert.equal(rawProfile.providers.antigravity.quota["3p-5h"].resetTime, null);

    rawProfile.providers.antigravity.quota["3p-weekly"].resetTime = "12";
    rawProfile.providers.antigravity.quota["3p-5h"].resetTime = "2026-12-12T10:00:00";
    writeFileSync(profilePath, JSON.stringify(rawProfile, null, 2), "utf8");

    const rec = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "antigravity|gemini-4-carbon-high",
      offline: true,
    });
    // 3P(primary)는 여전히 비가용 -> codex disabled이므로 fallback(Gemini)으로 이동
    assert.equal(rec.primary.availableNow, false);
    assert.equal(rec.selected.model, rec.fallback.model);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-22. [m-6] redactDeep은 순환 참조 객체/배열에서 RangeError 대신 [REDACTED_CIRCULAR]를 반환하고 비순환 공유 참조는 보존한다", () => {
  const cyclicObj = { label: "token Bearer supersecrettoken1234", apiKey: "secret-dropped" };
  cyclicObj.self = cyclicObj;
  const cyclicArr = ["aa_secret_token_abcdefghij"];
  cyclicArr.push(cyclicArr);
  cyclicObj.arr = cyclicArr;

  const redacted = redactDeep(cyclicObj);
  assert.equal(redacted.label, "token Bearer [REDACTED]");
  assert.equal("apiKey" in redacted, false);
  assert.equal(redacted.self, "[REDACTED_CIRCULAR]");
  assert.equal(redacted.arr[0], "[REDACTED_API_KEY]");
  assert.equal(redacted.arr[1], "[REDACTED_CIRCULAR]");

  // 비순환 공유 객체(DAG)는 순환으로 오판하지 않고 정상 복제·레닥션
  const shared = { note: "user@example.com" };
  const dag = { first: shared, second: shared };
  const redactedDag = redactDeep(dag);
  assert.deepEqual(redactedDag, {
    first: { note: "[REDACTED_EMAIL]" },
    second: { note: "[REDACTED_EMAIL]" },
  });
  assert.equal(redactText("aa_abcdefghijkl"), "[REDACTED_API_KEY]");
});

test("ma-23. [신규 회귀] 기본 정책(claude: disabled, codex: emergency_only)에서 1순위 3P Sonnet → 2순위 Codex gpt-6.2-sol(Astra 차단) → 3순위 반전 Gemini 사다리를 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t23-"));
  try {
    const home = setupMockHome(tmp);
    const { runner } = createMockRunner();
    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner });
    // 레거시 하위 호환 프로파일(claude: disabled, codex: emergency_only, allowCodexAstra: false, allow3pSonnet: true) 검증
    updateProviderPolicy({
      home,
      asOf: AS_OF,
      provider: "codex",
      mode: "emergency_only",
      allowCodexAstra: false,
      allow3pSonnet: true,
      min3pWeekly: 0.05,
      minCodex5h: 0.3,
    });

    // 1) 정상 상태: allow3pSonnet: true 호환 호출을 넘겨도 SSOT 퇴출 가드에 따라 high·standard 모두 무료 3P Opus 선택 (Sonnet 절대 불가), 2순위 codex/gpt-6.2-sol
    for (const risk of ["high", "standard"]) {
      const rec = recommendModels({
        home,
        asOf: AS_OF,
        task: "pr_review",
        risk,
        authorAgent: "antigravity|gemini-4-carbon-high",
        runner,
      });
      assert.equal(rec.selected.agent, "antigravity");
      assert.equal(rec.selected.model, "claude-opus-5-5-high");
      assert.equal(rec.selected.allow3pSonnet, false);
      assert.equal(rec.selected.useG1Credits, false);
      assert.equal(rec.selected.quotaBucket, "3p-weekly");
      assert.equal(rec.selected.max3pModel, "claude-opus-5-5-high");
      assert.equal(rec.selected.sameFamilyFallback, false);
      assert.equal(rec.secondary.agent, "codex");
      assert.equal(rec.secondary.model, "gpt-6.2-sol");
      assert.equal(rec.secondary.effort, "medium");
      assert.equal(rec.secondary.sameFamilyFallback, false);
      assert.equal(rec.fallback.sameFamilyFallback, true);
      assert.equal(rec.fallback.requiresTrackAOnFallback, true);
      assert.equal(rec.fallback.requiresOwnerConfirmationOnFallback, true);
    }

    // 2) 3P 소진 시: 고위험에서도 $16 gpt-6.3-astra 대신 codex/gpt-6.2-sol (effort: medium) 승격
    const exhausted3pMock = createMockRunner({
      agyUsageJson: {
        command: {
          data: {
            groups: [
              {
                name: "Gemini",
                buckets: [
                  { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.7 },
                  { id: "gemini-5h", window: "5h", remaining_fraction: 0.7 },
                ],
              },
              {
                name: "3P",
                buckets: [
                  { id: "3p-weekly", window: "weekly", remaining_fraction: 0.05 },
                  { id: "3p-5h", window: "5h", remaining_fraction: 0, disabled: false },
                ],
              },
            ],
          },
        },
      },
    });
    const rec3pExhausted = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-carbon-high",
      runner: exhausted3pMock.runner,
    });
    assert.equal(rec3pExhausted.primary.availableNow, false);
    assert.equal(rec3pExhausted.selected.agent, "codex");
    assert.equal(rec3pExhausted.selected.model, "gpt-6.2-sol");
    assert.equal(rec3pExhausted.selected.effort, "medium");
    assert.equal(rec3pExhausted.sameFamilyFallback, false);

    // 3) 3P + Codex 모두 소진 시: 3순위 Gemini 4 서브모델 반전 (고위험 Carbon→Neon XHigh, 일반 Neon→Hydrogen High)
    updateCooldown({
      home,
      asOf: AS_OF,
      provider: "codex",
      action: "set",
      reason: "usage_limit",
      until: "2026-12-12T22:00:00+09:00",
    });
    const recBothExhaustedHigh = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-carbon-high",
      runner: exhausted3pMock.runner,
    });
    assert.equal(recBothExhaustedHigh.selected.agent, "antigravity");
    assert.equal(recBothExhaustedHigh.selected.model, "gemini-4-neon-xhigh");
    assert.equal(recBothExhaustedHigh.sameFamilyFallback, true);
    assert.equal(recBothExhaustedHigh.requiresTrackAOnFallback, true);
    assert.equal(recBothExhaustedHigh.requiresOwnerConfirmationOnFallback, true);

    const recBothExhaustedStd = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "antigravity|gemini-4-neon-high",
      runner: exhausted3pMock.runner,
    });
    assert.equal(recBothExhaustedStd.selected.agent, "antigravity");
    assert.equal(recBothExhaustedStd.selected.model, "gemini-4-carbon-high");
    assert.equal(recBothExhaustedStd.sameFamilyFallback, true);
    assert.equal(recBothExhaustedStd.requiresTrackAOnFallback, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-24. [신규 회귀] decision_panel 일반/비금융 안건은 panelistA에 Carbon 대신 Neon을, panelistB에 3P Sonnet → Codex gpt-6.2-sol을 선택한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t24-"));
  try {
    const home = setupMockHome(tmp);
    const { runner } = createMockRunner();
    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner });
    updateProviderPolicy({
      home,
      asOf: AS_OF,
      provider: "codex",
      mode: "emergency_only",
      allowCodexAstra: false,
      allow3pSonnet: true,
      min3pWeekly: 0.05,
      minCodex5h: 0.3,
    });

    // 1) 일반/비금융 decision_panel: panelistA는 Neon 계열 (Carbon 제외), panelistB는 퇴출 Sonnet 대신 무료 3P Opus
    const panelStd = recommendModels({
      home,
      asOf: AS_OF,
      task: "decision_panel",
      risk: "standard",
      runner,
    });
    assert.ok(panelStd.panelistA.model.includes("neon"), `일반 panelistA는 Neon 우선: ${panelStd.panelistA.model}`);
    assert.equal(panelStd.panelistA.model.includes("carbon"), false);
    assert.equal(panelStd.panelistB.agent, "antigravity");
    assert.equal(panelStd.panelistB.model, "claude-opus-5-5-high");
    assert.equal(panelStd.panelistB.allow3pSonnet, false);

    // 2) 3P 소진 시 decision_panel panelistB는 비상 Codex gpt-6.2-sol (effort: medium, Astra 차단)
    const exhausted3pMock = createMockRunner({
      agyUsageJson: {
        command: {
          data: {
            groups: [
              {
                name: "Gemini",
                buckets: [
                  { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.7 },
                  { id: "gemini-5h", window: "5h", remaining_fraction: 0.7 },
                ],
              },
              {
                name: "3P",
                buckets: [
                  { id: "3p-weekly", window: "weekly", remaining_fraction: 0.05 },
                  { id: "3p-5h", window: "5h", remaining_fraction: 0, disabled: false },
                ],
              },
            ],
          },
        },
      },
    });
    const panelStdCodexFallback = recommendModels({
      home,
      asOf: AS_OF,
      task: "decision_panel",
      risk: "standard",
      runner: exhausted3pMock.runner,
    });
    assert.ok(panelStdCodexFallback.panelistA.model.includes("neon"));
    // 3p-weekly <= 5% 긴급 구간에서 standard 패널은 codex 비상 슬롯을 소비하지 않고 반전 Gemini로 폴백한다.
    assert.equal(panelStdCodexFallback.panelistB.agent, "antigravity");
    assert.equal(panelStdCodexFallback.crossFamilyDegraded, true);
    assert.equal(panelStdCodexFallback.sameFamilyFallback, true);
    assert.equal(
      panelStdCodexFallback.codexEmergencyBoundary.blockedReason,
      "codex_emergency_reserved_for_high_risk_on_3p_depletion"
    );

    const panelHighCodexFallback = recommendModels({
      home,
      asOf: AS_OF,
      task: "decision_panel",
      risk: "high",
      runner: exhausted3pMock.runner,
    });
    assert.equal(panelHighCodexFallback.panelistA.model, "gemini-4-carbon-high");
    assert.equal(panelHighCodexFallback.panelistB.agent, "codex");
    assert.equal(panelHighCodexFallback.panelistB.model, "gpt-6.2-sol");
    assert.equal(panelHighCodexFallback.panelistB.effort, "medium");
    assert.equal(panelHighCodexFallback.panelistB.requiresEvidenceCitation, true);
    assert.equal(panelHighCodexFallback.evidenceCitationGuard?.nonHallucinationBaselinePct, 38.9);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-25. [PR #30 R1 m1 & N2 회귀] allowCodexAstra: false는 비-Astra 미승인 상위 모델(gpt-7.0-terra)을 화이트리스트로 차단하고 표준 위험 Claude/Codex 반전 폴백에서 neon-xhigh 과소비를 제거한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t25-"));
  try {
    const home = setupMockHome(tmp, {
      codexConfigToml: 'model = "gpt-7.0-terra"\nmodel_reasoning_effort = "high"\n',
    });
    const { runner } = createMockRunner();
    const rawModels = [
      ...buildMockAaRawModels(),
      {
        id: "aa-gpt-7-0-terra",
        name: "GPT-7.0 Terra",
        slug: "gpt-7-0-terra",
        model_creator: { name: "OpenAI", slug: "openai" },
        evaluations: {
          artificial_analysis_intelligence_index: 95,
          frontier_code_2: 96,
          terminal_bench_4_1: 95,
          non_hallucination: 98,
        },
        pricing: {
          price_1m_blended_3_to_1: 1.5,
          price_1m_input_tokens: 1.0,
          price_1m_output_tokens: 3.0,
        },
      },
    ];
    const html = buildMockLeaderboardHtml(rawModels);
    await collectOAuthProfile({
      home,
      asOf: AS_OF,
      runner,
      fetchFn: async () => new Response(html, { status: 200 }),
    });
    updateProviderPolicy({
      home,
      asOf: AS_OF,
      provider: "codex",
      mode: "emergency_only",
      allowCodexAstra: false,
      allow3pSonnet: true,
      min3pWeekly: 0.05,
    });

    // 1) m1: ~/.codex/config.toml에 고득점 비-Astra 상위 모델 gpt-7.0-terra가 존재해도 allowCodexAstra: false에서 gpt-6.2-sol 상한을 초과하지 않는다.
    const recHigh = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-carbon-high",
      offline: true,
      runner,
    });
    assert.equal(recHigh.secondary.provider, "codex");
    assert.equal(recHigh.secondary.model, "gpt-6.2-sol");
    assert.notEqual(recHigh.secondary.model, "gpt-7.0-terra");
    assert.equal(recHigh.secondary.effort, "medium");

    // 3P 소진 + codex enabled 상태에서도 gpt-7.0-terra 선택 금지
    updateProviderPolicy({ home, asOf: AS_OF, provider: "codex", mode: "enabled" });
    updateCooldown({
      home,
      asOf: AS_OF,
      provider: "antigravity",
      bucket: "3p",
      action: "set",
      reason: "usage_limit",
      until: "2026-12-12T22:00:00+09:00",
    });
    const recCodexPromoted = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-carbon-high",
      offline: true,
      runner,
    });
    assert.equal(recCodexPromoted.selected.provider, "codex");
    assert.equal(recCodexPromoted.selected.model, "gpt-6.2-sol");
    assert.notEqual(recCodexPromoted.selected.model, "gpt-7.0-terra");

    // 2) N2: Yellow 티어(gemini-weekly=0.40) 표준 위험 Claude/Codex 작성 PR Google 반전 폴백에서 neon-xhigh 과소비 제거(정적/어드바이저 일관 정렬)
    const homeStd = setupMockHome(tmp + "-std");
    const yellowRunner = createMockRunner({
      agyUsageJson: {
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.4, reset_time: "2026-12-19T03:00:00Z" },
                  { id: "gemini-5h", window: "5h", remaining_fraction: 0.4, reset_time: "2026-12-12T19:00:00Z" },
                ],
              },
              {
                name: "Claude and GPT models",
                buckets: [
                  { id: "3p-weekly", window: "weekly", remaining_fraction: 0.5, reset_time: "2026-12-19T04:00:00Z" },
                  { id: "3p-5h", window: "5h", remaining_fraction: 0.9, reset_time: "2026-12-12T19:00:00Z" },
                ],
              },
            ],
          },
        },
      },
    }).runner;
    await collectOAuthProfile({ home: homeStd, asOf: AS_OF, skipBenchmarks: true, runner: yellowRunner });
    const stdCodexAuthor = recommendModels({
      home: homeStd,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "codex|gpt-6.2-sol",
      offline: true,
      runner: yellowRunner,
    });
    assert.equal(stdCodexAuthor.selected.model, "gemini-4-neon-high");
    assert.equal(stdCodexAuthor.fallback.model, "gemini-4-hydrogen-high");
    assert.notEqual(stdCodexAuthor.selected.model, "gemini-4-neon-xhigh");
    assert.notEqual(stdCodexAuthor.fallback.model, "gemini-4-neon-xhigh");

    // Codex 비가용(disabled) 상태에서 Claude 작성 표준 위험 PR도 Yellow 티어에서 neon-xhigh를 폴백으로 과소비하지 않음
    updateProviderPolicy({ home: homeStd, asOf: AS_OF, provider: "codex", mode: "disabled" });
    const stdClaudeAuthor = recommendModels({
      home: homeStd,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "claude|claude-sonnet-5-5",
      offline: true,
      runner: yellowRunner,
    });
    assert.equal(stdClaudeAuthor.selected.model, "gemini-4-neon-high");
    assert.equal(stdClaudeAuthor.fallback.model, "gemini-4-hydrogen-high");
    assert.notEqual(stdClaudeAuthor.fallback.model, "gemini-4-neon-xhigh");
  } finally {
    await rm(tmp, { recursive: true, force: true });
    await rm(tmp + "-std", { recursive: true, force: true });
  }
});

test("ma-26. [Ultra 3P 차등 + 25% 자동 강등 + 5% 전환선] 3P 경계값을 정밀 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t26-"));
  try {
    const home = setupMockHome(tmp);
    const makeRunner = (w3p, h3p = 1) =>
      createMockRunner({
        agyUsageJson: {
          command: {
            data: {
              groups: [
                {
                  name: "Gemini",
                  buckets: [
                    { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.8 },
                    { id: "gemini-5h", window: "5h", remaining_fraction: 0.8 },
                  ],
                },
                {
                  name: "3P",
                  buckets: [
                    { id: "3p-weekly", window: "weekly", remaining_fraction: w3p },
                    { id: "3p-5h", window: "5h", remaining_fraction: h3p, disabled: false },
                  ],
                },
              ],
            },
          },
        },
      }).runner;

    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner: makeRunner(0.5) });
    const compatUpdate = updateProviderPolicy({
      home,
      asOf: AS_OF,
      provider: "codex",
      mode: "emergency_only",
      allowCodexAstra: false,
      allow3pSonnet: true,
      min3pWeekly: 0.05,
      minCodex5h: 0.3,
    });
    // 1R Major 7 회귀: allow3pSonnet: true 호환 옵션을 전달해도 SSOT 퇴출 가드가 allow3pSonnet: false를 강제 고정한다
    assert.equal(compatUpdate.guardrails.allow3pSonnet, false);
    assert.ok(compatUpdate.retiredOptionsIgnored?.includes("allow3pSonnet"));

    // 1) standard + 3p-weekly >= 0.25 -> 퇴출된 claude-sonnet-5-5* 절대 미반환, 무료 3P claude-opus-5-5-high 반환
    const std = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "antigravity|gemini-4-neon-high",
      runner: makeRunner(0.5),
    });
    assert.notEqual(std.selected.model, "claude-sonnet-5-5-high");
    assert.equal(std.selected.model, "claude-opus-5-5-high");
    assert.equal(std.selected.allow3pSonnet, false);
    assert.equal(std.selected.useG1Credits, false);

    // 2) high + 3p-weekly === 0.25 -> Opus 허용
    const highAt25 = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-neon-high",
      runner: makeRunner(0.25),
    });
    assert.equal(highAt25.selected.model, "claude-opus-5-5-high");

    // 3) high + 3p-weekly === 0.249 -> Sonnet 강등 금지(퇴출 가드 작동), 3P 동결 후 2순위 Codex(gpt-6.2-sol) 전환
    const highBelow25 = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-neon-high",
      runner: makeRunner(0.249),
    });
    assert.notEqual(highBelow25.selected.model, "claude-sonnet-5-5-high");
    assert.equal(highBelow25.primary.availableNow, false);
    assert.equal(highBelow25.selected.agent, "codex");
    assert.equal(highBelow25.selected.model, "gpt-6.2-sol");

    // decision_panel도 0.249에서 Sonnet 강등 금지 -> panelistB Codex 전환
    const panelBelow25 = recommendModels({
      home,
      asOf: AS_OF,
      task: "decision_panel",
      risk: "high",
      runner: makeRunner(0.249),
    });
    assert.notEqual(panelBelow25.panelistB.model, "claude-sonnet-5-5-high");
    assert.equal(panelBelow25.panelistB.agent, "codex");

    // 4) 3p-weekly === 0.06 (< 0.25 동결) -> Sonnet 불가, 2순위 Codex 전환
    const at06 = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-neon-high",
      runner: makeRunner(0.06, 0.2),
    });
    assert.notEqual(at06.selected.model, "claude-sonnet-5-5-high");
    assert.equal(at06.selected.agent, "codex");
    assert.equal(at06.selected.model, "gpt-6.2-sol");

    // 5) 3p-weekly === 0.05 -> 2순위 Codex 전환
    const at05 = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-neon-high",
      runner: makeRunner(0.05, 0.5),
    });
    assert.equal(at05.selected.agent, "codex");
    assert.equal(at05.selected.model, "gpt-6.2-sol");
    assert.equal(at05.selected.effort, "medium");

    // 6) 3p-5h === 0 -> 2순위 Codex 전환
    const at5h0 = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-neon-high",
      runner: makeRunner(0.5, 0),
    });
    assert.equal(at5h0.selected.agent, "codex");
    assert.equal(at5h0.selected.model, "gpt-6.2-sol");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-27. [Codex 5h 30% 하드 가드 + 3순위 Carbon/Neon XHigh 반전] 경계값을 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t27-"));
  try {
    const home = setupMockHome(tmp);
    const exhausted3pRunner = createMockRunner({
      agyUsageJson: {
        command: {
          data: {
            groups: [
              {
                name: "Gemini",
                buckets: [
                  { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.9 },
                  { id: "gemini-5h", window: "5h", remaining_fraction: 0.9 },
                ],
              },
              {
                name: "3P",
                buckets: [
                  { id: "3p-weekly", window: "weekly", remaining_fraction: 0.05 },
                  { id: "3p-5h", window: "5h", remaining_fraction: 0, disabled: false },
                ],
              },
            ],
          },
        },
      },
    }).runner;

    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner: exhausted3pRunner });
    updateProviderPolicy({
      home,
      asOf: AS_OF,
      provider: "codex",
      mode: "emergency_only",
      allowCodexAstra: false,
      allow3pSonnet: true,
      min3pWeekly: 0.05,
      minCodex5h: 0.3,
    });

    const writeOrcaReadings = (usedPct5h, usedPctWeekly = 10, obsSec = 1797055200, resetSec = 1797073200) => {
      const orcaDir = path.join(home, ".config", "orca");
      mkdirSync(orcaDir, { recursive: true });
      writeFileSync(
        path.join(orcaDir, "orca-usage-readings.json"),
        JSON.stringify({
          version: 1,
          series: {
            "local|codex|default|session": { windowMinutes: 300, points: [[obsSec, usedPct5h, resetSec]] },
            "local|codex|default|weekly": { windowMinutes: 10080, points: [[obsSec, usedPctWeekly, resetSec + 600000]] },
          },
        }),
        "utf8"
      );
    };

    // 1) 5h 잔여 0.31 (사용률 69%) -> Codex 허용 (gpt-6.2-sol medium, gpt-6.3-astra 금지)
    writeOrcaReadings(69);
    const allow31 = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-neon-high",
      runner: exhausted3pRunner,
    });
    assert.equal(allow31.selected.agent, "codex");
    assert.equal(allow31.selected.model, "gpt-6.2-sol");
    assert.equal(allow31.selected.effort, "medium");

    // 2) 5h 잔여 0.30 (사용률 70%) -> Codex 즉시 차단 -> 3순위 Carbon High
    writeOrcaReadings(70);
    const block30Neon = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "antigravity|gemini-4-neon-high",
      runner: exhausted3pRunner,
    });
    assert.equal(block30Neon.selected.agent, "antigravity");
    assert.equal(block30Neon.selected.model, "gemini-4-carbon-high");
    assert.equal(block30Neon.selected.effort, "high");
    assert.equal(block30Neon.sameFamilyFallback, true);
    assert.equal(block30Neon.requiresTrackAOnFallback, true);
    assert.equal(block30Neon.requiresOwnerConfirmationOnFallback, true);

    // 3) authorAgent가 gemini-4-carbon*이면 3순위에서 gemini-4-neon-xhigh로 반전 (--effort 생략)
    const block30Carbon = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "antigravity|gemini-4-carbon-high",
      runner: exhausted3pRunner,
    });
    assert.equal(block30Carbon.selected.model, "gemini-4-neon-xhigh");
    assert.equal(block30Carbon.selected.cliArgs.includes("--effort"), false);
    assert.equal(block30Carbon.sameFamilyFallback, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-28. [orca-usage-readings.json 병합 및 보안] 최신 우선·resetTime 만료·심볼릭링크·깨진 JSON을 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t28-"));
  try {
    const home = setupMockHome(tmp);
    const asOfMs = Date.parse(AS_OF);
    const { runner } = createMockRunner();
    const collected = await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner });
    const baseProfile = collected.profile;

    // 1) 세션(T-10m, 10%) vs Orca(T-2m, 85%) -> 더 최신인 Orca(85%) 우선
    const sessDir = path.join(home, ".codex", "sessions", "2026", "12", "12");
    mkdirSync(sessDir, { recursive: true });
    const futureResetSec = Math.floor((asOfMs + 3600_000) / 1000);
    const sessTsIso = new Date(asOfMs - 600_000).toISOString();
    writeFileSync(
      path.join(sessDir, "rollout-latest.jsonl"),
      `${JSON.stringify({
        timestamp: sessTsIso,
        payload: {
          rate_limits: {
            plan_type: "plus",
            primary: { used_percent: 10, window_minutes: 300, resets_at: futureResetSec },
            secondary: { used_percent: 20, window_minutes: 10080, resets_at: futureResetSec + 500000 },
          },
        },
      })}\n`,
      "utf8"
    );
    const orcaDir = path.join(home, ".config", "orca");
    mkdirSync(orcaDir, { recursive: true });
    const orcaPath = path.join(orcaDir, "orca-usage-readings.json");
    const orcaNewerSec = Math.floor((asOfMs - 120_000) / 1000);
    writeFileSync(
      orcaPath,
      JSON.stringify({
        version: 1,
        series: {
          "local|codex|default|session": { windowMinutes: 300, points: [[orcaNewerSec, 85, futureResetSec]] },
          "local|codex|default|weekly": { windowMinutes: 10080, points: [[orcaNewerSec, 25, futureResetSec + 500000]] },
        },
      }),
      "utf8"
    );

    const overlayNewer = applyLiveOverlay(baseProfile, { home, asOf: AS_OF, runner });
    assert.equal(overlayNewer.profile.providers.codex.quota.primary.usedPercent, 85);
    assert.equal(overlayNewer.profile.providers.codex.quota.primary.remainingFraction, 0.15);
    assert.equal(overlayNewer.profile.providers.codex.quota.sources.primary, "orca_usage_readings");
    assert.equal(overlayNewer.profile.providers.codex.quota.planType, "plus");

    // 2) Orca(100%)의 resetTime이 이미 만료, 세션(15%)은 활성 -> 활성 세션 우선
    const pastResetSec = Math.floor((asOfMs - 60_000) / 1000);
    writeFileSync(
      orcaPath,
      JSON.stringify({
        version: 1,
        series: {
          "local|codex|default|session": { windowMinutes: 300, points: [[orcaNewerSec, 100, pastResetSec]] },
        },
      }),
      "utf8"
    );
    const overlayExpired = applyLiveOverlay(baseProfile, { home, asOf: AS_OF, runner });
    assert.equal(overlayExpired.profile.providers.codex.quota.primary.usedPercent, 10);
    assert.equal(overlayExpired.profile.providers.codex.quota.sources.primary, "codex_session");

    // 3) 깨진 JSON -> 크래시 없이 경고 기록 + 기존 세션 유지
    writeFileSync(orcaPath, "{broken-json", "utf8");
    const overlayBroken = applyLiveOverlay(baseProfile, { home, asOf: AS_OF, runner });
    assert.ok(overlayBroken.liveOverlayWarnings.some((w) => w.includes("orca_usage_readings_invalid_json")));
    assert.equal(overlayBroken.profile.providers.codex.quota.primary.usedPercent, 10);

    // 4) 심볼릭 링크 -> 차단 + 경고 기록 (크래시 없음)
    const outsideFile = path.join(tmp, "outside.json");
    writeFileSync(outsideFile, JSON.stringify({ version: 1, series: {} }), "utf8");
    await rm(orcaPath, { force: true });
    symlinkSync(outsideFile, orcaPath);
    const overlaySymlink = applyLiveOverlay(baseProfile, { home, asOf: AS_OF, runner });
    assert.ok(overlaySymlink.liveOverlayWarnings.some((w) => w.includes("orca_usage_readings_symlink_forbidden")));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-29. [policy CLI & 하위 호환성] --min-codex-5h·--min-3p-weekly-opus·--allow-3p-opus 검증 및 구 profile.json 보존", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t29-"));
  try {
    const home = setupMockHome(tmp);
    const { runner } = createMockRunner();
    const invoke = async (argv) => {
      let stdout = "";
      let stderr = "";
      const exitCode = await main(argv, {
        runner,
        stdout: (s) => { stdout += s; },
        stderr: (s) => { stderr += s; },
      });
      return { exitCode, stdout, stderr };
    };

    // 1) 구 profile.json (새 필드 누락, allow3pOpus: false, min3pWeeklyFraction: 0.1 명시)
    const stateDir = resolveStateDir({ home });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      path.join(stateDir, "profile.json"),
      JSON.stringify({
        schema: PROFILE_SCHEMA,
        collectedAt: AS_OF,
        policies: { antigravity: "enabled", claude: "disabled", codex: "emergency_only", opencode: "disabled" },
        guardrails: {
          allow3pOpus: false,
          max3pModel: "claude-sonnet-5-5-high",
          min3pWeeklyFraction: 0.1,
          blockOnSubscriptionError: true,
          allowCodexAstra: false,
          maxCodexModel: "gpt-6.2-sol",
        },
        providers: {},
      }),
      "utf8"
    );
    const statusRes = await invoke(["status", "--home", home, "--as-of", AS_OF, "--compact"]);
    assert.equal(statusRes.exitCode, 0);
    const st = JSON.parse(statusRes.stdout);
    // 명시 구 값은 덮어쓰지 않고, 새 필드만 Phase 1 SSOT 기본값으로 채운다
    assert.equal(st.guardrails.allow3pOpus, false);
    assert.equal(st.guardrails.allow3pSonnet, false);
    assert.equal(st.guardrails.min3pWeeklyFraction, 0.1);
    assert.equal(st.guardrails.min3pWeeklyOpusFraction, 0.25);
    assert.equal(st.guardrails.min3p5hFraction, 0.2);
    assert.equal(st.guardrails.minCodexWeeklyFraction, 0.2);
    assert.equal(st.guardrails.minCodex5hFraction, 0.2);

    // 2) policy CLI 정상 갱신
    const okPol = await invoke([
      "policy",
      "--home",
      home,
      "--as-of",
      AS_OF,
      "--provider",
      "antigravity",
      "--allow-3p-opus",
      "true",
      "--min-3p-weekly",
      "0.05",
      "--min-3p-weekly-opus",
      "0.25",
      "--min-codex-5h",
      "0.35",
      "--compact",
    ]);
    assert.equal(okPol.exitCode, 0);
    const pol = JSON.parse(okPol.stdout);
    assert.equal(pol.guardrails.allow3pOpus, true);
    assert.equal(pol.guardrails.max3pModel, "claude-opus-5-5-high");
    assert.equal(pol.guardrails.min3pWeeklyFraction, 0.05);
    assert.equal(pol.guardrails.min3pWeeklyOpusFraction, 0.25);
    assert.equal(pol.guardrails.minCodex5hFraction, 0.35);

    // 3) allow-3p-opus=false 설정 시에도 퇴출 Sonnet으로 되돌리지 않고 max3pModel=null 및 allow3pSonnet=false 유지
    const offOpus = await invoke([
      "policy",
      "--home",
      home,
      "--as-of",
      AS_OF,
      "--provider",
      "antigravity",
      "--allow-3p-opus",
      "false",
      "--allow-3p-sonnet",
      "true",
      "--compact",
    ]);
    assert.equal(offOpus.exitCode, 0);
    const offOpusJson = JSON.parse(offOpus.stdout);
    assert.equal(offOpusJson.guardrails.allow3pSonnet, false);
    assert.equal(offOpusJson.guardrails.max3pModel, null);

    // 4) 범위 밖/비정상 값 거부 (exitCode 2)
    for (const bad of [
      ["--min-codex-5h", "1.5"],
      ["--min-codex-5h", "-0.1"],
      ["--min-codex-5h", "abc"],
      ["--min-codex-5h", ""],
      ["--min-3p-weekly-opus", "2"],
      ["--min-3p-weekly-opus", "NaN"],
      ["--allow-3p-opus", "maybe"],
    ]) {
      const res = await invoke(["policy", "--home", home, "--provider", "codex", ...bad]);
      assert.equal(res.exitCode, 2, `잘못된 인자 거부 필요: ${bad.join(" ")}`);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-30. [Gemini Helium 1-A 회귀] 정규 3축(Carbon·Neon·Helium) 우선 순위, Hydrogen 한시적 호환 유지 및 helium -xhigh --effort 생략을 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t30-helium-"));
  try {
    const home = setupMockHome(tmp);
    const { runner } = createMockRunner({
      agyModels: [
        "gemini-4-carbon-high\tGemini 4 Carbon (High)",
        "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
        "gemini-4-neon-high\tGemini 4 Neon (High)",
        "gemini-helium-xhigh\tGemini Helium (XHigh)",
        "gemini-helium-high\tGemini Helium (High)",
        "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
        "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
        "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
      ].join("\n"),
    });
    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner });

    // 1) helium authorAgent -> google 가문 인식 + 3순위 반전 (high: Carbon, standard: Neon) + 동일 가문 가드 유지
    for (const heliumAuthor of [
      "antigravity|gemini-helium-high",
      "antigravity|gemini-helium-xhigh",
      "Helium High",
    ]) {
      const recHigh = recommendModels({
        home,
        asOf: AS_OF,
        task: "pr_review",
        risk: "high",
        authorAgent: heliumAuthor,
        offline: true,
        runner,
      });
      assert.equal(recHigh.authorFamily, "google");
      assert.equal(recHigh.fallback.model, "gemini-4-carbon-high");
      assert.equal(recHigh.fallback.sameFamilyFallback, true);
      assert.equal(recHigh.fallback.requiresTrackAOnFallback, true);
      assert.equal(recHigh.fallback.requiresOwnerConfirmationOnFallback, true);

      const recStd = recommendModels({
        home,
        asOf: AS_OF,
        task: "pr_review",
        risk: "standard",
        authorAgent: heliumAuthor,
        offline: true,
        runner,
      });
      assert.equal(recStd.authorFamily, "google");
      // Phase 1 SSOT: Carbon 작성자 외 모든 3순위 교체는 gemini-4-carbon-high
      assert.equal(recStd.fallback.model, "gemini-4-carbon-high");
      assert.equal(recStd.fallback.sameFamilyFallback, true);
      assert.equal(recStd.fallback.requiresTrackAOnFallback, true);
      assert.equal(recStd.fallback.requiresOwnerConfirmationOnFallback, true);
    }

    // 2) 정규 3축(Carbon·Neon·Helium) 우선 > Hydrogen 하위 호환:
    //    Yellow 티어 standard Claude 작성 PR에서 codex 비활성화 시 primary=neon-high, fallback=helium-high (hydrogen보다 우선)
    const yellowHeliumRunner = createMockRunner({
      agyModels: [
        "gemini-4-carbon-high\tGemini 4 Carbon (High)",
        "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
        "gemini-4-neon-high\tGemini 4 Neon (High)",
        "gemini-helium-xhigh\tGemini Helium (XHigh)",
        "gemini-helium-high\tGemini Helium (High)",
        "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
        "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
        "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
      ].join("\n"),
      agyUsageJson: {
        status: "SUCCESS",
        command: {
          name: "usage",
          data: {
            groups: [
              {
                name: "Gemini Models",
                buckets: [
                  { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.4, reset_time: "2026-12-19T03:00:00Z" },
                  { id: "gemini-5h", window: "5h", remaining_fraction: 0.4, reset_time: "2026-12-12T19:00:00Z" },
                ],
              },
              {
                name: "Claude and GPT models",
                buckets: [
                  { id: "3p-weekly", window: "weekly", remaining_fraction: 0.5, reset_time: "2026-12-19T04:00:00Z" },
                  { id: "3p-5h", window: "5h", remaining_fraction: 0.9, reset_time: "2026-12-12T19:00:00Z" },
                ],
              },
            ],
          },
        },
      },
    }).runner;
    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner: yellowHeliumRunner });
    updateProviderPolicy({ home, asOf: AS_OF, provider: "codex", mode: "disabled" });
    const stdClaude = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "claude|claude-sonnet-5-5",
      offline: true,
      runner: yellowHeliumRunner,
    });
    assert.equal(stdClaude.selected.model, "gemini-4-neon-high");
    assert.equal(stdClaude.fallback.model, "gemini-helium-high");
    assert.notEqual(stdClaude.fallback.model, "gemini-4-hydrogen-high");

    // 3) gemini-helium-xhigh 단독 풀일 때 --effort 중복 전달 생략
    const homeHeliumOnly = setupMockHome(path.join(tmp, "helium-only"));
    const heliumOnlyRunner = createMockRunner({
      agyModels: "gemini-helium-xhigh\tGemini Helium (XHigh)\n",
    }).runner;
    await collectOAuthProfile({ home: homeHeliumOnly, asOf: AS_OF, skipBenchmarks: true, runner: heliumOnlyRunner });
    updateProviderPolicy({ home: homeHeliumOnly, asOf: AS_OF, provider: "codex", mode: "disabled" });
    const recXHigh = recommendModels({
      home: homeHeliumOnly,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "claude|claude-opus-5-5",
      offline: true,
      runner: heliumOnlyRunner,
    });
    assert.equal(recXHigh.selected.model, "gemini-helium-xhigh");
    assert.equal(recXHigh.selected.cliArgs.includes("--effort"), false);

    // 4) 프로파일 미존재 + offline(할당량 미확인) -> 1R Major 6 Fail-Closed 자동 배정 차단 + 라이브 Yellow 할당량 시 Neon High → Helium High
    const emptyHome = path.join(tmp, "empty-static-home");
    mkdirSync(emptyHome, { recursive: true });
    const staticOffline = recommendModels({
      home: emptyHome,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "claude|claude-sonnet-5-5",
      offline: true,
      runner,
    });
    assert.equal(staticOffline.fallbackToStaticDefaults, true);
    assert.equal(staticOffline.antigravityTier.autoInvokeBlocked, true);
    assert.equal(staticOffline.allReviewersUnavailable, true);
    assert.equal(staticOffline.selected, null);

    const yellowRunner = createMockRunner({
      agyModels: [
        "gemini-4-carbon-high\tGemini 4 Carbon (High)",
        "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
        "gemini-4-neon-high\tGemini 4 Neon (High)",
        "gemini-helium-high\tGemini Helium (High)",
      ].join("\n"),
      agyUsageJson: {
        groups: [
          {
            id: "gemini",
            buckets: [
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.35, reset_time: "2026-12-19T00:00:00Z", disabled: false },
              { id: "gemini-5h", window: "5h", remaining_fraction: 0.3, reset_time: "2026-12-12T20:00:00Z", disabled: false },
            ],
          },
        ],
      },
    }).runner;
    const liveYellowStd = recommendModels({
      home: emptyHome,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "claude|claude-sonnet-5-5",
      offline: false,
      runner: yellowRunner,
    });
    assert.equal(liveYellowStd.selected.model, "gemini-4-neon-high");
    assert.equal(liveYellowStd.fallback.model, "gemini-helium-high");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-31. [3p-weekly <= 5% 긴급 경계·Sol 38.9% 근거 인용·Fail-Closed 보류·전역 정책 불변]을 정밀 검증한다", async () => {
  // 1) Phase 1 SSOT 전역 정책 불변 확인
  assert.equal(DEFAULT_ADVISOR_POLICY.providers.codex, "enabled");
  assert.equal(DEFAULT_ADVISOR_POLICY.providers.claude, "disabled");
  assert.equal(DEFAULT_ADVISOR_POLICY.providers.opencode, "disabled");
  assert.equal(DEFAULT_ADVISOR_POLICY.guardrails.allowCodexAstra, true);
  assert.equal(DEFAULT_ADVISOR_POLICY.guardrails.maxCodexModel, "gpt-6.3-astra");
  assert.equal(DEFAULT_ADVISOR_POLICY.guardrails.minCodexWeeklyFraction, 0.2);
  assert.equal(DEFAULT_ADVISOR_POLICY.guardrails.minCodex5hFraction, 0.2);
  assert.equal(DEFAULT_ADVISOR_POLICY.guardrails.min3pWeeklyFraction, 0.05);
  assert.equal(DEFAULT_ADVISOR_POLICY.guardrails.min3pWeeklyOpusFraction, 0.25);
  assert.equal(DEFAULT_ADVISOR_POLICY.guardrails.min3p5hFraction, 0.2);
  assert.equal(DEFAULT_ADVISOR_POLICY.guardrails.allow3pSonnet, false);

  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t31-boundary-"));
  try {
    const home = setupMockHome(tmp);
    const makeRunner = (w3p, h3p = 0.5) =>
      createMockRunner({
        agyUsageJson: {
          command: {
            data: {
              groups: [
                {
                  name: "Gemini",
                  buckets: [
                    { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.85 },
                    { id: "gemini-5h", window: "5h", remaining_fraction: 0.85 },
                  ],
                },
                {
                  name: "3P",
                  buckets: [
                    { id: "3p-weekly", window: "weekly", remaining_fraction: w3p },
                    { id: "3p-5h", window: "5h", remaining_fraction: h3p, disabled: false },
                  ],
                },
              ],
            },
          },
        },
      }).runner;

    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner: makeRunner(0.05, 0) });
    // emergency_only + Sol 38.9% 근거 인용 경계 하위 호환 검증
    updateProviderPolicy({
      home,
      asOf: AS_OF,
      provider: "codex",
      mode: "emergency_only",
      allowCodexAstra: false,
      allow3pSonnet: true,
      min3pWeekly: 0.05,
      minCodex5h: 0.3,
    });

    // 2) 3p-weekly <= 5%: 고위험 금융·보안 PR -> codex/gpt-6.2-sol (effort: medium) + 원문·diff·테스트 근거 인용 필수
    const highPr = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-helium-high",
      runner: makeRunner(0.05, 0),
    });
    assert.equal(highPr.selected.provider, "codex");
    assert.equal(highPr.selected.model, "gpt-6.2-sol");
    assert.equal(highPr.selected.effort, "medium");
    assert.equal(highPr.selected.requiresEvidenceCitation, true);
    assert.deepEqual(highPr.selected.evidenceCitationRequirements, SOL_EVIDENCE_CITATION_GUARD.requiredCitations);
    assert.equal(highPr.evidenceCitationGuard?.nonHallucinationBaselinePct, 38.9);
    assert.ok(highPr.warnings.some((w) => w.includes("codex_sol_evidence_citation_required")));
    assert.equal(highPr.failClosed, false);

    // 3) 3p-weekly <= 5%: 고위험 블라인드 패널 -> Carbon A + Sol B + 근거 인용 필수
    const highPanel = recommendModels({
      home,
      asOf: AS_OF,
      task: "decision_panel",
      risk: "high",
      runner: makeRunner(0.05, 0),
    });
    assert.equal(highPanel.panelistA.model, "gemini-4-carbon-high");
    assert.equal(highPanel.panelistB.provider, "codex");
    assert.equal(highPanel.panelistB.model, "gpt-6.2-sol");
    assert.equal(highPanel.panelistB.effort, "medium");
    assert.equal(highPanel.panelistB.requiresEvidenceCitation, true);
    assert.equal(highPanel.evidenceCitationGuard?.nonHallucinationBaselinePct, 38.9);
    assert.equal(highPanel.failClosed, false);

    // 4) 3p-weekly <= 5%: 비고위험 PR(standard) 및 단순 문서·서식·재검증(docs_chore/lightweight_reverify)에는 codex 비상 슬롯 미배정
    const stdPrDepleted = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "antigravity|gemini-4-neon-high",
      runner: makeRunner(0.05, 0),
    });
    assert.notEqual(stdPrDepleted.selected.provider, "codex");
    assert.equal(stdPrDepleted.secondary, null);
    assert.equal(
      stdPrDepleted.codexEmergencyBoundary.blockedReason,
      "codex_emergency_reserved_for_high_risk_on_3p_depletion"
    );

    const docsChoreHealthy = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      riskDomain: "docs_chore",
      authorAgent: "antigravity|gemini-helium-high",
      runner: makeRunner(0.5, 0.5),
    });
    assert.equal(docsChoreHealthy.secondary, null);
    assert.equal(
      docsChoreHealthy.codexEmergencyBoundary.blockedReason,
      "codex_emergency_excluded_non_high_risk"
    );

    const lightweightReverify = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      workCategory: "lightweight_reverify",
      authorAgent: "antigravity|gemini-helium-high",
      runner: makeRunner(0.05, 0),
    });
    assert.notEqual(lightweightReverify.selected.provider, "codex");
    assert.equal(
      lightweightReverify.codexEmergencyBoundary.blockedReason,
      "codex_emergency_excluded_non_high_risk"
    );

    // 5) Fail-Closed: 독립 가문 검증 필수 경계(high)에서 3P와 Sol 모두 불가하면 자동 승인 보류(Fail-Closed)
    updateCooldown({
      home,
      asOf: AS_OF,
      provider: "codex",
      action: "set",
      reason: "usage_limit",
      until: "2026-12-12T22:00:00+09:00",
    });
    const highPrBothUnavailable = recommendModels({
      home,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-helium-high",
      runner: makeRunner(0.05, 0),
    });
    assert.equal(highPrBothUnavailable.selected.model, "gemini-4-carbon-high");
    assert.equal(highPrBothUnavailable.sameFamilyFallback, true);
    assert.equal(highPrBothUnavailable.requiresTrackAOnFallback, true);
    assert.equal(highPrBothUnavailable.requiresOwnerConfirmationOnFallback, true);
    assert.equal(highPrBothUnavailable.failClosed, true);
    assert.equal(
      highPrBothUnavailable.failClosedReason,
      "independent_cross_family_unavailable_fail_closed"
    );
    assert.equal(highPrBothUnavailable.autoApproveBlocked, true);
    assert.equal(highPrBothUnavailable.ownerEscalationRequired, true);
    assert.ok(
      highPrBothUnavailable.warnings.some((w) => w.includes("independent_cross_family_unavailable_fail_closed"))
    );

    const highPanelBothUnavailable = recommendModels({
      home,
      asOf: AS_OF,
      task: "decision_panel",
      risk: "high",
      runner: makeRunner(0.05, 0),
    });
    assert.equal(highPanelBothUnavailable.crossFamilyDegraded, true);
    assert.equal(highPanelBothUnavailable.sameFamilyFallback, true);
    assert.equal(highPanelBothUnavailable.failClosed, true);
    assert.equal(
      highPanelBothUnavailable.failClosedReason,
      "independent_cross_family_unavailable_fail_closed"
    );
    assert.equal(highPanelBothUnavailable.autoApproveBlocked, true);
    assert.equal(highPanelBothUnavailable.ownerEscalationRequired, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-32. [표준 패널·설계 협의 Neon 하한 회귀] $6 vs $3 AA 효율 역전에서도 decision_panel·design_consult(standard)는 Neon → Helium → Hydrogen 순을 보장하고 high·pr_review는 불변을 유지한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t32-neon-floor-"));
  try {
    const rawAaModels = [
      ...buildMockAaRawModels().filter(
        (m) => m.id !== "aa-gem-neon-high" && m.id !== "aa-gem-hydrogen-high"
      ),
      {
        id: "aa-gem-neon-high",
        release: { slug: "gemini-4-neon", name: "Gemini 4 Neon" },
        name: "Gemini 4 Neon (High)",
        shortName: "Gemini 4 Neon (high)",
        suffix: "High",
        modelCreatorName: "Google",
        intelligenceIndex: 56.83,
        contextWindowTokens: 1000000,
        price1mInputTokens: 3,
        price1mOutputTokens: 15,
        scores: {
          "terminalbench-4-1": 0.636,
          "frontiercode-2-0": 0.433,
          "omniscience-non-hallucination": 0.861,
        },
      },
      {
        id: "aa-gem-helium-high",
        release: { slug: "gemini-helium", name: "Gemini Helium" },
        name: "Gemini Helium (High)",
        shortName: "Gemini Helium (high)",
        suffix: "High",
        modelCreatorName: "Google",
        intelligenceIndex: 49.81,
        contextWindowTokens: 1000000,
        price1mInputTokens: 1.5,
        price1mOutputTokens: 7.5,
        scores: {
          "terminalbench-4-1": 0.581,
          "frontiercode-2-0": 0.371,
          "omniscience-non-hallucination": 0.842,
        },
      },
      {
        id: "aa-gem-hydrogen-high",
        release: { slug: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen" },
        name: "Gemini 4 Hydrogen (High)",
        shortName: "Gemini 4 Hydrogen (high)",
        suffix: "High",
        modelCreatorName: "Google",
        intelligenceIndex: 55.5,
        contextWindowTokens: 1000000,
        price1mInputTokens: 1.5,
        price1mOutputTokens: 7.5,
        scores: {
          "terminalbench-4-1": 0.59,
          "frontiercode-2-0": 0.42,
          "omniscience-non-hallucination": 0.92,
        },
      },
    ];
    const leaderboardHtml = buildMockLeaderboardHtml(rawAaModels);
    const mockFetchFn = async () => new Response(leaderboardHtml, { status: 200 });

    // 1) Neon + Helium + Hydrogen 모두 존재 + $6 vs $3 단가 페널티 역전 재현 (Yellow 티어로 Neon High 하한 검증)
    const yellowAgyUsage = {
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.4, reset_time: "2026-12-19T03:00:00Z" },
                { id: "gemini-5h", window: "5h", remaining_fraction: 0.4, reset_time: "2026-12-12T19:00:00Z" },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "3p-weekly", window: "weekly", remaining_fraction: 0.5, reset_time: "2026-12-19T04:00:00Z" },
                { id: "3p-5h", window: "5h", remaining_fraction: 0.9, reset_time: "2026-12-12T19:00:00Z" },
              ],
            },
          ],
        },
      },
    };
    const homeFull = setupMockHome(path.join(tmp, "full"));
    const fullRunner = createMockRunner({
      agyModels: [
        "gemini-4-carbon-high\tGemini 4 Carbon (High)",
        "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
        "gemini-4-neon-high\tGemini 4 Neon (High)",
        "gemini-helium-xhigh\tGemini Helium (XHigh)",
        "gemini-helium-high\tGemini Helium (High)",
        "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
        "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
        "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
      ].join("\n"),
      agyUsageJson: yellowAgyUsage,
    }).runner;
    const collectedFull = await collectOAuthProfile({
      home: homeFull,
      asOf: AS_OF,
      runner: fullRunner,
      fetchFn: mockFetchFn,
    });

    // 픽스처가 실제로 $6 vs $3 AA efficiency 역전을 재현하는지 선행 검증
    const aaMap = collectedFull.profile.providers.antigravity.artificialAnalysis;
    for (const taskName of ["decision_panel", "design_consult"]) {
      const neonEff = computeArtificialAnalysisTaskScores(aaMap["gemini-4-neon-high"], {
        task: taskName,
      }).aaEfficiencyScore;
      const heliumEff = computeArtificialAnalysisTaskScores(aaMap["gemini-helium-high"], {
        task: taskName,
      }).aaEfficiencyScore;
      const hydrogenEff = computeArtificialAnalysisTaskScores(aaMap["gemini-4-hydrogen-high"], {
        task: taskName,
      }).aaEfficiencyScore;
      assert.ok(
        hydrogenEff > heliumEff && heliumEff > neonEff,
        `${taskName} AA 효율 역전 픽스처 전제 확인: hydrogen(${hydrogenEff}) > helium(${heliumEff}) > neon(${neonEff})`
      );
    }

    const panelStd = recommendModels({
      home: homeFull,
      asOf: AS_OF,
      task: "decision_panel",
      risk: "standard",
      offline: true,
      runner: fullRunner,
    });
    assert.equal(panelStd.panelistA.model, "gemini-4-neon-high");
    assert.equal(panelStd.panel.panelistA.model, "gemini-4-neon-high");
    assert.equal(panelStd.panelistB.model, "gpt-6.3-astra");
    assert.equal(typeof panelStd.panelistA.aaScore, "number");

    const consultStd = recommendModels({
      home: homeFull,
      asOf: AS_OF,
      task: "design_consult",
      risk: "standard",
      offline: true,
      runner: fullRunner,
    });
    assert.equal(consultStd.primary.model, "gemini-4-neon-high");
    assert.equal(consultStd.counterpart.model, "gpt-6.3-astra");
    assert.equal(typeof consultStd.primary.aaScore, "number");

    // 2) risk: "high" (decision_panel / design_consult) 및 pr_review 검증
    const panelHigh = recommendModels({
      home: homeFull,
      asOf: AS_OF,
      task: "decision_panel",
      risk: "high",
      offline: true,
      runner: fullRunner,
    });
    assert.equal(panelHigh.panelistA.model, "gemini-4-neon-xhigh");
    assert.equal(panelHigh.evaluationBasis.riskMode, "quality_first");

    const consultHigh = recommendModels({
      home: homeFull,
      asOf: AS_OF,
      task: "design_consult",
      risk: "high",
      offline: true,
      runner: fullRunner,
    });
    assert.equal(consultHigh.primary.model, "gemini-4-neon-xhigh");
    assert.equal(consultHigh.evaluationBasis.riskMode, "quality_first");

    const prReviewStdClaude = recommendModels({
      home: homeFull,
      asOf: AS_OF,
      task: "pr_review",
      risk: "standard",
      authorAgent: "claude|claude-opus-5-5",
      offline: true,
      runner: fullRunner,
    });
    assert.equal(prReviewStdClaude.selected.model, "gemini-4-neon-high");

    const prReviewHigh = recommendModels({
      home: homeFull,
      asOf: AS_OF,
      task: "pr_review",
      risk: "high",
      authorAgent: "antigravity|gemini-4-neon-high",
      offline: true,
      runner: fullRunner,
    });
    assert.equal(prReviewHigh.selected.model, "gpt-6.3-astra");

    // 3) Neon 카탈로그 부재 시: Hydrogen efficiency가 더 높아도 Helium 우선 폴백
    const homeNoNeon = setupMockHome(path.join(tmp, "no-neon"));
    const noNeonRunner = createMockRunner({
      agyModels: [
        "gemini-4-carbon-high\tGemini 4 Carbon (High)",
        "gemini-helium-xhigh\tGemini Helium (XHigh)",
        "gemini-helium-high\tGemini Helium (High)",
        "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
        "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
        "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
      ].join("\n"),
    }).runner;
    await collectOAuthProfile({
      home: homeNoNeon,
      asOf: AS_OF,
      runner: noNeonRunner,
      fetchFn: mockFetchFn,
    });

    const panelNoNeon = recommendModels({
      home: homeNoNeon,
      asOf: AS_OF,
      task: "decision_panel",
      risk: "standard",
      offline: true,
      runner: noNeonRunner,
    });
    assert.equal(panelNoNeon.panelistA.model, "gemini-helium-high");
    assert.notEqual(panelNoNeon.panelistA.model, "gemini-4-hydrogen-high");

    const consultNoNeon = recommendModels({
      home: homeNoNeon,
      asOf: AS_OF,
      task: "design_consult",
      risk: "standard",
      offline: true,
      runner: noNeonRunner,
    });
    assert.equal(consultNoNeon.primary.model, "gemini-helium-high");
    assert.notEqual(consultNoNeon.primary.model, "gemini-4-hydrogen-high");

    // 4) Neon·Helium 모두 부재 시에만 Hydrogen 폴백
    const homeHydrogenOnly = setupMockHome(path.join(tmp, "hydrogen-only"));
    const hydrogenOnlyRunner = createMockRunner({
      agyModels: [
        "gemini-4-carbon-high\tGemini 4 Carbon (High)",
        "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
        "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
      ].join("\n"),
    }).runner;
    await collectOAuthProfile({
      home: homeHydrogenOnly,
      asOf: AS_OF,
      runner: hydrogenOnlyRunner,
      fetchFn: mockFetchFn,
    });

    const panelHydrogenOnly = recommendModels({
      home: homeHydrogenOnly,
      asOf: AS_OF,
      task: "decision_panel",
      risk: "standard",
      offline: true,
      runner: hydrogenOnlyRunner,
    });
    assert.equal(panelHydrogenOnly.panelistA.model, "gemini-4-hydrogen-high");

    const consultHydrogenOnly = recommendModels({
      home: homeHydrogenOnly,
      asOf: AS_OF,
      task: "design_consult",
      risk: "standard",
      offline: true,
      runner: hydrogenOnlyRunner,
    });
    assert.equal(consultHydrogenOnly.primary.model, "gemini-4-hydrogen-high");

    // 5) Antigravity 쿨다운(비가용) 시 쿨다운/가용성 필터 준수 검증
    updateProviderPolicy({ home: homeFull, asOf: AS_OF, provider: "claude", mode: "enabled" });
    updateProviderPolicy({ home: homeFull, asOf: AS_OF, provider: "codex", mode: "disabled" });
    updateCooldown({
      home: homeFull,
      asOf: AS_OF,
      provider: "antigravity",
      action: "set",
      reason: "usage_limit",
      until: "2026-12-12T22:00:00+09:00",
    });
    const consultAgyCooldown = recommendModels({
      home: homeFull,
      asOf: AS_OF,
      task: "design_consult",
      risk: "standard",
      offline: true,
      runner: fullRunner,
    });
    assert.equal(consultAgyCooldown.primary.provider, "claude");
    assert.equal(consultAgyCooldown.primary.availableNow, true);

    const panelAgyCooldown = recommendModels({
      home: homeFull,
      asOf: AS_OF,
      task: "decision_panel",
      risk: "standard",
      offline: true,
      runner: fullRunner,
    });
    assert.equal(panelAgyCooldown.panelistA.availableNow, false);
    assert.equal(panelAgyCooldown.autoApproveBlocked, true);
    assert.equal(panelAgyCooldown.ownerEscalationRequired, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-31. [R2 Major 7 회귀] normalizePolicyConfig에서 Opus 비활성·구 Sonnet 활성 구형 설정 정규화 시 max3pModel=null 및 allow3pSonnet=false 유지", () => {
  const normalized = normalizePolicyConfig({
    guardrails: {
      allow3pOpus: false,
      allow3pSonnet: true,
      max3pModel: "claude-sonnet-5-5-high",
    },
  });
  assert.equal(normalized.guardrails.allow3pOpus, false);
  assert.equal(normalized.guardrails.allow3pSonnet, false);
  assert.equal(normalized.guardrails.max3pModel, null);
});
