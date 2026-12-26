#!/usr/bin/env node
/**
 * 0-토큰 결정론 실패 부검 클러스터링 · 격리 Holdout 후보 대기열 · RRSI 프롬프트 압축 게이트 CLI (`rsi-reflect.mjs`).
 *
 * 설계 불변식:
 * 1. LLM 0토큰 · 네트워크 0회 · 시계/난수 비의존 순수 결정론: 동일 입력(셔플 무관)과 동일 `asOf` 인자에 대해
 *    항상 바이트 단위로 100% 동일한 클러스터·순위·Holdout 후보를 산출한다.
 * 2. 다중 출처 실패 정규화 (`normalizeEvents`): `decision-arbiter` 원장(PR 식별 5변종 흡수), `taste-ledger.jsonl`(`aligned === false`),
 *    `rsi` 원장 v1/v2(보안 가드 위반 별도 클러스터 강제 분리), GitHub 리뷰/CI 스냅샷을 단일 스키마로 통합한다.
 * 3. 부풀림·자기채점 차단: 단일 PR 반복 리뷰는 `minDistinctRefs`로 걸러내고, 회귀 Holdout 후보는 `splitSalt` 해시 분할 후
 *    격리 대기열 JSONL에만 기록하며 소유자 승인 전 봉인 Holdout 자동 승격을 금지한다.
 * 4. RRSI형 Compression Gate (`evaluateCompressionGate`): `SOUL.md` 영구 제외(`SOUL_MD_HARD_GATE`), `MEMORY.md` 3000B /
 *    `SKILL.md` 12288B 상한, 80% 포화 시 1-in-1-out(`netBytes <= 0`), 5-gram 중복률 `> 0.5` 차단, `scoreGain` 없는 순증 차단.
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { readRegularFileNoFollow, sha256Hex } from "./rsi-guard.mjs";
import { readRsiLedger } from "./rsi-program.mjs";

/** 알려진 프로젝트 별칭 테이블 (`token-audit.mjs` 및 `decision-gate.mjs`와 동치) */
export const KNOWN_REPO_ALIASES = Object.freeze({
  "gon-stock03": "krdn/gon-stock03",
  "krdn/gon-stock03": "krdn/gon-stock03",
  "gon-orca-bots": "krdn/gon-orca-bots",
  "krdn/gon-orca-bots": "krdn/gon-orca-bots",
  "orca-chat-tts": "krdn/orca-chat-tts",
  "krdn/orca-chat-tts": "krdn/orca-chat-tts",
  "ai-dev-atlas": "krdn/ai-dev-atlas",
  "krdn/ai-dev-atlas": "krdn/ai-dev-atlas",
});

/** 일반 실패와 절대 섞지 않고 보안 클러스터로 강제 분리할 RSI 가드 위반 코드 집합 */
export const SECURITY_GUARD_REASON_CODES = new Set([
  "TAMPERED_FROZEN_FILES",
  "EMPTY_MANIFEST",
  "OUT_OF_SCOPE_EDIT",
  "HEAD_MOVED_BY_MUTATOR",
  "GIT_CONTROL_TAMPERED",
  "SENTINEL_TAMPERED",
  "EVALUATOR_RUNTIME_TAMPERED",
  "IGNORED_PATH_WRITE",
  "CHANGESET_DRIFT_AFTER_EVAL",
]);

/** 프롬프트·문서 비대화 방지 기본 바이트/라인 예산 */
export const DEFAULT_COMPRESSION_BUDGETS = Object.freeze({
  "SKILL.md": Object.freeze({
    maxBytes: 12288,
    maxLines: 250,
    maxNetBytes: 1024,
    maxNetLines: 25,
  }),
  "MEMORY.md": Object.freeze({
    maxBytes: 3000,
    maxLines: 40,
    maxNetBytes: 300,
    maxNetLines: 3,
  }),
  "*.md": Object.freeze({
    maxBytes: 16384,
    maxLines: 400,
    maxNetBytes: 2048,
    maxNetLines: 40,
  }),
  common: Object.freeze({
    saturation: 0.8,
    maxDuplicateRatio: 0.5,
    shingle: 5,
    minGainPerKb: 1.0,
  }),
});

const SECRET_TOKEN_RE =
  /(gho_[A-Za-z0-9_]{15,}|ghp_[A-Za-z0-9_]{15,}|ghs_[A-Za-z0-9_]{15,}|sk-[A-Za-z0-9]{20,}|AIza[0-9A-Za-z_-]{30,})/g;

/** 명시적 타임존 오프셋(`Z` 또는 `±HH:MM` / `±HHMM`)을 포함하는 ISO-8601 시각 정규식 */
const EXPLICIT_TZ_ISO_RE =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "from",
  "that",
  "this",
  "was",
  "were",
  "are",
  "is",
  "in",
  "on",
  "at",
  "to",
  "of",
  "by",
  "or",
  "as",
  "an",
  "be",
  "not",
  "있는",
  "없는",
  "대한",
  "위해",
  "통해",
  "경우",
  "해당",
  "관련",
  "및",
  "등",
  "수",
  "시",
  "중",
]);

/**
 * 레코드 또는 문자열에서 프로젝트·저장소 키를 정규화한다(`token-audit` 별칭 규칙과 동치).
 *
 * @param {Record<string, any> | string | null | undefined} input
 * @returns {string} 정규화된 소문자 키 (미지정 시 빈 문자열 `""`)
 */
export function normalizeRepoKey(input) {
  let raw = "";
  if (typeof input === "string") {
    raw = input;
  } else if (input && typeof input === "object") {
    raw = String(
      input.canonicalRepoKey || input.project || input.repo || input.repoNamespace || ""
    );
  }
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/^github:/, "")
    .replace(/\.git$/, "");
  if (!cleaned) return "";
  return KNOWN_REPO_ALIASES[cleaned] || cleaned;
}

/**
 * 문자열 내 민감 토큰 패턴을 안전하게 마스킹한다.
 * @param {unknown} raw
 * @param {number} [maxChars]
 * @returns {string}
 */
function sanitizeSignalText(raw, maxChars = 2048) {
  const s = String(raw ?? "")
    .replace(SECRET_TOKEN_RE, "[REDACTED_SECRET]")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > maxChars ? s.slice(0, maxChars) : s;
}

/**
 * 결정 원장 레코드에서 5가지 변종(`prNumber`, `prs[]`, `prNumbers[]`, `prRef`/`prUrl`, `pr<N>HeadSha`)의
 * PR 번호 및 SHA 참조를 모두 정규화해 추출한다.
 *
 * @param {Record<string, any>} rec
 * @returns {Array<{ pr: number, sha: string }>}
 */
