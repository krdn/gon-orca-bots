#!/usr/bin/env node
/**
 * gon-stock03 스케줄 자동화 전용 Fail-Open 사전 검사기(precheck).
 *
 * Orca `--precheck` 규약:
 * - 종료 코드 `0`: 자동화 정상 실행(Continue)
 * - 종료 코드 `!= 0` (또는 타임아웃): 자동화 건너뜀(`skipped_precheck`)
 *
 * 안전 불변식 (Fail-Open):
 * - 스냅샷 연도 만료, 파일 읽기 실패, git 오류 등 불확실한 모든 예외 상황에서는
 *   조용한 누락을 막기 위해 반드시 종료 코드 `0`(정상 실행)을 반환한다.
 * - 오직 "확정된 KRX 휴장일" 또는 "최근 7일간 코드·산출물 변화 0건"이 100% 입증될 때만 `1`을 반환한다.
 */

import { spawnSync } from "node:child_process";
import {readFileSync, realpathSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const DEFAULT_REPO_PATH = path.join(os.homedir(), "llm-projects/gon-stock03");
export const DEFAULT_CALENDAR_PATH = path.join(DEFAULT_REPO_PATH, "shared/krx-calendar.ts");

/**
 * 현재 시각 기준 Asia/Seoul 날짜(`YYYY-MM-DD`)를 반환한다.
 * @param {Date} [now]
 * @returns {string}
 */
export function getSeoulIsoDate(now = new Date()) {
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return kst.toISOString().slice(0, 10);
}

/**
 * 4자리 `MMDD` 토큰이 유효한 월(01~12)·일(01~31) 범위인지 검증한다.
 * @param {string} token
 * @returns {boolean}
 */
function isValidMmdd(token) {
  if (typeof token !== "string" || !/^\d{4}$/.test(token)) return false;
  const month = Number(token.slice(0, 2));
  const day = Number(token.slice(2, 4));
  return month >= 1 && month <= 12 && day >= 1 && day <= 31;
}

/**
 * 구형 단일 파일 `shared/krx-calendar.ts` 형식에서 단일 연도 휴장일 맵을 추출한다.
 * @param {string} sourceText
 * @returns {{ years: Map<number, Set<string>> } | null}
 */
function parseLegacyKrxCalendarSnapshot(sourceText) {
  const yearMatch = sourceText.match(/isCalendarSnapshotFresh\s*=\s*\([^)]*\)\s*=>\s*\w+\s*===\s*(\d{4})/);
  const holidayMatch = sourceText.match(/holidays\s*=\s*new\s+Set\(\s*['"]([0-9\s]+)['"]\.split/);
  if (!yearMatch || !holidayMatch) return null;

  const snapshotYear = Number(yearMatch[1]);
  const tokens = holidayMatch[1].trim().split(/\s+/).filter(Boolean);
  if (!Number.isInteger(snapshotYear) || tokens.length === 0 || !tokens.every(isValidMmdd)) {
    return null;
  }

  return { years: new Map([[snapshotYear, new Set(tokens)]]) };
}

/**
 * 신형 `shared/quant/krx-holidays-data.ts` 소스에서 연도별 `Object.freeze([...])` 휴장일(MMDD) 집합을 추출한다.
 * 빈 배열이거나 MMDD 범위(월 01-12, 일 01-31)를 벗어난 토큰이 포함된 연도는 해당 연도만 제외해 Fail-Open 처리한다.
 *
 * @param {string} holidaysSourceText
 * @returns {Map<number, Set<string>>}
 */
export function parseKrxHolidaysData(holidaysSourceText) {
  /** @type {Map<number, Set<string>>} */
  const byYear = new Map();
  if (typeof holidaysSourceText !== "string" || !holidaysSourceText) return byYear;

  const blockRe = /(\d{4})\s*:\s*Object\.freeze\(\s*\[([^\]]*)\]/g;
  let match;
  while ((match = blockRe.exec(holidaysSourceText)) !== null) {
    const year = Number(match[1]);
    if (!Number.isInteger(year)) continue;

    const cleanedBody = match[2]
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/[^\n]*/g, "");
    const rawItems = cleanedBody
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    if (rawItems.length === 0) continue;

    /** @type {Set<string>} */
    const mmddSet = new Set();
    let validYear = true;
    for (const item of rawItems) {
      const tokMatch = /^['"](\d{4})['"]$/.exec(item);
      if (!tokMatch || !isValidMmdd(tokMatch[1])) {
        validYear = false;
        break;
      }
      mmddSet.add(tokMatch[1]);
    }

    if (validYear && mmddSet.size > 0) {
      byYear.set(year, mmddSet);
    }
  }

  return byYear;
}

/**
 * `shared/krx-calendar.ts`(및 신형 2파일 구조의 `quant/krx-holidays-data.ts`) 소스에서
 * 운영 연도별 MMDD 휴장일 맵을 정적 정규식으로 추출한다(코드 실행·동적 import 금지).
 * 파싱 순서는 ① 구형 단일 파일(하위 호환) → ② 신형 2파일(`KRX_OPERATIONAL_YEARS` ∩ 데이터 연도)이며,
 * 파싱할 수 없으면 null을 반환해 호출측이 Fail-Open 처리하게 한다.
 *
 * @param {string} sourceText
 * @param {string} [holidaysSourceText]
 * @returns {{ years: Map<number, Set<string>> } | null}
 */
export function parseKrxCalendarSnapshot(sourceText, holidaysSourceText) {
  if (typeof sourceText !== "string" || !sourceText) return null;

  const legacy = parseLegacyKrxCalendarSnapshot(sourceText);
  if (legacy) return legacy;

  const opYearsMatch = sourceText.match(/KRX_OPERATIONAL_YEARS\s*=\s*\[([\d,\s]+)\]/);
  if (!opYearsMatch) return null;

  const rawYears = opYearsMatch[1]
    .split(",")
    .map((y) => y.trim())
    .filter(Boolean);
  if (rawYears.length === 0 || !rawYears.every((y) => /^\d{4}$/.test(y))) {
    return null;
  }
  const operationalYears = rawYears.map((y) => Number(y));

  if (typeof holidaysSourceText !== "string" || !holidaysSourceText) return null;
  const dataByYear = parseKrxHolidaysData(holidaysSourceText);

  /** @type {Map<number, Set<string>>} */
  const years = new Map();
  for (const year of operationalYears) {
    const holidaySet = dataByYear.get(year);
    if (holidaySet && holidaySet.size > 0) {
      years.set(year, holidaySet);
    }
  }
  if (years.size === 0) return null;

  return { years };
}

/**
 * 주어진 날짜(`YYYY-MM-DD`)가 KRX 확정 휴장일이어서 평일 자동화를 건너뛰어도 안전한지 판정한다.
 *
 * @param {{ isoDate?: string, calendarPath?: string, holidaysPath?: string }} [options]
 * @returns {{ shouldSkip: boolean, reason: string }}
 */
export function evaluateKrxTradingDayPrecheck(options = {}) {
  try {
    const isoDate = options.isoDate ?? getSeoulIsoDate();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) {
      return { shouldSkip: false, reason: "날짜 형식 불명 — Fail-Open 실행" };
    }

    const weekday = new Date(`${isoDate}T00:00:00Z`).getUTCDay();
    if (weekday === 0 || weekday === 6) {
      return { shouldSkip: true, reason: `SKIP: 주말 비거래일(${isoDate})` };
    }

    const calendarPath = options.calendarPath ?? DEFAULT_CALENDAR_PATH;
    const content = readFileSync(calendarPath, "utf8");
    let parsed = parseKrxCalendarSnapshot(content);
    if (!parsed) {
      const holidaysPath =
        options.holidaysPath ?? path.join(path.dirname(calendarPath), "quant/krx-holidays-data.ts");
      const holidaysContent = readFileSync(holidaysPath, "utf8");
      parsed = parseKrxCalendarSnapshot(content, holidaysContent);
    }
    if (!parsed) {
      return { shouldSkip: false, reason: "KRX 달력 스냅샷 파싱 불가 — Fail-Open 실행" };
    }

    const year = Number(isoDate.slice(0, 4));
    const holidays = parsed.years.get(year);
    if (!holidays) {
      const coveredYears = [...parsed.years.keys()].sort((a, b) => a - b).join(",");
      return {
        shouldSkip: false,
        reason: `KRX 달력 스냅샷 연도 만료(대상=${year}, 스냅샷=${coveredYears}) — Fail-Open 실행`,
      };
    }

    const mmdd = isoDate.slice(5).replace("-", "");
    if (holidays.has(mmdd)) {
      return { shouldSkip: true, reason: `SKIP: KRX 확정 공휴일·휴장일(${isoDate})` };
    }

    return { shouldSkip: false, reason: `KRX 정규 거래일(${isoDate}) — 정상 실행` };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { shouldSkip: false, reason: `예외 발생(${msg}) — Fail-Open 실행` };
  }
}

/**
 * 최근 N일간 저장소 신규 커밋·미커밋 변경이 전혀 없고 `.project-map/project.json`이 유효한지 판정한다.
 * 지난 주간 점검 이후 변경이 0건이면 드리프트가 새로 발생할 수 없으므로 안전하게 스킵한다.
 *
 * @param {{ repoPath?: string, sinceDays?: number }} [options]
 * @returns {{ shouldSkip: boolean, reason: string }}
 */
export function evaluateWeeklyOpsPrecheck(options = {}) {
  try {
    const repoPath = options.repoPath ?? DEFAULT_REPO_PATH;
    const sinceDays = options.sinceDays ?? 7;

    const statusProc = spawnSync("git", ["-C", repoPath, "status", "--porcelain"], {
      encoding: "utf8",
      timeout: 8000,
    });
    if (statusProc.status !== 0) {
      return { shouldSkip: false, reason: "git status 실패 — Fail-Open 실행" };
    }
    if ((statusProc.stdout || "").trim().length > 0) {
      return { shouldSkip: false, reason: "워킹트리 미커밋 변경 존재 — 점검 실행" };
    }

    const logProc = spawnSync(
      "git",
      ["-C", repoPath, "log", "-n", "1", `--since=${sinceDays} days ago`, "--oneline"],
      { encoding: "utf8", timeout: 8000 }
    );
    if (logProc.status !== 0) {
      return { shouldSkip: false, reason: "git log 실패 — Fail-Open 실행" };
    }
    if ((logProc.stdout || "").trim().length > 0) {
      return { shouldSkip: false, reason: `최근 ${sinceDays}일 내 신규 커밋 존재 — 점검 실행` };
    }

    const mapPath = path.join(repoPath, ".project-map/project.json");
    const mapJson = JSON.parse(readFileSync(mapPath, "utf8"));
    const basis = String(mapJson?.project?.basis ?? mapJson?.basis ?? "").trim();
    if (!basis) {
      return { shouldSkip: false, reason: ".project-map basis 비어 있음 — 점검 실행" };
    }

    return {
      shouldSkip: true,
      reason: `SKIP: 최근 ${sinceDays}일간 신규 커밋·미커밋 변경 0건 확정`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { shouldSkip: false, reason: `예외 발생(${msg}) — Fail-Open 실행` };
  }
}

/**
 * CI 실패 이벤트 자동화(`github.ci_failed` 등) 노이즈 차단용 Fail-Closed 결정론 사전 검사기.
 * - `branch` 또는 `defaultBranch`가 누락되면 Fail-Closed로 `RUN` 처리한다.
 * - 기본 브랜치(`branch === defaultBranch`) 실패는 항상 `RUN`.
 * - 비기본 브랜치는 동일 `<owner/repo>#<PR>`에 기한이 유효한 활성 `watch-pr`(`hasMatchingActiveWatchPr === true`,
 *   `watchPrExpired !== true`) 또는 최근 활동 중인 비종료(`working`) 워커(`hasLiveActiveWorker === true`,
 *   `workerState` 미지정 또는 `"working"`)가 명시적으로 확인될 때만 `SKIP`한다.
 * - 멈춘·종료된 워커나 만료된 `watch-pr`, 관리 주체 없는 고아(orphan) 실패는 모두 `RUN`으로 판정한다.
 *
 * @param {{
 *   branch?: string,
 *   defaultBranch?: string,
 *   hasLiveActiveWorker?: boolean,
 *   hasMatchingActiveWatchPr?: boolean,
 *   workerState?: string,
 *   watchPrExpired?: boolean,
 * }} [input]
 * @returns {{ decision: "RUN" | "SKIP", shouldSkip: boolean, reason: string }}
 */
export function evaluateCiFailedPrecheck(input = {}) {
  try {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return {
        decision: "RUN",
        shouldSkip: false,
        reason: "RUN: 입력 상태 누락 — Fail-Closed 실행",
      };
    }

    const branch =
      typeof input.branch === "string"
        ? input.branch.trim().replace(/^refs\/heads\//, "")
        : "";
    const defaultBranch =
      typeof input.defaultBranch === "string"
        ? input.defaultBranch.trim().replace(/^refs\/heads\//, "")
        : "";

    // branch 또는 defaultBranch 미전달 시 Fail-Closed로 RUN
    if (!branch || !defaultBranch) {
      return {
        decision: "RUN",
        shouldSkip: false,
        reason: "RUN: branch 또는 defaultBranch 미전달 — Fail-Closed 실행",
      };
    }

    if (branch === defaultBranch) {
      return {
        decision: "RUN",
        shouldSkip: false,
        reason: `RUN: 기본 브랜치(${branch}) CI 실패 — 즉시 대응 대상`,
      };
    }

    const normalizedWorkerState =
      typeof input.workerState === "string" && input.workerState.trim()
        ? input.workerState.trim().toLowerCase()
        : "working";
    const liveWorkerActive =
      input.hasLiveActiveWorker === true && normalizedWorkerState === "working";
    const matchingWatchPrActive =
      input.hasMatchingActiveWatchPr === true && input.watchPrExpired !== true;

    if (liveWorkerActive || matchingWatchPrActive) {
      const managers = [];
      if (liveWorkerActive) managers.push("live-working-worker");
      if (matchingWatchPrActive) managers.push("matching-active-watch-pr");
      return {
        decision: "SKIP",
        shouldSkip: true,
        reason: `SKIP: 비기본 브랜치(${branch})는 활성 관리 주체 확인됨(${managers.join(", ")})`,
      };
    }

    return {
      decision: "RUN",
      shouldSkip: false,
      reason: `RUN: 활성 워커·유효 watch-pr 미확인 고아 CI 실패(${branch}) — 복구 대상`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      decision: "RUN",
      shouldSkip: false,
      reason: `RUN: 예외 발생(${msg}) — Fail-Closed 실행`,
    };
  }
}

/**
 * 두 커밋 OID 문자열이 동일 커밋을 가리키는지 비교한다(완전 일치 또는 7자 이상 hex 접두 일치).
 * @param {string} a
 * @param {string} b
 * @returns {boolean}
 */
function matchesCommitOid(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const hexRe = /^[0-9a-f]{7,40}$/;
  if (hexRe.test(a) && hexRe.test(b)) {
    return a.startsWith(b) || b.startsWith(a);
  }
  return false;
}

/**
 * PR 오픈 이벤트 자동화(`github.pr_opened`) 중복·종결 노이즈 차단용 결정론적 사전 검사기.
 * - `state`가 `CLOSED` 또는 `MERGED`이면 `SKIP`.
 * - `headRefOid`가 `alreadyAuditedOids`에 이미 포함되어 있으면 `SKIP`.
 * - 신규 감사 대상이면 `RUN`으로 판정한다.
 * - 입력 오류 등 불확실한 예외 상황에서는 Fail-Open(`RUN`)으로 통과시킨다.
 *
 * @param {{
 *   repo?: string,
 *   prNumber?: number | string,
 *   headRefOid?: string,
 *   state?: string,
 *   alreadyAuditedOids?: string[] | Set<string>,
 * }} [input]
 * @returns {{ decision: "RUN" | "SKIP", shouldSkip: boolean, reason: string }}
 */
export function evaluatePrOpenedPrecheck(input = {}) {
  try {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return {
        decision: "RUN",
        shouldSkip: false,
        reason: "RUN: 입력 상태 누락 — Fail-Open 실행",
      };
    }

    const repo = typeof input.repo === "string" ? input.repo.trim() : "";
    const prNumber =
      input.prNumber !== undefined && input.prNumber !== null
        ? String(input.prNumber).trim()
        : "";
    const prLabel = repo && prNumber ? `${repo}#${prNumber}` : prNumber ? `PR #${prNumber}` : repo || "unknown-pr";
    const headRefOid =
      typeof input.headRefOid === "string" ? input.headRefOid.trim().toLowerCase() : "";
    const state = typeof input.state === "string" ? input.state.trim().toUpperCase() : "";

    if (state === "CLOSED" || state === "MERGED") {
      return {
        decision: "SKIP",
        shouldSkip: true,
        reason: `SKIP: PR 상태가 ${state}(${prLabel})이므로 신규 감사를 건너뜀`,
      };
    }

    /** @type {string[]} */
    let auditedList = [];
    if (Array.isArray(input.alreadyAuditedOids)) {
      auditedList = input.alreadyAuditedOids;
    } else if (input.alreadyAuditedOids instanceof Set) {
      auditedList = [...input.alreadyAuditedOids];
    }
    const normalizedAudited = auditedList
      .filter((v) => typeof v === "string")
      .map((v) => v.trim().toLowerCase())
      .filter(Boolean);

    if (headRefOid && normalizedAudited.some((oid) => matchesCommitOid(headRefOid, oid))) {
      return {
        decision: "SKIP",
        shouldSkip: true,
        reason: `SKIP: 동일 headRefOid(${headRefOid.slice(0, 12)})가 이미 감사 진행·완료 목록에 존재함(${prLabel})`,
      };
    }

    const oidNote = headRefOid ? ` @ ${headRefOid.slice(0, 12)}` : "";
    return {
      decision: "RUN",
      shouldSkip: false,
      reason: `RUN: 신규 PR 감사 대상(${prLabel}${oidNote})`,
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      decision: "RUN",
      shouldSkip: false,
      reason: `RUN: 예외 발생(${msg}) — Fail-Open 실행`,
    };
  }
}

/**
 * CLI 불리언 문자열을 파싱한다.
 * @param {string | undefined} raw
 * @returns {boolean}
 */
function parseCliBool(raw) {
  if (raw === undefined) return true;
  const normalized = String(raw).trim().toLowerCase();
  return normalized !== "false" && normalized !== "0" && normalized !== "no";
}

function main() {
  const args = process.argv.slice(2);
  let mode = "";
  let isoDate;
  let repoPath;
  let calendarPath;
  let holidaysPath;
  let jsonOut = false;
  let compact = false;
  let stateJsonRaw;
  let stateFile;
  /** @type {Record<string, any>} */
  const eventOverrides = {};

  let idx = 0;
  if (args[0] && !args[0].startsWith("-")) {
    mode = args[0];
    idx = 1;
  }

  for (let i = idx; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--mode") mode = args[++i] ?? "";
    else if (a === "--date") isoDate = args[++i];
    else if (a === "--repo") {
      const val = args[++i];
      repoPath = val;
      eventOverrides.repo = val;
    } else if (a === "--calendar-file") calendarPath = args[++i];
    else if (a === "--holidays-file") holidaysPath = args[++i];
    else if (a === "--json") jsonOut = true;
    else if (a === "--compact") {
      jsonOut = true;
      compact = true;
    } else if (a === "--file") stateFile = args[++i];
    else if (a.startsWith("--file=")) stateFile = a.slice("--file=".length);
    else if (a === "--input") stateJsonRaw = args[++i];
    else if (a.startsWith("--input=")) stateJsonRaw = a.slice("--input=".length);
    else if (a === "--state") {
      const val = args[++i] ?? "";
      if (val.trim().startsWith("{")) stateJsonRaw = val;
      else eventOverrides.state = val;
    } else if (a.startsWith("--state=")) {
      const val = a.slice("--state=".length);
      if (val.trim().startsWith("{")) stateJsonRaw = val;
      else eventOverrides.state = val;
    } else if (a === "--pr-state") eventOverrides.state = args[++i];
    else if (a === "--branch") eventOverrides.branch = args[++i];
    else if (a === "--default-branch") eventOverrides.defaultBranch = args[++i];
    else if (a === "--has-live-active-worker") {
      const next = args[i + 1];
      if (next && !next.startsWith("-")) {
        eventOverrides.hasLiveActiveWorker = parseCliBool(args[++i]);
      } else {
        eventOverrides.hasLiveActiveWorker = true;
      }
    } else if (a.startsWith("--has-live-active-worker=")) {
      eventOverrides.hasLiveActiveWorker = parseCliBool(a.slice("--has-live-active-worker=".length));
    } else if (a === "--has-matching-active-watch-pr") {
      const next = args[i + 1];
      if (next && !next.startsWith("-")) {
        eventOverrides.hasMatchingActiveWatchPr = parseCliBool(args[++i]);
      } else {
        eventOverrides.hasMatchingActiveWatchPr = true;
      }
    } else if (a.startsWith("--has-matching-active-watch-pr=")) {
      eventOverrides.hasMatchingActiveWatchPr = parseCliBool(
        a.slice("--has-matching-active-watch-pr=".length)
      );
    } else if (a === "--worker-state") {
      eventOverrides.workerState = args[++i];
    } else if (a === "--watch-pr-expired") {
      const next = args[i + 1];
      if (next && !next.startsWith("-")) {
        eventOverrides.watchPrExpired = parseCliBool(args[++i]);
      } else {
        eventOverrides.watchPrExpired = true;
      }
    } else if (a.startsWith("--watch-pr-expired=")) {
      eventOverrides.watchPrExpired = parseCliBool(a.slice("--watch-pr-expired=".length));
    } else if (a === "--pr-number" || a === "--pr") {
      const rawPr = args[++i];
      if (rawPr !== undefined && /^\d+$/.test(rawPr.trim())) {
        eventOverrides.prNumber = Number(rawPr.trim());
      } else if (rawPr !== undefined) {
        eventOverrides.prNumber = rawPr;
      }
    } else if (a === "--head-ref-oid" || a === "--head-sha") {
      eventOverrides.headRefOid = args[++i];
    } else if (a === "--already-audited-oids") {
      const raw = args[++i] ?? "";
      eventOverrides.alreadyAuditedOids = raw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    }
  }

  const loadEventInput = () => {
    let base = {};
    if (stateFile) {
      base = JSON.parse(readFileSync(stateFile, "utf8"));
    } else if (stateJsonRaw) {
      base = JSON.parse(stateJsonRaw);
    }
    if (!base || typeof base !== "object" || Array.isArray(base)) {
      return base;
    }
    return { ...base, ...eventOverrides };
  };

  let res;
  if (mode === "krx-trading-day") {
    res = evaluateKrxTradingDayPrecheck({ isoDate, calendarPath, holidaysPath });
  } else if (mode === "weekly-ops-drift") {
    res = evaluateWeeklyOpsPrecheck({ repoPath });
  } else if (mode === "ci-failed") {
    try {
      res = evaluateCiFailedPrecheck(loadEventInput());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res = { decision: "RUN", shouldSkip: false, reason: `RUN: 입력 JSON 파싱 실패(${msg}) — Fail-Open 실행` };
    }
  } else if (mode === "pr-opened") {
    try {
      res = evaluatePrOpenedPrecheck(loadEventInput());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res = { decision: "RUN", shouldSkip: false, reason: `RUN: 입력 JSON 파싱 실패(${msg}) — Fail-Open 실행` };
    }
  } else {
    // 알 수 없는 모드여도 조용한 자동화 누락을 막기 위해 Fail-Open(0)으로 통과시킨다.
    console.log("WARN: 알 수 없는 precheck 모드 — Fail-Open 실행");
    process.exit(0);
  }

  if (jsonOut) {
    console.log(compact ? JSON.stringify(res) : JSON.stringify(res, null, 2));
  } else {
    console.log(res.reason);
  }
  process.exit(res.shouldSkip ? 1 : 0);
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  pathToFileURL((() => { try { return realpathSync(process.argv[1]); } catch { return path.resolve(process.argv[1]); } })()).href === import.meta.url;

if (isDirectRun) {
  main();
}
