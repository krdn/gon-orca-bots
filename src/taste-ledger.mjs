#!/usr/bin/env node
/**
 * 인간의 5% 안목(Taste) 원장 및 TypeSafe Jev 루브릭 변환 모듈 (`taste-ledger.mjs`).
 *
 * 설계 목적:
 * - Human Attention 최적화: 에이전트 권장안(`agentRecommendedChoice`) 대비 소유자의 실제 선택(`ownerChoice`)과
 *   한 줄 판단 근거(`tasteSummary`)를 누적 기록한다.
 * - 암묵지의 수치화(Evaluation 연결): 원장에 등록된 `rubricCriterion`을 TypeSafe Jev `noul`(0~1 보정 확률)
 *   질문 묶음으로 즉시 변환해 다음 자율 루프의 손실 함수(Loss Function)에 편입한다.
 * - HOTL 승격 검증: 누적 일치율(`alignmentRate`)을 결정론적으로 집계해 `tier0_auto` 전환 자격을 판정한다.
 */

import { existsSync, readFileSync } from "node:fs";
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** 원장에 절대 기록할 수 없는 민감 키/값 패턴 */
const FORBIDDEN_SECRET_KEY_RE =
  /(secret|token|password|passwd|api[_-]?key|private[_-]?key|cano|account[_-]?no|acnt[_-]?prdt|order[_-]?no)/i;
const FORBIDDEN_SECRET_VALUE_RE =
  /(gho_[A-Za-z0-9_]{15,}|ghp_[A-Za-z0-9_]{15,}|sk-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,})/;

/** 허용 도메인 분류 */
export const VALID_TASTE_DOMAINS = new Set([
  "architecture",
  "operational_policy",
  "ui_ux",
  "writing_style",
  "domain_strategy",
  "general",
]);

/**
 * 객체 내부에 민감 키나 토큰 문자열이 포함됐는지 재귀 검사한다.
 * @param {unknown} node
 * @param {string} [prefix]
 */
export function assertSafeTasteEntry(node, prefix = "") {
  if (node === null || node === undefined) return;
  if (typeof node === "string") {
    if (FORBIDDEN_SECRET_VALUE_RE.test(node)) {
      throw new Error(`보안 경계 위반: '${prefix || "value"}'에 민감 토큰 패턴이 포함돼 기록할 수 없습니다.`);
    }
    return;
  }
  if (typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach((item, idx) => assertSafeTasteEntry(item, `${prefix}[${idx}]`));
    return;
  }
  for (const [k, v] of Object.entries(node)) {
    const fullPath = prefix ? `${prefix}.${k}` : k;
    if (FORBIDDEN_SECRET_KEY_RE.test(k)) {
      throw new Error(`보안 경계 위반: 민감 키('${fullPath}')는 Taste 원장에 저장할 수 없습니다.`);
    }
    assertSafeTasteEntry(v, fullPath);
  }
}

/**
 * 루브릭 기준(`rubricCriterion`) 객체를 검증하고 정규화한다.
 * @param {unknown} raw
 * @returns {{ id: string, question: string, positiveCriteria: string, negativeCriteria: string, weight: number } | null}
 */
export function normalizeRubricCriterion(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = /** @type {Record<string, unknown>} */ (raw);
  const idRaw = typeof obj.id === "string" ? obj.id.trim() : "";
  const question = typeof obj.question === "string" ? obj.question.trim() : "";
  const positiveCriteria =
    typeof obj.positiveCriteria === "string" ? obj.positiveCriteria.trim() : "";
  const negativeCriteria =
    typeof obj.negativeCriteria === "string" ? obj.negativeCriteria.trim() : "";

  if (!idRaw || !/^[a-zA-Z0-9_-]{2,64}$/.test(idRaw)) {
    throw new Error(
      `rubricCriterion.id는 영문·숫자·밑줄·하이픈 2~64자여야 합니다: '${idRaw}'`
    );
  }
  if (!question || !positiveCriteria || !negativeCriteria) {
    throw new Error(
      "rubricCriterion에는 question, positiveCriteria, negativeCriteria 문자열이 모두 필요합니다."
    );
  }

  const weight =
    typeof obj.weight === "number" && Number.isFinite(obj.weight) && obj.weight > 0
      ? obj.weight
      : 1.0;

  return {
    id: idRaw,
    question,
    positiveCriteria,
    negativeCriteria,
    weight,
  };
}

