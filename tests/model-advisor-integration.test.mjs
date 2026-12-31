import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  collectOAuthProfile,
  resolveStateDir,
  updateCooldown,
  updateProviderPolicy,
} from "../src/model-advisor.mjs";
import {
  applyModelAdvisorReviewOverlay,
  decideRoute,
  parseCliArgs,
  runTriage,
} from "../src/triage-router.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const TRIAGE_CLI_PATH = path.join(REPO_ROOT, "src/triage-router.mjs");
const AS_OF = "2026-12-12T15:00:00+09:00";

/**
 * 통합 테스트용 모의 홈 디렉터리와 모델 어드바이저 runner를 구성한다.
 * @param {string} tmpRoot
 */
function setupAdvisorHomeAndRunner(tmpRoot) {
  const home = path.join(tmpRoot, "home");
  mkdirSync(path.join(home, ".codex"), { recursive: true });
  writeFileSync(
    path.join(home, ".codex/config.toml"),
    'model = "gpt-5.4"\nmodel_reasoning_effort = "high"\n',
    "utf8"
  );

  const runner = (cmd, args) => {
    const key = `${cmd}:${args.join(" ")}`;
    if (key === "agy:models") {
      return {
        ok: true,
        status: 0,
        stdout: [
          "Model ID                   Display Name",
          "gemini-4-carbon-high       Gemini 4 Carbon (High)",
          "gemini-4-neon-xhigh        Gemini 4 Neon (XHigh)",
          "gemini-4-neon-high         Gemini 4 Neon (High)",
          "claude-opus-5-5-high       Claude Opus 5.5 (High)",
          "claude-sonnet-5-5-high     Claude Sonnet 5.5 (High)",
        ].join("\n"),
        stderr: "",
      };
    }
    if (key === "agy:usage --json") {
      return {
        ok: true,
        status: 0,
        stdout: JSON.stringify({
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
                { id: "3p-weekly", window: "weekly", remaining_fraction: 0.8, reset_time: "2026-12-19T00:00:00Z", disabled: false },
                { id: "3p-5h", window: "5h", remaining_fraction: 0.8, reset_time: "2026-12-12T20:00:00Z", disabled: false },
              ],
            },
          ],
        }),
        stderr: "",
      };
    }
    if (key === "orca:account list") {
      return {
        ok: true,
        status: 0,
        stdout: "Managed Antigravity accounts (1):\n  user-1 (active)\n",
        stderr: "",
      };
    }
    if (key === "claude:auth status") {
      return {
        ok: true,
        status: 0,
        stdout: JSON.stringify({
          loggedIn: true,
          authMethod: "claude.ai",
          storedClaudeAiLogin: true,
          subscriptionType: "max",
          loginExpiresAt: "2027-01-01T00:00:00Z",
        }),
        stderr: "",
      };
    }
    if (key === "codex:login status") {
      return { ok: true, status: 0, stdout: "Logged in using ChatGPT", stderr: "" };
    }
    if (key === "opencode:auth list") {
      return { ok: true, status: 0, stdout: "Credentials\n└ 0 credentials\n", stderr: "" };
    }
    if (key === "opencode:models") {
      return { ok: true, status: 0, stdout: "", stderr: "" };
    }
    return { ok: false, status: 1, stdout: "", stderr: "unknown", errorCode: "UNKNOWN" };
  };

  return { home, runner };
}

test("mai-1. parseCliArgs는 --no-advisor, --advisor-home, --advisor-offline 옵션을 정확히 파싱한다", () => {
  const a = parseCliArgs([
    "--no-advisor",
    "--advisor-offline",
    "--advisor-home",
    "/tmp/custom-home",
    "--compact",
  ]);
  assert.equal(a.noAdvisor, true);
  assert.equal(a.advisorOffline, true);
  assert.equal(a.advisorHome, "/tmp/custom-home");
  assert.equal(a.compact, true);

  const b = parseCliArgs(["--advisor-home=/tmp/eq-home"]);
  assert.equal(b.noAdvisor, false);
  assert.equal(b.advisorOffline, false);
  assert.equal(b.advisorHome, "/tmp/eq-home");

  assert.throws(() => parseCliArgs(["--advisor-home"]), /--advisor-home/);
  assert.throws(() => parseCliArgs(["--advisor-home="]), /--advisor-home/);
  assert.throws(() => parseCliArgs(["--advisor-home=   "]), /--advisor-home/);
  assert.throws(() => parseCliArgs(["--advisor-home", ""]), /--advisor-home/);

  // CLI 서브프로세스에서 --advisor-home= 빈 값 거부(종료 코드 1) 검증 (n-3)
  const emptyFlagProc = spawnSync(
    "node",
    [TRIAGE_CLI_PATH, "--advisor-home=", "--state", "{}"],
    { encoding: "utf8", shell: false }
  );
  assert.equal(emptyFlagProc.status, 1);
  const emptyFlagOut = JSON.parse(emptyFlagProc.stdout);
  assert.equal(emptyFlagOut.ok, false);
  assert.match(emptyFlagOut.error, /--advisor-home/);
});

