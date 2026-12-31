#!/usr/bin/env node
/**
 * 경계 강제 자식 프로세스 실행기 · `bwrap` 커널 샌드박스 · 변이 어댑터 모듈 (`rsi-exec.mjs`).
 *
 * 핵심 불변식 (2차 적대적 교차 감사 보완):
 * 1. `runBoundedProcess`: `shell: false`, `detached: true` 프로세스 그룹 실행, 단조 시계 타임아웃,
 *    stdout/stderr 바이트 상한 절단, 그룹 종료 `await` 완료 확인 및 비좀비 잔류 프로세스(`lingeringProcesses`) 보고.
 * 2. `buildBwrapArgs` 마운트 순서 & 호스트 소켓 차단:
 *    - `--ro-bind / /` → 부모 컨테이너 은닉 → `roBinds` → `writable` 바인드 → **맨 마지막에 `/run`(및 `/var/run`) 소켓 전체 tmpfs 마스킹,
 *      모든 비-조상 `hidePaths`(Holdout 원본·스냅샷·민감 `$HOME` 경로; 심볼릭 링크는 실경로 해석 마스킹), `node_modules` 읽기 전용 잠금, `.git` 읽기 전용 바인드** 순서로 배치해
 *      상위 바인드가 은닉 경계를 절대 덮어쓰지 못하게 하고 `docker.sock`·`systemd`·`keyring` 접근을 원천 차단한다.
 * 3. `buildMutationEnv`: `TMPDIR="/tmp"` 고정 및 `GH_*`/`GITHUB_*`/`ORCA_*`/`SSH_AUTH_SOCK`/`NODE_OPTIONS` 차단.
 */

import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

import { buildSafeExecEnv, DEFAULT_SAFE_ENV_POLICY } from "./project-registry.mjs";
import { verifyScopeFence } from "./rsi-climber.mjs";
import {
  HARDENED_GIT_ENV_OVERRIDES,
  normalizeRepoPath,
  readRegularFileNoFollow,
  RSI_HARD_FORBIDDEN,
  sanitizeSubject,
  sha256Hex,
} from "./rsi-guard.mjs";

/** 변이·평가 자식 프로세스에 절대 전달할 수 없는 환경변수 키 정규식 */
export const FORBIDDEN_MUTATION_ENV_RE =
  /^(?:GH_|GITHUB_|ORCA_|SSH_AUTH_SOCK$|SSH_AGENT_PID$|GPG_|GNUPGHOME$|NODE_OPTIONS$|NPM_CONFIG_|npm_config_|LD_PRELOAD$|LD_LIBRARY_PATH$|DATABASE_URL$|.*_DATABASE_URL$|.*_TOKEN$|.*_SECRET$|.*_PASSWORD$|.*_API_KEY$|.*_PRIVATE_KEY$|INFISICAL_|KIS_)/;

/** 기본 stdin 최대 허용 바이트 (256 KiB) */
export const DEFAULT_MAX_STDIN_BYTES = 256 * 1024;

/** 기본 stdout 최대 허용 바이트 (2 MiB) */
export const DEFAULT_MAX_STDOUT_BYTES = 2 * 1024 * 1024;

/** 기본 stderr 최대 허용 바이트 (512 KiB) */
export const DEFAULT_MAX_STDERR_BYTES = 512 * 1024;

/**
 * `$HOME` 전체가 `--tmpfs`로 마스킹된 뒤 개발 도구 실행을 위해 읽기 전용(`--ro-bind`)으로만 다시 열 수 있는
 * 사용자 런타임 툴체인 상대 경로 허용 목록(자격증명·소켓 디렉터리는 절대 포함하지 않음).
 */
const ALLOWED_HOME_TOOLCHAIN_REL_DIRS = [
  ".nvm",
  ".volta",
  ".fnm",
  ".asdf",
  ".cargo/bin",
  ".rustup",
  ".local/bin",
];

/**
 * 샌드박스 내부에서 기본 은닉되어야 하는 대표 경로 목록을 반환한다(정적 검증 및 최후미 봉인 보조용).
 * 실제 런타임 격리에서는 `$HOME`, `/tmp`, `/run`, `/var/run`, `/mnt/data/tmp`, 호스트 `TMPDIR` 전체가
 * 기본 `--tmpfs`로 백지화(Default-Deny)된다.
 *
 * @param {{
 *   homeDir?: string,
 *   uid?: number,
 *   runDir?: string | null,
 *   holdoutDir?: string | null,
 *   holdoutSnapDir?: string | null,
 *   externalHoldoutPaths?: string[],
 * }} [opts]
 * @returns {string[]}
 */
export function getDefaultSandboxHidePaths(opts = {}) {
  const homeDir = path.resolve(opts.homeDir || process.env.GON_ORCA_BOTS_HOME || os.homedir());
  const uid =
    typeof opts.uid === "number"
      ? opts.uid
      : typeof process.getuid === "function"
        ? process.getuid()
        : 1000;

  const list = [
    "/run",
    `/run/user/${uid}`,
    `/run/user/${uid}/bus`,
    path.join(homeDir, ".config/gh"),
    path.join(homeDir, ".config/orca"),
    path.join(homeDir, ".config/rclone"),
    path.join(homeDir, ".config/gcloud"),
    path.join(homeDir, ".git-credentials"),
    path.join(homeDir, ".netrc"),
    path.join(homeDir, ".npmrc"),
    path.join(homeDir, ".ssh"),
    path.join(homeDir, ".gnupg"),
    path.join(homeDir, ".aws"),
    path.join(homeDir, ".azure"),
    path.join(homeDir, ".kube"),
    path.join(homeDir, ".docker"),
    path.join(homeDir, ".claude"),
    path.join(homeDir, ".gemini"),
    path.join(homeDir, ".orca"),
    path.join(homeDir, ".codex"),
    path.join(homeDir, ".local/state/gon-orca-bots"),
  ];

  try {
    if (existsSync("/var/run")) {
      const realVarRun = realpathSync("/var/run");
      if (realVarRun !== "/run") {
        list.push(realVarRun);
      }
    }
  } catch {
    // 무시
  }

  if (opts.runDir) list.push(path.resolve(opts.runDir));
  if (opts.holdoutDir) list.push(path.resolve(opts.holdoutDir));
  if (opts.holdoutSnapDir) list.push(path.resolve(opts.holdoutSnapDir));
  for (const ext of opts.externalHoldoutPaths || []) {
    if (ext) list.push(path.resolve(ext));
  }
  return [...new Set(list)];
}

/**
 * 현재 호스트에서 `bwrap`(bubblewrap) 샌드박스가 실제로 동작 가능한지 프로브 실행으로 검증한다.
 *
 * @param {{ bwrapBin?: string }} [options]
 * @returns {{ available: boolean, backend: "bwrap" | null, bwrapBin: string, reason: string | null }}
 */
