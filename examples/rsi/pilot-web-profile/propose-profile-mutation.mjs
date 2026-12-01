#!/usr/bin/env node
/**
 * 시범 RSI `patch-json` 상태 기반 변이 제안기 (`propose-profile-mutation.mjs`).
 *
 * 설계 원칙:
 * - 현재 `profiles/standard-web-docker.json`의 `pathRules` 상태를 검사해 미적용된 첫 단계(1→2→3→4)를 제안하고
 *   모두 적용 완료 시 `stop`을 반환한다(`iteration=1`로 중간 상태 재개 시에도 다음 미적용 단계를 자동 제안).
 * - 교체 대상 기준 규칙을 찾지 못하면 조용히 넘어가지 않고 명시적 예외를 던진다.
 * - `(^|/)Dockerfile`, `(^|/)\.env`, `(^|/)\.secrets(/|$)` 및 파일 확장자가 명시된 규칙에는 문서 제외 조건을
 *   절대 붙이지 않으며, 디렉터리 접두사 규칙의 `NOT_PURE_DOC`는 `[Pp]rompts/` 예외와 대소문자 호환
 *   순수 문서(`.md`/`.mdx`/`.rst` + 6대 문서 파일명)만 엄격히 제외한다.
 * - 모든 단일 패턴은 260자 이하, 각 단계 diff는 `antiBloat` 원래 한도(25줄 / 2048B) 이내를 유지한다.
 */

import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const TARGET_PROFILE_PATH = "profiles/standard-web-docker.json";

/**
 * 확장자 제한이 없는 디렉터리 접두사 규칙 전용 순수 문서 제외 선행 부정 전방탐색 (194자).
 * - `[Pp]rompts/` 하위 런타임 프롬프트는 제외하지 않는다.
 * - 제외 대상은 `[Pp]rompts/` 외부 `.md`/`.mdx`/`.rst`(대소문자 호환)와 6대 표준 문서 파일명(선택적 `.txt`/`.TXT`)으로 엄격 한정한다.
 */
const NOT_PURE_DOC =
  "^(?!(?!(?:.*/)?[Pp]rompts/).*\\.(?:mdx?|rst|MDX?|RST)$)(?!(?:.*/)?(?:README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing|LICENSE|license|NOTICE|notice|AUTHORS|authors)(?:\\.txt|\\.TXT)?$)";

/**
 * 배열에 중복 없이 신규 패턴을 추가한다.
 * @param {string[]} list
 * @param {string[]} additions
 * @returns {string[]}
 */
function mergeUniquePatterns(list, additions) {
  const seen = new Set(list);
  const out = [...list];
  for (const pat of additions) {
    if (!seen.has(pat)) {
      seen.add(pat);
      out.push(pat);
    }
  }
  return out;
}

/**
 * 기준 규칙(`oldRule`)을 `newRule`로 엄격 교체한다.
 * 이미 `newRule`이 적용된 경우는 유지하되, 둘 다 없으면 즉시 예외를 발생시킨다.
 *
 * @param {string[]} list
 * @param {string} oldRule
 * @param {string} newRule
 * @returns {string[]}
 */
function replaceRequiredRule(list, oldRule, newRule) {
  if (list.includes(newRule)) {
    return [...list];
  }
  const idx = list.indexOf(oldRule);
  if (idx === -1) {
    throw new Error(`교체 대상 기준 규칙을 찾을 수 없습니다: ${oldRule}`);
  }
  const out = [...list];
  out[idx] = newRule;
  return out;
}

// Stage 1: critical 인프라·Compose v2·SQL/Prisma·.sqlx·DB 마이그레이션 + designAudit
const STAGE1_OLD_PRISMA = "^prisma/";
const STAGE1_NEW_PRISMA = `${NOT_PURE_DOC}prisma/`;
const STAGE1_OLD_DRIZZLE = "^drizzle/";
const STAGE1_NEW_DRIZZLE = `${NOT_PURE_DOC}drizzle/`;

