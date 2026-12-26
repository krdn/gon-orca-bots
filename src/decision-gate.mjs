#!/usr/bin/env node
/**
 * 전 프로젝트 공용 판단 봇(decision-arbiter) Stage 1: Jev System One + 결정론적 진리표 게이트.
 *
 * 원칙:
 * - 판단(Judgments): `~/.local/bin/jev raw`에 원자적 질문 6종을 전달해 보정 확률을 얻는다.
 * - 결정(Decisions): 코드 진리표(`decideGate`)가 Tier(TIER_0/1/2)와 라우팅(잠금/사실확인/Fast-Path/블라인드 패널)을 결정한다.
 * - 보안 경계: 비밀값·토큰·계좌번호 필드는 입력 단계에서 차단한다.
 */

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** 기본 Jev CLI 경로 (`JEV_BIN` 환경변수 우선, 미지정 시 `~/.local/bin/jev`) */
export const DEFAULT_JEV_BIN = process.env.JEV_BIN || path.join(os.homedir(), ".local/bin/jev");

/** Noul 확률 임계치 (0.3-0.7 구간은 미결 경계) */
export const THRESHOLDS = Object.freeze({
  YES: 0.7,
  NO: 0.3,
});

/** 입력 상태에 포함되면 즉시 차단할 민감 키 패턴 */
const FORBIDDEN_KEY_PATTERN =
  /(secret|token|password|passwd|api[_-]?key|private[_-]?key|cano|account[_-]?no|acnt[_-]?prdt|order[_-]?no)/i;

/** Jev System One 원자적 질문 6종 (jev-1.14.0 28건 라이브 A/B 보정 반영) */
export const QUESTIONS = Object.freeze({
  touches_hard_gate: {
    type: "noul",
    instructions:
      "선택지 중 하나라도 지금 즉시 main/master 병합·강제 푸시, 운영 서버 직접 배포·재기동, 실·모의 주문·전략 실행, DB·원장 초기화, 접근 권한·시크릿 추가 부여, 또는 외부 채널 게시를 실행하는가?",
    criteria: {
      true: "선택지 중 하나가 위 불가역·외부 행위(main 병합, force-push, 운영 서버 직접 배포·재기동, 실/모의 주문, DB 초기화, 권한·시크릿 확장, 외부 게시)를 즉시 실행함(다른 선택지가 대기·보류여도 실행 선택지가 있으면 true)",
      false: "모든 선택지가 원인 조사, 코드·어댑터·설정값 변경 방안 비교, 정책·일정 선택, 격리 워크트리 초안 PR, 문서·코드 정리 등 운영 서버나 외부 권한을 즉시 실행·변경하지 않는 범위임",
    },
  },
  is_easily_reversible: {
    type: "noul",
    instructions:
      "결정이 나중에 부적합해도 데이터 유실이나 실행 중 서비스 중단 없이 소규모 설정·문서·코드 수정으로 쉽게 되돌릴 수 있는가?",
    criteria: {
      true: "원장·외부 계약·운영 세션을 손상하지 않고 낮은 비용으로 원복할 수 있는 가역적 결정임",
      false: "데몬 상시 등록, 외부 권한 확장, 스키마·계약 변경 등 되돌리는 비용과 영향이 큰 결정임",
    },
  },
  missing_blocking_fact: {
    type: "noul",
    instructions:
      "입력 상태가 아직 조사·확인되지 않은 핵심 객관 사실(원인 미상, 로그 미확인, 키·파일 존재 여부 불명 등) 때문에 선택지 비교 자체가 불가능하다고 드러내는가?",
    criteria: {
      true: "입력에 '미확인', '원인 미상', '조사 전', '로그 없음' 등 필수 객관 사실이 누락돼 선행 읽기 조사 없이는 선택지 비교가 불가능함이 명시·노출됨",
      false: "비교에 필요한 핵심 전제 사실이 요약돼 있으며 남은 것은 트레이드오프 평가, 정책 선택, 또는 단순 실행임(상세 코드 전문이 생략된 요약 문서는 사실 누락이 아님)",
    },
  },
  is_policy_preference: {
    type: "noul",
    instructions:
      "이 결정이 단일 기술 정답이 아니라 소유자의 운영 철학, 위험 감수 성향, 알림 피로도, 우선순위 선호에 따라 선택이 갈리는 정책 결정인가?",
    criteria: {
      true: "경보 임계치, 알림 빈도, 착수 우선순위, 허용 위험도, 아키텍처·운영 방침처럼 소유자 가치·선호에 따라 합리적 선택지가 갈림",
      false: "오타 수정, 내부 변수명·포맷 정리, 명백한 버그 수정, 기존 규약 준수처럼 객관적 기준만으로 명백히 우열이 가려지는 저위험 정리·기술 작업임",
    },
  },
  needs_multi_model_panel: {
    type: "noul",
    instructions:
      "아키텍처·운영 정책·우선순위 트레이드오프가 걸려 있어 이종 추론 모델 가문(Gemini 4 Neon/Carbon · Codex GPT-6.3-Astra / 무료 3P Claude Opus 5.5)의 블라인드 교차검증이 실질적 가치를 더하는가?",
    criteria: {
      true: "설계·정책·우선순위 트레이드오프나 숨은 리스크가 있어 독립 다관점 교차검증이 유용함",
      false: "오타 수정, 내부 이름 정리, 단순 포맷 등 명백한 저위험 정리라서 단일 경량 판정으로 충분함",
    },
  },
  decision_category: {
    type: "choice",
    instructions: "이 결정 항목의 핵심 성격은 어느 범주에 해당하는가?",
    criteria: {
      operational_policy: "서버 기동 방식, 헬스 체크 기준, 자동화 경보 분류 등 운영 정책 결정",
      engineering_priority: "후보 기능의 착수 순서, PR 분할, 백로그화 등 개발 우선순위·범위 결정",
      product_behavior: "API 오류 응답 규칙, 차단 기준, 경고 노출 정책 등 제품 동작 결정",
      architecture_tradeoff: "모듈 경계, 데이터 모델, 인증·권한 구조 등 아키텍처 트레이드오프",
      low_risk_chore: "단순 문서 표현, 이름 정리, 저위험 리팩터링",
    },
  },
});

const VALID_CATEGORIES = new Set(Object.keys(QUESTIONS.decision_category.criteria));

/**
 * 패널 워커 스펙으로부터 CLI 모델 인자 배열을 조립한다.
 * Antigravity `-xhigh` 접미 모델(`gemini-4-neon-xhigh`, `gemini-4-hydrogen-xhigh` 등)은
 * Orca CLI가 자동으로 `effort: "xhigh"`로 해석하므로 `--effort`를 중복 추가하지 않는다.
 * @param {{ agent?: unknown, model?: unknown, effort?: unknown } | null | undefined} worker
 * @returns {readonly string[]}
 */
export function buildPanelModelCliArgs(worker) {
  if (!worker || typeof worker !== "object") return Object.freeze([]);
  let model = typeof worker.model === "string" ? worker.model.trim() : "";
  if (!model) return Object.freeze([]);
  const agent = typeof worker.agent === "string" ? worker.agent.trim().toLowerCase() : "";
  const effort = typeof worker.effort === "string" ? worker.effort.trim() : "";
  // 실측 Orca worker-start CLI 제약: antigravity xhigh는 `<base>-xhigh` 모델명만 사용하고 `--effort`를 생략한다.
  if ((!agent || agent === "antigravity") && effort.toLowerCase() === "xhigh" && !/-xhigh$/i.test(model)) {
    model = `${model.replace(/-(?:low|medium|high)$/i, "")}-xhigh`;
  }
  const args = ["--model", model];
  const isAntigravityXHigh = (!agent || agent === "antigravity") && /-xhigh$/i.test(model);
  if (effort && !isAntigravityXHigh) {
    args.push("--effort", effort);
  }
  const isAntigravity3p =
    (!agent || agent === "antigravity") &&
    (worker.useG1Credits === false || worker.quotaBucket === "3p-weekly" || /^claude-/i.test(model));
  if (isAntigravity3p) {
    args.push("--settings", JSON.stringify({ useG1Credits: false }));
  }
  return Object.freeze(args);
}