export function detectSandbox(options = {}) {
  const bwrapBin = options.bwrapBin || "bwrap";
  const res = spawnSync(
    bwrapBin,
    [
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--tmpfs",
      "/tmp",
      "--tmpfs",
      "/run",
      "--unshare-pid",
      "--unshare-ipc",
      "--unshare-uts",
      "--die-with-parent",
      "--new-session",
      "--",
      process.execPath,
      "-e",
      "process.exit(0)",
    ],
    {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

  if (res.error) {
    return {
      available: false,
      backend: null,
      bwrapBin,
      reason: `bwrap 실행 불가: ${res.error.message}`,
    };
  }
  if (res.status !== 0) {
    return {
      available: false,
      backend: null,
      bwrapBin,
      reason: `bwrap 프로브 실패(code=${res.status}): ${(res.stderr || "").trim().slice(0, 240)}`,
    };
  }
  return {
    available: true,
    backend: "bwrap",
    bwrapBin,
    reason: null,
  };
}

/**
 * 은닉 대상 경로의 실제 타깃 경로와 `bwrap` 마운트 인자를 계산한다.
 * 심볼릭 링크인 경우 `realpathSync`로 실경로를 해석해 마스킹한다.
 *
 * @param {string} hideAbs
 * @param {boolean} assumeExistingDirs
 * @returns {{ resolvedTarget: string | null, mountArgs: string[] }}
 */
function resolveHideTargetAndArgs(hideAbs, assumeExistingDirs) {
  if (assumeExistingDirs) {
    return { resolvedTarget: hideAbs, mountArgs: ["--tmpfs", hideAbs] };
  }

  let lst = null;
  try {
    lst = lstatSync(hideAbs);
  } catch {
    return { resolvedTarget: null, mountArgs: [] };
  }

  if (lst.isSymbolicLink()) {
    let realTarget = null;
    try {
      realTarget = realpathSync(hideAbs);
    } catch {
      return { resolvedTarget: null, mountArgs: [] };
    }
    let targetStat = null;
    try {
      targetStat = lstatSync(realTarget);
    } catch {
      return { resolvedTarget: null, mountArgs: [] };
    }
    if (targetStat.isDirectory()) {
      return { resolvedTarget: realTarget, mountArgs: ["--tmpfs", realTarget] };
    }
    return { resolvedTarget: realTarget, mountArgs: ["--ro-bind", "/dev/null", realTarget] };
  }

  if (lst.isDirectory()) {
    return { resolvedTarget: hideAbs, mountArgs: ["--tmpfs", hideAbs] };
  }
  return { resolvedTarget: hideAbs, mountArgs: ["--ro-bind", "/dev/null", hideAbs] };
}

/** 단독 `buildBwrapArgs` 호출로 생성된 비공개 임시 디렉터리(프로세스 종료 시 일괄 회수) */
const activeStandaloneSandboxTempDirs = new Set();
let standaloneExitHookRegistered = false;

/**
 * 단독 `buildBwrapArgs` 호출로 생성된 임시 디렉터리를 프로세스 종료 훅에 등록한다.
 * @param {string} dirPath
 */
function registerStandaloneTempDirCleanup(dirPath) {
  activeStandaloneSandboxTempDirs.add(dirPath);
  if (standaloneExitHookRegistered) return;
  standaloneExitHookRegistered = true;
  process.once("exit", () => {
    for (const d of activeStandaloneSandboxTempDirs) {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {
        // 프로세스 종료 시점 최선 정리
      }
    }
    activeStandaloneSandboxTempDirs.clear();
  });
}

/**
 * 따옴표 바깥의 Git 설정 주석(`#`, `;`)을 제거하고 양끝 공백 및 감싼 큰따옴표를 벗긴다.
 * @param {string} rawVal
 * @returns {string}
 */
function stripGitConfigValue(rawVal) {
  let inQuotes = false;
  let escaped = false;
  let out = "";
  for (let i = 0; i < rawVal.length; i += 1) {
    const ch = rawVal[i];
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && (ch === "#" || ch === ";")) {
      break;
    }
    out += ch;
  }
  return out.trim();
}

/**
 * 심볼릭 링크를 따라가지 않고 Git `config` 파일에서 `extensions.objectformat` 및 `core.worktree` 값을 파싱한다.
 *
 * @param {string | null | undefined} cfgFilePath
 * @returns {{ objectFormat: string | null, coreWorktree: string | null }}
 */
function parseGitConfigMetadata(cfgFilePath) {
  if (!cfgFilePath) return { objectFormat: null, coreWorktree: null };
  let raw = "";
  try {
    const lst = lstatSync(cfgFilePath);
    if (!lst.isFile() || lst.isSymbolicLink()) {
      return { objectFormat: null, coreWorktree: null };
    }
    raw = readFileSync(cfgFilePath, "utf8");
  } catch {
    return { objectFormat: null, coreWorktree: null };
  }

  let section = "";
  let subsection = "";
  /** @type {string | null} */
  let objectFormat = null;
  /** @type {string | null} */
  let coreWorktree = null;

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    const secMatch = trimmed.match(/^\[\s*([a-zA-Z0-9-]+)(?:\s+"([^"]*)")?\s*\]/);
    if (secMatch) {
      section = secMatch[1].toLowerCase();
      subsection = (secMatch[2] ?? "").trim();
      continue;
    }
    const eqIdx = trimmed.indexOf("=");
    if (eqIdx === -1) continue;
    const key = trimmed.slice(0, eqIdx).trim().toLowerCase();
    const val = stripGitConfigValue(trimmed.slice(eqIdx + 1));
    if (section === "extensions" && subsection === "" && key === "objectformat" && val) {
      objectFormat = val.toLowerCase();
    } else if (section === "core" && subsection === "" && key === "worktree" && val) {
      coreWorktree = val;
    }
  }

  return { objectFormat, coreWorktree };
}

/**
 * 명시적 또는 자동 해석된 `gitCommonDir`·`gitDir`로부터 SHA-256 객체 저장소 여부를 판별한다(Astra Major 1 & Claude Minor 4).
 *
 * @param {string | null} gitCommonDir
 * @param {string | null} gitDir
 * @param {string} worktreeAbs
 * @returns {boolean}
 */
function detectGitRepoIsSha256(gitCommonDir, gitDir, worktreeAbs) {
  const candidates = [
    gitCommonDir ? path.join(gitCommonDir, "config") : null,
    gitDir && gitDir !== gitCommonDir ? path.join(gitDir, "config") : null,
  ].filter(Boolean);

  for (const cfgPath of candidates) {
    const { objectFormat } = parseGitConfigMetadata(cfgPath);
    if (objectFormat === "sha256") return true;
    if (objectFormat === "sha1") return false;
  }

  const probeGitDir = gitDir || gitCommonDir;
  if (probeGitDir && existsSync(probeGitDir)) {
    try {
      const res = spawnSync(
        "git",
        [
          `--git-dir=${probeGitDir}`,
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "core.fsmonitor=false",
          "rev-parse",
          "--show-object-format",
        ],
        {
          cwd: existsSync(worktreeAbs) ? worktreeAbs : undefined,
          encoding: "utf8",
          timeout: 3000,
          env: {
            PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
            HOME: "/nonexistent",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_TERMINAL_PROMPT: "0",
            GIT_OPTIONAL_LOCKS: "0",
          },
        }
      );
      if (res.status === 0 && (res.stdout || "").trim().toLowerCase() === "sha256") {
        return true;
      }
    } catch {
      // 무시
    }
  }
  return false;
}

/**
 * 링크 워크트리의 공통 Git 디렉터리(`gitCommonDir`)로부터 별도의 외부 메인 체크아웃 루트를 해석한다(Claude G1).
 *
 * @param {string | null} gitCommonDir
 * @param {string} worktreeAbs
 * @returns {string | null}
 */
function resolveExternalMainCheckoutDir(gitCommonDir, worktreeAbs) {
  if (!gitCommonDir) return null;
  let candidate = null;
  const { coreWorktree } = parseGitConfigMetadata(path.join(gitCommonDir, "config"));
  if (coreWorktree) {
    candidate = path.resolve(gitCommonDir, coreWorktree);
  } else if (path.basename(gitCommonDir) === ".git") {
    candidate = path.dirname(gitCommonDir);
  }
  if (!candidate) return null;
  try {
    const resolved = existsSync(candidate) ? realpathSync(candidate) : path.resolve(candidate);
    if (resolved === "/" || resolved === worktreeAbs) return null;
    if (existsSync(resolved) && !lstatSync(resolved).isDirectory()) return null;
    return resolved;
  } catch {
    return null;
  }
}

/**
 * 비공개 임시 디렉터리 내부에 심볼릭 링크를 허용하지 않고 배타적(`wx`, `0o400`)으로 읽기 전용 정규 파일을 생성·검증한다.
 *
 * @param {string} filePath
 * @param {string} content
 * @param {number | null} expectedUid
 */
function writeVerifiedExclusiveReadOnlyFile(filePath, content, expectedUid) {
  const buf = Buffer.from(content, "utf8");
  const fd = openSync(filePath, "wx", 0o400);
  try {
    let offset = 0;
    while (offset < buf.length) {
      offset += writeSync(fd, buf, offset, buf.length - offset);
    }
  } finally {
    closeSync(fd);
  }
  chmodSync(filePath, 0o400);

  const st = lstatSync(filePath);
  if (!st.isFile() || st.isSymbolicLink()) {
    throw new Error(`비공개 보조 파일이 정규 파일이 아닙니다: ${filePath}`);
  }
  if (expectedUid !== null && st.uid !== expectedUid) {
    throw new Error(`비공개 보조 파일 소유자(uid=${st.uid})가 실행 주체(${expectedUid})와 일치하지 않습니다.`);
  }
  if ((st.mode & 0o777) !== 0o400) {
    throw new Error(`비공개 보조 파일 권한(${(st.mode & 0o777).toString(8)})이 0400이 아닙니다.`);
  }
  if (readFileSync(filePath, "utf8") !== content) {
    throw new Error("비공개 보조 파일 본문 무결성 검증에 실패했습니다.");
  }
}

/**
 * 실행마다 격리된 비공개 `mkdtempSync`(`0o700`) 디렉터리에 무해화 Git 설정 파일 및 읽기 전용 빈 마스킹 파일을
 * 배타 생성하고 검증한다. 생성·권한·내용 검증 중 어느 하나라도 실패하면 예외를 삼키지 않고 즉시 중단한다(Claude Minor 3 = Astra Major 2).
 *
 * @param {{
 *   needSanitizedGitConfig: boolean,
 *   isSha256: boolean,
 *   needEmptyRoFile: boolean,
 *   baseTmpDir?: string | null,
 * }} opts
 * @returns {{
 *   tempDir: string | null,
 *   sanitizedGitConfigPath: string | null,
 *   emptyRoFilePath: string | null,
 *   cleanup: () => void,
 * }}
 */
function createPrivateSandboxAuxFiles(opts) {
  if (!opts.needSanitizedGitConfig && !opts.needEmptyRoFile) {
    return {
      tempDir: null,
      sanitizedGitConfigPath: null,
      emptyRoFilePath: null,
      cleanup: () => {},
    };
  }

  const baseTmp = opts.baseTmpDir ? path.resolve(opts.baseTmpDir) : os.tmpdir();
  const expectedUid = typeof process.getuid === "function" ? process.getuid() : null;
  /** @type {string | null} */
  let tempDir = null;

  try {
    tempDir = mkdtempSync(path.join(baseTmp, "orca-rsi-gitcfg-"));
    chmodSync(tempDir, 0o700);
    const dirStat = lstatSync(tempDir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) {
      throw new Error("비공개 임시 경로가 정규 디렉터리가 아닙니다.");
    }
    if (expectedUid !== null && dirStat.uid !== expectedUid) {
      throw new Error(`비공개 임시 디렉터리 소유자(uid=${dirStat.uid}) 불일치`);
    }
    if ((dirStat.mode & 0o777) !== 0o700) {
      throw new Error(`비공개 임시 디렉터리 권한(${(dirStat.mode & 0o777).toString(8)})이 0700이 아닙니다.`);
    }

    /** @type {string | null} */
    let sanitizedGitConfigPath = null;
    if (opts.needSanitizedGitConfig) {
      const body = opts.isSha256
        ? "[core]\n\trepositoryformatversion = 1\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n[extensions]\n\tobjectformat = sha256\n"
        : "[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = false\n\tlogallrefupdates = true\n";
      sanitizedGitConfigPath = path.join(tempDir, "gitconfig");
      writeVerifiedExclusiveReadOnlyFile(sanitizedGitConfigPath, body, expectedUid);
    }

    /** @type {string | null} */
    let emptyRoFilePath = null;
    if (opts.needEmptyRoFile) {
      emptyRoFilePath = path.join(tempDir, "empty");
      writeVerifiedExclusiveReadOnlyFile(emptyRoFilePath, "", expectedUid);
    }

    const dirToClean = tempDir;
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      activeStandaloneSandboxTempDirs.delete(dirToClean);
      try {
        rmSync(dirToClean, { recursive: true, force: true });
      } catch {
        // 무시
      }
    };

    return {
      tempDir: dirToClean,
      sanitizedGitConfigPath,
      emptyRoFilePath,
      cleanup,
    };
  } catch (cause) {
    if (tempDir) {
      try {
        rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // 정리 실패 무시 후 원인 예외 전파
      }
    }
    const err = new Error(
      `샌드박스 비공개 Git 설정 파일 생성 실패: ${cause instanceof Error ? cause.message : String(cause)}`
    );
    err.code = "SANDBOX_GITCONFIG_INIT_FAILED";
    throw err;
  }
}

/**
 * 호스트에서 하드닝된 Git 조회로 워크트리의 실제 `gitDir`·`gitCommonDir`·외부 메인 체크아웃·객체 형식(`sha256` 여부)을 해석한다.
 * 명시적 `gitDir`·`gitCommonDir`이 전달된 경우에도 실제 저장소 `objectformat`을 검사해 보존한다(Claude Minor 4 = Astra Major 1).
 *
 * @param {string} worktreeAbs
 * @param {string | null | undefined} explicitGitDir
 * @param {string | null | undefined} explicitGitCommonDir
 * @returns {{ gitDir: string | null, gitCommonDir: string | null, mainCheckoutDir: string | null, isSha256: boolean }}
 */
