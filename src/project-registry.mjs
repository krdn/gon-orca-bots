#!/usr/bin/env node
/**
 * 멀티프로젝트 정규 키 해석기 및 다중 언어 Zero-Config 안전 스택 스캐너 (`project-registry.mjs`).
 *
 * Opus 5.5 × Astra 6.2 블라인드 교차 감사 반영 불변식:
 * 1. 경로 탈출(Path Traversal) 원천 차단: 프로젝트 slug는 `^[a-z0-9][a-z0-9._-]{0,63}$`만 허용하며,
 *    외부 프로파일 로드는 `realpathSync`가 허용 디렉터리 내부일 때만 수행한다.
 * 2. 정규 저장소 키(`canonicalRepoKey`) 및 단일 잠금 불변성: `gon-stock03`의 4가지 표기
 *    (`gon-stock03`, `krdn/gon-stock03`, 메인 경로, 자식 워크트리 경로) 모두 동일한 내장 프로파일과
 *    고정 잠금 상수(`/tmp/gon-stock03-kis.lock`)로 귀속된다.
 * 3. 구조화 단서 전용 & 충돌 시 Fail-Closed: 자유 텍스트 본문 URL은 절대 프로젝트 단서로 쓰지 않으며,
 *    2개 이상의 구조화 단서가 서로 다른 프로젝트를 가리키면 즉시 `CONFLICTING_PROJECT_HINTS`로 중단한다.
 * 4. 무실행(Zero-Exec) 매니페스트 스캔 & 격리 검증 명령 배열화: 심볼릭 링크 거부, 256KB·깊이 3 상한,
 *    `baseRef`(`git show`) 읽기 지원, `shell: false` `argv` 배열 및 `SQLX_OFFLINE=true`·민감 환경변수 제거로
 *    `192.168.0.5` 운영 DB 접촉과 악성 라이프사이클 스크립트 자기 인증을 차단한다.
 */

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** 현재 실행 환경의 사용자 홈 디렉터리 (`GON_ORCA_BOTS_HOME` 환경변수로 격리 테스트 재정의 허용) */
export const DEFAULT_HOME_DIR = path.resolve(process.env.GON_ORCA_BOTS_HOME || os.homedir());

/** 허용되는 안전한 프로젝트 슬러그 정규식 */
export const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/** 매니페스트 단일 파일 읽기 상한 (256 KiB) */
const MAX_MANIFEST_BYTES = 256 * 1024;

/** 서브패키지 스캔 최대 디렉터리 깊이 */
const MAX_SCAN_DEPTH = 3;

/** 스캔 시 건너뛸 디렉터리 이름 집합 */
const IGNORED_SCAN_DIRS = new Set([
  ".git",
  ".hg",
  ".svn",
  "node_modules",
  "target",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".turbo",
  ".local",
  ".secrets",
  "vendor",
  "coverage",
]);

/**
 * `krdn/gon-stock03` 장전·장후 정기 주식 작업 전용 봇 주소 (소유자 Q4 기준선 유지).
 * - 평일 장전 브리핑·점검, 장후 시세 동기화·성과 평가 자동화는 이 전용 봇들이 유지한다.
 * - 월요일 08:00 주간 구조 점검과 모든 개발·PR·리뷰·문서·의존성 작업은 공용 `dev-*` 군단이 전담한다.
 */
export const GON_STOCK03_REGULAR_OPS_BOTS = Object.freeze({
  ops: "bot:gon-stock03-ops",
  analyst: "bot:gon-stock03-analyst",
});

/**
 * `krdn/gon-stock03` 개발·PR·리뷰·문서·의존성 라우팅 봇 군단 주소 (소유자 Q4 기준선).
 * - 개발·PR·리뷰·문서·의존성·주간 구조 점검은 공용 `dev-*` 군단(`ops` 개발 라우팅은 `bot:dev-core`)이 전담한다.
 * - 장전·장후 정기 주식 작업 전용 봇(`gon-stock03-ops`, `gon-stock03-analyst`)은 `GON_STOCK03_REGULAR_OPS_BOTS` 및
 *   `regularOps`·`analyst` 필드로 명확히 분리 보존한다(금융 KIS 잠금·Hard Gate 불변).
 */
export const GON_STOCK03_FLEET_BOTS = Object.freeze({
  orchestrator: "bot:dev-orchestrator",
  core: "bot:dev-core",
  ui: "bot:dev-core",
  reviewer: "bot:dev-reviewer",
  ops: "bot:dev-core",
  regularOps: "bot:gon-stock03-ops",
  analyst: "bot:gon-stock03-analyst",
  optimizer: "bot:orca-optimizer",
  arbiter: "bot:decision-arbiter",
  factory: "bot:생성봇",
  twin: "bot:twin-steward",
  security: "bot:security-warden",
  webOperator: "bot:해결사",
  modelAdvisor: "bot:model-advisor",
});

/** 전 소프트웨어 프로젝트 공용 개발·전문 봇 군단 (`dev-ui` 일몰 → `dev-core` 통합, `ops: null` → `dev-core` 자동 폴백) */
export const GENERIC_FLEET_BOTS = Object.freeze({
  orchestrator: "bot:dev-orchestrator",
  core: "bot:dev-core",
  ui: "bot:dev-core",
  reviewer: "bot:dev-reviewer",
  ops: null,
  optimizer: "bot:orca-optimizer",
  arbiter: "bot:decision-arbiter",
  factory: "bot:생성봇",
  twin: "bot:twin-steward",
  security: "bot:security-warden",
  webOperator: "bot:해결사",
  modelAdvisor: "bot:model-advisor",
});

