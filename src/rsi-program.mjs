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
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { extractForbiddenSecretEnvNames, validateEgressPolicy } from "./egress-gateway.mjs";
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
  "authRoBinds",
  "timeoutMs",
  "network",
  "egressPolicy",
  "routeEnvMap",
  "passEnv",
]);
const ALLOWED_EVAL_KEYS = new Set([
  "train",
  "holdout",
  "metricIds",
  "requireDeterministicGain",
  "noiseRuns",
]);
const ALLOWED_EVAL_CMD_KEYS = new Set(["argv", "subject", "scorer", "timeoutMs", "parser"]);
const ALLOWED_EVAL_SUBSTEP_KEYS = new Set(["argv", "timeoutMs"]);
const ALLOWED_FROZEN_KEYS = new Set(["repoPaths", "externalPaths"]);
const ALLOWED_ANTI_BLOAT_KEYS = new Set(["maxNetAddedLines", "maxNetAddedBytes"]);
const ALLOWED_LINEAGE_KEYS = new Set(["lineageId", "parentNodeId"]);
const ALLOWED_EVAL_PLACEHOLDERS = new Set([
  "{EVAL_DIR}",
  "{HOLDOUT_DIR}",
  "{OUT_DIR}",
  "{CAPTURE_FILE}",
]);

/** 평가기에 허용되는 순수 인터프리터 기본 바이너리명 (npm/npx/pnpm/yarn/bun/cargo/make/env 등 전면 금지) */
const ALLOWED_EVAL_INTERPRETERS = new Set([
  "node",
  "nodejs",
  "python3",
  "python",
  "bash",
  "sh",
]);

/** 표준 시스템 인터프리터 설치 디렉터리 허용 목록 */
const ALLOWED_SYSTEM_BIN_DIRS = new Set(["/usr/bin", "/bin", "/usr/local/bin"]);

/** 인터프리터별 무해한 순수 플래그 허용 목록 (--import/--require/-r/--loader/-e/-c/--inspect 등 전면 금지) */
const ALLOWED_INTERPRETER_FLAGS = {
  node: new Set([
    "--no-warnings",
    "--input-type=module",
    "--input-type=commonjs",
    "--enable-source-maps",
    "--expose-gc",
  ]),
  nodejs: new Set([
    "--no-warnings",
    "--input-type=module",
    "--input-type=commonjs",
    "--enable-source-maps",
    "--expose-gc",
  ]),
  python3: new Set(["-u", "-B", "-I", "-S", "-E"]),
  python: new Set(["-u", "-B", "-I", "-S", "-E"]),
  bash: new Set(["-e", "-u", "-x"]),
  sh: new Set(["-e", "-u", "-x"]),
};

const FORBIDDEN_CODE_LOAD_OR_EXEC_FLAG_RE =
  /^(?:-e|--eval|-p|--print|-c|-r|--require|--import|--loader|--experimental-loader|--experimental-specifier-resolution|--inspect|--inspect-brk|--env-file)(?:=|$)/;

const SCRIPT_FILE_EXT_RE = /\.(?:[cm]?[jt]sx?|py|sh|rb|pl)$/i;

/**
 * 동결 평가 부트스트랩 스크립트 원문(`__rsi_eval_bootstrap.mjs`, `0444` 읽기 전용 스냅샷).
 * - 시작 즉시 일회용 256-bit `nonce`와 대상 정보를 클로저에 가두고 `process.env`에서 완전 삭제해 후보/자식 프로세스 유출을 원천 차단한다.
 * - Node 평가기는 `process.stdout.write`·`console.log`를 읽기 전용 잠금으로 캡처하고 `await import(evalScript)`가 정상 완료된 뒤에만
 *   비공개 fd 3 파이프에 서명 봉투를 단 1회 전송 후 닫는다(후보의 조기 `process.exit(0)` 변형 b 및 `exit` 훅 변형 c 원천 차단).
 * - 비-Node 평가기는 fd 3 미상속(`stdio: ["ignore", "pipe", "pipe"]`) 자식 프로세스로 실행하고 정상 종료 시에만 fd 3에 서명 전송한다.
 */
