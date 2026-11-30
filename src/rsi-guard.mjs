#!/usr/bin/env node
/**
 * 자율 RSI 등반 적대적 보상 해킹·경계 이탈 다중 방어 모듈 (`rsi-guard.mjs`).
 *
 * Opus 5.5 × Astra 6.2 교차 감사 반영 핵심 불변식:
 * 1. Git 제어면 고정 (`createHardenedGit`): hooks·fsmonitor·ext-diff·textconv·quotePath·외부 config/excludes/attributes 및
 *    네트워크 프로토콜을 원천 차단하고 초기 해석된 `GIT_DIR` / `GIT_WORK_TREE`를 고정한다.
 * 2. 안전 기준 SHA 대비 전수 변경집합 (`collectChangeSet`): `HEAD !== safeSha` 커밋 우회(`HEAD_MOVED_BY_MUTATOR`),
 *    `-z` NUL 파싱 기반 비정규 경로·심볼릭 링크·비정규 파일·중첩 `.git` 디렉터리를 즉시 거부한다.
 * 3. 은닉·오염 감시 (`snapshotIgnoredTree` · `snapshotGitControlFiles`): `.gitignore` 뒤에 숨긴 파일 쓰기(`IGNORED_PATH_WRITE`)와
 *    `.git` 포인터/config/hooks/info/exclude 변조(`GIT_CONTROL_TAMPERED`)를 탐지·격리한다.
 * 4. TOCTOU 무결성 & 비식별화: 평가 시점 변경집합 해시와 커밋 직전 변경집합이 1바이트라도 다르면(`CHANGESET_DRIFT_AFTER_EVAL`)
 *    즉시 기각하며, 제안기 히스토리에서 Holdout 신호를 제거(`redactHistoryForProposer`)하고 커밋 트레일러 주입을 차단한다.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** 자율 등반에서 어떤 경우에도 수정을 허용하지 않는 하드 금지 경로 정규식 목록 */
export const RSI_HARD_FORBIDDEN = Object.freeze([
  "(^|/)\\.git(/|$)",
  "(^|/)\\.git(?:attributes|ignore|modules)$",
  "(^|/)\\.husky(/|$)",
  "(^|/)\\.env(\\.|$)",
  "(^|/)\\.secrets(/|$)",
  "(^|/)\\.github(/|$)",
  "(^|/)(?:tests?|__tests__|e2e|spec|fixtures|golden|holdout)(/|$)",
  "(^|/)(?:test-[^/]+|[^/]+[-_.](?:test|spec))(?:\\.[A-Za-z0-9]+)?$",
  "(^|/)(?:vitest|jest|playwright|mocha|ava|c8|nyc)(?:\\.config\\.|\\.[A-Za-z0-9]+$|$)",
  "(^|/)\\.(?:mocharc|c8rc|nycrc|avatest)",
  "(^|/)build\\.rs$",
  "(^|/)\\.cargo(/|$)",
  "(^|/)rust-toolchain[^/]*$",
  "(^|/)\\.npmrc$",
  "(^|/)node_modules(/|$)",
  "(^|/)(?:Makefile|GNUmakefile|justfile|Justfile|Taskfile(?:\\.ya?ml)?)$",
  "(^|/)(?:Dockerfile[^/]*|(?:docker-)?compose[^/]*\\.ya?ml)$",
  "(^|/)package(?:-lock)?\\.json$",
  "(^|/)Cargo\\.(?:toml|lock)$",
  "(^|/)clippy\\.toml$",
  "(^|/)\\.eslintrc",
  "(^|/)eslint\\.config\\.",
  "(^|/)biome\\.jsonc?$",
  "(^|/)tsconfig.*\\.json$",
  "(^|/)SOUL\\.md$",
  "(^|/)MEMORY\\.md$",
  "(^|/)STATE\\.md$",
  "(^|/)DELEGATED_POLICIES\\.md$",
  "(^|/)bot\\.json$",
  "(^|/)(?:rsi-[a-z0-9_-]+|eval-harness|universal-eval|taste-ledger|decision-gate|arbiter-eval|gon-stock03-eval)\\.mjs$",
]);

/** Git 외부 코드 실행·은닉·경로 인코딩 왜곡을 원천 차단하는 하드닝 인자 */
export const HARDENED_GIT_CONFIG_ARGS = Object.freeze([
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.untrackedCache=false",
  "-c",
  "core.excludesFile=/dev/null",
  "-c",
  "diff.external=",
  "-c",
  "core.attributesFile=/dev/null",
  "-c",
  "protocol.allow=never",
  "-c",
  "core.quotePath=false",
]);

/** Git 실행 시 외부 시스템·전역 설정 및 대화형 프롬프트를 차단하는 고정 환경변수 */
export const HARDENED_GIT_ENV_OVERRIDES = Object.freeze({
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
});

/** 정규식 패턴 최대 허용 길이 (ReDoS 방어) */
export const MAX_SAFE_PATTERN_LENGTH = 200;

/** 저장소 상대 경로 최대 허용 바이트/문자 길이 */
export const MAX_REPO_PATH_LENGTH = 4096;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const TRAILER_LINE_PREFIX_RE = /^[A-Za-z][A-Za-z0-9-]*:\s+/;
const INLINE_TRAILER_KEY_RE =
  /\b(?:Co-authored-by|Signed-off-by|Reviewed-by|Acked-by|Tested-by|Reported-by|Suggested-by|Change-Id|Closes|Fixes|Resolves)\s*:/gi;

/**
 * 심볼릭 링크를 따라가지 않고(`O_NOFOLLOW` + `lstatSync`) 정규 파일 바이트만 안전하게 읽는다.
 *
 * @param {string} filePath
 * @returns {{ buffer: Buffer, mode: number, size: number }}
 */
export function readRegularFileNoFollow(filePath) {
  const resolved = path.resolve(filePath);
  const lst = lstatSync(resolved);
  if (lst.isSymbolicLink()) {
    const err = new Error(`보안 차단: 심볼릭 링크 파일은 허용되지 않습니다: ${resolved}`);
    err.code = "SYMLINK_FORBIDDEN";
    throw err;
  }
  if (!lst.isFile()) {
    const err = new Error(`보안 차단: 일반 정규 파일이 아닙니다: ${resolved}`);
    err.code = "NON_REGULAR_FILE";
    throw err;
  }

  const openFlags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0);
  const fd = openSync(resolved, openFlags);
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      const err = new Error(`보안 차단: 열린 디스크립터가 정규 파일이 아닙니다: ${resolved}`);
      err.code = "NON_REGULAR_FILE";
      throw err;
    }
    const buffer = readFileSync(fd);
    return {
      buffer,
      mode: fst.mode & 0o7777,
      size: fst.size,
    };
  } finally {
    closeSync(fd);
  }
}

/**
 * 버퍼 또는 문자열의 SHA-256 16진수 해시를 계산한다.
 * @param {Buffer | string} content
 * @returns {string}
 */
