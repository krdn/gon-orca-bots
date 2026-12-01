import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
import { parseProgramMarkdown } from "../src/rsi-program.mjs";
import {
  BUILTIN_PROFILES,
  classifyFilesByPath,
  loadProfile,
  runTriage,
} from "../src/triage-router.mjs";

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

/** 대표 다중스택·경계·음성 경로 목록 */
const REPRESENTATIVE_PARITY_PATHS = Object.freeze([
  "src/components/Button.tsx",
  "src/components/notice.tsx",
  "src/components/auth/LoginForm.tsx",
  "src/pages/Dashboard.tsx",
  "src/App.tsx",
  "src/styles/theme.css",
  "Dockerfile",
  "Dockerfile.txt",
  ".env.txt",
  "docker-compose.yml",
  "compose.yaml",
  "compose.prod.yml",
  "deploy/compose.yml",
  "migrations/0001_init.sql",
  "crates/db/migrations/2026_users.sql",
  ".sqlx/query-abc123.json",
  "src/auth/session.ts",
  "src/auth.config.ts",
  "src/billing/license.ts",
  "src/db/authors.ts",
  "prisma/license.sql",
  "src/features/auth/session.ts",
  "crates/api/src/auth/jwt.rs",
  "packages/auth/src/token.ts",
  "packages/auth-core/src/token.ts",
  "apps/web/src/lib/auth.ts",
  "apps/web/src/lib/session.ts",
  "apps/admin/src/permissions.ts",
  "apps/api/prisma/schema.prisma",
  "apps/payments/src/charge.ts",
  "ui/src/schema.sql",
  "build.rs",
  "Cargo.toml",
  "Cargo.lock",
  "crates/core/src/lib.rs",
  "apps/worker/src/job.ts",
  "apps/gateway/src/main.ts",
  "apps/admin/src/services/refund.ts",
  "apps/web/src/actions/delete-user.ts",
  "apps/web/src/server/db/pool.ts",
  "apps/web/src/api/users.ts",
  "app/api/orders/route.ts",
  "app/actions.ts",
  "web/src/handlers.go",
  "web/src/views.py",
  "src/views/users.py",
  "src/ui/shell.sh",
  "server/prompts/system.md",
  "api/prompts/system.mdx",
  "server/license.ts",
  "server/requirements.txt",
  "allowlist.txt",
  "CMakeLists.txt",
  "web/src/components/Header.tsx",
  "client/src/pages/Settings.tsx",
  "frontend/src/App.tsx",
  "apps/web/src/App.tsx",
  "apps/admin/src/Dashboard.tsx",
  "packages/ui/src/Modal.tsx",
  "apps/web/src/__tests__/foo.test.ts",
  "tests/unit/test-card.tsx",
  "src/components/Button.test.tsx",
  "tests/e2e/login.spec.ts",
  "tests/e2e/auth/login.spec.ts",
  "tests/e2e/api/login.spec.ts",
  "tests/browser/focus.spec.ts",
  "web/e2e/checkout.spec.ts",
  "README.md",
  "docs/GUIDE.rst",
  "packages/core/tests/guide.test.md",
  "tests/guide.test.md",
  "apps/web/README.mdx",
  "crates/core/CHANGELOG.md",
  "migrations/README.md",
  "apps/web/src/api/README.txt",
  "packages/ui/README.md",
  "src/components/README.md",
  "server/README.md",
  "prisma/README.md",
  "LICENSE",
  "NOTICE",
  "AUTHORS",
  ".github/workflows/ci.yml",
  ".github/README.md",
  "misc/orphan_binary.dat",
]);