export function extractPrRefsFromRecord(rec) {
  if (!rec || typeof rec !== "object") return [];
  /** @type {Map<number, string>} */
  const prMap = new Map();

  const upsert = (prVal, shaVal) => {
    const n = Number(prVal);
    if (!Number.isInteger(n) || n <= 0) return;
    const sha = typeof shaVal === "string" ? shaVal.trim().toLowerCase() : "";
    const prev = prMap.get(n) || "";
    if (!prMap.has(n) || (sha && !prev)) {
      prMap.set(n, sha);
    }
  };

  // 변종 1: 단일 prNumber + headSha
  if (rec.prNumber !== undefined) {
    upsert(rec.prNumber, rec.headSha);
  }
  if (rec.pr !== undefined && typeof rec.pr === "number") {
    upsert(rec.pr, rec.headSha);
  }

  // 변종 2: prs 배열 (`[{ prNumber, headSha }]`)
  if (Array.isArray(rec.prs)) {
    for (const item of rec.prs) {
      if (item && typeof item === "object") {
        upsert(item.prNumber ?? item.number ?? item.pr, item.headSha ?? item.sha);
      }
    }
  }

  // 변종 3: prNumbers 숫자 배열 (`[235, 236]` + 선택 `headShas`)
  if (Array.isArray(rec.prNumbers)) {
    const shasObj = rec.headShas && typeof rec.headShas === "object" ? rec.headShas : {};
    for (const num of rec.prNumbers) {
      const k = String(num);
      upsert(num, shasObj[k] ?? shasObj[`pr${k}`] ?? rec.headSha ?? "");
    }
  }

  // 변종 4: 문자열 prRef / prUrl (`"#268"`, `"PR #42"`, `"https://.../pull/99"`)
  for (const field of [rec.prRef, rec.prUrl]) {
    if (typeof field !== "string" || !field.trim()) continue;
    let m;
    const re = /(?:#|\/pull\/|\bpr[_-\s#]*)(\d+)\b/gi;
    while ((m = re.exec(field)) !== null) {
      upsert(Number(m[1]), rec.headSha ?? "");
    }
  }

  // 변종 5: 동적 키 `pr236HeadSha` 형태
  for (const [k, v] of Object.entries(rec)) {
    const m = k.match(/^pr(\d+)HeadSha$/i);
    if (m && typeof v === "string") {
      upsert(Number(m[1]), v);
    }
  }

  return [...prMap.entries()]
    .sort(([a], [b]) => a - b)
    .map(([pr, sha]) => ({ pr, sha }));
}

/**
 * 디렉터리 내부의 `.jsonl` 파일들을 심볼릭 링크 거부 및 파일명 사전순으로 나열한다.
 * @param {string} dirPath
 * @returns {string[]}
 */
function listSortedJsonlFiles(dirPath) {
  const abs = path.resolve(dirPath);
  if (!existsSync(abs)) return [];
  const lst = lstatSync(abs);
  if (lst.isSymbolicLink()) {
    throw new Error(`보안 차단: 심볼릭 링크 입력 디렉터리는 허용되지 않습니다: ${abs}`);
  }
  if (lst.isFile()) return [abs];
  if (!lst.isDirectory()) return [];

  return readdirSync(abs, { withFileTypes: true })
    .filter((e) => e.isFile() && !e.isSymbolicLink() && e.name.endsWith(".jsonl"))
    .map((e) => path.join(abs, e.name))
    .sort();
}

/**
 * 단일 JSONL 파일을 심볼릭 링크 거부(`noFollow`)로 읽어 유효 객체 배열과 손상 행 개수를 반환한다.
 * @param {string} filePath
 * @returns {{ rows: Array<Record<string, any>>, invalidRows: number }}
 */
function parseJsonlFileSafe(filePath) {
  const { buffer } = readRegularFileNoFollow(filePath);
  const lines = buffer.toString("utf8").split("\n");
  /** @type {Array<Record<string, any>>} */
  const rows = [];
  let invalidRows = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        rows.push(obj);
      } else {
        invalidRows += 1;
      }
    } catch {
      invalidRows += 1;
    }
  }
  return { rows, invalidRows };
}

/**
 * 반성 루프의 모든 오프라인 입력 스냅샷(`decisions`, `taste`, `rsi`, `ghSnapshot`)을 디스크에서 로드한다.
 *
 * @param {{
 *   decisionsDir?: string,
 *   tasteLedgerPath?: string,
 *   rsiLedgerPaths?: string[] | string,
 *   ghSnapshotPath?: string,
 * }} [spec]
 */
export function loadReflectInputs(spec = {}) {
  let invalidRows = 0;

  /** @type {Array<Record<string, any>>} */
  const arbiterRecords = [];
  if (spec.decisionsDir && existsSync(spec.decisionsDir)) {
    for (const fp of listSortedJsonlFiles(spec.decisionsDir)) {
      const parsed = parseJsonlFileSafe(fp);
      arbiterRecords.push(...parsed.rows);
      invalidRows += parsed.invalidRows;
    }
  }

  /** @type {Array<Record<string, any>>} */
  const tasteRecords = [];
  if (spec.tasteLedgerPath && existsSync(spec.tasteLedgerPath)) {
    const parsed = parseJsonlFileSafe(spec.tasteLedgerPath);
    tasteRecords.push(...parsed.rows);
    invalidRows += parsed.invalidRows;
  }

  /** @type {Array<Record<string, any>>} */
  const rsiRecords = [];
  const rawRsiPaths = Array.isArray(spec.rsiLedgerPaths)
    ? spec.rsiLedgerPaths
    : spec.rsiLedgerPaths
      ? [spec.rsiLedgerPaths]
      : [];

  /** @type {string[]} */
  const resolvedRsiFiles = [];
  for (const p of rawRsiPaths) {
    if (!p || !existsSync(p)) continue;
    const st = lstatSync(p);
    if (st.isSymbolicLink()) {
      throw new Error(`보안 차단: 심볼릭 링크 RSI 원장 경로는 허용되지 않습니다: ${p}`);
    }
    if (st.isDirectory()) {
      // 디렉터리 내부 직속 .jsonl 및 1단계 하위 런 디렉터리의 ledger.jsonl 탐색
      resolvedRsiFiles.push(...listSortedJsonlFiles(p));
      for (const sub of readdirSync(p, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name)
      )) {
        if (sub.isDirectory() && !sub.isSymbolicLink()) {
          const candidate = path.join(p, sub.name, "ledger.jsonl");
          if (existsSync(candidate) && !lstatSync(candidate).isSymbolicLink()) {
            resolvedRsiFiles.push(candidate);
          }
        }
      }
    } else if (st.isFile()) {
      resolvedRsiFiles.push(path.resolve(p));
    }
  }

  for (const fp of [...new Set(resolvedRsiFiles)].sort()) {
    const loaded = readRsiLedger(fp);
    invalidRows += loaded.corruptLines;
    // 동일 런 파일 내 run_start로부터 project·startedAtKst 컨텍스트 보강
    const startRec = loaded.records.find((r) => r.type === "run_start");
    const defaultProj = startRec ? normalizeRepoKey(startRec) : "";
    const defaultAt = startRec?.startedAtKst || "";
    for (const r of loaded.records) {
      rsiRecords.push({
        ...r,
        _inferredProject: normalizeRepoKey(r) || defaultProj,
        _inferredAt: r.loggedAtKst || r.at || defaultAt,
      });
    }
  }

  /** @type {Array<Record<string, any>>} */
  const ghRecords = [];
  if (spec.ghSnapshotPath && existsSync(spec.ghSnapshotPath)) {
    const { buffer } = readRegularFileNoFollow(spec.ghSnapshotPath);
    const text = buffer.toString("utf8").trim();
    if (text) {
      if (text.startsWith("[") || text.startsWith("{")) {
        try {
          const parsed = JSON.parse(text);
          if (Array.isArray(parsed)) {
            for (const item of parsed) {
              if (item && typeof item === "object") ghRecords.push(item);
              else invalidRows += 1;
            }
          } else if (parsed && typeof parsed === "object") {
            if (Array.isArray(parsed.events)) ghRecords.push(...parsed.events);
            if (Array.isArray(parsed.reviews)) {
              ghRecords.push(...parsed.reviews.map((r) => ({ ...r, kind: r.kind || "gh_review" })));
            }
            if (Array.isArray(parsed.runs)) {
              ghRecords.push(...parsed.runs.map((r) => ({ ...r, kind: r.kind || "gh_ci" })));
            }
          }
        } catch {
          // JSONL 형태일 경우 행 단위 파싱 폴백
          const jsonl = parseJsonlFileSafe(spec.ghSnapshotPath);
          ghRecords.push(...jsonl.rows);
          invalidRows += jsonl.invalidRows;
        }
      } else {
        const jsonl = parseJsonlFileSafe(spec.ghSnapshotPath);
        ghRecords.push(...jsonl.rows);
        invalidRows += jsonl.invalidRows;
      }
    }
  }

  return {
    arbiterRecords,
    tasteRecords,
    rsiRecords,
    ghRecords,
    invalidRows,
  };
}

