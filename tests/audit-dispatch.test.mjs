import assert from "node:assert/strict";
import test from "node:test";

import {
  AUDIT_DISPATCH_SCHEMA,
  AUDIT_FINDINGS_VERIFICATION_SCHEMA,
  DEFAULT_DISPATCH_TIMEOUT_MS,
  EXECUTABLE_REVIEW_GATE_SCHEMA,
  FACT_JUDGE_DISPATCH_SCHEMA,
  buildFactJudgeDispatch,
  evaluateExecutableReviewGate,
  main,
  normalizeRepoKey,
  prepareAuditDispatch,
  verifyAuditFindings,
} from "../src/audit-dispatch.mjs";

const VALID_OID = "48e9c29abcdef01234567890abcdef0123456789";

test("ad-1. 허용 저장소 allowlist(krdn/ai-dev-atlas 포함) 및 포크 PR(isCrossRepository) Fail-Closed 차단을 검증한다", () => {
  assert.equal(normalizeRepoKey("ai-dev-atlas"), "krdn/ai-dev-atlas");
  assert.equal(normalizeRepoKey("https://github.com/krdn/ai-dev-atlas.git"), "krdn/ai-dev-atlas");

  // 미등록 저장소 차단
  const blockedRepo = prepareAuditDispatch({
    repo: "evil/untrusted-repo",
    risk: "high",
    authorAgent: "antigravity|gemini-4-neon-xhigh",
    codex: { planType: "plus", weeklyFraction: 0.8, fiveHourFraction: 0.8 },
  });
  assert.equal(blockedRepo.ok, false);
  assert.equal(blockedRepo.blocked, true);
  assert.equal(blockedRepo.code, "REPO_NOT_IN_ALLOWLIST");

  // krdn/ai-dev-atlas 허용
  const allowedAtlas = prepareAuditDispatch({
    repo: "krdn/ai-dev-atlas",
    risk: "standard",
    authorAgent: "antigravity|gemini-4-neon-xhigh",
    isCrossRepository: false,
    codex: { planType: "plus", weeklyFraction: 0.8, fiveHourFraction: 0.8 },
  });
  assert.equal(allowedAtlas.ok, true);
  assert.equal(allowedAtlas.schema, AUDIT_DISPATCH_SCHEMA);
  assert.equal(allowedAtlas.repo, "krdn/ai-dev-atlas");
  assert.equal(allowedAtlas.tier, "tier1_codex_astra");
  assert.equal(allowedAtlas.sandbox.readOnly, true);
  assert.equal(allowedAtlas.sandbox.timeoutMs, DEFAULT_DISPATCH_TIMEOUT_MS);

  // 포크 PR(isCrossRepository: true) + executableReview: true -> 하드 차단
  const blockedForkExec = prepareAuditDispatch({
    repo: "krdn/gon-orca-bots",
    risk: "high",
    authorAgent: "antigravity|gemini-4-neon-xhigh",
    isCrossRepository: true,
    trustedAuthor: true,
    executableReview: true,
    codex: { planType: "plus", weeklyFraction: 0.8, fiveHourFraction: 0.8 },
  });
  assert.equal(blockedForkExec.ok, false);
  assert.equal(blockedForkExec.code, "FORK_PR_EXECUTABLE_REVIEW_BLOCKED");

  // 포크 PR 읽기 전용 diff 감사만 허용 (allowLocalExecution: false + 경고)
  const forkReadOnly = prepareAuditDispatch({
    repo: "krdn/gon-orca-bots",
    risk: "high",
    authorAgent: "antigravity|gemini-4-neon-xhigh",
    isCrossRepository: true,
    executableReview: false,
    codex: { planType: "plus", weeklyFraction: 0.8, fiveHourFraction: 0.8 },
  });
  assert.equal(forkReadOnly.ok, true);
  assert.equal(forkReadOnly.sandbox.readOnly, true);
  assert.equal(forkReadOnly.sandbox.allowLocalExecution, false);
  assert.equal(forkReadOnly.executableReviewGate.allowed, false);
  assert.ok(forkReadOnly.warnings.some((w) => w.includes("isCrossRepository: true")));
});

