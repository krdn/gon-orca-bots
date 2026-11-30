#!/usr/bin/env node
/**
 * 인간의 5% 안목(Taste) 원장 및 2단계 계층형 TypeSafe Jev 루브릭 변환 모듈 (`taste-ledger.mjs`).
 *
 * 설계 목적 및 v2.0 교차 감사 보완:
 * - Human Attention 최적화: 에이전트 권장안(`agentRecommendedChoice`) 대비 소유자의 실제 선택(`ownerChoice`)과
 *   한 줄 판단 근거(`tasteSummary`)를 누적 기록한다.
 * - 2단계 계층 병합 (`global` → `<project>`): 원장 기록 순서와 무관하게 `global` 최신 리비전을 먼저 깔고
 *   대상 `<project>`의 최신 리비전으로 덮어쓴다(`locked: true`인 전역 안전 기준은 비활성화·내용 변조 불가, 가중치 상향만 허용).
 * - ID 정규화 & 가중치 클램핑: `foo`와 `taste_foo` 충돌을 막고 가중치를 `[0.1, 3.0]`으로 제한하며 `disabled: true` 삭제 표식을 지원한다.
 */

import {existsSync, readFileSync, realpathSync} from "node:fs";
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

/** 가중치 허용 범위 */
export const MIN_RUBRIC_WEIGHT = 0.1;
export const MAX_RUBRIC_WEIGHT = 3.0;

/**
 * 루브릭 ID에서 중복 `taste_` 접두사를 제거해 정규 기본 ID를 반환한다.
 * @param {string} rawId
 * @returns {string}
 */
export function canonicalizeCriterionId(rawId) {
  const trimmed = String(rawId || "").trim();
  return trimmed.startsWith("taste_") ? trimmed.slice("taste_".length) : trimmed;
}

/**
 * 객체 내부에 민감 키나 토큰 문자열이 포함됐는지 재귀 검사한다.
 * @param {unknown} node
 * @param {string} [prefix]
 */
