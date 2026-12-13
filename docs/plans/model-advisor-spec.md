# `model-advisor` 1단계 상세 기술 스펙 (Item `#593`)

- **작성 기준**: `krdn/gon-orca-bots` `v2.1.2`, Node.js `>=20.0.0`, 외부 npm 의존성 `0개`
- **의도 선언문**: [model-advisor.md](../intent/model-advisor.md)
- **구현 모듈**: [model-advisor.mjs](../../src/model-advisor.mjs) · 템플릿: [model-advisor.SOUL.md](../../templates/model-advisor.SOUL.md) · 테스트: [model-advisor.test.mjs](../../tests/model-advisor.test.mjs)

---

## 1. 아키텍처 개요: 2계층 하이브리드 추천 모델

`model-advisor`는 **수집 비용 최소화(1계층 저장 스냅샷)**와 **할당량 변동 즉시 대응(2계층 0-토큰 실시간 보정)**을 분리한다.

| 계층 | 수행 주체 · 시점 | 입력 소스 | 역할 |
| --- | --- | --- | --- |
| **1계층: 수집·분석 스냅샷 (`collect`)** | 전용 봇 `model-advisor` 또는 소유자가 필요 시 1회 실행 | `agy models`, `agy usage --json`, `orca account list`, `claude auth status`, `codex login status`, `~/.codex/config.toml`, `~/.codex/sessions/**/*.jsonl`, `opencode auth list`, `opencode models`, **Artificial Analysis (`api_v2` → `public_leaderboard` → `cached_snapshot`/`static_fallback`)** | OAuth 적격 공급자·모델 카탈로그·요금제(`missingPlanTiers` 식별)·AA 역량/단가 매칭(`artificialAnalysis`)·기존 정책/가드레일 병합 후 `profile.json` 저장 |
| **2계층: 0-토큰 실시간 보정 (`applyLiveOverlay` · `recommend`)** | 기존 봇·라우터(`recommend`) 또는 상태 확인(`status --live`) 시 호출 | 저장된 `profile.json`(AA 스냅샷 포함) + `cooldowns.json` + 실시간 `agy usage --json` + 최근 `~/.codex/sessions/**/*.jsonl` `rate_limits` | LLM 호출 `0 토큰`·외부 HTTP `0회`로 현재 시점 가용성·쿨다운·3P 한도·Option A 가드레일·AA 작업별 순위(`evaluationBasis`, `policyBlockedTopCandidates`)를 계산해 추천 체인 즉시 반환 |

- **의존성 격리**: `src/model-advisor.mjs`는 Node.js 내장 모듈(`node:child_process`, `node:crypto`, `node:fs`, `node:os`, `node:path`, `node:url`, 내장 `fetch`, `AbortSignal.timeout`)과 `./rsi-guard.mjs`(`readRegularFileNoFollow`, `sha256Hex`)만 import한다. `scripts/install.mjs`는 import하지 않는다.
- **공개 ESM Export (20종)**:
  `PROFILE_SCHEMA`, `COOLDOWNS_SCHEMA`, `RECOMMENDATION_SCHEMA`, `DEFAULT_ADVISOR_POLICY`, `DEFAULT_COOLDOWN_REASONS`, `ARTIFICIAL_ANALYSIS_URLS`, `DEFAULT_AA_TASK_WEIGHTS`, `resolveStateDir`, `loadProfileSafe`, `collectOAuthProfile`, `applyLiveOverlay`, `recommendModels`, `updateProviderPolicy`, `updateCooldown`, `formatStatusMarkdown`, `parseArtificialAnalysisLeaderboardHtml`, `fetchArtificialAnalysisBenchmarks`, `matchArtificialAnalysisModel`, `computeArtificialAnalysisTaskScores`, `main`.

---

## 2. JSON 스키마 3종 계약

상태 디렉터리는 `<home>/.local/state/gon-orca-bots/model-advisor/` (`--home <dir>` 또는 `GON_ORCA_BOTS_HOME` 재정의 가능)로 고정한다.

