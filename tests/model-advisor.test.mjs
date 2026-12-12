import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  COOLDOWNS_SCHEMA,
  DEFAULT_ADVISOR_POLICY,
  DEFAULT_COOLDOWN_REASONS,
  PROFILE_SCHEMA,
  RECOMMENDATION_SCHEMA,
  applyLiveOverlay,
  collectOAuthProfile,
  formatStatusMarkdown,
  loadProfileSafe,
  main,
  recommendModels,
  resolveStateDir,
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
            "●  Google \u001b[90moauth",
            "│",
            "●  OpenAI \u001b[90moauth",
            "│",
            "●  Anthropic \u001b[90moauth",
            "│",
            "●  kimi-for-coding \u001b[90mapi",
            "│",
            "└  4 credentials",
            "",
            "┌  Environment",
            "│",
            "●  Amazon Bedrock \u001b[90mAWS_REGION",
            "│",
            "●  OpenRouter \u001b[90mOPENROUTER_API_KEY",
            "│",
            "●  OpenAI \u001b[90mOPENAI_API_KEY",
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
    const res = collectOAuthProfile({ home, asOf: AS_OF, runner });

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
    const res2 = collectOAuthProfile({ home, asOf: AS_OF, dryRun: true, runner: apiKeyMock.runner });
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
    const res = collectOAuthProfile({ home, asOf: AS_OF, writeSummary: true, runner });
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

    // 1차 수집: codex/opencode 기본 disabled, codex·antigravity·opencode 요금제 미확인
    const first = collectOAuthProfile({ home, asOf: AS_OF, runner });
    assert.deepEqual(first.profile.policies, {
      antigravity: "enabled",
      claude: "enabled",
      codex: "disabled",
      opencode: "disabled",
    });
    assert.ok(first.profile.missingPlanTiers.includes("codex"));
    assert.ok(first.profile.missingPlanTiers.includes("antigravity"));
    assert.ok(first.profile.missingPlanTiers.includes("opencode"));
    assert.equal(first.profile.missingPlanTiers.includes("claude"), false);

    // policy 명령으로 codex 해금 + 요금제 수동 보정 + 가드레일 수정
    const pol = updateProviderPolicy({
      home,
      asOf: AS_OF,
      provider: "codex",
      mode: "emergency_only",
      plan: "plus",
      allow3pOpus: true,
      min3pWeekly: 0.25,
    });
    assert.equal(pol.policies.codex, "emergency_only");
    assert.equal(pol.manualPlanOverrides.codex, "plus");
    assert.equal(pol.guardrails.allow3pOpus, true);
    assert.equal(pol.guardrails.min3pWeeklyFraction, 0.25);
    assert.equal(pol.missingPlanTiers.includes("codex"), false);

    // 2차 재수집: 기존 정책·수동 요금제·가드레일 보존 + --plan-override 추가 병합
    const second = collectOAuthProfile({
      home,
      asOf: AS_OF,
      planOverrides: { antigravity: "ultra" },
      runner,
    });
    assert.equal(second.profile.policies.codex, "emergency_only");
    assert.equal(second.profile.manualPlanOverrides.codex, "plus");
    assert.equal(second.profile.manualPlanOverrides.antigravity, "ultra");
    assert.equal(second.profile.guardrails.allow3pOpus, true);
    assert.equal(second.profile.guardrails.min3pWeeklyFraction, 0.25);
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
    const collected = collectOAuthProfile({ home, asOf: AS_OF, runner: initialMock.runner });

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
    collectOAuthProfile({ home, asOf: AS_OF, runner });

    // 1) pr_review: Gemini 작성 standard -> 로컬 Claude Sonnet 5.5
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
    assert.equal(revGemStd.selected.agent, "claude");
    assert.equal(revGemStd.selected.model, "claude-sonnet-5-5");
    assert.equal(revGemStd.selected.timeoutMs, 600000);
    assert.deepEqual(revGemStd.selected.cliArgs, [
      "--agent",
      "claude",
      "--model",
      "claude-sonnet-5-5",
      "--effort",
      "high",
      "--timeout-ms",
      "600000",
    ]);

    // 2) pr_review: unknown 작성 standard 요청 -> high 승격 -> Claude Opus 5.5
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
    assert.equal(revUnknown.selected.model, "claude-opus-5-5");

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

    // 4) decision_panel: 정상 이종 2인 패널
    const panelOk = recommendModels({
      home,
      asOf: AS_OF,
      task: "decision_panel",
      risk: "high",
      runner,
    });
    assert.equal(panelOk.panelistA.model, "gemini-4-carbon-high");
    assert.equal(panelOk.panelistB.agent, "claude");
    assert.equal(panelOk.panelistB.model, "claude-opus-5-5");
    assert.equal(panelOk.crossFamilyDegraded, false);

    // 5) design_consult: primary + counterpart + reasons
    const consult = recommendModels({
      home,
      asOf: AS_OF,
      task: "design_consult",
      risk: "high",
      runner,
    });
    assert.equal(consult.primary.agent, "antigravity");
    assert.equal(consult.primary.model, "gemini-4-carbon-high");
    assert.equal(consult.counterpart.agent, "claude");
    assert.equal(consult.counterpart.model, "claude-opus-5-5");
    assert.ok(Array.isArray(consult.reasons) && consult.reasons.length >= 2);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ma-6. PR #26 Option A 호환 가드(3P Sonnet 상한, 0.10 임계, 결제오류 차단, 서브모델 반전 폴백)를 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "ma-t6-"));
  try {
    const home = setupMockHome(tmp);
    const { runner } = createMockRunner();
    collectOAuthProfile({ home, asOf: AS_OF, runner });

    // A) 로컬 claude usage_limit 시 2순위 Antigravity 3P 전환 (high여도 allow3pOpus: false -> claude-sonnet-5-5-high 상한)
    updateCooldown({
      home,
      asOf: AS_OF,
      provider: "claude",
      action: "set",
      reason: "usage_limit",
      until: "2026-12-12T20:00:00+09:00",
    });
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
    assert.equal(usageLimitRec.selected.model, "claude-sonnet-5-5-high");
    assert.equal(usageLimitRec.secondary.max3pModel, "claude-sonnet-5-5-high");
    assert.equal(usageLimitRec.sameFamilyFallback, false);

    // B) 3p-weekly === 0.10 경계값 -> 3P 차단 & Carbon 작성자 반전 Neon XHigh 동일 가문 폴백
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
                  { id: "3p-weekly", window: "weekly", remaining_fraction: 0.1 },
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
    assert.equal(carbonAuthorFallback.secondary.blockedReason, "quota:3p-weekly_below_threshold");
    assert.equal(carbonAuthorFallback.selected.model, "gemini-4-neon-xhigh");
    assert.equal(carbonAuthorFallback.sameFamilyFallback, true);
    assert.equal(carbonAuthorFallback.requiresTrackAOnFallback, true);
    assert.equal(carbonAuthorFallback.requiresOwnerConfirmationOnFallback, true);

    // Neon 작성자 standard -> Carbon High 교차 반전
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

    // D) codex를 emergency_only로 해금하면 3P 차단 상황에서 codex를 이종 가문 대체로 선택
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
    assert.equal(withCodex.selected.model, "gpt-6.3-astra");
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
    assert.equal(recMissing.selected.agent, "claude");
    assert.equal(recMissing.selected.model, "claude-opus-5-5");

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
    collectOAuthProfile({ home, asOf: AS_OF, writeSummary: true, runner });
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

    const invoke = (argv) => {
      let stdout = "";
      let stderr = "";
      const exitCode = main(argv, {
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
    const dry = invoke(["collect", "--home", home, "--as-of", AS_OF, "--dry-run", "--compact"]);
    assert.equal(dry.exitCode, 0);
    const dryJson = JSON.parse(dry.stdout);
    assert.equal(dryJson.dryRun, true);
    assert.equal(dryJson.profilePath, null);
    assert.equal(existsSync(path.join(resolveStateDir({ home }), "profile.json")), false);

    // collect --write-summary
    const col = invoke(["collect", "--home", home, "--as-of", AS_OF, "--write-summary", "--compact"]);
    assert.equal(col.exitCode, 0);
    assert.equal(JSON.parse(col.stdout).summaryPath, "~/.local/state/gon-orca-bots/model-advisor/profile-summary.md");

    // status --format md (8일 경과 시 staleWarning: true)
    const staleAsOf = "2026-12-20T16:00:00+09:00";
    const stJsonRun = invoke(["status", "--home", home, "--as-of", staleAsOf, "--compact"]);
    assert.equal(stJsonRun.exitCode, 0);
    const stJson = JSON.parse(stJsonRun.stdout);
    assert.equal(stJson.staleWarning, true);

    const stMdRun = invoke(["status", "--home", home, "--as-of", staleAsOf, "--format", "md"]);
    assert.equal(stMdRun.exitCode, 0);
    assert.ok(stMdRun.stdout.includes("노후 경고(7일 초과)"));
    assert.ok(stMdRun.stdout.includes("| antigravity |"));

    // formatStatusMarkdown 직접 호출 검증
    assert.ok(formatStatusMarkdown({ collected: false }).includes("미수집"));

    // policy + cooldown --set / --clear + recommend
    const polRun = invoke(["policy", "--home", home, "--as-of", AS_OF, "--provider", "codex", "--mode", "enabled", "--plan", "pro", "--compact"]);
    assert.equal(polRun.exitCode, 0);
    assert.equal(JSON.parse(polRun.stdout).policies.codex, "enabled");

    const cdSet = invoke([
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

    const recRun = invoke([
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
    assert.equal(JSON.parse(recRun.stdout).selected.model, "claude-sonnet-5-5-high");

    const cdClear = invoke(["cooldown", "--home", home, "--as-of", AS_OF, "--provider", "claude", "--clear", "--compact"]);
    assert.equal(cdClear.exitCode, 0);
    assert.equal(JSON.parse(cdClear.stdout).entries.length, 0);

    // 잘못된 인자 -> exitCode 2
    assert.equal(invoke(["recommend", "--home", home, "--task", "invalid_task"]).exitCode, 2);
    assert.equal(
      invoke(["cooldown", "--home", home, "--provider", "claude", "--set", "--reason", "manual", "--until", "2026-12-12T10:00:00"]).exitCode,
      2
    );
    assert.equal(invoke(["unknown-cmd"]).exitCode, 2);

    // 실제 서브프로세스 실행 검증 (--help)
    const child = spawnSync("node", [CLI_PATH, "--help"], { encoding: "utf8", shell: false });
    assert.equal(child.status, 0);
    assert.ok(child.stdout.includes("model-advisor"));

    // 의존성 폐포 검증: ./rsi-guard.mjs 외 로컬 모듈(scripts/install.mjs 등) 미참조
    const closure = computeImportClosure([CLI_PATH], { relativeTo: REPO_ROOT });
    assert.deepEqual(closure, ["src/model-advisor.mjs", "src/rsi-guard.mjs"]);
    assert.equal(DEFAULT_ADVISOR_POLICY.guardrails.max3pModel, "claude-sonnet-5-5-high");
    assert.ok(DEFAULT_COOLDOWN_REASONS.includes("billing_error"));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