const STAGE1_CRITICAL_ADDITIONS = Object.freeze([
  "(^|/)(?:docker-)?compose(?:\\.[^/]+)?\\.ya?ml$",
  "(^|/)migrations/.*\\.sql$",
  "(^|/)\\.sqlx/",
  "\\.prisma$",
  "\\.sql$",
  "(^|/)build\\.rs$",
  `${NOT_PURE_DOC}(?:.*/)?(?:prisma|drizzle)/`,
  "^(?!(?:(?:.*/)?(?:tests/(?:browser|e2e)|__e2e__)|e2e)/)(?!.*\\.(?:e2e|pw)\\.[cm]?[jt]sx?$).*(?:^|/)(?:db|database|migrations)/.*\\.(?:[cm]?[jt]sx?|rs|py|go|json|ya?ml|toml)$",
]);

const STAGE1_DESIGN_AUDIT_ADDITIONS = Object.freeze([
  "(^|/)(?:docker-)?compose(?:\\.[^/]+)?\\.ya?ml$",
  "(^|/)migrations/.*\\.sql$",
  "\\.prisma$",
]);

// Stage 2: critical 보안·인증·세션·권한·결제 경로, 보안 파일명(.tsx 포함) 및 보안 prompts/
const STAGE2_OLD_CRIT_DIR =
  "^(src|server|app|api)/(auth|security|payment|billing|db|database|migrations)/";
const STAGE2_NEW_CRIT_DIR = `${NOT_PURE_DOC}(?:src|server|app|api)/(?:auth|security|payment|billing)/`;

const STAGE2_CRITICAL_ADDITIONS = Object.freeze([
  `${NOT_PURE_DOC}(?:src|server|app|api)/(?:db|database|migrations)/`,
  "^(?!(?:(?:.*/)?(?:tests/(?:browser|e2e)|__e2e__)|e2e)/)(?!(?:.*/)?components/.*\\.(?:[jt]sx|s?css|vue|svelte|astro)$)(?!.*\\.(?:e2e|pw)\\.[cm]?[jt]sx?$)(?:.*/)?(?:auth(?:-[a-z0-9]+)?|security|rbac|permissions|session)/.*\\.(?:[cm]?[jt]sx?|rs|py|go)$",
  "^(?!(?:(?:.*/)?(?:tests/(?:browser|e2e)|__e2e__)|e2e)/)(?!(?:.*/)?components/.*\\.(?:[jt]sx|s?css|vue|svelte|astro)$)(?!.*\\.(?:e2e|pw)\\.[cm]?[jt]sx?$)(?:.*/)?(?:payments?|billing)/.*\\.(?:[cm]?[jt]sx?|rs|py|go)$",
  "^(?:.*/)?(?:auth(?:-[a-z0-9]+)?|security|payments?|billing|rbac|permissions|session|db|database)/.*(?:^|/)[Pp]rompts/.*\\.(?:mdx?|txt|MDX?|TXT)$",
  "^(?!(?:(?:.*/)?(?:tests/(?:browser|e2e)|__e2e__)|e2e)/)(?!.*\\.(?:e2e|pw)\\.[cm]?[jt]sx?$)(?!(?:.*/)?components/).*(?:^|/)(?:auth(?:[-.][a-z0-9]+)?|authentication|session|jwt|permissions|rbac)\\.(?:[cm]?[jt]sx?|rs|py|go)$",
]);

