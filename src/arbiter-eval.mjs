#!/usr/bin/env node
import { appendFileSync, existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
/**
 * 전 프로젝트 공용 판단 봇(decision-arbiter) Stage 3: 결정론적 합의 판정기 & 감사 로그 기록기.
 *
 * 역할:
 * - 블라인드 패널(Gemini 4 Carbon / Neon XHigh × Claude Opus 5.5 / Sonnet 5.5; 레거시 argon-4·astra-6.2 원장 호환)의 구조화 JSON을 합산해 최종 판정을 산출한다.
 * - 확신도 편차를 피하기 위해 평균 확신도가 아닌 선택지 일치·보수적 Tier 최대값·근거 공백 기준으로 판정한다.
 * - 소수 의견의 반대 논거는 절대 버리지 않고 보존한다.
 */

import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** 원장 기록 시 보존할 최상위 메타데이터 화이트리스트 */
export const DECISION_LOG_META_KEYS = Object.freeze([
  "caseId",
  "case_id",
  "project",
  "repo",
  "repoNamespace",
  "canonicalRepoKey",
  "policyVersion",
  "sourceBot",
  "sourceMessageId",
  "sourceItemId",
  "itemId",
  "subject",
  "advisoryOnly",
  "prNumber",
  "headSha",
  "patchId",
  "prs",
  "riskClass",
  "derivedRiskClass",
  "riskClassOverridden",
  "sameFamilyFallback",
  "degradedSameFamilyAudit",
  "warningTag",
  "reviewerFamily",
]);

const TIER_RANK = Object.freeze({
  TIER_0: 0,
  TIER_1: 1,
  TIER_2: 2,
});

const VALID_TIERS = new Set(Object.keys(TIER_RANK));
const VALID_MODES = new Set(["shadow", "tier0_auto", "delegated"]);

/**
 * 여러 Tier 중 가장 보수적인(높은) Tier를 반환한다.
 * @param {...string} tiers
 * @returns {"TIER_0" | "TIER_1" | "TIER_2"}
 */
export function maxTier(...tiers) {
  let highest = "TIER_0";
  for (const tier of tiers) {
    if (typeof tier === "string" && VALID_TIERS.has(tier) && TIER_RANK[tier] > TIER_RANK[highest]) {
      highest = /** @type {"TIER_0" | "TIER_1" | "TIER_2"} */ (tier);
    }
  }
  return highest;
}

/**
 * 패널 단일 결정 레코드 스키마를 검증하고 정규화한다.
 * @param {any} entry
 * @param {string} label
 */
function normalizePanelDecision(entry, label) {
  if (!entry || typeof entry !== "object") {
    throw new Error(`${label} 판정 객체가 비어 있습니다.`);
  }
  const panelist = typeof entry.panelist === "string" ? entry.panelist.trim() : "";
  if (!panelist) {
    throw new Error(`${label}의 panelist 식별자가 누락됐습니다.`);
  }
  // decisions[0] 중첩 스키마와 평탄 스키마 모두에서 case_id 및 필드를 추출한다.
  const nested =
    Array.isArray(entry.decisions) && entry.decisions[0] && typeof entry.decisions[0] === "object"
      ? entry.decisions[0]
      : entry;

  const caseIdRaw = nested.case_id ?? nested.caseId ?? entry.case_id ?? entry.caseId ?? "";
  const caseId = typeof caseIdRaw === "string" ? caseIdRaw.trim() : "";

  const choice = typeof nested.choice === "string" ? nested.choice.trim() : "";
  if (!choice) throw new Error(`${label}의 choice가 누락됐습니다.`);

  const tier = typeof nested.recommended_tier === "string" ? nested.recommended_tier.trim() : "";
  if (!VALID_TIERS.has(tier)) {
    throw new Error(`${label}의 recommended_tier가 유효하지 않습니다: ${String(nested.recommended_tier)}`);
  }

  const confidence =
    typeof nested.confidence === "number" &&
    Number.isFinite(nested.confidence) &&
    nested.confidence >= 0 &&
    nested.confidence <= 1
      ? nested.confidence
      : null;

  const toStringList = (val) =>
    Array.isArray(val)
      ? val
          .filter((item) => typeof item === "string" && item.trim().length > 0)
          .map((item) => item.trim())
      : [];

  return {
    panelist,
    caseId,
    choice,
    confidence,
    recommended_tier: /** @type {"TIER_0" | "TIER_1" | "TIER_2"} */ (tier),
    rationale: typeof nested.rationale === "string" ? nested.rationale.trim() : "",
    must_have_conditions: toStringList(nested.must_have_conditions),
    strongest_counterargument:
      typeof nested.strongest_counterargument === "string"
        ? nested.strongest_counterargument.trim()
        : "",
    evidence_gaps: toStringList(nested.evidence_gaps),
  };
}

/**
 * 문자열 배열의 중복을 제거하며 순서를 보존한다.
 * @param {string[]} items
 * @returns {string[]}
 */
function dedupe(items) {
  return [...new Set(items.filter(Boolean))];
}

/**
 * 블라인드 패널 판정 결과를 결정론적으로 평가한다.
 *
 * @param {{
 *   gateTier: "TIER_0" | "TIER_1" | "TIER_2",
 *   panelA: Record<string, unknown>,
 *   panelB: Record<string, unknown>,
 *   panelC?: Record<string, unknown> | null,
 *   mode?: "shadow" | "tier0_auto" | "delegated",
 *   delegatedAllowed?: boolean,
 * }} input
 */
export function evaluatePanel(input) {
  const mode = input.mode ?? "shadow";
  if (!VALID_MODES.has(mode)) {
    throw new Error(`유효하지 않은 mode입니다: ${String(mode)}`);
  }
  const delegatedAllowed = Boolean(input.delegatedAllowed);

  if (!VALID_TIERS.has(input.gateTier)) {
    throw new Error(`gateTier가 유효하지 않습니다: ${String(input.gateTier)}`);
  }

  const a = normalizePanelDecision(input.panelA, "panelA");
  const b = normalizePanelDecision(input.panelB, "panelB");
  if (a.panelist.toLowerCase() === b.panelist.toLowerCase()) {
    throw new Error(`독립 패널 위반: panelA와 panelB의 panelist 식별자가 동일합니다(${a.panelist}).`);
  }
  const expectedCaseIdRaw = /** @type {any} */ (input).caseId ?? /** @type {any} */ (input).case_id ?? "";
  const expectedCaseId = typeof expectedCaseIdRaw === "string" ? expectedCaseIdRaw.trim() : "";
  if (a.caseId && b.caseId && a.caseId !== b.caseId) {
    throw new Error(
      `사건 결속 위반(case_id 불일치): panelA(${a.caseId}) !== panelB(${b.caseId})`
    );
  }
  if (expectedCaseId && ((a.caseId && a.caseId !== expectedCaseId) || (b.caseId && b.caseId !== expectedCaseId))) {
    throw new Error(
      `사건 결속 위반: 패널 case_id(${a.caseId || b.caseId})가 요청 caseId(${expectedCaseId})와 일치하지 않습니다.`
    );
  }
  const c = input.panelC ? normalizePanelDecision(input.panelC, "panelC") : null;

  const panels = c ? [a, b, c] : [a, b];
  const effectiveTier = maxTier(input.gateTier, ...panels.map((p) => p.recommended_tier));
  const mergedConditions = dedupe(panels.flatMap((p) => p.must_have_conditions));
  const mergedGaps = dedupe(panels.flatMap((p) => p.evidence_gaps));
  const counterarguments = panels
    .filter((p) => p.strongest_counterargument)
    .map((p) => ({ panelist: p.panelist, choice: p.choice, text: p.strongest_counterargument }));

  // 규칙 1: TIER_2 (Hard Gate)는 합의 여부와 무관하게 무조건 소유자 승인 잠금
  if (effectiveTier === "TIER_2") {
    return {
      verdict: "LOCK_OWNER_APPROVAL_ONLY",
      consensus: a.choice === b.choice ? "UNANIMOUS_2" : c ? "SPLIT_3" : "DISAGREE_2",
      recommendedChoice: a.choice === b.choice ? a.choice : null,
      effectiveTier,
      autoApproved: false,
      needsTiebreaker: false,
      requiresUserApproval: true,
      mode,
      reason: "TIER_2 Hard Gate 영역은 자동 결정이 영구 금지돼 소유자 사전 승인이 필요합니다.",
      mustHaveConditions: mergedConditions,
      evidenceGaps: mergedGaps,
      counterarguments,
    };
  }

  // 규칙 2: 2인 만장일치 (A === B)
  if (a.choice === b.choice) {
    const canAutoTier0 =
      mode !== "shadow" && effectiveTier === "TIER_0" && mergedGaps.length === 0;
    const canAutoDelegatedTier1 =
      mode === "delegated" && effectiveTier === "TIER_1" && delegatedAllowed && mergedGaps.length === 0;

    if (canAutoTier0 || canAutoDelegatedTier1) {
      return {
        verdict: canAutoTier0 ? "AUTO_APPROVE_TIER_0" : "AUTO_APPROVE_DELEGATED_TIER_1",
        consensus: "UNANIMOUS_2",
        recommendedChoice: a.choice,
        effectiveTier,
        autoApproved: true,
        needsTiebreaker: false,
        requiresUserApproval: false,
        mode,
        reason: "블라인드 2인 패널 만장일치 및 근거 공백 0건으로 1차 자동 확정 조건을 충족했습니다.",
        mustHaveConditions: mergedConditions,
        evidenceGaps: mergedGaps,
        counterarguments,
      };
    }

    return {
      verdict: "RECOMMEND_TO_OWNER",
      consensus: "UNANIMOUS_2",
      recommendedChoice: a.choice,
      effectiveTier,
      autoApproved: false,
      needsTiebreaker: false,
      requiresUserApproval: true,
      mode,
      reason:
        mode === "shadow"
          ? "Shadow 모드(권장 전용)이므로 만장일치 권장안과 반대 논거를 소유자 확인용으로 제시합니다."
          : mergedGaps.length > 0
            ? "만장일치이나 근거 공백(evidence_gaps)이 남아 소유자 확인이 필요합니다."
            : "TIER_1 정책 결정이므로 만장일치 권장안을 소유자 원클릭 승인용으로 압축 제시합니다.",
      mustHaveConditions: mergedConditions,
      evidenceGaps: mergedGaps,
      counterarguments,
    };
  }

  // 규칙 3: A !== B 불일치 -> 제3 타이브레이커 호출 없이 즉시 양측 논거를 보존해 Fail-Closed로 소유자에게 회부
  if (!c) {
    return {
      verdict: "ESCALATE_OWNER_SPLIT",
      consensus: "DISAGREE_2",
      recommendedChoice: null,
      effectiveTier,
      autoApproved: false,
      needsTiebreaker: false,
      requiresUserApproval: true,
      mode,
      reason: `블라인드 2인 패널 불일치(${a.panelist}=${a.choice} vs ${b.panelist}=${b.choice}) — 단일 계열 편향과 추가 워커 비용을 막기 위해 양측 논거를 그대로 소유자 최종 판단에 회부합니다.`,
      mustHaveConditions: mergedConditions,
      evidenceGaps: mergedGaps,
      counterarguments,
    };
  }

  // 규칙 4: 3인 투표 집계 (2:1 또는 1:1:1) — 불일치가 있었던 건은 Fail-Closed로 소유자 에스컬레이션
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const p of panels) {
    counts.set(p.choice, (counts.get(p.choice) ?? 0) + 1);
  }
  const sorted = [...counts.entries()].sort((x, y) => y[1] - x[1]);
  const [topChoice, topCount] = sorted[0];
  const hasMajority = topCount >= 2;

  return {
    verdict: "ESCALATE_OWNER_SPLIT",
    consensus: hasMajority ? "MAJORITY_2_OF_3" : "THREE_WAY_SPLIT",
    recommendedChoice: hasMajority ? topChoice : null,
    effectiveTier,
    autoApproved: false,
    needsTiebreaker: false,
    requiresUserApproval: true,
    mode,
    reason: hasMajority
      ? `3인 패널 2:1 다수결(${topChoice})이나 소수 반론이 존재해 Fail-Closed로 소유자 최종 판단에 회부합니다.`
      : "3인 패널이 3갈래(1:1:1)로 분열돼 자동 추천 없이 전체 쟁점을 소유자에게 회부합니다.",
    mustHaveConditions: mergedConditions,
    evidenceGaps: mergedGaps,
    counterarguments,
  };
}