function resolveWorktreeGitDirs(worktreeAbs, explicitGitDir, explicitGitCommonDir) {
  if (explicitGitDir && explicitGitCommonDir) {
    try {
      const gd = existsSync(explicitGitDir)
        ? realpathSync(path.resolve(explicitGitDir))
        : path.resolve(explicitGitDir);
      const gcd = existsSync(explicitGitCommonDir)
        ? realpathSync(path.resolve(explicitGitCommonDir))
        : path.resolve(explicitGitCommonDir);
      const isSha256 = detectGitRepoIsSha256(gcd, gd, worktreeAbs);
      const mainCheckoutDir = resolveExternalMainCheckoutDir(gcd, worktreeAbs);
      return { gitDir: gd, gitCommonDir: gcd, mainCheckoutDir, isSha256 };
    } catch {
      return { gitDir: null, gitCommonDir: null, mainCheckoutDir: null, isSha256: false };
    }
  }

  const dotGit = path.join(worktreeAbs, ".git");
  if (!existsSync(dotGit)) {
    return { gitDir: null, gitCommonDir: null, mainCheckoutDir: null, isSha256: false };
  }

  try {
    const res = spawnSync(
      "git",
      [
        "-C",
        worktreeAbs,
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.fsmonitor=false",
        "rev-parse",
        "--git-dir",
        "--git-common-dir",
        "--show-object-format",
      ],
      {
        encoding: "utf8",
        timeout: 5000,
        env: {
          PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
          HOME: "/nonexistent",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
          GIT_TERMINAL_PROMPT: "0",
          GIT_OPTIONAL_LOCKS: "0",
        },
      }
    );
    if (res.status !== 0 || !res.stdout) {
      return { gitDir: null, gitCommonDir: null, mainCheckoutDir: null, isSha256: false };
    }
    const lines = res.stdout
      .trim()
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    if (lines.length < 2) {
      return { gitDir: null, gitCommonDir: null, mainCheckoutDir: null, isSha256: false };
    }
    const gd = realpathSync(path.resolve(worktreeAbs, lines[0]));
    const gcd = realpathSync(path.resolve(worktreeAbs, lines[1]));
    const isSha256 = lines[2] === "sha256" || detectGitRepoIsSha256(gcd, gd, worktreeAbs);
    const mainCheckoutDir = resolveExternalMainCheckoutDir(gcd, worktreeAbs);
    return { gitDir: gd, gitCommonDir: gcd, mainCheckoutDir, isSha256 };
  } catch {
    return { gitDir: null, gitCommonDir: null, mainCheckoutDir: null, isSha256: false };
  }
}

/**
 * `$HOME` 후보 디렉터리들이 `--tmpfs`로 초기화된 뒤 허용 목록에 있는 런타임 툴체인 디렉터리만 선별 반환한다.
 *
 * @param {string[]} homeDirs
 * @param {boolean} assumeExisting
 * @returns {string[]}
 */
function resolveHomeToolchainAllowlist(homeDirs, assumeExisting) {
  if (assumeExisting) return [];
  /** @type {string[]} */
  const allowed = [];
  for (const homeDirAbs of homeDirs) {
    for (const rel of ALLOWED_HOME_TOOLCHAIN_REL_DIRS) {
      const candidate = path.join(homeDirAbs, rel);
      try {
        if (existsSync(candidate)) {
          const real = realpathSync(candidate);
          if (lstatSync(real).isDirectory()) {
            allowed.push(real);
          }
        }
      } catch {
        // 무시
      }
    }
    // 현재 Node 실행 바이너리가 해당 홈 하위에 설치된 경우 해당 설치 디렉터리(bin의 부모)만 읽기 전용 개방
    try {
      const realExec = realpathSync(process.execPath);
      if (realExec.startsWith(`${homeDirAbs}${path.sep}`)) {
        const nodeInstallRoot = path.dirname(path.dirname(realExec));
        if (
          nodeInstallRoot.startsWith(`${homeDirAbs}${path.sep}`) &&
          nodeInstallRoot !== homeDirAbs
        ) {
          allowed.push(nodeInstallRoot);
        }
      }
    } catch {
      // 무시
    }
  }
  return [...new Set(allowed)];
}

/**
 * `bwrap` 커널 격리 실행 인자 배열과 실행별 비공개 보조 디렉터리 정리 핸들을 준비한다.
 *
 * 절대 불변 마운트 순서 (4차 감사 완결):
 * 1. `--ro-bind / /` · `--dev /dev` · `--proc /proc`
 * 2. **전역 기본 은닉(Default-Deny `--tmpfs`)**: `/tmp`, `/run`, `/var/run`(실경로), `/var/tmp`, `/mnt/data/tmp`,
 *    호스트 `process.env.TMPDIR`(`!= /tmp`), 그리고 **`profile.homeDir` ∪ `process.env.HOME` ∪ `os.homedir()` ∪ `os.userInfo().homedir` 합집합 전체**를
 *    빈 `--tmpfs`로 덮어 별도 `HOME` 실행 시에도 OS 계정 홈을 빠짐없이 차단한다(Astra Major 1).
 * 3. 노출 대상 조상 초기화 후, `$HOME` 필수 툴체인 Allowlist · `authRoBinds` · `roBinds` ·
 *    `worktree`(`maskWorktree: true`일 때는 `--tmpfs`로 워크트리 비가시화) · `writableExtra`를 마운트한다.
 * 4. `exposeGitMetadata: true`(변이기 전용)일 때만 `.git` 및 링크 워크트리의 `gitCommonDir`·`gitDir`을 읽기 전용(`--ro-bind`)으로 열고
 *    실행별 비공개 `mkdtempSync` 디렉터리에 배타 생성된 무해 스냅샷(`objectformat` 보존)으로 `config`·`config.worktree`를 덮는다.
 *    반대로 기본값 `exposeGitMetadata: false`(`subject` 평가기 포함)에서는 Git 메타데이터 재노출을 금지하고
 *    `.git`·`gitDir`·`gitCommonDir` 및 외부 메인 체크아웃까지 최후미에서 빈 읽기 전용 마운트(`EROFS`)로 봉인해
 *    `git show HEAD:eval/scorer.mjs`나 객체 저장소 직접 읽기를 통한 채점 정답 유출을 원천 차단한다(Claude G1 = Astra Blocker 1).
 * 5. **최후미 절대 봉인**: 모든 노출·Git·`node_modules` 바인드가 끝난 맨 마지막에 비밀 `hidePaths`(Holdout 원본·스냅샷 등)를 마스킹한다!
 *
 * @param {{
 *   worktree: string,
 *   gitDir?: string | null,
 *   gitCommonDir?: string | null,
 *   exposeGitMetadata?: boolean,
 *   readOnlyWorktree?: boolean,
 *   maskWorktree?: boolean,
 *   protectWorktreeNodeModules?: boolean,
 *   authRoBinds?: string[],
 *   writableExtra?: string[],
 *   roBinds?: string[],
 *   hidePaths?: string[],
 *   externalHoldoutPaths?: string[],
 *   shareNet?: boolean,
 *   homeDir?: string,
 *   uid?: number,
 *   runDir?: string | null,
 *   holdoutDir?: string | null,
 *   holdoutSnapDir?: string | null,
 *   hostTmpDir?: string | null,
 *   auxBaseTmpDir?: string | null,
 *   assumeExistingDirs?: boolean,
 * }} profile
 * @returns {{ args: string[], tempDir: string | null, cleanup: () => void }}
 */
