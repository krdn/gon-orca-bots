#!/usr/bin/env node
/**
 * 다중 봇 생태계 결정론적 토큰·캐시·컨텍스트 위생 감사기 (0 LLM Tokens).
 *
 * 설계 원칙 (이종 모델 가문 교차 검증 반영):
 * 1. Antigravity (주력 — Google Gemini 4 · Anthropic Claude 5.5): `transcript.jsonl` 단일 소스만 집계(`transcript_full.jsonl` 이중 합산 금지, 헤더 귀속 확인에만 24KB 제한 보조 참조)하며
 *    `step_index` 중복을 제거한 뒤 비캐시 `input_tokens`와 `cache_read_tokens`, `output_tokens`를 분리 합산한다.
 *    `~/.gemini/antigravity-cli/brain`과 `~/.config/orca/agy-sessions/<sid>/brain/<cid>` 두 루트를 스캔하되 `realpathSync`로 중복 합산을 차단한다.
 * 2. Claude Code CLI (`~/.claude/projects/**\/*.jsonl`): `message.id || uuid` 기준 마지막 유효 스냅샷 1건만 채택하고
 *    `<synthetic>` / `isApiErrorMessage` 턴은 정상 토큰·콜드스타트 경보에서 분리 집계한다.
 *    `cacheCreation5mInputTokens`·`cacheCreation1hInputTokens`를 별도 보존하고 추정 실효 토큰(`input + 1.25 * cacheCreation + 0.1 * cacheRead + output`)을 계산한다.
 * 3. Codex (과거 히스토리 로그 하위 호환): 세션별 마지막 유효 `token_count.info.total_token_usage` 스냅샷만 채택해 중간 턴 중복 합산을 차단한다.
 *    `cached_input_tokens`는 `input_tokens`의 부분집합으로 처리하고 `reasoning_output_tokens`를 `output_tokens`에 이중 가산하지 않는다.
 * 4. 저메모리 동기 I/O: 64KB 청크 라인 리더(`forEachJsonlLineSync`)와 24KB 헤더 리더(`readFileHeadSync`)로 대용량 전사 통읽기를 방지한다.
 * 5. 보안: 전사 본문·쉘 인수·비밀값·계좌/잔고 정보는 절대 출력하지 않고 순수 통계·경보 코드만 반환한다.
 */

