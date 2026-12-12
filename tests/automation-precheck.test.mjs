import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CALENDAR_PATH,
  evaluateCiFailedPrecheck,
  evaluateKrxTradingDayPrecheck,
  evaluatePrOpenedPrecheck,
  evaluateWeeklyOpsPrecheck,
  parseKrxCalendarSnapshot,
} from "../src/automation-precheck.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PRECHECK_CLI = path.resolve(__dirname, "../src/automation-precheck.mjs");

const LEGACY_KRX_CALENDAR_TS = [
  "export const isCalendarSnapshotFresh = (year: number) => year === 2026;",
  "const holidays = new Set('0101 0302 0505 0817 1005 1009 1225 1231'.split(' '));",
  "",
].join("\n");

const MULTI_YEAR_KRX_CALENDAR_TS = [
  "import { hasKrxWeekdayHoliday } from './quant/krx-holidays-data.ts';",
  "export const KRX_OPERATIONAL_YEARS = [2026, 2027] as const;",
  "export function isKrxTradingDay(day: string): boolean { return !hasKrxWeekdayHoliday(2026, day); }",
  "",
].join("\n");

const MULTI_YEAR_HOLIDAYS_DATA_TS = [
  "export const KRX_HOLIDAY_MMDD_BY_YEAR = Object.freeze({",
  "  2025: Object.freeze(['0101', '1225', '1231']),",
  "  2026: Object.freeze([",
  "    '0101',",
  "    '0302',",
  "    '0505',",
  "    '1225',",
  "    '1231',",
  "  ]),",
  "  2027: Object.freeze([",
  "    '0101',",
  "    '0208',",
  "    '0301',",
  "    '1227',",
  "    '1231',",
  "  ]),",
  "});",
  "",
].join("\n");

