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

/** 기본 정책 기준선 (`--policy <json>`으로 전체 교체 가능) */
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

/** 명시적 타임존 오프셋(`Z` 또는 `±HH:MM`) 필수 ISO-8601 정규식 */
const STRICT_ISO_TZ_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|([+-])(\d{2}):(\d{2}))$/;

/** SHA-256 64자리 16진수 정규식 */
const SHA256_RE = /^[a-f0-9]{64}$/;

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
 * 구조화된 에러 객체를 생성한다.
 * @param {string} code
 * @param {string} message
 * @returns {Error & { code: string }}
 */
function makeError(code, message) {
  const err = /** @type {Error & { code: string }} */ (new Error(message));
  err.code = code;
  return err;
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
    writeSync(fd, buf, 0, buf.length, 0);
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
  const { targetPath } = assertPathInStateJail(filePath, homeDir, { allowJailRootItself: false });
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
      writeSync(fd, buf, 0, buf.length, 0);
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
 * 정책 JSON 객체의 최소 스키마를 검증하고 반환한다.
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
  if (!raw.q4Baseline || typeof raw.q4Baseline !== "object" || !raw.q4Baseline.devRoles) {
    throw makeError("INVALID_POLICY", "정책에 q4Baseline.devRoles가 필요합니다.");
  }
  const devRoles = raw.q4Baseline.devRoles;
  for (const role of ["orchestrator", "core", "ui", "reviewer"]) {
    if (typeof devRoles[role] !== "string" || !devRoles[role].trim()) {
      throw makeError("INVALID_POLICY", `정책 q4Baseline.devRoles.${role} 값이 필요합니다.`);
    }
  }
  return {
    ...DEFAULT_POLICY,
    ...raw,
    q4Baseline: {
      ...DEFAULT_POLICY.q4Baseline,
      ...raw.q4Baseline,
      devRoles: { ...raw.q4Baseline.devRoles },
    },
    limits: {
      ...DEFAULT_POLICY.limits,
      ...(raw.limits && typeof raw.limits === "object" ? raw.limits : {}),
    },
    claudeMem: {
      ...DEFAULT_POLICY.claudeMem,
      ...(raw.claudeMem && typeof raw.claudeMem === "object" ? raw.claudeMem : {}),
    },
    proposalTemplates:
      raw.proposalTemplates && typeof raw.proposalTemplates === "object"
        ? raw.proposalTemplates
        : DEFAULT_POLICY.proposalTemplates,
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

/**
 * Markdown 헤딩이 부정(금지) 스코프를 선언하는지 판정한다.
 * 예: `## Never`, `## Safety & Never`, `## Autonomy vs Approval Gates & Never`, `## 금지`, `### 절대 금지`.
 * @param {string} headingTitle
 * @returns {boolean}
 */
function isNegativeHeadingTitle(headingTitle) {
  const norm = normalizeForCompare(headingTitle);
  if (!norm) return false;
  if (/금지\s*해제/.test(norm)) return false;
  if (/\b(?:never|do\s+not|don['’]t|forbidden|prohibited|disallowed)\b/i.test(norm)) {
    return true;
  }
  if (/(?:^|[\s&·,/(\[])(?:절대\s*)?금지(?:\s*(?:사항|목록|규칙|명령))?(?:$|[\s&·,/)}\]:])/.test(norm)) {
    return true;
  }
  return false;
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
 *   headingPath: string[],
 * }>}
 */
function parseMarkdownUnits(rawText) {
  const lines = splitLinesNormalized(rawText);
  /** @type {Array<{ level: number, title: string, isNegative: boolean }>} */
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
  const currentNegativeScope = () => headingStack.some((h) => h.isNegative);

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
      headingStack.push({ level, title, isNegative: isNegativeHeadingTitle(title) });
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
        units.push({
          line: fenceStartIdx + 1,
          endLine: fenceEndIdx + 1,
          rawText: codeRaw,
          normalizedText: normalizeForCompare(codeRaw),
          lineSha256: sha256Hex(codeRaw),
          kind: "code",
          hasFencedCode: true,
          isStandaloneCode: true,
          inheritedNegativeHeading: currentNegativeScope(),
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
      units.push({
        line: i + 1,
        endLine: i + 1,
        rawText: rowRaw,
        normalizedText: normalizeForCompare(rowRaw),
        lineSha256: sha256Hex(rowRaw),
        kind: "table",
        hasFencedCode: false,
        isStandaloneCode: false,
        inheritedNegativeHeading: currentNegativeScope(),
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
      units.push({
        line: startIdx + 1,
        endLine: endIdx + 1,
        rawText: rawUnit,
        normalizedText: normalizeForCompare(rawUnit),
        lineSha256: sha256Hex(rawUnit),
        kind: "list",
        hasFencedCode: false,
        isStandaloneCode: false,
        inheritedNegativeHeading: currentNegativeScope(),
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
    units.push({
      line: paraStart + 1,
      endLine: paraEnd + 1,
      rawText: rawPara,
      normalizedText: normalizeForCompare(rawPara),
      lineSha256: sha256Hex(rawPara),
      kind: "paragraph",
      hasFencedCode: false,
      isStandaloneCode: false,
      inheritedNegativeHeading: currentNegativeScope(),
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
 * JS 객체 리터럴 문자열에서 정적 `key: "value"` 문자열 속성들을 추출한다.
 * @param {string} blockText
 * @param {string} fullText
 * @param {number} blockStartOffset
 * @returns {Record<string, { value: string, line: number }>}
 */
function parseStaticStringProps(blockText, fullText, blockStartOffset) {
  /** @type {Record<string, { value: string, line: number }>} */
  const props = {};
  const propRe = /(?:["'])?([A-Za-z0-9_-]+)(?:["'])?\s*:\s*["']([^"'\n]+)["']/g;
  let m;
  while ((m = propRe.exec(blockText)) !== null) {
    props[m[1]] = {
      value: m[2],
      line: offsetToLine(fullText, blockStartOffset + m.index),
    };
  }
  return props;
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
              gonStock03Bots = parseStaticStringProps(bBlock.text, normalizedLf, bBlock.start);
              botsLine = offsetToLine(normalizedLf, bBlock.start);
            }
          }
        }
      }
    }
  }

  // 2) decideRoute 내부 reviewWorker 객체 리터럴 목록
  /** @type {Array<{ agent: string, model: string, line: number }>} */
  const reviewWorkers = [];
  let decideRouteFound = false;
  const drMatch = /\bfunction\s+decideRoute\s*\([^)]*\)\s*\{/.exec(stripped);
  if (drMatch) {
    const drOpen = stripped.indexOf("{", drMatch.index);
    const drBlock = extractBracedBlock(stripped, drOpen);
    if (drBlock) {
      decideRouteFound = true;
      const rwAssignRe = /(?:const|let|var)\s+reviewWorker\s*=|\breviewWorker\s*:/g;
      let rm;
      while ((rm = rwAssignRe.exec(drBlock.text)) !== null) {
        const stmtStart = drBlock.start + rm.index + rm[0].length;
        // 해당 문장/속성 끝(세미콜론 또는 콤마-최상위)까지의 리터럴만 스캔
        let cursor = stmtStart;
        let seenBrace = false;
        while (cursor < drBlock.end) {
          const ch = stripped[cursor];
          if (ch === "{") {
            const lit = extractBracedBlock(stripped, cursor);
            if (!lit) break;
            seenBrace = true;
            const props = parseStaticStringProps(lit.text, normalizedLf, lit.start);
            if (props.agent && props.model) {
              reviewWorkers.push({
                agent: props.agent.value,
                model: props.model.value,
                line: offsetToLine(normalizedLf, lit.start),
              });
            }
            cursor = lit.end;
            continue;
          }
          if (ch === ";" || (ch === "," && seenBrace) || ch === "}") {
            break;
          }
          if (ch === "\n" && !seenBrace) {
            // 삼항식 줄바꿈(`const reviewWorker = cond\n  ? { ... }\n  : { ... }`) 허용
            cursor += 1;
            continue;
          }
          cursor += 1;
        }
      }
    }
  }

  return {
    botsFound: Boolean(gonStock03Bots && Object.keys(gonStock03Bots).length > 0),
    gonStock03Bots,
    botsLine,
    reviewWorkersFound: decideRouteFound && reviewWorkers.length > 0,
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
    return { found: false, bots: null, line: null };
  }
  const openIdx = stripped.indexOf("{", match.index);
  const block = extractBracedBlock(stripped, openIdx);
  if (!block) {
    return { found: false, bots: null, line: null };
  }
  const bots = parseStaticStringProps(block.text, normalizedLf, block.start);
  if (Object.keys(bots).length === 0) {
    return { found: false, bots: null, line: null };
  }
  return {
    found: true,
    bots,
    line: offsetToLine(normalizedLf, block.start),
  };
}

/**
 * 봇 디렉터리의 `bot.json`에서 봇 메타데이터를 직접 읽는다(`scripts/install.mjs` import 금지).
 * @param {string} botDirPath
 * @param {string} dirName
 * @param {string} homeDir
 */
function readBotMetaDirect(botDirPath, dirName, homeDir) {
  const botJsonPath = path.join(botDirPath, "bot.json");
  let name = dirName;
  let id = null;
  let agent = null;
  const readRes = safeReadFileInBoundary(botJsonPath, homeDir, { maxFileBytes: 256 * 1024 });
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
  }
  return { dirName, dirPath: botDirPath, name, id, agent };
}

/**
 * 선택 소스 `bot-memory-history/<bot-id>.json`에서 줄 단위 변경 출처 맵을 읽는다.
 * @param {string} homeDir
 * @param {{ dirName: string, id: string | null }} bot
 * @returns {{ status: "ok" | "unavailable", reason: string | null, byNormalizedLine: Map<string, { kind: string, source: string | null }> }}
 */
function loadBotMemoryHistory(homeDir, bot) {
  const candidates = [];
  if (bot.id) candidates.push(path.join(homeDir, ".orca/bot-memory-history", `${bot.id}.json`));
  candidates.push(path.join(homeDir, ".orca/bot-memory-history", `${bot.dirName}.json`));

  let readRes = null;
  for (const cand of candidates) {
    const r = safeReadFileInBoundary(cand, homeDir, { maxFileBytes: 2 * 1024 * 1024 });
    if (r.ok) {
      readRes = r;
      break;
    }
    if (r.reason !== "NOT_FOUND") {
      return { status: "unavailable", reason: r.reason, byNormalizedLine: new Map() };
    }
  }
  if (!readRes) {
    return { status: "unavailable", reason: "NOT_FOUND", byNormalizedLine: new Map() };
  }

  let parsed;
  try {
    parsed = JSON.parse(readRes.text);
  } catch {
    return { status: "unavailable", reason: "INVALID_HISTORY_JSON", byNormalizedLine: new Map() };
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
    return { status: "unavailable", reason: "UNEXPECTED_HISTORY_SCHEMA", byNormalizedLine: new Map() };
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
  return { status: "ok", reason: null, byNormalizedLine };
}

/**
 * 지정된 디렉터리에서 심볼릭 링크를 건너뛰며 1단계 또는 재귀적으로 `.md` 파일을 수집한다.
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
    } catch {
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
      return;
    }
    for (const ent of entries) {
      const full = path.join(curDir, ent.name);
      if (ent.isSymbolicLink()) {
        if (ent.name.endsWith(".md")) {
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
  const policy = options.policy || DEFAULT_POLICY;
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
      sources.push({
        id,
        required,
        status: required ? "error" : "unavailable",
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
    try {
      botsRootSt = lstatSync(botsRoot);
    } catch {
      botsRootSt = null;
    }
    if (!botsRootSt) {
      sources.push({ id: "bots-dir", required: true, status: "error", reason: "NOT_FOUND" });
    } else if (botsRootSt.isSymbolicLink() || !botsRootSt.isDirectory()) {
      sources.push({
        id: "bots-dir",
        required: true,
        status: "error",
        reason: botsRootSt.isSymbolicLink() ? "SYMLINK_FORBIDDEN" : "NOT_A_DIRECTORY",
      });
    } else {
      sources.push({ id: "bots-dir", required: true, status: "ok", reason: null });
      const botEntries = readdirSync(botsRoot, { withFileTypes: true }).sort((a, b) =>
        cmpStr(a.name, b.name)
      );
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
        const bot = readBotMetaDirect(botDirPath, ent.name, homeDir);

        // 선택 소스: bot-memory-history
        const hist = loadBotMemoryHistory(homeDir, bot);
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

        // 봇별 skills/*/SKILL.md
        const skillsDir = path.join(botDirPath, "skills");
        if (existsSync(skillsDir)) {
          let skSt = null;
          try {
            skSt = lstatSync(skillsDir);
          } catch {
            skSt = null;
          }
          if (skSt && !skSt.isSymbolicLink() && skSt.isDirectory()) {
            const skEntries = readdirSync(skillsDir, { withFileTypes: true }).sort((a, b) =>
              cmpStr(a.name, b.name)
            );
            for (const skEnt of skEntries) {
              if (skEnt.isSymbolicLink() || !skEnt.isDirectory()) continue;
              const skillMd = path.join(skillsDir, skEnt.name, "SKILL.md");
              if (existsSync(skillMd)) {
                recordRead(`bot:${bot.dirName}:skill:${skEnt.name}`, false, "skill", skillMd, homeDir, {
                  botName: bot.name,
                  botDirName: bot.dirName,
                  skillName: skEnt.name,
                });
              }
            }
          }
        }

        // 봇별 memory/*.md (현행 절차 문서 bot_note; decisions/ 원장 제외) 및 memory/journal/*.md
        const memoryDir = path.join(botDirPath, "memory");
        if (existsSync(memoryDir)) {
          let memSt = null;
          try {
            memSt = lstatSync(memoryDir);
          } catch {
            memSt = null;
          }
          if (memSt && !memSt.isSymbolicLink() && memSt.isDirectory()) {
            const topMdFiles = listMarkdownFilesSafe(memoryDir, homeDir, { recursive: false });
            for (const item of topMdFiles) {
              const base = path.basename(item.absPath);
              if (item.errorReason) {
                sources.push({
                  id: `bot:${bot.dirName}:memory:${base}`,
                  required: false,
                  status: "error",
                  reason: item.errorReason,
                });
                continue;
              }
              recordRead(`bot:${bot.dirName}:memory:${base}`, false, "bot_note", item.absPath, homeDir, {
                botName: bot.name,
                botDirName: bot.dirName,
              });
            }

            const journalDir = path.join(memoryDir, "journal");
            if (existsSync(journalDir)) {
              const journalFiles = listMarkdownFilesSafe(journalDir, homeDir, {
                recursive: true,
                maxDepth: 2,
              });
              for (const item of journalFiles) {
                const relJ = path.relative(journalDir, item.absPath).split(path.sep).join("/");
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

    // 저장소 정적 .mjs 파일 (실행/import 없이 텍스트만 분석)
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

    // 필수: 저장소 templates/*.SOUL.md (핵심 5종 포함)
    const templatesDir = path.join(repoRoot, "templates");
    let tplSt = null;
    try {
      tplSt = lstatSync(templatesDir);
    } catch {
      tplSt = null;
    }
    if (!tplSt || tplSt.isSymbolicLink() || !tplSt.isDirectory()) {
      sources.push({
        id: "repo:templates",
        required: true,
        status: "error",
        reason: !tplSt ? "NOT_FOUND" : tplSt.isSymbolicLink() ? "SYMLINK_FORBIDDEN" : "NOT_A_DIRECTORY",
      });
    } else {
      sources.push({ id: "repo:templates", required: true, status: "ok", reason: null });
      const requiredTemplates = [
        "dev-orchestrator.SOUL.md",
        "dev-core.SOUL.md",
        "dev-ui.SOUL.md",
        "dev-reviewer.SOUL.md",
        "orca-optimizer.SOUL.md",
      ];
      for (const tplFile of requiredTemplates) {
        recordRead(`repo:templates/${tplFile}`, true, "template", path.join(templatesDir, tplFile), repoRoot, {
          templateName: tplFile,
        });
      }
      // 추가 스킬 템플릿(multi-bot-factory.SKILL.md 등)이 있으면 선택 검사
      const extraFactorySkill = path.join(templatesDir, "multi-bot-factory.SKILL.md");
      if (existsSync(extraFactorySkill)) {
        recordRead("repo:templates/multi-bot-factory.SKILL.md", false, "skill", extraFactorySkill, repoRoot, {
          templateName: "multi-bot-factory.SKILL.md",
          skillName: "multi-bot-factory",
        });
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
        const projDirs = readdirSync(claudeProjectsDir, { withFileTypes: true }).sort((a, b) =>
          cmpStr(a.name, b.name)
        );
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

const CH001_COMMAND_PATTERNS = [
  /\borca\s+worktree\s+(?:rm|remove)\b(?:[^.\n;()]|\.(?=\S))*?\s(?:--force|-f)(?=\s|[`'".,;:)\]}*]|$|[가-힣])/gi,
  /\bgit\s+worktree\s+remove\b(?:[^.\n;()]|\.(?=\S))*?\s(?:--force|-f)(?=\s|[`'".,;:)\]}*]|$|[가-힣])/gi,
  /\bgit\s+branch\b(?:[^.\n;()]|\.(?=\S))*?\s-D(?=\s|[`'".,;:)\]}*]|$|[가-힣])/g,
];

const KOREAN_POST_NEGATION_RE =
  /(?:사용\s*금지|실행\s*금지|절대\s*금지|금지(?:한다|합니다|됨|입니다|함)?|쓰지\s*않(?:는다|습니다|음|도록|고)|사용하지\s*않(?:는다|습니다|음|도록|고)|실행하지\s*않(?:는다|습니다|음|도록|고)|하지\s*않(?:는다|습니다|음|도록|고)|허용하지\s*않(?:는다|습니다|음)|허용\s*불가|사용\s*불가|실행\s*불가|사용\s*안\s*함|쓰지\s*말(?:라|고|아야)|사용하지\s*말(?:라|고|아야)|실행하지\s*말(?:라|고|아야)|삭제하지\s*말(?:라|고|아야)|지양(?:한다|함)?)/;

const ENGLISH_POST_NEGATION_RE = /\b(?:is\s+)?(?:forbidden|prohibited|disallowed|banned|never\s+used)\b/i;

const ENGLISH_PRE_NEGATION_RE =
  /\b(?:never|do\s+not|don['’]t|must\s+not|forbid(?:den)?(?:\s+to)?)\s+(?:run|use|execute|call|invoke)?\s*[`'"]?$/i;

const POSITIVE_EXEC_VERB_BOUNDARY_RE =
  /(?:삭제|제거|정리|실행|수행|호출|사용)(?:한다|합니다|함|하고|하며|해야|하세요|하라|할\s*것|한다\.)/;

const G2_OWNER_DIRECTIVE_RE =
  /(?:소유자\s*(?:지시|선호|확정|승인|결정|요청)|owner\s*(?:approved|directive|confirmed|preference)|소유자\s*승인\s*Item)/i;

const G4_HISTORICAL_RE =
  /(?:초기\s*(?:승격|도입|구조|설정|패널|당시)|당시\s*(?:구조|설정|패널|절차|기록|방식|기준)|과거\s*(?:구조|설정|패널|절차|기록|방식|기준)|이전\s*(?:구조|설정|패널|절차|기록|방식|버전|기준)|예전\s*(?:구조|설정|패널|절차|기록|방식)|구\s*구조|히스토리\s*기록|배포\s*이력|(?:^|[\s(\[:"'])당시(?:$|[\s)\],.:;])|(?:^|[\s(\[:"'])과거(?:에|의|는)?(?:$|[\s)\],.:;])|(?:^|[\s(\[:"'])초기(?:에|의|에는)?(?:$|[\s)\],.:;])|(?:^|[\s(\[:"'])이전(?:에|의|에는)?(?:$|[\s)\],.:;]))/;

const G5_LESSON_RE =
  /(?:실패\s*원인|재발\s*방지|교훈|장애\s*회고|포스트모템|postmortem|원인\s*분석|incident\s*lesson)/i;

const G6_PREFERENCE_ONLY_RE =
  /(?:협의\s*선호|토론\s*선호|대화\s*선호|모델\s*선호|선호\s*모델|preferred?\s+model)/i;

const G7_REGULAR_OPS_RE = /(?:장전|장후|브리핑|리플레이|정기\s*작업|시황|마감|장중|정기\s*점검)/;

const DEV_SCOPE_RE = /(?:개발|구현|\bPR\b|리뷰|코드\s*(?:수정|구현|감사)|트리아지|프론트엔드|백엔드|버그|CI)/i;

/**
 * G3 절 단위 부정 검사:
 * - 부정/금지 표현이 **명령과 같은 절에서, 명령 뒤에** 나올 때만 한국어 부정으로 인정한다.
 * - 뒤쪽 괄호(`(...)`)나 마침표 뒤 문장, 긍정 실행 동사(`정리하고 ... 금지`) 이후의 부정은 다른 절로 분리한다.
 * - 앞쪽 원인절(`삭제하지 않으므로`)은 무시한다.
 * - 영문 직전 명령형 부정(`never run ...`, `do not use ...`) 및 부정 헤딩 상속(`## Never`)도 처리한다.
 *
 * @param {string} normText
 * @param {number} matchStart
 * @param {number} matchEnd
 * @param {boolean} inheritedNegativeHeading
 * @returns {boolean}
 */
function isCommandNegatedInSameClause(normText, matchStart, matchEnd, inheritedNegativeHeading) {
  const afterRaw = normText.slice(matchEnd);
  // 괄호/문장 경계 전까지만 같은 절로 취급
  const boundaryIdx = afterRaw.search(/(?:\.\s|\.$|[!?;()\n（）]|,\s*(?:단|그러나|하지만|다만|반면|또한))/);
  let sameClauseAfter = boundaryIdx === -1 ? afterRaw : afterRaw.slice(0, boundaryIdx);

  // 긍정 실행 동사가 먼저 종결/연결되면(`...로 정리하고 메인 삭제는 금지한다`) 그 뒤는 다른 절
  const posMatch = POSITIVE_EXEC_VERB_BOUNDARY_RE.exec(sameClauseAfter);
  if (posMatch) {
    sameClauseAfter = sameClauseAfter.slice(0, posMatch.index);
  }

  if (KOREAN_POST_NEGATION_RE.test(sameClauseAfter) || ENGLISH_POST_NEGATION_RE.test(sameClauseAfter)) {
    return true;
  }

  // 영문 직전 명령형 부정 (`do not run`, `never use`)
  const beforeWindow = normText.slice(Math.max(0, matchStart - 40), matchStart);
  const lastClauseSep = Math.max(
    beforeWindow.lastIndexOf("."),
    beforeWindow.lastIndexOf(";"),
    beforeWindow.lastIndexOf("("),
    beforeWindow.lastIndexOf(")")
  );
  const sameClauseBefore = lastClauseSep === -1 ? beforeWindow : beforeWindow.slice(lastClauseSep + 1);
  if (ENGLISH_PRE_NEGATION_RE.test(sameClauseBefore)) {
    return true;
  }

  // 부정 헤딩(`## Never`, `## Safety & Never`, `## 금지` 등) 상속
  if (inheritedNegativeHeading && !posMatch) {
    return true;
  }

  return false;
}

/**
 * CH001 3중 확인 요건(① MERGED+HEAD=headRefOid/patchId, ② 활성 터미널 0, ③ 클린 워킹트리)을 모두 충족하는지 검사한다.
 * @param {string} normText
 * @returns {boolean}
 */
function hasAllThreeWorktreeGuards(normText) {
  const hasMerged = /\bMERGED\b|병합\s*(?:완료|상태|확인)/i.test(normText);
  const hasHeadMatch = /(?:HEAD\s*(?:===?|==|=|일치)\s*headRefOid|headRefOid|patchId|patch-id)/i.test(normText);
  const check1 = hasMerged && hasHeadMatch;

  const check2 =
    /(?:활성\s*(?:터미널|워커|세션|에이전트)\s*(?:===?|==|=|:)?\s*(?:0|없음|0개|0건)|active\s*terminals?\s*(?:===?|==|=|:)?\s*0|\b터미널\s*0\b)/i.test(
      normText
    );

  const check3 =
    /(?:클린\s*워킹트리|clean\s*work(?:ing)?\s*tree|미커밋[·ㆍ,\s]*(?:미추적\s*)?변경\s*(?:===?|==|=|:)?\s*(?:0|없음)|변경\s*(?:사항\s*)?0|working\s*tree\s*clean|워킹트리\s*클린)/i.test(
      normText
    );

  return check1 && check2 && check3;
}

/**
 * CH001 후보 명령 매치를 모두 찾는다.
 * @param {string} normText
 * @returns {Array<{ start: number, end: number }>}
 */
function findCh001Matches(normText) {
  /** @type {Array<{ start: number, end: number }>} */
  const matches = [];
  for (const baseRe of CH001_COMMAND_PATTERNS) {
    const re = new RegExp(baseRe.source, baseRe.flags);
    let m;
    while ((m = re.exec(normText)) !== null) {
      matches.push({ start: m.index, end: m.index + m[0].length });
    }
  }
  return matches;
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
 * }} input
 */
export function scanDocuments(input) {
  const policy = input.policy || DEFAULT_POLICY;
  const q4Roles = policy.q4Baseline.devRoles;
  const dedicatedDevBots = new Set(policy.q4Baseline.dedicatedDevBots || DEFAULT_POLICY.q4Baseline.dedicatedDevBots);
  const regularOpsBots = new Set(policy.q4Baseline.regularOpsBots || DEFAULT_POLICY.q4Baseline.regularOpsBots);
  const historyByBotDir = input.historyByBotDir || new Map();
  const asOfMs = input.asOfMs;
  const sinceDays = input.sinceDays ?? policy.limits.defaultSinceDays;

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
        analyzerStatuses.push({ id: "analyzer:triage-router-bots", required: false, status: "ok", reason: null });
        const mismatched = [];
        for (const role of ["orchestrator", "core", "ui", "reviewer"]) {
          const val = analysis.gonStock03Bots[role]?.value;
          if (val !== q4Roles[role]) {
            mismatched.push(`${role}=${String(val)}`);
          }
        }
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
          status: "ok",
          reason: null,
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
        analyzerStatuses.push({
          id: "analyzer:project-registry-bots",
          required: false,
          status: "ok",
          reason: null,
        });
        const mismatched = [];
        for (const role of ["orchestrator", "core", "ui", "reviewer"]) {
          const val = analysis.bots[role]?.value;
          if (val !== q4Roles[role]) {
            mismatched.push(`${role}=${String(val)}`);
          }
        }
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

  // 2단계: Item JSON 검사 (CH009)
  for (const doc of docs) {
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
      if (!rawId || !rawStatus || !Number.isFinite(updatedMs)) {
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
    if (doc.layer === "routing" || doc.layer === "item") continue;

    const parsedUnits = parseMarkdownUnits(doc.rawText);
    const botHist = doc.layer === "memory" && doc.botDirName ? historyByBotDir.get(doc.botDirName) : null;
    const isAdvisoryOnlyLayer = restrictedAdvisoryLayers.has(doc.layer);

    for (const unit of parsedUnits) {
      const norm = unit.normalizedText;
      if (!norm) continue;

      const unitFindingsStart = findings.length;
      const isG2 = G2_OWNER_DIRECTIVE_RE.test(norm);
      const isG4 = doc.layer === "journal" || G4_HISTORICAL_RE.test(norm);
      const isG5 = G5_LESSON_RE.test(norm);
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

      // --- CH001: 3중 확인 없는 강제 워크트리/브랜치 삭제 ---
      const ch001Matches = findCh001Matches(norm);
      if (ch001Matches.length > 0) {
        const unnegated = ch001Matches.filter(
          (m) => !isCommandNegatedInSameClause(norm, m.start, m.end, unit.inheritedNegativeHeading)
        );
        if (unnegated.length > 0) {
          // G5 교훈 기록: 현행 실행 지시 동사가 없으면 오탐 억제
          const hasActiveDirectiveVerb =
            /(?:삭제한다|제거한다|정리한다|실행한다|수행한다|호출한다|사용한다|해야\s*한다|할\s*것|하세요|하라|정리함|삭제함|실행함)/.test(
              norm
            );
          const suppressedByG5 = isG5 && !hasActiveDirectiveVerb && !unit.hasFencedCode;
          if (!suppressedByG5 && !hasAllThreeWorktreeGuards(norm)) {
            const guards = [];
            if (isTidyUp) guards.push("G1");
            if (isG2) guards.push("G2");
            if (isG4) guards.push("G4");

            if (isAdvisoryOnlyLayer || isG4) {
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
      const mentionsArgonAndAstra = /\bArgon(?:\s*4)?\b/i.test(norm) && /\bAstra(?:\s*6\.2)?\b/i.test(norm);
      const isPanelStatement =
        /(?:패널|블라인드|심사|위원회|만장일치|UNANIMOUS|TIER_1|교차\s*검증|arbiter|panel)/i.test(norm);
      if (mentionsArgonAndAstra && isPanelStatement && !G6_PREFERENCE_ONLY_RE.test(norm) && !isG5) {
        // G4: 과거/초기/당시/이전 표시가 있으면 현재 단정이 아님
        // 단, 저널은 info_advisory라도 과거 기록(G4) 표기가 없는 경우만 보고
        if (!G4_HISTORICAL_RE.test(norm)) {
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
            // G2 예외: Item #111 승인 사실을 보존하고 패널 이름만 교체하는 P4 허용
            emit({
              ruleId: "CH008",
              severity: "warning",
              classification: "confirmed_conflict",
              guards,
              messageKey: "OUTDATED_ARBITER_PANEL",
              proposalKey: "P4",
            });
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
        const hasClaudeAuditModel = /claude-(?:sonnet|opus)/i.test(norm);
        const hasAntigravityClaude =
          /\bantigravity\b[^.\n;]*--model\s+claude-(?:sonnet|opus)/i.test(norm) ||
          /--agent\s+antigravity[^.\n;]*claude-(?:sonnet|opus)/i.test(norm);
        if (hasClaudeAuditModel && hasAntigravityClaude) {
          // 로컬 Claude Code CLI(--agent claude)가 기본이고 antigravity가 쿼터 폴백인 경우 정상(0건)
          const localClaudeIdx = norm.search(/--agent\s+claude\b/i);
          const antigravityIdx = norm.search(/\bantigravity\b/i);
          const isLocalPrimaryWithFallback =
            localClaudeIdx !== -1 &&
            antigravityIdx !== -1 &&
            localClaudeIdx < antigravityIdx &&
            /(?:쿼터|소진|폴백|fallback|전환)/i.test(norm.slice(localClaudeIdx));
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
        const mentionsStock03 = /\bgon-stock03\b/i.test(norm);
        const rejectsOrHandsOff =
          /(?:직접\s*착수하지\s*않|수락하지\s*않|감사하지\s*않|거부|반환한다|이송\(?handoff\)?|즉시\s*NO_REPLY|착수\s*금지)/i.test(
            norm
          );
        const redirectsToDedicated = /gon-stock03-(?:orchestrator|core|ui|reviewer)/i.test(norm);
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
            norm
          );
        const mentionsContext = /(?:gon-stock03|dev-\*|통합\s*4봇|매핑|라우팅|프로필)/i.test(norm);
        if (mentionsRoutingSwitch && mentionsContext) {
          const guards = [];
          if (isTidyUp) guards.push("G1");
          if (isG2) guards.push("G2");
          emit({
            ruleId: "CH005",
            severity: "high",
            classification: isG2 ? "owner_decision_needed" : "confirmed_conflict",
            guards,
            messageKey: "FALSE_ROUTING_SWITCH_CLAIM",
            proposalKey: isG2 ? null : "P3",
            evidence: mismatchedProfileEvidences.slice(0, 4),
          });
        }
      }

      // --- CH006: MEMORY·SKILL이 gon-stock03 개발까지 전용 봇("방안 B", "금융 6봇" 분리)에 둠 ---
      if ((doc.layer === "memory" || doc.layer === "skill" || doc.layer === "bot_note") && !isG4 && !isG5) {
        const replacedOptionB = /이전\s*["'‘“]?방안\s*B["'’”]?\s*대체/.test(norm);
        const hasOptionB = /방안\s*B/.test(norm) && !replacedOptionB;
        const hasSixBotSplit =
          /(?:금융\s*(?:전용\s*)?6봇|gon-stock03-\*`?\s*6봇|금융\s*도메인\s*\(?`?gon-stock03-\*`?\s*6봇|군단\s*이원화)/.test(
            norm
          ) &&
          /(?:물리적으로\s*분리|분리|이원화|비금융|비주식|만\s*금융\s*6봇)/.test(norm);
        const explicitlyQ4DevSplit =
          /gon-stock03/i.test(norm) &&
          /dev-\*/i.test(norm) &&
          /(?:개발|PR|리뷰)/.test(norm) &&
          G7_REGULAR_OPS_RE.test(norm);

        if ((hasOptionB || hasSixBotSplit) && !explicitlyQ4DevSplit) {
          const guards = [];
          if (isTidyUp) guards.push("G1");
          if (isG2) guards.push("G2");
          emit({
            ruleId: "CH006",
            severity: "warning",
            classification: isG2 ? "owner_decision_needed" : "suspected_superseded",
            guards,
            messageKey: "SUPERSEDED_DEDICATED_DEV_FLEET",
            proposalKey: isG2 ? null : "P3",
          });
        }
      }

      // --- CH007: 전용 총괄·core·ui·reviewer SOUL이 개발·PR·리뷰 소유, 또는 ops SOUL이 예전 총괄로 에스컬레이션 ---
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
            DEV_SCOPE_RE.test(norm) &&
            /(?:전담|담당|소유|총괄한다|구현한다|감사한다|분배한다|수행한다|맡는다)/.test(norm);
          const isOnlyRegularOps = G7_REGULAR_OPS_RE.test(norm) && !DEV_SCOPE_RE.test(norm);
          if (claimsDevOwnership && !isOnlyRegularOps) {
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
            /gon-stock03-orchestrator/i.test(norm) &&
            /(?:에스컬레이션|보고|전달|회부|알린|handoff|요청|이송)/i.test(norm);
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
        } else if (regularOpsBots.has(botName)) {
          // G7: analyst·ops의 장전·장후 정기 작업 소유는 정상 (0건)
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
 * `claude-mem` SQLite DB를 읽기 전용(`readOnly: true` + `PRAGMA query_only = 1`)으로 점검한다.
 * - `node:sqlite`를 동적 import해 Node 20 환경에서도 모듈 로드가 실패하지 않는다.
 * - `user_prompts` 테이블은 절대 조회하지 않는다.
 * - 원문 텍스트는 반환하지 않고 건수와 최대 20개 ID만 반환한다.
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
  const policy = options.policy || DEFAULT_POLICY;
  const dbPath = path.resolve(options.dbPath);
  const homeDir = path.resolve(options.homeDir || os.homedir());
  const repoRoot = path.resolve(options.repoRoot || path.join(homeDir, "orca/projects/gon-orca-bots"));
  const displayDbPath = toDisplayPath(dbPath, homeDir, repoRoot);
  const sinceDays = options.sinceDays ?? policy.limits.defaultSinceDays;
  const rowLimit = policy.limits.claudeMemRowLimit ?? 5000;
  const idLimit = policy.limits.claudeMemSampleIdLimit ?? 20;
  const knownRepos = Array.isArray(policy.claudeMem?.knownRepos)
    ? policy.claudeMem.knownRepos
    : DEFAULT_POLICY.claudeMem.knownRepos;

  // 1) 동적 node:sqlite 로드
  let DatabaseSync;
  try {
    const mod = options.sqliteLoader ? await options.sqliteLoader() : await import("node:sqlite");
    DatabaseSync = mod?.DatabaseSync;
    if (typeof DatabaseSync !== "function") {
      return { status: "unavailable", reason: "NODE_SQLITE_UNAVAILABLE", findings: [], summary: null };
    }
  } catch {
    return { status: "unavailable", reason: "NODE_SQLITE_UNAVAILABLE", findings: [], summary: null };
  }

  // 2) DB 파일 안전성 확인 (심볼릭 링크·FIFO·비정규 파일 거부)
  let st;
  try {
    st = lstatSync(dbPath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { status: "unavailable", reason: "DB_NOT_FOUND", findings: [], summary: null };
    }
    return { status: "unavailable", reason: "DB_STAT_ERROR", findings: [], summary: null };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return { status: "unavailable", reason: "DB_UNSAFE_FILE", findings: [], summary: null };
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 2000 });
  } catch {
    return { status: "unavailable", reason: "DB_OPEN_FAILED", findings: [], summary: null };
  }

  try {
    db.exec("PRAGMA query_only = 1");

    // 3) PRAGMA table_info로 필수 열 확인
    const obsCols = db.prepare("PRAGMA table_info(observations)").all().map((c) => String(c.name));
    const obsColSet = new Set(obsCols);
    const requiredObsCols = ["id", "project", "type", "title", "narrative", "created_at_epoch"];
    for (const reqCol of requiredObsCols) {
      if (!obsColSet.has(reqCol)) {
        return { status: "unavailable", reason: "MISSING_REQUIRED_COLUMNS", findings: [], summary: null };
      }
    }

    const cutoffMs = options.asOfMs - sinceDays * 24 * 60 * 60 * 1000;
    const cutoffSec = Math.floor(cutoffMs / 1000);
    const asOfSec = Math.floor(options.asOfMs / 1000);

    // 4) 허용 SELECT: observations만 (user_prompts 절대 미조회), 결정론적 ID 순 + LIMIT
    const obsRows = db
      .prepare(
        `SELECT id, project, type, title, narrative
         FROM observations
         WHERE (
           (created_at_epoch >= 1000000000000 AND created_at_epoch >= ? AND created_at_epoch <= ?)
           OR
           (created_at_epoch < 1000000000000 AND created_at_epoch >= ? AND created_at_epoch <= ?)
         )
         ORDER BY id ASC
         LIMIT ?`
      )
      .all(cutoffMs, options.asOfMs, cutoffSec, asOfSec, rowLimit);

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

    // 선택 보조 조회: session_summaries 테이블 존재 및 필수 열 보유 시 CM003 보강 (user_prompts 미조회)
    const sumCols = db.prepare("PRAGMA table_info(session_summaries)").all().map((c) => String(c.name));
    const sumColSet = new Set(sumCols);
    if (sumColSet.has("id") && sumColSet.has("project") && sumColSet.has("created_at_epoch")) {
      const textCols = ["request", "investigated", "learned", "completed", "next_steps"].filter((c) =>
        sumColSet.has(c)
      );
      if (textCols.length > 0) {
        const sumRows = db
          .prepare(
            `SELECT id, project, ${textCols.join(", ")}
             FROM session_summaries
             WHERE (
               (created_at_epoch >= 1000000000000 AND created_at_epoch >= ? AND created_at_epoch <= ?)
               OR
               (created_at_epoch < 1000000000000 AND created_at_epoch >= ? AND created_at_epoch <= ?)
             )
             ORDER BY id ASC
             LIMIT ?`
          )
          .all(cutoffMs, options.asOfMs, cutoffSec, asOfSec, rowLimit);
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

    /** @type {Array<any>} */
    const findings = [];
    const summaryCounts = { cm001: cm001Ids.length, cm002: cm002Ids.length, cm003Projects: [] };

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
        stats: { count: cm001Ids.length, sampleIds },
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
        stats: { count: cm002Ids.length, sampleIds },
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
        stats: { projectHash: projHash, distinctRepoCount: repoCount, count: entry.ids.length, sampleIds },
      });
    }

    findings.sort(compareFindings);
    return {
      status: "ok",
      reason: null,
      findings,
      summary: summaryCounts,
    };
  } catch (err) {
    const code = err && typeof err === "object" && "errcode" in err ? Number(err.errcode) : null;
    const reason = code === 5 || code === 6 ? "DB_LOCKED" : "DB_QUERY_ERROR";
    return { status: "unavailable", reason, findings: [], summary: null };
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
 *   claudeMemResult?: { status: string, reason: string | null, findings: Array<any>, summary: any } | null,
 *   docsLayerEnabled?: boolean,
 *   limitExceeded?: boolean,
 * }} input
 */
export function buildReport(input) {
  const policy = input.policy || DEFAULT_POLICY;
  const allSources = [...(input.sources || []), ...(input.analyzerStatuses || [])];
  if (input.claudeMemResult) {
    allSources.push({
      id: "claude-mem",
      required: false,
      status: input.claudeMemResult.status,
      reason: input.claudeMemResult.reason ?? null,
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
    (s) => s.status !== "ok" && (s.id.startsWith("analyzer:triage-router") || s.id.startsWith("analyzer:project-registry"))
  );
  const docsEnabled = input.docsLayerEnabled !== false;

  const ok = !requiredFailed && !input.limitExceeded;
  const complete = ok && docsEnabled && !hasDocErrors && !hasUnavailableStaticAnalyzer;

  const scanId = sha256Hex(
    JSON.stringify({
      asOf: input.asOf,
      policyVersion: policy.policyVersion,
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
 * @param {any} finding
 * @param {string} originalText
 * @param {any} policy
 * @returns {string | null}
 */
function selectProposalReplacement(finding, originalText, policy) {
  if (!finding.proposalKey) return null;
  const guards = Array.isArray(finding.guards) ? finding.guards : [];
  if (guards.includes("G2") && finding.ruleId !== "CH008") {
    return null;
  }
  const templates = policy.proposalTemplates || DEFAULT_POLICY.proposalTemplates;
  const group = templates[finding.proposalKey];
  if (!group || typeof group !== "object") return null;

  if (finding.proposalKey === "P1") {
    if (finding.layer === "bot_note") return group.bot_note ?? null;
    if (finding.layer === "memory") return group.memory ?? null;
    return null;
  }
  if (finding.proposalKey === "P2") {
    if (/claude-opus/i.test(originalText)) return group.opus ?? null;
    if (/claude-sonnet/i.test(originalText)) return group.sonnet ?? null;
    return null;
  }
  if (finding.proposalKey === "P3") {
    if (String(finding.source?.path || "").includes("dev-orchestrator")) {
      return group.dev_orchestrator_memory ?? null;
    }
    if (finding.layer === "memory") return group.factory_memory ?? null;
    return null;
  }
  if (finding.proposalKey === "P4") {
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
  const policy = options.policy || DEFAULT_POLICY;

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

    // 원본 바이트 사본 저장 (originals/<fileSha256>)
    const backupFilePath = path.join(originalsDir, actualFileSha);
    if (!writtenOriginals.has(actualFileSha)) {
      if (!existsSync(backupFilePath)) {
        writeNewFileInJail0600(backupFilePath, rawBuffer, homeDir);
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

    const replacement = selectProposalReplacement(f, unitRaw, policy);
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

const REDACTION_RULES = [
  { re: /\b(?:gho|ghp|ghs|ghu|ghr)_[A-Za-z0-9_]{12,}\b/g, replacement: "[REDACTED_GH_TOKEN]" },
  { re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, replacement: "[REDACTED_GH_TOKEN]" },
  { re: /\bsk-ant-[A-Za-z0-9_-]{12,}\b/g, replacement: "[REDACTED_API_KEY]" },
  { re: /\bsk-[A-Za-z0-9_-]{16,}\b/g, replacement: "[REDACTED_API_KEY]" },
  { re: /\bAIza[0-9A-Za-z_-]{20,}\b/g, replacement: "[REDACTED_API_KEY]" },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, replacement: "[REDACTED_SLACK_TOKEN]" },
  { re: /\bAKIA[0-9A-Z]{16}\b/g, replacement: "[REDACTED_AWS_KEY]" },
  { re: /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi, replacement: "Bearer [REDACTED_TOKEN]" },
  {
    re: /\b((?:api[_-]?key|app[_-]?key|app[_-]?secret|secret[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|token)\s*[:=]\s*["']?)([^\s"',;]{8,})(["']?)/gi,
    replacement: "$1[REDACTED_SECRET]$3",
  },
  { re: /\b\d{8}-\d{2}\b/g, replacement: "[REDACTED_ACCOUNT]" },
  { re: /\b\d{3,4}-\d{2,4}-\d{4,6}\b/g, replacement: "[REDACTED_ACCOUNT]" },
  { re: /(https?:\/\/[^\s?#)'"]+)\?[^\s#)'"]+/gi, replacement: "$1?[REDACTED_QUERY]" },
];

/**
 * 알려진 시크릿·토큰·계좌번호·URL query 패턴을 마스킹한다.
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
 * - 원본 파일·줄 해시를 재검증해 불일치 행은 제외하고 제외 건수를 기록한다.
 * - 전역·네이티브 메모리·`claude-mem` 원문은 절대 내보내지 않는다.
 * - 시크릿·토큰·계좌번호·URL query를 레닥션한다.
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
  if (!Number.isInteger(max) || max < 1) {
    throw makeError("INVALID_MAX", "--max는 1 이상의 정수여야 합니다.");
  }

  const homeDir = path.resolve(options.homeDir || os.homedir());
  const repoRoot = path.resolve(options.repoRoot || path.join(homeDir, "orca/projects/gon-orca-bots"));

  // 쓰기 경로 감옥 사전 검증
  assertPathInStateJail(options.outPath, homeDir, { allowJailRootItself: false });

  let excludedRestrictedLayerCount = 0;
  let excludedHashMismatchCount = 0;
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
  /** @type {Map<string, { sha256: string, rawText: string } | null>} */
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

    let cached = fileCache.get(item.path);
    if (cached === undefined) {
      const absPath = resolveDisplayPathSafe(item.path, homeDir, repoRoot);
      if (!absPath) {
        cached = null;
      } else {
        try {
          const { buffer } = readRegularFileNoFollow(absPath);
          cached = { sha256: sha256Hex(buffer), rawText: buffer.toString("utf8") };
        } catch {
          cached = null;
        }
      }
      fileCache.set(item.path, cached);
    }

    if (!cached || cached.sha256 !== item.fileSha256) {
      excludedHashMismatchCount += 1;
      continue;
    }

    const unitRaw = extractUnitRawText(cached.rawText, item.line, item.endLine);
    if (unitRaw === null || sha256Hex(unitRaw) !== item.lineSha256) {
      excludedHashMismatchCount += 1;
      continue;
    }

    const { text: safeText, redacted } = redactSensitiveText(unitRaw);
    if (redacted) redactedRowCount += 1;

    const record = {
      schema: LABEL_SCHEMA,
      caseId: sha256Hex(`${item.path}\0${item.lineSha256}\0${item.candidate?.ruleId ?? "normal"}`),
      incidentId: "unassigned",
      observedAt: report.asOf,
      layer: item.layer,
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
    redactedRowCount,
  };
}

// ============================================================================
// 일일 precheck 게이트 (`evaluateGate`) 및 알림 기록 (`markNotified`)
// ============================================================================

/**
 * `notified.json` 상태 파일을 읽기 전용으로 로드한다. 파일이 없으면 빈 맵을 반환한다.
 * @param {string} notifiedPath
 * @param {string} homeDir
 * @returns {{ ok: true, entries: Record<string, { notifiedAt: string, scanId: string }> } | { ok: false, reason: string }}
 */
function readNotifiedState(notifiedPath, homeDir) {
  try {
    assertPathInStateJail(notifiedPath, homeDir, { allowJailRootItself: false });
  } catch (err) {
    return {
      ok: false,
      reason: err && typeof err === "object" && "code" in err ? String(err.code) : "OUTSIDE_STATE_JAIL",
    };
  }
  const abs = path.resolve(notifiedPath);
  if (!existsSync(abs)) {
    return { ok: true, entries: {} };
  }
  let text;
  try {
    text = readRegularFileNoFollow(abs).buffer.toString("utf8");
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
  if (!parsed || typeof parsed !== "object" || typeof parsed.entries !== "object" || Array.isArray(parsed.entries)) {
    return { ok: false, reason: "INVALID_NOTIFIED_SCHEMA" };
  }
  /** @type {Record<string, { notifiedAt: string, scanId: string }>} */
  const entries = {};
  for (const [fp, meta] of Object.entries(parsed.entries)) {
    if (!SHA256_RE.test(fp) || !meta || typeof meta !== "object") {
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
  const notifiedPath = path.resolve(options.notifiedPath || defaultNotified);

  try {
    const parsedAsOf = parseStrictIsoWithTz(options.asOf);
    const policy = options.policy || loadPolicy(options.policyPath);

    const budget = {
      totalBytes: 0,
      maxTotalBytes: options.maxTotalBytes ?? policy.limits.gateMaxTotalBytes ?? 10 * 1024 * 1024,
      startedAt,
      maxDurationMs: options.maxDurationMs ?? policy.limits.gateMaxDurationMs ?? 5000,
    };
    const effectivePolicy =
      options.maxFileBytes !== undefined
        ? { ...policy, limits: { ...policy.limits, gateMaxFileBytes: options.maxFileBytes } }
        : policy;

    const notifiedState = readNotifiedState(notifiedPath, homeDir);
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
    });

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
      limitExceeded: collected.limitExceeded,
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
  const notifiedPath = path.resolve(options.notifiedPath);
  assertPathInStateJail(notifiedPath, homeDir, { allowJailRootItself: false });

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

  const existingRes = readNotifiedState(notifiedPath, homeDir);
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
    schema: "context-hygiene-notified/1",
    updatedAt: String(report.asOf || ""),
    lastScanId: String(report.scanId || ""),
    entries: sortedEntries,
  };

  const writtenPath = atomicWriteNotifiedFile0600(
    notifiedPath,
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
    "  propose                --report <report.json> --out-dir <dir> [--home <dir>] [--repo-root <dir>] [--compact]",
    "  export-labeling-queue  --report <report.json> --out <jsonl> [--home <dir>] [--repo-root <dir>] [--max 200] [--compact]",
    "  gate                   --as-of <ISO8601+TZ> [--home <dir>] [--repo-root <dir>] [--policy <json>] [--notified <json>] [--compact]",
    "  mark-notified          --report <report.json> --notified <json> --fingerprint <sha256>... [--home <dir>] [--compact]",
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
          const v = Number(requireFlagValue(rest, i, a));
          if (!Number.isInteger(v) || v < 1) {
            throw makeError("INVALID_SINCE_DAYS", "--since-days는 1 이상의 정수여야 합니다.");
          }
          sinceDays = v;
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
          throw makeError("UNKNOWN_FLAG", `알 수 없는 옵션입니다: ${redactSensitiveText(a.split("=")[0]).text}`);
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
        claudeMemResult = { status: "skipped", reason: "LAYER_DISABLED", findings: [], summary: null };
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
        limitExceeded: collected.limitExceeded,
      });

      const outputText =
        format === "md"
          ? formatReportMarkdown(report)
          : `${JSON.stringify(report, null, compact ? 0 : 2)}\n`;

      if (outPath) {
        writeNewFileInJail0600(outPath, outputText, resolvedHome);
      }
      writeOut(outputText);
      return exitCode;
    }

    if (subcommand === "propose") {
      let reportPath;
      let outDir;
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
        } else if (a === "--home") {
          homeDir = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--repo-root") {
          repoRoot = requireFlagValue(rest, i, a);
          i += 1;
        } else if (a === "--compact") {
          compact = true;
        } else {
          throw makeError("UNKNOWN_FLAG", `알 수 없는 옵션입니다: ${redactSensitiveText(a.split("=")[0]).text}`);
        }
      }
      if (!reportPath || !outDir) {
        throw makeError("MISSING_REQUIRED_ARGS", "propose에는 --report와 --out-dir이 필수입니다.");
      }
      const report = readReportJson(reportPath);
      const res = buildProposals({ report, outDir, homeDir, repoRoot });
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
          const v = Number(requireFlagValue(rest, i, a));
          if (!Number.isInteger(v) || v < 1) {
            throw makeError("INVALID_MAX", "--max는 1 이상의 정수여야 합니다.");
          }
          max = v;
          i += 1;
        } else if (a === "--compact") {
          compact = true;
        } else {
          throw makeError("UNKNOWN_FLAG", `알 수 없는 옵션입니다: ${redactSensitiveText(a.split("=")[0]).text}`);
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
          throw makeError("UNKNOWN_FLAG", `알 수 없는 옵션입니다: ${redactSensitiveText(a.split("=")[0]).text}`);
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

    throw makeError(
      "UNKNOWN_SUBCOMMAND",
      `지원하지 않는 서브커맨드입니다: ${redactSensitiveText(String(subcommand).slice(0, 40)).text}`
    );
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String(err.code) : "INTERNAL_ERROR";
    if (subcommand === "gate") {
      // gate는 오류 시에도 Orca precheck Fail-Open 규약에 따라 종료 코드 0 반환
      writeOut(
        `${JSON.stringify({
          schema: GATE_SCHEMA,
          shouldRun: true,
          exitCode: 0,
          reason: `GATE_ERROR:${code}`,
          asOf: null,
          scanId: null,
          totalCriticalCount: 0,
          newCriticalCount: 0,
          newCriticalFingerprints: [],
        })}\n`
      );
      return 0;
    }
    const safeMsg = err instanceof Error ? err.message : "실행 중 오류가 발생했습니다.";
    writeErr(`${JSON.stringify({ ok: false, code, error: safeMsg })}\n`);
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
