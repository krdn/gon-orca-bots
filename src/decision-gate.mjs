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
import { appendDecisionLogSync } from "./arbiter-eval.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** 기본 Jev CLI 경로 (`JEV_BIN` 환경변수 우선, 미지정 시 `~/.local/bin/jev`) */
export const DEFAULT_JEV_BIN = process.env.JEV_BIN || path.join(os.homedir(), ".local/bin/jev");

/** Noul 확률 임계치 (0.3-0.7 구간은 미결 경계) */
export const THRESHOLDS = Object.freeze({
  YES: 0.7,
  NO: 0.3,
});

/** 입력 상태에 포함되면 즉시 차단할 민감 키 패턴 (Minor 1: 정상 메타 키 `canonical*` 오탐 방지, KIS `cano`/`kis_cano` 100% 차단 유지) */
const FORBIDDEN_KEY_PATTERN =
  /(secret|token|password|passwd|api[_-]?key|private[_-]?key|cano(?!nical)|account[_-]?no|acnt[_-]?prdt|order[_-]?no)/i;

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

/** 비금융·비보안 동일 가문 폴백 경보 직행 고정 경고 태그 */
export const DEGRADED_SAME_FAMILY_WARNING_TAG = "[DEGRADED_SAME_FAMILY_AUDIT]";

/** 비금융·비보안 동일 가문 폴백 경보 직행 시 소유자 승인 화면·원장에 첨부할 결정론적 4항목 반론 체크리스트 */
export const DEGRADED_SAME_FAMILY_COUNTERARGUMENT_CHECKLIST = Object.freeze([
  "동일 가문 공통 맹점 확인: 작성자와 1R 감사자가 모두 Google Gemini 가문이므로 이종 가문(Codex/Claude) 대비 공통 추론 편향이나 누락된 엣지 케이스가 없는지 검토하십시오.",
  "변경 파일 무결성 확인: 제출된 files[]가 실제 `gh pr diff --name-only` 출력과 100% 일치하며 금융(KIS/원장)·보안/인프라/DB 핵심 경로 변경이 0건인지 대조하십시오.",
  "공개 계약·상태 전이 부작용 대조: 함수 시그니처, CLI 출력 스키마, 상태 전이 및 하위 호환 계약에 의도치 않은 부작용이나 회귀가 없는지 확인하십시오.",
  "이종 쿼터 회복 시 단발 재감사 지시 옵션: Codex/3P 쿼터가 회복되었거나 의심 지점이 남아 있으면 병합 전 이종 가문 단발 재감사 또는 Track A 2인 패널 심사를 지시할 수 있습니다.",
]);

/** 경로 기반 riskClass 판정 안전 상한 (ReDoS·메모리 방어) */
const MAX_GATE_FILES = 500;
const MAX_GATE_PATH_LENGTH = 1024;
const MAX_GATE_PROFILE_BYTES = 256 * 1024;

/** 단독 런타임 배포 시 폴백용 핵심 경로 규칙(profiles/gon-stock03.json · profiles/standard-web-docker.json 동기화) */
const EMBEDDED_CRITICAL_PATH_PROFILES = Object.freeze({
  "gon-stock03": Object.freeze({
    criticalDomainKey: "kis_order_ledger",
    critical: Object.freeze([
      "^server/(kis|paper|store|realtime|trading)",
      "^shared/trading",
      "^scripts/infisical",
      "(^|/)\\.secrets(/|$)",
      "(^|/)vite\\.config\\.",
    ]),
  }),
  "standard-web-docker": Object.freeze({
    criticalDomainKey: "security_infra_db",
    critical: Object.freeze([
      "(^|/)Dockerfile",
      "(^|/)docker-compose.*\\.ya?ml$",
      "(^|/)\\.env",
      "(^|/)\\.secrets(/|$)",
      "^(?!(.*/)?((README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing)(\\.(mdx?|txt|rst|MDX?|TXT|RST))?|(LICENSE|license|NOTICE|notice|AUTHORS|authors)(\\.(mdx?|rst|MDX?|RST))?)$)(src(/app)?|server|app|api)/(auth|security|payments?|billing)/",
      "^(?!(.*/)?((README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing)(\\.(mdx?|txt|rst|MDX?|TXT|RST))?|(LICENSE|license|NOTICE|notice|AUTHORS|authors)(\\.(mdx?|rst|MDX?|RST))?)$)prisma/",
      "^(?!(.*/)?((README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing)(\\.(mdx?|txt|rst|MDX?|TXT|RST))?|(LICENSE|license|NOTICE|notice|AUTHORS|authors)(\\.(mdx?|rst|MDX?|RST))?)$)drizzle/",
      "(^|/)vite\\.config\\.",
      "(^|/)next\\.config\\.",
      "(^|/)(?:docker-)?compose(?:\\.[^/]+)?\\.ya?ml$",
      "(^|/)migrations/.*\\.sql$",
      "(^|/)\\.sqlx/",
      "\\.prisma$",
      "\\.sql$",
      "(^|/)build\\.rs$",
      "^(?!(.*/)?((README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing)(\\.(mdx?|txt|rst|MDX?|TXT|RST))?|(LICENSE|license|NOTICE|notice|AUTHORS|authors)(\\.(mdx?|rst|MDX?|RST))?)$)(?!docs/)(?:.*/)?(?:prisma|drizzle)/",
      "^(?!(.*/)?((README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing)(\\.(mdx?|txt|rst|MDX?|TXT|RST))?|(LICENSE|license|NOTICE|notice|AUTHORS|authors)(\\.(mdx?|rst|MDX?|RST))?)$)(src|server|app|api)/(db|database|migrations)/",
      "^(?!(docs/|(((apps|packages)/)?(([^/]+-)?(web|ui|frontend|portal)|client|admin|dashboard|storefront|console|design-[^/]+)/)?(tests/(browser|e2e)|__e2e__|e2e)/))(.*/)?(db|database|migrations)/.*\\.([cm]?[jt]sx?|rs|py|go|json|ya?ml|toml)$",
      "^(?!(docs/|(((apps|packages)/)?(([^/]+-)?(web|ui|frontend|portal)|client|admin|dashboard|storefront|console|design-[^/]+)/)?(tests/(browser|e2e)|__e2e__|e2e)/))(?!(.*/)?components/.*\\.[jt]sx$)(.*/)?(auth(-[^/]+)?|security)/.*\\.([cm]?[jt]sx?|rs|py|go)$",
      "^(?!(docs/|(((apps|packages)/)?(([^/]+-)?(web|ui|frontend|portal)|client|admin|dashboard|storefront|console|design-[^/]+)/)?(tests/(browser|e2e)|__e2e__|e2e)/))(?!(.*/)?components/.*\\.[jt]sx$)(.*/)?(rbac|permissions|session)/.*\\.([cm]?[jt]sx?|rs|py|go)$",
      "^(?!(docs/|(((apps|packages)/)?(([^/]+-)?(web|ui|frontend|portal)|client|admin|dashboard|storefront|console|design-[^/]+)/)?(tests/(browser|e2e)|__e2e__|e2e)/))(?!(.*/)?components/.*\\.[jt]sx$)(.*/)?(payments?|billing)/.*\\.([cm]?[jt]sx?|rs|py|go)$",
      "^(?!docs/)(?!(?:.*/)?(?:README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing)\\.(?:txt|TXT)$)(?:.*/)?(?:payments?|billing)/.*\\.(?:txt|TXT)$",
      "^(?!docs/)(?:.*/)?(?:auth(?:-[a-z0-9]+)?|security|payments?|billing|rbac|permissions|session|db|database)/(?:.*/)?(?:[Pp]rompts?|PROMPTS?|ai|agents)/.*\\.(?:mdx?|txt|rst|MDX?|TXT|RST)$",
      "^(?!(docs/|(((apps|packages)/)?(([^/]+-)?(web|ui|frontend|portal)|client|admin|dashboard|storefront|console|design-[^/]+)/)?(tests/(browser|e2e)|__e2e__|e2e)/))(?!(.*/)?components/)(.*/)?(auth([-.][^/]+)?|authentication|jwt)\\.([cm]?[jt]sx?|rs|py|go)$",
      "^(?!(docs/|(((apps|packages)/)?(([^/]+-)?(web|ui|frontend|portal)|client|admin|dashboard|storefront|console|design-[^/]+)/)?(tests/(browser|e2e)|__e2e__|e2e)/))(?!(.*/)?components/)(.*/)?(session|permissions|rbac)\\.([cm]?[jt]sx?|rs|py|go)$",
    ]),
  }),
});

/** 순수 문서 경로 판별 정규식 (경로 기반 non-critical derivedRiskClass 분류 보조) */
const GATE_PURE_DOC_PATH_RE =
  /^(?!.*(?:^|\/)\.)(?:[^/]*\/)*(?:README|CHANGELOG|CONTRIBUTING|LICENSE|NOTICE|AUTHORS|COPYING|[^/.][^/]*\.(?:md|mdx|markdown|txt|rst|adoc|asciidoc))$/i;

/** UI·온톨로지·브라우저 테스트 경로 판별 정규식 */
const GATE_UI_ONTOLOGY_PATH_RE =
  /^(?:src\/|tests\/browser\/|e2e\/|__e2e__\/|ontology\/)|\/ontology(?:\/|$)/i;

/**
 * 대소문자 무시 critical 검사 시 대문자 변형 제외 폴더(`DOCS/`, `Components/`, `Tests/`, `E2E/` 등)가
 * negative lookahead로 면제되지 않도록 보호할 폴더 집합(Major C).
 */
const GATE_CASE_EXCLUSION_DIRS = new Set([
  "docs",
  "components",
  "tests",
  "browser",
  "e2e",
  "__e2e__",
  "apps",
  "packages",
  "web",
  "ui",
  "frontend",
  "portal",
  "client",
  "admin",
  "dashboard",
  "storefront",
  "console",
]);

/** standard-web-docker critical 규칙의 원본 대소문자 구분 문서 파일명 제외 패턴 */
const GATE_EXACT_DOC_FILENAME_RE =
  /^(?:(?:README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing)(?:\.(?:mdx?|txt|rst|MDX?|TXT|RST))?|(?:LICENSE|license|NOTICE|notice|AUTHORS|authors)(?:\.(?:mdx?|rst|MDX?|RST))?)$/;

/** standard-web-docker critical 규칙의 대소문자 무시 문서 파일명 제외 패턴 */
const GATE_CI_DOC_FILENAME_RE =
  /^(?:(?:readme|changelog|contributing)(?:\.(?:mdx?|txt|rst))?|(?:license|notice|authors)(?:\.(?:mdx?|rst))?)$/i;

/**
 * 대소문자 변형 우회(`SERVER/KIS.ts`, `DOCKERFILE`, `DOCS/auth/login.ts`, `src/Components/auth/Login.tsx`)를
 * 차단하되 소문자 정상 경로(`docs/README.md`, `src/components/Button.tsx`)의 기존 동작을 보존하는
 * 대소문자 경화 탐색 경로를 생성한다(Major C).
 * @param {string} normPath
 * @returns {string}
 */
function buildCaseHardenedCriticalProbePath(normPath) {
  const segs = normPath.split("/");
  const lastIdx = segs.length - 1;
  return segs
    .map((seg, idx) => {
      const lower = seg.toLowerCase();
      if (idx < lastIdx) {
        const isExclusionDir =
          GATE_CASE_EXCLUSION_DIRS.has(lower) ||
          lower.startsWith("design-") ||
          /-(?:web|ui|frontend|portal)$/.test(lower);
        if (isExclusionDir && seg !== lower) {
          return `__upper_${lower}__`;
        }
        return lower;
      }
      if (!GATE_EXACT_DOC_FILENAME_RE.test(seg) && GATE_CI_DOC_FILENAME_RE.test(seg)) {
        return `__upper_${lower}`;
      }
      return lower;
    })
    .join("/");
}

/**
 * 프로젝트 프로파일 JSON에서 `pathRules.critical` 정규식 목록을 안전하게 로드한다(심볼릭 링크·경로 탈출 차단, 내장 폴백 보장).
 * 원본 대소문자 구분 정규식(`exactRegexes`)과 대소문자 무시 정규식(`ciRegexes`)을 함께 컴파일해
 * 대소문자 변형 우회와 negative lookahead 약화를 동시에 차단한다(Major C).
 * @param {"gon-stock03" | "standard-web-docker"} profileName
 * @param {{ profilesDir?: string }} [options]
 * @returns {{
 *   profileName: string,
 *   criticalDomainKey: string,
 *   exactRegexes: RegExp[],
 *   ciRegexes: RegExp[],
 *   regexes: RegExp[],
 *   source: "file" | "embedded_fallback",
 * }}
 */