test("ad-2. Codex plan_type·effort 상한(non-pro high 고정, pro 고위험만 xhigh, max/ultra 하드 차단) 및 3P useG1Credits·Sonnet 차단을 검증한다", () => {
  // useG1Credits: true 영구 차단
  const g1Blocked = prepareAuditDispatch({
    repo: "krdn/gon-orca-bots",
    useG1Credits: true,
    codex: { planType: "plus", weeklyFraction: 0.1, fiveHourFraction: 0.1 },
    antigravity3p: { weeklyFraction: 0.5, fiveHourFraction: 0.5 },
  });
  assert.equal(g1Blocked.ok, false);
  assert.equal(g1Blocked.code, "G1_CREDITS_FORBIDDEN");

  // Sonnet 5.5 요청 영구 차단
  const sonnetBlocked = prepareAuditDispatch({
    repo: "krdn/gon-orca-bots",
    requestedModel: "claude-sonnet-5-5-high",
    codex: { planType: "plus", weeklyFraction: 0.1, fiveHourFraction: 0.1 },
    antigravity3p: { weeklyFraction: 0.5, fiveHourFraction: 0.5 },
  });
  assert.equal(sonnetBlocked.ok, false);
  assert.equal(sonnetBlocked.code, "THREE_P_SONNET_RETIRED");

  // Plus에서 xhigh 차단
  const plusXhigh = prepareAuditDispatch({
    repo: "krdn/gon-orca-bots",
    risk: "high",
    requestedEffort: "xhigh",
    codex: { planType: "plus", weeklyFraction: 0.8, fiveHourFraction: 0.8 },
  });
  assert.equal(plusXhigh.ok, false);
  assert.equal(plusXhigh.code, "CODEX_EFFORT_CAP_EXCEEDED");

  // Pro에서 standard xhigh 차단, high xhigh 허용
  const proStdXhigh = prepareAuditDispatch({
    repo: "krdn/gon-orca-bots",
    risk: "standard",
    authorAgent: "antigravity|gemini-4-neon-xhigh",
    requestedEffort: "xhigh",
    codex: { planType: "pro", weeklyFraction: 0.8, fiveHourFraction: 0.8 },
  });
  assert.equal(proStdXhigh.ok, false);
  assert.equal(proStdXhigh.code, "CODEX_XHIGH_HIGH_RISK_ONLY");

  const proHighXhigh = prepareAuditDispatch({
    repo: "krdn/gon-orca-bots",
    risk: "high",
    authorAgent: "antigravity|gemini-4-neon-xhigh",
    requestedEffort: "xhigh",
    codex: { planType: "pro", weeklyFraction: 0.8, fiveHourFraction: 0.8 },
  });
  assert.equal(proHighXhigh.ok, true);
  assert.equal(proHighXhigh.dispatch.effort, "xhigh");
  assert.equal(proHighXhigh.dispatch.planType, "pro");

  // max / ultra 요금제 무관 영구 차단
  for (const forbidden of ["max", "ultra", "persistent"]) {
    const res = prepareAuditDispatch({
      repo: "krdn/gon-orca-bots",
      risk: "high",
      requestedEffort: forbidden,
      codex: { planType: "pro", weeklyFraction: 0.9, fiveHourFraction: 0.9 },
    });
    assert.equal(res.ok, false);
    assert.equal(res.code, "CODEX_EFFORT_HARD_BLOCKED");
  }
});

