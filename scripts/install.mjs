#!/usr/bin/env node
/**
 * `gon-orca-bots` 신규 시스템 멱등 부트스트랩 설치 및 상태 진단기 (`scripts/install.mjs`).
 *
 * 주요 기능:
 * 1. 로컬 런타임 배포: `src/*.mjs`(22종) 및 `profiles/*.json`을 `~/.local/opt/gon-stock03-bot`에 배치하고
 *    중립 심볼릭 링크 `~/.local/opt/gon-orca-bots` 및 `~/.local/opt/decision-arbiter`를 동기화한다.
 * 2. 동적 홈 치환 설치: 현재 장비의 `$HOME`에 맞춰 전역 스킬(`~/.agents/skills/gon-orca-bots/SKILL.md`),
 *    봇별 전용 스킬(`multi-bot-factory`, `bug-reproduction`, `pr-review-checklist`),
 *    그리고 요청 시(`--apply-souls`) 표준·전문 봇 `SOUL.md` 13종(`<= 4096B` 예산 게이트 검증)을 `bot.json` 이름/별칭 매칭으로 주입한다.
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
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { readRegularFileNoFollow, sha256Hex } from "../src/rsi-guard.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** 저장소 루트 기본 경로 */
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");

/** `orca-chat-tts` 기본 Git 저장소 URL */
export const DEFAULT_TTS_REPO_URL = "https://github.com/krdn/orca-chat-tts.git";

/** Linux 환경에서 `ffplay` 미설치 시 안내 메시지 */
export const MISSING_FFPLAY_HINT = "오디오 재생기 ffplay 미설치: sudo apt install -y ffmpeg";

const TTS_GEMINI_BEGIN_MARKER = "<!-- orca-chat-tts:begin -->";
const TTS_GEMINI_END_MARKER = "<!-- orca-chat-tts:end -->";
const VALID_TTS_ANNOUNCE_MODES = new Set(["on-change", "always", "off"]);

/** `gon-stock03-bot` 런타임에 함께 배포·무결성 검증할 정적 SSOT 데이터 파일 */
export const RUNTIME_DATA_FILES = Object.freeze(["model-policy.json"]);

/** 런타임 SSOT 데이터 파일 허용 최대 크기 (2 MiB) */
const MAX_RUNTIME_DATA_FILE_BYTES = 2 * 1024 * 1024;

/** 표준·전문 봇 `SOUL.md` 템플릿 허용 최대 UTF-8 바이트 상한 (원본 및 홈 치환본 공통) */
export const MAX_SOUL_BYTES = 4096;

/**
 * 필수 런타임 데이터 파일(`model-policy.json` 등)의 정규 파일 존재(`O_NOFOLLOW`),
 * 크기 상한, JSON 파싱 및 핵심 SSOT 스키마 유효성을 Fail-Closed 검증한다.
 * @param {string} filePath
 * @param {string} fileName
 * @returns {{ buffer: Buffer, sha256: string, parsed: Record<string, any> }}
 */
function readAndValidateRuntimeDataFile(filePath, fileName) {
  const { buffer } = readRegularFileNoFollow(filePath, { maxBytes: MAX_RUNTIME_DATA_FILE_BYTES });
  let parsed;
  try {
    parsed = JSON.parse(buffer.toString("utf8"));
  } catch (err) {
    const parseErr = new Error(
      `필수 런타임 데이터 파일(${fileName}) JSON 파싱 실패: ${err instanceof Error ? err.message : String(err)}`
    );
    parseErr.code = "INVALID_DATA_JSON";
    throw parseErr;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    const schemaErr = new Error(`필수 런타임 데이터 파일(${fileName}) 루트가 JSON 객체가 아닙니다.`);
    schemaErr.code = "INVALID_DATA_SCHEMA";
    throw schemaErr;
  }
  if (fileName === "model-policy.json") {
    const valid =
      parsed.schema === "model-policy-ssot/1" &&
      typeof parsed.version === "string" &&
      parsed.version.trim().length > 0 &&
      parsed.providers &&
      typeof parsed.providers === "object" &&
      parsed.guardrails &&
      typeof parsed.guardrails === "object" &&
      parsed.reviewLadder &&
      typeof parsed.reviewLadder === "object" &&
      parsed.trackA &&
      typeof parsed.trackA === "object" &&
      Array.isArray(parsed.allowedRepositories) &&
      parsed.allowedRepositories.length > 0;
    if (!valid) {
      const schemaErr = new Error(
        `필수 SSOT 정책 파일(${fileName}) 스키마가 유효하지 않습니다(schema='model-policy-ssot/1' 및 핵심 섹션 필수).`
      );
      schemaErr.code = "INVALID_MODEL_POLICY_SCHEMA";
      throw schemaErr;
    }
  }
  return {
    buffer,
    sha256: sha256Hex(buffer),
    parsed,
  };
}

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

/** 시스템 설치 시 원본 `src/`에 반드시 정규 파일로 존재해야 하는 필수 런타임 모듈 목록(상호 import 무결성 보장) */
export const REQUIRED_RUNTIME_MODULES = Object.freeze([
  ...ARBITER_RUNTIME_MODULES,
  "model-advisor.mjs",
  "audit-dispatch.mjs",
  "fact-adjudication.mjs",
  "executable-review.mjs",
  "context-hygiene.mjs",
  "triage-router.mjs",
  "rsi-guard.mjs",
  "rsi-runner.mjs",
  "rsi-reflect.mjs",
  "rsi-exec.mjs",
  "rsi-program.mjs",
  "project-atlas.mjs",
  "project-atlas-core.mjs",
  "project-atlas-viewer.mjs",
  "automation-precheck.mjs",
  "sandbox-exec.mjs",
  "sandbox-runtime.mjs",
  "egress-gateway.mjs",
  "egress-uds-bridge.mjs",
  "gon-stock03-eval.mjs",
  "post-close-sync.mjs",
]);

