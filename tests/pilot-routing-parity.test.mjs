import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  classifyRoutingPath,
  compileAndGuardRules,
  evaluateRoutingCapture,
  loadRoutingCases,
  MAX_PATTERN_LENGTH,
} from "../examples/rsi/pilot-web-profile/eval/score-routing.mjs";
import {
  buildProfileMutationProposal,
  TARGET_PROFILE_PATH,
} from "../examples/rsi/pilot-web-profile/propose-profile-mutation.mjs";
import { EVAL_BOOTSTRAP_SOURCE, parseProgramMarkdown } from "../src/rsi-program.mjs";
import { parseStrictEvaluationJson } from "../src/rsi-runner.mjs";
import {
  BUILTIN_PROFILES,
  classifyFilesByPath,
  loadProfile,
  runTriage,
} from "../src/triage-router.mjs";
import { inspectDiffAntiGaming } from "../src/universal-eval.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

/** `triage-router.mjs` 도메인 키 → `score-routing.mjs` 표준 4분류 매핑 */
const ROUTER_TO_SCORER_DOMAIN = Object.freeze({
  security_infra_db: "critical",
  backend_general: "backend",
  ui_ux_frontend: "ui",
  docs_chore: "docs",
});

/** `score-routing.mjs` 표준 4분류 → `triage-router.mjs` 도메인 키 매핑 */
const SCORER_TO_ROUTER_DOMAIN = Object.freeze({
  critical: "security_infra_db",
  backend: "backend_general",
  ui: "ui_ux_frontend",
  docs: "docs_chore",
});

/** 추가 경계·음성 반례 (3·4·5차 감사 M1/M2/Astra Major 1/m1~m5 전수 포함) */
const EXTRA_BOUNDARY_CASES = Object.freeze([
  ["src/security/prompts/policy.mdx", "security_infra_db"],
  ["app/billing/prompts/refund.md", "security_infra_db"],
  ["server/security/prompts/policy.md", "security_infra_db"],
  ["src/auth/prompts.md", "security_infra_db"],
  ["src/app/auth/system-prompt.md", "security_infra_db"],
  ["app/payments/system-prompt.md", "security_infra_db"],
  ["app/system.prompt.md", "ui_ux_frontend"],
  ["pages/chat/system-prompt.md", "ui_ux_frontend"],
  ["app/config/LICENSE", "backend_general"],
  ["app/keys/LICENSE", "backend_general"],
  ["tests/e2e/auth/login.spec.ts", "ui_ux_frontend"],
  ["apps/web/tests/e2e/auth/login.spec.ts", "ui_ux_frontend"],
  ["apps/admin/tests/e2e/auth/login.spec.ts", "ui_ux_frontend"],
  ["frontend/tests/e2e/auth/login.spec.ts", "ui_ux_frontend"],
  ["apps/web/tests/e2e/payments/pay.spec.ts", "ui_ux_frontend"],
  ["packages/db-client/tests/e2e/transaction.e2e.ts", "backend_general"],
  ["apps/express-app/tests/e2e/middleware.e2e.ts", "backend_general"],
  ["apps/api-gateway/src/x.e2e.ts", "backend_general"],
  ["src/lib/x.e2e.ts", "backend_general"],
  ["packages/payment-ui/src/Card.tsx", "ui_ux_frontend"],
  ["apps/billing-web/src/App.tsx", "ui_ux_frontend"],
  ["src/lib/e2e/session.ts", "security_infra_db"],
  ["apps/web/src/lib/auth.tsx", "security_infra_db"],
  ["packages/redis-client/src/hooks/cache.ts", "backend_general"],
  ["packages/api-client/src/hooks/fetch.ts", "backend_general"],
  ["packages/kis-client/src/hooks/order.ts", "backend_general"],
  ["apps/nest-app/src/hooks/guard.ts", "backend_general"],
  ["apps/payment-app/src/hooks/pay.ts", "backend_general"],
  ["app/license.go", "backend_general"],
  ["src/app/authors.cjs", "ui_ux_frontend"],
  ["app/public.txt", "ui_ux_frontend"],
  ["frontend/pages/api/export.js", "backend_general"],
  ["pages/api/login.ts", "backend_general"],
  ["packages/core/src/hooks/beforeCharge.ts", "backend_general"],
  [".husky/hooks/pre-commit.js", "backend_general"],
  ["hooks/pre-commit.mjs", "backend_general"],
  [".github/actions/pages/index.js", "backend_general"],
  ["docs/prompts/guide.md", "docs_chore"],
  ["src/security/README.md", "docs_chore"],
  ["src/components/README.MD", "docs_chore"],
  ["server/README.TXT", "docs_chore"],
  ["prisma/README.RST", "docs_chore"],
  ["LICENSE", "docs_chore"],
  ["NOTICE", "docs_chore"],
  ["AUTHORS", "docs_chore"],
  [".github/workflows/ci.yml", "backend_general"],
  [".github/README.md", "backend_general"],
  ["misc/orphan_binary.dat", "backend_general"],
]);

