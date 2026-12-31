import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, symlinkSync } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  ARBITER_RUNTIME_MODULES,
  buildTtsIsolatedEnv,
  DEFAULT_REPO_ROOT,
  DEFAULT_TTS_REPO_URL,
  discoverOrcaBots,
  installOrcaChatTts,
  installSystem,
  MANAGED_SOUL_TEMPLATES,
  MAX_SOUL_BYTES,
  MISSING_FFPLAY_HINT,
  normalizeTtsAnnounceMode,
  OPTIONAL_SPECIALIST_BOTS,
  parseCliArgs,
  readAndValidateSoulTemplate,
  renderTemplateForHome,
  resolveTtsPathsForHome,
  runDoctor,
  STANDARD_CORE_BOTS,
  validateTtsRepoUrl,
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
    assert.deepEqual(first.missingBots.sort(), [
      "dev-orchestrator",
      "dev-ui",
      "model-advisor",
      "orca-optimizer",
    ]);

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

    // ~/.claude/skills/gon-orca-bots 상대 심볼릭 링크 생성 및 .agents 원본 해시/내용 일치 검증
    const claudeSkillLink = path.join(fakeHome, ".claude/skills/gon-orca-bots");
    assert.equal(first.claudeSkillLink, claudeSkillLink);
    assert.equal(lstatSync(claudeSkillLink).isSymbolicLink(), true);
    assert.equal(readlinkSync(claudeSkillLink), "../../.agents/skills/gon-orca-bots");
    assert.equal(
      realpathSync(claudeSkillLink),
      realpathSync(path.join(fakeHome, ".agents/skills/gon-orca-bots"))
    );
    assert.equal(
      readFileSync(path.join(claudeSkillLink, "SKILL.md"), "utf8"),
      readFileSync(path.join(fakeHome, ".agents/skills/gon-orca-bots/SKILL.md"), "utf8")
    );

    // 소유자가 SOUL.md를 커스터마이징한 뒤 기본 installSystem(applySouls=false) 재실행 시 보호·링크 멱등 검증
    const customSoul = "# Custom Owner SOUL\nDo not clobber without --apply-souls.\n";
    await writeFile(path.join(bot7Dir, "SOUL.md"), customSoul, "utf8");

    const second = installSystem({ homeDir: fakeHome, repoRoot: DEFAULT_REPO_ROOT, applySouls: false });
    assert.equal(second.ok, true);
    assert.equal(readFileSync(path.join(bot7Dir, "SOUL.md"), "utf8"), customSoul);
    assert.equal(readFileSync(path.join(arbiterDir, "memory/taste-ledger.jsonl"), "utf8"), existingLedgerLine);
    assert.equal(lstatSync(claudeSkillLink).isSymbolicLink(), true);
    assert.equal(readlinkSync(claudeSkillLink), "../../.agents/skills/gon-orca-bots");

    // runDoctor 읽기 전용 진단 통과 검증
    const doc = runDoctor({ homeDir: fakeHome, repoRoot: DEFAULT_REPO_ROOT });
    assert.equal(doc.ok, true, `doctor 실패: ${JSON.stringify(doc.issues)}`);
    assert.equal(doc.symlinkOk, true);
    assert.equal(doc.claudeSkillSymlinkOk, true);
    assert.equal(doc.deployedModulesCount, EXPECTED_SRC_MODULE_COUNT);
    assert.equal(discoverOrcaBots(fakeHome).get("dev-core")?.dirName, "bot-7");

    // Claude 스킬 심볼릭 링크 제거 시 runDoctor가 불일치를 감지하는지 검증
    await rm(claudeSkillLink, { force: true });
    const docMissingLink = runDoctor({ homeDir: fakeHome, repoRoot: DEFAULT_REPO_ROOT });
    assert.equal(docMissingLink.ok, false);
    assert.equal(docMissingLink.claudeSkillSymlinkOk, false);
    assert.equal(
      docMissingLink.issues.some((msg) => msg.includes("Claude 스킬 심볼릭 링크")),
      true
    );
  } finally {
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("install-2. 중립 심볼릭 링크 및 Claude 스킬 링크 경로에 일반 디렉터리가 이미 존재하면 덮어쓰지 않고 즉시 차단한다", async () => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "gon-orca-collide-"));
  const tmpHomeClaude = await mkdtemp(path.join(os.tmpdir(), "gon-orca-claude-collide-"));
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

    const collidingClaudeSkillDir = path.join(tmpHomeClaude, ".claude/skills/gon-orca-bots");
    await mkdir(collidingClaudeSkillDir, { recursive: true });
    const claudeMarker = path.join(collidingClaudeSkillDir, "keep-skill.txt");
    await writeFile(claudeMarker, "preserve-me", "utf8");

    assert.throws(
      () => installSystem({ homeDir: tmpHomeClaude, repoRoot: DEFAULT_REPO_ROOT }),
      /심볼릭 링크 생성 거부/
    );
    assert.equal(readFileSync(claudeMarker, "utf8"), "preserve-me");
  } finally {
    await rm(tmpHome, { recursive: true, force: true });
    await rm(tmpHomeClaude, { recursive: true, force: true });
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
      agent: "codex",
      model: "gpt-6.3-astra",
      effort: "high",
      sameFamilyFallback: false,
      allowedPlanTypes: ["plus", "pro"],
      minCodexWeeklyFraction: 0.2,
      minCodex5hFraction: 0.2,
      nonProMaxEffort: "high",
      allow3pSonnet: false,
      cliArgs: ["--model", "gpt-6.3-astra", "--effort", "high"],
    });
    assert.deepEqual(stockJson.decision.secondaryReviewWorker, {
      agent: "antigravity",
      model: "claude-opus-5-5-high",
      effort: "high",
      sameFamilyFallback: false,
      quotaBucket: "3p-weekly",
      max3pModel: "claude-opus-5-5-high",
      allow3pSonnet: false,
      useG1Credits: false,
      settings: { useG1Credits: false },
      blockOnSubscriptionError: true,
      cliArgs: [
        "--model",
        "claude-opus-5-5-high",
        "--effort",
        "high",
        "--settings",
        '{"useG1Credits":false}',
      ],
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
      agent: "codex",
      model: "gpt-6.3-astra",
      effort: "high",
      sameFamilyFallback: false,
      allowedPlanTypes: ["plus", "pro"],
      minCodexWeeklyFraction: 0.2,
      minCodex5hFraction: 0.2,
      nonProMaxEffort: "high",
      allow3pSonnet: false,
      cliArgs: ["--model", "gpt-6.3-astra", "--effort", "high"],
    });
    assert.deepEqual(devJson.decision.secondaryReviewWorker, {
      agent: "antigravity",
      model: "claude-opus-5-5-high",
      effort: "high",
      sameFamilyFallback: false,
      quotaBucket: "3p-weekly",
      max3pModel: "claude-opus-5-5-high",
      allow3pSonnet: false,
      useG1Credits: false,
      settings: { useG1Credits: false },
      blockOnSubscriptionError: true,
      cliArgs: [
        "--model",
        "claude-opus-5-5-high",
        "--effort",
        "high",
        "--settings",
        '{"useG1Credits":false}',
      ],
    });
    assert.deepEqual(devJson.decision.fallbackReviewWorker, {
      agent: "antigravity",
      model: "gemini-4-carbon-high",
      effort: "high",
      sameFamilyFallback: true,
      requiresTrackAOnFallback: true,
      requiresOwnerConfirmationOnFallback: true,
    });
    assert.notEqual(
      devJson.decision.fallbackReviewWorker.model,
      devJson.decision.primaryWorker.model
    );

    // 3) 배포된 dev-reviewer SOUL 템플릿이 Phase 1 SSOT 3단계 리뷰 사다리(① Codex Plus/Pro gpt-6.3-astra high [>20%, non-pro high 상한] → ② 무료 3P Opus [>=25%, 5h>=20%, useG1Credits:false, Sonnet 5.5 퇴출] → ③ Carbon High / Carbon→Neon XHigh 반전)를 고정하는지 검증
    const revSoulText = readFileSync(path.join(REPO_ROOT, "templates/dev-reviewer.SOUL.md"), "utf8");
    assert.match(revSoulText, /--agent codex --model gpt-6\.3-astra --effort high/);
    assert.match(revSoulText, /--agent antigravity --model claude-opus-5-5-high --effort high/);
    assert.match(revSoulText, /useG1Credits/);
    assert.match(revSoulText, /claude-sonnet-5-5.*퇴출|claude-sonnet-5-5.*금지/);
    assert.match(revSoulText, /0\.25/);
    assert.match(revSoulText, /0\.20/);
    assert.match(revSoulText, /payment is past due/);
    assert.match(revSoulText, /3p-weekly/);
    assert.match(revSoulText, /3p-5h/);
    assert.match(revSoulText, /--agent antigravity --model gemini-4-carbon-high --effort high/);
    assert.match(revSoulText, /--agent antigravity --model gemini-4-neon-xhigh/);
    assert.doesNotMatch(revSoulText, /gemini-4-neon-xhigh\s+--effort\s+xhigh/);
    assert.match(revSoulText, /requiresTrackAOnFallback/);
    assert.match(revSoulText, /requiresOwnerConfirmationOnFallback/);
    // 미가입 로컬 `--agent claude`는 금지 또는 재가입(`claude: enabled`) 조건부 문맥에서만 허용
    for (const line of revSoulText.split("\n")) {
      if (/--agent\s+claude\b/i.test(line)) {
        assert.match(
          line,
          /금지|재가입|claude:\s*enabled/,
          `dev-reviewer SOUL에서 미가입 로컬 --agent claude는 금지/재가입 조건부 문맥만 허용: ${line}`
        );
      }
    }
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

/**
 * 테스트 전용 격리 로컬 bare Git 저장소(`origin.git`)와 작업 시드(`seed`)를 생성한다.
 * 더미 `install.sh` 및 `orca-tts`는 외부 네트워크·오디오 재생 없이 격리 `$HOME`만 사용한다.
 * @param {string} baseDir
 */
