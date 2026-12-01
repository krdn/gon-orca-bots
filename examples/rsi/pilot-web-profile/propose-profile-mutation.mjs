#!/usr/bin/env node
/**
 * 시범 RSI `patch-json` 상태 기반 변이 제안기 (`propose-profile-mutation.mjs`).
 *
 * 설계 원칙:
 * - 현재 `profiles/standard-web-docker.json`의 `pathRules` 상태를 검사해 미적용된 첫 단계(1→2→3→4)를 제안하고
 *   모두 적용 완료 시 `stop`을 반환한다(`iteration=1`로 중간 상태 재개 시에도 다음 미적용 단계를 자동 제안).
 * - 교체 대상 기준 규칙을 찾지 못하면 조용히 넘어가지 않고 명시적 예외를 던진다.
 * - 보안·결제·DB·서버·백엔드 디렉터리 규칙에는 `NOT_STD_DOC`(표준 문서 이름만 제외; `LICENSE`/`NOTICE`/`AUTHORS`는
 *   `.txt` 미제외로 키·라이선스 파일 보호)과 `^(?!docs/)` 가드를 적용해 런타임 프롬프트·코드의 문서 하향을 차단한다.
 * - UI 네임스페이스 접미사는 `-(?:web|ui|frontend|portal)`로 한정하고(`-client`/`-app` 제거), 서버/인프라/보안 E2E는
 *   UI 하향에서 제외하며, 모든 패턴은 260자 이하, 각 단계 diff는 `antiBloat`(25줄 / 2048B) 이내를 유지한다.
 */

import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const TARGET_PROFILE_PATH = "profiles/standard-web-docker.json";

/**
 * 보안·결제·DB·서버·백엔드 디렉터리 전용 표준 문서 제외 접두사 (193자).
 * - `README`/`CHANGELOG`/`CONTRIBUTING`: 확장자 없음 또는 `.md`/`.mdx`/`.txt`/`.rst`(대소문자) 제외.
 * - `LICENSE`/`NOTICE`/`AUTHORS`: 확장자 없음 또는 `.md`/`.mdx`/`.rst`만 제외(`.txt` 미제외 → 키 파일 보호).
 * - 임의 `.md`/`.mdx`/`.rst`(예: `prompt/system.md`, `ai/instructions.md`, `agents/SKILL.md`)는 제외하지 않는다.
 */
const NOT_STD_DOC =
  "^(?!(?:.*/)?(?:(?:README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing)(?:\\.(?:mdx?|txt|rst|MDX?|TXT|RST))?|(?:LICENSE|license|NOTICE|notice|AUTHORS|authors)(?:\\.(?:mdx?|rst|MDX?|RST))?)$)";

