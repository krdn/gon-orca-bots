#!/usr/bin/env node
/**
 * 시범 RSI `patch-json` 상태 기반 변이 제안기 (`propose-profile-mutation.mjs`).
 *
 * 설계 원칙:
 * - 워크트리 읽기 전용 + 무네트워크(`--unshare-net`) 환경에서 `stdin` JSON 페이로드를 받아
 *   `profiles/standard-web-docker.json`의 현재 `pathRules` 상태를 검사한 뒤 미적용된 첫 단계(1→2→3)를 제안한다.
 * - `iteration` 번호에 단순 의존하지 않으므로 1단계 적용본에 `iteration=1`로 재개해도 자동으로 2단계를 제안한다.
 * - 교체 대상 기준 규칙이 누락된 경우 조용히 넘어가지 않고 명시적 예외를 던진다.
 * - `(^|/)Dockerfile`, `(^|/)\.env`, `(^|/)\.secrets(/|$)` 및 파일 확장자가 명시된 규칙에는 문서 제외 조건을
 *   절대 붙이지 않으며, 디렉터리 접두사 규칙의 `NOT_PURE_DOC`는 `prompts/` 외부 `.md`/`.mdx`/`.rst`와
 *   6대 표준 문서 파일명(`README`/`CHANGELOG`/`CONTRIBUTING`/`LICENSE`/`NOTICE`/`AUTHORS`) 경계로만 엄격 한정한다.
 * - 모든 단일 패턴은 260자 이내, 각 단계 diff는 `antiBloat` 원래 한도(25줄 / 2048B) 이내를 유지한다.
 */

import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const TARGET_PROFILE_PATH = "profiles/standard-web-docker.json";

/**
 * 확장자 제한이 없는 디렉터리 접두사 규칙 전용 순수 문서 제외 선행 부정 전방탐색.
 * - `prompts/` 하위 런타임 프롬프트(`.md`/`.mdx`)는 제외하지 않는다(`backend` 유지).
 * - 제외 대상은 `prompts/` 외부 `.md`/`.mdx`/`.rst`와 6대 표준 문서 파일명(선택적 `.md`/`.mdx`/`.txt`/`.rst` 확장자)으로 한정한다.
 * - `src/billing/license.ts`, `src/db/authors.ts`, `prisma/license.sql`, `server/requirements.txt`, `src/components/notice.tsx` 등은 절대 제외하지 않는다.
 */
const NOT_PURE_DOC =
  "^(?!(?!.*(?:^|/)prompts/).*\\.(?:md|mdx|rst)$)(?!(?:.*/)?(?:README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing|LICENSE|license|NOTICE|notice|AUTHORS|authors)(?:\\.(?:md|mdx|txt|rst))?$)";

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
 * 이미 `newRule`이 적용된 경우는 유지하되, 둘 다 없으면 조용히 무시하지 않고 즉시 예외를 발생시킨다.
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

const STAGE1_OLD_CRIT_DIR =
  "^(src|server|app|api)/(auth|security|payment|billing|db|database|migrations)/";
const STAGE1_NEW_CRIT_DIR =
  "^(?!(?:.*/)?(?:README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing|LICENSE|license|NOTICE|notice|AUTHORS|authors)(?:\\.(?:md|mdx|txt|rst))?$)(?!.*\\.(?:md|mdx|rst)$)(?:src|server|app|api)/(?:auth|security|payment|billing|db|database|migrations)/";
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
  "^(?!(?:.*/)?(?:tests/(?:e2e|browser)|e2e|playwright)/)(?!(?:.*/)?components/.*\\.(?:[jt]sx|s?css|vue|svelte)$).*(?:^|/)(?:auth(?:-[a-z0-9]+)?|security|payments?|billing|rbac|permissions|session)/.*\\.(?:[cm]?[jt]sx?|rs|py|go|sql)$",
  "^(?!(?:.*/)?(?:tests/(?:e2e|browser)|e2e|playwright)/).*(?:^|/)(?:db|database|migrations)/.*\\.(?:[cm]?[jt]sx?|rs|py|go|sql|json|ya?ml|toml)$",
  "^(?!(?:.*/)?(?:tests/(?:e2e|browser)|e2e|playwright)/).*(?:^|/)(?:auth(?:[-.][a-z0-9]+)?|authentication|session|jwt|permissions|rbac)\\.(?:ts|js|mjs|cjs|rs|py|go)$",
]);

const STAGE1_DESIGN_AUDIT_ADDITIONS = Object.freeze([
  "(^|/)(?:docker-)?compose(?:\\.[^/]+)?\\.ya?ml$",
  "(^|/)migrations/.*\\.sql$",
  "\\.prisma$",
]);

const STAGE2_OLD_BACKEND_DIR = "^(server|api|shared|lib|scripts)/";
const STAGE2_NEW_BACKEND_DIR = `${NOT_PURE_DOC}(?:server|api|shared|lib|scripts)/`;
const STAGE2_OLD_BACKEND_TEST = "^tests/(?!browser/|e2e/).*\\.(test|spec)\\.";
const STAGE2_NEW_BACKEND_TEST =
  "^(?!(?:.*/)?(?:tests/(?:browser|e2e)|browser|e2e|playwright)/)(?:(?:.*/)?(?:__tests__|tests)/.*\\.(?:ts|tsx|js|jsx|mjs|cjs)$|.*\\.(?:test|spec)\\.(?:ts|tsx|js|jsx|mjs|cjs)$)";