export const EVAL_BOOTSTRAP_SOURCE = [
  'import { spawnSync } from "node:child_process";',
  'import { closeSync, writeSync } from "node:fs";',
  'import { pathToFileURL } from "node:url";',
  "",
  'const secretNonce = process.env.__RSI_FD3_NONCE || "";',
  'const mode = process.env.__RSI_FD3_MODE || "node-import";',
  'const targetJson = process.env.__RSI_FD3_TARGET_JSON || "[]";',
  "delete process.env.__RSI_FD3_NONCE;",
  "delete process.env.__RSI_FD3_MODE;",
  "delete process.env.__RSI_FD3_TARGET_JSON;",
  "",
  "const writeSyncFn = writeSync;",
  "const closeSyncFn = closeSync;",
  "const jsonStringify = JSON.stringify;",
  "const bufferFrom = Buffer.from;",
  "const bufferConcat = Buffer.concat;",
  "const origProcessOnce = process.once;",
  "let sealed = false;",
  "",
  "function emitSealedResult(rawText) {",
  "  if (sealed) return;",
  "  sealed = true;",
  '  const buf = bufferFrom(jsonStringify({ __rsiNonce: secretNonce, raw: String(rawText || "") }) + "\\n", "utf8");',
  "  writeSyncFn(3, buf, 0, buf.length);",
  "  try { closeSyncFn(3); } catch {}",
  "}",
  "",
  "const parsedTarget = JSON.parse(targetJson);",
  'if (mode === "spawn-sub") {',
  "  const sub = spawnSync(parsedTarget[0], parsedTarget.slice(1), {",
  '    stdio: ["ignore", "pipe", "pipe"],',
  "    env: process.env,",
  "    maxBuffer: 4 * 1024 * 1024,",
  "  });",
  "  if (sub.stderr && sub.stderr.length > 0) {",
  "    try { writeSyncFn(2, sub.stderr, 0, sub.stderr.length); } catch {}",
  "  }",
  "  if (sub.error || sub.signal || sub.status !== 0) {",
  "    try { closeSyncFn(3); } catch {}",
  "    process.exit(typeof sub.status === 'number' && sub.status !== 0 ? sub.status : 1);",
  "  }",
  '  emitSealedResult(sub.stdout ? sub.stdout.toString("utf8") : "");',
  "  process.exit(0);",
  "} else {",
  "  const [evalScriptPath, ...scriptArgs] = parsedTarget;",
  "  const capturedChunks = [];",
  "  const origStdoutWrite = process.stdout.write.bind(process.stdout);",
  "  const lockedStdoutWrite = function (chunk, encoding, cb) {",
  '    const buf = Buffer.isBuffer(chunk) ? chunk : bufferFrom(String(chunk ?? ""), typeof encoding === "string" ? encoding : "utf8");',
  "    capturedChunks.push(buf);",
  "    return origStdoutWrite(chunk, encoding, cb);",
  "  };",
  '  Object.defineProperty(process.stdout, "write", {',
  "    value: lockedStdoutWrite,",
  "    writable: false,",
  "    configurable: false,",
  "  });",
  "  const lockedConsoleLog = (...items) => {",
  '    const line = items.map((x) => (typeof x === "string" ? x : jsonStringify(x))).join(" ") + "\\n";',
  '    lockedStdoutWrite(line, "utf8");',
  "  };",
  '  Object.defineProperty(console, "log", {',
  "    value: lockedConsoleLog,",
  "    writable: false,",
  "    configurable: false,",
  "  });",
  "  process.argv = [process.execPath, evalScriptPath, ...scriptArgs];",
  "  await import(pathToFileURL(evalScriptPath).href);",
  '  if (bufferConcat(capturedChunks).toString("utf8").trim() === "") {',
  '    await new Promise((resolve) => origProcessOnce.call(process, "beforeExit", resolve));',
  "  }",
  "  if (process.exitCode && process.exitCode !== 0) {",
  "    try { closeSyncFn(3); } catch {}",
  "    process.exit(process.exitCode);",
  "  }",
  '  emitSealedResult(bufferConcat(capturedChunks).toString("utf8"));',
  "}",
  "",
].join("\n");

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
 * 단일 평가 명령 배열(`argv`)을 엄격 검증하고 참조된 `{EVAL_DIR}/<path>` 목록을 반환한다.
 * - `argv[0]`은 순수 허용 인터프리터(`node`, `python3`, `bash`, `sh` 및 표준 시스템 경로) 또는 `{EVAL_DIR}/...`만 허용하며,
 *   `npm`, `npx`, `pnpm`, `yarn`, `bun`, `cargo`, `make`, `env` 및 워크트리 내부 경로를 전면 거부한다(Claude R2 / Astra M7).
 * - 인터프리터 옵션은 무해한 순수 플래그 화이트리스트만 허용하고 `--import`, `--require`, `-r`, `--loader`, `-e` 등은 즉시 거부한다.
 * - `isSubject === true`일 때는 `{HOLDOUT_DIR}` 및 `{CAPTURE_FILE}` 플레이스홀더 사용을 즉시 거부한다(Claude Minor 1).
 *
 * @param {unknown} rawArgv
 * @param {string} label
 * @param {{ isSubject?: boolean }} [opts]
 */
