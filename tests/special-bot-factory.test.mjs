import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_REPO_ROOT,
  installSystem,
  runDoctor,
  STANDARD_CORE_BOTS,
} from "../scripts/install.mjs";
import { DEFAULT_COMPRESSION_BUDGETS, evaluateCompressionGate } from "../src/rsi-reflect.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

/**
 * 마크다운 본문(코드펜스·인라인 코드 제외)에서 내부 상대 링크 목록을 추출한다.
 * @param {string} markdownText
 * @returns {string[]}
 */
function extractRelativeLinks(markdownText) {
  const lines = markdownText.replace(/\r\n/g, "\n").split("\n");
  const proseLines = [];
  let activeFence = null;

  for (const line of lines) {
    if (!activeFence) {
      const openMatch = line.match(/^ {0,3}(`{3,}|~{3,})/);
      if (openMatch) {
        activeFence = { ch: openMatch[1][0], len: openMatch[1].length };
        continue;
      }
      proseLines.push(line);
    } else {
      const closeRe = new RegExp(`^ {0,3}${activeFence.ch}{${activeFence.len},}[ \\t]*$`);
      if (closeRe.test(line)) {
        activeFence = null;
      }
    }
  }

  const prose = proseLines.join("\n").replace(/`[^`\n]*`/g, "");
  const links = [];
  const linkRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let match;
  while ((match = linkRe.exec(prose)) !== null) {
    const rawTarget = match[1].trim();
    if (
      !rawTarget ||
      rawTarget.startsWith("#") ||
      /^(?:https?:|mailto:|tel:|data:|file:|conversation:)/i.test(rawTarget)
    ) {
      continue;
    }
    const cleanPath = decodeURIComponent(rawTarget.split("#")[0].split("?")[0]);
    if (cleanPath) links.push(cleanPath);
  }
  return links;
}

test("sbf-1. 생성봇 STANDARD_CORE_BOTS 등록 및 bot-factory SOUL·multi-bot-factory SKILL 필수 계약·안전 불변식을 검증한다", () => {
  const factorySpec = STANDARD_CORE_BOTS.find((b) => b.name === "생성봇");
  assert.ok(factorySpec, "STANDARD_CORE_BOTS에 '생성봇' 등록 필수");
  assert.equal(factorySpec.offerByDefault, false);
  assert.equal(factorySpec.soulTemplate, "bot-factory.SOUL.md");
  assert.deepEqual(
    factorySpec.skills.map((s) => s.skillName),
    ["multi-bot-factory"]
  );

  const soulText = readFileSync(path.join(REPO_ROOT, "templates/bot-factory.SOUL.md"), "utf8");
  const skillText = readFileSync(path.join(REPO_ROOT, "templates/multi-bot-factory.SKILL.md"), "utf8");

  for (const [label, text] of [
    ["bot-factory.SOUL.md", soulText],
    ["multi-bot-factory.SKILL.md", skillText],
  ]) {
    // 2-Track 분리 및 Q4 기존 개발 4봇 유지
    assert.match(text, /Track 1/, `${label}에 Track 1(개발 온보딩) 명시 필수`);
    assert.match(text, /Track 2/, `${label}에 Track 2(특수 봇·그룹) 명시 필수`);
    assert.match(text, /dev-orchestrator/, `${label}에 Q4 공용 dev-orchestrator 유지 필수`);
    assert.match(text, /gon-stock03-ops/, `${label}에 gon-stock03 정기 봇 경계 유지 필수`);

    // 외부 저장소 읽기 전용 정적 분석 + 단일 봇 우선 vs 2-4봇 그룹
    assert.match(text, /읽기 전용 정적 분석/, `${label}에 비신뢰 외부 저장소 읽기 전용 정적 분석 필수`);
    assert.match(text, /단일 봇/, `${label}에 단일 봇 우선 원칙 명시 필수`);
    assert.match(text, /2-4봇/, `${label}에 2-4봇 소규모 봇 그룹 기준 명시 필수`);

    // 영구 절대선 2개 + 3단계 자율 등급(L2 기본) + 기본 Allowlist 3곳
    assert.match(text, /영구 절대선 ①/, `${label}에 영구 절대선 ①(타인 서버 무단 스캔 차단) 필수`);
    assert.match(text, /영구 절대선 ②/, `${label}에 영구 절대선 ②(gon-stock03 원장·실거래 경계) 필수`);
    assert.match(text, /\/tmp\/gon-stock03-kis\.lock/, `${label}에 KIS 잠금 경로 명시 필수`);
    assert.match(text, /krdn\/\*/, `${label}에 기본 Allowlist 내 GitHub 저장소(krdn/*) 명시 필수`);
    assert.match(text, /192\.168\.0\.5/, `${label}에 기본 Allowlist 홈 서버(192.168.0.5) 명시 필수`);
    assert.match(text, /`L1`/, `${label}에 L1 등급 명시 필수`);
    assert.match(text, /`L2`/, `${label}에 L2 기본 등급 명시 필수`);
    assert.match(text, /`L3`/, `${label}에 L3 명시 opt-in 등급 명시 필수`);

    // 1턴 동시 발행 + dev-core 코드 위임 경계
    assert.match(text, /orca bot create --offer/, `${label}에 --offer 카드 발행 규약 필수`);
    assert.match(text, /\[dev-core 위임 필요\]/, `${label}에 [dev-core 위임 필요] 경계 블록 필수`);

    // 모델·안전 회귀 가드
    assert.match(text, /allow3pOpus:\s*false/, `${label}에 allow3pOpus: false 명시 필수`);
    assert.match(text, /allowCodexAstra:\s*false/, `${label}에 allowCodexAstra: false 명시 필수`);
    assert.match(text, /\/swarm/, `${label}에 무인 자동화 /swarm 금지 명시 필수`);
    assert.doesNotMatch(
      text,
      /claude-opus-5-5-high/,
      `${label}에 3P claude-opus-5-5-high 허용 문구가 포함되면 안 됨`
    );
    assert.doesNotMatch(
      text,
      /gemini-4-[a-z0-9-]+-xhigh\s+--effort\s+xhigh/i,
      `${label}에 -xhigh 모델과 --effort xhigh 중복 표기 금지`
    );
    assert.equal(text.includes("/home/gon/"), false, `${label}에 고정 /home/gon/ 경로 금지`);
  }
});

test("sbf-2. multi-bot-factory.SKILL.md가 RRSI 80% 포화선 미만·압축 게이트·bash -n 구문 검사를 모두 통과한다", () => {
  const skillPath = path.join(REPO_ROOT, "templates/multi-bot-factory.SKILL.md");
  const afterText = readFileSync(skillPath, "utf8");
  const bytesAfter = Buffer.byteLength(afterText, "utf8");
  const linesAfter = afterText.replace(/\r\n/g, "\n").trimEnd().split("\n").length;

  const skillBudget = DEFAULT_COMPRESSION_BUDGETS["SKILL.md"];
  const saturation = DEFAULT_COMPRESSION_BUDGETS.common.saturation;
  const maxSatBytes = Math.floor(skillBudget.maxBytes * saturation);
  const maxSatLines = Math.floor(skillBudget.maxLines * saturation);

  assert.ok(
    bytesAfter <= maxSatBytes,
    `SKILL.md 크기(${bytesAfter}B)가 80% 포화선(${maxSatBytes}B) 이하여야 함`
  );
  assert.ok(
    linesAfter <= maxSatLines,
    `SKILL.md 줄 수(${linesAfter}줄)가 80% 포화선(${maxSatLines}줄) 이하여야 함`
  );

  // HEAD 대비 RRSI 압축 게이트 통과 검증 (비-Git 배포본이면 self 기준으로 검증)
  const headShow = spawnSync("git", ["show", "HEAD:templates/multi-bot-factory.SKILL.md"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  const beforeText = headShow.status === 0 ? headShow.stdout : afterText;
  const gateRes = evaluateCompressionGate({
    path: "templates/multi-bot-factory.SKILL.md",
    before: beforeText,
    after: afterText,
  });
  assert.equal(
    gateRes.pass,
    true,
    `RRSI 압축 게이트 실패: ${JSON.stringify(gateRes.reasonCodes)} (${JSON.stringify(gateRes.metrics)})`
  );

  // bash 코드블록 구문 유효성(bash -n) 검증
  const bashBlocks = [];
  const bashFenceRe = /^```bash[ \t]*\n([\s\S]*?)^```[ \t]*$/gm;
  let match;
  while ((match = bashFenceRe.exec(afterText.replace(/\r\n/g, "\n"))) !== null) {
    bashBlocks.push(match[1]);
  }
  assert.ok(bashBlocks.length >= 2, "multi-bot-factory.SKILL.md에 bash 코드블록 2개 이상 필수");
  for (let i = 0; i < bashBlocks.length; i += 1) {
    const check = spawnSync("bash", ["-n"], {
      input: bashBlocks[i],
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(check.status, 0, `bash 코드블록 #${i + 1} 구문 오류: ${check.stderr}`);
  }
});

test("sbf-3. 격리 임시 HOME에서 생성봇 SOUL 보호(applySouls=false)·주입(applySouls=true)·신규 자동생성과 runDoctor 통과를 검증한다", async () => {
  const tmpBase = await mkdtemp(path.join(os.tmpdir(), "gon-orca-sbf-install-"));
  const existingHome = path.join(tmpBase, "existing-user");
  const freshHome = path.join(tmpBase, "fresh-user");

  try {
    // 1) 기존 커스텀 SOUL.md가 있는 생성봇(bot-2): applySouls=false는 SOUL 보존 + SKILL 갱신
    const bot2Dir = path.join(existingHome, ".orca/bots/bot-2");
    await mkdir(bot2Dir, { recursive: true });
    await writeFile(
      path.join(bot2Dir, "bot.json"),
      JSON.stringify({ id: "id-factory", name: "생성봇", agent: "antigravity" }),
      "utf8"
    );
    const ownerCustomSoul = "# Owner Custom 생성봇 SOUL\nKeep intact unless --apply-souls.\n";
    await writeFile(path.join(bot2Dir, "SOUL.md"), ownerCustomSoul, "utf8");

    const resKeep = installSystem({
      homeDir: existingHome,
      repoRoot: DEFAULT_REPO_ROOT,
      applySouls: false,
    });
    assert.equal(resKeep.ok, true);
    const factoryKeep = resKeep.configuredBots.find((b) => b.name === "생성봇");
    assert.ok(factoryKeep);
    assert.equal(factoryKeep.soulUpdated, false);
    assert.deepEqual(factoryKeep.installedSkills, ["multi-bot-factory"]);
    assert.equal(readFileSync(path.join(bot2Dir, "SOUL.md"), "utf8"), ownerCustomSoul);

    const installedSkillPath = path.join(bot2Dir, "skills/multi-bot-factory/SKILL.md");
    assert.equal(existsSync(installedSkillPath), true);
    const installedSkillText = readFileSync(installedSkillPath, "utf8");
    assert.match(installedSkillText, /Track 2/);
    assert.equal(installedSkillText.includes("/home/gon/"), false);

    // 2) applySouls=true 실행 시 bot-factory.SOUL.md 치환 주입 및 doctor 통과
    const resApply = installSystem({
      homeDir: existingHome,
      repoRoot: DEFAULT_REPO_ROOT,
      applySouls: true,
    });
    assert.equal(resApply.ok, true);
    const factoryApplied = resApply.configuredBots.find((b) => b.name === "생성봇");
    assert.ok(factoryApplied);
    assert.equal(factoryApplied.soulUpdated, true);
    const appliedSoul = readFileSync(path.join(bot2Dir, "SOUL.md"), "utf8");
    assert.match(appliedSoul, /Track 2/);
    assert.match(appliedSoul, /\[dev-core 위임 필요\]/);
    assert.equal(appliedSoul.includes("/home/gon/"), false);

    const doc = runDoctor({ homeDir: existingHome, repoRoot: DEFAULT_REPO_ROOT });
    assert.equal(doc.ok, true, `doctor 실패: ${JSON.stringify(doc.issues)}`);
    assert.ok(doc.presentCoreBots.includes("생성봇"));

    // 3) SOUL.md가 없는 신규 생성봇 폴더: applySouls=false여도 최초 1회 표준 SOUL 자동 생성
    const freshBotDir = path.join(freshHome, ".orca/bots/bot-1");
    await mkdir(freshBotDir, { recursive: true });
    await writeFile(
      path.join(freshBotDir, "bot.json"),
      JSON.stringify({ id: "id-fresh", name: "생성봇", agent: "antigravity" }),
      "utf8"
    );
    const resFresh = installSystem({
      homeDir: freshHome,
      repoRoot: DEFAULT_REPO_ROOT,
      applySouls: false,
    });
    assert.equal(resFresh.ok, true);
    assert.equal(existsSync(path.join(freshBotDir, "SOUL.md")), true);
    assert.match(readFileSync(path.join(freshBotDir, "SOUL.md"), "utf8"), /영구 절대선 ①/);
  } finally {
    await rm(tmpBase, { recursive: true, force: true });
  }
});

test("sbf-4. 생성봇을 포함한 핵심 8봇을 격리 HOME에 배포한 뒤 context-hygiene scan 위반이 0건이다", async () => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "gon-orca-sbf-hygiene-"));
  try {
    const botsRoot = path.join(tmpHome, ".orca/bots");
    for (const botName of [
      "생성봇",
      "dev-orchestrator",
      "dev-core",
      "dev-ui",
      "dev-reviewer",
      "decision-arbiter",
      "orca-optimizer",
      "model-advisor",
    ]) {
      const dirName = botName === "생성봇" ? "bot-2" : botName;
      const dir = path.join(botsRoot, dirName);
      await mkdir(dir, { recursive: true });
      await writeFile(
        path.join(dir, "bot.json"),
        JSON.stringify({ id: `id-${dirName}`, name: botName, agent: "antigravity" }),
        "utf8"
      );
      await writeFile(path.join(dir, "MEMORY.md"), `# ${botName}\n\n- 정상 운영 요약.\n`, "utf8");
    }

    const installed = installSystem({ homeDir: tmpHome, repoRoot: REPO_ROOT, applySouls: true });
    assert.equal(installed.ok, true);

    const scanRes = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "src/context-hygiene.mjs"),
        "scan",
        "--home",
        tmpHome,
        "--repo-root",
        REPO_ROOT,
        "--layers",
        "docs",
        "--as-of",
        "2026-12-16T13:30:00+09:00",
        "--compact",
      ],
      { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 }
    );
    assert.equal(scanRes.status, 0, `context-hygiene 위반: ${scanRes.stdout}\n${scanRes.stderr}`);
    const report = JSON.parse(scanRes.stdout.trim());
    assert.equal(report.ok, true);
    assert.equal(report.complete, true);
    assert.deepEqual(
      report.findings.filter(
        (f) =>
          f.layer === "template" ||
          f.layer === "soul" ||
          f.layer === "skill" ||
          f.layer === "routing" ||
          f.ruleId === "CH002"
      ),
      []
    );
    const factorySoulSrc = report.sources.find((s) => s.id === "bot:bot-2:SOUL.md");
    assert.equal(factorySoulSrc?.status, "ok", "bot:bot-2:SOUL.md(생성봇) 스캔 완료 필수");
    const factorySkillSrc = report.sources.find((s) => s.id === "bot:bot-2:skill:multi-bot-factory");
    assert.equal(factorySkillSrc?.status, "ok", "bot:bot-2:skill:multi-bot-factory 스캔 완료 필수");
  } finally {
    await rm(tmpHome, { recursive: true, force: true });
  }
});

test("sbf-5. 의도 선언문·V1 스펙·README 상호 링크 실재 및 고정 /home/gon/ 경로 부재를 검증한다", () => {
  const docPaths = [
    path.join(REPO_ROOT, "docs/intent/special-bot-factory.md"),
    path.join(REPO_ROOT, "docs/plans/special-bot-factory-spec.md"),
  ];

  for (const docPath of docPaths) {
    assert.equal(existsSync(docPath), true, `문서 누락: ${docPath}`);
    const text = readFileSync(docPath, "utf8");
    assert.equal(text.includes("/home/gon/"), false, `고정 /home/gon/ 경로 금지: ${docPath}`);
    for (const rel of extractRelativeLinks(text)) {
      const targetAbs = path.resolve(path.dirname(docPath), rel);
      assert.equal(existsSync(targetAbs), true, `깨진 상대 링크(${docPath}): ${rel}`);
    }
  }

  const readmeText = readFileSync(path.join(REPO_ROOT, "README.md"), "utf8");
  assert.equal(readmeText.includes("./docs/intent/special-bot-factory.md"), true);
  assert.equal(readmeText.includes("./docs/plans/special-bot-factory-spec.md"), true);
  assert.equal(readmeText.includes("bot-factory.SOUL.md"), true);
});