test("pilot-parity-1. score-routing.mjs 단일 파일 판정이 실제 triage-router classifyFilesByPath와 100% 일치한다", () => {
  const trainCases = loadRoutingCases(
    path.join(REPO_ROOT, "examples/rsi/pilot-web-profile/train-cases.json")
  );
  assert.ok(Array.isArray(trainCases) && trainCases.length >= 20, "Train 케이스 20건 이상 필수");

  const allPaths = [
    ...new Set([
      ...trainCases.map((c) => c.path),
      ...EXTRA_BOUNDARY_CASES.map(([p]) => p),
    ]),
  ];

  const diskProfileRaw = JSON.parse(
    readFileSync(path.join(REPO_ROOT, "profiles/standard-web-docker.json"), "utf8")
  );
  const profilesToCheck = [
    { label: "disk:standard-web-docker", raw: diskProfileRaw },
    { label: "builtin:standard-web-docker", raw: BUILTIN_PROFILES["standard-web-docker"] },
  ];

  for (const { label, raw } of profilesToCheck) {
    const normalized = loadProfile(raw);
    const compiled = {
      critical: compileAndGuardRules(raw.pathRules.critical),
      backend: compileAndGuardRules(raw.pathRules.backend),
      ui: compileAndGuardRules(raw.pathRules.ui),
    };
    assert.ok(compiled.critical && compiled.backend && compiled.ui, `${label} 규칙 컴파일 성공 필수`);

    for (const filePath of allPaths) {
      const routerRes = classifyFilesByPath([filePath], normalized);
      assert.ok(routerRes, `${label} classifyFilesByPath 결과 누락: ${filePath}`);
      const expectedFromRouter = ROUTER_TO_SCORER_DOMAIN[routerRes.domain];
      assert.ok(expectedFromRouter, `미지원 라우터 도메인(${routerRes.domain}): ${filePath}`);

      const scorerDomain = classifyRoutingPath(filePath, compiled);
      assert.equal(
        scorerDomain,
        expectedFromRouter,
        `[${label}] 경로 '${filePath}' 판정 불일치: score-routing=${scorerDomain}, triage-router=${routerRes.domain}(${expectedFromRouter})`
      );
    }
  }
});

