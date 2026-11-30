#!/usr/bin/env node
/**
 * 다중 봇 생태계 결정론적 토큰·캐시·컨텍스트 위생 감사기 (0 LLM Tokens).
 *
 * 설계 원칙 (이종 모델 가문 교차 검증 반영):
 * 1. Antigravity (주력 — Google Gemini 4 · Anthropic Claude 5.5): `transcript.jsonl` 단일 소스만 집계(`transcript_full.jsonl` 이중 합산 금지, 헤더 귀속 확인에만 보조 참조)하며
 *    `step_index` 중복을 제거한 뒤 비캐시 `input_tokens`와 `cache_read_tokens`, `output_tokens`를 분리 합산한다.
 * 2. Codex (과거 히스토리 로그 하위 호환): 세션별 마지막 유효 `token_count.info.total_token_usage` 스냅샷만 채택해 중간 턴 중복 합산을 차단한다.
 *    `cached_input_tokens`는 `input_tokens`의 부분집합으로 처리하고 `reasoning_output_tokens`를 `output_tokens`에 이중 가산하지 않는다.
 * 3. 실효 토큰(`effectiveTokens`): 캐시 할인 가중치(`uncachedInput + 0.1 * cachedInput + output`)를 원시 총량과 병기해 과대평가를 방지한다.
 * 4. 보안: 전사 본문·쉘 인수·비밀값·계좌/잔고 정보는 절대 출력하지 않고 순수 통계·경보 코드만 반환한다.
 */

import {existsSync, readdirSync, readFileSync, statSync, realpathSync} from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const HOME_DIR = os.homedir();
export const DEFAULT_CODEX_DIR = path.join(HOME_DIR, ".codex/sessions");
export const DEFAULT_AGY_BRAIN_DIR = path.join(HOME_DIR, ".gemini/antigravity-cli/brain");
export const DEFAULT_BOTS_DIR = path.join(HOME_DIR, ".orca/bots");
export const DEFAULT_DECISIONS_DIR = path.join(
  DEFAULT_BOTS_DIR,
  "decision-arbiter/memory/decisions"
);

/**
 * 재귀적으로 특정 확장자/파일명 파일 목록을 수집한다.
 * @param {string} rootDir
 * @param {(fullPath: string, name: string) => boolean} predicate
 * @returns {string[]}
 */
function walkFiles(rootDir, predicate) {
  if (!existsSync(rootDir)) return [];
  /** @type {string[]} */
  const out = [];
  const stack = [rootDir];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur) continue;
    let entries;
    try {
      entries = readdirSync(cur, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      const full = path.join(cur, ent.name);
      if (ent.isDirectory()) {
        stack.push(full);
      } else if (ent.isFile() && predicate(full, ent.name)) {
        out.push(full);
      }
    }
  }
  return out;
}

/**
 * 실효 토큰(캐시 읽기 0.1 가중치)을 계산한다.
 * @param {{ uncachedInput: number, cachedInput: number, output: number }} p
 * @returns {number}
 */
export function computeEffectiveTokens({ uncachedInput, cachedInput, output }) {
  return Math.round(
    Math.max(0, uncachedInput) + 0.1 * Math.max(0, cachedInput) + Math.max(0, output)
  );
}

/**
 * Codex 세션의 cwd 및 초기 프롬프트 특성으로 역할을 분류한다.
 * @param {string} cwd
 * @param {string} headSnippet
 * @returns {string}
 */
export function classifyCodexRole(cwd, headSnippet = "") {
  const normCwd = String(cwd || "");
  if (normCwd.includes("/.orca/bots/")) {
    const botDir = normCwd.split("/.orca/bots/")[1]?.split("/")[0] || "unknown-bot";
    if (
      botDir === "decision-arbiter" &&
      (headSnippet.includes("Panelist") ||
        headSnippet.includes('"panelist"') ||
        /\b(?:astra-6\.2|sol-6\.2)\b/i.test(headSnippet))
    ) {
      return "panel:decision-arbiter-codex";
    }
    return `coordinator:${botDir}`;
  }
  if (normCwd.includes("/orca/workspaces/")) {
    const segs = normCwd.split("/orca/workspaces/")[1]?.split("/").filter(Boolean) || [];
    const projSlug = segs[0] || "unknown";
    const sub = segs[1] || "";
    if (sub.includes("review") || headSnippet.includes("독립 교차 감사")) {
      return projSlug === "gon-stock03" ? "worker:codex-review" : `worker:${projSlug}-codex-review`;
    }
    return `worker:${projSlug}-impl`;
  }
  if (normCwd.includes("/llm-projects/")) {
    const projSlug = normCwd.split("/llm-projects/")[1]?.split("/")[0] || "gon-stock03";
    return `direct:${projSlug}-repo`;
  }
  if (normCwd.includes("/dev/")) {
    const projSlug = normCwd.split("/dev/")[1]?.split("/")[0] || "dev";
    return `direct:${projSlug}-repo`;
  }
  return "other:codex";
}

