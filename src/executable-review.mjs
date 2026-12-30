#!/usr/bin/env node
/**
 * 고위험 신뢰 동일 저장소 PR(`isCrossRepository === false`) 전용 `Executable Review` 실행기·불변 증거 검증기 (`executable-review.mjs`).
 *
 * Phase 2 (P1) 불변식:
 * 1. `src/model-policy.json`만을 단일 정책 원천(SSOT)으로 사용한다.
 * 2. 신뢰 동일 저장소 고위험 PR 한정(`isCrossRepository === false`, `trustedAuthor === true`,
 *    `risk === "high"`, 허용 저장소 allowlist, `offlineEnvEnforced !== false`) — 포크·미확인·비신뢰 PR은 즉시 Fail-Closed 차단한다.
 * 3. 격리된 읽기 전용 detached 워크트리(`git worktree add --detach <tmp> <headRefOid>`)에서만 결함 재현 테스트를 실행한다:
 *    - 커널 `bwrap` 가용 시 `--ro-bind` + `--unshare-net` + `.git` 은닉(`exposeGitMetadata: false`)으로 강제 격리한다.
 *    - `bwrap` 미가용 환경(단, `requireKernelSandbox !== true`)에서는 재귀 `chmod` 읽기 전용 잠금 + 격리 `HOME`/`TMPDIR` +
 *      `buildSafeExecEnv`(`SQLX_OFFLINE=true`, 시크릿 전수 스트리핑) + 실행 후 `git status --porcelain` 무변경 검증으로 방어한다.
 *    - `finally`에서 임시 워크트리 권한 복구·`git worktree remove --force`·임시 디렉터리 완전 정리를 보장한다(원본 저장소 0바이트 무접촉).
 * 4. 불변 증거 봉인(`audit-executable-review-evidence/1`): 레닥션 완료된 정규화 JSON의 SHA-256 봉인 해시(`canonicalDigestSha256`)와
 *    서브 해시(`fileSha256`, `excerptSha256`, `stdoutSha256`, `stderrSha256`, `combinedOutputSha256`) 및 `deepFreeze`를 적용한다.
 * 5. `validateExecutableReviewResult`: `audit-dispatch`가 결과를 수락하기 전 ① 불변 해시 무결성, ② 40자 `headRefOid` 일치,
 *    ③ `파일:라인` 범위·발췌 정합성, ④ 격리 읽기 전용 명령 실행 출력, ⑤ 저장소 신뢰(`isCrossRepository === false`, allowlist,
 *    `trustedAuthor`, `SQLX_OFFLINE=true`, 시크릿 제거)를 모두 Fail-Closed 검증한다.
 */

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  DEFAULT_MODEL_POLICY,
  loadModelPolicy,
  redactDeep,
  redactText,
  validateModelPolicyStructure,
} from "./model-advisor.mjs";
import { buildSafeExecEnv, DEFAULT_SAFE_ENV_POLICY } from "./project-registry.mjs";
import {
  MAX_REPO_PATH_LENGTH,
  createHardenedGit,
  readRegularFileNoFollow,
  sha256Hex,
} from "./rsi-guard.mjs";
import { createBwrapBackend } from "./sandbox-runtime.mjs";

/** 고위험 Executable Review 불변 증거 스키마 */
export const EXECUTABLE_REVIEW_EVIDENCE_SCHEMA = "audit-executable-review-evidence/1";

/** 고위험 Executable Review 수락 검증 스키마 */
export const EXECUTABLE_REVIEW_VALIDATION_SCHEMA = "audit-executable-review-validation/1";

const FULL_HEX_OID_RE = /^[a-f0-9]{40}$/i;
const GIT_BLOB_OID_RE = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i;
const SHA256_RE = /^[a-f0-9]{64}$/i;
const LINE_RANGE_TOKEN_RE = /^(\d{1,10})(?:-(\d{1,10}))?$/;
const MAX_PATH_SEGMENTS = 64;
const MAX_SEGMENT_LENGTH = 255;
const SENSITIVE_DIRECTORY_SEGMENTS = new Set([".git", ".secrets", ".ssh", ".aws", ".gnupg"]);
const SENSITIVE_EXACT_FILENAMES = new Set([
  ".npmrc",
  ".netrc",
  ".pypirc",
  "id_rsa",
  "id_rsa.pub",
  "id_ed25519",
  "id_ed25519.pub",
  "id_ecdsa",
  "id_ecdsa.pub",
  "id_dsa",
  "id_dsa.pub",
]);
const SENSITIVE_EXTENSIONS = Object.freeze([".pem", ".key", ".p12", ".pfx", ".jks", ".keystore", ".kdbx"]);
const VALID_SANDBOX_MODES = new Set(["bwrap-ro", "chmod-ro-worktree", "injected-ro"]);
const REQUESTED_SANDBOX_MODES = new Set(["auto", "bwrap", "chmod-ro"]);
const VALID_REPRO_MODES = new Set(["fail_proves_defect", "pass_proves_defect"]);

/**
 * 실제 커널 `bwrap-ro` 실행 경로에서만 기록되는 모듈 비공개 신뢰 다이제스트 원장(R3-1).
 * 공개 `createImmutableExecutableEvidence` 생성기나 `chmod-ro` 경로는 이 원장에 절대 기록하지 않는다.
 */
const MAX_TRUSTED_KERNEL_DIGESTS = 4096;
const TRUSTED_KERNEL_RUNNER_DIGESTS = new Set();

/**
 * 실제 커널 `bwrap-ro` 실행이 생성한 봉인 다이제스트를 내부 원장에 기록한다(R3-1).
 * @param {string} digest
 */
function recordTrustedKernelRunnerDigest(digest) {
  if (typeof digest !== "string" || !SHA256_RE.test(digest)) return;
  const lower = digest.toLowerCase();
  if (TRUSTED_KERNEL_RUNNER_DIGESTS.size >= MAX_TRUSTED_KERNEL_DIGESTS) {
    const oldest = TRUSTED_KERNEL_RUNNER_DIGESTS.values().next().value;
    if (oldest) TRUSTED_KERNEL_RUNNER_DIGESTS.delete(oldest);
  }
  TRUSTED_KERNEL_RUNNER_DIGESTS.add(lower);
}

/**
 * SSOT 정책 allowlist를 권위 기준으로 고정하고, 옵션 allowlist가 제공되면 정책과의 교집합(축소)만 허용한다(R3-3).
 * @param {any} policy
 * @param {unknown} optionsAllowed
 * @returns {Set<string>}
 */
function resolveEffectiveExecAllowlist(policy, optionsAllowed) {
  const policySet = new Set(
    (Array.isArray(policy?.allowedRepositories) ? policy.allowedRepositories : [])
      .map((r) => normalizeExecRepoKey(r, policy))
      .filter(Boolean)
  );
  if (optionsAllowed === undefined) return policySet;
  if (!Array.isArray(optionsAllowed)) return new Set();
  const intersected = new Set();
  for (const r of optionsAllowed) {
    const key = normalizeExecRepoKey(r, policy);
    if (key && policySet.has(key)) intersected.add(key);
  }
  return intersected;
}

/**
 * 실행 전과 수락 검증 시 동일하게 사용하는 재현 명령 `argv` 검증기(m3).
 * 빈 문자열·공백 전용 문자열·NUL 포함 인자를 모두 Fail-Closed 거부한다.
 * @param {unknown} argv
 * @returns {{ ok: true, argv: string[] } | { ok: false, reason: string }}
 */
export function validateExecutableArgv(argv) {
  if (!Array.isArray(argv) || argv.length === 0) {
    return { ok: false, reason: "결함 재현 명령(argv)은 비어 있지 않은 문자열 배열이어야 합니다." };
  }
  const clean = [];
  for (const arg of argv) {
    if (typeof arg !== "string" || arg.trim().length === 0 || arg.includes("\0")) {
      return { ok: false, reason: `유효하지 않거나 공백 전용인 argv 원소입니다: ${describeUntrustedValue(arg)}` };
    }
    clean.push(arg);
  }
  return { ok: true, argv: clean };
}

/**
 * 기본 `fail_proves_defect` 모드에서 테스트 본문이 실행되지 못한 실행 준비·모듈/테스트 파일 누락 오류를 판별한다(m5).
 * @param {number | null} exitCode
 * @param {string} combinedOutput
 * @returns {boolean}
 */
function isExecutionSetupError(exitCode, combinedOutput) {
  if (exitCode === 126 || exitCode === 127) return true;
  const text = typeof combinedOutput === "string" ? combinedOutput : "";
  if (!text) return false;
  if (/\b(?:ERR_MODULE_NOT_FOUND|MODULE_NOT_FOUND)\b/.test(text)) return true;
  if (/Cannot find (?:module|package|file)\s+['"`]/i.test(text)) return true;
  if (/Could not find ['"`][^'"`]+['"`]/i.test(text)) return true;
  if (/\bENOENT\b.*no such file or directory/i.test(text)) return true;
  if (/can't open file ['"`]/i.test(text)) return true;
  if (/No test files found/i.test(text)) return true;
  if (/command not found/i.test(text)) return true;
  return false;
}
const EXTRA_CHECKOUT_HARDENING_ARGS = Object.freeze([
  "-c",
  "filter.lfs.smudge=",
  "-c",
  "filter.lfs.process=",
  "-c",
  "filter.lfs.clean=",
]);

/**
 * 일반 plain object 여부를 판별한다.
 * @param {unknown} val
 * @returns {val is Record<string, any>}
 */
function isPlainObject(val) {
  return Boolean(val) && typeof val === "object" && !Array.isArray(val);
}

/**
 * 비신뢰 값을 `TypeError` 없이 안전 문자열로 요약한다.
 * @param {unknown} val
 * @returns {string}
 */
function describeUntrustedValue(val) {
  if (val === null) return "null";
  if (val === undefined) return "undefined";
  if (typeof val === "string") return val.length > 80 ? `${val.slice(0, 80)}...` : val;
  if (typeof val === "number" || typeof val === "boolean") return `${val}`;
  if (Array.isArray(val)) return `array(length=${val.length})`;
  return `type:${typeof val}`;
}

/**
 * 안전 문자열 트림 헬퍼.
 * @param {unknown} val
 * @returns {string}
 */
function safeTrimString(val) {
  return typeof val === "string" ? val.trim() : "";
}

/**
 * 객체를 재귀적으로 동결한다(메모리 내 증거 변조 방지).
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepFreeze(value) {
  if (!value || typeof value !== "object") return value;
  Object.freeze(value);
  for (const val of Object.values(value)) {
    if (val && typeof val === "object" && !Object.isFrozen(val)) {
      deepFreeze(val);
    }
  }
  return value;
}

/**
 * 결정론적 키 정렬 정규 JSON 직렬화(불변 증거 SHA-256 봉인용, 순환 참조 시 명시적 오류 발생).
 * @param {unknown} value
 * @param {WeakSet<object>} [seen]
 * @returns {string}
 */
export function canonicalJsonStringify(value, seen = new WeakSet()) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (seen.has(value)) {
    const err = new Error("순환 참조 객체는 불변 증거로 직렬화할 수 없습니다.");
    err.code = "CIRCULAR_EVIDENCE_OBJECT";
    throw err;
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return `[${value.map((item) => (item === undefined ? "null" : canonicalJsonStringify(item, seen))).join(",")}]`;
    }
    const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const pairs = [];
    for (const k of keys) {
      const v = /** @type {Record<string, unknown>} */ (value)[k];
      if (v === undefined) continue;
      pairs.push(`${JSON.stringify(k)}:${canonicalJsonStringify(v, seen)}`);
    }
    return `{${pairs.join(",")}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * SSOT 정책 객체를 안전하게 해석한다(partial 평문 객체는 SSOT 기본값 병합, malformed 입력은 Fail-Closed 반환).
 * @param {{ policy?: unknown, policyPath?: string }} [options]
 * @returns {{ ok: true, policy: any } | { ok: false, code: string, reason: string }}
 */
function resolvePolicySafe(options = {}) {
  if (options?.policy !== undefined && options.policy !== null) {
    const schemaCheck = validateModelPolicyStructure(options.policy);
    if (!schemaCheck.ok) {
      return {
        ok: false,
        code: "MALFORMED_MODEL_POLICY",
        reason: schemaCheck.reason,
      };
    }
    const raw = options.policy;
    return {
      ok: true,
      policy: {
        ...DEFAULT_MODEL_POLICY,
        ...raw,
        antiHallucinationGuards: {
          ...DEFAULT_MODEL_POLICY.antiHallucinationGuards,
          ...(raw.antiHallucinationGuards || {}),
          highRiskExecutableReview: {
            ...DEFAULT_MODEL_POLICY.antiHallucinationGuards.highRiskExecutableReview,
            ...(raw.antiHallucinationGuards?.highRiskExecutableReview || {}),
          },
        },
        allowedRepositories: raw.allowedRepositories ?? DEFAULT_MODEL_POLICY.allowedRepositories,
      },
    };
  }
  if (options?.policyPath !== undefined && options.policyPath !== null) {
    if (typeof options.policyPath !== "string" || !options.policyPath.trim()) {
      return {
        ok: false,
        code: "MALFORMED_MODEL_POLICY",
        reason: `유효하지 않은 policyPath입니다: ${describeUntrustedValue(options.policyPath)}`,
      };
    }
    try {
      return { ok: true, policy: loadModelPolicy(options.policyPath.trim()) };
    } catch (err) {
      return {
        ok: false,
        code: "MALFORMED_MODEL_POLICY",
        reason: `model-policy 로드 실패: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
  return { ok: true, policy: DEFAULT_MODEL_POLICY };
}

/**
 * SSOT `highRiskExecutableReview` 설정을 읽는다.
 * @param {any} policy
 */
function getExecutableReviewConfig(policy) {
  const cfg = policy?.antiHallucinationGuards?.highRiskExecutableReview || {};
  return {
    enabled: cfg.enabled === true,
    requireSameRepository: cfg.requireSameRepository !== false,
    isCrossRepository: false,
    requireTrustedAuthor: cfg.requireTrustedAuthor !== false,
    requireOfflineEnv: cfg.requireOfflineEnv !== false,
    timeoutMs: Number.isInteger(cfg.timeoutMs) && cfg.timeoutMs > 0 ? cfg.timeoutMs : 600_000,
    readOnlySandbox: cfg.readOnlySandbox !== false,
    isolatedWorktree: cfg.isolatedWorktree !== false,
    maxOutputBytes: Number.isInteger(cfg.maxOutputBytes) && cfg.maxOutputBytes > 0 ? cfg.maxOutputBytes : 262_144,
    maxTargetFileBytes:
      Number.isInteger(cfg.maxTargetFileBytes) && cfg.maxTargetFileBytes > 0 ? cfg.maxTargetFileBytes : 2 * 1024 * 1024,
  };
}

/**
 * 저장소 식별자를 정규 소문자 `owner/repo` 형태로 변환한다(SSOT `allowedRepositories` 기반 별칭 해석).
 * @param {unknown} rawRepo
 * @param {any} [policy]
 * @returns {string}
 */
export function normalizeExecRepoKey(rawRepo, policy = DEFAULT_MODEL_POLICY) {
  if (typeof rawRepo !== "string") return "";
  const cleaned = rawRepo
    .trim()
    .toLowerCase()
    .replace(/^github:/, "")
    .replace(/^https?:\/\/github\.com\//, "")
    .replace(/^git@github\.com:/, "")
    .replace(/\.git$/, "")
    .replace(/\/+$/, "");
  if (!cleaned) return "";
  if (cleaned.includes("/")) return cleaned;
  const allowed = Array.isArray(policy?.allowedRepositories) ? policy.allowedRepositories : [];
  const matches = allowed
    .map((entry) => (typeof entry === "string" ? entry.trim().toLowerCase() : ""))
    .filter((entry) => entry.endsWith(`/${cleaned}`));
  return matches.length === 1 ? matches[0] : cleaned;
}

/**
 * 저장소 내부 안전 상대 경로를 길이·깊이·세그먼트 상한과 함께 검증·정규화한다(O(N) 선형).
 * @param {unknown} rawPath
 * @returns {string | null}
 */
export function normalizeExecRepoPath(rawPath) {
  if (typeof rawPath !== "string") return null;
  if (rawPath.length > MAX_REPO_PATH_LENGTH + 64) return null;
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.length > MAX_REPO_PATH_LENGTH || trimmed.includes("\0") || trimmed.includes("\\")) {
    return null;
  }
  if (trimmed.startsWith("/")) return null;
  if (trimmed.length >= 2 && trimmed[1] === ":") {
    const code0 = trimmed.charCodeAt(0);
    if ((code0 >= 65 && code0 <= 90) || (code0 >= 97 && code0 <= 122)) return null;
  }
  const segments = trimmed.split("/");
  if (segments.length > MAX_PATH_SEGMENTS) return null;
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.length > MAX_SEGMENT_LENGTH) return null;
  }
  return segments.join("/");
}

