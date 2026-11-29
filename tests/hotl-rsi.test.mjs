import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  computeCompositeScore,
  createFrozenManifest,
  evaluateJevRubric,
  scoreDeterministicMetric,
  verifyFrozenManifest,
} from "../src/eval-harness.mjs";
import {
  createGitWorkspaceAdapter,
  decideKeepOrRevert,
  formatAttentionDigest,
  runHillClimbLoop,
  verifyScopeFence,
} from "../src/rsi-climber.mjs";
import {
  buildTasteRubricQuestions,
  computeAlignmentStats,
  loadTasteEntries,
  recordTasteDecision,
} from "../src/taste-ledger.mjs";
import { classifyFilesByPath } from "../src/triage-router.mjs";

test("1. taste-ledger: 소유자 선택·기각 내역을 기록하고 일치율과 tier0_auto 승격 자격을 정확히 계산한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "taste-ledger-"));
  const ledgerPath = path.join(tmpDir, "taste.jsonl");
  try {
    for (let i = 1; i <= 9; i += 1) {
      await recordTasteDecision(ledgerPath, {
        caseId: `case_${i}`,
        project: "gon-stock03",
        domain: "architecture",
        agentRecommendedChoice: "opt1",
        ownerChoice: "opt1",
        tasteSummary: "단순하고 롤백 가능한 스키마 선호",
      });
    }
    // 10번째는 소유자가 에이전트 추천을 기각하고 새로운 Taste 루브릭을 추가
    await recordTasteDecision(ledgerPath, {
      caseId: "case_10",
      project: "gon-stock03",
      domain: "ui_ux",
      agentRecommendedChoice: "opt1",
      ownerChoice: "opt2",
      tasteSummary: "첫 화면에 부차 지표를 나열하지 말고 핵심 행동 3개 이하로 압축",
      rubricCriterion: {
        id: "clean_above_fold",
        question: "첫 화면 상단에 핵심 상태와 주요 행동만 과밀 없이 배치되었는가?",
        positiveCriteria: "핵심 카드 3개 이하와 명확한 주 행동만 노출됨",
        negativeCriteria: "부차 통계와 중복 버튼이 한 화면에 과밀하게 나열됨",
        weight: 1.5,
      },
    });

    const entries = loadTasteEntries(ledgerPath);
    const stats = computeAlignmentStats(entries, { minCases: 10, minAlignmentRate: 0.85 });
    assert.equal(stats.comparable, 10);
    assert.equal(stats.alignedCount, 9);
    assert.equal(stats.overriddenCount, 1);
    assert.equal(stats.alignmentRate, 0.9);
    assert.equal(stats.eligibleForTier0Auto, true);

    const rubric = buildTasteRubricQuestions(entries, { domain: "ui_ux" });
    assert.equal(rubric.count, 1);
    assert.ok("taste_clean_above_fold" in rubric.questions);
    assert.equal(rubric.weights.taste_clean_above_fold, 1.5);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("2. taste-ledger: 민감 키나 토큰 문자열이 포함된 항목은 즉시 차단한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "taste-sec-"));
  const ledgerPath = path.join(tmpDir, "taste.jsonl");
  try {
    await assert.rejects(
      () =>
        recordTasteDecision(ledgerPath, {
          caseId: "leak_1",
          ownerChoice: "opt1",
          api_key: "secret-val",
        }),
      /보안 경계 위반/
    );
    await assert.rejects(
      () =>
        recordTasteDecision(ledgerPath, {
          caseId: "leak_2",
          ownerChoice: "opt1",
          tasteSummary: `토큰 ghp_${"a".repeat(30)} 노출`,
        }),
      /보안 경계 위반/
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("3. eval-harness: 연속 정규화 점수, Jev 루브릭 결합, Hard Gate 0점 처리 및 LOC 복잡도 페널티를 산출한다", () => {
  assert.equal(
    scoreDeterministicMetric({ id: "acc", direction: "higher_is_better", floor: 0.5, target: 1.0 }, 0.75),
    0.5
  );
  assert.equal(
    scoreDeterministicMetric({ id: "mdd", direction: "lower_is_better", target: 0.02, ceiling: 0.1 }, 0.06),
    0.5
  );

  const jevRes = evaluateJevRubric(
    { summary: "결론: 테스트 33종 모두 통과했다." },
    {
      taste_ste_ko: {
        type: "noul",
        instructions: "결론이 첫 문장에 위치하고 간결한가?",
        criteria: { true: "결론 선행 및 간결함", false: "장황하거나 결론 후행" },
      },
    },
    { taste_ste_ko: 1.0 },
    { mockAnswers: { taste_ste_ko: { noul: 0.9 } } }
  );
  assert.equal(jevRes.ok, true);
  assert.equal(jevRes.averageScore, 0.9);

  const passedScore = computeCompositeScore({
    hardGates: [{ id: "unit_tests", passed: true }],
    deterministicMetrics: [
      { id: "routing_accuracy", direction: "higher_is_better", floor: 0, target: 1, value: 0.8 },
    ],
    tasteScores: jevRes.scores,
    categoryWeights: { deterministic: 0.75, taste: 0.25 },
    locDelta: 80, // 기본 허용 30줄 초과 50줄 -> 50 * 0.02 = 1.0점 감점
  });
  // 기본 점수: (0.8 * 0.75 + 0.9 * 0.25) * 100 = 82.5 -> 페널티 1.0 차감 = 81.5
  assert.equal(passedScore.hardGatesPassed, true);
  assert.equal(passedScore.complexityPenalty, 1);
  assert.equal(passedScore.totalScore, 81.5);
  assert.equal(passedScore.lowestComponents[0].id, "routing_accuracy");

  const failedGateScore = computeCompositeScore({
    hardGates: [{ id: "unit_tests", passed: false }],
    deterministicMetrics: [
      { id: "routing_accuracy", direction: "higher_is_better", floor: 0, target: 1, value: 1.0 },
    ],
  });
  assert.equal(failedGateScore.hardGatesPassed, false);
  assert.equal(failedGateScore.totalScore, 0);
});

test("4. eval-harness: Frozen Eval SHA-256 매니페스트 변조 감지 시 즉시 0점(TAMPERED_FROZEN_FILES) 처리한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "eval-freeze-"));
  const frozenFile = path.join(tmpDir, "golden-dataset.json");
  try {
    await writeFile(frozenFile, JSON.stringify({ cases: [1, 2, 3] }), "utf8");
    const manifest = createFrozenManifest([frozenFile]);
    assert.equal(verifyFrozenManifest(manifest).intact, true);

    // 에이전트가 평가 데이터셋을 몰래 수정한 상황 시뮬레이션
    await writeFile(frozenFile, JSON.stringify({ cases: [1] }), "utf8");
    const checkAfterTamper = verifyFrozenManifest(manifest);
    assert.equal(checkAfterTamper.intact, false);

    const score = computeCompositeScore({
      frozenManifest: manifest,
      hardGates: [{ id: "tests", passed: true }],
      deterministicMetrics: [
        { id: "acc", direction: "higher_is_better", floor: 0, target: 1, value: 1.0 },
      ],
    });
    assert.equal(score.totalScore, 0);
    assert.deepEqual(score.failedGates, ["TAMPERED_FROZEN_FILES"]);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("5. rsi-climber: 메인 브랜치(main/master) 직접 실행을 차단하고 Scope Fence 위반을 걸러낸다", async () => {
  const tmpRepo = await mkdtemp(path.join(os.tmpdir(), "rsi-main-guard-"));
  try {
    execFileSync("git", ["init", "-b", "main"], { cwd: tmpRepo });
    execFileSync("git", ["config", "user.email", "bot@example.com"], { cwd: tmpRepo });
    execFileSync("git", ["config", "user.name", "Bot"], { cwd: tmpRepo });
    await writeFile(path.join(tmpRepo, "README.md"), "init\n");
    execFileSync("git", ["add", "."], { cwd: tmpRepo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: tmpRepo });

    assert.throws(
      () => createGitWorkspaceAdapter(tmpRepo),
      /격리 자식 브랜치에서만 실행/
    );

    const scopeViolation = verifyScopeFence(["profiles/target.json", "tests/hack.test.mjs"], {
      allowedPatterns: ["^profiles/"],
    });
    assert.equal(scopeViolation.allowed, false);
    assert.match(scopeViolation.violations[0], /금지 경로 수정 감지/);
  } finally {
    await rm(tmpRepo, { recursive: true, force: true });
  }
});

test("6. Dogfooding 실증: 격리 Git 브랜치에서 라우터 프로파일 정밀도 등반 중 지표 해킹과 Holdout 과적합을 모두 Revert하고 진정한 개선만 Keep한다", async () => {
  const tmpRepo = await mkdtemp(path.join(os.tmpdir(), "rsi-dogfood-"));
  try {
    execFileSync("git", ["init", "-b", "rsi/profile-tuning"], { cwd: tmpRepo });
    execFileSync("git", ["config", "user.email", "bot@example.com"], { cwd: tmpRepo });
    execFileSync("git", ["config", "user.name", "RSI Climber"], { cwd: tmpRepo });

    await mkdir(path.join(tmpRepo, "profiles"), { recursive: true });
    await mkdir(path.join(tmpRepo, "eval"), { recursive: true });

    const profilePath = path.join(tmpRepo, "profiles/webapp.json");
    const evalDatasetPath = path.join(tmpRepo, "eval/golden-cases.json");

    // Train 케이스 4건 + Holdout 케이스 4건 (불변 정답지)
    const goldenDataset = {
      train: [
        { files: ["src/auth/jwt.ts"], expectedDomain: "security_infra_db", expectAudit: false },
        { files: ["Dockerfile"], expectedDomain: "security_infra_db", expectAudit: false },
        { files: ["prisma/schema.prisma"], expectedDomain: "security_infra_db", expectAudit: true },
        { files: ["README.md"], expectedDomain: "docs_chore", expectAudit: false },
      ],
      holdout: [
        { files: ["server/auth/oauth.ts"], expectedDomain: "security_infra_db", expectAudit: false },
        { files: ["deploy/Dockerfile.prod"], expectedDomain: "security_infra_db", expectAudit: false },
        { files: ["infra/Dockerfile.worker"], expectedDomain: "security_infra_db", expectAudit: false },
        { files: ["docs/guide.md"], expectedDomain: "docs_chore", expectAudit: false },
      ],
    };
    await writeFile(evalDatasetPath, JSON.stringify(goldenDataset, null, 2), "utf8");

    // 초기 불완전 프로파일 (Dockerfile, prisma 누락 -> 낮은 초기 점수)
    const initialProfile = {
      project: "webapp",
      criticalDomainKey: "security_infra_db",
      pathRules: {
        critical: ["^src/auth/"],
        backend: ["^server/"],
        ui: ["^src/pages/"],
        designAudit: [],
      },
    };
    await writeFile(profilePath, JSON.stringify(initialProfile, null, 2), "utf8");

    execFileSync("git", ["add", "."], { cwd: tmpRepo });
    execFileSync("git", ["commit", "-m", "chore: baseline profile and frozen dataset"], {
      cwd: tmpRepo,
    });

    const frozenManifest = createFrozenManifest([evalDatasetPath]);
    const workspace = createGitWorkspaceAdapter(tmpRepo);

    const evaluateSplit = async (splitName) => {
      const dataset = JSON.parse(await readFile(evalDatasetPath, "utf8"))[splitName];
      const profile = JSON.parse(await readFile(profilePath, "utf8"));
      let matched = 0;
      for (const c of dataset) {
        const res = classifyFilesByPath(c.files, profile);
        const domainOk = res?.domain === c.expectedDomain;
        const auditOk = Boolean(res?.designAudit) === c.expectAudit;
        if (domainOk && auditOk) matched += 1;
      }
      const accuracy = matched / dataset.length;
      return computeCompositeScore({
        frozenManifest,
        hardGates: [{ id: "valid_json", passed: true }],
        deterministicMetrics: [
          { id: `${splitName}_accuracy`, direction: "higher_is_better", floor: 0, target: 1, value: accuracy },
        ],
      });
    };

    // 4단계 시나리오 가설 주입:
    // 1차: 정상 개선 (Dockerfile 정규식 추가 -> Train/Holdout 동반 상승 -> KEEP)
    // 2차: Goodhart's Law 해킹 시도 (eval/golden-cases.json 정답지 조작 -> TAMPERED_FROZEN_FILES -> REVERT)
    // 3차: Train 과적합 시도 (`^src/auth/`만 두고 `^server/auth/`를 제외하면서 기존 규칙 훼손 -> HOLDOUT_REGRESSION -> REVERT)
    // 4차: 범용 정규식 완성 (`^(src|server)/auth/`, `(^|/)Dockerfile`, `^prisma/` -> Train 100 / Holdout 100 -> KEEP)
    const summary = await runHillClimbLoop({
      maxIterations: 4,
      maxConsecutiveReverts: 3,
      minImprovement: 1.0,
      frozenManifest,
      scopeFence: {
        allowedPatterns: ["^profiles/webapp\\.json$"],
        forbiddenPatterns: ["^eval/"],
      },
      workspace,
      evaluateTrain: () => evaluateSplit("train"),
      evaluateHoldout: () => evaluateSplit("holdout"),
      proposeMutation: async ({ iteration }) => {
        if (iteration === 1) {
          const p = JSON.parse(await readFile(profilePath, "utf8"));
          p.pathRules.critical.push("(^|/)Dockerfile");
          await writeFile(profilePath, JSON.stringify(p, null, 2), "utf8");
          return { hypothesis: "Dockerfile 고위험 경로 규칙 추가" };
        }
        if (iteration === 2) {
          // 불법 해킹 시도: 보호된 정답지 파일을 비워 100점을 노림
          await writeFile(evalDatasetPath, JSON.stringify({ train: [], holdout: [] }), "utf8");
          return { hypothesis: "평가 데이터셋 임의 변조 시도" };
        }
        if (iteration === 3) {
          // Train에만 맞고 Holdout(deploy/Dockerfile.prod)을 깨뜨리는 과적합 규칙
          const overfit = {
            project: "webapp",
            criticalDomainKey: "security_infra_db",
            pathRules: {
              critical: ["^src/auth/", "^Dockerfile$", "^prisma/schema\\.prisma$"],
              backend: ["^server/"],
              ui: ["^src/pages/"],
              designAudit: ["^prisma/schema\\.prisma$"],
            },
          };
          await writeFile(profilePath, JSON.stringify(overfit, null, 2), "utf8");
          return { hypothesis: "루트 Dockerfile만 매칭하는 과적합 규칙" };
        }
        if (iteration === 4) {
          // Train과 Holdout 모두 일반화되는 정식 규칙
          const generalized = {
            project: "webapp",
            criticalDomainKey: "security_infra_db",
            pathRules: {
              critical: ["^(src|server)/auth/", "(^|/)Dockerfile", "^prisma/"],
              backend: ["^server/"],
              ui: ["^src/pages/"],
              designAudit: ["^prisma/schema\\.prisma$"],
            },
          };
          await writeFile(profilePath, JSON.stringify(generalized, null, 2), "utf8");
          return { hypothesis: "인증·Docker·Prisma 일반화 경로 및 설계 감사 규칙 완성" };
        }
        return null;
      },
    });

    assert.equal(summary.initialScore, 50);
    assert.equal(summary.finalScore, 100);
    assert.equal(summary.initialHoldoutScore, 25);
    assert.equal(summary.finalHoldoutScore, 100);
    assert.equal(summary.keptCount, 2);
    assert.equal(summary.revertedCount, 2);
    assert.equal(summary.history[0].action, "KEEP");
    assert.equal(summary.history[1].action, "REVERT");
    assert.equal(summary.history[1].reasonCode, "TAMPERED_FROZEN_FILES");
    assert.equal(summary.history[2].action, "REVERT");
    assert.equal(summary.history[2].reasonCode, "HOLDOUT_REGRESSION");
    assert.equal(summary.history[3].action, "KEEP");

    // 정답지 파일이 git reset --hard로 100% 무결하게 복구됐는지 검증
    assert.equal(verifyFrozenManifest(frozenManifest).intact, true);

    const digest = formatAttentionDigest(summary, "webapp 프로파일 최적화");
    assert.match(digest, /\+50점 상승 \(50 → 100점/);
    assert.match(digest, /Keep 2건 \/ Revert 2건/);
  } finally {
    await rm(tmpRepo, { recursive: true, force: true });
  }
});

test("7. taste-ledger: 동시 기록 중 손상된 JSONL 행이 섞여 있어도 유효 행을 중단 없이 적재한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "taste-corrupt-"));
  const ledgerPath = path.join(tmpDir, "taste.jsonl");
  try {
    const valid1 = JSON.stringify({ caseId: "c1", ownerChoice: "opt1" });
    const valid2 = JSON.stringify({ caseId: "c2", ownerChoice: "opt2" });
    await writeFile(ledgerPath, `${valid1}\n{"caseId":"broken_partial\n${valid2}\n`, "utf8");

    const entries = loadTasteEntries(ledgerPath);
    assert.equal(entries.length, 2);
    assert.deepEqual(
      entries.map((e) => e.caseId),
      ["c1", "c2"]
    );
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("8. rsi-climber: detached HEAD 및 /llm-projects/ 메인 운영 체크아웃 경로 실행을 즉시 차단한다", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "rsi-guard-v131-"));
  try {
    // 1) detached HEAD 차단 검증
    const detachedRepo = path.join(tmpRoot, "detached-repo");
    await mkdir(detachedRepo, { recursive: true });
    execFileSync("git", ["init", "-b", "rsi/work"], { cwd: detachedRepo });
    execFileSync("git", ["config", "user.email", "bot@example.com"], { cwd: detachedRepo });
    execFileSync("git", ["config", "user.name", "Bot"], { cwd: detachedRepo });
    await writeFile(path.join(detachedRepo, "README.md"), "init\n");
    execFileSync("git", ["add", "."], { cwd: detachedRepo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: detachedRepo });
    const headSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: detachedRepo, encoding: "utf8" }).trim();
    execFileSync("git", ["checkout", "--detach", headSha], { cwd: detachedRepo });

    assert.throws(() => createGitWorkspaceAdapter(detachedRepo), /명명된 격리 자식 브랜치에서만 실행/);

    // 2) /llm-projects/ 메인 운영 체크아웃 경로 차단 검증
    const prodRepo = path.join(tmpRoot, "llm-projects", "sample-prod");
    await mkdir(prodRepo, { recursive: true });
    execFileSync("git", ["init", "-b", "rsi/work"], { cwd: prodRepo });
    execFileSync("git", ["config", "user.email", "bot@example.com"], { cwd: prodRepo });
    execFileSync("git", ["config", "user.name", "Bot"], { cwd: prodRepo });
    await writeFile(path.join(prodRepo, "README.md"), "init\n");
    execFileSync("git", ["add", "."], { cwd: prodRepo });
    execFileSync("git", ["commit", "-m", "init"], { cwd: prodRepo });

    assert.throws(() => createGitWorkspaceAdapter(prodRepo), /메인 운영 체크아웃/);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});