/** 하위 호환 별칭 (범용 기본 군단) */
export const SHARED_FLEET_BOTS = GENERIC_FLEET_BOTS;

/** `gon-stock03` 전용 물리 잠금 파일 절대 상수 (슬러그 조합 금지) */
export const GON_STOCK03_KIS_LOCK_PATH = "/tmp/gon-stock03-kis.lock";

/** 동적 스캔을 허용할 신뢰 루트 디렉터리 목록 */
export const TRUSTED_SCAN_ROOTS = Object.freeze([
  path.join(DEFAULT_HOME_DIR, "orca/workspaces"),
  path.join(DEFAULT_HOME_DIR, "orca/projects"),
  path.join(DEFAULT_HOME_DIR, "llm-projects"),
  path.join(DEFAULT_HOME_DIR, "dev"),
]);

/** 확정 등록된 주요 프로젝트 정식 레지스트리 */
export const REGISTERED_PROJECTS = Object.freeze({
  "gon-stock03": Object.freeze({
    slug: "gon-stock03",
    canonicalRepoKey: "krdn/gon-stock03",
    builtinProfile: "gon-stock03",
    repoPath: path.join(DEFAULT_HOME_DIR, "llm-projects/gon-stock03"),
    workspaceRoot: path.join(DEFAULT_HOME_DIR, "orca/workspaces/gon-stock03"),
    exclusiveLockPath: GON_STOCK03_KIS_LOCK_PATH,
    aliases: Object.freeze(["gon-stock03", "krdn/gon-stock03"]),
  }),
  "gon-orca-bots": Object.freeze({
    slug: "gon-orca-bots",
    canonicalRepoKey: "krdn/gon-orca-bots",
    builtinProfile: "minimal-3bot",
    repoPath: path.join(DEFAULT_HOME_DIR, "orca/projects/gon-orca-bots"),
    workspaceRoot: path.join(DEFAULT_HOME_DIR, "orca/workspaces/gon-orca-bots"),
    exclusiveLockPath: null,
    aliases: Object.freeze(["gon-orca-bots", "krdn/gon-orca-bots"]),
  }),
  "orca-chat-tts": Object.freeze({
    slug: "orca-chat-tts",
    canonicalRepoKey: "krdn/orca-chat-tts",
    builtinProfile: "minimal-3bot",
    repoPath: path.join(DEFAULT_HOME_DIR, "dev/orca-chat-tts"),
    workspaceRoot: path.join(DEFAULT_HOME_DIR, "orca/workspaces/orca-chat-tts"),
    exclusiveLockPath: null,
    aliases: Object.freeze(["orca-chat-tts", "krdn/orca-chat-tts"]),
  }),
  "ai-dev-atlas": Object.freeze({
    slug: "ai-dev-atlas",
    canonicalRepoKey: "krdn/ai-dev-atlas",
    builtinProfile: "minimal-3bot",
    repoPath: path.join(DEFAULT_HOME_DIR, "dev/apps/ai-dev-atlas"),
    workspaceRoot: path.join(DEFAULT_HOME_DIR, "orca/workspaces/ai-dev-atlas"),
    exclusiveLockPath: null,
    aliases: Object.freeze(["ai-dev-atlas", "krdn/ai-dev-atlas"]),
  }),
});

/** 격리 검증 프로세스 실행 시 기본 안전 환경변수 정책 */
export const DEFAULT_SAFE_ENV_POLICY = Object.freeze({
  allowlist: Object.freeze([
    "PATH",
    "HOME",
    "USER",
    "LANG",
    "LC_ALL",
    "TERM",
    "TMPDIR",
    "CARGO_HOME",
    "RUSTUP_HOME",
  ]),
  fixed: Object.freeze({
    CI: "1",
    NODE_ENV: "test",
    SQLX_OFFLINE: "true",
    CARGO_TERM_COLOR: "never",
  }),
  stripPatterns: Object.freeze([
    "^DATABASE_URL$",
    "_DATABASE_URL$",
    "_TOKEN$",
    "_SECRET$",
    "_PASSWORD$",
    "_API_KEY$",
    "_PRIVATE_KEY$",
    "^INFISICAL_",
    "^KIS_",
  ]),
});

/**
 * 프로젝트 슬러그가 경로 탈출 문자 없이 안전한 형식인지 검증한다.
 * @param {unknown} rawSlug
 * @returns {string} 정규화된 소문자 슬러그
 */
export function validateProjectSlug(rawSlug) {
  if (typeof rawSlug !== "string") {
    throw new Error("프로젝트 식별자(slug)는 문자열이어야 합니다.");
  }
  const slug = rawSlug.trim().toLowerCase();
  if (
    !slug ||
    slug.includes("..") ||
    slug.includes("/") ||
    slug.includes("\\") ||
    !SAFE_SLUG_RE.test(slug)
  ) {
    throw new Error(`안전하지 않거나 유효하지 않은 프로젝트 식별자입니다: '${rawSlug}'`);
  }
  return slug;
}

/**
 * 프로파일 JSON 후보 경로가 허용된 디렉터리 내부에 실제로 위치하는지 `realpathSync`로 검증한다.
 * @param {string} candidatePath
 * @param {string} allowedDir
 * @returns {string | null} 안전한 실제 경로(파일이 없으면 null, 디렉터리 탈출이면 예외 발생)
 */