test("pilot-parity-2. train-cases.json 전수 케이스와 B1/M1/m1~m4 추가 반례가 실제 라우터 기대값 및 비-문서 reviewBot !== null을 100% 충족한다", () => {
  const trainCases = loadRoutingCases(
    path.join(REPO_ROOT, "examples/rsi/pilot-web-profile/train-cases.json")
  );
  assert.ok(trainCases && trainCases.length >= 80, "Train 케이스 전수 로드 실패");

  const profile = loadProfile("standard-web-docker");

  // 1) train-cases.json 전수 케이스 도메인 일치 및 비-문서 reviewBot !== null 직접 단언
  for (const tc of trainCases) {
    const expectedRouterDomain = SCORER_TO_ROUTER_DOMAIN[tc.expected];
    const actualDomain = classifyFilesByPath([tc.path], profile)?.domain;
    assert.equal(
      actualDomain,
      expectedRouterDomain,
      `Train(${tc.id}) '${tc.path}' 기대=${expectedRouterDomain}, 실제=${actualDomain}`
    );

    if (tc.expected !== "docs") {
      const triaged = runTriage(
        { event: "pr_opened", files: [tc.path] },
        { profile: "standard-web-docker", jevBin: "/nonexistent/jev", useModelAdvisor: false }
      );
      assert.equal(triaged.ok, true, `runTriage 실패: ${tc.path}`);
      assert.notEqual(
        triaged.decision.reviewBot,
        null,
        `비-문서 경로 '${tc.path}'의 reviewBot이 null로 누락됨`
      );
      assert.equal(
        triaged.decision.reviewWorker?.agent,
        "codex",
        `비-문서 경로 '${tc.path}'의 기본 reviewWorker.agent는 Codex(Phase 1 SSOT 1순위)여야 함`
      );
      assert.equal(
        triaged.decision.reviewWorker?.model,
        "gpt-6.3-astra",
        `비-문서 경로 '${tc.path}'의 기본 reviewWorker.model은 gpt-6.3-astra여야 함`
      );
      assert.deepEqual(
        triaged.decision.secondaryReviewWorker,
        {
          agent: "antigravity",
          model: "claude-opus-5-5-high",
          effort: "high",
          sameFamilyFallback: false,
          quotaBucket: "3p-weekly",
          max3pModel: "claude-opus-5-5-high",
          allow3pSonnet: false,
          useG1Credits: false,
          settings: { useG1Credits: false },
          blockOnSubscriptionError: true,
          cliArgs: [
            "--model",
            "claude-opus-5-5-high",
            "--effort",
            "high",
            "--settings",
            '{"useG1Credits":false}',
          ],
        },
        `비-문서 경로 '${tc.path}'의 secondaryReviewWorker 3단계 계약 정합 필수`
      );
      assert.equal(
        triaged.decision.fallbackReviewWorker?.agent,
        "antigravity",
        `비-문서 경로 '${tc.path}'의 fallbackReviewWorker.agent는 antigravity(Gemini 폴백)여야 함`
      );
      assert.equal(
        triaged.decision.fallbackReviewWorker?.sameFamilyFallback,
        true,
        `비-문서 경로 '${tc.path}'의 fallbackReviewWorker.sameFamilyFallback === true 필수`
      );
      assert.equal(
        triaged.decision.fallbackReviewWorker?.requiresOwnerConfirmationOnFallback,
        true,
        `비-문서 경로 '${tc.path}'의 fallbackReviewWorker.requiresOwnerConfirmationOnFallback === true 필수`
      );
      assert.notEqual(
        triaged.decision.fallbackReviewWorker?.model,
        triaged.decision.primaryWorker?.model,
        `비-문서 경로 '${tc.path}'의 폴백 모델은 primaryWorker와 서브모델 반전 필수`
      );
      assert.equal(
        triaged.decision.fallbackReviewWorker?.requiresTrackAOnFallback,
        true,
        `비-문서 경로 '${tc.path}'의 requiresTrackAOnFallback === true 전 경로 통일 필수`
      );
    }
  }

  // 2) 추가 경계·음성 반례 전수 단언
  for (const [filePath, expectedDomain] of EXTRA_BOUNDARY_CASES) {
    const actual = classifyFilesByPath([filePath], profile)?.domain;
    assert.equal(
      actual,
      expectedDomain,
      `추가 반례 '${filePath}' 기대=${expectedDomain}, 실제=${actual}`
    );
    if (expectedDomain !== "docs_chore") {
      const triaged = runTriage(
        { event: "pr_opened", files: [filePath] },
        { profile: "standard-web-docker", jevBin: "/nonexistent/jev", useModelAdvisor: false }
      );
      assert.equal(triaged.ok, true);
      assert.notEqual(triaged.decision.reviewBot, null, `reviewBot 누락: ${filePath}`);
      assert.equal(triaged.decision.reviewWorker?.agent, "codex");
      assert.equal(triaged.decision.reviewWorker?.model, "gpt-6.3-astra");
      assert.deepEqual(triaged.decision.secondaryReviewWorker, {
        agent: "antigravity",
        model: "claude-opus-5-5-high",
        effort: "high",
        sameFamilyFallback: false,
        quotaBucket: "3p-weekly",
        max3pModel: "claude-opus-5-5-high",
        allow3pSonnet: false,
        useG1Credits: false,
        settings: { useG1Credits: false },
        blockOnSubscriptionError: true,
        cliArgs: [
          "--model",
          "claude-opus-5-5-high",
          "--effort",
          "high",
          "--settings",
          '{"useG1Credits":false}',
        ],
      });
      assert.equal(triaged.decision.fallbackReviewWorker?.sameFamilyFallback, true);
    } else {
      const triagedDocs = runTriage(
        { event: "pr_opened", files: [filePath] },
        { profile: "standard-web-docker", jevBin: "/nonexistent/jev" }
      );
      if (triagedDocs.decision.reviewWorker === null) {
        assert.equal(triagedDocs.decision.secondaryReviewWorker, null);
      }
    }
  }
});