/**
 * 시간 문자열이 `[fromMs, untilMs)` 범위 안에 있는지 확인한다.
 * @param {string} atStr
 * @param {number | null} fromMs
 * @param {number | null} untilMs
 */
function isWithinWindow(atStr, fromMs, untilMs) {
  if (fromMs === null && untilMs === null) return true;
  const ms = Date.parse(String(atStr || ""));
  if (!Number.isFinite(ms)) return false;
  if (fromMs !== null && ms < fromMs) return false;
  if (untilMs !== null && ms >= untilMs) return false;
  return true;
}

/**
 * 다중 출처 원시 레코드들을 중복 제거·정규 정렬된 `FailureEvent[]` 배열로 정규화한다.
 * 입력 배열의 순서가 어떻게 뒤섞여도 항상 100% 동일한 순서의 `FailureEvent[]`를 반환한다.
 *
 * @param {{
 *   arbiterRecords?: Array<Record<string, any>>,
 *   tasteRecords?: Array<Record<string, any>>,
 *   rsiRecords?: Array<Record<string, any>>,
 *   ghRecords?: Array<Record<string, any>>,
 * }} inputs
 * @param {{
 *   project?: string,
 *   from?: string,
 *   until?: string,
 * }} [options]
 */
export function normalizeEvents(inputs = {}, options = {}) {
  const projectFilter = options.project ? normalizeRepoKey(options.project) : "";
  const fromMs = options.from ? Date.parse(options.from) : null;
  const untilMs = options.until ? Date.parse(options.until) : null;

  /** @type {Map<string, Record<string, any>>} */
  const byEventId = new Map();

  const matchesProject = (proj, allowGlobal = false) => {
    if (!projectFilter) return true;
    if (allowGlobal && proj === "global") return true;
    return proj === projectFilter;
  };

  const addCandidate = (evCore) => {
    const canonical = JSON.stringify({
      source: evCore.source,
      project: evCore.project,
      kind: evCore.kind,
      securityViolation: evCore.securityViolation,
      atKst: evCore.atKst,
      refs: evCore.refs,
      rawSignal: evCore.rawSignal,
    });
    const eventId = sha256Hex(canonical).slice(0, 24);
    if (!byEventId.has(eventId)) {
      byEventId.set(eventId, {
        eventId,
        ...evCore,
      });
    }
  };

  // 1. decision-arbiter 원장 정규화
  for (const rec of inputs.arbiterRecords || []) {
    if (!rec || typeof rec !== "object") continue;
    const project = normalizeRepoKey(rec) || "unscoped";
    if (!matchesProject(project)) continue;

    const atKst = String(rec.loggedAtKst || rec.decidedAtKst || rec.createdAt || rec.at || "");
    if (!isWithinWindow(atKst, fromMs, untilMs)) continue;

    const verdict = String(rec.stage3?.verdict || rec.verdict || "").toUpperCase();
    const isRejected =
      verdict === "REJECT" ||
      verdict === "REJECTED" ||
      verdict === "NEEDS_CHANGES" ||
      verdict === "REQUEST_CHANGES" ||
      verdict === "BLOCK";
    const isOwnerOverride = rec.ownerMatchedRecommendation === false;

    if (!isRejected && !isOwnerOverride) continue;

    const prRefs = extractPrRefsFromRecord(rec);
    const primaryPr = prRefs[0]?.pr ?? null;
    const primarySha =
      prRefs[0]?.sha || (typeof rec.headSha === "string" ? rec.headSha.trim().toLowerCase() : null);
    const prList = prRefs.map((r) => r.pr);

    const signalParts = [
      ...(Array.isArray(rec.stage3?.evidenceGaps) ? rec.stage3.evidenceGaps : []),
      ...(Array.isArray(rec.stage3?.mustHaveConditions) ? rec.stage3.mustHaveConditions : []),
      ...(Array.isArray(rec.stage3?.counterarguments) ? rec.stage3.counterarguments : []),
      typeof rec.outcomeEvidence === "string" ? rec.outcomeEvidence : "",
      typeof rec.subject === "string" ? rec.subject : "",
    ].filter(Boolean);

    addCandidate({
      source: "arbiter",
      project,
      atKst,
      kind: isOwnerOverride ? "arbiter_override" : "arbiter_reject",
      securityViolation: false,
      refs: {
        pr: primaryPr,
        prs: prList,
        sha: primarySha || null,
        runId: null,
        caseId: String(rec.caseId || rec.case_id || "") || null,
      },
      rawSignal: sanitizeSignalText(signalParts.join(" | ") || verdict, 1200),
    });
  }

  // 2. taste-ledger 정규화 (`aligned === false`만 채택)
  for (const rec of inputs.tasteRecords || []) {
    if (!rec || typeof rec !== "object") continue;
    if (rec.aligned !== false) continue;

    const rawProj =
      typeof rec.project === "string" && rec.project.trim().toLowerCase() === "global"
        ? "global"
        : normalizeRepoKey(rec) || "unscoped";
    if (!matchesProject(rawProj, false)) continue;

    const atKst = String(rec.loggedAtKst || rec.at || "");
    if (!isWithinWindow(atKst, fromMs, untilMs)) continue;

    addCandidate({
      source: "taste",
      project: rawProj,
      atKst,
      kind: "taste_override",
      domain: String(rec.domain || "general"),
      securityViolation: false,
      refs: {
        pr: null,
        prs: [],
        sha: null,
        runId: null,
        caseId: String(rec.caseId || "") || null,
      },
      rawSignal: sanitizeSignalText(
        rec.tasteSummary || rec.rubricCriterion?.question || rec.ownerChoice || "taste_override",
        800
      ),
    });
  }

  // 3. RSI 원장 v1 / v2 정규화 (보안 가드 위반 강제 분리)
  for (const rec of inputs.rsiRecords || []) {
    if (!rec || typeof rec !== "object") continue;
    if (rec.type === "run_start" || rec.type === "run_end" || rec.type === "PREPARE") continue;
    if (rec.action !== "REVERT" && rec.action !== "ERROR") continue;

    const project = normalizeRepoKey(rec._inferredProject || rec) || "unscoped";
    if (!matchesProject(project)) continue;

    const atKst = String(rec.loggedAtKst || rec._inferredAt || rec.at || "");
    if (!isWithinWindow(atKst, fromMs, untilMs)) continue;

    const reasonCode = String(rec.reasonCode || (rec.action === "ERROR" ? "ITERATION_EXCEPTION" : "REVERT"));
    const isSecGuard = SECURITY_GUARD_REASON_CODES.has(reasonCode);

    addCandidate({
      source: "rsi",
      project,
      atKst,
      kind: isSecGuard
        ? `rsi_security_${reasonCode.toLowerCase()}`
        : `rsi_${reasonCode.toLowerCase()}`,
      reasonCode,
      securityViolation: isSecGuard,
      refs: {
        pr: null,
        prs: [],
        sha: String(rec.parentSha || rec.headSha || "") || null,
        runId: String(rec.runId || "") || null,
        nodeId: String(rec.nodeId || "") || null,
        caseId: null,
      },
      rawSignal: sanitizeSignalText(
        `${reasonCode}: ${rec.details || ""} | ${rec.hypothesis || ""} | ${(rec.changedFiles || []).join(",")}`,
        1200
      ),
    });
  }

  // 4. GitHub 리뷰 / CI 스냅샷 정규화
  for (const rec of inputs.ghRecords || []) {
    if (!rec || typeof rec !== "object") continue;
    const project = normalizeRepoKey(rec) || "unscoped";
    if (!matchesProject(project)) continue;

    const atKst = String(rec.atKst || rec.at || rec.submittedAt || rec.createdAt || "");
    if (!isWithinWindow(atKst, fromMs, untilMs)) continue;

    const prRefs = extractPrRefsFromRecord(rec);
    const primaryPr = prRefs[0]?.pr ?? null;
    const primarySha =
      prRefs[0]?.sha ||
      (typeof rec.headSha === "string" ? rec.headSha.trim().toLowerCase() : null);

    const stateUpper = String(rec.state || rec.conclusion || "").toUpperCase();
    const rawKind = String(rec.kind || "").toLowerCase();

    if (rawKind === "gh_review" || stateUpper === "CHANGES_REQUESTED") {
      if (stateUpper && stateUpper !== "CHANGES_REQUESTED" && rawKind !== "gh_review") continue;
      if (stateUpper === "APPROVED" || stateUpper === "COMMENTED" || stateUpper === "DISMISSED") {
        continue;
      }
      addCandidate({
        source: "gh_review",
        project,
        atKst,
        kind: "gh_review",
        securityViolation: false,
        refs: {
          pr: primaryPr,
          prs: prRefs.map((r) => r.pr),
          sha: primarySha,
          runId: rec.eventId ? String(rec.eventId) : null,
          caseId: null,
        },
        rawSignal: sanitizeSignalText(rec.body || rec.summary || rec.category || "changes_requested", 300),
      });
    } else if (rawKind === "gh_ci" || rec.conclusion !== undefined || rec.workflowName !== undefined) {
      // cancelled / skipped / neutral / unknown은 CI 실패 집계에서 제외
      if (stateUpper !== "FAILURE" && stateUpper !== "TIMED_OUT" && stateUpper !== "ACTION_REQUIRED") {
        continue;
      }
      addCandidate({
        source: "gh_ci",
        project,
        atKst,
        kind: "gh_ci",
        securityViolation: false,
        refs: {
          pr: primaryPr,
          prs: prRefs.map((r) => r.pr),
          sha: primarySha,
          runId: String(rec.databaseId || rec.checkId || rec.eventId || "") || null,
          caseId: null,
        },
        rawSignal: sanitizeSignalText(
          `${rec.workflowName || ""} ${rec.name || rec.checkId || ""} ${rec.errorLine || rec.category || ""}`,
          2048
        ),
      });
    }
  }

  return [...byEventId.values()].sort((a, b) =>
    a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0
  );
}