function prepareBwrapSandbox(profile) {
  if (!profile || typeof profile.worktree !== "string" || !profile.worktree.trim()) {
    throw new Error("buildBwrapArgs: worktree 절대 경로가 필요합니다.");
  }
  const assumeExisting = Boolean(profile.assumeExistingDirs);
  const worktreeAbs =
    !assumeExisting && existsSync(profile.worktree)
      ? realpathSync(path.resolve(profile.worktree))
      : path.resolve(profile.worktree);
  const dotGitAbs = path.join(worktreeAbs, ".git");
  const exposeGitMetadata = Boolean(profile.exposeGitMetadata);
  const readOnlyWorktree = Boolean(profile.readOnlyWorktree);
  const maskWorktree = Boolean(profile.maskWorktree);
  const shareNet = Boolean(profile.shareNet);
  const egressSocketPath =
    typeof profile.egressSocketPath === "string" && profile.egressSocketPath.trim()
      ? !assumeExisting && existsSync(profile.egressSocketPath)
        ? realpathSync(path.resolve(profile.egressSocketPath))
        : path.resolve(profile.egressSocketPath)
      : null;
  const egressBridgePath =
    typeof profile.egressBridgePath === "string" && profile.egressBridgePath.trim()
      ? !assumeExisting && existsSync(profile.egressBridgePath)
        ? realpathSync(path.resolve(profile.egressBridgePath))
        : path.resolve(profile.egressBridgePath)
      : null;
  if (egressSocketPath && shareNet) {
    const err = new Error(
      "계약 보안 위반: egressSocketPath 사용 시 shareNet: true는 금지되며 --unshare-net이 필수입니다."
    );
    err.code = "EGRESS_REQUIRES_UNSHARE_NET";
    throw err;
  }
  const protectNodeModules = profile.protectWorktreeNodeModules ?? true;

  // Astra Major 1: 설정된 HOME뿐 아니라 os.homedir(), os.userInfo().homedir, process.env.HOME의 실경로를 모두 합집합으로 은닉!
  let osUserHome = "";
  try {
    osUserHome = os.userInfo().homedir || "";
  } catch {
    osUserHome = "";
  }
  const rawPrimaryHome = profile.homeDir || process.env.GON_ORCA_BOTS_HOME || os.homedir();
  const primaryHomeAbs =
    !assumeExisting && existsSync(rawPrimaryHome)
      ? realpathSync(path.resolve(rawPrimaryHome))
      : path.resolve(rawPrimaryHome);

  /** @type {string[]} */
  const allHomeDirs = [];
  for (const cand of [
    profile.homeDir,
    process.env.GON_ORCA_BOTS_HOME,
    process.env.HOME,
    os.homedir(),
    osUserHome,
  ]) {
    if (!cand || typeof cand !== "string" || !cand.trim()) continue;
    const absCand = path.resolve(cand.trim());
    if (absCand === "/") continue;
    if (assumeExisting) {
      allHomeDirs.push(absCand);
    } else if (existsSync(absCand)) {
      try {
        const realCand = realpathSync(absCand);
        if (realCand !== "/") allHomeDirs.push(realCand);
      } catch {
        // 무시
      }
      allHomeDirs.push(absCand);
    }
  }
  const uniqueHomeDirs = [...new Set(allHomeDirs)];

  const explicitRoBinds = (profile.roBinds || [])
    .filter(Boolean)
    .map((p) => (!assumeExisting && existsSync(p) ? realpathSync(path.resolve(p)) : path.resolve(p)));
  const explicitAuthRoBinds = (profile.authRoBinds || [])
    .filter(Boolean)
    .map((p) => (!assumeExisting && existsSync(p) ? realpathSync(path.resolve(p)) : path.resolve(p)));
  const explicitRwBinds = (profile.writableExtra || [])
    .filter(Boolean)
    .map((p) => (!assumeExisting && existsSync(p) ? realpathSync(path.resolve(p)) : path.resolve(p)));
  const toolchainRoBinds = resolveHomeToolchainAllowlist(uniqueHomeDirs, assumeExisting);

  // 링크 워크트리의 실제 gitDir / gitCommonDir / 외부 메인 체크아웃 / 객체 형식 해석 (scorer는 maskWorktree이므로 제외)
  const gitDirsInfo =
    !maskWorktree && !assumeExisting
      ? resolveWorktreeGitDirs(worktreeAbs, profile.gitDir, profile.gitCommonDir)
      : !maskWorktree && assumeExisting && (profile.gitDir || profile.gitCommonDir)
        ? {
            gitDir: profile.gitDir ? path.resolve(profile.gitDir) : null,
            gitCommonDir: profile.gitCommonDir ? path.resolve(profile.gitCommonDir) : null,
            mainCheckoutDir:
              profile.gitCommonDir &&
              path.basename(path.resolve(profile.gitCommonDir)) === ".git" &&
              path.dirname(path.resolve(profile.gitCommonDir)) !== worktreeAbs &&
              path.dirname(path.resolve(profile.gitCommonDir)) !== "/"
                ? path.dirname(path.resolve(profile.gitCommonDir))
                : null,
            isSha256: false,
          }
        : { gitDir: null, gitCommonDir: null, mainCheckoutDir: null, isSha256: false };

  // Claude G1 = Astra Blocker 1: exposeGitMetadata === true(변이기)일 때만 외부 Git 메타데이터 디렉터리를 재노출한다!
  /** @type {string[]} */
  const externalGitRoDirs = [];
  if (exposeGitMetadata) {
    if (gitDirsInfo.gitCommonDir) {
      const gcd = gitDirsInfo.gitCommonDir;
      if (gcd !== worktreeAbs && !gcd.startsWith(`${worktreeAbs}${path.sep}`)) {
        externalGitRoDirs.push(gcd);
      }
    }
    if (gitDirsInfo.gitDir && gitDirsInfo.gitDir !== gitDirsInfo.gitCommonDir) {
      const gd = gitDirsInfo.gitDir;
      const insideCommon =
        gitDirsInfo.gitCommonDir && gd.startsWith(`${gitDirsInfo.gitCommonDir}${path.sep}`);
      const insideWt = gd === worktreeAbs || gd.startsWith(`${worktreeAbs}${path.sep}`);
      if (!insideCommon && !insideWt) {
        externalGitRoDirs.push(gd);
      }
    }
  }

  const exposedTargets = [
    ...(maskWorktree ? [] : [worktreeAbs]),
    ...externalGitRoDirs,
    ...toolchainRoBinds,
    ...explicitAuthRoBinds,
    ...explicitRoBinds,
    ...explicitRwBinds,
  ];

  // 1단계 & 2단계: 루트 바인드 + 전역 기본 tmpfs 마스킹 (/tmp, /run, 호스트 임시경로, 모든 HOME 디렉터리 합집합!)
  /** @type {string[]} */
  const args = [
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
  ];

  /** @type {string[]} */
  const baseTmpfsRoots = ["/tmp", "/run"];
  if (!assumeExisting) {
    try {
      if (existsSync("/var/run")) {
        const realVarRun = realpathSync("/var/run");
        if (realVarRun !== "/run") baseTmpfsRoots.push(realVarRun);
      }
    } catch {
      // 무시
    }
    for (const sysTmp of ["/var/tmp", "/mnt/data/tmp"]) {
      try {
        if (existsSync(sysTmp) && lstatSync(sysTmp).isDirectory()) {
          baseTmpfsRoots.push(realpathSync(sysTmp));
        }
      } catch {
        // 무시
      }
    }
  } else {
    baseTmpfsRoots.push("/var/tmp", "/mnt/data/tmp");
  }

  const rawHostTmp =
    profile.hostTmpDir !== undefined ? profile.hostTmpDir : process.env.TMPDIR || null;
  if (rawHostTmp) {
    try {
      const resolvedHostTmp =
        !assumeExisting && existsSync(rawHostTmp)
          ? realpathSync(path.resolve(rawHostTmp))
          : path.resolve(rawHostTmp);
      if (
        resolvedHostTmp !== "/tmp" &&
        !resolvedHostTmp.startsWith("/tmp/") &&
        (assumeExisting || (existsSync(resolvedHostTmp) && lstatSync(resolvedHostTmp).isDirectory()))
      ) {
        baseTmpfsRoots.push(resolvedHostTmp);
      }
    } catch {
      // 무시
    }
  }

  for (const hDir of uniqueHomeDirs) {
    if (assumeExisting || existsSync(hDir)) {
      baseTmpfsRoots.push(hDir);
    }
  }

  const uniqueBaseTmpfs = [...new Set(baseTmpfsRoots)];
  for (const tmpRoot of uniqueBaseTmpfs) {
    args.push("--tmpfs", tmpRoot);
  }

  // shareNet: true일 때만 systemd-resolved stub DNS 일반 파일 1개 읽기 전용 복원 (소켓 노출 0건)
  const stubResolv = "/run/systemd/resolve/stub-resolv.conf";
  if (shareNet && !assumeExisting && existsSync(stubResolv)) {
    try {
      if (lstatSync(stubResolv).isFile()) {
        args.push("--ro-bind", stubResolv, stubResolv);
      }
    } catch {
      // 무시
    }
  }

  const defaultHides = getDefaultSandboxHidePaths({
    homeDir: primaryHomeAbs,
    uid: profile.uid,
    runDir: profile.runDir,
    holdoutDir: profile.holdoutDir,
    holdoutSnapDir: profile.holdoutSnapDir,
    externalHoldoutPaths: profile.externalHoldoutPaths,
  });

  // exposeGitMetadata === false일 때 외부 메인 체크아웃이 노출 대상(예: 하위 워크트리)의 진조상이면 조상 백지화 대상에 편입
  if (!maskWorktree && !exposeGitMetadata && gitDirsInfo.mainCheckoutDir) {
    defaultHides.push(gitDirsInfo.mainCheckoutDir);
  }

  // 명시적 비밀 경로(Holdout 원본·스냅샷·사용자 hidePaths)는 어떤 노출 바인드보다 항상 최우선으로 가린다(Astra B1)
  const highPrioritySecretSet = new Set(
    [
      profile.holdoutDir,
      profile.holdoutSnapDir,
      ...(profile.externalHoldoutPaths || []),
      ...(profile.hidePaths || []),
    ]
      .filter(Boolean)
      .map((p) => path.resolve(String(p)))
  );

  const mergedHidePaths = [...new Set([...defaultHides, ...highPrioritySecretSet])];
  /** @type {string[]} */
  const ancestorContainerHides = [];
  /** @type {Array<{ raw: string, highPriority: boolean }>} */
  const finalLeafHideSpecs = [];

  for (const hideAbs of mergedHidePaths) {
    const isHighPriority = highPrioritySecretSet.has(hideAbs);
    // 외부 메인 체크아웃 디렉터리는 leaf 봉인 단계에서 읽기 전용(--remount-ro)으로 별도 처리하므로 일반 leaf 목록 중복 제외
    if (!exposeGitMetadata && gitDirsInfo.mainCheckoutDir && hideAbs === gitDirsInfo.mainCheckoutDir) {
      const isStrictAncestorOfExposed = exposedTargets.some((exp) =>
        exp.startsWith(`${hideAbs}${path.sep}`)
      );
      if (isStrictAncestorOfExposed && !uniqueBaseTmpfs.includes(hideAbs)) {
        ancestorContainerHides.push(hideAbs);
      }
      continue;
    }

    if (
      !maskWorktree &&
      !isHighPriority &&
      (worktreeAbs === hideAbs || worktreeAbs.startsWith(`${hideAbs}${path.sep}`))
    ) {
      continue;
    }

    const isStrictAncestorOfExposed = exposedTargets.some((exp) =>
      exp.startsWith(`${hideAbs}${path.sep}`)
    );
    if (isStrictAncestorOfExposed && !isHighPriority) {
      if (!uniqueBaseTmpfs.includes(hideAbs)) {
        ancestorContainerHides.push(hideAbs);
      }
    } else {
      finalLeafHideSpecs.push({ raw: hideAbs, highPriority: isHighPriority });
    }
  }

  // 3단계-A: 노출 대상의 조상 컨테이너(baseTmpfs 밖일 때)를 먼저 빈 tmpfs로 초기화
  for (const ancHide of ancestorContainerHides) {
    const { mountArgs } = resolveHideTargetAndArgs(ancHide, assumeExisting);
    args.push(...mountArgs);
  }

  // 3단계-B: $HOME 필수 툴체인 Allowlist 및 agent-cli 명시적 authRoBinds 읽기 전용 마운트
  for (const tcDir of toolchainRoBinds) {
    args.push("--ro-bind", tcDir, tcDir);
  }
  for (const authAbs of explicitAuthRoBinds) {
    if (assumeExisting || existsSync(authAbs)) {
      args.push("--ro-bind", authAbs, authAbs);
    }
  }

  // 3단계-C: 일반 읽기 전용 바인드 (roBinds)
  for (const roAbs of explicitRoBinds) {
    if (assumeExisting || existsSync(roAbs)) {
      args.push("--ro-bind", roAbs, roAbs);
    }
  }

  // 3단계-D: 워크트리 마운트 (scorer 격리 시 --tmpfs로 완전 비가시화) 및 쓰기 가능 추가 바인드
  if (maskWorktree) {
    args.push("--tmpfs", worktreeAbs);
  } else if (readOnlyWorktree) {
    args.push("--ro-bind", worktreeAbs, worktreeAbs);
  } else {
    args.push("--bind", worktreeAbs, worktreeAbs);
  }

  for (const rwAbs of explicitRwBinds) {
    if (assumeExisting || existsSync(rwAbs)) {
      args.push("--bind", rwAbs, rwAbs);
    }
  }

  // 4단계: 워크트리 내부 node_modules 읽기 전용 고정 + (exposeGitMetadata: true일 때만) Git 읽기 전용 재노출 및 비공개 config 덮어쓰기
  /** @type {string[]} */
  const reexposedRoots = [...exposedTargets];
  if (!maskWorktree && !readOnlyWorktree && protectNodeModules && !assumeExisting) {
    const wtNodeModules = path.join(worktreeAbs, "node_modules");
    try {
      const nmStat = lstatSync(wtNodeModules);
      if (nmStat.isDirectory() && !nmStat.isSymbolicLink()) {
        args.push("--ro-bind", wtNodeModules, wtNodeModules);
        reexposedRoots.push(wtNodeModules);
      }
    } catch {
      // node_modules 부재 시 무시
    }
  }

  // exposeGitMetadata === false일 때 최후미에서 봉인할 Git 경로(외부 메인 체크아웃·gitCommonDir·gitDir·.git) 계산
  /** @type {Array<{ target: string, kind: "dir" | "file" }>} */
  const sealedGitMaskEntries = [];
  if (!maskWorktree && !exposeGitMetadata) {
    /** @type {string[]} */
    const rawGitMaskCandidates = [];
    if (
      gitDirsInfo.mainCheckoutDir &&
      !exposedTargets.some(
        (exp) =>
          exp === gitDirsInfo.mainCheckoutDir ||
          exp.startsWith(`${gitDirsInfo.mainCheckoutDir}${path.sep}`)
      )
    ) {
      rawGitMaskCandidates.push(gitDirsInfo.mainCheckoutDir);
    }
    if (gitDirsInfo.gitCommonDir) rawGitMaskCandidates.push(gitDirsInfo.gitCommonDir);
    if (gitDirsInfo.gitDir) rawGitMaskCandidates.push(gitDirsInfo.gitDir);
    rawGitMaskCandidates.push(dotGitAbs);

    // 상위 디렉터리가 먼저 읽기 전용 tmpfs로 마운트되면 하위 경로는 이미 비어 있으므로 중복 마운트 방지
    const sortedCandidates = [...new Set(rawGitMaskCandidates)].sort(
      (a, b) => a.length - b.length
    );
    /** @type {string[]} */
    const sealedGitDirs = [];

    for (const cand of sortedCandidates) {
      let resolvedCand = cand;
      /** @type {"dir" | "file" | null} */
      let kind = null;

      if (assumeExisting) {
        kind = "dir";
      } else {
        try {
          const lst = lstatSync(cand);
          if (lst.isSymbolicLink()) {
            resolvedCand = realpathSync(cand);
            const rStat = lstatSync(resolvedCand);
            kind = rStat.isDirectory() ? "dir" : "file";
          } else {
            kind = lst.isDirectory() ? "dir" : "file";
          }
        } catch {
          kind = null;
        }
      }
      if (!kind) continue;

      if (
        sealedGitDirs.some(
          (d) => resolvedCand === d || resolvedCand.startsWith(`${d}${path.sep}`)
        )
      ) {
        continue;
      }

      if (!assumeExisting) {
        const isUnderBaseOrAncTmpfs = [...uniqueBaseTmpfs, ...ancestorContainerHides].some(
          (r) => resolvedCand === r || resolvedCand.startsWith(`${r}${path.sep}`)
        );
        const touchesReexposed = reexposedRoots.some(
          (r) =>
            resolvedCand === r ||
            resolvedCand.startsWith(`${r}${path.sep}`) ||
            r.startsWith(`${resolvedCand}${path.sep}`)
        );
        if (isUnderBaseOrAncTmpfs && !touchesReexposed) {
          continue;
        }
      }

      sealedGitMaskEntries.push({ target: resolvedCand, kind });
      if (kind === "dir") {
        sealedGitDirs.push(resolvedCand);
      }
    }
  }

  const needSanitizedGitConfig = Boolean(
    !assumeExisting &&
      !maskWorktree &&
      exposeGitMetadata &&
      (gitDirsInfo.gitCommonDir || gitDirsInfo.gitDir || profile.auxBaseTmpDir)
  );
  const needEmptyRoFile = Boolean(
    !assumeExisting &&
      !maskWorktree &&
      !exposeGitMetadata &&
      sealedGitMaskEntries.some((e) => e.kind === "file")
  );

  const auxFiles = createPrivateSandboxAuxFiles({
    needSanitizedGitConfig,
    isSha256: gitDirsInfo.isSha256,
    needEmptyRoFile,
    baseTmpDir: profile.auxBaseTmpDir,
  });

  try {
    if (!maskWorktree && exposeGitMetadata) {
      if (assumeExisting || existsSync(dotGitAbs)) {
        args.push("--ro-bind", dotGitAbs, dotGitAbs);
      }
      if (!assumeExisting) {
        for (const extGitDir of externalGitRoDirs) {
          if (existsSync(extGitDir)) {
            args.push("--ro-bind", extGitDir, extGitDir);
          }
        }
        if (auxFiles.sanitizedGitConfigPath && (gitDirsInfo.gitCommonDir || gitDirsInfo.gitDir)) {
          const cfgCandidates = new Set(
            [
              gitDirsInfo.gitCommonDir ? path.join(gitDirsInfo.gitCommonDir, "config") : null,
              gitDirsInfo.gitCommonDir
                ? path.join(gitDirsInfo.gitCommonDir, "config.worktree")
                : null,
              gitDirsInfo.gitDir ? path.join(gitDirsInfo.gitDir, "config") : null,
              gitDirsInfo.gitDir ? path.join(gitDirsInfo.gitDir, "config.worktree") : null,
            ].filter(Boolean)
          );
          for (const cfgFile of cfgCandidates) {
            if (!cfgFile || !existsSync(cfgFile)) continue;
            const lst = lstatSync(cfgFile);
            const targetCfg = lst.isSymbolicLink() ? realpathSync(cfgFile) : cfgFile;
            if (lstatSync(targetCfg).isFile()) {
              args.push("--ro-bind", auxFiles.sanitizedGitConfigPath, targetCfg);
            }
          }
        }
      }
    }

    // 5단계(최후미 절대 봉인): 모든 노출 및 node_modules 바인드가 끝난 맨 마지막에 비밀 경로 및 비노출 Git 경로 마스킹!
    const mountedFinalTargets = new Set();
    for (const spec of finalLeafHideSpecs) {
      const { resolvedTarget, mountArgs } = resolveHideTargetAndArgs(spec.raw, assumeExisting);
      if (!resolvedTarget || mountArgs.length === 0 || mountedFinalTargets.has(resolvedTarget)) {
        continue;
      }

      if (!assumeExisting) {
        const isUnderBaseTmpfs = uniqueBaseTmpfs.some(
          (r) => resolvedTarget === r || resolvedTarget.startsWith(`${r}${path.sep}`)
        );
        const touchesReexposed = reexposedRoots.some(
          (r) =>
            resolvedTarget === r ||
            resolvedTarget.startsWith(`${r}${path.sep}`) ||
            r.startsWith(`${resolvedTarget}${path.sep}`)
        );
        // 이미 기본 tmpfs($HOME, /tmp, /run, /mnt/data/tmp 등)로 백지화되었고 재노출 경로와 무관하면 이미 ENOENT 비가시 상태
        if (isUnderBaseTmpfs && !touchesReexposed) {
          continue;
        }
      }

      mountedFinalTargets.add(resolvedTarget);
      args.push(...mountArgs);
    }

    for (const entry of sealedGitMaskEntries) {
      if (mountedFinalTargets.has(entry.target)) continue;
      mountedFinalTargets.add(entry.target);
      if (entry.kind === "dir") {
        args.push("--tmpfs", entry.target, "--remount-ro", entry.target);
      } else if (auxFiles.emptyRoFilePath) {
        args.push("--ro-bind", auxFiles.emptyRoFilePath, entry.target);
      }
    }

    // 6단계(Egress UDS 격리 브리지 마운트): /run tmpfs 격리 이후 오직 단일 0600 UDS와 읽기전용 브리지만 노출(--unshare-net 강제 유지)
    if (egressSocketPath) {
      if (!assumeExisting) {
        const sockStat = lstatSync(egressSocketPath);
        if (!sockStat.isSocket()) {
          const err = new Error(`egressSocketPath가 UNIX 도메인 소켓이 아닙니다: '${egressSocketPath}'`);
          err.code = "INVALID_EGRESS_SOCKET";
          throw err;
        }
      }
      args.push("--dir", "/run/egress", "--bind", egressSocketPath, "/run/egress/gateway.sock");
      if (egressBridgePath) {
        if (!assumeExisting) {
          const brStat = lstatSync(egressBridgePath);
          if (!brStat.isFile()) {
            const err = new Error(`egressBridgePath가 정규 파일이 아닙니다: '${egressBridgePath}'`);
            err.code = "INVALID_EGRESS_BRIDGE";
            throw err;
          }
        }
        args.push("--ro-bind", egressBridgePath, "/run/egress/bridge.mjs");
      }
    }

    args.push("--unshare-pid", "--unshare-ipc", "--unshare-uts");
    if (!shareNet) {
      args.push("--unshare-net");
    }
    args.push("--die-with-parent", "--new-session", "--chdir", maskWorktree ? "/tmp" : worktreeAbs, "--");
    return {
      args,
      tempDir: auxFiles.tempDir,
      cleanup: auxFiles.cleanup,
    };
  } catch (err) {
    auxFiles.cleanup();
    throw err;
  }
}

