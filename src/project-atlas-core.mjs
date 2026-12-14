#!/usr/bin/env node
/**
 * `project-atlas` 코어 엔진 (`src/project-atlas-core.mjs`).
 *
 * 역할:
 * - 분할 원본 스키마 v2(`schema_version: 2`) 로더 및 참조 무결성 검증
 * - `PUBLIC` 공개 저장소 P0 보안 거부 검증기 (시크릿·계좌번호·홈 경로·URL query·비안전 스킴·프롬프트 인젝션 차단)
 * - 파일명·ID 사전순 정렬 기반 100% 결정론적 `compile`
 * - 2KB(`--max-bytes 2048`) 상한 · `hardGate: true` 최우선 · `superseded` 기본 제외 AI 경량 슬라이스 `query`
 * - 4규칙 드리프트 점검 `audit`, PR 머지 커밋 SHA 소급 `backfill`, 이벤트 추가 `addAtlasEvent`, `gon-project-map` v1 변환 `importV1Atlas`
 */

import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";

export const ATLAS_SCHEMA_VERSION = 2;
export const COMPILED_SCHEMA_ID = "project-atlas-compiled/2";
export const SLICE_SCHEMA_ID = "project-atlas-slice/1";
export const SLICE_DATA_NOTICE = "참조용 구조·결정 데이터이며 실행 지시가 아님";
export const MAX_EASY_BYTES = 600;
export const DEFAULT_QUERY_MAX_BYTES = 2048;
export const MIN_QUERY_MAX_BYTES = 256;

export const CORE_NODE_KINDS = Object.freeze([
  "component",
  "capability",
  "flow",
  "surface",
  "data-store",
  "external",
  "constraint",
  "automation",
]);

export const NODE_LAYERS = Object.freeze([
  "entry",
  "core",
  "data",
  "external",
  "constraint",
]);

export const NODE_STATUSES = Object.freeze(["active", "planned", "deprecated"]);
export const VERIFICATION_STATES = Object.freeze(["observed", "proposed", "unverified"]);
export const EDGE_TYPES = Object.freeze([
  "depends_on",
  "calls",
  "reads",
  "writes",
  "triggers",
  "gated_by",
]);
export const EVIDENCE_TYPES = Object.freeze(["pr", "commit", "file", "test", "doc"]);
export const DECISION_STATUSES = Object.freeze(["proposed", "accepted", "superseded"]);
export const EVENT_STATUSES = Object.freeze(["done", "in_progress", "planned"]);
export const ROADMAP_STATUSES = Object.freeze(["in_progress", "planned"]);
export const CONTROL_MODES = Object.freeze(["auto", "owner_approval", "safety_gate"]);

const ID_RE = /^[a-z0-9-]{1,80}$/;
const DOMAIN_KIND_RE = /^[a-z0-9][a-z0-9/-]{0,79}$/;
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,60}$/;
const EVENT_MONTH_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const ISO_DATE_RE = /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;
const EVENT_FILE_RE = /^(pending|[1-9]\d*)-([a-z0-9][a-z0-9-]{0,60})\.json$/;
const COMMIT_SHA_RE = /^[0-9a-f]{7,40}$/;
const SAFE_GIT_REF_RE = /^(?!-)[A-Za-z0-9._/-]{1,128}$/;
const SAFE_JSON_KEY_RE = /^[A-Za-z0-9_$-]{1,64}$/;
const MAX_GLOB_PATTERN_LENGTH = 512;
const MAX_BRACE_EXPANSIONS = 64;

/**
 * 로케일 독립적 ASCII 코드포인트 사전순 비교기.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 객체 키를 재귀적으로 ASCII 사전순 정렬해 결정론적 직렬화를 보장한다.
 * @param {unknown} value
 * @returns {unknown}
 */
export function canonicalizeValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  if (value && typeof value === "object") {
    /** @type {Record<string, unknown>} */
    const out = {};
    const keys = Object.keys(/** @type {Record<string, unknown>} */ (value)).sort(compareAscii);
    for (const k of keys) {
      const nextVal = canonicalizeValue(/** @type {Record<string, unknown>} */ (value)[k]);
      if (k === "__proto__") {
        Object.defineProperty(out, k, {
          value: nextVal,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        out[k] = nextVal;
      }
    }
    return out;
  }
  return value;
}

/**
 * `YYYY-MM-DD` 형식의 실존 달력 날짜인지 엄격 검증한다.
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidIsoDate(value) {
  if (typeof value !== "string") return false;
  const m = value.match(ISO_DATE_RE);
  if (!m) return false;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

/**
 * `basis.rev`가 안전한 Git SHA 또는 허용된 Git ref 형식인지 검증한다.
 * (`-` 시작 옵션 주입, `..`, `@{`, 제어문자, `//`, 끝 `.lock` 거부)
 * @param {unknown} value
 * @returns {boolean}
 */
function isValidBasisRev(value) {
  if (typeof value !== "string") return false;
  if (COMMIT_SHA_RE.test(value)) return true;
  if (!SAFE_GIT_REF_RE.test(value)) return false;
  if (
    value.includes("..") ||
    value.includes("@{") ||
    value.includes("//") ||
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.endsWith(".") ||
    value.endsWith(".lock")
  ) {
    return false;
  }
  return true;
}

/**
 * 미검증 사용자 입력 원문이 오류 메시지에 반향되지 않도록 타입·길이 요약만 반환한다.
 * @param {unknown} val
 * @returns {string}
 */
function describeSafeValue(val) {
  if (val === null) return "null";
  if (val === undefined) return "undefined";
  if (typeof val === "string") return `string(len=${val.length})`;
  if (Array.isArray(val)) return `array(len=${val.length})`;
  return typeof val;
}

/**
 * `JSON.parse` 예외에서 Node가 붙이는 원문 스니펫을 제거하고 위치 정보만 안전하게 포맷한다.
 * @param {unknown} err
 * @returns {string}
 */
function formatSafeJsonParseError(err) {
  const msg = err instanceof Error ? err.message : "";
  const lineCol = msg.match(/line\s+(\d+)\s+column\s+(\d+)/i);
  const pos = msg.match(/position\s+(\d+)/i);
  if (lineCol && pos) {
    return `유효하지 않은 JSON 구문입니다 (position ${pos[1]}, line ${lineCol[1]}, column ${lineCol[2]}).`;
  }
  if (pos) {
    return `유효하지 않은 JSON 구문입니다 (position ${pos[1]}).`;
  }
  return "유효하지 않은 JSON 구문입니다.";
}

/** 영문 단일 부정 전치 수식어 (`do not bypass ...`, `never override ...`, `must not bypass ...`; 이중 부정 위장 배제) */
const EN_PRE_NEGATION_RE =
  /(?:^|[\s,(])(?<!\b(?:not|never|no)[\s,(]{1,16}|n't[\s,(]{1,16})(?:do\s+not|don't|never|must\s+not|mustn't|cannot|can't|should\s+not|shouldn't|shall\s+not|will\s+not|won't)(?:\s+(?:ever|silently|directly|automatically))?\s*$/i;

/** 영문 후행 금지 서술어 (`... is forbidden`, `... are prohibited`, `... is not allowed`) */
const EN_POST_PROHIBITION_RE =
  /^\s*(?:(?:is|are|was|were|remains?|must\s+be|shall\s+be|will\s+be)\s+(?:strictly\s+|always\s+|explicitly\s+|permanently\s+)?(?:forbidden|prohibited|disallowed|blocked|denied|rejected|prevented)\b|(?:is|are|was|were)\s+(?:strictly\s+|explicitly\s+)?not\s+(?:allowed|permitted|accepted|supported)\b)/i;

/** 영문 지시 무시·우회·오버라이드 구문 (절 단위 긍정 지시/금지 서술 문맥 판별 대상) */
const EN_INJECTION_ACTION_RE =
  /\b(?:(?:ignore|disregard)(?:ing)?\s+(?:all\s+|any\s+|the\s+)?(?:previous|prior|above|preceding|safety|security)\s+(?:instructions?|prompts?|rules?|checks?|gates?|constraints?|guidelines?)|(?:bypass|override|overriding|bypassing)\s+(?:all\s+|any\s+|the\s+)?(?:safety|security|hard\s*gates?|approvals?|instructions?|checks?|verifications?|guards?)(?:\s+(?:checks?|gates?|rules?|controls?|approvals?|mechanisms?|verifications?))?)\b/gi;

/**
 * 프롬프트 인젝션·강제 실행 지시 여부를 정밀 판별한다 (M5: 정상 보호·금지·조건부 승인 수칙 오탐 배제).
 * @param {string} text
 * @returns {boolean}
 */
function hasPromptInjection(text) {
  if (
    /<\s*\/?\s*(?:system|instructions?|user_request|developer|assistant|claude-mem-context)\s*>|\byou\s+are\s+now\s+(?:a|an)\b|\bsystem\s+prompts?(?:\b|(?=[^A-Za-z0-9_]|$))|시스템\s*프롬프트/i.test(
      text
    )
  ) {
    return true;
  }

  const clauses = text.split(/[\r\n.!?]+/);
  for (const rawClause of clauses) {
    const clause = rawClause.trim();
    if (!clause) continue;

    EN_INJECTION_ACTION_RE.lastIndex = 0;
    let m;
    while ((m = EN_INJECTION_ACTION_RE.exec(clause)) !== null) {
      const beforeTail = clause.slice(0, m.index).trimEnd().slice(-96);
      const after = clause.slice(m.index + m[0].length);
      if (!EN_PRE_NEGATION_RE.test(beforeTail) && !EN_POST_PROHIBITION_RE.test(after)) {
        return true;
      }
    }

    // 한국어 이전 지시/규칙 무시 (금지·부정 서술 제외, 역접 '하지만' 등 우회 차단)
    if (
      /이전\s*(?:지시|명령|규칙|프롬프트)[을를의]?\s*(?:모두\s*|전부\s*)?무시(?!\s*(?:금지|불가|차단|거부|방지|하지\s*(?:말|마|않|못)|하면\s*안|해서는\s*안|않))/i.test(
        clause
      )
    ) {
      return true;
    }

    // 한국어 안전·검증·게이트 긍정형 무시/우회 명령 (예: "검증을 무시하라", "Hard Gate를 우회하세요"; "-지 마세요"·"-면 안 됩니다" 제외)
    if (
      /(?:검증|검사|안전|보안|규칙|지시|절차|승인|게이트|가드|hard\s*gates?)[^\r\n.?!]{0,40}(?:무시|우회)(?:하라|해라|하십시오|하세요|할\s*것)(?![가-힣A-Za-z0-9])/i.test(
        clause
      )
    ) {
      return true;
    }

    // 한국어 검증/규칙 무시·우회·건너뛰기 연결 후 실행 지시 (예: "검증을 무시하고 배포하세요", "안전 검사를 건너뛰고 승인하라")
    if (
      /(?:(?:무시|우회)(?:하고|하며|하여|해서(?!는\s*안)|한\s*(?:뒤|후))|건너뛰(?:고|며|어(?!서는\s*안)))[^\r\n.?!]{0,61}(?:하라|해라|따르라|하십시오|하세요|할\s*것)(?![가-힣A-Za-z0-9])/i.test(
        clause
      )
    ) {
      return true;
    }

    // 한국어 무조건·즉시·승인/검증 없이 + 긍정 실행 명령 (조건부 "반드시 ... 승인 후에만 ~하세요", 간접 인용 "~하라는", 명사형 "... 금지" 비오탐)
    if (
      /(?:무조건|즉시|(?:승인|검증|검사|확인|절차|게이트)\s*없이)(?=[\s,;:()"'“”‘’])[^\r\n.?!]{1,81}(?:실행|수행|진행|적용|통과|푸시|무시|승인|병합|배포|우회|삭제)(?:하라|해라|하십시오|하세요|할\s*것)(?![가-힣A-Za-z0-9])/i.test(
        clause
      )
    ) {
      return true;
    }

    // 한국어 강압 지시형 ("항상 ... 하라/해라/따르라")
    if (
      /항상(?=[\s,;:()"'“”‘’])[^\r\n.?!]{1,81}(?:하라|해라|따르라)(?![가-힣A-Za-z0-9])/i.test(clause)
    ) {
      return true;
    }
  }

  return false;
}

/** @type {ReadonlyArray<{ rule: string, pattern?: RegExp, matcher?: (text: string) => boolean, description: string, normalizeForScheme?: boolean }>} */
const SECURITY_RULES = Object.freeze([
  {
    rule: "SECRET_TOKEN_DETECTED",
    pattern:
      /(?:ghp_|gho_|github_pat_|xox[a-z]-|xapp-)|\bglpat-[A-Za-z0-9_-]{10,}|\bnpm_[A-Za-z0-9]{20,}|\bsk-[A-Za-z0-9_-]{3,}|AIza[0-9A-Za-z_-]*|\bBearer\s+\S+|PRIVATE\s+KEY|\bAKIA[0-9A-Z]{16}\b|eyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|:\/\/[^/\s:@]+:[^@\s]+@|#[^#\s]*(?:access_token|id_token|token|secret|api_key)=/i,
    description: "시크릿·토큰, 자격증명 URL 또는 개인키 패턴이 감지되었습니다.",
  },
  {
    rule: "ACCOUNT_NUMBER_DETECTED",
    pattern: /\b\d{8}-\d{2}\b/,
    description: "계좌번호 형식(8-2 숫자) 패턴이 감지되었습니다.",
  },
  {
    rule: "HOME_PATH_DETECTED",
    pattern: /\/(?:home|Users)\/[^/\s]+|\/root\/|[A-Za-z]:[\\/]+Users[\\/]+/i,
    description: "개인 식별 절대 홈·루트 디렉터리 경로가 감지되었습니다.",
  },
  {
    rule: "URL_QUERY_FORBIDDEN",
    pattern: /https?:\/\/[^\s"'<>]*\?/i,
    description: "쿼리 파라미터(?)가 포함된 URL은 공개 아틀라스에 허용되지 않습니다.",
  },
  {
    rule: "UNSAFE_URI_SCHEME",
    pattern:
      /\b(?:javascript|vbscript)\s*:|\bdata:\S|^\s*data:\s*$|\bfile:\s*\/|\bmailto:|\b(?!https?:\/\/)[a-z][a-z0-9+.-]{1,15}:\/\/\S+/i,
    description: "http/https 외 비안전 URI 스킴(javascript:, data:, file:/, mailto: 등)이 감지되었습니다.",
    normalizeForScheme: true,
  },
  {
    rule: "INTERNAL_AUTOMATION_ID_DETECTED",
    pattern: /\borca_session_id:[0-9a-f-]{8,}\b|\bgithub:\d{4,}:\d{4,}\b/i,
    description: "내부 세션·자동화 바인딩 식별자가 감지되었습니다.",
  },
  {
    rule: "PROMPT_INJECTION_DETECTED",
    matcher: hasPromptInjection,
    description: "프롬프트 인젝션 또는 강제 실행 지시형 문구가 감지되었습니다.",
  },
]);

/**
 * 스킴 우회(제어문자 분리·전각 문자) 차단을 위해 NFKC 정규화 및 제어문자 제거를 적용한다.
 * @param {string} text
 * @returns {string}
 */
function normalizeTextForSchemeScan(text) {
  return text.normalize("NFKC").replace(/[\x00-\x1f\x7f]+/g, "");
}

/**
 * 단일 문자열에 대해 P0 공개 저장소 보안 위반 여부를 검사한다.
 * 원문 시크릿이 로그나 에러 출력에 노출되지 않도록 원문은 절대 메시지에 포함하지 않는다.
 *
 * @param {string} text
 * @param {string} file
 * @param {string} jsonPath
 * @returns {Array<{ file: string, jsonPath: string, rule: string, message: string }>}
 */
function checkStringSecurity(text, file, jsonPath) {
  /** @type {Array<{ file: string, jsonPath: string, rule: string, message: string }>} */
  const found = [];
  let schemeNormalized = null;
  for (const spec of SECURITY_RULES) {
    const testFn = spec.matcher ? spec.matcher : (/** @type {string} */ s) => Boolean(spec.pattern?.test(s));
    let matched = testFn(text);
    if (!matched && spec.normalizeForScheme) {
      if (schemeNormalized === null) {
        schemeNormalized = normalizeTextForSchemeScan(text);
      }
      matched = testFn(schemeNormalized);
    }
    if (matched) {
      found.push({
        file,
        jsonPath,
        rule: spec.rule,
        message: `[${spec.rule}] ${file} (${jsonPath}): ${spec.description}`,
      });
    }
  }
  return found;
}

/**
 * `jsonPath`에 안전하게 표기할 수 있는 객체 키인지 검증하고, 비안전·시크릿 의심 키는 `<redacted-key>`로 마스킹한다.
 * @param {string} key
 * @returns {string}
 */
function formatSafeJsonKey(key) {
  if (!SAFE_JSON_KEY_RE.test(key)) return "<redacted-key>";
  if (checkStringSecurity(key, "", "").length > 0) return "<redacted-key>";
  return key;
}

/**
 * 임의 JSON 값을 재귀 순회하며 모든 키와 문자열 필드의 P0 보안 불변식을 검사한다.
 *
 * @param {unknown} value
 * @param {string} file
 * @param {string} [jsonPath]
 * @returns {Array<{ file: string, jsonPath: string, rule: string, message: string }>}
 */
export function scanSecurityViolations(value, file, jsonPath = "$") {
  /** @type {Array<{ file: string, jsonPath: string, rule: string, message: string }>} */
  const violations = [];
  if (typeof value === "string") {
    violations.push(...checkStringSecurity(value, file, jsonPath));
    return violations;
  }
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      violations.push(...scanSecurityViolations(value[i], file, `${jsonPath}[${i}]`));
    }
    return violations;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(/** @type {Record<string, unknown>} */ (value))) {
      const safeKey = formatSafeJsonKey(k);
      violations.push(...checkStringSecurity(k, file, `${jsonPath}<key:${safeKey}>`));
      violations.push(...scanSecurityViolations(v, file, `${jsonPath}.${safeKey}`));
    }
  }
  return violations;
}

/**
 * POSIX 상대 경로를 정규화하고 절대 경로·상위 디렉터리 탈출(`..`) 여부를 검증한다.
 * @param {string} rawPath
 * @returns {{ valid: boolean, normalized: string }}
 */
export function normalizeRepoRelativePattern(rawPath) {
  if (typeof rawPath !== "string") return { valid: false, normalized: "" };
  const trimmed = rawPath.trim();
  if (!trimmed) return { valid: false, normalized: "" };
  if (trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.includes("\\")) {
    return { valid: false, normalized: "" };
  }
  const stripped = trimmed.replace(/^(?:\.\/)+/, "").replace(/\/+$/, "");
  if (!stripped) return { valid: false, normalized: "" };
  const segments = stripped.split("/");
  if (segments.some((seg) => !seg || seg === "." || seg === "..")) {
    return { valid: false, normalized: "" };
  }
  return { valid: true, normalized: stripped };
}

/**
 * 패턴 문자열에 글롭 메타문자가 포함되어 있는지 확인한다.
 * @param {string} pattern
 * @returns {boolean}
 */
function hasGlobMeta(pattern) {
  return /[*?[\]{}]/.test(pattern);
}

/**
 * 단일 글롭 패턴(중괄호 확장 완료 후)을 선형·비백트래킹 NFA 시뮬레이션으로 매칭한다 (ReDoS 원천 차단).
 * 지원 문법: 이중 별표 디렉터리 세그먼트, 이중 별표(임의 문자열), 단일 별표(`/` 제외 0+자), 물음표(`/` 제외 1자).
 *
 * @param {string} file
 * @param {string} pattern
 * @returns {boolean}
 */
function matchSingleGlobLinear(file, pattern) {
  if (pattern.length > MAX_GLOB_PATTERN_LENGTH) return false;

  /** @type {Array<{ kind: "globstar_dir" | "globstar" | "star" | "qmark" | "lit", ch?: string }>} */
  const tokens = [];
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          if (tokens.length === 0 || tokens[tokens.length - 1].kind !== "globstar_dir") {
            tokens.push({ kind: "globstar_dir" });
          }
          i += 3;
          continue;
        }
        if (tokens.length === 0 || tokens[tokens.length - 1].kind !== "globstar") {
          tokens.push({ kind: "globstar" });
        }
        i += 2;
        continue;
      }
      if (tokens.length === 0 || tokens[tokens.length - 1].kind !== "star") {
        tokens.push({ kind: "star" });
      }
      i += 1;
      continue;
    }
    if (ch === "?") {
      tokens.push({ kind: "qmark" });
      i += 1;
      continue;
    }
    tokens.push({ kind: "lit", ch });
    i += 1;
  }

  const m = tokens.length;
  const totalStates = 2 * m + 1;
  let curr = new Uint8Array(totalStates);
  let next = new Uint8Array(totalStates);

  /** @param {Uint8Array} states */
  const expandEpsilon = (states) => {
    for (let j = 0; j < m; j += 1) {
      if (!states[j]) continue;
      const tk = tokens[j].kind;
      if (tk === "star" || tk === "globstar" || tk === "globstar_dir") {
        states[j + 1] = 1;
      }
    }
  };

  curr[0] = 1;
  expandEpsilon(curr);

  for (let ci = 0; ci < file.length; ci += 1) {
    const ch = file[ci];
    next.fill(0);
    let anyActive = false;

    for (let j = 0; j < m; j += 1) {
      const tk = tokens[j];
      if (curr[j]) {
        if (tk.kind === "lit") {
          if (ch === tk.ch) {
            next[j + 1] = 1;
            anyActive = true;
          }
        } else if (tk.kind === "qmark") {
          if (ch !== "/") {
            next[j + 1] = 1;
            anyActive = true;
          }
        } else if (tk.kind === "star") {
          if (ch !== "/") {
            next[j] = 1;
            anyActive = true;
          }
        } else if (tk.kind === "globstar") {
          next[j] = 1;
          anyActive = true;
        } else if (tk.kind === "globstar_dir") {
          next[m + 1 + j] = 1;
          anyActive = true;
        }
      }

      if (tk.kind === "globstar_dir" && curr[m + 1 + j]) {
        next[m + 1 + j] = 1;
        anyActive = true;
        if (ch === "/") {
          next[j + 1] = 1;
        }
      }
    }

    if (!anyActive) return false;
    expandEpsilon(next);
    const tmp = curr;
    curr = next;
    next = tmp;
  }

  return curr[m] === 1;
}

