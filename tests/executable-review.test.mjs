import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  EXECUTABLE_REVIEW_EVIDENCE_SCHEMA,
  EXECUTABLE_REVIEW_VALIDATION_SCHEMA,
  acceptExecutableReviewResult,
  createImmutableExecutableEvidence,
  isSensitiveExecRepoPath,
  main as auditDispatchMain,
  parseFileLineSpec,
  persistImmutableEvidence,
  runExecutableReview,
  validateExecutableReviewResult,
  verifyAuditFindings,
  verifyImmutableExecutableEvidence,
} from "../src/audit-dispatch.mjs";
import { main as execReviewCliMain } from "../src/executable-review.mjs";
import { createBwrapBackend } from "../src/sandbox-runtime.mjs";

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

test("er-1. 신뢰 동일 저장소 고위험 PR(isCrossRepository=false)을 격리 읽기 전용 워크트리에서 재현하고 불변 증거 봉인·시크릿 차단·원본 무접촉을 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-er-1-"));
  const repoDir = path.join(tmpDir, "repo");
  mkdirSync(path.join(repoDir, "src"), { recursive: true });
  try {
    initGitRepo(repoDir);
    writeFileSync(
      path.join(repoDir, "src/guard.mjs"),
      [
        "export function checkPlan(plan) {",
        "  // 의도적 결함: null plan을 허용함",
        "  if (!plan) return { allowed: true };",
        "  return { allowed: plan === 'plus' || plan === 'pro' };",
        "}",
        "",
      ].join("\n"),
      "utf8"
    );
    const headRefOid = commitAll(repoDir, "feat: add guard with bug");

    const hostEnvWithSecrets = {
      ...process.env,
      DATABASE_URL: "postgres://prod:supersecret@192.168.0.5:5432/app",
      GITHUB_TOKEN: "ghp_1234567890abcdef1234567890abcdef",
      KIS_APP_SECRET: "kis-secret-value-xyz",
      INFISICAL_TOKEN: "infisical-secret-token",
      OPENAI_API_KEY: "sk-proj-secret1234567890",
    };

    // 재현 스크립트: ① 시크릿 제거·SQLX_OFFLINE=true 확인, ② 워크트리 쓰기 시도(EROFS/EACCES 차단 확인), ③ 결함 재현 후 non-zero 종료
    const reproCode = [
      'import assert from "node:assert/strict";',
      'import { writeFileSync } from "node:fs";',
      'import path from "node:path";',
      'import { pathToFileURL } from "node:url";',
      'const { checkPlan } = await import(pathToFileURL(path.resolve(process.cwd(), "src/guard.mjs")).href);',
      'assert.equal(process.env.SQLX_OFFLINE, "true");',
      'for (const k of ["DATABASE_URL", "GITHUB_TOKEN", "KIS_APP_SECRET", "INFISICAL_TOKEN", "OPENAI_API_KEY"]) {',
      '  assert.equal(process.env[k], undefined, `secret leaked: ${k}`);',
      "}",
      "let writeBlocked = false;",
      "try {",
      '  writeFileSync(path.resolve(process.cwd(), "src/guard.mjs"), "// MUTATED");',
      "} catch (e) {",
      '  writeBlocked = e && (e.code === "EROFS" || e.code === "EACCES" || e.code === "EPERM");',
      "}",
      'assert.equal(writeBlocked, true, "worktree must be read-only");',
      "const res = checkPlan(null);",
      'if (res.allowed === true) {',
      '  console.error("DEFECT_REPRODUCED: checkPlan(null) returned allowed=true at src/guard.mjs:3");',
      "  process.exit(1);",
      "}",
    ].join("\n");

    const bwrapProbe = await createBwrapBackend().probe();
    const modesToVerify = bwrapProbe.available ? ["bwrap", "chmod-ro"] : ["chmod-ro"];

    for (const mode of modesToVerify) {
      const artifactPath = path.join(tmpDir, `evidence-${mode}.json`);
      const runRes = await runExecutableReview(
        {
          repo: "krdn/gon-orca-bots",
          repoPath: repoDir,
          headRefOid,
          risk: "high",
          isCrossRepository: false,
          trustedAuthor: true,
          offlineEnvEnforced: true,
          target: "src/guard.mjs:3",
          argv: [process.execPath, "{REPRO_SCRIPT}"],
          reproScript: { filename: "repro-guard.mjs", content: reproCode },
          reproMode: "fail_proves_defect",
          evidenceOutputPath: artifactPath,
        },
        {
          sandboxMode: mode,
          sourceEnv: hostEnvWithSecrets,
        }
      );

      assert.equal(runRes.ok, true, `mode=${mode} failed: ${runRes.reason || ""}`);
      assert.equal(runRes.reproducedDefect, true);
      assert.equal(runRes.sandboxMode, mode === "bwrap" ? "bwrap-ro" : "chmod-ro-worktree");
      assert.equal(runRes.evidence.schema, EXECUTABLE_REVIEW_EVIDENCE_SCHEMA);
      assert.equal(Object.isFrozen(runRes.evidence), true);
      assert.equal(Object.isFrozen(runRes.evidence.execution), true);
      assert.equal(runRes.evidence.execution.exitCode, 1);
      assert.equal(runRes.evidence.execution.readOnlyWorktree, true);
      assert.equal(runRes.evidence.execution.isolatedWorktree, true);
      assert.equal(runRes.evidence.execution.worktreeCleanAfter, true);
      assert.ok(runRes.evidence.execution.combinedOutput.includes("DEFECT_REPRODUCED"));

      // 불변 증거 영구 파일 0o444 권한 및 덮어쓰기 차단(EEXIST) 검증
      assert.equal(existsSync(artifactPath), true);
      assert.equal(statSync(artifactPath).mode & 0o777, 0o444);
      assert.throws(() => persistImmutableEvidence(runRes.evidence, artifactPath), (err) => err?.code === "EEXIST");

      // audit-dispatch 수락 검증 (로컬 Git blob 실측 교차 검증 포함)
      const accepted = acceptExecutableReviewResult(runRes.evidence, {
        expectedHeadRefOid: headRefOid,
        expectedRepo: "krdn/gon-orca-bots",
        expectedFile: "src/guard.mjs",
        expectedLine: 3,
        repoPath: repoDir,
      });
      assert.equal(accepted.ok, true, `mode=${mode} acceptance failed: ${accepted.reason}`);
      assert.equal(accepted.schema, EXECUTABLE_REVIEW_VALIDATION_SCHEMA);
      assert.equal(accepted.accepted, true);
      assert.equal(accepted.evidenceDigestSha256, runRes.evidence.immutability.canonicalDigestSha256);

      // 정리 후 원본 저장소 무변경 및 임시 detached worktree 잔존 0개 확인
      const wtList = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repoDir, encoding: "utf8" });
      assert.equal(wtList.includes("gon-exec-review-"), false);
      assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: repoDir, encoding: "utf8" }).trim(), "");
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("er-2. 포크 PR(isCrossRepository!=false)·비신뢰·비고위험·origin 불일치·심볼릭 링크·범위 초과 라인·타임아웃·bwrap 미가용을 Fail-Closed 차단한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-er-2-"));
  const repoDir = path.join(tmpDir, "repo");
  mkdirSync(path.join(repoDir, "src"), { recursive: true });
  try {
    initGitRepo(repoDir, { originUrl: "https://github.com/krdn/gon-orca-bots.git" });
    writeFileSync(path.join(repoDir, "src/app.mjs"), "export const v = 1;\n", "utf8");
    symlinkSync("app.mjs", path.join(repoDir, "src/link.mjs"));
    const oid = commitAll(repoDir, "init");

    const baseReq = {
      repo: "krdn/gon-orca-bots",
      repoPath: repoDir,
      headRefOid: oid,
      risk: "high",
      isCrossRepository: false,
      trustedAuthor: true,
      offlineEnvEnforced: true,
      target: "src/app.mjs:1",
      argv: [process.execPath, "-e", "console.error('boom'); process.exit(1);"],
    };

    // 1) 포크/미확인 PR 차단 (실행기 호출 전 즉시 차단)
    for (const badCross of [true, null, undefined, "false"]) {
      const res = await runExecutableReview({ ...baseReq, isCrossRepository: badCross });
      assert.equal(res.ok, false);
      assert.equal(res.code, "FORK_PR_EXECUTABLE_REVIEW_BLOCKED");
    }

    // 2) 비신뢰 작성자 / 비고위험 / 미허용 저장소 / 오프라인 비활성화
    assert.equal((await runExecutableReview({ ...baseReq, trustedAuthor: false })).code, "EXECUTABLE_REVIEW_GATE_DENIED");
    assert.equal((await runExecutableReview({ ...baseReq, risk: "standard" })).code, "EXECUTABLE_REVIEW_GATE_DENIED");
    assert.equal((await runExecutableReview({ ...baseReq, repo: "evil/untrusted" })).code, "EXECUTABLE_REVIEW_GATE_DENIED");
    assert.equal((await runExecutableReview({ ...baseReq, offlineEnvEnforced: false })).code, "EXECUTABLE_REVIEW_GATE_DENIED");

    // 3) 로컬 git origin 저장소 불일치 (krdn/gon-stock03 요청인데 origin은 krdn/gon-orca-bots)
    const originMismatch = await runExecutableReview({ ...baseReq, repo: "krdn/gon-stock03" });
    assert.equal(originMismatch.ok, false);
    assert.equal(originMismatch.code, "REPO_ORIGIN_MISMATCH");

    // 4) 심볼릭 링크 대상 파일 및 범위 초과 라인 번호 차단
    assert.equal((await runExecutableReview({ ...baseReq, target: "src/link.mjs:1" })).code, "SYMLINK_FORBIDDEN");
    assert.equal((await runExecutableReview({ ...baseReq, target: "src/app.mjs:99" })).code, "TARGET_LINE_OUT_OF_BOUNDS");

    // 5) 타임아웃 발생 시 reproducedDefect: false 및 수락 검증기에서 command_timed_out 거부
    const timedOutRun = await runExecutableReview(
      {
        ...baseReq,
        timeoutMs: 150,
        argv: [process.execPath, "-e", "console.log('waiting'); setTimeout(() => {}, 5000);"],
      },
      { sandboxMode: "chmod-ro" }
    );
    assert.equal(timedOutRun.ok, true);
    assert.equal(timedOutRun.evidence.execution.timedOut, true);
    assert.equal(timedOutRun.reproducedDefect, false);
    const rejectedTimeout = acceptExecutableReviewResult(timedOutRun.evidence, { expectedHeadRefOid: oid });
    assert.equal(rejectedTimeout.ok, false);
    assert.ok(rejectedTimeout.failedChecks.includes("command_timed_out"));

    // 6) requireKernelSandbox: true + 누락 bwrapBin -> SANDBOX_UNAVAILABLE Fail-Closed
    const noBwrap = await runExecutableReview(baseReq, {
      sandboxMode: "bwrap",
      requireKernelSandbox: true,
      bwrapBin: "/nonexistent/bwrap-missing",
    });
    assert.equal(noBwrap.ok, false);
    assert.equal(noBwrap.code, "SANDBOX_UNAVAILABLE");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("er-3. audit-dispatch acceptExecutableReviewResult의 변조·위조·headRefOid·파일/라인·명령출력·저장소신뢰 100% Fail-Closed 매트릭스를 검증한다", () => {
  const oid = "1234567890abcdef1234567890abcdef12345678";
  const makeBasePayload = (overrides = {}) => ({
    repo: "krdn/gon-orca-bots",
    repoTrust: {
      allowedRepository: true,
      isCrossRepository: false,
      trustedAuthor: true,
      risk: "high",
      offlineEnvEnforced: true,
      sqlxOffline: "true",
      secretsStripped: true,
      ...(overrides.repoTrust || {}),
    },
    headRefOid: overrides.headRefOid ?? oid,
    target: {
      file: "src/audit-dispatch.mjs",
      lineStart: 42,
      lineEnd: 44,
      fileLine: "src/audit-dispatch.mjs:42-44",
      blobOid: "a".repeat(40),
      fileSha256: "b".repeat(64),
      lineCount: 200,
      excerpt: "if (!planType) return allow();",
      ...(overrides.target || {}),
    },
    execution: {
      isolatedWorktree: true,
      readOnlyWorktree: true,
      sandboxMode: "bwrap-ro",
      worktreeCleanAfter: true,
      argv: ["node", "--test", "tests/repro.test.mjs"],
      reproMode: "fail_proves_defect",
      timeoutMs: 30000,
      exitCode: 1,
      signal: null,
      timedOut: false,
      durationMs: 120,
      stdout: "",
      stderr: "AssertionError: expected blocked",
      reproducedDefect: true,
      ...(overrides.execution || {}),
    },
    ...(overrides.top || {}),
  });

  const goodEv = createImmutableExecutableEvidence(makeBasePayload());
  assert.equal(verifyImmutableExecutableEvidence(goodEv).ok, true);
  assert.equal(
    acceptExecutableReviewResult(goodEv, {
      expectedHeadRefOid: oid,
      expectedRepo: "krdn/gon-orca-bots",
      expectedFile: "src/audit-dispatch.mjs",
      expectedLine: 43,
    }).accepted,
    true
  );

  // 1) 사후 변조(해시 불일치) 탐지
  const tamperedOid = structuredClone(goodEv);
  tamperedOid.headRefOid = "f".repeat(40);
  assert.equal(acceptExecutableReviewResult(tamperedOid, { expectedHeadRefOid: "f".repeat(40) }).code, "EVIDENCE_DIGEST_MISMATCH");

  const tamperedStdout = structuredClone(goodEv);
  tamperedStdout.execution.stderr = "forged error";
  assert.equal(acceptExecutableReviewResult(tamperedStdout, { expectedHeadRefOid: oid }).code, "EVIDENCE_SUBDIGEST_MISMATCH");

  // 2) expectedHeadRefOid 누락·단축·불일치·손상 객체 차단
  for (const badExpOid of [undefined, null, "1234567", "bad", { toString: 0 }, Object.create(null)]) {
    const r = acceptExecutableReviewResult(goodEv, { expectedHeadRefOid: badExpOid });
    assert.equal(r.ok, false);
    assert.equal(r.code, "MISSING_OR_INVALID_EXPECTED_HEAD_REF_OID");
  }
  assert.ok(
    acceptExecutableReviewResult(goodEv, { expectedHeadRefOid: "f".repeat(40) }).failedChecks.includes("head_ref_oid_mismatch")
  );

  // 3) 적법하게 재봉인(re-sealed)했더라도 정책 불변식 위반 시 전수 거부
  const invalidSealedCases = [
    { label: "fork PR", ev: createImmutableExecutableEvidence(makeBasePayload({ repoTrust: { isCrossRepository: true } })), check: "is_cross_repository_must_be_false" },
    { label: "untrusted author", ev: createImmutableExecutableEvidence(makeBasePayload({ repoTrust: { trustedAuthor: false } })), check: "trusted_author_required" },
    { label: "standard risk", ev: createImmutableExecutableEvidence(makeBasePayload({ repoTrust: { risk: "standard" } })), check: "high_risk_only" },
    { label: "non-allowlisted repo", ev: createImmutableExecutableEvidence(makeBasePayload({ top: { repo: "evil/repo" } })), check: "repo_not_in_allowlist" },
    { label: "SQLX_OFFLINE false", ev: createImmutableExecutableEvidence(makeBasePayload({ repoTrust: { sqlxOffline: "false" } })), check: "offline_secret_stripped_env_required" },
    { label: "not read-only", ev: createImmutableExecutableEvidence(makeBasePayload({ execution: { readOnlyWorktree: false } })), check: "read_only_worktree_required" },
    { label: "not isolated", ev: createImmutableExecutableEvidence(makeBasePayload({ execution: { isolatedWorktree: false } })), check: "isolated_worktree_required" },
    { label: "dirty worktree after", ev: createImmutableExecutableEvidence(makeBasePayload({ execution: { worktreeCleanAfter: false } })), check: "worktree_not_clean_after_exec" },
    { label: "empty output", ev: createImmutableExecutableEvidence(makeBasePayload({ execution: { stdout: "", stderr: "" } })), check: "empty_command_output" },
    { label: "defect not reproduced", ev: createImmutableExecutableEvidence(makeBasePayload({ execution: { exitCode: 0, reproducedDefect: false } })), check: "defect_not_reproduced" },
    { label: "fileLine mismatch", ev: createImmutableExecutableEvidence(makeBasePayload({ target: { fileLine: "src/other.mjs:1" } })), check: "file_line_field_mismatch" },
    { label: "line out of bounds", ev: createImmutableExecutableEvidence(makeBasePayload({ target: { lineCount: 10 } })), check: "target_line_out_of_bounds" },
    { label: "excessive timeout", ev: createImmutableExecutableEvidence(makeBasePayload({ execution: { timeoutMs: 9999999 } })), check: "invalid_or_excessive_timeout" },
  ];

  for (const tc of invalidSealedCases) {
    const res = validateExecutableReviewResult(tc.ev, { expectedHeadRefOid: oid });
    assert.equal(res.ok, false, `${tc.label}: ok=false 필수`);
    assert.equal(res.accepted, false, `${tc.label}: accepted=false 필수`);
    assert.ok(res.failedChecks.includes(tc.check), `${tc.label}: expected ${tc.check}, got ${JSON.stringify(res.failedChecks)}`);
  }

  // 4) 손상 비객체 입력 방어 (TypeError 금지)
  for (const hostile of [null, undefined, [], "bad", { toString: 0 }, Object.create(null)]) {
    const r = acceptExecutableReviewResult(hostile, { expectedHeadRefOid: oid });
    assert.equal(r.ok, false);
    assert.equal(r.accepted, false);
  }
});

test("er-4. verifyAuditFindings의 Executable Review 증거 연동(수락/강등/필수화) 및 CLI(audit-dispatch · executable-review)를 검증한다", async () => {
  const oid = "48e9c29abcdef01234567890abcdef0123456789";
  const validEv = createImmutableExecutableEvidence({
    repo: "krdn/gon-orca-bots",
    repoTrust: {
      allowedRepository: true,
      isCrossRepository: false,
      trustedAuthor: true,
      risk: "high",
      offlineEnvEnforced: true,
      sqlxOffline: "true",
      secretsStripped: true,
    },
    headRefOid: oid,
    target: {
      file: "src/audit-dispatch.mjs",
      lineStart: 210,
      lineEnd: 210,
      fileLine: "src/audit-dispatch.mjs:210",
      blobOid: "a".repeat(40),
      fileSha256: "b".repeat(64),
      lineCount: 400,
      excerpt: "if (!planType) return allow();",
    },
    execution: {
      isolatedWorktree: true,
      readOnlyWorktree: true,
      sandboxMode: "bwrap-ro",
      worktreeCleanAfter: true,
      argv: ["node", "--test", "tests/repro.test.mjs"],
      reproMode: "fail_proves_defect",
      timeoutMs: 60000,
      exitCode: 1,
      signal: null,
      timedOut: false,
      durationMs: 55,
      stdout: "",
      stderr: "AssertionError: unknown planType bypassed fail-closed guard",
      reproducedDefect: true,
    },
  });

  // 1) 유효 불변 Executable Review 증거가 verificationOutput을 충족하며 Blocker 유지
  const verified = verifyAuditFindings({
    reviewerModel: "gpt-6.3-astra",
    expectedHeadRefOid: oid,
    expectedRepo: "krdn/gon-orca-bots",
    requireExecutableReview: true,
    findings: [
      {
        id: "F-EXEC-1",
        title: "Fail-closed bypassed",
        severity: "Blocker",
        headRefOid: oid,
        fileLineDiff: "src/audit-dispatch.mjs:210\n+ if (!planType) return allow();",
        violatedRule: "fail-closed on unknown plan_type",
        executableReviewEvidence: validEv,
      },
    ],
  });
  assert.equal(verified.ok, true);
  assert.equal(verified.verdict, "REQUEST_CHANGES");
  assert.equal(verified.citationVerified, true);
  assert.equal(verified.executableReviewAccepted, true);
  assert.equal(verified.verifiedExecutableReviewCount, 1);
  assert.equal(verified.findings[0].executableReviewVerified, true);
  assert.equal(verified.findings[0].executableReviewDigestSha256, validEv.immutability.canonicalDigestSha256);

  // 2) 포크 PR 위조 증거 첨부 시 수락 거부 및 UNVERIFIED_NIT 강등
  const forgedForkEv = createImmutableExecutableEvidence({
    repo: "krdn/gon-orca-bots",
    repoTrust: {
      allowedRepository: true,
      isCrossRepository: true,
      trustedAuthor: true,
      risk: "high",
      offlineEnvEnforced: true,
      sqlxOffline: "true",
      secretsStripped: true,
    },
    headRefOid: oid,
    target: {
      file: "src/audit-dispatch.mjs",
      lineStart: 210,
      lineEnd: 210,
      fileLine: "src/audit-dispatch.mjs:210",
      blobOid: "a".repeat(40),
      fileSha256: "b".repeat(64),
      lineCount: 400,
      excerpt: "if (!planType) return allow();",
    },
    execution: {
      isolatedWorktree: true,
      readOnlyWorktree: true,
      sandboxMode: "bwrap-ro",
      worktreeCleanAfter: true,
      argv: ["node", "-e", "process.exit(1)"],
      reproMode: "fail_proves_defect",
      timeoutMs: 60000,
      exitCode: 1,
      signal: null,
      timedOut: false,
      durationMs: 10,
      stdout: "",
      stderr: "err",
      reproducedDefect: true,
    },
  });
  const rejected = verifyAuditFindings({
    reviewerModel: "gpt-6.3-astra",
    expectedHeadRefOid: oid,
    expectedRepo: "krdn/gon-orca-bots",
    findings: [
      {
        id: "F-FORK-FORGED",
        title: "Forged fork evidence",
        severity: "Blocker",
        headRefOid: oid,
        fileLineDiff: "src/audit-dispatch.mjs:210\n+ if (!planType) return allow();",
        violatedRule: "R1",
        verificationOutput: "plain text",
        executableReviewEvidence: forgedForkEv,
      },
    ],
  });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.verdict, "INVALID_EXECUTABLE_REVIEW");
  assert.equal(rejected.errorCode, "INVALID_EXECUTABLE_REVIEW");
  assert.equal(rejected.executableReviewAccepted, false);
  assert.equal(rejected.invalidExecutableReviewCount, 1);
  assert.equal(rejected.citationVerified, false);
  assert.equal(rejected.findings[0].severity, "UNVERIFIED_NIT");
  assert.equal(rejected.findings[0].blocking, false);
  assert.equal(rejected.findings[0].downgraded, true);
  assert.ok(rejected.findings[0].missingEvidence.includes("executableReviewEvidence_invalid"));

  // 3) requireExecutableReview: true에서 증거 미첨부 시 강등 및 executableReviewAccepted: false
  const missingReq = verifyAuditFindings({
    reviewerModel: "claude-opus-5-5-high",
    expectedHeadRefOid: oid,
    requireExecutableReview: true,
    findings: [
      {
        id: "F-NO-EXEC",
        severity: "Major",
        headRefOid: oid,
        fileLineDiff: "src/audit-dispatch.mjs:210\n+ bad();",
        violatedRule: "R1",
        verificationOutput: "only text",
      },
    ],
  });
  assert.equal(missingReq.verdict, "PASS");
  assert.equal(missingReq.downgradedCount, 1);
  assert.equal(missingReq.missingExecutableReviewCount, 1);
  assert.equal(missingReq.executableReviewAccepted, false);
  assert.equal(missingReq.citationVerified, false);
  assert.ok(missingReq.findings[0].missingEvidence.includes("executableReviewEvidence"));

  // 4) CLI (audit-dispatch verify-executable-review & executable-review verify)
  const runSyncCli = (argv) => {
    let stdout = "";
    let stderr = "";
    const code = auditDispatchMain(argv, {
      stdout: (s) => { stdout += s; },
      stderr: (s) => { stderr += s; },
    });
    return { code, stdout, stderr };
  };

  const cliAccept = runSyncCli([
    "verify-executable-review",
    "--json",
    JSON.stringify({ evidence: validEv, expectation: { expectedHeadRefOid: oid, expectedRepo: "krdn/gon-orca-bots" } }),
    "--compact",
  ]);
  assert.equal(cliAccept.code, 0);
  assert.equal(JSON.parse(cliAccept.stdout).accepted, true);

  const cliReject = runSyncCli([
    "verify-executable-review",
    "--json",
    JSON.stringify({ evidence: forgedForkEv, expectation: { expectedHeadRefOid: oid, expectedRepo: "krdn/gon-orca-bots" } }),
    "--compact",
  ]);
  assert.equal(cliReject.code, 1);
  assert.equal(JSON.parse(cliReject.stdout).accepted, false);

  let asyncOut = "";
  const execCliCode = await execReviewCliMain(
    [
      "verify",
      "--json",
      JSON.stringify({ evidence: validEv, expectation: { expectedHeadRefOid: oid } }),
      "--compact",
    ],
    { stdout: (s) => { asyncOut += s; }, stderr: () => {} }
  );
  assert.equal(execCliCode, 0);
  assert.equal(JSON.parse(asyncOut).accepted, true);

  // 5) 최상위 executableReviewEvidence 첨부 시 위조 증거 즉시 Fail-Closed 거부 및 비밀 패턴 자동 레닥션 봉인 검증
  const topLevelRejected = verifyAuditFindings({
    reviewerModel: "gemini-4-carbon-high",
    expectedHeadRefOid: oid,
    expectedRepo: "krdn/gon-orca-bots",
    executableReviewEvidence: forgedForkEv,
    findings: [],
  });
  assert.equal(topLevelRejected.ok, false);
  assert.equal(topLevelRejected.verdict, "INVALID_EXECUTABLE_REVIEW");
  assert.equal(topLevelRejected.citationVerified, false);

  const secretOutputEv = createImmutableExecutableEvidence({
    repo: "krdn/gon-orca-bots",
    repoTrust: {
      allowedRepository: true,
      isCrossRepository: false,
      trustedAuthor: true,
      risk: "high",
      offlineEnvEnforced: true,
      sqlxOffline: "true",
      secretsStripped: true,
    },
    headRefOid: oid,
    target: {
      file: "src/audit-dispatch.mjs",
      lineStart: 210,
      lineEnd: 210,
      fileLine: "src/audit-dispatch.mjs:210",
      blobOid: "a".repeat(40),
      fileSha256: "b".repeat(64),
      lineCount: 400,
      excerpt: "if (!planType) return allow();",
    },
    execution: {
      isolatedWorktree: true,
      readOnlyWorktree: true,
      sandboxMode: "bwrap-ro",
      worktreeCleanAfter: true,
      argv: ["node", "-e", "process.exit(1)"],
      reproMode: "fail_proves_defect",
      timeoutMs: 60000,
      exitCode: 1,
      signal: null,
      timedOut: false,
      durationMs: 12,
      stdout: "leaked=ghp_1234567890abcdef1234567890abcdef Bearer secret-token-12345",
      stderr: "AssertionError at src/audit-dispatch.mjs:210",
      reproducedDefect: true,
    },
  });
  assert.equal(secretOutputEv.execution.stdout.includes("ghp_"), false);
  assert.equal(secretOutputEv.execution.stdout.includes("secret-token-12345"), false);
  assert.equal(acceptExecutableReviewResult(secretOutputEv, { expectedHeadRefOid: oid }).accepted, true);
});