/**
 * 세그먼트 기반 O(N) 경계 민감 경로 검사(정규식 백트래킹 0, `.secrets/**`·`.git/**`·`.ssh/**`·`.aws/**`·`.env*`·키 확장자 전수 차단).
 * @param {unknown} relPath
 * @returns {boolean}
 */
export function isSensitiveExecRepoPath(relPath) {
  if (typeof relPath !== "string" || relPath.length === 0 || relPath.length > MAX_REPO_PATH_LENGTH) {
    return true;
  }
  if (relPath.includes("\0") || relPath.includes("\\")) {
    return true;
  }
  const segments = relPath.split("/");
  if (segments.length > MAX_PATH_SEGMENTS) {
    return true;
  }
  for (const seg of segments) {
    if (!seg || seg.length > MAX_SEGMENT_LENGTH) return true;
    const lower = seg.toLowerCase();
    if (SENSITIVE_DIRECTORY_SEGMENTS.has(lower)) return true;
    if (lower === ".env" || lower.startsWith(".env.")) return true;
    if (SENSITIVE_EXACT_FILENAMES.has(lower)) return true;
    for (const ext of SENSITIVE_EXTENSIONS) {
      if (lower.endsWith(ext) && lower.length > ext.length) return true;
    }
  }
  return false;
}

/**
 * `파일:라인` 문자열 또는 `{ file, lineStart, lineEnd }` 명세를 백트래킹 없는 O(N) 선형 로직으로 정규화·검증한다.
 * @param {string | { file?: unknown, line?: unknown, lineStart?: unknown, lineEnd?: unknown } | null | undefined} spec
 * @returns {{ ok: true, file: string, lineStart: number, lineEnd: number, fileLine: string } | { ok: false, code: string, reason: string }}
 */
