# `model-advisor` 의도 선언문 (Intent Statement)

- **관련 안건**: `Orchestrator-Item: #593`
- **확정 일자**: `2026-12-12 (KST)`
- **대상 저장소**: `krdn/gon-orca-bots` (1단계 PR-A 결정론 CLI·문서·SOUL·테스트 / 후속 2단계 PR-B 라우터·봇 연동 분리)
- **상세 설계서**: [model-advisor-spec.md](../plans/model-advisor-spec.md)

---

## 1. 핵심 의도 요약 (Outcome · User · Why now · Success · Constraint · Out of scope)

### Outcome (달성하려는 결과)
로컬 OAuth AI 모델·요금제·할당량과 **Artificial Analysis(`https://artificialanalysis.ai`)** 공식 평가 지표·단가 효율을 필요 시 1회 수집·분석·저장하는 전용 경량 Orca 봇(`model-advisor`)과, 저장 프로파일에 0-토큰 실시간 잔여량·쿨다운 보정과 작업별 AA 점수 순위를 더해 리뷰·검증·설계 협의용 최적 모델을 즉시 반환하는 `gon-orca-bots` 0-토큰 CLI 모듈(`src/model-advisor.mjs`)을 구축한다.

### User (사용자 및 소비 주체)
- **최종 승인·상담 사용자**: 시스템 소유자 (수집 트리거, CLI 미노출 요금제 등급 1회 확인, `codex`·`opencode`·3P Opus 등 정책 조정, 모델 추천 상담).
- **0-토큰 추천 소비자 (PR-B 연동 예정)**: 기존 공용 Orca 봇(`dev-orchestrator`, `dev-reviewer`, `decision-arbiter`) 및 `src/triage-router.mjs` 리뷰 경로.

### Why now (지금 수행해야 하는 이유)
리뷰·검증 모델 체인이 코드(`triage-router.mjs`)와 `SOUL.md`에 정적으로 고정되어 있어, 실제 OAuth 요금제(`claude` Pro 등)와 실시간 할당량 변동(`3p-weekly` 0% 소진, 한도/결제 쿨다운 등)을 반영한 유연한 선택·전환이 어렵다.

### Success (성공 기준)
1. **1회 수집·저장·수동 보정**: 전용 봇이 `antigravity`·`claude`·`codex`·`opencode`(OAuth만) 상태와 **Artificial Analysis(`https://artificialanalysis.ai`) 메인 평가 지표**(1순위 공식 Data API v2 → 2순위 공개 리더보드 스냅샷 → 3순위 Fail-Open 캐시/정적 폴백)를 1회 수집·분석해 로컬 프로파일(`~/.local/state/gon-orca-bots/model-advisor/profile.json`)로 저장하고, CLI가 요금제 등급을 노출하지 않는 공급자는 `missingPlanTiers`로 1회 확인·수동 보정한다.
2. **2계층 0-토큰 실시간 보정 추천**: `src/model-advisor.mjs`가 저장 프로파일(AA 품질·단가 효율 점수 포함)에 조회 시점 실시간 보정(`agy usage --json`, 최근 `codex` 세션 `rate_limits`, `cooldowns.json` 활성 쿨다운 창)을 더해 `recommend` 시 **외부 HTTP 호출 0회·LLM 0-토큰**으로 `pr_review`·`decision_panel`·`design_consult` 추천 체인·`evaluationBasis`·`policyBlockedTopCandidates`·`cliArgs`를 즉시 반환한다.
3. **Fail-Safe 1순위 연동 (PR-B)**: 후속 PR-B에서 `triage-router.mjs`(리뷰 경로)·`dev-reviewer`·`decision-arbiter`가 `model-advisor`를 1순위로 자동 참조하되, 파일 누락·손상·실행 오류 시 예외 없이 기존 정적 규칙으로 안전 폴백한다.

