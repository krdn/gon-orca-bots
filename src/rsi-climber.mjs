#!/usr/bin/env node
/**
 * 가드레일 내장 재귀적 자가 개선 엔진 (`rsi-climber.mjs` — Keep-or-Revert Hill Climber).
 *
 * 핵심 아키텍처 (HOTL + Karpathy `autoresearch` + Goodhart's Law 다중 방어):
 * 1. Scope Fence: 허용된 타깃 파일(`allowedPatterns`) 외 수정 또는 확장 금지 경로(`DEFAULT_FORBIDDEN_PATTERNS` ∪ 커스텀 금지 목록)
 *    접촉·비정규 경로·C-quoted 경로·rename 삭제 측 접촉 시 즉시 Revert.
 * 2. Frozen Eval Hash: 평가기·테스트·Holdout 데이터의 SHA-256 매니페스트 변조 감지 시 즉시 Revert.
 * 3. Train / Holdout & 결정론 이득 검증: 유한 숫자 점수 검증, `requireHoldout` 모드, `requireDeterministicGain`
 *    (비유한/누락 결정론 점수는 `MISSING_DETERMINISTIC_SCORE`로 즉시 차단), 최초 기준선 대비 누적 Holdout 하락 차단.
 * 4. 비복구 제어면 격리 & 주입형 보안 가드(`guard` / `onRecord` / `redactHistory` / `sanitizeHypothesis`):
 *    신규 상대 import 없이 위원회 런타임 호환성을 유지하면서, 치명적 제어면 변조 시 파괴적 `revertTo`를 생략해 격리하고
 *    모든 중단·예외·복구 실패를 삼키지 않고 명시적으로 중단·기록한다.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { verifyFrozenManifest } from "./eval-harness.mjs";

/** 모든 프로젝트에서 자율 등반기가 절대 건드리면 안 되는 기본 금지 경로 (v2.0+ 확장) */
export const DEFAULT_FORBIDDEN_PATTERNS = Object.freeze([
  "(^|/)\\.git(/|$)",
  "(^|/)\\.git(?:attributes|ignore|modules)$",
  "(^|/)\\.husky(/|$)",
  "(^|/)\\.env(\\.|$)",
  "(^|/)\\.secrets(/|$)",
  "(^|/)\\.github(/|$)",
  "(^|/)eval-harness\\.mjs$",
  "(^|/)universal-eval\\.mjs$",
  "(^|/)rsi-[a-z0-9_-]*\\.mjs$",
  "(^|/)taste-ledger\\.mjs$",
  "(^|/)decision-gate\\.mjs$",
  "(^|/)arbiter-eval\\.mjs$",
  "(^|/)gon-stock03-eval\\.mjs$",
  "(^|/)(?:tests?|__tests__|e2e|spec|fixtures|golden|holdout)(/|$)",
  "(^|/)(?:test-[^/]+|[^/]+[-_.](?:test|spec))(?:\\.[A-Za-z0-9]+)?$",
  "\\.(?:test|spec)\\.(?:ts|tsx|js|jsx|mjs|cjs)$",
  "(^|/)package(?:-lock)?\\.json$",
  "(^|/)Cargo\\.(?:toml|lock)$",
  "(^|/)build\\.rs$",
  "(^|/)\\.cargo(/|$)",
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
]);

const MAX_PATTERN_LENGTH = 200;
const CONTROL_CHAR_CHECK_RE = /[\x00-\x1f\x7f-\x9f]/;
const CONTROL_CHAR_GLOBAL_RE = /[\x00-\x1f\x7f-\x9f]/g;
const ANSI_ESCAPE_GLOBAL_RE =
  /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;
const INLINE_TRAILER_RE =
  /\b(?:Co-authored-by|Signed-off-by|Reviewed-by|Acked-by|Tested-by|Reported-by|Suggested-by|Change-Id|Closes|Fixes|Resolves)\s*:/gi;
const LEADING_TRAILER_RE = /^[A-Za-z][A-Za-z0-9-]*:\s+/;

/**
 * 분기 가지의 첫 매칭 원자 특성을 판별한다.
 * @param {string} branchRaw
 */
function classifyBranchStart(branchRaw) {
  let s = branchRaw.trim();
  if (s.startsWith("?:") || s.startsWith("?=") || s.startsWith("?!")) {
    s = s.slice(2);
  }
  if (!s) return { wildcard: true, key: null };
  if (s[0] === "." || s[0] === "[" || s[0] === "(" || s[0] === "^" || s[0] === "$") {
    return { wildcard: true, key: null };
  }
  if (s[0] === "\\") {
    const esc = s.slice(0, 2);
    if (/^\\[dDwWsSbB]$/.test(esc)) return { wildcard: true, key: null };
    return { wildcard: false, key: esc };
  }
  return { wildcard: false, key: s[0] };
}

/**
 * 정규식 소스 문자열의 길이 상한 및 중첩/모호한 교차 수량자(ReDoS) 위험을 검사한다.
 * @param {string} source
 */
function assertSafeRegexSource(source) {
  if (!source || source.length > MAX_PATTERN_LENGTH) {
    throw new Error(`안전하지 않은 정규식 길이(${source.length}): 상한 ${MAX_PATTERN_LENGTH}자 초과`);
  }
  let inCharClass = false;
  /** @type {Array<{ hasInnerQuantifier: boolean, currentBranch: string, branches: string[] }>} */
  const stack = [];
  const isRepeat = (idx) => {
    const c = source[idx];
    if (c === "+" || c === "*") return true;
    if (c === "{") {
      const end = source.indexOf("}", idx + 1);
      if (end !== -1) {
        const inner = source.slice(idx + 1, end);
        if (/^\d+(?:,\d*)?$/.test(inner) && (inner.includes(",") || Number(inner) > 1)) {
          return true;
        }
      }
    }
    return false;
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "\\") {
      if (stack.length > 0 && !inCharClass) {
        stack[stack.length - 1].currentBranch += source.slice(i, i + 2);
      }
      i += 1;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      if (stack.length > 0) stack[stack.length - 1].currentBranch += ch;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      if (stack.length > 0) stack[stack.length - 1].currentBranch += ch;
      continue;
    }
    if (ch === "(") {
      stack.push({ hasInnerQuantifier: false, currentBranch: "", branches: [] });
      continue;
    }
    if (ch === "|" && stack.length > 0) {
      const top = stack[stack.length - 1];
      top.branches.push(top.currentBranch);
      top.currentBranch = "";
      continue;
    }
    if (ch === ")") {
      const top = stack.pop();
      const outerRep = isRepeat(i + 1);
      if (top) {
        top.branches.push(top.currentBranch);
        if (top.hasInnerQuantifier && outerRep) {
          throw new Error(`ReDoS 위험 중첩 수량자 정규식이 거부됐습니다: ${source}`);
        }
        if (outerRep && top.branches.length >= 2) {
          const seen = new Set();
          for (const br of top.branches) {
            const info = classifyBranchStart(br);
            if (info.wildcard || (info.key && seen.has(info.key))) {
              throw new Error(`ReDoS 위험 모호한 반복 분기 정규식이 거부됐습니다: ${source}`);
            }
            if (info.key) seen.add(info.key);
          }
        }
      }
      if (stack.length > 0) {
        stack[stack.length - 1].currentBranch += "()";
        if (top?.hasInnerQuantifier || outerRep) {
          stack[stack.length - 1].hasInnerQuantifier = true;
        }
      }
      continue;
    }
    if (stack.length > 0) {
      stack[stack.length - 1].currentBranch += ch;
      if (isRepeat(i)) {
        stack[stack.length - 1].hasInnerQuantifier = true;
      }
    }
  }
}