/** 신규 시스템 기본 설치 대상인 8개 핵심 봇 명세 (범용 4봇 + 공용 4봇) */
export const STANDARD_CORE_BOTS = Object.freeze([
  Object.freeze({
    name: "생성봇",
    offerByDefault: false,
    purpose: "프로젝트별 다중 개발 봇 온보딩 및 특수 임무 자동화 봇·봇 그룹 설계·발행 팩토리 봇",
    soulTemplate: "bot-factory.SOUL.md",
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
    purpose: "전 프로젝트 공용 백엔드(TS/Rust/Docker·KIS/원장)·일반 UI(dev-ui 통합)·설계 문서·주간 구조 점검·CI 복구 구현 봇",
    soulTemplate: "dev-core.SOUL.md",
    skills: Object.freeze([
      Object.freeze({ skillName: "bug-reproduction", template: "bug-reproduction.SKILL.md" }),
    ]),
  }),
  Object.freeze({
    name: "dev-ui",
    offerByDefault: false,
    purpose: "일몰 유예(2027-01-30 종료 예정 · 일반 UI는 dev-core 통합, 브라우저 4중 격리는 gon-orca-bots 스킬 흡수)",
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
  Object.freeze({
    name: "model-advisor",
    offerByDefault: true,
    purpose: "로컬 OAuth AI 모델·요금제·할당량·Artificial Analysis 평가 기준을 수집·저장하고 리뷰·검증·협의용 최적 모델을 추천하는 경량 어드바이저 봇",
    soulTemplate: "model-advisor.SOUL.md",
    skills: Object.freeze([]),
  }),
]);

/** 선택적 상설 전문·정기 봇 명세 5종 (탐지 시 SOUL.md 동기화 대상, 미존재 시 missingBots에 포함하지 않음) */
export const OPTIONAL_SPECIALIST_BOTS = Object.freeze([
  Object.freeze({
    name: "twin-steward",
    offerByDefault: false,
    purpose: "전 프로젝트 3D/4D 라이브 디지털 트윈(/ontology*)·근거 아틀라스(krdn/ai-dev-atlas) 구축 및 주간 드리프트 점검 전문 봇",
    soulTemplate: "twin-steward.SOUL.md",
    skills: Object.freeze([]),
  }),
  Object.freeze({
    name: "security-warden",
    offerByDefault: false,
    purpose: "BitterSecurity/Decepticon·AutoBot 정적 분석 및 Allowlist(krdn/*·로컬 PC·192.168.0.5) 보안 감사·하드닝 전문 봇",
    soulTemplate: "security-warden.SOUL.md",
    skills: Object.freeze([]),
  }),
  Object.freeze({
    name: "해결사",
    aliases: Object.freeze(["web-operator"]),
    offerByDefault: false,
    purpose: "외부 웹사이트 접속·화면 확인·휴먼 로그인 보조 전용 격리 샌드박스 봇(GitHub·로컬 코드 접근 영구 금지)",
    soulTemplate: "web-operator.SOUL.md",
    skills: Object.freeze([]),
  }),
  Object.freeze({
    name: "gon-stock03-ops",
    offerByDefault: false,
    purpose: "krdn/gon-stock03 평일 08:30 장전 읽기 점검 및 15:40 post-close-sync.mjs 장후 시세 동기화 전용 봇",
    soulTemplate: "gon-stock03-ops.SOUL.md",
    skills: Object.freeze([]),
  }),
  Object.freeze({
    name: "gon-stock03-analyst",
    offerByDefault: false,
    purpose: "krdn/gon-stock03 공식 피드 7종·거시 3종 원문/반대 근거 분석 및 장후 성과·gon-stock03-eval.mjs 정량 채점 전용 봇",
    soulTemplate: "gon-stock03-analyst.SOUL.md",
    skills: Object.freeze([]),
  }),
]);

/** 부트스트랩 및 예산 게이트(<= 4096B) 대상 전 봇 SOUL 템플릿 13종 목록 */
export const MANAGED_SOUL_TEMPLATES = Object.freeze(
  [...STANDARD_CORE_BOTS, ...OPTIONAL_SPECIALIST_BOTS]
    .map((spec) => spec.soulTemplate)
    .filter((tpl) => typeof tpl === "string" && tpl.length > 0)
);

/**
 * 봇 명세(`name` 및 선택적 `aliases`)로 탐색된 Orca 봇 레코드를 찾는다.
 * @param {Map<string, any>} botMap
 * @param {{ name: string, aliases?: readonly string[] }} spec
 */
function findBotBySpec(botMap, spec) {
  const direct = botMap.get(spec.name);
  if (direct) return direct;
  if (Array.isArray(spec.aliases)) {
    for (const alias of spec.aliases) {
      const hit = botMap.get(alias);
      if (hit) return hit;
    }
  }
  return null;
}

/**
 * 템플릿 문자열 내 `{{HOME}}` 플레이스홀더 및 기본 `/home/gon` 경로를 대상 시스템의 홈 디렉터리로 안전하게 치환한다.
 * @param {string} content - 원본 템플릿 문자열
 * @param {string} targetHomeDir - 대상 사용자 홈 절대 경로
 * @returns {string}
 */
export function renderTemplateForHome(content, targetHomeDir) {
  const normalizedHome = path.resolve(targetHomeDir).replace(/\/+$/, "");
  let rendered = String(content).replace(/\{\{HOME\}\}/g, () => normalizedHome);
  if (normalizedHome !== "/home/gon") {
    rendered = rendered.replace(/\/home\/gon(?=\/|$|["'`\s)\]])/g, () => normalizedHome);
  }
  return rendered;
}

/**
 * `templates/*.SOUL.md` 단일 파일의 정규 파일(`O_NOFOLLOW`) 여부와
 * 원본·홈 치환본 UTF-8 바이트 상한(`<= MAX_SOUL_BYTES`)을 Fail-Closed 검증한다.
 *
 * @param {string} filePath
 * @param {string} fileName
 * @param {string} targetHomeDir
 * @returns {{ rawText: string, rawBytes: number, renderedText: string, renderedBytes: number }}
 */
export function readAndValidateSoulTemplate(filePath, fileName, targetHomeDir) {
  let buffer;
  try {
    ({ buffer } = readRegularFileNoFollow(filePath, { maxBytes: MAX_RUNTIME_DATA_FILE_BYTES }));
  } catch (err) {
    if (err && typeof err === "object" && err.code === "FILE_TOO_LARGE") {
      const sizeMatch = /\((\d+)\s*bytes\)/.exec(err.message || "");
      const actualSize = sizeMatch ? Number(sizeMatch[1]) : null;
      const budgetErr = new Error(
        `SOUL 템플릿 예산 초과(${fileName}): 파일 크기${actualSize !== null ? `(${actualSize}B)` : ""}가 허용 상한 ${MAX_SOUL_BYTES}B를 초과했습니다.`
      );
      budgetErr.code = "SOUL_BUDGET_EXCEEDED";
      budgetErr.template = fileName;
      budgetErr.rawBytes = actualSize;
      budgetErr.renderedBytes = actualSize;
      budgetErr.maxBytes = MAX_SOUL_BYTES;
      throw budgetErr;
    }
    throw err;
  }

  const rawText = buffer.toString("utf8");
  const rawBytes = Math.max(buffer.length, Buffer.byteLength(rawText, "utf8"));
  if (rawBytes > MAX_SOUL_BYTES) {
    const budgetErr = new Error(
      `SOUL 템플릿 예산 초과(${fileName}): 원본 크기 ${rawBytes}B가 허용 상한 ${MAX_SOUL_BYTES}B를 초과했습니다.`
    );
    budgetErr.code = "SOUL_BUDGET_EXCEEDED";
    budgetErr.template = fileName;
    budgetErr.rawBytes = rawBytes;
    budgetErr.renderedBytes = rawBytes;
    budgetErr.maxBytes = MAX_SOUL_BYTES;
    throw budgetErr;
  }

  const renderedText = renderTemplateForHome(rawText, targetHomeDir);
  const renderedBytes = Buffer.byteLength(renderedText, "utf8");
  if (renderedBytes > MAX_SOUL_BYTES) {
    const budgetErr = new Error(
      `SOUL 템플릿 예산 초과(${fileName}): 홈 치환 크기 ${renderedBytes}B(원본 ${rawBytes}B)가 허용 상한 ${MAX_SOUL_BYTES}B를 초과했습니다.`
    );
    budgetErr.code = "SOUL_BUDGET_EXCEEDED";
    budgetErr.template = fileName;
    budgetErr.rawBytes = rawBytes;
    budgetErr.renderedBytes = renderedBytes;
    budgetErr.maxBytes = MAX_SOUL_BYTES;
    throw budgetErr;
  }

  return { rawText, rawBytes, renderedText, renderedBytes };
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
 * 일반 객체(Plain Object) 여부를 판별한다.
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 경로가 실제 파일(심볼릭 링크 대상 포함)인지 확인한다.
 * @param {string} filePath
 * @returns {boolean}
 */
function isExistingFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

/**
 * 깨진 심볼릭 링크를 포함해 경로 엔트리가 존재하는지 확인한다.
 * @param {string} targetPath
 * @returns {boolean}
 */
function pathExistsLstat(targetPath) {
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * `spawnSync` 실패 결과를 사람이 읽을 수 있는 요약 문자열로 변환한다.
 * @param {import("node:child_process").SpawnSyncReturns<string> | null | undefined} res
 * @returns {string}
 */
function formatSpawnError(res) {
  if (!res) return "알 수 없는 실행 오류";
  if (res.error) {
    return res.error instanceof Error ? res.error.message : String(res.error);
  }
  const stderr = typeof res.stderr === "string" ? res.stderr.trim() : "";
  if (stderr) return stderr;
  if (res.status !== null && res.status !== undefined) {
    return `종료 코드 ${res.status}`;
  }
  if (res.signal) {
    return `시그널 ${res.signal}`;
  }
  return "알 수 없는 실행 오류";
}

/**
 * 환경변수 객체에서 비어 있지 않은 문자열 값을 읽어 공백을 제거해 반환한다.
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined> | null | undefined} env
 * @param {string} key
 * @returns {string | null}
 */
function readNonEmptyEnv(env, key) {
  const raw = env?.[key];
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * `~` 또는 `~/` 접두어를 `homeDir` 기준으로 확장하고 절대 경로로 정규화한다.
 * @param {string} rawPath
 * @param {string} homeDir
 * @returns {string}
 */
function expandUserPath(rawPath, homeDir) {
  const trimmed = rawPath.trim();
  if (trimmed === "~") {
    return path.resolve(homeDir);
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith(`~${path.sep}`)) {
    return path.join(path.resolve(homeDir), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

/**
 * Git 원격 URL 또는 로컬 경로를 비교용 정규화 문자열(끝 `/` 및 `.git` 제거)로 변환한다.
 * @param {string} rawUrl
 * @returns {string}
 */
function normalizeGitRepoUrlForCompare(rawUrl) {
  const stripSuffix = (value) => {
    let out = String(value || "").replace(/\/+$/, "");
    if (out.endsWith(".git")) {
      out = out.slice(0, -4).replace(/\/+$/, "");
    }
    return out || "/";
  };

  const trimmed = String(rawUrl || "").trim();
  if (/^file:\/\//i.test(trimmed)) {
    try {
      return stripSuffix(path.resolve(fileURLToPath(trimmed)));
    } catch {
      return stripSuffix(trimmed);
    }
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      parsed.pathname = stripSuffix(parsed.pathname);
      return parsed.toString().replace(/\/+$/, "");
    } catch {
      return stripSuffix(trimmed);
    }
  }
  if (/^[^/:\s]+@[^/:\s]+:.+$/.test(trimmed)) {
    return stripSuffix(trimmed);
  }
  return stripSuffix(path.resolve(trimmed));
}

/**
 * `ttsRepoUrl` 입력값을 검증해 git 옵션 인젝션, 제어 문자, git 원격 헬퍼 문법을 차단한다.
 * @param {unknown} rawUrl
 * @returns {{ ok: true, value: string } | { ok: false, error: string }}
 */
export function validateTtsRepoUrl(rawUrl) {
  if (typeof rawUrl !== "string") {
    return { ok: false, error: "ttsRepoUrl은 비어 있지 않은 문자열이어야 합니다." };
  }
  if (/[\x00-\x1f\x7f]/.test(rawUrl)) {
    return { ok: false, error: "ttsRepoUrl에 제어 문자 또는 NUL 문자를 포함할 수 없습니다." };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return { ok: false, error: "ttsRepoUrl은 비어 있을 수 없습니다." };
  }
  if (trimmed.startsWith("-")) {
    return { ok: false, error: "ttsRepoUrl은 '-'로 시작할 수 없습니다(git 옵션 인젝션 차단)." };
  }
  const helperMatch = trimmed.match(/^([a-zA-Z][a-zA-Z0-9+.-]*)::/);
  if (helperMatch) {
    return {
      ok: false,
      error: `ttsRepoUrl에 git 원격 헬퍼 프로토콜(${helperMatch[1]}::)을 사용할 수 없습니다.`,
    };
  }
  return { ok: true, value: trimmed };
}

/**
 * `ttsDir` 경로 입력을 검증하고 정규화된 절대 경로를 반환한다.
 * @param {unknown} rawDir
 * @param {string} homeDir
 * @returns {{ ok: true, value: string } | { ok: false, error: string }}
 */
function validateTtsDir(rawDir, homeDir) {
  if (typeof rawDir !== "string" || /[\x00-\x1f\x7f]/.test(rawDir) || !rawDir.trim()) {
    return { ok: false, error: "ttsDir은 유효한 비어 있지 않은 경로 문자열이어야 합니다." };
  }
  const resolved = expandUserPath(rawDir, homeDir);
  if (resolved === homeDir || resolved === path.parse(resolved).root) {
    return { ok: false, error: "ttsDir로 홈 디렉터리 자체 또는 루트 경로를 지정할 수 없습니다." };
  }
  return { ok: true, value: resolved };
}

/**
 * 대상 홈 디렉터리의 격리 여부에 따라 `orca-chat-tts` XDG 및 설정 파일 경로를 해석한다.
 * - 격리 홈(`isIsolatedHome === true`): 호스트 `ORCA_TTS_*`·`XDG_*`를 무시하고 `<homeDir>` 하위 경로를 강제한다.
 * - 실제 홈(`isIsolatedHome === false`): 사용자의 기존 `XDG_*` 및 `ORCA_TTS_CONFIG_PATH`를 `resolve_paths()` 규칙대로 보존·해석한다.
 *
 * @param {string} homeDir
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{
 *   homeDir: string,
 *   isIsolatedHome: boolean,
 *   xdgConfigHome: string,
 *   xdgDataHome: string,
 *   xdgCacheHome: string,
 *   runtimeDir: string | null,
 *   configPath: string,
 * }}
 */
export function resolveTtsPathsForHome(homeDir, env = process.env) {
  const resolvedHome = path.resolve(homeDir);
  const isIsolatedHome = resolvedHome !== path.resolve(os.homedir());

  if (isIsolatedHome) {
    const xdgConfigHome = path.join(resolvedHome, ".config");
    return {
      homeDir: resolvedHome,
      isIsolatedHome: true,
      xdgConfigHome,
      xdgDataHome: path.join(resolvedHome, ".local/share"),
      xdgCacheHome: path.join(resolvedHome, ".cache"),
      runtimeDir: path.join(resolvedHome, ".cache/orca-chat-tts-run"),
      configPath: path.join(xdgConfigHome, "orca-chat-tts/config.json"),
    };
  }

  const envConfigHome = readNonEmptyEnv(env, "XDG_CONFIG_HOME");
  const envDataHome = readNonEmptyEnv(env, "XDG_DATA_HOME");
  const envCacheHome = readNonEmptyEnv(env, "XDG_CACHE_HOME");
  const envConfigPath = readNonEmptyEnv(env, "ORCA_TTS_CONFIG_PATH");
  const envRuntimeDir = readNonEmptyEnv(env, "ORCA_TTS_RUNTIME_DIR");

  const xdgConfigHome = envConfigHome
    ? expandUserPath(envConfigHome, resolvedHome)
    : path.join(resolvedHome, ".config");
  const xdgDataHome = envDataHome
    ? expandUserPath(envDataHome, resolvedHome)
    : path.join(resolvedHome, ".local/share");
  const xdgCacheHome = envCacheHome
    ? expandUserPath(envCacheHome, resolvedHome)
    : path.join(resolvedHome, ".cache");
  const runtimeDir = envRuntimeDir ? expandUserPath(envRuntimeDir, resolvedHome) : null;
  const configPath = envConfigPath
    ? expandUserPath(envConfigPath, resolvedHome)
    : path.join(xdgConfigHome, "orca-chat-tts/config.json");

  return {
    homeDir: resolvedHome,
    isIsolatedHome: false,
    xdgConfigHome,
    xdgDataHome,
    xdgCacheHome,
    runtimeDir,
    configPath,
  };
}

/**
 * `orca-chat-tts` 설치·검증 시 대상 홈 디렉터리 격리 여부에 맞춰 실행 환경 변수를 구성한다.
 * @param {string} homeDir
 * @param {string} ttsDir
 * @param {NodeJS.ProcessEnv} [baseEnv]
 * @returns {NodeJS.ProcessEnv}
 */
export function buildTtsIsolatedEnv(homeDir, ttsDir, baseEnv = process.env) {
  const paths = resolveTtsPathsForHome(homeDir, baseEnv);
  const localBinDir = path.join(paths.homeDir, ".local/bin");
  const env = { ...baseEnv };

  if (paths.isIsolatedHome) {
    for (const key of Object.keys(env)) {
      if (key.startsWith("ORCA_TTS_")) {
        delete env[key];
      }
    }
    delete env.XDG_RUNTIME_DIR;
    env.XDG_CONFIG_HOME = paths.xdgConfigHome;
    env.XDG_DATA_HOME = paths.xdgDataHome;
    env.XDG_CACHE_HOME = paths.xdgCacheHome;
    env.ORCA_TTS_RUNTIME_DIR = paths.runtimeDir;
  }

  env.HOME = paths.homeDir;
  env.ORCA_TTS_HOME = paths.homeDir;
  env.ORCA_TTS_SOURCE_REPO = ttsDir;
  env.PATH = baseEnv.PATH ? `${localBinDir}${path.delimiter}${baseEnv.PATH}` : localBinDir;
  return env;
}

/**
 * `botVoices.announce` 값을 허용 열거값(`on-change` | `always` | `off`)으로 정규화한다.
 * @param {unknown} value
 * @returns {"on-change" | "always" | "off"}
 */
export function normalizeTtsAnnounceMode(value) {
  if (typeof value !== "string") return "on-change";
  if (/[\x00-\x1f\x7f\u0085\u2028\u2029]/.test(value)) return "on-change";
  const cleaned = value.trim();
  return VALID_TTS_ANNOUNCE_MODES.has(cleaned) ? cleaned : "on-change";
}

/**
 * `hooks.json` 객체에 활성화된 `chat-tts` Stop 훅이 등록되어 있는지 확인한다.
 * @param {unknown} hooksData
 * @returns {boolean}
 */
function isChatTtsHookRegistered(hooksData) {
  if (!isPlainObject(hooksData)) return false;
  const chatTts = hooksData["chat-tts"];
  if (
    isPlainObject(chatTts) &&
    chatTts.enabled !== false &&
    Array.isArray(chatTts.Stop) &&
    chatTts.Stop.length > 0
  ) {
    return true;
  }
  if (
    Array.isArray(hooksData.Stop) &&
    hooksData.Stop.some((item) => typeof item?.command === "string" && item.command.includes("chat-tts"))
  ) {
    return true;
  }
  return false;
}

/**
 * `~/.config/orca-chat-tts/config.json`에서 `botVoices` 및 화자 호칭 모드를 읽기 전용으로 파싱한다.
 * @param {string} configPath
 * @returns {{ exists: boolean, parseError: string | null, botVoicesEnabled: boolean, announceMode: string | null }}
 */
function readTtsConfigSummary(configPath) {
  if (!isExistingFile(configPath)) {
    return { exists: false, parseError: null, botVoicesEnabled: false, announceMode: null };
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (err) {
    return {
      exists: true,
      parseError: err instanceof Error ? err.message : String(err),
      botVoicesEnabled: false,
      announceMode: null,
    };
  }
  if (!isPlainObject(parsed)) {
    return {
      exists: true,
      parseError: "최상위 JSON 형식이 객체가 아닙니다.",
      botVoicesEnabled: false,
      announceMode: null,
    };
  }
  const bv = parsed.botVoices;
  if (!isPlainObject(bv)) {
    return { exists: true, parseError: null, botVoicesEnabled: false, announceMode: null };
  }
  const botVoicesEnabled = bv.enabled === true;
  const announceMode = normalizeTtsAnnounceMode(bv.announce);
  return { exists: true, parseError: null, botVoicesEnabled, announceMode };
}

/**
 * Linux 환경에서 `orca-chat-tts`를 멱등 클론/동기화·설치하고 `bot-voices`와 사후 진단을 수행한다.
 *
 * @param {{
 *   homeDir?: string,
 *   ttsRepoUrl?: string,
 *   ttsDir?: string,
 *   ttsSkipVenv?: boolean,
 *   platform?: string,
 *   env?: NodeJS.ProcessEnv,
 *   spawnImpl?: typeof spawnSync,
 *   checkCmdImpl?: (cmd: string, args: string[]) => boolean,
 * }} [options]
 */
export function installOrcaChatTts(options = {}) {
  const baseEnv = options.env || process.env;
  const homeDir = path.resolve(
    options.homeDir || readNonEmptyEnv(baseEnv, "GON_ORCA_BOTS_HOME") || os.homedir()
  );
  const ttsPaths = resolveTtsPathsForHome(homeDir, baseEnv);
  const effectivePlatform = options.platform || process.platform;
  const rawRepoUrl =
    options.ttsRepoUrl !== undefined
      ? options.ttsRepoUrl
      : readNonEmptyEnv(baseEnv, "ORCA_TTS_REPO_URL") || DEFAULT_TTS_REPO_URL;
  const rawTtsDir =
    options.ttsDir !== undefined
      ? options.ttsDir
      : (!ttsPaths.isIsolatedHome && readNonEmptyEnv(baseEnv, "ORCA_TTS_SOURCE_REPO")) ||
        path.join(homeDir, "dev/orca-chat-tts");
  const warnings = [];
  let originUrl = null;

  const fail = (error, extra = {}) => ({
    ok: false,
    platform: effectivePlatform,
    ttsDir: null,
    ttsRepoUrl: null,
    originUrl: null,
    configPath: ttsPaths.configPath,
    repoAction: null,
    botVoicesEnabled: false,
    announceMode: null,
    doctorOk: null,
    missingAudioHint: null,
    warnings,
    error,
    ...extra,
  });

  const urlCheck = validateTtsRepoUrl(rawRepoUrl);
  if (!urlCheck.ok) {
    return fail(urlCheck.error);
  }
  const ttsRepoUrl = urlCheck.value;

  const dirCheck = validateTtsDir(rawTtsDir, homeDir);
  if (!dirCheck.ok) {
    return fail(dirCheck.error, { ttsRepoUrl });
  }
  const ttsDir = dirCheck.value;

  if (effectivePlatform !== "linux") {
    return fail(
      `orca-chat-tts 자동 연동(--with-tts)은 Linux 환경만 지원합니다 (현재 플랫폼: ${effectivePlatform}).`,
      { ttsDir, ttsRepoUrl }
    );
  }

  const spawn = options.spawnImpl || spawnSync;

  // 단계 1: 저장소 확보 및 안전 동기화
  let repoAction = "existing";
  if (!pathExistsLstat(ttsDir)) {
    mkdirSync(path.dirname(ttsDir), { recursive: true });
    const cloneRes = spawn("git", ["clone", "--", ttsRepoUrl, ttsDir], {
      encoding: "utf8",
      timeout: 120000,
    });
    if (cloneRes.error || cloneRes.status !== 0) {
      return fail(`orca-chat-tts 저장소 클론 실패: ${formatSpawnError(cloneRes)}`, {
        ttsDir,
        ttsRepoUrl,
      });
    }
    if (!isExistingFile(path.join(ttsDir, "install.sh"))) {
      return fail(`클론된 저장소에 install.sh가 없습니다: ${ttsDir}`, {
        ttsDir,
        ttsRepoUrl,
        repoAction: "cloned",
      });
    }
    originUrl = ttsRepoUrl;
    repoAction = "cloned";
  } else {
    if (!isExistingFile(path.join(ttsDir, "install.sh"))) {
      return fail(
        `기존 디렉터리 보호: ${ttsDir}에 install.sh가 없어 덮어쓰기를 거부합니다.`,
        { ttsDir, ttsRepoUrl }
      );
    }
    if (existsSync(path.join(ttsDir, ".git"))) {
      const remoteRes = spawn("git", ["-C", ttsDir, "remote", "get-url", "origin"], {
        encoding: "utf8",
        timeout: 15000,
      });
      const rawOrigin =
        !remoteRes.error && remoteRes.status === 0 ? (remoteRes.stdout || "").trim() : "";
      const hasOrigin = rawOrigin.length > 0;
      originUrl = hasOrigin ? rawOrigin : null;

      if (
        originUrl &&
        normalizeGitRepoUrlForCompare(originUrl) !== normalizeGitRepoUrlForCompare(ttsRepoUrl)
      ) {
        warnings.push(
          `기존 체크아웃(${ttsDir})의 origin 원격(${originUrl})이 지정된 --tts-repo(${ttsRepoUrl})와 다릅니다.`
        );
      }

      const branchRes = spawn("git", ["-C", ttsDir, "rev-parse", "--abbrev-ref", "HEAD"], {
        encoding: "utf8",
        timeout: 15000,
      });
      const branch =
        !branchRes.error && branchRes.status === 0 ? (branchRes.stdout || "").trim() : "";

      const statusRes = spawn("git", ["-C", ttsDir, "status", "--porcelain"], {
        encoding: "utf8",
        timeout: 15000,
      });
      if (statusRes.error || statusRes.status !== 0) {
        repoAction = "existing";
        warnings.push(
          `git 상태 확인 실패로 로컬 체크아웃(${ttsDir})으로 설치를 진행합니다: ${formatSpawnError(statusRes)}`
        );
      } else if ((statusRes.stdout || "").trim().length > 0) {
        repoAction = "skipped-dirty";
        warnings.push(
          `로컬 변경 사항이 있어 git 동기화를 건너뛰고 현재 체크아웃(${ttsDir})으로 설치합니다.`
        );
        if (branch === "HEAD") {
          warnings.push(
            `현재 체크아웃(${ttsDir})이 detached HEAD 상태입니다.`
          );
        } else if (branch && branch !== "main") {
          warnings.push(
            `현재 체크아웃(${ttsDir})의 브랜치가 '${branch}'(main 아님)입니다.`
          );
        }
      } else if (branch === "HEAD") {
        repoAction = "existing";
        warnings.push(
          `현재 체크아웃(${ttsDir})이 detached HEAD 상태이므로 자동 동기화를 건너뛰고 기존 체크아웃으로 설치합니다.`
        );
      } else if (!branch) {
        repoAction = "existing";
        warnings.push(
          `현재 브랜치 확인 실패로 자동 동기화를 건너뛰고 기존 체크아웃(${ttsDir})으로 설치합니다: ${formatSpawnError(branchRes)}`
        );
      } else if (branch !== "main") {
        repoAction = "existing";
        warnings.push(
          `현재 체크아웃(${ttsDir})의 브랜치가 '${branch}'(main 아님)이므로 자동 동기화를 건너뛰고 기존 체크아웃으로 설치합니다.`
        );
      } else if (!hasOrigin) {
        repoAction = "existing";
        warnings.push(
          `기존 체크아웃(${ttsDir})에 origin 원격이 없어 자동 동기화를 건너뛰고 기존 체크아웃으로 설치합니다.`
        );
      } else {
        const fetchRes = spawn("git", ["-C", ttsDir, "fetch", "origin", "main"], {
          encoding: "utf8",
          timeout: 60000,
        });
        if (fetchRes.error || fetchRes.status !== 0) {
          repoAction = "existing";
          warnings.push(
            `git fetch origin main 실패로 기존 체크아웃(${ttsDir})으로 설치합니다: ${formatSpawnError(fetchRes)}`
          );
        } else {
          const mergeRes = spawn("git", ["-C", ttsDir, "merge", "--ff-only", "origin/main"], {
            encoding: "utf8",
            timeout: 30000,
          });
          if (mergeRes.error || mergeRes.status !== 0) {
            repoAction = "existing";
            warnings.push(
              `git merge --ff-only origin/main 실패로 기존 체크아웃(${ttsDir})으로 설치합니다: ${formatSpawnError(mergeRes)}`
            );
          } else {
            repoAction = "updated";
          }
        }
      }
    }
  }

  // 단계 2: 대상 홈 환경 구성 후 install.sh 실행
  const isolatedEnv = buildTtsIsolatedEnv(homeDir, ttsDir, baseEnv);
  const installArgs = [
    path.join(ttsDir, "install.sh"),
    ...(options.ttsSkipVenv ? ["--skip-venv"] : []),
  ];
  const installRes = spawn("bash", installArgs, {
    env: isolatedEnv,
    encoding: "utf8",
    timeout: 300000,
  });
  if (installRes.error || installRes.status !== 0) {
    return fail(`orca-chat-tts install.sh 실행 실패: ${formatSpawnError(installRes)}`, {
      ttsDir,
      ttsRepoUrl,
      originUrl,
      repoAction,
    });
  }

  // 단계 3: 봇별 음성·화자 호칭 활성화 및 설정 검증
  const orcaTtsBin = path.join(homeDir, ".local/bin/orca-tts");
  const bvRes = spawn(orcaTtsBin, ["bot-voices", "on"], {
    env: isolatedEnv,
    encoding: "utf8",
    timeout: 30000,
  });
  if (bvRes.error || bvRes.status !== 0) {
    return fail(`orca-tts bot-voices on 실행 실패: ${formatSpawnError(bvRes)}`, {
      ttsDir,
      ttsRepoUrl,
      originUrl,
      repoAction,
    });
  }

  const configPath = ttsPaths.configPath;
  const cfgSummary = readTtsConfigSummary(configPath);
  if (cfgSummary.parseError) {
    return fail(`orca-chat-tts 설정 파일 파싱 실패(${configPath}): ${cfgSummary.parseError}`, {
      ttsDir,
      ttsRepoUrl,
      originUrl,
      repoAction,
    });
  }
  if (!cfgSummary.botVoicesEnabled) {
    return fail(
      `botVoices 활성화 확인 실패: ${configPath}에서 botVoices.enabled === true를 확인하지 못했습니다.`,
      {
        ttsDir,
        ttsRepoUrl,
        originUrl,
        repoAction,
        botVoicesEnabled: false,
        announceMode: cfgSummary.announceMode,
      }
    );
  }

  // 단계 4: 사후 진단 및 오디오 재생기 힌트 확인
  const doctorRes = spawn(orcaTtsBin, ["doctor", "--json"], {
    env: isolatedEnv,
    encoding: "utf8",
    timeout: 30000,
  });
  let doctorOk = false;
  let doctorReportsMissingFfplay = false;
  const doctorStdout = typeof doctorRes?.stdout === "string" ? doctorRes.stdout.trim() : "";

  if (!doctorRes.error && doctorStdout) {
    try {
      const parsedDoctor = JSON.parse(doctorStdout);
      if (isPlainObject(parsedDoctor)) {
        doctorOk =
          typeof parsedDoctor.ok === "boolean" ? parsedDoctor.ok : doctorRes.status === 0;
        if (Array.isArray(parsedDoctor.checks)) {
          for (const chk of parsedDoctor.checks) {
            if (!isPlainObject(chk)) continue;
            const st = String(chk.status || "").toUpperCase();
            const nm = String(chk.name || "unknown");
            const dt = String(chk.detail || "");
            if (st === "WARN" || st === "FAIL") {
              warnings.push(`[orca-tts doctor:${st}] ${nm}: ${dt}`);
            }
            if (nm === "audio_bins" && st !== "OK" && dt.includes("ffplay")) {
              doctorReportsMissingFfplay = true;
            }
          }
        }
      } else {
        warnings.push("orca-tts doctor --json 출력 형식이 JSON 객체가 아닙니다.");
      }
    } catch {
      warnings.push("orca-tts doctor --json 출력 파싱에 실패했습니다.");
    }
  } else {
    warnings.push(`orca-tts doctor --json 실행 실패: ${formatSpawnError(doctorRes)}`);
  }

  // ffplay는 '--version'에서 exit 1을 반환하므로 반드시 단일 대시 '-version'으로 확인한다.
  const checkCmd =
    options.checkCmdImpl ||
    ((cmd, args) => {
      const r = spawn(cmd, args, { env: isolatedEnv, encoding: "utf8", timeout: 5000 });
      return !r.error && r.status === 0;
    });
  const ffplayOk = !doctorReportsMissingFfplay && Boolean(checkCmd("ffplay", ["-version"]));
  const missingAudioHint = ffplayOk ? null : MISSING_FFPLAY_HINT;

  return {
    ok: true,
    platform: effectivePlatform,
    ttsDir,
    ttsRepoUrl,
    originUrl,
    configPath,
    repoAction,
    botVoicesEnabled: cfgSummary.botVoicesEnabled,
    announceMode: cfgSummary.announceMode,
    doctorOk,
    missingAudioHint,
    warnings,
    error: null,
  };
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
 *   withTts?: boolean,
 *   ttsRepoUrl?: string,
 *   ttsDir?: string,
 *   ttsSkipVenv?: boolean,
 *   platform?: string,
 *   env?: NodeJS.ProcessEnv,
 *   spawnImpl?: typeof spawnSync,
 *   checkCmdImpl?: (cmd: string, args: string[]) => boolean,
 * }} [options]
 */
export function installSystem(options = {}) {
  const baseEnv = options.env || process.env;
  const homeDir = path.resolve(
    options.homeDir || readNonEmptyEnv(baseEnv, "GON_ORCA_BOTS_HOME") || os.homedir()
  );
  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const applySouls = Boolean(options.applySouls);
  const offerBots = Boolean(options.offerBots);
  const orcaBin = options.orcaBin || readNonEmptyEnv(baseEnv, "ORCA_CLI_COMMAND") || "orca";
  const withTts = Boolean(options.withTts);

  const srcDir = path.join(repoRoot, "src");
  const profilesSrcDir = path.join(repoRoot, "profiles");
  const templatesDir = path.join(repoRoot, "templates");

  const optRoot = path.join(homeDir, ".local/opt");
  const runtimeDir = path.join(optRoot, "gon-stock03-bot");
  const neutralLink = path.join(optRoot, "gon-orca-bots");
  const arbiterOptDir = path.join(optRoot, "decision-arbiter");
  const globalSkillDir = path.join(homeDir, ".agents/skills/gon-orca-bots");
  const claudeSkillsDir = path.join(homeDir, ".claude/skills");
  const claudeSkillLink = path.join(claudeSkillsDir, "gon-orca-bots");

  // 0. 원자성 사전 검증(Pre-flight): 단 1건의 디렉터리 생성·복사도 수행하기 전에
  //    모든 필수 모듈·SSOT 데이터 파일·프로파일·템플릿 원본, 배포 대상 심링크, 및 중립/스킬 링크 경로 충돌을 전수 검증한다.
  const assertNotSymlinkIfExists = (targetPath, label) => {
    try {
      const st = lstatSync(targetPath);
      if (st.isSymbolicLink()) {
        const err = new Error(`보안 차단: ${label} 경로가 심볼릭 링크입니다: ${targetPath}`);
        err.code = "SYMLINK_FORBIDDEN";
        throw err;
      }
    } catch (err) {
      if (err && typeof err === "object" && err.code !== "ENOENT") {
        throw err;
      }
    }
  };

  const assertSafeSymlinkTarget = (linkPath, label) => {
    try {
      const st = lstatSync(linkPath);
      if (!st.isSymbolicLink()) {
        const err = new Error(
          `심볼릭 링크 생성 거부: ${label}(${linkPath}) 경로에 이미 일반 파일/디렉터리가 존재합니다.`
        );
        err.code = "SYMLINK_TARGET_CONFLICT";
        throw err;
      }
    } catch (err) {
      if (err && typeof err === "object" && err.code !== "ENOENT") {
        throw err;
      }
    }
  };

  const assertRegularSourceFile = (sourcePath, label) => {
    const st = lstatSync(sourcePath);
    if (st.isSymbolicLink()) {
      const err = new Error(`보안 차단: ${label} 원본 경로가 심볼릭 링크입니다: ${sourcePath}`);
      err.code = "SYMLINK_FORBIDDEN";
      throw err;
    }
    if (!st.isFile()) {
      const err = new Error(`${label} 원본이 정규 파일이 아닙니다: ${sourcePath}`);
      err.code = "NOT_A_FILE";
      throw err;
    }
  };

  // 필수 런타임 모듈 목록(상호 import 코어 모듈 포함) 원본 존재·정규 파일 사전 검증
  for (const file of REQUIRED_RUNTIME_MODULES) {
    assertRegularSourceFile(path.join(srcDir, file), `필수 런타임 모듈(${file})`);
    assertNotSymlinkIfExists(path.join(runtimeDir, file), `배포 대상 필수 모듈(${file})`);
  }

  const srcModules = readdirSync(srcDir)
    .filter((f) => f.endsWith(".mjs"))
    .sort();
  for (const file of srcModules) {
    assertRegularSourceFile(path.join(srcDir, file), `런타임 모듈(${file})`);
    assertNotSymlinkIfExists(path.join(runtimeDir, file), `배포 대상 모듈(${file})`);
  }

  for (const file of ARBITER_RUNTIME_MODULES) {
    assertRegularSourceFile(path.join(srcDir, file), `decision-arbiter 모듈(${file})`);
    assertNotSymlinkIfExists(path.join(arbiterOptDir, file), `decision-arbiter 배포 대상(${file})`);
  }

  /** @type {Array<{ file: string, buffer: Buffer }>} */
  const validatedDataFiles = [];
  for (const file of RUNTIME_DATA_FILES) {
    const srcPath = path.join(srcDir, file);
    const { buffer } = readAndValidateRuntimeDataFile(srcPath, file);
    assertNotSymlinkIfExists(path.join(runtimeDir, file), `배포 대상 데이터(${file})`);
    validatedDataFiles.push({ file, buffer });
  }

  const profileFiles = readdirSync(profilesSrcDir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  for (const file of profileFiles) {
    assertRegularSourceFile(path.join(profilesSrcDir, file), `프로파일(${file})`);
    assertNotSymlinkIfExists(path.join(runtimeDir, "profiles", file), `배포 대상 프로파일(${file})`);
  }

  // 전 봇 SOUL 템플릿 13종 정규 파일(O_NOFOLLOW) + 원본/치환본 <= MAX_SOUL_BYTES(4096B) 원자적 사전 검증
  /** @type {Map<string, { rawText: string, rawBytes: number, renderedText: string, renderedBytes: number }>} */
  const validatedSouls = new Map();
  for (const tplFile of MANAGED_SOUL_TEMPLATES) {
    const tplPath = path.join(templatesDir, tplFile);
    validatedSouls.set(tplFile, readAndValidateSoulTemplate(tplPath, tplFile, homeDir));
  }

  // 저장소 templates/*.SOUL.md 내 추가 파일이 있는 경우에도 예산 게이트를 동일 적용
  if (existsSync(templatesDir)) {
    for (const extraTpl of readdirSync(templatesDir).filter((f) => f.endsWith(".SOUL.md")).sort()) {
      if (validatedSouls.has(extraTpl)) continue;
      validatedSouls.set(
        extraTpl,
        readAndValidateSoulTemplate(path.join(templatesDir, extraTpl), extraTpl, homeDir)
      );
    }
  }

  const globalSkillTplPath = path.join(templatesDir, "gon-orca-bots.SKILL.md");
  assertRegularSourceFile(globalSkillTplPath, "전역 스킬 템플릿");
  for (const spec of [...STANDARD_CORE_BOTS, ...OPTIONAL_SPECIALIST_BOTS]) {
    for (const sk of spec.skills || []) {
      assertRegularSourceFile(path.join(templatesDir, sk.template), `봇 스킬 템플릿(${sk.template})`);
    }
  }
  const arbiterSoulTpl = validatedSouls.get("decision-arbiter.SOUL.md").renderedText;
  const renderedGlobalSkill = renderTemplateForHome(readFileSync(globalSkillTplPath, "utf8"), homeDir);
  const globalSkillPath = path.join(globalSkillDir, "SKILL.md");
  assertNotSymlinkIfExists(path.join(arbiterOptDir, "SOUL.template.md"), "decision-arbiter SOUL 대상");
  assertNotSymlinkIfExists(globalSkillPath, "전역 스킬 대상");
  assertNotSymlinkIfExists(runtimeDir, "런타임 디렉터리");
  assertNotSymlinkIfExists(path.join(runtimeDir, "profiles"), "런타임 프로파일 디렉터리");
  assertNotSymlinkIfExists(arbiterOptDir, "decision-arbiter 디렉터리");
  assertNotSymlinkIfExists(globalSkillDir, "전역 스킬 디렉터리");
  assertSafeSymlinkTarget(neutralLink, "중립 런타임 심볼릭 링크");
  assertSafeSymlinkTarget(claudeSkillLink, "Claude 전역 스킬 심볼릭 링크");

  const botMap = discoverOrcaBots(homeDir);
  for (const spec of [...STANDARD_CORE_BOTS, ...OPTIONAL_SPECIALIST_BOTS]) {
    const found = findBotBySpec(botMap, spec);
    if (!found || !spec.soulTemplate) continue;
    const soulDest = path.join(found.dirPath, "SOUL.md");
    if (applySouls || !existsSync(soulDest)) {
      assertNotSymlinkIfExists(soulDest, `봇 SOUL 대상(${spec.name})`);
    }
  }

  // 1. 사전 검증 전수 통과 후 디렉터리 생성 및 실행 모듈·SSOT 데이터·프로파일 배포
  mkdirSync(path.join(runtimeDir, "profiles"), { recursive: true });
  mkdirSync(arbiterOptDir, { recursive: true });
  mkdirSync(globalSkillDir, { recursive: true });

  for (const file of srcModules) {
    const dest = path.join(runtimeDir, file);
    copyFileSync(path.join(srcDir, file), dest);
    chmodSync(dest, 0o755);
  }

  const deployedDataFiles = [];
  for (const { file, buffer } of validatedDataFiles) {
    const dest = path.join(runtimeDir, file);
    writeFileSync(dest, buffer);
    chmodSync(dest, 0o644);
    deployedDataFiles.push(file);
  }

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
  writeFileSync(path.join(arbiterOptDir, "SOUL.template.md"), arbiterSoulTpl, "utf8");

  // 3. 전역 스킬 (~/.agents/skills/gon-orca-bots/SKILL.md) 동적 치환 배포
  writeFileSync(globalSkillPath, renderedGlobalSkill, "utf8");

  // 3b. Claude Code 전역 스킬 상대 심볼릭 링크 (~/.claude/skills/gon-orca-bots -> ../../.agents/skills/gon-orca-bots)
  mkdirSync(claudeSkillsDir, { recursive: true });
  ensureSafeSymlink("../../.agents/skills/gon-orca-bots", claudeSkillLink);

  // 4. 생성된 Orca 봇 탐색 및 스킬·원장·SOUL.md 반영
  const configuredBots = [];
  const missingBots = [];
  const offeredBots = [];

  for (const spec of STANDARD_CORE_BOTS) {
    const found = findBotBySpec(botMap, spec);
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
        const renderedSoul = validatedSouls.get(spec.soulTemplate).renderedText;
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

  // 4b. 탐지된 전문·정기 봇 5종(twin-steward · security-warden · 해결사/web-operator · gon-stock03-ops · gon-stock03-analyst)의 SOUL.md 선택 동기화 (미존재 시 missingBots에 추가하지 않음)
  for (const spec of OPTIONAL_SPECIALIST_BOTS) {
    const found = findBotBySpec(botMap, spec);
    if (!found) continue;
    let soulUpdated = false;
    if (spec.soulTemplate) {
      const soulDest = path.join(found.dirPath, "SOUL.md");
      if (applySouls || !existsSync(soulDest)) {
        const renderedSoul = validatedSouls.get(spec.soulTemplate).renderedText;
        writeFileSync(soulDest, renderedSoul, "utf8");
        soulUpdated = true;
      }
    }
    configuredBots.push({
      name: spec.name,
      dirName: found.dirName,
      soulUpdated,
      installedSkills: [],
    });
  }

  const ttsResult = withTts
    ? installOrcaChatTts({
        homeDir,
        ttsRepoUrl: options.ttsRepoUrl,
        ttsDir: options.ttsDir,
        ttsSkipVenv: Boolean(options.ttsSkipVenv),
        platform: options.platform,
        env: baseEnv,
        spawnImpl: options.spawnImpl,
        checkCmdImpl: options.checkCmdImpl,
      })
    : null;

  return {
    ok: ttsResult ? Boolean(ttsResult.ok) : true,
    homeDir,
    repoRoot,
    runtimeDir,
    neutralLink,
    arbiterOptDir,
    globalSkillPath,
    claudeSkillLink,
    deployedModulesCount: srcModules.length,
    deployedDataFilesCount: deployedDataFiles.length,
    deployedProfilesCount: profileFiles.length,
    configuredBots,
    missingBots,
    offeredBots,
    tts: ttsResult,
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
 * `orca-chat-tts` 연동 상태(CLI·훅·GEMINI 마커·botVoices·도구)를 읽기 전용으로 진단한다.
 * @param {string} homeDir
 * @param {{
 *   platform?: string,
 *   env?: NodeJS.ProcessEnv,
 *   checkCmdImpl?: (cmd: string, args: string[]) => boolean,
 * }} [options]
 */
function inspectTtsDoctor(homeDir, options = {}) {
  const baseEnv = options.env || process.env;
  const effectivePlatform = options.platform || process.platform;
  const checkCmd = options.checkCmdImpl || ((cmd, args) => checkCommandAvailable(cmd, args));
  const ttsPaths = resolveTtsPathsForHome(homeDir, baseEnv);

  const cliPath = path.join(homeDir, ".local/bin/orca-tts");
  const hookPath = path.join(homeDir, ".gemini/config/hooks/chat-tts.py");
  const hooksJsonPath = path.join(homeDir, ".gemini/config/hooks.json");
  const geminiMdPath = path.join(homeDir, ".gemini/GEMINI.md");
  const configPath = ttsPaths.configPath;

  const cliExists = isExistingFile(cliPath);
  const hookExists = isExistingFile(hookPath);
  const installed = cliExists && hookExists;

  let hookRegistered = false;
  let hooksParseError = null;
  if (isExistingFile(hooksJsonPath)) {
    try {
      const parsedHooks = JSON.parse(readFileSync(hooksJsonPath, "utf8"));
      hookRegistered = isChatTtsHookRegistered(parsedHooks);
    } catch (err) {
      hooksParseError = err instanceof Error ? err.message : String(err);
    }
  }

  let geminiRulePresent = false;
  if (isExistingFile(geminiMdPath)) {
    const gtext = readFileSync(geminiMdPath, "utf8");
    const beginIdx = gtext.indexOf(TTS_GEMINI_BEGIN_MARKER);
    const endIdx = gtext.indexOf(TTS_GEMINI_END_MARKER);
    geminiRulePresent = beginIdx !== -1 && endIdx !== -1 && beginIdx < endIdx;
  }

  const cfgSummary = readTtsConfigSummary(configPath);
  const tools = {
    python3: Boolean(checkCmd("python3", ["--version"])),
    // ffplay는 '--version'에서 exit 1을 반환하므로 반드시 '-version'으로 확인한다.
    ffplay: Boolean(checkCmd("ffplay", ["-version"])),
  };

  const ttsIssues = [];
  if (effectivePlatform !== "linux") {
    ttsIssues.push(
      `orca-chat-tts 자동 연동은 Linux 환경만 지원합니다 (현재 플랫폼: ${effectivePlatform}).`
    );
  }
  if (!cliExists) {
    ttsIssues.push(`orca-tts CLI 미설치: ${cliPath}`);
  }
  if (!hookExists) {
    ttsIssues.push(`chat-tts Stop 훅 스크립트 미설치: ${hookPath}`);
  }
  if (hooksParseError) {
    ttsIssues.push(`hooks.json 파싱 오류(${hooksJsonPath}): ${hooksParseError}`);
  } else if (!hookRegistered) {
    ttsIssues.push(`hooks.json에 chat-tts Stop 훅 미등록: ${hooksJsonPath}`);
  }
  if (!geminiRulePresent) {
    ttsIssues.push(`GEMINI.md에 orca-chat-tts 마커 블록 누락 또는 손상: ${geminiMdPath}`);
  }
  if (cfgSummary.parseError) {
    ttsIssues.push(`orca-chat-tts 설정 파일 파싱 오류(${configPath}): ${cfgSummary.parseError}`);
  } else if (!cfgSummary.botVoicesEnabled) {
    ttsIssues.push(
      `orca-chat-tts botVoices.enabled 비활성(${configPath}): 'orca-tts bot-voices on' 실행 필요`
    );
  }
  if (!tools.python3) {
    ttsIssues.push("필수 도구 python3 미설치 또는 실행 불가");
  }
  if (!tools.ffplay) {
    ttsIssues.push(MISSING_FFPLAY_HINT);
  }

  return {
    platform: effectivePlatform,
    installed,
    cliExists,
    hookExists,
    hookRegistered,
    geminiRulePresent,
    configPath,
    botVoicesEnabled: cfgSummary.botVoicesEnabled,
    announceMode: cfgSummary.announceMode,
    tools,
    issues: ttsIssues,
  };
}

/**
 * 현재 시스템의 `gon-orca-bots` 설치 정합성 및 준비 상태를 읽기 전용으로 진단한다.
 *
 * @param {{
 *   homeDir?: string,
 *   repoRoot?: string,
 *   withTts?: boolean,
 *   platform?: string,
 *   env?: NodeJS.ProcessEnv,
 *   checkCmdImpl?: (cmd: string, args: string[]) => boolean,
 * }} [options]
 */
export function runDoctor(options = {}) {
  const baseEnv = options.env || process.env;
  const homeDir = path.resolve(
    options.homeDir || readNonEmptyEnv(baseEnv, "GON_ORCA_BOTS_HOME") || os.homedir()
  );
  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const withTts = Boolean(options.withTts);
  const srcDir = path.join(repoRoot, "src");

  const nodeMajor = Number(process.versions.node.split(".")[0]);
  const runtimeDir = path.join(homeDir, ".local/opt/gon-stock03-bot");
  const neutralLink = path.join(homeDir, ".local/opt/gon-orca-bots");
  const arbiterOptDir = path.join(homeDir, ".local/opt/decision-arbiter");
  const globalSkillDir = path.join(homeDir, ".agents/skills/gon-orca-bots");
  const globalSkillPath = path.join(globalSkillDir, "SKILL.md");
  const claudeSkillLink = path.join(homeDir, ".claude/skills/gon-orca-bots");
  const claudeSkillPath = path.join(claudeSkillLink, "SKILL.md");
  const jevPath = readNonEmptyEnv(baseEnv, "JEV_BIN") || path.join(homeDir, ".local/bin/jev");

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

  // 2. 배포 모듈(.mjs) 및 SSOT 데이터 파일(model-policy.json) 해시 일치 점검
  const missingRequiredModules = [];
  for (const file of REQUIRED_RUNTIME_MODULES) {
    const srcPath = path.join(srcDir, file);
    try {
      const st = lstatSync(srcPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        missingRequiredModules.push(file);
      }
    } catch {
      missingRequiredModules.push(file);
    }
  }
  if (missingRequiredModules.length > 0) {
    issues.push(`필수 원본 런타임 모듈 누락/비정규(${missingRequiredModules.length}종): ${missingRequiredModules.join(", ")}`);
  }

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

  const missingSourceDataFiles = [];
  const invalidSourceDataFiles = [];
  const mismatchedDataFiles = [];
  const symlinkDataFiles = [];
  for (const file of RUNTIME_DATA_FILES) {
    const srcPath = path.join(srcDir, file);
    let srcValidated = null;
    try {
      srcValidated = readAndValidateRuntimeDataFile(srcPath, file);
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? String(err.code) : "UNKNOWN";
      if (code === "ENOENT") {
        missingSourceDataFiles.push(file);
      } else {
        invalidSourceDataFiles.push(`${file}(${code})`);
      }
    }

    const deployed = path.join(runtimeDir, file);
    try {
      const depValidated = readAndValidateRuntimeDataFile(deployed, file);
      if (srcValidated && srcValidated.sha256 !== depValidated.sha256) {
        mismatchedDataFiles.push(file);
      }
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? String(err.code) : "UNKNOWN";
      if (code === "SYMLINK_FORBIDDEN") {
        symlinkDataFiles.push(file);
      }
      mismatchedDataFiles.push(file);
    }
  }
  if (missingSourceDataFiles.length > 0) {
    issues.push(
      `필수 정책 SSOT 원본 데이터 파일 누락(${missingSourceDataFiles.length}종): ${missingSourceDataFiles.join(", ")}`
    );
  }
  if (invalidSourceDataFiles.length > 0) {
    issues.push(
      `필수 정책 SSOT 원본 데이터 파일 손상/심링크(${invalidSourceDataFiles.length}종): ${invalidSourceDataFiles.join(", ")}`
    );
  }
  if (symlinkDataFiles.length > 0) {
    issues.push(
      `런타임 정책 SSOT 데이터 심볼릭 링크 차단(${symlinkDataFiles.length}종): ${symlinkDataFiles.join(", ")}`
    );
  }
  if (mismatchedDataFiles.length > 0) {
    issues.push(`런타임 정책 SSOT 데이터 미설치/구버전(${mismatchedDataFiles.length}종): ${mismatchedDataFiles.join(", ")}`);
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
  } else {
    const skillText = readFileSync(globalSkillPath, "utf8");
    if (skillText.includes("{{HOME}}")) {
      issues.push(`전역 스킬 내 미치환 '{{HOME}}' 플레이스홀더 발견: ${globalSkillPath}`);
    }
    if (homeDir !== "/home/gon" && skillText.includes("/home/gon/")) {
      issues.push(`전역 스킬 내 미치환 '/home/gon/' 경로 발견: ${globalSkillPath}`);
    }
  }

  // 4a. 전 봇 SOUL 템플릿 13종 존재·정규 파일(O_NOFOLLOW)·4096B 예산 게이트 점검
  const templatesDir = path.join(repoRoot, "templates");
  const missingSoulTemplates = [];
  const invalidSoulTemplates = [];
  const oversizedSoulTemplates = [];
  const checkedSoulNames = new Set(MANAGED_SOUL_TEMPLATES);
  if (existsSync(templatesDir)) {
    for (const extra of readdirSync(templatesDir).filter((f) => f.endsWith(".SOUL.md")).sort()) {
      checkedSoulNames.add(extra);
    }
  }
  for (const tplFile of checkedSoulNames) {
    const tplPath = path.join(templatesDir, tplFile);
    try {
      readAndValidateSoulTemplate(tplPath, tplFile, homeDir);
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? String(err.code) : "UNKNOWN";
      if (code === "ENOENT") {
        missingSoulTemplates.push(tplFile);
      } else if (code === "SOUL_BUDGET_EXCEEDED") {
        oversizedSoulTemplates.push({
          template: tplFile,
          rawBytes: err.rawBytes ?? null,
          renderedBytes: err.renderedBytes ?? null,
          maxBytes: MAX_SOUL_BYTES,
        });
      } else {
        invalidSoulTemplates.push(`${tplFile}(${code})`);
      }
    }
  }
  if (missingSoulTemplates.length > 0) {
    issues.push(
      `필수 SOUL 템플릿 누락(${missingSoulTemplates.length}종): ${missingSoulTemplates.join(", ")}`
    );
  }
  if (invalidSoulTemplates.length > 0) {
    issues.push(
      `SOUL 템플릿 심볼릭 링크/비정규 파일 차단(${invalidSoulTemplates.length}종): ${invalidSoulTemplates.join(", ")}`
    );
  }
  if (oversizedSoulTemplates.length > 0) {
    issues.push(
      `SOUL 템플릿 ${MAX_SOUL_BYTES}B 예산 초과(SOUL_BUDGET_EXCEEDED, ${oversizedSoulTemplates.length}종): ${oversizedSoulTemplates
        .map((x) => `${x.template}(원본 ${x.rawBytes}B/치환 ${x.renderedBytes}B)`)
        .join(", ")}`
    );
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

  // 5. Orca 8개 기본 봇 탐색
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

  const ttsReport = inspectTtsDoctor(homeDir, {
    platform: options.platform,
    checkCmdImpl: options.checkCmdImpl,
    env: baseEnv,
  });
  if (withTts) {
    issues.push(...ttsReport.issues);
  }

  return {
    ok: issues.length === 0,
    homeDir,
    nodeVersion: process.versions.node,
    tools: {
      git: checkCommandAvailable("git"),
      gh: checkCommandAvailable("gh"),
      orca: checkCommandAvailable(readNonEmptyEnv(baseEnv, "ORCA_CLI_COMMAND") || "orca"),
      jevOptional: existsSync(jevPath),
    },
    symlinkOk,
    claudeSkillSymlinkOk,
    deployedModulesCount: srcModules.length - mismatchedModules.length,
    expectedModulesCount: srcModules.length,
    missingSourceDataFiles,
    mismatchedDataFiles,
    maxSoulBytes: MAX_SOUL_BYTES,
    missingSoulTemplates,
    invalidSoulTemplates,
    oversizedSoulTemplates,
    presentCoreBots,
    missingCoreBots,
    tts: ttsReport,
    issues,
  };
}

/**
 * CLI 인자를 엄격하게 파싱해 옵션 객체를 반환한다.
 * 값 옵션 누락, `--` 시작 값, `--tts-repo` 옵션 인젝션, 미지원 옵션을 즉시 거부한다.
 * @param {string[]} [argv]
 */
export function parseCliArgs(argv = []) {
  const parsed = {
    help: false,
    checkOnly: false,
    applySouls: false,
    offerBots: false,
    compact: false,
    withTts: false,
    ttsSkipVenv: false,
    homeDir: undefined,
    ttsDir: undefined,
    ttsRepoUrl: undefined,
  };

  const readOptionValue = (flag, inlineValue, idx) => {
    let value;
    let nextIdx = idx;
    if (inlineValue !== undefined) {
      value = inlineValue;
    } else {
      if (idx + 1 >= argv.length) {
        throw new Error(`${flag} 옵션 뒤에 값을 지정해야 합니다.`);
      }
      value = argv[idx + 1];
      nextIdx = idx + 1;
    }
    const trimmed = typeof value === "string" ? value.trim() : "";
    if (!trimmed || /[\x00-\x1f\x7f]/.test(value)) {
      throw new Error(`${flag} 옵션 값이 비어 있거나 제어 문자를 포함하고 있습니다.`);
    }
    if (trimmed.startsWith("--")) {
      throw new Error(`${flag} 옵션 값이 누락되었습니다(다음 옵션 '${trimmed}'가 값 위치에 전달됨).`);
    }
    return { value: trimmed, nextIdx };
  };

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      parsed.help = true;
      continue;
    }
    if (token === "--check" || token === "--doctor") {
      parsed.checkOnly = true;
      continue;
    }
    if (token === "--apply-souls") {
      parsed.applySouls = true;
      continue;
    }
    if (token === "--offer-bots") {
      parsed.offerBots = true;
      continue;
    }
    if (token === "--compact") {
      parsed.compact = true;
      continue;
    }
    if (token === "--with-tts") {
      parsed.withTts = true;
      continue;
    }
    if (token === "--tts-skip-venv") {
      parsed.ttsSkipVenv = true;
      continue;
    }
    if (token === "--home" || token.startsWith("--home=")) {
      const inline = token.startsWith("--home=") ? token.slice("--home=".length) : undefined;
      const res = readOptionValue("--home", inline, i);
      parsed.homeDir = res.value;
      i = res.nextIdx;
      continue;
    }
    if (token === "--tts-dir" || token.startsWith("--tts-dir=")) {
      const inline = token.startsWith("--tts-dir=") ? token.slice("--tts-dir=".length) : undefined;
      const res = readOptionValue("--tts-dir", inline, i);
      parsed.ttsDir = res.value;
      i = res.nextIdx;
      continue;
    }
    if (token === "--tts-repo" || token.startsWith("--tts-repo=")) {
      const inline = token.startsWith("--tts-repo=") ? token.slice("--tts-repo=".length) : undefined;
      const res = readOptionValue("--tts-repo", inline, i);
      const urlCheck = validateTtsRepoUrl(res.value);
      if (!urlCheck.ok) {
        throw new Error(`--tts-repo 값이 올바르지 않습니다: ${urlCheck.error}`);
      }
      parsed.ttsRepoUrl = urlCheck.value;
      i = res.nextIdx;
      continue;
    }
    throw new Error(`알 수 없는 옵션입니다: ${token}`);
  }

  return parsed;
}

/**
 * CLI 인자를 파싱하여 설치 또는 진단을 수행한다.
 * @param {string[]} argv
 */
export function main(argv = process.argv.slice(2)) {
  const opts = parseCliArgs(argv);

  if (opts.help) {
    console.log(
      [
        "사용법: node ./scripts/install.mjs [옵션]",
        "",
        "옵션:",
        "  (기본)               ~/.local/opt/{gon-orca-bots,decision-arbiter}, 전역 스킬, 기존 봇 전용 스킬/원장 설치",
        "  --apply-souls        탐지된 표준·전문 봇 13종(생성봇·dev-*·decision-arbiter·orca-optimizer·model-advisor·twin-steward·security-warden·해결사·gon-stock03-ops/analyst)에 <=4096B 표준 SOUL.md 덮어쓰기 반영",
        "  --offer-bots         미생성 표준 봇에 대해 'orca bot create --offer' 카드 일괄 발행",
        "  --with-tts           [Linux 전용] orca-chat-tts 자동 클론·설치 및 봇별 음성·화자 호칭(bot-voices on) 연동",
        "  --tts-repo <URL|경로> --with-tts에 사용할 orca-chat-tts Git 저장소 URL 또는 로컬 경로 지정",
        "  --tts-dir <경로>     orca-chat-tts 소스 체크아웃 경로 지정 (기본값: $HOME/dev/orca-chat-tts)",
        "  --tts-skip-venv      orca-chat-tts install.sh 실행 시 --skip-venv 전달",
        "  --check              파일 변경 없이 현재 시스템 설치·동기화 상태 읽기 전용 진단 (--with-tts 병용 시 TTS 항목까지 실패 판정)",
        "  --home <경로>        설치/진단 대상 홈 디렉터리 지정 (기본값: $HOME)",
        "  --compact            한 줄 JSON 출력",
      ].join("\n")
    );
    return;
  }

  if (opts.checkOnly) {
    const report = runDoctor({ homeDir: opts.homeDir, withTts: opts.withTts });
    console.log(JSON.stringify(report, null, opts.compact ? 0 : 2));
    if (!report.ok) {
      process.exitCode = 1;
    }
    return;
  }

  const result = installSystem({
    homeDir: opts.homeDir,
    applySouls: opts.applySouls,
    offerBots: opts.offerBots,
    withTts: opts.withTts,
    ttsRepoUrl: opts.ttsRepoUrl,
    ttsDir: opts.ttsDir,
    ttsSkipVenv: opts.ttsSkipVenv,
  });
  console.log(JSON.stringify(result, null, opts.compact ? 0 : 2));
  if (!result.ok) {
    process.exitCode = 1;
  }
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