// Stage 3: backend 비-UI 언어·서버 코드·app/ 백엔드·pages/api|app/api·prompts/·단위 테스트(.tsx 포함)
const STAGE3_OLD_BACKEND_DIR = "^(server|api|shared|lib|scripts)/";
const STAGE3_NEW_BACKEND_DIR = `${NOT_PURE_DOC}(?:server|api|shared|lib|scripts)/`;
const STAGE3_OLD_BACKEND_TEST = "^tests/(?!browser/|e2e/).*\\.(test|spec)\\.";
const STAGE3_NEW_BACKEND_TEST =
  "^(?!(?:(?:.*/)?(?:tests/(?:browser|e2e)|__e2e__)|e2e)/)(?!.*\\.(?:e2e|pw)\\.[cm]?[jt]sx?$)(?:(?:.*/)?(?:__tests__|tests)/.*\\.[cm]?[jt]sx?$|.*\\.(?:test|spec)\\.[cm]?[jt]sx?$)";

const STAGE3_BACKEND_ADDITIONS = Object.freeze([
  "(^|/)Cargo\\.(?:toml|lock)$",
  "\\.(?:py|rb|php|go|rs|java|kt|cs|sh)$",
  "\\.server\\.[cm]?[jt]sx?$",
  "(^|/)(?:CMakeLists|requirements(?:-[^/]+)?|allowlist|constraints)\\.txt$",
  "^(?!docs/).*(?:^|/)[Pp]rompts/.*\\.(?:mdx?|txt|MDX?|TXT)$",
  `${NOT_PURE_DOC}app/(?:models|Models|Http|services|controllers|jobs)/`,
  `${NOT_PURE_DOC}app/(?:mail|providers|policies|console|config|keys)/`,
  "^(?!(?:.*/)?tests/(?:browser|e2e)/)(?!(?:.*/)?(?:README|readme|CHANGELOG|changelog|LICENSE|license|NOTICE|notice|AUTHORS|authors)(?:\\.txt|\\.TXT)?$)(?!.*\\.(?:mdx?|rst|MDX?|RST)$)(?:.*/)?(?:pages/api|app/api)/",
  "^(?:(?:apps|packages|services)/[^/]+/)?(?:src/)?(?:server|api|actions|trpc|jobs|workers|grpc)/.*\\.(?:[cm]?[jt]sx?|json|ya?ml)$",
  "^(?!(?:(?:.*/)?(?:tests/(?:browser|e2e)|__e2e__)|e2e)/).*(?:^|/)actions\\.(?:ts|js|mjs)$",
  `${NOT_PURE_DOC}apps/(?:api|server|worker|workers|gateway|payments|billing)/`,
]);

// Stage 4: ui 기본 디렉터리 복원(NOT_PURE_DOC) + 엄격 E2E + 확인된 프론트엔드 네임스페이스·확장자
const STAGE4_OLD_UI_DIR = "^(src/pages|src/components|src/app|app|pages|components)/";
const STAGE4_NEW_UI_DIR = `${NOT_PURE_DOC}(?:src/)?(?:pages|components|app)/`;
const STAGE4_OLD_UI_E2E = "^(tests/browser|tests/e2e|e2e)/";
const STAGE4_NEW_UI_E2E = `${NOT_PURE_DOC}(?:(?:.*/)?(?:tests/(?:browser|e2e)|__e2e__)|e2e)/`;

const STAGE4_UI_ADDITIONS = Object.freeze([
  "\\.(?:e2e|pw)\\.[cm]?[jt]sx?$",
  "^(?:apps|packages)/(?:web|frontend|client|ui|admin|dashboard|portal|storefront|console)/(?:src/)?(?:components|pages|layouts|styles|hooks|widgets)/.*\\.(?:tsx|jsx|ts|js|mjs|css|scss|sass|less|vue|svelte|astro|html)$",
  "^(?:(?:apps|packages)/(?:design-[a-z0-9-]+|[a-z0-9-]+-(?:web|ui|app|client))|web|frontend|client|ui)/(?:src/)?(?:components|pages|layouts|styles|hooks|widgets)/.*\\.(?:tsx|jsx|ts|js|mjs|css|scss|sass|less|vue|svelte|astro|html)$",
  "^(?!\\.)(?!(?:services|backend|server|api|infra|deploy|scripts)/)(?!(?:apps|packages)/(?:api|server|backend|worker|workers|gateway|payments|billing|auth(?:-[^/]+)?)/).*\\.(?:tsx|jsx|css|scss|sass|less|vue|svelte|astro)$",
]);