### 2-1. `model-advisor-profile/1` (`profile.json`)
- **최상위 필드**:
  - `schema`: `"model-advisor-profile/1"`
  - `collectedAt`: 수집 시각 ISO-8601 (초기 정책만 선저장 시 `null`)
  - `benchmarkSource`:
    ```json
    {
      "provider": "Artificial Analysis",
      "homepage": "https://artificialanalysis.ai",
      "leaderboardUrl": "https://artificialanalysis.ai/leaderboards/models",
      "apiUrl": "https://artificialanalysis.ai/api/v2/language/models",
      "mode": "api_v2 | public_leaderboard | cached_snapshot | static_fallback",
      "fetchedAt": "2026-12-12T...",
      "totalCatalogModels": 301,
      "matchedLocalModels": 14,
      "warnings": []
    }
    ```
  - `policies`: `{ antigravity: "enabled"|"emergency_only"|"disabled", claude: ..., codex: ..., opencode: ... }`
    (기본값: `antigravity: "enabled"`, `claude: "disabled"`, `codex: "emergency_only"`, `opencode: "disabled"`)
  - `manualPlanOverrides`: `{ [provider]: string }` (재수집 시 보존·병합)
  - `guardrails`:
    ```json
    {
      "allow3pOpus": false,
      "max3pModel": "claude-sonnet-5-5-high",
      "min3pWeeklyFraction": 0.1,
      "blockOnSubscriptionError": true,
      "allowCodexAstra": false,
      "maxCodexModel": "gpt-6.2-sol"
    }
    ```
  - `missingPlanTiers`: OAuth 적격이나 `effectivePlanTier`가 미확인인 공급자 목록 (`string[]`)
  - `excludedNonOauthSummary`: 제외된 비OAuth 항목 요약 (`totalExcludedCount`, `standaloneGeminiCliExcluded: true`, `opencodeNonOauthPrefixes`, `opencodeNonOauthCredentials`, `codexExcludedSources`)
  - `providers`: `antigravity`, `claude`, `codex`, `opencode`별 OAuth 적격 여부·모델 카탈로그·할당량 스냅샷 및 모델별 `artificialAnalysis` 매칭 맵(`matched`, `aaId`, `releaseSlug`, `shortName`, `effort`, `sourceUrl`, `sourceKind`, `fetchedAt`, `intelligenceIndex`, `terminalBench41`, `frontierCode2`, `nonHallucination`, `longContextReasoning`, `contextWindowTokens`, `price1mInputTokens`, `price1mOutputTokens`, `blendedPrice1m`; `gemini-pro-orchestrator*`는 `wrapperModel: true, excludedFromAdvisoryPool: true`)
  - `warnings`: 비식별 수집 경고 목록 (`string[]`)

### 2-2. `model-advisor-cooldowns/1` (`cooldowns.json`)
- **최상위 필드**:
  - `schema`: `"model-advisor-cooldowns/1"`
  - `updatedAt`: 갱신 시각 ISO-8601
  - `entries`: `Array<{ provider, reason, until, setAt, note }>`
    - `provider`: `"antigravity" | "claude" | "codex" | "opencode"`
    - `reason`: `"usage_limit" | "billing_error" | "auth_error" | "manual"` (`DEFAULT_COOLDOWN_REASONS`)
    - `until`: 타임존 오프셋(`Z` 또는 `±HH:MM`) 포함 ISO-8601 만료 시각
    - `setAt`: 등록 시각 ISO-8601
    - `note`: 레닥션 통과 선택 메모 (`string | null`)

### 2-3. `model-advisor-recommendation/1` (`recommend` 출력 JSON)
- **최상위 공통 필드**:
  - `ok`: `true`
  - `schema`: `"model-advisor-recommendation/1"`
  - `task`: `"pr_review" | "decision_panel" | "design_consult"`
  - `asOf`, `risk`, `effectiveRisk` (`pr_review`에서 작성 가문 `unknown` 시 `"high"` 승격)
  - `fallbackToStaticDefaults`: `profile.json` 누락·손상 시 `true`
  - `liveOverlayApplied`, `liveOverlayWarnings`
  - `subscriptionErrorBlocked`: 로컬 `claude`의 `billing_error`/`auth_error` 쿨다운으로 3P 우회 차단 시 `true`
  - `evaluationBasis`: `{ primarySource: "Artificial Analysis (https://artificialanalysis.ai)", sourceMode, fetchedAt, riskMode: "quality_first" | "efficiency_adjusted", formula, weights }`
  - `policyBlockedTopCandidates`: 정책상 `disabled`이지만 로컬 OAuth에 존재하고 AA 점수가 산출된 상위 후보 최대 5건(`{ provider, model, policyMode: "disabled", aaScore, intelligenceIndex, sourceUrl }` — 자동 추천 슬롯에는 절대 편입하지 않음)
  - `guardrails`, `reasons`, `warnings`