/**
 * `bwrap` 커널 격리 실행 인자 배열을 생성한다.
 *
 * @param {Parameters<typeof prepareBwrapSandbox>[0]} profile
 * @returns {string[]}
 */
export function buildBwrapArgs(profile) {
  const prepared = prepareBwrapSandbox(profile);
  if (prepared.tempDir) {
    registerStandaloneTempDirCleanup(prepared.tempDir);
  }
  return prepared.args;
}

/**
 * 변이 또는 평가 자식 프로세스용 무자격증명·Git 하드닝 환경변수를 생성하고 `TMPDIR="/tmp"` 고정 및 금지 키 부재를 검증한다.
 *
 * @param {{
 *   kind?: "patch-json" | "command" | "agent-cli" | "eval",
 *   sourceEnv?: Record<string, string | undefined>,
 *   passEnv?: string[],
 *   forbiddenEnvNames?: Iterable<string>,
 *   homeDir?: string,
 *   tmpDir?: string,
 *   extraFixed?: Record<string, string>,
 * }} [options]
 * @returns {Record<string, string>}
 */
export function buildMutationEnv(options = {}) {
  const sourceEnv = options.sourceEnv ?? process.env;
  const base = buildSafeExecEnv(sourceEnv, DEFAULT_SAFE_ENV_POLICY);
  const dynamicForbidden = new Set(
    [...(options.forbiddenEnvNames || [])]
      .filter((k) => typeof k === "string" && k.trim())
      .map((k) => k.trim())
  );

  /** @type {Record<string, string>} */
  const env = {
    ...base,
    ...HARDENED_GIT_ENV_OVERRIDES,
    // 호스트의 읽기 전용 외부 TMPDIR(예: /mnt/data/tmp) 상속으로 인한 mktemp 실패 방지
    TMPDIR: options.tmpDir ? path.resolve(options.tmpDir) : "/tmp",
  };

  if (options.homeDir) env.HOME = path.resolve(options.homeDir);

  for (const key of options.passEnv || []) {
    const trimmedKey = String(key || "").trim();
    if (!trimmedKey) continue;
    if (dynamicForbidden.has(trimmedKey)) {
      const err = new Error(
        `계약 보안 위반: Egress 게이트웨이 호스트 시크릿 환경변수('${trimmedKey}')는 샌드박스에 전달할 수 없습니다.`
      );
      err.code = "FORBIDDEN_SECRET_ENV_IN_SANDBOX";
      throw err;
    }
    if (FORBIDDEN_MUTATION_ENV_RE.test(trimmedKey)) {
      const err = new Error(
        `계약 보안 위반: 금지된 민감 환경변수('${trimmedKey}')는 passEnv로 전달할 수 없습니다.`
      );
      err.code = "FORBIDDEN_PASS_ENV";
      throw err;
    }
    const val = sourceEnv?.[trimmedKey];
    if (typeof val === "string") {
      env[trimmedKey] = val;
    }
  }

  if (options.extraFixed) {
    for (const [k, v] of Object.entries(options.extraFixed)) {
      if (dynamicForbidden.has(k)) {
        const err = new Error(
          `Egress 게이트웨이 호스트 시크릿 환경변수('${k}') 주입이 차단됐습니다.`
        );
        err.code = "FORBIDDEN_SECRET_ENV_IN_SANDBOX";
        throw err;
      }
      if (FORBIDDEN_MUTATION_ENV_RE.test(k)) {
        const err = new Error(`금지된 환경변수('${k}') 주입이 차단됐습니다.`);
        err.code = "FORBIDDEN_PASS_ENV";
        throw err;
      }
      env[k] = String(v);
    }
  }

  for (const k of Object.keys(env)) {
    if (FORBIDDEN_MUTATION_ENV_RE.test(k) || dynamicForbidden.has(k)) {
      delete env[k];
    }
  }

  return env;
}