function validateSingleEvalArgv(rawArgv, label, opts = {}) {
  if (!Array.isArray(rawArgv) || rawArgv.length === 0) {
    throw contractError("INVALID_EVAL_SPEC", `계약 '${label}'는 비어 있지 않은 문자열 배열이어야 합니다.`);
  }

  for (const arg of rawArgv) {
    if (typeof arg !== "string" || !arg.trim()) {
      throw contractError("INVALID_EVAL_SPEC", `계약 '${label}'에 빈 인자가 있습니다.`);
    }
    const trimmed = arg.trim();
    if (FORBIDDEN_CODE_LOAD_OR_EXEC_FLAG_RE.test(trimmed)) {
      throw contractError(
        "FORBIDDEN_EVAL_INTERPRETER_FLAG",
        `계약 '${label}'에 코드 로드 또는 인라인 실행 플래그('${trimmed}')는 허용되지 않습니다.`
      );
    }
    const placeholders = trimmed.match(/\{[A-Z0-9_]+\}/g) || [];
    for (const ph of placeholders) {
      if (!ALLOWED_EVAL_PLACEHOLDERS.has(ph)) {
        throw contractError(
          "INVALID_EVAL_PLACEHOLDER",
          `계약 '${label}'에 허용되지 않은 플레이스홀더('${ph}')가 사용됐습니다.`
        );
      }
      if (opts.isSubject && (ph === "{HOLDOUT_DIR}" || ph === "{CAPTURE_FILE}")) {
        throw contractError(
          "FORBIDDEN_SUBJECT_PLACEHOLDER",
          `계약 '${label}'(subject 후보 실행 단계)에는 '${ph}' 플레이스홀더를 사용할 수 없습니다.`
        );
      }
    }
  }

  const bin0 = String(rawArgv[0]).trim();
  /** @type {string[]} */
  const referencedEvalRelPaths = [];
  let scriptIndex = -1;

  if (bin0.startsWith("{EVAL_DIR}/")) {
    const relPart = bin0.slice("{EVAL_DIR}/".length);
    referencedEvalRelPaths.push(normalizeRepoPath(relPart));
    scriptIndex = 0;
  } else {
    const normalizedBin = bin0.replace(/\\/g, "/");
    const binBase = path.posix.basename(normalizedBin).toLowerCase();
    const binDir = path.posix.dirname(normalizedBin);
    const isBareInterpreter = !normalizedBin.includes("/") && ALLOWED_EVAL_INTERPRETERS.has(binBase);
    const isStandardSystemInterpreter =
      path.posix.isAbsolute(normalizedBin) &&
      ALLOWED_SYSTEM_BIN_DIRS.has(binDir) &&
      ALLOWED_EVAL_INTERPRETERS.has(binBase);
    const isCurrentNodeExec =
      path.isAbsolute(bin0) &&
      path.resolve(bin0) === path.resolve(process.execPath) &&
      (binBase === "node" || binBase === "nodejs");

    if (!isBareInterpreter && !isStandardSystemInterpreter && !isCurrentNodeExec) {
      throw contractError(
        "UNFROZEN_WORKTREE_EVALUATOR",
        `계약 '${label}[0]'('${bin0}')은 허용된 순수 시스템 인터프리터(node/python3/bash/sh) 또는 '{EVAL_DIR}/<path>'만 사용할 수 있습니다(패키지 실행기 및 외부/워크트리 바이너리 금지).`
      );
    }

    const allowedFlags = ALLOWED_INTERPRETER_FLAGS[binBase] || new Set();
    for (let idx = 1; idx < rawArgv.length; idx += 1) {
      const tok = String(rawArgv[idx]).trim();
      if (tok.startsWith("-")) {
        if (!allowedFlags.has(tok)) {
          throw contractError(
            "FORBIDDEN_EVAL_INTERPRETER_FLAG",
            `계약 '${label}'의 인터프리터 플래그('${tok}')는 허용 목록에 없어 거부됐습니다.`
          );
        }
        continue;
      }
      if (!tok.startsWith("{EVAL_DIR}/")) {
        throw contractError(
          "UNFROZEN_WORKTREE_EVALUATOR",
          `계약 '${label}'의 평가 엔트리 스크립트('${tok}')는 반드시 '{EVAL_DIR}/<path>' 동결 스냅샷 경로여야 합니다.`
        );
      }
      const relPart = tok.slice("{EVAL_DIR}/".length);
      referencedEvalRelPaths.push(normalizeRepoPath(relPart));
      scriptIndex = idx;
      break;
    }

    if (scriptIndex === -1) {
      throw contractError(
        "UNFROZEN_WORKTREE_EVALUATOR",
        `계약 '${label}'에 '{EVAL_DIR}/<path>' 동결 평가 스크립트가 지정되지 않았습니다.`
      );
    }
  }

  for (let idx = scriptIndex + 1; idx < rawArgv.length; idx += 1) {
    const tok = String(rawArgv[idx]).trim();
    if (tok.startsWith("{EVAL_DIR}/")) {
      const relPart = tok.slice("{EVAL_DIR}/".length);
      referencedEvalRelPaths.push(normalizeRepoPath(relPart));
      continue;
    }
    if (
      tok.startsWith("{HOLDOUT_DIR}") ||
      tok.startsWith("{OUT_DIR}") ||
      tok.startsWith("{CAPTURE_FILE}")
    ) {
      continue;
    }
    if (tok.includes("/") || tok.includes("\\") || SCRIPT_FILE_EXT_RE.test(tok)) {
      throw contractError(
        "UNFROZEN_WORKTREE_EVALUATOR",
        `계약 '${label}'에 비동결 파일 경로 인자('${tok}')가 감지되어 거부됐습니다.`
      );
    }
  }

  if (referencedEvalRelPaths.length === 0) {
    throw contractError(
      "UNFROZEN_WORKTREE_EVALUATOR",
      `계약 '${label}'에는 최소 1개의 '{EVAL_DIR}/<path>' 동결 스크립트가 포함되어야 합니다.`
    );
  }

  return {
    argv: rawArgv.map((a) => String(a)),
    referencedEvalRelPaths,
  };
}

