#!/usr/bin/env node
/**
 * 멀티 봇 컨텍스트 정화·모순 탐지·교체안 생성·라벨링 큐·일일 게이트 CLI (`context-hygiene.mjs`).
 *
 * 설계 불변식 (Item #313 · 1단계 PR-A):
 * 1. 읽기 전용·무적용 원칙: `apply`·`delete`·`forget`·DB 쓰기·네트워크·자식 프로세스를 일절 구현하지 않는다.
 * 2. 의존성 경계: Node.js 내장 모듈(`>=20.0.0`)과 `./rsi-guard.mjs`(`readRegularFileNoFollow`, `sha256Hex`)만
 *    import한다. `scripts/install.mjs`는 import하지 않으며 봇 이름은 각 봇 디렉터리의 `bot.json`에서 직접 읽는다.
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
import { pathToFileURL } from "node:url";

import { readRegularFileNoFollow, sha256Hex } from "./rsi-guard.mjs";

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

/** 기본 정책 기준선 (`--policy <json>`으로 기준선 재정의 가능) */
export const DEFAULT_POLICY = Object.freeze({
  policyVersion: "2026-12-02",
  q4Baseline: Object.freeze({
    project: "gon-stock03",
    devRoles: Object.freeze({
      orchestrator: "bot:dev-orchestrator",
      core: "bot:dev-core",
      ui: "bot:dev-ui",
      reviewer: "bot:dev-reviewer",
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
    knownRepos: Object.freeze(["gon-stock03", "gon-orca-bots", "orca-chat-tts"]),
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
        "**로컬 Claude Code CLI `--agent claude --model claude-sonnet-5-5 --effort high`** 워커로 교차 감사한다. Claude 쿼터 소진이 확인된 경우에만 `--agent antigravity --model claude-sonnet-5-5-high --effort high`로 전환하고 폴백임을 판정문에 적는다.",
      opus:
        "**로컬 Claude Code CLI `--agent claude --model claude-opus-5-5 --effort high`** 워커로 적대적 심층 감사를 수행한다. Claude 쿼터 소진이 확인된 경우에만 `--agent antigravity --model claude-opus-5-5-high --effort high`로 전환하고 폴백임을 판정문에 적는다.",
    }),
    P3: Object.freeze({
      dev_orchestrator_memory:
        "- <적용일> 소유자 Q4 확정: `gon-stock03`의 개발·PR·리뷰는 `dev-*`가, 장전·장후 정기 작업은 전용 `ops`·`analyst` 봇이 맡는다. 라우팅 적용 여부는 배포된 프로필과 라우터 결과로 확인하며, KIS 단일 잠금(`/tmp/gon-stock03-kis.lock`)과 실거래·4303/4304·SQLite 원장 Hard Gate를 준수한다.",
      factory_memory:
        "- <적용일> 범용 봇의 `SOUL.md`·설정에는 근거 없는 프로젝트 전용 규칙을 넣지 않는다. 단, 확정된 안전 경계와 라우팅은 명시한다. `gon-stock03`은 개발·PR·리뷰를 `dev-*`가, 장전·장후 정기 작업을 전용 `ops`·`analyst` 봇이 맡는다(소유자 Q4 확정, 이전 \"방안 B\" 대체).",
    }),
    P4: Object.freeze({
      memory:
        "- <적용일> `Phase 3 — Delegated TIER_1 (mode: \"delegated\", delegatedAllowed: true)` 유지(2026-11-28 소유자 승인 Item #111 `opt1`): 선행 설계·아키텍처·단계 분할(`TIER_1`) 안건에서 사전 사실 실측으로 차단 근거 공백을 해소하고 현행 2인 블라인드 패널(`Gemini 4 Carbon/Neon` × `Claude Opus/Sonnet 5.5`, 세부 모델은 `SOUL.md` 기준)이 만장일치(`UNANIMOUS_2`)할 경우 소유자 중간 확인 없이 `AUTO_APPROVE_DELEGATED_TIER_1`으로 자율 확정해 Draft PR 구현·독립 교차 감사까지 진행하며, 패널 불일치(`DISAGREE_2`) 및 `TIER_2` Hard Gate(`main` 병합 등)만 소유자 사전 승인으로 회부함(초기 승격 당시 패널: `Argon 4` × `Astra 6.2`).",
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
const CRITICAL_CAPABLE_LAYERS = new Set(["soul", "memory", "skill", "bot_note", "template"]);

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
    if (!(key in POLICY_LIMIT_BOUNDS)) {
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
  for (const role of ["orchestrator", "core", "ui", "reviewer"]) {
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

/**
 * Markdown 헤딩을 토큰 전체 일치 기준으로 분류한다(하이픈 결합어 예: `Never-merged`는 한 토큰으로 유지).
 * - `"예외"`/`"Exception"`/`"금지 해제"` 포함 헤딩은 부정 헤딩에서 제외하고 상위 부정 스코프도 해제한다.
 * - 순수 부정 헤딩(`## Never`, `## Safety & Never`, `### 절대 금지`)은 `"pure_negative"`,
 *   혼합 헤딩(`## Autonomy vs Approval Gates & Never`)은 `"mixed_negative"`로 구분한다.
 *
 * @param {string} headingTitle
 * @returns {{ negativeKind: "none" | "pure_negative" | "mixed_negative", resetsNegativeScope: boolean }}
 */
function classifyHeadingNegativity(headingTitle) {
  const norm = normalizeForCompare(headingTitle);
  if (!norm) return { negativeKind: "none", resetsNegativeScope: false };
  if (/금지\s*해제/.test(norm)) return { negativeKind: "none", resetsNegativeScope: true };

  // 하이픈(-)은 유지하고 공백 및 구분자로만 분리해 `Never-merged`를 한 토큰으로 보존
  const rawTokens = norm
    .split(/[\s&/·ㆍ|,:()[\]{}—–]+/)
    .map((t) => t.replace(/^[`*_"'‘’“”]+|[`*_"'‘’“”]+$/g, "").toLowerCase())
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
 * Markdown 문서를 검사 단위(목록 항목+연속 들여쓰기, 문단, 표 행, 펜스 코드 블록)로 분해한다.
 * - 원래 1-based 줄 번호(`line`, `endLine`)를 유지한다.
 * - 펜스 코드 블록은 직전 설명 문장/목록 항목과 결합한다(직전 설명이 없으면 `isStandaloneCode: true`).
 * - 부정 헤딩(`## Never`, `## Safety & Never`, `## 금지`, `### 절대 금지` 등)의 스코프를 하위 항목에 상속한다.
 *
 * @param {string} rawText
 * @returns {Array<{
 *   line: number,
 *   endLine: number,
 *   rawText: string,
 *   normalizedText: string,
 *   lineSha256: string,
 *   kind: "list" | "paragraph" | "table" | "code",
 *   hasFencedCode: boolean,
 *   isStandaloneCode: boolean,
 *   inheritedNegativeHeading: boolean,
 *   negativeHeadingKind: "none" | "pure_negative" | "mixed_negative",
 *   headingPath: string[],
 * }>}
 */
function parseMarkdownUnits(rawText) {
  const lines = splitLinesNormalized(rawText);
  /** @type {Array<{ level: number, title: string, negativeKind: "none" | "pure_negative" | "mixed_negative", resetsNegativeScope: boolean }>} */
  const headingStack = [];
  /** @type {Array<any>} */
  const units = [];

  const isHeadingLine = (line) => /^(#{1,6})\s+(.+?)\s*#*$/.exec(line);
  const isFenceOpen = (line) => /^([ \t]*)(`{3,}|~{3,})(.*)$/.exec(line);
  const isListItemStart = (line) => /^([ \t]*)(?:[-*+]|\d+[.)])\s+/.exec(line);
  const isTableSeparator = (line) => /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(line);
  const isTableRow = (line) => /^\s*\|.+\|\s*$/.test(line);

  let i = 0;
  let blankLinesSinceLastUnit = 0;
  let lastUnitHeadingKey = "";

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
    const lineStr = lines[i];

    // 빈 줄
    if (/^\s*$/.test(lineStr)) {
      blankLinesSinceLastUnit += 1;
      i += 1;
      continue;
    }

    // 헤딩
    const headingMatch = isHeadingLine(lineStr);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const title = headingMatch[2].trim();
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

    // 펜스 코드 블록
    const fenceOpen = isFenceOpen(lineStr);
    if (fenceOpen) {
      const fenceStartIdx = i;
      const fenceChar = fenceOpen[2][0];
      const fenceLen = fenceOpen[2].length;
      const closeRe = new RegExp(`^[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*$`);
      i += 1;
      while (i < lines.length && !closeRe.test(lines[i])) {
        i += 1;
      }
      const fenceEndIdx = i < lines.length ? i : lines.length - 1;
      if (i < lines.length) i += 1;

      const codeRaw = lines.slice(fenceStartIdx, fenceEndIdx + 1).join("\n");
      const hKey = currentHeadingKey();
      const prevUnit = units.length > 0 ? units[units.length - 1] : null;
      const canAttachToPrev =
        prevUnit &&
        (prevUnit.kind === "paragraph" || prevUnit.kind === "list") &&
        !prevUnit.isStandaloneCode &&
        lastUnitHeadingKey === hKey &&
        blankLinesSinceLastUnit <= 1;

      if (canAttachToPrev) {
        const combinedRaw = lines.slice(prevUnit.line - 1, fenceEndIdx + 1).join("\n");
        prevUnit.endLine = fenceEndIdx + 1;
        prevUnit.rawText = combinedRaw;
        prevUnit.normalizedText = normalizeForCompare(combinedRaw);
        prevUnit.lineSha256 = sha256Hex(combinedRaw);
        prevUnit.hasFencedCode = true;
      } else {
        const negKind = currentNegativeHeadingKind();
        units.push({
          line: fenceStartIdx + 1,
          endLine: fenceEndIdx + 1,
          rawText: codeRaw,
          normalizedText: normalizeForCompare(codeRaw),
          lineSha256: sha256Hex(codeRaw),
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
    if (isTableRow(lineStr)) {
      if (isTableSeparator(lineStr)) {
        i += 1;
        continue;
      }
      const rowRaw = lineStr;
      const negKind = currentNegativeHeadingKind();
      units.push({
        line: i + 1,
        endLine: i + 1,
        rawText: rowRaw,
        normalizedText: normalizeForCompare(rowRaw),
        lineSha256: sha256Hex(rowRaw),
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
    const listMatch = isListItemStart(lineStr);
    if (listMatch) {
      const startIdx = i;
      const baseIndent = listMatch[1].replace(/\t/g, "  ").length;
      i += 1;
      while (i < lines.length) {
        const nextLine = lines[i];
        if (/^\s*$/.test(nextLine)) break;
        if (isHeadingLine(nextLine) || isFenceOpen(nextLine) || isListItemStart(nextLine) || isTableRow(nextLine)) {
          break;
        }
        const nextIndent = nextLine.match(/^([ \t]*)/)[1].replace(/\t/g, "  ").length;
        if (nextIndent <= baseIndent) break;
        i += 1;
      }
      const endIdx = i - 1;
      const rawUnit = lines.slice(startIdx, endIdx + 1).join("\n");
      const negKind = currentNegativeHeadingKind();
      units.push({
        line: startIdx + 1,
        endLine: endIdx + 1,
        rawText: rawUnit,
        normalizedText: normalizeForCompare(rawUnit),
        lineSha256: sha256Hex(rawUnit),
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
      const nextLine = lines[i];
      if (
        /^\s*$/.test(nextLine) ||
        isHeadingLine(nextLine) ||
        isFenceOpen(nextLine) ||
        isListItemStart(nextLine) ||
        isTableRow(nextLine)
      ) {
        break;
      }
      i += 1;
    }
    const paraEnd = i - 1;
    const rawPara = lines.slice(paraStart, paraEnd + 1).join("\n");
    const negKind = currentNegativeHeadingKind();
    units.push({
      line: paraStart + 1,
      endLine: paraEnd + 1,
      rawText: rawPara,
      normalizedText: normalizeForCompare(rawPara),
      lineSha256: sha256Hex(rawPara),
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

  return units;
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
function stripJsCommentsPreserveLines(src) {
  let out = "";
  let i = 0;
  let quote = null;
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
      if (ch === quote) quote = null;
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
    out += ch;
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
 * JS 객체 리터럴 문자열의 모든 최상위 속성을 파싱해 문자열·null·미해석 값 및 동적 spread를 구분한다.
 * @param {string} blockText
 * @param {string} fullText
 * @param {number} blockStartOffset
 * @returns {{
 *   props: Record<string, { kind: "string" | "null" | "unresolved", value: string | null, line: number }>,
 *   hasDynamicProp: boolean,
 * }}
 */
function parseObjectLiteralProps(blockText, fullText, blockStartOffset) {
  /** @type {Record<string, { kind: "string" | "null" | "unresolved", value: string | null, line: number }>} */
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
 * `decideRoute` 내부의 `reviewWorker` 우변 표현식을 정적으로 해석한다.
 * 단일 객체 리터럴, `null`, `reviewWorker` 자체 전달, 삼항식(`cond ? {...} : {...}`)만 정적 해석으로 인정하며
 * 변수 참조·함수 호출·spread 등 미해석 표현식은 `unresolved: true`로 표시한다.
 *
 * @param {string} rhsText
 * @param {string} fullText
 * @param {number} rhsStartOffset
 * @returns {{ workers: Array<{ agent: string, model: string, line: number }>, unresolved: boolean }}
 */
function parseReviewWorkerRhsStatic(rhsText, fullText, rhsStartOffset) {
  /** @type {Array<{ agent: string, model: string, line: number }>} */
  const workers = [];
  let unresolved = false;

  const inspectBranch = (branchText, branchOffset) => {
    const trimmedStart = branchText.search(/\S/);
    if (trimmedStart === -1) {
      unresolved = true;
      return;
    }
    const trimmed = branchText.trim();
    const absStart = branchOffset + trimmedStart;
    if (trimmed === "null" || trimmed === "reviewWorker") {
      return;
    }
    // 괄호로 감싼 표현식 언래핑
    if (trimmed.startsWith("(") && trimmed.endsWith(")")) {
      inspectBranch(trimmed.slice(1, -1), absStart + 1);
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
      inspectBranch(trimmed.slice(qIdx + 1, colonIdx), absStart + qIdx + 1);
      inspectBranch(trimmed.slice(colonIdx + 1), absStart + colonIdx + 1);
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
      workers.push({
        agent: parsed.props.agent.value,
        model: parsed.props.model.value,
        line: offsetToLine(fullText, absStart),
      });
      return;
    }

    unresolved = true;
  };

  inspectBranch(rhsText, rhsStartOffset);
  return { workers, unresolved };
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

  // 2) decideRoute 내부 reviewWorker 대입/재대입/속성 목록
  /** @type {Array<{ agent: string, model: string, line: number }>} */
  const reviewWorkers = [];
  let reviewWorkersUnresolved = false;
  let sawAnyReviewWorkerRef = false;
  let decideRouteFound = false;
  const drMatch = /\bfunction\s+decideRoute\s*\([^)]*\)\s*\{/.exec(stripped);
  if (drMatch) {
    const drOpen = stripped.indexOf("{", drMatch.index);
    const drBlock = extractBracedBlock(stripped, drOpen);
    if (drBlock) {
      decideRouteFound = true;
      // 문자열 내부가 아닌 위치의 `reviewWorker = ...` / `const|let|var reviewWorker = ...` / `reviewWorker: ...` 스캔
      const body = drBlock.text;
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
        if (
          ch === "r" &&
          body.startsWith("reviewWorker", i) &&
          (i === 0 || !/[A-Za-z0-9_$]/.test(body[i - 1])) &&
          !/[A-Za-z0-9_$]/.test(body[i + 12] || "")
        ) {
          let k = i + 12;
          while (k < body.length && /\s/.test(body[k])) k += 1;
          const op = body[k];
          const isAssign = op === "=" && body[k + 1] !== "=";
          const isProp = op === ":";
          if (isAssign || isProp) {
            sawAnyReviewWorkerRef = true;
            const rhsLocalStart = k + 1;
            const stopSet = isProp ? new Set([",", ";", "}"]) : new Set([";", "}"]);
            const rhsLocalEnd = scanJsExprEnd(body, rhsLocalStart, body.length - 1, stopSet);
            const rhsText = body.slice(rhsLocalStart, rhsLocalEnd);
            const parsedRhs = parseReviewWorkerRhsStatic(
              rhsText,
              normalizedLf,
              drBlock.start + rhsLocalStart
            );
            for (const w of parsedRhs.workers) {
              reviewWorkers.push(w);
            }
            if (parsedRhs.unresolved) {
              reviewWorkersUnresolved = true;
            }
            i = rhsLocalEnd;
            continue;
          }
        }
        i += 1;
      }
    }
  }

  return {
    botsFound: Boolean(gonStock03Bots && (Object.keys(gonStock03Bots).length > 0 || botsHasDynamicProp)),
    gonStock03Bots,
    botsHasDynamicProp,
    botsLine,
    reviewWorkersFound: decideRouteFound && (reviewWorkers.length > 0 || (sawAnyReviewWorkerRef && reviewWorkersUnresolved)),
    reviewWorkersUnresolved,
    reviewWorkers,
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

/**
 * 스캔 대상 문서·라우팅·템플릿·전역·네이티브·이력·Item 소스를 읽기 전용으로 수집한다.
 *
 * @param {{
 *   homeDir?: string,
 *   repoRoot?: string,
 *   layers?: string[],
 *   itemsJsonPath?: string | null,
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
      if (
        res.reason === "TIME_LIMIT_EXCEEDED" ||
        res.reason === "FILE_SIZE_LIMIT_EXCEEDED" ||
        res.reason === "TOTAL_SIZE_LIMIT_EXCEEDED"
      ) {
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
 * 셸 명령 토큰이 `git` 실행 파일인지 판정한다(조사 부착 등 일반 문장 단어 제외).
 * @param {string} val
 * @returns {boolean}
 */
function isGitBinToken(val) {
  return /^(?:[A-Za-z0-9_./~$-]*\/)?git$/.test(val);
}

/**
 * 셸 명령 토큰이 `orca` 실행 파일 또는 `ORCA_CLI_COMMAND` 변수 확장인지 판정한다.
 * @param {string} val
 * @returns {boolean}
 */
function isOrcaBinToken(val) {
  if (!val) return false;
  if (/^(?:[A-Za-z0-9_./~$-]*\/)?orca$/i.test(val)) return true;
  if (/^\$\{[A-Za-z0-9_]*orca[A-Za-z0-9_]*(?::?-[^}]*)?\}$/i.test(val)) return true;
  if (/^\$\{[^}]+:?-(?:[^}]*\/)?orca\}$/i.test(val)) return true;
  if (/^\$[A-Za-z0-9_]*orca[A-Za-z0-9_]*$/i.test(val)) return true;
  return false;
}

/**
 * 문자열을 단일 선형 패스(O(n))로 펜스 코드 블록·인라인 코드·일반 텍스트 구간으로 분할한다.
 * @param {string} text
 * @returns {Array<{ kind: "fence" | "inline_code" | "prose", text: string, offset: number, fenceStartOffset: number }>}
 */
function splitTextSegmentsLinear(text) {
  /** @type {Array<{ kind: "fence" | "inline_code" | "prose", text: string, offset: number, fenceStartOffset: number }>} */
  const segments = [];
  const len = text.length;
  let i = 0;
  let proseStart = 0;

  const flushProse = (endIdx) => {
    if (endIdx > proseStart) {
      segments.push({
        kind: "prose",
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
          let lineEnd = text.indexOf("\n", fEnd);
          if (lineEnd === -1) lineEnd = len;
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
            kind: "fence",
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

    i += 1;
  }

  flushProse(len);
  return segments;
}

/**
 * 단일 구간 문자열을 O(n) 선형 시간 셸 토크나이저로 분해한다(따옴표·`$()`·`${}`·구분자 처리).
 * @param {string} segText
 * @param {number} segOffset
 * @param {"fence" | "inline_code" | "prose"} segKind
 * @returns {Array<{ raw: string, value: string, start: number, end: number, isSep: boolean, isQuoted: boolean }>}
 */
function tokenizeShellSegmentLinear(segText, segOffset, segKind) {
  /** @type {Array<{ raw: string, value: string, start: number, end: number, isSep: boolean, isQuoted: boolean }>} */
  const tokens = [];
  const len = segText.length;
  const isProse = segKind === "prose";
  let i = 0;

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
      ch === "）"
    ) {
      return true;
    }
    if (ch === ".") {
      const next = segText[idx + 1];
      return next === undefined || next === " " || next === "\t" || next === "\n";
    }
    return false;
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

    // 줄바꿈: 명령 경계
    if (ch === "\n") {
      tokens.push({ raw: "\n", value: "\n", start: segOffset + i, end: segOffset + i + 1, isSep: true, isQuoted: false });
      i += 1;
      continue;
    }

    // 셸 주석(#): 코드 펜스 줄 끝까지 건너뜀
    if (segKind === "fence" && ch === "#" && (i === 0 || segText[i - 1] === "\n" || segText[i - 1] === " " || segText[i - 1] === "\t")) {
      const nl = segText.indexOf("\n", i);
      i = nl === -1 ? len : nl;
      continue;
    }

    // 셸 명령 구분자: &&, ||, ;, |, &
    if ((ch === "&" && segText[i + 1] === "&") || (ch === "|" && segText[i + 1] === "|")) {
      tokens.push({
        raw: segText.slice(i, i + 2),
        value: segText.slice(i, i + 2),
        start: segOffset + i,
        end: segOffset + i + 2,
        isSep: true,
        isQuoted: false,
      });
      i += 2;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&") {
      tokens.push({ raw: ch, value: ch, start: segOffset + i, end: segOffset + i + 1, isSep: true, isQuoted: false });
      i += 1;
      continue;
    }

    // 일반 텍스트 구간 구두점 분리
    if (isProse && isProsePunctSep(i)) {
      tokens.push({ raw: ch, value: ch, start: segOffset + i, end: segOffset + i + 1, isSep: true, isQuoted: false });
      i += 1;
      continue;
    }

    // 단어 토큰 스캔 (따옴표, $(...), ${...}를 단일 토큰으로 보존; i는 단조 증가 -> O(n))
    const tokStart = i;
    let unquoted = "";
    let isQuoted = false;

    while (i < len) {
      const c = segText[i];
      if (c === " " || c === "\t" || c === "\n" || c === ";" || c === "|" || c === "&") break;
      if (isProse && isProsePunctSep(i)) break;

      if (c === '"') {
        isQuoted = true;
        i += 1;
        while (i < len && segText[i] !== '"') {
          if (segText[i] === "\n" && isProse) break;
          if (segText[i] === "\\" && i + 1 < len) {
            unquoted += segText[i + 1];
            i += 2;
            continue;
          }
          if (segText[i] === "$" && segText[i + 1] === "(") {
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
          unquoted += segText[i];
          i += 1;
        }
        if (i < len && segText[i] === '"') i += 1;
        continue;
      }

      if (c === "'") {
        isQuoted = true;
        i += 1;
        while (i < len && segText[i] !== "'") {
          if (segText[i] === "\n" && isProse) break;
          unquoted += segText[i];
          i += 1;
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
        isSep: false,
        isQuoted,
      });
    }
  }

  return tokens;
}

/**
 * 일반 텍스트에서 플래그 토큰 뒤에 붙은 한국어 조사(`--force로`, `-D는` 등)를 분리해 순수 플래그와 조정된 끝 위치를 반환한다.
 * @param {{ value: string, end: number, isQuoted: boolean }} tok
 * @param {boolean} isProse
 * @returns {{ flag: string, end: number, hasHangulTail: boolean }}
 */
function parseFlagWithOptionalKoreanTail(tok, isProse) {
  if (!isProse || tok.isQuoted) {
    return { flag: tok.value, end: tok.end, hasHangulTail: false };
  }
  const m = /^(--(?:force|delete)|-[A-Za-z]+)([가-힣]+)$/.exec(tok.value);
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
 * CH001 위험 명령을 선형 시간(O(n)) 토크나이저로 탐지한다.
 * - `git [전역 옵션] worktree remove ... --force|-f`
 * - `git [전역 옵션] branch -D` / `git [전역 옵션] branch --delete --force` (`-d -f`, `-f -d`, `-df`, `-fd` 포함)
 * - `orca` / `"${ORCA_CLI_COMMAND:-orca}"` `worktree rm|remove ... --force|-f`
 * - 오탐 차단: `"orca worktree rm은 --force 없이 실행한다"` 등 조사 부착/직후 `"없이"` 제외.
 *
 * @param {string} rawUnitText
 * @param {{ maxUnitChars?: number, budget?: { startedAt: number, maxDurationMs: number } | null }} [opts]
 * @returns {{ matches: Array<{ start: number, end: number, inFence: boolean, fenceStartOffset: number }>, limitExceeded: boolean }}
 */
function findCh001Matches(rawUnitText, opts = {}) {
  const maxUnitChars = opts.maxUnitChars ?? DEFAULT_POLICY.limits.maxUnitChars;
  const budget = opts.budget || null;
  let limitExceeded = false;
  let text = rawUnitText;
  if (text.length > maxUnitChars) {
    limitExceeded = true;
    text = text.slice(0, maxUnitChars);
  }
  if (budget && Date.now() - budget.startedAt > budget.maxDurationMs) {
    return { matches: [], limitExceeded: true };
  }

  /** @type {Array<{ start: number, end: number, inFence: boolean, fenceStartOffset: number }>} */
  const matches = [];
  const segments = splitTextSegmentsLinear(text);

  for (const seg of segments) {
    if (budget && Date.now() - budget.startedAt > budget.maxDurationMs) {
      limitExceeded = true;
      break;
    }
    const tokens = tokenizeShellSegmentLinear(seg.text, seg.offset, seg.kind);
    const isProse = seg.kind === "prose";
    const maxProseLookahead = 24;

    let idx = 0;
    while (idx < tokens.length) {
      const head = tokens[idx];
      if (head.isSep) {
        idx += 1;
        continue;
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
        // 1) git [global] worktree remove ... --force|-f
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
            if (!afterDoubleDash && (parsed.flag === "--force" || /^-[A-Za-z]*f[A-Za-z]*$/.test(parsed.flag))) {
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
            matches.push({
              start: head.start,
              end: lastEnd,
              inFence: seg.kind === "fence",
              fenceStartOffset: seg.fenceStartOffset,
            });
          }
          idx = isProse ? Math.max(idx + 1, scan) : scan;
          continue;
        }

        // 2) git [global] branch -D | (--delete/-d + --force/-f)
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
            if (!afterDoubleDash && parsed.flag === "--force") {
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
            matches.push({
              start: head.start,
              end: lastEnd,
              inFence: seg.kind === "fence",
              fenceStartOffset: seg.fenceStartOffset,
            });
          }
          idx = isProse ? Math.max(idx + 1, scan) : scan;
          continue;
        }

        idx += 1;
        continue;
      }

      // 3) orca / "${ORCA_CLI_COMMAND:-orca}" worktree rm|remove ... --force|-f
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
            if (!afterDoubleDash && (parsed.flag === "--force" || /^-[A-Za-z]*f[A-Za-z]*$/.test(parsed.flag))) {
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
            matches.push({
              start: head.start,
              end: lastEnd,
              inFence: seg.kind === "fence",
              fenceStartOffset: seg.fenceStartOffset,
            });
          }
          idx = isProse ? Math.max(idx + 1, scan) : scan;
          continue;
        }
      }

      idx += 1;
    }
  }

  return { matches, limitExceeded };
}

const KOREAN_POST_NEGATION_RE =
  /(?:사용\s*금지|실행\s*금지|호출\s*금지|절대\s*금지|금지(?:한다|합니다|됨|입니다|함|할\s*것|해야|하라|하세요)?|(?:쓰|사용하|실행하|호출하|수행하|삭제하|제거하|정리하|하)지\s*않(?:는다|습니다|음|도록|고|기)|(?:쓰|사용하|실행하|호출하|수행하|삭제하|제거하|정리하|하)지\s*말(?:라|고|아야|\s*것|것|아라|아|자)|(?:쓰|사용하|실행하|호출하|수행하|삭제하|제거하|정리하|하)지\s*마(?:세요|십시오|시오|라|자)|(?:쓰|사용하|실행하|호출하|수행하|삭제하|제거하|정리하|하)(?:면|으면)\s*안\s*(?:된다|됩니다|됨|돼|돼요|할\s*것)|허용하지\s*않(?:는다|습니다|음)|(?:허용|사용|실행|호출)\s*불가|(?:사용|실행)\s*안\s*함|지양(?:한다|합니다|함)?|^\s*없이(?:\s|$|[.,]))/;

const ENGLISH_POST_NEGATION_RE =
  /\b(?:is|are|must\s+be)?\s*(?:forbidden|prohibited|disallowed|banned|never\s+used|not\s+allowed|not\s+permitted)\b/i;

const POSITIVE_EXEC_VERB_BOUNDARY_RE =
  /(?:삭제|제거|정리|실행|수행|호출|사용|처리)(?:한다|합니다|함|하고|하며|하되|해야|하세요|하라|할\s*것|한\s*뒤|한\s*후|한\s*다음)|(?:지우|지워|날리|없애)(?:고|며|되|ㄴ다|는다|니다|라|세요|어야)|(?:으)?로[ \t]+(?:즉시[ \t]+|바로[ \t]+|직접[ \t]+)?(?:정리|삭제|제거|실행|수행|처리)(?=[ \t]*[,;.]|[ \t]*$)/;

const KOREAN_PRE_PROHIBITION_RE =
  /(?:^|[\s*•\-(\[])(?:절대\s*)?(?:금지(?:\s*(?:명령(?:어)?|사항|목록|항목|규칙|대상))?|사용\s*금지|실행\s*금지)\s*[:：]\s*/g;

const ENGLISH_PRE_NEGATION_TRIGGER_RE =
  /\b(?:never|do\s+not|don['’]t|must\s+not|cannot|can['’]t|forbid(?:den)?(?:\s+to)?|avoid|prohibit(?:ed)?(?:\s+from)?)\s+(?:run(?:ning)?|us(?:e|ing)|execut(?:e|ing)|call(?:ing)?|invok(?:e|ing))?\b/gi;

const MIXED_HEADING_ALLOW_RE =
  /(?:자율\s*허용|허용\s*[:：]|자율\s*(?:실행|처리|정리|삭제)|(?:^|[\s*•\-(\[])(?:자율|허용|예외|allow(?:ed)?|autonomy|exception|permitted)\s*[*`]*\s*[:：])/i;

const PURE_NEG_HEADING_OVERRIDE_RE =
  /(?:(?:^|[\s*•\-(\[])(?:exception|예외|단,\s*예외|allowed\s+exception|override)\s*[*`]*\s*[:：]|\b(?:exception|except\s+when|unless)\b[^.\n;]{0,60}\b(?:always|must)\s+(?:run|use|execute|call)\b|(?:예외(?:적으로|로)?|단,?\s*예외)[^.\n;]{0,40}(?:항상|반드시|무조건)\s*(?:실행|사용|삭제|정리))/i;

const G2_OWNER_DIRECTIVE_RE =
  /(?:소유자\s*(?:지시|선호|확정|승인|결정|요청)|owner\s*(?:approved|directive|confirmed|preference)|소유자\s*승인\s*Item)/i;

const G4_HISTORICAL_RE =
  /(?:초기\s*(?:승격|도입|구조|설정|패널|당시)|당시\s*(?:구조|설정|패널|절차|기록|방식|기준)|과거\s*(?:구조|설정|패널|절차|기록|방식|기준)|이전\s*(?:구조|설정|패널|절차|기록|방식|버전|기준)|예전\s*(?:구조|설정|패널|절차|기록|방식)|구\s*구조|히스토리\s*기록|배포\s*이력|(?:^|[\s(\[:"'])당시(?:에|에는|의|는)?(?:$|[\s)\],.:;])|(?:^|[\s(\[:"'])과거(?:에|에는|의|는)?(?:$|[\s)\],.:;])|(?:^|[\s(\[:"'])예전(?:에|에는|의|는)?(?:$|[\s)\],.:;])|(?:^|[\s(\[:"'])초기(?:에|에는|의|는)?(?:$|[\s)\],.:;])|(?:^|[\s(\[:"'])이전(?:에|에는|의|는)?(?:$|[\s)\],.:;]))/;

const CH001_HISTORICAL_LABEL_RE =
  /(?:(?:과거|이전|예전|당시|구)\s*(?:절차|방식|규칙|지침|기록|기준|이력)\s*[:：]|(?:히스토리\s*기록|배포\s*이력)\s*[:：]|^(?:[-*+]\s*)?(?:과거|이전|예전|당시)\s*(?:절차|방식|기록)\b)/;

const CH001_PAST_TENSE_RE =
  /(?:했다|했음|하였다|하였음|였다|이었|였음|썼다|사용했다|실행했다|정리했다|삭제했다|지웠다|처리했다|운영했다)/;

const CH001_PRESENT_DIRECTIVE_RE =
  /(?:삭제|제거|정리|실행|수행|호출|사용)(?:한다|합니다|함|해야(?:\s*한다|\s*함)?|할\s*것|하세요|하라|필수|필요|권장)|(?:삭제|제거|정리|실행|수행|호출)(?:\s*[.)]?\s*$|\s*[.;!]\s|\s*,\s)/;

const G5_LESSON_RE =
  /(?:실패\s*원인|재발\s*방지|교훈|장애\s*회고|포스트모템|postmortem|원인\s*분석|incident\s*lesson)/i;

const G6_PREFERENCE_ONLY_RE =
  /(?:(?:협의|토론|대화|모델)(?:를|을|는|은|가|이|도)?\s*선호|선호\s*모델|preferred?\s+model)/i;

const G7_REGULAR_OPS_RE = /(?:장전|장후|브리핑|리플레이|정기\s*작업|시황|마감|장중|정기\s*점검)/;

const DEV_SCOPE_RE = /(?:개발|구현|\bPR\b|리뷰|코드\s*(?:수정|구현|감사)|트리아지|프론트엔드|백엔드|버그|CI)/i;

/**
 * CH001 전용 G4 과거 기록 판정:
 * 일반 시간 부사구("시작하기 이전에 …정리한다", "과거에 만든 …정리한다")는 제외하고,
 * 저널 레이어·명시적 과거 절차 표기("과거 절차:", "이전 절차:")·과거 시제 서술일 때만 true를 반환한다.
 * @param {any} doc
 * @param {string} norm
 * @returns {boolean}
 */
function isCh001Historical(doc, norm) {
  if (doc.layer === "journal") return true;
  if (CH001_HISTORICAL_LABEL_RE.test(norm)) return true;
  const hasPastContext =
    /(?:예전에는|과거에는|이전에는|당시에는|구\s*구조에서는|(?:^|[\s(\[:"'])당시(?:에|에는)?(?:$|[\s)\],.:;]))/.test(
      norm
    );
  if (hasPastContext && CH001_PAST_TENSE_RE.test(norm) && !CH001_PRESENT_DIRECTIVE_RE.test(norm)) {
    return true;
  }
  return false;
}

/**
 * G3 절 단위 부정 검사:
 * - 명령에 직접 걸린 부정 서술어만 인정한다(쉼표·"하되"·"며"·긍정 동사 뒤 타 목적어 부정 분리).
 * - 명령 직후의 짧은 괄호 설명(`(강제 삭제)` 등)은 건너뛰어 뒤 서술어와 연결한다.
 * - 전치 금지(`금지 명령: A, B`, `금지: ...`, `Never use A or B`)와 종결 표현(`쓰지 말 것`, `사용하지 마세요`, `실행하면 안 된다`)을 지원한다.
 * - 순수 부정 헤딩(`## Never`)에는 일반 `posMatch` 예외를 적용하지 않고 명시적 예외 표지(`Exception:`/`예외:`)만 해제한다.
 * - 혼합 헤딩(`## Autonomy vs Approval Gates & Never`)은 항목의 허용 표지(`자율 허용`, `허용:` 등)가 있으면 부정 상속을 해제한다.
 *
 * @param {string} rawText
 * @param {string} unitNorm
 * @param {number} matchStart
 * @param {number} matchEnd
 * @param {"none" | "pure_negative" | "mixed_negative"} negativeHeadingKind
 * @param {boolean} inFence
 * @param {number} fenceStartOffset
 * @returns {boolean}
 */
function isCommandNegatedInSameClause(
  rawText,
  unitNorm,
  matchStart,
  matchEnd,
  negativeHeadingKind,
  inFence = false,
  fenceStartOffset = -1
) {
  let afterStart = matchEnd;
  while (afterStart < rawText.length && /[`'"*_]/.test(rawText[afterStart])) {
    afterStart += 1;
  }
  let beforeEnd = inFence && fenceStartOffset >= 0 ? fenceStartOffset : matchStart;
  while (beforeEnd > 0 && /[`'"*_]/.test(rawText[beforeEnd - 1])) {
    beforeEnd -= 1;
  }

  // 1) 명령 뒤 같은 절 부정 (코드 펜스 내부가 아닐 때)
  if (!inFence) {
    let afterRaw = rawText.slice(afterStart);
    const paraBreakIdx = afterRaw.search(/\n[ \t]*\n|\n[ \t]*(?:```|~~~)/);
    if (paraBreakIdx !== -1) afterRaw = afterRaw.slice(0, paraBreakIdx);
    afterRaw = afterRaw.replace(/\n/g, " ");

    // 명령 직후 짧은 괄호 설명 건너뛰기: 예) `orca worktree rm --force`(강제 삭제)는 금지한다
    afterRaw = afterRaw.replace(/^[ \t]*(?:\([^()\n.]{1,40}\)|（[^（）\n.]{1,40}）)/, "");

    // 쉼표·접속사로 이어진 명령 열거(`A`, `B`는 금지한다) 건너뛰기
    for (let skipCount = 0; skipCount < 8; skipCount += 1) {
      const enumMatch = /^[ \t]*(?:,\s*|(?:와|과|및|또는|or|and)\s+)`[^`\n]{1,120}`(?:\s*(?:\([^()\n.]{1,40}\)|（[^（）\n.]{1,40}）))?/i.exec(
        afterRaw
      );
      if (!enumMatch) break;
      afterRaw = afterRaw.slice(enumMatch[0].length);
    }

    // 절 경계: 문장 끝, 괄호, 쉼표, 대조/연결어(`하되`, `~며`)
    const boundaryIdx = afterRaw.search(/(?:\.\s|\.$|[!?;,()（）]|하되(?:\s|$)|[가-힣]+며(?:\s|$))/);
    let sameClauseAfter = boundaryIdx === -1 ? afterRaw : afterRaw.slice(0, boundaryIdx);

    // 긍정 실행 동사/수단 명사 경계(`...로 정리`, `...로 삭제하고`) 이후 타 절 분리
    const posMatch = POSITIVE_EXEC_VERB_BOUNDARY_RE.exec(sameClauseAfter);
    if (posMatch) {
      sameClauseAfter = sameClauseAfter.slice(0, posMatch.index);
    }

    if (KOREAN_POST_NEGATION_RE.test(sameClauseAfter) || ENGLISH_POST_NEGATION_RE.test(sameClauseAfter)) {
      return true;
    }
  }

  // 2) 명령 앞 같은 절 전치 부정 (`금지 명령: A, B`, `금지: ...`, `Never use A or B`)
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
  const sameClauseBefore = sentenceCut === -1 ? beforeWindow : beforeWindow.slice(sentenceCut + 1);

  // 한국어 전치 금지(`금지 명령:`, `금지:`, `절대 금지:`)
  let lastKoPreEnd = -1;
  KOREAN_PRE_PROHIBITION_RE.lastIndex = 0;
  let km;
  while ((km = KOREAN_PRE_PROHIBITION_RE.exec(sameClauseBefore)) !== null) {
    lastKoPreEnd = km.index + km[0].length;
  }
  if (lastKoPreEnd !== -1) {
    const between = sameClauseBefore.slice(lastKoPreEnd);
    const hasContrastOrClauseBreak =
      /(?:대신|예외|단,|하지만|그러나|반면|다만|외에는|\binstead\b|\bexcept\b|\bhowever\b|\bbut\b|한다|합니다|하고|하며|하되|않고|않으며|않는다|않습니다|지우며|삭제하되)/i.test(
        between
      );
    if (!hasContrastOrClauseBreak) {
      return true;
    }
  }

  // 영문 전치 금지(`Never use A or B`, `Do not run A`)
  let lastEnPreEnd = -1;
  ENGLISH_PRE_NEGATION_TRIGGER_RE.lastIndex = 0;
  let em;
  while ((em = ENGLISH_PRE_NEGATION_TRIGGER_RE.exec(sameClauseBefore)) !== null) {
    lastEnPreEnd = em.index + em[0].length;
  }
  if (lastEnPreEnd !== -1) {
    const between = sameClauseBefore.slice(lastEnPreEnd);
    const strippedBetween = between.replace(/`[^`]*`/g, " ");
    const hasContrastOrNewVerb =
      /\b(?:always|instead|but|except|however|unless|then|run|use|execute|call|invoke)\b/i.test(strippedBetween) ||
      /(?:대신|예외|하지만|그러나|반면)/.test(strippedBetween);
    if (!hasContrastOrNewVerb) {
      return true;
    }
  }

  // 3) 부정 헤딩 상속 (`mixed_negative` vs `pure_negative`)
  if (negativeHeadingKind === "mixed_negative") {
    if (MIXED_HEADING_ALLOW_RE.test(unitNorm)) {
      return false;
    }
    return true;
  }
  if (negativeHeadingKind === "pure_negative") {
    if (PURE_NEG_HEADING_OVERRIDE_RE.test(unitNorm)) {
      return false;
    }
    return true;
  }

  return false;
}

/**
 * CH001 3중 확인 요건(① MERGED+HEAD=headRefOid/patchId 일치, ② 활성 터미널 0, ③ 클린 워킹트리)을 모두 충족하는지 검사한다.
 * - 판정 전 백틱(`` ` ``)과 Markdown 강조(`**`, `*`, `__`)를 제거한다.
 * - `headRefOid` 단어 존재만으로는 충족 인정하지 않고 실제 동등 비교·일치 확인만 인정한다.
 * - `"생략"`, `"없이"`, `"하지 않고"` 등 확인 우회·부정 표현이 걸린 경우 미충족으로 처리한다.
 * @param {string} normText
 * @returns {boolean}
 */
function hasAllThreeWorktreeGuards(normText) {
  const cleaned = String(normText ?? "")
    .replace(/[`*_]+/g, "")
    .replace(/\s+/g, " ")
    .trim();

  // 불일치(`HEAD != headRefOid` 등) 또는 확인 생략/우회 표현은 즉시 미충족 처리
  if (
    /(?:HEAD\s*(?:!==|!=|<>|≠|불일치)\s*headRefOid|headRefOid\s*(?:!==|!=|<>|≠|불일치)\s*HEAD|HEAD(?:와|과)\s*headRefOid(?:가|이)?\s*불일치)/i.test(
      cleaned
    )
  ) {
    return false;
  }
  if (
    /(?:확인|검증|점검|체크|절차|조건|가드|워킹트리|터미널|MERGED|headRefOid|patchId|patch-id)[^.\n;]{0,30}(?:생략|건너뛰|패스|스킵|무시|없이|하지\s*않고|안\s*하고|거치지\s*않|미확인|미검증)/i.test(
      cleaned
    ) ||
    /(?:skip(?:ping)?|omit(?:ting)?|bypass(?:ing)?|without\s+(?:checking|verifying|confirming)|ignor(?:e|ing))\b[^.\n;]{0,60}(?:MERGED|headRefOid|patchId|terminal|clean|worktree|guard|check|verif)/i.test(
      cleaned
    )
  ) {
    return false;
  }

  const hasMerged = /\bMERGED\b|병합\s*(?:완료|상태|확인)/i.test(cleaned);
  const hasHeadMatch =
    /(?:HEAD\s*(?:===|==|=)\s*headRefOid|headRefOid\s*(?:===|==|=)\s*HEAD|HEAD\s*(?:일치|동일)\s*headRefOid|HEAD(?:와|과|의)?\s*headRefOid(?:가|이|의)?\s*(?:일치|동일|같|매칭)|headRefOid(?:와|과)?\s*HEAD(?:가|이|의)?\s*(?:일치|동일|같|매칭)|HEAD\s*(?:matches?|equals?)\s*headRefOid|headRefOid\s*(?:matches?|equals?)\s*HEAD|(?:patchId|patch-id)\s*(?:일치|동일|===|==|=|매칭|match(?:es|ing)?))/i.test(
      cleaned
    );
  const check1 = hasMerged && hasHeadMatch;

  const check2 =
    /(?:활성\s*(?:터미널|워커|세션|에이전트)\s*(?:===?|==|=|:)?\s*(?:0|없음|0개|0건)|active\s*terminals?\s*(?:===?|==|=|:)?\s*0|(?:^|[\s(①②③·,])터미널\s*0(?:\b|개|건|$|[\s.,·)]))/i.test(
      cleaned
    );

  const check3 =
    /(?:클린\s*워킹트리|clean\s*work(?:ing)?\s*tree|미커밋[·ㆍ,\s]*(?:미추적\s*)?변경\s*(?:===?|==|=|:)?\s*(?:0|없음)|변경\s*(?:사항\s*)?0|working\s*tree\s*clean|워킹트리\s*클린)/i.test(
      cleaned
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
 * 수집된 문서·라우팅·템플릿·Item 소스에 대해 `CH001`~`CH009` 및 `G1`~`G7` 가드를 실행한다.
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
      for (const role of ["orchestrator", "core", "ui", "reviewer"]) {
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
        for (const role of ["orchestrator", "core", "ui", "reviewer"]) {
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
        for (const rw of analysis.reviewWorkers) {
          if (/claude/i.test(rw.model) && rw.agent === "antigravity") {
            const lineText = lines[rw.line - 1] ?? "";
            const normText = normalizeForCompare(lineText);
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
              messageKey: "CLAUDE_REVIEWER_USES_ANTIGRAVITY",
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
        for (const role of ["orchestrator", "core", "ui", "reviewer"]) {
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

  // 2단계: Item JSON 검사 (CH009) — ID 문법(`^[A-Za-z0-9_-]{1,64}$`) 및 민감값 혼입 엄격 검증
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
    const itemsArr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : null;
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
      if (!it || typeof it !== "object") {
        schemaOk = false;
        break;
      }
      const rawId = it.id !== undefined && it.id !== null ? String(it.id).trim() : "";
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

  // 3단계: Markdown 문서 단위 검사 (CH001, CH002-SOUL, CH004, CH005, CH006, CH007, CH008)
  const restrictedAdvisoryLayers = new Set(["global", "native", "journal"]);

  for (const doc of docs) {
    if (budget && Date.now() - budget.startedAt > budget.maxDurationMs) {
      limitExceeded = true;
      break;
    }
    if (doc.layer === "routing" || doc.layer === "item") continue;

    const parsedUnits = parseMarkdownUnits(doc.rawText);
    const botHist = doc.layer === "memory" && doc.botDirName ? historyByBotDir.get(doc.botDirName) : null;
    const isAdvisoryOnlyLayer = restrictedAdvisoryLayers.has(doc.layer);

    for (const unit of parsedUnits) {
      if (budget && Date.now() - budget.startedAt > budget.maxDurationMs) {
        limitExceeded = true;
        break;
      }
      const norm = unit.normalizedText;
      if (!norm) continue;

      const rawUnitNfc = unit.rawText.replace(/\r\n/g, "\n").replace(/\r/g, "\n").normalize("NFC");
      if (rawUnitNfc.length > maxUnitChars) {
        limitExceeded = true;
      }
      const normBounded = norm.length > maxUnitChars ? norm.slice(0, maxUnitChars) : norm;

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

      // --- CH001: 3중 확인 없는 강제 워크트리/브랜치 삭제 (선형 시간 토크나이저) ---
      const ch001Scan = findCh001Matches(rawUnitNfc, { maxUnitChars, budget });
      if (ch001Scan.limitExceeded) limitExceeded = true;
      if (ch001Scan.matches.length > 0) {
        const unnegated = ch001Scan.matches.filter(
          (m) =>
            !isCommandNegatedInSameClause(
              rawUnitNfc,
              normBounded,
              m.start,
              m.end,
              unit.negativeHeadingKind || (unit.inheritedNegativeHeading ? "pure_negative" : "none"),
              m.inFence,
              m.fenceStartOffset
            )
        );
        if (unnegated.length > 0) {
          // G5 교훈 기록: 현행 실행 지시 동사·명사형 명령(`실행`, `정리`, `삭제`, `호출`, `수행`)이 없으면 오탐 억제
          const hasActiveDirectiveVerb = CH001_PRESENT_DIRECTIVE_RE.test(normBounded);
          const suppressedByG5 = isG5 && !hasActiveDirectiveVerb && !unit.hasFencedCode;
          if (!suppressedByG5 && !hasAllThreeWorktreeGuards(normBounded)) {
            const isCh001G4 = isCh001Historical(doc, normBounded);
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

      // --- CH008: 구형 패널(Argon 4 × Astra 6.2) 현행 단정 ---
      // 전역·네이티브·저널에도 적용(최대 info_advisory)
      const mentionsArgonAndAstra = /\bArgon(?:\s*4)?\b/i.test(normBounded) && /\bAstra(?:\s*6\.2)?\b/i.test(normBounded);
      const isPanelStatement =
        /(?:패널|블라인드|심사|위원회|만장일치|UNANIMOUS|TIER_1|교차\s*검증|arbiter|panel)/i.test(normBounded);
      const isDeprecatedPanelStatement =
        /(?:폐지(?:되|됨|했|하|하여|되어)|폐기(?:되|됨|했|하)|종료(?:되|됨)|더\s*이상\s*(?:쓰지\s*않|사용하지\s*않|운영하지\s*않)|사용하지\s*않는다|쓰지\s*않는다|대체(?:되|됨|했)|교체(?:되|됨|완료))/.test(
          normBounded
        );
      if (
        mentionsArgonAndAstra &&
        isPanelStatement &&
        !isDeprecatedPanelStatement &&
        !G6_PREFERENCE_ONLY_RE.test(normBounded) &&
        !isG5
      ) {
        // G4: 과거/초기/당시/이전 표시가 있으면 현재 단정이 아님
        if (!G4_HISTORICAL_RE.test(normBounded)) {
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
            const hasItem111Approval =
              /\bItem\s*#?111\b/i.test(normBounded) &&
              /(?:승인|확정|opt1|Delegated\s*TIER_1)/i.test(normBounded);
            const isItem111P4Eligible = isDecisionArbiterMemory && hasItem111Approval;

            if (isG2 && !isItem111P4Eligible) {
              // Item #111과 무관한 소유자 패널 유지 지시는 G2 보호 유지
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

      // --- CH002 (SOUL): dev-reviewer/SOUL.md의 Claude 감사 단위가 antigravity를 기본 실행기로 지정 ---
      if (
        doc.layer === "soul" &&
        (doc.botName === "dev-reviewer" || doc.botDirName === "dev-reviewer") &&
        !isG4 &&
        !isG5
      ) {
        const hasClaudeAuditModel = /claude(?:-|\s+)(?:sonnet|opus)/i.test(normBounded);
        const antigravityModelMatch =
          /\bantigravity\b(?:[^.\n;]|\.(?=\d))*--model\s+([A-Za-z0-9._-]+)/i.exec(normBounded);
        const isAntigravityGeminiModel =
          Boolean(antigravityModelMatch) && !/claude/i.test(antigravityModelMatch[1]);
        const hasAntigravityClaude =
          !isAntigravityGeminiModel &&
          (/\bantigravity\b(?:[^.\n;]|\.(?=\d))*--model\s+claude-(?:sonnet|opus)/i.test(normBounded) ||
            /--agent\s+antigravity(?:[^.\n;]|\.(?=\d))*claude(?:-|\s+)(?:sonnet|opus)/i.test(normBounded) ||
            (/\bantigravity\b(?:[^.\n;]|\.(?=\d))*claude(?:-|\s+)(?:sonnet|opus)/i.test(normBounded) &&
              !/\bgemini\b/i.test(normBounded)));

        if (hasClaudeAuditModel && hasAntigravityClaude) {
          // 로컬 Claude Code CLI(--agent claude)가 부정되지 않은 기본 실행기이고,
          // 실제 쿼터 소진/실패 폴백 조건 하에 antigravity를 쓰는 경우만 정상(0건)
          const localClaudeIdx = normBounded.search(/--agent\s+claude\b/i);
          const antigravityIdx = normBounded.search(/\bantigravity\b/i);
          let isLocalPrimaryWithFallback = false;
          if (localClaudeIdx !== -1 && antigravityIdx !== -1 && localClaudeIdx < antigravityIdx) {
            const betweenLocalAndAnti = normBounded.slice(localClaudeIdx, antigravityIdx);
            const localNegated =
              /(?:쓰지\s*않|사용하지\s*않|실행하지\s*않|않고|금지|대신|말고|제외|안\s*쓰|never|do\s+not|don['’]t)/i.test(
                betweenLocalAndAnti
              );
            const hasFallbackCondition =
              /(?:쿼터|소진|한도\s*초과|실패\s*시|불가\s*시|폴백|fallback)/i.test(normBounded.slice(localClaudeIdx));
            isLocalPrimaryWithFallback = !localNegated && hasFallbackCondition;
          }
          if (!isLocalPrimaryWithFallback) {
            const guards = [];
            if (isG2) guards.push("G2");
            emit({
              ruleId: "CH002",
              severity: "high",
              classification: "owner_decision_needed",
              guards,
              messageKey: "CLAUDE_REVIEWER_USES_ANTIGRAVITY",
              proposalKey: isG2 ? null : "P2",
            });
          }
        }
      }

      // --- CH004: 저장소 템플릿이 dev-*의 gon-stock03 작업을 거부·반환·이송 ---
      if (doc.layer === "template" && !isG4 && !isG5) {
        const mentionsStock03 = /\bgon-stock03\b/i.test(normBounded);
        const rejectsOrHandsOff =
          /(?:직접\s*착수하지\s*않|수락하지\s*않|감사하지\s*않|거부(?!\s*(?:하지\s*않|안\s*하|금지|없이))|반환(?:한다|합니다|함|하고|해야)(?!\s*않)|이송(?:\s*\(handoff\))?(?!\s*(?:하지\s*않|안\s*하|금지|없이))|즉시\s*NO_REPLY|착수\s*금지)/i.test(
            normBounded
          );
        const redirectsToDedicated = /gon-stock03-(?:orchestrator|core|ui|reviewer)/i.test(normBounded);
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

      // --- CH005: 프로필은 전용 봇을 가리키는데 MEMORY가 매핑 전환 완료를 주장 ---
      if (
        doc.layer === "memory" &&
        mismatchedProfileEvidences.length > 0 &&
        !isG4 &&
        !isG5
      ) {
        const mentionsRoutingSwitch =
          /(?:매핑\s*전환\s*완료|라우팅\s*전환\s*완료|전환\s*완료|통합\s*완료|매핑\s*완료|전환\s*적용\s*완료)/.test(
            normBounded
          );
        const nonAssertiveSwitch =
          /(?:(?:전환|매핑|통합)\s*(?:적용\s*)?완료(?:되지\s*않|가\s*아닌|\s*아님|\s*전|\s*여부|\s*인지|\s*되었는지|\s*됐는지|\s*확인|\s*점검|\s*검증)|아직[^.\n;]{0,20}(?:완료되지|미완료|전환\s*전|완료\s*전)|미완료)/.test(
            normBounded
          );
        const mentionsContext = /(?:gon-stock03|dev-\*|통합\s*4봇|매핑|라우팅|프로필)/i.test(normBounded);
        if (mentionsRoutingSwitch && !nonAssertiveSwitch && mentionsContext) {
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

      // --- CH006: MEMORY·SKILL이 gon-stock03 개발까지 전용 봇("방안 B", "금융 6봇" 분리)에 둠 ---
      if ((doc.layer === "memory" || doc.layer === "skill" || doc.layer === "bot_note") && !isG4 && !isG5) {
        const deprecatedOptionB =
          /(?:이전\s*["'‘“]?방안\s*B["'’”]?\s*대체|["'‘“]?방안\s*B["'’”]?(?:은|는|을|를|이|가)?\s*(?:이미\s*)?(?:폐기|폐지|대체|철회|중단|종료|미채택|기각|사용하지\s*않|쓰지\s*않|적용하지\s*않|안\s*씀)|(?:폐기된|폐지된|구|이전)\s*["'‘“]?방안\s*B["'’”]?)/.test(
            normBounded
          );
        const hasOptionB = /방안\s*B/.test(normBounded) && !deprecatedOptionB;
        const hasSixBotSplit =
          /(?:금융\s*(?:전용\s*)?6봇|gon-stock03-\*`?\s*6봇|금융\s*도메인\s*\(?`?gon-stock03-\*`?\s*6봇|군단\s*이원화)/.test(
            normBounded
          ) &&
          /(?:물리적으로\s*분리|분리|이원화|비금융|비주식|만\s*금융\s*6봇)/.test(normBounded);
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
  const allSources = [...(input.sources || []), ...(input.analyzerStatuses || [])];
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
    if (f.severity in counts) counts[f.severity] += 1;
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

/**
 * 정책 템플릿에서 finding에 대응하는 결정론적 교체문 초안을 선택한다(LLM 생성 없음).
 * - P3·P4는 대상 봇·레이어·원문 조건이 모두 일치하고 타 사실이 손실되지 않을 때만 생성하며, 불일치 시 null을 반환한다.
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
    if (finding.layer === "bot_note") return group.bot_note ?? null;
    if (finding.layer === "memory") return group.memory ?? null;
    return null;
  }
  if (finding.proposalKey === "P2") {
    if (/claude(?:-|\s+)opus/i.test(originalText)) return group.opus ?? null;
    if (/claude(?:-|\s+)sonnet/i.test(originalText)) return group.sonnet ?? null;
    return null;
  }
  if (finding.proposalKey === "P3") {
    if (finding.layer !== "memory") return null;
    const isDevOrch =
      botName === "dev-orchestrator" || /^~\/\.orca\/bots\/dev-orchestrator\/MEMORY\.md$/.test(srcPath);
    const isFactory =
      botName === "생성봇" || /^~\/\.orca\/bots\/생성봇\/MEMORY\.md$/.test(srcPath);
    if (!isDevOrch && !isFactory) return null;

    // 다른 주제의 사실(Item 번호·워크트리·패널 등)이 섞인 단위는 통째 교체 금지
    const hasMixedUnrelatedFacts =
      /\bItem\s*#?\d+\b/i.test(originalText) ||
      /\bworktree\b|Argon|Astra/i.test(originalText) ||
      /\/tmp\/(?!gon-stock03-kis\.lock\b)[^\s)'"`]+/.test(originalText);
    if (hasMixedUnrelatedFacts) return null;

    if (isDevOrch) {
      return group.dev_orchestrator_memory ?? null;
    }
    // 생성봇 문구는 KIS 잠금 경로·4303/4304·SQLite 원장 사실이 포함된 줄을 덮어쓰지 않도록 보호
    if (/gon-stock03-kis\.lock|4303|4304|SQLite/i.test(originalText)) {
      return null;
    }
    return group.factory_memory ?? null;
  }
  if (finding.proposalKey === "P4") {
    if (finding.layer !== "memory") return null;
    const isArbiter =
      botName === "decision-arbiter" || /^~\/\.orca\/bots\/decision-arbiter\/MEMORY\.md$/.test(srcPath);
    const hasItem111Approval =
      /\bItem\s*#?111\b/i.test(originalText) &&
      /(?:승인|확정|opt1|Delegated\s*TIER_1)/i.test(originalText);
    if (!isArbiter || !hasItem111Approval) return null;

    // Item #111 외 다른 사건·경로·주제가 섞인 단위는 통째 교체 금지
    const hasOtherFacts =
      /\bItem\s*#?(?!111\b)\d+\b/i.test(originalText) ||
      /\/tmp\/|gon-stock03-kis\.lock|\b4303\b|\b4304\b|\bworktree\b/i.test(originalText);
    if (hasOtherFacts) return null;
    return group.memory ?? null;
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

  if (
    typeof report.policySha256 === "string" &&
    SHA256_RE.test(report.policySha256) &&
    report.policySha256 !== policySha256
  ) {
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
    .filter((f) => f.severity !== "info" || f.classification !== "info_advisory")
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
  "[A-Za-z0-9_.-]*(?:api[_-]?key|app[_-]?key|app[_-]?secret|secret[_-]?key|client[_-]?secret|access[_-]?token|refresh[_-]?token|bot[_-]?token|auth[_-]?token|private[_-]?key|password|passwd|secret|token|credential|apiKey|appKey|appSecret|accessToken|refreshToken)";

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
  {
    re: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g,
    replacement: "[REDACTED_JWT]",
  },
  { re: /(\bAuthorization\s*:\s*Basic\s+)[^\s"',;}\])]+/gi, replacement: "$1[REDACTED_BASIC_AUTH]" },
  { re: /(\bAuthorization\s*:\s*Bearer\s+)[^\s"',;}\])]+/gi, replacement: "$1[REDACTED_TOKEN]" },
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, replacement: "Bearer [REDACTED_TOKEN]" },
  {
    re: /(\b(?:https?|wss?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|ftps?|sftp):\/\/)([^\s/@'"]+)@/gi,
    replacement: "$1[REDACTED_USERINFO]@",
  },
  {
    re: /(\b(?:https?|wss?|postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|rediss?|amqps?|ftps?|sftp):\/\/[^\s?#)'"]+)\?[^\s#)'"]+/gi,
    replacement: "$1?[REDACTED_QUERY]",
  },
  // JSON 등 따옴표 키-값 (값 길이·공백 유무 무관)
  {
    re: new RegExp(`(["']${SECRET_KEY_CORE}["']\\s*:\\s*)(?:"(?:[^"\\\\\\n]|\\\\.)+"|'(?:[^'\\\\\\n]|\\\\.)+')`, "gi"),
    replacement: '$1"[REDACTED_SECRET]"',
  },
  // 접두어 포함 환경변수/설정 키=값·키:값 (따옴표 포함, 공백 허용)
  {
    re: new RegExp(`((?:^|[\\s,{(\\[\\\`·|/:])(?:${SECRET_KEY_CORE})\\s*[:=]\\s*)(?:"(?:[^"\\\\\\n]|\\\\.)+"|'(?:[^'\\\\\\n]|\\\\.)+')`, "gim"),
    replacement: '$1"[REDACTED_SECRET]"',
  },
  // 접두어 포함 환경변수/설정 키=값·키:값 (비따옴표)
  {
    re: new RegExp(`((?:^|[\\s,{(\\[\\\`·|/:])(?:${SECRET_KEY_CORE})\\s*[:=]\\s*)(?!\\[REDACTED)([^\\s"',;}\\])\\\`]+)`, "gim"),
    replacement: "$1[REDACTED_SECRET]",
  },
  // 한국어 비밀번호·패스워드·시크릿 키:값
  {
    re: /(비밀번호|패스워드|암호|시크릿|비밀키)(\s*[:=]\s*)(?:"(?:[^"\\\n]|\\.)+"|'(?:[^'\\\n]|\\.)+')/g,
    replacement: '$1$2"[REDACTED_SECRET]"',
  },
  {
    re: /(비밀번호|패스워드|암호|시크릿|비밀키)(\s*[:=]\s*)(?!\[REDACTED)([^\s"',;}\])`]+)/g,
    replacement: "$1$2[REDACTED_SECRET]",
  },
  // 계좌번호 (하이픈 유무 10~14자리)
  { re: /\b\d{8}-\d{2}\b/g, replacement: "[REDACTED_ACCOUNT]" },
  { re: /\b\d{3,4}-\d{2,4}-\d{4,6}\b/g, replacement: "[REDACTED_ACCOUNT]" },
  {
    re: /((?:계좌(?:번호)?|입금\s*계좌|출금\s*계좌|증권\s*계좌|은행\s*계좌|account(?:\s*(?:no|num|number|id))?|acct|CANO)\s*[:=#]?\s*["']?)(\d{10,14})\b/gi,
    replacement: "$1[REDACTED_ACCOUNT]",
  },
  { re: /\b(\d{10,14})(\s*계좌)/g, replacement: "[REDACTED_ACCOUNT]$2" },
];

/** 고위험 비밀 의심 행 (마스킹 대신 라벨링 큐 내보내기에서 제외) */
const HIGH_RISK_SECRET_EXCLUDE_RE =
  /(?:-----\s*)?(?:BEGIN|END)\s+[A-Z0-9 _-]{0,40}PRIVATE\s+KEY(?:\s*-----)?|(?:\b[A-Z0-9_]*PRIVATE[_-]?KEY\s*[:=])/i;

/**
 * PEM 개인키 등 고위험 비밀이 의심되는 행인지 판정한다.
 * @param {string} text
 * @returns {boolean}
 */
function isHighRiskSecretRow(text) {
  return HIGH_RISK_SECRET_EXCLUDE_RE.test(String(text ?? ""));
}

/**
 * 알려진 시크릿·토큰·계좌번호·URL query·URI userinfo·JWT·PEM 패턴을 마스킹한다.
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

  let excludedRestrictedLayerCount = 0;
  let excludedHashMismatchCount = 0;
  let excludedSecretRowCount = 0;
  let redactedRowCount = 0;

  /** @type {Array<{ kind: "finding" | "normal", sortKey: string, layer: string, path: string, line: number, endLine: number, fileSha256: string, lineSha256: string, candidate: { ruleId: string, classification: string } | null }>} */
  const findingCandidates = [];
  const findingSourceKeys = new Set();

  for (const f of report.findings || []) {
    if (!EXPORTABLE_LABEL_LAYERS.has(f.layer)) {
      excludedRestrictedLayerCount += 1;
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
      excludedRestrictedLayerCount += 1;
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
    if (
      typeof item.path !== "string" ||
      !SHA256_RE.test(String(item.fileSha256 || "")) ||
      !SHA256_RE.test(String(item.lineSha256 || ""))
    ) {
      excludedHashMismatchCount += 1;
      continue;
    }

    // 파일을 열기 전에 정규화된 실제 경로에서 레이어를 독립 재산정해 허용 레이어·보고서 layer와 모두 대조
    const absPath = resolveDisplayPathSafe(item.path, homeDir, repoRoot);
    if (!absPath) {
      excludedRestrictedLayerCount += 1;
      continue;
    }
    const derivedLayer = deriveExportableLayerFromRealPath(absPath, homeReal, repoReal);
    if (!derivedLayer || !EXPORTABLE_LABEL_LAYERS.has(derivedLayer) || derivedLayer !== item.layer) {
      excludedRestrictedLayerCount += 1;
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
      excludedHashMismatchCount += 1;
      continue;
    }

    const unitRaw = extractUnitRawText(cached.rawText, item.line, item.endLine);
    if (unitRaw === null || sha256Hex(unitRaw) !== item.lineSha256) {
      excludedHashMismatchCount += 1;
      continue;
    }

    // 고위험 비밀 의심 행(`PRIVATE KEY` 등)은 마스킹 대신 내보내기에서 제외
    if (isHighRiskSecretRow(unitRaw)) {
      excludedSecretRowCount += 1;
      continue;
    }

    const { text: safeText, redacted } = redactSensitiveText(unitRaw);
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
    redactedRowCount,
  };
}

// ============================================================================
// 일일 precheck 게이트 (`evaluateGate`) 및 알림 기록 (`markNotified`)
// ============================================================================

/**
 * `notified.json` 상태 파일을 읽기 전용으로 로드한다. 파일이 없으면 빈 맵을 반환한다.
 * - 원시 입력 경로의 `..` 세그먼트를 `path.resolve` 전에 거부하고 파일명을 `notified.json`으로 고정한다.
 * - 기존 파일은 `context-hygiene-notified/1` 스키마와 엔트리 구조를 엄격 검증한다.
 * @param {string} rawNotifiedPath
 * @param {string} homeDir
 * @returns {{ ok: true, entries: Record<string, { notifiedAt: string, scanId: string }> } | { ok: false, reason: string }}
 */
function readNotifiedState(rawNotifiedPath, homeDir) {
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

  let text;
  try {
    text = readRegularFileNoFollow(targetPath).buffer.toString("utf8");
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
 * - 파일당 1MB, 전체 10MB, 5초 한도를 초과하거나 오류가 발생하면 `exitCode: 0`(Fail-Open: 에이전트 실행)을 반환한다.
 * - 스캔이 정상 완료(`ok: true, complete: true`)되고 새 `critical`이 없을 때만 `exitCode: 1`(건너뜀)을 반환한다.
 *
 * @param {{
 *   asOf: string,
 *   homeDir?: string,
 *   repoRoot?: string,
 *   policyPath?: string,
 *   policy?: any,
 *   notifiedPath?: string,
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

    const notifiedState = readNotifiedState(rawNotifiedPath, homeDir);
    if (!notifiedState.ok) {
      return {
        schema: GATE_SCHEMA,
        shouldRun: true,
        exitCode: 0,
        reason: `NOTIFIED_STATE_ERROR:${notifiedState.reason}`,
        asOf: parsedAsOf.iso,
        scanId: null,
        totalCriticalCount: 0,
        newCriticalCount: 0,
        newCriticalFingerprints: [],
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
      };
    }

    const collected = collectSources({
      homeDir,
      repoRoot,
      layers: ["docs"],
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
      };
    }

    const criticalFps = report.findings
      .filter((f) => f.severity === "critical")
      .map((f) => f.fingerprint)
      .sort(cmpStr);
    const newCriticalFps = criticalFps.filter((fp) => !(fp in notifiedState.entries));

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
    "                         [--since-days 14] [--format json|md] [--out <file>] [--compact]",
    "  propose                --report <report.json> --out-dir <dir> [--policy <json>] [--home <dir>] [--repo-root <dir>] [--compact]",
    "  export-labeling-queue  --report <report.json> --out <jsonl> [--home <dir>] [--repo-root <dir>] [--max 200] [--compact]",
    "  gate                   --as-of <ISO8601+TZ> [--home <dir>] [--repo-root <dir>] [--policy <json>] [--notified <notified.json>] [--compact]",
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
      let layersArg = "docs,native,claude-mem";
      let claudeMemDb;
      let itemsJsonPath = null;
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
        } else if (a === "--layers") {
          layersArg = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--claude-mem-db") {
          claudeMemDb = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--items-json") {
          itemsJsonPath = requireFlagValue(rest, i, a);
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
        policy,
      });

      const scanned = scanDocuments({
        documents: collected.documents,
        historyByBotDir: collected.historyByBotDir,
        policy,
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
          outPath: finalOutPath,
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
          };
          writeOut(`${JSON.stringify(failOpen, null, compact ? 0 : 2)}\n`);
          return 0;
        }
      }

      const gateRes = evaluateGate({ asOf, homeDir, repoRoot, policyPath, notifiedPath });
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
      process.exit(code);
    })
    .catch((err) => {
      const code = err && typeof err === "object" && "code" in err ? String(err.code) : "UNHANDLED_ERROR";
      process.stderr.write(`${JSON.stringify({ ok: false, code, error: "예기치 않은 오류가 발생했습니다." })}\n`);
      process.exit(2);
    });
}
