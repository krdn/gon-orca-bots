import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  collectFleetDigest,
  collectProjectBrief,
  detectSecretPatterns,
  evaluateHeartbeats,
  evaluatePortfolio,
  loadPortfolioConfig,
  redactSensitiveText,
  renderBriefMarkdown,
  renderDigestMarkdown,
  runCli,
  runWatchdog,
  validateJobId,
  writeHeartbeatReceipt,
} from "../src/fleet-digest.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

const FIXED_NOW_ISO = "2026-12-29T09:00:00.000Z";
const FIXED_NOW_MS = Date.parse(FIXED_NOW_ISO);

/**
 * 결정적 CLI 모의 실행기를 생성한다.
 * @param {(cmd: string, args: string[]) => { ok: boolean, status?: number, stdout?: string, stderr?: string, error?: string | null }} handler
 */
function createMockRunner(handler) {
  return (cmd, args) => {
    const normalizedCmd = path.basename(cmd);
    const res = handler(normalizedCmd, args);
    return {
      ok: Boolean(res.ok),
      status: res.status ?? (res.ok ? 0 : 1),
      stdout: res.stdout ?? "",
      stderr: res.stderr ?? "",
      error: res.error ?? (res.ok ? null : "mock failure"),
      timedOut: false,
    };
  };
}

/**
 * 임시 Git 저장소에서 커밋을 생성한다.
 * @param {string} repoDir
 * @param {string} relFile
 * @param {string} content
 * @param {string} message
 */
async function gitCommitFile(repoDir, relFile, content, message) {
  const abs = path.join(repoDir, relFile);
  await mkdir(path.dirname(abs), { recursive: true });
  await writeFile(abs, content, "utf8");
  execFileSync("git", ["-C", repoDir, "add", relFile], { encoding: "utf8" });
  execFileSync("git", ["-C", repoDir, "commit", "-m", message], { encoding: "utf8" });
}