/**
 * 단일 Taste 결정 입력 객체를 검증하고 정규화한다.
 * @param {Record<string, unknown>} entry
 * @param {Date} [now]
 */
export function normalizeTasteEntry(entry, now = new Date()) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error("Taste 원장 항목은 비어 있지 않은 객체여야 합니다.");
  }

  assertSafeTasteEntry(entry);

  const caseId = typeof entry.caseId === "string" ? entry.caseId.trim() : "";
  if (!caseId) throw new Error("caseId가 누락됐습니다.");

  const ownerChoice = typeof entry.ownerChoice === "string" ? entry.ownerChoice.trim() : "";
  if (!ownerChoice) throw new Error("ownerChoice(소유자 최종 선택)가 누락됐습니다.");

  const project =
    typeof entry.project === "string" && entry.project.trim() ? entry.project.trim() : "global";
  const rawDomain =
    typeof entry.domain === "string" && entry.domain.trim() ? entry.domain.trim() : "general";
  const domain = VALID_TASTE_DOMAINS.has(rawDomain) ? rawDomain : "general";

  const agentRecommendedChoice =
    typeof entry.agentRecommendedChoice === "string" && entry.agentRecommendedChoice.trim()
      ? entry.agentRecommendedChoice.trim()
      : null;

  const tier =
    typeof entry.tier === "string" && /^TIER_[012]$/.test(entry.tier.trim())
      ? entry.tier.trim()
      : "TIER_1";

  const aligned =
    agentRecommendedChoice !== null ? agentRecommendedChoice === ownerChoice : null;

  const tasteSummary =
    typeof entry.tasteSummary === "string" && entry.tasteSummary.trim()
      ? entry.tasteSummary.trim()
      : "";

  const rubricCriterion = entry.rubricCriterion
    ? normalizeRubricCriterion(entry.rubricCriterion)
    : null;

  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  const loggedAtKst = `${kst.toISOString().slice(0, 19)}+09:00`;

  return {
    loggedAtKst,
    caseId,
    project,
    domain,
    tier,
    agentRecommendedChoice,
    ownerChoice,
    aligned,
    tasteSummary,
    rubricCriterion,
  };
}

/**
 * 소유자 Taste 결정을 JSONL 파일에 1줄 추가한다.
 * @param {string} ledgerPath
 * @param {Record<string, unknown>} entry
 * @param {Date} [now]
 */
export async function recordTasteDecision(ledgerPath, entry, now = new Date()) {
  const normalized = normalizeTasteEntry(entry, now);
  await mkdir(path.dirname(path.resolve(ledgerPath)), { recursive: true });
  await appendFile(ledgerPath, `${JSON.stringify(normalized)}\n`, "utf8");
  return normalized;
}

/**
 * JSONL 원장에서 전체 Taste 기록을 로드한다(파일이 없으면 빈 배열 반환).
 * @param {string} ledgerPath
 * @returns {ReturnType<typeof normalizeTasteEntry>[]}
 */
export function loadTasteEntries(ledgerPath) {
  const resolved = path.resolve(ledgerPath);
  if (!existsSync(resolved)) return [];
  const raw = readFileSync(resolved, "utf8").trim();
  if (!raw) return [];

  const entries = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      // 동시 기록 중 끊긴 비정상 행이 있어도 전체 통계를 중단시키지 않는다.
    }
  }
  return entries;
}

/**
 * 누적 Taste 원장의 에이전트-소유자 일치율 및 HOTL `tier0_auto` 전환 자격을 산출한다.
 *
 * @param {Array<Record<string, any>>} entries
 * @param {{ minCases?: number, minAlignmentRate?: number, project?: string }} [options]
 */