export function assertSafeTasteEntry(node, prefix = "") {
  if (node === null || node === undefined) return;
  if (typeof node === "string") {
    if (FORBIDDEN_SECRET_VALUE_RE.test(node)) {
      throw new Error(
        `보안 경계 위반: '${prefix || "value"}'에 민감 토큰 패턴이 포함돼 기록할 수 없습니다.`
      );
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
 * `disabled: true` 비활성화 툼스톤 항목은 질문 문구 없이 `id`만으로 생성할 수 있다.
 *
 * @param {unknown} raw
 * @returns {{
 *   id: string,
 *   question: string,
 *   positiveCriteria: string,
 *   negativeCriteria: string,
 *   weight: number,
 *   disabled: boolean,
 *   locked: boolean,
 * } | null}
 */
export function normalizeRubricCriterion(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = /** @type {Record<string, unknown>} */ (raw);
  const idClean = canonicalizeCriterionId(typeof obj.id === "string" ? obj.id : "");
  const disabled = obj.disabled === true;
  const locked = obj.locked === true;

  if (!idClean || !/^[a-zA-Z0-9_-]{2,64}$/.test(idClean)) {
    throw new Error(
      `rubricCriterion.id는 영문·숫자·밑줄·하이픈 2~64자여야 합니다: '${String(obj.id || "")}'`
    );
  }

  const question = typeof obj.question === "string" ? obj.question.trim() : "";
  const positiveCriteria =
    typeof obj.positiveCriteria === "string" ? obj.positiveCriteria.trim() : "";
  const negativeCriteria =
    typeof obj.negativeCriteria === "string" ? obj.negativeCriteria.trim() : "";

  if (!disabled && (!question || !positiveCriteria || !negativeCriteria)) {
    throw new Error(
      "활성 rubricCriterion에는 question, positiveCriteria, negativeCriteria 문자열이 모두 필요합니다."
    );
  }

  const rawWeight =
    typeof obj.weight === "number" && Number.isFinite(obj.weight) && obj.weight > 0
      ? obj.weight
      : 1.0;
  const weight = +Math.min(MAX_RUBRIC_WEIGHT, Math.max(MIN_RUBRIC_WEIGHT, rawWeight)).toFixed(4);

  return {
    id: idClean,
    question,
    positiveCriteria,
    negativeCriteria,
    weight,
    disabled,
    locked,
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
    typeof entry.project === "string" && entry.project.trim()
      ? entry.project.trim().toLowerCase()
      : "global";
  const rawDomain =
    typeof entry.domain === "string" && entry.domain.trim() ? entry.domain.trim() : "general";
  const domain = VALID_TASTE_DOMAINS.has(rawDomain) ? rawDomain : "general";

  const source =
    typeof entry.source === "string" && entry.source.trim() ? entry.source.trim() : "owner";
  if (entry.rubricCriterion && source !== "owner" && source !== "seed") {
    throw new Error(`루브릭 생성은 소유자 승인 출처(source='owner'|'seed')만 허용됩니다: '${source}'`);
  }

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
    source,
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
 * @param {{
 *   minCases?: number,
 *   minAlignmentRate?: number,
 *   project?: string,
 *   excludeGlobalFromEligibility?: boolean,
 * }} [options]
 */
export function computeAlignmentStats(entries, options = {}) {
  const minCases = options.minCases ?? 10;
  const minAlignmentRate = options.minAlignmentRate ?? 0.85;
  const projectFilter = options.project ? options.project.trim().toLowerCase() : null;
  const excludeGlobal = Boolean(options.excludeGlobalFromEligibility && projectFilter);

  const filtered = Array.isArray(entries)
    ? entries.filter((e) => {
        const p = typeof e.project === "string" ? e.project.trim().toLowerCase() : "legacy-unscoped";
        if (!projectFilter) return true;
        if (excludeGlobal) return p === projectFilter;
        return p === projectFilter || p === "global";
      })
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
 * 원장에 축적된 `rubricCriterion` 항목들을 2단계 계층 병합(`global` → `<project>`)으로
 * TypeSafe Jev `noul` 평가 질문 묶음과 가중치 맵으로 변환한다.
 *
 * - 원장 기록 순서상 나중에 추가된 `global` 행이 프로젝트 전용 오버라이드를 덮어쓰지 못하도록 보장한다.
 * - `locked: true`인 전역 안전 기준은 프로젝트 레벨에서 `disabled`하거나 질문을 변조할 수 없으며 가중치 상향만 허용한다.
 *
 * @param {Array<Record<string, any>>} entries
 * @param {{ project?: string, domain?: string, strictGlobalOnly?: boolean }} [filter]
 * @returns {{
 *   questions: Record<string, { type: "noul", instructions: string, criteria: { true: string, false: string } }>,
 *   weights: Record<string, number>,
 *   sources: Record<string, string>,
 *   count: number,
 * }}
 */
export function buildTasteRubricQuestions(entries, filter = {}) {
  const projectFilter = filter.project ? filter.project.trim().toLowerCase() : null;
  const domainFilter = filter.domain ? filter.domain.trim() : null;
  const strictGlobalOnly = Boolean(filter.strictGlobalOnly && !projectFilter);

  /** @type {Map<string, ReturnType<typeof normalizeRubricCriterion> & { scope: string }>} */
  const globalLatest = new Map();
  /** @type {Map<string, ReturnType<typeof normalizeRubricCriterion> & { scope: string }>} */
  const projectLatest = new Map();

  if (Array.isArray(entries)) {
    for (const item of entries) {
      if (!item || typeof item !== "object") continue;
      if (domainFilter && item.domain !== domainFilter) continue;
      if (!item.rubricCriterion) continue;

      // project 필드가 아예 누락된 불명확 레거시 행은 타 프로젝트 오염 방지를 위해 제외
      const rawProj = typeof item.project === "string" ? item.project.trim().toLowerCase() : "";
      if (!rawProj) continue;

      const c = normalizeRubricCriterion(item.rubricCriterion);
      if (!c) continue;

      if (rawProj === "global") {
        const prev = globalLatest.get(c.id);
        if (prev?.locked && c.disabled) {
          continue;
        }
        globalLatest.set(c.id, { ...c, locked: Boolean(prev?.locked || c.locked), scope: "global" });
      } else if (projectFilter ? rawProj === projectFilter : !strictGlobalOnly) {
        projectLatest.set(c.id, { ...c, scope: rawProj });
      }
    }
  }

  // 1단계: global 활성 기준 배치
  /** @type {Map<string, NonNullable<ReturnType<typeof normalizeRubricCriterion>> & { scope: string }>} */
  const merged = new Map();
  for (const [id, g] of globalLatest.entries()) {
    if (!g.disabled) {
      merged.set(id, g);
    }
  }

  // 2단계: project 기준을 위에 덮어쓰기 (단, global locked 항목은 보호)
  for (const [id, p] of projectLatest.entries()) {
    const existingGlobal = globalLatest.get(id);
    if (existingGlobal?.locked) {
      // 잠긴 전역 안전 기준은 비활성화·문구 변조를 거부하고 가중치 상향만 반영
      if (!existingGlobal.disabled) {
        merged.set(id, {
          ...existingGlobal,
          weight: Math.max(existingGlobal.weight, p.weight),
          scope: "global(locked)",
        });
      }
      continue;
    }

    if (p.disabled) {
      merged.delete(id);
    } else {
      merged.set(id, p);
    }
  }

  /** @type {Record<string, { type: "noul", instructions: string, criteria: { true: string, false: string } }>} */
  const questions = {};
  /** @type {Record<string, number>} */
  const weights = {};
  /** @type {Record<string, string>} */
  const sources = {};

  for (const [id, c] of merged.entries()) {
    const key = `taste_${id}`;
    questions[key] = {
      type: "noul",
      instructions: c.question,
      criteria: {
        true: c.positiveCriteria,
        false: c.negativeCriteria,
      },
    };
    weights[key] = c.weight;
    sources[key] = c.scope;
  }

  return {
    questions,
    weights,
    sources,
    count: Object.keys(questions).length,
  };
}

/**
 * 원장 파일 경로에서 `global` + `<project>` 2단계 병합 루브릭을 즉시 로드한다.
 * (`project` 미지정 시 다른 프로젝트 전용 규칙이 섞이지 않도록 `global`만 반환)
 *
 * @param {string} ledgerPath
 * @param {{ project?: string, domain?: string }} [options]
 */
export function loadMergedTasteRubric(ledgerPath, options = {}) {
  const entries = loadTasteEntries(ledgerPath);
  return buildTasteRubricQuestions(entries, {
    project: options.project,
    domain: options.domain,
    strictGlobalOnly: !options.project,
  });
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help") || args.length === 0) {
    console.log(
      "사용법:\n  taste-ledger.mjs stats --ledger <경로> [--project <이름>] [--exclude-global]\n  taste-ledger.mjs export-jev --ledger <경로> [--project <이름>] [--domain <도메인>]\n  taste-ledger.mjs record --ledger <경로> --entry '<JSON>'"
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
      JSON.stringify(
        computeAlignmentStats(entries, {
          project: getOpt("--project"),
          excludeGlobalFromEligibility: args.includes("--exclude-global"),
        }),
        null,
        2
      )
    );
    return;
  }
  if (sub === "export-jev") {
    const proj = getOpt("--project");
    console.log(
      JSON.stringify(
        buildTasteRubricQuestions(entries, {
          project: proj,
          domain: getOpt("--domain"),
          strictGlobalOnly: !proj,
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
  pathToFileURL((() => { try { return realpathSync(process.argv[1]); } catch { return path.resolve(process.argv[1]); } })()).href === import.meta.url;

if (isDirectRun) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
