#!/usr/bin/env node
/**
 * 시범 RSI `patch-json` 변이 제안기 (`propose-profile-mutation.mjs`).
 *
 * 설계 원칙:
 * - 워크트리 읽기 전용 + 무네트워크(`--unshare-net`) 환경에서 `stdin` JSON 페이로드를 받아
 *   `profiles/standard-web-docker.json`의 `pathRules`만 한 도메인씩 점진적으로 진화시킨다.
 * - 실제 `src/triage-router.mjs` `classifyFilesByPath` 시맨틱(`critical` → `backend` → `ui` → `PURE_DOC` → `backend` Fail-Safe)에서
 *   매 회차 엄격한 양수 점수 상승이 발생하도록 3단계 점진 가설을 적용하고 4회차에 `stop`을 반환한다.
 * - 모든 경로 규칙은 순수 문서(`.md`/`.mdx`/`.txt`/`.rst` 및 `README`/`CHANGELOG`/`CONTRIBUTING`/`LICENSE`/`NOTICE`/`AUTHORS`)를 제외하며,
 *   `bots`, `descriptions`, `criticalDomainKey`, `exclusiveLockKey` 등 타 필드는 절대 변경하지 않는다.
 */

import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const TARGET_PROFILE_PATH = "profiles/standard-web-docker.json";

/**
 * 순수 문서 파일(`.md`/`.mdx`/`.txt`/`.rst` 및 표준 문서 파일명)을 경로 매칭에서 제외하는 선행 부정 전방탐색 접두사.
 */
const NOT_DOC =
  "^(?!.*\\.(?:[mM][dD][xX]?|[tT][xX][tT]|[rR][sS][tT])$)(?!(?:.*/)?(?:README|CHANGELOG|CONTRIBUTING|LICENSE|NOTICE|AUTHORS|readme|changelog|contributing|license|notice|authors)(?:\\.[a-zA-Z0-9]+)?$)";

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
 * 단계별 점진 변이 가설 목록 (1회 1도메인, 실제 triage-router 기준 매 회차 양수 상승).
 */