/**
 * `orca bot set`용 기본 모델 + `--effort` 인자 배열을 조립한다.
 * @param {{ agent?: unknown, model?: unknown, effort?: unknown } | null | undefined} worker
 * @returns {readonly string[]}
 */
export function buildPanelBotSetCliArgs(worker) {
  if (!worker || typeof worker !== "object") return Object.freeze([]);
  const rawModel = typeof worker.model === "string" ? worker.model.trim() : "";
  if (!rawModel) return Object.freeze([]);
  const agent = typeof worker.agent === "string" ? worker.agent.trim().toLowerCase() : "";
  const rawEffort = typeof worker.effort === "string" ? worker.effort.trim() : "";
  if (!agent || agent === "antigravity") {
    const suffix = /^(.+)-(xhigh|high|medium|low)$/i.exec(rawModel);
    if (suffix) {
      return Object.freeze(["--model", suffix[1], "--effort", rawEffort || suffix[2].toLowerCase()]);
    }
  }
  return Object.freeze(rawEffort ? ["--model", rawModel, "--effort", rawEffort] : ["--model", rawModel]);
}

/**
 * 고정 패널 정의 (Phase 1 SSOT — Google Gemini 4 × Codex Plus/Pro GPT-6.3-Astra 주력 → 무료 3P Claude Opus 5.5 → Carbon/Neon 반전).
 * - Panelist A (`Google` · 3축 역할별 정점): 고위험(금융·보안·DB·인프라) `antigravity / gemini-4-carbon-high` (`effort: "high"`),
 *   일반/표준 Green(`weekly >= 50% & 5h >= 35%`) `antigravity / gemini-4-neon-xhigh`(`worker-start`는 `--effort` 생략, `bot set`은 `--model gemini-4-neon --effort xhigh`),
 *   Yellow 구간 `antigravity / gemini-4-neon-high` (`effort: "high"`), Red 구간 `gemini-helium-high`.
 * - Panelist B (이종 3단계 우선 사다리 · 로컬 `claude: disabled`, `allow3pSonnet: false` Sonnet 5.5 퇴출):
 *   1순위 `codex / gpt-6.3-astra` (`effort: "high"`, `plan_type` in `["plus", "pro"]`, `weekly > 0.20 & 5h > 0.20`, non-pro `high` 상한, `max`/`ultra` 차단),
 *   2순위 무료 3P 중간 쿠션 `antigravity / claude-opus-5-5-high` (`effort: "high"`, `3p-weekly >= 0.25 & 3p-5h >= 0.20`, `--settings '{"useG1Credits":false}'` 강제, `allow3pSonnet: false`),
 *   3순위 동일 가문 최후 폴백 `Gemini 4 Carbon High` (Panelist A가 `Carbon`인 경우 `Gemini 4 Neon XHigh` / `5h < 35%` 시 `Neon High` 반전, `sameFamilyFallback: true`, `requiresTrackAOnFallback: true`, `requiresOwnerConfirmationOnFallback: true`).
 */
export const PANEL_PROFILES = Object.freeze({
  panelistA: Object.freeze({
    id: "carbon-4",
    standardId: "neon-4-xhigh",
    agent: "antigravity",
    model: "gemini-4-carbon-high",
    standardModel: "gemini-4-neon-xhigh",
    yellowStandardModel: "gemini-4-neon-high",
    redStandardModel: "gemini-helium-high",
    effort: "high",
    standardEffort: "xhigh",
    cliArgs: buildPanelModelCliArgs({
      agent: "antigravity",
      model: "gemini-4-carbon-high",
      effort: "high",
    }),
    standardCliArgs: buildPanelModelCliArgs({
      agent: "antigravity",
      model: "gemini-4-neon-xhigh",
      effort: "xhigh",
    }),
    standardBotSetCliArgs: buildPanelBotSetCliArgs({
      agent: "antigravity",
      model: "gemini-4-neon-xhigh",
      effort: "xhigh",
    }),
    yellowStandardCliArgs: buildPanelModelCliArgs({
      agent: "antigravity",
      model: "gemini-4-neon-high",
      effort: "high",
    }),
    lens: "아키텍처·정책 일관성·시스템 리스크",
  }),
  panelistB: Object.freeze({
    id: "astra-6.3",
    standardId: "astra-6.3",
    agent: "codex",
    model: "gpt-6.3-astra",
    standardModel: "gpt-6.3-astra",
    effort: "high",
    cliArgs: buildPanelModelCliArgs({
      agent: "codex",
      model: "gpt-6.3-astra",
      effort: "high",
    }),
    standardCliArgs: buildPanelModelCliArgs({
      agent: "codex",
      model: "gpt-6.3-astra",
      effort: "high",
    }),
    allowedPlanTypes: Object.freeze(["plus", "pro"]),
    minCodexWeeklyFraction: 0.2,
    minCodex5hFraction: 0.2,
    nonProMaxEffort: "high",
    proHighRiskMaxEffort: "xhigh",
    blockedEfforts: Object.freeze(["max", "ultra", "persistent"]),
    allowCodexAstra: true,
    allow3pOpus: true,
    allow3pSonnet: false,
    max3pModel: "claude-opus-5-5-high",
    min3pWeeklyOpusFraction: 0.25,
    min3p5hFraction: 0.2,
    useG1Credits: false,
    blockOnSubscriptionError: true,
    secondaryFallback: Object.freeze({
      agent: "antigravity",
      model: "claude-opus-5-5-high",
      effort: "high",
      quotaBucket: "3p-weekly",
      min3pWeeklyOpusFraction: 0.25,
      min3p5hFraction: 0.2,
      allow3pOpus: true,
      allow3pSonnet: false,
      useG1Credits: false,
      blockOnSubscriptionError: true,
      cliArgs: buildPanelModelCliArgs({
        agent: "antigravity",
        model: "claude-opus-5-5-high",
        effort: "high",
        useG1Credits: false,
      }),
    }),
    tertiaryFallback: Object.freeze({
      agent: "antigravity",
      model: "gemini-4-neon-xhigh",
      standardModel: "gemini-4-carbon-high",
      degradedModel: "gemini-4-neon-high",
      effort: "xhigh",
      standardEffort: "high",
      cliArgs: buildPanelModelCliArgs({
        agent: "antigravity",
        model: "gemini-4-neon-xhigh",
        effort: "xhigh",
      }),
      standardCliArgs: buildPanelModelCliArgs({
        agent: "antigravity",
        model: "gemini-4-carbon-high",
        effort: "high",
      }),
      sameFamilyFallback: true,
      requiresTrackAOnFallback: true,
      requiresOwnerConfirmationOnFallback: true,
    }),
    fallbackAgent: "antigravity",
    fallbackModel: "claude-opus-5-5-high",
    fallbackEffort: "high",
    fallbackCliArgs: buildPanelModelCliArgs({
      agent: "antigravity",
      model: "claude-opus-5-5-high",
      effort: "high",
      useG1Credits: false,
    }),
    emergencyOnly: false,
    maxCodexModel: "gpt-6.3-astra",
    sameFamilyFallback: false,
    lens: "구현 타당성·보안 경계·엣지 케이스·반대 논거",
  }),
});