test("1. heartbeat write는 0600/0700 원자적 기록을 보장하고 경로 탈출·비밀값 패턴·심볼릭 링크를 차단한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fleet-hb-"));
  const hbDir = path.join(tmpDir, "heartbeats");

  try {
    const written = writeHeartbeatReceipt({
      jobId: "daily.hygiene_gate-1",
      exitCode: 0,
      slaHours: 24,
      failCount: 0,
      summary: "일일 위생 점검 통과",
      source: "test-suite",
      heartbeatsDir: hbDir,
      now: FIXED_NOW_MS,
    });

    assert.equal(written.ok, true);
    assert.equal(written.receipt.schemaVersion, 1);
    assert.equal(written.receipt.status, "ok");
    assert.equal(written.receipt.timestamp, FIXED_NOW_ISO);

    const dirMode = statSync(hbDir).mode & 0o777;
    const fileMode = statSync(written.path).mode & 0o777;
    assert.equal(dirMode, 0o700, "heartbeats 디렉터리 권한은 0700이어야 한다");
    assert.equal(fileMode, 0o600, "영수증 파일 권한은 0600이어야 한다");

    // 임시 파일(.tmp-*) 잔여물 0건 검증
    const files = readdirSync(hbDir);
    assert.deepEqual(files, ["daily.hygiene_gate-1.json"]);

    // 경로 탈출 및 비정상 jobId 거부
    const badJobIds = [
      "../escape",
      "../../etc/passwd",
      "dir/sub",
      "dir\\sub",
      "..",
      ".",
      ".hidden",
      "foo..bar",
      "bad\0id",
      "",
    ];
    for (const bad of badJobIds) {
      assert.throws(() => validateJobId(bad), /jobId/);
      assert.throws(
        () => writeHeartbeatReceipt({ jobId: bad, heartbeatsDir: hbDir, now: FIXED_NOW_MS }),
        /jobId/
      );
    }

    // 비밀값·토큰 패턴 쓰기 전 차단 및 원문 비반향 검증
    const secretSamples = [
      "토큰 유출 ghp_1234567890abcdef",
      "OAuth gho_abcdef1234567890",
      "API 키 sk-proj-secret987654",
      "헤더 Authorization: Bearer mySecretJwtToken123",
      "-----BEGIN RSA PRIVATE KEY-----\nMIIE",
    ];
    for (const sample of secretSamples) {
      assert.ok(detectSecretPatterns(sample).length > 0);
      assert.throws(
        () =>
          writeHeartbeatReceipt({
            jobId: "secret-blocked-job",
            summary: sample,
            heartbeatsDir: hbDir,
            now: FIXED_NOW_MS,
          }),
        (err) => {
          assert.equal(err.code, "SECRET_DETECTED");
          assert.equal(err.message.includes("ghp_123456"), false);
          assert.equal(err.message.includes("sk-proj-secret"), false);
          assert.equal(err.message.includes("mySecretJwtToken123"), false);
          return true;
        }
      );
      assert.equal(existsSync(path.join(hbDir, "secret-blocked-job.json")), false);
    }

    // 심볼릭 링크 대상 덮어쓰기 차단
    const outsideFile = path.join(tmpDir, "outside.json");
    writeFileSync(outsideFile, "original", "utf8");
    symlinkSync(outsideFile, path.join(hbDir, "symlink-job.json"));
    assert.throws(
      () =>
        writeHeartbeatReceipt({
          jobId: "symlink-job",
          summary: "attempt overwrite",
          heartbeatsDir: hbDir,
          now: FIXED_NOW_MS,
        }),
      (err) => err.code === "UNSAFE_TARGET_FILE"
    );
    assert.equal(readFileSync(outsideFile, "utf8"), "original");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("2. evaluateHeartbeats는 ok, skipped, failed(exitCode!=0/failCount>0), stale(age>slaHours), missing을 정확히 판정한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fleet-eval-"));
  const hbDir = path.join(tmpDir, "heartbeats");

  try {
    // ok (2시간 전, SLA 24시간)
    writeHeartbeatReceipt({
      jobId: "job-ok",
      exitCode: 0,
      slaHours: 24,
      failCount: 0,
      status: "ok",
      timestamp: new Date(FIXED_NOW_MS - 2 * 3600000).toISOString(),
      heartbeatsDir: hbDir,
    });

    // skipped (1시간 전, SLA 24시간)
    writeHeartbeatReceipt({
      jobId: "job-skipped",
      exitCode: 0,
      slaHours: 24,
      failCount: 0,
      status: "skipped",
      timestamp: new Date(FIXED_NOW_MS - 1 * 3600000).toISOString(),
      heartbeatsDir: hbDir,
    });

    // failed: status=ok라 쓰여도 exitCode=1이면 failed
    writeHeartbeatReceipt({
      jobId: "job-failed-exit",
      exitCode: 1,
      slaHours: 24,
      failCount: 0,
      status: "ok",
      timestamp: new Date(FIXED_NOW_MS - 1 * 3600000).toISOString(),
      heartbeatsDir: hbDir,
    });

    // failed: exitCode=0이어도 failCount=2이면 failed
    writeHeartbeatReceipt({
      jobId: "job-failed-count",
      exitCode: 0,
      slaHours: 24,
      failCount: 2,
      status: "ok",
      timestamp: new Date(FIXED_NOW_MS - 1 * 3600000).toISOString(),
      heartbeatsDir: hbDir,
    });

    // stale: 26시간 경과 > SLA 24시간
    writeHeartbeatReceipt({
      jobId: "job-stale",
      exitCode: 0,
      slaHours: 24,
      failCount: 0,
      status: "ok",
      timestamp: new Date(FIXED_NOW_MS - 26 * 3600000).toISOString(),
      heartbeatsDir: hbDir,
    });

    const evaluated = evaluateHeartbeats({
      heartbeatsDir: hbDir,
      expectedJobs: ["job-ok", "job-missing"],
      now: FIXED_NOW_MS,
    });

    const byId = new Map(evaluated.jobs.map((j) => [j.jobId, j]));
    assert.equal(byId.get("job-ok").evalStatus, "ok");
    assert.equal(byId.get("job-skipped").evalStatus, "skipped");
    assert.equal(byId.get("job-failed-exit").evalStatus, "failed");
    assert.equal(byId.get("job-failed-count").evalStatus, "failed");
    assert.equal(byId.get("job-stale").evalStatus, "stale");
    assert.equal(byId.get("job-missing").evalStatus, "missing");

    assert.equal(evaluated.counts.ok, 1);
    assert.equal(evaluated.counts.skipped, 1);
    assert.equal(evaluated.counts.failed, 2);
    assert.equal(evaluated.counts.stale, 1);
    assert.equal(evaluated.counts.missing, 1);
    assert.equal(evaluated.hasAlerts, true);
    assert.equal(evaluated.ok, false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("3. 거짓 초록(False Green) 방지: Orca run은 completed여도 영수증이 exitCode=1이면 FAILED로 강등하고 페이지네이션·precheck 오류를 감지한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fleet-fg-"));
  const hbDir = path.join(tmpDir, "heartbeats");

  try {
    // Orca run은 completed지만 영수증은 exitCode=1 (거짓 초록)
    writeHeartbeatReceipt({
      jobId: "daily-hygiene-job",
      exitCode: 1,
      slaHours: 24,
      failCount: 1,
      status: "ok",
      summary: "CH001 치명 충돌 1건 발견",
      timestamp: new Date(FIXED_NOW_MS - 1 * 3600000).toISOString(),
      heartbeatsDir: hbDir,
    });

    const runCommand = createMockRunner((cmd, args) => {
      if (cmd === "orca" && args[0] === "automations" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              automations: [
                {
                  id: "auto-1",
                  name: "일일 위생 검사",
                  enabled: true,
                  rrule: "FREQ=DAILY;BYHOUR=8",
                  prompt: "실행 후 fleet-digest.mjs heartbeat write --job daily-hygiene-job 를 호출하라 (원문 저장 금지)",
                },
                {
                  id: "auto-2",
                  name: "PR 오픈 감지",
                  enabled: true,
                  rrule: null,
                  on: [{ source: "github", event: "pr_opened" }],
                },
                {
                  id: "auto-3",
                  name: "사전검사 정상 스킵 작업",
                  enabled: true,
                  rrule: "FREQ=WEEKLY;BYDAY=MO",
                },
                {
                  id: "auto-4",
                  name: "사전검사 타임아웃 작업",
                  enabled: true,
                  rrule: null,
                  once: { by: FIXED_NOW_MS },
                },
              ],
            },
          }),
        };
      }
      if (cmd === "orca" && args[0] === "automations" && args[1] === "runs") {
        const cursorIdx = args.indexOf("--cursor");
        const cursor = cursorIdx !== -1 ? args[cursorIdx + 1] : null;
        if (!cursor) {
          return {
            ok: true,
            stdout: JSON.stringify({
              ok: true,
              result: {
                runs: [
                  {
                    id: "run-1",
                    automationId: "auto-1",
                    status: "completed",
                    startedAt: FIXED_NOW_MS - 1800000,
                    outputSnapshot: { content: "민감한 원문 출력은 저장되면 안 된다" },
                  },
                  {
                    id: "run-2",
                    automationId: "auto-2",
                    status: "dispatch_failed",
                    error: "The bot turn ended with no message",
                    startedAt: FIXED_NOW_MS - 3600000,
                  },
                ],
                nextCursor: "page-2",
              },
            }),
          };
        }
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              runs: [
                {
                  id: "run-3",
                  automationId: "auto-3",
                  status: "skipped_precheck",
                  precheckResult: { exitCode: 1, timedOut: false, error: null },
                  startedAt: FIXED_NOW_MS - 7200000,
                },
                {
                  id: "run-4",
                  automationId: "auto-4",
                  status: "skipped_precheck",
                  precheckResult: { exitCode: null, timedOut: true, error: "timed out" },
                  startedAt: FIXED_NOW_MS - 5400000,
                },
              ],
              nextCursor: null,
            },
          }),
        };
      }
      if (cmd === "orca" && args[0] === "bot" && args[1] === "list") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { bots: [] } }) };
      }
      return { ok: false, error: `unexpected command: ${cmd} ${args.join(" ")}` };
    });

    const digest = collectFleetDigest(
      { heartbeatsDir: hbDir, offline: true, now: FIXED_NOW_MS },
      { runCommand }
    );

    assert.equal(digest.complete, true);
    assert.equal(digest.automations.runPagesFetched, 2, "runs 페이지네이션 2페이지를 모두 수집해야 한다");
    assert.equal(digest.automations.counts.scheduled, 2);
    assert.equal(digest.automations.counts.event, 1);
    assert.equal(digest.automations.counts.once, 1);
    assert.equal(digest.automations.counts.falseGreen, 1);

    const auto1 = digest.automations.scheduled.find((a) => a.id === "auto-1");
    assert.equal(auto1.runStatus, "completed");
    assert.equal(auto1.effectiveStatus, "FAILED");
    assert.equal(auto1.falseGreenDetected, true);

    const auto3 = digest.automations.scheduled.find((a) => a.id === "auto-3");
    assert.equal(auto3.effectiveStatus, "SKIPPED_PRECHECK");

    const auto4 = digest.automations.once.find((a) => a.id === "auto-4");
    assert.equal(auto4.effectiveStatus, "PRECHECK_ERROR");
    assert.equal(auto4.precheckTimedOut, true);

    const alertCodes = digest.alerts.map((a) => a.code);
    assert.ok(alertCodes.includes("FALSE_GREEN_HEARTBEAT_FAILED"));
    assert.ok(alertCodes.includes("AUTOMATION_DISPATCH_FAILED"));
    assert.ok(alertCodes.includes("PRECHECK_TIMEOUT"));

    // 프롬프트·출력 스냅샷 원문 미저장 검증
    const serialized = JSON.stringify(digest);
    assert.equal(serialized.includes("원문 저장 금지"), false);
    assert.equal(serialized.includes("민감한 원문 출력은 저장되면 안 된다"), false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("4. 전 봇 Needs you 집계는 uid 중복을 제거하고 본문을 배제하며 조회 실패 봇을 unknownSources로 전파한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fleet-ny-"));
  const hbDir = path.join(tmpDir, "heartbeats");

  try {
    const runCommand = createMockRunner((cmd, args) => {
      if (cmd === "orca" && args[0] === "automations" && args[1] === "list") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { automations: [] } }) };
      }
      if (cmd === "orca" && args[0] === "automations" && args[1] === "runs") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { runs: [], nextCursor: null } }) };
      }
      if (cmd === "orca" && args[0] === "bot" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              bots: [
                { id: "b1", name: "dev-orchestrator", paused: false },
                { id: "b2", name: "decision-arbiter", paused: false },
                { id: "b3", name: "broken-bot", paused: false },
              ],
            },
          }),
        };
      }
      if (cmd === "orca" && args[0] === "bot" && args[1] === "item") {
        const botName = args[args.indexOf("--bot") + 1];
        if (botName === "dev-orchestrator") {
          return {
            ok: true,
            stdout: JSON.stringify({
              ok: true,
              result: {
                items: [
                  {
                    uid: "uid-shared-1",
                    number: 101,
                    title: "PR #43 병합 승인 대기",
                    description: "절대 저장되면 안 되는 상세 본문 1",
                    question: "절대 저장되면 안 되는 프롬프트 질문 1",
                    createdAt: FIXED_NOW_MS - 30 * 3600000,
                    updatedAt: FIXED_NOW_MS - 1 * 3600000,
                  },
                  {
                    uid: "uid-only-orch",
                    number: 102,
                    title: "신규 릴리스 확인",
                    description: "상세 본문 2",
                    createdAt: FIXED_NOW_MS - 3 * 3600000,
                    updatedAt: FIXED_NOW_MS - 2 * 3600000,
                  },
                ],
                nextCursor: null,
              },
            }),
          };
        }
        if (botName === "decision-arbiter") {
          return {
            ok: true,
            stdout: JSON.stringify({
              ok: true,
              result: {
                items: [
                  {
                    uid: "uid-shared-1",
                    number: 101,
                    title: "PR #43 병합 승인 대기 (중복)",
                    description: "중복 본문",
                    createdAt: FIXED_NOW_MS - 30 * 3600000,
                  },
                ],
                nextCursor: null,
              },
            }),
          };
        }
        if (botName === "broken-bot") {
          return { ok: false, status: 1, error: "bot IPC timeout" };
        }
      }
      return { ok: false, error: `unexpected: ${cmd} ${args.join(" ")}` };
    });

    const digest = collectFleetDigest(
      { heartbeatsDir: hbDir, offline: true, now: FIXED_NOW_MS },
      { runCommand }
    );

    assert.equal(digest.needsYou.botsDiscovered, 3);
    assert.equal(digest.needsYou.botsQueried, 2);
    assert.equal(digest.needsYou.totalCount, 2, "uid-shared-1 중복이 제거되어 총 2건이어야 한다");
    assert.equal(digest.complete, false, "일부 봇 조회 실패 시 complete=false여야 한다");
    assert.ok(
      digest.unknownSources.some((u) => u.source === "orca.bot.item.list" && u.target === "broken-bot")
    );

    // 30시간 경과 아이템 장기 대기 경보 확인
    assert.ok(digest.alerts.some((a) => a.code === "NEEDS_YOU_STALE"));

    // 본문/질문 원문 저장 금지 확인
    for (const item of digest.needsYou.items) {
      assert.equal("description" in item, false);
      assert.equal("question" in item, false);
    }
    const serialized = JSON.stringify(digest);
    assert.equal(serialized.includes("절대 저장되면 안 되는"), false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("5. 2축 포트폴리오: 60일 휴면 Live-Exposed는 보안 노출을 유지하고, 30일 휴면 non-runtime만 LRU 접기하며, 활성 4개 시 WIP 소프트 경고를 발생시킨다", async () => {
  const portfolioPath = path.join(REPO_ROOT, "profiles/live-exposed-portfolio.json");
  const rawPortfolioText = readFileSync(portfolioPath, "utf8");

  // 민감 사설 IP·로컬 홈 경로 하드코딩 0건 확인
  assert.equal(/192\.168\.\d+\.\d+/.test(rawPortfolioText), false);
  assert.equal(/\/home\/gon/.test(rawPortfolioText), false);

  const cfg = loadPortfolioConfig({ portfolioPath });
  assert.equal(cfg.schemaVersion, 1);
  assert.equal(cfg.exposure["live-exposed"].repos.length, 12);
  assert.equal(cfg.exposure["local-runtime"].repos.length, 4);
  assert.equal(cfg.exposure["static-public"].repos.length, 1);
  assert.equal(cfg.exposure["non-runtime"].repos.length, 5);
  assert.equal(cfg.codingPolicy.activeFeatureSoftCap, 2);
  assert.equal(cfg.codingPolicy.hotfixFastLaneSoftCap, 1);
  assert.equal(cfg.codingPolicy.lruAutoFoldDays, 14);

  const evaluated = evaluatePortfolio(cfg, {
    now: FIXED_NOW_MS,
    repoActivity: {
      // 60일 미커밋 live-exposed -> securityVisible=true, lruFolded=false 유지!
      "krdn/gon-stock03": { dormantDays: 60 },
      // 45일 미커밋 local-runtime -> securityVisible=true, lruFolded=false 유지!
      "krdn/gon-ai-talent-forge": { dormantDays: 45 },
      // 30일 미커밋 non-runtime -> 14일 LRU 접기 대상!
      "krdn/gon-alpha-forge": { dormantDays: 30 },
      // 최근 14일 내 활성 저장소 4개 (> 소프트 상한 2+1=3)
      "krdn/home-krdn": { dormantDays: 1 },
      "krdn/ai-dev-atlas": { dormantDays: 3 },
      "krdn/gon-orca-bots": { dormantDays: 5 },
      "krdn/orca-chat-tts": { dormantDays: 10 },
    },
  });

  const byRepo = new Map(evaluated.repos.map((r) => [r.repo, r]));

  const stock03 = byRepo.get("krdn/gon-stock03");
  assert.equal(stock03.exposure, "live-exposed");
  assert.equal(stock03.securityVisible, true, "60일 휴면 live-exposed도 보안 경보가 항상 노출되어야 한다");
  assert.equal(stock03.lruFolded, false);
  assert.equal(stock03.codingDormant, true);

  const talentForge = byRepo.get("krdn/gon-ai-talent-forge");
  assert.equal(talentForge.exposure, "local-runtime");
  assert.equal(talentForge.securityVisible, true, "local-runtime도 보안 경보가 항상 노출되어야 한다");
  assert.equal(talentForge.lruFolded, false);

  const alphaForge = byRepo.get("krdn/gon-alpha-forge");
  assert.equal(alphaForge.exposure, "non-runtime");
  assert.equal(alphaForge.lruFolded, true, "30일 휴면 non-runtime은 14일 LRU 접기 대상이어야 한다");
  assert.equal(alphaForge.securityVisible, false);

  assert.deepEqual(evaluated.lruFoldedRepos, ["krdn/gon-alpha-forge"]);
  assert.equal(evaluated.activeCount, 4);
  assert.equal(evaluated.wipSoftCapExceeded, true, "활성 4개 > 소프트 상한 3(2+1)이면 경고가 true여야 한다");
  assert.ok(evaluated.wipWarning && evaluated.wipWarning.includes("4개"));

  // Fail-Closed 변조 방어: 커스텀 설정에서 live-exposed suppressSecurityAlerts=true 시도 시 강제 false 보정
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fleet-pf-"));
  try {
    const tamperedPath = path.join(tmpDir, "tampered-portfolio.json");
    const tampered = JSON.parse(rawPortfolioText);
    tampered.exposure["live-exposed"].suppressSecurityAlerts = true;
    writeFileSync(tamperedPath, JSON.stringify(tampered), "utf8");
    const loadedTampered = loadPortfolioConfig({ portfolioPath: tamperedPath });
    assert.equal(loadedTampered.exposure["live-exposed"].suppressSecurityAlerts, false);
    assert.ok(loadedTampered.policyWarnings.length >= 1);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("6. brief는 --repo 미지정 시 exit 2(explicit_repo_required)로 즉시 차단하고 STATE.md 3커밋 초과 시 STALE 워터마크를 감지한다", async () => {
  // 1) --repo 미지정 시 기본 폴백(gon-stock03 등) 금지 검증
  const missingRes = collectProjectBrief({ offline: true });
  assert.equal(missingRes.ok, false);
  assert.equal(missingRes.exitCode, 2);
  assert.equal(missingRes.errorCode, "explicit_repo_required");

  const cliOut = [];
  const cliCode = runCli(["brief", "--require-explicit", "--offline", "--compact"], {
    stdout: (s) => cliOut.push(s),
    stderr: (s) => cliOut.push(s),
  });
  assert.equal(cliCode, 2);
  const parsedErr = JSON.parse(cliOut[0]);
  assert.equal(parsedErr.errorCode, "explicit_repo_required");

  // 2) 임시 Git 저장소에서 STATE.md 2커밋 지연(FRESH) vs 4커밋 지연(STALE) 검증
  const tmpRepo = await mkdtemp(path.join(os.tmpdir(), "gon-fleet-brief-git-"));
  try {
    execFileSync("git", ["init", "-b", "main", tmpRepo], { encoding: "utf8" });
    execFileSync("git", ["-C", tmpRepo, "config", "user.email", "test@local.invalid"], { encoding: "utf8" });
    execFileSync("git", ["-C", tmpRepo, "config", "user.name", "Fleet Test"], { encoding: "utf8" });

    await gitCommitFile(tmpRepo, "STATE.md", "# 상태\n초기 기록\n", "docs: add initial STATE.md");
    await gitCommitFile(tmpRepo, "a.txt", "1\n", "feat: commit 1 after state");
    await gitCommitFile(tmpRepo, "b.txt", "2\n", "feat: commit 2 after state");

    const freshBrief = collectProjectBrief({
      repo: "krdn/demo-service",
      repoPath: tmpRepo,
      offline: true,
      now: FIXED_NOW_MS,
    });
    assert.equal(freshBrief.ok, true);
    assert.equal(freshBrief.git.available, true);
    assert.equal(freshBrief.git.branch, "main");
    assert.equal(freshBrief.stateWatermark, "FRESH");
    assert.equal(freshBrief.stateDrift.behindCommits, 2);
    assert.equal(freshBrief.stateDrift.stateFile, "STATE.md");
    assert.equal(freshBrief.github.status, "unknown");

    // 2커밋 추가 -> 총 4커밋 뒤처짐(>3) -> STALE 감지
    await gitCommitFile(tmpRepo, "c.txt", "3\n", "feat: commit 3 after state");
    await gitCommitFile(tmpRepo, "d.txt", "4\n", "feat: commit 4 after state");

    const staleBrief = collectProjectBrief({
      repo: "krdn/demo-service",
      repoPath: tmpRepo,
      offline: true,
      now: FIXED_NOW_MS,
    });
    assert.equal(staleBrief.ok, true);
    assert.equal(staleBrief.stateWatermark, "STALE");
    assert.equal(staleBrief.stateDrift.behindCommits, 4);
    assert.ok(staleBrief.stateDrift.warning && staleBrief.stateDrift.warning.includes("4커밋"));

    const md = renderBriefMarkdown(staleBrief);
    assert.ok(md.includes("**STALE**"));
    assert.ok(md.includes("지연 커밋=4"));

    // 3) .project-atlas 연계 확인 (현재 저장소 대상, <= 2KB, hardGate 우선)
    const atlasBrief = collectProjectBrief({
      repo: "krdn/gon-orca-bots",
      repoPath: REPO_ROOT,
      offline: true,
      now: FIXED_NOW_MS,
    });
    assert.equal(atlasBrief.ok, true);
    assert.equal(atlasBrief.atlas.available, true);
    assert.ok(atlasBrief.atlas.bytes <= 2048);
    assert.ok(atlasBrief.atlas.hardGateNodes.length > 0);
  } finally {
    await rm(tmpRepo, { recursive: true, force: true });
  }
});

test("7. 비식별 마스킹 가드는 사설 IP·로컬 홈 경로·토큰 문자열을 마크다운 요약에서 0건 노출로 차단한다", async () => {
  const sample =
    "호스트 192.168.0.5 / 10.20.30.40 / 172.16.5.9 / 172.31.0.1 (공개 8.8.8.8, 172.32.0.1, v10.2.3) " +
    "경로 /home/gon/orca/secret 및 /Users/alice/dev " +
    "키 ghp_abc123456789 gho_xyz987654321 sk-ant-secret999 Bearer topSecretBearerToken";

  const masked = redactSensitiveText(sample);
  assert.equal(masked.includes("192.168.0.5"), false);
  assert.equal(masked.includes("10.20.30.40"), false);
  assert.equal(masked.includes("172.16.5.9"), false);
  assert.equal(masked.includes("172.31.0.1"), false);
  assert.equal(masked.includes("/home/gon"), false);
  assert.equal(masked.includes("/Users/alice"), false);
  assert.equal(masked.includes("ghp_abc123456789"), false);
  assert.equal(masked.includes("gho_xyz987654321"), false);
  assert.equal(masked.includes("sk-ant-secret999"), false);
  assert.equal(masked.includes("topSecretBearerToken"), false);

  assert.ok(masked.includes("[REDACTED_IP]"));
  assert.ok(masked.includes("~/orca/secret"));
  assert.ok(masked.includes("~/dev"));
  assert.ok(masked.includes("[REDACTED_SECRET]"));
  // 공개 IP와 버전 문자열은 불필요하게 훼손되지 않아야 함
  assert.ok(masked.includes("8.8.8.8"));
  assert.ok(masked.includes("172.32.0.1"));
  assert.ok(masked.includes("v10.2.3"));

  // 다이제스트 마크다운 출력에서 민감정보 0건 노출 End-to-End 검증
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fleet-redact-"));
  const hbDir = path.join(tmpDir, "heartbeats");
  try {
    const runCommand = createMockRunner((cmd, args) => {
      if (cmd === "orca" && args[0] === "automations" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              automations: [
                {
                  id: "auto-sec",
                  name: "192.168.0.5 주간 점검 (/home/gon/work)",
                  enabled: true,
                  rrule: "FREQ=WEEKLY",
                },
              ],
            },
          }),
        };
      }
      if (cmd === "orca" && args[0] === "automations" && args[1] === "runs") {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              runs: [
                {
                  id: "run-sec",
                  automationId: "auto-sec",
                  status: "dispatch_failed",
                  error: "failed at /home/gon/run with ghp_leakedToken12345 and Bearer secretVal999",
                  startedAt: FIXED_NOW_MS - 1000,
                },
              ],
              nextCursor: null,
            },
          }),
        };
      }
      if (cmd === "orca" && args[0] === "bot" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({ ok: true, result: { bots: [{ id: "b1", name: "dev-core" }] } }),
        };
      }
      if (cmd === "orca" && args[0] === "bot" && args[1] === "item") {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              items: [
                {
                  uid: "u-sec",
                  number: 77,
                  title: "키 sk-leakedKey999 및 192.168.0.5 확인",
                  createdAt: FIXED_NOW_MS - 1000,
                },
              ],
            },
          }),
        };
      }
      return { ok: false, error: "unexpected" };
    });

    const digest = collectFleetDigest(
      { heartbeatsDir: hbDir, offline: true, redact: true, now: FIXED_NOW_MS },
      { runCommand }
    );
    const md = renderDigestMarkdown(digest, { redact: true });

    assert.equal(md.includes("192.168.0.5"), false);
    assert.equal(md.includes("/home/gon"), false);
    assert.equal(md.includes("ghp_leakedToken12345"), false);
    assert.equal(md.includes("sk-leakedKey999"), false);
    assert.equal(md.includes("secretVal999"), false);
    assert.ok(md.includes("[REDACTED_IP]"));
    assert.ok(md.includes("[REDACTED_SECRET]"));
    assert.ok(md.includes("~/work"));

    // --no-redact 명시 시 로컬 원본 확인 허용
    const rawDigest = collectFleetDigest(
      { heartbeatsDir: hbDir, offline: true, redact: false, now: FIXED_NOW_MS },
      { runCommand }
    );
    const rawMd = renderDigestMarkdown(rawDigest, { redact: false });
    assert.ok(rawMd.includes("192.168.0.5"));
    assert.ok(rawMd.includes("/home/gon/work"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("8. watchdog 종료 코드 계약: 정상 0, 영수증 실패/지연·보안 PR 방치 1, 조회 실패 불완전 2(Fail-Closed)", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fleet-wd-"));
  const hbDir = path.join(tmpDir, "heartbeats");

  try {
    writeHeartbeatReceipt({
      jobId: "nightly-audit",
      exitCode: 0,
      slaHours: 24,
      failCount: 0,
      status: "ok",
      timestamp: new Date(FIXED_NOW_MS - 2 * 3600000).toISOString(),
      heartbeatsDir: hbDir,
    });

    const healthyRunner = createMockRunner((cmd, args) => {
      if (cmd === "orca" && args[0] === "automations" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              automations: [{ id: "nightly-audit", name: "야간 감사", enabled: true, rrule: "FREQ=DAILY" }],
            },
          }),
        };
      }
      if (cmd === "orca" && args[0] === "automations" && args[1] === "runs") {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              runs: [{ id: "r1", automationId: "nightly-audit", status: "completed", startedAt: FIXED_NOW_MS - 7200000 }],
              nextCursor: null,
            },
          }),
        };
      }
      if (cmd === "orca" && args[0] === "bot" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({ ok: true, result: { bots: [{ id: "b1", name: "dev-orchestrator" }] } }),
        };
      }
      if (cmd === "orca" && args[0] === "bot" && args[1] === "item") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { items: [], nextCursor: null } }) };
      }
      return { ok: false, error: "unexpected" };
    });

    // 케이스 A: 정상 및 완전 조회 -> exit 0
    const out0 = [];
    const code0 = runCli(
      ["watchdog", "--offline", "--expected-jobs", "nightly-audit", "--heartbeats-dir", hbDir, "--compact"],
      { stdout: (s) => out0.push(s), stderr: (s) => out0.push(s) },
      { runCommand: healthyRunner, now: FIXED_NOW_MS }
    );
    assert.equal(code0, 0);
    const parsed0 = JSON.parse(out0[0]);
    assert.equal(parsed0.status, "OK");
    assert.equal(parsed0.complete, true);

    // 케이스 B-1: 필수 영수증 누락 -> exit 1
    const wdMissing = runWatchdog(
      { offline: true, expectedJobs: ["nightly-audit", "missing-sla-job"], heartbeatsDir: hbDir, now: FIXED_NOW_MS },
      { runCommand: healthyRunner }
    );
    assert.equal(wdMissing.exitCode, 1);
    assert.equal(wdMissing.status, "ALERT");
    assert.equal(wdMissing.complete, true);
    assert.ok(wdMissing.summary.includes("경보"));

    // 케이스 B-2: 영수증 SLA 지연(stale) -> exit 1
    writeHeartbeatReceipt({
      jobId: "nightly-audit",
      exitCode: 0,
      slaHours: 12,
      failCount: 0,
      status: "ok",
      timestamp: new Date(FIXED_NOW_MS - 20 * 3600000).toISOString(),
      heartbeatsDir: hbDir,
    });
    const wdStale = runWatchdog(
      { offline: true, expectedJobs: ["nightly-audit"], heartbeatsDir: hbDir, now: FIXED_NOW_MS },
      { runCommand: healthyRunner }
    );
    assert.equal(wdStale.exitCode, 1);
    assert.equal(wdStale.status, "ALERT");

    // 케이스 B-3: 온라인 Live-Exposed 보안 PR 방치 -> exit 1
    writeHeartbeatReceipt({
      jobId: "nightly-audit",
      exitCode: 0,
      slaHours: 24,
      failCount: 0,
      status: "ok",
      timestamp: new Date(FIXED_NOW_MS - 1 * 3600000).toISOString(),
      heartbeatsDir: hbDir,
    });
    const onlineSecPrRunner = createMockRunner((cmd, args) => {
      if (cmd === "orca") return healthyRunner(cmd, args);
      if (cmd === "gh" && args[0] === "pr") {
        return {
          ok: true,
          stdout: JSON.stringify([
            {
              number: 99,
              title: "Bump openssl from 1.0 to 1.1 (security)",
              author: { login: "dependabot[bot]" },
              labels: [{ name: "security" }],
              createdAt: new Date(FIXED_NOW_MS - 48 * 3600000).toISOString(),
              isDraft: false,
            },
          ]),
        };
      }
      if (cmd === "gh" && args[0] === "issue") {
        return { ok: true, stdout: "[]" };
      }
      return { ok: false, error: "unexpected" };
    });
    const wdSecPr = runWatchdog(
      {
        offline: false,
        githubRepos: ["krdn/gon-stock03"],
        expectedJobs: ["nightly-audit"],
        heartbeatsDir: hbDir,
        now: FIXED_NOW_MS,
      },
      { runCommand: onlineSecPrRunner }
    );
    assert.equal(wdSecPr.exitCode, 1);
    assert.ok(wdSecPr.alerts.some((a) => a.code === "LIVE_EXPOSED_SECURITY_PR_STALE"));

    // 케이스 C: 소스 조회 실패 불완전 검사 -> 반드시 exit 2 (Fail-Closed, 절대 0 금지)
    const brokenRunner = createMockRunner((cmd, args) => {
      if (cmd === "orca" && args[0] === "automations" && args[1] === "list") {
        return { ok: false, status: 1, error: "orca daemon unreachable" };
      }
      return healthyRunner(cmd, args);
    });
    const out2 = [];
    const code2 = runCli(
      ["watchdog", "--offline", "--expected-jobs", "nightly-audit", "--heartbeats-dir", hbDir, "--compact"],
      { stdout: (s) => out2.push(s), stderr: (s) => out2.push(s) },
      { runCommand: brokenRunner, now: FIXED_NOW_MS }
    );
    assert.equal(code2, 2);
    const parsed2 = JSON.parse(out2[0]);
    assert.equal(parsed2.status, "INCOMPLETE_FAIL_CLOSED");
    assert.equal(parsed2.complete, false);
    assert.ok(parsed2.unknownSourceCount >= 1);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("9. examples/systemd 템플릿은 %h 지정자·oneshot·08:30:00 Persistent 타이머를 준수하고 하드코딩 홈 경로가 없다", () => {
  const serviceText = readFileSync(
    path.join(REPO_ROOT, "examples/systemd/orca-fleet-watchdog.service"),
    "utf8"
  );
  const timerText = readFileSync(
    path.join(REPO_ROOT, "examples/systemd/orca-fleet-watchdog.timer"),
    "utf8"
  );

  assert.equal(serviceText.includes("/home/gon"), false, "하드코딩 /home/gon 금지");
  assert.ok(serviceText.includes("Type=oneshot"));
  assert.ok(serviceText.includes("%h/.local/opt/gon-orca-bots/fleet-digest.mjs watchdog --compact"));

  assert.equal(timerText.includes("/home/gon"), false, "하드코딩 /home/gon 금지");
  assert.ok(timerText.includes("OnCalendar=*-*-* 08:30:00"));
  assert.ok(timerText.includes("Persistent=true"));
  assert.ok(timerText.includes("RandomizedDelaySec=60s"));
});

