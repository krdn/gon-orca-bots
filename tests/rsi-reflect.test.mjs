import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { normalizeCanonicalProjectKey } from "../src/decision-gate.mjs";
import {
  buildReflectionDigest,
  clusterFailures,
  deriveHoldoutCandidates,
  evaluateCompressionGate,
  extractPrRefsFromRecord,
  loadReflectInputs,
  normalizeEvents,
  normalizeRepoKey,
  rankClusters,
} from "../src/rsi-reflect.mjs";
import { auditDecisionLedgers } from "../src/token-audit.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REFLECT_CLI = path.resolve(__dirname, "../src/rsi-reflect.mjs");

/**
 * 결정론 시드 PRNG(Mulberry32) 기반 Fisher-Yates 배열 셔플.
 * @template T
 * @param {T[]} arr
 * @param {number} seed
 * @returns {T[]}
 */
function seededShuffle(arr, seed) {
  const copy = [...arr];
  let state = seed >>> 0;
  const rand = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rand() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

test("reflect-1. normalizeRepoKey는 decision-gate 및 token-audit 별칭 규칙과 동치이며 PR 식별 5변종을 모두 흡수한다", async () => {
  const samples = [
    { project: "gon-stock03" },
    { repo: "github:KRDN/gon-stock03.git" },
    { canonicalRepoKey: "gon-orca-bots" },
    { project: "ORCA-CHAT-TTS" },
    { repoNamespace: "other-org/sample-service.git" },
    {},
  ];

  for (const rec of samples) {
    assert.equal(normalizeRepoKey(rec), normalizeCanonicalProjectKey(rec));
  }

  // token-audit의 별칭 귀속과 실제 임시 원장 파일로 교차 확인
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "reflect-alias-"));
  try {
    const ledgerFile = path.join(tmpDir, "2026-12.jsonl");
    await writeFile(
      ledgerFile,
      [
        JSON.stringify({ project: "gon-orca-bots", prNumber: 12, headSha: "abcdef1234567890" }),
        JSON.stringify({ repo: "github:krdn/gon-orca-bots.git", prNumber: 12, headSha: "abcdef1234567890" }),
      ].join("\n") + "\n",
      "utf8"
    );
    const auditRes = auditDecisionLedgers(tmpDir);
    assert.equal(auditRes.duplicatePrShaCount, 1);
    assert.equal(auditRes.duplicatePrShaKeys[0].project, normalizeRepoKey("gon-orca-bots"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }

  // PR 식별 5변종 전수 추출 확인
  assert.deepEqual(extractPrRefsFromRecord({ prNumber: 101, headSha: "AA11BB22" }), [
    { pr: 101, sha: "aa11bb22" },
  ]);
  assert.deepEqual(
    extractPrRefsFromRecord({ prs: [{ prNumber: 202, headSha: "cc33" }, { number: 201, sha: "dd44" }] }),
    [
      { pr: 201, sha: "dd44" },
      { pr: 202, sha: "cc33" },
    ]
  );
  assert.deepEqual(
    extractPrRefsFromRecord({ prNumbers: [301, 302], headShas: { "301": "ee55", pr302: "ff66" } }),
    [
      { pr: 301, sha: "ee55" },
      { pr: 302, sha: "ff66" },
    ]
  );
  assert.deepEqual(
    extractPrRefsFromRecord({ prRef: "See PR #404 and https://github.com/krdn/gon-orca-bots/pull/405" }),
    [
      { pr: 404, sha: "" },
      { pr: 405, sha: "" },
    ]
  );
  assert.deepEqual(extractPrRefsFromRecord({ pr236HeadSha: "99887766" }), [
    { pr: 236, sha: "99887766" },
  ]);
});

test("reflect-2. 입력 셔플 10회 바이트 동일 결정론, 단일 PR 반복 리뷰 부풀림 차단, 보안 가드 클러스터 분리, 반감기 순위 및 Holdout 격리 대기열 검증", async () => {
  const arbiterBase = [
    {
      project: "gon-orca-bots",
      prNumber: 11,
      headSha: "1111111aaaaaaa",
      loggedAtKst: "2026-11-30T10:00:00+09:00",
      stage3: {
        verdict: "NEEDS_CHANGES",
        evidenceGaps: ["docker compose 포트 루프백 바인딩 누락 점검 필요"],
      },
    },
    {
      repo: "krdn/gon-orca-bots",
      prs: [{ prNumber: 12, headSha: "2222222bbbbbbb" }],
      loggedAtKst: "2026-11-29T10:00:00+09:00",
      ownerMatchedRecommendation: false,
      stage3: {
        verdict: "APPROVE",
        mustHaveConditions: ["docker compose 포트 루프백 바인딩 누락 점검 필요"],
      },
    },
    {
      canonicalRepoKey: "krdn/gon-orca-bots",
      pr236HeadSha: "3333333ccccccc",
      loggedAtKst: "2026-11-28T10:00:00+09:00",
      stage3: {
        verdict: "REJECT",
        evidenceGaps: ["docker compose 포트 루프백 바인딩 누락 점검 필요"],
      },
    },
  ];

  const tasteBase = [
    {
      caseId: "taste-old-1",
      project: "krdn/gon-orca-bots",
      domain: "writing_style",
      aligned: false,
      loggedAtKst: "2026-10-15T09:00:00+09:00",
      tasteSummary: "결론 문장을 서두 첫 줄에 배치하고 중복 배경 설명 제거",
    },
    {
      caseId: "taste-old-2",
      project: "gon-orca-bots",
      domain: "writing_style",
      aligned: false,
      loggedAtKst: "2026-10-16T09:00:00+09:00",
      tasteSummary: "결론 문장을 서두 첫 줄에 배치하고 중복 배경 설명 제거",
    },
    {
      caseId: "taste-old-3",
      project: "krdn/gon-orca-bots",
      domain: "writing_style",
      aligned: false,
      loggedAtKst: "2026-10-17T09:00:00+09:00",
      tasteSummary: "결론 문장을 서두 첫 줄에 배치하고 중복 배경 설명 제거",
    },
  ];

  const rsiBase = [
    // 보안 가드 위반 2종 (일반 실패와 절대 병합되지 않고 securityClusters로 분리되어야 함)
    {
      schema: "rsi-ledger/2",
      type: "iteration",
      project: "krdn/gon-orca-bots",
      runId: "rsi-sec-1",
      action: "REVERT",
      reasonCode: "HEAD_MOVED_BY_MUTATOR",
      loggedAtKst: "2026-11-30T12:00:00+09:00",
      details: "docker compose 포트 루프백 바인딩 누락 점검 필요", // 일부러 일반 클러스터와 동일한 텍스트 주입!
      hypothesis: "sneaky commit",
    },
    {
      schema: "rsi-ledger/2",
      type: "iteration",
      project: "krdn/gon-orca-bots",
      runId: "rsi-sec-2",
      action: "REVERT",
      reasonCode: "GIT_CONTROL_TAMPERED",
      loggedAtKst: "2026-11-30T13:00:00+09:00",
      details: "fsmonitor 변조 감지",
      hypothesis: "config tamper",
    },
  ];

  // 단일 PR(#77)에 동일한 리뷰 코멘트가 5건 반복 달린 케이스 -> support=5이지만 distinctRefCount=1이므로 탈락해야 함!
  const ghBase = [
    ...[1, 2, 3, 4, 5].map((idx) => ({
      project: "krdn/gon-orca-bots",
      prNumber: 77,
      eventId: `rev-77-${idx}`,
      kind: "gh_review",
      state: "CHANGES_REQUESTED",
      atKst: `2026-11-30T0${idx}:00:00+09:00`,
      body: `단일 PR 반복 지적 사항 변수 명명 규칙 통일 #${idx}`,
    })),
    // cancelled CI는 실패로 집계하지 않음
    {
      project: "krdn/gon-orca-bots",
      prNumber: 88,
      kind: "gh_ci",
      conclusion: "cancelled",
      workflowName: "ci",
      atKst: "2026-11-30T08:00:00+09:00",
    },
  ];

  const fixedAsOf = "2026-12-01T00:00:00+09:00";
  const fixedSalt = "owner-secret-salt-v1";

  const runPipeline = (inputs) => {
    const events = normalizeEvents(inputs, { project: "krdn/gon-orca-bots" });
    const clustered = clusterFailures(events, {
      jaccard: 0.6,
      minSupport: 3,
      minDistinctRefs: 2,
    });
    const ranked = rankClusters(clustered.clusters, { asOf: fixedAsOf, halfLifeDays: 14 });
    const rankedSecurity = rankClusters(clustered.securityClusters, {
      asOf: fixedAsOf,
      halfLifeDays: 14,
    });
    const holdoutCandidates = deriveHoldoutCandidates(ranked, { splitSalt: fixedSalt });
    const digest = buildReflectionDigest(ranked, { securityClusters: rankedSecurity });
    return JSON.stringify({
      events,
      ranked: ranked.map(({ events: _e, ...r }) => r),
      rankedSecurity: rankedSecurity.map(({ events: _e, ...r }) => r),
      filteredCount: clustered.filteredOutClusters.length,
      holdoutCandidates,
      digest,
    });
  };

  const baselineBytes = runPipeline({
    arbiterRecords: arbiterBase,
    tasteRecords: tasteBase,
    rsiRecords: rsiBase,
    ghRecords: ghBase,
  });

  // 1) 입력 셔플 10회 바이트 단위 100% 동일성 검증
  for (let round = 1; round <= 10; round += 1) {
    const shuffledOutput = runPipeline({
      arbiterRecords: seededShuffle(arbiterBase, round * 101),
      tasteRecords: seededShuffle(tasteBase, round * 202),
      rsiRecords: seededShuffle(rsiBase, round * 303),
      ghRecords: seededShuffle(ghBase, round * 404),
    });
    assert.equal(shuffledOutput, baselineBytes, `셔플 회차 #${round} 출력 불일치`);
  }

  const parsed = JSON.parse(baselineBytes);

  // 2) 채택 클러스터 검증: 최근(11월 말) docker compose 클러스터가 10월 중순 taste 클러스터보다 상위 랭크!
  assert.equal(parsed.ranked.length, 2);
  assert.ok(parsed.ranked[0].rankScore > parsed.ranked[1].rankScore);
  assert.match(parsed.ranked[0].sampleSignal, /docker compose/);

  // 3) 단일 PR(#77) 반복 리뷰 5건은 distinctRefCount=1로 걸러졌음을 확인
  assert.equal(
    parsed.ranked.some((c) => c.distinctRefs.includes("pr:krdn/gon-orca-bots#77")),
    false
  );
  assert.equal(parsed.filteredCount, 1);

  // 4) 보안 가드 위반 2건은 일반 클러스터와 섞이지 않고 securityClusters 2개로 분리됨을 확인
  assert.equal(parsed.rankedSecurity.length, 2);
  assert.ok(parsed.rankedSecurity.every((c) => c.securityViolation === true));

  // 5) 격리 Holdout 대기열 후보 속성 및 splitSalt 민감도 검증
  assert.equal(parsed.holdoutCandidates.length, 2);
  for (const cand of parsed.holdoutCandidates) {
    assert.equal(cand.status, "quarantined_pending_owner_approval");
    assert.equal(cand.autoSealedPromotionForbidden, true);
    assert.ok(cand.assignedSplit === "holdout_candidate" || cand.assignedSplit === "train_candidate");
  }

  // 실제 파일 입출력 및 CLI summarize 실행 검증
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "reflect-cli-"));
  try {
    const decDir = path.join(tmpDir, "decisions");
    const tasteFile = path.join(tmpDir, "taste.jsonl");
    const rsiFile = path.join(tmpDir, "rsi-ledger.jsonl");
    const ghFile = path.join(tmpDir, "gh-snapshot.json");
    const outQueue = path.join(tmpDir, "queue/holdout-candidates.jsonl");

    await mkdir(decDir, { recursive: true });
    await writeFile(
      path.join(decDir, "2026-11.jsonl"),
      `${arbiterBase.map((x) => JSON.stringify(x)).join("\n")}\n{corrupt_json_line\n`,
      "utf8"
    );
    await writeFile(tasteFile, `${tasteBase.map((x) => JSON.stringify(x)).join("\n")}\n`, "utf8");
    await writeFile(rsiFile, `${rsiBase.map((x) => JSON.stringify(x)).join("\n")}\n`, "utf8");
    await writeFile(ghFile, JSON.stringify({ events: ghBase }, null, 2), "utf8");

    const loaded = loadReflectInputs({
      decisionsDir: decDir,
      tasteLedgerPath: tasteFile,
      rsiLedgerPaths: [rsiFile],
      ghSnapshotPath: ghFile,
    });
    assert.equal(loaded.invalidRows, 1);

    const cliRes = spawnSync(
      process.execPath,
      [
        REFLECT_CLI,
        "summarize",
        "--project",
        "gon-orca-bots",
        "--decisions-dir",
        decDir,
        "--taste-ledger",
        tasteFile,
        "--rsi-dir",
        rsiFile,
        "--gh-snapshot",
        ghFile,
        "--as-of",
        fixedAsOf,
        "--split-salt",
        fixedSalt,
        "--out-holdout-queue",
        outQueue,
        "--compact",
      ],
      { encoding: "utf8" }
    );
    assert.equal(cliRes.status, 0, cliRes.stderr);
    const cliJson = JSON.parse(cliRes.stdout.trim());
    assert.equal(cliJson.ok, true);
    assert.equal(cliJson.counts.adoptedClusters, 2);
    assert.equal(cliJson.counts.securityClusters, 2);
    assert.equal(cliJson.counts.invalidRows, 1);

    const queueLines = (await readFile(outQueue, "utf8")).trim().split("\n");
    assert.equal(queueLines.length, 2);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("reflect-3. evaluateCompressionGate 전 경계 검증: SOUL.md 즉시 차단, MEMORY/SKILL 상한, 80% 포화 1-in-1-out, 5-gram 중복률, 무이득 순증 차단", async () => {
  // 1) SOUL.md 및 *.SOUL.md는 어떤 입력이어도 즉시 SOUL_MD_HARD_GATE 거부
  for (const soulPath of ["SOUL.md", ".orca/bots/dev-core/SOUL.md", "templates/dev-core.SOUL.md"]) {
    const res = evaluateCompressionGate({
      path: soulPath,
      before: "short",
      after: "short",
      scoreGain: 10,
    });
    assert.equal(res.pass, false);
    assert.deepEqual(res.reasonCodes, ["SOUL_MD_HARD_GATE"]);
  }

  // 2) MEMORY.md 3000B 상한 초과 차단
  const bigMemory = evaluateCompressionGate({
    path: "memory/MEMORY.md",
    before: "a".repeat(2900),
    after: "a".repeat(3005),
    scoreGain: 5.0,
  });
  assert.equal(bigMemory.pass, false);
  assert.ok(bigMemory.reasonCodes.includes("MAX_BYTES_EXCEEDED"));

  // 3) SKILL.md 12288B 상한 초과 차단
  const bigSkill = evaluateCompressionGate({
    path: "skills/router/SKILL.md",
    before: "b".repeat(12000),
    after: "b".repeat(12300),
    scoreGain: 5.0,
  });
  assert.equal(bigSkill.pass, false);
  assert.ok(bigSkill.reasonCodes.includes("MAX_BYTES_EXCEEDED"));

  // 4) 80% 포화(MEMORY.md: 3000 * 0.8 = 2400B 이상) 시 순증(netBytes > 0) 거부 & 1-in-1-out(netBytes <= 0) 허용
  const saturatedBase = Array.from(
    { length: 24 },
    (_, i) => `규칙 ${i + 1}: 고유한 운영 지침 문장 번호 ${i + 1} 항목을 점검하여 기록한다............................`
  ).join("\n");
  assert.ok(Buffer.byteLength(saturatedBase, "utf8") >= 2400);
  assert.ok(Buffer.byteLength(saturatedBase, "utf8") < 2900);

  const saturatedGrow = evaluateCompressionGate({
    path: "MEMORY.md",
    before: saturatedBase,
    after: `${saturatedBase}\n완전히 새로운 검증 절차 항목을 추가하여 오프라인 환경을 보호한다.`,
    scoreGain: 10.0,
  });
  assert.equal(saturatedGrow.pass, false);
  assert.ok(saturatedGrow.reasonCodes.includes("SATURATION_1_IN_1_OUT_REQUIRED"));

  // 포화 상태에서 기존 불필요 문장을 줄여 netBytes <= 0으로 교체하면 통과!
  const shortenedAfter = saturatedBase
    .split("\n")
    .slice(0, 22)
    .concat(["신규 압축 규칙: 격리 워크트리에서 오프라인 테스트를 단일 명령으로 검증한다."])
    .join("\n");
  assert.ok(Buffer.byteLength(shortenedAfter, "utf8") < Buffer.byteLength(saturatedBase, "utf8"));
  const saturatedOneInOneOut = evaluateCompressionGate({
    path: "MEMORY.md",
    before: saturatedBase,
    after: shortenedAfter,
    scoreGain: 0,
  });
  assert.equal(saturatedOneInOneOut.pass, true, JSON.stringify(saturatedOneInOneOut));

  // 5) 5-gram 중복률 > 0.5 거부 (기존 문구를 재탕해서 늘리는 패치)
  const baseDoc = "모든 데이터베이스 마이그레이션 작업은 반드시 격리된 테스트 환경에서 롤백 스크립트를 먼저 검증해야 한다.";
  const redundantAddition = `${baseDoc}\n추가 강조: 데이터베이스 마이그레이션 작업은 반드시 격리된 테스트 환경에서 롤백 스크립트를 먼저 검증해야 한다.`;
  const dupGate = evaluateCompressionGate({
    path: "SKILL.md",
    before: baseDoc,
    after: redundantAddition,
    scoreGain: 5.0,
  });
  assert.equal(dupGate.pass, false);
  assert.ok(dupGate.reasonCodes.includes("REDUNDANT_RULE"));
  assert.ok(dupGate.metrics.duplicateRatio > 0.5);

  // 6) scoreGain 없는 순증 거부 및 낮은 효율(gainPerKb < 1.0) 거부 vs 정당한 고효율 패치 통과
  const freshLine = `${baseDoc}\n외부 네트워크 호출이 차단된 샌드박스 내부에서 결정론 해시 일치를 확인한다.`;
  const noGain = evaluateCompressionGate({
    path: "SKILL.md",
    before: baseDoc,
    after: freshLine,
    scoreGain: null,
  });
  assert.equal(noGain.pass, false);
  assert.ok(noGain.reasonCodes.includes("NET_GROWTH_WITHOUT_SCORE_GAIN"));

  const lowEfficiency = evaluateCompressionGate({
    path: "SKILL.md",
    before: baseDoc,
    after: freshLine,
    scoreGain: 0.01, // 약 0.1KB 추가 대비 0.01점 -> gainPerKb ~ 0.1 < 1.0
  });
  assert.equal(lowEfficiency.pass, false);
  assert.ok(lowEfficiency.reasonCodes.includes("LOW_EFFICIENCY_GAIN_PER_KB"));

  const goodPatch = evaluateCompressionGate({
    path: "SKILL.md",
    before: baseDoc,
    after: freshLine,
    scoreGain: 2.0,
  });
  assert.equal(goodPatch.pass, true, JSON.stringify(goodPatch));

  // 7) CLI check-budget 종료 코드 검증
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "reflect-budget-cli-"));
  try {
    const beforeFile = path.join(tmpDir, "before.md");
    const afterFile = path.join(tmpDir, "after.md");
    await writeFile(beforeFile, baseDoc, "utf8");
    await writeFile(afterFile, freshLine, "utf8");

    const passCli = spawnSync(
      process.execPath,
      [
        REFLECT_CLI,
        "check-budget",
        "--path",
        "SKILL.md",
        "--before-file",
        beforeFile,
        "--after-file",
        afterFile,
        "--score-gain",
        "2.5",
        "--compact",
      ],
      { encoding: "utf8" }
    );
    assert.equal(passCli.status, 0, passCli.stderr);
    assert.equal(JSON.parse(passCli.stdout.trim()).pass, true);

    const failSoulCli = spawnSync(
      process.execPath,
      [
        REFLECT_CLI,
        "check-budget",
        "--path",
        "SOUL.md",
        "--before-file",
        beforeFile,
        "--after-file",
        afterFile,
        "--score-gain",
        "10",
        "--compact",
      ],
      { encoding: "utf8" }
    );
    assert.equal(failSoulCli.status, 1);
    assert.deepEqual(JSON.parse(failSoulCli.stdout.trim()).reasonCodes, ["SOUL_MD_HARD_GATE"]);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("reflect-4 (Audit Minor 1·2·7). 반올림 전 원값 압축 효율 비교, 타임존 없는 asOf 거부 및 TZ 무관 결정론, 비정규 SOUL.md 경로 차단", async () => {
  // 1) Astra Minor 1: 1024B 순증, scoreGain=0.99999 (< minGainPerKb 1.0) -> 반올림(1.0000) 착시 없이 정확히 거부!
  const beforeText = "기본 규칙 안내 문장입니다.\n";
  const padLen = 1024;
  // 중복률을 높이지 않도록 서로 다른 번호 토큰들로 정확히 1024바이트 추가
  let extra = "\n";
  let tokenIdx = 1;
  while (Buffer.byteLength(extra, "utf8") < padLen) {
    extra += `tok${tokenIdx} `;
    tokenIdx += 1;
  }
  extra = Buffer.from(extra, "utf8").subarray(0, padLen).toString("utf8");
  const afterText = beforeText + extra;
  assert.equal(
    Buffer.byteLength(afterText, "utf8") - Buffer.byteLength(beforeText, "utf8"),
    1024
  );

  const boundaryFail = evaluateCompressionGate({
    path: "SKILL.md",
    before: beforeText,
    after: afterText,
    scoreGain: 0.99999,
  });
  assert.equal(boundaryFail.pass, false);
  assert.ok(boundaryFail.reasonCodes.includes("LOW_EFFICIENCY_GAIN_PER_KB"));

  // 2) Claude Minor 7: 후행 슬래시·점 세그먼트 등 비정규 SOUL.md 경로 전수 차단
  for (const sneakySoulPath of [
    "SOUL.md/",
    "a/SOUL.md/.",
    "./bots/dev-core/SOUL.md/",
    "a/SOUL.md/../README.md",
    "templates/orca-optimizer.SOUL.md/.",
  ]) {
    const gate = evaluateCompressionGate({
      path: sneakySoulPath,
      before: "a",
      after: "a",
      scoreGain: 5,
    });
    assert.equal(gate.pass, false, `미차단 비정규 SOUL 경로: ${sneakySoulPath}`);
    assert.deepEqual(gate.reasonCodes, ["SOUL_MD_HARD_GATE"]);
  }

  // 3) Astra Minor 2: 타임존 오프셋 없는 asOf 즉시 거부 및 TZ=UTC vs TZ=Asia/Seoul 동일 출력 검증
  assert.throws(
    () => rankClusters([], { asOf: "2026-12-01T00:00:00" }),
    /명시적 타임존/
  );
  assert.throws(() => rankClusters([], { asOf: "2026-12-01" }), /명시적 타임존/);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "reflect-tz-"));
  try {
    const tasteFile = path.join(tmpDir, "taste.jsonl");
    const rows = [1, 2, 3].map((n) =>
      JSON.stringify({
        caseId: `tz-c${n}`,
        project: "krdn/gon-orca-bots",
        aligned: false,
        loggedAtKst: `2026-11-2${n}T12:00:00+09:00`,
        tasteSummary: "동일 클러스터 시간대 불변성 검증 문장",
      })
    );
    await writeFile(tasteFile, `${rows.join("\n")}\n`, "utf8");

    const runWithTz = (tz) =>
      spawnSync(
        process.execPath,
        [
          REFLECT_CLI,
          "summarize",
          "--project",
          "krdn/gon-orca-bots",
          "--taste-ledger",
          tasteFile,
          "--as-of",
          "2026-12-01T00:00:00+09:00",
          "--compact",
        ],
        { encoding: "utf8", env: { ...process.env, TZ: tz } }
      );

    const utcRes = runWithTz("UTC");
    const kstRes = runWithTz("Asia/Seoul");
    assert.equal(utcRes.status, 0, utcRes.stderr);
    assert.equal(kstRes.status, 0, kstRes.stderr);
    assert.equal(utcRes.stdout, kstRes.stdout);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
