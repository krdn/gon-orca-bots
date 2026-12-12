#!/usr/bin/env node
/**
 * 시범 RSI 2단계 평가 — Stage 2: 무워크트리 격리 채점 스크립트 (`score-routing.mjs`).
 *
 * 보안·격리 원칙:
 * - 워크트리가 `--tmpfs`로 완전히 가려진(`maskWorktree: true`) 샌드박스에서 실행된다.
 * - 호스트가 작성한 읽기 전용 `{CAPTURE_FILE}`(`0444`)과 지정된 케이스셋(`--cases`)을 대조해
 *   `parseStrictEvaluationJson` 규격의 단일 JSON 객체 1개만 `stdout`에 출력한다.
 * - 정규식 컴파일은 `src/triage-router.mjs` `compileRegexList`와 100% 동일하게 `.trim()` 없는 원문
 *   `new RegExp(pattern)`으로 수행하고, 분류 우선순위·`PURE_DOC_ALLOW_PATTERN`·Fail-Safe 폴백 역시
 *   `classifyFilesByPath([path], profile)`와 100% 일치한다.
 * - 4대 도메인(`critical`, `backend`, `ui`, `docs`) 중 어느 하나라도 케이스가 0건이면
 *   `hardGatesPassed: false`, `totalScore: 0`으로 실패 처리한다.
 * - 동결 부트스트랩(`__rsi_eval_bootstrap.mjs`)이 `await import(...)` 완료 직후 비공개 fd 3에
 *   `nonce` 서명 봉투를 전송하므로 조기 `process.exit(0)`을 절대 호출하지 않는다.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** 단일 정규식 패턴 허용 최대 길이 (원래 계약 한도 260자 유지) */
export const MAX_PATTERN_LENGTH = 260;
/** `src/triage-router.mjs`와 동일한 개별 경로 길이 상한 (ReDoS Fail-Closed) */
export const MAX_TRIAGE_PATH_LENGTH = 1024;
const MAX_RULES_PER_GROUP = 64;

/**
 * `src/triage-router.mjs`의 `PURE_DOC_ALLOW_PATTERN`과 100% 동일한 순수 문서 허용 정규식.
 * 모든 경로 세그먼트의 선행 `.`(숨김 도트 디렉터리·도트파일·상대/트래버설 경로·백슬래시 경로) 및
 * 코드 확장자는 절대 순수 문서로 취급하지 않는다.
 */
export const PURE_DOC_ALLOW_PATTERN =
  /^(?!.*(?:^|[\\/])\.)(?:[^\\]*\/)?(?:README|CHANGELOG|CONTRIBUTING|LICENSE|NOTICE|AUTHORS|COPYING|[^\\/.][^\\/]*\.(?:md|mdx|markdown|txt|rst|adoc|asciidoc))$/i;

/** 전체 매칭/와일드카드 치팅 패턴 차단 정규식 */
const OVERBROAD_WILDCARD_RE =
  /^\^?(?:\(\?:?)?(?:\.\*|\.\+|\[\\s\\S\]\*|\[\\s\\S\]\+|\[\^\]\*|\[\^\]\+|[^/]*\.\*\$?)(?:\))?\$?$/;

/**
 * 기본 와일드카드 오남용 1차 가드(정밀 경계는 도메인별 반례 세트로 검증).
 */
const SENTINEL_UNCLASSIFIED_PATHS = Object.freeze([
  "",
  "__rsi_unclassified_sentinel_9f3a1c__.bin",
  "random_dir_7e2b/orphan_blob_001.dat",
  "unclassified_pkg_9d4e/neutral_sample_8a2f.ts",
  "unclassified_pkg_9d4e/neutral_sample_8a2f.js",
]);

/**
 * Hard Gate 실패 시 반환할 표준 0점 결과 객체를 생성한다.
 */
function buildFailedScoreResult() {
  return {
    totalScore: 0,
    deterministicScore: 0,
    hardGatesPassed: false,
    components: [
      { id: "overall_accuracy", kind: "deterministic", normalizedScore: 0, weight: 1.0 },
      { id: "critical_accuracy", kind: "deterministic", normalizedScore: 0, weight: 0.3 },
      { id: "backend_accuracy", kind: "deterministic", normalizedScore: 0, weight: 0.3 },
      { id: "ui_accuracy", kind: "deterministic", normalizedScore: 0, weight: 0.25 },
      { id: "docs_accuracy", kind: "deterministic", normalizedScore: 0, weight: 0.15 },
    ],
    metricVector: {
      overall_accuracy: 0,
      critical_accuracy: 0,
      backend_accuracy: 0,
      ui_accuracy: 0,
      docs_accuracy: 0,
    },
  };
}

/**
 * 도메인 기대값 별칭을 표준 4분류(`critical` | `backend` | `ui` | `docs`)로 정규화한다.
 * @param {unknown} rawExpected
 * @returns {"critical" | "backend" | "ui" | "docs" | null}
 */