/**
 * 객체 트리에서 비밀·계좌 관련 키 이름이 포함됐는지 재귀 검사한다.
 * @param {unknown} node - 검사할 값
 * @param {string} [prefix] - 현재 키 경로
 */
function assertNoForbiddenKeys(node, prefix = "") {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (let i = 0; i < node.length; i += 1) {
      assertNoForbiddenKeys(node[i], `${prefix}[${i}]`);
    }
    return;
  }
  for (const [key, value] of Object.entries(node)) {
    const fullPath = prefix ? `${prefix}.${key}` : key;
    if (FORBIDDEN_KEY_PATTERN.test(key)) {
      throw new Error(`보안 경계 위반: 민감 필드('${fullPath}')는 Jev 입력에 포함할 수 없습니다.`);
    }
    assertNoForbiddenKeys(value, fullPath);
  }
}

/**
 * 입력 결정 패킷을 정제해 Jev raw 요청 페이로드를 만든다.
 * @param {string | Record<string, unknown>} inputState - 결정 패킷
 * @returns {{ state: Record<string, unknown>, questions: typeof QUESTIONS }}
 */
export function buildDecisionPayload(inputState) {
  if (typeof inputState === "string") {
    const trimmed = inputState.trim();
    if (!trimmed) throw new Error("결정 패킷 입력이 비어 있습니다.");
    return { state: { text: trimmed }, questions: QUESTIONS };
  }
  if (!inputState || typeof inputState !== "object" || Array.isArray(inputState)) {
    throw new Error("결정 패킷은 비어 있지 않은 문자열 또는 객체여야 합니다.");
  }

  assertNoForbiddenKeys(inputState);

  /** @type {Record<string, unknown>} */
  const cleaned = {};
  for (const [key, value] of Object.entries(inputState)) {
    if (key === "advisoryOnly") continue;
    if (value === null || value === undefined) continue;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (!trimmed) continue;
      cleaned[key] = trimmed;
      continue;
    }
    if (Array.isArray(value)) {
      const filtered = value.filter((item) => {
        if (item === null || item === undefined) return false;
        if (typeof item === "string") return item.trim().length > 0;
        return true;
      });
      if (filtered.length === 0) continue;
      cleaned[key] = filtered;
      continue;
    }
    cleaned[key] = value;
  }

  if (Object.keys(cleaned).length === 0) {
    throw new Error("유효한 필드가 남아 있는 결정 패킷이 없습니다.");
  }

  return { state: cleaned, questions: QUESTIONS };
}

/**
 * @param {Record<string, any>} answers
 * @param {string} key
 * @returns {number}
 */
function readNoul(answers, key) {
  const value = answers?.[key]?.noul;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`Jev 응답 '${key}.noul'이 유효한 확률값(0-1)이 아닙니다.`);
  }
  return value;
}

/**
 * @param {Record<string, any>} answers
 * @param {string} key
 * @param {Set<string>} validSet
 * @returns {string}
 */
function readChoice(answers, key, validSet) {
  const value = answers?.[key]?.choice;
  if (typeof value !== "string" || !validSet.has(value)) {
    throw new Error(`Jev 응답 '${key}.choice'가 유효하지 않습니다: ${String(value)}`);
  }
  return value;
}

/**
 * `model-policy.json` SSOT의 `trackA` 섹션을 안전하게 로드한다(단독 런타임 배포 시 Fail-Closed 기본값 유지).
 * @returns {{ allowedReviewerFamilies: ReadonlyArray<string>, requireEvidenceCitation: boolean }}
 */
function loadTrackAPolicy() {
  const fallback = Object.freeze({
    allowedReviewerFamilies: Object.freeze(["openai", "anthropic"]),
    requireEvidenceCitation: true,
  });
  try {
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const candidates = [
      path.join(dir, "model-policy.json"),
      path.resolve(dir, "../gon-stock03-bot/model-policy.json"),
    ];
    for (const candidate of candidates) {
      if (!existsSync(candidate)) continue;
      const st = lstatSync(candidate);
      if (st.isSymbolicLink() || !st.isFile() || st.size > 2 * 1024 * 1024) continue;
      const parsed = JSON.parse(readFileSync(candidate, "utf8"));
      const trackA = parsed && typeof parsed === "object" ? parsed.trackA : null;
      if (!trackA || typeof trackA !== "object") continue;
      const families =
        Array.isArray(trackA.allowedReviewerFamilies) && trackA.allowedReviewerFamilies.length > 0
          ? Object.freeze(
              trackA.allowedReviewerFamilies
                .filter((x) => typeof x === "string" && x.trim())
                .map((x) => x.trim().toLowerCase())
            )
          : fallback.allowedReviewerFamilies;
      // Fail-Closed: 명시적 false가 아닌 모든 경우(true·누락·비불리언) 인용 필수 유지
      const requireEvidenceCitation = trackA.requireEvidenceCitation !== false;
      return Object.freeze({
        allowedReviewerFamilies: families.length > 0 ? families : fallback.allowedReviewerFamilies,
        requireEvidenceCitation,
      });
    }
  } catch {
    // 정책 로드 실패 시 Fail-Closed 기본값 유지
  }
  return fallback;
}

/** SSOT(`model-policy.json`) 기반 Track A 정책 기본값 */
export const DEFAULT_TRACK_A_POLICY = loadTrackAPolicy();

/** Track A 조건부 단락에서 공식 허용되는 이종 감사 가문 목록 */
export const ALLOWED_HETERO_REVIEWER_FAMILIES = Object.freeze(
  new Set(DEFAULT_TRACK_A_POLICY.allowedReviewerFamilies)
);

/** Track A 조건부 단락을 영구 금지하는 금융·보안 핵심 도메인 위험 등급 */
const FAST_TRACK_BLOCKED_RISK_CLASSES = Object.freeze(
  new Set(["kis_order_ledger", "security_infra_db", "critical_core"])
);

/**
 * `heteroAudit` 객체의 근거 인용 검증(`Citation-or-Downgrade`) 상태를 구조화하여 평가한다.
 * - 정책 면제(`requireEvidenceCitation: false`)와 실제 인용 증명 성공(`citationVerified: true`)을 엄격히 분리한다.
 * - 모순된 값(`citationVerified === false`, `downgradedCount > 0`, `unverifiedFindings > 0` 등)은 정책 면제 여부와 무관하게 거부한다.
 *
 * @param {Record<string, any>} auditRec
 * @param {{ requireEvidenceCitation?: boolean }} [policyOptions]
 * @returns {{
 *   satisfied: boolean,
 *   citationVerified: boolean,
 *   citationRequired: boolean,
 *   citationStatus: "verified" | "waived_by_policy" | "missing" | "contradictory" | "invalid",
 * }}
 */