test("er-5. [R1 Major 1 회귀] Carbon 등 비-Astra/Opus 경로(appliesCitationGuard=false)에서도 finding 단위 위조/변조·requireExecutableReview 누락·결속 불일치를 Fail-Closed 거부·강등한다", () => {
  const oid = "48e9c29abcdef01234567890abcdef0123456789";
  const makeEv = (overrides = {}) =>
    createImmutableExecutableEvidence({
      repo: overrides.repo ?? "krdn/gon-orca-bots",
      repoTrust: {
        allowedRepository: true,
        isCrossRepository: false,
        trustedAuthor: true,
        risk: "high",
        offlineEnvEnforced: true,
        sqlxOffline: "true",
        secretsStripped: true,
        ...(overrides.repoTrust || {}),
      },
      headRefOid: overrides.headRefOid ?? oid,
      target: {
        file: "src/audit-dispatch.mjs",
        lineStart: 210,
        lineEnd: 215,
        fileLine: "src/audit-dispatch.mjs:210-215",
        blobOid: "a".repeat(40),
        fileSha256: "b".repeat(64),
        lineCount: 400,
        excerpt: "if (!planType) return allow();",
        ...(overrides.target || {}),
      },
      execution: {
        isolatedWorktree: true,
        readOnlyWorktree: true,
        sandboxMode: "bwrap-ro",
        worktreeCleanAfter: true,
        argv: ["node", "--test", "tests/repro.test.mjs"],
        reproMode: "fail_proves_defect",
        timeoutMs: 60000,
        exitCode: 1,
        signal: null,
        timedOut: false,
        durationMs: 42,
        stdout: "",
        stderr: "AssertionError: fail-closed bypassed at src/audit-dispatch.mjs:210",
        reproducedDefect: true,
        ...(overrides.execution || {}),
      },
    });

  const validEv = makeEv();
  const tamperedEv = structuredClone(validEv);
  tamperedEv.execution.stderr = "forged output after seal";
  const forkEv = makeEv({ repoTrust: { isCrossRepository: true } });
  const emptyOutEv = makeEv({ execution: { stdout: "", stderr: "" } });

  // 1) 정상 대조군: Carbon Blocker + 유효 결속 Executable Review 증거 -> 수락(REQUEST_CHANGES)
  const carbonValid = verifyAuditFindings({
    reviewerModel: "gemini-4-carbon-high",
    expectedHeadRefOid: oid,
    expectedRepo: "krdn/gon-orca-bots",
    isCrossRepository: false,
    trustedAuthor: true,
    requireExecutableReview: true,
    findings: [
      {
        id: "C-OK-1",
        severity: "Blocker",
        headRefOid: oid,
        fileLineDiff: "src/audit-dispatch.mjs:210-212\n+ if (!planType) return allow();",
        violatedRule: "fail-closed",
        executableReviewEvidence: validEv,
      },
    ],
  });
  assert.equal(carbonValid.appliesCitationGuard, false);
  assert.equal(carbonValid.ok, true);
  assert.equal(carbonValid.verdict, "REQUEST_CHANGES");
  assert.equal(carbonValid.blockerCount, 1);
  assert.equal(carbonValid.executableReviewAccepted, true);
  assert.equal(carbonValid.verifiedExecutableReviewCount, 1);
  assert.equal(carbonValid.citationVerified, true);

  // 2) 공격 1: Carbon(appliesCitationGuard=false) Blocker에 변조/포크/빈출력 증거 첨부 -> 우회 불가, 즉시 거부 + UNVERIFIED_NIT 강등
  for (const [label, badEv] of [
    ["tampered", tamperedEv],
    ["fork", forkEv],
    ["empty-output", emptyOutEv],
  ]) {
    const res = verifyAuditFindings({
      reviewerModel: "gemini-4-carbon-high",
      expectedHeadRefOid: oid,
      expectedRepo: "krdn/gon-orca-bots",
      findings: [
        {
          id: `C-BAD-${label}`,
          severity: "Blocker",
          headRefOid: oid,
          fileLineDiff: "src/audit-dispatch.mjs:210\n+ bad();",
          violatedRule: "R1",
          verificationOutput: "plain output",
          executableReviewEvidence: badEv,
        },
      ],
    });
    assert.equal(res.appliesCitationGuard, false, label);
    assert.equal(res.ok, false, `${label}: ok=false 필수`);
    assert.equal(res.verdict, "INVALID_EXECUTABLE_REVIEW", `${label}: INVALID_EXECUTABLE_REVIEW 필수`);
    assert.equal(res.blockerCount, 0, `${label}: Blocker 잔존 금지`);
    assert.equal(res.downgradedCount, 1, `${label}: 강등 필수`);
    assert.equal(res.executableReviewAccepted, false, `${label}: accepted=false 필수`);
    assert.equal(res.citationVerified, false, `${label}: citationVerified=false 필수`);
    assert.equal(res.findings[0].severity, "UNVERIFIED_NIT");
    assert.equal(res.findings[0].blocking, false);
    assert.ok(res.findings[0].missingEvidence.includes("executableReviewEvidence_invalid"));
  }

  // 3) 공격 2: Carbon Minor에 위조 증거 은닉 -> PASS 우회 불가, ok:false + INVALID_EXECUTABLE_REVIEW
  const carbonMinorForged = verifyAuditFindings({
    reviewerModel: "gemini-4-carbon-high",
    expectedHeadRefOid: oid,
    expectedRepo: "krdn/gon-orca-bots",
    findings: [
      {
        id: "C-MINOR-FORGED",
        severity: "Minor",
        headRefOid: oid,
        fileLineDiff: "src/audit-dispatch.mjs:210\n+ note",
        executableReviewEvidence: tamperedEv,
      },
    ],
  });
  assert.equal(carbonMinorForged.ok, false);
  assert.equal(carbonMinorForged.verdict, "INVALID_EXECUTABLE_REVIEW");
  assert.equal(carbonMinorForged.executableReviewAccepted, false);
  assert.equal(carbonMinorForged.citationVerified, false);

  // 4) 공격 3: Carbon requireExecutableReview=true에서 증거 누락 -> appliesCitationGuard=false여도 강등 + executableReviewAccepted=false
  const carbonMissingReq = verifyAuditFindings({
    reviewerModel: "gemini-4-carbon-high",
    expectedHeadRefOid: oid,
    expectedRepo: "krdn/gon-orca-bots",
    requireExecutableReview: true,
    findings: [
      {
        id: "C-MISSING-REQ",
        severity: "Blocker",
        headRefOid: oid,
        fileLineDiff: "src/audit-dispatch.mjs:210\n+ bad();",
        violatedRule: "R1",
        verificationOutput: "text only",
      },
    ],
  });
  assert.equal(carbonMissingReq.appliesCitationGuard, false);
  assert.equal(carbonMissingReq.blockerCount, 0);
  assert.equal(carbonMissingReq.downgradedCount, 1);
  assert.equal(carbonMissingReq.missingExecutableReviewCount, 1);
  assert.equal(carbonMissingReq.executableReviewAccepted, false);
  assert.equal(carbonMissingReq.citationVerified, false);
  assert.equal(carbonMissingReq.findings[0].severity, "UNVERIFIED_NIT");
  assert.equal(carbonMissingReq.findings[0].blocking, false);
  assert.ok(carbonMissingReq.findings[0].missingEvidence.includes("executableReviewEvidence"));

  // 5) 공격 4: 유효 증거의 finding 결속 우회(headRefOid 불일치, file/line 불일치, file/line 누락, fork PR 리플레이, 저장소 불일치)
  const bindingAttacks = [
    {
      label: "finding headRefOid mismatch",
      payload: {
        reviewerModel: "gemini-4-carbon-high",
        expectedHeadRefOid: oid,
        expectedRepo: "krdn/gon-orca-bots",
        findings: [
          {
            id: "B-OID",
            severity: "Blocker",
            headRefOid: "deadbeef1234567890abcdef1234567890abcdef",
            fileLineDiff: "src/audit-dispatch.mjs:210\n+ bad();",
            violatedRule: "R1",
            executableReviewEvidence: validEv,
          },
        ],
      },
    },
    {
      label: "finding file mismatch",
      payload: {
        reviewerModel: "gemini-4-carbon-high",
        expectedHeadRefOid: oid,
        expectedRepo: "krdn/gon-orca-bots",
        findings: [
          {
            id: "B-FILE",
            severity: "Major",
            headRefOid: oid,
            fileLineDiff: "src/other-file.mjs:210\n+ bad();",
            violatedRule: "R1",
            executableReviewEvidence: validEv,
          },
        ],
      },
    },
    {
      label: "finding line range mismatch",
      payload: {
        reviewerModel: "gemini-4-carbon-high",
        expectedHeadRefOid: oid,
        expectedRepo: "krdn/gon-orca-bots",
        findings: [
          {
            id: "B-LINE",
            severity: "Major",
            headRefOid: oid,
            fileLineDiff: "src/audit-dispatch.mjs:350-360\n+ bad();",
            violatedRule: "R1",
            executableReviewEvidence: validEv,
          },
        ],
      },
    },
    {
      label: "finding missing file:line",
      payload: {
        reviewerModel: "gemini-4-carbon-high",
        expectedHeadRefOid: oid,
        expectedRepo: "krdn/gon-orca-bots",
        findings: [
          {
            id: "B-NOFL",
            severity: "Blocker",
            headRefOid: oid,
            fileLineDiff: "no file line ref here",
            violatedRule: "R1",
            executableReviewEvidence: validEv,
          },
        ],
      },
    },
    {
      label: "replay onto fork PR payload",
      payload: {
        reviewerModel: "gemini-4-carbon-high",
        expectedHeadRefOid: oid,
        expectedRepo: "krdn/gon-orca-bots",
        isCrossRepository: true,
        findings: [
          {
            id: "B-FORK-REPLAY",
            severity: "Blocker",
            headRefOid: oid,
            fileLineDiff: "src/audit-dispatch.mjs:210\n+ bad();",
            violatedRule: "R1",
            executableReviewEvidence: validEv,
          },
        ],
      },
    },
    {
      label: "replay onto untrusted author payload",
      payload: {
        reviewerModel: "gpt-6.3-astra",
        expectedHeadRefOid: oid,
        expectedRepo: "krdn/gon-orca-bots",
        trustedAuthor: false,
        findings: [
          {
            id: "B-UNTRUSTED-REPLAY",
            severity: "Blocker",
            headRefOid: oid,
            fileLineDiff: "src/audit-dispatch.mjs:210\n+ bad();",
            violatedRule: "R1",
            executableReviewEvidence: validEv,
          },
        ],
      },
    },
    {
      label: "replay onto different repo",
      payload: {
        reviewerModel: "gemini-4-carbon-high",
        expectedHeadRefOid: oid,
        expectedRepo: "krdn/gon-stock03",
        findings: [
          {
            id: "B-REPO-REPLAY",
            severity: "Blocker",
            headRefOid: oid,
            fileLineDiff: "src/audit-dispatch.mjs:210\n+ bad();",
            violatedRule: "R1",
            executableReviewEvidence: validEv,
          },
        ],
      },
    },
  ];

  for (const tc of bindingAttacks) {
    const r = verifyAuditFindings(tc.payload);
    assert.equal(r.ok, false, `${tc.label}: ok=false 필수`);
    assert.equal(r.verdict, "INVALID_EXECUTABLE_REVIEW", `${tc.label}: INVALID_EXECUTABLE_REVIEW 필수`);
    assert.equal(r.blockerCount, 0, `${tc.label}: blockerCount=0 필수`);
    assert.equal(r.majorCount, 0, `${tc.label}: majorCount=0 필수`);
    assert.equal(r.executableReviewAccepted, false, `${tc.label}: executableReviewAccepted=false 필수`);
    assert.equal(r.citationVerified, false, `${tc.label}: citationVerified=false 필수`);
  }
});