- **후보 객체 공통 AA 확장 필드**:
  - 모든 추천 후보(`selected`, `primary`, `secondary`, `fallback`, `panelistA`, `panelistB`, `counterpart`)는 `provider`, `agent`, `model`, `effort`, `timeoutMs`, `cliArgs`, `family`, `availableNow`, `blockedReason`, `sameFamilyFallback` 외에 `aaScore`(유한 숫자 또는 `null`), `aaMetrics`(`{ intelligenceIndex, frontierCode2, terminalBench41, nonHallucination, blendedPrice1m }` 또는 `null`), `sourceUrl`(`https://artificialanalysis.ai/models/<releaseSlug>` 또는 `null`)을 포함한다.
- **작업별 전용 필드**:
  - `pr_review`: `authorAgent`, `authorFamily`, `sameFamilyFallback`, `requiresTrackAOnFallback`, `requiresOwnerConfirmationOnFallback`, `selected`, `primary`, `secondary`, `fallback`
  - `decision_panel`: `panelistA`, `panelistB`, `crossFamilyDegraded`, `sameFamilyFallback`, `requiresTrackAOnFallback`, `requiresOwnerConfirmationOnFallback`, `panel: { panelistA, panelistB, crossFamilyDegraded }`
  - `design_consult`: `primary`, `counterpart`, `reasons`, `warnings`

---

## 3. CLI 5개 서브커맨드 계약 및 종료 코드

```text
model-advisor collect   [--as-of <ISO>] [--home <dir>] [--plan-override <p=tier>...]
                        [--write-summary] [--dry-run] [--skip-benchmarks] [--offline] [--compact]

model-advisor recommend --task <pr_review|decision_panel|design_consult>
                        [--risk <standard|high>] [--author-agent <str>]
                        [--as-of <ISO>] [--home <dir>] [--offline] [--compact]

model-advisor status    [--home <dir>] [--as-of <ISO>] [--live] [--format json|md] [--compact]

model-advisor policy    --provider <antigravity|claude|codex|opencode>
                        [--mode <enabled|emergency_only|disabled>] [--plan <tier>]
                        [--allow-3p-opus <true|false>] [--min-3p-weekly <0..1>]
                        [--allow-codex-astra <true|false>]
                        [--home <dir>] [--as-of <ISO>] [--compact]

model-advisor cooldown  --provider <antigravity|claude|codex|opencode>
                        (--set --reason <usage_limit|billing_error|auth_error|manual> --until <ISO> [--note <text>] | --clear)
                        [--home <dir>] [--as-of <ISO>] [--compact]
```

| 종료 코드 | 의미 | 비고 |
| :---: | --- | --- |
| **`0`** | 정상 완료 | `recommend`에서 프로파일 미존재/손상 시에도 정적 기본 폴백(`fallbackToStaticDefaults: true`)과 함께 `0` 반환 |
| **`2`** | 인자·형식·보안 경계 오류 | 잘못된 `--task`/`--provider`/`--until` 형식, 경로 탈출(`..`), 심볼릭 링크 거부 시 `stderr` JSON 에러 후 `2` |

- `status`는 `collectedAt`으로부터 `7일`(`staleProfileDays`)을 초과하면 `staleWarning: true`를 표시하고, `status --format md` 및 `profile-summary.md` 상단에 `Artificial Analysis (https://artificialanalysis.ai)` 출처·수집 모드·시각·매칭 수와 모델별 `AAII`, `FrontierCode 2.0`, `Terminal-Bench 4.1`, `비환각률`, `3:1 단가($/1M)`, `출처 URL` 표를 출력한다.
- `collect --dry-run`은 상태 디렉터리에 어떤 파일도 쓰지 않고 결과 JSON만 출력한다.
- `collect --skip-benchmarks` 또는 `collect --offline`은 외부 HTTP 호출 0회로 로컬 CLI만 수집하고 기존 캐시 보존 또는 `static_fallback`을 수행한다.
- `collect --write-summary`는 `profile.json`과 함께 한국어 요약 파일 `profile-summary.md`를 원자적으로 저장한다.

---

## 4. OAuth 전용 수집 · Artificial Analysis 통합 · 보안 가드