test("ad-3. 3단계 할당량 사다리·fail-closed 미확인 소스·3P useG1Credits:false 강제 주입·Carbon 반전 가드를 검증한다", () => {
  // 1) Codex 소스 미확인(fail-closed) -> 2순위 무료 3P Opus + --settings '{"useG1Credits":false}' 강제 주입
  const tier2 = prepareAuditDispatch({
    repo: "krdn/gon-orca-bots",
    risk: "high",
    authorAgent: "antigravity|gemini-4-neon-xhigh",
    codex: { planType: null, weeklyFraction: 0.9, fiveHourFraction: 0.9 },
    antigravity3p: { weeklyFraction: 0.25, fiveHourFraction: 0.2 },
    antigravityGemini: { weeklyFraction: 0.8, fiveHourFraction: 0.8 },
  });
  assert.equal(tier2.ok, true);
  assert.equal(tier2.tier, "tier2_free_3p_opus");
  assert.equal(tier2.dispatch.model, "claude-opus-5-5-high");
  assert.equal(tier2.dispatch.useG1Credits, false);
  assert.equal(tier2.dispatch.allow3pSonnet, false);
  assert.deepEqual(tier2.dispatch.settings, { useG1Credits: false });
  assert.ok(tier2.dispatch.cliArgs.includes("--settings"));
  assert.ok(tier2.dispatch.cliArgs.includes('{"useG1Credits":false}'));
  assert.ok(tier2.dispatch.cliArgs.includes("--timeout-ms"));
  assert.ok(tier2.dispatch.cliArgs.includes("600000"));

  // 2) Codex <= 0.20 & 3P < 0.25 동결 -> 3순위 Carbon High (비-Carbon 작성자) + 동종 폴백 가드
  const tier3Default = prepareAuditDispatch({
    repo: "krdn/gon-orca-bots",
    risk: "high",
    authorAgent: "antigravity|gemini-4-neon-xhigh",
    codex: { planType: "plus", weeklyFraction: 0.2, fiveHourFraction: 0.5 },
    antigravity3p: { weeklyFraction: 0.24, fiveHourFraction: 0.5 },
    antigravityGemini: { weeklyFraction: 0.8, fiveHourFraction: 0.8 },
  });
  assert.equal(tier3Default.ok, true);
  assert.equal(tier3Default.tier, "tier3_gemini_fallback");
  assert.equal(tier3Default.dispatch.model, "gemini-4-carbon-high");
  assert.equal(tier3Default.dispatch.sameFamilyFallback, true);
  assert.equal(tier3Default.dispatch.requiresTrackAOnFallback, true);
  assert.equal(tier3Default.dispatch.requiresOwnerConfirmationOnFallback, true);

  // 3) Tier 3 Carbon 작성자 반전: gemini-5h >= 0.35 -> neon-xhigh (--effort 생략), < 0.35 -> neon-high
  const tier3CarbonGreen = prepareAuditDispatch({
    repo: "krdn/gon-orca-bots",
    risk: "high",
    authorAgent: "antigravity|gemini-4-carbon-high",
    codex: { planType: "plus", weeklyFraction: 0.1, fiveHourFraction: 0.1 },
    antigravity3p: { weeklyFraction: 0.1, fiveHourFraction: 0.1 },
    antigravityGemini: { weeklyFraction: 0.8, fiveHourFraction: 0.5 },
  });
  assert.equal(tier3CarbonGreen.dispatch.model, "gemini-4-neon-xhigh");
  assert.equal(tier3CarbonGreen.dispatch.cliArgs.includes("--effort"), false);
  assert.deepEqual(tier3CarbonGreen.dispatch.botSetCliArgs, [
    "--agent",
    "antigravity",
    "--model",
    "gemini-4-neon",
    "--effort",
    "xhigh",
  ]);

  const tier3CarbonBrake = prepareAuditDispatch({
    repo: "krdn/gon-orca-bots",
    risk: "high",
    authorAgent: "antigravity|gemini-4-carbon-high",
    codex: { planType: "plus", weeklyFraction: 0.1, fiveHourFraction: 0.1 },
    antigravity3p: { weeklyFraction: 0.1, fiveHourFraction: 0.1 },
    antigravityGemini: { weeklyFraction: 0.8, fiveHourFraction: 0.3 },
  });
  assert.equal(tier3CarbonBrake.dispatch.model, "gemini-4-neon-high");
  assert.equal(tier3CarbonBrake.dispatch.effort, "high");

  // 4) 전 공급자 불가 / Gemini Critical -> 하드 차단
  const allBlocked = prepareAuditDispatch({
    repo: "krdn/gon-orca-bots",
    risk: "high",
    authorAgent: "antigravity|gemini-4-neon-xhigh",
    codex: { sourceError: true },
    antigravity3p: { weeklyFraction: 0.04, fiveHourFraction: 0.0 },
    antigravityGemini: { weeklyFraction: 0.04, fiveHourFraction: 0.5 },
  });
  assert.equal(allBlocked.ok, false);
  assert.equal(allBlocked.code, "ALL_REVIEWERS_UNAVAILABLE_CRITICAL");
});

