import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { appendDecisionLog } from "../src/arbiter-eval.mjs";
import { runDecisionGate } from "../src/decision-gate.mjs";
import {
  computeAlignmentStats,
  findDecisionRecordByCaseId,
  loadTasteEntries,
  recordDecisionOutcome,
} from "../src/taste-ledger.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const TASTE_CLI = path.join(REPO_ROOT, "src/taste-ledger.mjs");

test("1. [Wave 1A] record-outcome은 decisions-dir에서 caseId를 조회해 프로젝트 정규화·recommendedChoice·aligned 일치/기각을 자동 산출해 기록한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "taste-outcome-"));
  const decisionsDir = path.join(tmpDir, "decisions");
  const ledgerPath = path.join(tmpDir, "taste-ledger.jsonl");

  try {
    await appendDecisionLog(
      decisionsDir,
      {
        caseId: "case-align-01",
        project: "gon-stock03",
        category: "architecture_tradeoff",
        stage3: {
          verdict: "RECOMMEND_TO_OWNER",
          consensus: "UNANIMOUS_2",
          recommendedChoice: "opt_a",
          effectiveTier: "TIER_1",
        },
      },
      new Date("2026-12-20T01:00:00Z")
    );
    await appendDecisionLog(
      decisionsDir,
      {
        caseId: "case-override-02",
        repo: "gon-orca-bots",
        category: "operational_policy",
        stage3: {
          verdict: "LOCK_OWNER_APPROVAL_ONLY",
          consensus: "UNANIMOUS_2",
          recommendedChoice: "approve_merge",
          effectiveTier: "TIER_2",
        },
      },
      new Date("2026-12-21T01:00:00Z")
    );

    const found = findDecisionRecordByCaseId(decisionsDir, "case-align-01");
    assert.ok(found);
    assert.equal(found.record.project, "gon-stock03");

    // 1) 일치 케이스 (CLI --compact)
    const cliAlign = spawnSync(
      process.execPath,
      [
        TASTE_CLI,
        "record-outcome",
        "--ledger",
        ledgerPath,
        "--decisions-dir",
        decisionsDir,
        "--case-id",
        "case-align-01",
        "--owner-choice",
        "opt_a",
        "--summary",
        "보수적 롤백 우선 구조에 동의",
        "--compact",
      ],
      { encoding: "utf8" }
    );
    assert.equal(cliAlign.status, 0, cliAlign.stderr);
    const out1 = JSON.parse(cliAlign.stdout.trim());
    assert.equal(out1.ok, true);
    assert.equal(out1.skipped, false);
    assert.equal(out1.entry.project, "krdn/gon-stock03");
    assert.equal(out1.entry.domain, "architecture");
    assert.equal(out1.entry.tier, "TIER_1");
    assert.equal(out1.entry.agentRecommendedChoice, "opt_a");
    assert.equal(out1.entry.ownerChoice, "opt_a");
    assert.equal(out1.entry.aligned, true);

    // 2) 기각(override) 케이스 (--domain 명시 지정)
    const cliOverride = spawnSync(
      process.execPath,
      [
        TASTE_CLI,
        "record-outcome",
        "--ledger",
        ledgerPath,
        "--decisions-dir",
        decisionsDir,
        "--case-id",
        "case-override-02",
        "--owner-choice",
        "hold_and_split",
        "--domain",
        "operational_policy",
        "--summary",
        "PR을 2단계로 분할해 순차 반영",
        "--compact",
      ],
      { encoding: "utf8" }
    );
    assert.equal(cliOverride.status, 0, cliOverride.stderr);
    const out2 = JSON.parse(cliOverride.stdout.trim());
    assert.equal(out2.ok, true);
    assert.equal(out2.skipped, false);
    assert.equal(out2.entry.project, "krdn/gon-orca-bots");
    assert.equal(out2.entry.domain, "operational_policy");
    assert.equal(out2.entry.tier, "TIER_2");
    assert.equal(out2.entry.agentRecommendedChoice, "approve_merge");
    assert.equal(out2.entry.ownerChoice, "hold_and_split");
    assert.equal(out2.entry.aligned, false);

    // 3) 누적 일치율 통계 반영 확인
    const entries = loadTasteEntries(ledgerPath);
    assert.equal(entries.length, 2);
    const stats = computeAlignmentStats(entries, { minCases: 2, minAlignmentRate: 0.5 });
    assert.equal(stats.comparable, 2);
    assert.equal(stats.alignedCount, 1);
    assert.equal(stats.overriddenCount, 1);
    assert.equal(stats.alignmentRate, 0.5);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("2. [Wave 1A] record-outcome은 동일 caseId 중복 시 기본 오류 반환, --idempotent 시 skipped:true 0-exit 반환으로 멱등성을 보장한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "taste-outcome-idem-"));
  const decisionsDir = path.join(tmpDir, "decisions");
  const ledgerPath = path.join(tmpDir, "taste-ledger.jsonl");

  try {
    await appendDecisionLog(
      decisionsDir,
      {
        caseId: "case-dup-100",
        project: "krdn/ai-dev-atlas",
        stage3: {
          verdict: "LOCK_OWNER_APPROVAL_ONLY",
          consensus: "UNANIMOUS_2",
          recommendedChoice: "approve_merge",
          effectiveTier: "TIER_2",
        },
      },
      new Date("2026-12-22T01:00:00Z")
    );

    const first = await recordDecisionOutcome({
      ledgerPath,
      decisionsDir,
      caseId: "case-dup-100",
      ownerChoice: "approve_merge",
      summary: "초기 기록",
    });
    assert.equal(first.ok, true);
    assert.equal(first.skipped, false);

    // 1) --idempotent 미지정 재시도 -> 비정상 종료(exit 1) 및 중복 미기록
    const dupFail = spawnSync(
      process.execPath,
      [
        TASTE_CLI,
        "record-outcome",
        "--ledger",
        ledgerPath,
        "--decisions-dir",
        decisionsDir,
        "--case-id",
        "case-dup-100",
        "--owner-choice",
        "approve_merge",
        "--compact",
      ],
      { encoding: "utf8" }
    );
    assert.notEqual(dupFail.status, 0);
    assert.match(dupFail.stderr, /중복 기록 차단/);
    assert.equal(loadTasteEntries(ledgerPath).length, 1);

    // 2) --idempotent 지정 재시도 -> exit 0, skipped: true, 원장 행 수 1 유지
    const dupSkip = spawnSync(
      process.execPath,
      [
        TASTE_CLI,
        "record-outcome",
        "--ledger",
        ledgerPath,
        "--decisions-dir",
        decisionsDir,
        "--case-id",
        "case-dup-100",
        "--owner-choice",
        "approve_merge",
        "--idempotent",
        "--compact",
      ],
      { encoding: "utf8" }
    );
    assert.equal(dupSkip.status, 0, dupSkip.stderr);
    const skipJson = JSON.parse(dupSkip.stdout.trim());
    assert.equal(skipJson.ok, true);
    assert.equal(skipJson.skipped, true);
    assert.equal(skipJson.reason, "duplicate_case_id");
    assert.equal(loadTasteEntries(ledgerPath).length, 1);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("3. [Wave 1A] record-outcome은 미존재 caseId 오류·민감 토큰 차단(assertSafeTasteEntry) 및 decision-gate FAST_TRACK 폐루프 연동을 보장한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "taste-outcome-loop-"));
  const decisionsDir = path.join(tmpDir, "decisions");
  const ledgerPath = path.join(tmpDir, "taste-ledger.jsonl");

  try {
    // 1) decision-gate FAST_TRACK + --append-log 기록 -> taste-ledger record-outcome 사후 폐루프
    const fixedSha = "1234567890abcdef1234567890abcdef12345678";
    const gateRes = runDecisionGate(
      {
        caseId: "loop-pr777-fasttrack",
        project: "gon-stock03",
        advisoryOnly: true,
        prNumber: 777,
        headSha: fixedSha,
        files: ["docs/STATE.md"],
        independentHeteroAuditPassed: true,
        sameFamilyFallback: false,
        destructiveMigration: false,
        multiPrStackConflict: false,
        auditDisagreement: false,
        heteroAudit: {
          reviewerFamily: "anthropic",
          verdict: "PASS",
          blocker: 0,
          major: 0,
          auditedHeadSha: fixedSha,
          citationVerified: true,
        },
      },
      { appendLogDir: decisionsDir, jevBin: "/nonexistent/jev" }
    );
    assert.equal(gateRes.gate.route, "FAST_TRACK_OWNER_APPROVAL_LOCKED");
    assert.equal(gateRes.appendResult?.written, true);

    const closedLoop = await recordDecisionOutcome({
      ledgerPath,
      decisionsDir,
      caseId: "loop-pr777-fasttrack",
      ownerChoice: "approve_merge",
      summary: "문서 PR 단락 심사 승인 완료",
    });
    assert.equal(closedLoop.ok, true);
    assert.equal(closedLoop.skipped, false);
    assert.equal(closedLoop.entry.project, "krdn/gon-stock03");
    assert.equal(closedLoop.entry.agentRecommendedChoice, "approve_merge");
    assert.equal(closedLoop.entry.aligned, true);

    // 2) 미존재 caseId -> 오류 반환
    await assert.rejects(
      () =>
        recordDecisionOutcome({
          ledgerPath,
          decisionsDir,
          caseId: "nonexistent-case-999",
          ownerChoice: "opt1",
        }),
      /찾을 수 없습니다/
    );

    // 3) 민감 토큰 패턴 포함 -> assertSafeTasteEntry 보안 경계 위반 즉시 차단
    const secretRes = spawnSync(
      process.execPath,
      [
        TASTE_CLI,
        "record-outcome",
        "--ledger",
        ledgerPath,
        "--decisions-dir",
        decisionsDir,
        "--case-id",
        "loop-pr777-fasttrack",
        "--owner-choice",
        "approve_merge",
        "--summary",
        `유출 테스트 ghp_${"z".repeat(25)}`,
        "--idempotent",
        "--compact",
      ],
      { encoding: "utf8" }
    );
    assert.notEqual(secretRes.status, 0);
    assert.match(secretRes.stderr, /보안 경계 위반/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("4. [Wave 1B-1 · PR #46 Nit #1] category가 toString/constructor/__proto__ 등 Object.prototype 키여도 프로토타입 조회 오염 없이 general로 안전 폴백한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "taste-outcome-proto-"));
  const decisionsDir = path.join(tmpDir, "decisions");
  const ledgerPath = path.join(tmpDir, "taste-ledger.jsonl");

  try {
    for (const protoCat of ["toString", "constructor", "__proto__", "valueOf", "hasOwnProperty"]) {
      const caseId = `case-proto-${protoCat}`;
      await appendDecisionLog(
        decisionsDir,
        {
          caseId,
          project: "krdn/gon-orca-bots",
          category: protoCat,
          stage3: {
            verdict: "LOCK_OWNER_APPROVAL_ONLY",
            consensus: "UNANIMOUS_2",
            recommendedChoice: "approve_merge",
            effectiveTier: "TIER_2",
          },
        },
        new Date("2026-12-31T01:00:00Z")
      );

      const res = await recordDecisionOutcome({
        ledgerPath,
        decisionsDir,
        caseId,
        ownerChoice: "approve_merge",
        summary: `프로토타입 키(${protoCat}) 안전 폴백 회귀 검증`,
      });
      assert.equal(res.ok, true);
      assert.equal(typeof res.entry.domain, "string");
      assert.equal(res.entry.domain, "general");
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
