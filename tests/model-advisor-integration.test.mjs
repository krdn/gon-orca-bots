import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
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

    const stdPrState = {
      project: "krdn/gon-orca-bots",
      event: "pr_opened",
      files: ["src/demo.mjs"],
      authorAgent: "antigravity|gemini-4-carbon-high",
      isCrossRepository: false,
      isExternalAuthor: false,
    };

    // 1) 정상 상태: 로컬 Claude 1순위 + timeoutMs 600000 + 3P secondary + 동일 가문 fallback 가드 보존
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
    assert.equal(healthy.decision.secondaryReviewWorker.model, "claude-sonnet-5-5-high");
    assert.equal(healthy.decision.secondaryReviewWorker.max3pModel, "claude-sonnet-5-5-high");
    assert.equal(healthy.decision.secondaryReviewWorker.blockOnSubscriptionError, true);
    assert.equal(healthy.decision.fallbackReviewWorker.sameFamilyFallback, true);
    assert.equal(healthy.decision.fallbackReviewWorker.requiresTrackAOnFallback, true);
    assert.equal(healthy.decision.fallbackReviewWorker.requiresOwnerConfirmationOnFallback, true);

    // 2) usage_limit 쿨다운 -> 2순위 3P Sonnet으로 자동 전환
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
    assert.equal(onUsageLimit.decision.reviewWorker.model, "claude-sonnet-5-5-high");
    assert.equal(onUsageLimit.decision.reviewWorker.max3pModel, "claude-sonnet-5-5-high");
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

    // 4) codex 정책 해금(enabled) -> billing_error 상태에서도 이종 가문 codex로 전환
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
    assert.equal(withCodex.decision.reviewWorker.model, "gpt-5.4");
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
    assert.equal(spoofRes.decision.reviewWorker.agent, "claude");
    assert.equal(spoofRes.decision.reviewWorker.model, "claude-opus-5-5");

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