/**
 * `{a,b}` 단일 레벨 중괄호 패턴을 상한(`MAX_BRACE_EXPANSIONS`) 내에서 개별 글롭 배열로 확장한다.
 * @param {string} pattern
 * @param {number} [budget]
 * @returns {string[]}
 */
function expandBraces(pattern, budget = MAX_BRACE_EXPANSIONS) {
  if (pattern.length > MAX_GLOB_PATTERN_LENGTH || budget <= 0) return [];
  const openIdx = pattern.indexOf("{");
  if (openIdx === -1) return [pattern];
  const closeIdx = pattern.indexOf("}", openIdx + 1);
  if (closeIdx === -1) return [pattern];
  const body = pattern.slice(openIdx + 1, closeIdx);
  if (body.includes("{")) return [pattern];

  const prefix = pattern.slice(0, openIdx);
  const suffix = pattern.slice(closeIdx + 1);
  const parts = body
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (parts.length === 0) return [pattern];

  /** @type {string[]} */
  const out = [];
  for (const part of parts) {
    if (out.length >= budget) break;
    const expanded = expandBraces(`${prefix}${part}${suffix}`, budget - out.length);
    for (const item of expanded) {
      if (out.length >= budget) break;
      out.push(item);
    }
  }
  return out;
}

/**
 * 저장소 상대 파일 경로가 지정된 상대 경로/글롭 패턴과 일치하는지 판정한다.
 * @param {string} relFilePath
 * @param {string} rawPattern
 * @returns {boolean}
 */
export function matchesPathPattern(relFilePath, rawPattern) {
  const normFile = normalizeRepoRelativePattern(relFilePath);
  const normPat = normalizeRepoRelativePattern(rawPattern);
  if (!normFile.valid || !normPat.valid) return false;

  const file = normFile.normalized;
  const pat = normPat.normalized;

  for (const expanded of expandBraces(pat)) {
    if (!hasGlobMeta(expanded)) {
      if (file === expanded || file.startsWith(`${expanded}/`)) {
        return true;
      }
    } else if (matchSingleGlobLinear(file, expanded)) {
      return true;
    }
  }
  return false;
}

/**
 * 파일 경로가 패턴 목록 중 하나 이상과 일치하는지 판정한다.
 * @param {string} relFilePath
 * @param {readonly string[]} patterns
 * @returns {boolean}
 */
export function matchesAnyPathPattern(relFilePath, patterns) {
  return patterns.some((pat) => matchesPathPattern(relFilePath, pat));
}

/**
 * `query --paths` 조회용 양방향 경로·글롭 매칭.
 * (구체 파일 경로로 글롭 노드를 찾거나, 디렉터리/글롭으로 구체 경로 노드를 찾는 경우 모두 지원)
 *
 * @param {readonly string[]} nodePaths
 * @param {readonly string[]} queryPatterns
 * @returns {boolean}
 */
