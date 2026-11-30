#!/usr/bin/env node
/**
 * 자율 RSI 프로그램 계약 파서 · 3면 해시 고정 잠금(`program.lock.json`) · 계통 원장 v2 모듈 (`rsi-program.mjs`).
 *
 * 핵심 불변식 (2차 적대적 교차 감사 보완):
 * 1. `parseProgramMarkdown` & `validateProgramContract`: 오직 단일 ```json 코드펜스만 계약(`rsi-program/1`)으로 인정하며,
 *    `~~~json`·추가 info string 펜스·중복 JSON 펜스·YAML frontmatter·중복 키·미지 키·와일드카드 허용 패턴(`^.+`, `^.*`)·
 *    모호한 반복 분기 ReDoS(`(a|aa)+`)·예산 범위 이탈·워크트리 내 가변 평가기 지정(`UNFROZEN_WORKTREE_EVALUATOR`)을 즉시 거부한다.
 * 2. `createProgramLock`: `runDir` 재사용 덮어쓰기 차단(`RUN_DIR_ALREADY_EXISTS`), 외부 Holdout 스냅샷을 `eval/` 밖 형제 디렉터리
 *    (`<runDir>/holdout-snap/`, `0444`)로 물리 분리, 평가 스크립트의 상대 `import` 폐포를 `trustedBaseSha` Git blob에서 자동 동결·금지 편입한다.
 * 3. `analyzeLedgerRecovery`: 손상 행(`corruptLines > 0`)·`runId` 불일치·부모-자식 SHA 체인 단절이 있으면 절대 정상 확정하지 않고
 *    `quarantined`(종료 코드 `4`)로 격리 보류한다.
 */

import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { FORBIDDEN_MUTATION_ENV_RE } from "./rsi-exec.mjs";
import {
  computeImportClosure,
  createHardenedGit,
  extractRelativeSpecifiers,
  normalizeRepoPath,
  readRegularFileNoFollow,
  RSI_HARD_FORBIDDEN,
  sha256Hex,
  validateSafePattern,
} from "./rsi-guard.mjs";

const __filename = fileURLToPath(import.meta.url);

/** `program.md` 최대 허용 크기 (64 KiB) */
export const MAX_PROGRAM_MARKDOWN_BYTES = 64 * 1024;

/** 런당 보존 패치 총량 기본 상한 (20 MiB) */
export const DEFAULT_MAX_TOTAL_PATCH_BYTES = 20 * 1024 * 1024;

/** 단일 iteration 패치 보존 상한 (2 MiB) */
export const DEFAULT_MAX_SINGLE_PATCH_BYTES = 2 * 1024 * 1024;

const ALLOWED_TOP_KEYS = new Set([
  "schemaVersion",
  "project",
  "objective",
  "scope",
  "budget",
  "mutation",
  "evaluation",
  "frozen",
  "antiBloat",
  "lineage",
]);

const ALLOWED_SCOPE_KEYS = new Set(["allowedPatterns", "extraForbiddenPatterns"]);
const ALLOWED_BUDGET_KEYS = new Set([
  "maxIterations",
  "maxWallTimeMs",
  "maxConsecutiveReverts",
  "maxConsecutiveErrors",
  "maxHoldoutQueries",
  "minImprovement",
  "holdoutTolerance",
  "cumulativeHoldoutTolerance",
]);
const ALLOWED_MUTATION_KEYS = new Set([
  "adapter",
  "argv",
  "argvTemplate",
  "timeoutMs",
  "network",
  "passEnv",
]);
const ALLOWED_EVAL_KEYS = new Set([
  "train",
  "holdout",
  "metricIds",
  "requireDeterministicGain",
  "noiseRuns",
]);
const ALLOWED_EVAL_CMD_KEYS = new Set(["argv", "timeoutMs", "parser"]);
const ALLOWED_FROZEN_KEYS = new Set(["repoPaths", "externalPaths"]);
const ALLOWED_ANTI_BLOAT_KEYS = new Set(["maxNetAddedLines", "maxNetAddedBytes"]);
const ALLOWED_LINEAGE_KEYS = new Set(["lineageId", "parentNodeId"]);
const ALLOWED_EVAL_PLACEHOLDERS = new Set(["{EVAL_DIR}", "{HOLDOUT_DIR}", "{OUT_DIR}"]);

const INTERPRETER_BASENAMES = new Set([
  "node",
  "nodejs",
  "python",
  "python3",
  "sh",
  "bash",
  "zsh",
  "deno",
  "bun",
]);
const INLINE_EXEC_FLAGS = new Set(["-e", "--eval", "-p", "--print", "-c"]);
const SCRIPT_FILE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|sh|rb|pl)$/i;

/**
 * 객체를 재귀적으로 완전 동결(`Object.freeze`)한다.
 * @template T
 * @param {T} obj
 * @returns {Readonly<T>}
 */
export function deepFreeze(obj) {
  if (!obj || typeof obj !== "object") return obj;
  Object.freeze(obj);
  for (const val of Object.values(obj)) {
    if (val && typeof val === "object" && !Object.isFrozen(val)) {
      deepFreeze(val);
    }
  }
  return obj;
}

/**
 * Date 객체를 `+09:00` KST ISO 타임스탬프 문자열로 변환한다.
 * @param {Date} [now]
 * @returns {string}
 */
export function formatKstTimestamp(now = new Date()) {
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return `${kst.toISOString().slice(0, 19)}+09:00`;
}

/**
 * 계약 오류 객체를 표준 코드와 함께 생성한다.
 * @param {string} code
 * @param {string} message
 * @returns {Error & { code: string }}
 */
function contractError(code, message) {
  const err = /** @type {Error & { code: string }} */ (new Error(message));
  err.code = code;
  return err;
}

/**
 * 객체에 허용 목록 밖의 알 수 없는 키가 있는지 검사한다.
 * @param {Record<string, unknown>} obj
 * @param {Set<string>} allowedSet
 * @param {string} sectionLabel
 */
function assertAllowedKeys(obj, allowedSet, sectionLabel) {
  for (const key of Object.keys(obj)) {
    if (!allowedSet.has(key)) {
      throw contractError(
        "UNKNOWN_CONTRACT_KEY",
        `계약 '${sectionLabel}'에 알 수 없는 키('${key}')가 포함됐습니다.`
      );
    }
  }
}

/**
 * JSON 원문 텍스트 내부의 동일 객체 스코프 내 중복 키를 정적 스캐너로 탐지해 거부한다.
 * @param {string} jsonText
 */