### 4-1. 공급자별 OAuth 수집 및 API 종량제 제외 규칙
1. **`antigravity`** (기본 `enabled`):
   - `agy models`를 파싱해 `google`(`gemini-*`)·`anthropic` 3P(`claude-*`)·`openai` 3P(`gpt-*`)로 분리 저장한다.
   - `agy usage --json`에서 `gemini-weekly`, `gemini-5h`, `3p-weekly`, `3p-5h` 잔여율·리셋 시각·`disabled` 플래그를 수집한다.
   - `orca account list`에서 관리 계정 수(`managedAccountCount`)와 활성 계정 존재 여부(`hasActiveAccount`)만 추출하고 계정 이메일/UUID는 폐기한다. `orca account select`는 절대 호출하지 않는다.
2. **`claude`** (기본 `disabled` — 로컬 Claude 미가입 기준; 재가입 시 `policy --provider claude --mode enabled`로 하위 호환 복귀):
   - `claude auth status`에서 `loggedIn === true` 및 OAuth(`claude.ai` 등, API 키 제외, 만료 전)를 확인하고 `planTier`/`subscriptionType`만 보존한다(`email`, `orgId`, `orgName`, `storedLoginOrganizationUuid` 즉시 폐기).
3. **`codex`** (기본 `emergency_only`, `allowCodexAstra: false`, `maxCodexModel: "gpt-6.2-sol"`):
   - `codex login status`는 출력이 `stderr`로 나오는 CLI 특성을 반영해 `stdout`+`stderr` 결합 문자열에서 `Logged in using ChatGPT`를 판별하며 API 키 로그인은 `oauthEligible: false`로 제외한다.
   - `~/.codex/config.toml`에서 `model`, `model_reasoning_effort`, `model_context_window` 3줄만 비비밀 정규식 파싱한다.
   - `~/.codex/sessions/**/*.jsonl` 최근 정규 파일에서 `rate_limits` 메타(`primary`, `secondary`, `plan_type`, `rate_limit_reached_type`)만 추출하며 대화 본문/프롬프트는 읽지 않는다.
4. **`opencode`** (기본 `disabled`):
   - `opencode auth list`에서 `Credentials` 섹션의 `oauth` 공급자만 수집하고 `api` 공급자(`kimi-for-coding api` 등) 및 `Environment` 섹션의 종량제 키(`Amazon Bedrock`, `OpenRouter`, `DeepSeek`, `Moonshot AI`, `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY` 등)는 `excludedNonOauthCount`에 제외 기록한다.
   - `opencode models`에서도 검증된 OAuth 공급자 접두사 모델만 포함하고 비OAuth/무료 프리셋(`amazon-bedrock/*`, `openrouter/*`, `opencode/*` 등)은 제외한다.
5. **독립 `gemini` CLI**: Orca 미지원 독립 `gemini` CLI는 호출·수집 대상에서 영구 제외한다.

### 4-2. Artificial Analysis(`https://artificialanalysis.ai`) 3단계 수집 · 정규화 · 보안 가드
1. **고정 URL(`ARTIFICIAL_ANALYSIS_URLS`) 및 SSRF·응답 상한 가드**:
   - 허용 호스트는 단일 `https://artificialanalysis.ai` (`homepage`, `apiModels`, `leaderboardModels`, `modelBase`)만 허용한다.
   - `redirect: "manual"`로 `3xx` `Location` 및 최종 `res.url` 호스트를 재검증하여 외부 도메인 이탈을 차단(`SSRF_URL_FORBIDDEN` / `SSRF_REDIRECT_FORBIDDEN`)하며, 요청당 타임아웃 `10000ms`(`10s`) 및 응답 본문 `8MB`(`8 * 1024 * 1024` bytes, `Content-Length` + 스트림 누적 검사 병행) 상한을 강제한다.
   - `ARTIFICIAL_ANALYSIS_API_KEY`는 `x-api-key` 요청 헤더에만 사용하고 `profile.json`, `benchmarkSource`, 로그, 경고/예외 메시지 어디에도 저장·노출하지 않는다(API v2 및 공개 리더보드 결과 출력 시 `Artificial Analysis (https://artificialanalysis.ai)` Attribution 필수 표기).
