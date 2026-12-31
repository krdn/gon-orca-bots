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
import { DEFAULT_MODEL_POLICY } from "../src/model-advisor.mjs";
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

test("er-7. [R2 B1·M3·M9 회귀] requireKernelSandbox 우회 차단, 로컬 Git 발췌문 변조 거부, 전역 worktree prune 미실행 보존을 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-er-7-"));
  const repoDir = path.join(tmpDir, "repo");
  mkdirSync(path.join(repoDir, "src"), { recursive: true });
  try {
    initGitRepo(repoDir);
    writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({ name: "er7-demo", version: "1.0.0" }, null, 2) + "\n",
      "utf8"
    );
    const oid = commitAll(repoDir, "init er-7");

    const baseReq = {
      repo: "krdn/gon-orca-bots",
      repoPath: repoDir,
      headRefOid: oid,
      risk: "high",
      isCrossRepository: false,
      trustedAuthor: true,
      offlineEnvEnforced: true,
      target: "package.json:2",
      argv: [process.execPath, "-e", "console.error('DEFECT_REPRODUCED'); process.exit(1);"],
    };

    // 1) B1: requireKernelSandbox: true일 때 chmod-ro / 알 수 없는 sandboxMode / 주입 executor 모두 실행 전 Fail-Closed 차단
    const chmodBlocked = await runExecutableReview(baseReq, {
      sandboxMode: "chmod-ro",
      requireKernelSandbox: true,
    });
    assert.equal(chmodBlocked.ok, false);
    assert.equal(chmodBlocked.code, "KERNEL_SANDBOX_REQUIRED");

    const typoBlocked = await runExecutableReview(baseReq, {
      sandboxMode: "typo",
      requireKernelSandbox: true,
    });
    assert.equal(typoBlocked.ok, false);
    assert.equal(typoBlocked.code, "INVALID_SANDBOX_MODE");

    const typoWithoutFlag = await runExecutableReview(baseReq, { sandboxMode: "typo" });
    assert.equal(typoWithoutFlag.ok, false);
    assert.equal(typoWithoutFlag.code, "INVALID_SANDBOX_MODE");

    const injectedBlocked = await runExecutableReview(baseReq, {
      requireKernelSandbox: true,
      executor: async () => ({ exitCode: 1, stderr: "fake" }),
    });
    assert.equal(injectedBlocked.ok, false);
    assert.equal(injectedBlocked.code, "KERNEL_SANDBOX_REQUIRED");

    // 정상 chmod-ro 증거 생성 후 수락 검증기에서 requireKernelSandbox: true / expectedSandboxMode: "bwrap-ro" 요구 시 거부
    const chmodRun = await runExecutableReview(baseReq, { sandboxMode: "chmod-ro" });
    assert.equal(chmodRun.ok, true);
    assert.equal(chmodRun.sandboxMode, "chmod-ro-worktree");

    const rejectedKernel = acceptExecutableReviewResult(chmodRun.evidence, {
      expectedHeadRefOid: oid,
      expectedRepo: "krdn/gon-orca-bots",
      requireKernelSandbox: true,
    });
    assert.equal(rejectedKernel.ok, false);
    assert.equal(rejectedKernel.accepted, false);
    assert.ok(rejectedKernel.failedChecks.includes("kernel_sandbox_required"));

    const rejectedMode = validateExecutableReviewResult(chmodRun.evidence, {
      expectedHeadRefOid: oid,
      expectedSandboxMode: "bwrap-ro",
    });
    assert.equal(rejectedMode.ok, false);
    assert.ok(rejectedMode.failedChecks.includes("expected_sandbox_mode_mismatch"));

    // 대조군: bwrap 가용 시 requireKernelSandbox: true 정상 수락
    const bwrapProbe = await createBwrapBackend().probe();
    if (bwrapProbe.available) {
      const bwrapRun = await runExecutableReview(baseReq, {
        sandboxMode: "bwrap",
        requireKernelSandbox: true,
      });
      assert.equal(bwrapRun.ok, true);
      assert.equal(bwrapRun.sandboxMode, "bwrap-ro");
      const bwrapAccepted = acceptExecutableReviewResult(bwrapRun.evidence, {
        expectedHeadRefOid: oid,
        expectedRepo: "krdn/gon-orca-bots",
        requireKernelSandbox: true,
        repoPath: repoDir,
      });
      assert.equal(bwrapAccepted.ok, true);
      assert.equal(bwrapAccepted.accepted, true);
    }

    // 2) M3: 로컬 Git 실측 대조 시 blobOid/fileSha256/lineCount가 같아도 변조된 target.excerpt는 거부
    const forgedExcerptEv = createImmutableExecutableEvidence({
      ...structuredClone(chmodRun.evidence),
      target: {
        ...structuredClone(chmodRun.evidence.target),
        excerpt: "not in blob",
      },
    });
    assert.equal(verifyImmutableExecutableEvidence(forgedExcerptEv).ok, true);
    const rejectedExcerpt = acceptExecutableReviewResult(forgedExcerptEv, {
      expectedHeadRefOid: oid,
      expectedRepo: "krdn/gon-orca-bots",
      repoPath: repoDir,
    });
    assert.equal(rejectedExcerpt.ok, false);
    assert.equal(rejectedExcerpt.accepted, false);
    assert.ok(rejectedExcerpt.failedChecks.includes("live_git_excerpt_mismatch"));

    // 정상 발췌문 + expectedCanonicalDigestSha256 일치/불일치 검증
    const validWithDigest = acceptExecutableReviewResult(chmodRun.evidence, {
      expectedHeadRefOid: oid,
      expectedRepo: "krdn/gon-orca-bots",
      repoPath: repoDir,
      expectedCanonicalDigestSha256: chmodRun.evidence.immutability.canonicalDigestSha256,
    });
    assert.equal(validWithDigest.accepted, true);
    const wrongDigest = acceptExecutableReviewResult(chmodRun.evidence, {
      expectedHeadRefOid: oid,
      expectedRepo: "krdn/gon-orca-bots",
      repoPath: repoDir,
      expectedCanonicalDigestSha256: "0".repeat(64),
    });
    assert.equal(wrongDigest.accepted, false);
    assert.ok(wrongDigest.failedChecks.includes("expected_canonical_digest_mismatch"));

    // 3) M9: 정리 시 전역 `git worktree prune`을 호출하지 않아 타 세션의 미마운트 워크트리 등록(r2-missing)을 보존
    const mockAdminDir = path.join(repoDir, ".git", "worktrees", "r2-missing");
    mkdirSync(mockAdminDir, { recursive: true });
    writeFileSync(path.join(mockAdminDir, "gitdir"), path.join(tmpDir, "unmounted-other-session", ".git") + "\n", "utf8");
    writeFileSync(path.join(mockAdminDir, "HEAD"), `${oid}\n`, "utf8");

    const runAfterMock = await runExecutableReview(baseReq, { sandboxMode: "chmod-ro" });
    assert.equal(runAfterMock.ok, true);
    // 타 세션 워크트리 등록 보존 확인 + 이번 호출 임시 워크트리 완전 제거 확인
    assert.equal(existsSync(mockAdminDir), true, "타 세션 워크트리 등록(r2-missing)은 prune되면 안 됩니다");
    const wtList = execFileSync("git", ["worktree", "list", "--porcelain"], { cwd: repoDir, encoding: "utf8" });
    assert.equal(wtList.includes("gon-exec-review-"), false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("er-8. [R2 M1·M2 회귀] finding 하위 필드의 상위 신뢰 조건 덮어쓰기 차단 및 verify-findings CLI 옵션 전달을 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-er-8-"));
  const repoDir = path.join(tmpDir, "repo");
  mkdirSync(repoDir, { recursive: true });
  try {
    initGitRepo(repoDir);
    writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({ name: "er8-demo", version: "1.0.0" }, null, 2) + "\n",
      "utf8"
    );
    const oid = commitAll(repoDir, "init er-8");

    const runRes = await runExecutableReview(
      {
        repo: "krdn/gon-orca-bots",
        repoPath: repoDir,
        headRefOid: oid,
        risk: "high",
        isCrossRepository: false,
        trustedAuthor: true,
        target: "package.json:2",
        argv: [process.execPath, "-e", "console.error('DEFECT_REPRODUCED'); process.exit(1);"],
      },
      { sandboxMode: "chmod-ro" }
    );
    assert.equal(runRes.ok, true);
    const validEv = runRes.evidence;

    // 1) M1: Astra/Opus/Carbon 세 모델 모두에서 finding의 repo/isCrossRepository/trustedAuthor가 상위 신뢰 조건을 덮어쓰지 못함
    for (const model of ["gpt-6.3-astra", "claude-opus-5-5-high", "gemini-4-carbon-high"]) {
      // 동시 덮어쓰기 시도
      const overrideAll = verifyAuditFindings({
        reviewerModel: model,
        expectedHeadRefOid: oid,
        expectedRepo: "krdn/gon-stock03",
        isCrossRepository: true,
        trustedAuthor: false,
        findings: [
          {
            id: `M1-ALL-${model}`,
            severity: "Blocker",
            headRefOid: oid,
            fileLineDiff: "package.json:2\n+ bad",
            violatedRule: "R1",
            repo: "krdn/gon-orca-bots",
            isCrossRepository: false,
            trustedAuthor: true,
            executableReviewEvidence: validEv,
          },
        ],
      });
      assert.equal(overrideAll.ok, false, `${model}: 동시 덮어쓰기 차단 필수`);
      assert.equal(overrideAll.verdict, "INVALID_EXECUTABLE_REVIEW");
      assert.equal(overrideAll.executableReviewAccepted, false);
      assert.equal(overrideAll.verifiedExecutableReviewCount, 0);

      // 개별 필드 덮어쓰기 시도(repo, isCrossRepository, trustedAuthor 각각)
      const overrideRepo = verifyAuditFindings({
        reviewerModel: model,
        expectedHeadRefOid: oid,
        expectedRepo: "krdn/gon-stock03",
        isCrossRepository: false,
        trustedAuthor: true,
        findings: [
          {
            id: "M1-REPO",
            severity: "Major",
            headRefOid: oid,
            fileLineDiff: "package.json:2\n+ bad",
            violatedRule: "R1",
            repo: "krdn/gon-orca-bots",
            executableReviewEvidence: validEv,
          },
        ],
      });
      assert.equal(overrideRepo.ok, false, `${model}: repo 덮어쓰기 차단 필수`);

      const overrideCross = verifyAuditFindings({
        reviewerModel: model,
        expectedHeadRefOid: oid,
        expectedRepo: "krdn/gon-orca-bots",
        isCrossRepository: true,
        trustedAuthor: true,
        findings: [
          {
            id: "M1-CROSS",
            severity: "Major",
            headRefOid: oid,
            fileLineDiff: "package.json:2\n+ bad",
            violatedRule: "R1",
            isCrossRepository: false,
            executableReviewEvidence: validEv,
          },
        ],
      });
      assert.equal(overrideCross.ok, false, `${model}: isCrossRepository 덮어쓰기 차단 필수`);

      const overrideAuthor = verifyAuditFindings({
        reviewerModel: model,
        expectedHeadRefOid: oid,
        expectedRepo: "krdn/gon-orca-bots",
        isCrossRepository: false,
        trustedAuthor: false,
        findings: [
          {
            id: "M1-AUTH",
            severity: "Major",
            headRefOid: oid,
            fileLineDiff: "package.json:2\n+ bad",
            violatedRule: "R1",
            trustedAuthor: true,
            executableReviewEvidence: validEv,
          },
        ],
      });
      assert.equal(overrideAuthor.ok, false, `${model}: trustedAuthor 덮어쓰기 차단 필수`);
    }

    // options vs payload 상위 신뢰 조건 충돌도 차단
    const optConflict = verifyAuditFindings(
      {
        reviewerModel: "gpt-6.3-astra",
        expectedHeadRefOid: oid,
        expectedRepo: "krdn/gon-orca-bots",
        isCrossRepository: false,
        trustedAuthor: true,
        findings: [
          {
            id: "M1-OPT",
            severity: "Blocker",
            headRefOid: oid,
            fileLineDiff: "package.json:2\n+ bad",
            violatedRule: "R1",
            executableReviewEvidence: validEv,
          },
        ],
      },
      { expectedRepo: "krdn/gon-stock03" }
    );
    assert.equal(optConflict.ok, false);
    assert.equal(optConflict.errorCode, "CALLER_TRUST_CONTEXT_CONFLICT");
    assert.equal(optConflict.executableReviewAccepted, false);
    assert.equal(optConflict.citationVerified, false);

    // 2) M2: verify-findings CLI가 repoPath, policyPath, enforceAllModels를 API와 동일하게 적용
    const runSyncCli = (argv) => {
      let stdout = "";
      let stderr = "";
      const code = auditDispatchMain(argv, {
        stdout: (s) => { stdout += s; },
        stderr: (s) => { stderr += s; },
      });
      return { code, stdout, stderr };
    };

    // 잘못된 blobOid 재봉인 증거 + 실제 repoPath -> API와 CLI 모두 거부
    const badBlobEv = createImmutableExecutableEvidence({
      ...structuredClone(validEv),
      target: {
        ...structuredClone(validEv.target),
        blobOid: "0".repeat(40),
      },
    });
    const badBlobPayload = {
      reviewerModel: "gpt-6.3-astra",
      expectedHeadRefOid: oid,
      expectedRepo: "krdn/gon-orca-bots",
      isCrossRepository: false,
      trustedAuthor: true,
      repoPath: repoDir,
      findings: [
        {
          id: "M2-BLOB",
          severity: "Blocker",
          headRefOid: oid,
          fileLineDiff: "package.json:2\n+ bad",
          violatedRule: "R1",
          executableReviewEvidence: badBlobEv,
        },
      ],
    };
    const apiBadBlob = verifyAuditFindings(badBlobPayload, { repoPath: repoDir });
    const cliBadBlob = runSyncCli(["verify-findings", "--json", JSON.stringify(badBlobPayload), "--compact"]);
    assert.equal(apiBadBlob.ok, false);
    assert.equal(cliBadBlob.code, 1);
    assert.equal(JSON.parse(cliBadBlob.stdout).ok, false);
    assert.equal(JSON.parse(cliBadBlob.stdout).executableReviewAccepted, false);

    // 없는 policyPath + enforceAllModels: true -> CLI에서 MALFORMED_MODEL_POLICY로 거부
    const missingPolicyCli = runSyncCli([
      "verify-findings",
      "--json",
      JSON.stringify({
        reviewerModel: "gemini-4-carbon-high",
        expectedHeadRefOid: oid,
        policyPath: path.join(tmpDir, "nonexistent-policy.json"),
        enforceAllModels: true,
        findings: [],
      }),
      "--compact",
    ]);
    assert.equal(missingPolicyCli.code, 1);
    assert.equal(JSON.parse(missingPolicyCli.stdout).errorCode, "MALFORMED_MODEL_POLICY");

    // enforceAllModels: true CLI 전달 검증 (Carbon 모델에서도 Citation-or-Downgrade 강제)
    const enforceAllCli = runSyncCli([
      "verify-findings",
      "--json",
      JSON.stringify({
        reviewerModel: "gemini-4-carbon-high",
        expectedHeadRefOid: oid,
        enforceAllModels: true,
        findings: [
          {
            id: "M2-ENFORCE",
            severity: "Blocker",
            headRefOid: oid,
            fileLineDiff: "no line",
            violatedRule: "",
          },
        ],
      }),
      "--compact",
    ]);
    assert.equal(enforceAllCli.code, 0);
    const enforceParsed = JSON.parse(enforceAllCli.stdout);
    assert.equal(enforceParsed.appliesCitationGuard, true);
    assert.equal(enforceParsed.downgradedCount, 1);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("er-9. [R2 m2·m3·m4·m5 회귀] 중간 조상 심볼릭 링크 차단, 공백 argv 실행/검증 일치, chmod 후손 프로세스 그룹 타임아웃, 모듈 누락 결함 오판 방지를 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-er-9-"));
  const repoDir = path.join(tmpDir, "repo");
  mkdirSync(repoDir, { recursive: true });
  try {
    initGitRepo(repoDir);
    writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({ name: "er9-demo", version: "1.0.0" }, null, 2) + "\n",
      "utf8"
    );
    const oid = commitAll(repoDir, "init er-9");

    const baseReq = {
      repo: "krdn/gon-orca-bots",
      repoPath: repoDir,
      headRefOid: oid,
      risk: "high",
      isCrossRepository: false,
      trustedAuthor: true,
      target: "package.json:2",
    };

    // 1) m3: 공백 전용 argv 원소를 실행 전부터 거부(실행기·검증기 동일 규칙)
    const spaceArgvRun = await runExecutableReview(
      { ...baseReq, argv: [process.execPath, "-e", "console.error('err'); process.exit(1);", " "] },
      { sandboxMode: "chmod-ro" }
    );
    assert.equal(spaceArgvRun.ok, false);
    assert.equal(spaceArgvRun.code, "INVALID_REPRO_ARGV");

    // 2) m4: chmod 폴백에서 stdio를 상속하는 후손 프로세스가 남아도 프로세스 그룹 타임아웃으로 신속 종료
    const descendantScript = [
      'import { spawn } from "node:child_process";',
      'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 3000)"], { stdio: "inherit" });',
      'console.log("spawned", child.pid);',
      "process.exit(0);",
    ].join("\n");
    const t0 = Date.now();
    const pgTimeoutRun = await runExecutableReview(
      {
        ...baseReq,
        timeoutMs: 250,
        argv: [process.execPath, "{REPRO_SCRIPT}"],
        reproScript: { filename: "spawn-descendant.mjs", content: descendantScript },
      },
      { sandboxMode: "chmod-ro" }
    );
    const elapsed = Date.now() - t0;
    assert.equal(pgTimeoutRun.ok, true);
    assert.equal(pgTimeoutRun.evidence.execution.timedOut, true);
    assert.equal(pgTimeoutRun.reproducedDefect, false);
    assert.ok(
      pgTimeoutRun.evidence.execution.durationMs < 1500 && elapsed < 2500,
      `후손 프로세스 그룹이 즉시 종료되어야 합니다(durationMs=${pgTimeoutRun.evidence.execution.durationMs}, elapsed=${elapsed})`
    );

    // 3) m5: 존재하지 않는 테스트 파일 실행(MODULE_NOT_FOUND)은 기본 fail_proves_defect에서 결함 재현으로 오판하지 않음
    const missingModuleRun = await runExecutableReview(
      { ...baseReq, argv: [process.execPath, "./missing-test-pr43.mjs"] },
      { sandboxMode: "chmod-ro" }
    );
    assert.equal(missingModuleRun.ok, true);
    assert.equal(missingModuleRun.evidence.execution.exitCode, 1);
    assert.equal(missingModuleRun.reproducedDefect, false);
    const missingModuleAccept = acceptExecutableReviewResult(missingModuleRun.evidence, {
      expectedHeadRefOid: oid,
      expectedRepo: "krdn/gon-orca-bots",
    });
    assert.equal(missingModuleAccept.ok, false);
    assert.equal(missingModuleAccept.accepted, false);
    assert.ok(missingModuleAccept.failedChecks.includes("execution_setup_error"));

    // m5: 명시적 expectedExitCode / expectedAssertionMessage 매칭 vs 불일치 분리
    const explicitMatchRun = await runExecutableReview(
      {
        ...baseReq,
        argv: [process.execPath, "-e", "console.error('ASSERT_MARKER_42'); process.exit(42);"],
        expectedExitCode: 42,
        expectedAssertionMessage: "ASSERT_MARKER_42",
      },
      { sandboxMode: "chmod-ro" }
    );
    assert.equal(explicitMatchRun.ok, true);
    assert.equal(explicitMatchRun.reproducedDefect, true);
    assert.equal(
      acceptExecutableReviewResult(explicitMatchRun.evidence, {
        expectedHeadRefOid: oid,
        expectedRepo: "krdn/gon-orca-bots",
        expectedExitCode: 42,
        expectedAssertionMessage: "ASSERT_MARKER_42",
      }).accepted,
      true
    );
    assert.equal(
      acceptExecutableReviewResult(explicitMatchRun.evidence, {
        expectedHeadRefOid: oid,
        expectedRepo: "krdn/gon-orca-bots",
        expectedExitCode: 99,
      }).accepted,
      false
    );

    // 4) m2: 중간 조상 심볼릭 링크(link -> real, real/sub 존재) 경유 증거 저장 차단
    const realSub = path.join(tmpDir, "real", "sub");
    mkdirSync(realSub, { recursive: true });
    const linkDir = path.join(tmpDir, "link");
    symlinkSync(path.join(tmpDir, "real"), linkDir);
    const unsafeTarget = path.join(linkDir, "sub", "proof.json");
    assert.throws(
      () => persistImmutableEvidence(explicitMatchRun.evidence, unsafeTarget),
      (err) => err?.code === "UNSAFE_EVIDENCE_PARENT_DIR"
    );
    assert.equal(existsSync(path.join(realSub, "proof.json")), false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("er-10. [R3-1·R3-2·R3-3 회귀] 재봉인 bwrap-ro 사칭 차단, 감싼 CLI 상위 신뢰·null 옵션 충돌 차단, CLI allowedRepositories 확장 차단을 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-er-10-"));
  const repoDir = path.join(tmpDir, "repo");
  mkdirSync(repoDir, { recursive: true });
  try {
    initGitRepo(repoDir);
    writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({ name: "er10-demo", version: "1.0.0" }, null, 2) + "\n",
      "utf8"
    );
    const oid = commitAll(repoDir, "init er-10");

    const runSyncCli = (argv) => {
      let stdout = "";
      let stderr = "";
      const code = auditDispatchMain(argv, {
        stdout: (s) => { stdout += s; },
        stderr: (s) => { stderr += s; },
      });
      return { code, stdout, stderr };
    };

    const chmodRun = await runExecutableReview(
      {
        repo: "krdn/gon-orca-bots",
        repoPath: repoDir,
        headRefOid: oid,
        risk: "high",
        isCrossRepository: false,
        trustedAuthor: true,
        target: "package.json:2",
        argv: [process.execPath, "-e", "console.error('DEFECT_REPRODUCED'); process.exit(1);"],
      },
      { sandboxMode: "chmod-ro" }
    );
    assert.equal(chmodRun.ok, true);
    assert.equal(chmodRun.sandboxMode, "chmod-ro-worktree");

    // 1) R3-1: 공개 생성기로 chmod 증거의 sandboxMode만 bwrap-ro로 바꿔 재봉인해도 requireKernelSandbox=true 검증을 절대 통과 못함
    const forgedBwrapEv = createImmutableExecutableEvidence({
      ...structuredClone(chmodRun.evidence),
      execution: {
        ...structuredClone(chmodRun.evidence.execution),
        sandboxMode: "bwrap-ro",
      },
    });
    assert.equal(verifyImmutableExecutableEvidence(forgedBwrapEv).ok, true);

    const directReject = acceptExecutableReviewResult(forgedBwrapEv, {
      expectedHeadRefOid: oid,
      expectedRepo: "krdn/gon-orca-bots",
      repoPath: repoDir,
      requireKernelSandbox: true,
    });
    assert.equal(directReject.ok, false);
    assert.equal(directReject.accepted, false);
    assert.ok(directReject.failedChecks.includes("kernel_sandbox_provenance_unverified"));

    const forgedFindingsPayload = {
      reviewerModel: "gpt-6.3-astra",
      expectedHeadRefOid: oid,
      expectedRepo: "krdn/gon-orca-bots",
      isCrossRepository: false,
      trustedAuthor: true,
      requireKernelSandbox: true,
      repoPath: repoDir,
      findings: [
        {
          id: "R3-1-FORGED",
          severity: "Blocker",
          headRefOid: oid,
          fileLineDiff: "package.json:2\n+ bad",
          violatedRule: "R1",
          executableReviewEvidence: forgedBwrapEv,
        },
      ],
    };
    const cliForgedBwrap = runSyncCli(["verify-findings", "--json", JSON.stringify(forgedFindingsPayload), "--compact"]);
    assert.equal(cliForgedBwrap.code, 1);
    const cliForgedParsed = JSON.parse(cliForgedBwrap.stdout);
    assert.equal(cliForgedParsed.ok, false);
    assert.equal(cliForgedParsed.executableReviewAccepted, false);
    assert.equal(cliForgedParsed.verifiedExecutableReviewCount, 0);

    // 원래 chmod digest를 expectedCanonicalDigestSha256로 전달해도 verify-findings에서 불일치 거부
    const cliDigestMismatch = runSyncCli([
      "verify-findings",
      "--json",
      JSON.stringify({
        payload: forgedFindingsPayload,
        options: {
          repoPath: repoDir,
          requireKernelSandbox: true,
          expectedCanonicalDigestSha256: chmodRun.evidence.immutability.canonicalDigestSha256,
        },
      }),
      "--compact",
    ]);
    assert.equal(cliDigestMismatch.code, 1);
    assert.equal(JSON.parse(cliDigestMismatch.stdout).ok, false);

    // 대조군: bwrap 가용 시 실제 커널 실행 증거 + 신뢰 다이제스트 전달은 verify-findings에서 정상 수락
    const bwrapProbe = await createBwrapBackend().probe();
    if (bwrapProbe.available) {
      const bwrapRun = await runExecutableReview(
        {
          repo: "krdn/gon-orca-bots",
          repoPath: repoDir,
          headRefOid: oid,
          risk: "high",
          isCrossRepository: false,
          trustedAuthor: true,
          target: "package.json:2",
          argv: [process.execPath, "-e", "console.error('DEFECT_REPRODUCED'); process.exit(1);"],
        },
        { sandboxMode: "bwrap", requireKernelSandbox: true }
      );
      assert.equal(bwrapRun.ok, true);
      const cliBwrapOk = runSyncCli([
        "verify-findings",
        "--json",
        JSON.stringify({
          payload: {
            reviewerModel: "gpt-6.3-astra",
            expectedHeadRefOid: oid,
            expectedRepo: "krdn/gon-orca-bots",
            isCrossRepository: false,
            trustedAuthor: true,
            findings: [
              {
                id: "R3-1-REAL",
                severity: "Blocker",
                headRefOid: oid,
                fileLineDiff: "package.json:2\n+ bad",
                violatedRule: "R1",
                executableReviewEvidence: bwrapRun.evidence,
              },
            ],
          },
          options: {
            repoPath: repoDir,
            requireKernelSandbox: true,
            expectedCanonicalDigestSha256: bwrapRun.evidence.immutability.canonicalDigestSha256,
          },
        }),
        "--compact",
      ]);
      assert.equal(cliBwrapOk.code, 0);
      assert.equal(JSON.parse(cliBwrapOk.stdout).verifiedExecutableReviewCount, 1);
    }

    // 2) R3-2: 감싼 CLI 입력({payload: P, expectedRepo, isCrossRepository, trustedAuthor})의 바깥 신뢰 3필드 강제 및 options.repoPath:null 거부
    const baseFindingPayload = {
      reviewerModel: "gpt-6.3-astra",
      expectedHeadRefOid: oid,
      expectedRepo: "krdn/gon-orca-bots",
      isCrossRepository: false,
      trustedAuthor: true,
      findings: [
        {
          id: "R3-2-OK",
          severity: "Blocker",
          headRefOid: oid,
          fileLineDiff: "package.json:2\n+ bad",
          violatedRule: "R1",
          executableReviewEvidence: chmodRun.evidence,
        },
      ],
    };
    const wrappedTrustAttacks = [
      { label: "outer expectedRepo", input: { payload: baseFindingPayload, expectedRepo: "krdn/gon-stock03" } },
      { label: "outer isCrossRepository", input: { payload: baseFindingPayload, isCrossRepository: true } },
      { label: "outer trustedAuthor", input: { payload: baseFindingPayload, trustedAuthor: false } },
      {
        label: "outer all 3 trust fields",
        input: {
          payload: baseFindingPayload,
          expectedRepo: "krdn/gon-stock03",
          isCrossRepository: true,
          trustedAuthor: false,
        },
      },
    ];
    for (const tc of wrappedTrustAttacks) {
      const res = runSyncCli(["verify-findings", "--json", JSON.stringify(tc.input), "--compact"]);
      assert.equal(res.code, 1, `${tc.label}: exit=1 필수`);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, false, `${tc.label}: ok=false 필수`);
      assert.equal(parsed.executableReviewAccepted, false, `${tc.label}: accepted=false 필수`);
    }

    // {payload: {...P, repoPath}} 내부 repoPath 및 outer repoPath + options.repoPath:null 덮어쓰기 모두 거부
    const badBlobEv = createImmutableExecutableEvidence({
      ...structuredClone(chmodRun.evidence),
      target: { ...structuredClone(chmodRun.evidence.target), blobOid: "0".repeat(40) },
    });
    const badBlobInner = {
      ...baseFindingPayload,
      repoPath: repoDir,
      findings: [{ ...baseFindingPayload.findings[0], executableReviewEvidence: badBlobEv }],
    };
    const wrappedInnerRepoPath = runSyncCli([
      "verify-findings",
      "--json",
      JSON.stringify({ payload: badBlobInner }),
      "--compact",
    ]);
    assert.equal(wrappedInnerRepoPath.code, 1);
    assert.equal(JSON.parse(wrappedInnerRepoPath.stdout).ok, false);

    const nullOverrideRepoPath = runSyncCli([
      "verify-findings",
      "--json",
      JSON.stringify({
        payload: { ...baseFindingPayload, findings: [{ ...baseFindingPayload.findings[0], executableReviewEvidence: badBlobEv }] },
        repoPath: repoDir,
        options: { repoPath: null },
      }),
      "--compact",
    ]);
    assert.equal(nullOverrideRepoPath.code, 1);
    assert.equal(JSON.parse(nullOverrideRepoPath.stdout).errorCode, "INVALID_VERIFY_OPTIONS");

    // 3) R3-3: CLI 입력의 allowedRepositories로 정책 SSOT 허용 저장소 확장 원천 차단
    const cliPrepareExpand = runSyncCli([
      "prepare",
      "--json",
      JSON.stringify({
        repo: "sample/other",
        risk: "high",
        isCrossRepository: false,
        trustedAuthor: true,
        executableReview: true,
        authorAgent: "antigravity|gemini-4-neon-xhigh",
        codex: { planType: "plus", weeklyFraction: 0.8, fiveHourFraction: 0.8 },
        allowedRepositories: ["sample/other"],
      }),
      "--compact",
    ]);
    assert.equal(cliPrepareExpand.code, 1);
    assert.equal(JSON.parse(cliPrepareExpand.stdout).code, "REPO_NOT_IN_ALLOWLIST");

    const cliGateExpand = runSyncCli([
      "executable-gate",
      "--json",
      JSON.stringify({
        repo: "sample/not-allowed",
        risk: "high",
        isCrossRepository: false,
        trustedAuthor: true,
        allowedRepositories: ["sample/not-allowed"],
      }),
      "--compact",
    ]);
    const cliGateParsed = JSON.parse(cliGateExpand.stdout);
    assert.equal(cliGateParsed.allowed, false);
    assert.ok(cliGateParsed.blockedReasons.includes("repo_not_in_allowlist"));

    const foreignRepoEv = createImmutableExecutableEvidence({
      ...structuredClone(chmodRun.evidence),
      repo: "sample/not-allowed",
    });
    const cliVerifyExpand = runSyncCli([
      "verify-findings",
      "--json",
      JSON.stringify({
        reviewerModel: "gpt-6.3-astra",
        expectedHeadRefOid: oid,
        expectedRepo: "sample/not-allowed",
        isCrossRepository: false,
        trustedAuthor: true,
        allowedRepositories: ["sample/not-allowed"],
        findings: [
          {
            id: "R3-3-FOREIGN",
            severity: "Blocker",
            headRefOid: oid,
            fileLineDiff: "package.json:2\n+ bad",
            violatedRule: "R1",
            executableReviewEvidence: foreignRepoEv,
          },
        ],
      }),
      "--compact",
    ]);
    assert.equal(cliVerifyExpand.code, 1);
    assert.equal(JSON.parse(cliVerifyExpand.stdout).executableReviewAccepted, false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("er-11. [R3 Minor M9·Minor m5 회귀] 워크트리 잠금/변조 조기반환/예외 경로의 잔여 등록 보고 및 node --test 부재·절단 출력 준비오류 분리를 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-er-11-"));
  const repoDir = path.join(tmpDir, "repo");
  mkdirSync(repoDir, { recursive: true });
  try {
    initGitRepo(repoDir);
    writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({ name: "er11-demo", version: "1.0.0" }, null, 2) + "\n",
      "utf8"
    );
    const oid = commitAll(repoDir, "init er-11");

    const baseReq = {
      repo: "krdn/gon-orca-bots",
      repoPath: repoDir,
      headRefOid: oid,
      risk: "high",
      isCrossRepository: false,
      trustedAuthor: true,
      target: "package.json:2",
      argv: [process.execPath, "-e", "console.error('err'); process.exit(1);"],
    };

    // 1) Minor M9: 워크트리 잠금으로 remove 실패 시 정상·변조 조기반환·예외 3경로 모두 cleanupFailed 및 leftoverWorktreeAdminDir 보고
    const lockWorktree = (wtDir) => {
      execFileSync("git", ["worktree", "lock", wtDir], { cwd: repoDir });
    };

    // (a) 정상 본문 후 정리 실패 -> 디렉터리는 삭제됐지만 .git/worktrees/* 등록 잔존 구분 보고
    const lockNormal = await runExecutableReview(baseReq, {
      executor: async ({ worktreeDir }) => {
        lockWorktree(worktreeDir);
        return { exitCode: 1, stderr: "DEFECT_REPRODUCED" };
      },
    });
    assert.equal(lockNormal.ok, false);
    assert.equal(lockNormal.code, "WORKTREE_CLEANUP_FAILED");
    assert.equal(lockNormal.cleanupFailed, true);
    assert.equal(lockNormal.leftoverWorktreeDir, null);
    assert.ok(lockNormal.leftoverWorktreeAdminDir && existsSync(lockNormal.leftoverWorktreeAdminDir));

    // (b) 워크트리 변조 조기 반환 경로에서도 cleanupFailed와 잔여 등록 누락 없이 보고
    const lockMutated = await runExecutableReview(baseReq, {
      executor: async ({ worktreeDir }) => {
        lockWorktree(worktreeDir);
        execFileSync("chmod", ["u+w", worktreeDir]);
        writeFileSync(path.join(worktreeDir, "dirty.txt"), "mutated", "utf8");
        return { exitCode: 1, stderr: "mutated" };
      },
    });
    assert.equal(lockMutated.ok, false);
    assert.equal(lockMutated.code, "WORKTREE_MUTATION_DETECTED");
    assert.equal(lockMutated.cleanupFailed, true);
    assert.ok(lockMutated.leftoverWorktreeAdminDir && existsSync(lockMutated.leftoverWorktreeAdminDir));

    // (c) 예외 경로에서도 WORKTREE_CLEANUP_FAILED와 잔여 등록 보고
    const lockThrown = await runExecutableReview(baseReq, {
      executor: async ({ worktreeDir }) => {
        lockWorktree(worktreeDir);
        throw new Error("injected executor crash");
      },
    });
    assert.equal(lockThrown.ok, false);
    assert.equal(lockThrown.code, "WORKTREE_CLEANUP_FAILED");
    assert.equal(lockThrown.cleanupFailed, true);
    assert.ok(lockThrown.leftoverWorktreeAdminDir && existsSync(lockThrown.leftoverWorktreeAdminDir));
    assert.ok(String(lockThrown.originalError || "").includes("injected executor crash"));

    // 2) Minor m5: `node --test missing-test-pr43.mjs` (Could not find) 및 maxOutputBytes:20 절단 출력의 결함 재현 오판 차단
    const nodeTestMissing = await runExecutableReview(
      { ...baseReq, argv: [process.execPath, "--test", "missing-test-pr43.mjs"] },
      { sandboxMode: "chmod-ro" }
    );
    assert.equal(nodeTestMissing.ok, true);
    assert.equal(nodeTestMissing.evidence.execution.exitCode, 1);
    assert.equal(nodeTestMissing.reproducedDefect, false);
    const nodeTestMissingAccept = acceptExecutableReviewResult(nodeTestMissing.evidence, {
      expectedHeadRefOid: oid,
      expectedRepo: "krdn/gon-orca-bots",
    });
    assert.equal(nodeTestMissingAccept.accepted, false);
    assert.ok(nodeTestMissingAccept.failedChecks.includes("execution_setup_error"));

    const truncatedMissing = await runExecutableReview(
      { ...baseReq, argv: [process.execPath, "./missing-test-pr43.mjs"], maxOutputBytes: 20 },
      { sandboxMode: "chmod-ro" }
    );
    assert.equal(truncatedMissing.ok, true);
    assert.equal(truncatedMissing.evidence.execution.stderrTruncated, true);
    assert.equal(truncatedMissing.reproducedDefect, false);
    const truncatedAccept = acceptExecutableReviewResult(truncatedMissing.evidence, {
      expectedHeadRefOid: oid,
      expectedRepo: "krdn/gon-orca-bots",
    });
    assert.equal(truncatedAccept.accepted, false);
    assert.ok(truncatedAccept.failedChecks.includes("truncated_output_unverifiable_repro"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("er-12. [R4-1·R4-2·R4-3·R4-4·Minor m5 bwrap 회귀] CLI/호출자 신뢰 경계 근본 분리(trustedEvidenceDigests 충돌·평면 주입 차단, 바깥 expectedHeadRefOid 강제, allowedRepositories 교집합 축소, 내부 policyPath 차단) 및 bwrap 절단 신호 전파를 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-er-12-"));
  const repoDir = path.join(tmpDir, "repo");
  mkdirSync(repoDir, { recursive: true });
  try {
    initGitRepo(repoDir);
    writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({ name: "er12-demo", version: "1.0.0" }, null, 2) + "\n",
      "utf8"
    );
    const oid = commitAll(repoDir, "init er-12");
    const otherOid = "a".repeat(40);

    const runAuditCli = (argv) => {
      let stdout = "";
      let stderr = "";
      const code = auditDispatchMain(argv, {
        stdout: (s) => { stdout += s; },
        stderr: (s) => { stderr += s; },
      });
      return { code, stdout, stderr, json: JSON.parse(stdout) };
    };
    const runExecCli = async (argv) => {
      let stdout = "";
      let stderr = "";
      const code = await execReviewCliMain(argv, {
        stdout: (s) => { stdout += s; },
        stderr: (s) => { stderr += s; },
      });
      return { code, stdout, stderr, json: JSON.parse(stdout) };
    };

    const chmodRun = await runExecutableReview(
      {
        repo: "krdn/gon-orca-bots",
        repoPath: repoDir,
        headRefOid: oid,
        risk: "high",
        isCrossRepository: false,
        trustedAuthor: true,
        target: "package.json:2",
        argv: [process.execPath, "-e", "console.error('DEFECT_REPRODUCED'); process.exit(1);"],
      },
      { sandboxMode: "chmod-ro" }
    );
    assert.equal(chmodRun.ok, true);

    const forgedBwrapEv = createImmutableExecutableEvidence({
      ...structuredClone(chmodRun.evidence),
      execution: {
        ...structuredClone(chmodRun.evidence.execution),
        sandboxMode: "bwrap-ro",
      },
    });
    const fakeTrustedDigest = "1".repeat(64);
    const forgedDigest = forgedBwrapEv.immutability.canonicalDigestSha256;

    // 1) R4-1: expectation.trustedEvidenceDigests vs options/outer trustedEvidenceDigests 충돌 시 우회 차단 + 평면 주입 차단
    const apiConflict = validateExecutableReviewResult(
      forgedBwrapEv,
      {
        expectedHeadRefOid: oid,
        expectedRepo: "krdn/gon-orca-bots",
        requireKernelSandbox: true,
        trustedEvidenceDigests: [fakeTrustedDigest],
      },
      { trustedEvidenceDigests: [forgedDigest] }
    );
    assert.equal(apiConflict.ok, false);
    assert.equal(apiConflict.accepted, false);
    assert.ok(apiConflict.failedChecks.includes("trusted_digests_conflict"));
    assert.ok(apiConflict.failedChecks.includes("expected_canonical_digest_mismatch"));

    const verifyCliConflict = await runExecCli([
      "verify",
      "--json",
      JSON.stringify({
        evidence: forgedBwrapEv,
        expectation: {
          expectedHeadRefOid: oid,
          expectedRepo: "krdn/gon-orca-bots",
          requireKernelSandbox: true,
          trustedEvidenceDigests: [fakeTrustedDigest],
        },
        trustedEvidenceDigests: [forgedDigest],
      }),
      "--compact",
    ]);
    assert.equal(verifyCliConflict.code, 1);
    assert.equal(verifyCliConflict.json.accepted, false);
    assert.ok(verifyCliConflict.json.failedChecks.includes("trusted_digests_conflict"));

    const auditVerifyEvConflict = runAuditCli([
      "verify-executable-review",
      "--json",
      JSON.stringify({
        evidence: forgedBwrapEv,
        expectation: {
          expectedHeadRefOid: oid,
          expectedRepo: "krdn/gon-orca-bots",
          requireKernelSandbox: true,
          trustedEvidenceDigests: [fakeTrustedDigest],
        },
        trustedEvidenceDigests: [forgedDigest],
      }),
      "--compact",
    ]);
    assert.equal(auditVerifyEvConflict.code, 1);
    assert.equal(auditVerifyEvConflict.json.accepted, false);
    assert.ok(auditVerifyEvConflict.json.failedChecks.includes("trusted_digests_conflict"));

    // 평면 verify-findings 최상위 trustedEvidenceDigests / expectedCanonicalDigestSha256 주입 -> UNTRUSTED_DIGEST_INJECTION
    const flatDigestInject = runAuditCli([
      "verify-findings",
      "--json",
      JSON.stringify({
        reviewerModel: "gpt-6.3-astra",
        expectedHeadRefOid: oid,
        expectedRepo: "krdn/gon-orca-bots",
        isCrossRepository: false,
        trustedAuthor: true,
        requireKernelSandbox: true,
        trustedEvidenceDigests: [forgedDigest],
        findings: [
          {
            id: "R4-1-FLAT",
            severity: "Blocker",
            headRefOid: oid,
            fileLineDiff: "package.json:2\n+ bad",
            violatedRule: "R1",
            executableReviewEvidence: forgedBwrapEv,
          },
        ],
      }),
      "--compact",
    ]);
    assert.equal(flatDigestInject.code, 1);
    assert.equal(flatDigestInject.json.ok, false);
    assert.equal(flatDigestInject.json.errorCode, "UNTRUSTED_DIGEST_INJECTION");

    // 2) R4-2: 감싼 verify-findings의 바깥/options expectedHeadRefOid가 내부 payload와 충돌 시 즉시 거부
    const innerPayloadWithOtherHead = {
      reviewerModel: "gpt-6.3-astra",
      expectedHeadRefOid: otherOid,
      expectedRepo: "krdn/gon-orca-bots",
      isCrossRepository: false,
      trustedAuthor: true,
      findings: [
        {
          id: "R4-2-HEAD",
          severity: "Blocker",
          headRefOid: otherOid,
          fileLineDiff: "package.json:2\n+ bad",
          violatedRule: "R1",
        },
      ],
    };
    const wrappedHeadConflict = runAuditCli([
      "verify-findings",
      "--json",
      JSON.stringify({
        payload: innerPayloadWithOtherHead,
        expectedHeadRefOid: oid,
        requireExpectedHeadRefOid: true,
      }),
      "--compact",
    ]);
    assert.equal(wrappedHeadConflict.code, 1);
    assert.equal(wrappedHeadConflict.json.ok, false);
    assert.equal(wrappedHeadConflict.json.errorCode, "CALLER_TRUST_CONTEXT_CONFLICT");
    assert.equal(wrappedHeadConflict.json.blockerCount, 0);

    // payload에 expectedHeadRefOid가 생략되고 options.expectedHeadRefOid=oid가 지정되면 otherOid Blocker는 강등(blockerCount=0)
    const optHeadDowngraded = runAuditCli([
      "verify-findings",
      "--json",
      JSON.stringify({
        payload: { ...innerPayloadWithOtherHead, expectedHeadRefOid: undefined },
        options: { expectedHeadRefOid: oid, requireExpectedHeadRefOid: true },
      }),
      "--compact",
    ]);
    assert.equal(optHeadDowngraded.code, 0);
    assert.equal(optHeadDowngraded.json.expectedHeadRefOid, oid);
    assert.equal(optHeadDowngraded.json.blockerCount, 0);
    assert.equal(optHeadDowngraded.json.downgradedCount, 1);

    // 증거가 oid 기준인데 바깥 expectedHeadRefOid가 otherOid면 INVALID_EXECUTABLE_REVIEW(exit=1) 거부
    const outerHeadMismatchEv = runAuditCli([
      "verify-findings",
      "--json",
      JSON.stringify({
        payload: {
          reviewerModel: "gpt-6.3-astra",
          expectedRepo: "krdn/gon-orca-bots",
          isCrossRepository: false,
          trustedAuthor: true,
          findings: [
            {
              id: "R4-2-EV-HEAD",
              severity: "Blocker",
              headRefOid: oid,
              fileLineDiff: "package.json:2\n+ bad",
              violatedRule: "R1",
              executableReviewEvidence: chmodRun.evidence,
            },
          ],
        },
        expectedHeadRefOid: otherOid,
        requireExpectedHeadRefOid: true,
      }),
      "--compact",
    ]);
    assert.equal(outerHeadMismatchEv.code, 1);
    assert.equal(outerHeadMismatchEv.json.ok, false);
    assert.equal(outerHeadMismatchEv.json.verdict, "INVALID_EXECUTABLE_REVIEW");
    assert.equal(outerHeadMismatchEv.json.executableReviewAccepted, false);

    // 3) R4-3: CLI options.allowedRepositories 축소 제한([] 및 ["krdn/gon-stock03"])이 정책 SSOT와 교집합으로 강제됨
    for (const narrowList of [[], ["krdn/gon-stock03"]]) {
      const prepNarrow = runAuditCli([
        "prepare",
        "--json",
        JSON.stringify({
          request: {
            repo: "krdn/gon-orca-bots",
            risk: "high",
            isCrossRepository: false,
            trustedAuthor: true,
            executableReview: true,
            authorAgent: "antigravity|gemini-4-neon-xhigh",
            codex: { planType: "plus", weeklyFraction: 0.8, fiveHourFraction: 0.8 },
          },
          options: { allowedRepositories: narrowList },
        }),
        "--compact",
      ]);
      assert.equal(prepNarrow.code, 1);
      assert.equal(prepNarrow.json.code, "REPO_NOT_IN_ALLOWLIST");

      const gateNarrow = runAuditCli([
        "executable-gate",
        "--json",
        JSON.stringify({
          request: {
            repo: "krdn/gon-orca-bots",
            risk: "high",
            isCrossRepository: false,
            trustedAuthor: true,
          },
          options: { allowedRepositories: narrowList },
        }),
        "--compact",
      ]);
      assert.equal(gateNarrow.json.allowed, false);
      assert.ok(gateNarrow.json.blockedReasons.includes("repo_not_in_allowlist"));

      const verifyNarrow = runAuditCli([
        "verify-findings",
        "--json",
        JSON.stringify({
          payload: {
            reviewerModel: "gpt-6.3-astra",
            expectedHeadRefOid: oid,
            expectedRepo: "krdn/gon-orca-bots",
            isCrossRepository: false,
            trustedAuthor: true,
            findings: [
              {
                id: "R4-3-NARROW",
                severity: "Blocker",
                headRefOid: oid,
                fileLineDiff: "package.json:2\n+ bad",
                violatedRule: "R1",
                executableReviewEvidence: chmodRun.evidence,
              },
            ],
          },
          options: { allowedRepositories: narrowList },
        }),
        "--compact",
      ]);
      assert.equal(verifyNarrow.code, 1);
      assert.equal(verifyNarrow.json.ok, false);
      assert.equal(verifyNarrow.json.executableReviewAccepted, false);
    }

    // 4) R4-4: 감싼 { payload: { ...Q, policyPath: fakePolicy } } 내부에서 정책 파일 바꿔치기로 allowlist 우회 차단
    const fakePolPath = path.join(tmpDir, "fake-allow-other.json");
    const fakePol = structuredClone(DEFAULT_MODEL_POLICY);
    fakePol.allowedRepositories = ["sample/other"];
    writeFileSync(fakePolPath, JSON.stringify(fakePol), "utf8");

    const foreignEv = createImmutableExecutableEvidence({
      ...structuredClone(chmodRun.evidence),
      repo: "sample/other",
    });
    const innerPolicySwap = runAuditCli([
      "verify-findings",
      "--json",
      JSON.stringify({
        payload: {
          reviewerModel: "gpt-6.3-astra",
          expectedHeadRefOid: oid,
          expectedRepo: "sample/other",
          isCrossRepository: false,
          trustedAuthor: true,
          policyPath: fakePolPath,
          findings: [
            {
              id: "R4-4-POL",
              severity: "Blocker",
              headRefOid: oid,
              fileLineDiff: "package.json:2\n+ bad",
              violatedRule: "R1",
              executableReviewEvidence: foreignEv,
            },
          ],
        },
      }),
      "--compact",
    ]);
    assert.equal(innerPolicySwap.code, 1);
    assert.equal(innerPolicySwap.json.ok, false);
    assert.equal(innerPolicySwap.json.errorCode, "INVALID_VERIFY_OPTIONS");
    assert.equal(innerPolicySwap.json.executableReviewAccepted, false);

    // 감싼 prepare 내부 request.policyPath 주입도 동일하게 차단
    const innerReqPolicySwap = runAuditCli([
      "prepare",
      "--json",
      JSON.stringify({
        request: {
          repo: "sample/other",
          risk: "high",
          isCrossRepository: false,
          trustedAuthor: true,
          executableReview: true,
          authorAgent: "antigravity|gemini-4-neon-xhigh",
          codex: { planType: "plus", weeklyFraction: 0.8, fiveHourFraction: 0.8 },
          policyPath: fakePolPath,
        },
      }),
      "--compact",
    ]);
    assert.equal(innerReqPolicySwap.code, 1);
    assert.equal(innerReqPolicySwap.json.code, "INVALID_CLI_OPTIONS");

    // 5) Minor m5 (bwrap 절단 신호 전파): bwrap 경로에서도 10B/20B 절단 시 stderrTruncated=true 및 reproducedDefect=false 강제
    const bwrapProbe = await createBwrapBackend().probe();
    if (bwrapProbe.available) {
      const bwrapCases = [
        {
          label: "bwrap node --test missing 10B",
          argv: [process.execPath, "--test", "missing-test-pr43.mjs"],
          maxOutputBytes: 10,
        },
        {
          label: "bwrap node missing file 20B",
          argv: [process.execPath, "./missing-test-pr43.mjs"],
          maxOutputBytes: 20,
        },
        {
          label: "bwrap generic truncated stderr 20B",
          argv: [process.execPath, "-e", "console.error('X'.repeat(300)); process.exit(1);"],
          maxOutputBytes: 20,
        },
      ];
      for (const tc of bwrapCases) {
        const res = await runExecutableReview(
          {
            repo: "krdn/gon-orca-bots",
            repoPath: repoDir,
            headRefOid: oid,
            risk: "high",
            isCrossRepository: false,
            trustedAuthor: true,
            target: "package.json:2",
            argv: tc.argv,
            maxOutputBytes: tc.maxOutputBytes,
          },
          { sandboxMode: "bwrap", requireKernelSandbox: true }
        );
        assert.equal(res.ok, true, `${tc.label}: ok=true 필수`);
        assert.equal(res.sandboxMode, "bwrap-ro", `${tc.label}: bwrap-ro 필수`);
        assert.equal(
          res.evidence.execution.stderrTruncated || res.evidence.execution.stdoutTruncated,
          true,
          `${tc.label}: 절단 플래그 전파 필수`
        );
        assert.equal(res.reproducedDefect, false, `${tc.label}: 절단 시 결함 재현 오판 금지`);
        const acc = acceptExecutableReviewResult(res.evidence, {
          expectedHeadRefOid: oid,
          expectedRepo: "krdn/gon-orca-bots",
          requireKernelSandbox: true,
          repoPath: repoDir,
        });
        assert.equal(acc.accepted, false, `${tc.label}: 수락 거부 필수`);
        assert.ok(
          acc.failedChecks.includes("truncated_output_unverifiable_repro") ||
            acc.failedChecks.includes("execution_setup_error"),
          `${tc.label}: failedChecks=${JSON.stringify(acc.failedChecks)}`
        );
      }
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("er-13. [R5 M1·M2·m1 회귀] 무결함(findings:[]) 상위 신뢰 3필드 충돌 즉시 차단, options.allowedRepositories:null 복원 차단, 내부 request 신뢰 옵션 9종 일괄 거부를 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-er-13-"));
  const repoDir = path.join(tmpDir, "repo");
  mkdirSync(repoDir, { recursive: true });
  try {
    initGitRepo(repoDir);
    writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({ name: "er13-demo", version: "1.0.0" }, null, 2) + "\n",
      "utf8"
    );
    const oid = commitAll(repoDir, "init er-13");

    const runAuditCli = (argv) => {
      let stdout = "";
      let stderr = "";
      const code = auditDispatchMain(argv, {
        stdout: (s) => { stdout += s; },
        stderr: (s) => { stderr += s; },
      });
      return { code, stdout, stderr, json: JSON.parse(stdout) };
    };
    const runExecCli = async (argv) => {
      let stdout = "";
      let stderr = "";
      const code = await execReviewCliMain(argv, {
        stdout: (s) => { stdout += s; },
        stderr: (s) => { stderr += s; },
      });
      return { code, stdout, stderr, json: JSON.parse(stdout) };
    };

    // 1) R5 M1: 실행 증거가 없는 무결함(findings: []) 제출에서도 expectedRepo / isCrossRepository / trustedAuthor 충돌을 무조건 거부
    const zeroFindingCases = [
      {
        label: "repo conflict",
        inner: { expectedRepo: "krdn/gon-stock03" },
        caller: { expectedRepo: "krdn/gon-orca-bots" },
      },
      {
        label: "isCrossRepository conflict",
        inner: { isCrossRepository: true },
        caller: { isCrossRepository: false },
      },
      {
        label: "trustedAuthor conflict",
        inner: { trustedAuthor: false },
        caller: { trustedAuthor: true },
      },
    ];
    for (const tc of zeroFindingCases) {
      const innerPayload = {
        reviewerModel: "gpt-6.3-astra",
        expectedHeadRefOid: oid,
        findings: [],
        ...tc.inner,
      };
      // API 직접 호출
      const apiRes = verifyAuditFindings(innerPayload, tc.caller);
      assert.equal(apiRes.ok, false, `API ${tc.label}: ok=false 필수`);
      assert.equal(apiRes.errorCode, "CALLER_TRUST_CONTEXT_CONFLICT");
      assert.equal(apiRes.citationVerified, false);
      assert.equal(apiRes.executableReviewAccepted, false);

      // CLI 바깥 래퍼
      const cliOuter = runAuditCli([
        "verify-findings",
        "--json",
        JSON.stringify({ payload: innerPayload, ...tc.caller }),
        "--compact",
      ]);
      assert.equal(cliOuter.code, 1, `CLI outer ${tc.label}: exit=1 필수`);
      assert.equal(cliOuter.json.ok, false);
      assert.equal(cliOuter.json.errorCode, "CALLER_TRUST_CONTEXT_CONFLICT");
      assert.equal(cliOuter.json.citationVerified, false);
      assert.equal(cliOuter.json.executableReviewAccepted, false);

      // CLI options 객체
      const cliOpts = runAuditCli([
        "verify-findings",
        "--json",
        JSON.stringify({ payload: innerPayload, options: tc.caller }),
        "--compact",
      ]);
      assert.equal(cliOpts.code, 1, `CLI options ${tc.label}: exit=1 필수`);
      assert.equal(cliOpts.json.ok, false);
      assert.equal(cliOpts.json.errorCode, "CALLER_TRUST_CONTEXT_CONFLICT");
      assert.equal(cliOpts.json.citationVerified, false);
      assert.equal(cliOpts.json.executableReviewAccepted, false);
    }

    // 2) R5 M2: options.allowedRepositories: null이 ??에 삼켜져 기본 정책 SSOT로 복원되지 않고 전 CLI가 Fail-Closed 거부
    const chmodRun = await runExecutableReview(
      {
        repo: "krdn/gon-orca-bots",
        repoPath: repoDir,
        headRefOid: oid,
        risk: "high",
        isCrossRepository: false,
        trustedAuthor: true,
        target: "package.json:2",
        argv: [process.execPath, "-e", "console.error('DEFECT_REPRODUCED'); process.exit(1);"],
      },
      { sandboxMode: "chmod-ro" }
    );
    assert.equal(chmodRun.ok, true);

    const nullAllowPayload = {
      evidence: chmodRun.evidence,
      expectation: { expectedHeadRefOid: oid, expectedRepo: "krdn/gon-orca-bots" },
      options: { allowedRepositories: null },
    };
    const auditVerifyNull = runAuditCli(["verify-executable-review", "--json", JSON.stringify(nullAllowPayload), "--compact"]);
    assert.equal(auditVerifyNull.code, 1);
    assert.equal(auditVerifyNull.json.ok, false);
    assert.equal(auditVerifyNull.json.accepted, false);
    assert.ok(auditVerifyNull.json.failedChecks.includes("repo_not_in_allowlist"));

    const execVerifyNull = await runExecCli(["verify", "--json", JSON.stringify(nullAllowPayload), "--compact"]);
    assert.equal(execVerifyNull.code, 1);
    assert.equal(execVerifyNull.json.ok, false);
    assert.equal(execVerifyNull.json.accepted, false);
    assert.ok(execVerifyNull.json.failedChecks.includes("repo_not_in_allowlist"));

    // 3) R5 m1: 감싼 prepare / executable-gate의 내부 request에 신뢰 옵션 9종을 넣으면 18건 모두 명시 거부
    const nineTrustedOptions = {
      policyPath: "/tmp/fake-policy.json",
      allowedRepositories: ["krdn/gon-orca-bots"],
      repoPath: repoDir,
      enforceAllModels: true,
      requireExpectedHeadRefOid: true,
      requireExecutableReview: true,
      requireKernelSandbox: true,
      expectedCanonicalDigestSha256: "a".repeat(64),
      trustedEvidenceDigests: ["a".repeat(64)],
    };
    const basePrepareReq = {
      repo: "krdn/gon-orca-bots",
      risk: "high",
      isCrossRepository: false,
      trustedAuthor: true,
      executableReview: true,
      authorAgent: "antigravity|gemini-4-neon-xhigh",
      codex: { planType: "plus", weeklyFraction: 0.8, fiveHourFraction: 0.8 },
    };
    const baseGateReq = {
      repo: "krdn/gon-orca-bots",
      risk: "high",
      isCrossRepository: false,
      trustedAuthor: true,
    };
    for (const [k, v] of Object.entries(nineTrustedOptions)) {
      const prepRes = runAuditCli([
        "prepare",
        "--json",
        JSON.stringify({ request: { ...basePrepareReq, [k]: v } }),
        "--compact",
      ]);
      assert.equal(prepRes.code, 1, `prepare inner ${k}: exit=1 필수`);
      assert.equal(prepRes.json.code, "INVALID_CLI_OPTIONS");

      const gateRes = runAuditCli([
        "executable-gate",
        "--json",
        JSON.stringify({ request: { ...baseGateReq, [k]: v } }),
        "--compact",
      ]);
      assert.equal(gateRes.code, 1, `executable-gate inner ${k}: exit=1 필수`);
      assert.equal(gateRes.json.allowed, false);
      assert.equal(gateRes.json.code, "INVALID_CLI_OPTIONS");
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("er-14. [R6 B1·M2 회귀] executable-review run CLI 계층 간 옵션 충돌 차단(하위 명령 미실행 실증) 및 verifyAuditFindings 무결함(findings:[]) allowedRepositories 강제를 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-er-14-"));
  const repoDir = path.join(tmpDir, "repo");
  const markerPath = path.join(tmpDir, "child-executed.marker");
  mkdirSync(repoDir, { recursive: true });
  try {
    initGitRepo(repoDir);
    writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({ name: "er14-demo", version: "1.0.0" }, null, 2) + "\n",
      "utf8"
    );
    const oid = commitAll(repoDir, "init er-14");

    const runAuditCli = (argv) => {
      let stdout = "";
      let stderr = "";
      const code = auditDispatchMain(argv, {
        stdout: (s) => { stdout += s; },
        stderr: (s) => { stderr += s; },
      });
      return { code, stdout, stderr, json: JSON.parse(stdout) };
    };
    const runExecCli = async (argv) => {
      let stdout = "";
      let stderr = "";
      const code = await execReviewCliMain(argv, {
        stdout: (s) => { stdout += s; },
        stderr: (s) => { stderr += s; },
      });
      return { code, stdout, stderr, json: JSON.parse(stdout) };
    };

    // 1) R6 B1: executable-review run CLI에서 바깥 payload와 options 간 신뢰/격리 옵션 충돌 시 실행 전 차단 및 하위 명령 미실행 검증
    const probeScript = `require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'RAN'); console.error('DEFECT_REPRODUCED'); process.exit(1);`;
    const baseRunReq = {
      repo: "krdn/gon-orca-bots",
      repoPath: repoDir,
      headRefOid: oid,
      risk: "high",
      isCrossRepository: false,
      trustedAuthor: true,
      target: "package.json:2",
      argv: [process.execPath, "-e", probeScript],
    };

    const runConflictCases = [
      {
        label: "outer requireKernelSandbox=true vs options.requireKernelSandbox=false",
        payload: {
          request: baseRunReq,
          requireKernelSandbox: true,
          sandboxMode: "chmod-ro",
          options: { requireKernelSandbox: false },
        },
      },
      {
        label: "outer sandboxMode=bwrap vs options.sandboxMode=chmod-ro",
        payload: {
          request: baseRunReq,
          sandboxMode: "bwrap",
          options: { sandboxMode: "chmod-ro" },
        },
      },
      {
        label: "outer allowedRepositories=[] vs options.allowedRepositories=[krdn/gon-orca-bots]",
        payload: {
          request: baseRunReq,
          allowedRepositories: [],
          options: { allowedRepositories: ["krdn/gon-orca-bots"] },
        },
      },
      {
        label: "outer allowedRepositories=null vs options.allowedRepositories=[krdn/gon-orca-bots]",
        payload: {
          request: baseRunReq,
          allowedRepositories: null,
          options: { allowedRepositories: ["krdn/gon-orca-bots"] },
        },
      },
      {
        label: "inner request.repo vs options.repo conflict",
        payload: {
          request: baseRunReq,
          options: { repo: "krdn/gon-stock03" },
        },
      },
    ];

    for (const tc of runConflictCases) {
      const r = await runExecCli(["run", "--json", JSON.stringify(tc.payload), "--compact"]);
      assert.equal(r.code, 1, `${tc.label}: exit=1 필수`);
      assert.equal(r.json.ok, false, `${tc.label}: ok=false 필수`);
      assert.equal(r.json.code, "CLI_OPTION_CONFLICT", `${tc.label}: CLI_OPTION_CONFLICT 필수`);
      assert.equal(existsSync(markerPath), false, `${tc.label}: 하위 명령이 실행되면 안 됩니다`);
    }

    // 2) R6 M2: 증거 없는 무결함(findings: []) 경로에서도 유효 allowedRepositories(빈 배열 [] 및 타 저장소 목록)를 강제 적용
    const zeroAllowlistCases = [
      {
        label: "empty allowedRepositories [] with allowed repo",
        payload: { reviewerModel: "gpt-6.3-astra", expectedHeadRefOid: oid, findings: [] },
        options: { expectedRepo: "krdn/gon-orca-bots", allowedRepositories: [] },
      },
      {
        label: "empty allowedRepositories [] without expectedRepo",
        payload: { reviewerModel: "gpt-6.3-astra", expectedHeadRefOid: oid, findings: [] },
        options: { allowedRepositories: [] },
      },
      {
        label: "narrowed allowedRepositories [krdn/gon-stock03] rejects krdn/gon-orca-bots",
        payload: { reviewerModel: "gpt-6.3-astra", expectedHeadRefOid: oid, findings: [] },
        options: { expectedRepo: "krdn/gon-orca-bots", allowedRepositories: ["krdn/gon-stock03"] },
      },
      {
        label: "non-allowlisted expectedRepo sample/other rejected",
        payload: { reviewerModel: "gpt-6.3-astra", expectedHeadRefOid: oid, findings: [] },
        options: { expectedRepo: "sample/other", allowedRepositories: ["krdn/gon-orca-bots"] },
      },
    ];
    for (const tc of zeroAllowlistCases) {
      const apiRes = verifyAuditFindings(tc.payload, tc.options);
      assert.equal(apiRes.ok, false, `API ${tc.label}: ok=false 필수`);
      assert.equal(apiRes.errorCode, "REPO_NOT_IN_ALLOWLIST", `API ${tc.label}: REPO_NOT_IN_ALLOWLIST 필수`);
      assert.equal(apiRes.citationVerified, false);
      assert.equal(apiRes.executableReviewAccepted, false);

      const cliRes = runAuditCli([
        "verify-findings",
        "--json",
        JSON.stringify({ payload: tc.payload, options: tc.options }),
        "--compact",
      ]);
      assert.equal(cliRes.code, 1, `CLI ${tc.label}: exit=1 필수`);
      assert.equal(cliRes.json.ok, false);
      assert.equal(cliRes.json.errorCode, "REPO_NOT_IN_ALLOWLIST");
      assert.equal(cliRes.json.citationVerified, false);
      assert.equal(cliRes.json.executableReviewAccepted, false);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("er-15. [R7 B1·M2·M3 회귀] 단일 CLI 파서 기반 평면 run 충돌·내부 격리키 차단, 무결함 허용 교집합 공집합 차단, verify expectation 덮어쓰기 및 비불리언 requireKernelSandbox 차단을 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-er-15-"));
  const repoDir = path.join(tmpDir, "repo");
  const markerPath = path.join(tmpDir, "r7-child.marker");
  mkdirSync(repoDir, { recursive: true });
  try {
    initGitRepo(repoDir);
    writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({ name: "er15-demo", version: "1.0.0" }, null, 2) + "\n",
      "utf8"
    );
    const oid = commitAll(repoDir, "init er-15");
    const otherOid = "b".repeat(40);

    const runAuditCli = (argv) => {
      let stdout = "";
      let stderr = "";
      const code = auditDispatchMain(argv, {
        stdout: (s) => { stdout += s; },
        stderr: (s) => { stderr += s; },
      });
      return { code, stdout, stderr, json: JSON.parse(stdout) };
    };
    const runExecCli = async (argv) => {
      let stdout = "";
      let stderr = "";
      const code = await execReviewCliMain(argv, {
        stdout: (s) => { stdout += s; },
        stderr: (s) => { stderr += s; },
      });
      return { code, stdout, stderr, json: JSON.parse(stdout) };
    };

    const probeScript = `require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, 'RAN'); console.error('R7_CHILD'); process.exit(1);`;
    const baseReq = {
      repo: "krdn/gon-orca-bots",
      repoPath: repoDir,
      headRefOid: oid,
      risk: "high",
      isCrossRepository: false,
      trustedAuthor: true,
      target: "package.json:2",
      argv: [process.execPath, "-e", probeScript],
    };

    // 1) R7 B1: 평면 run에서 options와의 실행 신뢰 6필드 충돌 및 내부 request 격리키/중첩 options 주입 모두 하위 명령 실행 전 거부
    const flatConflictCases = [
      { label: "flat isCrossRepository", options: { isCrossRepository: true } },
      { label: "flat trustedAuthor", options: { trustedAuthor: false } },
      { label: "flat risk", options: { risk: "low" } },
      { label: "flat repo", options: { repo: "krdn/gon-stock03" } },
      { label: "flat headRefOid", options: { headRefOid: otherOid } },
      { label: "flat repoPath", options: { repoPath: tmpDir } },
    ];
    for (const tc of flatConflictCases) {
      const r = await runExecCli([
        "run",
        "--json",
        JSON.stringify({ ...baseReq, sandboxMode: "chmod-ro", options: tc.options }),
        "--compact",
      ]);
      assert.equal(r.code, 1, `${tc.label}: exit=1 필수`);
      assert.equal(r.json.ok, false);
      assert.equal(r.json.code, "CLI_OPTION_CONFLICT");
      assert.equal(existsSync(markerPath), false, `${tc.label}: 하위 명령 실행 금지`);
    }

    // options에만 offlineEnvEnforced: false가 주어져도 전파되어 실행 차단
    const flatOfflineFalse = await runExecCli([
      "run",
      "--json",
      JSON.stringify({ ...baseReq, sandboxMode: "chmod-ro", options: { offlineEnvEnforced: false } }),
      "--compact",
    ]);
    assert.equal(flatOfflineFalse.code, 1);
    assert.equal(flatOfflineFalse.json.ok, false);
    assert.equal(existsSync(markerPath), false);

    // 내부 request에 requireKernelSandbox: true 또는 중첩 options 주입 시 무시하지 않고 실행 전 거부
    for (const innerTamper of [
      { request: { ...baseReq, requireKernelSandbox: true }, sandboxMode: "chmod-ro" },
      { request: { ...baseReq, options: { requireKernelSandbox: true } }, sandboxMode: "chmod-ro" },
    ]) {
      const r = await runExecCli(["run", "--json", JSON.stringify(innerTamper), "--compact"]);
      assert.equal(r.code, 1);
      assert.equal(r.json.ok, false);
      assert.equal(r.json.code, "INVALID_CLI_OPTIONS");
      assert.equal(existsSync(markerPath), false);
    }

    // 긍정 대조군: 충돌 없는 정상 평면 run 실행은 실제로 표식 파일을 생성하고 증거를 반환함
    const flatPositive = await runExecCli([
      "run",
      "--json",
      JSON.stringify({ ...baseReq, sandboxMode: "chmod-ro" }),
      "--compact",
    ]);
    assert.equal(flatPositive.code, 0);
    assert.equal(flatPositive.json.ok, true);
    assert.equal(existsSync(markerPath), true);
    const validEv = flatPositive.json.evidence;

    // 2) R7 M2: expectedRepo 생략 + 정책 SSOT와 교집합이 공집합(["sample/other"])인 무결함(findings: []) 차단
    const emptyIntersectionApi = verifyAuditFindings(
      { reviewerModel: "gpt-6.3-astra", expectedHeadRefOid: oid, findings: [] },
      { allowedRepositories: ["sample/other"] }
    );
    assert.equal(emptyIntersectionApi.ok, false);
    assert.equal(emptyIntersectionApi.errorCode, "REPO_NOT_IN_ALLOWLIST");
    assert.equal(emptyIntersectionApi.citationVerified, false);
    assert.equal(emptyIntersectionApi.executableReviewAccepted, false);

    const emptyIntersectionCli = runAuditCli([
      "verify-findings",
      "--json",
      JSON.stringify({
        payload: { reviewerModel: "gpt-6.3-astra", expectedHeadRefOid: oid, findings: [] },
        options: { allowedRepositories: ["sample/other"] },
      }),
      "--compact",
    ]);
    assert.equal(emptyIntersectionCli.code, 1);
    assert.equal(emptyIntersectionCli.json.ok, false);
    assert.equal(emptyIntersectionCli.json.errorCode, "REPO_NOT_IN_ALLOWLIST");
    assert.equal(emptyIntersectionCli.json.citationVerified, false);
    assert.equal(emptyIntersectionCli.json.executableReviewAccepted, false);

    // 3) R7 M3: verify / verify-executable-review에서 내부 expectation이 바깥 신뢰 조건을 덮지 못하도록 차단 + 비불리언 requireKernelSandbox 차단
    const validExp = {
      expectedHeadRefOid: oid,
      expectedRepo: "krdn/gon-orca-bots",
      isCrossRepository: false,
      trustedAuthor: true,
      repoPath: repoDir,
    };
    const outerOverrideAttacks = [
      { label: "outer expectedHeadRefOid", outer: { expectedHeadRefOid: otherOid } },
      { label: "outer expectedRepo", outer: { expectedRepo: "krdn/gon-stock03" } },
      { label: "outer isCrossRepository", outer: { isCrossRepository: true } },
      { label: "outer trustedAuthor", outer: { trustedAuthor: false } },
    ];
    for (const tc of outerOverrideAttacks) {
      const cliInput = {
        evidence: validEv,
        expectation: validExp,
        expectedCanonicalDigestSha256: validEv.immutability.canonicalDigestSha256,
        ...tc.outer,
      };
      const evCli = await runExecCli(["verify", "--json", JSON.stringify(cliInput), "--compact"]);
      assert.equal(evCli.code, 1, `executable-review verify ${tc.label}: exit=1 필수`);
      assert.equal(evCli.json.accepted, false);
      assert.equal(evCli.json.code, "CALLER_TRUST_CONTEXT_CONFLICT");

      const adCli = runAuditCli(["verify-executable-review", "--json", JSON.stringify(cliInput), "--compact"]);
      assert.equal(adCli.code, 1, `audit-dispatch verify-executable-review ${tc.label}: exit=1 필수`);
      assert.equal(adCli.json.accepted, false);
      assert.equal(adCli.json.code, "CALLER_TRUST_CONTEXT_CONFLICT");
    }

    // 비불리언 requireKernelSandbox("true", 1, {}, [], null) -> API 및 양 CLI 모두 즉시 거부
    for (const badBool of ["true", 1, {}, [], null]) {
      const apiBad = validateExecutableReviewResult(validEv, { ...validExp, requireKernelSandbox: badBool });
      assert.equal(apiBad.ok, false, `API exp.requireKernelSandbox=${JSON.stringify(badBool)} 거부 필수`);
      assert.equal(apiBad.accepted, false);
      assert.ok(apiBad.failedChecks.includes("invalid_require_kernel_sandbox_type"));

      const cliInput = {
        evidence: validEv,
        expectation: validExp,
        requireKernelSandbox: badBool,
      };
      const evBad = await runExecCli(["verify", "--json", JSON.stringify(cliInput), "--compact"]);
      assert.equal(evBad.code, 1, `executable-review verify bad requireKernelSandbox=${JSON.stringify(badBool)}`);
      assert.equal(evBad.json.accepted, false);

      const adBad = runAuditCli(["verify-executable-review", "--json", JSON.stringify(cliInput), "--compact"]);
      assert.equal(adBad.code, 1, `audit-dispatch verify-executable-review bad requireKernelSandbox=${JSON.stringify(badBool)}`);
      assert.equal(adBad.json.accepted, false);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("er-16. [R8 A1·A2·Minor 1·2·4 회귀] prepare/executable-gate 계층 신뢰 충돌 차단, verify 기대 파일·행 덮어쓰기 차단, requireKernelSandbox 충돌 코드 일관화·전 CLI 불리언 강제, 비문자열/공백 repoPath 차단을 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-er-16-"));
  const repoDir = path.join(tmpDir, "repo");
  mkdirSync(repoDir, { recursive: true });
  try {
    initGitRepo(repoDir);
    writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({ name: "er16-demo", version: "1.0.0" }, null, 2) + "\n",
      "utf8"
    );
    const oid = commitAll(repoDir, "init er-16");

    const runAuditCli = (argv) => {
      let stdout = "";
      let stderr = "";
      const code = auditDispatchMain(argv, {
        stdout: (s) => { stdout += s; },
        stderr: (s) => { stderr += s; },
      });
      return { code, stdout, stderr, json: JSON.parse(stdout) };
    };
    const runExecCli = async (argv) => {
      let stdout = "";
      let stderr = "";
      const code = await execReviewCliMain(argv, {
        stdout: (s) => { stdout += s; },
        stderr: (s) => { stderr += s; },
      });
      return { code, stdout, stderr, json: JSON.parse(stdout) };
    };

    // 1) R8 Major A1: prepare / executable-gate에서 바깥·options의 포크/비신뢰/비오프라인/저위험/타저장소 조건이 무시되지 않음
    const gateBase = {
      repo: "krdn/gon-orca-bots",
      risk: "high",
      isCrossRepository: false,
      trustedAuthor: true,
    };
    const prepBase = {
      ...gateBase,
      headRefOid: oid,
      executableReview: true,
      authorAgent: "antigravity|gemini-4-neon-high",
      codex: { planType: "plus", weeklyFraction: 0.8, fiveHourFraction: 0.8 },
    };

    const a1Overrides = [
      { isCrossRepository: true },
      { trustedAuthor: false },
      { offlineEnvEnforced: false },
      { risk: "standard" },
      { repo: "sample/other" },
    ];
    for (const ov of a1Overrides) {
      const shapes = [
        (base) => ({ request: base, ...ov }),
        (base) => ({ request: base, options: ov }),
        (base) => ({ ...base, options: ov }),
      ];
      for (const mk of shapes) {
        const pRes = runAuditCli(["prepare", "--json", JSON.stringify(mk(prepBase)), "--compact"]);
        assert.equal(pRes.code, 1, `prepare A1 ${JSON.stringify(ov)}: exit=1 필수`);
        assert.equal(pRes.json.ok, false);

        const gRes = runAuditCli(["executable-gate", "--json", JSON.stringify(mk(gateBase)), "--compact"]);
        assert.equal(gRes.json.allowed, false, `executable-gate A1 ${JSON.stringify(ov)}: allowed=false 필수`);
      }
    }

    // 2) R8 Major A2: verify / verify-executable-review에서 빈 expectation:{} 또는 반대 값 추가 시 바깥 expectedFile/Line/Start/End 유지·충돌 차단
    const runRes = await runExecutableReview(
      {
        repo: "krdn/gon-orca-bots",
        repoPath: repoDir,
        headRefOid: oid,
        risk: "high",
        isCrossRepository: false,
        trustedAuthor: true,
        target: "package.json:2",
        argv: [process.execPath, "-e", "console.error('R8_CHILD'); process.exit(1);"],
      },
      { sandboxMode: "chmod-ro" }
    );
    assert.equal(runRes.ok, true);
    const ev = runRes.evidence;
    const baseOuter = {
      evidence: ev,
      expectedCanonicalDigestSha256: ev.immutability.canonicalDigestSha256,
      expectedHeadRefOid: oid,
      expectedRepo: "krdn/gon-orca-bots",
      isCrossRepository: false,
      trustedAuthor: true,
      repoPath: repoDir,
    };

    const a2Cases = [
      { label: "expectedFile empty exp", outer: { expectedFile: "src/audit-dispatch.mjs" }, exp: {} },
      { label: "expectedLine empty exp", outer: { expectedLine: 3 }, exp: {} },
      { label: "expectedLineStart/End 3-4 empty exp", outer: { expectedLineStart: 3, expectedLineEnd: 4 }, exp: {} },
      { label: "expectedLineStart/End 1-1 empty exp", outer: { expectedLineStart: 1, expectedLineEnd: 1 }, exp: {} },
      {
        label: "expectedFile conflict",
        outer: { expectedFile: "src/audit-dispatch.mjs" },
        exp: { expectedFile: "package.json" },
      },
      { label: "expectedLine conflict", outer: { expectedLine: 3 }, exp: { expectedLine: 2 } },
      { label: "expectedLineStart conflict", outer: { expectedLineStart: 3 }, exp: { expectedLineStart: 2 } },
    ];
    for (const tc of a2Cases) {
      const input = { ...baseOuter, ...tc.outer, expectation: tc.exp };
      const eRes = await runExecCli(["verify", "--json", JSON.stringify(input), "--compact"]);
      assert.equal(eRes.code, 1, `exec verify A2 ${tc.label}: exit=1 필수`);
      assert.equal(eRes.json.accepted, false);

      const aRes = runAuditCli(["verify-executable-review", "--json", JSON.stringify(input), "--compact"]);
      assert.equal(aRes.code, 1, `audit verify-executable-review A2 ${tc.label}: exit=1 필수`);
      assert.equal(aRes.json.accepted, false);
    }

    // 3) R8 Minor 1: outer.requireKernelSandbox=true vs options.requireKernelSandbox=false -> CALLER_TRUST_CONTEXT_CONFLICT 일관 반환
    const m1Input = {
      ...baseOuter,
      expectation: {},
      requireKernelSandbox: true,
      options: { requireKernelSandbox: false },
    };
    const m1Exec = await runExecCli(["verify", "--json", JSON.stringify(m1Input), "--compact"]);
    assert.equal(m1Exec.code, 1);
    assert.equal(m1Exec.json.code, "CALLER_TRUST_CONTEXT_CONFLICT");

    const m1Audit = runAuditCli(["verify-executable-review", "--json", JSON.stringify(m1Input), "--compact"]);
    assert.equal(m1Audit.code, 1);
    assert.equal(m1Audit.json.code, "CALLER_TRUST_CONTEXT_CONFLICT");

    // 4) R8 Minor 2: 전 CLI에서 options.requireKernelSandbox: "true" 등 비불리언 차단
    for (const [sub, req] of [
      ["prepare", prepBase],
      ["executable-gate", gateBase],
    ]) {
      const r = runAuditCli([
        sub,
        "--json",
        JSON.stringify({ request: req, options: { requireKernelSandbox: "true" } }),
        "--compact",
      ]);
      assert.equal(r.code, 1, `${sub} bad boolean requireKernelSandbox: exit=1 필수`);
      assert.equal(r.json.code, "INVALID_CLI_OPTIONS");
    }

    // 5) R8 Minor 4: repoPath가 배열·객체·숫자·빈 문자열·공백이면 API 및 양 CLI 모두 즉시 Fail-Closed 거부
    for (const badRepoPath of [[], {}, 1, "", "   "]) {
      const apiBad = validateExecutableReviewResult(ev, {
        expectedHeadRefOid: oid,
        expectedRepo: "krdn/gon-orca-bots",
        repoPath: badRepoPath,
      });
      assert.equal(apiBad.ok, false, `API bad repoPath=${JSON.stringify(badRepoPath)} 거부 필수`);
      assert.equal(apiBad.accepted, false);
      assert.ok(apiBad.failedChecks.includes("invalid_repo_path"));

      const cliInput = { ...baseOuter, repoPath: badRepoPath, expectation: {} };
      const eBad = await runExecCli(["verify", "--json", JSON.stringify(cliInput), "--compact"]);
      assert.equal(eBad.code, 1, `exec verify bad repoPath=${JSON.stringify(badRepoPath)}`);
      assert.equal(eBad.json.accepted, false);
      assert.equal(eBad.json.code, "INVALID_CLI_OPTIONS");

      const aBad = runAuditCli(["verify-executable-review", "--json", JSON.stringify(cliInput), "--compact"]);
      assert.equal(aBad.code, 1, `audit verify-executable-review bad repoPath=${JSON.stringify(badRepoPath)}`);
      assert.equal(aBad.json.accepted, false);
      assert.equal(aBad.json.code, "INVALID_CLI_OPTIONS");
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("er-17. [Track A 표적 2 회귀] expectedLineEnd 단독 지정 및 expectedLine/Start/End 비숫자·0·음수·소수·객체·불리언·null 입력을 API 및 양 CLI에서 Fail-Closed 거부한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-er-17-"));
  const repoDir = path.join(tmpDir, "repo");
  mkdirSync(repoDir, { recursive: true });
  try {
    initGitRepo(repoDir);
    writeFileSync(
      path.join(repoDir, "package.json"),
      JSON.stringify({ name: "er17-demo", version: "1.0.0" }, null, 2) + "\n",
      "utf8"
    );
    const oid = commitAll(repoDir, "init er-17");

    const runAuditCli = (argv) => {
      let stdout = "";
      const code = auditDispatchMain(argv, { stdout: (s) => { stdout += s; }, stderr: () => {} });
      return { code, json: JSON.parse(stdout) };
    };
    const runExecCli = async (argv) => {
      let stdout = "";
      const code = await execReviewCliMain(argv, { stdout: (s) => { stdout += s; }, stderr: () => {} });
      return { code, json: JSON.parse(stdout) };
    };

    const runRes = await runExecutableReview(
      {
        repo: "krdn/gon-orca-bots",
        repoPath: repoDir,
        headRefOid: oid,
        risk: "high",
        isCrossRepository: false,
        trustedAuthor: true,
        target: "package.json:2",
        argv: [process.execPath, "-e", "console.error('TA2_REPRO'); process.exit(1);"],
      },
      { sandboxMode: "chmod-ro" }
    );
    assert.equal(runRes.ok, true);
    const ev = runRes.evidence;
    const baseExp = {
      expectedHeadRefOid: oid,
      expectedRepo: "krdn/gon-orca-bots",
      isCrossRepository: false,
      trustedAuthor: true,
      repoPath: repoDir,
    };

    // 1) expectedLineEnd 단독 지정(99, 2 모두 시작행 누락으로 Fail-Closed 거부)
    for (const endVal of [99, 2]) {
      const apiRes = validateExecutableReviewResult(ev, { ...baseExp, expectedLineEnd: endVal });
      assert.equal(apiRes.ok, false, `API standalone expectedLineEnd=${endVal} 거부 필수`);
      assert.equal(apiRes.accepted, false);
      assert.ok(apiRes.failedChecks.includes("expected_line_range_mismatch"));

      const cliBody = {
        evidence: ev,
        expectation: { ...baseExp, expectedLineEnd: endVal },
        expectedCanonicalDigestSha256: ev.immutability.canonicalDigestSha256,
      };
      const eRes = await runExecCli(["verify", "--json", JSON.stringify(cliBody), "--compact"]);
      assert.equal(eRes.code, 1, `exec verify standalone expectedLineEnd=${endVal}: exit=1 필수`);
      assert.equal(eRes.json.accepted, false);

      const aRes = runAuditCli(["verify-executable-review", "--json", JSON.stringify(cliBody), "--compact"]);
      assert.equal(aRes.code, 1, `audit verify-executable-review standalone expectedLineEnd=${endVal}: exit=1 필수`);
      assert.equal(aRes.json.accepted, false);
    }

    // 2) expectedLine / expectedLineStart / expectedLineEnd 비숫자·0·음수·소수·객체·불리언·null 거부
    const invalidLineValues = ["x", "2", 0, -1, 1.5, {}, [], true, null];
    for (const badVal of invalidLineValues) {
      const cases = [
        { label: `expectedLine=${JSON.stringify(badVal)}`, patch: { expectedLine: badVal }, check: "expected_line_mismatch" },
        { label: `expectedLineStart=${JSON.stringify(badVal)}`, patch: { expectedLineStart: badVal }, check: "expected_line_range_mismatch" },
        {
          label: `expectedLineStart=2,expectedLineEnd=${JSON.stringify(badVal)}`,
          patch: { expectedLineStart: 2, expectedLineEnd: badVal },
          check: "expected_line_range_mismatch",
        },
        { label: `standalone expectedLineEnd=${JSON.stringify(badVal)}`, patch: { expectedLineEnd: badVal }, check: "expected_line_range_mismatch" },
      ];
      for (const tc of cases) {
        const apiRes = validateExecutableReviewResult(ev, { ...baseExp, ...tc.patch });
        assert.equal(apiRes.ok, false, `API ${tc.label} 거부 필수`);
        assert.equal(apiRes.accepted, false);
        assert.ok(apiRes.failedChecks.includes(tc.check), `API ${tc.label}: failedChecks=${JSON.stringify(apiRes.failedChecks)}`);

        const cliBody = {
          evidence: ev,
          expectation: { ...baseExp, ...tc.patch },
          expectedCanonicalDigestSha256: ev.immutability.canonicalDigestSha256,
        };
        const eRes = await runExecCli(["verify", "--json", JSON.stringify(cliBody), "--compact"]);
        assert.equal(eRes.code, 1, `exec verify ${tc.label}: exit=1 필수`);
        assert.equal(eRes.json.accepted, false);

        const aRes = runAuditCli(["verify-executable-review", "--json", JSON.stringify(cliBody), "--compact"]);
        assert.equal(aRes.code, 1, `audit verify-executable-review ${tc.label}: exit=1 필수`);
        assert.equal(aRes.json.accepted, false);
      }
    }

    // 긍정 대조군: 유효한 양의 정수 expectedLine=2 및 expectedLineStart=2, expectedLineEnd=2는 통과
    assert.equal(validateExecutableReviewResult(ev, { ...baseExp, expectedLine: 2 }).accepted, true);
    assert.equal(validateExecutableReviewResult(ev, { ...baseExp, expectedLineStart: 2, expectedLineEnd: 2 }).accepted, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
