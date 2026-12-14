# CLI 및 프로그래밍 API 상세 레퍼런스 (`CLI_AND_API_REFERENCE.md`)

`gon-orca-bots` (`v2.1.2`, 중립 배포 경로 `~/.local/opt/gon-orca-bots`)의 `src/` 디렉터리에 포함된 **22개 실행 모듈**은 모두 **독립 실행 가능한 CLI 도구(`package.json` `bin` 18개 + 보조 CLI/코어 라이브러리 5종 `rsi-guard`·`rsi-exec`·`rsi-program`·`project-atlas-core`·`project-atlas-viewer`, 심볼릭 링크 `realpathSync` 호환)**이자 **다른 스크립트에서 `import`하여 사용할 수 있는 표준 Node.js ESM 모듈**입니다.

- 요구 런타임: **Node.js `>= 20.0.0`** (외부 npm 패키지 의존성 **0개** — 순수 Node 내장 모듈만 사용)
- 선택 런타임: TypeSafe Jev CLI (`~/.local/bin/jev`, 미설치 환경에서도 `project-registry`, PR 경로 결정론 분기, `universal-eval`, `advisoryOnly` 게이트·원장 캐시, `token-audit`, `post-close-sync`는 단독 동작)

---

## 목차

0. **[v2.1 핵심 멀티프로젝트 모듈 요약 (`project-registry.mjs` · `universal-eval.mjs`)]**
   - **`project-registry.mjs`**: `scan --repo <경로> [--base-ref <ref>] [--compact]` (Rust Cargo 워크스페이스·Node/TS 모노레포·Docker 무실행 스캔, `GENERIC_FLEET_BOTS`/`GON_STOCK03_FLEET_BOTS` Q4 공용 개발 라우팅(`dev-*`)과 `GON_STOCK03_REGULAR_OPS_BOTS` 장전·장후 정기 주식 작업 분리 및 `verifyCommands`·`buildSafeExecEnv` 산출) / `resolve --state '<JSON>' [--require-explicit] [--compact]` (구조화 단서 정규화·충돌 검증)
   - **`universal-eval.mjs`**: `compose-check --repo <경로> [--compact]` (`127.0.0.1`/`::1` 루프백 바인딩·DB `./data`·`./volumes` 볼륨·미해석 변수 Fail-Closed 정적 검증) / `score --file <report.json> [--taste-ledger <경로>] [--use-jev] [--compact]` (빈 증거·테스트 삭제·억제 주석 추가 차단 + `0~100` 연속 스칼라 채점)