const MUTATION_STAGES = Object.freeze([
  {
    id: "stage1-critical-compose-sqlx-migrations-doc-guard",
    hypothesis:
      "Compose v2(compose.ya?ml), 워크스페이스 migrations/·.sqlx/, Rust build.rs 및 모노레포 보안·DB(payment 단수 경계)를 critical에 보강하고 순수 문서 오탐 차단",
    apply(profile) {
      const next = structuredClone(profile);
      next.pathRules.critical = next.pathRules.critical.map((rule) => {
        if (rule === "(^|/)Dockerfile") return `${NOT_DOC}.*(?:^|/)Dockerfile`;
        if (rule === "(^|/)\\.env") return `${NOT_DOC}.*(?:^|/)\\.env`;
        if (rule === "^(src|server|app|api)/(auth|security|payment|billing|db|database|migrations)/") {
          return `${NOT_DOC}(?:src|server|app|api)/(?:auth|security|payment|billing|db|database|migrations)/`;
        }
        if (rule === "^prisma/") return `${NOT_DOC}prisma/`;
        if (rule === "^drizzle/") return `${NOT_DOC}drizzle/`;
        return rule;
      });
      next.pathRules.critical = mergeUniquePatterns(next.pathRules.critical, [
        "(^|/)compose(?:[-.][^/]+)?\\.ya?ml$",
        `${NOT_DOC}.*(?:^|/)\\.sqlx/`,
        `${NOT_DOC}.*(?:^|/)(?:prisma|drizzle)/`,
        "\\.prisma$",
        "(^|/)build\\.rs$",
        "(^|/)(?:\\.cargo/config\\.toml|rust-toolchain(?:\\.toml)?)$",
        `${NOT_DOC}.*(?:^|/)(?:auth|security|crypto|payment|billing|db|database|migrations)/`,
        `${NOT_DOC}.*(?:^|/)(?:auth|security|crypto|payment|billing)\\.(?:[cm]?[jt]sx?|rs|py|go|sql)$`,
        "(^|/)middleware\\.(?:[cm]?[jt]s)$",
      ]);
      next.pathRules.designAudit = mergeUniquePatterns(next.pathRules.designAudit, [
        "(^|/)compose(?:[-.][^/]+)?\\.ya?ml$",
        "(^|/)migrations/.*\\.sql$",
        "\\.prisma$",
      ]);
      return next;
    },
  },
  {
    id: "stage2-backend-boundary-and-doc-unittest-fix",
    hypothesis:
      "프론트엔드 내부 api/server·비브라우저 단위 테스트(.tsx 포함)·Rust Cargo/.rs를 backend에 보호 배치하고 기존 backend/ui 규칙에서 순수 문서 오탐 제거",
    apply(profile) {
      const next = structuredClone(profile);
      next.pathRules.backend = next.pathRules.backend.map((rule) => {
        if (rule === "^(server|api|shared|lib|scripts)/") {
          return `${NOT_DOC}(?:server|api|shared|lib|scripts)/`;
        }
        if (rule === "^tests/(?!browser/|e2e/).*\\.(test|spec)\\.") {
          return `${NOT_DOC}tests/(?!browser/|e2e/).*\\.(?:test|spec)\\.`;
        }
        return rule;
      });
      next.pathRules.backend = mergeUniquePatterns(next.pathRules.backend, [
        "^\\.github/actions/",
        "(^|/)(?:pnpm-lock\\.ya?ml|pnpm-workspace\\.ya?ml|yarn\\.lock)$",
        "(^|/)Cargo\\.(?:toml|lock)$",
        "\\.rs$",
        `${NOT_DOC}.*(?:^|/)(?:api|server)/`,
        `${NOT_DOC}.*(?:^|/)(?:__tests__|tests?/(?!browser/|e2e/))`,
        `${NOT_DOC}(?!(?:.*/)?(?:e2e|browser|playwright)(?:/|[._-])).*(?:\\.(?:test|spec)\\.[cm]?[jt]sx?)$`,
      ]);
      next.pathRules.ui = next.pathRules.ui.map((rule) => {
        if (rule === "^(src/pages|src/components|src/app|app|pages|components)/") {
          return `${NOT_DOC}(?:src/pages|src/components|src/app|app|pages|components)/`;
        }
        if (rule === "^(tests/browser|tests/e2e|e2e)/") {
          return `${NOT_DOC}(?:tests/browser|tests/e2e|e2e)/`;
        }
        return rule;
      });
      return next;
    },
  },
  {
    id: "stage3-ui-monorepo-frontend-whitelist",
    hypothesis:
      "백엔드 전용 앱(apps/payments·apps/worker) 배제 하에 모노레포 프론트엔드 네임스페이스(web/client/frontend/apps/web|admin|portal/packages/ui) 및 컴포넌트·E2E 경로만 ui에 정밀 보강",
    apply(profile) {
      const next = structuredClone(profile);
      next.pathRules.ui = mergeUniquePatterns(next.pathRules.ui, [
        `${NOT_DOC}(?:web|client|frontend|ui)/(?:src|public|components|pages|app|views|layouts|styles)/`,
        `${NOT_DOC}apps/(?:web|client|frontend|ui|admin|portal|dashboard|mobile|storefront)/(?:src|public|components|pages|app|views|layouts|styles)/`,
        `${NOT_DOC}packages/(?:ui|web|client|frontend|design-system|components|icons|theme|[^/]+-(?:ui|web|frontend))/(?:src|public|components|pages|app|views|layouts|styles)/`,
        `${NOT_DOC}src/(?:pages|components|app|ui|views|layouts|hooks|styles)/`,
        `${NOT_DOC}.*(?:^|/)(?:tests?/browser|tests?/e2e|e2e|playwright)/`,
        `${NOT_DOC}.*\\.(?:tsx|jsx|vue|svelte|css|scss|sass|less)$`,
      ]);
      return next;
    },
  },
]);

/**
 * `patch-json` 입력 페이로드를 바탕으로 다음 단계 변이 패치 또는 중단 명세를 생성한다.
 *
 * @param {{
 *   iteration?: number,
 *   files?: Array<{ path: string, sha256: string, utf8: string }>,
 * }} payload
 */
export function buildProfileMutationProposal(payload) {
  const iteration = typeof payload?.iteration === "number" ? payload.iteration : 1;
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

  const stageIndex = iteration - 1;
  if (stageIndex < 0 || stageIndex >= MUTATION_STAGES.length) {
    return { kind: "stop", hypothesis: null };
  }

  const stage = MUTATION_STAGES[stageIndex];
  const nextProfile = stage.apply(currentProfile);
  const nextUtf8 = `${JSON.stringify(nextProfile, null, 2)}\n`;

  if (nextUtf8 === targetFile.utf8) {
    return { kind: "stop", hypothesis: null };
  }

  return {
    kind: "patch",
    hypothesis: stage.hypothesis,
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