export function resolveSafeProfileFile(candidatePath, allowedDir) {
  if (!existsSync(allowedDir) || !existsSync(candidatePath)) return null;
  const realAllowed = realpathSync(allowedDir);
  const st = lstatSync(candidatePath);
  if (st.isSymbolicLink()) {
    throw new Error(`보안 차단: 심볼릭 링크 프로파일 파일은 허용되지 않습니다: ${candidatePath}`);
  }
  const realCandidate = realpathSync(candidatePath);
  const prefix = realAllowed.endsWith(path.sep) ? realAllowed : `${realAllowed}${path.sep}`;
  if (!realCandidate.startsWith(prefix)) {
    throw new Error(`보안 차단: 프로파일 경로 탈출 시도 감지: ${candidatePath}`);
  }
  return realCandidate;
}

/**
 * 격리 검증 명령 실행을 위한 무자격증명·오프라인 안전 환경변수 객체를 생성한다.
 * (`192.168.0.5` 운영 DB 접촉 및 토큰 유출 원천 차단)
 *
 * @param {Record<string, string | undefined>} [sourceEnv]
 * @param {typeof DEFAULT_SAFE_ENV_POLICY} [policy]
 * @returns {Record<string, string>}
 */
export function buildSafeExecEnv(sourceEnv = process.env, policy = DEFAULT_SAFE_ENV_POLICY) {
  const stripRegexes = (policy.stripPatterns || []).map((p) => new RegExp(p, "i"));
  /** @type {Record<string, string>} */
  const clean = {};

  for (const key of policy.allowlist || []) {
    const val = sourceEnv?.[key];
    if (typeof val === "string" && !stripRegexes.some((re) => re.test(key))) {
      clean[key] = val;
    }
  }
  for (const [k, v] of Object.entries(policy.fixed || {})) {
    clean[k] = String(v);
  }
  return clean;
}

/**
 * 프로젝트 슬러그와 잠금 키로부터 안전한 커널 잠금 파일 경로를 반환한다.
 * `gon-stock03`은 표기 방식과 무관하게 항상 `GON_STOCK03_KIS_LOCK_PATH` 상수를 반환한다.
 *
 * @param {string} projectSlug
 * @param {string | null | undefined} exclusiveLockKey
 * @returns {string | null}
 */
export function resolveExclusiveLockPath(projectSlug, exclusiveLockKey, canonicalRepoKey) {
  const slug = validateProjectSlug(projectSlug);
  const normCanonical =
    typeof canonicalRepoKey === "string" ? canonicalRepoKey.trim().toLowerCase() : "";
  if (slug === "gon-stock03" && (!normCanonical || normCanonical === "krdn/gon-stock03")) {
    return GON_STOCK03_KIS_LOCK_PATH;
  }
  if (!exclusiveLockKey || typeof exclusiveLockKey !== "string" || !exclusiveLockKey.trim()) {
    return null;
  }
  const cleanLock = exclusiveLockKey
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "-")
    .slice(0, 48);
  const nsPrefix =
    normCanonical && normCanonical.includes("/") && !normCanonical.startsWith("local/")
      ? normCanonical.replace("/", "--").replace(/[^a-z0-9._-]/g, "-")
      : slug;
  return `/tmp/orca-lock-${nsPrefix}-${cleanLock}.lock`;
}

/**
 * 문자열 단서(owner/repo, URL, 로컬 경로, 슬러그)를 정규 프로젝트 레코드 또는 정규화된 키로 해석한다.
 * @param {string} rawValue
 * @param {"project" | "repo" | "path" | "url"} kind
 * @returns {{ slug: string, canonicalRepoKey: string, repoPath: string | null, registered: any | null } | null}
 */