1. [`triage-router.mjs` — 범용 프로파일 기반 트리아지 라우터 (`--require-explicit-project` · `--base-ref` · `--no-advisor`/`--advisor-home`/`--advisor-offline` 지원)](#1-triage-routermjs--범용-프로파일-기반-트리아지-라우터)
2. [`decision-gate.mjs` — 의사결정 위원회 Stage 1 게이트](#2-decision-gatemjs--의사결정-위원회-stage-1-게이트)
3. [`arbiter-eval.mjs` — 의사결정 위원회 Stage 3 합의 판정기](#3-arbiter-evalmjs--의사결정-위원회-stage-3-합의-판정기)
4. [`taste-ledger.mjs` — 인간의 5% 안목(Taste) 원장 및 루브릭 변환기](#4-taste-ledgermjs--인간의-5-안목taste-원장-및-루브릭-변환기)
5. [`eval-harness.mjs` — 2계층 하이브리드 정량 평가기](#5-eval-harnessmjs--2계층-하이브리드-정량-평가기)
6. [`rsi-climber.mjs` — 가드레일 내장 Keep-or-Revert 등반 엔진](#6-rsi-climbermjs--가드레일-내장-keep-or-revert-등반-엔진)
7. [`automation-precheck.mjs` — 스케줄 자동화 Fail-Open 사전 검사기](#7-automation-precheckmjs--스케줄-자동화-fail-open-사전-검사기)
8. [`gon-stock03-eval.mjs` — `gon-stock03` 도메인 전용 평가 어댑터](#8-gon-stock03-evalmjs--gon-stock03-도메인-전용-평가-어댑터)
9. [`token-audit.mjs` — 실시간 0-토큰 실효 비용·컨텍스트 위생 감사기](#9-token-auditmjs--실시간-0-토큰-실효-비용컨텍스트-위생-감사기)
10. [`post-close-sync.mjs` — `gon-stock03` 장후 시세·마스터 결정론 동기화 헬퍼](#10-post-close-syncmjs--gon-stock03-장후-시세마스터-결정론-동기화-헬퍼)
11. [`rsi-runner.mjs` (및 `rsi-guard` · `rsi-exec` · `rsi-program`) — 샌드박스 무인 RSI 드라이버 & 계통 원장 v2](#11-rsi-runnermjs--샌드박스-무인-rsi-드라이버--계통-원장-v2)
12. [`rsi-reflect.mjs` — 0-토큰 실패 부검 클러스터링 · 격리 Holdout 대기열 · 압축 게이트](#12-rsi-reflectmjs--0-토큰-실패-부검-클러스터링--격리-holdout-대기열--압축-게이트)
13. [`context-hygiene.mjs` — 0-토큰 컨텍스트 모순 탐지 · 로컬 교체안 · 라벨링 큐 · 일일 게이트](#13-context-hygienemjs--0-토큰-컨텍스트-모순-탐지--로컬-교체안--라벨링-큐--일일-게이트)
14. [`model-advisor.mjs` — 로컬 OAuth 모델·할당량·Artificial Analysis 평가 어드바이저](#14-model-advisormjs--로컬-oauth-모델할당량artificial-analysis-평가-어드바이저)
15. [`project-atlas.mjs` (및 `project-atlas-core` · `project-atlas-viewer`) — 분할 아틀라스 v2 검증 · 4뷰 한국어 HTML 지도 · 2KB AI 기억 슬라이스 · 드리프트 감사](#15-project-atlasmjs--분할-아틀라스-v2-검증--4뷰-한국어-html-지도--2kb-ai-기억-슬라이스--드리프트-감사)

---

## 1. `triage-router.mjs` — 범용 프로파일 기반 트리아지 라우터

요청 텍스트·이슈·CI 이벤트·PR 변경 파일 목록을 받아 위험 도메인을 분류하고, 담당 하위 봇(`targetBot`), 구현 워커(`primaryWorker` — 단독 `Gemini 4`: 일반 `backend_general`·`ui_ux_frontend` `gemini-4-neon-high` `effort: "high"` / 비금융·비보안 대형 설계 `argonDesignAudit: true` `gemini-4-neon-xhigh` `effort: "xhigh"` / 고위험 `kis_order_ledger`·`security_infra_db`·DB 마이그레이션·`build.rs` 전용 `gemini-4-carbon-high` `effort: "high"` / 단순 문서·CI 인프라 재시도 `gemini-4-hydrogen-medium` `effort: "medium"`), 1순위 이종 모델 가문 교차 감사 워커(`reviewWorker` — Antigravity 3P 상한 `claude-sonnet-5-5-high`, `quotaBucket: "3p-weekly"`, `max3pModel: "claude-sonnet-5-5-high"`, `blockOnSubscriptionError: true`, 고위험 포함 3P Opus 금지), 2순위 비상 이종 폴백 워커(`secondaryReviewWorker` — 3P 소진 시 `codex` `gpt-6.2-sol`, `effort: "medium"`, `emergencyOnly: true`, `maxCodexModel: "gpt-6.2-sol"`, 고비용 `gpt-6.3-astra` 금지), 3순위 동일 가문 폴백 워커(`fallbackReviewWorker` — 3P·Codex 모두 소진 시 서브모델 반전 Gemini 모델: 고위험 `Carbon ↔ Neon XHigh`, 일반 `Neon → Hydrogen High`, `sameFamilyFallback: true`, `requiresTrackAOnFallback: true`, `requiresOwnerConfirmationOnFallback: true`), 승인 잠금 여부를 결정합니다.

### 1.1 CLI 사용법

```bash
# 내장 프로파일 목록 확인
node ./src/triage-router.mjs --list-profiles

# 1) 기본 프로파일(gon-stock03)로 자연어 요청 트리아지
node ./src/triage-router.mjs --state "server/store.ts의 일봉 동기화 트랜잭션 데드락 버그 수정"

# 2) Docker 웹 프로젝트 프로파일로 PR 오픈 이벤트 0ms 결정론 분기 (Jev 호출 생략)
node ./src/triage-router.mjs \
  --profile standard-web-docker \
  --state '{"event":"pr_opened","files":["docker-compose.yml","src/auth/jwt.ts"]}'

# 3) 외부 커스텀 프로파일 JSON 파일과 입력 상태 파일 지정
node ./src/triage-router.mjs \
  --config ./profiles/minimal-3bot.json \
  --file /tmp/event-payload.json
```

#### CLI 옵션 표

| 옵션 | 필수 | 설명 |
| --- | :---: | --- |
| `--profile <name>` | 선택 | 사용할 프로파일 이름 (`gon-stock03` [기본값], `standard-web-docker`, `minimal-3bot` 또는 `profiles/<name>.json`) |
| `--config <path>` | 선택 | 커스텀 프로파일 JSON 파일의 경로 (`--profile`보다 우선 적용) |
| `--state <JSON\|text>` | 선택 | 트리아지할 JSON 문자열 또는 일반 자연어 텍스트 |
| `--file <path>` | 선택 | 트리아지할 입력 파일 경로 (`--state`, `--file` 모두 생략 시 `stdin`에서 읽음) |
| `--compact` | 선택 | 공백·들여쓰기 없는 단일 행 JSON 출력 (봇 컨텍스트 토큰 절감) |
| `--no-advisor` | 선택 | `model-advisor` Fail-Safe 동적 오버레이 생략 (정적 `decideRoute`+`applyAuthorAgentCrossReview` 결과만 반환) |
| `--advisor-home <dir>` | 선택 | `model-advisor` 상태 디렉터리 기준 홈 재정의 (`<dir>/.local/state/gon-orca-bots/model-advisor`) |
| `--advisor-offline` | 선택 | `model-advisor` 오버레이 시 외부 CLI 실시간 프로브(`agy usage --json` 등) 생략 |
| `--list-profiles` | 선택 | 내장 표준 프로파일 목록을 JSON으로 출력하고 종료 |
| `-h`, `--help` | 선택 | 도움말 출력 |

> **v1.3.0 경로 안전 강화**: `classifyFilesByPath()`는 `path`·`filename`뿐 아니라 rename 이전 경로(`previous_filename`, `previousFilename`, `oldPath`)까지 모두 검사하며, `Dockerfile`·`.github/actions/*`·쉘 스크립트 등 명시적 순수 문서 허용 패턴 밖의 미분류 파일은 Fail-Safe로 `backend_general`에 격상한다. 또한 `docs/plans|adr|architecture/*` 단독 매칭과 코드·스키마 매칭을 구분해 `planDocOnlyDesignAudit` 및 `designAuditReasons`(`["plan_doc"]` / `["code_or_schema"]`)를 함께 반환한다.

### 1.2 출력 JSON 스키마 예시

- **예시 A — 고위험 도메인 (`kis_order_ledger` / `security_infra_db` / DB 마이그레이션 / `build.rs` → 단독 `gemini-4-carbon-high` `effort: "high"` 구현 + ① Antigravity 3P 상한 `claude-sonnet-5-5-high` → ② 비상 이종 `codex` `gpt-6.2-sol` `effort: "medium"` → ③ 서브모델 반전 `gemini-4-neon-xhigh` 폴백)**:

```json
{
  "ok": true,
  "profile": "standard-web-docker",
  "model": "deterministic-path-router",
  "usage": null,
  "judgments": {
    "work_stage": { "choice": "review_verify" },
    "risk_domain": { "choice": "security_infra_db" },
    "touches_hard_gate": { "noul": 0 },
    "needs_argon_design_audit": { "noul": 0.85 },
    "ci_is_infra_or_flaky": { "noul": 0 }
  },
  "decision": {
    "action": "DISPATCH_ISOLATED_WORKER",
    "reason": "핵심 고위험 경계(security_infra_db) 작업으로 격리 작업자와 Claude Sonnet 5.5 (3P) · Codex GPT-6.2-Sol 이종 모델 교차 감사 배정",
    "profile": "standard-web-docker",
    "targetBot": "bot:standard-web-docker-core",
    "reviewBot": "bot:standard-web-docker-reviewer",
    "requiresUserApproval": false,
    "worktreeMode": "new-child",
    "primaryWorker": { "agent": "antigravity", "model": "gemini-4-carbon-high", "effort": "high" },
    "reviewWorker": { "agent": "antigravity", "model": "claude-sonnet-5-5-high", "effort": "high", "sameFamilyFallback": false, "quotaBucket": "3p-weekly", "max3pModel": "claude-sonnet-5-5-high", "blockOnSubscriptionError": true },
    "secondaryReviewWorker": { "agent": "codex", "model": "gpt-6.2-sol", "effort": "medium", "sameFamilyFallback": false, "emergencyOnly": true, "maxCodexModel": "gpt-6.2-sol" },
    "fallbackReviewWorker": { "agent": "antigravity", "model": "gemini-4-neon-xhigh", "effort": "xhigh", "sameFamilyFallback": true, "requiresTrackAOnFallback": true, "requiresOwnerConfirmationOnFallback": true },
    "argonDesignAudit": true,
    "singleKisSessionLock": false,
    "exclusiveResourceLock": true,
    "exclusiveLockName": "singleDeployOrDbLock",
    "useOrcaBrowser": false
  }
}
```

- **예시 B — 일반 백엔드·UI (`backend_general` / `ui_ux_frontend`, `argonDesignAudit: false` → 단독 `gemini-4-neon-high` `effort: "high"` 구현 + ① Antigravity 3P 상한 `claude-sonnet-5-5-high` → ② 비상 이종 `codex` `gpt-6.2-sol` → ③ `gemini-4-hydrogen-high`)**:
  - `primaryWorker`: `{ "agent": "antigravity", "model": "gemini-4-neon-high", "effort": "high" }` (비금융·비보안 대형 설계 `needs_argon_design_audit >= 0.70`일 때는 `{ "agent": "antigravity", "model": "gemini-4-neon-xhigh", "effort": "xhigh", "cliArgs": ["--model", "gemini-4-neon-xhigh"] }` 구현)
  - `reviewWorker`: `{ "agent": "antigravity", "model": "claude-sonnet-5-5-high", "effort": "high", "sameFamilyFallback": false, "quotaBucket": "3p-weekly", "max3pModel": "claude-sonnet-5-5-high", "blockOnSubscriptionError": true }` (고위험 포함 3P Opus 금지; 단, 프로파일에서 `claude: "enabled"` 재가입 활성화 시 `model-advisor` 오버레이가 로컬 `claude-opus-5-5` / `claude-sonnet-5-5` 하위 호환 적용)
  - `secondaryReviewWorker`: `{ "agent": "codex", "model": "gpt-6.2-sol", "effort": "medium", "sameFamilyFallback": false, "emergencyOnly": true, "maxCodexModel": "gpt-6.2-sol" }` (3P 소진 시 비상 이종 폴백, `$16` `gpt-6.3-astra` 금지; `reviewWorker === null` 경로는 `null`)
  - `fallbackReviewWorker`: 일반 작업은 `{ "agent": "antigravity", "model": "gemini-4-hydrogen-high", "effort": "high", "sameFamilyFallback": true, "requiresTrackAOnFallback": true, "requiresOwnerConfirmationOnFallback": true }`(Carbon 남용 차단), 대형 설계(`argonDesignAudit: true`)는 `gemini-4-carbon-high`, 고위험 `Carbon High` 구현 경로는 `gemini-4-neon-xhigh`로 반전하며 전 경로 `Track A` / 소유자 확인 가드 유지.

#### `decision` 리뷰 워커 출력 필드

| 필드 | 우선순위 | 타입 | 설명 |
| --- | :---: | --- | --- |
| `reviewWorker` | 1순위 | `object \| null` | Antigravity 3P Claude 상한 `claude-sonnet-5-5-high`(`agent: "antigravity"`, `effort: "high"`, `sameFamilyFallback: false`, `quotaBucket: "3p-weekly"`, `max3pModel: "claude-sonnet-5-5-high"`, `blockOnSubscriptionError: true`, 고위험 포함 3P Opus 금지). 비리뷰·차단 경로는 `null` |
| `secondaryReviewWorker` | 2순위 | `object \| null` | 3P 소진 시 비상 이종 가문 `codex` `gpt-6.2-sol`(`agent: "codex"`, `effort: "medium"`, `sameFamilyFallback: false`, `emergencyOnly: true`, `maxCodexModel: "gpt-6.2-sol"`, 고비용 `gpt-6.3-astra` 금지). `reviewWorker === null` 및 Claude/Codex 작성 반전 경로는 `null` |
| `fallbackReviewWorker` | 3순위 | `object \| null` | 1·2순위 모두 소진 시 서브모델 반전 Gemini 동일 가문 폴백(고위험 `Carbon ↔ Neon XHigh`, 일반 `Neon → Hydrogen High`, `sameFamilyFallback: true`, `requiresTrackAOnFallback: true`, `requiresOwnerConfirmationOnFallback: true`). 비리뷰 경로는 `null` |
| `reviewAdvisor` | 메타 | `object` | `applyModelAdvisorReviewOverlay` 결과 메타. 유효 프로파일 적용 시 `{ source: "profile", profileCollectedAt, selectedSlot, sameFamilyFallback, subscriptionErrorBlocked, warnings, benchmarkSource }`, 프로파일 부재·손상·예외 시 정적 워커 1바이트 무변경 + `{ source: "static_fallback", reason }` (`--no-advisor` 시 미첨부) |

### 1.3 프로파일 JSON 작성 명세 (`profiles/<project>.json`)

| 필드 | 타입 | 설명 |
| --- | --- | --- |
| `project` | `string` | 프로젝트 고유 식별자 (예: `"my-saas"`) |
| `criticalDomainKey` | `string` | 프로젝트 최고 위험 도메인 키 (예: `"security_infra_db"`, `"kis_order_ledger"`) |
| `exclusiveLockKey` | `string \| null` | 고위험 작업 시 동시 실행 차단 잠금 이름 (불필요 시 `null`) |
| `bots` | `object` | `{ orchestrator, core, ui, reviewer, ops }` 봇 주소 맵 (`ui`·`ops`가 없는 3봇 체제는 `null` 지정 시 자동으로 `core`로 폴백) |
| `descriptions` | `object` | Jev 질문에 동적 주입될 도메인 설명 (`criticalDomain`, `uiDomain`, `backendDomain`, `docsDomain`, `hardGate`, `hardGateTrue`, `hardGateFalse`, `designAudit`, `designAuditTrue`, `designAuditFalse`) |
| `pathRules` | `object` | 파일 경로 정규식 문자열 배열 4종 (`critical`, `backend`, `ui`, `designAudit`) |

### 1.4 주요 Export 함수 및 상수

- `MAX_TRIAGE_PATH_LENGTH` (`1024`), `MAX_TRIAGE_FILES` (`500`): 정규식 매칭 전 ReDoS Fail-Closed 입력 상한(초과 시 절단·`docs_chore` 하향·리뷰 생략 없이 보수적 `criticalDomainKey` + `designAudit: true` + `failClosed: true` 반환)
- `PURE_DOC_ALLOW_PATTERN`: 순수 문서 확장자(`.md`, `.mdx`, `.markdown`, `.txt`, `.rst`, `.adoc`, `.asciidoc`) 및 확장자 없는 표준 문서명(`README`, `CHANGELOG`, `CONTRIBUTING`, `LICENSE`, `NOTICE`, `AUTHORS`, `COPYING`)만 허용(숨김 도트 디렉터리 `.github/*`·`.claude/*`·`.agents/*`·`.husky/*`, 도트파일, 상대·트래버설 경로 `./*`·`../*`, 백슬래시 경로, `license.ts`/`README.js`/`changelog.py`/`docs/helper.ts` 등 코드 확장자 배제)
- `EMBEDDED_STANDARD_WEB_DOCKER_PROFILE`, `loadBundledStandardWebDockerProfile(options?)`, `BUNDLED_STANDARD_WEB_DOCKER_STATUS`: 초기화 시 `profiles/standard-web-docker.json`을 SSOT로 로드하며, 로드 실패 시 명시적 경고와 보수적 리뷰 강제(`failClosedForceReview: true`)를 수행하는 내장 SSOT 폴백 제공
- `runTriage(inputState, options?)`: 전체 트리아지 실행 (`options`: `{ profile, configPath, profilesDir, jevBin, timeoutMs, useModelAdvisor, advisorHome, advisorOffline, advisorAsOf, advisorRunner }`)
- `applyModelAdvisorReviewOverlay(decision, inputState, options?)`: `applyAuthorAgentCrossReview` 직후 호출되는 Fail-Safe 동적 리뷰 워커 오버레이 함수 (유효 프로파일 시 동적 갱신, 미존재·손상·예외 시 정적 워커 1바이트 무변경 + `reviewAdvisor: { source: "static_fallback", reason }`)
- `classifyFilesByPath(files, profile?)`: 변경 파일 경로 목록으로부터 결정론적 도메인과 설계 감사 필요 여부 계산
- `decideRoute(answers, profile?)`: Jev 응답 객체를 라우팅 결정 객체로 변환
- `isOrchestratorModel(modelId)`: `gemini-pro-orchestrator*`·`Orchestrator (Neon/Carbon)` 등 `--effort` 미지원 Orchestrator 모델 판별
- `buildWorkerModelCliArgs(worker)`: 워커 스펙에서 `["--model", model, ...]` 조립 (`isOrchestratorModel(model)`이면 `effort`가 전달되어도 방어적으로 `--effort` 생략)
- `detectAuthorModelFamily(actualModelOrFamily)`: `Author-Agent`·모델명에서 `"anthropic"` / `"google"` / `"openai"` / `"unknown"` 가문 판별 (`gemini-pro-orchestrator*`·`codex`/`gpt-*` 포함)
- `extractAuthorAgentFromState(inputState)`: `authorAgent` 필드 및 PR 본문 `Author-Agent:` 행·`isExternalAuthor` 추출
- `resolveCrossReviewer(actualModelOrFamily, options?)`: 실제 구현을 수행한 모델 가문과 반대되는 이종 가문 감사 워커 스펙을 대칭 반환
  - `Claude` / `Codex(OpenAI)` 가문 구현물:
    - 고위험 안전값(`options.highRisk !== false`): `{ agent: "antigravity", model: "gemini-4-carbon-high", fallbackModel: "gemini-4-neon-xhigh", effort: "high", secondaryReviewWorker: null, fallbackReviewWorker: { agent: "antigravity", model: "gemini-4-neon-xhigh", effort: "xhigh", sameFamilyFallback: false, requiresTrackAOnFallback: true } }`
    - 일반 작업(`options.highRisk === false`): `{ agent: "antigravity", model: "gemini-4-neon-high", fallbackModel: "gemini-4-hydrogen-high", effort: "high", secondaryReviewWorker: null, fallbackReviewWorker: { agent: "antigravity", model: "gemini-4-hydrogen-high", effort: "high", sameFamilyFallback: false, requiresTrackAOnFallback: true } }`
  - `Google Gemini` 가문 구현물 및 미기재/외부(`"unknown"`):
    - 1순위: `{ agent: "antigravity", model: "claude-sonnet-5-5-high", effort: "high", sameFamilyFallback: false, quotaBucket: "3p-weekly", max3pModel: "claude-sonnet-5-5-high", blockOnSubscriptionError: true }` (고위험 포함 3P Opus 금지)
    - 2순위 `secondaryReviewWorker`: `{ agent: "codex", model: "gpt-6.2-sol", effort: "medium", sameFamilyFallback: false, emergencyOnly: true, maxCodexModel: "gpt-6.2-sol", cliArgs: ["--model", "gpt-6.2-sol", "--effort", "medium"] }` (고비용 `gpt-6.3-astra` 금지)
    - 3순위 `fallbackReviewWorker`: 고위험 `Carbon → gemini-4-neon-xhigh` / `Neon → gemini-4-carbon-high`, 일반 `Carbon → gemini-4-neon-high` / `Neon → gemini-4-hydrogen-high` (`sameFamilyFallback: true`, `requiresTrackAOnFallback: true`, `requiresOwnerConfirmationOnFallback: true`)
- `loadProfile(profileOrOptions)`: 내장·외부 프로파일 로드 및 정규식 유효성 검증

---

## 2. `decision-gate.mjs` — 의사결정 위원회 Stage 1 게이트

아키텍처·운영 정책·우선순위 결정 안건을 심사해 Tier(`TIER_0` / `TIER_1` / `TIER_2`)와 라우팅 경로를 판정합니다.

### 2.1 CLI 사용법

```bash
# 일반 정책·설계 안건 Stage 1 게이트 실행
node ./src/decision-gate.mjs --state '{
  "case_id": "cache_strategy_q1",
  "question": "세션 캐시를 인메모리 LRU로 둘지 Redis 컨테이너를 추가할지 결정",
  "options": { "opt1": "인메모리 LRU 유지", "opt2": "Redis 컨테이너 추가" }
}'

# 고위험 PR 병합 사전 심사(Track A): advisoryOnly=true + PR 식별자 필수, --ledger로 동일 PR·patchId/headSha 멱등 캐시 조회
node ./src/decision-gate.mjs \
  --ledger ~/.orca/bots/decision-arbiter/memory/decisions \
  --compact \
  --state '{
    "case_id": "pr42_merge_advisory",
    "project": "krdn/gon-stock03",
    "advisoryOnly": true,
    "prNumber": 42,
    "headSha": "c271514e0e203dac7fa0285cb61300ee7decfacb",
    "patchId": "patch_pr42_v1",
    "category": "architecture_tradeoff",
    "question": "PR #42 Squash Merge 여부 심사"
  }'
```

#### CLI 옵션 및 Track A 불변식
- `--ledger <경로>`: 월별 결정 원장 디렉터리 또는 `.jsonl` 파일 경로. `advisoryOnly: true` 요청 시 동일 PR(또는 동일 스택 PR 집합) + `patchId`(우선) 또는 `headSha` 접두가 일치하는 완료된 만장일치(`UNANIMOUS_2`) `LOCK_OWNER_APPROVAL_ONLY` 판정이 있으면 `CACHED_ADVISORY_LOCKED`를 반환해 패널 워커 재기동을 생략한다(단독 PR 결과로 스택 PR을 적중시키는 부분 일치와 `degradedPanel`/불일치 행은 엄격 차단).
- `--compact`: 단일 행 JSON 출력.
- **`advisoryOnly` PR 필수 가드**: `prNumber`, `prs[]`, `prNumbers[]` 또는 레거시 PR 힌트가 전혀 없는 선행 설계(`TIER_1`) 질의에 `advisoryOnly: true`가 오용되면 즉시 `ERROR_FALLBACK_MANUAL`(`TIER_2`)로 거부한다.

### 2.2 반환 `gate.route` 종류

| `route` 값 | 기본 `tier` | 의미 및 후속 조치 |
| --- | :---: | --- |
| `LOCK_OWNER_APPROVAL_ONLY` | `TIER_2` | Hard Gate 접촉(`>= 0.30`) — 자동 결정 영구 금지, 반대 논거만 첨부해 소유자 승인 요청 |
| `FAST_TRACK_OWNER_APPROVAL_LOCKED` | `TIER_2` | 비금융·비보안 `riskClass`(`kis_order_ledger`·`security_infra_db` 제외) + `independentHeteroAuditPassed: true` + 4종 안전 플래그(`sameFamilyFallback`, `destructiveMigration`, `multiPrStackConflict`, `auditDisagreement`) 명시적 `false` + `1 <= prs.length < 3`(7자+ 지문) + `heteroAudit` 증거 일치 시 2인 블라인드 패널 생략, `TIER_2` 잠금 유지 후 소유자 최종 승인 상정 |
| `CACHED_ADVISORY_LOCKED` | `TIER_2` | `--ledger` 원장 멱등 캐시 적중 — 동일 PR/스택·`patchId`/`headSha` 기존 만장일치 판정(`cachedAdvisory`) 재사용, 패널 재기동 생략 및 `TIER_2` 잠금 유지 |
| `RUN_ADVISORY_PANEL_LOCKED` | `TIER_2` | `Track A` 사전 심사 — `TIER_2` 잠금을 유지한 채 Gemini 4 Carbon + Claude Opus 5.5 블라인드 패널 소집 |
| `NEED_FACT_CHECK` | `TIER_1` | 핵심 객관 사실 누락(`>= 0.70`) — 추측 결정 중단, 호출 봇에 사실 확인 항목 반환 |
| `FAST_PATH_SINGLE` | `TIER_0` | 가역적·저위험 단순 결정 — 2인 패널 생략, `tier0_auto`/`delegated` 모드에서 즉시 경량 처리 |
| `RUN_BLIND_PANEL` | `TIER_0` / `TIER_1` | 정책 선호·설계 트레이드오프 — Gemini 4 (일반 `TIER_1` `gemini-4-neon-high` · 고위험 `gemini-4-carbon-high`) × 1순위 Antigravity 3P `claude-sonnet-5-5-high` (2순위 비상 `codex` `gpt-6.2-sol`, 3순위 서브모델 반전 `Gemini 4`) 블라인드 2인 패널 기동 |
| `ERROR_FALLBACK_MANUAL` | `TIER_2` | 시크릿 필드 감지, `advisoryOnly` PR 식별자 누락, 또는 Jev 호출 오류 — Fail-Closed로 소유자 수동 판단 전환 |

### 2.3 출력 JSON 예시 및 `PANEL_PROFILES` 기본 스펙

`RUN_BLIND_PANEL` 또는 `RUN_ADVISORY_PANEL_LOCKED` 반환 시 `gate.panels`에는 코드 상수 `PANEL_PROFILES`가 그대로 포함됩니다(`Panelist C` 폐지, 2인 이종 가문 블라인드 대결 · Panelist A 고위험 `gemini-4-carbon-high` / 일반 `gemini-4-neon-high` · Panelist B 1순위 Antigravity 3P 상한 `claude-sonnet-5-5-high` → 2순위 비상 `codex` `gpt-6.2-sol`(`effort: "medium"`, `emergencyOnly: true`) → 3순위 동일 가문 서브모델 반전 `Gemini 4`, `allow3pOpus: false`):

```json
{
  "ok": true,
  "model": "deterministic-advisory-bypass",
  "gate": {
    "route": "RUN_ADVISORY_PANEL_LOCKED",
    "tier": "TIER_2",
    "category": "architecture_tradeoff",
    "requiresUserApproval": true,
    "runBlindPanel": true,
    "devilAdvocateOnly": true,
    "panels": {
      "panelistA": {
        "id": "carbon-4",
        "standardId": "neon-4",
        "agent": "antigravity",
        "model": "gemini-4-carbon-high",
        "standardModel": "gemini-4-neon-high",
        "effort": "high",
        "standardEffort": "high",
        "cliArgs": ["--model", "gemini-4-carbon-high", "--effort", "high"],
        "standardCliArgs": ["--model", "gemini-4-neon-high", "--effort", "high"],
        "lens": "아키텍처·정책 일관성·시스템 리스크"
      },
      "panelistB": {
        "id": "sonnet-5.5",
        "agent": "antigravity",
        "model": "claude-sonnet-5-5-high",
        "standardModel": "claude-sonnet-5-5-high",
        "effort": "high",
        "cliArgs": ["--model", "claude-sonnet-5-5-high", "--effort", "high"],
        "standardCliArgs": ["--model", "claude-sonnet-5-5-high", "--effort", "high"],
        "allow3pOpus": false,
        "max3pModel": "claude-sonnet-5-5-high",
        "quotaBucket": "3p-weekly",
        "blockOnSubscriptionError": true,
        "secondaryFallback": {
          "agent": "codex",
          "model": "gpt-6.2-sol",
          "effort": "medium",
          "emergencyOnly": true,
          "maxCodexModel": "gpt-6.2-sol",
          "cliArgs": ["--model", "gpt-6.2-sol", "--effort", "medium"]
        },
        "tertiaryFallback": {
          "agent": "antigravity",
          "model": "gemini-4-neon-xhigh",
          "standardModel": "gemini-4-hydrogen-high",
          "effort": "xhigh",
          "standardEffort": "high",
          "cliArgs": ["--model", "gemini-4-neon-xhigh"],
          "standardCliArgs": ["--model", "gemini-4-hydrogen-high", "--effort", "high"],
          "sameFamilyFallback": true,
          "requiresTrackAOnFallback": true,
          "requiresOwnerConfirmationOnFallback": true
        },
        "fallbackAgent": "codex",
        "fallbackModel": "gpt-6.2-sol",
        "fallbackEffort": "medium",
        "fallbackCliArgs": ["--model", "gpt-6.2-sol", "--effort", "medium"],
        "emergencyOnly": false,
        "maxCodexModel": "gpt-6.2-sol",
        "sameFamilyFallback": false,
        "lens": "구현 타당성·보안 경계·엣지 케이스·반대 논거"
      }
    }
  }
}
```

---

## 3. `arbiter-eval.mjs` — 의사결정 위원회 Stage 3 합의 판정기

Stage 2의 두 블라인드 패널(`panelA`: `carbon-4` / `neon-4`, `panelB`: `sonnet-5.5` / 비상 `codex` · 재가입 시 `opus-5.5`; 과거 `argon-4`·`astra-6.2` 레거시 원장 하위 호환)이 독립 제출한 JSON을 합산하여 최종 판정(`verdict`)을 내리고, `--append-log` 지정 시 정규화 메타데이터(`caseId`, `project`, `advisoryOnly`, `prNumber`, `headSha`, `patchId`, `prs[]` 등)와 함께 월별 감사 로그(`YYYY-MM.jsonl`)를 자동 기록합니다.

### 3.1 CLI 사용법 및 입력 JSON 포맷

```bash
node ./src/arbiter-eval.mjs \
  --file /tmp/stage3-input.json \
  --append-log ~/.orca/bots/decision-arbiter/memory/decisions \
  --compact
```

```json
{
  "gateTier": "TIER_0",
  "mode": "tier0_auto",
  "panelA": {
    "panelist": "carbon-4",
    "choice": "opt1",
    "confidence": 0.91,
    "recommended_tier": "TIER_0",
    "rationale": "외부 상태 변경이 없는 가역적 내부 헬퍼 분리임",
    "must_have_conditions": ["기존 단위 테스트 100% 통과 확인"],
    "strongest_counterargument": "파일 수가 1개 늘어남",
    "evidence_gaps": []
  },
  "panelB": {
    "panelist": "opus-5.5",
    "choice": "opt1",
    "confidence": 0.89,
    "recommended_tier": "TIER_0",
    "rationale": "순환 참조를 해소하며 롤백 비용이 낮음",
    "must_have_conditions": ["export 시그니처 하위 호환 유지"],
    "strongest_counterargument": "초기 import 경로 수정 필요",
    "evidence_gaps": []
  }
}
```

### 3.2 `mode` 옵션별 동작 차이

- `"shadow"`: Phase 1 검증 모드 — `TIER_0` 만장일치여도 자동 확정하지 않고 `RECOMMEND_TO_OWNER` 반환.
- `"tier0_auto"`: Phase 2 표준 HOTL 모드 — `effectiveTier === "TIER_0"` & 만장일치(`UNANIMOUS_2`) & `evidence_gaps` 0건일 때 `AUTO_APPROVE_TIER_0` (`autoApproved: true`) 반환.
- `"delegated"`: **Phase 3 위임 모드** — 소유자가 명시 위임한 특정 `TIER_1` 정책(`delegatedAllowed: true`)까지 만장일치·근거 공백 0건 시 `AUTO_APPROVE_DELEGATED_TIER_1`로 자율 확정 확장.

---

## 4. `taste-ledger.mjs` — 인간의 5% 안목(Taste) 원장 및 루브릭 변환기

소유자의 최종 선택과 기각 사유를 기록하고, 이를 일치율 통계 및 TypeSafe Jev `noul` 평가 질문으로 변환합니다.

### 4.1 CLI 서브커맨드

```bash
# 1) 소유자 결정 및 재사용 가능한 Taste 루브릭 기록
node ./src/taste-ledger.mjs record \
  --ledger ./taste-ledger.jsonl \
  --entry '{
    "caseId": "pr55_dashboard_layout",
    "project": "my-web-app",
    "domain": "ui_ux",
    "tier": "TIER_1",
    "agentRecommendedChoice": "opt1",
    "ownerChoice": "opt2",
    "tasteSummary": "대시보드 첫 화면에는 핵심 KPI 3개만 두고 세부 표는 탭 아래로 숨긴다",
    "rubricCriterion": {
      "id": "kpi_card_limit",
      "question": "대시보드 최상단 요약 영역이 핵심 지표 3개 이하로 간결하게 구성되었는가?",
      "positiveCriteria": "최상단 KPI 카드가 3개 이하이며 시각적 여백과 주 행동이 뚜렷함",
      "negativeCriteria": "최상단에 4개 이상의 지표나 복잡한 테이블이 과밀하게 노출됨",
      "weight": 1.3
    }
  }'

# 2) 에이전트-소유자 일치율 및 tier0_auto 승격 자격 조회
node ./src/taste-ledger.mjs stats --ledger ./taste-ledger.jsonl --project my-web-app

# 3) 누적된 안목을 Jev 평가 질문 JSON으로 내보내기
node ./src/taste-ledger.mjs export-jev --ledger ./taste-ledger.jsonl --domain ui_ux
```

---

## 5. `eval-harness.mjs` — 2계층 하이브리드 정량 평가기

보호 대상 파일의 `SHA-256` 매니페스트 생성·검증과 `0.00 ~ 100.00` 통합 스칼라 채점을 수행합니다.

### 5.1 CLI 서브커맨드

```bash
# 1) 보호할 평가 데이터·테스트 파일들의 SHA-256 해시 매니페스트 생성
node ./src/eval-harness.mjs freeze --files "tests/triage-router.test.mjs,profiles/gon-stock03.json" > /tmp/frozen.json

# 2) 평가 명세 JSON으로 통합 점수(0~100) 산출
node ./src/eval-harness.mjs score --spec /tmp/eval-spec.json
```

#### `eval-spec.json` 작성 예시

```json
{
  "frozenManifest": {
    "/abs/path/to/golden.json": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
  },
  "hardGates": [
    { "id": "typecheck", "passed": true },
    { "id": "unit_tests", "passed": true }
  ],
  "deterministicMetrics": [
    { "id": "accuracy", "direction": "higher_is_better", "floor": 0.5, "target": 1.0, "weight": 1.5, "value": 0.92 },
    { "id": "bundle_kb", "direction": "lower_is_better", "target": 150, "ceiling": 400, "weight": 1.0, "value": 180 }
  ],
  "tasteScores": {
    "taste_ste_ko_lead_conclusion": 0.94,
    "taste_ui_focused_hierarchy": 0.88
  },
  "categoryWeights": { "deterministic": 0.75, "taste": 0.25 },
  "locDelta": 45
}
```

---

## 6. `rsi-climber.mjs` — 가드레일 내장 Keep-or-Revert 등반 엔진

격리 자식 브랜치에서 예산과 가드레일 안에서 반복 실험을 수행하고 개선된 커밋만 남깁니다.

### 6.1 Node.js API 사용 예제

```javascript
import { createFrozenManifest } from "./src/eval-harness.mjs";
import {
  createGitWorkspaceAdapter,
  formatAttentionDigest,
  runHillClimbLoop,
} from "./src/rsi-climber.mjs";

// 1. 보호 파일 해시 잠금 및 격리 Git 워크트리 어댑터 초기화 (main/master에서는 자동 차단됨)
const frozenManifest = createFrozenManifest(["./eval/golden.json", "./tests/app.test.mjs"]);
const workspace = createGitWorkspaceAdapter("/path/to/isolated-child-worktree");

// 2. 자율 Hill Climbing 루프 실행
const summary = await runHillClimbLoop({
  maxIterations: 6,            // 최대 6회 가설 실험
  maxWallTimeMs: 15 * 60_000,  // 최대 15분 예산
  maxConsecutiveReverts: 3,    // 연속 3회 미개선 시 조기 종료(서킷 브레이커)
  minImprovement: 0.5,         // 최소 +0.5점 이상 상승 시에만 Keep
  holdoutTolerance: 0,         // Holdout 점수 하락 절대 불허(과적합 차단)
  frozenManifest,
  scopeFence: {
    allowedPatterns: ["^src/prompts/", "^src/ranking\\.ts$"],
    forbiddenPatterns: ["^tests/", "^eval/", "(^|/)\\.env"],
  },
  workspace,
  evaluateTrain: async () => { /* Train 스칼라 평가 결과 반환 */ },
  evaluateHoldout: async () => { /* Holdout 스칼라 평가 결과 반환 */ },
  proposeMutation: async ({ iteration, baselineTrainScore, lowestComponents, history }) => {
    // 가장 점수가 낮은 lowestComponents[0]을 개선하는 단일 변경 수행 후 가설 설명 반환
    return { hypothesis: `약점 지표(${lowestComponents[0]?.id}) 보완 규칙 적용` };
  },
  ledgerPath: "./logs/rsi-history.jsonl",
});

// 3. 인간 보고용 STE-KO 3줄 성적표 출력
console.log(formatAttentionDigest(summary, "랭킹 프롬프트 야간 최적화"));
```

### 6.2 `decideKeepOrRevert` 판정 코드 일람

| `action` | `reasonCode` | 발생 조건 |
| :---: | --- | --- |
| `REVERT` | `TAMPERED_FROZEN_FILES` | 보호 파일 `SHA-256` 해시 불일치 또는 파일 삭제 감지 |
| `REVERT` | `OUT_OF_SCOPE_EDIT` | 변경 파일 없음, 금지 경로 접촉, 또는 `allowedPatterns` 외부 파일 수정 |
| `REVERT` | `HARD_GATE_FAILED` | Train 또는 Holdout의 이진 Hard Gate 실패 (`totalScore == 0`) |
| `REVERT` | `HOLDOUT_REGRESSION` | Train 점수는 올랐으나 Holdout 점수가 `holdoutTolerance`를 넘어 하락(과적합) |
| `REVERT` | `INSUFFICIENT_IMPROVEMENT` | `candidateTrainScore - baselineTrainScore < minImprovement` |
| **`KEEP`** | `SCORE_IMPROVED_AND_VERIFIED` | 모든 안전 가드레일 통과 + Train 최소폭 이상 상승 + Holdout 무퇴보 입증 |

---

## 7. `automation-precheck.mjs` — 스케줄 자동화 Fail-Open 사전 검사기

Orca 스케줄 자동화의 `--precheck` 훅에 연결하여 불필요한 LLM 깨우기를 사전에 차단합니다.

### 7.1 Orca `--precheck` 종료 코드 규약
- **`exit 0`**: 자동화 정상 실행 (오류·예외 발생 시에도 조용한 누락 방지를 위해 반드시 `0` 반환 — **Fail-Open**)
- **`exit 1`**: 스킵 조건이 100% 입증됨 → LLM 세션을 깨우지 않고 `skipped_precheck`로 종료

### 7.2 CLI 사용법 및 신규 이벤트 사전검사

```bash
# 1) 범용 주간 드리프트 점검 스킵 검사 (최근 7일 커밋 0건 + 클린 워킹트리 + 유효 .project-map 시 exit 1)
node ./src/automation-precheck.mjs --mode weekly-ops-drift --repo /path/to/project

# 2) KRX 한국거래소 휴장일·주말 스킵 검사 (평일 금융 자동화용)
node ./src/automation-precheck.mjs --mode krx-trading-day --date 2026-12-25

# 3) CI 실패 이벤트(ci-failed) Fail-Closed 사전검사
# (defaultBranch 누락·기본 브랜치·종료 워커·만료 watch-pr·고아 실패 -> RUN exit 0, 활성 working 워커 또는 유효 watch-pr -> SKIP exit 1)
node ./src/automation-precheck.mjs ci-failed \
  --branch feat/my-change --default-branch master \
  --has-live-active-worker true --worker-state working --compact

# 4) PR 오픈 이벤트(pr-opened) 중복·종결 노이즈 차단 사전검사
# (CLOSED/MERGED 또는 already-audited-oids OID 일치 -> SKIP exit 1, 신규 PR -> RUN exit 0)
node ./src/automation-precheck.mjs pr-opened \
  --repo krdn/gon-orca-bots --pr 18 --pr-state OPEN \
  --head-ref-oid abc1234 --already-audited-oids "def5678" --compact
```

- **주요 Export**: `evaluateKrxTradingDayPrecheck`, `evaluateWeeklyOpsPrecheck`, `evaluateCiFailedPrecheck`, `evaluatePrOpenedPrecheck`, `parseKrxCalendarText`, `isWeekendKst`.

---

## 8. `gon-stock03-eval.mjs` — `gon-stock03` 도메인 전용 평가 어댑터

`gon-stock03` 메인 저장소를 수정하지 않고 장전 브리핑 JSON과 `morning-replay.ts` 결과를 `0~100점` 스칼라 점수로 채점합니다.

### 8.1 CLI 사용법

```bash
# 1) 장전 브리핑 품질 채점 (--use-jev 추가 시 TypeSafe Jev 암묵지 루브릭 3종 동시 반영)
node ./src/gon-stock03-eval.mjs briefing --file /path/to/morning-report.json --use-jev

# 2) 장중 관측 JSON으로 전략 리플레이 실행 후 Train / Holdout 점수 분리 산출
node ./src/gon-stock03-eval.mjs replay \
  --observations /path/to/observations.json \
  --policy adaptive \
  --repo ~/llm-projects/gon-stock03
```

### 8.2 도메인 Hard Gates 및 연속 지표 요약

| 평가 모드 | Hard Gates (하나라도 위반 시 `0점`) | 결정론 연속 지표 (`0.0 ~ 1.0` 정규화) |
| --- | --- | --- |
| **`briefing`** | ① 단정적 매수·매도 지시어 부재<br>② 모든 `views`/`counter`의 `https://` URL 및 8~200자 원문 직접 인용(`quote`) 존재<br>③ `counter` 존재 시 `views`와 URL·기관(`hostname`)·발행자 완전 독립 | • `source_coverage_ratio` (수집 성공률, 가중치 `1.2`)<br>• `institution_diversity` (고유 발행 기관 수, 목표 3곳, 가중치 `1.0`)<br>• `counter_symmetry` (반대 근거 대칭성, 가중치 `1.3`)<br>• `macro_completeness` (FRED 3종 완결성, 가중치 `0.8`) |
| **`replay`** | ① 거래비용 반영 (`feeBps + slippageBps > 0`)<br>② `train` / `test` 날짜 엄격 시간순 분리 (미래 참조 차단)<br>③ 최대 낙폭(`<= 15%`) 및 일중 최악 낙폭(`<= 8%`) 한도 준수 | • `excess_return_vs_hold` (보유 유지 대비 초과수익, 가중치 `1.2`)<br>• `max_drawdown_control` (최대 낙폭 방어율, 가중치 `1.4`)<br>• `risk_adjusted_calmar` (위험조정수익비, 가중치 `1.1`)<br>• `paired_5d_t_stat` (5거래일 블록 쌍체 $t$-통계량, 가중치 `1.3`) |

---

## 9. `token-audit.mjs` — 실시간 0-토큰 실효 비용·컨텍스트 위생 감사기

LLM을 전혀 호출하지 않고(`0 LLM Tokens`) Antigravity 브레인 로그(`~/.gemini/antigravity-cli/brain` 및 `~/.config/orca/agy-sessions/<sid>/brain/<cid>` 2단계 스캔, `realpathSync` 루트 간 중복 차단), 로컬 Claude Code CLI 로그(`~/.claude/projects/**/*.jsonl`), 각 봇 `SOUL.md`/`MEMORY.md` 크기, `decision-arbiter` 결정 원장(및 과거 Codex 로그 하위 호환)을 64KB 청크 동기 I/O로 집계해 실효 토큰 비용과 위생 경보를 산출합니다. 전사 본문·비밀값·계좌 정보는 절대 출력하지 않습니다.

### 9.1 CLI 사용법

```bash
# 최근 7일 전체 감사 보고서(JSON)
node ./src/token-audit.mjs --days 7

# 최근 3일 요약(--compact: providerFormulas · totalsByProvider · 상위 8개 역할/모델 및 hygiene 경보만 단일 행 출력)
node ./src/token-audit.mjs --days 3 --compact
```

### 9.2 집계 원칙 및 주요 Export 함수

- **실효 토큰 공식 (`formula` · `providerFormulas`)**:
  - Antigravity / Codex: `effectiveTokens = Math.round(uncachedInput + 0.1 * cachedInput + output)`
  - Claude Code CLI: 추정 `effectiveTokens = Math.round(input + 1.25 * cacheCreation + 0.1 * cacheRead + output)` (`5m 1.25x` 추정; `cacheCreation5mInputTokens`·`cacheCreation1hInputTokens` 별도 보존, `totalsByProvider`·`roleBreakdown`·`modelBreakdown` 반올림/합계 일치)
- **Antigravity 중복 제거 & 윈도우 필터**: `transcript.jsonl` 단일 소스만 집계(`transcript_full.jsonl`은 첫 24KB 헤더만 보조 참조), `step_index:type` 중복 제거, `options.cutoffMs` 이전 턴 제외, `agyBrainDir`·`orcaAgySessionsDir` 간 `realpathSync` 중복 차단, `firstTurnContextTokens`·`modelSwitchCount`·`modelSwitchZeroCacheCount`·`modelSwitchUncachedTokens`·`byModel` 집계(비어 있거나 `"unknown"` 모델은 전환 제외).
- **Claude CLI 파서 (`parseClaudeSessionFile`)**: `message.id || uuid` 기준 마지막 유효 스냅샷 1건만 채택하고 `model === "<synthetic>"` 또는 `isApiErrorMessage === true`는 `syntheticErrorTurns`·`subscriptionErrorTurns`로 분리 집계해 정상 토큰·`firstTurnContextTokens`·`coldStartBloatWarnings`에서 제외.
- **테스트 격리 규칙**: `codexDir`·`agyBrainDir`·`orcaAgySessionsDir`·`claudeProjectsDir` 중 하나라도 `options`에 포함되면 미지정 `orcaAgySessionsDir`·`claudeProjectsDir`는 자동 비활성화(`null`)되며, 각 옵션에 명시적 `null` 전달 시 해당 소스를 비활성화.
- **위생 경보(`hygiene`)**: `memoryWarnings`(`MEMORY.md > 3000B`), `coordinatorBloatWarnings`(총괄 세션 사용자 메시지 `>= 12`), `modelSwitchZeroCacheWarnings`(모델 전환 시 `cache_read_tokens === 0` 관측 지표), `coldStartBloatWarnings`(`firstTurnContextTokens >= coldStartWarnTokens`, 기본 `50000`, synthetic 전용 세션 제외), `claudeSyntheticErrorCount`, `claudeSubscriptionErrorCount`, `ledgerAudit`.
- **주요 Export**: `DEFAULT_CODEX_DIR`, `DEFAULT_AGY_BRAIN_DIR`, `DEFAULT_ORCA_AGY_SESSIONS_DIR`, `DEFAULT_CLAUDE_PROJECTS_DIR`, `runTokenAudit(options?)`, `parseAntigravitySessionDir(sessionDir, options?)`, `parseClaudeSessionFile(filePath, options?)`, `classifyClaudeRole(...)`, `parseCodexSessionFile(filePath)`, `auditBotPromptSizes(botsDir?, memoryWarnBytes?)`, `auditDecisionLedgers(decisionsDir?)`, `computeEffectiveTokens(...)`, `computeClaudeEffectiveTokens(...)`.

---

## 10. `post-close-sync.mjs` — `gon-stock03` 장후 시세·마스터 동기화 및 장후 마감 기록 헬퍼

`gon-stock03-ops` 평일 `15:40` 장후 동기화 작업에서 에이전트의 다중 턴 `curl`·폴링·장후 마감 호출 루프를 단일 결정론 실행 1회로 압축하는 헬퍼입니다 (`krdn/gon-stock03#416` 장후 마감 정렬 및 `item:535` 코어 유니버스 확장·`-135일` 백필 + ETF PDF 훅 대응 반영).

### 10.1 CLI 사용법

```bash
# 기본 로컬 4304 서버 대상 장후 시세·마스터 동기화 및 조건부 장후 마감 지표 기록
# (기본값: --limit 35, --max-wait-ms 180000 [3분], --poll-interval-ms 2000, --morning-timeout-ms 60000)
node ./src/post-close-sync.mjs --base-url http://127.0.0.1:4304

# 선택 옵션: 종목 상한·폴링 최대 대기 시간·KRX 비거래일 내부 사전 가드·장후 마감 타임아웃 지정
node ./src/post-close-sync.mjs --base-url http://127.0.0.1:4304 --limit 35 --max-wait-ms 180000 --check-krx-day --morning-timeout-ms 60000
```

#### 주요 CLI 옵션

| 옵션 | 기본값 | 설명 및 검증 규약 |
| --- | :---: | --- |
| `--base-url <url>` | `http://127.0.0.1:4304` | 로컬 `gon-stock03` API 기본 주소 |
| `--limit <n>` | `35` | `POST /api/data/sync` 종목 상한(`DEFAULT_SYNC_LIMIT = 35`). 명시적 `--limit <n>` 인자는 기존 범위 내에서 100% 하위 호환 |
| `--max-wait-ms <ms>` | `180000` | 완료 폴링 클라이언트 최대 대기 시간(`DEFAULT_MAX_WAIT_MS = 180_000`, 3분). **`1000`~`1800000`ms 범위의 양의 정수**만 허용하며, 누락·형식 오류·범위 초과 시 HTTP 요청 없이 `INVALID_MAX_WAIT_MS` 오류 메시지와 종료 코드 `1`로 즉시 실패 |
| `--poll-interval-ms <ms>` | `2000` | `GET /api/data/sync?limit=5` 폴링 간격 |
| `--morning-timeout-ms <ms>` | `60000` | `GET /api/morning`·`POST /api/morning/close` 요청 타임아웃(`DEFAULT_MORNING_TIMEOUT_MS`) |
| `--iso-date <YYYY-MM-DD>` | 당일 KST | 동기화 대상 기준 일자 (당일 외 지정 시 `POST /api/morning/close`는 `skipped_non_today`로 생략) |
| `--state-file <path>` | `~/.orca/bots/gon-stock03-ops/memory/post-close-sync-state.json` | 연속 `4304_DOWN` 거래일 상태 파일 경로 (비밀값 미저장) |
| `--check-krx-day` | `false` | KRX 확정 휴장일·주말 내부 사전 가드 활성화 (`--calendar-file`, `--holidays-file` 병행 가능) |

### 10.2 실행 시퀀스 및 안전·오류 처리 규약

1. *(선택)* `--check-krx-day` 지정 시 `evaluateKrxTradingDayPrecheck()`로 주말·KRX 확정 휴장일을 사전 판정해 비거래일이면 HTTP 요청 `0`건으로 즉시 스킵(`status: "NON_TRADING_DAY"`, `morningClose.status: "skipped_non_trading_day"`).
2. `GET /api/state`로 로컬 4304 서버 기동 여부 및 `connection.configured`·`balance` 캐시 존재 확인 (미기동 시 자동 기동·DB 직접 접근 금지; 대용량 이벤트 목록을 감안해 별도 응답 상한 `MAX_STATE_RESPONSE_BYTES = 16 MiB` 적용, 초과 시 `4304_DOWN`이 아닌 `STATE_RESPONSE_TOO_LARGE`·`escalateToOrchestrator: true`·종료 코드 `1`).
3. `4304_DOWN` 발생 시 상태 파일(`post-close-sync-state.json`)에 날짜만 기록하고 **단발(1거래일)은 `escalateToOrchestrator: false`**, **연속 2거래일 이상일 때만 `escalateToOrchestrator: true`** 반환.
4. `configured === true`이고 `balance`가 비어 있을 때만 `POST /api/kis/check`를 1회 호출(`X-Workbench: local`, 계좌번호·잔고 금액은 절대 출력·저장하지 않음).
5. `POST /api/data/sync` (`{ trigger: "post_close", limit, includeMaster: true }`, 기본 `limit: 35`) 호출 후 `GET /api/data/sync?limit=5`를 `active === null` 및 비-`running` 종료 상태까지 폴링해 최종 동기화 상태(`succeeded`/`skipped`/`partial`/`failed`)를 확정한다. 제한 시간(`maxWaitMs`, 기본 `180_000ms`) 초과 시 `SYNC_TIMEOUT`(`ok: false`, `timeoutScope: "client_polling_only"`, `serverSyncMayStillBeRunning: true`, `escalateToOrchestrator: true`, CLI 종료 코드 `1`)으로 실패 처리한다.
   - **서버 비동기 분리 계속 실행 주의**: `SYNC_TIMEOUT`은 **폴링 클라이언트의 대기만 타임아웃**된 것이며, 로컬 4304 서버에서 실행 중인 비동기 동기화 작업은 중단·취소되지 않고 **서버 백그라운드에서 계속 진행 중일 수 있다**. 후속 재실행(409 `COLLECTION_ACTIVE` 위험)이나 에스컬레이션 전 `GET /api/data/sync?limit=5`로 서버 측 실제 완료 여부를 확인한다.
6. **장후 마감 지표 조건부 1회 정렬 (`krdn/gon-stock03#416`)**: `data/sync`가 `succeeded`로 완료된 직후, 대상 일자가 당일 KST(`isoDate === todayKst`)일 때만 `GET /api/morning?day=<YYYY-MM-DD>`를 조회한다(당일 외 `--iso-date` 지정 시 `skipped_non_today`로 생략, 응답 크기 상한 `1 MiB`).
   - `report !== null && (close === null || close.hold == null)`이고 `closeWarning?.canClose !== false`: `X-Workbench: local` + `Content-Type: application/json` 헤더로 `POST /api/morning/close` (`{ "id": report.id }`)를 **정확히 1회** 호출(`morningClose.status: "closed"`, 기본 타임아웃 `60_000ms`). 미완성 마감(`close.hold == null`)도 서버 정책과 동일하게 1회 재마감을 허용한다.
   - `report !== null && close !== null && close.hold != null`: 중복 호출 없이 멱등 스킵(`morningClose.status: "already_closed"`, `ok: true`, 종료 코드 `0`).
   - `report === null`: 호출 없이 누락 사유를 구조화 기록(`morningClose.status: "morning_report_missing"`, `ok: true`, 종료 코드 `0`).
   - `closeWarning?.canClose === false`: 무의미한 400 실패·반복 에스컬레이션을 막기 위해 사전 스킵(`morningClose.status: "morning_close_blocked"`, `reasonCode` 기록, `ok: true`, 종료 코드 `0`; 미승인 관찰 리포트 등 `closeWarning == null`은 정상 진행).
   - `report.day !== isoDate`: 리포트 일자 불일치 시 안전 스킵(`morningClose.status: "morning_report_date_mismatch"`, `ok: true`).
   - `GET /api/morning` 또는 `POST /api/morning/close` 4xx/5xx·타임아웃·응답 상한 초과 실패 시: `syncOk: true` 및 기존 `syncStatus`를 보존한 채 `ok: false`, `status: "MORNING_CLOSE_FAILED"`, `escalateToOrchestrator: true`, 시크릿 마스킹(`sanitizeErrorText`)이 적용된 `morningClose` 구조화 진단(`status`, `httpStatus`, `reasonCode`, `reason`)을 반환하고 CLI 종료 코드 `1`로 종료.
   - 주문 승인(`/api/morning/approve`), 주문 발주, 이월 감시 기동, 전략 무장(`/api/autopilot/arm`) 경로는 절대 호출하지 않음.
7. **주요 Export**: `runPostCloseSync(options?)`, `runMorningCloseCheck(params)`, `updateDownStreakState(stateFile, isoDate, isDown)`, `parseMaxWaitMsArg(rawValue)`, `parseCliArgs(args)`, `sanitizeErrorText(raw)`, `DEFAULT_SYNC_LIMIT`, `DEFAULT_MAX_WAIT_MS`, `MIN_MAX_WAIT_MS`, `MAX_MAX_WAIT_MS`, `DEFAULT_MORNING_TIMEOUT_MS`, `MAX_RESPONSE_BYTES`, `MAX_STATE_RESPONSE_BYTES`.

---

## 11. `rsi-runner.mjs` — 샌드박스 무인 RSI 드라이버 & 계통 원장 v2

`rsi-guard.mjs`(Git 하드닝·변경집합 TOCTOU 방어), `rsi-exec.mjs`(`bwrap` 커널 샌드박스·프로세스 그룹 종료·3종 변이 어댑터), `rsi-program.mjs`(`rsi-program/1` 계약 잠금·2단계 평가 강제·계통 원장 v2)를 결합해 격리 링크 워크트리(`rsi/` 브랜치)에서 무인 자율 등반을 수행합니다. **단일 `argv` 평가는 영구 금지(`SINGLE_COMMAND_EVAL_FORBIDDEN`)되며 반드시 `subject`+`scorer` 2단계 분리 형식**만 허용합니다. 원격 푸시·PR 생성·시스템 설치는 절대 수행하지 않습니다. 상세 스키마·위협 모델·복구 절차는 **[`docs/RSI_GUIDE_AND_PLAYBOOK.md`](./RSI_GUIDE_AND_PLAYBOOK.md)**, 복사 즉시 실행 스타터 예제는 **[`examples/rsi/`](../examples/rsi/README.md)**를 참조하세요.

### 11.1 CLI 서브커맨드

```bash
# 1) 신뢰 기준 SHA의 Git blob에서 계약·평가기·고정 데이터를 0444 스냅샷으로 고정(사전 계획 확인)
node ./src/rsi-runner.mjs lock --worktree /path/to/linked-wt --program-ref HEAD:examples/rsi/program.example.md [--run-dir <abs>] [--compact]

# 2) 커널 샌드박스(bwrap) 강제 아래 무인 Keep-or-Revert 등반 실행 (미가용 시 종료 코드 4)
node ./src/rsi-runner.mjs run --worktree /path/to/linked-wt --program-ref HEAD:examples/rsi/program.example.md \
  [--holdout-dir <abs>] [--max-iterations <N>] [--dry-run] [--compact]

# 3) 런 디렉터리 잠금·스냅샷·패치·원장 v2 무결성 사후 재검증 (lock 직후 원장 부재 검증 시 --allow-missing-ledger)
node ./src/rsi-runner.mjs verify --run-dir ~/.local/state/gon-orca-bots/rsi/<runId> [--worktree /path/to/linked-wt] [--allow-missing-ledger] [--compact]

# 4) 중단된 런의 PREPARE / iteration / run_end 저널 대비 마지막 확정 SHA 판별 (읽기 전용)
node ./src/rsi-runner.mjs recover --run-dir ~/.local/state/gon-orca-bots/rsi/<runId> [--worktree /path/to/linked-wt] [--compact]

# 5) 원장 v2로부터 인간 보고용 STE-KO 3줄 성적표 재생성
node ./src/rsi-runner.mjs digest --run-dir ~/.local/state/gon-orca-bots/rsi/<runId> [--label <이름>] [--compact]
```

### 11.2 종료 코드 및 핵심 Export
- **종료 코드**: `0` 정상 종료(개선 0건·`--dry-run` 포함), `1` 전 회차 예외(`STOPPED_ERROR_BUDGET` 등) 또는 미처리 예외, `2` 계약·격리 전제·잠금·`verify` 실패, `3` 치명적 보안 가드 위반 비복구 격리 중단(`GIT_CONTROL_TAMPERED` · `SENTINEL_TAMPERED` · `EVALUATOR_RUNTIME_TAMPERED` · `IGNORED_TREE_CORRUPTED` · `WORKSPACE_RECOVERY_FAILED` · `LINGERING_MUTATION_PROCESS`), `4` 샌드박스 미가용(`--allow-unsandboxed` 미지정) 또는 복구 격리 보류(`quarantined`).
- **주요 Export**:
  - `rsi-guard.mjs`: `RSI_HARD_FORBIDDEN`, `computeImportClosure`, `normalizeRepoPath`, `createHardenedGit`, `collectChangeSet`, `snapshotIgnoredTree`, `canRestoreIgnoredDiff`, `restoreIgnoredTree`, `snapshotGitControlFiles`, `sanitizeSubject`, `redactHistoryForProposer`, `createGuardedGitWorkspace`.
  - `rsi-exec.mjs`: `runBoundedProcess`, `detectSandbox`, `buildBwrapArgs`, `buildMutationEnv`, `createPatchJsonAdapter`, `createCommandAdapter`, `createAgentCliAdapter`.
  - `rsi-program.mjs`: `parseProgramMarkdown`, `validateProgramContract`, `createProgramLock`, `verifyProgramLock`, `readRsiLedger`, `validateLedgerTransitions`, `analyzeLedgerRecovery`.

---

## 12. `rsi-reflect.mjs` — 0-토큰 실패 부검 클러스터링 · 격리 Holdout 대기열 · 압축 게이트

LLM 호출 `0토큰`·네트워크 호출 `0회`로 `decision-arbiter` 원장(PR 식별 5변종 흡수), `taste-ledger.jsonl`(`aligned === false`), `rsi` 원장 v1/v2(보안 가드 위반 분리), GitHub 리뷰/CI 스냅샷을 정규화해 사전순 고정 Union-Find(Jaccard `>= 0.6`, `minSupport`, `minDistinctRefs`) 군집화·반감기 랭킹·격리 Holdout 후보 도출 및 프롬프트 비대화 차단(`evaluateCompressionGate`)을 수행합니다. 상세 운영 워크플로우는 **[`docs/RSI_GUIDE_AND_PLAYBOOK.md`](./RSI_GUIDE_AND_PLAYBOOK.md)**를 참조하세요.

### 12.1 CLI 서브커맨드

```bash
# 1) 다중 원장·스냅샷 기반 결정론 실패 클러스터링 및 격리 Holdout 후보 대기열 산출
node ./src/rsi-reflect.mjs summarize \
  --project krdn/gon-orca-bots \
  --decisions-dir ~/.orca/bots/decision-arbiter/memory/decisions \
  --taste-ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl \
  --rsi-dir ~/.local/state/gon-orca-bots/rsi \
  --as-of 2026-12-01T00:00:00+09:00 \
  --split-salt-file ~/.local/state/gon-orca-bots/sealed/split.salt \
  --out-holdout-queue ~/.local/state/gon-orca-bots/reflect/holdout-candidates.jsonl \
  --compact

# 2) 프롬프트·문서 패치 비대화 Hard Gate 검사 (SOUL.md 영구 차단, 80% 포화 시 1-in-1-out, 5-gram 중복 > 0.5 차단)
node ./src/rsi-reflect.mjs check-budget \
  --path SKILL.md \
  --before-file /tmp/before.md \
  --after-file /tmp/after.md \
  --score-gain 2.0 \
  --compact
```

### 12.2 주요 Export
- `loadReflectInputs`, `normalizeEvents`, `normalizeRepoKey`, `extractPrRefsFromRecord`, `extractSignature`, `clusterFailures`, `rankClusters`, `deriveHoldoutCandidates`, `buildReflectionDigest`, `evaluateCompressionGate`.

---

## 13. `context-hygiene.mjs` — 0-토큰 컨텍스트 모순 탐지 · 로컬 교체안 · 라벨링 큐 · 일일 게이트

`SOUL.md`·`MEMORY.md`·`SKILL.md`·절차 노트·라우팅 프로필·정적 `.mjs` 기본값·템플릿·열린 Item·`claude-mem` SQLite를 읽기 전용으로 점검해 `CH001`~`CH009` 및 `CM001`~`CM003` 모순·오염을 탐지한다. 쓰기 출력은 `~/.local/state/gon-orca-bots/context-hygiene/` 감옥(`0700`/`0600`, 덮어쓰기·심볼릭 링크 거부)으로 엄격 제한하며 `apply`·`delete`·`forget`은 구현하지 않는다.

### 13.1 CLI 사용법

```bash
STATE="$HOME/.local/state/gon-orca-bots/context-hygiene"
AS_OF="$(date -Iseconds)"
REPORT="$STATE/reports/scan-$(date +%Y%m%dT%H%M%S%z).json"

# 1) 전체 스캔 (종료 코드: 0=정상/info, 1=warning/high, 2=오류/필수소스실패, 3=critical; --out 지정 시 stdout은 축약 요약)
node ./src/context-hygiene.mjs scan --as-of "$AS_OF" --out "$REPORT" --compact

# 2) 로컬 교체안 번들 생성 (originals/ · proposal.json · REVIEW.md, 원본 불변; 사용자 정책 사용 시 --policy 동일 지정)
node ./src/context-hygiene.mjs propose --report "$REPORT" --out-dir "$STATE/proposals" --compact

# 3) 라벨링 큐 JSONL 내보내기 (경로 독립 레이어 검증·전역/네이티브/claude-mem 차단·고위험 비밀 제외·시크릿 레닥션)
node ./src/context-hygiene.mjs export-labeling-queue --report "$REPORT" --out "$STATE/queues/q.jsonl" --max 200 --compact

# 4) 일일 Orca precheck 게이트 (0=새 critical/오류로 실행, 1=새 critical 없음 건너뜀)
node ./src/context-hygiene.mjs gate --as-of "$AS_OF" --compact

# 5) 알림 완료 기록 및 해소 항목 정리 (파일명 notified.json 고정, context-hygiene-notified/1)
node ./src/context-hygiene.mjs mark-notified --report "$REPORT" --notified "$STATE/notified.json" --fingerprint "<critical-sha256>" --compact
node ./src/context-hygiene.mjs mark-notified --report "$REPORT" --notified "$STATE/notified.json" --prune --compact
```

### 13.2 주요 Export
- `DEFAULT_POLICY`, `REPORT_SCHEMA`, `PROPOSAL_SCHEMA`, `LABEL_SCHEMA`, `GATE_SCHEMA`, `NOTIFIED_SCHEMA`, `collectSources`, `scanDocuments`, `scanClaudeMem`, `buildReport`, `buildProposals`, `exportLabelingQueue`, `evaluateGate`, `markNotified`, `main`.
- 상세 규칙·가드·경로 감옥·2단계 조건부 RSI 계약은 **[`docs/plans/context-hygiene-spec.md`](./plans/context-hygiene-spec.md)** 및 **[`docs/intent/context-hygiene.md`](./intent/context-hygiene.md)**를 참조하세요.

---

## 14. `model-advisor.mjs` — 로컬 OAuth 모델·할당량·Artificial Analysis 평가 어드바이저

로컬 OAuth 적격 공급자(`antigravity`, `claude`, `codex`, `opencode`; 비OAuth API 키·독립 `gemini` CLI 제외, 기본 정책 `antigravity: "enabled"`, `claude: "disabled"`, `codex: "emergency_only"`, `opencode: "disabled"`, 가드레일 `allow3pOpus: false`, `max3pModel: "claude-sonnet-5-5-high"`, `allowCodexAstra: false`, `maxCodexModel: "gpt-6.2-sol"`)의 모델·요금제·할당량과 Artificial Analysis(`api_v2` → `public_leaderboard` → `cached_snapshot`/`static_fallback`) 역량/단가 지표를 `~/.local/state/gon-orca-bots/model-advisor/`(`0700`/`0600`, 무비밀·무PII)에 저장하고 `pr_review` · `decision_panel` · `design_consult` 최적 모델을 추천합니다.

### 14.1 CLI 사용법

```bash
# 1) OAuth 스냅샷 + Artificial Analysis 평가 수집 (ARTIFICIAL_ANALYSIS_API_KEY 환경변수 폴백 지원)
node ./src/model-advisor.mjs collect --write-summary --compact

# 2) 작업별 최적 모델 추천 (0-네트워크 · 2계층 실시간 할당량/쿨다운 보정)
node ./src/model-advisor.mjs recommend --task pr_review --risk high --author-agent "antigravity|gemini-4-carbon-high" --compact
node ./src/model-advisor.mjs recommend --task decision_panel --risk high --compact
node ./src/model-advisor.mjs recommend --task design_consult --risk standard --compact

# 3) 현재 상태·할당량·노후 경고 조회 (JSON / Markdown)
node ./src/model-advisor.mjs status --live --format md

# 4) 공급자 정책 전환(codex/opencode 해금 포함) 및 쿨다운 기록/해제
node ./src/model-advisor.mjs policy --provider codex --mode enabled --compact
node ./src/model-advisor.mjs cooldown --provider claude --set --reason usage_limit --until "2026-12-12T20:00:00+09:00" --compact
node ./src/model-advisor.mjs cooldown --provider claude --clear --compact
```

### 14.2 주요 Export 및 설치 등록
- `DEFAULT_ADVISOR_POLICY`, `DEFAULT_AA_TASK_WEIGHTS`, `DEFAULT_COOLDOWN_REASONS`, `ARTIFICIAL_ANALYSIS_URLS`, `PROFILE_SCHEMA`, `COOLDOWNS_SCHEMA`, `RECOMMENDATION_SCHEMA`, `collectOAuthProfile`, `applyLiveOverlay`, `recommendModels`, `updateProviderPolicy`, `updateCooldown`, `getAdvisorStatus`, `formatStatusMarkdown`, `fetchArtificialAnalysisBenchmarks`, `parseArtificialAnalysisLeaderboardHtml`, `matchArtificialAnalysisModel`, `computeArtificialAnalysisTaskScores`, `resolveStateDir`, `loadProfileSafe`, `main`.
- `scripts/install.mjs`의 `STANDARD_CORE_BOTS`에 `model-advisor`(`offerByDefault: true`, `soulTemplate: "model-advisor.SOUL.md"`)가 등록되어 있으며 `ARBITER_RUNTIME_MODULES`(8종)는 변경하지 않습니다.
- 상세 설계·보안 경계·PR-B 연동 규약은 **[`docs/plans/model-advisor-spec.md`](./plans/model-advisor-spec.md)**를 참조하세요.

---

## 15. `project-atlas.mjs` — 분할 아틀라스 v2 검증 · 4뷰 한국어 HTML 지도 · 2KB AI 기억 슬라이스 · 드리프트 감사

분할 원본 디렉터리(`.project-atlas/`, `schema_version: 2`)를 기반으로 공개 저장소 P0 보안 검증(시크릿·JWT·자격증명 URL·계좌번호·절대 홈/루트 경로·URL query·비안전 URI 스킴·프롬프트 인젝션·심볼릭 링크 차단 및 원문 무노출), 100% 결정론적 컴파일, 외부 CDN 0개 4뷰 한국어 단일 HTML 뷰어 렌더링, 2KB(`--max-bytes 2048`) 상한·직접 시드/Hard Gate 우선·`omittedHardGates` 명시 AI 기억 슬라이스 조회, 4규칙 드리프트 감사 및 PR 이벤트 소급·v1 이관을 제공합니다.

### 15.1 CLI 사용법

```bash
# 1) 분할 아틀라스 스키마 v2 · 참조 무결성 · P0 보안 불변식 검증
node ./src/project-atlas.mjs validate --dir .project-atlas --compact

# 2) 100% 결정론적 단일 JSON 컴파일 (표준 출력 또는 --out 저장)
node ./src/project-atlas.mjs compile --dir .project-atlas --compact

# 3) 4뷰 인터랙티브 한국어 단일 HTML 렌더링 및 기본 브라우저 열기 (--no-open 지원)
node ./src/project-atlas.mjs render --dir .project-atlas --compact
node ./src/project-atlas.mjs open --dir .project-atlas --no-open --compact

# 4) AI 에이전트용 2KB 경량 기억 슬라이스 조회 (직접 시드·hardGate 우선, superseded 기본 제외)
node ./src/project-atlas.mjs query --dir .project-atlas --paths src/token-audit.mjs --compact
node ./src/project-atlas.mjs query --dir .project-atlas --node triage-router --include-superseded --compact

# 5) 코드-지도 4규칙 드리프트 감사 (누락 경로·trackedRoots 고아 파일·basis 이후 커밋·조상 검증)
node ./src/project-atlas.mjs audit --dir .project-atlas --repo . --compact

# 6) append-only PR 이벤트 추가 · 머지 커밋 SHA 소급 · v1(gon-project-map) JSON 이관
node ./src/project-atlas.mjs event add --dir .project-atlas --pr pending --slug sample-change --node project-atlas-core --one-line "요약" --why "이유" --compact
node ./src/project-atlas.mjs backfill --dir .project-atlas --repo . --write --compact
node ./src/project-atlas.mjs import-v1 --input v1-project.json --out-dir /tmp/atlas-v2 [--force] --compact
```

### 15.2 주요 Export
- `src/project-atlas.mjs` (및 `src/project-atlas-core.mjs`, `src/project-atlas-viewer.mjs`): `ATLAS_SCHEMA_VERSION`, `COMPILED_SCHEMA_ID`, `SLICE_SCHEMA_ID`, `SLICE_DATA_NOTICE`, `MAX_EASY_BYTES`, `DEFAULT_QUERY_MAX_BYTES`, `CORE_NODE_KINDS`, `NODE_LAYERS`, `NODE_STATUSES`, `VERIFICATION_STATES`, `EDGE_TYPES`, `EVIDENCE_TYPES`, `DECISION_STATUSES`, `EVENT_STATUSES`, `ROADMAP_STATUSES`, `scanSecurityViolations`, `matchesPathPattern`, `matchesAnyPathPattern`, `loadAndValidateAtlas`, `validateAtlas`, `compileAtlas`, `queryAtlas`, `auditAtlas`, `addAtlasEvent`, `backfillAtlasEvents`, `importV1Atlas`, `escapeHtmlText`, `escapeJsonForHtmlScript`, `renderAtlasHtml`, `runCli`.
- 기본 HTML 산출 경로(`.project-atlas/dist/index.html`)는 `.gitignore`로 추적에서 제외되며 심볼릭 링크 출력 경로는 `lstat`으로 차단합니다.

---

## 16. 전체 테스트 검증 및 관련 문서

```bash
npm test
```

- 실전 RSI 아키텍처·보안 위협 모델·`program.md` 완결 가이드·예제는 **[`docs/RSI_GUIDE_AND_PLAYBOOK.md`](./RSI_GUIDE_AND_PLAYBOOK.md)** 및 **[`examples/rsi/`](../examples/rsi/README.md)**를 참조하세요.
- 역할·작업별 상세 모델 카탈로그, 2원 쿼터 버킷 구조 및 폴백 정책은 **[`docs/MODEL_SELECTION_GUIDE.md`](./MODEL_SELECTION_GUIDE.md)**를 참조하세요.