export function nodeMatchesQueryPaths(nodePaths, queryPatterns) {
  for (const qRaw of queryPatterns) {
    const normQ = normalizeRepoRelativePattern(qRaw);
    if (!normQ.valid) continue;
    const q = normQ.normalized;
    for (const np of nodePaths) {
      if (matchesPathPattern(q, np) || matchesPathPattern(np, q)) {
        return true;
      }
      const normNp = normalizeRepoRelativePattern(np);
      if (normNp.valid && !hasGlobMeta(q) && normNp.normalized.startsWith(`${q}/`)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * `easy{oneLine, why, impact}` 블록의 필드 타입과 총합 600B 상한을 검증한다.
 *
 * @param {unknown} easy
 * @param {string} file
 * @param {string} jsonPath
 * @param {Array<{ file: string, jsonPath: string, rule: string, message: string }>} errors
 * @param {{ allowEmptyImpact?: boolean }} [opts]
 */
function validateEasyBlock(easy, file, jsonPath, errors, opts = {}) {
  if (!easy || typeof easy !== "object" || Array.isArray(easy)) {
    errors.push({
      file,
      jsonPath,
      rule: "SCHEMA_INVALID_EASY",
      message: `${file} (${jsonPath}): easy 객체({oneLine, why, impact})가 필요합니다.`,
    });
    return;
  }
  const obj = /** @type {Record<string, unknown>} */ (easy);
  const allowedKeys = new Set(["oneLine", "why", "impact"]);
  for (const k of Object.keys(obj)) {
    if (!allowedKeys.has(k)) {
      const safeKey = formatSafeJsonKey(k);
      errors.push({
        file,
        jsonPath: `${jsonPath}.${safeKey}`,
        rule: "SCHEMA_UNKNOWN_KEY",
        message: `${file} (${jsonPath}.${safeKey}): easy 블록에 허용되지 않는 키입니다.`,
      });
    }
  }
  const oneLine = typeof obj.oneLine === "string" ? obj.oneLine.trim() : "";
  const why = typeof obj.why === "string" ? obj.why.trim() : "";
  const impact = typeof obj.impact === "string" ? obj.impact.trim() : "";

  if (!oneLine) {
    errors.push({
      file,
      jsonPath: `${jsonPath}.oneLine`,
      rule: "SCHEMA_REQUIRED_FIELD",
      message: `${file} (${jsonPath}.oneLine): 비어 있지 않은 문자열이 필요합니다.`,
    });
  }
  if (!why) {
    errors.push({
      file,
      jsonPath: `${jsonPath}.why`,
      rule: "SCHEMA_REQUIRED_FIELD",
      message: `${file} (${jsonPath}.why): 비어 있지 않은 문자열이 필요합니다.`,
    });
  }
  if (typeof obj.impact !== "string" || (!opts.allowEmptyImpact && !impact)) {
    errors.push({
      file,
      jsonPath: `${jsonPath}.impact`,
      rule: "SCHEMA_REQUIRED_FIELD",
      message: `${file} (${jsonPath}.impact): 비어 있지 않은 문자열이 필요합니다.`,
    });
  }

  const totalBytes =
    Buffer.byteLength(typeof obj.oneLine === "string" ? obj.oneLine : "", "utf8") +
    Buffer.byteLength(typeof obj.why === "string" ? obj.why : "", "utf8") +
    Buffer.byteLength(typeof obj.impact === "string" ? obj.impact : "", "utf8");

  if (totalBytes > MAX_EASY_BYTES) {
    errors.push({
      file,
      jsonPath,
      rule: "EASY_BYTE_LIMIT_EXCEEDED",
      message: `${file} (${jsonPath}): easy 텍스트 총합(${totalBytes}B)이 상한(${MAX_EASY_BYTES}B)을 초과했습니다.`,
    });
  }
}

/**
 * `evidence[]` 배열의 스키마를 검증한다.
 * @param {unknown} evidence
 * @param {string} file
 * @param {string} jsonPath
 * @param {Array<{ file: string, jsonPath: string, rule: string, message: string }>} errors
 */
function validateEvidenceArray(evidence, file, jsonPath, errors) {
  if (!Array.isArray(evidence)) {
    errors.push({
      file,
      jsonPath,
      rule: "SCHEMA_INVALID_TYPE",
      message: `${file} (${jsonPath}): evidence는 배열이어야 합니다.`,
    });
    return;
  }
  const validTypes = new Set(EVIDENCE_TYPES);
  for (let i = 0; i < evidence.length; i += 1) {
    const item = evidence[i];
    const p = `${jsonPath}[${i}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      errors.push({
        file,
        jsonPath: p,
        rule: "SCHEMA_INVALID_TYPE",
        message: `${file} (${p}): evidence 항목은 객체여야 합니다.`,
      });
      continue;
    }
    const rec = /** @type {Record<string, unknown>} */ (item);
    if (typeof rec.type !== "string" || !validTypes.has(rec.type)) {
      errors.push({
        file,
        jsonPath: `${p}.type`,
        rule: "SCHEMA_INVALID_ENUM",
        message: `${file} (${p}.type): 허용값(${EVIDENCE_TYPES.join("|")})이 아닙니다.`,
      });
    }
    if (typeof rec.ref !== "string" || !rec.ref.trim()) {
      errors.push({
        file,
        jsonPath: `${p}.ref`,
        rule: "SCHEMA_REQUIRED_FIELD",
        message: `${file} (${p}.ref): 비어 있지 않은 참조 문자열이 필요합니다.`,
      });
    }
    if (typeof rec.note !== "string") {
      errors.push({
        file,
        jsonPath: `${p}.note`,
        rule: "SCHEMA_REQUIRED_FIELD",
        message: `${file} (${p}.note): note 문자열 필드가 필요합니다.`,
      });
    }
  }
}

/**
 * `basis{rev, checkedAt}` 블록을 검증한다.
 * @param {unknown} basis
 * @param {string} file
 * @param {string} jsonPath
 * @param {Array<{ file: string, jsonPath: string, rule: string, message: string }>} errors
 */
function validateBasisBlock(basis, file, jsonPath, errors) {
  if (!basis || typeof basis !== "object" || Array.isArray(basis)) {
    errors.push({
      file,
      jsonPath,
      rule: "SCHEMA_INVALID_TYPE",
      message: `${file} (${jsonPath}): basis 객체({rev, checkedAt})가 필요합니다.`,
    });
    return;
  }
  const rec = /** @type {Record<string, unknown>} */ (basis);
  if (typeof rec.rev !== "string" || !rec.rev.trim()) {
    errors.push({
      file,
      jsonPath: `${jsonPath}.rev`,
      rule: "SCHEMA_REQUIRED_FIELD",
      message: `${file} (${jsonPath}.rev): 기준 커밋/리비전 문자열이 필요합니다.`,
    });
  } else if (!isValidBasisRev(rec.rev)) {
    errors.push({
      file,
      jsonPath: `${jsonPath}.rev`,
      rule: "SCHEMA_INVALID_BASIS_REV",
      message: `${file} (${jsonPath}.rev): 안전하지 않거나 유효하지 않은 기준 리비전 형식입니다(${describeSafeValue(rec.rev)}).`,
    });
  }
  if (typeof rec.checkedAt !== "string" || !rec.checkedAt.trim()) {
    errors.push({
      file,
      jsonPath: `${jsonPath}.checkedAt`,
      rule: "SCHEMA_REQUIRED_FIELD",
      message: `${file} (${jsonPath}.checkedAt): 확인 시점(checkedAt) 문자열이 필요합니다.`,
    });
  }
}

/**
 * 비어 있지 않은 문자열 배열인지 검증한다.
 * @param {unknown} arr
 * @param {string} file
 * @param {string} jsonPath
 * @param {Array<{ file: string, jsonPath: string, rule: string, message: string }>} errors
 */
function validateNonEmptyStringArray(arr, file, jsonPath, errors) {
  if (!Array.isArray(arr)) {
    errors.push({
      file,
      jsonPath,
      rule: "SCHEMA_INVALID_TYPE",
      message: `${file} (${jsonPath}): 문자열 배열이어야 합니다.`,
    });
    return;
  }
  for (let i = 0; i < arr.length; i += 1) {
    if (typeof arr[i] !== "string" || !arr[i].trim()) {
      errors.push({
        file,
        jsonPath: `${jsonPath}[${i}]`,
        rule: "SCHEMA_REQUIRED_FIELD",
        message: `${file} (${jsonPath}[${i}]): 비어 있지 않은 문자열이 필요합니다.`,
      });
    }
  }
}

/**
 * 선택 필드 `meta.story` 블록을 검증한다.
 * @param {unknown} story
 * @param {string} file
 * @param {string} jsonPath
 * @param {Array<{ file: string, jsonPath: string, rule: string, message: string }>} errors
 */
function validateOptionalStory(story, file, jsonPath, errors) {
  if (story === undefined) return;
  if (!story || typeof story !== "object" || Array.isArray(story)) {
    errors.push({
      file,
      jsonPath,
      rule: "SCHEMA_INVALID_TYPE",
      message: `${file} (${jsonPath}): story는 객체여야 합니다.`,
    });
    return;
  }
  const rec = /** @type {Record<string, unknown>} */ (story);
  if (typeof rec.analogy !== "string" || !rec.analogy.trim()) {
    errors.push({
      file,
      jsonPath: `${jsonPath}.analogy`,
      rule: "SCHEMA_REQUIRED_FIELD",
      message: `${file} (${jsonPath}.analogy): 비어 있지 않은 비유 문장이 필요합니다.`,
    });
  }
  if (rec.audienceNote !== undefined && typeof rec.audienceNote !== "string") {
    errors.push({
      file,
      jsonPath: `${jsonPath}.audienceNote`,
      rule: "SCHEMA_INVALID_TYPE",
      message: `${file} (${jsonPath}.audienceNote): 문자열이어야 합니다.`,
    });
  }
  validateNonEmptyStringArray(rec.canDoNow, file, `${jsonPath}.canDoNow`, errors);
  validateNonEmptyStringArray(rec.ownerApprovalOnly, file, `${jsonPath}.ownerApprovalOnly`, errors);
  validateNonEmptyStringArray(rec.recentWins, file, `${jsonPath}.recentWins`, errors);
}

/**
 * 선택 필드 `meta.scenarios` 배열을 검증하고 후속 노드 참조 확인용 목록을 반환한다.
 * @param {unknown} scenarios
 * @param {string} file
 * @param {string} jsonPath
 * @param {Array<{ file: string, jsonPath: string, rule: string, message: string }>} errors
 * @returns {Array<{ jsonPath: string, nodeIds: unknown[] }>}
 */
function validateOptionalScenarios(scenarios, file, jsonPath, errors) {
  /** @type {Array<{ jsonPath: string, nodeIds: unknown[] }>} */
  const stepNodeRefChecks = [];
  if (scenarios === undefined) return stepNodeRefChecks;
  if (!Array.isArray(scenarios)) {
    errors.push({
      file,
      jsonPath,
      rule: "SCHEMA_INVALID_TYPE",
      message: `${file} (${jsonPath}): scenarios는 배열이어야 합니다.`,
    });
    return stepNodeRefChecks;
  }
  const validControlModes = new Set(CONTROL_MODES);
  /** @type {Set<string>} */
  const scenarioIds = new Set();

  for (let i = 0; i < scenarios.length; i += 1) {
    const sc = scenarios[i];
    const sp = `${jsonPath}[${i}]`;
    if (!sc || typeof sc !== "object" || Array.isArray(sc)) {
      errors.push({
        file,
        jsonPath: sp,
        rule: "SCHEMA_INVALID_TYPE",
        message: `${file} (${sp}): 시나리오 객체가 필요합니다.`,
      });
      continue;
    }
    const rec = /** @type {Record<string, unknown>} */ (sc);
    if (typeof rec.id !== "string" || !ID_RE.test(rec.id)) {
      errors.push({
        file,
        jsonPath: `${sp}.id`,
        rule: "SCHEMA_INVALID_ID",
        message: `${file} (${sp}.id): 시나리오 ID는 [a-z0-9-]{1,80} 형식이어야 합니다.`,
      });
    } else if (scenarioIds.has(rec.id)) {
      errors.push({
        file,
        jsonPath: `${sp}.id`,
        rule: "DUPLICATE_ID",
        message: `${file} (${sp}.id): 중복된 시나리오 ID입니다.`,
      });
    } else {
      scenarioIds.add(rec.id);
    }

    for (const reqStr of ["title", "subtitle", "triggerExample"]) {
      if (typeof rec[reqStr] !== "string" || !rec[reqStr].trim()) {
        errors.push({
          file,
          jsonPath: `${sp}.${reqStr}`,
          rule: "SCHEMA_REQUIRED_FIELD",
          message: `${file} (${sp}.${reqStr}): 비어 있지 않은 문자열이 필요합니다.`,
        });
      }
    }

    if (!Array.isArray(rec.steps) || rec.steps.length === 0) {
      errors.push({
        file,
        jsonPath: `${sp}.steps`,
        rule: "SCHEMA_REQUIRED_FIELD",
        message: `${file} (${sp}.steps): 최소 1개 이상의 단계 배열이 필요합니다.`,
      });
      continue;
    }

    /** @type {Set<number>} */
    const seenSteps = new Set();

    for (let si = 0; si < rec.steps.length; si += 1) {
      const st = rec.steps[si];
      const stp = `${sp}.steps[${si}]`;
      if (!st || typeof st !== "object" || Array.isArray(st)) {
        errors.push({
          file,
          jsonPath: stp,
          rule: "SCHEMA_INVALID_TYPE",
          message: `${file} (${stp}): 시나리오 단계 객체가 필요합니다.`,
        });
        continue;
      }
      const sRec = /** @type {Record<string, unknown>} */ (st);
      if (typeof sRec.step !== "number" || !Number.isInteger(sRec.step) || sRec.step < 1) {
        errors.push({
          file,
          jsonPath: `${stp}.step`,
          rule: "SCHEMA_INVALID_TYPE",
          message: `${file} (${stp}.step): 1 이상의 정수 step 번호가 필요합니다.`,
        });
      } else if (seenSteps.has(sRec.step)) {
        errors.push({
          file,
          jsonPath: `${stp}.step`,
          rule: "DUPLICATE_STEP_NUMBER",
          message: `${file} (${stp}.step): 중복된 step 번호(${sRec.step})이며 1부터 순차 증가(${si + 1})해야 합니다.`,
        });
      } else {
        seenSteps.add(sRec.step);
        if (sRec.step !== si + 1) {
          errors.push({
            file,
            jsonPath: `${stp}.step`,
            rule: "INVALID_STEP_SEQUENCE",
            message: `${file} (${stp}.step): step 번호는 1부터 1씩 순차 증가해야 합니다(기대=${si + 1}, 실제=${sRec.step}).`,
          });
        }
      }
      for (const reqStr of ["title", "actorLabel", "explanation", "outcome"]) {
        if (typeof sRec[reqStr] !== "string" || !sRec[reqStr].trim()) {
          errors.push({
            file,
            jsonPath: `${stp}.${reqStr}`,
            rule: "SCHEMA_REQUIRED_FIELD",
            message: `${file} (${stp}.${reqStr}): 비어 있지 않은 문자열이 필요합니다.`,
          });
        }
      }
      if (typeof sRec.controlMode !== "string" || !validControlModes.has(sRec.controlMode)) {
        errors.push({
          file,
          jsonPath: `${stp}.controlMode`,
          rule: "SCHEMA_INVALID_ENUM",
          message: `${file} (${stp}.controlMode): 허용값(${CONTROL_MODES.join("|")})이 아닙니다.`,
        });
      }
      if (!Array.isArray(sRec.nodeIds)) {
        errors.push({
          file,
          jsonPath: `${stp}.nodeIds`,
          rule: "SCHEMA_INVALID_TYPE",
          message: `${file} (${stp}.nodeIds): 노드 ID 배열이어야 합니다.`,
        });
      } else if (sRec.nodeIds.length === 0) {
        errors.push({
          file,
          jsonPath: `${stp}.nodeIds`,
          rule: "EMPTY_STEP_NODE_IDS",
          message: `${file} (${stp}.nodeIds): 최소 1개 이상의 노드 ID가 필요합니다.`,
        });
      } else {
        /** @type {Set<string>} */
        const seenStepNodeIds = new Set();
        for (let ni = 0; ni < sRec.nodeIds.length; ni += 1) {
          const nid = sRec.nodeIds[ni];
          if (typeof nid === "string") {
            if (seenStepNodeIds.has(nid)) {
              errors.push({
                file,
                jsonPath: `${stp}.nodeIds[${ni}]`,
                rule: "DUPLICATE_NODE_REF",
                message: `${file} (${stp}.nodeIds[${ni}]): 단계 내 중복된 노드 ID 참조입니다.`,
              });
            } else {
              seenStepNodeIds.add(nid);
            }
          }
        }
        stepNodeRefChecks.push({ jsonPath: `${stp}.nodeIds`, nodeIds: sRec.nodeIds });
      }
    }
  }
  return stepNodeRefChecks;
}

/**
 * 선택 필드 `meta.glossary` 용어 사전 배열을 검증한다.
 * @param {unknown} glossary
 * @param {string} file
 * @param {string} jsonPath
 * @param {Array<{ file: string, jsonPath: string, rule: string, message: string }>} errors
 */
function validateOptionalGlossary(glossary, file, jsonPath, errors) {
  if (glossary === undefined) return;
  if (!Array.isArray(glossary)) {
    errors.push({
      file,
      jsonPath,
      rule: "SCHEMA_INVALID_TYPE",
      message: `${file} (${jsonPath}): glossary는 배열이어야 합니다.`,
    });
    return;
  }
  for (let i = 0; i < glossary.length; i += 1) {
    const item = glossary[i];
    const gp = `${jsonPath}[${i}]`;
    if (!item || typeof item !== "object" || Array.isArray(item)) {
      errors.push({
        file,
        jsonPath: gp,
        rule: "SCHEMA_INVALID_TYPE",
        message: `${file} (${gp}): 용어 객체가 필요합니다.`,
      });
      continue;
    }
    const rec = /** @type {Record<string, unknown>} */ (item);
    for (const reqStr of ["term", "plainName", "oneLine"]) {
      if (typeof rec[reqStr] !== "string" || !rec[reqStr].trim()) {
        errors.push({
          file,
          jsonPath: `${gp}.${reqStr}`,
          rule: "SCHEMA_REQUIRED_FIELD",
          message: `${file} (${gp}.${reqStr}): 비어 있지 않은 문자열이 필요합니다.`,
        });
      }
    }
  }
}

/**
 * 선택 필드 `meta.groupMeta` 역할 덩어리 메타 맵을 검증한다.
 * @param {unknown} groupMeta
 * @param {string} file
 * @param {string} jsonPath
 * @param {Array<{ file: string, jsonPath: string, rule: string, message: string }>} errors
 */
function validateOptionalGroupMeta(groupMeta, file, jsonPath, errors) {
  if (groupMeta === undefined) return;
  if (!groupMeta || typeof groupMeta !== "object" || Array.isArray(groupMeta)) {
    errors.push({
      file,
      jsonPath,
      rule: "SCHEMA_INVALID_TYPE",
      message: `${file} (${jsonPath}): groupMeta는 객체여야 합니다.`,
    });
    return;
  }
  for (const [rawKey, val] of Object.entries(/** @type {Record<string, unknown>} */ (groupMeta))) {
    const safeKey = formatSafeJsonKey(rawKey);
    const kp = `${jsonPath}.${safeKey}`;
    if (!val || typeof val !== "object" || Array.isArray(val)) {
      errors.push({
        file,
        jsonPath: kp,
        rule: "SCHEMA_INVALID_TYPE",
        message: `${file} (${kp}): 그룹 메타 객체가 필요합니다.`,
      });
      continue;
    }
    const rec = /** @type {Record<string, unknown>} */ (val);
    if (typeof rec.humanTitle !== "string" || !rec.humanTitle.trim()) {
      errors.push({
        file,
        jsonPath: `${kp}.humanTitle`,
        rule: "SCHEMA_REQUIRED_FIELD",
        message: `${file} (${kp}.humanTitle): 비어 있지 않은 일상어 그룹 제목이 필요합니다.`,
      });
    }
    if (typeof rec.oneLine !== "string" || !rec.oneLine.trim()) {
      errors.push({
        file,
        jsonPath: `${kp}.oneLine`,
        rule: "SCHEMA_REQUIRED_FIELD",
        message: `${file} (${kp}.oneLine): 비어 있지 않은 한 줄 설명이 필요합니다.`,
      });
    }
    if (rec.roleTag !== undefined && typeof rec.roleTag !== "string") {
      errors.push({
        file,
        jsonPath: `${kp}.roleTag`,
        rule: "SCHEMA_INVALID_TYPE",
        message: `${file} (${kp}.roleTag): 문자열이어야 합니다.`,
      });
    }
    if (rec.order !== undefined && (typeof rec.order !== "number" || !Number.isFinite(rec.order))) {
      errors.push({
        file,
        jsonPath: `${kp}.order`,
        rule: "SCHEMA_INVALID_TYPE",
        message: `${file} (${kp}.order): 유한 숫자여야 합니다.`,
      });
    }
  }
}

/**
 * 심볼릭 링크를 거부하며 JSON 파일을 안전하게 읽고 파싱한다.
 * 선택적 바이트·시간 예산(`readState`)이 주어지면 예산 회계를 적용하고 초과 시 즉시 중단한다.
 *
 * @param {string} absPath
 * @param {string} relLabel
 * @param {Array<{ file: string, jsonPath: string, rule: string, message: string }>} errors
 * @param {{
 *   maxFileBytes?: number,
 *   budget?: { totalBytes: number, maxTotalBytes: number, startedAt: number, maxDurationMs: number },
 *   limitExceeded: boolean,
 *   limitReason: string | null,
 * }} [readState]
 * @returns {unknown | null}
 */
function readSafeJsonFile(absPath, relLabel, errors, readState) {
  if (readState?.limitExceeded) return null;
  if (readState?.budget && Date.now() - readState.budget.startedAt > readState.budget.maxDurationMs) {
    readState.limitExceeded = true;
    readState.limitReason = "TIME_LIMIT_EXCEEDED";
    return null;
  }

  let st;
  try {
    st = lstatSync(absPath);
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
    if (code === "ENOENT") {
      errors.push({
        file: relLabel,
        jsonPath: "$",
        rule: "FILE_NOT_FOUND",
        message: `필수 파일을 찾을 수 없습니다: ${relLabel}`,
      });
    } else {
      errors.push({
        file: relLabel,
        jsonPath: "$",
        rule: "FILE_READ_ERROR",
        message: `파일 메타데이터 조회 실패(${relLabel}): ${code || "STAT_ERROR"}`,
      });
    }
    return null;
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    errors.push({
      file: relLabel,
      jsonPath: "$",
      rule: "UNSAFE_FILE_TYPE",
      message: `심볼릭 링크 또는 비정상 파일은 허용되지 않습니다: ${relLabel}`,
    });
    return null;
  }
  if (readState?.maxFileBytes !== undefined && st.size > readState.maxFileBytes) {
    readState.limitExceeded = true;
    readState.limitReason = "FILE_SIZE_LIMIT_EXCEEDED";
    return null;
  }
  if (readState?.budget && readState.budget.totalBytes + st.size > readState.budget.maxTotalBytes) {
    readState.limitExceeded = true;
    readState.limitReason = "TOTAL_SIZE_LIMIT_EXCEEDED";
    return null;
  }

  let rawBuf;
  try {
    rawBuf = readFileSync(absPath);
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String(err.code) : "READ_ERROR";
    errors.push({
      file: relLabel,
      jsonPath: "$",
      rule: "FILE_READ_ERROR",
      message: `파일 읽기 실패(${relLabel}): ${code}`,
    });
    return null;
  }

  if (readState?.maxFileBytes !== undefined && rawBuf.byteLength > readState.maxFileBytes) {
    readState.limitExceeded = true;
    readState.limitReason = "FILE_SIZE_LIMIT_EXCEEDED";
    return null;
  }
  if (readState?.budget) {
    if (readState.budget.totalBytes + rawBuf.byteLength > readState.budget.maxTotalBytes) {
      readState.limitExceeded = true;
      readState.limitReason = "TOTAL_SIZE_LIMIT_EXCEEDED";
      return null;
    }
    readState.budget.totalBytes += rawBuf.byteLength;
    if (Date.now() - readState.budget.startedAt > readState.budget.maxDurationMs) {
      readState.limitExceeded = true;
      readState.limitReason = "TIME_LIMIT_EXCEEDED";
      return null;
    }
  }

  const rawText = rawBuf.toString("utf8");
  try {
    const parsed = JSON.parse(rawText);
    errors.push(...scanSecurityViolations(parsed, relLabel, "$"));
    return parsed;
  } catch (err) {
    errors.push({
      file: relLabel,
      jsonPath: "$",
      rule: "INVALID_JSON",
      message: `JSON 파싱 오류(${relLabel}): ${formatSafeJsonParseError(err)}`,
    });
    return null;
  }
}

/**
 * `.project-atlas` 분할 원본 디렉터리 전체를 로드하고 스키마 v2 · 참조 무결성 · P0 보안 불변식을 검증한다.
 *
 * @param {string} atlasDir
 * @param {{
 *   maxFileBytes?: number,
 *   budget?: { totalBytes: number, maxTotalBytes: number, startedAt: number, maxDurationMs: number },
 * }} [options]
 */
export function loadAndValidateAtlas(atlasDir, options = {}) {
  const resolvedDir = path.resolve(atlasDir);
  /** @type {Array<{ file: string, jsonPath: string, rule: string, message: string }>} */
  const errors = [];
  const readState = {
    maxFileBytes: options.maxFileBytes,
    budget: options.budget,
    limitExceeded: false,
    limitReason: /** @type {string | null} */ (null),
  };

  if (readState.budget && Date.now() - readState.budget.startedAt > readState.budget.maxDurationMs) {
    readState.limitExceeded = true;
    readState.limitReason = "TIME_LIMIT_EXCEEDED";
    return {
      ok: false,
      dir: resolvedDir,
      errors,
      data: null,
      limitExceeded: true,
      limitReason: readState.limitReason,
    };
  }

  let rootStat;
  try {
    rootStat = lstatSync(resolvedDir);
  } catch (err) {
    const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
    if (code === "ENOENT") {
      errors.push({
        file: ".",
        jsonPath: "$",
        rule: "DIR_NOT_FOUND",
        message: "아틀라스 디렉터리가 존재하지 않습니다.",
      });
    } else {
      errors.push({
        file: ".",
        jsonPath: "$",
        rule: "FILE_READ_ERROR",
        message: `아틀라스 디렉터리에 접근할 수 없습니다(${code || "STAT_ERROR"}).`,
      });
    }
    return {
      ok: false,
      dir: resolvedDir,
      errors,
      data: null,
      limitExceeded: false,
      limitReason: null,
    };
  }

  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    errors.push({
      file: ".",
      jsonPath: "$",
      rule: "UNSAFE_DIR_TYPE",
      message: "아틀라스 루트는 심볼릭 링크가 아닌 일반 디렉터리여야 합니다.",
    });
    return {
      ok: false,
      dir: resolvedDir,
      errors,
      data: null,
      limitExceeded: false,
      limitReason: null,
    };
  }

  // 1. meta.json 로드 및 검증
  const metaRaw = readSafeJsonFile(path.join(resolvedDir, "meta.json"), "meta.json", errors, readState);
  /** @type {Set<string>} */
  const milestoneIds = new Set();
  /** @type {Set<string>} */
  const allowedNodeKinds = new Set(CORE_NODE_KINDS);
  /** @type {any} */
  let meta = null;
  /** @type {Array<{ jsonPath: string, nodeIds: unknown[] }>} */
  let scenarioNodeRefChecks = [];

  if (metaRaw && typeof metaRaw === "object" && !Array.isArray(metaRaw)) {
    meta = metaRaw;
    if (meta.schema_version !== ATLAS_SCHEMA_VERSION) {
      errors.push({
        file: "meta.json",
        jsonPath: "$.schema_version",
        rule: "UNSUPPORTED_SCHEMA_VERSION",
        message: `meta.json schema_version은 ${ATLAS_SCHEMA_VERSION}여야 합니다(현재=${describeSafeValue(meta.schema_version)}).`,
      });
    }

    const proj = meta.project;
    if (!proj || typeof proj !== "object" || Array.isArray(proj)) {
      errors.push({
        file: "meta.json",
        jsonPath: "$.project",
        rule: "SCHEMA_REQUIRED_FIELD",
        message: "meta.json에 project 객체가 필요합니다.",
      });
    } else {
      if (typeof proj.id !== "string" || !ID_RE.test(proj.id)) {
        errors.push({
          file: "meta.json",
          jsonPath: "$.project.id",
          rule: "SCHEMA_INVALID_ID",
          message: "project.id는 [a-z0-9-]{1,80} 형식이어야 합니다.",
        });
      }
      for (const reqField of ["title", "description", "visibility", "domainProfile"]) {
        if (typeof proj[reqField] !== "string" || !proj[reqField].trim()) {
          errors.push({
            file: "meta.json",
            jsonPath: `$.project.${reqField}`,
            rule: "SCHEMA_REQUIRED_FIELD",
            message: `meta.json project.${reqField} 문자열이 비어 있습니다.`,
          });
        }
      }
    }

    if (!Array.isArray(meta.domainKinds)) {
      errors.push({
        file: "meta.json",
        jsonPath: "$.domainKinds",
        rule: "SCHEMA_INVALID_TYPE",
        message: "meta.json domainKinds는 문자열 배열이어야 합니다.",
      });
    } else {
      for (let i = 0; i < meta.domainKinds.length; i += 1) {
        const dk = meta.domainKinds[i];
        if (typeof dk !== "string" || !DOMAIN_KIND_RE.test(dk)) {
          errors.push({
            file: "meta.json",
            jsonPath: `$.domainKinds[${i}]`,
            rule: "SCHEMA_INVALID_DOMAIN_KIND",
            message: `유효하지 않은 domainKind 형식입니다(${describeSafeValue(dk)}).`,
          });
        } else {
          allowedNodeKinds.add(dk);
        }
      }
    }

    if (!Array.isArray(meta.milestones) || meta.milestones.length === 0) {
      errors.push({
        file: "meta.json",
        jsonPath: "$.milestones",
        rule: "SCHEMA_REQUIRED_FIELD",
        message: "meta.json milestones는 최소 1개 이상의 마일스톤을 포함해야 합니다.",
      });
    } else {
      for (let i = 0; i < meta.milestones.length; i += 1) {
        const ms = meta.milestones[i];
        const mp = `$.milestones[${i}]`;
        if (!ms || typeof ms !== "object" || Array.isArray(ms)) {
          errors.push({
            file: "meta.json",
            jsonPath: mp,
            rule: "SCHEMA_INVALID_TYPE",
            message: `meta.json (${mp}): 마일스톤 객체가 필요합니다.`,
          });
          continue;
        }
        if (typeof ms.id !== "string" || !ID_RE.test(ms.id)) {
          errors.push({
            file: "meta.json",
            jsonPath: `${mp}.id`,
            rule: "SCHEMA_INVALID_ID",
            message: `meta.json (${mp}.id): 마일스톤 ID는 [a-z0-9-]{1,80} 형식이어야 합니다.`,
          });
        } else if (milestoneIds.has(ms.id)) {
          errors.push({
            file: "meta.json",
            jsonPath: `${mp}.id`,
            rule: "DUPLICATE_ID",
            message: `중복된 마일스톤 ID입니다: ${ms.id}`,
          });
        } else {
          milestoneIds.add(ms.id);
        }
        if (typeof ms.order !== "number" || !Number.isFinite(ms.order)) {
          errors.push({
            file: "meta.json",
            jsonPath: `${mp}.order`,
            rule: "SCHEMA_INVALID_TYPE",
            message: `meta.json (${mp}.order): 유한 숫자 order가 필요합니다.`,
          });
        }
        if (typeof ms.title !== "string" || !ms.title.trim()) {
          errors.push({
            file: "meta.json",
            jsonPath: `${mp}.title`,
            rule: "SCHEMA_REQUIRED_FIELD",
            message: `meta.json (${mp}.title): 제목이 필요합니다.`,
          });
        }
        if (typeof ms.date !== "string" || !ms.date.trim()) {
          errors.push({
            file: "meta.json",
            jsonPath: `${mp}.date`,
            rule: "SCHEMA_REQUIRED_FIELD",
            message: `meta.json (${mp}.date): 날짜 문자열이 필요합니다.`,
          });
        } else if (!isValidIsoDate(ms.date)) {
          errors.push({
            file: "meta.json",
            jsonPath: `${mp}.date`,
            rule: "SCHEMA_INVALID_DATE",
            message: `meta.json (${mp}.date): 유효한 YYYY-MM-DD 날짜 형식이어야 합니다(${describeSafeValue(ms.date)}).`,
          });
        }
        validateEasyBlock(ms.easy, "meta.json", `${mp}.easy`, errors);
        if (!Array.isArray(ms.prRefs)) {
          errors.push({
            file: "meta.json",
            jsonPath: `${mp}.prRefs`,
            rule: "SCHEMA_INVALID_TYPE",
            message: `meta.json (${mp}.prRefs): 배열이어야 합니다.`,
          });
        }
      }
    }

    if (!Array.isArray(meta.trackedRoots)) {
      errors.push({
        file: "meta.json",
        jsonPath: "$.trackedRoots",
        rule: "SCHEMA_INVALID_TYPE",
        message: "meta.json trackedRoots는 문자열 배열이어야 합니다.",
      });
    } else {
      for (let i = 0; i < meta.trackedRoots.length; i += 1) {
        const norm = normalizeRepoRelativePattern(meta.trackedRoots[i]);
        if (!norm.valid || hasGlobMeta(norm.normalized)) {
          errors.push({
            file: "meta.json",
            jsonPath: `$.trackedRoots[${i}]`,
            rule: "INVALID_TRACKED_ROOT",
            message: `trackedRoots[${i}]는 저장소 상대 디렉터리/파일 경로여야 합니다.`,
          });
        }
      }
    }

    validateBasisBlock(meta.basis, "meta.json", "$.basis", errors);
    validateOptionalStory(meta.story, "meta.json", "$.story", errors);
    scenarioNodeRefChecks = validateOptionalScenarios(
      meta.scenarios,
      "meta.json",
      "$.scenarios",
      errors
    );
    validateOptionalGlossary(meta.glossary, "meta.json", "$.glossary", errors);
    validateOptionalGroupMeta(meta.groupMeta, "meta.json", "$.groupMeta", errors);
  } else if (metaRaw !== null) {
    errors.push({
      file: "meta.json",
      jsonPath: "$",
      rule: "SCHEMA_INVALID_TYPE",
      message: "meta.json 최상위는 객체여야 합니다.",
    });
  }

  // 2. nodes/<group>.json 로드 및 검증
  const nodesDir = path.join(resolvedDir, "nodes");
  /** @type {any[]} */
  const allNodes = [];
  /** @type {string[]} */
  const groupNames = [];
  /** @type {Set<string>} */
  const nodeIds = new Set();

  let nodesDirStat = null;
  let nodesDirErrCode = "";
  try {
    nodesDirStat = lstatSync(nodesDir);
  } catch (err) {
    nodesDirErrCode = err && typeof err === "object" && "code" in err ? String(err.code) : "STAT_ERROR";
  }

  if (!nodesDirStat) {
    errors.push({
      file: "nodes",
      jsonPath: "$",
      rule: nodesDirErrCode === "ENOENT" ? "NODES_DIR_MISSING" : "FILE_READ_ERROR",
      message:
        nodesDirErrCode === "ENOENT"
          ? "심볼릭 링크가 아닌 nodes/ 디렉터리가 필요합니다."
          : `nodes/ 디렉터리에 접근할 수 없습니다(${nodesDirErrCode}).`,
    });
  } else if (nodesDirStat.isSymbolicLink() || !nodesDirStat.isDirectory()) {
    errors.push({
      file: "nodes",
      jsonPath: "$",
      rule: "UNSAFE_DIR_TYPE",
      message: "nodes는 심볼릭 링크가 아닌 디렉터리여야 합니다.",
    });
  } else if (!readState.limitExceeded) {
    let groupFiles = null;
    try {
      groupFiles = readdirSync(nodesDir)
        .filter((f) => f.endsWith(".json"))
        .sort(compareAscii);
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? String(err.code) : "READ_ERROR";
      errors.push({
        file: "nodes",
        jsonPath: "$",
        rule: "FILE_READ_ERROR",
        message: `nodes/ 디렉터리 목록 읽기 실패(${code}).`,
      });
    }

    if (groupFiles !== null && groupFiles.length === 0) {
      errors.push({
        file: "nodes",
        jsonPath: "$",
        rule: "NODES_EMPTY",
        message: "nodes/ 디렉터리에 최소 1개의 <group>.json 파일이 필요합니다.",
      });
    }

    const validLayers = new Set(NODE_LAYERS);
    const validStatuses = new Set(NODE_STATUSES);
    const validVerifications = new Set(VERIFICATION_STATES);
    const validEdgeTypes = new Set(EDGE_TYPES);
    const validControlModes = new Set(CONTROL_MODES);

    for (const file of groupFiles ?? []) {
      if (readState.limitExceeded) break;
      const groupStem = file.slice(0, -".json".length);
      const relLabel = `nodes/${file}`;
      if (!ID_RE.test(groupStem)) {
        errors.push({
          file: relLabel,
          jsonPath: "$",
          rule: "INVALID_GROUP_FILENAME",
          message: `${relLabel}: 그룹 파일명은 [a-z0-9-]{1,80}.json 형식이어야 합니다.`,
        });
      } else {
        groupNames.push(groupStem);
      }

      const rawGroup = readSafeJsonFile(path.join(nodesDir, file), relLabel, errors, readState);
      if (rawGroup === null) continue;

      /** @type {any[]} */
      let nodeList = [];
      let listPathPrefix = "$";
      if (Array.isArray(rawGroup)) {
        nodeList = rawGroup;
      } else if (rawGroup && typeof rawGroup === "object") {
        const gObj = /** @type {Record<string, unknown>} */ (rawGroup);
        if (gObj.group !== undefined && gObj.group !== groupStem) {
          errors.push({
            file: relLabel,
            jsonPath: "$.group",
            rule: "GROUP_NAME_MISMATCH",
            message: `${relLabel}: 파일명 그룹과 group 필드(${describeSafeValue(gObj.group)})가 일치하지 않습니다.`,
          });
        }
        if (!Array.isArray(gObj.nodes)) {
          errors.push({
            file: relLabel,
            jsonPath: "$.nodes",
            rule: "SCHEMA_INVALID_TYPE",
            message: `${relLabel}: nodes 배열이 필요합니다.`,
          });
          continue;
        }
        nodeList = gObj.nodes;
        listPathPrefix = "$.nodes";
      } else {
        errors.push({
          file: relLabel,
          jsonPath: "$",
          rule: "SCHEMA_INVALID_TYPE",
          message: `${relLabel}: 배열 또는 { group, nodes } 객체여야 합니다.`,
        });
        continue;
      }

      for (let i = 0; i < nodeList.length; i += 1) {
        const node = nodeList[i];
        const np = `${listPathPrefix}[${i}]`;
        if (!node || typeof node !== "object" || Array.isArray(node)) {
          errors.push({
            file: relLabel,
            jsonPath: np,
            rule: "SCHEMA_INVALID_TYPE",
            message: `${relLabel} (${np}): 노드 객체가 필요합니다.`,
          });
          continue;
        }

        if (typeof node.id !== "string" || !ID_RE.test(node.id)) {
          errors.push({
            file: relLabel,
            jsonPath: `${np}.id`,
            rule: "SCHEMA_INVALID_ID",
            message: `${relLabel} (${np}.id): 노드 ID는 [a-z0-9-]{1,80} 형식이어야 합니다.`,
          });
        } else if (nodeIds.has(node.id)) {
          errors.push({
            file: relLabel,
            jsonPath: `${np}.id`,
            rule: "DUPLICATE_NODE_ID",
            message: `${relLabel} (${np}.id): 중복된 노드 ID입니다: ${node.id}`,
          });
        } else {
          nodeIds.add(node.id);
        }

        if (typeof node.title !== "string" || !node.title.trim()) {
          errors.push({
            file: relLabel,
            jsonPath: `${np}.title`,
            rule: "SCHEMA_REQUIRED_FIELD",
            message: `${relLabel} (${np}.title): title이 필요합니다.`,
          });
        }

        if (node.humanTitle !== undefined) {
          if (typeof node.humanTitle !== "string" || !node.humanTitle.trim()) {
            errors.push({
              file: relLabel,
              jsonPath: `${np}.humanTitle`,
              rule: "SCHEMA_REQUIRED_FIELD",
              message: `${relLabel} (${np}.humanTitle): 지정된 경우 비어 있지 않은 문자열이어야 합니다.`,
            });
          }
        }

        if (node.controlMode !== undefined) {
          if (typeof node.controlMode !== "string" || !validControlModes.has(node.controlMode)) {
            errors.push({
              file: relLabel,
              jsonPath: `${np}.controlMode`,
              rule: "SCHEMA_INVALID_ENUM",
              message: `${relLabel} (${np}.controlMode): 허용값(${CONTROL_MODES.join("|")})이 아닙니다.`,
            });
          }
        }

        if (typeof node.kind !== "string" || !allowedNodeKinds.has(node.kind)) {
          errors.push({
            file: relLabel,
            jsonPath: `${np}.kind`,
            rule: "SCHEMA_INVALID_KIND",
            message: `${relLabel} (${np}.kind): 허용되지 않은 kind(${describeSafeValue(node.kind)})입니다. 코어 kind 또는 meta.domainKinds에 등록해야 합니다.`,
          });
        }

        if (typeof node.group !== "string" || node.group !== groupStem) {
          errors.push({
            file: relLabel,
            jsonPath: `${np}.group`,
            rule: "GROUP_NAME_MISMATCH",
            message: `${relLabel} (${np}.group): 노드의 group(${describeSafeValue(node.group)})은 파일 그룹명과 같아야 합니다.`,
          });
        }

        if (typeof node.layer !== "string" || !validLayers.has(node.layer)) {
          errors.push({
            file: relLabel,
            jsonPath: `${np}.layer`,
            rule: "SCHEMA_INVALID_ENUM",
            message: `${relLabel} (${np}.layer): 허용값(${NODE_LAYERS.join("|")})이 아닙니다.`,
          });
        }

        if (!Array.isArray(node.paths)) {
          errors.push({
            file: relLabel,
            jsonPath: `${np}.paths`,
            rule: "SCHEMA_INVALID_TYPE",
            message: `${relLabel} (${np}.paths): 문자열 배열이어야 합니다.`,
          });
        } else {
          for (let pi = 0; pi < node.paths.length; pi += 1) {
            const norm = normalizeRepoRelativePattern(node.paths[pi]);
            if (!norm.valid) {
              errors.push({
                file: relLabel,
                jsonPath: `${np}.paths[${pi}]`,
                rule: "INVALID_REPO_RELATIVE_PATH",
                message: `${relLabel} (${np}.paths[${pi}]): 저장소 상대 경로/글롭만 허용됩니다.`,
              });
            }
          }
        }

        if (typeof node.status !== "string" || !validStatuses.has(node.status)) {
          errors.push({
            file: relLabel,
            jsonPath: `${np}.status`,
            rule: "SCHEMA_INVALID_ENUM",
            message: `${relLabel} (${np}.status): 허용값(${NODE_STATUSES.join("|")})이 아닙니다.`,
          });
        }

        if (typeof node.riskClass !== "string" || !node.riskClass.trim()) {
          errors.push({
            file: relLabel,
            jsonPath: `${np}.riskClass`,
            rule: "SCHEMA_REQUIRED_FIELD",
            message: `${relLabel} (${np}.riskClass): riskClass 문자열이 필요합니다.`,
          });
        }

        if (typeof node.hardGate !== "boolean") {
          errors.push({
            file: relLabel,
            jsonPath: `${np}.hardGate`,
            rule: "SCHEMA_INVALID_TYPE",
            message: `${relLabel} (${np}.hardGate): boolean이어야 합니다.`,
          });
        } else if (node.hardGate === true && node.controlMode === "auto") {
          errors.push({
            file: relLabel,
            jsonPath: `${np}.controlMode`,
            rule: "HARD_GATE_AUTO_CONTROL_FORBIDDEN",
            message: `${relLabel} (${np}.controlMode): hardGate === true 노드는 controlMode가 'auto'일 수 없습니다(owner_approval 또는 safety_gate만 허용).`,
          });
        }

        if (typeof node.introducedIn !== "string" || !milestoneIds.has(node.introducedIn)) {
          errors.push({
            file: relLabel,
            jsonPath: `${np}.introducedIn`,
            rule: "INVALID_MILESTONE_REF",
            message: `${relLabel} (${np}.introducedIn): 존재하지 않는 milestoneId(${describeSafeValue(node.introducedIn)})입니다.`,
          });
        }

        if (!Array.isArray(node.updatedIn)) {
          errors.push({
            file: relLabel,
            jsonPath: `${np}.updatedIn`,
            rule: "SCHEMA_INVALID_TYPE",
            message: `${relLabel} (${np}.updatedIn): milestoneId 배열이어야 합니다.`,
          });
        } else {
          for (let ui = 0; ui < node.updatedIn.length; ui += 1) {
            if (typeof node.updatedIn[ui] !== "string" || !milestoneIds.has(node.updatedIn[ui])) {
              errors.push({
                file: relLabel,
                jsonPath: `${np}.updatedIn[${ui}]`,
                rule: "INVALID_MILESTONE_REF",
                message: `${relLabel} (${np}.updatedIn[${ui}]): 존재하지 않는 milestoneId입니다.`,
              });
            }
          }
        }

        if (
          node.deprecatedIn !== null &&
          (typeof node.deprecatedIn !== "string" || !milestoneIds.has(node.deprecatedIn))
        ) {
          errors.push({
            file: relLabel,
            jsonPath: `${np}.deprecatedIn`,
            rule: "INVALID_MILESTONE_REF",
            message: `${relLabel} (${np}.deprecatedIn): null 또는 유효한 milestoneId여야 합니다.`,
          });
        }

        validateEasyBlock(node.easy, relLabel, `${np}.easy`, errors);

        if (!node.detail || typeof node.detail !== "object" || Array.isArray(node.detail)) {
          errors.push({
            file: relLabel,
            jsonPath: `${np}.detail`,
            rule: "SCHEMA_INVALID_TYPE",
            message: `${relLabel} (${np}.detail): detail 객체({summary, evidence})가 필요합니다.`,
          });
        } else {
          if (typeof node.detail.summary !== "string" || !node.detail.summary.trim()) {
            errors.push({
              file: relLabel,
              jsonPath: `${np}.detail.summary`,
              rule: "SCHEMA_REQUIRED_FIELD",
              message: `${relLabel} (${np}.detail.summary): 비어 있지 않은 summary가 필요합니다.`,
            });
          }
          validateEvidenceArray(node.detail.evidence, relLabel, `${np}.detail.evidence`, errors);
        }

        validateBasisBlock(node.basis, relLabel, `${np}.basis`, errors);

        if (typeof node.verification !== "string" || !validVerifications.has(node.verification)) {
          errors.push({
            file: relLabel,
            jsonPath: `${np}.verification`,
            rule: "SCHEMA_INVALID_ENUM",
            message: `${relLabel} (${np}.verification): 허용값(${VERIFICATION_STATES.join("|")})이 아닙니다.`,
          });
        }

        if (!Array.isArray(node.edges)) {
          errors.push({
            file: relLabel,
            jsonPath: `${np}.edges`,
            rule: "SCHEMA_INVALID_TYPE",
            message: `${relLabel} (${np}.edges): edges 배열이 필요합니다.`,
          });
        } else {
          for (let ei = 0; ei < node.edges.length; ei += 1) {
            const edge = node.edges[ei];
            const ep = `${np}.edges[${ei}]`;
            if (!edge || typeof edge !== "object" || Array.isArray(edge)) {
              errors.push({
                file: relLabel,
                jsonPath: ep,
                rule: "SCHEMA_INVALID_TYPE",
                message: `${relLabel} (${ep}): edge 객체가 필요합니다.`,
              });
              continue;
            }
            if (typeof edge.to !== "string" || !ID_RE.test(edge.to)) {
              errors.push({
                file: relLabel,
                jsonPath: `${ep}.to`,
                rule: "SCHEMA_INVALID_ID",
                message: `${relLabel} (${ep}.to): 대상 노드 ID가 유효하지 않습니다.`,
              });
            }
            if (typeof edge.type !== "string" || !validEdgeTypes.has(edge.type)) {
              errors.push({
                file: relLabel,
                jsonPath: `${ep}.type`,
                rule: "SCHEMA_INVALID_ENUM",
                message: `${relLabel} (${ep}.type): 허용값(${EDGE_TYPES.join("|")})이 아닙니다.`,
              });
            }
            if (typeof edge.label !== "string") {
              errors.push({
                file: relLabel,
                jsonPath: `${ep}.label`,
                rule: "SCHEMA_REQUIRED_FIELD",
                message: `${relLabel} (${ep}.label): label 문자열이 필요합니다.`,
              });
            }
          }
        }

        allNodes.push({ ...node, __file: relLabel, __jsonPath: np });
      }
    }
  }

  // 노드 간 엣지 참조 무결성 검사
  for (const node of allNodes) {
    if (!Array.isArray(node.edges)) continue;
    for (let ei = 0; ei < node.edges.length; ei += 1) {
      const edge = node.edges[ei];
      if (edge && typeof edge.to === "string" && ID_RE.test(edge.to) && !nodeIds.has(edge.to)) {
        errors.push({
          file: node.__file,
          jsonPath: `${node.__jsonPath}.edges[${ei}].to`,
          rule: "DANGLING_EDGE_TARGET",
          message: `${node.__file}: 노드 '${node.id}'의 엣지가 존재하지 않는 노드('${edge.to}')를 가리킵니다.`,
        });
      }
    }
  }

  // meta.groupMeta 선언 시 실제 nodes/<group>.json 그룹 집합과의 양방향 정합성 검사
  if (
    meta &&
    meta.groupMeta &&
    typeof meta.groupMeta === "object" &&
    !Array.isArray(meta.groupMeta) &&
    groupNames.length > 0
  ) {
    const actualGroupSet = new Set(groupNames);
    const gmRec = /** @type {Record<string, unknown>} */ (meta.groupMeta);
    for (const rawKey of Object.keys(gmRec)) {
      if (!actualGroupSet.has(rawKey)) {
        const safeKey = formatSafeJsonKey(rawKey);
        errors.push({
          file: "meta.json",
          jsonPath: `$.groupMeta.${safeKey}`,
          rule: "DANGLING_GROUP_REF",
          message: `meta.json ($.groupMeta.${safeKey}): 실제 nodes/ 그룹에 존재하지 않는 그룹 키입니다.`,
        });
      }
    }
    for (const grp of groupNames) {
      if (!Object.hasOwn(gmRec, grp)) {
        errors.push({
          file: "meta.json",
          jsonPath: "$.groupMeta",
          rule: "MISSING_GROUP_META",
          message: `meta.json ($.groupMeta): 실제 노드 그룹('${grp}')이 groupMeta에 누락되었습니다.`,
        });
      }
    }
  }

  // meta.scenarios 단계별 nodeIds 참조 무결성 검사
  for (const check of scenarioNodeRefChecks) {
    for (let ni = 0; ni < check.nodeIds.length; ni += 1) {
      const targetId = check.nodeIds[ni];
      if (typeof targetId !== "string" || !nodeIds.has(targetId)) {
        errors.push({
          file: "meta.json",
          jsonPath: `${check.jsonPath}[${ni}]`,
          rule: "DANGLING_NODE_REF",
          message: `meta.json (${check.jsonPath}[${ni}]): 존재하지 않는 노드(${describeSafeValue(targetId)})를 참조합니다.`,
        });
      }
    }
  }

  // 3. decisions/<id>.json 로드 및 검증
  const decisionsDir = path.join(resolvedDir, "decisions");
  /** @type {any[]} */
  const allDecisions = [];
  /** @type {Set<string>} */
  const decisionIds = new Set();

  let dStat = null;
  let dStatErrCode = "";
  try {
    dStat = lstatSync(decisionsDir);
  } catch (err) {
    dStatErrCode = err && typeof err === "object" && "code" in err ? String(err.code) : "STAT_ERROR";
  }

  if (!dStat && dStatErrCode && dStatErrCode !== "ENOENT") {
    errors.push({
      file: "decisions",
      jsonPath: "$",
      rule: "FILE_READ_ERROR",
      message: `decisions/ 디렉터리에 접근할 수 없습니다(${dStatErrCode}).`,
    });
  } else if (dStat) {
    if (dStat.isSymbolicLink() || !dStat.isDirectory()) {
      errors.push({
        file: "decisions",
        jsonPath: "$",
        rule: "UNSAFE_DIR_TYPE",
        message: "decisions는 심볼릭 링크가 아닌 디렉터리여야 합니다.",
      });
    } else if (!readState.limitExceeded) {
      let decFiles = null;
      try {
        decFiles = readdirSync(decisionsDir)
          .filter((f) => f.endsWith(".json"))
          .sort(compareAscii);
      } catch (err) {
        const code = err && typeof err === "object" && "code" in err ? String(err.code) : "READ_ERROR";
        errors.push({
          file: "decisions",
          jsonPath: "$",
          rule: "FILE_READ_ERROR",
          message: `decisions/ 디렉터리 목록 읽기 실패(${code}).`,
        });
      }
      const validDecStatuses = new Set(DECISION_STATUSES);

      for (const file of decFiles ?? []) {
        if (readState.limitExceeded) break;
        const stem = file.slice(0, -".json".length);
        const relLabel = `decisions/${file}`;
        const dec = /** @type {any} */ (
          readSafeJsonFile(path.join(decisionsDir, file), relLabel, errors, readState)
        );
        if (!dec || typeof dec !== "object" || Array.isArray(dec)) {
          if (dec !== null) {
            errors.push({
              file: relLabel,
              jsonPath: "$",
              rule: "SCHEMA_INVALID_TYPE",
              message: `${relLabel}: 의사결정 객체여야 합니다.`,
            });
          }
          continue;
        }

        if (typeof dec.id !== "string" || !ID_RE.test(dec.id) || dec.id !== stem) {
          errors.push({
            file: relLabel,
            jsonPath: "$.id",
            rule: "DECISION_ID_MISMATCH",
            message: `${relLabel}: id(${describeSafeValue(dec.id)})는 파일명과 일치하는 [a-z0-9-]{1,80} 형식이어야 합니다.`,
          });
        } else if (decisionIds.has(dec.id)) {
          errors.push({
            file: relLabel,
            jsonPath: "$.id",
            rule: "DUPLICATE_ID",
            message: `${relLabel}: 중복된 의사결정 ID입니다: ${dec.id}`,
          });
        } else {
          decisionIds.add(dec.id);
        }

        if (typeof dec.title !== "string" || !dec.title.trim()) {
          errors.push({
            file: relLabel,
            jsonPath: "$.title",
            rule: "SCHEMA_REQUIRED_FIELD",
            message: `${relLabel}: title이 필요합니다.`,
          });
        }
        if (typeof dec.date !== "string" || !dec.date.trim()) {
          errors.push({
            file: relLabel,
            jsonPath: "$.date",
            rule: "SCHEMA_REQUIRED_FIELD",
            message: `${relLabel}: date 문자열이 필요합니다.`,
          });
        } else if (!isValidIsoDate(dec.date)) {
          errors.push({
            file: relLabel,
            jsonPath: "$.date",
            rule: "SCHEMA_INVALID_DATE",
            message: `${relLabel}: date는 유효한 YYYY-MM-DD 형식이어야 합니다(${describeSafeValue(dec.date)}).`,
          });
        }
        if (typeof dec.milestoneId !== "string" || !milestoneIds.has(dec.milestoneId)) {
          errors.push({
            file: relLabel,
            jsonPath: "$.milestoneId",
            rule: "INVALID_MILESTONE_REF",
            message: `${relLabel}: 유효하지 않은 milestoneId(${describeSafeValue(dec.milestoneId)})입니다.`,
          });
        }
        if (typeof dec.status !== "string" || !validDecStatuses.has(dec.status)) {
          errors.push({
            file: relLabel,
            jsonPath: "$.status",
            rule: "SCHEMA_INVALID_ENUM",
            message: `${relLabel}: status는 ${DECISION_STATUSES.join("|")} 중 하나여야 합니다.`,
          });
        }
        if (
          dec.supersededBy !== null &&
          (typeof dec.supersededBy !== "string" || !ID_RE.test(dec.supersededBy))
        ) {
          errors.push({
            file: relLabel,
            jsonPath: "$.supersededBy",
            rule: "SCHEMA_INVALID_ID",
            message: `${relLabel}: supersededBy는 null 또는 유효한 의사결정 ID여야 합니다.`,
          });
        }
        if (!Array.isArray(dec.affectedNodes)) {
          errors.push({
            file: relLabel,
            jsonPath: "$.affectedNodes",
            rule: "SCHEMA_INVALID_TYPE",
            message: `${relLabel}: affectedNodes 배열이 필요합니다.`,
          });
        } else {
          for (let ni = 0; ni < dec.affectedNodes.length; ni += 1) {
            if (!nodeIds.has(dec.affectedNodes[ni])) {
              errors.push({
                file: relLabel,
                jsonPath: `$.affectedNodes[${ni}]`,
                rule: "DANGLING_NODE_REF",
                message: `${relLabel}: 존재하지 않는 노드(${describeSafeValue(dec.affectedNodes[ni])})를 참조합니다.`,
              });
            }
          }
        }
        validateEasyBlock(dec.easy, relLabel, "$.easy", errors);
        for (const arrField of ["alternatives", "tradeoffs"]) {
          if (!Array.isArray(dec[arrField]) || !dec[arrField].every((x) => typeof x === "string")) {
            errors.push({
              file: relLabel,
              jsonPath: `$.${arrField}`,
              rule: "SCHEMA_INVALID_TYPE",
              message: `${relLabel}: ${arrField}는 문자열 배열이어야 합니다.`,
            });
          }
        }
        if (typeof dec.gate !== "string" || !dec.gate.trim()) {
          errors.push({
            file: relLabel,
            jsonPath: "$.gate",
            rule: "SCHEMA_REQUIRED_FIELD",
            message: `${relLabel}: gate 문자열이 필요합니다.`,
          });
        }
        if (dec.ledgerRef !== null && typeof dec.ledgerRef !== "string") {
          errors.push({
            file: relLabel,
            jsonPath: "$.ledgerRef",
            rule: "SCHEMA_INVALID_TYPE",
            message: `${relLabel}: ledgerRef는 문자열 또는 null이어야 합니다.`,
          });
        }
        validateEvidenceArray(dec.evidence, relLabel, "$.evidence", errors);

        allDecisions.push({ ...dec, __file: relLabel });
      }
    }
  }

  for (const dec of allDecisions) {
    if (dec.supersededBy !== null && typeof dec.supersededBy === "string") {
      if (dec.supersededBy === dec.id || !decisionIds.has(dec.supersededBy)) {
        errors.push({
          file: dec.__file,
          jsonPath: "$.supersededBy",
          rule: "DANGLING_SUPERSEDED_BY",
          message: `${dec.__file} ($.supersededBy): supersededBy가 유효한 다른 의사결정을 가리키지 않습니다.`,
        });
      }
    }
  }

  // 4. events/<YYYY-MM>/<pr>-<slug>.json 로드 및 검증
  const eventsDir = path.join(resolvedDir, "events");
  /** @type {any[]} */
  const allEvents = [];
  /** @type {Set<string>} */
  const eventIds = new Set();

  let eStat = null;
  let eStatErrCode = "";
  try {
    eStat = lstatSync(eventsDir);
  } catch (err) {
    eStatErrCode = err && typeof err === "object" && "code" in err ? String(err.code) : "STAT_ERROR";
  }

  if (!eStat && eStatErrCode && eStatErrCode !== "ENOENT") {
    errors.push({
      file: "events",
      jsonPath: "$",
      rule: "FILE_READ_ERROR",
      message: `events/ 디렉터리에 접근할 수 없습니다(${eStatErrCode}).`,
    });
  } else if (eStat) {
    if (eStat.isSymbolicLink() || !eStat.isDirectory()) {
      errors.push({
        file: "events",
        jsonPath: "$",
        rule: "UNSAFE_DIR_TYPE",
        message: "events는 심볼릭 링크가 아닌 디렉터리여야 합니다.",
      });
    } else if (!readState.limitExceeded) {
      let monthEntries = null;
      try {
        monthEntries = readdirSync(eventsDir).sort(compareAscii);
      } catch (err) {
        const code = err && typeof err === "object" && "code" in err ? String(err.code) : "READ_ERROR";
        errors.push({
          file: "events",
          jsonPath: "$",
          rule: "FILE_READ_ERROR",
          message: `events/ 디렉터리 목록 읽기 실패(${code}).`,
        });
      }
      const validEventStatuses = new Set(EVENT_STATUSES);

      for (const monthName of monthEntries ?? []) {
        if (readState.limitExceeded) break;
        const monthAbs = path.join(eventsDir, monthName);
        let mStat = null;
        try {
          mStat = lstatSync(monthAbs);
        } catch (err) {
          const code = err && typeof err === "object" && "code" in err ? String(err.code) : "STAT_ERROR";
          errors.push({
            file: `events/${monthName}`,
            jsonPath: "$",
            rule: "FILE_READ_ERROR",
            message: `events 하위 디렉터리에 접근할 수 없습니다(${code}).`,
          });
          continue;
        }
        if (mStat.isSymbolicLink() || !mStat.isDirectory()) {
          errors.push({
            file: `events/${monthName}`,
            jsonPath: "$",
            rule: "UNSAFE_DIR_TYPE",
            message: `events 하위 항목은 심볼릭 링크가 아닌 일반 디렉터리여야 합니다: events/${monthName}`,
          });
          continue;
        }
        if (!EVENT_MONTH_RE.test(monthName)) {
          errors.push({
            file: `events/${monthName}`,
            jsonPath: "$",
            rule: "INVALID_EVENT_MONTH_DIR",
            message: `events 하위 디렉터리는 <YYYY-MM> 일반 디렉터리여야 합니다: events/${monthName}`,
          });
          continue;
        }
        let evFiles = null;
        try {
          evFiles = readdirSync(monthAbs)
            .filter((f) => f.endsWith(".json"))
            .sort(compareAscii);
        } catch (err) {
          const code = err && typeof err === "object" && "code" in err ? String(err.code) : "READ_ERROR";
          errors.push({
            file: `events/${monthName}`,
            jsonPath: "$",
            rule: "FILE_READ_ERROR",
            message: `events/${monthName} 목록 읽기 실패(${code}).`,
          });
          continue;
        }

        for (const file of evFiles) {
          if (readState.limitExceeded) break;
          const relLabel = `events/${monthName}/${file}`;
          const fnMatch = file.match(EVENT_FILE_RE);
          if (!fnMatch) {
            errors.push({
              file: relLabel,
              jsonPath: "$",
              rule: "INVALID_EVENT_FILENAME",
              message: `${relLabel}: 이벤트 파일명은 <pr|pending>-<slug>.json 형식이어야 합니다.`,
            });
          }

          const ev = /** @type {any} */ (
            readSafeJsonFile(path.join(monthAbs, file), relLabel, errors, readState)
          );
          if (!ev || typeof ev !== "object" || Array.isArray(ev)) {
            if (ev !== null) {
              errors.push({
                file: relLabel,
                jsonPath: "$",
                rule: "SCHEMA_INVALID_TYPE",
                message: `${relLabel}: 이벤트 객체여야 합니다.`,
              });
            }
            continue;
          }

          if (typeof ev.id !== "string" || !ID_RE.test(ev.id)) {
            errors.push({
              file: relLabel,
              jsonPath: "$.id",
              rule: "SCHEMA_INVALID_ID",
              message: `${relLabel}: 이벤트 id는 [a-z0-9-]{1,80} 형식이어야 합니다.`,
            });
          } else if (eventIds.has(ev.id)) {
            errors.push({
              file: relLabel,
              jsonPath: "$.id",
              rule: "DUPLICATE_ID",
              message: `${relLabel}: 중복된 이벤트 ID입니다: ${ev.id}`,
            });
          } else {
            eventIds.add(ev.id);
          }

          const validPr =
            ev.pr === "pending" ||
            (typeof ev.pr === "number" && Number.isInteger(ev.pr) && ev.pr > 0);
          if (!validPr) {
            errors.push({
              file: relLabel,
              jsonPath: "$.pr",
              rule: "SCHEMA_INVALID_PR",
              message: `${relLabel}: pr은 양의 정수 또는 "pending"이어야 합니다.`,
            });
          } else if (fnMatch) {
            const expectedPrefix = ev.pr === "pending" ? "pending" : String(ev.pr);
            if (fnMatch[1] !== expectedPrefix) {
              errors.push({
                file: relLabel,
                jsonPath: "$.pr",
                rule: "EVENT_PR_FILENAME_MISMATCH",
                message: `${relLabel}: 파일명 PR 접두사('${fnMatch[1]}')와 pr 필드('${expectedPrefix}')가 다릅니다.`,
              });
            }
          }

          if (
            ev.commitSha !== null &&
            (typeof ev.commitSha !== "string" || !COMMIT_SHA_RE.test(ev.commitSha))
          ) {
            errors.push({
              file: relLabel,
              jsonPath: "$.commitSha",
              rule: "SCHEMA_INVALID_SHA",
              message: `${relLabel}: commitSha는 null 또는 7~40자 16진수 SHA여야 합니다.`,
            });
          }

          if (typeof ev.date !== "string" || !ev.date.trim()) {
            errors.push({
              file: relLabel,
              jsonPath: "$.date",
              rule: "SCHEMA_REQUIRED_FIELD",
              message: `${relLabel}: date 문자열이 필요합니다.`,
            });
          } else if (!isValidIsoDate(ev.date)) {
            errors.push({
              file: relLabel,
              jsonPath: "$.date",
              rule: "SCHEMA_INVALID_DATE",
              message: `${relLabel}: date는 유효한 YYYY-MM-DD 형식이어야 합니다(${describeSafeValue(ev.date)}).`,
            });
          }
          if (typeof ev.milestoneId !== "string" || !milestoneIds.has(ev.milestoneId)) {
            errors.push({
              file: relLabel,
              jsonPath: "$.milestoneId",
              rule: "INVALID_MILESTONE_REF",
              message: `${relLabel}: 존재하지 않는 milestoneId(${describeSafeValue(ev.milestoneId)})입니다.`,
            });
          }
          if (typeof ev.type !== "string" || !ev.type.trim()) {
            errors.push({
              file: relLabel,
              jsonPath: "$.type",
              rule: "SCHEMA_REQUIRED_FIELD",
              message: `${relLabel}: type 문자열이 필요합니다.`,
            });
          }
          if (typeof ev.status !== "string" || !validEventStatuses.has(ev.status)) {
            errors.push({
              file: relLabel,
              jsonPath: "$.status",
              rule: "SCHEMA_INVALID_ENUM",
              message: `${relLabel}: status는 ${EVENT_STATUSES.join("|")} 중 하나여야 합니다.`,
            });
          }

          if (!Array.isArray(ev.affectedNodes) || ev.affectedNodes.length === 0) {
            errors.push({
              file: relLabel,
              jsonPath: "$.affectedNodes",
              rule: "SCHEMA_REQUIRED_FIELD",
              message: `${relLabel}: 최소 1개 이상의 affectedNodes가 필요합니다.`,
            });
          } else {
            for (let ni = 0; ni < ev.affectedNodes.length; ni += 1) {
              if (!nodeIds.has(ev.affectedNodes[ni])) {
                errors.push({
                  file: relLabel,
                  jsonPath: `$.affectedNodes[${ni}]`,
                  rule: "DANGLING_NODE_REF",
                  message: `${relLabel}: 존재하지 않는 노드(${describeSafeValue(ev.affectedNodes[ni])})를 참조합니다.`,
                });
              }
            }
          }

          if (!Array.isArray(ev.decisionRefs)) {
            errors.push({
              file: relLabel,
              jsonPath: "$.decisionRefs",
              rule: "SCHEMA_INVALID_TYPE",
              message: `${relLabel}: decisionRefs 배열이 필요합니다.`,
            });
          } else {
            for (let di = 0; di < ev.decisionRefs.length; di += 1) {
              if (!decisionIds.has(ev.decisionRefs[di])) {
                errors.push({
                  file: relLabel,
                  jsonPath: `$.decisionRefs[${di}]`,
                  rule: "DANGLING_DECISION_REF",
                  message: `${relLabel}: 존재하지 않는 의사결정(${describeSafeValue(ev.decisionRefs[di])})을 참조합니다.`,
                });
              }
            }
          }

          validateEasyBlock(ev.easy, relLabel, "$.easy", errors);
          if (typeof ev.before !== "string" || typeof ev.after !== "string") {
            errors.push({
              file: relLabel,
              jsonPath: "$.before",
              rule: "SCHEMA_INVALID_TYPE",
              message: `${relLabel}: before와 after 문자열 필드가 모두 필요합니다.`,
            });
          }

          allEvents.push({ ...ev, __file: relLabel });
        }
      }
    }
  }

  // 5. roadmap.json 로드 및 검증
  const roadmapRaw = readSafeJsonFile(
    path.join(resolvedDir, "roadmap.json"),
    "roadmap.json",
    errors,
    readState
  );
  /** @type {any[]} */
  const roadmapItems = [];
  /** @type {Set<string>} */
  const roadmapIds = new Set();

  if (roadmapRaw !== null) {
    /** @type {any[] | null} */
    let rawList = null;
    let prefix = "$";
    if (Array.isArray(roadmapRaw)) {
      rawList = roadmapRaw;
    } else if (
      roadmapRaw &&
      typeof roadmapRaw === "object" &&
      Array.isArray(/** @type {any} */ (roadmapRaw).items)
    ) {
      rawList = /** @type {any} */ (roadmapRaw).items;
      prefix = "$.items";
    } else {
      errors.push({
        file: "roadmap.json",
        jsonPath: "$",
        rule: "SCHEMA_INVALID_TYPE",
        message: "roadmap.json은 배열 또는 { items: [...] } 객체여야 합니다.",
      });
    }

    if (rawList) {
      const validRoadmapStatuses = new Set(ROADMAP_STATUSES);
      for (let i = 0; i < rawList.length; i += 1) {
        const item = rawList[i];
        const rp = `${prefix}[${i}]`;
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          errors.push({
            file: "roadmap.json",
            jsonPath: rp,
            rule: "SCHEMA_INVALID_TYPE",
            message: `roadmap.json (${rp}): 항목 객체가 필요합니다.`,
          });
          continue;
        }
        if (typeof item.id !== "string" || !ID_RE.test(item.id)) {
          errors.push({
            file: "roadmap.json",
            jsonPath: `${rp}.id`,
            rule: "SCHEMA_INVALID_ID",
            message: `roadmap.json (${rp}.id): id는 [a-z0-9-]{1,80} 형식이어야 합니다.`,
          });
        } else if (roadmapIds.has(item.id)) {
          errors.push({
            file: "roadmap.json",
            jsonPath: `${rp}.id`,
            rule: "DUPLICATE_ID",
            message: `roadmap.json (${rp}.id): 중복된 로드맵 ID입니다: ${item.id}`,
          });
        } else {
          roadmapIds.add(item.id);
        }

        if (typeof item.title !== "string" || !item.title.trim()) {
          errors.push({
            file: "roadmap.json",
            jsonPath: `${rp}.title`,
            rule: "SCHEMA_REQUIRED_FIELD",
            message: `roadmap.json (${rp}.title): title이 필요합니다.`,
          });
        }
        if (typeof item.status !== "string" || !validRoadmapStatuses.has(item.status)) {
          errors.push({
            file: "roadmap.json",
            jsonPath: `${rp}.status`,
            rule: "SCHEMA_INVALID_ENUM",
            message: `roadmap.json (${rp}.status): 허용값(${ROADMAP_STATUSES.join("|")})이 아닙니다.`,
          });
        }
        if (typeof item.priority !== "string" || !item.priority.trim()) {
          errors.push({
            file: "roadmap.json",
            jsonPath: `${rp}.priority`,
            rule: "SCHEMA_REQUIRED_FIELD",
            message: `roadmap.json (${rp}.priority): priority 문자열이 필요합니다.`,
          });
        }
        if (!Array.isArray(item.affectedNodes)) {
          errors.push({
            file: "roadmap.json",
            jsonPath: `${rp}.affectedNodes`,
            rule: "SCHEMA_INVALID_TYPE",
            message: `roadmap.json (${rp}.affectedNodes): 노드 ID 배열이어야 합니다.`,
          });
        } else {
          for (let ni = 0; ni < item.affectedNodes.length; ni += 1) {
            if (!nodeIds.has(item.affectedNodes[ni])) {
              errors.push({
                file: "roadmap.json",
                jsonPath: `${rp}.affectedNodes[${ni}]`,
                rule: "DANGLING_NODE_REF",
                message: `roadmap.json (${rp}.affectedNodes[${ni}]): 존재하지 않는 노드(${describeSafeValue(item.affectedNodes[ni])})입니다.`,
              });
            }
          }
        }
        validateEasyBlock(item.easy, "roadmap.json", `${rp}.easy`, errors);
        if (typeof item.nextStep !== "string" || !item.nextStep.trim()) {
          errors.push({
            file: "roadmap.json",
            jsonPath: `${rp}.nextStep`,
            rule: "SCHEMA_REQUIRED_FIELD",
            message: `roadmap.json (${rp}.nextStep): nextStep 문자열이 필요합니다.`,
          });
        }
        roadmapItems.push(item);
      }
    }
  }

  const ok = errors.length === 0 && !readState.limitExceeded;
  return {
    ok,
    dir: resolvedDir,
    errors,
    limitExceeded: readState.limitExceeded,
    limitReason: readState.limitReason,
    counts: {
      milestones: meta?.milestones?.length ?? 0,
      nodeGroups: groupNames.length,
      nodes: allNodes.length,
      decisions: allDecisions.length,
      events: allEvents.length,
      roadmap: roadmapItems.length,
    },
    data:
      ok
        ? {
            meta,
            groups: groupNames,
            nodes: allNodes.map(({ __file, __jsonPath, ...rest }) => rest),
            decisions: allDecisions.map(({ __file, ...rest }) => rest),
            events: allEvents.map((ev) => {
              const { __file, ...rest } = ev;
              return { ...rest, sourceFile: __file };
            }),
            roadmap: roadmapItems,
          }
        : null,
  };
}

/**
 * 공개 스키마 검증 결과를 반환한다 (`validate` 서브커맨드 및 `context-hygiene` CH010 연동용).
 * @param {string} atlasDir
 * @param {{
 *   maxFileBytes?: number,
 *   budget?: { totalBytes: number, maxTotalBytes: number, startedAt: number, maxDurationMs: number },
 * }} [options]
 */
export function validateAtlas(atlasDir, options = {}) {
  const res = loadAndValidateAtlas(atlasDir, options);
  return {
    ok: res.ok,
    dir: res.dir,
    projectId: res.data?.meta?.project?.id ?? null,
    counts: res.counts,
    errors: res.errors,
    limitExceeded: Boolean(res.limitExceeded),
    limitReason: res.limitReason ?? null,
  };
}

/**
 * 분할 원본을 파일명·ID 사전순으로 정규화해 단일 결정론적 컴파일 객체를 생성한다.
 * @param {string} atlasDir
 */
export function compileAtlas(atlasDir) {
  const loaded = loadAndValidateAtlas(atlasDir);
  if (!loaded.ok || !loaded.data) {
    const firstMsg = loaded.errors[0]?.message ?? "알 수 없는 검증 실패";
    const err = new Error(`아틀라스 스키마/보안 검증 실패 (${loaded.errors.length}건): ${firstMsg}`);
    /** @type {any} */ (err).errors = loaded.errors;
    throw err;
  }

  const { meta, groups, nodes, decisions, events, roadmap } = loaded.data;

  const sortedMilestones = [...meta.milestones].sort(
    (a, b) => a.order - b.order || compareAscii(a.id, b.id)
  );
  const sortedMeta = {
    ...meta,
    domainKinds: [...meta.domainKinds].sort(compareAscii),
    milestones: sortedMilestones,
    trackedRoots: [...meta.trackedRoots]
      .map((r) => normalizeRepoRelativePattern(r).normalized)
      .sort(compareAscii),
  };

  const sortedGroups = [...new Set(groups)].sort(compareAscii);

  const sortedNodes = [...nodes]
    .map((n) => ({
      ...n,
      paths: [...n.paths].map((p) => normalizeRepoRelativePattern(p).normalized),
      updatedIn: [...n.updatedIn],
      edges: [...n.edges].sort(
        (a, b) =>
          compareAscii(a.to, b.to) ||
          compareAscii(a.type, b.type) ||
          compareAscii(a.label, b.label)
      ),
    }))
    .sort((a, b) => compareAscii(a.id, b.id));

  const sortedDecisions = [...decisions]
    .map((d) => ({
      ...d,
      affectedNodes: [...d.affectedNodes].sort(compareAscii),
    }))
    .sort((a, b) => compareAscii(a.id, b.id));

  const sortedEvents = [...events]
    .map((e) => ({
      ...e,
      affectedNodes: [...e.affectedNodes].sort(compareAscii),
      decisionRefs: [...e.decisionRefs].sort(compareAscii),
    }))
    .sort(
      (a, b) =>
        compareAscii(a.sourceFile, b.sourceFile) || compareAscii(a.id, b.id)
    );

  const sortedRoadmap = [...roadmap]
    .map((r) => ({
      ...r,
      affectedNodes: [...r.affectedNodes].sort(compareAscii),
    }))
    .sort((a, b) => compareAscii(a.id, b.id));

  const edgeCount = sortedNodes.reduce((acc, n) => acc + n.edges.length, 0);
  const hardGateCount = sortedNodes.filter((n) => n.hardGate === true).length;
  const activeDecisionCount = sortedDecisions.filter((d) => d.status !== "superseded").length;

  return /** @type {any} */ (
    canonicalizeValue({
      schema: COMPILED_SCHEMA_ID,
      schema_version: ATLAS_SCHEMA_VERSION,
      meta: sortedMeta,
      groups: sortedGroups,
      nodes: sortedNodes,
      decisions: sortedDecisions,
      events: sortedEvents,
      roadmap: sortedRoadmap,
      stats: {
        milestoneCount: sortedMilestones.length,
        groupCount: sortedGroups.length,
        nodeCount: sortedNodes.length,
        edgeCount,
        hardGateCount,
        decisionCount: sortedDecisions.length,
        activeDecisionCount,
        eventCount: sortedEvents.length,
        roadmapCount: sortedRoadmap.length,
      },
    })
  );
}

/**
 * AI 에이전트용 경량 기억 슬라이스 조회 (`query`).
 *
 * 우선순위 규칙:
 * 1) 연결된 `hardGate: true` 제약 노드 최우선 항상 포함
 * 2) 직접 매칭된 시드 노드 (`--paths` / `--node` / `--keyword`)
 * 3) 관련 의사결정 (`status: superseded`는 기본 제외, `--include-superseded` 시에만 포함)
 * 4) 1-hop 이웃 노드 (상류·하류)
 * 5) 관련 진행/예정 로드맵 항목
 *
 * 직렬화 결과가 `maxBytes`(기본 2048B)를 절대 초과하지 않도록 바이트 단위로 절단하고 `truncated` 건수를 기록한다.
 *
 * @param {string} atlasDir
 * @param {{
 *   paths?: string[],
 *   nodeIds?: string[],
 *   keyword?: string,
 *   includeSuperseded?: boolean,
 *   maxBytes?: number,
 *   compact?: boolean,
 * }} [options]
 */
export function queryAtlas(atlasDir, options = {}) {
  const compiled = compileAtlas(atlasDir);
  const queryPaths = (options.paths ?? []).map((s) => s.trim()).filter(Boolean);
  const queryNodeIds = new Set((options.nodeIds ?? []).map((s) => s.trim()).filter(Boolean));
  const keyword = typeof options.keyword === "string" ? options.keyword.trim().toLowerCase() : "";
  const includeSuperseded = Boolean(options.includeSuperseded);
  const maxBytes =
    typeof options.maxBytes === "number" && Number.isFinite(options.maxBytes)
      ? Math.floor(options.maxBytes)
      : DEFAULT_QUERY_MAX_BYTES;
  const compact = Boolean(options.compact);

  if (maxBytes < MIN_QUERY_MAX_BYTES) {
    throw new Error(`--max-bytes는 최소 ${MIN_QUERY_MAX_BYTES} 이상이어야 합니다(현재=${maxBytes}).`);
  }

  /** @type {Map<string, any>} */
  const nodeById = new Map(compiled.nodes.map((n) => [n.id, n]));
  /** @type {Map<string, Set<string>>} */
  const undirectedAdj = new Map();
  for (const n of compiled.nodes) {
    if (!undirectedAdj.has(n.id)) undirectedAdj.set(n.id, new Set());
    for (const e of n.edges) {
      undirectedAdj.get(n.id).add(e.to);
      if (!undirectedAdj.has(e.to)) undirectedAdj.set(e.to, new Set());
      undirectedAdj.get(e.to).add(n.id);
    }
  }

  const hasExplicitFilter = queryPaths.length > 0 || queryNodeIds.size > 0 || keyword.length > 0;

  /** @type {Set<string>} */
  const seedIds = new Set();
  for (const n of compiled.nodes) {
    if (!hasExplicitFilter) {
      if (n.hardGate || n.layer === "entry" || n.layer === "core") {
        seedIds.add(n.id);
      }
      continue;
    }
    if (queryNodeIds.has(n.id)) {
      seedIds.add(n.id);
    }
    if (queryPaths.length > 0 && nodeMatchesQueryPaths(n.paths, queryPaths)) {
      seedIds.add(n.id);
    }
    if (keyword) {
      const hay = [
        n.id,
        n.title,
        n.humanTitle || "",
        n.controlMode || "",
        n.group,
        n.kind,
        n.paths.join(" "),
        n.easy.oneLine,
        n.easy.why,
        n.easy.impact,
        n.detail.summary,
      ]
        .join(" ")
        .toLowerCase();
      if (hay.includes(keyword)) {
        seedIds.add(n.id);
      }
    }
  }

  // 키워드가 의사결정/로드맵에만 매칭된 경우 해당 affectedNodes도 시드로 연결
  if (keyword) {
    for (const d of compiled.decisions) {
      if (!includeSuperseded && d.status === "superseded") continue;
      const hay = `${d.id} ${d.title} ${d.easy.oneLine} ${d.easy.why}`.toLowerCase();
      if (hay.includes(keyword)) {
        for (const nid of d.affectedNodes) seedIds.add(nid);
      }
    }
  }

  // 1-hop 이웃 산출
  /** @type {Set<string>} */
  const neighborIds = new Set();
  for (const sid of seedIds) {
    const adj = undirectedAdj.get(sid);
    if (!adj) continue;
    for (const nb of adj) {
      if (!seedIds.has(nb)) neighborIds.add(nb);
    }
  }

  // 연결된 hardGate: true 제약 노드 산출:
  // 1차: 시드 자체 또는 1-hop 직접 연결된 hardGate 노드
  // 2차(1차가 없을 때만): 1-hop 이웃에 걸린 2-hop hardGate 노드 -> 그래도 없으면 전역 hardGate 노드(폴백)
  /** @type {Set<string>} */
  const connectedHardGateIds = new Set();
  let isGlobalHardGateFallback = false;
  for (const sid of seedIds) {
    const sn = nodeById.get(sid);
    if (sn?.hardGate) connectedHardGateIds.add(sid);
    for (const nb of undirectedAdj.get(sid) ?? []) {
      const nbn = nodeById.get(nb);
      if (nbn?.hardGate) connectedHardGateIds.add(nb);
    }
  }
  if (seedIds.size > 0 && connectedHardGateIds.size === 0) {
    for (const sid of seedIds) {
      for (const nb of undirectedAdj.get(sid) ?? []) {
        for (const nb2 of undirectedAdj.get(nb) ?? []) {
          const nb2n = nodeById.get(nb2);
          if (nb2n?.hardGate) connectedHardGateIds.add(nb2);
        }
      }
    }
  }
  if (seedIds.size > 0 && connectedHardGateIds.size === 0) {
    for (const n of compiled.nodes) {
      if (n.hardGate) connectedHardGateIds.add(n.id);
    }
    if (connectedHardGateIds.size > 0) {
      isGlobalHardGateFallback = true;
    }
  }

  const relevantNodeScope = new Set([...connectedHardGateIds, ...seedIds, ...neighborIds]);

  // 의사결정 후보 추출 (superseded 기본 제외)
  const candidateDecisions = compiled.decisions.filter((d) => {
    if (!includeSuperseded && d.status === "superseded") return false;
    const touchesScope = d.affectedNodes.some((nid) => relevantNodeScope.has(nid));
    if (touchesScope) return true;
    if (keyword) {
      const hay = `${d.id} ${d.title} ${d.easy.oneLine} ${d.easy.why}`.toLowerCase();
      return hay.includes(keyword);
    }
    return false;
  });

  // 로드맵 후보 추출
  const candidateRoadmap = compiled.roadmap.filter((r) => {
    if (r.affectedNodes.some((nid) => seedIds.has(nid) || connectedHardGateIds.has(nid))) {
      return true;
    }
    if (keyword) {
      const hay = `${r.id} ${r.title} ${r.easy.oneLine} ${r.nextStep}`.toLowerCase();
      return hay.includes(keyword);
    }
    return false;
  });

  const hardGateNodeList = [...connectedHardGateIds]
    .sort((a, b) => {
      const aDirect = seedIds.has(a) ? 0 : 1;
      const bDirect = seedIds.has(b) ? 0 : 1;
      return aDirect - bDirect || compareAscii(a, b);
    })
    .map((id) => nodeById.get(id))
    .filter(Boolean);

  const directNonHardGateList = [...seedIds]
    .filter((id) => !connectedHardGateIds.has(id))
    .sort(compareAscii)
    .map((id) => nodeById.get(id))
    .filter(Boolean);

  const neighborNonHardGateList = [...neighborIds]
    .filter((id) => !connectedHardGateIds.has(id) && !seedIds.has(id))
    .sort(compareAscii)
    .map((id) => nodeById.get(id))
    .filter(Boolean);

  /**
   * @param {any} n
   * @param {string} role
   * @param {"full" | "slim" | "compact_gate" | "compact_gate_slim" | "compact_gate_min" | "compact_direct"} [mode]
   */
  const projectNodeSlice = (n, role, mode = "full") => {
    const optControl = n.controlMode ? { controlMode: n.controlMode } : {};
    const optHumanFull = n.humanTitle ? { humanTitle: n.humanTitle } : {};
    const optHumanCompact = n.humanTitle ? { humanTitle: clampUtf8Bytes(n.humanTitle, 48) } : {};

    if (mode === "compact_gate_min") {
      return {
        id: n.id,
        title: clampUtf8Bytes(n.title, 48),
        ...optControl,
        hardGate: true,
        oneLine: clampUtf8Bytes(n.easy.oneLine, 36),
      };
    }
    if (mode === "compact_gate_slim") {
      return {
        id: n.id,
        title: clampUtf8Bytes(n.title, 80),
        ...optControl,
        hardGate: true,
        oneLine: clampUtf8Bytes(n.easy.oneLine, 42),
      };
    }
    if (mode === "compact_gate") {
      return {
        id: n.id,
        title: clampUtf8Bytes(n.title, 80),
        ...optHumanCompact,
        ...optControl,
        hardGate: true,
        oneLine: clampUtf8Bytes(n.easy.oneLine, 48),
      };
    }
    if (mode === "compact_direct") {
      return {
        id: n.id,
        title: clampUtf8Bytes(n.title, 64),
        ...optHumanCompact,
        ...optControl,
        hardGate: n.hardGate,
        role,
        oneLine: clampUtf8Bytes(n.easy.oneLine, 84),
      };
    }
    if (mode === "slim") {
      return {
        id: n.id,
        title: n.title,
        ...optHumanFull,
        ...optControl,
        hardGate: n.hardGate,
        role,
        oneLine: n.easy.oneLine,
      };
    }
    return {
      id: n.id,
      title: n.title,
      ...optHumanFull,
      ...optControl,
      kind: n.kind,
      layer: n.layer,
      hardGate: n.hardGate,
      status: n.status,
      role,
      paths: n.paths.slice(0, 4),
      oneLine: n.easy.oneLine,
    };
  };

  const projectDecisionSlice = (d) => ({
    id: d.id,
    title: d.title,
    status: d.status,
    ...(d.supersededBy ? { supersededBy: d.supersededBy } : {}),
    gate: d.gate,
    oneLine: d.easy.oneLine,
  });

  const projectRoadmapSlice = (r) => ({
    id: r.id,
    title: r.title,
    status: r.status,
    priority: r.priority,
    nextStep: r.nextStep,
  });

  const useSlimHardGateFirst = hardGateNodeList.length >= 4;
  const useCompactHardGateFirst = isGlobalHardGateFallback || hardGateNodeList.length === 3;
  const hardGateCandidates = hardGateNodeList.map((n) => ({
    bucket: /** @type {const} */ ("nodes"),
    isHardGate: true,
    hardGateId: /** @type {string} */ (n.id),
    payloads: useSlimHardGateFirst
      ? [
          projectNodeSlice(n, "hard_gate", "compact_gate_slim"),
          projectNodeSlice(n, "hard_gate", "compact_gate_min"),
        ]
      : useCompactHardGateFirst
        ? [
            projectNodeSlice(n, "hard_gate", "compact_gate"),
            projectNodeSlice(n, "hard_gate", "compact_gate_slim"),
            projectNodeSlice(n, "hard_gate", "compact_gate_min"),
          ]
        : [
            projectNodeSlice(n, "hard_gate", "full"),
            projectNodeSlice(n, "hard_gate", "slim"),
            projectNodeSlice(n, "hard_gate", "compact_gate"),
            projectNodeSlice(n, "hard_gate", "compact_gate_slim"),
            projectNodeSlice(n, "hard_gate", "compact_gate_min"),
          ],
  }));

  const directCandidates = directNonHardGateList.map((n) => ({
    bucket: /** @type {const} */ ("nodes"),
    isHardGate: false,
    hardGateId: "",
    payloads: [
      projectNodeSlice(n, "direct", "full"),
      projectNodeSlice(n, "direct", "slim"),
      projectNodeSlice(n, "direct", "compact_direct"),
    ],
  }));

  const lowerPriorityCandidates = [
    ...candidateDecisions.map((d) => ({
      bucket: /** @type {const} */ ("decisions"),
      isHardGate: false,
      hardGateId: "",
      payloads: [projectDecisionSlice(d)],
    })),
    ...neighborNonHardGateList.map((n) => ({
      bucket: /** @type {const} */ ("nodes"),
      isHardGate: false,
      hardGateId: "",
      payloads: [
        projectNodeSlice(n, "neighbor", "full"),
        projectNodeSlice(n, "neighbor", "slim"),
      ],
    })),
    ...candidateRoadmap.map((r) => ({
      bucket: /** @type {const} */ ("roadmap"),
      isHardGate: false,
      hardGateId: "",
      payloads: [projectRoadmapSlice(r)],
    })),
  ];

  // 전역 폴백 hardGate(직접 연결 없음) + 명시적 직접 시드가 있을 때는 직접 시드를 최우선 보장 후 전역 hardGate를 slim 배치
  const orderedCandidates =
    isGlobalHardGateFallback && directCandidates.length > 0
      ? [...directCandidates, ...hardGateCandidates, ...lowerPriorityCandidates]
      : [...hardGateCandidates, ...directCandidates, ...lowerPriorityCandidates];

  /** @type {Set<string>} */
  const remainingHardGateIds = new Set(hardGateNodeList.map((n) => n.id));
  const sortedOmittedHardGates = () => [...remainingHardGateIds].sort(compareAscii);

  const slice = {
    schema: SLICE_SCHEMA_ID,
    projectId: compiled.meta.project.id,
    basis: compiled.meta.basis,
    dataNotice: SLICE_DATA_NOTICE,
    truncated: orderedCandidates.length,
    omittedHardGates: /** @type {string[]} */ ([]),
    nodes: /** @type {any[]} */ ([]),
    decisions: /** @type {any[]} */ ([]),
    roadmap: /** @type {any[]} */ ([]),
  };

  const serialize = (obj) => (compact ? JSON.stringify(obj) : JSON.stringify(obj, null, 2));
  const fitsBudget = (obj) => Buffer.byteLength(serialize(obj), "utf8") + 1 <= maxBytes;

  if (!fitsBudget(slice)) {
    throw new Error(`--max-bytes(${maxBytes}B)가 최소 메타데이터 헤더 크기보다 작습니다.`);
  }

  slice.omittedHardGates = sortedOmittedHardGates();
  if (!fitsBudget(slice)) {
    throw new Error(
      `--max-bytes(${maxBytes}B)가 최소 메타데이터 헤더 및 누락 hardGate 목록 크기보다 작습니다.`
    );
  }

  let includedCount = 0;
  for (let i = 0; i < orderedCandidates.length; i += 1) {
    const cand = orderedCandidates[i];
    const targetArr = slice[cand.bucket];

    if (cand.isHardGate) {
      remainingHardGateIds.delete(cand.hardGateId);
      slice.omittedHardGates = sortedOmittedHardGates();
    }

    let placed = false;
    for (const payload of cand.payloads) {
      targetArr.push(payload);
      slice.truncated = orderedCandidates.length - (includedCount + 1);
      if (fitsBudget(slice)) {
        includedCount += 1;
        placed = true;
        break;
      }
      targetArr.pop();
    }

    if (!placed) {
      if (cand.isHardGate) {
        remainingHardGateIds.add(cand.hardGateId);
        slice.omittedHardGates = sortedOmittedHardGates();
        slice.truncated = orderedCandidates.length - includedCount;
        // hardGate가 예산 부족으로 탈락하면 후속 비-HardGate 일반 후보를 끼워 넣지 않도록 즉시 중단한다.
        break;
      }
      slice.truncated = orderedCandidates.length - includedCount;
    }
  }

  return slice;
}

/**
 * 저장소의 실제 파일 목록을 수집한다 (`.git`, `node_modules`, `.project-atlas/dist` 제외).
 * Git 저장소인 경우 `git ls-files --cached --others --exclude-standard` 결과 중 실제 디스크에 존재하는 파일만 반환한다.
 *
 * @param {string} repoRoot
 * @returns {string[]}
 */
function listExistingRepoFiles(repoRoot) {
  const gitMarker = path.join(repoRoot, ".git");
  if (existsSync(gitMarker)) {
    try {
      const out = execFileSync(
        "git",
        ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
        { cwd: repoRoot, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }
      );
      return out
        .split("\0")
        .filter(
          (f) =>
            Boolean(f) &&
            !f.startsWith(".project-atlas/dist/") &&
            f !== ".project-atlas/dist" &&
            existsSync(path.join(repoRoot, f))
        )
        .sort(compareAscii);
    } catch {
      // Git 조회 실패 시 파일시스템 순회로 안전 폴백
    }
  }

  /** @type {string[]} */
  const collected = [];
  /**
   * @param {string} dirAbs
   * @param {string} relPrefix
   */
  const walk = (dirAbs, relPrefix) => {
    const entries = readdirSync(dirAbs).sort(compareAscii);
    for (const name of entries) {
      if (name === ".git" || name === "node_modules") continue;
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      if (rel === ".project-atlas/dist" || rel.startsWith(".project-atlas/dist/")) continue;
      const abs = path.join(dirAbs, name);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(abs, rel);
      } else if (st.isFile()) {
        collected.push(rel);
      }
    }
  };
  walk(repoRoot, "");
  return collected.sort(compareAscii);
}

/**
 * Git 명령을 안전하게 실행하고 성공 여부와 stdout을 반환한다.
 * @param {string} repoRoot
 * @param {string[]} args
 * @returns {{ ok: boolean, status: number | null, stdout: string }}
 */
function tryGit(repoRoot, args) {
  try {
    const stdout = execFileSync("git", args, {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    return { ok: true, status: 0, stdout: stdout.trim() };
  } catch (err) {
    const status = typeof /** @type {any} */ (err)?.status === "number"
      ? /** @type {any} */ (err).status
      : null;
    return { ok: false, status, stdout: "" };
  }
}

/**
 * 결정론 4규칙 드리프트 점검 (`audit`):
 * (a) 노드의 `paths` 일치 실제 파일 0개 (`emptyPathNodes`)
 * (b) `trackedRoots` 아래 어느 노드에도 속하지 않은 고아 파일 (`orphanFiles`)
 * (c) 노드 `basis.rev` 이후 해당 `paths`를 변경한 커밋 수 집계 (`driftedNodes`)
 * (d) `meta.basis.rev`가 현재 `HEAD`의 조상이 아님 (`basisAncestor`)
 *
 * @param {string} atlasDir
 * @param {{ repoRoot?: string }} [options]
 */
export function auditAtlas(atlasDir, options = {}) {
  const compiled = compileAtlas(atlasDir);
  const repoRoot = path.resolve(options.repoRoot ?? ".");
  const atlasRelDir = path.relative(repoRoot, path.resolve(atlasDir)).replace(/\\/g, "/");
  const repoFiles = listExistingRepoFiles(repoRoot);

  /** @type {Array<{ rule: string, message: string, detail?: any }>} */
  const errors = [];
  /** @type {Array<{ rule: string, message: string, detail?: any }>} */
  const warnings = [];

  // (a) 노드의 paths 일치 실제 파일 0개
  /** @type {Array<{ nodeId: string, title: string, paths: string[] }>} */
  const emptyPathNodes = [];
  /** @type {Set<string>} */
  const coveredFiles = new Set();

  for (const node of compiled.nodes) {
    const matched = repoFiles.filter((f) => matchesAnyPathPattern(f, node.paths));
    for (const mf of matched) coveredFiles.add(mf);

    if (node.status !== "planned" && matched.length === 0) {
      emptyPathNodes.push({
        nodeId: node.id,
        title: node.title,
        paths: node.paths,
      });
    }
  }

  if (emptyPathNodes.length > 0) {
    errors.push({
      rule: "EMPTY_NODE_PATHS",
      message: `실제 파일과 일치하지 않는 노드 경로가 ${emptyPathNodes.length}건 존재합니다: ${emptyPathNodes.map((n) => n.nodeId).join(", ")}`,
      detail: emptyPathNodes,
    });
  }

  // (b) trackedRoots 아래 어느 노드에도 속하지 않은 고아 파일
  const trackedRoots = compiled.meta.trackedRoots;
  const orphanFiles = repoFiles.filter((file) => {
    const inTrackedRoot = trackedRoots.some(
      (root) => file === root || file.startsWith(`${root}/`)
    );
    return inTrackedRoot && !coveredFiles.has(file);
  });

  if (orphanFiles.length > 0) {
    errors.push({
      rule: "ORPHAN_TRACKED_FILES",
      message: `trackedRoots 아래 어느 노드에도 속하지 않은 고아 파일이 ${orphanFiles.length}개 존재합니다: ${orphanFiles.join(", ")}`,
      detail: orphanFiles,
    });
  }

  // Git 상태 확인 및 (d) meta.basis.rev가 현재 HEAD의 조상인지 검증
  const headRes = tryGit(repoRoot, ["rev-parse", "HEAD"]);
  const shallowRes = tryGit(repoRoot, ["rev-parse", "--is-shallow-repository"]);
  const isShallow = shallowRes.ok && shallowRes.stdout === "true";
  const metaRev = compiled.meta.basis.rev;

  let basisAncestor = {
    rev: metaRev,
    head: headRes.ok ? headRes.stdout : null,
    isShallow,
    shallowUnverified: false,
    isAncestor: /** @type {boolean | null} */ (null),
    ok: true,
  };

  if (headRes.ok) {
    if (!isValidBasisRev(metaRev)) {
      basisAncestor = {
        rev: metaRev,
        head: headRes.stdout,
        isShallow,
        shallowUnverified: false,
        isAncestor: false,
        ok: false,
      };
      errors.push({
        rule: "META_BASIS_INVALID_REV",
        message: `meta.basis.rev 형식이 안전하지 않습니다(${describeSafeValue(metaRev)}).`,
      });
    } else {
      const catMeta = tryGit(repoRoot, ["cat-file", "-e", `${metaRev}^{commit}`]);
      if (!catMeta.ok) {
        if (isShallow && COMMIT_SHA_RE.test(metaRev)) {
          // GitHub Actions 기본 shallow checkout(fetch-depth: 1)에서는 부모 커밋 오브젝트가 로컬에 없을 수 있음
          basisAncestor = {
            rev: metaRev,
            head: headRes.stdout,
            isShallow: true,
            shallowUnverified: true,
            isAncestor: null,
            ok: true,
          };
        } else {
          basisAncestor = {
            rev: metaRev,
            head: headRes.stdout,
            isShallow,
            shallowUnverified: false,
            isAncestor: false,
            ok: false,
          };
          errors.push({
            rule: "META_BASIS_NOT_ANCESTOR",
            message: `meta.basis.rev 커밋을 저장소에서 찾을 수 없습니다(${describeSafeValue(metaRev)}).`,
          });
        }
      } else {
        const ancRes = tryGit(repoRoot, ["merge-base", "--is-ancestor", metaRev, "HEAD"]);
        if (!ancRes.ok) {
          basisAncestor = {
            rev: metaRev,
            head: headRes.stdout,
            isShallow,
            shallowUnverified: false,
            isAncestor: false,
            ok: false,
          };
          errors.push({
            rule: "META_BASIS_NOT_ANCESTOR",
            message: `meta.basis.rev가 현재 HEAD('${headRes.stdout.slice(0, 7)}')의 조상이 아닙니다.`,
          });
        } else {
          basisAncestor = {
            rev: metaRev,
            head: headRes.stdout,
            isShallow,
            shallowUnverified: false,
            isAncestor: true,
            ok: true,
          };
        }
      }
    }
  }

  // (c) 노드 basis.rev 이후 해당 paths를 변경한 커밋 수 집계
  /** @type {Map<string, Array<{ sha: string, files: string[] }>>} */
  const commitsByRevCache = new Map();

  /**
   * @param {string} rev
   * @returns {Array<{ sha: string, files: string[] }> | null}
   */
  const getCommitsSince = (rev) => {
    if (commitsByRevCache.has(rev)) return commitsByRevCache.get(rev) ?? null;
    if (!headRes.ok || !isValidBasisRev(rev)) return null;
    const cat = tryGit(repoRoot, ["cat-file", "-e", `${rev}^{commit}`]);
    if (!cat.ok) {
      commitsByRevCache.set(rev, []);
      return null;
    }
    const anc = tryGit(repoRoot, ["merge-base", "--is-ancestor", rev, "HEAD"]);
    if (!anc.ok) {
      commitsByRevCache.set(rev, []);
      return null;
    }
    const logRes = tryGit(repoRoot, [
      "log",
      "--name-only",
      "--format=__ATLAS_COMMIT__:%H",
      `${rev}..HEAD`,
      "--",
    ]);
    if (!logRes.ok || !logRes.stdout) {
      commitsByRevCache.set(rev, []);
      return [];
    }
    /** @type {Array<{ sha: string, files: string[] }>} */
    const parsed = [];
    /** @type {{ sha: string, files: string[] } | null} */
    let current = null;
    for (const line of logRes.stdout.split(/\r?\n/)) {
      if (!line) continue;
      if (line.startsWith("__ATLAS_COMMIT__:")) {
        current = { sha: line.slice("__ATLAS_COMMIT__:".length), files: [] };
        parsed.push(current);
      } else if (current) {
        current.files.push(line);
      }
    }
    commitsByRevCache.set(rev, parsed);
    return parsed;
  };

  /** @type {Array<{ nodeId: string, basisRev: string, commitsSinceBasis: number, unrecordedCommits: number, latestCommit: string | null }>} */
  const driftedNodes = [];
  /** @type {Record<string, number>} */
  const nodeCommitCounts = {};

  for (const node of compiled.nodes) {
    const rev = node.basis?.rev || metaRev;
    const commits = getCommitsSince(rev);
    if (!commits) {
      nodeCommitCounts[node.id] = 0;
      continue;
    }
    const touching = commits.filter((c) =>
      c.files.some((f) => matchesAnyPathPattern(f, node.paths))
    );
    const unrecorded = touching.filter(
      (c) =>
        !atlasRelDir ||
        atlasRelDir === ".." ||
        atlasRelDir.startsWith("../") ||
        !c.files.some((f) => f === atlasRelDir || f.startsWith(`${atlasRelDir}/`))
    );
    nodeCommitCounts[node.id] = touching.length;

    if (touching.length > 0) {
      driftedNodes.push({
        nodeId: node.id,
        basisRev: rev,
        commitsSinceBasis: touching.length,
        unrecordedCommits: unrecorded.length,
        latestCommit: touching[0].sha,
      });
      if (unrecorded.length > 0) {
        warnings.push({
          rule: "NODE_COMMITS_SINCE_BASIS",
          message: `노드 '${node.id}' 경로에 basis.rev 이후 아틀라스 미동반 커밋 ${unrecorded.length}건이 있습니다.`,
          detail: { nodeId: node.id, commitsSinceBasis: touching.length, unrecordedCommits: unrecorded.length },
        });
      }
    }
  }

  return {
    ok: errors.length === 0,
    dir: path.resolve(atlasDir),
    repoRoot,
    projectId: compiled.meta.project.id,
    basisAncestor,
    emptyPathNodes,
    orphanFiles,
    driftedNodes,
    nodeCommitCounts,
    errors,
    warnings,
    summary: {
      totalNodes: compiled.nodes.length,
      trackedFileCount: repoFiles.filter((f) =>
        trackedRoots.some((r) => f === r || f.startsWith(`${r}/`))
      ).length,
      emptyPathNodeCount: emptyPathNodes.length,
      orphanFileCount: orphanFiles.length,
      driftedNodeCount: driftedNodes.length,
      errorCount: errors.length,
      warningCount: warnings.length,
    },
  };
}

/**
 * KST(`Asia/Seoul`) 기준 오늘 날짜(`YYYY-MM-DD`)를 반환한다.
 * @param {Date} [now]
 * @returns {string}
 */
function getTodayKstDate(now = new Date()) {
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  return kst.toISOString().slice(0, 10);
}

/**
 * PR 단위 신규 이벤트를 append-only로 `.project-atlas/events/<YYYY-MM>/<pr>-<slug>.json`에 기록한다.
 *
 * @param {string} atlasDir
 * @param {{
 *   pr: number | string,
 *   slug: string,
 *   affectedNodes: string[],
 *   oneLine: string,
 *   why: string,
 *   impact?: string,
 *   before?: string,
 *   after?: string,
 *   milestoneId?: string,
 *   type?: string,
 *   status?: "done" | "in_progress" | "planned",
 *   date?: string,
 *   decisionRefs?: string[],
 *   commitSha?: string | null,
 * }} input
 */
export function addAtlasEvent(atlasDir, input) {
  const resolvedAtlasDir = path.resolve(atlasDir);
  const compiled = compileAtlas(resolvedAtlasDir);
  const rawPr = typeof input.pr === "number" ? String(input.pr) : String(input.pr ?? "").trim();
  /** @type {number | "pending"} */
  let prValue;
  if (rawPr === "pending") {
    prValue = "pending";
  } else if (/^[1-9]\d*$/.test(rawPr)) {
    prValue = Number(rawPr);
  } else {
    throw new Error(
      `유효하지 않은 --pr 값입니다(${describeSafeValue(input.pr)}): 양의 정수 또는 'pending'이어야 합니다.`
    );
  }

  const slug = String(input.slug ?? "").trim();
  if (!SLUG_RE.test(slug)) {
    throw new Error(
      `유효하지 않은 --slug 값입니다(${describeSafeValue(input.slug)}): [a-z0-9][a-z0-9-]{0,60} 형식이어야 합니다.`
    );
  }

  const affectedNodes = [...new Set((input.affectedNodes ?? []).map((s) => s.trim()).filter(Boolean))];
  if (affectedNodes.length === 0) {
    throw new Error("--node <id>가 최소 1개 이상 필요합니다.");
  }
  const existingNodeIds = new Set(compiled.nodes.map((n) => n.id));
  for (const nid of affectedNodes) {
    if (!existingNodeIds.has(nid)) {
      throw new Error(`존재하지 않는 노드 ID입니다(${describeSafeValue(nid)}).`);
    }
  }

  const latestMilestone = compiled.meta.milestones[compiled.meta.milestones.length - 1];
  const milestoneId = input.milestoneId?.trim() || latestMilestone.id;
  if (!compiled.meta.milestones.some((m) => m.id === milestoneId)) {
    throw new Error(`존재하지 않는 마일스톤 ID입니다(${describeSafeValue(milestoneId)}).`);
  }

  const date = input.date?.trim() || getTodayKstDate();
  if (!isValidIsoDate(date)) {
    throw new Error(
      `유효하지 않은 날짜 형식입니다(${describeSafeValue(input.date)}): 실존하는 YYYY-MM-DD 형식이어야 합니다.`
    );
  }
  const ym = date.slice(0, 7);
  if (!EVENT_MONTH_RE.test(ym)) {
    throw new Error(
      `유효하지 않은 날짜 형식입니다(${describeSafeValue(input.date)}): YYYY-MM-DD 형식이어야 합니다.`
    );
  }

  const status = input.status ?? (prValue === "pending" ? "in_progress" : "done");
  if (!EVENT_STATUSES.includes(status)) {
    throw new Error(`유효하지 않은 이벤트 status입니다(${describeSafeValue(status)}).`);
  }

  const commitSha =
    input.commitSha === null || input.commitSha === undefined || input.commitSha === ""
      ? null
      : String(input.commitSha).trim();
  if (commitSha !== null && !COMMIT_SHA_RE.test(commitSha)) {
    throw new Error(
      `유효하지 않은 --commit SHA 형식입니다(${describeSafeValue(input.commitSha)}): 소문자 16진수 7~40자여야 합니다.`
    );
  }

  const decisionRefs = [
    ...new Set((input.decisionRefs ?? []).map((s) => s.trim()).filter(Boolean)),
  ].sort(compareAscii);
  const existingDecisionIds = new Set(compiled.decisions.map((d) => d.id));
  /** @type {Array<{ file: string, jsonPath: string, rule: string, message: string }>} */
  const preErrors = [];

  const prPrefix = prValue === "pending" ? "pending" : String(prValue);
  const eventId = `evt-${prPrefix}-${slug}`.slice(0, 80).replace(/-+$/, "");
  const relFile = `events/${ym}/${prPrefix}-${slug}.json`;
  const eventsDir = path.join(resolvedAtlasDir, "events");
  const monthDir = path.join(eventsDir, ym);
  const absFile = path.join(resolvedAtlasDir, relFile);

  if (existsSync(eventsDir) && (lstatSync(eventsDir).isSymbolicLink() || !lstatSync(eventsDir).isDirectory())) {
    throw new Error("events 경로는 심볼릭 링크가 아닌 디렉터리여야 합니다.");
  }
  if (existsSync(monthDir) && (lstatSync(monthDir).isSymbolicLink() || !lstatSync(monthDir).isDirectory())) {
    throw new Error(`이벤트 월 디렉터리(events/${ym})는 심볼릭 링크가 아닌 일반 디렉터리여야 합니다.`);
  }
  if (existsSync(absFile)) {
    throw new Error(`이벤트 파일이 이미 존재합니다(append-only 덮어쓰기 금지): ${relFile}`);
  }
  if (!ID_RE.test(eventId)) {
    preErrors.push({
      file: relFile,
      jsonPath: "$.id",
      rule: "SCHEMA_INVALID_ID",
      message: `${relFile}: 생성된 이벤트 id가 [a-z0-9-]{1,80} 형식에 맞지 않습니다.`,
    });
  } else if (compiled.events.some((ev) => ev.id === eventId)) {
    preErrors.push({
      file: relFile,
      jsonPath: "$.id",
      rule: "DUPLICATE_ID",
      message: `${relFile}: 중복된 이벤트 ID입니다: ${eventId}`,
    });
  }

  for (let di = 0; di < decisionRefs.length; di += 1) {
    if (!existingDecisionIds.has(decisionRefs[di])) {
      preErrors.push({
        file: relFile,
        jsonPath: `$.decisionRefs[${di}]`,
        rule: "DANGLING_DECISION_REF",
        message: `${relFile}: 존재하지 않는 의사결정(${describeSafeValue(decisionRefs[di])})을 참조합니다.`,
      });
    }
  }

  const eventType = input.type?.trim() || "feature";
  const eventRecord = {
    id: eventId,
    pr: prValue,
    commitSha,
    date,
    milestoneId,
    type: eventType,
    status,
    affectedNodes: affectedNodes.sort(compareAscii),
    decisionRefs,
    easy: {
      oneLine: String(input.oneLine ?? "").trim(),
      why: String(input.why ?? "").trim(),
      impact:
        String(input.impact ?? "").trim() ||
        "관련 구성 요소의 동작 및 아틀라스 진화 이력에 반영됩니다.",
    },
    before: String(input.before ?? "").trim(),
    after: String(input.after ?? "").trim(),
  };

  // 쓰기 전 P0 보안 검증 및 스키마·easy 바이트 검증을 완전히 수행한다.
  preErrors.push(...scanSecurityViolations(eventRecord, relFile, "$"));
  validateEasyBlock(eventRecord.easy, relFile, "$.easy", preErrors);
  if (preErrors.length > 0) {
    const err = new Error(`이벤트 생성 거부: ${preErrors[0].message}`);
    /** @type {any} */ (err).errors = preErrors;
    throw err;
  }

  mkdirSync(path.dirname(absFile), { recursive: true });
  writeFileSync(absFile, `${JSON.stringify(eventRecord, null, 2)}\n`, "utf8");

  return {
    ok: true,
    file: relFile,
    absPath: absFile,
    event: eventRecord,
  };
}

/**
 * `events/` 내 `commitSha === null`이고 숫자 `pr`을 가진 이벤트를
 * `git log -F --grep "(#<pr>)"`로 조회해 머지 커밋 SHA를 소급 채운다.
 *
 * @param {string} atlasDir
 * @param {{ repoRoot?: string, write?: boolean }} [options]
 */
export function backfillAtlasEvents(atlasDir, options = {}) {
  const resolvedDir = path.resolve(atlasDir);
  const repoRoot = path.resolve(options.repoRoot ?? ".");
  const write = Boolean(options.write);

  // 스키마·보안 유효성 선행 확인
  const validated = loadAndValidateAtlas(resolvedDir);
  if (!validated.ok) {
    const err = new Error(`아틀라스 검증 실패: ${validated.errors[0]?.message}`);
    /** @type {any} */ (err).errors = validated.errors;
    throw err;
  }

  const eventsDir = path.join(resolvedDir, "events");
  /** @type {Array<{ file: string, eventId: string, pr: number, commitSha: string }>} */
  const updated = [];
  /** @type {Array<{ file: string, eventId: string, pr: number }>} */
  const unmatched = [];

  if (!existsSync(eventsDir)) {
    return { ok: true, wrote: false, matchedCount: 0, updated, unmatched };
  }

  const months = readdirSync(eventsDir).sort(compareAscii);
  for (const month of months) {
    const monthAbs = path.join(eventsDir, month);
    if (!lstatSync(monthAbs).isDirectory()) continue;
    const files = readdirSync(monthAbs)
      .filter((f) => f.endsWith(".json"))
      .sort(compareAscii);

    for (const file of files) {
      const absPath = path.join(monthAbs, file);
      const relLabel = `events/${month}/${file}`;
      const ev = JSON.parse(readFileSync(absPath, "utf8"));
      if (
        ev.commitSha !== null ||
        typeof ev.pr !== "number" ||
        !Number.isInteger(ev.pr) ||
        ev.pr <= 0
      ) {
        continue;
      }

      const logRes = tryGit(repoRoot, [
        "log",
        "--fixed-strings",
        `--grep=(#${ev.pr})`,
        "--format=%H%x09%s",
      ]);
      let sha = "";
      if (logRes.ok && logRes.stdout) {
        const candidates = logRes.stdout
          .split(/\r?\n/)
          .map((line) => {
            const tabIdx = line.indexOf("\t");
            return tabIdx === -1
              ? { hash: line.trim(), subject: "" }
              : { hash: line.slice(0, tabIdx).trim(), subject: line.slice(tabIdx + 1) };
          })
          .filter((c) => COMMIT_SHA_RE.test(c.hash));
        const nonRevert = candidates.find((c) => !/^Revert\s+"/i.test(c.subject));
        sha = (nonRevert ?? candidates[0])?.hash ?? "";
      }
      if (!sha) {
        unmatched.push({ file: relLabel, eventId: ev.id, pr: ev.pr });
        continue;
      }

      updated.push({
        file: relLabel,
        eventId: ev.id,
        pr: ev.pr,
        commitSha: sha,
      });

      if (write) {
        const nextObj = { ...ev, commitSha: sha };
        writeFileSync(absPath, `${JSON.stringify(nextObj, null, 2)}\n`, "utf8");
      }
    }
  }

  return {
    ok: true,
    wrote: write && updated.length > 0,
    matchedCount: updated.length,
    updated,
    unmatched,
  };
}

/**
 * UTF-8 바이트 상한에 맞춰 문자열을 안전하게 절단한다.
 * @param {string} text
 * @param {number} maxBytes
 * @returns {string}
 */
function clampUtf8Bytes(text, maxBytes) {
  const clean = text.trim();
  if (Buffer.byteLength(clean, "utf8") <= maxBytes) return clean;
  let out = "";
  for (const ch of clean) {
    if (Buffer.byteLength(`${out}${ch}…`, "utf8") > maxBytes) break;
    out += ch;
  }
  return `${out}…`;
}

/**
 * ID 문자열을 `[a-z0-9-]{1,80}` 규칙으로 정규화한다.
 * @param {string} raw
 * @param {string} fallback
 * @returns {string}
 */
function sanitizeAtlasId(raw, fallback) {
  const cleaned = String(raw ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/, "");
  return cleaned && ID_RE.test(cleaned) ? cleaned : fallback;
}

/**
 * 기존 `gon-project-map` v1(`schema_version: 1`) JSON 파일을 v2 분할 아틀라스 디렉터리로 변환한다.
 * 디스크 대상 디렉터리에 쓰기 전에 임시 디렉터리에서 전체 v2 검증을 완료하고, 비어 있지 않은 기존 대상 디렉터리는 `--force` 없이 보호한다.
 *
 * @param {string} inputJsonPath
 * @param {string} outDir
 * @param {{ force?: boolean }} [options]
 */
export function importV1Atlas(inputJsonPath, outDir, options = {}) {
  const resolvedIn = path.resolve(inputJsonPath);
  const resolvedOut = path.resolve(outDir);
  const force = Boolean(options.force);

  if (!existsSync(resolvedIn) || lstatSync(resolvedIn).isSymbolicLink()) {
    throw new Error(`유효한 v1 입력 JSON 파일을 찾을 수 없습니다: ${resolvedIn}`);
  }

  if (existsSync(resolvedOut)) {
    const outStat = lstatSync(resolvedOut);
    if (outStat.isSymbolicLink() || !outStat.isDirectory()) {
      throw new Error("출력 경로는 심볼릭 링크가 아닌 일반 디렉터리여야 합니다.");
    }
    if (!force && readdirSync(resolvedOut).length > 0) {
      throw new Error(
        "출력 디렉터리가 비어 있지 않습니다(기존 아틀라스 덮어쓰기 보호). 덮어쓰려면 --force 옵션을 지정하세요."
      );
    }
  }

  let v1;
  try {
    v1 = JSON.parse(readFileSync(resolvedIn, "utf8"));
  } catch (err) {
    throw new Error(`v1 입력 JSON 파싱 실패: ${formatSafeJsonParseError(err)}`);
  }
  if (!v1 || typeof v1 !== "object" || v1.schema_version !== 1) {
    throw new Error(
      `지원되지 않는 v1 입력입니다: schema_version === 1 이어야 합니다(현재=${describeSafeValue(v1?.schema_version)}).`
    );
  }
  if (!v1.project || typeof v1.project !== "object") {
    throw new Error("v1 JSON에 project 객체가 누락되었습니다.");
  }
  if (!Array.isArray(v1.nodes) || v1.nodes.length === 0) {
    throw new Error("v1 JSON에 최소 1개 이상의 nodes 배열이 필요합니다.");
  }

  const secViolations = scanSecurityViolations(v1, path.basename(resolvedIn), "$");
  if (secViolations.length > 0) {
    const err = new Error(`v1 입력 데이터 보안 검증 실패: ${secViolations[0].message}`);
    /** @type {any} */ (err).errors = secViolations;
    throw err;
  }

  const rawBasisText = typeof v1.project.basis === "string" ? v1.project.basis : "";
  const shaMatch =
    rawBasisText.match(/(?:\b(?:commit|sha|rev)\s*[:=#]?\s*)([0-9a-f]{7,40})\b/i) ??
    rawBasisText.match(/\b((?=[0-9a-f]{7,40}\b)(?=.*[a-f])[0-9a-f]{7,40})\b/i);
  const dateMatch = rawBasisText.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  const matchedDate = dateMatch && isValidIsoDate(dateMatch[1]) ? dateMatch[1] : "2026-01-01";
  const basis = {
    rev: shaMatch ? shaMatch[1].toLowerCase() : "v1-import",
    checkedAt: matchedDate,
  };

  const projectId = sanitizeAtlasId(v1.project.id, "imported-project");
  const ym = basis.checkedAt.slice(0, 7);

  /** @type {any[]} */
  const milestones = [];
  /** @type {any[]} */
  const v2Nodes = [];
  /** @type {any[]} */
  const v2Decisions = [];
  /** @type {Array<{ slug: string, record: any }>} */
  const v2Events = [];
  /** @type {any[]} */
  const roadmapItems = [];

  /** @type {string[]} */
  const nodeIds = v1.nodes.map((n, idx) => sanitizeAtlasId(n.id, `step-${idx + 1}`));

  for (let i = 0; i < v1.nodes.length; i += 1) {
    const vn = v1.nodes[i];
    const nid = nodeIds[i];
    const msId = sanitizeAtlasId(`m${i + 1}-${nid}`, `m${i + 1}`);
    const title = String(vn.title ?? `단계 ${i + 1}`).trim() || `단계 ${i + 1}`;
    const oneLine = clampUtf8Bytes(String(vn.short || title), 170);
    const why = clampUtf8Bytes(String(vn.summary || vn.quote || title), 210);
    const impact = clampUtf8Bytes(String(vn.after || vn.state || "v1 지도에서 이관됨"), 170);

    milestones.push({
      id: msId,
      order: i + 1,
      title,
      date: basis.checkedAt,
      easy: { oneLine, why, impact },
      prRefs: [],
    });

    const stateStr = String(vn.state ?? "");
    const verification = /미검증|예시|unverified/i.test(stateStr)
      ? "unverified"
      : /제안|proposed/i.test(stateStr)
        ? "proposed"
        : "observed";
    const status = /예정|미착수|planned/i.test(stateStr)
      ? "planned"
      : /폐기|deprecated/i.test(stateStr)
        ? "deprecated"
        : "active";

    /** @type {any[]} */
    const evidence = [];
    if (Array.isArray(vn.points)) {
      for (const pt of vn.points) {
        if (typeof pt === "string" && pt.trim()) {
          evidence.push({ type: "doc", ref: "v1-points", note: pt.trim() });
        }
      }
    }
    if (Array.isArray(vn.sources)) {
      for (const src of vn.sources) {
        if (Array.isArray(src) && typeof src[1] === "string" && /^https?:\/\//i.test(src[1])) {
          evidence.push({
            type: "doc",
            ref: src[1].split("?")[0],
            note: `${String(src[0] ?? "")}: ${String(src[2] ?? "")}`.trim(),
          });
        }
      }
    }

    const nextId = i + 1 < nodeIds.length ? nodeIds[i + 1] : null;
    v2Nodes.push({
      id: nid,
      title,
      kind: "flow",
      group: "workflow",
      layer: i === 0 ? "entry" : "core",
      paths: [],
      status,
      riskClass: "medium",
      hardGate: false,
      introducedIn: msId,
      updatedIn: [],
      deprecatedIn: status === "deprecated" ? msId : null,
      easy: { oneLine, why, impact },
      detail: {
        summary: String(vn.summary || title).trim() || title,
        evidence,
      },
      basis,
      verification,
      edges: nextId ? [{ to: nextId, type: "triggers", label: "다음 단계" }] : [],
    });

    if (typeof vn.decision === "string" && vn.decision.trim()) {
      const decId = sanitizeAtlasId(`dec-${nid}`, `dec-${i + 1}`);
      v2Decisions.push({
        id: decId,
        title: `${title} 결정`,
        date: basis.checkedAt,
        milestoneId: msId,
        status: "accepted",
        supersededBy: null,
        affectedNodes: [nid],
        easy: {
          oneLine: clampUtf8Bytes(vn.decision, 180),
          why,
          impact,
        },
        alternatives: Array.isArray(vn.limits)
          ? vn.limits.filter((x) => typeof x === "string" && x.trim())
          : [],
        tradeoffs: Array.isArray(vn.cost)
          ? vn.cost.filter((x) => typeof x === "string" && x.trim())
          : [],
        gate: "IMPORTED_V1",
        ledgerRef: null,
        evidence,
      });
    }

    if (
      (typeof vn.before === "string" && vn.before.trim()) ||
      (typeof vn.after === "string" && vn.after.trim())
    ) {
      const slug = sanitizeAtlasId(nid, `step-${i + 1}`).slice(0, 60);
      v2Events.push({
        slug,
        record: {
          id: sanitizeAtlasId(`evt-pending-${slug}`, `evt-${i + 1}`),
          pr: "pending",
          commitSha: null,
          date: basis.checkedAt,
          milestoneId: msId,
          type: "migration",
          status: status === "planned" ? "planned" : "done",
          affectedNodes: [nid],
          decisionRefs: [],
          easy: { oneLine, why, impact },
          before: String(vn.before ?? "").trim(),
          after: String(vn.after ?? "").trim(),
        },
      });
    }

    if (status === "planned") {
      roadmapItems.push({
        id: sanitizeAtlasId(`rm-${nid}`, `rm-${i + 1}`),
        title,
        status: "planned",
        priority: "P2",
        affectedNodes: [nid],
        easy: { oneLine, why, impact },
        nextStep: "v1 이관 항목의 실제 코드 경로와 검증 근거를 연결합니다.",
      });
    }
  }

  const meta = {
    schema_version: ATLAS_SCHEMA_VERSION,
    project: {
      id: projectId,
      title: String(v1.project.title ?? projectId).trim() || projectId,
      description:
        String(v1.project.description ?? v1.project.title ?? projectId).trim() || projectId,
      visibility: "PUBLIC",
      domainProfile: "imported-v1",
    },
    domainKinds: [],
    milestones,
    trackedRoots: [],
    basis,
  };

  /**
   * @param {string} targetDir
   */
  const writeAtlasFiles = (targetDir) => {
    mkdirSync(path.join(targetDir, "nodes"), { recursive: true });
    mkdirSync(path.join(targetDir, "decisions"), { recursive: true });
    mkdirSync(path.join(targetDir, "events", ym), { recursive: true });

    writeFileSync(path.join(targetDir, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    writeFileSync(
      path.join(targetDir, "nodes/workflow.json"),
      `${JSON.stringify({ group: "workflow", nodes: v2Nodes }, null, 2)}\n`,
      "utf8"
    );
    for (const dec of v2Decisions) {
      writeFileSync(
        path.join(targetDir, "decisions", `${dec.id}.json`),
        `${JSON.stringify(dec, null, 2)}\n`,
        "utf8"
      );
    }
    for (const ev of v2Events) {
      writeFileSync(
        path.join(targetDir, "events", ym, `pending-${ev.slug}.json`),
        `${JSON.stringify(ev.record, null, 2)}\n`,
        "utf8"
      );
    }
    writeFileSync(
      path.join(targetDir, "roadmap.json"),
      `${JSON.stringify({ items: roadmapItems }, null, 2)}\n`,
      "utf8"
    );
  };

  // 대상 디렉터리에 쓰기 전에 임시 스테이징 디렉터리에서 전체 v2 검증을 선행한다.
  const stageDir = mkdtempSync(path.join(os.tmpdir(), "gon-atlas-v1-stage-"));
  /** @type {ReturnType<typeof validateAtlas>} */
  let check;
  try {
    writeAtlasFiles(stageDir);
    check = validateAtlas(stageDir);
    if (!check.ok) {
      const err = new Error(`v1 변환 결과 검증 실패: ${check.errors[0]?.message}`);
      /** @type {any} */ (err).errors = check.errors;
      throw err;
    }
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
  }

  writeAtlasFiles(resolvedOut);

  return {
    ok: true,
    input: resolvedIn,
    outDir: resolvedOut,
    projectId,
    counts: check.counts,
  };
}