async function createFakeTtsRemoteRepo(baseDir) {
  const seedDir = path.join(baseDir, "tts-seed");
  const bareDir = path.join(baseDir, "tts-origin.git");
  await mkdir(path.join(seedDir, "bin"), { recursive: true });
  await mkdir(path.join(seedDir, "src"), { recursive: true });

  execFileSync("git", ["init", "--bare", "-b", "main", bareDir], { encoding: "utf8" });
  execFileSync("git", ["init", "-b", "main", seedDir], { encoding: "utf8" });
  execFileSync("git", ["config", "user.email", "tts-test@localhost"], { cwd: seedDir });
  execFileSync("git", ["config", "user.name", "TTS Test"], { cwd: seedDir });

  const dummyCli = `#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
const homeDir = process.env.ORCA_TTS_HOME || process.env.HOME;
const configDir = path.join(process.env.XDG_CONFIG_HOME || path.join(homeDir, ".config"), "orca-chat-tts");
const cacheDir = process.env.XDG_CACHE_HOME || path.join(homeDir, ".cache");
const configPath = process.env.ORCA_TTS_CONFIG_PATH || path.join(configDir, "config.json");

if (args[0] === "bot-voices" && args[1] === "on") {
  mkdirSync(path.dirname(configPath), { recursive: true });
  const cfg = existsSync(configPath)
    ? JSON.parse(readFileSync(configPath, "utf8"))
    : { enabled: true, botVoices: { enabled: false, announce: "on-change", announceCooldownSec: 180 } };
  cfg.botVoices = cfg.botVoices || { announce: "on-change", announceCooldownSec: 180 };
  cfg.botVoices.enabled = true;
  if (!cfg.botVoices.announce) cfg.botVoices.announce = "on-change";
  writeFileSync(configPath, JSON.stringify(cfg, null, 2) + "\\n", "utf8");
  console.log("봇별 음성 프로파일(botVoices): ON");
  process.exit(0);
}

if (args[0] === "doctor" && args[1] === "--json") {
  const modePath = path.join(cacheDir, "mock-doctor-mode");
  const mode = existsSync(modePath) ? readFileSync(modePath, "utf8").trim() : "ok";
  if (mode === "invalid-json") {
    console.log("not valid json");
    process.exit(1);
  }
  if (mode === "missing-ffplay") {
    console.log(JSON.stringify({
      ok: false,
      checks: [
        { name: "audio_bins", status: "FAIL", detail: "ffplay와 spd-say 모두 찾을 수 없습니다." },
        { name: "bot_voices", status: "OK", detail: "botVoices=ON" },
      ],
    }));
    process.exit(1);
  }
  console.log(JSON.stringify({
    ok: true,
    checks: [
      { name: "audio_bins", status: "OK", detail: "ffplay=/usr/bin/ffplay" },
      { name: "bot_voices", status: "OK", detail: "botVoices=ON" },
    ],
  }));
  process.exit(0);
}

console.error("unsupported test cli args: " + args.join(" "));
process.exit(1);
`;

  const dummyInstallSh = `#!/usr/bin/env bash
set -euo pipefail
SOURCE_DIR="$(cd "$(dirname "\${BASH_SOURCE[0]}")" && pwd)"
HOME_DIR="\${ORCA_TTS_HOME:-\$HOME}"
XDG_CONFIG="\${XDG_CONFIG_HOME:-\$HOME_DIR/.config}"
XDG_CACHE="\${XDG_CACHE_HOME:-\$HOME_DIR/.cache}"

mkdir -p "$HOME_DIR/.local/bin" "$HOME_DIR/.gemini/config/hooks" "$XDG_CONFIG/orca-chat-tts" "$XDG_CACHE"

node -e '
  const fs = require("node:fs");
  const out = {
    args: process.argv.slice(1),
    env: {
      HOME: process.env.HOME || null,
      ORCA_TTS_HOME: process.env.ORCA_TTS_HOME || null,
      ORCA_TTS_SOURCE_REPO: process.env.ORCA_TTS_SOURCE_REPO || null,
      ORCA_TTS_RUNTIME_DIR: process.env.ORCA_TTS_RUNTIME_DIR || null,
      ORCA_TTS_CONFIG_PATH: process.env.ORCA_TTS_CONFIG_PATH || null,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME || null,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME || null,
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME || null,
      PATH: process.env.PATH || null,
    },
  };
  fs.writeFileSync(process.env.XDG_CACHE_HOME + "/install-sh-invocation.json", JSON.stringify(out, null, 2));
' -- "$@"

cp "$SOURCE_DIR/bin/orca-tts" "$HOME_DIR/.local/bin/orca-tts"
chmod +x "$HOME_DIR/.local/bin/orca-tts"
cat > "$HOME_DIR/.gemini/config/hooks/chat-tts.py" <<'EOF'
#!/usr/bin/env python3
print('{"decision": ""}')
EOF
chmod +x "$HOME_DIR/.gemini/config/hooks/chat-tts.py"

cat > "$HOME_DIR/.gemini/config/hooks.json" <<EOF
{
  "chat-tts": {
    "enabled": true,
    "Stop": [
      {
        "type": "command",
        "command": "python3 '$HOME_DIR/.gemini/config/hooks/chat-tts.py'",
        "timeout": 10
      }
    ]
  }
}
EOF

cat > "$HOME_DIR/.gemini/GEMINI.md" <<'EOF'
<!-- orca-chat-tts:begin -->
6. **음성 브리핑 요약 주석**
<!-- orca-chat-tts:end -->
EOF

if [[ ! -f "$XDG_CONFIG/orca-chat-tts/config.json" ]]; then
  cat > "$XDG_CONFIG/orca-chat-tts/config.json" <<'EOF'
{
  "enabled": true,
  "botVoices": {
    "enabled": false,
    "announce": "on-change",
    "announceCooldownSec": 180
  }
}
EOF
fi
`;

  await writeFile(path.join(seedDir, "bin/orca-tts"), dummyCli, "utf8");
  await chmod(path.join(seedDir, "bin/orca-tts"), 0o755);
  await writeFile(path.join(seedDir, "install.sh"), dummyInstallSh, "utf8");
  await chmod(path.join(seedDir, "install.sh"), 0o755);
  await writeFile(path.join(seedDir, "version.txt"), "v1\n", "utf8");

  execFileSync("git", ["add", "."], { cwd: seedDir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "chore: initial fake tts repo v1"], { cwd: seedDir, stdio: "pipe" });
  execFileSync("git", ["remote", "add", "origin", bareDir], { cwd: seedDir, stdio: "pipe" });
  execFileSync("git", ["push", "-u", "origin", "main"], { cwd: seedDir, stdio: "pipe" });

  return {
    seedDir,
    bareDir,
    async pushVersion(tag) {
      await writeFile(path.join(seedDir, "version.txt"), `${tag}\n`, "utf8");
      execFileSync("git", ["add", "version.txt"], { cwd: seedDir, stdio: "pipe" });
      execFileSync("git", ["commit", "-m", `chore: bump ${tag}`], { cwd: seedDir, stdio: "pipe" });
      execFileSync("git", ["push", "origin", "main"], { cwd: seedDir, stdio: "pipe" });
    },
  };
}

test("install-5. 기본 installSystem()은 TTS·네트워크 호출 없이 기존 호환성을 유지하고 runDoctor()는 참고용 tts 필드를 포함한다", async () => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "gon-orca-no-tts-"));
  try {
    let spawnCalled = 0;
    const forbidSpawn = () => {
      spawnCalled += 1;
      throw new Error("withTts=false일 때 spawnImpl이 호출되어서는 안 됩니다.");
    };

    const res = installSystem({
      homeDir: tmpHome,
      repoRoot: DEFAULT_REPO_ROOT,
      spawnImpl: forbidSpawn,
    });
    assert.equal(res.ok, true);
    assert.equal(res.tts, null);
    assert.equal(spawnCalled, 0);
    assert.equal(DEFAULT_TTS_REPO_URL, "https://github.com/krdn/orca-chat-tts.git");

    const doc = runDoctor({
      homeDir: tmpHome,
      repoRoot: DEFAULT_REPO_ROOT,
      platform: "linux",
      checkCmdImpl: () => true,
    });
    assert.equal(doc.ok, true, `기본 doctor 실패: ${JSON.stringify(doc.issues)}`);
    assert.deepEqual(doc.issues, []);
    assert.equal(doc.tts.installed, false);
    assert.equal(doc.tts.botVoicesEnabled, false);
    assert.ok(doc.tts.issues.length > 0);
  } finally {
    await rm(tmpHome, { recursive: true, force: true });
  }
});