/**
 * UI 디렉터리(`pages`/`components`/`app`, 프론트엔드 E2E) 전용 순수 문서 제외 접두사 (194자).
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
const STAGE1_NEW_PRISMA = `${NOT_STD_DOC}prisma/`;
const STAGE1_OLD_DRIZZLE = "^drizzle/";
const STAGE1_NEW_DRIZZLE = `${NOT_STD_DOC}drizzle/`;

const STAGE1_CRITICAL_ADDITIONS = Object.freeze([
  "(^|/)(?:docker-)?compose(?:\\.[^/]+)?\\.ya?ml$",
  "(^|/)migrations/.*\\.sql$",
  "(^|/)\\.sqlx/",
  "\\.prisma$",
  "\\.sql$",
  "(^|/)build\\.rs$",
  `${NOT_STD_DOC}(?!docs/)(?:.*/)?(?:prisma|drizzle)/`,
  "^(?!docs/|tests/(?:browser|e2e)/|__e2e__/|e2e/)(?:.*/)?(?:db|database|migrations)/.*\\.(?:[cm]?[jt]sx?|rs|py|go|json|ya?ml|toml)$",
]);

const STAGE1_DESIGN_AUDIT_ADDITIONS = Object.freeze([
  "(^|/)(?:docker-)?compose(?:\\.[^/]+)?\\.ya?ml$",
  "(^|/)migrations/.*\\.sql$",
  "\\.prisma$",
]);

// Stage 2: critical 보안·인증·세션·권한·결제 경로, 보안 파일명(.tsx 포함) 및 보안 프롬프트(이중 슬래시 교정)
const STAGE2_OLD_CRIT_DIR =
  "^(src|server|app|api)/(auth|security|payment|billing|db|database|migrations)/";
const STAGE2_NEW_CRIT_DIR = `${NOT_STD_DOC}(?:src|server|app|api)/(?:auth|security|payment|billing)/`;

const STAGE2_CRITICAL_ADDITIONS = Object.freeze([
  `${NOT_STD_DOC}(?:src|server|app|api)/(?:db|database|migrations)/`,
  "^(?!docs/|tests/(?:browser|e2e)/|__e2e__/|e2e/|(?:apps/web|web)/(?:tests/e2e|__e2e__)/)(?!(?:.*/)?components/.*\\.(?:[jt]sx|s?css|vue|svelte|astro)$)(?:.*/)?(?:auth(?:-[a-z0-9]+)?|security|rbac|permissions|session)/.*\\.(?:[cm]?[jt]sx?|rs|py|go)$",
  "^(?!docs/|tests/(?:browser|e2e)/|__e2e__/|e2e/)(?!(?:.*/)?components/.*\\.[jt]sx$)(?!(?:.*/)?(?:README|CHANGELOG|CONTRIBUTING|readme|changelog|contributing)\\.(?:txt|TXT)$)(?:.*/)?(?:payments?|billing)/.*\\.(?:[cm]?[jt]sx?|rs|py|go|txt)$",
  "^(?!docs/)(?:.*/)?(?:auth(?:-[a-z0-9]+)?|security|payments?|billing|rbac|permissions|session|db|database)/(?:.*/)?(?:[Pp]rompts?|PROMPTS?|ai|agents)/.*\\.(?:mdx?|txt|rst|MDX?|TXT|RST)$",
  "^(?!docs/|tests/(?:browser|e2e)/|__e2e__/|e2e/)(?!(?:.*/)?components/)(?:.*/)?(?:auth(?:[-.][a-z0-9]+)?|authentication|session|jwt|permissions|rbac)\\.(?:[cm]?[jt]sx?|rs|py|go)$",
]);

// Stage 3: backend 비-UI 언어·서버리스·미들웨어·app/ 백엔드·pages/api|app/api·런타임 프롬프트·단위 테스트
const STAGE3_OLD_BACKEND_DIR = "^(server|api|shared|lib|scripts)/";
const STAGE3_NEW_BACKEND_DIR = `${NOT_STD_DOC}(?:server|api|shared|lib|scripts)/`;
const STAGE3_OLD_BACKEND_TEST = "^tests/(?!browser/|e2e/).*\\.(test|spec)\\.";
const STAGE3_NEW_BACKEND_TEST =
  "^(?!tests/(?:browser|e2e)/|__e2e__/|e2e/|(?:(?:apps|packages)/[^/]+|web|frontend|client)/(?:tests/(?:browser|e2e)|__e2e__|e2e)/)(?!.*\\.(?:e2e|pw)\\.[cm]?[jt]sx?$)(?:(?:.*/)?(?:__tests__|tests)/.*\\.[cm]?[jt]sx?$|.*\\.(?:test|spec)\\.[cm]?[jt]sx?$)";

const STAGE3_BACKEND_ADDITIONS = Object.freeze([
  "(^|/)Cargo\\.(?:toml|lock)$",
  "\\.(?:py|rb|php|go|rs|java|kt|cs|sh)$",
  "\\.server\\.[cm]?[jt]sx?$",
  "(?:^|/)_?middleware\\.(?:[cm]?[jt]s)$",
  "^(?:netlify|supabase)/functions/",
  "(^|/)(?:CMakeLists|requirements(?:-[^/]+)?|allowlist|constraints)\\.txt$",
  "^(?!docs/).*(?:^|/)(?:[Pp]rompts?|PROMPTS?|ai|agents)/.*\\.(?:mdx?|txt|rst|MDX?|TXT|RST)$",
  `${NOT_STD_DOC}app/(?:models|Models|Http|services|controllers|jobs)/`,
  `${NOT_STD_DOC}app/(?:mail|providers|policies|console|config|keys)/`,
  "^(?!docs/|tests/(?:browser|e2e)/)(?!(?:.*/)?(?:README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing)(?:\\.(?:mdx?|txt|rst|MDX?|TXT|RST))?$)(?:.*/)?(?:pages/api|app/api)/",
  "^(?:(?:apps|packages|services)/[^/]+/)?(?:src/)?(?:server|api|actions|trpc|jobs|workers|grpc)/.*\\.(?:[cm]?[jt]sx?|json|ya?ml)$",
  "^(?!tests/(?:browser|e2e)/|__e2e__/|e2e/).*(?:^|/)actions\\.(?:ts|js|mjs)$",
  `${NOT_STD_DOC}apps/(?:api|server|worker|workers|gateway|payments|billing)/`,
]);

// Stage 4: ui 기본 디렉터리 + 프론트엔드 전용 E2E + 확인된 프론트엔드 네임스페이스(-client/-app 제거)·백엔드 패키지 제외
const STAGE4_OLD_UI_DIR = "^(src/pages|src/components|src/app|app|pages|components)/";
const STAGE4_NEW_UI_DIR = `${NOT_PURE_DOC}(?:src/)?(?:pages|components|app)/`;
const STAGE4_OLD_UI_E2E = "^(tests/browser|tests/e2e|e2e)/";
const STAGE4_NEW_UI_E2E = `${NOT_PURE_DOC}(?:tests/(?:browser|e2e)|__e2e__|e2e)/`;

const STAGE4_UI_ADDITIONS = Object.freeze([
  "^(?:(?:apps|packages)/(?:web|frontend|client|ui|admin|dashboard|portal|storefront|console|design-[a-z0-9-]+|[a-z0-9-]+-(?:web|ui|frontend|portal))|web|frontend|client|ui)/(?:tests/(?:browser|e2e)|__e2e__|e2e)/.*\\.[cm]?[jt]sx?$",
  "^(?!(?:backend|server|api|services|infra|deploy|\\.github|auth|security|payments?|billing|session|db)/)(?!(?:apps|packages)/(?:core|api|server|backend|worker|workers|gateway|payments|billing|auth(?:-[^/]+)?)/).*\\.(?:e2e|pw)\\.[cm]?[jt]sx?$",
  "^(?:apps|packages)/(?:web|frontend|client|ui|admin|dashboard|portal|storefront|console)/(?:src/)?(?:components|pages|layouts|styles|hooks|widgets)/.*\\.(?:tsx|jsx|ts|js|mjs|css|scss|sass|less|vue|svelte|astro|html)$",
  "^(?:(?:apps|packages)/(?:design-[a-z0-9-]+|[a-z0-9-]+-(?:web|ui|frontend|portal))|web|frontend|client|ui)/(?:src/)?(?:components|pages|layouts|styles|hooks|widgets)/.*\\.(?:tsx|jsx|ts|js|mjs|css|scss|sass|less|vue|svelte|astro|html)$",
  "^(?!\\.)(?!(?:services|backend|server|api|infra|deploy|scripts)/)(?!(?:apps|packages)/(?:[a-z0-9-]+-(?:core|gateway|server|api|service)|(?:api|server|backend|worker|billing|payment|auth)[a-z0-9-]*)/).*\\.(?:tsx|jsx|css|scss|sass|less|vue|svelte|astro)$",
]);

/**
 * 단계별 상태 기반 점진 변이 가설 목록 (4단계 KEEP + 5회차 stop, 각 단계 25줄/2048B 이내).
 */
export const MUTATION_STAGES = Object.freeze([
  {
    id: "stage1-critical-infra-db-schema",
    hypothesis:
      "Compose v2·SQL/Prisma·.sqlx·build.rs·DB 마이그레이션 규칙을 critical/designAudit에 보강하고 prisma/drizzle에 NOT_STD_DOC 적용",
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
    id: "stage2-critical-security-not-std-doc-prompts",
    hypothesis:
      "보안·결제·DB 규칙에 NOT_STD_DOC와 docs/ 차단을 적용하고 모노레포 보안 프롬프트 이중 슬래시 교정·서버 E2E 보안 경로 및 .tsx 세션 보호 보강",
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
    id: "stage3-backend-not-std-doc-middleware-serverless",
    hypothesis:
      "서버·app/ 백엔드에 NOT_STD_DOC를 적용하고 _middleware·netlify/supabase functions·pages/api·런타임 prompts/ai/agents·비브라우저 단위 테스트를 backend에 보강",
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
    id: "stage4-ui-no-client-app-suffix-server-e2e-guard",
    hypothesis:
      "UI 접미사에서 -client/-app을 제거하고 서버/인프라 E2E 및 백엔드 패키지 JSX를 제외한 확인된 프론트엔드 경로만 ui에 정밀 보강",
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