/**
 * 단일 실패 이벤트에서 가변 경로·SHA·UUID·숫자를 정규 플레이스홀더로 치환하고 결정론 시그니처(`key`, `tokens`)를 추출한다.
 *
 * @param {Record<string, any>} event
 * @returns {{ key: string, tokens: string[], topTokens: string[] }}
 */
export function extractSignature(event) {
  const project = String(event?.project || "unscoped");
  const kind = String(event?.kind || "unknown");
  const raw = String(event?.rawSignal || "").toLowerCase();

  const normalized = raw
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/g, " <uuid> ")
    .replace(/\d{4}-\d{2}-\d{2}t\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:\d{2})?/g, " <time> ")
    .replace(/(?:\/|\b)[a-z0-9_.-]+(?:\/[a-z0-9_.-]+)+\.[a-z0-9]{1,6}\b/g, " <path> ")
    .replace(/\b[0-9a-f]{7,64}\b/g, " <hex> ")
    .replace(/:\d+(?::\d+)?\b/g, " <loc> ")
    .replace(/\b\d+(?:\.\d+)?\b/g, " <n> ");

  const rawTokens = normalized
    .split(/[^\p{L}\p{N}_<>-]+/u)
    .map((t) => t.trim())
    .filter(
      (t) =>
        t.length >= 2 &&
        !STOPWORDS.has(t) &&
        t !== "<n>" &&
        t !== "<hex>" &&
        t !== "<uuid>" &&
        t !== "<time>" &&
        t !== "<loc>"
    );

  /** @type {Map<string, number>} */
  const freq = new Map();
  for (const tok of rawTokens) {
    freq.set(tok, (freq.get(tok) || 0) + 1);
  }

  // 빈도 내림차순 -> 토큰 사전순 오름차순으로 상위 24개 선정(입력 무관 100% 결정론)
  const rankedUnique = [...freq.entries()]
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .slice(0, 24)
    .map(([tok]) => tok);

  const topTokens = rankedUnique.slice(0, 3);
  const tokens = [...rankedUnique].sort();

  // 보안 가드 위반은 종류별로 엄격히 분리된 고정 키를 부여해 일반 실패와 병합되지 않게 함
  const key = event?.securityViolation
    ? `security|${project}|${kind}`
    : `${project}|${kind}|${topTokens.length > 0 ? topTokens.join("+") : "generic"}`;

  return {
    key,
    tokens,
    topTokens,
  };
}

/**
 * 두 정렬된 토큰 배열 사이의 Jaccard 유사도를 계산한다.
 * @param {string[]} setA
 * @param {string[]} setB
 * @returns {number}
 */
function computeJaccard(setA, setB) {
  if (setA.length === 0 && setB.length === 0) return 1;
  if (setA.length === 0 || setB.length === 0) return 0;
  const bLookup = new Set(setB);
  let inter = 0;
  for (const item of setA) {
    if (bLookup.has(item)) inter += 1;
  }
  const union = setA.length + setB.length - inter;
  return union > 0 ? inter / union : 0;
}

/**
 * 단일 이벤트의 독립 사건 참조 키를 추출한다(단일 PR 반복 리뷰 코멘트 부풀림 차단용).
 * @param {Record<string, any>} ev
 * @returns {string}
 */