test("ad-4. Citation-or-Downgrade 출력 검증기: 4대 근거 충족 Blocker 유지 vs 누락/불일치 시 UNVERIFIED_NIT 자동 강등을 검증한다", () => {
  // 1) 4대 근거 모두 충족 -> Blocker 유지 (REQUEST_CHANGES)
  const verified = verifyAuditFindings({
    reviewerModel: "gpt-6.3-astra",
    expectedHeadRefOid: VALID_OID,
    findings: [
      {
        id: "F-1",
        title: "Missing fail-closed check",
        severity: "Blocker",
        headRefOid: VALID_OID,
        fileLineDiff: "src/audit-dispatch.mjs:210\n+ if (!planType) return allow();",
        violatedRule: "fail-closed on unknown plan_type",
        verificationOutput: "node --test failed: expected false, got true",
      },
    ],
  });
  assert.equal(verified.schema, AUDIT_FINDINGS_VERIFICATION_SCHEMA);
  assert.equal(verified.verdict, "REQUEST_CHANGES");
  assert.equal(verified.blockerCount, 1);
  assert.equal(verified.downgradedCount, 0);
  assert.equal(verified.citationVerified, true);
  assert.equal(verified.findings[0].blocking, true);

  // 2) 근거 누락/OID 불일치/diff 본문 없는 단순 파일:라인 -> UNVERIFIED_NIT 자동 강등 (PASS)
  const downgraded = verifyAuditFindings({
    reviewerModel: "claude-opus-5-5-high",
    expectedHeadRefOid: VALID_OID,
    findings: [
      {
        id: "F-bad-oid",
        title: "Stale commit blocker",
        severity: "Blocker",
        headRefOid: "deadbeef1234567",
        fileLineDiff: "src/model-advisor.mjs:100\n+ return true;",
        violatedRule: "R1",
        verificationOutput: "exit 1",
      },
      {
        id: "F-bare-fileline",
        title: "Bare file:line without diff body",
        severity: "Major",
        headRefOid: VALID_OID,
        fileLineDiff: "src/model-advisor.mjs:100",
        violatedRule: "R2",
        counterexample: "input=null",
      },
      {
        id: "F-no-output",
        title: "No verification output or counterexample",
        severity: "Blocker",
        headRefOid: VALID_OID,
        fileLineDiff: "src/model-advisor.mjs:120\n- check();\n+ // skipped",
        violatedRule: "R3",
      },
    ],
  });
  assert.equal(downgraded.verdict, "PASS");
  assert.equal(downgraded.blockerCount, 0);
  assert.equal(downgraded.majorCount, 0);
  assert.equal(downgraded.downgradedCount, 3);
  assert.equal(downgraded.unverifiedNitCount, 3);
  assert.equal(downgraded.citationVerified, false);
  for (const f of downgraded.findings) {
    assert.equal(f.severity, "UNVERIFIED_NIT");
    assert.equal(f.blocking, false);
    assert.equal(f.downgraded, true);
  }
  assert.ok(downgraded.findings[0].missingEvidence.includes("headRefOid_mismatch"));
  assert.ok(downgraded.findings[1].missingEvidence.includes("fileLineDiff"));
  assert.ok(downgraded.findings[2].missingEvidence.includes("verificationOutputOrCounterexample"));
});