/**
 * Linux `/proc` 및 `kill(-pgid, 0)`을 결합해 좀비(`Z`)가 아닌 살아 있는 프로세스가 프로세스 그룹에 남아 있는지 검사한다.
 * @param {number} pgid
 * @returns {boolean}
 */
export function isProcessGroupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;

  if (existsSync("/proc")) {
    try {
      let anyNonZombie = false;
      for (const ent of readdirSync("/proc")) {
        if (!/^\d+$/.test(ent)) continue;
        try {
          const statRaw = readFileSync(`/proc/${ent}/stat`, "utf8");
          const closeParen = statRaw.lastIndexOf(")");
          if (closeParen === -1) continue;
          const fields = statRaw.slice(closeParen + 2).trim().split(/\s+/);
          const state = fields[0]; // R, S, D, T, Z 등
          const procPgid = Number(fields[2]);
          if (procPgid === pgid && state !== "Z" && state !== "X") {
            anyNonZombie = true;
            break;
          }
        } catch {
          // 스캔 도중 종료된 프로세스 무시
        }
      }
      return anyNonZombie;
    } catch {
      // /proc 읽기 실패 시 kill 폴백
    }
  }

  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return Boolean(err && typeof err === "object" && err.code === "EPERM");
  }
}

/**
 * 짧은 시간 대기한다.
 * @param {number} ms
 */
function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 프로세스 그룹 전체에 `SIGTERM` 후 유예 시간 뒤 `SIGKILL`을 전송하고 생존 소멸 여부를 확인해 반환한다.
 * `ESRCH` 외의 오류는 `killError`로 보존한다.
 *
 * @param {number | undefined | null} pid
 * @param {number} [graceMs]
 * @returns {Promise<{ lingering: boolean, killError: string | null }>}
 */
export async function killProcessGroup(pid, graceMs = 1500) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) {
    return { lingering: false, killError: null };
  }

  /** @type {string | null} */
  let killError = null;

  try {
    process.kill(-pid, "SIGTERM");
  } catch (err) {
    if (err && typeof err === "object" && err.code === "ESRCH") {
      return { lingering: false, killError: null };
    }
    killError = err instanceof Error ? err.message : String(err);
  }

  const deadline = performance.now() + Math.max(20, graceMs);
  while (performance.now() < deadline) {
    if (!isProcessGroupAlive(pid)) {
      return { lingering: false, killError };
    }
    await sleepMs(20);
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch (err) {
    if (!(err && typeof err === "object" && err.code === "ESRCH")) {
      killError = killError || (err instanceof Error ? err.message : String(err));
    }
  }

  const hardDeadline = performance.now() + 400;
  while (performance.now() < hardDeadline) {
    if (!isProcessGroupAlive(pid)) {
      return { lingering: false, killError };
    }
    await sleepMs(15);
  }

  return {
    lingering: isProcessGroupAlive(pid),
    killError,
  };
}

/**
 * 시간·출력 바이트·프로세스 그룹 수명이 엄격히 제한된 단일 자식 프로세스를 실행한다.
 * 종료 시 비동기 그룹 정리 작업을 반드시 `await`로 완료 확인하고 `lingeringProcesses` 여부를 반환한다.
 * `enableSecretFd3 === true`일 때는 동결 평가 부트스트랩 전용 비공개 fd 3 파이프를 열어 서명 봉투만 수집한다.
 *
 * @param {{
 *   argv: string[],
 *   cwd: string,
 *   env?: Record<string, string>,
 *   extraInternalEnv?: Record<string, string>,
 *   stdinText?: string,
 *   maxStdinBytes?: number,
 *   timeoutMs: number,
 *   killGraceMs?: number,
 *   maxStdoutBytes?: number,
 *   maxStderrBytes?: number,
 *   maxOutputBytes?: number,
 *   maxFd3Bytes?: number,
 *   enableSecretFd3?: boolean,
 *   failOnTruncation?: boolean,
 *   sandbox?: Parameters<typeof buildBwrapArgs>[0] | null,
 *   bwrapBin?: string,
 * }} spec
 * @returns {Promise<{
 *   exitCode: number | null,
 *   signal: string | null,
 *   timedOut: boolean,
 *   truncated: boolean,
 *   fd3Truncated: boolean,
 *   lingeringProcesses: boolean,
 *   killError: string | null,
 *   durationMs: number,
 *   stdout: string,
 *   stderr: string,
 *   fd3Output: string,
 *   pid: number | null,
 *   argvResolved: string[],
 * }>}
 */
export async function runBoundedProcess(spec) {
  if (!spec || !Array.isArray(spec.argv) || spec.argv.length === 0) {
    throw new Error("runBoundedProcess: 비어 있지 않은 argv 배열이 필요합니다.");
  }
  for (const item of spec.argv) {
    if (typeof item !== "string") {
      throw new Error("runBoundedProcess: 모든 argv 원소는 문자열이어야 합니다.");
    }
  }
  if (typeof spec.timeoutMs !== "number" || !Number.isFinite(spec.timeoutMs) || spec.timeoutMs <= 0) {
    throw new Error("runBoundedProcess: 양수 timeoutMs가 필수입니다.");
  }

  const cwd = path.resolve(spec.cwd);
  const baseEnv = spec.env ?? buildMutationEnv();
  // 샌드박스 내부에서는 /tmp가 전용 tmpfs이므로 TMPDIR="/tmp"를 항상 보장
  const env = {
    ...(spec.sandbox ? { ...baseEnv, TMPDIR: "/tmp" } : baseEnv),
    ...(spec.extraInternalEnv || {}),
  };

  const maxStdinBytes = spec.maxStdinBytes ?? DEFAULT_MAX_STDIN_BYTES;
  const maxStdoutBytes = spec.maxOutputBytes ?? spec.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES;
  const maxStderrBytes = spec.maxOutputBytes ?? spec.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;
  const maxFd3Bytes = spec.maxFd3Bytes ?? 512 * 1024;
  const enableSecretFd3 = Boolean(spec.enableSecretFd3);
  const killGraceMs = spec.killGraceMs ?? 1500;

  const stdinBuf =
    spec.stdinText !== undefined ? Buffer.from(String(spec.stdinText), "utf8") : null;
  if (stdinBuf && stdinBuf.length > maxStdinBytes) {
    const err = new Error(
      `stdin 크기(${stdinBuf.length}B)가 허용 상한(${maxStdinBytes}B)을 초과했습니다.`
    );
    err.code = "STDIN_TOO_LARGE";
    throw err;
  }

  const preparedSandbox = spec.sandbox ? prepareBwrapSandbox(spec.sandbox) : null;
  let argvResolved = [];
  const startPerf = performance.now();
  /** @type {import("node:child_process").ChildProcessWithoutNullStreams | import("node:child_process").ChildProcess} */
  let child;
  try {
    argvResolved = preparedSandbox
      ? [spec.bwrapBin || "bwrap", ...preparedSandbox.args, ...spec.argv]
      : [...spec.argv];

    child = spawn(argvResolved[0], argvResolved.slice(1), {
      cwd,
      env,
      detached: true,
      shell: false,
      stdio: enableSecretFd3 ? ["pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe"],
    });
  } catch (syncSpawnErr) {
    if (preparedSandbox) {
      preparedSandbox.cleanup();
    }
    throw syncSpawnErr;
  }

  const pid = typeof child.pid === "number" ? child.pid : null;
  let timedOut = false;
  let truncated = false;
  let stdoutTruncated = false;
  let stderrTruncated = false;
  let fd3Truncated = false;
  /** @type {Promise<{ lingering: boolean, killError: string | null }> | null} */
  let abortPromise = null;

  /** @type {Buffer[]} */
  const outChunks = [];
  let outBytes = 0;
  /** @type {Buffer[]} */
  const errChunks = [];
  let errBytes = 0;
  /** @type {Buffer[]} */
  const diagChunks = [];
  let diagBytes = 0;
  const MAX_DIAG_BYTES = 4096;
  /** @type {Buffer[]} */
  const fd3Chunks = [];
  let fd3Bytes = 0;

  const appendDiag = (chunk) => {
    if (diagBytes >= MAX_DIAG_BYTES) return;
    const rem = MAX_DIAG_BYTES - diagBytes;
    if (chunk.length <= rem) {
      diagChunks.push(chunk);
      diagBytes += chunk.length;
    } else {
      diagChunks.push(chunk.subarray(0, rem));
      diagBytes = MAX_DIAG_BYTES;
    }
  };

  const triggerGroupAbort = () => {
    if (abortPromise) return;
    abortPromise = killProcessGroup(pid, killGraceMs);
  };

  child.stdout.on("data", (/** @type {Buffer} */ chunk) => {
    appendDiag(chunk);
    const remaining = maxStdoutBytes - outBytes;
    if (remaining > 0) {
      if (chunk.length <= remaining) {
        outChunks.push(chunk);
        outBytes += chunk.length;
      } else {
        outChunks.push(chunk.subarray(0, remaining));
        outBytes += remaining;
        stdoutTruncated = true;
        truncated = true;
        if (spec.failOnTruncation) triggerGroupAbort();
      }
    } else {
      stdoutTruncated = true;
      truncated = true;
      if (spec.failOnTruncation) triggerGroupAbort();
    }
  });

  child.stderr.on("data", (/** @type {Buffer} */ chunk) => {
    appendDiag(chunk);
    const remaining = maxStderrBytes - errBytes;
    if (remaining > 0) {
      if (chunk.length <= remaining) {
        errChunks.push(chunk);
        errBytes += chunk.length;
      } else {
        errChunks.push(chunk.subarray(0, remaining));
        errBytes += remaining;
        stderrTruncated = true;
        truncated = true;
        if (spec.failOnTruncation) triggerGroupAbort();
      }
    } else {
      stderrTruncated = true;
      truncated = true;
      if (spec.failOnTruncation) triggerGroupAbort();
    }
  });

  const fd3Stream = enableSecretFd3 ? /** @type {any} */ (child.stdio[3]) : null;
  if (fd3Stream && typeof fd3Stream.on === "function") {
    fd3Stream.on("data", (/** @type {Buffer} */ chunk) => {
      const remaining = maxFd3Bytes - fd3Bytes;
      if (remaining > 0) {
        if (chunk.length <= remaining) {
          fd3Chunks.push(chunk);
          fd3Bytes += chunk.length;
        } else {
          fd3Chunks.push(chunk.subarray(0, remaining));
          fd3Bytes += remaining;
          fd3Truncated = true;
          triggerGroupAbort();
        }
      } else {
        fd3Truncated = true;
        triggerGroupAbort();
      }
    });
    fd3Stream.on("error", () => {
      // 무시
    });
  }

  child.stdin.on("error", () => {
    // 자식이 먼저 종료하여 발생하는 EPIPE 무시
  });
  if (stdinBuf) {
    child.stdin.end(stdinBuf);
  } else {
    child.stdin.end();
  }

  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    triggerGroupAbort();
  }, Math.max(1, Math.floor(spec.timeoutMs)));

  let exitCode = null;
  let signal = null;
  /** @type {Error | null} */
  let spawnError = null;
  let lingeringProcesses = false;
  /** @type {string | null} */
  let killError = null;

  try {
    await new Promise((resolve) => {
      child.once("error", (err) => {
        spawnError = err;
        resolve(undefined);
      });
      child.once("close", (code, sig) => {
        exitCode = code;
        signal = sig;
        resolve(undefined);
      });
    });
  } finally {
    clearTimeout(timeoutHandle);
    try {
      if (abortPromise) {
        const abortRes = await abortPromise;
        lingeringProcesses = abortRes.lingering;
        killError = abortRes.killError;
      }
      if (pid) {
        try {
          process.kill(-pid, "SIGKILL");
        } catch (err) {
          if (!(err && typeof err === "object" && err.code === "ESRCH")) {
            killError = killError || (err instanceof Error ? err.message : String(err));
          }
        }
        const cleanupDeadline = performance.now() + 300;
        while (performance.now() < cleanupDeadline && isProcessGroupAlive(pid)) {
          await sleepMs(15);
        }
        lingeringProcesses = isProcessGroupAlive(pid);
      }
    } finally {
      if (preparedSandbox) {
        preparedSandbox.cleanup();
      }
    }
  }

  if (spawnError) {
    const err = new Error(`프로세스 실행 실패(${argvResolved[0]}): ${spawnError.message}`);
    err.code = "SPAWN_FAILED";
    throw err;
  }

  const durationMs = +(performance.now() - startPerf).toFixed(2);
  return {
    exitCode,
    signal,
    timedOut,
    truncated,
    stdoutTruncated,
    stderrTruncated,
    fd3Truncated,
    lingeringProcesses,
    killError,
    durationMs,
    stdout: Buffer.concat(outChunks).toString("utf8"),
    stderr: Buffer.concat(errChunks).toString("utf8"),
    diagnosticPreview: Buffer.concat(diagChunks).toString("utf8"),
    fd3Output: Buffer.concat(fd3Chunks).toString("utf8"),
    pid,
    argvResolved,
  };
}