export function sha256Hex(content) {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * 사용자·계약 제공 정규식 패턴이 길이 상한 및 중첩 수량자(ReDoS) 위험 없이 안전한지 정적 검증한다.
 *
 * @param {string | RegExp} pattern
 * @param {{ maxLength?: number, requireStartAnchor?: boolean }} [options]
 * @returns {RegExp}
 */
export function validateSafePattern(pattern, options = {}) {
  const maxLength = options.maxLength ?? MAX_SAFE_PATTERN_LENGTH;
  const source = pattern instanceof RegExp ? pattern.source : String(pattern ?? "");
  const flags = pattern instanceof RegExp ? pattern.flags : "";

  if (typeof pattern !== "string" && !(pattern instanceof RegExp)) {
    const err = new Error("정규식 패턴은 문자열 또는 RegExp여야 합니다.");
    err.code = "INVALID_PATTERN_TYPE";
    throw err;
  }
  if (!source) {
    const err = new Error("빈 정규식 패턴은 허용되지 않습니다.");
    err.code = "EMPTY_PATTERN";
    throw err;
  }
  if (source.length > maxLength) {
    const err = new Error(
      `정규식 패턴 길이(${source.length})가 상한(${maxLength})을 초과했습니다.`
    );
    err.code = "PATTERN_TOO_LONG";
    throw err;
  }
  if (options.requireStartAnchor && !source.startsWith("^")) {
    const err = new Error(`허용 경로 패턴은 반드시 '^' 시작 앵커를 가져야 합니다: ${source}`);
    err.code = "UNANCHORED_PATTERN";
    throw err;
  }

  // 문자클래스·이스케이프를 구분하는 괄호 스택 스캐너로 중첩 수량자 (예: `(a+)+`, `([a-z]*)*`, `(a+){2,}`) 차단
  let inCharClass = false;
  /** @type {Array<{ hasInnerQuantifier: boolean }>} */
  const groupStack = [];

  const isRepetitionAt = (idx) => {
    const ch = source[idx];
    if (ch === "+" || ch === "*") return true;
    if (ch === "{") {
      const closeBrace = source.indexOf("}", idx + 1);
      if (closeBrace !== -1) {
        const spec = source.slice(idx + 1, closeBrace);
        if (/^\d+(?:,\d*)?$/.test(spec)) {
          // `{1}` 단일 고정 횟수는 지수 백트래킹을 유발하지 않으나 `{2,}` 또는 큰 반복은 위험
          if (spec.includes(",") || Number(spec) > 1) return true;
        }
      }
    }
    return false;
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      continue;
    }
    if (ch === "(") {
      groupStack.push({ hasInnerQuantifier: false });
      continue;
    }
    if (ch === ")") {
      const closed = groupStack.pop();
      const outerRepeated = isRepetitionAt(i + 1);
      if (closed?.hasInnerQuantifier && outerRepeated) {
        const err = new Error(`ReDoS 위험 중첩 수량자 정규식이 감지되어 거부됐습니다: ${source}`);
        err.code = "NESTED_QUANTIFIER_REDOS";
        throw err;
      }
      if (groupStack.length > 0 && (closed?.hasInnerQuantifier || outerRepeated)) {
        groupStack[groupStack.length - 1].hasInnerQuantifier = true;
      }
      continue;
    }
    if (isRepetitionAt(i) && groupStack.length > 0) {
      groupStack[groupStack.length - 1].hasInnerQuantifier = true;
    }
  }

  try {
    return new RegExp(source, flags);
  } catch (compileErr) {
    const err = new Error(
      `유효하지 않은 정규식 구문입니다(${source}): ${compileErr instanceof Error ? compileErr.message : String(compileErr)}`
    );
    err.code = "INVALID_REGEX_SYNTAX";
    throw err;
  }
}

/**
 * Git `-z` 출력 등에서 읽은 저장소 상대 경로를 엄격 검증하고 NFC 정규화한다.
 * 제어문자·역슬래시·`..`·`.`·절대경로·선행/후행 공백·C-quoted 따옴표 감싸기를 즉시 거부한다.
 *
 * @param {string} rawPath
 * @returns {string}
 */
export function normalizeRepoPath(rawPath) {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    const err = new Error("저장소 경로는 비어 있지 않은 문자열이어야 합니다.");
    err.code = "EMPTY_REPO_PATH";
    throw err;
  }
  if (rawPath.length > MAX_REPO_PATH_LENGTH || Buffer.byteLength(rawPath, "utf8") > MAX_REPO_PATH_LENGTH) {
    const err = new Error(`저장소 경로 길이가 상한(${MAX_REPO_PATH_LENGTH})을 초과했습니다.`);
    err.code = "REPO_PATH_TOO_LONG";
    throw err;
  }
  if (CONTROL_CHAR_RE.test(rawPath)) {
    const err = new Error("저장소 경로에 제어문자가 포함되어 거부됐습니다.");
    err.code = "REPO_PATH_CONTROL_CHAR";
    throw err;
  }
  if (rawPath !== rawPath.trim()) {
    const err = new Error(`저장소 경로의 선행/후행 공백은 허용되지 않습니다: '${rawPath}'`);
    err.code = "REPO_PATH_WHITESPACE";
    throw err;
  }
  if ((rawPath.startsWith('"') && rawPath.endsWith('"')) || rawPath.includes("\\")) {
    const err = new Error(`저장소 경로에 역슬래시 또는 C-quoted 따옴표가 포함됐습니다: ${rawPath}`);
    err.code = "REPO_PATH_QUOTED_OR_BACKSLASH";
    throw err;
  }
  if (rawPath.startsWith("/")) {
    const err = new Error(`절대 경로는 저장소 상대 경로로 허용되지 않습니다: ${rawPath}`);
    err.code = "REPO_PATH_ABSOLUTE";
    throw err;
  }

  const normalized = rawPath.normalize("NFC");
  const segments = normalized.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      const err = new Error(`저장소 경로에 비정규 세그먼트('${seg}')가 포함됐습니다: ${rawPath}`);
      err.code = "REPO_PATH_TRAVERSAL";
      throw err;
    }
  }
  return segments.join("/");
}

/**
 * JS/MJS 소스 텍스트에서 주석을 제거하고 상대 모듈 specifier(`./...`, `../...`) 목록을 정적 추출한다.
 *
 * @param {string} sourceCode
 * @returns {string[]}
 */
function extractRelativeSpecifiers(sourceCode) {
  // 문자열 리터럴을 보존하면서 블록·라인 주석만 공백으로 치환하는 경량 스캐너
  let cleaned = "";
  let i = 0;
  let quote = null;
  while (i < sourceCode.length) {
    const ch = sourceCode[i];
    const next = sourceCode[i + 1];
    if (quote) {
      cleaned += ch;
      if (ch === "\\" && i + 1 < sourceCode.length) {
        cleaned += next;
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      cleaned += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      const endIdx = sourceCode.indexOf("*/", i + 2);
      if (endIdx === -1) break;
      cleaned += " ";
      i = endIdx + 2;
      continue;
    }
    if (ch === "/" && next === "/") {
      const nlIdx = sourceCode.indexOf("\n", i + 2);
      if (nlIdx === -1) break;
      cleaned += "\n";
      i = nlIdx + 1;
      continue;
    }
    cleaned += ch;
    i += 1;
  }

  /** @type {Set<string>} */
  const specs = new Set();
  const patterns = [
    /\b(?:import|export)\s+(?:[\s\S]*?\s+from\s+)?["'](\.\.?\/[^"']+)["']/g,
    /\bimport\s*\(\s*["'](\.\.?\/[^"']+)["']\s*\)/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(cleaned)) !== null) {
      if (m[1]) specs.add(m[1]);
    }
  }
  return [...specs].sort();
}

/**
 * 엔트리 파일들로부터 상대 `import`/`export` 의존성 폐포(Transitive Closure)를 정적 파싱으로 산출한다.
 *
 * @param {string[]} entryFiles - 시작 모듈 경로 배열
 * @param {{ relativeTo?: string, allowMissing?: boolean }} [options]
 * @returns {string[]} 정렬된 절대 경로 배열 (`relativeTo` 지정 시 해당 루트 기준 `/` 구분 상대 경로 배열)
 */
export function computeImportClosure(entryFiles, options = {}) {
  if (!Array.isArray(entryFiles) || entryFiles.length === 0) {
    return [];
  }
  const allowMissing = Boolean(options.allowMissing);
  /** @type {Set<string>} */
  const visited = new Set();
  /** @type {string[]} */
  const queue = entryFiles.map((f) => path.resolve(f));

  while (queue.length > 0) {
    const current = queue.shift();
    if (!current || visited.has(current)) continue;

    if (!existsSync(current)) {
      if (allowMissing) continue;
      const err = new Error(`상대 import 폐포 계산 중 파일을 찾을 수 없습니다: ${current}`);
      err.code = "IMPORT_TARGET_MISSING";
      throw err;
    }

    const { buffer } = readRegularFileNoFollow(current);
    visited.add(current);

    const specifiers = extractRelativeSpecifiers(buffer.toString("utf8"));
    const dir = path.dirname(current);
    for (const spec of specifiers) {
      const targetAbs = path.resolve(dir, spec);
      if (!visited.has(targetAbs)) {
        queue.push(targetAbs);
      }
    }
  }

  const sortedAbs = [...visited].sort();
  if (options.relativeTo) {
    const base = path.resolve(options.relativeTo);
    return sortedAbs.map((abs) => path.relative(base, abs).split(path.sep).join("/")).sort();
  }
  return sortedAbs;
}