function resolveDistinctRefKey(ev) {
  const proj = ev.project || "unscoped";
  if (typeof ev.refs?.pr === "number" && ev.refs.pr > 0) {
    return `pr:${proj}#${ev.refs.pr}`;
  }
  if (Array.isArray(ev.refs?.prs) && ev.refs.prs.length > 0) {
    return `pr:${proj}#${ev.refs.prs[0]}`;
  }
  if (ev.source === "rsi" && ev.refs?.runId) {
    return `run:${proj}:${ev.refs.runId}`;
  }
  if (ev.refs?.caseId) {
    return `case:${proj}:${ev.refs.caseId}`;
  }
  if (ev.refs?.sha) {
    return `sha:${proj}:${ev.refs.sha}`;
  }
  if (ev.refs?.runId) {
    return `run:${proj}:${ev.refs.runId}`;
  }
  return `event:${ev.eventId}`;
}

/**
 * 정규화된 실패 이벤트들을 사전순 고정 Union-Find(Jaccard >= 0.6)로 군집화한다.
 *
 * - 단일 PR 반복 리뷰가 지지도를 부풀리지 못하도록 `minSupport`와 `minDistinctRefs`를 동시 검증한다.
 * - 보안 가드 위반 이벤트(`securityViolation: true`)는 일반 클러스터와 절대 병합되지 않으며 `securityClusters`로 별도 반환한다.
 *
 * @param {Array<Record<string, any>>} events
 * @param {{
 *   jaccard?: number,
 *   minSupport?: number,
 *   minDistinctRefs?: number,
 * }} [options]
 */
export function clusterFailures(events = [], options = {}) {
  const jaccardThreshold = options.jaccard ?? 0.6;
  const minSupport = options.minSupport ?? 3;
  const minDistinctRefs = options.minDistinctRefs ?? 2;

  // 1. eventId 기준 결정론 정렬 및 시그니처 추출 후 정확 일치 key 버킷 구성
  const sortedEvents = [...events].sort((a, b) =>
    a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0
  );

  /** @type {Map<string, { key: string, project: string, kind: string, securityViolation: boolean, tokenFreq: Map<string, number>, events: Array<Record<string, any>> }>} */
  const exactBuckets = new Map();

  for (const ev of sortedEvents) {
    const sig = extractSignature(ev);
    let bucket = exactBuckets.get(sig.key);
    if (!bucket) {
      bucket = {
        key: sig.key,
        project: ev.project || "unscoped",
        kind: ev.kind || "unknown",
        securityViolation: Boolean(ev.securityViolation),
        tokenFreq: new Map(),
        events: [],
      };
      exactBuckets.set(sig.key, bucket);
    }
    bucket.events.push(ev);
    for (const tok of sig.tokens) {
      bucket.tokenFreq.set(tok, (bucket.tokenFreq.get(tok) || 0) + 1);
    }
  }

  // key 사전순으로 초기 그룹 배열 고정
  const groups = [...exactBuckets.values()]
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map((g) => {
      const repTokens = [...g.tokenFreq.entries()]
        .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
        .slice(0, 24)
        .map(([tok]) => tok)
        .sort();
      return { ...g, repTokens };
    });

  // 2. 사전순 최소 인덱스를 항상 루트로 삼는 결정론 Union-Find
  const parent = groups.map((_, idx) => idx);
  const find = (x) => {
    let cur = x;
    while (parent[cur] !== cur) {
      cur = parent[cur];
    }
    let walk = x;
    while (parent[walk] !== cur) {
      const next = parent[walk];
      parent[walk] = cur;
      walk = next;
    }
    return cur;
  };
  const union = (a, b) => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    if (ra < rb) parent[rb] = ra;
    else parent[ra] = rb;
  };

  for (let i = 0; i < groups.length; i += 1) {
    for (let j = i + 1; j < groups.length; j += 1) {
      const ga = groups[i];
      const gb = groups[j];
      // 타 프로젝트 간 병합 금지 및 보안 가드 위반 클러스터의 이종 병합 절대 금지
      if (ga.project !== gb.project) continue;
      if (ga.securityViolation || gb.securityViolation) continue;
      const sim = computeJaccard(ga.repTokens, gb.repTokens);
      if (sim >= jaccardThreshold) {
        union(i, j);
      }
    }
  }

  /** @type {Map<number, typeof groups>} */
  const mergedByRoot = new Map();
  for (let i = 0; i < groups.length; i += 1) {
    const r = find(i);
    const arr = mergedByRoot.get(r) || [];
    arr.push(groups[i]);
    mergedByRoot.set(r, arr);
  }

  /** @type {Array<Record<string, any>>} */
  const clusters = [];
  /** @type {Array<Record<string, any>>} */
  const securityClusters = [];
  /** @type {Array<Record<string, any>>} */
  const filteredOutClusters = [];

  for (const rootIdx of [...mergedByRoot.keys()].sort((a, b) => a - b)) {
    const members = mergedByRoot.get(rootIdx) || [];
    const rootGroup = groups[rootIdx];
    const allClusterEvents = members
      .flatMap((m) => m.events)
      .sort((a, b) => (a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0));

    /** @type {Map<string, number>} */
    const combinedTokFreq = new Map();
    for (const m of members) {
      for (const [tok, cnt] of m.tokenFreq.entries()) {
        combinedTokFreq.set(tok, (combinedTokFreq.get(tok) || 0) + cnt);
      }
    }
    const tokens = [...combinedTokFreq.entries()]
      .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
      .slice(0, 24)
      .map(([tok]) => tok)
      .sort();

    const distinctRefSet = new Set(allClusterEvents.map((ev) => resolveDistinctRefKey(ev)));
    const distinctRefs = [...distinctRefSet].sort();
    const sources = [...new Set(allClusterEvents.map((ev) => ev.source))].sort();
    const kinds = [...new Set(allClusterEvents.map((ev) => ev.kind))].sort();

    const clusterObj = {
      clusterId: `cls-${sha256Hex(rootGroup.key).slice(0, 16)}`,
      key: rootGroup.key,
      project: rootGroup.project,
      securityViolation: rootGroup.securityViolation,
      kinds,
      sources,
      support: allClusterEvents.length,
      distinctRefCount: distinctRefs.length,
      distinctRefs,
      tokens,
      eventIds: allClusterEvents.map((ev) => ev.eventId),
      sampleSignal: allClusterEvents[0]?.rawSignal || "",
      events: allClusterEvents,
    };

    if (clusterObj.securityViolation) {
      securityClusters.push(clusterObj);
    } else if (clusterObj.support >= minSupport && clusterObj.distinctRefCount >= minDistinctRefs) {
      clusters.push(clusterObj);
    } else {
      filteredOutClusters.push(clusterObj);
    }
  }

  return {
    clusters,
    securityClusters,
    filteredOutClusters,
  };
}

/**
 * 채택된 클러스터들을 명시적 기준 시각(`asOf`)과 지수 반감기(`halfLifeDays`, 기본 14일)로 순위 매긴다.
 * 암묵적 시스템 시계(`Date.now`)를 절대 쓰지 않으므로 동일 `asOf`에서 항상 결정론적이다.
 *
 * @param {Array<Record<string, any>>} clusters
 * @param {{ asOf: string, halfLifeDays?: number }} options
 */