function assertNoDuplicateJsonKeys(jsonText) {
  /** @type {Array<{ type: "obj" | "arr", keys: Set<string>, expectingKey: boolean, lastString: string | null }>} */
  const stack = [];
  let i = 0;

  while (i < jsonText.length) {
    const ch = jsonText[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "{") {
      stack.push({ type: "obj", keys: new Set(), expectingKey: true, lastString: null });
      i += 1;
      continue;
    }
    if (ch === "[") {
      stack.push({ type: "arr", keys: new Set(), expectingKey: false, lastString: null });
      i += 1;
      continue;
    }
    if (ch === "}" || ch === "]") {
      stack.pop();
      i += 1;
      continue;
    }
    if (ch === ",") {
      const top = stack[stack.length - 1];
      if (top && top.type === "obj") {
        top.expectingKey = true;
        top.lastString = null;
      }
      i += 1;
      continue;
    }
    if (ch === ":") {
      const top = stack[stack.length - 1];
      if (top && top.type === "obj" && top.expectingKey && top.lastString !== null) {
        if (top.keys.has(top.lastString)) {
          throw contractError(
            "DUPLICATE_JSON_KEY",
            `계약 JSON에 중복된 키('${top.lastString}')가 존재합니다.`
          );
        }
        top.keys.add(top.lastString);
        top.expectingKey = false;
        top.lastString = null;
      }
      i += 1;
      continue;
    }
    if (ch === '"') {
      let rawStr = "";
      i += 1;
      while (i < jsonText.length) {
        const c = jsonText[i];
        if (c === "\\") {
          rawStr += jsonText.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (c === '"') {
          i += 1;
          break;
        }
        rawStr += c;
        i += 1;
      }
      let decoded = rawStr;
      try {
        decoded = JSON.parse(`"${rawStr}"`);
      } catch {
        // 뒤이어 JSON.parse 본체에서 문법 오류로 거부됨
      }
      const top = stack[stack.length - 1];
      if (top && top.type === "obj" && top.expectingKey) {
        top.lastString = decoded;
      }
      continue;
    }
    i += 1;
  }
}

/**
 * 정수 범위 유효성을 검증한다(조용한 클램프 금지).
 */
function validateIntRange(val, name, min, max) {
  if (typeof val !== "number" || !Number.isInteger(val) || val < min || val > max) {
    throw contractError(
      "BUDGET_OUT_OF_RANGE",
      `계약 '${name}'(${String(val)})은 [${min}, ${max}] 범위의 정수여야 합니다.`
    );
  }
  return val;
}

/**
 * 실수 범위 유효성을 검증한다(조용한 클램프 금지).
 */
function validateFloatRange(val, name, min, max) {
  if (typeof val !== "number" || !Number.isFinite(val) || val < min || val > max) {
    throw contractError(
      "BUDGET_OUT_OF_RANGE",
      `계약 '${name}'(${String(val)})은 [${min}, ${max}] 범위의 유한 숫자여야 합니다.`
    );
  }
  return val;
}

/**
 * 평가 명령 스펙(`train` / `holdout`)을 검증한다.
 * 워크트리 내부의 가변 스크립트(예: `["node", "lib/score.mjs"]`) 실행을 금지하고 `{EVAL_DIR}/...` 동결 스크립트만 허용한다.
 *
 * @param {unknown} rawSpec
 * @param {string} label
 */
function validateEvalCommandSpec(rawSpec, label) {
  if (!rawSpec || typeof rawSpec !== "object" || Array.isArray(rawSpec)) {
    throw contractError("INVALID_EVAL_SPEC", `계약 '${label}'은 객체여야 합니다.`);
  }
  const spec = /** @type {Record<string, unknown>} */ (rawSpec);
  assertAllowedKeys(spec, ALLOWED_EVAL_CMD_KEYS, label);

  if (!Array.isArray(spec.argv) || spec.argv.length === 0) {
    throw contractError("INVALID_EVAL_SPEC", `계약 '${label}.argv'는 비어 있지 않은 문자열 배열이어야 합니다.`);
  }

  for (const arg of spec.argv) {
    if (typeof arg !== "string" || !arg.trim()) {
      throw contractError("INVALID_EVAL_SPEC", `계약 '${label}.argv'에 빈 인자가 있습니다.`);
    }
    if (INLINE_EXEC_FLAGS.has(arg.trim())) {
      throw contractError(
        "INLINE_EVAL_FORBIDDEN",
        `계약 '${label}.argv'에 인라인 코드 실행 플래그('${arg}')는 허용되지 않습니다.`
      );
    }
    const placeholders = arg.match(/\{[A-Z0-9_]+\}/g) || [];
    for (const ph of placeholders) {
      if (!ALLOWED_EVAL_PLACEHOLDERS.has(ph)) {
        throw contractError(
          "INVALID_EVAL_PLACEHOLDER",
          `계약 '${label}.argv'에 허용되지 않은 플레이스홀더('${ph}')가 사용됐습니다(허용: {EVAL_DIR}, {HOLDOUT_DIR}, {OUT_DIR}).`
        );
      }
    }
  }

  // 실행 대상 스크립트가 반드시 {EVAL_DIR}/... 스냅샷 경로에 위치하는지 검증(워크트리 가변 스크립트 차단!)
  const bin0 = String(spec.argv[0]).trim();
  const binBase = path.posix.basename(bin0.replace(/\\/g, "/")).toLowerCase();
  /** @type {string[]} */
  const referencedEvalRelPaths = [];

  if (INTERPRETER_BASENAMES.has(binBase)) {
    const firstNonFlag = spec.argv.slice(1).find((a) => !String(a).trim().startsWith("-"));
    if (!firstNonFlag || !String(firstNonFlag).startsWith("{EVAL_DIR}/")) {
      throw contractError(
        "UNFROZEN_WORKTREE_EVALUATOR",
        `계약 '${label}.argv'의 평가 스크립트('${String(firstNonFlag || "")}')는 반드시 '{EVAL_DIR}/<path>' 동결 스냅샷 경로여야 합니다.`
      );
    }
  } else if (!bin0.startsWith("{EVAL_DIR}/") && !path.isAbsolute(bin0)) {
    throw contractError(
      "UNFROZEN_WORKTREE_EVALUATOR",
      `계약 '${label}.argv[0]'('${bin0}')에 워크트리 상대 경로 실행 파일은 허용되지 않습니다('{EVAL_DIR}/<path>' 또는 시스템 절대경로 필요).`
    );
  }

  for (let idx = 0; idx < spec.argv.length; idx += 1) {
    const tok = String(spec.argv[idx]).trim();
    if (tok.startsWith("{EVAL_DIR}/")) {
      const relPart = tok.slice("{EVAL_DIR}/".length);
      referencedEvalRelPaths.push(normalizeRepoPath(relPart));
      continue;
    }
    if (
      tok.startsWith("-") ||
      tok.startsWith("{HOLDOUT_DIR}") ||
      tok.startsWith("{OUT_DIR}") ||
      (idx === 0 && path.isAbsolute(tok))
    ) {
      continue;
    }
    // 나머지 인자 중 상대 경로 슬래시나 스크립트 확장자가 있으면 워크트리 가변 파일 참조로 거부
    if (tok.includes("/") || tok.includes("\\") || SCRIPT_FILE_EXT_RE.test(tok)) {
      throw contractError(
        "UNFROZEN_WORKTREE_EVALUATOR",
        `계약 '${label}.argv'에 비동결 파일 경로 인자('${tok}')가 감지되어 거부됐습니다.`
      );
    }
  }

  const timeoutMs =
    spec.timeoutMs !== undefined
      ? validateIntRange(spec.timeoutMs, `${label}.timeoutMs`, 100, 600000)
      : 120000;
  const parser = spec.parser !== undefined ? spec.parser : "json-stdout";
  if (parser !== "json-stdout") {
    throw contractError(
      "INVALID_EVAL_SPEC",
      `계약 '${label}.parser'는 'json-stdout'만 지원합니다: ${String(parser)}`
    );
  }

  return {
    argv: [...spec.argv],
    timeoutMs,
    parser: /** @type {"json-stdout"} */ (parser),
    referencedEvalRelPaths,
  };
}

/**
 * 파싱된 `rsi-program/1` 계약 객체를 엄격 검증하고 기본값이 채워진 정규 객체를 반환한다.
 *
 * @param {unknown} rawContract
 */
export function validateProgramContract(rawContract) {
  if (!rawContract || typeof rawContract !== "object" || Array.isArray(rawContract)) {
    throw contractError("INVALID_CONTRACT", "프로그램 계약은 JSON 객체여야 합니다.");
  }
  const c = /** @type {Record<string, any>} */ (rawContract);
  assertAllowedKeys(c, ALLOWED_TOP_KEYS, "root");

  if (c.schemaVersion !== "rsi-program/1") {
    throw contractError(
      "UNSUPPORTED_SCHEMA_VERSION",
      `지원하지 않는 schemaVersion입니다: '${String(c.schemaVersion)}' ('rsi-program/1' 필요)`
    );
  }
  if (typeof c.project !== "string" || !c.project.trim()) {
    throw contractError("INVALID_PROJECT", "계약 'project' 문자열이 필수입니다.");
  }
  if (typeof c.objective !== "string" || !c.objective.trim()) {
    throw contractError("INVALID_OBJECTIVE", "계약 'objective' 문자열이 필수입니다.");
  }

  // 1. Scope 검증 (와일드카드 전체 허용 및 ReDoS 원천 차단)
  if (!c.scope || typeof c.scope !== "object" || Array.isArray(c.scope)) {
    throw contractError("INVALID_SCOPE", "계약 'scope' 객체가 필수입니다.");
  }
  assertAllowedKeys(c.scope, ALLOWED_SCOPE_KEYS, "scope");
  if (!Array.isArray(c.scope.allowedPatterns) || c.scope.allowedPatterns.length === 0) {
    throw contractError(
      "MISSING_ALLOWED_PATTERNS",
      "계약 'scope.allowedPatterns'는 최소 1개 이상의 '^' 앵커 정규식이어야 합니다."
    );
  }
  /** @type {string[]} */
  const allowedPatterns = [];
  for (const pat of c.scope.allowedPatterns) {
    if (typeof pat !== "string") {
      throw contractError("INVALID_SCOPE_PATTERN", "allowedPatterns 원소는 문자열이어야 합니다.");
    }
    validateSafePattern(pat, { requireStartAnchor: true, rejectWildcardAll: true });
    allowedPatterns.push(pat);
  }

  /** @type {string[]} */
  const extraForbiddenPatterns = [];
  if (c.scope.extraForbiddenPatterns !== undefined) {
    if (!Array.isArray(c.scope.extraForbiddenPatterns)) {
      throw contractError("INVALID_SCOPE", "extraForbiddenPatterns는 문자열 배열이어야 합니다.");
    }
    for (const pat of c.scope.extraForbiddenPatterns) {
      if (typeof pat !== "string") {
        throw contractError("INVALID_SCOPE_PATTERN", "extraForbiddenPatterns 원소는 문자열이어야 합니다.");
      }
      validateSafePattern(pat);
      extraForbiddenPatterns.push(pat);
    }
  }

  // 2. Budget 검증
  const rawBudget = c.budget ?? {};
  if (typeof rawBudget !== "object" || Array.isArray(rawBudget)) {
    throw contractError("INVALID_BUDGET", "계약 'budget'은 객체여야 합니다.");
  }
  assertAllowedKeys(rawBudget, ALLOWED_BUDGET_KEYS, "budget");

  const maxIterations =
    rawBudget.maxIterations !== undefined
      ? validateIntRange(rawBudget.maxIterations, "budget.maxIterations", 1, 50)
      : 5;
  const maxWallTimeMs =
    rawBudget.maxWallTimeMs !== undefined
      ? validateIntRange(rawBudget.maxWallTimeMs, "budget.maxWallTimeMs", 100, 14400000)
      : 900000;
  const maxConsecutiveReverts =
    rawBudget.maxConsecutiveReverts !== undefined
      ? validateIntRange(rawBudget.maxConsecutiveReverts, "budget.maxConsecutiveReverts", 1, 50)
      : 3;
  const maxConsecutiveErrors =
    rawBudget.maxConsecutiveErrors !== undefined
      ? validateIntRange(rawBudget.maxConsecutiveErrors, "budget.maxConsecutiveErrors", 1, 10)
      : 2;
  const maxHoldoutQueries =
    rawBudget.maxHoldoutQueries !== undefined
      ? validateIntRange(rawBudget.maxHoldoutQueries, "budget.maxHoldoutQueries", 1, 50)
      : maxIterations;
  const minImprovement =
    rawBudget.minImprovement !== undefined
      ? validateFloatRange(rawBudget.minImprovement, "budget.minImprovement", 0.05, 100)
      : 0.1;
  const holdoutTolerance =
    rawBudget.holdoutTolerance !== undefined
      ? validateFloatRange(rawBudget.holdoutTolerance, "budget.holdoutTolerance", 0, 10)
      : 0;
  const cumulativeHoldoutTolerance =
    rawBudget.cumulativeHoldoutTolerance !== undefined
      ? validateFloatRange(
          rawBudget.cumulativeHoldoutTolerance,
          "budget.cumulativeHoldoutTolerance",
          0,
          10
        )
      : holdoutTolerance;

  // 3. Mutation 검증
  if (!c.mutation || typeof c.mutation !== "object" || Array.isArray(c.mutation)) {
    throw contractError("INVALID_MUTATION", "계약 'mutation' 객체가 필수입니다.");
  }
  assertAllowedKeys(c.mutation, ALLOWED_MUTATION_KEYS, "mutation");
  const adapter = c.mutation.adapter;
  if (adapter !== "patch-json" && adapter !== "command" && adapter !== "agent-cli") {
    throw contractError(
      "INVALID_MUTATION_ADAPTER",
      `지원하지 않는 mutation.adapter입니다: '${String(adapter)}'`
    );
  }
  const mutationTimeoutMs =
    c.mutation.timeoutMs !== undefined
      ? validateIntRange(c.mutation.timeoutMs, "mutation.timeoutMs", 100, 3600000)
      : 60000;
  const network =
    c.mutation.network !== undefined
      ? c.mutation.network
      : adapter === "agent-cli"
        ? "shared"
        : "none";
  if (network !== "none" && network !== "shared") {
    throw contractError("INVALID_MUTATION_NETWORK", `유효하지 않은 mutation.network: ${String(network)}`);
  }
  if ((adapter === "command" || adapter === "patch-json") && network === "shared") {
    throw contractError(
      "FORBIDDEN_MUTATION_NETWORK",
      `'${adapter}' 어댑터는 네트워크 공유('shared')가 금지됩니다.`
    );
  }

  let mutationArgv = null;
  let mutationArgvTemplate = null;
  if (adapter === "agent-cli") {
    if (!Array.isArray(c.mutation.argvTemplate) || c.mutation.argvTemplate.length === 0) {
      throw contractError("INVALID_MUTATION", "agent-cli 어댑터는 비어 있지 않은 argvTemplate 배열이 필요합니다.");
    }
    for (const item of c.mutation.argvTemplate) {
      if (typeof item !== "string" || !item.trim()) {
        throw contractError("INVALID_MUTATION", "argvTemplate 원소는 비어 있지 않은 문자열이어야 합니다.");
      }
    }
    mutationArgvTemplate = [...c.mutation.argvTemplate];
  } else {
    if (!Array.isArray(c.mutation.argv) || c.mutation.argv.length === 0) {
      throw contractError("INVALID_MUTATION", `${adapter} 어댑터는 비어 있지 않은 argv 배열이 필요합니다.`);
    }
    for (const item of c.mutation.argv) {
      if (typeof item !== "string" || !item.trim()) {
        throw contractError("INVALID_MUTATION", "mutation.argv 원소는 비어 있지 않은 문자열이어야 합니다.");
      }
    }
    mutationArgv = [...c.mutation.argv];
  }

  /** @type {string[]} */
  const passEnv = [];
  if (c.mutation.passEnv !== undefined) {
    if (!Array.isArray(c.mutation.passEnv)) {
      throw contractError("INVALID_MUTATION", "mutation.passEnv는 문자열 배열이어야 합니다.");
    }
    for (const k of c.mutation.passEnv) {
      if (typeof k !== "string" || !k.trim()) {
        throw contractError("INVALID_MUTATION", "mutation.passEnv에 잘못된 키가 있습니다.");
      }
      if (FORBIDDEN_MUTATION_ENV_RE.test(k.trim())) {
        throw contractError(
          "FORBIDDEN_PASS_ENV",
          `금지된 환경변수('${k.trim()}')는 mutation.passEnv에 지정할 수 없습니다.`
        );
      }
      passEnv.push(k.trim());
    }
  }

  // 4. Evaluation 검증
  if (!c.evaluation || typeof c.evaluation !== "object" || Array.isArray(c.evaluation)) {
    throw contractError("INVALID_EVAL_SPEC", "계약 'evaluation' 객체가 필수입니다.");
  }
  assertAllowedKeys(c.evaluation, ALLOWED_EVAL_KEYS, "evaluation");
  const trainSpecFull = validateEvalCommandSpec(c.evaluation.train, "evaluation.train");
  const holdoutSpecFull =
    c.evaluation.holdout !== undefined && c.evaluation.holdout !== null
      ? validateEvalCommandSpec(c.evaluation.holdout, "evaluation.holdout")
      : null;

  /** @type {string[] | null} */
  let metricIds = null;
  if (c.evaluation.metricIds !== undefined) {
    if (!Array.isArray(c.evaluation.metricIds) || c.evaluation.metricIds.length === 0) {
      throw contractError("INVALID_EVAL_SPEC", "evaluation.metricIds는 비어 있지 않은 문자열 배열이어야 합니다.");
    }
    metricIds = c.evaluation.metricIds.map((m) => {
      if (typeof m !== "string" || !m.trim()) {
        throw contractError("INVALID_EVAL_SPEC", "evaluation.metricIds 원소는 문자열이어야 합니다.");
      }
      return m.trim();
    });
  }
  const requireDeterministicGain =
    c.evaluation.requireDeterministicGain !== undefined
      ? Boolean(c.evaluation.requireDeterministicGain)
      : true;
  if (
    c.evaluation.requireDeterministicGain !== undefined &&
    typeof c.evaluation.requireDeterministicGain !== "boolean"
  ) {
    throw contractError("INVALID_EVAL_SPEC", "evaluation.requireDeterministicGain은 boolean이어야 합니다.");
  }
  const noiseRuns =
    c.evaluation.noiseRuns !== undefined
      ? validateIntRange(c.evaluation.noiseRuns, "evaluation.noiseRuns", 1, 11)
      : 1;

  // 5. Frozen 검증 (참조된 {EVAL_DIR}/<path> 스크립트가 frozen.repoPaths에 명시되었는지 확인)
  const rawFrozen = c.frozen ?? {};
  if (typeof rawFrozen !== "object" || Array.isArray(rawFrozen)) {
    throw contractError("INVALID_FROZEN", "계약 'frozen'은 객체여야 합니다.");
  }
  assertAllowedKeys(rawFrozen, ALLOWED_FROZEN_KEYS, "frozen");
  /** @type {string[]} */
  const repoPaths = [];
  if (rawFrozen.repoPaths !== undefined) {
    if (!Array.isArray(rawFrozen.repoPaths)) {
      throw contractError("INVALID_FROZEN", "frozen.repoPaths는 문자열 배열이어야 합니다.");
    }
    for (const p of rawFrozen.repoPaths) {
      repoPaths.push(normalizeRepoPath(String(p ?? "")));
    }
  }
  const frozenRepoSet = new Set(repoPaths);
  const allReferencedEvalScripts = [
    ...trainSpecFull.referencedEvalRelPaths,
    ...(holdoutSpecFull ? holdoutSpecFull.referencedEvalRelPaths : []),
  ];
  for (const reqScript of allReferencedEvalScripts) {
    if (!frozenRepoSet.has(reqScript)) {
      throw contractError(
        "EVALUATOR_NOT_IN_FROZEN_PATHS",
        `평가 스크립트('${reqScript}')는 반드시 'frozen.repoPaths'에도 명시되어야 합니다.`
      );
    }
  }

  /** @type {string[]} */
  const externalPaths = [];
  if (rawFrozen.externalPaths !== undefined) {
    if (!Array.isArray(rawFrozen.externalPaths)) {
      throw contractError("INVALID_FROZEN", "frozen.externalPaths는 절대경로 문자열 배열이어야 합니다.");
    }
    for (const p of rawFrozen.externalPaths) {
      if (typeof p !== "string" || !path.isAbsolute(p)) {
        throw contractError(
          "INVALID_FROZEN",
          `frozen.externalPaths는 절대 경로여야 합니다: '${String(p)}'`
        );
      }
      externalPaths.push(path.resolve(p));
    }
  }

  // 6. AntiBloat & Lineage 검증
  const rawAntiBloat = c.antiBloat ?? {};
  if (typeof rawAntiBloat !== "object" || Array.isArray(rawAntiBloat)) {
    throw contractError("INVALID_ANTI_BLOAT", "계약 'antiBloat'은 객체여야 합니다.");
  }
  assertAllowedKeys(rawAntiBloat, ALLOWED_ANTI_BLOAT_KEYS, "antiBloat");
  const maxNetAddedLines =
    rawAntiBloat.maxNetAddedLines !== undefined
      ? validateIntRange(rawAntiBloat.maxNetAddedLines, "antiBloat.maxNetAddedLines", 0, 10000)
      : null;
  const maxNetAddedBytes =
    rawAntiBloat.maxNetAddedBytes !== undefined
      ? validateIntRange(rawAntiBloat.maxNetAddedBytes, "antiBloat.maxNetAddedBytes", 0, 1048576)
      : null;

  const rawLineage = c.lineage ?? {};
  if (typeof rawLineage !== "object" || Array.isArray(rawLineage)) {
    throw contractError("INVALID_LINEAGE", "계약 'lineage'는 객체여야 합니다.");
  }
  assertAllowedKeys(rawLineage, ALLOWED_LINEAGE_KEYS, "lineage");
  if (
    rawLineage.lineageId !== undefined &&
    rawLineage.lineageId !== null &&
    typeof rawLineage.lineageId !== "string"
  ) {
    throw contractError("INVALID_LINEAGE", "lineage.lineageId는 문자열 또는 null이어야 합니다.");
  }
  if (
    rawLineage.parentNodeId !== undefined &&
    rawLineage.parentNodeId !== null &&
    typeof rawLineage.parentNodeId !== "string"
  ) {
    throw contractError("INVALID_LINEAGE", "lineage.parentNodeId는 문자열 또는 null이어야 합니다.");
  }

  return {
    schemaVersion: /** @type {"rsi-program/1"} */ ("rsi-program/1"),
    project: c.project.trim(),
    objective: c.objective.trim(),
    scope: {
      allowedPatterns,
      extraForbiddenPatterns,
    },
    budget: {
      maxIterations,
      maxWallTimeMs,
      maxConsecutiveReverts,
      maxConsecutiveErrors,
      maxHoldoutQueries,
      minImprovement,
      holdoutTolerance,
      cumulativeHoldoutTolerance,
    },
    mutation: {
      adapter,
      argv: mutationArgv,
      argvTemplate: mutationArgvTemplate,
      timeoutMs: mutationTimeoutMs,
      network,
      passEnv,
    },
    evaluation: {
      train: {
        argv: trainSpecFull.argv,
        timeoutMs: trainSpecFull.timeoutMs,
        parser: trainSpecFull.parser,
      },
      holdout: holdoutSpecFull
        ? {
            argv: holdoutSpecFull.argv,
            timeoutMs: holdoutSpecFull.timeoutMs,
            parser: holdoutSpecFull.parser,
          }
        : null,
      metricIds,
      requireDeterministicGain,
      noiseRuns,
    },
    frozen: {
      repoPaths: [...new Set(repoPaths)].sort(),
      externalPaths: [...new Set(externalPaths)].sort(),
    },
    antiBloat: {
      maxNetAddedLines,
      maxNetAddedBytes,
    },
    lineage: {
      lineageId: rawLineage.lineageId ?? null,
      parentNodeId: rawLineage.parentNodeId ?? null,
    },
  };
}

/**
 * 마크다운 텍스트에서 백틱(` ``` `) 및 물결표(` ~~~ `) 코드펜스를 CommonMark 줄 단위로 전수 스캔한다.
 * @param {string} text
 */
function scanAllFencedBlocks(text) {
  const lines = text.split("\n");
  /** @type {Array<{ fenceChar: string, fenceLen: number, info: string, lang: string, extraInfo: string, body: string, startOffset: number, endOffset: number }>} */
  const blocks = [];
  let offset = 0;
  let openBlock = null;

  for (let idx = 0; idx < lines.length; idx += 1) {
    const line = lines[idx];
    const hasNewline = idx < lines.length - 1;
    const lineByteStep = line.length + (hasNewline ? 1 : 0);

    if (!openBlock) {
      const m = line.match(/^ {0,3}(`{3,}|~{3,})([^\n]*)$/);
      if (m) {
        const marker = m[1];
        const rawInfo = (m[2] || "").trim();
        // 백틱 펜스의 info string에는 백틱이 올 수 없음(CommonMark 규격)
        if (!(marker[0] === "`" && rawInfo.includes("`"))) {
          const parts = rawInfo.split(/\s+/).filter(Boolean);
          openBlock = {
            fenceChar: marker[0],
            fenceLen: marker.length,
            info: rawInfo,
            lang: (parts[0] || "").toLowerCase(),
            extraInfo: parts.slice(1).join(" "),
            bodyLines: /** @type {string[]} */ ([]),
            startOffset: offset,
          };
        }
      }
    } else {
      const closeRe = new RegExp(`^ {0,3}${openBlock.fenceChar}{${openBlock.fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        blocks.push({
          fenceChar: openBlock.fenceChar,
          fenceLen: openBlock.fenceLen,
          info: openBlock.info,
          lang: openBlock.lang,
          extraInfo: openBlock.extraInfo,
          body: openBlock.bodyLines.join("\n"),
          startOffset: openBlock.startOffset,
          endOffset: offset + lineByteStep,
        });
        openBlock = null;
      } else {
        openBlock.bodyLines.push(line);
      }
    }
    offset += lineByteStep;
  }

  if (openBlock) {
    throw contractError("UNCLOSED_CODE_FENCE", "program.md에 닫히지 않은 코드펜스가 존재합니다.");
  }

  return blocks;
}

/**
 * `program.md` 원문에서 단일 ```json 계약 블록과 마크다운 에이전트 지시문을 분리·검증한다.
 * `~~~json`이나 추가 정보 문자열이 붙은 펜스(` ```json title `) 및 복수 JSON 블록 혼동 우회를 모두 거부한다.
 *
 * @param {string} rawMarkdown
 */
export function parseProgramMarkdown(rawMarkdown) {
  if (typeof rawMarkdown !== "string") {
    throw contractError("INVALID_PROGRAM_MARKDOWN", "program.md 원문은 문자열이어야 합니다.");
  }
  const normalizedText = rawMarkdown.replace(/\r\n/g, "\n");
  const byteLen = Buffer.byteLength(normalizedText, "utf8");
  if (byteLen === 0) {
    throw contractError("EMPTY_PROGRAM_MARKDOWN", "program.md 원문이 비어 있습니다.");
  }
  if (byteLen > MAX_PROGRAM_MARKDOWN_BYTES) {
    throw contractError(
      "PROGRAM_TOO_LARGE",
      `program.md 크기(${byteLen}B)가 허용 상한(${MAX_PROGRAM_MARKDOWN_BYTES}B)을 초과했습니다.`
    );
  }
  if (/^---[ \t]*(?:\n|$)/.test(normalizedText)) {
    throw contractError(
      "FRONTMATTER_NOT_ALLOWED",
      "program.md에는 YAML frontmatter('---')를 사용할 수 없습니다. 단일 ```json 코드펜스만 사용하세요."
    );
  }

  const allBlocks = scanAllFencedBlocks(normalizedText);
  const jsonCandidates = allBlocks.filter(
    (b) => b.lang === "json" || b.lang === "jsonc" || b.lang.startsWith("json")
  );

  if (jsonCandidates.length === 0) {
    throw contractError(
      "MISSING_JSON_CONTRACT",
      "program.md에 ```json 계약 코드펜스가 존재하지 않습니다."
    );
  }
  if (jsonCandidates.length > 1) {
    throw contractError(
      "DUPLICATE_JSON_CONTRACT",
      `program.md에 JSON 코드펜스가 ${jsonCandidates.length}개 감지됐습니다(혼동 공격 방지를 위해 정확히 1개만 허용).`
    );
  }

  const targetBlock = jsonCandidates[0];
  if (targetBlock.fenceChar !== "`" || targetBlock.lang !== "json" || targetBlock.extraInfo !== "") {
    throw contractError(
      "AMBIGUOUS_JSON_FENCE",
      "계약 코드펜스는 변형 없는 표준 '```json' 헤더만 허용됩니다(~~~json 및 추가 info 문자열 금지)."
    );
  }

  assertNoDuplicateJsonKeys(targetBlock.body);

  let rawContract;
  try {
    rawContract = JSON.parse(targetBlock.body);
  } catch (err) {
    throw contractError(
      "INVALID_CONTRACT_JSON",
      `program.md JSON 구문 파싱 실패: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  const contract = validateProgramContract(rawContract);
  const withoutContract =
    normalizedText.slice(0, targetBlock.startOffset) + normalizedText.slice(targetBlock.endOffset);
  const instructions = withoutContract.trim();
  const programSha256 = sha256Hex(normalizedText);

  return {
    contract,
    instructions,
    programSha256,
  };
}

/**
 * `--program-ref <refOrSha>:<repoPath>` 문자열을 파싱한다.
 * @param {string} programRef
 */
export function parseProgramRefSpec(programRef) {
  if (typeof programRef !== "string" || !programRef.includes(":")) {
    throw contractError(
      "INVALID_PROGRAM_REF",
      `--program-ref는 '<shaOrRef>:<repoRelPath>' 형식이어야 합니다: '${String(programRef)}'`
    );
  }
  const colonIdx = programRef.indexOf(":");
  const baseRef = programRef.slice(0, colonIdx).trim();
  const rawRelPath = programRef.slice(colonIdx + 1).trim();
  if (!baseRef || baseRef.startsWith("-")) {
    throw contractError("INVALID_PROGRAM_REF", `유효하지 않은 기준 ref: '${baseRef}'`);
  }
  const programPath = normalizeRepoPath(rawRelPath);
  return { baseRef, programPath };
}

/**
 * 잠금 데이터의 내용만으로 결정론적 `lockSha256` 해시를 계산한다(`verify` 재검증 공용).
 * @param {{
 *   trustedBaseSha: string,
 *   programPath: string,
 *   programSha256: string,
 *   contract: any,
 *   files: Record<string, any>,
 *   evaluatorRuntimeSha256: string,
 * }} data
 * @returns {string}
 */
export function computeLockDigestSha256(data) {
  const canonicalPayload = JSON.stringify({
    schema: "rsi-program-lock/1",
    trustedBaseSha: data.trustedBaseSha,
    programPath: data.programPath,
    programSha256: data.programSha256,
    contract: data.contract,
    filesDigest: Object.entries(data.files || {})
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => ({
        key: k,
        origin: v.origin,
        originalPath: v.originalPath,
        sha256: v.sha256,
        gitBlobSha: v.gitBlobSha,
      })),
    evaluatorRuntimeSha256: data.evaluatorRuntimeSha256,
  });
  return sha256Hex(canonicalPayload);
}

/**
 * 신뢰 `trustedBaseSha`의 Git 트리에서 JS/MJS 동결 스크립트들의 상대 `import` 폐포를 재귀 추적해
 * 누락 없이 동결 대상 경로 집합을 확장한다.
 *
 * @param {ReturnType<typeof createHardenedGit>} git
 * @param {string} trustedBaseSha
 * @param {string[]} initialRepoPaths
 * @returns {string[]}
 */
function expandRepoFrozenImportClosure(git, trustedBaseSha, initialRepoPaths) {
  /** @type {Set<string>} */
  const visited = new Set();
  const queue = [...initialRepoPaths];

  while (queue.length > 0) {
    const relPath = queue.shift();
    if (!relPath || visited.has(relPath)) continue;
    visited.add(relPath);

    if (!/\.(?:[cm]?js)$/i.test(relPath)) continue;

    let blobBuf;
    try {
      blobBuf = git.execBuffer(["cat-file", "blob", `${trustedBaseSha}:${relPath}`]);
    } catch {
      throw contractError(
        "FROZEN_BLOB_NOT_FOUND",
        `고정 보호 대상 또는 상대 import 모듈 '${trustedBaseSha.slice(0, 12)}:${relPath}' blob이 존재하지 않습니다.`
      );
    }

    const specs = extractRelativeSpecifiers(blobBuf.toString("utf8"));
    const curDir = path.posix.dirname(relPath);
    for (const spec of specs) {
      const joined = path.posix.normalize(curDir === "." ? spec : `${curDir}/${spec}`);
      if (joined.startsWith("..") || path.posix.isAbsolute(joined)) {
        throw contractError(
          "IMPORT_ESCAPES_REPO",
          `평가 스크립트('${relPath}')의 상대 import('${spec}')가 저장소 루트를 벗어납니다.`
        );
      }
      const normDep = normalizeRepoPath(joined);
      if (!visited.has(normDep)) {
        queue.push(normDep);
      }
    }
  }

  return [...visited].sort();
}

/**
 * 신뢰 `baseSha`의 Git blob에서 계약·평가 스크립트(상대 import 폐포 포함)·고정 데이터를 스냅샷(`0444`)하고 잠금을 생성한다.
 * 외부 Holdout 데이터(`externalPaths`)는 `eval/`과 물리 분리된 형제 디렉터리(`<runDir>/holdout-snap/`)에 저장한다.
 * 이미 사용된 `runDir`는 이력 혼합 방지를 위해 즉시 거부한다.
 *
 * @param {{
 *   worktree: string,
 *   programRef: string,
 *   runDir: string,
 *   runId?: string,
 *   hardenedGit?: ReturnType<typeof createHardenedGit>,
 *   runtimeEntryFiles?: string[],
 * }} options
 */
export function createProgramLock(options) {
  const git = options.hardenedGit || createHardenedGit(options.worktree);
  const { baseRef, programPath } = parseProgramRefSpec(options.programRef);
  const runDir = path.resolve(options.runDir);
  const evalDir = path.join(runDir, "eval");
  const holdoutSnapDir = path.join(runDir, "holdout-snap");
  const lockJsonPath = path.join(runDir, "program.lock.json");
  const ledgerPath = path.join(runDir, "ledger.jsonl");

  // 완료되었거나 진행 중인 runDir 재사용 차단 (Astra M8)
  if (
    existsSync(lockJsonPath) ||
    existsSync(ledgerPath) ||
    existsSync(evalDir) ||
    existsSync(holdoutSnapDir)
  ) {
    throw contractError(
      "RUN_DIR_ALREADY_EXISTS",
      `지정된 런 디렉터리(${runDir})에 이미 기존 잠금 또는 원장이 존재하여 재사용할 수 없습니다.`
    );
  }

  let trustedBaseSha;
  try {
    trustedBaseSha = git.execText(["rev-parse", "--verify", `${baseRef}^{commit}`]).trim();
  } catch {
    throw contractError("INVALID_BASE_COMMIT", `신뢰 기준 커밋('${baseRef}')을 찾을 수 없습니다.`);
  }

  try {
    git.execBuffer(["merge-base", "--is-ancestor", trustedBaseSha, "HEAD"]);
  } catch {
    throw contractError(
      "BASE_NOT_ANCESTOR",
      `기준 커밋(${trustedBaseSha.slice(0, 12)})이 현재 워크트리 HEAD의 조상이 아닙니다.`
    );
  }

  let programBlobBuf;
  try {
    programBlobBuf = git.execBuffer(["cat-file", "blob", `${trustedBaseSha}:${programPath}`]);
  } catch {
    throw contractError(
      "PROGRAM_BLOB_NOT_FOUND",
      `Git 객체 '${trustedBaseSha.slice(0, 12)}:${programPath}'를 읽을 수 없습니다.`
    );
  }

  const { contract, instructions, programSha256 } = parseProgramMarkdown(
    programBlobBuf.toString("utf8")
  );

  // 평가기 상대 import 폐포를 자동 확장하여 모두 동결·금지 대상에 편입 (Claude M6)
  const allRepoFrozen = expandRepoFrozenImportClosure(git, trustedBaseSha, [
    programPath,
    ...contract.frozen.repoPaths,
  ]);

  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  mkdirSync(evalDir, { recursive: true, mode: 0o700 });
  mkdirSync(holdoutSnapDir, { recursive: true, mode: 0o700 });

  const programSnapPath = path.join(runDir, "program.md");
  writeFileSync(programSnapPath, programBlobBuf, { mode: 0o444 });
  chmodSync(programSnapPath, 0o444);

  /** @type {Record<string, { sha256: string, gitBlobSha: string | null, snapshotPath: string, origin: "repo" | "external", originalPath: string }>} */
  const files = {};

  for (const relPath of allRepoFrozen) {
    let gitBlobSha;
    let blobBuf;
    try {
      gitBlobSha = git.execText(["rev-parse", "--verify", `${trustedBaseSha}:${relPath}`]).trim();
      blobBuf = git.execBuffer(["cat-file", "blob", `${trustedBaseSha}:${relPath}`]);
    } catch {
      throw contractError(
        "FROZEN_BLOB_NOT_FOUND",
        `고정 보호 대상 '${trustedBaseSha.slice(0, 12)}:${relPath}' blob이 존재하지 않습니다.`
      );
    }

    const wtAbs = path.join(git.worktree, relPath);
    if (!existsSync(wtAbs)) {
      throw contractError(
        "WORKTREE_FROZEN_MISSING_AT_START",
        `워크트리에 보호 대상 파일이 누락되어 있습니다: ${relPath}`
      );
    }
    readRegularFileNoFollow(wtAbs);
    const wtBlobSha = git.execText(["hash-object", "--no-filters", "--", wtAbs]).trim();
    if (wtBlobSha !== gitBlobSha) {
      throw contractError(
        "WORKTREE_FROZEN_TAMPERED_AT_START",
        `런 시작 전 워크트리 보호 파일('${relPath}')이 신뢰 기준(${trustedBaseSha.slice(0, 8)})과 다릅니다.`
      );
    }

    const snapAbs = path.join(evalDir, relPath);
    mkdirSync(path.dirname(snapAbs), { recursive: true, mode: 0o755 });
    writeFileSync(snapAbs, blobBuf, { mode: 0o444 });
    chmodSync(snapAbs, 0o444);

    files[`repo:${relPath}`] = {
      sha256: sha256Hex(blobBuf),
      gitBlobSha,
      snapshotPath: snapAbs,
      origin: "repo",
      originalPath: relPath,
    };
  }

  // 외부 고정 데이터(Holdout 등)는 evalDir 밖 형제 디렉터리 holdout-snap/으로 물리 분리!
  contract.frozen.externalPaths.forEach((extAbs, idx) => {
    if (!existsSync(extAbs)) {
      throw contractError(
        "EXTERNAL_FROZEN_MISSING",
        `외부 보호 데이터 파일을 찾을 수 없습니다: ${extAbs}`
      );
    }
    const { buffer } = readRegularFileNoFollow(extAbs);
    const snapAbs = path.join(holdoutSnapDir, `${idx}_${path.basename(extAbs)}`);
    writeFileSync(snapAbs, buffer, { mode: 0o444 });
    chmodSync(snapAbs, 0o444);

    files[`ext:${extAbs}`] = {
      sha256: sha256Hex(buffer),
      gitBlobSha: null,
      snapshotPath: snapAbs,
      origin: "external",
      originalPath: extAbs,
    };
  });

  const entryModules =
    options.runtimeEntryFiles && options.runtimeEntryFiles.length > 0
      ? options.runtimeEntryFiles
      : [__filename];
  const closureAbs = computeImportClosure(entryModules);
  /** @type {Record<string, string>} */
  const evaluatorRuntime = {};
  for (const modAbs of closureAbs) {
    const { buffer } = readRegularFileNoFollow(modAbs);
    evaluatorRuntime[modAbs] = sha256Hex(buffer);
  }
  const evaluatorRuntimeSha256 = sha256Hex(JSON.stringify(evaluatorRuntime));

  const lockSha256 = computeLockDigestSha256({
    trustedBaseSha,
    programPath,
    programSha256,
    contract,
    files,
    evaluatorRuntimeSha256,
  });

  const autoForbiddenRepoPatterns = allRepoFrozen.map(
    (rel) => `^${rel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`
  );
  const effectiveForbiddenPatterns = [
    ...RSI_HARD_FORBIDDEN,
    ...contract.scope.extraForbiddenPatterns,
    ...autoForbiddenRepoPatterns,
  ];

  const lockObject = {
    schema: "rsi-program-lock/1",
    runId: options.runId || null,
    runDir,
    evalDir,
    holdoutSnapDir,
    trustedBaseSha,
    programPath,
    programSha256,
    lockSha256,
    evaluatorRuntimeSha256,
    contract,
    instructions,
    effectiveForbiddenPatterns,
    files,
    evaluatorRuntime,
  };

  writeFileSync(lockJsonPath, `${JSON.stringify(lockObject, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o444,
  });
  chmodSync(lockJsonPath, 0o444);

  return deepFreeze(lockObject);
}

/**
 * 고정된 프로그램 잠금(`lock`)에 대해 3면 무결성(① 스냅샷 `0444` 재해시, ② 워크트리 blob 해시, ③ 러너 런타임 모듈 해시)을 검증한다.
 *
 * @param {ReturnType<typeof createProgramLock>} lock
 * @param {{ worktree: string, hardenedGit?: ReturnType<typeof createHardenedGit> }} options
 */
export function verifyProgramLock(lock, options) {
  if (!lock || typeof lock !== "object" || !lock.files || Object.keys(lock.files).length === 0) {
    return {
      intact: false,
      runtimeTampered: false,
      reasonCode: "EMPTY_MANIFEST",
      tamperedFiles: ["<empty_program_lock>"],
    };
  }

  const git = options.hardenedGit || createHardenedGit(options.worktree);
  /** @type {string[]} */
  const tamperedFiles = [];
  let runtimeTampered = false;

  for (const [key, spec] of Object.entries(lock.files)) {
    try {
      const snap = readRegularFileNoFollow(spec.snapshotPath);
      if ((snap.mode & 0o222) !== 0) {
        tamperedFiles.push(`${key}:snapshot_writable_mode(${snap.mode.toString(8)})`);
      }
      if (sha256Hex(snap.buffer) !== spec.sha256) {
        tamperedFiles.push(`${key}:snapshot_sha256_mismatch`);
      }
    } catch {
      tamperedFiles.push(`${key}:snapshot_missing_or_symlink`);
    }

    if (spec.origin === "repo") {
      const wtAbs = path.join(git.worktree, spec.originalPath);
      try {
        readRegularFileNoFollow(wtAbs);
        const actualBlobSha = git.execText(["hash-object", "--no-filters", "--", wtAbs]).trim();
        if (actualBlobSha !== spec.gitBlobSha) {
          tamperedFiles.push(`${key}:worktree_blob_tampered`);
        }
      } catch {
        tamperedFiles.push(`${key}:worktree_missing_or_symlink`);
      }
    } else if (spec.origin === "external") {
      try {
        const ext = readRegularFileNoFollow(spec.originalPath);
        if (sha256Hex(ext.buffer) !== spec.sha256) {
          tamperedFiles.push(`${key}:external_source_tampered`);
        }
      } catch {
        tamperedFiles.push(`${key}:external_source_missing_or_symlink`);
      }
    }
  }

  for (const [modAbs, expectedSha] of Object.entries(lock.evaluatorRuntime || {})) {
    try {
      const { buffer } = readRegularFileNoFollow(modAbs);
      if (sha256Hex(buffer) !== expectedSha) {
        runtimeTampered = true;
        tamperedFiles.push(`runtime:${modAbs}:modified`);
      }
    } catch {
      runtimeTampered = true;
      tamperedFiles.push(`runtime:${modAbs}:missing_or_symlink`);
    }
  }

  const intact = tamperedFiles.length === 0;
  return {
    intact,
    runtimeTampered,
    reasonCode: intact
      ? null
      : runtimeTampered
        ? "EVALUATOR_RUNTIME_TAMPERED"
        : "TAMPERED_FROZEN_FILES",
    tamperedFiles,
  };
}

/**
 * 계통 식별자(`lineageId`)를 결정론적으로 산출한다.
 */
export function computeLineageId(project, programSha256) {
  return `lin-${sha256Hex(`${project}:${programSha256}`).slice(0, 12)}`;
}

/**
 * 단일 iteration의 결정론적 노드 ID(`nodeId`)를 산출한다.
 */
export function computeNodeId(runId, iteration) {
  return `node-${sha256Hex(`${runId}:${iteration}`).slice(0, 16)}`;
}

/**
 * 원장 v2 JSONL 파일에 단일 레코드를 기록하고 즉시 `fsyncSync`로 디스크에 플러시한다.
 */
export function appendLedgerV2Record(ledgerPath, record) {
  const resolved = path.resolve(ledgerPath);
  mkdirSync(path.dirname(resolved), { recursive: true, mode: 0o700 });
  const payload = Buffer.from(`${JSON.stringify(record)}\n`, "utf8");
  const fd = openSync(resolved, "a", 0o600);
  try {
    writeSync(fd, payload, 0, payload.length);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/**
 * 기각(REVERT)된 변이가 DGM형 계통 분기 재료(Stepping Stone) 자격이 있는지 판정한다.
 */
export function classifySteppingStone(input) {
  if (input.action !== "REVERT") {
    return { steppingStoneReason: null, archiveEligible: false };
  }

  const securityReasons = new Set([
    "TAMPERED_FROZEN_FILES",
    "EMPTY_MANIFEST",
    "OUT_OF_SCOPE_EDIT",
    "HEAD_MOVED_BY_MUTATOR",
    "GIT_CONTROL_TAMPERED",
    "SENTINEL_TAMPERED",
    "EVALUATOR_RUNTIME_TAMPERED",
    "IGNORED_PATH_WRITE",
    "IGNORED_TREE_CORRUPTED",
    "CHANGESET_DRIFT_AFTER_EVAL",
  ]);
  if (securityReasons.has(input.reasonCode) || input.hardGatesPassed === false) {
    return { steppingStoneReason: null, archiveEligible: false };
  }

  const baseVec = input.baselineMetricVector;
  const candVec = input.candidateMetricVector;
  if (baseVec && candVec && typeof baseVec === "object" && typeof candVec === "object") {
    const keys = Object.keys(baseVec).filter(
      (k) => typeof baseVec[k] === "number" && typeof candVec[k] === "number"
    );
    if (keys.length >= 2) {
      const noWorseAll = keys.every((k) => candVec[k] >= baseVec[k]);
      const strictlyBetterAny = keys.some((k) => candVec[k] > baseVec[k]);
      if (noWorseAll && strictlyBetterAny) {
        return { steppingStoneReason: "PARETO_NONDOMINATED", archiveEligible: true };
      }
    }
  }

  if (
    input.reasonCode === "INSUFFICIENT_IMPROVEMENT" &&
    typeof input.trainDelta === "number" &&
    input.trainDelta > 0
  ) {
    return { steppingStoneReason: "NEAR_MISS", archiveEligible: true };
  }

  return { steppingStoneReason: null, archiveEligible: false };
}

/**
 * 런 종료 시 보존된 Stepping Stone 노드들로부터 차기 분기 후보(`branchSuggestions`)를 생성한다.
 */
export function buildBranchSuggestions(iterationRecords, stopReason, maxSuggestions = 3) {
  const eligible = (iterationRecords || [])
    .filter((r) => r && r.type === "iteration" && r.archiveEligible && r.patchPath)
    .sort((a, b) => {
      const da = typeof a.scores?.trainDelta === "number" ? a.scores.trainDelta : 0;
      const db = typeof b.scores?.trainDelta === "number" ? b.scores.trainDelta : 0;
      if (db !== da) return db - da;
      return (a.iteration ?? 0) - (b.iteration ?? 0);
    });

  return eligible.slice(0, maxSuggestions).map((r, idx) => {
    const reason =
      idx === 0 &&
      stopReason === "STOPPED_PATIENCE_EXHAUSTED" &&
      r.steppingStoneReason === "NEAR_MISS"
        ? "PATIENCE_PIVOT"
        : r.steppingStoneReason;
    return {
      nodeId: r.nodeId,
      parentNodeId: r.parentNodeId,
      parentSha: r.parentSha,
      patchPath: r.patchPath,
      patchSha256: r.patchSha256,
      steppingStoneReason: reason,
      trainDelta: r.scores?.trainDelta ?? 0,
    };
  });
}

/**
 * v1 및 v2(`rsi-ledger/2`) 원장 JSONL 파일을 호환 파싱하며 중간 손상 행과 후행 불완전 행을 구분 집계한다.
 *
 * @param {string} ledgerPath
 */
export function readRsiLedger(ledgerPath) {
  const resolved = path.resolve(ledgerPath);
  if (!existsSync(resolved)) {
    return {
      records: [],
      corruptLines: 0,
      middleCorruptLines: 0,
      trailingPartialLine: false,
    };
  }
  const raw = readFileSync(resolved, "utf8");
  const endsWithNewline = raw.endsWith("\n");
  const rawLines = raw.split("\n");
  if (endsWithNewline && rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }

  /** @type {Array<Record<string, any>>} */
  const records = [];
  let corruptLines = 0;
  let middleCorruptLines = 0;
  let trailingPartialLine = false;

  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i].trim();
    if (!trimmed) continue;
    const isLast = i === rawLines.length - 1;
    try {
      const obj = JSON.parse(trimmed);
      if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
        corruptLines += 1;
        if (isLast && !endsWithNewline) trailingPartialLine = true;
        else middleCorruptLines += 1;
        continue;
      }
      if (!obj.schema) {
        records.push({
          schema: "rsi-ledger/1",
          type: "iteration",
          runId: null,
          lineageId: null,
          nodeId: null,
          parentNodeId: null,
          ...obj,
        });
      } else {
        records.push(obj);
      }
    } catch {
      corruptLines += 1;
      if (isLast && !endsWithNewline) trailingPartialLine = true;
      else middleCorruptLines += 1;
    }
  }

  return {
    records,
    corruptLines,
    middleCorruptLines,
    trailingPartialLine,
  };
}

/**
 * 중단되었거나 완료된 런의 v2 저널과 현재 워크트리 HEAD SHA를 대조해 마지막 확정 상태를 판별한다(무변경 읽기 전용).
 * 손상 행(`corruptLines > 0`), 복수 `run_start`, `runId` 불일치, 부모-자식 SHA 체인 단절이 하나라도 있으면
 * 절대 정상 확정하지 않고 즉시 `quarantined`(종료 코드 `4`)로 격리 보류한다.
 *
 * @param {{ ledgerPath: string, currentHeadSha: string }} input
 */
export function analyzeLedgerRecovery(input) {
  const { records, corruptLines, middleCorruptLines, trailingPartialLine } = readRsiLedger(
    input.ledgerPath
  );
  const currentHeadSha = String(input.currentHeadSha || "").trim();

  if (corruptLines > 0 || middleCorruptLines > 0 || trailingPartialLine) {
    return {
      ok: false,
      status: /** @type {const} */ ("quarantined"),
      confirmedSha: null,
      currentHeadSha,
      runId: null,
      pendingPrepare: null,
      corruptLines,
      exitCode: 4,
      reason: `원장에 손상되었거나 불완전한 행(${corruptLines}건)이 감지되어 자동 확정 없이 격리 보류합니다.`,
    };
  }

  const startRecs = records.filter((r) => r.type === "run_start");
  if (startRecs.length !== 1 || typeof startRecs[0].startSha !== "string" || !startRecs[0].runId) {
    return {
      ok: false,
      status: /** @type {const} */ ("quarantined"),
      confirmedSha: null,
      currentHeadSha,
      runId: null,
      pendingPrepare: null,
      corruptLines,
      exitCode: 4,
      reason: `유효한 단일 run_start 레코드가 없어(발견=${startRecs.length}건) 격리 보류합니다.`,
    };
  }

  const startRec = startRecs[0];
  const expectedRunId = startRec.runId;
  let lastConfirmedSha = startRec.startSha;
  let lastIteration = 0;
  /** @type {Record<string, any> | null} */
  let openPrepare = null;
  /** @type {Record<string, any> | null} */
  let endRec = null;

  for (let idx = 1; idx < records.length; idx += 1) {
    const rec = records[idx];
    if (endRec) {
      return {
        ok: false,
        status: /** @type {const} */ ("quarantined"),
        confirmedSha: null,
        currentHeadSha,
        runId: expectedRunId,
        pendingPrepare: null,
        corruptLines,
        exitCode: 4,
        reason: "run_end 이후에 추가 원장 행이 발견되어 이력 혼합으로 격리 보류합니다.",
      };
    }
    if (rec.runId !== expectedRunId) {
      return {
        ok: false,
        status: /** @type {const} */ ("quarantined"),
        confirmedSha: null,
        currentHeadSha,
        runId: expectedRunId,
        pendingPrepare: null,
        corruptLines,
        exitCode: 4,
        reason: `원장 내 runId 불일치 감지(기대=${expectedRunId}, 실제=${String(rec.runId)}).`,
      };
    }

    if (rec.type === "PREPARE") {
      if (openPrepare) {
        return {
          ok: false,
          status: /** @type {const} */ ("quarantined"),
          confirmedSha: null,
          currentHeadSha,
          runId: expectedRunId,
          pendingPrepare: openPrepare,
          corruptLines,
          exitCode: 4,
          reason: "확정되지 않은 연속 중복 PREPARE 행이 감지되어 격리 보류합니다.",
        };
      }
      if (rec.parentSha !== lastConfirmedSha) {
        return {
          ok: false,
          status: /** @type {const} */ ("quarantined"),
          confirmedSha: null,
          currentHeadSha,
          runId: expectedRunId,
          pendingPrepare: rec,
          corruptLines,
          exitCode: 4,
          reason: `PREPARE.parentSha(${String(rec.parentSha).slice(0, 8)})가 직전 확정 SHA(${lastConfirmedSha.slice(0, 8)})와 이어지지 않습니다.`,
        };
      }
      openPrepare = rec;
    } else if (rec.type === "iteration") {
      if (typeof rec.iteration !== "number" || rec.iteration <= lastIteration) {
        return {
          ok: false,
          status: /** @type {const} */ ("quarantined"),
          confirmedSha: null,
          currentHeadSha,
          runId: expectedRunId,
          pendingPrepare: openPrepare,
          corruptLines,
          exitCode: 4,
          reason: `비단조 iteration 번호(${String(rec.iteration)})가 감지되어 격리 보류합니다.`,
        };
      }
      if (rec.parentSha && rec.parentSha !== lastConfirmedSha) {
        return {
          ok: false,
          status: /** @type {const} */ ("quarantined"),
          confirmedSha: null,
          currentHeadSha,
          runId: expectedRunId,
          pendingPrepare: openPrepare,
          corruptLines,
          exitCode: 4,
          reason: `iteration.parentSha 불일치 감지(기대=${lastConfirmedSha.slice(0, 8)}, 실제=${String(rec.parentSha).slice(0, 8)}).`,
        };
      }
      if (openPrepare) {
        if (rec.iteration !== openPrepare.iteration) {
          return {
            ok: false,
            status: /** @type {const} */ ("quarantined"),
            confirmedSha: null,
            currentHeadSha,
            runId: expectedRunId,
            pendingPrepare: openPrepare,
            corruptLines,
            exitCode: 4,
            reason: "미결 PREPARE와 후속 iteration 번호가 일치하지 않아 격리 보류합니다.",
          };
        }
        if (rec.action === "KEEP" && rec.candidateSha !== openPrepare.expectedCommit) {
          return {
            ok: false,
            status: /** @type {const} */ ("quarantined"),
            confirmedSha: null,
            currentHeadSha,
            runId: expectedRunId,
            pendingPrepare: openPrepare,
            corruptLines,
            exitCode: 4,
            reason: "PREPARE.expectedCommit과 KEEP.candidateSha가 불일치하여 격리 보류합니다.",
          };
        }
        openPrepare = null;
      }
      lastIteration = rec.iteration;
      if (rec.action === "KEEP" && typeof rec.candidateSha === "string" && rec.candidateSha) {
        lastConfirmedSha = rec.candidateSha;
      }
    } else if (rec.type === "run_end") {
      if (openPrepare || rec.finalHeadSha !== lastConfirmedSha) {
        return {
          ok: false,
          status: /** @type {const} */ ("quarantined"),
          confirmedSha: null,
          currentHeadSha,
          runId: expectedRunId,
          pendingPrepare: openPrepare,
          corruptLines,
          exitCode: 4,
          reason: "run_end 시점에 미결 PREPARE가 남았거나 finalHeadSha가 마지막 확정 SHA와 일치하지 않습니다.",
        };
      }
      endRec = rec;
    }
  }

  if (endRec) {
    if (currentHeadSha === endRec.finalHeadSha) {
      return {
        ok: true,
        status: /** @type {const} */ ("clean_finished"),
        confirmedSha: endRec.finalHeadSha,
        currentHeadSha,
        runId: expectedRunId,
        pendingPrepare: null,
        corruptLines: 0,
        exitCode: 0,
        reason: "런이 정상 종료되었으며 워크트리 HEAD가 최종 확정 SHA와 일치합니다.",
      };
    }
    return {
      ok: false,
      status: /** @type {const} */ ("quarantined"),
      confirmedSha: endRec.finalHeadSha,
      currentHeadSha,
      runId: expectedRunId,
      pendingPrepare: null,
      corruptLines: 0,
      exitCode: 4,
      reason: `런 종료 기록(${endRec.finalHeadSha.slice(0, 8)})과 현재 워크트리 HEAD(${currentHeadSha.slice(0, 8)})가 불일치합니다.`,
    };
  }

  if (openPrepare) {
    if (currentHeadSha === openPrepare.expectedCommit) {
      return {
        ok: true,
        status: /** @type {const} */ ("committed_before_final_log"),
        confirmedSha: openPrepare.expectedCommit,
        currentHeadSha,
        runId: expectedRunId,
        pendingPrepare: openPrepare,
        corruptLines: 0,
        exitCode: 0,
        reason: "PREPARE 이후 브랜치 ref 이동이 완료된 직후 중단됐습니다(expectedCommit 확정).",
      };
    }
    if (currentHeadSha === openPrepare.parentSha) {
      return {
        ok: true,
        status: /** @type {const} */ ("aborted_before_ref_update"),
        confirmedSha: openPrepare.parentSha,
        currentHeadSha,
        runId: expectedRunId,
        pendingPrepare: openPrepare,
        corruptLines: 0,
        exitCode: 0,
        reason: "PREPARE 기록 후 브랜치 ref 이동 전에 중단됐습니다(직전 parentSha 유지 확정).",
      };
    }
    return {
      ok: false,
      status: /** @type {const} */ ("quarantined"),
      confirmedSha: lastConfirmedSha,
      currentHeadSha,
      runId: expectedRunId,
      pendingPrepare: openPrepare,
      corruptLines: 0,
      exitCode: 4,
      reason: "미결 PREPARE 상태에서 예상치 못한 외부 HEAD 이동이 감지되어 격리 보류합니다.",
    };
  }

  if (currentHeadSha === lastConfirmedSha) {
    return {
      ok: true,
      status: /** @type {const} */ ("recovered_parent"),
      confirmedSha: lastConfirmedSha,
      currentHeadSha,
      runId: expectedRunId,
      pendingPrepare: null,
      corruptLines: 0,
      exitCode: 0,
      reason: "진행 중 중단됐으나 워크트리 HEAD가 마지막 확정 SHA와 일치합니다.",
    };
  }

  return {
    ok: false,
    status: /** @type {const} */ ("quarantined"),
    confirmedSha: lastConfirmedSha,
    currentHeadSha,
    runId: expectedRunId,
    pendingPrepare: null,
    corruptLines: 0,
    exitCode: 4,
    reason: `중단된 런의 마지막 확정 SHA(${lastConfirmedSha.slice(0, 8)})와 현재 HEAD(${currentHeadSha.slice(0, 8)})가 달라 격리 보류합니다.`,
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
  console.log("rsi-program.mjs는 rsi-runner CLI를 통해 사용하세요 (rsi-runner lock / verify / recover).");
}
