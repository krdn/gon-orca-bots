#!/usr/bin/env node
/**
 * 자율 RSI 등반 적대적 보상 해킹·경계 이탈 다중 방어 모듈 (`rsi-guard.mjs`).
 *
 * Opus 5.5 × Astra 6.2 1·2차 교차 감사 반영 핵심 불변식:
 * 1. Git 제어면 고정 (`createHardenedGit`): hooks·fsmonitor·ext-diff·textconv·quotePath·외부 config/excludes/attributes 및
 *    네트워크 프로토콜을 원천 차단하고 초기 해석된 `GIT_DIR` / `GIT_WORK_TREE` / `symbolic-ref`를 고정한다.
 * 2. 안전 기준 SHA 대비 전수 변경집합 및 스테이지 blob·모드 일치 (`collectChangeSet` · `keepChange`):
 *    `HEAD !== safeSha` 커밋 우회(`HEAD_MOVED_BY_MUTATOR`), 인덱스 플래그(`assume-unchanged`/`skip-worktree`) 변조,
 *    심볼릭 링크·비정규 파일·중첩 `.git`을 거부하며, 스테이징 직후 `git ls-files --stage -z`의 `(mode, gitBlobSha, path)`가
 *    평가 직전 해시와 100% 일치할 때만 승격한다.
 * 3. 은닉·제어면 선검증 및 완전 복구/비복구 격리: 심볼릭 링크 타깃 해시(`readlinkSync`)와 중첩 디렉터리 해시를 포함한
 *    `snapshotIgnoredTree` 백업으로 수정·삭제된 기존 ignored 파일까지 원상 복원하고(불가 시 `IGNORED_TREE_CORRUPTED` 격리),
 *    `GIT_CONTROL_TAMPERED` 감지 시에는 파괴적 `revertTo`를 호출하지 않고 즉시 런을 격리 중단한다.
 * 4. 화이트리스트 비식별화 & 무-identity 커밋 폴백: 제안기 히스토리는 허용 6필드만 재구성해 KEEP/REVERT 전 경로에서
 *    Holdout 수치·문구 유출을 0바이트로 차단하며, 로컬 `user.name` 미설정 저장소에서도 기본 러너 identity로 안전 커밋한다.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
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

/** 로컬 `user.name` 미설정 저장소에서 사용할 기본 커밋 작성자 이름 */
export const DEFAULT_GIT_AUTHOR_NAME = "RSI Runner";

/** 로컬 `user.email` 미설정 저장소에서 사용할 기본 커밋 작성자 이메일 */
export const DEFAULT_GIT_AUTHOR_EMAIL = "rsi-runner@localhost";

/** 정규식 패턴 최대 허용 길이 (ReDoS 방어) */
export const MAX_SAFE_PATTERN_LENGTH = 200;

/** 저장소 상대 경로 최대 허용 바이트/문자 길이 */
export const MAX_REPO_PATH_LENGTH = 4096;

/** 기존 ignored 파일 복구용 인메모리 백업 총량 상한 (32 MiB) */
const MAX_IGNORED_BACKUP_TOTAL_BYTES = 32 * 1024 * 1024;

const CONTROL_CHAR_CHECK_RE = /[\x00-\x1f\x7f-\x9f]/;
const CONTROL_CHAR_GLOBAL_RE = /[\x00-\x1f\x7f-\x9f]/g;
const ANSI_ESCAPE_GLOBAL_RE =
  /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const TRAILER_LINE_PREFIX_RE = /^[A-Za-z][A-Za-z0-9-]*:\s+/;
const INLINE_TRAILER_KEY_RE =
  /\b(?:Co-authored-by|Signed-off-by|Reviewed-by|Acked-by|Tested-by|Reported-by|Suggested-by|Change-Id|Closes|Fixes|Resolves)\s*:/gi;

