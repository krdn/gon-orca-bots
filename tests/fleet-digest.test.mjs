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
  computeAutomationCadenceMs,
  DEFAULT_ORCA_CLI_BIN,
  defaultRunCommand,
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
 * 결정적 CLI 모의 실행기를 생성한다 (`orca` 및 `orca-ide`를 공통 처리).
 * @param {(cmd: string, args: string[]) => { ok: boolean, status?: number, stdout?: string, stderr?: string, error?: string | null }} handler
 */
function createMockRunner(handler) {
  return (cmd, args) => {
    const base = path.basename(cmd);
    const normalizedCmd = base === "orca-ide" ? "orca" : base;
    const res = handler(normalizedCmd, args, cmd);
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

    const files = readdirSync(hbDir);
    assert.deepEqual(files, ["daily.hygiene_gate-1.json"]);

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
    writeHeartbeatReceipt({
      jobId: "job-ok",
      exitCode: 0,
      slaHours: 24,
      failCount: 0,
      status: "ok",
      timestamp: new Date(FIXED_NOW_MS - 2 * 3600000).toISOString(),
      heartbeatsDir: hbDir,
    });

    writeHeartbeatReceipt({
      jobId: "job-skipped",
      exitCode: 0,
      slaHours: 24,
      failCount: 0,
      status: "skipped",
      timestamp: new Date(FIXED_NOW_MS - 1 * 3600000).toISOString(),
      heartbeatsDir: hbDir,
    });

    writeHeartbeatReceipt({
      jobId: "job-failed-exit",
      exitCode: 1,
      slaHours: 24,
      failCount: 0,
      status: "ok",
      timestamp: new Date(FIXED_NOW_MS - 1 * 3600000).toISOString(),
      heartbeatsDir: hbDir,
    });

    writeHeartbeatReceipt({
      jobId: "job-failed-count",
      exitCode: 0,
      slaHours: 24,
      failCount: 2,
      status: "ok",
      timestamp: new Date(FIXED_NOW_MS - 1 * 3600000).toISOString(),
      heartbeatsDir: hbDir,
    });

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
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { bots: [], unreachable: [] } }) };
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
              unreachable: [],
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
    assert.ok(digest.alerts.some((a) => a.code === "NEEDS_YOU_STALE"));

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
      "krdn/gon-stock03": { dormantDays: 60 },
      "krdn/gon-ai-talent-forge": { dormantDays: 45 },
      "krdn/gon-alpha-forge": { dormantDays: 30 },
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

test("6. brief는 --repo 미지정 시 exit 2(explicit_repo_required)로 즉시 차단하고 STATE.md 3커밋 초과 시 STALE 워터마크·Atlas 2KB 상한을 검증한다", async () => {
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

  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "gon-fleet-brief-git-"));
  const tmpRepo = path.join(tmpBase, "demo-service");
  try {
    await mkdir(tmpRepo, { recursive: true });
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
    assert.equal(freshBrief.complete, true);
    assert.equal(freshBrief.git.available, true);
    assert.equal(freshBrief.git.branch, "main");
    assert.equal(freshBrief.stateWatermark, "FRESH");
    assert.equal(freshBrief.stateDrift.behindCommits, 2);
    assert.equal(freshBrief.stateDrift.stateFile, "STATE.md");
    assert.equal(freshBrief.github.status, "unknown");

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

    // Minor 1: 최종 직렬화 brief.atlas JSON 바이트 <= 2048B 및 dataNotice·omittedHardGates 보존 검증
    const atlasBrief = collectProjectBrief({
      repo: "krdn/gon-orca-bots",
      repoPath: REPO_ROOT,
      offline: true,
      now: FIXED_NOW_MS,
    });
    assert.equal(atlasBrief.ok, true);
    assert.equal(atlasBrief.atlas.available, true);
    const finalAtlasBytes = Buffer.byteLength(JSON.stringify(atlasBrief.atlas), "utf8");
    assert.ok(
      finalAtlasBytes <= 2048,
      `최종 직렬화 brief.atlas(${finalAtlasBytes}B)가 2048B를 초과했습니다.`
    );
    assert.equal(atlasBrief.atlas.bytes, finalAtlasBytes);
    assert.ok(atlasBrief.atlas.hardGateIds.length > 0);
    assert.ok(typeof atlasBrief.atlas.dataNotice === "string" && atlasBrief.atlas.dataNotice.length > 0);
    assert.ok(Array.isArray(atlasBrief.atlas.omittedHardGates));
    assert.equal("hardGateNodes" in atlasBrief.atlas, false, "nodes와 중복되는 hardGateNodes는 제거되어야 한다");
  } finally {
    await rm(tmpBase, { recursive: true, force: true });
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
  assert.ok(masked.includes("8.8.8.8"));
  assert.ok(masked.includes("172.32.0.1"));
  assert.ok(masked.includes("v10.2.3"));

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
          stdout: JSON.stringify({ ok: true, result: { bots: [{ id: "b1", name: "dev-core" }], unreachable: [] } }),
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
              nextCursor: null,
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
          stdout: JSON.stringify({ ok: true, result: { bots: [{ id: "b1", name: "dev-orchestrator" }], unreachable: [] } }),
        };
      }
      if (cmd === "orca" && args[0] === "bot" && args[1] === "item") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { items: [], nextCursor: null } }) };
      }
      return { ok: false, error: "unexpected" };
    });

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

    const wdMissing = runWatchdog(
      { offline: true, expectedJobs: ["nightly-audit", "missing-sla-job"], heartbeatsDir: hbDir, now: FIXED_NOW_MS },
      { runCommand: healthyRunner }
    );
    assert.equal(wdMissing.exitCode, 1);
    assert.equal(wdMissing.status, "ALERT");
    assert.equal(wdMissing.complete, true);
    assert.ok(wdMissing.summary.includes("경보"));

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