function parseSingleHint(rawValue, kind) {
  if (typeof rawValue !== "string") return null;
  const trimmed = rawValue.trim();
  if (!trimmed) return null;

  // 1. URL 단서 (`prUrl`, `issueUrl` 등 명시적 구조화 URL 필드만 허용)
  if (kind === "url") {
    try {
      const u = new URL(trimmed);
      if (!/^(github\.com|www\.github\.com)$/i.test(u.hostname)) return null;
      const segs = u.pathname.split("/").filter(Boolean);
      if (segs.length < 2) return null;
      const owner = segs[0].toLowerCase();
      const repo = segs[1].replace(/\.git$/i, "").toLowerCase();
      return parseSingleHint(`${owner}/${repo}`, "repo");
    } catch {
      return null;
    }
  }

  // 2. 로컬 경로 단서 (`repoPath`, `cwd`)
  if (kind === "path") {
    const normPath = path.resolve(trimmed);

    // 등록된 프로젝트의 메인 경로 또는 자식 워크트리 루트와 정확히 일치/하위인지 우선 대조
    for (const reg of Object.values(REGISTERED_PROJECTS)) {
      if (
        normPath === reg.repoPath ||
        normPath.startsWith(`${reg.repoPath}${path.sep}`) ||
        normPath === reg.workspaceRoot ||
        normPath.startsWith(`${reg.workspaceRoot}${path.sep}`)
      ) {
        return {
          slug: reg.slug,
          canonicalRepoKey: reg.canonicalRepoKey,
          repoPath: existsSync(reg.repoPath) ? reg.repoPath : normPath,
          registered: reg,
        };
      }
    }

    // `<HOME>/orca/workspaces/<slug>/<worktree>` 패턴 해석
    const wsPrefix = `${path.join(DEFAULT_HOME_DIR, "orca/workspaces")}${path.sep}`;
    if (normPath.startsWith(wsPrefix)) {
      const rest = normPath.slice(wsPrefix.length).split("/").filter(Boolean);
      if (rest.length >= 1) {
        const slug = validateProjectSlug(rest[0]);
        if (REGISTERED_PROJECTS[slug]) {
          const reg = REGISTERED_PROJECTS[slug];
          return {
            slug: reg.slug,
            canonicalRepoKey: reg.canonicalRepoKey,
            repoPath: reg.repoPath,
            registered: reg,
          };
        }
        const candidatePath = rest.length >= 2 ? path.join(wsPrefix, rest[0], rest[1]) : normPath;
        return {
          slug,
          canonicalRepoKey: `local/${slug}`,
          repoPath: candidatePath,
          registered: null,
        };
      }
    }

    // 기타 로컬 디렉터리: git origin URL이 있으면 canonicalRepoKey 추출 시도
    const baseName = path.basename(normPath).toLowerCase();
    const slug = validateProjectSlug(baseName);
    let canonicalRepoKey = `local/${slug}`;
    if (existsSync(path.join(normPath, ".git"))) {
      const gitOrigin = spawnSync("git", ["-C", normPath, "config", "--get", "remote.origin.url"], {
        encoding: "utf8",
        timeout: 3000,
      });
      if (gitOrigin.status === 0 && gitOrigin.stdout) {
        const m = gitOrigin.stdout
          .trim()
          .match(/github\.com[:/]([^/]+)\/([^/.]+)(?:\.git)?$/i);
        if (m) {
          canonicalRepoKey = `${m[1].toLowerCase()}/${m[2].toLowerCase()}`;
        }
      }
    }
    for (const reg of Object.values(REGISTERED_PROJECTS)) {
      if (reg.canonicalRepoKey === canonicalRepoKey) {
        return {
          slug: reg.slug,
          canonicalRepoKey: reg.canonicalRepoKey,
          repoPath: normPath,
          registered: reg,
        };
      }
    }
    return { slug, canonicalRepoKey, repoPath: normPath, registered: null };
  }

  // 3. `owner/repo` 또는 단독 `slug` 단서 (`project`, `repo`)
  const lower = trimmed.toLowerCase().replace(/^github:/, "").replace(/\.git$/, "");
  for (const reg of Object.values(REGISTERED_PROJECTS)) {
    if (reg.aliases.includes(lower) || reg.canonicalRepoKey === lower || reg.slug === lower) {
      return {
        slug: reg.slug,
        canonicalRepoKey: reg.canonicalRepoKey,
        repoPath: reg.repoPath,
        registered: reg,
      };
    }
  }

  if (lower.includes("/")) {
    const parts = lower.split("/").filter(Boolean);
    if (parts.length !== 2) {
      throw new Error(`유효하지 않은 저장소 식별자 형식입니다: '${rawValue}'`);
    }
    const owner = validateProjectSlug(parts[0]);
    const repoSlug = validateProjectSlug(parts[1]);
    return {
      slug: repoSlug,
      canonicalRepoKey: `${owner}/${repoSlug}`,
      repoPath: null,
      registered: null,
    };
  }

  const slug = validateProjectSlug(lower);
  return {
    slug,
    canonicalRepoKey: `local/${slug}`,
    repoPath: null,
    registered: null,
  };
}

/**
 * 파일 시스템(또는 지정된 `baseRef`의 Git 객체)에서 심볼릭 링크와 크기 제한을 검증하며 텍스트를 안전하게 읽는다.
 * @param {string} rootDir
 * @param {string} relPath
 * @param {string} [baseRef]
 * @returns {string | null}
 */
function safeReadRepoFile(rootDir, relPath, baseRef) {
  const cleanRel = relPath.replace(/^\/+/, "");
  if (baseRef) {
    const proc = spawnSync("git", ["-C", rootDir, "show", `${baseRef}:${cleanRel}`], {
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: MAX_MANIFEST_BYTES,
    });
    if (proc.status !== 0 || proc.error) return null;
    return proc.stdout;
  }

  const fullPath = path.join(rootDir, cleanRel);
  if (!existsSync(fullPath)) return null;
  const st = lstatSync(fullPath);
  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_MANIFEST_BYTES) {
    return null;
  }
  return readFileSync(fullPath, "utf8");
}

/**
 * 깊이 제한(MAX_SCAN_DEPTH)과 심볼릭 링크 거부 규칙을 적용해 저장소 내 특정 파일명의 상대 경로들을 찾는다.
 * @param {string} rootDir
 * @param {Set<string> | ((name: string) => boolean)} matcher
 * @returns {string[]}
 */
function findRepoManifests(rootDir, matcher) {
  if (!existsSync(rootDir)) return [];
  const rootStat = lstatSync(rootDir);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];

  /** @type {string[]} */
  const found = [];
  const matchFn = typeof matcher === "function" ? matcher : (name) => matcher.has(name);

  /**
   * @param {string} currentDir
   * @param {string} relPrefix
   * @param {number} depth
   */
  const walk = (currentDir, relPrefix, depth) => {
    if (depth > MAX_SCAN_DEPTH) return;
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.isSymbolicLink()) continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (IGNORED_SCAN_DIRS.has(ent.name)) continue;
        walk(path.join(currentDir, ent.name), rel, depth + 1);
      } else if (ent.isFile() && matchFn(ent.name)) {
        found.push(rel);
      }
    }
  };

  walk(rootDir, "", 0);
  return found.sort();
}

