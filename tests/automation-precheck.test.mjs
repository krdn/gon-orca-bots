import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  DEFAULT_CALENDAR_PATH,
  evaluateKrxTradingDayPrecheck,
  evaluateWeeklyOpsPrecheck,
} from "../src/automation-precheck.mjs";

const FIXTURE_KRX_CALENDAR_TS = [
  "export const isCalendarSnapshotFresh = (year: number) => year === 2026;",
  "const holidays = new Set('0101 0302 0505 0817 1005 1009 1225 1231'.split(' '));",
  "",
].join("\n");

async function withFallbackCalendar(fn) {
  if (existsSync(DEFAULT_CALENDAR_PATH)) {
    return fn(DEFAULT_CALENDAR_PATH);
  }
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "krx-cal-fixture-"));
  const calPath = path.join(tmpDir, "krx-calendar.ts");
  try {
    await writeFile(calPath, FIXTURE_KRX_CALENDAR_TS, "utf8");
    return await fn(calPath);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
}

test("1. KRX 평일 정규 거래일(2026-11-27 금요일)은 shouldSkip=false를 반환한다", async () => {
  await withFallbackCalendar((calendarPath) => {
    const res = evaluateKrxTradingDayPrecheck({ isoDate: "2026-11-27", calendarPath });
    assert.equal(res.shouldSkip, false);
  });
});

test("2. KRX 확정 휴장일(2026-12-25 성탄절, 2026-12-31 연말 휴장)과 주말은 shouldSkip=true를 반환한다", async () => {
  await withFallbackCalendar((calendarPath) => {
    assert.equal(evaluateKrxTradingDayPrecheck({ isoDate: "2026-12-25", calendarPath }).shouldSkip, true);
    assert.equal(evaluateKrxTradingDayPrecheck({ isoDate: "2026-12-31", calendarPath }).shouldSkip, true);
    assert.equal(evaluateKrxTradingDayPrecheck({ isoDate: "2026-11-28", calendarPath }).shouldSkip, true);
  });
});

test("3. 달력 스냅샷 연도 만료(2027년)나 파일 부재 시에는 절대 스킵하지 않고 Fail-Open(shouldSkip=false)한다", async () => {
  await withFallbackCalendar((calendarPath) => {
    const expired = evaluateKrxTradingDayPrecheck({ isoDate: "2027-01-01", calendarPath });
    assert.equal(expired.shouldSkip, false);
    assert.match(expired.reason, /연도 만료/);
  });

  const missing = evaluateKrxTradingDayPrecheck({
    isoDate: "2026-12-25",
    calendarPath: "/nonexistent/krx-calendar.ts",
  });
  assert.equal(missing.shouldSkip, false);
});

test("4. 주간 점검 precheck는 7일 커밋 0건 + 클린 트리 + 유효 project-map일 때만 스킵하고 변경 시 실행한다", async () => {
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