/**
 * 워크트리 내부에서 허용 패턴에 부합하는 정규 파일 목록과 해시·UTF-8 본문을 읽기 전용으로 수집한다.
 * @param {string} worktree
 * @param {Array<string | RegExp>} allowedPatterns
 * @param {Array<string | RegExp>} forbiddenPatterns
 */
function collectAllowedReadableFiles(worktree, allowedPatterns, forbiddenPatterns) {
  const root = realpathSync(path.resolve(worktree));
  /** @type {Array<{ path: string, sha256: string, utf8: string }>} */
  const out = [];

  const walk = (dirAbs, relPrefix) => {
    const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    );
    for (const ent of entries) {
      if (ent.name === ".git" || ent.name === "node_modules" || ent.name === "target") continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const abs = path.join(dirAbs, ent.name);
      const lst = lstatSync(abs);
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        walk(abs, rel);
      } else if (lst.isFile()) {
        const fence = verifyScopeFence([rel], {
          allowedPatterns,
          forbiddenPatterns,
          requireAllowedPatterns: true,
        });
        if (fence.allowed && lst.size <= 256 * 1024) {
          const { buffer } = readRegularFileNoFollow(abs);
          out.push({
            path: rel,
            sha256: sha256Hex(buffer),
            utf8: buffer.toString("utf8"),
          });
        }
      }
    }
  };

  walk(root, "");
  return out;
}

/**
 * 제안기에 전달할 하위 지표 요약을 안전한 스칼라 화이트리스트 구조로 정화한다.
 * @param {unknown} rawList
 */
function sanitizeLowestComponentsForProposer(rawList) {
  if (!Array.isArray(rawList)) return [];
  return rawList.slice(0, 5).map((c) => ({
    id:
      c && typeof c === "object" && typeof c.id === "string"
        ? c.id.replace(/[^a-zA-Z0-9._:-]/g, "_").slice(0, 64)
        : "metric",
    normalizedScore:
      c && typeof c === "object" && typeof c.normalizedScore === "number" && Number.isFinite(c.normalizedScore)
        ? +c.normalizedScore.toFixed(4)
        : 0,
    weight:
      c && typeof c === "object" && typeof c.weight === "number" && Number.isFinite(c.weight)
        ? +c.weight.toFixed(4)
        : 1,
  }));
}

/**
 * 읽기 전용 입력 -> JSON 패치 명세(`{ hypothesis, edits: [{ path, beforeSha256, utf8 }] }`)를 반환받아
 * 해시·범위·정규 파일 무결성을 검증한 뒤 원자적으로 적용하는 `patch-json` 변이 어댑터를 생성한다.
 *
 * @param {{
 *   argv: string[],
 *   worktree: string,
 *   allowedPatterns: Array<string | RegExp>,
 *   forbiddenPatterns?: Array<string | RegExp>,
 *   timeoutMs: number,
 *   sandbox?: Parameters<typeof buildBwrapArgs>[0] | null,
 *   env?: Record<string, string>,
 * }} config
 */
export function createPatchJsonAdapter(config) {
  const worktreeRoot = realpathSync(path.resolve(config.worktree));
  const forbidden = [...RSI_HARD_FORBIDDEN, ...(config.forbiddenPatterns || [])];

  return {
    kind: /** @type {const} */ ("patch-json"),
    async propose(ctx) {
      const files = collectAllowedReadableFiles(worktreeRoot, config.allowedPatterns, forbidden);
      const payload = JSON.stringify({
        v: 1,
        iteration: ctx.iteration,
        baselineTrainScore: ctx.baselineTrainScore,
        lowestComponents: sanitizeLowestComponentsForProposer(ctx.lowestComponents),
        history: ctx.history || [],
        instructions: ctx.instructions || "",
        files,
      });

      const sandboxProfile = config.sandbox
        ? { ...config.sandbox, readOnlyWorktree: true, shareNet: false }
        : null;

      const res = await runBoundedProcess({
        argv: config.argv,
        cwd: worktreeRoot,
        env: config.env ?? buildMutationEnv({ kind: "patch-json" }),
        stdinText: payload,
        timeoutMs: config.timeoutMs,
        failOnTruncation: true,
        sandbox: sandboxProfile,
      });

      if (res.lingeringProcesses) {
        const err = new Error("patch-json 제안기 종료 후 잔류 후손 프로세스가 남아 있어 격리합니다.");
        err.code = "LINGERING_MUTATION_PROCESS";
        throw err;
      }
      if (res.timedOut) {
        const err = new Error(`patch-json 변이 제안기 타임아웃(${config.timeoutMs}ms)`);
        err.code = "MUTATION_TIMEOUT";
        throw err;
      }
      if (res.truncated) {
        const err = new Error("patch-json 변이 제안기 출력이 상한을 초과해 절단됐습니다.");
        err.code = "MUTATION_OUTPUT_TRUNCATED";
        throw err;
      }
      if (res.exitCode !== 0 || res.signal) {
        const err = new Error(
          `patch-json 제안기 비정상 종료(code=${res.exitCode}, signal=${res.signal}): ${res.stderr.trim().slice(0, 200)}`
        );
        err.code = "MUTATION_NONZERO_EXIT";
        throw err;
      }

      let parsed;
      try {
        parsed = JSON.parse(res.stdout.trim());
      } catch (parseErr) {
        const err = new Error(
          `patch-json 출력 JSON 파싱 실패: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`
        );
        err.code = "MUTATION_INVALID_JSON";
        throw err;
      }

      if (!parsed || typeof parsed !== "object") {
        const err = new Error("patch-json 응답이 객체가 아닙니다.");
        err.code = "MUTATION_INVALID_JSON";
        throw err;
      }
      if (parsed.kind === "stop" || parsed.hypothesis === null) {
        return null;
      }
      if (typeof parsed.hypothesis !== "string" || !parsed.hypothesis.trim()) {
        return null;
      }
      if (!Array.isArray(parsed.edits) || parsed.edits.length === 0) {
        const err = new Error("patch-json 응답에 유효한 edits 배열이 없습니다.");
        err.code = "MUTATION_EMPTY_EDITS";
        throw err;
      }

      /** @type {Array<{ absPath: string, mode: number, nextBuf: Buffer }>} */
      const stagedWrites = [];
      /** @type {Set<string>} */
      const seenPaths = new Set();

      for (const edit of parsed.edits) {
        if (!edit || typeof edit !== "object") {
          const err = new Error("잘못된 edit 항목입니다.");
          err.code = "MUTATION_INVALID_EDIT";
          throw err;
        }
        const normRel = normalizeRepoPath(String(edit.path ?? ""));
        if (seenPaths.has(normRel)) {
          const err = new Error(`중복된 edit 경로가 감지됐습니다: ${normRel}`);
          err.code = "MUTATION_DUPLICATE_EDIT";
          throw err;
        }
        seenPaths.add(normRel);

        const fence = verifyScopeFence([normRel], {
          allowedPatterns: config.allowedPatterns,
          forbiddenPatterns: forbidden,
          requireAllowedPatterns: true,
        });
        if (!fence.allowed) {
          const err = new Error(`patch-json 범위 위반: ${fence.violations.join("; ")}`);
          err.code = "OUT_OF_SCOPE_EDIT";
          throw err;
        }

        if (typeof edit.beforeSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(edit.beforeSha256)) {
          const err = new Error(`edit.beforeSha256 형식이 유효하지 않습니다: ${normRel}`);
          err.code = "MUTATION_HASH_MISMATCH";
          throw err;
        }
        if (typeof edit.utf8 !== "string") {
          const err = new Error(`edit.utf8 문자열이 누락됐습니다: ${normRel}`);
          err.code = "MUTATION_INVALID_EDIT";
          throw err;
        }

        const absTarget = path.join(worktreeRoot, normRel);
        const parentReal = realpathSync(path.dirname(absTarget));
        if (parentReal !== worktreeRoot && !parentReal.startsWith(`${worktreeRoot}${path.sep}`)) {
          const err = new Error(`워크트리 외부 경로 접근 차단: ${normRel}`);
          err.code = "OUT_OF_SCOPE_EDIT";
          throw err;
        }

        const currentFile = readRegularFileNoFollow(absTarget);
        const actualSha = sha256Hex(currentFile.buffer);
        if (actualSha !== edit.beforeSha256.toLowerCase()) {
          const err = new Error(
            `beforeSha256 불일치(${normRel}): expected=${edit.beforeSha256}, actual=${actualSha}`
          );
          err.code = "MUTATION_HASH_MISMATCH";
          throw err;
        }

        stagedWrites.push({
          absPath: absTarget,
          mode: currentFile.mode,
          nextBuf: Buffer.from(edit.utf8, "utf8"),
        });
      }

      for (const w of stagedWrites) {
        writeFileSync(w.absPath, w.nextBuf, { mode: w.mode });
      }

      return {
        hypothesis: sanitizeSubject(parsed.hypothesis),
        exitCode: res.exitCode,
        timedOut: false,
        durationMs: res.durationMs,
      };
    },
  };
}