export function parseFileLineSpec(spec) {
  let file = null;
  let lineStart = null;
  let lineEnd = null;

  if (typeof spec === "string") {
    if (spec.length > MAX_REPO_PATH_LENGTH + 96) {
      return {
        ok: false,
        code: "INVALID_FILE_LINE_SPEC",
        reason: "파일:라인 명세가 허용 최대 길이를 초과했습니다.",
      };
    }
    const trimmed = spec.trim();
    const colonIdx = trimmed.lastIndexOf(":");
    if (colonIdx <= 0 || colonIdx === trimmed.length - 1) {
      return {
        ok: false,
        code: "INVALID_FILE_LINE_SPEC",
        reason: `유효한 파일:라인 형식(path/file.ext:line[-end])이 아닙니다: ${describeUntrustedValue(spec)}`,
      };
    }
    const rawFilePart = trimmed.slice(0, colonIdx);
    const rawLinePart = trimmed.slice(colonIdx + 1);
    const lineMatch = LINE_RANGE_TOKEN_RE.exec(rawLinePart);
    if (!lineMatch) {
      return {
        ok: false,
        code: "INVALID_FILE_LINE_SPEC",
        reason: `유효한 파일:라인 형식(path/file.ext:line[-end])이 아닙니다: ${describeUntrustedValue(spec)}`,
      };
    }
    file = normalizeExecRepoPath(rawFilePart);
    if (file && (/[\s:`"'()[\]{}<>|;&$]/.test(file) || !path.posix.basename(file).includes("."))) {
      file = null;
    }
    lineStart = Number(lineMatch[1]);
    lineEnd = lineMatch[2] ? Number(lineMatch[2]) : lineStart;
  } else if (spec && typeof spec === "object" && !Array.isArray(spec)) {
    file = normalizeExecRepoPath(spec.file);
    lineStart = spec.lineStart !== undefined ? spec.lineStart : spec.line;
    lineEnd = spec.lineEnd !== undefined ? spec.lineEnd : lineStart;
  } else {
    return {
      ok: false,
      code: "INVALID_FILE_LINE_SPEC",
      reason: `파일:라인 대상 명세가 비어 있거나 유효하지 않습니다: ${describeUntrustedValue(spec)}`,
    };
  }

  if (!file || isSensitiveExecRepoPath(file)) {
    return {
      ok: false,
      code: "INVALID_TARGET_FILE_PATH",
      reason: `허용되지 않거나 민감한 대상 파일 경로입니다: ${describeUntrustedValue(file)}`,
    };
  }
  if (!Number.isSafeInteger(lineStart) || !Number.isSafeInteger(lineEnd) || lineStart < 1 || lineEnd < lineStart) {
    return {
      ok: false,
      code: "INVALID_LINE_RANGE",
      reason: `유효하지 않은 줄 번호 범위입니다(${describeUntrustedValue(lineStart)}..${describeUntrustedValue(lineEnd)}).`,
    };
  }

  const fileLine = lineStart === lineEnd ? `${file}:${lineStart}` : `${file}:${lineStart}-${lineEnd}`;
  return { ok: true, file, lineStart, lineEnd, fileLine };
}

/**
 * Git 커밋(`headRefOid`)의 단일 정규 파일 blob을 읽고 줄 범위·발췌·해시를 검증 추출한다.
 * @param {ReturnType<typeof createHardenedGit>} hardenedGit
 * @param {string} headRefOid
 * @param {{ file: string, lineStart: number, lineEnd: number, fileLine: string }} targetSpec
 * @param {number} maxTargetFileBytes
 */
function readPinnedTargetFile(hardenedGit, headRefOid, targetSpec, maxTargetFileBytes) {
  const lsRaw = hardenedGit.execBuffer(["ls-tree", "-z", headRefOid, "--", targetSpec.file]).toString("utf8");
  const entry = lsRaw.split("\0").find(Boolean);
  if (!entry) {
    return {
      ok: false,
      code: "TARGET_FILE_NOT_FOUND_AT_HEAD_OID",
      reason: `${headRefOid} 커밋에 대상 파일이 존재하지 않습니다: ${targetSpec.file}`,
    };
  }
  const tabIdx = entry.indexOf("\t");
  if (tabIdx === -1) {
    return { ok: false, code: "INVALID_GIT_TREE_ENTRY", reason: `git ls-tree 파싱 실패: ${targetSpec.file}` };
  }
  const metaParts = entry.slice(0, tabIdx).trim().split(/\s+/);
  const entryPath = entry.slice(tabIdx + 1);
  if (metaParts.length < 3 || entryPath !== targetSpec.file) {
    return { ok: false, code: "INVALID_GIT_TREE_ENTRY", reason: `git ls-tree 경로 불일치: ${targetSpec.file}` };
  }
  const [mode, objType, blobOid] = metaParts;
  if (mode === "120000") {
    return {
      ok: false,
      code: "SYMLINK_FORBIDDEN",
      reason: `심볼릭 링크는 Executable Review 대상 파일로 허용되지 않습니다: ${targetSpec.file}`,
    };
  }
  if (mode === "160000" || objType !== "blob" || (mode !== "100644" && mode !== "100755")) {
    return {
      ok: false,
      code: "NON_REGULAR_GIT_BLOB",
      reason: `정규 파일(blob)만 허용됩니다(mode=${mode}, type=${objType}): ${targetSpec.file}`,
    };
  }
  const sizeNum = Number(hardenedGit.execBuffer(["cat-file", "-s", blobOid]).toString("utf8").trim());
  if (!Number.isSafeInteger(sizeNum) || sizeNum < 0 || sizeNum > maxTargetFileBytes) {
    return {
      ok: false,
      code: "TARGET_FILE_TOO_LARGE",
      reason: `대상 파일 크기(${sizeNum}B)가 허용 상한(${maxTargetFileBytes}B)을 초과했습니다: ${targetSpec.file}`,
    };
  }
  const buffer = hardenedGit.execBuffer(["cat-file", "blob", blobOid], { maxBuffer: maxTargetFileBytes + 65_536 });
  const text = buffer.toString("utf8");
  const lines = text ? text.replace(/\r\n/g, "\n").split("\n") : [""];
  const lineCount = Math.max(1, lines.length);
  if (targetSpec.lineEnd > lineCount) {
    return {
      ok: false,
      code: "TARGET_LINE_OUT_OF_BOUNDS",
      reason: `지정 줄 범위(${targetSpec.fileLine})가 실제 파일 줄 수(1..${lineCount})를 초과했습니다.`,
    };
  }
  const excerpt = redactText(lines.slice(targetSpec.lineStart - 1, targetSpec.lineEnd).join("\n"));
  return {
    ok: true,
    file: targetSpec.file,
    lineStart: targetSpec.lineStart,
    lineEnd: targetSpec.lineEnd,
    fileLine: targetSpec.fileLine,
    blobOid,
    fileSha256: sha256Hex(buffer),
    lineCount,
    excerpt: excerpt.trim().length > 0 ? excerpt : "(empty line)",
  };
}

/**
 * 디렉터리 트리의 모든 파일·디렉터리를 읽기 전용으로 재귀 잠금한다(심볼릭 링크는 따라가지 않음).
 * @param {string} rootDir
 */
function lockTreeReadOnly(rootDir) {
  const dirs = [];
  const walk = (dir) => {
    dirs.push(dir);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        const execBits = st.mode & 0o111;
        chmodSync(full, 0o444 | execBits);
      }
    }
  };
  walk(rootDir);
  // 하위 디렉터리부터 상향으로 쓰기 비트 제거
  for (let i = dirs.length - 1; i >= 0; i -= 1) {
    chmodSync(dirs[i], 0o555);
  }
}

/**
 * 읽기 전용 잠금된 임시 워크트리의 권한을 정리 가능 상태로 복구한다(심볼릭 링크는 건너뜀).
 * @param {string} rootDir
 */
function unlockTreeForCleanup(rootDir) {
  const walk = (dir) => {
    try {
      chmodSync(dir, 0o700);
    } catch {
      return;
    }
    let entries = [];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      try {
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          walk(full);
        } else if (st.isFile()) {
          chmodSync(full, 0o600);
        }
      } catch {
        // 정리 단계 최선 복구
      }
    }
  };
  walk(rootDir);
}

/**
 * 경계 출력·타임아웃을 강제한 비-셸(`shell: false`) 자식 프로세스 실행기.
 * @param {{
 *   argv: string[],
 *   cwd: string,
 *   env: Record<string, string>,
 *   timeoutMs: number,
 *   maxOutputBytes: number,
 * }} spec
 */
function runBoundedCommand({ argv, cwd, env, timeoutMs, maxOutputBytes }) {
  return new Promise((resolve) => {
    const startMs = Date.now();
    const useProcessGroup = process.platform !== "win32";
    const child = spawn(argv[0], argv.slice(1), {
      cwd,
      env,
      shell: false,
      detached: useProcessGroup,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    const diagChunks = [];
    const MAX_DIAG_BYTES = 4096;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let diagBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let settled = false;

    const killProcessGroup = (signal) => {
      if (useProcessGroup && typeof child.pid === "number" && child.pid > 0) {
        try {
          process.kill(-child.pid, signal);
        } catch {
          // 프로세스 그룹이 이미 종료된 경우 무시
        }
      }
      try {
        child.kill(signal);
      } catch {
        // ignore
      }
    };

    const appendBounded = (chunks, currentBytes, chunk, setTruncated, limit = maxOutputBytes) => {
      if (currentBytes >= limit) {
        setTruncated?.();
        return currentBytes;
      }
      const remaining = limit - currentBytes;
      if (chunk.length > remaining) {
        chunks.push(chunk.subarray(0, remaining));
        setTruncated?.();
        return limit;
      }
      chunks.push(chunk);
      return currentBytes + chunk.length;
    };

    child.stdout?.on("data", (chunk) => {
      stdoutBytes = appendBounded(stdoutChunks, stdoutBytes, chunk, () => {
        stdoutTruncated = true;
      });
      diagBytes = appendBounded(diagChunks, diagBytes, chunk, null, MAX_DIAG_BYTES);
    });
    child.stderr?.on("data", (chunk) => {
      stderrBytes = appendBounded(stderrChunks, stderrBytes, chunk, () => {
        stderrTruncated = true;
      });
      diagBytes = appendBounded(diagChunks, diagBytes, chunk, null, MAX_DIAG_BYTES);
    });

    let killEscalation = null;
    let forceSettleTimer = null;

    const finish = (exitCode, signal, spawnError = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killEscalation) clearTimeout(killEscalation);
      if (forceSettleTimer) clearTimeout(forceSettleTimer);
      if (timedOut) {
        killProcessGroup("SIGKILL");
        child.stdout?.destroy();
        child.stderr?.destroy();
      }
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8") + (spawnError ? `\n${spawnError}` : "");
      const diagOutput = Buffer.concat(diagChunks).toString("utf8") + (spawnError ? `\n${spawnError}` : "");
      resolve({
        exitCode: typeof exitCode === "number" ? exitCode : null,
        signal: signal || null,
        timedOut,
        durationMs: Math.max(0, Date.now() - startMs),
        stdout,
        stderr,
        stdoutTruncated,
        stderrTruncated,
        setupErrorDetected: isExecutionSetupError(typeof exitCode === "number" ? exitCode : null, diagOutput),
      });
    };

    const escalationDelayMs = Math.min(300, Math.max(80, Math.floor(timeoutMs / 2)));
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup("SIGTERM");
      killEscalation = setTimeout(() => {
        killProcessGroup("SIGKILL");
        child.stdout?.destroy();
        child.stderr?.destroy();
        forceSettleTimer = setTimeout(() => {
          finish(null, "SIGKILL");
        }, 150);
        forceSettleTimer.unref?.();
      }, escalationDelayMs);
      killEscalation.unref?.();
    }, timeoutMs);
    timer.unref?.();

    child.on("error", (err) => {
      finish(null, null, err instanceof Error ? err.message : String(err));
    });
    child.on("close", (code, signal) => {
      finish(code, signal);
    });
  });
}

/**
 * 레닥션·서브 해시·정규 JSON SHA-256 봉인 해시(`canonicalDigestSha256`) 및 `deepFreeze`가 적용된
 * 불변 `Executable Review` 증거 봉투를 생성한다.
 *
 * @param {{
 *   evidenceId?: string,
 *   capturedAt?: string,
 *   policyVersion?: string | null,
 *   repo: string,
 *   repoTrust: {
 *     allowedRepository: boolean,
 *     isCrossRepository: boolean,
 *     trustedAuthor: boolean,
 *     risk: string,
 *     offlineEnvEnforced: boolean,
 *     sqlxOffline: string,
 *     secretsStripped: boolean,
 *   },
 *   headRefOid: string,
 *   target: {
 *     file: string,
 *     lineStart: number,
 *     lineEnd: number,
 *     fileLine: string,
 *     blobOid: string,
 *     fileSha256: string,
 *     lineCount: number,
 *     excerpt: string,
 *   },
 *   execution: {
 *     isolatedWorktree: boolean,
 *     readOnlyWorktree: boolean,
 *     sandboxMode: "bwrap-ro" | "chmod-ro-worktree" | "injected-ro",
 *     worktreeCleanAfter: boolean,
 *     argv: string[],
 *     reproMode: "fail_proves_defect" | "pass_proves_defect",
 *     reproScriptSha256?: string | null,
 *     timeoutMs: number,
 *     exitCode: number | null,
 *     signal: string | null,
 *     timedOut: boolean,
 *     durationMs: number,
 *     stdout: string,
 *     stderr: string,
 *     stdoutTruncated?: boolean,
 *     stderrTruncated?: boolean,
 *     reproducedDefect: boolean,
 *   },
 * }} rawPayload
 */
export function createImmutableExecutableEvidence(rawPayload) {
  const safeStdout = redactText(rawPayload.execution.stdout ?? "");
  const safeStderr = redactText(rawPayload.execution.stderr ?? "");
  const combinedParts = [];
  if (safeStdout.trim()) combinedParts.push(`[stdout]\n${safeStdout.trimEnd()}`);
  if (safeStderr.trim()) combinedParts.push(`[stderr]\n${safeStderr.trimEnd()}`);
  const combinedOutput = combinedParts.join("\n");
  const safeExcerpt = redactText(rawPayload.target.excerpt ?? "");
  const safeArgv = (Array.isArray(rawPayload.execution.argv) ? rawPayload.execution.argv : []).map((a) =>
    redactText(String(a))
  );

  const body = {
    schema: EXECUTABLE_REVIEW_EVIDENCE_SCHEMA,
    evidenceId: safeTrimString(rawPayload.evidenceId) || `execrev-${randomBytes(8).toString("hex")}`,
    capturedAt: safeTrimString(rawPayload.capturedAt) || new Date().toISOString(),
    policyVersion: rawPayload.policyVersion || DEFAULT_MODEL_POLICY.version,
    repo: safeTrimString(rawPayload.repo).toLowerCase(),
    repoTrust: {
      allowedRepository: rawPayload.repoTrust.allowedRepository === true,
      isCrossRepository: rawPayload.repoTrust.isCrossRepository,
      trustedAuthor: rawPayload.repoTrust.trustedAuthor === true,
      risk: safeTrimString(rawPayload.repoTrust.risk),
      offlineEnvEnforced: rawPayload.repoTrust.offlineEnvEnforced === true,
      sqlxOffline: safeTrimString(rawPayload.repoTrust.sqlxOffline),
      secretsStripped: rawPayload.repoTrust.secretsStripped === true,
    },
    headRefOid: safeTrimString(rawPayload.headRefOid).toLowerCase(),
    target: {
      file: safeTrimString(rawPayload.target.file),
      lineStart: rawPayload.target.lineStart,
      lineEnd: rawPayload.target.lineEnd,
      fileLine: safeTrimString(rawPayload.target.fileLine),
      blobOid: safeTrimString(rawPayload.target.blobOid).toLowerCase(),
      fileSha256: safeTrimString(rawPayload.target.fileSha256).toLowerCase(),
      lineCount: rawPayload.target.lineCount,
      excerpt: safeExcerpt,
      excerptSha256: sha256Hex(safeExcerpt),
    },
    execution: {
      isolatedWorktree: rawPayload.execution.isolatedWorktree === true,
      readOnlyWorktree: rawPayload.execution.readOnlyWorktree === true,
      sandboxMode: rawPayload.execution.sandboxMode,
      worktreeCleanAfter: rawPayload.execution.worktreeCleanAfter === true,
      argv: safeArgv,
      reproMode: rawPayload.execution.reproMode,
      ...(Number.isSafeInteger(rawPayload.execution.expectedExitCode)
        ? { expectedExitCode: rawPayload.execution.expectedExitCode }
        : {}),
      ...(typeof rawPayload.execution.expectedAssertionMessage === "string" &&
      rawPayload.execution.expectedAssertionMessage.trim()
        ? { expectedAssertionMessage: redactText(rawPayload.execution.expectedAssertionMessage) }
        : {}),
      reproScriptSha256: rawPayload.execution.reproScriptSha256 || null,
      timeoutMs: rawPayload.execution.timeoutMs,
      exitCode: rawPayload.execution.exitCode,
      signal: rawPayload.execution.signal || null,
      timedOut: rawPayload.execution.timedOut === true,
      durationMs: Math.max(0, Math.floor(Number(rawPayload.execution.durationMs) || 0)),
      stdout: safeStdout,
      stderr: safeStderr,
      stdoutSha256: sha256Hex(safeStdout),
      stderrSha256: sha256Hex(safeStderr),
      combinedOutput,
      combinedOutputSha256: sha256Hex(combinedOutput),
      stdoutTruncated: rawPayload.execution.stdoutTruncated === true,
      stderrTruncated: rawPayload.execution.stderrTruncated === true,
      reproducedDefect: rawPayload.execution.reproducedDefect === true,
    },
  };

  const canonicalJson = canonicalJsonStringify(body);
  const canonicalDigestSha256 = sha256Hex(canonicalJson);

  return deepFreeze({
    ...body,
    immutability: {
      algorithm: "sha256",
      canonicalDigestSha256,
      sealed: true,
    },
  });
}

/**
 * 불변 증거 봉투의 정규 JSON SHA-256 봉인 해시 및 모든 서브 해시 무결성을 검증한다.
 * @param {unknown} evidence
 * @returns {{ ok: boolean, code: string | null, reason: string | null, canonicalDigestSha256: string | null }}
 */
export function verifyImmutableExecutableEvidence(evidence) {
  if (!evidence || typeof evidence !== "object" || Array.isArray(evidence)) {
    return {
      ok: false,
      code: "INVALID_EVIDENCE_OBJECT",
      reason: "증거 봉투는 비어 있지 않은 객체여야 합니다.",
      canonicalDigestSha256: null,
    };
  }
  const ev = /** @type {Record<string, any>} */ (evidence);
  if (ev.schema !== EXECUTABLE_REVIEW_EVIDENCE_SCHEMA) {
    return {
      ok: false,
      code: "INVALID_EVIDENCE_SCHEMA",
      reason: `증거 스키마가 일치하지 않습니다(기대=${EXECUTABLE_REVIEW_EVIDENCE_SCHEMA}): ${describeUntrustedValue(ev.schema)}`,
      canonicalDigestSha256: null,
    };
  }
  const imm = ev.immutability;
  if (!imm || typeof imm !== "object" || Array.isArray(imm)) {
    return {
      ok: false,
      code: "MISSING_IMMUTABILITY_SEAL",
      reason: "불변 증거 봉인(immutability) 섹션이 누락되었습니다.",
      canonicalDigestSha256: null,
    };
  }
  const claimedDigest = safeTrimString(imm.canonicalDigestSha256).toLowerCase();
  if (imm.algorithm !== "sha256" || imm.sealed !== true || !SHA256_RE.test(claimedDigest)) {
    return {
      ok: false,
      code: "INVALID_IMMUTABILITY_SEAL",
      reason: "불변 증거 봉인 알고리즘(sha256) 또는 해시 형식이 유효하지 않습니다.",
      canonicalDigestSha256: null,
    };
  }

  // 서브 해시 검증
  if (!ev.target || typeof ev.target !== "object" || !ev.execution || typeof ev.execution !== "object") {
    return {
      ok: false,
      code: "MISSING_EVIDENCE_SECTIONS",
      reason: "target 또는 execution 섹션이 누락되었습니다.",
      canonicalDigestSha256: null,
    };
  }
  if (typeof ev.target.excerpt !== "string" || sha256Hex(ev.target.excerpt) !== safeTrimString(ev.target.excerptSha256).toLowerCase()) {
    return {
      ok: false,
      code: "EVIDENCE_SUBDIGEST_MISMATCH",
      reason: "target.excerpt와 excerptSha256이 일치하지 않습니다(변조 의심).",
      canonicalDigestSha256: null,
    };
  }
  if (typeof ev.execution.stdout !== "string" || sha256Hex(ev.execution.stdout) !== safeTrimString(ev.execution.stdoutSha256).toLowerCase()) {
    return {
      ok: false,
      code: "EVIDENCE_SUBDIGEST_MISMATCH",
      reason: "execution.stdout과 stdoutSha256이 일치하지 않습니다(변조 의심).",
      canonicalDigestSha256: null,
    };
  }
  if (typeof ev.execution.stderr !== "string" || sha256Hex(ev.execution.stderr) !== safeTrimString(ev.execution.stderrSha256).toLowerCase()) {
    return {
      ok: false,
      code: "EVIDENCE_SUBDIGEST_MISMATCH",
      reason: "execution.stderr와 stderrSha256이 일치하지 않습니다(변조 의심).",
      canonicalDigestSha256: null,
    };
  }
  if (
    typeof ev.execution.combinedOutput !== "string" ||
    sha256Hex(ev.execution.combinedOutput) !== safeTrimString(ev.execution.combinedOutputSha256).toLowerCase()
  ) {
    return {
      ok: false,
      code: "EVIDENCE_SUBDIGEST_MISMATCH",
      reason: "execution.combinedOutput과 combinedOutputSha256이 일치하지 않습니다(변조 의심).",
      canonicalDigestSha256: null,
    };
  }

  const { immutability: _omit, ...bodyWithoutSeal } = ev;
  let recomputed;
  try {
    recomputed = sha256Hex(canonicalJsonStringify(bodyWithoutSeal));
  } catch (err) {
    return {
      ok: false,
      code: "INVALID_EVIDENCE_OBJECT",
      reason: `불변 증거 직렬화 실패: ${err instanceof Error ? err.message : String(err)}`,
      canonicalDigestSha256: null,
    };
  }
  if (recomputed !== claimedDigest) {
    return {
      ok: false,
      code: "EVIDENCE_DIGEST_MISMATCH",
      reason: `불변 증거 canonicalDigestSha256 불일치(기대=${claimedDigest}, 실측=${recomputed}) — 변조된 증거를 거부합니다.`,
      canonicalDigestSha256: recomputed,
    };
  }

  return {
    ok: true,
    code: null,
    reason: null,
    canonicalDigestSha256: recomputed,
  };
}

/**
 * 봉인된 불변 증거를 새 파일에 덮어쓰기·심볼릭 링크 차단(`O_CREAT | O_EXCL | O_NOFOLLOW`) 및 `0o444` 읽기 전용 권한으로 영구 기록한다.
 * @param {ReturnType<typeof createImmutableExecutableEvidence>} evidence
 * @param {string} targetPath
 */
export function persistImmutableEvidence(evidence, targetPath) {
  const sealCheck = verifyImmutableExecutableEvidence(evidence);
  if (!sealCheck.ok) {
    const err = new Error(`유효하지 않거나 변조된 증거는 기록할 수 없습니다: ${sealCheck.reason}`);
    err.code = sealCheck.code || "INVALID_EVIDENCE";
    throw err;
  }
  if (typeof targetPath !== "string" || !targetPath.trim() || targetPath.includes("\0")) {
    const err = new Error(`유효하지 않은 증거 저장 경로입니다: ${describeUntrustedValue(targetPath)}`);
    err.code = "UNSAFE_EVIDENCE_PARENT_DIR";
    throw err;
  }
  const resolved = path.resolve(targetPath);
  const parentDir = path.dirname(resolved);
  const parsedRoot = path.parse(parentDir).root;
  const relFromRoot = path.relative(parsedRoot, parentDir);
  const segments = relFromRoot ? relFromRoot.split(path.sep).filter(Boolean) : [];

  const dirOpenFlags = fsConstants.O_RDONLY | (fsConstants.O_DIRECTORY || 0) | (fsConstants.O_NOFOLLOW || 0);
  const assertDirNoFollow = (dirPath) => {
    let st;
    try {
      st = lstatSync(dirPath);
    } catch (err) {
      if (err && typeof err === "object" && err.code === "ENOENT") {
        return false;
      }
      throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      const err = new Error(`보안 차단: 증거 저장 조상/부모 디렉터리가 심볼릭 링크이거나 디렉터리가 아닙니다: ${dirPath}`);
      err.code = "UNSAFE_EVIDENCE_PARENT_DIR";
      throw err;
    }
    let dirFd;
    try {
      dirFd = openSync(dirPath, dirOpenFlags);
    } catch (err) {
      const wrapped = new Error(
        `보안 차단: 증거 저장 디렉터리를 링크 비추적(O_NOFOLLOW)으로 열 수 없습니다(${dirPath}): ${err instanceof Error ? err.message : String(err)}`
      );
      wrapped.code = "UNSAFE_EVIDENCE_PARENT_DIR";
      throw wrapped;
    } finally {
      if (typeof dirFd === "number") closeSync(dirFd);
    }
    return true;
  };

  // 루트부터 모든 중간 조상 경로를 링크 비추적(O_NOFOLLOW)으로 전수 검증하며 누락 디렉터리만 1단계씩 생성(m2)
  let currentPath = parsedRoot;
  for (const seg of segments) {
    currentPath = path.join(currentPath, seg);
    const exists = assertDirNoFollow(currentPath);
    if (!exists) {
      mkdirSync(currentPath, { mode: 0o700 });
      assertDirNoFollow(currentPath);
    }
  }
  const realParent = realpathSync(parentDir);
  if (realParent !== parentDir) {
    const err = new Error(`보안 차단: 증거 저장 부모 디렉터리의 실제 경로가 심볼릭 링크를 경유합니다: ${parentDir}`);
    err.code = "UNSAFE_EVIDENCE_PARENT_DIR";
    throw err;
  }

  const serialized = `${JSON.stringify(evidence, null, 2)}\n`;
  const openFlags =
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW || 0);
  const fd = openSync(resolved, openFlags, 0o444);
  try {
    writeSync(fd, serialized, 0, "utf8");
    fchmodSync(fd, 0o444);
  } finally {
    closeSync(fd);
  }
  return {
    ok: true,
    path: resolved,
    canonicalDigestSha256: sealCheck.canonicalDigestSha256,
    fileSha256: sha256Hex(serialized),
    mode: 0o444,
  };
}

/**
 * 신뢰 동일 저장소 고위험 PR(`isCrossRepository === false`)에 대해 격리된 읽기 전용 detached 워크트리에서
 * 결함 재현 테스트를 실행하고 봉인된 불변 증거를 첨부해 반환한다.
 *
 * @param {{
 *   repo: string,
 *   repoPath: string,
 *   headRefOid: string,
 *   risk: "standard" | "high",
 *   isCrossRepository: boolean,
 *   trustedAuthor: boolean,
 *   offlineEnvEnforced?: boolean,
 *   target: string | { file: string, lineStart?: number, line?: number, lineEnd?: number },
 *   argv: string[],
 *   reproMode?: "fail_proves_defect" | "pass_proves_defect",
 *   reproScript?: { filename?: string, content: string } | null,
 *   timeoutMs?: number,
 *   maxOutputBytes?: number,
 *   evidenceOutputPath?: string | null,
 * }} request
 * @param {{
 *   policy?: any,
 *   policyPath?: string,
 *   allowedRepositories?: string[],
 *   sourceEnv?: Record<string, string | undefined>,
 *   sandboxMode?: "auto" | "bwrap" | "chmod-ro",
 *   requireKernelSandbox?: boolean,
 *   bwrapBin?: string,
 *   executor?: (ctx: { worktreeDir: string, argv: string[], env: Record<string, string>, timeoutMs: number, maxOutputBytes: number }) => Promise<{ exitCode: number | null, signal?: string | null, timedOut?: boolean, durationMs?: number, stdout?: string, stderr?: string }>,
 * }} [options]
 */
export async function runExecutableReview(request, options = {}) {
  const buildFailed = (code, reason, extra = {}) =>
    redactDeep({
      ok: false,
      blocked: true,
      code,
      reason,
      evidence: null,
      persistedArtifact: null,
      ...extra,
    });

  if (!request || typeof request !== "object" || Array.isArray(request)) {
    return buildFailed("INVALID_REQUEST", "Executable Review 요청 객체가 유효하지 않습니다.");
  }

  const resolved = resolvePolicySafe(options);
  if (!resolved.ok) {
    return buildFailed(resolved.code, resolved.reason);
  }
  const policy = resolved.policy;
  const cfg = getExecutableReviewConfig(policy);
  if (!cfg.enabled) {
    return buildFailed("EXECUTABLE_REVIEW_DISABLED_BY_POLICY", "SSOT 정책에서 highRiskExecutableReview가 비활성화되어 있습니다.");
  }

  // 1) 저장소 신뢰·포크 차단·고위험·오프라인 게이트 (Fail-Closed · R3-3: 정책 allowlist 교집합 고정)
  const allowlist = resolveEffectiveExecAllowlist(policy, options.allowedRepositories);
  const repo = normalizeExecRepoKey(request.repo || "", policy);
  const blockedReasons = [];
  if (!repo || !allowlist.has(repo)) blockedReasons.push("repo_not_in_allowlist");
  if (request.isCrossRepository !== false) blockedReasons.push("is_cross_repository_must_be_false");
  if (request.trustedAuthor !== true) blockedReasons.push("trusted_author_required");
  if (request.risk !== "high") blockedReasons.push("high_risk_only");
  if (request.offlineEnvEnforced === false) blockedReasons.push("offline_sqlx_env_required");

  if (blockedReasons.length > 0) {
    const code =
      request.isCrossRepository !== false
        ? "FORK_PR_EXECUTABLE_REVIEW_BLOCKED"
        : "EXECUTABLE_REVIEW_GATE_DENIED";
    return buildFailed(
      code,
      request.isCrossRepository !== false
        ? "고위험 Executable Review는 isCrossRepository === false인 신뢰 동일 저장소 PR에만 허용됩니다(포크·미확인 PR 차단)."
        : `Executable Review 사전 게이트 조건 미충족(${blockedReasons.join(", ")}).`,
      { repo: repo || null, blockedReasons }
    );
  }

  // 2) 40자 headRefOid, 파일:라인, argv 검증
  const headRefOid = safeTrimString(request.headRefOid).toLowerCase();
  if (!headRefOid || !FULL_HEX_OID_RE.test(headRefOid)) {
    return buildFailed(
      "INVALID_HEAD_REF_OID",
      `Executable Review는 40자 전체 headRefOid가 필수입니다: ${describeUntrustedValue(request.headRefOid)}`,
      { repo }
    );
  }

  const targetParsed = parseFileLineSpec(request.target);
  if (!targetParsed.ok) {
    return buildFailed(targetParsed.code, targetParsed.reason, { repo, headRefOid });
  }

  const argvCheck = validateExecutableArgv(request.argv);
  if (!argvCheck.ok) {
    return buildFailed("INVALID_REPRO_ARGV", argvCheck.reason, {
      repo,
      headRefOid,
    });
  }
  const rawArgv = argvCheck.argv;

  // B1: sandboxMode 열거형 및 requireKernelSandbox 불변식 사전 Fail-Closed 검증
  if (options.requireKernelSandbox !== undefined && typeof options.requireKernelSandbox !== "boolean") {
    return buildFailed(
      "INVALID_SANDBOX_OPTION",
      `requireKernelSandbox는 boolean이어야 합니다: ${describeUntrustedValue(options.requireKernelSandbox)}`,
      { repo, headRefOid }
    );
  }
  const requireKernelSandbox = options.requireKernelSandbox === true;
  let requestedSandbox = "auto";
  if (options.sandboxMode !== undefined && options.sandboxMode !== null) {
    if (typeof options.sandboxMode !== "string" || !REQUESTED_SANDBOX_MODES.has(options.sandboxMode)) {
      return buildFailed(
        "INVALID_SANDBOX_MODE",
        `허용되지 않은 sandboxMode입니다(auto|bwrap|chmod-ro): ${describeUntrustedValue(options.sandboxMode)}`,
        { repo, headRefOid }
      );
    }
    requestedSandbox = options.sandboxMode;
  }
  if (requireKernelSandbox && (requestedSandbox === "chmod-ro" || typeof options.executor === "function")) {
    return buildFailed(
      "KERNEL_SANDBOX_REQUIRED",
      `requireKernelSandbox=true일 때는 커널 bwrap 샌드박스만 허용됩니다(요청 모드=${requestedSandbox}).`,
      { repo, headRefOid, sandboxMode: requestedSandbox }
    );
  }

  let expectedExitCode = null;
  if (request.expectedExitCode !== undefined && request.expectedExitCode !== null) {
    if (!Number.isSafeInteger(request.expectedExitCode)) {
      return buildFailed(
        "INVALID_EXPECTED_EXIT_CODE",
        `expectedExitCode는 정수여야 합니다: ${describeUntrustedValue(request.expectedExitCode)}`,
        { repo, headRefOid }
      );
    }
    expectedExitCode = request.expectedExitCode;
  }
  let expectedAssertionMessage = null;
  if (request.expectedAssertionMessage !== undefined && request.expectedAssertionMessage !== null) {
    if (typeof request.expectedAssertionMessage !== "string" || !request.expectedAssertionMessage.trim()) {
      return buildFailed(
        "INVALID_EXPECTED_ASSERTION_MESSAGE",
        `expectedAssertionMessage는 비어 있지 않은 문자열이어야 합니다: ${describeUntrustedValue(request.expectedAssertionMessage)}`,
        { repo, headRefOid }
      );
    }
    expectedAssertionMessage = request.expectedAssertionMessage;
  }

  const reproMode = request.reproMode === undefined ? "fail_proves_defect" : safeTrimString(request.reproMode);
  if (!VALID_REPRO_MODES.has(reproMode)) {
    return buildFailed(
      "INVALID_REPRO_MODE",
      `허용되지 않은 reproMode입니다(fail_proves_defect|pass_proves_defect): ${describeUntrustedValue(request.reproMode)}`,
      { repo, headRefOid }
    );
  }

  const repoPath = safeTrimString(request.repoPath);
  if (!repoPath) {
    return buildFailed("MISSING_REPO_PATH", "격리 워크트리 생성을 위한 로컬 repoPath가 필수입니다.", { repo, headRefOid });
  }

  const effectiveTimeoutMs =
    Number.isInteger(request.timeoutMs) && request.timeoutMs > 0
      ? Math.min(request.timeoutMs, cfg.timeoutMs)
      : cfg.timeoutMs;
  const effectiveMaxOutputBytes =
    Number.isInteger(request.maxOutputBytes) && request.maxOutputBytes > 0
      ? Math.min(request.maxOutputBytes, cfg.maxOutputBytes)
      : cfg.maxOutputBytes;

  // 3) Git 저장소 신뢰·origin 원격 대조·headRefOid 커밋·대상 파일/라인 검증
  let hardenedGit;
  try {
    hardenedGit = createHardenedGit(repoPath);
  } catch (err) {
    return buildFailed(
      "INVALID_GIT_REPOSITORY",
      `유효한 Git 저장소가 아닙니다: ${err instanceof Error ? err.message : String(err)}`,
      { repo, headRefOid }
    );
  }

  try {
    const remotes = hardenedGit
      .execBuffer(["remote"])
      .toString("utf8")
      .split(/\r?\n/)
      .map((r) => r.trim())
      .filter(Boolean);
    if (remotes.includes("origin")) {
      const originUrl = hardenedGit.execBuffer(["remote", "get-url", "origin"]).toString("utf8").trim();
      if (/github\.com[:/]/i.test(originUrl)) {
        const originKey = normalizeExecRepoKey(originUrl, policy);
        if (originKey && originKey !== repo) {
          return buildFailed(
            "REPO_ORIGIN_MISMATCH",
            `로컬 저장소 origin(${originKey})이 요청 저장소(${repo})와 일치하지 않습니다.`,
            { repo, originKey, headRefOid }
          );
        }
      }
    }
  } catch {
    // 오프라인 로컬 임시 테스트 저장소처럼 origin 원격이 미설정인 경우는 허용
  }

  let verifiedCommit;
  try {
    verifiedCommit = hardenedGit.execBuffer(["rev-parse", "--verify", `${headRefOid}^{commit}`]).toString("utf8").trim().toLowerCase();
  } catch {
    return buildFailed(
      "HEAD_REF_OID_NOT_FOUND",
      `저장소에서 커밋 headRefOid(${headRefOid})를 찾을 수 없습니다.`,
      { repo, headRefOid }
    );
  }
  if (verifiedCommit !== headRefOid) {
    return buildFailed(
      "HEAD_REF_OID_MISMATCH",
      `검증된 커밋(${verifiedCommit})이 요청 headRefOid(${headRefOid})와 일치하지 않습니다.`,
      { repo, headRefOid }
    );
  }

  const targetRead = readPinnedTargetFile(hardenedGit, headRefOid, targetParsed, cfg.maxTargetFileBytes);
  if (!targetRead.ok) {
    return buildFailed(targetRead.code, targetRead.reason, { repo, headRefOid });
  }

  // 4) 격리된 임시 디렉터리 및 detached 워크트리 생성 (원본 작업 디렉터리 0바이트 무접촉)
  const tmpRoot = mkdtempSync(path.join(os.tmpdir(), "gon-exec-review-"));
  const worktreeDir = path.join(tmpRoot, "wt");
  const scratchHome = path.join(tmpRoot, "home");
  const scratchTmp = path.join(tmpRoot, "tmp");
  let reproScriptDir = null;
  let reproScriptPath = null;
  let reproScriptSha256 = null;
  let worktreeAdded = false;
  let worktreeAdminDir = null;
  let bwrapHandle = null;
  let bwrapBackend = null;
  let runResult = null;
  let caughtError = null;
  let cleanupFailed = false;
  let cleanupError = null;
  let leftoverWorktreeDir = null;
  let leftoverWorktreeAdminDir = null;
  let leftoverWorktreePath = null;

  try {
    execBody: {
      chmodSync(tmpRoot, 0o700);
      mkdirSync(scratchHome, { mode: 0o700 });
      mkdirSync(scratchTmp, { mode: 0o700 });

      // 선택적 재현 스크립트는 워크트리 외부 전용 디렉터리에 0o400 읽기 전용으로 배치
      if (request.reproScript && typeof request.reproScript === "object" && !Array.isArray(request.reproScript)) {
        if (typeof request.reproScript.content !== "string" || !request.reproScript.content.trim()) {
          runResult = buildFailed("INVALID_REPRO_SCRIPT", "reproScript.content는 비어 있지 않은 문자열이어야 합니다.", {
            repo,
            headRefOid,
          });
          break execBody;
        }
        const rawName = safeTrimString(request.reproScript.filename) || "repro.mjs";
        if (!/^[A-Za-z0-9._-]{1,64}$/.test(rawName) || rawName === "." || rawName === "..") {
          runResult = buildFailed("INVALID_REPRO_SCRIPT_NAME", `안전하지 않은 reproScript 파일명입니다: ${rawName}`, {
            repo,
            headRefOid,
          });
          break execBody;
        }
        reproScriptDir = path.join(tmpRoot, "repro");
        mkdirSync(reproScriptDir, { mode: 0o500 });
        reproScriptPath = path.join(reproScriptDir, rawName);
        chmodSync(reproScriptDir, 0o700);
        const fd = openSync(reproScriptPath, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o400);
        try {
          writeSync(fd, request.reproScript.content, 0, "utf8");
          fchmodSync(fd, 0o400);
        } finally {
          closeSync(fd);
        }
        chmodSync(reproScriptDir, 0o555);
        reproScriptSha256 = sha256Hex(request.reproScript.content);
      }

      const effectiveArgv = rawArgv.map((arg) => (reproScriptPath && arg === "{REPRO_SCRIPT}" ? reproScriptPath : arg));

      // 하드닝된 detached 워크트리 체크아웃 (훅·외부 smudge 필터 전면 비활성화)
      hardenedGit.execBuffer([...EXTRA_CHECKOUT_HARDENING_ARGS, "worktree", "add", "--detach", worktreeDir, headRefOid]);
      worktreeAdded = true;

      const wtGit = createHardenedGit(worktreeDir);
      try {
        const rawGitDir = wtGit.execBuffer(["rev-parse", "--git-dir"]).toString("utf8").trim();
        if (rawGitDir) {
          worktreeAdminDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(worktreeDir, rawGitDir);
        }
      } catch {
        // best-effort admin dir capture
      }
      const wtHead = wtGit.execBuffer(["rev-parse", "HEAD"]).toString("utf8").trim().toLowerCase();
      if (wtHead !== headRefOid) {
        runResult = buildFailed(
          "WORKTREE_HEAD_MISMATCH",
          `detached 워크트리 HEAD(${wtHead})가 ${headRefOid}와 불일치합니다.`,
          { repo, headRefOid }
        );
        break execBody;
      }

      // 시크릿 전수 제거 + SQLX_OFFLINE=true + 격리 HOME/TMPDIR 안전 환경
      const safeEnv = {
        ...buildSafeExecEnv(options.sourceEnv ?? process.env, DEFAULT_SAFE_ENV_POLICY),
        HOME: scratchHome,
        TMPDIR: scratchTmp,
        SQLX_OFFLINE: "true",
        CI: "1",
        NODE_ENV: "test",
        CARGO_TERM_COLOR: "never",
      };

      /** @type {"bwrap-ro" | "chmod-ro-worktree" | "injected-ro"} */
      let usedSandboxMode = "chmod-ro-worktree";
      let execRes;

      if (typeof options.executor === "function") {
        if (requireKernelSandbox) {
          runResult = buildFailed(
            "KERNEL_SANDBOX_REQUIRED",
            "requireKernelSandbox=true일 때는 사용자 주입 executor를 허용할 수 없습니다.",
            { repo, headRefOid }
          );
          break execBody;
        }
        lockTreeReadOnly(worktreeDir);
        usedSandboxMode = "injected-ro";
        execRes = await options.executor({
          worktreeDir,
          argv: effectiveArgv,
          env: safeEnv,
          timeoutMs: effectiveTimeoutMs,
          maxOutputBytes: effectiveMaxOutputBytes,
        });
      } else {
        let bwrapAvailable = false;
        if (requestedSandbox === "auto" || requestedSandbox === "bwrap") {
          bwrapBackend = createBwrapBackend(options.bwrapBin ? { bwrapBin: options.bwrapBin } : {});
          const probe = await bwrapBackend.probe();
          bwrapAvailable = probe.available === true;
          if (!bwrapAvailable && (requestedSandbox === "bwrap" || requireKernelSandbox)) {
            runResult = buildFailed(
              "SANDBOX_UNAVAILABLE",
              `커널 bwrap 읽기 전용 샌드박스를 사용할 수 없어 Fail-Closed 차단합니다: ${probe.reason || "unavailable"}`,
              { repo, headRefOid }
            );
            break execBody;
          }
        } else if (requireKernelSandbox) {
          runResult = buildFailed(
            "KERNEL_SANDBOX_REQUIRED",
            `requireKernelSandbox=true일 때는 커널 bwrap 샌드박스만 허용됩니다(요청 모드=${requestedSandbox}).`,
            { repo, headRefOid, sandboxMode: requestedSandbox }
          );
          break execBody;
        }

        if (bwrapAvailable && bwrapBackend) {
          usedSandboxMode = "bwrap-ro";
          bwrapHandle = await bwrapBackend.create({
            worktree: worktreeDir,
            readOnlyWorktree: true,
            exposeGitMetadata: false,
            network: "none",
            roBinds: reproScriptDir ? [reproScriptDir] : [],
            hostEnv: safeEnv,
          });
          execRes = await bwrapBackend.exec(bwrapHandle, {
            argv: effectiveArgv,
            timeoutMs: effectiveTimeoutMs,
            maxOutputBytes: effectiveMaxOutputBytes,
            extraFixedEnv: {
              SQLX_OFFLINE: "true",
              CI: "1",
              NODE_ENV: "test",
              CARGO_TERM_COLOR: "never",
            },
            sourceEnv: safeEnv,
          });
        } else {
          if (requireKernelSandbox || requestedSandbox === "bwrap") {
            runResult = buildFailed(
              "SANDBOX_UNAVAILABLE",
              "커널 bwrap 샌드박스 없이는 chmod-ro 폴백을 실행할 수 없습니다.",
              { repo, headRefOid }
            );
            break execBody;
          }
          usedSandboxMode = "chmod-ro-worktree";
          lockTreeReadOnly(worktreeDir);
          execRes = await runBoundedCommand({
            argv: effectiveArgv,
            cwd: worktreeDir,
            env: safeEnv,
            timeoutMs: effectiveTimeoutMs,
            maxOutputBytes: effectiveMaxOutputBytes,
          });
        }
      }

      // 실행 직후 detached 워크트리 무변경·HEAD 불변 검증
      const postHead = wtGit.execBuffer(["rev-parse", "HEAD"]).toString("utf8").trim().toLowerCase();
      const postStatus = wtGit.execBuffer(["status", "--porcelain"]).toString("utf8").trim();
      const worktreeCleanAfter = postHead === headRefOid && postStatus === "";
      if (!worktreeCleanAfter) {
        runResult = buildFailed(
          "WORKTREE_MUTATION_DETECTED",
          "읽기 전용 격리 워크트리에서 예기치 않은 변경 또는 HEAD 이동이 감지되어 결과를 폐기합니다.",
          { repo, headRefOid, postHead, postStatusPresent: Boolean(postStatus) }
        );
        break execBody;
      }

      const exitCode = typeof execRes?.exitCode === "number" ? execRes.exitCode : null;
      const timedOut = execRes?.timedOut === true;
      const rawTruncated = execRes?.truncated === true;
      const rawStdout = redactText(execRes?.stdout ?? "");
      const rawStderr = redactText(execRes?.stderr ?? "");
      const stdoutTruncated =
        execRes?.stdoutTruncated === true ||
        (rawTruncated && execRes?.stderrTruncated !== true && rawStdout.length > 0);
      const stderrTruncated =
        execRes?.stderrTruncated === true ||
        (rawTruncated && !stdoutTruncated);
      const anyTruncated = stdoutTruncated || stderrTruncated || rawTruncated;
      const combinedPreview = [
        ...(rawStdout.trim() ? [`[stdout]\n${rawStdout.trimEnd()}`] : []),
        ...(rawStderr.trim() ? [`[stderr]\n${rawStderr.trimEnd()}`] : []),
      ].join("\n");
      const diagText = typeof execRes?.diagnosticPreview === "string" ? execRes.diagnosticPreview : "";
      const hasExplicitContract = expectedExitCode !== null || expectedAssertionMessage !== null;
      // m5: 절단 전 탐지된 준비 오류(setupErrorDetected / diagnosticPreview), 패턴 일치, 또는 명시적 기대 단언 없는 절단 출력은 결함 재현으로 오판하지 않는다.
      const setupError =
        reproMode === "fail_proves_defect" &&
        !hasExplicitContract &&
        (execRes?.setupErrorDetected === true ||
          isExecutionSetupError(exitCode, combinedPreview) ||
          (diagText.length > 0 && isExecutionSetupError(exitCode, diagText)));
      const truncatedUnverifiable =
        reproMode === "fail_proves_defect" &&
        !hasExplicitContract &&
        anyTruncated;
      const baseRepro =
        !timedOut &&
        exitCode !== null &&
        !setupError &&
        !truncatedUnverifiable &&
        (reproMode === "fail_proves_defect" ? exitCode !== 0 : exitCode === 0);
      const exitCodeMatches = expectedExitCode === null || exitCode === expectedExitCode;
      const assertionMatches =
        expectedAssertionMessage === null || combinedPreview.includes(redactText(expectedAssertionMessage));
      const reproducedDefect = baseRepro && exitCodeMatches && assertionMatches;

      const evidence = createImmutableExecutableEvidence({
        policyVersion: policy.version || DEFAULT_MODEL_POLICY.version,
        repo,
        repoTrust: {
          allowedRepository: true,
          isCrossRepository: false,
          trustedAuthor: true,
          risk: "high",
          offlineEnvEnforced: true,
          sqlxOffline: "true",
          secretsStripped: true,
        },
        headRefOid,
        target: {
          file: targetRead.file,
          lineStart: targetRead.lineStart,
          lineEnd: targetRead.lineEnd,
          fileLine: targetRead.fileLine,
          blobOid: targetRead.blobOid,
          fileSha256: targetRead.fileSha256,
          lineCount: targetRead.lineCount,
          excerpt: targetRead.excerpt,
        },
        execution: {
          isolatedWorktree: true,
          readOnlyWorktree: true,
          sandboxMode: usedSandboxMode,
          worktreeCleanAfter: true,
          argv: rawArgv,
          reproMode: /** @type {"fail_proves_defect" | "pass_proves_defect"} */ (reproMode),
          ...(expectedExitCode !== null ? { expectedExitCode } : {}),
          ...(expectedAssertionMessage !== null ? { expectedAssertionMessage } : {}),
          reproScriptSha256,
          timeoutMs: effectiveTimeoutMs,
          exitCode,
          signal: execRes?.signal || null,
          timedOut,
          durationMs: execRes?.durationMs ?? 0,
          stdout: execRes?.stdout ?? "",
          stderr: execRes?.stderr ?? "",
          stdoutTruncated,
          stderrTruncated,
          reproducedDefect,
        },
      });

      // R3-1: 실제 커널 bwrap-ro로 실행된 증거의 봉인 해시만 비공개 원장에 기록
      if (usedSandboxMode === "bwrap-ro") {
        recordTrustedKernelRunnerDigest(evidence.immutability.canonicalDigestSha256);
      }

      let persistedArtifact = null;
      if (typeof request.evidenceOutputPath === "string" && request.evidenceOutputPath.trim()) {
        persistedArtifact = persistImmutableEvidence(evidence, request.evidenceOutputPath.trim());
      }

      runResult = {
        ok: true,
        blocked: false,
        repo,
        headRefOid,
        reproducedDefect,
        sandboxMode: usedSandboxMode,
        evidence,
        persistedArtifact,
      };
    }
  } catch (err) {
    caughtError = err;
  } finally {
    if (bwrapHandle && bwrapBackend) {
      try {
        await bwrapBackend.destroy(bwrapHandle);
      } catch {
        // ignore cleanup error
      }
    }
    if (reproScriptDir) {
      unlockTreeForCleanup(reproScriptDir);
    }
    unlockTreeForCleanup(worktreeDir);
    // M9: 전역 `git worktree prune` 금지 — 이번 호출이 생성한 워크트리 경로만 정확히 제거하고 잔여 디렉터리·관리 등록을 분리 보고한다.
    const cleanupErrors = [];
    if (worktreeAdded) {
      try {
        hardenedGit.execBuffer(["worktree", "remove", "--force", worktreeDir]);
      } catch (err) {
        cleanupErrors.push(`worktree_remove: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    try {
      rmSync(tmpRoot, { recursive: true, force: true });
    } catch (err) {
      cleanupErrors.push(`rm_tmp_root: ${err instanceof Error ? err.message : String(err)}`);
    }
    const dirStillExists = existsSync(worktreeDir) || existsSync(tmpRoot);
    const adminStillExists = Boolean(worktreeAdminDir && existsSync(worktreeAdminDir));
    leftoverWorktreeDir = existsSync(worktreeDir) ? worktreeDir : existsSync(tmpRoot) ? tmpRoot : null;
    leftoverWorktreeAdminDir = adminStillExists ? worktreeAdminDir : null;
    leftoverWorktreePath = leftoverWorktreeDir || leftoverWorktreeAdminDir || null;
    if (cleanupErrors.length > 0 || dirStillExists || adminStillExists) {
      cleanupFailed = true;
      cleanupError =
        cleanupErrors.join("; ") ||
        `정리 후 잔여 항목이 남아 있습니다(dir=${leftoverWorktreeDir || "none"}, admin=${leftoverWorktreeAdminDir || "none"})`;
    }
  }

  if (cleanupFailed) {
    const cleanupMeta = {
      cleanupFailed: true,
      leftoverWorktreeDir,
      leftoverWorktreeAdminDir,
      leftoverWorktreePath,
      cleanupError,
    };
    if (runResult && runResult.ok === false) {
      return redactDeep({
        ...runResult,
        ...cleanupMeta,
      });
    }
    return buildFailed(
      "WORKTREE_CLEANUP_FAILED",
      `임시 격리 워크트리 정리에 실패했습니다(디렉터리=${leftoverWorktreeDir || "삭제됨"}, 등록=${leftoverWorktreeAdminDir || "없음"}): ${cleanupError}`,
      {
        repo,
        headRefOid,
        ...cleanupMeta,
        ...(caughtError
          ? { originalError: redactText(caughtError instanceof Error ? caughtError.message : String(caughtError)) }
          : {}),
      }
    );
  }
  if (caughtError) {
    throw caughtError;
  }
  return runResult;
}

/**
 * `audit-dispatch`가 `Executable Review` 결과를 수락하기 전 5대 불변식을 Fail-Closed 검증한다:
 * ① 불변 증거 봉인 해시(`canonicalDigestSha256`) 및 서브 해시 무결성
 * ② 저장소 신뢰(`allowedRepositories`, `expectedRepo`, `isCrossRepository === false`, `trustedAuthor === true`, `risk === "high"`, `SQLX_OFFLINE=true`, 시크릿 제거)
 * ③ 고정 40자 `headRefOid` 일치(호출자 `expectedHeadRefOid` 필수)
 * ④ `파일:라인` 경로·범위·정규 표현식·발췌·해시 정합성(선택적 `repoPath` 지정 시 Git blob 실측 대조 포함)
 * ⑤ 격리 읽기 전용 명령 실행 출력(비어 있지 않은 출력, 타임아웃 0, 워크트리 무변경, 시크릿 미유출, 결함 재현 여부 일치)
 *
 * @param {unknown} evidence
 * @param {{
 *   expectedHeadRefOid?: string | null,
 *   expectedRepo?: string | null,
 *   expectedFile?: string | null,
 *   expectedLine?: number | null,
 *   requireDefectReproduced?: boolean,
 *   repoPath?: string | null,
 * }} [expectation]
 * @param {{ policy?: any, policyPath?: string, allowedRepositories?: string[] }} [options]
 */
export function validateExecutableReviewResult(evidence, expectation = {}, options = {}) {
  const buildRejected = (code, reason, failedChecks = []) =>
    redactDeep({
      ok: false,
      schema: EXECUTABLE_REVIEW_VALIDATION_SCHEMA,
      accepted: false,
      code,
      reason,
      failedChecks: failedChecks.length > 0 ? failedChecks : [code.toLowerCase()],
      evidenceDigestSha256: null,
      repo: null,
      headRefOid: null,
      fileLine: null,
    });

  const resolved = resolvePolicySafe(options);
  if (!resolved.ok) {
    return buildRejected(resolved.code, resolved.reason);
  }
  const policy = resolved.policy;
  const cfg = getExecutableReviewConfig(policy);
  if (!cfg.enabled) {
    return buildRejected("EXECUTABLE_REVIEW_DISABLED_BY_POLICY", "SSOT 정책에서 highRiskExecutableReview가 비활성화되어 있습니다.");
  }

  // 1) 불변 봉인 및 구조 검증
  const sealCheck = verifyImmutableExecutableEvidence(evidence);
  if (!sealCheck.ok) {
    return buildRejected(sealCheck.code || "INVALID_EVIDENCE_SEAL", sealCheck.reason || "불변 증거 검증 실패");
  }

  const ev = /** @type {Record<string, any>} */ (evidence);
  const exp = expectation && typeof expectation === "object" && !Array.isArray(expectation) ? expectation : {};
  const failedChecks = [];

  // 2) 호출자 기대 headRefOid 필수(Fail-Closed) 및 40자 정확 일치 검증
  const expectedOid = safeTrimString(exp.expectedHeadRefOid).toLowerCase();
  if (!expectedOid || !FULL_HEX_OID_RE.test(expectedOid)) {
    return buildRejected(
      "MISSING_OR_INVALID_EXPECTED_HEAD_REF_OID",
      `Executable Review 결과 수락에는 유효한 40자 expectedHeadRefOid가 필수입니다: ${describeUntrustedValue(exp.expectedHeadRefOid)}`,
      ["expected_head_ref_oid_required"]
    );
  }
  const evOid = safeTrimString(ev.headRefOid).toLowerCase();
  if (!evOid || !FULL_HEX_OID_RE.test(evOid)) {
    failedChecks.push("invalid_evidence_head_ref_oid");
  } else if (evOid !== expectedOid) {
    failedChecks.push("head_ref_oid_mismatch");
  }

  // 3) 저장소 신뢰(Repository Trust) 검증 (R3-3: 정책 allowlist 권위 기준 교집합 고정)
  const allowlist = resolveEffectiveExecAllowlist(policy, options.allowedRepositories);
  const evRepo = normalizeExecRepoKey(ev.repo || "", policy);
  if (!evRepo || !allowlist.has(evRepo)) {
    failedChecks.push("repo_not_in_allowlist");
  }
  if (exp.expectedRepo !== undefined && exp.expectedRepo !== null) {
    const expRepo = normalizeExecRepoKey(exp.expectedRepo, policy);
    if (!expRepo || expRepo !== evRepo) {
      failedChecks.push("expected_repo_mismatch");
    }
  }

  const trust = ev.repoTrust && typeof ev.repoTrust === "object" && !Array.isArray(ev.repoTrust) ? ev.repoTrust : {};
  if (trust.allowedRepository !== true) failedChecks.push("repo_trust_not_allowed");
  if (trust.isCrossRepository !== false) failedChecks.push("is_cross_repository_must_be_false");
  if (trust.trustedAuthor !== true) failedChecks.push("trusted_author_required");
  if (trust.risk !== "high") failedChecks.push("high_risk_only");
  if (trust.offlineEnvEnforced !== true || trust.sqlxOffline !== "true" || trust.secretsStripped !== true) {
    failedChecks.push("offline_secret_stripped_env_required");
  }
  if (exp.isCrossRepository !== undefined && exp.isCrossRepository !== false) {
    failedChecks.push("caller_is_cross_repository_must_be_false");
  }
  if (exp.trustedAuthor !== undefined && exp.trustedAuthor !== true) {
    failedChecks.push("caller_trusted_author_required");
  }

  // 4) 파일:라인(file/line) 검증
  const target = ev.target && typeof ev.target === "object" && !Array.isArray(ev.target) ? ev.target : {};
  const parsedFromFields = parseFileLineSpec({
    file: target.file,
    lineStart: target.lineStart,
    lineEnd: target.lineEnd,
  });
  const parsedFromString = parseFileLineSpec(target.fileLine);
  if (!parsedFromFields.ok || !parsedFromString.ok) {
    failedChecks.push("invalid_file_line");
  } else if (
    parsedFromFields.file !== parsedFromString.file ||
    parsedFromFields.lineStart !== parsedFromString.lineStart ||
    parsedFromFields.lineEnd !== parsedFromString.lineEnd
  ) {
    failedChecks.push("file_line_field_mismatch");
  }

  if (!Number.isSafeInteger(target.lineCount) || target.lineCount < 1) {
    failedChecks.push("invalid_target_line_count");
  } else if (parsedFromFields.ok && parsedFromFields.lineEnd > target.lineCount) {
    failedChecks.push("target_line_out_of_bounds");
  }
  if (!GIT_BLOB_OID_RE.test(safeTrimString(target.blobOid))) {
    failedChecks.push("invalid_target_blob_oid");
  }
  if (!SHA256_RE.test(safeTrimString(target.fileSha256))) {
    failedChecks.push("invalid_target_file_sha256");
  }
  if (typeof target.excerpt !== "string" || !target.excerpt.trim()) {
    failedChecks.push("empty_target_excerpt");
  }

  if (exp.expectedFile !== undefined && exp.expectedFile !== null && parsedFromFields.ok) {
    const expFile = normalizeExecRepoPath(exp.expectedFile);
    if (!expFile || expFile !== parsedFromFields.file) {
      failedChecks.push("expected_file_mismatch");
    }
  }
  if (exp.expectedLine !== undefined && exp.expectedLine !== null && parsedFromFields.ok) {
    if (!Number.isSafeInteger(exp.expectedLine) || exp.expectedLine < parsedFromFields.lineStart || exp.expectedLine > parsedFromFields.lineEnd) {
      failedChecks.push("expected_line_mismatch");
    }
  }
  if (exp.expectedLineStart !== undefined && exp.expectedLineStart !== null && parsedFromFields.ok) {
    const expStart = exp.expectedLineStart;
    const expEnd = exp.expectedLineEnd !== undefined && exp.expectedLineEnd !== null ? exp.expectedLineEnd : expStart;
    if (
      !Number.isSafeInteger(expStart) ||
      !Number.isSafeInteger(expEnd) ||
      expStart < 1 ||
      expEnd < expStart ||
      parsedFromFields.lineEnd < expStart ||
      parsedFromFields.lineStart > expEnd
    ) {
      failedChecks.push("expected_line_range_mismatch");
    }
  }

  // 선택적 로컬 Git 실측 교차 검증 (repoPath 제공 시 — M3: blobOid·fileSha256·lineCount·실제 발췌문 모두 엄격 대조)
  if (typeof exp.repoPath === "string" && exp.repoPath.trim() && parsedFromFields.ok && FULL_HEX_OID_RE.test(evOid)) {
    try {
      const git = createHardenedGit(exp.repoPath.trim());
      const liveTarget = readPinnedTargetFile(git, evOid, parsedFromFields, cfg.maxTargetFileBytes);
      if (!liveTarget.ok) {
        failedChecks.push(`live_git_${liveTarget.code.toLowerCase()}`);
      } else {
        if (
          liveTarget.blobOid.toLowerCase() !== safeTrimString(target.blobOid).toLowerCase() ||
          liveTarget.fileSha256.toLowerCase() !== safeTrimString(target.fileSha256).toLowerCase() ||
          liveTarget.lineCount !== target.lineCount
        ) {
          failedChecks.push("live_git_blob_mismatch");
        }
        const expectedLiveExcerpt = redactText(liveTarget.excerpt);
        const expectedLiveExcerptSha = sha256Hex(expectedLiveExcerpt);
        if (
          typeof target.excerpt !== "string" ||
          target.excerpt !== expectedLiveExcerpt ||
          safeTrimString(target.excerptSha256).toLowerCase() !== expectedLiveExcerptSha
        ) {
          failedChecks.push("live_git_excerpt_mismatch");
        }
      }
    } catch {
      failedChecks.push("live_git_verification_failed");
    }
  }

  // R3-1 · R4-1: 신뢰 실행기 보관 다이제스트(expectedCanonicalDigestSha256 / trustedEvidenceDigests) 독립 검증 및 충돌 차단
  const hasExpDigest = exp.expectedCanonicalDigestSha256 !== undefined && exp.expectedCanonicalDigestSha256 !== null;
  const hasOptDigest =
    options.expectedCanonicalDigestSha256 !== undefined && options.expectedCanonicalDigestSha256 !== null;
  let trustedDigestProvided = false;
  if (hasExpDigest || hasOptDigest) {
    trustedDigestProvided = true;
    const expDigest = hasExpDigest ? safeTrimString(exp.expectedCanonicalDigestSha256).toLowerCase() : null;
    const optDigest = hasOptDigest ? safeTrimString(options.expectedCanonicalDigestSha256).toLowerCase() : null;
    const validExp = !hasExpDigest || (Boolean(expDigest) && SHA256_RE.test(expDigest));
    const validOpt = !hasOptDigest || (Boolean(optDigest) && SHA256_RE.test(optDigest));
    const conflict = hasExpDigest && hasOptDigest && expDigest !== optDigest;
    if (conflict) {
      failedChecks.push("trusted_digests_conflict");
    }
    const targetDigest = optDigest ?? expDigest;
    if (!validExp || !validOpt || conflict || targetDigest !== sealCheck.canonicalDigestSha256) {
      failedChecks.push("expected_canonical_digest_mismatch");
    }
  }

  const parseTrustedDigestSet = (raw) => {
    const arr = raw instanceof Set ? [...raw] : raw;
    if (!Array.isArray(arr) || arr.length === 0) return { ok: false, set: null };
    const set = new Set();
    for (const d of arr) {
      if (typeof d !== "string" || !SHA256_RE.test(d.trim())) return { ok: false, set: null };
      set.add(d.trim().toLowerCase());
    }
    return { ok: true, set };
  };
  const hasExpList = exp.trustedEvidenceDigests !== undefined && exp.trustedEvidenceDigests !== null;
  const hasOptList = options.trustedEvidenceDigests !== undefined && options.trustedEvidenceDigests !== null;
  if (hasExpList || hasOptList) {
    trustedDigestProvided = true;
    const parsedExp = hasExpList ? parseTrustedDigestSet(exp.trustedEvidenceDigests) : null;
    const parsedOpt = hasOptList ? parseTrustedDigestSet(options.trustedEvidenceDigests) : null;
    let listMismatch = false;
    if (hasExpList && (!parsedExp.ok || !parsedExp.set.has(sealCheck.canonicalDigestSha256))) {
      listMismatch = true;
    }
    if (hasOptList && (!parsedOpt.ok || !parsedOpt.set.has(sealCheck.canonicalDigestSha256))) {
      listMismatch = true;
    }
    if (hasExpList && hasOptList) {
      const setsEqual =
        parsedExp.ok &&
        parsedOpt.ok &&
        parsedExp.set.size === parsedOpt.set.size &&
        [...parsedExp.set].every((d) => parsedOpt.set.has(d));
      if (!setsEqual) {
        failedChecks.push("trusted_digests_conflict");
        listMismatch = true;
      }
    }
    if (listMismatch && !failedChecks.includes("expected_canonical_digest_mismatch")) {
      failedChecks.push("expected_canonical_digest_mismatch");
    }
  }

  // 5) 명령 출력 및 격리 읽기 전용 실행 검증
  const exec = ev.execution && typeof ev.execution === "object" && !Array.isArray(ev.execution) ? ev.execution : {};
  if (exec.isolatedWorktree !== true) failedChecks.push("isolated_worktree_required");
  if (exec.readOnlyWorktree !== true) failedChecks.push("read_only_worktree_required");
  if (exec.worktreeCleanAfter !== true) failedChecks.push("worktree_not_clean_after_exec");
  if (!VALID_SANDBOX_MODES.has(exec.sandboxMode)) failedChecks.push("invalid_sandbox_mode");
  const requireKernelSandbox = exp.requireKernelSandbox === true || options.requireKernelSandbox === true;
  if (requireKernelSandbox) {
    if (exec.sandboxMode !== "bwrap-ro") {
      failedChecks.push("kernel_sandbox_required");
    }
    // R3-1: 공개 생성기로 sandboxMode만 bwrap-ro로 바꿔 재봉인한 위조 증거를 차단한다.
    // 신뢰 실행기 다이제스트(expectedCanonicalDigestSha256/trustedEvidenceDigests) 또는 동일 프로세스 실실행 원장 일치 필수.
    if (!trustedDigestProvided && !TRUSTED_KERNEL_RUNNER_DIGESTS.has(sealCheck.canonicalDigestSha256)) {
      failedChecks.push("kernel_sandbox_provenance_unverified");
    }
  }
  if (exp.expectedSandboxMode !== undefined && exp.expectedSandboxMode !== null) {
    if (!VALID_SANDBOX_MODES.has(exp.expectedSandboxMode) || exec.sandboxMode !== exp.expectedSandboxMode) {
      failedChecks.push("expected_sandbox_mode_mismatch");
    }
  }
  if (!validateExecutableArgv(exec.argv).ok) {
    failedChecks.push("invalid_command_argv");
  }
  if (!Number.isInteger(exec.timeoutMs) || exec.timeoutMs <= 0 || exec.timeoutMs > cfg.timeoutMs) {
    failedChecks.push("invalid_or_excessive_timeout");
  }
  if (exec.timedOut !== false) failedChecks.push("command_timed_out");
  if (!Number.isInteger(exec.exitCode)) failedChecks.push("invalid_exit_code");
  if (typeof exec.combinedOutput !== "string" || !exec.combinedOutput.trim()) {
    failedChecks.push("empty_command_output");
  } else {
    if (redactText(exec.combinedOutput) !== exec.combinedOutput) {
      failedChecks.push("unredacted_secret_in_output");
    }
    const expectedCombinedParts = [];
    if (typeof exec.stdout === "string" && exec.stdout.trim()) {
      expectedCombinedParts.push(`[stdout]\n${exec.stdout.trimEnd()}`);
    }
    if (typeof exec.stderr === "string" && exec.stderr.trim()) {
      expectedCombinedParts.push(`[stderr]\n${exec.stderr.trimEnd()}`);
    }
    if (exec.combinedOutput !== expectedCombinedParts.join("\n")) {
      failedChecks.push("combined_output_mismatch");
    }
  }
  if (!VALID_REPRO_MODES.has(exec.reproMode)) {
    failedChecks.push("invalid_repro_mode");
  } else if (Number.isInteger(exec.exitCode)) {
    const hasExecExpCode = exec.expectedExitCode !== undefined;
    if (hasExecExpCode && !Number.isSafeInteger(exec.expectedExitCode)) {
      failedChecks.push("invalid_expected_exit_code");
    }
    const hasExecExpMsg = exec.expectedAssertionMessage !== undefined;
    if (hasExecExpMsg && (typeof exec.expectedAssertionMessage !== "string" || !exec.expectedAssertionMessage.trim())) {
      failedChecks.push("invalid_expected_assertion_message");
    }
    const hasAnyExplicitContract =
      hasExecExpCode ||
      hasExecExpMsg ||
      (exp.expectedExitCode !== undefined && exp.expectedExitCode !== null) ||
      (exp.expectedAssertionMessage !== undefined && exp.expectedAssertionMessage !== null);
    const setupError =
      exec.reproMode === "fail_proves_defect" &&
      !hasAnyExplicitContract &&
      isExecutionSetupError(exec.exitCode, typeof exec.combinedOutput === "string" ? exec.combinedOutput : "");
    if (setupError) {
      failedChecks.push("execution_setup_error");
    }
    const truncatedUnverifiable =
      exec.reproMode === "fail_proves_defect" &&
      !hasAnyExplicitContract &&
      (exec.stdoutTruncated === true || exec.stderrTruncated === true);
    if (truncatedUnverifiable) {
      failedChecks.push("truncated_output_unverifiable_repro");
    }
    const baseExpectedRepro =
      exec.timedOut === false &&
      !setupError &&
      !truncatedUnverifiable &&
      (exec.reproMode === "fail_proves_defect" ? exec.exitCode !== 0 : exec.exitCode === 0);
    const codeMatches = !hasExecExpCode || exec.exitCode === exec.expectedExitCode;
    const msgMatches =
      !hasExecExpMsg ||
      (typeof exec.combinedOutput === "string" &&
        typeof exec.expectedAssertionMessage === "string" &&
        exec.combinedOutput.includes(redactText(exec.expectedAssertionMessage)));
    const expectedRepro = baseExpectedRepro && codeMatches && msgMatches;
    if (exec.reproducedDefect !== expectedRepro) {
      failedChecks.push("reproduced_defect_exit_code_mismatch");
    }
  }

  if (exp.expectedExitCode !== undefined && exp.expectedExitCode !== null) {
    if (!Number.isSafeInteger(exp.expectedExitCode) || exec.exitCode !== exp.expectedExitCode) {
      failedChecks.push("expected_exit_code_mismatch");
    }
  }
  if (exp.expectedAssertionMessage !== undefined && exp.expectedAssertionMessage !== null) {
    if (
      typeof exp.expectedAssertionMessage !== "string" ||
      !exp.expectedAssertionMessage.trim() ||
      typeof exec.combinedOutput !== "string" ||
      !exec.combinedOutput.includes(redactText(exp.expectedAssertionMessage))
    ) {
      failedChecks.push("expected_assertion_message_mismatch");
    }
  }

  const requireDefectReproduced = exp.requireDefectReproduced !== false;
  if (requireDefectReproduced && exec.reproducedDefect !== true) {
    failedChecks.push("defect_not_reproduced");
  }

  if (failedChecks.length > 0) {
    return buildRejected(
      "EXECUTABLE_REVIEW_REJECTED",
      `Executable Review 증거 검증 실패(${failedChecks.join(", ")}).`,
      failedChecks
    );
  }

  return redactDeep({
    ok: true,
    schema: EXECUTABLE_REVIEW_VALIDATION_SCHEMA,
    accepted: true,
    code: null,
    reason: null,
    failedChecks: [],
    evidenceId: ev.evidenceId,
    evidenceDigestSha256: sealCheck.canonicalDigestSha256,
    repo: evRepo,
    headRefOid: evOid,
    fileLine: parsedFromFields.ok ? parsedFromFields.fileLine : null,
    file: parsedFromFields.ok ? parsedFromFields.file : null,
    lineStart: parsedFromFields.ok ? parsedFromFields.lineStart : null,
    lineEnd: parsedFromFields.ok ? parsedFromFields.lineEnd : null,
    sandboxMode: exec.sandboxMode,
    exitCode: exec.exitCode,
    reproMode: exec.reproMode,
    reproducedDefect: exec.reproducedDefect,
    combinedOutputSha256: exec.combinedOutputSha256,
  });
}

/**
 * CLI 인자에서 JSON 페이로드를 읽는다 (`--file` 또는 `--json`).
 * @param {string[]} args
 */
function loadJsonPayloadArg(args) {
  let filePath = null;
  let inlineJson = null;
  let compact = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--compact") compact = true;
    else if (a === "--file" && i + 1 < args.length) {
      filePath = args[i + 1];
      i += 1;
    } else if (a === "--json" && i + 1 < args.length) {
      inlineJson = args[i + 1];
      i += 1;
    } else {
      throw new Error(`알 수 없는 옵션입니다: ${a}`);
    }
  }
  if (!filePath && !inlineJson) {
    throw new Error("--file <json> 또는 --json <payload>가 필요합니다.");
  }
  const raw = filePath ? readRegularFileNoFollow(filePath).buffer.toString("utf8") : String(inlineJson);
  return { payload: JSON.parse(raw), compact };
}

/**
 * CLI 진입점 (`run` / `verify`).
 * @param {string[]} [argv]
 * @param {{ stdout?: (s: string) => void, stderr?: (s: string) => void }} [options]
 * @returns {Promise<number>}
 */
export async function main(argv = process.argv.slice(2), options = {}) {
  const writeOut = options.stdout || ((s) => process.stdout.write(s));
  const writeErr = options.stderr || ((s) => process.stderr.write(s));

  if (!Array.isArray(argv) || argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    writeOut(
      [
        "사용법: executable-review <run|verify> (--file <json> | --json <str>) [--compact]",
        "",
        "서브커맨드:",
        "  run     신뢰 동일 저장소 고위험 PR(isCrossRepository=false) 격리 읽기 전용 워크트리 결함 재현 실행 및 불변 증거 봉인",
        "  verify  봉인된 불변 Executable Review 증거의 headRefOid·파일:라인·명령 출력·저장소 신뢰 검증",
        "",
      ].join("\n")
    );
    return 0;
  }

  const sub = argv[0];
  try {
    const { payload, compact } = loadJsonPayloadArg(argv.slice(1));
    let result;
    if (sub === "run") {
      if (isPlainObject(payload) && payload.options !== undefined && !isPlainObject(payload.options)) {
        result = redactDeep({
          ok: false,
          code: "INVALID_CLI_OPTIONS",
          reason: "run CLI 입력의 options 필드는 객체여야 합니다.",
          evidence: null,
        });
      } else if (isPlainObject(payload) && payload.request !== undefined && !isPlainObject(payload.request)) {
        result = redactDeep({
          ok: false,
          code: "INVALID_REQUEST",
          reason: "run CLI 입력의 request 필드는 객체여야 합니다.",
          evidence: null,
        });
      } else {
        const hasWrappedReq = isPlainObject(payload) && Object.hasOwn(payload, "request");
        const reqObj = hasWrappedReq ? payload.request : payload;
        const optObj = isPlainObject(payload?.options) ? payload.options : {};
        const valsEq = (a, b) =>
          Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((v, i) => v === b[i]) : a === b;
        const pickRunOpt = (k) => {
          if (Object.hasOwn(optObj, k) && optObj[k] !== undefined) return optObj[k];
          if (isPlainObject(payload) && Object.hasOwn(payload, k) && payload[k] !== undefined) return payload[k];
          return undefined;
        };

        // R6 B1: run CLI 실행 전 바깥 payload · options · 내부 request 간 모든 신뢰/격리 옵션 충돌을 감지해 하위 명령 실행 전 Fail-Closed 거부
        let conflictReason = null;
        let invalidOptReason = null;
        const runOptKeys = ["policyPath", "allowedRepositories", "sandboxMode", "requireKernelSandbox"];
        for (const k of runOptKeys) {
          const hasOpt = Object.hasOwn(optObj, k) && optObj[k] !== undefined;
          const hasOuter = isPlainObject(payload) && Object.hasOwn(payload, k) && payload[k] !== undefined;
          const hasInner = hasWrappedReq && isPlainObject(reqObj) && Object.hasOwn(reqObj, k) && reqObj[k] !== undefined;
          if (hasOpt && hasOuter && !valsEq(optObj[k], payload[k])) {
            conflictReason = `run CLI 신뢰 옵션(${k})이 바깥 입력과 options 간 충돌합니다.`;
            break;
          }
          if (hasInner) {
            if ((hasOpt && !valsEq(optObj[k], reqObj[k])) || (hasOuter && !valsEq(payload[k], reqObj[k]))) {
              conflictReason = `run CLI 신뢰 옵션(${k})이 내부 request와 상위 계층 간 충돌합니다.`;
              break;
            }
            if (k === "policyPath" || k === "allowedRepositories") {
              invalidOptReason = `비신뢰 내부 request에서 신뢰 옵션(${k})을 지정할 수 없습니다.`;
              break;
            }
          }
          if (k !== "allowedRepositories" && ((hasOpt && optObj[k] === null) || (hasOuter && payload[k] === null))) {
            invalidOptReason = `run CLI 옵션(${k})에 null을 지정할 수 없습니다.`;
            break;
          }
        }
        // 바깥/options와 내부 request 간 핵심 실행 컨텍스트(repoPath/headRefOid/repo/isCrossRepository/trustedAuthor/risk) 충돌도 차단
        if (!conflictReason && !invalidOptReason && isPlainObject(payload)) {
          const trustCtxKeys = ["repoPath", "headRefOid", "repo", "isCrossRepository", "trustedAuthor", "risk"];
          for (const k of trustCtxKeys) {
            const hasOpt = Object.hasOwn(optObj, k) && optObj[k] !== undefined;
            const hasOuter = hasWrappedReq && Object.hasOwn(payload, k) && payload[k] !== undefined;
            const hasInner = hasWrappedReq && isPlainObject(reqObj) && Object.hasOwn(reqObj, k) && reqObj[k] !== undefined;
            const norm = (v) => {
              if (k === "repo" && typeof v === "string") return normalizeExecRepoKey(v);
              if (k === "headRefOid" && typeof v === "string") return v.trim().toLowerCase();
              return v;
            };
            const vals = [];
            if (hasOpt) vals.push(norm(optObj[k]));
            if (hasOuter) vals.push(norm(payload[k]));
            if (hasInner) vals.push(norm(reqObj[k]));
            if (vals.length >= 2 && vals.some((v) => !valsEq(v, vals[0]))) {
              conflictReason = `run CLI 실행 컨텍스트(${k})가 계층 간 충돌합니다.`;
              break;
            }
          }
        }

        if (conflictReason) {
          result = redactDeep({
            ok: false,
            code: "CLI_OPTION_CONFLICT",
            reason: conflictReason,
            evidence: null,
          });
        } else if (invalidOptReason) {
          result = redactDeep({
            ok: false,
            code: "INVALID_CLI_OPTIONS",
            reason: invalidOptReason,
            evidence: null,
          });
        } else {
          result = await runExecutableReview(reqObj, {
            policyPath: pickRunOpt("policyPath"),
            allowedRepositories: pickRunOpt("allowedRepositories"),
            sandboxMode: pickRunOpt("sandboxMode"),
            requireKernelSandbox: pickRunOpt("requireKernelSandbox"),
          });
        }
      }
    } else if (sub === "verify") {
      const hasWrappedEvidence = isPlainObject(payload) && payload.evidence !== undefined;
      if (isPlainObject(payload) && payload.options !== undefined && !isPlainObject(payload.options)) {
        result = redactDeep({
          ok: false,
          schema: EXECUTABLE_REVIEW_VALIDATION_SCHEMA,
          accepted: false,
          code: "INVALID_CLI_OPTIONS",
          reason: "verify CLI 입력의 options 필드는 객체여야 합니다.",
          failedChecks: ["invalid_cli_options"],
          evidenceDigestSha256: null,
          repo: null,
          headRefOid: null,
          fileLine: null,
        });
      }
      const optObj = isPlainObject(payload?.options) ? payload.options : {};
      // R4-1: 평면 비신뢰 증거 입력 최상위에 신뢰 다이제스트를 직접 주입하는 경로 차단 + options/바깥 충돌 거부
      if (!result && !hasWrappedEvidence && isPlainObject(payload)) {
        if (payload.expectedCanonicalDigestSha256 !== undefined || payload.trustedEvidenceDigests !== undefined) {
          result = redactDeep({
            ok: false,
            schema: EXECUTABLE_REVIEW_VALIDATION_SCHEMA,
            accepted: false,
            code: "UNTRUSTED_DIGEST_INJECTION",
            reason: "평면 비신뢰 증거 입력에서는 expectedCanonicalDigestSha256/trustedEvidenceDigests를 지정할 수 없습니다.",
            failedChecks: ["untrusted_digest_injection"],
            evidenceDigestSha256: null,
            repo: null,
            headRefOid: null,
            fileLine: null,
          });
        }
      }
      if (!result && isPlainObject(payload)) {
        const valsEq = (a, b) =>
          Array.isArray(a) && Array.isArray(b)
            ? a.length === b.length && a.every((v, i) => v === b[i])
            : a === b;
        for (const k of ["expectedCanonicalDigestSha256", "trustedEvidenceDigests"]) {
          if (hasWrappedEvidence && optObj[k] !== undefined && payload[k] !== undefined && !valsEq(optObj[k], payload[k])) {
            result = redactDeep({
              ok: false,
              schema: EXECUTABLE_REVIEW_VALIDATION_SCHEMA,
              accepted: false,
              code: "TRUSTED_DIGESTS_CONFLICT",
              reason: `verify CLI 신뢰 다이제스트(${k})가 options와 바깥 입력 간 충돌합니다.`,
              failedChecks: ["trusted_digests_conflict"],
              evidenceDigestSha256: null,
              repo: null,
              headRefOid: null,
              fileLine: null,
            });
            break;
          }
        }
        if (!result) {
          for (const k of ["policyPath", "allowedRepositories", "requireKernelSandbox"]) {
            if (optObj[k] !== undefined && payload[k] !== undefined && !valsEq(optObj[k], payload[k])) {
              result = redactDeep({
                ok: false,
                schema: EXECUTABLE_REVIEW_VALIDATION_SCHEMA,
                accepted: false,
                code: "INVALID_CLI_OPTIONS",
                reason: `verify CLI 옵션(${k})이 options와 바깥 입력 간 충돌합니다.`,
                failedChecks: ["invalid_cli_options"],
                evidenceDigestSha256: null,
                repo: null,
                headRefOid: null,
                fileLine: null,
              });
              break;
            }
          }
        }
      }
      if (!result) {
        const pickCliOpt = (k, allowOuter = true) => {
          if (isPlainObject(optObj) && Object.hasOwn(optObj, k) && optObj[k] !== undefined) return optObj[k];
          if (allowOuter && isPlainObject(payload) && Object.hasOwn(payload, k) && payload[k] !== undefined) {
            return payload[k];
          }
          return undefined;
        };
        const nullRejectedKey = ["policyPath", "requireKernelSandbox", "expectedCanonicalDigestSha256", "trustedEvidenceDigests"].find(
          (k) => optObj[k] === null || (hasWrappedEvidence && payload[k] === null)
        );
        if (nullRejectedKey) {
          result = redactDeep({
            ok: false,
            schema: EXECUTABLE_REVIEW_VALIDATION_SCHEMA,
            accepted: false,
            code: "INVALID_CLI_OPTIONS",
            reason: `verify CLI 옵션(${nullRejectedKey})에 null을 지정할 수 없습니다.`,
            failedChecks: ["invalid_cli_options"],
            evidenceDigestSha256: null,
            repo: null,
            headRefOid: null,
            fileLine: null,
          });
        } else {
          // R5-M2: Object.hasOwn 기반 선택으로 options.allowedRepositories: null 등이 ??에 삼켜지지 않게 유지
          result = validateExecutableReviewResult(
            Object.hasOwn(payload, "evidence") ? payload.evidence : payload,
            Object.hasOwn(payload, "expectation") ? payload.expectation : payload,
            {
              policyPath: pickCliOpt("policyPath"),
              allowedRepositories: pickCliOpt("allowedRepositories"),
              requireKernelSandbox: pickCliOpt("requireKernelSandbox"),
              expectedCanonicalDigestSha256: pickCliOpt("expectedCanonicalDigestSha256", hasWrappedEvidence),
              trustedEvidenceDigests: pickCliOpt("trustedEvidenceDigests", hasWrappedEvidence),
            }
          );
        }
      }
    } else {
      writeErr(`알 수 없는 서브커맨드입니다: ${sub}\n`);
      return 2;
    }
    writeOut(compact ? `${JSON.stringify(result)}\n` : `${JSON.stringify(result, null, 2)}\n`);
    return result.ok ? 0 : 1;
  } catch (err) {
    writeErr(`executable-review 오류: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