export function computeAlignmentStats(entries, options = {}) {
  const minCases = options.minCases ?? 10;
  const minAlignmentRate = options.minAlignmentRate ?? 0.85;
  const projectFilter = options.project ? options.project.trim() : null;

  const filtered = Array.isArray(entries)
    ? entries.filter((e) => !projectFilter || e.project === projectFilter || e.project === "global")
    : [];

  let comparable = 0;
  let alignedCount = 0;
  let overriddenCount = 0;
  /** @type {Record<string, { comparable: number, aligned: number }>} */
  const byDomain = {};

  for (const item of filtered) {
    const dom = item.domain || "general";
    if (!byDomain[dom]) byDomain[dom] = { comparable: 0, aligned: 0 };
    if (typeof item.aligned === "boolean") {
      comparable += 1;
      byDomain[dom].comparable += 1;
      if (item.aligned) {
        alignedCount += 1;
        byDomain[dom].aligned += 1;
      } else {
        overriddenCount += 1;
      }
    }
  }

  const alignmentRate = comparable > 0 ? +(alignedCount / comparable).toFixed(4) : null;
  const eligibleForTier0Auto =
    comparable >= minCases && alignmentRate !== null && alignmentRate >= minAlignmentRate;

  return {
    totalEntries: filtered.length,
    comparable,
    alignedCount,
    overriddenCount,
    alignmentRate,
    minCases,
    minAlignmentRate,
    eligibleForTier0Auto,
    byDomain,
  };
}

/**
 * 원장에 축적된 `rubricCriterion` 항목들을 TypeSafe Jev `noul` 평가 질문 묶음과 가중치 맵으로 변환한다.
 * 동일한 `criterion.id`가 여러 번 기록된 경우 가장 최신 기준이 이전 기준을 덮어쓴다.
 *
 * @param {Array<Record<string, any>>} entries
 * @param {{ project?: string, domain?: string }} [filter]
 * @returns {{
 *   questions: Record<string, { type: "noul", instructions: string, criteria: { true: string, false: string } }>,
 *   weights: Record<string, number>,
 *   count: number,
 * }}
 */
export function buildTasteRubricQuestions(entries, filter = {}) {
  const projectFilter = filter.project ? filter.project.trim() : null;
  const domainFilter = filter.domain ? filter.domain.trim() : null;

  /** @type {Map<string, { id: string, question: string, positiveCriteria: string, negativeCriteria: string, weight: number }>} */
  const latestById = new Map();

  if (Array.isArray(entries)) {
    for (const item of entries) {
      if (projectFilter && item.project !== projectFilter && item.project !== "global") continue;
      if (domainFilter && item.domain !== domainFilter) continue;
      if (!item.rubricCriterion) continue;
      const c = normalizeRubricCriterion(item.rubricCriterion);
      if (c) latestById.set(c.id, c);
    }
  }

  /** @type {Record<string, { type: "noul", instructions: string, criteria: { true: string, false: string } }>} */
  const questions = {};
  /** @type {Record<string, number>} */
  const weights = {};

  for (const [id, c] of latestById.entries()) {
    const key = id.startsWith("taste_") ? id : `taste_${id}`;
    questions[key] = {
      type: "noul",
      instructions: c.question,
      criteria: {
        true: c.positiveCriteria,
        false: c.negativeCriteria,
      },
    };
    weights[key] = c.weight;
  }

  return {
    questions,
    weights,
    count: Object.keys(questions).length,
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help") || args.length === 0) {
    console.log(
      "사용법:\n  taste-ledger.mjs stats --ledger <경로> [--project <이름>]\n  taste-ledger.mjs export-jev --ledger <경로> [--project <이름>] [--domain <도메인>]\n  taste-ledger.mjs record --ledger <경로> --entry '<JSON>'"
    );
    return;
  }

  const sub = args[0];
  const getOpt = (flag) => {
    const idx = args.indexOf(flag);
    return idx !== -1 && args[idx + 1] ? args[idx + 1] : undefined;
  };

  const ledgerPath = getOpt("--ledger");
  if (!ledgerPath) {
    throw new Error("--ledger <파일경로> 옵션이 필요합니다.");
  }

  if (sub === "record") {
    const rawEntry = getOpt("--entry");
    if (!rawEntry) throw new Error("--entry '<JSON>' 옵션이 필요합니다.");
    const saved = await recordTasteDecision(ledgerPath, JSON.parse(rawEntry));
    console.log(JSON.stringify({ ok: true, entry: saved }, null, 2));
    return;
  }

  const entries = loadTasteEntries(ledgerPath);
  if (sub === "stats") {
    console.log(
      JSON.stringify(computeAlignmentStats(entries, { project: getOpt("--project") }), null, 2)
    );
    return;
  }
  if (sub === "export-jev") {
    console.log(
      JSON.stringify(
        buildTasteRubricQuestions(entries, {
          project: getOpt("--project"),
          domain: getOpt("--domain"),
        }),
        null,
        2
      )
    );
    return;
  }

  throw new Error(`지원하지 않는 하위 명령입니다: ${sub}`);
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