/**
 * 결정 감사 로그를 월별 JSONL 파일(`YYYY-MM.jsonl`)에 추가 기록한다.
 * @param {string} logDir - 로그 디렉터리 경로
 * @param {Record<string, unknown>} record - 기록할 결정 객체(비밀값 제외)
 * @param {Date} [now] - 기준 시각(테스트 주입용)
 * @returns {Promise<string>} 기록된 파일 경로
 */
export async function appendDecisionLog(logDir, record, now = new Date()) {
  await mkdir(logDir, { recursive: true });
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  const ym = kst.toISOString().slice(0, 7);
  const filePath = path.join(logDir, `${ym}.jsonl`);
  const line = `${JSON.stringify({ loggedAtKst: `${kst.toISOString().slice(0, 19)}+09:00`, ...record })}\n`;
  await appendFile(filePath, line, "utf8");
  return filePath;
}

/**
 * 결정 감사 로그를 월별 JSONL 파일(`YYYY-MM.jsonl`)에 동기 추가 기록한다(심볼릭 링크 차단).
 * @param {string} logDir - 로그 디렉터리 경로
 * @param {Record<string, unknown>} record - 기록할 결정 객체(비밀값 제외)
 * @param {Date} [now] - 기준 시각(테스트 주입용)
 * @returns {string} 기록된 파일 경로
 */