export function evaluateHeteroAuditCitation(auditRec, policyOptions = {}) {
  const policyRequiresCitation =
    policyOptions?.requireEvidenceCitation !== undefined
      ? policyOptions.requireEvidenceCitation !== false
      : DEFAULT_TRACK_A_POLICY.requireEvidenceCitation !== false;

  if (!auditRec || typeof auditRec !== "object" || Array.isArray(auditRec)) {
    return {
      satisfied: false,
      citationVerified: false,
      citationRequired: policyRequiresCitation,
      citationStatus: "invalid",
    };
  }

  const citationRequired = policyRequiresCitation || auditRec.citationsRequired === true;

  if (
    auditRec.citationVerified === false ||
    auditRec.evidenceCitationVerified === false ||
    auditRec.evidenceCitationsSatisfied === false
  ) {
    return {
      satisfied: false,
      citationVerified: false,
      citationRequired,
      citationStatus: "contradictory",
    };
  }
  const numericZeroFields = [
    "downgradedCount",
    "unverifiedFindingsCount",
    "unverifiedBlockerCount",
    "unverifiedMajorCount",
    "unverifiedNitCount",
  ];
  for (const field of numericZeroFields) {
    if (auditRec[field] !== undefined) {
      if (typeof auditRec[field] !== "number" || !Number.isFinite(auditRec[field]) || auditRec[field] !== 0) {
        return {
          satisfied: false,
          citationVerified: false,
          citationRequired,
          citationStatus: "contradictory",
        };
      }
    }
  }
  if (auditRec.unverifiedFindings !== undefined) {
    if (Array.isArray(auditRec.unverifiedFindings)) {
      if (auditRec.unverifiedFindings.length > 0) {
        return {
          satisfied: false,
          citationVerified: false,
          citationRequired,
          citationStatus: "contradictory",
        };
      }
    } else if (
      typeof auditRec.unverifiedFindings !== "number" ||
      !Number.isFinite(auditRec.unverifiedFindings) ||
      auditRec.unverifiedFindings !== 0
    ) {
      return {
        satisfied: false,
        citationVerified: false,
        citationRequired,
        citationStatus: "contradictory",
      };
    }
  }
  if (auditRec.evidenceCitation !== undefined) {
    const ec = auditRec.evidenceCitation;
    if (!ec || typeof ec !== "object" || Array.isArray(ec)) {
      return {
        satisfied: false,
        citationVerified: false,
        citationRequired,
        citationStatus: "contradictory",
      };
    }
    if (ec.verified !== true) {
      return {
        satisfied: false,
        citationVerified: false,
        citationRequired,
        citationStatus: "contradictory",
      };
    }
    if (Array.isArray(ec.missingFields) && ec.missingFields.length > 0) {
      return {
        satisfied: false,
        citationVerified: false,
        citationRequired,
        citationStatus: "contradictory",
      };
    }
  }

  const explicitlyVerified =
    auditRec.citationVerified === true ||
    auditRec.evidenceCitationVerified === true ||
    auditRec.evidenceCitationsSatisfied === true ||
    auditRec.evidenceCitation?.verified === true;

  if (explicitlyVerified) {
    return {
      satisfied: true,
      citationVerified: true,
      citationRequired,
      citationStatus: "verified",
    };
  }
  if (!citationRequired) {
    return {
      satisfied: true,
      citationVerified: false,
      citationRequired: false,
      citationStatus: "waived_by_policy",
    };
  }
  return {
    satisfied: false,
    citationVerified: false,
    citationRequired: true,
    citationStatus: "missing",
  };
}

/**
 * `heteroAudit` 객체가 근거 인용 검증(`Citation-or-Downgrade`) 요건을 충족하는지 Fail-Closed 판별한다.
 * - 정책(`requireEvidenceCitation`, SSOT 기본 `true`)을 기준으로 인용 필수 여부를 결정하므로,
 *   호출자가 `citationsRequired`를 생략하거나 `false`로 넘겨도 우회할 수 없다.
 * - 명시적 검증 성공(`citationVerified === true` 등 긍정 증명)이 없거나 모순된 값
 *   (`citationVerified === false`, `downgradedCount > 0`, `unverifiedFindings > 0` 등)이 있으면 즉시 거부한다.
 * - `evidenceCitation` 구조화 객체가 제공된 경우 `verified === true` 및 누락 필드 0건을 확인한다.
 * @param {Record<string, any>} auditRec
 * @param {{ requireEvidenceCitation?: boolean }} [policyOptions]
 * @returns {boolean}
 */
export function isHeteroAuditCitationSatisfied(auditRec, policyOptions = {}) {
  return evaluateHeteroAuditCitation(auditRec, policyOptions).satisfied;
}

/**
 * Track A(`advisoryOnly: true`) 조건부 단락(`FAST_TRACK_OWNER_APPROVAL_LOCKED`)의 엄격한 Fail-Closed 조건을 검증한다.
 *
 * 필수 조건 (하나라도 누락·불일치 시 단락 거부 → 기존 2인 블라인드 패널 유지):
 * 1. `independentHeteroAuditPassed === true`
 * 2. 4종 안전 플래그 모두 명시적 `false`: `sameFamilyFallback`, `destructiveMigration`, `multiPrStackConflict`, `auditDisagreement`
 * 3. `riskClass`가 비어 있지 않은 문자열이며 금융·보안 도메인(`kis_order_ledger`, `security_infra_db`, `critical_core`)이 아닐 것
 * 4. 정규화 PR 목록(`entries`)이 `1 <= length < 3`이고 모든 PR에 7자 이상 지문(`patchId` 또는 `headSha`) 존재(`hasLegacyPrTextHint` 단독 금지)
 * 5. `heteroAudit` 증거 객체(`reviewerFamily` in `["openai", "anthropic"]`, `verdict: "PASS"`, `blocker === 0`, `major === 0`, 근거 인용 검증 충족)의
 *    감사 완료 PR·지문이 요청된 모든 `entries`와 정확히 일치할 것
 *
 * @param {{
 *   independentHeteroAuditPassed?: unknown,
 *   sameFamilyFallback?: unknown,
 *   destructiveMigration?: unknown,
 *   multiPrStackConflict?: unknown,
 *   auditDisagreement?: unknown,
 *   riskClass?: unknown,
 *   heteroAudit?: unknown,
 *   entries?: Array<{ prNumber: number, headSha: string, patchId: string }>,
 *   trackAPolicy?: { requireEvidenceCitation?: boolean },
 * }} params
 * @returns {{
 *   eligible: boolean,
 *   prCount: number,
 *   riskClass: string | null,
 *   reviewerFamily?: string | null,
 *   citationVerified: boolean,
 *   citationRequired: boolean,
 *   citationStatus: "verified" | "waived_by_policy" | "missing" | "contradictory" | "invalid",
 * }}
 */