function loadCriticalProfileRules(profileName, options = {}) {
  const embedded = EMBEDDED_CRITICAL_PATH_PROFILES[profileName];
  const candidateDirs = options.profilesDir
    ? [path.resolve(options.profilesDir)]
    : [
        path.resolve(__dirname, "..", "profiles"),
        path.resolve(__dirname, "profiles"),
        path.resolve(__dirname, "../gon-stock03-bot/profiles"),
      ];

  for (const dir of candidateDirs) {
    const candidate = path.join(dir, `${profileName}.json`);
    try {
      if (!existsSync(candidate)) continue;
      const st = lstatSync(candidate);
      if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_GATE_PROFILE_BYTES) continue;
      const realDir = realpathSync(dir);
      const realFile = realpathSync(candidate);
      const prefix = realDir.endsWith(path.sep) ? realDir : `${realDir}${path.sep}`;
      if (!realFile.startsWith(prefix)) continue;
      const parsed = JSON.parse(readFileSync(realFile, "utf8"));
      const rawPatterns = parsed?.pathRules?.critical;
      if (!Array.isArray(rawPatterns) || rawPatterns.length === 0) continue;
      const exactRegexes = rawPatterns.map((p) => new RegExp(String(p)));
      const ciRegexes = rawPatterns.map((p) => new RegExp(String(p), "i"));
      const criticalDomainKey =
        typeof parsed.criticalDomainKey === "string" && parsed.criticalDomainKey.trim()
          ? parsed.criticalDomainKey.trim().toLowerCase()
          : embedded.criticalDomainKey;
      return {
        profileName,
        criticalDomainKey,
        exactRegexes,
        ciRegexes,
        regexes: ciRegexes,
        source: "file",
      };
    } catch {
      // 손상된 프로파일은 다음 후보 또는 내장 폴백으로 넘긴다.
    }
  }

  const exactRegexes = embedded.critical.map((p) => new RegExp(p));
  const ciRegexes = embedded.critical.map((p) => new RegExp(p, "i"));
  return {
    profileName,
    criticalDomainKey: embedded.criticalDomainKey,
    exactRegexes,
    ciRegexes,
    regexes: ciRegexes,
    source: "embedded_fallback",
  };
}

/**
 * 입력 패킷의 변경 파일 목록(`files`)을 프로젝트 프로파일의 `pathRules.critical`과 대조해
 * Fail-Closed 위험 등급(`derivedRiskClass`, `effectiveRiskClass`, `riskClassOverridden`)을 산출한다.
 *
 * - `files`가 미제공이거나 빈 배열이면 기존 보수적 동작을 100% 유지(`provided: false`).
 * - 핵심 금융·보안 경로가 1개라도 매칭되면 호출자 `riskClass: "standard"` 등을 무시하고
 *   `kis_order_ledger` 또는 `security_infra_db`로 강제 승격(`riskClassOverridden: true`).
 * - 비배열·상한 초과·경로 탈출(`..`) 등 비정상 입력도 Fail-Closed로 강제 승격한다.
 *
 * @param {unknown} files
 * @param {{
 *   project?: unknown,
 *   repo?: unknown,
 *   canonicalRepoKey?: unknown,
 *   callerRiskClass?: unknown,
 *   profilesDir?: string,
 * }} [options]
 * @returns {{
 *   provided: boolean,
 *   matchedCritical: boolean,
 *   matchedCriticalFiles: string[],
 *   derivedRiskClass: string | null,
 *   effectiveRiskClass: string | null,
 *   riskClassOverridden: boolean,
 *   profileUsed: string | null,
 *   failClosedReason?: string,
 * }}
 */
export function deriveRiskClassFromFiles(files, options = {}) {
  const callerRiskNorm =
    typeof options?.callerRiskClass === "string" && options.callerRiskClass.trim()
      ? options.callerRiskClass.trim().toLowerCase()
      : null;

  if (files === undefined || files === null) {
    return {
      provided: false,
      matchedCritical: false,
      matchedCriticalFiles: [],
      derivedRiskClass: null,
      effectiveRiskClass: callerRiskNorm,
      riskClassOverridden: false,
      profileUsed: null,
    };
  }

  const projectInfo = resolveStrictCanonicalProjectKey(
    {
      project: options?.project,
      repo: options?.repo,
      canonicalRepoKey: options?.canonicalRepoKey,
      repoNamespace: options?.repoNamespace,
    },
    options?.extraProjectSources
  );
  const canonicalProject = projectInfo.ok ? projectInfo.key : "";
  const isStock03 = canonicalProject === "krdn/gon-stock03";
  // 보안 홀 봉쇄(M1): project/repo 누락·형식 오류·충돌(!projectInfo.ok) 시에도 gon-stock03 + standard-web-docker 합집합 규칙을 모두 검사한다.
  const useUnionRules = isStock03 || !projectInfo.ok;
  const primaryCriticalDomain = isStock03 ? "kis_order_ledger" : "security_infra_db";
  const primaryProfileName = isStock03
    ? "gon-stock03"
    : !projectInfo.ok
      ? "union(gon-stock03+standard-web-docker)"
      : "standard-web-docker";

  const buildFailClosedElevation = (reason, marker) => ({
    provided: true,
    matchedCritical: true,
    matchedCriticalFiles: marker ? [marker] : [],
    derivedRiskClass: primaryCriticalDomain,
    effectiveRiskClass: primaryCriticalDomain,
    riskClassOverridden: callerRiskNorm !== primaryCriticalDomain,
    profileUsed: primaryProfileName,
    failClosedReason: reason,
  });

  if (!Array.isArray(files)) {
    return buildFailClosedElevation("INVALID_FILES_TYPE", "<non-array>");
  }

  if (files.length === 0) {
    return {
      provided: false,
      matchedCritical: false,
      matchedCriticalFiles: [],
      derivedRiskClass: null,
      effectiveRiskClass: callerRiskNorm,
      riskClassOverridden: false,
      profileUsed: null,
    };
  }

  if (files.length > MAX_GATE_FILES) {
    return buildFailClosedElevation("MAX_GATE_FILES_EXCEEDED", `<count:${files.length}>`);
  }

  /** @type {string[]} */
  const normalizedPaths = [];
  for (const item of files) {
    /** @type {string[]} */
    const rawCandidates = [];
    if (typeof item === "string") {
      rawCandidates.push(item);
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      const obj = /** @type {Record<string, unknown>} */ (item);
      for (const k of ["path", "filename", "previous_filename", "previousFilename", "oldPath"]) {
        if (typeof obj[k] === "string") rawCandidates.push(/** @type {string} */ (obj[k]));
      }
      if (rawCandidates.length === 0) {
        return buildFailClosedElevation("INVALID_FILE_ENTRY", "<empty-object>");
      }
    } else {
      return buildFailClosedElevation("INVALID_FILE_ENTRY", "<invalid-element>");
    }

    for (const raw of rawCandidates) {
      if (raw.length > MAX_GATE_PATH_LENGTH) {
        return buildFailClosedElevation("MAX_GATE_PATH_LENGTH_EXCEEDED", `<len:${raw.length}>`);
      }
      // M2: 제어 문자(NUL 포함) 및 URL 퍼센트 인코딩(%2F, %2e, %5C, %252e 등) 경로 표기 변형 즉시 Fail-Closed 차단
      if (/[\x00-\x1f\x7f]/.test(raw)) {
        return buildFailClosedElevation("INVALID_PATH_CONTROL_CHAR", "<ctrl>");
      }
      if (/%[0-9a-f]{2}/i.test(raw)) {
        return buildFailClosedElevation("ENCODED_PATH_BLOCKED", raw);
      }
      const cleaned = raw
        .trim()
        .replace(/\\/g, "/")
        .replace(/^(?:\.\/)+/, "")
        .replace(/^\/+/, "");
      if (!cleaned) {
        return buildFailClosedElevation("EMPTY_FILE_PATH", "<empty>");
      }
      if (/^[a-z]:/i.test(cleaned)) {
        return buildFailClosedElevation("ABSOLUTE_PATH_BLOCKED", cleaned);
      }
      if (cleaned.split("/").includes("..")) {
        return buildFailClosedElevation("PATH_TRAVERSAL_BLOCKED", cleaned);
      }
      const norm = path.posix.normalize(cleaned);
      if (!norm || norm === "." || norm === ".." || norm.startsWith("../")) {
        return buildFailClosedElevation("PATH_TRAVERSAL_BLOCKED", norm || "<empty>");
      }
      normalizedPaths.push(norm);
      if (normalizedPaths.length > MAX_GATE_FILES) {
        return buildFailClosedElevation("MAX_GATE_FILES_EXCEEDED", `<count:${normalizedPaths.length}>`);
      }
    }
  }

  const ruleGroups = useUnionRules
    ? [
        loadCriticalProfileRules("gon-stock03", options),
        loadCriticalProfileRules("standard-web-docker", options),
      ]
    : [loadCriticalProfileRules("standard-web-docker", options)];

  /** @type {string[]} */
  const matchedCriticalFiles = [];
  /** @type {string | null} */
  let matchedDomain = null;

  for (const p of normalizedPaths) {
    const caseHardened = buildCaseHardenedCriticalProbePath(p);
    for (const grp of ruleGroups) {
      if (
        grp.exactRegexes.some((re) => re.test(p)) ||
        grp.ciRegexes.some((re) => re.test(p) || re.test(caseHardened))
      ) {
        if (!matchedCriticalFiles.includes(p)) matchedCriticalFiles.push(p);
        // gon-stock03 금융 경로(kis_order_ledger) 우선 유지
        if (!matchedDomain || grp.criticalDomainKey === "kis_order_ledger") {
          matchedDomain = grp.criticalDomainKey;
        }
        break;
      }
    }
  }

  if (matchedCriticalFiles.length > 0 && matchedDomain) {
    return {
      provided: true,
      matchedCritical: true,
      matchedCriticalFiles,
      derivedRiskClass: matchedDomain,
      effectiveRiskClass: matchedDomain,
      riskClassOverridden: callerRiskNorm !== matchedDomain,
      profileUsed: primaryProfileName,
    };
  }

  // 비금융·비보안 경로만 포함된 경우 결정론적 derivedRiskClass 산출
  const allDocs = normalizedPaths.every((p) => GATE_PURE_DOC_PATH_RE.test(p));
  const allUiOrDocs = normalizedPaths.every(
    (p) => GATE_PURE_DOC_PATH_RE.test(p) || GATE_UI_ONTOLOGY_PATH_RE.test(p)
  );
  const derivedRiskClass = allDocs ? "docs_chore" : allUiOrDocs ? "ui_ux_frontend" : "standard";

  // Fail-Closed: 호출자가 명시적으로 고위험 등급을 지정한 경우 파일 경로만으로 하향하지 않는다.
  const effectiveRiskClass =
    callerRiskNorm && FAST_TRACK_BLOCKED_RISK_CLASSES.has(callerRiskNorm)
      ? callerRiskNorm
      : callerRiskNorm || derivedRiskClass;

  return {
    provided: true,
    matchedCritical: false,
    matchedCriticalFiles: [],
    derivedRiskClass,
    effectiveRiskClass,
    riskClassOverridden: false,
    profileUsed: primaryProfileName,
  };
}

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

  const citationBoolFields = [
    "citationVerified",
    "evidenceCitationVerified",
    "evidenceCitationsSatisfied",
  ];
  for (const field of citationBoolFields) {
    if (auditRec[field] !== undefined && auditRec[field] !== true) {
      // 명시적 false 또는 비불리언 손상 값은 모두 Fail-Closed 거부한다.
      return {
        satisfied: false,
        citationVerified: false,
        citationRequired,
        citationStatus: "contradictory",
      };
    }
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
    // missingFields가 제공된 경우 반드시 빈 배열([])이어야 하며, 비배열(문자열·숫자·객체·불리언·null) 또는 비어 있지 않은 배열은 Fail-Closed 거부한다.
    if (ec.missingFields !== undefined) {
      if (!Array.isArray(ec.missingFields) || ec.missingFields.length > 0) {
        return {
          satisfied: false,
          citationVerified: false,
          citationRequired,
          citationStatus: "contradictory",
        };
      }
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
 *   files?: unknown,
 *   project?: unknown,
 *   repo?: unknown,
 *   canonicalRepoKey?: unknown,
 *   profilesDir?: string,
 *   heteroAudit?: unknown,
 *   entries?: Array<{ prNumber: number, headSha: string, patchId: string }>,
 *   trackAPolicy?: { requireEvidenceCitation?: boolean },
 * }} params
 * @returns {{
 *   eligible: boolean,
 *   prCount: number,
 *   riskClass: string | null,
 *   derivedRiskClass: string | null,
 *   riskClassOverridden: boolean,
 *   matchedCriticalFiles: string[],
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
      derivedRiskClass: null,
      riskClassOverridden: false,
      matchedCriticalFiles: [],
      citationVerified: false,
      citationRequired: defaultCitationRequired,
      citationStatus: "invalid",
    };
  }

  // 0) 프로젝트 키 후보 합집합 검증(Major A·B) 및 선택 필드 files의 프로젝트 프로파일 pathRules.critical 대조
  const projectInfo = resolveStrictCanonicalProjectKey(
    {
      project: params.project,
      repo: params.repo,
      canonicalRepoKey: params.canonicalRepoKey,
      repoNamespace: params.repoNamespace,
    },
    params.extraProjectSources
  );
  const pathRisk = deriveRiskClassFromFiles(params.files, {
    project: params.project,
    repo: params.repo,
    canonicalRepoKey: params.canonicalRepoKey,
    repoNamespace: params.repoNamespace,
    extraProjectSources: params.extraProjectSources,
    callerRiskClass: params.riskClass,
    profilesDir: params.profilesDir,
  });
  const riskMetaFields = {
    derivedRiskClass: pathRisk.derivedRiskClass,
    riskClassOverridden: pathRisk.riskClassOverridden,
    matchedCriticalFiles: pathRisk.matchedCriticalFiles,
  };

  // 프로젝트·저장소 키가 서로 충돌하거나 비정규 형식이면 Fail-Closed 단락 차단(미제공은 기존 하위 호환 유지)
  if (projectInfo.conflict || projectInfo.invalid) {
    return {
      eligible: false,
      prCount: 0,
      riskClass: pathRisk.effectiveRiskClass,
      ...riskMetaFields,
      citationVerified: false,
      citationRequired: defaultCitationRequired,
      citationStatus: defaultCitationRequired ? "missing" : "waived_by_policy",
    };
  }

  // 1) 이종 독립 감사 통과 명시 및 4종 안전 플래그 엄격한 명시적 false 확인 (Fail-Closed — sameFamilyFallback===true 2인 패널 계약 100% 유지)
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
      riskClass: pathRisk.effectiveRiskClass,
      ...riskMetaFields,
      citationVerified: false,
      citationRequired: defaultCitationRequired,
      citationStatus: defaultCitationRequired ? "missing" : "waived_by_policy",
    };
  }

  // 2) 금융·보안 도메인 가드: 실효 riskClass 문자열 필수 및 kis_order_ledger / security_infra_db 단락 금지
  const normalizedRiskClass = pathRisk.effectiveRiskClass;
  if (!normalizedRiskClass) {
    return {
      eligible: false,
      prCount: 0,
      riskClass: null,
      ...riskMetaFields,
      citationVerified: false,
      citationRequired: defaultCitationRequired,
      citationStatus: defaultCitationRequired ? "missing" : "waived_by_policy",
    };
  }
  if (FAST_TRACK_BLOCKED_RISK_CLASSES.has(normalizedRiskClass)) {
    return {
      eligible: false,
      prCount: 0,
      riskClass: normalizedRiskClass,
      ...riskMetaFields,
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
      ...riskMetaFields,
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
      ...riskMetaFields,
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
      ...riskMetaFields,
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
  const citationFields = {
    citationVerified: citationEval.citationVerified,
    citationRequired: citationEval.citationRequired,
    citationStatus: citationEval.citationStatus,
  };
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
      ...riskMetaFields,
      reviewerFamily: reviewerFamily || null,
      ...citationFields,
    };
  }

  const auditedCheck = resolveStrictAuditedEntries(auditRec, entries);
  if (!auditedCheck.ok) {
    return {
      eligible: false,
      prCount: entries.length,
      riskClass: normalizedRiskClass,
      ...riskMetaFields,
      reviewerFamily,
      ...citationFields,
    };
  }

  return {
    eligible: true,
    prCount: entries.length,
    riskClass: normalizedRiskClass,
    ...riskMetaFields,
    reviewerFamily,
    ...citationFields,
  };
}