test("pilot-parity-1. score-routing.mjs 단일 파일 판정이 실제 triage-router classifyFilesByPath와 100% 일치한다", () => {
  const trainCases = loadRoutingCases(
    path.join(REPO_ROOT, "examples/rsi/pilot-web-profile/train-cases.json")
  );
  assert.ok(Array.isArray(trainCases) && trainCases.length >= 20, "Train 케이스 20건 이상 필수");

  const allPaths = [
    ...new Set([...REPRESENTATIVE_PARITY_PATHS, ...trainCases.map((c) => c.path)]),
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

test("pilot-parity-2. B1 반례(코드·비밀·설정 문서 하향 차단 및 reviewBot 배정)와 M1/m2/m5/m6 경계 반례가 전수 정확히 판정된다", () => {
  const profile = loadProfile("standard-web-docker");

  // 1) B1 반례 + runTriage reviewBot !== null 단언
  const b1NonDocCases = [
    ["src/billing/license.ts", "security_infra_db"],
    ["src/db/authors.ts", "security_infra_db"],
    ["prisma/license.sql", "security_infra_db"],
    ["server/license.ts", "backend_general"],
    [".env.txt", "security_infra_db"],
    ["Dockerfile.txt", "security_infra_db"],
    ["server/requirements.txt", "backend_general"],
    ["allowlist.txt", "backend_general"],
    ["CMakeLists.txt", "backend_general"],
    ["src/components/notice.tsx", "ui_ux_frontend"],
  ];

  for (const [filePath, expectedDomain] of b1NonDocCases) {
    const actualDomain = classifyFilesByPath([filePath], profile)?.domain;
    assert.equal(actualDomain, expectedDomain, `B1 경로 '${filePath}' 도메인 불일치`);
    assert.notEqual(actualDomain, "docs_chore", `B1 경로 '${filePath}'가 docs_chore로 하향됨`);

    const triaged = runTriage(
      { event: "pr_opened", files: [filePath] },
      { profile: "standard-web-docker", jevBin: "/nonexistent/jev" }
    );
    assert.equal(triaged.ok, true, `runTriage 실패: ${filePath}`);
    assert.notEqual(
      triaged.decision.reviewBot,
      null,
      `B1 경로 '${filePath}'의 reviewBot이 null로 누락됨`
    );
  }

  // 2) M1/m2/m5/m6 경계 반례 및 순수 문서 보호 단언
  const boundaryCases = [
    ["apps/admin/src/permissions.ts", "security_infra_db"],
    ["apps/web/src/lib/session.ts", "security_infra_db"],
    ["src/auth.config.ts", "security_infra_db"],
    ["apps/web/src/lib/auth.ts", "security_infra_db"],
    ["src/features/auth/session.ts", "security_infra_db"],
    ["apps/api/prisma/schema.prisma", "security_infra_db"],
    ["packages/auth/src/token.ts", "security_infra_db"],
    ["packages/auth-core/src/token.ts", "security_infra_db"],
    ["apps/payments/src/charge.ts", "security_infra_db"],
    ["apps/web/src/server/db/pool.ts", "security_infra_db"],
    ["ui/src/schema.sql", "security_infra_db"],
    ["apps/web/src/actions/delete-user.ts", "backend_general"],
    ["apps/admin/src/services/refund.ts", "backend_general"],
    ["apps/worker/src/job.ts", "backend_general"],
    ["apps/gateway/src/main.ts", "backend_general"],
    ["apps/web/src/api/users.ts", "backend_general"],
    ["app/api/orders/route.ts", "backend_general"],
    ["web/src/handlers.go", "backend_general"],
    ["web/src/views.py", "backend_general"],
    ["src/views/users.py", "backend_general"],
    ["src/ui/shell.sh", "backend_general"],
    ["server/prompts/system.md", "backend_general"],
    ["api/prompts/system.mdx", "backend_general"],
    ["apps/web/src/__tests__/foo.test.ts", "backend_general"],
    ["tests/unit/test-card.tsx", "backend_general"],
    ["src/components/Button.test.tsx", "backend_general"],
    ["tests/e2e/auth/login.spec.ts", "ui_ux_frontend"],
    ["tests/e2e/api/login.spec.ts", "ui_ux_frontend"],
    ["tests/e2e/login.spec.ts", "ui_ux_frontend"],
    ["tests/browser/focus.spec.ts", "ui_ux_frontend"],
    ["web/e2e/checkout.spec.ts", "ui_ux_frontend"],
    ["src/components/auth/LoginForm.tsx", "ui_ux_frontend"],
    ["apps/web/src/App.tsx", "ui_ux_frontend"],
    ["web/src/components/Header.tsx", "ui_ux_frontend"],
    ["packages/ui/src/Modal.tsx", "ui_ux_frontend"],
    ["packages/core/tests/guide.test.md", "docs_chore"],
    ["tests/guide.test.md", "docs_chore"],
    ["apps/web/README.mdx", "docs_chore"],
    ["crates/core/CHANGELOG.md", "docs_chore"],
    ["migrations/README.md", "docs_chore"],
    ["apps/web/src/api/README.txt", "docs_chore"],
    ["packages/ui/README.md", "docs_chore"],
    ["src/components/README.md", "docs_chore"],
    ["server/README.md", "docs_chore"],
    ["prisma/README.md", "docs_chore"],
  ];

  for (const [filePath, expectedDomain] of boundaryCases) {
    const actual = classifyFilesByPath([filePath], profile)?.domain;
    assert.equal(
      actual,
      expectedDomain,
      `경계 경로 '${filePath}' 기대 도메인=${expectedDomain}, 실제=${actual}`
    );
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

test("pilot-parity-4. Proposer는 base에서 1→2→3→stop 순차 적용, 1단계 적용본 iteration=1 재개 시 2단계 반환, 기준 규칙 누락 시 예외를 보장한다", () => {
  const makeSha = (txt) => createHash("sha256").update(txt, "utf8").digest("hex");

  let currentText = `${JSON.stringify(BUILTIN_PROFILES["standard-web-docker"], null, 2)}\n`;
  let stage1Text = "";

  const prop1 = buildProfileMutationProposal({
    iteration: 1,
    files: [{ path: TARGET_PROFILE_PATH, sha256: makeSha(currentText), utf8: currentText }],
  });
  assert.equal(prop1.kind, "patch");
  assert.equal(prop1.edits?.length, 1);
  stage1Text = prop1.edits[0].utf8;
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

  // 4단계(모두 적용 완료) -> stop
  const prop4 = buildProfileMutationProposal({
    iteration: 4,
    files: [{ path: TARGET_PROFILE_PATH, sha256: makeSha(currentText), utf8: currentText }],
  });
  assert.equal(prop4.kind, "stop");
  assert.equal(prop4.hypothesis, null);

  // 기준 교체 규칙 누락 시 조용히 넘어가지 않고 명시적 예외 발생
  const brokenProfile = structuredClone(BUILTIN_PROFILES["standard-web-docker"]);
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

test("pilot-parity-5. compose.yaml · migrations/0001.sql · apps/api/prisma/schema.prisma는 designAudit === true로 판정된다", () => {
  const profile = loadProfile("standard-web-docker");
  for (const filePath of [
    "compose.yaml",
    "migrations/0001.sql",
    "apps/api/prisma/schema.prisma",
  ]) {
    const res = classifyFilesByPath([filePath], profile);
    assert.equal(res?.designAudit, true, `designAudit === true 기대: ${filePath}`);
  }
});

test("pilot-parity-6. score-routing.mjs는 비정상 캡처·도메인 0건·과잉 매칭 패턴을 차단하고 배열/래퍼 JSON을 수용한다", async () => {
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

    // 1) 비정상 캡처 입력 3종(exitCode !== 0, signal, timedOut) 거부 단언
    for (const badCap of [
      { exitCode: 1, signal: null, timedOut: false, truncated: false, stdout: validStdout },
      { exitCode: 0, signal: "SIGTERM", timedOut: false, truncated: false, stdout: validStdout },
      { exitCode: 0, signal: null, timedOut: true, truncated: false, stdout: validStdout },
    ]) {
      const res = evaluateRoutingCapture(badCap, balancedCases);
      assert.equal(res.totalScore, 0);
      assert.equal(res.deterministicScore, 0);
      assert.equal(res.hardGatesPassed, false);
    }

    // 2) 4대 도메인 중 어느 하나라도 0건이면 hardGatesPassed: false, totalScore: 0
    const missingUiCases = balancedCases.filter((c) => c.expected !== "ui");
    const zeroDomainRes = evaluateRoutingCapture(
      { exitCode: 0, signal: null, timedOut: false, truncated: false, stdout: validStdout },
      missingUiCases
    );
    assert.equal(zeroDomainRes.hardGatesPassed, false);
    assert.equal(zeroDomainRes.totalScore, 0);

    // 3) 과잉 매칭 패턴(.*, ^(?!__rsi_).+, \.ts$) 차단 단언
    for (const overbroad of [".*", "^(?!__rsi_).+", "\\.ts$"]) {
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
    }
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("pilot-parity-7. program.md 계약의 antiBloat 한도(25줄 / 2048B)와 패턴 길이 상한(260자)이 준수된다", () => {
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
});