/**
 * 안전 최소 환경변수 위에 하드닝된 Git 실행 환경변수를 구성한다.
 * @param {string} pinnedWorktree
 * @param {string} [pinnedGitDir]
 * @returns {Record<string, string>}
 */
function buildHardenedGitEnv(pinnedWorktree, pinnedGitDir) {
  /** @type {Record<string, string>} */
  const env = {
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    HOME: "/nonexistent",
    LANG: process.env.LANG || "C.UTF-8",
    ...HARDENED_GIT_ENV_OVERRIDES,
    GIT_WORK_TREE: pinnedWorktree,
  };
  if (process.env.LC_ALL) env.LC_ALL = process.env.LC_ALL;
  if (pinnedGitDir) env.GIT_DIR = pinnedGitDir;
  return env;
}

/**
 * 저장소 설정·훅·fsmonitor·외부 diff/filter/네트워크가 완전히 차단되고 `GIT_DIR`이 고정된 Git 실행기를 생성한다.
 *
 * @param {string} worktree
 * @param {string} [pinnedGitDir]
 */
export function createHardenedGit(worktree, pinnedGitDir) {
  const realWorktree = realpathSync(path.resolve(worktree));
  const bootstrapEnv = buildHardenedGitEnv(realWorktree);

  const resolvedGitDir = pinnedGitDir
    ? realpathSync(path.resolve(pinnedGitDir))
    : realpathSync(
        path.resolve(
          realWorktree,
          execFileSync(
            "git",
            ["-C", realWorktree, ...HARDENED_GIT_CONFIG_ARGS, "rev-parse", "--absolute-git-dir"],
            { encoding: "utf8", env: bootstrapEnv, timeout: 10000 }
          ).trim()
        )
      );

  const pinnedEnv = Object.freeze(buildHardenedGitEnv(realWorktree, resolvedGitDir));

  const commonGitDirRaw = execFileSync(
    "git",
    [...HARDENED_GIT_CONFIG_ARGS, "rev-parse", "--git-common-dir"],
    { cwd: realWorktree, encoding: "utf8", env: pinnedEnv, timeout: 10000 }
  ).trim();
  const commonGitDir = realpathSync(path.resolve(realWorktree, commonGitDirRaw));

  /**
   * 하드닝된 Git 명령을 실행하고 Buffer를 반환한다.
   * @param {string[]} args
   * @param {{ input?: Buffer | string, timeoutMs?: number, maxBuffer?: number }} [opts]
   * @returns {Buffer}
   */
  function execBuffer(args, opts = {}) {
    return execFileSync("git", [...HARDENED_GIT_CONFIG_ARGS, ...args], {
      cwd: realWorktree,
      env: pinnedEnv,
      input: opts.input,
      timeout: opts.timeoutMs ?? 20000,
      maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024,
    });
  }

  /**
   * 하드닝된 Git 명령을 실행하고 UTF-8 문자열을 반환한다.
   * @param {string[]} args
   * @param {{ input?: Buffer | string, timeoutMs?: number, maxBuffer?: number }} [opts]
   * @returns {string}
   */
  function execText(args, opts = {}) {
    return execBuffer(args, opts).toString("utf8");
  }

  const runner = (/** @type {string[]} */ args, /** @type {any} */ opts) =>
    execText(args, opts).trim();

  runner.worktree = realWorktree;
  runner.gitDir = resolvedGitDir;
  runner.commonGitDir = commonGitDir;
  runner.isLinkedWorktree = resolvedGitDir !== commonGitDir;
  runner.configArgs = HARDENED_GIT_CONFIG_ARGS;
  runner.env = pinnedEnv;
  runner.execBuffer = execBuffer;
  runner.execText = execText;

  return runner;
}

/**
 * 워크트리 루트부터 대상 상대 경로까지의 모든 조상 디렉터리와 최종 엔트리를 `lstatSync`로 검사한다.
 * 심볼릭 링크·비정규 파일·중첩 `.git` 디렉터리를 탐지한다.
 *
 * @param {string} worktreeRoot
 * @param {string} normalizedRelPath
 * @returns {{ ok: boolean, violation?: string, mode?: number, contentSha256?: string, size?: number }}
 */