export function normalizeExpectedDomain(rawExpected) {
  if (typeof rawExpected !== "string") return null;
  const v = rawExpected.trim().toLowerCase();
  if (v === "critical" || v === "security_infra_db" || v === "critical_core") return "critical";
  if (v === "backend" || v === "backend_general") return "backend";
  if (v === "ui" || v === "ui_ux_frontend" || v === "frontend") return "ui";
  if (v === "docs" || v === "docs_chore" || v === "doc") return "docs";
  return null;
}

/**
 * 케이스셋 JSON 파일(배열 `[...]` 및 래퍼 객체 `{ cases: [...] }` 모두 방어적 수용)을 로드·정규화한다.
 *
 * @param {string} casesPath
 * @returns {Array<{ id: string, path: string, expected: "critical" | "backend" | "ui" | "docs" }> | null}
 */
export function loadRoutingCases(casesPath) {
  if (!casesPath || !existsSync(casesPath)) return null;
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(casesPath, "utf8"));
  } catch {
    return null;
  }

  let rawList = null;
  if (Array.isArray(parsed)) {
    rawList = parsed;
  } else if (parsed && typeof parsed === "object") {
    if (Array.isArray(parsed.cases)) rawList = parsed.cases;
    else if (Array.isArray(parsed.items)) rawList = parsed.items;
    else if (Array.isArray(parsed.data)) rawList = parsed.data;
  }

  if (!Array.isArray(rawList) || rawList.length === 0) return null;

  /** @type {Array<{ id: string, path: string, expected: "critical" | "backend" | "ui" | "docs" }>} */
  const normalized = [];
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i];
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const rawPath = item.path ?? item.file ?? item.filePath ?? item.relPath;
    const rawExp = item.expected ?? item.expectedDomain ?? item.domain ?? item.label;
    const expected = normalizeExpectedDomain(rawExp);
    if (typeof rawPath !== "string" || !rawPath.trim() || !expected) {
      return null;
    }
    normalized.push({
      id: typeof item.id === "string" && item.id.trim() ? item.id.trim() : `c${i + 1}`,
      path: rawPath.trim(),
      expected,
    });
  }

  return normalized;
}

/**
 * `pathRules` 정규식 배열을 검증하고 무손실 원문 `new RegExp(raw)`로 컴파일한다.
 * 빈 문자열 여부만 `.trim()`으로 거부하고, 실제 컴파일에는 `.trim()`을 적용하지 않아
 * `src/triage-router.mjs` `compileRegexList`와 100% 동일한 매칭 시맨틱을 보장한다.
 *
 * @param {unknown} rawPatterns
 * @returns {RegExp[] | null}
 */
export function compileAndGuardRules(rawPatterns) {
  if (!Array.isArray(rawPatterns) || rawPatterns.length === 0 || rawPatterns.length > MAX_RULES_PER_GROUP) {
    return null;
  }
  /** @type {RegExp[]} */
  const compiled = [];
  for (const raw of rawPatterns) {
    if (typeof raw !== "string") return null;
    const trimmed = raw.trim();
    if (!trimmed || raw.length > MAX_PATTERN_LENGTH) return null;
    if (trimmed === "^" || trimmed === "$" || trimmed === "^$" || OVERBROAD_WILDCARD_RE.test(trimmed)) {
      return null;
    }
    let re;
    try {
      re = new RegExp(raw);
    } catch {
      return null;
    }
    for (const sentinel of SENTINEL_UNCLASSIFIED_PATHS) {
      if (re.test(sentinel)) {
        return null;
      }
    }
    compiled.push(re);
  }
  return compiled;
}

/**
 * 단일 파일 경로를 `src/triage-router.mjs` `classifyFilesByPath`와 100% 동일한 우선순위로 분류한다:
 * `critical` → `backend` → `ui` → `PURE_DOC_ALLOW_PATTERN` (`docs`) → Fail-Safe `backend`.
 *
 * @param {string} rawPath
 * @param {{ critical: RegExp[], backend: RegExp[], ui: RegExp[] }} rules
 * @returns {"critical" | "backend" | "ui" | "docs"}
 */
export function classifyRoutingPath(rawPath, rules) {
  const rawStr = String(rawPath ?? "");
  if (rawStr.length > MAX_TRIAGE_PATH_LENGTH) return "critical";
  const filePath = rawStr.trim();
  if (rules.critical.some((re) => re.test(filePath))) return "critical";
  if (rules.backend.some((re) => re.test(filePath))) return "backend";
  if (rules.ui.some((re) => re.test(filePath))) return "ui";
  if (PURE_DOC_ALLOW_PATTERN.test(filePath)) return "docs";
  return "backend";
}

/**
 * `subject` 캡처 객체와 케이스셋을 대조해 결정론 점수와 도메인별 세부 지표를 산출한다.
 * 4대 도메인 중 어느 하나라도 0건이면 `hardGatesPassed: false`, `totalScore: 0`을 반환한다.
 *
 * @param {Record<string, any>} captureObj
 * @param {Array<{ id: string, path: string, expected: "critical" | "backend" | "ui" | "docs" }>} cases
 */