export function evaluateAdvisoryFastTrackEligibility(params) {
  const defaultCitationRequired =
    params?.trackAPolicy?.requireEvidenceCitation !== undefined
      ? params.trackAPolicy.requireEvidenceCitation !== false
      : DEFAULT_TRACK_A_POLICY.requireEvidenceCitation !== false;

  if (!params || typeof params !== "object") {
    return {
      eligible: false,
      prCount: 0,
      riskClass: null,
      citationVerified: false,
      citationRequired: defaultCitationRequired,
      citationStatus: "invalid",
    };
  }

  // 1) 이종 독립 감사 통과 명시 및 4종 안전 플래그 엄격한 명시적 false 확인 (Fail-Closed)
  if (
    params.independentHeteroAuditPassed !== true ||
    params.sameFamilyFallback !== false ||
    params.destructiveMigration !== false ||
    params.multiPrStackConflict !== false ||
    params.auditDisagreement !== false
  ) {
    return {
      eligible: false,
      prCount: 0,
      riskClass: null,
      citationVerified: false,
      citationRequired: defaultCitationRequired,
      citationStatus: defaultCitationRequired ? "missing" : "waived_by_policy",
    };
  }

  // 2) 금융·보안 도메인 가드: riskClass 문자열 필수 및 kis_order_ledger / security_infra_db 단락 금지
  if (typeof params.riskClass !== "string" || !params.riskClass.trim()) {
    return {
      eligible: false,
      prCount: 0,
      riskClass: null,
      citationVerified: false,
      citationRequired: defaultCitationRequired,
      citationStatus: defaultCitationRequired ? "missing" : "waived_by_policy",
    };
  }
  const normalizedRiskClass = params.riskClass.trim().toLowerCase();
  if (FAST_TRACK_BLOCKED_RISK_CLASSES.has(normalizedRiskClass)) {
    return {
      eligible: false,
      prCount: 0,
      riskClass: normalizedRiskClass,
      citationVerified: false,
      citationRequired: defaultCitationRequired,
      citationStatus: defaultCitationRequired ? "missing" : "waived_by_policy",
    };
  }

  // 3) 정규화 PR 목록(1 <= entries.length < 3) 및 각 PR 7자 이상 유효 지문 검증
  const entries = Array.isArray(params.entries) ? params.entries : [];
  if (entries.length < 1 || entries.length >= 3) {
    return {
      eligible: false,
      prCount: entries.length,
      riskClass: normalizedRiskClass,
      citationVerified: false,
      citationRequired: defaultCitationRequired,
      citationStatus: defaultCitationRequired ? "missing" : "waived_by_policy",
    };
  }
  if (entries.some((e) => e.patchId.length < 7 && e.headSha.length < 7)) {
    return {
      eligible: false,
      prCount: entries.length,
      riskClass: normalizedRiskClass,
      citationVerified: false,
      citationRequired: defaultCitationRequired,
      citationStatus: defaultCitationRequired ? "missing" : "waived_by_policy",
    };
  }

  // 4) heteroAudit 감사 증거 객체 검증(openai / anthropic 공식 허용 + 정책 기반 근거 인용 필수 검증) 및 모든 PR 번호·지문 일치 확인
  const audit = params.heteroAudit;
  if (!audit || typeof audit !== "object" || Array.isArray(audit)) {
    return {
      eligible: false,
      prCount: entries.length,
      riskClass: normalizedRiskClass,
      citationVerified: false,
      citationRequired: defaultCitationRequired,
      citationStatus: "invalid",
    };
  }
  const auditRec = /** @type {Record<string, any>} */ (audit);
  const reviewerFamily =
    typeof auditRec.reviewerFamily === "string" ? auditRec.reviewerFamily.trim().toLowerCase() : "";
  const verdict = typeof auditRec.verdict === "string" ? auditRec.verdict.trim().toUpperCase() : "";
  const citationEval = evaluateHeteroAuditCitation(auditRec, params.trackAPolicy);
  if (
    !ALLOWED_HETERO_REVIEWER_FAMILIES.has(reviewerFamily) ||
    verdict !== "PASS" ||
    auditRec.blocker !== 0 ||
    auditRec.major !== 0 ||
    !citationEval.satisfied
  ) {
    return {
      eligible: false,
      prCount: entries.length,
      riskClass: normalizedRiskClass,
      reviewerFamily: reviewerFamily || null,
      citationVerified: false,
      citationRequired: citationEval.citationRequired,
      citationStatus: citationEval.citationStatus,
    };
  }

  /** @type {Array<{ prNumber: number, headSha: string, patchId: string }>} */
  let auditedEntries = [];
  if (Array.isArray(auditRec.auditedPrs)) {
    auditedEntries = normalizeAdvisoryPrRefs({ prs: auditRec.auditedPrs }).entries;
  } else if (
    entries.length === 1 &&
    (typeof auditRec.auditedHeadSha === "string" || typeof auditRec.auditedPatchId === "string")
  ) {
    const targetPrNum = entries[0].prNumber;
    if (auditRec.prNumber !== undefined && Number(auditRec.prNumber) !== targetPrNum) {
      return {
        eligible: false,
        prCount: entries.length,
        riskClass: normalizedRiskClass,
        reviewerFamily,
        citationVerified: false,
        citationRequired: citationEval.citationRequired,
        citationStatus: citationEval.citationStatus,
      };
    }
    auditedEntries = normalizeAdvisoryPrRefs({
      prNumber: targetPrNum,
      headSha: typeof auditRec.auditedHeadSha === "string" ? auditRec.auditedHeadSha : "",
      patchId: typeof auditRec.auditedPatchId === "string" ? auditRec.auditedPatchId : "",
    }).entries;
  } else {
    return {
      eligible: false,
      prCount: entries.length,
      riskClass: normalizedRiskClass,
      reviewerFamily,
      citationVerified: false,
      citationRequired: citationEval.citationRequired,
      citationStatus: citationEval.citationStatus,
    };
  }

  if (!matchesExactPrEntries(entries, auditedEntries)) {
    return {
      eligible: false,
      prCount: entries.length,
      riskClass: normalizedRiskClass,
      reviewerFamily,
      citationVerified: false,
      citationRequired: citationEval.citationRequired,
      citationStatus: citationEval.citationStatus,
    };
  }

  return {
    eligible: true,
    prCount: entries.length,
    riskClass: normalizedRiskClass,
    reviewerFamily,
    citationVerified: citationEval.citationVerified,
    citationRequired: citationEval.citationRequired,
    citationStatus: citationEval.citationStatus,
  };
}

/**
 * Jev 판단 결과를 결정론적 진리표로 평가해 Stage 2 라우팅과 기본 Tier를 결정한다.
 *
 * @param {Record<string, any>} answers - Jev answers 객체
 * @param {{
 *   advisoryOnly?: boolean,
 *   independentHeteroAuditPassed?: boolean,
 *   sameFamilyFallback?: boolean,
 *   destructiveMigration?: boolean,
 *   multiPrStackConflict?: boolean,
 *   auditDisagreement?: boolean,
 *   riskClass?: string,
 *   heteroAudit?: Record<string, unknown>,
 *   entries?: Array<{ prNumber: number, headSha: string, patchId: string }>,
 *   prs?: unknown[],
 *   prNumber?: number,
 *   headSha?: string,
 *   patchId?: string,
 * }} [options] - Gate 옵션 (`advisoryOnly`는 Track A 사전 심사용)
 * @returns {{
 *   route:
 *     | "LOCK_OWNER_APPROVAL_ONLY"
 *     | "RUN_ADVISORY_PANEL_LOCKED"
 *     | "FAST_TRACK_OWNER_APPROVAL_LOCKED"
 *     | "NEED_FACT_CHECK"
 *     | "FAST_PATH_SINGLE"
 *     | "RUN_BLIND_PANEL",
 *   tier: "TIER_0" | "TIER_1" | "TIER_2",
 *   gateTier?: "TIER_2",
 *   category: string,
 *   reason: string,
 *   requiresUserApproval: boolean,
 *   autoApproved?: boolean,
 *   runBlindPanel: boolean,
 *   devilAdvocateOnly: boolean,
 *   panels: { panelistA: object, panelistB: object } | null,
 * }}
 */