/**
 * PR 번호 원시 타입을 엄격 검증해 양의 안전한 정수로 파싱한다(R4 Major 2 · Minor 1 · R5 Major 1).
 * - 기본값(`allowNumericString: false`)은 감사 증거·신규 요청용으로 `typeof raw === "number"`이면서
 *   양의 안전 정수만 허용하고 숫자 문자열(`"951"`)도 거부한다.
 * - 레거시 원장 읽기 경로에서만 명시적으로 `{ allowNumericString: true }`를 전달해 `/^[1-9]\d*$/` 문자열을 호환 처리한다.
 * - 배열(`[951]`), 객체(`{ toString: 1 }`), 불리언 등은 `Number()` 강제 변환 없이 `null`을 안전 반환한다(TypeError 방지).
 * @param {unknown} raw
 * @param {{ allowNumericString?: boolean }} [options]
 * @returns {number | null}
 */
function parseStrictPositivePrNumber(raw, options = {}) {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw > 0 ? raw : null;
  }
  if (options.allowNumericString === true && typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^[1-9]\d*$/.test(trimmed)) return null;
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  return null;
}

/**
 * PR 번호 별칭 필드 집합(`prNumber`, `number`, `pr`)을 전수 검증한다(R4 Major 2 · Minor 1 · R5 Major 1).
 * - 제공된 모든 별칭이 엄격 양의 정수여야 하며, 2개 이상 동시 제공 시 값이 모두 일치해야 한다.
 * @param {Record<string, unknown>} obj
 * @param {readonly string[]} keys
 * @param {{ allowNumericString?: boolean }} [options]
 * @returns {{ ok: boolean, value: number | null, present: boolean, reason: string | null }}
 */
function parseStrictPrNumberAliasGroup(obj, keys, options = {}) {
  /** @type {number[]} */
  const seen = [];
  for (const key of keys) {
    if (!Object.hasOwn(obj, key) || obj[key] === undefined) continue;
    const val = obj[key];
    if (val === null) {
      return { ok: false, value: null, present: true, reason: "invalid_pr_number" };
    }
    const parsed = parseStrictPositivePrNumber(val, options);
    if (parsed === null) {
      return { ok: false, value: null, present: true, reason: "invalid_pr_number" };
    }
    seen.push(parsed);
  }
  if (seen.length === 0) {
    return { ok: true, value: null, present: false, reason: null };
  }
  for (let i = 1; i < seen.length; i += 1) {
    if (seen[i] !== seen[0]) {
      return { ok: false, value: null, present: true, reason: "conflicting_pr_number_aliases" };
    }
  }
  return { ok: true, value: seen[0], present: true, reason: null };
}

/**
 * 지문 별칭 필드 집합(`headSha`/`sha`, `patchId`/`patch_id` 등)을 전수 검증한다(R4 Major 2).
 * - 비문자열 값은 즉시 거부하고, 2개 이상 별칭이 동시 제공되면 정규화 값이 완전히 일치해야 한다.
 * @param {Record<string, unknown>} obj
 * @param {readonly string[]} keys
 * @param {{ allowSingleEmpty?: boolean }} [options]
 * @returns {{ ok: boolean, value: string, present: boolean, reason: string | null }}
 */
function parseStrictFingerprintAliasGroup(obj, keys, options = {}) {
  const allowSingleEmpty = Boolean(options.allowSingleEmpty);
  /** @type {string[]} */
  const seen = [];
  let providedCount = 0;
  for (const key of keys) {
    if (!Object.hasOwn(obj, key) || obj[key] === undefined) continue;
    const val = obj[key];
    if (val === null) {
      if (allowSingleEmpty) {
        providedCount += 1;
        seen.push("");
        continue;
      }
      return { ok: false, value: "", present: true, reason: "invalid_fingerprint_type" };
    }
    if (typeof val !== "string") {
      return { ok: false, value: "", present: true, reason: "invalid_fingerprint_type" };
    }
    providedCount += 1;
    const norm = val.trim().toLowerCase();
    seen.push(norm);
  }
  if (providedCount === 0) {
    return { ok: true, value: "", present: false, reason: null };
  }
  if (providedCount === 1 && seen[0] === "") {
    if (allowSingleEmpty) {
      return { ok: true, value: "", present: false, reason: null };
    }
    return { ok: false, value: "", present: true, reason: "empty_fingerprint" };
  }
  if (seen.some((v) => !v)) {
    return { ok: false, value: "", present: true, reason: "conflicting_fingerprint_aliases" };
  }
  for (let i = 1; i < seen.length; i += 1) {
    if (seen[i] !== seen[0]) {
      return { ok: false, value: "", present: true, reason: "conflicting_fingerprint_aliases" };
    }
  }
  return { ok: true, value: seen[0], present: true, reason: null };
}

/**
 * 단일 PR 항목 객체(`{ prNumber|number|pr, headSha|sha, patchId|patch_id }`)를 별칭 충돌·원시 타입 손상 없이 엄격 파싱한다(R4 Major 2 · R5 Major 1).
 * @param {unknown} item
 * @param {{ allowNumericString?: boolean }} [options]
 * @returns {{ ok: boolean, entry: { prNumber: number, headSha: string, patchId: string } | null, reason: string | null }}
 */
function parseStrictPrEntryObject(item, options = {}) {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    return { ok: false, entry: null, reason: "invalid_pr_entry" };
  }
  const obj = /** @type {Record<string, unknown>} */ (item);
  const prInfo = parseStrictPrNumberAliasGroup(obj, ["prNumber", "number", "pr"], options);
  if (!prInfo.ok || !prInfo.present || prInfo.value === null) {
    return { ok: false, entry: null, reason: prInfo.reason || "missing_pr_number" };
  }
  const shaInfo = parseStrictFingerprintAliasGroup(obj, ["headSha", "sha"], { allowSingleEmpty: true });
  if (!shaInfo.ok) {
    return { ok: false, entry: null, reason: shaInfo.reason };
  }
  const patchInfo = parseStrictFingerprintAliasGroup(obj, ["patchId", "patch_id"], {
    allowSingleEmpty: true,
  });
  if (!patchInfo.ok) {
    return { ok: false, entry: null, reason: patchInfo.reason };
  }
  return {
    ok: true,
    entry: {
      prNumber: prInfo.value,
      headSha: shaInfo.value,
      patchId: patchInfo.value,
    },
    reason: null,
  };
}

/**
 * 감사 증거 객체(`auditRec`)의 `auditedPrs` 배열과 단일 참조(`auditedHeadSha`/`auditedPatchId`/`prNumber`)를
 * 엄격 검증·교차 대조한다(R3 Major 3 · R4 Major 2 · Minor 1 · R5 Major 1).
 * - 감사 증거의 PR 번호는 원시 양의 안전 정수(`typeof v === "number"`)만 허용해 숫자 문자열·배열·객체 강제 변환과 `TypeError`를 원천 차단한다.
 * - `auditedPrs` 항목 및 단일 참조 내 별칭(`prNumber`/`number`/`pr`, `headSha`/`sha`, `patchId`/`patch_id`)이
 *   2개 이상 동시 제공되면 전수 검사해 타입 무효·값 충돌 시 즉시 거부한다.
 * - `auditedPrs`와 단일 참조가 모두 제공된 경우 상호 및 `targetEntries`와 모두 일치해야 한다.
 * @param {Record<string, any>} auditRec
 * @param {Array<{ prNumber: number, headSha: string, patchId: string }>} targetEntries
 * @returns {{ ok: boolean, entries: Array<{ prNumber: number, headSha: string, patchId: string }>, reason: string | null }}
 */
function resolveStrictAuditedEntries(auditRec, targetEntries) {
  const auditPrNumOpts = { allowNumericString: false };
  const hasAuditedPrsProp = auditRec.auditedPrs !== undefined && auditRec.auditedPrs !== null;
  if (hasAuditedPrsProp && !Array.isArray(auditRec.auditedPrs)) {
    return { ok: false, entries: [], reason: "audited_prs_invalid" };
  }
  const hasAuditedPrs = Array.isArray(auditRec.auditedPrs);

  const singlePrInfo = parseStrictPrNumberAliasGroup(
    auditRec,
    ["prNumber", "number", "pr"],
    auditPrNumOpts
  );
  if (!singlePrInfo.ok) {
    return { ok: false, entries: [], reason: singlePrInfo.reason || "invalid_pr_number" };
  }
  const singleShaInfo = parseStrictFingerprintAliasGroup(
    auditRec,
    ["auditedHeadSha", "headSha", "sha"],
    { allowSingleEmpty: false }
  );
  if (!singleShaInfo.ok) {
    return { ok: false, entries: [], reason: singleShaInfo.reason || "audited_single_ref_invalid" };
  }
  const singlePatchInfo = parseStrictFingerprintAliasGroup(
    auditRec,
    ["auditedPatchId", "patchId", "patch_id"],
    { allowSingleEmpty: false }
  );
  if (!singlePatchInfo.ok) {
    return { ok: false, entries: [], reason: singlePatchInfo.reason || "audited_single_ref_invalid" };
  }

  const hasSingleRef = singleShaInfo.present || singlePatchInfo.present;
  if (!hasAuditedPrs && !hasSingleRef) {
    return { ok: false, entries: [], reason: "audited_prs_missing" };
  }

  /** @type {Array<{ prNumber: number, headSha: string, patchId: string }>} */
  let auditedEntries = [];
  if (hasAuditedPrs) {
    /** @type {Set<number>} */
    const seenPrNums = new Set();
    for (const rawItem of auditRec.auditedPrs) {
      const parsedItem = parseStrictPrEntryObject(rawItem, auditPrNumOpts);
      if (!parsedItem.ok || !parsedItem.entry) {
        return { ok: false, entries: [], reason: parsedItem.reason || "audited_prs_duplicate_or_invalid" };
      }
      if (!parsedItem.entry.headSha && !parsedItem.entry.patchId) {
        return { ok: false, entries: [], reason: "audited_pr_fingerprint_missing" };
      }
      if (seenPrNums.has(parsedItem.entry.prNumber)) {
        return { ok: false, entries: [], reason: "audited_prs_duplicate_or_invalid" };
      }
      seenPrNums.add(parsedItem.entry.prNumber);
      auditedEntries.push(parsedItem.entry);
    }
    auditedEntries.sort((a, b) => a.prNumber - b.prNumber);
    if (!matchesExactPrEntries(targetEntries, auditedEntries)) {
      return { ok: false, entries: [], reason: "audited_pr_fingerprint_mismatch" };
    }
  }

  if (hasSingleRef || (hasAuditedPrs && singlePrInfo.present)) {
    if (targetEntries.length !== 1) {
      return { ok: false, entries: [], reason: "audited_single_ref_on_multi_pr" };
    }
    const targetPrNum = targetEntries[0].prNumber;
    if (singlePrInfo.present && singlePrInfo.value !== targetPrNum) {
      return { ok: false, entries: [], reason: "audited_pr_number_mismatch" };
    }
    if (hasSingleRef) {
      const singleEntries = [
        {
          prNumber: targetPrNum,
          headSha: singleShaInfo.value,
          patchId: singlePatchInfo.value,
        },
      ];
      if (!matchesExactPrEntries(targetEntries, singleEntries)) {
        return { ok: false, entries: [], reason: "audited_pr_fingerprint_mismatch" };
      }
      if (hasAuditedPrs) {
        if (!matchesExactPrEntries(auditedEntries, singleEntries)) {
          return { ok: false, entries: [], reason: "audited_pr_fingerprint_conflict" };
        }
        const arrEntry = auditedEntries[0];
        const singleEntry = singleEntries[0];
        if (
          singleEntry.headSha &&
          arrEntry.headSha &&
          (singleEntry.headSha.length < 7 ||
            arrEntry.headSha.length < 7 ||
            (!singleEntry.headSha.startsWith(arrEntry.headSha) &&
              !arrEntry.headSha.startsWith(singleEntry.headSha)))
        ) {
          return { ok: false, entries: [], reason: "audited_pr_fingerprint_conflict" };
        }
        if (
          singleEntry.patchId &&
          arrEntry.patchId &&
          (singleEntry.patchId.length < 7 ||
            arrEntry.patchId.length < 7 ||
            (!singleEntry.patchId.startsWith(arrEntry.patchId) &&
              !arrEntry.patchId.startsWith(singleEntry.patchId)))
        ) {
          return { ok: false, entries: [], reason: "audited_pr_fingerprint_conflict" };
        }
      } else {
        auditedEntries = singleEntries;
      }
    }
  }

  return { ok: true, entries: auditedEntries, reason: null };
}