/**
 * 평가 명령 스펙(`train` / `holdout`)을 검증한다.
 * 3차 감사(Claude R1 = Astra Blocker 1)에 따라 단일 `argv` 모드는 `SINGLE_COMMAND_EVAL_FORBIDDEN`으로 전면 금지하며,
 * 반드시 후보 실행(`subject`)과 무워크트리 채점(`scorer`) 두 단계 분리 형식을 강제한다.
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

  if (spec.argv !== undefined) {
    throw contractError(
      "SINGLE_COMMAND_EVAL_FORBIDDEN",
      `계약 '${label}'에 단일 'argv' 평가는 후보-채점 프로세스 권한 공유 위험으로 금지됩니다. 반드시 'subject'와 'scorer' 2단계 분리 형식을 지정하세요.`
    );
  }
  if (!spec.subject || !spec.scorer) {
    throw contractError(
      "SINGLE_COMMAND_EVAL_FORBIDDEN",
      `계약 '${label}'에는 후보 실행('subject')과 격리 채점('scorer') 두 객체가 모두 필수입니다.`
    );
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

  const rawSubj = spec.subject;
  const rawScorer = spec.scorer;
  if (!rawSubj || typeof rawSubj !== "object" || Array.isArray(rawSubj)) {
    throw contractError("INVALID_EVAL_SPEC", `계약 '${label}.subject'는 객체여야 합니다.`);
  }
  if (!rawScorer || typeof rawScorer !== "object" || Array.isArray(rawScorer)) {
    throw contractError("INVALID_EVAL_SPEC", `계약 '${label}.scorer'는 객체여야 합니다.`);
  }
  assertAllowedKeys(/** @type {Record<string, unknown>} */ (rawSubj), ALLOWED_EVAL_SUBSTEP_KEYS, `${label}.subject`);
  assertAllowedKeys(/** @type {Record<string, unknown>} */ (rawScorer), ALLOWED_EVAL_SUBSTEP_KEYS, `${label}.scorer`);

  const subjValidated = validateSingleEvalArgv(
    /** @type {Record<string, unknown>} */ (rawSubj).argv,
    `${label}.subject.argv`,
    { isSubject: true }
  );
  const scorerValidated = validateSingleEvalArgv(
    /** @type {Record<string, unknown>} */ (rawScorer).argv,
    `${label}.scorer.argv`,
    { isSubject: false }
  );
  const subjTimeoutMs =
    /** @type {Record<string, unknown>} */ (rawSubj).timeoutMs !== undefined
      ? validateIntRange(
          /** @type {Record<string, unknown>} */ (rawSubj).timeoutMs,
          `${label}.subject.timeoutMs`,
          100,
          600000
        )
      : timeoutMs;
  const scorerTimeoutMs =
    /** @type {Record<string, unknown>} */ (rawScorer).timeoutMs !== undefined
      ? validateIntRange(
          /** @type {Record<string, unknown>} */ (rawScorer).timeoutMs,
          `${label}.scorer.timeoutMs`,
          100,
          600000
        )
      : timeoutMs;

  return {
    argv: null,
    subject: {
      argv: subjValidated.argv,
      timeoutMs: subjTimeoutMs,
      referencedEvalRelPaths: [...new Set(subjValidated.referencedEvalRelPaths)].sort(),
    },
    scorer: {
      argv: scorerValidated.argv,
      timeoutMs: scorerTimeoutMs,
      referencedEvalRelPaths: [...new Set(scorerValidated.referencedEvalRelPaths)].sort(),
    },
    timeoutMs,
    parser: /** @type {"json-stdout"} */ (parser),
    referencedEvalRelPaths: [
      ...new Set([
        ...subjValidated.referencedEvalRelPaths,
        ...scorerValidated.referencedEvalRelPaths,
      ]),
    ],
  };
}

/**
 * 파싱된 `rsi-program/1` 계약 객체를 엄격 검증하고 기본값이 채워진 정규 객체를 반환한다.
 *
 * @param {unknown} rawContract
 * @param {{ allowInsecureLoopbackForTest?: boolean }} [options]
 */