test("mai-2. 프로파일 부재·손상·비활성화(--no-advisor) 시 정적 리뷰 워커 객체를 1바이트도 변경하지 않고 Fail-Safe 폴백한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "mai-t2-"));
  try {
    const emptyHome = path.join(tmp, "empty-home");
    mkdirSync(emptyHome, { recursive: true });

    const prState = {
      project: "krdn/gon-orca-bots",
      event: "pr_opened",
      files: ["src/triage-router.mjs"],
      authorAgent: "antigravity|gemini-4-neon-high",
      isCrossRepository: false,
      isExternalAuthor: false,
    };

    // 1) --no-advisor(useModelAdvisor: false) -> reviewAdvisor 미첨부, 순수 정적 기준선
    const baseline = runTriage(prState, {
      profile: "standard-web-docker",
      useModelAdvisor: false,
    });
    assert.equal(baseline.ok, true);
    assert.equal(baseline.decision.reviewAdvisor, undefined);

    // 2) 프로파일 부재 -> 정적 워커 1바이트 무변경 + static_fallback 메타 첨부
    const missingRes = runTriage(prState, {
      profile: "standard-web-docker",
      advisorHome: emptyHome,
      advisorOffline: true,
    });
    assert.equal(missingRes.ok, true);
    assert.deepEqual(missingRes.decision.reviewWorker, baseline.decision.reviewWorker);
    assert.deepEqual(missingRes.decision.secondaryReviewWorker, baseline.decision.secondaryReviewWorker);
    assert.deepEqual(missingRes.decision.fallbackReviewWorker, baseline.decision.fallbackReviewWorker);
    assert.equal(missingRes.decision.reviewAdvisor.source, "static_fallback");
    assert.ok(missingRes.decision.reviewAdvisor.reason);

    // 3) 손상된 JSON 프로파일 -> 동일하게 1바이트 무변경 Fail-Safe 폴백
    const stateDir = resolveStateDir({ home: emptyHome });
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(stateDir, "profile.json"), "{corrupted-json", "utf8");
    const corruptRes = runTriage(prState, {
      profile: "standard-web-docker",
      advisorHome: emptyHome,
      advisorOffline: true,
    });
    assert.deepEqual(corruptRes.decision.reviewWorker, baseline.decision.reviewWorker);
    assert.deepEqual(corruptRes.decision.secondaryReviewWorker, baseline.decision.secondaryReviewWorker);
    assert.deepEqual(corruptRes.decision.fallbackReviewWorker, baseline.decision.fallbackReviewWorker);
    assert.equal(corruptRes.decision.reviewAdvisor.source, "static_fallback");

    // 4) 존재하지 않는 advisorHome 예외 발생 시에도 예외 전파 없이 Fail-Safe 폴백
    const errRes = applyModelAdvisorReviewOverlay(baseline.decision, prState, {
      advisorHome: path.join(tmp, "does-not-exist"),
      advisorOffline: true,
    });
    assert.deepEqual(errRes.reviewWorker, baseline.decision.reviewWorker);
    assert.deepEqual(errRes.secondaryReviewWorker, baseline.decision.secondaryReviewWorker);
    assert.deepEqual(errRes.fallbackReviewWorker, baseline.decision.fallbackReviewWorker);
    assert.equal(errRes.reviewAdvisor.source, "static_fallback");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("mai-3. 유효 프로파일 존재 시 정상·usage_limit(3P 전환)·billing_error(3P 차단)·정책 해금(codex) 동적 오버레이를 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "mai-t3-"));
  try {
    const { home, runner } = setupAdvisorHomeAndRunner(tmp);
    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner });
    // 로컬 Claude 재가입(enabled) + codex disabled + SSOT 3P Opus 쿠션(allow3pSonnet: true 요청해도 영구 false 퇴출)
    updateProviderPolicy({ home, asOf: AS_OF, provider: "claude", mode: "enabled" });
    updateProviderPolicy({ home, asOf: AS_OF, provider: "codex", mode: "disabled", allowCodexAstra: false });
    updateProviderPolicy({ home, asOf: AS_OF, provider: "antigravity", allow3pOpus: true, allow3pSonnet: true, min3pWeekly: 0.05 });

    const stdPrState = {
      project: "krdn/gon-orca-bots",
      event: "pr_opened",
      files: ["src/demo.mjs"],
      authorAgent: "antigravity|gemini-4-carbon-high",
      isCrossRepository: false,
      isExternalAuthor: false,
    };

    // 1) 정상 상태: 로컬 Claude 1순위 + timeoutMs 600000 + 3P Opus secondary(useG1Credits:false) + 동일 가문 fallback 가드 보존
    const healthy = runTriage(stdPrState, {
      profile: "standard-web-docker",
      advisorHome: home,
      advisorOffline: true,
      advisorAsOf: AS_OF,
    });
    assert.equal(healthy.ok, true);
    assert.equal(healthy.decision.reviewAdvisor.source, "profile");
    assert.equal(healthy.decision.reviewAdvisor.selectedSlot, "primary");
    assert.equal(healthy.decision.reviewAdvisor.profileCollectedAt, AS_OF);
    assert.equal(healthy.decision.reviewWorker.agent, "claude");
    assert.equal(healthy.decision.reviewWorker.timeoutMs, 600000);
    assert.deepEqual(healthy.decision.reviewWorker.cliArgs, [
      "--model",
      healthy.decision.reviewWorker.model,
      "--effort",
      "high",
    ]);
    assert.equal(healthy.decision.secondaryReviewWorker.agent, "antigravity");
    assert.equal(healthy.decision.secondaryReviewWorker.model, "claude-opus-5-5-high");
    assert.equal(healthy.decision.secondaryReviewWorker.max3pModel, "claude-opus-5-5-high");
    assert.equal(healthy.decision.secondaryReviewWorker.useG1Credits, false);
    assert.equal(healthy.decision.secondaryReviewWorker.blockOnSubscriptionError, true);
    assert.equal(healthy.decision.fallbackReviewWorker.sameFamilyFallback, true);
    assert.equal(healthy.decision.fallbackReviewWorker.requiresTrackAOnFallback, true);
    assert.equal(healthy.decision.fallbackReviewWorker.requiresOwnerConfirmationOnFallback, true);

    // 2) usage_limit 쿨다운 -> 2순위 무료 3P Opus로 자동 전환(Sonnet 5.5 영구 퇴출)
    updateCooldown({
      home,
      asOf: AS_OF,
      provider: "claude",
      action: "set",
      reason: "usage_limit",
      until: "2026-12-12T20:00:00+09:00",
    });
    const onUsageLimit = runTriage(stdPrState, {
      profile: "standard-web-docker",
      advisorHome: home,
      advisorOffline: true,
      advisorAsOf: AS_OF,
    });
    assert.equal(onUsageLimit.decision.reviewAdvisor.source, "profile");
    assert.equal(onUsageLimit.decision.reviewAdvisor.selectedSlot, "secondary");
    assert.equal(onUsageLimit.decision.reviewAdvisor.sameFamilyFallback, false);
    assert.equal(onUsageLimit.decision.reviewWorker.agent, "antigravity");
    assert.equal(onUsageLimit.decision.reviewWorker.model, "claude-opus-5-5-high");
    assert.equal(onUsageLimit.decision.reviewWorker.max3pModel, "claude-opus-5-5-high");
    assert.equal(onUsageLimit.decision.reviewWorker.useG1Credits, false);
    assert.equal(onUsageLimit.decision.reviewWorker.blockOnSubscriptionError, true);
    assert.equal(onUsageLimit.decision.secondaryReviewWorker, null);

    // 3) billing_error 쿨다운 -> 3P 우회 전면 차단, Gemini 반전 폴백으로 이동
    updateCooldown({
      home,
      asOf: AS_OF,
      provider: "claude",
      action: "set",
      reason: "billing_error",
      until: "2026-12-12T20:00:00+09:00",
    });
    const onBillingErr = runTriage(stdPrState, {
      profile: "standard-web-docker",
      advisorHome: home,
      advisorOffline: true,
      advisorAsOf: AS_OF,
    });
    assert.equal(onBillingErr.decision.reviewAdvisor.source, "profile");
    assert.equal(onBillingErr.decision.reviewAdvisor.selectedSlot, "fallback");
    assert.equal(onBillingErr.decision.reviewAdvisor.subscriptionErrorBlocked, true);
    assert.equal(onBillingErr.decision.reviewAdvisor.sameFamilyFallback, true);
    assert.equal(onBillingErr.decision.reviewWorker.agent, "antigravity");
    assert.equal(onBillingErr.decision.reviewWorker.model, "gemini-4-neon-xhigh");
    assert.equal(onBillingErr.decision.reviewWorker.sameFamilyFallback, true);
    assert.equal(onBillingErr.decision.reviewWorker.requiresTrackAOnFallback, true);
    assert.equal(onBillingErr.decision.secondaryReviewWorker, null);

    // 4) codex 정책 해금(enabled) + 유효 Codex 세션 할당량 존재 시 -> billing_error 상태에서도 이종 가문 codex로 전환 (allowCodexAstra: false -> gpt-6.2-sol / medium)
    const codexSessDir = path.join(home, ".codex/sessions/2026/12/12");
    mkdirSync(codexSessDir, { recursive: true });
    const futureReset = Math.floor(Date.parse("2026-12-13T15:00:00+09:00") / 1000);
    writeFileSync(
      path.join(codexSessDir, "rollout-mai3.jsonl"),
      `${JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            plan_type: "plus",
            primary: { used_percent: 10, window_minutes: 300, resets_at: futureReset },
            secondary: { used_percent: 10, window_minutes: 10080, resets_at: futureReset + 400000 },
          },
        },
      })}\n`,
      "utf8"
    );
    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner });
    updateProviderPolicy({ home, asOf: AS_OF, provider: "codex", mode: "enabled" });
    const withCodex = runTriage(stdPrState, {
      profile: "standard-web-docker",
      advisorHome: home,
      advisorOffline: true,
      advisorAsOf: AS_OF,
    });
    assert.equal(withCodex.decision.reviewAdvisor.source, "profile");
    assert.equal(withCodex.decision.reviewAdvisor.selectedSlot, "fallback");
    assert.equal(withCodex.decision.reviewAdvisor.sameFamilyFallback, false);
    assert.equal(withCodex.decision.reviewWorker.agent, "codex");
    assert.equal(withCodex.decision.reviewWorker.model, "gpt-6.2-sol");
    assert.equal(withCodex.decision.reviewWorker.effort, "medium");
    assert.equal(withCodex.decision.secondaryReviewWorker, null);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("mai-4. 비신뢰 본문 Author-Agent 스푸핑 차단 보존 및 CLI 플래그(--advisor-home/--advisor-offline/--no-advisor) 실행을 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "mai-t4-"));
  try {
    const { home, runner } = setupAdvisorHomeAndRunner(tmp);
    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner });

    // 비신뢰 외부 PR 본문의 Author-Agent: claude 스푸핑은 오버레이 단계에서도 절대 반전되지 않음
    const spoofPr = {
      project: "krdn/gon-orca-bots",
      event: "pr_opened",
      files: ["src/demo.mjs"],
      body: "Author-Agent: claude|claude-opus-5-5\n",
      isCrossRepository: true,
      isExternalAuthor: true,
    };
    const spoofRes = runTriage(spoofPr, {
      profile: "standard-web-docker",
      advisorHome: home,
      advisorOffline: true,
      advisorAsOf: AS_OF,
    });
    assert.equal(spoofRes.decision.authorAgent, null);
    assert.equal(spoofRes.decision.authorModelFamily, "unknown");
    assert.equal(spoofRes.decision.reviewWorker.agent, "antigravity");
    assert.equal(spoofRes.decision.reviewWorker.model, "claude-opus-5-5-high");
    assert.equal(spoofRes.decision.reviewWorker.max3pModel, "claude-opus-5-5-high");

    // CLI 서브프로세스 연동 검증
    const stateArg = JSON.stringify({
      project: "krdn/gon-orca-bots",
      event: "pr_opened",
      files: ["src/demo.mjs"],
      authorAgent: "antigravity|gemini-4-neon-high",
      isCrossRepository: false,
      isExternalAuthor: false,
    });
    const cliWithAdvisor = spawnSync(
      "node",
      [
        TRIAGE_CLI_PATH,
        "--profile",
        "standard-web-docker",
        "--advisor-home",
        home,
        "--advisor-offline",
        "--compact",
        "--state",
        stateArg,
      ],
      { encoding: "utf8", shell: false }
    );
    assert.equal(cliWithAdvisor.status, 0, cliWithAdvisor.stderr);
    const parsedWith = JSON.parse(cliWithAdvisor.stdout);
    assert.equal(parsedWith.decision.reviewAdvisor.source, "profile");

    const cliNoAdvisor = spawnSync(
      "node",
      [
        TRIAGE_CLI_PATH,
        "--profile",
        "standard-web-docker",
        "--no-advisor",
        "--compact",
        "--state",
        stateArg,
      ],
      { encoding: "utf8", shell: false }
    );
    assert.equal(cliNoAdvisor.status, 0, cliNoAdvisor.stderr);
    const parsedNo = JSON.parse(cliNoAdvisor.stdout);
    assert.equal(parsedNo.decision.reviewAdvisor, undefined);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("mai-5. [M-1] 고위험 PR에서 AA 미매칭·점수 역전·프로파일 누락 시에도 정적 claude-opus-5-5 하한을 보장하고 usage_limit 3P 상한 계약을 유지한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "mai-t5-"));
  try {
    const highRiskPr = {
      project: "krdn/gon-orca-bots",
      event: "pr_opened",
      files: ["Dockerfile", "docker-compose.yml"],
      authorAgent: "antigravity|gemini-4-carbon-high",
      isCrossRepository: false,
      isExternalAuthor: false,
    };

    // ① AA 카탈로그에 claude-sonnet-5-5만 매칭되고 claude-opus-5-5는 미매칭인 경우
    {
      const { home, runner } = setupAdvisorHomeAndRunner(path.join(tmp, "case1"));
      const fetchSonnetOnly = async () =>
        new Response(
          JSON.stringify({
            pagination: { page: 1, page_size: 100, total_pages: 1, has_more: false },
            data: [
              {
                id: "aa-sonnet-5-5",
                slug: "claude-sonnet-5-5",
                name: "Claude Sonnet 5.5",
                model_creator: { name: "Anthropic" },
                context_window_tokens: 200000,
                evaluations: { artificial_analysis_intelligence_index: 78.5 },
                pricing: { price_1m_input_tokens: 3, price_1m_output_tokens: 15 },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );

      await collectOAuthProfile({
        home,
        asOf: AS_OF,
        apiKey: "aa_dummy_key_for_m1_case1",
        runner,
        fetchFn: fetchSonnetOnly,
      });
      updateProviderPolicy({ home, asOf: AS_OF, provider: "claude", mode: "enabled" });

      const res = runTriage(highRiskPr, {
        profile: "standard-web-docker",
        advisorHome: home,
        advisorOffline: true,
        advisorAsOf: AS_OF,
      });
      assert.equal(res.ok, true);
      assert.equal(res.decision.reviewAdvisor.source, "profile");
      assert.equal(res.decision.reviewAdvisor.benchmarkSource.sourceMode, "api_v2");
      assert.equal(res.decision.reviewWorker.agent, "claude");
      assert.equal(res.decision.reviewWorker.model, "claude-opus-5-5");
      assert.equal(res.decision.reviewAdvisor.opusFloorPreserved, true);
      assert.ok(res.decision.reviewAdvisor.warnings.includes("high_risk_opus_floor_preserved"));
    }

    // ② AA 카탈로그에서 claude-sonnet-5-5 AA 점수가 claude-opus-5-5보다 높은 경우
    {
      const { home, runner } = setupAdvisorHomeAndRunner(path.join(tmp, "case2"));
      const fetchSonnetHigher = async () =>
        new Response(
          JSON.stringify({
            pagination: { page: 1, page_size: 100, total_pages: 1, has_more: false },
            data: [
              {
                id: "aa-sonnet-5-5",
                slug: "claude-sonnet-5-5",
                name: "Claude Sonnet 5.5",
                model_creator: { name: "Anthropic" },
                context_window_tokens: 200000,
                evaluations: { artificial_analysis_intelligence_index: 89.0 },
                pricing: { price_1m_input_tokens: 3, price_1m_output_tokens: 15 },
              },
              {
                id: "aa-opus-5-5",
                slug: "claude-opus-5-5",
                name: "Claude Opus 5.5",
                model_creator: { name: "Anthropic" },
                context_window_tokens: 200000,
                evaluations: { artificial_analysis_intelligence_index: 71.0 },
                pricing: { price_1m_input_tokens: 15, price_1m_output_tokens: 75 },
              },
            ],
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );

      await collectOAuthProfile({
        home,
        asOf: AS_OF,
        apiKey: "aa_dummy_key_for_m1_case2",
        runner,
        fetchFn: fetchSonnetHigher,
      });
      updateProviderPolicy({ home, asOf: AS_OF, provider: "claude", mode: "enabled" });

      const res = runTriage(highRiskPr, {
        profile: "standard-web-docker",
        advisorHome: home,
        advisorOffline: true,
        advisorAsOf: AS_OF,
      });
      assert.equal(res.ok, true);
      assert.equal(res.decision.reviewAdvisor.source, "profile");
      assert.equal(res.decision.reviewWorker.agent, "claude");
      assert.equal(res.decision.reviewWorker.model, "claude-opus-5-5");
      assert.equal(res.decision.reviewAdvisor.opusFloorPreserved, true);
      assert.ok(res.decision.reviewAdvisor.warnings.includes("high_risk_opus_floor_preserved"));

      // ③ 프로파일에 Opus가 아예 빠져 Sonnet만 남아 있어도 triage-router 하한 방어가 정적 Opus 유지
      const profilePath = path.join(resolveStateDir({ home }), "profile.json");
      const rawProfile = JSON.parse(readFileSync(profilePath, "utf8"));
      rawProfile.providers.claude.models = ["claude-sonnet-5-5"];
      writeFileSync(profilePath, JSON.stringify(rawProfile, null, 2), "utf8");

      const resNoOpusInProfile = runTriage(highRiskPr, {
        profile: "standard-web-docker",
        advisorHome: home,
        advisorOffline: true,
        advisorAsOf: AS_OF,
      });
      assert.equal(resNoOpusInProfile.decision.reviewWorker.agent, "claude");
      assert.equal(resNoOpusInProfile.decision.reviewWorker.model, "claude-opus-5-5");
      assert.equal(resNoOpusInProfile.decision.reviewAdvisor.opusFloorPreserved, true);
      assert.ok(resNoOpusInProfile.decision.reviewAdvisor.warnings.includes("high_risk_opus_floor_preserved"));

      // ④ 정상 usage_limit + allow3pSonnet: true 호환 호출 시에도 퇴출 Sonnet은 차단되고 allow3pOpus: true 시 무료 3P Opus로 전환
      updateProviderPolicy({ home, asOf: AS_OF, provider: "antigravity", allow3pOpus: false, allow3pSonnet: true, min3pWeekly: 0.05 });
      updateCooldown({
        home,
        asOf: AS_OF,
        provider: "claude",
        action: "set",
        reason: "usage_limit",
        until: "2026-12-12T20:00:00+09:00",
      });
      const resUsageLimitBlockedSonnet = runTriage(highRiskPr, {
        profile: "standard-web-docker",
        advisorHome: home,
        advisorOffline: true,
        advisorAsOf: AS_OF,
      });
      assert.notEqual(resUsageLimitBlockedSonnet.decision.reviewWorker.model, "claude-sonnet-5-5-high");
      assert.equal(resUsageLimitBlockedSonnet.decision.reviewAdvisor.selectedSlot, "fallback");

      updateProviderPolicy({ home, asOf: AS_OF, provider: "antigravity", allow3pOpus: true, allow3pSonnet: true, min3pWeekly: 0.05 });
      const resUsageLimit = runTriage(highRiskPr, {
        profile: "standard-web-docker",
        advisorHome: home,
        advisorOffline: true,
        advisorAsOf: AS_OF,
      });
      assert.equal(resUsageLimit.decision.reviewAdvisor.selectedSlot, "secondary");
      assert.equal(resUsageLimit.decision.reviewWorker.agent, "antigravity");
      assert.equal(resUsageLimit.decision.reviewWorker.model, "claude-opus-5-5-high");
      assert.equal(resUsageLimit.decision.reviewWorker.max3pModel, "claude-opus-5-5-high");
      assert.equal(resUsageLimit.decision.reviewWorker.useG1Credits, false);
      assert.equal(resUsageLimit.decision.secondaryReviewWorker, null);
      assert.equal(resUsageLimit.decision.reviewAdvisor.availableNow, true);
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("mai-6. [m-1·m-2·n-1·n-2] 고위험 billing_error 즉시 중지·전 모델 소진 구조화 필드·authorAgent 추출·예외 레닥션을 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "mai-t6-"));
  try {
    const { home, runner } = setupAdvisorHomeAndRunner(tmp);
    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner });
    // 로컬 claude: enabled + codex: disabled 하위 호환 환경에서 고위험 billing_error 즉시 중지 및 전 모델 소진 검증
    updateProviderPolicy({ home, asOf: AS_OF, provider: "claude", mode: "enabled" });
    updateProviderPolicy({ home, asOf: AS_OF, provider: "codex", mode: "disabled" });

    const highRiskPr = {
      project: "krdn/gon-orca-bots",
      event: "pr_opened",
      files: ["Dockerfile", "docker-compose.yml"],
      authorAgent: "antigravity|gemini-4-carbon-high",
      isCrossRepository: false,
      isExternalAuthor: false,
    };

    // 1) m-1: 고위험 + billing_error -> highRiskSubscriptionErrorHalt & ownerEscalationRequired 명시, Opus 하한·3P 차단
    updateCooldown({
      home,
      asOf: AS_OF,
      provider: "claude",
      action: "set",
      reason: "billing_error",
      until: "2026-12-12T20:00:00+09:00",
    });
    const highRiskBilling = runTriage(highRiskPr, {
      profile: "standard-web-docker",
      advisorHome: home,
      advisorOffline: true,
      advisorAsOf: AS_OF,
    });
    assert.equal(highRiskBilling.decision.reviewAdvisor.source, "profile");
    assert.equal(highRiskBilling.decision.reviewAdvisor.subscriptionErrorBlocked, true);
    assert.equal(highRiskBilling.decision.reviewAdvisor.highRiskSubscriptionErrorHalt, true);
    assert.equal(highRiskBilling.decision.reviewAdvisor.ownerEscalationRequired, true);
    assert.equal(highRiskBilling.decision.reviewAdvisor.availableNow, false);
    assert.equal(highRiskBilling.decision.reviewAdvisor.opusFloorPreserved, true);
    assert.equal(highRiskBilling.decision.reviewWorker.agent, "claude");
    assert.equal(highRiskBilling.decision.reviewWorker.model, "claude-opus-5-5");
    assert.equal(highRiskBilling.decision.secondaryReviewWorker, null);
    assert.ok(highRiskBilling.decision.reviewAdvisor.warnings.includes("high_risk_subscription_error_halt"));

    // 2) m-2: 전 모델 소진(claude billing_error + antigravity cooldown) -> selectedSlot: "none" 구조화 필드
    updateCooldown({
      home,
      asOf: AS_OF,
      provider: "antigravity",
      action: "set",
      reason: "usage_limit",
      until: "2026-12-12T20:00:00+09:00",
    });
    // 고위험 전 모델 소진: Opus 하한 유지 + allReviewersUnavailable/availableNow/ownerEscalationRequired
    const highRiskNone = runTriage(highRiskPr, {
      profile: "standard-web-docker",
      advisorHome: home,
      advisorOffline: true,
      advisorAsOf: AS_OF,
    });
    assert.equal(highRiskNone.decision.reviewAdvisor.selectedSlot, "none");
    assert.equal(highRiskNone.decision.reviewAdvisor.allReviewersUnavailable, true);
    assert.equal(highRiskNone.decision.reviewAdvisor.availableNow, false);
    assert.equal(highRiskNone.decision.reviewAdvisor.ownerEscalationRequired, true);
    assert.equal(highRiskNone.decision.reviewAdvisor.opusFloorPreserved, true);
    assert.equal(highRiskNone.decision.reviewWorker.model, "claude-opus-5-5");

    // 표준 위험 전 모델 소진
    const stdNone = runTriage(
      {
        project: "krdn/gon-orca-bots",
        event: "pr_opened",
        files: ["src/demo.mjs"],
        authorAgent: "antigravity|gemini-4-carbon-high",
        isCrossRepository: false,
        isExternalAuthor: false,
      },
      {
        profile: "standard-web-docker",
        advisorHome: home,
        advisorOffline: true,
        advisorAsOf: AS_OF,
      }
    );
    assert.equal(stdNone.decision.reviewAdvisor.selectedSlot, "none");
    assert.equal(stdNone.decision.reviewAdvisor.allReviewersUnavailable, true);
    assert.equal(stdNone.decision.reviewAdvisor.availableNow, false);
    assert.equal(stdNone.decision.reviewAdvisor.ownerEscalationRequired, true);

    // 3) n-1: decision에 authorAgent 자체 속성이 없는 경우 extractAuthorAgentFromState(inputState).value 정확 추출
    updateCooldown({ home, asOf: AS_OF, provider: "claude", action: "clear" });
    updateCooldown({ home, asOf: AS_OF, provider: "antigravity", action: "clear" });
    const overlaidFromState = applyModelAdvisorReviewOverlay(
      {
        reviewWorker: { agent: "claude", model: "claude-sonnet-5-5", effort: "high" },
        secondaryReviewWorker: null,
        fallbackReviewWorker: null,
      },
      { authorAgent: "claude|claude-opus-5-5" },
      { advisorHome: home, advisorOffline: true, advisorAsOf: AS_OF }
    );
    assert.equal(overlaidFromState.reviewAdvisor.source, "profile");
    assert.equal(overlaidFromState.reviewWorker.agent, "antigravity");
    assert.match(overlaidFromState.reviewWorker.model, /^gemini-/);

    // 4) n-2: 예외 폴백 reason에 민감 키/경로 원문이 노출되지 않음
    const errFallback = applyModelAdvisorReviewOverlay(
      {
        reviewWorker: { agent: "claude", model: "claude-sonnet-5-5", effort: "high" },
      },
      {},
      {
        advisorHome: home,
        advisorOffline: false,
        advisorAsOf: AS_OF,
        advisorRunner: () => {
          throw new Error("failed at /home/gon/.secret/key.json with aa_secret_token_1234567890");
        },
      }
    );
    assert.equal(errFallback.reviewAdvisor.source, "static_fallback");
    assert.equal(errFallback.reviewAdvisor.reason.includes("aa_secret_token_1234567890"), false);
    assert.equal(errFallback.reviewAdvisor.reason.includes("/home/gon/.secret/key.json"), false);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("mai-7. [PR #29 R2 Major-1] 동적 오버레이에서 비금융 대형 Neon XHigh의 동일 서브모델 자가 감사를 방지하고 PR unknown·스푸핑 가드를 보존한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "mai-t7-"));
  try {
    const { home, runner } = setupAdvisorHomeAndRunner(tmp);
    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner });
    updateProviderPolicy({ home, asOf: AS_OF, provider: "codex", mode: "disabled" });

    // 1) 비-PR 사전 작업 트리아지(Author-Agent 미존재, argonDesignAudit === true):
    //    primaryWorker=gemini-4-neon-xhigh가 authorAgent로 전달되어 정상 슬롯에서도 fallbackReviewWorker가 Carbon High로 반전된다.
    const preWorkBase = decideRoute(
      {
        work_stage: { choice: "feature_impl" },
        risk_domain: { choice: "backend_general" },
        touches_hard_gate: { noul: 0.05 },
        needs_argon_design_audit: { noul: 0.9 },
        ci_is_infra_or_flaky: { noul: 0.05 },
      },
      "standard-web-docker"
    );
    const preWorkHealthy = applyModelAdvisorReviewOverlay(
      preWorkBase,
      { work: "비금융 대형 리팩터링 사전 설계" },
      { useModelAdvisor: true, advisorHome: home, advisorOffline: true, advisorAsOf: AS_OF }
    );
    assert.equal(preWorkHealthy.reviewAdvisor.source, "profile");
    assert.equal(preWorkHealthy.reviewAdvisor.selectedSlot, "primary");
    assert.equal(preWorkHealthy.primaryWorker.model, "gemini-4-neon-xhigh");
    assert.equal(preWorkHealthy.reviewWorker.agent, "antigravity");
    assert.equal(preWorkHealthy.reviewWorker.model, "claude-opus-5-5-high");
    assert.equal(preWorkHealthy.fallbackReviewWorker.model, "gemini-4-carbon-high");
    assert.equal(preWorkHealthy.fallbackReviewWorker.effort, "high");
    assert.deepEqual(preWorkHealthy.fallbackReviewWorker.cliArgs, [
      "--model",
      "gemini-4-carbon-high",
      "--effort",
      "high",
    ]);
    assert.equal(preWorkHealthy.fallbackReviewWorker.sameFamilyFallback, true);
    assert.equal(preWorkHealthy.fallbackReviewWorker.requiresTrackAOnFallback, true);
    assert.equal(preWorkHealthy.fallbackReviewWorker.requiresOwnerConfirmationOnFallback, true);

    // 2) pr_opened / pr_pushed에서 Author-Agent 미기재 + 비금융 대형(docs/plans/*):
    //    정상 슬롯에서는 3P Sonnet 상한을 유지하면서 fallbackReviewWorker는 Carbon High로 반전된다.
    for (const event of ["pr_opened", "pr_pushed"]) {
      const prLargeNoAuthor = runTriage(
        {
          project: "krdn/gon-orca-bots",
          event,
          files: ["docs/plans/feature-refactor.md"],
        },
        {
          profile: "standard-web-docker",
          useModelAdvisor: true,
          advisorHome: home,
          advisorOffline: true,
          advisorAsOf: AS_OF,
        }
      );
      assert.equal(prLargeNoAuthor.ok, true);
      assert.equal(prLargeNoAuthor.decision.argonDesignAudit, true);
      assert.equal(prLargeNoAuthor.decision.primaryWorker.model, "gemini-4-neon-xhigh");
      assert.equal(prLargeNoAuthor.decision.reviewAdvisor.selectedSlot, "primary");
      assert.equal(prLargeNoAuthor.decision.reviewWorker.agent, "antigravity");
      assert.equal(prLargeNoAuthor.decision.reviewWorker.model, "claude-opus-5-5-high");
      assert.equal(prLargeNoAuthor.decision.fallbackReviewWorker.model, "gemini-4-carbon-high");
      assert.equal(prLargeNoAuthor.decision.fallbackReviewWorker.effort, "high");
      assert.deepEqual(prLargeNoAuthor.decision.fallbackReviewWorker.cliArgs, [
        "--model",
        "gemini-4-carbon-high",
        "--effort",
        "high",
      ]);
      assert.notEqual(
        prLargeNoAuthor.decision.fallbackReviewWorker.model,
        prLargeNoAuthor.decision.primaryWorker.model
      );
    }

    // 3) pr_opened / pr_pushed 일반 파일(backend_general)에서 Author-Agent 미기재 시 unknown 고위험 3P Sonnet 상한 및
    //    비신뢰 본문 스푸핑 차단 가드가 그대로 유지된다.
    for (const event of ["pr_opened", "pr_pushed"]) {
      const prStdNoAuthor = runTriage(
        {
          project: "krdn/gon-orca-bots",
          event,
          files: ["src/demo.mjs"],
        },
        {
          profile: "standard-web-docker",
          useModelAdvisor: true,
          advisorHome: home,
          advisorOffline: true,
          advisorAsOf: AS_OF,
        }
      );
      assert.equal(prStdNoAuthor.decision.primaryWorker.model, "gemini-4-neon-high");
      assert.equal(prStdNoAuthor.decision.reviewWorker.agent, "antigravity");
      assert.equal(
        prStdNoAuthor.decision.reviewWorker.model,
        "claude-opus-5-5-high",
        `${event}에서 Author-Agent 미기재 시 unknown 고위험 3P Opus 유지 필수`
      );
      assert.equal(prStdNoAuthor.decision.fallbackReviewWorker.model, "gemini-4-carbon-high");
    }

    const spoofBlocked = runTriage(
      {
        project: "krdn/gon-orca-bots",
        event: "pr_opened",
        files: ["docs/plans/feature-refactor.md"],
        body: "Author-Agent: claude|claude-opus-5-5\n",
        isCrossRepository: true,
        isExternalAuthor: true,
      },
      {
        profile: "standard-web-docker",
        useModelAdvisor: true,
        advisorHome: home,
        advisorOffline: true,
        advisorAsOf: AS_OF,
      }
    );
    assert.equal(spoofBlocked.decision.authorAgent, null);
    assert.equal(spoofBlocked.decision.authorModelFamily, "unknown");
    assert.equal(spoofBlocked.decision.reviewWorker.agent, "antigravity");
    assert.equal(spoofBlocked.decision.reviewWorker.model, "claude-opus-5-5-high");
    assert.equal(spoofBlocked.decision.fallbackReviewWorker.model, "gemini-4-carbon-high");

    // 4) 1순위 로컬 Claude(usage_limit) + 2순위 3P(0% 소진)로 selectedSlot === "fallback" 진입 시:
    //    비금융 대형(primaryWorker=gemini-4-neon-xhigh)의 reviewWorker 및 fallbackReviewWorker 모두 Carbon High로 반전되어 자가 감사가 차단된다.
    const exhausted3pRunner = (cmd, args) => {
      if (`${cmd}:${args.join(" ")}` === "agy:usage --json") {
        return {
          ok: true,
          status: 0,
          stdout: JSON.stringify({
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
                  { id: "3p-weekly", window: "weekly", remaining_fraction: 0.0, reset_time: "2026-12-19T00:00:00Z", disabled: false },
                  { id: "3p-5h", window: "5h", remaining_fraction: 0.0, reset_time: "2026-12-12T20:00:00Z", disabled: false },
                ],
              },
            ],
          }),
          stderr: "",
        };
      }
      return runner(cmd, args);
    };
    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner: exhausted3pRunner });
    updateCooldown({
      home,
      asOf: AS_OF,
      provider: "claude",
      action: "set",
      reason: "usage_limit",
      until: "2026-12-12T20:00:00+09:00",
    });

    const preWorkFallback = applyModelAdvisorReviewOverlay(
      preWorkBase,
      { work: "비금융 대형 리팩터링 폴백 진입" },
      { useModelAdvisor: true, advisorHome: home, advisorOffline: true, advisorAsOf: AS_OF }
    );
    const prLargeFallback = runTriage(
      {
        project: "krdn/gon-orca-bots",
        event: "pr_opened",
        files: ["docs/plans/feature-refactor.md"],
      },
      {
        profile: "standard-web-docker",
        useModelAdvisor: true,
        advisorHome: home,
        advisorOffline: true,
        advisorAsOf: AS_OF,
      }
    );
    for (const [label, dec] of [
      ["preWorkFallback", preWorkFallback],
      ["prLargeFallback", prLargeFallback.decision],
    ]) {
      assert.equal(dec.primaryWorker.model, "gemini-4-neon-xhigh", `${label}: primaryWorker Neon XHigh`);
      assert.equal(dec.reviewAdvisor.selectedSlot, "fallback", `${label}: fallback 슬롯 진입`);
      assert.equal(dec.reviewWorker.agent, "antigravity", `${label}: fallback reviewWorker agent`);
      assert.equal(dec.reviewWorker.model, "gemini-4-carbon-high", `${label}: reviewWorker Carbon High 반전 필수`);
      assert.equal(dec.reviewWorker.effort, "high", `${label}: reviewWorker effort high`);
      assert.deepEqual(dec.reviewWorker.cliArgs, ["--model", "gemini-4-carbon-high", "--effort", "high"]);
      assert.equal(dec.reviewWorker.sameFamilyFallback, true);
      assert.equal(dec.reviewWorker.requiresTrackAOnFallback, true);
      assert.equal(dec.reviewWorker.requiresOwnerConfirmationOnFallback, true);
      assert.equal(dec.secondaryReviewWorker, null);
      assert.equal(dec.fallbackReviewWorker.model, "gemini-4-carbon-high", `${label}: fallbackReviewWorker Carbon High 반전 필수`);
      assert.deepEqual(dec.fallbackReviewWorker.cliArgs, ["--model", "gemini-4-carbon-high", "--effort", "high"]);
      assert.notEqual(dec.reviewWorker.model, dec.primaryWorker.model);
      assert.notEqual(dec.fallbackReviewWorker.model, dec.primaryWorker.model);
    }

    // 5) 대칭 검증: 고위험 Carbon High 경계에서 selectedSlot === "fallback" 진입 시 Neon XHigh 반전 유지
    const highRiskFallback = runTriage(
      {
        project: "krdn/gon-orca-bots",
        event: "pr_opened",
        files: ["migrations/20261213_init.sql"],
      },
      {
        profile: "standard-web-docker",
        useModelAdvisor: true,
        advisorHome: home,
        advisorOffline: true,
        advisorAsOf: AS_OF,
      }
    );
    assert.equal(highRiskFallback.decision.primaryWorker.model, "gemini-4-carbon-high");
    assert.equal(highRiskFallback.decision.reviewAdvisor.selectedSlot, "fallback");
    assert.equal(highRiskFallback.decision.reviewWorker.model, "gemini-4-neon-xhigh");
    assert.equal(highRiskFallback.decision.reviewWorker.effort, "xhigh");
    assert.deepEqual(highRiskFallback.decision.reviewWorker.cliArgs, [
      "--model",
      "gemini-4-neon-xhigh",
    ]);
    assert.equal(highRiskFallback.decision.reviewWorker.cliArgs.includes("--effort"), false);
    assert.equal(highRiskFallback.decision.fallbackReviewWorker.model, "gemini-4-neon-xhigh");
    assert.deepEqual(highRiskFallback.decision.fallbackReviewWorker.cliArgs, [
      "--model",
      "gemini-4-neon-xhigh",
    ]);

    // 6) [PR #29 R2 Minor-1] <agent>| 접두 레거시 Carbon Orchestrator 작성자("antigravity|gemini-pro-orchestrator") 정규화:
    //    backend_general(primaryWorker=gemini-4-neon-high)이라도 실제 작성자가 Carbon이므로 일반 폴백이 Neon High(동일 Carbon 회피)를 유지한다.
    const legacyCarbonAuthorFallback = runTriage(
      {
        project: "krdn/gon-orca-bots",
        event: "pr_opened",
        files: ["src/demo.mjs"],
        authorAgent: "antigravity|gemini-pro-orchestrator",
        isCrossRepository: false,
        isExternalAuthor: false,
      },
      {
        profile: "standard-web-docker",
        useModelAdvisor: true,
        advisorHome: home,
        advisorOffline: true,
        advisorAsOf: AS_OF,
      }
    );
    assert.equal(legacyCarbonAuthorFallback.decision.primaryWorker.model, "gemini-4-neon-high");
    assert.equal(legacyCarbonAuthorFallback.decision.reviewAdvisor.selectedSlot, "fallback");
    assert.equal(legacyCarbonAuthorFallback.decision.reviewWorker.model, "gemini-4-neon-xhigh");
    assert.equal(legacyCarbonAuthorFallback.decision.reviewWorker.effort, "xhigh");
    assert.deepEqual(legacyCarbonAuthorFallback.decision.reviewWorker.cliArgs, [
      "--model",
      "gemini-4-neon-xhigh",
    ]);
    assert.equal(legacyCarbonAuthorFallback.decision.fallbackReviewWorker.model, "gemini-4-neon-xhigh");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("mai-8. [신규 회귀] 기본 정책(claude: disabled, codex: emergency_only) 오버레이에서 3P Sonnet → 3P 소진 시 Codex gpt-6.2-sol 승격 → 양쪽 소진 시 반전 Gemini를 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "mai-t8-"));
  try {
    const { home, runner } = setupAdvisorHomeAndRunner(tmp);
    const sessDir8 = path.join(home, ".codex/sessions/2026/12/12");
    mkdirSync(sessDir8, { recursive: true });
    writeFileSync(
      path.join(sessDir8, "rollout-plus.jsonl"),
      `${JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            plan_type: "plus",
            primary: { used_percent: 15, window_minutes: 300, resets_at: 1800000000 },
            secondary: { used_percent: 20, window_minutes: 10080, resets_at: 1800500000 },
          },
        },
      })}\n`,
      "utf8"
    );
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

    const highRiskPr = {
      project: "krdn/gon-orca-bots",
      event: "pr_opened",
      files: ["migrations/20261214_add_index.sql"],
      authorAgent: "antigravity|gemini-4-carbon-high",
      isCrossRepository: false,
      isExternalAuthor: false,
    };

    // 1) 정상 상태: 1순위 3P Sonnet, 2순위 Codex gpt-6.2-sol(medium), 3순위 Neon XHigh
    const step1 = runTriage(highRiskPr, {
      profile: "standard-web-docker",
      advisorHome: home,
      advisorOffline: true,
      advisorAsOf: AS_OF,
    });
    assert.equal(step1.decision.reviewAdvisor.selectedSlot, "primary");
    assert.equal(step1.decision.reviewWorker.agent, "antigravity");
    assert.equal(step1.decision.reviewWorker.model, "claude-opus-5-5-high");
    assert.equal(step1.decision.secondaryReviewWorker.agent, "codex");
    assert.equal(step1.decision.secondaryReviewWorker.model, "gpt-6.2-sol");
    assert.equal(step1.decision.secondaryReviewWorker.effort, "medium");
    assert.equal(step1.decision.fallbackReviewWorker.model, "gemini-4-neon-xhigh");
    assert.equal(step1.decision.fallbackReviewWorker.sameFamilyFallback, true);

    // 2) 3P 소진: reviewWorker가 codex/gpt-6.2-sol로 승격되고 secondaryReviewWorker는 null, fallback은 유지
    const exhausted3pRunner = (cmd, args) => {
      if (`${cmd}:${args.join(" ")}` === "agy:usage --json") {
        return {
          ok: true,
          status: 0,
          stdout: JSON.stringify({
            groups: [
              {
                id: "gemini",
                buckets: [
                  { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.8, reset_time: "2026-12-19T00:00:00Z", disabled: false },
                  { id: "gemini-5h", window: "5h", remaining_fraction: 0.8, reset_time: "2026-12-12T20:00:00Z", disabled: false },
                ],
              },
              {
                id: "claude-and-gpt",
                buckets: [
                  { id: "3p-weekly", window: "weekly", remaining_fraction: 0.02, reset_time: "2026-12-19T00:00:00Z", disabled: false },
                  { id: "3p-5h", window: "5h", remaining_fraction: 0.0, reset_time: "2026-12-12T20:00:00Z", disabled: false },
                ],
              },
            ],
          }),
          stderr: "",
        };
      }
      return runner(cmd, args);
    };
    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner: exhausted3pRunner });
    const step2 = runTriage(highRiskPr, {
      profile: "standard-web-docker",
      advisorHome: home,
      advisorOffline: true,
      advisorAsOf: AS_OF,
    });
    assert.equal(step2.decision.reviewAdvisor.selectedSlot, "secondary");
    assert.equal(step2.decision.reviewWorker.agent, "codex");
    assert.equal(step2.decision.reviewWorker.model, "gpt-6.2-sol");
    assert.equal(step2.decision.reviewWorker.effort, "medium");
    assert.equal(step2.decision.secondaryReviewWorker, null);
    assert.equal(step2.decision.fallbackReviewWorker.model, "gemini-4-neon-xhigh");
    assert.equal(step2.decision.reviewAdvisor.sameFamilyFallback, false);

    // 3) 3P + Codex 모두 소진: 3순위 Gemini 4 Neon XHigh 반전 폴백 + 소유자 확인 가드
    updateCooldown({
      home,
      asOf: AS_OF,
      provider: "codex",
      action: "set",
      reason: "usage_limit",
      until: "2026-12-12T22:00:00+09:00",
    });
    const step3 = runTriage(highRiskPr, {
      profile: "standard-web-docker",
      advisorHome: home,
      advisorOffline: true,
      advisorAsOf: AS_OF,
    });
    assert.equal(step3.decision.reviewAdvisor.selectedSlot, "fallback");
    assert.equal(step3.decision.reviewWorker.agent, "antigravity");
    assert.equal(step3.decision.reviewWorker.model, "gemini-4-neon-xhigh");
    assert.equal(step3.decision.reviewWorker.sameFamilyFallback, true);
    assert.equal(step3.decision.reviewWorker.requiresTrackAOnFallback, true);
    assert.equal(step3.decision.secondaryReviewWorker, null);
    assert.equal(step3.decision.reviewAdvisor.ownerEscalationRequired, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("mai-9. [PR #30 R1 M1 회귀] exclusiveLockKey: null 프로파일의 security_infra_db 고위험 PR은 applyModelAdvisorReviewOverlay에서 quality_first·고위험 폴백을 유지하고 Claude/Codex 작성물은 gemini-4-carbon-high로 반전한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "mai-t9-"));
  try {
    const { home, runner } = setupAdvisorHomeAndRunner(tmp);
    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner });

    const locklessProfile = {
      project: "lockless-minimal",
      criticalDomainKey: "security_infra_db",
      exclusiveLockKey: null,
      bots: {
        orchestrator: "bot:dev-orchestrator",
        core: "bot:dev-core",
        ui: "bot:dev-core",
        reviewer: "bot:dev-reviewer",
        ops: "bot:dev-core",
      },
      pathRules: {
        critical: [/^security\//i, /^migrations\//i],
        ui: [/^web\//i],
        docsOnly: [/^docs\//i],
      },
    };

    // 1) Gemini 작성 lockless security_infra_db PR (argonDesignAudit: false)
    //    -> applyModelAdvisorReviewOverlay가 riskMode === "quality_first"와 고위험 폴백(gemini-4-neon-xhigh)을 유지한다.
    const gemCriticalPr = runTriage(
      {
        event: "pr_opened",
        project: "lockless-minimal",
        authorAgent: "antigravity|gemini-4-carbon-high",
        files: ["security/auth-policy.ts"],
      },
      {
        profile: locklessProfile,
        advisorHome: home,
        advisorOffline: true,
        advisorAsOf: AS_OF,
      }
    );
    assert.equal(gemCriticalPr.decision.isCriticalDomain, true);
    assert.equal(gemCriticalPr.decision.exclusiveResourceLock, false);
    assert.equal(gemCriticalPr.decision.argonDesignAudit, false);
    assert.equal(gemCriticalPr.decision.reviewAdvisor.source, "profile");
    assert.equal(gemCriticalPr.decision.reviewAdvisor.benchmarkSource?.riskMode, "quality_first");
    assert.equal(gemCriticalPr.decision.reviewWorker.model, "claude-opus-5-5-high");
    assert.equal(gemCriticalPr.decision.fallbackReviewWorker?.model, "gemini-4-neon-xhigh");

    // 2) Claude / Codex 작성 lockless security_infra_db PR (argonDesignAudit: false)
    //    -> applyAuthorAgentCrossReview & applyModelAdvisorReviewOverlay 모두 gemini-4-carbon-high 고위험 반전 감사 유지
    for (const authorAgent of ["claude|claude-sonnet-5-5", "codex|gpt-6.2-sol"]) {
      const crossRes = runTriage(
        {
          event: "pr_opened",
          project: "lockless-minimal",
          authorAgent,
          files: ["security/auth-policy.ts"],
        },
        {
          profile: locklessProfile,
          advisorHome: home,
          advisorOffline: true,
          advisorAsOf: AS_OF,
        }
      );
      assert.equal(crossRes.decision.isCriticalDomain, true);
      assert.equal(crossRes.decision.exclusiveResourceLock, false);
      assert.equal(crossRes.decision.argonDesignAudit, false);
      assert.equal(crossRes.decision.reviewAdvisor.benchmarkSource?.riskMode, "quality_first");
      assert.equal(
        crossRes.decision.reviewWorker.model,
        "gemini-4-carbon-high",
        `lockless 고위험 ${authorAgent} PR은 gemini-4-carbon-high 반전 감사 필수`
      );
    }
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("mai-10. [Gemini Helium 1-A E2E 회귀] 3p-weekly <= 5% 긴급 경계(고위험 Sol 근거 인용 vs 일반 PR 미배정) 및 3P·Sol 동시 불가 시 Fail-Closed 자동 승인 보류를 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "mai-t10-helium-"));
  try {
    const { home, runner } = setupAdvisorHomeAndRunner(tmp);
    const sessDir10 = path.join(home, ".codex/sessions/2026/12/12");
    mkdirSync(sessDir10, { recursive: true });
    writeFileSync(
      path.join(sessDir10, "rollout-plus.jsonl"),
      `${JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            plan_type: "plus",
            primary: { used_percent: 15, window_minutes: 300, resets_at: 1800000000 },
            secondary: { used_percent: 20, window_minutes: 10080, resets_at: 1800500000 },
          },
        },
      })}\n`,
      "utf8"
    );
    const depleted3pRunner = (cmd, args) => {
      if (`${cmd}:${args.join(" ")}` === "agy:usage --json") {
        return {
          ok: true,
          status: 0,
          stdout: JSON.stringify({
            groups: [
              {
                id: "gemini",
                buckets: [
                  { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.85, reset_time: "2026-12-19T00:00:00Z", disabled: false },
                  { id: "gemini-5h", window: "5h", remaining_fraction: 0.85, reset_time: "2026-12-12T20:00:00Z", disabled: false },
                ],
              },
              {
                id: "claude-and-gpt",
                buckets: [
                  { id: "3p-weekly", window: "weekly", remaining_fraction: 0.05, reset_time: "2026-12-19T00:00:00Z", disabled: false },
                  { id: "3p-5h", window: "5h", remaining_fraction: 0.0, reset_time: "2026-12-12T20:00:00Z", disabled: false },
                ],
              },
            ],
          }),
          stderr: "",
        };
      }
      return runner(cmd, args);
    };
    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner: depleted3pRunner });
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

    // 1) 고위험 보안/DB PR + gemini-helium-high 작성 + 3p-weekly <= 5% -> codex/gpt-6.2-sol 승격 + 근거 인용 가드
    const highRiskHeliumPr = runTriage(
      {
        project: "krdn/gon-orca-bots",
        event: "pr_opened",
        files: ["migrations/20261221_helium_guard.sql"],
        authorAgent: "antigravity|gemini-helium-high",
        isCrossRepository: false,
        isExternalAuthor: false,
      },
      {
        profile: "standard-web-docker",
        advisorHome: home,
        advisorOffline: true,
        advisorAsOf: AS_OF,
      }
    );
    assert.equal(highRiskHeliumPr.decision.authorModelFamily, "google");
    assert.equal(highRiskHeliumPr.decision.reviewWorker.agent, "codex");
    assert.equal(highRiskHeliumPr.decision.reviewWorker.model, "gpt-6.2-sol");
    assert.equal(highRiskHeliumPr.decision.reviewWorker.effort, "medium");
    assert.equal(highRiskHeliumPr.decision.reviewWorker.requiresEvidenceCitation, true);
    assert.equal(highRiskHeliumPr.decision.reviewAdvisor.requiresEvidenceCitation, true);
    assert.equal(highRiskHeliumPr.decision.reviewAdvisor.evidenceCitationGuard?.nonHallucinationBaselinePct, 38.9);
    assert.equal(highRiskHeliumPr.decision.reviewAdvisor.failClosed, false);

    // 2) 일반(standard) PR + 3p-weekly <= 5% -> codex 비상 슬롯 미배정 (동일 가문 반전 + 소유자 확인 가드)
    const stdHeliumPr = runTriage(
      {
        project: "krdn/gon-orca-bots",
        event: "pr_opened",
        files: ["src/triage-router.mjs"],
        authorAgent: "antigravity|gemini-helium-high",
        isCrossRepository: false,
        isExternalAuthor: false,
      },
      {
        profile: "standard-web-docker",
        advisorHome: home,
        advisorOffline: true,
        advisorAsOf: AS_OF,
      }
    );
    assert.notEqual(stdHeliumPr.decision.reviewWorker.agent, "codex");
    // Phase 1 SSOT Tier 3: Carbon 작성자 외 모든 3순위 교체는 gemini-4-carbon-high
    assert.equal(stdHeliumPr.decision.reviewWorker.model, "gemini-4-carbon-high");
    assert.equal(stdHeliumPr.decision.reviewWorker.sameFamilyFallback, true);
    assert.equal(stdHeliumPr.decision.reviewWorker.requiresTrackAOnFallback, true);
    assert.equal(stdHeliumPr.decision.reviewWorker.requiresOwnerConfirmationOnFallback, true);

    // 3) 고위험 PR에서 3P와 Sol 모두 불가 -> Fail-Closed 자동 승인 보류(requiresUserApproval: true, failClosed: true)
    updateCooldown({
      home,
      asOf: AS_OF,
      provider: "codex",
      action: "set",
      reason: "usage_limit",
      until: "2026-12-12T22:00:00+09:00",
    });
    const highFailClosedPr = runTriage(
      {
        project: "krdn/gon-orca-bots",
        event: "pr_opened",
        files: ["migrations/20261221_helium_guard.sql"],
        authorAgent: "antigravity|gemini-helium-high",
        isCrossRepository: false,
        isExternalAuthor: false,
      },
      {
        profile: "standard-web-docker",
        advisorHome: home,
        advisorOffline: true,
        advisorAsOf: AS_OF,
      }
    );
    assert.equal(highFailClosedPr.decision.failClosed, true);
    assert.equal(
      highFailClosedPr.decision.failClosedReason,
      "independent_cross_family_unavailable_fail_closed"
    );
    assert.equal(highFailClosedPr.decision.requiresUserApproval, true);
    assert.equal(highFailClosedPr.decision.reviewAdvisor.failClosed, true);
    assert.equal(highFailClosedPr.decision.reviewAdvisor.autoApproveBlocked, true);
    assert.equal(highFailClosedPr.decision.reviewAdvisor.ownerEscalationRequired, true);
    assert.equal(highFailClosedPr.decision.reviewWorker.model, "gemini-4-carbon-high");
    assert.equal(highFailClosedPr.decision.reviewWorker.sameFamilyFallback, true);
    assert.equal(highFailClosedPr.decision.reviewWorker.requiresTrackAOnFallback, true);
    assert.equal(highFailClosedPr.decision.reviewWorker.requiresOwnerConfirmationOnFallback, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("mai-11. [Phase 1 SSOT 기본 정책 E2E] Codex Plus/Pro gpt-6.3-astra high → 3P Opus(useG1Credits:false) → Carbon/Neon 반전 오버레이를 검증한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "mai-t11-p1-"));
  try {
    const { home, runner } = setupAdvisorHomeAndRunner(tmp);
    const sessDir = path.join(home, ".codex/sessions/2026/12/12");
    mkdirSync(sessDir, { recursive: true });
    writeFileSync(
      path.join(sessDir, "rollout-plus.jsonl"),
      `${JSON.stringify({
        type: "event_msg",
        payload: {
          type: "token_count",
          rate_limits: {
            limit_id: "codex",
            plan_type: "plus",
            primary: { used_percent: 15, window_minutes: 300, resets_at: 1800000000 },
            secondary: { used_percent: 20, window_minutes: 10080, resets_at: 1800500000 },
          },
        },
      })}\n`,
      "utf8"
    );
    await collectOAuthProfile({ home, asOf: AS_OF, skipBenchmarks: true, runner });

    const pr = {
      project: "krdn/ai-dev-atlas",
      event: "pr_opened",
      files: ["migrations/20261226_p1.sql"],
      authorAgent: "antigravity|gemini-4-neon-xhigh",
      isCrossRepository: false,
      isExternalAuthor: false,
    };

    // 1) Tier 1: Codex Plus gpt-6.3-astra high, Tier 2: 무료 3P Opus (useG1Credits: false)
    const t1 = runTriage(pr, {
      profile: "standard-web-docker",
      advisorHome: home,
      advisorOffline: true,
      advisorAsOf: AS_OF,
    });
    assert.equal(t1.decision.reviewAdvisor.selectedSlot, "primary");
    assert.equal(t1.decision.reviewWorker.agent, "codex");
    assert.equal(t1.decision.reviewWorker.model, "gpt-6.3-astra");
    assert.equal(t1.decision.reviewWorker.effort, "high");
    assert.equal(t1.decision.secondaryReviewWorker.agent, "antigravity");
    assert.equal(t1.decision.secondaryReviewWorker.model, "claude-opus-5-5-high");
    assert.equal(t1.decision.secondaryReviewWorker.useG1Credits, false);
    assert.ok(t1.decision.secondaryReviewWorker.cliArgs.includes('{"useG1Credits":false}'));

    // 2) Codex 쿨다운 -> Tier 2 무료 3P Opus 승격 (useG1Credits: false 강제)
    updateCooldown({
      home,
      asOf: AS_OF,
      provider: "codex",
      action: "set",
      reason: "usage_limit",
      until: "2026-12-12T22:00:00+09:00",
    });
    const t2 = runTriage(pr, {
      profile: "standard-web-docker",
      advisorHome: home,
      advisorOffline: true,
      advisorAsOf: AS_OF,
    });
    assert.equal(t2.decision.reviewAdvisor.selectedSlot, "secondary");
    assert.equal(t2.decision.reviewWorker.agent, "antigravity");
    assert.equal(t2.decision.reviewWorker.model, "claude-opus-5-5-high");
    assert.equal(t2.decision.reviewWorker.useG1Credits, false);
    assert.ok(t2.decision.reviewWorker.cliArgs.includes('{"useG1Credits":false}'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
