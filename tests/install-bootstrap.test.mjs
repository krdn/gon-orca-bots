import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ARBITER_RUNTIME_MODULES,
  DEFAULT_REPO_ROOT,
  discoverOrcaBots,
  installSystem,
  renderTemplateForHome,
  runDoctor,
} from "../scripts/install.mjs";
import { computeImportClosure } from "../src/rsi-guard.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const EXPECTED_SRC_MODULE_COUNT = readdirSync(path.join(DEFAULT_REPO_ROOT, "src")).filter((f) =>
  f.endsWith(".mjs")
).length;

test("install-1. 타 계정 임시 HOME에 2회 연속 멱등 설치 시 미치환 경로 0건·bot.json 이름 매핑·원장 보존을 보장한다", async () => {
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "gon-orca-install-"));
  const fakeHome = path.join(tmpBase, "alice-host");

  try {
    // Orca가 bot-1, bot-7처럼 일련번호 폴더명으로 생성한 케이스 + 일반 이름 케이스 혼합 구성
    const bot1Dir = path.join(fakeHome, ".orca/bots/bot-1");
    const bot7Dir = path.join(fakeHome, ".orca/bots/bot-7");
    const reviewerDir = path.join(fakeHome, ".orca/bots/dev-reviewer");
    const arbiterDir = path.join(fakeHome, ".orca/bots/decision-arbiter");

    await mkdir(bot1Dir, { recursive: true });
    await mkdir(bot7Dir, { recursive: true });
    await mkdir(reviewerDir, { recursive: true });
    await mkdir(path.join(arbiterDir, "memory"), { recursive: true });

    await writeFile(path.join(bot1Dir, "bot.json"), JSON.stringify({ id: "id-1", name: "생성봇", agent: "antigravity" }));
    await writeFile(path.join(bot7Dir, "bot.json"), JSON.stringify({ id: "id-7", name: "dev-core", agent: "antigravity" }));
    await writeFile(path.join(reviewerDir, "bot.json"), JSON.stringify({ id: "id-r", name: "dev-reviewer", agent: "antigravity" }));
    await writeFile(path.join(arbiterDir, "bot.json"), JSON.stringify({ id: "id-a", name: "decision-arbiter", agent: "antigravity" }));

    // 기존 안목 원장 데이터가 절대 손실되지 않아야 함
    const existingLedgerLine = '{"caseId":"keep-me","project":"global"}\n';
    await writeFile(path.join(arbiterDir, "memory/taste-ledger.jsonl"), existingLedgerLine, "utf8");

    // /home/gonzalez 같은 유사 접두어는 치환하지 않는지 단위 검증
    assert.equal(
      renderTemplateForHome("path=/home/gon/orca and /home/gonzalez/keep", fakeHome),
      `path=${fakeHome}/orca and /home/gonzalez/keep`
    );

    // 1차 설치 (--apply-souls 포함)
    const first = installSystem({ homeDir: fakeHome, repoRoot: DEFAULT_REPO_ROOT, applySouls: true });
    assert.equal(first.ok, true);
    assert.equal(first.deployedModulesCount, EXPECTED_SRC_MODULE_COUNT);
    assert.equal(first.configuredBots.length, 4);
    assert.deepEqual(first.missingBots.sort(), ["dev-orchestrator", "dev-ui", "orca-optimizer"]);

    // bot-1(생성봇), bot-7(dev-core), dev-reviewer, decision-arbiter 산출물 및 미치환 '/home/gon/' 0건 검증
    const checkFiles = [
      path.join(fakeHome, ".agents/skills/gon-orca-bots/SKILL.md"),
      path.join(fakeHome, ".local/opt/decision-arbiter/SOUL.template.md"),
      path.join(bot1Dir, "skills/multi-bot-factory/SKILL.md"),
      path.join(bot7Dir, "SOUL.md"),
      path.join(bot7Dir, "skills/bug-reproduction/SKILL.md"),
      path.join(reviewerDir, "SOUL.md"),
      path.join(reviewerDir, "skills/pr-review-checklist/SKILL.md"),
      path.join(arbiterDir, "SOUL.md"),
    ];
    for (const f of checkFiles) {
      assert.equal(existsSync(f), true, `설치 파일 누락: ${f}`);
      const text = readFileSync(f, "utf8");
      assert.equal(text.includes("/home/gon/"), false, `미치환 /home/gon/ 잔재 발견: ${f}`);
    }

    // 소유자가 SOUL.md를 커스터마이징한 뒤 기본 installSystem(applySouls=false) 재실행 시 보호되는지 검증
    const customSoul = "# Custom Owner SOUL\nDo not clobber without --apply-souls.\n";
    await writeFile(path.join(bot7Dir, "SOUL.md"), customSoul, "utf8");

    const second = installSystem({ homeDir: fakeHome, repoRoot: DEFAULT_REPO_ROOT, applySouls: false });
    assert.equal(second.ok, true);
    assert.equal(readFileSync(path.join(bot7Dir, "SOUL.md"), "utf8"), customSoul);
    assert.equal(readFileSync(path.join(arbiterDir, "memory/taste-ledger.jsonl"), "utf8"), existingLedgerLine);

    // runDoctor 읽기 전용 진단 통과 검증
    const doc = runDoctor({ homeDir: fakeHome, repoRoot: DEFAULT_REPO_ROOT });
    assert.equal(doc.ok, true, `doctor 실패: ${JSON.stringify(doc.issues)}`);
    assert.equal(doc.symlinkOk, true);
    assert.equal(doc.deployedModulesCount, EXPECTED_SRC_MODULE_COUNT);
    assert.equal(discoverOrcaBots(fakeHome).get("dev-core")?.dirName, "bot-7");
  } finally {
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("install-2. 중립 심볼릭 링크 경로에 일반 디렉터리가 이미 존재하면 덮어쓰지 않고 즉시 차단한다", async () => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "gon-orca-collide-"));
  try {
    const collidingDir = path.join(tmpHome, ".local/opt/gon-orca-bots");
    await mkdir(collidingDir, { recursive: true });
    const markerFile = path.join(collidingDir, "keep.txt");
    await writeFile(markerFile, "important", "utf8");

    assert.throws(
      () => installSystem({ homeDir: tmpHome, repoRoot: DEFAULT_REPO_ROOT }),
      /심볼릭 링크 생성 거부/
    );
    assert.equal(readFileSync(markerFile, "utf8"), "important");
  } finally {
    await rm(tmpHome, { recursive: true, force: true });
  }
});