test("install-6. --with-tts 최초 클론 설치·격리 env 주입·ffplay 힌트 및 재실행(ff-only 업데이트·dirty 스킵·오프라인 폴백·비JSON doctor)을 검증한다", async () => {
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "gon-orca-with-tts-"));
  const tmpHome = path.join(tmpBase, "linux-user");
  try {
    const remote = await createFakeTtsRemoteRepo(tmpBase);
    const ttsDir = path.join(tmpHome, "dev/orca-chat-tts");
    const observedCheckCmdArgs = [];

    // 1) 최초 클론 설치 + --tts-skip-venv + ffplay 미설치 힌트 확인
    const first = installSystem({
      homeDir: tmpHome,
      repoRoot: DEFAULT_REPO_ROOT,
      withTts: true,
      ttsRepoUrl: remote.bareDir,
      ttsSkipVenv: true,
      platform: "linux",
      checkCmdImpl: (cmd, args) => {
        observedCheckCmdArgs.push([cmd, args]);
        return cmd !== "ffplay";
      },
    });
    assert.equal(first.ok, true, `1차 설치 실패: ${first.tts?.error}`);
    assert.equal(first.tts.ok, true);
    assert.equal(first.tts.repoAction, "cloned");
    assert.equal(first.tts.ttsDir, ttsDir);
    assert.equal(first.tts.botVoicesEnabled, true);
    assert.equal(first.tts.announceMode, "on-change");
    assert.equal(first.tts.doctorOk, true);
    assert.equal(first.tts.missingAudioHint, MISSING_FFPLAY_HINT);
    assert.deepEqual(
      observedCheckCmdArgs.find(([cmd]) => cmd === "ffplay"),
      ["ffplay", ["-version"]]
    );

    const invocation = JSON.parse(
      readFileSync(path.join(tmpHome, ".cache/install-sh-invocation.json"), "utf8")
    );
    assert.equal(invocation.args.includes("--skip-venv"), true);
    assert.equal(invocation.env.HOME, tmpHome);
    assert.equal(invocation.env.ORCA_TTS_HOME, tmpHome);
    assert.equal(invocation.env.ORCA_TTS_SOURCE_REPO, ttsDir);
    assert.equal(invocation.env.ORCA_TTS_RUNTIME_DIR, path.join(tmpHome, ".cache/orca-chat-tts-run"));
    assert.equal(invocation.env.XDG_CONFIG_HOME, path.join(tmpHome, ".config"));
    assert.equal(invocation.env.XDG_DATA_HOME, path.join(tmpHome, ".local/share"));
    assert.equal(invocation.env.XDG_CACHE_HOME, path.join(tmpHome, ".cache"));
    assert.equal(
      invocation.env.PATH.startsWith(`${path.join(tmpHome, ".local/bin")}${path.delimiter}`),
      true
    );

    // doctor --json이 audio_bins FAIL(ffplay 누락)을 보고할 때도 치명 중단 없이 힌트 반환
    await writeFile(path.join(tmpHome, ".cache/mock-doctor-mode"), "missing-ffplay", "utf8");
    const docMissingFfplay = installOrcaChatTts({
      homeDir: tmpHome,
      ttsRepoUrl: remote.bareDir,
      platform: "linux",
      checkCmdImpl: () => true,
    });
    assert.equal(docMissingFfplay.ok, true);
    assert.equal(docMissingFfplay.doctorOk, false);
    assert.equal(docMissingFfplay.missingAudioHint, MISSING_FFPLAY_HINT);
    assert.equal(
      docMissingFfplay.warnings.some((w) => w.includes("[orca-tts doctor:FAIL] audio_bins")),
      true
    );

    // 2) 원격 main 커밋 추가 후 클린 체크아웃 재실행 -> ff-only 업데이트
    await writeFile(path.join(tmpHome, ".cache/mock-doctor-mode"), "ok", "utf8");
    await remote.pushVersion("v2");
    const second = installSystem({
      homeDir: tmpHome,
      repoRoot: DEFAULT_REPO_ROOT,
      withTts: true,
      ttsRepoUrl: remote.bareDir,
      platform: "linux",
      checkCmdImpl: () => true,
    });
    assert.equal(second.ok, true);
    assert.equal(second.tts.repoAction, "updated");
    assert.equal(second.tts.missingAudioHint, null);
    assert.equal(readFileSync(path.join(ttsDir, "version.txt"), "utf8").trim(), "v2");

    // 3) 로컬 dirty 상태 재실행 -> git 건드리지 않고 skipped-dirty + 경고 + 로컬 파일 보존
    await writeFile(path.join(ttsDir, "version.txt"), "local-dirty\n", "utf8");
    const third = installOrcaChatTts({
      homeDir: tmpHome,
      ttsRepoUrl: remote.bareDir,
      platform: "linux",
      checkCmdImpl: () => true,
    });
    assert.equal(third.ok, true);
    assert.equal(third.repoAction, "skipped-dirty");
    assert.equal(third.warnings.some((w) => w.includes("로컬 변경 사항")), true);
    assert.equal(readFileSync(path.join(ttsDir, "version.txt"), "utf8").trim(), "local-dirty");

    // 4) 워킹트리 복구 후 원격 오프라인(fetch 실패) -> existing + 경고로 정상 설치 지속
    execFileSync("git", ["-C", ttsDir, "checkout", "--", "version.txt"]);
    execFileSync("git", ["-C", ttsDir, "remote", "set-url", "origin", "/nonexistent/offline-tts.git"]);
    const fourth = installOrcaChatTts({
      homeDir: tmpHome,
      ttsRepoUrl: remote.bareDir,
      platform: "linux",
      checkCmdImpl: () => true,
    });
    assert.equal(fourth.ok, true);
    assert.equal(fourth.repoAction, "existing");
    assert.equal(fourth.warnings.some((w) => w.includes("git fetch origin main 실패")), true);

    // 5) doctor --json 비JSON 출력 시에도 치명 실패 없이 doctorOk: false 처리
    await writeFile(path.join(tmpHome, ".cache/mock-doctor-mode"), "invalid-json", "utf8");
    const fifth = installOrcaChatTts({
      homeDir: tmpHome,
      ttsRepoUrl: remote.bareDir,
      platform: "linux",
      checkCmdImpl: () => true,
    });
    assert.equal(fifth.ok, true);
    assert.equal(fifth.doctorOk, false);
    assert.equal(fifth.warnings.some((w) => w.includes("파싱에 실패")), true);

    // 6) Linux 호스트에서 CLI 하위 프로세스(--with-tts --tts-dir --tts-repo) 통합 확인
    if (process.platform === "linux") {
      const cliHome = path.join(tmpBase, "cli-user");
      const customDir = path.join(tmpBase, "custom-tts-checkout");
      const cliProc = spawnSync(
        process.execPath,
        [
          path.join(REPO_ROOT, "scripts/install.mjs"),
          "--home",
          cliHome,
          "--with-tts",
          "--tts-repo",
          remote.bareDir,
          "--tts-dir",
          customDir,
          "--tts-skip-venv",
          "--compact",
        ],
        { encoding: "utf8", timeout: 30000 }
      );
      assert.equal(cliProc.status, 0, cliProc.stderr);
      const cliJson = JSON.parse(cliProc.stdout.trim());
      assert.equal(cliJson.ok, true);
      assert.equal(cliJson.tts.repoAction, "cloned");
      assert.equal(cliJson.tts.ttsDir, customDir);
      assert.equal(cliJson.tts.botVoicesEnabled, true);
      assert.equal(cliJson.tts.announceMode, "on-change");
    }
  } finally {
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("install-7. install.sh 없는 기존 충돌 디렉터리 덮어쓰기 거부 및 비-Linux 플랫폼 안전 차단을 검증한다", async () => {
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "gon-orca-tts-guard-"));
  const tmpHome = path.join(tmpBase, "linux-collide");
  const macHome = path.join(tmpBase, "darwin-host");
  try {
    // 1) install.sh 없는 기존 사용자 디렉터리 보호
    const collidingTtsDir = path.join(tmpHome, "dev/orca-chat-tts");
    await mkdir(collidingTtsDir, { recursive: true });
    const keepFile = path.join(collidingTtsDir, "my-notes.txt");
    await writeFile(keepFile, "do-not-delete", "utf8");

    const res = installSystem({
      homeDir: tmpHome,
      repoRoot: DEFAULT_REPO_ROOT,
      withTts: true,
      ttsDir: collidingTtsDir,
      platform: "linux",
    });
    assert.equal(res.ok, false);
    assert.equal(res.tts.ok, false);
    assert.match(res.tts.error, /install\.sh가 없어 덮어쓰기를 거부/);
    assert.equal(readFileSync(keepFile, "utf8"), "do-not-delete");

    // 2) 비-Linux 플랫폼(darwin)에서 프로세스 실행·디렉터리 생성 0회로 안전 차단
    let macSpawnCount = 0;
    const macRes = installOrcaChatTts({
      homeDir: macHome,
      platform: "darwin",
      spawnImpl: () => {
        macSpawnCount += 1;
        throw new Error("darwin에서는 spawn이 호출되면 안 됩니다.");
      },
    });
    assert.equal(macRes.ok, false);
    assert.equal(macRes.platform, "darwin");
    assert.match(macRes.error, /Linux 환경만 지원/);
    assert.equal(macSpawnCount, 0);
    assert.equal(existsSync(path.join(macHome, "dev/orca-chat-tts")), false);
  } finally {
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("install-8. --tts-repo git 옵션 인젝션·제어문자 및 CLI 누락 인자 차단을 검증한다", async () => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "gon-orca-tts-sec-"));
  try {
    let spawnCount = 0;
    const forbidSpawn = () => {
      spawnCount += 1;
      throw new Error("위험한 입력으로 spawn이 호출되면 안 됩니다.");
    };

    const badRepos = [
      "--upload-pack=touch /tmp/pwn",
      "-u origin",
      "https://example.com/repo.git\n--upload-pack=x",
      "https://example.com/repo.git\0",
      "ext::sh -c id",
      "   ",
      "",
      null,
      123,
    ];
    for (const bad of badRepos) {
      assert.equal(validateTtsRepoUrl(bad).ok, false, `차단 실패: ${String(bad)}`);
      const res = installOrcaChatTts({
        homeDir: tmpHome,
        ttsRepoUrl: bad,
        platform: "linux",
        spawnImpl: forbidSpawn,
      });
      assert.equal(res.ok, false);
    }
    assert.equal(spawnCount, 0);

    // parseCliArgs 값 누락 및 '--' 시작 인자 차단 검증
    const badArgLists = [
      ["--home"],
      ["--home", "--with-tts"],
      ["--tts-dir"],
      ["--tts-dir", "--check"],
      ["--tts-repo"],
      ["--tts-repo", "--with-tts"],
      ["--tts-repo=--upload-pack=evil"],
      ["--tts-repo=-oProxyCommand=evil"],
      ["--home="],
      ["--unknown-flag"],
    ];
    for (const argv of badArgLists) {
      assert.throws(() => parseCliArgs(argv), /옵션|알 수 없는/);
    }

    // 실제 CLI 프로세스 종료 코드 1 확인
    const cliFail = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "scripts/install.mjs"), "--tts-repo", "--with-tts"],
      { encoding: "utf8", timeout: 10000 }
    );
    assert.equal(cliFail.status, 1);
    const errObj = JSON.parse(cliFail.stderr.trim());
    assert.equal(errObj.ok, false);
    assert.match(errObj.error, /누락/);
  } finally {
    await rm(tmpHome, { recursive: true, force: true });
  }
});