/**
 * stdout 문자열에서 마지막 `RSI_HYPOTHESIS: ...` 라인 또는 JSON `{ hypothesis }`를 추출한다.
 * @param {string} stdout
 * @returns {{ stop: boolean, hypothesis: string | null }}
 */
export function parseHypothesisFromOutput(stdout) {
  const text = String(stdout || "");
  if (/\bRSI_NO_MORE_HYPOTHESES\b/.test(text)) {
    return { stop: true, hypothesis: null };
  }

  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const m = lines[i].match(/^\s*RSI_HYPOTHESIS:\s*(.+)\s*$/);
    if (m && m[1]) {
      const cleaned = sanitizeSubject(m[1]);
      return { stop: false, hypothesis: cleaned };
    }
  }

  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj?.kind === "stop" || obj?.stop === true || obj?.hypothesis === null) {
        return { stop: true, hypothesis: null };
      }
      if (typeof obj?.hypothesis === "string" && obj.hypothesis.trim()) {
        return { stop: false, hypothesis: sanitizeSubject(obj.hypothesis) };
      }
    } catch {
      // 일반 텍스트 출력으로 간주
    }
  }

  return { stop: false, hypothesis: null };
}

/**
 * 네트워크 차단(`--unshare-net`) 상태에서 결정론 스크립트를 실행하는 `command` 변이 어댑터를 생성한다.
 *
 * @param {{
 *   argv: string[],
 *   worktree: string,
 *   timeoutMs: number,
 *   sandbox?: Parameters<typeof buildBwrapArgs>[0] | null,
 *   env?: Record<string, string>,
 * }} config
 */
export function createCommandAdapter(config) {
  const worktreeRoot = realpathSync(path.resolve(config.worktree));
  return {
    kind: /** @type {const} */ ("command"),
    async propose(ctx) {
      const stdinText = JSON.stringify({
        v: 1,
        iteration: ctx.iteration,
        baselineTrainScore: ctx.baselineTrainScore,
        lowestComponents: sanitizeLowestComponentsForProposer(ctx.lowestComponents),
        history: ctx.history || [],
        instructions: ctx.instructions || "",
        allowedPatterns: ctx.allowedPatterns || [],
      });

      const sandboxProfile = config.sandbox ? { ...config.sandbox, shareNet: false } : null;
      const useEgressBridge = Boolean(sandboxProfile?.egressSocketPath && sandboxProfile?.egressBridgePath);
      const effectiveArgv = useEgressBridge
        ? [process.execPath, "/run/egress/bridge.mjs", "--uds", "/run/egress/gateway.sock", "--", ...config.argv]
        : config.argv;
      const extraInternalEnv = useEgressBridge
        ? {
            EGRESS_BRIDGE_UDS: "/run/egress/gateway.sock",
            EGRESS_BRIDGE_ENV_MAP_JSON: JSON.stringify(config.egressBridgeEnvMap || {}),
          }
        : undefined;
      const res = await runBoundedProcess({
        argv: effectiveArgv,
        cwd: worktreeRoot,
        env: config.env ?? buildMutationEnv({ kind: "command" }),
        extraInternalEnv,
        stdinText,
        timeoutMs: config.timeoutMs,
        sandbox: sandboxProfile,
      });

      if (res.lingeringProcesses) {
        const err = new Error("command 어댑터 종료 후 잔류 후손 프로세스가 남아 있어 격리합니다.");
        err.code = "LINGERING_MUTATION_PROCESS";
        throw err;
      }
      if (res.timedOut) {
        const err = new Error(`command 변이 어댑터 타임아웃(${config.timeoutMs}ms)`);
        err.code = "MUTATION_TIMEOUT";
        throw err;
      }
      if (res.exitCode !== 0 || res.signal) {
        const err = new Error(
          `command 변이 어댑터 비정상 종료(code=${res.exitCode}, signal=${res.signal}): ${res.stderr.trim().slice(0, 200)}`
        );
        err.code = "MUTATION_NONZERO_EXIT";
        throw err;
      }

      const parsed = parseHypothesisFromOutput(res.stdout);
      if (parsed.stop || !parsed.hypothesis) {
        return null;
      }
      return {
        hypothesis: parsed.hypothesis,
        exitCode: res.exitCode,
        timedOut: false,
        durationMs: res.durationMs,
      };
    },
  };
}

/**
 * 외부 에이전트 CLI를 격리 호출하고 `RSI_HYPOTHESIS:` 한 줄 요약을 파싱하는 `agent-cli` 어댑터를 생성한다.
 *
 * @param {{
 *   argvTemplate: string[],
 *   worktree: string,
 *   runDir: string,
 *   timeoutMs: number,
 *   shareNet?: boolean,
 *   sandbox?: Parameters<typeof buildBwrapArgs>[0] | null,
 *   env?: Record<string, string>,
 * }} config
 */
export function createAgentCliAdapter(config) {
  const worktreeRoot = realpathSync(path.resolve(config.worktree));
  const promptsDir = path.join(path.resolve(config.runDir), "prompts");
  mkdirSync(promptsDir, { recursive: true, mode: 0o700 });

  return {
    kind: /** @type {const} */ ("agent-cli"),
    async propose(ctx) {
      const promptFile = path.join(promptsDir, `iter-${String(ctx.iteration).padStart(3, "0")}.md`);
      const promptBody = [
        "# 자율 RSI 단일 가설 실험 지시서",
        "",
        `- Iteration: ${ctx.iteration}`,
        `- 현재 기준선 Train 점수: ${ctx.baselineTrainScore}`,
        `- 허용 수정 패턴: ${JSON.stringify(ctx.allowedPatterns || [])}`,
        `- 개선 우선 하위 지표: ${JSON.stringify(sanitizeLowestComponentsForProposer(ctx.lowestComponents))}`,
        `- 직전 실험 이력(비식별): ${JSON.stringify((ctx.history || []).slice(-5))}`,
        "",
        "## 프로그램 지시문",
        ctx.instructions || "(추가 지시문 없음)",
        "",
        "## 출력 계약",
        "- 허용 패턴 내부 파일만 최소한으로 수정하라.",
        "- 작업 종료 시 마지막 줄에 반드시 `RSI_HYPOTHESIS: <한 줄 가설 요약>`을 출력하라.",
        "- 더 시도할 유효 가설이 없으면 `RSI_NO_MORE_HYPOTHESES`를 출력하라.",
      ].join("\n");

      writeFileSync(promptFile, `${promptBody}\n`, { encoding: "utf8", mode: 0o444 });
      chmodSync(promptFile, 0o444);

      const argv = config.argvTemplate.map((tok) =>
        String(tok)
          .replaceAll("{PROMPT_FILE}", promptFile)
          .replaceAll("{WORKTREE}", worktreeRoot)
          .replaceAll("{ITERATION}", String(ctx.iteration))
      );

      const useEgressBridge = Boolean(
        config.sandbox?.egressSocketPath && config.sandbox?.egressBridgePath
      );
      const sandboxProfile = config.sandbox
        ? {
            ...config.sandbox,
            shareNet: useEgressBridge ? false : (config.shareNet ?? true),
            roBinds: [...(config.sandbox.roBinds || []), promptFile],
          }
        : null;

      const effectiveArgv = useEgressBridge
        ? [process.execPath, "/run/egress/bridge.mjs", "--uds", "/run/egress/gateway.sock", "--", ...argv]
        : argv;
      const extraInternalEnv = useEgressBridge
        ? {
            EGRESS_BRIDGE_UDS: "/run/egress/gateway.sock",
            EGRESS_BRIDGE_ENV_MAP_JSON: JSON.stringify(config.egressBridgeEnvMap || {}),
          }
        : undefined;

      const res = await runBoundedProcess({
        argv: effectiveArgv,
        cwd: worktreeRoot,
        env: config.env ?? buildMutationEnv({ kind: "agent-cli" }),
        extraInternalEnv,
        timeoutMs: config.timeoutMs,
        sandbox: sandboxProfile,
      });

      if (res.lingeringProcesses) {
        const err = new Error("agent-cli 종료 후 잔류 후손 프로세스가 남아 있어 격리합니다.");
        err.code = "LINGERING_MUTATION_PROCESS";
        throw err;
      }
      if (res.timedOut) {
        const err = new Error(`agent-cli 변이 어댑터 타임아웃(${config.timeoutMs}ms)`);
        err.code = "MUTATION_TIMEOUT";
        throw err;
      }
      if (res.exitCode !== 0 || res.signal) {
        const err = new Error(
          `agent-cli 비정상 종료(code=${res.exitCode}, signal=${res.signal}): ${res.stderr.trim().slice(0, 200)}`
        );
        err.code = "MUTATION_NONZERO_EXIT";
        throw err;
      }

      const parsed = parseHypothesisFromOutput(res.stdout);
      if (parsed.stop || !parsed.hypothesis) {
        return null;
      }
      return {
        hypothesis: parsed.hypothesis,
        exitCode: res.exitCode,
        timedOut: false,
        durationMs: res.durationMs,
        promptFile,
      };
    },
  };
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
  const args = process.argv.slice(2);
  if (args.includes("--detect-sandbox")) {
    console.log(JSON.stringify(detectSandbox(), null, 2));
  } else {
    console.log("사용법: rsi-exec.mjs --detect-sandbox");
  }
}