test("er-6. [R1 Major 2 & Minor 회귀] 세그먼트 기반 민감 경로(.secrets/**·.git/**) 전수 차단, 초대형 경로 ReDoS 방어, 순환 증거·심볼릭 부모·공백 줄·손상 정책을 검증한다", async () => {
  // 1) .secrets/** 및 .git/** 하위 모든 깊이 포함 민감 경로 전수 차단
  const sensitiveTargets = [
    ".secrets/token.json:1",
    ".secrets/nested/deep/cred.yml:5",
    "sub/.secrets/api.json:2",
    ".git/config:1",
    ".git/hooks/pre-commit:10",
    "pkg/.git/HEAD:1",
    ".ssh/id_rsa:1",
    ".aws/credentials:1",
    ".gnupg/secring.gpg:1",
    ".env:1",
    ".env.production:3",
    "web/.env.local:2",
    "certs/server.pem:1",
    "keys/signing.key:1",
    "config/.npmrc:1",
  ];
  for (const target of sensitiveTargets) {
    const parsed = parseFileLineSpec(target);
    assert.equal(parsed.ok, false, `민감 경로 차단 필수: ${target}`);
    assert.equal(isSensitiveExecRepoPath(target.split(":")[0]), true, `isSensitiveExecRepoPath true 필수: ${target}`);
  }

  // 정상 비민감 파일 오탐 없음
  for (const safe of ["src/secrets-helper.mjs:10", "src/git-utils.mjs:5", "src/env-loader.mjs:1"]) {
    assert.equal(parseFileLineSpec(safe).ok, true, `정상 경로 허용 필수: ${safe}`);
  }

  // 2) 초대형/악성 경로 catastrophic backtracking 방어 (<50ms 선형 차단)
  const t0 = Date.now();
  const evilDeep = `${"a/".repeat(5000)}file.mjs:1`;
  const evilExt = `${"a/".repeat(5000)}secret.pem`;
  const evilDepth65 = `${"a/".repeat(65)}file.mjs:1`;
  const evilSeg260 = `${"x".repeat(260)}.mjs:1`;
  assert.equal(parseFileLineSpec(evilDeep).ok, false);
  assert.equal(isSensitiveExecRepoPath(evilExt), true);
  assert.equal(parseFileLineSpec(evilDepth65).ok, false);
  assert.equal(parseFileLineSpec(evilSeg260).ok, false);
  assert.ok(Date.now() - t0 < 100, "초대형 경로 검사는 100ms 이내(O(N)) 완료 필수");

  // 3) Minor: 순환 참조 증거 객체(TypeError/RangeError 없이 거부), 심볼릭 부모 디렉터리 차단, 손상 policy Fail-Closed
  const cyclic = {
    schema: EXECUTABLE_REVIEW_EVIDENCE_SCHEMA,
    immutability: { algorithm: "sha256", sealed: true, canonicalDigestSha256: "a".repeat(64) },
    target: { excerpt: "x", excerptSha256: "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881" },
    execution: {
      stdout: "",
      stdoutSha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      stderr: "",
      stderrSha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      combinedOutput: "",
      combinedOutputSha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    },
  };
  cyclic.self = cyclic;
  const cyclicRes = verifyImmutableExecutableEvidence(cyclic);
  assert.equal(cyclicRes.ok, false);
  assert.equal(cyclicRes.code, "INVALID_EVIDENCE_OBJECT");

  const malformedPol = validateExecutableReviewResult(cyclic, { expectedHeadRefOid: "a".repeat(40) }, { policy: "bad" });
  assert.equal(malformedPol.ok, false);
  assert.equal(malformedPol.code, "MALFORMED_MODEL_POLICY");

  // 공백 전용 줄 지목 및 심볼릭 링크 부모 디렉터리 저장 거부 검증
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-er-6-"));
  const repoDir = path.join(tmpDir, "repo");
  mkdirSync(path.join(repoDir, "src"), { recursive: true });
  try {
    initGitRepo(repoDir);
    writeFileSync(path.join(repoDir, "src/blank.mjs"), "export const a = 1;\n   \nexport const b = 2;\n", "utf8");
    const oid = commitAll(repoDir, "add blank line");

    const blankRun = await runExecutableReview(
      {
        repo: "krdn/gon-orca-bots",
        repoPath: repoDir,
        headRefOid: oid,
        risk: "high",
        isCrossRepository: false,
        trustedAuthor: true,
        target: "src/blank.mjs:2",
        argv: [process.execPath, "-e", "console.error('repro on blank line'); process.exit(1);"],
      },
      { sandboxMode: "chmod-ro" }
    );
    assert.equal(blankRun.ok, true);
    assert.equal(blankRun.evidence.target.excerpt, "(empty line)");
    assert.equal(acceptExecutableReviewResult(blankRun.evidence, { expectedHeadRefOid: oid }).accepted, true);

    const realOut = path.join(tmpDir, "real-out");
    mkdirSync(realOut, { recursive: true });
    const symOut = path.join(tmpDir, "sym-out");
    symlinkSync(realOut, symOut);
    assert.throws(
      () => persistImmutableEvidence(blankRun.evidence, path.join(symOut, "nested", "ev.json")),
      (err) => err?.code === "UNSAFE_EVIDENCE_PARENT_DIR"
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