import {
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const HOME_DIR = os.homedir();
export const DEFAULT_CODEX_DIR = path.join(HOME_DIR, ".codex/sessions");
export const DEFAULT_AGY_BRAIN_DIR = path.join(HOME_DIR, ".gemini/antigravity-cli/brain");
export const DEFAULT_ORCA_AGY_SESSIONS_DIR = path.join(HOME_DIR, ".config/orca/agy-sessions");
export const DEFAULT_CLAUDE_PROJECTS_DIR = path.join(HOME_DIR, ".claude/projects");
export const DEFAULT_BOTS_DIR = path.join(HOME_DIR, ".orca/bots");
export const DEFAULT_DECISIONS_DIR = path.join(
  DEFAULT_BOTS_DIR,
  "decision-arbiter/memory/decisions"
);

const JSONL_CHUNK_BYTES = 65536;
const TRANSCRIPT_ROLE_SCAN_MAX_BYTES = 512 * 1024;
const TRANSCRIPT_ROLE_SCAN_MAX_LINES = 8;
const CLAUDE_SUBSCRIPTION_ERROR_RE =
  /payment\s+is\s+past\s+due|past\s+due|subscription|authentication[\s_-]*error/i;

/**
 * 대용량 JSONL 파일을 64KB 청크 단위로 동기 순회한다(UTF-8 멀티바이트 경계 안전).
 * @param {string} filePath
 * @param {(line: string, lineIndex: number) => void} fn
 */
function forEachJsonlLineSync(filePath, fn) {
  const fd = openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(JSONL_CHUNK_BYTES);
  const decoder = new StringDecoder("utf8");
  let carry = "";
  let lineIndex = 0;
  try {
    while (true) {
      const bytesRead = readSync(fd, buf, 0, buf.length, null);
      if (bytesRead <= 0) break;
      const combined = carry + decoder.write(buf.subarray(0, bytesRead));
      let start = 0;
      let nl = combined.indexOf("\n", start);
      while (nl !== -1) {
        const rawLine =
          nl > start && combined.charCodeAt(nl - 1) === 13
            ? combined.slice(start, nl - 1)
            : combined.slice(start, nl);
        fn(rawLine, lineIndex);
        lineIndex += 1;
        start = nl + 1;
        nl = combined.indexOf("\n", start);
      }
      carry = combined.slice(start);
    }
    const tail = carry + decoder.end();
    if (tail.length > 0) {
      const rawLine = tail.endsWith("\r") ? tail.slice(0, -1) : tail;
      fn(rawLine, lineIndex);
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * Antigravity JSONL 엔트리에서 역할 분류용 텍스트만 안전하게 추출한다(외부 미노출).
 * @param {any} obj
 * @param {string} rawLine
 * @returns {string}
 */
function extractAntigravityRoleText(obj, rawLine = "") {
  const parts = [];
  if (typeof obj?.cwd === "string" && obj.cwd.trim()) {
    parts.push(`Command Working Directory: ${obj.cwd.trim()}`);
  }
  if (typeof obj?.system_prompt === "string" && obj.system_prompt.length > 0) {
    parts.push(obj.system_prompt);
  }
  const content = obj?.content;
  if (typeof content === "string" && content.length > 0) {
    parts.push(content);
  } else if (Array.isArray(content)) {
    for (const item of content) {
      if (typeof item === "string" && item.length > 0) parts.push(item);
      else if (item && typeof item.text === "string" && item.text.length > 0) parts.push(item.text);
    }
  }
  if (parts.length === 0 && rawLine) {
    parts.push(rawLine);
  }
  return parts.join("\n");
}

/**
 * `transcript_full.jsonl`에서 메모리 안전 상한(`maxBytes`) 내 스트리밍 라인 탐색으로
 * 선행 시스템 메시지와 첫 `USER_INPUT` 전체(역할·워커 마커 구간)를 추출한다.
 * 앞 24KB 단순 절단으로 프롬프트 뒤쪽의 dispatched worker 마커가 잘리는 오분류를 방지한다.
 *
 * @param {string} filePath
 * @param {{ maxBytes?: number, maxLines?: number }} [options]
 * @returns {string}
 */
export function readTranscriptRoleHeaderSync(filePath, options = {}) {
  const maxBytes =
    typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes) && options.maxBytes > 0
      ? Math.floor(options.maxBytes)
      : TRANSCRIPT_ROLE_SCAN_MAX_BYTES;
  const maxLines =
    typeof options.maxLines === "number" && Number.isFinite(options.maxLines) && options.maxLines > 0
      ? Math.floor(options.maxLines)
      : TRANSCRIPT_ROLE_SCAN_MAX_LINES;

  const fd = openSync(filePath, "r");
  const buf = Buffer.allocUnsafe(Math.min(JSONL_CHUNK_BYTES, maxBytes));
  const decoder = new StringDecoder("utf8");
  let carry = "";
  let totalBytesRead = 0;
  let lineIndex = 0;
  let foundUserInput = false;
  let done = false;
  /** @type {string[]} */
  const collected = [];

  const handleLine = (rawLine) => {
    if (!rawLine.trim()) return;
    let obj = null;
    try {
      obj = JSON.parse(rawLine);
    } catch {
      obj = null;
    }

    if (obj && typeof obj === "object") {
      const t = obj.type;
      if (t === "USER_INPUT") {
        collected.push(extractAntigravityRoleText(obj, rawLine));
        foundUserInput = true;
        done = true;
        return;
      }
      if (!foundUserInput && (t === "SYSTEM_MESSAGE" || t === "SYSTEM" || t === "SESSION_META" || lineIndex === 0)) {
        collected.push(extractAntigravityRoleText(obj, rawLine));
      } else if (foundUserInput) {
        done = true;
      }
    } else if (!foundUserInput) {
      collected.push(rawLine);
    }

    lineIndex += 1;
    if (lineIndex >= maxLines) {
      done = true;
    }
  };

  try {
    while (!done && totalBytesRead < maxBytes) {
      const toRead = Math.min(buf.length, maxBytes - totalBytesRead);
      const bytesRead = readSync(fd, buf, 0, toRead, null);
      if (bytesRead <= 0) break;
      totalBytesRead += bytesRead;
      const combined = carry + decoder.write(buf.subarray(0, bytesRead));
      let start = 0;
      let nl = combined.indexOf("\n", start);
      while (nl !== -1 && !done) {
        const rawLine =
          nl > start && combined.charCodeAt(nl - 1) === 13
            ? combined.slice(start, nl - 1)
            : combined.slice(start, nl);
        handleLine(rawLine);
        start = nl + 1;
        nl = combined.indexOf("\n", start);
      }
      carry = combined.slice(start);
    }

    if (!done) {
      const tail = carry + decoder.end();
      if (tail.length > 0) {
        const rawLine = tail.endsWith("\r") ? tail.slice(0, -1) : tail;
        // 상한 절단으로 JSON이 완결되지 못한 경우에도 이스케이프된 마커/봇 주소를 복원해 역할 식별을 유지한다.
        let parsed = null;
        try {
          parsed = JSON.parse(rawLine);
        } catch {
          parsed = null;
        }
        if (parsed && typeof parsed === "object") {
          handleLine(rawLine);
        } else {
          collected.push(rawLine.replace(/\\"/g, '"').replace(/\\n/g, "\n"));
        }
      }
    }
  } finally {
    closeSync(fd);
  }

  return collected.join("\n");
}

/**
 * 타임스탬프 값을 유한 epoch ms로 정규화한다. 파싱 불가 시 null 반환.
 * @param {unknown} raw
 * @returns {number | null}
 */
function parseTimestampMs(raw) {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 0 && raw < 1e12 ? raw * 1000 : raw;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

/**
 * 비어 있거나 `"unknown"`이 아닌 유효 모델명인지 판별한다.
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizeKnownModel(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.toLowerCase() === "unknown") return null;
  return trimmed;
}

/**
 * 재귀적으로 특정 확장자/파일명 파일 목록을 수집한다.
 * @param {string | null | undefined} rootDir
 * @param {(fullPath: string, name: string) => boolean} predicate
 * @returns {string[]}
 */
function walkFiles(rootDir, predicate) {
  if (!rootDir || !existsSync(rootDir)) return [];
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
 * Claude 추정 실효 토큰(캐시 쓰기 5m 기준 1.25x, 캐시 읽기 0.1x)을 계산한다.
 * @param {{ input: number, cacheCreation: number, cacheRead: number, output: number }} p
 * @returns {number}
 */
export function computeClaudeEffectiveTokens({ input, cacheCreation, cacheRead, output }) {
  return Math.round(
    Math.max(0, input) +
      1.25 * Math.max(0, cacheCreation) +
      0.1 * Math.max(0, cacheRead) +
      Math.max(0, output)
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
  let cwd = "";
  let model = "unknown";
  let effort = "unknown";
  let lastUsage = null;
  let tokenEvents = 0;
  let userMessages = 0;
  let firstUserText = "";

  forEachJsonlLineSync(filePath, (line) => {
    if (!line.trim()) return;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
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
  });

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
    byModel: {
      [model]: {
        turns: tokenEvents,
        inputTokens,
        cachedInputTokens,
        uncachedInputTokens,
        outputTokens,
        rawTotalTokens,
        effectiveTokens,
      },
    },
  };
}

/** decision-arbiter Antigravity 패널 워커 식별자 패턴 (현행 carbon-4·neon-4·opus-5.5·sonnet-5.5 및 레거시 argon-4 포함) */
const ARBITER_PANELIST_ID_PATTERN =
  /\b(?:argon-4|carbon-4|opus-5[.-]5|sonnet-5[.-]5|neon-4|neon-xhigh)\b/i;

/** 단독 스크립트 배포 및 프로파일 파일 누락 시 폴백용 내장 Antigravity 역할 분류 규칙 (profiles/token-audit-roles.json과 동기화) */
export const EMBEDDED_FALLBACK_ROLE_PROFILE = Object.freeze({
  schemaVersion: "token-audit-roles/1",
  target: "antigravity",
  guardDispatchedWorkerBeforeCoordinator: true,
  cwdDirectPrefixes: [
    { segment: "/orca/projects/", fallbackSlug: "gon-orca-bots" },
    { segment: "/llm-projects/", fallbackSlug: "gon-stock03" },
    { segment: "/dev/", fallbackSlug: "dev", nestedGroups: ["apps", "docs", "agents"] },
  ],
  workerRules: [
    {
      role: "worker:dev-reviewer",
      anyPatterns: [
        "PR diff 독립 교차 감사",
        "PR 독립 교차 감사",
        "PR diff 감사",
        "이종 가문 독립 리뷰",
        "R2 증분 델타 재감사",
        "R2 델타 증분 재감사",
        "dev-reviewer 규약",
      ],
    },
    {
      roleTemplate: "worker:{slug}-ag",
      slugRegex:
        "\\bkrdn/(?!alpha-|feat-|fix-|rsi-|chore-|hotfix-|pr-)([a-z0-9][a-z0-9_-]*)(?![a-zA-Z0-9_./-])(?:#\\d+)?",
      slugFlags: "i",
    },
    { role: "worker:gon-stock03-ag", anyPatterns: ["gon-stock03"] },
  ],
  workerFallbackRole: "worker:antigravity",
  coordinatorRules: [
    { role: "coordinator:dev-orchestrator", anyPatterns: ["to bot:dev-orchestrator", "# dev-orchestrator"] },
    { role: "coordinator:dev-core", anyPatterns: ["to bot:dev-core", "# dev-core"] },
    {
      role: "coordinator:dev-ui",
      anyPatterns: ["to bot:dev-ui", "# dev-ui"],
      regexPatterns: ["프론트엔드\\s+[^\\n]{0,40}정적\\s*실측"],
    },
    {
      role: "coordinator:dev-reviewer",
      anyPatterns: [
        "to bot:dev-reviewer",
        "# dev-reviewer",
        "원문 독립 교차 재감사",
        "R2 증분 델타 재감사",
        "R2 델타 증분 재감사",
      ],
    },
    { role: "coordinator:orca-optimizer", anyPatterns: ["to bot:orca-optimizer", "# orca-optimizer"] },
    {
      role: "coordinator:twin-steward",
      anyPatterns: ["to bot:twin-steward", 'to "bot:twin-steward"', "# twin-steward"],
    },
    {
      role: "coordinator:security-warden",
      anyPatterns: ["to bot:security-warden", 'to "bot:security-warden"', "# security-warden"],
    },
    {
      role: "coordinator:bot",
      anyPatterns: ['to "bot:해결사"', "to bot:해결사", "bot:해결사", "# 해결사"],
    },
    { role: "coordinator:bot-2", anyPatterns: ['to "bot:생성봇"', "bot:생성봇"] },
    {
      role: "coordinator:decision-arbiter",
      anyPatterns: [
        "to bot:decision-arbiter",
        'to "bot:decision-arbiter"',
        "# decision-arbiter",
        "2인 블라인드 설계 심사",
        "TIER_1 2인 블라인드",
        "TIER_2 2인 블라인드",
      ],
    },
    {
      role: "coordinator:gon-stock03-analyst",
      anyPatterns: [
        "국내 정규장 개장 전 시장·공시 브리핑",
        "국내 정규장 마감 후 당일 시장 요약",
      ],
    },
    {
      role: "coordinator:gon-stock03-ops",
      anyPatterns: [
        "to bot:gon-stock03-ops",
        "# gon-stock03-ops",
        "평일 장전 점검을 읽기 전용으로 수행",
        "주간 구조 드리프트 및 분석 산출물 최신성 점검",
      ],
    },
    { role: "coordinator:model-advisor", anyPatterns: ["to bot:model-advisor", "# model-advisor"] },
  ],
  interactiveRules: [
    {
      role: "interactive:owner",
      regexPatterns: ["(?:^\\s*|<USER_REQUEST>(?:\\s|\\\\[nr])*)/(?:grill-me|plan|boost|teamwork)(?:\\s|\\\\[nr]|$)"],
    },
  ],
});

/**
 * 역할 분류 규칙 목록을 컴파일한다.
 * @param {unknown[]} rules
 */
function compileRoleRuleList(rules) {
  if (!Array.isArray(rules)) return null;
  const compiled = [];
  for (const rule of rules) {
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) return null;
    const anyPatterns = Array.isArray(rule.anyPatterns)
      ? rule.anyPatterns.filter((p) => typeof p === "string" && p.length > 0)
      : [];
    const excludePatterns = Array.isArray(rule.excludePatterns)
      ? rule.excludePatterns.filter((p) => typeof p === "string" && p.length > 0)
      : [];
    const compiledRegexes = [];
    if (Array.isArray(rule.regexPatterns)) {
      for (const pat of rule.regexPatterns) {
        if (typeof pat !== "string" || !pat.length) return null;
        try {
          compiledRegexes.push(new RegExp(pat));
        } catch {
          return null;
        }
      }
    }
    let slugRe = null;
    if (typeof rule.slugRegex === "string" && rule.slugRegex.length > 0) {
      try {
        slugRe = new RegExp(rule.slugRegex, typeof rule.slugFlags === "string" ? rule.slugFlags : "");
      } catch {
        return null;
      }
    }
    if (typeof rule.role !== "string" && !(typeof rule.roleTemplate === "string" && slugRe)) {
      return null;
    }
    compiled.push({
      role: typeof rule.role === "string" ? rule.role : null,
      roleTemplate: typeof rule.roleTemplate === "string" ? rule.roleTemplate : null,
      slugRe,
      anyPatterns,
      excludePatterns,
      compiledRegexes,
    });
  }
  return compiled;
}

/**
 * 선언적 `token-audit-roles/1` 프로파일 객체를 컴파일한다.
 * @param {Record<string, any>} profile
 */
function compileTokenAuditRoleProfile(profile) {
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) return null;
  if (profile.schemaVersion !== "token-audit-roles/1") return null;
  if (typeof profile.guardDispatchedWorkerBeforeCoordinator !== "boolean") return null;
  if (!Array.isArray(profile.cwdDirectPrefixes) || profile.cwdDirectPrefixes.length === 0) {
    return null;
  }
  const validatedPrefixes = [];
  for (const item of profile.cwdDirectPrefixes) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    if (typeof item.segment !== "string" || !item.segment.startsWith("/") || item.segment.length <= 1) {
      return null;
    }
    if (typeof item.fallbackSlug !== "string" || !item.fallbackSlug.trim()) {
      return null;
    }
    if (
      item.nestedGroups !== undefined &&
      (!Array.isArray(item.nestedGroups) ||
        item.nestedGroups.some((g) => typeof g !== "string" || !g.trim()))
    ) {
      return null;
    }
    validatedPrefixes.push(
      Object.freeze({
        segment: item.segment,
        fallbackSlug: item.fallbackSlug,
        nestedGroups: Array.isArray(item.nestedGroups) ? Object.freeze([...item.nestedGroups]) : undefined,
      })
    );
  }
  const workerRules = compileRoleRuleList(profile.workerRules);
  const coordinatorRules = compileRoleRuleList(profile.coordinatorRules);
  const interactiveRules = compileRoleRuleList(profile.interactiveRules || []);
  if (!workerRules || !coordinatorRules || !interactiveRules) return null;
  if (typeof profile.workerFallbackRole !== "string" || !profile.workerFallbackRole.trim()) {
    return null;
  }
  return Object.freeze({
    guardDispatchedWorkerBeforeCoordinator: profile.guardDispatchedWorkerBeforeCoordinator,
    cwdDirectPrefixes: Object.freeze(validatedPrefixes),
    workerRules,
    workerFallbackRole: profile.workerFallbackRole,
    coordinatorRules,
    interactiveRules,
  });
}

/**
 * 동봉된 `profiles/token-audit-roles.json`을 SSOT로 로드하고, 실패 시 내장 기준선으로 안전 폴백한다.
 * 심볼릭 링크·경로 탈출 시도는 무시하고 폴백한다.
 * @param {{ candidateDirs?: string[] }} [options]
 */
export function loadBundledTokenAuditRoleProfile(options = {}) {
  const dirs =
    Array.isArray(options.candidateDirs) && options.candidateDirs.length > 0
      ? options.candidateDirs.map((d) => path.resolve(d))
      : [path.resolve(__dirname, "..", "profiles"), path.resolve(__dirname, "profiles")];

  for (const dir of dirs) {
    const candidate = path.join(dir, "token-audit-roles.json");
    try {
      if (!existsSync(candidate)) continue;
      const lst = lstatSync(candidate);
      if (lst.isSymbolicLink() || !lst.isFile()) continue;
      const realDir = realpathSync(dir);
      const realFile = realpathSync(candidate);
      if (!realFile.startsWith(`${realDir}${path.sep}`)) continue;
      const parsed = JSON.parse(readFileSync(realFile, "utf8"));
      const compiled = compileTokenAuditRoleProfile(parsed);
      if (compiled) {
        return Object.freeze({ ok: true, source: "file", filePath: realFile, compiled });
      }
    } catch {
      // 손상된 프로파일은 다음 후보 또는 내장 폴백으로 넘긴다.
    }
  }
  return Object.freeze({
    ok: false,
    source: "embedded_fallback",
    filePath: null,
    compiled: compileTokenAuditRoleProfile(EMBEDDED_FALLBACK_ROLE_PROFILE),
  });
}

const BUNDLED_ROLE_PROFILE_STATE = loadBundledTokenAuditRoleProfile();

/**
 * 컴파일된 규칙 리스트에서 첫 번째로 일치하는 역할을 반환한다.
 * @param {string} text
 * @param {ReturnType<typeof compileRoleRuleList>} compiledRules
 */
function matchCompiledRoleRules(text, compiledRules) {
  for (const rule of compiledRules) {
    if (rule.excludePatterns.some((ex) => text.includes(ex))) continue;
    if (rule.slugRe && rule.roleTemplate) {
      const m = text.match(rule.slugRe);
      if (m && m[1]) {
        const slug = m[1].trim().toLowerCase().replace(/[^a-z0-9_.-]/g, "");
        if (slug) return rule.roleTemplate.replace("{slug}", slug);
      }
      continue;
    }
    if (
      rule.anyPatterns.some((p) => text.includes(p)) ||
      rule.compiledRegexes.some((re) => re.test(text))
    ) {
      return rule.role;
    }
  }
  return null;
}

/**
 * Antigravity 헤더 텍스트로부터 정확한 역할을 분류한다(문자열 오탐 방지).
 * @param {string} headerText
 * @param {Record<string, any>} [roleProfileOverride]
 */
export function classifyAntigravityRole(headerText, roleProfileOverride) {
  const compiled =
    (roleProfileOverride ? compileTokenAuditRoleProfile(roleProfileOverride) : null) ||
    BUNDLED_ROLE_PROFILE_STATE.compiled;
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
  for (const prefix of compiled.cwdDirectPrefixes) {
    if (cwd.includes(prefix.segment)) {
      const rest = cwd.split(prefix.segment)[1] || "";
      const segs = rest.split("/").filter(Boolean);
      let projSlug = segs[0] || prefix.fallbackSlug;
      if (
        Array.isArray(prefix.nestedGroups) &&
        prefix.nestedGroups.includes(projSlug) &&
        segs[1]
      ) {
        projSlug = segs[1];
      }
      return `direct:${projSlug}-repo`;
    }
  }
  // dispatched worker 격리 가드가 활성화된 경우 코디네이터 문자열 오매칭을 차단한다.
  if (compiled.guardDispatchedWorkerBeforeCoordinator && isDispatchedWorker) {
    const workerHit = matchCompiledRoleRules(h, compiled.workerRules);
    if (workerHit) return workerHit;
    return compiled.workerFallbackRole;
  }
  // CWD가 시스템 프롬프트 외부에 있어 생략된 경우 초기 USER_INPUT의 고유 시그니처로 보조 분류
  const coordHit = matchCompiledRoleRules(h, compiled.coordinatorRules);
  if (coordHit) return coordHit;

  if (!compiled.guardDispatchedWorkerBeforeCoordinator) {
    if (h.includes("to bot:gon-stock03-ui")) return "worker:gon-stock03-ag";
    if (isDispatchedWorker) {
      const workerHit = matchCompiledRoleRules(h, compiled.workerRules);
      if (workerHit) return workerHit;
      return compiled.workerFallbackRole;
    }
  }

  const interactiveHit = matchCompiledRoleRules(h, compiled.interactiveRules);
  if (interactiveHit) return interactiveHit;

  return "other:antigravity";
}

/**
 * 단일 Antigravity brain 세션 디렉터리에서 `transcript.jsonl` 단일 소스만 저메모리 동기 스트리밍으로 집계한다.
 * @param {string} sessionDir
 * @param {{ cutoffMs?: number }} [options]
 */
export function parseAntigravitySessionDir(sessionDir, options = {}) {
  const tfPath = path.join(sessionDir, ".system_generated/logs/transcript.jsonl");
  if (!existsSync(tfPath)) return null;

  const cutoffMs =
    typeof options?.cutoffMs === "number" && Number.isFinite(options.cutoffMs)
      ? options.cutoffMs
      : null;

  const seenSteps = new Set();
  /** @type {Map<string, { turns: number, uncachedInputTokens: number, cachedInputTokens: number, outputTokens: number }>} */
  const modelMap = new Map();

  let uncachedInputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let turns = 0;
  let userMessages = 0;
  let model = "unknown";
  let lastKnownModel = null;
  let firstTurnContextTokens = 0;
  let hasFirstTurn = false;
  let modelSwitchCount = 0;
  let modelSwitchZeroCacheCount = 0;
  let modelSwitchUncachedTokens = 0;
  let headerSample = "";
  let sawFirstUserInput = false;
  let headerTruncated = false;

  forEachJsonlLineSync(tfPath, (line, lineIndex) => {
    if (!line.trim()) return;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }
    if (!sawFirstUserInput) {
      if (obj?.type === "USER_INPUT") {
        sawFirstUserInput = true;
        headerSample += `${extractAntigravityRoleText(obj, line)}\n`;
        if (Array.isArray(obj?.truncated_fields) && obj.truncated_fields.length > 0) {
          headerTruncated = true;
        }
      } else if (
        lineIndex < 3 &&
        (obj?.type === "SYSTEM_MESSAGE" ||
          obj?.type === "SYSTEM" ||
          obj?.type === "SESSION_META" ||
          lineIndex === 0)
      ) {
        headerSample += `${extractAntigravityRoleText(obj, line)}\n`;
        if (Array.isArray(obj?.truncated_fields) && obj.truncated_fields.length > 0) {
          headerTruncated = true;
        }
      }
    }

    const tsMs = parseTimestampMs(obj?.created_at ?? obj?.timestamp);
    if (cutoffMs !== null && tsMs !== null && tsMs < cutoffMs) {
      return;
    }

    if (obj?.type === "USER_INPUT") userMessages += 1;

    const stepKey =
      obj?.step_index !== undefined ? `${obj.step_index}:${obj.type || ""}` : `line:${lineIndex}`;
    const inTok = Math.max(0, Number(obj?.input_tokens) || 0);
    const rawCacheRead = obj?.cache_read_tokens;
    const hasExplicitCacheRead =
      typeof rawCacheRead === "number" && Number.isFinite(rawCacheRead) && rawCacheRead >= 0;
    const cacheTok = hasExplicitCacheRead ? (rawCacheRead === 0 ? 0 : rawCacheRead) : 0;
    const outTok = Math.max(0, Number(obj?.output_tokens) || 0);

    if ((inTok > 0 || cacheTok > 0 || outTok > 0) && !seenSteps.has(stepKey)) {
      seenSteps.add(stepKey);
      uncachedInputTokens += inTok;
      cachedInputTokens += cacheTok;
      outputTokens += outTok;
      turns += 1;

      if (!hasFirstTurn) {
        firstTurnContextTokens = inTok + cacheTok;
        hasFirstTurn = true;
      }

      const knownModel = normalizeKnownModel(obj?.model);
      if (knownModel) {
        if (lastKnownModel !== null && knownModel !== lastKnownModel) {
          modelSwitchCount += 1;
          if (hasExplicitCacheRead && rawCacheRead === 0) {
            modelSwitchZeroCacheCount += 1;
            modelSwitchUncachedTokens += inTok;
          }
        }
        lastKnownModel = knownModel;
        model = knownModel;
      }

      const mKey = knownModel || "unknown";
      const mBucket = modelMap.get(mKey) || {
        turns: 0,
        uncachedInputTokens: 0,
        cachedInputTokens: 0,
        outputTokens: 0,
      };
      mBucket.turns += 1;
      mBucket.uncachedInputTokens += inTok;
      mBucket.cachedInputTokens += cacheTok;
      mBucket.outputTokens += outTok;
      modelMap.set(mKey, mBucket);
    }
  });

  if (uncachedInputTokens + cachedInputTokens + outputTokens === 0) return null;

  // Command Working Directory 누락 또는 truncated_fields로 첫 USER_INPUT이 잘린 경우
  // transcript_full.jsonl에서 스트리밍 라인 탐색(메모리 안전 상한)으로 첫 USER_INPUT 전체를 보조 참조(토큰 이중 합산 없음)
  if (!headerSample.includes("Command Working Directory:") || headerTruncated || !sawFirstUserInput) {
    const fullPath = path.join(sessionDir, ".system_generated/logs/transcript_full.jsonl");
    if (existsSync(fullPath)) {
      try {
        const head = readTranscriptRoleHeaderSync(fullPath);
        if (head) headerSample = `${head}\n${headerSample}`;
      } catch {
        // 무시
      }
    }
  }

  /** @type {Record<string, any>} */
  const byModel = {};
  let effectiveTokensSum = 0;
  for (const [mKey, b] of modelMap.entries()) {
    const mInput = b.uncachedInputTokens + b.cachedInputTokens;
    const mRaw = mInput + b.outputTokens;
    const mEff = computeEffectiveTokens({
      uncachedInput: b.uncachedInputTokens,
      cachedInput: b.cachedInputTokens,
      output: b.outputTokens,
    });
    byModel[mKey] = {
      turns: b.turns,
      inputTokens: mInput,
      cachedInputTokens: b.cachedInputTokens,
      uncachedInputTokens: b.uncachedInputTokens,
      outputTokens: b.outputTokens,
      rawTotalTokens: mRaw,
      effectiveTokens: mEff,
    };
    effectiveTokensSum += mEff;
  }

  const inputTokens = uncachedInputTokens + cachedInputTokens;
  const rawTotalTokens = inputTokens + outputTokens;
  const effectiveTokens =
    modelMap.size > 0
      ? effectiveTokensSum
      : computeEffectiveTokens({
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
    firstTurnContextTokens,
    modelSwitchCount,
    modelSwitchZeroCacheCount,
    modelSwitchUncachedTokens,
    byModel,
  };
}

/**
 * Claude Code CLI 세션의 cwd·프로젝트 디렉터리명·초기 프롬프트로 역할을 분류한다.
 * @param {string} cwd
 * @param {string} filePath
 * @param {string} firstUserText
 * @returns {string}
 */
export function classifyClaudeRole(cwd, filePath = "", firstUserText = "") {
  const normCwd = String(cwd || "");
  const parentDirName = path.basename(path.dirname(String(filePath || "")));
  const text = String(firstUserText || "");

  if (
    normCwd.includes("/.orca/bots/dev-reviewer") ||
    parentDirName.includes("dev-reviewer") ||
    text.includes("bot:dev-reviewer") ||
    text.includes("독립 교차 감사")
  ) {
    return "worker:dev-reviewer";
  }
  if (
    normCwd.includes("/.orca/bots/decision-arbiter") ||
    parentDirName.includes("decision-arbiter") ||
    text.includes("Panelist A") ||
    text.includes("Panelist B")
  ) {
    return "worker:decision-arbiter";
  }
  if (normCwd.includes("/.orca/bots/")) {
    const botDir = normCwd.split("/.orca/bots/")[1]?.split("/")[0] || "unknown-bot";
    return `worker:${botDir}`;
  }
  const encodedBotMatch = parentDirName.match(/-orca-bots-([a-z0-9_-]+)/i);
  if (encodedBotMatch) {
    return `worker:${encodedBotMatch[1]}`;
  }
  if (normCwd.includes("/orca/workspaces/")) {
    const projSlug = normCwd.split("/orca/workspaces/")[1]?.split("/")[0] || "unknown";
    return `worker:${projSlug}-claude`;
  }
  if (normCwd.includes("/orca/projects/")) {
    const projSlug = normCwd.split("/orca/projects/")[1]?.split("/")[0] || "unknown";
    return `worker:${projSlug}-claude`;
  }
  if (normCwd.includes("/llm-projects/")) {
    const projSlug = normCwd.split("/llm-projects/")[1]?.split("/")[0] || "unknown";
    return `worker:${projSlug}-claude`;
  }
  if (normCwd.includes("/dev/")) {
    const projSlug = normCwd.split("/dev/")[1]?.split("/")[0] || "dev";
    return `worker:${projSlug}-claude`;
  }
  const encodedProjMatch = parentDirName.match(
    /(?:orca-workspaces|orca-projects|llm-projects)-([a-z0-9._-]+)/i
  );
  if (encodedProjMatch) {
    return `worker:${encodedProjMatch[1]}-claude`;
  }
  return "other:claude";
}

/**
 * Claude JSONL 메시지에서 오류 판별용 텍스트 조각만 안전하게 추출한다(외부 미노출).
 * @param {any} obj
 * @returns {string}
 */
function extractClaudeTextForClassification(obj) {
  const parts = [];
  if (typeof obj?.error === "string") parts.push(obj.error);
  else if (obj?.error && typeof obj.error === "object") parts.push(JSON.stringify(obj.error));
  if (typeof obj?.errorMessage === "string") parts.push(obj.errorMessage);
  const content = obj?.message?.content ?? obj?.content;
  if (typeof content === "string") {
    parts.push(content);
  } else if (Array.isArray(content)) {
    for (const item of content) {
      if (typeof item === "string") parts.push(item);
      else if (item && typeof item.text === "string") parts.push(item.text);
    }
  }
  return parts.join(" ").slice(0, 1200);
}

/**
 * 단일 Claude Code CLI JSONL 세션 파일을 저메모리 동기 스트리밍으로 집계한다.
 * - `message.id || uuid` 기준 마지막 유효 사용량 스냅샷 1건만 채택(스트리밍 중복 제거)
 * - `model === "<synthetic>"` 또는 `isApiErrorMessage === true`는 별도 오류 카운터로 분리하고
 *   정상 토큰·`firstTurnContextTokens`·`coldStartBloatWarnings`에서 제외한다.
 *
 * @param {string} filePath
 * @param {{ cutoffMs?: number }} [options]
 */
export function parseClaudeSessionFile(filePath, options = {}) {
  if (!existsSync(filePath)) return null;

  const cutoffMs =
    typeof options?.cutoffMs === "number" && Number.isFinite(options.cutoffMs)
      ? options.cutoffMs
      : null;

  let cwd = "";
  let firstUserText = "";
  let userMessages = 0;

  /**
   * @type {Map<string, {
   *   model: string,
   *   input: number,
   *   cacheCreation: number,
   *   cacheCreation5m: number,
   *   cacheCreation1h: number,
   *   cacheRead: number,
   *   output: number,
   * }>}
   */
  const normalTurnsById = new Map();
  /** @type {Map<string, { subscription: boolean }>} */
  const syntheticErrorsById = new Map();

  forEachJsonlLineSync(filePath, (line, lineIndex) => {
    if (!line.trim()) return;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      return;
    }

    if (typeof obj?.cwd === "string" && obj.cwd) {
      cwd = obj.cwd;
    }

    const msg = obj?.message && typeof obj.message === "object" ? obj.message : null;
    const isUserLine = obj?.type === "user" || msg?.role === "user";
    if (isUserLine && !firstUserText) {
      firstUserText = extractClaudeTextForClassification(obj).slice(0, 600);
    }

    const tsMs = parseTimestampMs(obj?.timestamp ?? obj?.created_at);
    if (cutoffMs !== null && tsMs !== null && tsMs < cutoffMs) {
      return;
    }

    if (isUserLine) {
      userMessages += 1;
      return;
    }

    const rawModel =
      typeof msg?.model === "string"
        ? msg.model.trim()
        : typeof obj?.model === "string"
          ? obj.model.trim()
          : "";
    const isSyntheticOrApiError = rawModel === "<synthetic>" || obj?.isApiErrorMessage === true;

    if (isSyntheticOrApiError) {
      const errKey =
        (typeof msg?.id === "string" && msg.id) ||
        (typeof obj?.uuid === "string" && obj.uuid) ||
        `err:${lineIndex}`;
      const prev = syntheticErrorsById.get(errKey) || { subscription: false };
      const errText = extractClaudeTextForClassification(obj);
      const isSubErr = prev.subscription || CLAUDE_SUBSCRIPTION_ERROR_RE.test(errText);
      syntheticErrorsById.set(errKey, { subscription: isSubErr });
      return;
    }

    const usage =
      msg?.usage && typeof msg.usage === "object"
        ? msg.usage
        : obj?.usage && typeof obj.usage === "object"
          ? obj.usage
          : null;
    if (!usage) return;

    const input = Math.max(0, Number(usage.input_tokens) || 0);
    const cacheCreation = Math.max(0, Number(usage.cache_creation_input_tokens) || 0);
    const cacheCreation5m = Math.max(0, Number(usage.cache_creation?.ephemeral_5m_input_tokens) || 0);
    const cacheCreation1h = Math.max(0, Number(usage.cache_creation?.ephemeral_1h_input_tokens) || 0);
    const cacheRead = Math.max(0, Number(usage.cache_read_input_tokens) || 0);
    const output = Math.max(0, Number(usage.output_tokens) || 0);

    if (input + cacheCreation + cacheRead + output === 0) return;

    const msgKey =
      (typeof msg?.id === "string" && msg.id) ||
      (typeof obj?.uuid === "string" && obj.uuid) ||
      `line:${lineIndex}`;

    const prev = normalTurnsById.get(msgKey);
    const knownModel = normalizeKnownModel(rawModel) || prev?.model || "unknown";
    normalTurnsById.set(msgKey, {
      model: knownModel,
      input,
      cacheCreation,
      cacheCreation5m,
      cacheCreation1h,
      cacheRead,
      output,
    });
  });

  const syntheticErrorTurns = syntheticErrorsById.size;
  let subscriptionErrorTurns = 0;
  for (const errEntry of syntheticErrorsById.values()) {
    if (errEntry.subscription) subscriptionErrorTurns += 1;
  }

  if (normalTurnsById.size === 0 && syntheticErrorTurns === 0) return null;

  /**
   * @type {Map<string, {
   *   turns: number,
   *   freshInputTokens: number,
   *   cacheCreationTokens: number,
   *   cacheCreation5mInputTokens: number,
   *   cacheCreation1hInputTokens: number,
   *   cachedInputTokens: number,
   *   outputTokens: number,
   * }>}
   */
  const modelMap = new Map();
  let freshInputTokens = 0;
  let cacheCreationTokens = 0;
  let cacheCreation5mInputTokens = 0;
  let cacheCreation1hInputTokens = 0;
  let cachedInputTokens = 0;
  let outputTokens = 0;
  let turns = 0;
  let model = "unknown";
  let firstTurnContextTokens = 0;
  let hasFirstTurn = false;

  for (const snap of normalTurnsById.values()) {
    turns += 1;
    freshInputTokens += snap.input;
    cacheCreationTokens += snap.cacheCreation;
    cacheCreation5mInputTokens += snap.cacheCreation5m;
    cacheCreation1hInputTokens += snap.cacheCreation1h;
    cachedInputTokens += snap.cacheRead;
    outputTokens += snap.output;

    if (!hasFirstTurn) {
      firstTurnContextTokens = snap.input + snap.cacheCreation + snap.cacheRead;
      hasFirstTurn = true;
    }

    if (snap.model !== "unknown") model = snap.model;

    const mBucket = modelMap.get(snap.model) || {
      turns: 0,
      freshInputTokens: 0,
      cacheCreationTokens: 0,
      cacheCreation5mInputTokens: 0,
      cacheCreation1hInputTokens: 0,
      cachedInputTokens: 0,
      outputTokens: 0,
    };
    mBucket.turns += 1;
    mBucket.freshInputTokens += snap.input;
    mBucket.cacheCreationTokens += snap.cacheCreation;
    mBucket.cacheCreation5mInputTokens += snap.cacheCreation5m;
    mBucket.cacheCreation1hInputTokens += snap.cacheCreation1h;
    mBucket.cachedInputTokens += snap.cacheRead;
    mBucket.outputTokens += snap.output;
    modelMap.set(snap.model, mBucket);
  }

  /** @type {Record<string, any>} */
  const byModel = {};
  let effectiveTokensSum = 0;
  for (const [mKey, b] of modelMap.entries()) {
    const mUncached = b.freshInputTokens + b.cacheCreationTokens;
    const mInput = mUncached + b.cachedInputTokens;
    const mRaw = mInput + b.outputTokens;
    const mEff = computeClaudeEffectiveTokens({
      input: b.freshInputTokens,
      cacheCreation: b.cacheCreationTokens,
      cacheRead: b.cachedInputTokens,
      output: b.outputTokens,
    });
    byModel[mKey] = {
      turns: b.turns,
      inputTokens: mInput,
      freshInputTokens: b.freshInputTokens,
      cacheCreationTokens: b.cacheCreationTokens,
      cacheCreation5mInputTokens: b.cacheCreation5mInputTokens,
      cacheCreation1hInputTokens: b.cacheCreation1hInputTokens,
      cachedInputTokens: b.cachedInputTokens,
      uncachedInputTokens: mUncached,
      outputTokens: b.outputTokens,
      rawTotalTokens: mRaw,
      effectiveTokens: mEff,
    };
    effectiveTokensSum += mEff;
  }

  const uncachedInputTokens = freshInputTokens + cacheCreationTokens;
  const inputTokens = uncachedInputTokens + cachedInputTokens;
  const rawTotalTokens = inputTokens + outputTokens;
  const effectiveTokens =
    modelMap.size > 0
      ? effectiveTokensSum
      : computeClaudeEffectiveTokens({
          input: freshInputTokens,
          cacheCreation: cacheCreationTokens,
          cacheRead: cachedInputTokens,
          output: outputTokens,
        });

  return {
    provider: "claude",
    role: classifyClaudeRole(cwd, filePath, firstUserText),
    model,
    turns,
    userMessages,
    inputTokens,
    freshInputTokens,
    cacheCreationTokens,
    cacheCreation5mInputTokens,
    cacheCreation1hInputTokens,
    cachedInputTokens,
    uncachedInputTokens,
    outputTokens,
    rawTotalTokens,
    effectiveTokens,
    firstTurnContextTokens,
    syntheticErrorTurns,
    subscriptionErrorTurns,
    byModel,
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
    forEachJsonlLineSync(fp, (line) => {
      if (!line.trim()) return;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        return;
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
      const hasPrTextHint =
        /(?:#\d+|\bpr[_-\s#]*\d+)/i.test(textHint) && !/item\d+-stage/i.test(String(rec.caseId || ""));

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
        "ai-dev-atlas": "krdn/ai-dev-atlas",
        "krdn/ai-dev-atlas": "krdn/ai-dev-atlas",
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
    });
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
 * 전체 토큰 및 컨텍스트 위생 감사를 실행한다(동기 반환 계약 유지).
 * @param {{
 *   days?: number,
 *   codexDir?: string | null,
 *   agyBrainDir?: string | null,
 *   orcaAgySessionsDir?: string | null,
 *   claudeProjectsDir?: string | null,
 *   botsDir?: string,
 *   decisionsDir?: string,
 *   coordinatorMsgWarn?: number,
 *   memoryWarnBytes?: number,
 *   coldStartWarnTokens?: number,
 * }} [options]
 */
export function runTokenAudit(options = {}) {
  const days = typeof options.days === "number" && options.days > 0 ? options.days : 7;
  const cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;

  const hasCustomSource =
    "codexDir" in options ||
    "agyBrainDir" in options ||
    "orcaAgySessionsDir" in options ||
    "claudeProjectsDir" in options;

  const codexDir =
    options.codexDir === null
      ? null
      : options.codexDir === undefined
        ? DEFAULT_CODEX_DIR
        : options.codexDir;
  const agyBrainDir =
    options.agyBrainDir === null
      ? null
      : options.agyBrainDir === undefined
        ? DEFAULT_AGY_BRAIN_DIR
        : options.agyBrainDir;
  const orcaAgySessionsDir =
    options.orcaAgySessionsDir === null
      ? null
      : options.orcaAgySessionsDir === undefined
        ? hasCustomSource
          ? null
          : DEFAULT_ORCA_AGY_SESSIONS_DIR
        : options.orcaAgySessionsDir;
  const claudeProjectsDir =
    options.claudeProjectsDir === null
      ? null
      : options.claudeProjectsDir === undefined
        ? hasCustomSource
          ? null
          : DEFAULT_CLAUDE_PROJECTS_DIR
        : options.claudeProjectsDir;

  const botsDir = options.botsDir ?? DEFAULT_BOTS_DIR;
  const decisionsDir = options.decisionsDir ?? DEFAULT_DECISIONS_DIR;
  const coordinatorMsgWarn = options.coordinatorMsgWarn ?? 12;
  const memoryWarnBytes = options.memoryWarnBytes ?? 3000;
  const coldStartWarnTokens = options.coldStartWarnTokens ?? 50000;

  /** @type {Map<string, any>} */
  const buckets = new Map();
  /** @type {Map<string, any>} */
  const modelBuckets = new Map();
  const coordinatorBloatWarnings = [];
  const modelSwitchZeroCacheWarnings = [];
  const coldStartBloatWarnings = [];
  let claudeSyntheticErrorCount = 0;
  let claudeSubscriptionErrorCount = 0;

  const addRecord = (rec) => {
    if (rec.provider === "claude") {
      claudeSyntheticErrorCount += rec.syntheticErrorTurns || 0;
      claudeSubscriptionErrorCount += rec.subscriptionErrorTurns || 0;
      // synthetic/API 오류 전용 세션은 정상 토큰·세션 수·콜드스타트 경보에서 제외
      if (!rec.turns || rec.turns <= 0) return;
    }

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
      ...(rec.provider === "claude"
        ? {
            cacheCreationTokens: 0,
            cacheCreation5mInputTokens: 0,
            cacheCreation1hInputTokens: 0,
          }
        : {}),
    };
    cur.sessions += 1;
    cur.turns += rec.turns;
    cur.inputTokens += rec.inputTokens;
    cur.cachedInputTokens += rec.cachedInputTokens;
    cur.uncachedInputTokens += rec.uncachedInputTokens;
    cur.outputTokens += rec.outputTokens;
    cur.rawTotalTokens += rec.rawTotalTokens;
    cur.effectiveTokens += rec.effectiveTokens;
    if (rec.provider === "claude") {
      cur.cacheCreationTokens += rec.cacheCreationTokens || 0;
      cur.cacheCreation5mInputTokens += rec.cacheCreation5mInputTokens || 0;
      cur.cacheCreation1hInputTokens += rec.cacheCreation1hInputTokens || 0;
    }
    buckets.set(key, cur);

    const byModelEntries =
      rec.byModel && typeof rec.byModel === "object"
        ? Object.entries(rec.byModel)
        : [
            [
              rec.model || "unknown",
              {
                turns: rec.turns,
                inputTokens: rec.inputTokens,
                cachedInputTokens: rec.cachedInputTokens,
                uncachedInputTokens: rec.uncachedInputTokens,
                outputTokens: rec.outputTokens,
                rawTotalTokens: rec.rawTotalTokens,
                effectiveTokens: rec.effectiveTokens,
                cacheCreationTokens: rec.cacheCreationTokens || 0,
                cacheCreation5mInputTokens: rec.cacheCreation5mInputTokens || 0,
                cacheCreation1hInputTokens: rec.cacheCreation1hInputTokens || 0,
              },
            ],
          ];

    for (const [mName, mStats] of byModelEntries) {
      const mKey = `${rec.provider}|${mName}`;
      const mCur = modelBuckets.get(mKey) || {
        provider: rec.provider,
        model: mName,
        sessions: 0,
        turns: 0,
        inputTokens: 0,
        cachedInputTokens: 0,
        uncachedInputTokens: 0,
        outputTokens: 0,
        rawTotalTokens: 0,
        effectiveTokens: 0,
        ...(rec.provider === "claude"
          ? {
              cacheCreationTokens: 0,
              cacheCreation5mInputTokens: 0,
              cacheCreation1hInputTokens: 0,
            }
          : {}),
      };
      mCur.sessions += 1;
      mCur.turns += mStats.turns;
      mCur.inputTokens += mStats.inputTokens;
      mCur.cachedInputTokens += mStats.cachedInputTokens;
      mCur.uncachedInputTokens += mStats.uncachedInputTokens;
      mCur.outputTokens += mStats.outputTokens;
      mCur.rawTotalTokens += mStats.rawTotalTokens;
      mCur.effectiveTokens += mStats.effectiveTokens;
      if (rec.provider === "claude") {
        mCur.cacheCreationTokens += mStats.cacheCreationTokens || 0;
        mCur.cacheCreation5mInputTokens += mStats.cacheCreation5mInputTokens || 0;
        mCur.cacheCreation1hInputTokens += mStats.cacheCreation1hInputTokens || 0;
      }
      modelBuckets.set(mKey, mCur);
    }

    if (rec.role.startsWith("coordinator:") && rec.userMessages >= coordinatorMsgWarn) {
      coordinatorBloatWarnings.push({
        provider: rec.provider,
        role: rec.role,
        userMessages: rec.userMessages,
        turns: rec.turns,
        effectiveTokens: rec.effectiveTokens,
      });
    }

    if (rec.modelSwitchZeroCacheCount > 0) {
      modelSwitchZeroCacheWarnings.push({
        provider: rec.provider,
        role: rec.role,
        model: rec.model,
        modelSwitchCount: rec.modelSwitchCount,
        modelSwitchZeroCacheCount: rec.modelSwitchZeroCacheCount,
        modelSwitchUncachedTokens: rec.modelSwitchUncachedTokens,
        turns: rec.turns,
        effectiveTokens: rec.effectiveTokens,
      });
    }

    if (
      typeof rec.firstTurnContextTokens === "number" &&
      rec.firstTurnContextTokens >= coldStartWarnTokens
    ) {
      coldStartBloatWarnings.push({
        provider: rec.provider,
        role: rec.role,
        model: rec.model,
        firstTurnContextTokens: rec.firstTurnContextTokens,
        limitTokens: coldStartWarnTokens,
        turns: rec.turns,
        effectiveTokens: rec.effectiveTokens,
      });
    }
  };

  // 1. Codex
  if (codexDir) {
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
  }

  // 2. Antigravity (agyBrainDir + orcaAgySessionsDir/<sid>/brain/<cid>, realpath 중복 차단)
  /** @type {Set<string>} */
  const seenTranscriptFiles = new Set();

  const scanAgySessionDir = (sdir) => {
    const tfPath = path.join(sdir, ".system_generated/logs/transcript.jsonl");
    if (!existsSync(tfPath)) return;
    try {
      if (statSync(tfPath).mtimeMs < cutoffMs) return;
      const canonical = realpathSync(tfPath);
      if (seenTranscriptFiles.has(canonical)) return;
      seenTranscriptFiles.add(canonical);
      const parsed = parseAntigravitySessionDir(sdir, { cutoffMs });
      if (parsed) addRecord(parsed);
    } catch {
      // 무시
    }
  };

  if (agyBrainDir && existsSync(agyBrainDir)) {
    for (const ent of readdirSync(agyBrainDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      scanAgySessionDir(path.join(agyBrainDir, ent.name));
    }
  }

  if (orcaAgySessionsDir && existsSync(orcaAgySessionsDir)) {
    for (const sidEnt of readdirSync(orcaAgySessionsDir, { withFileTypes: true })) {
      if (!sidEnt.isDirectory()) continue;
      const brainDir = path.join(orcaAgySessionsDir, sidEnt.name, "brain");
      if (!existsSync(brainDir)) continue;
      let cidEntries;
      try {
        cidEntries = readdirSync(brainDir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const cidEnt of cidEntries) {
        if (!cidEnt.isDirectory()) continue;
        scanAgySessionDir(path.join(brainDir, cidEnt.name));
      }
    }
  }

  // 3. Claude Code CLI (~/.claude/projects/**/*.jsonl)
  if (claudeProjectsDir) {
    const claudeFiles = walkFiles(claudeProjectsDir, (_f, name) => name.endsWith(".jsonl"));
    for (const clf of claudeFiles) {
      try {
        if (statSync(clf).mtimeMs < cutoffMs) continue;
        const parsed = parseClaudeSessionFile(clf, { cutoffMs });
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

  const modelBreakdown = [...modelBuckets.values()]
    .map((m) => ({
      ...m,
      cacheHitRate:
        m.inputTokens > 0 ? Number(((m.cachedInputTokens / m.inputTokens) * 100).toFixed(1)) : 0,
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
      ...(b.provider === "claude"
        ? {
            cacheCreationTokens: 0,
            cacheCreation5mInputTokens: 0,
            cacheCreation1hInputTokens: 0,
          }
        : {}),
    };
    p.sessions += b.sessions;
    p.turns += b.turns;
    p.uncachedInputTokens += b.uncachedInputTokens;
    p.cachedInputTokens += b.cachedInputTokens;
    p.outputTokens += b.outputTokens;
    p.rawTotalTokens += b.rawTotalTokens;
    p.effectiveTokens += b.effectiveTokens;
    if (b.provider === "claude") {
      p.cacheCreationTokens += b.cacheCreationTokens || 0;
      p.cacheCreation5mInputTokens += b.cacheCreation5mInputTokens || 0;
      p.cacheCreation1hInputTokens += b.cacheCreation1hInputTokens || 0;
    }
    totalsByProvider[b.provider] = p;
  }

  const promptAudit = auditBotPromptSizes(botsDir, memoryWarnBytes);
  const ledgerAudit = auditDecisionLedgers(decisionsDir);

  return {
    ok: true,
    windowDays: days,
    formula: "effectiveTokens = uncachedInput + 0.1 * cachedInput + output",
    providerFormulas: {
      antigravity: "effectiveTokens = Math.round(uncachedInput + 0.1 * cachedInput + output)",
      codex: "effectiveTokens = Math.round(uncachedInput + 0.1 * cachedInput + output)",
      claude:
        "estimated effectiveTokens = Math.round(input + 1.25 * cacheCreation + 0.1 * cacheRead + output) (5m 1.25x 추정; cacheCreation5mInputTokens · cacheCreation1hInputTokens 별도 보존)",
    },
    totalsByProvider,
    roleBreakdown,
    modelBreakdown,
    hygiene: {
      memoryWarnings: promptAudit.memoryWarnings,
      coordinatorBloatWarnings,
      modelSwitchZeroCacheWarnings,
      coldStartBloatWarnings,
      claudeSyntheticErrorCount,
      claudeSubscriptionErrorCount,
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
        providerFormulas: report.providerFormulas,
        totalsByProvider: report.totalsByProvider,
        topRoles: report.roleBreakdown.slice(0, 8),
        topModels: report.modelBreakdown.slice(0, 8),
        hygiene: report.hygiene,
      })
    );
    return;
  }
  console.log(JSON.stringify(report, null, 2));
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  pathToFileURL(
    (() => {
      try {
        return realpathSync(process.argv[1]);
      } catch {
        return path.resolve(process.argv[1]);
      }
    })()
  ).href === import.meta.url;

if (isDirectRun) {
  main();
}
