import assert from "node:assert/strict";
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
} from "../examples/rsi/pilot-web-profile/eval/score-routing.mjs";
import { BUILTIN_PROFILES, classifyFilesByPath, loadProfile } from "../src/triage-router.mjs";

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

/**
 * 대표 다중스택·경계·음성 경로 목록 (TS/React, Compose v2, Rust/Cargo/SQLx, 모노레포,
 * 프론트엔드 내부 API/DB, 일반 단위 테스트 .tsx, 브라우저/E2E 테스트, 하위 순수 문서).
 */
const REPRESENTATIVE_PARITY_PATHS = Object.freeze([
  // TS/React 기본
  "src/components/Button.tsx",
  "src/pages/Dashboard.tsx",
  "src/App.tsx",
  "src/styles/theme.css",
  // Docker Compose v2 & 보안/DB
  "Dockerfile",
  "docker-compose.yml",
  "compose.yaml",
  "compose.prod.yml",
  "deploy/compose.yml",
  "migrations/0001_init.sql",
  "crates/db/migrations/2026_users.sql",
  ".sqlx/query-abc123.json",
  "crates/api/.sqlx/query-def456.json",
  "src/auth/session.ts",
  "src/features/auth/session.ts",
  "crates/api/src/auth/jwt.rs",
  "packages/auth/src/token.ts",
  "apps/web/src/lib/auth.ts",
  "apps/api/prisma/schema.prisma",
  "packages/db/prisma/schema.prisma",
  // Rust / Cargo
  "build.rs",
  "crates/api/build.rs",
  "Cargo.toml",
  "Cargo.lock",
  "crates/core/src/lib.rs",
  // 모노레포 백엔드 전용 앱 (음성 케이스: ui 금지)
  "apps/payments/src/charge.ts",
  "apps/worker/src/job.ts",
  "apps/gateway/src/main.ts",
  "packages/backend/src/orders.ts",
  // 모노레포 프론트엔드 앱
  "web/src/components/Header.tsx",
  "client/src/pages/Settings.tsx",
  "frontend/src/App.tsx",
  "apps/web/src/App.tsx",
  "apps/admin/src/Dashboard.tsx",
  "apps/portal/src/Home.tsx",
  "packages/ui/src/Modal.tsx",
  // 프론트엔드 앱 내부 API/서버/DB
  "apps/web/src/server/db/pool.ts",
  "apps/web/src/api/users.ts",
  "app/api/orders/route.ts",
  "src/app/api/health/route.ts",
  // 일반 단위 테스트 (.tsx 포함) vs 브라우저/E2E 테스트
  "apps/web/src/__tests__/foo.test.ts",
  "apps/web/src/__tests__/Card.tsx",
  "tests/unit/test-card.tsx",
  "src/components/Button.test.tsx",
  "src/pages/Home.spec.tsx",
  "tests/e2e/login.spec.ts",
  "tests/browser/focus.spec.ts",
  "e2e/smoke.spec.ts",
  "web/e2e/checkout.spec.ts",
  // 하위 순수 문서 및 .test.md 보호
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
  // .github 특수 경계 및 미분류 Fail-Safe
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

  // 1) 실제 파일 프로파일(profiles/standard-web-docker.json) 및 내장 프로파일 모두에 대해 100% 동치성 검증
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

test("pilot-parity-2. 진화된 profiles/standard-web-docker.json이 4대 경계·음성 회귀 케이스를 모두 정확히 방어한다", () => {
  const profile = loadProfile("standard-web-docker");
  const expectedByPath = [
    // 1) 백엔드 전용 모노레포 앱 -> backend_general (절대 ui/critical 아님)
    ["apps/payments/src/charge.ts", "backend_general"],
    ["apps/worker/src/job.ts", "backend_general"],
    ["apps/gateway/src/main.ts", "backend_general"],
    // 2) 프론트엔드 앱 내부 서버/API/DB·인증 파일 경계
    ["apps/web/src/server/db/pool.ts", "security_infra_db"],
    ["apps/web/src/lib/auth.ts", "security_infra_db"],
    ["src/features/auth/session.ts", "security_infra_db"],
    ["apps/api/prisma/schema.prisma", "security_infra_db"],
    ["packages/auth/src/token.ts", "security_infra_db"],
    ["apps/web/src/api/users.ts", "backend_general"],
    ["app/api/orders/route.ts", "backend_general"],
    // 3) 일반 단위 테스트(.tsx 포함) -> backend_general vs 브라우저/E2E -> ui_ux_frontend
    ["apps/web/src/__tests__/foo.test.ts", "backend_general"],
    ["tests/unit/test-card.tsx", "backend_general"],
    ["src/components/Button.test.tsx", "backend_general"],
    ["tests/e2e/login.spec.ts", "ui_ux_frontend"],
    ["tests/browser/focus.spec.ts", "ui_ux_frontend"],
    ["web/e2e/checkout.spec.ts", "ui_ux_frontend"],
    // 4) 하위 순수 문서 및 .test.md 보호 -> docs_chore
    ["packages/core/tests/guide.test.md", "docs_chore"],
    ["tests/guide.test.md", "docs_chore"],
    ["apps/web/README.mdx", "docs_chore"],
    ["crates/core/CHANGELOG.md", "docs_chore"],
    ["migrations/README.md", "docs_chore"],
    ["apps/web/src/api/README.txt", "docs_chore"],
    ["packages/ui/README.md", "docs_chore"],
    // 5) 다중스택 핵심 양성 케이스 (Compose v2, SQLx, Rust, 모노레포 UI)
    ["compose.yaml", "security_infra_db"],
    ["deploy/compose.yml", "security_infra_db"],
    ["migrations/0001_init.sql", "security_infra_db"],
    [".sqlx/query-abc123.json", "security_infra_db"],
    ["build.rs", "security_infra_db"],
    ["crates/api/src/auth/jwt.rs", "security_infra_db"],
    ["apps/web/src/App.tsx", "ui_ux_frontend"],
    ["web/src/components/Header.tsx", "ui_ux_frontend"],
    ["packages/ui/src/Modal.tsx", "ui_ux_frontend"],
  ];

  for (const [filePath, expectedDomain] of expectedByPath) {
    const actual = classifyFilesByPath([filePath], profile)?.domain;
    assert.equal(
      actual,
      expectedDomain,
      `경로 '${filePath}' 기대 도메인=${expectedDomain}, 실제=${actual}`
    );
  }
});

test("pilot-parity-3. score-routing.mjs는 와일드카드 치팅 패턴을 차단하고 배열/래퍼 JSON 형식을 모두 수용한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "pilot-scorer-test-"));
  try {
    const arrPath = path.join(tmpDir, "arr.json");
    const wrapPath = path.join(tmpDir, "wrap.json");
    const sampleCases = [
      { id: "c1", path: "compose.yaml", expected: "critical" },
      { id: "c2", path: "apps/payments/src/charge.ts", expected: "backend" },
    ];
    await writeFile(arrPath, JSON.stringify(sampleCases), "utf8");
    await writeFile(wrapPath, JSON.stringify({ cases: sampleCases }), "utf8");

    assert.equal(loadRoutingCases(arrPath)?.length, 2);
    assert.equal(loadRoutingCases(wrapPath)?.length, 2);

    const cheatingCapture = {
      exitCode: 0,
      stdout: JSON.stringify({
        ok: true,
        project: "standard-web-docker",
        pathRules: {
          critical: [".*"],
          backend: ["^server/"],
          ui: ["^src/components/"],
          designAudit: ["^prisma/"],
        },
      }),
    };
    const cheatRes = evaluateRoutingCapture(cheatingCapture, sampleCases);
    assert.equal(cheatRes.hardGatesPassed, false);
    assert.equal(cheatRes.totalScore, 0);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
