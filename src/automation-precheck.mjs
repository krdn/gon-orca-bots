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

function main() {
  const args = process.argv.slice(2);
  let mode = "";
  let isoDate;
  let repoPath;
  let calendarPath;
  let holidaysPath;

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "--mode") mode = args[++i] ?? "";
    else if (a === "--date") isoDate = args[++i];
    else if (a === "--repo") repoPath = args[++i];
    else if (a === "--calendar-file") calendarPath = args[++i];
    else if (a === "--holidays-file") holidaysPath = args[++i];
  }

  let res;
  if (mode === "krx-trading-day") {
    res = evaluateKrxTradingDayPrecheck({ isoDate, calendarPath, holidaysPath });
  } else if (mode === "weekly-ops-drift") {
    res = evaluateWeeklyOpsPrecheck({ repoPath });
  } else {
    // 알 수 없는 모드여도 조용한 자동화 누락을 막기 위해 Fail-Open(0)으로 통과시킨다.
    console.log("WARN: 알 수 없는 precheck 모드 — Fail-Open 실행");
    process.exit(0);
  }

  console.log(res.reason);
  process.exit(res.shouldSkip ? 1 : 0);
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  pathToFileURL((() => { try { return realpathSync(process.argv[1]); } catch { return path.resolve(process.argv[1]); } })()).href === import.meta.url;

if (isDirectRun) {
  main();
}