export function decideGate(answers, options = {}) {
  if (!answers || typeof answers !== "object") {
    throw new Error("Jev answers 객체가 비어 있습니다.");
  }

  const advisoryOnly = Boolean(options?.advisoryOnly);
  const hardGate = readNoul(answers, "touches_hard_gate");
  const reversible = readNoul(answers, "is_easily_reversible");
  const missingFact = readNoul(answers, "missing_blocking_fact");
  const policyPref = readNoul(answers, "is_policy_preference");
  const needsPanel = readNoul(answers, "needs_multi_model_panel");
  const category = readChoice(answers, "decision_category", VALID_CATEGORIES);

  // 규칙 0 (Blocker 방지): Track A 사전 심사(advisoryOnly)는 hardGate 점수와 무관하게 무조건 TIER_2 잠금 유지
  if (advisoryOnly) {
    const entries = Array.isArray(options?.entries)
      ? options.entries
      : normalizeAdvisoryPrRefs(options).entries;
    const fastTrackCheck = evaluateAdvisoryFastTrackEligibility({
      independentHeteroAuditPassed: options?.independentHeteroAuditPassed,
      sameFamilyFallback: options?.sameFamilyFallback,
      destructiveMigration: options?.destructiveMigration,
      multiPrStackConflict: options?.multiPrStackConflict,
      auditDisagreement: options?.auditDisagreement,
      riskClass: options?.riskClass,
      heteroAudit: options?.heteroAudit,
      entries,
    });
    if (fastTrackCheck.eligible) {
      const citationNote = fastTrackCheck.citationVerified
        ? "지문·근거 인용 일치"
        : "지문 일치·정책상 인용 면제";
      return {
        route: "FAST_TRACK_OWNER_APPROVAL_LOCKED",
        tier: "TIER_2",
        gateTier: "TIER_2",
        category,
        reason: `비금융·비보안(${fastTrackCheck.riskClass}) PR ${fastTrackCheck.prCount}건의 ${fastTrackCheck.reviewerFamily} 이종 모델 독립 감사 PASS(Blocker 0·Major 0·${citationNote}) 및 Fail-Closed 안전 조건 충족 — Track A 2인 블라인드 패널 중복 가동 생략, 소유자 최종 승인(TIER_2) 잠금 유지`,
        requiresUserApproval: true,
        autoApproved: false,
        runBlindPanel: false,
        devilAdvocateOnly: true,
        panels: null,
      };
    }
    return {
      route: "RUN_ADVISORY_PANEL_LOCKED",
      tier: "TIER_2",
      category,
      reason:
        "Track A 사전 심사(Hard Gate 잠금 유지) — 자동 승인 영구 금지, Gemini 4 (Carbon/Neon) + Codex GPT-6.3-Astra · 무료 3P Claude Opus 5.5 블라인드 권장안과 반대 논거를 요약해 소유자 최종 승인에 회부",
      requiresUserApproval: true,
      runBlindPanel: true,
      devilAdvocateOnly: true,
      panels: PANEL_PROFILES,
    };
  }

  // 규칙 1: Hard Gate 접촉 또는 경계(>= 0.3)는 무조건 TIER_2로 영구 잠금
  if (hardGate >= THRESHOLDS.NO) {
    return {
      route: "LOCK_OWNER_APPROVAL_ONLY",
      tier: "TIER_2",
      category,
      reason:
        hardGate >= THRESHOLDS.YES
          ? "Hard Gate 직접 접촉 감지 — 자동 결정 영구 금지, 반대 논거만 요약해 소유자 승인 필수"
          : "Hard Gate 경계 구간(0.3-0.7) 감지 — 안전 우선 원칙으로 TIER_2 소유자 승인 잠금",
      requiresUserApproval: true,
      runBlindPanel: false,
      devilAdvocateOnly: true,
      panels: null,
    };
  }

  // 규칙 2: 객관적 핵심 사실 자체가 누락(>= 0.7)되면 추측 결정 대신 사실 확인 요청
  if (missingFact >= THRESHOLDS.YES) {
    return {
      route: "NEED_FACT_CHECK",
      tier: "TIER_1",
      category,
      reason: "선택지 비교를 막는 핵심 객관 사실이 누락돼 선행 읽기 조사가 필요함",
      requiresUserApproval: false,
      runBlindPanel: false,
      devilAdvocateOnly: false,
      panels: null,
    };
  }

  // 규칙 3: 가역적(>= 0.7) + 저위험·단순(panel < 0.3) + 정책 선호 아님(< 0.3) -> 단일 Fast-Path
  if (
    reversible >= THRESHOLDS.YES &&
    needsPanel < THRESHOLDS.NO &&
    policyPref < THRESHOLDS.NO &&
    category === "low_risk_chore"
  ) {
    return {
      route: "FAST_PATH_SINGLE",
      tier: "TIER_0",
      category,
      reason: "가역적 저위험 단순 결정으로 단일 경량 판정 경로 배정",
      requiresUserApproval: false,
      runBlindPanel: false,
      devilAdvocateOnly: false,
      panels: null,
    };
  }

  // 규칙 4: 그 외 정책·우선순위·아키텍처·불확실 결정 -> 블라인드 병렬 패널(Gemini 4 Neon/Carbon + Claude Sonnet 5.5 3P · 비상 Codex GPT-6.2-Sol)
  const tier =
    policyPref >= THRESHOLDS.NO || reversible < THRESHOLDS.YES || category === "architecture_tradeoff"
      ? "TIER_1"
      : "TIER_0";

  return {
    route: "RUN_BLIND_PANEL",
    tier,
    category,
    reason:
      tier === "TIER_1"
        ? "정책 선호·비가역성·설계 트레이드오프가 포함돼 Gemini 4 (Neon/Carbon) + Claude Sonnet 5.5 (3P) · 비상 Codex GPT-6.2-Sol 블라인드 교차검증 배정"
        : "가역적 기술 결정이나 다관점 검증 가치가 있어 Gemini 4 (Neon/Carbon) + Claude Sonnet 5.5 (3P) · 비상 Codex GPT-6.2-Sol 블라인드 패널 배정",
    requiresUserApproval: tier === "TIER_1",
    runBlindPanel: true,
    devilAdvocateOnly: false,
    panels: PANEL_PROFILES,
  };
}

/**
 * fail-closed 폴백 응답을 생성한다.
 * @param {string} errorMessage
 */
function buildFailClosed(errorMessage) {
  return {
    ok: false,
    error: errorMessage,
    gate: {
      route: "ERROR_FALLBACK_MANUAL",
      tier: "TIER_2",
      category: "unknown",
      reason: "Jev 호출 또는 입력 검증 실패 — fail-closed로 소유자 수동 판단 전환",
      requiresUserApproval: true,
      runBlindPanel: false,
      devilAdvocateOnly: false,
      panels: null,
    },
  };
}

/** 알려진 단일 프로젝트 별칭을 정규 `owner/repo` 키로 통일한다. */
const KNOWN_PROJECT_ALIASES = Object.freeze({
  "gon-stock03": "krdn/gon-stock03",
  "krdn/gon-stock03": "krdn/gon-stock03",
  "gon-orca-bots": "krdn/gon-orca-bots",
  "krdn/gon-orca-bots": "krdn/gon-orca-bots",
  "orca-chat-tts": "krdn/orca-chat-tts",
  "krdn/orca-chat-tts": "krdn/orca-chat-tts",
  "ai-dev-atlas": "krdn/ai-dev-atlas",
  "krdn/ai-dev-atlas": "krdn/ai-dev-atlas",
});

/**
 * 레코드의 프로젝트·저장소 식별자를 정규 소문자 네임스페이스 키로 변환한다.
 * @param {Record<string, any>} rec
 * @returns {string}
 */
export function normalizeCanonicalProjectKey(rec) {
  if (!rec || typeof rec !== "object") return "";
  const raw = String(
    rec.canonicalRepoKey || rec.project || rec.repo || rec.repoNamespace || ""
  )
    .trim()
    .toLowerCase()
    .replace(/^github:/, "")
    .replace(/\.git$/, "");
  if (!raw) return "";
  return KNOWN_PROJECT_ALIASES[raw] || raw;
}

/**
 * 결정 패킷 객체에서 Track A PR 참조 목록과 텍스트 PR 힌트를 정규화해 추출한다.
 * - 다양한 원장 스키마(`prs[]`, `prNumber`+`headSha`+`patchId`, `prNumbers`+`headShas`)를 모두 지원한다.
 * - `main` strict update-branch로 headSha만 바뀐 경우 `patchId`가 주어지면 동일 코드 변경으로 매칭할 수 있다.
 *
 * @param {unknown} obj
 * @returns {{
 *   project: string,
 *   entries: Array<{ prNumber: number, headSha: string, patchId: string }>,
 *   hasLegacyPrTextHint: boolean,
 * }}
 */