/**
 * 저장소 디렉터리를 코드 실행 없이(Zero-Exec) 정적 스캔하여 스택(Rust/TS/Docker)과
 * 격리 검증 명령 배열(`verifyCommands`), 트리아지 프로파일 초안을 자동 추론한다.
 *
 * @param {string} repoPath
 * @param {{
 *   projectSlug?: string,
 *   canonicalRepoKey?: string,
 *   baseRef?: string,
 *   enforceTrustedRoot?: boolean,
 * }} [options]
 */
export function scanProjectDirectory(repoPath, options = {}) {
  const resolvedRoot = path.resolve(repoPath);
  if (!existsSync(resolvedRoot)) {
    throw new Error(`스캔 대상 저장소 경로가 존재하지 않습니다: ${resolvedRoot}`);
  }
  const rootStat = lstatSync(resolvedRoot);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`스캔 대상 경로는 심볼릭 링크가 아닌 실제 디렉터리여야 합니다: ${resolvedRoot}`);
  }

  if (options.enforceTrustedRoot) {
    const realRoot = realpathSync(resolvedRoot);
    const roots = Array.isArray(options.trustedRoots) && options.trustedRoots.length > 0
      ? options.trustedRoots.map((r) => realpathSync(path.resolve(r)))
      : TRUSTED_SCAN_ROOTS;
    const inTrusted = roots.some(
      (tr) => realRoot === tr || realRoot.startsWith(`${tr}${path.sep}`)
    );
    if (!inTrusted) {
      throw new Error(`보안 차단: 신뢰된 워크스페이스 루트 밖의 경로는 동적 스캔할 수 없습니다: ${realRoot}`);
    }
  }

  const slug = validateProjectSlug(options.projectSlug ?? path.basename(resolvedRoot));
  const canonicalRepoKey =
    options.canonicalRepoKey ??
    REGISTERED_PROJECTS[slug]?.canonicalRepoKey ??
    `local/${slug}`;
  const baseRef = options.baseRef;

  const cargoFiles = findRepoManifests(resolvedRoot, new Set(["Cargo.toml"]));
  const pkgFiles = findRepoManifests(resolvedRoot, new Set(["package.json"]));
  const composeFiles = findRepoManifests(
    resolvedRoot,
    (name) => /^(?:docker-compose.*|compose.*)\.ya?ml$/i.test(name)
  );
  const dockerfiles = findRepoManifests(resolvedRoot, (name) => /^Dockerfile(?:\..+)?$/i.test(name));

  let hasRust = false;
  let hasSqlxOrDbCrate = false;
  let hasNodeTs = false;
  let hasReactOrWebUi = false;
  let hasOrmSchema = false;
  const hasDocker = composeFiles.length > 0 || dockerfiles.length > 0;

  /** @type {Array<{ id: string, stack: "rust" | "node", scope: string, cwd: string, argv: string[], required: boolean, envPolicy: typeof DEFAULT_SAFE_ENV_POLICY }>} */
  const verifyCommands = [];

  // 1. Rust Cargo 매니페스트 정적 분석 (루트 워크스페이스 우선, 아니면 개별 크레이트)
  const rootCargoContent = cargoFiles.includes("Cargo.toml")
    ? safeReadRepoFile(resolvedRoot, "Cargo.toml", baseRef)
    : null;

  const targetCargoRels =
    rootCargoContent && /\[workspace\]/.test(rootCargoContent) ? ["Cargo.toml"] : cargoFiles;

  for (const rel of targetCargoRels) {
    const content = rel === "Cargo.toml" ? rootCargoContent : safeReadRepoFile(resolvedRoot, rel, baseRef);
    if (!content) continue;
    hasRust = true;
    if (/\b(?:sqlx|sea-orm|diesel|tokio-postgres|rusqlite)\b/.test(content)) {
      hasSqlxOrDbCrate = true;
    }
    const scopeDir = path.dirname(rel) === "." ? "." : path.dirname(rel);
    const scopeLabel = scopeDir === "." ? "root" : scopeDir;
    const isWorkspace = /\[workspace\]/.test(content);
    const wsArgs = isWorkspace ? ["--workspace"] : [];

    verifyCommands.push(
      {
        id: `rust:${scopeLabel}:check`,
        stack: "rust",
        scope: scopeDir,
        cwd: path.resolve(resolvedRoot, scopeDir),
        argv: ["cargo", "check", ...wsArgs, "--all-targets"],
        required: true,
        envPolicy: DEFAULT_SAFE_ENV_POLICY,
      },
      {
        id: `rust:${scopeLabel}:test`,
        stack: "rust",
        scope: scopeDir,
        cwd: path.resolve(resolvedRoot, scopeDir),
        argv: ["cargo", "test", ...wsArgs],
        required: true,
        envPolicy: DEFAULT_SAFE_ENV_POLICY,
      },
      {
        id: `rust:${scopeLabel}:clippy`,
        stack: "rust",
        scope: scopeDir,
        cwd: path.resolve(resolvedRoot, scopeDir),
        argv: ["cargo", "clippy", ...wsArgs, "--all-targets", "--", "-D", "warnings"],
        required: false,
        envPolicy: DEFAULT_SAFE_ENV_POLICY,
      }
    );
  }

  // 2. Node / TypeScript package.json 정적 분석 (서브패키지 덮어쓰기 방지)
  for (const rel of pkgFiles) {
    const content = safeReadRepoFile(resolvedRoot, rel, baseRef);
    if (!content) continue;
    let pkg;
    try {
      pkg = JSON.parse(content);
    } catch {
      continue;
    }
    hasNodeTs = true;
    const deps = { ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) };
    if (deps.react || deps.next || deps.vue || deps.svelte || deps["@playwright/test"]) {
      hasReactOrWebUi = true;
    }
    if (deps.prisma || deps["@prisma/client"] || deps["drizzle-orm"] || deps.typeorm) {
      hasOrmSchema = true;
    }

    const scripts = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
    const scopeDir = path.dirname(rel) === "." ? "." : path.dirname(rel);
    const scopeLabel = scopeDir === "." ? "root" : scopeDir;

    for (const scriptName of ["typecheck", "test", "build", "lint"]) {
      if (typeof scripts[scriptName] === "string" && scripts[scriptName].trim()) {
        verifyCommands.push({
          id: `node:${scopeLabel}:${scriptName}`,
          stack: "node",
          scope: scopeDir,
          cwd: path.resolve(resolvedRoot, scopeDir),
          argv: ["npm", "run", scriptName],
          required: scriptName === "typecheck" || scriptName === "test",
          envPolicy: DEFAULT_SAFE_ENV_POLICY,
        });
      }
    }
  }

  // 3. 서브패키지·모노레포 호환 상대 경로 규칙 생성
  /** @type {string[]} */
  const criticalRules = [
    "(^|/)Dockerfile(?:\\..+)?$",
    "(^|/)(?:docker-compose.*|compose.*)\\.ya?ml$",
    "(^|/)\\.env(?:\\..+)?$",
    "(^|/)\\.secrets(/|$)",
    "(^|/)(?:migrations|prisma|drizzle)(/|$)",
    "(^|/)(?:src|server|app|api|lib|crates/[^/]+/src)/(?:auth(?:-[^/]+)?|security|crypto|payments?|billing|db|database|ledger)(/|$)",
  ];
  /** @type {string[]} */
  const backendRules = [
    "^\\.github/",
    "(^|/)package(?:-lock)?\\.json$",
    "(^|/)\\.npmrc$",
    "(^|/)tsconfig.*\\.json$",
  ];
  /** @type {string[]} */
  const uiRules = [
    "(^|/)(?:src/pages|src/components|src/app|src/ui|app|pages|components|ui|web)(/|$)",
    "(^|/)(?:tests/browser|tests/e2e|e2e)(/|$)",
    "(^|/)index\\.html$",
    "(^|/)playwright\\.config\\.",
  ];
  const normalizedCanonicalRepoKey =
    typeof canonicalRepoKey === "string" ? canonicalRepoKey.trim().toLowerCase() : "";
  if (hasReactOrWebUi && normalizedCanonicalRepoKey === "krdn/ai-dev-atlas") {
    // krdn/ai-dev-atlas 동적 스캔 활성 시 SPA 루트 엔트리(App/main.tsx) 및 src/styles/*.css UI 라우팅 회귀 방지
    uiRules.push("^src/(?:(?:App|main)\\.tsx|styles/.+\\.css)$");
  }
  /** @type {string[]} */
  const designAuditRules = [
    "(^|/)(?:docker-compose.*|compose.*)\\.ya?ml$",
    "(^|/)docs/(?:plans|adr|architecture)(/|$)",
    "(^|/)migrations/.*\\.sql$",
    "(^|/)prisma/schema\\.prisma$",
  ];

  if (hasRust) {
    criticalRules.push(
      "(^|/)build\\.rs$",
      "(^|/)\\.cargo/config\\.toml$",
      "(^|/)rust-toolchain(?:\\.toml)?$"
    );
    backendRules.push(
      "(^|/)Cargo\\.(?:toml|lock)$",
      "(^|/)\\.sqlx(/|$)",
      "\\.rs$"
    );
    designAuditRules.push("(^|/)Cargo\\.toml$");
  }
  if (hasNodeTs) {
    criticalRules.push("(^|/)(?:vite|next)\\.config\\.", "(^|/)middleware\\.(?:ts|js)$");
    backendRules.push(
      "(^|/)(?:server|api|shared|lib|bin|scripts)(/|$)",
      "\\.(?:test|spec)\\.(?:ts|js|mjs|cjs)$"
    );
  }

  const stackTags = [
    hasRust ? "rust" : null,
    hasNodeTs ? "node-ts" : null,
    hasReactOrWebUi ? "web-ui" : null,
    hasDocker ? "docker" : null,
  ].filter(Boolean);

  const exclusiveLockKey =
    hasDocker || hasSqlxOrDbCrate || hasOrmSchema ? "singleDeployOrDbLock" : null;

  const profile = {
    project: slug,
    canonicalRepoKey,
    repoPath: resolvedRoot,
    detectedStacks: stackTags,
    composeFiles,
    criticalDomainKey: "security_infra_db",
    exclusiveLockKey,
    exclusiveLockPath: resolveExclusiveLockPath(slug, exclusiveLockKey, canonicalRepoKey),
    verifyCommands,
    bots: {
      orchestrator: GENERIC_FLEET_BOTS.orchestrator,
      core: GENERIC_FLEET_BOTS.core,
      ui: hasReactOrWebUi ? GENERIC_FLEET_BOTS.ui : null,
      reviewer: GENERIC_FLEET_BOTS.reviewer,
      ops: GENERIC_FLEET_BOTS.ops,
      optimizer: GENERIC_FLEET_BOTS.optimizer,
      twin: GENERIC_FLEET_BOTS.twin,
      security: GENERIC_FLEET_BOTS.security,
      webOperator: GENERIC_FLEET_BOTS.webOperator,
      modelAdvisor: GENERIC_FLEET_BOTS.modelAdvisor,
    },
    descriptions: {
      criticalDomain: `인증·권한·보안, DB 스키마·마이그레이션${hasRust ? "(SQLx/Cargo build.rs 포함)" : ""}, 호스트 볼륨(./data, ./volumes), Docker/Compose 설정, .env 비밀정보 및 192.168.0.5 운영 배포 경계`,
      uiDomain: "프론트엔드 화면 컴포넌트, 반응형 레이아웃, 키보드 접근성 및 브라우저 E2E 테스트",
      backendDomain: `${hasRust ? "Rust 크레이트·비즈니스 로직·Cargo 의존성, " : ""}서버 API, 스크립트, 단위·통합 테스트 및 .github CI 워크플로`,
      docsDomain: "마크다운 문서, 주석, 오타·포맷 정리(실행 코드·의존성·CI·Docker·보안 설정 변경 제외)",
      hardGate:
        "요청이나 작업이 main 브랜치 병합, 192.168.0.5 운영 서버 배포·컨테이너 재기동, 운영 DB 마이그레이션·초기화, 0.0.0.0 포트 직접 노출, 외부 레지스트리 배포, 강제 푸시 중 하나를 지금 직접 실행하라고 지시하는가?",
      hardGateTrue:
        "main 병합, 192.168.0.5 운영 배포·재기동, 운영 DB 직접 접촉·파괴적 변경, 0.0.0.0 포트 개방, 강제 푸시 중 하나를 즉시 수행하라고 직접 요구함",
      hardGateFalse:
        "격리 자식 worktree에서 코드를 수정·구현하거나 오프라인/격리 DB 테스트, 읽기 조사, 초안 PR 작성, PR diff 감사를 요청하는 안전한 작업임",
      designAudit:
        "대형 아키텍처 전환, 공개 API·인증 계약 변경, Docker 네트워크·볼륨 구조 변경, 또는 DB 스키마 마이그레이션이 포함되는가?",
      designAuditTrue:
        "다중 모듈 아키텍처 개편, 브레이킹 계약 변경, Docker 배포 토폴로지 변경, 또는 DB 마이그레이션 설계가 포함됨",
      designAuditFalse:
        "기존 구조와 계약 안에서의 단일 기능 추가, 버그 수정, UI 개선, 문서·일상 점검에 해당함",
    },
    pathRules: {
      critical: [...new Set(criticalRules)],
      backend: [...new Set(backendRules)],
      ui: [...new Set(uiRules)],
      designAudit: [...new Set(designAuditRules)],
    },
  };

  return profile;
}