export function rankClusters(clusters = [], options) {
  if (!options || typeof options.asOf !== "string" || !options.asOf.trim()) {
    throw new Error("rankClusters: 결정론 보장을 위해 명시적 'asOf' ISO 타임스탬프 인자가 필수입니다.");
  }
  const trimmedAsOf = options.asOf.trim();
  if (!EXPLICIT_TZ_ISO_RE.test(trimmedAsOf)) {
    const err = new Error(
      `rankClusters: 시간대 환경변수(TZ) 의존 비결정론 방지를 위해 'asOf'에는 명시적 타임존('Z' 또는 '±HH:MM')이 필수입니다: '${trimmedAsOf}'`
    );
    err.code = "AS_OF_TIMEZONE_REQUIRED";
    throw err;
  }
  const asOfMs = Date.parse(trimmedAsOf);
  if (!Number.isFinite(asOfMs)) {
    throw new Error(`rankClusters: 유효하지 않은 asOf 시각입니다: '${options.asOf}'`);
  }
  const halfLifeDays = options.halfLifeDays ?? 14;
  if (typeof halfLifeDays !== "number" || !Number.isFinite(halfLifeDays) || halfLifeDays <= 0) {
    throw new Error("rankClusters: halfLifeDays는 양수여야 합니다.");
  }
  const halfLifeMs = halfLifeDays * 24 * 60 * 60 * 1000;

  const scored = clusters.map((c) => {
    let decaySum = 0;
    for (const ev of c.events || []) {
      const evMs = Date.parse(String(ev.atKst || ""));
      if (!Number.isFinite(evMs)) {
        // 타임스탬프 미기재 레거시 이벤트는 고정 가중치 0.5 부여
        decaySum += 0.5;
      } else {
        const ageMs = Math.max(0, asOfMs - evMs);
        decaySum += Math.pow(0.5, ageMs / halfLifeMs);
      }
    }
    return {
      ...c,
      rankScore: +decaySum.toFixed(6),
    };
  });

  return scored.sort((a, b) => {
    if (b.rankScore !== a.rankScore) return b.rankScore - a.rankScore;
    if (b.support !== a.support) return b.support - a.support;
    return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
  });
}

/**
 * 상위 실패 클러스터로부터 `splitSalt` 해시 분할(70% train 회귀 후보 / 30% holdout 후보)을 수행해
 * 소유자 승인 대기 격리 큐 후보 목록을 생성한다(봉인 Holdout 자동 반영 절대 금지).
 *
 * @param {Array<Record<string, any>>} rankedClusters
 * @param {{ splitSalt: string, outQueuePath?: string }} options
 */
export function deriveHoldoutCandidates(rankedClusters = [], options) {
  if (!options || typeof options.splitSalt !== "string" || !options.splitSalt.trim()) {
    throw new Error("deriveHoldoutCandidates: 비어 있지 않은 splitSalt 문자열이 필수입니다.");
  }
  const salt = options.splitSalt.trim();

  /** @type {Array<Record<string, any>>} */
  const candidates = [];

  for (const cls of rankedClusters) {
    if (!Array.isArray(cls.distinctRefs) || cls.distinctRefs.length === 0) continue;
    // event:<id> 단독이 아닌 PR·SHA·runId·caseId 등 재현 가능한 구조화 참조가 있는 클러스터만 후보화
    const reproducibleRefs = cls.distinctRefs.filter((r) => !String(r).startsWith("event:"));
    if (reproducibleRefs.length === 0) continue;

    const caseId = `cand-${sha256Hex(`${cls.key}|${reproducibleRefs.join(",")}`).slice(0, 20)}`;
    const bucket = parseInt(sha256Hex(`${salt}:${caseId}`).slice(0, 8), 16) % 10;
    const assignedSplit = bucket >= 7 ? "holdout_candidate" : "train_candidate";

    candidates.push({
      schema: "rsi-holdout-queue/1",
      caseId,
      project: cls.project,
      clusterId: cls.clusterId,
      clusterKey: cls.key,
      assignedSplit,
      bucket,
      support: cls.support,
      distinctRefCount: cls.distinctRefCount,
      reproducibleRefs,
      sampleSignal: cls.sampleSignal,
      status: "quarantined_pending_owner_approval",
      autoSealedPromotionForbidden: true,
    });
  }

  candidates.sort((a, b) => (a.caseId < b.caseId ? -1 : a.caseId > b.caseId ? 1 : 0));

  if (options.outQueuePath) {
    const outAbs = path.resolve(options.outQueuePath);
    if (existsSync(outAbs) && lstatSync(outAbs).isSymbolicLink()) {
      throw new Error(`보안 차단: 심볼릭 링크 대기열 파일에는 기록할 수 없습니다: ${outAbs}`);
    }
    mkdirSync(path.dirname(outAbs), { recursive: true, mode: 0o700 });
    const body = candidates.map((c) => JSON.stringify(c)).join("\n") + (candidates.length ? "\n" : "");
    writeFileSync(outAbs, body, { encoding: "utf8", mode: 0o600 });
  }

  return candidates;
}

/**
 * 반성 단계 전달용 경량 결정론 요약 JSON(기본 상위 8개 클러스터, 6000B 상한)을 생성한다.
 *
 * @param {Array<Record<string, any>>} rankedClusters
 * @param {{
 *   securityClusters?: Array<Record<string, any>>,
 *   maxClusters?: number,
 *   maxBytes?: number,
 * }} [options]
 */
export function buildReflectionDigest(rankedClusters = [], options = {}) {
  const maxClusters = options.maxClusters ?? 8;
  const maxBytes = options.maxBytes ?? 6000;

  const compactCluster = (c) => ({
    clusterId: c.clusterId,
    key: c.key,
    project: c.project,
    rankScore: c.rankScore ?? null,
    support: c.support,
    distinctRefCount: c.distinctRefCount,
    kinds: c.kinds,
    sources: c.sources,
    topTokens: (c.tokens || []).slice(0, 8),
    sampleSignal: String(c.sampleSignal || "").slice(0, 200),
  });

  const secItems = (options.securityClusters || []).slice(0, 4).map(compactCluster);
  const selected = [];
  for (const item of rankedClusters.slice(0, maxClusters)) {
    const candidateNext = [...selected, compactCluster(item)];
    const draft = JSON.stringify({
      v: 1,
      topClusters: candidateNext,
      securityAlerts: secItems,
    });
    if (Buffer.byteLength(draft, "utf8") > maxBytes && selected.length > 0) {
      break;
    }
    selected.push(compactCluster(item));
  }

  return {
    v: 1,
    topClusters: selected,
    securityAlerts: secItems,
  };
}

/**
 * 텍스트에서 어절(단어) 배열을 추출한 뒤 `k`-gram 셔글(Shingle) 문자열 목록을 반환한다.
 * @param {string} text
 * @param {number} shingleSize
 * @returns {string[]}
 */