/**
 * 단계별 상태 기반 점진 변이 가설 목록 (4단계 KEEP + 5회차 stop, 각 단계 25줄/2048B 이내).
 */
export const MUTATION_STAGES = Object.freeze([
  {
    id: "stage1-critical-infra-db-schema",
    hypothesis:
      "Compose v2·SQL/Prisma·.sqlx·build.rs·DB 마이그레이션 규칙을 critical/designAudit에 보강하고 prisma/drizzle 문서 오탐 차단",
    isApplied(profile) {
      const crit = profile.pathRules?.critical || [];
      const audit = profile.pathRules?.designAudit || [];
      return (
        crit.includes(STAGE1_NEW_PRISMA) &&
        crit.includes(STAGE1_NEW_DRIZZLE) &&
        STAGE1_CRITICAL_ADDITIONS.every((r) => crit.includes(r)) &&
        STAGE1_DESIGN_AUDIT_ADDITIONS.every((r) => audit.includes(r))
      );
    },
    apply(profile) {
      const next = structuredClone(profile);
      let crit = replaceRequiredRule(next.pathRules.critical, STAGE1_OLD_PRISMA, STAGE1_NEW_PRISMA);
      crit = replaceRequiredRule(crit, STAGE1_OLD_DRIZZLE, STAGE1_NEW_DRIZZLE);
      next.pathRules.critical = mergeUniquePatterns(crit, STAGE1_CRITICAL_ADDITIONS);
      next.pathRules.designAudit = mergeUniquePatterns(
        next.pathRules.designAudit,
        STAGE1_DESIGN_AUDIT_ADDITIONS
      );
      return next;
    },
  },
  {
    id: "stage2-critical-security-prompts-tsx-session",
    hypothesis:
      "모노레포 보안·인증·세션·권한·결제 경로, .tsx 세션/인증 파일명 및 보안 [Pp]rompts/ 규칙을 critical에 보강(엄격 E2E·UI 컴포넌트 제외)",
    isApplied(profile) {
      const crit = profile.pathRules?.critical || [];
      return (
        crit.includes(STAGE2_NEW_CRIT_DIR) &&
        STAGE2_CRITICAL_ADDITIONS.every((r) => crit.includes(r))
      );
    },
    apply(profile) {
      const next = structuredClone(profile);
      const crit = replaceRequiredRule(
        next.pathRules.critical,
        STAGE2_OLD_CRIT_DIR,
        STAGE2_NEW_CRIT_DIR
      );
      next.pathRules.critical = mergeUniquePatterns(crit, STAGE2_CRITICAL_ADDITIONS);
      return next;
    },
  },
  {
    id: "stage3-backend-nonui-api-prompts-unittests",
    hypothesis:
      "비-UI 언어·.server.*·app/ 백엔드·pages/api|app/api·[Pp]rompts/·비브라우저 단위 테스트(.tsx 포함)를 backend에 선점 배치하고 순수 문서·엄격 E2E 분리",
    isApplied(profile) {
      const backend = profile.pathRules?.backend || [];
      return (
        backend.includes(STAGE3_NEW_BACKEND_DIR) &&
        backend.includes(STAGE3_NEW_BACKEND_TEST) &&
        STAGE3_BACKEND_ADDITIONS.every((r) => backend.includes(r))
      );
    },
    apply(profile) {
      const next = structuredClone(profile);
      let backend = replaceRequiredRule(
        next.pathRules.backend,
        STAGE3_OLD_BACKEND_DIR,
        STAGE3_NEW_BACKEND_DIR
      );
      backend = replaceRequiredRule(backend, STAGE3_OLD_BACKEND_TEST, STAGE3_NEW_BACKEND_TEST);
      next.pathRules.backend = mergeUniquePatterns(backend, STAGE3_BACKEND_ADDITIONS);
      return next;
    },
  },
  {
    id: "stage4-ui-base-restore-verified-frontend-e2e",
    hypothesis:
      "기본 ui 디렉터리에 NOT_PURE_DOC를 복원하고 엄격 E2E 루트·확인된 프론트엔드 네임스페이스·비백엔드 UI 확장자(.astro 포함)만 ui에 정밀 보강",
    isApplied(profile) {
      const ui = profile.pathRules?.ui || [];
      return (
        ui.includes(STAGE4_NEW_UI_DIR) &&
        ui.includes(STAGE4_NEW_UI_E2E) &&
        STAGE4_UI_ADDITIONS.every((r) => ui.includes(r))
      );
    },
    apply(profile) {
      const next = structuredClone(profile);
      let ui = replaceRequiredRule(next.pathRules.ui, STAGE4_OLD_UI_DIR, STAGE4_NEW_UI_DIR);
      ui = replaceRequiredRule(ui, STAGE4_OLD_UI_E2E, STAGE4_NEW_UI_E2E);
      next.pathRules.ui = mergeUniquePatterns(ui, STAGE4_UI_ADDITIONS);
      return next;
    },
  },
]);