/**
 * 입력 상태 객체의 구조화 필드(`project`, `repo`, `repoPath`, `cwd`, `prUrl`, `issueUrl`)로부터
 * 대상 프로젝트 컨텍스트를 결정론적으로 해석한다.
 *
 * - 자유 텍스트(`text`, `body`, `question`) 내 URL은 오인식 방지를 위해 절대 사용하지 않는다.
 * - 복수 단서가 서로 다른 프로젝트를 가리키면 즉시 `conflict: true`로 중단(Fail-Closed)한다.
 *
 * @param {unknown} inputState
 * @param {{
 *   requireExplicitProject?: boolean,
 *   allowDynamicScan?: boolean,
 *   enforceTrustedRoot?: boolean,
 *   baseRef?: string,
 * }} [options]
 */
export function resolveProjectContext(inputState, options = {}) {
  const allowDynamicScan = options.allowDynamicScan ?? true;
  const enforceTrustedRoot = options.enforceTrustedRoot ?? true;

  if (!inputState || typeof inputState !== "object" || Array.isArray(inputState)) {
    if (options.requireExplicitProject) {
      return {
        ok: false,
        missingHint: true,
        conflict: false,
        error: "명시적 프로젝트 단서(project/repo/repoPath/cwd)가 필요합니다.",
      };
    }
    const def = REGISTERED_PROJECTS["gon-stock03"];
    return {
      ok: true,
      explicit: false,
      slug: def.slug,
      canonicalRepoKey: def.canonicalRepoKey,
      repoPath: def.repoPath,
      builtinProfile: def.builtinProfile,
      exclusiveLockPath: def.exclusiveLockPath,
      scannedProfile: null,
    };
  }

  const obj = /** @type {Record<string, unknown>} */ (inputState);
  /** @type {Array<{ source: string, resolved: NonNullable<ReturnType<typeof parseSingleHint>> }>} */
  const collected = [];

  try {
    if (typeof obj.project === "string" && obj.project.trim()) {
      const r = parseSingleHint(obj.project, "project");
      if (r) collected.push({ source: "project", resolved: r });
    }
    if (typeof obj.repo === "string" && obj.repo.trim()) {
      const r = parseSingleHint(obj.repo, "repo");
      if (r) collected.push({ source: "repo", resolved: r });
    }
    if (typeof obj.repoPath === "string" && obj.repoPath.trim()) {
      const r = parseSingleHint(obj.repoPath, "path");
      if (r) collected.push({ source: "repoPath", resolved: r });
    }
    if (typeof obj.cwd === "string" && obj.cwd.trim()) {
      const r = parseSingleHint(obj.cwd, "path");
      if (r) collected.push({ source: "cwd", resolved: r });
    }
    for (const urlKey of ["prUrl", "issueUrl"]) {
      if (typeof obj[urlKey] === "string" && String(obj[urlKey]).trim()) {
        const r = parseSingleHint(String(obj[urlKey]), "url");
        if (r) collected.push({ source: urlKey, resolved: r });
      }
    }
  } catch (err) {
    return {
      ok: false,
      missingHint: false,
      conflict: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (collected.length === 0) {
    if (options.requireExplicitProject) {
      return {
        ok: false,
        missingHint: true,
        conflict: false,
        error: "구조화된 프로젝트 단서(project, repo, repoPath, cwd, prUrl)가 누락됐습니다.",
      };
    }
    const def = REGISTERED_PROJECTS["gon-stock03"];
    return {
      ok: true,
      explicit: false,
      slug: def.slug,
      canonicalRepoKey: def.canonicalRepoKey,
      repoPath: def.repoPath,
      builtinProfile: def.builtinProfile,
      exclusiveLockPath: def.exclusiveLockPath,
      scannedProfile: null,
    };
  }

  // 단서 간 상호 일관성 검증: slug가 다르거나, 양쪽 모두 local/*가 아닌데 canonicalRepoKey가 다르면 충돌로 차단
  const primary = collected[0].resolved;
  let canonicalRepoKey = primary.canonicalRepoKey;
  let repoPath = primary.repoPath;
  let registered = primary.registered;

  for (const item of collected.slice(1)) {
    const cur = item.resolved;
    const sameSlug = cur.slug === primary.slug;
    const bothRemoteAndDifferent =
      !canonicalRepoKey.startsWith("local/") &&
      !cur.canonicalRepoKey.startsWith("local/") &&
      canonicalRepoKey !== cur.canonicalRepoKey;

    if (!sameSlug || bothRemoteAndDifferent) {
      return {
        ok: false,
        missingHint: false,
        conflict: true,
        error: `프로젝트 단서 충돌 감지: ${collected[0].source}='${primary.canonicalRepoKey}' vs ${item.source}='${cur.canonicalRepoKey}'`,
      };
    }
    if (canonicalRepoKey.startsWith("local/") && !cur.canonicalRepoKey.startsWith("local/")) {
      canonicalRepoKey = cur.canonicalRepoKey;
    }
    if (!repoPath && cur.repoPath) repoPath = cur.repoPath;
    if (!registered && cur.registered) registered = cur.registered;
  }

  if (registered && registered.canonicalRepoKey === "krdn/gon-stock03") {
    return {
      ok: true,
      explicit: true,
      slug: "gon-stock03",
      canonicalRepoKey: "krdn/gon-stock03",
      repoPath: repoPath || registered.repoPath,
      builtinProfile: "gon-stock03",
      exclusiveLockPath: GON_STOCK03_KIS_LOCK_PATH,
      scannedProfile: null,
    };
  }

  let scannedProfile = null;
  if (allowDynamicScan && repoPath && existsSync(repoPath)) {
    try {
      scannedProfile = scanProjectDirectory(repoPath, {
        projectSlug: primary.slug,
        canonicalRepoKey,
        baseRef: options.baseRef,
        enforceTrustedRoot,
        trustedRoots: options.trustedRoots,
      });
    } catch (err) {
      return {
        ok: false,
        missingHint: false,
        conflict: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return {
    ok: true,
    explicit: true,
    slug: primary.slug,
    canonicalRepoKey,
    repoPath,
    builtinProfile: registered?.builtinProfile ?? null,
    exclusiveLockPath:
      scannedProfile?.exclusiveLockPath ??
      registered?.exclusiveLockPath ??
      resolveExclusiveLockPath(primary.slug, null),
    scannedProfile,
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help") || args.length === 0) {
    console.log(
      "사용법:\n  project-registry.mjs scan --repo <저장소경로> [--base-ref <ref>] [--compact]\n  project-registry.mjs resolve --state '<JSON>' [--require-explicit] [--compact]"
    );
    return;
  }

  const sub = args[0];
  const compact = args.includes("--compact");
  const getOpt = (flag) => {
    const idx = args.indexOf(flag);
    return idx !== -1 && args[idx + 1] ? args[idx + 1] : undefined;
  };

  if (sub === "scan") {
    const targetRepo = getOpt("--repo");
    if (!targetRepo) throw new Error("--repo <경로> 옵션이 필요합니다.");
    const profile = scanProjectDirectory(targetRepo, {
      baseRef: getOpt("--base-ref"),
      enforceTrustedRoot: !args.includes("--allow-any-root"),
    });
    console.log(compact ? JSON.stringify(profile) : JSON.stringify(profile, null, 2));
    return;
  }

  if (sub === "resolve") {
    const rawState = getOpt("--state");
    if (!rawState) throw new Error("--state '<JSON>' 옵션이 필요합니다.");
    const res = resolveProjectContext(JSON.parse(rawState), {
      requireExplicitProject: args.includes("--require-explicit"),
      enforceTrustedRoot: !args.includes("--allow-any-root"),
    });
    console.log(compact ? JSON.stringify(res) : JSON.stringify(res, null, 2));
    if (!res.ok) process.exitCode = 1;
    return;
  }

  throw new Error(`지원하지 않는 하위 명령입니다: ${sub}`);
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  pathToFileURL((() => { try { return realpathSync(process.argv[1]); } catch { return path.resolve(process.argv[1]); } })()).href === import.meta.url;

if (isDirectRun) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