### Constraint (절대 제약 및 불변식)
- **OAuth 구독형 전용**: API 종량제 공급자·모델(Amazon Bedrock, OpenRouter, Kimi 등)과 `codex` API 키 로그인은 수집·추천 풀에서 완전 제외한다.
- **무비밀·무PII**: 원본 자격증명 파일(`~/.claude/.credentials.json`, `~/.codex/auth.json`, `~/.local/share/opencode/auth.json`)은 절대 열지 않으며, 이메일·`orgId`·`orgName`·UUID·토큰 패턴은 저장·출력하지 않는다.
- **조회 시 0-토큰 · 0-네트워크**: `collect` 시점에만 외부 Artificial Analysis 지표(SSRF 단일 호스트 `artificialanalysis.ai`, 10s 타임아웃, 8MB 상한, API 키 무노출)를 1회 수집하며, `recommend` 조회 시에는 외부 HTTP 요청 0회 및 0-토큰 결정론 CLI만 호출한다.
- **이종 가문·위험도 등급 최우선**: 작성 모델과 반대 가문 교차 검증 원칙을 유지하며, `codex`·`opencode`는 수집·표시(`policyBlockedTopCandidates`로 참고 노출만 허용)하되 기본 정책을 `disabled`로 두고 소유자가 `policy` 명령으로 즉시 해금(`emergency_only` / `enabled`)할 수 있게 한다.
- **오케스트레이터 래퍼 제외 · AA 출처 표기**: `gemini-pro-orchestrator*` 2-Phase 래퍼는 AA 평가 풀에서 제외하고, API v2·공개 리더보드 사용 시 모든 요약·추천 출력에 `Artificial Analysis (https://artificialanalysis.ai)` 출처를 명시한다.
- **현재 활성 계정 기준 조회**: `orca account list`에서는 Antigravity 관리 계정 수와 활성 여부만 메타로 기록하고 `orca account select` 등 임의 계정 전환은 절대 실행하지 않는다.
- **외부 의존성 0개 · 경로 감옥**: Node.js `>=20.0.0` 내장 모듈과 `./rsi-guard.mjs`만 사용하며 상태 디렉터리 `0700`·파일 `0600` 및 원자적 교체를 강제한다.
- **PR #26(Option A) 호환 가드 준수**: 기본 3P 상한 `claude-sonnet-5-5-high` (`allow3pOpus: false`), `min3pWeeklyFraction: 0.10`, 결제/인증 오류 시 3P 우회 차단(`blockOnSubscriptionError: true`), 동일 가문 폴백 시 서브모델 반전(`Carbon ↔ Neon`) 및 `sameFamilyFallback`·`requiresTrackAOnFallback`·`requiresOwnerConfirmationOnFallback` 가드를 기본 내장한다.
- **승인 게이트**: 새 봇 생성(`orca bot create --offer`) 및 실제 `$HOME` 런타임 배포(`install:system`, `install:souls`)는 소유자 별도 승인 후 진행한다.

### Out of scope / Non-goals (비목표)
- 구현·디버깅·문서 워커 모델 배정(`Orchestrator` 이원화·기존 구현 규칙 범위 외).
- API 종량제 모델(Bedrock·OpenRouter·Kimi·직접 API 키 등) 추천 및 비용 계산.
- Orca 미지원 독립 `gemini` CLI 자동 실행.
- 백그라운드 데몬·크론을 통한 주기적 자동 수집.

---

## 2. 2단계 PR 분리 전략(PR-A vs PR-B) & PR #26 호환 경계

PR #26(Item `#591`)이 수정 중인 라우터·토큰 감사·기존 SOUL 템플릿·공통 테스트 17개 파일과의 병합 충돌을 0건으로 유지하기 위해 작업을 2단계로 분리한다.

| 단계 | 범위 | PR #26 수정 17개 파일 및 `scripts/install.mjs` 접촉 여부 |
| --- | --- | --- |
| **1단계 PR-A (본 작업)** | `docs/intent/model-advisor.md`, `docs/plans/model-advisor-spec.md`, `src/model-advisor.mjs`, `templates/model-advisor.SOUL.md`, `tests/model-advisor.test.mjs`, `package.json`(`"bin"` 1줄 추가) | **접촉 0건** (독립 추가 + `bin` 1줄만 반영) |
| **2단계 PR-B (후속)** | `src/triage-router.mjs` 리뷰 경로 Fail-Safe 1순위 연동, `scripts/install.mjs` 봇/오퍼 등록, 기존 `dev-reviewer`·`decision-arbiter`·스킬·문서·통합 테스트 갱신 | PR #26 병합 및 PR-A 병합 이후 순차 통합 |

---

## 3. 금지 사항 체크리스트

1. 메인 운영 체크아웃(`/home/gon/orca/projects/gon-orca-bots`) 직접 수정, 미승인 `install:system`/`install:souls`/`orca bot create --offer` 실행을 금지한다.
2. PR-A 단계에서 PR #26 수정 대상 17개 파일과 `scripts/install.mjs`를 수정하지 않는다.
3. 원본 인증 파일 열람, 토큰·비밀값·이메일·`orgId`·`orgName`·계정 UUID의 저장 및 stdout/JSON/MD/PR 본문 출력을 금지한다.
4. `orca account select` 등 활성 계정 전환이나 독립 `gemini` CLI 자동 실행을 금지한다.
5. `codex`·`opencode`를 소유자 정책 변경(`policy`) 없이 임의 기본 활성화하지 않는다.