/**
 * 단일 Codex JSONL 파일에서 마지막 누적 스냅샷 기준 토큰 사용량을 추출한다.
 * @param {string} filePath
 */
export function parseCodexSessionFile(filePath) {
  const raw = readFileSync(filePath, "utf8");
  const lines = raw.split("\n");
  let cwd = "";
  let model = "unknown";
  let effort = "unknown";
  let lastUsage = null;
  let tokenEvents = 0;
  let userMessages = 0;
  let firstUserText = "";

  for (const line of lines) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    const t = obj?.type;
    const pl = obj?.payload || {};
    if (t === "session_meta" && typeof pl.cwd === "string") {
      cwd = pl.cwd;
    } else if (t === "turn_context") {
      if (typeof pl.cwd === "string") cwd = pl.cwd;
      if (typeof pl.model === "string") model = pl.model;
      const eff = pl.effort || pl?.collaboration_mode?.settings?.reasoning_effort;
      if (typeof eff === "string") effort = eff;
    } else if (t === "response_item" && pl.type === "message" && pl.role === "user") {
      userMessages += 1;
      if (!firstUserText) {
        firstUserText = JSON.stringify(pl.content || "").slice(0, 600);
      }
    } else if (t === "event_msg" && pl.type === "token_count") {
      const tu = pl?.info?.total_token_usage;
      if (tu && typeof tu.input_tokens === "number") {
        lastUsage = tu;
        tokenEvents += 1;
      }
    }
  }

  if (!lastUsage) return null;

  const inputTokens = Math.max(0, Number(lastUsage.input_tokens) || 0);
  const cachedInputTokens = Math.min(
    inputTokens,
    Math.max(0, Number(lastUsage.cached_input_tokens) || 0)
  );
  const uncachedInputTokens = Math.max(0, inputTokens - cachedInputTokens);
  const outputTokens = Math.max(0, Number(lastUsage.output_tokens) || 0);
  const reasoningOutputTokens = Math.max(0, Number(lastUsage.reasoning_output_tokens) || 0);
  const rawTotalTokens = inputTokens + outputTokens;
  const effectiveTokens = computeEffectiveTokens({
    uncachedInput: uncachedInputTokens,
    cachedInput: cachedInputTokens,
    output: outputTokens,
  });

  const role = classifyCodexRole(cwd, firstUserText);
  return {
    provider: "codex",
    role,
    model,
    effort,
    turns: tokenEvents,
    userMessages,
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens,
    outputTokens,
    reasoningOutputTokens,
    rawTotalTokens,
    effectiveTokens,
  };
}

/** decision-arbiter Antigravity 패널 워커 식별자 패턴 (현행 carbon-4·neon-4·opus-5.5·sonnet-5.5 및 레거시 argon-4 포함) */
const ARBITER_PANELIST_ID_PATTERN =
  /\b(?:argon-4|carbon-4|opus-5[.-]5|sonnet-5[.-]5|neon-4|neon-xhigh)\b/i;

/**
 * Antigravity 헤더 텍스트로부터 정확한 역할을 분류한다(문자열 오탐 방지).
 * @param {string} headerText
 */