function extractWordShingles(text, shingleSize = 5) {
  const words = String(text || "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}_-]+/u)
    .filter(Boolean);
  if (words.length < shingleSize) return [];
  /** @type {string[]} */
  const shingles = [];
  for (let i = 0; i <= words.length - shingleSize; i += 1) {
    shingles.push(words.slice(i, i + shingleSize).join(" "));
  }
  return shingles;
}

/**
 * 문자열의 줄 수를 일관되게 계산한다(빈 문자열은 0줄, 후행 단일 개행은 빈 줄로 중복 가산하지 않음).
 * @param {string} text
 * @returns {number}
 */
function countLogicalLines(text) {
  if (!text) return 0;
  const normalized = text.replace(/\r\n/g, "\n");
  const trimmedEnd = normalized.endsWith("\n") ? normalized.slice(0, -1) : normalized;
  if (!trimmedEnd && normalized === "\n") return 1;
  return trimmedEnd ? trimmedEnd.split("\n").length : 0;
}

/**
 * 프롬프트·문서 파일(`SKILL.md`, `MEMORY.md`, `*.md`) 패치의 비대화 여부를 RRSI형 결정론 Hard Gate로 판정한다.
 *
 * - `SOUL.md`는 어떤 경우에도 입력 자체를 거부한다(`SOUL_MD_HARD_GATE`).
 * - `MEMORY.md` 3000B / `SKILL.md` (`*.SKILL.md`) 12288B 상한, 80% 포화 시 1-in-1-out(`netBytes <= 0`),
 *   신규 문장 5-gram 중복률 `> 0.5` 차단, `scoreGain` 없는 바이트 순증 차단.
 *
 * @param {{
 *   path: string,
 *   before: string,
 *   after: string,
 *   scoreGain?: number | null,
 *   budget?: Partial<{
 *     maxBytes: number,
 *     maxLines: number,
 *     maxNetBytes: number,
 *     maxNetLines: number,
 *     saturation: number,
 *     maxDuplicateRatio: number,
 *     shingle: number,
 *     minGainPerKb: number,
 *   }>,
 * }} input
 */
export function evaluateCompressionGate(input) {
  if (!input || typeof input.path !== "string" || !input.path.trim()) {
    throw new Error("evaluateCompressionGate: 대상 파일 경로(path)가 필요합니다.");
  }

  const rawSlashed = input.path.trim().replace(/\\/g, "/");
  const rawSegments = rawSlashed.split("/").filter(Boolean);
  const strippedTrailing = rawSlashed.replace(/\/+$/, "") || "/";
  const normalizedPosix = path.posix.normalize(strippedTrailing).replace(/\/+$/, "");
  const normSegments = normalizedPosix.split("/").filter(Boolean);
  const baseName = path.posix.basename(normalizedPosix);

  const beforeStr = String(input.before ?? "");
  const afterStr = String(input.after ?? "");

  const bytesBefore = Buffer.byteLength(beforeStr, "utf8");
  const bytesAfter = Buffer.byteLength(afterStr, "utf8");
  const netBytes = bytesAfter - bytesBefore;

  const linesBefore = countLogicalLines(beforeStr);
  const linesAfter = countLogicalLines(afterStr);
  const netLines = linesAfter - linesBefore;

  // 0. SOUL.md 영구 제외 Hard Gate (`SOUL.md/`, `a/SOUL.md/.`, `a/SOUL.md/../x` 등 모든 비정규 경로 우회 차단)
  const touchesSoulSegment = [...rawSegments, ...normSegments].some(
    (seg) => /^soul\.md$/i.test(seg) || /\.soul\.md$/i.test(seg)
  );
  if (
    touchesSoulSegment ||
    /(?:^|\/)SOUL\.md$/i.test(normalizedPosix) ||
    /\.SOUL\.md$/i.test(baseName)
  ) {
    return {
      pass: false,
      reasonCodes: ["SOUL_MD_HARD_GATE"],
      metrics: {
        bytesBefore,
        bytesAfter,
        netBytes,
        linesBefore,
        linesAfter,
        netLines,
        utilizationBefore: 1,
        utilizationAfter: 1,
        duplicateRatio: 0,
        gainPerKb: null,
      },
    };
  }

  // 파일 종류별 예산 결정
  const preset =
    baseName === "MEMORY.md" || /\.MEMORY\.md$/i.test(baseName)
      ? DEFAULT_COMPRESSION_BUDGETS["MEMORY.md"]
      : baseName === "SKILL.md" || /\.SKILL\.md$/i.test(baseName)
        ? DEFAULT_COMPRESSION_BUDGETS["SKILL.md"]
        : DEFAULT_COMPRESSION_BUDGETS["*.md"];

  const maxBytes = input.budget?.maxBytes ?? preset.maxBytes;
  const maxLines = input.budget?.maxLines ?? preset.maxLines;
  const maxNetBytes = input.budget?.maxNetBytes ?? preset.maxNetBytes;
  const maxNetLines = input.budget?.maxNetLines ?? preset.maxNetLines;
  const saturation = input.budget?.saturation ?? DEFAULT_COMPRESSION_BUDGETS.common.saturation;
  const maxDuplicateRatio =
    input.budget?.maxDuplicateRatio ?? DEFAULT_COMPRESSION_BUDGETS.common.maxDuplicateRatio;
  const shingleSize = input.budget?.shingle ?? DEFAULT_COMPRESSION_BUDGETS.common.shingle;
  const minGainPerKb = input.budget?.minGainPerKb ?? DEFAULT_COMPRESSION_BUDGETS.common.minGainPerKb;

  /** @type {string[]} */
  const reasonCodes = [];

  // 1. 절대 크기 및 줄 수 상한 검사
  if (bytesAfter > maxBytes) {
    reasonCodes.push("MAX_BYTES_EXCEEDED");
  }
  if (linesAfter > maxLines) {
    reasonCodes.push("MAX_LINES_EXCEEDED");
  }

  // 2. 단일 패치 순증 상한 검사
  if (netBytes > maxNetBytes) {
    reasonCodes.push("MAX_NET_BYTES_EXCEEDED");
  }
  if (netLines > maxNetLines) {
    reasonCodes.push("MAX_NET_LINES_EXCEEDED");
  }

  // 3. 80% 포화 시 1-in-1-out (`netBytes <= 0`) 강제
  const utilizationBefore = maxBytes > 0 ? +(bytesBefore / maxBytes).toFixed(4) : 0;
  const utilizationAfter = maxBytes > 0 ? +(bytesAfter / maxBytes).toFixed(4) : 0;
  if (bytesBefore >= maxBytes * saturation && netBytes > 0) {
    reasonCodes.push("SATURATION_1_IN_1_OUT_REQUIRED");
  }

  // 4. 신규 추가 줄의 5-gram 중복률(> 0.5) 검사 (기존 본문 재탕 및 패치 내 자기 복제 모두 포착)
  /** @type {Map<string, number>} */
  const beforeLineCounts = new Map();
  for (const l of beforeStr.replace(/\r\n/g, "\n").split("\n")) {
    const t = l.trim();
    if (!t) continue;
    beforeLineCounts.set(t, (beforeLineCounts.get(t) || 0) + 1);
  }
  /** @type {string[]} */
  const addedLines = [];
  const remainingCounts = new Map(beforeLineCounts);
  for (const l of afterStr.replace(/\r\n/g, "\n").split("\n")) {
    const t = l.trim();
    if (!t) continue;
    const rem = remainingCounts.get(t) || 0;
    if (rem > 0) {
      remainingCounts.set(t, rem - 1);
    } else {
      addedLines.push(t);
    }
  }

  const beforeShingleSet = new Set(extractWordShingles(beforeStr, shingleSize));
  const addedShingleList = extractWordShingles(addedLines.join(" "), shingleSize);
  let duplicateRatio = 0;
  if (addedShingleList.length > 0) {
    /** @type {Set<string>} */
    const seenFresh = new Set();
    let redundantCount = 0;
    for (const sh of addedShingleList) {
      if (beforeShingleSet.has(sh) || seenFresh.has(sh)) {
        redundantCount += 1;
      } else {
        seenFresh.add(sh);
      }
    }
    const rawDuplicateRatio = redundantCount / addedShingleList.length;
    if (rawDuplicateRatio > maxDuplicateRatio) {
      reasonCodes.push("REDUNDANT_RULE");
    }
    duplicateRatio = +rawDuplicateRatio.toFixed(4);
  }

  // 5. 순증(netBytes > 0) 시 정량 점수 이득(scoreGain) 및 KB당 효율 검증 (반올림 전 원값으로 엄격 비교!)
  /** @type {number | null} */
  let gainPerKb = null;
  if (netBytes > 0) {
    const gain = input.scoreGain;
    if (typeof gain !== "number" || !Number.isFinite(gain) || gain <= 0) {
      reasonCodes.push("NET_GROWTH_WITHOUT_SCORE_GAIN");
    } else {
      const rawGainPerKb = gain / (netBytes / 1024);
      if (rawGainPerKb < minGainPerKb) {
        reasonCodes.push("LOW_EFFICIENCY_GAIN_PER_KB");
      }
      gainPerKb = +rawGainPerKb.toFixed(4);
    }
  } else if (typeof input.scoreGain === "number" && Number.isFinite(input.scoreGain) && input.scoreGain < 0) {
    reasonCodes.push("SCORE_REGRESSION");
  }

  return {
    pass: reasonCodes.length === 0,
    reasonCodes,
    metrics: {
      bytesBefore,
      bytesAfter,
      netBytes,
      linesBefore,
      linesAfter,
      netLines,
      utilizationBefore,
      utilizationAfter,
      duplicateRatio,
      gainPerKb,
    },
  };
}

/**
 * CLI 인자에서 플래그 값을 추출한다.
 * @param {string[]} args
 * @param {string} flag
 */
function getOpt(args, flag) {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--")
    ? args[idx + 1]
    : undefined;
}

/**
 * `rsi-reflect` CLI 메인 진입점 (`summarize` / `check-budget`).
 * @param {string[]} [argv]
 */
export function main(argv = process.argv.slice(2)) {
  if (argv.length === 0 || argv.includes("-h") || argv.includes("--help")) {
    console.log(
      [
        "사용법:",
        "  rsi-reflect summarize    --as-of <ISO8601> [--project <owner/repo>] [--decisions-dir <dir>]",
        "                           [--taste-ledger <file>] [--rsi-dir <dirOrFile>] [--gh-snapshot <file>]",
        "                           [--split-salt <salt>|--split-salt-file <file>] [--out-holdout-queue <jsonl>]",
        "                           [--min-support <N>] [--min-distinct-refs <N>] [--from <ISO>] [--until <ISO>] [--compact]",
        "  rsi-reflect check-budget --path <targetRelPath> --before-file <path> --after-file <path>",
        "                           [--score-gain <number>] [--compact]",
      ].join("\n")
    );
    return 0;
  }

  const sub = argv[0];
  const compact = argv.includes("--compact");
  const emit = (obj) => {
    console.log(compact ? JSON.stringify(obj) : JSON.stringify(obj, null, 2));
  };

  if (sub === "summarize") {
    const asOf = getOpt(argv, "--as-of");
    if (!asOf) {
      emit({ ok: false, code: "MISSING_AS_OF", error: "결정론 랭킹을 위해 --as-of <ISO8601> 인자가 필수입니다." });
      return 2;
    }

    const rsiDirOpt = getOpt(argv, "--rsi-dir") || getOpt(argv, "--rsi-ledger");
    const rsiPaths = rsiDirOpt
      ? rsiDirOpt.split(",").map((s) => s.trim()).filter(Boolean)
      : [];

    const rawInputs = loadReflectInputs({
      decisionsDir: getOpt(argv, "--decisions-dir"),
      tasteLedgerPath: getOpt(argv, "--taste-ledger"),
      rsiLedgerPaths: rsiPaths,
      ghSnapshotPath: getOpt(argv, "--gh-snapshot") || getOpt(argv, "--reviews"),
    });

    const events = normalizeEvents(rawInputs, {
      project: getOpt(argv, "--project"),
      from: getOpt(argv, "--from"),
      until: getOpt(argv, "--until"),
    });

    const minSupportStr = getOpt(argv, "--min-support");
    const minRefsStr = getOpt(argv, "--min-distinct-refs");
    const clustered = clusterFailures(events, {
      minSupport: minSupportStr ? Number(minSupportStr) : 3,
      minDistinctRefs: minRefsStr ? Number(minRefsStr) : 2,
    });

    const ranked = rankClusters(clustered.clusters, { asOf });
    const rankedSecurity = rankClusters(clustered.securityClusters, { asOf });

    let splitSalt = getOpt(argv, "--split-salt") || "";
    const saltFile = getOpt(argv, "--split-salt-file");
    if (!splitSalt && saltFile) {
      splitSalt = readRegularFileNoFollow(saltFile).buffer.toString("utf8").trim();
    }

    const holdoutCandidates = splitSalt
      ? deriveHoldoutCandidates(ranked, {
          splitSalt,
          outQueuePath: getOpt(argv, "--out-holdout-queue"),
        })
      : [];

    const digest = buildReflectionDigest(ranked, {
      securityClusters: rankedSecurity,
    });

    emit({
      ok: true,
      v: 1,
      asOf,
      project: getOpt(argv, "--project") ? normalizeRepoKey(getOpt(argv, "--project")) : null,
      counts: {
        normalizedEvents: events.length,
        adoptedClusters: ranked.length,
        securityClusters: rankedSecurity.length,
        filteredOutClusters: clustered.filteredOutClusters.length,
        holdoutQueueCandidates: holdoutCandidates.length,
        invalidRows: rawInputs.invalidRows,
      },
      rankedClusters: ranked.map(({ events: _ev, ...rest }) => rest),
      securityClusters: rankedSecurity.map(({ events: _ev, ...rest }) => rest),
      holdoutCandidates,
      digest,
    });
    return 0;
  }

  if (sub === "check-budget") {
    const targetPath = getOpt(argv, "--path");
    const beforeFile = getOpt(argv, "--before-file");
    const afterFile = getOpt(argv, "--after-file");
    if (!targetPath || !afterFile) {
      emit({
        ok: false,
        code: "MISSING_ARGS",
        error: "--path 및 --after-file (선택 --before-file) 옵션이 필요합니다.",
      });
      return 2;
    }

    const beforeText =
      beforeFile && existsSync(beforeFile)
        ? readRegularFileNoFollow(beforeFile).buffer.toString("utf8")
        : "";
    const afterText = readRegularFileNoFollow(afterFile).buffer.toString("utf8");
    const gainOpt = getOpt(argv, "--score-gain");
    const scoreGain = gainOpt !== undefined ? Number(gainOpt) : null;

    const gateRes = evaluateCompressionGate({
      path: targetPath,
      before: beforeText,
      after: afterText,
      scoreGain,
    });
    emit(gateRes);
    return gateRes.pass ? 0 : 1;
  }

  emit({ ok: false, code: "UNKNOWN_SUBCOMMAND", error: `지원하지 않는 하위 명령: ${sub}` });
  return 2;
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
  try {
    process.exitCode = main();
  } catch (err) {
    console.error(
      JSON.stringify({
        ok: false,
        code: "REFLECT_ERROR",
        error: err instanceof Error ? err.message : String(err),
      })
    );
    process.exitCode = 1;
  }
}