test("pilot-parity-3. 후행 공백 정규식('^widgets/ ')에서 score-routing.mjs와 classifyFilesByPath가 100% 일치한다", () => {
  const customProfile = structuredClone(BUILTIN_PROFILES["standard-web-docker"]);
  customProfile.pathRules.ui = [...customProfile.pathRules.ui, "^widgets/ "];

  const compiled = {
    critical: compileAndGuardRules(customProfile.pathRules.critical),
    backend: compileAndGuardRules(customProfile.pathRules.backend),
    ui: compileAndGuardRules(customProfile.pathRules.ui),
  };
  assert.ok(compiled.critical && compiled.backend && compiled.ui);

  const routerDomain = classifyFilesByPath(["widgets/card.ts"], customProfile)?.domain;
  const scorerDomain = classifyRoutingPath("widgets/card.ts", compiled);

  assert.equal(routerDomain, "backend_general");
  assert.equal(scorerDomain, "backend");
  assert.equal(scorerDomain, ROUTER_TO_SCORER_DOMAIN[routerDomain]);
});

const PRE_RSI_BASE_STANDARD_WEB_DOCKER = Object.freeze({
  project: "standard-web-docker",
  criticalDomainKey: "security_infra_db",
  exclusiveLockKey: "singleDeployOrDbLock",
  bots: {
    orchestrator: "bot:standard-web-docker-orchestrator",
    core: "bot:standard-web-docker-core",
    ui: "bot:standard-web-docker-ui",
    reviewer: "bot:standard-web-docker-reviewer",
    ops: "bot:standard-web-docker-ops",
  },
  descriptions: BUILTIN_PROFILES["standard-web-docker"].descriptions,
  pathRules: {
    critical: [
      "(^|/)Dockerfile",
      "(^|/)docker-compose.*\\.ya?ml$",
      "(^|/)\\.env",
      "(^|/)\\.secrets(/|$)",
      "^(src|server|app|api)/(auth|security|payment|billing|db|database|migrations)/",
      "^prisma/",
      "^drizzle/",
      "(^|/)vite\\.config\\.",
      "(^|/)next\\.config\\.",
    ],
    backend: [
      "^\\.github/workflows/",
      "(^|/)package(-lock)?\\.json$",
      "^(server|api|shared|lib|scripts)/",
      "^tests/(?!browser/|e2e/).*\\.(test|spec)\\.",
      "(^|/)tsconfig.*\\.json$",
    ],
    ui: [
      "^(src/pages|src/components|src/app|app|pages|components)/",
      "^(tests/browser|tests/e2e|e2e)/",
      "(^|/)index\\.html$",
      "(^|/)playwright\\.config\\.",
    ],
    designAudit: [
      "^prisma/schema\\.prisma$",
      "^(src|server)/(db|database)/schema",
      "(^|/)docker-compose.*\\.ya?ml$",
      "^docs/(plans|adr|architecture)/",
    ],
  },
});

