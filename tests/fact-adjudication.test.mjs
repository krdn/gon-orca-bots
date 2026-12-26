import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { main as auditDispatchMain } from "../src/audit-dispatch.mjs";
import {
  FACT_ADJUDICATION_DECISION_SCHEMA,
  FACT_ADJUDICATION_PACKET_SCHEMA,
  FACT_ADJUDICATION_RESULT_SCHEMA,
  applyFactAdjudicationDecision,
  collectFactAdjudicationEvidence,
  evaluateFactAdjudicationEligibility,
  extractLockfileDefinitions,
  isSensitiveRepoPath,
  main as factCliMain,
  prepareFactAdjudication,
  runFactAdjudication,
  verifyFactAdjudicationResult,
} from "../src/fact-adjudication.mjs";
import { DEFAULT_MODEL_POLICY } from "../src/model-advisor.mjs";

const AS_OF_MS = Date.parse("2026-12-26T15:00:00+09:00");
const FUTURE_RESET = "2027-01-01T00:00:00Z";
const PAST_RESET = "2026-12-25T00:00:00Z";

function initGitRepo(dir) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@localhost"], { cwd: dir });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: dir });
}

function commitAll(dir, msg) {
  execFileSync("git", ["add", "-A"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", msg], { cwd: dir });
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: dir, encoding: "utf8" }).trim();
}

function goodGeminiQuota(weeklyFraction = 0.75, fiveHourFraction = 0.65) {
  return {
    weeklyFraction,
    fiveHourFraction,
    weeklyResetTime: FUTURE_RESET,
    fiveHourResetTime: FUTURE_RESET,
    oauthEligible: true,
    cooldownActive: false,
    sourceError: false,
  };
}