test("9. examples/systemd 템플릿은 %h·ORCA_CLI_COMMAND(orca-ide)·oneshot·Asia/Seoul 고정 타이머를 준수한다 (Major 11 · Nit 1)", () => {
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
  assert.ok(serviceText.includes("Environment=ORCA_CLI_COMMAND=%h/.local/bin/orca-ide"));
  assert.ok(serviceText.includes("Environment=PATH=%h/.local/bin:/usr/local/bin:/usr/bin:/bin"));
  assert.ok(serviceText.includes("%h/.local/opt/gon-orca-bots/fleet-digest.mjs watchdog --compact"));

  assert.equal(timerText.includes("/home/gon"), false, "하드코딩 /home/gon 금지");
  assert.ok(timerText.includes("OnCalendar=*-*-* 08:30:00 Asia/Seoul"));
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

test("11. [R2 Major 1 회귀] Orca runs/items 페이지 상한 도달·커서 순환·빈 페이지+후속 커서는 모두 unknownSources·complete=false·watchdog exit 2 처리된다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fleet-r2-m1-"));
  const hbDir = path.join(tmpDir, "heartbeats");

  try {
    // 1) maxRunPages=1 도달 후 nextCursor 잔존
    const maxPagesRunner = createMockRunner((cmd, args) => {
      if (cmd === "orca" && args[0] === "automations" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({ ok: true, result: { automations: [{ id: "a", name: "job-a", enabled: true, rrule: "FREQ=DAILY" }] } }),
        };
      }
      if (cmd === "orca" && args[0] === "automations" && args[1] === "runs") {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              runs: [{ id: "r-b", automationId: "b", status: "completed", startedAt: FIXED_NOW_MS - 1000 }],
              nextCursor: "next-page-2",
            },
          }),
        };
      }
      if (cmd === "orca" && args[0] === "bot" && args[1] === "list") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { bots: [], unreachable: [] } }) };
      }
      return { ok: false, error: "unexpected" };
    });

    const wdMax = runWatchdog(
      { heartbeatsDir: hbDir, offline: true, maxRunPages: 1, now: FIXED_NOW_MS },
      { runCommand: maxPagesRunner }
    );
    assert.equal(wdMax.exitCode, 2);
    assert.equal(wdMax.complete, false);
    assert.ok(wdMax.unknownSources.some((u) => u.source === "orca.automations.runs"));

    // 2) bot item 중복 커서 순환 -> botsQueried=0, unknownSources, exit 2
    const cursorLoopRunner = createMockRunner((cmd, args) => {
      if (cmd === "orca" && args[0] === "automations" && args[1] === "list") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { automations: [] } }) };
      }
      if (cmd === "orca" && args[0] === "automations" && args[1] === "runs") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { runs: [], nextCursor: null } }) };
      }
      if (cmd === "orca" && args[0] === "bot" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({ ok: true, result: { bots: [{ id: "b1", name: "loop-bot" }], unreachable: [] } }),
        };
      }
      if (cmd === "orca" && args[0] === "bot" && args[1] === "item") {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              items: [{ uid: "u1", number: 1, title: "item", createdAt: FIXED_NOW_MS - 1000 }],
              nextCursor: "same-cursor",
            },
          }),
        };
      }
      return { ok: false, error: "unexpected" };
    });

    const wdLoop = runWatchdog(
      { heartbeatsDir: hbDir, offline: true, now: FIXED_NOW_MS },
      { runCommand: cursorLoopRunner }
    );
    assert.equal(wdLoop.exitCode, 2);
    assert.equal(wdLoop.complete, false);
    assert.equal(wdLoop.digest.needsYou.botsQueried, 0);
    assert.ok(wdLoop.unknownSources.some((u) => u.source === "orca.bot.item.list" && u.target === "loop-bot"));

    // 3) 빈 runs 페이지 + 후속 nextCursor 동시 수신 -> exit 2
    const emptyPageCursorRunner = createMockRunner((cmd, args) => {
      if (cmd === "orca" && args[0] === "automations" && args[1] === "list") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { automations: [] } }) };
      }
      if (cmd === "orca" && args[0] === "automations" && args[1] === "runs") {
        return {
          ok: true,
          stdout: JSON.stringify({ ok: true, result: { runs: [], nextCursor: "ghost-cursor" } }),
        };
      }
      if (cmd === "orca" && args[0] === "bot" && args[1] === "list") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { bots: [], unreachable: [] } }) };
      }
      return { ok: false, error: "unexpected" };
    });

    const wdGhost = runWatchdog(
      { heartbeatsDir: hbDir, offline: true, now: FIXED_NOW_MS },
      { runCommand: emptyPageCursorRunner }
    );
    assert.equal(wdGhost.exitCode, 2);
    assert.equal(wdGhost.complete, false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("12. [R2 Major 2 회귀] bot list unreachable 목록 및 손상된 runs/bots/items 행은 unknownSources·complete=false·watchdog exit 2로 차단된다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fleet-r2-m2-"));
  const hbDir = path.join(tmpDir, "heartbeats");

  try {
    // 1) unreachable=["remote-A"]
    const unreachableRunner = createMockRunner((cmd, args) => {
      if (cmd === "orca" && args[0] === "automations" && args[1] === "list") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { automations: [] } }) };
      }
      if (cmd === "orca" && args[0] === "automations" && args[1] === "runs") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { runs: [], nextCursor: null } }) };
      }
      if (cmd === "orca" && args[0] === "bot" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({ ok: true, result: { bots: [], unreachable: ["remote-A"] } }),
        };
      }
      return { ok: false, error: "unexpected" };
    });
    const wdUnreach = runWatchdog(
      { heartbeatsDir: hbDir, offline: true, now: FIXED_NOW_MS },
      { runCommand: unreachableRunner }
    );
    assert.equal(wdUnreach.exitCode, 2);
    assert.equal(wdUnreach.complete, false);
    assert.ok(wdUnreach.unknownSources.some((u) => u.source === "orca.bot.list" && u.reason.includes("unreachable")));

    // 2) 손상 행 runs:[{}], bots:[{}], items:[{}]
    const malformedRunner = createMockRunner((cmd, args) => {
      if (cmd === "orca" && args[0] === "automations" && args[1] === "list") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { automations: [{}] } }) };
      }
      if (cmd === "orca" && args[0] === "automations" && args[1] === "runs") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { runs: [{}], nextCursor: null } }) };
      }
      if (cmd === "orca" && args[0] === "bot" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: { bots: [{}, { id: "b1", name: "valid-bot" }], unreachable: [] },
          }),
        };
      }
      if (cmd === "orca" && args[0] === "bot" && args[1] === "item") {
        return {
          ok: true,
          stdout: JSON.stringify({ ok: true, result: { items: [{}], nextCursor: null } }),
        };
      }
      return { ok: false, error: "unexpected" };
    });
    const wdMalformed = runWatchdog(
      { heartbeatsDir: hbDir, offline: true, now: FIXED_NOW_MS },
      { runCommand: malformedRunner }
    );
    assert.equal(wdMalformed.exitCode, 2);
    assert.equal(wdMalformed.complete, false);
    const sources = wdMalformed.unknownSources.map((u) => u.source);
    assert.ok(sources.includes("orca.automations.list"));
    assert.ok(sources.includes("orca.automations.runs"));
    assert.ok(sources.includes("orca.bot.list"));
    assert.ok(sources.includes("orca.bot.item.list"));
    assert.equal(wdMalformed.digest.needsYou.botsQueried, 0);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("13. [R2 Major 3 회귀] GitHub gh 빈 stdout 및 --limit 100 절단 가능성은 digest·brief 모두에서 Fail-Closed(unknownSources·exit 2) 처리된다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fleet-r2-m3-"));
  const hbDir = path.join(tmpDir, "heartbeats");
  const repoDir = path.join(tmpDir, "gon-stock03");

  try {
    await mkdir(repoDir, { recursive: true });
    execFileSync("git", ["init", "-b", "main", repoDir], { encoding: "utf8" });
    execFileSync("git", ["-C", repoDir, "config", "user.email", "t@local.invalid"], { encoding: "utf8" });
    execFileSync("git", ["-C", repoDir, "config", "user.name", "T"], { encoding: "utf8" });
    await gitCommitFile(repoDir, "README.md", "# hi\n", "init");

    const baseOrca = (cmd, args) => {
      if (cmd === "orca" && args[0] === "automations" && args[1] === "list") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { automations: [] } }) };
      }
      if (cmd === "orca" && args[0] === "automations" && args[1] === "runs") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { runs: [], nextCursor: null } }) };
      }
      if (cmd === "orca" && args[0] === "bot" && args[1] === "list") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { bots: [], unreachable: [] } }) };
      }
      return null;
    };

    // 1) gh 빈 stdout -> []로 삼키지 않고 unknownSources + exit 2
    const emptyGhRunner = createMockRunner((cmd, args) => {
      const orcaRes = baseOrca(cmd, args);
      if (orcaRes) return orcaRes;
      if (cmd === "gh") return { ok: true, stdout: "" };
      return { ok: false, error: "unexpected" };
    });

    const wdEmptyGh = runWatchdog(
      { offline: false, githubRepos: ["krdn/gon-stock03"], heartbeatsDir: hbDir, now: FIXED_NOW_MS },
      { runCommand: emptyGhRunner }
    );
    assert.equal(wdEmptyGh.exitCode, 2);
    assert.equal(wdEmptyGh.complete, false);
    assert.ok(wdEmptyGh.unknownSources.some((u) => u.source === "gh.pr.list"));
    assert.ok(wdEmptyGh.unknownSources.some((u) => u.source === "gh.issue.list"));

    // 2) 일반 PR 100개 반환 (101번째 보안 PR 절단 위험) -> truncated=true, unknownSources, exit 2
    const hundredPrs = Array.from({ length: 100 }, (_, i) => ({
      number: i + 1,
      title: `feat: normal pr ${i + 1}`,
      author: { login: "dev" },
      labels: [],
      createdAt: FIXED_NOW_ISO,
      isDraft: false,
    }));
    const truncGhRunner = createMockRunner((cmd, args) => {
      const orcaRes = baseOrca(cmd, args);
      if (orcaRes) return orcaRes;
      if (cmd === "gh" && args[0] === "pr") return { ok: true, stdout: JSON.stringify(hundredPrs) };
      if (cmd === "gh" && args[0] === "issue") return { ok: true, stdout: "[]" };
      return { ok: false, error: "unexpected" };
    });

    const wdTrunc = runWatchdog(
      { offline: false, githubRepos: ["krdn/gon-stock03"], heartbeatsDir: hbDir, now: FIXED_NOW_MS },
      { runCommand: truncGhRunner }
    );
    assert.equal(wdTrunc.exitCode, 2);
    assert.equal(wdTrunc.complete, false);
    assert.equal(wdTrunc.digest.github.truncated, true);
    assert.ok(wdTrunc.unknownSources.some((u) => u.source === "gh.pr.list" && u.reason.includes("절단")));

    // 3) brief에서도 gh 100건 절단 시 complete=false·exitCode=2·truncated=true
    const briefRunner = createMockRunner((cmd, args) => {
      if (cmd === "git") {
        return defaultRunCommand("git", args);
      }
      if (cmd === "gh" && args[0] === "pr") return { ok: true, stdout: JSON.stringify(hundredPrs) };
      if (cmd === "gh" && args[0] === "issue") return { ok: true, stdout: "" };
      return { ok: false, error: "unexpected" };
    });
    const briefTrunc = collectProjectBrief(
      { repo: "krdn/gon-stock03", repoPath: repoDir, offline: false, now: FIXED_NOW_MS },
      { runCommand: briefRunner }
    );
    assert.equal(briefTrunc.complete, false);
    assert.equal(briefTrunc.exitCode, 2);
    assert.equal(briefTrunc.github.truncated, true);
    assert.ok(briefTrunc.unknownSources.some((u) => u.source === "gh.pr.list"));
    assert.ok(briefTrunc.unknownSources.some((u) => u.source === "gh.issue.list"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("14. [R2 Major 4 회귀] 포트폴리오 보호 계층 누락·빈 목록·형식 오류는 checkedRepos=0 통과를 막고 Fail-Closed(exit 2) 처리된다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fleet-r2-m4-"));
  const hbDir = path.join(tmpDir, "heartbeats");

  try {
    const emptyPfPath = path.join(tmpDir, "empty-portfolio.json");
    writeFileSync(emptyPfPath, JSON.stringify({ schemaVersion: 1, exposure: {}, codingPolicy: {} }), "utf8");
    assert.throws(() => loadPortfolioConfig({ portfolioPath: emptyPfPath }), (err) => err.code === "PORTFOLIO_INVALID_SCHEMA");

    const emptyLivePath = path.join(tmpDir, "empty-live-portfolio.json");
    writeFileSync(
      emptyLivePath,
      JSON.stringify({
        schemaVersion: 1,
        exposure: {
          "live-exposed": { suppressSecurityAlerts: false, repos: [] },
          "local-runtime": { suppressSecurityAlerts: false, repos: ["krdn/a"] },
        },
        codingPolicy: { activeFeatureSoftCap: 2, hotfixFastLaneSoftCap: 1, lruAutoFoldDays: 14 },
      }),
      "utf8"
    );
    assert.throws(() => loadPortfolioConfig({ portfolioPath: emptyLivePath }), (err) => err.code === "PORTFOLIO_INVALID_SCHEMA");

    const okOrcaRunner = createMockRunner((cmd, args) => {
      if (cmd === "orca" && args[0] === "automations" && args[1] === "list") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { automations: [] } }) };
      }
      if (cmd === "orca" && args[0] === "automations" && args[1] === "runs") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { runs: [], nextCursor: null } }) };
      }
      if (cmd === "orca" && args[0] === "bot" && args[1] === "list") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { bots: [], unreachable: [] } }) };
      }
      return { ok: false, error: "unexpected" };
    });

    const wdBadPf = runWatchdog(
      { offline: false, portfolioPath: emptyPfPath, heartbeatsDir: hbDir, now: FIXED_NOW_MS },
      { runCommand: okOrcaRunner }
    );
    assert.equal(wdBadPf.exitCode, 2);
    assert.equal(wdBadPf.complete, false);
    assert.ok(wdBadPf.unknownSources.some((u) => u.source === "portfolio"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("15. [R2 Major 5 · Minor 2 회귀] 영수증 파싱·비문자열 status 스키마 오류는 exit 2로 분리되고, 24시간 1초 경과 영수증은 원시 ms 비교로 stale(exit 1) 판정된다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fleet-r2-m5-"));
  const hbCorruptDir = path.join(tmpDir, "hb-corrupt");
  const hbArrayStatusDir = path.join(tmpDir, "hb-array-status");
  const hbMsSlaDir = path.join(tmpDir, "hb-ms-sla");

  try {
    await mkdir(hbCorruptDir, { recursive: true });
    await mkdir(hbArrayStatusDir, { recursive: true });
    await mkdir(hbMsSlaDir, { recursive: true });

    const singleAutoRunner = createMockRunner((cmd, args) => {
      if (cmd === "orca" && args[0] === "automations" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: { automations: [{ id: "a", name: "auto-a", enabled: true, rrule: "FREQ=DAILY" }] },
          }),
        };
      }
      if (cmd === "orca" && args[0] === "automations" && args[1] === "runs") {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              runs: [{ id: "r1", automationId: "a", status: "completed", startedAt: FIXED_NOW_MS - 1000 }],
              nextCursor: null,
            },
          }),
        };
      }
      if (cmd === "orca" && args[0] === "bot" && args[1] === "list") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { bots: [], unreachable: [] } }) };
      }
      return { ok: false, error: "unexpected" };
    });

    // 1) 손상 JSON `{` -> exit 2 (FALSE_GREEN exit 1과 엄격 분리)
    writeFileSync(path.join(hbCorruptDir, "a.json"), "{", "utf8");
    const wdCorrupt = runWatchdog(
      { heartbeatsDir: hbCorruptDir, offline: true, now: FIXED_NOW_MS },
      { runCommand: singleAutoRunner }
    );
    assert.equal(wdCorrupt.exitCode, 2);
    assert.equal(wdCorrupt.complete, false);
    assert.equal(wdCorrupt.alerts.some((a) => a.code === "FALSE_GREEN_HEARTBEAT_FAILED"), false);
    assert.ok(wdCorrupt.unknownSources.some((u) => u.source === "heartbeats"));

    // 2) 비문자열 status: ["failed"] -> 스키마 오류 exit 2 (OK 통과 차단!)
    writeFileSync(
      path.join(hbArrayStatusDir, "a.json"),
      JSON.stringify({
        schemaVersion: 1,
        jobId: "a",
        status: ["failed"],
        exitCode: 0,
        failCount: 0,
        slaHours: 24,
        timestamp: FIXED_NOW_ISO,
        summary: "bypass test",
        source: "test",
      }),
      "utf8"
    );
    const wdArrayStatus = runWatchdog(
      { heartbeatsDir: hbArrayStatusDir, offline: true, now: FIXED_NOW_MS },
      { runCommand: singleAutoRunner }
    );
    assert.equal(wdArrayStatus.exitCode, 2);
    assert.equal(wdArrayStatus.complete, false);
    assert.equal(wdArrayStatus.digest.heartbeats.counts.invalid, 1);

    // 3) Minor 2: 24시간 1초 경과 (86401000ms > 86400000ms) -> 반올림 전 원시 ms 비교로 stale(exit 1)
    writeHeartbeatReceipt({
      jobId: "a",
      exitCode: 0,
      slaHours: 24,
      failCount: 0,
      status: "ok",
      timestamp: new Date(FIXED_NOW_MS - (24 * 3600_000 + 1000)).toISOString(),
      heartbeatsDir: hbMsSlaDir,
    });
    const wdMs = runWatchdog(
      { heartbeatsDir: hbMsSlaDir, offline: true, now: FIXED_NOW_MS },
      { runCommand: singleAutoRunner }
    );
    assert.equal(wdMs.exitCode, 1);
    assert.equal(wdMs.complete, true);
    assert.equal(wdMs.digest.heartbeats.jobs[0].evalStatus, "stale");
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("16. [R2 Major 6 · Major 7 회귀] 비활성 자동화의 --expected-jobs 경보 유지 및 동일 automationId 복수 영수증 최악 상태 우선 조인을 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fleet-r2-m67-"));
  const hbEmptyDir = path.join(tmpDir, "hb-empty");
  const hbMultiDir = path.join(tmpDir, "hb-multi");

  try {
    await mkdir(hbEmptyDir, { recursive: true });
    await mkdir(hbMultiDir, { recursive: true });

    // Major 6: expectedJobs=["a"] + 자동화 a.enabled=false + 빈 영수증 디렉터리 -> exit 1 (경보 소거 금지)
    const disabledAutoRunner = createMockRunner((cmd, args) => {
      if (cmd === "orca" && args[0] === "automations" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: { automations: [{ id: "a", name: "disabled-auto", enabled: false, rrule: "FREQ=DAILY" }] },
          }),
        };
      }
      if (cmd === "orca" && args[0] === "automations" && args[1] === "runs") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { runs: [], nextCursor: null } }) };
      }
      if (cmd === "orca" && args[0] === "bot" && args[1] === "list") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { bots: [], unreachable: [] } }) };
      }
      return { ok: false, error: "unexpected" };
    });

    const wdDisabledExpected = runWatchdog(
      { heartbeatsDir: hbEmptyDir, expectedJobs: ["a"], offline: true, now: FIXED_NOW_MS },
      { runCommand: disabledAutoRunner }
    );
    assert.equal(wdDisabledExpected.exitCode, 1);
    assert.equal(wdDisabledExpected.complete, true);
    assert.ok(wdDisabledExpected.alerts.some((a) => a.code === "HEARTBEAT_MISSING"));

    // Major 7: 동일 시각·동일 automationId="a"의 b.json(failed) + z.json(ok) -> 파일명 순 z.json이 b.json을 덮어쓰면 안 됨!
    writeHeartbeatReceipt({
      jobId: "b",
      automationId: "a",
      exitCode: 1,
      slaHours: 24,
      failCount: 1,
      status: "failed",
      timestamp: FIXED_NOW_ISO,
      heartbeatsDir: hbMultiDir,
    });
    writeHeartbeatReceipt({
      jobId: "z",
      automationId: "a",
      exitCode: 0,
      slaHours: 24,
      failCount: 0,
      status: "ok",
      timestamp: FIXED_NOW_ISO,
      heartbeatsDir: hbMultiDir,
    });

    const multiAutoRunner = createMockRunner((cmd, args) => {
      if (cmd === "orca" && args[0] === "automations" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: { automations: [{ id: "a", name: "multi-receipt-auto", enabled: true, rrule: "FREQ=DAILY" }] },
          }),
        };
      }
      if (cmd === "orca" && args[0] === "automations" && args[1] === "runs") {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              runs: [{ id: "r1", automationId: "a", status: "completed", startedAt: FIXED_NOW_MS - 1000 }],
              nextCursor: null,
            },
          }),
        };
      }
      if (cmd === "orca" && args[0] === "bot" && args[1] === "list") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { bots: [], unreachable: [] } }) };
      }
      return { ok: false, error: "unexpected" };
    });

    const wdMulti = runWatchdog(
      { heartbeatsDir: hbMultiDir, offline: true, now: FIXED_NOW_MS },
      { runCommand: multiAutoRunner }
    );
    assert.equal(wdMulti.exitCode, 1);
    const autoA = wdMulti.digest.automations.scheduled[0];
    assert.equal(autoA.effectiveStatus, "FAILED");
    assert.equal(autoA.falseGreenDetected, true);
    assert.equal(autoA.heartbeatJobId, "b");
    assert.deepEqual(autoA.matchedHeartbeatJobIds, ["b", "z"]);
    assert.equal(wdMulti.digest.automations.counts.falseGreen, 1);
    assert.ok(wdMulti.alerts.some((a) => a.code === "FALSE_GREEN_HEARTBEAT_FAILED"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("17. [R2 Major 8 · Major 9 · Minor 3 회귀] timestamp 비밀값·엄격 ISO 차단, heartbeat check extra/마스킹, 문장끝 IP·비ASCII·공백 홈 마스킹 및 필수 옵션 누락 exit 2를 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fleet-r2-m89-"));
  const hbDir = path.join(tmpDir, "heartbeats");

  try {
    await mkdir(hbDir, { recursive: true });

    // Major 8-1: timestamp 내 합성 토큰 차단 (Date.parse 우회 불가 + 원문 비반향)
    assert.throws(
      () =>
        writeHeartbeatReceipt({
          jobId: "ts-secret",
          exitCode: 0,
          slaHours: 24,
          timestamp: "2026-12-29 (ghp_EXAMPLE_ONLY)",
          heartbeatsDir: hbDir,
        }),
      (err) => {
        assert.equal(err.code, "SECRET_DETECTED");
        assert.equal(err.message.includes("EXAMPLE_ONLY"), false);
        return true;
      }
    );
    assert.equal(existsSync(path.join(hbDir, "ts-secret.json")), false);

    // Major 8-2: 비-ISO timestamp 차단
    assert.throws(
      () =>
        writeHeartbeatReceipt({
          jobId: "ts-bad",
          exitCode: 0,
          slaHours: 24,
          timestamp: "2026-12-29 (non-iso)",
          heartbeatsDir: hbDir,
        }),
      (err) => err.code === "INVALID_TIMESTAMP"
    );

    // Major 8-3: CLI --status 에 토큰 전달 시 오류 출력에 원문 비반향
    const statusErrOut = [];
    const statusCode = runCli(
      [
        "heartbeat",
        "write",
        "--job",
        "st-test",
        "--exit-code",
        "0",
        "--sla-hours",
        "24",
        "--status",
        "ghp_EXAMPLE_ONLY",
        "--heartbeats-dir",
        hbDir,
        "--compact",
      ],
      { stdout: (s) => statusErrOut.push(s), stderr: (s) => statusErrOut.push(s) }
    );
    assert.notEqual(statusCode, 0);
    assert.equal(statusErrOut.join("\n").includes("EXAMPLE_ONLY"), false);

    // Major 8-4: 디스크 영수증에 임의 extra 필드 토큰 삽입 시 heartbeat check 출력에서 완전 제거·마스킹
    writeFileSync(
      path.join(hbDir, "with-extra.json"),
      JSON.stringify({
        schemaVersion: 1,
        jobId: "with-extra",
        status: "ok",
        exitCode: 0,
        failCount: 0,
        slaHours: 24,
        timestamp: FIXED_NOW_ISO,
        summary: "정상",
        source: "test",
        extra: "ghp_EXAMPLE_ONLY",
      }),
      "utf8"
    );
    const checkOut = [];
    const checkCode = runCli(
      ["heartbeat", "check", "--heartbeats-dir", hbDir, "--compact"],
      { stdout: (s) => checkOut.push(s), stderr: (s) => checkOut.push(s) },
      { now: FIXED_NOW_MS }
    );
    assert.equal(checkCode, 0);
    assert.equal(checkOut.join("\n").includes("EXAMPLE_ONLY"), false);

    // Major 9: 문장 끝 사설 IP, 비ASCII 홈 사용자명, 공백 포함 /Users/First Last/ 경로 마스킹
    const maskedR2 = redactSensitiveText(
      "host=10.1.2.3. 192.168.0.5. /home/홍길동/tmp /Users/Demo User/dir keep=10.1.2.3.4"
    );
    assert.equal(maskedR2, "host=[REDACTED_IP]. [REDACTED_IP]. ~/tmp ~/dir keep=10.1.2.3.4");

    // Minor 3: heartbeat write 필수 옵션 --exit-code, --sla-hours 누락 또는 빈 값(=) -> exit 2 거부
    const invalidInvocations = [
      ["heartbeat", "write", "--job", "missing-exit", "--sla-hours", "24", "--heartbeats-dir", hbDir],
      ["heartbeat", "write", "--job", "empty-exit", "--exit-code=", "--sla-hours", "24", "--heartbeats-dir", hbDir],
      ["heartbeat", "write", "--job", "missing-sla", "--exit-code", "0", "--heartbeats-dir", hbDir],
      ["heartbeat", "write", "--job", "empty-sla", "--exit-code", "0", "--sla-hours=", "--heartbeats-dir", hbDir],
    ];
    for (const argv of invalidInvocations) {
      const errs = [];
      const code = runCli(argv, { stdout: (s) => errs.push(s), stderr: (s) => errs.push(s) });
      assert.equal(code, 2, `인자 오류는 exit 2여야 한다: ${argv.join(" ")}`);
    }
    assert.equal(existsSync(path.join(hbDir, "missing-exit.json")), false);
    assert.equal(existsSync(path.join(hbDir, "empty-exit.json")), false);
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("18. [R2 Major 10 · Major 11 · Minor 4 회귀] brief repo/path 충돌 차단, 기본 orca-ide 폴백, brief 오류 노출 및 watchdog 예외 exit 2를 검증한다", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fleet-r2-m1011-"));
  const hbDir = path.join(tmpDir, "heartbeats");
  const repoOther = path.join(tmpDir, "other-project");

  try {
    await mkdir(repoOther, { recursive: true });
    execFileSync("git", ["init", "-b", "main", repoOther], { encoding: "utf8" });
    execFileSync("git", ["-C", repoOther, "config", "user.email", "t@local.invalid"], { encoding: "utf8" });
    execFileSync("git", ["-C", repoOther, "config", "user.name", "T"], { encoding: "utf8" });
    await gitCommitFile(repoOther, "STATE.md", "# state\n", "init");

    // Major 10-1: --repo krdn/gon-stock03 + --repo-path gon-orca-bots 체크아웃 -> repo_path_mismatch, exit 2
    const mismatchRegistered = collectProjectBrief({
      repo: "krdn/gon-stock03",
      repoPath: REPO_ROOT,
      offline: true,
      now: FIXED_NOW_MS,
    });
    assert.equal(mismatchRegistered.ok, false);
    assert.equal(mismatchRegistered.exitCode, 2);
    assert.equal(mismatchRegistered.errorCode, "repo_path_mismatch");

    // Major 10-2: 독립 로컬 디렉터리 슬러그 충돌 -> repo_path_mismatch, exit 2
    const mismatchSlug = collectProjectBrief({
      repo: "krdn/expected-app",
      repoPath: repoOther,
      offline: true,
      now: FIXED_NOW_MS,
    });
    assert.equal(mismatchSlug.ok, false);
    assert.equal(mismatchSlug.exitCode, 2);
    assert.equal(mismatchSlug.errorCode, "repo_path_mismatch");

    // Major 11: ORCA_CLI_COMMAND 미설정 시 스크린 리더 'orca' 대신 'orca-ide' 호출 검증
    const seenCmds = [];
    const probeRunner = (cmd, args) => {
      seenCmds.push(cmd);
      if (args[0] === "automations" && args[1] === "list") {
        return { ok: true, status: 0, stdout: JSON.stringify({ ok: true, result: { automations: [] } }), stderr: "", error: null, timedOut: false };
      }
      if (args[0] === "automations" && args[1] === "runs") {
        return { ok: true, status: 0, stdout: JSON.stringify({ ok: true, result: { runs: [], nextCursor: null } }), stderr: "", error: null, timedOut: false };
      }
      if (args[0] === "bot" && args[1] === "list") {
        return { ok: true, status: 0, stdout: JSON.stringify({ ok: true, result: { bots: [], unreachable: [] } }), stderr: "", error: null, timedOut: false };
      }
      return { ok: false, status: 1, stdout: "", stderr: "", error: "unexpected", timedOut: false };
    };
    const wdDefaultBin = runWatchdog(
      { heartbeatsDir: hbDir, offline: true, now: FIXED_NOW_MS },
      { runCommand: probeRunner, env: {} }
    );
    assert.equal(wdDefaultBin.exitCode, 0);
    assert.ok(seenCmds.length >= 3);
    assert.ok(seenCmds.every((c) => c === DEFAULT_ORCA_CLI_BIN && c === "orca-ide"));

    // Minor 4-1: brief 포트폴리오 로드 오류 + STATE git log 실패 은닉 금지 -> unknownSources, complete=false, exitCode=2
    const brokenGitRunner = createMockRunner((cmd, args) => {
      if (cmd === "git" && args.includes("rev-parse") && args.includes("--abbrev-ref")) {
        return { ok: true, stdout: "main\n" };
      }
      if (cmd === "git" && args.includes("rev-parse") && args.includes("--short")) {
        return { ok: true, stdout: "abc1234\n" };
      }
      if (cmd === "git" && args.includes("status")) return { ok: true, stdout: "" };
      if (cmd === "git" && args.includes("log") && args.includes("--format=%H")) {
        return { ok: false, error: "git log failed" };
      }
      if (cmd === "git" && args.includes("log")) return { ok: true, stdout: "abc1234 init\n" };
      if (cmd === "git" && args.includes("remote.origin.url")) return { ok: false, error: "no remote" };
      return { ok: false, error: "unexpected" };
    });
    const briefErr = collectProjectBrief(
      {
        repo: "krdn/other-project",
        repoPath: repoOther,
        portfolioPath: path.join(tmpDir, "nonexistent-portfolio.json"),
        offline: true,
        now: FIXED_NOW_MS,
      },
      { runCommand: brokenGitRunner }
    );
    assert.equal(briefErr.complete, false);
    assert.equal(briefErr.exitCode, 2);
    assert.equal(briefErr.stateWatermark, "UNKNOWN");
    assert.ok(briefErr.unknownSources.some((u) => u.source === "portfolio"));
    assert.ok(briefErr.unknownSources.some((u) => u.source === "git.state_log"));

    // Minor 4-2: Date 범위 밖 startedAt(1e20) 예외 없이 unknownSources·exit 2 처리
    const outOfRangeTsRunner = createMockRunner((cmd, args) => {
      if (cmd === "orca" && args[0] === "automations" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: { automations: [{ id: "a", name: "job-a", enabled: true, rrule: "FREQ=DAILY" }] },
          }),
        };
      }
      if (cmd === "orca" && args[0] === "automations" && args[1] === "runs") {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              runs: [{ id: "r1", automationId: "a", status: "completed", startedAt: 1e20 }],
              nextCursor: null,
            },
          }),
        };
      }
      if (cmd === "orca" && args[0] === "bot" && args[1] === "list") {
        return { ok: true, stdout: JSON.stringify({ ok: true, result: { bots: [], unreachable: [] } }) };
      }
      return { ok: false, error: "unexpected" };
    });
    const wdHugeTs = runWatchdog(
      { heartbeatsDir: hbDir, offline: true, now: FIXED_NOW_MS },
      { runCommand: outOfRangeTsRunner }
    );
    assert.equal(wdHugeTs.exitCode, 2);
    assert.equal(wdHugeTs.complete, false);

    // Minor 4-3: watchdog 최외곽 미처리 예외 -> exit 2 (exit 1 금지) + 에러 마스킹
    const throwOut = [];
    const throwCode = runCli(
      ["watchdog", "--offline", "--compact"],
      { stdout: (s) => throwOut.push(s), stderr: (s) => throwOut.push(s) },
      {
        runCommand: () => {
          throw new Error("boom at 192.168.0.5 with ghp_leakedCrashToken99");
        },
      }
    );
    assert.equal(throwCode, 2);
    assert.equal(throwOut.join("\n").includes("192.168.0.5"), false);
    assert.equal(throwOut.join("\n").includes("leakedCrashToken99"), false);
    assert.ok(throwOut.join("\n").includes("[REDACTED_IP]"));
    assert.ok(throwOut.join("\n").includes("[REDACTED_SECRET]"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("19. [Wave 1A] 활성 scheduled never_run False-Green 차단(미도래 advisory vs 롤오버 초과·nextRunAt 초과 alert vs 타임스탬프 누락 Fail-Closed), schedule stale 및 HEARTBEAT_UNLINKED를 검증한다", async () => {
  const HOUR_MS = 3_600_000;
  const DAY_MS = 24 * HOUR_MS;

  // 0) 주기(cadenceMs) 산출 단위 검증
  assert.equal(computeAutomationCadenceMs({ rrule: "FREQ=HOURLY;INTERVAL=2" }), 2 * HOUR_MS);
  assert.equal(computeAutomationCadenceMs({ rrule: "FREQ=DAILY;BYHOUR=8" }), DAY_MS);
  assert.equal(computeAutomationCadenceMs({ rrule: "FREQ=DAILY;INTERVAL=3" }), 3 * DAY_MS);
  assert.equal(computeAutomationCadenceMs({ rrule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=8" }), 72 * HOUR_MS);
  assert.equal(computeAutomationCadenceMs({ rrule: "FREQ=DAILY;BYDAY=MO..FR" }), 72 * HOUR_MS);
  assert.equal(computeAutomationCadenceMs({ cron: "25 8 * * 1-5" }), 72 * HOUR_MS);
  assert.equal(computeAutomationCadenceMs({ rrule: "FREQ=WEEKLY;BYDAY=SA;BYHOUR=9" }), 7 * DAY_MS);
  assert.equal(computeAutomationCadenceMs({ rrule: "FREQ=MONTHLY;BYMONTHDAY=1" }), 32 * DAY_MS);
  assert.equal(computeAutomationCadenceMs({ rrule: "UNKNOWN_SYNTAX" }), 7 * DAY_MS);

  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gon-fleet-wave1a-"));
  const hbDir = path.join(tmpDir, "heartbeats");
  try {
    await mkdir(hbDir, { recursive: true });

    const makeRunner = (automations, runs = []) =>
      createMockRunner((cmd, args) => {
        if (cmd === "orca" && args[0] === "automations" && args[1] === "list") {
          return { ok: true, stdout: JSON.stringify({ ok: true, result: { automations } }) };
        }
        if (cmd === "orca" && args[0] === "automations" && args[1] === "runs") {
          return { ok: true, stdout: JSON.stringify({ ok: true, result: { runs, nextCursor: null } }) };
        }
        if (cmd === "orca" && args[0] === "bot" && args[1] === "list") {
          return { ok: true, stdout: JSON.stringify({ ok: true, result: { bots: [], unreachable: [] } }) };
        }
        return { ok: false, error: "unexpected" };
      });

    // ① 생성 직후 첫 토요일 미도래 never_run -> advisory(AUTOMATION_PENDING_FIRST_RUN), alert 0건, watchdog exit 0
    const pendingRunner = makeRunner([
      {
        id: "weekly-sat-new",
        name: "주간 토요일 신규 감사",
        enabled: true,
        rrule: "FREQ=WEEKLY;BYDAY=SA;BYHOUR=9",
        createdAt: new Date(FIXED_NOW_MS - 3 * HOUR_MS).toISOString(),
        nextRunAt: new Date(FIXED_NOW_MS + 4 * DAY_MS).toISOString(),
      },
    ]);
    const wdPending = runWatchdog(
      { heartbeatsDir: hbDir, offline: true, now: FIXED_NOW_MS },
      { runCommand: pendingRunner }
    );
    assert.equal(wdPending.exitCode, 0);
    assert.equal(wdPending.complete, true);
    assert.equal(wdPending.alerts.length, 0);
    assert.equal(wdPending.digest.automations.scheduled[0].effectiveStatus, "PENDING_FIRST_RUN");
    assert.ok(wdPending.advisories.some((a) => a.code === "AUTOMATION_PENDING_FIRST_RUN"));
    assert.ok(wdPending.advisories.some((a) => a.code === "HEARTBEAT_UNLINKED"));

    // ② 조건 B(롤오버 함정 방어): nextRunAt은 미래로 롤오버됐으나 dtstart/createdAt이 1주기+유예 초과한 never_run -> alert(AUTOMATION_NEVER_RUN)
    const rolloverRunner = makeRunner([
      {
        id: "daily-rollover-missed",
        name: "일일 롤오버 누락 작업",
        enabled: true,
        rrule: "FREQ=DAILY;BYHOUR=8",
        dtstart: new Date(FIXED_NOW_MS - 40 * HOUR_MS).toISOString(), // 40h > 24h + 12h(36h)
        nextRunAt: new Date(FIXED_NOW_MS + 8 * HOUR_MS).toISOString(), // 미래 시각으로 롤오버됨
      },
    ]);
    const wdRollover = runWatchdog(
      { heartbeatsDir: hbDir, offline: true, now: FIXED_NOW_MS },
      { runCommand: rolloverRunner }
    );
    assert.equal(wdRollover.exitCode, 1);
    assert.equal(wdRollover.complete, true);
    assert.equal(wdRollover.digest.automations.scheduled[0].effectiveStatus, "NEVER_RUN_OVERDUE");
    const rolloverAlert = wdRollover.alerts.find((a) => a.code === "AUTOMATION_NEVER_RUN");
    assert.ok(rolloverAlert);
    assert.equal(rolloverAlert.severity, "high");

    // ③ 조건 A(스케줄러 정지): dtstart는 1주기 이내이나 nextRunAt + graceMs(12h) 초과 -> alert(AUTOMATION_NEVER_RUN)
    const stoppedRunner = makeRunner([
      {
        id: "weekly-next-overdue",
        name: "주간 예정 시각 초과 작업",
        enabled: true,
        rrule: "FREQ=WEEKLY;BYDAY=SA;BYHOUR=9",
        createdAt: new Date(FIXED_NOW_MS - 2 * DAY_MS).toISOString(), // 2d < 7d + 12h
        nextRunAt: new Date(FIXED_NOW_MS - 13 * HOUR_MS).toISOString(), // 13h > 12h grace
      },
    ]);
    const wdStopped = runWatchdog(
      { heartbeatsDir: hbDir, offline: true, now: FIXED_NOW_MS },
      { runCommand: stoppedRunner }
    );
    assert.equal(wdStopped.exitCode, 1);
    assert.equal(wdStopped.complete, true);
    assert.equal(wdStopped.digest.automations.scheduled[0].effectiveStatus, "NEVER_RUN_OVERDUE");
    assert.ok(wdStopped.alerts.some((a) => a.code === "AUTOMATION_NEVER_RUN" && a.severity === "high"));

    // ④ 타임스탬프 필드 모두 누락/파싱 불가 시 Fail-Closed -> unknownSources, complete=false, exit 2
    const missingTsRunner = makeRunner([
      {
        id: "never-run-no-ts",
        name: "타임스탬프 누락 작업",
        enabled: true,
        rrule: "FREQ=DAILY",
      },
    ]);
    const wdMissingTs = runWatchdog(
      { heartbeatsDir: hbDir, offline: true, now: FIXED_NOW_MS },
      { runCommand: missingTsRunner }
    );
    assert.equal(wdMissingTs.exitCode, 2);
    assert.equal(wdMissingTs.complete, false);
    assert.equal(wdMissingTs.digest.automations.scheduled[0].effectiveStatus, "NEVER_RUN_UNKNOWN");
    assert.ok(wdMissingTs.unknownSources.some((u) => u.source === "orca.automations.schedule"));

    // ⑤ 활성 scheduled 자동화 마지막 실행이 cadenceMs + graceMs 이상 지연 -> AUTOMATION_SCHEDULE_STALE 경보
    const staleRunRunner = makeRunner(
      [
        {
          id: "weekday-stale",
          name: "평일 정기 점검 지연",
          enabled: true,
          rrule: "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=8",
        },
      ],
      [
        {
          id: "run-old",
          automationId: "weekday-stale",
          status: "completed",
          startedAt: FIXED_NOW_MS - 90 * HOUR_MS, // 90h >= 72h + 12h(84h)
        },
      ]
    );
    const wdStale = runWatchdog(
      { heartbeatsDir: hbDir, offline: true, now: FIXED_NOW_MS },
      { runCommand: staleRunRunner }
    );
    assert.equal(wdStale.exitCode, 1);
    assert.equal(wdStale.complete, true);
    assert.equal(wdStale.digest.automations.scheduled[0].effectiveStatus, "SCHEDULE_STALE");
    assert.ok(wdStale.alerts.some((a) => a.code === "AUTOMATION_SCHEDULE_STALE" && a.severity === "high"));
  } finally {
    await rm(tmpDir, { recursive: true, force: true });
  }
});