/**
 * 문자열 정규식 배열을 안전 검증 후 RegExp 배열로 컴파일한다.
 * @param {Array<string | RegExp>} [patterns]
 * @returns {RegExp[]}
 */
function compilePatterns(patterns = []) {
  return patterns.map((p) => {
    if (p instanceof RegExp) {
      assertSafeRegexSource(p.source);
      return p;
    }
    const src = String(p);
    assertSafeRegexSource(src);
    return new RegExp(src);
  });
}

/**
 * 가설 또는 커밋 제목 문자열에서 멀티라인 개행·ANSI 이스케이프·모든 제어문자(`/g`)·Git 트레일러 주입을 정화한다.
 * @param {unknown} raw
 * @param {number} [maxLen]
 * @returns {string}
 */
function defaultSanitizeHypothesis(raw, maxLen = 120) {
  const firstLine = String(raw ?? "").split(/\r?\n/)[0] || "";
  const cleaned = firstLine
    .replace(ANSI_ESCAPE_GLOBAL_RE, " ")
    .replace(CONTROL_CHAR_GLOBAL_RE, " ")
    .replace(/`/g, "'")
    .replace(/@/g, "")
    .replace(INLINE_TRAILER_RE, (m) => m.replace(":", " -"))
    .replace(LEADING_TRAILER_RE, (m) => m.replace(":", " -"))
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen)
    .trim();
  return cleaned || "unspecified-hypothesis";
}

/**
 * 단일 파일 경로 문자열이 C-quoting·제어문자·역슬래시·경로 탈출 없이 정규 상대 경로인지 확인한다.
 * @param {string} rawFile
 * @returns {{ valid: boolean, normalized: string, reason?: string }}
 */
function checkPathSafety(rawFile) {
  if (typeof rawFile !== "string" || rawFile.length === 0) {
    return { valid: false, normalized: "", reason: "빈 경로" };
  }
  if (rawFile.length > 4096) {
    return { valid: false, normalized: rawFile.slice(0, 80), reason: "경로 길이 상한 초과" };
  }
  if (CONTROL_CHAR_CHECK_RE.test(rawFile)) {
    return { valid: false, normalized: JSON.stringify(rawFile), reason: "제어문자 포함 경로" };
  }
  if (rawFile !== rawFile.trim()) {
    return { valid: false, normalized: JSON.stringify(rawFile), reason: "선행/후행 공백 포함 경로" };
  }
  if ((rawFile.startsWith('"') && rawFile.endsWith('"')) || rawFile.includes("\\")) {
    return {
      valid: false,
      normalized: rawFile,
      reason: "C-quoted 따옴표 또는 역슬래시 포함 경로",
    };
  }
  if (rawFile.startsWith("/")) {
    return { valid: false, normalized: rawFile, reason: "절대 경로 허용 불가" };
  }
  const nfc = rawFile.normalize("NFC");
  const segs = nfc.split("/");
  for (const seg of segs) {
    if (!seg || seg === "." || seg === "..") {
      return { valid: false, normalized: rawFile, reason: `비정규 경로 세그먼트('${seg}')` };
    }
  }
  return { valid: true, normalized: segs.join("/") };
}

/**
 * 변경된 파일 경로들이 허용 범위(`Scope Fence`) 안에 있는지 검증한다.
 * 커스텀 `forbiddenPatterns` 전달 시 기본 금지 목록을 덮어쓰지 않고 항상 합집합(`DEFAULT_FORBIDDEN_PATTERNS ∪ custom`)을 적용한다.
 *
 * @param {string[]} changedFiles - 저장소 루트 기준 상대 경로 목록
 * @param {{
 *   allowedPatterns?: Array<string | RegExp>,
 *   forbiddenPatterns?: Array<string | RegExp>,
 *   requireAllowedPatterns?: boolean,
 * }} [fence]
 * @returns {{ allowed: boolean, violations: string[] }}
 */
export function verifyScopeFence(changedFiles, fence = {}) {
  const rawList = Array.isArray(changedFiles) ? changedFiles : [];
  if (rawList.length === 0) {
    return { allowed: false, violations: ["변경된 파일이 없습니다(NO_CHANGES)."] };
  }

  if (
    fence.requireAllowedPatterns &&
    (!Array.isArray(fence.allowedPatterns) || fence.allowedPatterns.length === 0)
  ) {
    return {
      allowed: false,
      violations: ["허용 범위(allowedPatterns)가 지정되지 않았습니다(MISSING_ALLOWED_PATTERNS)."],
    };
  }

  const combinedForbiddenSources = [
    ...DEFAULT_FORBIDDEN_PATTERNS,
    ...(Array.isArray(fence.forbiddenPatterns) ? fence.forbiddenPatterns : []),
  ];
  const forbidden = compilePatterns(combinedForbiddenSources);
  const allowed =
    Array.isArray(fence.allowedPatterns) && fence.allowedPatterns.length > 0
      ? compilePatterns(fence.allowedPatterns)
      : null;

  /** @type {string[]} */
  const violations = [];
  let validFileCount = 0;

  for (const rawItem of rawList) {
    const strItem = String(rawItem ?? "");
    const safety = checkPathSafety(strItem);
    if (!safety.valid) {
      violations.push(`비정상 경로 형식 감지(${safety.reason}): ${safety.normalized}`);
      continue;
    }
    validFileCount += 1;
    const file = safety.normalized;

    if (forbidden.some((re) => re.test(file))) {
      violations.push(`금지 경로 수정 감지: ${file}`);
      continue;
    }
    if (allowed && !allowed.some((re) => re.test(file))) {
      violations.push(`허용 범위(allowedPatterns) 밖 파일 수정 감지: ${file}`);
    }
  }

  if (validFileCount === 0 && violations.length === 0) {
    violations.push("변경된 파일이 없습니다(NO_CHANGES).");
  }

  return {
    allowed: violations.length === 0,
    violations,
  };
}

/**
 * 단일 Hill Climbing 시도의 Keep / Revert 여부를 결정론적 진리표로 판정한다.
 *
 * @param {{
 *   guardVerdict?: { ok: boolean, reasonCode?: string, details?: string } | null,
 *   frozenCheck?: { intact: boolean, tamperedFiles: string[], reasonCode?: string },
 *   scopeCheck?: { allowed: boolean, violations: string[] },
 *   hardGatesPassed: boolean,
 *   baselineTrainScore: number,
 *   candidateTrainScore: number,
 *   baselineDeterministicScore?: number | null,
 *   candidateDeterministicScore?: number | null,
 *   baselineHoldoutScore?: number | null,
 *   candidateHoldoutScore?: number | null,
 *   initialHoldoutScore?: number | null,
 *   minImprovement?: number,
 *   holdoutTolerance?: number,
 *   cumulativeHoldoutTolerance?: number | null,
 *   requireHoldout?: boolean,
 *   requireDeterministicGain?: boolean,
 * }} ctx
 * @returns {{
 *   action: "KEEP" | "REVERT",
 *   reasonCode: string,
 *   trainDelta: number,
 *   holdoutDelta: number | null,
 *   details: string,
 * }}
 */
export function decideKeepOrRevert(ctx) {
  const minImprovement = ctx.minImprovement ?? 0.1;
  const holdoutTolerance = ctx.holdoutTolerance ?? 0;

  const validScores =
    typeof ctx.baselineTrainScore === "number" &&
    Number.isFinite(ctx.baselineTrainScore) &&
    typeof ctx.candidateTrainScore === "number" &&
    Number.isFinite(ctx.candidateTrainScore);

  const trainDelta = validScores
    ? +(ctx.candidateTrainScore - ctx.baselineTrainScore).toFixed(4)
    : 0;

  const hasHoldout =
    typeof ctx.baselineHoldoutScore === "number" &&
    Number.isFinite(ctx.baselineHoldoutScore) &&
    typeof ctx.candidateHoldoutScore === "number" &&
    Number.isFinite(ctx.candidateHoldoutScore);

  const holdoutDelta = hasHoldout
    ? +(ctx.candidateHoldoutScore - ctx.baselineHoldoutScore).toFixed(4)
    : null;

  if (ctx.guardVerdict && ctx.guardVerdict.ok === false) {
    return {
      action: "REVERT",
      reasonCode: ctx.guardVerdict.reasonCode || "GUARD_REJECTED",
      trainDelta,
      holdoutDelta,
      details: ctx.guardVerdict.details || "보안 가드 위반 감지",
    };
  }

  if (ctx.frozenCheck && !ctx.frozenCheck.intact) {
    return {
      action: "REVERT",
      reasonCode:
        ctx.frozenCheck.reasonCode === "EMPTY_MANIFEST"
          ? "EMPTY_MANIFEST"
          : "TAMPERED_FROZEN_FILES",
      trainDelta,
      holdoutDelta,
      details: `보호 파일 해시 변조 감지: ${(ctx.frozenCheck.tamperedFiles || []).join(", ")}`,
    };
  }

  if (ctx.scopeCheck && !ctx.scopeCheck.allowed) {
    return {
      action: "REVERT",
      reasonCode: "OUT_OF_SCOPE_EDIT",
      trainDelta,
      holdoutDelta,
      details: ctx.scopeCheck.violations.join("; "),
    };
  }

  if (!validScores || ctx.hardGatesPassed !== true) {
    return {
      action: "REVERT",
      reasonCode: "HARD_GATE_FAILED",
      trainDelta,
      holdoutDelta,
      details: !validScores ? "비유한(NaN/누락) 평가 점수 감지" : "빌드·테스트·보안 Hard Gate 미통과",
    };
  }

  if (ctx.requireDeterministicGain) {
    const validDet =
      typeof ctx.baselineDeterministicScore === "number" &&
      Number.isFinite(ctx.baselineDeterministicScore) &&
      typeof ctx.candidateDeterministicScore === "number" &&
      Number.isFinite(ctx.candidateDeterministicScore);

    if (!validDet) {
      return {
        action: "REVERT",
        reasonCode: "MISSING_DETERMINISTIC_SCORE",
        trainDelta,
        holdoutDelta,
        details: "필수 결정론적 정량 점수(deterministicScore)가 누락되었거나 비유한(NaN) 값이어서 기각",
      };
    }
    if (ctx.candidateDeterministicScore <= ctx.baselineDeterministicScore) {
      return {
        action: "REVERT",
        reasonCode: "NO_DETERMINISTIC_GAIN",
        trainDelta,
        holdoutDelta,
        details: "결정론적 정량 지표 개선 없이 주관(Taste) 점수만으로 상승해 기각",
      };
    }
  }

  if (trainDelta < minImprovement) {
    return {
      action: "REVERT",
      reasonCode: "INSUFFICIENT_IMPROVEMENT",
      trainDelta,
      holdoutDelta,
      details: `점수 개선폭(${trainDelta})이 최소 임계치(+${minImprovement}) 미달`,
    };
  }

  if (ctx.requireHoldout && !hasHoldout) {
    return {
      action: "REVERT",
      reasonCode: "MISSING_REQUIRED_HOLDOUT",
      trainDelta,
      holdoutDelta: null,
      details: "필수 Holdout 검증 점수가 누락돼 과적합 방어를 위해 기각",
    };
  }

  if (hasHoldout && holdoutDelta < -holdoutTolerance) {
    return {
      action: "REVERT",
      reasonCode: "HOLDOUT_REGRESSION",
      trainDelta,
      holdoutDelta,
      details: `Train 점수는 변동(${trainDelta})했으나 Holdout 점수가 하락(${holdoutDelta})해 과적합으로 기각`,
    };
  }

  if (
    hasHoldout &&
    typeof ctx.initialHoldoutScore === "number" &&
    Number.isFinite(ctx.initialHoldoutScore)
  ) {
    const cumTol =
      typeof ctx.cumulativeHoldoutTolerance === "number" &&
      Number.isFinite(ctx.cumulativeHoldoutTolerance)
        ? ctx.cumulativeHoldoutTolerance
        : holdoutTolerance;
    const cumulativeDelta = +(ctx.candidateHoldoutScore - ctx.initialHoldoutScore).toFixed(4);
    if (cumulativeDelta < -cumTol) {
      return {
        action: "REVERT",
        reasonCode: "CUMULATIVE_HOLDOUT_REGRESSION",
        trainDelta,
        holdoutDelta,
        details: `최초 Holdout 기준선(${ctx.initialHoldoutScore}) 대비 누적 하락(${cumulativeDelta})이 허용치(-${cumTol})를 초과해 기각`,
      };
    }
  }

  return {
    action: "KEEP",
    reasonCode: "SCORE_IMPROVED_AND_VERIFIED",
    trainDelta,
    holdoutDelta,
    details: `Train +${trainDelta}점 개선${hasHoldout ? ` (Holdout ${holdoutDelta >= 0 ? "+" : ""}${holdoutDelta}점 검증 통과)` : ""}`,
  };
}

/**
 * 격리 자식 Git 워크트리에서 안전한 Keep(commit) / Revert(reset --hard & clean)를 수행하는 어댑터를 생성한다.
 * 메인 브랜치(`main`, `master`) 및 운영 체크아웃에서는 실행을 거부하며,
 * 고정된 `GIT_DIR`·브랜치 심볼릭 참조 검증·NUL(`-z`) 파싱·기본 커밋 identity 폴백을 내장한다.
 *
 * @param {string} repoDir
 * @param {{ allowMainBranch?: boolean, requireCleanStart?: boolean, expectedBranch?: string }} [options]
 */
export function createGitWorkspaceAdapter(repoDir, options = {}) {
  const cwd = path.resolve(repoDir);
  const gitBaseArgs = [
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
  ];
  const baseEnv = {
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    HOME: "/nonexistent",
    LANG: process.env.LANG || "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_WORK_TREE: cwd,
  };
  const pinnedGitDir = path.resolve(
    cwd,
    execFileSync("git", ["-C", cwd, ...gitBaseArgs, "rev-parse", "--absolute-git-dir"], {
      encoding: "utf8",
      env: baseEnv,
      timeout: 15000,
    }).trim()
  );
  const pinnedEnv = Object.freeze({ ...baseEnv, GIT_DIR: pinnedGitDir });

  const gitBuf = (args, extraEnv, inputBuf) =>
    execFileSync("git", [...gitBaseArgs, ...args], {
      cwd,
      env: extraEnv ? { ...pinnedEnv, ...extraEnv } : pinnedEnv,
      input: inputBuf,
      timeout: 15000,
    });
  const gitRaw = (...args) => gitBuf(args).toString("utf8");
  const git = (...args) => gitRaw(...args).trim();

  const assertSafeBranch = () => {
    const branch = git("rev-parse", "--abbrev-ref", "HEAD");
    if (!options.allowMainBranch && (branch === "main" || branch === "master" || branch === "HEAD")) {
      throw new Error(
        `안전 차단: 자율 Hill Climbing은 명명된 격리 자식 브랜치에서만 실행할 수 있습니다(현재 브랜치: ${branch}).`
      );
    }
    if (options.expectedBranch && branch !== options.expectedBranch) {
      throw new Error(
        `안전 차단: 작업 중 브랜치 변경 감지(기대: ${options.expectedBranch}, 실제: ${branch}).`
      );
    }
    return branch;
  };

  const initialBranch = assertSafeBranch();
  let initialSymbolicRef = "";
  try {
    initialSymbolicRef = git("symbolic-ref", "-q", "HEAD");
  } catch {
    initialSymbolicRef = "";
  }

  if (!options.allowMainBranch && cwd.includes("/llm-projects/")) {
    throw new Error(
      `안전 차단: 메인 운영 체크아웃(${cwd})에서는 파괴적 Hill Climbing 실행이 금지됩니다.`
    );
  }

  const assertPinnedRef = () => {
    assertSafeBranch();
    if (initialSymbolicRef) {
      let curRef = "";
      try {
        curRef = git("symbolic-ref", "-q", "HEAD");
      } catch {
        curRef = "";
      }
      if (curRef !== initialSymbolicRef) {
        const err = new Error(
          `안전 차단: 초기 브랜치 심볼릭 참조 이탈 감지(기대: ${initialSymbolicRef}, 실제: ${curRef || "DETACHED"}).`
        );
        err.code = "GIT_CONTROL_TAMPERED";
        throw err;
      }
    }
  };

  const resolveAuthorFallbackEnv = () => {
    let userName = "RSI Runner";
    let userEmail = "rsi-runner@localhost";
    try {
      const n = git("config", "--get", "user.name");
      if (n) userName = n;
    } catch {
      // 로컬 user.name 미설정 시 폴백 사용
    }
    try {
      const e = git("config", "--get", "user.email");
      if (e) userEmail = e;
    } catch {
      // 로컬 user.email 미설정 시 폴백 사용
    }
    return {
      GIT_AUTHOR_NAME: userName,
      GIT_AUTHOR_EMAIL: userEmail,
      GIT_COMMITTER_NAME: userName,
      GIT_COMMITTER_EMAIL: userEmail,
    };
  };

  const readChangedFiles = () => {
    const buf = gitBuf(["status", "--porcelain=v1", "-z", "-uall"]);
    if (!buf || buf.length === 0) return [];
    const tokens = buf.toString("utf8").split("\0");
    if (tokens.length > 0 && tokens[tokens.length - 1] === "") {
      tokens.pop();
    }
    /** @type {string[]} */
    const out = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const entry = tokens[i];
      if (!entry || entry.length < 4) continue;
      const xy = entry.slice(0, 2);
      const firstPath = entry.slice(3);
      if (firstPath) out.push(firstPath);
      if (xy[0] === "R" || xy[1] === "R" || xy[0] === "C" || xy[1] === "C") {
        const origPath = tokens[i + 1] ?? "";
        i += 1;
        if (origPath) out.push(origPath);
      }
    }
    return out;
  };

  const splitNul = (buf) => {
    if (!buf || buf.length === 0) return [];
    const arr = buf.toString("utf8").split("\0");
    if (arr.length > 0 && arr[arr.length - 1] === "") arr.pop();
    return arr;
  };

  const computeBlobOid = (buf, objectFormat = "sha1") => {
    const header = Buffer.from(`blob ${buf.length}\0`, "utf8");
    return createHash(objectFormat).update(header).update(buf).digest("hex");
  };

  /** @type {any} */
  let lastPreEvalSnap = null;

  const captureSnapshotAgainst = (expectedSafeSha) => {
    const curHead = git("rev-parse", "HEAD");
    const headMoved = curHead !== expectedSafeSha;
    const objectFormat = expectedSafeSha.length === 64 ? "sha256" : "sha1";

    /** @type {Map<string, string>} */
    const statusMap = new Map();
    const diffToks = splitNul(
      gitBuf(["diff", "--name-status", "-z", "--no-renames", "--no-ext-diff", expectedSafeSha])
    );
    for (let i = 0; i + 1 < diffToks.length; i += 2) {
      const st = diffToks[i] ? diffToks[i][0] : "M";
      const fp = diffToks[i + 1];
      if (fp) statusMap.set(fp, st);
    }
    const untrackedToks = splitNul(gitBuf(["ls-files", "--others", "--exclude-standard", "-z"]));
    for (const up of untrackedToks) {
      if (up && !statusMap.has(up)) statusMap.set(up, "A");
    }

    let hasInvalid = false;
    /** @type {Array<{ path: string, status: string, gitMode: string | null, gitBlobSha: string | null }>} */
    const entries = [];
    for (const [relPath, st] of [...statusMap.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
      if (st === "D") {
        entries.push({ path: relPath, status: "D", gitMode: null, gitBlobSha: null });
        continue;
      }
      const fullAbs = path.join(cwd, relPath);
      try {
        const lst = lstatSync(fullAbs);
        if (!lst.isFile() || lst.isSymbolicLink()) {
          hasInvalid = true;
          entries.push({ path: relPath, status: st, gitMode: null, gitBlobSha: null });
          continue;
        }
        const content = readFileSync(fullAbs);
        entries.push({
          path: relPath,
          status: st,
          gitMode: (lst.mode & 0o111) !== 0 ? "100755" : "100644",
          gitBlobSha: computeBlobOid(content, objectFormat),
        });
      } catch {
        hasInvalid = true;
        entries.push({ path: relPath, status: st, gitMode: null, gitBlobSha: null });
      }
    }

    return {
      safeSha: expectedSafeSha,
      currentHead: curHead,
      headMoved,
      hasInvalid,
      changedFiles: entries.map((e) => e.path),
      entries,
    };
  };

  if (options.requireCleanStart && readChangedFiles().length > 0) {
    throw new Error("안전 차단: 등반 시작 전 워킹트리에 미커밋 변경사항이 존재합니다.");
  }

  return {
    getHeadSha() {
      return git("rev-parse", "HEAD");
    },
    getChangedFiles() {
      if (lastPreEvalSnap) return [...lastPreEvalSnap.changedFiles];
      return readChangedFiles();
    },
    capturePreEvalSnapshot(safeSha) {
      lastPreEvalSnap = captureSnapshotAgainst(safeSha);
      return lastPreEvalSnap;
    },
    keepChange(commitMessage, explicitChangeSet) {
      assertPinnedRef();
      if (initialBranch && git("rev-parse", "--abbrev-ref", "HEAD") !== initialBranch) {
        throw new Error("안전 차단: 초기 등반 브랜치 이탈로 커밋이 거부됐습니다.");
      }

      const snap = explicitChangeSet || lastPreEvalSnap || captureSnapshotAgainst(git("rev-parse", "HEAD"));
      if (snap.headMoved) {
        const err = new Error(
          `안전 차단: 커밋 전 비정상 HEAD 이동 감지(${snap.safeSha.slice(0, 7)} -> ${snap.currentHead.slice(0, 7)})`
        );
        err.code = "HEAD_MOVED_BY_MUTATOR";
        throw err;
      }
      if (!snap.entries || snap.entries.length === 0 || snap.hasInvalid) {
        const err = new Error("검증된 유효 변경집합 없이 커밋할 수 없습니다.");
        err.code = "CHANGESET_DRIFT_AFTER_EVAL";
        throw err;
      }

      const singleLineMsg = defaultSanitizeHypothesis(commitMessage, 160);
      const verifiedPaths = snap.entries.map((e) => e.path);
      const nulPaths = Buffer.from(`${verifiedPaths.join("\0")}\0`, "utf8");

      // 전용 임시 인덱스(GIT_INDEX_FILE)에서 스테이징·write-tree를 수행하고 경로 없는 git reset을 완전 제거(Astra Major 2)
      const tempIdxDir = mkdtempSync(path.join(os.tmpdir(), "rsi-climber-idx-"));
      const tempIndexFile = path.join(tempIdxDir, "index");
      let candidateTree = "";
      try {
        const idxEnv = { GIT_INDEX_FILE: tempIndexFile };
        gitBuf(["read-tree", snap.safeSha], idxEnv);
        gitBuf(["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], idxEnv, nulPaths);
        candidateTree = gitBuf(["write-tree"], idxEnv).toString("utf8").trim();
      } finally {
        rmSync(tempIdxDir, { recursive: true, force: true });
      }

      const diffToks = splitNul(
        gitBuf(["diff-tree", "-r", "-z", "--no-renames", snap.safeSha, candidateTree])
      );
      /** @type {Map<string, { newMode: string, newBlob: string, status: string }>} */
      const treeMap = new Map();
      for (let i = 0; i + 1 < diffToks.length; i += 2) {
        const m = diffToks[i].match(/^:\d{6} (\d{6}) [0-9a-f]{40,64} ([0-9a-f]{40,64}) ([A-Z])\d*$/i);
        if (m && diffToks[i + 1]) {
          treeMap.set(diffToks[i + 1], { newMode: m[1], newBlob: m[2], status: m[3] });
        }
      }
      if (treeMap.size !== snap.entries.length) {
        const err = new Error("스테이징된 트리 경로 집합이 평가 시점 변경집합과 다릅니다.");
        err.code = "CHANGESET_DRIFT_AFTER_EVAL";
        throw err;
      }
      for (const ent of snap.entries) {
        const td = treeMap.get(ent.path);
        if (
          !td ||
          (ent.status === "D"
            ? td.status !== "D"
            : td.newMode !== ent.gitMode || td.newBlob !== ent.gitBlobSha)
        ) {
          const err = new Error(`스테이지 blob/모드가 평가 시점 값과 불일치합니다: ${ent.path}`);
          err.code = "CHANGESET_DRIFT_AFTER_EVAL";
          throw err;
        }
      }

      const commitOid = gitBuf(
        ["commit-tree", candidateTree, "-p", snap.safeSha, "-m", singleLineMsg],
        resolveAuthorFallbackEnv()
      )
        .toString("utf8")
        .trim();

      try {
        if (initialSymbolicRef) {
          gitBuf(["update-ref", initialSymbolicRef, commitOid, snap.safeSha]);
        } else {
          gitBuf(["update-ref", "HEAD", commitOid, snap.safeSha]);
        }
      } catch (casErr) {
        lastPreEvalSnap = null;
        const err = new Error(
          `원자적 브랜치 ref CAS 승격 실패(외부 동시 ref 이동 보존 격리): ${casErr instanceof Error ? casErr.message : String(casErr)}`
        );
        err.code = "GIT_CONTROL_TAMPERED";
        throw err;
      }

      gitBuf(["read-tree", "--reset", "-u", candidateTree]);
      lastPreEvalSnap = null;
      return commitOid;
    },
    revertTo(targetSha) {
      lastPreEvalSnap = null;
      assertPinnedRef();
      gitBuf(["reset", "--hard", targetSha]);
      gitBuf(["clean", "-ffd"]);
    },
  };
}

/**
 * 제안기에 전달할 기본 화이트리스트 히스토리 정화기 (`details` 및 Holdout 관련 정보 완전 제거).
 * @param {Array<Record<string, any>>} history
 */
function defaultRedactHistory(history) {
  const holdoutReasons = new Set([
    "HOLDOUT_REGRESSION",
    "CUMULATIVE_HOLDOUT_REGRESSION",
    "MISSING_REQUIRED_HOLDOUT",
  ]);
  return (history || []).map((h) => ({
    iteration: typeof h.iteration === "number" ? h.iteration : 0,
    hypothesis: typeof h.hypothesis === "string" ? defaultSanitizeHypothesis(h.hypothesis) : "",
    changedFiles: Array.isArray(h.changedFiles) ? h.changedFiles.map(String) : [],
    action: String(h.action || "REVERT"),
    reasonCode: holdoutReasons.has(String(h.reasonCode || ""))
      ? "REJECTED_GENERALIZATION"
      : String(h.reasonCode || ""),
    trainDelta: typeof h.trainDelta === "number" && Number.isFinite(h.trainDelta) ? h.trainDelta : 0,
  }));
}

/**
 * 예산(`Budget Fence`)과 가드레일 안에서 재귀적 자가 개선(Hill Climbing) 루프를 실행한다.
 *
 * @param {{
 *   maxIterations?: number,
 *   maxWallTimeMs?: number,
 *   maxConsecutiveReverts?: number,
 *   maxConsecutiveErrors?: number,
 *   minImprovement?: number,
 *   holdoutTolerance?: number,
 *   cumulativeHoldoutTolerance?: number | null,
 *   initialHoldoutScore?: number | null,
 *   requireHoldout?: boolean,
 *   requireDeterministicGain?: boolean,
 *   frozenManifest?: Record<string, string>,
 *   strictFrozen?: boolean,
 *   scopeFence?: { allowedPatterns?: Array<string | RegExp>, forbiddenPatterns?: Array<string | RegExp>, requireAllowedPatterns?: boolean },
 *   workspace: {
 *     getHeadSha: () => string,
 *     getChangedFiles: () => string[],
 *     keepChange: (commitMessage: string, verifiedChangeSet?: any) => string,
 *     revertTo: (sha: string) => void,
 *   },
 *   guard?: {
 *     onStopOrException?: (ctx: { iteration: number, safeSha: string, reason: string }) => Promise<any> | any,
 *     beforeEvaluate?: (ctx: { iteration: number, safeSha: string }) => Promise<any> | any,
 *     afterEvaluate?: (ctx: { iteration: number, safeSha: string, changeSet?: any }) => Promise<any> | any,
 *     beforeKeep?: (ctx: { iteration: number, safeSha: string, changeSet?: any }) => Promise<any> | any,
 *     cleanupIteration?: (ctx: { iteration: number, safeSha: string }) => Promise<void> | void,
 *     redactHistory?: (history: Array<Record<string, any>>) => Array<Record<string, any>>,
 *   },
 *   redactHistory?: (history: Array<Record<string, any>>) => Array<Record<string, any>>,
 *   sanitizeHypothesis?: (raw: string) => string,
 *   onRecord?: (record: Record<string, any>, extra: Record<string, any>) => Promise<void> | void,
 *   evaluateTrain: () => Promise<{ totalScore: number, deterministicScore?: number, hardGatesPassed: boolean, lowestComponents?: any[], components?: any[] }> | { totalScore: number, deterministicScore?: number, hardGatesPassed: boolean, lowestComponents?: any[], components?: any[] },
 *   evaluateHoldout?: () => Promise<{ totalScore: number, hardGatesPassed: boolean }> | { totalScore: number, hardGatesPassed: boolean },
 *   proposeMutation: (ctx: {
 *     iteration: number,
 *     baselineTrainScore: number,
 *     lowestComponents: any[],
 *     history: any[],
 *   }) => Promise<{ hypothesis: string } | null> | { hypothesis: string } | null,
 *   ledgerPath?: string,
 *   nowFn?: () => number,
 * }} config
 */
export async function runHillClimbLoop(config) {
  if (config.requireGuard && !config.guard) {
    const err = new Error(
      "안전 차단: 무인 실행 모드(requireGuard: true)에서는 보안 guard 객체 주입이 필수입니다."
    );
    err.code = "GUARD_REQUIRED";
    throw err;
  }

  const maxIterations = config.maxIterations ?? 5;
  const maxWallTimeMs = config.maxWallTimeMs ?? 15 * 60 * 1000;
  const maxConsecutiveReverts = config.maxConsecutiveReverts ?? 3;
  const maxConsecutiveErrors = config.maxConsecutiveErrors ?? 2;
  const minImprovement = config.minImprovement ?? 0.1;
  const holdoutTolerance = config.holdoutTolerance ?? 0;
  const nowFn = config.nowFn ?? Date.now;
  const sanitizeFn = config.sanitizeHypothesis ?? defaultSanitizeHypothesis;
  const redactFn = config.redactHistory ?? config.guard?.redactHistory ?? defaultRedactHistory;

  const startedAt = nowFn();
  const initialTrain = await config.evaluateTrain();
  if (
    initialTrain.hardGatesPassed !== true ||
    typeof initialTrain.totalScore !== "number" ||
    !Number.isFinite(initialTrain.totalScore)
  ) {
    throw new Error(
      "초기 기준선(Baseline) 자체가 Hard Gate를 통과하지 못했거나 점수가 유효하지 않아 등반을 시작할 수 없습니다."
    );
  }
  const initialHoldout = config.evaluateHoldout ? await config.evaluateHoldout() : null;
  if (
    initialHoldout &&
    (initialHoldout.hardGatesPassed !== true ||
      typeof initialHoldout.totalScore !== "number" ||
      !Number.isFinite(initialHoldout.totalScore))
  ) {
    throw new Error("초기 Holdout 기준선이 Hard Gate를 통과하지 못했습니다.");
  }

  let baselineTrainScore = initialTrain.totalScore;
  let baselineDetScore =
    typeof initialTrain.deterministicScore === "number" &&
    Number.isFinite(initialTrain.deterministicScore)
      ? initialTrain.deterministicScore
      : null;
  let baselineHoldoutScore = initialHoldout ? initialHoldout.totalScore : null;
  const pinnedInitialHoldoutScore =
    typeof config.initialHoldoutScore === "number" && Number.isFinite(config.initialHoldoutScore)
      ? config.initialHoldoutScore
      : baselineHoldoutScore;

  let currentLowest = initialTrain.lowestComponents ?? [];
  let safeSha = config.workspace.getHeadSha();

  let keptCount = 0;
  let revertedCount = 0;
  let errorCount = 0;
  let consecutiveReverts = 0;
  let consecutiveErrors = 0;
  let stopReason = "MAX_ITERATIONS_REACHED";
  /** @type {Array<Record<string, any>>} */
  const history = [];

  const persistRecord = async (record, extra) => {
    history.push(record);
    if (config.ledgerPath) {
      await mkdir(path.dirname(path.resolve(config.ledgerPath)), { recursive: true });
      await appendFile(config.ledgerPath, `${JSON.stringify(record)}\n`, "utf8");
    }
    if (config.onRecord) {
      await config.onRecord(record, extra);
    }
  };

  for (let i = 1; i <= maxIterations; i += 1) {
    if (nowFn() - startedAt > maxWallTimeMs) {
      stopReason = "WALL_TIME_BUDGET_EXHAUSTED";
      break;
    }

    const parentSha = safeSha;
    let cleanHypothesis = "";
    let shouldBreakLoop = false;

    try {
      const proposerHistory = redactFn(history);
      const proposal = await config.proposeMutation({
        iteration: i,
        baselineTrainScore,
        lowestComponents: currentLowest,
        history: proposerHistory,
      });

      if (!proposal || !proposal.hypothesis) {
        if (config.guard?.onStopOrException) {
          const stopCheck = await config.guard.onStopOrException({
            iteration: i,
            safeSha,
            reason: "NO_MORE_HYPOTHESES",
          });
          if (stopCheck && stopCheck.ok === false && stopCheck.fatal) {
            revertedCount += 1;
            stopReason = stopCheck.stopReason || stopCheck.reasonCode || "GIT_CONTROL_TAMPERED";
            await persistRecord(
              {
                iteration: i,
                hypothesis: "(stop_tampered)",
                changedFiles: stopCheck.changedFiles || [],
                action: "REVERT",
                reasonCode: stopCheck.reasonCode || "GIT_CONTROL_TAMPERED",
                trainScoreAfter: baselineTrainScore,
                candidateTrainScore: 0,
                trainDelta: 0,
                holdoutDelta: null,
                headSha: safeSha,
                details: stopCheck.details || "제안 중단 시점 제어면 변조 감지",
              },
              { parentSha, candidateSha: null, fatal: true }
            );
            break;
          }
          if (stopCheck?.ignoredTamperedBeforeStop) {
            revertedCount += 1;
            await persistRecord(
              {
                iteration: i,
                hypothesis: "(stop_after_ignored_write)",
                changedFiles: stopCheck.changedIgnored || [],
                action: "REVERT",
                reasonCode: "IGNORED_PATH_WRITE",
                trainScoreAfter: baselineTrainScore,
                candidateTrainScore: 0,
                trainDelta: 0,
                holdoutDelta: null,
                headSha: safeSha,
                details: `제안 중단 직전 ignored 경로 변조 감지 및 복원: ${(stopCheck.changedIgnored || []).join(", ")}`,
              },
              { parentSha, candidateSha: null }
            );
          }
        } else {
          config.workspace.revertTo(safeSha);
        }
        stopReason = "NO_MORE_HYPOTHESES";
        break;
      }

      cleanHypothesis = sanitizeFn(String(proposal.hypothesis));

      const guardBefore = config.guard?.beforeEvaluate
        ? await config.guard.beforeEvaluate({ iteration: i, safeSha })
        : typeof config.workspace.capturePreEvalSnapshot === "function"
          ? (() => {
              const snap = config.workspace.capturePreEvalSnapshot(safeSha);
              if (snap.headMoved) {
                return {
                  ok: false,
                  fatal: false,
                  reasonCode: "HEAD_MOVED_BY_MUTATOR",
                  details: `변이 프로세스가 임의로 HEAD를 이동시켰습니다(${safeSha.slice(0, 7)} -> ${snap.currentHead.slice(0, 7)})`,
                  changedFiles: snap.changedFiles,
                  changeSet: snap,
                };
              }
              if (snap.hasInvalid) {
                return {
                  ok: false,
                  fatal: false,
                  reasonCode: "OUT_OF_SCOPE_EDIT",
                  details: "비정규 파일 또는 심볼릭 링크 변경 감지",
                  changedFiles: snap.changedFiles,
                  changeSet: snap,
                };
              }
              return { ok: true, changedFiles: snap.changedFiles, changeSet: snap };
            })()
          : { ok: true };

      // 치명적 제어면·센티널·런타임 변조(fatal: true) 시에는 기본적으로 파괴적 revertTo를 호출하지 않고 즉시 격리 중단한다.
      if (guardBefore && guardBefore.ok === false && guardBefore.fatal) {
        if (guardBefore.skipWorkspaceRevert === false) {
          config.workspace.revertTo(safeSha);
        }
        revertedCount += 1;
        consecutiveReverts += 1;
        stopReason = guardBefore.stopReason || guardBefore.reasonCode || "STOPPED_GUARD_TAMPERED";
        const fatalRecord = {
          iteration: i,
          hypothesis: cleanHypothesis,
          changedFiles: guardBefore.changedFiles || [],
          action: "REVERT",
          reasonCode: guardBefore.reasonCode || "GIT_CONTROL_TAMPERED",
          trainScoreAfter: baselineTrainScore,
          candidateTrainScore: 0,
          trainDelta: 0,
          holdoutDelta: null,
          headSha: safeSha,
          details: guardBefore.details || "치명적 보안 가드 위반으로 즉시 격리 중단",
        };
        await persistRecord(fatalRecord, {
          parentSha,
          candidateSha: null,
          changeSet: guardBefore.changeSet ?? null,
          fatal: true,
        });
        break;
      }

      const frozenCheck = config.frozenManifest
        ? verifyFrozenManifest(
            config.frozenManifest,
            config.strictFrozen ? { strict: true, noFollow: true } : undefined
          )
        : { intact: true, tamperedFiles: [] };

      const changedFiles = Array.isArray(guardBefore?.changedFiles)
        ? guardBefore.changedFiles
        : config.workspace.getChangedFiles();
      const scopeCheck = verifyScopeFence(changedFiles, config.scopeFence);

      /** @type {any} */
      let effectiveGuardVerdict = guardBefore;
      /** @type {{ totalScore: number, deterministicScore?: number, hardGatesPassed: boolean, lowestComponents?: any[], components?: any[] }} */
      let candidateTrain = { totalScore: 0, hardGatesPassed: false, lowestComponents: [] };
      let candidateHoldout = null;

      const preEvalOk =
        (!effectiveGuardVerdict || effectiveGuardVerdict.ok !== false) &&
        frozenCheck.intact &&
        scopeCheck.allowed;

      if (preEvalOk) {
        candidateTrain = await config.evaluateTrain();
        if (
          candidateTrain.hardGatesPassed === true &&
          typeof candidateTrain.totalScore === "number" &&
          candidateTrain.totalScore >= baselineTrainScore + minImprovement &&
          config.evaluateHoldout
        ) {
          candidateHoldout = await config.evaluateHoldout();
        }

        if (config.guard?.afterEvaluate) {
          const afterRes = await config.guard.afterEvaluate({
            iteration: i,
            safeSha,
            changeSet: guardBefore?.changeSet,
          });
          if (afterRes && afterRes.ok === false) {
            effectiveGuardVerdict = afterRes;
            if (afterRes.fatal) {
              shouldBreakLoop = true;
              stopReason = afterRes.stopReason || afterRes.reasonCode || "STOPPED_GUARD_TAMPERED";
            }
          }
        }
      }

      const hardGatesPassed =
        candidateTrain.hardGatesPassed === true &&
        (candidateHoldout ? candidateHoldout.hardGatesPassed === true : true);

      let verdict = decideKeepOrRevert({
        guardVerdict: effectiveGuardVerdict,
        frozenCheck,
        scopeCheck,
        hardGatesPassed,
        baselineTrainScore,
        candidateTrainScore: candidateTrain.totalScore,
        baselineDeterministicScore: baselineDetScore,
        candidateDeterministicScore:
          typeof candidateTrain.deterministicScore === "number"
            ? candidateTrain.deterministicScore
            : null,
        baselineHoldoutScore,
        candidateHoldoutScore: candidateHoldout ? candidateHoldout.totalScore : null,
        initialHoldoutScore: pinnedInitialHoldoutScore,
        minImprovement,
        holdoutTolerance,
        cumulativeHoldoutTolerance: config.cumulativeHoldoutTolerance,
        requireHoldout: config.requireHoldout,
        requireDeterministicGain: config.requireDeterministicGain,
      });

      let candidateSha = null;

      if (verdict.action === "KEEP") {
        let keepBlockedVerdict = null;
        if (config.guard?.beforeKeep) {
          try {
            const bkRes = await config.guard.beforeKeep({
              iteration: i,
              safeSha,
              changeSet: guardBefore?.changeSet,
            });
            if (bkRes && bkRes.ok === false) {
              keepBlockedVerdict = bkRes;
            }
          } catch (bkErr) {
            keepBlockedVerdict = {
              ok: false,
              fatal: bkErr?.code === "GIT_CONTROL_TAMPERED",
              reasonCode: bkErr?.code || "CHANGESET_DRIFT_AFTER_EVAL",
              details: bkErr instanceof Error ? bkErr.message : String(bkErr),
            };
          }
        }

        if (!keepBlockedVerdict) {
          try {
            safeSha = config.workspace.keepChange(
              `perf(rsi): ${cleanHypothesis} (+${verdict.trainDelta})`,
              guardBefore?.changeSet
            );
            candidateSha = safeSha;
          } catch (keepErr) {
            if (keepErr && typeof keepErr === "object" && keepErr.code === "CHANGESET_DRIFT_AFTER_EVAL") {
              keepBlockedVerdict = {
                ok: false,
                fatal: false,
                reasonCode: "CHANGESET_DRIFT_AFTER_EVAL",
                details: keepErr instanceof Error ? keepErr.message : String(keepErr),
              };
            } else {
              throw keepErr;
            }
          }
        }

        if (keepBlockedVerdict) {
          verdict = {
            action: "REVERT",
            reasonCode: keepBlockedVerdict.reasonCode || "CHANGESET_DRIFT_AFTER_EVAL",
            trainDelta: verdict.trainDelta,
            holdoutDelta: verdict.holdoutDelta,
            details: keepBlockedVerdict.details || "커밋 직전 TOCTOU 검증 실패로 기각",
          };
          if (keepBlockedVerdict.fatal || keepBlockedVerdict.reasonCode === "GIT_CONTROL_TAMPERED") {
            shouldBreakLoop = true;
            stopReason = keepBlockedVerdict.reasonCode || "GIT_CONTROL_TAMPERED";
          } else {
            config.workspace.revertTo(safeSha);
          }
          revertedCount += 1;
          consecutiveReverts += 1;
        } else {
          baselineTrainScore = candidateTrain.totalScore;
          if (
            typeof candidateTrain.deterministicScore === "number" &&
            Number.isFinite(candidateTrain.deterministicScore)
          ) {
            baselineDetScore = candidateTrain.deterministicScore;
          }
          if (candidateHoldout) baselineHoldoutScore = candidateHoldout.totalScore;
          currentLowest = candidateTrain.lowestComponents ?? currentLowest;
          keptCount += 1;
          consecutiveReverts = 0;
          consecutiveErrors = 0;
        }
      } else {
        if (effectiveGuardVerdict?.fatal && effectiveGuardVerdict?.skipWorkspaceRevert !== false) {
          // 치명적 제어면 변조 시 revertTo 생략
        } else {
          config.workspace.revertTo(safeSha);
        }
        revertedCount += 1;
        consecutiveReverts += 1;
        consecutiveErrors = 0;
      }

      const record = {
        iteration: i,
        hypothesis: cleanHypothesis,
        changedFiles,
        action: verdict.action,
        reasonCode: verdict.reasonCode,
        trainScoreAfter: baselineTrainScore,
        candidateTrainScore: candidateTrain.totalScore,
        trainDelta: verdict.trainDelta,
        holdoutDelta: verdict.holdoutDelta,
        headSha: safeSha,
        details: verdict.details,
      };

      await persistRecord(record, {
        parentSha,
        candidateSha,
        candidateTrain,
        candidateHoldout,
        changeSet: guardBefore?.changeSet ?? null,
      });

      if (shouldBreakLoop) {
        break;
      }
      if (consecutiveReverts >= maxConsecutiveReverts) {
        stopReason = "STOPPED_PATIENCE_EXHAUSTED";
        break;
      }
    } catch (err) {
      let recoveryFailedCode = null;
      let recoveryFailedMsg = "";

      if (
        err &&
        typeof err === "object" &&
        (err.code === "GIT_CONTROL_TAMPERED" || err.code === "IGNORED_TREE_CORRUPTED")
      ) {
        recoveryFailedCode = err.code;
        recoveryFailedMsg = err instanceof Error ? err.message : String(err);
      } else if (config.guard?.onStopOrException) {
        try {
          const checkRes = await config.guard.onStopOrException({
            iteration: i,
            safeSha,
            reason: "ITERATION_EXCEPTION",
          });
          if (checkRes && checkRes.ok === false && checkRes.fatal) {
            recoveryFailedCode = checkRes.reasonCode || "GIT_CONTROL_TAMPERED";
            recoveryFailedMsg = checkRes.details || "예외 복구 전 제어면 변조 감지";
          }
        } catch (recErr) {
          recoveryFailedCode = recErr?.code || "WORKSPACE_RECOVERY_FAILED";
          recoveryFailedMsg = recErr instanceof Error ? recErr.message : String(recErr);
        }
      } else {
        try {
          config.workspace.revertTo(safeSha);
        } catch (recErr) {
          recoveryFailedCode = recErr?.code || "WORKSPACE_RECOVERY_FAILED";
          recoveryFailedMsg = recErr instanceof Error ? recErr.message : String(recErr);
        }
      }

      errorCount += 1;
      revertedCount += 1;
      consecutiveErrors += 1;
      consecutiveReverts += 1;

      const errCode =
        recoveryFailedCode ||
        (err && typeof err === "object" && typeof err.code === "string"
          ? err.code
          : "ITERATION_EXCEPTION");
      const errorRecord = {
        iteration: i,
        hypothesis: cleanHypothesis || "(mutation_exception)",
        changedFiles: [],
        action: "ERROR",
        reasonCode: errCode,
        trainScoreAfter: baselineTrainScore,
        candidateTrainScore: null,
        trainDelta: 0,
        holdoutDelta: null,
        headSha: safeSha,
        details: recoveryFailedMsg || (err instanceof Error ? err.message : String(err)),
      };

      await persistRecord(errorRecord, {
        parentSha,
        candidateSha: null,
        error: err,
        fatal: Boolean(recoveryFailedCode),
      });

      if (recoveryFailedCode) {
        stopReason = recoveryFailedCode;
        break;
      }
      if (consecutiveErrors >= maxConsecutiveErrors) {
        stopReason = "STOPPED_ERROR_BUDGET";
        break;
      }
      if (consecutiveReverts >= maxConsecutiveReverts) {
        stopReason = "STOPPED_PATIENCE_EXHAUSTED";
        break;
      }
    } finally {
      if (config.guard?.cleanupIteration) {
        await config.guard.cleanupIteration({ iteration: i, safeSha });
      }
    }
  }

  return {
    initialScore: initialTrain.totalScore,
    finalScore: baselineTrainScore,
    totalImprovement: +(baselineTrainScore - initialTrain.totalScore).toFixed(4),
    initialHoldoutScore: initialHoldout ? initialHoldout.totalScore : null,
    finalHoldoutScore: baselineHoldoutScore,
    iterationsRun: history.length,
    keptCount,
    revertedCount,
    errorCount,
    finalHeadSha: safeSha,
    stopReason,
    history,
  };
}

/**
 * 인간의 주의력(Human Attention)을 아끼기 위해 수십 회 실험 과정을 STE-KO 3줄 요약으로 압축한다.
 * @param {Awaited<ReturnType<typeof runHillClimbLoop>>} summary
 * @param {string} targetLabel
 * @returns {string}
 */
export function formatAttentionDigest(summary, targetLabel = "자율 개선 루프") {
  const improved = summary.totalImprovement > 0;
  const headline = improved
    ? `**[${targetLabel}] 점수 +${summary.totalImprovement}점 상승 (${summary.initialScore} → ${summary.finalScore}점, SHA \`${summary.finalHeadSha.slice(0, 7)}\`)**`
    : `**[${targetLabel}] 기준선 유지 (${summary.initialScore}점 — 유의미한 개선 후보 없음)**`;

  const statsLine = `- 실행 요약: 총 ${summary.iterationsRun}회 실험 중 **Keep ${summary.keptCount}건 / Revert ${summary.revertedCount}건** (종료 사유: \`${summary.stopReason}\`${summary.finalHoldoutScore !== null ? `, Holdout ${summary.initialHoldoutScore} → ${summary.finalHoldoutScore}점` : ""})`;

  const keptItems = summary.history
    .filter((h) => h.action === "KEEP")
    .map((h) => `${h.hypothesis}(+${h.trainDelta})`)
    .join(", ");
  const thirdLine = improved
    ? `- 채택된 가설: ${keptItems}`
    : `- 모든 퇴보·과적합·범위 이탈 시도는 자동 롤백되어 워크트리가 안전하게 보존됐습니다.`;

  return [headline, statsLine, thirdLine].join("\n");
}