const STAGE2_BACKEND_ADDITIONS = Object.freeze([
  "(^|/)Cargo\\.(?:toml|lock)$",
  "\\.rs$",
  "(^|/)(?:CMakeLists|requirements(?:-[^/]+)?|allowlist|constraints)\\.txt$",
  "^(?:(?:apps|packages|services)/[^/]+/)?(?:src/|app/|src/app/)?(?:server|api|actions|trpc|jobs|workers|grpc)/(?:prompts/.*\\.(?:md|mdx)$|.*\\.(?:[cm]?[jt]sx?|rs|py|go|sh|json|ya?ml)$)",
  "^(?!(?:.*/)?(?:tests/(?:browser|e2e)|e2e|playwright)/).*(?:^|/)actions\\.(?:ts|js|mjs)$",
  `${NOT_PURE_DOC}apps/(?:api|server|worker|workers|gateway|payments|billing)/`,
]);

const STAGE3_OLD_UI_DIR = "^(src/pages|src/components|src/app|app|pages|components)/";
const STAGE3_NEW_UI_DIR =
  "^(?:src/(?:pages|components|app)|app|pages|components)/.*\\.(?:tsx|jsx|ts|js|mjs|css|scss|sass|less|vue|svelte|html)$";
const STAGE3_OLD_UI_E2E = "^(tests/browser|tests/e2e|e2e)/";
const STAGE3_NEW_UI_E2E = `${NOT_PURE_DOC}(?:.*/)?(?:tests/(?:browser|e2e)|e2e|playwright)/`;

const STAGE3_UI_ADDITIONS = Object.freeze([
  "^(?!(?:apps|packages)/(?:api|server|worker|workers|gateway|payments|billing|auth(?:-[^/]+)?)/)(?:.*/)?(?:components|pages|layouts|styles|hooks|widgets)/.*\\.(?:tsx|jsx|ts|js|mjs|css|scss|sass|less|vue|svelte|html)$",
  "^(?!(?:apps|packages)/(?:api|server|worker|workers|gateway|payments|billing|auth(?:-[^/]+)?)/).*\\.(?:tsx|jsx|css|scss|sass|less|vue|svelte)$",
]);

/**
 * 단계별 상태 기반 점진 변이 가설 목록 (1단계 critical+designAudit → 2단계 backend → 3단계 ui).
 */
export const MUTATION_STAGES = Object.freeze([
  {
    id: "stage1-critical-design-audit",
    hypothesis:
      "Compose v2·SQL/Prisma·.sqlx·build.rs 및 모노레포 보안·인증·세션·권한·DB 규칙을 critical/designAudit에 보강(코드·비밀 문서 하향 및 E2E·UI 컴포넌트 오탐 방지)",
    isApplied(profile) {
      const crit = profile.pathRules?.critical || [];
      const audit = profile.pathRules?.designAudit || [];
      return (
        crit.includes(STAGE1_NEW_CRIT_DIR) &&
        crit.includes(STAGE1_NEW_PRISMA) &&
        crit.includes(STAGE1_NEW_DRIZZLE) &&
        STAGE1_CRITICAL_ADDITIONS.every((r) => crit.includes(r)) &&
        STAGE1_DESIGN_AUDIT_ADDITIONS.every((r) => audit.includes(r))
      );
    },
    apply(profile) {
      const next = structuredClone(profile);
      let crit = replaceRequiredRule(next.pathRules.critical, STAGE1_OLD_CRIT_DIR, STAGE1_NEW_CRIT_DIR);
      crit = replaceRequiredRule(crit, STAGE1_OLD_PRISMA, STAGE1_NEW_PRISMA);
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
    id: "stage2-backend-boundary-unittests",
    hypothesis:
      "모노레포 서버·API·actions·워커·Rust·비브라우저 단위 테스트(.tsx 포함) 및 prompts/·requirements.txt 보호 규칙을 backend에 보강하고 E2E·순수 문서 경계 분리",
    isApplied(profile) {
      const backend = profile.pathRules?.backend || [];
      return (
        backend.includes(STAGE2_NEW_BACKEND_DIR) &&
        backend.includes(STAGE2_NEW_BACKEND_TEST) &&
        STAGE2_BACKEND_ADDITIONS.every((r) => backend.includes(r))
      );
    },
    apply(profile) {
      const next = structuredClone(profile);
      let backend = replaceRequiredRule(
        next.pathRules.backend,
        STAGE2_OLD_BACKEND_DIR,
        STAGE2_NEW_BACKEND_DIR
      );
      backend = replaceRequiredRule(backend, STAGE2_OLD_BACKEND_TEST, STAGE2_NEW_BACKEND_TEST);
      next.pathRules.backend = mergeUniquePatterns(backend, STAGE2_BACKEND_ADDITIONS);
      return next;
    },
  },
  {
    id: "stage3-ui-strict-frontend-e2e",
    hypothesis:
      "ui 규칙을 E2E/브라우저 테스트·화면 전용 하위 폴더·비백엔드 UI 확장자로 엄격 한정해 모노레포 프론트엔드 미탐 해소 및 비-UI 코드 과잉 매칭 차단",
    isApplied(profile) {
      const ui = profile.pathRules?.ui || [];
      return (
        ui.includes(STAGE3_NEW_UI_DIR) &&
        ui.includes(STAGE3_NEW_UI_E2E) &&
        STAGE3_UI_ADDITIONS.every((r) => ui.includes(r))
      );
    },
    apply(profile) {
      const next = structuredClone(profile);
      let ui = replaceRequiredRule(next.pathRules.ui, STAGE3_OLD_UI_DIR, STAGE3_NEW_UI_DIR);
      ui = replaceRequiredRule(ui, STAGE3_OLD_UI_E2E, STAGE3_NEW_UI_E2E);
      next.pathRules.ui = mergeUniquePatterns(ui, STAGE3_UI_ADDITIONS);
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