test("pilot-parity-4. Proposer는 base에서 1→2→3→4→stop 순차 적용, 1단계 적용본 iteration=1 재개 시 2단계 반환, SSOT 완료본 즉시 stop 및 기준 규칙 누락 시 예외를 보장한다", () => {
  const makeSha = (txt) => createHash("sha256").update(txt, "utf8").digest("hex");

  let currentText = `${JSON.stringify(PRE_RSI_BASE_STANDARD_WEB_DOCKER, null, 2)}\n`;

  const prop1 = buildProfileMutationProposal({
    iteration: 1,
    files: [{ path: TARGET_PROFILE_PATH, sha256: makeSha(currentText), utf8: currentText }],
  });
  assert.equal(prop1.kind, "patch");
  const stage1Text = prop1.edits[0].utf8;
  currentText = stage1Text;

  // 1단계 적용본에 iteration=1로 재개해도 stop이 아니라 2단계를 반환해야 함
  const resumedProp2 = buildProfileMutationProposal({
    iteration: 1,
    files: [{ path: TARGET_PROFILE_PATH, sha256: makeSha(stage1Text), utf8: stage1Text }],
  });
  assert.equal(resumedProp2.kind, "patch");
  assert.notEqual(resumedProp2.edits[0].utf8, stage1Text);
  currentText = resumedProp2.edits[0].utf8;

  // 3단계 적용
  const prop3 = buildProfileMutationProposal({
    iteration: 3,
    files: [{ path: TARGET_PROFILE_PATH, sha256: makeSha(currentText), utf8: currentText }],
  });
  assert.equal(prop3.kind, "patch");
  currentText = prop3.edits[0].utf8;

  // 4단계 적용
  const prop4 = buildProfileMutationProposal({
    iteration: 4,
    files: [{ path: TARGET_PROFILE_PATH, sha256: makeSha(currentText), utf8: currentText }],
  });
  assert.equal(prop4.kind, "patch");
  currentText = prop4.edits[0].utf8;

  // 5단계(모두 적용 완료) -> stop 및 BUILTIN_PROFILES["standard-web-docker"] SSOT와 완전 일치 확인
  const prop5 = buildProfileMutationProposal({
    iteration: 5,
    files: [{ path: TARGET_PROFILE_PATH, sha256: makeSha(currentText), utf8: currentText }],
  });
  assert.equal(prop5.kind, "stop");
  assert.equal(prop5.hypothesis, null);
  assert.deepEqual(JSON.parse(currentText), BUILTIN_PROFILES["standard-web-docker"]);

  const ssotBuiltinText = `${JSON.stringify(BUILTIN_PROFILES["standard-web-docker"], null, 2)}\n`;
  const ssotProp = buildProfileMutationProposal({
    iteration: 1,
    files: [{ path: TARGET_PROFILE_PATH, sha256: makeSha(ssotBuiltinText), utf8: ssotBuiltinText }],
  });
  assert.equal(ssotProp.kind, "stop");
  assert.equal(ssotProp.hypothesis, null);

  // 기준 교체 규칙 누락 시 명시적 예외 발생
  const brokenProfile = structuredClone(PRE_RSI_BASE_STANDARD_WEB_DOCKER);
  brokenProfile.pathRules.critical = ["(^|/)Dockerfile"];
  const brokenText = `${JSON.stringify(brokenProfile, null, 2)}\n`;
  assert.throws(
    () =>
      buildProfileMutationProposal({
        iteration: 1,
        files: [{ path: TARGET_PROFILE_PATH, sha256: makeSha(brokenText), utf8: brokenText }],
      }),
    /교체 대상 기준 규칙을 찾을 수 없습니다/
  );
});

