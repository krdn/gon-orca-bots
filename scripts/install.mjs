#!/usr/bin/env node
/**
 * `gon-orca-bots` 신규 시스템 멱등 부트스트랩 설치 및 상태 진단기 (`scripts/install.mjs`).
 *
 * 주요 기능:
 * 1. 로컬 런타임 배포: `src/*.mjs`(18종) 및 `profiles/*.json`을 `~/.local/opt/gon-stock03-bot`에 배치하고
 *    중립 심볼릭 링크 `~/.local/opt/gon-orca-bots` 및 `~/.local/opt/decision-arbiter`를 동기화한다.
 * 2. 동적 홈 치환 설치: 현재 장비의 `$HOME`에 맞춰 전역 스킬(`~/.agents/skills/gon-orca-bots/SKILL.md`),
 *    봇별 전용 스킬(`multi-bot-factory`, `bug-reproduction`, `pr-review-checklist`),
 *    그리고 요청 시(`--apply-souls`) 표준 `SOUL.md` 6종을 `bot.json` 이름 매칭으로 주입한다.
 * 3. 봇 생성 카드 일괄 발행(`--offer-bots`): 누락된 기본 봇에 대해 `orca bot create --offer`를 실행한다.
 * 4. 무변경 상태 진단(`--check`): 필수 도구, 심볼릭 링크, 배포본 해시 정합성, 봇 구성 상태를 검사한다.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** 저장소 루트 기본 경로 */
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");

/** `decision-arbiter` 런타임 디렉터리에 배포할 코어 모듈 8종 */
export const ARBITER_RUNTIME_MODULES = Object.freeze([
  "decision-gate.mjs",
  "arbiter-eval.mjs",
  "taste-ledger.mjs",
  "eval-harness.mjs",
  "universal-eval.mjs",
  "project-registry.mjs",
  "rsi-climber.mjs",
  "token-audit.mjs",
]);

/** 신규 시스템 기본 설치 대상인 7개 핵심 봇 명세 (범용 4봇 + 공용 3봇) */
export const STANDARD_CORE_BOTS = Object.freeze([
  Object.freeze({
    name: "생성봇",
    offerByDefault: false,
    purpose: "프로젝트별 다중 봇 토폴로지 설계·생성 카드 발행 및 저장소 허용목록 온보딩 팩토리 봇",
    soulTemplate: null,
    skills: Object.freeze([
      Object.freeze({ skillName: "multi-bot-factory", template: "multi-bot-factory.SKILL.md" }),
    ]),
  }),
  Object.freeze({
    name: "dev-orchestrator",
    offerByDefault: true,
    purpose: "전 프로젝트(gon-stock03 개발 포함) 총괄 트리아지·세션 격리·PR 감시 오케스트레이터",
    soulTemplate: "dev-orchestrator.SOUL.md",
    skills: Object.freeze([]),
  }),
  Object.freeze({
    name: "dev-core",
    offerByDefault: true,
    purpose: "전 프로젝트 공용 백엔드(TS/Rust/Docker·KIS/원장)·설계 문서·주간 구조 점검·CI 복구 구현 봇",
    soulTemplate: "dev-core.SOUL.md",
    skills: Object.freeze([
      Object.freeze({ skillName: "bug-reproduction", template: "bug-reproduction.SKILL.md" }),
    ]),
  }),
  Object.freeze({
    name: "dev-ui",
    offerByDefault: true,
    purpose: "전 프로젝트 공용 프론트엔드(React/Next/Vite)·접근성·브라우저 E2E 검증 봇",
    soulTemplate: "dev-ui.SOUL.md",
    skills: Object.freeze([]),
  }),
  Object.freeze({
    name: "dev-reviewer",
    offerByDefault: true,
    purpose: "전 프로젝트 공용 PR·보안 이종 가문(로컬 Claude CLI 우선 · 쿼터 소진 시 Gemini 폴백) 독립 교차 감사 봇",
    soulTemplate: "dev-reviewer.SOUL.md",
    skills: Object.freeze([
      Object.freeze({ skillName: "pr-review-checklist", template: "pr-review-checklist.SKILL.md" }),
    ]),
  }),
  Object.freeze({
    name: "decision-arbiter",
    offerByDefault: true,
    purpose: "네임스페이스 원장 기반 고위험 의사결정 2인 블라인드 심사 위원회 봇",
    soulTemplate: "decision-arbiter.SOUL.md",
    skills: Object.freeze([]),
  }),
  Object.freeze({
    name: "orca-optimizer",
    offerByDefault: true,
    purpose: "멀티프로젝트 스칼라 정량 채점·격리 RSI 등반·주간 토큰/위생 감사 봇",
    soulTemplate: "orca-optimizer.SOUL.md",
    skills: Object.freeze([]),
  }),
]);