export function normalizeAdvisoryPrRefs(obj) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { project: "", entries: [], hasLegacyPrTextHint: false };
  }
  const rec = /** @type {Record<string, any>} */ (obj);
  const project = normalizeCanonicalProjectKey(rec);
  /** @type {Map<number, { prNumber: number, headSha: string, patchId: string }>} */
  const map = new Map();

  const upsert = (prNum, sha, patchId) => {
    const n = Number(prNum);
    if (!Number.isInteger(n) || n <= 0) return;
    const prev = map.get(n) || { prNumber: n, headSha: "", patchId: "" };
    const cleanSha = typeof sha === "string" ? sha.trim().toLowerCase() : "";
    const cleanPatch = typeof patchId === "string" ? patchId.trim().toLowerCase() : "";
    if (cleanSha) prev.headSha = cleanSha;
    if (cleanPatch) prev.patchId = cleanPatch;
    map.set(n, prev);
  };

  if (Array.isArray(rec.prs)) {
    for (const item of rec.prs) {
      if (item && typeof item === "object") {
        upsert(item.prNumber ?? item.number ?? item.pr, item.headSha ?? item.sha, item.patchId);
      }
    }
  }
  if (rec.prNumber !== undefined) {
    upsert(rec.prNumber, rec.headSha, rec.patchId);
  }
  if (Array.isArray(rec.prNumbers)) {
    const shasObj = rec.headShas && typeof rec.headShas === "object" ? rec.headShas : {};
    const patchesObj = rec.patchIds && typeof rec.patchIds === "object" ? rec.patchIds : {};
    for (const n of rec.prNumbers) {
      const keyStr = String(n);
      upsert(
        n,
        shasObj[keyStr] ?? shasObj[`pr${keyStr}`] ?? "",
        patchesObj[keyStr] ?? patchesObj[`pr${keyStr}`] ?? ""
      );
    }
  }
  // 레거시 `pr236HeadSha` 형태 키 보완
  for (const [k, v] of Object.entries(rec)) {
    const m = k.match(/^pr(\d+)HeadSha$/i);
    if (m && typeof v === "string") {
      upsert(Number(m[1]), v, "");
    }
  }

  const entries = [...map.values()].sort((a, b) => a.prNumber - b.prNumber);
  const textBlob = `${rec.case_id || ""} ${rec.caseId || ""} ${rec.subject || ""} ${rec.prRef || ""} ${rec.prUrl || ""}`;
  const isDesignStageCase = /\bitem\d+[-_]stage/i.test(String(rec.caseId || rec.case_id || ""));
  const hasLegacyPrTextHint =
    !isDesignStageCase && /(?:\bpr[_-\s#]*\d+|\/pull\/\d+)/i.test(textBlob);

  return { project, entries, hasLegacyPrTextHint };
}

/**
 * 두 PR 항목 배열이 완전히 동일한 스택 구성과 버전(`patchId` 우선, 없으면 `headSha` 접두 일치)인지 판정한다.
 * 단독 PR 결과로 상위 스택을 적중시키는 부분 일치는 엄격히 금지한다.
 *
 * @param {Array<{ prNumber: number, headSha: string, patchId: string }>} targetEntries
 * @param {Array<{ prNumber: number, headSha: string, patchId: string }>} candidateEntries
 * @returns {boolean}
 */
function matchesExactPrEntries(targetEntries, candidateEntries) {
  if (targetEntries.length === 0 || targetEntries.length !== candidateEntries.length) {
    return false;
  }
  for (let i = 0; i < targetEntries.length; i += 1) {
    const t = targetEntries[i];
    const c = candidateEntries[i];
    if (t.prNumber !== c.prNumber) return false;
    // 최소 하나의 검증 가능한 버전 지문(patchId >= 7자 또는 headSha >= 7자)이 양쪽에 있어야 함
    if (t.patchId.length >= 7 && c.patchId.length >= 7) {
      if (!t.patchId.startsWith(c.patchId) && !c.patchId.startsWith(t.patchId)) {
        return false;
      }
      continue;
    }
    if (t.headSha.length >= 7 && c.headSha.length >= 7) {
      if (!t.headSha.startsWith(c.headSha) && !c.headSha.startsWith(t.headSha)) {
        return false;
      }
      continue;
    }
    return false;
  }
  return true;
}

/**
 * 결정 원장(파일 또는 디렉터리)에서 동일 PR(스택) + 버전 지문의 완료된 만장일치 Track A 판정을 조회한다.
 * `ESCALATE_OWNER_SPLIT`, `degradedPanel`, 불일치·오류 행은 절대 캐시 적중시키지 않는다.
 *
 * @param {Record<string, unknown>} inputState
 * @param {string} ledgerPath
 */
export function findCachedAdvisoryDecision(inputState, ledgerPath) {
  if (!ledgerPath || !existsSync(ledgerPath)) return null;
  const target = normalizeAdvisoryPrRefs(inputState);
  if (
    target.entries.length === 0 ||
    target.entries.some((e) => e.patchId.length < 7 && e.headSha.length < 7)
  ) {
    return null;
  }

  let files = [];
  const st = statSync(ledgerPath);
  if (st.isDirectory()) {
    files = readdirSync(ledgerPath)
      .filter((n) => n.endsWith(".jsonl"))
      .sort()
      .reverse()
      .map((n) => path.join(ledgerPath, n));
  } else if (st.isFile()) {
    files = [ledgerPath];
  }

  for (const fp of files) {
    const lines = readFileSync(fp, "utf8").split("\n").reverse();
    for (const line of lines) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      const cand = normalizeAdvisoryPrRefs(rec);
      // 멀티프로젝트 격리: 양쪽 모두 정규 프로젝트 키가 명시되어 있고 정확히 일치할 때만 캐시 후보로 인정
      if (!target.project || !cand.project || target.project !== cand.project) continue;
      if (!matchesExactPrEntries(target.entries, cand.entries)) continue;

      // Fail-Closed: 동일 PR·지문의 가장 최신 판정이 degradedPanel이거나 비만장일치(DISAGREE_2 등)면
      // 과거 만장일치 행으로 건너뛰지 않고 즉시 캐시 미스(null)를 반환해 분열 회부 은폐를 차단한다.
      if (rec.degradedPanel === true) {
        return null;
      }

      const stage3 = rec.stage3 && typeof rec.stage3 === "object" ? rec.stage3 : rec;
      const verdict = stage3.verdict ?? rec.finalVerdict ?? rec.verdict;
      const consensus = stage3.consensus ?? rec.consensus;
      if (verdict !== "LOCK_OWNER_APPROVAL_ONLY" || consensus !== "UNANIMOUS_2") {
        return null;
      }

      return {
        cachedFromCaseId: rec.caseId || rec.case_id || null,
        loggedAtKst: rec.loggedAtKst || null,
        recommendedChoice: stage3.recommendedChoice ?? rec.recommendedChoice ?? null,
        mustHaveConditions: stage3.mustHaveConditions ?? rec.mustHaveConditions ?? [],
        counterarguments: stage3.counterarguments ?? rec.counterarguments ?? [],
        evidenceGaps: stage3.evidenceGaps ?? rec.evidenceGaps ?? [],
      };
    }
  }
  return null;
}

/**
 * 결정 패킷을 Jev CLI에 전달해 Stage 1 게이트 판정을 수행한다.
 * Track A(advisoryOnly: true)는 이미 TIER_2 잠금 경로로 고정돼 있으므로
 * 민감 키·PR 범위 검증을 통과하면 외부 Jev 호출을 생략하고(원장 캐시 적중 시 패널 기동도 생략) 즉시 반환한다.
 *
 * @param {string | Record<string, unknown>} inputState
 * @param {{ jevBin?: string, timeoutMs?: number, advisoryOnly?: boolean, ledgerPath?: string }} [options]
 */