2. **3단계 수집 우선순위 (`fetchArtificialAnalysisBenchmarks`)**:
   - **1순위 공식 Data API v2 (`mode: "api_v2"`)**: API 키가 있을 때만 `/api/v2/language/models?page=<n>&page_size=100` (최대 10페이지) 순회. 401/429/5xx/타임아웃/파싱 실패 시 경고 기록 후 2순위 자동 폴백.
   - **2순위 공개 리더보드 스냅샷 (`mode: "public_leaderboard"`)**: `/leaderboards/models` HTML에서 `self.__next_f.push([1,"..."])` RSC 청크를 선형 추출·결합한 뒤 `"release":{"slug":` 및 `"intelligenceIndex"`를 포함하는 모델 배열을 괄호 균형 스캐너로 파싱(`parseArtificialAnalysisLeaderboardHtml`).
   - **3순위 Fail-Open 캐시/정적 폴백 (`mode: "cached_snapshot"` | `"static_fallback"`)**: `--skip-benchmarks`/`--offline` 또는 1·2순위 모두 실패 시 기존 `profile.json`의 유효 스냅샷을 보존하거나 `static_fallback`(`totalCatalogModels: 0`)으로 안전 폴백.
3. **슬러그·effort 정규화 및 래퍼 제외 (`matchArtificialAnalysisModel`)**:
   - `gemini-pro-orchestrator*` 2-Phase 래퍼는 `{ matched: false, wrapperModel: true, excludedFromAdvisoryPool: true }`로 제외한다.
   - 공급자 접두사(`openai/`, `anthropic/` 등) 제거, 소문자화, 점(`.`)→하이픈(`-`) 치환(`gpt-6.3-astra` → `gpt-6-3-astra`, `gpt-6.2-sol` → `gpt-6-2-sol`), 끝 effort 토큰(`-(max|xhigh|high|medium|low|persistent)$`) 분리.
   - AA 측 `suffix`/`shortName`의 `"High, Default Fallback"` → `"high"`, `"Max, Default Fallback"` → `"max"`, `"Claude Sonnet 5.5 (high)"` → `"high"` 정규화 후 로컬 effort 일치(없으면 `preferredEffort` → `high → xhigh → max → medium → persistent` 순) 선택.

### 4-3. 무비밀·무PII & 경로 감옥(`0700`/`0600`·원자적 교체)
- `~/.claude/.credentials.json`, `~/.codex/auth.json`, `~/.local/share/opencode/auth.json` 원본 자격증명 파일은 절대 열지 않는다.
- 모든 외부 CLI는 고정 화이트리스트 7종만 `spawnSync(..., { shell: false })`로 실행한다.
- 모든 저장·출력 텍스트/객체는 토큰 패턴(`sk-`, `ghp_`, `gho_`, `AIza`, `aa_`, `Bearer `, JWT `eyJ...`) 및 이메일 레닥션(`redactDeep`)을 거친다.
- `collectOAuthProfile`은 `--offline`/`--skip-benchmarks`가 아닐 때 `options.apiKey ?? process.env.ARTIFICIAL_ANALYSIS_API_KEY` 환경변수 폴백을 안전하게 지원하며, 에러·경고·저장물에서 키 원문을 `scrubSecretFromText`로 전량 제거한다.
- 쓰기 대상은 `resolveStateDir`로 `<home>/.local/state/gon-orca-bots/model-advisor/` 감옥 내부임과 경로 구성 요소 내 심볼릭 링크·`..` 부재를 검증하고, 디렉터리 `0700`·파일 `0600` 권한으로 같은 폴더 임시 파일(`O_EXCL | O_NOFOLLOW`) 작성 후 `renameSync` 원자적 교체를 강제한다.

---

## 5. 추천 알고리즘 & PR #26(Option A) 호환 가드

### 5-1. Option A · Codex 상한 가드 기본값
- `allow3pOpus: false` (`max3pModel: "claude-sonnet-5-5-high"`): 기본 상태에서 Antigravity 3P는 `claude-sonnet-5-5-high` 상한을 넘지 않는다(`allow3pOpus: true` 설정 시에만 고위험 3P `claude-opus-5-5-high` 허용).
- `allowCodexAstra: false` (`maxCodexModel: "gpt-6.2-sol"`): 기본 상태에서 Codex 후보(고위험 포함)는 `$16` `gpt-6.3-astra` 대신 **`gpt-6.2-sol` (`effort: "medium"`)**으로 상한을 제한한다(`guardrails.allowCodexAstra === true` 명시 시에만 Astra 허용).
- `min3pWeeklyFraction: 0.10`: `3p-weekly <= 0.10`이면 3P 후보를 비가용(`quota:3p-weekly_below_threshold`)으로 차단한다.
- `blockOnSubscriptionError: true`: 로컬 `claude`에 `billing_error` 또는 `auth_error` 활성 쿨다운이 등록되어 있으면 3P 우회를 차단(`subscriptionErrorBlocked: true`)한다. 반면 `usage_limit` 쿨다운일 때는 3P 할당량이 가드 기준을 넘으면 정상적으로 3P로 전환한다.