test("install-9. runDoctor({ withTts: true }) 정상 통과 및 항목 누락(botVoices·hooks·GEMINI·ffplay·비Linux) 실패 감지를 검증한다", async () => {
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "gon-orca-doctor-tts-"));
  const tmpHome = path.join(tmpBase, "doctor-user");
  try {
    const remote = await createFakeTtsRemoteRepo(tmpBase);

    const installed = installSystem({
      homeDir: tmpHome,
      repoRoot: DEFAULT_REPO_ROOT,
      withTts: true,
      ttsRepoUrl: remote.bareDir,
      platform: "linux",
      checkCmdImpl: () => true,
    });
    assert.equal(installed.ok, true);

    // 1) 정상 상태 통과
    const docOk = runDoctor({
      homeDir: tmpHome,
      repoRoot: DEFAULT_REPO_ROOT,
      withTts: true,
      platform: "linux",
      checkCmdImpl: (cmd, args) => {
        if (cmd === "ffplay") {
          assert.deepEqual(args, ["-version"]);
        }
        return true;
      },
    });
    assert.equal(docOk.ok, true, `doctor --with-tts 실패: ${JSON.stringify(docOk.issues)}`);
    assert.deepEqual(docOk.issues, []);
    assert.equal(docOk.tts.installed, true);
    assert.equal(docOk.tts.cliExists, true);
    assert.equal(docOk.tts.hookExists, true);
    assert.equal(docOk.tts.hookRegistered, true);
    assert.equal(docOk.tts.geminiRulePresent, true);
    assert.equal(docOk.tts.botVoicesEnabled, true);
    assert.equal(docOk.tts.announceMode, "on-change");
    assert.equal(docOk.tts.tools.python3, true);
    assert.equal(docOk.tts.tools.ffplay, true);

    // 2) botVoices.enabled: false -> withTts: true 실패 vs 기본 runDoctor 호환 유지
    const configPath = path.join(tmpHome, ".config/orca-chat-tts/config.json");
    const origConfig = readFileSync(configPath, "utf8");
    await writeFile(
      configPath,
      JSON.stringify({ enabled: true, botVoices: { enabled: false, announce: "on-change" } }),
      "utf8"
    );
    const docDisabledBv = runDoctor({
      homeDir: tmpHome,
      repoRoot: DEFAULT_REPO_ROOT,
      withTts: true,
      platform: "linux",
      checkCmdImpl: () => true,
    });
    assert.equal(docDisabledBv.ok, false);
    assert.equal(docDisabledBv.tts.botVoicesEnabled, false);
    assert.equal(docDisabledBv.issues.some((m) => m.includes("botVoices.enabled")), true);

    const docDefaultCompat = runDoctor({
      homeDir: tmpHome,
      repoRoot: DEFAULT_REPO_ROOT,
      platform: "linux",
      checkCmdImpl: () => true,
    });
    assert.equal(docDefaultCompat.ok, true);
    assert.equal(docDefaultCompat.tts.botVoicesEnabled, false);
    await writeFile(configPath, origConfig, "utf8");

    // 3) hooks.json chat-tts 누락 감지
    const hooksPath = path.join(tmpHome, ".gemini/config/hooks.json");
    const origHooks = readFileSync(hooksPath, "utf8");
    await writeFile(hooksPath, JSON.stringify({ herdr: { enabled: true } }), "utf8");
    const docNoHook = runDoctor({
      homeDir: tmpHome,
      repoRoot: DEFAULT_REPO_ROOT,
      withTts: true,
      platform: "linux",
      checkCmdImpl: () => true,
    });
    assert.equal(docNoHook.ok, false);
    assert.equal(docNoHook.tts.hookRegistered, false);
    await writeFile(hooksPath, origHooks, "utf8");

    // 4) GEMINI.md 마커 손상(역순/누락) 감지
    const geminiPath = path.join(tmpHome, ".gemini/GEMINI.md");
    const origGemini = readFileSync(geminiPath, "utf8");
    await writeFile(
      geminiPath,
      "<!-- orca-chat-tts:end -->\nbroken\n<!-- orca-chat-tts:begin -->\n",
      "utf8"
    );
    const docBadGemini = runDoctor({
      homeDir: tmpHome,
      repoRoot: DEFAULT_REPO_ROOT,
      withTts: true,
      platform: "linux",
      checkCmdImpl: () => true,
    });
    assert.equal(docBadGemini.ok, false);
    assert.equal(docBadGemini.tts.geminiRulePresent, false);
    await writeFile(geminiPath, origGemini, "utf8");

    // 5) ffplay 미설치 및 비-Linux 플랫폼 감지
    const docNoFfplay = runDoctor({
      homeDir: tmpHome,
      repoRoot: DEFAULT_REPO_ROOT,
      withTts: true,
      platform: "linux",
      checkCmdImpl: (cmd) => cmd !== "ffplay",
    });
    assert.equal(docNoFfplay.ok, false);
    assert.equal(docNoFfplay.tts.tools.ffplay, false);
    assert.equal(docNoFfplay.issues.includes(MISSING_FFPLAY_HINT), true);

    const docMac = runDoctor({
      homeDir: tmpHome,
      repoRoot: DEFAULT_REPO_ROOT,
      withTts: true,
      platform: "darwin",
      checkCmdImpl: () => true,
    });
    assert.equal(docMac.ok, false);
    assert.equal(docMac.issues.some((m) => m.includes("Linux 환경만 지원")), true);

    // 6) CLI --check --with-tts 실패 exit 1 및 --help 문구 검증
    const emptyHome = path.join(tmpBase, "empty-home");
    const cliDocFail = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "scripts/install.mjs"), "--check", "--with-tts", "--home", emptyHome],
      { encoding: "utf8", timeout: 10000 }
    );
    assert.equal(cliDocFail.status, 1);
    const cliDocJson = JSON.parse(cliDocFail.stdout);
    assert.equal(cliDocJson.ok, false);
    assert.equal(cliDocJson.tts.installed, false);

    const helpProc = spawnSync(
      process.execPath,
      [path.join(REPO_ROOT, "scripts/install.mjs"), "--help"],
      { encoding: "utf8", timeout: 10000 }
    );
    assert.equal(helpProc.status, 0);
    for (const flag of ["--with-tts", "--tts-repo", "--tts-dir", "--tts-skip-venv"]) {
      assert.equal(helpProc.stdout.includes(flag), true, `--help에 ${flag} 누락`);
    }
  } finally {
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("install-10. [MN-1] 격리 홈(--home) 실행 시 호출 셸의 ORCA_TTS_SOURCE_REPO·ORCA_TTS_* 누수를 차단한다", async () => {
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "gon-orca-mn1-"));
  const hostLeakDir = path.join(tmpBase, "host-leak-source");
  const hostConfigDir = path.join(tmpBase, "host-xdg-config");
  const hostConfigPath = path.join(tmpBase, "host-custom-config.json");
  const flagPath = path.join(tmpBase, "host-touched.flag");
  const isolatedHome = path.join(tmpBase, "isolated-user");
  const sysIsolatedHome = path.join(tmpBase, "sys-isolated-user");

  try {
    const remote = await createFakeTtsRemoteRepo(tmpBase);

    await mkdir(hostLeakDir, { recursive: true });
    const trapInstallSh = `#!/usr/bin/env bash
touch ${JSON.stringify(flagPath)}
exit 99
`;
    await writeFile(path.join(hostLeakDir, "install.sh"), trapInstallSh, "utf8");
    await chmod(path.join(hostLeakDir, "install.sh"), 0o755);

    const pollutedEnv = {
      ...process.env,
      ORCA_TTS_SOURCE_REPO: hostLeakDir,
      ORCA_TTS_CONFIG_PATH: hostConfigPath,
      XDG_CONFIG_HOME: hostConfigDir,
      XDG_RUNTIME_DIR: path.join(tmpBase, "host-runtime"),
    };

    const res = installOrcaChatTts({
      homeDir: isolatedHome,
      ttsRepoUrl: remote.bareDir,
      platform: "linux",
      env: pollutedEnv,
      checkCmdImpl: () => true,
    });
    assert.equal(res.ok, true, res.error || "");
    assert.equal(res.ttsDir, path.join(isolatedHome, "dev/orca-chat-tts"));
    assert.equal(existsSync(flagPath), false, "호스트 ORCA_TTS_SOURCE_REPO가 실행되면 안 됩니다.");

    const invocation = JSON.parse(
      readFileSync(path.join(isolatedHome, ".cache/install-sh-invocation.json"), "utf8")
    );
    assert.equal(invocation.env.ORCA_TTS_SOURCE_REPO, path.join(isolatedHome, "dev/orca-chat-tts"));
    assert.equal(invocation.env.ORCA_TTS_CONFIG_PATH, null);
    assert.equal(invocation.env.XDG_CONFIG_HOME, path.join(isolatedHome, ".config"));

    const sysRes = installSystem({
      homeDir: sysIsolatedHome,
      repoRoot: DEFAULT_REPO_ROOT,
      withTts: true,
      ttsRepoUrl: remote.bareDir,
      platform: "linux",
      env: pollutedEnv,
      checkCmdImpl: () => true,
    });
    assert.equal(sysRes.ok, true, sysRes.tts?.error || "");
    assert.equal(sysRes.tts.ttsDir, path.join(sysIsolatedHome, "dev/orca-chat-tts"));
    assert.equal(existsSync(flagPath), false);

    // 명시적 ttsDir 지정 시에는 격리 홈에서도 해당 경로를 정상 우선 적용한다
    const explicitDir = path.join(tmpBase, "explicit-isolated-tts");
    const explicitHome = path.join(tmpBase, "explicit-home");
    const explicitRes = installOrcaChatTts({
      homeDir: explicitHome,
      ttsDir: explicitDir,
      ttsRepoUrl: remote.bareDir,
      platform: "linux",
      env: pollutedEnv,
      checkCmdImpl: () => true,
    });
    assert.equal(explicitRes.ok, true, explicitRes.error || "");
    assert.equal(explicitRes.ttsDir, explicitDir);
    assert.equal(existsSync(flagPath), false);

    // Linux 호스트에서 CLI 하위 프로세스(--home)에 ORCA_TTS_SOURCE_REPO가 주입되어도 누수 차단
    if (process.platform === "linux") {
      const cliHome = path.join(tmpBase, "cli-isolated-home");
      const cliProc = spawnSync(
        process.execPath,
        [
          path.join(REPO_ROOT, "scripts/install.mjs"),
          "--home",
          cliHome,
          "--with-tts",
          "--tts-repo",
          remote.bareDir,
          "--tts-skip-venv",
          "--compact",
        ],
        {
          encoding: "utf8",
          timeout: 30000,
          env: pollutedEnv,
        }
      );
      assert.equal(cliProc.status, 0, cliProc.stderr);
      const cliJson = JSON.parse(cliProc.stdout.trim());
      assert.equal(cliJson.ok, true);
      assert.equal(cliJson.tts.ttsDir, path.join(cliHome, "dev/orca-chat-tts"));
      assert.equal(existsSync(flagPath), false);
    }
  } finally {
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("install-11. [MN-2] 기존 .git 체크아웃의 --tts-repo 불일치, 비-main 브랜치, detached HEAD 경고를 검증한다", async () => {
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "gon-orca-mn2-"));
  const tmpHome = path.join(tmpBase, "mn2-user");
  const otherBase = path.join(tmpBase, "other-remote");

  try {
    await mkdir(otherBase, { recursive: true });
    const remote = await createFakeTtsRemoteRepo(tmpBase);
    const otherRemote = await createFakeTtsRemoteRepo(otherBase);
    const ttsDir = path.join(tmpHome, "dev/orca-chat-tts");

    // 1) 최초 클론
    const first = installOrcaChatTts({
      homeDir: tmpHome,
      ttsRepoUrl: remote.bareDir,
      platform: "linux",
      checkCmdImpl: () => true,
    });
    assert.equal(first.ok, true, first.error || "");
    assert.equal(first.repoAction, "cloned");
    assert.equal(first.originUrl, remote.bareDir);

    // 2) 정규화 동치 URL(끝 '/', file:// URL) 전달 시 불일치 경고 없음
    for (const equivUrl of [`${remote.bareDir}/`, pathToFileURL(remote.bareDir).href]) {
      const equivRes = installOrcaChatTts({
        homeDir: tmpHome,
        ttsRepoUrl: equivUrl,
        platform: "linux",
        checkCmdImpl: () => true,
      });
      assert.equal(equivRes.ok, true, equivRes.error || "");
      assert.equal(equivRes.originUrl, remote.bareDir);
      assert.equal(
        equivRes.warnings.some((w) => w.includes("origin 원격")),
        false,
        `동치 URL(${equivUrl})에서 불일치 경고가 발생하면 안 됩니다: ${JSON.stringify(equivRes.warnings)}`
      );
    }

    // 3) 다른 --tts-repo 전달 시 origin 불일치 경고 및 originUrl 노출
    const mismatchRes = installOrcaChatTts({
      homeDir: tmpHome,
      ttsRepoUrl: otherRemote.bareDir,
      platform: "linux",
      checkCmdImpl: () => true,
    });
    assert.equal(mismatchRes.ok, true, mismatchRes.error || "");
    assert.equal(mismatchRes.originUrl, remote.bareDir);
    assert.equal(
      mismatchRes.warnings.some(
        (w) =>
          w.includes("origin 원격") &&
          w.includes(remote.bareDir) &&
          w.includes(otherRemote.bareDir)
      ),
      true,
      `origin 불일치 경고 누락: ${JSON.stringify(mismatchRes.warnings)}`
    );

    // 4) 비-main 브랜치 체크아웃 시 자동 동기화 건너뜀 경고 및 커밋 보존
    execFileSync("git", ["-C", ttsDir, "checkout", "-b", "feature/custom-tts"], { encoding: "utf8" });
    await remote.pushVersion("v2");
    const nonMainRes = installOrcaChatTts({
      homeDir: tmpHome,
      ttsRepoUrl: remote.bareDir,
      platform: "linux",
      checkCmdImpl: () => true,
    });
    assert.equal(nonMainRes.ok, true, nonMainRes.error || "");
    assert.equal(nonMainRes.repoAction, "existing");
    assert.equal(readFileSync(path.join(ttsDir, "version.txt"), "utf8").trim(), "v1");
    assert.equal(
      nonMainRes.warnings.some(
        (w) => w.includes("feature/custom-tts") && w.includes("자동 동기화를 건너뛰고")
      ),
      true,
      `비-main 경고 누락: ${JSON.stringify(nonMainRes.warnings)}`
    );

    // 5) detached HEAD 상태 시 자동 동기화 건너뜀 경고
    const headSha = execFileSync("git", ["-C", ttsDir, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    execFileSync("git", ["-C", ttsDir, "checkout", "--detach", headSha], { encoding: "utf8" });
    const detachedRes = installOrcaChatTts({
      homeDir: tmpHome,
      ttsRepoUrl: remote.bareDir,
      platform: "linux",
      checkCmdImpl: () => true,
    });
    assert.equal(detachedRes.ok, true, detachedRes.error || "");
    assert.equal(detachedRes.repoAction, "existing");
    assert.equal(
      detachedRes.warnings.some(
        (w) => w.includes("detached HEAD") && w.includes("자동 동기화를 건너뛰고")
      ),
      true,
      `detached HEAD 경고 누락: ${JSON.stringify(detachedRes.warnings)}`
    );
  } finally {
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("install-12. [MN-3] 실제 홈(!isIsolatedHome)에서 XDG_CONFIG_HOME · ORCA_TTS_CONFIG_PATH 보존 및 경로 일치를 검증한다", async () => {
  const realHome = path.resolve(os.homedir());
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "gon-orca-mn3-"));

  try {
    const customXdgConfig = path.join(tmpBase, "xdg-config");
    const customXdgData = path.join(tmpBase, "xdg-data");
    const customXdgCache = path.join(tmpBase, "xdg-cache");
    const customXdgRuntime = path.join(tmpBase, "xdg-runtime");
    const customConfigPath = path.join(tmpBase, "override/custom-tts-config.json");
    const fakeRepo = path.join(tmpBase, "tts-src");
    await mkdir(fakeRepo, { recursive: true });
    await writeFile(path.join(fakeRepo, "install.sh"), "#!/usr/bin/env bash\nexit 0\n", "utf8");

    // 1) resolveTtsPathsForHome / buildTtsIsolatedEnv: XDG_CONFIG_HOME만 지정
    const xdgEnv = {
      PATH: process.env.PATH,
      XDG_CONFIG_HOME: customXdgConfig,
      XDG_DATA_HOME: customXdgData,
      XDG_CACHE_HOME: customXdgCache,
      XDG_RUNTIME_DIR: customXdgRuntime,
    };
    const resolvedXdg = resolveTtsPathsForHome(realHome, xdgEnv);
    assert.equal(resolvedXdg.isIsolatedHome, false);
    assert.equal(resolvedXdg.xdgConfigHome, customXdgConfig);
    assert.equal(resolvedXdg.configPath, path.join(customXdgConfig, "orca-chat-tts/config.json"));

    const realEnvOut = buildTtsIsolatedEnv(realHome, fakeRepo, xdgEnv);
    assert.equal(realEnvOut.HOME, realHome);
    assert.equal(realEnvOut.ORCA_TTS_HOME, realHome);
    assert.equal(realEnvOut.ORCA_TTS_SOURCE_REPO, fakeRepo);
    assert.equal(realEnvOut.XDG_CONFIG_HOME, customXdgConfig);
    assert.equal(realEnvOut.XDG_DATA_HOME, customXdgData);
    assert.equal(realEnvOut.XDG_CACHE_HOME, customXdgCache);
    assert.equal(realEnvOut.XDG_RUNTIME_DIR, customXdgRuntime);

    // 2) ORCA_TTS_CONFIG_PATH 우선 적용 및 buildTtsIsolatedEnv 보존
    const cfgOverrideEnv = {
      ...xdgEnv,
      ORCA_TTS_CONFIG_PATH: customConfigPath,
    };
    const resolvedCfgOverride = resolveTtsPathsForHome(realHome, cfgOverrideEnv);
    assert.equal(resolvedCfgOverride.isIsolatedHome, false);
    assert.equal(resolvedCfgOverride.configPath, customConfigPath);

    const realCfgOut = buildTtsIsolatedEnv(realHome, fakeRepo, cfgOverrideEnv);
    assert.equal(realCfgOut.ORCA_TTS_CONFIG_PATH, customConfigPath);
    assert.equal(realCfgOut.XDG_CONFIG_HOME, customXdgConfig);

    // 3) 격리 홈에서는 동일 env를 전달해도 호스트 XDG/ORCA_TTS_*를 완전 제거·격리한다
    const isoHome = path.join(tmpBase, "isolated-home");
    const resolvedIso = resolveTtsPathsForHome(isoHome, cfgOverrideEnv);
    assert.equal(resolvedIso.isIsolatedHome, true);
    assert.equal(resolvedIso.configPath, path.join(isoHome, ".config/orca-chat-tts/config.json"));
    const isoEnvOut = buildTtsIsolatedEnv(isoHome, fakeRepo, cfgOverrideEnv);
    assert.equal(isoEnvOut.XDG_CONFIG_HOME, path.join(isoHome, ".config"));
    assert.equal(isoEnvOut.ORCA_TTS_CONFIG_PATH, undefined);
    assert.equal(isoEnvOut.XDG_RUNTIME_DIR, undefined);

    // 4) 실제 홈 installOrcaChatTts 모킹 검증 (실운영 홈 파일 무접촉, 임시 경로만 사용)
    await mkdir(path.dirname(customConfigPath), { recursive: true });
    await writeFile(
      customConfigPath,
      JSON.stringify({ enabled: true, botVoices: { enabled: true, announce: "always" } }),
      "utf8"
    );

    const observedSpawnEnvs = [];
    const mockSpawn = (cmd, args, opts = {}) => {
      if (cmd === "bash" || (typeof cmd === "string" && cmd.endsWith("orca-tts"))) {
        observedSpawnEnvs.push({ cmd, args, env: opts.env });
      }
      if (args.includes("doctor") && args.includes("--json")) {
        return {
          status: 0,
          error: null,
          stdout: JSON.stringify({ ok: true, checks: [] }),
          stderr: "",
        };
      }
      return { status: 0, error: null, stdout: "", stderr: "" };
    };

    const realInstallRes = installOrcaChatTts({
      homeDir: realHome,
      ttsDir: fakeRepo,
      platform: "linux",
      env: cfgOverrideEnv,
      spawnImpl: mockSpawn,
      checkCmdImpl: () => true,
    });
    assert.equal(realInstallRes.ok, true, realInstallRes.error || "");
    assert.equal(realInstallRes.configPath, customConfigPath);
    assert.equal(realInstallRes.botVoicesEnabled, true);
    assert.equal(realInstallRes.announceMode, "always");
    assert.equal(observedSpawnEnvs.length >= 3, true);
    for (const call of observedSpawnEnvs) {
      assert.equal(call.env.ORCA_TTS_CONFIG_PATH, customConfigPath);
      assert.equal(call.env.XDG_CONFIG_HOME, customXdgConfig);
    }

    // 5) 읽기 전용 runDoctor에서 XDG_CONFIG_HOME 및 ORCA_TTS_CONFIG_PATH 각각 일치 확인
    const xdgOnlyConfigFile = path.join(customXdgConfig, "orca-chat-tts/config.json");
    await mkdir(path.dirname(xdgOnlyConfigFile), { recursive: true });
    await writeFile(
      xdgOnlyConfigFile,
      JSON.stringify({ enabled: true, botVoices: { enabled: true, announce: "off" } }),
      "utf8"
    );
    const docXdgOnly = runDoctor({
      homeDir: realHome,
      repoRoot: DEFAULT_REPO_ROOT,
      platform: "linux",
      env: xdgEnv,
      checkCmdImpl: () => true,
    });
    assert.equal(docXdgOnly.tts.configPath, xdgOnlyConfigFile);
    assert.equal(docXdgOnly.tts.botVoicesEnabled, true);
    assert.equal(docXdgOnly.tts.announceMode, "off");

    const docCfgOverride = runDoctor({
      homeDir: realHome,
      repoRoot: DEFAULT_REPO_ROOT,
      platform: "linux",
      env: cfgOverrideEnv,
      checkCmdImpl: () => true,
    });
    assert.equal(docCfgOverride.tts.configPath, customConfigPath);
    assert.equal(docCfgOverride.tts.botVoicesEnabled, true);
    assert.equal(docCfgOverride.tts.announceMode, "always");
  } finally {
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("install-13. [N-1/N-2/엣지] announce 정규화·git 원격 헬퍼 차단·bot-voices 실패·손상 config.json 처리를 검증한다", async () => {
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "gon-orca-nit-edge-"));
  const tmpHome = path.join(tmpBase, "edge-user");

  try {
    // 1) N-1: announceMode 정규화 단위 및 config.json 반영 검증
    assert.equal(normalizeTtsAnnounceMode("on-change"), "on-change");
    assert.equal(normalizeTtsAnnounceMode("always"), "always");
    assert.equal(normalizeTtsAnnounceMode("off"), "off");
    assert.equal(normalizeTtsAnnounceMode("  off  "), "off");
    for (const invalid of ["invalid", "ALWAYS", "always\n", "", "   ", null, undefined, 123, true]) {
      assert.equal(
        normalizeTtsAnnounceMode(invalid),
        "on-change",
        `잘못된 announce(${String(invalid)}) 폴백 실패`
      );
    }

    // 2) N-2: 모든 git 원격 헬퍼 프로토콜(<helper>::) 차단 vs 정상 URL/경로 허용 검증
    const badHelperUrls = [
      "ext::sh -c id",
      "EXT::echo pwn",
      "fd::17/foo",
      "hg::https://example.com/repo",
      "remote-helper::custom/path",
      "custom+v1.0::foo",
    ];
    for (const badUrl of badHelperUrls) {
      assert.equal(validateTtsRepoUrl(badUrl).ok, false, `원격 헬퍼 차단 실패: ${badUrl}`);
      assert.throws(() => parseCliArgs(["--tts-repo", badUrl]), /--tts-repo/);
    }
    const validUrls = [
      "https://github.com/krdn/orca-chat-tts.git",
      "http://127.0.0.1:8080/orca-chat-tts.git",
      "ssh://git@github.com/krdn/orca-chat-tts.git",
      "file:///tmp/orca-chat-tts.git",
      "git@github.com:krdn/orca-chat-tts.git",
      "/tmp/local/orca-chat-tts",
      "./relative/orca-chat-tts",
    ];
    for (const okUrl of validUrls) {
      assert.equal(validateTtsRepoUrl(okUrl).ok, true, `정상 URL 허용 실패: ${okUrl}`);
    }

    // 3) 기존 announce: "off" 설정 보존 및 잘못된 announce 값의 on-change 폴백 검증
    const remote = await createFakeTtsRemoteRepo(tmpBase);
    const configPath = path.join(tmpHome, ".config/orca-chat-tts/config.json");
    await mkdir(path.dirname(configPath), { recursive: true });
    await writeFile(
      configPath,
      JSON.stringify({ enabled: true, botVoices: { enabled: false, announce: "off" } }),
      "utf8"
    );

    const preservedRes = installOrcaChatTts({
      homeDir: tmpHome,
      ttsRepoUrl: remote.bareDir,
      platform: "linux",
      checkCmdImpl: () => true,
    });
    assert.equal(preservedRes.ok, true, preservedRes.error || "");
    assert.equal(preservedRes.botVoicesEnabled, true);
    assert.equal(preservedRes.announceMode, "off");

    await writeFile(
      configPath,
      JSON.stringify({ enabled: true, botVoices: { enabled: true, announce: "bogus-mode" } }),
      "utf8"
    );
    const fallbackRes = installOrcaChatTts({
      homeDir: tmpHome,
      ttsRepoUrl: remote.bareDir,
      platform: "linux",
      checkCmdImpl: () => true,
    });
    assert.equal(fallbackRes.ok, true, fallbackRes.error || "");
    assert.equal(fallbackRes.announceMode, "on-change");

    const docFallback = runDoctor({
      homeDir: tmpHome,
      repoRoot: DEFAULT_REPO_ROOT,
      platform: "linux",
      checkCmdImpl: () => true,
    });
    assert.equal(docFallback.tts.announceMode, "on-change");

    // 4) 손상된 config.json({broken json, 비객체 JSON) 처리 검증
    for (const corruptPayload of ["{broken json", "[1, 2, 3]"]) {
      await writeFile(configPath, corruptPayload, "utf8");
      const docCorrupt = runDoctor({
        homeDir: tmpHome,
        repoRoot: DEFAULT_REPO_ROOT,
        withTts: true,
        platform: "linux",
        checkCmdImpl: () => true,
      });
      assert.equal(docCorrupt.ok, false);
      assert.equal(
        docCorrupt.issues.some((m) => m.includes("설정 파일 파싱 오류")),
        true,
        `손상 config.json(${corruptPayload}) 오류 누락: ${JSON.stringify(docCorrupt.issues)}`
      );

      const installCorrupt = installOrcaChatTts({
        homeDir: tmpHome,
        ttsRepoUrl: remote.bareDir,
        platform: "linux",
        spawnImpl: (cmd, args, opts) => {
          if (typeof cmd === "string" && cmd.endsWith("orca-tts") && args[0] === "bot-voices") {
            return { status: 0, error: null, stdout: "", stderr: "" };
          }
          return spawnSync(cmd, args, opts);
        },
        checkCmdImpl: () => true,
      });
      assert.equal(installCorrupt.ok, false);
      assert.match(installCorrupt.error, /설정 파일 파싱 실패/);
    }

    // 5) bot-voices on 실패 처리 검증
    const bvFailRes = installOrcaChatTts({
      homeDir: tmpHome,
      ttsRepoUrl: remote.bareDir,
      platform: "linux",
      spawnImpl: (cmd, args, opts) => {
        if (typeof cmd === "string" && cmd.endsWith("orca-tts") && args[0] === "bot-voices") {
          return { status: 1, error: null, stdout: "", stderr: "bot-voices write refused" };
        }
        return spawnSync(cmd, args, opts);
      },
      checkCmdImpl: () => true,
    });
    assert.equal(bvFailRes.ok, false);
    assert.match(bvFailRes.error, /orca-tts bot-voices on 실행 실패/);
    assert.match(bvFailRes.error, /bot-voices write refused/);
  } finally {
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("install-14. model-advisor 런타임 배포·해시 검사·SOUL.md 주입·--offer-bots 카드 발행 및 ARBITER_RUNTIME_MODULES 8종 불변을 검증한다", async () => {
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "gon-orca-ma-install-"));
  const fakeHome = path.join(tmpBase, "bob-host");
  try {
    assert.equal(ARBITER_RUNTIME_MODULES.length, 8);
    assert.equal(ARBITER_RUNTIME_MODULES.includes("model-advisor.mjs"), false);
    const maSpec = STANDARD_CORE_BOTS.find((b) => b.name === "model-advisor");
    assert.ok(maSpec);
    assert.equal(maSpec.offerByDefault, true);
    assert.equal(maSpec.soulTemplate, "model-advisor.SOUL.md");

    // 1) model-advisor 미생성 상태에서 --offer-bots 모의 orca 바이너리 호출 검증
    const fakeBinDir = path.join(tmpBase, "bin");
    const offerLog = path.join(tmpBase, "orca-offer.log");
    await mkdir(fakeBinDir, { recursive: true });
    const fakeOrca = path.join(fakeBinDir, "orca");
    await writeFile(
      fakeOrca,
      `#!/usr/bin/env bash\necho "$@" >> "${offerLog}"\nexit 0\n`,
      "utf8"
    );
    await chmod(fakeOrca, 0o755);

    const offeredRes = installSystem({
      homeDir: fakeHome,
      repoRoot: DEFAULT_REPO_ROOT,
      offerBots: true,
      orcaBin: fakeOrca,
    });
    assert.equal(offeredRes.ok, true);
    assert.ok(offeredRes.missingBots.includes("model-advisor"));
    assert.ok(
      offeredRes.offeredBots.some((b) => b.name === "model-advisor" && b.ok === true),
      "model-advisor offer 카드 발행 성공 필요"
    );
    const offerLogText = readFileSync(offerLog, "utf8");
    assert.match(offerLogText, /bot create --offer --name model-advisor --purpose/);

    // model-advisor.mjs가 런타임 디렉터리에 배포되고 중립 링크로 접근 가능함
    const deployedMa = path.join(fakeHome, ".local/opt/gon-orca-bots/model-advisor.mjs");
    assert.equal(existsSync(deployedMa), true);
    assert.equal(
      existsSync(path.join(fakeHome, ".local/opt/decision-arbiter/model-advisor.mjs")),
      false,
      "decision-arbiter 런타임에 model-advisor.mjs가 혼입되면 안 됩니다."
    );

    // 2) model-advisor 봇 폴더 존재 시 --apply-souls로 model-advisor.SOUL.md 치환 주입 검증
    const maBotDir = path.join(fakeHome, ".orca/bots/model-advisor");
    await mkdir(maBotDir, { recursive: true });
    await writeFile(
      path.join(maBotDir, "bot.json"),
      JSON.stringify({ id: "id-ma", name: "model-advisor", agent: "antigravity" }),
      "utf8"
    );
    const soulRes = installSystem({
      homeDir: fakeHome,
      repoRoot: DEFAULT_REPO_ROOT,
      applySouls: true,
    });
    assert.equal(soulRes.ok, true);
    assert.equal(soulRes.missingBots.includes("model-advisor"), false);
    const maSoulPath = path.join(maBotDir, "SOUL.md");
    assert.equal(existsSync(maSoulPath), true);
    const maSoulText = readFileSync(maSoulPath, "utf8");
    assert.match(maSoulText, /model-advisor/);
    assert.equal(maSoulText.includes("/home/gon/"), false, "model-advisor SOUL.md 내 미치환 /home/gon/ 잔재 발견");

    // 3) runDoctor가 model-advisor.mjs 해시 불일치를 정확히 탐지함
    const docClean = runDoctor({ homeDir: fakeHome, repoRoot: DEFAULT_REPO_ROOT });
    assert.equal(docClean.ok, true, `doctor 실패: ${JSON.stringify(docClean.issues)}`);
    assert.ok(docClean.presentCoreBots.includes("model-advisor"));

    await writeFile(
      path.join(fakeHome, ".local/opt/gon-stock03-bot/model-advisor.mjs"),
      "// tampered\n",
      "utf8"
    );
    const docTampered = runDoctor({ homeDir: fakeHome, repoRoot: DEFAULT_REPO_ROOT });
    assert.equal(docTampered.ok, false);
    assert.ok(docTampered.issues.some((m) => m.includes("model-advisor.mjs")));
  } finally {
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("install-15. [Phase 1 SSOT] model-policy.json·audit-dispatch.mjs 배포·해시 검증 및 선택적 twin-steward SOUL 동기화를 검증한다", async () => {
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "gon-orca-ssot-install-"));
  const fakeHome = path.join(tmpBase, "ssot-host");
  try {
    const twinDir = path.join(fakeHome, ".orca/bots/twin-steward");
    await mkdir(twinDir, { recursive: true });
    await writeFile(
      path.join(twinDir, "bot.json"),
      JSON.stringify({ id: "id-twin", name: "twin-steward", agent: "antigravity" }),
      "utf8"
    );

    const installed = installSystem({ homeDir: fakeHome, repoRoot: DEFAULT_REPO_ROOT, applySouls: true });
    assert.equal(installed.ok, true);
    assert.equal(installed.deployedDataFilesCount, 1);

    const deployedPolicy = path.join(fakeHome, ".local/opt/gon-orca-bots/model-policy.json");
    const deployedDispatch = path.join(fakeHome, ".local/opt/gon-orca-bots/audit-dispatch.mjs");
    assert.equal(existsSync(deployedPolicy), true);
    assert.equal(existsSync(deployedDispatch), true);
    assert.equal(JSON.parse(readFileSync(deployedPolicy, "utf8")).schema, "model-policy-ssot/1");

    // twin-steward SOUL이 동적 홈 치환과 함께 동기화됨
    const twinSoul = readFileSync(path.join(twinDir, "SOUL.md"), "utf8");
    assert.match(twinSoul, /twin-steward/);
    assert.match(twinSoul, /krdn\/ai-dev-atlas/);
    assert.equal(twinSoul.includes("/home/gon/"), false);

    // doctor 정상 통과 후 model-policy.json 변조 시 즉시 탐지
    const cleanDoc = runDoctor({ homeDir: fakeHome, repoRoot: DEFAULT_REPO_ROOT });
    assert.equal(cleanDoc.ok, true, `doctor 실패: ${JSON.stringify(cleanDoc.issues)}`);

    await writeFile(path.join(fakeHome, ".local/opt/gon-stock03-bot/model-policy.json"), "{}\n", "utf8");
    const tamperedDoc = runDoctor({ homeDir: fakeHome, repoRoot: DEFAULT_REPO_ROOT });
    assert.equal(tamperedDoc.ok, false);
    assert.ok(tamperedDoc.issues.some((msg) => msg.includes("model-policy.json")));

    // Minor 10 회귀: 배포본 model-policy.json이 심볼릭 링크로 교체되면 doctor가 즉시 실패 판정
    const realTarget = path.join(tmpBase, "outside-policy.json");
    await writeFile(realTarget, readFileSync(path.join(DEFAULT_REPO_ROOT, "src/model-policy.json"), "utf8"), "utf8");
    const deployedDataPath = path.join(fakeHome, ".local/opt/gon-stock03-bot/model-policy.json");
    await rm(deployedDataPath, { force: true });
    symlinkSync(realTarget, deployedDataPath);
    const symlinkDoc = runDoctor({ homeDir: fakeHome, repoRoot: DEFAULT_REPO_ROOT });
    assert.equal(symlinkDoc.ok, false);
    assert.ok(symlinkDoc.issues.some((msg) => msg.includes("심볼릭 링크") && msg.includes("model-policy.json")));

    // Minor 10 회귀: 원본 저장소에서 src/model-policy.json이 누락되면 installSystem은 즉시 예외, runDoctor는 ok:false + missingSourceDataFiles 보고
    const fakeRepo = path.join(tmpBase, "repo-missing-policy");
    await cp(path.join(DEFAULT_REPO_ROOT, "src"), path.join(fakeRepo, "src"), { recursive: true });
    await cp(path.join(DEFAULT_REPO_ROOT, "profiles"), path.join(fakeRepo, "profiles"), { recursive: true });
    await cp(path.join(DEFAULT_REPO_ROOT, "templates"), path.join(fakeRepo, "templates"), { recursive: true });
    await rm(path.join(fakeRepo, "src/model-policy.json"));

    // Minor 10 회귀(R2 원자성 보강): 원본 src/model-policy.json 누락 시
    // 첫 복사 전 사전 검증에서 즉시 실패해 기존 대상 런타임에 신규 모듈이 복사되거나 기존 파일이 변조되지 않음(무변경)
    const atomicHome = path.join(tmpBase, "home-atomic-existing");
    const existingRuntimeDir = path.join(atomicHome, ".local/opt/gon-stock03-bot");
    await mkdir(existingRuntimeDir, { recursive: true });
    const sentinelPath = path.join(existingRuntimeDir, "triage-router.mjs");
    await writeFile(sentinelPath, "// OLD_SENTINEL_UNTOUCHED\n", "utf8");
    await writeFile(path.join(fakeRepo, "src/r2-atomic-probe-new.mjs"), "// should not be copied\n", "utf8");

    assert.throws(
      () => installSystem({ homeDir: atomicHome, repoRoot: fakeRepo }),
      (err) => err?.code === "ENOENT"
    );
    assert.equal(readFileSync(sentinelPath, "utf8"), "// OLD_SENTINEL_UNTOUCHED\n");
    assert.equal(existsSync(path.join(existingRuntimeDir, "r2-atomic-probe-new.mjs")), false);

    // 신규 대상 홈에서도 사전 검증 실패 시 런타임 디렉터리 자체가 생성되지 않음
    const freshMissingHome = path.join(tmpBase, "home-missing-src");
    assert.throws(
      () => installSystem({ homeDir: freshMissingHome, repoRoot: fakeRepo }),
      (err) => err?.code === "ENOENT"
    );
    assert.equal(existsSync(path.join(freshMissingHome, ".local/opt/gon-stock03-bot")), false);

    const missingSrcDoc = runDoctor({ homeDir: fakeHome, repoRoot: fakeRepo });
    assert.equal(missingSrcDoc.ok, false);
    assert.ok(missingSrcDoc.missingSourceDataFiles.includes("model-policy.json"));
    assert.ok(missingSrcDoc.issues.some((msg) => msg.includes("원본 데이터 파일 누락")));

    // 원본 src/model-policy.json이 스키마 손상/심볼릭 링크여도 fail-closed 거부 및 무변경 유지
    await writeFile(path.join(fakeRepo, "src/model-policy.json"), JSON.stringify({ schema: "wrong" }), "utf8");
    assert.throws(
      () => installSystem({ homeDir: atomicHome, repoRoot: fakeRepo }),
      (err) => err?.code === "INVALID_MODEL_POLICY_SCHEMA"
    );
    assert.equal(readFileSync(sentinelPath, "utf8"), "// OLD_SENTINEL_UNTOUCHED\n");
    assert.equal(existsSync(path.join(existingRuntimeDir, "r2-atomic-probe-new.mjs")), false);

    // Minor 10 R3 회귀 1: 필수 런타임 모듈(src/model-advisor.mjs) 원본 누락 시 첫 복사 전 즉시 실패 및 무변경
    const fakeRepoMissingMod = path.join(tmpBase, "repo-missing-model-advisor");
    await cp(path.join(DEFAULT_REPO_ROOT, "src"), path.join(fakeRepoMissingMod, "src"), { recursive: true });
    await cp(path.join(DEFAULT_REPO_ROOT, "profiles"), path.join(fakeRepoMissingMod, "profiles"), { recursive: true });
    await cp(path.join(DEFAULT_REPO_ROOT, "templates"), path.join(fakeRepoMissingMod, "templates"), { recursive: true });
    await rm(path.join(fakeRepoMissingMod, "src/model-advisor.mjs"));
    await writeFile(path.join(fakeRepoMissingMod, "src/r3-atomic-probe-new.mjs"), "// should not be copied\n", "utf8");

    assert.throws(
      () => installSystem({ homeDir: atomicHome, repoRoot: fakeRepoMissingMod }),
      (err) => err?.code === "ENOENT"
    );
    assert.equal(readFileSync(sentinelPath, "utf8"), "// OLD_SENTINEL_UNTOUCHED\n");
    assert.equal(existsSync(path.join(existingRuntimeDir, "r3-atomic-probe-new.mjs")), false);
    const missingModDoc = runDoctor({ homeDir: fakeHome, repoRoot: fakeRepoMissingMod });
    assert.equal(missingModDoc.ok, false);
    assert.ok(missingModDoc.issues.some((msg) => msg.includes("필수 원본 런타임 모듈 누락")));

    // Minor 10 R3 회귀 2: 중립 링크 위치(~/.local/opt/gon-orca-bots)에 일반 파일 사전 배치 시 첫 쓰기 전 실패 및 무변경
    const conflictHome = path.join(tmpBase, "home-neutral-link-file-conflict");
    const conflictOptRoot = path.join(conflictHome, ".local/opt");
    const conflictRuntimeDir = path.join(conflictOptRoot, "gon-stock03-bot");
    await mkdir(conflictRuntimeDir, { recursive: true });
    const conflictSentinel = path.join(conflictRuntimeDir, "triage-router.mjs");
    await writeFile(conflictSentinel, "// CONFLICT_SENTINEL_UNTOUCHED\n", "utf8");
    const conflictNeutralFile = path.join(conflictOptRoot, "gon-orca-bots");
    await writeFile(conflictNeutralFile, "regular-file-conflict\n", "utf8");

    assert.throws(
      () => installSystem({ homeDir: conflictHome, repoRoot: DEFAULT_REPO_ROOT }),
      (err) => err?.code === "SYMLINK_TARGET_CONFLICT" && /심볼릭 링크 생성 거부/.test(err.message)
    );
    assert.equal(readFileSync(conflictSentinel, "utf8"), "// CONFLICT_SENTINEL_UNTOUCHED\n");
    assert.equal(existsSync(path.join(conflictRuntimeDir, "model-policy.json")), false);
    assert.equal(existsSync(path.join(conflictRuntimeDir, "model-advisor.mjs")), false);
    assert.equal(readFileSync(conflictNeutralFile, "utf8"), "regular-file-conflict\n");
  } finally {
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("install-16. [Phase 2 P1] fact-adjudication.mjs·executable-review.mjs 필수 모듈 배포·doctor 검증 및 ARBITER_RUNTIME_MODULES 8종 불변을 검증한다", async () => {
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "gon-orca-p2-install-"));
  const fakeHome = path.join(tmpBase, "p2-host");
  try {
    assert.equal(ARBITER_RUNTIME_MODULES.length, 8);
    assert.equal(ARBITER_RUNTIME_MODULES.includes("fact-adjudication.mjs"), false);
    assert.equal(ARBITER_RUNTIME_MODULES.includes("executable-review.mjs"), false);

    const installed = installSystem({ homeDir: fakeHome, repoRoot: DEFAULT_REPO_ROOT });
    assert.equal(installed.ok, true);
    assert.equal(existsSync(path.join(fakeHome, ".local/opt/gon-orca-bots/fact-adjudication.mjs")), true);
    assert.equal(existsSync(path.join(fakeHome, ".local/opt/gon-orca-bots/executable-review.mjs")), true);

    const doc = runDoctor({ homeDir: fakeHome, repoRoot: DEFAULT_REPO_ROOT });
    assert.equal(doc.ok, true, `doctor 실패: ${JSON.stringify(doc.issues)}`);
  } finally {
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("install-17. [Wave 1B-2] 전 봇 13종 SOUL 템플릿 <=4096B(원본·치환본) 검증 및 installSystem/runDoctor SOUL_BUDGET_EXCEEDED Fail-Closed 차단을 검증한다", async () => {
  assert.equal(MAX_SOUL_BYTES, 4096);
  assert.equal(MANAGED_SOUL_TEMPLATES.length, 13);

  // 1) renderTemplateForHome: {{HOME}} 치환(/home/gon 포함) + 레거시 /home/gon 경계 + 특수문자 '$' 안전성
  assert.equal(
    renderTemplateForHome("opt={{HOME}}/.local/opt/gon-orca-bots", "/home/gon"),
    "opt=/home/gon/.local/opt/gon-orca-bots"
  );
  assert.equal(
    renderTemplateForHome("opt={{HOME}}/.local/opt/gon-orca-bots", "/tmp/user-$&-home"),
    "opt=/tmp/user-$&-home/.local/opt/gon-orca-bots"
  );

  // 2) 실제 저장소 templates/*.SOUL.md 13종 전수가 원본·/home/gon·40자 홈 치환본 모두 <= 4096B이며 하드코딩 /home/gon 미포함
  const longHome40 = "/home/very-long-username-for-budget-40ch";
  assert.equal(longHome40.length, 40);
  const repoSoulFiles = readdirSync(path.join(REPO_ROOT, "templates"))
    .filter((f) => f.endsWith(".SOUL.md"))
    .sort();
  assert.equal(repoSoulFiles.length, 13, `저장소 SOUL 템플릿 13종 필수(실제=${repoSoulFiles.length})`);
  assert.deepEqual(repoSoulFiles, [...MANAGED_SOUL_TEMPLATES].sort());

  for (const tplFile of MANAGED_SOUL_TEMPLATES) {
    const tplPath = path.join(REPO_ROOT, "templates", tplFile);
    const resGon = readAndValidateSoulTemplate(tplPath, tplFile, "/home/gon");
    const resLong = readAndValidateSoulTemplate(tplPath, tplFile, longHome40);
    assert.ok(resGon.rawBytes <= MAX_SOUL_BYTES, `${tplFile} 원본(${resGon.rawBytes}B) > 4096B`);
    assert.ok(resGon.renderedBytes <= MAX_SOUL_BYTES, `${tplFile} /home/gon 치환(${resGon.renderedBytes}B) > 4096B`);
    assert.ok(resLong.renderedBytes <= MAX_SOUL_BYTES, `${tplFile} 40자 치환(${resLong.renderedBytes}B) > 4096B`);
    assert.equal(resGon.rawText.includes("/home/gon"), false, `${tplFile}에 하드코딩 /home/gon 금지`);
    assert.equal(resGon.renderedText.includes("{{HOME}}"), false, `${tplFile} 치환 후 {{HOME}} 잔존 금지`);
  }

  // 3) Fail-Closed 차단 검증: 원본 초과, 홈 치환 후 초과, 심볼릭 링크, 템플릿 누락 모두 디스크 무변경 + runDoctor 탐지
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "gon-orca-soul-budget-"));
  try {
    const fakeRepo = path.join(tmpBase, "repo");
    const atomicHome = path.join(tmpBase, "atomic-home");
    const freshHome = path.join(tmpBase, "fresh-home");
    await cp(path.join(DEFAULT_REPO_ROOT, "src"), path.join(fakeRepo, "src"), { recursive: true });
    await cp(path.join(DEFAULT_REPO_ROOT, "profiles"), path.join(fakeRepo, "profiles"), { recursive: true });
    await cp(path.join(DEFAULT_REPO_ROOT, "templates"), path.join(fakeRepo, "templates"), { recursive: true });

    // 선설치 정상 상태 확보 후 sentinel 배치
    const okInstall = installSystem({ homeDir: atomicHome, repoRoot: fakeRepo });
    assert.equal(okInstall.ok, true);
    const sentinelPath = path.join(atomicHome, ".local/opt/gon-stock03-bot/triage-router.mjs");
    await writeFile(sentinelPath, "// SENTINEL_UNTOUCHED\n", "utf8");
    await writeFile(path.join(fakeRepo, "src/wave1b2-probe.mjs"), "// should not deploy\n", "utf8");

    // 3a) 원본 4097B 초과 -> SOUL_BUDGET_EXCEEDED + 디스크 무변경 + runDoctor ok:false
    const opsTplPath = path.join(fakeRepo, "templates/gon-stock03-ops.SOUL.md");
    const origOpsTpl = readFileSync(opsTplPath, "utf8");
    await writeFile(opsTplPath, "a".repeat(MAX_SOUL_BYTES + 1), "utf8");

    assert.throws(
      () => installSystem({ homeDir: atomicHome, repoRoot: fakeRepo }),
      (err) => err?.code === "SOUL_BUDGET_EXCEEDED" && /4096B/.test(err.message)
    );
    assert.equal(readFileSync(sentinelPath, "utf8"), "// SENTINEL_UNTOUCHED\n");
    assert.equal(existsSync(path.join(atomicHome, ".local/opt/gon-stock03-bot/wave1b2-probe.mjs")), false);

    assert.throws(
      () => installSystem({ homeDir: freshHome, repoRoot: fakeRepo }),
      (err) => err?.code === "SOUL_BUDGET_EXCEEDED"
    );
    assert.equal(existsSync(path.join(freshHome, ".local/opt")), false);

    const docOverRaw = runDoctor({ homeDir: atomicHome, repoRoot: fakeRepo });
    assert.equal(docOverRaw.ok, false);
    assert.equal(docOverRaw.oversizedSoulTemplates.length, 1);
    assert.equal(docOverRaw.oversizedSoulTemplates[0].template, "gon-stock03-ops.SOUL.md");
    assert.equal(docOverRaw.oversizedSoulTemplates[0].rawBytes, MAX_SOUL_BYTES + 1);
    assert.ok(docOverRaw.issues.some((m) => m.includes("SOUL_BUDGET_EXCEEDED")));

    // 3b) 원본 4090B(<=4096B)이지만 {{HOME}} 치환 후 >4096B 초과 -> SOUL_BUDGET_EXCEEDED + runDoctor 탐지
    const longHome = path.join(tmpBase, "very-long-home-directory-for-expansion-check");
    const nearLimitPayload = `{{HOME}}/x\n${"b".repeat(MAX_SOUL_BYTES - 15)}`;
    assert.ok(Buffer.byteLength(nearLimitPayload, "utf8") <= MAX_SOUL_BYTES);
    await writeFile(opsTplPath, nearLimitPayload, "utf8");

    assert.throws(
      () => installSystem({ homeDir: longHome, repoRoot: fakeRepo }),
      (err) => err?.code === "SOUL_BUDGET_EXCEEDED" && err.renderedBytes > MAX_SOUL_BYTES
    );
    assert.equal(existsSync(path.join(longHome, ".local/opt")), false);

    const docOverRendered = runDoctor({ homeDir: longHome, repoRoot: fakeRepo });
    assert.equal(docOverRendered.ok, false);
    assert.ok(
      docOverRendered.oversizedSoulTemplates.some(
        (x) => x.template === "gon-stock03-ops.SOUL.md" && x.renderedBytes > MAX_SOUL_BYTES
      )
    );

    // 3c) 심볼릭 링크 SOUL 템플릿 차단(O_NOFOLLOW)
    const outsideSoul = path.join(tmpBase, "outside.SOUL.md");
    await writeFile(outsideSoul, "# small\n", "utf8");
    await rm(opsTplPath, { force: true });
    symlinkSync(outsideSoul, opsTplPath);
    assert.throws(
      () => installSystem({ homeDir: freshHome, repoRoot: fakeRepo }),
      (err) => err?.code === "SYMLINK_FORBIDDEN"
    );
    const docSymlink = runDoctor({ homeDir: atomicHome, repoRoot: fakeRepo });
    assert.equal(docSymlink.ok, false);
    assert.ok(docSymlink.invalidSoulTemplates.some((m) => m.includes("gon-stock03-ops.SOUL.md")));

    // 3d) 필수 SOUL 템플릿 누락 차단
    await rm(opsTplPath, { force: true });
    assert.throws(
      () => installSystem({ homeDir: freshHome, repoRoot: fakeRepo }),
      (err) => err?.code === "ENOENT"
    );
    const docMissing = runDoctor({ homeDir: atomicHome, repoRoot: fakeRepo });
    assert.equal(docMissing.ok, false);
    assert.ok(docMissing.missingSoulTemplates.includes("gon-stock03-ops.SOUL.md"));
    await writeFile(opsTplPath, origOpsTpl, "utf8");
  } finally {
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("install-18. [Wave 1B-2] OPTIONAL_SPECIALIST_BOTS 5종 탐지·별칭(해결사/web-operator)·--apply-souls 및 dev-ui offerByDefault:false를 검증한다", async () => {
  assert.equal(OPTIONAL_SPECIALIST_BOTS.length, 5);
  assert.deepEqual(
    OPTIONAL_SPECIALIST_BOTS.map((b) => b.name),
    ["twin-steward", "security-warden", "해결사", "gon-stock03-ops", "gon-stock03-analyst"]
  );
  const webOpSpec = OPTIONAL_SPECIALIST_BOTS.find((b) => b.name === "해결사");
  assert.deepEqual(webOpSpec?.aliases, ["web-operator"]);

  const devUiSpec = STANDARD_CORE_BOTS.find((b) => b.name === "dev-ui");
  assert.ok(devUiSpec);
  assert.equal(devUiSpec.offerByDefault, false, "dev-ui는 일몰 유예로 offerByDefault: false 필수");

  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "gon-orca-opt5-"));
  const emptyHome = path.join(tmpBase, "empty-home");
  const fullOptHome = path.join(tmpBase, "opt5-home");
  const aliasHome = path.join(tmpBase, "alias-home");
  try {
    // 1) --offer-bots 실행 시 dev-ui는 missingBots에는 남되 자동 offer 카드에서 제외되며 OPTIONAL 5종은 missingBots 미포함
    const fakeBinDir = path.join(tmpBase, "bin");
    const offerLog = path.join(tmpBase, "offer.log");
    await mkdir(fakeBinDir, { recursive: true });
    const fakeOrca = path.join(fakeBinDir, "orca");
    await writeFile(fakeOrca, `#!/usr/bin/env bash\necho "$@" >> "${offerLog}"\nexit 0\n`, "utf8");
    await chmod(fakeOrca, 0o755);

    const emptyRes = installSystem({
      homeDir: emptyHome,
      repoRoot: DEFAULT_REPO_ROOT,
      offerBots: true,
      orcaBin: fakeOrca,
    });
    assert.equal(emptyRes.ok, true);
    assert.ok(emptyRes.missingBots.includes("dev-ui"), "missingBots 하위 호환 보존 필수");
    assert.equal(
      emptyRes.offeredBots.some((b) => b.name === "dev-ui"),
      false,
      "dev-ui는 --offer-bots 제안에서 제외되어야 함"
    );
    for (const optSpec of OPTIONAL_SPECIALIST_BOTS) {
      assert.equal(emptyRes.missingBots.includes(optSpec.name), false);
    }

    // 2) OPTIONAL_SPECIALIST_BOTS 5종 전부 배치(해결사는 디렉터리명 'bot' + bot.json name '해결사') -> --apply-souls 적용
    const optDirs = [
      ["twin-steward", "twin-steward"],
      ["security-warden", "security-warden"],
      ["bot", "해결사"],
      ["gon-stock03-ops", "gon-stock03-ops"],
      ["gon-stock03-analyst", "gon-stock03-analyst"],
    ];
    for (const [dirName, botName] of optDirs) {
      const d = path.join(fullOptHome, ".orca/bots", dirName);
      await mkdir(d, { recursive: true });
      await writeFile(
        path.join(d, "bot.json"),
        JSON.stringify({ id: `id-${dirName}`, name: botName, agent: "antigravity" }),
        "utf8"
      );
    }

    const optRes = installSystem({
      homeDir: fullOptHome,
      repoRoot: DEFAULT_REPO_ROOT,
      applySouls: true,
    });
    assert.equal(optRes.ok, true);
    for (const [dirName, botName] of optDirs) {
      const entry = optRes.configuredBots.find((b) => b.name === botName);
      assert.ok(entry, `${botName} configuredBots 누락`);
      assert.equal(entry.dirName, dirName);
      assert.equal(entry.soulUpdated, true);
      const soulText = readFileSync(path.join(fullOptHome, ".orca/bots", dirName, "SOUL.md"), "utf8");
      assert.ok(Buffer.byteLength(soulText, "utf8") <= MAX_SOUL_BYTES);
      assert.equal(soulText.includes("{{HOME}}"), false);
      assert.equal(soulText.includes("/home/gon/"), false);
    }
    assert.match(readFileSync(path.join(fullOptHome, ".orca/bots/security-warden/SOUL.md"), "utf8"), /decepticon-defense/);
    assert.match(readFileSync(path.join(fullOptHome, ".orca/bots/bot/SOUL.md"), "utf8"), /비신뢰 데이터/);
    const opsSoul = readFileSync(path.join(fullOptHome, ".orca/bots/gon-stock03-ops/SOUL.md"), "utf8");
    assert.match(opsSoul, /post-close-sync\.mjs/);
    assert.doesNotMatch(opsSoul, /gon-stock03-orchestrator/);
    assert.doesNotMatch(opsSoul, /gon-stock03-bot/);
    const analystSoul = readFileSync(path.join(fullOptHome, ".orca/bots/gon-stock03-analyst/SOUL.md"), "utf8");
    assert.match(analystSoul, /gon-stock03-eval\.mjs/);
    assert.doesNotMatch(analystSoul, /gon-stock03-bot/);

    // 3) 별칭 'web-operator' 폴더/이름으로도 해결사 템플릿이 매칭 적용된다
    const aliasDir = path.join(aliasHome, ".orca/bots/web-operator");
    await mkdir(aliasDir, { recursive: true });
    await writeFile(
      path.join(aliasDir, "bot.json"),
      JSON.stringify({ id: "id-web-op", name: "web-operator", agent: "antigravity" }),
      "utf8"
    );
    const aliasRes = installSystem({
      homeDir: aliasHome,
      repoRoot: DEFAULT_REPO_ROOT,
      applySouls: true,
    });
    assert.equal(aliasRes.ok, true);
    const aliasEntry = aliasRes.configuredBots.find((b) => b.name === "해결사");
    assert.ok(aliasEntry);
    assert.equal(aliasEntry.dirName, "web-operator");
    assert.equal(aliasEntry.soulUpdated, true);
    assert.match(readFileSync(path.join(aliasDir, "SOUL.md"), "utf8"), /web-operator/);
  } finally {
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("install-19. [Wave 1B-2] 임시 HOME에 전 봇 13종을 --apply-souls 설치한 뒤 context-hygiene scan(2026-12-31)에서 CH001~CH011 critical/high 위반이 0건이다", async () => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "gon-orca-13bots-hygiene-"));
  try {
    const botsRoot = path.join(tmpHome, ".orca/bots");
    const all13Bots = [
      ["bot-2", "생성봇"],
      ["dev-orchestrator", "dev-orchestrator"],
      ["dev-core", "dev-core"],
      ["dev-ui", "dev-ui"],
      ["dev-reviewer", "dev-reviewer"],
      ["decision-arbiter", "decision-arbiter"],
      ["orca-optimizer", "orca-optimizer"],
      ["model-advisor", "model-advisor"],
      ["twin-steward", "twin-steward"],
      ["security-warden", "security-warden"],
      ["bot", "해결사"],
      ["gon-stock03-ops", "gon-stock03-ops"],
      ["gon-stock03-analyst", "gon-stock03-analyst"],
    ];

    for (const [dirName, botName] of all13Bots) {
      const dir = path.join(botsRoot, dirName);
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, "bot.json"),
        JSON.stringify({ id: `id-${dirName}`, name: botName, agent: "antigravity" }),
        "utf8"
      );
      await writeFile(path.join(dir, "MEMORY.md"), `# ${botName}\n\n- 정상 운영 요약.\n`, "utf8");
    }

    const installed = installSystem({
      homeDir: tmpHome,
      repoRoot: REPO_ROOT,
      applySouls: true,
    });
    assert.equal(installed.ok, true);
    assert.equal(installed.configuredBots.length, 13);
    assert.deepEqual(installed.missingBots, []);

    for (const [dirName] of all13Bots) {
      const soulPath = path.join(botsRoot, dirName, "SOUL.md");
      assert.equal(existsSync(soulPath), true, `${dirName}/SOUL.md 생성 필수`);
      const soulText = readFileSync(soulPath, "utf8");
      assert.ok(Buffer.byteLength(soulText, "utf8") <= MAX_SOUL_BYTES);
      assert.equal(soulText.includes("{{HOME}}"), false);
      assert.equal(soulText.includes("/home/gon/"), false);
    }

    const scanRes = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "src/context-hygiene.mjs"),
        "scan",
        "--as-of",
        "2026-12-31T17:15:00+09:00",
        "--home",
        tmpHome,
        "--repo-root",
        REPO_ROOT,
        "--layers",
        "docs",
        "--compact",
      ],
      { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 }
    );
    assert.equal(scanRes.status, 0, `context-hygiene 실패: ${scanRes.stdout}\n${scanRes.stderr}`);
    const report = JSON.parse(scanRes.stdout.trim());
    assert.equal(report.ok, true);
    assert.equal(report.complete, true);

    const critOrHigh = report.findings.filter(
      (f) => f.severity === "critical" || f.severity === "high"
    );
    assert.deepEqual(critOrHigh, [], `CH001~CH011 critical/high 0건 필수: ${JSON.stringify(critOrHigh)}`);
    assert.deepEqual(report.findings, [], `전체 위생 위반 0건 기대: ${JSON.stringify(report.findings)}`);

    for (const [dirName] of all13Bots) {
      const srcEntry = report.sources.find((s) => s.id === `bot:${dirName}:SOUL.md`);
      assert.equal(srcEntry?.status, "ok", `bot:${dirName}:SOUL.md 스캔 완료 필수`);
    }

    const doc = runDoctor({ homeDir: tmpHome, repoRoot: REPO_ROOT });
    assert.equal(doc.ok, true, `doctor 실패: ${JSON.stringify(doc.issues)}`);
    assert.deepEqual(doc.missingSoulTemplates, []);
    assert.deepEqual(doc.invalidSoulTemplates, []);
    assert.deepEqual(doc.oversizedSoulTemplates, []);
  } finally {
    await rm(tmpHome, { recursive: true, force: true });
  }
});