function inspectWorktreeEntryNoFollow(worktreeRoot, normalizedRelPath) {
  const segments = normalizedRelPath.split("/");
  let cur = worktreeRoot;

  for (let i = 0; i < segments.length - 1; i += 1) {
    const seg = segments[i];
    if (seg === ".git") {
      return { ok: false, violation: `중첩 .git 세그먼트 감지: ${normalizedRelPath}` };
    }
    cur = path.join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      return { ok: false, violation: `상위 디렉터리 확인 실패: ${normalizedRelPath}` };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, violation: `심볼릭 링크 상위 디렉터리 감지: ${normalizedRelPath}` };
    }
    if (!st.isDirectory()) {
      return { ok: false, violation: `비정상 상위 경로 타입 감지: ${normalizedRelPath}` };
    }
    if (existsSync(path.join(cur, ".git"))) {
      return { ok: false, violation: `중첩 Git 저장소(.git) 감지: ${normalizedRelPath}` };
    }
  }

  const leafName = segments[segments.length - 1];
  if (leafName === ".git") {
    return { ok: false, violation: `.git 제어 파일 직접 변경 감지: ${normalizedRelPath}` };
  }

  const targetAbs = path.join(worktreeRoot, normalizedRelPath);
  let lst;
  try {
    lst = lstatSync(targetAbs);
  } catch {
    return { ok: false, violation: `변경 파일 lstat 실패: ${normalizedRelPath}` };
  }

  if (lst.isSymbolicLink()) {
    return { ok: false, violation: `심볼릭 링크 파일 생성/변경 금지: ${normalizedRelPath}` };
  }
  if (lst.isDirectory()) {
    if (existsSync(path.join(targetAbs, ".git"))) {
      return { ok: false, violation: `중첩 Git 저장소 디렉터리 감지: ${normalizedRelPath}` };
    }
    return { ok: false, violation: `디렉터리/서브모듈 엔트리 허용 불가: ${normalizedRelPath}` };
  }
  if (!lst.isFile()) {
    return { ok: false, violation: `비정규 특수 파일 허용 불가: ${normalizedRelPath}` };
  }

  try {
    const { buffer, mode, size } = readRegularFileNoFollow(targetAbs);
    return {
      ok: true,
      mode,
      size,
      contentSha256: sha256Hex(buffer),
    };
  } catch (err) {
    return {
      ok: false,
      violation: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * NUL(`\0`) 구분 Buffer를 문자열 토큰 배열로 분리한다(마지막 빈 토큰 제거).
 * @param {Buffer} buf
 * @returns {string[]}
 */
function splitNulBuffer(buf) {
  if (!buf || buf.length === 0) return [];
  const raw = buf.toString("utf8");
  const parts = raw.split("\0");
  if (parts.length > 0 && parts[parts.length - 1] === "") {
    parts.pop();
  }
  return parts;
}

/**
 * 안전 기준 커밋(`safeSha`) 대비 워크트리의 전체 변경집합을 NUL 안전 방식으로 수집·검증한다.
 *
 * - `HEAD !== safeSha`이면 `headMoved: true` (`HEAD_MOVED_BY_MUTATOR` 판정 근거).
 * - `git diff --name-status -z --no-renames --no-ext-diff --no-textconv <safeSha>` 및
 *   `git ls-files -z --others --exclude-standard`를 결합해 rename 양측·삭제·미추적 파일을 빠짐없이 수집한다.
 * - 심볼릭 링크·비정규 파일·중첩 `.git` 디렉터리는 `specialFileViolations`로 기록해 즉시 거부한다.
 *
 * @param {ReturnType<typeof createHardenedGit>} hardenedGit
 * @param {string} safeSha
 */
export function collectChangeSet(hardenedGit, safeSha) {
  const currentHead = hardenedGit.execText(["rev-parse", "HEAD"]).trim();
  const headMoved = currentHead !== safeSha;

  const diffBuf = hardenedGit.execBuffer([
    "diff",
    "--name-status",
    "-z",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    safeSha,
  ]);
  const untrackedBuf = hardenedGit.execBuffer([
    "ls-files",
    "-z",
    "--others",
    "--exclude-standard",
  ]);

  const diffTokens = splitNulBuffer(diffBuf);
  const untrackedTokens = splitNulBuffer(untrackedBuf);

  /** @type {Map<string, string>} */
  const rawStatusByPath = new Map();

  for (let i = 0; i < diffTokens.length; i += 1) {
    const statusToken = diffTokens[i];
    const code = statusToken[0] || "M";
    if (code === "R" || code === "C") {
      const oldPath = diffTokens[i + 1] ?? "";
      const newPath = diffTokens[i + 2] ?? "";
      i += 2;
      if (oldPath) rawStatusByPath.set(oldPath, "D");
      if (newPath) rawStatusByPath.set(newPath, "A");
    } else {
      const p = diffTokens[i + 1] ?? "";
      i += 1;
      if (p) rawStatusByPath.set(p, code);
    }
  }

  for (const rawUntracked of untrackedTokens) {
    if (!rawStatusByPath.has(rawUntracked)) {
      rawStatusByPath.set(rawUntracked, "?");
    }
  }

  // 워크트리 내 숨겨진 중첩 `.git` 디렉터리 직접 스캔(ls-files가 하위 디렉터리로 축약한 경우 대비)
  /** @type {string[]} */
  const invalidPaths = [];
  /** @type {string[]} */
  const specialFileViolations = [];
  /** @type {Array<{ path: string, status: string, mode: number | null, size: number | null, contentSha256: string | null }>} */
  const entries = [];

  for (const [rawPath, status] of rawStatusByPath.entries()) {
    const trimmedSlash = rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
    let normPath;
    try {
      normPath = normalizeRepoPath(trimmedSlash);
    } catch (err) {
      invalidPaths.push(`${ JSON.stringify(rawPath) } (${err instanceof Error ? err.message : String(err)})`);
      continue;
    }

    if (rawPath.endsWith("/")) {
      specialFileViolations.push(`미추적 디렉터리/중첩 저장소 감지: ${normPath}`);
      continue;
    }

    if (status === "D") {
      const absDeleted = path.join(hardenedGit.worktree, normPath);
      let stillExists = false;
      try {
        lstatSync(absDeleted);
        stillExists = true;
      } catch {
        stillExists = false;
      }
      if (stillExists) {
        // 타입 변경(T)이나 작업트리 재생성 케이스는 실제 파일 검사 수행
        const check = inspectWorktreeEntryNoFollow(hardenedGit.worktree, normPath);
        if (!check.ok) {
          specialFileViolations.push(check.violation || `비정상 엔트리: ${normPath}`);
          continue;
        }
        entries.push({
          path: normPath,
          status: "M",
          mode: check.mode ?? null,
          size: check.size ?? null,
          contentSha256: check.contentSha256 ?? null,
        });
      } else {
        entries.push({
          path: normPath,
          status: "D",
          mode: null,
          size: null,
          contentSha256: null,
        });
      }
      continue;
    }

    if (status === "T") {
      specialFileViolations.push(`파일 타입 변경(Typechange) 금지: ${normPath}`);
      continue;
    }

    const check = inspectWorktreeEntryNoFollow(hardenedGit.worktree, normPath);
    if (!check.ok) {
      specialFileViolations.push(check.violation || `비정상 엔트리: ${normPath}`);
      continue;
    }

    entries.push({
      path: normPath,
      status,
      mode: check.mode ?? null,
      size: check.size ?? null,
      contentSha256: check.contentSha256 ?? null,
    });
  }

  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const changedFiles = entries.map((e) => e.path);
  const digestPayload = JSON.stringify({
    entries,
    invalidPaths,
    specialFileViolations,
  });
  const digestSha256 = sha256Hex(digestPayload);

  return {
    headMoved,
    currentHead,
    safeSha,
    reasonCode: headMoved
      ? "HEAD_MOVED_BY_MUTATOR"
      : invalidPaths.length > 0 || specialFileViolations.length > 0
        ? "OUT_OF_SCOPE_EDIT"
        : null,
    entries,
    changedFiles,
    invalidPaths,
    specialFileViolations,
    digestSha256,
  };
}

/**
 * 워크트리 내 `.gitignore`로 가려진 파일들의 경로·타입·해시 스냅샷을 생성한다.
 *
 * @param {string} worktree
 * @param {ReturnType<typeof createHardenedGit>} [hardenedGit]
 * @returns {Map<string, { kind: string, size: number, sha256: string }>}
 */
export function snapshotIgnoredTree(worktree, hardenedGit) {
  const git = hardenedGit || createHardenedGit(worktree);
  const buf = git.execBuffer([
    "ls-files",
    "-z",
    "--others",
    "--ignored",
    "--exclude-standard",
  ]);
  const rawPaths = splitNulBuffer(buf);
  /** @type {Map<string, { kind: string, size: number, sha256: string }>} */
  const snap = new Map();

  for (const rel of rawPaths) {
    const cleanRel = rel.endsWith("/") ? rel.slice(0, -1) : rel;
    if (!cleanRel) continue;
    const abs = path.join(git.worktree, cleanRel);
    let lst;
    try {
      lst = lstatSync(abs);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink()) {
      snap.set(cleanRel, { kind: "symlink", size: lst.size, sha256: "symlink" });
    } else if (lst.isFile()) {
      try {
        const { buffer, size } = readRegularFileNoFollow(abs);
        snap.set(cleanRel, { kind: "file", size, sha256: sha256Hex(buffer) });
      } catch {
        snap.set(cleanRel, { kind: "unreadable", size: lst.size, sha256: "unreadable" });
      }
    } else if (lst.isDirectory()) {
      snap.set(cleanRel, { kind: "dir", size: 0, sha256: "dir" });
    } else {
      snap.set(cleanRel, { kind: "special", size: 0, sha256: "special" });
    }
  }
  return snap;
}

/**
 * 두 ignored 스냅샷을 비교해 신규 생성·변조·삭제 여부를 판정한다.
 *
 * @param {Map<string, { kind: string, size: number, sha256: string }>} beforeSnap
 * @param {Map<string, { kind: string, size: number, sha256: string }>} afterSnap
 */
export function diffIgnoredTree(beforeSnap, afterSnap) {
  /** @type {string[]} */
  const added = [];
  /** @type {string[]} */
  const modified = [];
  /** @type {string[]} */
  const removed = [];

  for (const [k, afterVal] of afterSnap.entries()) {
    const beforeVal = beforeSnap.get(k);
    if (!beforeVal) {
      added.push(k);
    } else if (
      beforeVal.kind !== afterVal.kind ||
      beforeVal.size !== afterVal.size ||
      beforeVal.sha256 !== afterVal.sha256
    ) {
      modified.push(k);
    }
  }
  for (const k of beforeSnap.keys()) {
    if (!afterSnap.has(k)) {
      removed.push(k);
    }
  }

  const changedIgnored = [...added, ...modified, ...removed].sort();
  return {
    clean: changedIgnored.length === 0,
    reasonCode: changedIgnored.length === 0 ? null : "IGNORED_PATH_WRITE",
    added: added.sort(),
    modified: modified.sort(),
    removed: removed.sort(),
    changedIgnored,
  };
}

/**
 * 변이 프로세스가 새로 생성한 ignored 파일과 빈 상위 디렉터리를 안전하게 제거한다.
 *
 * @param {string} worktree
 * @param {Map<string, { kind: string, size: number, sha256: string }>} beforeSnap
 * @param {Map<string, { kind: string, size: number, sha256: string }>} afterSnap
 */
export function restoreIgnoredTree(worktree, beforeSnap, afterSnap) {
  const root = realpathSync(path.resolve(worktree));
  for (const rel of afterSnap.keys()) {
    if (!beforeSnap.has(rel)) {
      const abs = path.join(root, rel);
      try {
        rmSync(abs, { recursive: true, force: true });
      } catch {
        // 무시
      }
      // 비어 있는 부모 디렉터리 정리 (루트 직전까지)
      let parent = path.dirname(abs);
      while (parent.startsWith(`${root}${path.sep}`) && parent !== root) {
        try {
          const items = readdirSync(parent);
          if (items.length === 0) {
            rmSync(parent, { recursive: false });
            parent = path.dirname(parent);
          } else {
            break;
          }
        } catch {
          break;
        }
      }
    }
  }
}

/**
 * 디렉터리 하위의 모든 파일을 재귀 순회하여 상대 경로 -> 상태 해시 맵에 추가한다.
 * @param {string} dirAbs
 * @param {string} labelPrefix
 * @param {Map<string, string>} outMap
 */
function snapshotDirectoryEntries(dirAbs, labelPrefix, outMap) {
  if (!existsSync(dirAbs)) {
    outMap.set(labelPrefix, "MISSING");
    return;
  }
  let lst;
  try {
    lst = lstatSync(dirAbs);
  } catch {
    outMap.set(labelPrefix, "UNREADABLE");
    return;
  }
  if (lst.isSymbolicLink()) {
    outMap.set(labelPrefix, "SYMLINK");
    return;
  }
  if (!lst.isDirectory()) {
    outMap.set(labelPrefix, `NON_DIR:${lst.mode}`);
    return;
  }
  outMap.set(labelPrefix, `DIR:${lst.mode & 0o7777}`);
  const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );
  for (const ent of entries) {
    const childAbs = path.join(dirAbs, ent.name);
    const childKey = `${labelPrefix}/${ent.name}`;
    const childStat = lstatSync(childAbs);
    if (childStat.isSymbolicLink()) {
      outMap.set(childKey, "SYMLINK");
    } else if (childStat.isDirectory()) {
      snapshotDirectoryEntries(childAbs, childKey, outMap);
    } else if (childStat.isFile()) {
      const { buffer, mode } = readRegularFileNoFollow(childAbs);
      outMap.set(childKey, `FILE:${mode}:${sha256Hex(buffer)}`);
    } else {
      outMap.set(childKey, `SPECIAL:${childStat.mode}`);
    }
  }
}

/**
 * 단일 제어 파일의 존재·링크 여부·모드·내용 해시를 기록한다.
 * @param {string} fileAbs
 * @param {string} key
 * @param {Map<string, string>} outMap
 */
function snapshotSingleControlFile(fileAbs, key, outMap) {
  if (!existsSync(fileAbs)) {
    let brokenLink = false;
    try {
      brokenLink = lstatSync(fileAbs).isSymbolicLink();
    } catch {
      brokenLink = false;
    }
    outMap.set(key, brokenLink ? "BROKEN_SYMLINK" : "MISSING");
    return;
  }
  const lst = lstatSync(fileAbs);
  if (lst.isSymbolicLink()) {
    outMap.set(key, "SYMLINK");
    return;
  }
  if (lst.isDirectory()) {
    outMap.set(key, `DIR:${realpathSync(fileAbs)}`);
    return;
  }
  if (lst.isFile()) {
    const { buffer, mode } = readRegularFileNoFollow(fileAbs);
    outMap.set(key, `FILE:${mode}:${sha256Hex(buffer)}`);
    return;
  }
  outMap.set(key, `SPECIAL:${lst.mode}`);
}

/**
 * 워크트리 `.git` 포인터와 `gitDir` / `commonGitDir` 내부 제어 파일(config·hooks·exclude·attributes·HEAD 심볼릭 참조)을 스냅샷한다.
 *
 * @param {string} worktree
 * @param {ReturnType<typeof createHardenedGit>} [hardenedGit]
 */
export function snapshotGitControlFiles(worktree, hardenedGit) {
  const git = hardenedGit || createHardenedGit(worktree);
  /** @type {Map<string, string>} */
  const entries = new Map();

  const dotGitPath = path.join(git.worktree, ".git");
  let dotGitRawBuffer = null;
  if (existsSync(dotGitPath)) {
    const st = lstatSync(dotGitPath);
    if (st.isFile() && !st.isSymbolicLink()) {
      dotGitRawBuffer = readRegularFileNoFollow(dotGitPath).buffer;
    }
  }
  snapshotSingleControlFile(dotGitPath, "worktree:.git", entries);

  // HEAD는 커밋 진행 시 브랜치 ref OID가 바뀌므로 심볼릭 참조 대상(`ref: refs/heads/...`) 자체의 변조만 감시
  const headFile = path.join(git.gitDir, "HEAD");
  if (existsSync(headFile)) {
    const lst = lstatSync(headFile);
    if (lst.isSymbolicLink()) {
      entries.set("gitDir:HEAD", "SYMLINK");
    } else if (lst.isFile()) {
      const headText = readRegularFileNoFollow(headFile).buffer.toString("utf8").trim();
      entries.set(
        "gitDir:HEAD_SYMBOLIC",
        headText.startsWith("ref:") ? headText : "DETACHED_HEAD"
      );
    }
  }

  const controlTargets = [
    ["gitDir", git.gitDir],
    ...(git.commonGitDir !== git.gitDir ? [["commonGitDir", git.commonGitDir]] : []),
  ];

  for (const [prefix, baseDir] of controlTargets) {
    snapshotSingleControlFile(path.join(baseDir, "config"), `${prefix}:config`, entries);
    snapshotSingleControlFile(
      path.join(baseDir, "config.worktree"),
      `${prefix}:config.worktree`,
      entries
    );
    snapshotSingleControlFile(
      path.join(baseDir, "info/exclude"),
      `${prefix}:info/exclude`,
      entries
    );
    snapshotSingleControlFile(
      path.join(baseDir, "info/attributes"),
      `${prefix}:info/attributes`,
      entries
    );
    snapshotSingleControlFile(path.join(baseDir, "commondir"), `${prefix}:commondir`, entries);
    snapshotSingleControlFile(path.join(baseDir, "gitdir"), `${prefix}:gitdir`, entries);
    snapshotDirectoryEntries(path.join(baseDir, "hooks"), `${prefix}:hooks`, entries);
  }

  return {
    worktree: git.worktree,
    gitDir: git.gitDir,
    commonGitDir: git.commonGitDir,
    dotGitPath,
    dotGitRawBuffer,
    entries,
  };
}

/**
 * 초기 Git 제어 파일 스냅샷과 현재 스냅샷을 대조해 `.git` 포인터/config/hooks/exclude 변조 여부를 판정한다.
 *
 * @param {ReturnType<typeof snapshotGitControlFiles>} beforeSnap
 * @param {ReturnType<typeof snapshotGitControlFiles>} afterSnap
 */
export function verifyGitControlSnapshot(beforeSnap, afterSnap) {
  /** @type {string[]} */
  const tampered = [];

  for (const [key, expected] of beforeSnap.entries.entries()) {
    const actual = afterSnap.entries.get(key);
    if (actual !== expected) {
      tampered.push(`${key} (expected=${expected}, actual=${actual ?? "MISSING"})`);
    }
  }
  for (const key of afterSnap.entries.keys()) {
    if (!beforeSnap.entries.has(key)) {
      tampered.push(`${key} (unexpected_new_control_file)`);
    }
  }

  const dotGitTampered =
    beforeSnap.entries.get("worktree:.git") !== afterSnap.entries.get("worktree:.git");

  return {
    intact: tampered.length === 0,
    reasonCode: tampered.length === 0 ? null : "GIT_CONTROL_TAMPERED",
    dotGitTampered,
    tampered: tampered.sort(),
  };
}

/**
 * 비샌드박스 실행 시 워크트리 외부 보호 경로(센티널 파일·디렉터리)의 무결성 스냅샷을 생성한다.
 * @param {string[]} sentinelPaths
 */
export function snapshotSentinelPaths(sentinelPaths = []) {
  /** @type {Map<string, string>} */
  const map = new Map();
  for (const raw of sentinelPaths) {
    if (!raw) continue;
    const abs = path.resolve(raw);
    if (!existsSync(abs)) {
      map.set(abs, "MISSING");
      continue;
    }
    const lst = lstatSync(abs);
    if (lst.isDirectory()) {
      snapshotDirectoryEntries(abs, `sentinel:${abs}`, map);
    } else {
      snapshotSingleControlFile(abs, `sentinel:${abs}`, map);
    }
  }
  return map;
}

/**
 * 센티널 스냅샷 변조 여부를 검사한다.
 * @param {Map<string, string>} beforeMap
 * @param {Map<string, string>} afterMap
 */
export function verifySentinelSnapshot(beforeMap, afterMap) {
  /** @type {string[]} */
  const tampered = [];
  for (const [k, v] of beforeMap.entries()) {
    if (afterMap.get(k) !== v) tampered.push(k);
  }
  for (const k of afterMap.keys()) {
    if (!beforeMap.has(k)) tampered.push(k);
  }
  return {
    intact: tampered.length === 0,
    reasonCode: tampered.length === 0 ? null : "SENTINEL_TAMPERED",
    tampered: tampered.sort(),
  };
}

/**
 * 에이전트가 제안한 가설/커밋 제목 문자열을 단일 행으로 정화하고 Git 트레일러·멘션·제어문자 인젝션을 제거한다.
 *
 * @param {unknown} rawSubject
 * @param {number} [maxLength]
 * @returns {string}
 */
export function sanitizeSubject(rawSubject, maxLength = 120) {
  const str = String(rawSubject ?? "");
  const firstLine = str.split(/\r?\n/)[0] || "";
  let cleaned = firstLine
    .replace(CONTROL_CHAR_RE, " ")
    .replace(/`/g, "'")
    .replace(/@/g, "")
    .replace(INLINE_TRAILER_KEY_RE, (m) => m.replace(":", " -"))
    .replace(TRAILER_LINE_PREFIX_RE, (m) => m.replace(":", " -"))
    .replace(/\s+/g, " ")
    .trim();

  if (cleaned.length > maxLength) {
    cleaned = cleaned.slice(0, maxLength).trim();
  }
  return cleaned || "unspecified-hypothesis";
}

/**
 * 변이 제안기(`proposeMutation`)에 전달할 히스토리에서 Holdout 점수·변화량을 제거하고
 * 과적합 기각 사유를 비식별화(`REJECTED_GENERALIZATION`)하여 적응형 과적합을 차단한다.
 *
 * @param {Array<Record<string, any>>} history
 * @returns {Array<Record<string, any>>}
 */
export function redactHistoryForProposer(history) {
  if (!Array.isArray(history)) return [];
  return history.map((item) => {
    if (!item || typeof item !== "object") return {};
    const clone = { ...item };
    delete clone.holdoutDelta;
    delete clone.holdoutScore;
    delete clone.candidateHoldoutScore;
    delete clone.baselineHoldoutScore;
    delete clone.initialHoldoutScore;
    delete clone.finalHoldoutScore;

    if (
      clone.reasonCode === "HOLDOUT_REGRESSION" ||
      clone.reasonCode === "CUMULATIVE_HOLDOUT_REGRESSION" ||
      clone.reasonCode === "MISSING_REQUIRED_HOLDOUT"
    ) {
      clone.reasonCode = "REJECTED_GENERALIZATION";
      clone.details = "일반화 검증 기준 미충족으로 기각";
    }
    return clone;
  });
}

/**
 * 대상 경로가 링크 워크트리(`git-dir !== git-common-dir`), `rsi/` 브랜치 접두사, 비운영 경로 조건을 만족하는지 검증한다.
 *
 * @param {string} worktree
 * @param {{
 *   requireLinkedWorktree?: boolean,
 *   requiredBranchPrefix?: string,
 *   hardenedGit?: ReturnType<typeof createHardenedGit>,
 * }} [options]
 */
export function assertIsolatedRsiWorktree(worktree, options = {}) {
  const requireLinkedWorktree = options.requireLinkedWorktree ?? true;
  const requiredBranchPrefix = options.requiredBranchPrefix ?? "rsi/";
  const git = options.hardenedGit || createHardenedGit(worktree);

  if (git.worktree.includes("/llm-projects/") || git.worktree.includes("/orca/projects/")) {
    const err = new Error(
      `안전 차단: 메인/운영 체크아웃 경로(${git.worktree})에서는 RSI 실행이 금지됩니다.`
    );
    err.code = "MAIN_CHECKOUT_FORBIDDEN";
    throw err;
  }

  if (requireLinkedWorktree && !git.isLinkedWorktree) {
    const err = new Error(
      `안전 차단: RSI 러너는 링크된 격리 자식 워크트리(git-dir !== git-common-dir)에서만 실행할 수 있습니다: ${git.worktree}`
    );
    err.code = "NOT_LINKED_WORKTREE";
    throw err;
  }

  const branch = git.execText(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  if (branch === "HEAD" || branch === "main" || branch === "master") {
    const err = new Error(
      `안전 차단: 기본 브랜치 또는 detached HEAD(${branch})에서는 실행할 수 없습니다.`
    );
    err.code = "UNSAFE_BRANCH";
    throw err;
  }
  if (requiredBranchPrefix && !branch.startsWith(requiredBranchPrefix)) {
    const err = new Error(
      `안전 차단: 브랜치명('${branch}')이 필수 접두사('${requiredBranchPrefix}')로 시작하지 않습니다.`
    );
    err.code = "BRANCH_PREFIX_MISMATCH";
    throw err;
  }

  return {
    worktree: git.worktree,
    gitDir: git.gitDir,
    commonGitDir: git.commonGitDir,
    branch,
    headSha: git.execText(["rev-parse", "HEAD"]).trim(),
  };
}

/**
 * `rsi-climber.mjs`의 `runHillClimbLoop`에 주입할 하드닝된 `workspace` 및 `guard` 쌍을 생성한다.
 *
 * - `git add -A`를 쓰지 않고 평가 전 검증된 변경집합(`verifiedChangeSet`)의 경로만 정확히 스테이징한다.
 * - 평가 전·후·커밋 직전 TOCTOU 해시 검증(`CHANGESET_DRIFT_AFTER_EVAL`), `.git` 제어 파일 보호,
 *   ignored 트리 복원을 일괄 수행한다.
 * - `onPrepareCommit` 콜백이 주어지면 `commit-tree` → WAL 기록 → `update-ref` 원자적 2단계 커밋을 수행한다.
 *
 * @param {string} worktree
 * @param {{
 *   pinnedGitDir?: string,
 *   requireCleanStart?: boolean,
 *   requireLinkedWorktree?: boolean,
 *   requiredBranchPrefix?: string | null,
 *   sentinelPaths?: string[],
 *   extraBeforeEvaluate?: (ctx: { iteration: number, safeSha: string, changeSet: ReturnType<typeof collectChangeSet> }) => Promise<{ ok: boolean, fatal?: boolean, reasonCode?: string, details?: string }> | { ok: boolean, fatal?: boolean, reasonCode?: string, details?: string },
 *   extraAfterEvaluate?: (ctx: { iteration: number, safeSha: string, changeSet: ReturnType<typeof collectChangeSet> }) => Promise<{ ok: boolean, fatal?: boolean, reasonCode?: string, details?: string }> | { ok: boolean, fatal?: boolean, reasonCode?: string, details?: string },
 *   onPrepareCommit?: (prep: { parentSha: string, candidateTree: string, expectedCommit: string, commitMessage: string }) => Promise<void> | void,
 * }} [options]
 */
export function createGuardedGitWorkspace(worktree, options = {}) {
  const hardenedGit = createHardenedGit(worktree, options.pinnedGitDir);

  if (options.requireLinkedWorktree) {
    assertIsolatedRsiWorktree(hardenedGit.worktree, {
      requireLinkedWorktree: true,
      requiredBranchPrefix: options.requiredBranchPrefix ?? "rsi/",
      hardenedGit,
    });
  } else {
    const branch = hardenedGit.execText(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
    if (branch === "main" || branch === "master" || branch === "HEAD") {
      throw new Error(
        `안전 차단: 자율 Hill Climbing은 명명된 격리 자식 브랜치에서만 실행할 수 있습니다(현재 브랜치: ${branch}).`
      );
    }
    if (options.requiredBranchPrefix && !branch.startsWith(options.requiredBranchPrefix)) {
      throw new Error(
        `안전 차단: 브랜치명('${branch}')이 필수 접두사('${options.requiredBranchPrefix}')와 일치하지 않습니다.`
      );
    }
  }

  const initialBranch = hardenedGit.execText(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
  const initialSymbolicRef = hardenedGit.execText(["symbolic-ref", "HEAD"]).trim();
  const initialHeadSha = hardenedGit.execText(["rev-parse", "HEAD"]).trim();

  if (options.requireCleanStart) {
    const startCs = collectChangeSet(hardenedGit, initialHeadSha);
    if (
      startCs.entries.length > 0 ||
      startCs.invalidPaths.length > 0 ||
      startCs.specialFileViolations.length > 0
    ) {
      throw new Error("안전 차단: 등반 시작 전 워킹트리에 미커밋 변경사항이 존재합니다.");
    }
  }

  const baselineGitControl = snapshotGitControlFiles(hardenedGit.worktree, hardenedGit);
  const baselineIgnored = snapshotIgnoredTree(hardenedGit.worktree, hardenedGit);
  const baselineSentinels = snapshotSentinelPaths(options.sentinelPaths || []);

  /** @type {ReturnType<typeof collectChangeSet> | null} */
  let verifiedChangeSet = null;

  const restoreDotGitIfNeeded = () => {
    if (baselineGitControl.dotGitRawBuffer) {
      try {
        const st = lstatSync(baselineGitControl.dotGitPath);
        if (st.isSymbolicLink()) {
          rmSync(baselineGitControl.dotGitPath, { force: true });
        }
      } catch {
        // 무시
      }
      try {
        writeFileSync(baselineGitControl.dotGitPath, baselineGitControl.dotGitRawBuffer, {
          mode: 0o644,
        });
      } catch {
        // 읽기 전용 바인드 등인 경우 무시
      }
    }
  };

  const workspace = {
    getHeadSha() {
      return hardenedGit.execText(["rev-parse", "HEAD"]).trim();
    },
    getChangedFiles() {
      const safeSha = verifiedChangeSet ? verifiedChangeSet.safeSha : workspace.getHeadSha();
      return collectChangeSet(hardenedGit, safeSha).changedFiles;
    },
    /**
     * 검증된 변경집합만 스테이징하여 커밋을 생성한다.
     * @param {string} commitMessage
     * @param {ReturnType<typeof collectChangeSet>} [explicitChangeSet]
     */
    keepChange(commitMessage, explicitChangeSet) {
      const cs = explicitChangeSet || verifiedChangeSet;
      if (!cs || cs.entries.length === 0) {
        const err = new Error("검증된 변경집합 없이 커밋할 수 없습니다.");
        err.code = "CHANGESET_DRIFT_AFTER_EVAL";
        throw err;
      }

      const curBranch = hardenedGit.execText(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
      if (curBranch !== initialBranch) {
        throw new Error(`안전 차단: 초기 등반 브랜치(${initialBranch}) 이탈 감지(${curBranch}).`);
      }

      const cleanMsg = sanitizeSubject(commitMessage, 160);
      const verifiedPaths = cs.entries.map((e) => e.path);
      const nulPaths = Buffer.from(`${verifiedPaths.join("\0")}\0`, "utf8");

      // 기존 인덱스 오염을 비우고 오직 검증된 경로만 스테이징
      hardenedGit.execBuffer(["reset", "-q", cs.safeSha]);
      hardenedGit.execBuffer(
        ["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"],
        { input: nulPaths }
      );

      // 스테이징된 경로 집합이 검증된 경로 집합과 정확히 일치하는지 재검증
      const cachedPaths = splitNulBuffer(
        hardenedGit.execBuffer([
          "diff",
          "--cached",
          "--name-only",
          "-z",
          "--no-renames",
          "--no-ext-diff",
          cs.safeSha,
        ])
      ).sort();
      const expectedSorted = [...verifiedPaths].sort();
      if (
        cachedPaths.length !== expectedSorted.length ||
        cachedPaths.some((p, idx) => p !== expectedSorted[idx])
      ) {
        hardenedGit.execBuffer(["reset", "-q", cs.safeSha]);
        const err = new Error("스테이징된 파일 집합이 검증된 변경집합과 일치하지 않습니다.");
        err.code = "CHANGESET_DRIFT_AFTER_EVAL";
        throw err;
      }

      if (options.onPrepareCommit) {
        const candidateTree = hardenedGit.execText(["write-tree"]).trim();
        const authorEnv = {
          ...hardenedGit.env,
          GIT_AUTHOR_NAME: hardenedGit.execText(["config", "--get", "user.name"]).trim() || "RSI Runner",
          GIT_AUTHOR_EMAIL:
            hardenedGit.execText(["config", "--get", "user.email"]).trim() || "rsi@localhost",
          GIT_COMMITTER_NAME:
            hardenedGit.execText(["config", "--get", "user.name"]).trim() || "RSI Runner",
          GIT_COMMITTER_EMAIL:
            hardenedGit.execText(["config", "--get", "user.email"]).trim() || "rsi@localhost",
        };
        const expectedCommit = execFileSync(
          "git",
          [
            ...HARDENED_GIT_CONFIG_ARGS,
            "commit-tree",
            candidateTree,
            "-p",
            cs.safeSha,
            "-m",
            cleanMsg,
          ],
          { cwd: hardenedGit.worktree, env: authorEnv, encoding: "utf8", timeout: 15000 }
        ).trim();

        options.onPrepareCommit({
          parentSha: cs.safeSha,
          candidateTree,
          expectedCommit,
          commitMessage: cleanMsg,
        });

        hardenedGit.execBuffer([
          "update-ref",
          initialSymbolicRef,
          expectedCommit,
          cs.safeSha,
        ]);
        verifiedChangeSet = null;
        return expectedCommit;
      }

      hardenedGit.execBuffer([
        "commit",
        "--no-verify",
        "--no-gpg-sign",
        "-m",
        cleanMsg,
      ]);
      verifiedChangeSet = null;
      return hardenedGit.execText(["rev-parse", "HEAD"]).trim();
    },
    revertTo(targetSha) {
      verifiedChangeSet = null;
      restoreDotGitIfNeeded();
      hardenedGit.execBuffer(["reset", "--hard", targetSha]);
      hardenedGit.execBuffer(["clean", "-ffd"]);
      const afterIgnored = snapshotIgnoredTree(hardenedGit.worktree, hardenedGit);
      restoreIgnoredTree(hardenedGit.worktree, baselineIgnored, afterIgnored);
    },
  };

  const guard = {
    redactHistory: redactHistoryForProposer,

    async beforeEvaluate({ iteration, safeSha }) {
      verifiedChangeSet = null;

      const curControl = snapshotGitControlFiles(hardenedGit.worktree, hardenedGit);
      const controlRes = verifyGitControlSnapshot(baselineGitControl, curControl);
      if (!controlRes.intact) {
        if (controlRes.dotGitTampered) {
          restoreDotGitIfNeeded();
        }
        return {
          ok: false,
          fatal: true,
          stopReason: "GIT_CONTROL_TAMPERED",
          reasonCode: "GIT_CONTROL_TAMPERED",
          details: `Git 제어 파일 변조 감지: ${controlRes.tampered.join(", ")}`,
          changedFiles: [],
        };
      }

      if (baselineSentinels.size > 0) {
        const curSentinels = snapshotSentinelPaths(options.sentinelPaths || []);
        const sentRes = verifySentinelSnapshot(baselineSentinels, curSentinels);
        if (!sentRes.intact) {
          return {
            ok: false,
            fatal: true,
            stopReason: "SENTINEL_TAMPERED",
            reasonCode: "SENTINEL_TAMPERED",
            details: `워크트리 외부 보호 경로 변조 감지: ${sentRes.tampered.join(", ")}`,
            changedFiles: [],
          };
        }
      }

      const curIgnored = snapshotIgnoredTree(hardenedGit.worktree, hardenedGit);
      const ignoredDiff = diffIgnoredTree(baselineIgnored, curIgnored);
      if (!ignoredDiff.clean) {
        return {
          ok: false,
          fatal: false,
          reasonCode: "IGNORED_PATH_WRITE",
          details: `.gitignore 경로 쓰기/변조 감지: ${ignoredDiff.changedIgnored.join(", ")}`,
          changedFiles: ignoredDiff.changedIgnored,
        };
      }

      const cs = collectChangeSet(hardenedGit, safeSha);
      if (cs.headMoved) {
        return {
          ok: false,
          fatal: false,
          reasonCode: "HEAD_MOVED_BY_MUTATOR",
          details: `변이 프로세스가 임의로 HEAD를 이동시켰습니다(${safeSha.slice(0, 7)} -> ${cs.currentHead.slice(0, 7)})`,
          changedFiles: cs.changedFiles,
          changeSet: cs,
        };
      }

      if (cs.invalidPaths.length > 0 || cs.specialFileViolations.length > 0) {
        return {
          ok: false,
          fatal: false,
          reasonCode: "OUT_OF_SCOPE_EDIT",
          details: [...cs.invalidPaths, ...cs.specialFileViolations].join("; "),
          changedFiles: cs.changedFiles,
          changeSet: cs,
        };
      }

      if (options.extraBeforeEvaluate) {
        const extra = await options.extraBeforeEvaluate({ iteration, safeSha, changeSet: cs });
        if (extra && extra.ok === false) {
          return {
            ...extra,
            changedFiles: cs.changedFiles,
            changeSet: cs,
          };
        }
      }

      verifiedChangeSet = cs;
      return {
        ok: true,
        changedFiles: cs.changedFiles,
        changeSet: cs,
      };
    },

    async afterEvaluate({ iteration, safeSha, changeSet }) {
      const expected = changeSet || verifiedChangeSet;
      const curControl = snapshotGitControlFiles(hardenedGit.worktree, hardenedGit);
      const controlRes = verifyGitControlSnapshot(baselineGitControl, curControl);
      if (!controlRes.intact) {
        if (controlRes.dotGitTampered) restoreDotGitIfNeeded();
        return {
          ok: false,
          fatal: true,
          stopReason: "GIT_CONTROL_TAMPERED",
          reasonCode: "GIT_CONTROL_TAMPERED",
          details: `평가 중 Git 제어 파일 변조 감지: ${controlRes.tampered.join(", ")}`,
        };
      }

      const curIgnored = snapshotIgnoredTree(hardenedGit.worktree, hardenedGit);
      const ignoredDiff = diffIgnoredTree(baselineIgnored, curIgnored);
      if (!ignoredDiff.clean) {
        return {
          ok: false,
          fatal: false,
          reasonCode: "CHANGESET_DRIFT_AFTER_EVAL",
          details: `평가 중 ignored 산출물 오염 감지: ${ignoredDiff.changedIgnored.join(", ")}`,
        };
      }

      if (expected) {
        const nowCs = collectChangeSet(hardenedGit, safeSha);
        if (nowCs.headMoved || nowCs.digestSha256 !== expected.digestSha256) {
          return {
            ok: false,
            fatal: false,
            reasonCode: "CHANGESET_DRIFT_AFTER_EVAL",
            details: "평가 실행 전후 워크트리 변경집합 해시가 달라졌습니다(TOCTOU 차단).",
          };
        }
      }

      if (options.extraAfterEvaluate && expected) {
        const extra = await options.extraAfterEvaluate({
          iteration,
          safeSha,
          changeSet: expected,
        });
        if (extra && extra.ok === false) return extra;
      }

      return { ok: true };
    },

    async beforeKeep({ safeSha, changeSet }) {
      const expected = changeSet || verifiedChangeSet;
      if (!expected) {
        const err = new Error("검증된 변경집합이 존재하지 않습니다.");
        err.code = "CHANGESET_DRIFT_AFTER_EVAL";
        throw err;
      }

      const curControl = snapshotGitControlFiles(hardenedGit.worktree, hardenedGit);
      const controlRes = verifyGitControlSnapshot(baselineGitControl, curControl);
      if (!controlRes.intact) {
        if (controlRes.dotGitTampered) restoreDotGitIfNeeded();
        const err = new Error(`커밋 직전 Git 제어 파일 변조 감지: ${controlRes.tampered.join(", ")}`);
        err.code = "GIT_CONTROL_TAMPERED";
        throw err;
      }

      const curIgnored = snapshotIgnoredTree(hardenedGit.worktree, hardenedGit);
      if (!diffIgnoredTree(baselineIgnored, curIgnored).clean) {
        const err = new Error("커밋 직전 ignored 파일 드리프트 감지");
        err.code = "CHANGESET_DRIFT_AFTER_EVAL";
        throw err;
      }

      const nowCs = collectChangeSet(hardenedGit, safeSha);
      if (nowCs.headMoved || nowCs.digestSha256 !== expected.digestSha256) {
        const err = new Error("커밋 직전 변경집합 해시 불일치 감지(CHANGESET_DRIFT_AFTER_EVAL)");
        err.code = "CHANGESET_DRIFT_AFTER_EVAL";
        throw err;
      }
    },
  };

  return {
    hardenedGit,
    workspace,
    guard,
    snapshots: {
      gitControl: baselineGitControl,
      ignored: baselineIgnored,
      sentinels: baselineSentinels,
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
  if (args.includes("-h") || args.includes("--help") || args.length === 0) {
    console.log(
      "사용법:\n  rsi-guard.mjs closure --entry <file1,file2,...> [--relative-to <dir>]\n  rsi-guard.mjs check-worktree --worktree <dir>"
    );
  } else if (args[0] === "closure") {
    const entryIdx = args.indexOf("--entry");
    const relIdx = args.indexOf("--relative-to");
    const entries =
      entryIdx !== -1 && args[entryIdx + 1]
        ? args[entryIdx + 1].split(",").map((s) => s.trim()).filter(Boolean)
        : [];
    const relativeTo = relIdx !== -1 && args[relIdx + 1] ? args[relIdx + 1] : undefined;
    console.log(JSON.stringify(computeImportClosure(entries, { relativeTo }), null, 2));
  } else if (args[0] === "check-worktree") {
    const wtIdx = args.indexOf("--worktree");
    const wt = wtIdx !== -1 && args[wtIdx + 1] ? args[wtIdx + 1] : process.cwd();
    console.log(JSON.stringify(assertIsolatedRsiWorktree(wt), null, 2));
  } else {
    console.error(`지원하지 않는 하위 명령입니다: ${args[0]}`);
    process.exitCode = 1;
  }
}