### 5-2. 작업별 AA 점수화 (`DEFAULT_AA_TASK_WEIGHTS` · 3:1 효율 공식) & 추천 규칙
- **작업별 가중치 (`DEFAULT_AA_TASK_WEIGHTS`)**:
  - `pr_review`: `intelligenceIndex: 0.35`, `frontierCode2: 0.30`, `terminalBench41: 0.25`, `nonHallucination: 0.10`
  - `decision_panel`: `intelligenceIndex: 0.50`, `frontierCode2: 0.20`, `terminalBench41: 0.15`, `nonHallucination: 0.15`
  - `design_consult`: `intelligenceIndex: 0.50`, `nonHallucination: 0.25`, `frontierCode2: 0.25`
- **결측치 정규화 & 3:1 단가 효율 공식 (`computeArtificialAnalysisTaskScores`)**:
  - `intelligenceIndex`는 원점수(`0~100`), 비율 지표(`frontierCode2`, `terminalBench41`, `nonHallucination`)는 `* 100` 스케일로 통일하고, Free API v2처럼 일부 지표가 결측이면 가용 지표 가중치 합으로 나눠 `0~100` `aaQualityScore`를 계산한다.
  - `blendedPrice1m = (3 * price1mInputTokens + price1mOutputTokens) / 4`가 `> 0`이면 `aaEfficiencyScore = aaQualityScore - 12 * log2(max(1, blendedPrice1m / 4))` (미만/null 시 페널티 `0`).
  - `risk === "high"`는 `aaQualityScore` 내림차순(`terminalBench41` → `intelligenceIndex` → 정적 티어), `risk === "standard"`는 `aaEfficiencyScore` 내림차순(`aaQualityScore` → `intelligenceIndex` → 정적 티어)으로 허용 후보 풀을 정렬한다. 전체 미매칭(`static_fallback`) 시 기존 정적 티어 순서로 폴백한다.

1. **`pr_review`**:
   - `authorAgent`에서 가문(`google` / `anthropic` / `openai` / `unknown`)을 판별하며 `unknown`은 `effectiveRisk: "high"`로 승격한다.
   - `anthropic` / `openai` 작성물 → 반대 가문 `antigravity` Gemini 풀 내 AA 점수 정렬 1순위(고위험 `gemini-4-carbon-high`/`neon-xhigh`, 일반 `gemini-4-neon-high` 우선).
   - `google` / `unknown` 작성물(기본 `claude: disabled`, `codex: emergency_only`): ① Antigravity 3P 상한 `claude-sonnet-5-5-high` (`quotaBucket: "3p-weekly"`, `max3pModel: "claude-sonnet-5-5-high"`, `sameFamilyFallback: false`) → ② 3P 소진 시 비상 이종 `codex` `gpt-6.2-sol` (`effort: "medium"`, `gpt-6.3-astra` 차단) → ③ 3P·Codex 모두 소진 시 작성자 서브모델 반전 `Gemini 4` (`sameFamilyFallback: true`, `requiresTrackAOnFallback: true`, `requiresOwnerConfirmationOnFallback: true`; 일반 Neon 작성물은 `Hydrogen High` 반전으로 Carbon 남용 방지).
   - **하위 호환 (`claude: enabled` 재가입 시)**: ① 로컬 `claude` 풀(`claude-opus-5-5` 고위험 하한 `opusFloorPreserved` / `claude-sonnet-5-5` 일반) → ② Option A 3P → ③ 허용 이종/반전 Gemini 체인이 그대로 작동한다.
2. **`decision_panel`**:
   - `panelistA`: Google 가문 `antigravity` 풀(비금융/일반 `risk !== "high"`은 `Carbon High`를 제외하고 `Neon` 계열 우선, 고위험만 `Carbon High` 또는 `Neon XHigh` 허용).
   - `panelistB`: ① `enabled` 이종 가문(기본 `claude: disabled`이므로 비어 있음) → ② Option A 통과 `antigravity` 3P `claude-sonnet-5-5-high` → ③ `emergency_only` 허용 이종 가문 `codex` `gpt-6.2-sol` (`effort: "medium"`) → ④ 모두 불가 시 서브모델 반전 Gemini + `crossFamilyDegraded: true` 경고.
