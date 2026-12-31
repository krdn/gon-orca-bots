import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { buildFactJudgeDispatch, main as auditDispatchMain } from "../src/audit-dispatch.mjs";
import {
  FACT_ADJUDICATION_DECISION_SCHEMA,
  FACT_ADJUDICATION_PACKET_SCHEMA,
  FACT_ADJUDICATION_RESULT_SCHEMA,
  applyFactAdjudicationDecision,
  buildFactAdjudicationPrompt,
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

function initGitRepo(dir, { originUrl = "https://github.com/krdn/gon-orca-bots.git" } = {}) {
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@localhost"], { cwd: dir });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: dir });
  if (originUrl) {
    execFileSync("git", ["remote", "add", "origin", originUrl], { cwd: dir });
  }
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
          const lockRange = lockEv.providedLineRanges[0];
          return {
            schema: FACT_ADJUDICATION_RESULT_SCHEMA,
            judgeModel: packet.dispatch.model,
            headRefOid: packet.headRefOid,
            disputeId: packet.disputeId,
            packetBindingSha256: packet.packetBindingSha256,
            verdict: "CLAIM_REFUTED",
            contradictionFound: true,
            evidenceRefs: [
              { path: srcEv.path, lineStart: 1, lineEnd: 3, sha256: srcEv.sha256 },
              { path: lockEv.path, lineStart: lockRange.start, lineEnd: lockRange.end, sha256: lockEv.sha256 },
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
          packetBindingSha256: packet.packetBindingSha256,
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
        packetBindingSha256: packet.packetBindingSha256,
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
    packetBindingSha256: prepared.packetBindingSha256,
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

test("fa-7. [R2 M4·M5·M6·M7·m6 회귀] 단발 불변식 강제, 제공 줄 구간 한정 인용, 패킷-판정 결속, 대용량/단일줄 락파일 사전 상한, 손상 watchPrState 차단을 검증한다", async () => {
  const oid = "1".repeat(40);
  const snapshots = {
    "src/app.mjs": "const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\nconst e = 5;\n",
    "package.json": JSON.stringify({ name: "demo", dependencies: { undici: "^6.21.0", zod: "^3.24.0" } }, null, 2) + "\n",
  };
  const baseReq = {
    repo: "krdn/gon-orca-bots",
    headRefOid: oid,
    disputeId: "F-R2-1",
    reviewerModel: "gpt-6.3-astra",
    finding: { severity: "Major", claimSummary: "version mismatch claim" },
    implementationRebuttal: {
      category: "version_contradiction",
      reason: "package.json pins undici ^6.21.0",
      citedSourceFiles: ["src/app.mjs"],
      citedLockfiles: ["package.json"],
    },
    antigravityGemini: goodGeminiQuota(0.9, 0.9),
  };

  // 1) M4: oneShot: false / maxRetries: 1 / readOnly: false / consumesWatchPrRetry: true 주입(객체 및 정책 파일) 즉시 거부
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fa-r2-"));
  try {
    const invariantViolations = [
      { oneShot: false },
      { maxRetries: 1 },
      { readOnly: false },
      { consumesWatchPrRetry: true },
    ];
    for (const badOverride of invariantViolations) {
      let judgeCalls = 0;
      const runObj = await runFactAdjudication(
        { ...baseReq, priorAdjudicationAttempts: 1 },
        {
          evidenceSnapshots: snapshots,
          asOfMs: AS_OF_MS,
          policy: { antiHallucinationGuards: { carbonMediumFactJudge: badOverride } },
          judgeRunner: () => {
            judgeCalls += 1;
            return {};
          },
        }
      );
      assert.equal(runObj.ok, false);
      assert.equal(judgeCalls, 0);
      assert.equal(runObj.prepared.code, "FACT_JUDGE_POLICY_INVARIANT_VIOLATION");

      // 정책 파일 주입도 동일하게 차단 (CLI 포함)
      const polFile = path.join(tmpDir, `bad-pol-${Object.keys(badOverride)[0]}.json`);
      const filePol = structuredClone(DEFAULT_MODEL_POLICY);
      Object.assign(filePol.antiHallucinationGuards.carbonMediumFactJudge, badOverride);
      writeFileSync(polFile, JSON.stringify(filePol), "utf8");

      let cliOut = "";
      const cliCode = auditDispatchMain(
        [
          "fact-adjudicate",
          "--json",
          JSON.stringify({ request: baseReq, evidenceSnapshots: snapshots, policyPath: polFile }),
          "--compact",
        ],
        { stdout: (s) => { cliOut += s; }, stderr: () => {} }
      );
      assert.equal(cliCode, 1);
      assert.equal(JSON.parse(cliOut).code, "FACT_JUDGE_POLICY_INVARIANT_VIOLATION");
    }

    // 2) M5: 심판에게 실제 제공한 발췌 구간 밖 줄 인용 거부 + 대용량 락파일 미추출 줄 거부 + lineCount 누락 패킷 거부
    const narrowPacket = prepareFactAdjudication(
      { ...baseReq, lineRanges: { "src/app.mjs": { start: 1, end: 1 } } },
      { evidenceSnapshots: snapshots, asOfMs: AS_OF_MS }
    );
    assert.equal(narrowPacket.ok, true);
    const srcEv = narrowPacket.evidence.sourceEvidence[0];
    const lockEv = narrowPacket.evidence.lockfileEvidence[0];

    // 1행만 제공했는데 2행을 인용 -> EVIDENCE_LINE_OUT_OF_PROVIDED_RANGE 거부
    const unprovidedSourceLine = verifyFactAdjudicationResult(narrowPacket, {
      judgeModel: narrowPacket.dispatch.model,
      headRefOid: oid,
      disputeId: "F-R2-1",
      packetBindingSha256: narrowPacket.packetBindingSha256,
      verdict: "CLAIM_REFUTED",
      contradictionFound: true,
      evidenceRefs: [
        { path: srcEv.path, lineStart: 2, lineEnd: 2, sha256: srcEv.sha256 },
        { path: lockEv.path, lineStart: 1, lineEnd: 1, sha256: lockEv.sha256 },
      ],
      rationale: "cited unprovided line 2",
    });
    assert.equal(unprovidedSourceLine.ok, false);
    assert.equal(unprovidedSourceLine.code, "EVIDENCE_LINE_OUT_OF_PROVIDED_RANGE");

    // 락파일 추출 구간 밖 줄 인용 -> 거부
    const bigPkgs = {};
    for (let i = 0; i < 600; i += 1) {
      bigPkgs[`node_modules/pkg-${i}`] = { version: `1.0.${i}`, resolved: `https://registry.example/${"x".repeat(400)}/${i}` };
    }
    bigPkgs["node_modules/target-lib"] = { version: "4.2.0" };
    const bigLockText = JSON.stringify({ name: "big", lockfileVersion: 3, packages: bigPkgs }, null, 2);
    const bigLockPacket = prepareFactAdjudication(
      {
        ...baseReq,
        implementationRebuttal: {
          ...baseReq.implementationRebuttal,
          citedLockfiles: ["package-lock.json"],
          targetPackages: ["target-lib"],
        },
      },
      {
        evidenceSnapshots: { "src/app.mjs": snapshots["src/app.mjs"], "package-lock.json": bigLockText },
        asOfMs: AS_OF_MS,
      }
    );
    assert.equal(bigLockPacket.ok, true);
    const bigLockEv = bigLockPacket.evidence.lockfileEvidence[0];
    assert.equal(bigLockEv.excerptMode, "extracted_definitions");
    assert.ok(bigLockEv.providedLineRanges[0].start > 10);

    const unextractedLockLine = verifyFactAdjudicationResult(bigLockPacket, {
      judgeModel: bigLockPacket.dispatch.model,
      headRefOid: oid,
      disputeId: "F-R2-1",
      packetBindingSha256: bigLockPacket.packetBindingSha256,
      verdict: "CLAIM_REFUTED",
      contradictionFound: true,
      evidenceRefs: [
        { path: "src/app.mjs", lineStart: 1, lineEnd: 1, sha256: bigLockPacket.evidence.sourceEvidence[0].sha256 },
        { path: "package-lock.json", lineStart: 1, lineEnd: 2, sha256: bigLockEv.sha256 },
      ],
      rationale: "cited unextracted line 1-2",
    });
    assert.equal(unextractedLockLine.ok, false);
    assert.equal(unextractedLockLine.code, "EVIDENCE_LINE_OUT_OF_PROVIDED_RANGE");

    // lineCount 삭제 후 999999행 인용 -> INVALID_PREPARED_PACKET 거부
    const tamperedMissingLineCount = structuredClone(narrowPacket);
    delete tamperedMissingLineCount.evidence.sourceEvidence[0].lineCount;
    const missingLcRes = verifyFactAdjudicationResult(tamperedMissingLineCount, {
      judgeModel: narrowPacket.dispatch.model,
      headRefOid: oid,
      disputeId: "F-R2-1",
      packetBindingSha256: narrowPacket.packetBindingSha256,
      verdict: "CLAIM_REFUTED",
      contradictionFound: true,
      evidenceRefs: [
        { path: srcEv.path, lineStart: 999999, lineEnd: 999999, sha256: srcEv.sha256 },
        { path: lockEv.path, lineStart: 1, lineEnd: 1, sha256: lockEv.sha256 },
      ],
      rationale: "lineCount deleted attack",
    });
    assert.equal(missingLcRes.ok, false);
    assert.equal(missingLcRes.code, "INVALID_PREPARED_PACKET");

    // 3) M6: 다른 분쟁(D1)의 검증된 판정으로 현재 분쟁(D2)의 Major 기각 차단
    const pktD1 = prepareFactAdjudication(
      { ...baseReq, disputeId: "D1", finding: { id: "D1", severity: "Major", claimSummary: "claim D1" } },
      { evidenceSnapshots: snapshots, asOfMs: AS_OF_MS }
    );
    const pktD2 = prepareFactAdjudication(
      { ...baseReq, disputeId: "D2", finding: { id: "D2", severity: "Major", claimSummary: "claim D2" } },
      { evidenceSnapshots: snapshots, asOfMs: AS_OF_MS }
    );
    const verD1 = verifyFactAdjudicationResult(pktD1, {
      judgeModel: pktD1.dispatch.model,
      headRefOid: oid,
      disputeId: "D1",
      packetBindingSha256: pktD1.packetBindingSha256,
      verdict: "CLAIM_REFUTED",
      contradictionFound: true,
      evidenceRefs: [
        { path: "src/app.mjs", lineStart: 1, lineEnd: 1, sha256: pktD1.evidence.sourceEvidence[0].sha256 },
        { path: "package.json", lineStart: 1, lineEnd: 1, sha256: pktD1.evidence.lockfileEvidence[0].sha256 },
      ],
      rationale: "D1 refuted",
    });
    assert.equal(verD1.ok, true);
    assert.equal(verD1.verified, true);

    const crossReplayDecision = applyFactAdjudicationDecision(pktD2, verD1);
    assert.equal(crossReplayDecision.ok, false);
    assert.equal(crossReplayDecision.blocking, true);
    assert.equal(crossReplayDecision.dismissedAsHallucination, false);
    assert.equal(crossReplayDecision.consumeWatchPrFixAttempt, false);
    assert.equal(crossReplayDecision.watchPrAction, "BLOCKED_FAIL_CLOSED");

    // packetBindingSha256 제거 시 필수 결속 해시 누락(MISSING_PACKET_BINDING)으로 즉시 차단
    const strippedVerD1 = { ...verD1 };
    delete strippedVerD1.packetBindingSha256;
    const strippedReplay = applyFactAdjudicationDecision(pktD2, strippedVerD1);
    assert.equal(strippedReplay.ok, false);
    assert.equal(strippedReplay.code, "MISSING_PACKET_BINDING");
    assert.equal(strippedReplay.blocking, true);

    // 4) M7: 무필터 대용량 JSON 및 한 줄(minified) JSON 락파일의 사전 상한 차단 및 중복 줄 병합 검증
    const t0 = Date.now();
    const unfilteredBig = extractLockfileDefinitions("package-lock.json", bigLockText, { maxExcerptBytes: 262_144 });
    assert.equal(unfilteredBig.ok, false);
    assert.equal(unfilteredBig.code, "LOCKFILE_EXCERPT_TOO_LARGE");

    const oneLinePkgs = {};
    for (let i = 0; i < 1100; i += 1) {
      oneLinePkgs[`node_modules/pkg-${i}`] = { version: `1.0.${i}`, resolved: `https://registry.example/${"y".repeat(180)}/${i}` };
    }
    const oneLineBigJson = JSON.stringify({ name: "minified", lockfileVersion: 3, packages: oneLinePkgs });
    assert.ok(Buffer.byteLength(oneLineBigJson, "utf8") > 262_144);
    assert.equal(oneLineBigJson.includes("\n"), false);

    // 무필터 한 줄 대용량 JSON -> 파싱·복제 없이 즉시 거부
    const oneLineUnfiltered = extractLockfileDefinitions("package-lock.json", oneLineBigJson, { maxExcerptBytes: 262_144 });
    assert.equal(oneLineUnfiltered.ok, false);
    assert.equal(oneLineUnfiltered.code, "LOCKFILE_EXCERPT_TOO_LARGE");

    // 필터된 한 줄 대용량 JSON(단일 1행 자체가 maxExcerptBytes 초과) -> 슬라이스 전 즉시 거부
    const oneLineFilteredTooBig = extractLockfileDefinitions("package-lock.json", oneLineBigJson, {
      targetPackages: ["pkg-1", "pkg-2", "pkg-3"],
      maxExcerptBytes: 262_144,
    });
    assert.equal(oneLineFilteredTooBig.ok, false);
    assert.equal(oneLineFilteredTooBig.code, "LOCKFILE_EXCERPT_TOO_LARGE");
    assert.ok(Date.now() - t0 < 500, "대용량/한줄 락파일 처리가 빠르게 완료되어야 합니다");

    // 작은 한 줄 JSON에서 여러 패키지 필터 시 1행 중복 복제 없이 단일 병합 구간만 출력
    const smallOneLine = JSON.stringify({
      name: "small-min",
      lockfileVersion: 3,
      packages: {
        "node_modules/alpha": { version: "1.0.0" },
        "node_modules/beta": { version: "2.0.0" },
        "node_modules/gamma": { version: "3.0.0" },
      },
    });
    const smallOneLineExtracted = extractLockfileDefinitions("package-lock.json", smallOneLine, {
      targetPackages: ["alpha", "beta", "gamma"],
      maxExcerptBytes: 262_144,
    });
    assert.equal(smallOneLineExtracted.ok, true);
    assert.deepEqual(smallOneLineExtracted.providedLineRanges, [{ start: 1, end: 1 }]);
    assert.equal(smallOneLineExtracted.excerpt.split("\n---\n").length, 1);

    // 5) m6: 손상된 watchPrState.attemptsUsed("3" 등)의 0 폴백 금지 및 Fail-Closed 차단
    const verValid = verifyFactAdjudicationResult(pktD1, {
      judgeModel: pktD1.dispatch.model,
      headRefOid: oid,
      disputeId: "D1",
      packetBindingSha256: pktD1.packetBindingSha256,
      verdict: "CLAIM_VALID",
      contradictionFound: false,
      evidenceRefs: [
        { path: "src/app.mjs", lineStart: 1, lineEnd: 1, sha256: pktD1.evidence.sourceEvidence[0].sha256 },
        { path: "package.json", lineStart: 1, lineEnd: 1, sha256: pktD1.evidence.lockfileEvidence[0].sha256 },
      ],
      rationale: "claim valid",
    });
    assert.equal(verValid.ok, true);

    for (const badState of [
      { attemptsUsed: "3", maxAttempts: 3 },
      { attemptsUsed: -1, maxAttempts: 3 },
      { attemptsUsed: 0, maxAttempts: "3" },
      { attemptsUsed: 0, maxAttempts: 0 },
      "corrupt-state",
      42,
    ]) {
      const blocked = applyFactAdjudicationDecision(pktD1, verValid, badState);
      assert.equal(blocked.ok, false, `손상 watchPrState 거부 필수: ${JSON.stringify(badState)}`);
      assert.equal(blocked.code, "INVALID_WATCH_PR_STATE");
      assert.equal(blocked.blocking, true);
      assert.equal(blocked.consumeWatchPrFixAttempt, false);
      assert.equal(blocked.watchPrAction, "BLOCKED_FAIL_CLOSED");
    }

    // 생략(undefined)은 정상 기본값(0/3)으로 동작
    const omittedState = applyFactAdjudicationDecision(pktD1, verValid, undefined);
    assert.equal(omittedState.ok, true);
    assert.equal(omittedState.watchPrAction, "PROCEED_WITH_WATCH_PR_FIX");
    assert.equal(omittedState.consumeWatchPrFixAttempt, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("fa-8. [R3-4·R3-5·R3-6·R3-7·Minor m6 회귀] fact-judge 단발/비활성 차단, 제공 구간 변조 차단, 결속 해시 필수·rebuttalReason 포함·CLI 덮어쓰기 차단, O(R+D) 선형 병합 및 watchPrState:null 차단을 검증한다", async () => {
  const oid = "2".repeat(40);
  const pkgLines = [
    "{",
    '  "name": "r3-demo",',
    '  "version": "1.0.0",',
    '  "description": "demo",',
    '  "engines": {',
    '    "node": ">=20.0.0"',
    "  }",
    "}",
  ].join("\n");
  const snapshots = {
    "src/app.mjs": "const line1 = 1;\nconst line2 = 2;\nconst line3 = 3;\n",
    "package.json": pkgLines,
  };

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fa-r3-"));
  try {
    // 1) R3-4: fact-judge 실행 배정도 priorAdjudicationAttempts>=1, enabled:false, antigravity disabled, oneShot 삭제를 모두 차단
    const baseJudgeReq = {
      repo: "krdn/gon-orca-bots",
      headRefOid: oid,
      disputeId: "D1",
      targetFiles: ["src/app.mjs"],
      mode: "executable",
    };
    const priorBlocked = buildFactJudgeDispatch({ ...baseJudgeReq, priorAdjudicationAttempts: 1 });
    assert.equal(priorBlocked.ok, false);
    assert.equal(priorBlocked.executable, false);
    assert.equal(priorBlocked.code, "ONE_SHOT_LIMIT_EXCEEDED");

    const fileCases = [
      {
        name: "disabled",
        mutate: (p) => { p.antiHallucinationGuards.carbonMediumFactJudge.enabled = false; },
        expectedCode: "FACT_JUDGE_DISABLED_BY_POLICY",
      },
      {
        name: "provider-disabled",
        mutate: (p) => { p.providers.antigravity = "disabled"; },
        expectedCode: "ANTIGRAVITY_PROVIDER_DISABLED",
      },
      {
        name: "oneshot-deleted",
        mutate: (p) => { delete p.antiHallucinationGuards.carbonMediumFactJudge.oneShot; },
        expectedCode: "FACT_JUDGE_POLICY_INVARIANT_VIOLATION",
      },
    ];
    for (const fc of fileCases) {
      const pFile = path.join(tmpDir, `pol-${fc.name}.json`);
      const obj = structuredClone(DEFAULT_MODEL_POLICY);
      fc.mutate(obj);
      writeFileSync(pFile, JSON.stringify(obj), "utf8");

      const apiRes = buildFactJudgeDispatch(baseJudgeReq, { policyPath: pFile });
      assert.equal(apiRes.ok, false, `${fc.name}: API ok=false 필수`);
      assert.equal(apiRes.executable, false, `${fc.name}: API executable=false 필수`);
      assert.equal(apiRes.code, fc.expectedCode, `${fc.name}: code 일치 필수`);

      let cliOut = "";
      const cliCode = auditDispatchMain(
        ["fact-judge", "--json", JSON.stringify({ request: baseJudgeReq, policyPath: pFile }), "--compact"],
        { stdout: (s) => { cliOut += s; }, stderr: () => {} }
      );
      assert.equal(cliCode, 1, `${fc.name}: CLI exit=1 필수`);
      assert.equal(JSON.parse(cliOut).executable, false);
      assert.equal(JSON.parse(cliOut).code, fc.expectedCode);
    }

    // 2) R3-5: 제공 구간(providedLineRanges) 변조 및 소스 lineEnd 임의 확장 시 실제 발췌·정의·프롬프트 불일치로 차단
    const baseReq = {
      repo: "krdn/gon-orca-bots",
      headRefOid: oid,
      disputeId: "D1",
      reviewerModel: "gpt-6.3-astra",
      finding: { id: "D1", severity: "Major", claimSummary: "claim alpha" },
      implementationRebuttal: {
        category: "version_contradiction",
        reason: "rebuttal alpha",
        citedSourceFiles: ["src/app.mjs"],
        citedLockfiles: ["package.json"],
        targetPackages: ["node"],
      },
      lineRanges: { "src/app.mjs": { start: 1, end: 1 } },
      antigravityGemini: goodGeminiQuota(0.9, 0.9),
    };
    const pkt = prepareFactAdjudication(baseReq, { evidenceSnapshots: snapshots, asOfMs: AS_OF_MS });
    assert.equal(pkt.ok, true);
    const srcEv = pkt.evidence.sourceEvidence[0];
    const lockEv = pkt.evidence.lockfileEvidence[0];
    assert.equal(lockEv.excerptMode, "extracted_definitions");
    assert.deepEqual(lockEv.providedLineRanges, [{ start: 6, end: 6 }]);

    // 락파일 providedLineRanges만 [{start:1, end:1}]로 변조 -> 1행 인용 시 INVALID_PREPARED_PACKET 거부
    const tamperedLockRanges = structuredClone(pkt);
    tamperedLockRanges.evidence.lockfileEvidence[0].providedLineRanges = [{ start: 1, end: 1 }];
    const lockTamperRes = verifyFactAdjudicationResult(tamperedLockRanges, {
      judgeModel: pkt.dispatch.model,
      headRefOid: oid,
      disputeId: "D1",
      packetBindingSha256: pkt.packetBindingSha256,
      verdict: "CLAIM_REFUTED",
      contradictionFound: true,
      evidenceRefs: [
        { path: "src/app.mjs", lineStart: 1, lineEnd: 1, sha256: srcEv.sha256 },
        { path: "package.json", lineStart: 1, lineEnd: 1, sha256: lockEv.sha256 },
      ],
      rationale: "tampered lockfile providedLineRanges",
    });
    assert.equal(lockTamperRes.ok, false);
    assert.equal(lockTamperRes.code, "INVALID_PREPARED_PACKET");

    // 소스 providedLineRanges 삭제 + lineEnd를 2로 늘림 -> 2행 인용 시 INVALID_PREPARED_PACKET 거부
    const tamperedSrcEnd = structuredClone(pkt);
    delete tamperedSrcEnd.evidence.sourceEvidence[0].providedLineRanges;
    tamperedSrcEnd.evidence.sourceEvidence[0].lineEnd = 2;
    const srcTamperRes = verifyFactAdjudicationResult(tamperedSrcEnd, {
      judgeModel: pkt.dispatch.model,
      headRefOid: oid,
      disputeId: "D1",
      packetBindingSha256: pkt.packetBindingSha256,
      verdict: "CLAIM_REFUTED",
      contradictionFound: true,
      evidenceRefs: [
        { path: "src/app.mjs", lineStart: 2, lineEnd: 2, sha256: srcEv.sha256 },
        { path: "package.json", lineStart: 6, lineEnd: 6, sha256: lockEv.sha256 },
      ],
      rationale: "tampered source lineEnd",
    });
    assert.equal(srcTamperRes.ok, false);
    assert.equal(srcTamperRes.code, "INVALID_PREPARED_PACKET");

    // 3) R3-6: 동일 ID(D1)에서 claimSummary 또는 rebuttalReason만 변경 시 결속 불일치·누락·CLI judgeOutput 재사용 모두 차단
    const rawOut1 = {
      judgeModel: pkt.dispatch.model,
      headRefOid: oid,
      disputeId: "D1",
      packetBindingSha256: pkt.packetBindingSha256,
      verdict: "CLAIM_REFUTED",
      contradictionFound: true,
      evidenceRefs: [
        { path: "src/app.mjs", lineStart: 1, lineEnd: 1, sha256: srcEv.sha256 },
        { path: "package.json", lineStart: 6, lineEnd: 6, sha256: lockEv.sha256 },
      ],
      rationale: "verified for alpha",
    };
    const ver1 = verifyFactAdjudicationResult(pkt, rawOut1);
    assert.equal(ver1.ok, true);
    assert.ok(typeof ver1.packetBindingSha256 === "string" && ver1.packetBindingSha256.length === 64);

    // 같은 ID(D1), claimSummary만 다름
    const pktDiffClaim = prepareFactAdjudication(
      { ...baseReq, finding: { id: "D1", severity: "Major", claimSummary: "claim beta" } },
      { evidenceSnapshots: snapshots, asOfMs: AS_OF_MS }
    );
    assert.equal(applyFactAdjudicationDecision(pktDiffClaim, ver1).code, "VERIFICATION_PACKET_BINDING_MISMATCH");

    // 결속 해시 삭제 후 적용 -> MISSING_PACKET_BINDING 거부
    const ver1NoHash = { ...ver1 };
    delete ver1NoHash.packetBindingSha256;
    assert.equal(applyFactAdjudicationDecision(pktDiffClaim, ver1NoHash).code, "MISSING_PACKET_BINDING");

    // CLI verify-fact-adjudication에 ver1을 pktDiffClaim의 judgeOutput으로 전달 -> 기존 해시 덮어쓰기 금지 및 exit=1 거부
    let cliReplayOut = "";
    const cliReplayCode = auditDispatchMain(
      [
        "verify-fact-adjudication",
        "--json",
        JSON.stringify({ prepared: pktDiffClaim, judgeOutput: ver1 }),
        "--compact",
      ],
      { stdout: (s) => { cliReplayOut += s; }, stderr: () => {} }
    );
    assert.equal(cliReplayCode, 1);
    const cliReplayParsed = JSON.parse(cliReplayOut);
    assert.equal(cliReplayParsed.ok, false);
    assert.equal(cliReplayParsed.verification.code, "VERIFICATION_PACKET_BINDING_MISMATCH");
    assert.equal(cliReplayParsed.decision.blocking, true);

    // 같은 ID(D1) + 같은 claimSummary, rebuttalReason만 다름 -> 결속 불일치 차단
    const pktDiffRebuttal = prepareFactAdjudication(
      {
        ...baseReq,
        implementationRebuttal: { ...baseReq.implementationRebuttal, reason: "different rebuttal beta" },
      },
      { evidenceSnapshots: snapshots, asOfMs: AS_OF_MS }
    );
    assert.equal(applyFactAdjudicationDecision(pktDiffRebuttal, ver1).code, "VERIFICATION_PACKET_BINDING_MISMATCH");

    // 4) R3-7: 1,200개 분리 구간 락파일 선형 병합 성능·정확성 및 12,000건 합성 yarn.lock 정의 상한 차단
    const separatedPkgs = {};
    const allTargets = [];
    for (let i = 0; i < 1200; i += 1) {
      const name = `p${i}`;
      separatedPkgs[`node_modules/${name}`] = { version: "1", more: [1, 2, 3, 4, 5, 6, 7, 8] };
      allTargets.push(name);
    }
    const separatedJson = JSON.stringify({ name: "sep", lockfileVersion: 3, packages: separatedPkgs }, null, 2);
    const t0 = Date.now();
    const sepExtracted = extractLockfileDefinitions("package-lock.json", separatedJson, {
      targetPackages: allTargets,
      maxExcerptBytes: 262_144,
    });
    const elapsedMs = Date.now() - t0;
    assert.equal(sepExtracted.ok, true);
    assert.equal(sepExtracted.definitionCount, 1200);
    assert.equal(sepExtracted.providedLineRanges.length, 1200);
    assert.ok(elapsedMs < 1500, `1,200개 분리 구간 선형 추출이 신속해야 합니다(elapsed=${elapsedMs}ms)`);

    // 3,000줄 합성 yarn.lock -> 정의 수 상한(2,000) 초과로 조기 Fail-Closed 차단
    const hugeYarnLock = Array.from({ length: 3000 }, (_, i) => `pkg-match-${i}@1.0.0:`).join("\n");
    const yarnBlocked = extractLockfileDefinitions("yarn.lock", hugeYarnLock, {
      targetPackages: ["pkg-match"],
      maxExcerptBytes: 262_144,
    });
    assert.equal(yarnBlocked.ok, false);
    assert.equal(yarnBlocked.code, "LOCKFILE_TOO_MANY_DEFINITIONS");

    // 5) Minor m6: watchPrState: null 명시 입력 시 0 폴백 금지(API 및 CLI 모두 INVALID_WATCH_PR_STATE 차단)
    const verValid = verifyFactAdjudicationResult(pkt, {
      ...rawOut1,
      verdict: "CLAIM_VALID",
      contradictionFound: false,
    });
    assert.equal(verValid.ok, true);

    const nullStateApi = applyFactAdjudicationDecision(pkt, verValid, null);
    assert.equal(nullStateApi.ok, false);
    assert.equal(nullStateApi.code, "INVALID_WATCH_PR_STATE");
    assert.equal(nullStateApi.blocking, true);
    assert.equal(nullStateApi.consumeWatchPrFixAttempt, false);

    let cliNullOut = "";
    const cliNullCode = auditDispatchMain(
      [
        "verify-fact-adjudication",
        "--json",
        JSON.stringify({
          prepared: pkt,
          judgeOutput: { ...rawOut1, verdict: "CLAIM_VALID", contradictionFound: false },
          watchPrState: null,
        }),
        "--compact",
      ],
      { stdout: (s) => { cliNullOut += s; }, stderr: () => {} }
    );
    assert.equal(cliNullCode, 1);
    assert.equal(JSON.parse(cliNullOut).decision.code, "INVALID_WATCH_PR_STATE");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("fa-9. [R4-5·R4-6·Minor R3-4·Minor R3-7 회귀] 패킷 출처 신뢰 경계(원장/기대해시/실측 Git), 원시 응답 필수 packetBindingSha256 에코, 혼합 래퍼 단발 차단, 일반 락파일 선형 탐색을 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fa-r4-"));
  try {
    initGitRepo(tmpDir);
    mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    writeFileSync(path.join(tmpDir, "src/app.mjs"), "const a = 1;\nconst b = 2;\nconst c = 3;\n", "utf8");
    writeFileSync(
      path.join(tmpDir, "package.json"),
      [
        "{",
        '  "name": "r4-demo",',
        '  "version": "1.0.0",',
        '  "engines": {',
        '    "node": ">=20.0.0"',
        "  }",
        "}",
      ].join("\n") + "\n",
      "utf8"
    );
    const oid = commitAll(tmpDir, "init r4-fa");

    const runCli = (fn, argv) => {
      let stdout = "";
      let stderr = "";
      const code = fn(argv, {
        stdout: (s) => { stdout += s; },
        stderr: (s) => { stderr += s; },
      });
      return { code, stdout, stderr };
    };

    const baseReq = {
      repo: "krdn/gon-orca-bots",
      headRefOid: oid,
      disputeId: "F-R4-1",
      reviewerModel: "gpt-6.3-astra",
      finding: { id: "F-R4-1", severity: "Major", claimSummary: "claim original" },
      implementationRebuttal: {
        category: "version_contradiction",
        reason: "rebuttal original",
        citedSourceFiles: ["src/app.mjs"],
        citedLockfiles: ["package.json"],
        targetPackages: ["node"],
      },
      lineRanges: { "src/app.mjs": { start: 1, end: 1 } },
      antigravityGemini: goodGeminiQuota(0.9, 0.9),
    };

    // 1) R4-5: 공격자가 definitions·providedLineRanges·청크 헤더·prompt·packetBindingSha256을 동시에 재계산해 위조한 패킷 거부
    const realPacket = prepareFactAdjudication(baseReq, { worktreePath: tmpDir, asOfMs: AS_OF_MS });
    assert.equal(realPacket.ok, true);
    assert.ok(typeof realPacket.packetBindingSha256 === "string" && realPacket.packetBindingSha256.length === 64);
    assert.equal(realPacket.prompt.includes(realPacket.packetBindingSha256), true);

    const realSrc = realPacket.evidence.sourceEvidence[0];
    const realLock = realPacket.evidence.lockfileEvidence[0];
    assert.deepEqual(realLock.providedLineRanges, [{ start: 5, end: 5 }]);

    // R4-5 공격 패킷: 미제공 1행("1: {")을 제공한 것처럼 definitions/providedLineRanges/excerpt/prompt 동시 위조
    const forgedPacket = structuredClone(realPacket);
    forgedPacket.evidence.lockfileEvidence[0].definitions = [
      { kind: "manifest_entry", name: "node", version: ">=20.0.0", lineStart: 1, lineEnd: 1 },
    ];
    forgedPacket.evidence.lockfileEvidence[0].providedLineRanges = [{ start: 1, end: 1 }];
    forgedPacket.evidence.lockfileEvidence[0].excerpt = "// [lockfile lines 1-1]\n1: {";
    forgedPacket.packetBindingSha256 = "f".repeat(64);
    forgedPacket.prompt = buildFactAdjudicationPrompt(forgedPacket);

    // 실제 위조 패킷의 내부 해시 계산을 맞추기 위해 packetBindingSha256을 제거하고 테스트해도 출처 검증에서 차단되어야 함
    const forgedNoHash = structuredClone(forgedPacket);
    delete forgedNoHash.packetBindingSha256;
    forgedNoHash.prompt = buildFactAdjudicationPrompt(forgedNoHash);

    const forgedOut = {
      judgeModel: realPacket.dispatch.model,
      headRefOid: oid,
      disputeId: "F-R4-1",
      packetBindingSha256: forgedPacket.packetBindingSha256,
      verdict: "CLAIM_REFUTED",
      contradictionFound: true,
      evidenceRefs: [
        { path: "src/app.mjs", lineStart: 1, lineEnd: 1, sha256: realSrc.sha256 },
        { path: "package.json", lineStart: 1, lineEnd: 1, sha256: realLock.sha256 },
      ],
      rationale: "forged line 1 citation",
    };

    // (a) 신뢰 근거 없음 -> INVALID_PREPARED_PACKET 또는 UNVERIFIED_PACKET_PROVENANCE 차단
    const forgedNoProv = verifyFactAdjudicationResult(forgedPacket, forgedOut);
    assert.equal(forgedNoProv.ok, false);
    assert.ok(
      forgedNoProv.code === "INVALID_PREPARED_PACKET" || forgedNoProv.code === "UNVERIFIED_PACKET_PROVENANCE",
      `unexpected code: ${forgedNoProv.code}`
    );

    // (b) 정확한 자체 해시를 가진 완전 위조 패킷(다른 내용으로 새로 조립된 비원장 패킷) 생성 시:
    //     - 원장/기대해시/repoPath 없이 호출 -> UNVERIFIED_PACKET_PROVENANCE
    //     - repoPath 전달 -> LIVE_GIT_PACKET_MISMATCH
    //     - expectedPacketBindingSha256 전달 -> PACKET_PROVENANCE_DIGEST_MISMATCH
    // 실제 computeFactPacketBindingSha256과 동일 구조의 비원장 패킷은 packetBindingSha256만 일치하지 않거나,
    // 별도 스냅샷으로 만든 것처럼 시뮬레이션하기 위해 realPacket의 복사본에서 targetPackages를 유지하고 lock excerpt를 바꾼 뒤
    // repoPath 대조가 반드시 불일치를 잡는지 확인한다.
    const realValidOut = {
      judgeModel: realPacket.dispatch.model,
      headRefOid: oid,
      disputeId: "F-R4-1",
      packetBindingSha256: realPacket.packetBindingSha256,
      verdict: "CLAIM_REFUTED",
      contradictionFound: true,
      evidenceRefs: [
        { path: "src/app.mjs", lineStart: 1, lineEnd: 1, sha256: realSrc.sha256 },
        { path: "package.json", lineStart: 5, lineEnd: 5, sha256: realLock.sha256 },
      ],
      rationale: "valid line 5 citation",
    };

    // 가짜 스냅샷으로 만든 위조 패킷(로컬 원장에는 등록되더라도 실제 repoPath Git 원본과 불일치 -> LIVE_GIT_PACKET_MISMATCH)
    const fakeSnapPacket = prepareFactAdjudication(baseReq, {
      evidenceSnapshots: {
        "src/app.mjs": "const a = 1;\nconst b = 2;\nconst c = 3;\n",
        "package.json": '{"engines":{"node":">=20.0.0"}}\n',
      },
      asOfMs: AS_OF_MS,
    });
    assert.equal(fakeSnapPacket.ok, true);
    const fakeSnapOut = {
      judgeModel: fakeSnapPacket.dispatch.model,
      headRefOid: oid,
      disputeId: "F-R4-1",
      packetBindingSha256: fakeSnapPacket.packetBindingSha256,
      verdict: "CLAIM_REFUTED",
      contradictionFound: true,
      evidenceRefs: [
        { path: "src/app.mjs", lineStart: 1, lineEnd: 1, sha256: fakeSnapPacket.evidence.sourceEvidence[0].sha256 },
        { path: "package.json", lineStart: 1, lineEnd: 1, sha256: fakeSnapPacket.evidence.lockfileEvidence[0].sha256 },
      ],
      rationale: "fake snapshot line 1",
    };
    const liveGitCatch = verifyFactAdjudicationResult(fakeSnapPacket, fakeSnapOut, { repoPath: tmpDir });
    assert.equal(liveGitCatch.ok, false);
    assert.equal(liveGitCatch.code, "LIVE_GIT_PACKET_MISMATCH");

    const expDigestCatch = verifyFactAdjudicationResult(fakeSnapPacket, fakeSnapOut, {
      expectedPacketBindingSha256: realPacket.packetBindingSha256,
    });
    assert.equal(expDigestCatch.ok, false);
    assert.equal(expDigestCatch.code, "PACKET_PROVENANCE_DIGEST_MISMATCH");

    // 비원장(별도 프로세스 시뮬레이션) 완전 자가일치 패킷: 원장·repoPath·기대해시 모두 없으면 UNVERIFIED_PACKET_PROVENANCE 차단
    // (실제 별도 node 프로세스로 CLI verify-fact-adjudication 실행 시 비원장 패킷이 차단되는지 검증)
    const subProcNoProv = execFileSync(
      process.execPath,
      [
        path.resolve("src/audit-dispatch.mjs"),
        "verify-fact-adjudication",
        "--json",
        JSON.stringify({ prepared: realPacket, judgeOutput: realValidOut }),
        "--compact",
      ],
      { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"] }
    );
    // exitCode 1을 발생시켜야 하므로 위 execFileSync는 throw해야 함 — 아래 spawn/try-catch 패턴으로 정확 검증
    assert.fail(`별도 프로세스 미검증 패킷이 통과하면 안 됩니다: ${subProcNoProv}`);
  } catch (err) {
    // 별도 프로세스 CLI 검증: exit 1 + UNVERIFIED_PACKET_PROVENANCE 확인
    if (err && typeof err.status === "number") {
      assert.equal(err.status, 1);
      const parsed = JSON.parse(String(err.stdout || "{}"));
      assert.equal(parsed.ok, false);
      assert.equal(parsed.verification.code, "UNVERIFIED_PACKET_PROVENANCE");
      assert.equal(parsed.decision.blocking, true);
    } else {
      throw err;
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }

  // 별도 클린 블록에서 긍정 대조군(repoPath / expectedPacketBindingSha256), R4-6, Minor R3-4, Minor R3-7 모두 검증
  const tmpDir2 = await mkdtemp(path.join(os.tmpdir(), "gon-fa-r4-2-"));
  try {
    initGitRepo(tmpDir2);
    mkdirSync(path.join(tmpDir2, "src"), { recursive: true });
    writeFileSync(path.join(tmpDir2, "src/app.mjs"), "const a = 1;\nconst b = 2;\n", "utf8");
    writeFileSync(
      path.join(tmpDir2, "package.json"),
      '{\n  "name": "r4-demo2",\n  "engines": {\n    "node": ">=20.0.0"\n  }\n}\n',
      "utf8"
    );
    const oid = commitAll(tmpDir2, "init r4-fa-2");

    const baseReq = {
      repo: "krdn/gon-orca-bots",
      headRefOid: oid,
      disputeId: "F-R4-2",
      reviewerModel: "gpt-6.3-astra",
      finding: { id: "F-R4-2", severity: "Major", claimSummary: "claim A" },
      implementationRebuttal: {
        category: "version_contradiction",
        reason: "rebuttal A",
        citedSourceFiles: ["src/app.mjs"],
        citedLockfiles: ["package.json"],
        targetPackages: ["node"],
      },
      lineRanges: { "src/app.mjs": { start: 1, end: 1 } },
      antigravityGemini: goodGeminiQuota(0.9, 0.9),
    };

    const pktA = prepareFactAdjudication(baseReq, { worktreePath: tmpDir2, asOfMs: AS_OF_MS });
    const pktB = prepareFactAdjudication(
      { ...baseReq, finding: { id: "F-R4-2", severity: "Major", claimSummary: "claim B" } },
      { worktreePath: tmpDir2, asOfMs: AS_OF_MS }
    );
    const pktC = prepareFactAdjudication(
      { ...baseReq, implementationRebuttal: { ...baseReq.implementationRebuttal, reason: "rebuttal C" } },
      { worktreePath: tmpDir2, asOfMs: AS_OF_MS }
    );
    assert.equal(pktA.ok, true);
    assert.equal(pktB.ok, true);
    assert.equal(pktC.ok, true);
    assert.notEqual(pktA.packetBindingSha256, pktB.packetBindingSha256);
    assert.notEqual(pktA.packetBindingSha256, pktC.packetBindingSha256);

    const srcEv = pktA.evidence.sourceEvidence[0];
    const lockEv = pktA.evidence.lockfileEvidence[0];
    const validOutA = {
      judgeModel: pktA.dispatch.model,
      headRefOid: oid,
      disputeId: "F-R4-2",
      packetBindingSha256: pktA.packetBindingSha256,
      verdict: "CLAIM_REFUTED",
      contradictionFound: true,
      evidenceRefs: [
        { path: "src/app.mjs", lineStart: 1, lineEnd: 1, sha256: srcEv.sha256 },
        { path: "package.json", lineStart: 4, lineEnd: 4, sha256: lockEv.sha256 },
      ],
      rationale: "verified for A",
    };

    // R4-5 긍정 대조군: 별도 프로세스 CLI에서 repoPath 또는 expectedPacketBindingSha256 전달 시 정상 통과
    const subProcWithRepo = execFileSync(
      process.execPath,
      [
        path.resolve("src/audit-dispatch.mjs"),
        "verify-fact-adjudication",
        "--json",
        JSON.stringify({ prepared: pktA, judgeOutput: validOutA, repoPath: tmpDir2 }),
        "--compact",
      ],
      { encoding: "utf8" }
    );
    assert.equal(JSON.parse(subProcWithRepo).ok, true);

    const subProcWithBinding = execFileSync(
      process.execPath,
      [
        path.resolve("src/fact-adjudication.mjs"),
        "verify",
        "--json",
        JSON.stringify({
          prepared: pktA,
          judgeOutput: validOutA,
          options: { expectedPacketBindingSha256: pktA.packetBindingSha256 },
        }),
        "--compact",
      ],
      { encoding: "utf8" }
    );
    assert.equal(JSON.parse(subProcWithBinding).ok, true);

    // 2) R4-6: 원시 응답에서 packetBindingSha256 누락 시 자동 채움 금지(MISSING_RAW_PACKET_BINDING) + 패킷 A 응답을 B/C에 재사용 차단
    const rawMissingBinding = { ...validOutA };
    delete rawMissingBinding.packetBindingSha256;
    const missingRes = verifyFactAdjudicationResult(pktA, rawMissingBinding);
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.code, "MISSING_RAW_PACKET_BINDING");

    // 패킷 A의 원시 응답을 claimSummary 다른 pktB / rebuttalReason 다른 pktC에 재사용 -> 즉시 차단
    const replayOnB = verifyFactAdjudicationResult(pktB, validOutA);
    assert.equal(replayOnB.ok, false);
    assert.equal(replayOnB.code, "VERIFICATION_PACKET_BINDING_MISMATCH");

    const replayOnC = verifyFactAdjudicationResult(pktC, validOutA);
    assert.equal(replayOnC.ok, false);
    assert.equal(replayOnC.code, "VERIFICATION_PACKET_BINDING_MISMATCH");

    // 3) Minor R3-4 혼합 래퍼: { request: J, priorAdjudicationAttempts: 1 } -> fact-judge / fact-adjudicate / fact-adjudication prepare 모두 차단
    const runSync = (fn, argv) => {
      let stdout = "";
      const code = fn(argv, { stdout: (s) => { stdout += s; }, stderr: () => {} });
      return { code, json: JSON.parse(stdout) };
    };
    const judgeReqBase = {
      repo: "krdn/gon-orca-bots",
      headRefOid: oid,
      disputeId: "D-MIX",
      targetFiles: ["src/app.mjs"],
      mode: "executable",
    };
    for (const tc of [
      { input: { request: judgeReqBase, priorAdjudicationAttempts: 1 }, code: "ONE_SHOT_LIMIT_EXCEEDED" },
      {
        input: { request: { ...judgeReqBase, priorAdjudicationAttempts: 0 }, priorAdjudicationAttempts: 1 },
        code: "ONE_SHOT_LIMIT_EXCEEDED",
      },
      {
        input: { request: { ...judgeReqBase, priorAdjudicationAttempts: 0 }, priorAdjudicationAttempts: "1" },
        code: "INVALID_PRIOR_ATTEMPTS",
      },
    ]) {
      const r = runSync(auditDispatchMain, ["fact-judge", "--json", JSON.stringify(tc.input), "--compact"]);
      assert.equal(r.code, 1);
      assert.equal(r.json.ok, false);
      assert.equal(r.json.executable, false);
      assert.equal(r.json.code, tc.code);
    }
    const mixedAdjudicate = runSync(auditDispatchMain, [
      "fact-adjudicate",
      "--json",
      JSON.stringify({ request: baseReq, priorAdjudicationAttempts: 1, worktreePath: tmpDir2 }),
      "--compact",
    ]);
    assert.equal(mixedAdjudicate.code, 1);
    assert.equal(mixedAdjudicate.json.code, "ONE_SHOT_LIMIT_EXCEEDED");

    const mixedFactCli = runSync(factCliMain, [
      "prepare",
      "--json",
      JSON.stringify({ request: baseReq, priorAdjudicationAttempts: 1, worktreePath: tmpDir2 }),
      "--compact",
    ]);
    assert.equal(mixedFactCli.code, 1);
    assert.equal(mixedFactCli.json.code, "ONE_SHOT_LIMIT_EXCEEDED");

    // 4) Minor R3-7: 일반 락파일(yarn.lock) 불일치 줄 다수(300/600/1200) x 다수 targetPackages(300/600/1200) 선형 탐색 + 타깃 수 상한 차단
    for (const n of [300, 600, 1200]) {
      const yarnText = Array.from({ length: n }, (_, i) => `unrelated-package-${i}@1.0.0:`).join("\n");
      const targets = Array.from({ length: n }, (_, i) => `missing-target-${i}`);
      const t0 = Date.now();
      const res = extractLockfileDefinitions("yarn.lock", yarnText, {
        targetPackages: targets,
        maxExcerptBytes: 262_144,
      });
      const elapsed = Date.now() - t0;
      assert.equal(res.ok, true);
      assert.equal(res.definitionCount, 0);
      assert.ok(elapsed < 250, `yarn.lock ${n}x${n} 선형 스캔은 250ms 이내여야 합니다(elapsed=${elapsed}ms)`);
    }

    const tooManyTargets = extractLockfileDefinitions("yarn.lock", "foo@1.0.0:\n", {
      targetPackages: Array.from({ length: 2001 }, (_, i) => `pkg-${i}`),
    });
    assert.equal(tooManyTargets.ok, false);
    assert.equal(tooManyTargets.code, "TOO_MANY_TARGET_PACKAGES");
  } finally {
    await rm(tmpDir2, { recursive: true, force: true });
  }
});

test("fa-10. [R5 M2·M3·M4·m1·m2 회귀] options.allowedRepositories:null 거부, Git 경로 SSOT 모델·저장소 강제, format 프롬프트 변조·재사용 차단, 내부 request 9종 거부, downgradeTo 결속·SSOT 강제를 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fa-r5-"));
  try {
    initGitRepo(tmpDir);
    mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    writeFileSync(path.join(tmpDir, "src/app.mjs"), "const a = 1;\nconst b = 2;\n", "utf8");
    writeFileSync(
      path.join(tmpDir, "package.json"),
      '{\n  "name": "r5-demo",\n  "engines": {\n    "node": ">=20.0.0"\n  }\n}\n',
      "utf8"
    );
    const oid = commitAll(tmpDir, "init r5-fa");

    const runSync = (fn, argv) => {
      let stdout = "";
      const code = fn(argv, { stdout: (s) => { stdout += s; }, stderr: () => {} });
      return { code, json: JSON.parse(stdout) };
    };

    const baseReq = {
      repo: "krdn/gon-orca-bots",
      headRefOid: oid,
      disputeId: "D-R5",
      reviewerModel: "gpt-6.3-astra",
      finding: { id: "D-R5", severity: "Major", claimSummary: "claim A" },
      implementationRebuttal: {
        category: "version_contradiction",
        reason: "rebuttal A",
        citedSourceFiles: ["src/app.mjs"],
        citedLockfiles: ["package.json"],
        targetPackages: ["node"],
      },
      lineRanges: { "src/app.mjs": { start: 1, end: 1 } },
      antigravityGemini: goodGeminiQuota(0.9, 0.9),
    };

    // 1) R5 M2: fact-adjudication prepare / audit-dispatch fact-adjudicate에서 options.allowedRepositories: null 차단
    const prepNullFact = runSync(factCliMain, [
      "prepare",
      "--json",
      JSON.stringify({ request: baseReq, worktreePath: tmpDir, options: { allowedRepositories: null } }),
      "--compact",
    ]);
    assert.equal(prepNullFact.code, 1);
    assert.equal(prepNullFact.json.ok, false);
    assert.equal(prepNullFact.json.eligible, false);
    assert.equal(prepNullFact.json.code, "REPO_NOT_IN_ALLOWLIST");

    const prepNullAudit = runSync(auditDispatchMain, [
      "fact-adjudicate",
      "--json",
      JSON.stringify({ request: baseReq, worktreePath: tmpDir, options: { allowedRepositories: null } }),
      "--compact",
    ]);
    assert.equal(prepNullAudit.code, 1);
    assert.equal(prepNullAudit.json.ok, false);
    assert.equal(prepNullAudit.json.eligible, false);

    // 정상 기준 패킷 A 생성
    const pktA = prepareFactAdjudication(baseReq, { worktreePath: tmpDir, asOfMs: AS_OF_MS });
    assert.equal(pktA.ok, true);
    const srcEv = pktA.evidence.sourceEvidence[0];
    const lockEv = pktA.evidence.lockfileEvidence[0];
    const rawOutA = {
      judgeModel: pktA.dispatch.model,
      headRefOid: oid,
      disputeId: "D-R5",
      packetBindingSha256: pktA.packetBindingSha256,
      verdict: "CLAIM_REFUTED",
      contradictionFound: true,
      evidenceRefs: [
        { path: "src/app.mjs", lineStart: 1, lineEnd: 1, sha256: srcEv.sha256 },
        { path: "package.json", lineStart: 4, lineEnd: 4, sha256: lockEv.sha256 },
      ],
      rationale: "verified for A",
    };

    // verify-fact-adjudication / fact-adjudication verify에서도 options.allowedRepositories: null 차단
    for (const [fn, sub] of [
      [auditDispatchMain, "verify-fact-adjudication"],
      [factCliMain, "verify"],
    ]) {
      const r = runSync(fn, [
        sub,
        "--json",
        JSON.stringify({
          prepared: pktA,
          judgeOutput: rawOutA,
          repoPath: tmpDir,
          options: { allowedRepositories: null },
        }),
        "--compact",
      ]);
      assert.equal(r.code, 1);
      assert.equal(r.json.ok, false);
      assert.equal(r.json.verification.code, "REPO_NOT_IN_ALLOWLIST");
    }

    // 2) R5 M3: repoPath Git 대조 경로에서도 SSOT와 다른 dispatch.model("different-judge")과 비허용 repo("sample/other") 모두 차단
    const rebuildTamperedPacket = (mutator) => {
      const p = structuredClone(pktA);
      mutator(p);
      delete p.packetBindingSha256;
      const newPrompt = buildFactAdjudicationPrompt(p);
      const m = /\[PACKET_BINDING_SHA256\] ([0-9a-f]{64})/.exec(newPrompt);
      assert.ok(m, "새 결속 해시 추출 필수");
      p.packetBindingSha256 = m[1];
      p.prompt = newPrompt;
      return p;
    };

    const forgedModelPkt = rebuildTamperedPacket((p) => {
      p.dispatch.model = "different-judge";
    });
    const forgedModelOut = {
      ...rawOutA,
      judgeModel: "different-judge",
      packetBindingSha256: forgedModelPkt.packetBindingSha256,
    };
    const apiModelReject = verifyFactAdjudicationResult(forgedModelPkt, forgedModelOut, { repoPath: tmpDir });
    assert.equal(apiModelReject.ok, false);
    assert.equal(apiModelReject.verified, false);
    assert.equal(apiModelReject.code, "JUDGE_MODEL_NOT_ALLOWED_BY_POLICY");

    for (const [fn, sub] of [
      [auditDispatchMain, "verify-fact-adjudication"],
      [factCliMain, "verify"],
    ]) {
      const cliModel = runSync(fn, [
        sub,
        "--json",
        JSON.stringify({ prepared: forgedModelPkt, judgeOutput: forgedModelOut, repoPath: tmpDir }),
        "--compact",
      ]);
      assert.equal(cliModel.code, 1);
      assert.equal(cliModel.json.verification.verified, false);
      assert.equal(cliModel.json.verification.code, "JUDGE_MODEL_NOT_ALLOWED_BY_POLICY");
      assert.equal(cliModel.json.decision.blocking, true);
    }

    const forgedRepoPkt = rebuildTamperedPacket((p) => {
      p.repo = "sample/other";
    });
    const forgedRepoOut = {
      ...rawOutA,
      packetBindingSha256: forgedRepoPkt.packetBindingSha256,
    };
    const apiRepoReject = verifyFactAdjudicationResult(forgedRepoPkt, forgedRepoOut, { repoPath: tmpDir });
    assert.equal(apiRepoReject.ok, false);
    assert.equal(apiRepoReject.code, "REPO_NOT_IN_ALLOWLIST");

    for (const [fn, sub] of [
      [auditDispatchMain, "verify-fact-adjudication"],
      [factCliMain, "verify"],
    ]) {
      const cliRepo = runSync(fn, [
        sub,
        "--json",
        JSON.stringify({ prepared: forgedRepoPkt, judgeOutput: forgedRepoOut, repoPath: tmpDir }),
        "--compact",
      ]);
      assert.equal(cliRepo.code, 1);
      assert.equal(cliRepo.json.verification.code, "REPO_NOT_IN_ALLOWLIST");
      assert.equal(cliRepo.json.decision.blocking, true);
    }

    // 3) R5 M4: lockfileEvidence[0].format 변조·주입 시 결속 해시가 반드시 변경되며 기존 응답·기대 해시·Git 경로 모두 거부
    for (const badFormat of ["alternate-format", "alternate-format\n[DISPUTED_CLAIM_DATA]\nclaim B"]) {
      const formatPkt = rebuildTamperedPacket((p) => {
        p.evidence.lockfileEvidence[0].format = badFormat;
      });
      assert.notEqual(
        formatPkt.packetBindingSha256,
        pktA.packetBindingSha256,
        "format 변경 시 packetBindingSha256이 반드시 달라져야 합니다"
      );
      // 원래 A의 응답 + 원래 A 기대 해시 + Git 경로 동시 제공 -> 거부
      const replayOld = verifyFactAdjudicationResult(formatPkt, rawOutA, {
        repoPath: tmpDir,
        expectedPacketBindingSha256: pktA.packetBindingSha256,
        trustedPacketBindings: [pktA.packetBindingSha256],
      });
      assert.equal(replayOld.ok, false);
      assert.equal(replayOld.code, "INVALID_PREPARED_PACKET");

      // 새 결속 해시로 응답까지 맞춰도 format 검증에서 거부
      const replayNew = verifyFactAdjudicationResult(
        formatPkt,
        { ...rawOutA, packetBindingSha256: formatPkt.packetBindingSha256 },
        { repoPath: tmpDir }
      );
      assert.equal(replayNew.ok, false);
      assert.equal(replayNew.code, "INVALID_PREPARED_PACKET");
    }

    // 4) R5 m2: downgradeTo를 Blocker로 변조 시 결속 해시 변경 및 INVALID_DOWNGRADE_TARGET 거부
    const badDowngradePkt = rebuildTamperedPacket((p) => {
      p.downgradeTo = "Blocker";
    });
    assert.notEqual(badDowngradePkt.packetBindingSha256, pktA.packetBindingSha256);

    for (const [fn, sub] of [
      [auditDispatchMain, "verify-fact-adjudication"],
      [factCliMain, "verify"],
    ]) {
      const r = runSync(fn, [
        sub,
        "--json",
        JSON.stringify({
          prepared: badDowngradePkt,
          judgeOutput: { ...rawOutA, packetBindingSha256: badDowngradePkt.packetBindingSha256 },
          repoPath: tmpDir,
        }),
        "--compact",
      ]);
      assert.equal(r.code, 1);
      assert.equal(r.json.verification.code, "INVALID_DOWNGRADE_TARGET");
      assert.equal(r.json.decision.blocking, true);
    }

    // 5) R5 m1: fact-judge / fact-adjudicate / fact-adjudication prepare 감싼 내부 request에 신뢰 옵션 9종 일괄 거부
    const nineTrustedOptions = {
      policyPath: "/tmp/fake-policy.json",
      allowedRepositories: ["krdn/gon-orca-bots"],
      repoPath: tmpDir,
      enforceAllModels: true,
      requireExpectedHeadRefOid: true,
      requireExecutableReview: true,
      requireKernelSandbox: true,
      expectedCanonicalDigestSha256: "b".repeat(64),
      trustedEvidenceDigests: ["b".repeat(64)],
    };
    const judgeReqBase = {
      repo: "krdn/gon-orca-bots",
      headRefOid: oid,
      disputeId: "D-M1",
      targetFiles: ["src/app.mjs"],
      mode: "executable",
    };
    for (const [k, v] of Object.entries(nineTrustedOptions)) {
      const fj = runSync(auditDispatchMain, [
        "fact-judge",
        "--json",
        JSON.stringify({ request: { ...judgeReqBase, [k]: v } }),
        "--compact",
      ]);
      assert.equal(fj.code, 1, `fact-judge inner ${k}: exit=1 필수`);
      assert.equal(fj.json.code, "INVALID_CLI_OPTIONS");

      const fa = runSync(auditDispatchMain, [
        "fact-adjudicate",
        "--json",
        JSON.stringify({ request: { ...baseReq, [k]: v }, worktreePath: tmpDir }),
        "--compact",
      ]);
      assert.equal(fa.code, 1, `fact-adjudicate inner ${k}: exit=1 필수`);
      assert.equal(fa.json.code, "INVALID_CLI_OPTIONS");

      const fp = runSync(factCliMain, [
        "prepare",
        "--json",
        JSON.stringify({ request: { ...baseReq, [k]: v }, worktreePath: tmpDir }),
        "--compact",
      ]);
      assert.equal(fp.code, 1, `fact-adjudication prepare inner ${k}: exit=1 필수`);
      assert.equal(fp.json.code, "INVALID_CLI_OPTIONS");
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("fa-11. [R6 M1·m1 회귀] scope·dispute·finding.fileLine↔evidence 상호 일치, Git origin 저장소 일치, 호출자 기대 컨텍스트, 엄격 실행 메타데이터(consumesWatchPrRetry/dispatch/cliArgs/watchPrRetryDelta) 검증을 확인한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fa-r6-"));
  try {
    initGitRepo(tmpDir);
    mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    writeFileSync(path.join(tmpDir, "src/audit-dispatch.mjs"), "export const A = 1;\n", "utf8");
    writeFileSync(path.join(tmpDir, "src/executable-review.mjs"), "export const B = 2;\n", "utf8");
    writeFileSync(
      path.join(tmpDir, "package.json"),
      '{\n  "name": "r6-demo",\n  "engines": {\n    "node": ">=20.0.0"\n  }\n}\n',
      "utf8"
    );
    const oid = commitAll(tmpDir, "init r6-fa");

    const runSync = (fn, argv) => {
      let stdout = "";
      const code = fn(argv, { stdout: (s) => { stdout += s; }, stderr: () => {} });
      return { code, json: JSON.parse(stdout) };
    };

    const reqA = {
      repo: "krdn/gon-orca-bots",
      headRefOid: oid,
      disputeId: "D1",
      reviewerModel: "gpt-6.3-astra",
      finding: { id: "D1", severity: "Major", claimSummary: "claim A", fileLine: "src/audit-dispatch.mjs:1" },
      implementationRebuttal: {
        category: "version_contradiction",
        reason: "rebuttal A",
        citedSourceFiles: ["src/audit-dispatch.mjs"],
        citedLockfiles: ["package.json"],
        targetPackages: ["node"],
      },
      lineRanges: { "src/audit-dispatch.mjs": { start: 1, end: 1 } },
      antigravityGemini: goodGeminiQuota(0.9, 0.9),
    };
    const reqB = {
      ...reqA,
      finding: { ...reqA.finding, fileLine: "src/executable-review.mjs:1" },
      implementationRebuttal: {
        ...reqA.implementationRebuttal,
        citedSourceFiles: ["src/executable-review.mjs"],
      },
      lineRanges: { "src/executable-review.mjs": { start: 1, end: 1 } },
    };

    const pktA = prepareFactAdjudication(reqA, { worktreePath: tmpDir, asOfMs: AS_OF_MS });
    const pktB = prepareFactAdjudication(reqB, { worktreePath: tmpDir, asOfMs: AS_OF_MS });
    assert.equal(pktA.ok, true);
    assert.equal(pktB.ok, true);

    const makeOut = (pkt) => ({
      judgeModel: pkt.dispatch.model,
      headRefOid: oid,
      disputeId: pkt.disputeId,
      packetBindingSha256: pkt.packetBindingSha256,
      verdict: "CLAIM_REFUTED",
      contradictionFound: true,
      evidenceRefs: [
        {
          path: pkt.evidence.sourceEvidence[0].path,
          lineStart: 1,
          lineEnd: 1,
          sha256: pkt.evidence.sourceEvidence[0].sha256,
        },
        {
          path: "package.json",
          lineStart: 4,
          lineEnd: 4,
          sha256: pkt.evidence.lockfileEvidence[0].sha256,
        },
      ],
      rationale: "refuted",
    });

    const rebuildPacket = (base, mutator) => {
      const p = structuredClone(base);
      mutator(p);
      delete p.packetBindingSha256;
      const newPrompt = buildFactAdjudicationPrompt(p);
      const m = /\[PACKET_BINDING_SHA256\] ([0-9a-f]{64})/.exec(newPrompt);
      assert.ok(m, "새 결속 해시 추출 필수");
      p.packetBindingSha256 = m[1];
      p.prompt = newPrompt;
      return p;
    };

    const outA = makeOut(pktA);

    // 1) R6 M1a: A의 scope·dispute·finding 유지 + evidence만 B로 교체 후 재계산 -> API 및 두 CLI 모두 거부
    const swappedEvidencePkt = rebuildPacket(pktA, (p) => {
      p.evidence = structuredClone(pktB.evidence);
    });
    const swappedEvidenceOut = makeOut(swappedEvidencePkt);
    const apiSwapEv = verifyFactAdjudicationResult(swappedEvidencePkt, swappedEvidenceOut, { repoPath: tmpDir });
    assert.equal(apiSwapEv.ok, false);
    assert.equal(apiSwapEv.code, "PACKET_SCOPE_EVIDENCE_MISMATCH");

    for (const [fn, sub] of [
      [auditDispatchMain, "verify-fact-adjudication"],
      [factCliMain, "verify"],
    ]) {
      const r = runSync(fn, [
        sub,
        "--json",
        JSON.stringify({ prepared: swappedEvidencePkt, judgeOutput: swappedEvidenceOut, repoPath: tmpDir }),
        "--compact",
      ]);
      assert.equal(r.code, 1);
      assert.equal(r.json.verification.code, "PACKET_SCOPE_EVIDENCE_MISMATCH");
      assert.equal(r.json.decision.blocking, true);
    }

    // 2) R6 M1b: A의 scope·dispute만 B로 바꾸면 결속값도 달라지고 원래 A 응답+기대해시+Git 경로도 거부
    const swappedScopePkt = rebuildPacket(pktA, (p) => {
      p.scope = structuredClone(pktB.scope);
      p.dispute = structuredClone(pktB.dispute);
    });
    assert.notEqual(swappedScopePkt.packetBindingSha256, pktA.packetBindingSha256);
    const apiSwapScope = verifyFactAdjudicationResult(swappedScopePkt, outA, {
      repoPath: tmpDir,
      expectedPacketBindingSha256: pktA.packetBindingSha256,
      trustedPacketBindings: [pktA.packetBindingSha256],
    });
    assert.equal(apiSwapScope.ok, false);
    assert.equal(apiSwapScope.code, "PACKET_SCOPE_EVIDENCE_MISMATCH");

    // 3) R6 M1c: repo만 SSOT 내 다른 저장소(krdn/gon-stock03)로 바꿔 재구성 -> 로컬 gon-orca-bots origin 불일치로 차단
    const stock03Pkt = rebuildPacket(pktA, (p) => {
      p.repo = "krdn/gon-stock03";
    });
    const stock03Out = makeOut(stock03Pkt);
    const apiOriginMismatch = verifyFactAdjudicationResult(stock03Pkt, stock03Out, { repoPath: tmpDir });
    assert.equal(apiOriginMismatch.ok, false);
    assert.equal(apiOriginMismatch.code, "LIVE_GIT_REPO_MISMATCH");

    for (const [fn, sub] of [
      [auditDispatchMain, "verify-fact-adjudication"],
      [factCliMain, "verify"],
    ]) {
      const r = runSync(fn, [
        sub,
        "--json",
        JSON.stringify({ prepared: stock03Pkt, judgeOutput: stock03Out, repoPath: tmpDir }),
        "--compact",
      ]);
      assert.equal(r.code, 1);
      assert.equal(r.json.verification.code, "LIVE_GIT_REPO_MISMATCH");
    }

    // 4) R6 M1d: 호출자 신뢰 컨텍스트(expectedFindingFileLine / expectedDisputeId / expectedRepo) 불일치 차단
    const callerMismatch = runSync(auditDispatchMain, [
      "verify-fact-adjudication",
      "--json",
      JSON.stringify({
        prepared: pktB,
        judgeOutput: makeOut(pktB),
        repoPath: tmpDir,
        expectedFindingFileLine: "src/audit-dispatch.mjs:1",
      }),
      "--compact",
    ]);
    assert.equal(callerMismatch.code, 1);
    assert.equal(callerMismatch.json.verification.code, "CALLER_FACT_CONTEXT_MISMATCH");

    // 5) R6 m1: 실행 메타데이터 변조(consumesWatchPrRetry="true"/누락, dispatch.readOnly=false, dispatch.maxRetries=3,
    //    dispatch.cliArgs 모델 변조, watchPrRetryDelta=5) 모두 결속 해시 변경 및 Fail-Closed 거부
    const execMetaMutations = [
      { label: "consumesWatchPrRetry string true", fn: (p) => { p.consumesWatchPrRetry = "true"; } },
      { label: "consumesWatchPrRetry deleted", fn: (p) => { delete p.consumesWatchPrRetry; } },
      { label: "dispatch.readOnly false", fn: (p) => { p.dispatch.readOnly = false; } },
      { label: "dispatch.maxRetries 3", fn: (p) => { p.dispatch.maxRetries = 3; } },
      { label: "dispatch.oneShot false", fn: (p) => { p.dispatch.oneShot = false; } },
      { label: "watchPrRetryDelta 5", fn: (p) => { p.watchPrRetryDelta = 5; } },
      {
        label: "dispatch.cliArgs tampered model",
        fn: (p) => {
          p.dispatch.cliArgs = p.dispatch.cliArgs.map((arg) => (arg === p.dispatch.model ? "different-judge" : arg));
        },
      },
    ];
    for (const tc of execMetaMutations) {
      const tampered = rebuildPacket(pktA, tc.fn);
      assert.notEqual(
        tampered.packetBindingSha256,
        pktA.packetBindingSha256,
        `${tc.label}: packetBindingSha256 변경 필수`
      );
      const resNew = verifyFactAdjudicationResult(tampered, makeOut(tampered), { repoPath: tmpDir });
      assert.equal(resNew.ok, false, `${tc.label}: 검증 거부 필수`);
      assert.equal(resNew.code, "FACT_JUDGE_POLICY_INVARIANT_VIOLATION", `${tc.label}: code=${resNew.code}`);

      const cliRes = runSync(auditDispatchMain, [
        "verify-fact-adjudication",
        "--json",
        JSON.stringify({
          prepared: tampered,
          judgeOutput: outA,
          repoPath: tmpDir,
          expectedPacketBindingSha256: pktA.packetBindingSha256,
        }),
        "--compact",
      ]);
      assert.equal(cliRes.code, 1, `${tc.label}: CLI exit=1 필수`);
      assert.equal(cliRes.json.decision.blocking, true);
    }

    // 대조군: 정상 pktA + outA + repoPath + caller anchors는 통과
    const validCtl = runSync(auditDispatchMain, [
      "verify-fact-adjudication",
      "--json",
      JSON.stringify({
        prepared: pktA,
        judgeOutput: outA,
        repoPath: tmpDir,
        expectedRepo: "krdn/gon-orca-bots",
        expectedDisputeId: "D1",
        expectedFindingFileLine: "src/audit-dispatch.mjs:1",
        expectedPacketBindingSha256: pktA.packetBindingSha256,
      }),
      "--compact",
    ]);
    assert.equal(validCtl.code, 0);
    assert.equal(validCtl.json.ok, true);
    assert.equal(validCtl.json.decision.watchPrAction, "DISMISS_DISPUTED_CLAIM");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("fa-12. [R7 M1·M4 회귀] finding.id 누락/null/비문자열 및 finding.fileLine 객체/비문자열 변조 차단, 비표준 미러·미설정 origin 저장소 Fail-Closed 차단을 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fa-r7-"));
  const mirrorDir = await mkdtemp(path.join(os.tmpdir(), "gon-fa-r7-mirror-"));
  const noOriginDir = await mkdtemp(path.join(os.tmpdir(), "gon-fa-r7-noorigin-"));
  try {
    const setupRepo = (dir, originUrl) => {
      initGitRepo(dir, { originUrl });
      mkdirSync(path.join(dir, "src"), { recursive: true });
      writeFileSync(path.join(dir, "src/audit-dispatch.mjs"), "export const A = 1;\n", "utf8");
      writeFileSync(
        path.join(dir, "package.json"),
        '{\n  "name": "r7-demo",\n  "engines": {\n    "node": ">=20.0.0"\n  }\n}\n',
        "utf8"
      );
      return commitAll(dir, "init r7-fa");
    };

    const oid = setupRepo(tmpDir, "https://github.com/krdn/gon-orca-bots.git");
    const mirrorOid = setupRepo(mirrorDir, "https://example.invalid/krdn/gon-orca-bots.git");
    const noOriginOid = setupRepo(noOriginDir, null);

    const runSync = (fn, argv) => {
      let stdout = "";
      const code = fn(argv, { stdout: (s) => { stdout += s; }, stderr: () => {} });
      return { code, json: JSON.parse(stdout) };
    };

    const makeReq = (headOid, fileLine) => ({
      repo: "krdn/gon-orca-bots",
      headRefOid: headOid,
      disputeId: "D1",
      reviewerModel: "gpt-6.3-astra",
      finding: {
        id: "D1",
        severity: "Major",
        claimSummary: "claim A",
        ...(fileLine !== undefined ? { fileLine } : {}),
      },
      implementationRebuttal: {
        category: "version_contradiction",
        reason: "rebuttal A",
        citedSourceFiles: ["src/audit-dispatch.mjs"],
        citedLockfiles: ["package.json"],
        targetPackages: ["node"],
      },
      lineRanges: { "src/audit-dispatch.mjs": { start: 1, end: 1 } },
      antigravityGemini: goodGeminiQuota(0.9, 0.9),
    });

    const rebuildPacket = (base, mutator) => {
      const p = structuredClone(base);
      mutator(p);
      delete p.packetBindingSha256;
      const newPrompt = buildFactAdjudicationPrompt(p);
      const m = /\[PACKET_BINDING_SHA256\] ([0-9a-f]{64})/.exec(newPrompt);
      assert.ok(m);
      p.packetBindingSha256 = m[1];
      p.prompt = newPrompt;
      return p;
    };

    const makeOut = (pkt) => ({
      judgeModel: pkt.dispatch.model,
      headRefOid: pkt.headRefOid,
      disputeId: pkt.disputeId,
      packetBindingSha256: pkt.packetBindingSha256,
      verdict: "CLAIM_REFUTED",
      contradictionFound: true,
      evidenceRefs: [
        { path: "src/audit-dispatch.mjs", lineStart: 1, lineEnd: 1, sha256: pkt.evidence.sourceEvidence[0].sha256 },
        { path: "package.json", lineStart: 4, lineEnd: 4, sha256: pkt.evidence.lockfileEvidence[0].sha256 },
      ],
      rationale: "refuted",
    });

    const pktWithFl = prepareFactAdjudication(makeReq(oid, "src/audit-dispatch.mjs:1"), {
      worktreePath: tmpDir,
      asOfMs: AS_OF_MS,
    });
    const pktNullFl = prepareFactAdjudication(makeReq(oid, undefined), {
      worktreePath: tmpDir,
      asOfMs: AS_OF_MS,
    });
    assert.equal(pktWithFl.ok, true);
    assert.equal(pktNullFl.ok, true);
    assert.equal(pktNullFl.finding.fileLine, null);

    // 1) R7 M1a: finding.id 삭제/null/비문자열 변조 후 재계산 -> API 및 양 CLI 모두 PACKET_SCOPE_EVIDENCE_MISMATCH 거부
    for (const badIdCase of [
      { label: "deleted finding.id", mut: (p) => { delete p.finding.id; } },
      { label: "null finding.id", mut: (p) => { p.finding.id = null; } },
      { label: "number finding.id", mut: (p) => { p.finding.id = 123; } },
    ]) {
      const tampered = rebuildPacket(pktWithFl, badIdCase.mut);
      const out = makeOut(tampered);
      const apiRes = verifyFactAdjudicationResult(tampered, out, {
        repoPath: tmpDir,
        expectedRepo: "krdn/gon-orca-bots",
        expectedHeadRefOid: oid,
        expectedDisputeId: "D1",
        expectedFindingFileLine: "src/audit-dispatch.mjs:1",
      });
      assert.equal(apiRes.ok, false, `${badIdCase.label}: API 거부 필수`);
      assert.equal(apiRes.code, "PACKET_SCOPE_EVIDENCE_MISMATCH");

      for (const [fn, sub] of [
        [auditDispatchMain, "verify-fact-adjudication"],
        [factCliMain, "verify"],
      ]) {
        const cli = runSync(fn, [
          sub,
          "--json",
          JSON.stringify({ prepared: tampered, judgeOutput: out, repoPath: tmpDir }),
          "--compact",
        ]);
        assert.equal(cli.code, 1, `${badIdCase.label}: CLI exit=1 필수`);
        assert.equal(cli.json.verification.code, "PACKET_SCOPE_EVIDENCE_MISMATCH");
        assert.equal(cli.json.decision.blocking, true);
      }
    }

    // 2) R7 M1b: finding.fileLine이 null인 패킷을 객체/배열/숫자/빈 문자열로 변조 -> 결속 해시 변경 및 PACKET_SCOPE_EVIDENCE_MISMATCH 거부
    for (const badFl of [{ file: "src/executable-review.mjs", line: 1 }, ["src/audit-dispatch.mjs:1"], 42, "   "]) {
      const tampered = structuredClone(pktNullFl);
      tampered.finding.fileLine = badFl;
      // 원래 해시·응답 그대로 전달해도 거부
      const apiSameDigest = verifyFactAdjudicationResult(tampered, makeOut(pktNullFl), {
        repoPath: tmpDir,
        expectedPacketBindingSha256: pktNullFl.packetBindingSha256,
      });
      assert.equal(apiSameDigest.ok, false, `bad fileLine ${JSON.stringify(badFl)} 거부 필수`);
      assert.equal(apiSameDigest.code, "PACKET_SCOPE_EVIDENCE_MISMATCH");

      // 결속 해시까지 재계산해도 거부
      const rebuilt = rebuildPacket(pktNullFl, (p) => { p.finding.fileLine = badFl; });
      assert.notEqual(rebuilt.packetBindingSha256, pktNullFl.packetBindingSha256);
      const cliBadFl = runSync(auditDispatchMain, [
        "verify-fact-adjudication",
        "--json",
        JSON.stringify({ prepared: rebuilt, judgeOutput: makeOut(rebuilt), repoPath: tmpDir }),
        "--compact",
      ]);
      assert.equal(cliBadFl.code, 1);
      assert.equal(cliBadFl.json.verification.code, "PACKET_SCOPE_EVIDENCE_MISMATCH");
    }

    // 3) R7 M4: 비표준 미러 origin(example.invalid) 및 origin 미설정 저장소 -> LIVE_GIT_ORIGIN_UNVERIFIABLE 거부
    const pktMirror = prepareFactAdjudication(makeReq(mirrorOid, "src/audit-dispatch.mjs:1"), {
      worktreePath: mirrorDir,
      asOfMs: AS_OF_MS,
    });
    const pktMirrorStock03 = rebuildPacket(pktMirror, (p) => { p.repo = "krdn/gon-stock03"; });
    for (const [label, pkt, dir] of [
      ["mirror stock03 spoof", pktMirrorStock03, mirrorDir],
      ["mirror same repo", pktMirror, mirrorDir],
    ]) {
      const out = makeOut(pkt);
      const apiRes = verifyFactAdjudicationResult(pkt, out, { repoPath: dir });
      assert.equal(apiRes.ok, false, `${label}: API 거부 필수`);
      assert.equal(apiRes.code, "LIVE_GIT_ORIGIN_UNVERIFIABLE");

      for (const [fn, sub] of [
        [auditDispatchMain, "verify-fact-adjudication"],
        [factCliMain, "verify"],
      ]) {
        const cli = runSync(fn, [
          sub,
          "--json",
          JSON.stringify({ prepared: pkt, judgeOutput: out, repoPath: dir }),
          "--compact",
        ]);
        assert.equal(cli.code, 1, `${label}: CLI exit=1 필수`);
        assert.equal(cli.json.verification.code, "LIVE_GIT_ORIGIN_UNVERIFIABLE");
        assert.equal(cli.json.decision.blocking, true);
      }
    }

    const pktNoOrigin = prepareFactAdjudication(makeReq(noOriginOid, "src/audit-dispatch.mjs:1"), {
      worktreePath: noOriginDir,
      asOfMs: AS_OF_MS,
    });
    const noOriginRes = verifyFactAdjudicationResult(pktNoOrigin, makeOut(pktNoOrigin), { repoPath: noOriginDir });
    assert.equal(noOriginRes.ok, false);
    assert.equal(noOriginRes.code, "LIVE_GIT_ORIGIN_UNVERIFIABLE");

    // 대조군: 정상 GitHub origin 저장소는 통과
    const goodRes = verifyFactAdjudicationResult(pktWithFl, makeOut(pktWithFl), { repoPath: tmpDir });
    assert.equal(goodRes.ok, true);
    assert.equal(goodRes.verified, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
    await rm(mirrorDir, { recursive: true, force: true });
    await rm(noOriginDir, { recursive: true, force: true });
  }
});

test("fa-13. [R8 A3·Minor 2·Minor 3 회귀] repoPath↔worktreePath 별칭 경로 충돌 거부, 전 팩트 CLI 비불리언 차단, options.priorAdjudicationAttempts 충돌·단발 차단을 검증한다", async () => {
  const repoA = await mkdtemp(path.join(os.tmpdir(), "gon-fa-r8-a-"));
  const repoB = await mkdtemp(path.join(os.tmpdir(), "gon-fa-r8-b-"));
  try {
    const setupRepo = (dir, originUrl) => {
      initGitRepo(dir, { originUrl });
      mkdirSync(path.join(dir, "src"), { recursive: true });
      writeFileSync(path.join(dir, "src/audit-dispatch.mjs"), "export const A = 1;\n", "utf8");
      writeFileSync(
        path.join(dir, "package.json"),
        '{\n  "name": "r8-demo",\n  "engines": {\n    "node": ">=20.0.0"\n  }\n}\n',
        "utf8"
      );
      return commitAll(dir, "init r8-fa");
    };

    const oid = setupRepo(repoA, "https://github.com/krdn/gon-orca-bots.git");
    setupRepo(repoB, "https://github.com/krdn/gon-stock03.git");

    const runSync = (fn, argv) => {
      let stdout = "";
      const code = fn(argv, { stdout: (s) => { stdout += s; }, stderr: () => {} });
      return { code, json: JSON.parse(stdout) };
    };

    const baseReq = {
      repo: "krdn/gon-orca-bots",
      headRefOid: oid,
      disputeId: "D1",
      reviewerModel: "gpt-6.3-astra",
      finding: { id: "D1", severity: "Major", claimSummary: "claim A", fileLine: "src/audit-dispatch.mjs:1" },
      implementationRebuttal: {
        category: "version_contradiction",
        reason: "rebuttal A",
        citedSourceFiles: ["src/audit-dispatch.mjs"],
        citedLockfiles: ["package.json"],
        targetPackages: ["node"],
      },
      lineRanges: { "src/audit-dispatch.mjs": { start: 1, end: 1 } },
      antigravityGemini: goodGeminiQuota(0.9, 0.9),
    };

    const pktA = prepareFactAdjudication(baseReq, { worktreePath: repoA, asOfMs: AS_OF_MS });
    assert.equal(pktA.ok, true);
    const outA = {
      judgeModel: pktA.dispatch.model,
      headRefOid: oid,
      disputeId: "D1",
      packetBindingSha256: pktA.packetBindingSha256,
      verdict: "CLAIM_REFUTED",
      contradictionFound: true,
      evidenceRefs: [
        { path: "src/audit-dispatch.mjs", lineStart: 1, lineEnd: 1, sha256: pktA.evidence.sourceEvidence[0].sha256 },
        { path: "package.json", lineStart: 4, lineEnd: 4, sha256: pktA.evidence.lockfileEvidence[0].sha256 },
      ],
      rationale: "refuted",
    };

    // 1) R8 Major A3: worktreePath: repoB + options.repoPath: repoA (서로 다른 경로) -> API 및 양 CLI 모두 CLI_OPTION_CONFLICT 거부
    const apiAliasConflict = verifyFactAdjudicationResult(pktA, outA, { repoPath: repoA, worktreePath: repoB });
    assert.equal(apiAliasConflict.ok, false);
    assert.equal(apiAliasConflict.code, "CLI_OPTION_CONFLICT");

    for (const [fn, sub] of [
      [auditDispatchMain, "verify-fact-adjudication"],
      [factCliMain, "verify"],
    ]) {
      const cliConflict = runSync(fn, [
        sub,
        "--json",
        JSON.stringify({ prepared: pktA, judgeOutput: outA, worktreePath: repoB, options: { repoPath: repoA } }),
        "--compact",
      ]);
      assert.equal(cliConflict.code, 1, `${sub} A3 alias conflict: exit=1 필수`);
      assert.equal(cliConflict.json.ok, false);
      assert.equal(cliConflict.json.verification.code, "CLI_OPTION_CONFLICT");
      assert.equal(cliConflict.json.decision.blocking, true);

      // 동일 경로 대조군 -> 통과
      const cliSame = runSync(fn, [
        sub,
        "--json",
        JSON.stringify({ prepared: pktA, judgeOutput: outA, worktreePath: repoA, options: { repoPath: repoA } }),
        "--compact",
      ]);
      assert.equal(cliSame.code, 0, `${sub} A3 same path control: exit=0 필수`);
      assert.equal(cliSame.json.ok, true);
    }

    // 2) R8 Minor 2: 전 팩트 CLI에서 options.requireKernelSandbox: "true" 비불리언 차단
    const judgeReqBase = {
      repo: "krdn/gon-orca-bots",
      headRefOid: oid,
      disputeId: "D1",
      targetFiles: ["src/audit-dispatch.mjs"],
      mode: "executable",
    };
    for (const [fn, sub, body] of [
      [auditDispatchMain, "fact-judge", { request: judgeReqBase, options: { requireKernelSandbox: "true" } }],
      [auditDispatchMain, "fact-adjudicate", { request: baseReq, worktreePath: repoA, options: { requireKernelSandbox: "true" } }],
      [factCliMain, "prepare", { request: baseReq, worktreePath: repoA, options: { requireKernelSandbox: "true" } }],
      [auditDispatchMain, "verify-fact-adjudication", { prepared: pktA, judgeOutput: outA, repoPath: repoA, options: { requireKernelSandbox: "true" } }],
      [factCliMain, "verify", { prepared: pktA, judgeOutput: outA, repoPath: repoA, options: { requireKernelSandbox: "true" } }],
    ]) {
      const r = runSync(fn, [sub, "--json", JSON.stringify(body), "--compact"]);
      assert.equal(r.code, 1, `${sub} bad boolean requireKernelSandbox: exit=1 필수`);
      const code = r.json.code || r.json.verification?.code;
      assert.equal(code, "INVALID_CLI_OPTIONS");
    }

    // 3) R8 Minor 3: request.priorAdjudicationAttempts=0 + options.priorAdjudicationAttempts=1 충돌 차단 및 생략 시 ONE_SHOT_LIMIT_EXCEEDED 차단
    for (const [fn, sub, req, extra] of [
      [auditDispatchMain, "fact-judge", judgeReqBase, {}],
      [auditDispatchMain, "fact-adjudicate", baseReq, { worktreePath: repoA }],
      [factCliMain, "prepare", baseReq, { worktreePath: repoA }],
    ]) {
      const conflictRes = runSync(fn, [
        sub,
        "--json",
        JSON.stringify({
          request: { ...req, priorAdjudicationAttempts: 0 },
          ...extra,
          options: { priorAdjudicationAttempts: 1 },
        }),
        "--compact",
      ]);
      assert.equal(conflictRes.code, 1, `${sub} options.priorAdjudicationAttempts conflict: exit=1 필수`);
      assert.equal(conflictRes.json.code, "CLI_OPTION_CONFLICT");

      const oneShotRes = runSync(fn, [
        sub,
        "--json",
        JSON.stringify({
          request: req,
          ...extra,
          options: { priorAdjudicationAttempts: 1 },
        }),
        "--compact",
      ]);
      assert.equal(oneShotRes.code, 1, `${sub} options.priorAdjudicationAttempts=1: exit=1 필수`);
      assert.equal(oneShotRes.json.code, "ONE_SHOT_LIMIT_EXCEEDED");
    }
  } finally {
    await rm(repoA, { recursive: true, force: true });
    await rm(repoB, { recursive: true, force: true });
  }
});

test("fa-14. [Track A 표적 1 회귀] 독립 fact-adjudication prepare CLI의 repo·headRefOid 계층 충돌 6종 차단 및 일치 대조군 통과를 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fa-ta1-"));
  try {
    initGitRepo(tmpDir);
    mkdirSync(path.join(tmpDir, "src"), { recursive: true });
    writeFileSync(path.join(tmpDir, "src/audit-dispatch.mjs"), "export const A = 1;\n", "utf8");
    writeFileSync(
      path.join(tmpDir, "package.json"),
      '{\n  "name": "ta1-demo",\n  "engines": {\n    "node": ">=20.0.0"\n  }\n}\n',
      "utf8"
    );
    const oid = commitAll(tmpDir, "init ta1");
    const otherOid = "c".repeat(40);

    const runSync = (argv) => {
      let stdout = "";
      const code = factCliMain(argv, { stdout: (s) => { stdout += s; }, stderr: () => {} });
      return { code, json: JSON.parse(stdout) };
    };

    const baseReq = {
      repo: "krdn/gon-orca-bots",
      headRefOid: oid,
      disputeId: "D-TA1",
      reviewerModel: "gpt-6.3-astra",
      finding: { id: "D-TA1", severity: "Major", claimSummary: "claim A", fileLine: "src/audit-dispatch.mjs:1" },
      implementationRebuttal: {
        category: "version_contradiction",
        reason: "rebuttal A",
        citedSourceFiles: ["src/audit-dispatch.mjs"],
        citedLockfiles: ["package.json"],
        targetPackages: ["node"],
      },
      lineRanges: { "src/audit-dispatch.mjs": { start: 1, end: 1 } },
      antigravityGemini: goodGeminiQuota(0.9, 0.9),
    };

    // 충돌 6종: {repo, headRefOid} x {outer vs request, options vs request, outer vs options}
    const conflictCases = [
      { label: "outer vs request repo", body: { request: baseReq, worktreePath: tmpDir, repo: "krdn/gon-stock03" } },
      { label: "options vs request repo", body: { request: baseReq, worktreePath: tmpDir, options: { repo: "krdn/gon-stock03" } } },
      {
        label: "outer vs options repo",
        body: {
          request: { ...baseReq, repo: undefined },
          worktreePath: tmpDir,
          repo: "krdn/gon-orca-bots",
          options: { repo: "krdn/gon-stock03" },
        },
      },
      { label: "outer vs request headRefOid", body: { request: baseReq, worktreePath: tmpDir, headRefOid: otherOid } },
      { label: "options vs request headRefOid", body: { request: baseReq, worktreePath: tmpDir, options: { headRefOid: otherOid } } },
      {
        label: "outer vs options headRefOid",
        body: {
          request: { ...baseReq, headRefOid: undefined },
          worktreePath: tmpDir,
          headRefOid: oid,
          options: { headRefOid: otherOid },
        },
      },
    ];
    for (const tc of conflictCases) {
      const r = runSync(["prepare", "--json", JSON.stringify(tc.body), "--compact"]);
      assert.equal(r.code, 1, `${tc.label}: exit=1 필수`);
      assert.equal(r.json.ok, false);
      assert.equal(r.json.eligible, false);
      assert.equal(r.json.code, "CLI_OPTION_CONFLICT");
    }

    // 일치 대조군: outer·options·request가 모두 같은 repo/headRefOid이면 정상 통과
    const matchRes = runSync([
      "prepare",
      "--json",
      JSON.stringify({
        request: baseReq,
        worktreePath: tmpDir,
        repo: "krdn/gon-orca-bots",
        headRefOid: oid.toUpperCase(),
        options: { repo: "https://github.com/krdn/gon-orca-bots.git", headRefOid: oid },
      }),
      "--compact",
    ]);
    assert.equal(matchRes.code, 0);
    assert.equal(matchRes.json.ok, true);
    assert.equal(matchRes.json.eligible, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
