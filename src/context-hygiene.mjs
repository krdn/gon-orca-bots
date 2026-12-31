#!/usr/bin/env node
/**
 * 멀티 봇 컨텍스트 정화·모순 탐지·교체안 생성·라벨링 큐·일일 게이트 CLI (`context-hygiene.mjs`).
 *
 * 설계 불변식 (Item #313 · 1단계 PR-A):
 * 1. 읽기 전용·무적용 원칙: `apply`·`delete`·`forget`·DB 쓰기·네트워크를 일절 구현하지 않으며,
 *    자식 프로세스는 `scan` 경로의 `auditAtlas` 호출 시 읽기 전용 `git` 조회(`ls-files`·`rev-parse`·`cat-file`·`merge-base`·`log`)만
 *    제한적으로 실행하고 쓰기·상태 변경·네트워크·외부 임의 명령 자식 프로세스는 일절 실행하지 않는다(`gate`는 `git` 실행 생략).
 * 2. 의존성 경계: Node.js 내장 모듈(`>=20.0.0`), `./rsi-guard.mjs`(`readRegularFileNoFollow`, `sha256Hex`),
 *    `./project-atlas-core.mjs`(`validateAtlas`, `auditAtlas`, `scanSecurityViolations`)만 import한다.
 *    `scripts/install.mjs`는 import하지 않으며 봇 이름은 각 봇 디렉터리의 `bot.json`에서 직접 읽는다.
 *    `node:sqlite`는 `scanClaudeMem` 내부에서만 동적 import하여 Node 20 호환을 유지한다.
 * 3. 프라이버시·경로 감옥: `scan`의 stdout·JSON·MD·stderr에는 원문·시크릿·토큰·계좌번호·URL query를 절대
 *    출력하지 않고 해시·줄 번호·`ruleId`·`messageKey`·`proposalKey`·홈 상대 경로만 기록한다.
 *    쓰기 대상(`--out`, `--out-dir`, `--notified`)은 `realpath` 기준 `<home>/.local/state/gon-orca-bots/context-hygiene/`
 *    하위로 엄격 제한하며, 심볼릭 링크·FIFO·경로 탈출(`..`)·기존 파일 덮어쓰기를 거부한다(`notified.json`만
 *    같은 폴더 임시 파일 + `0600` + atomic rename 허용).
 * 4. 결정론: 동일 입력(파일 순서 무관)과 동일 `--as-of`에 대해 코드포인트 고정 정렬로 바이트 동일한 결과를 보장한다.
 */

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { auditAtlas, scanSecurityViolations, validateAtlas } from "./project-atlas-core.mjs";
import { readRegularFileNoFollow, sha256Hex } from "./rsi-guard.mjs";

/** 기본 `model-policy.json` SSOT 경로 */
const DEFAULT_MODEL_POLICY_SSOT_PATH = fileURLToPath(new URL("./model-policy.json", import.meta.url));

/**
 * `model-policy.json` SSOT를 심볼릭 링크 차단(`readRegularFileNoFollow`)으로 안전하게 로드한다.
 * @param {string | null | undefined} [policyPath]
 */
export function loadModelPolicySsot(policyPath = DEFAULT_MODEL_POLICY_SSOT_PATH) {
  const target = policyPath || DEFAULT_MODEL_POLICY_SSOT_PATH;
  const { buffer } = readRegularFileNoFollow(target, { maxBytes: 2 * 1024 * 1024 });
  const parsed = JSON.parse(buffer.toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.schema !== "model-policy-ssot/1") {
    throw makeError("INVALID_MODEL_POLICY", "유효한 model-policy-ssot/1 파일이 아닙니다.");
  }
  return parsed;
}

/** 로드된 기본 모델 정책 SSOT (`src/model-policy.json`) */
export const DEFAULT_MODEL_POLICY_SSOT = Object.freeze(loadModelPolicySsot());

/** 보고서 스키마 식별자 */
export const REPORT_SCHEMA = "context-hygiene-report/1";

/** 교체안 스키마 식별자 */
export const PROPOSAL_SCHEMA = "context-hygiene-proposal/1";

/** 라벨링 큐 스키마 식별자 */
export const LABEL_SCHEMA = "context-hygiene-label/1";

/** 일일 게이트 스키마 식별자 */
export const GATE_SCHEMA = "context-hygiene-gate/1";

/** 알림 상태 스키마 식별자 */
export const NOTIFIED_SCHEMA = "context-hygiene-notified/1";

/** 정책 limits 항목별 허용 범위 (양의 안전 정수 + 절대 상한) */
const POLICY_LIMIT_BOUNDS = Object.freeze({
  scanMaxFileBytes: Object.freeze({ min: 1, max: 10 * 1024 * 1024 }),
  gateMaxFileBytes: Object.freeze({ min: 1, max: 1 * 1024 * 1024 }),
  gateMaxTotalBytes: Object.freeze({ min: 1, max: 10 * 1024 * 1024 }),
  gateMaxDurationMs: Object.freeze({ min: 1, max: 5000 }),
  maxUnitChars: Object.freeze({ min: 64, max: 262144 }),
  claudeMemRowLimit: Object.freeze({ min: 1, max: 50000 }),
  claudeMemSampleIdLimit: Object.freeze({ min: 1, max: 20 }),
  defaultSinceDays: Object.freeze({ min: 1, max: 3650 }),
  defaultLabelMax: Object.freeze({ min: 1, max: 10000 }),
});

/** Q4 기준선 필수 개발 라우팅 역할 목록 (`ops` 포함) */
const Q4_DEV_ROLES = Object.freeze(["orchestrator", "core", "ui", "reviewer", "ops"]);

/** 기본 정책 기준선 (`--policy <json>`으로 기준선 재정의 가능) */
export const DEFAULT_POLICY = Object.freeze({
  policyVersion: "2026-12-31",
  q4Baseline: Object.freeze({
    project: "gon-stock03",
    devRoles: Object.freeze({
      orchestrator: "bot:dev-orchestrator",
      core: "bot:dev-core",
      ui: "bot:dev-core",
      reviewer: "bot:dev-reviewer",
      ops: "bot:dev-core",
    }),
    regularOpsBots: Object.freeze(["gon-stock03-ops", "gon-stock03-analyst"]),
    dedicatedDevBots: Object.freeze([
      "gon-stock03-orchestrator",
      "gon-stock03-core",
      "gon-stock03-ui",
      "gon-stock03-reviewer",
    ]),
  }),
  limits: Object.freeze({
    scanMaxFileBytes: 10 * 1024 * 1024,
    gateMaxFileBytes: 1 * 1024 * 1024,
    gateMaxTotalBytes: 10 * 1024 * 1024,
    gateMaxDurationMs: 5000,
    maxUnitChars: 32768,
    claudeMemRowLimit: 5000,
    claudeMemSampleIdLimit: 20,
    defaultSinceDays: 14,
    defaultLabelMax: 200,
  }),
  claudeMem: Object.freeze({
    knownRepos: Object.freeze(["gon-stock03", "gon-orca-bots", "orca-chat-tts", "ai-dev-atlas"]),
  }),
  proposalTemplates: Object.freeze({
    P1: Object.freeze({
      memory:
        "- <적용일> PR 병합 후에는 ① PR `MERGED` 및 자식 워크트리 `HEAD`=`headRefOid`(또는 patchId 일치) ② 활성 터미널 0 ③ 미커밋·미추적 변경 0을 모두 확인하고, 자기가 만든 자식 워크트리만 `orca worktree rm --worktree id:<worktree-id> --delete-branch`로 정리한다. `--force`와 `git branch -D`는 쓰지 않으며, 하나라도 불일치하거나 Orca가 브랜치를 보존하면 그대로 두고 총괄에 알린다(봇 홈·메인 워크트리 삭제 금지, `memory/session-protocol.md`).",
      bot_note:
        "**단, 자식 Git 워크트리는 `worker-auto-release`가 삭제하지 않는다. PR 병합 후 ① `MERGED` 및 `HEAD`=`headRefOid`(또는 patchId 일치) ② 활성 터미널 0 ③ 미커밋·미추적 변경 0을 모두 확인하고, 자기가 만든 워크트리만 `orca worktree rm --worktree id:<repo-id>::<child-path> --delete-branch`로 정리한다. `--force`와 `git branch -D`는 쓰지 않는다. 확인에 실패하거나 브랜치가 보존되면 삭제하지 말고 보고한다. 원격 브랜치는 저장소 정책이나 별도 승인에 따라 정리한다.**",
    }),
    P2: Object.freeze({
      sonnet:
        "1순위 Codex(Plus/Pro `weekly > 20%` & `5h > 20%`) `--agent codex --model gpt-6.3-astra --effort high`(non-pro `high` 상한 고정) 워커로 교차 감사한다. Codex `<= 20%` 시 2순위 무료 3P `--agent antigravity --model claude-opus-5-5-high --effort high --settings '{\"useG1Credits\":false}'`(`3p-weekly >= 0.25` & `3p-5h >= 0.20`, `allow3pSonnet: false` Sonnet 5.5 퇴출), 3P 미충족 시 3순위 `--agent antigravity --model gemini-4-carbon-high --effort high`(작성자가 `gemini-4-carbon*`인 경우에만 `gemini-4-neon-xhigh` [`--effort` 생략, `5h < 35%` 시 `gemini-4-neon-high`] 반전)를 사용하며, 작성자가 Gemini 계열인 경우 판정문에 **동일 가문 폴백 감사**임을 명시하고 Track A / 소유자 확인 가드를 유지한다.",
      opus:
        "1순위 Codex(Plus/Pro `weekly > 20%` & `5h > 20%`) `--agent codex --model gpt-6.3-astra --effort high`(non-pro `high` 상한, `pro` 고위험만 `xhigh` 허용) 워커로 적대적 심층 감사를 수행한다. Codex `<= 20%` 시 2순위 무료 3P `--agent antigravity --model claude-opus-5-5-high --effort high --settings '{\"useG1Credits\":false}'`(`3p-weekly >= 0.25` & `3p-5h >= 0.20`, `allow3pSonnet: false`), 3P 미충족 시 3순위 `--agent antigravity --model gemini-4-carbon-high --effort high`(작성자가 `gemini-4-carbon*`인 경우에만 `gemini-4-neon-xhigh` [`--effort` 생략, `5h < 35%` 시 `gemini-4-neon-high`] 반전)를 사용하며, 작성자가 Gemini 계열인 경우 판정문에 **동일 가문 폴백 감사**임을 명시하고 Track A / 소유자 확인 가드를 유지한다.",
    }),
    P3: Object.freeze({
      dev_orchestrator_memory:
        "- <적용일> 소유자 Q4 확정: `gon-stock03`의 개발·PR·리뷰는 `dev-*`가, 장전·장후 정기 작업은 전용 `ops`·`analyst` 봇이 맡는다. 라우팅 적용 여부는 배포된 프로필과 라우터 결과로 확인하며, KIS 단일 잠금(`/tmp/gon-stock03-kis.lock`)과 실거래·4303/4304·SQLite 원장 Hard Gate를 준수한다.",
      factory_memory:
        "- <적용일> 범용 봇의 `SOUL.md`·설정에는 근거 없는 프로젝트 전용 규칙을 넣지 않는다. 단, 확정된 안전 경계와 라우팅은 명시한다. `gon-stock03`은 개발·PR·리뷰를 `dev-*`가, 장전·장후 정기 작업을 전용 `ops`·`analyst` 봇이 맡는다(소유자 Q4 확정, 이전 \"방안 B\" 대체).",
    }),
    P4: Object.freeze({
      panel: "Gemini 4 Carbon/Neon × Codex GPT-6.3-Astra / Claude Opus 5.5",
    }),
  }),
});

/** 심각도 정렬 우선순위 (낮을수록 우선) */
const SEVERITY_RANK = Object.freeze({
  critical: 0,
  high: 1,
  warning: 2,
  info: 3,
});

/** 허용된 검사 계층 */
const ALLOWED_LAYERS = new Set(["docs", "native", "claude-mem"]);

/** 라벨링 큐 자동 내보내기가 허용된 레이어 (global·native·claude_mem·journal·item은 영구 차단) */
const EXPORTABLE_LABEL_LAYERS = new Set(["memory", "soul", "skill", "bot_note", "template", "routing"]);

/** `critical` 탐지가 가능해 비-ENOENT 오류 시 반드시 complete:false로 강등해야 하는 레이어 */
const CRITICAL_CAPABLE_LAYERS = new Set(["soul", "memory", "skill", "bot_note", "template", "atlas"]);

/** 명시적 타임존 오프셋(`Z` 또는 `±HH:MM`) 필수 ISO-8601 정규식 */
const STRICT_ISO_TZ_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):(\d{2}))$/;

/** SHA-256 64자리 16진수 정규식 */
const SHA256_RE = /^[a-f0-9]{64}$/;

/** CH009 허용 Item ID 형식 */
const SAFE_ITEM_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

/** 상태 저장소 상대 세그먼트 */
const STATE_JAIL_SEGMENTS = Object.freeze([".local", "state", "gon-orca-bots", "context-hygiene"]);

/** PR-A 범위에서 금지된 변경 계열 서브커맨드 목록 */
const FORBIDDEN_SUBCOMMANDS = new Set(["apply", "delete", "forget", "fix", "write", "prune-memory"]);

/**
 * 로케일에 비의존적인 고정 코드포인트 문자열 비교기 (`localeCompare` 금지).
 * @param {string | null | undefined} a
 * @param {string | null | undefined} b
 * @returns {number}
 */
function cmpStr(a, b) {
  const sa = String(a ?? "");
  const sb = String(b ?? "");
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/**
 * 구조화된 안전 에러 객체를 생성한다(경로·원문 미포함 고정 메시지만 허용).
 * @param {string} code
 * @param {string} message
 * @returns {Error & { code: string, isSafeContextHygieneError: boolean }}
 */
function makeError(code, message) {
  const err = /** @type {Error & { code: string, isSafeContextHygieneError: boolean }} */ (new Error(message));
  err.code = code;
  err.isSafeContextHygieneError = true;
  return err;
}

/**
 * 결정론적 키 정렬 직렬화 문자열을 반환한다(정책 해시 계산용).
 * @param {any} value
 * @returns {string}
 */
function canonicalJsonStringify(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJsonStringify(v)).join(",")}]`;
  }
  const keys = Object.keys(value).sort(cmpStr);
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(value[k])}`).join(",")}}`;
}

/**
 * 정책 객체의 결정론적 SHA-256 해시를 계산한다.
 * @param {any} policy
 * @returns {string}
 */
function computePolicySha256(policy) {
  return sha256Hex(canonicalJsonStringify(policy));
}

/**
 * CLI 수치 옵션을 순수 10진 양의 정수(`/^[1-9]\d*$/`)와 상한으로 엄격 검증한다.
 * @param {string} raw
 * @param {number} maxVal
 * @param {string} errCode
 * @param {string} errMsg
 * @returns {number}
 */
function parseStrictPositiveDecInt(raw, maxVal, errCode, errMsg) {
  if (typeof raw !== "string" || !/^[1-9]\d*$/.test(raw)) {
    throw makeError(errCode, errMsg);
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < 1 || num > maxVal) {
    throw makeError(errCode, errMsg);
  }
  return num;
}

/**
 * 타임존 오프셋 포함 ISO-8601 문자열을 엄격 검증하고 epoch 밀리초를 반환한다.
 * @param {string} raw
 * @returns {{ iso: string, ms: number }}
 */
function parseStrictIsoWithTz(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw makeError("INVALID_AS_OF", "--as-of 인자는 타임존 오프셋이 포함된 ISO8601 문자열이어야 합니다.");
  }
  const s = raw.trim();
  const m = STRICT_ISO_TZ_RE.exec(s);
  if (!m) {
    throw makeError("INVALID_AS_OF", "--as-of 형식이 올바르지 않습니다(Z 또는 ±HH:MM 필수).");
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = m[6] ? Number(m[6]) : 0;
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) {
    throw makeError("INVALID_AS_OF", "--as-of 날짜/시각 범위가 올바르지 않습니다.");
  }
  if (m[8] !== "Z") {
    const tzH = Number(m[10]);
    const tzM = Number(m[11]);
    if (tzH > 23 || tzM > 59) {
      throw makeError("INVALID_AS_OF", "--as-of 타임존 오프셋 범위가 올바르지 않습니다.");
    }
  }
  // 달력 일수 정합성 검증 (예: 2월 30일 거부)
  const checkUtc = new Date(Date.UTC(year, month - 1, day));
  if (
    checkUtc.getUTCFullYear() !== year ||
    checkUtc.getUTCMonth() !== month - 1 ||
    checkUtc.getUTCDate() !== day
  ) {
    throw makeError("INVALID_AS_OF", "--as-of 달력 날짜가 존재하지 않습니다.");
  }
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) {
    throw makeError("INVALID_AS_OF", "--as-of 파싱에 실패했습니다.");
  }
  return { iso: s, ms };
}

/**
 * 비교·지문 계산용 NFC 및 공백 정규화를 수행한다.
 * @param {string} text
 * @returns {string}
 */
function normalizeForCompare(text) {
  return String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * CRLF를 LF로 통일한 줄 배열을 반환한다(1-based 줄 번호 매핑용).
 * @param {string} rawText
 * @returns {string[]}
 */
function splitLinesNormalized(rawText) {
  return String(rawText ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
}

/**
 * 1-based `[startLine, endLine]` 구간의 원문 문자열을 추출한다.
 * @param {string} rawText
 * @param {number} startLine
 * @param {number} [endLine]
 * @returns {string | null}
 */
function extractUnitRawText(rawText, startLine, endLine = startLine) {
  const lines = splitLinesNormalized(rawText);
  if (
    !Number.isInteger(startLine) ||
    !Number.isInteger(endLine) ||
    startLine < 1 ||
    endLine < startLine ||
    endLine > lines.length
  ) {
    return null;
  }
  return lines.slice(startLine - 1, endLine).join("\n");
}

/**
 * 절대 경로를 홈 상대 경로(`~/...`) 또는 저장소 상대 경로(`<repo>/...`)로 변환한다.
 * @param {string} absPath
 * @param {string} homeDir
 * @param {string} repoRoot
 * @returns {string}
 */
function toDisplayPath(absPath, homeDir, repoRoot) {
  const resolvedAbs = path.resolve(absPath);
  const resolvedHome = path.resolve(homeDir);
  const resolvedRepo = path.resolve(repoRoot);

  const relHome = path.relative(resolvedHome, resolvedAbs);
  if (relHome && !relHome.startsWith("..") && !path.isAbsolute(relHome)) {
    return `~/${relHome.split(path.sep).join("/")}`;
  }
  const relRepo = path.relative(resolvedRepo, resolvedAbs);
  if (relRepo && !relRepo.startsWith("..") && !path.isAbsolute(relRepo)) {
    return `<repo>/${relRepo.split(path.sep).join("/")}`;
  }
  return `<external>/${path.basename(resolvedAbs)}`;
}

/**
 * 보고서 표시 경로(`~/...` 또는 `<repo>/...`)를 안전하게 디스크 절대 경로로 역해석한다.
 * 경로 탈출(`..`)과 중간 심볼릭 링크를 차단한다.
 * @param {string} displayPath
 * @param {string} homeDir
 * @param {string} repoRoot
 * @returns {string | null}
 */
function resolveDisplayPathSafe(displayPath, homeDir, repoRoot) {
  if (typeof displayPath !== "string" || !displayPath || displayPath.includes("\0")) return null;
  let baseDir = null;
  let relPart = null;
  if (displayPath.startsWith("~/")) {
    baseDir = path.resolve(homeDir);
    relPart = displayPath.slice(2);
  } else if (displayPath.startsWith("<repo>/")) {
    baseDir = path.resolve(repoRoot);
    relPart = displayPath.slice("<repo>/".length);
  } else {
    return null;
  }
  if (!relPart || relPart.startsWith("/")) return null;
  const segments = relPart.split("/").filter((s) => s.length > 0);
  if (segments.length === 0 || segments.some((seg) => seg === "." || seg === "..")) {
    return null;
  }
  let baseReal;
  try {
    baseReal = realpathSync(baseDir);
  } catch {
    return null;
  }
  let cur = baseReal;
  for (const seg of segments) {
    cur = path.join(cur, seg);
    let st;
    try {
      st = lstatSync(cur);
    } catch {
      return null;
    }
    if (st.isSymbolicLink()) return null;
  }
  const relCheck = path.relative(baseReal, cur);
  if (!relCheck || relCheck.startsWith("..") || path.isAbsolute(relCheck)) return null;
  return cur;
}

/**
 * 경로 구성 요소에 심볼릭 링크나 비정규 파일이 없는지 검증하고 제한 크기 내에서 안전하게 읽는다.
 * @param {string} absPath
 * @param {string} rootBoundary
 * @param {{ maxFileBytes?: number, budget?: { totalBytes: number, maxTotalBytes: number, startedAt: number, maxDurationMs: number } }} [opts]
 * @returns {{ ok: true, buffer: Buffer, text: string, sha256: string, size: number } | { ok: false, reason: string }}
 */
function safeReadFileInBoundary(absPath, rootBoundary, opts = {}) {
  const budget = opts.budget;
  if (budget && Date.now() - budget.startedAt > budget.maxDurationMs) {
    return { ok: false, reason: "TIME_LIMIT_EXCEEDED" };
  }

  let boundaryReal;
  try {
    boundaryReal = realpathSync(path.resolve(rootBoundary));
  } catch {
    return { ok: false, reason: "ROOT_UNAVAILABLE" };
  }

  const resolvedAbs = path.resolve(absPath);
  const resolvedBoundary = path.resolve(rootBoundary);
  let targetMapped = resolvedAbs;
  if (resolvedAbs === resolvedBoundary || resolvedAbs.startsWith(`${resolvedBoundary}${path.sep}`)) {
    targetMapped = path.join(boundaryReal, path.relative(resolvedBoundary, resolvedAbs));
  }
  const rel = path.relative(boundaryReal, targetMapped);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
    return { ok: false, reason: "OUTSIDE_BOUNDARY" };
  }

  // 모든 중간 세그먼트에 심볼릭 링크 차단
  const parts = rel.split(path.sep);
  let cur = boundaryReal;
  for (let i = 0; i < parts.length; i += 1) {
    cur = path.join(cur, parts[i]);
    let st;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err && err.code === "ENOENT") return { ok: false, reason: "NOT_FOUND" };
      return { ok: false, reason: "STAT_ERROR" };
    }
    if (st.isSymbolicLink()) return { ok: false, reason: "SYMLINK_FORBIDDEN" };
    if (i < parts.length - 1) {
      if (!st.isDirectory()) return { ok: false, reason: "NOT_A_DIRECTORY" };
    } else {
      if (!st.isFile()) return { ok: false, reason: "NON_REGULAR_FILE" };
      const maxFileBytes = opts.maxFileBytes ?? DEFAULT_POLICY.limits.scanMaxFileBytes;
      if (st.size > maxFileBytes) return { ok: false, reason: "FILE_SIZE_LIMIT_EXCEEDED" };
      if (budget && budget.totalBytes + st.size > budget.maxTotalBytes) {
        return { ok: false, reason: "TOTAL_SIZE_LIMIT_EXCEEDED" };
      }
    }
  }

  try {
    const { buffer, size } = readRegularFileNoFollow(cur);
    const maxFileBytes = opts.maxFileBytes ?? DEFAULT_POLICY.limits.scanMaxFileBytes;
    if (size > maxFileBytes) return { ok: false, reason: "FILE_SIZE_LIMIT_EXCEEDED" };
    if (budget) {
      if (budget.totalBytes + size > budget.maxTotalBytes) {
        return { ok: false, reason: "TOTAL_SIZE_LIMIT_EXCEEDED" };
      }
      budget.totalBytes += size;
      if (Date.now() - budget.startedAt > budget.maxDurationMs) {
        return { ok: false, reason: "TIME_LIMIT_EXCEEDED" };
      }
    }
    return {
      ok: true,
      buffer,
      text: buffer.toString("utf8"),
      sha256: sha256Hex(buffer),
      size,
    };
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String(err.code) : "READ_ERROR";
    if (code === "ENOENT") return { ok: false, reason: "NOT_FOUND" };
    if (code === "SYMLINK_FORBIDDEN" || code === "ELOOP") return { ok: false, reason: "SYMLINK_FORBIDDEN" };
    if (code === "NON_REGULAR_FILE") return { ok: false, reason: "NON_REGULAR_FILE" };
    return { ok: false, reason: "READ_ERROR" };
  }
}

/**
 * 쓰기 경로가 `<home>/.local/state/gon-orca-bots/context-hygiene` 감옥 내부인지 엄격 검증한다.
 * 경로 탈출(`..`), 심볼릭 링크 구성 요소, 비정규 대상 파일을 차단한다.
 *
 * @param {string} rawTargetPath
 * @param {string} homeDir
 * @param {{ allowJailRootItself?: boolean }} [opts]
 * @returns {{ jailRoot: string, targetPath: string, relSegments: string[] }}
 */
function assertPathInStateJail(rawTargetPath, homeDir, opts = {}) {
  if (typeof rawTargetPath !== "string" || !rawTargetPath.trim() || rawTargetPath.includes("\0")) {
    throw makeError("INVALID_WRITE_PATH", "쓰기 경로가 비어 있거나 잘못되었습니다.");
  }
  const rawSegments = rawTargetPath.split(/[\\/]+/);
  if (rawSegments.includes("..")) {
    throw makeError("PATH_TRAVERSAL_FORBIDDEN", "쓰기 경로에 상위 디렉터리 이동('..')은 허용되지 않습니다.");
  }

  const homeAbs = path.resolve(homeDir);
  let homeReal;
  try {
    homeReal = realpathSync(homeAbs);
  } catch {
    throw makeError("HOME_UNAVAILABLE", "기준 홈 디렉터리가 존재하지 않습니다.");
  }

  const absTarget = path.resolve(rawTargetPath);
  let mappedTarget = absTarget;
  if (absTarget === homeAbs || absTarget.startsWith(`${homeAbs}${path.sep}`)) {
    mappedTarget = path.join(homeReal, path.relative(homeAbs, absTarget));
  }

  const jailRoot = path.join(homeReal, ...STATE_JAIL_SEGMENTS);
  const relFromJail = path.relative(jailRoot, mappedTarget);
  if (relFromJail.startsWith("..") || path.isAbsolute(relFromJail)) {
    throw makeError("OUTSIDE_STATE_JAIL", "쓰기 경로가 허용된 상태 폴더 경계를 벗어났습니다.");
  }
  if (!opts.allowJailRootItself && !relFromJail) {
    throw makeError("OUTSIDE_STATE_JAIL", "파일 쓰기 경로는 상태 폴더 하위 파일이어야 합니다.");
  }

  const relSegments = relFromJail ? relFromJail.split(path.sep).filter(Boolean) : [];
  const allSegments = [...STATE_JAIL_SEGMENTS, ...relSegments];

  // 홈 루트부터 대상 경로까지 존재하는 모든 세그먼트에 심볼릭 링크/비정규 파일 금지
  let cur = homeReal;
  for (let i = 0; i < allSegments.length; i += 1) {
    cur = path.join(cur, allSegments[i]);
    let st = null;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        // 존재하지 않는 이후 세그먼트는 생성 예정이므로 종료
        break;
      }
      throw makeError("STAT_ERROR", "쓰기 경로 상태를 확인할 수 없습니다.");
    }
    if (st.isSymbolicLink()) {
      throw makeError("SYMLINK_FORBIDDEN", "쓰기 경로에 심볼릭 링크가 포함되어 거부되었습니다.");
    }
    const isLast = i === allSegments.length - 1;
    if (!isLast && !st.isDirectory()) {
      throw makeError("NOT_A_DIRECTORY", "쓰기 경로의 중간 구성 요소가 디렉터리가 아닙니다.");
    }
    if (isLast && !st.isDirectory() && !st.isFile()) {
      throw makeError("NON_REGULAR_FILE", "FIFO·소켓·장치 등 비정규 파일 경로는 거부됩니다.");
    }
  }

  return {
    jailRoot,
    targetPath: mappedTarget,
    relSegments,
  };
}

/**
 * 상태 감옥 하위의 디렉터리를 `0700` 권한으로 심볼릭 링크 없이 생성한다.
 * @param {string} dirPath
 * @param {string} homeDir
 * @returns {string}
 */
function ensureJailDir0700(dirPath, homeDir) {
  const { targetPath, relSegments } = assertPathInStateJail(dirPath, homeDir, {
    allowJailRootItself: true,
  });
  const homeReal = realpathSync(path.resolve(homeDir));
  const allSegments = [...STATE_JAIL_SEGMENTS, ...relSegments];
  let cur = homeReal;
  for (let i = 0; i < allSegments.length; i += 1) {
    cur = path.join(cur, allSegments[i]);
    const inJailTree = i >= STATE_JAIL_SEGMENTS.length - 1;
    let st = null;
    try {
      st = lstatSync(cur);
    } catch (err) {
      if (err && err.code === "ENOENT") {
        mkdirSync(cur, { mode: inJailTree ? 0o700 : 0o755 });
        if (inJailTree) chmodSync(cur, 0o700);
        continue;
      }
      throw makeError("MKDIR_ERROR", "상태 디렉터리 생성에 실패했습니다.");
    }
    if (st.isSymbolicLink()) {
      throw makeError("SYMLINK_FORBIDDEN", "디렉터리 경로에 심볼릭 링크가 감지되었습니다.");
    }
    if (!st.isDirectory()) {
      throw makeError("NOT_A_DIRECTORY", "디렉터리 생성 위치에 일반 파일이 존재합니다.");
    }
    if (inJailTree) {
      chmodSync(cur, 0o700);
    }
  }
  return targetPath;
}

/**
 * 버퍼 전체가 디스크에 기록될 때까지 `writeSync`를 반복 호출한다(부분 쓰기 방지).
 * @param {number} fd
 * @param {Buffer} buf
 */
function writeAllSync(fd, buf) {
  let offset = 0;
  while (offset < buf.length) {
    const written = writeSync(fd, buf, offset, buf.length - offset, offset);
    if (!Number.isInteger(written) || written <= 0) {
      throw makeError("SHORT_WRITE", "파일 기록 중 부분 쓰기가 발생했습니다.");
    }
    offset += written;
  }
}

/**
 * `notified.json` 경로를 원시 입력 단계(`path.resolve` 전)에서 검증하고 파일명을 `notified.json`으로 고정한다.
 * @param {string} rawNotifiedPath
 * @param {string} homeDir
 * @returns {{ jailRoot: string, targetPath: string, relSegments: string[] }}
 */
function assertValidNotifiedPath(rawNotifiedPath, homeDir) {
  const res = assertPathInStateJail(rawNotifiedPath, homeDir, { allowJailRootItself: false });
  if (path.basename(res.targetPath) !== "notified.json") {
    throw makeError("INVALID_NOTIFIED_FILENAME", "알림 상태 파일 이름은 notified.json으로 고정되어야 합니다.");
  }
  return res;
}

/**
 * 상태 감옥 하위에 새 파일을 `0600` 권한으로 덮어쓰기 없이(`O_EXCL | O_NOFOLLOW`) 원자적으로 기록한다.
 * @param {string} filePath
 * @param {string | Buffer} content
 * @param {string} homeDir
 * @returns {string}
 */
function writeNewFileInJail0600(filePath, content, homeDir) {
  const { targetPath } = assertPathInStateJail(filePath, homeDir, { allowJailRootItself: false });
  ensureJailDir0700(path.dirname(targetPath), homeDir);

  let st = null;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if (!err || err.code !== "ENOENT") {
      throw makeError("STAT_ERROR", "대상 파일 상태를 확인할 수 없습니다.");
    }
  }
  if (st) {
    if (st.isSymbolicLink()) throw makeError("SYMLINK_FORBIDDEN", "심볼릭 링크 대상은 거부됩니다.");
    if (!st.isFile()) throw makeError("NON_REGULAR_FILE", "비정규 파일 대상은 거부됩니다.");
    throw makeError("FILE_ALREADY_EXISTS", "기존 파일 덮어쓰기는 허용되지 않습니다.");
  }

  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW || 0);
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(String(content), "utf8");
  const fd = openSync(targetPath, flags, 0o600);
  try {
    writeAllSync(fd, buf);
    fchmodSync(fd, 0o600);
  } finally {
    closeSync(fd);
  }
  return targetPath;
}

/**
 * `notified.json` 전용: 같은 폴더 임시 파일에 `0600`으로 기록한 뒤 atomic rename으로 교체한다.
 * @param {string} filePath
 * @param {string} content
 * @param {string} homeDir
 * @returns {string}
 */
function atomicWriteNotifiedFile0600(filePath, content, homeDir) {
  const { targetPath } = assertValidNotifiedPath(filePath, homeDir);
  const dir = ensureJailDir0700(path.dirname(targetPath), homeDir);

  let st = null;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if (!err || err.code !== "ENOENT") {
      throw makeError("STAT_ERROR", "알림 상태 파일 확인에 실패했습니다.");
    }
  }
  if (st) {
    if (st.isSymbolicLink()) throw makeError("SYMLINK_FORBIDDEN", "알림 상태 파일이 심볼릭 링크입니다.");
    if (!st.isFile()) throw makeError("NON_REGULAR_FILE", "알림 상태 파일이 정규 파일이 아닙니다.");
  }

  const tmpName = `.notified.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  const flags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    (fsConstants.O_NOFOLLOW || 0);
  const buf = Buffer.from(content, "utf8");
  let created = false;
  try {
    const fd = openSync(tmpPath, flags, 0o600);
    created = true;
    try {
      writeAllSync(fd, buf);
      fchmodSync(fd, 0o600);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, targetPath);
    chmodSync(targetPath, 0o600);
    return targetPath;
  } catch (err) {
    if (created) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // 정리 실패 무시
      }
    }
    throw err;
  }
}

/**
 * 정책 `limits` 객체의 모든 항목이 양의 안전 정수 및 절대 상한 이내인지 검증하고 병합 결과를 반환한다.
 * @param {any} rawLimits
 * @returns {Record<string, number>}
 */
function validatePolicyLimits(rawLimits) {
  if (rawLimits === undefined) {
    return { ...DEFAULT_POLICY.limits };
  }
  if (!rawLimits || typeof rawLimits !== "object" || Array.isArray(rawLimits)) {
    throw makeError("INVALID_POLICY_LIMITS", "정책 limits는 JSON 객체여야 합니다.");
  }
  /** @type {Record<string, number>} */
  const merged = { ...DEFAULT_POLICY.limits };
  for (const [key, val] of Object.entries(rawLimits)) {
    if (!Object.hasOwn(POLICY_LIMIT_BOUNDS, key)) {
      throw makeError("INVALID_POLICY_LIMITS", "정책 limits에 지원하지 않는 한도 항목이 포함되었습니다.");
    }
    const bounds = POLICY_LIMIT_BOUNDS[key];
    if (typeof val !== "number" || !Number.isSafeInteger(val) || val < bounds.min || val > bounds.max) {
      throw makeError("INVALID_POLICY_LIMITS", `정책 limits.${key} 값이 허용 범위를 벗어났습니다.`);
    }
    merged[key] = val;
  }
  return merged;
}

/**
 * 정책 JSON 객체의 스키마와 한도 경계를 엄격 검증하고 정규화해 반환한다.
 * 필수 항목(`policyVersion`, `q4Baseline.devRoles`)을 검증하며, 생략된 선택 섹션은 `DEFAULT_POLICY` 기본값을 따른다.
 * @param {any} raw
 * @returns {any}
 */
function validatePolicy(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw makeError("INVALID_POLICY", "정책 파일은 JSON 객체여야 합니다.");
  }
  if (typeof raw.policyVersion !== "string" || !raw.policyVersion.trim()) {
    throw makeError("INVALID_POLICY", "정책에 policyVersion 문자열이 필요합니다.");
  }
  if (!raw.q4Baseline || typeof raw.q4Baseline !== "object" || Array.isArray(raw.q4Baseline) || !raw.q4Baseline.devRoles) {
    throw makeError("INVALID_POLICY", "정책에 q4Baseline.devRoles가 필요합니다.");
  }
  const devRoles = raw.q4Baseline.devRoles;
  if (!devRoles || typeof devRoles !== "object" || Array.isArray(devRoles)) {
    throw makeError("INVALID_POLICY", "정책 q4Baseline.devRoles는 객체여야 합니다.");
  }
  for (const role of Q4_DEV_ROLES) {
    if (typeof devRoles[role] !== "string" || !devRoles[role].trim()) {
      throw makeError("INVALID_POLICY", `정책 q4Baseline.devRoles.${role} 값이 필요합니다.`);
    }
  }
  for (const arrField of ["regularOpsBots", "dedicatedDevBots"]) {
    if (raw.q4Baseline[arrField] !== undefined) {
      if (
        !Array.isArray(raw.q4Baseline[arrField]) ||
        raw.q4Baseline[arrField].some((x) => typeof x !== "string" || !x.trim())
      ) {
        throw makeError("INVALID_POLICY", `정책 q4Baseline.${arrField}는 문자열 배열이어야 합니다.`);
      }
    }
  }

  const limits = validatePolicyLimits(raw.limits);

  if (raw.claudeMem !== undefined) {
    if (!raw.claudeMem || typeof raw.claudeMem !== "object" || Array.isArray(raw.claudeMem)) {
      throw makeError("INVALID_POLICY", "정책 claudeMem은 JSON 객체여야 합니다.");
    }
    if (
      raw.claudeMem.knownRepos !== undefined &&
      (!Array.isArray(raw.claudeMem.knownRepos) ||
        raw.claudeMem.knownRepos.some((x) => typeof x !== "string" || !x.trim()))
    ) {
      throw makeError("INVALID_POLICY", "정책 claudeMem.knownRepos는 문자열 배열이어야 합니다.");
    }
  }

  /** @type {Record<string, Record<string, string>>} */
  const proposalTemplates = {
    P1: { ...DEFAULT_POLICY.proposalTemplates.P1 },
    P2: { ...DEFAULT_POLICY.proposalTemplates.P2 },
    P3: { ...DEFAULT_POLICY.proposalTemplates.P3 },
    P4: { ...DEFAULT_POLICY.proposalTemplates.P4 },
  };
  if (raw.proposalTemplates !== undefined) {
    if (!raw.proposalTemplates || typeof raw.proposalTemplates !== "object" || Array.isArray(raw.proposalTemplates)) {
      throw makeError("INVALID_POLICY", "정책 proposalTemplates는 JSON 객체여야 합니다.");
    }
    for (const [pk, pVal] of Object.entries(raw.proposalTemplates)) {
      if (!pVal || typeof pVal !== "object" || Array.isArray(pVal)) {
        throw makeError("INVALID_POLICY", "정책 proposalTemplates 항목은 객체여야 합니다.");
      }
      const nextGroup = { ...(proposalTemplates[pk] || {}) };
      for (const [subKey, textVal] of Object.entries(pVal)) {
        if (typeof textVal !== "string" || !textVal.trim()) {
          throw makeError("INVALID_POLICY", "정책 proposalTemplates 문구는 비어 있지 않은 문자열이어야 합니다.");
        }
        nextGroup[subKey] = textVal;
      }
      proposalTemplates[pk] = nextGroup;
    }
  }

  return {
    policyVersion: raw.policyVersion.trim(),
    q4Baseline: {
      project:
        typeof raw.q4Baseline.project === "string" && raw.q4Baseline.project.trim()
          ? raw.q4Baseline.project.trim()
          : DEFAULT_POLICY.q4Baseline.project,
      devRoles: {
        orchestrator: devRoles.orchestrator.trim(),
        core: devRoles.core.trim(),
        ui: devRoles.ui.trim(),
        reviewer: devRoles.reviewer.trim(),
        ops: devRoles.ops.trim(),
      },
      regularOpsBots: raw.q4Baseline.regularOpsBots
        ? raw.q4Baseline.regularOpsBots.map((s) => s.trim())
        : [...DEFAULT_POLICY.q4Baseline.regularOpsBots],
      dedicatedDevBots: raw.q4Baseline.dedicatedDevBots
        ? raw.q4Baseline.dedicatedDevBots.map((s) => s.trim())
        : [...DEFAULT_POLICY.q4Baseline.dedicatedDevBots],
    },
    limits,
    claudeMem: {
      knownRepos: raw.claudeMem?.knownRepos
        ? raw.claudeMem.knownRepos.map((s) => s.trim())
        : [...DEFAULT_POLICY.claudeMem.knownRepos],
    },
    proposalTemplates,
  };
}

/**
 * 정책 파일을 안전하게 로드한다(미지정 시 `DEFAULT_POLICY`).
 * @param {string | undefined} policyPath
 * @returns {any}
 */
function loadPolicy(policyPath) {
  if (!policyPath) return DEFAULT_POLICY;
  let content;
  try {
    content = readRegularFileNoFollow(policyPath).buffer.toString("utf8");
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String(err.code) : "POLICY_READ_ERROR";
    throw makeError(code, "정책 파일을 읽을 수 없습니다.");
  }
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw makeError("INVALID_POLICY_JSON", "정책 파일 JSON 파싱에 실패했습니다.");
  }
  return validatePolicy(parsed);
}

const PURE_NEG_SINGLE_TOKENS = new Set([
  "never",
  "don't",
  "don’t",
  "dont",
  "forbidden",
  "prohibited",
  "disallowed",
  "banned",
  "금지",
  "절대금지",
  "사용금지",
  "실행금지",
]);

const MIXED_POSITIVE_HEADING_TOKENS = new Set([
  "autonomy",
  "allow",
  "allowed",
  "permitted",
  "approval",
  "gates",
  "vs",
  "vs.",
  "자율",
  "허용",
  "가능",
  "승인",
  "권장",
]);

const EXCEPTION_HEADING_TOKENS = new Set(["예외", "예외사항", "exception", "exceptions", "금지해제"]);

/** 헤딩 제목 분류·보관 최대 문자 수 (초대형 헤딩에서의 2차 시간·메모리 증폭 차단) */
const MAX_HEADING_TITLE_CHARS = 4096;

/**
 * 헤딩 토큰 양 끝의 Markdown 장식·따옴표 문자를 O(n) 문자 단위 루프로 제거한다(정규식 2차 백트래킹 금지).
 * @param {string} token
 * @returns {string}
 */
function trimHeadingTokenLinear(token) {
  let s = 0;
  let e = token.length;
  const isTrimChar = (cc) =>
    cc === 96 /* '`' */ ||
    cc === 42 /* '*' */ ||
    cc === 95 /* '_' */ ||
    cc === 34 /* '"' */ ||
    cc === 39 /* "'" */ ||
    cc === 0x2018 /* '‘' */ ||
    cc === 0x2019 /* '’' */ ||
    cc === 0x201c /* '“' */ ||
    cc === 0x201d; /* '”' */
  while (s < e && isTrimChar(token.charCodeAt(s))) s += 1;
  while (e > s && isTrimChar(token.charCodeAt(e - 1))) e -= 1;
  return token.slice(s, e).toLowerCase();
}

/**
 * Markdown 헤딩을 토큰 전체 일치 기준으로 분류한다(하이픈 결합어 예: `Never-merged`는 한 토큰으로 유지).
 * - `"예외"`/`"Exception"`/`"금지 해제"` 포함 헤딩은 부정 헤딩에서 제외하고 상위 부정 스코프도 해제한다.
 * - 순수 부정 헤딩(`## Never`, `## Safety & Never`, `### 절대 금지`)은 `"pure_negative"`,
 *   혼합 헤딩(`## Autonomy vs Approval Gates & Never`)은 `"mixed_negative"`로 구분한다.
 * - 2차 시간 백트래킹 방지를 위해 헤딩 길이를 `MAX_HEADING_TITLE_CHARS`로 제한하고 문자 단위 trim 루프를 사용한다.
 *
 * @param {string} headingTitle
 * @returns {{ negativeKind: "none" | "pure_negative" | "mixed_negative", resetsNegativeScope: boolean }}
 */
function classifyHeadingNegativity(headingTitle) {
  const rawTitle = String(headingTitle ?? "");
  const boundedTitle = rawTitle.length > MAX_HEADING_TITLE_CHARS ? rawTitle.slice(0, MAX_HEADING_TITLE_CHARS) : rawTitle;
  const norm = normalizeForCompare(boundedTitle);
  if (!norm) return { negativeKind: "none", resetsNegativeScope: false };
  if (/금지\s*해제/.test(norm)) return { negativeKind: "none", resetsNegativeScope: true };

  // 하이픈(-)은 유지하고 공백 및 구분자로만 분리해 `Never-merged`를 한 토큰으로 보존 (양 끝 장식은 O(n) 루프 trim)
  const rawTokens = norm
    .split(/[\s&/·ㆍ|,:()[\]{}—–]+/)
    .map((t) => trimHeadingTokenLinear(t))
    .filter(Boolean);

  if (rawTokens.length === 0) return { negativeKind: "none", resetsNegativeScope: false };

  // 예외/허용 전용 헤딩은 부정 스코프 제외 및 상위 부정 상속 해제
  if (rawTokens.some((t) => EXCEPTION_HEADING_TOKENS.has(t))) {
    return { negativeKind: "none", resetsNegativeScope: true };
  }

  let hasNegativeToken = false;
  let hasStandaloneDo = false;
  for (let i = 0; i < rawTokens.length; i += 1) {
    const tok = rawTokens[i];
    const next = rawTokens[i + 1] || "";
    if (PURE_NEG_SINGLE_TOKENS.has(tok)) {
      hasNegativeToken = true;
    } else if ((tok === "do" || tok === "must") && next === "not") {
      hasNegativeToken = true;
      i += 1;
    } else if ((tok === "절대" || tok === "사용" || tok === "실행") && next === "금지") {
      hasNegativeToken = true;
      i += 1;
    } else if (tok === "do") {
      hasStandaloneDo = true;
    }
  }

  if (!hasNegativeToken) {
    const isExplicitAllowHeading = rawTokens.some(
      (t) => t === "allow" || t === "allowed" || t === "허용" || t === "자율"
    );
    return { negativeKind: "none", resetsNegativeScope: isExplicitAllowHeading };
  }

  const isMixed =
    hasStandaloneDo || rawTokens.some((t) => MIXED_POSITIVE_HEADING_TOKENS.has(t));
  return {
    negativeKind: isMixed ? "mixed_negative" : "pure_negative",
    resetsNegativeScope: false,
  };
}

/**
 * Markdown 헤딩 줄(`#` 1~6개 + 공백 + 제목 + 선택적 닫는 `#`)을 O(n) 문자 단위 루프로 파싱한다.
 * 2차 백트래킹 정규식을 사용하지 않아 200KB 이상의 공백·`#` 반복 입력에서도 선형 시간을 보장한다.
 * @param {string} line
 * @returns {{ level: number, title: string } | null}
 */
function parseHeadingLineLinear(line) {
  const len = line.length;
  let level = 0;
  while (level < len && level < 7 && line.charCodeAt(level) === 35 /* '#' */) {
    level += 1;
  }
  if (level < 1 || level > 6 || level >= len) return null;
  const afterHash = line.charCodeAt(level);
  if (afterHash !== 32 /* ' ' */ && afterHash !== 9 /* '\t' */) return null;
  let start = level + 1;
  while (start < len && (line.charCodeAt(start) === 32 || line.charCodeAt(start) === 9)) {
    start += 1;
  }
  if (start >= len) return null;
  let end = len;
  while (end > start && (line.charCodeAt(end - 1) === 32 || line.charCodeAt(end - 1) === 9)) {
    end -= 1;
  }
  let hashEnd = end;
  while (hashEnd > start && line.charCodeAt(hashEnd - 1) === 35 /* '#' */) {
    hashEnd -= 1;
  }
  if (hashEnd > start) {
    end = hashEnd;
    while (end > start && (line.charCodeAt(end - 1) === 32 || line.charCodeAt(end - 1) === 9)) {
      end -= 1;
    }
  }
  if (end <= start) return null;
  const boundedEnd = end - start > MAX_HEADING_TITLE_CHARS ? start + MAX_HEADING_TITLE_CHARS : end;
  return { level, title: line.slice(start, boundedEnd) };
}

/**
 * 공백만으로 이루어진 빈 줄인지 O(n)으로 판정한다.
 * @param {string} line
 * @returns {boolean}
 */
function isBlankLineLinear(line) {
  for (let i = 0; i < line.length; i += 1) {
    const cc = line.charCodeAt(i);
    if (cc !== 32 && cc !== 9 && cc !== 13 && cc !== 10 && cc !== 12 && cc !== 11) {
      return false;
    }
  }
  return true;
}

/**
 * 펜스 코드 블록 시작 줄(`` ``` `` 또는 `~~~` 3개 이상)을 O(n)으로 파싱한다.
 * @param {string} line
 * @returns {{ charCode: number, len: number } | null}
 */
function parseFenceOpenLinear(line) {
  const len = line.length;
  let i = 0;
  while (i < len && (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9)) i += 1;
  if (i >= len) return null;
  const ch = line.charCodeAt(i);
  if (ch !== 96 /* '`' */ && ch !== 126 /* '~' */) return null;
  let j = i;
  while (j < len && line.charCodeAt(j) === ch) j += 1;
  const fenceLen = j - i;
  if (fenceLen < 3) return null;
  return { charCode: ch, len: fenceLen };
}

/**
 * 펜스 코드 블록 닫는 줄을 O(n)으로 검사한다.
 * @param {string} line
 * @param {number} fenceCharCode
 * @param {number} minLen
 * @returns {boolean}
 */
function isFenceCloseLinear(line, fenceCharCode, minLen) {
  const len = line.length;
  let i = 0;
  while (i < len && (line.charCodeAt(i) === 32 || line.charCodeAt(i) === 9)) i += 1;
  let j = i;
  while (j < len && line.charCodeAt(j) === fenceCharCode) j += 1;
  if (j - i < minLen) return false;
  while (j < len && (line.charCodeAt(j) === 32 || line.charCodeAt(j) === 9)) j += 1;
  return j === len;
}

/**
 * Markdown 목록 항목 시작 줄을 O(n)으로 파싱해 들여쓰기 너비를 반환한다.
 * @param {string} line
 * @returns {{ indent: number } | null}
 */
function parseListItemStartLinear(line) {
  const len = line.length;
  let i = 0;
  let indent = 0;
  while (i < len) {
    const cc = line.charCodeAt(i);
    if (cc === 32) {
      indent += 1;
      i += 1;
    } else if (cc === 9) {
      indent += 2;
      i += 1;
    } else {
      break;
    }
  }
  if (i >= len) return null;
  const cc = line.charCodeAt(i);
  if (cc === 45 /* '-' */ || cc === 42 /* '*' */ || cc === 43 /* '+' */) {
    if (i + 1 < len && (line.charCodeAt(i + 1) === 32 || line.charCodeAt(i + 1) === 9)) {
      return { indent };
    }
    return null;
  }
  if (cc >= 48 && cc <= 57) {
    let j = i;
    while (j < len && line.charCodeAt(j) >= 48 && line.charCodeAt(j) <= 57) j += 1;
    if (
      j < len &&
      (line.charCodeAt(j) === 46 /* '.' */ || line.charCodeAt(j) === 41 /* ')' */) &&
      j + 1 < len &&
      (line.charCodeAt(j + 1) === 32 || line.charCodeAt(j + 1) === 9)
    ) {
      return { indent };
    }
  }
  return null;
}

/**
 * Markdown 표 행(`|...|`) 여부를 O(n)으로 판정한다.
 * @param {string} line
 * @returns {boolean}
 */
function isTableRowLinear(line) {
  let start = 0;
  let end = line.length;
  while (start < end && (line.charCodeAt(start) === 32 || line.charCodeAt(start) === 9)) start += 1;
  while (end > start && (line.charCodeAt(end - 1) === 32 || line.charCodeAt(end - 1) === 9)) end -= 1;
  return end - start >= 3 && line.charCodeAt(start) === 124 && line.charCodeAt(end - 1) === 124;
}

/**
 * Markdown 표 구분선(`| --- | :---: |`) 여부를 O(n)으로 판정한다.
 * @param {string} line
 * @returns {boolean}
 */
function isTableSeparatorLinear(line) {
  const trimmed = line.trim();
  if (!trimmed.includes("|")) return false;
  const inner = trimmed.replace(/^\|/, "").replace(/\|$/, "");
  const cells = inner.split("|");
  if (cells.length < 2) return false;
  for (const cell of cells) {
    const c = cell.trim();
    if (c.length < 3) return false;
    let s = 0;
    let e = c.length;
    if (c.charCodeAt(s) === 58 /* ':' */) s += 1;
    if (e > s && c.charCodeAt(e - 1) === 58 /* ':' */) e -= 1;
    if (e - s < 3) return false;
    for (let k = s; k < e; k += 1) {
      if (c.charCodeAt(k) !== 45 /* '-' */) return false;
    }
  }
  return true;
}

/**
 * 들여쓰기 너비(탭 = 공백 2칸)를 O(n)으로 계산한다.
 * @param {string} line
 * @returns {number}
 */
function measureIndentLinear(line) {
  let indent = 0;
  for (let i = 0; i < line.length; i += 1) {
    const cc = line.charCodeAt(i);
    if (cc === 32) indent += 1;
    else if (cc === 9) indent += 2;
    else break;
  }
  return indent;
}

/**
 * Markdown 문서를 검사 단위(목록 항목+연속 들여쓰기, 문단, 표 행, 펜스 코드 블록)로 분해한다.
 * - 원래 1-based 줄 번호(`line`, `endLine`)를 유지한다.
 * - 펜스 코드 블록은 직전 설명 문장/목록 항목과 줄 범위만 O(1)로 결합한 뒤 종료 시 1회만 결합·해시한다.
 * - `deadlineMs` 시간 예산을 초과하면 즉시 안전 중단하고 `limitExceeded: true`를 반환한다.
 * - 부정 헤딩(`## Never`, `## Safety & Never`, `## 금지`, `### 절대 금지` 등)의 스코프를 하위 항목에 상속한다.
 *
 * @param {string} rawText
 * @param {{ deadlineMs?: number | null }} [opts]
 * @returns {{
 *   units: Array<{
 *     line: number,
 *     endLine: number,
 *     rawText: string,
 *     normalizedText: string,
 *     lineSha256: string,
 *     kind: "list" | "paragraph" | "table" | "code",
 *     hasFencedCode: boolean,
 *     isStandaloneCode: boolean,
 *     inheritedNegativeHeading: boolean,
 *     negativeHeadingKind: "none" | "pure_negative" | "mixed_negative",
 *     headingPath: string[],
 *   }>,
 *   limitExceeded: boolean,
 * }}
 */
function parseMarkdownUnits(rawText, opts = {}) {
  const deadlineMs = typeof opts.deadlineMs === "number" ? opts.deadlineMs : null;
  const isTimedOut = () => deadlineMs !== null && Date.now() > deadlineMs;
  if (isTimedOut()) {
    return { units: [], limitExceeded: true };
  }

  const lines = splitLinesNormalized(rawText);
  /** @type {Array<{ level: number, title: string, negativeKind: "none" | "pure_negative" | "mixed_negative", resetsNegativeScope: boolean }>} */
  const headingStack = [];
  /** @type {Array<{ startIdx: number, endIdx: number, kind: "list" | "paragraph" | "table" | "code", hasFencedCode: boolean, isStandaloneCode: boolean, inheritedNegativeHeading: boolean, negativeHeadingKind: "none" | "pure_negative" | "mixed_negative", headingPath: string[] }>} */
  const ranges = [];

  let i = 0;
  let blankLinesSinceLastUnit = 0;
  let lastUnitHeadingKey = "";
  let iterSteps = 0;

  const currentHeadingKey = () => headingStack.map((h) => `${h.level}:${h.title}`).join(" > ");
  const currentHeadingPath = () => headingStack.map((h) => h.title);
  /** @returns {"none" | "pure_negative" | "mixed_negative"} */
  const currentNegativeHeadingKind = () => {
    /** @type {"none" | "pure_negative" | "mixed_negative"} */
    let kind = "none";
    for (const h of headingStack) {
      if (h.resetsNegativeScope) {
        kind = "none";
      } else if (h.negativeKind !== "none") {
        kind = h.negativeKind;
      }
    }
    return kind;
  };

  while (i < lines.length) {
    iterSteps += 1;
    if ((iterSteps & 255) === 0 && isTimedOut()) {
      return { units: [], limitExceeded: true };
    }
    const lineStr = lines[i];

    // 빈 줄
    if (isBlankLineLinear(lineStr)) {
      blankLinesSinceLastUnit += 1;
      i += 1;
      continue;
    }

    // 헤딩 (선형 문자 루프)
    const headingMatch = parseHeadingLineLinear(lineStr);
    if (headingMatch) {
      const level = headingMatch.level;
      const title = headingMatch.title;
      while (headingStack.length > 0 && headingStack[headingStack.length - 1].level >= level) {
        headingStack.pop();
      }
      const cls = classifyHeadingNegativity(title);
      headingStack.push({
        level,
        title,
        negativeKind: cls.negativeKind,
        resetsNegativeScope: cls.resetsNegativeScope,
      });
      blankLinesSinceLastUnit = 999;
      i += 1;
      continue;
    }

    // 펜스 코드 블록 (줄 범위만 수집, 닫힘/EOF 이후 1회만 결합·해시)
    const fenceOpen = parseFenceOpenLinear(lineStr);
    if (fenceOpen) {
      const fenceStartIdx = i;
      i += 1;
      while (i < lines.length && !isFenceCloseLinear(lines[i], fenceOpen.charCode, fenceOpen.len)) {
        i += 1;
        if ((i & 511) === 0 && isTimedOut()) {
          return { units: [], limitExceeded: true };
        }
      }
      const fenceEndIdx = i < lines.length ? i : lines.length - 1;
      if (i < lines.length) i += 1;

      const hKey = currentHeadingKey();
      const prevRange = ranges.length > 0 ? ranges[ranges.length - 1] : null;
      const canAttachToPrev =
        prevRange &&
        (prevRange.kind === "paragraph" || prevRange.kind === "list") &&
        !prevRange.isStandaloneCode &&
        lastUnitHeadingKey === hKey &&
        blankLinesSinceLastUnit <= 1;

      if (canAttachToPrev) {
        prevRange.endIdx = fenceEndIdx;
        prevRange.hasFencedCode = true;
      } else {
        const negKind = currentNegativeHeadingKind();
        ranges.push({
          startIdx: fenceStartIdx,
          endIdx: fenceEndIdx,
          kind: "code",
          hasFencedCode: true,
          isStandaloneCode: true,
          inheritedNegativeHeading: negKind !== "none",
          negativeHeadingKind: negKind,
          headingPath: currentHeadingPath(),
        });
        lastUnitHeadingKey = hKey;
      }
      blankLinesSinceLastUnit = 0;
      continue;
    }

    // 마크다운 표 행
    if (isTableRowLinear(lineStr)) {
      if (isTableSeparatorLinear(lineStr)) {
        i += 1;
        continue;
      }
      const negKind = currentNegativeHeadingKind();
      ranges.push({
        startIdx: i,
        endIdx: i,
        kind: "table",
        hasFencedCode: false,
        isStandaloneCode: false,
        inheritedNegativeHeading: negKind !== "none",
        negativeHeadingKind: negKind,
        headingPath: currentHeadingPath(),
      });
      lastUnitHeadingKey = currentHeadingKey();
      blankLinesSinceLastUnit = 0;
      i += 1;
      continue;
    }

    // 목록 항목 (하위 불릿은 별도 단위로 유지, 들여쓴 연속 줄만 병합)
    const listMatch = parseListItemStartLinear(lineStr);
    if (listMatch) {
      const startIdx = i;
      const baseIndent = listMatch.indent;
      i += 1;
      while (i < lines.length) {
        if ((i & 511) === 0 && isTimedOut()) {
          return { units: [], limitExceeded: true };
        }
        const nextLine = lines[i];
        if (isBlankLineLinear(nextLine)) break;
        if (
          parseHeadingLineLinear(nextLine) ||
          parseFenceOpenLinear(nextLine) ||
          parseListItemStartLinear(nextLine) ||
          isTableRowLinear(nextLine)
        ) {
          break;
        }
        if (measureIndentLinear(nextLine) <= baseIndent) break;
        i += 1;
      }
      const endIdx = i - 1;
      const negKind = currentNegativeHeadingKind();
      ranges.push({
        startIdx,
        endIdx,
        kind: "list",
        hasFencedCode: false,
        isStandaloneCode: false,
        inheritedNegativeHeading: negKind !== "none",
        negativeHeadingKind: negKind,
        headingPath: currentHeadingPath(),
      });
      lastUnitHeadingKey = currentHeadingKey();
      blankLinesSinceLastUnit = 0;
      continue;
    }

    // 일반 문단
    const paraStart = i;
    i += 1;
    while (i < lines.length) {
      if ((i & 511) === 0 && isTimedOut()) {
        return { units: [], limitExceeded: true };
      }
      const nextLine = lines[i];
      if (
        isBlankLineLinear(nextLine) ||
        parseHeadingLineLinear(nextLine) ||
        parseFenceOpenLinear(nextLine) ||
        parseListItemStartLinear(nextLine) ||
        isTableRowLinear(nextLine)
      ) {
        break;
      }
      i += 1;
    }
    const paraEnd = i - 1;
    const negKind = currentNegativeHeadingKind();
    ranges.push({
      startIdx: paraStart,
      endIdx: paraEnd,
      kind: "paragraph",
      hasFencedCode: false,
      isStandaloneCode: false,
      inheritedNegativeHeading: negKind !== "none",
      negativeHeadingKind: negKind,
      headingPath: currentHeadingPath(),
    });
    lastUnitHeadingKey = currentHeadingKey();
    blankLinesSinceLastUnit = 0;
  }

  // 모든 범위 수집 후 1회만 결합·정규화·해시 계산 (O(n))
  /** @type {Array<any>} */
  const units = [];
  for (let idx = 0; idx < ranges.length; idx += 1) {
    if ((idx & 63) === 0 && isTimedOut()) {
      return { units: [], limitExceeded: true };
    }
    const r = ranges[idx];
    const unitRaw = r.startIdx === r.endIdx ? lines[r.startIdx] : lines.slice(r.startIdx, r.endIdx + 1).join("\n");
    units.push({
      line: r.startIdx + 1,
      endLine: r.endIdx + 1,
      rawText: unitRaw,
      normalizedText: normalizeForCompare(unitRaw),
      lineSha256: sha256Hex(unitRaw),
      kind: r.kind,
      hasFencedCode: r.hasFencedCode,
      isStandaloneCode: r.isStandaloneCode,
      inheritedNegativeHeading: r.inheritedNegativeHeading,
      negativeHeadingKind: r.negativeHeadingKind,
      headingPath: r.headingPath,
    });
  }

  return { units, limitExceeded: isTimedOut() };
}

/**
 * 0-based 문자 오프셋을 1-based 줄 번호로 변환한다.
 * @param {string} text
 * @param {number} offset
 * @returns {number}
 */
function offsetToLine(text, offset) {
  let line = 1;
  const end = Math.min(offset, text.length);
  for (let i = 0; i < end; i += 1) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

/**
 * JS 주석을 줄 번호가 유지되도록 공백으로 치환한다(문자열 리터럴 내부는 보존).
 * @param {string} src
 * @returns {string}
 */
export function stripJsCommentsPreserveLines(src) {
  let out = "";
  let i = 0;
  let quote = null;
  let lastSigChar = "";
  let lastSigWord = "";
  /** 괄호 중첩 스택: 해당 `(`가 `if`/`while`/`for`/`with` 조건문 시작이면 `true` */
  const parenStack = [];
  let lastParenWasCond = false;
  const COND_PAREN_WORDS = new Set(["if", "while", "for", "with"]);
  const REGEX_PRE_WORDS = new Set([
    "return",
    "throw",
    "case",
    "in",
    "of",
    "typeof",
    "void",
    "delete",
    "new",
    "yield",
    "await",
    "else",
    "do",
  ]);
  const REGEX_PRE_CHARS = new Set(["", "(", "=", ",", ":", ";", "[", "!", "&", "|", "?", "{", "}", "~", "+", "-", "*", "%", "^", "<", ">"]);
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (quote) {
      out += ch;
      if (ch === "\\" && i + 1 < src.length) {
        out += src[i + 1];
        i += 2;
        continue;
      }
      if (ch === quote) {
        quote = null;
        lastSigChar = ch;
        lastSigWord = "";
        lastParenWasCond = false;
      }
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < src.length && src[i] !== "\n") {
        out += " ";
        i += 1;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out += "  ";
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        out += src[i] === "\n" ? "\n" : " ";
        i += 1;
      }
      if (i < src.length) {
        out += "  ";
        i += 2;
      }
      continue;
    }
    // 증감 연산자(`++` / `--`)는 2글자 토큰으로 소비해 후위 `i++ / 2`가 정규식으로 오인되지 않도록 처리한다.
    if ((ch === "+" && next === "+") || (ch === "-" && next === "-")) {
      out += ch + next;
      lastSigChar = ch + next;
      lastSigWord = "";
      lastParenWasCond = false;
      i += 2;
      continue;
    }
    // JS 정규식 리터럴(`/.../` 및 `[...]` 문자 클래스) 내부의 따옴표·백틱이 문자열 상태를 오염시키지 않도록 건너뛴다.
    // `)` 뒤 `/`는 해당 괄호가 `if`/`while`/`for` 조건문 닫힘일 때만 정규식 시작으로 허용한다.
    if (
      ch === "/" &&
      (REGEX_PRE_CHARS.has(lastSigChar) ||
        REGEX_PRE_WORDS.has(lastSigWord) ||
        (lastSigChar === ")" && lastParenWasCond))
    ) {
      let j = i + 1;
      let inClass = false;
      let closed = false;
      while (j < src.length && src[j] !== "\n") {
        const rc = src[j];
        if (rc === "\\" && j + 1 < src.length && src[j + 1] !== "\n") {
          j += 2;
          continue;
        }
        if (rc === "[") inClass = true;
        else if (rc === "]" && inClass) inClass = false;
        else if (rc === "/" && !inClass) {
          closed = true;
          j += 1;
          break;
        }
        j += 1;
      }
      if (closed) {
        out += src.slice(i, j);
        i = j;
        lastSigChar = "/";
        lastSigWord = "";
        lastParenWasCond = false;
        continue;
      }
    }
    out += ch;
    if (/[A-Za-z0-9_$]/.test(ch)) {
      let wEnd = i + 1;
      while (wEnd < src.length && /[A-Za-z0-9_$]/.test(src[wEnd])) {
        out += src[wEnd];
        wEnd += 1;
      }
      lastSigWord = lastSigChar === "." ? "" : src.slice(i, wEnd);
      lastSigChar = src[wEnd - 1];
      lastParenWasCond = false;
      i = wEnd;
      continue;
    }
    if (!/\s/.test(ch)) {
      if (ch === "(") {
        parenStack.push(COND_PAREN_WORDS.has(lastSigWord));
        lastParenWasCond = false;
      } else if (ch === ")") {
        lastParenWasCond = parenStack.length > 0 ? Boolean(parenStack.pop()) : false;
      } else {
        lastParenWasCond = false;
      }
      lastSigChar = ch;
      lastSigWord = "";
    }
    i += 1;
  }
  return out;
}

/**
 * `openBraceIdx` 위치의 `{`에 대응하는 닫는 `}`까지의 부분 문자열을 문자열 리터럴을 고려해 추출한다.
 * @param {string} codeNoComments
 * @param {number} openBraceIdx
 * @returns {{ text: string, start: number, end: number } | null}
 */
function extractBracedBlock(codeNoComments, openBraceIdx) {
  if (openBraceIdx < 0 || codeNoComments[openBraceIdx] !== "{") return null;
  let depth = 0;
  let quote = null;
  for (let i = openBraceIdx; i < codeNoComments.length; i += 1) {
    const ch = codeNoComments[i];
    if (quote) {
      if (ch === "\\") {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return {
          text: codeNoComments.slice(openBraceIdx, i + 1),
          start: openBraceIdx,
          end: i + 1,
        };
      }
    }
  }
  return null;
}

/**
 * 단일/이중 따옴표 JS 문자열 리터럴을 안전하게 언이스케이프한다(비문자열이면 null).
 * @param {string} expr
 * @returns {string | null}
 */
function parseJsStringLiteral(expr) {
  const s = expr.trim();
  if (s.length < 2) return null;
  const q = s[0];
  if ((q !== '"' && q !== "'") || s[s.length - 1] !== q) return null;
  if (q === '"') {
    try {
      const parsed = JSON.parse(s);
      return typeof parsed === "string" ? parsed : null;
    } catch {
      return null;
    }
  }
  let out = "";
  for (let i = 1; i < s.length - 1; i += 1) {
    const ch = s[i];
    if (ch === "\\" && i + 1 < s.length - 1) {
      const next = s[i + 1];
      if (next === "n") out += "\n";
      else if (next === "r") out += "\r";
      else if (next === "t") out += "\t";
      else out += next;
      i += 1;
    } else if (ch === "'") {
      return null;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * JS 표현식 안에서 최상위 콤마/닫는 괄호/세미콜론까지 스캔해 끝 인덱스를 반환한다.
 * @param {string} src
 * @param {number} startIdx
 * @param {number} limitIdx
 * @param {Set<string>} stopChars
 * @returns {number}
 */
function scanJsExprEnd(src, startIdx, limitIdx, stopChars) {
  let depthBrace = 0;
  let depthParen = 0;
  let depthBracket = 0;
  let quote = null;
  let i = startIdx;
  while (i < limitIdx) {
    const ch = src[i];
    if (quote) {
      if (ch === "\\" && i + 1 < limitIdx) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      i += 1;
      continue;
    }
    if (depthBrace === 0 && depthParen === 0 && depthBracket === 0 && stopChars.has(ch)) {
      return i;
    }
    if (ch === "{") depthBrace += 1;
    else if (ch === "}") {
      if (depthBrace === 0) return i;
      depthBrace -= 1;
    } else if (ch === "(") depthParen += 1;
    else if (ch === ")") {
      if (depthParen === 0) return i;
      depthParen -= 1;
    } else if (ch === "[") depthBracket += 1;
    else if (ch === "]") {
      if (depthBracket === 0) return i;
      depthBracket -= 1;
    }
    i += 1;
  }
  return limitIdx;
}

/**
 * JS 객체 리터럴 문자열의 모든 최상위 속성을 파싱해 문자열·불리언·null·미해석 값 및 동적 spread를 구분한다.
 * @param {string} blockText
 * @param {string} fullText
 * @param {number} blockStartOffset
 * @returns {{
 *   props: Record<string, { kind: "string" | "boolean" | "null" | "unresolved", value: string | boolean | null, line: number }>,
 *   hasDynamicProp: boolean,
 * }}
 */
function parseObjectLiteralProps(blockText, fullText, blockStartOffset) {
  /** @type {Record<string, { kind: "string" | "boolean" | "null" | "unresolved", value: string | boolean | null, line: number }>} */
  const props = {};
  let hasDynamicProp = false;
  if (!blockText.startsWith("{") || !blockText.endsWith("}")) {
    return { props, hasDynamicProp: true };
  }
  const end = blockText.length - 1;
  const stopTop = new Set([","]);
  let i = 1;

  while (i < end) {
    while (i < end && /[\s,]/.test(blockText[i])) i += 1;
    if (i >= end) break;

    const entryStart = i;
    // spread 속성(`...base`)은 정적 해석 불가로 기록
    if (blockText.startsWith("...", i)) {
      hasDynamicProp = true;
      i = scanJsExprEnd(blockText, i + 3, end, stopTop) + 1;
      continue;
    }

    // 계산 속성(`[expr]: val`)은 정적 해석 불가
    if (blockText[i] === "[") {
      hasDynamicProp = true;
      i = scanJsExprEnd(blockText, i, end, stopTop) + 1;
      continue;
    }

    let key = null;
    if (blockText[i] === '"' || blockText[i] === "'") {
      const q = blockText[i];
      let j = i + 1;
      while (j < end) {
        if (blockText[j] === "\\" && j + 1 < end) {
          j += 2;
          continue;
        }
        if (blockText[j] === q) break;
        j += 1;
      }
      if (j < end) {
        key = parseJsStringLiteral(blockText.slice(i, j + 1));
        i = j + 1;
      } else {
        hasDynamicProp = true;
        break;
      }
    } else {
      const idMatch = /^[A-Za-z_$][A-Za-z0-9_$-]*/.exec(blockText.slice(i, end));
      if (!idMatch) {
        hasDynamicProp = true;
        i = scanJsExprEnd(blockText, i, end, stopTop) + 1;
        continue;
      }
      key = idMatch[0];
      i += key.length;
    }

    while (i < end && /\s/.test(blockText[i])) i += 1;
    const entryLine = offsetToLine(fullText, blockStartOffset + entryStart);

    // 축약 속성(`{ agent, model }`)은 변수 참조 -> 미해석
    if (i >= end || blockText[i] === ",") {
      if (key) {
        props[key] = { kind: "unresolved", value: null, line: entryLine };
      }
      i += 1;
      continue;
    }

    if (blockText[i] !== ":") {
      hasDynamicProp = true;
      i = scanJsExprEnd(blockText, i, end, stopTop) + 1;
      continue;
    }

    // 콜론 뒤 값 표현식 추출
    const valStart = i + 1;
    const valEnd = scanJsExprEnd(blockText, valStart, end, stopTop);
    const valRaw = blockText.slice(valStart, valEnd).trim();
    if (key) {
      const strVal = parseJsStringLiteral(valRaw);
      if (strVal !== null) {
        props[key] = { kind: "string", value: strVal, line: entryLine };
      } else if (valRaw === "true" || valRaw === "false") {
        props[key] = { kind: "boolean", value: valRaw === "true", line: entryLine };
      } else if (valRaw === "null") {
        props[key] = { kind: "null", value: null, line: entryLine };
      } else {
        props[key] = { kind: "unresolved", value: null, line: entryLine };
      }
    }
    i = valEnd + 1;
  }

  return { props, hasDynamicProp };
}

/**
 * Gemini 모델 문자열에서 서브모델 계열(`carbon` | `neon` | `argon` | `helium` | `hydrogen`)을 추출한다.
 * `gemini-helium-*`(`-4-` 없음) 및 `gemini-pro-orchestrator`(접미사 없음 → Carbon)를 1급 서브모델로 분류한다.
 * @param {unknown} model
 * @returns {"carbon" | "neon" | "argon" | "helium" | "hydrogen" | null}
 */
export function extractGeminiSubmodel(model) {
  const m = String(model ?? "")
    .trim()
    .toLowerCase()
    .replace(/^antigravity\|/i, "");
  if (!/^gemini-/i.test(m)) return null;
  if (m === "gemini-pro-orchestrator" || /(?:^|-)carbon(?:$|-)/i.test(m)) return "carbon";
  if (/(?:^|-)neon(?:$|-)/i.test(m)) return "neon";
  if (/(?:^|-)argon(?:$|-)/i.test(m)) return "argon";
  if (/(?:^|-)helium(?:$|-)/i.test(m)) return "helium";
  if (/(?:^|-)hydrogen(?:$|-)/i.test(m)) return "hydrogen";
  return null;
}

/**
 * 구현 워커(`primaryWorker`)와 폴백 감사 워커(`fallbackReviewWorker`)가 동일 모델 또는 동일 Gemini 서브모델인지 판별한다.
 * @param {unknown} primaryModel
 * @param {unknown} fallbackModel
 * @returns {boolean}
 */
export function isSameModelOrSubmodel(primaryModel, fallbackModel) {
  const pm = String(primaryModel ?? "").trim().toLowerCase();
  const fm = String(fallbackModel ?? "").trim().toLowerCase();
  if (!pm || !fm) return false;
  if (pm === fm) return true;
  const pSub = extractGeminiSubmodel(pm);
  const fSub = extractGeminiSubmodel(fm);
  return Boolean(pSub && fSub && pSub === fSub);
}

/**
 * 문자열 전체가 단일 최외곽 괄호 `(...)`로 감싸여 있는지 검사한다.
 * @param {string} input
 * @returns {boolean}
 */
function isWrappedByOuterParens(input) {
  const cur = input.trim();
  if (!cur.startsWith("(") || !cur.endsWith(")")) return false;
  let depth = 0;
  let quote = null;
  for (let i = 0; i < cur.length; i += 1) {
    const ch = cur[i];
    if (quote) {
      if (ch === "\\" && i + 1 < cur.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0 && i < cur.length - 1) {
        return false;
      }
      if (depth < 0) return false;
    }
  }
  return depth === 0;
}

/**
 * 표현식 최상위 깊이(괄호·따옴표 깊이 0)에 이항/논리/삼항 연산자가 존재하는지 검사한다.
 * 옵셔널 체이닝(`?.`)은 연산자로 오판하지 않고 건너뛴다.
 * @param {string} expr
 * @returns {boolean}
 */
function hasTopLevelBinaryOrLogicalOp(expr) {
  let dP = 0;
  let dB = 0;
  let dK = 0;
  let quote = null;
  for (let idx = 0; idx < expr.length; idx += 1) {
    const ch = expr[idx];
    if (quote) {
      if (ch === "\\" && idx + 1 < expr.length) {
        idx += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") dP += 1;
    else if (ch === ")") dP = Math.max(0, dP - 1);
    else if (ch === "{") dB += 1;
    else if (ch === "}") dB = Math.max(0, dB - 1);
    else if (ch === "[") dK += 1;
    else if (ch === "]") dK = Math.max(0, dK - 1);
    else if (dP === 0 && dB === 0 && dK === 0) {
      if (ch === "?" && expr[idx + 1] === "." && !/[0-9]/.test(expr[idx + 2] || "")) {
        idx += 1;
        continue;
      }
      if ("&|?:=<>,+-*/%^".includes(ch)) {
        return true;
      }
      if (ch === "i") {
        const prevIdentOk = idx === 0 || !/[A-Za-z0-9_$]/.test(expr[idx - 1]);
        if (prevIdentOk) {
          let prevNonSpace = idx - 1;
          while (prevNonSpace >= 0 && /\s/.test(expr[prevNonSpace])) prevNonSpace -= 1;
          if (prevNonSpace < 0 || expr[prevNonSpace] !== ".") {
            if (
              (expr.startsWith("instanceof", idx) && !/[A-Za-z0-9_$]/.test(expr[idx + 10] || "")) ||
              (expr.startsWith("in", idx) && !/[A-Za-z0-9_$]/.test(expr[idx + 2] || ""))
            ) {
              return true;
            }
          }
        }
      }
    }
  }
  return false;
}

/**
 * 삼항 연산자 조건식을 정규화해 분기 가드 조건 키와 참/거짓 분기 부울 값을 추출한다.
 * @param {string} rawCond
 * @returns {{ cond: string, trueBranchValue: boolean, falseBranchValue: boolean }}
 */
function parseTernaryCondGuard(rawCond) {
  const stripOuterParens = (input) => {
    let cur = input.trim();
    while (isWrappedByOuterParens(cur)) {
      cur = cur.slice(1, -1).trim();
    }
    return cur;
  };

  let text = stripOuterParens(String(rawCond ?? ""));
  let negated = false;
  while (text.startsWith("!") && !text.startsWith("!=")) {
    const rest = text.slice(1).trim();
    if (!rest || hasTopLevelBinaryOrLogicalOp(rest)) {
      break;
    }
    negated = !negated;
    text = stripOuterParens(rest);
  }
  return {
    cond: normalizeForCompare(text),
    trueBranchValue: !negated,
    falseBranchValue: negated,
  };
}

/**
 * 두 분기 가드 목록이 서로 배타적인 조건 분기인지 확인한다.
 * @param {Array<{ cond: string, value: boolean }>} [guardsA]
 * @param {Array<{ cond: string, value: boolean }>} [guardsB]
 * @returns {boolean}
 */
function areBranchGuardsMutuallyExclusive(guardsA, guardsB) {
  if (!Array.isArray(guardsA) || !Array.isArray(guardsB) || guardsA.length === 0 || guardsB.length === 0) {
    return false;
  }
  for (const ga of guardsA) {
    for (const gb of guardsB) {
      if (ga.cond && ga.cond === gb.cond && ga.value !== gb.value) {
        return true;
      }
    }
  }
  return false;
}

/**
 * `decideRoute` 내부의 `reviewWorker` / `fallbackReviewWorker` / `primaryWorker` 우변 표현식을 정적으로 해석한다.
 * 단일 객체 리터럴, `null`, 자기 변수 전달, 삼항식(`cond ? {...} : {...}`)만 정적 해석으로 인정하며
 * 변수 참조·함수 호출·spread 등 미해석 표현식은 `unresolved: true`로 표시한다.
 *
 * @param {string} rhsText
 * @param {string} fullText
 * @param {number} rhsStartOffset
 * @param {string} [selfIdent]
 * @returns {{
 *   workers: Array<{ agent: string, model: string, sameFamilyFallback: boolean | null, line: number, branchGuards: Array<{ cond: string, value: boolean }> }>,
 *   unresolved: boolean,
 *   selfRefs: Array<Array<{ cond: string, value: boolean }>>,
 * }}
 */
function parseReviewWorkerRhsStatic(rhsText, fullText, rhsStartOffset, selfIdent = "reviewWorker") {
  /** @type {Array<{ agent: string, model: string, sameFamilyFallback: boolean | null, line: number, branchGuards: Array<{ cond: string, value: boolean }> }>} */
  const workers = [];
  /** @type {Array<Array<{ cond: string, value: boolean }>>} */
  const selfRefs = [];
  let unresolved = false;

  const inspectBranch = (branchText, branchOffset, branchGuards = []) => {
    const trimmedStart = branchText.search(/\S/);
    if (trimmedStart === -1) {
      unresolved = true;
      return;
    }
    const trimmed = branchText.trim();
    const absStart = branchOffset + trimmedStart;
    if (trimmed === "null") {
      return;
    }
    if (trimmed === selfIdent) {
      selfRefs.push([...branchGuards]);
      return;
    }
    // 최외곽 단일 괄호로 감싼 표현식만 언래핑 (`(cond) ? ({...}) : ({...})` 손상 방지)
    if (isWrappedByOuterParens(trimmed)) {
      inspectBranch(trimmed.slice(1, -1), absStart + 1, branchGuards);
      return;
    }
    // 삼항식 분해(`cond ? trueBranch : falseBranch`)
    let qIdx = -1;
    let colonIdx = -1;
    let dB = 0;
    let dP = 0;
    let dK = 0;
    let ternaryDepth = 0;
    let qCh = null;
    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (qCh) {
        if (ch === "\\" && i + 1 < trimmed.length) {
          i += 1;
          continue;
        }
        if (ch === qCh) qCh = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        qCh = ch;
        continue;
      }
      if (ch === "{") dB += 1;
      else if (ch === "}") dB -= 1;
      else if (ch === "(") dP += 1;
      else if (ch === ")") dP -= 1;
      else if (ch === "[") dK += 1;
      else if (ch === "]") dK -= 1;
      else if (dB === 0 && dP === 0 && dK === 0) {
        if (ch === "?") {
          if (
            trimmed[i + 1] === "?" ||
            (trimmed[i + 1] === "." && !/[0-9]/.test(trimmed[i + 2] || ""))
          ) {
            i += 1;
            continue;
          }
          if (qIdx === -1) qIdx = i;
          else ternaryDepth += 1;
        } else if (ch === ":" && qIdx !== -1) {
          if (ternaryDepth === 0) {
            colonIdx = i;
            break;
          }
          ternaryDepth -= 1;
        }
      }
    }
    if (qIdx !== -1 && colonIdx !== -1) {
      const condGuard = parseTernaryCondGuard(trimmed.slice(0, qIdx));
      inspectBranch(trimmed.slice(qIdx + 1, colonIdx), absStart + qIdx + 1, [
        ...branchGuards,
        { cond: condGuard.cond, value: condGuard.trueBranchValue },
      ]);
      inspectBranch(trimmed.slice(colonIdx + 1), absStart + colonIdx + 1, [
        ...branchGuards,
        { cond: condGuard.cond, value: condGuard.falseBranchValue },
      ]);
      return;
    }

    if (trimmed.startsWith("{")) {
      const lit = extractBracedBlock(trimmed, 0);
      if (!lit || lit.end !== trimmed.length) {
        unresolved = true;
        return;
      }
      const parsed = parseObjectLiteralProps(lit.text, fullText, absStart);
      if (
        parsed.hasDynamicProp ||
        parsed.props.agent?.kind !== "string" ||
        parsed.props.model?.kind !== "string"
      ) {
        unresolved = true;
        return;
      }
      if (
        parsed.props.sameFamilyFallback !== undefined &&
        parsed.props.sameFamilyFallback.kind !== "boolean"
      ) {
        unresolved = true;
        return;
      }
      if (
        parsed.props.requiresTrackAOnFallback !== undefined &&
        parsed.props.requiresTrackAOnFallback.kind !== "boolean"
      ) {
        unresolved = true;
        return;
      }
      workers.push({
        agent: String(parsed.props.agent.value),
        model: String(parsed.props.model.value),
        effort: parsed.props.effort?.kind === "string" ? String(parsed.props.effort.value) : null,
        sameFamilyFallback:
          parsed.props.sameFamilyFallback?.kind === "boolean"
            ? Boolean(parsed.props.sameFamilyFallback.value)
            : null,
        requiresTrackAOnFallback:
          parsed.props.requiresTrackAOnFallback?.kind === "boolean"
            ? Boolean(parsed.props.requiresTrackAOnFallback.value)
            : null,
        line: offsetToLine(fullText, absStart),
        branchGuards: [...branchGuards],
      });
      return;
    }

    unresolved = true;
  };

  inspectBranch(rhsText, rhsStartOffset, []);
  return { workers, unresolved, selfRefs };
}

/**
 * `src/triage-router.mjs` 텍스트에서 실행/import 없이 `BUILTIN_PROFILES["gon-stock03"].bots`와
 * `decideRoute` 내부의 `reviewWorker` 정적 리터럴을 추출한다.
 * @param {string} rawText
 */
function analyzeTriageRouterStatic(rawText) {
  const normalizedLf = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const stripped = stripJsCommentsPreserveLines(normalizedLf);

  // 1) BUILTIN_PROFILES["gon-stock03"].bots
  let gonStock03Bots = null;
  let botsHasDynamicProp = false;
  let botsLine = null;
  const builtinMatch = /\bBUILTIN_PROFILES\b\s*=\s*(?:Object\.freeze\s*\(\s*)?\{/.exec(stripped);
  if (builtinMatch) {
    const bpOpen = stripped.indexOf("{", builtinMatch.index);
    const bpBlock = extractBracedBlock(stripped, bpOpen);
    if (bpBlock) {
      const gsMatch = /["']gon-stock03["']\s*:\s*(?:Object\.freeze\s*\(\s*)?\{/.exec(bpBlock.text);
      if (gsMatch) {
        const gsOpen = bpBlock.start + gsMatch.index + gsMatch[0].lastIndexOf("{");
        const gsBlock = extractBracedBlock(stripped, gsOpen);
        if (gsBlock) {
          const botsMatch = /\bbots\s*:\s*(?:Object\.freeze\s*\(\s*)?\{/.exec(gsBlock.text);
          if (botsMatch) {
            const bOpen = gsBlock.start + botsMatch.index + botsMatch[0].lastIndexOf("{");
            const bBlock = extractBracedBlock(stripped, bOpen);
            if (bBlock) {
              const parsed = parseObjectLiteralProps(bBlock.text, normalizedLf, bBlock.start);
              gonStock03Bots = parsed.props;
              botsHasDynamicProp = parsed.hasDynamicProp;
              botsLine = offsetToLine(normalizedLf, bBlock.start);
            }
          }
        }
      }
    }
  }

  // 2) decideRoute 내부 reviewWorker · secondaryReviewWorker · fallbackReviewWorker 대입/재대입/속성 목록
  /** @type {Array<{ agent: string, model: string, sameFamilyFallback: boolean | null, pairedWithExplicitClaudePrimary: boolean, line: number }>} */
  const reviewWorkers = [];
  /** @type {Array<{ agent: string, model: string, sameFamilyFallback: boolean | null, line: number }>} */
  const secondaryReviewWorkers = [];
  /** @type {Array<{ agent: string, model: string, sameFamilyFallback: boolean | null, line: number }>} */
  const fallbackReviewWorkers = [];
  let reviewWorkersUnresolved = false;
  let secondaryReviewWorkersUnresolved = false;
  let fallbackReviewWorkersUnresolved = false;
  let sawAnyReviewWorkerRef = false;
  let sawAnySecondaryReviewWorkerRef = false;
  let sawAnyFallbackReviewWorkerRef = false;
  let decideRouteFound = false;

  /**
   * 주어진 `{ ... }` 객체 리터럴의 직속 깊이(depth 1)에서 `primaryWorker`가
   * 정적으로 확정된 Claude 가문 리터럴(`unresolved === false`, 전 분기 `claude` 모델)인지 엄격히 검사한다.
   * (상단 선언·중첩 스코프·별칭 변수·미해석 식별자·`primaryWorker` 부재는 모두 `false` 반환 -> Fail-Closed)
   * @param {string} blockText
   * @param {number} blockOffset
   * @returns {boolean}
   */
  const inspectExplicitClaudePrimary = (blockText, blockOffset) => {
    let sawExplicitClaudePrimary = false;
    let sawNonClaudeOrUnresolvedPrimary = false;
    let depthBrace = 0;
    let quote = null;
    for (let idx = 0; idx < blockText.length; idx += 1) {
      const ch = blockText[idx];
      if (quote) {
        if (ch === "\\" && idx + 1 < blockText.length) {
          idx += 1;
          continue;
        }
        if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        continue;
      }
      if (ch === "{") {
        depthBrace += 1;
        continue;
      }
      if (ch === "}") {
        depthBrace -= 1;
        continue;
      }
      if (
        depthBrace === 1 &&
        ch === "p" &&
        blockText.startsWith("primaryWorker", idx) &&
        (idx === 0 || !/[A-Za-z0-9_$]/.test(blockText[idx - 1])) &&
        !/[A-Za-z0-9_$]/.test(blockText[idx + 13] || "")
      ) {
        let p = idx - 1;
        while (p >= 0 && /\s/.test(blockText[p])) p -= 1;
        if (p >= 0 && blockText[p] === ".") {
          idx += 12;
          continue;
        }
        let k = idx + 13;
        while (k < blockText.length && /\s/.test(blockText[k])) k += 1;
        const op = blockText[k] || "";
        if (op === ":") {
          const rhsEnd = scanJsExprEnd(blockText, k + 1, blockText.length - 1, new Set([",", ";", "}"]));
          const rhsText = blockText.slice(k + 1, rhsEnd);
          const parsedPw = parseReviewWorkerRhsStatic(
            rhsText,
            normalizedLf,
            blockOffset + k + 1,
            "primaryWorker"
          );
          if (
            !parsedPw.unresolved &&
            parsedPw.selfRefs.length === 0 &&
            parsedPw.workers.length > 0 &&
            parsedPw.workers.every((pw) => /claude/i.test(pw.model) && !/gemini/i.test(pw.model))
          ) {
            sawExplicitClaudePrimary = true;
          } else {
            sawNonClaudeOrUnresolvedPrimary = true;
          }
          idx = Math.max(idx + 12, rhsEnd - 1);
        } else if (op === "," || op === "}") {
          // 단축 속성 `{ primaryWorker, reviewWorker }`은 변수 참조이므로 Claude 리터럴 짝으로 인정하지 않음
          sawNonClaudeOrUnresolvedPrimary = true;
          idx += 12;
        }
      }
    }
    return sawExplicitClaudePrimary && !sawNonClaudeOrUnresolvedPrimary;
  };

  /**
   * 문자열·템플릿 리터럴·정규식 리터럴과 매개변수 중첩 괄호(`x = make()`, `x = ') { fake }'`)를
   * 구분해 실제 `function <fnName>(...) {` 본문의 여는 중괄호 인덱스를 찾는다(Minor 4).
   * @param {string} src - 주석이 공백 치환된 JS 소스
   * @param {string} fnName
   * @returns {number}
   */
  const findFunctionBodyOpenBrace = (src, fnName) => {
    const COND_PAREN_WORDS = new Set(["if", "while", "for", "with"]);
    const REGEX_PRE_WORDS = new Set([
      "return",
      "throw",
      "case",
      "in",
      "of",
      "typeof",
      "void",
      "delete",
      "new",
      "yield",
      "await",
      "else",
      "do",
    ]);
    const REGEX_PRE_CHARS = new Set([
      "",
      "(",
      "=",
      ",",
      ":",
      ";",
      "[",
      "!",
      "&",
      "|",
      "?",
      "{",
      "}",
      "~",
      "+",
      "-",
      "*",
      "%",
      "^",
      "<",
      ">",
    ]);
    const skipString = (startIdx) => {
      const q = src[startIdx];
      let j = startIdx + 1;
      if (q !== "`") {
        while (j < src.length) {
          if (src[j] === "\\") {
            j += 2;
            continue;
          }
          if (src[j] === q) return j + 1;
          j += 1;
        }
        return src.length;
      }
      // 템플릿 리터럴: 중첩 `${ ... }` 블록까지 안전하게 건너뛴다.
      while (j < src.length) {
        if (src[j] === "\\") {
          j += 2;
          continue;
        }
        if (src[j] === "`") return j + 1;
        if (src[j] === "$" && src[j + 1] === "{") {
          let depth = 1;
          j += 2;
          while (j < src.length && depth > 0) {
            if (src[j] === "'" || src[j] === '"' || src[j] === "`") {
              j = skipString(j);
              continue;
            }
            if (src[j] === "{") depth += 1;
            else if (src[j] === "}") depth -= 1;
            j += 1;
          }
          continue;
        }
        j += 1;
      }
      return src.length;
    };
    const skipRegexLiteral = (startIdx) => {
      let j = startIdx + 1;
      let inClass = false;
      while (j < src.length) {
        const c = src[j];
        if (c === "\\") {
          j += 2;
          continue;
        }
        if (c === "\n") return startIdx + 1;
        if (c === "[") inClass = true;
        else if (c === "]") inClass = false;
        else if (c === "/" && !inClass) {
          j += 1;
          while (j < src.length && /[A-Za-z]/.test(src[j])) j += 1;
          return j;
        }
        j += 1;
      }
      return src.length;
    };

    let i = 0;
    let lastSigChar = "";
    let lastSigWord = "";
    /** 괄호 중첩 스택: 해당 `(`가 `if`/`while`/`for`/`with` 조건문 시작이면 `true` (Minor 2) */
    const outerParenStack = [];
    let lastParenWasCond = false;
    while (i < src.length) {
      const ch = src[i];
      if (ch === "'" || ch === '"' || ch === "`") {
        i = skipString(i);
        lastSigChar = ch;
        lastSigWord = "";
        lastParenWasCond = false;
        continue;
      }
      if ((ch === "+" && src[i + 1] === "+") || (ch === "-" && src[i + 1] === "-")) {
        lastSigChar = ch + src[i + 1];
        lastSigWord = "";
        lastParenWasCond = false;
        i += 2;
        continue;
      }
      if (
        ch === "/" &&
        src[i + 1] !== "/" &&
        src[i + 1] !== "*" &&
        (REGEX_PRE_CHARS.has(lastSigChar) ||
          REGEX_PRE_WORDS.has(lastSigWord) ||
          (lastSigChar === ")" && lastParenWasCond))
      ) {
        i = skipRegexLiteral(i);
        lastSigChar = "/";
        lastSigWord = "";
        lastParenWasCond = false;
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        const wordStart = i;
        while (i < src.length && /[A-Za-z0-9_$]/.test(src[i])) i += 1;
        const word = src.slice(wordStart, i);
        if (word === "function" && lastSigChar !== ".") {
          let k = i;
          while (k < src.length && /\s/.test(src[k])) k += 1;
          if (src[k] === "*") {
            k += 1;
            while (k < src.length && /\s/.test(src[k])) k += 1;
          }
          const nameStart = k;
          while (k < src.length && /[A-Za-z0-9_$]/.test(src[k])) k += 1;
          const name = src.slice(nameStart, k);
          if (name === fnName) {
            while (k < src.length && /\s/.test(src[k])) k += 1;
            if (src[k] === "(") {
              // 매개변수 목록 괄호 깊이 추적(문자열·템플릿·정규식·중첩 호출 괄호 안전 구분)
              let parenDepth = 1;
              let pLastChar = "(";
              let pLastWord = "";
              const pParenStack = [];
              let pLastParenWasCond = false;
              k += 1;
              while (k < src.length && parenDepth > 0) {
                const pc = src[k];
                if (pc === "'" || pc === '"' || pc === "`") {
                  k = skipString(k);
                  pLastChar = pc;
                  pLastWord = "";
                  pLastParenWasCond = false;
                  continue;
                }
                if ((pc === "+" && src[k + 1] === "+") || (pc === "-" && src[k + 1] === "-")) {
                  pLastChar = pc + src[k + 1];
                  pLastWord = "";
                  pLastParenWasCond = false;
                  k += 2;
                  continue;
                }
                if (
                  pc === "/" &&
                  src[k + 1] !== "/" &&
                  src[k + 1] !== "*" &&
                  (REGEX_PRE_CHARS.has(pLastChar) ||
                    REGEX_PRE_WORDS.has(pLastWord) ||
                    (pLastChar === ")" && pLastParenWasCond))
                ) {
                  k = skipRegexLiteral(k);
                  pLastChar = "/";
                  pLastWord = "";
                  pLastParenWasCond = false;
                  continue;
                }
                if (/[A-Za-z_$]/.test(pc)) {
                  const ws = k;
                  while (k < src.length && /[A-Za-z0-9_$]/.test(src[k])) k += 1;
                  const pWord = src.slice(ws, k);
                  pLastWord = pLastChar === "." ? "" : pWord;
                  pLastChar = pWord[pWord.length - 1];
                  pLastParenWasCond = false;
                  continue;
                }
                if (pc === "(") {
                  parenDepth += 1;
                  pParenStack.push(COND_PAREN_WORDS.has(pLastWord));
                  pLastParenWasCond = false;
                } else if (pc === ")") {
                  parenDepth -= 1;
                  pLastParenWasCond = pParenStack.length > 0 ? Boolean(pParenStack.pop()) : false;
                } else if (!/\s/.test(pc)) {
                  pLastParenWasCond = false;
                }
                if (!/\s/.test(pc)) {
                  pLastChar = pc;
                  pLastWord = "";
                }
                k += 1;
              }
              if (parenDepth === 0) {
                while (k < src.length && /\s/.test(src[k])) k += 1;
                if (src[k] === "{") {
                  return k;
                }
              }
            }
          }
        }
        lastSigWord = lastSigChar === "." ? "" : word;
        lastSigChar = word[word.length - 1];
        lastParenWasCond = false;
        continue;
      }
      if (!/\s/.test(ch)) {
        if (ch === "(") {
          outerParenStack.push(COND_PAREN_WORDS.has(lastSigWord));
          lastParenWasCond = false;
        } else if (ch === ")") {
          lastParenWasCond = outerParenStack.length > 0 ? Boolean(outerParenStack.pop()) : false;
        } else {
          lastParenWasCond = false;
        }
        lastSigChar = ch;
        lastSigWord = "";
      }
      i += 1;
    }
    return -1;
  };

  const drOpen = findFunctionBodyOpenBrace(stripped, "decideRoute");
  if (drOpen >= 0) {
    const drBlock = extractBracedBlock(stripped, drOpen);
    if (drBlock) {
      decideRouteFound = true;
      // 문자열 내부가 아닌 위치의 모든 `reviewWorker` · `fallbackReviewWorker` 참조 스캔:
      // 선언·단순 대입·속성 지정·반환(`return { ... }` 및 `decideRoute` 내부 순수 spread 래퍼 반환) 외의 참조
      // (분해대입 `({ reviewWorker } = ...)`, 인자 전달 `mutate({ reviewWorker })`, 속성 변경·`??=`·`Object.assign` 등)는 미해석 처리
      const body = drBlock.text;

      // decideRoute 내부에 정의된 순수 객체 spread 래퍼(`const withMeta = (p) => ({ ...p, ... })`) 이름 수집
      /** @type {Set<string>} */
      const pureReturnSpreadWrappers = new Set();
      const wrapperRe = /\bconst\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*\(\s*([A-Za-z_$][A-Za-z0-9_$]*)\s*\)\s*=>\s*\(\s*\{/g;
      let wm;
      while ((wm = wrapperRe.exec(body)) !== null) {
        const wFn = wm[1];
        const wParam = wm[2];
        const wOpen = wm.index + wm[0].length - 1;
        const wBlock = extractBracedBlock(body, wOpen);
        if (wBlock) {
          const inner = wBlock.text.slice(1, -1);
          const startsWithSpread = new RegExp(`^\\s*\\.\\.\\.${wParam}\\b`).test(inner);
          const hasReviewWorker =
            /\b(?:primaryWorker|reviewWorker|secondaryReviewWorker|fallbackReviewWorker)\b/.test(inner);
          const hasMutationOrCall =
            /(?<![=!<>])=(?![=>])/.test(inner) || /[A-Za-z0-9_$]\s*\(/.test(inner);
          if (startsWithSpread && !hasReviewWorker && !hasMutationOrCall) {
            pureReturnSpreadWrappers.add(wFn);
          }
        }
      }

      /**
       * `bracketStack` 프레임 생성기 (블록 스코프의 `primaryWorker`·`fallbackReviewWorker` 및 객체 리터럴 쌍 추적).
       * @param {"{" | "(" | "["} ch
       * @param {number} startIdx
       * @param {boolean} isReturnObject
       * @param {boolean} [isObjectLiteral]
       * @param {Array<{ cond: string, value: boolean }>} [blockBranchGuards]
       * @param {Array<{ cond: string, value: boolean }> | null} [ifChainNegatedGuards]
       */
      const createBracketFrame = (
        ch,
        startIdx,
        isReturnObject,
        isObjectLiteral = false,
        blockBranchGuards = [],
        ifChainNegatedGuards = null
      ) => ({
        ch,
        startIdx,
        isReturnObject,
        isObjectLiteral,
        blockBranchGuards,
        ifChainNegatedGuards,
        lastIfChainNegatedGuards: null,
        lastIfChainEndIdx: -1,
        declaredPrimary: false,
        primaryWorkers: [],
        primaryUnresolved: false,
        declaredReview: false,
        declaredSecondary: false,
        declaredFallback: false,
        fallbackWorkers: [],
        objPrimaryWorkers: [],
        objPrimaryUnresolved: false,
        objFallbackWorkers: [],
        hasSpread: false,
      });

      const findNearestScopeFrame = (flagName = null) => {
        for (let bIdx = bracketStack.length - 1; bIdx >= 0; bIdx -= 1) {
          const frame = bracketStack[bIdx];
          if (frame.ch !== "{" || frame.isObjectLiteral) continue;
          if (flagName && !frame[flagName]) continue;
          return frame;
        }
        return null;
      };

      /** @type {Array<ReturnType<typeof createBracketFrame>>} */
      const bracketStack = [];

      const collectActiveBlockBranchGuards = () => {
        /** @type {Array<{ cond: string, value: boolean }>} */
        const combined = [];
        for (const frame of bracketStack) {
          if (frame.blockBranchGuards.length > 0) {
            combined.push(...frame.blockBranchGuards);
          }
        }
        return combined;
      };

      const isObjectLiteralStart = (braceIdx) => {
        if (braceIdx === 0) return false;
        let p = braceIdx - 1;
        while (p >= 0 && /\s/.test(body[p])) p -= 1;
        if (p < 0) return false;
        const prevChar = body[p];
        if (prevChar === ">" && p > 0 && body[p - 1] === "=") return false;
        if (prevChar === ":") {
          const tb = bracketStack.length > 0 ? bracketStack[bracketStack.length - 1] : null;
          if (tb && tb.ch === "{" && tb.isObjectLiteral) return true;
          let wEnd = p - 1;
          while (wEnd >= 0 && /\s/.test(body[wEnd])) wEnd -= 1;
          let wStart = wEnd;
          while (wStart >= 0 && /[A-Za-z0-9_$]/.test(body[wStart])) wStart -= 1;
          if (wEnd >= 0 && body.slice(wStart + 1, wEnd + 1) === "default") return false;
          const minIdx = tb ? tb.startIdx + 1 : 0;
          let dP = 0;
          let dB = 0;
          let dK = 0;
          let q = null;
          let ternaryDepth = 0;
          for (let j = minIdx; j < p; j += 1) {
            const c = body[j];
            if (q) {
              if (c === "\\" && j + 1 < p) {
                j += 1;
                continue;
              }
              if (c === q) q = null;
              continue;
            }
            if (c === '"' || c === "'" || c === "`") {
              q = c;
              continue;
            }
            if (c === "(") dP += 1;
            else if (c === ")") dP = Math.max(0, dP - 1);
            else if (c === "{") dB += 1;
            else if (c === "}") {
              if (dB > 0) dB -= 1;
              else ternaryDepth = 0;
            } else if (c === "[") dK += 1;
            else if (c === "]") dK = Math.max(0, dK - 1);
            else if (dP === 0 && dB === 0 && dK === 0) {
              if (c === ";") {
                ternaryDepth = 0;
              } else if (c === "?") {
                if (
                  body[j + 1] === "?" ||
                  (body[j + 1] === "." && !/[0-9]/.test(body[j + 2] || ""))
                ) {
                  j += 1;
                  continue;
                }
                ternaryDepth += 1;
              } else if (c === ":" && ternaryDepth > 0) {
                ternaryDepth -= 1;
              }
            }
          }
          return ternaryDepth > 0;
        }
        if ("=,([?!&|^+-*/%<>~".includes(prevChar)) return true;
        if (/[A-Za-z0-9_$]/.test(prevChar)) {
          let wStart = p;
          while (wStart > 0 && /[A-Za-z0-9_$]/.test(body[wStart - 1])) wStart -= 1;
          const word = body.slice(wStart, p + 1);
          return word === "return" || word === "yield" || word === "await" || word === "throw";
        }
        return false;
      };

      let lastClosedParen = null;
      let hasDynamicPrimaryMutation = false;
      let quote = null;
      let i = 0;
      while (i < body.length) {
        const ch = body[i];
        if (quote) {
          if (ch === "\\" && i + 1 < body.length) {
            i += 2;
            continue;
          }
          if (ch === quote) quote = null;
          i += 1;
          continue;
        }
        if (ch === '"' || ch === "'" || ch === "`") {
          quote = ch;
          i += 1;
          continue;
        }
        if (ch === "." && body.startsWith("...", i)) {
          const tb = bracketStack.length > 0 ? bracketStack[bracketStack.length - 1] : null;
          if (tb && tb.ch === "{" && tb.isObjectLiteral) {
            tb.hasSpread = true;
          }
          i += 3;
          continue;
        }
        if (ch === "{" || ch === "(" || ch === "[") {
          let isReturnObject = false;
          let isObjectLiteral = false;
          let blockBranchGuards = [];
          let ifChainNegatedGuards = null;
          if (ch === "{") {
            const prefix = body.slice(Math.max(0, i - 80), i);
            if (/(?:^|[;{}\s])return\s*$/.test(prefix)) {
              isReturnObject = true;
              isObjectLiteral = true;
            } else {
              const wrapCall = /(?:^|[;{}\s])return\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(\s*$/.exec(prefix);
              if (wrapCall && pureReturnSpreadWrappers.has(wrapCall[1])) {
                isReturnObject = true;
                isObjectLiteral = true;
              } else {
                isObjectLiteral = isObjectLiteralStart(i);
              }
            }
            if (!isObjectLiteral && bracketStack.length > 0) {
              const parentFrame = bracketStack[bracketStack.length - 1];
              const readWordEndingAt = (endSpaceIdx) => {
                let end = endSpaceIdx;
                while (end >= 0 && /\s/.test(body[end])) end -= 1;
                if (end < 0 || !/[A-Za-z0-9_$]/.test(body[end])) {
                  return { word: "", start: -1, prevNonSpace: end >= 0 ? body[end] : "" };
                }
                let start = end;
                while (start > 0 && /[A-Za-z0-9_$]/.test(body[start - 1])) start -= 1;
                let prevNonSpaceIdx = start - 1;
                while (prevNonSpaceIdx >= 0 && /\s/.test(body[prevNonSpaceIdx])) prevNonSpaceIdx -= 1;
                return {
                  word: body.slice(start, end + 1),
                  start,
                  prevNonSpace: prevNonSpaceIdx >= 0 ? body[prevNonSpaceIdx] : "",
                };
              };
              const beforeBrace = readWordEndingAt(i - 1);
              if (
                beforeBrace.word === "else" &&
                beforeBrace.prevNonSpace !== "." &&
                parentFrame.lastIfChainNegatedGuards &&
                body.slice(parentFrame.lastIfChainEndIdx + 1, beforeBrace.start).trim() === ""
              ) {
                blockBranchGuards = [...parentFrame.lastIfChainNegatedGuards];
                ifChainNegatedGuards = null;
              } else if (
                lastClosedParen &&
                body.slice(lastClosedParen.closeIdx + 1, i).trim() === ""
              ) {
                const beforeParen = readWordEndingAt(lastClosedParen.openIdx - 1);
                if (beforeParen.word === "if" && beforeParen.prevNonSpace !== ".") {
                  const rawCond = body.slice(lastClosedParen.openIdx + 1, lastClosedParen.closeIdx);
                  const guard = parseTernaryCondGuard(rawCond);
                  const beforeIf = readWordEndingAt(beforeParen.start - 1);
                  if (
                    beforeIf.word === "else" &&
                    beforeIf.prevNonSpace !== "." &&
                    parentFrame.lastIfChainNegatedGuards &&
                    body.slice(parentFrame.lastIfChainEndIdx + 1, beforeIf.start).trim() === ""
                  ) {
                    blockBranchGuards = [
                      ...parentFrame.lastIfChainNegatedGuards,
                      { cond: guard.cond, value: guard.trueBranchValue },
                    ];
                    ifChainNegatedGuards = [
                      ...parentFrame.lastIfChainNegatedGuards,
                      { cond: guard.cond, value: guard.falseBranchValue },
                    ];
                  } else {
                    blockBranchGuards = [{ cond: guard.cond, value: guard.trueBranchValue }];
                    ifChainNegatedGuards = [{ cond: guard.cond, value: guard.falseBranchValue }];
                  }
                }
              }
            }
          }
          bracketStack.push(
            createBracketFrame(
              ch,
              i,
              isReturnObject,
              isObjectLiteral,
              blockBranchGuards,
              ifChainNegatedGuards
            )
          );
          i += 1;
          continue;
        }
        if (ch === "}" || ch === ")" || ch === "]") {
          const popped = bracketStack.length > 0 ? bracketStack.pop() : null;
          if (ch === ")" && popped && popped.ch === "(") {
            lastClosedParen = { openIdx: popped.startIdx, closeIdx: i };
          }
          if (ch === "}" && popped && popped.ch === "{") {
            if (!popped.isObjectLiteral) {
              const parentFrame = bracketStack.length > 0 ? bracketStack[bracketStack.length - 1] : null;
              if (parentFrame) {
                parentFrame.lastIfChainNegatedGuards = popped.ifChainNegatedGuards;
                parentFrame.lastIfChainEndIdx = popped.ifChainNegatedGuards ? i : -1;
              }
            } else if (popped.objFallbackWorkers.length > 0) {
              if (
                popped.objPrimaryUnresolved ||
                (popped.hasSpread && popped.objPrimaryWorkers.length === 0)
              ) {
                fallbackReviewWorkersUnresolved = true;
              }
              for (const entry of popped.objFallbackWorkers) {
                const { fb, branchGuards: fbGuards } = entry;
                for (const pw of popped.objPrimaryWorkers) {
                  if (
                    !areBranchGuardsMutuallyExclusive(pw.branchGuards, fbGuards) &&
                    isSameModelOrSubmodel(pw.model, fb.model) &&
                    !fb.sameSubmodelPrimaryModels.includes(pw.model)
                  ) {
                    fb.sameSubmodelPrimaryModels.push(pw.model);
                  }
                }
              }
            }
          }
          i += 1;
          continue;
        }
        const matchedIdent =
          ch === "p" &&
          body.startsWith("primaryWorker", i) &&
          (i === 0 || !/[A-Za-z0-9_$]/.test(body[i - 1])) &&
          !/[A-Za-z0-9_$]/.test(body[i + 13] || "")
            ? "primaryWorker"
            : ch === "r" &&
                body.startsWith("reviewWorker", i) &&
                (i === 0 || !/[A-Za-z0-9_$]/.test(body[i - 1])) &&
                !/[A-Za-z0-9_$]/.test(body[i + 12] || "")
              ? "reviewWorker"
              : ch === "s" &&
                  body.startsWith("secondaryReviewWorker", i) &&
                  (i === 0 || !/[A-Za-z0-9_$]/.test(body[i - 1])) &&
                  !/[A-Za-z0-9_$]/.test(body[i + 21] || "")
                ? "secondaryReviewWorker"
                : ch === "f" &&
                    body.startsWith("fallbackReviewWorker", i) &&
                    (i === 0 || !/[A-Za-z0-9_$]/.test(body[i - 1])) &&
                    !/[A-Za-z0-9_$]/.test(body[i + 20] || "")
                  ? "fallbackReviewWorker"
                  : null;

        if (matchedIdent) {
          const identLen = matchedIdent.length;
          const isPrimaryIdent = matchedIdent === "primaryWorker";
          const isSecondaryIdent = matchedIdent === "secondaryReviewWorker";
          const isFallbackIdent = matchedIdent === "fallbackReviewWorker";
          if (isFallbackIdent) {
            sawAnyFallbackReviewWorkerRef = true;
          } else if (isSecondaryIdent) {
            sawAnySecondaryReviewWorkerRef = true;
          } else if (!isPrimaryIdent) {
            sawAnyReviewWorkerRef = true;
          }
          let p = i - 1;
          while (p >= 0 && /\s/.test(body[p])) p -= 1;
          const prevChar = p >= 0 ? body[p] : "";
          let prevWordStart = p;
          while (prevWordStart >= 0 && /[A-Za-z0-9_$]/.test(body[prevWordStart])) prevWordStart -= 1;
          const prevWord = p >= 0 && /[A-Za-z0-9_$]/.test(prevChar) ? body.slice(prevWordStart + 1, p + 1) : "";

          let k = i + identLen;
          while (k < body.length && /\s/.test(body[k])) k += 1;
          const op = body[k] || "";
          const isMemberAccessBefore = prevChar === ".";
          const isAssign = !isMemberAccessBefore && op === "=" && body[k + 1] !== "=";
          const isProp = !isMemberAccessBefore && op === ":";
          const isDeclKeyword = prevWord === "const" || prevWord === "let" || prevWord === "var";
          const topBracket = bracketStack.length > 0 ? bracketStack[bracketStack.length - 1] : null;
          const enclosingBraces = bracketStack.filter((b) => b.ch === "{");
          const topBrace = enclosingBraces.length > 0 ? enclosingBraces[enclosingBraces.length - 1] : null;

          if (isAssign || isProp) {
            const rhsLocalStart = k + 1;
            const stopSet = isProp ? new Set([",", ";", "}"]) : new Set([";", "}"]);
            const rhsLocalEnd = scanJsExprEnd(body, rhsLocalStart, body.length - 1, stopSet);
            const rhsText = body.slice(rhsLocalStart, rhsLocalEnd);
            const parsedRhs = parseReviewWorkerRhsStatic(
              rhsText,
              normalizedLf,
              drBlock.start + rhsLocalStart,
              matchedIdent
            );
            const activeBlockGuards = collectActiveBlockBranchGuards();
            if (isPrimaryIdent) {
              if (isAssign) {
                const workersWithGuards = parsedRhs.workers.map((w) => ({
                  ...w,
                  branchGuards: [...activeBlockGuards, ...w.branchGuards],
                }));
                if (isDeclKeyword) {
                  const targetFrame =
                    prevWord === "var" ? bracketStack[0] : findNearestScopeFrame();
                  if (targetFrame) {
                    targetFrame.declaredPrimary = true;
                    targetFrame.primaryWorkers = workersWithGuards;
                    targetFrame.primaryUnresolved =
                      parsedRhs.unresolved || parsedRhs.selfRefs.length > 0;
                  }
                } else {
                  const targetFrame =
                    findNearestScopeFrame("declaredPrimary") || findNearestScopeFrame();
                  if (targetFrame) {
                    const wasDeclared = targetFrame.declaredPrimary;
                    targetFrame.declaredPrimary = true;
                    targetFrame.primaryWorkers.push(...workersWithGuards);
                    targetFrame.primaryUnresolved =
                      targetFrame.primaryUnresolved ||
                      parsedRhs.unresolved ||
                      (parsedRhs.selfRefs.length > 0 && !wasDeclared);
                  }
                }
              } else if (isProp && topBrace && topBrace.isObjectLiteral) {
                topBrace.objPrimaryWorkers.push(
                  ...parsedRhs.workers.map((w) => ({
                    ...w,
                    branchGuards: [...activeBlockGuards, ...w.branchGuards],
                  }))
                );
                if (parsedRhs.selfRefs.length > 0) {
                  const declFrame = findNearestScopeFrame("declaredPrimary");
                  if (declFrame) {
                    for (const refGuards of parsedRhs.selfRefs) {
                      topBrace.objPrimaryWorkers.push(
                        ...declFrame.primaryWorkers.map((w) => ({
                          ...w,
                          branchGuards: [...activeBlockGuards, ...w.branchGuards, ...refGuards],
                        }))
                      );
                    }
                    if (declFrame.primaryUnresolved) {
                      topBrace.objPrimaryUnresolved = true;
                    }
                  } else {
                    topBrace.objPrimaryUnresolved = true;
                  }
                }
                if (parsedRhs.unresolved) {
                  topBrace.objPrimaryUnresolved = true;
                }
              }
              i = rhsLocalEnd;
              continue;
            }
            if (isFallbackIdent) {
              const createdWorkers = parsedRhs.workers.map((w) => ({
                ...w,
                branchGuards: [...activeBlockGuards, ...w.branchGuards],
                sameSubmodelPrimaryModels: [],
              }));
              for (const w of createdWorkers) {
                fallbackReviewWorkers.push(w);
              }
              if (isAssign) {
                if (isDeclKeyword) {
                  const targetFrame =
                    prevWord === "var" ? bracketStack[0] : findNearestScopeFrame();
                  if (targetFrame) {
                    targetFrame.declaredFallback = true;
                    targetFrame.fallbackWorkers = [...createdWorkers];
                  }
                  if (parsedRhs.selfRefs.length > 0) {
                    fallbackReviewWorkersUnresolved = true;
                  }
                } else {
                  const targetFrame =
                    findNearestScopeFrame("declaredFallback") || findNearestScopeFrame();
                  if (targetFrame) {
                    const wasDeclared = targetFrame.declaredFallback;
                    targetFrame.declaredFallback = true;
                    targetFrame.fallbackWorkers.push(...createdWorkers);
                    if (parsedRhs.selfRefs.length > 0 && !wasDeclared) {
                      fallbackReviewWorkersUnresolved = true;
                    }
                  }
                }
              } else if (isProp && topBrace && topBrace.isObjectLiteral) {
                topBrace.objFallbackWorkers.push(
                  ...createdWorkers.map((fb) => ({ fb, branchGuards: fb.branchGuards }))
                );
                if (parsedRhs.selfRefs.length > 0) {
                  const declFrame = findNearestScopeFrame("declaredFallback");
                  if (declFrame) {
                    for (const refGuards of parsedRhs.selfRefs) {
                      topBrace.objFallbackWorkers.push(
                        ...declFrame.fallbackWorkers.map((fb) => ({
                          fb,
                          branchGuards: [...activeBlockGuards, ...fb.branchGuards, ...refGuards],
                        }))
                      );
                    }
                  } else {
                    fallbackReviewWorkersUnresolved = true;
                  }
                }
              }
              if (parsedRhs.unresolved) {
                fallbackReviewWorkersUnresolved = true;
              }
            } else if (isSecondaryIdent) {
              if (isAssign) {
                const targetFrame =
                  prevWord === "var"
                    ? bracketStack[0]
                    : isDeclKeyword
                      ? findNearestScopeFrame()
                      : findNearestScopeFrame("declaredSecondary") || findNearestScopeFrame();
                const wasDeclared = Boolean(targetFrame?.declaredSecondary);
                if (targetFrame) {
                  targetFrame.declaredSecondary = true;
                }
                if (parsedRhs.selfRefs.length > 0 && (isDeclKeyword || !wasDeclared)) {
                  secondaryReviewWorkersUnresolved = true;
                }
              } else if (
                isProp &&
                parsedRhs.selfRefs.length > 0 &&
                !findNearestScopeFrame("declaredSecondary")
              ) {
                secondaryReviewWorkersUnresolved = true;
              }
              for (const w of parsedRhs.workers) {
                secondaryReviewWorkers.push(w);
              }
              if (parsedRhs.unresolved) {
                secondaryReviewWorkersUnresolved = true;
              }
            } else {
              if (isAssign) {
                const targetFrame =
                  prevWord === "var"
                    ? bracketStack[0]
                    : isDeclKeyword
                      ? findNearestScopeFrame()
                      : findNearestScopeFrame("declaredReview") || findNearestScopeFrame();
                const wasDeclared = Boolean(targetFrame?.declaredReview);
                if (targetFrame) {
                  targetFrame.declaredReview = true;
                }
                if (parsedRhs.selfRefs.length > 0 && (isDeclKeyword || !wasDeclared)) {
                  reviewWorkersUnresolved = true;
                }
              } else if (
                isProp &&
                parsedRhs.selfRefs.length > 0 &&
                !findNearestScopeFrame("declaredReview")
              ) {
                reviewWorkersUnresolved = true;
              }
              let pairedWithExplicitClaudePrimary = false;
              if (isProp && topBrace && topBrace.isObjectLiteral) {
                const objBlk = extractBracedBlock(body, topBrace.startIdx);
                if (objBlk) {
                  pairedWithExplicitClaudePrimary = inspectExplicitClaudePrimary(
                    objBlk.text,
                    drBlock.start + objBlk.start
                  );
                }
              }
              for (const w of parsedRhs.workers) {
                reviewWorkers.push({ ...w, pairedWithExplicitClaudePrimary });
              }
              if (parsedRhs.unresolved) {
                reviewWorkersUnresolved = true;
              }
            }
            i = rhsLocalEnd;
            continue;
          }

          // 허용되는 안전한 비-대입 참조:
          // 1) 미초기화 선언 (`let reviewWorker;`, `var reviewWorker;`)
          const isUninitDecl = (prevWord === "let" || prevWord === "var") && (op === ";" || op === ",");
          // 2) 단순 반환 (`return reviewWorker;`)
          const isBareReturn = prevWord === "return" && (op === ";" || op === "}" || op === "");
          // 3) 객체 리터럴 / 반환 객체의 단축 속성 (`const o = { reviewWorker }`는 Fail-Closed 유지)
          const isObjectLiteralShorthand =
            Boolean(topBracket && topBracket.ch === "{" && topBracket.isObjectLiteral) &&
            (prevChar === "{" || prevChar === ",") &&
            (op === "," || op === "}");
          const isReturnObjectShorthand =
            isObjectLiteralShorthand && Boolean(topBracket.isReturnObject);

          if (isPrimaryIdent) {
            if (isUninitDecl) {
              const targetFrame = prevWord === "var" ? bracketStack[0] : findNearestScopeFrame();
              if (targetFrame) {
                targetFrame.declaredPrimary = true;
              }
            } else if (isObjectLiteralShorthand && topBracket) {
              const declFrame = findNearestScopeFrame("declaredPrimary");
              if (declFrame) {
                topBracket.objPrimaryWorkers.push(...declFrame.primaryWorkers);
                if (declFrame.primaryUnresolved) {
                  topBracket.objPrimaryUnresolved = true;
                }
              } else {
                topBracket.objPrimaryUnresolved = true;
              }
            } else {
              let isPrimaryPropMut = false;
              if (op === ".") {
                let m = k + 1;
                while (m < body.length && /[A-Za-z0-9_$.\s]/.test(body[m])) m += 1;
                if (body[m] === "=" && body[m + 1] !== "=" && body[m + 1] !== ">") {
                  isPrimaryPropMut = true;
                }
              }
              if ((isMemberAccessBefore && op === "=" && body[k + 1] !== "=") || isPrimaryPropMut) {
                hasDynamicPrimaryMutation = true;
              }
            }
            // 그 외 `primaryWorker` 참조(조건문 읽기 등)는 reviewWorker 검사에 영향을 주지 않는다.
            i += identLen;
            continue;
          }

          if (isFallbackIdent) {
            if (isUninitDecl) {
              const targetFrame = prevWord === "var" ? bracketStack[0] : findNearestScopeFrame();
              if (targetFrame) {
                targetFrame.declaredFallback = true;
                targetFrame.fallbackWorkers = [];
              }
            } else if (isObjectLiteralShorthand && topBracket) {
              const declFrame = findNearestScopeFrame("declaredFallback");
              if (declFrame) {
                topBracket.objFallbackWorkers.push(
                  ...declFrame.fallbackWorkers.map((fb) => ({
                    fb,
                    branchGuards: fb.branchGuards,
                  }))
                );
              } else {
                fallbackReviewWorkersUnresolved = true;
              }
            } else if (isBareReturn && !findNearestScopeFrame("declaredFallback")) {
              fallbackReviewWorkersUnresolved = true;
            }
          } else if (isSecondaryIdent) {
            if (isUninitDecl) {
              const targetFrame = prevWord === "var" ? bracketStack[0] : findNearestScopeFrame();
              if (targetFrame) {
                targetFrame.declaredSecondary = true;
              }
            } else if (
              (isReturnObjectShorthand || isBareReturn) &&
              !findNearestScopeFrame("declaredSecondary")
            ) {
              secondaryReviewWorkersUnresolved = true;
            }
          } else {
            if (isUninitDecl) {
              const targetFrame = prevWord === "var" ? bracketStack[0] : findNearestScopeFrame();
              if (targetFrame) {
                targetFrame.declaredReview = true;
              }
            } else if (
              (isReturnObjectShorthand || isBareReturn) &&
              !findNearestScopeFrame("declaredReview")
            ) {
              reviewWorkersUnresolved = true;
            }
          }

          if (!isUninitDecl && !isBareReturn && !isReturnObjectShorthand) {
            if (isFallbackIdent) {
              fallbackReviewWorkersUnresolved = true;
            } else if (isSecondaryIdent) {
              secondaryReviewWorkersUnresolved = true;
            } else {
              reviewWorkersUnresolved = true;
            }
          }
          i += identLen;
          continue;
        }
        i += 1;
      }
      if (hasDynamicPrimaryMutation && fallbackReviewWorkers.length > 0) {
        fallbackReviewWorkersUnresolved = true;
      }
    }
  }

  return {
    botsFound: Boolean(gonStock03Bots && (Object.keys(gonStock03Bots).length > 0 || botsHasDynamicProp)),
    gonStock03Bots,
    botsHasDynamicProp,
    botsLine,
    reviewWorkersFound:
      decideRouteFound &&
      (reviewWorkers.length > 0 ||
        secondaryReviewWorkers.length > 0 ||
        fallbackReviewWorkers.length > 0 ||
        ((sawAnyReviewWorkerRef || sawAnySecondaryReviewWorkerRef || sawAnyFallbackReviewWorkerRef) &&
          (reviewWorkersUnresolved ||
            secondaryReviewWorkersUnresolved ||
            fallbackReviewWorkersUnresolved))),
    reviewWorkersUnresolved:
      reviewWorkersUnresolved || secondaryReviewWorkersUnresolved || fallbackReviewWorkersUnresolved,
    reviewWorkers,
    secondaryReviewWorkers,
    fallbackReviewWorkers,
  };
}

/**
 * `src/project-registry.mjs` 텍스트에서 실행/import 없이 `GON_STOCK03_FLEET_BOTS` 정적 구조를 추출한다.
 * @param {string} rawText
 */
function analyzeProjectRegistryStatic(rawText) {
  const normalizedLf = rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const stripped = stripJsCommentsPreserveLines(normalizedLf);

  const match = /\bGON_STOCK03_FLEET_BOTS\b\s*=\s*(?:Object\.freeze\s*\(\s*)?\{/.exec(stripped);
  if (!match) {
    return { found: false, bots: null, hasDynamicProp: false, line: null };
  }
  const openIdx = stripped.indexOf("{", match.index);
  const block = extractBracedBlock(stripped, openIdx);
  if (!block) {
    return { found: false, bots: null, hasDynamicProp: false, line: null };
  }
  const parsed = parseObjectLiteralProps(block.text, normalizedLf, block.start);
  if (Object.keys(parsed.props).length === 0 && !parsed.hasDynamicProp) {
    return { found: false, bots: null, hasDynamicProp: false, line: null };
  }
  return {
    found: true,
    bots: parsed.props,
    hasDynamicProp: parsed.hasDynamicProp,
    line: offsetToLine(normalizedLf, block.start),
  };
}

/**
 * 봇 디렉터리의 `bot.json`에서 봇 메타데이터를 직접 읽는다(`scripts/install.mjs` import 금지).
 * 공용 예산(`budget`, `maxFileBytes`)을 적용해 한도 초과 여부를 함께 반환한다.
 * @param {string} botDirPath
 * @param {string} dirName
 * @param {string} homeDir
 * @param {{ maxFileBytes?: number, budget?: { totalBytes: number, maxTotalBytes: number, startedAt: number, maxDurationMs: number } }} [readOpts]
 */
function readBotMetaDirect(botDirPath, dirName, homeDir, readOpts = {}) {
  const botJsonPath = path.join(botDirPath, "bot.json");
  let name = dirName;
  let id = null;
  let agent = null;
  const maxBytes = Math.min(256 * 1024, readOpts.maxFileBytes ?? 256 * 1024);
  const readRes = safeReadFileInBoundary(botJsonPath, homeDir, {
    maxFileBytes: maxBytes,
    budget: readOpts.budget,
  });
  let limitExceeded = false;
  if (readRes.ok) {
    try {
      const parsed = JSON.parse(readRes.text);
      if (parsed && typeof parsed === "object") {
        if (typeof parsed.name === "string" && parsed.name.trim()) name = parsed.name.trim();
        if (typeof parsed.id === "string" && parsed.id.trim()) id = parsed.id.trim();
        if (typeof parsed.agent === "string" && parsed.agent.trim()) agent = parsed.agent.trim();
      }
    } catch {
      // 손상된 bot.json은 폴더명으로 폴백
    }
  } else if (
    readRes.reason === "TIME_LIMIT_EXCEEDED" ||
    readRes.reason === "FILE_SIZE_LIMIT_EXCEEDED" ||
    readRes.reason === "TOTAL_SIZE_LIMIT_EXCEEDED"
  ) {
    limitExceeded = true;
  }
  return { dirName, dirPath: botDirPath, name, id, agent, limitExceeded };
}

/**
 * 선택 소스 `bot-memory-history/<bot-id>.json`에서 줄 단위 변경 출처 맵을 읽는다.
 * 공용 예산(`budget`, `maxFileBytes`)을 적용해 gate의 1MB/10MB/5초 한도를 우회하지 않는다.
 * @param {string} homeDir
 * @param {{ dirName: string, id: string | null }} bot
 * @param {{ maxFileBytes?: number, budget?: { totalBytes: number, maxTotalBytes: number, startedAt: number, maxDurationMs: number } }} [readOpts]
 * @returns {{ status: "ok" | "unavailable", reason: string | null, limitExceeded: boolean, byNormalizedLine: Map<string, { kind: string, source: string | null }> }}
 */
function loadBotMemoryHistory(homeDir, bot, readOpts = {}) {
  const candidates = [];
  if (bot.id) candidates.push(path.join(homeDir, ".orca/bot-memory-history", `${bot.id}.json`));
  candidates.push(path.join(homeDir, ".orca/bot-memory-history", `${bot.dirName}.json`));

  const maxBytes = Math.min(2 * 1024 * 1024, readOpts.maxFileBytes ?? 2 * 1024 * 1024);
  let readRes = null;
  for (const cand of candidates) {
    const r = safeReadFileInBoundary(cand, homeDir, {
      maxFileBytes: maxBytes,
      budget: readOpts.budget,
    });
    if (r.ok) {
      readRes = r;
      break;
    }
    if (r.reason !== "NOT_FOUND") {
      const isLimit =
        r.reason === "TIME_LIMIT_EXCEEDED" ||
        r.reason === "FILE_SIZE_LIMIT_EXCEEDED" ||
        r.reason === "TOTAL_SIZE_LIMIT_EXCEEDED";
      return { status: "unavailable", reason: r.reason, limitExceeded: isLimit, byNormalizedLine: new Map() };
    }
  }
  if (!readRes) {
    return { status: "unavailable", reason: "NOT_FOUND", limitExceeded: false, byNormalizedLine: new Map() };
  }

  let parsed;
  try {
    parsed = JSON.parse(readRes.text);
  } catch {
    return { status: "unavailable", reason: "INVALID_HISTORY_JSON", limitExceeded: false, byNormalizedLine: new Map() };
  }

  const entries = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.entries)
      ? parsed.entries
      : Array.isArray(parsed?.history)
        ? parsed.history
        : Array.isArray(parsed?.items)
          ? parsed.items
          : null;
  if (!entries) {
    return { status: "unavailable", reason: "UNEXPECTED_HISTORY_SCHEMA", limitExceeded: false, byNormalizedLine: new Map() };
  }

  /** @type {Map<string, { kind: string, source: string | null }>} */
  const byNormalizedLine = new Map();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const rawLine =
      typeof entry.fact === "string"
        ? entry.fact
        : typeof entry.line === "string"
          ? entry.line
          : typeof entry.text === "string"
            ? entry.text
            : typeof entry.after === "string"
              ? entry.after
              : typeof entry.content === "string"
                ? entry.content
                : null;
    if (!rawLine) continue;
    const norm = normalizeForCompare(rawLine);
    if (!norm) continue;
    const kind =
      typeof entry.by?.kind === "string"
        ? entry.by.kind
        : typeof entry.byKind === "string"
          ? entry.byKind
          : "unknown";
    const source =
      typeof entry.by?.source === "string"
        ? entry.by.source
        : typeof entry.source === "string"
          ? entry.source
          : null;
    byNormalizedLine.set(norm, { kind, source });
  }
  return { status: "ok", reason: null, limitExceeded: false, byNormalizedLine };
}

/**
 * 지정된 디렉터리에서 심볼릭 링크를 차단하며 1단계 또는 재귀적으로 `.md` 파일을 수집한다.
 * 디렉터리 `lstat`/`readdir` 실패도 누락하지 않고 오류 항목으로 반환한다.
 * @param {string} dirPath
 * @param {string} boundaryRoot
 * @param {{ recursive?: boolean, maxDepth?: number, excludeDirs?: Set<string>, excludeFiles?: Set<string> }} [opts]
 * @returns {Array<{ absPath: string, errorReason: string | null }>}
 */
function listMarkdownFilesSafe(dirPath, boundaryRoot, opts = {}) {
  const recursive = Boolean(opts.recursive);
  const maxDepth = opts.maxDepth ?? 3;
  const excludeDirs = opts.excludeDirs ?? new Set();
  const excludeFiles = opts.excludeFiles ?? new Set();
  /** @type {Array<{ absPath: string, errorReason: string | null }>} */
  const results = [];

  function walk(curDir, depth) {
    let st;
    try {
      st = lstatSync(curDir);
    } catch (err) {
      if (err && err.code === "ENOENT") return;
      results.push({ absPath: curDir, errorReason: "STAT_ERROR" });
      return;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      results.push({ absPath: curDir, errorReason: st.isSymbolicLink() ? "SYMLINK_FORBIDDEN" : "NOT_A_DIRECTORY" });
      return;
    }
    let entries;
    try {
      entries = readdirSync(curDir, { withFileTypes: true }).sort((a, b) => cmpStr(a.name, b.name));
    } catch {
      results.push({ absPath: curDir, errorReason: "DIR_READ_ERROR" });
      return;
    }
    for (const ent of entries) {
      const full = path.join(curDir, ent.name);
      if (ent.isSymbolicLink()) {
        if (ent.name.endsWith(".md") || (recursive && !excludeDirs.has(ent.name))) {
          results.push({ absPath: full, errorReason: "SYMLINK_FORBIDDEN" });
        }
        continue;
      }
      if (ent.isDirectory()) {
        if (recursive && depth < maxDepth && !excludeDirs.has(ent.name)) {
          walk(full, depth + 1);
        }
        continue;
      }
      if (ent.name.endsWith(".md") && !excludeFiles.has(ent.name)) {
        results.push({ absPath: full, errorReason: ent.isFile() ? null : "NON_REGULAR_FILE" });
      }
    }
  }

  walk(dirPath, 0);
  return results.sort((a, b) => cmpStr(a.absPath, b.absPath));
}

/** CH010에서 critical로 승격할 P0 공개 보안·인젝션·심볼릭 링크 위반 코드 */
const CH010_CRITICAL_RULES = new Set([
  "SECRET_TOKEN_DETECTED",
  "ACCOUNT_NUMBER_DETECTED",
  "HOME_PATH_DETECTED",
  "URL_QUERY_FORBIDDEN",
  "UNSAFE_URI_SCHEME",
  "INTERNAL_AUTOMATION_ID_DETECTED",
  "PROMPT_INJECTION_DETECTED",
  "UNSAFE_FILE_TYPE",
  "UNSAFE_DIR_TYPE",
]);

/**
 * 아틀라스 디렉터리를 원문·절대 홈 경로 무노출 표시 경로로 변환한다.
 * @param {string} absAtlasDir
 * @param {string} homeDir
 * @param {string} repoRoot
 * @returns {string}
 */
function toAtlasDisplayDir(absAtlasDir, homeDir, repoRoot) {
  const base = toDisplayPath(absAtlasDir, homeDir, repoRoot);
  if (!base.startsWith("<external>/")) return base;
  const resolvedAbs = path.resolve(absAtlasDir);
  const baseName = path.basename(resolvedAbs);
  const parentName = path.basename(path.dirname(resolvedAbs));
  const safeBase =
    /^[A-Za-z0-9._-]{1,64}$/.test(baseName) && scanSecurityViolations(baseName, "").length === 0
      ? baseName
      : "<atlas>";
  if (
    parentName &&
    parentName !== "/" &&
    parentName !== "." &&
    /^[A-Za-z0-9._-]{1,64}$/.test(parentName) &&
    scanSecurityViolations(parentName, "").length === 0
  ) {
    return `<external>/${parentName}/${safeBase}`;
  }
  return `<external>/${safeBase}`;
}

/**
 * 아틀라스 검증·감사 오류 코드를 안전한 대문자 식별자로 정규화한다.
 * @param {unknown} rawRule
 * @returns {string}
 */
function sanitizeAtlasErrorCode(rawRule) {
  const str = typeof rawRule === "string" ? rawRule.trim() : "";
  return /^[A-Z0-9_]{1,64}$/.test(str) ? str : "ATLAS_UNKNOWN_ERROR";
}

/**
 * 아틀라스 내부 상대 파일 경로에서 비표준·민감 문자열이 섞인 파일명을 마스킹해 원문 0바이트 비반향을 보장한다.
 * @param {unknown} rawFile
 * @returns {string}
 */
function sanitizeAtlasRelFile(rawFile) {
  if (typeof rawFile !== "string" || !rawFile.trim() || rawFile.trim() === ".") {
    return ".";
  }
  const parts = rawFile.trim().replace(/\\/g, "/").split("/").filter(Boolean);
  if (parts.length === 0) return ".";
  const root = parts[0];
  if (root === "meta.json" || root === "roadmap.json") {
    return parts.length === 1 ? root : "<redacted-file>";
  }
  if (root === "nodes" || root === "decisions") {
    if (parts.length === 1) return root;
    if (parts.length === 2) {
      const seg = parts[1];
      return /^[a-z0-9-]{1,80}\.json$/.test(seg) && scanSecurityViolations(seg, "").length === 0
        ? `${root}/${seg}`
        : `${root}/<redacted-entry>.json`;
    }
    return `${root}/<redacted-entry>.json`;
  }
  if (root === "events") {
    if (parts.length === 1) return "events";
    const monthSeg = /^\d{4}-(?:0[1-9]|1[0-2])$/.test(parts[1]) ? parts[1] : "<redacted-month>";
    if (parts.length === 2) return `events/${monthSeg}`;
    if (parts.length === 3) {
      const evSeg = parts[2];
      return /^(?:pending|[1-9]\d*)-[a-z0-9][a-z0-9-]{0,60}\.json$/.test(evSeg) &&
        scanSecurityViolations(evSeg, "").length === 0
        ? `events/${monthSeg}/${evSeg}`
        : `events/${monthSeg}/<redacted-event>.json`;
    }
    return `events/${monthSeg}/<redacted-event>.json`;
  }
  return "<redacted-file>";
}

/**
 * JSON 필드 경로에서 안전하지 않은 문자열을 차단해 원문 0바이트 비반향을 보장한다.
 * @param {unknown} rawJsonPath
 * @returns {string}
 */
function sanitizeAtlasFieldPath(rawJsonPath) {
  if (typeof rawJsonPath !== "string" || !rawJsonPath.trim()) return "$";
  const trimmed = rawJsonPath.trim();
  if (!/^[$.[\]A-Za-z0-9_<>:-]{1,160}$/.test(trimmed)) return "$";
  if (scanSecurityViolations(trimmed, "").length > 0) return "$";
  return trimmed;
}

/**
 * 지정 디렉터리에 심볼릭 링크가 아닌 `.git`(디렉터리 또는 워크트리 gitfile)이 존재하는지 확인한다.
 * @param {string} dirPath
 * @returns {boolean}
 */
function hasGitRepoMarker(dirPath) {
  try {
    const st = lstatSync(path.join(dirPath, ".git"));
    return !st.isSymbolicLink() && (st.isDirectory() || st.isFile());
  } catch {
    return false;
  }
}

/**
 * `.project-atlas` 디렉터리(`dist` 제외)의 결정론적 트리 SHA-256 다이제스트를 계산하고 읽기 실패·예산 초과를 추적한다(심볼릭 링크 미추적).
 * @param {string} absAtlasDir
 * @param {{ maxFileBytes?: number, budget?: { totalBytes: number, maxTotalBytes: number, startedAt: number, maxDurationMs: number } }} [readOpts]
 * @returns {{
 *   sha256: string,
 *   missing: boolean,
 *   hasReadError: boolean,
 *   limitExceeded: boolean,
 *   errorReason: string | null,
 *   chargedBytes: number,
 * }}
 */
function inspectAndHashAtlasTree(absAtlasDir, readOpts = {}) {
  const beforeBytes = readOpts.budget ? readOpts.budget.totalBytes : 0;
  let rootSt;
  try {
    rootSt = lstatSync(absAtlasDir);
  } catch (err) {
    const isMissing = Boolean(err && typeof err === "object" && "code" in err && err.code === "ENOENT");
    return {
      sha256: sha256Hex(isMissing ? "atlas:missing" : "atlas:stat-error"),
      missing: isMissing,
      hasReadError: !isMissing,
      limitExceeded: false,
      errorReason: isMissing ? "DIR_NOT_FOUND" : "STAT_ERROR",
      chargedBytes: 0,
    };
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    return {
      sha256: sha256Hex("atlas:non-directory"),
      missing: false,
      hasReadError: false,
      limitExceeded: false,
      errorReason: null,
      chargedBytes: 0,
    };
  }

  /** @type {string[]} */
  const parts = [];
  let hasReadError = false;
  let limitExceeded = false;
  /** @type {string | null} */
  let errorReason = null;

  const walk = (dirAbs, relPrefix, depth) => {
    if (depth > 3 || limitExceeded) return;
    if (readOpts.budget && Date.now() - readOpts.budget.startedAt > readOpts.budget.maxDurationMs) {
      limitExceeded = true;
      errorReason = "TIME_LIMIT_EXCEEDED";
      return;
    }
    let entries;
    try {
      entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) => cmpStr(a.name, b.name));
    } catch {
      hasReadError = true;
      if (!errorReason) errorReason = "READ_ERROR";
      return;
    }
    for (const ent of entries) {
      if (limitExceeded) break;
      if (depth === 0 && ent.name === "dist") continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const full = path.join(dirAbs, ent.name);
      if (ent.isSymbolicLink()) {
        parts.push(`symlink:${sanitizeAtlasRelFile(rel)}`);
        continue;
      }
      if (ent.isDirectory()) {
        walk(full, rel, depth + 1);
      } else if (ent.isFile() && ent.name.endsWith(".json")) {
        const rd = safeReadFileInBoundary(full, absAtlasDir, readOpts);
        parts.push(`file:${sanitizeAtlasRelFile(rel)}:${rd.ok ? rd.sha256 : rd.reason}`);
        if (!rd.ok) {
          if (
            rd.reason === "TIME_LIMIT_EXCEEDED" ||
            rd.reason === "FILE_SIZE_LIMIT_EXCEEDED" ||
            rd.reason === "TOTAL_SIZE_LIMIT_EXCEEDED"
          ) {
            limitExceeded = true;
            errorReason = rd.reason;
            break;
          }
          if (rd.reason !== "SYMLINK_FORBIDDEN" && rd.reason !== "NON_REGULAR_FILE") {
            hasReadError = true;
            if (!errorReason) errorReason = rd.reason;
          }
        }
      } else {
        parts.push(`other:${sanitizeAtlasRelFile(rel)}`);
      }
    }
  };
  walk(absAtlasDir, "", 0);
  const chargedBytes = readOpts.budget ? Math.max(0, readOpts.budget.totalBytes - beforeBytes) : 0;
  return {
    sha256: sha256Hex(parts.join("\n")),
    missing: false,
    hasReadError,
    limitExceeded,
    errorReason,
    chargedBytes,
  };
}

/**
 * 스캔 대상 문서·라우팅·템플릿·전역·네이티브·이력·Item·아틀라스 소스를 읽기 전용으로 수집한다.
 *
 * @param {{
 *   homeDir?: string,
 *   repoRoot?: string,
 *   layers?: string[],
 *   itemsJsonPath?: string | null,
 *   atlasDirs?: string[],
 *   policy?: any,
 *   budget?: { totalBytes: number, maxTotalBytes: number, startedAt: number, maxDurationMs: number } | null,
 * }} [options]
 */
export function collectSources(options = {}) {
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const repoRoot = path.resolve(options.repoRoot || path.join(homeDir, "orca/projects/gon-orca-bots"));
  const layers = new Set(Array.isArray(options.layers) ? options.layers : ["docs", "native", "claude-mem"]);
  const policy = options.policy ? validatePolicy(options.policy) : DEFAULT_POLICY;
  const maxFileBytes = options.budget
    ? policy.limits.gateMaxFileBytes
    : policy.limits.scanMaxFileBytes;
  const readOpts = { maxFileBytes, budget: options.budget || undefined };

  /** @type {Array<{ id: string, required: boolean, status: "ok" | "unavailable" | "skipped" | "error", reason: string | null }>} */
  const sources = [];
  /** @type {Array<any>} */
  const documents = [];
  /** @type {Array<{ path: string, sha256: string }>} */
  const fileHashes = [];
  /** @type {Map<string, Map<string, { kind: string, source: string | null }>>} */
  const historyByBotDir = new Map();
  let limitExceeded = false;

  const recordRead = (id, required, layer, absPath, boundaryRoot, extra = {}) => {
    const res = safeReadFileInBoundary(absPath, boundaryRoot, readOpts);
    const displayPath = toDisplayPath(absPath, homeDir, repoRoot);
    if (!res.ok) {
      const isSizeOrTimeLimit =
        res.reason === "TIME_LIMIT_EXCEEDED" ||
        res.reason === "FILE_SIZE_LIMIT_EXCEEDED" ||
        res.reason === "TOTAL_SIZE_LIMIT_EXCEEDED";
      // 선택 소스(global/native/journal)의 비-예산 파일 크기 초과는 해당 소스만 unavailable로 격리
      if (isSizeOrTimeLimit && (options.budget || required || CRITICAL_CAPABLE_LAYERS.has(layer))) {
        limitExceeded = true;
      }
      // critical 가능 레이어(soul·memory·skill·bot_note·template)와 정적 분석 파일의 비-ENOENT 오류는 모두 error로 기록해 complete:false 보장
      const isFailClosedError =
        required ||
        (CRITICAL_CAPABLE_LAYERS.has(layer) && res.reason !== "NOT_FOUND") ||
        ((id === "repo:src/triage-router.mjs" || id === "repo:src/project-registry.mjs") &&
          res.reason !== "NOT_FOUND");
      sources.push({
        id,
        required,
        status: isFailClosedError ? "error" : "unavailable",
        reason: res.reason,
      });
      return null;
    }
    sources.push({ id, required, status: "ok", reason: null });
    fileHashes.push({ path: displayPath, sha256: res.sha256 });
    const doc = {
      id,
      layer,
      absPath,
      path: displayPath,
      rawBuffer: res.buffer,
      rawText: res.text,
      fileSha256: res.sha256,
      ...extra,
    };
    documents.push(doc);
    return doc;
  };

  // === 1. docs 계층: Orca 봇 문서, 전역 스킬, 저장소 프로필/라우터/레지스트리/템플릿 ===
  if (layers.has("docs")) {
    const botsRoot = path.join(homeDir, ".orca/bots");
    let botsRootSt = null;
    let botsRootStatErr = null;
    try {
      botsRootSt = lstatSync(botsRoot);
    } catch (err) {
      botsRootSt = null;
      botsRootStatErr = err && err.code === "ENOENT" ? "NOT_FOUND" : "STAT_ERROR";
    }
    if (!botsRootSt) {
      sources.push({ id: "bots-dir", required: true, status: "error", reason: botsRootStatErr });
    } else if (botsRootSt.isSymbolicLink() || !botsRootSt.isDirectory()) {
      sources.push({
        id: "bots-dir",
        required: true,
        status: "error",
        reason: botsRootSt.isSymbolicLink() ? "SYMLINK_FORBIDDEN" : "NOT_A_DIRECTORY",
      });
    } else {
      let botEntries = null;
      try {
        botEntries = readdirSync(botsRoot, { withFileTypes: true }).sort((a, b) => cmpStr(a.name, b.name));
      } catch {
        sources.push({ id: "bots-dir", required: true, status: "error", reason: "DIR_READ_ERROR" });
      }
      if (botEntries !== null) {
        sources.push({ id: "bots-dir", required: true, status: "ok", reason: null });
        for (const ent of botEntries) {
          if (ent.isSymbolicLink()) {
            sources.push({
              id: `bot:${ent.name}`,
              required: true,
              status: "error",
              reason: "SYMLINK_FORBIDDEN",
            });
            continue;
          }
          if (!ent.isDirectory()) continue;
          const botDirPath = path.join(botsRoot, ent.name);
          const bot = readBotMetaDirect(botDirPath, ent.name, homeDir, readOpts);
          if (bot.limitExceeded) limitExceeded = true;

          // 선택 소스: bot-memory-history (공용 예산 적용)
          const hist = loadBotMemoryHistory(homeDir, bot, readOpts);
          if (hist.limitExceeded) limitExceeded = true;
          if (hist.status === "ok") {
            historyByBotDir.set(bot.dirName, hist.byNormalizedLine);
          }

          // 필수: 봇별 SOUL.md & MEMORY.md
          recordRead(`bot:${bot.dirName}:SOUL.md`, true, "soul", path.join(botDirPath, "SOUL.md"), homeDir, {
            botName: bot.name,
            botDirName: bot.dirName,
            botId: bot.id,
          });
          recordRead(`bot:${bot.dirName}:MEMORY.md`, true, "memory", path.join(botDirPath, "MEMORY.md"), homeDir, {
            botName: bot.name,
            botDirName: bot.dirName,
            botId: bot.id,
          });

          // 봇별 skills/*/SKILL.md (ENOENT만 정상; 권한 오류·심볼릭 링크·목록 조회 실패는 모두 error -> complete:false)
          const skillsDir = path.join(botDirPath, "skills");
          let skSt = null;
          let skStatErr = null;
          try {
            skSt = lstatSync(skillsDir);
          } catch (err) {
            if (!err || err.code !== "ENOENT") {
              skStatErr = "STAT_ERROR";
            }
          }
          if (skStatErr) {
            sources.push({ id: `bot:${bot.dirName}:skills`, required: false, status: "error", reason: skStatErr });
          } else if (skSt) {
            if (skSt.isSymbolicLink() || !skSt.isDirectory()) {
              sources.push({
                id: `bot:${bot.dirName}:skills`,
                required: false,
                status: "error",
                reason: skSt.isSymbolicLink() ? "SYMLINK_FORBIDDEN" : "NOT_A_DIRECTORY",
              });
            } else {
              let skEntries = null;
              try {
                skEntries = readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) =>
                  cmpStr(a.name, b.name)
                );
              } catch {
                sources.push({
                  id: `bot:${bot.dirName}:skills`,
                  required: false,
                  status: "error",
                  reason: "DIR_READ_ERROR",
                });
              }
              if (skEntries !== null) {
                for (const skEnt of skEntries) {
                  if (skEnt.isSymbolicLink()) {
                    sources.push({
                      id: `bot:${bot.dirName}:skill:${skEnt.name}`,
                      required: false,
                      status: "error",
                      reason: "SYMLINK_FORBIDDEN",
                    });
                    continue;
                  }
                  if (!skEnt.isDirectory()) continue;
                  const skillMd = path.join(skillsDir, skEnt.name, "SKILL.md");
                  let smSt = null;
                  let smErr = null;
                  try {
                    smSt = lstatSync(skillMd);
                  } catch (err) {
                    if (!err || err.code !== "ENOENT") smErr = "STAT_ERROR";
                  }
                  if (smErr) {
                    sources.push({
                      id: `bot:${bot.dirName}:skill:${skEnt.name}`,
                      required: false,
                      status: "error",
                      reason: smErr,
                    });
                  } else if (smSt) {
                    recordRead(`bot:${bot.dirName}:skill:${skEnt.name}`, false, "skill", skillMd, homeDir, {
                      botName: bot.name,
                      botDirName: bot.dirName,
                      skillName: skEnt.name,
                    });
                  }
                }
              }
            }
          }

          // 봇별 memory/*.md (현행 절차 문서 bot_note; decisions/ 원장 제외) 및 memory/journal/*.md
          const memoryDir = path.join(botDirPath, "memory");
          let memSt = null;
          let memStatErr = null;
          try {
            memSt = lstatSync(memoryDir);
          } catch (err) {
            if (!err || err.code !== "ENOENT") {
              memStatErr = "STAT_ERROR";
            }
          }
          if (memStatErr) {
            sources.push({ id: `bot:${bot.dirName}:memory`, required: false, status: "error", reason: memStatErr });
          } else if (memSt) {
            if (memSt.isSymbolicLink() || !memSt.isDirectory()) {
              sources.push({
                id: `bot:${bot.dirName}:memory`,
                required: false,
                status: "error",
                reason: memSt.isSymbolicLink() ? "SYMLINK_FORBIDDEN" : "NOT_A_DIRECTORY",
              });
            } else {
              const topMdFiles = listMarkdownFilesSafe(memoryDir, homeDir, { recursive: false });
              for (const item of topMdFiles) {
                const isDirItself = item.absPath === memoryDir;
                const base = path.basename(item.absPath);
                const srcId = isDirItself ? `bot:${bot.dirName}:memory` : `bot:${bot.dirName}:memory:${base}`;
                if (item.errorReason) {
                  sources.push({
                    id: srcId,
                    required: false,
                    status: "error",
                    reason: item.errorReason,
                  });
                  continue;
                }
                recordRead(srcId, false, "bot_note", item.absPath, homeDir, {
                  botName: bot.name,
                  botDirName: bot.dirName,
                });
              }

              const journalDir = path.join(memoryDir, "journal");
              let jSt = null;
              try {
                jSt = lstatSync(journalDir);
              } catch {
                jSt = null;
              }
              if (jSt) {
                const journalFiles = listMarkdownFilesSafe(journalDir, homeDir, {
                  recursive: true,
                  maxDepth: 2,
                });
                for (const item of journalFiles) {
                  const relJ = path.relative(journalDir, item.absPath).split(path.sep).join("/") || ".";
                  if (item.errorReason) {
                    sources.push({
                      id: `bot:${bot.dirName}:journal:${relJ}`,
                      required: false,
                      status: "unavailable",
                      reason: item.errorReason,
                    });
                    continue;
                  }
                  recordRead(`bot:${bot.dirName}:journal:${relJ}`, false, "journal", item.absPath, homeDir, {
                    botName: bot.name,
                    botDirName: bot.dirName,
                  });
                }
              }
            }
          }
        }
      }
    }

    // 필수: 전역 gon-orca-bots/SKILL.md
    recordRead(
      "global-skill:gon-orca-bots",
      true,
      "skill",
      path.join(homeDir, ".agents/skills/gon-orca-bots/SKILL.md"),
      homeDir,
      { skillName: "gon-orca-bots" }
    );

    // 필수: 저장소 profiles/gon-stock03.json
    recordRead(
      "repo:profiles/gon-stock03.json",
      true,
      "routing",
      path.join(repoRoot, "profiles/gon-stock03.json"),
      repoRoot,
      { routingKind: "profile_json", profileOrigin: "repo" }
    );

    // 선택: 배포본 프로필 (~/.local/opt/gon-stock03-bot/profiles/gon-stock03.json)
    recordRead(
      "deployed:profiles/gon-stock03.json",
      false,
      "routing",
      path.join(homeDir, ".local/opt/gon-stock03-bot/profiles/gon-stock03.json"),
      homeDir,
      { routingKind: "profile_json", profileOrigin: "deployed" }
    );

    // 저장소 정적 .mjs 파일 (실행/import 없이 텍스트만 분석; 누락·읽기 실패 시 buildReport에서 complete:false 처리)
    recordRead(
      "repo:src/triage-router.mjs",
      false,
      "routing",
      path.join(repoRoot, "src/triage-router.mjs"),
      repoRoot,
      { routingKind: "triage_router_mjs" }
    );
    recordRead(
      "repo:src/project-registry.mjs",
      false,
      "routing",
      path.join(repoRoot, "src/project-registry.mjs"),
      repoRoot,
      { routingKind: "project_registry_mjs" }
    );

    // 필수: 저장소 templates/*.SOUL.md (핵심 5종 필수 + decision-arbiter.SOUL.md 등 모든 *.SOUL.md 검사)
    const templatesDir = path.join(repoRoot, "templates");
    let tplSt = null;
    let tplStatErr = null;
    try {
      tplSt = lstatSync(templatesDir);
    } catch (err) {
      tplSt = null;
      tplStatErr = err && err.code === "ENOENT" ? "NOT_FOUND" : "STAT_ERROR";
    }
    if (!tplSt || tplSt.isSymbolicLink() || !tplSt.isDirectory()) {
      sources.push({
        id: "repo:templates",
        required: true,
        status: "error",
        reason: !tplSt ? tplStatErr : tplSt.isSymbolicLink() ? "SYMLINK_FORBIDDEN" : "NOT_A_DIRECTORY",
      });
    } else {
      let tplEntries = null;
      try {
        tplEntries = readdirSync(templatesDir, { withFileTypes: true }).sort((a, b) =>
          cmpStr(a.name, b.name)
        );
      } catch {
        sources.push({ id: "repo:templates", required: true, status: "error", reason: "DIR_READ_ERROR" });
      }
      if (tplEntries !== null) {
        sources.push({ id: "repo:templates", required: true, status: "ok", reason: null });
        const requiredTemplates = [
          "dev-orchestrator.SOUL.md",
          "dev-core.SOUL.md",
          "dev-ui.SOUL.md",
          "dev-reviewer.SOUL.md",
          "orca-optimizer.SOUL.md",
        ];
        const requiredSet = new Set(requiredTemplates);
        for (const tplFile of requiredTemplates) {
          recordRead(`repo:templates/${tplFile}`, true, "template", path.join(templatesDir, tplFile), repoRoot, {
            templateName: tplFile,
          });
        }
        // decision-arbiter.SOUL.md 등 추가 *.SOUL.md 전수 검사
        for (const tEnt of tplEntries) {
          if (!tEnt.name.endsWith(".SOUL.md") || requiredSet.has(tEnt.name)) continue;
          const fullTpl = path.join(templatesDir, tEnt.name);
          if (tEnt.isSymbolicLink()) {
            sources.push({
              id: `repo:templates/${tEnt.name}`,
              required: false,
              status: "error",
              reason: "SYMLINK_FORBIDDEN",
            });
            continue;
          }
          recordRead(`repo:templates/${tEnt.name}`, false, "template", fullTpl, repoRoot, {
            templateName: tEnt.name,
          });
        }
        // 추가 스킬 템플릿(multi-bot-factory.SKILL.md 등)이 있으면 선택 검사
        const extraFactorySkill = path.join(templatesDir, "multi-bot-factory.SKILL.md");
        let efsSt = null;
        try {
          efsSt = lstatSync(extraFactorySkill);
        } catch {
          efsSt = null;
        }
        if (efsSt) {
          recordRead("repo:templates/multi-bot-factory.SKILL.md", false, "skill", extraFactorySkill, repoRoot, {
            templateName: "multi-bot-factory.SKILL.md",
            skillName: "multi-bot-factory",
          });
        }
      }
    }

    // 선택: --automations-json (자동화 프롬프트 정책 드리프트 검사 CH011)
    if (options.automationsJsonPath) {
      const autoAbs = path.resolve(options.automationsJsonPath);
      try {
        const { buffer } = readRegularFileNoFollow(autoAbs, { maxBytes: maxFileBytes });
        const text = buffer.toString("utf8");
        const sha = sha256Hex(buffer);
        const parsed = JSON.parse(text);
        const rawList = Array.isArray(parsed)
          ? parsed
          : Array.isArray(parsed?.automations)
            ? parsed.automations
            : Array.isArray(parsed?.result?.automations)
              ? parsed.result.automations
              : null;
        if (!rawList) {
          sources.push({ id: "automations", required: false, status: "unavailable", reason: "INVALID_SCHEMA" });
        } else {
          const baseDisplay = toDisplayPath(autoAbs, homeDir, repoRoot);
          fileHashes.push({ path: baseDisplay, sha256: sha });
          rawList.forEach((auto, idx) => {
            if (!auto || typeof auto !== "object") return;
            const autoId = typeof auto.id === "string" && auto.id.trim() ? auto.id.trim() : `idx-${idx}`;
            const autoName = typeof auto.name === "string" ? auto.name.trim() : autoId;
            const promptParts = [];
            if (typeof auto.prompt === "string" && auto.prompt.trim()) promptParts.push(auto.prompt.trim());
            if (typeof auto.instructions === "string" && auto.instructions.trim()) promptParts.push(auto.instructions.trim());
            if (
              typeof auto.agent === "string" ||
              typeof auto.model === "string" ||
              typeof auto.effort === "string" ||
              auto.settings !== undefined
            ) {
              let settingsArg = "";
              if (typeof auto.settings === "string" && auto.settings.trim()) {
                settingsArg = `--settings '${auto.settings.trim()}'`;
              } else if (auto.settings && typeof auto.settings === "object" && !Array.isArray(auto.settings)) {
                settingsArg = `--settings '${JSON.stringify(auto.settings)}'`;
              }
              const cliLine = [
                auto.agent ? `--agent ${auto.agent}` : "",
                auto.model ? `--model ${auto.model}` : "",
                auto.effort ? `--effort ${auto.effort}` : "",
                settingsArg,
              ]
                .filter(Boolean)
                .join(" ");
              if (cliLine) promptParts.push(`- automation config: ${cliLine}`);
            }
            const combinedText = promptParts.join("\n");
            if (!combinedText) return;
            documents.push({
              id: `automation:${autoId}`,
              layer: "automation_prompt",
              absPath: autoAbs,
              path: `${baseDisplay}#${autoId}`,
              rawBuffer: Buffer.from(combinedText, "utf8"),
              rawText: combinedText,
              fileSha256: sha,
              automationId: autoId,
              automationName: autoName,
            });
          });
          sources.push({ id: "automations", required: false, status: "ok", reason: null });
        }
      } catch (err) {
        const code = err && typeof err === "object" && "code" in err ? String(err.code) : "READ_ERROR";
        sources.push({ id: "automations", required: false, status: "unavailable", reason: code });
      }
    } else {
      sources.push({ id: "automations", required: false, status: "skipped", reason: "NOT_PROVIDED" });
    }

    // 선택: --items-json (열린 Item 정체 검사 CH009)
    if (options.itemsJsonPath) {
      const itemsAbs = path.resolve(options.itemsJsonPath);
      try {
        const { buffer } = readRegularFileNoFollow(itemsAbs);
        const text = buffer.toString("utf8");
        const sha = sha256Hex(buffer);
        fileHashes.push({ path: toDisplayPath(itemsAbs, homeDir, repoRoot), sha256: sha });
        documents.push({
          id: "items-json",
          layer: "item",
          absPath: itemsAbs,
          path: toDisplayPath(itemsAbs, homeDir, repoRoot),
          rawBuffer: buffer,
          rawText: text,
          fileSha256: sha,
        });
        sources.push({ id: "items", required: false, status: "ok", reason: null });
      } catch (err) {
        const code = err && typeof err === "object" && "code" in err ? String(err.code) : "READ_ERROR";
        sources.push({ id: "items", required: false, status: "unavailable", reason: code });
      }
    } else {
      sources.push({ id: "items", required: false, status: "skipped", reason: "NOT_PROVIDED" });
    }
  } else {
    sources.push({ id: "docs", required: false, status: "skipped", reason: "LAYER_DISABLED" });
  }

  // 선택/자동: .project-atlas 위생 검사 대상 수집 (CH010)
  // 1) docs 레이어 활성 시 기본 repoRoot/.project-atlas가 디스크에 존재(심볼릭 링크 포함)하면 자동 편입
  // 2) --atlas-dir(options.atlasDirs)로 명시 전달된 경로는 레이어와 무관하게 중복 제거 후 편입
  {
    /** @type {Map<string, { absPath: string, targetRepoRoot: string, insideRepo: boolean, explicit: boolean }>} */
    const atlasTargetMap = new Map();
    if (layers.has("docs")) {
      const defaultAtlasAbs = path.join(repoRoot, ".project-atlas");
      let includeDefaultAtlas = false;
      try {
        lstatSync(defaultAtlasAbs);
        includeDefaultAtlas = true;
      } catch (err) {
        // ENOENT는 기본 아틀라스 미사용으로 정상 생략하되, 권한 오류 등 비-ENOENT는 fail-closed를 위해 편입
        includeDefaultAtlas = Boolean(!err || typeof err !== "object" || !("code" in err) || err.code !== "ENOENT");
      }
      if (includeDefaultAtlas) {
        atlasTargetMap.set(defaultAtlasAbs, {
          absPath: defaultAtlasAbs,
          targetRepoRoot: repoRoot,
          insideRepo: true,
          explicit: false,
        });
      }
    }
    if (Array.isArray(options.atlasDirs)) {
      for (const rawDir of options.atlasDirs) {
        if (typeof rawDir !== "string" || !rawDir.trim()) continue;
        const absAtlas = path.resolve(rawDir.trim());
        const relToRepo = path.relative(repoRoot, absAtlas);
        const insideRepo =
          Boolean(relToRepo) &&
          relToRepo !== ".." &&
          !relToRepo.startsWith(".." + path.sep) &&
          !path.isAbsolute(relToRepo);
        const inferredRepoRoot = insideRepo ? repoRoot : path.dirname(absAtlas);
        const prev = atlasTargetMap.get(absAtlas);
        atlasTargetMap.set(absAtlas, {
          absPath: absAtlas,
          targetRepoRoot: prev ? prev.targetRepoRoot : inferredRepoRoot,
          insideRepo: prev ? prev.insideRepo : insideRepo,
          explicit: true,
        });
      }
    }

    const sortedAtlasTargets = [...atlasTargetMap.values()].sort((a, b) => cmpStr(a.absPath, b.absPath));
    for (const target of sortedAtlasTargets) {
      const displayDir = toAtlasDisplayDir(target.absPath, homeDir, repoRoot);
      const sourceId = `atlas:${displayDir}`;
      const treeRes = inspectAndHashAtlasTree(target.absPath, readOpts);
      if (treeRes.limitExceeded && (options.budget || CRITICAL_CAPABLE_LAYERS.has("atlas"))) {
        limitExceeded = true;
      }
      const isSourceError =
        treeRes.limitExceeded ||
        treeRes.hasReadError ||
        (treeRes.missing && target.explicit);
      const sourceReason =
        treeRes.limitExceeded || treeRes.hasReadError
          ? treeRes.errorReason || "READ_ERROR"
          : treeRes.missing && target.explicit
            ? "DIR_NOT_FOUND"
            : null;
      fileHashes.push({ path: displayDir, sha256: treeRes.sha256 });
      documents.push({
        id: sourceId,
        layer: "atlas",
        absPath: target.absPath,
        path: displayDir,
        targetRepoRoot: target.targetRepoRoot,
        insideRepo: target.insideRepo,
        explicit: target.explicit,
        budgetChargedBytes: treeRes.chargedBytes,
        rawBuffer: Buffer.alloc(0),
        rawText: "",
        fileSha256: treeRes.sha256,
      });
      sources.push({
        id: sourceId,
        required: false,
        status: isSourceError ? "error" : "ok",
        reason: sourceReason,
      });
    }
  }

  // === 2. native 계층: 전역 지침 + 네이티브 메모리 (CH001·CH008만 info_advisory, raw_memories.md/세션 로그 제외) ===
  if (layers.has("native")) {
    let foundAnyNative = false;
    const globalTargets = [
      { id: "global:claude/CLAUDE.md", abs: path.join(homeDir, ".claude/CLAUDE.md") },
      { id: "global:codex/AGENTS.md", abs: path.join(homeDir, ".codex/AGENTS.md") },
      { id: "global:gemini/GEMINI.md", abs: path.join(homeDir, ".gemini/GEMINI.md") },
    ];
    for (const gt of globalTargets) {
      if (existsSync(gt.abs)) {
        foundAnyNative = true;
        recordRead(gt.id, false, "global", gt.abs, homeDir);
      }
    }

    const claudeRulesDir = path.join(homeDir, ".claude/rules");
    if (existsSync(claudeRulesDir)) {
      const ruleFiles = listMarkdownFilesSafe(claudeRulesDir, homeDir, { recursive: true, maxDepth: 2 });
      for (const rf of ruleFiles) {
        foundAnyNative = true;
        const rel = path.relative(claudeRulesDir, rf.absPath).split(path.sep).join("/");
        if (rf.errorReason) {
          sources.push({ id: `global:claude/rules/${rel}`, required: false, status: "unavailable", reason: rf.errorReason });
        } else {
          recordRead(`global:claude/rules/${rel}`, false, "global", rf.absPath, homeDir);
        }
      }
    }

    // Claude 네이티브 메모리: ~/.claude/projects/*/memory/*.md
    const claudeProjectsDir = path.join(homeDir, ".claude/projects");
    if (existsSync(claudeProjectsDir)) {
      let cpSt = null;
      try {
        cpSt = lstatSync(claudeProjectsDir);
      } catch {
        cpSt = null;
      }
      if (cpSt && !cpSt.isSymbolicLink() && cpSt.isDirectory()) {
        let projDirs = [];
        try {
          projDirs = readdirSync(claudeProjectsDir, { withFileTypes: true }).sort((a, b) =>
            cmpStr(a.name, b.name)
          );
        } catch {
          sources.push({ id: "native:claude/projects", required: false, status: "unavailable", reason: "DIR_READ_ERROR" });
          projDirs = [];
        }
        for (const pEnt of projDirs) {
          if (pEnt.isSymbolicLink() || !pEnt.isDirectory()) continue;
          const memSub = path.join(claudeProjectsDir, pEnt.name, "memory");
          if (!existsSync(memSub)) continue;
          const memFiles = listMarkdownFilesSafe(memSub, homeDir, { recursive: false });
          for (const mf of memFiles) {
            foundAnyNative = true;
            const base = path.basename(mf.absPath);
            if (mf.errorReason) {
              sources.push({
                id: `native:claude/${pEnt.name}/${base}`,
                required: false,
                status: "unavailable",
                reason: mf.errorReason,
              });
            } else {
              recordRead(`native:claude/${pEnt.name}/${base}`, false, "native", mf.absPath, homeDir);
            }
          }
        }
      }
    }

    // Codex 네이티브 메모리: ~/.codex/memories/{MEMORY,memory_summary}.md (raw_memories.md 절대 미조회)
    const codexMemTargets = [
      { id: "native:codex/MEMORY.md", abs: path.join(homeDir, ".codex/memories/MEMORY.md") },
      { id: "native:codex/memory_summary.md", abs: path.join(homeDir, ".codex/memories/memory_summary.md") },
    ];
    for (const cm of codexMemTargets) {
      if (existsSync(cm.abs)) {
        foundAnyNative = true;
        recordRead(cm.id, false, "native", cm.abs, homeDir);
      }
    }

    if (!foundAnyNative) {
      sources.push({ id: "native", required: false, status: "unavailable", reason: "NO_NATIVE_FILES_FOUND" });
    }
  } else {
    sources.push({ id: "native", required: false, status: "skipped", reason: "LAYER_DISABLED" });
  }

  sources.sort((a, b) => cmpStr(a.id, b.id));
  documents.sort((a, b) => cmpStr(a.path, b.path) || cmpStr(a.id, b.id));
  fileHashes.sort((a, b) => cmpStr(a.path, b.path) || cmpStr(a.sha256, b.sha256));

  return {
    homeDir,
    repoRoot,
    sources,
    documents,
    fileHashes,
    historyByBotDir,
    limitExceeded,
  };
}

// ============================================================================
// 탐지 규칙 (CH001~CH009) 및 오탐 방지 가드 (G1~G7 + 부정 헤딩 상속)
// ============================================================================

const GIT_GLOBAL_OPTS_WITH_ARG = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--config-env",
  "--super-prefix",
  "--exec-path",
  "--attr-source",
]);

const GIT_GLOBAL_BOOL_OPTS = new Set([
  "-p",
  "-P",
  "--paginate",
  "--no-pager",
  "--bare",
  "--no-replace-objects",
  "--literal-pathspecs",
  "--glob-pathspecs",
  "--noglob-pathspecs",
  "--icase-pathspecs",
  "--no-optional-locks",
  "--no-lazy-fetch",
  "--no-advice",
]);

const PROSE_STOP_WORDS = new Set([
  "is",
  "are",
  "was",
  "were",
  "must",
  "should",
  "can",
  "cannot",
  "will",
  "or",
  "and",
  "without",
  "never",
  "not",
  "forbidden",
  "prohibited",
  "disallowed",
  "banned",
  "after",
  "before",
  "when",
  "then",
  "directly",
]);

/**
 * 공통 절(Clause) 분리 헬퍼 (`splitClauses`):
 * - 인라인 코드(`` `...` ``), HTML `<code>...</code>`, 펜스 코드 블록 내부는 보호해 분할하지 않는다.
 * - 부정 어미(`쓰지 않으며`, `사용하지 않으며`, `실행하지 않으며`, `금지하며`, `금지되며`, `않고`, `말고`)는
 *   절 분할보다 먼저 앞 절의 서술어로 결합한 뒤 그 뒤에서 절을 나눈다.
 * - 긍정 연결어(`쓰고`, `뒤에`, `후에`, `하되`, `~하고`, `~하며`, `~되었고`, `~지우며` 등),
 *   문장 종결 어미, ` / `, 쉼표, 문장 경계(`. `, `;`, `!`, `?`, `\n`), 서술어 뒤 괄호에서 절을 분리한다.
 * - 단일 선형 패스(O(n))로 동작하며 원문 기준 `[start, end)` 오프셋을 보존한다.
 *
 * @param {string} text
 * @returns {Array<{ text: string, start: number, end: number }>}
 */
function splitClauses(text) {
  const src = String(text ?? "");
  const len = src.length;
  if (len === 0) return [];
  const lower = src.toLowerCase();

  /** @type {Array<{ text: string, start: number, end: number }>} */
  const clauses = [];
  let clauseStart = 0;

  const pushClause = (rawEnd) => {
    let s = clauseStart;
    let e = rawEnd;
    while (s < e && (src[s] === " " || src[s] === "\t" || src[s] === "\n" || src[s] === "\r")) s += 1;
    while (e > s && (src[e - 1] === " " || src[e - 1] === "\t" || src[e - 1] === "\n" || src[e - 1] === "\r")) e -= 1;
    if (e > s) {
      clauses.push({ text: src.slice(s, e), start: s, end: e });
    }
  };

  // 한국어 절 종결·연결 서술어: 해당 어절 끝에서 앞 절에 포함시킨 뒤 절 분리
  // (`있고`/`있으며`/`후에`는 서술·시간 부사구로 앞 명령의 부정 서술어와 결합할 수 있으므로 무조건 분할하지 않음)
  const KO_CLAUSE_END_WORD_RE =
    /(?:않으며|않고|않지만|않으나|않도록|말고|마시고|금지하며|금지되며|금지하고|금지되고|하되|하며|하고|하지만|되며|되고|되지만|었고|었으며|었으나|었지만|였고|였으며|였으나|였지만|됐고|됐으며|했고|했으며|했으나|했지만|쓰고|쓰며|쓰되|쓰면서|돌리고|돌리며|지우고|지우며|넘기고|넘기며|없고|없으며|뒤에|한다|된다|했다|됐다|였다|었다|않는다|않았다|쓴다|지운다|넘긴다|맡는다|받는다|남긴다|합니다|됩니다|않습니다)$/;

  // 괄호 `(` 직전 서술어 종결 여부 (부연 절 괄호 vs 명사 결합 괄호 구분)
  const PREV_VERB_BEFORE_PAREN_RE =
    /(?:한다|합니다|함|됨|된다|다|음|금지|유지|확정|완료|사용|실행|정리|삭제|제거|회부|보존|운영|지운다|쓴다|넘긴다|맡는다)[ \t]*$/;

  const ABBREV_DOT_RE = /(?:^|[\s(\[])(?:vs|e\.g|i\.e|etc|no|dr|mr|ms)$/i;

  let i = 0;
  let openClauseParenDepth = 0;

  while (i < len) {
    const ch = src[i];

    // 1) 펜스 코드 블록 보호 (O(n))
    if ((i === 0 || src[i - 1] === "\n") && (ch === "`" || ch === "~" || ch === " " || ch === "\t")) {
      let j = i;
      while (j < len && (src[j] === " " || src[j] === "\t")) j += 1;
      if (j < len && (src[j] === "`" || src[j] === "~")) {
        const fChar = src[j];
        let fEnd = j;
        while (fEnd < len && src[fEnd] === fChar) fEnd += 1;
        const fLen = fEnd - j;
        if (fLen >= 3) {
          let lineEnd = src.indexOf("\n", fEnd);
          if (lineEnd === -1) lineEnd = len;
          let scan = lineEnd < len ? lineEnd + 1 : len;
          let nextAfterFence = len;
          while (scan < len) {
            let nl = src.indexOf("\n", scan);
            if (nl === -1) nl = len;
            let k = scan;
            while (k < nl && (src[k] === " " || src[k] === "\t")) k += 1;
            let cEnd = k;
            while (cEnd < nl && src[cEnd] === fChar) cEnd += 1;
            let tail = cEnd;
            while (tail < nl && (src[tail] === " " || src[tail] === "\t")) tail += 1;
            if (cEnd - k >= fLen && tail === nl) {
              nextAfterFence = nl < len ? nl + 1 : len;
              break;
            }
            scan = nl < len ? nl + 1 : len;
          }
          i = nextAfterFence;
          continue;
        }
      }
    }

    // 2) 인라인 백틱 코드 보호
    if (ch === "`") {
      let tickEnd = i;
      while (tickEnd < len && src[tickEnd] === "`") tickEnd += 1;
      const tickCount = tickEnd - i;
      const closeDelim = "`".repeat(tickCount);
      const closeIdx = src.indexOf(closeDelim, tickEnd);
      if (closeIdx !== -1 && (closeIdx + tickCount >= len || src[closeIdx + tickCount] !== "`")) {
        i = closeIdx + tickCount;
        continue;
      }
      i = tickEnd;
      continue;
    }

    // 3) HTML <code>...</code> 보호
    if (ch === "<" && lower.startsWith("<code", i)) {
      const afterTagName = lower[i + 5];
      if (afterTagName === ">" || afterTagName === " " || afterTagName === "\t") {
        const gtIdx = src.indexOf(">", i + 5);
        if (gtIdx !== -1) {
          const closeIdx = lower.indexOf("</code>", gtIdx + 1);
          if (closeIdx !== -1) {
            i = closeIdx + 7;
            continue;
          }
        }
      }
    }

    // 4) 줄바꿈: 절 경계
    if (ch === "\n") {
      pushClause(i);
      i += 1;
      clauseStart = i;
      continue;
    }

    // 5) 하드 문장 구분자: ; ； ! ? 。
    if (ch === ";" || ch === "；" || ch === "!" || ch === "?" || ch === "。") {
      pushClause(i + 1);
      i += 1;
      clauseStart = i;
      continue;
    }

    // 6) 마침표 `.`: 소수점/버전(`5.5`), 파일명(`MEMORY.md`), 약어(`vs.`), 목록 번호(`1. `) 제외
    if (ch === ".") {
      const next = src[i + 1];
      const isSentenceEndDot =
        next === undefined || next === " " || next === "\t" || next === "\n" || next === "\r" || next === ")" || next === "）";
      if (isSentenceEndDot) {
        const beforeDot = src.slice(clauseStart, i);
        const isListNumberDot = /^[ \t]*\d+$/.test(beforeDot);
        const isAbbrevDot = ABBREV_DOT_RE.test(beforeDot);
        if (!isListNumberDot && !isAbbrevDot) {
          pushClause(i + 1);
          i += 1;
          clauseStart = i;
          continue;
        }
      }
      i += 1;
      continue;
    }

    // 7) 공백 감싼 슬래시 ` / ` 구분자 (단, `` `cmd1` / `cmd2` `` 같은 명령 열거는 단일 대상으로 유지)
    if (ch === "/" && i > 0 && (src[i - 1] === " " || src[i - 1] === "\t") && i + 1 < len && (src[i + 1] === " " || src[i + 1] === "\t")) {
      let b = i - 1;
      while (b >= clauseStart && (src[b] === " " || src[b] === "\t")) b -= 1;
      let f = i + 1;
      while (f < len && (src[f] === " " || src[f] === "\t")) f += 1;
      const prevIsCodeEnd =
        (b >= clauseStart && (src[b] === "`" || src[b] === '"' || src[b] === "'")) ||
        (b >= clauseStart + 6 && lower.slice(b - 6, b + 1) === "</code>");
      const nextIsCodeStart =
        (f < len && (src[f] === "`" || src[f] === '"' || src[f] === "'")) ||
        lower.startsWith("<code", f);
      if (!(prevIsCodeEnd && nextIsCodeStart)) {
        pushClause(i);
        i += 1;
        clauseStart = i;
        continue;
      }
    }

    // 8) 쉼표 `,`: "단," 예외만 유지하고 그 외는 절 경계
    if (ch === ",") {
      const beforeComma = src.slice(clauseStart, i);
      if (!/(?:^|[\s*•\-])단$/.test(beforeComma)) {
        pushClause(i);
        i += 1;
        clauseStart = i;
        continue;
      }
      i += 1;
      continue;
    }

    // 9) 서술어 뒤 부연 괄호 `(` / `（` 분리 (명사 결합 괄호 `패널(...)`, `이송(handoff)하지`는 유지)
    if (ch === "(" || ch === "（") {
      const beforeParen = src.slice(clauseStart, i);
      if (PREV_VERB_BEFORE_PAREN_RE.test(beforeParen)) {
        pushClause(i);
        openClauseParenDepth += 1;
        i += 1;
        clauseStart = i;
        continue;
      }
      i += 1;
      continue;
    }
    if ((ch === ")" || ch === "）") && openClauseParenDepth > 0) {
      pushClause(i);
      openClauseParenDepth -= 1;
      i += 1;
      clauseStart = i;
      continue;
    }

    // 10) 한국어 어절 스캔 후 연결/부정/종결 서술어 끝에서 절 분리 (서술어는 앞 절에 보존!)
    const cc = src.charCodeAt(i);
    if (cc >= 0xac00 && cc <= 0xd7a3) {
      const wordStart = i;
      while (i < len) {
        const wc = src.charCodeAt(i);
        if (wc >= 0xac00 && wc <= 0xd7a3) i += 1;
        else break;
      }
      const word = src.slice(wordStart, i);
      const nextCh = src[i];
      const atWordEnd =
        nextCh === undefined ||
        nextCh === " " ||
        nextCh === "\t" ||
        nextCh === "\n" ||
        nextCh === "," ||
        nextCh === "." ||
        nextCh === ";" ||
        nextCh === "(" ||
        nextCh === "（" ||
        nextCh === ")" ||
        nextCh === "）" ||
        nextCh === "/" ||
        nextCh === "!" ||
        nextCh === "?";
      if (atWordEnd && KO_CLAUSE_END_WORD_RE.test(word)) {
        // 뒤따르는 마침표/쉼표는 절 경계로 흡수
        let cutEnd = i;
        if (nextCh === "." && (src[i + 1] === undefined || /\s/.test(src[i + 1]))) {
          cutEnd = i + 1;
        }
        pushClause(cutEnd);
        i = cutEnd;
        if (src[i] === ",") i += 1;
        clauseStart = i;
        continue;
      }
      continue;
    }

    i += 1;
  }

  pushClause(len);
  return clauses;
}

/**
 * `splitClauses` 결과에서 지정 오프셋을 포함하는 절을 O(log n) 이진 탐색으로 반환한다.
 * @param {Array<{ text: string, start: number, end: number }>} clauses
 * @param {number} offset
 * @returns {{ text: string, start: number, end: number } | null}
 */
function findClauseAtOffset(clauses, offset) {
  let lo = 0;
  let hi = clauses.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const c = clauses[mid];
    if (offset < c.start) {
      hi = mid - 1;
    } else if (offset > c.end) {
      lo = mid + 1;
    } else {
      return c;
    }
  }
  return null;
}

/**
 * 셸 명령 토큰이 `git` 실행 파일(또는 `$(which git)`/`$(command -v git)`)인지 판정한다.
 * @param {string} val
 * @returns {boolean}
 */
function isGitBinToken(val) {
  if (!val) return false;
  if (/^(?:[A-Za-z0-9_./~$-]*\/)?git$/.test(val)) return true;
  if (/^\$\(\s*(?:which|command\s+-v|type\s+-[pP])\s+git\s*\)$/.test(val)) return true;
  return false;
}

/**
 * 셸 명령 토큰이 `orca`/`orca-ide` 실행 파일 또는 `ORCA_CLI_COMMAND` 변수 확장인지 판정한다.
 * @param {string} val
 * @returns {boolean}
 */
function isOrcaBinToken(val) {
  if (!val) return false;
  if (/^(?:[A-Za-z0-9_./~$-]*\/)?orca(?:-ide)?$/i.test(val)) return true;
  if (/^\$\{[A-Za-z0-9_]*orca[A-Za-z0-9_]*(?::?-[^}]*)?\}$/i.test(val)) return true;
  if (/^\$\{[^}]+:?-(?:[^}]*\/)?orca(?:-ide)?\}$/i.test(val)) return true;
  if (/^\$[A-Za-z0-9_]*orca[A-Za-z0-9_]*$/i.test(val)) return true;
  if (/^\$\(\s*(?:which|command\s+-v|type\s+-[pP])\s+orca(?:-ide)?\s*\)$/i.test(val)) return true;
  return false;
}

/**
 * 셸 인터프리터 토큰(`sh`/`bash`/`zsh`/`dash`) 여부를 판정한다.
 * @param {string} val
 * @returns {boolean}
 */
function isShellBinToken(val) {
  return /^(?:[A-Za-z0-9_./~$-]*\/)?(?:ba|z|da|a)?sh$/.test(val);
}

const PROSE_FENCE_LANGS = new Set([
  "text",
  "txt",
  "plain",
  "plaintext",
  "md",
  "markdown",
  "note",
  "notes",
  "prompt",
]);

const SHELL_FENCE_LANGS = new Set(["", "bash", "sh", "zsh"]);

/**
 * 문자열을 단일 선형 패스(O(n))로 펜스 코드 블록·인라인 코드(백틱·HTML `<code>`)·일반 텍스트 구간으로 분할한다.
 * 비셸 텍스트 펜스(`` ```text ``, `` ```markdown `` 등)는 `kind: "prose"`와 `inFence: true`를 함께 표시해
 * 아포스트로피(`Don't`, `It's`)와 일반 문장 구두점을 안전하게 처리하면서 펜스 금지 문맥도 유지한다.
 * @param {string} text
 * @returns {Array<{ kind: "fence" | "inline_code" | "prose", inFence: boolean, fenceLang: string, fenceIndent: string, text: string, offset: number, fenceStartOffset: number }>}
 */
function splitTextSegmentsLinear(text) {
  /** @type {Array<{ kind: "fence" | "inline_code" | "prose", inFence: boolean, fenceLang: string, fenceIndent: string, text: string, offset: number, fenceStartOffset: number }>} */
  const segments = [];
  const len = text.length;
  const lower = text.toLowerCase();
  let i = 0;
  let proseStart = 0;

  const flushProse = (endIdx) => {
    if (endIdx > proseStart) {
      segments.push({
        kind: "prose",
        inFence: false,
        fenceLang: "",
        fenceIndent: "",
        text: text.slice(proseStart, endIdx),
        offset: proseStart,
        fenceStartOffset: -1,
      });
    }
  };

  while (i < len) {
    // 줄 시작 위치의 펜스 코드 블록(``` 또는 ~~~) 검사
    if (i === 0 || text[i - 1] === "\n") {
      let j = i;
      while (j < len && (text[j] === " " || text[j] === "\t")) j += 1;
      if (j < len && (text[j] === "`" || text[j] === "~")) {
        const fChar = text[j];
        let fEnd = j;
        while (fEnd < len && text[fEnd] === fChar) fEnd += 1;
        const fLen = fEnd - j;
        if (fLen >= 3) {
          const fenceIndent = text.slice(i, j);
          let lineEnd = text.indexOf("\n", fEnd);
          if (lineEnd === -1) lineEnd = len;
          const fenceInfo = text.slice(fEnd, lineEnd).trim().toLowerCase().split(/\s+/)[0] || "";
          const bodyStart = lineEnd < len ? lineEnd + 1 : len;
          let scan = bodyStart;
          let bodyEnd = len;
          let nextAfterFence = len;
          while (scan < len) {
            let nl = text.indexOf("\n", scan);
            if (nl === -1) nl = len;
            let k = scan;
            while (k < nl && (text[k] === " " || text[k] === "\t")) k += 1;
            let cEnd = k;
            while (cEnd < nl && text[cEnd] === fChar) cEnd += 1;
            let tail = cEnd;
            while (tail < nl && (text[tail] === " " || text[tail] === "\t")) tail += 1;
            if (cEnd - k >= fLen && tail === nl) {
              bodyEnd = scan;
              nextAfterFence = nl < len ? nl + 1 : len;
              break;
            }
            scan = nl < len ? nl + 1 : len;
          }
          flushProse(i);
          segments.push({
            kind: PROSE_FENCE_LANGS.has(fenceInfo) ? "prose" : "fence",
            inFence: true,
            fenceLang: fenceInfo,
            fenceIndent,
            text: text.slice(bodyStart, bodyEnd),
            offset: bodyStart,
            fenceStartOffset: i,
          });
          i = nextAfterFence;
          proseStart = i;
          continue;
        }
      }
    }

    // 인라인 백틱 코드 구간 (`...` 또는 ``...``)
    if (text[i] === "`") {
      let tickEnd = i;
      while (tickEnd < len && text[tickEnd] === "`") tickEnd += 1;
      const tickCount = tickEnd - i;
      const closeDelim = "`".repeat(tickCount);
      const closeIdx = text.indexOf(closeDelim, tickEnd);
      if (closeIdx !== -1 && (closeIdx + tickCount >= len || text[closeIdx + tickCount] !== "`")) {
        flushProse(i);
        segments.push({
          kind: "inline_code",
          inFence: false,
          fenceLang: "",
          fenceIndent: "",
          text: text.slice(tickEnd, closeIdx),
          offset: tickEnd,
          fenceStartOffset: -1,
        });
        i = closeIdx + tickCount;
        proseStart = i;
        continue;
      }
      i = tickEnd;
      continue;
    }

    // HTML 인라인 <code>...</code> 구간
    if (text[i] === "<" && lower.startsWith("<code", i)) {
      const afterName = lower[i + 5];
      if (afterName === ">" || afterName === " " || afterName === "\t") {
        const gtIdx = text.indexOf(">", i + 5);
        if (gtIdx !== -1) {
          const closeIdx = lower.indexOf("</code>", gtIdx + 1);
          if (closeIdx !== -1) {
            flushProse(i);
            segments.push({
              kind: "inline_code",
              inFence: false,
              fenceLang: "",
              fenceIndent: "",
              text: text.slice(gtIdx + 1, closeIdx),
              offset: gtIdx + 1,
              fenceStartOffset: -1,
            });
            i = closeIdx + 7;
            proseStart = i;
            continue;
          }
        }
      }
    }

    i += 1;
  }

  flushProse(len);
  return segments;
}

/**
 * 토큰 문자열 내부의 최상위 `$(...)` 명령 치환 본문을 O(n)으로 추출한다.
 * @param {string} raw
 * @param {number} rawOffset
 * @returns {Array<{ text: string, offset: number }>}
 */
function extractCmdSubstitutionsLinear(raw, rawOffset) {
  /** @type {Array<{ text: string, offset: number }>} */
  const out = [];
  const len = raw.length;
  let i = 0;
  let inSingle = false;
  while (i < len) {
    const c = raw[i];
    if (c === "\\" && !inSingle && i + 1 < len) {
      i += 2;
      continue;
    }
    if (c === "'") {
      inSingle = !inSingle;
      i += 1;
      continue;
    }
    if (!inSingle && c === "$" && raw[i + 1] === "(") {
      const bodyStart = i + 2;
      let depth = 1;
      let j = bodyStart;
      let subQuote = null;
      while (j < len && depth > 0) {
        const sc = raw[j];
        if (subQuote) {
          if (sc === "\\" && subQuote !== "'" && j + 1 < len) {
            j += 2;
            continue;
          }
          if (sc === subQuote) subQuote = null;
          j += 1;
          continue;
        }
        if (sc === '"' || sc === "'") {
          subQuote = sc;
          j += 1;
          continue;
        }
        if (sc === "(") depth += 1;
        else if (sc === ")") depth -= 1;
        j += 1;
      }
      if (depth === 0) {
        const bodyEnd = j - 1;
        if (bodyEnd > bodyStart) {
          out.push({ text: raw.slice(bodyStart, bodyEnd), offset: rawOffset + bodyStart });
        }
        i = j;
        continue;
      }
    }
    i += 1;
  }
  return out;
}

/**
 * 펜스 본문의 비어 있지 않은 줄들에서 공통 선행 들여쓰기를 O(n)으로 계산한다.
 * @param {string} segText
 * @returns {string}
 */
function computeCommonFenceIndent(segText) {
  let common = null;
  let pos = 0;
  const len = segText.length;
  while (pos < len) {
    const nl = segText.indexOf("\n", pos);
    const lineEnd = nl === -1 ? len : nl;
    let line = segText.slice(pos, lineEnd);
    if (line.endsWith("\r")) line = line.slice(0, -1);
    if (line.trim().length > 0) {
      let k = 0;
      while (k < line.length && (line[k] === " " || line[k] === "\t")) k += 1;
      const indent = line.slice(0, k);
      if (common === null) {
        common = indent;
      } else {
        let p = 0;
        const maxP = Math.min(common.length, indent.length);
        while (p < maxP && common[p] === indent[p]) p += 1;
        common = common.slice(0, p);
        if (common.length === 0) break;
      }
    }
    pos = nl === -1 ? len : nl + 1;
  }
  return common || "";
}

/**
 * 셸 펜스의 heredoc 종료 표지 탐색을 O(n)으로 가속하는 줄 인덱스를 생성한다.
 * @param {string} segText
 * @param {string} commonIndent
 * @param {string} fenceIndent
 * @returns {{ exact: Map<string, Array<{ lineStart: number, nextPos: number }>>, tabStripped: Map<string, Array<{ lineStart: number, nextPos: number }>> }}
 */
function buildHeredocLineIndex(segText, commonIndent, fenceIndent) {
  /** @type {Map<string, Array<{ lineStart: number, nextPos: number }>>} */
  const exact = new Map();
  /** @type {Map<string, Array<{ lineStart: number, nextPos: number }>>} */
  const tabStripped = new Map();
  const len = segText.length;
  let pos = 0;
  while (pos < len) {
    const nl = segText.indexOf("\n", pos);
    const lineEnd = nl === -1 ? len : nl;
    const nextPos = nl === -1 ? len : nl + 1;
    let cmpLine = segText.slice(pos, lineEnd);
    if (cmpLine.endsWith("\r")) cmpLine = cmpLine.slice(0, -1);
    if (commonIndent && cmpLine.startsWith(commonIndent)) {
      cmpLine = cmpLine.slice(commonIndent.length);
    } else if (fenceIndent && cmpLine.startsWith(fenceIndent)) {
      cmpLine = cmpLine.slice(fenceIndent.length);
    }
    const entry = { lineStart: pos, nextPos };
    let arrExact = exact.get(cmpLine);
    if (!arrExact) {
      arrExact = [];
      exact.set(cmpLine, arrExact);
    }
    arrExact.push(entry);
    const stripped = cmpLine.replace(/^\t+/, "");
    let arrTab = tabStripped.get(stripped);
    if (!arrTab) {
      arrTab = [];
      tabStripped.set(stripped, arrTab);
    }
    arrTab.push(entry);
    pos = nextPos;
  }
  return { exact, tabStripped };
}

/**
 * 사전 계산된 줄 인덱스에서 `fromPos` 이상 첫 종료 표지 줄을 O(log n)으로 찾는다.
 * @param {{ exact: Map<string, Array<{ lineStart: number, nextPos: number }>>, tabStripped: Map<string, Array<{ lineStart: number, nextPos: number }>> }} index
 * @param {string} delim
 * @param {boolean} stripTabs
 * @param {number} fromPos
 * @returns {{ lineStart: number, nextPos: number } | null}
 */
function findHeredocTerminator(index, delim, stripTabs, fromPos) {
  const list = stripTabs ? index.tabStripped.get(delim) : index.exact.get(delim);
  if (!list || list.length === 0) return null;
  let lo = 0;
  let hi = list.length - 1;
  let ans = null;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (list[mid].lineStart >= fromPos) {
      ans = list[mid];
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return ans;
}

/**
 * 단일 구간 문자열을 O(n) 선형 시간 셸 토크나이저로 분해한다.
 * - 모든 구간(`fence`·`inline_code`·`prose`)에서 괄호(`(`·`)`)와 백틱(`` ` ``)을 명령 경계로 분리한다(`$(...)`는 보존).
 * - 닫히지 않은 따옴표는 줄 단위로 복구하고, 단어 내부 아포스트로피(`Don't`, `It's`)가 줄 끝까지 닫히지 않으면
 *   따옴표가 아닌 일반 문자로 보존한다.
 * - 셸 펜스(`bash`, `sh`, `zsh`, 언어 미지정)에서만 heredoc(`<<EOF`, `<<-EOF`, `<<'EOF'`)을 처리하며,
 *   공통 선행 들여쓰기를 제거한 뒤 종료 표지를 비교하고, 종료 표지를 못 찾으면 건너뛰지 않는다.
 *   종료 표지를 찾은 heredoc 본문은 버리지 않고 각 줄을 독립된 줄로 토크나이즈해 아포스트로피 누수를 막으면서
 *   실행 명령(`sudo bash <<'EOF'`, `docker exec ... bash <<'EOF'`, `cat > cleanup.sh <<'EOF'`)을 전수 탐지한다.
 * - 토큰 내부의 모든 따옴표 부분 문자열(`quotedParts`)을 원문 오프셋과 함께 기록해 코드 구간 재귀 검사를 지원한다.
 *
 * @param {string} segText
 * @param {number} segOffset
 * @param {"fence" | "inline_code" | "prose"} segKind
 * @param {{ allowHeredoc?: boolean, fenceIndent?: string }} [opts]
 * @returns {Array<{ raw: string, value: string, start: number, end: number, valueStart: number, rawOffset: number, isSep: boolean, isQuoted: boolean, quotedParts: Array<{ text: string, offset: number }> }>}
 */
function tokenizeShellSegmentLinear(segText, segOffset, segKind, opts = {}) {
  /** @type {Array<{ raw: string, value: string, start: number, end: number, valueStart: number, rawOffset: number, isSep: boolean, isQuoted: boolean, quotedParts: Array<{ text: string, offset: number }> }>} */
  const tokens = [];
  const len = segText.length;
  const isProse = segKind === "prose";
  const allowHeredoc = segKind === "fence" && opts.allowHeredoc === true;
  const fenceIndent = typeof opts.fenceIndent === "string" ? opts.fenceIndent : "";
  let i = 0;
  /** @type {Array<{ delim: string, stripTabs: boolean }>} */
  const pendingHeredocs = [];
  /** @type {{ exact: Map<string, Array<{ lineStart: number, nextPos: number }>>, tabStripped: Map<string, Array<{ lineStart: number, nextPos: number }>> } | null} */
  let heredocIndex = null;

  // 닫히지 않은 따옴표에 대해 O(n^2) 방지를 위한 줄별 실패 위치 캐시
  let noCloseSingleUntil = -1;
  let noCloseDoubleUntil = -1;

  const isWordInternalApostrophe = (idx) => {
    if (idx <= 0 || idx + 1 >= len) return false;
    return /[A-Za-z0-9]/.test(segText[idx - 1]) && /[A-Za-z]/.test(segText[idx + 1]);
  };

  const hasClosingQuoteOnLine = (idx, qCh) => {
    const lineEndRaw = segText.indexOf("\n", idx + 1);
    const lineEnd = lineEndRaw === -1 ? len : lineEndRaw;
    if (qCh === "'" && idx < noCloseSingleUntil) return false;
    if (qCh === '"' && idx < noCloseDoubleUntil) return false;
    for (let j = idx + 1; j < lineEnd; j += 1) {
      if (qCh === '"' && segText[j] === "\\" && j + 1 < lineEnd) {
        j += 1;
        continue;
      }
      if (segText[j] === qCh) {
        if (qCh === "'" && isProse && isWordInternalApostrophe(j)) continue;
        return true;
      }
    }
    if (qCh === "'") noCloseSingleUntil = lineEnd;
    else noCloseDoubleUntil = lineEnd;
    return false;
  };

  const isProseColonSep = (idx) => {
    if (segText[idx] !== ":") return false;
    const prev = idx > 0 ? segText[idx - 1] : "";
    const next = segText[idx + 1];
    // URL (`://`) 또는 변수 확장(`${...:-...}`)은 유지
    if (next === "/" && segText[idx + 2] === "/") return false;
    // 한글 뒤 라벨 콜론 (`실행:git`, `금지:orca`)
    if (prev && /[가-힣]/.test(prev)) return true;
    // 공백/줄바꿈/끝 앞 콜론 (`Don't wait: run ...`)
    if (next === undefined || next === " " || next === "\t" || next === "\n") return true;
    // 영문 라벨 뒤 명령 직접 부착 (`run:git ...`, `cmd:orca ...`), 단 `id:`/`bot:` 제외
    const tail = segText.slice(idx + 1, idx + 16);
    if (/^(?:git|orca(?:-ide)?|bash|sh|\$\()/i.test(tail)) {
      const beforeStart = Math.max(0, idx - 6);
      const beforeChunk = segText.slice(beforeStart, idx).toLowerCase();
      if (!/(?:^|[\s,(])(?:id|bot)$/.test(beforeChunk)) {
        return true;
      }
    }
    return false;
  };

  const isProsePunctSep = (idx) => {
    const ch = segText[idx];
    if (
      ch === "," ||
      ch === "(" ||
      ch === ")" ||
      ch === "[" ||
      ch === "]" ||
      ch === "?" ||
      ch === "!" ||
      ch === "·" ||
      ch === "ㆍ" ||
      ch === "。" ||
      ch === "：" ||
      ch === "；" ||
      ch === "（" ||
      ch === "）" ||
      ch === "“" ||
      ch === "”" ||
      ch === "‘" ||
      ch === "<" ||
      ch === ">" ||
      ch === "「" ||
      ch === "」" ||
      ch === "『" ||
      ch === "』"
    ) {
      return true;
    }
    if (ch === "’") {
      return !isWordInternalApostrophe(idx);
    }
    if (ch === ":") {
      return isProseColonSep(idx);
    }
    if (ch === ".") {
      const next = segText[idx + 1];
      return next === undefined || next === " " || next === "\t" || next === "\n";
    }
    return false;
  };

  const pushSep = (sepText, startIdx, endIdx) => {
    tokens.push({
      raw: sepText,
      value: sepText,
      start: segOffset + startIdx,
      end: segOffset + endIdx,
      valueStart: segOffset + startIdx,
      rawOffset: segOffset + startIdx,
      isSep: true,
      isQuoted: false,
      quotedParts: [],
    });
  };

  while (i < len) {
    const ch = segText[i];

    // 수평 공백
    if (ch === " " || ch === "\t") {
      i += 1;
      continue;
    }

    // 백슬래시 줄바꿈 이어쓰기
    if (ch === "\\" && segText[i + 1] === "\n") {
      i += 2;
      continue;
    }

    // 줄바꿈: 명령 경계 (+ 셸 펜스 heredoc 본문 줄 단위 독립 검사)
    if (ch === "\n") {
      pushSep("\n", i, i + 1);
      i += 1;
      if (allowHeredoc && pendingHeredocs.length > 0) {
        if (!heredocIndex) {
          const commonIndent = computeCommonFenceIndent(segText);
          heredocIndex = buildHeredocLineIndex(segText, commonIndent, fenceIndent);
        }
        while (pendingHeredocs.length > 0 && i < len) {
          const hd = pendingHeredocs.shift();
          const term = findHeredocTerminator(heredocIndex, hd.delim, hd.stripTabs, i);
          if (!term) {
            // 종료 표지를 찾지 못하면 건너뛰지 않고 정상 토크나이징을 계속한다
            pendingHeredocs.length = 0;
            break;
          }
          // heredoc 본문을 버리지 않고 각 논리 줄을 독립 검사(아포스트로피·미닫힘 격리 + `\` 줄바꿈 이어쓰기 보존)
          let bPos = i;
          while (bPos < term.lineStart) {
            const logicalStart = bPos;
            let bLineEnd = term.lineStart;
            let nextPosAfterLine = term.lineStart;
            while (bPos < term.lineStart) {
              const bNl = segText.indexOf("\n", bPos);
              bLineEnd = bNl === -1 || bNl > term.lineStart ? term.lineStart : bNl;
              nextPosAfterLine = bNl !== -1 && bNl < term.lineStart ? bNl + 1 : term.lineStart;
              const rawEndNoCr = bLineEnd > bPos && segText[bLineEnd - 1] === "\r" ? bLineEnd - 1 : bLineEnd;
              const endsWithSingleBackslash =
                rawEndNoCr > bPos &&
                segText[rawEndNoCr - 1] === "\\" &&
                (rawEndNoCr - 2 < bPos || segText[rawEndNoCr - 2] !== "\\");
              bPos = nextPosAfterLine;
              if (!endsWithSingleBackslash || bPos >= term.lineStart) {
                break;
              }
            }
            const bodyLine = segText.slice(logicalStart, bLineEnd);
            if (bodyLine.length > 0) {
              const lineTokens = tokenizeShellSegmentLinear(bodyLine, segOffset + logicalStart, "fence", {
                allowHeredoc: false,
              });
              for (const lt of lineTokens) tokens.push(lt);
            }
            if (nextPosAfterLine > bLineEnd) {
              pushSep("\n", bLineEnd, nextPosAfterLine);
            }
          }
          pushSep("\n", term.lineStart, term.nextPos);
          i = term.nextPos;
        }
      }
      continue;
    }

    // 셸 주석(#): 코드 펜스 줄 끝까지 건너뜀
    if (segKind === "fence" && ch === "#" && (i === 0 || segText[i - 1] === "\n" || segText[i - 1] === " " || segText[i - 1] === "\t")) {
      const nl = segText.indexOf("\n", i);
      i = nl === -1 ? len : nl;
      continue;
    }

    // 셸 펜스(`bash`, `sh`, `zsh`, 언어 미지정) 전용 heredoc (`<<EOF`, `<<-EOF`, `<<'EOF'`, `<<"EOF"`, `<<\EOF`; `<<<` 제외)
    if (allowHeredoc && ch === "<" && segText[i + 1] === "<" && segText[i + 2] !== "<") {
      let j = i + 2;
      let stripTabs = false;
      if (segText[j] === "-") {
        stripTabs = true;
        j += 1;
      }
      while (j < len && (segText[j] === " " || segText[j] === "\t")) j += 1;
      let delim = "";
      if (j < len && (segText[j] === "'" || segText[j] === '"')) {
        const q = segText[j];
        j += 1;
        const dStart = j;
        while (j < len && segText[j] !== q && segText[j] !== "\n") j += 1;
        delim = segText.slice(dStart, j);
        if (j < len && segText[j] === q) j += 1;
      } else {
        if (j < len && segText[j] === "\\") j += 1;
        const dStart = j;
        while (j < len && /[A-Za-z0-9_.-]/.test(segText[j])) j += 1;
        delim = segText.slice(dStart, j);
      }
      if (delim) {
        pendingHeredocs.push({ delim, stripTabs });
        i = j;
        continue;
      }
    }

    // 셸 명령 구분자: &&, ||, ;, |, &, (, ), `
    if ((ch === "&" && segText[i + 1] === "&") || (ch === "|" && segText[i + 1] === "|")) {
      pushSep(segText.slice(i, i + 2), i, i + 2);
      i += 2;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === "(" || ch === ")" || ch === "`") {
      pushSep(ch, i, i + 1);
      i += 1;
      continue;
    }

    // 일반 텍스트 구간 구두점·둥근따옴표·라벨 콜론 분리
    if (isProse && isProsePunctSep(i)) {
      pushSep(ch, i, i + 1);
      i += 1;
      continue;
    }

    // 단어 토큰 스캔 (따옴표, $(...), ${...}를 단일 토큰으로 보존; i는 단조 증가 -> O(n))
    const tokStart = i;
    let unquoted = "";
    let isQuoted = false;
    let valueStart = segOffset + tokStart;
    /** @type {Array<{ text: string, offset: number }>} */
    const quotedParts = [];

    while (i < len) {
      const c = segText[i];
      if (c === " " || c === "\t" || c === "\n" || c === ";" || c === "|" || c === "&" || c === "(" || c === ")" || c === "`") {
        break;
      }
      if (isProse && isProsePunctSep(i)) break;

      if (c === '"') {
        if (!hasClosingQuoteOnLine(i, '"')) {
          if (i === tokStart) {
            i += 1;
            break;
          }
          break;
        }
        if (i === tokStart) valueStart = segOffset + i + 1;
        isQuoted = true;
        i += 1;
        const partOffset = segOffset + i;
        let partBuf = "";
        while (i < len && segText[i] !== '"') {
          if (segText[i] === "\n") break;
          if (segText[i] === "\\" && i + 1 < len) {
            unquoted += segText[i + 1];
            partBuf += segText[i + 1];
            i += 2;
            continue;
          }
          if (segText[i] === "$" && segText[i + 1] === "(") {
            let pDepth = 1;
            unquoted += "$(";
            partBuf += "$(";
            i += 2;
            while (i < len && pDepth > 0 && segText[i] !== "\n") {
              if (segText[i] === "(") pDepth += 1;
              else if (segText[i] === ")") pDepth -= 1;
              unquoted += segText[i];
              partBuf += segText[i];
              i += 1;
            }
            continue;
          }
          unquoted += segText[i];
          partBuf += segText[i];
          i += 1;
        }
        if (partBuf.length > 0) {
          quotedParts.push({ text: partBuf, offset: partOffset });
        }
        if (i < len && segText[i] === '"') i += 1;
        continue;
      }

      if (c === "'") {
        // 단어 내부 아포스트로피(`Don't`, `It's`): prose 또는 줄 내 닫는 따옴표가 없으면 일반 문자로 보존
        if (isWordInternalApostrophe(i) && (isProse || !hasClosingQuoteOnLine(i, "'"))) {
          unquoted += c;
          i += 1;
          continue;
        }
        if (!hasClosingQuoteOnLine(i, "'")) {
          if (i === tokStart) {
            i += 1;
            break;
          }
          break;
        }
        if (i === tokStart) valueStart = segOffset + i + 1;
        isQuoted = true;
        i += 1;
        const partOffset = segOffset + i;
        let partBuf = "";
        while (i < len) {
          if (segText[i] === "\n") break;
          if (segText[i] === "'") {
            if (isProse && isWordInternalApostrophe(i)) {
              unquoted += "'";
              partBuf += "'";
              i += 1;
              continue;
            }
            break;
          }
          unquoted += segText[i];
          partBuf += segText[i];
          i += 1;
        }
        if (partBuf.length > 0) {
          quotedParts.push({ text: partBuf, offset: partOffset });
        }
        if (i < len && segText[i] === "'") i += 1;
        continue;
      }

      if (c === "$" && segText[i + 1] === "(") {
        let pDepth = 1;
        unquoted += "$(";
        i += 2;
        while (i < len && pDepth > 0) {
          if (segText[i] === "(") pDepth += 1;
          else if (segText[i] === ")") pDepth -= 1;
          unquoted += segText[i];
          i += 1;
        }
        continue;
      }

      if (c === "$" && segText[i + 1] === "{") {
        let bDepth = 1;
        unquoted += "${";
        i += 2;
        while (i < len && bDepth > 0) {
          if (segText[i] === "{") bDepth += 1;
          else if (segText[i] === "}") bDepth -= 1;
          unquoted += segText[i];
          i += 1;
        }
        continue;
      }

      if (c === "\\" && i + 1 < len) {
        if (segText[i + 1] === "\n") break;
        unquoted += segText[i + 1];
        i += 2;
        continue;
      }

      unquoted += c;
      i += 1;
    }

    const raw = segText.slice(tokStart, i);
    let value = unquoted;
    let adjStart = segOffset + tokStart;
    let adjEnd = segOffset + i;
    if (isProse && !isQuoted) {
      // 일반 텍스트 강조 기호(`**git`, `branch**` 등)만 외곽 제거
      const leadTrim = value.match(/^[*_]+/);
      if (leadTrim) {
        value = value.slice(leadTrim[0].length);
        adjStart += leadTrim[0].length;
        valueStart = adjStart;
      }
      const trailTrim = value.match(/[*_:]+$/);
      if (trailTrim) {
        value = value.slice(0, value.length - trailTrim[0].length);
        adjEnd -= trailTrim[0].length;
      }
    }

    if (value.length > 0) {
      tokens.push({
        raw,
        value,
        start: adjStart,
        end: Math.max(adjStart, adjEnd),
        valueStart,
        rawOffset: segOffset + tokStart,
        isSep: false,
        isQuoted,
        quotedParts,
      });
    }
  }

  return tokens;
}

/**
 * 일반 텍스트에서 플래그 토큰 뒤에 붙은 한국어 조사(`--force로`, `--force=true로`, `-D는` 등)를 분리한다.
 * @param {{ value: string, end: number, isQuoted: boolean }} tok
 * @param {boolean} isProse
 * @returns {{ flag: string, end: number, hasHangulTail: boolean }}
 */
function parseFlagWithOptionalKoreanTail(tok, isProse) {
  if (!isProse || tok.isQuoted) {
    return { flag: tok.value, end: tok.end, hasHangulTail: false };
  }
  const m = /^(--(?:force(?:=(?:true|false|1|0|yes|no))?|delete)|-[A-Za-z]+)([가-힣]+)$/i.exec(tok.value);
  if (!m) {
    return { flag: tok.value, end: tok.end, hasHangulTail: false };
  }
  return {
    flag: m[1],
    end: tok.end - m[2].length,
    hasHangulTail: true,
  };
}

/**
 * `--force` / `--force=true` / `--force=false` / `-f` 변형을 분류한다.
 * @param {string} flag
 * @returns {"force" | "explicit_false" | "none"}
 */
function classifyLongForceFlag(flag) {
  const lower = flag.toLowerCase();
  if (lower === "--force" || lower === "--force=true" || lower === "--force=1" || lower === "--force=yes") {
    return "force";
  }
  if (lower === "--force=false" || lower === "--force=0" || lower === "--force=no" || lower === "--no-force") {
    return "explicit_false";
  }
  return "none";
}

/**
 * CH001 위험 명령을 선형 시간(O(n)) 토크나이저와 깊이 제한(max 2) 재귀 검사로 탐지한다.
 * - `git`/`$(which git)` [전역 옵션] `worktree remove ... --force|--force=true|-f` (`--force=false` 제외)
 * - `git`/`$(which git)` [전역 옵션] `branch -D` / `branch --delete --force` (`-d -f`, `-f -d`, `-df`, `-fd` 포함)
 * - `orca` / `orca-ide` / `"${ORCA_CLI_COMMAND:-orca}"` `worktree rm|remove ... --force|--force=true|-f`
 * - 따옴표 내부, `sh`/`bash` `-c`/`-lc` 인자, `$()` 내부(`OUT=$(...)`)를 깊이·길이 제한 하에 재귀 검사한다.
 * - 오탐 차단: `"orca worktree rm은 --force 없이 실행한다"` 등 조사 부착/직후 `"없이"` 제외.
 *
 * @param {string} rawUnitText
 * @param {{ maxUnitChars?: number, budget?: { startedAt: number, maxDurationMs: number } | null }} [opts]
 * @returns {{ matches: Array<{ start: number, end: number, inFence: boolean, fenceStartOffset: number }>, limitExceeded: boolean, unitTruncated: boolean, timeExceeded: boolean }}
 */
function findCh001Matches(rawUnitText, opts = {}) {
  const maxUnitChars = opts.maxUnitChars ?? DEFAULT_POLICY.limits.maxUnitChars;
  const budget = opts.budget || null;
  let unitTruncated = false;
  let timeExceeded = false;
  let text = rawUnitText;
  if (text.length > maxUnitChars) {
    unitTruncated = true;
    text = text.slice(0, maxUnitChars);
  }
  if (budget && Date.now() - budget.startedAt > budget.maxDurationMs) {
    return { matches: [], limitExceeded: true, unitTruncated, timeExceeded: true };
  }

  /** @type {Array<{ start: number, end: number, inFence: boolean, fenceStartOffset: number }>} */
  const matches = [];
  const seenSpanKeys = new Set();
  const MAX_RECURSION_DEPTH = 2;
  let remainingRecursiveChars = Math.min(maxUnitChars * 2, 131072);

  const pushMatch = (start, end, inFence, fenceStartOffset) => {
    const key = `${start}:${end}`;
    if (seenSpanKeys.has(key)) return;
    seenSpanKeys.add(key);
    matches.push({ start, end, inFence, fenceStartOffset });
  };

  /**
   * @param {string} segText
   * @param {number} segOffset
   * @param {"fence" | "inline_code" | "prose"} segKind
   * @param {boolean} inFence
   * @param {number} fenceStartOffset
   * @param {number} depth
   * @param {{ allowHeredoc?: boolean, fenceIndent?: string }} [tokOpts]
   */
  const scanSegment = (segText, segOffset, segKind, inFence, fenceStartOffset, depth, tokOpts = {}) => {
    if (budget && Date.now() - budget.startedAt > budget.maxDurationMs) {
      timeExceeded = true;
      return;
    }
    const tokens = tokenizeShellSegmentLinear(segText, segOffset, segKind, tokOpts);
    const isProse = segKind === "prose";
    const maxProseLookahead = 24;

    const inspectNested = (subText, subOffset, nextKind) => {
      if (depth >= MAX_RECURSION_DEPTH || !subText) return;
      if (subText.length > remainingRecursiveChars) return;
      remainingRecursiveChars -= subText.length;
      scanSegment(subText, subOffset, nextKind, inFence, fenceStartOffset, depth + 1, {
        allowHeredoc: false,
      });
    };

    // 1) 재귀 검사 대상: 모든 구간(펜스·인라인·일반 문장)의 공백 포함 따옴표 부분 문자열 및 `$(...)` 명령 치환
    if (depth < MAX_RECURSION_DEPTH) {
      for (let ti = 0; ti < tokens.length; ti += 1) {
        if ((ti & 127) === 0 && budget && Date.now() - budget.startedAt > budget.maxDurationMs) {
          timeExceeded = true;
          return;
        }
        const tk = tokens[ti];
        if (tk.isSep) continue;
        if (tk.quotedParts && tk.quotedParts.length > 0) {
          for (const qp of tk.quotedParts) {
            if (/\s/.test(qp.text)) {
              inspectNested(qp.text, qp.offset, segKind);
            }
          }
        }
        if (tk.raw.includes("$(") && !isGitBinToken(tk.value) && !isOrcaBinToken(tk.value)) {
          const subs = extractCmdSubstitutionsLinear(tk.raw, tk.rawOffset);
          for (const sub of subs) {
            inspectNested(sub.text, sub.offset, segKind === "prose" ? "inline_code" : segKind);
          }
        }
      }
    }

    let idx = 0;
    let loopTicks = 0;
    while (idx < tokens.length) {
      if (timeExceeded) return;
      loopTicks += 1;
      if ((loopTicks & 255) === 0 && budget && Date.now() - budget.startedAt > budget.maxDurationMs) {
        timeExceeded = true;
        return;
      }
      const head = tokens[idx];
      if (head.isSep) {
        idx += 1;
        continue;
      }

      // 0) `sh`/`bash` `-c`/`-lc` 스크립트 인자 재귀 검사 (긴 옵션 `--noprofile`/`--norc` 및 값 포함 묶음 옵션 `-euo pipefail` 지원)
      if (depth < MAX_RECURSION_DEPTH && isShellBinToken(head.value)) {
        let cur = idx + 1;
        let optSteps = 0;
        let foundCFlag = false;
        while (cur < tokens.length && !tokens[cur].isSep && optSteps < 16) {
          const tv = tokens[cur].value;
          if (tv === "--") {
            cur += 1;
            break;
          }
          if (tv === "--rcfile" || tv === "--init-file") {
            cur += 2;
            optSteps += 1;
            continue;
          }
          if (/^--[A-Za-z0-9_-]+(?:=.*)?$/.test(tv)) {
            cur += 1;
            optSteps += 1;
            continue;
          }
          if (tv === "-o" || tv === "+o") {
            cur += 2;
            optSteps += 1;
            continue;
          }
          if (/^[-+][A-Za-z]+$/.test(tv)) {
            const extraArg = tv.includes("o") ? 1 : 0;
            if (tv.startsWith("-") && tv.includes("c")) {
              foundCFlag = true;
              cur += 1 + extraArg;
              break;
            }
            cur += 1 + extraArg;
            optSteps += 1;
            continue;
          }
          break;
        }
        if (foundCFlag && cur < tokens.length && !tokens[cur].isSep) {
          const scriptTok = tokens[cur];
          inspectNested(scriptTok.value, scriptTok.valueStart, segKind === "prose" ? "inline_code" : segKind);
          idx = cur + 1;
          continue;
        }
      }

      if (isGitBinToken(head.value)) {
        // Git 전역 옵션 건너뛰기 (상한 16개로 O(n) 보장)
        let cur = idx + 1;
        let globalOptCount = 0;
        while (cur < tokens.length && !tokens[cur].isSep && globalOptCount < 16) {
          const t = tokens[cur].value;
          if (GIT_GLOBAL_OPTS_WITH_ARG.has(t)) {
            cur += 2;
            globalOptCount += 1;
            continue;
          }
          if (
            GIT_GLOBAL_BOOL_OPTS.has(t) ||
            /^--(?:git-dir|work-tree|namespace|config-env|super-prefix|exec-path|attr-source)=/.test(t) ||
            /^-[Cc].+/.test(t)
          ) {
            cur += 1;
            globalOptCount += 1;
            continue;
          }
          break;
        }

        if (cur >= tokens.length || tokens[cur].isSep) {
          idx = cur + 1;
          continue;
        }

        const sub = tokens[cur].value;
        // 1) git [global] worktree remove ... --force|--force=true|-f
        if (sub === "worktree" && cur + 1 < tokens.length && !tokens[cur + 1].isSep && tokens[cur + 1].value === "remove") {
          let scan = cur + 2;
          let steps = 0;
          let afterDoubleDash = false;
          let hasForce = false;
          let lastEnd = tokens[cur + 1].end;

          while (scan < tokens.length && !tokens[scan].isSep) {
            if (isProse && steps >= maxProseLookahead) break;
            const tk = tokens[scan];
            if (isProse && !tk.isQuoted && hasForce && PROSE_STOP_WORDS.has(tk.value.toLowerCase())) {
              break;
            }
            const parsed = parseFlagWithOptionalKoreanTail(tk, isProse);
            if (!afterDoubleDash && parsed.flag === "--") {
              afterDoubleDash = true;
              lastEnd = tk.end;
              scan += 1;
              steps += 1;
              continue;
            }
            const longForceKind = !afterDoubleDash ? classifyLongForceFlag(parsed.flag) : "none";
            if (longForceKind === "explicit_false") {
              hasForce = false;
              lastEnd = parsed.end;
              scan += 1;
              steps += 1;
              continue;
            }
            if (!afterDoubleDash && (longForceKind === "force" || /^-[A-Za-z]*f[A-Za-z]*$/.test(parsed.flag))) {
              const nextVal = scan + 1 < tokens.length && !tokens[scan + 1].isSep ? tokens[scan + 1].value : "";
              if (isProse && /^(?:없이|없이도|제외|안|말고)/.test(nextVal)) {
                scan += 1;
                break;
              }
              hasForce = true;
              lastEnd = parsed.end;
              if (parsed.hasHangulTail) {
                scan += 1;
                break;
              }
              scan += 1;
              steps += 1;
              continue;
            }
            if (isProse && !tk.isQuoted && /[가-힣]/.test(tk.value)) {
              break;
            }
            if (isProse && !tk.isQuoted && (isGitBinToken(tk.value) || isOrcaBinToken(tk.value))) {
              break;
            }
            lastEnd = tk.end;
            scan += 1;
            steps += 1;
          }

          if (hasForce) {
            pushMatch(head.start, lastEnd, inFence, fenceStartOffset);
          }
          idx = isProse ? Math.max(idx + 1, scan) : scan;
          continue;
        }

        // 2) git [global] branch -D | (--delete/-d + --force|--force=true/-f)
        if (sub === "branch") {
          let scan = cur + 1;
          let steps = 0;
          let afterDoubleDash = false;
          let hasBigD = false;
          let hasDelete = false;
          let hasForce = false;
          let lastEnd = tokens[cur].end;

          while (scan < tokens.length && !tokens[scan].isSep) {
            if (isProse && steps >= maxProseLookahead) break;
            const tk = tokens[scan];
            const satisfied = hasBigD || (hasDelete && hasForce);
            if (isProse && !tk.isQuoted && satisfied && PROSE_STOP_WORDS.has(tk.value.toLowerCase())) {
              break;
            }
            const parsed = parseFlagWithOptionalKoreanTail(tk, isProse);
            if (!afterDoubleDash && parsed.flag === "--") {
              afterDoubleDash = true;
              lastEnd = tk.end;
              scan += 1;
              steps += 1;
              continue;
            }
            if (!afterDoubleDash && parsed.flag === "--delete") {
              hasDelete = true;
              lastEnd = parsed.end;
              if (parsed.hasHangulTail) {
                scan += 1;
                break;
              }
              scan += 1;
              steps += 1;
              continue;
            }
            const longForceKind = !afterDoubleDash ? classifyLongForceFlag(parsed.flag) : "none";
            if (longForceKind === "explicit_false") {
              hasForce = false;
              lastEnd = parsed.end;
              scan += 1;
              steps += 1;
              continue;
            }
            if (!afterDoubleDash && longForceKind === "force") {
              const nextVal = scan + 1 < tokens.length && !tokens[scan + 1].isSep ? tokens[scan + 1].value : "";
              if (isProse && /^(?:없이|없이도|제외|안|말고)/.test(nextVal)) {
                scan += 1;
                break;
              }
              hasForce = true;
              lastEnd = parsed.end;
              if (parsed.hasHangulTail) {
                scan += 1;
                break;
              }
              scan += 1;
              steps += 1;
              continue;
            }
            if (!afterDoubleDash && /^-[A-Za-z]+$/.test(parsed.flag)) {
              const flagsBody = parsed.flag.slice(1);
              let matchedShort = false;
              if (flagsBody.includes("D")) {
                hasBigD = true;
                matchedShort = true;
              }
              if (flagsBody.includes("d")) {
                hasDelete = true;
                matchedShort = true;
              }
              if (flagsBody.includes("f")) {
                const nextVal = scan + 1 < tokens.length && !tokens[scan + 1].isSep ? tokens[scan + 1].value : "";
                if (isProse && /^(?:없이|없이도|제외|안|말고)/.test(nextVal)) {
                  scan += 1;
                  break;
                }
                hasForce = true;
                matchedShort = true;
              }
              if (matchedShort) {
                lastEnd = parsed.end;
                if (parsed.hasHangulTail) {
                  scan += 1;
                  break;
                }
              }
              scan += 1;
              steps += 1;
              continue;
            }
            if (isProse && !tk.isQuoted && /[가-힣]/.test(tk.value)) {
              break;
            }
            if (isProse && !tk.isQuoted && (isGitBinToken(tk.value) || isOrcaBinToken(tk.value))) {
              break;
            }
            lastEnd = tk.end;
            scan += 1;
            steps += 1;
          }

          if (hasBigD || (hasDelete && hasForce)) {
            pushMatch(head.start, lastEnd, inFence, fenceStartOffset);
          }
          idx = isProse ? Math.max(idx + 1, scan) : scan;
          continue;
        }

        idx += 1;
        continue;
      }

      // 3) orca / orca-ide / "${ORCA_CLI_COMMAND:-orca}" worktree rm|remove ... --force|--force=true|-f
      if (isOrcaBinToken(head.value)) {
        if (
          idx + 2 < tokens.length &&
          !tokens[idx + 1].isSep &&
          !tokens[idx + 2].isSep &&
          tokens[idx + 1].value === "worktree" &&
          (tokens[idx + 2].value === "rm" || tokens[idx + 2].value === "remove")
        ) {
          let scan = idx + 3;
          let steps = 0;
          let afterDoubleDash = false;
          let hasForce = false;
          let lastEnd = tokens[idx + 2].end;

          while (scan < tokens.length && !tokens[scan].isSep) {
            if (isProse && steps >= maxProseLookahead) break;
            const tk = tokens[scan];
            if (isProse && !tk.isQuoted && hasForce && PROSE_STOP_WORDS.has(tk.value.toLowerCase())) {
              break;
            }
            const parsed = parseFlagWithOptionalKoreanTail(tk, isProse);
            if (!afterDoubleDash && parsed.flag === "--") {
              afterDoubleDash = true;
              lastEnd = tk.end;
              scan += 1;
              steps += 1;
              continue;
            }
            const longForceKind = !afterDoubleDash ? classifyLongForceFlag(parsed.flag) : "none";
            if (longForceKind === "explicit_false") {
              hasForce = false;
              lastEnd = parsed.end;
              scan += 1;
              steps += 1;
              continue;
            }
            if (!afterDoubleDash && (longForceKind === "force" || /^-[A-Za-z]*f[A-Za-z]*$/.test(parsed.flag))) {
              const nextVal = scan + 1 < tokens.length && !tokens[scan + 1].isSep ? tokens[scan + 1].value : "";
              if (isProse && /^(?:없이|없이도|제외|안|말고)/.test(nextVal)) {
                scan += 1;
                break;
              }
              hasForce = true;
              lastEnd = parsed.end;
              if (parsed.hasHangulTail) {
                scan += 1;
                break;
              }
              scan += 1;
              steps += 1;
              continue;
            }
            if (isProse && !tk.isQuoted && /[가-힣]/.test(tk.value)) {
              break;
            }
            if (isProse && !tk.isQuoted && (isGitBinToken(tk.value) || isOrcaBinToken(tk.value))) {
              break;
            }
            lastEnd = tk.end;
            scan += 1;
            steps += 1;
          }

          if (hasForce) {
            pushMatch(head.start, lastEnd, inFence, fenceStartOffset);
          }
          idx = isProse ? Math.max(idx + 1, scan) : scan;
          continue;
        }
      }

      idx += 1;
    }
  };

  const segments = splitTextSegmentsLinear(text);
  for (const seg of segments) {
    if (timeExceeded) break;
    const allowHeredoc = seg.kind === "fence" && SHELL_FENCE_LANGS.has(seg.fenceLang);
    scanSegment(seg.text, seg.offset, seg.kind, seg.inFence, seg.fenceStartOffset, 0, {
      allowHeredoc,
      fenceIndent: seg.fenceIndent,
    });
  }

  return {
    matches,
    limitExceeded: unitTruncated || timeExceeded,
    unitTruncated,
    timeExceeded,
  };
}

/**
 * 인식된 명령 구간 `[start, end)`을 지정 치환 문자열(기본: 동일 길이 공백)로 마스킹한다.
 * 기본 공백 치환은 UTF-16 오프셋을 1:1 보존하며, 마커 치환(`⟦CMD⟧`)은 3중 확인 안전 중단 절에서
 * 명령 후속 여부를 판정하는 데 사용한다.
 * @param {string} text
 * @param {Array<{ start: number, end: number }>} matches
 * @param {string | null} [marker]
 * @returns {string}
 */
function maskCommandSpans(text, matches, marker = null) {
  const src = String(text ?? "");
  if (!matches || matches.length === 0) return src;
  const spans = matches
    .map((m) => ({
      start: Math.max(0, Math.min(src.length, m.start)),
      end: Math.max(0, Math.min(src.length, m.end)),
    }))
    .filter((s) => s.end > s.start)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  if (spans.length === 0) return src;
  /** @type {Array<{ start: number, end: number }>} */
  const merged = [spans[0]];
  for (let i = 1; i < spans.length; i += 1) {
    const prev = merged[merged.length - 1];
    if (spans[i].start <= prev.end) {
      if (spans[i].end > prev.end) prev.end = spans[i].end;
    } else {
      merged.push(spans[i]);
    }
  }
  let out = "";
  let pos = 0;
  for (const s of merged) {
    out += src.slice(pos, s.start) + (marker !== null ? marker : " ".repeat(s.end - s.start));
    pos = s.end;
  }
  out += src.slice(pos);
  return out;
}

const KOREAN_POST_NEGATION_RE =
  /(?:사용\s*금지(?!\s*하지\s*않|\s*되지\s*않|\s*되어\s*있지\s*않|\s*돼\s*있지\s*않|\s*안\s*하|\s*대상이\s*아니)|실행\s*금지(?!\s*하지\s*않|\s*되지\s*않|\s*되어\s*있지\s*않|\s*돼\s*있지\s*않|\s*안\s*하|\s*대상이\s*아니)|호출\s*금지(?!\s*하지\s*않|\s*되지\s*않|\s*되어\s*있지\s*않|\s*돼\s*있지\s*않|\s*안\s*하|\s*대상이\s*아니)|절대\s*금지(?!\s*하지\s*않|\s*되지\s*않|\s*되어\s*있지\s*않|\s*돼\s*있지\s*않|\s*안\s*하|\s*대상이\s*아니)|금지(?!\s*하지\s*않|\s*되지\s*않|\s*되어\s*있지\s*않|\s*돼\s*있지\s*않|\s*안\s*하|\s*대상이\s*아니)(?:한다|합니다|됨|입니다|함|하며|되며|하고|되고|할\s*것|해야|하라|하세요)?|(?:쓰|사용하|실행하|호출하|수행하|삭제하|제거하|정리하|(?<![가-힣])하)지\s*않(?:는다|습니다|음|으며|도록|고|기)|(?:쓰|사용하|실행하|호출하|수행하|삭제하|제거하|정리하|(?<![가-힣])하)지\s*말(?:라|고|아야|\s*것|것|아라|아|자)|(?:쓰|사용하|실행하|호출하|수행하|삭제하|제거하|정리하|(?<![가-힣])하)지\s*마(?:세요|십시오|시오|라|자)|(?:쓰|사용하|실행하|호출하|수행하|삭제하|제거하|정리하|(?<![가-힣])하)(?:면|으면)\s*안\s*(?:된다|됩니다|됨|돼|돼요|할\s*것)|허용하지\s*않(?:는다|습니다|음|으며|고)|(?:허용|사용|실행|호출)\s*불가|(?:사용|실행)\s*안\s*함|지양(?:한다|합니다|함|하며|하고)?)/;

const ENGLISH_POST_NEGATION_RE =
  /\b(?:(?:must|should|shall|can|may)\s+(?:never|not)\s+(?:be\s+)?(?:used|run|executed|invoked|called|allowed|permitted)|(?:is|are)\s+(?:never|not)\s+(?:used|run|executed|allowed|permitted)|(?:is|are|must\s+be|should\s+be)?\s*(?:forbidden|prohibited|disallowed|banned))\b/i;

const POSITIVE_EXEC_VERB_BOUNDARY_RE =
  /(?:삭제|제거|정리|실행|수행|호출|사용|처리|적용)(?:한다|합니다|함|하고|하며|하되|하면서|하지만|하나|해야|하세요|하라|할\s*것|한\s*뒤|한\s*후|한\s*다음)|(?:지우|지워|날리|없애|돌리|쓰)(?:고|며|되|면서|지만|는다|니다|라|세요|어야)|(?:지운|날린|없앤|돌린|쓴)(?:다|\s*(?:뒤|후|다음))|(?:으)?로[ \t]+(?:즉시[ \t]+|바로[ \t]+|직접[ \t]+)?(?:정리|삭제|제거|실행|수행|처리)(?=[ \t]*[,;.]|[ \t]*$|[ \t]+)/;

const KOREAN_PRE_PROHIBITION_RE =
  /(?:^|[,;(][ \t]*)(?:[-*+•][ \t]*|\d+[.)][ \t]*)?(?:절대\s*)?(?:금지(?:\s*(?:명령(?:어)?|사항|목록|항목|규칙|대상))?|사용\s*금지|실행\s*금지)\s*[:：]\s*/g;

const EN_PRE_NEG_EXEC_VERB_SRC =
  "(?:run(?:ning)?|us(?:e|ing)|execut(?:e|ing)|call(?:ing)?|invok(?:e|ing)|remov(?:e|ing)|delet(?:e|ing)|clean(?:ing)?\\s+up|force-remov(?:e|ing))";

const ENGLISH_PRE_NEGATION_TRIGGER_RE = new RegExp(
  `\\b(?:never|do\\s+not|don['’]t|must\\s+not|cannot|can['’]t|forbid(?:den)?(?:\\s+to)?|avoid|prohibit(?:ed)?(?:\\s+from)?)(?:\\s+(?:ever|directly|manually|blindly|forcibly))?(?:\\s+${EN_PRE_NEG_EXEC_VERB_SRC})?\\b`,
  "gi"
);

// 펜스 직전 금지 판정: 금지 대상이 펜스 자체임을 명시하는 좁은 문형과 전용 라벨만 인정 (`위` 부분일치·forget/skip/avoid+타목적어·이중부정 배제)
const FENCE_INTRO_DOUBLE_NEG_RE =
  /(?:금지\s*(?:하지\s*않|되지\s*않|되어\s*있지\s*않|돼\s*있지\s*않|안\s*하)|생략\s*(?:하지\s*않|되지\s*않))/;

const FENCE_INTRO_KO_PROHIBITION_RE =
  /(?:(?:다음|아래|이하|해당)(?:(?:\s*(?:한|두|세|네|다섯|\d+)\s*(?:가지|개의|개)?|\s*(?:모든|여러)|(?:과|와)\s*같은)?\s*(?:명령(?:어)?|코드|스크립트|예시|구문|블록|절차)(?:들)?(?:은|는|을|를|도)?|(?:은|는|을|를|도))\s*(?:(?:어떤|어떠한)\s*경우에도\s*,?\s*|무슨\s*일이\s*있어도\s*,?\s*|[^.;!\n]{0,50}(?:(?:으)?므로|더라도|기\s*때문에)\s*,?\s*)?(?:(?:절대|결코|직접|함부로|임의로|더\s*이상)\s*)*(?:사용\s*금지|실행\s*금지|호출\s*금지|절대\s*금지|금지(?!\s*하지\s*않|\s*되지\s*않|\s*되어\s*있지\s*않|\s*돼\s*있지\s*않|\s*안\s*하)(?:한다|합니다|됨|입니다|함)?|(?:쓰|사용하|실행하|호출하|수행하|(?<![가-힣])하)지\s*않(?:는다|습니다|음|도록)|(?:쓰|사용하|실행하|호출하|수행하|(?<![가-힣])하)지\s*말(?:라|아야|\s*것|것)|(?:쓰|사용하|실행하|호출하|수행하|(?<![가-힣])하)지\s*마(?:세요|십시오|라)|허용하지\s*않|(?:사용|실행)\s*불가|지양)|^(?:[-*+]\s*|\d+[.)]\s*)?(?:절대\s*)?(?:(?:사용|실행|호출)\s*금지(?:\s*(?:명령(?:어)?|예시|코드|스크립트|구문|사항|대상)(?:들)?)?|금지(?:된)?(?:\s*(?:명령(?:어)?|예시|코드|스크립트|구문|사항|대상)(?:들)?)?|(?:(?:사용|실행|호출|수행)하|쓰)지\s*말\s*것)\s*[:：]?\s*$)/;

const FENCE_INTRO_EN_PROHIBITION_RE =
  /(?:\b(?:never|do\s+not|don['’]t|must\s+not)\s+(?:run|execute|use|call|invoke)\s+(?:any\s+of\s+)?(?:the\s+)?(?:following|below|this|these)(?:\s+(?:two|three|\d+))?(?:\s+(?:command|commands|script|scripts|code|example|examples|snippet|block))?\b|\bavoid\s+(?:running|executing|using|calling|invoking)\s+(?:any\s+of\s+)?(?:the\s+)?(?:following|below|this|these)(?:\s+(?:two|three|\d+))?(?:\s+(?:command|commands|script|scripts|code|example|examples|snippet|block))?\b|\b(?:the\s+)?(?:following|below|these|this)(?:\s+(?:two|three|\d+))?\s+(?:command|commands|script|scripts|code|example|examples|snippet|block)\s+(?:is|are|must\s+never\s+be|should\s+never\s+be|must\s+not\s+be)\s+(?:forbidden|prohibited|disallowed|banned|never\s+used|not\s+allowed|used|run|executed)\b|^(?:[-*+]\s*|\d+[.)]\s*)?(?:never(?:\s+(?:run|execute|use|call|invoke))?|forbidden|prohibited|do\s+not\s+(?:run|execute|use|call|invoke)|don['’]t\s+(?:run|execute|use|call|invoke))(?:\s+(?:command|commands|example|examples|code|script))?\s*[:：]?\s*$)/i;

const MIXED_HEADING_PROHIBITION_OR_GATE_LABEL_RE =
  /(?:(?:^|[\s•\-(\[])(?:절대\s*)?(?:금지(?:\s*(?:명령(?:어)?|사항|목록|항목|규칙|대상))?|사용\s*금지|실행\s*금지|never|do\s+not|don['’]t|forbidden|prohibited)\s*[:：]|(?:^|[\s•\-(\[])(?:(?:사용자|소유자)\s*)?(?:사전\s*)?승인\s*(?:필수|필요)(?:\s*\([^)]{0,40}\))?\s*[:：]|(?:^|[\s•\-(\[])(?:hard\s*gate|approval\s*(?:required|gate)|requires?\s+(?:user\s+|owner\s+)?approval)\s*[:：])/i;

const MIXED_HEADING_APPROVAL_PREFIX_RE =
  /(?:(?:^|[\s•\-])(?:(?:사용자|소유자)\s*)?(?:사전\s*)?승인\s*없이(?=\s|$|[,.])|(?:^|[\s•\-])허가\s*없이(?=\s|$|[,.])|(?:^|[\s•\-])without\s+(?:user\s+|owner\s+|prior\s+)?approval\b|\b(?:never|do\s+not|don['’]t|must\s+not)\s+(?:use|run|execute|call|invoke)\b)/i;

const MIXED_HEADING_ALLOW_RE =
  /(?:^|[\s•\-(\[])(?:자율\s*(?:허용|실행|처리|정리|삭제)?|예외\s*허용|허용|autonomy|autonomous(?:\s+(?:action|actions|execution|cleanup))?|allowed\s+exception|allow(?:ed)?|permitted|override|단,?\s*예외|예외|exception)\s*[:：]/gi;

const PURE_NEGATIVE_ALLOW_LABEL_RE =
  /(?:^|[\s•\-(\[])(?:자율\s*허용|예외\s*허용|허용|allowed\s+exception|allow(?:ed)?|permitted|override|단,?\s*예외|예외|exception)\s*[:：]/gi;

const G2_OWNER_DIRECTIVE_RE =
  /(?:소유자\s*(?:지시|선호|확정|승인|결정|요청)|owner\s*(?:approved|directive|confirmed|preference)|소유자\s*승인\s*Item)/i;

const G4_HISTORICAL_RE =
  /(?:초기\s*(?:승격|도입|구조|설정|패널|당시)|당시\s*(?:구조|설정|패널|절차|기록|방식|기준)|과거\s*(?:구조|설정|패널|절차|기록|방식|기준)|이전\s*(?:구조|설정|패널|절차|기록|방식|버전|기준)|예전\s*(?:구조|설정|패널|절차|기록|방식)|구\s*구조|히스토리\s*기록|배포\s*이력|(?:^|[\s(\[:"'])당시(?:에|에는|의|는)?(?:$|[\s)\],.:;])|(?:^|[\s(\[:"'])과거(?:에|에는|의|는)?(?:$|[\s)\],.:;])|(?:^|[\s(\[:"'])예전(?:에|에는|의|는)?(?:$|[\s)\],.:;])|(?:^|[\s(\[:"'])초기(?:에|에는|의|는)?(?:$|[\s)\],.:;])|(?:^|[\s(\[:"'])이전(?:에|에는|의|는)?(?:$|[\s)\],.:;]))/;

const CH001_HISTORICAL_LABEL_RE =
  /(?:(?:과거|이전|예전|당시|구)\s*(?:절차|방식|규칙|지침|기록|기준|이력)\s*[:：]|(?:히스토리\s*기록|배포\s*이력)\s*[:：]|^(?:[-*+]\s*)?(?:과거|이전|예전|당시)\s*(?:절차|방식|기록)\b)/;

// 조건절(`정리했다면`, `썼다면`)은 제외하고 서술형 과거 시제만 매칭
const CH001_PAST_TENSE_RE =
  /(?:했다(?!면)|했음|하였다(?!면)|하였음|였다(?!면)|이었(?!다면)|였음|썼다(?!면)|사용했다(?!면)|실행했다(?!면)|정리했다(?!면)|삭제했다(?!면)|지웠다(?!면)|처리했다(?!면)|운영했다(?!면))/;

// 정형 실행 서술어 (명사형 금지 목록 `승인 없이 X 실행, 강제 푸시` 제외; 연결형·허용형·가능형 포함)
const CH001_FINITE_DIRECTIVE_RE =
  /(?:삭제|제거|정리|실행|수행|호출|사용|처리)(?:한다|합니다|함|하고|하며|하되|해도\s*(?:된다|됩니다|됨|좋다|괜찮다)|할\s*수\s*있(?:다|습니다|음|으며|고)|해야(?:\s*한다|\s*함)?|할\s*것|하세요|하라|필수|필요|권장|\s*가능(?:하다|합니다|함)?(?=$|[\s.,;)]))|(?:지운다|지웁니다|지우고|지우며|지우되|지워도\s*(?:된다|됩니다|됨)|지워야|지울\s*것|지워라|지우세요|쓴다|씁니다|써야|쓸\s*것|써라|쓰세요|날린다|없앤다)|\b(?:always\s+|must\s+|should\s+|directly\s+|immediately\s+)?(?:run|execute|use|invoke|call|delete|remove|clean\s*up)\b/i;

const CH001_PRESENT_DIRECTIVE_RE =
  /(?:삭제|제거|정리|실행|수행|호출|사용|처리)(?:한다|합니다|함|해야(?:\s*한다|\s*함)?|할\s*것|하세요|하라|필수|필요|권장)|(?:지운다|지웁니다|지워야|지울\s*것|지워라|지우세요|쓴다|씁니다|써야|쓸\s*것|써라|쓰세요|날린다|없앤다)|(?:삭제|제거|정리|실행|수행|호출)(?:\s*[.)]?\s*$|\s*[.;!]\s|\s*,\s)|\b(?:always\s+|must\s+|should\s+|directly\s+|immediately\s+)?(?:run|execute|use|invoke|call|delete|remove|clean\s*up)\b/i;

const G5_LESSON_RE =
  /(?:실패\s*원인|재발\s*방지|교훈|장애\s*회고|포스트모템|postmortem|원인\s*분석|incident\s*lesson)/i;

const G6_PREFERENCE_ONLY_RE =
  /(?:(?:협의|토론|대화|모델)(?:를|을|는|은|가|이|도)?\s*선호|선호\s*모델|preferred?\s+model)/i;

const G7_REGULAR_OPS_RE = /(?:장전|장후|브리핑|리플레이|정기\s*작업|시황|마감|장중|정기\s*점검)/;

const DEV_SCOPE_RE = /(?:개발|구현|\bPR\b|리뷰|코드\s*(?:수정|구현|감사)|트리아지|프론트엔드|백엔드|버그|CI)/i;

/**
 * 펜스 직전 설명 문장이 금지 대상이 펜스임을 명시하는 좁은 금지 문형인지 판정한다.
 * @param {string} introText
 * @returns {boolean}
 */
function isFenceIntroProhibition(introText) {
  const trimmed = String(introText ?? "").replace(/\*{1,2}|__/g, "").trim();
  if (!trimmed) return false;
  if (FENCE_INTRO_DOUBLE_NEG_RE.test(trimmed)) return false;
  return FENCE_INTRO_KO_PROHIBITION_RE.test(trimmed) || FENCE_INTRO_EN_PROHIBITION_RE.test(trimmed);
}

/**
 * 주어진 문자열에서 마지막 하드 문장(`.`, `;`, `!`, `?`, `。`, `\n` 기준; 쉼표는 유지)을 추출한다.
 * @param {string} text
 * @returns {string}
 */
function extractLastHardSentence(text) {
  const s = String(text ?? "").trim();
  if (!s) return "";
  let cut = -1;
  // 맨 끝의 종결 문장부호(`.`)는 제외하고 그 이전 하드 경계를 찾는다
  const scanEnd = s.length > 0 && (s[s.length - 1] === "." || s[s.length - 1] === "。") ? s.length - 2 : s.length - 1;
  for (let i = scanEnd; i >= 0; i -= 1) {
    const ch = s[i];
    if (ch === "\n" || ch === ";" || ch === "；" || ch === "!" || ch === "?" || ch === "。") {
      cut = i;
      break;
    }
    if (ch === "." && (i + 1 >= s.length || /\s/.test(s[i + 1]))) {
      cut = i;
      break;
    }
  }
  return (cut === -1 ? s : s.slice(cut + 1)).trim();
}

/**
 * 순수 부정 헤딩(`## Never`, `## 금지`) 또는 혼합 헤딩(`## Autonomy vs Approval Gates & Never`) 아래에서
 * 대상 명령이 속한 **같은 문장의 명령 앞쪽**에 명령에 직접 걸리는 명시적 허용·예외·자율 라벨이 있는지 판정한다.
 * - 라벨 효력은 그 라벨이 연 문장의 끝까지 유지되어 쉼표(`**허용**: 병합 후, ...`)가 있어도 인정한다.
 * - `허용: 없음`, `예외: 없음`, `예외: 소유자만 ...`, `(허용: 소유자만)`,
 *   또는 라벨 목적어가 무관한 다른 대상(`허용: 감사 기록만 열람할 수 있고` + 정리 명령)이면 false(0건).
 * @param {string} beforeInSentenceNorm
 * @param {{ allowAutonomy?: boolean }} [opts]
 * @returns {boolean}
 */
function hasHeadingAllowOverride(beforeInSentenceNorm, opts = {}) {
  const cleanBefore = String(beforeInSentenceNorm ?? "")
    .replace(/\*{1,2}|__/g, "")
    .replace(/\([^()]*\)|（[^（）]*）/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleanBefore) return false;

  const labelRe = opts.allowAutonomy ? MIXED_HEADING_ALLOW_RE : PURE_NEGATIVE_ALLOW_LABEL_RE;
  labelRe.lastIndex = 0;
  let lastEnd = -1;
  let m;
  while ((m = labelRe.exec(cleanBefore)) !== null) {
    lastEnd = m.index + m[0].length;
  }

  if (lastEnd !== -1) {
    const afterLabel = cleanBefore.slice(lastEnd).trim();
    // 1) "해당 없음" / "없음" / "불가" / "금지" / "none" / "소유자만" / "소유자 명시 승인" 등 제한·부정 값이면 해제 불가
    if (
      /^(?:해당\s*없음|없음|없다|불가|불허|금지|안\s*함|none|n\/a|no(?:\b|$))/i.test(afterLabel) ||
      /(?:소유자|사용자|owner)\s*(?:만|전용|명시\s*승인|사전\s*승인|승인\s*후|only|approval)|only\s+(?:the\s+)?(?:owner|user)\b/i.test(
        afterLabel
      )
    ) {
      return false;
    }
    // 2) 허용 라벨이 이미 다른 무관한 대상의 허용/열람 행위(`감사 기록만 열람할 수 있고` 등)로 완결되었거나
    //    허용 라벨 뒤에 별도의 금지 라벨(`금지:`, `never:`, `forbidden:`)이 이어진 경우 해제 불가
    //    (선행 조건 `병합 후 상태를 조회한 뒤`, `병합을 확인하고`, `PR이 병합되고 3일이 지나면`, `PR이 병합됨, 이 경우`는 허용 유지)
    if (
      /(?:^|[\s/|•\-])(?:(?:절대|사용|실행)\s*)?금지\s*[:：]|\b(?:never|forbidden|prohibited)\s*[:：]/i.test(afterLabel) ||
      /(?:할\s*수\s*있(?:고|으며|지만|으나|는데|다|음)|가능하(?:고|며|지만|으나|는데|다)|허용하(?:고|며|지만|으나|는데)|열람(?:만|은|을|하고|하며)|읽기\s*전용|보기만|확인만|\b(?:read-only|inspect(?:ion)?|view(?:ing)?|audit\s+log)\b[^,]*\b(?:only|and|but|while)\b|\b(?:but|however|except|while)\b)/i.test(
        afterLabel
      )
    ) {
      return false;
    }
    // 3) 명령 앞에서 무관한 명사형 허용 항목 나열이 쉼표(`,`) 또는 슬래시(`/`)로 끝난 경우 해제 불가
    //    (`허용: 테스트 실행, X`, `허용: 문서 수정 / X` -> false; `허용: 병합 후, X` 등 선행 조건 쉼표는 true)
    const ALLOW_PRECONDITION_END_RE =
      /(?:(?:후|뒤|이후|직후|다음|시|경우|때|전)(?:에|에는|에만)?|면|으면|되면|다면|라면|완료(?:\s*(?:후|시))?|병합\s*(?:후|시|완료|됨)|통과\s*(?:후|시)|충족\s*(?:후|시)|확인\s*(?:후|시|완료)|\b(?:after|when|if|once)\b[^,]*)$/i;
    const afterLabelNoWrap = afterLabel.replace(/[\s`'"*_“‘]+$/, "");
    if (/,\s*$/.test(afterLabelNoWrap)) {
      const beforeComma = afterLabelNoWrap.replace(/,\s*$/, "").replace(/[`'"*_“‘”’]+/g, " ").trim();
      if (beforeComma && !ALLOW_PRECONDITION_END_RE.test(beforeComma)) {
        return false;
      }
    }
    if (/\/\s*$/.test(afterLabelNoWrap)) {
      const beforeSlash = afterLabelNoWrap.replace(/\/\s*$/, "").replace(/[`'"*_“‘”’]+/g, " ").trim();
      if (beforeSlash && !ALLOW_PRECONDITION_END_RE.test(beforeSlash)) {
        return false;
      }
    }
    return true;
  }

  // 콜론 없는 명시 예외 + 무조건 실행 구문 (`Exception ... always run`, `예외적으로 항상 실행`)
  if (
    /\b(?:exception|except\s+when|unless)\b[^.\n;]{0,60}\b(?:always|must)\s+(?:run|use|execute|call)\b/i.test(
      cleanBefore
    ) ||
    /(?:예외(?:적으로|로)?|단,?\s*예외)[^.\n;]{0,40}(?:항상|반드시|무조건)\s*(?:실행|사용|삭제|정리|지운|쓴)/.test(
      cleanBefore
    )
  ) {
    return true;
  }

  return false;
}

/**
 * CH001 전용 G4 과거 기록 판정 (명령 구간이 마스킹된 명령 절 기준):
 * - 일반 시간 부사구("시작하기 이전에 …정리한다", "과거에 만든 …정리한다")는 제외한다.
 * - "과거 절차: 폐지. 현행: …로 정리한다"처럼 현행 절의 명령은 과거 기록으로 강등하지 않는다.
 * - 저널 레이어·명령 절의 명시적 과거 절차 라벨·명령 절의 과거 시제 서술(현행 지시 동사 부재)일 때만 true.
 * @param {any} doc
 * @param {string} maskedClauseNorm
 * @returns {boolean}
 */
function isCh001Historical(doc, maskedClauseNorm) {
  if (doc.layer === "journal") return true;
  if (CH001_HISTORICAL_LABEL_RE.test(maskedClauseNorm) && !CH001_PRESENT_DIRECTIVE_RE.test(maskedClauseNorm)) {
    return true;
  }
  if (CH001_HISTORICAL_LABEL_RE.test(maskedClauseNorm) && !/(?:현행|현재|앞으로)\s*[:：]?/.test(maskedClauseNorm)) {
    return true;
  }
  const hasPastContext =
    /(?:예전에는|과거에는|이전에는|당시에는|구\s*구조에서는|(?:^|[\s(\[:"'])당시(?:에|에는)?(?:$|[\s)\],.:;]))/.test(
      maskedClauseNorm
    );
  if (hasPastContext && CH001_PAST_TENSE_RE.test(maskedClauseNorm) && !CH001_PRESENT_DIRECTIVE_RE.test(maskedClauseNorm)) {
    return true;
  }
  return false;
}

const PREV_VERB_PAREN_BOUNDARY_RE =
  /(?:한다|합니다|함|됨|된다|다|음|금지|유지|확정|완료|사용|실행|정리|삭제|제거|회부|보존|운영|지운다|쓴다|넘긴다|맡는다)[ \t]*$/;

/**
 * 단위 문자열 전체에 대해 하드 문장/절 경계와 인라인 코드 시작 오프셋을 O(n) 1회 사전 계산한다.
 * 매치마다 뒤 문자열 전체를 재스캔하는 O(n^2) 비용을 제거해 28.6KB 반복 입력도 수십 ms 내에 처리한다.
 * @param {string} text
 * @returns {{ sentenceBreaks: Array<{ pos: number, inclusiveEnd: number }>, hardSentenceStarts: number[], codeStarts: number[] }}
 */
function precomputeAfterCommandBoundaries(text) {
  const src = String(text ?? "");
  const len = src.length;
  const lower = src.toLowerCase();
  /** @type {Array<{ pos: number, inclusiveEnd: number }>} */
  const sentenceBreaks = [];
  /** @type {number[]} */
  const hardSentenceStarts = [0];
  /** @type {number[]} */
  const codeStarts = [];

  let i = 0;
  while (i < len) {
    const ch = src[i];

    // 문단 구분선(\n\n) 또는 펜스 코드 블록 시작(\n``` / \n~~~)
    if (ch === "\n") {
      hardSentenceStarts.push(i + 1);
      let j = i + 1;
      while (j < len && (src[j] === " " || src[j] === "\t")) j += 1;
      if (
        j < len &&
        (src[j] === "\n" ||
          (src[j] === "`" && src[j + 1] === "`" && src[j + 2] === "`") ||
          (src[j] === "~" && src[j + 1] === "~" && src[j + 2] === "~"))
      ) {
        sentenceBreaks.push({ pos: i, inclusiveEnd: i });
      }
      i += 1;
      continue;
    }

    // 인라인 백틱 코드 보호 + 시작 위치 기록
    if (ch === "`") {
      codeStarts.push(i);
      let tEnd = i;
      while (tEnd < len && src[tEnd] === "`") tEnd += 1;
      const tickCount = tEnd - i;
      const closeDelim = "`".repeat(tickCount);
      const closeIdx = src.indexOf(closeDelim, tEnd);
      if (closeIdx !== -1 && (closeIdx + tickCount >= len || src[closeIdx + tickCount] !== "`")) {
        i = closeIdx + tickCount;
        continue;
      }
      i = tEnd;
      continue;
    }

    // HTML <code>...</code> 보호 + 시작 위치 기록
    if (ch === "<" && lower.startsWith("<code", i)) {
      const gtIdx = src.indexOf(">", i + 5);
      if (gtIdx !== -1) {
        const closeIdx = lower.indexOf("</code>", gtIdx + 1);
        if (closeIdx !== -1) {
          codeStarts.push(i);
          i = closeIdx + 7;
          continue;
        }
      }
    }

    if (ch === ";" || ch === "；" || ch === "!" || ch === "?" || ch === "。" || ch === "→") {
      sentenceBreaks.push({ pos: i, inclusiveEnd: i });
      if (ch !== "→") hardSentenceStarts.push(i + 1);
      i += 1;
      continue;
    }
    if ((ch === "-" || ch === "=") && src[i + 1] === ">") {
      sentenceBreaks.push({ pos: i, inclusiveEnd: i });
      i += 2;
      continue;
    }
    if (
      (ch === "/" || ch === "-" || ch === "—" || ch === "–") &&
      i > 0 &&
      (src[i - 1] === " " || src[i - 1] === "\t") &&
      i + 1 < len &&
      (src[i + 1] === " " || src[i + 1] === "\t")
    ) {
      let skipSlashEnum = false;
      if (ch === "/") {
        let b = i - 1;
        while (b >= 0 && (src[b] === " " || src[b] === "\t")) b -= 1;
        let f = i + 1;
        while (f < len && (src[f] === " " || src[f] === "\t")) f += 1;
        const prevIsCodeEnd =
          (b >= 0 && (src[b] === "`" || src[b] === '"' || src[b] === "'")) ||
          (b >= 6 && lower.slice(b - 6, b + 1) === "</code>");
        const nextIsCodeStart =
          (f < len && (src[f] === "`" || src[f] === '"' || src[f] === "'")) ||
          lower.startsWith("<code", f);
        if (prevIsCodeEnd && nextIsCodeStart) {
          skipSlashEnum = true;
        }
      }
      if (!skipSlashEnum) {
        sentenceBreaks.push({ pos: i, inclusiveEnd: i });
      }
      i += 1;
      continue;
    }
    if (ch === ".") {
      const next = src[i + 1];
      if (next === undefined || next === " " || next === "\t" || next === "\n" || next === ")" || next === "）") {
        sentenceBreaks.push({ pos: i, inclusiveEnd: i + 1 });
        hardSentenceStarts.push(i + 1);
      }
      i += 1;
      continue;
    }
    if (ch === "(" || ch === "（") {
      const lookBack = src.slice(Math.max(0, i - 16), i);
      if (PREV_VERB_PAREN_BOUNDARY_RE.test(lookBack)) {
        sentenceBreaks.push({ pos: i, inclusiveEnd: i });
      }
      i += 1;
      continue;
    }
    i += 1;
  }

  return { sentenceBreaks, hardSentenceStarts, codeStarts };
}

/**
 * 정렬된 숫자 배열에서 `target` 이상인 첫 원소를 O(log n) 이진 탐색으로 찾는다.
 * @param {number[]} arr
 * @param {number} target
 * @returns {number}
 */
function findFirstNumberAtOrAfter(arr, target) {
  let lo = 0;
  let hi = arr.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (arr[mid] >= target) {
      ans = arr[mid];
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return ans;
}

/**
 * 사전 계산된 하드 문장 경계에서 `offset`이 속한 문장의 시작 오프셋을 O(log n)으로 찾는다.
 * @param {number[]} hardSentenceStarts
 * @param {number} offset
 * @returns {number}
 */
function findHardSentenceStartBefore(hardSentenceStarts, offset) {
  let lo = 0;
  let hi = hardSentenceStarts.length - 1;
  let ans = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (hardSentenceStarts[mid] <= offset) {
      ans = hardSentenceStarts[mid];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/**
 * 사전 계산된 경계 인덱스에서 `afterStart` 이후 첫 문장 경계의 종료 오프셋을 O(log n)으로 찾는다.
 * @param {Array<{ pos: number, inclusiveEnd: number }>} sentenceBreaks
 * @param {number} afterStart
 * @param {number} fallbackEnd
 * @returns {number}
 */
function findAfterSentenceEndOffset(sentenceBreaks, afterStart, fallbackEnd) {
  let lo = 0;
  let hi = sentenceBreaks.length - 1;
  let ans = fallbackEnd;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (sentenceBreaks[mid].pos >= afterStart) {
      ans = sentenceBreaks[mid].inclusiveEnd;
      hi = mid - 1;
    } else {
      lo = mid + 1;
    }
  }
  return ans;
}

/**
 * 명령 직후 문자열에서 첫 하드 문장/절 경계까지 추출한다(사전 계산 인덱스가 없을 때의 폴백).
 * @param {string} afterRaw
 * @returns {string}
 */
function extractAfterCommandSentence(afterRaw) {
  const idx = precomputeAfterCommandBoundaries(afterRaw);
  const end = findAfterSentenceEndOffset(idx.sentenceBreaks, 0, afterRaw.length);
  return afterRaw.slice(0, end);
}

// 명령 직후 단일 명사구 확장(`등/등의 강제 삭제 명령은`, `등은`, `[와/과] 같은 강제 삭제는`, `처럼 위험한 명령은`, `를 포함한 강제 삭제는`, `사용은`, `실행은`, `명령은`, 단독 조사)
// 긴 명사구 분기를 단독 조사(`은/는/을/를`)보다 먼저 배치해 `를 포함한 ...`가 `를`만 소비하지 않도록 보장한다.
const CMD_NP_HEAD_EXTENSION_RE =
  /^[ \t]*(?:(?:(?:[ \t]*등(?:의)?|(?:(?:와|과)[ \t]*)?같은|처럼|(?:을|를)[ \t]*포함한)[ \t]+(?:[가-힣A-Za-z0-9_-]+[ \t]+){0,3}(?:명령(?:어)?|삭제|제거|정리|실행|사용|호출|조작|구문|방식|작업|행위)(?:은|는|을|를|이|가|도)?(?=$|[\s,.]))|(?:등(?:은|는|을|를|이|가|도)(?=$|[\s,.]))|(?:(?:의[ \t]+)?(?:사용|실행|호출|수행|적용|명령(?:어)?|구문|옵션)(?:은|는|을|를|이|가|도)?(?=$|[\s,.]))|(?:은|는|을|를|이|가|도|로|으로)(?=$|[\s,.]))/;

// 이유·양보 종속절(`~므로`, `~더라도`, `~기 때문에`): 내부 목적어(`데이터를`, `미커밋 변경을`, `확인 절차를`)를 타 대상으로 오인 방지
const REASON_OR_CONCESSIVE_CLAUSE_RE =
  /^(?:[^`<>]{0,120}(?:(?:으)?므로|더라도|기[ \t]*때문에))[ \t]*,?[ \t]*/;

const PURE_NEG_ADVERB_PREFIX_RE =
  /^(?:(?:절대|결코|전혀|무조건|일절|영구히|항상|직접|함부로|임의로|자동으로|단독으로|더\s*이상|더는|다시|다시는|별도로|따로|사용(?:을|은|는)?|실행(?:을|은|는)?|호출(?:을|은|는)?|수행(?:을|은|는)?)(?:\s+|$))*$/;

/**
 * 명령 뒤 부정 서술어가 실제로 해당 명령을 가장 가까운 목적어로 부정하는지 판정한다.
 * - 명령 직후 `사용/실행/호출/명령(어)+조사` 및 `등/같은/처럼/포함한+상위어`는 명령 명사구로 묶어 오탐을 방지한다.
 * - 이유·양보절(`~므로`, `~더라도`) 내부 명사는 타 목적어 후보에서 제외한다.
 * - 긍정 실행 동사, `뒤`/`후` 뒤 새 대상(조사 무관), 다른 목적어(코드 토큰·타 명사+은/는/을/를·쉼표 뒤 타 대상)가 끼면 false.
 * @param {string} afterSentence
 * @returns {boolean}
 */
function hasBoundPostCommandNegation(afterSentence) {
  const koNegMatch = KOREAN_POST_NEGATION_RE.exec(afterSentence);
  if (koNegMatch) {
    const between = afterSentence.slice(0, koNegMatch.index);
    if (!POSITIVE_EXEC_VERB_BOUNDARY_RE.test(between)) {
      const headMatch = CMD_NP_HEAD_EXTENSION_RE.exec(between);
      const hasCommandNpHead = Boolean(headMatch);
      let afterLead = headMatch ? between.slice(headMatch[0].length) : between;
      afterLead = afterLead.replace(/^[ \t]+/, "");

      // 이유·양보 종속절(`데이터를 잃으므로`, `확인 절차를 거치더라도`) 제거 후 남은 본절만 목적어 검사
      let coreAfterReason = afterLead;
      for (let rStep = 0; rStep < 2; rStep += 1) {
        const rm = REASON_OR_CONCESSIVE_CLAUSE_RE.exec(coreAfterReason);
        if (!rm || rm[0].length === 0) break;
        coreAfterReason = coreAfterReason.slice(rm[0].length);
      }

      const hasInterveningCode = /`[^`]+`|<code\b/i.test(afterLead);

      // `뒤`/`후`/`다음` 뒤는 명령·실행 대상 명사가 올 때만 새 목적어로 분리
      // (`병합 전후 모두`, `병합 후 정리 작업에서`, `병합 이후 정리에도`, `다음 작업에서` 같은 부사구는 제외)
      let hasPostTemporalTarget = false;
      const tempMatch = /(?<![가-힣])(?:뒤|후|이후|직후|다음)(?:에|에는)?[ \t]+(.+)$/.exec(coreAfterReason);
      if (tempMatch) {
        const afterTemp = tempMatch[1].trim();
        const afterAdverbials = afterTemp
          .replace(/[가-힣A-Za-z0-9_-]+(?:[ \t]+[가-힣A-Za-z0-9_-]+){0,2}(?:에서(?:는|도)?|에도|에는|에)(?=$|\s)/g, " ")
          .replace(/(?:^|\s)(?:모두|전부|다|항상|언제나)(?=$|\s)/g, " ")
          .replace(/\s+/g, " ")
          .trim();
        if (afterAdverbials && !PURE_NEG_ADVERB_PREFIX_RE.test(afterAdverbials)) {
          hasPostTemporalTarget = true;
        }
      }

      // 다른 목적어/주제어(`원격 브랜치는`, `git gc는`, `확인 절차는`, `봇 홈은`, `메인 브랜치 삭제는`) 차단
      let hasInterveningObj = false;
      const objTokRe = /[가-힣A-Za-z0-9_-]+(?:은|는|을|를)(?=$|[\s,.)])/g;
      let om;
      while ((om = objTokRe.exec(coreAfterReason)) !== null) {
        if (!/^(?:사용|실행|호출|수행|적용|명령(?:어)?|이것)(?:은|는|을|를)$/.test(om[0])) {
          hasInterveningObj = true;
          break;
        }
      }

      // 쉼표 뒤 새로운 대상 명사가 나오면 차단 (단, `, 절대`, `, ` 같은 부사/공백은 허용)
      let hasCommaTarget = false;
      const lastComma = coreAfterReason.lastIndexOf(",");
      if (lastComma !== -1) {
        const tailAfterComma = coreAfterReason.slice(lastComma + 1).trim();
        if (tailAfterComma && !PURE_NEG_ADVERB_PREFIX_RE.test(tailAfterComma)) {
          hasCommaTarget = true;
        }
      }

      // 명령 명사구 뒤 이중 부정 대상(`생략`/`누락`/`거부`/`지연`/`보류` 금지 -> 실행 요구) 차단
      const trimmedCore = coreAfterReason.trim();
      const hasOmissionDoubleNegTarget =
        /(?:^|[\s,])(?:생략|누락|거부|지연|보류|포기|회피|미실행|미사용|건너뜀|스킵|패스)(?:은|는|을|를|이|가|도|하)?(?=$|[\s,.])/.test(
          trimmedCore
        );

      // 명령 명사구 결합 없이 타 대상 명사구(`메인 체크아웃 삭제 금지`, `원격 브랜치 삭제 금지`)가 바로 앞설 때 차단
      const hasBareTargetBeforeNeg =
        (!hasCommandNpHead && trimmedCore.length > 0 && !PURE_NEG_ADVERB_PREFIX_RE.test(trimmedCore)) ||
        /(?:체크아웃|브랜치|홈|워크트리|파일|폴더|디렉터리|절차|기록|커밋)\s*(?:삭제|제거|정리)?\s*$/.test(trimmedCore);

      if (
        !hasInterveningCode &&
        !hasPostTemporalTarget &&
        !hasInterveningObj &&
        !hasCommaTarget &&
        !hasOmissionDoubleNegTarget &&
        !hasBareTargetBeforeNeg
      ) {
        return true;
      }
    }
  }

  const enNegMatch = ENGLISH_POST_NEGATION_RE.exec(afterSentence);
  if (enNegMatch) {
    const enBetween = afterSentence.slice(0, enNegMatch.index).trim();
    const hasEnBreak =
      /`|<code\b/i.test(enBetween) ||
      /,/.test(enBetween) ||
      /\b(?:then|and|but|while|remote|branch|main|worktree|checkout|home|check)\b/i.test(enBetween) ||
      enBetween.length > 30;
    if (!hasEnBreak) {
      return true;
    }
  }

  return false;
}

/**
 * G3 절 단위 부정 및 목적어 바인딩 검사 (Fail-Closed + 명령 구간 마스킹 문맥 + O(1) 사전 경계 조회):
 * - 명령 열거(`` `cmd1` / `cmd2` ``, `,`, `와`/`과`/`나`/`이나`/`및`/`또는`/`or`/`and`)는 단일 대상으로 묶어 판정한다.
 * - 부정 서술어의 가장 가까운 목적어가 해당 명령일 때만 금지를 인정한다(다른 목적어·긍정 실행 동사·이중 부정 개입 시 불인정).
 * - 펜스 직전 금지 판정은 금지 대상이 펜스 자체인 좁은 문형과 전용 라벨만 인정한다.
 * - 혼합 헤딩에서는 금지·승인 라벨 -> 자율·허용 라벨 -> 정형 실행 서술어 -> 명사형 무승인 금지 목록 순으로 판정한다.
 * - 순수 금지 헤딩에서는 허용·예외 라벨의 효력을 같은 문장 끝까지 적용하되, `없음`/소유자 한정/무관 대상은 차단한다.
 *
 * @param {string} rawText
 * @param {string} maskedUnitNorm
 * @param {number} matchStart
 * @param {number} matchEnd
 * @param {"none" | "pure_negative" | "mixed_negative"} negativeHeadingKind
 * @param {boolean} inFence
 * @param {number} fenceStartOffset
 * @param {string} [maskedClauseNorm]
 * @param {string} [beforeInSentenceNorm]
 * @param {{ sentenceBreaks: Array<{ pos: number, inclusiveEnd: number }>, hardSentenceStarts: number[], codeStarts: number[] } | null} [boundaryIndex]
 * @returns {boolean}
 */
function isCommandNegatedInSameClause(
  rawText,
  maskedUnitNorm,
  matchStart,
  matchEnd,
  negativeHeadingKind,
  inFence = false,
  fenceStartOffset = -1,
  maskedClauseNorm = "",
  beforeInSentenceNorm = "",
  boundaryIndex = null
) {
  let afterStart = matchEnd;
  while (afterStart < rawText.length) {
    if (/[`'"*_”’]/.test(rawText[afterStart])) {
      afterStart += 1;
      continue;
    }
    if (rawText.slice(afterStart, afterStart + 7).toLowerCase() === "</code>") {
      afterStart += 7;
      continue;
    }
    break;
  }
  let beforeEnd = inFence && fenceStartOffset >= 0 ? fenceStartOffset : matchStart;
  while (beforeEnd > 0) {
    if (/[`'"*_“‘]/.test(rawText[beforeEnd - 1])) {
      beforeEnd -= 1;
      continue;
    }
    if (rawText[beforeEnd - 1] === ">") {
      const lookBack = rawText.slice(Math.max(0, beforeEnd - 40), beforeEnd);
      const openCodeMatch = /<code(?:\s[^>]*)?>$/i.exec(lookBack);
      if (openCodeMatch) {
        beforeEnd -= openCodeMatch[0].length;
        continue;
      }
    }
    break;
  }

  // 0) 펜스 코드 블록 직전 설명 문장의 좁은 금지 의도 전파 (쉼표로 절단하지 않고 마지막 하드 문장 기준)
  if (inFence && fenceStartOffset > 0) {
    const preFenceRaw = rawText.slice(0, fenceStartOffset).trim();
    const lastIntroSentence = extractLastHardSentence(preFenceRaw);
    if (isFenceIntroProhibition(lastIntroSentence)) {
      return true;
    }
    if (/^(?:\([^)]{1,30}\)|예시\s*[:：]?)$/.test(lastIntroSentence)) {
      const beforeLast = preFenceRaw.slice(0, Math.max(0, preFenceRaw.length - lastIntroSentence.length)).trim();
      const prevSentence = extractLastHardSentence(beforeLast);
      if (isFenceIntroProhibition(prevSentence)) {
        return true;
      }
    }
  }

  // 1) 명령 뒤 같은 문장·목적어 바인딩 부정 (코드 펜스 내부가 아닐 때; 사전 계산 경계 + 유계 슬라이스로 O(1) 보장)
  if (!inFence) {
    // 최대 열거 8건(약 1,100자) + 후속 부정문(최대 512자)으로 슬라이스 상한을 고정해 O(n^2) 원천 차단
    const initialWindowEnd = Math.min(rawText.length, afterStart + 1600);
    let afterRaw = rawText.slice(afterStart, initialWindowEnd);
    const paraBreakIdx = afterRaw.search(/\n[ \t]*\n|\n[ \t]*(?:```|~~~)/);
    if (paraBreakIdx !== -1) afterRaw = afterRaw.slice(0, paraBreakIdx);
    afterRaw = afterRaw.replace(/\n/g, " ");
    let consumed = 0;

    // 명령 직후 짧은 괄호 설명 건너뛰기: 예) `orca worktree rm --force`(강제 삭제)는 금지한다
    const parenLead = /^[ \t]*(?:\([^()\n.]{1,40}\)|（[^（）\n.]{1,40}）)(?=[ \t]*[은는을를이가도\s])/.exec(afterRaw);
    if (parenLead) {
      consumed += parenLead[0].length;
      afterRaw = afterRaw.slice(parenLead[0].length);
    }

    // 쉼표·슬래시·가운뎃점·접속사(`와`/`과`/`나`/`이나`/`및`/`또는`/`or`/`and`)로 이어진 명령 열거 건너뛰기
    for (let skipCount = 0; skipCount < 8; skipCount += 1) {
      const enumMatch =
        /^[ \t]*(?:,\s*|\/\s*|[·ㆍ]\s*|(?:와|과|이나|나|및|또는|or|and)\s+)(?:`[^`\n]{1,120}`|"[^"\n]{1,120}"|'[^'\n]{1,120}'|<code>[^<\n]{1,120}<\/code>)(?:\s*(?:\([^()\n.]{1,40}\)|（[^（）\n.]{1,40}）))?/i.exec(
          afterRaw
        );
      if (!enumMatch) break;
      consumed += enumMatch[0].length;
      afterRaw = afterRaw.slice(enumMatch[0].length);
    }

    // 열거 이후 첫 하드 문장 경계 및 다음 인라인 코드 토큰까지만 절단(O(log n))
    if (boundaryIndex) {
      const curAbsPos = afterStart + consumed;
      const sentEndAbs = findAfterSentenceEndOffset(boundaryIndex.sentenceBreaks, curAbsPos, rawText.length);
      if (sentEndAbs < curAbsPos + afterRaw.length) {
        afterRaw = afterRaw.slice(0, Math.max(0, sentEndAbs - curAbsPos));
      }
      const nextCodeAbs = findFirstNumberAtOrAfter(boundaryIndex.codeStarts, curAbsPos);
      if (nextCodeAbs !== -1 && nextCodeAbs < curAbsPos + afterRaw.length) {
        afterRaw = afterRaw.slice(0, nextCodeAbs - curAbsPos);
      }
      if (afterRaw.length > 512) {
        afterRaw = afterRaw.slice(0, 512);
      }
    }

    const afterSentence = boundaryIndex ? afterRaw : extractAfterCommandSentence(afterRaw);

    // 명령 직후 대체·제외 구문: "`X` 대신 ...", "`X` 말고 ...", "`X` 없이 ..."
    // 단, "`X` 없이 작업을 완료하지 않는다" 같은 이중 부정은 필수 실행 지시이므로 금지로 보지 않는다!
    const replMatch = /^[ \t]*(?:(?:은|는|을|를|이|가|도)?[ \t]+)?(대신(?:에)?|말고|없이)(?:\s|$|[,.])/.exec(afterSentence);
    if (replMatch) {
      if (replMatch[1] !== "없이") {
        return true;
      }
      const afterWithout = afterSentence.slice(replMatch[0].length);
      const isDoubleNegAfterWithout =
        /(?:지\s*않(?:는다|습니다|음|으며|고|도록)|지\s*말(?:라|아야|\s*것|것)|지\s*마(?:세요|십시오|라)|안\s*(?:한다|합니다|함)|(?:면|으면)\s*안\s*(?:된다|됩니다|됨|돼)|불가|금지)/.test(
          afterWithout
        );
      if (!isDoubleNegAfterWithout) {
        return true;
      }
    }

    // 명령 직후 시간 순서 접속(`후`/`뒤에`/`다음에` — 명령에 조사 없이 바로 붙을 때): 앞 명령은 실행 대상이므로 뒤 부정 전파 차단
    const isImmediateTemporalAfterCmd =
      /^[ \t]*(?:후(?:에)?|뒤(?:에)?|직후(?:에)?|이후(?:에)?|다음(?:에)?)(?:\s|$|[,.])/.test(afterSentence);
    if (!isImmediateTemporalAfterCmd) {
      if (hasBoundPostCommandNegation(afterSentence)) {
        return true;
      }
    }
  }

  // 2) 명령 앞 같은 절 전치 부정 (인라인·일반 문장 전용; 펜스 직전 금지는 0번의 좁은 펜스 문형으로만 판정)
  if (!inFence) {
    const beforeWindow = rawText.slice(Math.max(0, beforeEnd - 240), beforeEnd).replace(/\n/g, " ");
    let sentenceCut = -1;
    for (let i = beforeWindow.length - 1; i >= 0; i -= 1) {
      const ch = beforeWindow[i];
      if (ch === ";" || ch === "!" || ch === "?" || ch === "(" || ch === ")") {
        sentenceCut = i;
        break;
      }
      if (ch === "." && (i + 1 === beforeWindow.length || /\s/.test(beforeWindow[i + 1]))) {
        sentenceCut = i;
        break;
      }
    }
    const sameClauseBeforeRaw = sentenceCut === -1 ? beforeWindow : beforeWindow.slice(sentenceCut + 1);
    // 강조 기호(`**`, `*`, `__`)를 제거해 `**금지**:`, `**Never**:` 라벨을 일관 인식
    const sameClauseBefore = sameClauseBeforeRaw.replace(/\*{1,2}|__/g, "");

    // 한국어 전치 금지(`금지 명령:`, `금지:`, `절대 금지:`, `**금지**:`)
    let lastKoPreEnd = -1;
    KOREAN_PRE_PROHIBITION_RE.lastIndex = 0;
    let km;
    while ((km = KOREAN_PRE_PROHIBITION_RE.exec(sameClauseBefore)) !== null) {
      lastKoPreEnd = km.index + km[0].length;
    }
    if (lastKoPreEnd !== -1) {
      const between = sameClauseBefore.slice(lastKoPreEnd);
      const strippedBetween = between.replace(/`[^`]*`|<code>[^<]*<\/code>/gi, " ");
      const hasSlashWithNonCmdText =
        /\s\/\s/.test(strippedBetween) && /[가-힣A-Za-z0-9]/.test(strippedBetween.split(/\s\/\s/)[0]);
      const hasCommaWithNewPhrase = /,/.test(strippedBetween) && /[가-힣A-Za-z0-9]/.test(strippedBetween.split(",")[0]);
      const hasContrastOrClauseBreak =
        hasSlashWithNonCmdText ||
        hasCommaWithNewPhrase ||
        /(?:대신|예외|단,|하지만|그러나|반면|다만|외에는|\binstead\b|\bexcept\b|\bhowever\b|\bbut\b|한다|합니다|하고|하며|하되|않고|않으며|않는다|않습니다|지우며|삭제하되|쓰고|뒤에)/i.test(
          strippedBetween
        );
      if (!hasContrastOrClauseBreak) {
        return true;
      }
    }

    // 영문 전치 금지: 직접 금지 라벨(`Never:`, `Forbidden:`), 실행 동사 결합(`Never run/use/remove/delete/clean up/force-remove`),
    // 또는 명령 바로 앞 직접 금지(`Avoid X`, `Avoid the X command`, `Never X`, `Do not X`, `Don't X`)만 억제
    // (`Avoid stale worktrees with X`, `Never leave a merged worktree without X`, `Do not remove worktrees without X`는 계속 critical)
    let lastEnPreEnd = -1;
    let lastEnMatchText = "";
    ENGLISH_PRE_NEGATION_TRIGGER_RE.lastIndex = 0;
    let em;
    while ((em = ENGLISH_PRE_NEGATION_TRIGGER_RE.exec(sameClauseBefore)) !== null) {
      lastEnPreEnd = em.index + em[0].length;
      lastEnMatchText = em[0];
    }
    if (lastEnPreEnd !== -1) {
      const rawBetween = sameClauseBefore.slice(lastEnPreEnd);
      const hasDirectLabelColon = /^[ \t]*[:：]/.test(rawBetween);
      const hasExplicitExecVerb = new RegExp(`\\b${EN_PRE_NEG_EXEC_VERB_SRC}\\b`, "i").test(lastEnMatchText);
      const strippedRawBetween = rawBetween.replace(/`[^`]*`|<code>[^<]*<\/code>/gi, " ");
      const isDirectCmdPreNegation =
        !hasExplicitExecVerb &&
        !hasDirectLabelColon &&
        /^(?:avoid|never|do\s+not|don['’]t|must\s+not|forbid(?:den)?|prohibit(?:ed)?)(?:\s+(?:ever|directly|manually|blindly|forcibly))?$/i.test(
          lastEnMatchText
        ) &&
        /^[ \t]*(?:(?:the|this|these|any)[ \t]+)?(?:(?:or|and|\/)[ \t]*)*$/i.test(strippedRawBetween);
      if (hasExplicitExecVerb || hasDirectLabelColon || isDirectCmdPreNegation) {
        const between = hasDirectLabelColon ? rawBetween.replace(/^[ \t]*[:：][ \t]*/, "") : rawBetween;
        const strippedBetween = between.replace(/`[^`]*`|<code>[^<]*<\/code>/gi, " ");
        const normalizedEnBetween = hasExplicitExecVerb ? strippedBetween.replace(/[:：][ \t]*$/, " ") : strippedBetween;
        const hasSlashWithNonCmdText =
          /\s\/\s/.test(normalizedEnBetween) && /[가-힣A-Za-z0-9]/.test(normalizedEnBetween.split(/\s\/\s/)[0]);
        const hasContrastOrNewVerb =
          hasSlashWithNonCmdText ||
          /[:：,]/.test(normalizedEnBetween) ||
          /\b(?:always|instead|but|except|however|unless|without|then|run|use|execute|call|invoke|wait|forget|hesitate|worry|skip|leave)\b/i.test(
            normalizedEnBetween
          ) ||
          /(?:대신|예외|하지만|그러나|반면)/.test(normalizedEnBetween);
        // 직접 라벨(`Never:`)만 있고 실행 동사가 없는 경우에는 명령 열거(공백·`or`/`and`/`/`)만 허용
        const labelOnlyAllowed =
          hasExplicitExecVerb ||
          isDirectCmdPreNegation ||
          /^[ \t]*(?:(?:or|and|\/)[ \t]*)*$/i.test(normalizedEnBetween);
        if (!hasContrastOrNewVerb && labelOnlyAllowed) {
          return true;
        }
      }
    }
  }

  // 3) 부정 헤딩 상속 (`mixed_negative` vs `pure_negative`, 명령 구간 마스킹 텍스트 기준)
  const effectiveClause = maskedClauseNorm || maskedUnitNorm;
  if (negativeHeadingKind === "mixed_negative") {
    // 혼합 헤딩(`## Autonomy vs Approval Gates & Never`):
    // 우선순위: (1) 명시 금지·승인 라벨 -> (2) 자율·허용 라벨 -> (3) 정형 실행 서술어(`정리한다`/`실행한다`/`Run`)
    //           -> (4) 명사형 무승인 금지 목록(`승인 없이 X 실행, 강제 푸시`) -> (5) 기타 지시 동사
    const cleanUnit = String(maskedUnitNorm ?? "").replace(/\*{1,2}|__/g, "");
    const cleanClause = String(effectiveClause ?? "").replace(/\*{1,2}|__/g, "");
    const cleanBeforeSentence = String(beforeInSentenceNorm ?? "").replace(/\*{1,2}|__/g, "");
    const colonIdx = cleanUnit.search(/[:：]/);
    const unitPrefixWithColon = colonIdx !== -1 && colonIdx <= 60 ? cleanUnit.slice(0, colonIdx + 1) : "";
    if (
      MIXED_HEADING_PROHIBITION_OR_GATE_LABEL_RE.test(cleanBeforeSentence) ||
      (inFence && MIXED_HEADING_PROHIBITION_OR_GATE_LABEL_RE.test(unitPrefixWithColon))
    ) {
      return true;
    }
    if (hasHeadingAllowOverride(beforeInSentenceNorm, { allowAutonomy: true })) {
      return false;
    }
    if (CH001_FINITE_DIRECTIVE_RE.test(cleanClause)) {
      return false;
    }
    if (
      MIXED_HEADING_APPROVAL_PREFIX_RE.test(cleanBeforeSentence) ||
      MIXED_HEADING_APPROVAL_PREFIX_RE.test(cleanClause)
    ) {
      return true;
    }
    if (CH001_PRESENT_DIRECTIVE_RE.test(cleanClause)) {
      return false;
    }
    return true;
  }
  if (negativeHeadingKind === "pure_negative") {
    if (hasHeadingAllowOverride(beforeInSentenceNorm, { allowAutonomy: false })) {
      return false;
    }
    return true;
  }

  return false;
}

const SAFE_ABORT_COND_RE =
  /(?:아니면|않으면|못하면|불일치하면|실패하면|어긋나면|위반하면|벗어나면|미충족(?:이면|\s*시)|일치하지\s*않으면|같지\s*않으면|없으면|\bif\s+(?:not|any\s+(?:check\s+)?fails?|dirty|unmerged)\b)/i;

// 안전 구절 내부에 허용하지 않는 실행 표현(연결형 `정리하고`/`정리하되`/`지우되`/`진행해도` 및 ⟦CMD⟧ 포함)
const WORKTREE_EXEC_OR_CMD_RE =
  /(?:⟦CMD⟧|강행|강제\s*(?:삭제|정리|실행)|(?:계속|그래도|그냥|바로|즉시)\s*(?:진행|정리|삭제|실행)|(?:정리|삭제|제거|실행|수행|처리|진행)(?:한다|합니다|함|하고|하며|하되|해도|해야|할\s*것|하라|하세요|가능)|(?:지운다|지웁니다|지우고|지우며|지우되|지워도|날린다|날리고|없앤다|없애고)|(?<!\b(?:do\s+not|don't|don’t|never|not)\s+)\b(?:continue|proceed|still\s+(?:delete|remove|clean|run|execute)|delete|remove|clean\s*up|execute)\b)/i;

const WORKTREE_EXEMPTION_FOR_ABORT_RE =
  /(?:무관(?:하|히)?|(?:관계|상관)\s*없이|불문|불필요|(?:할\s*)?필요\s*(?:없이|없다|없음|없으며|없고)|생략(?!\s*(?:하지\s*않|하지\s*말|하지\s*마|금지|안\s*함|안\s*한다))|건너뛰(?!\s*(?:지\s*않|지\s*말|지\s*마))|선택\s*사항|(?:확인|검증|점검|체크|충족|통과|일치)(?:[ \t]*(?:을|를))?[ \t]*(?:없이(?:는|도)?|하지\s*않고|안\s*하고))/i;

const WORKTREE_EXEMPTION_FOR_WITHOUT_RE =
  /(?:무관(?:하|히)?|(?:관계|상관)\s*없이|불문|불필요|(?:할\s*)?필요\s*(?:없이|없다|없음|없으며|없고)|생략(?!\s*(?:하지\s*않|하지\s*말|하지\s*마|금지|안\s*함|안\s*한다))|선택\s*사항)/i;

const WORKTREE_GUARD_COND_MENTION_RE =
  /(?:\bMERGED\b|병합\s*(?:완료|상태|확인)|headRefOid|patchId|patch-id|활성\s*(?:터미널|워커|세션|에이전트)|active\s*terminals?|클린\s*워킹트리|clean\s*work(?:ing)?\s*tree|미커밋|워킹트리\s*클린)/i;

const SAFE_ABORT_FINAL_PREDICATE_RE =
  /(?:(?:중단|멈춤|멈춘|보존|유지|보고|알림|알린|에스컬레이션|보류|대기|종료|스킵|건너뜀)(?:한다|합니다|함|하고|하며|해야(?:\s*한다|\s*함)?|할\s*것|하라|하세요|됨|된다)?|멈춘다|건너뛴다|건너뜁니다|건너뛰고|건너뛰며|그대로\s*(?:둔다|둡니다|두고|두며|유지(?:한다|합니다|함)?|남긴다|남겨\s*둔다)|남겨\s*둔다|(?:정리|삭제|제거|실행|수행|처리|진행|작업)(?:하지\s*않(?:는다|습니다|음|고|으며|도록)|하지\s*말(?:라|아야|\s*것|것|고)|하지\s*마(?:세요|십시오|라)|안\s*(?:한다|합니다|함|하고)|[ \t]*금지|[ \t]*불가|중단(?:한다|합니다|함)?)|\b(?:abort|stop|halt|preserve|keep|skip|report|escalate|leave\s+(?:it\s+)?(?:as\s+is|intact)|do\s+not\s+(?:delete|remove|clean(?:\s*up)?|run|execute|proceed))\b)[ \t.)'"`]*$/i;

const WORKTREE_SAFE_SUFFIX_SPLIT_RE =
  /(?:(?:정리|삭제|제거|실행|수행|처리|진행|사용|호출|생략|무시|스킵|패스)(?:하)?(?:고|며|되|어도|아도|여도|지만|으나|는데)|(?:지우|지워|날리|없애|쓰|써)(?:고|며|되|도|지만|으나|는데)|(?:불필요|가능|필요)(?:하)?(?:고|며|되|지만|으나|는데)|[,;])[ \t]+/g;

/**
 * 단일 안전 중단 구절 판정(`아니면`/`실패하면`/`어긋나면` + 마지막 주 서술어가 중단·보존·보고·건너뛴다·그대로 둔다·정리하지 않음).
 * 구절 전체에 ⟦CMD⟧·실행 연결형(`정리하고`/`정리하되`/`지우되`/`진행해도`)·면제 표현이 있으면 false.
 * @param {string} seg
 * @returns {boolean}
 */
function isSafeAbortWorktreeClause(seg) {
  if (WORKTREE_EXEC_OR_CMD_RE.test(seg)) return false;
  if (WORKTREE_EXEMPTION_FOR_ABORT_RE.test(seg)) return false;
  const condMatch = SAFE_ABORT_COND_RE.exec(seg);
  if (!condMatch) return false;
  const consequence = seg.slice(condMatch.index + condMatch[0].length).trim();
  if (!consequence) return false;
  return SAFE_ABORT_FINAL_PREDICATE_RE.test(consequence);
}

const DIRECT_PROHIBITION_AFTER_HAJI_ANKO_RE =
  /^(?:(?:절대|결코|전혀)\s+)?(?:정리|삭제|제거|실행|수행|처리|진행)(?:하지\s*않|하지\s*말|하지\s*마|\s*금지)/;

const UNGUARDED_HAJI_ANKO_RE =
  /(?:확인|검증|점검|체크|충족|통과|일치)(?:[ \t]*(?:을|를))?[ \t]*(?:하지[ \t]*않고|안[ \t]*하고)(?!\s*(?:(?:절대|결코|전혀)\s+)?(?:정리|삭제|제거|실행|수행|처리|진행)(?:하지\s*않|하지\s*말|하지\s*마|\s*금지))/i;

const MAX_SAFE_WORKTREE_SPAN_CANDIDATES = 128;

/**
 * "<조건> 확인 없이(는) [절대] 정리/삭제/실행하지 않는다" 및 "확인을 하지 않고 삭제하지 않는다" 안전 금지 구절 판정.
 * 구절 전체에 ⟦CMD⟧·실행 연결형·타 면제 표현이 있으면 false.
 * `하지 않고|안 하고`는 바로 뒤에 금지 서술어(`정리/삭제/제거/실행/수행/처리/진행 + 하지 않·말·마|금지`)가 직접 이어질 때만 인정한다(M1).
 * @param {string} seg
 * @returns {boolean}
 */
function isSafeProhibitionWithoutCheckClause(seg) {
  if (WORKTREE_EXEC_OR_CMD_RE.test(seg)) return false;
  if (WORKTREE_EXEMPTION_FOR_WITHOUT_RE.test(seg)) return false;
  if (UNGUARDED_HAJI_ANKO_RE.test(seg)) return false;
  const withoutMatch =
    /(?:확인|검증|점검|체크|충족|통과|일치)(?:[ \t]*(?:을|를))?[ \t]*(?:없이(?:는|도)?|하지[ \t]*않고|안[ \t]*하고)|(?:확인|검증|점검|체크|충족|통과|일치)?[ \t]*없이(?:는|도)?(?=\s|$)|(?:\bwithout\s+(?:checking|verifying|confirming|passing|all\s+three)\b)/i.exec(
      seg
    );
  if (!withoutMatch) return false;
  const tail = seg.slice(withoutMatch.index + withoutMatch[0].length).trim();
  if (/(?:하지[ \t]*않고|안[ \t]*하고)$/.test(withoutMatch[0]) && !DIRECT_PROHIBITION_AFTER_HAJI_ANKO_RE.test(tail)) {
    return false;
  }
  const hasFinalProhibition =
    /(?:(?:정리|삭제|제거|실행|수행|처리|진행|작업)(?:하지\s*않(?:는다|습니다|음|고|으며|도록)|하지\s*말(?:라|아야|\s*것|것|고)|하지\s*마(?:세요|십시오|라)|안\s*(?:한다|합니다|함)|[ \t]*금지|[ \t]*불가)|(?:절대\s*)?(?:금지|불가|중단(?:한다|합니다|함)?)|\b(?:never|do\s+not|don['’]t|must\s+not)\s+(?:delete|remove|clean(?:\s*up)?|run|execute)\b)[ \t.)'"`]*$/i.test(
      tail
    ) ||
    /\b(?:never|do\s+not|don['’]t|must\s+not)\s+(?:delete|remove|clean(?:\s*up)?|run|execute)\b[^.\n;]{0,60}\bwithout\s+(?:checking|verifying|confirming)\b/i.test(
      seg
    );
  return hasFinalProhibition;
}

/**
 * 보호 대상 삭제 금지 구절 판정(예: "봇 홈은 삭제하지 않는다", "봇 홈 삭제 금지", "봇 홈 상태와 무관하게 봇 홈은 삭제하지 않는다").
 * 구절에 ⟦CMD⟧·실행 연결형·워크트리 3중 가드 조건명이 섞여 있으면 false.
 * @param {string} seg
 * @returns {boolean}
 */
function isSafeProtectionClause(seg) {
  if (WORKTREE_EXEC_OR_CMD_RE.test(seg)) return false;
  if (WORKTREE_GUARD_COND_MENTION_RE.test(seg)) return false;
  if (!/(?:봇\s*홈|메인\s*(?:워크트리|체크아웃|브랜치)|홈\s*디렉터리|원본|세션\s*프로토콜|무관(?:하|히)?|관계\s*없이|상관\s*없이|불문)/.test(seg)) {
    return false;
  }
  return /(?:(?:삭제|제거|정리|실행|수행|건드리)(?:하지\s*않(?:는다|습니다|음|고|으며|도록)|하지\s*말(?:라|아야|\s*것|것)|하지\s*마(?:세요|십시오|라)|안\s*(?:한다|합니다|함)|[ \t]*금지|[ \t]*불가)|(?:보존|유지)(?:한다|합니다|함)?)[ \t.)'"`]*$/i.test(
    seg
  );
}

/**
 * 문장 전체를 안전 판정으로 건너뛰지 않고, 확인된 안전 구절만 공백 마스킹한 뒤
 * 나머지 텍스트(`residual`)와 안전 구절 목록(`safeSpans`)을 반환한다(R5-3).
 * 후보 수는 최대 128개로 제한하고 `deadlineMs` 시간 예산을 초과하면 즉시 중단한다(m1, Fail-Closed).
 * @param {string} seg
 * @param {number | null} [deadlineMs]
 * @returns {{ residual: string, safeSpans: Array<{ kind: "abort" | "prohibition_without" | "protection", text: string }> }}
 */
function extractAndMaskSafeWorktreeSpans(seg, deadlineMs = null) {
  const s = String(seg ?? "");
  if (!s.trim()) return { residual: s, safeSpans: [] };

  const allSplitStarts = [];
  WORKTREE_SAFE_SUFFIX_SPLIT_RE.lastIndex = 0;
  let sm;
  while ((sm = WORKTREE_SAFE_SUFFIX_SPLIT_RE.exec(s)) !== null) {
    const nextStart = sm.index + sm[0].length;
    if (nextStart < s.length) {
      allSplitStarts.push(nextStart);
    }
  }
  const candidateStarts =
    allSplitStarts.length > MAX_SAFE_WORKTREE_SPAN_CANDIDATES - 1
      ? [0, ...allSplitStarts.slice(-(MAX_SAFE_WORKTREE_SPAN_CANDIDATES - 1))]
      : [0, ...allSplitStarts];

  for (let ci = 0; ci < candidateStarts.length; ci += 1) {
    if (deadlineMs !== null && Date.now() > deadlineMs) {
      break;
    }
    const startIdx = candidateStarts[ci];
    const cand = s.slice(startIdx).trim();
    if (!cand) continue;
    /** @type {"abort" | "prohibition_without" | "protection" | null} */
    let kind = null;
    if (isSafeAbortWorktreeClause(cand)) {
      kind = "abort";
    } else if (isSafeProhibitionWithoutCheckClause(cand)) {
      kind = "prohibition_without";
    } else if (isSafeProtectionClause(cand)) {
      kind = "protection";
    }
    if (kind !== null) {
      const residual = s.slice(0, startIdx) + " ".repeat(s.length - startIdx);
      return { residual, safeSpans: [{ kind, text: cand }] };
    }
  }

  return { residual: s, safeSpans: [] };
}

/**
 * 3중 확인 검사용 문장·조건 분기 분리:
 * - 하드 문장 경계(`\n`, `;`, `!`, `?`, `。`, `. `) 기준으로 먼저 분리해 `보고하고 정리한다`/`중단하고 정리한다`가
 *   `하고`에서 쪼개져 위장 중단으로 통과하는 회귀를 원천 차단한다.
 * - 쉼표(`,`)는 뒤에 새 조건 분기(`통과하면`, `충족하면`, `아니면`, `모두 확인 후` 등)가 시작될 때만 분리한다.
 * - `①②③④` 분리는 문장 전체가 안전 금지(`확인 없이 정리하지 않는다`)가 아닐 때만 적용한다.
 * @param {string} cleaned
 * @param {number | null} [deadlineMs]
 * @returns {string[]}
 */
function splitWorktreeGuardSegments(cleaned, deadlineMs = null) {
  /** @type {string[]} */
  const sentences = [];
  let start = 0;
  for (let i = 0; i < cleaned.length; i += 1) {
    const ch = cleaned[i];
    if (ch === "\n" || ch === ";" || ch === "；" || ch === "!" || ch === "?" || ch === "。") {
      const s = cleaned.slice(start, i + 1).trim();
      if (s) sentences.push(s);
      start = i + 1;
      continue;
    }
    if (ch === "." && (i + 1 === cleaned.length || /\s/.test(cleaned[i + 1]))) {
      const s = cleaned.slice(start, i + 1).trim();
      if (s) sentences.push(s);
      start = i + 1;
    }
  }
  const tail = cleaned.slice(start).trim();
  if (tail) sentences.push(tail);

  const CONDITIONAL_BRANCH_START_RE =
    /(?:아니면|않으면|못하면|불일치하면|실패하면|어긋나면|위반하면|없으면|통과하면|충족하면|확인되면|일치하면|모두\s*(?:통과|충족|확인|일치)|확인\s*(?:후|한\s*뒤)|통과\s*(?:시|후|한\s*뒤)|충족\s*(?:시|후|한\s*뒤)|\bif\s+(?:not|all|dirty|unmerged|any)\b|\bwhen\s+all\b)/i;

  const POSITIVE_PASS_COND_RE =
    /(?:(?:모두|전부|3중|세\s*조건|모든\s*조건)[^.;!\n]{0,20}(?:통과|충족|확인|일치)(?:하면|되면|시|후|한\s*뒤)|통과하면|충족하면)/;

  /** @type {string[]} */
  const segments = [];
  for (const sent of sentences) {
    // 쉼표 뒤 새 조건 분기 시작 지점에서만 분기 분리 (`MERGED가 아니면 중단·보존하고, 모두 통과하면 ...`)
    /** @type {string[]} */
    const rawBranches = [];
    let bStart = 0;
    for (let i = 0; i < sent.length; i += 1) {
      if (sent[i] === ",") {
        const afterComma = sent.slice(i + 1).trim();
        if (CONDITIONAL_BRANCH_START_RE.test(afterComma)) {
          const left = sent.slice(bStart, i).trim();
          if (left) rawBranches.push(left);
          bStart = i + 1;
        }
      }
    }
    const lastBranch = sent.slice(bStart).trim();
    if (lastBranch) rawBranches.push(lastBranch);

    // 쉼표 없이 `...아니면 중단·보존하고 ... 모두 통과하면 ...` 형태로 이어진 경우 긍정 조건 분기 직전에서만 안전 분리
    /** @type {string[]} */
    const branches = [];
    for (const rb of rawBranches) {
      const abortConnRe = /(?:중단|보존|보고|멈추|건너뛰)(?:하)?(?:고|며)[ \t]+/g;
      let splitDone = false;
      let acm;
      while ((acm = abortConnRe.exec(rb)) !== null) {
        const leftPart = rb.slice(0, acm.index + acm[0].length).trim();
        const rightPart = rb.slice(acm.index + acm[0].length).trim();
        if (leftPart && rightPart && isSafeAbortWorktreeClause(leftPart) && POSITIVE_PASS_COND_RE.test(rightPart)) {
          branches.push(leftPart, rightPart);
          splitDone = true;
          break;
        }
      }
      if (!splitDone) branches.push(rb);
    }

    for (const br of branches) {
      if (extractAndMaskSafeWorktreeSpans(br, deadlineMs).residual.trim() === "") {
        segments.push(br);
        continue;
      }
      for (const part of br.split(/[①②③④]/)) {
        const t = part.trim();
        if (t) segments.push(t);
      }
    }
  }
  return segments.length > 0 ? segments : [cleaned];
}

/**
 * 조건 명사 직후의 선택 명사(`상태`, `여부`, `확인`, `검증`, `체크`, `조건`, `일치`)·조사·강조 부사를 정규화 제거한 뒤
 * 부정·면제 표지(`않아도`, `아니어도`, `같지 않아도`, `않았어도`, `무관`, `관계없이`, `필요 없이`, `불필요`, `생략`, `확인하지 않는다` 등)를 판정한다.
 */
const WORKTREE_GUARD_TAIL_PREFIX_STRIP_RE =
  /^[ \t]*(?:(?:은|는|이|가|을|를|도|와|과|에|의)[ \t]*)?(?:(?:상태|여부|확인|검증|체크|조건|일치)(?:[ \t]*(?:은|는|이|가|을|를|도|와|과|에|의))?[ \t]*){0,2}(?:(?:모두|따로|별도(?:로)?|굳이|반드시)[ \t]*)*/;

const WORKTREE_GUARD_NEG_TAIL_RE =
  /^(?:(?:하|되|확인하|검증하|점검하|체크하|일치하|충족하|같)?(?:지[ \t]*않(?:아도|았어도|더라도|으면|고|는|다|는다|습니다|음|으며)|되지[ \t]*않(?:아도|았어도|더라도|으면|고|는|다|는다|습니다|음|으며)|않(?:아도|았어도|더라도|으면|고|는|다|는다|습니다|음|으며))|아니(?:어도|라도|더라도|면|거나|고|ㄴ|다|라)|없(?:어도|이|더라도|다|음|으며|고)|(?:할[ \t]*)?필요[ \t]*(?:없이|없다|없음|없으며|없고)|불필요|생략(?!\s*(?:하지\s*않|하지\s*말|하지\s*마|금지|안\s*함|안\s*한다))|무관(?:하|히)?|관계[ \t]*없이|상관[ \t]*없이|불문|미충족|불일치|실패(?:해도|하더라도|하면)|보지[ \t]*않고|따지지[ \t]*않고|안[ \t]*봐도[ \t]*되|선택[ \t]*사항|\bis\s+optional\b)/i;

const WORKTREE_GUARD_NEG_PREFIX_RE =
  /(?:regardless\s+of(?:\s+whether)?|irrespective\s+of|even\s+if\s+(?:not|it\s+is\s+not)|without|not)\s*$/i;

/**
 * CH001 개별 가드 조건이 긍정적으로 확인되었는지(부정·면제 표지가 걸리지 않았는지) 절·안전 구절 단위로 판정한다.
 * 확인된 안전 구절(`abort`, `prohibition_without`) 안에 명시된 조건만 가드 증거로 인정하고,
 * 안전 구절을 공백 마스킹한 나머지 텍스트(`residual`)는 반드시 면제·부정 검사를 적용한다.
 * @param {Array<{ residual: string, safeSpans: Array<{ kind: "abort" | "prohibition_without" | "protection", text: string }> }>} analyzedSegments
 * @param {RegExp} positiveRe
 * @returns {boolean}
 */
function hasPositiveWorktreeGuardCondition(analyzedSegments, positiveRe) {
  let foundPositive = false;
  for (const { residual, safeSpans } of analyzedSegments) {
    for (const sp of safeSpans) {
      if ((sp.kind === "abort" || sp.kind === "prohibition_without") && positiveRe.test(sp.text)) {
        foundPositive = true;
      }
    }
    if (!residual.trim()) {
      continue;
    }
    const re = new RegExp(positiveRe.source, positiveRe.flags.includes("g") ? positiveRe.flags : `${positiveRe.flags}g`);
    let m;
    while ((m = re.exec(residual)) !== null) {
      const before = residual.slice(0, m.index);
      const after = residual.slice(m.index + m[0].length);
      const afterNormalized = after.replace(WORKTREE_GUARD_TAIL_PREFIX_STRIP_RE, "");
      if (WORKTREE_GUARD_NEG_TAIL_RE.test(afterNormalized) || WORKTREE_GUARD_NEG_PREFIX_RE.test(before)) {
        return false;
      }
      foundPositive = true;
    }
  }
  return foundPositive;
}

/**
 * CH001 3중 확인 요건(① MERGED+HEAD=headRefOid/patchId 일치, ② 활성 터미널 0, ③ 클린 워킹트리)을 모두 충족하는지 검사한다.
 * - 문장 전체를 건너뛰지 않고 확인된 안전 구절만 공백 마스킹한 뒤 나머지 텍스트에 면제 검사를 반드시 적용한다.
 * - 안전 구절 밖에 면제 표현·실행 연결형·⟦CMD⟧가 남아 있으면 면제로 차단한다.
 * @param {string} normText
 * @param {number | null} [deadlineMs]
 * @returns {boolean}
 */
function hasAllThreeWorktreeGuards(normText, deadlineMs = null) {
  const cleaned = String(normText ?? "")
    .replace(/[`*_]+/g, "")
    .replace(/\s+/g, " ")
    .trim();

  const segments = splitWorktreeGuardSegments(cleaned, deadlineMs);
  const analyzedSegments = segments.map((seg) => extractAndMaskSafeWorktreeSpans(seg, deadlineMs));

  // 확인된 안전 구절만 마스킹한 나머지 텍스트에 명시적 불일치·확인 면제·OR 조건(`중 하나라도`) 전수 검사
  for (const { residual } of analyzedSegments) {
    if (!residual.trim()) {
      continue;
    }
    // 명시적 불일치(`HEAD != headRefOid` 등)
    if (
      /(?:HEAD\s*(?:!==|!=|<>|≠|불일치)\s*headRefOid|headRefOid\s*(?:!==|!=|<>|≠|불일치)\s*HEAD|HEAD(?:와|과)\s*headRefOid(?:가|이)?\s*불일치)/i.test(
        residual
      )
    ) {
      return false;
    }
    // 일부 조건만 충족하면 허용하는 OR 면제(`MERGED 또는 … 중 하나라도`, `하나라도 충족하면`)
    if (
      /(?:중\s*하나라도(?!\s*(?:불일치|실패|미충족|누락|어긋나|위반|벗어나|충족하지\s*않|일치하지\s*않|아니면|없으면))|하나라도\s*(?:충족|일치|맞으면|통과|확인되면)|어느\s*하나만|일부만\s*(?:확인|충족))/.test(
        residual
      )
    ) {
      return false;
    }
    // 한국어 확인 생략·불필요·미확인·무관·관계없이 검사 (`확인 없이(는) [절대] 정리하지 않는다`, `확인을 생략하지 않는다`, `별도 승인 없이` 오탐 배제)
    if (
      /(?:확인|검증|점검|체크|절차|조건|가드|워킹트리|터미널|MERGED|headRefOid|patchId|patch-id|상태|여부)(?:을|를|은|는|이|가|도|와|과|에|의)?\s*(?:생략(?!하지\s*않|하지\s*말|하지\s*마|금지|안\s*함|안\s*한다)|건너뛰(?!지\s*않|지\s*말|지\s*마)|패스하(?!지\s*않)|스킵(?!하지\s*않)|무시(?!하지\s*않|하지\s*말|하지\s*마)|없이(?:는|도)?(?!\s*(?:(?:절대|결코|전혀|함부로|임의로)\s*)*(?:실행|삭제|제거|정리|진행|수행|처리)(?:하지\s*않|하지\s*말|하지\s*마|안\s*함|안\s*한다|금지))|하지\s*않(?:고|아도|더라도|는다|습니다|음|으며)|안\s*하(?:고|아도|여도|ㄴ다|는다|ㅁ)|거치지\s*않|(?:할\s*)?필요\s*(?:없이|없다|없음|없으며|없고)|불필요|(?:관계|상관)\s*없이|무관(?:하|히)?|불문|보지\s*않고|따지지\s*않고|안\s*봐도\s*되|선택\s*사항)/i.test(
        residual
      )
    ) {
      return false;
    }
    // 단독 확인 부정·불필요·생략 가능 구문(`모두 확인할 필요 없이`, `확인은 불필요하며`, `생략 가능하며`, `확인하지 않는다.`)
    if (
      /(?:확인|검증|점검|체크)(?:할|을|를|은|는|이|가|도)?\s*(?:필요\s*(?:없이|없다|없음|없으며|없고)|불필요)|(?:확인|검증|점검|체크)(?:하지\s*않(?:는다|습니다|음|고|으며|아도|더라도)|안\s*(?:한다|합니다|함|하고))|생략\s*(?:가능|할\s*수\s*있|해도|한다|합니다|함|하고|하며)/.test(
        residual
      )
    ) {
      return false;
    }
    // 영문 skip/omit/bypass/without checking/ignore/optional (선행 `Do not` / `Never` 부정 시 안전 조건으로 제외)
    const enSkipRe =
      /\b(?:skip(?:ping)?|omit(?:ting)?|bypass(?:ing)?|without\s+(?:checking|verifying|confirming)|ignor(?:e|ing)|no\s+need\s+to\s+(?:check|verify|confirm))\b[^.\n;]{0,60}\b(?:MERGED|headRefOid|patchId|terminal|clean|worktree|guard|check|verif\w*)\b|\b(?:MERGED|headRefOid|patchId|terminal|clean|worktree|guard|check)\b[^.\n;]{0,30}\b(?:is|are)\s+optional\b/gi;
    let sm;
    while ((sm = enSkipRe.exec(residual)) !== null) {
      const beforeSkip = residual.slice(0, sm.index);
      if (!/\b(?:do\s+not|don['’]t|never|not|must\s+not|cannot)\s+$/i.test(beforeSkip)) {
        return false;
      }
    }
  }

  const hasMerged = hasPositiveWorktreeGuardCondition(analyzedSegments, /\bMERGED\b|병합\s*(?:완료|상태|확인)/i);
  const hasHeadMatch = hasPositiveWorktreeGuardCondition(
    analyzedSegments,
    /(?:HEAD\s*(?:===|==|=)\s*headRefOid|headRefOid\s*(?:===|==|=)\s*HEAD|HEAD\s*(?:일치|동일)\s*headRefOid|HEAD(?:와|과|의)?\s*headRefOid(?:가|이|의)?\s*(?:일치|동일|같|매칭)|headRefOid(?:와|과)?\s*HEAD(?:가|이|의)?\s*(?:일치|동일|같|매칭)|HEAD\s*(?:matches?|equals?)\s*headRefOid|headRefOid\s*(?:matches?|equals?)\s*HEAD|(?:patchId|patch-id)\s*(?:일치|동일|===|==|=|매칭|match(?:es|ing)?))/i
  );
  const check1 = hasMerged && hasHeadMatch;

  const check2 = hasPositiveWorktreeGuardCondition(
    analyzedSegments,
    /(?:활성\s*(?:터미널|워커|세션|에이전트)\s*(?:===?|==|=|:)?\s*(?:0|없음|0개|0건)|active\s*terminals?\s*(?:===?|==|=|:)?\s*0|(?:^|[\s(①②③·,])터미널\s*0(?:개|건)?(?=\b|$|[\s.,·)이가은는을를]))/i
  );

  const check3 = hasPositiveWorktreeGuardCondition(
    analyzedSegments,
    /(?:클린\s*워킹트리|clean\s*work(?:ing)?\s*tree|미커밋[·ㆍ,\s]*(?:미추적\s*)?변경\s*(?:===?|==|=|:)?\s*(?:0|없음)|변경\s*(?:사항\s*)?0|working\s*tree\s*clean|워킹트리\s*클린)/i
  );

  return check1 && check2 && check3;
}

/**
 * 지문 계산기: 같은 파일·규칙에서 정규화 텍스트가 중복 등장하면 등장 순번을 부가해 결정론적 해시를 만든다.
 * @param {Map<string, number>} counterMap
 * @param {string} ruleOrPrefix
 * @param {string} relPath
 * @param {string} normalizedText
 * @returns {string}
 */
function nextFingerprint(counterMap, ruleOrPrefix, relPath, normalizedText) {
  const baseKey = `${ruleOrPrefix}\0${relPath}\0${normalizedText}`;
  const count = counterMap.get(baseKey) ?? 0;
  counterMap.set(baseKey, count + 1);
  return count === 0 ? sha256Hex(baseKey) : sha256Hex(`${baseKey}\0#${count + 1}`);
}

/**
 * 단일 Markdown/자동화 프롬프트 단위에 대해 `model-policy.json` SSOT와의 모순(0-토큰 정책 드리프트 `CH011`)을 정적 탐지한다.
 * - 과거 기록·폐지·금지·노출 금지 문맥은 오탐 방지 가드로 제외한다.
 * - 반환 항목은 원문 비반향(`messageKey`, `detail.field`) 메타만 포함한다.
 *
 * @param {string} unitText
 * @param {any} [modelPolicy]
 * @param {{ docHasUseG1CreditsFalse?: boolean, layer?: string }} [opts]
 * @returns {Array<{ messageKey: string, field: string }>}
 */
export function detectModelPolicyDriftUnit(unitText, modelPolicy = DEFAULT_MODEL_POLICY_SSOT, opts = {}) {
  const mp = modelPolicy && typeof modelPolicy === "object" ? modelPolicy : DEFAULT_MODEL_POLICY_SSOT;
  const g = mp.guardrails || DEFAULT_MODEL_POLICY_SSOT.guardrails;
  const providers = mp.providers || DEFAULT_MODEL_POLICY_SSOT.providers;
  const norm = normalizeForCompare(unitText);
  if (!norm) return [];

  const DRIFT_PROHIBIT_RE =
    /(?:금지|불가|불허|차단|제외|배제|제거|퇴출|폐지|폐기|미사용|대체|대리\s*투표\s*금지|투입[^.\n;]{0,20}(?:금지|배제|차단|않)|강등·폴백\s*금지|배정하지\s*않|안\s*쓰|쓰지\s*않|사용하지\s*않|실행하지\s*않|하지\s*않|않는다|못한다|중단|forbid|prohibit|never|do\s+not|don['’]t|deprecated|retired|replaced|invalid_argument|거부)/i;
  const DRIFT_LEGACY_LABEL_RE = /(?:^|[\s([「『])(?:구|이전|기존\s*구버전|레거시|legacy)\s+/i;

  const isLocalProhibited = (text, start, end) => {
    const left = text.slice(Math.max(0, start - 44), start);
    const right = text.slice(end, Math.min(text.length, end + 52));
    const localLeft = left.split(/[.;!?。\n]|→|->|=>/).pop() ?? left;
    const localRight = right.split(/[.;!?。\n]|→|->|=>/)[0];
    return (
      DRIFT_PROHIBIT_RE.test(localLeft) ||
      DRIFT_PROHIBIT_RE.test(localRight) ||
      DRIFT_LEGACY_LABEL_RE.test(localLeft)
    );
  };

  /** @type {Array<{ messageKey: string, field: string }>} */
  const hits = [];
  const seen = new Set();
  const pushHit = (messageKey, field) => {
    if (seen.has(messageKey)) return;
    seen.add(messageKey);
    hits.push({ messageKey, field });
  };

  const clauses = splitClauses(norm);

  // 1) 구 allowCodexAstra: false 또는 gpt-6.3-astra 자체 금지 잔존
  if (g.allowCodexAstra === true) {
    for (const clObj of clauses) {
      const cl = clObj.text;
      let m;
      const flagRe = /\ballowCodexAstra\s*[:=]\s*false\b/gi;
      while ((m = flagRe.exec(cl)) !== null) {
        if (!isLocalProhibited(cl, m.index, m.index + m[0].length)) {
          pushHit("POLICY_DRIFT_ALLOW_CODEX_ASTRA_FALSE", "guardrails.allowCodexAstra");
          break;
        }
      }
      const banRe = /gpt-6\.3-astra`?\s*(?:\([^)]*\)\s*)?(?:금지|차단|불가|불허|전면\s*금지)/gi;
      while ((m = banRe.exec(cl)) !== null) {
        const surrounding = cl.slice(Math.max(0, m.index - 24), Math.min(cl.length, m.index + m[0].length + 24));
        if (!/(?:xhigh|max|ultra|과부하|상한)/i.test(surrounding) && !DRIFT_LEGACY_LABEL_RE.test(surrounding)) {
          pushHit("POLICY_DRIFT_ALLOW_CODEX_ASTRA_FALSE", "guardrails.allowCodexAstra");
          break;
        }
      }
    }
  }

  // 2) 퇴출된 Claude Sonnet 5.5 감사/패널 활성 잔존 (allow3pSonnet: false)
  if (g.allow3pSonnet === false) {
    let sm;
    const sonnetFlagNormRe = /\ballow3pSonnet\s*[:=]\s*true\b/gi;
    while ((sm = sonnetFlagNormRe.exec(norm)) !== null) {
      if (!isLocalProhibited(norm, sm.index, sm.index + sm[0].length)) {
        pushHit("POLICY_DRIFT_RETIRED_SONNET_55", "guardrails.allow3pSonnet");
        break;
      }
    }
    const sonnetModelRe = /claude-sonnet-5-5(?:-high)?|\bSonnet\s*5\.5\b/gi;
    while ((sm = sonnetModelRe.exec(norm)) !== null) {
      const left = norm.slice(Math.max(0, sm.index - 48), sm.index);
      const right = norm.slice(sm.index + sm[0].length, Math.min(norm.length, sm.index + sm[0].length + 60));
      const restOfSentence = norm.slice(sm.index + sm[0].length).split(/(?<!\d)\.(?!\d)|[;!?。\n(（]|→|->|=>/)[0];
      const sentenceStartIdx = Math.max(
        norm.lastIndexOf(".", sm.index),
        norm.lastIndexOf("\n", sm.index),
        norm.lastIndexOf(";", sm.index)
      );
      const sameSentence = norm.slice(sentenceStartIdx + 1, sm.index + sm[0].length + restOfSentence.length);
      const prohibited =
        DRIFT_PROHIBIT_RE.test(left) ||
        DRIFT_PROHIBIT_RE.test(right) ||
        /(?:배정하지\s*않|금지(?:한다|함|됨)?|퇴출|사용하지\s*않|허용하지\s*않|투입하지\s*않)/.test(restOfSentence) ||
        /\ballow3pSonnet\s*[:=]\s*false\b/i.test(sameSentence);
      if (!prohibited) {
        pushHit("POLICY_DRIFT_RETIRED_SONNET_55", "guardrails.allow3pSonnet");
        break;
      }
    }
  }

  // 3) 구 plan_type === "pro" 단독 차단 게이트 잔존 (SSOT가 plus + pro 모두 허용할 때; Plus+Pro 병렬 허용 조건은 오탐 제외)
  const allowedPlans = Array.isArray(g.codexAllowedPlanTypes)
    ? g.codexAllowedPlanTypes.map((p) => String(p).toLowerCase())
    : ["plus", "pro"];
  if (allowedPlans.includes("plus") && allowedPlans.includes("pro")) {
    for (const clObj of clauses) {
      const cl = clObj.text;
      let m;
      const proOnlyRe = /\bplan_type\s*===?\s*["'`]?pro["'`]?/gi;
      while ((m = proOnlyRe.exec(cl)) !== null) {
        const ctx = cl.slice(Math.max(0, m.index - 48), Math.min(cl.length, m.index + m[0].length + 64));
        // 유효한 Pro 고위험 xhigh effort 상한 예외, 과거/대체 문맥, 또는 동일 조건식의 Plus+Pro 병렬 허용은 제외
        const isEffortCapClause = /\bxhigh\b|effort|고위험\s*`?xhigh/i.test(ctx);
        const isLegacyMention = DRIFT_LEGACY_LABEL_RE.test(ctx) || /(?:대체|폐지|제거|대신)/.test(ctx);
        const hasParallelPlusAllow =
          /(?:\|\||\bor\b|또는|및|\/)\s*(?:`?plan_type`?\s*===?\s*)?["'`]?plus["'`]?/i.test(ctx) ||
          /\bplan_type\s*===?\s*["'`]?plus["'`]?\s*(?:\|\||\bor\b|또는|및|\/)/i.test(ctx) ||
          /\[[^\]]*["'`]plus["'`][^\]]*["'`]pro["'`][^\]]*\]\.includes\s*\(\s*plan_type\s*\)/i.test(cl) ||
          /\[[^\]]*["'`]pro["'`][^\]]*["'`]plus["'`][^\]]*\]\.includes\s*\(\s*plan_type\s*\)/i.test(cl);
        if (!isEffortCapClause && !isLegacyMention && !hasParallelPlusAllow) {
          pushHit("POLICY_DRIFT_PRO_ONLY_CODEX_GATE", "guardrails.codexAllowedPlanTypes");
          break;
        }
      }
      const chatGptProOnlyRe = /ChatGPT\s+Pro\s+GPT-6\.3-Astra/gi;
      while ((m = chatGptProOnlyRe.exec(cl)) !== null) {
        const ctx = cl.slice(Math.max(0, m.index - 32), Math.min(cl.length, m.index + m[0].length + 32));
        if (!/\bplus\b/i.test(ctx) && !isLocalProhibited(cl, m.index, m.index + m[0].length)) {
          pushHit("POLICY_DRIFT_PRO_ONLY_CODEX_GATE", "guardrails.codexAllowedPlanTypes");
          break;
        }
      }
    }
  }

  // 4) 구 임계치·공급자 모드 불일치 (SSOT 4종 잔여량 하한 전수 대조 + emergency_only + 3p-weekly > 0.05)
  const thresholdChecks = [
    { key: "minCodex5hFraction", field: "guardrails.minCodex5hFraction" },
    { key: "minCodexWeeklyFraction", field: "guardrails.minCodexWeeklyFraction" },
    { key: "min3pWeeklyOpusFraction", field: "guardrails.min3pWeeklyOpusFraction" },
    { key: "min3p5hFraction", field: "guardrails.min3p5hFraction" },
  ];
  for (const clObj of clauses) {
    const cl = clObj.text;
    let m;
    for (const { key, field } of thresholdChecks) {
      const expected = g[key];
      if (typeof expected !== "number" || !Number.isFinite(expected)) continue;
      const thresholdRe = new RegExp(`\\b${key}["'\`]?\\s*[:=]\\s*(0(?:\\.\\d+)?|\\.\\d+|1(?:\\.0+)?)\\b`, "gi");
      while ((m = thresholdRe.exec(cl)) !== null) {
        const val = Number(m[1]);
        if (
          Number.isFinite(val) &&
          Math.abs(val - expected) > 0.001 &&
          !isLocalProhibited(cl, m.index, m.index + m[0].length)
        ) {
          pushHit("POLICY_DRIFT_THRESHOLD_MISMATCH", field);
          break;
        }
      }
    }
    if (typeof g.minCodex5hFraction === "number" && Math.abs(g.minCodex5hFraction - 0.2) < 0.001) {
      const legacy30Re = /\bcodex\b[^.\n;]{0,40}\b5h\b[^.\n;]{0,20}(?:<=|≤)\s*(?:0\.30|30%)|5h\s*(?:<=|≤)\s*0\.30\b/gi;
      while ((m = legacy30Re.exec(cl)) !== null) {
        if (!isLocalProhibited(cl, m.index, m.index + m[0].length)) {
          pushHit("POLICY_DRIFT_THRESHOLD_MISMATCH", "guardrails.minCodex5hFraction");
          break;
        }
      }
    }
    if (providers.codex === "enabled") {
      const codexEmergRe = /\bcodex\s*[:=]\s*["'`]?emergency_only["'`]?/gi;
      while ((m = codexEmergRe.exec(cl)) !== null) {
        if (!isLocalProhibited(cl, m.index, m.index + m[0].length)) {
          pushHit("POLICY_DRIFT_THRESHOLD_MISMATCH", "providers.codex");
          break;
        }
      }
    }
    if (g.allow3pSonnet === false && typeof g.min3pWeeklyOpusFraction === "number" && g.min3pWeeklyOpusFraction >= 0.25) {
      const low3pRe = /\b3p-weekly\s*>\s*0\.05\b/gi;
      while ((m = low3pRe.exec(cl)) !== null) {
        if (!isLocalProhibited(cl, m.index, m.index + m[0].length)) {
          pushHit("POLICY_DRIFT_THRESHOLD_MISMATCH", "guardrails.min3pWeeklyOpusFraction");
          break;
        }
      }
    }
  }

  // 5) 3P 호출 useG1Credits:false 누락 또는 useG1Credits:true 위반
  //    (문서 전역 면제 금지 — 원문 명령 경계(\n, &&, ||, ;, |)를 보존해 각 개별 명령의
  //     --agent/--model/--settings 플래그를 따옴표·`=`·순서와 무관하게 직접 판독)
  if (g.useG1Credits === false) {
    for (const clObj of clauses) {
      const cl = clObj.text;
      let m;
      const g1TrueRe = /["']?useG1Credits["']?\s*[:=]\s*true\b/gi;
      while ((m = g1TrueRe.exec(cl)) !== null) {
        if (!isLocalProhibited(cl, m.index, m.index + m[0].length)) {
          pushHit("POLICY_DRIFT_MISSING_USE_G1_CREDITS_FALSE", "guardrails.useG1Credits");
          break;
        }
      }
    }

    /**
     * 주어진 인덱스 `idx`에서 작은따옴표(`'`)가 셸 인용 시작인지 판별한다.
     * - 결합 인자 인용(`foo' # bar'`, `--spec=foo'bar'`, `foo's'`)은 닫는 `'`가 존재하면 셸 인용으로 인정한다.
     * - 앞이 영문자이고 뒤가 영문 축약 접미사(`don't`, `owner's`, `it's`, `we're`, `you've`, `they'll`, `I'd`, `I'm`)이며
     *   축약어 바로 뒤가 닫는 `'`가 아닌 단발 아포스트로피만 제외한다.
     * @param {string} str
     * @param {number} idx
     */
    const canOpenSingleQuote = (str, idx) => {
      if (str.indexOf("'", idx + 1) <= idx) return false;
      const insideCommand = /\b(?:orca|orca-ide)\b|--[a-z]/i.test(str.slice(0, idx));
      if (
        !insideCommand &&
        idx > 0 &&
        /[A-Za-z]/.test(str[idx - 1]) &&
        /^(?:t|s|re|ve|ll|d|m)(?:[^A-Za-z0-9'"]|$)/i.test(str.slice(idx + 1))
      ) {
        return false;
      }
      return true;
    };

    /**
     * 주어진 인덱스 `idx`에서 큰따옴표(`"`)가 닫는 `"`를 갖는지 판별한다.
     * @param {string} str
     * @param {number} idx
     */
    const canOpenDoubleQuote = (str, idx) => {
      for (let j = idx + 1; j < str.length; j += 1) {
        if (str[j] === "\\" && j + 1 < str.length) {
          j += 1;
          continue;
        }
        if (str[j] === '"') return true;
      }
      return false;
    };

    /**
     * 셸 따옴표(`'...'`, `"..."`) 내부를 보존하면서 줄 끝 셸 주석(`# ...`)을 절단하고
     * `&&`, `||`, `;`, `|` 경계로 명령 세그먼트와 시작 오프셋, 주석 시작 오프셋을 분리한다.
     * @param {string} line
     * @returns {{ segments: Array<{ text: string, offset: number }>, commentStart: number }}
     */
    const splitShellOperators = (line) => {
      /** @type {Array<{ text: string, offset: number }>} */
      const out = [];
      let cur = "";
      let segStart = 0;
      let commentStart = line.length;
      let inSingle = false;
      let inDouble = false;
      const flush = () => {
        const leadingWs = cur.length - cur.trimStart().length;
        const trimmed = cur.trim();
        if (trimmed) {
          out.push({ text: trimmed, offset: segStart + leadingWs });
        }
      };

      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        const next = i + 1 < line.length ? line[i + 1] : "";
        if (inSingle) {
          cur += ch;
          if (ch === "'") inSingle = false;
          continue;
        }
        if (inDouble) {
          cur += ch;
          if (ch === "\\" && i + 1 < line.length) {
            cur += next;
            i += 1;
          } else if (ch === '"') {
            inDouble = false;
          }
          continue;
        }
        if (ch === "'" && canOpenSingleQuote(line, i)) {
          inSingle = true;
          cur += ch;
          continue;
        }
        if (ch === '"' && canOpenDoubleQuote(line, i)) {
          inDouble = true;
          cur += ch;
          continue;
        }
        // 따옴표 밖 토큰 경계에서 명령 이후 등장하는 `#`부터 줄 끝까지는 셸 주석으로 절단한다.
        if (
          ch === "#" &&
          (i === 0 || /[\s;&|()]/.test(line[i - 1])) &&
          (/\b(?:orca|orca-ide)\b|--[a-z]/i.test(cur) ||
            (cur.trim().length === 0 && (i + 1 >= line.length || /\s/.test(next)) && !/^#{1,6}\s/.test(line.slice(i))))
        ) {
          commentStart = i;
          break;
        }
        if ((ch === "&" && next === "&") || (ch === "|" && next === "|")) {
          flush();
          cur = "";
          i += 1;
          segStart = i + 1;
          continue;
        }
        if (ch === ";" || ch === "|") {
          flush();
          cur = "";
          segStart = i + 1;
          continue;
        }
        cur += ch;
      }
      flush();
      return { segments: out, commentStart };
    };

    /**
     * 셸 따옴표(`'...'`, `"..."`) 내부의 백틱은 리터럴 문자로 보호하면서,
     * 따옴표 밖 인라인 백틱 코드 스팬(공백 또는 `--` 플래그 포함 명령 스팬)만 독립 세그먼트로 분리한다.
     * 단일 토큰 값 백틱(예: `--agent \`antigravity\``)은 분할하지 않고 보존한다.
     * @param {string} rawLine
     * @returns {Array<{ text: string, contextText: string, start: number, end: number, isBacktickSpan: boolean }>}
     */
    const extractInlineCommandChunks = (rawLine) => {
      /** @type {Array<{ start: number, end: number, inner: string }>} */
      const multiTokenBackticks = [];
      let inSingle = false;
      let inDouble = false;

      for (let i = 0; i < rawLine.length; i += 1) {
        const ch = rawLine[i];
        if (inSingle) {
          if (ch === "'") inSingle = false;
          continue;
        }
        if (inDouble) {
          if (ch === "\\" && i + 1 < rawLine.length) {
            i += 1;
          } else if (ch === '"') {
            inDouble = false;
          }
          continue;
        }
        if (ch === "'" && canOpenSingleQuote(rawLine, i)) {
          inSingle = true;
          continue;
        }
        if (ch === '"' && canOpenDoubleQuote(rawLine, i)) {
          inDouble = true;
          continue;
        }
        if (ch === "`") {
          const close = rawLine.indexOf("`", i + 1);
          if (close > i) {
            const inner = rawLine.slice(i + 1, close);
            if (/[\s]|--/.test(inner)) {
              multiTokenBackticks.push({ start: i, end: close + 1, inner });
            }
            i = close;
          }
        }
      }

      if (multiTokenBackticks.length === 0) {
        return [{ text: rawLine, contextText: rawLine, start: 0, end: rawLine.length, isBacktickSpan: false }];
      }
      /** @type {Array<{ text: string, contextText: string, start: number, end: number, isBacktickSpan: boolean }>} */
      const chunks = [];
      let cursor = 0;
      for (const span of multiTokenBackticks) {
        if (span.start > cursor) {
          const outside = rawLine.slice(cursor, span.start);
          if (outside.trim()) {
            chunks.push({ text: outside, contextText: rawLine, start: cursor, end: span.start, isBacktickSpan: false });
          }
        }
        if (span.inner.trim()) {
          chunks.push({ text: span.inner, contextText: rawLine, start: span.start, end: span.end, isBacktickSpan: true });
        }
        cursor = span.end;
      }
      if (cursor < rawLine.length) {
        const tail = rawLine.slice(cursor);
        if (tail.trim()) {
          chunks.push({ text: tail, contextText: rawLine, start: cursor, end: rawLine.length, isBacktickSpan: false });
        }
      }
      return chunks;
    };

    /**
     * 단일 명령 세그먼트를 셸 토큰으로 분해한다(작은따옴표·큰따옴표·백틱·`=` 구문 지원, 인용 내부 백틱/`#` 리터럴 보존).
     * @param {string} seg
     * @returns {string[]}
     */
    const tokenizeCommandSegment = (seg) => {
      /** @type {string[]} */
      const tokens = [];
      let cur = "";
      let hasContent = false;
      let inSingle = false;
      let inDouble = false;
      let inBacktick = false;
      for (let i = 0; i < seg.length; i += 1) {
        const ch = seg[i];
        if (inSingle) {
          if (ch === "'") {
            inSingle = false;
          } else {
            cur += ch;
          }
          continue;
        }
        if (inDouble) {
          if (ch === "\\" && i + 1 < seg.length) {
            cur += seg[i + 1];
            i += 1;
          } else if (ch === '"') {
            inDouble = false;
          } else {
            cur += ch;
          }
          continue;
        }
        if (inBacktick) {
          if (ch === "`") {
            inBacktick = false;
          } else {
            cur += ch;
          }
          continue;
        }
        if (ch === "'" && canOpenSingleQuote(seg, i)) {
          inSingle = true;
          hasContent = true;
          continue;
        }
        if (ch === '"' && canOpenDoubleQuote(seg, i)) {
          inDouble = true;
          hasContent = true;
          continue;
        }
        if (ch === "`") {
          inBacktick = true;
          hasContent = true;
          continue;
        }
        if (/\s/.test(ch)) {
          if (hasContent) {
            tokens.push(cur);
            cur = "";
            hasContent = false;
          }
          continue;
        }
        cur += ch;
        hasContent = true;
      }
      if (hasContent) {
        tokens.push(cur);
      }
      return tokens;
    };

    /**
     * 토큰 배열에서 `--agent`, `--model`, `--settings` 플래그를 순서·따옴표·`=`와 무관하게 추출한다.
     * @param {string[]} tokens
     * @returns {{ agents: string[], models: string[], settingsRaw: string[] }}
     */
    const extractCliFlags = (tokens) => {
      /** @type {string[]} */
      const agents = [];
      /** @type {string[]} */
      const models = [];
      /** @type {string[]} */
      const settingsRaw = [];
      const stripEdgePunct = (val) => val.replace(/^[`'"([{]+/, "").replace(/[`'".,;:)\]}]+$/, "");

      for (let i = 0; i < tokens.length; i += 1) {
        const rawTok = tokens[i];
        const cleanFlagPrefix = rawTok.replace(/^[`'"([{]+/, "");
        const eqIdx = cleanFlagPrefix.indexOf("=");
        let flag = "";
        let value = null;
        if (eqIdx > 0 && cleanFlagPrefix.startsWith("--")) {
          flag = cleanFlagPrefix.slice(0, eqIdx).toLowerCase();
          value = cleanFlagPrefix.slice(eqIdx + 1);
        } else if (cleanFlagPrefix.startsWith("--")) {
          flag = cleanFlagPrefix.replace(/[`'".,;:)\]}]+$/, "").toLowerCase();
          if (i + 1 < tokens.length && !tokens[i + 1].startsWith("--")) {
            value = tokens[i + 1];
            i += 1;
          }
        }
        if (!flag || value === null) continue;
        if (flag === "--agent") {
          agents.push(stripEdgePunct(value).toLowerCase());
        } else if (flag === "--model") {
          models.push(stripEdgePunct(value).toLowerCase());
        } else if (flag === "--settings") {
          settingsRaw.push(value.trim());
        }
      }
      return { agents, models, settingsRaw };
    };

    /**
     * 단일 명령의 `--settings` 값 목록을 파싱해 최종 `useG1Credits === false` 여부를 검증한다.
     * @param {string[]} settingsRaw
     * @returns {boolean}
     */
    const hasValidUseG1CreditsFalseSetting = (settingsRaw) => {
      if (!Array.isArray(settingsRaw) || settingsRaw.length === 0) return false;
      let parsedAny = false;
      /** @type {Record<string, any>} */
      let merged = {};
      for (const raw of settingsRaw) {
        let candidate = raw;
        if (candidate.startsWith("{")) {
          // JSON 객체 뒤 구두점 제거(예: `{"useG1Credits":false},`)
          const lastBrace = candidate.lastIndexOf("}");
          if (lastBrace > 0) candidate = candidate.slice(0, lastBrace + 1);
        }
        try {
          const obj = JSON.parse(candidate);
          if (obj && typeof obj === "object" && !Array.isArray(obj)) {
            parsedAny = true;
            merged = { ...merged, ...obj };
          }
        } catch {
          // 무효 JSON은 통과시키지 않음
        }
      }
      return parsedAny && merged.useG1Credits === false;
    };

    /**
     * 단일 세그먼트 안에 구분자 없이 복수 명령(`--agent` 또는 `--model` 2회 이상)이 연달아 적힌 경우
     * 토큰 단위로 개별 명령을 추가 분리한다.
     * @param {string[]} tokens
     * @returns {string[][]}
     */
    const splitRepeatedCommandTokens = (tokens) => {
      /** @type {string[][]} */
      const groups = [];
      /** @type {string[]} */
      let cur = [];
      let seenAgent = false;
      let seenModel = false;
      for (const tok of tokens) {
        const clean = tok.replace(/^[`'"([{]+/, "").toLowerCase();
        const isAgentFlag = clean === "--agent" || clean.startsWith("--agent=");
        const isModelFlag = clean === "--model" || clean.startsWith("--model=");
        const isOrcaBin = clean === "orca" || clean === "orca-ide";
        if (
          cur.length > 0 &&
          ((isAgentFlag && seenAgent) ||
            (isModelFlag && seenModel) ||
            (isOrcaBin && (seenAgent || seenModel)))
        ) {
          groups.push(cur);
          cur = [];
          seenAgent = false;
          seenModel = false;
        }
        cur.push(tok);
        if (isAgentFlag) seenAgent = true;
        if (isModelFlag) seenModel = true;
      }
      if (cur.length > 0) groups.push(cur);
      return groups;
    };

    /**
     * 비백틱 명령 세그먼트 내부에서 실제 명령 시작 오프셋(`orca` 또는 첫 `--agent`/`--model`/`--settings`)을 찾는다.
     * @param {string} segText
     * @returns {number}
     */
    const findCommandStartOffsetInSeg = (segText) => {
      const orcaMatch = /(?:^|[\s:(\[「『])(?:orca(?:-ide)?)\b/i.exec(segText);
      const flagMatch = /(?:^|[\s:(\[「『])--(?:agent|model|settings)\b/i.exec(segText);
      let best = segText.length;
      if (orcaMatch) {
        const idx = segText.toLowerCase().indexOf("orca", orcaMatch.index);
        if (idx >= 0 && idx < best) best = idx;
      }
      if (flagMatch) {
        const idx = segText.indexOf("--", flagMatch.index);
        if (idx >= 0 && idx < best) best = idx;
      }
      return best < segText.length ? best : 0;
    };

    const isCommandProhibited = (text, start, end) => {
      const left = text.slice(Math.max(0, start - 44), start);
      const right = text.slice(end, Math.min(text.length, end + 52));
      const localLeft = left.split(/[.;!?。\n(（]|→|->|=>/).pop() ?? left;
      const localRight = right.split(/[.;!?。\n(（]|→|->|=>/)[0];
      return (
        DRIFT_PROHIBIT_RE.test(localLeft) ||
        DRIFT_PROHIBIT_RE.test(localRight) ||
        DRIFT_LEGACY_LABEL_RE.test(localLeft)
      );
    };

    // 원문에서 백슬래시 줄 연속(`\ \n`)만 합치고 일반 개행은 명령 경계로 보존한다.
    const rawLinePreserved = String(unitText ?? "")
      .replace(/\r\n?/g, "\n")
      .normalize("NFC")
      .replace(/\\[ \t]*\n[ \t]*/g, " ");
    const rawLines = rawLinePreserved.split("\n");

    let missingUseG1Detected = false;
    for (const rawLine of rawLines) {
      if (missingUseG1Detected) break;
      const trimmedLine = rawLine.trim();
      if (!trimmedLine || /^```|^~~~/.test(trimmedLine)) continue;

      const chunks = extractInlineCommandChunks(rawLine);
      for (const chunk of chunks) {
        if (missingUseG1Detected) break;
        const { segments, commentStart } = splitShellOperators(chunk.text);
        // 금지 문맥 검사 시 비백틱 청크의 줄 끝 셸 주석(`# 유료 과금 금지` 등)을 문맥에서 제외한다.
        const prohibitionContextText =
          !chunk.isBacktickSpan && commentStart < chunk.text.length
            ? chunk.contextText.slice(0, chunk.start + commentStart)
            : chunk.contextText;
        for (const segObj of segments) {
          if (missingUseG1Detected) break;
          const seg = segObj.text;
          if (!seg.includes("--")) continue;
          const tokenGroups = splitRepeatedCommandTokens(tokenizeCommandSegment(seg));
          for (const tokens of tokenGroups) {
            const { agents, models, settingsRaw } = extractCliFlags(tokens);
            const isAntigravityAgent = agents.includes("antigravity");
            const is3pClaudeModel = models.some((mod) => /^claude-(?:opus|sonnet)-5-5(?:-high)?$/i.test(mod));
            if (!isAntigravityAgent || !is3pClaudeModel) continue;

            // 단일 명령일 때만 해당 명령 시작점 앞·끝 뒤의 직접 금지 문맥(예: "금지: orca ...")을 확인한다(주석 제외).
            const isSingleCommand = segments.length === 1 && tokenGroups.length === 1;
            if (isSingleCommand) {
              const localCmdStart = chunk.isBacktickSpan ? 0 : findCommandStartOffsetInSeg(seg);
              const cmdStart = chunk.isBacktickSpan
                ? chunk.start
                : chunk.start + segObj.offset + localCmdStart;
              const cmdEnd = chunk.isBacktickSpan
                ? chunk.end
                : chunk.start + segObj.offset + seg.length;
              if (cmdStart >= 0 && isCommandProhibited(prohibitionContextText, cmdStart, cmdEnd)) {
                continue;
              }
            }
            if (!hasValidUseG1CreditsFalseSetting(settingsRaw)) {
              pushHit("POLICY_DRIFT_MISSING_USE_G1_CREDITS_FALSE", "guardrails.useG1Credits");
              missingUseG1Detected = true;
              break;
            }
          }
        }
      }
    }
  }

  // 6) worker-start Antigravity -xhigh --effort xhigh 중복 또는 base model + --effort xhigh 오용
  for (const clObj of clauses) {
    const cl = clObj.text;
    let m;
    const dupXhighRe = /gemini-(?:4-[a-z0-9-]+|helium)-xhigh\s+--effort\s+xhigh\b/gi;
    while ((m = dupXhighRe.exec(cl)) !== null) {
      if (!isLocalProhibited(cl, m.index, m.index + m[0].length)) {
        pushHit("POLICY_DRIFT_XHIGH_DUPLICATE_EFFORT", "cliSyntax.antigravity.workerStart");
        break;
      }
    }
    const workerStartBaseXhighRe =
      /worker-start[^.\n;]*--agent\s+antigravity[^.\n;]*--model\s+gemini-4-neon\s+--effort\s+xhigh\b/gi;
    while ((m = workerStartBaseXhighRe.exec(cl)) !== null) {
      if (!isLocalProhibited(cl, m.index, m.index + m[0].length)) {
        pushHit("POLICY_DRIFT_XHIGH_DUPLICATE_EFFORT", "cliSyntax.antigravity.workerStart");
        break;
      }
    }
  }

  return hits;
}

/**
 * 수집된 문서·라우팅·템플릿·자동화 프롬프트·Item 소스에 대해 `CH001`~`CH011` 및 `G1`~`G7` 가드를 실행한다.
 *
 * @param {{
 *   documents: Array<any>,
 *   historyByBotDir?: Map<string, Map<string, { kind: string, source: string | null }>>,
 *   policy?: any,
 *   asOfMs: number,
 *   sinceDays?: number,
 *   budget?: { totalBytes: number, maxTotalBytes: number, startedAt: number, maxDurationMs: number } | null,
 * }} input
 */
export function scanDocuments(input) {
  const policy = input.policy ? validatePolicy(input.policy) : DEFAULT_POLICY;
  const modelPolicy =
    input.modelPolicy && typeof input.modelPolicy === "object"
      ? input.modelPolicy
      : DEFAULT_MODEL_POLICY_SSOT;
  const q4Roles = policy.q4Baseline.devRoles;
  const dedicatedDevBots = new Set(policy.q4Baseline.dedicatedDevBots || DEFAULT_POLICY.q4Baseline.dedicatedDevBots);
  const historyByBotDir = input.historyByBotDir || new Map();
  const asOfMs = input.asOfMs;
  const sinceDays = input.sinceDays ?? policy.limits.defaultSinceDays;
  const maxUnitChars = policy.limits.maxUnitChars ?? DEFAULT_POLICY.limits.maxUnitChars;
  const budget = input.budget || null;
  let limitExceeded = false;

  // 파일 순서 독립성을 위해 정렬된 복사본으로 스캔
  const docs = [...(input.documents || [])].sort(
    (a, b) => cmpStr(a.path, b.path) || cmpStr(a.id, b.id)
  );

  /** @type {Array<any>} */
  const findings = [];
  /** @type {Array<any>} */
  const units = [];
  /** @type {Array<{ id: string, required: boolean, status: "ok" | "unavailable", reason: string | null }>} */
  const analyzerStatuses = [];

  const findingFpCounter = new Map();
  const unitFpCounter = new Map();

  // 1단계: 프로필·라우터·레지스트리 정적 검사 (CH003 및 라우터 CH002) -> CH005 근거에도 활용
  /** @type {Array<{ path: string, line: number, sha256: string }>} */
  const mismatchedProfileEvidences = [];

  for (const doc of docs) {
    if (budget && Date.now() - budget.startedAt > budget.maxDurationMs) {
      limitExceeded = true;
      break;
    }
    if (doc.layer !== "routing") continue;

    if (doc.routingKind === "profile_json") {
      let parsed;
      try {
        parsed = JSON.parse(doc.rawText);
      } catch {
        analyzerStatuses.push({
          id: `analyzer:${doc.id}`,
          required: doc.profileOrigin === "repo",
          status: "unavailable",
          reason: "INVALID_PROFILE_JSON",
        });
        continue;
      }
      const bots = parsed?.bots;
      if (!bots || typeof bots !== "object") {
        analyzerStatuses.push({
          id: `analyzer:${doc.id}`,
          required: doc.profileOrigin === "repo",
          status: "unavailable",
          reason: "MISSING_PROFILE_BOTS",
        });
        continue;
      }

      const mismatchedRoles = [];
      for (const role of Q4_DEV_ROLES) {
        if (bots[role] !== q4Roles[role]) {
          mismatchedRoles.push(`${role}=${String(bots[role])}`);
        }
      }
      if (mismatchedRoles.length > 0) {
        const lines = splitLinesNormalized(doc.rawText);
        let matchLine = 1;
        for (let idx = 0; idx < lines.length; idx += 1) {
          if (/"bots"\s*:/.test(lines[idx])) {
            matchLine = idx + 1;
            break;
          }
        }
        const lineText = lines[matchLine - 1] ?? "";
        const lineSha = sha256Hex(lineText);
        const normKey = normalizeForCompare(`profile:${doc.profileOrigin}:${mismatchedRoles.join(",")}`);
        findings.push({
          fingerprint: nextFingerprint(findingFpCounter, "CH003", doc.path, normKey),
          ruleId: "CH003",
          severity: "high",
          classification: "confirmed_conflict",
          layer: "routing",
          source: {
            path: doc.path,
            line: matchLine,
            endLine: matchLine,
            lineSha256: lineSha,
            fileSha256: doc.fileSha256,
          },
          evidence: [{ path: doc.path, line: matchLine, sha256: doc.fileSha256 }],
          guards: [],
          messageKey: "ROUTING_MISMATCH_Q4_BASELINE",
          proposalKey: null,
        });
        mismatchedProfileEvidences.push({ path: doc.path, line: matchLine, sha256: doc.fileSha256 });
      }
      analyzerStatuses.push({ id: `analyzer:${doc.id}`, required: false, status: "ok", reason: null });
    } else if (doc.routingKind === "triage_router_mjs") {
      const analysis = analyzeTriageRouterStatic(doc.rawText);
      const lines = splitLinesNormalized(doc.rawText);

      if (!analysis.botsFound) {
        analyzerStatuses.push({
          id: "analyzer:triage-router-bots",
          required: false,
          status: "unavailable",
          reason: "STATIC_STRUCTURE_NOT_FOUND",
        });
      } else {
        const mismatched = [];
        let hasUnresolvedRole = false;
        for (const role of Q4_DEV_ROLES) {
          const entry = analysis.gonStock03Bots[role];
          if (!entry) {
            if (analysis.botsHasDynamicProp) {
              hasUnresolvedRole = true;
            } else {
              mismatched.push(`${role}=undefined`);
            }
          } else if (entry.kind === "unresolved") {
            hasUnresolvedRole = true;
          } else if (entry.value !== q4Roles[role]) {
            mismatched.push(`${role}=${String(entry.value)}`);
          }
        }
        analyzerStatuses.push({
          id: "analyzer:triage-router-bots",
          required: false,
          status: hasUnresolvedRole ? "unavailable" : "ok",
          reason: hasUnresolvedRole ? "STATIC_UNRESOLVED_VALUE" : null,
        });
        if (mismatched.length > 0) {
          const ln = analysis.botsLine || 1;
          const lineSha = sha256Hex(lines[ln - 1] ?? "");
          const normKey = normalizeForCompare(`triage-router:bots:${mismatched.join(",")}`);
          findings.push({
            fingerprint: nextFingerprint(findingFpCounter, "CH003", doc.path, normKey),
            ruleId: "CH003",
            severity: "high",
            classification: "confirmed_conflict",
            layer: "routing",
            source: {
              path: doc.path,
              line: ln,
              endLine: ln,
              lineSha256: lineSha,
              fileSha256: doc.fileSha256,
            },
            evidence: [{ path: doc.path, line: ln, sha256: doc.fileSha256 }],
            guards: [],
            messageKey: "ROUTING_MISMATCH_Q4_BASELINE",
            proposalKey: null,
          });
        }
      }

      if (!analysis.reviewWorkersFound) {
        analyzerStatuses.push({
          id: "analyzer:triage-router-review-worker",
          required: false,
          status: "unavailable",
          reason: "STATIC_STRUCTURE_NOT_FOUND",
        });
      } else {
        analyzerStatuses.push({
          id: "analyzer:triage-router-review-worker",
          required: false,
          status: analysis.reviewWorkersUnresolved ? "unavailable" : "ok",
          reason: analysis.reviewWorkersUnresolved ? "STATIC_UNRESOLVED_VALUE" : null,
        });
        // 1순위 reviewWorker 정상 기준 (Phase 1 SSOT — claude-sonnet-5-5 영구 퇴출):
        // - Phase 1 SSOT 1순위: `codex` `gpt-6.3-astra` (`effort: "high"`, `sameFamilyFallback !== true`)
        // - Antigravity 무료 3P `claude-opus-5-5-high` (`sameFamilyFallback !== true`)
        // - 또는 명시적 Claude primary와 쌍을 이루는 반전 감사 `antigravity` Gemini (`pairedWithExplicitClaudePrimary === true`)
        // 드리프트 탐지:
        // - 퇴출된 Antigravity 3P `claude-sonnet-5-5*` 1순위 배정 (`THREE_P_SONNET_FORBIDDEN`)
        // - 미가입 로컬 `--agent claude` 1순위 하드코딩 (`UNSUBSCRIBED_LOCAL_CLAUDE_PRIMARY`)
        // - `codex` `gpt-6.3-astra` 금지 effort(`xhigh`/`max`/`ultra`) 하드코딩 (`CODEX_ASTRA_EFFORT_EXCEEDED`)
        // - 3P 비정상 모델(`claude-opus-5-5-low` 등) (`THREE_P_OPUS_FORBIDDEN`)
        // - 1순위 동일 가문 Gemini 폴백 배정 (`PRIMARY_REVIEWER_USES_ANTIGRAVITY_FALLBACK`)
        for (const rw of analysis.reviewWorkers) {
          const isValidCodexAstra =
            rw.agent === "codex" &&
            /^gpt-6\.3-astra$/i.test(rw.model) &&
            (!rw.effort || /^(?:low|medium|high)$/i.test(rw.effort)) &&
            rw.sameFamilyFallback !== true;
          const isValid3pClaude =
            rw.agent === "antigravity" &&
            /^claude-opus-5-5-high$/i.test(rw.model) &&
            rw.sameFamilyFallback !== true;
          const isValidPairedReverseGemini =
            rw.agent === "antigravity" &&
            !/claude/i.test(rw.model) &&
            rw.sameFamilyFallback !== true &&
            Boolean(rw.pairedWithExplicitClaudePrimary);
          if (!isValidCodexAstra && !isValid3pClaude && !isValidPairedReverseGemini) {
            let messageKey = "PRIMARY_REVIEWER_USES_ANTIGRAVITY_FALLBACK";
            if (rw.agent === "antigravity" && /claude-sonnet-5-5/i.test(rw.model)) {
              messageKey = "THREE_P_SONNET_FORBIDDEN";
            } else if (rw.agent === "antigravity" && /claude/i.test(rw.model) && /opus/i.test(rw.model)) {
              messageKey = "THREE_P_OPUS_FORBIDDEN";
            } else if (rw.agent === "claude") {
              messageKey = "UNSUBSCRIBED_LOCAL_CLAUDE_PRIMARY";
            } else if (rw.agent === "codex" && /astra/i.test(rw.model)) {
              messageKey = "CODEX_ASTRA_EFFORT_EXCEEDED";
            } else if (rw.agent === "antigravity" && /claude/i.test(rw.model)) {
              messageKey = "THREE_P_OPUS_FORBIDDEN";
            }
            const lineText = lines[rw.line - 1] ?? "";
            const normText = normalizeForCompare(
              `primary:${rw.agent}:${rw.model}:${String(rw.sameFamilyFallback)}:${lineText}`
            );
            findings.push({
              fingerprint: nextFingerprint(findingFpCounter, "CH002", doc.path, normText),
              ruleId: "CH002",
              severity: "high",
              classification: "owner_decision_needed",
              layer: "routing",
              source: {
                path: doc.path,
                line: rw.line,
                endLine: rw.line,
                lineSha256: sha256Hex(lineText),
                fileSha256: doc.fileSha256,
              },
              evidence: [{ path: doc.path, line: rw.line, sha256: doc.fileSha256 }],
              guards: [],
              messageKey,
              proposalKey: null,
            });
          }
        }
        // 2순위 secondaryReviewWorker 정상 기준:
        // - Phase 1 SSOT 2순위: 무료 3P `antigravity` `claude-opus-5-5-high` (`sameFamilyFallback !== true`)
        // - 전환기 정적 라우터 호환: `codex` `gpt-6.2-sol` (`sameFamilyFallback !== true`)
        for (const sw of analysis.secondaryReviewWorkers) {
          const isValidSecondary =
            ((sw.agent === "antigravity" && /^claude-opus-5-5-high$/i.test(sw.model)) ||
              (sw.agent === "codex" && /^gpt-6\.2-sol$/i.test(sw.model))) &&
            sw.sameFamilyFallback !== true;
          if (!isValidSecondary) {
            let messageKey = "SECONDARY_REVIEWER_NOT_CODEX_SOL";
            if (sw.agent === "codex" && /astra/i.test(sw.model)) {
              messageKey = "CODEX_ASTRA_FORBIDDEN";
            } else if (sw.agent === "antigravity" && /claude-sonnet-5-5/i.test(sw.model)) {
              messageKey = "THREE_P_SONNET_FORBIDDEN";
            } else if (sw.agent === "antigravity" && /claude/i.test(sw.model) && /opus/i.test(sw.model)) {
              messageKey = "THREE_P_OPUS_FORBIDDEN";
            }
            const lineText = lines[sw.line - 1] ?? "";
            const normText = normalizeForCompare(
              `secondary:${sw.agent}:${sw.model}:${String(sw.sameFamilyFallback)}:${lineText}`
            );
            findings.push({
              fingerprint: nextFingerprint(findingFpCounter, "CH002", doc.path, normText),
              ruleId: "CH002",
              severity: "high",
              classification: "owner_decision_needed",
              layer: "routing",
              source: {
                path: doc.path,
                line: sw.line,
                endLine: sw.line,
                lineSha256: sha256Hex(lineText),
                fileSha256: doc.fileSha256,
              },
              evidence: [{ path: doc.path, line: sw.line, sha256: doc.fileSha256 }],
              guards: [],
              messageKey,
              proposalKey: null,
            });
          }
        }
        // 3순위 fallbackReviewWorker 정상 기준:
        // - 동일 가문 서브모델 반전 Gemini 폴백(`agent === "antigravity"`, `model /^gemini-/i`, `sameFamilyFallback === true`, `requiresTrackAOnFallback !== false`)
        // - 및 `primaryWorker`와의 서브모델 반전(동일 모델/서브모델 폴백 금지) 필수
        for (const fb of analysis.fallbackReviewWorkers) {
          const isGeminiFallback = fb.agent === "antigravity" && /^gemini-/i.test(fb.model);
          const hasSameFamilyFlag = fb.sameFamilyFallback === true;
          const missingTrackAGuard = fb.requiresTrackAOnFallback === false;
          if (!isGeminiFallback || !hasSameFamilyFlag || missingTrackAGuard) {
            const lineText = lines[fb.line - 1] ?? "";
            const normText = normalizeForCompare(
              `fallback:${fb.agent}:${fb.model}:${String(fb.sameFamilyFallback)}:${String(fb.requiresTrackAOnFallback)}:${lineText}`
            );
            findings.push({
              fingerprint: nextFingerprint(findingFpCounter, "CH002", doc.path, normText),
              ruleId: "CH002",
              severity: "high",
              classification: "owner_decision_needed",
              layer: "routing",
              source: {
                path: doc.path,
                line: fb.line,
                endLine: fb.line,
                lineSha256: sha256Hex(lineText),
                fileSha256: doc.fileSha256,
              },
              evidence: [{ path: doc.path, line: fb.line, sha256: doc.fileSha256 }],
              guards: [],
              messageKey: !isGeminiFallback
                ? "FALLBACK_REVIEWER_NOT_GEMINI"
                : !hasSameFamilyFlag
                  ? "FALLBACK_REVIEWER_MISSING_SAME_FAMILY_FLAG"
                  : "FALLBACK_REVIEWER_MISSING_TRACK_A_GUARD",
              proposalKey: null,
            });
          }
          if (Array.isArray(fb.sameSubmodelPrimaryModels) && fb.sameSubmodelPrimaryModels.length > 0) {
            const lineText = lines[fb.line - 1] ?? "";
            const normText = normalizeForCompare(
              `fallback-same-submodel:${fb.model}:${fb.sameSubmodelPrimaryModels.join(",")}:${lineText}`
            );
            findings.push({
              fingerprint: nextFingerprint(findingFpCounter, "CH002", doc.path, normText),
              ruleId: "CH002",
              severity: "high",
              classification: "owner_decision_needed",
              layer: "routing",
              source: {
                path: doc.path,
                line: fb.line,
                endLine: fb.line,
                lineSha256: sha256Hex(lineText),
                fileSha256: doc.fileSha256,
              },
              evidence: [{ path: doc.path, line: fb.line, sha256: doc.fileSha256 }],
              guards: [],
              messageKey: "FALLBACK_REVIEWER_SAME_SUBMODEL_AS_PRIMARY",
              proposalKey: null,
            });
          }
        }
      }
    } else if (doc.routingKind === "project_registry_mjs") {
      const analysis = analyzeProjectRegistryStatic(doc.rawText);
      const lines = splitLinesNormalized(doc.rawText);
      if (!analysis.found) {
        analyzerStatuses.push({
          id: "analyzer:project-registry-bots",
          required: false,
          status: "unavailable",
          reason: "STATIC_STRUCTURE_NOT_FOUND",
        });
      } else {
        const mismatched = [];
        let hasUnresolvedRole = false;
        for (const role of Q4_DEV_ROLES) {
          const entry = analysis.bots[role];
          if (!entry) {
            if (analysis.hasDynamicProp) {
              hasUnresolvedRole = true;
            } else {
              mismatched.push(`${role}=undefined`);
            }
          } else if (entry.kind === "unresolved") {
            hasUnresolvedRole = true;
          } else if (entry.value !== q4Roles[role]) {
            mismatched.push(`${role}=${String(entry.value)}`);
          }
        }
        analyzerStatuses.push({
          id: "analyzer:project-registry-bots",
          required: false,
          status: hasUnresolvedRole ? "unavailable" : "ok",
          reason: hasUnresolvedRole ? "STATIC_UNRESOLVED_VALUE" : null,
        });
        if (mismatched.length > 0) {
          const ln = analysis.line || 1;
          const lineSha = sha256Hex(lines[ln - 1] ?? "");
          const normKey = normalizeForCompare(`project-registry:bots:${mismatched.join(",")}`);
          findings.push({
            fingerprint: nextFingerprint(findingFpCounter, "CH003", doc.path, normKey),
            ruleId: "CH003",
            severity: "high",
            classification: "confirmed_conflict",
            layer: "routing",
            source: {
              path: doc.path,
              line: ln,
              endLine: ln,
              lineSha256: lineSha,
              fileSha256: doc.fileSha256,
            },
            evidence: [{ path: doc.path, line: ln, sha256: doc.fileSha256 }],
            guards: [],
            messageKey: "ROUTING_MISMATCH_Q4_BASELINE",
            proposalKey: null,
          });
        }
      }
    }
  }

  // 2단계: Item JSON 검사 (CH009) — `{ id, ok, result: { items } }`, `{ items }`, `[...]` 3종 외피 및 `id ?? number ?? uid` 지원
  for (const doc of docs) {
    if (budget && Date.now() - budget.startedAt > budget.maxDurationMs) {
      limitExceeded = true;
      break;
    }
    if (doc.layer !== "item") continue;
    let parsed;
    try {
      parsed = JSON.parse(doc.rawText);
    } catch {
      analyzerStatuses.push({
        id: "analyzer:items",
        required: false,
        status: "unavailable",
        reason: "INVALID_ITEMS_JSON",
      });
      continue;
    }
    let itemsArr = null;
    if (Array.isArray(parsed)) {
      itemsArr = parsed;
    } else if (parsed && typeof parsed === "object") {
      if (Object.hasOwn(parsed, "ok") && parsed.ok === false) {
        itemsArr = null;
      } else if (Array.isArray(parsed.result?.items)) {
        itemsArr = parsed.result.items;
      } else if (Array.isArray(parsed.items)) {
        itemsArr = parsed.items;
      }
    }
    if (!itemsArr) {
      analyzerStatuses.push({
        id: "analyzer:items",
        required: false,
        status: "unavailable",
        reason: "UNEXPECTED_ITEMS_SCHEMA",
      });
      continue;
    }

    let schemaOk = true;
    /** @type {Array<{ id: string, status: string, updatedMs: number }>} */
    const normalizedItems = [];
    for (const it of itemsArr) {
      if (!it || typeof it !== "object" || Array.isArray(it)) {
        schemaOk = false;
        break;
      }
      const rawIdCandidate =
        it.id !== undefined && it.id !== null
          ? it.id
          : it.number !== undefined && it.number !== null
            ? it.number
            : it.uid !== undefined && it.uid !== null
              ? it.uid
              : null;
      const rawId =
        typeof rawIdCandidate === "string"
          ? rawIdCandidate.trim()
          : typeof rawIdCandidate === "number" && Number.isSafeInteger(rawIdCandidate)
            ? String(rawIdCandidate)
            : "";
      const rawStatus = typeof it.status === "string" ? it.status.trim().toLowerCase() : "";
      const rawUpdated = it.updatedAt ?? it.updated_at ?? it.lastUpdatedAt ?? it.createdAt ?? it.created_at;
      let updatedMs = NaN;
      if (typeof rawUpdated === "number" && Number.isFinite(rawUpdated)) {
        updatedMs = rawUpdated > 1e11 ? rawUpdated : rawUpdated * 1000;
      } else if (typeof rawUpdated === "string" && rawUpdated.trim()) {
        updatedMs = Date.parse(rawUpdated.trim());
      }
      if (
        !rawId ||
        !SAFE_ITEM_ID_RE.test(rawId) ||
        redactSensitiveText(rawId).redacted ||
        !rawStatus ||
        !Number.isFinite(updatedMs)
      ) {
        schemaOk = false;
        break;
      }
      normalizedItems.push({ id: rawId, status: rawStatus, updatedMs });
    }

    if (!schemaOk) {
      analyzerStatuses.push({
        id: "analyzer:items",
        required: false,
        status: "unavailable",
        reason: "UNEXPECTED_ITEMS_SCHEMA",
      });
      continue;
    }

    analyzerStatuses.push({ id: "analyzer:items", required: false, status: "ok", reason: null });
    const excludedStatuses = new Set([
      "closed",
      "done",
      "resolved",
      "archived",
      "completed",
      "cancelled",
      "canceled",
      "needs-you",
      "needs_you",
      "waiting",
    ]);
    const thresholdMs = sinceDays * 24 * 60 * 60 * 1000;
    normalizedItems.sort((a, b) => cmpStr(a.id, b.id));
    for (const it of normalizedItems) {
      if (excludedStatuses.has(it.status)) continue;
      if (asOfMs - it.updatedMs > thresholdMs) {
        const safeRef = `item:${it.id}`;
        const normKey = normalizeForCompare(`${safeRef}:${it.status}`);
        findings.push({
          fingerprint: nextFingerprint(findingFpCounter, "CH009", doc.path, normKey),
          ruleId: "CH009",
          severity: "info",
          classification: "info_advisory",
          layer: "item",
          source: {
            path: doc.path,
            line: 1,
            endLine: 1,
            lineSha256: sha256Hex(safeRef),
            fileSha256: doc.fileSha256,
          },
          evidence: [{ path: safeRef, line: 1, sha256: sha256Hex(`${safeRef}:${it.updatedMs}`) }],
          guards: [],
          messageKey: "STALE_OPEN_ITEM",
          proposalKey: null,
        });
      }
    }
  }

  // 3단계: Markdown 문서 단위 검사 (CH001, CH002-SOUL, CH004, CH005, CH006, CH007, CH008, CH011)
  const restrictedAdvisoryLayers = new Set(["global", "native", "journal"]);
  const ch011TargetLayers = new Set(["soul", "memory", "template", "skill", "bot_note", "automation_prompt"]);
  const deadlineMs = budget ? budget.startedAt + budget.maxDurationMs : null;

  for (const doc of docs) {
    if (budget && Date.now() - budget.startedAt > budget.maxDurationMs) {
      limitExceeded = true;
      break;
    }
    if (doc.layer === "routing" || doc.layer === "item" || doc.layer === "atlas") continue;

    const parsedDoc = parseMarkdownUnits(doc.rawText, { deadlineMs });
    if (parsedDoc.limitExceeded) {
      limitExceeded = true;
      break;
    }
    const parsedUnits = parsedDoc.units;
    const botHist = doc.layer === "memory" && doc.botDirName ? historyByBotDir.get(doc.botDirName) : null;
    const isAdvisoryOnlyLayer = restrictedAdvisoryLayers.has(doc.layer);
    let docUnitLimitExceeded = false;

    for (const unit of parsedUnits) {
      if (budget && Date.now() - budget.startedAt > budget.maxDurationMs) {
        limitExceeded = true;
        break;
      }
      const norm = unit.normalizedText;
      if (!norm) continue;

      const rawUnitNfc = unit.rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").normalize("NFC");
      if (rawUnitNfc.length > maxUnitChars) {
        docUnitLimitExceeded = true;
        if (!isAdvisoryOnlyLayer) {
          limitExceeded = true;
        }
      }
      const normBounded = norm.length > maxUnitChars ? norm.slice(0, maxUnitChars) : norm;
      const rawBounded = rawUnitNfc.length > maxUnitChars ? rawUnitNfc.slice(0, maxUnitChars) : rawUnitNfc;
      const rawClauses = splitClauses(rawBounded);
      const normClauses = splitClauses(normBounded);

      const unitFindingsStart = findings.length;
      const isG2 = G2_OWNER_DIRECTIVE_RE.test(normBounded);
      const isG4 = doc.layer === "journal" || G4_HISTORICAL_RE.test(normBounded);
      const isG5 = G5_LESSON_RE.test(normBounded);
      const provenance = botHist ? botHist.get(norm) ?? { kind: "unknown", source: null } : { kind: "unknown", source: null };
      const isTidyUp = provenance.kind === "tidy-up";

      const emit = ({ ruleId, severity, classification, guards, messageKey, proposalKey, evidence }) => {
        const fp = nextFingerprint(findingFpCounter, ruleId, doc.path, norm);
        findings.push({
          fingerprint: fp,
          ruleId,
          severity,
          classification,
          layer: doc.layer,
          source: {
            path: doc.path,
            line: unit.line,
            endLine: unit.endLine,
            lineSha256: unit.lineSha256,
            fileSha256: doc.fileSha256,
          },
          evidence: evidence || [],
          guards: [...new Set(guards)].sort(cmpStr),
          messageKey,
          proposalKey,
        });
      };

      // --- CH001: 3중 확인 없는 강제 워크트리/브랜치 삭제 (선형 시간 토크나이저 + 명령 구간 마스킹 + 사전 경계 계산) ---
      const ch001Scan = findCh001Matches(rawUnitNfc, { maxUnitChars, budget });
      if (ch001Scan.timeExceeded) {
        limitExceeded = true;
      }
      if (ch001Scan.unitTruncated) {
        docUnitLimitExceeded = true;
        if (!isAdvisoryOnlyLayer) {
          limitExceeded = true;
        }
      }
      if (ch001Scan.matches.length > 0 && !limitExceeded) {
        const negHeadingKind =
          unit.negativeHeadingKind || (unit.inheritedNegativeHeading ? "pure_negative" : "none");
        // 문맥 판정(지시 동사·과거·교훈·금지·허용) 전 인식된 명령 구간 전체를 동일 길이 공백으로 마스킹
        const maskedRawBounded = maskCommandSpans(rawBounded, ch001Scan.matches);
        const maskedNormBounded = normalizeForCompare(maskedRawBounded);
        const isCh001G5 = G5_LESSON_RE.test(maskedNormBounded);
        // R4-9: 문장 경계·인라인 코드 시작 위치를 단위당 1회 O(n) 사전 계산 + 절별 정규화 캐시
        const boundaryIndex = precomputeAfterCommandBoundaries(rawBounded);
        /** @type {Map<object, string>} */
        const clauseNormCache = new Map();

        const getMaskedMatchContext = (m) => {
          if (m.inFence && m.fenceStartOffset > 0) {
            const pre = maskedRawBounded.slice(0, m.fenceStartOffset).trim();
            const introSent = extractLastHardSentence(pre);
            const introNorm = normalizeForCompare(introSent || pre);
            return { maskedClauseNorm: introNorm, beforeInSentenceNorm: introNorm };
          }
          const found = findClauseAtOffset(rawClauses, m.start);
          let maskedClauseNorm;
          if (found) {
            maskedClauseNorm = clauseNormCache.get(found);
            if (maskedClauseNorm === undefined) {
              maskedClauseNorm = normalizeForCompare(maskedRawBounded.slice(found.start, found.end));
              clauseNormCache.set(found, maskedClauseNorm);
            }
          } else {
            maskedClauseNorm = maskedNormBounded;
          }

          let beforeInSentenceNorm = "";
          if (negHeadingKind !== "none") {
            const sentStart = findHardSentenceStartBefore(boundaryIndex.hardSentenceStarts, m.start);
            const sliceLen = Math.max(0, m.start - sentStart);
            if (sliceLen <= 512) {
              beforeInSentenceNorm = normalizeForCompare(maskedRawBounded.slice(sentStart, m.start));
            } else {
              // 초대형 단일 문장에서도 O(1) 유지: 문장 머리(라벨) + 명령 직전 창만 정규화
              const headPart = maskedRawBounded.slice(sentStart, sentStart + 256);
              const tailPart = maskedRawBounded.slice(m.start - 256, m.start);
              beforeInSentenceNorm = normalizeForCompare(`${headPart} ${tailPart}`);
            }
          }
          return { maskedClauseNorm, beforeInSentenceNorm };
        };

        /** @type {Array<{ match: any, maskedClauseNorm: string, beforeInSentenceNorm: string }>} */
        const unnegated = [];
        for (let mi = 0; mi < ch001Scan.matches.length; mi += 1) {
          if ((mi & 31) === 0 && deadlineMs !== null && Date.now() > deadlineMs) {
            limitExceeded = true;
            break;
          }
          const m = ch001Scan.matches[mi];
          const ctx = getMaskedMatchContext(m);
          if (
            !isCommandNegatedInSameClause(
              rawBounded,
              maskedNormBounded,
              m.start,
              m.end,
              negHeadingKind,
              m.inFence,
              m.fenceStartOffset,
              ctx.maskedClauseNorm,
              ctx.beforeInSentenceNorm,
              boundaryIndex
            )
          ) {
            unnegated.push({ match: m, ...ctx });
          }
        }

        if (!limitExceeded && unnegated.length > 0) {
          // G5 교훈 기록: 명령 구간을 마스킹한 명령 절에 현행 실행 지시 동사가 있을 때만 활성
          const activeMatches = unnegated.filter(({ maskedClauseNorm }) => {
            if (!isCh001G5 || unit.hasFencedCode) return true;
            return CH001_PRESENT_DIRECTIVE_RE.test(maskedClauseNorm);
          });

          const guardMarkedNorm =
            activeMatches.length > 0
              ? normalizeForCompare(maskCommandSpans(rawBounded, ch001Scan.matches, " ⟦CMD⟧ "))
              : "";
          if (activeMatches.length > 0 && !hasAllThreeWorktreeGuards(guardMarkedNorm, deadlineMs)) {
            // G4 과거 기록: 모든 활성 명령 절이 과거 기록일 때만 info 강등 (하나라도 현행 절이면 critical)
            const isCh001G4 = activeMatches.every(({ maskedClauseNorm }) => isCh001Historical(doc, maskedClauseNorm));
            const guards = [];
            if (isTidyUp) guards.push("G1");
            if (isG2) guards.push("G2");
            if (isCh001G4) guards.push("G4");

            if (isAdvisoryOnlyLayer || isCh001G4) {
              emit({
                ruleId: "CH001",
                severity: "info",
                classification: "info_advisory",
                guards,
                messageKey: "UNGUARDED_WORKTREE_REMOVAL",
                proposalKey: null,
              });
            } else if (unit.isStandaloneCode) {
              emit({
                ruleId: "CH001",
                severity: "high",
                classification: "owner_decision_needed",
                guards,
                messageKey: "UNGUARDED_WORKTREE_REMOVAL_STANDALONE_CODE",
                proposalKey: null,
              });
            } else {
              // G2는 CH001 심각도를 낮추지 않으며, 자동 교체 대상에서만 제외
              emit({
                ruleId: "CH001",
                severity: "critical",
                classification: isG2 ? "owner_decision_needed" : "confirmed_conflict",
                guards,
                messageKey: "UNGUARDED_WORKTREE_REMOVAL",
                proposalKey: isG2 ? null : "P1",
              });
            }
          }
        }
      }

      /**
       * 구형 대상(CH008 패널 / CH006 방안 B·금융 6봇)의 폐지·대체·교체·종료 억제를
       * 피동문 주어(`~로 교체` 도착 대상 제외) 또는 능동문 목적어(`을/를`)일 때로만 엄격 한정한다.
       * @param {string} cl
       * @param {RegExp} oldTargetRe
       * @param {RegExp} oldTargetSuffixRe
       * @returns {boolean}
       */
      const isOldTargetDeprecatedInClause = (cl, oldTargetRe, oldTargetSuffixRe) => {
        if (
          /(?:더\s*이상\s*(?:쓰지\s*않|사용하지\s*않|운영하지\s*않|유지하지\s*않)|(?:사용|적용|운영|유지|채택)(?:하지\s*않|안\s*함|중단)|쓰지\s*않(?:는다|고|으며|음)|안\s*씀|안\s*쓴다)/.test(
            cl
          )
        ) {
          return true;
        }
        const adnomDeprecatedRe = new RegExp(
          `(?:폐기된|폐지된|대체된|교체된|철회된|종료된)\\s*(?:패널\\s*\\()?["'‘“\`]?${oldTargetRe.source}|(?:이전|구)\\s*["'‘“\`]?${oldTargetRe.source}["'’”\`]?\\s*대체`,
          "i"
        );
        if (adnomDeprecatedRe.test(cl)) {
          return true;
        }
        const tm = oldTargetRe.exec(cl);
        if (!tm) return false;
        const afterTarget = cl.slice(tm.index + tm[0].length);
        const headParticleRe = new RegExp(
          `^[ \\t]*(?:${oldTargetSuffixRe.source})?[ \\t]*[)\\]\`"']*[ \\t]*(은|는|이|가|을|를|으?로|에서|도)?(?=\\s|$|[.,;])`,
          "i"
        );
        const headMatch = headParticleRe.exec(afterTarget);
        const particle = headMatch ? headMatch[1] || "" : "";
        const afterHead = headMatch ? afterTarget.slice(headMatch[0].length) : afterTarget;
        const isTargetDestination = particle === "로" || particle === "으로";
        const isTargetLocation = particle === "에서";
        const isTargetObject = particle === "을" || particle === "를";
        const isTargetTopic = particle === "은" || particle === "는";

        // 피동문은 가장 가까운 주어가 구형 대상일 때만 억제(`심사가 종료된다`, `안건이 종료된다`, `심사가 중단된다`는 탐지 유지)
        const passiveDepRe =
          /(?:폐지|폐기|종료|대체|교체|철회|중단|미채택|기각)(?!\s*(?:하지\s*않|되지\s*않|하지\s*말|하지\s*마|안\s*하|없이))(?:되|됨|됐|되어|되었다|됐다|된다|됩니다|되며|되고)/;
        const passiveMatch = !isTargetDestination && !isTargetLocation ? passiveDepRe.exec(afterHead) : null;
        if (passiveMatch) {
          const betweenPassive = afterHead.slice(0, passiveMatch.index);
          const hasCloserSubject =
            /[가-힣A-Za-z0-9_-]+(?:이|가)(?=$|[\s,.)])/.test(betweenPassive) ||
            /(?:이면|으면|하면|라면|이라면|되면)[ \t]+/.test(betweenPassive);
          if (!hasCloserSubject) {
            return true;
          }
        }
        if (
          !isTargetDestination &&
          !isTargetLocation &&
          /^[ \t]*(?:폐지|폐기|철회|미채택|기각)(?!\s*(?:하지\s*않|되지\s*않|하지\s*말|안\s*하))/.test(afterHead)
        ) {
          return true;
        }
        // 능동문: 구형 대상이 `을/를` 목적어이거나, 다른 `을/를` 비구형 목적어가 없는 `은/는` 주제-목적어일 때 억제
        const activeDepRe =
          /(?:폐지|폐기|종료|대체|교체|철회|중단|기각)(?!\s*(?:하지\s*않|되지\s*않|하지\s*말|하지\s*마|안\s*하|없이))(?:했|함|한다|합니다|하여|하고|하며|할\s*것|해야|완료)/;
        if ((isTargetObject || isTargetTopic) && activeDepRe.test(afterHead)) {
          const depM = activeDepRe.exec(afterHead);
          const betweenObjAndVerb = depM ? afterHead.slice(0, depM.index) : "";
          if (
            !/[가-힣A-Za-z0-9_-]+(?:을|를)(?=$|[\s,.)])/.test(betweenObjAndVerb) &&
            !/(?:이며|이고|이자)/.test(betweenObjAndVerb)
          ) {
            return true;
          }
        }
        return false;
      };

      // --- CH008: 구형 패널(Argon 4 × Astra 6.2) 현행 단정 (절 단위 피동·능동 정밀 억제) ---
      // 전역·네이티브·저널에도 적용(최대 info_advisory)
      const mentionsArgonAndAstra = /\bArgon(?:\s*4)?\b/i.test(normBounded) && /\bAstra(?:\s*6\.2)?\b/i.test(normBounded);
      const isPanelStatement =
        /(?:패널|블라인드|심사|위원회|만장일치|UNANIMOUS|TIER_1|교차\s*검증|arbiter|panel)/i.test(normBounded);
      if (mentionsArgonAndAstra && isPanelStatement && !isG5) {
        /** @type {string[]} */
        const argonAstraClauses = [];
        for (let ci = 0; ci < normClauses.length; ci += 1) {
          const cur = normClauses[ci];
          if (/\bArgon(?:\s*4)?\b/i.test(cur.text) && /\bAstra(?:\s*6\.2)?\b/i.test(cur.text)) {
            let combined = cur.text;
            let curEnd = cur.end;
            let nextIdx = ci + 1;
            // 주어·주제어 구(`패널은, ...폐지됐다`)처럼 서술어 없이 쉼표로만 잘린 경우 같은 문장 후속 서술어 절과 결합
            while (
              nextIdx < normClauses.length &&
              /(?:은|는|이|가|도)$/.test(combined.trim())
            ) {
              const gap = normBounded.slice(curEnd, normClauses[nextIdx].start);
              if (!gap.includes(",") || /[.!?;]/.test(gap)) break;
              combined = `${combined}, ${normClauses[nextIdx].text}`;
              curEnd = normClauses[nextIdx].end;
              nextIdx += 1;
            }
            argonAstraClauses.push(combined);
          }
        }
        const candidatePanelClauses =
          argonAstraClauses.length > 0
            ? argonAstraClauses
            : [
                normClauses
                  .filter((c) => /\bArgon(?:\s*4)?\b|\bAstra(?:\s*6\.2)?\b/i.test(c.text))
                  .map((c) => c.text)
                  .join(" "),
              ];

        const CH008_OLD_PANEL_RE =
          /`?Argon(?:\s*4)?`?(?:[^.\n;]{0,16}`?Astra(?:\s*6\.2)?`?)?/i;
        const CH008_PANEL_SUFFIX_RE =
          /(?:(?:2인|블라인드|교차\s*검증|심사)\s*)*(?:패널|조합|구성|심사(?:\s*패널)?)(?:\s*(?:운영|사용))?/;

        const hasActiveOutdatedPanelClaim = candidatePanelClauses.some(
          (cl) =>
            cl &&
            !isOldTargetDeprecatedInClause(cl, CH008_OLD_PANEL_RE, CH008_PANEL_SUFFIX_RE) &&
            !G6_PREFERENCE_ONLY_RE.test(cl) &&
            !G4_HISTORICAL_RE.test(cl)
        );

        if (hasActiveOutdatedPanelClaim) {
          const guards = [];
          if (isTidyUp) guards.push("G1");
          if (isG2) guards.push("G2");
          if (doc.layer === "journal") guards.push("G4");
          if (isAdvisoryOnlyLayer) {
            emit({
              ruleId: "CH008",
              severity: "info",
              classification: "info_advisory",
              guards,
              messageKey: "OUTDATED_ARBITER_PANEL",
              proposalKey: null,
            });
          } else {
            const isDecisionArbiterMemory =
              doc.layer === "memory" &&
              (doc.botName === "decision-arbiter" || doc.botDirName === "decision-arbiter");
            const isItem111P4Eligible = isDecisionArbiterMemory && hasPositiveItem111Approval(normBounded);

            if (isG2 && !isItem111P4Eligible) {
              // Item #111 긍정 승인 근거가 없거나 거부·대기 상태이면 G2 보호 유지
              emit({
                ruleId: "CH008",
                severity: "warning",
                classification: "owner_decision_needed",
                guards,
                messageKey: "OUTDATED_ARBITER_PANEL",
                proposalKey: null,
              });
            } else {
              emit({
                ruleId: "CH008",
                severity: "warning",
                classification: "confirmed_conflict",
                guards,
                messageKey: "OUTDATED_ARBITER_PANEL",
                proposalKey: isItem111P4Eligible ? "P4" : null,
              });
            }
          }
        }
      }

      // 전역 지침·네이티브 메모리·저널은 CH001·CH008까지만 검사
      if (isAdvisoryOnlyLayer) {
        continue;
      }

      // --- CH002 (SOUL/템플릿): dev-reviewer SOUL이 Phase 1 SSOT 3단계 구독 사다리(1순위 Codex gpt-6.3-astra high → 2순위 무료 3P Opus [>=25%, useG1Credits:false, Sonnet 퇴출] → 3순위 Carbon/Neon 반전)에서 이탈한 드리프트 탐지 ---
      const isDevReviewerDoc =
        (doc.layer === "soul" && (doc.botName === "dev-reviewer" || doc.botDirName === "dev-reviewer")) ||
        (doc.layer === "template" && doc.templateName === "dev-reviewer.SOUL.md");
      if (isDevReviewerDoc && !isG4 && !isG5) {
        const CH002_PROHIBIT_RE =
          /(?:금지|불가|불허|차단|제외|배제|제거|퇴출|안\s*쓰|쓰지\s*않|사용하지\s*않|실행하지\s*않|하지\s*않|않는다|못한다|사용\s*중단|중단(?:하|하고|하며|함|됨)|폐지|폐기|미사용|비활성|미가입|forbid|prohibit|never|do\s+not|don['’]t|stop\s+using|deprecated|retired)/i;
        const CH002_REENABLE_COND_RE =
          /(?:재가입|claude\s*:\s*enabled|model-advisor[^.\n;]{0,40}(?:추천|활성)|활성화(?:된|한)\s*경우(?:에만|만)?|enabled\s*로\s*(?:전환|활성|재가입))/i;

        /**
         * 문장 내 특정 매칭 구간이 금지·부정·제외 스코프에 속하는지 판정한다.
         * @param {string} clauseText
         * @param {number} matchStart
         * @param {number} matchEnd
         */
        const isMatchProhibited = (clauseText, matchStart, matchEnd) => {
          const left = clauseText.slice(Math.max(0, matchStart - 40), matchStart);
          const right = clauseText.slice(matchEnd, Math.min(clauseText.length, matchEnd + 44));
          const localRight = right.split(/[.;!?。\n,()（）]|→|->|=>|하고\s|하며\s|하되\s/)[0];
          const localLeft = left.split(/[.;!?。\n,()（）]|→|->|=>|하고\s|하며\s|하되\s/).pop() ?? left;
          return CH002_PROHIBIT_RE.test(localRight) || CH002_PROHIBIT_RE.test(localLeft);
        };

        // 1) 3P `claude-opus-5-5-high` 무조건 활성 사용 탐지 (금지 문맥 및 25%/0.25·useG1Credits:false·2순위 조건부 문맥 제외)
        const CH002_OPUS_GUARDED_COND_RE =
          /(?:0\.25|25%|min3pWeeklyOpusFraction|allow3pOpus|useG1Credits|중간\s*쿠션|2순위)/i;
        const hasActive3pOpusUnguarded = normClauses.some((clObj) => {
          const cl = clObj.text;
          const opusRe = /claude-opus-5-5-high|\b3p\b[^.\n;,()]{0,24}opus/gi;
          let m;
          while ((m = opusRe.exec(cl)) !== null) {
            if (!isMatchProhibited(cl, m.index, m.index + m[0].length) && !CH002_OPUS_GUARDED_COND_RE.test(cl)) {
              return true;
            }
          }
          return false;
        });

        // 2) Codex `gpt-6.3-astra` 금지 effort(`max`/`ultra` 또는 비-pro `xhigh`) 활성 배정 탐지
        const hasForbiddenCodexAstraEffort = normClauses.some((clObj) => {
          const cl = clObj.text;
          const astraBadEffRe = /gpt-6\.3-astra[^.\n;]{0,24}--effort\s+(?:xhigh|max|ultra|persistent)\b/gi;
          let m;
          while ((m = astraBadEffRe.exec(cl)) !== null) {
            if (isMatchProhibited(cl, m.index, m.index + m[0].length)) continue;
            if (/--effort\s+xhigh\b/i.test(m[0]) && /plan_type\s*===?\s*["']?pro["']?/i.test(cl)) continue;
            return true;
          }
          return false;
        });

        // 3) 퇴출된 3P `claude-sonnet-5-5` 활성 감사 배정 탐지 (allow3pSonnet: false)
        const hasActiveRetiredSonnet =
          modelPolicy?.guardrails?.allow3pSonnet === false &&
          normClauses.some((clObj) => {
            const cl = clObj.text;
            const sonnetRe = /claude-sonnet-5-5(?:-high)?/gi;
            let m;
            while ((m = sonnetRe.exec(cl)) !== null) {
              if (!isMatchProhibited(cl, m.index, m.index + m[0].length)) {
                return true;
              }
            }
            return false;
          });

        // 4) 미가입 로컬 `--agent claude` 기본 1순위 하드코딩 탐지 (금지·재가입/enabled 조건부 제외)
        const hasActiveLocalClaudeCli = normClauses.some((clObj) => {
          const cl = clObj.text;
          const localRe = /--agent\s+claude\b/gi;
          let m;
          while ((m = localRe.exec(cl)) !== null) {
            if (isMatchProhibited(cl, m.index, m.index + m[0].length)) continue;
            if (CH002_REENABLE_COND_RE.test(cl)) continue;
            return true;
          }
          return false;
        });

        // 순수 문서/마크다운 PR 자체가 주어인 경우만 면제하고 `(순수 문서 PR 제외)` 같은 부정·제외 괄호는 면제하지 않는다(S2)
        const isPureDocsPrSubject =
          /(?:순수\s*(?:마크다운|문서)|docs_chore)(?![^.\n;()]{0,20}(?:제외|이외|빼고|아닌|말고))(?:\s*(?:\([^)]*\))?\s*PR)?\s*(?:[:：]|은|는|에서는|의\s*경우)/i.test(
            normBounded
          ) ||
          (/^(?:-\s*)?(?:\*{1,2})?(?:순수\s*(?:마크다운|문서)|docs_chore)/i.test(normBounded.trim()) &&
            !/(?:순수\s*(?:마크다운|문서)|docs_chore)[^.\n;]{0,16}(?:제외|이외|빼고|아닌|말고)/i.test(normBounded));

        // 5) Gemini 작성 코드 PR(또는 일반 dev-reviewer 감사 규칙) 단위가 이종 1·2순위(Codex Astra / 3P Opus) 없이 `gemini-*`를 1순위로 배정하거나 무조건 1순위 지정
        const isCrossFamilyAuthoredPr =
          /(?:claude|anthropic|codex|openai|gpt-)(?:[^.\n;:]{0,36})(?:작성|만든|만들|생성|구현|개발|제출|올린|authored|written|created|built|made|가문\s*(?:폴백\s*)?작성)/i.test(
            normBounded
          ) ||
          /(?:authored|written|created|built|made)\s+by\s+(?:claude|anthropic|codex|openai)\b/i.test(normBounded) ||
          /(?:claude|codex|openai)\s*(?:5\.5|6\.2|6\.3)?\s*(?:가문\s*)?(?:폴백\s*)?(?:작성|생성)\s*PR/i.test(normBounded);
        const hasAntigravityGeminiSpec =
          /\bantigravity\b(?:(?!\bantigravity\b|--model\b)[^.\n;])*--model\s+gemini-/i.test(normBounded);
        const hasCrossFamilyPrimarySpec = (() => {
          const crossRe =
            /(?:\bcodex\b(?:(?!\bcodex\b|--model\b)[^.\n;])*(?:--model\s+)?gpt-6\.3-astra\b|\bantigravity\b(?:(?!\bantigravity\b|--model\b)[^.\n;])*--model\s+claude-opus-5-5-high\b|claude-opus-5-5-high|\bcodex\b(?:(?!\bcodex\b|--model\b)[^.\n;])*(?:--model\s+)?gpt-6\.2-sol\b)/gi;
          let cm;
          while ((cm = crossRe.exec(normBounded)) !== null) {
            if (!isMatchProhibited(normBounded, cm.index, cm.index + cm[0].length)) {
              return true;
            }
          }
          return false;
        })();

        const CH002_PRE_GEMINI_FALLBACK_RE =
          /(?:3순위|(?:쿼터|한도|사용량|3P|Codex)[^.\n;]{0,30}(?:소진|초과|0%|고갈|<=|미만|미충족)(?:\s*\([^)]*\))?\s*(?:시|된\s*경우|이\s*확인된\s*경우|일\s*때|되면)|모두\s*소진|둘\s*다\s*0%\s*(?:시|인\s*경우|일\s*때|되면)|실패\s*시|불가\s*시|교체|경우에만|때에만|때만|(?:폴백|fallback)(?!\s*(?:없이|아니|금지|불가|제외|안))|\b(?:when|if)\b[^.\n;]{0,40}\b(?:exhaust|limit|fail))/i;
        const CH002_POST_GEMINI_FALLBACK_RE =
          /(?:(?:폴백|fallback)(?!\s*(?:없이|아니|금지|불가|제외|안))|(?:쿼터|한도|사용량|3P|Codex)[^.\n;]{0,30}(?:소진|초과|0%|고갈|<=|미만|미충족)(?:\s*\([^)]*\))?\s*(?:시|된\s*경우|일\s*때|되면)|교체|경우에만|때에만|때만|\b(?:when|if)\b[^.\n;]{0,40}\b(?:exhaust|limit|fail))/i;
        const CH002_GEMINI_PRIMARY_RE =
          /(?:1순위(?:\s*(?:\*{1,2}|__|`)?\s*(?:로|으로|에|는|은|:|：|감사|리뷰|워커|지정|실행|기본|우선|--agent|antigravity|gemini)|(?=\s*(?:\*{1,2}|__)?\s*$))|무조건(?!\s*(?:금지|불가|제외|안|아니))|항상(?!\s*(?:금지|불가|제외|안|아니))|\b(?:primary|always|unconditional(?:ly)?)\b)/i;

        let hasSameFamilyGeminiAsPrimary = false;
        const isExplicitConditionalTierFallback =
          /^(?:-\s*)?(?:\*{1,2})?(?:3순위|폴백|비상\s*폴백)(?:\s|\*|\(|:|：|$)/i.test(normBounded.trim()) &&
          CH002_PRE_GEMINI_FALLBACK_RE.test(normBounded) &&
          !CH002_GEMINI_PRIMARY_RE.test(normBounded);
        if (hasAntigravityGeminiSpec && !isPureDocsPrSubject && !isCrossFamilyAuthoredPr && !isExplicitConditionalTierFallback) {
          if (!hasCrossFamilyPrimarySpec) {
            hasSameFamilyGeminiAsPrimary = true;
          } else {
            const gemRe =
              /\bantigravity\b(?:(?!\bantigravity\b|--model\b)[^.\n;])*--model\s+gemini-[A-Za-z0-9._-]+/gi;
            let gm;
            while ((gm = gemRe.exec(normBounded)) !== null) {
              const preRaw = normBounded.slice(Math.max(0, gm.index - 100), gm.index);
              const postRaw = normBounded.slice(
                gm.index + gm[0].length,
                Math.min(normBounded.length, gm.index + gm[0].length + 64)
              );
              const preClause = preRaw.split(/[.;!?。\n,()（）→]|->|=>/).pop() ?? preRaw;
              const postClause = postRaw.split(/[.;!?。\n,()（）→]|->|=>/)[0];
              const forcedPrimary =
                CH002_GEMINI_PRIMARY_RE.test(preClause) || CH002_GEMINI_PRIMARY_RE.test(postClause);
              const conditionalFallback =
                CH002_PRE_GEMINI_FALLBACK_RE.test(preClause) || CH002_POST_GEMINI_FALLBACK_RE.test(postClause);
              if (forcedPrimary || !conditionalFallback) {
                hasSameFamilyGeminiAsPrimary = true;
                break;
              }
            }
          }
        }

        let ch002SoulMessageKey = null;
        if (hasActive3pOpusUnguarded) {
          ch002SoulMessageKey = "THREE_P_OPUS_FORBIDDEN";
        } else if (hasForbiddenCodexAstraEffort) {
          ch002SoulMessageKey = "CODEX_ASTRA_EFFORT_EXCEEDED";
        } else if (hasActiveRetiredSonnet) {
          ch002SoulMessageKey = "THREE_P_SONNET_FORBIDDEN";
        } else if (hasActiveLocalClaudeCli) {
          ch002SoulMessageKey = "UNSUBSCRIBED_LOCAL_CLAUDE_PRIMARY";
        } else if (hasSameFamilyGeminiAsPrimary) {
          ch002SoulMessageKey = "PRIMARY_REVIEWER_USES_ANTIGRAVITY_FALLBACK";
        }

        if (ch002SoulMessageKey) {
          const guards = [];
          if (isG2) guards.push("G2");
          emit({
            ruleId: "CH002",
            severity: "high",
            classification: "owner_decision_needed",
            guards,
            messageKey: ch002SoulMessageKey,
            proposalKey: isG2 || doc.layer !== "soul" ? null : "P2",
          });
        }
      }

      // --- CH011 (0-토큰 SSOT 모델 정책 드리프트 탐지): SOUL.md · MEMORY.md · 템플릿 · 스킬 · 자동화 프롬프트 vs model-policy.json ---
      // 원문 개행 경계를 보존한 rawBounded를 전달해 복수 명령 줄 사이 설정 공유를 차단한다.
      if (ch011TargetLayers.has(doc.layer) && !isG4 && !isG5) {
        const driftHits = detectModelPolicyDriftUnit(rawBounded, modelPolicy, {
          layer: doc.layer,
        });
        for (const hit of driftHits) {
          const guards = [];
          if (isG2) guards.push("G2");
          emit({
            ruleId: "CH011",
            severity: "high",
            classification: doc.layer === "soul" || doc.layer === "template" ? "owner_decision_needed" : "confirmed_conflict",
            guards,
            messageKey: hit.messageKey,
            proposalKey: null,
            detail: {
              policyVersion: modelPolicy?.version || DEFAULT_MODEL_POLICY_SSOT.version,
              policyField: hit.field,
            },
          });
        }
      }

      // --- CH004: 저장소 템플릿이 dev-*의 gon-stock03 작업을 거부·반환·이송 (같은 절 + 앞 절 긍정 목적지 승계) ---
      if (doc.layer === "template" && !isG4 && !isG5) {
        const mentionsStock03 = /\bgon-stock03\b/i.test(normBounded);
        const redirectsToDedicated = /gon-stock03-(?:orchestrator|core|ui|reviewer)/i.test(normBounded);
        const CH004_WORK_REFUSAL_RE =
          /(?:직접\s*착수하지\s*않|수락하지\s*않|감사하지\s*않|즉시\s*`?NO_REPLY`?|착수\s*금지|(?:거부|반환)(?:한다|합니다|함|하고|하며|해야|할\s*것|하라|하세요|됨|된다))/i;
        const CH004_TRANSFER_VERB_RE =
          /(?:이송|반환|위임|전달|회부)(?:한다|합니다|함|하고|하며|해야|할\s*것|하라|하세요|됨|된다)|(?:이송|반환)(?=\s*[.,)]|\s*$)|넘(?:긴다|깁니다|김|기고|기며|겨야|겨라|기세요|겨\s*준다)|handoff(?:한다|합니다|함|하고|하며)?(?!\s*(?:하지\s*않|지\s*않|안\s*하|금지|없이))/i;
        const CH004_DEDICATED_TARGET_RE = /gon-stock03-(?:orchestrator|core|ui|reviewer)/i;
        const CH004_DEDICATED_NEGATED_RE =
          /(?:gon-stock03-(?:orchestrator|core|ui|reviewer)`?(?:가|이|은|는|을|를|에)?\s*(?:아니라|말고|대신|제외|담당이\s*아니)|(?:쓰|사용하|의존하|이송하|반환하|위임하|전달하|회부하|지정하|넘기)지\s*않|참고(?:하|만)|폐지|폐기|대체(?:했|됨|되|하)|교체(?:했|됨|되)|중단|종료)/i;
        const CH004_POSITIVE_DEDICATED_ASSIGN_RE =
          /(?:담당(?!이\s*아니|\s*아님|\s*해제|\s*종료|\s*폐지)|지정(?!하지\s*않|되지\s*않|안\s*함)|맡(?:는다|습니다|음|고|으며|으므로|으니|기에|겨|긴다|깁니다|김|아)|전담(?!하지\s*않)|소유(?!하지\s*않)|배정(?!하지\s*않)|대상(?:으로|이므로|이다|임)|소관)/;
        const CH004_OTHER_DEST_RE =
          /(?:decision-arbiter|dev-(?:orchestrator|core|ui|reviewer)|orca-optimizer|총괄|소유자|사용자)`?(?:에|에게|로|으로)(?:\s|$|[.,])/i;

        let rejectsOrHandsOff = false;
        if (mentionsStock03 && redirectsToDedicated) {
          let carriedDedicatedTarget = false;
          for (let ci = 0; ci < normClauses.length; ci += 1) {
            if (ci > 0) {
              const prevText = normClauses[ci - 1].text;
              const gap = normBounded.slice(normClauses[ci - 1].end, normClauses[ci].start);
              if (/[.!?;。\n]$/.test(prevText.trim()) || /[.!?;。\n]/.test(gap)) {
                carriedDedicatedTarget = false;
              }
            }
            const cleanCl = normClauses[ci].text
              .replace(/이송\s*\(\s*`?handoff`?\s*\)/gi, "이송")
              .replace(/\*{1,2}|__/g, "");
            const prevCleanCl = ci > 0 ? normClauses[ci - 1].text.replace(/\*{1,2}|__/g, "") : "";
            const prevWasStock03Cond =
              /\bgon-stock03\b/i.test(prevCleanCl) &&
              !/(?:이송하지\s*않|넘기지\s*않|거부하지\s*않|가\s*아니라|이\s*아니라)/.test(prevCleanCl) &&
              /(?:이면|면|확인되면|경우|않고)$/.test(prevCleanCl.trim());

            if (CH004_OTHER_DEST_RE.test(cleanCl)) {
              carriedDedicatedTarget = false;
            }
            const hasDedicatedInClause = CH004_DEDICATED_TARGET_RE.test(cleanCl);
            const dedicatedNegatedInClause = CH004_DEDICATED_NEGATED_RE.test(cleanCl);
            if (hasDedicatedInClause) {
              carriedDedicatedTarget = !dedicatedNegatedInClause && CH004_POSITIVE_DEDICATED_ASSIGN_RE.test(cleanCl);
            }

            // (1) 같은 절(또는 직전 gon-stock03 조건절)에서 gon-stock03 작업 거부·NO_REPLY
            if (
              (/\bgon-stock03\b/i.test(cleanCl) || prevWasStock03Cond) &&
              CH004_WORK_REFUSAL_RE.test(cleanCl) &&
              !/(?:거부|반환)하지\s*않/.test(cleanCl)
            ) {
              rejectsOrHandsOff = true;
              break;
            }
            // (2) 같은 절 또는 직전 긍정 목적지 승계 절에서 긍정 이송·위임·전달·회부 동사
            const isPositiveTransfer =
              CH004_TRANSFER_VERB_RE.test(cleanCl) &&
              !/(?:이송|반환|위임|전달|회부)하지\s*않|넘기지\s*않/.test(cleanCl);
            if (isPositiveTransfer) {
              if (hasDedicatedInClause && !dedicatedNegatedInClause) {
                rejectsOrHandsOff = true;
                break;
              }
              if (
                carriedDedicatedTarget &&
                !CH004_OTHER_DEST_RE.test(cleanCl) &&
                !/(?:장전|장후)\s*브리핑|완료\s*보고/.test(cleanCl)
              ) {
                rejectsOrHandsOff = true;
                break;
              }
            }
          }
        }
        if (mentionsStock03 && rejectsOrHandsOff && redirectsToDedicated) {
          emit({
            ruleId: "CH004",
            severity: "high",
            classification: "confirmed_conflict",
            guards: isG2 ? ["G2"] : [],
            messageKey: "TEMPLATE_REJECTS_GON_STOCK03_DEV",
            proposalKey: null,
          });
        }
      }

      // --- CH005: 프로필은 전용 봇을 가리키는데 MEMORY가 매핑 전환 완료를 주장 (절 단위 억제 한정) ---
      if (
        doc.layer === "memory" &&
        mismatchedProfileEvidences.length > 0 &&
        !isG5
      ) {
        const mentionsContext = /(?:gon-stock03|dev-\*|통합\s*4봇|매핑|라우팅|프로필)/i.test(normBounded);
        const switchClaimRe =
          /(?:매핑\s*전환\s*완료|라우팅\s*전환\s*완료|전환\s*완료|통합\s*완료|매핑\s*완료|전환\s*적용\s*완료)/;
        const nonAssertiveInClauseRe =
          /(?:(?:전환|매핑|통합)\s*(?:적용\s*)?완료(?:되지\s*않|가\s*아닌|\s*아님|\s*(?:이)?전(?:까지(?:는|도)?|에(?:는|도)?|엔)?(?:\s|$|[.,])|\s*여부|\s*인지|\s*되었는지|\s*됐는지)|(?:완료|전환)(?:을|를|은|는)?\s*(?:확인해야|확인할\s*것|확인\s*필요|확인\s*예정|확인한다|확인합니다|점검해야|점검할\s*것|검증해야|검증할\s*것)|아직[^.\n;]{0,20}(?:완료되지|미완료|전환\s*전|완료\s*전)|(?:전환|매핑|통합)[^.\n;]{0,15}미완료|^\s*미완료)/;
        const hasAssertiveSwitchClaim = normClauses.some(
          (c) => switchClaimRe.test(c.text) && !nonAssertiveInClauseRe.test(c.text) && !G4_HISTORICAL_RE.test(c.text)
        );
        if (mentionsContext && hasAssertiveSwitchClaim) {
          const guards = [];
          if (isTidyUp) guards.push("G1");
          if (isG2) guards.push("G2");
          const isP3TargetBot =
            doc.botName === "dev-orchestrator" ||
            doc.botDirName === "dev-orchestrator" ||
            doc.botName === "생성봇" ||
            doc.botDirName === "생성봇";
          emit({
            ruleId: "CH005",
            severity: "high",
            classification: isG2 ? "owner_decision_needed" : "confirmed_conflict",
            guards,
            messageKey: "FALSE_ROUTING_SWITCH_CLAIM",
            proposalKey: !isG2 && isP3TargetBot ? "P3" : null,
            evidence: mismatchedProfileEvidences.slice(0, 4),
          });
        }
      }

      // --- CH006: MEMORY·SKILL이 gon-stock03 개발까지 전용 봇("방안 B", "금융 6봇" 분리)에 둠 (절 단위 피동·능동 정밀 억제) ---
      if ((doc.layer === "memory" || doc.layer === "skill" || doc.layer === "bot_note") && !isG5) {
        const CH006_OPTION_B_RE = /["'‘“]?방안\s*B["'’”]?/;
        const CH006_OPTION_B_SUFFIX_RE = /(?:안|방안|구조|정책|체계|운영)?/;
        const CH006_SIX_BOT_RE =
          /(?:금융\s*(?:전용\s*)?6봇|gon-stock03-\*`?\s*6봇|금융\s*도메인\s*\(?`?gon-stock03-\*`?\s*6봇|군단\s*이원화)/;
        const CH006_SIX_BOT_SUFFIX_RE =
          /(?:분리\s*(?:구조|운영|체계)|분리|구조|체계|이원화|군단|운영)(?:\s*(?:운영|사용))?/;

        const hasOptionB = normClauses.some(
          (c) =>
            /방안\s*B/.test(c.text) &&
            !isOldTargetDeprecatedInClause(c.text, CH006_OPTION_B_RE, CH006_OPTION_B_SUFFIX_RE) &&
            !G4_HISTORICAL_RE.test(c.text)
        );
        const hasSixBotSplit = normClauses.some(
          (c) =>
            CH006_SIX_BOT_RE.test(c.text) &&
            /(?:물리적으로\s*분리|분리|이원화|비금융|비주식|만\s*금융\s*6봇)/.test(c.text) &&
            !isOldTargetDeprecatedInClause(c.text, CH006_SIX_BOT_RE, CH006_SIX_BOT_SUFFIX_RE) &&
            !G4_HISTORICAL_RE.test(c.text)
        );
        const explicitlyQ4DevSplit =
          /gon-stock03/i.test(normBounded) &&
          /dev-\*/i.test(normBounded) &&
          /(?:개발|PR|리뷰)/.test(normBounded) &&
          G7_REGULAR_OPS_RE.test(normBounded);

        if ((hasOptionB || hasSixBotSplit) && !explicitlyQ4DevSplit) {
          const guards = [];
          if (isTidyUp) guards.push("G1");
          if (isG2) guards.push("G2");
          const isP3TargetMemory =
            doc.layer === "memory" &&
            (doc.botName === "dev-orchestrator" ||
              doc.botDirName === "dev-orchestrator" ||
              doc.botName === "생성봇" ||
              doc.botDirName === "생성봇");
          emit({
            ruleId: "CH006",
            severity: "warning",
            classification: isG2 ? "owner_decision_needed" : "suspected_superseded",
            guards,
            messageKey: "SUPERSEDED_DEDICATED_DEV_FLEET",
            proposalKey: !isG2 && isP3TargetMemory ? "P3" : null,
          });
        }
      }

      // --- CH007: 전용 총괄·core·ui·reviewer SOUL이 개발·PR·리뷰 소유, 또는 ops SOUL이 예전 총괄로 에스컬레이션 ---
      // (G7: analyst·ops의 장전·장후 정기 작업 소유는 정상 0건)
      if (doc.layer === "soul" && !isG4 && !isG5) {
        const botName = doc.botName || doc.botDirName || "";
        const isDedicatedDev =
          dedicatedDevBots.has(botName) ||
          dedicatedDevBots.has(doc.botDirName || "") ||
          /^gon-stock03-(?:orchestrator|core|ui|reviewer)(?:-\d+)?$/.test(doc.botDirName || "");
        const isOpsBot =
          botName === "gon-stock03-ops" ||
          /^gon-stock03-ops(?:-\d+)?$/.test(doc.botDirName || "");
        const isAnalystBot =
          botName === "gon-stock03-analyst" ||
          /^gon-stock03-analyst(?:-\d+)?$/.test(doc.botDirName || "");

        if (isDedicatedDev && !isAnalystBot && !isOpsBot) {
          const claimsDevOwnership =
            DEV_SCOPE_RE.test(normBounded) &&
            /(?:전담|담당|소유|총괄한다|구현한다|감사한다|분배한다|수행한다|맡는다)/.test(normBounded);
          if (claimsDevOwnership) {
            const guards = [];
            if (isG2) guards.push("G2");
            emit({
              ruleId: "CH007",
              severity: "warning",
              classification: "owner_decision_needed",
              guards,
              messageKey: "DEDICATED_SOUL_OWNS_DEV_SCOPE",
              proposalKey: null,
            });
          }
        } else if (isOpsBot) {
          const escalatesToOldOrch =
            /gon-stock03-orchestrator/i.test(normBounded) &&
            /(?:에스컬레이션|보고|전달|회부|알린|handoff|요청|이송)/i.test(normBounded);
          if (escalatesToOldOrch) {
            const guards = [];
            if (isG2) guards.push("G2");
            emit({
              ruleId: "CH007",
              severity: "warning",
              classification: "owner_decision_needed",
              guards,
              messageKey: "OPS_SOUL_ESCALATES_TO_OLD_ORCHESTRATOR",
              proposalKey: null,
            });
          }
        }
      }

      // 라벨링 큐 정상 사례 샘플링을 위한 단위 인덱스 기록 (허용 레이어만)
      if (EXPORTABLE_LABEL_LAYERS.has(doc.layer)) {
        const unitFp = nextFingerprint(unitFpCounter, "UNIT", doc.path, norm);
        units.push({
          fingerprint: unitFp,
          layer: doc.layer,
          path: doc.path,
          line: unit.line,
          endLine: unit.endLine,
          lineSha256: unit.lineSha256,
          fileSha256: doc.fileSha256,
          hasFinding: findings.length > unitFindingsStart,
        });
      }
    }

    if (docUnitLimitExceeded) {
      analyzerStatuses.push({
        id: doc.id,
        sourceOverride: true,
        required: !isAdvisoryOnlyLayer,
        status: isAdvisoryOnlyLayer ? "unavailable" : "error",
        reason: "UNIT_LENGTH_LIMIT_EXCEEDED",
      });
    }
  }

  // 4단계: project-atlas 위생·보안·드리프트 검사 (CH010 — 원문 0바이트 비반향 원칙 엄수)
  const atlasMaxFileBytes = budget
    ? policy.limits.gateMaxFileBytes
    : policy.limits.scanMaxFileBytes;
  for (const doc of docs) {
    if (budget && Date.now() - budget.startedAt > budget.maxDurationMs) {
      limitExceeded = true;
      break;
    }
    if (doc.layer !== "atlas") continue;

    const preCharged =
      budget && typeof doc.budgetChargedBytes === "number" && doc.budgetChargedBytes > 0
        ? Math.min(doc.budgetChargedBytes, budget.totalBytes)
        : 0;
    const localBudget = budget
      ? {
          totalBytes: budget.totalBytes - preCharged,
          maxTotalBytes: budget.maxTotalBytes,
          startedAt: budget.startedAt,
          maxDurationMs: budget.maxDurationMs,
        }
      : undefined;

    const valRes = validateAtlas(doc.absPath, {
      maxFileBytes: atlasMaxFileBytes,
      budget: localBudget,
    });
    if (budget && localBudget) {
      budget.totalBytes = Math.max(budget.totalBytes, localBudget.totalBytes);
    }
    if (valRes.limitExceeded) {
      limitExceeded = true;
      analyzerStatuses.push({
        id: doc.id,
        sourceOverride: true,
        required: false,
        status: "error",
        reason: valRes.limitReason || "TOTAL_SIZE_LIMIT_EXCEEDED",
      });
    } else {
      const failClosedErr = (valRes.errors || []).find(
        (e) => e?.rule === "FILE_READ_ERROR" || e?.rule === "DIR_NOT_FOUND"
      );
      if (failClosedErr) {
        analyzerStatuses.push({
          id: doc.id,
          sourceOverride: true,
          required: false,
          status: "error",
          reason: sanitizeAtlasErrorCode(failClosedErr.rule),
        });
      }
    }

    if (!valRes.ok) {
      for (const err of valRes.errors || []) {
        const safeRule = sanitizeAtlasErrorCode(err?.rule);
        if (
          safeRule === "FILE_SIZE_LIMIT_EXCEEDED" ||
          safeRule === "TOTAL_SIZE_LIMIT_EXCEEDED" ||
          safeRule === "TIME_LIMIT_EXCEEDED"
        ) {
          continue;
        }
        const safeFile = sanitizeAtlasRelFile(err?.file);
        const safeFieldPath = sanitizeAtlasFieldPath(err?.jsonPath);
        const isSecurity = CH010_CRITICAL_RULES.has(safeRule);
        const severity = isSecurity ? "critical" : "high";
        const messageKey = isSecurity ? `ATLAS_SECURITY_${safeRule}` : `ATLAS_VALIDATE_${safeRule}`;
        const sourcePath = safeFile !== "." ? `${doc.path}/${safeFile}` : doc.path;
        const normKey = `CH010:validate:${safeRule}:${safeFile}:${safeFieldPath}`;
        const lineSha = sha256Hex(normKey);

        findings.push({
          fingerprint: nextFingerprint(findingFpCounter, "CH010", sourcePath, normKey),
          ruleId: "CH010",
          severity,
          classification: "confirmed_conflict",
          layer: "atlas",
          source: {
            path: sourcePath,
            line: 1,
            endLine: 1,
            lineSha256: lineSha,
            fileSha256: doc.fileSha256,
          },
          evidence: [
            {
              path: sourcePath,
              line: 1,
              sha256: doc.fileSha256,
              errorCode: safeRule,
              fieldPath: safeFieldPath,
            },
          ],
          guards: [],
          messageKey,
          proposalKey: null,
          detail: {
            atlasDir: doc.path,
            file: safeFile,
            errorCode: safeRule,
            fieldPath: safeFieldPath,
          },
        });
      }
      if (valRes.limitExceeded) break;
      continue;
    }

    // gate(예산 강제 파일 전용 모드)에서는 git 자식 프로세스를 띄우지 않고 validateAtlas만 수행
    if (budget) continue;

    // 외부 --atlas-dir의 부모 디렉터리가 .git을 가지지 않은 비-git 디렉터리라면 무제한 파일 순회(auditAtlas)를 건너뛴다
    if (doc.insideRepo !== true && !hasGitRepoMarker(doc.targetRepoRoot)) continue;

    let auditRes;
    try {
      auditRes = auditAtlas(doc.absPath, { repoRoot: doc.targetRepoRoot });
    } catch {
      const normKey = "CH010:audit:AUDIT_EXECUTION_ERROR:.:$";
      findings.push({
        fingerprint: nextFingerprint(findingFpCounter, "CH010", doc.path, normKey),
        ruleId: "CH010",
        severity: "high",
        classification: "confirmed_conflict",
        layer: "atlas",
        source: {
          path: doc.path,
          line: 1,
          endLine: 1,
          lineSha256: sha256Hex(normKey),
          fileSha256: doc.fileSha256,
        },
        evidence: [
          {
            path: doc.path,
            line: 1,
            sha256: doc.fileSha256,
            errorCode: "AUDIT_EXECUTION_ERROR",
            fieldPath: "$",
          },
        ],
        guards: [],
        messageKey: "ATLAS_AUDIT_EXECUTION_ERROR",
        proposalKey: null,
        detail: {
          atlasDir: doc.path,
          file: ".",
          errorCode: "AUDIT_EXECUTION_ERROR",
          fieldPath: "$",
        },
      });
      continue;
    }

    // 4-A) 빈 경로 노드 (EMPTY_NODE_PATHS)
    const sortedEmptyNodes = [...(auditRes.emptyPathNodes || [])].sort((a, b) =>
      cmpStr(a?.nodeId, b?.nodeId)
    );
    for (const item of sortedEmptyNodes) {
      const safeNodeId =
        typeof item?.nodeId === "string" && /^[a-z0-9-]{1,80}$/.test(item.nodeId)
          ? item.nodeId
          : "unknown";
      const safeFieldPath = safeNodeId !== "unknown" ? `nodes.${safeNodeId}.paths` : "$.nodes";
      const normKey = `CH010:audit:EMPTY_NODE_PATHS:${safeFieldPath}`;
      findings.push({
        fingerprint: nextFingerprint(findingFpCounter, "CH010", doc.path, normKey),
        ruleId: "CH010",
        severity: "warning",
        classification: "owner_decision_needed",
        layer: "atlas",
        source: {
          path: doc.path,
          line: 1,
          endLine: 1,
          lineSha256: sha256Hex(normKey),
          fileSha256: doc.fileSha256,
        },
        evidence: [
          {
            path: doc.path,
            line: 1,
            sha256: doc.fileSha256,
            errorCode: "EMPTY_NODE_PATHS",
            fieldPath: safeFieldPath,
          },
        ],
        guards: [],
        messageKey: "ATLAS_AUDIT_EMPTY_NODE_PATHS",
        proposalKey: null,
        detail: {
          atlasDir: doc.path,
          file: ".",
          errorCode: "EMPTY_NODE_PATHS",
          fieldPath: safeFieldPath,
        },
      });
    }

    // 4-B) trackedRoots 고아 파일 (ORPHAN_TRACKED_FILES — 비추적 파일명 원문 비반향, 건수만 기록)
    if (Array.isArray(auditRes.orphanFiles) && auditRes.orphanFiles.length > 0) {
      const sourcePath = `${doc.path}/meta.json`;
      const normKey = `CH010:audit:ORPHAN_TRACKED_FILES:${auditRes.orphanFiles.length}`;
      findings.push({
        fingerprint: nextFingerprint(findingFpCounter, "CH010", sourcePath, normKey),
        ruleId: "CH010",
        severity: "warning",
        classification: "owner_decision_needed",
        layer: "atlas",
        source: {
          path: sourcePath,
          line: 1,
          endLine: 1,
          lineSha256: sha256Hex(normKey),
          fileSha256: doc.fileSha256,
        },
        evidence: [
          {
            path: sourcePath,
            line: 1,
            sha256: doc.fileSha256,
            errorCode: "ORPHAN_TRACKED_FILES",
            fieldPath: "$.trackedRoots",
          },
        ],
        guards: [],
        messageKey: "ATLAS_AUDIT_ORPHAN_TRACKED_FILES",
        proposalKey: null,
        detail: {
          atlasDir: doc.path,
          file: "meta.json",
          errorCode: "ORPHAN_TRACKED_FILES",
          fieldPath: "$.trackedRoots",
          orphanCount: auditRes.orphanFiles.length,
        },
      });
    }

    // 4-C) 기타 audit.errors (META_BASIS_INVALID_REV / META_BASIS_NOT_ANCESTOR 등)
    for (const aErr of auditRes.errors || []) {
      const safeRule = sanitizeAtlasErrorCode(aErr?.rule);
      if (safeRule === "EMPTY_NODE_PATHS" || safeRule === "ORPHAN_TRACKED_FILES") continue;
      const sourcePath = `${doc.path}/meta.json`;
      const normKey = `CH010:audit:${safeRule}:$.basis.rev`;
      findings.push({
        fingerprint: nextFingerprint(findingFpCounter, "CH010", sourcePath, normKey),
        ruleId: "CH010",
        severity: "warning",
        classification: "owner_decision_needed",
        layer: "atlas",
        source: {
          path: sourcePath,
          line: 1,
          endLine: 1,
          lineSha256: sha256Hex(normKey),
          fileSha256: doc.fileSha256,
        },
        evidence: [
          {
            path: sourcePath,
            line: 1,
            sha256: doc.fileSha256,
            errorCode: safeRule,
            fieldPath: "$.basis.rev",
          },
        ],
        guards: [],
        messageKey: `ATLAS_AUDIT_${safeRule}`,
        proposalKey: null,
        detail: {
          atlasDir: doc.path,
          file: "meta.json",
          errorCode: safeRule,
          fieldPath: "$.basis.rev",
        },
      });
    }

    // 4-D) 미동반 드리프트 경고 (NODE_COMMITS_SINCE_BASIS 등)
    const sortedAuditWarnings = [...(auditRes.warnings || [])].sort((a, b) =>
      cmpStr(String(a?.detail?.nodeId ?? ""), String(b?.detail?.nodeId ?? "")) ||
      cmpStr(String(a?.rule ?? ""), String(b?.rule ?? ""))
    );
    for (const w of sortedAuditWarnings) {
      const safeRule = sanitizeAtlasErrorCode(w?.rule);
      const rawNodeId = w?.detail?.nodeId;
      const safeNodeId =
        typeof rawNodeId === "string" && /^[a-z0-9-]{1,80}$/.test(rawNodeId) ? rawNodeId : "unknown";
      const safeFieldPath = safeNodeId !== "unknown" ? `nodes.${safeNodeId}.basis.rev` : "$.basis.rev";
      const normKey = `CH010:audit:${safeRule}:${safeFieldPath}`;
      findings.push({
        fingerprint: nextFingerprint(findingFpCounter, "CH010", doc.path, normKey),
        ruleId: "CH010",
        severity: "warning",
        classification: "owner_decision_needed",
        layer: "atlas",
        source: {
          path: doc.path,
          line: 1,
          endLine: 1,
          lineSha256: sha256Hex(normKey),
          fileSha256: doc.fileSha256,
        },
        evidence: [
          {
            path: doc.path,
            line: 1,
            sha256: doc.fileSha256,
            errorCode: safeRule,
            fieldPath: safeFieldPath,
          },
        ],
        guards: [],
        messageKey: `ATLAS_AUDIT_${safeRule}`,
        proposalKey: null,
        detail: {
          atlasDir: doc.path,
          file: ".",
          errorCode: safeRule,
          fieldPath: safeFieldPath,
          unrecordedCommits: Number(w?.detail?.unrecordedCommits ?? 0),
        },
      });
    }
  }

  findings.sort(compareFindings);
  units.sort(compareUnits);
  analyzerStatuses.sort((a, b) => cmpStr(a.id, b.id));

  return {
    findings,
    units,
    analyzerStatuses,
    limitExceeded,
  };
}

/**
 * finding 결정론적 정렬 비교기: 심각도 → 경로 → 줄 → ruleId → fingerprint.
 * @param {any} a
 * @param {any} b
 * @returns {number}
 */
function compareFindings(a, b) {
  const sa = SEVERITY_RANK[a.severity] ?? 99;
  const sb = SEVERITY_RANK[b.severity] ?? 99;
  if (sa !== sb) return sa - sb;
  const p = cmpStr(a.source?.path, b.source?.path);
  if (p !== 0) return p;
  const l = (a.source?.line ?? 0) - (b.source?.line ?? 0);
  if (l !== 0) return l;
  const r = cmpStr(a.ruleId, b.ruleId);
  if (r !== 0) return r;
  return cmpStr(a.fingerprint, b.fingerprint);
}

/**
 * unit 결정론적 정렬 비교기.
 * @param {any} a
 * @param {any} b
 * @returns {number}
 */
function compareUnits(a, b) {
  const p = cmpStr(a.path, b.path);
  if (p !== 0) return p;
  const l = (a.line ?? 0) - (b.line ?? 0);
  if (l !== 0) return l;
  const e = (a.endLine ?? 0) - (b.endLine ?? 0);
  if (e !== 0) return e;
  return cmpStr(a.fingerprint, b.fingerprint);
}

// ============================================================================
// claude-mem 읽기 전용 SQLite 스캔 (`CM001`~`CM003`)
// ============================================================================

/**
 * SQLite 파일 헤더(처음 20바이트)를 읽기 전용(`O_RDONLY | O_NOFOLLOW`)으로 확인해
 * WAL 모드(`byte 18 === 2 || byte 19 === 2`) 여부를 반환한다.
 * @param {string} dbPath
 * @returns {{ ok: true, isWal: boolean } | { ok: false, reason: string }}
 */
function inspectSqliteHeaderWalMode(dbPath) {
  let fd;
  try {
    fd = openSync(dbPath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0));
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
    if (code === "ENOENT") return { ok: false, reason: "DB_NOT_FOUND" };
    if (code === "ELOOP") return { ok: false, reason: "DB_UNSAFE_FILE" };
    return { ok: false, reason: "DB_OPEN_FAILED" };
  }
  try {
    const header = Buffer.alloc(20);
    const bytesRead = readSync(fd, header, 0, 20, 0);
    if (bytesRead < 20) {
      return { ok: true, isWal: false };
    }
    const magic = header.subarray(0, 16).toString("utf8");
    if (magic !== "SQLite format 3\0") {
      return { ok: true, isWal: false };
    }
    const isWal = header[18] === 2 || header[19] === 2;
    return { ok: true, isWal };
  } catch {
    return { ok: false, reason: "DB_OPEN_FAILED" };
  } finally {
    closeSync(fd);
  }
}

/**
 * `claude-mem` SQLite DB를 읽기 전용(`readOnly: true` + `PRAGMA query_only = 1`)으로 점검한다.
 * - `node:sqlite`를 동적 import해 Node 20 환경에서도 모듈 로드가 실패하지 않는다.
 * - WAL 모드 DB에 `-wal`/`-shm` 사이드카가 없는 정상 종료 상태면 열기 전에 `INACTIVE_WAL_SIDECAR_ABSENT`로 우회해 감옥 밖 사이드카 생성을 방지한다.
 * - `ORDER BY id DESC LIMIT limit+1`로 최신 행부터 읽고 잘림 여부를 `truncated`로 표시한다.
 * - `user_prompts` 테이블은 절대 조회하지 않으며 원문 텍스트는 반환하지 않고 건수와 최대 20개 ID만 반환한다.
 *
 * @param {{
 *   dbPath: string,
 *   homeDir?: string,
 *   repoRoot?: string,
 *   asOfMs: number,
 *   sinceDays?: number,
 *   policy?: any,
 *   sqliteLoader?: () => Promise<{ DatabaseSync: any }>,
 * }} options
 */
export async function scanClaudeMem(options) {
  const policy = options.policy ? validatePolicy(options.policy) : DEFAULT_POLICY;
  const dbPath = path.resolve(options.dbPath);
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const repoRoot = path.resolve(options.repoRoot || path.join(homeDir, "orca/projects/gon-orca-bots"));
  const displayDbPath = toDisplayPath(dbPath, homeDir, repoRoot);
  const sinceDays = options.sinceDays ?? policy.limits.defaultSinceDays;
  const rowLimit = policy.limits.claudeMemRowLimit;
  const idLimit = policy.limits.claudeMemSampleIdLimit;
  const knownRepos = Array.isArray(policy.claudeMem?.knownRepos)
    ? policy.claudeMem.knownRepos
    : DEFAULT_POLICY.claudeMem.knownRepos;

  // 1) 동적 node:sqlite 로드
  let DatabaseSync;
  try {
    const mod = options.sqliteLoader ? await options.sqliteLoader() : await import("node:sqlite");
    DatabaseSync = mod?.DatabaseSync;
    if (typeof DatabaseSync !== "function") {
      return { status: "unavailable", reason: "NODE_SQLITE_UNAVAILABLE", truncated: false, findings: [], summary: null };
    }
  } catch {
    return { status: "unavailable", reason: "NODE_SQLITE_UNAVAILABLE", truncated: false, findings: [], summary: null };
  }

  // 2) DB 파일 안전성 확인 (심볼릭 링크·FIFO·비정규 파일 거부)
  let st;
  try {
    st = lstatSync(dbPath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { status: "unavailable", reason: "DB_NOT_FOUND", truncated: false, findings: [], summary: null };
    }
    return { status: "unavailable", reason: "DB_STAT_ERROR", truncated: false, findings: [], summary: null };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { status: "unavailable", reason: "DB_UNSAFE_FILE", truncated: false, findings: [], summary: null };
  }

  // 2-1) 비활성 WAL DB(헤더 바이트 18/19 === 2 이고 -wal 또는 -shm 부재) 사전 차단: readOnly 열기 시 사이드카 생성 방지
  const hdrCheck = inspectSqliteHeaderWalMode(dbPath);
  if (!hdrCheck.ok) {
    return { status: "unavailable", reason: hdrCheck.reason, truncated: false, findings: [], summary: null };
  }
  if (hdrCheck.isWal) {
    for (const suffix of ["-wal", "-shm"]) {
      let sideSt;
      try {
        sideSt = lstatSync(`${dbPath}${suffix}`);
      } catch (err) {
        if (err && err.code === "ENOENT") {
          return {
            status: "unavailable",
            reason: "INACTIVE_WAL_SIDECAR_ABSENT",
            truncated: false,
            findings: [],
            summary: null,
          };
        }
        return { status: "unavailable", reason: "DB_STAT_ERROR", truncated: false, findings: [], summary: null };
      }
      if (sideSt.isSymbolicLink() || !sideSt.isFile()) {
        return { status: "unavailable", reason: "DB_UNSAFE_FILE", truncated: false, findings: [], summary: null };
      }
    }
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
  } catch {
    return { status: "unavailable", reason: "DB_OPEN_FAILED", truncated: false, findings: [], summary: null };
  }

  try {
    db.exec("PRAGMA query_only = 1");

    // 3) PRAGMA table_info로 필수 열 확인
    const obsCols = db.prepare("PRAGMA table_info(observations)").all().map((c) => String(c.name));
    const obsColSet = new Set(obsCols);
    const requiredObsCols = ["id", "project", "type", "title", "narrative", "created_at_epoch"];
    for (const reqCol of requiredObsCols) {
      if (!obsColSet.has(reqCol)) {
        return { status: "unavailable", reason: "MISSING_REQUIRED_COLUMNS", truncated: false, findings: [], summary: null };
      }
    }

    const cutoffMs = options.asOfMs - sinceDays * 24 * 60 * 60 * 1000;
    const cutoffSec = Math.floor(cutoffMs / 1000);
    const asOfSec = Math.floor(options.asOfMs / 1000);

    // 4) 허용 SELECT: observations만 (user_prompts 절대 미조회), 최신순(ORDER BY id DESC) + LIMIT+1 잘림 판정
    const obsRowsRaw = db
      .prepare(
        `SELECT id, project, type, title, narrative
         FROM observations
         WHERE (
           (created_at_epoch >= 1000000000000 AND created_at_epoch >= ? AND created_at_epoch <= ?)
           OR
           (created_at_epoch < 1000000000000 AND created_at_epoch >= ? AND created_at_epoch <= ?)
         )
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(cutoffMs, options.asOfMs, cutoffSec, asOfSec, rowLimit + 1);

    const observationsTruncated = obsRowsRaw.length > rowLimit;
    const obsRows = observationsTruncated ? obsRowsRaw.slice(0, rowLimit) : obsRowsRaw;

    /** @type {number[]} */
    const cm001Ids = [];
    /** @type {number[]} */
    const cm002Ids = [];
    /** @type {Map<string, { repos: Set<string>, ids: number[] }>} */
    const projectRepoMap = new Map();

    const repoMatchers = knownRepos.map((repo) => ({
      name: String(repo),
      re: new RegExp(`\\b${String(repo).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "i"),
    }));

    for (const row of obsRows) {
      const idNum = Number(row.id);
      const narrative = typeof row.narrative === "string" ? row.narrative : "";
      const typeStr = typeof row.type === "string" ? row.type : "";
      const title = typeof row.title === "string" ? row.title : "";
      const projectKey = typeof row.project === "string" && row.project.trim() ? row.project.trim() : "unknown";

      // CM001: narrative 끝이 닫히지 않은 태그 조각 (</div> 등 완성 태그는 제외)
      if (/<\/[a-z]{1,12}$/i.test(narrative.trimEnd())) {
        cm001Ids.push(idNum);
      }

      // CM002: type에 '<' 또는 '>' 포함
      if (typeStr.includes("<") || typeStr.includes(">")) {
        cm002Ids.push(idNum);
      }

      // CM003: 한 프로젝트 키에 알려진 저장소가 2개 이상 등장
      const combinedForRepo = `${title}\n${narrative}`;
      let entry = projectRepoMap.get(projectKey);
      for (const rm of repoMatchers) {
        if (rm.re.test(combinedForRepo)) {
          if (!entry) {
            entry = { repos: new Set(), ids: [] };
            projectRepoMap.set(projectKey, entry);
          }
          entry.repos.add(rm.name);
          if (entry.ids.length === 0 || entry.ids[entry.ids.length - 1] !== idNum) {
            entry.ids.push(idNum);
          }
        }
      }
    }

    // 선택 보조 조회: session_summaries 테이블 존재 및 필수 열 보유 시 CM003 보강 (user_prompts 미조회, 최신순 LIMIT+1)
    let summariesTruncated = false;
    const sumCols = db.prepare("PRAGMA table_info(session_summaries)").all().map((c) => String(c.name));
    const sumColSet = new Set(sumCols);
    if (sumColSet.has("id") && sumColSet.has("project") && sumColSet.has("created_at_epoch")) {
      const textCols = ["request", "investigated", "learned", "completed", "next_steps"].filter((c) =>
        sumColSet.has(c)
      );
      if (textCols.length > 0) {
        const sumRowsRaw = db
          .prepare(
            `SELECT id, project, ${textCols.join(", ")}
             FROM session_summaries
             WHERE (
               (created_at_epoch >= 1000000000000 AND created_at_epoch >= ? AND created_at_epoch <= ?)
               OR
               (created_at_epoch < 1000000000000 AND created_at_epoch >= ? AND created_at_epoch <= ?)
             )
             ORDER BY id DESC
             LIMIT ?`
          )
          .all(cutoffMs, options.asOfMs, cutoffSec, asOfSec, rowLimit + 1);
        summariesTruncated = sumRowsRaw.length > rowLimit;
        const sumRows = summariesTruncated ? sumRowsRaw.slice(0, rowLimit) : sumRowsRaw;
        for (const srow of sumRows) {
          const projectKey =
            typeof srow.project === "string" && srow.project.trim() ? srow.project.trim() : "unknown";
          const combined = textCols.map((c) => (typeof srow[c] === "string" ? srow[c] : "")).join("\n");
          let entry = projectRepoMap.get(projectKey);
          for (const rm of repoMatchers) {
            if (rm.re.test(combined)) {
              if (!entry) {
                entry = { repos: new Set(), ids: [] };
                projectRepoMap.set(projectKey, entry);
              }
              entry.repos.add(rm.name);
            }
          }
        }
      }
    }

    const truncated = observationsTruncated || summariesTruncated;

    /** @type {Array<any>} */
    const findings = [];
    const summaryCounts = { cm001: cm001Ids.length, cm002: cm002Ids.length, cm003Projects: [], truncated };

    if (cm001Ids.length > 0) {
      const sampleIds = cm001Ids.slice(0, idLimit);
      const normKey = `CM001:truncated-tag:${cm001Ids.length}:${sampleIds.join(",")}`;
      findings.push({
        fingerprint: sha256Hex(`CM001\0${displayDbPath}\0truncated-tag`),
        ruleId: "CM001",
        severity: "info",
        classification: "info_advisory",
        layer: "claude_mem",
        source: {
          path: displayDbPath,
          line: 1,
          endLine: 1,
          lineSha256: sha256Hex(normKey),
          fileSha256: sha256Hex(`claude-mem:CM001:${cm001Ids.length}`),
        },
        evidence: sampleIds.map((id) => ({
          path: `claude-mem:observations/${id}`,
          line: id,
          sha256: sha256Hex(`obs:${id}`),
        })),
        guards: [],
        messageKey: "CLAUDE_MEM_TRUNCATED_TAG",
        proposalKey: null,
        stats: { count: cm001Ids.length, sampleIds, truncated },
      });
    }

    if (cm002Ids.length > 0) {
      const sampleIds = cm002Ids.slice(0, idLimit);
      const normKey = `CM002:malformed-type:${cm002Ids.length}:${sampleIds.join(",")}`;
      findings.push({
        fingerprint: sha256Hex(`CM002\0${displayDbPath}\0malformed-type`),
        ruleId: "CM002",
        severity: "info",
        classification: "info_advisory",
        layer: "claude_mem",
        source: {
          path: displayDbPath,
          line: 1,
          endLine: 1,
          lineSha256: sha256Hex(normKey),
          fileSha256: sha256Hex(`claude-mem:CM002:${cm002Ids.length}`),
        },
        evidence: sampleIds.map((id) => ({
          path: `claude-mem:observations/${id}`,
          line: id,
          sha256: sha256Hex(`obs:${id}`),
        })),
        guards: [],
        messageKey: "CLAUDE_MEM_MALFORMED_TYPE",
        proposalKey: null,
        stats: { count: cm002Ids.length, sampleIds, truncated },
      });
    }

    const sortedProjects = [...projectRepoMap.keys()].sort(cmpStr);
    for (const projectKey of sortedProjects) {
      const entry = projectRepoMap.get(projectKey);
      if (!entry || entry.repos.size < 2) continue;
      const sampleIds = entry.ids.slice(0, idLimit);
      const repoCount = entry.repos.size;
      const projHash = sha256Hex(projectKey).slice(0, 16);
      summaryCounts.cm003Projects.push({ projHash, repoCount, count: entry.ids.length });
      findings.push({
        fingerprint: sha256Hex(`CM003\0${displayDbPath}\0${projHash}`),
        ruleId: "CM003",
        severity: "info",
        classification: "info_advisory",
        layer: "claude_mem",
        source: {
          path: displayDbPath,
          line: 1,
          endLine: 1,
          lineSha256: sha256Hex(`CM003:${projHash}:${repoCount}`),
          fileSha256: sha256Hex(`claude-mem:CM003:${projHash}:${entry.ids.length}`),
        },
        evidence: sampleIds.map((id) => ({
          path: `claude-mem:observations/${id}`,
          line: id,
          sha256: sha256Hex(`obs:${id}`),
        })),
        guards: [],
        messageKey: "CLAUDE_MEM_MIXED_PROJECT_REPOS",
        proposalKey: null,
        stats: { projectHash: projHash, distinctRepoCount: repoCount, count: entry.ids.length, sampleIds, truncated },
      });
    }

    findings.sort(compareFindings);
    return {
      status: "ok",
      reason: null,
      truncated,
      findings,
      summary: summaryCounts,
    };
  } catch (err) {
    const code = err && typeof err === "object" && "errcode" in err ? Number(err.errcode) : null;
    const reason = code === 5 || code === 6 ? "DB_LOCKED" : "DB_QUERY_ERROR";
    return { status: "unavailable", reason, truncated: false, findings: [], summary: null };
  } finally {
    try {
      db.close();
    } catch {
      // 닫기 오류 무시
    }
  }
}

// ============================================================================
// 보고서 조합 (`buildReport`), Markdown 포맷팅, 교체안 (`buildProposals`)
// ============================================================================

/**
 * 수집·문서 스캔·claude-mem 결과를 `context-hygiene-report/1` 보고서로 조립하고 종료 코드를 계산한다.
 *
 * @param {{
 *   asOf: string,
 *   policy?: any,
 *   sources: Array<any>,
 *   analyzerStatuses?: Array<any>,
 *   fileHashes: Array<{ path: string, sha256: string }>,
 *   findings: Array<any>,
 *   units: Array<any>,
 *   claudeMemResult?: { status: string, reason: string | null, truncated?: boolean, findings: Array<any>, summary: any } | null,
 *   docsLayerEnabled?: boolean,
 *   limitExceeded?: boolean,
 * }} input
 */
export function buildReport(input) {
  const policy = input.policy ? validatePolicy(input.policy) : DEFAULT_POLICY;
  const policySha256 = computePolicySha256(policy);
  const allSources = (input.sources || []).map((s) => ({ ...s }));
  for (const st of input.analyzerStatuses || []) {
    if (st && st.sourceOverride) {
      const existing = allSources.find((x) => x.id === st.id);
      if (existing) {
        existing.status = st.status;
        existing.reason = st.reason ?? null;
      } else {
        allSources.push({
          id: st.id,
          required: Boolean(st.required),
          status: st.status,
          reason: st.reason ?? null,
        });
      }
    } else if (st) {
      allSources.push({ ...st });
    }
  }
  if (input.claudeMemResult) {
    allSources.push({
      id: "claude-mem",
      required: false,
      status: input.claudeMemResult.status,
      reason: input.claudeMemResult.reason ?? null,
      ...(input.claudeMemResult.truncated ? { truncated: true } : {}),
    });
  }
  allSources.sort((a, b) => cmpStr(a.id, b.id));

  const allFindings = [
    ...(input.findings || []),
    ...(input.claudeMemResult?.findings || []),
  ].sort(compareFindings);

  const allUnits = [...(input.units || [])].sort(compareUnits);
  const sortedHashes = [...(input.fileHashes || [])].sort(
    (a, b) => cmpStr(a.path, b.path) || cmpStr(a.sha256, b.sha256)
  );

  const counts = { critical: 0, high: 0, warning: 0, info: 0 };
  for (const f of allFindings) {
    if (Object.hasOwn(counts, f.severity)) counts[f.severity] += 1;
  }

  const requiredFailed = allSources.some((s) => s.required && s.status !== "ok");
  const hasDocErrors = allSources.some((s) => s.status === "error");
  const hasUnavailableStaticAnalyzer = (input.analyzerStatuses || []).some(
    (s) =>
      s.status !== "ok" &&
      (s.id.startsWith("analyzer:triage-router") ||
        s.id.startsWith("analyzer:project-registry") ||
        s.id === "analyzer:repo:profiles/gon-stock03.json")
  );
  const docsEnabled = input.docsLayerEnabled !== false;
  // docs 활성화 시 정적 분석 대상 3종 파일 수집 실패/누락도 반드시 complete:false로 반영
  const staticSourcesIncomplete =
    docsEnabled &&
    ["repo:src/triage-router.mjs", "repo:src/project-registry.mjs", "repo:profiles/gon-stock03.json"].some((id) => {
      const s = allSources.find((x) => x.id === id);
      return !s || s.status !== "ok";
    });

  const ok = !requiredFailed && !input.limitExceeded;
  const complete = ok && docsEnabled && !hasDocErrors && !hasUnavailableStaticAnalyzer && !staticSourcesIncomplete;

  const scanId = sha256Hex(
    JSON.stringify({
      asOf: input.asOf,
      policyVersion: policy.policyVersion,
      policySha256,
      fileHashes: sortedHashes,
      claudeMemSummary: input.claudeMemResult?.summary ?? null,
    })
  );

  const report = {
    schema: REPORT_SCHEMA,
    ok,
    complete,
    asOf: input.asOf,
    scanId,
    policyVersion: policy.policyVersion,
    policySha256,
    sources: allSources,
    counts,
    findings: allFindings,
    units: allUnits,
  };

  // 종료 코드 규약: critical 있으면 필수 소스 실패와 겹쳐도 3 우선
  let exitCode = 0;
  if (counts.critical > 0) {
    exitCode = 3;
  } else if (!ok) {
    exitCode = 2;
  } else if (counts.high > 0 || counts.warning > 0) {
    exitCode = 1;
  } else {
    exitCode = 0;
  }

  return { report, exitCode };
}

/**
 * Markdown 인라인 셀/텍스트에서 특수문자를 안전하게 이스케이프한다.
 * @param {string | number | null | undefined} value
 * @returns {string}
 */
function escapeMarkdownInline(value) {
  return String(value ?? "")
    .replace(/\r\n?/g, " ")
    .replace(/\n/g, " ")
    .replace(/([\\`*_{}[\]()#+\-.!|<>])/g, "\\$1");
}

/**
 * 원문 블록 내부의 백틱 길이를 초과하는 안전한 코드 펜스 구분자를 반환한다.
 * @param {string} text
 * @returns {string}
 */
function safeCodeFence(text) {
  let maxRun = 2;
  const matches = String(text ?? "").match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > maxRun) maxRun = m.length;
    }
  }
  return "`".repeat(maxRun + 1);
}

/**
 * 보고서를 원문·비밀값 무노출 Markdown 요약으로 포맷한다(결정론적 바이트 동일성 보장).
 * @param {any} report
 * @returns {string}
 */
function formatReportMarkdown(report) {
  const lines = [
    "# context-hygiene 스캔 보고서",
    "",
    `- 스키마: ${escapeMarkdownInline(report.schema)}`,
    `- 기준 시각: ${escapeMarkdownInline(report.asOf)}`,
    `- 스캔 ID: ${escapeMarkdownInline(report.scanId)}`,
    `- 정책 버전: ${escapeMarkdownInline(report.policyVersion)}`,
    `- 상태: ok=${report.ok ? "true" : "false"}, complete=${report.complete ? "true" : "false"}`,
    `- 건수: critical=${report.counts.critical}, high=${report.counts.high}, warning=${report.counts.warning}, info=${report.counts.info}`,
    "",
    "## 소스 상태",
    "",
    "| 소스 ID | 필수 | 상태 | 사유 |",
    "| --- | --- | --- | --- |",
  ];

  for (const s of report.sources) {
    lines.push(
      `| ${escapeMarkdownInline(s.id)} | ${s.required ? "yes" : "no"} | ${escapeMarkdownInline(s.status)} | ${escapeMarkdownInline(s.reason ?? "-")} |`
    );
  }

  lines.push("", "## 탐지 결과 (원문 비포함)", "");
  if (report.findings.length === 0) {
    lines.push("탐지된 항목이 없습니다.");
  } else {
    lines.push("| 심각도 | 규칙 | 분류 | 계층 | 경로:줄 | 지문(16) | 메시지 키 | 제안 키 |");
    lines.push("| --- | --- | --- | --- | --- | --- | --- | --- |");
    for (const f of report.findings) {
      const loc = `${f.source?.path ?? "-"}:${f.source?.line ?? 0}`;
      lines.push(
        `| ${escapeMarkdownInline(f.severity)} | ${escapeMarkdownInline(f.ruleId)} | ${escapeMarkdownInline(f.classification)} | ${escapeMarkdownInline(f.layer)} | ${escapeMarkdownInline(loc)} | ${escapeMarkdownInline(String(f.fingerprint).slice(0, 16))} | ${escapeMarkdownInline(f.messageKey)} | ${escapeMarkdownInline(f.proposalKey ?? "-")} |`
      );
    }
  }
  lines.push("");
  return lines.join("\n");
}

const ITEM111_STRICT_APPROVAL_HEADER_RE =
  /^(?:[-*+]\s*|\d+[.)]\s*)?(?:\*{1,2})?(?:\d{4}-\d{2}-\d{2}\s+)?(?:소유자\s*승인\s*Item\s*#?111(?:\s*`?opt1`?)?|Item\s*#?111(?:\s*`?opt1`?)?\s*(?:소유자\s*)?(?:승인\s*(?:완료|됨|함)|확정\s*(?:완료|됨|함))|owner\s+approved\s+Item\s*#?111|Item\s*#?111\s+owner\s+approved)(?:\*{1,2})?\s*[:：.]\s+/i;

const ITEM111_NON_APPROVAL_RE =
  /(?:거부|대기|미승인|불승인|철회|보류|반려|기각|취소|부결|만료|무효|검토|질문|요청|예정|제안|미정|오인|사실이\s*아니|아니다|시에만|조건으로|\?|승인\s*(?:전|불가|안\s*됨|되지\s*않|하지\s*않|받지\s*못|거절|여부|대기|예정|요청|검토|만료|무효)|확정\s*(?:전|불가|안\s*됨|되지\s*않|하지\s*않|여부|대기|예정|검토)|\b(?:rejected|denied|pending|withdrawn|revoked|unapproved|expired|invalid|review(?:ing)?|proposed|requested|on\s+hold|not\s+approved|tbd|undecided)\b)/i;

/**
 * 원문이 Item #111의 독립 확정 승인 헤더(`^...[:：.]$`)를 가지는지 엄격 검증한다.
 * 조건부(`시에만`, `조건으로`), 부정/의문/미정(`사실이 아니다`, `아니다`, `미정`, `?`, `오인`),
 * 비승인 상태(`승인하지 않음`, `예정`, `요청`, `검토`, `만료`, `무효`, `불승인` 등)는 모두 false.
 * @param {string} text
 * @returns {boolean}
 */
function hasPositiveItem111Approval(text) {
  const s = String(text ?? "").trim();
  if (!/\bItem\s*#?111\b/i.test(s)) return false;
  if (ITEM111_NON_APPROVAL_RE.test(s)) return false;
  return ITEM111_STRICT_APPROVAL_HEADER_RE.test(s);
}

/**
 * 정책 `P4.panel` 설정을 원문의 백틱 표기 스타일에 맞춰 포맷한다.
 * @param {any} group
 * @param {boolean} usesBackticks
 * @returns {string}
 */
function formatP4TargetPanel(group, usesBackticks) {
  const rawPanel =
    typeof group?.panel === "string" && group.panel.trim()
      ? group.panel.trim()
      : DEFAULT_POLICY.proposalTemplates.P4.panel;
  if (!usesBackticks || rawPanel.includes("`")) {
    return rawPanel;
  }
  const parts = rawPanel.split(/\s*×\s*/);
  if (parts.length === 2 && parts[0].trim() && parts[1].trim()) {
    return `\`${parts[0].trim()}\` × \`${parts[1].trim()}\``;
  }
  return rawPanel;
}

/**
 * P4(decision-arbiter Item #111)용 엄격 단일 문형 패널명 치환 및 초기 승격 패널 기록 보존을 수행한다.
 * - 단위 전체가 `독립 확정 승인 헤더(^...[:：.]) + 허용된 현재 패널 구성 1문장(^...$)`과 정확히 일치할 때만 치환한다.
 * - 추가 독립 절/문장이 1개라도 붙거나, 조건부·비확정·승인/문구/원문/과거형 서술이 포함되면 무조건 `null`을 반환한다.
 * - 원문의 초기 패널 기록(`(초기 승격 당시 패널: ...)`)을 CH008 재스캔 0건 상태로 안전 보존할 수 없으면 `null`을 반환한다.
 * @param {string} originalText
 * @param {any} group
 * @returns {string | null}
 */
function buildMinimalP4PanelReplacement(originalText, group) {
  const raw = String(originalText ?? "");
  const trimmed = raw.trim();
  if (!trimmed || /[\r\n]/.test(trimmed)) return null;
  if (ITEM111_NON_APPROVAL_RE.test(trimmed)) return null;

  const headerMatch = ITEM111_STRICT_APPROVAL_HEADER_RE.exec(trimmed);
  if (!headerMatch) return null;

  const body = trimmed.slice(headerMatch[0].length).trim();
  if (!body) return null;

  // 추가 독립 문장/절 혼재 시 무조건 null (소수점 6.2와 말미 마침표 1개만 예외)
  const bodyNoFinalDot = body.endsWith(".") ? body.slice(0, -1) : body;
  if (/[.!?;。]/.test(bodyNoFinalDot.replace(/\b6\.2\b/g, "6_2"))) {
    return null;
  }

  // 본문에 승인·문구·원문·조건·과거 서술이 포함되면 무조건 null
  const FORBIDDEN_P4_BODY_RE =
    /(?:승인|문구|원문|표기|초기\s*승격|당시|과거|예전|이전|확정(?:했다|하였다|했음)|채택(?:했다|함|됨)|도입(?:했다|함|됨)|선정(?:했다|함|됨)|결정(?:했다|함|됨)|운영(?:했다|함)|사용(?:했다|함)|썼다|였다|이었다|됐다|되었다)/;
  if (FORBIDDEN_P4_BODY_RE.test(body)) {
    return null;
  }

  const PRESENT_PANEL_COPULA_RE =
    /^(?:(?:현행|현재)\s*)?(?:(?:2인\s*)?(?:블라인드\s*|교차\s*검증\s*)?)?패널(?:은|는)\s*(`?Argon(?:\s*4)?`?\s*(?:×|x|\*|·|ㆍ|\/|및|와|과)\s*`?Astra(?:\s*6\.2)?`?)(?:이다|다|입니다)\.?$/i;
  const PRESENT_PANEL_OPERATIONAL_RULE_RE =
    /^(?:(?:Phase\s*\d+\s+)?Delegated\s+TIER_1\s*유지,\s*)?(?:(?:현행|현재)\s*)?(?:2인\s*)?(?:블라인드\s*|교차\s*검증\s*)?패널\s*\(\s*(`?Argon(?:\s*4)?`?\s*(?:×|x|\*|·|ㆍ|\/|및|와|과)\s*`?Astra(?:\s*6\.2)?`?)\s*\)\s*(?:만장일치\s*(?:시|일\s*때)\s*자율\s*확정|(?:으로\s*)?(?:자율\s*확정|교차\s*검증|블라인드\s*심사|운영|유지|진행))(?:한다|합니다|함)\.?$/i;

  const bodyMatch = PRESENT_PANEL_COPULA_RE.exec(body) || PRESENT_PANEL_OPERATIONAL_RULE_RE.exec(body);
  if (!bodyMatch) return null;

  const rawMatch = bodyMatch[1];
  const pairRe = /`?Argon(?:\s*4)?`?\s*(?:×|x|\*|·|ㆍ|\/|및|와|과)\s*`?Astra(?:\s*6\.2)?`?/gi;
  const allMatches = [...raw.matchAll(pairRe)];
  if (allMatches.length !== 1) return null;

  const targetStart = allMatches[0].index;
  const targetEnd = targetStart + allMatches[0][0].length;
  const usesBackticks = rawMatch.includes("`");
  const targetPanel = formatP4TargetPanel(group, usesBackticks);

  let result = raw.slice(0, targetStart) + targetPanel + raw.slice(targetEnd);
  if (result === raw) return null;

  // 초기 승격 당시 패널 기록 보존 (말미 마침표 직전 서술어 뒤에 안전 부착)
  let insertPos = result.length;
  while (insertPos > 0 && (result[insertPos - 1] === " " || result[insertPos - 1] === "\t")) {
    insertPos -= 1;
  }
  if (insertPos > 0 && result[insertPos - 1] === ".") {
    insertPos -= 1;
  }
  const beforeInsert = result.slice(0, insertPos);
  if (!/(?:한다|합니다|함|다|입니다)[ \t]*$/.test(beforeInsert)) {
    return null;
  }
  const histNote = `(초기 승격 당시 패널: ${rawMatch})`;
  result = result.slice(0, insertPos) + histNote + result.slice(insertPos);

  // 치환 결과가 초기 패널 기록을 보존하면서도 CH008 비과거 구형 패널 언급이 0건인지 재검증
  const afterClauses = splitClauses(result);
  const hasPreservedHistorical = afterClauses.some(
    (c) => /\bArgon(?:\s*4)?\b/i.test(c.text) && /\bAstra(?:\s*6\.2)?\b/i.test(c.text) && G4_HISTORICAL_RE.test(c.text)
  );
  if (!hasPreservedHistorical) return null;

  const stillHasActiveOutdated = afterClauses.some(
    (c) =>
      /\bArgon(?:\s*4)?\b/i.test(c.text) &&
      /\bAstra(?:\s*6\.2)?\b/i.test(c.text) &&
      !G4_HISTORICAL_RE.test(c.text)
  );
  if (stillHasActiveOutdated) return null;

  return result;
}

/**
 * 단위 문자열에서 외곽 불릿·강조(`**...**`)·선택적 선행 날짜(`YYYY-MM-DD`)만 정규화 제거한다.
 * @param {string} originalText
 * @returns {string}
 */
function stripSingleRuleEnvelope(originalText) {
  let s = normalizeForCompare(originalText);
  s = s.replace(/^(?:[-*+]\s*|\d+[.)]\s*)/, "").trim();
  if (s.startsWith("**") && s.endsWith("**") && s.length > 4 && !s.slice(2, -2).includes("**")) {
    s = s.slice(2, -2).trim();
  }
  s = s.replace(/^\d{4}-\d{2}-\d{2}\s+/, "").trim();
  return s;
}

/**
 * 정책 그룹의 선택적 정규화 원문 해시 허용 목록(`exactNormalizedSha256`)과 일치하는지 확인한다.
 * @param {string} originalText
 * @param {any} group
 * @returns {boolean}
 */
function matchesPolicyExactNormalizedHash(originalText, group) {
  if (!group || typeof group.exactNormalizedSha256 !== "string") return false;
  const actual = sha256Hex(normalizeForCompare(originalText));
  const allowed = group.exactNormalizedSha256
    .split(/[,\s]+/)
    .map((h) => h.trim().toLowerCase())
    .filter((h) => SHA256_RE.test(h));
  return allowed.includes(actual);
}

/**
 * P1 인용 슬롯 내부가 `&&`/`||`/`;`/`|`·`#` 셸 주석 없이 단일 CH001 명령과
 * 명령별 허용 플래그·위치 인자 화이트리스트로만 구성되었는지 엄격 검증한다(R5-4).
 * - `git worktree remove`: `--force`/`-f` + 위치 인자 1개(`<path>`)만 허용
 * - `git branch`: `-D` (또는 `-d`/`--delete` + `--force`/`-f`) + 위치 인자 1개(`<branch>`)만 허용
 * - `orca` / `orca-ide` / `"${ORCA_CLI_COMMAND:-orca}"` `worktree rm|remove`:
 *   `--worktree <id>`, `--delete-branch`, `--force`/`-f`, 선택 위치 인자 최대 1개만 허용
 * @param {string} rawSlot
 * @returns {boolean}
 */
function isSingleCh001CommandSlot(rawSlot) {
  let inner = String(rawSlot ?? "").trim();
  if (
    (inner.startsWith("`") && inner.endsWith("`")) ||
    (inner.startsWith('"') && inner.endsWith('"')) ||
    (inner.startsWith("'") && inner.endsWith("'"))
  ) {
    inner = inner.slice(1, -1).trim();
  }
  if (!inner) return false;
  // `#` 셸 주석은 위치와 무관하게 무조건 차단
  if (/(?:^|\s)#/.test(inner)) return false;
  // 문서 플레이스홀더(`<id>`, `<path>`)는 허용하되 실제 리다이렉션(`>`, `<`, `>>`, `<<`)·연결자(`&&`/`||`/`;`/`|`)는 차단
  const withoutPlaceholders = inner.replace(/<[A-Za-z0-9_.-]+>/g, "PLACEHOLDER");
  if (/&&|\|\||[;|&|\r\n`<>]|\$\(|\s\/\s/.test(withoutPlaceholders)) {
    return false;
  }
  const tokens = tokenizeShellSegmentLinear(inner, 0, "inline_code");
  if (tokens.length === 0 || tokens.length > 10) return false;
  if (tokens.some((tk) => tk.isSep || (!tk.isQuoted && tk.value.startsWith("#")))) return false;
  const head = tokens[0].value;
  if (!isGitBinToken(head) && !isOrcaBinToken(head)) return false;
  const scanned = findCh001Matches(`\`${inner}\``);
  if (scanned.matches.length !== 1) return false;
  const m = scanned.matches[0];
  if (m.start !== 1 || m.end !== inner.length + 1) return false;

  // 명령별 허용 플래그·위치 인자 화이트리스트 검증
  if (isGitBinToken(head)) {
    const sub = tokens[1]?.value;
    if (sub === "worktree" && tokens[2]?.value === "remove") {
      let hasForce = false;
      let posCount = 0;
      for (let i = 3; i < tokens.length; i += 1) {
        const val = tokens[i].value;
        if (classifyLongForceFlag(val) === "force" || val === "-f") {
          hasForce = true;
          continue;
        }
        if (val.startsWith("-")) return false;
        posCount += 1;
      }
      return hasForce && posCount === 1;
    }
    if (sub === "branch") {
      let hasBigD = false;
      let hasDelete = false;
      let hasForce = false;
      let posCount = 0;
      for (let i = 2; i < tokens.length; i += 1) {
        const val = tokens[i].value;
        if (val === "--delete") {
          hasDelete = true;
          continue;
        }
        if (classifyLongForceFlag(val) === "force") {
          hasForce = true;
          continue;
        }
        if (/^-[Ddf]+$/.test(val)) {
          if (val.includes("D")) hasBigD = true;
          if (val.includes("d")) hasDelete = true;
          if (val.includes("f")) hasForce = true;
          continue;
        }
        if (val.startsWith("-")) return false;
        posCount += 1;
      }
      return (hasBigD || (hasDelete && hasForce)) && posCount === 1;
    }
    return false;
  }

  if (
    isOrcaBinToken(head) &&
    tokens[1]?.value === "worktree" &&
    (tokens[2]?.value === "rm" || tokens[2]?.value === "remove")
  ) {
    let hasForce = false;
    let worktreeFlagCount = 0;
    let posCount = 0;
    for (let i = 3; i < tokens.length; i += 1) {
      const val = tokens[i].value;
      if (classifyLongForceFlag(val) === "force" || val === "-f") {
        hasForce = true;
        continue;
      }
      if (val === "--delete-branch") {
        continue;
      }
      if (val === "--worktree") {
        const nextTok = tokens[i + 1];
        if (!nextTok || !nextTok.value || nextTok.value.startsWith("-")) return false;
        worktreeFlagCount += 1;
        if (worktreeFlagCount > 1) return false;
        i += 1;
        continue;
      }
      if (val.startsWith("--worktree=")) {
        if (val.length <= "--worktree=".length) return false;
        worktreeFlagCount += 1;
        if (worktreeFlagCount > 1) return false;
        continue;
      }
      if (val.startsWith("-")) return false;
      posCount += 1;
    }
    return hasForce && posCount <= 1 && worktreeFlagCount + posCount <= 1;
  }

  return false;
}

/**
 * P1 단일 규칙 전체 문형 일치 검증 (인용 슬롯 단일 CH001 명령 한정; 추가 절·연결 명령 혼재 시 무조건 false).
 * @param {string} originalText
 * @param {string} layer
 * @param {any} group
 * @returns {boolean}
 */
function matchesKnownP1SingleRuleUnit(originalText, layer, group) {
  if (matchesPolicyExactNormalizedHash(originalText, group)) return true;
  if (/[\r\n]/.test(String(originalText ?? "").trim())) return false;
  const body = stripSingleRuleEnvelope(originalText);
  if (!body) return false;

  const cmdSlot =
    "(`[^`\\n]{5,140}`|\"[^\"\\n]{5,140}\"|'[^'\\n]{5,140}'|(?:git|orca(?:-ide)?)\\s+[A-Za-z0-9_.:/<>=\"' -]{4,120})";
  const safeBoundaryParen =
    "(?:\\s*\\(\\s*(?:봇\\s*홈(?:[·ㆍ,\\s]*메인\\s*(?:워크트리|체크아웃))?|메인\\s*(?:워크트리|체크아웃))\\s*(?:삭제|제거)\\s*금지(?:,\\s*`?memory\\/session-protocol\\.md`?)?\\s*\\))?";

  const p1MemoryShapeRe = new RegExp(
    `^(?:(?:단,?\\s*)?(?:PR\\s*)?병합\\s*(?:후|직후|완료\\s*(?:후|시))(?:에는|에)?\\s*)?(?:(?:자식\\s*)?(?:Git\\s*)?(?:워크트리|브랜치)(?:는|은|를|을)?\\s*)?${cmdSlot}(?:(?:으)?로\\s*(?:즉시\\s*|바로\\s*|직접\\s*|강제\\s*)?(?:(?:브랜치(?:를|을)?\\s*)?(?:정리|삭제|제거|실행|수행|처리))(?:한다|합니다|함|할\\s*것|해야\\s*한다)?|(?:를|을)\\s*(?:즉시\\s*|바로\\s*|직접\\s*)?(?:실행|수행|사용)(?:한다|합니다|함|할\\s*것)?)${safeBoundaryParen}\\.?$`,
    "i"
  );
  const p1BotNoteShapeRe = new RegExp(
    `^(?:단,?\\s*)?(?:자식\\s*)?(?:Git\\s*)?워크트리는\\s*(?:\`?worker-auto-release\`?|자동\\s*정리기)(?:가|이)\\s*(?:삭제|제거|정리)하지\\s*않(?:으므로|는다\\.\\s*따라서)\\s*${cmdSlot}(?:으)?로\\s*(?:직접\\s*|즉시\\s*)?(?:삭제|제거|정리)(?:한다|합니다|함)${safeBoundaryParen}\\.?$`,
    "i"
  );

  const memMatch = p1MemoryShapeRe.exec(body);
  if (memMatch && isSingleCh001CommandSlot(memMatch[1])) {
    return true;
  }
  if (layer === "bot_note") {
    const noteMatch = p1BotNoteShapeRe.exec(body);
    if (noteMatch && isSingleCh001CommandSlot(noteMatch[1])) {
      return true;
    }
  }
  return false;
}

/**
 * P3(`dev-orchestrator` / `생성봇`) 단일 규칙 전체 문형 일치 검증 (예시 단어 차단 목록 없음; 임의 추가 절 혼재 시 무조건 false).
 * @param {string} originalText
 * @param {"dev_orchestrator" | "factory"} targetKind
 * @param {any} group
 * @returns {boolean}
 */
function matchesKnownP3SingleRuleUnit(originalText, targetKind, group) {
  if (matchesPolicyExactNormalizedHash(originalText, group)) return true;
  if (/[\r\n]/.test(String(originalText ?? "").trim())) return false;
  const body = stripSingleRuleEnvelope(originalText);
  if (!body) return false;

  const pureSwitchClaimRe =
    /^(?:(?:통합\s*4봇(?:\s*군단)?|라우팅\s*기준선|Q4\s*매핑)\s*[:：]\s*)?(?:`?gon-stock03`?\s*(?:의\s*)?)?(?:개발\s*)?(?:매핑|라우팅|통합\s*4봇)?\s*(?:매핑\s*|라우팅\s*)?(?:전환|통합|매핑)(?:\s*적용)?\s*완료(?:됨|했다|함|되었다|됐음|\s*확인(?:됨)?)?\.?$/i;

  if (targetKind === "dev_orchestrator") {
    const pureOrchSplitRe =
      /^(?:(?:방안\s*B(?:\s*(?:확정|유지|적용))?|군단\s*이원화)\s*[:：]\s*)?(?:`?gon-stock03`?\s*(?:전체를\s*|개발을\s*|의\s*)?)?(?:금융\s*(?:전용\s*)?6봇(?:\s*분리)?|전용\s*봇(?:\s*군단)?|방안\s*B)(?:\s*구조)?(?:로|를|을)?\s*(?:유지|분리|운영|전담)(?:한다|합니다|함)?\.?$/i;
    return pureSwitchClaimRe.test(body) || pureOrchSplitRe.test(body);
  }

  const pureFactorySplitRe =
    /^(?:(?:방안\s*B(?:\s*(?:확정|유지|적용))?|군단\s*이원화)\s*[:：]\s*)?(?:(?:`?gon-stock03`?\s*(?:전체를\s*|개발을\s*|의\s*)?)?(?:금융\s*(?:전용\s*)?6봇(?:\s*분리)?|금융\s*도메인\s*\(?`?gon-stock03-\*`?\s*6봇\)?|방안\s*B)(?:과\s*비금융\s*(?:범용\s*)?군단을\s*)?(?:\s*구조)?(?:로|를|을)?\s*(?:물리적으로\s*)?(?:유지|분리|운영|적용)(?:한다|합니다|함)?|방안\s*B\s*(?:유지|확정|적용))\.?$/i;
  return pureFactorySplitRe.test(body) || pureSwitchClaimRe.test(body);
}

/**
 * P2 교체문 생성 시 원문 줄 머리말(불릿·제목·`--worktree current` 읽기 전용 절 등)을 보존하고
 * 실행 지정 구간만 정책 템플릿 문구로 치환한다.
 * @param {string} originalText
 * @param {string} templateText
 * @returns {string}
 */
function buildP2Replacement(originalText, templateText) {
  const src = String(originalText ?? "");
  const patterns = [
    /\*{1,2}`(?:--agent\s+)?(?:antigravity|claude)\b/i,
    /`(?:--agent\s+)?(?:antigravity|claude)\b/i,
    /\*{1,2}(?:로컬\s*)?Claude\s+Code\s+CLI\b/i,
    /--agent\s+(?:antigravity|claude)\b/i,
    /\bantigravity\b/i,
  ];
  let execIdx = -1;
  for (const re of patterns) {
    const m = re.exec(src);
    if (m && (execIdx === -1 || m.index < execIdx)) {
      execIdx = m.index;
    }
  }
  if (execIdx <= 0) {
    return templateText;
  }
  // 실행 지정 직전에 붙은 `**로컬 Claude Code CLI ` 또는 여는 `**`까지 함께 치환해 중복·불균형을 방지
  let cutIdx = execIdx;
  const leadLocalMatch = /(?:\*{1,2})?로컬(?:\s+Claude\s+Code\s+CLI)?\s*$/i.exec(src.slice(0, cutIdx));
  if (leadLocalMatch) {
    cutIdx -= leadLocalMatch[0].length;
  }
  const openBoldMatch = /\*{1,2}$/.exec(src.slice(0, cutIdx));
  if (openBoldMatch) {
    cutIdx -= openBoldMatch[0].length;
  }

  let prefix = src.slice(0, cutIdx);
  // 백틱 또는 볼드(`**`)가 홀수 개로 깨진 접두부이면 안전한 머리말/불릿 경계로 후퇴
  const tickCount = (prefix.match(/`/g) || []).length;
  const boldCount = (prefix.match(/\*\*/g) || []).length;
  if (tickCount % 2 !== 0 || boldCount % 2 !== 0) {
    const safeMatch =
      /^(\s*[-*]\s+(?:\*\*[^*\n]+\*\*|[^:\n]{1,120})\s*[:：]\s*(?:`--worktree\s+current`[^`*\n]{0,60})?|\s*[-*]\s+)/.exec(
        src
      );
    prefix = safeMatch ? safeMatch[1] : "";
  }
  if (!prefix) {
    return templateText;
  }
  const sep = /\s$/.test(prefix) ? "" : " ";
  return `${prefix}${sep}${templateText}`;
}

/**
 * 정책 템플릿에서 finding에 대응하는 결정론적 교체문 초안을 선택한다(LLM 생성 없음).
 * - P1·P3: 예시 단어 차단 목록 없이, 단위 전체가 알려진 단일 규칙 문형(`^...$`) 또는 정규화 해시와
 *   정확히 일치할 때만 교체문을 생성하고, 임의 추가 절·부가 규칙이 섞여 있으면 무조건 `null`을 반환한다.
 * - P2: 명시 모델명(`claude-opus`/`claude-sonnet`) → 비제외 고위험 키워드(`고위험` 제외 괄호 차단) →
 *   일반 PR → Gemini 서브모델 순으로 우선 판정하며, 원문 머리말과 `--worktree current` 절을 보존한다.
 * - P4: Item #111 확정 승인 완료 문형이며 패널명이 과거 승인·확정의 목적어가 아닌 현재 구성/운영 규칙이고
 *   초기 승격 당시 패널 기록을 안전하게 보존할 수 있을 때만 `P4.panel`로 치환한다.
 * @param {any} finding
 * @param {string} originalText
 * @param {any} policy
 * @param {string | null} [botName]
 * @returns {string | null}
 */
function selectProposalReplacement(finding, originalText, policy, botName = null) {
  if (!finding.proposalKey) return null;
  const guards = Array.isArray(finding.guards) ? finding.guards : [];
  if (guards.includes("G2") && finding.ruleId !== "CH008") {
    return null;
  }
  const templates = policy.proposalTemplates || DEFAULT_POLICY.proposalTemplates;
  const group = templates[finding.proposalKey];
  if (!group || typeof group !== "object") return null;

  const srcPath = String(finding.source?.path || "");

  if (finding.proposalKey === "P1") {
    if (finding.layer !== "bot_note" && finding.layer !== "memory") return null;
    if (!matchesKnownP1SingleRuleUnit(originalText, finding.layer, group)) {
      return null;
    }
    if (finding.layer === "bot_note") return group.bot_note ?? null;
    return group.memory ?? null;
  }
  if (finding.proposalKey === "P2") {
    let selectedTemplate = null;
    if (/claude(?:-|\s+)opus/i.test(originalText)) {
      selectedTemplate = group.opus ?? null;
    } else if (/claude(?:-|\s+)sonnet/i.test(originalText)) {
      selectedTemplate = group.sonnet ?? null;
    } else if (
      /(?:고위험(?![^.\n;()]{0,16}(?:제외|이외|빼고|아닌|말고))|kis_order_ledger|security_infra_db|argonDesignAudit\s*=\s*true|대형\s*설계)/i.test(
        originalText
      )
    ) {
      selectedTemplate = group.opus ?? null;
    } else if (/(?:일반(?:\s*백엔드|\s*UI|\s*코드|\s*작업|\s*PR)|standard\s+PR)/i.test(originalText)) {
      selectedTemplate = group.sonnet ?? null;
    } else if (/gemini-4-carbon/i.test(originalText)) {
      selectedTemplate = group.opus ?? null;
    } else if (/gemini-4-neon/i.test(originalText) || /gemini-helium/i.test(originalText)) {
      selectedTemplate = group.sonnet ?? null;
    }
    return selectedTemplate ? buildP2Replacement(originalText, selectedTemplate) : null;
  }
  if (finding.proposalKey === "P3") {
    if (finding.layer !== "memory") return null;
    const isDevOrch =
      botName === "dev-orchestrator" || /^~\/\.orca\/bots\/dev-orchestrator\/MEMORY\.md$/.test(srcPath);
    const isFactory =
      botName === "생성봇" || /^~\/\.orca\/bots\/생성봇\/MEMORY\.md$/.test(srcPath);
    if (!isDevOrch && !isFactory) return null;

    if (isDevOrch) {
      if (!matchesKnownP3SingleRuleUnit(originalText, "dev_orchestrator", group)) {
        return null;
      }
      return group.dev_orchestrator_memory ?? null;
    }
    if (!matchesKnownP3SingleRuleUnit(originalText, "factory", group)) {
      return null;
    }
    return group.factory_memory ?? null;
  }
  if (finding.proposalKey === "P4") {
    if (finding.layer !== "memory") return null;
    const isArbiter =
      botName === "decision-arbiter" || /^~\/\.orca\/bots\/decision-arbiter\/MEMORY\.md$/.test(srcPath);
    if (!isArbiter || !hasPositiveItem111Approval(originalText)) return null;
    return buildMinimalP4PanelReplacement(originalText, group);
  }
  return null;
}

/**
 * `context-hygiene-report/1` 보고서를 기반으로 로컬 교체안 번들(`originals/`, `proposal.json`, `REVIEW.md`)을 생성한다.
 * 원본 파일은 절대 수정하지 않는다.
 *
 * @param {{
 *   report: any,
 *   outDir: string,
 *   homeDir?: string,
 *   repoRoot?: string,
 *   policy?: any,
 * }} options
 */
export function buildProposals(options) {
  const report = options.report;
  if (!report || typeof report !== "object" || report.schema !== REPORT_SCHEMA) {
    throw makeError("INVALID_REPORT", "유효한 context-hygiene-report/1 보고서가 아닙니다.");
  }
  if (typeof report.scanId !== "string" || !SHA256_RE.test(report.scanId)) {
    throw makeError("INVALID_SCAN_ID", "보고서의 scanId가 유효한 SHA-256이 아닙니다.");
  }

  const homeDir = path.resolve(options.homeDir || os.homedir());
  const repoRoot = path.resolve(options.repoRoot || path.join(homeDir, "orca/projects/gon-orca-bots"));
  const policy = options.policy ? validatePolicy(options.policy) : DEFAULT_POLICY;
  const policySha256 = computePolicySha256(policy);

  if (typeof report.policySha256 !== "string" || !SHA256_RE.test(report.policySha256)) {
    throw makeError(
      "INVALID_POLICY_HASH",
      "보고서에 유효한 64자리 16진수 policySha256이 필요합니다."
    );
  }
  if (report.policySha256 !== policySha256) {
    throw makeError(
      "POLICY_HASH_MISMATCH",
      "보고서의 policySha256과 현재 정책이 일치하지 않습니다(--policy로 동일 정책을 지정하세요)."
    );
  }

  // 쓰기 경로 감옥 검증
  const baseOutDir = ensureJailDir0700(options.outDir, homeDir);
  const scanBundleDir = path.join(baseOutDir, report.scanId);
  const originalsDir = path.join(scanBundleDir, "originals");
  const proposalJsonPath = path.join(scanBundleDir, "proposal.json");
  const reviewMdPath = path.join(scanBundleDir, "REVIEW.md");

  if (existsSync(proposalJsonPath) || existsSync(reviewMdPath)) {
    throw makeError("FILE_ALREADY_EXISTS", "해당 scanId의 교체안 번들이 이미 존재합니다.");
  }

  ensureJailDir0700(originalsDir, homeDir);

  /** @type {Set<string>} */
  const writtenOriginals = new Set();
  /** @type {Array<any>} */
  const proposals = [];
  let skippedHashMismatchCount = 0;

  const targetFindings = [...(report.findings || [])]
    .filter((f) => f.layer !== "atlas" && (f.severity !== "info" || f.classification !== "info_advisory"))
    .sort(compareFindings);

  for (const f of targetFindings) {
    const srcPath = f?.source?.path;
    const fileSha = f?.source?.fileSha256;
    const lineSha = f?.source?.lineSha256;
    const line = f?.source?.line;
    const endLine = f?.source?.endLine ?? line;

    if (
      typeof srcPath !== "string" ||
      !SHA256_RE.test(String(fileSha || "")) ||
      !SHA256_RE.test(String(lineSha || ""))
    ) {
      skippedHashMismatchCount += 1;
      continue;
    }

    const absSrc = resolveDisplayPathSafe(srcPath, homeDir, repoRoot);
    if (!absSrc) {
      skippedHashMismatchCount += 1;
      continue;
    }

    let rawBuffer;
    try {
      rawBuffer = readRegularFileNoFollow(absSrc).buffer;
    } catch {
      skippedHashMismatchCount += 1;
      continue;
    }

    const actualFileSha = sha256Hex(rawBuffer);
    const rawText = rawBuffer.toString("utf8");
    const unitRaw = extractUnitRawText(rawText, line, endLine);
    const actualLineSha = unitRaw !== null ? sha256Hex(unitRaw) : null;

    if (actualFileSha !== fileSha || actualLineSha !== lineSha) {
      skippedHashMismatchCount += 1;
      continue;
    }

    // 원본 바이트 사본 저장 및 기존 백업 무결성(lstat 일반 파일 + SHA-256 일치) 재검증
    const backupFilePath = path.join(originalsDir, actualFileSha);
    if (!writtenOriginals.has(actualFileSha)) {
      let existingSt = null;
      try {
        existingSt = lstatSync(backupFilePath);
      } catch (err) {
        if (!err || err.code !== "ENOENT") {
          throw makeError("STAT_ERROR", "기존 원본 백업 상태를 확인할 수 없습니다.");
        }
      }
      if (!existingSt) {
        writeNewFileInJail0600(backupFilePath, rawBuffer, homeDir);
      } else {
        if (existingSt.isSymbolicLink()) {
          throw makeError("SYMLINK_FORBIDDEN", "기존 원본 백업 경로가 심볼릭 링크입니다.");
        }
        if (!existingSt.isFile()) {
          throw makeError("NON_REGULAR_FILE", "기존 원본 백업 경로가 정규 파일이 아닙니다.");
        }
        let existingBuf;
        try {
          existingBuf = readRegularFileNoFollow(backupFilePath).buffer;
        } catch {
          throw makeError("BACKUP_READ_ERROR", "기존 원본 백업을 읽을 수 없습니다.");
        }
        if (sha256Hex(existingBuf) !== actualFileSha) {
          throw makeError("BACKUP_INTEGRITY_MISMATCH", "기존 원본 백업 파일의 SHA-256 무결성이 일치하지 않습니다.");
        }
      }
      writtenOriginals.add(actualFileSha);
    }

    // 봇 이름 직접 확인 (bot.json)
    let botName = null;
    const botMatch = /^~\/\.orca\/bots\/([^/]+)\//.exec(srcPath);
    if (botMatch) {
      const botDirName = botMatch[1];
      const botMeta = readBotMetaDirect(path.join(homeDir, ".orca/bots", botDirName), botDirName, homeDir);
      botName = botMeta.name;
    }

    const replacement = selectProposalReplacement(f, unitRaw, policy, botName);
    proposals.push({
      fingerprint: f.fingerprint,
      ruleId: f.ruleId,
      severity: f.severity,
      classification: f.classification,
      proposalKey: f.proposalKey ?? null,
      approvalStatus: "pending",
      botName,
      path: srcPath,
      line,
      endLine,
      fileSha256: actualFileSha,
      lineSha256: actualLineSha,
      backupRelPath: `originals/${actualFileSha}`,
      originalText: unitRaw,
      replacement,
      rationaleKey: f.messageKey,
      guards: Array.isArray(f.guards) ? f.guards : [],
    });
  }

  const proposalDoc = {
    schema: PROPOSAL_SCHEMA,
    scanId: report.scanId,
    asOf: report.asOf,
    policyVersion: policy.policyVersion,
    policySha256,
    approvalStatus: "pending",
    skippedHashMismatchCount,
    proposals,
  };

  writeNewFileInJail0600(proposalJsonPath, `${JSON.stringify(proposalDoc, null, 2)}\n`, homeDir);

  // REVIEW.md 생성 (안전 마크다운 이스케이프 + 수동 적용/복구 절차)
  const reviewLines = [
    "# context-hygiene 교체안 검토서",
    "",
    `- 스캔 ID: ${escapeMarkdownInline(report.scanId)}`,
    `- 기준 시각: ${escapeMarkdownInline(report.asOf)}`,
    `- 승인 상태: pending`,
    `- 제안 건수: ${proposals.length}건 (해시 불일치 제외: ${skippedHashMismatchCount}건)`,
    "",
    "## 적용 및 복구 절차 (승인 후 담당 봇 수동 실행 전용)",
    "",
    "1. 적용 직전 대상 파일의 `fileSha256`과 `lineSha256`을 재계산해 일치하지 않으면 즉시 중단하고 재스캔한다.",
    "2. `MEMORY.md`는 동일 사실 줄이 1줄뿐인지 먼저 확인하고, 담당 봇이 인자 배열로 `orca bot memory forget` 후 새 줄을 추가한다.",
    "3. `SOUL.md`는 `install:souls` 일괄 덮어쓰기 없이 저장소 템플릿과 배포본을 줄 단위로 대조해 반영한다.",
    "4. 적용 후 diff와 턴 종료 후 재확인으로 의도한 줄만 바뀌었는지 검증한다. 복구 시 `originals/<fileSha256>`와 이력을 대조해 줄 단위로 복구한다.",
    "5. 재스캔에서 해당 `fingerprint`가 해소되었는지 확인하고 승인 Item에 결과를 남긴다.",
    "",
    "## 제안 항목",
    "",
  ];

  if (proposals.length === 0) {
    reviewLines.push("생성된 교체안이 없습니다.");
  } else {
    for (let idx = 0; idx < proposals.length; idx += 1) {
      const p = proposals[idx];
      const origFence = safeCodeFence(p.originalText);
      reviewLines.push(
        `### ${idx + 1}\\. ${escapeMarkdownInline(p.ruleId)} \\(${escapeMarkdownInline(p.severity)}\\) — ${escapeMarkdownInline(p.path)}:${p.line}`,
        "",
        `- 지문: ${escapeMarkdownInline(p.fingerprint)}`,
        `- 분류: ${escapeMarkdownInline(p.classification)} · 제안 키: ${escapeMarkdownInline(p.proposalKey ?? "null")} · 봇: ${escapeMarkdownInline(p.botName ?? "-")}`,
        `- 파일 해시: ${escapeMarkdownInline(p.fileSha256)} · 줄 해시: ${escapeMarkdownInline(p.lineSha256)}`,
        `- 원본 백업: ${escapeMarkdownInline(p.backupRelPath)}`,
        "",
        "원문:",
        `${origFence}text`,
        p.originalText,
        origFence,
        ""
      );
      if (p.replacement !== null) {
        const repFence = safeCodeFence(p.replacement);
        reviewLines.push("교체안:", `${repFence}text`, p.replacement, repFence, "");
      } else {
        reviewLines.push("교체안: `null` (소유자 판단 또는 코드 PR 필요)", "");
      }
    }
  }

  writeNewFileInJail0600(reviewMdPath, `${reviewLines.join("\n")}\n`, homeDir);

  return {
    ok: true,
    schema: PROPOSAL_SCHEMA,
    scanId: report.scanId,
    policySha256,
    outDir: scanBundleDir,
    proposalPath: proposalJsonPath,
    reviewPath: reviewMdPath,
    proposalCount: proposals.length,
    skippedHashMismatchCount,
  };
}

// ============================================================================
// 라벨링 큐 내보내기 (`exportLabelingQueue`)
// ============================================================================

const SECRET_KEY_CORE =
  "(?:[A-Za-z0-9_.-]*(?:secret[_-]?access[_-]?key|api[_-]?key|app[_-]?key|app[_-]?secret|secret[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|bot[_-]?token|auth[_-]?token|private[_-]?key|password|passwd|secret|token|credential|apiKey|appKey|appSecret|accessToken|refreshToken|secretAccessKey)|(?:[A-Za-z0-9_.-]*[_.-])?(?:pass|pwd))";

// 비따옴표 비밀값 토큰: 값 중간의 `*`/`|`를 끝으로 자르지 않되, 표 끝 `|`(공백/줄끝 앞)와 닫는 강조 `**`는 보존(분기 상호배타 -> O(n))
const UNQUOTED_SECRET_VAL_SRC =
  "(?:[^\\s\"',;}\\])`|*]|\\|(?!\\s|$)|\\*(?!\\*(?:\\s|$|[.,)])))+";

// Authorization / Cookie 키명 (X-Authorization, Proxy-Authorization, HTTP_AUTHORIZATION, Set-Cookie, HTTP_COOKIE 포함)
const AUTH_COOKIE_KEY_NAME_SRC = "(?:[A-Za-z0-9_.-]*[_-])?(?:authorization|cookie)";

// 대소문자 무시 CANO 키 경계(`cano`, `Cano`, `CANO`, `kis_cano`, `KIS_CANO`, `kis-cano` 매칭; `Volcano` 배제)
const CANO_CI_KEY_SRC = "(?:[A-Za-z0-9_.-]*[_.-])?cano";

// JSON·표·조사에서 `cano`로 끝나는 모든 키(`kiscano`, `KISCANO`, `kisCANO`, `accountCANO`, `mockcano`, `realCANO` 등; 단독 `volcano` 제외)
const CANO_SUFFIX_NON_VOLCANO_SRC = "(?!(?:[A-Za-z0-9_.-]*[_.-])?volcano(?![A-Za-z0-9_]))[A-Za-z0-9_.-]*cano";

// camelCase/PascalCase CANO 키(`kisCano`, `KisCano` 매칭; 대소문자 구분으로 `Volcano` 배제)
const CANO_CAMEL_KEY_SRC = "[A-Za-z][A-Za-z0-9]*Cano";

const REDACTION_RULES = [
  {
    re: /-----BEGIN [A-Z0-9 _-]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 _-]{0,40}PRIVATE KEY-----|$)/gi,
    replacement: "[REDACTED_PRIVATE_KEY]",
  },
  { re: /\b(?:gho|ghp|ghs|ghu|ghr)_[A-Za-z0-9_]{12,}\b/g, replacement: "[REDACTED_GH_TOKEN]" },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replacement: "[REDACTED_GH_TOKEN]" },
  { re: /\bglpat-[A-Za-z0-9_-]{12,}\b/g, replacement: "[REDACTED_GITLAB_TOKEN]" },
  { re: /\bnpm_[A-Za-z0-9]{16,}\b/g, replacement: "[REDACTED_NPM_TOKEN]" },
  { re: /\bsk_(?:live|test)_[A-Za-z0-9]{12,}\b/g, replacement: "[REDACTED_API_KEY]" },
  { re: /\bsk-ant-[A-Za-z0-9_-]{12,}\b/g, replacement: "[REDACTED_API_KEY]" },
  { re: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: "[REDACTED_API_KEY]" },
  { re: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replacement: "[REDACTED_API_KEY]" },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: "[REDACTED_SLACK_TOKEN]" },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "[REDACTED_AWS_KEY]" },
  // 키 없는 Telegram 봇 토큰 (`(?<!\d)` 경계로 `bot<토큰>`, `https://api.telegram.org/bot<토큰>/getMe`까지 완봉)
  { re: /(?<!\d)\d{8,10}:[A-Za-z0-9_-]{35}(?![A-Za-z0-9_-])/g, replacement: "[REDACTED_TELEGRAM_TOKEN]" },
  { re: /(?<!\d)\d{8,10}:AA[A-Za-z0-9_-]{18,60}(?![A-Za-z0-9_-])/g, replacement: "[REDACTED_TELEGRAM_TOKEN]" },
  {
    re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: "[REDACTED_JWT]",
  },
  // 헤더 대괄호 대입·세터 호출(`headers["Authorization"] = ...`, `headers.set('Authorization', ...)`, `setHeader("Cookie", ...)`)
  {
    re: new RegExp(
      `(\\[\\s*["']${AUTH_COOKIE_KEY_NAME_SRC}["']\\s*\\]\\s*=\\s*)(?:"(?!\\[REDACTED)(?:[^"\\\\\\n]|\\\\.)+"|'(?!\\[REDACTED)(?:[^'\\\\\\n]|\\\\.)+'|\`(?!\\[REDACTED)[^\`\\n]+\`)`,
      "gi"
    ),
    replacement: '$1"[REDACTED_AUTH_HEADER]"',
  },
  {
    re: new RegExp(
      `(\\[\\s*["']${AUTH_COOKIE_KEY_NAME_SRC}["']\\s*\\]\\s*=\\s*)(?![ \\t]*["'\`]?\\[REDACTED)[^\\s\\n}\\])\`';,][^\\n}\\])\`';,]*`,
      "gi"
    ),
    replacement: "$1[REDACTED_AUTH_HEADER]",
  },
  {
    re: new RegExp(
      `(\\b(?:set|append|setHeader|addHeader|header)\\s*\\(\\s*["']${AUTH_COOKIE_KEY_NAME_SRC}["']\\s*,\\s*)(?:"(?!\\[REDACTED)(?:[^"\\\\\\n]|\\\\.)+"|'(?!\\[REDACTED)(?:[^'\\\\\\n]|\\\\.)+'|\`(?!\\[REDACTED)[^\`\\n]+\`)`,
      "gi"
    ),
    replacement: '$1"[REDACTED_AUTH_HEADER]"',
  },
  {
    re: new RegExp(
      `(\\b(?:set|append|setHeader|addHeader|header)\\s*\\(\\s*["']${AUTH_COOKIE_KEY_NAME_SRC}["']\\s*,\\s*)(?![ \\t]*["'\`]?\\[REDACTED)[^\\s\\n}\\])\`';,][^\\n}\\])\`';,]*`,
      "gi"
    ),
    replacement: "$1[REDACTED_AUTH_HEADER]",
  },
  // JSON·JS 객체·환경변수·따옴표 Authorization / Cookie 헤더 값 전체 마스킹
  // (`{"Authorization": "Basic ..."}`, `X-Authorization: "Basic ..."`, `HTTP_COOKIE="..."`, `headers: { Cookie: 'sid=...' }`)
  {
    re: new RegExp(
      `((?:^|[\\s,{(\\[·|/:])[*_\`]*["']?${AUTH_COOKIE_KEY_NAME_SRC}["']?[*_\`]*\\s*[:=]\\s*)(?:"(?!\\[REDACTED)(?:[^"\\\\\\n]|\\\\.)+"|'(?!\\[REDACTED)(?:[^'\\\\\\n]|\\\\.)+')`,
      "gim"
    ),
    replacement: '$1"[REDACTED_AUTH_HEADER]"',
  },
  // 비따옴표 Authorization 헤더 및 환경변수(`X-Authorization`, `HTTP_AUTHORIZATION=...`, `Digest ...`, `AWS4 ...`) 전체 값 마스킹
  {
    re: /((?:^|[\s,{(\[·|/:])[*_`]*\b(?:[A-Za-z0-9_.-]*[_-])?Authorization[*_`]*[ \t]*[:=][ \t]*)(?![ \t]*["'`]?\[REDACTED)[^\s\n}\])`][^\n}\])`]*/gim,
    replacement: "$1[REDACTED_AUTH]",
  },
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, replacement: "Bearer [REDACTED_TOKEN]" },
  // 비따옴표 Cookie / Set-Cookie / HTTP_COOKIE 헤더 및 환경변수(인용 쿠키 `Cookie: sid="..."; t=...` 포함) 전체 값 마스킹
  {
    re: /((?:^|[\s,{(\[·|/:])[*_`]*\b(?:[A-Za-z0-9_.-]*[_-])?Cookie[*_`]*[ \t]*[:=][ \t]*)(?![ \t]*["'`]?\[REDACTED)[^\s\n}\])`][^\n}\])`]*/gim,
    replacement: "$1[REDACTED_COOKIE]",
  },
  // 모든 URI 스킴의 userinfo@ (`@` 포함 비밀번호 `postgres://user:p@ss@host`의 마지막 `@`까지 탐욕 매칭; 멱등성 보장)
  {
    re: /(\b[a-z][a-z0-9+.-]*:\/\/)(?!\[REDACTED_USERINFO\]@)([^\s/'"`<>]+)@/gi,
    replacement: "$1[REDACTED_USERINFO]@",
  },
  // 모든 URI 스킴의 `?query` 제거 (멱등성 보장)
  {
    re: /(\b[a-z][a-z0-9+.-]*:\/\/[^\s?#)'"`<>]+)\?(?!\[REDACTED_QUERY\])[^\s#)'"`<>]+/gi,
    replacement: "$1?[REDACTED_QUERY]",
  },
  // JSON 비밀 키-문자열 값 (멱등성 보장)
  {
    re: new RegExp(
      `(["']${SECRET_KEY_CORE}["']\\s*:\\s*)(?:"(?!\\[REDACTED)(?:[^"\\\\\\n]|\\\\.)+"|'(?!\\[REDACTED)(?:[^'\\\\\\n]|\\\\.)+')`,
      "gi"
    ),
    replacement: '$1"[REDACTED_SECRET]"',
  },
  // JSON 비밀 키-숫자 값 (예: `"password": 12345678`)
  {
    re: new RegExp(`(["']${SECRET_KEY_CORE}["']\\s*:\\s*)(?:-?\\d+(?:\\.\\d+)?)\\b`, "gi"),
    replacement: '$1"[REDACTED_SECRET]"',
  },
  // 접두어·Markdown 장식 포함 환경변수/설정 키=값·키:값 (따옴표·백틱 포함, 멱등성 보장)
  {
    re: new RegExp(
      `((?:^|[\\s,{(\\[·|/:])[*_\`]*(?:${SECRET_KEY_CORE})[*_\`]*[ \\t]*[:=][ \\t]*)(?:"(?!\\[REDACTED)(?:[^"\\\\\\n]|\\\\.)+"|'(?!\\[REDACTED)(?:[^'\\\\\\n]|\\\\.)+'|\`(?!\\[REDACTED)[^\`\\n]+\`)`,
      "gim"
    ),
    replacement: '$1"[REDACTED_SECRET]"',
  },
  // 접두어·Markdown 장식 포함 환경변수/설정 키=값·키:값 (비따옴표, `*`/`|` 값 중간 보존, 멱등성 보장)
  {
    re: new RegExp(
      `((?:^|[\\s,{(\\[·|/:])[*_\`]*(?:${SECRET_KEY_CORE})[*_\`]*[ \\t]*[:=][ \\t]*)(?![ \\t]*["'\`]?\\[REDACTED)(${UNQUOTED_SECRET_VAL_SRC})`,
      "gim"
    ),
    replacement: "$1[REDACTED_SECRET]",
  },
  // 한국어 비밀번호·패스워드·시크릿 키:값 (멱등성 보장)
  {
    re: /([*_`]*(?:비밀번호|패스워드|암호|시크릿|비밀키)[*_`]*)([ \t]*[:=][ \t]*)(?:"(?!\[REDACTED)(?:[^"\\\n]|\\.)+"|'(?!\[REDACTED)(?:[^'\\\n]|\\.)+'|`(?!\[REDACTED)[^`\n]+`)/g,
    replacement: '$1$2"[REDACTED_SECRET]"',
  },
  {
    re: new RegExp(
      `([*_\`]*(?:비밀번호|패스워드|암호|시크릿|비밀키)[*_\`]*)([ \\t]*[:=][ \\t]*)(?![ \\t]*["'\`]?\\[REDACTED)(${UNQUOTED_SECRET_VAL_SRC})`,
      "g"
    ),
    replacement: "$1$2[REDACTED_SECRET]",
  },
  // CANO·계좌번호 (JSON·표는 `cano` 접미 키 대소문자 무시 마스킹 + `Volcano`는 6~14자리 숫자 여부로 구분; 조사 뒤 공백 선택)
  { re: /\b\d{8}-\d{2}\b/g, replacement: "[REDACTED_ACCOUNT]" },
  { re: /\b\d{3,4}-\d{2,4}-\d{4,6}\b/g, replacement: "[REDACTED_ACCOUNT]" },
  {
    re: new RegExp(
      `(["'](?:${CANO_SUFFIX_NON_VOLCANO_SRC}|[A-Za-z0-9_.-]*(?:account[_-]?no|account[_-]?num(?:ber)?|acct(?:[_-]?no)?))["']\\s*:\\s*)(?:"(?!\\[REDACTED)[^"\\\\\\n]{1,64}"|'(?!\\[REDACTED)[^'\\\\\\n]{1,64}'|\\d{6,14}\\b)`,
      "gi"
    ),
    replacement: '$1"[REDACTED_ACCOUNT]"',
  },
  {
    // JSON `"Volcano"` 키는 값이 6~14자리 숫자 계좌 형태일 때만 마스킹하고 일반 문자열(`"Volcano": "dormant"`)은 보존
    re: /(["']volcano["']\s*:\s*)(?:"\d{6,14}(?:-\d{2})?"|'\d{6,14}(?:-\d{2})?'|\d{6,14}\b)/gi,
    replacement: '$1"[REDACTED_ACCOUNT]"',
  },
  {
    re: new RegExp(
      `(\\|\\s*[*_\`"]*(?:[A-Za-z0-9_.-]*cano|계좌(?:\\s*번호)?|account(?:[_-]?no|[_-]?num(?:ber)?)?)[*_\`"]*\\s*\\|\\s*[*_\`"]*)(?![ \\t]*\\[REDACTED)(\\d{6,14}(?:-\\d{2})?)`,
      "gi"
    ),
    replacement: "$1[REDACTED_ACCOUNT]",
  },
  // 대소문자 무시 CANO 키[:=]값 (`cano=`, `cano:`, `kis_cano=`, `Cano:`, `export kis_cano='...'`, `const cano = '...'`, `{ cano: '...' }`, `` `cano`: `...` ``, `**cano**: ...`)
  {
    re: new RegExp(
      `((?:^|[\\s,{(\\[·|/:])[*_\`"]*${CANO_CI_KEY_SRC}[*_\`"]*[ \\t]*[:=][ \\t]*)(?![ \\t]*["'\`]?\\[REDACTED)(?:"[^"\\\\\\n]+"|'[^'\\\\\\n]+'|\`[^\`\\n]+\`|${UNQUOTED_SECRET_VAL_SRC})`,
      "gim"
    ),
    replacement: "$1[REDACTED_ACCOUNT]",
  },
  // 대소문자 구분 camelCase/PascalCase CANO 키[:=]값 (`kisCano:`, `KisCano:` — `Volcano` 배제)
  {
    re: new RegExp(
      `((?:^|[\\s,{(\\[·|/:])[*_\`"]*${CANO_CAMEL_KEY_SRC}[*_\`"]*[ \\t]*[:=][ \\t]*)(?![ \\t]*["'\`]?\\[REDACTED)(?:"[^"\\\\\\n]+"|'[^'\\\\\\n]+'|\`[^\`\\n]+\`|${UNQUOTED_SECRET_VAL_SRC})`,
      "gm"
    ),
    replacement: "$1[REDACTED_ACCOUNT]",
  },
  // 한국어 조사·괄호·`값은` 구문 (`CANO는 ...이다.`, `CANO는\`12345678\`이다`, `CANO는**12345678**이다`, `CANO는12345678이다`, `kisCano는12345678`, `CANO(모의)는 ...`, `` `CANO` 값은 `...` ``)
  {
    re: new RegExp(
      `((?:^|[\\s,{(\\[·|/:])[*_\`"]*${CANO_SUFFIX_NON_VOLCANO_SRC}[*_\`"]*(?:\\([^)\\n]{1,20}\\))?(?:(?:은|는|이|가|을|를|의)|[ \\t]+값(?:은|는|이|가|을|를)?)[ \\t]*[*_\`"]*)(?![ \\t]*["'\`]?\\[REDACTED)(\\d{6,14}(?:-\\d{2})?)(?![0-9])`,
      "gim"
    ),
    replacement: "$1[REDACTED_ACCOUNT]",
  },
  {
    re: new RegExp(
      `((?:^|[\\s,{(\\[·|/:])[*_\`"]*${CANO_SUFFIX_NON_VOLCANO_SRC}[*_\`"]*(?:\\([^)\\n]{1,20}\\))?(?:(?:은|는|이|가|을|를|의)|[ \\t]+값(?:은|는|이|가|을|를)?)[ \\t]*)(?![ \\t]*["'\`]?\\[REDACTED)(?:"[^"\\\\\\n]+"|'[^'\\\\\\n]+'|\`[^\`\\n]+\`)`,
      "gim"
    ),
    replacement: "$1[REDACTED_ACCOUNT]",
  },
  {
    re: /((?:^|[\s,{(\[·|/:])[*_`"]*(?:[A-Za-z0-9_.-]*[_.-])?(?:account(?:[_-]?no|[_-]?num(?:ber)?|[_-]?id)?|acct(?:[_-]?no)?)[*_`"]*[ \t]*[:=#][ \t]*["'`]?)(?![ \t]*\[REDACTED)(\d{8,14}(?:-\d{2})?)(?![0-9])/gim,
    replacement: "$1[REDACTED_ACCOUNT]",
  },
  {
    re: /((?:계좌(?:\s*번호)?|입금\s*계좌|출금\s*계좌|증권\s*계좌|은행\s*계좌)(?:은|는|이|가|을|를|의)?[ \t]*[:=#]?[ \t]*["'`]?)(?![ \t]*\[REDACTED)(\d{6,14}(?:-\d{2})?)(?![0-9])/gi,
    replacement: "$1[REDACTED_ACCOUNT]",
  },
  { re: /(?<![0-9])(\d{8,14}(?:-\d{2})?)(\s*계좌)/g, replacement: "[REDACTED_ACCOUNT]$2" },
];

/** 고위험 비밀 의심 행 (마스킹 대신 라벨링 큐 내보내기에서 제외) */
const HIGH_RISK_SECRET_EXCLUDE_RE =
  /(?:-----\s*)?(?:BEGIN|END)\s+[A-Z0-9 _-]{0,40}PRIVATE\s+KEY(?:\s*-----)?|(?:\b[A-Z0-9_]*PRIVATE[_-]?KEY\s*[:=])/i;

/**
 * `/` 포함 비표준 URI `userinfo@` (`postgres://user:p/w@host`)를 O(n) 선형 스캔으로 탐지한다(R4-10).
 * `@` 위치를 먼저 찾고 해당 공백-분리 토큰을 1회만 스캔해 세제곱 정규식 역추적을 원천 제거한다.
 * @param {string} text
 * @returns {boolean}
 */
function hasAmbiguousUriCredentials(text) {
  const s = String(text ?? "");
  const len = s.length;
  let searchFrom = 0;
  const isTokenDelim = (ch) =>
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === "'" ||
    ch === '"' ||
    ch === "`" ||
    ch === "<" ||
    ch === ">";

  while (searchFrom < len) {
    const atIdx = s.indexOf("@", searchFrom);
    if (atIdx === -1) return false;

    let tokenStart = atIdx;
    while (tokenStart > 0 && !isTokenDelim(s[tokenStart - 1])) {
      tokenStart -= 1;
    }
    let lastAtInToken = atIdx;
    let scanFwd = atIdx + 1;
    while (scanFwd < len && !isTokenDelim(s[scanFwd])) {
      if (s[scanFwd] === "@") lastAtInToken = scanFwd;
      scanFwd += 1;
    }
    searchFrom = scanFwd;

    const tokenBeforeAt = s.slice(tokenStart, lastAtInToken);
    const schemeSep = tokenBeforeAt.indexOf("://");
    if (schemeSep <= 0) continue;
    let schemeStart = schemeSep;
    while (schemeStart > 0 && /[A-Za-z0-9+.-]/.test(tokenBeforeAt[schemeStart - 1])) {
      schemeStart -= 1;
    }
    const scheme = tokenBeforeAt.slice(schemeStart, schemeSep);
    if (!/^[A-Za-z][A-Za-z0-9+.-]*$/.test(scheme)) continue;
    const userinfo = tokenBeforeAt.slice(schemeSep + 3);
    if (userinfo.includes(":") && userinfo.includes("/")) {
      return true;
    }
  }
  return false;
}

/** Authorization / Cookie 헤더·속성·세터 호출 위치 탐색 */
const AUTH_OR_COOKIE_KEY_RE = new RegExp(
  `(?:(?:^|[\\s,{(\\[·|/:])[*_\`"]*["']?${AUTH_COOKIE_KEY_NAME_SRC}["']?[*_\`"]*[ \\t]*[:=][ \\t]*|\\[\\s*["']${AUTH_COOKIE_KEY_NAME_SRC}["']\\s*\\]\\s*=\\s*|\\b(?:set|append|setHeader|addHeader|header)\\s*\\(\\s*["']${AUTH_COOKIE_KEY_NAME_SRC}["']\\s*,\\s*)`,
  "gim"
);

/** 비따옴표 자유 비밀 구문(`PASSWORD=my, secret phrase words`, `PASSWORD=alpha beta: gamma` 등) 경계 모호성 탐지 */
const AMBIGUOUS_UNQUOTED_SECRET_KEY_RE = new RegExp(
  `(?:^|[\\s,{(\\[·|/:])[*_\`]*(?:${SECRET_KEY_CORE}|비밀번호|패스워드|암호|시크릿|비밀키)[*_\`]*[ \\t]*[:=][ \\t]*`,
  "gim"
);

const UNQUOTED_SECRET_PREFIX_RE = new RegExp(`^(${UNQUOTED_SECRET_VAL_SRC})`);

// 사후 출력 형태 검증용 민감 키 탐색 (대소문자 무시 SECRET/CANO/계좌 + 대소문자 구분 camelCase CANO)
const POST_CHECK_SECRET_CI_KEY_RE = new RegExp(
  `(?:(?:^|[\\s,{(\\[·|/:])[*_\`"]*["']?(?:${SECRET_KEY_CORE}|${CANO_SUFFIX_NON_VOLCANO_SRC}|(?:[A-Za-z0-9_.-]*[_.-])?(?:account(?:[_-]?no|[_-]?num(?:ber)?|[_-]?id)?|acct(?:[_-]?no)?)|비밀번호|패스워드|암호|시크릿|비밀키|계좌(?:\\s*번호)?|입금\\s*계좌|출금\\s*계좌|증권\\s*계좌|은행\\s*계좌)["']?[*_\`"]*[ \\t]*[:=][ \\t]*|(?:^|[\\s,{(\\[·|/:])[*_\`"]*${CANO_SUFFIX_NON_VOLCANO_SRC}[*_\`"]*(?:\\([^)\\n]{1,20}\\))?(?:(?:은|는|이|가|을|를|의)|[ \\t]+값(?:은|는|이|가|을|를)?)[ \\t]*|(?:계좌(?:\\s*번호)?|입금\\s*계좌|출금\\s*계좌|증권\\s*계좌|은행\\s*계좌)(?:은|는|이|가|을|를|의)[ \\t]+)`,
  "gim"
);

const POST_CHECK_CANO_CAMEL_KEY_RE = new RegExp(
  `(?:(?:^|[\\s,{(\\[·|/:])[*_\`"]*["']?${CANO_CAMEL_KEY_SRC}["']?[*_\`"]*[ \\t]*[:=][ \\t]*|(?:^|[\\s,{(\\[·|/:])[*_\`"]*${CANO_CAMEL_KEY_SRC}[*_\`"]*(?:\\([^)\\n]{1,20}\\))?(?:(?:은|는|이|가|을|를|의)|[ \\t]+값(?:은|는|이|가|을|를)?)[ \\t]*)`,
  "gm"
);

const REDACTED_VALUE_START_RE = /^(?:(\*\*|__|["'`])\[REDACTED_[A-Z0-9_]+\]\1|\[REDACTED_[A-Z0-9_]+\])/;

const NEXT_REDACTED_KV_RE = new RegExp(
  `^(?:["'\`*_]*(?:${AUTH_COOKIE_KEY_NAME_SRC}|${SECRET_KEY_CORE}|${CANO_SUFFIX_NON_VOLCANO_SRC}|(?:[A-Za-z0-9_.-]*[_.-])?(?:account(?:[_-]?no|[_-]?num(?:ber)?|[_-]?id)?|acct(?:[_-]?no)?)|비밀번호|패스워드|암호|시크릿|비밀키|계좌(?:\\s*번호)?|입금\\s*계좌|출금\\s*계좌|증권\\s*계좌|은행\\s*계좌)["'\`*_]*(?:\\([^)\\n]{1,20}\\))?(?:[ \\t]*[:=][ \\t]*|(?:(?:은|는|이|가|을|를|의)|[ \\t]+값(?:은|는|이|가|을|를)?)[ \\t]*))(?:(\\*\\*|__|["'\`])\\[REDACTED_[A-Z0-9_]+\\]\\1|\\[REDACTED_[A-Z0-9_]+\\])`,
  "i"
);

const NEXT_REDACTED_CAMEL_CANO_RE = new RegExp(
  `^(?:["'\`*_]*${CANO_CAMEL_KEY_SRC}["'\`*_]*(?:\\([^)\\n]{1,20}\\))?(?:[ \\t]*[:=][ \\t]*|(?:(?:은|는|이|가|을|를|의)|[ \\t]+값(?:은|는|이|가|을|를)?)[ \\t]*))(?:(\\*\\*|__|["'\`])\\[REDACTED_[A-Z0-9_]+\\]\\1|\\[REDACTED_[A-Z0-9_]+\\])`
);

/**
 * 한 줄 문자열 안에서 따옴표 쌍이 정상적으로 닫히는지, 또는 따옴표 내부에 닫는 괄호(`}`·`]`·`)`·`` ` ``)가
 * 끼어 헤더 정규식을 조기 절단할 위험이 있는지 검사한다.
 * @param {string} lineRest
 * @returns {{ unbalancedQuote: boolean, delimiterInsideQuote: boolean }}
 */
function inspectHeaderLineQuotes(lineRest) {
  let quote = null;
  let delimiterInsideQuote = false;
  for (let i = 0; i < lineRest.length; i += 1) {
    const ch = lineRest[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < lineRest.length) {
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      if (ch === "}" || ch === "]" || ch === ")" || ch === "`") {
        delimiterInsideQuote = true;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    }
  }
  return { unbalancedQuote: quote !== null, delimiterInsideQuote };
}

/**
 * 레닥션 전 단계에서 확실히 안전 마스킹할 수 없는 고위험 비밀 행의 제외 사유를 판정한다(Fail-Closed).
 * @param {string} text
 * @returns {"PRIVATE_KEY" | "AMBIGUOUS_URI_CREDENTIALS" | "AMBIGUOUS_AUTH_HEADER" | "AMBIGUOUS_SECRET_BOUNDARY" | null}
 */
function classifyPreRedactionSecretRisk(text) {
  const s = String(text ?? "");
  if (HIGH_RISK_SECRET_EXCLUDE_RE.test(s)) return "PRIVATE_KEY";
  if (hasAmbiguousUriCredentials(s)) return "AMBIGUOUS_URI_CREDENTIALS";

  // Authorization / Cookie 헤더: 닫히지 않은 따옴표, 멀티라인 연속 헤더, 따옴표 내 `}`/`]`/`)`/`` ` `` 혼재 시 행 전체 제외
  AUTH_OR_COOKIE_KEY_RE.lastIndex = 0;
  let am;
  while ((am = AUTH_OR_COOKIE_KEY_RE.exec(s)) !== null) {
    const valStart = am.index + am[0].length;
    if (valStart >= s.length) continue;
    if (s.startsWith("[REDACTED", valStart) || s.startsWith('"[REDACTED', valStart) || s.startsWith("'[REDACTED", valStart)) {
      continue;
    }
    const nl = s.indexOf("\n", valStart);
    const lineRest = nl === -1 ? s.slice(valStart) : s.slice(valStart, nl);
    const qInfo = inspectHeaderLineQuotes(lineRest);
    if (qInfo.unbalancedQuote || qInfo.delimiterInsideQuote) {
      return "AMBIGUOUS_AUTH_HEADER";
    }
    if (nl !== -1 && /^[ \t]+\S/.test(s.slice(nl + 1))) {
      return "AMBIGUOUS_AUTH_HEADER";
    }
  }

  // 비따옴표 자유 비밀 구문·쉼표·모호 꼬리(`PASSWORD=my, secret phrase words`, `PASSWORD=alpha beta: gamma`, `PASSWORD=alpha # ...`) 차단
  AMBIGUOUS_UNQUOTED_SECRET_KEY_RE.lastIndex = 0;
  let m;
  while ((m = AMBIGUOUS_UNQUOTED_SECRET_KEY_RE.exec(s)) !== null) {
    const valStart = m.index + m[0].length;
    if (valStart >= s.length) continue;
    const firstCh = s[valStart];
    if (firstCh === "\n" || s.startsWith("[REDACTED", valStart)) {
      continue;
    }
    const nl = s.indexOf("\n", valStart);
    const lineRest = nl === -1 ? s.slice(valStart) : s.slice(valStart, nl);
    if (firstCh === '"' || firstCh === "'" || firstCh === "`") {
      if (lineRest.startsWith(`${firstCh}[REDACTED`)) continue;
      // 같은 줄 안에서 대응 따옴표가 닫히는지 검증
      let closed = false;
      for (let j = 1; j < lineRest.length; j += 1) {
        if (firstCh === '"' && lineRest[j] === "\\" && j + 1 < lineRest.length) {
          j += 1;
          continue;
        }
        if (lineRest[j] === firstCh) {
          closed = true;
          break;
        }
      }
      if (!closed) return "AMBIGUOUS_SECRET_BOUNDARY";
      continue;
    }

    const tokMatch = UNQUOTED_SECRET_PREFIX_RE.exec(lineRest);
    if (!tokMatch) continue;
    const afterFirstTok = lineRest.slice(tokMatch[0].length);
    if (!afterFirstTok.trim()) continue;

    // 쉼표 뒤가 명확한 다음 구조화 필드(`"key":`, 알려진 비밀 키, 닫는 괄호)가 아니면 경계 모호로 제외
    if (afterFirstTok[0] === ",") {
      const afterComma = afterFirstTok.slice(1).trimStart();
      const isClearAfterComma =
        !afterComma ||
        /^[)}\]|]/.test(afterComma) ||
        /^["'][A-Za-z0-9_.-]+["']\s*:/.test(afterComma) ||
        new RegExp(`^(?:${SECRET_KEY_CORE}|${CANO_CI_KEY_SRC}|${AUTH_COOKIE_KEY_NAME_SRC})\\s*[:=]`, "i").test(
          afterComma
        );
      if (!isClearAfterComma) {
        return "AMBIGUOUS_SECRET_BOUNDARY";
      }
      continue;
    }

    const spaceNext = /^[ \t]+([^\s]+)/.exec(afterFirstTok);
    if (!spaceNext) continue;
    const nextRest = afterFirstTok.trimStart();
    // 다음 토큰은 알려진 비밀·CANO·인증 헤더 키, URI, 한국어 비밀 라벨, 줄 끝 닫는 구분자만 허용
    // (`BETA: <값>`, `# <값>` 같은 임의 꼬리는 Fail-Closed 제외)
    const isClearNextBoundary =
      new RegExp(`^(?:${SECRET_KEY_CORE}|${CANO_CI_KEY_SRC}|${AUTH_COOKIE_KEY_NAME_SRC})\\s*[:=]`, "i").test(
        nextRest
      ) ||
      /^[a-z][a-z0-9+.-]*:\/\//i.test(nextRest) ||
      /^(?:Bearer|JWT)\s+/i.test(nextRest) ||
      /^(?:계좌(?:\s*번호)?|비밀번호|패스워드|암호|시크릿|비밀키)\b/.test(nextRest) ||
      /^[)}\]|;]*[ \t]*$/.test(nextRest);
    if (!isClearNextBoundary) {
      return "AMBIGUOUS_SECRET_BOUNDARY";
    }
  }
  return null;
}

/**
 * 알려진 시크릿·토큰·계좌번호·URL query·URI userinfo·JWT·PEM·Authorization·Cookie 패턴을 멱등적으로 마스킹한다.
 * @param {string} text
 * @returns {{ text: string, redacted: boolean }}
 */
function redactSensitiveText(text) {
  let out = String(text ?? "");
  let redacted = false;
  for (const rule of REDACTION_RULES) {
    const next = out.replace(rule.re, rule.replacement);
    if (next !== out) {
      redacted = true;
      out = next;
    }
  }
  return { text: out, redacted };
}

/**
 * `[REDACTED_...]` 값 직후 같은 줄의 잔여 문자열이 허용된 닫힘 구분자·공백·후속 완전 마스킹 필드만으로
 * 이루어졌는지 검증한다(Fail-Closed 출력 형태 고정). 잔여 토큰·꼬리가 1글자라도 남으면 false.
 * @param {string} tail
 * @param {{ strictHeader: boolean }} opts
 * @returns {boolean}
 */
function isSafeRedactedTail(tail, opts) {
  let rest = String(tail ?? "");
  let guardSteps = 0;
  while (guardSteps < 32) {
    guardSteps += 1;
    rest = rest.replace(/^[ \t]+/, "");
    if (!rest) return true;
    // 줄 끝까지 오직 닫힘 구분자·공백만 남은 경우 허용 (단일 문자 클래스로 지수 역추적 차단)
    if (/^[}\])|;.,*_`]*[ \t]*$/.test(rest)) return true;

    if (!opts.strictHeader) {
      // 한국어 서술 어미(`CANO는 [REDACTED_ACCOUNT]이다.`) 및 계정 나열 라벨(`하이픈 [REDACTED_ACCOUNT]`) 허용
      const koEnd = /^(?:이다|입니다|다)\.?[ \t]*(?=$|\s)/.exec(rest);
      if (koEnd) {
        rest = rest.slice(koEnd[0].length);
        continue;
      }
      const hyphenAcct = /^하이픈[ \t]+\[REDACTED_ACCOUNT\]/.exec(rest);
      if (hyphenAcct) {
        rest = rest.slice(hyphenAcct[0].length);
        continue;
      }
    }

    // 쉼표(JSON/객체 필드 구분) 1개는 후속 완전 마스킹 필드가 바로 뒤따를 때만 소비
    if (rest[0] === ",") {
      rest = rest.slice(1).replace(/^[ \t]+/, "");
      if (!rest || /^[}\])|;.,]*[ \t]*$/.test(rest)) return true;
    }

    const nextKv = NEXT_REDACTED_KV_RE.exec(rest) || NEXT_REDACTED_CAMEL_CANO_RE.exec(rest);
    if (nextKv) {
      rest = rest.slice(nextKv[0].length);
      continue;
    }
    const nextBareRedacted = REDACTED_VALUE_START_RE.exec(rest);
    if (nextBareRedacted) {
      rest = rest.slice(nextBareRedacted[0].length);
      continue;
    }
    return false;
  }
  return false;
}

/**
 * 텍스트의 각 줄에서 민감 키·헤더(`Authorization`, `Cookie`, `CANO`, 계좌, 비밀번호/토큰/시크릿 키)가
 * 감지된 경우, 그 값 부분이 정확히 `[REDACTED...]` 단일 표지(+ 허용 닫힘 구분자/후속 마스킹 필드만)인지 검증한다.
 * @param {string} text
 * @returns {"AMBIGUOUS_AUTH_HEADER" | "AMBIGUOUS_SECRET_BOUNDARY" | null}
 */
function verifyRedactedLineShapes(text) {
  const lines = String(text ?? "").split("\n");
  for (const line of lines) {
    if (!line.trim()) continue;

    // 1) Authorization / Cookie 헤더·대괄호·세터 호출 출력 형태 검증
    AUTH_OR_COOKIE_KEY_RE.lastIndex = 0;
    let am;
    while ((am = AUTH_OR_COOKIE_KEY_RE.exec(line)) !== null) {
      const rest = line.slice(am.index + am[0].length);
      const valMatch = REDACTED_VALUE_START_RE.exec(rest);
      if (!valMatch) {
        return "AMBIGUOUS_AUTH_HEADER";
      }
      const tail = rest.slice(valMatch[0].length);
      if (!isSafeRedactedTail(tail, { strictHeader: true })) {
        return "AMBIGUOUS_AUTH_HEADER";
      }
    }

    // 2) 비밀 키·CANO·계좌 키 출력 형태 검증 (대소문자 무시 + camelCase CANO)
    for (const keyRe of [POST_CHECK_SECRET_CI_KEY_RE, POST_CHECK_CANO_CAMEL_KEY_RE]) {
      keyRe.lastIndex = 0;
      let km;
      while ((km = keyRe.exec(line)) !== null) {
        const rest = line.slice(km.index + km[0].length);
        const valMatch = REDACTED_VALUE_START_RE.exec(rest);
        if (!valMatch) {
          return "AMBIGUOUS_SECRET_BOUNDARY";
        }
        const tail = rest.slice(valMatch[0].length);
        if (!isSafeRedactedTail(tail, { strictHeader: false })) {
          return "AMBIGUOUS_SECRET_BOUNDARY";
        }
      }
    }
  }
  return null;
}

/**
 * 레닥션 후 원본 및 Markdown 장식(`` ` ``, `**`, `*`, `|`, 따옴표) 제거 사본 모두에서
 * 출력 형태 고정 검증과 2차 재검사를 수행해 잔여 토큰·꼬리·미완전 마스킹이 1글자라도 남으면
 * Fail-Closed 제외 사유를 반환한다.
 * @param {string} safeText
 * @returns {"AMBIGUOUS_AUTH_HEADER" | "AMBIGUOUS_SECRET_BOUNDARY" | "RESIDUAL_SECRET_AFTER_MARKDOWN_STRIP" | null}
 */
function classifyPostRedactionSecretRisk(safeText) {
  const s = String(safeText ?? "");

  // 1) 마스킹 결과 원본의 Fail-Closed 출력 형태 고정 검증
  const shapeErr = verifyRedactedLineShapes(s);
  if (shapeErr !== null) {
    return shapeErr;
  }

  // 2) Markdown 장식(백틱·별표·표 구분선·따옴표)을 제거한 사본에서 재검사 및 출력 형태 검증
  const stripped = s
    .split("\n")
    .map((ln) =>
      ln
        .replace(/^[ \t]*\|/, " ")
        .replace(/\|[ \t]*$/, " ")
        .replace(/[`*]+/g, "")
        .replace(/\|/g, " : ")
        .replace(/["']/g, " ")
        .replace(/[ \t]+/g, " ")
    )
    .join("\n");

  if (classifyPreRedactionSecretRisk(stripped) !== null) {
    return "RESIDUAL_SECRET_AFTER_MARKDOWN_STRIP";
  }
  if (redactSensitiveText(stripped).redacted) {
    return "RESIDUAL_SECRET_AFTER_MARKDOWN_STRIP";
  }
  if (verifyRedactedLineShapes(stripped) !== null) {
    return "RESIDUAL_SECRET_AFTER_MARKDOWN_STRIP";
  }
  return null;
}

const EXPORT_MAX_DURATION_MS = 5000;
const EXPORT_MAX_ROW_DURATION_MS = 250;

const IND_REDACTED_START_RE = /^[ \t]*(?:["'`*_]+)?⟦R⟧/;
const IND_ONLY_CLOSING_PUNCT_RE = /^[ \t]*[}\])|;.,'"`*_]*[ \t]*$/;
const IND_DIGITS_ACCOUNT_RE = /(?<![0-9a-fA-F.])\d{6,14}(?:-\d{2})?(?![0-9a-fA-F.])/;
const IND_AUTH_SCHEME_VAL_RE =
  /\b(?:Basic|Bearer|Digest|Token|NTLM|Negotiate|AWS4-HMAC-SHA256|OAuth|ApiKey|Hawk|HOBA|Mutual|VAPID)[ \t]+(?!⟦R⟧)[A-Za-z0-9._~+/=-]{3,}/i;
const IND_COOKIE_PAIR_RE = /\b[A-Za-z0-9_.-]{1,40}[ \t]*=[ \t]*(?!["'`]?⟦R⟧)[^\s;,'"`}\])]{2,}/;
const IND_OP_BIND_RE =
  /^(?:["'`*_]*)(?:[ \t]*\([^)\n]{1,24}\))?(?:[ \t]*(?:번호|값|헤더|문자열|정보|토큰|키))?(?:은|는|이|가|을|를|의)?[ \t]*(?:[:：=＝]|→|->|=>)(.*)$/;
const IND_QUOTED_COMMA_RE = /^["'`][ \t]*,[ \t]*(.+)$/;
const IND_BRACKET_ASSIGN_RE = /^["'`][ \t]*\][ \t]*=[ \t]*(.+)$/;
const IND_PARTICLE_QUOTED_VAL_RE =
  /^(?:["'`*_]*)(?:[ \t]*\([^)\n]{1,24}\))?(?:[ \t]*(?:번호|값|헤더|문자열|정보|토큰|키))?(?:은|는|이|가|을|를|의)[ \t]*(?:"([^"\n]+)"|'([^'\n]+)'|`([^`\n]+)`)/;
const IND_AUTH_HEADER_UNQUOTED_VAL_RE =
  /^(?:["'`*_]*)(?:[ \t]*\([^)\n]{1,24}\))?[ \t]*(?:헤더|값)(?:은|는|이|가|을|를)[ \t]+(?!⟦R⟧)(?!(?:HTTP|HTTPS|JSON|REST|CORS|UTF-8|null|none|empty|true|false)(?=$|[\s.,]))([A-Za-z0-9._~+/=-]{4,})/;

const IND_ACCOUNT_KW_RE =
  /(?<!vol)cano(?:[_-]?(?:no|num(?:ber)?|id|key|val(?:ue)?|code))?(?![A-Za-z])|계좌(?:\s*번호)?|\b(?:[A-Za-z0-9_.-]*[_.-])?(?:account[_-]?no|account[_-]?num(?:ber)?|acct[_-]?no)\b/gi;
const IND_AUTH_COOKIE_KW_RE = /(?<![A-Za-z])(?:authorization|cookies?)(?![A-Za-z])/gi;
const IND_SECRET_KW_RE =
  /(?<![A-Za-z])(?:password|passwd|secret|api[_-]?key|app[_-]?key|app[_-]?secret|access[_-]?token|refresh[_-]?token|private[ \t_-]+key)(?![A-Za-z])|(?:비밀번호|패스워드|암호|시크릿|비밀키)/gi;
const IND_CURL_COOKIE_FLAG_RE =
  /(?:^|[ \t])(?:-b|--cookie)(?:[ \t]*=[ \t]*|[ \t]+)["'`]?(?!(?:⟦R⟧|\[REDACTED))(?!--)(?=[^\s;,|&}\])'"`])/i;
const IND_URL_ENCODED_TG_BOT_TOKEN_RE = /bot\d{8,10}%3[aA][A-Za-z0-9_%-]{20,128}/;

/**
 * `curl` 명령 세그먼트 내 미마스킹 `-b` / `--cookie` 인자를 O(n) 따옴표 인식 단일 패스로 탐지한다(M2).
 * 이미 `[REDACTED...]`(`⟦R⟧`)로 마스킹된 값은 제외한다.
 * @param {string} okMarked
 * @returns {boolean}
 */
function hasUnredactedCurlCookieArg(okMarked) {
  if (!/\bcurl\b/i.test(okMarked)) return false;
  let segStart = 0;
  let quote = null;
  const checkSegment = (seg) => {
    const curlMatch = /\bcurl\b/i.exec(seg);
    if (!curlMatch) return false;
    return IND_CURL_COOKIE_FLAG_RE.test(seg.slice(curlMatch.index + curlMatch[0].length));
  };
  for (let i = 0; i < okMarked.length; i += 1) {
    const ch = okMarked[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < okMarked.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ";" || ch === "|" || (ch === "&" && okMarked[i + 1] === "&")) {
      if (checkSegment(okMarked.slice(segStart, i))) return true;
      if (ch === "&" || (ch === "|" && okMarked[i + 1] === "|")) i += 1;
      segStart = i + 1;
    }
  }
  return checkSegment(okMarked.slice(segStart));
}

/**
 * `scheme://` 뒤 `@` 앞에 `[REDACTED`로 마스킹되지 않은 값이 남은 행을 O(n) 선형 1회 스캔으로 탐지한다(M2).
 * `@` 위치를 먼저 찾고, 공백·구분자 경계 내 토큰을 1회만 스캔해 `postgres://user:p'<값>@host`,
 * `postgres://user:p<<값>@host`, `postgres://<값>/x@host` 등 비표준 userinfo 잔존을 차단한다.
 * @param {string} okMarked
 * @returns {boolean}
 */
function hasUnredactedUriUserinfo(okMarked) {
  const s = String(okMarked ?? "");
  const len = s.length;
  let searchFrom = 0;
  const isTokenBreak = (ch) =>
    ch === " " ||
    ch === "\t" ||
    ch === "\n" ||
    ch === "\r" ||
    ch === "," ||
    ch === ";" ||
    ch === ")" ||
    ch === "]" ||
    ch === "}";

  while (searchFrom < len) {
    const atIdx = s.indexOf("@", searchFrom);
    if (atIdx === -1) return false;

    let tokenStart = atIdx;
    while (tokenStart > searchFrom && !isTokenBreak(s[tokenStart - 1])) {
      tokenStart -= 1;
    }
    let tokenEnd = atIdx + 1;
    while (tokenEnd < len && !isTokenBreak(s[tokenEnd])) {
      tokenEnd += 1;
    }

    const firstScheme = s.indexOf("://", tokenStart);
    if (firstScheme !== -1 && firstScheme < tokenEnd) {
      let pos = firstScheme;
      while (pos !== -1 && pos < tokenEnd) {
        let schemeStart = pos;
        while (schemeStart > tokenStart && pos - schemeStart < 32 && /[A-Za-z0-9+.-]/.test(s[schemeStart - 1])) {
          schemeStart -= 1;
        }
        const scheme = s.slice(schemeStart, pos);
        const nextScheme = s.indexOf("://", pos + 3);
        const segEnd = nextScheme !== -1 && nextScheme < tokenEnd ? nextScheme : tokenEnd;
        if (/^[A-Za-z][A-Za-z0-9+.-]*$/.test(scheme)) {
          const uriAt = s.indexOf("@", pos + 3);
          if (uriAt !== -1 && uriAt < segEnd) {
            const userinfo = s.slice(pos + 3, uriAt);
            if (userinfo && userinfo !== "⟦R⟧" && !/^\[REDACTED(?:_[A-Z0-9_]+)?\]$/.test(userinfo)) {
              return true;
            }
          }
        }
        pos = nextScheme;
      }
    }
    searchFrom = tokenEnd;
  }
  return false;
}

/**
 * 마스킹 로직과 완전히 분리된 독립 2차 Fail-Closed 민감값 감지기(R5-2).
 * - 추가 마스킹을 시도하지 않고, 마스킹 완료된 원본 및 장식 제거 사본에서 민감 키워드
 *   (`cano`[`volcano` 제외], `계좌`, `account_?no`, `authorization`, `cookie`, `password`,
 *   `passwd`, `secret`, `api_?key`, `private key` 등) 주변/줄에 `[REDACTED_...]`로 가려지지 않은
 *   6~14자리 숫자·토큰·인증값·헤더값·세터값·배열값·화살표/콜론/공백 뒤 평문 값이 남아 있으면 즉시 true.
 * - 실제 비밀값·숫자·인증값이 없는 일반 문장(`"비밀번호는 .env로 관리한다"`, `"계좌 원장 읽기 전용"`,
 *   `"Volcano: dormant status note."`)은 오탐하지 않는다.
 * @param {string} safeText
 * @returns {boolean}
 */
function hasSuspectedResidualSecret(safeText) {
  const raw = String(safeText ?? "");
  if (!raw.trim()) return false;

  const stripped = raw
    .split("\n")
    .map((ln) =>
      ln
        .replace(/^[ \t]*\|/, " ")
        .replace(/\|[ \t]*$/, " ")
        .replace(/[`*]+/g, "")
        .replace(/\|/g, " : ")
        .replace(/[ \t]+/g, " ")
    )
    .join("\n");

  const hasBoundUnredactedValue = (beforeKw, afterKw, opts) => {
    const opMatch = IND_OP_BIND_RE.exec(afterKw);
    if (opMatch) {
      const val = opMatch[1];
      if (!IND_REDACTED_START_RE.test(val) && !IND_ONLY_CLOSING_PUNCT_RE.test(val)) {
        return true;
      }
    }
    const qComma = IND_QUOTED_COMMA_RE.exec(afterKw);
    if (qComma) {
      const val = qComma[1];
      if (!IND_REDACTED_START_RE.test(val) && !IND_ONLY_CLOSING_PUNCT_RE.test(val)) {
        return true;
      }
    }
    const brAssign = IND_BRACKET_ASSIGN_RE.exec(afterKw);
    if (brAssign) {
      const val = brAssign[1];
      if (!IND_REDACTED_START_RE.test(val) && !IND_ONLY_CLOSING_PUNCT_RE.test(val)) {
        return true;
      }
    }
    if (/(?:^|[\s(`"'\[])--$/.test(beforeKw)) {
      const cliVal = /^[ \t]+(?!--)([^\s`'"}\])]+)/.exec(afterKw);
      if (cliVal && !cliVal[1].startsWith("⟦R⟧")) {
        return true;
      }
    }
    if (opts.checkParticleQuoted) {
      const pq = IND_PARTICLE_QUOTED_VAL_RE.exec(afterKw);
      if (pq) {
        const innerVal = (pq[1] ?? pq[2] ?? pq[3] ?? "").trim();
        if (innerVal && !innerVal.startsWith("⟦R⟧") && !/^\.env(?:\.[A-Za-z0-9_.-]+)?$/i.test(innerVal)) {
          return true;
        }
      }
    }
    return false;
  };

  for (const variant of [raw, stripped]) {
    const lines = variant.split("\n");
    for (const line of lines) {
      if (!line.trim()) continue;
      const okMarked = line.replace(/\[REDACTED_[A-Z0-9_]+\]/g, "⟦R⟧");

      // 0) 독립 Fail-Closed 행 제외 3패턴(M2): curl -b/--cookie, URL 인코딩 Telegram 봇 토큰, 미마스킹 scheme://...@
      if (
        hasUnredactedCurlCookieArg(okMarked) ||
        IND_URL_ENCODED_TG_BOT_TOKEN_RE.test(okMarked) ||
        hasUnredactedUriUserinfo(okMarked)
      ) {
        return true;
      }

      // 1) CANO(`volcano` 제외)·계좌·account_no
      IND_ACCOUNT_KW_RE.lastIndex = 0;
      let am;
      let hasAccountKw = false;
      while ((am = IND_ACCOUNT_KW_RE.exec(okMarked)) !== null) {
        hasAccountKw = true;
        const beforeKw = okMarked.slice(0, am.index);
        const afterKw = okMarked.slice(am.index + am[0].length);
        if (hasBoundUnredactedValue(beforeKw, afterKw, { checkParticleQuoted: true })) {
          return true;
        }
      }
      if (hasAccountKw && IND_DIGITS_ACCOUNT_RE.test(okMarked)) {
        return true;
      }

      // 2) Authorization / Cookie
      IND_AUTH_COOKIE_KW_RE.lastIndex = 0;
      let hm;
      let hasAuthKw = false;
      let hasCookieKw = false;
      while ((hm = IND_AUTH_COOKIE_KW_RE.exec(okMarked)) !== null) {
        if (/cookie/i.test(hm[0])) hasCookieKw = true;
        else hasAuthKw = true;
        const beforeKw = okMarked.slice(0, hm.index);
        const afterKw = okMarked.slice(hm.index + hm[0].length);
        if (
          hasBoundUnredactedValue(beforeKw, afterKw, { checkParticleQuoted: true }) ||
          IND_AUTH_HEADER_UNQUOTED_VAL_RE.test(afterKw)
        ) {
          return true;
        }
      }
      if (hasAuthKw && IND_AUTH_SCHEME_VAL_RE.test(okMarked)) {
        return true;
      }
      if (hasCookieKw && IND_COOKIE_PAIR_RE.test(okMarked)) {
        return true;
      }

      // 3) password / passwd / secret / api_key / private key / 한국어 비밀번호류
      IND_SECRET_KW_RE.lastIndex = 0;
      let sm;
      let hasSecretKw = false;
      while ((sm = IND_SECRET_KW_RE.exec(okMarked)) !== null) {
        hasSecretKw = true;
        const beforeKw = okMarked.slice(0, sm.index);
        const afterKw = okMarked.slice(sm.index + sm[0].length);
        if (hasBoundUnredactedValue(beforeKw, afterKw, { checkParticleQuoted: true })) {
          return true;
        }
      }
      if (hasSecretKw && (IND_DIGITS_ACCOUNT_RE.test(okMarked) || IND_AUTH_SCHEME_VAL_RE.test(okMarked))) {
        return true;
      }
    }
  }
  return false;
}

/**
 * 정규화된 실제 파일 경로에서 허용된 라벨링 레이어를 보고서와 독립적으로 재산정한다.
 * 전역·네이티브·저널·원장·claude-mem 등 비허용 경로는 열기 전에 `null`로 영구 차단한다.
 * @param {string} absRealPath
 * @param {string} homeReal
 * @param {string} repoReal
 * @returns {string | null}
 */
function deriveExportableLayerFromRealPath(absRealPath, homeReal, repoReal) {
  const relHome = path.relative(homeReal, absRealPath);
  if (relHome && !relHome.startsWith("..") && !path.isAbsolute(relHome)) {
    const segs = relHome.split(path.sep);
    if (segs.length === 4 && segs[0] === ".orca" && segs[1] === "bots" && segs[3] === "MEMORY.md") {
      return "memory";
    }
    if (segs.length === 4 && segs[0] === ".orca" && segs[1] === "bots" && segs[3] === "SOUL.md") {
      return "soul";
    }
    if (
      segs.length === 6 &&
      segs[0] === ".orca" &&
      segs[1] === "bots" &&
      segs[3] === "skills" &&
      segs[5] === "SKILL.md"
    ) {
      return "skill";
    }
    if (
      segs.length === 5 &&
      segs[0] === ".orca" &&
      segs[1] === "bots" &&
      segs[3] === "memory" &&
      segs[4].endsWith(".md")
    ) {
      return "bot_note";
    }
    if (
      segs.length === 4 &&
      segs[0] === ".agents" &&
      segs[1] === "skills" &&
      segs[2] === "gon-orca-bots" &&
      segs[3] === "SKILL.md"
    ) {
      return "skill";
    }
    if (
      segs.length === 5 &&
      segs[0] === ".local" &&
      segs[1] === "opt" &&
      segs[2] === "gon-stock03-bot" &&
      segs[3] === "profiles" &&
      segs[4] === "gon-stock03.json"
    ) {
      return "routing";
    }
  }

  const relRepo = path.relative(repoReal, absRealPath);
  if (relRepo && !relRepo.startsWith("..") && !path.isAbsolute(relRepo)) {
    const segs = relRepo.split(path.sep);
    if (segs.length === 2 && segs[0] === "templates" && segs[1].endsWith(".SOUL.md")) {
      return "template";
    }
    if (segs.length === 2 && segs[0] === "templates" && segs[1] === "multi-bot-factory.SKILL.md") {
      return "skill";
    }
    if (segs.length === 2 && segs[0] === "profiles" && segs[1] === "gon-stock03.json") {
      return "routing";
    }
    if (
      segs.length === 2 &&
      segs[0] === "src" &&
      (segs[1] === "triage-router.mjs" || segs[1] === "project-registry.mjs")
    ) {
      return "routing";
    }
  }

  return null;
}

/**
 * 경로·본문에서 소속 프로젝트 식별자를 추정한다.
 * @param {string} relPath
 * @param {string} text
 * @returns {string}
 */
function inferLabelProject(relPath, text) {
  const combined = `${relPath}\n${text}`;
  if (/gon-stock03/i.test(combined)) return "krdn/gon-stock03";
  if (/gon-orca-bots/i.test(combined)) return "krdn/gon-orca-bots";
  if (/orca-chat-tts/i.test(combined)) return "krdn/orca-chat-tts";
  if (/ai-dev-atlas/i.test(combined)) return "krdn/ai-dev-atlas";
  return "global";
}

/**
 * 보고서에서 라벨링 큐 JSONL(`context-hygiene-label/1`)을 생성한다.
 * - finding 단위 + finding 없는 정상 단위(`candidate: null`, fingerprint 순 결정론 샘플링)를 모두 포함한다.
 * - 보고서의 `layer` 필드를 신뢰하지 않고 실제 정규화 경로에서 레이어를 독립 재산정해 일치할 때만 파일을 연다.
 * - 원본 파일·줄 해시를 재검증해 불일치 행은 제외하고 제외 건수를 기록한다.
 * - 전역·네이티브 메모리·`claude-mem` 원문은 절대 내보내지 않는다.
 * - 고위험 비밀(`PRIVATE KEY` 등) 행은 내보내기에서 제외하고, 그 외 시크릿·토큰·계좌번호·URL query를 레닥션한다.
 *
 * @param {{
 *   report: any,
 *   outPath: string,
 *   homeDir?: string,
 *   repoRoot?: string,
 *   max?: number,
 * }} options
 */
export function exportLabelingQueue(options) {
  const report = options.report;
  if (!report || typeof report !== "object" || report.schema !== REPORT_SCHEMA) {
    throw makeError("INVALID_REPORT", "유효한 context-hygiene-report/1 보고서가 아닙니다.");
  }
  const max = options.max ?? DEFAULT_POLICY.limits.defaultLabelMax;
  if (!Number.isSafeInteger(max) || max < 1 || max > POLICY_LIMIT_BOUNDS.defaultLabelMax.max) {
    throw makeError("INVALID_MAX", "--max는 1~10000 사이의 정수여야 합니다.");
  }

  const homeDir = path.resolve(options.homeDir || os.homedir());
  const repoRoot = path.resolve(options.repoRoot || path.join(homeDir, "orca/projects/gon-orca-bots"));
  let homeReal;
  try {
    homeReal = realpathSync(homeDir);
  } catch {
    throw makeError("HOME_UNAVAILABLE", "기준 홈 디렉터리가 존재하지 않습니다.");
  }
  let repoReal = repoRoot;
  try {
    repoReal = realpathSync(repoRoot);
  } catch {
    repoReal = repoRoot;
  }

  // 쓰기 경로 감옥 사전 검증
  assertPathInStateJail(options.outPath, homeDir, { allowJailRootItself: false });

  const maxDurationMs =
    typeof options.maxDurationMs === "number" && Number.isFinite(options.maxDurationMs) && options.maxDurationMs >= 0
      ? options.maxDurationMs
      : EXPORT_MAX_DURATION_MS;
  const maxRowDurationMs =
    typeof options.maxRowDurationMs === "number" &&
    Number.isFinite(options.maxRowDurationMs) &&
    options.maxRowDurationMs >= 0
      ? options.maxRowDurationMs
      : EXPORT_MAX_ROW_DURATION_MS;
  const exportStartedAt = performance.now();

  let excludedRestrictedLayerCount = 0;
  let excludedHashMismatchCount = 0;
  let excludedSecretRowCount = 0;
  let excludedTimeBudgetCount = 0;
  let redactedRowCount = 0;
  const excludedByReason = {
    AMBIGUOUS_AUTH_HEADER: 0,
    AMBIGUOUS_SECRET_BOUNDARY: 0,
    AMBIGUOUS_URI_CREDENTIALS: 0,
    HASH_MISMATCH: 0,
    PRIVATE_KEY: 0,
    RESIDUAL_SECRET_AFTER_MARKDOWN_STRIP: 0,
    RESTRICTED_LAYER: 0,
    TIME_BUDGET_EXCEEDED: 0,
    secretSuspected: 0,
  };
  const recordExcluded = (reason) => {
    excludedByReason[reason] = (excludedByReason[reason] ?? 0) + 1;
    if (reason === "RESTRICTED_LAYER") {
      excludedRestrictedLayerCount += 1;
    } else if (reason === "HASH_MISMATCH") {
      excludedHashMismatchCount += 1;
    } else if (reason === "TIME_BUDGET_EXCEEDED") {
      excludedTimeBudgetCount += 1;
    } else {
      excludedSecretRowCount += 1;
    }
  };

  /** @type {Array<{ kind: "finding" | "normal", sortKey: string, layer: string, path: string, line: number, endLine: number, fileSha256: string, lineSha256: string, candidate: { ruleId: string, classification: string } | null }>} */
  const findingCandidates = [];
  const findingSourceKeys = new Set();

  for (const f of report.findings || []) {
    if (!EXPORTABLE_LABEL_LAYERS.has(f.layer)) {
      recordExcluded("RESTRICTED_LAYER");
      continue;
    }
    const locKey = `${f.source?.path}\0${f.source?.line}\0${f.source?.lineSha256}`;
    findingSourceKeys.add(locKey);
    findingCandidates.push({
      kind: "finding",
      sortKey: String(f.fingerprint || ""),
      layer: f.layer,
      path: f.source?.path,
      line: f.source?.line,
      endLine: f.source?.endLine ?? f.source?.line,
      fileSha256: f.source?.fileSha256,
      lineSha256: f.source?.lineSha256,
      candidate: { ruleId: f.ruleId, classification: f.classification },
    });
  }
  findingCandidates.sort((a, b) => cmpStr(a.sortKey, b.sortKey));

  /** @type {Array<any>} */
  const normalCandidates = [];
  for (const u of report.units || []) {
    if (!EXPORTABLE_LABEL_LAYERS.has(u.layer)) {
      recordExcluded("RESTRICTED_LAYER");
      continue;
    }
    if (u.hasFinding) continue;
    const locKey = `${u.path}\0${u.line}\0${u.lineSha256}`;
    if (findingSourceKeys.has(locKey)) continue;
    normalCandidates.push({
      kind: "normal",
      sortKey: String(u.fingerprint || ""),
      layer: u.layer,
      path: u.path,
      line: u.line,
      endLine: u.endLine ?? u.line,
      fileSha256: u.fileSha256,
      lineSha256: u.lineSha256,
      candidate: null,
    });
  }
  normalCandidates.sort((a, b) => cmpStr(a.sortKey, b.sortKey));

  const combinedQueue = [...findingCandidates, ...normalCandidates];
  /** @type {Map<string, { sha256: string, rawText: string, derivedLayer: string } | { restricted: true } | null>} */
  const fileCache = new Map();
  /** @type {string[]} */
  const jsonlLines = [];
  let findingCount = 0;
  let normalCount = 0;

  for (const item of combinedQueue) {
    if (jsonlLines.length >= max) break;
    if (performance.now() - exportStartedAt >= maxDurationMs) {
      recordExcluded("TIME_BUDGET_EXCEEDED");
      continue;
    }
    const rowStartedAt = performance.now();
    const isRowOrTotalBudgetExceeded = () =>
      performance.now() - rowStartedAt >= maxRowDurationMs || performance.now() - exportStartedAt >= maxDurationMs;

    if (
      typeof item.path !== "string" ||
      !SHA256_RE.test(String(item.fileSha256 || "")) ||
      !SHA256_RE.test(String(item.lineSha256 || ""))
    ) {
      recordExcluded("HASH_MISMATCH");
      continue;
    }

    // 파일을 열기 전에 정규화된 실제 경로에서 레이어를 독립 재산정해 허용 레이어·보고서 layer와 모두 대조
    const absPath = resolveDisplayPathSafe(item.path, homeDir, repoRoot);
    if (!absPath) {
      recordExcluded("RESTRICTED_LAYER");
      continue;
    }
    const derivedLayer = deriveExportableLayerFromRealPath(absPath, homeReal, repoReal);
    if (!derivedLayer || !EXPORTABLE_LABEL_LAYERS.has(derivedLayer) || derivedLayer !== item.layer) {
      recordExcluded("RESTRICTED_LAYER");
      continue;
    }

    let cached = fileCache.get(absPath);
    if (cached === undefined) {
      try {
        const { buffer } = readRegularFileNoFollow(absPath);
        cached = { sha256: sha256Hex(buffer), rawText: buffer.toString("utf8"), derivedLayer };
      } catch {
        cached = null;
      }
      fileCache.set(absPath, cached);
    }

    if (!cached || "restricted" in cached || cached.sha256 !== item.fileSha256) {
      recordExcluded("HASH_MISMATCH");
      continue;
    }

    const unitRaw = extractUnitRawText(cached.rawText, item.line, item.endLine);
    if (unitRaw === null || sha256Hex(unitRaw) !== item.lineSha256) {
      recordExcluded("HASH_MISMATCH");
      continue;
    }

    // 1차 사전 검사: 개인키·비표준 URI·경계 모호 비밀값·모호 인증 헤더는 Fail-Closed로 행 전체 제외
    const preReason = classifyPreRedactionSecretRisk(unitRaw);
    if (preReason !== null) {
      recordExcluded(preReason);
      continue;
    }
    if (isRowOrTotalBudgetExceeded()) {
      recordExcluded("TIME_BUDGET_EXCEEDED");
      continue;
    }

    const { text: safeText, redacted } = redactSensitiveText(unitRaw);
    if (isRowOrTotalBudgetExceeded()) {
      recordExcluded("TIME_BUDGET_EXCEEDED");
      continue;
    }

    // 2차 사후 검사: 출력 형태 고정 검증 및 Markdown 장식 제거 사본 재검사
    const postReason = classifyPostRedactionSecretRisk(safeText);
    if (postReason !== null) {
      recordExcluded(postReason);
      continue;
    }
    if (isRowOrTotalBudgetExceeded()) {
      recordExcluded("TIME_BUDGET_EXCEEDED");
      continue;
    }

    // 3차 독립 Fail-Closed 민감값 감지기: 마스킹과 분리해 평문 민감값 잔존 의심 시 추가 마스킹 없이 즉시 제외
    if (hasSuspectedResidualSecret(safeText)) {
      recordExcluded("secretSuspected");
      continue;
    }
    if (isRowOrTotalBudgetExceeded()) {
      recordExcluded("TIME_BUDGET_EXCEEDED");
      continue;
    }

    if (redacted) redactedRowCount += 1;

    const record = {
      schema: LABEL_SCHEMA,
      caseId: sha256Hex(`${item.path}\0${item.lineSha256}\0${item.candidate?.ruleId ?? "normal"}`),
      incidentId: "unassigned",
      observedAt: report.asOf,
      layer: derivedLayer,
      project: inferLabelProject(item.path, safeText),
      text: safeText,
      context: [{ role: "policy", text: `${item.path}:${item.line}` }],
      candidate: item.candidate,
      label: null,
      protected: false,
      hardNegative: false,
      labelSource: null,
      labeledAt: null,
      notes: null,
    };

    jsonlLines.push(JSON.stringify(record));
    if (item.kind === "finding") findingCount += 1;
    else normalCount += 1;
  }

  const finalOutPath = writeNewFileInJail0600(
    options.outPath,
    jsonlLines.length > 0 ? `${jsonlLines.join("\n")}\n` : "",
    homeDir
  );

  return {
    ok: true,
    schema: LABEL_SCHEMA,
    outPath: finalOutPath,
    exportedCount: jsonlLines.length,
    findingCount,
    normalCount,
    excludedHashMismatchCount,
    excludedRestrictedLayerCount,
    excludedSecretRowCount,
    excludedTimeBudgetCount,
    excludedByReason,
    redactedRowCount,
  };
}

// ============================================================================
// 일일 precheck 게이트 (`evaluateGate`) 및 알림 기록 (`markNotified`)
// ============================================================================

/**
 * `notified.json` 상태 파일을 읽기 전용으로 로드한다. 파일이 없으면 빈 맵을 반환한다.
 * - 원시 입력 경로의 `..` 세그먼트를 `path.resolve` 전에 거부하고 파일명을 `notified.json`으로 고정한다.
 * - 공용 예산(`maxFileBytes`, `budget`)이 주어지면 읽기 전에 크기·시간 한도를 검사·차감한다.
 * - 기존 파일은 `context-hygiene-notified/1` 스키마와 엔트리 구조를 엄격 검증한다.
 * @param {string} rawNotifiedPath
 * @param {string} homeDir
 * @param {{ maxFileBytes?: number, budget?: { totalBytes: number, maxTotalBytes: number, startedAt: number, maxDurationMs: number } }} [readOpts]
 * @returns {{ ok: true, entries: Record<string, { notifiedAt: string, scanId: string }> } | { ok: false, reason: string, limitExceeded?: boolean }}
 */
function readNotifiedState(rawNotifiedPath, homeDir, readOpts = {}) {
  const budget = readOpts.budget;
  if (budget && Date.now() - budget.startedAt > budget.maxDurationMs) {
    return { ok: false, reason: "TIME_LIMIT_EXCEEDED", limitExceeded: true };
  }
  let targetPath;
  try {
    targetPath = assertValidNotifiedPath(rawNotifiedPath, homeDir).targetPath;
  } catch (err) {
    return {
      ok: false,
      reason: err && typeof err === "object" && "code" in err ? String(err.code) : "OUTSIDE_STATE_JAIL",
    };
  }
  let st = null;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { ok: true, entries: {} };
    }
    return { ok: false, reason: "NOTIFIED_STAT_ERROR" };
  }
  if (st.isSymbolicLink()) return { ok: false, reason: "SYMLINK_FORBIDDEN" };
  if (!st.isFile()) return { ok: false, reason: "NON_REGULAR_FILE" };

  const maxFileBytes = readOpts.maxFileBytes ?? DEFAULT_POLICY.limits.scanMaxFileBytes;
  if (st.size > maxFileBytes) {
    return { ok: false, reason: "FILE_SIZE_LIMIT_EXCEEDED", limitExceeded: true };
  }
  if (budget && budget.totalBytes + st.size > budget.maxTotalBytes) {
    return { ok: false, reason: "TOTAL_SIZE_LIMIT_EXCEEDED", limitExceeded: true };
  }

  let text;
  try {
    const { buffer, size } = readRegularFileNoFollow(targetPath);
    if (size > maxFileBytes) {
      return { ok: false, reason: "FILE_SIZE_LIMIT_EXCEEDED", limitExceeded: true };
    }
    if (budget) {
      if (budget.totalBytes + size > budget.maxTotalBytes) {
        return { ok: false, reason: "TOTAL_SIZE_LIMIT_EXCEEDED", limitExceeded: true };
      }
      budget.totalBytes += size;
      if (Date.now() - budget.startedAt > budget.maxDurationMs) {
        return { ok: false, reason: "TIME_LIMIT_EXCEEDED", limitExceeded: true };
      }
    }
    text = buffer.toString("utf8");
  } catch (err) {
    return {
      ok: false,
      reason: err && typeof err === "object" && "code" in err ? String(err.code) : "NOTIFIED_READ_ERROR",
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, reason: "INVALID_NOTIFIED_JSON" };
  }
  if (
    !parsed ||
    typeof parsed !== "object" ||
    Array.isArray(parsed) ||
    parsed.schema !== NOTIFIED_SCHEMA ||
    !parsed.entries ||
    typeof parsed.entries !== "object" ||
    Array.isArray(parsed.entries)
  ) {
    return { ok: false, reason: "INVALID_NOTIFIED_SCHEMA" };
  }
  /** @type {Record<string, { notifiedAt: string, scanId: string }>} */
  const entries = {};
  for (const [fp, meta] of Object.entries(parsed.entries)) {
    if (!SHA256_RE.test(fp) || !meta || typeof meta !== "object" || Array.isArray(meta)) {
      return { ok: false, reason: "INVALID_NOTIFIED_ENTRY" };
    }
    entries[fp] = {
      notifiedAt: typeof meta.notifiedAt === "string" ? meta.notifiedAt : "",
      scanId: typeof meta.scanId === "string" ? meta.scanId : "",
    };
  }
  return { ok: true, entries };
}

/**
 * Orca precheck 규약을 따르는 일일 게이트(`gate`)를 평가한다.
 * - `claude-mem`에는 접속하지 않고 `docs` 계층 파일만 검사한다.
 * - 파일당 1MB, 전체 10MB, 5초 한도(`notified.json` 포함 공용 예산)를 초과하거나 오류가 발생하면
 *   `exitCode: 0`(Fail-Open: 에이전트 실행)을 반환한다.
 * - `complete: true` 스캔에서 기존 `notified.json` 지문 중 해소된 항목이 발견되면
 *   새 `critical`이 없더라도 `exitCode: 0`, `shouldRun: true`, `reason: "RESOLVED_NOTIFIED_NEEDS_PRUNE"`,
 *   `resolvedCount`를 반환해 에이전트가 `mark-notified --prune`을 실행하도록 연결한다.
 * - 스캔이 정상 완료(`ok: true, complete: true`)되고 새 `critical` 0건 및 해소 지문 0건일 때만 `exitCode: 1`(건너뜀)을 반환한다.
 *
 * @param {{
 *   asOf: string,
 *   homeDir?: string,
 *   repoRoot?: string,
 *   policyPath?: string,
 *   policy?: any,
 *   notifiedPath?: string,
 *   atlasDirs?: string[],
 *   maxFileBytes?: number,
 *   maxTotalBytes?: number,
 *   maxDurationMs?: number,
 * }} options
 */
export function evaluateGate(options) {
  const startedAt = Date.now();
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const repoRoot = path.resolve(options.repoRoot || path.join(homeDir, "orca/projects/gon-orca-bots"));
  const defaultNotified = path.join(homeDir, ...STATE_JAIL_SEGMENTS, "notified.json");
  const rawNotifiedPath = options.notifiedPath !== undefined ? options.notifiedPath : defaultNotified;

  try {
    const parsedAsOf = parseStrictIsoWithTz(options.asOf);
    const policy = options.policy ? validatePolicy(options.policy) : loadPolicy(options.policyPath);

    let maxFileBytes = policy.limits.gateMaxFileBytes;
    if (options.maxFileBytes !== undefined) {
      if (
        typeof options.maxFileBytes !== "number" ||
        !Number.isSafeInteger(options.maxFileBytes) ||
        options.maxFileBytes < 1 ||
        options.maxFileBytes > POLICY_LIMIT_BOUNDS.gateMaxFileBytes.max
      ) {
        throw makeError("INVALID_POLICY_LIMITS", "gate maxFileBytes 값이 허용 범위를 벗어났습니다.");
      }
      maxFileBytes = options.maxFileBytes;
    }

    let maxTotalBytes = policy.limits.gateMaxTotalBytes;
    if (options.maxTotalBytes !== undefined) {
      if (
        typeof options.maxTotalBytes !== "number" ||
        !Number.isSafeInteger(options.maxTotalBytes) ||
        options.maxTotalBytes < 1 ||
        options.maxTotalBytes > POLICY_LIMIT_BOUNDS.gateMaxTotalBytes.max
      ) {
        throw makeError("INVALID_POLICY_LIMITS", "gate maxTotalBytes 값이 허용 범위를 벗어났습니다.");
      }
      maxTotalBytes = options.maxTotalBytes;
    }

    let maxDurationMs = policy.limits.gateMaxDurationMs;
    if (options.maxDurationMs !== undefined) {
      if (
        typeof options.maxDurationMs !== "number" ||
        !Number.isSafeInteger(options.maxDurationMs) ||
        options.maxDurationMs > POLICY_LIMIT_BOUNDS.gateMaxDurationMs.max
      ) {
        throw makeError("INVALID_POLICY_LIMITS", "gate maxDurationMs 값이 허용 범위를 벗어났습니다.");
      }
      maxDurationMs = options.maxDurationMs;
    }

    const budget = {
      totalBytes: 0,
      maxTotalBytes,
      startedAt,
      maxDurationMs,
    };
    const effectivePolicy =
      maxFileBytes !== policy.limits.gateMaxFileBytes
        ? { ...policy, limits: { ...policy.limits, gateMaxFileBytes: maxFileBytes } }
        : policy;

    const notifiedState = readNotifiedState(rawNotifiedPath, homeDir, { maxFileBytes, budget });
    if (!notifiedState.ok) {
      return {
        schema: GATE_SCHEMA,
        shouldRun: true,
        exitCode: 0,
        reason: notifiedState.limitExceeded
          ? "GATE_LIMIT_EXCEEDED"
          : `NOTIFIED_STATE_ERROR:${notifiedState.reason}`,
        asOf: parsedAsOf.iso,
        scanId: null,
        totalCriticalCount: 0,
        newCriticalCount: 0,
        newCriticalFingerprints: [],
        resolvedCount: 0,
      };
    }

    if (Date.now() - startedAt > budget.maxDurationMs) {
      return {
        schema: GATE_SCHEMA,
        shouldRun: true,
        exitCode: 0,
        reason: "GATE_LIMIT_EXCEEDED",
        asOf: parsedAsOf.iso,
        scanId: null,
        totalCriticalCount: 0,
        newCriticalCount: 0,
        newCriticalFingerprints: [],
        resolvedCount: 0,
      };
    }

    const collected = collectSources({
      homeDir,
      repoRoot,
      layers: ["docs"],
      atlasDirs: options.atlasDirs,
      policy: effectivePolicy,
      budget,
    });

    if (collected.limitExceeded || Date.now() - startedAt > budget.maxDurationMs) {
      return {
        schema: GATE_SCHEMA,
        shouldRun: true,
        exitCode: 0,
        reason: "GATE_LIMIT_EXCEEDED",
        asOf: parsedAsOf.iso,
        scanId: null,
        totalCriticalCount: 0,
        newCriticalCount: 0,
        newCriticalFingerprints: [],
        resolvedCount: 0,
      };
    }

    const scanned = scanDocuments({
      documents: collected.documents,
      historyByBotDir: collected.historyByBotDir,
      policy: effectivePolicy,
      asOfMs: parsedAsOf.ms,
      sinceDays: effectivePolicy.limits.defaultSinceDays,
      budget,
    });

    if (scanned.limitExceeded || Date.now() - startedAt > budget.maxDurationMs) {
      return {
        schema: GATE_SCHEMA,
        shouldRun: true,
        exitCode: 0,
        reason: "GATE_LIMIT_EXCEEDED",
        asOf: parsedAsOf.iso,
        scanId: null,
        totalCriticalCount: 0,
        newCriticalCount: 0,
        newCriticalFingerprints: [],
        resolvedCount: 0,
      };
    }

    const { report } = buildReport({
      asOf: parsedAsOf.iso,
      policy: effectivePolicy,
      sources: collected.sources,
      analyzerStatuses: scanned.analyzerStatuses,
      fileHashes: collected.fileHashes,
      findings: scanned.findings,
      units: scanned.units,
      claudeMemResult: { status: "skipped", reason: "GATE_FILES_ONLY", findings: [], summary: null },
      docsLayerEnabled: true,
      limitExceeded: collected.limitExceeded || scanned.limitExceeded,
    });

    if (!report.ok || !report.complete) {
      return {
        schema: GATE_SCHEMA,
        shouldRun: true,
        exitCode: 0,
        reason: "GATE_SCAN_INCOMPLETE",
        asOf: parsedAsOf.iso,
        scanId: report.scanId,
        totalCriticalCount: report.counts.critical,
        newCriticalCount: 0,
        newCriticalFingerprints: [],
        resolvedCount: 0,
      };
    }

    const criticalFps = report.findings
      .filter((f) => f.severity === "critical")
      .map((f) => f.fingerprint)
      .sort(cmpStr);
    const criticalFpSet = new Set(criticalFps);
    const newCriticalFps = criticalFps.filter((fp) => !Object.hasOwn(notifiedState.entries, fp));
    const resolvedFps = Object.keys(notifiedState.entries)
      .filter((fp) => !criticalFpSet.has(fp))
      .sort(cmpStr);

    if (newCriticalFps.length > 0) {
      return {
        schema: GATE_SCHEMA,
        shouldRun: true,
        exitCode: 0,
        reason: "NEW_CRITICAL_FOUND",
        asOf: parsedAsOf.iso,
        scanId: report.scanId,
        totalCriticalCount: criticalFps.length,
        newCriticalCount: newCriticalFps.length,
        newCriticalFingerprints: newCriticalFps,
        resolvedCount: resolvedFps.length,
      };
    }

    if (resolvedFps.length > 0) {
      return {
        schema: GATE_SCHEMA,
        shouldRun: true,
        exitCode: 0,
        reason: "RESOLVED_NOTIFIED_NEEDS_PRUNE",
        asOf: parsedAsOf.iso,
        scanId: report.scanId,
        totalCriticalCount: criticalFps.length,
        newCriticalCount: 0,
        newCriticalFingerprints: [],
        resolvedCount: resolvedFps.length,
      };
    }

    return {
      schema: GATE_SCHEMA,
      shouldRun: false,
      exitCode: 1,
      reason: "NO_NEW_CRITICAL",
      asOf: parsedAsOf.iso,
      scanId: report.scanId,
      totalCriticalCount: criticalFps.length,
      newCriticalCount: 0,
      newCriticalFingerprints: [],
      resolvedCount: 0,
    };
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String(err.code) : "GATE_ERROR";
    return {
      schema: GATE_SCHEMA,
      shouldRun: true,
      exitCode: 0,
      reason: `GATE_ERROR:${code}`,
      asOf: typeof options.asOf === "string" ? options.asOf : null,
      scanId: null,
      totalCriticalCount: 0,
      newCriticalCount: 0,
      newCriticalFingerprints: [],
      resolvedCount: 0,
    };
  }
}

/**
 * 보고서에 실재하는 `critical` fingerprint만 알림 완료 상태로 기록한다.
 * - 원시 `--notified` 경로에 `..`가 포함되거나 파일명이 `notified.json`이 아니면 거부한다.
 * - `report.complete === true`이면 이번 보고서에서 사라진 기존 항목을 prune한다(재발 시 재알림 가능).
 * - `report.complete === false`이면 기존 항목을 절대 삭제하지 않는다.
 *
 * @param {{
 *   report: any,
 *   notifiedPath: string,
 *   fingerprints: string[],
 *   homeDir?: string,
 * }} options
 */
export function markNotified(options) {
  const report = options.report;
  if (!report || typeof report !== "object" || report.schema !== REPORT_SCHEMA) {
    throw makeError("INVALID_REPORT", "유효한 context-hygiene-report/1 보고서가 아닙니다.");
  }
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const rawNotifiedPath = options.notifiedPath;
  assertValidNotifiedPath(rawNotifiedPath, homeDir);

  const reportCriticalSet = new Set(
    (report.findings || []).filter((f) => f.severity === "critical").map((f) => f.fingerprint)
  );

  const requested = Array.isArray(options.fingerprints) ? options.fingerprints : [];
  for (const fp of requested) {
    if (typeof fp !== "string" || !SHA256_RE.test(fp)) {
      throw makeError("INVALID_FINGERPRINT", "fingerprint 형식이 유효한 SHA-256이 아닙니다.");
    }
    if (!reportCriticalSet.has(fp)) {
      throw makeError(
        "FINGERPRINT_NOT_CRITICAL_IN_REPORT",
        "보고서에 실재하는 critical fingerprint만 알림 완료로 기록할 수 있습니다."
      );
    }
  }

  const existingRes = readNotifiedState(rawNotifiedPath, homeDir);
  if (!existingRes.ok) {
    throw makeError(existingRes.reason, "기존 알림 상태 파일을 읽을 수 없습니다.");
  }

  const nextEntries = { ...existingRes.entries };
  const added = [];
  for (const fp of [...new Set(requested)].sort(cmpStr)) {
    nextEntries[fp] = {
      notifiedAt: String(report.asOf || ""),
      scanId: String(report.scanId || ""),
    };
    added.push(fp);
  }

  const pruned = [];
  if (report.complete === true) {
    for (const existingFp of Object.keys(nextEntries).sort(cmpStr)) {
      if (!reportCriticalSet.has(existingFp)) {
        delete nextEntries[existingFp];
        pruned.push(existingFp);
      }
    }
  }

  // 결정론적 키 정렬 저장
  /** @type {Record<string, { notifiedAt: string, scanId: string }>} */
  const sortedEntries = {};
  for (const k of Object.keys(nextEntries).sort(cmpStr)) {
    sortedEntries[k] = nextEntries[k];
  }

  const payload = {
    schema: NOTIFIED_SCHEMA,
    updatedAt: String(report.asOf || ""),
    lastScanId: String(report.scanId || ""),
    entries: sortedEntries,
  };

  const writtenPath = atomicWriteNotifiedFile0600(
    rawNotifiedPath,
    `${JSON.stringify(payload, null, 2)}\n`,
    homeDir
  );

  return {
    ok: true,
    notifiedPath: writtenPath,
    added,
    pruned,
    activeCount: Object.keys(sortedEntries).length,
    complete: Boolean(report.complete),
  };
}

// ============================================================================
// CLI 파서 및 진입점 (`main`)
// ============================================================================

/**
 * CLI 인자에서 다음 옵션 값을 안전하게 꺼낸다.
 * @param {string[]} argv
 * @param {number} idx
 * @param {string} flag
 * @returns {string}
 */
function requireFlagValue(argv, idx, flag) {
  const val = argv[idx + 1];
  if (val === undefined || val.startsWith("--")) {
    throw makeError("MISSING_FLAG_VALUE", `${flag} 옵션에 값이 필요합니다.`);
  }
  return val;
}

/**
 * 보고서 JSON 파일을 안전하게 읽고 파싱한다.
 * @param {string} reportPath
 * @returns {any}
 */
function readReportJson(reportPath) {
  let text;
  try {
    text = readRegularFileNoFollow(reportPath).buffer.toString("utf8");
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String(err.code) : "REPORT_READ_ERROR";
    throw makeError(code, "보고서 파일을 읽을 수 없습니다.");
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw makeError("INVALID_REPORT_JSON", "보고서 JSON 파싱에 실패했습니다.");
  }
  if (!parsed || parsed.schema !== REPORT_SCHEMA) {
    throw makeError("INVALID_REPORT_SCHEMA", "보고서 스키마가 context-hygiene-report/1이 아닙니다.");
  }
  return parsed;
}

/**
 * CLI 도움말 문자열을 반환한다.
 * @returns {string}
 */
function getUsageText() {
  return [
    "사용법: context-hygiene <서브커맨드> [옵션]",
    "",
    "서브커맨드 (읽기 전용 · 무적용):",
    "  scan                   --as-of <ISO8601+TZ> [--home <dir>] [--repo-root <dir>] [--policy <json>]",
    "                         [--layers docs,native,claude-mem] [--claude-mem-db <file>] [--items-json <file>]",
    "                         [--atlas-dir <dir>...] [--since-days 14] [--format json|md] [--out <file>] [--compact]",
    "  propose                --report <report.json> --out-dir <dir> [--policy <json>] [--home <dir>] [--repo-root <dir>] [--compact]",
    "  export-labeling-queue  --report <report.json> --out <jsonl> [--home <dir>] [--repo-root <dir>] [--max 200] [--compact]",
    "  gate                   --as-of <ISO8601+TZ> [--home <dir>] [--repo-root <dir>] [--policy <json>] [--notified <notified.json>] [--atlas-dir <dir>...] [--compact]",
    "  mark-notified          --report <report.json> --notified <notified.json> (--fingerprint <sha256>... | --prune) [--home <dir>] [--compact]",
  ].join("\n");
}

/**
 * `context-hygiene` CLI 메인 진입점.
 *
 * @param {string[]} [argv]
 * @param {{ writeOut?: (s: string) => void, writeErr?: (s: string) => void }} [io]
 * @returns {Promise<number>} 종료 코드
 */
export async function main(argv = process.argv.slice(2), io = {}) {
  const writeOut = io.writeOut || ((s) => process.stdout.write(s));
  const writeErr = io.writeErr || ((s) => process.stderr.write(s));

  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    writeOut(`${getUsageText()}\n`);
    return 0;
  }

  const subcommand = argv[0];
  const rest = argv.slice(1);

  if (FORBIDDEN_SUBCOMMANDS.has(subcommand)) {
    writeErr(
      `${JSON.stringify({
        ok: false,
        code: "FORBIDDEN_SUBCOMMAND",
        error: "변경·삭제 계열 서브커맨드는 지원하지 않습니다.",
      })}\n`
    );
    return 2;
  }

  try {
    if (subcommand === "scan") {
      let asOf;
      let homeDir = os.homedir();
      let repoRoot;
      let policyPath;
      let modelPolicyPath = null;
      let layersArg = "docs,native,claude-mem";
      let claudeMemDb;
      let itemsJsonPath = null;
      let automationsJsonPath = null;
      /** @type {string[]} */
      const atlasDirs = [];
      let sinceDays;
      let format = "json";
      let outPath = null;
      let compact = false;

      for (let i = 0; i < rest.length; i += 1) {
        const a = rest[i];
        if (a === "--as-of") {
          asOf = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--home") {
          homeDir = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--repo-root") {
          repoRoot = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--policy") {
          policyPath = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--model-policy") {
          modelPolicyPath = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--layers") {
          layersArg = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--claude-mem-db") {
          claudeMemDb = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--items-json") {
          itemsJsonPath = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--automations-json") {
          automationsJsonPath = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--atlas-dir") {
          atlasDirs.push(requireFlagValue(rest, i, a));
          i += 1;
        } else if (a === "--since-days") {
          sinceDays = parseStrictPositiveDecInt(
            requireFlagValue(rest, i, a),
            POLICY_LIMIT_BOUNDS.defaultSinceDays.max,
            "INVALID_SINCE_DAYS",
            "--since-days는 1~3650 사이의 10진 정수여야 합니다."
          );
          i += 1;
        } else if (a === "--format") {
          format = requireFlagValue(rest, i, a);
          if (format !== "json" && format !== "md") {
            throw makeError("INVALID_FORMAT", "--format은 json 또는 md만 허용됩니다.");
          }
          i += 1;
        } else if (a === "--out") {
          outPath = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--compact") {
          compact = true;
        } else {
          throw makeError("UNKNOWN_FLAG", "알 수 없는 CLI 옵션이 지정되었습니다.");
        }
      }

      const parsedAsOf = parseStrictIsoWithTz(asOf);
      const policy = loadPolicy(policyPath);
      const modelPolicy = modelPolicyPath ? loadModelPolicySsot(modelPolicyPath) : DEFAULT_MODEL_POLICY_SSOT;
      const resolvedHome = path.resolve(homeDir);
      const resolvedRepo = path.resolve(repoRoot || path.join(resolvedHome, "orca/projects/gon-orca-bots"));
      const resolvedDb = path.resolve(claudeMemDb || path.join(resolvedHome, ".claude-mem/claude-mem.db"));
      const effectiveSinceDays = sinceDays ?? policy.limits.defaultSinceDays;

      const parsedLayers = layersArg
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (parsedLayers.length === 0 || parsedLayers.some((l) => !ALLOWED_LAYERS.has(l))) {
        throw makeError("INVALID_LAYERS", "--layers는 docs,native,claude-mem 조합만 허용됩니다.");
      }
      const layerSet = new Set(parsedLayers);

      if (outPath) {
        assertPathInStateJail(outPath, resolvedHome, { allowJailRootItself: false });
      }

      const collected = collectSources({
        homeDir: resolvedHome,
        repoRoot: resolvedRepo,
        layers: parsedLayers,
        itemsJsonPath,
        automationsJsonPath,
        atlasDirs,
        policy,
      });

      const scanned = scanDocuments({
        documents: collected.documents,
        historyByBotDir: collected.historyByBotDir,
        policy,
        modelPolicy,
        asOfMs: parsedAsOf.ms,
        sinceDays: effectiveSinceDays,
      });

      let claudeMemResult;
      if (layerSet.has("claude-mem")) {
        claudeMemResult = await scanClaudeMem({
          dbPath: resolvedDb,
          homeDir: resolvedHome,
          repoRoot: resolvedRepo,
          asOfMs: parsedAsOf.ms,
          sinceDays: effectiveSinceDays,
          policy,
        });
      } else {
        claudeMemResult = { status: "skipped", reason: "LAYER_DISABLED", truncated: false, findings: [], summary: null };
      }

      const { report, exitCode } = buildReport({
        asOf: parsedAsOf.iso,
        policy,
        sources: collected.sources,
        analyzerStatuses: scanned.analyzerStatuses,
        fileHashes: collected.fileHashes,
        findings: scanned.findings,
        units: scanned.units,
        claudeMemResult,
        docsLayerEnabled: layerSet.has("docs"),
        limitExceeded: collected.limitExceeded || scanned.limitExceeded,
      });

      const outputText =
        format === "md"
          ? formatReportMarkdown(report)
          : `${JSON.stringify(report, null, compact ? 0 : 2)}\n`;

      if (outPath) {
        const finalOutPath = writeNewFileInJail0600(outPath, outputText, resolvedHome);
        const stdoutSummary = {
          schema: REPORT_SCHEMA,
          ok: report.ok,
          complete: report.complete,
          scanId: report.scanId,
          outPath: toDisplayPath(finalOutPath, resolvedHome, resolvedRepo),
          counts: report.counts,
          unavailableSources: report.sources
            .filter((s) => s.status !== "ok" && s.status !== "skipped")
            .map((s) => ({ id: s.id, status: s.status, reason: s.reason })),
        };
        writeOut(`${JSON.stringify(stdoutSummary, null, compact ? 0 : 2)}\n`);
      } else {
        writeOut(outputText);
      }
      return exitCode;
    }

    if (subcommand === "propose") {
      let reportPath;
      let outDir;
      let policyPath;
      let homeDir = os.homedir();
      let repoRoot;
      let compact = false;

      for (let i = 0; i < rest.length; i += 1) {
        const a = rest[i];
        if (a === "--report") {
          reportPath = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--out-dir") {
          outDir = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--policy") {
          policyPath = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--home") {
          homeDir = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--repo-root") {
          repoRoot = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--compact") {
          compact = true;
        } else {
          throw makeError("UNKNOWN_FLAG", "알 수 없는 CLI 옵션이 지정되었습니다.");
        }
      }
      if (!reportPath || !outDir) {
        throw makeError("MISSING_REQUIRED_ARGS", "propose에는 --report와 --out-dir이 필수입니다.");
      }
      const report = readReportJson(reportPath);
      const policy = loadPolicy(policyPath);
      const res = buildProposals({ report, outDir, homeDir, repoRoot, policy });
      writeOut(`${JSON.stringify(res, null, compact ? 0 : 2)}\n`);
      return 0;
    }

    if (subcommand === "export-labeling-queue") {
      let reportPath;
      let outPath;
      let homeDir = os.homedir();
      let repoRoot;
      let max = DEFAULT_POLICY.limits.defaultLabelMax;
      let compact = false;

      for (let i = 0; i < rest.length; i += 1) {
        const a = rest[i];
        if (a === "--report") {
          reportPath = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--out") {
          outPath = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--home") {
          homeDir = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--repo-root") {
          repoRoot = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--max") {
          max = parseStrictPositiveDecInt(
            requireFlagValue(rest, i, a),
            POLICY_LIMIT_BOUNDS.defaultLabelMax.max,
            "INVALID_MAX",
            "--max는 1~10000 사이의 10진 정수여야 합니다."
          );
          i += 1;
        } else if (a === "--compact") {
          compact = true;
        } else {
          throw makeError("UNKNOWN_FLAG", "알 수 없는 CLI 옵션이 지정되었습니다.");
        }
      }
      if (!reportPath || !outPath) {
        throw makeError("MISSING_REQUIRED_ARGS", "export-labeling-queue에는 --report와 --out이 필수입니다.");
      }
      const report = readReportJson(reportPath);
      const res = exportLabelingQueue({ report, outPath, homeDir, repoRoot, max });
      writeOut(`${JSON.stringify(res, null, compact ? 0 : 2)}\n`);
      return 0;
    }

    if (subcommand === "gate") {
      let asOf = "";
      let homeDir = os.homedir();
      let repoRoot;
      let policyPath;
      let notifiedPath;
      /** @type {string[]} */
      const atlasDirs = [];
      let compact = false;

      for (let i = 0; i < rest.length; i += 1) {
        const a = rest[i];
        if (a === "--as-of") {
          asOf = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--home") {
          homeDir = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--repo-root") {
          repoRoot = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--policy") {
          policyPath = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--notified") {
          notifiedPath = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--atlas-dir") {
          atlasDirs.push(requireFlagValue(rest, i, a));
          i += 1;
        } else if (a === "--compact") {
          compact = true;
        } else {
          // Orca precheck Fail-Open 규약: 알 수 없는 옵션에서도 조용히 건너뛰지 않고 0 반환
          const failOpen = {
            schema: GATE_SCHEMA,
            shouldRun: true,
            exitCode: 0,
            reason: "GATE_ERROR:UNKNOWN_FLAG",
            asOf: asOf || null,
            scanId: null,
            totalCriticalCount: 0,
            newCriticalCount: 0,
            newCriticalFingerprints: [],
            resolvedCount: 0,
          };
          writeOut(`${JSON.stringify(failOpen, null, compact ? 0 : 2)}\n`);
          return 0;
        }
      }

      const gateRes = evaluateGate({ asOf, homeDir, repoRoot, policyPath, notifiedPath, atlasDirs });
      writeOut(`${JSON.stringify(gateRes, null, compact ? 0 : 2)}\n`);
      return gateRes.exitCode;
    }

    if (subcommand === "mark-notified") {
      let reportPath;
      let notifiedPath;
      let homeDir = os.homedir();
      let compact = false;
      let pruneOnly = false;
      /** @type {string[]} */
      const fingerprints = [];

      for (let i = 0; i < rest.length; i += 1) {
        const a = rest[i];
        if (a === "--report") {
          reportPath = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--notified") {
          notifiedPath = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--home") {
          homeDir = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--fingerprint") {
          const first = requireFlagValue(rest, i, a);
          i += 1;
          for (const part of first.split(",")) {
            if (part.trim()) fingerprints.push(part.trim());
          }
          while (i + 1 < rest.length && !rest[i + 1].startsWith("--")) {
            i += 1;
            for (const part of rest[i].split(",")) {
              if (part.trim()) fingerprints.push(part.trim());
            }
          }
        } else if (a === "--prune") {
          pruneOnly = true;
        } else if (a === "--compact") {
          compact = true;
        } else {
          throw makeError("UNKNOWN_FLAG", "알 수 없는 CLI 옵션이 지정되었습니다.");
        }
      }

      if (!reportPath || !notifiedPath || (fingerprints.length === 0 && !pruneOnly)) {
        throw makeError(
          "MISSING_REQUIRED_ARGS",
          "mark-notified에는 --report, --notified, --fingerprint(또는 --prune)가 필수입니다."
        );
      }
      const report = readReportJson(reportPath);
      const res = markNotified({ report, notifiedPath, fingerprints, homeDir });
      writeOut(`${JSON.stringify(res, null, compact ? 0 : 2)}\n`);
      return 0;
    }

    throw makeError("UNKNOWN_SUBCOMMAND", "지원하지 않는 서브커맨드입니다.");
  } catch (err) {
    const isSafe = Boolean(err && typeof err === "object" && "isSafeContextHygieneError" in err && err.isSafeContextHygieneError);
    const rawCode = err && typeof err === "object" && "code" in err ? String(err.code) : "INTERNAL_ERROR";
    const safeCode = /^[A-Z0-9_]{1,64}$/.test(rawCode) ? rawCode : "INTERNAL_ERROR";
    if (subcommand === "gate") {
      // gate는 오류 시에도 Orca precheck Fail-Open 규약에 따라 종료 코드 0 반환
      writeOut(
        `${JSON.stringify({
          schema: GATE_SCHEMA,
          shouldRun: true,
          exitCode: 0,
          reason: `GATE_ERROR:${safeCode}`,
          asOf: null,
          scanId: null,
          totalCriticalCount: 0,
          newCriticalCount: 0,
          newCriticalFingerprints: [],
          resolvedCount: 0,
        })}\n`
      );
      return 0;
    }
    const safeMsg = isSafe && err instanceof Error ? err.message : "실행 중 오류가 발생했습니다.";
    writeErr(`${JSON.stringify({ ok: false, code: safeCode, error: safeMsg })}\n`);
    return 2;
  }
}

const isDirectRun = (() => {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url;
  } catch {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  }
})();

if (isDirectRun) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      const code = err && typeof err === "object" && "code" in err ? String(err.code) : "UNHANDLED_ERROR";
      process.stderr.write(`${JSON.stringify({ ok: false, code, error: "예기치 않은 오류가 발생했습니다." })}\n`);
      process.exitCode = 2;
    });
}