3. **`design_consult`**:
   - 허용된 `enabled` 전체 OAuth 풀에서 AA 정렬 1위 `primary` + 반대 가문 `counterpart`(로컬 `claude` → Option A 3P → 허용 이종, 불가 시 `null`) + `evaluationBasis` + `policyBlockedTopCandidates` + `reasons` 및 `warnings`를 반환한다.

---

## 6. 전용 경량 봇 운영 및 2단계 PR-B 연동 인터페이스 (구현 완료)

- **전용 봇 (`templates/model-advisor.SOUL.md`)**: 본체는 `antigravity` **`Gemini 4 Hydrogen (High)`** (`gemini-4-hydrogen-high`) 또는 **`Gemini 4 Neon (High)`** (`gemini-4-neon-high`) 단독 모델을 유지해 수집·분석·상담 품질을 확보한다.
- **PR-B Track A 보완 (`src/model-advisor.mjs`)**:
  - `evaluateAvailability(profile, activeCooldowns, asOfMs)`: `resetTime <= asOfMs`로 이미 경과한 Codex(`primary`/`secondary`) 및 Antigravity(`3p-5h`/`3p-weekly`/`gemini-5h`/`gemini-weekly`) 과거 소진 스냅샷을 해제하고 스냅샷 경과 경고를 병기한다.
  - `opencode` 집계형 공급자(`github-copilot/*`, `google-vertex/*` 등)는 `/` 뒤 모델 슬러그(`gemini*` → `google`, `claude*` → `anthropic`, `gpt*`/`o1*`/`o3*`/`o4*`/`codex*` → `openai`)로 가문을 최우선 판별해 동일 가문 누출을 차단한다.
  - `pr_review`·`decision_panel` 최상위 `requiresTrackAOnFallback`·`requiresOwnerConfirmationOnFallback` 계약을 통일하고(`sameFamilyFallback: false`일 때 `false`, 폴백 슬롯 자체 가드 보존), `decision_panel`에서 `!panelistA.availableNow || !panelistB.availableNow` 시 패널 비가용/에스컬레이션 경고를 추가한다.
- **PR-B `triage-router.mjs` Fail-Safe 1순위 연동 (`applyModelAdvisorReviewOverlay`)**:
  - `decideRoute` 내부 정적 리터럴과 `CH002` 정적 분석기 계약을 100% 보존하면서, `runTriage`에서 `applyAuthorAgentCrossReview` 직후 `applyModelAdvisorReviewOverlay(decision, inputState, options)`를 실행한다.
  - CLI 플래그: `--no-advisor`, `--advisor-home <dir>`, `--advisor-offline` (`options`: `useModelAdvisor`, `advisorHome`, `advisorOffline`).
  - 저장 프로파일이 유효(`rec.ok && !rec.fallbackToStaticDefaults`)할 때만 `reviewWorker`·`secondaryReviewWorker`·`fallbackReviewWorker`를 동적 갱신하고 `decision.reviewAdvisor = { source: "profile", profileCollectedAt, selectedSlot, sameFamilyFallback, subscriptionErrorBlocked, warnings, benchmarkSource }`를 첨부한다.
  - 프로파일 미수집·손상·모듈 부재·예외 시에는 기존 정적 워커 객체를 1바이트도 변경하지 않고 `decision.reviewAdvisor = { source: "static_fallback", reason }`만 첨부한다.
- **PR-B 설치·템플릿 등록 (`scripts/install.mjs` · `SOUL.md` · `SKILL.md`)**:
  - `STANDARD_CORE_BOTS`에 `model-advisor`(`offerByDefault: true`, `soulTemplate: "model-advisor.SOUL.md"`)를 등록하고 `ARBITER_RUNTIME_MODULES`(8종)는 불변 유지한다.
  - `dev-reviewer.SOUL.md`·`decision-arbiter.SOUL.md`·`dev-orchestrator.SOUL.md`·`gon-orca-bots.SKILL.md`에 `model-advisor.mjs recommend` / `cooldown --set` 연동을 반영한다(실제 `$HOME` 반영은 PR 병합 및 소유자 별도 승인 후 수행).