export function appendDecisionLogSync(logDir, record, now = new Date()) {
  const resolvedDir = path.resolve(logDir);
  if (existsSync(resolvedDir)) {
    const dirStat = lstatSync(resolvedDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error(`보안 차단: 원장 디렉터리가 심볼릭 링크이거나 디렉터리가 아닙니다: ${resolvedDir}`);
    }
  } else {
    mkdirSync(resolvedDir, { recursive: true });
  }
  const effectiveNow = now instanceof Date && Number.isFinite(now.getTime()) ? now : new Date();
  const kst = new Date(effectiveNow.getTime() + 9 * 60 * 60 * 1000);
  const ym = kst.toISOString().slice(0, 7);
  const filePath = path.join(resolvedDir, `${ym}.jsonl`);
  if (existsSync(filePath) && lstatSync(filePath).isSymbolicLink()) {
    throw new Error(`보안 차단: 원장 파일이 심볼릭 링크입니다: ${filePath}`);
  }
  const line = `${JSON.stringify({ loggedAtKst: `${kst.toISOString().slice(0, 19)}+09:00`, ...record })}\n`;
  appendFileSync(filePath, line, "utf8");
  return filePath;
}

/**
 * 입력 패킷에서 원장 기록용 메타데이터 화이트리스트 필드를 추출한다.
 * @param {Record<string, any>} parsed
 * @returns {Record<string, unknown>}
 */