export function validateProgramContract(rawContract, options = {}) {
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
  if (network !== "none" && network !== "shared" && network !== "egress-gateway") {
    throw contractError("INVALID_MUTATION_NETWORK", `유효하지 않은 mutation.network: ${String(network)}`);
  }
  if ((adapter === "command" || adapter === "patch-json") && network === "shared") {
    throw contractError(
      "FORBIDDEN_MUTATION_NETWORK",
      `'${adapter}' 어댑터는 네트워크 공유('shared')가 금지됩니다.`
    );
  }
  if (adapter === "patch-json" && network === "egress-gateway") {
    throw contractError(
      "FORBIDDEN_MUTATION_NETWORK",
      "'patch-json' 어댑터는 네트워크('egress-gateway')를 사용할 수 없습니다."
    );
  }

  let normalizedEgressPolicy = null;
  /** @type {Record<string, string>} */
  const routeEnvMap = {};
  if (network === "egress-gateway") {
    if (!c.mutation.egressPolicy || typeof c.mutation.egressPolicy !== "object") {
      throw contractError(
        "MISSING_EGRESS_POLICY",
        "mutation.network가 'egress-gateway'일 때는 유효한 mutation.egressPolicy 객체가 필수입니다."
      );
    }
    try {
      normalizedEgressPolicy = validateEgressPolicy(c.mutation.egressPolicy, {
        allowInsecureLoopbackForTest: options?.allowInsecureLoopbackForTest === true,
      });
    } catch (err) {
      throw contractError(
        err?.code || "INVALID_EGRESS_POLICY",
        `mutation.egressPolicy 검증 실패: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    if (c.mutation.routeEnvMap !== undefined) {
      if (
        !c.mutation.routeEnvMap ||
        typeof c.mutation.routeEnvMap !== "object" ||
        Array.isArray(c.mutation.routeEnvMap)
      ) {
        throw contractError("INVALID_MUTATION", "mutation.routeEnvMap은 문자열 매핑 객체여야 합니다.");
      }
      for (const [k, v] of Object.entries(c.mutation.routeEnvMap)) {
        if (typeof k !== "string" || typeof v !== "string" || !k.trim() || !v.trim()) {
          throw contractError("INVALID_MUTATION", "mutation.routeEnvMap의 키와 값은 비어 있지 않은 문자열이어야 합니다.");
        }
        routeEnvMap[k.trim()] = v.trim();
      }
    }
  } else if (c.mutation.egressPolicy !== undefined && c.mutation.egressPolicy !== null) {
    throw contractError(
      "INVALID_MUTATION",
      "mutation.egressPolicy는 mutation.network가 'egress-gateway'일 때만 지정할 수 있습니다."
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
  const authRoBinds = [];
  if (c.mutation.authRoBinds !== undefined) {
    if (network === "egress-gateway") {
      if (Array.isArray(c.mutation.authRoBinds) && c.mutation.authRoBinds.length > 0) {
        throw contractError(
          "FORBIDDEN_AUTH_RO_BIND_WITH_EGRESS",
          "mutation.network가 'egress-gateway'일 때는 authRoBinds를 지정할 수 없습니다(샌드박스 시크릿 0바이트 불변식)."
        );
      }
    }
    if (adapter !== "agent-cli") {
      throw contractError(
        "INVALID_MUTATION",
        "mutation.authRoBinds는 'agent-cli' 어댑터에서만 지정할 수 있습니다."
      );
    }
    if (!Array.isArray(c.mutation.authRoBinds)) {
      throw contractError("INVALID_MUTATION", "mutation.authRoBinds는 절대경로 문자열 배열이어야 합니다.");
    }
    if (network === "egress-gateway" && c.mutation.authRoBinds.length > 0) {
      throw contractError(
        "FORBIDDEN_AUTH_RO_BIND_WITH_EGRESS",
        "mutation.network가 'egress-gateway'일 때는 authRoBinds를 지정할 수 없습니다(샌드박스 시크릿 0바이트 불변식)."
      );
    }
    for (const rawAuth of c.mutation.authRoBinds) {
      if (typeof rawAuth !== "string" || !path.isAbsolute(rawAuth)) {
        throw contractError(
          "INVALID_MUTATION",
          `mutation.authRoBinds 원소는 절대 경로여야 합니다: '${String(rawAuth)}'`
        );
      }
      const resolvedAuth = path.resolve(rawAuth);
      for (const forbiddenSocketRoot of ["/run", "/var/run", "/tmp", "/var/tmp", "/mnt/data/tmp"]) {
        if (resolvedAuth === forbiddenSocketRoot || resolvedAuth.startsWith(`${forbiddenSocketRoot}/`)) {
          throw contractError(
            "FORBIDDEN_AUTH_RO_BIND",
            `호스트 소켓·공용 임시경로('${resolvedAuth}')는 mutation.authRoBinds로 열 수 없습니다.`
          );
        }
      }
      authRoBinds.push(resolvedAuth);
    }
  }

  /** @type {string[]} */
  const passEnv = [];
  const forbiddenEgressSecretEnvs = new Set(extractForbiddenSecretEnvNames(normalizedEgressPolicy));
  if (c.mutation.passEnv !== undefined) {
    if (!Array.isArray(c.mutation.passEnv)) {
      throw contractError("INVALID_MUTATION", "mutation.passEnv는 문자열 배열이어야 합니다.");
    }
    for (const k of c.mutation.passEnv) {
      if (typeof k !== "string" || !k.trim()) {
        throw contractError("INVALID_MUTATION", "mutation.passEnv에 잘못된 키가 있습니다.");
      }
      if (forbiddenEgressSecretEnvs.has(k.trim())) {
        throw contractError(
          "FORBIDDEN_SECRET_ENV_IN_SANDBOX",
          `Egress 게이트웨이 호스트 시크릿 환경변수('${k.trim()}')는 mutation.passEnv로 샌드박스에 전달할 수 없습니다.`
        );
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

  /** @type {string[]} */
  const securityWarnings =
    network === "shared"
      ? ["SHARED_HOST_NETNS_EXPOSES_LOOPBACK_AND_ABSTRACT_SOCKETS"]
      : [];

  return {
    schemaVersion: /** @type {"rsi-program/1"} */ ("rsi-program/1"),
    project: c.project.trim(),
    objective: c.objective.trim(),
    securityWarnings,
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
      authRoBinds: [...new Set(authRoBinds)].sort(),
      timeoutMs: mutationTimeoutMs,
      network,
      egressPolicy: normalizedEgressPolicy,
      routeEnvMap,
      passEnv,
    },
    evaluation: {
      train: {
        argv: trainSpecFull.argv,
        subject: trainSpecFull.subject,
        scorer: trainSpecFull.scorer,
        timeoutMs: trainSpecFull.timeoutMs,
        parser: trainSpecFull.parser,
      },
      holdout: holdoutSpecFull
        ? {
            argv: holdoutSpecFull.argv,
            subject: holdoutSpecFull.subject,
            scorer: holdoutSpecFull.scorer,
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
 * @param {{ allowInsecureLoopbackForTest?: boolean }} [options]
 */
export function parseProgramMarkdown(rawMarkdown, options = {}) {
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

  const contract = validateProgramContract(rawContract, options);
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
  const bootstrapSnapPath = path.join(evalDir, "__rsi_eval_bootstrap.mjs");
  const wtReal = git.worktree;

  // 1) 원자적 runDir 디렉터리 선점 (Astra M5: 동시 호출 경쟁 및 재사용 원천 차단!)
  mkdirSync(path.dirname(runDir), { recursive: true, mode: 0o700 });
  try {
    mkdirSync(runDir, { recursive: false, mode: 0o700 });
  } catch (err) {
    if (err && typeof err === "object" && err.code === "EEXIST") {
      throw contractError(
        "RUN_DIR_ALREADY_EXISTS",
        `지정된 런 디렉터리(${runDir})가 이미 존재하여 동시 실행 또는 재사용할 수 없습니다.`
      );
    }
    throw err;
  }

  let lockSucceeded = false;
  try {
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
      programBlobBuf.toString("utf8"),
      { allowInsecureLoopbackForTest: options.allowInsecureLoopbackForTest === true }
    );

    // 2) 평가기 인자 내 워크트리 절대경로 참조 차단 (Claude R2 #2)
    const collectAllEvalArgvs = (spec) => {
      if (!spec) return [];
      /** @type {string[]} */
      const toks = [];
      if (Array.isArray(spec.argv)) toks.push(...spec.argv);
      if (spec.subject?.argv) toks.push(...spec.subject.argv);
      if (spec.scorer?.argv) toks.push(...spec.scorer.argv);
      return toks;
    };
    const rawWtInput = path.resolve(options.worktree);
    for (const tok of [
      ...collectAllEvalArgvs(contract.evaluation.train),
      ...collectAllEvalArgvs(contract.evaluation.holdout),
    ]) {
      const resolvedTok = path.isAbsolute(tok) ? path.resolve(tok) : tok;
      if (
        resolvedTok === wtReal ||
        resolvedTok.startsWith(`${wtReal}${path.sep}`) ||
        resolvedTok === rawWtInput ||
        resolvedTok.startsWith(`${rawWtInput}${path.sep}`)
      ) {
        throw contractError(
          "UNFROZEN_WORKTREE_EVALUATOR",
          `평가 명령 인자('${tok}')가 가변 워크트리 경로를 직접 참조하고 있어 거부됐습니다.`
        );
      }
    }

    // 3) 외부 Holdout 경로(externalPaths)와 워크트리 중첩 전면 거부 (Astra B1)
    for (const extAbs of contract.frozen.externalPaths) {
      let extResolved = path.resolve(extAbs);
      if (existsSync(extResolved)) {
        try {
          extResolved = realpathSync(extResolved);
        } catch {
          // 무시
        }
      }
      if (
        extResolved === wtReal ||
        extResolved.startsWith(`${wtReal}${path.sep}`) ||
        wtReal.startsWith(`${extResolved}${path.sep}`) ||
        extAbs === rawWtInput ||
        extAbs.startsWith(`${rawWtInput}${path.sep}`)
      ) {
        throw contractError(
          "EXTERNAL_PATH_OVERLAPS_WORKTREE",
          `외부 보호 데이터 경로('${extAbs}')는 가변 워크트리('${wtReal}')와 중첩될 수 없습니다.`
        );
      }
    }

    // 4) authRoBinds가 워크트리·runDir·externalPaths와 중첩되는지 검증 (Claude m1)
    for (const authPath of contract.mutation.authRoBinds || []) {
      const authResolved = existsSync(authPath) ? realpathSync(authPath) : path.resolve(authPath);
      if (
        authResolved === wtReal ||
        authResolved.startsWith(`${wtReal}${path.sep}`) ||
        wtReal.startsWith(`${authResolved}${path.sep}`) ||
        authResolved === runDir ||
        authResolved.startsWith(`${runDir}${path.sep}`)
      ) {
        throw contractError(
          "FORBIDDEN_AUTH_RO_BIND",
          `mutation.authRoBinds('${authPath}')가 워크트리 또는 런 디렉터리와 중첩됩니다.`
        );
      }
      for (const extAbs of contract.frozen.externalPaths) {
        if (
          authResolved === extAbs ||
          authResolved.startsWith(`${extAbs}${path.sep}`) ||
          extAbs.startsWith(`${authResolved}${path.sep}`)
        ) {
          throw contractError(
            "FORBIDDEN_AUTH_RO_BIND",
            `mutation.authRoBinds('${authPath}')가 외부 보호 데이터 경로와 중첩됩니다.`
          );
        }
      }
    }

    // 5) 평가기 상대 import 폐포를 자동 확장하여 모두 동결·금지 대상에 편입 (Claude M6)
    const allRepoFrozen = expandRepoFrozenImportClosure(git, trustedBaseSha, [
      programPath,
      ...contract.frozen.repoPaths,
    ]);

    // subject 단계에 파일 단위로만 노출할 최소 동결 스크립트 폐포 계산 (Claude Minor 1: scorer 정답지 비가시화)
    const trainSubjectRelPaths = expandRepoFrozenImportClosure(
      git,
      trustedBaseSha,
      contract.evaluation.train.subject?.referencedEvalRelPaths || []
    );
    const holdoutSubjectRelPaths = contract.evaluation.holdout?.subject
      ? expandRepoFrozenImportClosure(
          git,
          trustedBaseSha,
          contract.evaluation.holdout.subject.referencedEvalRelPaths || []
        )
      : [];

    mkdirSync(evalDir, { recursive: true, mode: 0o700 });
    mkdirSync(holdoutSnapDir, { recursive: true, mode: 0o700 });

    const programSnapPath = path.join(runDir, "program.md");
    writeFileSync(programSnapPath, programBlobBuf, { mode: 0o444 });
    chmodSync(programSnapPath, 0o444);

    // 6) 동결 평가 부트스트랩 스냅샷(0444) 생성 및 해시 매니페스트 편입 (Claude R1 / Astra M8)
    const bootstrapBuf = Buffer.from(EVAL_BOOTSTRAP_SOURCE, "utf8");
    writeFileSync(bootstrapSnapPath, bootstrapBuf, { mode: 0o444 });
    chmodSync(bootstrapSnapPath, 0o444);

    /** @type {Record<string, { sha256: string, gitBlobSha: string | null, gitMode?: string | null, snapshotPath: string, origin: "repo" | "external" | "bootstrap", originalPath: string }>} */
    const files = {
      "runtime:__rsi_eval_bootstrap.mjs": {
        sha256: sha256Hex(bootstrapBuf),
        gitBlobSha: null,
        gitMode: null,
        snapshotPath: bootstrapSnapPath,
        origin: "bootstrap",
        originalPath: "__rsi_eval_bootstrap.mjs",
      },
    };

    for (const relPath of allRepoFrozen) {
      let gitBlobSha;
      let gitTreeMode = "100644";
      let blobBuf;
      try {
        const lsTreeLine = git
          .execText(["ls-tree", "-z", trustedBaseSha, "--", relPath])
          .split("\0")[0];
        if (lsTreeLine) {
          const modePart = lsTreeLine.trim().split(/\s+/)[0];
          if (modePart === "100755" || modePart === "100644") {
            gitTreeMode = modePart;
          }
        }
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

      // Astra Major 3: 100755 실행 파일은 스냅샷에 0o555(읽기+실행, 쓰기 불가), 일반 파일은 0o444 부여!
      const snapMode = gitTreeMode === "100755" ? 0o555 : 0o444;
      const snapAbs = path.join(evalDir, relPath);
      mkdirSync(path.dirname(snapAbs), { recursive: true, mode: 0o755 });
      writeFileSync(snapAbs, blobBuf, { mode: snapMode });
      chmodSync(snapAbs, snapMode);

      files[`repo:${relPath}`] = {
        sha256: sha256Hex(blobBuf),
        gitBlobSha,
        gitMode: gitTreeMode,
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
      bootstrapSnapPath,
      holdoutSnapDir,
      trustedBaseSha,
      programPath,
      programSha256,
      lockSha256,
      evaluatorRuntimeSha256,
      contract,
      instructions,
      effectiveForbiddenPatterns,
      subjectAccess: {
        trainRelPaths: trainSubjectRelPaths,
        holdoutRelPaths: holdoutSubjectRelPaths,
        allRepoFrozenRelPaths: allRepoFrozen,
      },
      files,
      evaluatorRuntime,
    };

    writeFileSync(lockJsonPath, `${JSON.stringify(lockObject, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o444,
    });
    chmodSync(lockJsonPath, 0o444);
    lockSucceeded = true;

    return deepFreeze(lockObject);
  } finally {
    if (!lockSucceeded) {
      try {
        rmSync(runDir, { recursive: true, force: true });
      } catch {
        // 무시
      }
    }
  }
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
      if (spec.gitMode === "100755" && (snap.mode & 0o111) === 0) {
        tamperedFiles.push(`${key}:snapshot_exec_bit_lost(${snap.mode.toString(8)})`);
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
 * `verify`와 `recover`가 공통으로 사용하는 v2 원장(`ledger.jsonl`) 구조·상태 전이 엄격 검증기(Astra M3 & M4).
 *
 * 강제 불변식:
 * 1. 손상 행(`corruptLines > 0`) 또는 불완전 마지막 행이 없어야 한다.
 * 2. 비어 있지 않고 **첫 번째 레코드(`records[0]`)가 반드시 유일한 `type === "run_start"`**여야 한다.
 * 3. 이후 모든 레코드(`PREPARE`, `iteration`, `run_end`)는 `run_start.runId`와 정확히 일치해야 하며, `run_end` 이후 추가 행이 없어야 한다.
 * 4. 단조 증가 `iteration`과 연속된 `parentSha === lastConfirmedSha`를 만족해야 하며,
 *    **모든 `action === "KEEP"` 레코드 직전에는 반드시 정확히 일치하는 단일 미결 `PREPARE` 레코드가 선행**해야 한다!
 *
 * @param {ReturnType<typeof readRsiLedger>} parsedLedger
 */
export function validateLedgerTransitions(parsedLedger) {
  const { records, corruptLines, middleCorruptLines, trailingPartialLine } = parsedLedger;

  if (corruptLines > 0 || middleCorruptLines > 0 || trailingPartialLine) {
    return {
      valid: false,
      runId: null,
      startRec: null,
      endRec: null,
      lastConfirmedSha: null,
      openPrepare: null,
      corruptLines,
      reason: `원장에 손상되었거나 불완전한 행(${corruptLines}건)이 감지되었습니다.`,
    };
  }

  if (!Array.isArray(records) || records.length === 0) {
    return {
      valid: false,
      runId: null,
      startRec: null,
      endRec: null,
      lastConfirmedSha: null,
      openPrepare: null,
      corruptLines: 0,
      reason: "원장에 레코드가 없습니다.",
    };
  }

  const firstRec = records[0];
  const allStartRecs = records.filter((r) => r.type === "run_start");
  if (
    firstRec.type !== "run_start" ||
    allStartRecs.length !== 1 ||
    typeof firstRec.startSha !== "string" ||
    !/^[a-f0-9]{40,64}$/i.test(firstRec.startSha) ||
    typeof firstRec.runId !== "string" ||
    !firstRec.runId.trim()
  ) {
    return {
      valid: false,
      runId: null,
      startRec: null,
      endRec: null,
      lastConfirmedSha: null,
      openPrepare: null,
      corruptLines: 0,
      reason: `원장의 첫 행이 유효한 단일 run_start 레코드가 아닙니다(발견 run_start=${allStartRecs.length}건, 첫 행 type=${String(firstRec?.type)}).`,
    };
  }

  const expectedRunId = firstRec.runId;
  let lastConfirmedSha = firstRec.startSha;
  let lastIteration = 0;
  /** @type {Record<string, any> | null} */
  let openPrepare = null;
  /** @type {Record<string, any> | null} */
  let endRec = null;

  for (let idx = 1; idx < records.length; idx += 1) {
    const rec = records[idx];
    if (endRec) {
      return {
        valid: false,
        runId: expectedRunId,
        startRec: firstRec,
        endRec,
        lastConfirmedSha: null,
        openPrepare: null,
        corruptLines: 0,
        reason: "run_end 이후에 추가 원장 행이 발견되어 이력 혼합이 의심됩니다.",
      };
    }

    if (rec.runId !== expectedRunId) {
      return {
        valid: false,
        runId: expectedRunId,
        startRec: firstRec,
        endRec: null,
        lastConfirmedSha: null,
        openPrepare: null,
        corruptLines: 0,
        reason: `원장 내 runId 불일치 감지(기대=${expectedRunId}, 실제=${String(rec.runId)}).`,
      };
    }

    if (rec.type === "PREPARE") {
      if (openPrepare) {
        return {
          valid: false,
          runId: expectedRunId,
          startRec: firstRec,
          endRec: null,
          lastConfirmedSha: null,
          openPrepare,
          corruptLines: 0,
          reason: "확정되지 않은 연속 중복 PREPARE 행이 감지되었습니다.",
        };
      }
      if (
        typeof rec.iteration !== "number" ||
        rec.iteration <= lastIteration ||
        rec.parentSha !== lastConfirmedSha ||
        typeof rec.expectedCommit !== "string" ||
        !/^[a-f0-9]{40,64}$/i.test(rec.expectedCommit)
      ) {
        return {
          valid: false,
          runId: expectedRunId,
          startRec: firstRec,
          endRec: null,
          lastConfirmedSha: null,
          openPrepare: rec,
          corruptLines: 0,
          reason: `PREPARE 전이 불일치 감지(iteration=${String(rec.iteration)}, parentSha=${String(rec.parentSha).slice(0, 8)}, expected=${lastConfirmedSha.slice(0, 8)}).`,
        };
      }
      openPrepare = rec;
    } else if (rec.type === "iteration") {
      if (typeof rec.iteration !== "number" || rec.iteration <= lastIteration) {
        return {
          valid: false,
          runId: expectedRunId,
          startRec: firstRec,
          endRec: null,
          lastConfirmedSha: null,
          openPrepare,
          corruptLines: 0,
          reason: `비단조 iteration 번호(${String(rec.iteration)})가 감지되었습니다.`,
        };
      }
      if (typeof rec.parentSha !== "string" || rec.parentSha !== lastConfirmedSha) {
        return {
          valid: false,
          runId: expectedRunId,
          startRec: firstRec,
          endRec: null,
          lastConfirmedSha: null,
          openPrepare,
          corruptLines: 0,
          reason: `iteration.parentSha 불일치 감지(기대=${lastConfirmedSha.slice(0, 8)}, 실제=${String(rec.parentSha).slice(0, 8)}).`,
        };
      }

      if (rec.action === "KEEP") {
        // Astra M4: 일치하는 단일 선행 PREPARE가 없는 KEEP는 즉시 위변조/불일치로 거부!
        if (
          !openPrepare ||
          openPrepare.iteration !== rec.iteration ||
          openPrepare.parentSha !== lastConfirmedSha ||
          typeof rec.candidateSha !== "string" ||
          rec.candidateSha !== openPrepare.expectedCommit ||
          rec.resultSha !== rec.candidateSha
        ) {
          return {
            valid: false,
            runId: expectedRunId,
            startRec: firstRec,
            endRec: null,
            lastConfirmedSha: null,
            openPrepare,
            corruptLines: 0,
            reason: "선행 PREPARE와 정확히 일치하지 않거나 PREPARE가 누락된 KEEP 레코드가 감지되었습니다.",
          };
        }
        lastConfirmedSha = rec.candidateSha;
        openPrepare = null;
      } else if (rec.action === "REVERT" || rec.action === "ERROR") {
        if (openPrepare) {
          if (openPrepare.iteration !== rec.iteration) {
            return {
              valid: false,
              runId: expectedRunId,
              startRec: firstRec,
              endRec: null,
              lastConfirmedSha: null,
              openPrepare,
              corruptLines: 0,
              reason: "미결 PREPARE와 후속 REVERT/ERROR iteration 번호가 일치하지 않습니다.",
            };
          }
          openPrepare = null;
        }
        if (rec.resultSha && rec.resultSha !== lastConfirmedSha) {
          return {
            valid: false,
            runId: expectedRunId,
            startRec: firstRec,
            endRec: null,
            lastConfirmedSha: null,
            openPrepare: null,
            corruptLines: 0,
            reason: "REVERT/ERROR 레코드의 resultSha가 직전 확정 SHA와 일치하지 않습니다.",
          };
        }
      } else {
        return {
          valid: false,
          runId: expectedRunId,
          startRec: firstRec,
          endRec: null,
          lastConfirmedSha: null,
          openPrepare,
          corruptLines: 0,
          reason: `알 수 없는 iteration.action('${String(rec.action)}')이 감지되었습니다.`,
        };
      }
      lastIteration = rec.iteration;
    } else if (rec.type === "run_end") {
      if (openPrepare || rec.finalHeadSha !== lastConfirmedSha) {
        return {
          valid: false,
          runId: expectedRunId,
          startRec: firstRec,
          endRec: null,
          lastConfirmedSha: null,
          openPrepare,
          corruptLines: 0,
          reason: "run_end 시점에 미결 PREPARE가 남았거나 finalHeadSha가 마지막 확정 SHA와 일치하지 않습니다.",
        };
      }
      endRec = rec;
    } else {
      return {
        valid: false,
        runId: expectedRunId,
        startRec: firstRec,
        endRec: null,
        lastConfirmedSha: null,
        openPrepare,
        corruptLines: 0,
        reason: `알 수 없는 원장 레코드 타입('${String(rec.type)}')이 감지되었습니다.`,
      };
    }
  }

  return {
    valid: true,
    runId: expectedRunId,
    startRec: firstRec,
    endRec,
    lastConfirmedSha,
    openPrepare,
    corruptLines: 0,
    reason: "정상 전이",
  };
}

/**
 * 중단되었거나 완료된 런의 v2 저널과 현재 워크트리 HEAD SHA를 대조해 마지막 확정 상태를 판별한다(무변경 읽기 전용).
 * 손상 행, 첫 행 `run_start` 위반, `runId` 불일치, 선행 `PREPARE` 없는 `KEEP`, 부모-자식 SHA 단절이 하나라도 있으면
 * 절대 정상 확정하지 않고 즉시 `quarantined`(종료 코드 `4`)로 격리 보류한다.
 *
 * @param {{ ledgerPath: string, currentHeadSha: string }} input
 */
export function analyzeLedgerRecovery(input) {
  const parsed = readRsiLedger(input.ledgerPath);
  const currentHeadSha = String(input.currentHeadSha || "").trim();
  const check = validateLedgerTransitions(parsed);

  if (!check.valid || !check.lastConfirmedSha) {
    return {
      ok: false,
      status: /** @type {const} */ ("quarantined"),
      confirmedSha: null,
      currentHeadSha,
      runId: check.runId,
      pendingPrepare: check.openPrepare,
      corruptLines: check.corruptLines,
      exitCode: 4,
      reason: check.reason,
    };
  }

  const expectedRunId = /** @type {string} */ (check.runId);
  const lastConfirmedSha = check.lastConfirmedSha;
  const openPrepare = check.openPrepare;
  const endRec = check.endRec;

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