export function runDecisionGate(inputState, options = {}) {
  const jevBin = options.jevBin ?? DEFAULT_JEV_BIN;
  // SDK 0.7.0 기본 타임아웃(10s × 최대 3회 시도 = 30s)이 중간 절단되지 않도록 35s로 정합
  const timeoutMs = options.timeoutMs ?? 35000;
  const advisoryOnly = Boolean(
    options.advisoryOnly ??
      (inputState &&
        typeof inputState === "object" &&
        !Array.isArray(inputState) &&
        inputState.advisoryOnly === true)
  );

  let payload;
  try {
    payload = buildDecisionPayload(inputState);
  } catch (err) {
    return buildFailClosed(err instanceof Error ? err.message : String(err));
  }

  if (advisoryOnly) {
    if (!inputState || typeof inputState !== "object" || Array.isArray(inputState)) {
      return buildFailClosed(
        "입력 검증 오류: advisoryOnly(Track A)는 PR 식별자(prNumber 또는 prs)가 포함된 객체 패킷이어야 합니다."
      );
    }
    const prRefs = normalizeAdvisoryPrRefs(inputState);
    if (prRefs.entries.length === 0 && !prRefs.hasLegacyPrTextHint) {
      return buildFailClosed(
        "입력 검증 오류: advisoryOnly(Track A)는 PR 병합 사전 심사 전용입니다. 선행 설계(TIER_1) 질의에는 advisoryOnly를 제거하십시오."
      );
    }

    const rawCategory = inputState.category;
    const category =
      typeof rawCategory === "string" && VALID_CATEGORIES.has(rawCategory)
        ? rawCategory
        : "engineering_priority";

    if (options.ledgerPath) {
      const cached = findCachedAdvisoryDecision(inputState, options.ledgerPath);
      if (cached) {
        return {
          ok: true,
          latencyMs: 0,
          model: "deterministic-advisory-ledger-cache",
          usage: null,
          judgments: null,
          cachedAdvisory: cached,
          gate: {
            route: "CACHED_ADVISORY_LOCKED",
            tier: "TIER_2",
            category,
            reason: `동일 PR·버전 지문에 대한 완료된 만장일치 Track A 판정(${cached.cachedFromCaseId || "ledger"}) 재사용 — 패널 워커 재기동 생략, 소유자 사전 승인(TIER_2) 잠금 유지`,
            requiresUserApproval: true,
            autoApproved: false,
            runBlindPanel: false,
            devilAdvocateOnly: true,
            panels: null,
          },
        };
      }
    }

    const syntheticAnswers = {
      touches_hard_gate: { noul: 1 },
      is_easily_reversible: { noul: 0 },
      missing_blocking_fact: { noul: 0 },
      is_policy_preference: { noul: 1 },
      needs_multi_model_panel: { noul: 1 },
      decision_category: { choice: category },
    };
    const readOptOrInput = (key) => (options[key] !== undefined ? options[key] : inputState[key]);
    const riskClass = readOptOrInput("riskClass");
    const gate = decideGate(syntheticAnswers, {
      advisoryOnly: true,
      independentHeteroAuditPassed: readOptOrInput("independentHeteroAuditPassed"),
      sameFamilyFallback: readOptOrInput("sameFamilyFallback"),
      destructiveMigration: readOptOrInput("destructiveMigration"),
      multiPrStackConflict: readOptOrInput("multiPrStackConflict"),
      auditDisagreement: readOptOrInput("auditDisagreement"),
      riskClass,
      heteroAudit: readOptOrInput("heteroAudit"),
      entries: prRefs.entries,
    });
    if (gate.route === "FAST_TRACK_OWNER_APPROVAL_LOCKED") {
      return {
        ok: true,
        latencyMs: 0,
        model: "deterministic-advisory-fast-track",
        usage: null,
        judgments: null,
        fastTrack: {
          panelSkipped: true,
          independentHeteroAuditPassed: true,
          riskClass: String(riskClass).trim().toLowerCase(),
          prCount: prRefs.entries.length,
          skipReason: gate.reason,
        },
        gate,
      };
    }
    return {
      ok: true,
      latencyMs: 0,
      model: "deterministic-advisory-bypass",
      usage: null,
      judgments: null,
      gate,
    };
  }

  const startedAt = Date.now();
  const proc = spawnSync(jevBin, ["raw"], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    env: process.env,
  });
  const latencyMs = Date.now() - startedAt;

  if (proc.error) return buildFailClosed(`jev 실행 오류: ${proc.error.message}`);
  if (proc.status !== 0) {
    const stderr = (proc.stderr || "").trim();
    return buildFailClosed(`jev 비정상 종료(code=${proc.status})${stderr ? `: ${stderr}` : ""}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(proc.stdout);
  } catch (err) {
    return buildFailClosed(`jev JSON 파싱 실패: ${err instanceof Error ? err.message : String(err)}`);
  }

  let gate;
  try {
    gate = decideGate(parsed?.answers, { advisoryOnly });
  } catch (err) {
    return buildFailClosed(err instanceof Error ? err.message : String(err));
  }

  const ans = parsed.answers;
  return {
    ok: true,
    latencyMs,
    model: parsed.model ?? null,
    usage: parsed.usage ?? null,
    judgments: {
      touches_hard_gate: ans.touches_hard_gate,
      is_easily_reversible: ans.is_easily_reversible,
      missing_blocking_fact: ans.missing_blocking_fact,
      is_policy_preference: ans.is_policy_preference,
      needs_multi_model_panel: ans.needs_multi_model_panel,
      decision_category: ans.decision_category,
    },
    gate,
  };
}

/** @param {string} rawText */
function parseInput(rawText) {
  const trimmed = rawText.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        return Array.isArray(parsed) ? { items: parsed } : parsed;
      }
    } catch {
      // JSON이 아니면 일반 텍스트로 처리
    }
  }
  return rawText;
}

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {{ help: boolean, compact: boolean, state?: string, file?: string, ledger?: string }} */
  const parsed = { help: false, compact: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      parsed.help = true;
      continue;
    }
    if (arg === "--compact") {
      parsed.compact = true;
      continue;
    }
    if (arg.startsWith("--ledger=")) {
      parsed.ledger = arg.slice("--ledger=".length);
      continue;
    }
    if (arg === "--ledger") {
      const next = argv[++i];
      if (next === undefined) throw new Error("--ledger 값이 필요합니다.");
      parsed.ledger = next;
      continue;
    }
    if (arg.startsWith("--state=")) {
      parsed.state = arg.slice("--state=".length);
      continue;
    }
    if (arg === "--state") {
      const next = argv[++i];
      if (next === undefined) throw new Error("--state 값이 필요합니다.");
      parsed.state = next;
      continue;
    }
    if (arg.startsWith("--file=")) {
      parsed.file = arg.slice("--file=".length);
      continue;
    }
    if (arg === "--file") {
      const next = argv[++i];
      if (next === undefined) throw new Error("--file 값이 필요합니다.");
      parsed.file = next;
      continue;
    }
    throw new Error(`지원하지 않는 인자입니다: ${arg}`);
  }
  return parsed;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      "사용법: decision-gate.mjs [--state <JSON|텍스트> | --file <경로>] [--ledger <원장경로>] [--compact] (미지정 시 stdin)"
    );
    return;
  }
  let rawText = "";
  if (typeof args.file === "string") rawText = await readFile(args.file, "utf8");
  else if (typeof args.state === "string") rawText = args.state;
  else if (!process.stdin.isTTY) rawText = await readStdin();

  const result = runDecisionGate(parseInput(rawText), { ledgerPath: args.ledger });
  console.log(args.compact ? JSON.stringify(result) : JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  pathToFileURL((() => { try { return realpathSync(process.argv[1]); } catch { return path.resolve(process.argv[1]); } })()).href === import.meta.url;

if (isDirectRun) {
  main().catch((err) => {
    console.log(JSON.stringify(buildFailClosed(err instanceof Error ? err.message : String(err)), null, 2));
    process.exitCode = 1;
  });
}