/** 동일 가문 Google 모델 식별자의 `provider|model` 표기에서 허용되는 프로바이더 집합(Major E) */
const ALLOWED_GOOGLE_MODEL_PROVIDERS = Object.freeze(new Set(["antigravity", "google"]));

/**
 * 모델 식별 문자열에서 Gemini 서브모델 패밀리(`"carbon"` | `"neon"` | `"helium"` | `"hydrogen"` | `"argon"` | `null`)를 추출한다.
 * - 레거시 접미형(`gemini-pro-orchestrator-high` 등)을 `audit-dispatch.mjs`와 동일하게 `carbon`으로 판별한다.
 * - `"|"` 분할 세그먼트가 3개 이상이거나, 빈 세그먼트가 포함되거나, 2개 세그먼트에서 프로바이더가
 *   `antigravity`/`google` 외 값(예: `codex|gemini-4-carbon-high`, `claude|gemini-4-carbon-high`)이거나,
 *   전체 문자열에 비Google 모델 키워드가 섞이거나, 복수 서브모델이 동시 매칭되면 `submodel: null`로 Fail-Closed 거부한다(Major E).
 * @param {unknown} rawModel
 * @returns {{ normalizedModel: string, submodel: "carbon" | "neon" | "helium" | "hydrogen" | "argon" | null, nonGoogle: boolean }}
 */
function parseGateGeminiModel(rawModel) {
  if (typeof rawModel !== "string") {
    return { normalizedModel: "", submodel: null, nonGoogle: false };
  }
  const stripped = rawModel
    .trim()
    .replace(/^author[-_\s]*agent\s*:\s*/i, "")
    .trim()
    .toLowerCase();
  if (!stripped) {
    return { normalizedModel: "", submodel: null, nonGoogle: false };
  }
  // R3 Major 4: 밑줄(_)·숫자 연결 표기(claude_gemini-4-carbon-high, gemini-4-carbon-high_openai 등)도 경계로 판별한다.
  const wholeNonGoogle = /(?<![a-z])(?:claude|anthropic|codex|openai|gpt|astra)(?![a-z])/i.test(stripped);
  const segments = stripped.split("|").map((seg) => seg.trim());
  if (segments.length > 2 || segments.some((seg) => !seg)) {
    return { normalizedModel: "", submodel: null, nonGoogle: wholeNonGoogle };
  }
  if (segments.length === 2 && !ALLOWED_GOOGLE_MODEL_PROVIDERS.has(segments[0])) {
    return { normalizedModel: "", submodel: null, nonGoogle: wholeNonGoogle || true };
  }
  const modelPart = segments.length === 2 ? segments[1] : segments[0];
  if (wholeNonGoogle) {
    return { normalizedModel: modelPart, submodel: null, nonGoogle: true };
  }
  /** @type {Array<"carbon" | "neon" | "helium" | "hydrogen" | "argon">} */
  const matched = [];
  if (modelPart.includes("gemini-pro-orchestrator") || modelPart.includes("carbon")) {
    matched.push("carbon");
  }
  if (modelPart.includes("neon")) {
    matched.push("neon");
  }
  if (/(?:^|[-_\s(])helium(?:$|[-_\s)])/i.test(modelPart)) {
    matched.push("helium");
  }
  if (modelPart.includes("hydrogen")) {
    matched.push("hydrogen");
  }
  if (modelPart.includes("argon")) {
    matched.push("argon");
  }
  return {
    normalizedModel: modelPart,
    submodel: matched.length === 1 ? matched[0] : null,
    nonGoogle: false,
  };
}

/**
 * 여러 후보 필드에서 유효한(trim 후 비어 있지 않은) 모델 식별자를 엄격 선별하고 상충 여부를 검사한다(M4).
 * - 공백 문자열(`" "`)은 유효 값으로 채택하지 않고 건너뛰어 후속 유효 필드가 가려지지 않도록 한다.
 * - 문자열이 아닌 손상 값 또는 서로 다른 모델/서브모델 간 상충이 있으면 `ok: false`로 Fail-Closed 거부한다.
 * @param {unknown[]} candidates
 * @returns {{
 *   ok: boolean,
 *   model: string | null,
 *   parsed: ReturnType<typeof parseGateGeminiModel> | null,
 *   reason: string | null,
 * }}
 */
function resolveStrictGeminiModelCandidates(candidates) {
  /** @type {Array<{ raw: string, parsed: ReturnType<typeof parseGateGeminiModel> }>} */
  const valid = [];
  for (const cand of candidates) {
    if (cand === undefined || cand === null) continue;
    if (typeof cand !== "string") {
      return { ok: false, model: null, parsed: null, reason: "invalid_model_type" };
    }
    const trimmed = cand.trim();
    if (!trimmed) continue;
    valid.push({ raw: trimmed, parsed: parseGateGeminiModel(trimmed) });
  }
  if (valid.length === 0) {
    return { ok: false, model: null, parsed: null, reason: "missing_model" };
  }
  const primary = valid[0];
  if (primary.parsed.nonGoogle || !primary.parsed.submodel) {
    return { ok: false, model: primary.raw, parsed: primary.parsed, reason: "unidentifiable_submodel" };
  }
  for (let i = 1; i < valid.length; i += 1) {
    const cur = valid[i];
    if (cur.parsed.nonGoogle || !cur.parsed.submodel) {
      return { ok: false, model: cur.raw, parsed: cur.parsed, reason: "unidentifiable_submodel" };
    }
    if (
      cur.parsed.submodel !== primary.parsed.submodel ||
      cur.parsed.normalizedModel !== primary.parsed.normalizedModel
    ) {
      return { ok: false, model: primary.raw, parsed: primary.parsed, reason: "conflicting_model_metadata" };
    }
  }
  return { ok: true, model: primary.raw, parsed: primary.parsed, reason: null };
}

/**
 * 작성자 모델과 감사자 모델이 동일 Gemini 서브모델 셀프 리뷰인지 판별한다.
 * @param {unknown} authorModel
 * @param {unknown} reviewerModel
 * @returns {boolean}
 */
function isSameGeminiSubmodelReview(authorModel, reviewerModel) {
  const a = parseGateGeminiModel(authorModel);
  const r = parseGateGeminiModel(reviewerModel);
  if (!a.normalizedModel || !r.normalizedModel) return false;
  if (a.submodel && r.submodel && a.submodel === r.submodel) return true;
  return a.normalizedModel === r.normalizedModel;
}

/**
 * 동일 가문 경보 직행 체크리스트가 표준 4항목 상수와 바이트 단위로 일치하는지 검증한다(Minor 1).
 * @param {unknown} list
 * @returns {boolean}
 */
function isExactDegradedChecklist(list) {
  return (
    Array.isArray(list) &&
    list.length === DEGRADED_SAME_FAMILY_COUNTERARGUMENT_CHECKLIST.length &&
    list.every((item, idx) => item === DEGRADED_SAME_FAMILY_COUNTERARGUMENT_CHECKLIST[idx])
  );
}

/**
 * 비금융·비보안 `sameFamilyFallback === true` 전용 경보 직행(`DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED`)
 * 8대 Fail-Closed 적격 조건을 엄격 검증한다.
 * 하나라도 미충족 시 `eligible: false`를 반환해 `RUN_ADVISORY_PANEL_LOCKED`(2인 블라인드 패널)로 강제 회부한다.
 *
 * @param {{
 *   sameFamilyFallback?: unknown,
 *   sameFamilyAuditPassed?: unknown,
 *   independentHeteroAuditPassed?: unknown,
 *   destructiveMigration?: unknown,
 *   multiPrStackConflict?: unknown,
 *   auditDisagreement?: unknown,
 *   riskClass?: unknown,
 *   files?: unknown,
 *   project?: unknown,
 *   repo?: unknown,
 *   canonicalRepoKey?: unknown,
 *   profilesDir?: string,
 *   sameFamilyAudit?: unknown,
 *   heteroAudit?: unknown,
 *   authorModel?: unknown,
 *   authorAgent?: unknown,
 *   reviewerModel?: unknown,
 *   entries?: Array<{ prNumber: number, headSha: string, patchId: string }>,
 * }} params
 * @returns {{
 *   eligible: boolean,
 *   prCount: number,
 *   riskClass: string | null,
 *   derivedRiskClass: string | null,
 *   riskClassOverridden: boolean,
 *   matchedCriticalFiles: string[],
 *   reviewerFamily: string | null,
 *   authorModel: string | null,
 *   reviewerModel: string | null,
 *   citationVerified: boolean,
 *   citationRequired: true,
 *   citationStatus: "verified" | "waived_by_policy" | "missing" | "contradictory" | "invalid",
 *   warningTag: string,
 *   counterargumentChecklist: string[],
 *   rejectReason: string | null,
 * }}
 */