test("install-3. 격리된 타 계정 HOME 환경변수 하위 프로세스에서도 심볼릭 링크 CLI와 동적 홈 라우팅이 정상 동작한다", async () => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "gon-orca-subproc-"));
  try {
    installSystem({ homeDir: tmpHome, repoRoot: DEFAULT_REPO_ROOT });
    const deployedRouter = path.join(tmpHome, ".local/opt/gon-orca-bots/triage-router.mjs");

    // 1) 타 계정 홈 하위 gon-stock03 워크스페이스 경로 -> Q4 공용 dev-* 개발 라우팅 + 고정 KIS 잠금 불변
    const stockRes = spawnSync(
      process.execPath,
      [
        deployedRouter,
        "--compact",
        "--state",
        JSON.stringify({
          cwd: path.join(tmpHome, "orca/workspaces/gon-stock03/worker-a"),
          event: "pr_opened",
          files: ["server/kis.ts"],
        }),
      ],
      {
        encoding: "utf8",
        env: { ...process.env, HOME: tmpHome, GON_ORCA_BOTS_HOME: tmpHome, JEV_BIN: "/nonexistent/jev" },
      }
    );
    assert.equal(stockRes.status, 0, stockRes.stderr);
    const stockJson = JSON.parse(stockRes.stdout.trim());
    assert.equal(stockJson.ok, true);
    assert.equal(stockJson.canonicalRepoKey, "krdn/gon-stock03");
    assert.equal(stockJson.decision.targetBot, "bot:dev-core");
    assert.equal(stockJson.decision.reviewBot, "bot:dev-reviewer");
    assert.equal(stockJson.decision.singleKisSessionLock, true);
    assert.equal(stockJson.decision.exclusiveLockPath, "/tmp/gon-stock03-kis.lock");
    assert.deepEqual(stockJson.decision.reviewWorker, {
      agent: "claude",
      model: "claude-opus-5-5",
      effort: "high",
    });
    assert.deepEqual(stockJson.decision.fallbackReviewWorker, {
      agent: "antigravity",
      model: "gemini-4-neon-xhigh",
      effort: "xhigh",
      sameFamilyFallback: true,
      requiresTrackAOnFallback: true,
      requiresOwnerConfirmationOnFallback: true,
    });
    assert.notEqual(
      stockJson.decision.fallbackReviewWorker.model,
      stockJson.decision.primaryWorker.model
    );

    // 2) 일반 저장소(orca-chat-tts) -> 공용 dev-* 4봇 귀속 및 KIS 잠금 비활성
    const devRes = spawnSync(
      process.execPath,
      [
        deployedRouter,
        "--require-explicit-project",
        "--compact",
        "--state",
        JSON.stringify({
          repo: "krdn/orca-chat-tts",
          event: "pr_opened",
          files: ["bin/orca-tts"],
        }),
      ],
      {
        encoding: "utf8",
        env: { ...process.env, HOME: tmpHome, GON_ORCA_BOTS_HOME: tmpHome, JEV_BIN: "/nonexistent/jev" },
      }
    );
    assert.equal(devRes.status, 0, devRes.stderr);
    const devJson = JSON.parse(devRes.stdout.trim());
    assert.equal(devJson.ok, true);
    assert.equal(devJson.canonicalRepoKey, "krdn/orca-chat-tts");
    assert.equal(devJson.decision.targetBot, "bot:dev-core");
    assert.equal(devJson.decision.reviewBot, "bot:dev-reviewer");
    assert.equal(devJson.decision.singleKisSessionLock, false);
    assert.deepEqual(devJson.decision.reviewWorker, {
      agent: "claude",
      model: "claude-sonnet-5-5",
      effort: "high",
    });
    assert.deepEqual(devJson.decision.fallbackReviewWorker, {
      agent: "antigravity",
      model: "gemini-4-carbon-high",
      effort: "high",
      sameFamilyFallback: true,
      requiresTrackAOnFallback: false,
      requiresOwnerConfirmationOnFallback: true,
    });
    assert.notEqual(
      devJson.decision.fallbackReviewWorker.model,
      devJson.decision.primaryWorker.model
    );

    // 3) 배포된 dev-reviewer SOUL 템플릿이 소유자 확정 로컬 Claude CLI 우선 + Carbon↔Neon 서브모델 반전 Gemini 폴백을 고정하는지 검증(M14 차단)
    const revSoulText = readFileSync(path.join(REPO_ROOT, "templates/dev-reviewer.SOUL.md"), "utf8");
    assert.match(revSoulText, /--agent claude --model claude-sonnet-5-5 --effort high/);
    assert.match(revSoulText, /--agent claude --model claude-opus-5-5 --effort high/);
    assert.match(revSoulText, /--agent antigravity --model gemini-4-carbon-high --effort high/);
    assert.match(revSoulText, /--agent antigravity --model gemini-4-neon-xhigh --effort xhigh/);
    assert.match(revSoulText, /requiresTrackAOnFallback/);
    assert.match(revSoulText, /requiresOwnerConfirmationOnFallback/);
    assert.equal(
      /antigravity\s+--model\s+claude-/i.test(revSoulText),
      false,
      "dev-reviewer SOUL 템플릿에 PR-A식 antigravity --model claude-* 회귀 금지"
    );
  } finally {
    await rm(tmpHome, { recursive: true, force: true });
  }
});