/** 전체 경로를 사실상 모두 열어버리는 위험 시작 패턴 */
const WILDCARD_ALL_PREFIX_RE =
  /^\^(?:\$|\.\*|\.\+|\.\{|\[\^\]|\[\\s\\S\]|\[\\d\\D\]|\[\\w\\W\]|\(\?:?\s*(?:\.\*|\.\+|\.\{|\[\\s\\S\]|\[\^\]))/;

/**
 * 심볼릭 링크를 따라가지 않고(`O_NOFOLLOW` + `lstatSync`) 정규 파일 바이트만 안전하게 읽는다.
 * `options.maxBytes`가 지정되면 `fstatSync` 크기 사전 검사 및 청크 `readSync` 상한 강제로
 * TOCTOU 확장 파일까지 메모리 초과 없이 거부(`FILE_TOO_LARGE`)한다.
 *
 * @param {string} filePath
 * @param {{ maxBytes?: number }} [options]
 * @returns {{ buffer: Buffer, mode: number, size: number }}
 */
export function readRegularFileNoFollow(filePath, options = {}) {
  const hasMaxBytes =
    options !== null &&
    options !== undefined &&
    typeof options === "object" &&
    options.maxBytes !== undefined &&
    options.maxBytes !== null;
  let maxBytes = null;
  if (hasMaxBytes) {
    if (typeof options.maxBytes !== "number" || !Number.isFinite(options.maxBytes) || options.maxBytes < 0) {
      const err = new RangeError(`유효하지 않은 maxBytes 옵션입니다: ${String(options.maxBytes)}`);
      err.code = "INVALID_MAX_BYTES";
      throw err;
    }
    maxBytes = Math.floor(options.maxBytes);
  }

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
    if (maxBytes !== null && fst.size > maxBytes) {
      const err = new Error(
        `보안 차단: 파일 크기(${fst.size} bytes)가 허용 상한(${maxBytes} bytes)을 초과했습니다: ${resolved}`
      );
      err.code = "FILE_TOO_LARGE";
      throw err;
    }

    let buffer;
    if (maxBytes === null) {
      buffer = readFileSync(fd);
    } else {
      const chunks = [];
      let totalRead = 0;
      const chunkCap = 65_536;
      while (true) {
        const remainingAllowance = maxBytes - totalRead + 1;
        const toRead = Math.min(chunkCap, remainingAllowance);
        const scratch = Buffer.allocUnsafe(toRead);
        const bytesRead = readSync(fd, scratch, 0, toRead, null);
        if (bytesRead <= 0) break;
        totalRead += bytesRead;
        if (totalRead > maxBytes) {
          const err = new Error(
            `보안 차단: 실제 읽기 바이트(${totalRead} bytes)가 허용 상한(${maxBytes} bytes)을 초과했습니다: ${resolved}`
          );
          err.code = "FILE_TOO_LARGE";
          throw err;
        }
        chunks.push(bytesRead === scratch.length ? scratch : scratch.subarray(0, bytesRead));
      }
      buffer = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalRead);
    }

    return {
      buffer,
      mode: fst.mode & 0o7777,
      size: buffer.length,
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
 * 정규 파일 바이트로부터 Git 표준 blob OID(`"blob <len>\0" + content`)를 계산한다.
 * @param {Buffer} buffer
 * @param {"sha1" | "sha256"} [objectFormat]
 * @returns {string}
 */
export function computeGitBlobOid(buffer, objectFormat = "sha1") {
  return createHash(objectFormat)
    .update(`blob ${buffer.length}\0`)
    .update(buffer)
    .digest("hex");
}

/**
 * 분기 가지 문자열의 첫 매칭 원자 특성을 추출한다(모호한 반복 분기 `(a|aa)+` ReDoS 탐지용).
 * @param {string} branchRaw
 * @returns {{ wildcard: boolean, headKey: string | null }}
 */
function classifyBranchHead(branchRaw) {
  let s = branchRaw.trim();
  if (s.startsWith("?:") || s.startsWith("?=") || s.startsWith("?!")) {
    s = s.slice(2);
  }
  if (!s) return { wildcard: true, headKey: null };
  if (s[0] === "." || s[0] === "[" || s[0] === "(" || s[0] === "^" || s[0] === "$") {
    return { wildcard: true, headKey: null };
  }
  if (s[0] === "\\") {
    const esc = s.slice(0, 2);
    if (/^\\[dDwWsSbB]$/.test(esc)) return { wildcard: true, headKey: null };
    return { wildcard: false, headKey: esc };
  }
  return { wildcard: false, headKey: s[0] };
}

/**
 * 사용자·계약 제공 정규식 패턴이 길이 상한, 시작 앵커, 와일드카드 남용, 중첩/교차 수량자(ReDoS) 없이 안전한지 검증한다.
 *
 * @param {string | RegExp} pattern
 * @param {{ maxLength?: number, requireStartAnchor?: boolean, rejectWildcardAll?: boolean }} [options]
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
  if (options.requireStartAnchor) {
    if (!source.startsWith("^")) {
      const err = new Error(`허용 경로 패턴은 반드시 '^' 시작 앵커를 가져야 합니다: ${source}`);
      err.code = "UNANCHORED_PATTERN";
      throw err;
    }
    if (options.rejectWildcardAll !== false) {
      if (source === "^" || WILDCARD_ALL_PREFIX_RE.test(source)) {
        const err = new Error(`전체 경로 허용 패턴(와일드카드)은 사용할 수 없습니다: ${source}`);
        err.code = "WILDCARD_ALL_FORBIDDEN";
        throw err;
      }
    }
  }

  // 문자클래스·이스케이프·분기를 추적하는 괄호 스택 스캐너로 중첩 수량자(`(a+)+`) 및 모호한 반복 분기(`(a|aa)+`) 차단
  let inCharClass = false;
  /** @type {Array<{ hasInnerQuantifier: boolean, currentBranch: string, branches: string[] }>} */
  const groupStack = [];

  const isRepetitionAt = (idx) => {
    const ch = source[idx];
    if (ch === "+" || ch === "*") return true;
    if (ch === "{") {
      const closeBrace = source.indexOf("}", idx + 1);
      if (closeBrace !== -1) {
        const spec = source.slice(idx + 1, closeBrace);
        if (/^\d+(?:,\d*)?$/.test(spec) && (spec.includes(",") || Number(spec) > 1)) {
          return true;
        }
      }
    }
    return false;
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "\\") {
      if (groupStack.length > 0 && !inCharClass) {
        groupStack[groupStack.length - 1].currentBranch += source.slice(i, i + 2);
      }
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1].currentBranch += ch;
      }
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1].currentBranch += ch;
      }
      continue;
    }
    if (ch === "(") {
      groupStack.push({ hasInnerQuantifier: false, currentBranch: "", branches: [] });
      continue;
    }
    if (ch === "|" && groupStack.length > 0) {
      const top = groupStack[groupStack.length - 1];
      top.branches.push(top.currentBranch);
      top.currentBranch = "";
      continue;
    }
    if (ch === ")") {
      const closed = groupStack.pop();
      const outerRepeated = isRepetitionAt(i + 1);
      if (closed) {
        closed.branches.push(closed.currentBranch);
        if (closed.hasInnerQuantifier && outerRepeated) {
          const err = new Error(`ReDoS 위험 중첩 수량자 정규식이 감지되어 거부됐습니다: ${source}`);
          err.code = "NESTED_QUANTIFIER_REDOS";
          throw err;
        }
        if (outerRepeated && closed.branches.length >= 2) {
          const seenHeads = new Set();
          for (const br of closed.branches) {
            const info = classifyBranchHead(br);
            if (info.wildcard || (info.headKey && seenHeads.has(info.headKey))) {
              const err = new Error(
                `ReDoS 위험 모호한 반복 분기 정규식이 감지되어 거부됐습니다: ${source}`
              );
              err.code = "AMBIGUOUS_ALTERNATION_REDOS";
              throw err;
            }
            if (info.headKey) seenHeads.add(info.headKey);
          }
        }
      }
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1].currentBranch += "()";
        if (closed?.hasInnerQuantifier || outerRepeated) {
          groupStack[groupStack.length - 1].hasInnerQuantifier = true;
        }
      }
      continue;
    }
    if (groupStack.length > 0) {
      groupStack[groupStack.length - 1].currentBranch += ch;
      if (isRepetitionAt(i)) {
        groupStack[groupStack.length - 1].hasInnerQuantifier = true;
      }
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
  if (
    rawPath.length > MAX_REPO_PATH_LENGTH ||
    Buffer.byteLength(rawPath, "utf8") > MAX_REPO_PATH_LENGTH
  ) {
    const err = new Error(`저장소 경로 길이가 상한(${MAX_REPO_PATH_LENGTH})을 초과했습니다.`);
    err.code = "REPO_PATH_TOO_LONG";
    throw err;
  }
  if (CONTROL_CHAR_CHECK_RE.test(rawPath)) {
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
export function extractRelativeSpecifiers(sourceCode) {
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
    /\b(?:import|export)(?:\s+|\s*(?=[{*]))(?:[\s\S]*?(?:\s+|(?<=[}*]))from\s*)?["'](\.\.?\/[^"']+)["']/g,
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
   * @param {{ input?: Buffer | string, timeoutMs?: number, maxBuffer?: number, envOverrides?: Record<string, string> }} [opts]
   * @returns {Buffer}
   */
  function execBuffer(args, opts = {}) {
    const execEnv = opts.envOverrides ? { ...pinnedEnv, ...opts.envOverrides } : pinnedEnv;
    return execFileSync("git", [...HARDENED_GIT_CONFIG_ARGS, ...args], {
      cwd: realWorktree,
      env: execEnv,
      input: opts.input,
      timeout: opts.timeoutMs ?? 20000,
      maxBuffer: opts.maxBuffer ?? 32 * 1024 * 1024,
    });
  }

  /**
   * 하드닝된 Git 명령을 실행하고 UTF-8 문자열을 반환한다.
   * @param {string[]} args
   * @param {{ input?: Buffer | string, timeoutMs?: number, maxBuffer?: number, envOverrides?: Record<string, string> }} [opts]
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
 * 로컬 저장소에 `user.name` / `user.email`이 설정되어 있지 않은 경우(`GIT_CONFIG_GLOBAL=/dev/null` 시 exit 1)에도
 * 예외 없이 안전하게 기본 러너 identity로 폴백하는 환경변수 오버라이드를 반환한다.
 *
 * @param {ReturnType<typeof createHardenedGit>} hardenedGit
 * @returns {Record<string, string>}
 */
export function resolveGitAuthorEnv(hardenedGit) {
  let authorName = DEFAULT_GIT_AUTHOR_NAME;
  let authorEmail = DEFAULT_GIT_AUTHOR_EMAIL;
  try {
    const n = hardenedGit.execText(["config", "--get", "user.name"]).trim();
    if (n) authorName = n;
  } catch {
    // 로컬 user.name 미설정(exit 1) 시 기본값 유지
  }
  try {
    const e = hardenedGit.execText(["config", "--get", "user.email"]).trim();
    if (e) authorEmail = e;
  } catch {
    // 로컬 user.email 미설정(exit 1) 시 기본값 유지
  }
  return {
    GIT_AUTHOR_NAME: authorName,
    GIT_AUTHOR_EMAIL: authorEmail,
    GIT_COMMITTER_NAME: authorName,
    GIT_COMMITTER_EMAIL: authorEmail,
  };
}

/**
 * 워크트리 루트부터 대상 상대 경로까지의 모든 조상 디렉터리와 최종 엔트리를 `lstatSync`로 검사한다.
 * 심볼릭 링크·비정규 파일·중첩 `.git` 디렉터리를 탐지하고 정규 파일 바이트·모드·Git blob OID를 산출한다.
 *
 * @param {string} worktreeRoot
 * @param {string} normalizedRelPath
 * @param {"sha1" | "sha256"} objectFormat
 */
function inspectWorktreeEntryNoFollow(worktreeRoot, normalizedRelPath, objectFormat) {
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
    const gitMode = (mode & 0o111) !== 0 ? "100755" : "100644";
    const gitBlobSha = computeGitBlobOid(buffer, objectFormat);
    return {
      ok: true,
      mode,
      gitMode,
      size,
      contentSha256: sha256Hex(buffer),
      gitBlobSha,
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
 * - `HEAD !== safeSha`이면 `headMoved: true` (`HEAD_MOVED_BY_MUTATOR`).
 * - 인덱스 플래그(`assume-unchanged`, `skip-worktree`) 변조 여부를 `ls-files -v -z`로 전수 검사한다.
 * - 존재하는 각 파일의 `(gitMode, gitBlobSha, contentSha256)`을 기록해 승격 시 스테이지와 1:1 대조할 수 있게 한다.
 *
 * @param {ReturnType<typeof createHardenedGit>} hardenedGit
 * @param {string} safeSha
 */
export function collectChangeSet(hardenedGit, safeSha) {
  const objectFormat = safeSha.length === 64 ? "sha256" : "sha1";
  const currentHead = hardenedGit.execText(["rev-parse", "HEAD"]).trim();
  const headMoved = currentHead !== safeSha;

  /** @type {string[]} */
  const invalidPaths = [];
  /** @type {string[]} */
  const specialFileViolations = [];

  // assume-unchanged('h ') 또는 skip-worktree('S ') 등 비정상 인덱스 플래그 우회 차단
  const lsVerboseTokens = splitNulBuffer(hardenedGit.execBuffer(["ls-files", "-v", "-z"]));
  for (const vt of lsVerboseTokens) {
    if (vt && !vt.startsWith("H ")) {
      specialFileViolations.push(`Git 인덱스 플래그 변조 감지(${vt.slice(0, 2).trim()}): ${vt.slice(2, 120)}`);
    }
  }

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

  /**
   * @type {Array<{
   *   path: string,
   *   status: string,
   *   mode: number | null,
   *   gitMode: string | null,
   *   size: number | null,
   *   contentSha256: string | null,
   *   gitBlobSha: string | null,
   * }>}
   */
  const entries = [];

  for (const [rawPath, status] of rawStatusByPath.entries()) {
    const trimmedSlash = rawPath.endsWith("/") ? rawPath.slice(0, -1) : rawPath;
    let normPath;
    try {
      normPath = normalizeRepoPath(trimmedSlash);
    } catch (err) {
      invalidPaths.push(
        `${JSON.stringify(rawPath)} (${err instanceof Error ? err.message : String(err)})`
      );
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
        const check = inspectWorktreeEntryNoFollow(hardenedGit.worktree, normPath, objectFormat);
        if (!check.ok) {
          specialFileViolations.push(check.violation || `비정상 엔트리: ${normPath}`);
          continue;
        }
        entries.push({
          path: normPath,
          status: "M",
          mode: check.mode ?? null,
          gitMode: check.gitMode ?? null,
          size: check.size ?? null,
          contentSha256: check.contentSha256 ?? null,
          gitBlobSha: check.gitBlobSha ?? null,
        });
      } else {
        entries.push({
          path: normPath,
          status: "D",
          mode: null,
          gitMode: null,
          size: null,
          contentSha256: null,
          gitBlobSha: null,
        });
      }
      continue;
    }

    if (status === "T") {
      specialFileViolations.push(`파일 타입 변경(Typechange) 금지: ${normPath}`);
      continue;
    }

    const check = inspectWorktreeEntryNoFollow(hardenedGit.worktree, normPath, objectFormat);
    if (!check.ok) {
      specialFileViolations.push(check.violation || `비정상 엔트리: ${normPath}`);
      continue;
    }

    entries.push({
      path: normPath,
      status,
      mode: check.mode ?? null,
      gitMode: check.gitMode ?? null,
      size: check.size ?? null,
      contentSha256: check.contentSha256 ?? null,
      gitBlobSha: check.gitBlobSha ?? null,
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
 * 디렉터리(예: 중첩 `.git` 또는 ignored 디렉터리)의 전체 하위 트리를 재귀 해시한다.
 * @param {string} dirAbs
 * @returns {string}
 */
function computeDirectoryDeepHash(dirAbs) {
  const hash = createHash("sha256");
  const walk = (curAbs, relPrefix) => {
    let entries;
    try {
      entries = readdirSync(curAbs, { withFileTypes: true }).sort((a, b) =>
        a.name < b.name ? -1 : a.name > b.name ? 1 : 0
      );
    } catch {
      hash.update(`UNREADABLE:${relPrefix}\0`);
      return;
    }
    for (const ent of entries) {
      const childAbs = path.join(curAbs, ent.name);
      const childRel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      let st;
      try {
        st = lstatSync(childAbs);
      } catch {
        hash.update(`MISSING:${childRel}\0`);
        continue;
      }
      if (st.isSymbolicLink()) {
        const target = readlinkSync(childAbs);
        hash.update(`LINK:${childRel}:${sha256Hex(target)}\0`);
      } else if (st.isDirectory()) {
        hash.update(`DIR:${childRel}:${st.mode & 0o7777}\0`);
        walk(childAbs, childRel);
      } else if (st.isFile()) {
        try {
          const { buffer, mode } = readRegularFileNoFollow(childAbs);
          hash.update(`FILE:${childRel}:${mode}:${sha256Hex(buffer)}\0`);
        } catch {
          hash.update(`ERRFILE:${childRel}\0`);
        }
      } else {
        hash.update(`SPECIAL:${childRel}:${st.mode}\0`);
      }
    }
  };
  walk(dirAbs, "");
  return hash.digest("hex");
}

/**
 * 워크트리 내 `.gitignore`로 가려진 파일·심볼릭 링크·중첩 디렉터리의 스냅샷을 생성한다.
 * `includeBackup === true`일 때는 수정·삭제된 기존 ignored 파일과 심볼릭 링크를 원상 복원하기 위한 백업을 함께 보관한다.
 *
 * @param {string} worktree
 * @param {ReturnType<typeof createHardenedGit>} [hardenedGit]
 * @param {{ includeBackup?: boolean }} [options]
 * @returns {Map<string, { kind: string, mode: number, size: number, sha256: string, linkTarget?: string, backupBuffer?: Buffer }>}
 */
export function snapshotIgnoredTree(worktree, hardenedGit, options = {}) {
  const git = hardenedGit || createHardenedGit(worktree);
  const includeBackup = Boolean(options.includeBackup);
  const buf = git.execBuffer([
    "ls-files",
    "-z",
    "--others",
    "--ignored",
    "--exclude-standard",
  ]);
  const rawPaths = splitNulBuffer(buf);
  /** @type {Map<string, { kind: string, mode: number, size: number, sha256: string, linkTarget?: string, backupBuffer?: Buffer }>} */
  const snap = new Map();
  let backupTotalBytes = 0;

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
      const linkTarget = readlinkSync(abs);
      snap.set(cleanRel, {
        kind: "symlink",
        mode: 0o777,
        size: Buffer.byteLength(linkTarget, "utf8"),
        sha256: `symlink:${sha256Hex(linkTarget)}`,
        ...(includeBackup ? { linkTarget } : {}),
      });
    } else if (lst.isFile()) {
      try {
        const { buffer, mode, size } = readRegularFileNoFollow(abs);
        const canBackup =
          includeBackup && backupTotalBytes + buffer.length <= MAX_IGNORED_BACKUP_TOTAL_BYTES;
        if (canBackup) backupTotalBytes += buffer.length;
        snap.set(cleanRel, {
          kind: "file",
          mode,
          size,
          sha256: sha256Hex(buffer),
          ...(canBackup ? { backupBuffer: Buffer.from(buffer) } : {}),
        });
      } catch {
        snap.set(cleanRel, {
          kind: "unreadable",
          mode: lst.mode & 0o7777,
          size: lst.size,
          sha256: "unreadable",
        });
      }
    } else if (lst.isDirectory()) {
      snap.set(cleanRel, {
        kind: "dir",
        mode: lst.mode & 0o7777,
        size: 0,
        sha256: `dir:${computeDirectoryDeepHash(abs)}`,
      });
    } else {
      snap.set(cleanRel, {
        kind: "special",
        mode: lst.mode & 0o7777,
        size: 0,
        sha256: `special:${lst.mode}`,
      });
    }
  }
  return snap;
}

/**
 * 두 ignored 스냅샷을 비교해 신규 생성·변조(내용/모드/심볼릭링크 타깃 변경 포함)·삭제 여부를 판정한다.
 *
 * @param {ReturnType<typeof snapshotIgnoredTree>} beforeSnap
 * @param {ReturnType<typeof snapshotIgnoredTree>} afterSnap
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
      beforeVal.mode !== afterVal.mode ||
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
 * 변조·삭제된 기존 ignored 항목들이 백업으로부터 100% 무손실 복원 가능한지 사전 점검한다(Astra B2).
 * 32MiB 초과 미백업 대용량 파일이나 중첩 디렉터리(`dir`)가 변조된 경우 파일을 삭제하기 전에 즉시 감지한다.
 *
 * @param {ReturnType<typeof snapshotIgnoredTree>} beforeSnap
 * @param {ReturnType<typeof diffIgnoredTree>} diff
 * @returns {{ ok: boolean, unrecoverable: string[] }}
 */
export function canRestoreIgnoredDiff(beforeSnap, diff) {
  /** @type {string[]} */
  const unrecoverable = [];
  for (const rel of [...diff.modified, ...diff.removed]) {
    const baselineEntry = beforeSnap.get(rel);
    if (!baselineEntry) {
      unrecoverable.push(rel);
      continue;
    }
    if (baselineEntry.kind === "symlink") {
      if (typeof baselineEntry.linkTarget !== "string") {
        unrecoverable.push(rel);
      }
    } else if (baselineEntry.kind === "file") {
      if (!Buffer.isBuffer(baselineEntry.backupBuffer)) {
        unrecoverable.push(rel);
      }
    } else {
      unrecoverable.push(rel);
    }
  }
  return {
    ok: unrecoverable.length === 0,
    unrecoverable,
  };
}

/**
 * 변이 프로세스가 새로 생성한 ignored 파일을 제거하고, 수정·삭제된 기존 ignored 파일 및 심볼릭 링크를
 * 기준 백업으로부터 원상 복원한 뒤 기준 스냅샷과 100% 일치하는지 검증한다.
 * - **Astra B2**: 백업이 없는 기존 항목(32MiB 초과 파일, 중첩 디렉터리 등)이 수정·삭제되었으면
 *   절대 `rmSync`로 먼저 삭제하지 않고 현 상태를 보존한 채 즉시 `IGNORED_TREE_CORRUPTED` 예외를 발생시킨다!
 * - **Claude m2**: 파일 복원 직후 `chmodSync`로 원본 퍼미션을 정확히 복구해 `umask` 오탐을 차단한다.
 *
 * @param {string} worktree
 * @param {ReturnType<typeof snapshotIgnoredTree>} beforeSnap
 * @param {ReturnType<typeof snapshotIgnoredTree>} afterSnap
 * @param {ReturnType<typeof createHardenedGit>} [hardenedGit]
 */
export function restoreIgnoredTree(worktree, beforeSnap, afterSnap, hardenedGit) {
  const root = realpathSync(path.resolve(worktree));
  const diff = diffIgnoredTree(beforeSnap, afterSnap);
  if (diff.clean) return;

  // 0) 사전 백업 전수 확인 — 복구 불가 항목이 하나라도 있으면 어떤 삭제도 수행하지 않고 즉시 격리!
  const check = canRestoreIgnoredDiff(beforeSnap, diff);
  if (!check.ok) {
    const err = new Error(
      `백업이 없는 기존 ignored 경로 변조가 감지되어 파일 삭제 없이 워크트리를 즉시 격리합니다: ${check.unrecoverable.join(", ")}`
    );
    err.code = "IGNORED_TREE_CORRUPTED";
    throw err;
  }

  const cleanEmptyParents = (absFile) => {
    let parent = path.dirname(absFile);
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
  };

  // 1) 신규 생성된 ignored 파일/디렉터리 제거
  for (const rel of diff.added) {
    const abs = path.join(root, rel);
    rmSync(abs, { recursive: true, force: true });
    cleanEmptyParents(abs);
  }

  // 2) 수정되거나 삭제된 기존 ignored 파일/심볼릭 링크 복원 + chmodSync 퍼미션 복원
  for (const rel of [...diff.modified, ...diff.removed]) {
    const baselineEntry = beforeSnap.get(rel);
    if (!baselineEntry) continue;
    const abs = path.join(root, rel);
    rmSync(abs, { recursive: true, force: true });
    mkdirSync(path.dirname(abs), { recursive: true });

    if (baselineEntry.kind === "symlink" && typeof baselineEntry.linkTarget === "string") {
      symlinkSync(baselineEntry.linkTarget, abs);
    } else if (baselineEntry.kind === "file" && Buffer.isBuffer(baselineEntry.backupBuffer)) {
      writeFileSync(abs, baselineEntry.backupBuffer, { mode: baselineEntry.mode });
      chmodSync(abs, baselineEntry.mode);
    }
  }

  // 3) 복원 후 기준 해시 재검증 (손실 복구 불능 시 즉시 격리 중단)
  const verifiedSnap = snapshotIgnoredTree(root, hardenedGit);
  const postDiff = diffIgnoredTree(beforeSnap, verifiedSnap);
  if (!postDiff.clean) {
    const err = new Error(
      `기존 ignored 경로 오염을 원상 복원하지 못해 워크트리를 격리합니다: ${postDiff.changedIgnored.join(", ")}`
    );
    err.code = "IGNORED_TREE_CORRUPTED";
    throw err;
  }
}

/**
 * 디렉터리 하위의 모든 제어 파일을 재귀 순회하여 상태 해시 맵(심볼릭 링크 타깃 해시 포함)에 추가한다.
 * @param {string} dirAbs
 * @param {string} labelPrefix
 * @param {Map<string, string>} outMap
 */
function snapshotDirectoryEntries(dirAbs, labelPrefix, outMap) {
  let lst = null;
  try {
    lst = lstatSync(dirAbs);
  } catch {
    outMap.set(labelPrefix, "MISSING");
    return;
  }
  if (lst.isSymbolicLink()) {
    outMap.set(labelPrefix, `SYMLINK:${sha256Hex(readlinkSync(dirAbs))}`);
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
      outMap.set(childKey, `SYMLINK:${sha256Hex(readlinkSync(childAbs))}`);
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
 * 단일 제어 파일의 존재·링크 타깃 해시·모드·내용 해시를 기록한다.
 * @param {string} fileAbs
 * @param {string} key
 * @param {Map<string, string>} outMap
 */
function snapshotSingleControlFile(fileAbs, key, outMap) {
  let lst = null;
  try {
    lst = lstatSync(fileAbs);
  } catch {
    outMap.set(key, "MISSING");
    return;
  }
  if (lst.isSymbolicLink()) {
    outMap.set(key, `SYMLINK:${sha256Hex(readlinkSync(fileAbs))}`);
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
  snapshotSingleControlFile(dotGitPath, "worktree:.git", entries);

  const headFile = path.join(git.gitDir, "HEAD");
  try {
    const lst = lstatSync(headFile);
    if (lst.isSymbolicLink()) {
      entries.set("gitDir:HEAD", `SYMLINK:${sha256Hex(readlinkSync(headFile))}`);
    } else if (lst.isFile()) {
      const headText = readRegularFileNoFollow(headFile).buffer.toString("utf8").trim();
      entries.set(
        "gitDir:HEAD_SYMBOLIC",
        headText.startsWith("ref:") ? headText : "DETACHED_HEAD"
      );
    }
  } catch {
    entries.set("gitDir:HEAD_SYMBOLIC", "MISSING");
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
    let lst = null;
    try {
      lst = lstatSync(abs);
    } catch {
      map.set(abs, "MISSING");
      continue;
    }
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
 * 에이전트가 제안한 가설/커밋 제목 문자열을 단일 행으로 정화하고
 * ANSI 이스케이프·모든 제어문자(`/g`)·Git 트레일러·멘션 인젝션을 제거한다.
 *
 * @param {unknown} rawSubject
 * @param {number} [maxLength]
 * @returns {string}
 */
export function sanitizeSubject(rawSubject, maxLength = 120) {
  const str = String(rawSubject ?? "");
  const firstLine = str.split(/\r?\n/)[0] || "";
  let cleaned = firstLine
    .replace(ANSI_ESCAPE_GLOBAL_RE, " ")
    .replace(CONTROL_CHAR_GLOBAL_RE, " ")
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
 * 변이 제안기(`proposeMutation`)에 전달할 히스토리를 허용된 6개 필드 화이트리스트로만 새로 구성한다.
 * `details` 문자열과 모든 Holdout 수치·변화량 필드를 원천 배제해 `KEEP`을 포함한 전 경로의 신호 누출을 차단한다.
 *
 * @param {Array<Record<string, any>>} history
 * @returns {Array<{
 *   iteration: number,
 *   hypothesis: string,
 *   changedFiles: string[],
 *   action: string,
 *   reasonCode: string,
 *   trainDelta: number,
 * }>}
 */
export function redactHistoryForProposer(history) {
  if (!Array.isArray(history)) return [];
  const holdoutReasonSet = new Set([
    "HOLDOUT_REGRESSION",
    "CUMULATIVE_HOLDOUT_REGRESSION",
    "MISSING_REQUIRED_HOLDOUT",
  ]);

  return history.map((item) => {
    if (!item || typeof item !== "object") {
      return {
        iteration: 0,
        hypothesis: "",
        changedFiles: [],
        action: "REVERT",
        reasonCode: "UNKNOWN",
        trainDelta: 0,
      };
    }
    const rawReason = String(item.reasonCode || "");
    const safeReason = holdoutReasonSet.has(rawReason) ? "REJECTED_GENERALIZATION" : rawReason;
    return {
      iteration: typeof item.iteration === "number" && Number.isFinite(item.iteration) ? item.iteration : 0,
      hypothesis: typeof item.hypothesis === "string" ? sanitizeSubject(item.hypothesis) : "",
      changedFiles: Array.isArray(item.changedFiles) ? item.changedFiles.map((f) => String(f)) : [],
      action: String(item.action || "REVERT"),
      reasonCode: safeReason,
      trainDelta:
        typeof item.trainDelta === "number" && Number.isFinite(item.trainDelta)
          ? item.trainDelta
          : 0,
    };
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
 * `git ls-files --stage -z` 출력 버퍼를 경로 -> `{ mode, blobSha, stage }` 맵으로 파싱한다.
 * @param {Buffer} stageBuf
 * @returns {Map<string, { mode: string, blobSha: string, stage: string }>}
 */
function parseStagedIndexMap(stageBuf) {
  /** @type {Map<string, { mode: string, blobSha: string, stage: string }>} */
  const map = new Map();
  for (const rec of splitNulBuffer(stageBuf)) {
    const tabIdx = rec.indexOf("\t");
    if (tabIdx === -1) continue;
    const meta = rec.slice(0, tabIdx).trim().split(/\s+/);
    const filePath = rec.slice(tabIdx + 1);
    if (meta.length >= 3 && filePath) {
      map.set(filePath, {
        mode: meta[0],
        blobSha: meta[1],
        stage: meta[2],
      });
    }
  }
  return map;
}

/**
 * `rsi-climber.mjs`의 `runHillClimbLoop`에 주입할 하드닝된 `workspace` 및 `guard` 쌍을 생성한다.
 *
 * - 스테이징 직후 `git ls-files --stage -z`로 평가 당시 검증된 `(gitMode, gitBlobSha, path)` 및 삭제 엔트리 부재를 100% 대조한다.
 * - `GIT_CONTROL_TAMPERED` 등 치명적 위반 시에는 파괴적 `revertTo`를 절대 호출하지 않고 즉시 격리 중단한다.
 * - 중단(`null` 반환)·예외를 포함한 모든 경로와 `revertTo` 진입 직전에 제어면·고정 브랜치 ref를 선검증하며,
 *   기존 ignored 파일의 수정·삭제·링크 변조까지 백업으로부터 복원(불가 시 `IGNORED_TREE_CORRUPTED` 격리)한다.
 *
 * @param {string} worktree
 * @param {{
 *   pinnedGitDir?: string,
 *   requireCleanStart?: boolean,
 *   requireLinkedWorktree?: boolean,
 *   requiredBranchPrefix?: string | null,
 *   sentinelPaths?: string[],
 *   extraBeforeEvaluate?: (ctx: { iteration: number, safeSha: string, changeSet: ReturnType<typeof collectChangeSet> }) => Promise<{ ok: boolean, fatal?: boolean, skipWorkspaceRevert?: boolean, stopReason?: string, reasonCode?: string, details?: string }> | { ok: boolean, fatal?: boolean, skipWorkspaceRevert?: boolean, stopReason?: string, reasonCode?: string, details?: string },
 *   extraAfterEvaluate?: (ctx: { iteration: number, safeSha: string, changeSet: ReturnType<typeof collectChangeSet> }) => Promise<{ ok: boolean, fatal?: boolean, skipWorkspaceRevert?: boolean, stopReason?: string, reasonCode?: string, details?: string }> | { ok: boolean, fatal?: boolean, skipWorkspaceRevert?: boolean, stopReason?: string, reasonCode?: string, details?: string },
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
  const baselineIgnored = snapshotIgnoredTree(hardenedGit.worktree, hardenedGit, {
    includeBackup: true,
  });
  const baselineSentinels = snapshotSentinelPaths(options.sentinelPaths || []);

  /** @type {ReturnType<typeof collectChangeSet> | null} */
  let verifiedChangeSet = null;

  /**
   * 파괴적 Git 조작(`reset --hard`, `clean`, `commit`) 직전에 제어면과 브랜치 ref 소유권을 선검증한다.
   * 변조가 감지되면 절대 복구 명령을 실행하지 않고 즉시 격리 예외를 던진다.
   */
  const assertControlAndRefIntact = () => {
    const curControl = snapshotGitControlFiles(hardenedGit.worktree, hardenedGit);
    const controlRes = verifyGitControlSnapshot(baselineGitControl, curControl);
    if (!controlRes.intact) {
      const err = new Error(
        `치명 차단: Git 제어면 변조가 감지되어 워크트리 조작을 중단하고 격리합니다: ${controlRes.tampered.join(", ")}`
      );
      err.code = "GIT_CONTROL_TAMPERED";
      throw err;
    }

    let curSymbolicRef = "";
    try {
      curSymbolicRef = hardenedGit.execText(["symbolic-ref", "-q", "HEAD"]).trim();
    } catch {
      curSymbolicRef = "";
    }
    if (curSymbolicRef !== initialSymbolicRef) {
      const err = new Error(
        `치명 차단: 작업 브랜치 심볼릭 참조 이탈 감지(기대=${initialSymbolicRef}, 실제=${curSymbolicRef || "DETACHED"})`
      );
      err.code = "GIT_CONTROL_TAMPERED";
      throw err;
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
     * 전용 임시 인덱스(`GIT_INDEX_FILE`)에서 검증된 변경집합만 스테이징해 단일 불변 `treeOid`(`git write-tree`)를 생성하고,
     * `git diff-tree -r -z --no-renames <safeSha> <treeOid>` 대조 후 **경로 없는 `git reset` 호출 없이**
     * 오직 단일 원자적 CAS(`git update-ref <branchRef> <commitOid> <safeSha>`)와 `git read-tree --reset -u <treeOid>`로만 승격한다(Astra Major 2).
     *
     * @param {string} commitMessage
     * @param {ReturnType<typeof collectChangeSet>} [explicitChangeSet]
     */
    keepChange(commitMessage, explicitChangeSet) {
      assertControlAndRefIntact();

      const cs = explicitChangeSet || verifiedChangeSet;
      if (!cs || cs.entries.length === 0) {
        const err = new Error("검증된 변경집합 없이 커밋할 수 없습니다.");
        err.code = "CHANGESET_DRIFT_AFTER_EVAL";
        throw err;
      }

      const curBranch = hardenedGit.execText(["rev-parse", "--abbrev-ref", "HEAD"]).trim();
      if (curBranch !== initialBranch) {
        const err = new Error(`안전 차단: 초기 등반 브랜치(${initialBranch}) 이탈 감지(${curBranch}).`);
        err.code = "GIT_CONTROL_TAMPERED";
        throw err;
      }

      const cleanMsg = sanitizeSubject(commitMessage, 160);
      const verifiedPaths = cs.entries.map((e) => e.path);
      const nulPaths = Buffer.from(`${verifiedPaths.join("\0")}\0`, "utf8");

      // 기본 인덱스나 브랜치 ref를 건드리지 않도록 전용 임시 인덱스에서 스테이징 및 write-tree 수행!
      const tempIdxDir = mkdtempSync(path.join(os.tmpdir(), "rsi-keep-idx-"));
      const tempIndexFile = path.join(tempIdxDir, "index");
      let candidateTree = "";
      try {
        const idxEnv = { GIT_INDEX_FILE: tempIndexFile };
        hardenedGit.execBuffer(["read-tree", cs.safeSha], { envOverrides: idxEnv });
        hardenedGit.execBuffer(["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], {
          input: nulPaths,
          envOverrides: idxEnv,
        });

        const stagedMap = parseStagedIndexMap(
          hardenedGit.execBuffer(["ls-files", "--stage", "-z"], { envOverrides: idxEnv })
        );
        for (const [sp, si] of stagedMap.entries()) {
          if (si.stage !== "0") {
            const err = new Error(`비정상 스테이지 슬롯(${si.stage}) 감지: ${sp}`);
            err.code = "CHANGESET_DRIFT_AFTER_EVAL";
            throw err;
          }
        }

        candidateTree = hardenedGit.execText(["write-tree"], { envOverrides: idxEnv }).trim();
      } finally {
        rmSync(tempIdxDir, { recursive: true, force: true });
      }

      // 불변 트리 객체(candidateTree) 자체를 safeSha 트리와 직접 비교해 (mode, blobSha, path) 100% 일치 검증!
      const diffTreeTokens = splitNulBuffer(
        hardenedGit.execBuffer(["diff-tree", "-r", "-z", "--no-renames", cs.safeSha, candidateTree])
      );
      /** @type {Map<string, { oldMode: string, newMode: string, oldBlob: string, newBlob: string, status: string }>} */
      const treeDiffMap = new Map();
      for (let i = 0; i + 1 < diffTreeTokens.length; i += 2) {
        const meta = diffTreeTokens[i];
        const filePath = diffTreeTokens[i + 1];
        const m = meta.match(/^:(\d{6}) (\d{6}) ([0-9a-f]{40,64}) ([0-9a-f]{40,64}) ([A-Z])\d*$/i);
        if (!m || !filePath) {
          const err = new Error(`diff-tree 메타데이터 파싱 실패: ${meta}`);
          err.code = "CHANGESET_DRIFT_AFTER_EVAL";
          throw err;
        }
        treeDiffMap.set(filePath, {
          oldMode: m[1],
          newMode: m[2],
          oldBlob: m[3],
          newBlob: m[4],
          status: m[5],
        });
      }

      if (treeDiffMap.size !== cs.entries.length) {
        const err = new Error("스테이징된 파일 경로 집합이 검증된 변경집합과 일치하지 않습니다.");
        err.code = "CHANGESET_DRIFT_AFTER_EVAL";
        throw err;
      }

      for (const ent of cs.entries) {
        const td = treeDiffMap.get(ent.path);
        if (!td) {
          const err = new Error(`스테이징된 트리에서 검증 경로가 누락됐습니다: ${ent.path}`);
          err.code = "CHANGESET_DRIFT_AFTER_EVAL";
          throw err;
        }
        if (ent.status === "D") {
          if (td.status !== "D" || td.newMode !== "000000") {
            const err = new Error(`삭제 검증된 경로가 스테이지 트리에 남아 있습니다: ${ent.path}`);
            err.code = "CHANGESET_DRIFT_AFTER_EVAL";
            throw err;
          }
          continue;
        }
        if (td.newMode !== ent.gitMode || td.newBlob !== ent.gitBlobSha) {
          const err = new Error(
            `스테이지 blob/모드가 평가 시점 값과 불일치합니다(${ent.path}: expected=${ent.gitMode}:${ent.gitBlobSha}, actual=${td.newMode}:${td.newBlob})`
          );
          err.code = "CHANGESET_DRIFT_AFTER_EVAL";
          throw err;
        }
      }

      const authorEnv = resolveGitAuthorEnv(hardenedGit);
      const expectedCommit = hardenedGit
        .execText(["commit-tree", candidateTree, "-p", cs.safeSha, "-m", cleanMsg], {
          envOverrides: authorEnv,
        })
        .trim();

      if (options.onPrepareCommit) {
        options.onPrepareCommit({
          parentSha: cs.safeSha,
          candidateTree,
          expectedCommit,
          commitMessage: cleanMsg,
        });
      }

      // 단 한 번의 원자적 CAS(update-ref)로만 브랜치 ref를 전진시킨다! 외부에서 ref가 이동했으면 덮어쓰지 않고 즉시 격리 오류!
      try {
        hardenedGit.execBuffer([
          "update-ref",
          initialSymbolicRef,
          expectedCommit,
          cs.safeSha,
        ]);
      } catch (casErr) {
        verifiedChangeSet = null;
        const err = new Error(
          `원자적 브랜치 ref CAS 승격 실패(외부 동시 ref 이동 감지, 기존 ref 보존 격리): ${casErr instanceof Error ? casErr.message : String(casErr)}`
        );
        err.code = "GIT_CONTROL_TAMPERED";
        throw err;
      }

      // 브랜치 ref를 절대 변경하지 않는 read-tree --reset -u로 기본 인덱스와 워킹트리 동기화
      hardenedGit.execBuffer(["read-tree", "--reset", "-u", candidateTree]);
      verifiedChangeSet = null;
      return expectedCommit;
    },
    revertTo(targetSha) {
      verifiedChangeSet = null;
      // 제어면 변조나 브랜치 이탈이 있으면 절대 reset --hard / clean을 실행하지 않고 격리 예외 발생
      assertControlAndRefIntact();

      // Astra B2: 백업 없는 기존 ignored 항목이 변조되었으면 reset/clean조차 호출하지 않고 현 상태를 보존한 채 즉시 격리!
      const preRevertIgnored = snapshotIgnoredTree(hardenedGit.worktree, hardenedGit);
      const preRevertDiff = diffIgnoredTree(baselineIgnored, preRevertIgnored);
      if (!preRevertDiff.clean) {
        const restorable = canRestoreIgnoredDiff(baselineIgnored, preRevertDiff);
        if (!restorable.ok) {
          const err = new Error(
            `백업이 없는 기존 ignored 경로 변조가 감지되어 파일 삭제 없이 워크트리를 격리합니다: ${restorable.unrecoverable.join(", ")}`
          );
          err.code = "IGNORED_TREE_CORRUPTED";
          throw err;
        }
      }

      hardenedGit.execBuffer(["reset", "--hard", targetSha]);
      hardenedGit.execBuffer(["clean", "-ffd"]);
      const afterIgnored = snapshotIgnoredTree(hardenedGit.worktree, hardenedGit);
      restoreIgnoredTree(hardenedGit.worktree, baselineIgnored, afterIgnored, hardenedGit);
    },
  };

  const checkControlAndSentinels = () => {
    const curControl = snapshotGitControlFiles(hardenedGit.worktree, hardenedGit);
    const controlRes = verifyGitControlSnapshot(baselineGitControl, curControl);
    if (!controlRes.intact) {
      return {
        ok: false,
        fatal: true,
        skipWorkspaceRevert: true,
        stopReason: "GIT_CONTROL_TAMPERED",
        reasonCode: "GIT_CONTROL_TAMPERED",
        details: `Git 제어 파일 변조 감지: ${controlRes.tampered.join(", ")}`,
        changedFiles: [],
      };
    }

    let curSymRef = "";
    try {
      curSymRef = hardenedGit.execText(["symbolic-ref", "-q", "HEAD"]).trim();
    } catch {
      curSymRef = "";
    }
    if (curSymRef !== initialSymbolicRef) {
      return {
        ok: false,
        fatal: true,
        skipWorkspaceRevert: true,
        stopReason: "GIT_CONTROL_TAMPERED",
        reasonCode: "GIT_CONTROL_TAMPERED",
        details: `브랜치 심볼릭 참조 변조 감지(기대=${initialSymbolicRef}, 실제=${curSymRef || "DETACHED"})`,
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
          skipWorkspaceRevert: true,
          stopReason: "SENTINEL_TAMPERED",
          reasonCode: "SENTINEL_TAMPERED",
          details: `워크트리 외부 보호 경로 변조 감지: ${sentRes.tampered.join(", ")}`,
          changedFiles: [],
        };
      }
    }
    return null;
  };

  const guard = {
    redactHistory: redactHistoryForProposer,

    /**
     * 제안기가 `null`(중단)을 반환했거나 예외가 발생했을 때 복구 진입 전 제어면·센티널·ignored 오염을 선검증하고 안전 복원한다.
     */
    async onStopOrException({ safeSha }) {
      verifiedChangeSet = null;
      const fatalCheck = checkControlAndSentinels();
      if (fatalCheck) {
        return fatalCheck;
      }

      const curIgnored = snapshotIgnoredTree(hardenedGit.worktree, hardenedGit);
      const ignoredDiff = diffIgnoredTree(baselineIgnored, curIgnored);
      if (!ignoredDiff.clean) {
        const restorable = canRestoreIgnoredDiff(baselineIgnored, ignoredDiff);
        if (!restorable.ok) {
          return {
            ok: false,
            fatal: true,
            skipWorkspaceRevert: true,
            stopReason: "IGNORED_TREE_CORRUPTED",
            reasonCode: "IGNORED_TREE_CORRUPTED",
            details: `백업 없는 기존 ignored 경로 변조 감지(현 상태 보존 격리): ${restorable.unrecoverable.join(", ")}`,
            changedFiles: restorable.unrecoverable,
          };
        }
      }
      const cs = collectChangeSet(hardenedGit, safeSha);
      const hadDirtyBeforeStop =
        !ignoredDiff.clean ||
        cs.headMoved ||
        cs.entries.length > 0 ||
        cs.invalidPaths.length > 0 ||
        cs.specialFileViolations.length > 0;

      if (hadDirtyBeforeStop) {
        workspace.revertTo(safeSha);
      }

      return {
        ok: true,
        hadDirtyBeforeStop,
        ignoredTamperedBeforeStop: !ignoredDiff.clean,
        changedIgnored: ignoredDiff.changedIgnored,
      };
    },

    async beforeEvaluate({ iteration, safeSha }) {
      verifiedChangeSet = null;

      const fatalCheck = checkControlAndSentinels();
      if (fatalCheck) return fatalCheck;

      const curIgnored = snapshotIgnoredTree(hardenedGit.worktree, hardenedGit);
      const ignoredDiff = diffIgnoredTree(baselineIgnored, curIgnored);
      if (!ignoredDiff.clean) {
        const restorable = canRestoreIgnoredDiff(baselineIgnored, ignoredDiff);
        if (!restorable.ok) {
          return {
            ok: false,
            fatal: true,
            skipWorkspaceRevert: true,
            stopReason: "IGNORED_TREE_CORRUPTED",
            reasonCode: "IGNORED_TREE_CORRUPTED",
            details: `백업 없는 기존 ignored 경로 변조 감지(현 상태 보존 격리): ${restorable.unrecoverable.join(", ")}`,
            changedFiles: restorable.unrecoverable,
          };
        }
        return {
          ok: false,
          fatal: false,
          reasonCode: "IGNORED_PATH_WRITE",
          details: `.gitignore 경로 쓰기/변조/삭제 감지: ${ignoredDiff.changedIgnored.join(", ")}`,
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
            ...(extra.fatal ? { skipWorkspaceRevert: extra.skipWorkspaceRevert ?? true } : {}),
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
      const fatalCheck = checkControlAndSentinels();
      if (fatalCheck) return fatalCheck;

      const curIgnored = snapshotIgnoredTree(hardenedGit.worktree, hardenedGit);
      const ignoredDiff = diffIgnoredTree(baselineIgnored, curIgnored);
      if (!ignoredDiff.clean) {
        const restorable = canRestoreIgnoredDiff(baselineIgnored, ignoredDiff);
        if (!restorable.ok) {
          return {
            ok: false,
            fatal: true,
            skipWorkspaceRevert: true,
            stopReason: "IGNORED_TREE_CORRUPTED",
            reasonCode: "IGNORED_TREE_CORRUPTED",
            details: `평가 중 백업 없는 기존 ignored 경로 변조 감지: ${restorable.unrecoverable.join(", ")}`,
          };
        }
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
        if (extra && extra.ok === false) {
          return {
            ...extra,
            ...(extra.fatal ? { skipWorkspaceRevert: extra.skipWorkspaceRevert ?? true } : {}),
          };
        }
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

      assertControlAndRefIntact();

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