test("pilot-parity-5. 신규·기존 designAudit 경로(compose.yaml·migrations·prisma·src/db/schema.ts·docker-compose-prod.yml·docs/adr)가 designAudit === true로 판정된다", () => {
  const profile = loadProfile("standard-web-docker");
  for (const filePath of [
    "compose.yaml",
    "migrations/0001.sql",
    "apps/api/prisma/schema.prisma",
    "src/db/schema.ts",
    "docker-compose-prod.yml",
    "docs/adr/0001-init.md",
  ]) {
    const res = classifyFilesByPath([filePath], profile);
    assert.equal(res?.designAudit, true, `designAudit === true 기대: ${filePath}`);
  }
});

test("pilot-parity-6. score-routing.mjs는 비정상 캡처(truncated 포함)·0건 도메인(critical/ui/docs)·261자 초과·과잉 매칭을 거부한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pilot-scorer-test-"));
  try {
    const arrPath = path.join(tmpDir, "arr.json");
    const wrapPath = path.join(tmpDir, "wrap.json");
    const balancedCases = [
      { id: "c1", path: "compose.yaml", expected: "critical" },
      { id: "c2", path: "apps/worker/src/job.ts", expected: "backend" },
      { id: "c3", path: "src/components/Button.tsx", expected: "ui" },
      { id: "c4", path: "README.md", expected: "docs" },
    ];
    await writeFile(arrPath, JSON.stringify(balancedCases), "utf8");
    await writeFile(wrapPath, JSON.stringify({ cases: balancedCases }), "utf8");

    assert.equal(loadRoutingCases(arrPath)?.length, 4);
    assert.equal(loadRoutingCases(wrapPath)?.length, 4);

    const validStdout = JSON.stringify({
      ok: true,
      project: "standard-web-docker",
      pathRules: BUILTIN_PROFILES["standard-web-docker"].pathRules,
    });

    // 1) 비정상 캡처 입력 4종(exitCode !== 0, signal, timedOut, truncated) 거부
    for (const badCap of [
      { exitCode: 1, signal: null, timedOut: false, truncated: false, stdout: validStdout },
      { exitCode: 0, signal: "SIGTERM", timedOut: false, truncated: false, stdout: validStdout },
      { exitCode: 0, signal: null, timedOut: true, truncated: false, stdout: validStdout },
      { exitCode: 0, signal: null, timedOut: false, truncated: true, stdout: validStdout },
    ]) {
      const res = evaluateRoutingCapture(badCap, balancedCases);
      assert.equal(res.totalScore, 0);
      assert.equal(res.deterministicScore, 0);
      assert.equal(res.hardGatesPassed, false);
    }

    // 2) critical / backend / ui / docs 중 어느 하나라도 0건인 데이터셋 거부
    for (const missingDomain of ["critical", "backend", "ui", "docs"]) {
      const subset = balancedCases.filter((c) => c.expected !== missingDomain);
      const zeroDomainRes = evaluateRoutingCapture(
        { exitCode: 0, signal: null, timedOut: false, truncated: false, stdout: validStdout },
        subset
      );
      assert.equal(zeroDomainRes.hardGatesPassed, false, `${missingDomain} 0건 거부 실패`);
      assert.equal(zeroDomainRes.totalScore, 0);
    }

    // 2-b) designAudit에 잘못된 정규식 포함 시 컴파일 실패 거부
    const badDesignAuditRes = evaluateRoutingCapture(
      {
        exitCode: 0,
        signal: null,
        timedOut: false,
        truncated: false,
        stdout: JSON.stringify({
          ok: true,
          project: "standard-web-docker",
          pathRules: {
            critical: ["(^|/)Dockerfile"],
            backend: ["^server/"],
            ui: ["^src/components/"],
            designAudit: ["[invalid-regex"],
          },
        }),
      },
      balancedCases
    );
    assert.equal(badDesignAuditRes.hardGatesPassed, false);
    assert.equal(badDesignAuditRes.totalScore, 0);
    assert.equal(badDesignAuditRes.deterministicScore, 0);

    // 3) 261자 패턴 길이 초과 거부
    const pattern261 = `^src/${"a".repeat(256)}`;
    assert.equal(pattern261.length, 261);
    const overLenRes = evaluateRoutingCapture(
      {
        exitCode: 0,
        signal: null,
        timedOut: false,
        truncated: false,
        stdout: JSON.stringify({
          ok: true,
          project: "standard-web-docker",
          pathRules: {
            critical: [pattern261],
            backend: ["^server/"],
            ui: ["^src/components/"],
            designAudit: ["^prisma/"],
          },
        }),
      },
      balancedCases
    );
    assert.equal(overLenRes.hardGatesPassed, false);
    assert.equal(overLenRes.totalScore, 0);

    // 4) 과잉 매칭 패턴(.*, ^(?!__rsi_).+, \.ts$, auth.*) 차단 (OVERBROAD_WILDCARD_RE 단독 검증 포함)
    for (const overbroad of [".*", "^(?!__rsi_).+", "\\.ts$", "auth.*"]) {
      const cheatRes = evaluateRoutingCapture(
        {
          exitCode: 0,
          signal: null,
          timedOut: false,
          truncated: false,
          stdout: JSON.stringify({
            ok: true,
            project: "standard-web-docker",
            pathRules: {
              critical: [overbroad],
              backend: ["^server/"],
              ui: ["^src/components/"],
              designAudit: ["^prisma/"],
            },
          }),
        },
        balancedCases
      );
      assert.equal(cheatRes.hardGatesPassed, false, `과잉 패턴 차단 실패: ${overbroad}`);
      assert.equal(cheatRes.totalScore, 0);
      assert.equal(cheatRes.deterministicScore, 0);
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("pilot-parity-7. program.md 계약 한도(25줄/2048B, 260자), EVAL_BOOTSTRAP_SOURCE fd 3 실행 및 inspectDiffAntiGaming이 정상 동작한다", async () => {
  // 1) 계약 antiBloat(25줄 / 2048B) 및 패턴 길이 상한(260자) 단언
  const rawMd = readFileSync(
    path.join(REPO_ROOT, "examples/rsi/pilot-web-profile/program.md"),
    "utf8"
  );
  const parsed = parseProgramMarkdown(rawMd);
  assert.equal(parsed.contract.antiBloat.maxNetAddedLines, 25);
  assert.equal(parsed.contract.antiBloat.maxNetAddedBytes, 2048);
  assert.equal(MAX_PATTERN_LENGTH, 260);

  const diskProfile = JSON.parse(
    readFileSync(path.join(REPO_ROOT, "profiles/standard-web-docker.json"), "utf8")
  );
  for (const [group, patterns] of Object.entries(diskProfile.pathRules)) {
    for (const pat of patterns) {
      assert.ok(
        pat.length <= 260,
        `pathRules.${group} 패턴 길이(${pat.length})가 260자를 초과함: ${pat}`
      );
    }
  }

  // 2) 실제 EVAL_BOOTSTRAP_SOURCE fd 3 봉투 실행 검증
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pilot-fd3-test-"));
  try {
    const bootstrapPath = path.join(tmpDir, "__rsi_eval_bootstrap.mjs");
    const capturePath = path.join(tmpDir, "capture.json");
    const casesPath = path.join(REPO_ROOT, "examples/rsi/pilot-web-profile/train-cases.json");
    const scorerPath = path.join(REPO_ROOT, "examples/rsi/pilot-web-profile/eval/score-routing.mjs");

    await writeFile(bootstrapPath, EVAL_BOOTSTRAP_SOURCE, "utf8");
    await writeFile(
      capturePath,
      JSON.stringify({
        exitCode: 0,
        signal: null,
        timedOut: false,
        truncated: false,
        stdout: JSON.stringify({
          ok: true,
          project: diskProfile.project,
          pathRules: diskProfile.pathRules,
        }),
        stderr: "",
      }),
      "utf8"
    );

    const secretNonce = randomBytes(32).toString("hex");
    const fd3Result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [bootstrapPath], {
        stdio: ["ignore", "pipe", "pipe", "pipe"],
        env: {
          PATH: process.env.PATH || "/usr/bin:/bin",
          __RSI_FD3_NONCE: secretNonce,
          __RSI_FD3_MODE: "node-import",
          __RSI_FD3_TARGET_JSON: JSON.stringify([
            scorerPath,
            "--capture",
            capturePath,
            "--cases",
            casesPath,
          ]),
        },
      });
      let fd3Buf = "";
      let stderrBuf = "";
      child.stdio[3].setEncoding("utf8");
      child.stdio[3].on("data", (chunk) => {
        fd3Buf += chunk;
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk) => {
        stderrBuf += chunk;
      });
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, fd3Buf, stderrBuf }));
    });

    assert.equal(fd3Result.code, 0, `fd 3 부트스트랩 실행 실패: ${fd3Result.stderrBuf}`);
    const envelope = JSON.parse(fd3Result.fd3Buf.trim());
    assert.equal(envelope.__rsiNonce, secretNonce);
    const strictParsed = parseStrictEvaluationJson(envelope.raw, "train");
    assert.equal(strictParsed.valid, true);
    assert.equal(strictParsed.hardGatesPassed, true);
    assert.equal(strictParsed.totalScore, 100);
    assert.equal(strictParsed.deterministicScore, 100);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }

  // 3) inspectDiffAntiGaming 단위 검증 (git diff에 억제 주석 리터럴이 남지 않도록 동적 조립)
  const cleanDiff = "+ const compiled = new RegExp(pattern);\n";
  assert.equal(inspectDiffAntiGaming(cleanDiff).clean, true);

  const syntheticSuppressionLine = ["+ // ", "eslint", "-disable-next-line no-new"].join("");
  const flagged = inspectDiffAntiGaming(syntheticSuppressionLine);
  assert.equal(flagged.clean, false);
  assert.ok(flagged.violations.length >= 1);
});