test("install-4. ARBITER_RUNTIME_MODULES 각 모듈의 상대 import 폐포는 ARBITER_RUNTIME_MODULES 내부에 완전히 닫혀 있으며 단독 배포 디렉터리에서 정상 로드된다", async () => {
  const srcDir = path.join(REPO_ROOT, "src");
  const allowedSet = new Set(ARBITER_RUNTIME_MODULES);

  for (const modName of ARBITER_RUNTIME_MODULES) {
    const closureRel = computeImportClosure([path.join(srcDir, modName)], {
      relativeTo: srcDir,
    });
    for (const depRel of closureRel) {
      assert.equal(
        allowedSet.has(depRel),
        true,
        `ARBITER_RUNTIME_MODULES('${modName}')가 미포함 모듈('${depRel}')을 상대 import하여 위원회 단독 런타임이 파손됩니다.`
      );
    }
  }

  // 임시 HOME의 decision-arbiter 단독 디렉터리에서 실제 동적 import 성공 여부 확인
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "gon-orca-arbiter-closure-"));
  try {
    installSystem({ homeDir: tmpHome, repoRoot: DEFAULT_REPO_ROOT });
    const arbiterDir = path.join(tmpHome, ".local/opt/decision-arbiter");
    for (const modName of ARBITER_RUNTIME_MODULES) {
      const modUrl = pathToFileURL(path.join(arbiterDir, modName)).href;
      const loaded = await import(modUrl);
      assert.equal(typeof loaded, "object");
    }
  } finally {
    await rm(tmpHome, { recursive: true, force: true });
  }
});