export function classifyAntigravityRole(headerText) {
  const h = String(headerText || "");
  const cwdMatch = h.match(/Command Working Directory:\s*([^\n<"'\\]+)/);
  const cwd = cwdMatch ? cwdMatch[1].trim() : "";
  const isDispatchedWorker =
    h.includes("You are a dispatched Orca worker") ||
    h.includes("You are a dispatched worker") ||
    h.includes("Your task ID is:");
  const hasPanelistCue =
    h.includes("Panelist A") ||
    h.includes("Panelist B") ||
    h.includes('"panelist"') ||
    ARBITER_PANELIST_ID_PATTERN.test(h);

  if (
    isDispatchedWorker &&
    (cwd.includes("/.orca/bots/decision-arbiter") ||
      h.includes("Panelist A") ||
      h.includes("Panelist B") ||
      (h.includes('"panelist"') && ARBITER_PANELIST_ID_PATTERN.test(h))) &&
    hasPanelistCue
  ) {
    return "panel:decision-arbiter-antigravity";
  }
  if (cwd.includes("/orca/workspaces/")) {
    const projSlug = cwd.split("/orca/workspaces/")[1]?.split("/")[0] || "gon-stock03";
    return `worker:${projSlug}-ag`;
  }
  if (cwd.includes("/.orca/bots/")) {
    const rawDir = cwd.split("/.orca/bots/")[1]?.split("/")[0] || "unknown-bot";
    const botDir = rawDir === "gon-stock03-orchestrator-2" ? "gon-stock03-orchestrator" : rawDir;
    if (isDispatchedWorker) return `worker-in-bot:${botDir}`;
    return `coordinator:${botDir}`;
  }
  if (cwd.includes("/llm-projects/")) {
    const projSlug = cwd.split("/llm-projects/")[1]?.split("/")[0] || "gon-stock03";
    return `direct:${projSlug}-repo`;
  }
  if (cwd.includes("/dev/")) {
    const projSlug = cwd.split("/dev/")[1]?.split("/")[0] || "dev";
    return `direct:${projSlug}-repo`;
  }
  // CWD가 시스템 프롬프트 외부에 있어 생략된 경우 초기 USER_INPUT의 고유 시그니처로 보조 분류
  // 범용 4봇(dev-*) 및 orca-optimizer를 주식 키워드보다 먼저 매칭해 gon-stock03을 언급한 범용 세션 오분류를 막는다.
  if (h.includes("to bot:dev-orchestrator") || h.includes("# dev-orchestrator")) {
    return "coordinator:dev-orchestrator";
  }
  if (h.includes("to bot:dev-core") || h.includes("# dev-core")) {
    return "coordinator:dev-core";
  }
  if (h.includes("to bot:dev-ui") || h.includes("# dev-ui")) {
    return "coordinator:dev-ui";
  }
  if (h.includes("to bot:dev-reviewer") || h.includes("# dev-reviewer")) {
    return "coordinator:dev-reviewer";
  }
  if (h.includes("to bot:orca-optimizer") || h.includes("# orca-optimizer")) {
    return "coordinator:orca-optimizer";
  }
  if (h.includes("krdn/gon-stock03에 새 PR이 열렸다") || h.includes("gon-stock03-reviewer")) {
    return "coordinator:gon-stock03-reviewer";
  }
  if (h.includes('to "bot:생성봇"') || h.includes("bot:생성봇")) {
    return "coordinator:bot-2";
  }
  if (h.includes("to bot:decision-arbiter") || h.includes("Track A")) {
    return "coordinator:decision-arbiter";
  }
  if (h.includes("to bot:gon-stock03-orchestrator")) {
    return "coordinator:gon-stock03-orchestrator";
  }
  if (h.includes("to bot:gon-stock03-ui") || (isDispatchedWorker && h.includes("gon-stock03"))) {
    return "worker:gon-stock03-ag";
  }
  if (h.includes("국내 정규장 개장 전 시장·공시 브리핑") || h.includes("국내 정규장 마감 후 당일 시장 요약")) {
    return "coordinator:gon-stock03-analyst";
  }
  return "other:antigravity";
}

/**
 * 단일 Antigravity brain 세션 디렉터리에서 `transcript.jsonl` 단일 소스만 읽어 집계한다.
 * @param {string} sessionDir
 */
export function parseAntigravitySessionDir(sessionDir) {
  const tfPath = path.join(sessionDir, ".system_generated/logs/transcript.jsonl");
  if (!existsSync(tfPath)) return null;

  const raw = readFileSync(tfPath, "utf8");
  const lines = raw.split("\n");
  const seenSteps = new Set();

  let uncachedInputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let turns = 0;
  let userMessages = 0;
  let model = "unknown";
  let headerSample = "";

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (i < 3) headerSample += `${line}\n`;
    if (obj?.type === "USER_INPUT") userMessages += 1;

    const stepKey =
      obj?.step_index !== undefined ? `${obj.step_index}:${obj.type || ""}` : `line:${i}`;
    const inTok = Number(obj?.input_tokens) || 0;
    const cacheTok = Number(obj?.cache_read_tokens) || 0;
    const outTok = Number(obj?.output_tokens) || 0;

    if ((inTok > 0 || cacheTok > 0 || outTok > 0) && !seenSteps.has(stepKey)) {
      seenSteps.add(stepKey);
      uncachedInputTokens += Math.max(0, inTok);
      cachedInputTokens += Math.max(0, cacheTok);
      outputTokens += Math.max(0, outTok);
      turns += 1;
      if (typeof obj.model === "string" && obj.model) model = obj.model;
    }
  }

  if (uncachedInputTokens + cachedInputTokens + outputTokens === 0) return null;

  // Command Working Directory가 truncated_fields로 잘린 경우에만 full의 첫 줄 헤더만 보조 참조(토큰 이중 합산 없음)
  if (!headerSample.includes("Command Working Directory:")) {
    const fullPath = path.join(sessionDir, ".system_generated/logs/transcript_full.jsonl");
    if (existsSync(fullPath)) {
      try {
        const fd = readFileSync(fullPath, "utf8").slice(0, 24000);
        headerSample = `${fd}\n${headerSample}`;
      } catch {
        // 무시
      }
    }
  }

  const inputTokens = uncachedInputTokens + cachedInputTokens;
  const rawTotalTokens = inputTokens + outputTokens;
  const effectiveTokens = computeEffectiveTokens({
    uncachedInput: uncachedInputTokens,
    cachedInput: cachedInputTokens,
    output: outputTokens,
  });

  return {
    provider: "antigravity",
    role: classifyAntigravityRole(headerSample),
    model,
    turns,
    userMessages,
    inputTokens,
    cachedInputTokens,
    uncachedInputTokens,
    outputTokens,
    rawTotalTokens,
    effectiveTokens,
  };
}

/**
 * 결정 원장 JSONL 행에서 정규화된 PR 식별 목록과 `advisoryOnly` 오용 여부를 검사한다.
 * @param {string} decisionsDir
 */
export function auditDecisionLedgers(decisionsDir = DEFAULT_DECISIONS_DIR) {
  const files = walkFiles(decisionsDir, (_f, name) => name.endsWith(".jsonl")).sort();
  let totalRecords = 0;
  let advisoryOnlyCount = 0;
  let advisoryWithoutPrCount = 0;
  /** @type {Map<string, number>} */
  const prShaSeen = new Map();

  for (const fp of files) {
    const lines = readFileSync(fp, "utf8").split("\n");
    for (const line of lines) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      totalRecords += 1;
      const isAdv = Boolean(rec.advisoryOnly ?? rec.advisory_only);
      if (isAdv) advisoryOnlyCount += 1;

      /** @type {Array<{ pr: number, sha: string }>} */
      const extracted = [];
      if (typeof rec.prNumber === "number") {
        extracted.push({ pr: rec.prNumber, sha: String(rec.headSha || "") });
      }
      if (Array.isArray(rec.prs)) {
        for (const p of rec.prs) {
          if (p && typeof p.prNumber === "number") {
            extracted.push({ pr: p.prNumber, sha: String(p.headSha || "") });
          }
        }
      }
      if (Array.isArray(rec.prNumbers)) {
        for (const n of rec.prNumbers) {
          if (typeof n === "number") extracted.push({ pr: n, sha: "" });
        }
      }
      const textHint = `${rec.caseId || ""} ${rec.case_id || ""} ${rec.subject || ""} ${rec.prRef || ""}`;
      const hasPrTextHint = /(?:#\d+|\bpr[_-\s#]*\d+)/i.test(textHint) && !/item\d+-stage/i.test(String(rec.caseId || ""));

      if (isAdv && extracted.length === 0 && !hasPrTextHint) {
        advisoryWithoutPrCount += 1;
      }

      const rawProj = String(
        rec.canonicalRepoKey || rec.project || rec.repo || rec.repoNamespace || ""
      )
        .trim()
        .toLowerCase()
        .replace(/^github:/, "")
        .replace(/\.git$/, "");
      const projAliases = {
        "gon-stock03": "krdn/gon-stock03",
        "krdn/gon-stock03": "krdn/gon-stock03",
        "gon-orca-bots": "krdn/gon-orca-bots",
        "krdn/gon-orca-bots": "krdn/gon-orca-bots",
        "orca-chat-tts": "krdn/orca-chat-tts",
        "krdn/orca-chat-tts": "krdn/orca-chat-tts",
      };
      const projKey = rawProj ? projAliases[rawProj] || rawProj : "";
      const scopeBucket = projKey || "unscoped";

      /** @type {Set<string>} */
      const rowPrShaKeys = new Set();
      for (const item of extracted) {
        if (item.pr && item.sha) {
          rowPrShaKeys.add(`${scopeBucket}#${item.pr}@${item.sha.slice(0, 12)}`);
        }
      }
      for (const internalKey of rowPrShaKeys) {
        prShaSeen.set(internalKey, (prShaSeen.get(internalKey) || 0) + 1);
      }
    }
  }

  const duplicatePrShaKeys = [...prShaSeen.entries()]
    .filter(([, count]) => count > 1)
    .map(([internalKey, count]) => {
      const hashIdx = internalKey.indexOf("#");
      const scope = hashIdx !== -1 ? internalKey.slice(0, hashIdx) : "unscoped";
      const prSha = hashIdx !== -1 ? internalKey.slice(hashIdx + 1) : internalKey;
      const project = scope === "unscoped" ? null : scope;
      const displayKey =
        !project || project === "krdn/gon-stock03" ? prSha : `${project}#${prSha}`;
      return { key: displayKey, project, count };
    });

  return {
    totalRecords,
    advisoryOnlyCount,
    advisoryWithoutPrCount,
    duplicatePrShaCount: duplicatePrShaKeys.length,
    duplicatePrShaKeys,
  };
}

/**
 * 봇 디렉터리의 MEMORY.md 및 SOUL.md 크기를 점검한다.
 * @param {string} botsDir
 * @param {number} [memoryWarnBytes]
 */
export function auditBotPromptSizes(botsDir = DEFAULT_BOTS_DIR, memoryWarnBytes = 3000) {
  if (!existsSync(botsDir)) return { bots: [], memoryWarnings: [] };
  const entries = readdirSync(botsDir, { withFileTypes: true });
  const bots = [];
  const memoryWarnings = [];

  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const dirPath = path.join(botsDir, ent.name);
    const bjPath = path.join(dirPath, "bot.json");
    if (!existsSync(bjPath)) continue;
    let botName = ent.name;
    try {
      const bj = JSON.parse(readFileSync(bjPath, "utf8"));
      if (bj?.name) botName = bj.name;
    } catch {
      // 무시
    }
    const soulBytes = existsSync(path.join(dirPath, "SOUL.md"))
      ? statSync(path.join(dirPath, "SOUL.md")).size
      : 0;
    const memoryBytes = existsSync(path.join(dirPath, "MEMORY.md"))
      ? statSync(path.join(dirPath, "MEMORY.md")).size
      : 0;
    const item = { dir: ent.name, botName, soulBytes, memoryBytes };
    bots.push(item);
    if (memoryBytes > memoryWarnBytes) {
      memoryWarnings.push({
        dir: ent.name,
        botName,
        memoryBytes,
        limitBytes: memoryWarnBytes,
      });
    }
  }
  bots.sort((a, b) => b.memoryBytes + b.soulBytes - (a.memoryBytes + a.soulBytes));
  return { bots, memoryWarnings };
}

/**
 * 전체 토큰 및 컨텍스트 위생 감사를 실행한다.
 * @param {{
 *   days?: number,
 *   codexDir?: string,
 *   agyBrainDir?: string,
 *   botsDir?: string,
 *   decisionsDir?: string,
 *   coordinatorMsgWarn?: number,
 *   memoryWarnBytes?: number,
 * }} [options]
 */
export function runTokenAudit(options = {}) {
  const days = typeof options.days === "number" && options.days > 0 ? options.days : 7;
  const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;
  const codexDir = options.codexDir ?? DEFAULT_CODEX_DIR;
  const agyBrainDir = options.agyBrainDir ?? DEFAULT_AGY_BRAIN_DIR;
  const botsDir = options.botsDir ?? DEFAULT_BOTS_DIR;
  const decisionsDir = options.decisionsDir ?? DEFAULT_DECISIONS_DIR;
  const coordinatorMsgWarn = options.coordinatorMsgWarn ?? 12;
  const memoryWarnBytes = options.memoryWarnBytes ?? 3000;

  /** @type {Map<string, any>} */
  const buckets = new Map();
  const coordinatorBloatWarnings = [];

  const addRecord = (rec) => {
    const key = `${rec.provider}|${rec.role}`;
    const cur = buckets.get(key) || {
      provider: rec.provider,
      role: rec.role,
      sessions: 0,
      turns: 0,
      inputTokens: 0,
      cachedInputTokens: 0,
      uncachedInputTokens: 0,
      outputTokens: 0,
      rawTotalTokens: 0,
      effectiveTokens: 0,
    };
    cur.sessions += 1;
    cur.turns += rec.turns;
    cur.inputTokens += rec.inputTokens;
    cur.cachedInputTokens += rec.cachedInputTokens;
    cur.uncachedInputTokens += rec.uncachedInputTokens;
    cur.outputTokens += rec.outputTokens;
    cur.rawTotalTokens += rec.rawTotalTokens;
    cur.effectiveTokens += rec.effectiveTokens;
    buckets.set(key, cur);

    if (rec.role.startsWith("coordinator:") && rec.userMessages >= coordinatorMsgWarn) {
      coordinatorBloatWarnings.push({
        provider: rec.provider,
        role: rec.role,
        userMessages: rec.userMessages,
        turns: rec.turns,
        effectiveTokens: rec.effectiveTokens,
      });
    }
  };

  // 1. Codex
  const codexFiles = walkFiles(codexDir, (_f, name) => name.endsWith(".jsonl"));
  for (const cf of codexFiles) {
    try {
      if (statSync(cf).mtimeMs < cutoffMs) continue;
      const parsed = parseCodexSessionFile(cf);
      if (parsed) addRecord(parsed);
    } catch {
      // 손상·회전 중인 파일 무시
    }
  }

  // 2. Antigravity
  if (existsSync(agyBrainDir)) {
    for (const ent of readdirSync(agyBrainDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const sdir = path.join(agyBrainDir, ent.name);
      try {
        if (statSync(sdir).mtimeMs < cutoffMs) continue;
        const parsed = parseAntigravitySessionDir(sdir);
        if (parsed) addRecord(parsed);
      } catch {
        // 무시
      }
    }
  }

  const roleBreakdown = [...buckets.values()]
    .map((b) => ({
      ...b,
      cacheHitRate:
        b.inputTokens > 0 ? Number(((b.cachedInputTokens / b.inputTokens) * 100).toFixed(1)) : 0,
      avgEffectivePerSession: Math.round(b.effectiveTokens / Math.max(1, b.sessions)),
    }))
    .sort((a, b) => b.effectiveTokens - a.effectiveTokens);

  const totalsByProvider = {};
  for (const b of roleBreakdown) {
    const p = totalsByProvider[b.provider] || {
      sessions: 0,
      turns: 0,
      uncachedInputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
      rawTotalTokens: 0,
      effectiveTokens: 0,
    };
    p.sessions += b.sessions;
    p.turns += b.turns;
    p.uncachedInputTokens += b.uncachedInputTokens;
    p.cachedInputTokens += b.cachedInputTokens;
    p.outputTokens += b.outputTokens;
    p.rawTotalTokens += b.rawTotalTokens;
    p.effectiveTokens += b.effectiveTokens;
    totalsByProvider[b.provider] = p;
  }

  const promptAudit = auditBotPromptSizes(botsDir, memoryWarnBytes);
  const ledgerAudit = auditDecisionLedgers(decisionsDir);

  return {
    ok: true,
    windowDays: days,
    formula: "effectiveTokens = uncachedInput + 0.1 * cachedInput + output",
    totalsByProvider,
    roleBreakdown,
    hygiene: {
      memoryWarnings: promptAudit.memoryWarnings,
      coordinatorBloatWarnings,
      ledgerAudit,
    },
    botPromptSizes: promptAudit.bots,
  };
}

function main() {
  const args = process.argv.slice(2);
  let days = 7;
  let compact = false;

  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === "-h" || a === "--help") {
      console.log("사용법: token-audit.mjs [--days <N>] [--compact]");
      return;
    }
    if (a === "--compact") {
      compact = true;
    } else if (a === "--days") {
      days = Number(args[++i] || 7);
    } else if (a.startsWith("--days=")) {
      days = Number(a.slice("--days=".length) || 7);
    }
  }

  const report = runTokenAudit({ days });
  if (compact) {
    console.log(
      JSON.stringify({
        ok: report.ok,
        windowDays: report.windowDays,
        totalsByProvider: report.totalsByProvider,
        topRoles: report.roleBreakdown.slice(0, 8),
        hygiene: report.hygiene,
      })
    );
    return;
  }
  console.log(JSON.stringify(report, null, 2));
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  pathToFileURL((() => { try { return realpathSync(process.argv[1]); } catch { return path.resolve(process.argv[1]); } })()).href === import.meta.url;

if (isDirectRun) {
  main();
}