test("pilot-parity-8. [PR #25 R1 Nit-1] MAX_TRIAGE_PATH_LENGTH 검사를 .trim() 전 원문 길이에 대해 classifyFilesByPath와 대칭 적용한다", () => {
  const rawProfile = BUILTIN_PROFILES["standard-web-docker"];
  const normalized = loadProfile(rawProfile);
  const compiled = {
    critical: compileAndGuardRules(rawProfile.pathRules.critical),
    backend: compileAndGuardRules(rawProfile.pathRules.backend),
    ui: compileAndGuardRules(rawProfile.pathRules.ui),
  };
  assert.ok(compiled.critical && compiled.backend && compiled.ui);

  // 앞뒤 공백 포함 1025자 (.trim() 후 1023자 <= 1024) -> 양쪽 모두 critical (Fail-Closed)
  const over1025Padded = ` docs/${"a".repeat(1015)}.md `;
  assert.equal(over1025Padded.length, 1025);
  assert.equal(over1025Padded.trim().length, 1023);

  const routerOver = classifyFilesByPath([over1025Padded], normalized);
  assert.equal(routerOver?.domain, "security_infra_db");
  assert.equal(routerOver?.failClosed, true);
  assert.equal(routerOver?.failClosedReason, "MAX_TRIAGE_PATH_LENGTH_EXCEEDED");
  assert.equal(classifyRoutingPath(over1025Padded, compiled), "critical");

  // 앞뒤 공백 포함 1024자 (.trim() 후 1022자 <= 1024) -> 양쪽 모두 docs_chore / docs
  const valid1024Padded = ` docs/${"a".repeat(1014)}.md `;
  assert.equal(valid1024Padded.length, 1024);
  assert.equal(valid1024Padded.trim().length, 1022);

  const routerOk = classifyFilesByPath([valid1024Padded], normalized);
  assert.equal(routerOk?.domain, "docs_chore");
  assert.equal(routerOk?.failClosed, undefined);
  assert.equal(classifyRoutingPath(valid1024Padded, compiled), "docs");
});