export function evaluateDegradedSameFamilyFastTrackEligibility(params) {
  const baseFail = (overrides = {}) => ({
    eligible: false,
    prCount: 0,
    riskClass: null,
    derivedRiskClass: null,
    riskClassOverridden: false,
    matchedCriticalFiles: [],
    reviewerFamily: null,
    authorModel: null,
    reviewerModel: null,
    citationVerified: false,
    citationRequired: true,
    citationStatus: "missing",
    warningTag: DEGRADED_SAME_FAMILY_WARNING_TAG,
    counterargumentChecklist: [...DEGRADED_SAME_FAMILY_COUNTERARGUMENT_CHECKLIST],
    rejectReason: null,
    ...overrides,
  });

  if (!params || typeof params !== "object" || Array.isArray(params)) {
    return baseFail({ citationStatus: "invalid", rejectReason: "invalid_params" });
  }

  const projectInfo = resolveStrictCanonicalProjectKey(
    {
      project: params.project,
      repo: params.repo,
      canonicalRepoKey: params.canonicalRepoKey,
      repoNamespace: params.repoNamespace,
    },
    params.extraProjectSources
  );

  const pathRisk = deriveRiskClassFromFiles(params.files, {
    project: params.project,
    repo: params.repo,
    canonicalRepoKey: params.canonicalRepoKey,
    repoNamespace: params.repoNamespace,
    extraProjectSources: params.extraProjectSources,
    callerRiskClass: params.riskClass,
    profilesDir: params.profilesDir,
  });
  const riskMetaFields = {
    riskClass: pathRisk.effectiveRiskClass,
    derivedRiskClass: pathRisk.derivedRiskClass,
    riskClassOverridden: pathRisk.riskClassOverridden,
    matchedCriticalFiles: pathRisk.matchedCriticalFiles,
  };

  // 조건 1: strict boolean 4종 플래그 (sameFamilyFallback===true 및 3종 위험 플래그 명시적 false)
  if (
    params.sameFamilyFallback !== true ||
    params.destructiveMigration !== false ||
    params.multiPrStackConflict !== false ||
    params.auditDisagreement !== false
  ) {
    return baseFail({ ...riskMetaFields, rejectReason: "safety_flags_not_satisfied" });
  }

  // 조건 2: 1R 감사 통과 명시 (sameFamilyAuditPassed === false 또는 비불리언 손상값 거부)
  if (
    params.sameFamilyAuditPassed !== undefined &&
    params.sameFamilyAuditPassed !== null &&
    typeof params.sameFamilyAuditPassed !== "boolean"
  ) {
    return baseFail({ ...riskMetaFields, rejectReason: "invalid_same_family_audit_passed" });
  }
  const auditPassed =
    (params.sameFamilyAuditPassed === true || params.independentHeteroAuditPassed === true) &&
    params.sameFamilyAuditPassed !== false;
  if (!auditPassed) {
    return baseFail({ ...riskMetaFields, rejectReason: "audit_not_passed" });
  }

  // 조건 3: files[] 필수 제공 및 금융·보안 핵심 경로 0건 (미제공/빈배열/비배열/트래버설/인코딩/대소문자 변형/상한 초과 100% 거부)
  if (
    pathRisk.provided !== true ||
    pathRisk.matchedCritical !== false ||
    pathRisk.matchedCriticalFiles.length !== 0
  ) {
    return baseFail({ ...riskMetaFields, rejectReason: "files_missing_or_critical" });
  }

  // 조건 4: 정규 프로젝트 키 엄격 확정(충돌·형식 오류·미해석 거부) 및 비차단 실효 위험 등급 (고위험 riskClass 하향 금지 유지)
  if (
    !projectInfo.ok ||
    !projectInfo.key ||
    !pathRisk.effectiveRiskClass ||
    FAST_TRACK_BLOCKED_RISK_CLASSES.has(pathRisk.effectiveRiskClass)
  ) {
    return baseFail({ ...riskMetaFields, rejectReason: "project_missing_or_blocked_risk_class" });
  }

  // 조건 5: 정규화 PR 목록(1 <= entries.length < 3) 및 모든 PR 7자 이상 유효 지문 필수
  const entries = Array.isArray(params.entries) ? params.entries : [];
  if (entries.length < 1 || entries.length >= 3) {
    return baseFail({ ...riskMetaFields, prCount: entries.length, rejectReason: "pr_count_out_of_range" });
  }
  if (entries.some((e) => e.patchId.length < 7 && e.headSha.length < 7)) {
    return baseFail({ ...riskMetaFields, prCount: entries.length, rejectReason: "missing_pr_fingerprint" });
  }

  // 조건 6: 1R 동일 가문 감사 증거(sameFamilyAudit ?? heteroAudit) 엄격 검증
  const audit = params.sameFamilyAudit ?? params.heteroAudit;
  if (!audit || typeof audit !== "object" || Array.isArray(audit)) {
    return baseFail({
      ...riskMetaFields,
      prCount: entries.length,
      citationStatus: "invalid",
      rejectReason: "missing_audit_evidence",
    });
  }
  const auditRec = /** @type {Record<string, any>} */ (audit);
  const reviewerFamily =
    typeof auditRec.reviewerFamily === "string" ? auditRec.reviewerFamily.trim().toLowerCase() : "";
  const verdict = typeof auditRec.verdict === "string" ? auditRec.verdict.trim().toUpperCase() : "";

  // M4: 공백 문자열을 건너뛰고 유효한 작성자/감사자 모델 식별자를 선별하며, 누락·상충·서브모델 판별 불가 시 패널 회부
  const authorModelInfo = resolveStrictGeminiModelCandidates([
    auditRec.authorModel,
    auditRec.authorAgent,
    params.authorModel,
    params.authorAgent,
  ]);
  const reviewerModelInfo = resolveStrictGeminiModelCandidates([
    auditRec.reviewerModel,
    auditRec.model,
    params.reviewerModel,
  ]);
  const authorModel = authorModelInfo.model;
  const reviewerModel = reviewerModelInfo.model;

  // M5: 동일 가문 경보 직행에서는 원본 citationVerified === true가 필수이며 waived_by_policy·면제 힌트는 대체 필드 유무와 무관하게 무조건 거부
  const rawCitationStatus = auditRec.citationStatus;
  const normalizedRawCitationStatus =
    typeof rawCitationStatus === "string" ? rawCitationStatus.trim().toLowerCase() : null;
  const hasInvalidOrWaivedCitationStatus =
    rawCitationStatus !== undefined &&
    (typeof rawCitationStatus !== "string" || normalizedRawCitationStatus !== "verified");
  const hasWaiverHint =
    auditRec.citationRequired === false ||
    auditRec.citationsRequired === false ||
    auditRec.waiveEvidenceCitation === true;
  const hasExplicitTopCitationVerified = auditRec.citationVerified === true;

  const citationEval = evaluateHeteroAuditCitation(auditRec, { requireEvidenceCitation: true });
  const strictCitationVerified =
    !hasInvalidOrWaivedCitationStatus &&
    !hasWaiverHint &&
    hasExplicitTopCitationVerified &&
    citationEval.satisfied === true &&
    citationEval.citationVerified === true;
  const citationFields = {
    citationVerified: strictCitationVerified,
    citationRequired: true,
    citationStatus: hasInvalidOrWaivedCitationStatus
      ? normalizedRawCitationStatus === "waived_by_policy"
        ? "waived_by_policy"
        : "contradictory"
      : hasWaiverHint
        ? "contradictory"
        : !hasExplicitTopCitationVerified
          ? citationEval.citationStatus === "contradictory"
            ? "contradictory"
            : "missing"
          : citationEval.citationStatus,
  };

  if (
    reviewerFamily !== "google" ||
    (auditRec.sameFamilyFallback !== undefined && auditRec.sameFamilyFallback !== true)
  ) {
    return baseFail({
      ...riskMetaFields,
      prCount: entries.length,
      reviewerFamily: reviewerFamily || null,
      authorModel,
      reviewerModel,
      ...citationFields,
      rejectReason: "invalid_same_family_reviewer_metadata",
    });
  }

  if (!authorModelInfo.ok || !reviewerModelInfo.ok) {
    return baseFail({
      ...riskMetaFields,
      prCount: entries.length,
      reviewerFamily,
      authorModel,
      reviewerModel,
      ...citationFields,
      rejectReason:
        authorModelInfo.reason === "conflicting_model_metadata" ||
        reviewerModelInfo.reason === "conflicting_model_metadata"
          ? "conflicting_model_metadata"
          : "missing_or_unidentifiable_model_metadata",
    });
  }

  if (isSameGeminiSubmodelReview(authorModel, reviewerModel)) {
    return baseFail({
      ...riskMetaFields,
      prCount: entries.length,
      reviewerFamily,
      authorModel,
      reviewerModel,
      ...citationFields,
      rejectReason: "same_gemini_submodel_self_review",
    });
  }

  if (
    verdict !== "PASS" ||
    auditRec.blocker !== 0 ||
    auditRec.major !== 0 ||
    !strictCitationVerified
  ) {
    return baseFail({
      ...riskMetaFields,
      prCount: entries.length,
      reviewerFamily,
      authorModel,
      reviewerModel,
      ...citationFields,
      rejectReason: "audit_verdict_or_citation_failed",
    });
  }

  const auditedCheck = resolveStrictAuditedEntries(auditRec, entries);
  if (!auditedCheck.ok) {
    return baseFail({
      ...riskMetaFields,
      prCount: entries.length,
      reviewerFamily,
      authorModel,
      reviewerModel,
      ...citationFields,
      rejectReason: auditedCheck.reason || "audited_pr_fingerprint_mismatch",
    });
  }

  return {
    eligible: true,
    prCount: entries.length,
    ...riskMetaFields,
    reviewerFamily,
    authorModel,
    reviewerModel,
    ...citationFields,
    warningTag: DEGRADED_SAME_FAMILY_WARNING_TAG,
    counterargumentChecklist: [...DEGRADED_SAME_FAMILY_COUNTERARGUMENT_CHECKLIST],
    rejectReason: null,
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
      files: options?.files,
      project: options?.project,
      repo: options?.repo,
      canonicalRepoKey: options?.canonicalRepoKey,
      repoNamespace: options?.repoNamespace,
      extraProjectSources: options?.extraProjectSources,
      profilesDir: options?.profilesDir,
      heteroAudit: options?.heteroAudit,
      entries,
    });
    const pathMeta =
      fastTrackCheck.derivedRiskClass !== null
        ? {
            derivedRiskClass: fastTrackCheck.derivedRiskClass,
            riskClassOverridden: fastTrackCheck.riskClassOverridden,
          }
        : {};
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
        effectiveRiskClass: fastTrackCheck.riskClass,
        reviewerFamily: fastTrackCheck.reviewerFamily ?? null,
        ...pathMeta,
      };
    }

    const degradedCheck = evaluateDegradedSameFamilyFastTrackEligibility({
      sameFamilyFallback: options?.sameFamilyFallback,
      sameFamilyAuditPassed: options?.sameFamilyAuditPassed,
      independentHeteroAuditPassed: options?.independentHeteroAuditPassed,
      destructiveMigration: options?.destructiveMigration,
      multiPrStackConflict: options?.multiPrStackConflict,
      auditDisagreement: options?.auditDisagreement,
      riskClass: options?.riskClass,
      files: options?.files,
      project: options?.project,
      repo: options?.repo,
      canonicalRepoKey: options?.canonicalRepoKey,
      repoNamespace: options?.repoNamespace,
      extraProjectSources: options?.extraProjectSources,
      profilesDir: options?.profilesDir,
      sameFamilyAudit: options?.sameFamilyAudit,
      heteroAudit: options?.heteroAudit,
      authorModel: options?.authorModel,
      authorAgent: options?.authorAgent,
      reviewerModel: options?.reviewerModel,
      entries,
    });
    if (degradedCheck.eligible) {
      const degradedPathMeta =
        degradedCheck.derivedRiskClass !== null
          ? {
              derivedRiskClass: degradedCheck.derivedRiskClass,
              riskClassOverridden: degradedCheck.riskClassOverridden,
            }
          : pathMeta;
      return {
        route: "DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED",
        tier: "TIER_2",
        gateTier: "TIER_2",
        category,
        reason: `${DEGRADED_SAME_FAMILY_WARNING_TAG} 비금융·비보안(${degradedCheck.riskClass}) PR ${degradedCheck.prCount}건의 동일 가문(google) 1R 폴백 감사 PASS(Blocker 0·Major 0·지문·근거 인용 일치) 및 8대 Fail-Closed 안전 조건 충족 — Track A 2인 블라인드 패널 대신 경보 직행(소유자 최종 승인 TIER_2 잠금·반론 체크리스트 첨부)`,
        requiresUserApproval: true,
        autoApproved: false,
        runBlindPanel: false,
        devilAdvocateOnly: true,
        panels: null,
        degradedSameFamilyAudit: true,
        warningTag: DEGRADED_SAME_FAMILY_WARNING_TAG,
        counterargumentChecklist: [...DEGRADED_SAME_FAMILY_COUNTERARGUMENT_CHECKLIST],
        effectiveRiskClass: degradedCheck.riskClass,
        reviewerFamily: "google",
        ...(degradedCheck.reviewerModel ? { reviewerModel: degradedCheck.reviewerModel } : {}),
        ...(degradedCheck.authorModel ? { authorModel: degradedCheck.authorModel } : {}),
        ...degradedPathMeta,
      };
    }

    return {
      route: "RUN_ADVISORY_PANEL_LOCKED",
      tier: "TIER_2",
      category,
      reason:
        fastTrackCheck.riskClassOverridden
          ? `경로 기반 Fail-Closed 승격(${fastTrackCheck.derivedRiskClass}) 감지 — 호출자 riskClass 무시, Track A 2인 블라인드 패널 필수 유지(소유자 최종 승인 TIER_2 잠금)`
          : "Track A 사전 심사(Hard Gate 잠금 유지) — 자동 승인 영구 금지, Gemini 4 (Carbon/Neon) + Codex GPT-6.3-Astra · 무료 3P Claude Opus 5.5 블라인드 권장안과 반대 논거를 요약해 소유자 최종 승인에 회부",
      requiresUserApproval: true,
      runBlindPanel: true,
      devilAdvocateOnly: true,
      panels: PANEL_PROFILES,
      ...pathMeta,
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

/** 정규 `owner/repo` 저장소 키 엄격 패턴 */
const STRICT_CANONICAL_REPO_KEY_RE =
  /^[a-z0-9][a-z0-9._-]{0,63}\/[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * 단일 프로젝트/저장소 필드를 엄격 검증해 정규 `owner/repo` 키로 해석한다(M1).
 * @param {unknown} rawVal
 * @returns {{ ok: true, key: string } | { ok: false, reason: string }}
 */
function parseStrictCanonicalProjectField(rawVal) {
  if (typeof rawVal !== "string") {
    return { ok: false, reason: "invalid_project_type" };
  }
  const trimmed = rawVal
    .trim()
    .toLowerCase()
    .replace(/^github:/, "")
    .replace(/\.git$/, "");
  if (!trimmed) {
    return { ok: false, reason: "empty_project_key" };
  }
  if (Object.hasOwn(KNOWN_PROJECT_ALIASES, trimmed)) {
    return { ok: true, key: KNOWN_PROJECT_ALIASES[trimmed] };
  }
  if (trimmed.includes("..") || !STRICT_CANONICAL_REPO_KEY_RE.test(trimmed)) {
    return { ok: false, reason: "malformed_project_key" };
  }
  return { ok: true, key: trimmed };
}

/**
 * 레코드(및 선택적 추가 소스 배열)의 모든 프로젝트·저장소 필드(`canonicalRepoKey`, `project`, `repo`, `repoNamespace`)를
 * 덮어쓰기 없이 합집합으로 수집해 엄격 검증하고 상호 충돌·형식 오류·미해석을 Fail-Closed 판별한다(M1 · Major A).
 * @param {unknown} rec
 * @param {unknown[]} [extraSources]
 * @returns {{ ok: boolean, key: string, conflict: boolean, invalid: boolean, missing: boolean, reason: string | null }}
 */
export function resolveStrictCanonicalProjectKey(rec, extraSources = []) {
  if (!rec || typeof rec !== "object" || Array.isArray(rec)) {
    return { ok: false, key: "", conflict: false, invalid: true, missing: false, reason: "invalid_record" };
  }
  const fields = ["canonicalRepoKey", "project", "repo", "repoNamespace"];
  /** @type {Array<Record<string, unknown>>} */
  const sources = [/** @type {Record<string, unknown>} */ (rec)];
  if (Array.isArray(extraSources)) {
    for (const src of extraSources) {
      if (src === undefined || src === null) continue;
      if (typeof src !== "object" || Array.isArray(src)) {
        return { ok: false, key: "", conflict: false, invalid: true, missing: false, reason: "invalid_record" };
      }
      sources.push(/** @type {Record<string, unknown>} */ (src));
    }
  }
  /** @type {string[]} */
  const resolvedKeys = [];
  for (const obj of sources) {
    for (const field of fields) {
      const val = obj[field];
      if (val === undefined || val === null) continue;
      const parsed = parseStrictCanonicalProjectField(val);
      if (!parsed.ok) {
        return { ok: false, key: "", conflict: false, invalid: true, missing: false, reason: parsed.reason };
      }
      resolvedKeys.push(parsed.key);
    }
  }
  if (resolvedKeys.length === 0) {
    return { ok: false, key: "", conflict: false, invalid: false, missing: true, reason: "missing_project_key" };
  }
  const first = resolvedKeys[0];
  for (let i = 1; i < resolvedKeys.length; i += 1) {
    if (resolvedKeys[i] !== first) {
      return {
        ok: false,
        key: "",
        conflict: true,
        invalid: false,
        missing: false,
        reason: "conflicting_project_keys",
      };
    }
  }
  return { ok: true, key: first, conflict: false, invalid: false, missing: false, reason: null };
}

/**
 * 레코드의 프로젝트·저장소 식별자를 정규 소문자 `owner/repo` 네임스페이스 키로 변환한다.
 * 비문자열·URL·후행 슬래시·상호 충돌 등 미확정 키는 빈 문자열(`""`)을 반환한다(M1 Fail-Closed).
 * @param {Record<string, any>} rec
 * @returns {string}
 */
export function normalizeCanonicalProjectKey(rec) {
  const resolved = resolveStrictCanonicalProjectKey(rec);
  return resolved.ok ? resolved.key : "";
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
export function normalizeAdvisoryPrRefs(obj, extraProjectSources = [], options = {}) {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) {
    return { project: "", entries: [], hasLegacyPrTextHint: false, invalid: false };
  }
  const prNumOpts = { allowNumericString: options?.allowNumericString === true };
  const rec = /** @type {Record<string, any>} */ (obj);
  const projectInfo = resolveStrictCanonicalProjectKey(rec, extraProjectSources);
  const project = projectInfo.ok ? projectInfo.key : "";
  /** @type {Map<number, { prNumber: number, headSha: string, patchId: string }>} */
  const map = new Map();

  const upsert = (prNum, sha, patchId) => {
    const n = parseStrictPositivePrNumber(prNum, prNumOpts);
    if (n === null) return false;
    const prev = map.get(n) || { prNumber: n, headSha: "", patchId: "" };
    const cleanSha = typeof sha === "string" ? sha.trim().toLowerCase() : "";
    const cleanPatch = typeof patchId === "string" ? patchId.trim().toLowerCase() : "";
    if (cleanSha) prev.headSha = cleanSha;
    if (cleanPatch) prev.patchId = cleanPatch;
    map.set(n, prev);
    return true;
  };

  if (rec.prs !== undefined && rec.prs !== null) {
    if (!Array.isArray(rec.prs)) {
      return { project, entries: [], hasLegacyPrTextHint: false, invalid: true };
    }
    /** @type {Set<number>} */
    const seenPrs = new Set();
    for (const item of rec.prs) {
      const parsedItem = parseStrictPrEntryObject(item, prNumOpts);
      if (!parsedItem.ok || !parsedItem.entry || seenPrs.has(parsedItem.entry.prNumber)) {
        return { project, entries: [], hasLegacyPrTextHint: false, invalid: true };
      }
      seenPrs.add(parsedItem.entry.prNumber);
      upsert(parsedItem.entry.prNumber, parsedItem.entry.headSha, parsedItem.entry.patchId);
    }
  }
  if (rec.prNumber !== undefined) {
    if (rec.prNumber !== null) {
      const topPrNum = parseStrictPositivePrNumber(rec.prNumber, prNumOpts);
      if (topPrNum === null) {
        return { project, entries: [], hasLegacyPrTextHint: false, invalid: true };
      }
      const topSha = parseStrictFingerprintAliasGroup(rec, ["headSha", "sha"], {
        allowSingleEmpty: true,
      });
      const topPatch = parseStrictFingerprintAliasGroup(rec, ["patchId", "patch_id"], {
        allowSingleEmpty: true,
      });
      if (!topSha.ok || !topPatch.ok) {
        return { project, entries: [], hasLegacyPrTextHint: false, invalid: true };
      }
      upsert(topPrNum, topSha.value, topPatch.value);
    }
  }
  if (rec.prNumbers !== undefined && rec.prNumbers !== null) {
    if (!Array.isArray(rec.prNumbers)) {
      return { project, entries: [], hasLegacyPrTextHint: false, invalid: true };
    }
    const shasObj = rec.headShas && typeof rec.headShas === "object" ? rec.headShas : {};
    const patchesObj = rec.patchIds && typeof rec.patchIds === "object" ? rec.patchIds : {};
    // R5 Major 2: prNumbers에 무효 항목이 하나라도 있으면 건너뛰어 스택을 축소하지 않고 전체 참조를 무효화한다.
    for (const rawN of rec.prNumbers) {
      const n = parseStrictPositivePrNumber(rawN, prNumOpts);
      if (n === null) {
        return { project, entries: [], hasLegacyPrTextHint: false, invalid: true };
      }
      const keyStr = String(n);
      const directSha = shasObj[keyStr];
      const prefixedSha = shasObj[`pr${keyStr}`];
      if (
        directSha !== undefined &&
        prefixedSha !== undefined &&
        (typeof directSha !== "string" ||
          typeof prefixedSha !== "string" ||
          directSha.trim().toLowerCase() !== prefixedSha.trim().toLowerCase())
      ) {
        return { project, entries: [], hasLegacyPrTextHint: false, invalid: true };
      }
      const directPatch = patchesObj[keyStr];
      const prefixedPatch = patchesObj[`pr${keyStr}`];
      if (
        directPatch !== undefined &&
        prefixedPatch !== undefined &&
        (typeof directPatch !== "string" ||
          typeof prefixedPatch !== "string" ||
          directPatch.trim().toLowerCase() !== prefixedPatch.trim().toLowerCase())
      ) {
        return { project, entries: [], hasLegacyPrTextHint: false, invalid: true };
      }
      upsert(n, directSha ?? prefixedSha ?? "", directPatch ?? prefixedPatch ?? "");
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

  return { project, entries, hasLegacyPrTextHint, invalid: false };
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

/** 원장 행의 최상위·stage3·gate 어느 사본에서도 캐시 적중을 영구 금지할 분열·오류 판정 값 집합(Major F) */
const CACHE_FORBIDDEN_SPLIT_OR_ERROR_VALUES = Object.freeze(
  new Set([
    "ESCALATE_OWNER_SPLIT",
    "DISAGREE_2",
    "MAJORITY_2_OF_3",
    "THREE_WAY_SPLIT",
    "SPLIT_3",
    "ERROR_FALLBACK_MANUAL",
    "NEED_FACT_CHECK",
    "FAST_PATH_SINGLE",
    "CACHED_ADVISORY_LOCKED",
  ])
);

/**
 * 원장 행의 복수 사본 문자열 필드를 전수 대조해 타입 손상·금지값·상호 모순이 없는 단일 값을 반환한다(Major F).
 * @param {unknown[]} rawValues
 * @returns {{ ok: boolean, unique: string | null }}
 */
function collectStrictLedgerStringCopies(rawValues) {
  /** @type {string[]} */
  const seen = [];
  for (const val of rawValues) {
    if (val === undefined || val === null) continue;
    if (typeof val !== "string") return { ok: false, unique: null };
    const trimmed = val.trim();
    if (!trimmed) return { ok: false, unique: null };
    if (CACHE_FORBIDDEN_SPLIT_OR_ERROR_VALUES.has(trimmed)) {
      return { ok: false, unique: null };
    }
    seen.push(trimmed);
  }
  if (seen.length === 0) return { ok: true, unique: null };
  const first = seen[0];
  for (let i = 1; i < seen.length; i += 1) {
    if (seen[i] !== first) return { ok: false, unique: null };
  }
  return { ok: true, unique: first };
}

/**
 * 원장 행의 복수 사본 불리언 필드를 전수 대조해 타입 손상·상호 모순이 없는 단일 불리언을 반환한다(Major F).
 * @param {unknown[]} rawValues
 * @returns {{ ok: boolean, unique: boolean | null }}
 */
function collectStrictLedgerBooleanCopies(rawValues) {
  /** @type {boolean[]} */
  const seen = [];
  for (const val of rawValues) {
    if (val === undefined || val === null) continue;
    if (typeof val !== "boolean") return { ok: false, unique: null };
    seen.push(val);
  }
  if (seen.length === 0) return { ok: true, unique: null };
  const first = seen[0];
  for (let i = 1; i < seen.length; i += 1) {
    if (seen[i] !== first) return { ok: false, unique: null };
  }
  return { ok: true, unique: first };
}

/**
 * 손상된 원장 행(`invalid: true` 또는 프로젝트 키 충돌/손상)이 현재 조회 대상(`target`)의
 * 프로젝트·PR 번호와 관련이 있거나 판별 불가한지 보수적으로 판별한다(R5 Major 3).
 * 관련 있거나 판별 불가이면 과거 행으로 건너뛰지 않고 즉시 캐시 스캔을 중단(`return null`)한다.
 * @param {Record<string, any>} rec
 * @param {ReturnType<typeof resolveStrictCanonicalProjectKey>} recProjectInfo
 * @param {{ project: string, entries: Array<{ prNumber: number, headSha: string, patchId: string }> }} target
 * @returns {boolean}
 */
function isCorruptLedgerRowRelevantToTarget(rec, recProjectInfo, target) {
  // 1) 프로젝트가 정상 해석됐고 명백히 타 저장소이면 현재 대상과 무관
  if (recProjectInfo.ok && recProjectInfo.key !== target.project) {
    return false;
  }
  // 충돌·형식 오류 프로젝트인 경우 해석 가능한 필드가 하나라도 있고 전부 타 저장소이며 손상 필드가 없으면 제외
  if (recProjectInfo.conflict) {
    const projectFields = ["canonicalRepoKey", "project", "repo", "repoNamespace"];
    let matchedTargetProject = false;
    for (const f of projectFields) {
      if (rec[f] === undefined || rec[f] === null) continue;
      const parsed = parseStrictCanonicalProjectField(rec[f]);
      if (parsed.ok && parsed.key === target.project) {
        matchedTargetProject = true;
        break;
      }
    }
    if (!matchedTargetProject) {
      return false;
    }
  }

  // 2) 원장 행이 언급한 모든 PR 번호(및 파싱 불가 손상 여부) 수집
  const targetPrNums = new Set(target.entries.map((e) => e.prNumber));
  /** @type {Set<number>} */
  const mentionedPrNums = new Set();
  let hasUnparseablePrRef = false;

  const inspectPrCandidate = (rawVal) => {
    if (rawVal === undefined) return;
    if (rawVal === null) {
      hasUnparseablePrRef = true;
      return;
    }
    const parsed = parseStrictPositivePrNumber(rawVal, { allowNumericString: true });
    if (parsed !== null) {
      mentionedPrNums.add(parsed);
    } else {
      hasUnparseablePrRef = true;
    }
  };

  inspectPrCandidate(rec.prNumber);
  if (rec.prs !== undefined && rec.prs !== null) {
    if (!Array.isArray(rec.prs)) {
      hasUnparseablePrRef = true;
    } else {
      for (const item of rec.prs) {
        if (!item || typeof item !== "object" || Array.isArray(item)) {
          hasUnparseablePrRef = true;
          continue;
        }
        let sawAnyPrKey = false;
        for (const k of ["prNumber", "number", "pr"]) {
          if (Object.hasOwn(item, k) && item[k] !== undefined) {
            sawAnyPrKey = true;
            inspectPrCandidate(item[k]);
          }
        }
        if (!sawAnyPrKey) hasUnparseablePrRef = true;
      }
    }
  }
  if (rec.prNumbers !== undefined && rec.prNumbers !== null) {
    if (!Array.isArray(rec.prNumbers)) {
      hasUnparseablePrRef = true;
    } else {
      for (const rawN of rec.prNumbers) {
        inspectPrCandidate(rawN);
      }
    }
  }
  for (const [k, v] of Object.entries(rec)) {
    const m = k.match(/^pr(\d+)HeadSha$/i);
    if (m && typeof v === "string") {
      mentionedPrNums.add(Number(m[1]));
    }
  }

  for (const prNum of mentionedPrNums) {
    if (targetPrNums.has(prNum)) return true;
  }
  return hasUnparseablePrRef || mentionedPrNums.size === 0;
}

/**
 * 결정 원장(파일 또는 디렉터리)에서 동일 PR(스택) + 버전 지문의 완료된 만장일치 Track A 판정을 조회한다.
 * `ESCALATE_OWNER_SPLIT`, `degradedPanel`, 불일치·오류 행은 절대 캐시 적중시키지 않는다.
 * `DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED` 행은 현재 요청도 `sameFamilyFallback === true`이고
 * `files[]` 비핵심 재검증을 통과할 때만 적중하며, 이종 쿼터 회복 후 일반 요청에는 절대 적중시키지 않는다.
 *
 * @param {Record<string, unknown>} inputState
 * @param {string} ledgerPath
 * @param {{
 *   profilesDir?: string,
 *   extraProjectSources?: unknown[],
 *   project?: unknown,
 *   repo?: unknown,
 *   canonicalRepoKey?: unknown,
 *   repoNamespace?: unknown,
 * }} [options]
 */
export function findCachedAdvisoryDecision(inputState, ledgerPath, options = {}) {
  if (!ledgerPath || !existsSync(ledgerPath)) return null;
  const extraProjectSources = [
    ...(Array.isArray(options?.extraProjectSources) ? options.extraProjectSources : []),
    ...(options &&
    (options.project !== undefined ||
      options.repo !== undefined ||
      options.canonicalRepoKey !== undefined ||
      options.repoNamespace !== undefined)
      ? [
          {
            project: options.project,
            repo: options.repo,
            canonicalRepoKey: options.canonicalRepoKey,
            repoNamespace: options.repoNamespace,
          },
        ]
      : []),
  ];
  const target = normalizeAdvisoryPrRefs(inputState, extraProjectSources);
  if (
    target.invalid ||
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
      if (!rec || typeof rec !== "object" || Array.isArray(rec)) continue;
      const recProjectInfo = resolveStrictCanonicalProjectKey(rec);
      const cand = normalizeAdvisoryPrRefs(rec, [], { allowNumericString: true });
      // R5 Major 3: 최신 원장 행이 별칭 충돌·항목 손상·프로젝트 키 충돌 등으로 무효화된 경우
      // 대상 프로젝트·PR과 관련 있거나 판별 불가이면 과거 행으로 건너뛰지 않고 즉시 캐시 스캔을 중단한다.
      if (cand.invalid || recProjectInfo.conflict || recProjectInfo.invalid) {
        if (isCorruptLedgerRowRelevantToTarget(rec, recProjectInfo, target)) {
          return null;
        }
        continue;
      }
      // 멀티프로젝트 격리: 양쪽 모두 정규 프로젝트 키가 명시되어 있고 정확히 일치할 때만 캐시 후보로 인정
      if (!target.project || !cand.project || target.project !== cand.project) continue;
      if (!matchesExactPrEntries(target.entries, cand.entries)) continue;

      // Fail-Closed: 구조 손상 또는 degradedPanel=true 최신 행은 과거 만장일치로 건너뛰지 않고 즉시 캐시 미스(null) 반환
      if (rec.stage3 !== undefined && rec.stage3 !== null && (typeof rec.stage3 !== "object" || Array.isArray(rec.stage3))) {
        return null;
      }
      if (rec.gate !== undefined && rec.gate !== null && (typeof rec.gate !== "object" || Array.isArray(rec.gate))) {
        return null;
      }
      const stage3Obj = rec.stage3 && typeof rec.stage3 === "object" ? rec.stage3 : null;
      const gateObj = rec.gate && typeof rec.gate === "object" ? rec.gate : null;
      const stage3 = stage3Obj ?? rec;

      const degradedPanelCopies = collectStrictLedgerBooleanCopies([
        rec.degradedPanel,
        stage3Obj?.degradedPanel,
      ]);
      if (!degradedPanelCopies.ok || degradedPanelCopies.unique === true) {
        return null;
      }

      // Major F: 최상위 필드(finalVerdict, verdict, consensus, route, sameFamilyFallback, degradedSameFamilyAudit)와
      // stage3.* / gate.* 사본을 전수 대조해 모순·분열·오류 값이 하나라도 존재하면 캐시 적중을 영구 차단한다.
      const verdictCopies = collectStrictLedgerStringCopies([
        stage3Obj?.verdict,
        rec.finalVerdict,
        rec.verdict,
      ]);
      const consensusCopies = collectStrictLedgerStringCopies([
        stage3Obj?.consensus,
        rec.consensus,
      ]);
      const routeCopies = collectStrictLedgerStringCopies([
        rec.route,
        gateObj?.route,
        stage3Obj?.route,
      ]);
      const sameFamilyFallbackCopies = collectStrictLedgerBooleanCopies([
        rec.sameFamilyFallback,
        stage3Obj?.sameFamilyFallback,
        gateObj?.sameFamilyFallback,
      ]);
      const degradedAuditCopies = collectStrictLedgerBooleanCopies([
        rec.degradedSameFamilyAudit,
        stage3Obj?.degradedSameFamilyAudit,
        gateObj?.degradedSameFamilyAudit,
      ]);
      if (
        !verdictCopies.ok ||
        !consensusCopies.ok ||
        !routeCopies.ok ||
        !sameFamilyFallbackCopies.ok ||
        !degradedAuditCopies.ok
      ) {
        return null;
      }

      const verdict = verdictCopies.unique;
      const consensus = consensusCopies.unique;
      const route = routeCopies.unique;
      const recSameFamilyFallback = sameFamilyFallbackCopies.unique;
      const recDegradedAudit = degradedAuditCopies.unique;
      const recBlockedRisk =
        FAST_TRACK_BLOCKED_RISK_CLASSES.has(String(rec.riskClass ?? "").trim().toLowerCase()) ||
        FAST_TRACK_BLOCKED_RISK_CLASSES.has(String(rec.derivedRiskClass ?? "").trim().toLowerCase());

      // M6: 원장 행에 동일 가문 직행 표시가 하나라도 있으면 절대 일반 만장일치/이종 캐시로 폴백하지 않고
      // 행 내부 판정·경보·체크리스트 정합성(Minor 1)과 현재 요청 적격성(M3)을 일괄 엄격 검증한다.
      const hasDegradedIndicator =
        recSameFamilyFallback === true ||
        recDegradedAudit === true ||
        verdict === "DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED" ||
        route === "DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED" ||
        consensus === "DEGRADED_SAME_FAMILY_AUDIT_PASS";

      if (hasDegradedIndicator) {
        const recordConsistent =
          verdict === "DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED" &&
          (route === null || route === "DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED") &&
          (consensus === null || consensus === "DEGRADED_SAME_FAMILY_AUDIT_PASS") &&
          recSameFamilyFallback === true &&
          recDegradedAudit !== false &&
          !recBlockedRisk;
        if (!recordConsistent) {
          return null;
        }

        // Minor 1: 원장에 기록된 모든 warningTag·counterargumentChecklist 사본이 고정 상수·4항목과 일치할 때만 적중
        const presentTags = [rec.warningTag, gateObj?.warningTag, stage3Obj?.warningTag].filter(
          (v) => v !== undefined
        );
        if (
          presentTags.length === 0 ||
          presentTags.some((t) => t !== DEGRADED_SAME_FAMILY_WARNING_TAG)
        ) {
          return null;
        }
        const presentChecklists = [
          gateObj?.counterargumentChecklist,
          rec.counterargumentChecklist,
          stage3Obj?.counterarguments,
        ].filter((v) => v !== undefined);
        if (
          presentChecklists.length === 0 ||
          presentChecklists.some((list) => !isExactDegradedChecklist(list))
        ) {
          return null;
        }

        // M3: 캐시 적중 전 현재 요청 자체의 8대 Fail-Closed 적격성을 선검증(실패한 감사·손상 플래그·쿼터 회복 시 미스)
        const curDegradedCheck = evaluateDegradedSameFamilyFastTrackEligibility({
          ...(inputState && typeof inputState === "object" ? inputState : {}),
          entries: target.entries,
          profilesDir: options?.profilesDir,
          extraProjectSources,
        });
        if (!curDegradedCheck.eligible) {
          return null;
        }

        return {
          cachedFromCaseId: rec.caseId || rec.case_id || null,
          cachedFromRoute: "DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED",
          loggedAtKst: rec.loggedAtKst || null,
          recommendedChoice: stage3.recommendedChoice ?? rec.recommendedChoice ?? null,
          mustHaveConditions: stage3.mustHaveConditions ?? rec.mustHaveConditions ?? [],
          counterarguments: [...DEGRADED_SAME_FAMILY_COUNTERARGUMENT_CHECKLIST],
          evidenceGaps: stage3.evidenceGaps ?? rec.evidenceGaps ?? [],
          degradedSameFamilyAudit: true,
          warningTag: DEGRADED_SAME_FAMILY_WARNING_TAG,
          counterargumentChecklist: [...DEGRADED_SAME_FAMILY_COUNTERARGUMENT_CHECKLIST],
        };
      }

      // Major D · Major F: 이종 단락(FAST_TRACK_OWNER_APPROVAL_LOCKED) 원장 행은 행 내부 정합성과
      // 현재 요청 자체의 이종 단락 적격성(evaluateAdvisoryFastTrackEligibility)을 모두 통과할 때만 캐시 적중한다.
      const hasFastTrackIndicator =
        verdict === "FAST_TRACK_OWNER_APPROVAL_LOCKED" ||
        route === "FAST_TRACK_OWNER_APPROVAL_LOCKED" ||
        consensus === "FAST_TRACK_HETERO_AUDIT_PASS";

      if (hasFastTrackIndicator) {
        const fastTrackRecordConsistent =
          verdict === "FAST_TRACK_OWNER_APPROVAL_LOCKED" &&
          (route === null || route === "FAST_TRACK_OWNER_APPROVAL_LOCKED") &&
          (consensus === null || consensus === "FAST_TRACK_HETERO_AUDIT_PASS") &&
          recSameFamilyFallback !== true &&
          recDegradedAudit !== true &&
          !recBlockedRisk;
        if (!fastTrackRecordConsistent) {
          return null;
        }

        const curFastTrackCheck = evaluateAdvisoryFastTrackEligibility({
          ...(inputState && typeof inputState === "object" ? inputState : {}),
          // Fail-Closed: 요청 본문(inputState)에 포함된 임의 trackAPolicy로 기본 인용 검증 정책을 우회하지 못하도록 차단한다.
          trackAPolicy: undefined,
          entries: target.entries,
          profilesDir: options?.profilesDir,
          extraProjectSources,
        });
        if (!curFastTrackCheck.eligible) {
          return null;
        }

        return {
          cachedFromCaseId: rec.caseId || rec.case_id || null,
          cachedFromRoute: "FAST_TRACK_OWNER_APPROVAL_LOCKED",
          loggedAtKst: rec.loggedAtKst || null,
          recommendedChoice: stage3.recommendedChoice ?? rec.recommendedChoice ?? null,
          mustHaveConditions: stage3.mustHaveConditions ?? rec.mustHaveConditions ?? [],
          counterarguments: stage3.counterarguments ?? rec.counterarguments ?? [],
          evidenceGaps: stage3.evidenceGaps ?? rec.evidenceGaps ?? [],
        };
      }

      const isUnanimousLocked =
        verdict === "LOCK_OWNER_APPROVAL_ONLY" &&
        consensus === "UNANIMOUS_2" &&
        (route === null || route === "LOCK_OWNER_APPROVAL_ONLY" || route === "RUN_ADVISORY_PANEL_LOCKED");

      if (!isUnanimousLocked) {
        return null;
      }

      return {
        cachedFromCaseId: rec.caseId || rec.case_id || null,
        cachedFromRoute: "LOCK_OWNER_APPROVAL_ONLY",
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
 * @param {{
 *   jevBin?: string,
 *   timeoutMs?: number,
 *   advisoryOnly?: boolean,
 *   ledgerPath?: string,
 *   appendLogDir?: string,
 *   profilesDir?: string,
 *   now?: Date,
 * }} [options]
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
  const appendLogDir =
    typeof options.appendLogDir === "string" && options.appendLogDir.trim()
      ? options.appendLogDir.trim()
      : null;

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
    // Major A: options 프로젝트 후보 키가 inputState 프로젝트 필드를 덮어써 충돌을 숨기지 않도록 합집합으로 병합 검증한다.
    const optionProjectSource = {
      project: options.project,
      repo: options.repo,
      canonicalRepoKey: options.canonicalRepoKey,
      repoNamespace: options.repoNamespace,
    };
    const extraProjectSources = [optionProjectSource];
    const mergedProjectInfo = resolveStrictCanonicalProjectKey(inputState, extraProjectSources);
    const prRefs = normalizeAdvisoryPrRefs(inputState, extraProjectSources);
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

    const readOptOrInput = (key) => (options[key] !== undefined ? options[key] : inputState[key]);
    const cacheLookupState = {
      ...inputState,
      ...(options.files !== undefined ? { files: options.files } : {}),
      ...(options.riskClass !== undefined ? { riskClass: options.riskClass } : {}),
      ...(options.independentHeteroAuditPassed !== undefined
        ? { independentHeteroAuditPassed: options.independentHeteroAuditPassed }
        : {}),
      ...(options.sameFamilyFallback !== undefined
        ? { sameFamilyFallback: options.sameFamilyFallback }
        : {}),
      ...(options.sameFamilyAuditPassed !== undefined
        ? { sameFamilyAuditPassed: options.sameFamilyAuditPassed }
        : {}),
      ...(options.destructiveMigration !== undefined
        ? { destructiveMigration: options.destructiveMigration }
        : {}),
      ...(options.multiPrStackConflict !== undefined
        ? { multiPrStackConflict: options.multiPrStackConflict }
        : {}),
      ...(options.auditDisagreement !== undefined
        ? { auditDisagreement: options.auditDisagreement }
        : {}),
      ...(options.sameFamilyAudit !== undefined
        ? { sameFamilyAudit: options.sameFamilyAudit }
        : {}),
      ...(options.heteroAudit !== undefined ? { heteroAudit: options.heteroAudit } : {}),
      ...(options.authorModel !== undefined ? { authorModel: options.authorModel } : {}),
      ...(options.authorAgent !== undefined ? { authorAgent: options.authorAgent } : {}),
      ...(options.reviewerModel !== undefined ? { reviewerModel: options.reviewerModel } : {}),
    };

    // --append-log만 지정한 경우에도 동일 디렉터리 원장을 먼저 조회해 중복 기록(duplicatePrShaCount)을 원천 차단한다.
    const effectiveLedgerPath = options.ledgerPath || appendLogDir || undefined;
    if (effectiveLedgerPath) {
      const cached = findCachedAdvisoryDecision(cacheLookupState, effectiveLedgerPath, {
        profilesDir: options.profilesDir,
        extraProjectSources,
      });
      if (cached) {
        const isCachedDegraded =
          cached.cachedFromRoute === "DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED";
        const cachedWarningTag = isCachedDegraded ? DEGRADED_SAME_FAMILY_WARNING_TAG : null;
        const cachedChecklist = isCachedDegraded
          ? [...DEGRADED_SAME_FAMILY_COUNTERARGUMENT_CHECKLIST]
          : null;
        return {
          ok: true,
          latencyMs: 0,
          model: "deterministic-advisory-ledger-cache",
          usage: null,
          judgments: null,
          cachedAdvisory: cached,
          ...(appendLogDir
            ? {
                appendResult: {
                  written: false,
                  reason: "cached_advisory_hit",
                  filePath: null,
                },
              }
            : {}),
          gate: {
            route: "CACHED_ADVISORY_LOCKED",
            tier: "TIER_2",
            category,
            reason: isCachedDegraded
              ? `${cachedWarningTag} 동일 PR·버전 지문에 대한 동일 가문 폴백 경보 직행 판정(${cached.cachedFromCaseId || "ledger"}) 재사용 — 패널 워커 재기동 및 원장 중복 기록 생략, 소유자 사전 승인(TIER_2) 잠금 및 반론 체크리스트 유지`
              : `동일 PR·버전 지문에 대한 완료된 Track A 판정(${cached.cachedFromCaseId || "ledger"}) 재사용 — 패널 워커 재기동 및 원장 중복 기록 생략, 소유자 사전 승인(TIER_2) 잠금 유지`,
            requiresUserApproval: true,
            autoApproved: false,
            runBlindPanel: false,
            devilAdvocateOnly: true,
            panels: null,
            ...(isCachedDegraded
              ? {
                  degradedSameFamilyAudit: true,
                  warningTag: cachedWarningTag,
                  counterargumentChecklist: cachedChecklist,
                }
              : {}),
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
    const riskClass = readOptOrInput("riskClass");
    const files = readOptOrInput("files");
    const gate = decideGate(syntheticAnswers, {
      advisoryOnly: true,
      independentHeteroAuditPassed: readOptOrInput("independentHeteroAuditPassed"),
      sameFamilyAuditPassed: readOptOrInput("sameFamilyAuditPassed"),
      sameFamilyFallback: readOptOrInput("sameFamilyFallback"),
      destructiveMigration: readOptOrInput("destructiveMigration"),
      multiPrStackConflict: readOptOrInput("multiPrStackConflict"),
      auditDisagreement: readOptOrInput("auditDisagreement"),
      riskClass,
      files,
      project: inputState.project,
      repo: inputState.repo,
      canonicalRepoKey: inputState.canonicalRepoKey,
      repoNamespace: inputState.repoNamespace,
      extraProjectSources,
      profilesDir: options.profilesDir,
      heteroAudit: readOptOrInput("heteroAudit"),
      sameFamilyAudit: readOptOrInput("sameFamilyAudit"),
      authorModel: readOptOrInput("authorModel"),
      authorAgent: readOptOrInput("authorAgent"),
      reviewerModel: readOptOrInput("reviewerModel"),
      entries: prRefs.entries,
    });
    const topPathMeta =
      gate.derivedRiskClass !== undefined
        ? {
            derivedRiskClass: gate.derivedRiskClass,
            riskClassOverridden: Boolean(gate.riskClassOverridden),
          }
        : {};
    if (gate.route === "FAST_TRACK_OWNER_APPROVAL_LOCKED") {
      const effectiveRiskClass =
        gate.effectiveRiskClass ||
        (typeof riskClass === "string" && riskClass.trim() ? riskClass.trim().toLowerCase() : "standard");
      const reviewerFamily =
        gate.reviewerFamily ??
        (typeof inputState?.heteroAudit?.reviewerFamily === "string"
          ? inputState.heteroAudit.reviewerFamily.trim().toLowerCase()
          : null);

      /** @type {{ written: boolean, reason: string, filePath: string | null } | undefined} */
      let appendResult;
      if (appendLogDir) {
        // ledgerPath와 appendLogDir가 서로 다른 경우에도 appendLogDir 자체의 중복 행을 한 번 더 차단
        const alreadyInAppendDir =
          options.ledgerPath && path.resolve(options.ledgerPath) !== path.resolve(appendLogDir)
            ? findCachedAdvisoryDecision(cacheLookupState, appendLogDir, {
                profilesDir: options.profilesDir,
                extraProjectSources,
              })
            : null;
        if (alreadyInAppendDir) {
          appendResult = {
            written: false,
            reason: "cached_advisory_hit",
            filePath: null,
          };
        } else {
          const canonicalProject = mergedProjectInfo.ok ? mergedProjectInfo.key : undefined;
          /** @type {Record<string, unknown>} */
          const logRecord = {
            caseId: inputState.caseId || inputState.case_id || `fast-track-pr${prRefs.entries[0]?.prNumber ?? "unknown"}`,
            ...(canonicalProject ? { project: canonicalProject, canonicalRepoKey: canonicalProject } : {}),
            advisoryOnly: true,
            ...(inputState.prNumber !== undefined ? { prNumber: inputState.prNumber } : {}),
            ...(inputState.headSha !== undefined ? { headSha: inputState.headSha } : {}),
            ...(inputState.patchId !== undefined ? { patchId: inputState.patchId } : {}),
            ...(Array.isArray(inputState.prs) ? { prs: inputState.prs } : {}),
            ...(inputState.subject !== undefined ? { subject: inputState.subject } : {}),
            ...(inputState.sourceBot !== undefined ? { sourceBot: inputState.sourceBot } : {}),
            ...(inputState.sourceItemId !== undefined ? { sourceItemId: inputState.sourceItemId } : {}),
            ...(inputState.itemId !== undefined ? { itemId: inputState.itemId } : {}),
            riskClass: effectiveRiskClass,
            ...(gate.derivedRiskClass !== undefined
              ? {
                  derivedRiskClass: gate.derivedRiskClass,
                  riskClassOverridden: Boolean(gate.riskClassOverridden),
                }
              : {}),
            sameFamilyFallback: false,
            reviewerFamily,
            route: "FAST_TRACK_OWNER_APPROVAL_LOCKED",
            gate: {
              route: gate.route,
              tier: gate.tier,
              category: gate.category,
            },
            stage3: {
              verdict: "FAST_TRACK_OWNER_APPROVAL_LOCKED",
              consensus: "FAST_TRACK_HETERO_AUDIT_PASS",
              recommendedChoice:
                typeof inputState.recommendedChoice === "string" && inputState.recommendedChoice.trim()
                  ? inputState.recommendedChoice.trim()
                  : "approve_merge",
              effectiveTier: "TIER_2",
              autoApproved: false,
              requiresUserApproval: true,
              mustHaveConditions: [],
              counterarguments: [],
              evidenceGaps: [],
            },
          };
          const filePath = appendDecisionLogSync(appendLogDir, logRecord, options.now);
          appendResult = {
            written: true,
            reason: "fast_track_recorded",
            filePath,
          };
        }
      }

      return {
        ok: true,
        latencyMs: 0,
        model: "deterministic-advisory-fast-track",
        usage: null,
        judgments: null,
        ...topPathMeta,
        fastTrack: {
          panelSkipped: true,
          independentHeteroAuditPassed: true,
          riskClass: effectiveRiskClass,
          ...(gate.derivedRiskClass !== undefined
            ? {
                derivedRiskClass: gate.derivedRiskClass,
                riskClassOverridden: Boolean(gate.riskClassOverridden),
              }
            : {}),
          reviewerFamily,
          prCount: prRefs.entries.length,
          skipReason: gate.reason,
        },
        ...(appendResult ? { appendResult } : {}),
        gate,
      };
    }

    if (gate.route === "DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED") {
      const effectiveRiskClass =
        gate.effectiveRiskClass ||
        (typeof riskClass === "string" && riskClass.trim() ? riskClass.trim().toLowerCase() : "standard");
      const checklist = Array.isArray(gate.counterargumentChecklist)
        ? [...gate.counterargumentChecklist]
        : [...DEGRADED_SAME_FAMILY_COUNTERARGUMENT_CHECKLIST];
      const warningTag = gate.warningTag || DEGRADED_SAME_FAMILY_WARNING_TAG;

      /** @type {{ written: boolean, reason: string, filePath: string | null } | undefined} */
      let appendResult;
      if (appendLogDir) {
        const alreadyInAppendDir =
          options.ledgerPath && path.resolve(options.ledgerPath) !== path.resolve(appendLogDir)
            ? findCachedAdvisoryDecision(cacheLookupState, appendLogDir, {
                profilesDir: options.profilesDir,
                extraProjectSources,
              })
            : null;
        if (alreadyInAppendDir) {
          appendResult = {
            written: false,
            reason: "cached_advisory_hit",
            filePath: null,
          };
        } else {
          const canonicalProject = mergedProjectInfo.ok ? mergedProjectInfo.key : undefined;
          /** @type {Record<string, unknown>} */
          const logRecord = {
            caseId:
              inputState.caseId ||
              inputState.case_id ||
              `degraded-same-family-pr${prRefs.entries[0]?.prNumber ?? "unknown"}`,
            ...(canonicalProject ? { project: canonicalProject, canonicalRepoKey: canonicalProject } : {}),
            advisoryOnly: true,
            ...(inputState.prNumber !== undefined ? { prNumber: inputState.prNumber } : {}),
            ...(inputState.headSha !== undefined ? { headSha: inputState.headSha } : {}),
            ...(inputState.patchId !== undefined ? { patchId: inputState.patchId } : {}),
            ...(Array.isArray(inputState.prs) ? { prs: inputState.prs } : {}),
            ...(inputState.subject !== undefined ? { subject: inputState.subject } : {}),
            ...(inputState.sourceBot !== undefined ? { sourceBot: inputState.sourceBot } : {}),
            ...(inputState.sourceItemId !== undefined ? { sourceItemId: inputState.sourceItemId } : {}),
            ...(inputState.itemId !== undefined ? { itemId: inputState.itemId } : {}),
            riskClass: effectiveRiskClass,
            ...(gate.derivedRiskClass !== undefined
              ? {
                  derivedRiskClass: gate.derivedRiskClass,
                  riskClassOverridden: Boolean(gate.riskClassOverridden),
                }
              : {}),
            sameFamilyFallback: true,
            degradedSameFamilyAudit: true,
            warningTag,
            reviewerFamily: "google",
            ...(gate.reviewerModel ? { reviewerModel: gate.reviewerModel } : {}),
            counterargumentChecklist: checklist,
            route: "DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED",
            gate: {
              route: gate.route,
              tier: gate.tier,
              category: gate.category,
              degradedSameFamilyAudit: true,
              warningTag,
              counterargumentChecklist: checklist,
            },
            stage3: {
              verdict: "DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED",
              consensus: "DEGRADED_SAME_FAMILY_AUDIT_PASS",
              recommendedChoice:
                typeof inputState.recommendedChoice === "string" && inputState.recommendedChoice.trim()
                  ? inputState.recommendedChoice.trim()
                  : "approve_merge",
              effectiveTier: "TIER_2",
              autoApproved: false,
              requiresUserApproval: true,
              degradedSameFamilyAudit: true,
              warningTag,
              mustHaveConditions: [],
              counterarguments: checklist,
              evidenceGaps: [],
            },
          };
          const filePath = appendDecisionLogSync(appendLogDir, logRecord, options.now);
          appendResult = {
            written: true,
            reason: "degraded_same_family_recorded",
            filePath,
          };
        }
      }

      return {
        ok: true,
        latencyMs: 0,
        model: "deterministic-advisory-degraded-same-family",
        usage: null,
        judgments: null,
        ...topPathMeta,
        degradedFastTrack: {
          panelSkipped: true,
          degradedSameFamilyAudit: true,
          sameFamilyFallback: true,
          warningTag,
          riskClass: effectiveRiskClass,
          ...(gate.derivedRiskClass !== undefined
            ? {
                derivedRiskClass: gate.derivedRiskClass,
                riskClassOverridden: Boolean(gate.riskClassOverridden),
              }
            : {}),
          reviewerFamily: "google",
          ...(gate.reviewerModel ? { reviewerModel: gate.reviewerModel } : {}),
          prCount: prRefs.entries.length,
          skipReason: gate.reason,
          counterargumentChecklist: checklist,
        },
        ...(appendResult ? { appendResult } : {}),
        gate,
      };
    }
    return {
      ok: true,
      latencyMs: 0,
      model: "deterministic-advisory-bypass",
      usage: null,
      judgments: null,
      ...topPathMeta,
      ...(appendLogDir
        ? {
            appendResult: {
              written: false,
              reason: "not_fast_track",
              filePath: null,
            },
          }
        : {}),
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
  /** @type {{ help: boolean, compact: boolean, state?: string, file?: string, ledger?: string, appendLog?: string }} */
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
    if (arg.startsWith("--append-log=")) {
      parsed.appendLog = arg.slice("--append-log=".length);
      continue;
    }
    if (arg === "--append-log") {
      const next = argv[++i];
      if (next === undefined) throw new Error("--append-log 값이 필요합니다.");
      parsed.appendLog = next;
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
      "사용법: decision-gate.mjs [--state <JSON|텍스트> | --file <경로>] [--ledger <원장경로>] [--append-log <원장디렉터리>] [--compact] (미지정 시 stdin)"
    );
    return;
  }
  let rawText = "";
  if (typeof args.file === "string") rawText = await readFile(args.file, "utf8");
  else if (typeof args.state === "string") rawText = args.state;
  else if (!process.stdin.isTTY) rawText = await readStdin();

  const result = runDecisionGate(parseInput(rawText), {
    ledgerPath: args.ledger,
    appendLogDir: args.appendLog,
  });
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
