#!/usr/bin/env node
/**
 * 시범 RSI `patch-json` 변이 제안기 (`propose-profile-mutation.mjs`).
 *
 * 설계 원칙:
 * - 워크트리 읽기 전용 + 무네트워크(`--unshare-net`) 환경에서 `stdin` JSON 페이로드를 받아
 *   `profiles/standard-web-docker.json`의 `pathRules`만 한 도메인씩 점진적으로 진화시킨다.
 * - 기존 `bots`, `descriptions`, `criticalDomainKey`, `exclusiveLockKey` 등 타 필드는 절대 변경하지 않는다.
 * - 3단계 점진 가설(1회차 critical → 2회차 backend → 3회차 ui)을 적용하고 4회차(또는 이미 적용 완료 시) `stop`을 반환한다.
 */

import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const TARGET_PROFILE_PATH = "profiles/standard-web-docker.json";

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
 * 단계별 점진 변이 가설 목록 (1회 1도메인).
 */
const MUTATION_STAGES = Object.freeze([
  {
    id: "stage1-critical-compose-sqlx-migrations",
    hypothesis:
      "Compose v2(compose.ya?ml), DB 마이그레이션(migrations/), SQLx 오프라인 메타(.sqlx/), Rust build.rs 및 모노레포 보안·DB 경로를 critical 규칙에 보강",
    apply(profile) {
      const next = structuredClone(profile);
      next.pathRules.critical = mergeUniquePatterns(next.pathRules.critical, [
        "(^|/)compose(?:[-.][^/]+)?\\.ya?ml$",
        "(^|/)migrations/(?!.*\\.md$).+",
        "(^|/)\\.sqlx/(?!.*\\.md$).+",
        "(^|/)(?:prisma|drizzle)/(?!.*\\.md$).+",
        "(^|/)build\\.rs$",
        "(^|/)(?:\\.cargo/config\\.toml|rust-toolchain(?:\\.toml)?)$",
        "(^|/)(?:src|server|app|api|lib)/(?:auth|security|crypto|payment|billing|db|database|ledger|migrations)/(?!.*\\.md$).+",
        "(^|/)middleware\\.(?:[cm]?[jt]s)$",
      ]);
      next.pathRules.designAudit = mergeUniquePatterns(next.pathRules.designAudit, [
        "(^|/)compose(?:[-.][^/]+)?\\.ya?ml$",
        "(^|/)migrations/.*\\.sql$",
      ]);
      return next;
    },
  },
  {
    id: "stage2-backend-rust-cargo-monorepo",
    hypothesis:
      "Rust Cargo 매니페스트·크레이트 소스(.rs), TS src/api 백엔드 및 모노레포 백엔드 패키지 경로를 하위 마크다운 제외 조건과 함께 backend 규칙에 보강",
    apply(profile) {
      const next = structuredClone(profile);
      next.pathRules.backend = next.pathRules.backend.map((rule) =>
        rule === "^(server|api|shared|lib|scripts)/"
          ? "^(server|api|shared|lib|scripts)/(?!.*\\.md$)"
          : rule
      );
      next.pathRules.backend = mergeUniquePatterns(next.pathRules.backend, [
        "^\\.github/actions/",
        "(^|/)(?:pnpm-lock\\.ya?ml|pnpm-workspace\\.ya?ml|yarn\\.lock)$",
        "(^|/)Cargo\\.(?:toml|lock)$",
        "\\.rs$",
        "^src/(?:api|server|services|routes|lib|shared|utils|controllers|handlers|workers|jobs|repositories|models)/(?!.*\\.md$).+",
        "^(?:backend|services)/(?!.*\\.md$).+",
        "^(?:apps|packages)/(?:backend|api|server|core|shared|worker|cli|common|domain|[^/]+-(?:api|server|backend|worker|core))/(?!.*\\.md$).+",
        "(^|/)tests/(?!browser/|e2e/).*\\.(?:test|spec)\\.",
      ]);
      return next;
    },
  },
  {
    id: "stage3-ui-monorepo-frontend-no-md",
    hypothesis:
      "모노레포 프론트엔드(web/client/apps/packages/ui) 및 컴포넌트·스타일 파일(.tsx/.jsx/.vue/.svelte/.css)을 하위 마크다운 오분류 방지 조건과 함께 ui 규칙에 보강",
    apply(profile) {
      const next = structuredClone(profile);
      next.pathRules.ui = next.pathRules.ui.map((rule) => {
        if (rule === "^(src/pages|src/components|src/app|app|pages|components)/") {
          return "^(src/pages|src/components|src/app|app|pages|components)/(?!.*\\.md$)";
        }
        if (rule === "^(tests/browser|tests/e2e|e2e)/") {
          return "^(tests/browser|tests/e2e|e2e)/(?!.*\\.md$)";
        }
        return rule;
      });
      next.pathRules.ui = mergeUniquePatterns(next.pathRules.ui, [
        "^(?:web|client|frontend|ui)/(?:src|public|components|pages|app|views|layouts|styles)/(?!.*\\.md$).+",
        "^apps/(?!(?:api|backend|server|worker|cli|core)/)[^/]+/(?:src|public|components|pages|app|views|layouts|styles)/(?!.*\\.md$).+",
        "^packages/(?:ui|web|client|frontend|design-system|components|icons|theme|[^/]+-(?:ui|web|frontend|components))/(?:src|public|components|pages|app|views|layouts|styles)/(?!.*\\.md$).+",
        "(^|/)src/(?:pages|components|app|ui|views|layouts|hooks|styles|features)/(?!.*\\.md$).+",
        "(^|/)(?:tests/browser|tests/e2e|e2e)/(?!.*\\.md$).+",
        "\\.(?:tsx|jsx|vue|svelte|css|scss|sass|less)$",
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