export function extractDecisionLogMeta(parsed) {
  /** @type {Record<string, unknown>} */
  const meta = {};
  if (!parsed || typeof parsed !== "object") return meta;
  for (const k of DECISION_LOG_META_KEYS) {
    if (parsed[k] !== undefined) meta[k] = parsed[k];
  }
  if (
    meta.reviewerFamily === undefined &&
    typeof parsed.heteroAudit?.reviewerFamily === "string" &&
    parsed.heteroAudit.reviewerFamily.trim()
  ) {
    meta.reviewerFamily = parsed.heteroAudit.reviewerFamily.trim().toLowerCase();
  }
  return meta;
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help")) {
    console.log(
      "사용법: arbiter-eval.mjs [--file <input.json>] [--append-log <결정원장디렉터리>] [--compact]"
    );
    return;
  }
  const compact = args.includes("--compact");
  const fileIdx = args.indexOf("--file");
  const logIdx = args.indexOf("--append-log");
  const appendLogDir = logIdx !== -1 && args[logIdx + 1] ? args[logIdx + 1] : null;

  let raw = "";
  if (fileIdx !== -1 && args[fileIdx + 1]) {
    raw = await readFile(args[fileIdx + 1], "utf8");
  } else {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    raw = Buffer.concat(chunks).toString("utf8");
  }
  const parsed = JSON.parse(raw);
  const verdict = evaluatePanel(parsed);

  if (appendLogDir) {
    const meta = extractDecisionLogMeta(parsed);
    await appendDecisionLog(appendLogDir, { ...meta, stage3: verdict });
  }

  console.log(compact ? JSON.stringify(verdict) : JSON.stringify(verdict, null, 2));
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  pathToFileURL((() => { try { return realpathSync(process.argv[1]); } catch { return path.resolve(process.argv[1]); } })()).href === import.meta.url;

if (isDirectRun) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