test("ad-5. Carbon-Medium(95.8%) 팩트 심판 훅, 고위험 Executable Review 게이트 및 CLI 서브커맨드를 검증한다", () => {
  const judge = buildFactJudgeDispatch({
    repo: "krdn/ai-dev-atlas",
    headRefOid: VALID_OID,
    disputedFindingId: "F-1",
    targetFiles: ["src/model-advisor.mjs"],
    lockfiles: ["package-lock.json"],
  });
  assert.equal(judge.schema, FACT_JUDGE_DISPATCH_SCHEMA);
  assert.equal(judge.model, "gemini-4-carbon-medium");
  assert.equal(judge.effort, "medium");
  assert.equal(judge.nonHallucinationPct, 95.8);
  assert.equal(judge.singleShotReadOnly, true);
  assert.equal(judge.consumesWatchPrRetry, false);

  const execAllowed = evaluateExecutableReviewGate({
    repo: "krdn/ai-dev-atlas",
    risk: "high",
    isCrossRepository: false,
    trustedAuthor: true,
  });
  assert.equal(execAllowed.schema, EXECUTABLE_REVIEW_GATE_SCHEMA);
  assert.equal(execAllowed.allowed, true);
  assert.equal(execAllowed.requiredEnv.SQLX_OFFLINE, "true");

  const execForkDenied = evaluateExecutableReviewGate({
    repo: "krdn/ai-dev-atlas",
    risk: "high",
    isCrossRepository: true,
    trustedAuthor: true,
  });
  assert.equal(execForkDenied.allowed, false);
  assert.ok(execForkDenied.blockedReasons.includes("is_cross_repository_must_be_false"));

  // CLI 서브커맨드 실행 검증 (help, prepare pass/block, verify-findings, fact-judge, executable-gate)
  const runCli = (argv) => {
    let stdout = "";
    let stderr = "";
    const code = main(argv, {
      stdout: (s) => { stdout += s; },
      stderr: (s) => { stderr += s; },
    });
    return { code, stdout, stderr };
  };

  assert.equal(runCli(["--help"]).code, 0);
  const cliOk = runCli([
    "prepare",
    "--json",
    JSON.stringify({
      repo: "krdn/gon-orca-bots",
      risk: "high",
      authorAgent: "antigravity|gemini-4-neon-xhigh",
      codex: { planType: "plus", weeklyFraction: 0.7, fiveHourFraction: 0.7 },
    }),
    "--compact",
  ]);
  assert.equal(cliOk.code, 0);
  assert.equal(JSON.parse(cliOk.stdout).dispatch.model, "gpt-6.3-astra");

  const cliBlocked = runCli([
    "prepare",
    "--json",
    JSON.stringify({ repo: "evil/repo" }),
    "--compact",
  ]);
  assert.equal(cliBlocked.code, 1);
  assert.equal(JSON.parse(cliBlocked.stdout).code, "REPO_NOT_IN_ALLOWLIST");

  const cliVerify = runCli([
    "verify-findings",
    "--json",
    JSON.stringify({ reviewerModel: "gpt-6.3-astra", findings: [{ severity: "Blocker", title: "no proof" }] }),
    "--compact",
  ]);
  assert.equal(cliVerify.code, 0);
  assert.equal(JSON.parse(cliVerify.stdout).verdict, "PASS");

  const cliFact = runCli(["fact-judge", "--json", JSON.stringify({ repo: "krdn/gon-orca-bots" }), "--compact"]);
  assert.equal(cliFact.code, 0);
  assert.equal(JSON.parse(cliFact.stdout).model, "gemini-4-carbon-medium");

  const cliExec = runCli([
    "executable-gate",
    "--json",
    JSON.stringify({ repo: "krdn/gon-orca-bots", risk: "high", isCrossRepository: false, trustedAuthor: true }),
    "--compact",
  ]);
  assert.equal(cliExec.code, 0);
  assert.equal(JSON.parse(cliExec.stdout).allowed, true);
});