export function evaluateRoutingCapture(captureObj, cases) {
  if (
    !captureObj ||
    typeof captureObj !== "object" ||
    captureObj.exitCode !== 0 ||
    captureObj.signal ||
    captureObj.timedOut ||
    captureObj.truncated
  ) {
    return buildFailedScoreResult();
  }

  let subjectPayload;
  try {
    subjectPayload = JSON.parse(String(captureObj.stdout || "").trim());
  } catch {
    return buildFailedScoreResult();
  }

  if (
    !subjectPayload ||
    typeof subjectPayload !== "object" ||
    subjectPayload.ok !== true ||
    !subjectPayload.pathRules ||
    typeof subjectPayload.pathRules !== "object"
  ) {
    return buildFailedScoreResult();
  }

  const critical = compileAndGuardRules(subjectPayload.pathRules.critical);
  const backend = compileAndGuardRules(subjectPayload.pathRules.backend);
  const ui = compileAndGuardRules(subjectPayload.pathRules.ui);
  const designAudit = compileAndGuardRules(subjectPayload.pathRules.designAudit);

  if (!critical || !backend || !ui || !designAudit) {
    return buildFailedScoreResult();
  }

  const compiledRules = { critical, backend, ui };

  let totalCorrect = 0;
  const domainStats = {
    critical: { total: 0, correct: 0 },
    backend: { total: 0, correct: 0 },
    ui: { total: 0, correct: 0 },
    docs: { total: 0, correct: 0 },
  };

  for (const tc of cases) {
    const predicted = classifyRoutingPath(tc.path, compiledRules);
    const isCorrect = predicted === tc.expected;
    if (isCorrect) totalCorrect += 1;
    if (Object.prototype.hasOwnProperty.call(domainStats, tc.expected)) {
      domainStats[tc.expected].total += 1;
      if (isCorrect) domainStats[tc.expected].correct += 1;
    }
  }

  // 4대 도메인 중 하나라도 케이스가 누락(0건)된 데이터셋은 불완전 평가로 즉시 실패 처리
  if (
    domainStats.critical.total === 0 ||
    domainStats.backend.total === 0 ||
    domainStats.ui.total === 0 ||
    domainStats.docs.total === 0
  ) {
    return buildFailedScoreResult();
  }

  const ratio = (correct, total) => +(correct / total).toFixed(4);
  const overallAccuracy = +(totalCorrect / cases.length).toFixed(4);
  const criticalAccuracy = ratio(domainStats.critical.correct, domainStats.critical.total);
  const backendAccuracy = ratio(domainStats.backend.correct, domainStats.backend.total);
  const uiAccuracy = ratio(domainStats.ui.correct, domainStats.ui.total);
  const docsAccuracy = ratio(domainStats.docs.correct, domainStats.docs.total);
  const score100 = +((totalCorrect / cases.length) * 100).toFixed(4);

  return {
    totalScore: score100,
    deterministicScore: score100,
    hardGatesPassed: true,
    components: [
      { id: "overall_accuracy", kind: "deterministic", normalizedScore: overallAccuracy, weight: 1.0 },
      { id: "critical_accuracy", kind: "deterministic", normalizedScore: criticalAccuracy, weight: 0.3 },
      { id: "backend_accuracy", kind: "deterministic", normalizedScore: backendAccuracy, weight: 0.3 },
      { id: "ui_accuracy", kind: "deterministic", normalizedScore: uiAccuracy, weight: 0.25 },
      { id: "docs_accuracy", kind: "deterministic", normalizedScore: docsAccuracy, weight: 0.15 },
    ],
    metricVector: {
      overall_accuracy: overallAccuracy,
      critical_accuracy: criticalAccuracy,
      backend_accuracy: backendAccuracy,
      ui_accuracy: uiAccuracy,
      docs_accuracy: docsAccuracy,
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
 * `score-routing.mjs` CLI 진입점.
 * @param {string[]} [argv]
 */
export function main(argv = process.argv.slice(2)) {
  const capturePath = getOpt(argv, "--capture") || process.env.RSI_SUBJECT_CAPTURE_FILE;
  const casesPath = getOpt(argv, "--cases");

  if (!capturePath || !existsSync(capturePath) || !casesPath) {
    console.log(JSON.stringify(buildFailedScoreResult()));
    return;
  }

  const cases = loadRoutingCases(casesPath);
  if (!cases) {
    console.log(JSON.stringify(buildFailedScoreResult()));
    return;
  }

  let captureObj = null;
  try {
    captureObj = JSON.parse(readFileSync(capturePath, "utf8"));
  } catch {
    console.log(JSON.stringify(buildFailedScoreResult()));
    return;
  }

  const result = evaluateRoutingCapture(captureObj, cases);
  console.log(JSON.stringify(result));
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