test("fa-1. Astra Blocker API/버전 모순 분쟁 시 고정 headRefOid의 인용 소스·락파일만 비교해 CLAIM_REFUTED로 watch-pr 시도 소모 없이 기각한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fa-1-"));
  try {
    initGitRepo(tmpDir);
    mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    writeFileSync(
      path.join(tmpDir, "src/http-client.mjs"),
      [
        'import { fetch } from "undici";',
        "export async function probeHealth(url) {",
        "  const res = await fetch(url, { signal: AbortSignal.timeout(3000) });",
        "  return res.ok;",
        "}",
        "",
      ].join("\n"),
      "utf8"
    );
    writeFileSync(path.join(tmpDir, "src/unrelated.mjs"), "export const SECRET_OTHER = 123;\n", "utf8");
    writeFileSync(
      path.join(tmpDir, "package.json"),
      JSON.stringify({ name: "demo", engines: { node: ">=20.0.0" }, dependencies: { undici: "^6.21.0" } }, null, 2),
      "utf8"
    );
    writeFileSync(
      path.join(tmpDir, "package-lock.json"),
      JSON.stringify(
        {
          name: "demo",
          lockfileVersion: 3,
          packages: {
            "": { name: "demo", dependencies: { undici: "^6.21.0" } },
            "node_modules/undici": { version: "6.21.1" },
          },
        },
        null,
        2
      ),
      "utf8"
    );
    const headRefOid = commitAll(tmpDir, "feat: add http probe");

    // 워킹트리에 미커밋 변조를 만들어도 headRefOid 고정 blob만 읽어야 함(TOCTOU 방어)
    writeFileSync(path.join(tmpDir, "src/http-client.mjs"), "// DIRTY_UNCOMMITTED_EDIT\n", "utf8");

    let capturedPrompt = "";
    let runnerCalls = 0;
    const result = await runFactAdjudication(
      {
        repo: "krdn/gon-orca-bots",
        headRefOid,
        disputeId: "F-ASTRA-1",
        reviewerModel: "gpt-6.3-astra",
        finding: {
          id: "F-ASTRA-1",
          severity: "Blocker",
          claimSummary: "undici v5는 fetch export가 없으며 AbortSignal.timeout은 Node 22 전용이라 런타임 크래시가 발생한다.",
          fileLine: "src/http-client.mjs:1",
        },
        implementationRebuttal: {
          category: "api_version_contradiction",
          reason: "package-lock.json에 undici 6.21.1이 고정되어 있고 package.json engines.node >=20.0.0이므로 둘 다 존재한다.",
          citedSourceFiles: ["src/http-client.mjs"],
          citedLockfiles: ["package.json", "package-lock.json"],
          targetPackages: ["undici", "node"],
        },
        antigravityGemini: goodGeminiQuota(0.8, 0.7),
        watchPrState: { attemptsUsed: 0, maxAttempts: 3 },
      },
      {
        worktreePath: tmpDir,
        asOfMs: AS_OF_MS,
        judgeRunner: async (packet) => {
          runnerCalls += 1;
          capturedPrompt = packet.prompt;
          const srcEv = packet.evidence.sourceEvidence[0];
          const lockEv = packet.evidence.lockfileEvidence.find((f) => f.path === "package-lock.json");
          return {
            schema: FACT_ADJUDICATION_RESULT_SCHEMA,
            judgeModel: packet.dispatch.model,
            headRefOid: packet.headRefOid,
            disputeId: packet.disputeId,
            verdict: "CLAIM_REFUTED",
            contradictionFound: true,
            evidenceRefs: [
              { path: srcEv.path, lineStart: 1, lineEnd: 3, sha256: srcEv.sha256 },
              { path: lockEv.path, lineStart: 1, lineEnd: 8, sha256: lockEv.sha256 },
            ],
            rationale: "package-lock.json이 undici 6.21.1을 고정하고 있어 Astra의 v5 부재 주장은 사실과 모순됩니다.",
          };
        },
      }
    );

    assert.equal(result.ok, true);
    assert.equal(runnerCalls, 1);
    assert.equal(result.judgeCalls, 1);
    assert.equal(result.prepared.schema, FACT_ADJUDICATION_PACKET_SCHEMA);
    assert.equal(result.prepared.dispatch.model, DEFAULT_MODEL_POLICY.antiHallucinationGuards.carbonMediumFactJudge.model);
    assert.deepEqual(result.prepared.dispatch.cliArgs, [
      "--agent",
      "antigravity",
      "--model",
      "gemini-4-carbon-medium",
      "--effort",
      "medium",
      "--timeout-ms",
      "600000",
    ]);
    assert.deepEqual(result.prepared.dispatch.botSetCliArgs, [
      "--agent",
      "antigravity",
      "--model",
      "gemini-4-carbon",
      "--effort",
      "medium",
    ]);
    // 인용된 소스·락파일만 포함하고 미인용 파일·미커밋 워킹트리 변조는 완전 배제됨
    assert.deepEqual(result.prepared.scope.allowedPaths, ["package-lock.json", "package.json", "src/http-client.mjs"]);
    assert.equal(capturedPrompt.includes("SECRET_OTHER"), false);
    assert.equal(capturedPrompt.includes("DIRTY_UNCOMMITTED_EDIT"), false);
    assert.equal(capturedPrompt.includes("AbortSignal.timeout"), true);

    // watch-pr 수정 시도 0회 소모 및 환각 블로커 기각 검증
    assert.equal(result.decision.schema, FACT_ADJUDICATION_DECISION_SCHEMA);
    assert.equal(result.decision.verdict, "CLAIM_REFUTED");
    assert.equal(result.decision.decidedBeforeWatchPrFix, true);
    assert.equal(result.decision.consumeWatchPrFixAttempt, false);
    assert.equal(result.decision.watchPrRetryDelta, 0);
    assert.equal(result.decision.attemptsUsedBefore, 0);
    assert.equal(result.decision.attemptsUsedAfter, 0);
    assert.equal(result.decision.watchPrAction, "DISMISS_DISPUTED_CLAIM");
    assert.equal(result.decision.resultingSeverity, "UNVERIFIED_NIT");
    assert.equal(result.decision.blocking, false);
    assert.equal(result.decision.dismissedAsHallucination, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("fa-2. Opus Major Rust Cargo.toml/Cargo.lock 분쟁에서 CLAIM_VALID(수정 진입 허가)와 INCONCLUSIVE(Fail-Closed 에스컬레이션)를 구분한다", async () => {
  const oid = "a".repeat(40);
  const snapshots = {
    "crates/api/src/router.rs": "use axum::Router;\npub fn routes() -> Router { Router::new() }\n",
    "Cargo.toml": '[dependencies]\naxum = "0.7.9"\nsqlx = { version = "0.8.2", features = ["sqlite"] }\n',
    "Cargo.lock": '[[package]]\nname = "axum"\nversion = "0.7.9"\n\n[[package]]\nname = "sqlx"\nversion = "0.8.2"\n',
    "crates/api/src/unrelated.rs": "// MUST_NOT_APPEAR\n",
  };

  const baseReq = {
    repo: "krdn/gon-stock03",
    headRefOid: oid,
    disputeId: "F-OPUS-2",
    reviewerModel: "claude-opus-5-5-high",
    finding: {
      id: "F-OPUS-2",
      severity: "Major",
      claimSummary: "axum 0.7에서는 path wildcard 문법이 0.8과 달라 라우트 등록이 패닉한다.",
    },
    implementationRebuttal: {
      category: "version_contradiction",
      reason: "Cargo.lock에 axum 0.8이 잠겨 있다고 주장했으나 실제 버전을 대조 요청한다.",
      citedSourceFiles: ["crates/api/src/router.rs"],
      citedLockfiles: ["Cargo.toml", "Cargo.lock"],
      targetPackages: ["axum"],
    },
    antigravityGemini: goodGeminiQuota(0.3, 0.25), // Yellow 구간에서도 fact_judge는 Carbon-Medium 허용
  };

  // 1) CLAIM_VALID -> blocking 유지 + watch-pr 수정 진입 허가
  const validRes = await runFactAdjudication(
    { ...baseReq, watchPrState: { attemptsUsed: 1, maxAttempts: 3 } },
    {
      evidenceSnapshots: snapshots,
      asOfMs: AS_OF_MS,
      judgeRunner: (packet) => {
        const src = packet.evidence.sourceEvidence[0];
        const lock = packet.evidence.lockfileEvidence.find((f) => f.path === "Cargo.lock");
        assert.equal(packet.prompt.includes("MUST_NOT_APPEAR"), false);
        assert.equal(lock.definitions[0].name, "axum");
        assert.equal(lock.definitions[0].version, "0.7.9");
        return {
          judgeModel: packet.dispatch.model,
          headRefOid: oid,
          disputeId: "F-OPUS-2",
          verdict: "CLAIM_VALID",
          contradictionFound: false,
          evidenceRefs: [
            { path: src.path, lineStart: 1, lineEnd: 2, sha256: src.sha256 },
            { path: lock.path, lineStart: 1, lineEnd: 3, sha256: lock.sha256 },
          ],
          rationale: "Cargo.lock에 실제로 axum 0.7.9가 고정되어 있어 리뷰어 지적이 사실입니다.",
        };
      },
    }
  );
  assert.equal(validRes.ok, true);
  assert.equal(validRes.prepared.antigravityTier, "yellow");
  assert.equal(validRes.decision.verdict, "CLAIM_VALID");
  assert.equal(validRes.decision.blocking, true);
  assert.equal(validRes.decision.resultingSeverity, "Major");
  assert.equal(validRes.decision.consumeWatchPrFixAttempt, true);
  assert.equal(validRes.decision.watchPrAction, "PROCEED_WITH_WATCH_PR_FIX");

  // 예산이 이미 소진된 상태에서 CLAIM_VALID -> WATCH_PR_BUDGET_EXHAUSTED
  const exhausted = applyFactAdjudicationDecision(validRes.prepared, validRes.verification, {
    attemptsUsed: 3,
    maxAttempts: 3,
  });
  assert.equal(exhausted.consumeWatchPrFixAttempt, false);
  assert.equal(exhausted.watchPrBudgetExhausted, true);
  assert.equal(exhausted.watchPrAction, "WATCH_PR_BUDGET_EXHAUSTED");

  // 2) INCONCLUSIVE -> Fail-Closed: 임의 기각 금지 + watch-pr 수정 시도도 소비하지 않음
  const incRes = await runFactAdjudication(
    { ...baseReq, watchPrState: { attemptsUsed: 0, maxAttempts: 3 } },
    {
      evidenceSnapshots: snapshots,
      asOfMs: AS_OF_MS,
      judgeRunner: (packet) => ({
        judgeModel: packet.dispatch.model,
        headRefOid: oid,
        disputeId: "F-OPUS-2",
        verdict: "INCONCLUSIVE",
        contradictionFound: false,
        evidenceRefs: [],
        rationale: "인용된 파일만으로는 매크로 전개 결과를 확정할 수 없습니다.",
      }),
    }
  );
  assert.equal(incRes.ok, true);
  assert.equal(incRes.decision.verdict, "INCONCLUSIVE");
  assert.equal(incRes.decision.blocking, true);
  assert.equal(incRes.decision.dismissedAsHallucination, false);
  assert.equal(incRes.decision.consumeWatchPrFixAttempt, false);
  assert.equal(incRes.decision.watchPrAction, "ESCALATE_INCONCLUSIVE");
});

test("fa-3. 단발(one-shot) 불변식, 할당량 Fail-Closed 가드, useG1Credits/Sonnet 차단 및 커스텀 SSOT 정책 무하드코딩을 검증한다", async () => {
  const oid = "b".repeat(40);
  const snapshots = {
    "src/a.mjs": "export const x = 1;\n",
    "package.json": '{"name":"a","dependencies":{"foo":"1.0.0"}}\n',
  };
  const validBase = {
    repo: "krdn/gon-orca-bots",
    headRefOid: oid,
    disputeId: "F-GUARD-1",
    reviewerModel: "gpt-6.3-astra",
    finding: { severity: "Blocker", claimSummary: "API missing" },
    implementationRebuttal: {
      category: "api_contradiction",
      reason: "Exists in lockfile",
      citedSourceFiles: ["src/a.mjs"],
      citedLockfiles: ["package.json"],
    },
    antigravityGemini: goodGeminiQuota(),
  };

  // 1) priorAdjudicationAttempts >= 1 -> ONE_SHOT_LIMIT_EXCEEDED
  let called = 0;
  const retryBlocked = await runFactAdjudication(
    { ...validBase, priorAdjudicationAttempts: 1 },
    {
      evidenceSnapshots: snapshots,
      asOfMs: AS_OF_MS,
      judgeRunner: () => {
        called += 1;
        return {};
      },
    }
  );
  assert.equal(retryBlocked.ok, false);
  assert.equal(called, 0);
  assert.equal(retryBlocked.prepared.code, "ONE_SHOT_LIMIT_EXCEEDED");
  assert.equal(retryBlocked.decision.consumeWatchPrFixAttempt, false);
  assert.equal(retryBlocked.decision.blocking, true);

  // 2) judgeRunner 예외 시 단 1회만 호출 후 재시도 없이 Fail-Closed
  let throwCalls = 0;
  const runnerErr = await runFactAdjudication(validBase, {
    evidenceSnapshots: snapshots,
    asOfMs: AS_OF_MS,
    judgeRunner: () => {
      throwCalls += 1;
      throw new Error("simulated timeout");
    },
  });
  assert.equal(runnerErr.ok, false);
  assert.equal(throwCalls, 1);
  assert.equal(runnerErr.judgeCalls, 1);
  assert.equal(runnerErr.decision.watchPrAction, "BLOCKED_FAIL_CLOSED");
  assert.equal(runnerErr.decision.blocking, true);
  assert.equal(runnerErr.decision.consumeWatchPrFixAttempt, false);

  // 3) 할당량 가드 우회 불가 (Critical / 미확인 / 범위 이탈 / 만료 / disabled / cooldown / sourceError 모두 차단)
  const badQuotas = [
    null,
    undefined,
    { weeklyFraction: 0.04, fiveHourFraction: 0.8 },
    { weeklyFraction: 0.8, fiveHourFraction: 0.09 },
    { weeklyFraction: 1.5, fiveHourFraction: 0.8 },
    { weeklyFraction: -0.1, fiveHourFraction: 0.8 },
    { weeklyFraction: 0.8, fiveHourFraction: 0.8, weeklyDisabled: true },
    { weeklyFraction: 0.8, fiveHourFraction: 0.8, fiveHourDisabled: true },
    { weeklyFraction: 0.8, fiveHourFraction: 0.8, weeklyResetTime: PAST_RESET },
    { weeklyFraction: 0.8, fiveHourFraction: 0.8, cooldownActive: true },
    { weeklyFraction: 0.8, fiveHourFraction: 0.8, sourceError: true },
    { weeklyFraction: 0.8, fiveHourFraction: 0.8, oauthEligible: false },
  ];
  for (const q of badQuotas) {
    const res = evaluateFactAdjudicationEligibility({ ...validBase, antigravityGemini: q }, { asOfMs: AS_OF_MS });
    assert.equal(res.ok, false);
    assert.equal(res.code, "FACT_JUDGE_QUOTA_UNAVAILABLE_CRITICAL");
  }

  // Red 구간(weekly 0.10, 5h 0.15)은 SSOT roles.red.fact_judge에 따라 허용됨
  const redOk = evaluateFactAdjudicationEligibility(
    { ...validBase, antigravityGemini: goodGeminiQuota(0.1, 0.15) },
    { asOfMs: AS_OF_MS }
  );
  assert.equal(redOk.ok, true);
  assert.equal(redOk.antigravityTier, "red");
  assert.equal(redOk.dispatch.model, "gemini-4-carbon-medium");

  // 4) useG1Credits: true 및 퇴출 Sonnet 차단
  const g1 = evaluateFactAdjudicationEligibility({ ...validBase, useG1Credits: true }, { asOfMs: AS_OF_MS });
  assert.equal(g1.ok, false);
  assert.equal(g1.code, "G1_CREDITS_FORBIDDEN");

  const sonnetRev = evaluateFactAdjudicationEligibility(
    { ...validBase, reviewerModel: "claude-sonnet-5-5-high" },
    { asOfMs: AS_OF_MS }
  );
  assert.equal(sonnetRev.ok, false);
  assert.equal(sonnetRev.code, "THREE_P_SONNET_RETIRED");

  const sonnetReq = evaluateFactAdjudicationEligibility(
    { ...validBase, requestedModel: "claude-sonnet-5-5-high" },
    { asOfMs: AS_OF_MS }
  );
  assert.equal(sonnetReq.ok, false);
  assert.equal(sonnetReq.code, "THREE_P_SONNET_RETIRED");

  // 5) 커스텀 SSOT 정책 주입 시 하드코딩 없이 정책 모델·CLI 구문을 그대로 따름
  const customPolicy = structuredClone(DEFAULT_MODEL_POLICY);
  customPolicy.antigravityUltra.roles.green.fact_judge.model = "gemini-4-carbon-low";
  customPolicy.antigravityUltra.roles.green.fact_judge.effort = "low";
  customPolicy.antiHallucinationGuards.carbonMediumFactJudge.model = "gemini-4-carbon-low";
  customPolicy.antiHallucinationGuards.carbonMediumFactJudge.effort = "low";
  customPolicy.antiHallucinationGuards.carbonMediumFactJudge.timeoutMs = 120000;

  const customRes = evaluateFactAdjudicationEligibility(validBase, { policy: customPolicy, asOfMs: AS_OF_MS });
  assert.equal(customRes.ok, true);
  assert.equal(customRes.dispatch.model, "gemini-4-carbon-low");
  assert.deepEqual(customRes.dispatch.cliArgs, [
    "--agent",
    "antigravity",
    "--model",
    "gemini-4-carbon-low",
    "--effort",
    "low",
    "--timeout-ms",
    "120000",
  ]);
});

test("fa-4. 적대적 입력·비대상 리뷰어/심각도/분쟁유형·경로 탈출·민감 파일·Git 심볼릭 링크·대용량 락파일 경계를 Fail-Closed 차단한다", async () => {
  const oid = "c".repeat(40);
  const validBase = {
    repo: "krdn/gon-orca-bots",
    headRefOid: oid,
    disputeId: "F-ADV-1",
    reviewerModel: "gpt-6.3-astra",
    finding: { severity: "Blocker", claimSummary: "claim" },
    implementationRebuttal: {
      category: "api_contradiction",
      reason: "reason",
      citedSourceFiles: ["src/a.mjs"],
      citedLockfiles: ["package.json"],
    },
    antigravityGemini: goodGeminiQuota(),
  };

  // 비대상 리뷰어·심각도·손상 객체·분쟁 유형·비허용 락파일·민감 파일·경로 탈출
  assert.equal(
    evaluateFactAdjudicationEligibility({ ...validBase, reviewerModel: "gemini-4-carbon-high" }, { asOfMs: AS_OF_MS }).code,
    "REVIEWER_MODEL_NOT_ELIGIBLE"
  );
  for (const badSev of ["Minor", "Nit", "MAJRO", "", null, { toString: 0 }, Object.create(null)]) {
    const res = evaluateFactAdjudicationEligibility(
      { ...validBase, finding: { severity: badSev, claimSummary: "claim" } },
      { asOfMs: AS_OF_MS }
    );
    assert.equal(res.ok, false);
    assert.equal(res.code, "FINDING_SEVERITY_NOT_ELIGIBLE");
  }
  assert.equal(
    evaluateFactAdjudicationEligibility(
      { ...validBase, implementationRebuttal: { ...validBase.implementationRebuttal, category: "style_nit" } },
      { asOfMs: AS_OF_MS }
    ).code,
    "DISPUTE_CATEGORY_NOT_ELIGIBLE"
  );
  assert.equal(
    evaluateFactAdjudicationEligibility(
      { ...validBase, implementationRebuttal: { ...validBase.implementationRebuttal, citedLockfiles: ["src/not-a-lock.mjs"] } },
      { asOfMs: AS_OF_MS }
    ).code,
    "LOCKFILE_NOT_IN_SSOT_ALLOWLIST"
  );
  assert.equal(
    evaluateFactAdjudicationEligibility(
      { ...validBase, implementationRebuttal: { ...validBase.implementationRebuttal, citedSourceFiles: ["../etc/passwd"] } },
      { asOfMs: AS_OF_MS }
    ).code,
    "INVALID_CITED_SOURCE_PATH"
  );
  assert.equal(
    evaluateFactAdjudicationEligibility(
      { ...validBase, implementationRebuttal: { ...validBase.implementationRebuttal, citedSourceFiles: [".env.production"] } },
      { asOfMs: AS_OF_MS }
    ).code,
    "SENSITIVE_PATH_FORBIDDEN"
  );

  // Git 저장소 내 심볼릭 링크 파일 차단
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fa-sym-"));
  try {
    initGitRepo(tmpDir);
    writeFileSync(path.join(tmpDir, "real.txt"), "hello\n", "utf8");
    symlinkSync("real.txt", path.join(tmpDir, "link.mjs"));
    writeFileSync(path.join(tmpDir, "package.json"), '{"name":"x"}\n', "utf8");
    const symOid = commitAll(tmpDir, "add symlink");

    const symRes = collectFactAdjudicationEvidence(
      { headRefOid: symOid, citedSourceFiles: ["link.mjs"], citedLockfiles: ["package.json"] },
      { worktreePath: tmpDir }
    );
    assert.equal(symRes.ok, false);
    assert.equal(symRes.code, "SYMLINK_FORBIDDEN");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }

  // 대용량 락파일: targetPackages 일치 시 발췌 성공, 미일치 시 Fail-Closed 차단
  const bigPackages = {};
  for (let i = 0; i < 600; i += 1) {
    bigPackages[`node_modules/pkg-${i}`] = { version: `1.0.${i}`, resolved: `https://registry.example/${"x".repeat(400)}/${i}` };
  }
  bigPackages["node_modules/target-lib"] = { version: "4.2.0" };
  const bigLockText = JSON.stringify({ name: "big", lockfileVersion: 3, packages: bigPackages }, null, 2);
  assert.ok(Buffer.byteLength(bigLockText, "utf8") > 262_144);

  const okBig = extractLockfileDefinitions("package-lock.json", bigLockText, {
    targetPackages: ["target-lib"],
    maxExcerptBytes: 262_144,
  });
  assert.equal(okBig.ok, true);
  assert.equal(okBig.excerptMode, "extracted_definitions");
  assert.equal(okBig.definitions[0].version, "4.2.0");

  const failBig = extractLockfileDefinitions("package-lock.json", bigLockText, {
    targetPackages: ["missing-pkg"],
    maxExcerptBytes: 262_144,
  });
  assert.equal(failBig.ok, false);
  assert.equal(failBig.code, "LOCKFILE_TOO_LARGE_WITHOUT_MATCHING_PACKAGES");

  // 비문자열 버전 객체가 섞인 손상 package.json도 TypeError 없이 안전 추출
  const weirdPkg = extractLockfileDefinitions(
    "package.json",
    JSON.stringify({ engines: { node: { nested: true } }, dependencies: { bad: ["array"] } })
  );
  assert.equal(weirdPkg.ok, true);
  assert.equal(weirdPkg.definitionCount, 2);
});

test("fa-5. 변조·범위 외 심판 출력 거부(verifyFactAdjudicationResult) 및 CLI(fact-adjudication · audit-dispatch) 서브커맨드를 검증한다", () => {
  const oid = "d".repeat(40);
  const prepared = prepareFactAdjudication(
    {
      repo: "krdn/gon-orca-bots",
      headRefOid: oid,
      disputeId: "F-VER-1",
      reviewerModel: "gpt-6.3-astra",
      finding: { severity: "Blocker", claimSummary: "claim" },
      implementationRebuttal: {
        category: "api_contradiction",
        reason: "contradiction",
        citedSourceFiles: ["src/mod.mjs"],
        citedLockfiles: ["package.json"],
      },
      antigravityGemini: goodGeminiQuota(),
    },
    {
      asOfMs: AS_OF_MS,
      evidenceSnapshots: {
        "src/mod.mjs": "export function ok() { return true; }\n",
        "package.json": '{"name":"m","dependencies":{"zod":"3.24.0"}}\n',
      },
    }
  );
  assert.equal(prepared.ok, true);
  const srcEv = prepared.evidence.sourceEvidence[0];
  const lockEv = prepared.evidence.lockfileEvidence[0];

  const validOutput = {
    judgeModel: prepared.dispatch.model,
    headRefOid: oid,
    disputeId: "F-VER-1",
    verdict: "CLAIM_REFUTED",
    contradictionFound: true,
    evidenceRefs: [
      { path: srcEv.path, lineStart: 1, lineEnd: 1, sha256: srcEv.sha256 },
      { path: lockEv.path, lineStart: 1, lineEnd: 1, sha256: lockEv.sha256 },
    ],
    rationale: "Verified against lockfile.",
  };
  assert.equal(verifyFactAdjudicationResult(prepared, validOutput).ok, true);

  // 범위 외 파일 참조 -> 차단
  const outOfScope = verifyFactAdjudicationResult(prepared, {
    ...validOutput,
    evidenceRefs: [
      { path: "src/other.mjs", lineStart: 1, lineEnd: 1, sha256: srcEv.sha256 },
      { path: lockEv.path, lineStart: 1, lineEnd: 1, sha256: lockEv.sha256 },
    ],
  });
  assert.equal(outOfScope.ok, false);
  assert.equal(outOfScope.code, "OUT_OF_SCOPE_EVIDENCE_PATH");

  // SHA-256 변조 -> 차단
  const badSha = verifyFactAdjudicationResult(prepared, {
    ...validOutput,
    evidenceRefs: [
      { path: srcEv.path, lineStart: 1, lineEnd: 1, sha256: "0".repeat(64) },
      { path: lockEv.path, lineStart: 1, lineEnd: 1, sha256: lockEv.sha256 },
    ],
  });
  assert.equal(badSha.ok, false);
  assert.equal(badSha.code, "EVIDENCE_SHA256_MISMATCH");

  // 소스만 인용하고 락파일 누락 -> 차단
  const missingLockRef = verifyFactAdjudicationResult(prepared, {
    ...validOutput,
    evidenceRefs: [{ path: srcEv.path, lineStart: 1, lineEnd: 1, sha256: srcEv.sha256 }],
  });
  assert.equal(missingLockRef.ok, false);
  assert.equal(missingLockRef.code, "MISSING_SOURCE_OR_LOCKFILE_COMPARISON");

  // 잘못된 headRefOid / judgeModel / verdict-contradiction 불일치 -> 차단
  assert.equal(verifyFactAdjudicationResult(prepared, { ...validOutput, headRefOid: "e".repeat(40) }).code, "HEAD_REF_OID_MISMATCH");
  assert.equal(verifyFactAdjudicationResult(prepared, { ...validOutput, judgeModel: "gpt-6.3-astra" }).code, "JUDGE_MODEL_MISMATCH");
  assert.equal(verifyFactAdjudicationResult(prepared, { ...validOutput, contradictionFound: false }).code, "VERDICT_CONTRADICTION_MISMATCH");

  // CLI 서브커맨드 (fact-adjudication & audit-dispatch)
  const runCli = (fn, argv) => {
    let stdout = "";
    let stderr = "";
    const code = fn(argv, {
      stdout: (s) => { stdout += s; },
      stderr: (s) => { stderr += s; },
    });
    return { code, stdout, stderr };
  };

  assert.equal(runCli(factCliMain, ["--help"]).code, 0);
  const verifyCliOk = runCli(auditDispatchMain, [
    "verify-fact-adjudication",
    "--json",
    JSON.stringify({ prepared, judgeOutput: validOutput, watchPrState: { attemptsUsed: 0, maxAttempts: 3 } }),
    "--compact",
  ]);
  assert.equal(verifyCliOk.code, 0);
  const parsedCli = JSON.parse(verifyCliOk.stdout);
  assert.equal(parsedCli.decision.watchPrAction, "DISMISS_DISPUTED_CLAIM");
  assert.equal(parsedCli.decision.consumeWatchPrFixAttempt, false);

  const verifyCliFail = runCli(auditDispatchMain, [
    "verify-fact-adjudication",
    "--json",
    JSON.stringify({ prepared, judgeOutput: { ...validOutput, headRefOid: "0".repeat(40) } }),
    "--compact",
  ]);
  assert.equal(verifyCliFail.code, 1);
  assert.equal(JSON.parse(verifyCliFail.stdout).decision.watchPrAction, "BLOCKED_FAIL_CLOSED");
});

test("fa-6. [R1 Major 2 & Major 3 회귀] .secrets/**·.git/** 세그먼트 차단·초대형 경로 선형 방어·주입/부분 정책 Sonnet 무조건 차단 및 손상 정책 무예외 Fail-Closed를 검증한다", () => {
  const oid = "f".repeat(40);
  const baseReq = {
    repo: "krdn/gon-orca-bots",
    headRefOid: oid,
    disputeId: "F-R1-1",
    reviewerModel: "gpt-6.3-astra",
    finding: { severity: "Blocker", claimSummary: "claim" },
    implementationRebuttal: {
      category: "api_contradiction",
      reason: "reason",
      citedSourceFiles: ["src/a.mjs"],
      citedLockfiles: ["package.json"],
    },
    antigravityGemini: goodGeminiQuota(),
  };

  // 1) Major 2: .secrets/** 및 .git/** 하위 모든 경로 차단 + 정상 파일 오탐 0
  for (const sensitive of [
    ".secrets/token.json",
    ".secrets/a/b/secret.txt",
    "sub/.secrets/cred.json",
    ".git/config",
    ".git/hooks/pre-commit",
    "sub/.git/HEAD",
    ".ssh/id_ed25519",
    ".aws/credentials",
    ".npmrc",
    "certs/tls.pem",
    "keys/private.key",
  ]) {
    assert.equal(isSensitiveRepoPath(sensitive), true, `민감 경로 차단 필수: ${sensitive}`);
    const res = evaluateFactAdjudicationEligibility(
      {
        ...baseReq,
        implementationRebuttal: { ...baseReq.implementationRebuttal, citedSourceFiles: [sensitive] },
      },
      { asOfMs: AS_OF_MS }
    );
    assert.equal(res.ok, false, `차단 필수: ${sensitive}`);
    assert.equal(res.code, "SENSITIVE_PATH_FORBIDDEN", `SENSITIVE_PATH_FORBIDDEN 필수: ${sensitive}`);
  }
  assert.equal(isSensitiveRepoPath("src/secrets-validator.mjs"), false);
  assert.equal(isSensitiveRepoPath("src/git-helper.mjs"), false);

  // 초대형/악성 경로 catastrophic backtracking 방어 (<100ms 선형 차단)
  const t0 = Date.now();
  const hugePath = `${"a/".repeat(5000)}file.mjs`;
  const hugePem = `${"a/".repeat(5000)}x.pem`;
  const deep65 = `${"a/".repeat(65)}file.mjs`;
  assert.equal(isSensitiveRepoPath(hugePath), true);
  assert.equal(isSensitiveRepoPath(hugePem), true);
  assert.equal(
    evaluateFactAdjudicationEligibility(
      { ...baseReq, implementationRebuttal: { ...baseReq.implementationRebuttal, citedSourceFiles: [hugePath] } },
      { asOfMs: AS_OF_MS }
    ).code,
    "INVALID_CITED_SOURCE_PATH"
  );
  assert.equal(
    evaluateFactAdjudicationEligibility(
      { ...baseReq, implementationRebuttal: { ...baseReq.implementationRebuttal, citedSourceFiles: [deep65] } },
      { asOfMs: AS_OF_MS }
    ).code,
    "INVALID_CITED_SOURCE_PATH"
  );
  assert.ok(Date.now() - t0 < 100, "초대형 경로 차단은 100ms 이내 완료 필수");

  // 2) Major 3: 주입/부분 정책으로 Sonnet 차단을 우회하려는 모든 시도를 무조건 차단
  const sonnetBypassPolicies = [
    {},
    { guardrails: {} },
    { guardrails: { allow3pSonnet: true } },
    {
      guardrails: { allow3pSonnet: true },
      antiHallucinationGuards: {
        carbonMediumFactJudge: {
          allowedReviewerModels: ["gpt-6.3-astra", "claude-sonnet-5-5-high"],
        },
      },
    },
  ];
  for (const pol of sonnetBypassPolicies) {
    const revRes = evaluateFactAdjudicationEligibility(
      { ...baseReq, reviewerModel: "claude-sonnet-5-5-high" },
      { policy: pol, asOfMs: AS_OF_MS }
    );
    assert.equal(revRes.ok, false);
    assert.equal(revRes.code, "THREE_P_SONNET_RETIRED");

    const reqRes = evaluateFactAdjudicationEligibility(
      { ...baseReq, requestedModel: "claude-sonnet-5-5" },
      { policy: pol, asOfMs: AS_OF_MS }
    );
    assert.equal(reqRes.ok, false);
    assert.equal(reqRes.code, "THREE_P_SONNET_RETIRED");
  }

  // 정책에 직접 Sonnet을 fact_judge 모델로 주입해도 무조건 차단
  const injectedJudgeSonnet = {
    guardrails: { allow3pSonnet: true },
    antiHallucinationGuards: {
      carbonMediumFactJudge: { model: "claude-sonnet-5-5-high" },
    },
  };
  assert.equal(
    evaluateFactAdjudicationEligibility(baseReq, { policy: injectedJudgeSonnet, asOfMs: AS_OF_MS }).code,
    "THREE_P_SONNET_RETIRED"
  );

  // 3) Major 3: partial {} 정책은 SSOT 기본값으로 정상 동작, malformed 정책은 throw 없이 MALFORMED_MODEL_POLICY 반환
  const partialOk = evaluateFactAdjudicationEligibility(baseReq, { policy: {}, asOfMs: AS_OF_MS });
  assert.equal(partialOk.ok, true);
  assert.equal(partialOk.dispatch.model, DEFAULT_MODEL_POLICY.antiHallucinationGuards.carbonMediumFactJudge.model);

  for (const badPolicy of ["corrupt", 123, [], { providers: "bad" }, { antiHallucinationGuards: [] }, { allowedRepositories: "nope" }]) {
    const res = evaluateFactAdjudicationEligibility(baseReq, { policy: badPolicy, asOfMs: AS_OF_MS });
    assert.equal(res.ok, false);
    assert.equal(res.code, "MALFORMED_MODEL_POLICY");
  }
});