test("10. CLI heartbeat write/check 및 알 수 없는 옵션 거부가 규약대로 동작한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fleet-cli-hb-"));
  const hbDir = path.join(tmpDir, "heartbeats");

  try {
    const outWrite = [];
    const writeCode = runCli(
      [
        "heartbeat",
        "write",
        "--job",
        "weekly-audit",
        "--exit-code",
        "0",
        "--sla-hours",
        "168",
        "--summary",
        "주간 점검 완료",
        "--heartbeats-dir",
        hbDir,
        "--compact",
      ],
      { stdout: (s) => outWrite.push(s), stderr: (s) => outWrite.push(s) },
      { now: FIXED_NOW_MS }
    );
    assert.equal(writeCode, 0);
    assert.equal(JSON.parse(outWrite[0]).ok, true);

    const outCheckOk = [];
    const checkOkCode = runCli(
      ["heartbeat", "check", "--expected-jobs", "weekly-audit", "--heartbeats-dir", hbDir, "--compact"],
      { stdout: (s) => outCheckOk.push(s), stderr: (s) => outCheckOk.push(s) },
      { now: FIXED_NOW_MS + 3600000 }
    );
    assert.equal(checkOkCode, 0);
    assert.equal(JSON.parse(outCheckOk[0]).counts.ok, 1);

    const outCheckMissing = [];
    const checkMissingCode = runCli(
      [
        "heartbeat",
        "check",
        "--expected-jobs",
        "weekly-audit,missing-job",
        "--heartbeats-dir",
        hbDir,
        "--compact",
      ],
      { stdout: (s) => outCheckMissing.push(s), stderr: (s) => outCheckMissing.push(s) },
      { now: FIXED_NOW_MS + 3600000 }
    );
    assert.equal(checkMissingCode, 1);
    assert.equal(JSON.parse(outCheckMissing[0]).counts.missing, 1);

    // 알 수 없는 옵션 오타 거부 (exit 2)
    const errOut = [];
    const badCode = runCli(["digest", "--unknown-typo-flag"], {
      stdout: (s) => errOut.push(s),
      stderr: (s) => errOut.push(s),
    });
    assert.equal(badCode, 2);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