/**
 * 템플릿 문자열 내 기본 `/home/gon` 경로를 대상 시스템의 홈 디렉터리로 안전하게 치환한다.
 * @param {string} content - 원본 템플릿 문자열
 * @param {string} targetHomeDir - 대상 사용자 홈 절대 경로
 * @returns {string}
 */
export function renderTemplateForHome(content, targetHomeDir) {
  const normalizedHome = path.resolve(targetHomeDir).replace(/\/+$/, "");
  if (normalizedHome === "/home/gon") {
    return content;
  }
  return String(content).replace(/\/home\/gon(?=\/|$|["'`\s)\]])/g, normalizedHome);
}

/**
 * 파일의 SHA-256 해시를 반환한다.
 * @param {string} filePath
 * @returns {string}
 */
function sha256File(filePath) {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

/**
 * `~/.orca/bots` 하위의 생성된 봇 목록을 스캔하여 `bot.json`의 `name` 및 폴더명으로 매핑한다.
 * Orca가 `bot-1`, `bot-2` 형태의 폴더명을 부여한 경우에도 `bot.json`의 `name` 필드로 정확히 식별한다.
 *
 * @param {string} homeDir - 사용자 홈 경로
 * @returns {Map<string, { dirName: string, dirPath: string, name: string, id: string | null, agent: string | null }>}
 */
export function discoverOrcaBots(homeDir) {
  const botsRoot = path.join(path.resolve(homeDir), ".orca/bots");
  const byName = new Map();
  if (!existsSync(botsRoot)) {
    return byName;
  }

  for (const entry of readdirSync(botsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dirPath = path.join(botsRoot, entry.name);
    const botJsonPath = path.join(dirPath, "bot.json");
    let botName = entry.name;
    let botId = null;
    let agent = null;

    if (existsSync(botJsonPath)) {
      try {
        const parsed = JSON.parse(readFileSync(botJsonPath, "utf8"));
        if (typeof parsed.name === "string" && parsed.name.trim()) {
          botName = parsed.name.trim();
        }
        if (typeof parsed.id === "string") botId = parsed.id;
        if (typeof parsed.agent === "string") agent = parsed.agent;
      } catch {
        // 손상된 bot.json은 폴더명 기준으로 폴백
      }
    }

    const record = {
      dirName: entry.name,
      dirPath,
      name: botName,
      id: botId,
      agent,
    };
    byName.set(botName, record);
    if (!byName.has(entry.name)) {
      byName.set(entry.name, record);
    }
  }

  return byName;
}

/**
 * 심볼릭 링크를 멱등하게 생성·갱신한다. 실제 일반 디렉터리가 이미 있으면 덮어쓰지 않고 예외를 발생시킨다.
 * @param {string} targetPath - 링크가 가리킬 대상 경로
 * @param {string} linkPath - 생성할 심볼릭 링크 경로
 */
function ensureSafeSymlink(targetPath, linkPath) {
  let stat = null;
  try {
    stat = lstatSync(linkPath);
  } catch {
    stat = null;
  }

  if (stat) {
    if (!stat.isSymbolicLink()) {
      throw new Error(
        `심볼릭 링크 생성 거부: ${linkPath} 경로에 이미 일반 파일/디렉터리가 존재합니다.`
      );
    }
    unlinkSync(linkPath);
  }
  symlinkSync(targetPath, linkPath);
}

/**
 * `gon-orca-bots` 런타임·전역 스킬·봇별 템플릿을 대상 홈 디렉터리에 멱등 설치한다.
 *
 * @param {{
 *   homeDir?: string,
 *   repoRoot?: string,
 *   applySouls?: boolean,
 *   offerBots?: boolean,
 *   orcaBin?: string,
 * }} [options]
 */
export function installSystem(options = {}) {
  const homeDir = path.resolve(options.homeDir || process.env.GON_ORCA_BOTS_HOME || os.homedir());
  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const applySouls = Boolean(options.applySouls);
  const offerBots = Boolean(options.offerBots);
  const orcaBin = options.orcaBin || process.env.ORCA_CLI_COMMAND || "orca";

  const srcDir = path.join(repoRoot, "src");
  const profilesSrcDir = path.join(repoRoot, "profiles");
  const templatesDir = path.join(repoRoot, "templates");

  const optRoot = path.join(homeDir, ".local/opt");
  const runtimeDir = path.join(optRoot, "gon-stock03-bot");
  const neutralLink = path.join(optRoot, "gon-orca-bots");
  const arbiterOptDir = path.join(optRoot, "decision-arbiter");
  const globalSkillDir = path.join(homeDir, ".agents/skills/gon-orca-bots");

  mkdirSync(path.join(runtimeDir, "profiles"), { recursive: true });
  mkdirSync(arbiterOptDir, { recursive: true });
  mkdirSync(globalSkillDir, { recursive: true });

  // 1. 18종 실행 모듈 및 4종 프로파일 배포
  const srcModules = readdirSync(srcDir)
    .filter((f) => f.endsWith(".mjs"))
    .sort();
  for (const file of srcModules) {
    const dest = path.join(runtimeDir, file);
    copyFileSync(path.join(srcDir, file), dest);
    chmodSync(dest, 0o755);
  }

  const profileFiles = readdirSync(profilesSrcDir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  for (const file of profileFiles) {
    copyFileSync(path.join(profilesSrcDir, file), path.join(runtimeDir, "profiles", file));
  }

  // 중립 런타임 심볼릭 링크: ~/.local/opt/gon-orca-bots -> ~/.local/opt/gon-stock03-bot
  ensureSafeSymlink(runtimeDir, neutralLink);

  // 2. decision-arbiter 런타임 모듈 8종 및 SOUL 템플릿 배포
  for (const file of ARBITER_RUNTIME_MODULES) {
    const dest = path.join(arbiterOptDir, file);
    copyFileSync(path.join(srcDir, file), dest);
    chmodSync(dest, 0o755);
  }
  const arbiterSoulTpl = renderTemplateForHome(
    readFileSync(path.join(templatesDir, "decision-arbiter.SOUL.md"), "utf8"),
    homeDir
  );
  writeFileSync(path.join(arbiterOptDir, "SOUL.template.md"), arbiterSoulTpl, "utf8");

  // 3. 전역 스킬 (~/.agents/skills/gon-orca-bots/SKILL.md) 동적 치환 배포
  const renderedGlobalSkill = renderTemplateForHome(
    readFileSync(path.join(templatesDir, "gon-orca-bots.SKILL.md"), "utf8"),
    homeDir
  );
  const globalSkillPath = path.join(globalSkillDir, "SKILL.md");
  writeFileSync(globalSkillPath, renderedGlobalSkill, "utf8");

  // 3b. Claude Code 전역 스킬 상대 심볼릭 링크 (~/.claude/skills/gon-orca-bots -> ../../.agents/skills/gon-orca-bots)
  const claudeSkillsDir = path.join(homeDir, ".claude/skills");
  const claudeSkillLink = path.join(claudeSkillsDir, "gon-orca-bots");
  mkdirSync(claudeSkillsDir, { recursive: true });
  ensureSafeSymlink("../../.agents/skills/gon-orca-bots", claudeSkillLink);

  // 4. 생성된 Orca 봇 탐색 및 스킬·원장·SOUL.md 반영
  const botMap = discoverOrcaBots(homeDir);
  const configuredBots = [];
  const missingBots = [];
  const offeredBots = [];

  for (const spec of STANDARD_CORE_BOTS) {
    const found = botMap.get(spec.name);
    if (!found) {
      missingBots.push(spec.name);
      if (offerBots && spec.offerByDefault) {
        const res = spawnSync(
          orcaBin,
          ["bot", "create", "--offer", "--name", spec.name, "--purpose", spec.purpose],
          { encoding: "utf8", timeout: 15000 }
        );
        offeredBots.push({
          name: spec.name,
          ok: !res.error && res.status === 0,
          status: res.status,
          error: res.error ? res.error.message : (res.stderr || "").trim() || null,
        });
      }
      continue;
    }

    let soulUpdated = false;
    if (spec.soulTemplate) {
      const soulDest = path.join(found.dirPath, "SOUL.md");
      if (applySouls || !existsSync(soulDest)) {
        const renderedSoul = renderTemplateForHome(
          readFileSync(path.join(templatesDir, spec.soulTemplate), "utf8"),
          homeDir
        );
        writeFileSync(soulDest, renderedSoul, "utf8");
        soulUpdated = true;
      }
    }

    const installedSkills = [];
    for (const sk of spec.skills) {
      const skDir = path.join(found.dirPath, "skills", sk.skillName);
      mkdirSync(skDir, { recursive: true });
      const renderedSkill = renderTemplateForHome(
        readFileSync(path.join(templatesDir, sk.template), "utf8"),
        homeDir
      );
      writeFileSync(path.join(skDir, "SKILL.md"), renderedSkill, "utf8");
      installedSkills.push(sk.skillName);
    }

    if (spec.name === "decision-arbiter") {
      const decisionsDir = path.join(found.dirPath, "memory/decisions");
      mkdirSync(decisionsDir, { recursive: true });
      const tastePath = path.join(found.dirPath, "memory/taste-ledger.jsonl");
      if (!existsSync(tastePath)) {
        writeFileSync(tastePath, "", "utf8");
      }
    }

    configuredBots.push({
      name: spec.name,
      dirName: found.dirName,
      soulUpdated,
      installedSkills,
    });
  }

  return {
    ok: true,
    homeDir,
    repoRoot,
    runtimeDir,
    neutralLink,
    arbiterOptDir,
    globalSkillPath,
    claudeSkillLink,
    deployedModulesCount: srcModules.length,
    deployedProfilesCount: profileFiles.length,
    configuredBots,
    missingBots,
    offeredBots,
  };
}

/**
 * 시스템 내 명령어 존재 여부를 확인한다.
 * @param {string} cmd
 * @param {string[]} [args]
 * @returns {boolean}
 */
function checkCommandAvailable(cmd, args = ["--version"]) {
  const res = spawnSync(cmd, args, { encoding: "utf8", timeout: 5000 });
  return !res.error && res.status === 0;
}

/**
 * 현재 시스템의 `gon-orca-bots` 설치 정합성 및 준비 상태를 읽기 전용으로 진단한다.
 *
 * @param {{ homeDir?: string, repoRoot?: string }} [options]
 */
export function runDoctor(options = {}) {
  const homeDir = path.resolve(options.homeDir || process.env.GON_ORCA_BOTS_HOME || os.homedir());
  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const srcDir = path.join(repoRoot, "src");

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  const runtimeDir = path.join(homeDir, ".local/opt/gon-stock03-bot");
  const neutralLink = path.join(homeDir, ".local/opt/gon-orca-bots");
  const arbiterOptDir = path.join(homeDir, ".local/opt/decision-arbiter");
  const globalSkillDir = path.join(homeDir, ".agents/skills/gon-orca-bots");
  const globalSkillPath = path.join(globalSkillDir, "SKILL.md");
  const claudeSkillLink = path.join(homeDir, ".claude/skills/gon-orca-bots");
  const claudeSkillPath = path.join(claudeSkillLink, "SKILL.md");
  const jevPath = process.env.JEV_BIN || path.join(homeDir, ".local/bin/jev");

  const issues = [];

  if (nodeMajor < 20) {
    issues.push(`Node.js 버전 미달: 현재 ${process.versions.node} (>=20.0.0 필요)`);
  }

  // 1. 심볼릭 링크 점검
  let symlinkOk = false;
  try {
    const st = lstatSync(neutralLink);
    symlinkOk = st.isSymbolicLink() && realpathSync(neutralLink) === realpathSync(runtimeDir);
  } catch {
    symlinkOk = false;
  }
  if (!symlinkOk) {
    issues.push(`중립 심볼릭 링크 미구성 또는 불일치: ${neutralLink} -> ${runtimeDir}`);
  }

  // 2. 배포 모듈 18종 해시 일치 점검
  const srcModules = readdirSync(srcDir)
    .filter((f) => f.endsWith(".mjs"))
    .sort();
  const mismatchedModules = [];
  for (const file of srcModules) {
    const deployed = path.join(runtimeDir, file);
    if (!existsSync(deployed) || sha256File(path.join(srcDir, file)) !== sha256File(deployed)) {
      mismatchedModules.push(file);
    }
  }
  if (mismatchedModules.length > 0) {
    issues.push(`런타임 배포 모듈 미설치/구버전(${mismatchedModules.length}종): ${mismatchedModules.join(", ")}`);
  }

  // 3. decision-arbiter 모듈 8종 해시 일치 점검
  const mismatchedArbiter = [];
  for (const file of ARBITER_RUNTIME_MODULES) {
    const deployed = path.join(arbiterOptDir, file);
    if (!existsSync(deployed) || sha256File(path.join(srcDir, file)) !== sha256File(deployed)) {
      mismatchedArbiter.push(file);
    }
  }
  if (mismatchedArbiter.length > 0) {
    issues.push(`위원회 배포 모듈 미설치/구버전(${mismatchedArbiter.length}종): ${mismatchedArbiter.join(", ")}`);
  }

  // 4. 전역 스킬 및 미치환 경로 잔재 점검
  if (!existsSync(globalSkillPath)) {
    issues.push(`전역 스킬 미설치: ${globalSkillPath}`);
  } else if (homeDir !== "/home/gon") {
    const skillText = readFileSync(globalSkillPath, "utf8");
    if (skillText.includes("/home/gon/")) {
      issues.push(`전역 스킬 내 미치환 '/home/gon/' 경로 발견: ${globalSkillPath}`);
    }
  }

  // 4b. Claude Code 스킬 심볼릭 링크 해석 및 SKILL.md 해시 일치 점검
  let claudeSkillSymlinkOk = false;
  try {
    const st = lstatSync(claudeSkillLink);
    claudeSkillSymlinkOk =
      st.isSymbolicLink() &&
      realpathSync(claudeSkillLink) === realpathSync(globalSkillDir) &&
      existsSync(globalSkillPath) &&
      existsSync(claudeSkillPath) &&
      sha256File(claudeSkillPath) === sha256File(globalSkillPath);
  } catch {
    claudeSkillSymlinkOk = false;
  }
  if (!claudeSkillSymlinkOk) {
    issues.push(
      `Claude 스킬 심볼릭 링크 미구성 또는 SKILL.md 해시 불일치: ${claudeSkillLink} -> ../../.agents/skills/gon-orca-bots`
    );
  }

  // 5. Orca 7개 기본 봇 탐색
  const botMap = discoverOrcaBots(homeDir);
  const presentCoreBots = [];
  const missingCoreBots = [];
  for (const spec of STANDARD_CORE_BOTS) {
    if (botMap.has(spec.name)) {
      presentCoreBots.push(spec.name);
    } else {
      missingCoreBots.push(spec.name);
    }
  }

  return {
    ok: issues.length === 0,
    homeDir,
    nodeVersion: process.versions.node,
    tools: {
      git: checkCommandAvailable("git"),
      gh: checkCommandAvailable("gh"),
      orca: checkCommandAvailable(process.env.ORCA_CLI_COMMAND || "orca"),
      jevOptional: existsSync(jevPath),
    },
    symlinkOk,
    claudeSkillSymlinkOk,
    deployedModulesCount: srcModules.length - mismatchedModules.length,
    expectedModulesCount: srcModules.length,
    presentCoreBots,
    missingCoreBots,
    issues,
  };
}

/**
 * CLI 인자를 파싱하여 설치 또는 진단을 수행한다.
 * @param {string[]} argv
 */
export function main(argv = process.argv.slice(2)) {
  const checkOnly = argv.includes("--check") || argv.includes("--doctor");
  const applySouls = argv.includes("--apply-souls");
  const offerBots = argv.includes("--offer-bots");
  const compact = argv.includes("--compact");

  let homeDir;
  const homeIdx = argv.indexOf("--home");
  if (homeIdx !== -1 && argv[homeIdx + 1]) {
    homeDir = argv[homeIdx + 1];
  }

  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(
      [
        "사용법: node ./scripts/install.mjs [옵션]",
        "",
        "옵션:",
        "  (기본)          ~/.local/opt/{gon-orca-bots,decision-arbiter}, 전역 스킬, 기존 봇 전용 스킬/원장 설치",
        "  --apply-souls   탐지된 표준 봇(dev-* · decision-arbiter · orca-optimizer)에 표준 SOUL.md 덮어쓰기 반영",
        "  --offer-bots    미생성 표준 봇에 대해 'orca bot create --offer' 카드 일괄 발행",
        "  --check         파일 변경 없이 현재 시스템 설치·동기화 상태 읽기 전용 진단",
        "  --home <경로>   설치/진단 대상 홈 디렉터리 지정 (기본값: $HOME)",
        "  --compact       한 줄 JSON 출력",
      ].join("\n")
    );
    return;
  }

  if (checkOnly) {
    const report = runDoctor({ homeDir });
    console.log(JSON.stringify(report, null, compact ? 0 : 2));
    if (!report.ok) {
      process.exitCode = 1;
    }
    return;
  }

  const result = installSystem({ homeDir, applySouls, offerBots });
  console.log(JSON.stringify(result, null, compact ? 0 : 2));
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
  try {
    main();
  } catch (err) {
    console.error(
      JSON.stringify({
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      })
    );
    process.exit(1);
  }
}