/**
 * 현재 `profiles/standard-web-docker.json` 상태를 검사해 미적용된 첫 단계 패치 또는 `stop`을 생성한다.
 *
 * @param {{
 *   iteration?: number,
 *   files?: Array<{ path: string, sha256: string, utf8: string }>,
 * }} payload
 */
export function buildProfileMutationProposal(payload) {
  const files = Array.isArray(payload?.files) ? payload.files : [];
  const targetFile = files.find((f) => f && f.path === TARGET_PROFILE_PATH);

  if (!targetFile || typeof targetFile.utf8 !== "string" || typeof targetFile.sha256 !== "string") {
    return { kind: "stop", hypothesis: null };
  }

  let currentProfile;
  try {
    currentProfile = JSON.parse(targetFile.utf8);
  } catch {
    return { kind: "stop", hypothesis: null };
  }

  if (
    !currentProfile ||
    typeof currentProfile !== "object" ||
    !currentProfile.pathRules ||
    typeof currentProfile.pathRules !== "object"
  ) {
    return { kind: "stop", hypothesis: null };
  }

  // iteration 번호 대신 현재 프로파일 규칙 상태를 검사해 아직 미적용된 첫 단계를 선택한다.
  const pendingStage = MUTATION_STAGES.find((stage) => !stage.isApplied(currentProfile));
  if (!pendingStage) {
    return { kind: "stop", hypothesis: null };
  }

  const nextProfile = pendingStage.apply(currentProfile);
  const nextUtf8 = `${JSON.stringify(nextProfile, null, 2)}\n`;

  if (nextUtf8 === targetFile.utf8) {
    return { kind: "stop", hypothesis: null };
  }

  return {
    kind: "patch",
    hypothesis: pendingStage.hypothesis,
    edits: [
      {
        path: TARGET_PROFILE_PATH,
        beforeSha256: targetFile.sha256,
        utf8: nextUtf8,
      },
    ],
  };
}

/**
 * `propose-profile-mutation.mjs` CLI 진입점.
 */
export function main() {
  const rawStdin = readFileSync(0, "utf8").trim();
  if (!rawStdin) {
    console.log(JSON.stringify({ kind: "stop", hypothesis: null }));
    return;
  }
  const payload = JSON.parse(rawStdin);
  const proposal = buildProfileMutationProposal(payload);
  console.log(JSON.stringify(proposal));
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  pathToFileURL(
    (() => {
      try {
        return realpathSync(process.argv[1]);
      } catch {
        return path.resolve(process.argv[1]);
      }
    })()
  ).href === import.meta.url;

if (isDirectRun) {
  main();
}