test("1. 구형 단일 파일 KRX 달력 픽스처 하위 호환: 정규장 실행·휴장일/주말 스킵·연도 만료/파일 누락 Fail-Open을 판정한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "krx-legacy-fixture-"));
  const calendarPath = path.join(tmpDir, "krx-calendar.ts");
  try {
    await writeFile(calendarPath, LEGACY_KRX_CALENDAR_TS, "utf8");

    assert.equal(evaluateKrxTradingDayPrecheck({ isoDate: "2026-11-27", calendarPath }).shouldSkip, false);
    assert.equal(evaluateKrxTradingDayPrecheck({ isoDate: "2026-12-25", calendarPath }).shouldSkip, true);
    assert.equal(evaluateKrxTradingDayPrecheck({ isoDate: "2026-12-31", calendarPath }).shouldSkip, true);
    assert.equal(evaluateKrxTradingDayPrecheck({ isoDate: "2026-11-28", calendarPath }).shouldSkip, true);

    const expired = evaluateKrxTradingDayPrecheck({ isoDate: "2027-01-01", calendarPath });
    assert.equal(expired.shouldSkip, false);
    assert.match(expired.reason, /연도 만료/);
    assert.match(expired.reason, /Fail-Open/);

    const missing = evaluateKrxTradingDayPrecheck({
      isoDate: "2026-12-25",
      calendarPath: "/nonexistent/krx-calendar.ts",
    });
    assert.equal(missing.shouldSkip, false);
    assert.match(missing.reason, /Fail-Open/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("2. 신형 2파일 KRX 달력 픽스처(2026·2027): 휴장일 SKIP·특별 개장일 실행·비운영/만료 연도 및 MMDD 오류 연도 Fail-Open을 결정론 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "krx-multi-fixture-"));
  const calendarPath = path.join(tmpDir, "krx-calendar.ts");
  const quantDir = path.join(tmpDir, "quant");
  const holidaysPath = path.join(quantDir, "krx-holidays-data.ts");
  try {
    await mkdir(quantDir, { recursive: true });
    await writeFile(calendarPath, MULTI_YEAR_KRX_CALENDAR_TS, "utf8");
    await writeFile(holidaysPath, MULTI_YEAR_HOLIDAYS_DATA_TS, "utf8");

    // 2026·2027 확정 휴장일 -> SKIP
    assert.equal(evaluateKrxTradingDayPrecheck({ isoDate: "2026-12-25", calendarPath }).shouldSkip, true);
    assert.equal(evaluateKrxTradingDayPrecheck({ isoDate: "2026-12-31", calendarPath }).shouldSkip, true);
    assert.equal(evaluateKrxTradingDayPrecheck({ isoDate: "2027-01-01", calendarPath }).shouldSkip, true);

    // 2026 평일 및 2027-01-04(특별 개장일) -> 정상 실행(shouldSkip=false)
    assert.equal(evaluateKrxTradingDayPrecheck({ isoDate: "2026-12-09", calendarPath }).shouldSkip, false);
    assert.equal(evaluateKrxTradingDayPrecheck({ isoDate: "2027-01-04", calendarPath }).shouldSkip, false);

    // 2028-01-03(운영 연도 밖) 및 2025-12-25(데이터에는 있으나 운영 연도 교집합 밖) -> 연도 만료 Fail-Open
    for (const outOfOpDate of ["2028-01-03", "2025-12-25"]) {
      const expired = evaluateKrxTradingDayPrecheck({ isoDate: outOfOpDate, calendarPath });
      assert.equal(expired.shouldSkip, false, `${outOfOpDate}는 Fail-Open 필수`);
      assert.match(expired.reason, /연도 만료/);
      assert.match(expired.reason, /Fail-Open/);
    }

    // MMDD 범위 오류('1301')·빈 배열 연도는 해당 연도만 제외(Fail-Open)하고 정상 연도는 유지
    const partialBadPath = path.join(tmpDir, "partial-bad-holidays.ts");
    await writeFile(
      partialBadPath,
      [
        "export const KRX_HOLIDAY_MMDD_BY_YEAR = Object.freeze({",
        "  2026: Object.freeze(['1225', '1231']),",
        "  2027: Object.freeze(['0101', '1301']),",
        "});",
      ].join("\n"),
      "utf8"
    );
    assert.equal(
      evaluateKrxTradingDayPrecheck({ isoDate: "2026-12-25", calendarPath, holidaysPath: partialBadPath }).shouldSkip,
      true
    );
    const badYearRes = evaluateKrxTradingDayPrecheck({
      isoDate: "2027-01-01",
      calendarPath,
      holidaysPath: partialBadPath,
    });
    assert.equal(badYearRes.shouldSkip, false);
    assert.match(badYearRes.reason, /연도 만료/);
    assert.match(badYearRes.reason, /Fail-Open/);

    const emptyYearPath = path.join(tmpDir, "empty-year-holidays.ts");
    await writeFile(
      emptyYearPath,
      [
        "export const KRX_HOLIDAY_MMDD_BY_YEAR = Object.freeze({",
        "  2026: Object.freeze(['1225']),",
        "  2027: Object.freeze([]),",
        "});",
      ].join("\n"),
      "utf8"
    );
    const emptyYearRes = evaluateKrxTradingDayPrecheck({
      isoDate: "2027-01-01",
      calendarPath,
      holidaysPath: emptyYearPath,
    });
    assert.equal(emptyYearRes.shouldSkip, false);
    assert.match(emptyYearRes.reason, /연도 만료/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("3. 신형 2파일 구조에서 휴장일 데이터 파일이 누락되거나 파싱 불가하면 Fail-Open(shouldSkip=false)한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "krx-missing-data-"));
  const calendarPath = path.join(tmpDir, "krx-calendar.ts");
  try {
    await writeFile(calendarPath, MULTI_YEAR_KRX_CALENDAR_TS, "utf8");

    const missingData = evaluateKrxTradingDayPrecheck({ isoDate: "2026-12-25", calendarPath });
    assert.equal(missingData.shouldSkip, false);
    assert.match(missingData.reason, /Fail-Open/);

    const brokenDataPath = path.join(tmpDir, "broken-holidays.ts");
    await writeFile(brokenDataPath, "export const BROKEN = {};\n", "utf8");
    const broken = evaluateKrxTradingDayPrecheck({
      isoDate: "2026-12-25",
      calendarPath,
      holidaysPath: brokenDataPath,
    });
    assert.equal(broken.shouldSkip, false);
    assert.match(broken.reason, /Fail-Open/);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("4. 실제 로컬 gon-stock03 달력 파일 스모크 검증(파일 부재 시 skip)", (t) => {
  if (!existsSync(DEFAULT_CALENDAR_PATH)) {
    t.skip(`실제 KRX 달력 파일 부재: ${DEFAULT_CALENDAR_PATH}`);
    return;
  }

  const holidaysPath = path.join(path.dirname(DEFAULT_CALENDAR_PATH), "quant/krx-holidays-data.ts");
  const parsed = parseKrxCalendarSnapshot(
    readFileSync(DEFAULT_CALENDAR_PATH, "utf8"),
    existsSync(holidaysPath) ? readFileSync(holidaysPath, "utf8") : undefined
  );
  assert.notEqual(parsed, null, "실제 gon-stock03 KRX 달력 파싱 성공 필수");
  assert.equal(evaluateKrxTradingDayPrecheck({ isoDate: "2026-12-25" }).shouldSkip, true);
  assert.equal(evaluateKrxTradingDayPrecheck({ isoDate: "2027-01-01" }).shouldSkip, true);
  assert.equal(evaluateKrxTradingDayPrecheck({ isoDate: "2027-01-04" }).shouldSkip, false);
});

test("5. 주간 점검 precheck는 7일 커밋 0건 + 클린 트리 + 유효 project-map일 때만 스킵하고 변경 시 실행한다", async () => {
  const tmpRepo = await mkdtemp(path.join(os.tmpdir(), "ops-precheck-"));
  try {
    execFileSync("git", ["init"], { cwd: tmpRepo });
    execFileSync("git", ["config", "user.email", "bot@example.com"], { cwd: tmpRepo });
    execFileSync("git", ["config", "user.name", "Bot"], { cwd: tmpRepo });
    await mkdir(path.join(tmpRepo, ".project-map"), { recursive: true });
    await writeFile(path.join(tmpRepo, "README.md"), "init\n");
    await writeFile(
      path.join(tmpRepo, ".project-map/project.json"),
      JSON.stringify({ project: { basis: "main@abc1234" } })
    );
    execFileSync("git", ["add", "."], { cwd: tmpRepo });
    const oldDate = "2026-01-01T00:00:00Z";
    execFileSync("git", ["commit", "-m", "chore: old commit"], {
      cwd: tmpRepo,
      env: { ...process.env, GIT_AUTHOR_DATE: oldDate, GIT_COMMITTER_DATE: oldDate },
    });

    // 7일 커밋 0건 + 클린 트리 + 유효 project.json -> 스킵(shouldSkip=true)
    assert.equal(evaluateWeeklyOpsPrecheck({ repoPath: tmpRepo }).shouldSkip, true);

    // 미커밋 파일 추가 시 -> 스킵 안 함(shouldSkip=false)
    await writeFile(path.join(tmpRepo, "dirty.txt"), "dirty\n");
    assert.equal(evaluateWeeklyOpsPrecheck({ repoPath: tmpRepo }).shouldSkip, false);

    // 최근 커밋 발생 시 -> 스킵 안 함(shouldSkip=false)
    execFileSync("git", ["add", "."], { cwd: tmpRepo });
    execFileSync("git", ["commit", "-m", "feat: recent change"], { cwd: tmpRepo });
    assert.equal(evaluateWeeklyOpsPrecheck({ repoPath: tmpRepo }).shouldSkip, false);
  } finally {
    await rm(tmpRepo, { recursive: true, force: true });
  }
});

test("6. ci-failed 결정론 가드(Fail-Closed): defaultBranch 누락·기본 브랜치·종료 워커·만료 watch-pr·고아 실패는 RUN, 활성 working 워커 또는 유효 watch-pr만 SKIP한다", () => {
  // 1) defaultBranch 미전달 시 Fail-Closed -> RUN
  const missingDefault = evaluateCiFailedPrecheck({
    branch: "feat/item547-opt",
    hasLiveActiveWorker: true,
    hasMatchingActiveWatchPr: true,
  });
  assert.equal(missingDefault.decision, "RUN");
  assert.equal(missingDefault.shouldSkip, false);

  // 2) 기본 브랜치 실패는 활성 워커/watch-pr 여부와 무관하게 항상 RUN
  const mainFail = evaluateCiFailedPrecheck({
    branch: "main",
    defaultBranch: "main",
    hasLiveActiveWorker: true,
    hasMatchingActiveWatchPr: true,
  });
  assert.equal(mainFail.decision, "RUN");
  assert.equal(mainFail.shouldSkip, false);

  const refsHeadMaster = evaluateCiFailedPrecheck({
    branch: "refs/heads/master",
    defaultBranch: "master",
    hasLiveActiveWorker: true,
    hasMatchingActiveWatchPr: false,
  });
  assert.equal(refsHeadMaster.decision, "RUN");
  assert.equal(refsHeadMaster.shouldSkip, false);

  // 3) 비기본 브랜치에서 활성 working 워커 또는 유효 matching watch-pr 확인 시 -> SKIP
  const managedWorker = evaluateCiFailedPrecheck({
    branch: "feat/item547-opt",
    defaultBranch: "master",
    hasLiveActiveWorker: true,
    workerState: "working",
    hasMatchingActiveWatchPr: false,
  });
  assert.equal(managedWorker.decision, "SKIP");
  assert.equal(managedWorker.shouldSkip, true);

  const managedWatch = evaluateCiFailedPrecheck({
    branch: "fix/ci-retry",
    defaultBranch: "main",
    hasLiveActiveWorker: false,
    hasMatchingActiveWatchPr: true,
    watchPrExpired: false,
  });
  assert.equal(managedWatch.decision, "SKIP");
  assert.equal(managedWatch.shouldSkip, true);

  // 4) 멈춘/종료된 워커(stopped/failed/waiting) 또는 만료된 watch-pr은 Fail-Closed -> RUN
  const stoppedWorker = evaluateCiFailedPrecheck({
    branch: "feat/stalled",
    defaultBranch: "main",
    hasLiveActiveWorker: true,
    workerState: "stopped",
    hasMatchingActiveWatchPr: false,
  });
  assert.equal(stoppedWorker.decision, "RUN");
  assert.equal(stoppedWorker.shouldSkip, false);

  const expiredWatch = evaluateCiFailedPrecheck({
    branch: "feat/expired-watch",
    defaultBranch: "main",
    hasLiveActiveWorker: false,
    hasMatchingActiveWatchPr: true,
    watchPrExpired: true,
  });
  assert.equal(expiredWatch.decision, "RUN");
  assert.equal(expiredWatch.shouldSkip, false);

  // 5) 관리 주체 없는 고아(orphan) 실패 및 모호 입력 -> RUN
  const orphan = evaluateCiFailedPrecheck({
    branch: "feat/orphan-branch",
    defaultBranch: "main",
    hasLiveActiveWorker: false,
    hasMatchingActiveWatchPr: false,
  });
  assert.equal(orphan.decision, "RUN");
  assert.equal(orphan.shouldSkip, false);

  const emptyFailClosed = evaluateCiFailedPrecheck({});
  assert.equal(emptyFailClosed.decision, "RUN");
  assert.equal(emptyFailClosed.shouldSkip, false);

  // 6) CLI 서브커맨드(위치 인자 + --mode) 종료 코드 및 JSON 출력 검증
  const cliSkip = spawnSync(
    process.execPath,
    [
      PRECHECK_CLI,
      "ci-failed",
      "--state",
      JSON.stringify({
        branch: "feat/work",
        defaultBranch: "master",
        hasLiveActiveWorker: true,
        workerState: "working",
        hasMatchingActiveWatchPr: false,
      }),
      "--compact",
    ],
    { encoding: "utf8" }
  );
  assert.equal(cliSkip.status, 1);
  assert.equal(JSON.parse(cliSkip.stdout.trim()).decision, "SKIP");

  const cliRunDefault = spawnSync(
    process.execPath,
    [
      PRECHECK_CLI,
      "--mode",
      "ci-failed",
      "--branch",
      "master",
      "--default-branch",
      "master",
      "--has-live-active-worker",
      "--compact",
    ],
    { encoding: "utf8" }
  );
  assert.equal(cliRunDefault.status, 0);
  assert.equal(JSON.parse(cliRunDefault.stdout.trim()).decision, "RUN");

  const cliRunExpired = spawnSync(
    process.execPath,
    [
      PRECHECK_CLI,
      "ci-failed",
      "--branch",
      "feat/expired",
      "--default-branch",
      "master",
      "--has-matching-active-watch-pr",
      "--watch-pr-expired",
      "--compact",
    ],
    { encoding: "utf8" }
  );
  assert.equal(cliRunExpired.status, 0);
  assert.equal(JSON.parse(cliRunExpired.stdout.trim()).decision, "RUN");
});

test("7. pr-opened 결정론 가드: CLOSED/MERGED 또는 이미 감사된 headRefOid는 SKIP, 신규 오픈 PR은 RUN으로 판정한다", () => {
  // 1) CLOSED / MERGED 상태 -> SKIP
  const closed = evaluatePrOpenedPrecheck({
    repo: "krdn/gon-orca-bots",
    prNumber: 17,
    headRefOid: "abcdef1234567890",
    state: "CLOSED",
    alreadyAuditedOids: [],
  });
  assert.equal(closed.decision, "SKIP");
  assert.equal(closed.shouldSkip, true);

  const merged = evaluatePrOpenedPrecheck({
    repo: "krdn/gon-orca-bots",
    prNumber: 17,
    headRefOid: "abcdef1234567890",
    state: "merged",
    alreadyAuditedOids: [],
  });
  assert.equal(merged.decision, "SKIP");
  assert.equal(merged.shouldSkip, true);

  // 2) 동일 headRefOid(전체 또는 7자 이상 접두) 이미 감사됨 -> SKIP
  const dupExact = evaluatePrOpenedPrecheck({
    repo: "krdn/gon-orca-bots",
    prNumber: 17,
    headRefOid: "abcdef1234567890abcdef1234567890abcdef12",
    state: "OPEN",
    alreadyAuditedOids: ["ABCDEF1234567890ABCDEF1234567890ABCDEF12"],
  });
  assert.equal(dupExact.decision, "SKIP");
  assert.equal(dupExact.shouldSkip, true);

  const dupPrefix = evaluatePrOpenedPrecheck({
    repo: "krdn/gon-orca-bots",
    prNumber: 17,
    headRefOid: "abcdef1234567890",
    state: "OPEN",
    alreadyAuditedOids: ["abcdef1"],
  });
  assert.equal(dupPrefix.decision, "SKIP");
  assert.equal(dupPrefix.shouldSkip, true);

  // 3) 신규 OPEN PR + 미감사 OID -> RUN
  const fresh = evaluatePrOpenedPrecheck({
    repo: "krdn/gon-orca-bots",
    prNumber: 17,
    headRefOid: "9999999abcdef1234567",
    state: "OPEN",
    alreadyAuditedOids: ["1111111abcdef1234567"],
  });
  assert.equal(fresh.decision, "RUN");
  assert.equal(fresh.shouldSkip, false);

  // 4) CLI 서브커맨드(위치 인자 + --mode) 종료 코드 및 JSON 출력 검증
  const cliSkip = spawnSync(
    process.execPath,
    [
      PRECHECK_CLI,
      "pr-opened",
      "--repo",
      "krdn/gon-orca-bots",
      "--pr",
      "17",
      "--head-ref-oid",
      "abcdef1234567890",
      "--pr-state",
      "OPEN",
      "--already-audited-oids",
      "abcdef1234567890,0000000111111111",
      "--compact",
    ],
    { encoding: "utf8" }
  );
  assert.equal(cliSkip.status, 1);
  assert.equal(JSON.parse(cliSkip.stdout.trim()).decision, "SKIP");

  const cliRun = spawnSync(
    process.execPath,
    [
      PRECHECK_CLI,
      "--mode",
      "pr-opened",
      "--state",
      JSON.stringify({
        repo: "krdn/gon-orca-bots",
        prNumber: 18,
        headRefOid: "fedcba9876543210",
        state: "OPEN",
        alreadyAuditedOids: ["1234567890abcdef"],
      }),
      "--compact",
    ],
    { encoding: "utf8" }
  );
  assert.equal(cliRun.status, 0);
  assert.equal(JSON.parse(cliRun.stdout.trim()).decision, "RUN");
});

test("8. [#13] 고정 2026·2027 KRX 달력 픽스처 전용 2028 연도 만료 Fail-Open 및 --holidays-file 옵션을 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "krx-2028-fixture-"));
  const calendarPath = path.join(tmpDir, "krx-calendar.ts");
  const customHolidaysPath = path.join(tmpDir, "custom-holidays.ts");
  try {
    await writeFile(calendarPath, MULTI_YEAR_KRX_CALENDAR_TS, "utf8");
    await writeFile(customHolidaysPath, MULTI_YEAR_HOLIDAYS_DATA_TS, "utf8");

    const apiExpired = evaluateKrxTradingDayPrecheck({
      isoDate: "2028-01-03",
      calendarPath,
      holidaysPath: customHolidaysPath,
    });
    assert.equal(apiExpired.shouldSkip, false);
    assert.match(apiExpired.reason, /연도 만료/);
    assert.match(apiExpired.reason, /Fail-Open/);
    assert.match(apiExpired.reason, /스냅샷=2026,2027/);

    const cliExpired = spawnSync(
      process.execPath,
      [
        PRECHECK_CLI,
        "--mode",
        "krx-trading-day",
        "--date",
        "2028-01-03",
        "--calendar-file",
        calendarPath,
        "--holidays-file",
        customHolidaysPath,
        "--compact",
      ],
      { encoding: "utf8" }
    );
    assert.equal(cliExpired.status, 0);
    const expiredJson = JSON.parse(cliExpired.stdout.trim());
    assert.equal(expiredJson.shouldSkip, false);
    assert.match(expiredJson.reason, /연도 만료/);

    const cliHoliday = spawnSync(
      process.execPath,
      [
        PRECHECK_CLI,
        "--mode",
        "krx-trading-day",
        "--date",
        "2027-01-01",
        "--calendar-file",
        calendarPath,
        "--holidays-file",
        customHolidaysPath,
        "--compact",
      ],
      { encoding: "utf8" }
    );
    assert.equal(cliHoliday.status, 1);
    const holidayJson = JSON.parse(cliHoliday.stdout.trim());
    assert.equal(holidayJson.shouldSkip, true);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
