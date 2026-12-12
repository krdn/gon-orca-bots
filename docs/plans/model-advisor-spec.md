# `model-advisor` 1단계 상세 기술 스펙 (Item `#593`)

- **작성 기준**: `krdn/gon-orca-bots` `v2.1.2`, Node.js `>=20.0.0`, 외부 npm 의존성 `0개`
- **의도 선언문**: [model-advisor.md](../intent/model-advisor.md)
- **구현 모듈**: [model-advisor.mjs](../../src/model-advisor.mjs) · 템플릿: [model-advisor.SOUL.md](../../templates/model-advisor.SOUL.md) · 테스트: [model-advisor.test.mjs](../../tests/model-advisor.test.mjs)

---

## 1. 아키텍처 개요: 2계층 하이브리드 추천 모델

`model-advisor`는 **수집 비용 최소화(1계층 저장 스냅샷)**와 **할당량 변동 즉시 대응(2계층 0-토큰 실시간 보정)**을 분리한다.

| 계층 | 수행 주체 · 시점 | 입력 소스 | 역할 |
| --- | --- | --- | --- |
| **1계층: 수집·분석 스냅샷 (`collect`)** | 전용 봇 `model-advisor` 또는 소유자가 필요 시 1회 실행 | `agy models`, `agy usage --json`, `orca account list`, `claude auth status`, `codex login status`, `~/.codex/config.toml`, `~/.codex/sessions/**/*.jsonl`, `opencode auth list`, `opencode models` | OAuth 적격 공급자·모델 카탈로그·요금제(`missingPlanTiers` 식별)·기존 정책/가드레일 병합 후 `profile.json` 저장 |
| **2계층: 0-토큰 실시간 보정 (`applyLiveOverlay` · `recommend`)** | 기존 봇·라우터(`recommend`) 또는 상태 확인(`status --live`) 시 호출 | 저장된 `profile.json` + `cooldowns.json` + 실시간 `agy usage --json` + 최근 `~/.codex/sessions/**/*.jsonl` `rate_limits` | LLM 호출 `0 토큰`으로 현재 시점 가용성·쿨다운·3P 한도·Option A 가드레일을 계산해 추천 체인 즉시 반환 |

- **의존성 격리**: `src/model-advisor.mjs`는 Node.js 내장 모듈(`node:child_process`, `node:crypto`, `node:fs`, `node:os`, `node:path`, `node:url`)과 `./rsi-guard.mjs`(`readRegularFileNoFollow`, `sha256Hex`)만 import한다. `scripts/install.mjs`는 import하지 않는다.
- **공개 ESM Export (14종)**:
  `PROFILE_SCHEMA`, `COOLDOWNS_SCHEMA`, `RECOMMENDATION_SCHEMA`, `DEFAULT_ADVISOR_POLICY`, `DEFAULT_COOLDOWN_REASONS`, `resolveStateDir`, `loadProfileSafe`, `collectOAuthProfile`, `applyLiveOverlay`, `recommendModels`, `updateProviderPolicy`, `updateCooldown`, `formatStatusMarkdown`, `main`.

---

## 2. JSON 스키마 3종 계약

상태 디렉터리는 `<home>/.local/state/gon-orca-bots/model-advisor/` (`--home <dir>` 또는 `GON_ORCA_BOTS_HOME` 재정의 가능)로 고정한다.

### 2-1. `model-advisor-profile/1` (`profile.json`)
- **최상위 필드**:
  - `schema`: `"model-advisor-profile/1"`
  - `collectedAt`: 수집 시각 ISO-8601 (초기 정책만 선저장 시 `null`)
  - `policies`: `{ antigravity: "enabled"|"emergency_only"|"disabled", claude: ..., codex: ..., opencode: ... }`
    (기본값: `antigravity: "enabled"`, `claude: "enabled"`, `codex: "disabled"`, `opencode: "disabled"`)
  - `manualPlanOverrides`: `{ [provider]: string }` (재수집 시 보존·병합)
  - `guardrails`:
    ```json
    {
      "allow3pOpus": false,
      "max3pModel": "claude-sonnet-5-5-high",
      "min3pWeeklyFraction": 0.1,
      "blockOnSubscriptionError": true
    }
    ```
  - `missingPlanTiers`: OAuth 적격이나 `effectivePlanTier`가 미확인인 공급자 목록 (`string[]`)
  - `excludedNonOauthSummary`: 제외된 비OAuth 항목 요약 (`totalExcludedCount`, `standaloneGeminiCliExcluded: true`, `opencodeNonOauthPrefixes`, `opencodeNonOauthCredentials`, `codexExcludedSources`)
  - `providers`: `antigravity`, `claude`, `codex`, `opencode`별 OAuth 적격 여부·모델 카탈로그·할당량 스냅샷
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
  - `guardrails`, `reasons`, `warnings`
- **작업별 전용 필드**:
  - `pr_review`: `authorAgent`, `authorFamily`, `sameFamilyFallback`, `requiresTrackAOnFallback`, `requiresOwnerConfirmationOnFallback`, `selected`, `primary`, `secondary`, `fallback` (각 후보는 `provider`, `agent`, `model`, `effort`, `timeoutMs`, `cliArgs`, `family`, `availableNow`, `blockedReason`, `sameFamilyFallback` 포함)
  - `decision_panel`: `panelistA`, `panelistB`, `crossFamilyDegraded`, `sameFamilyFallback`, `requiresTrackAOnFallback`, `requiresOwnerConfirmationOnFallback`, `panel: { panelistA, panelistB, crossFamilyDegraded }`
  - `design_consult`: `primary`, `counterpart`, `reasons`, `warnings`

---

## 3. CLI 5개 서브커맨드 계약 및 종료 코드

```text
model-advisor collect   [--as-of <ISO>] [--home <dir>] [--plan-override <p=tier>...]
                        [--write-summary] [--dry-run] [--compact]

model-advisor recommend --task <pr_review|decision_panel|design_consult>
                        [--risk <standard|high>] [--author-agent <str>]
                        [--as-of <ISO>] [--home <dir>] [--offline] [--compact]

model-advisor status    [--home <dir>] [--as-of <ISO>] [--live] [--format json|md] [--compact]

model-advisor policy    --provider <antigravity|claude|codex|opencode>
                        [--mode <enabled|emergency_only|disabled>] [--plan <tier>]
                        [--allow-3p-opus <true|false>] [--min-3p-weekly <0..1>]
                        [--home <dir>] [--as-of <ISO>] [--compact]

model-advisor cooldown  --provider <antigravity|claude|codex|opencode>
                        (--set --reason <usage_limit|billing_error|auth_error|manual> --until <ISO> [--note <text>] | --clear)
                        [--home <dir>] [--as-of <ISO>] [--compact]
```

| 종료 코드 | 의미 | 비고 |
| :---: | --- | --- |
| **`0`** | 정상 완료 | `recommend`에서 프로파일 미존재/손상 시에도 정적 기본 폴백(`fallbackToStaticDefaults: true`)과 함께 `0` 반환 |
| **`2`** | 인자·형식·보안 경계 오류 | 잘못된 `--task`/`--provider`/`--until` 형식, 경로 탈출(`..`), 심볼릭 링크 거부 시 `stderr` JSON 에러 후 `2` |

- `status`는 `collectedAt`으로부터 `7일`(`staleProfileDays`)을 초과하면 `staleWarning: true`를 표시한다.
- `collect --dry-run`은 상태 디렉터리에 어떤 파일도 쓰지 않고 결과 JSON만 출력한다.
- `collect --write-summary`는 `profile.json`과 함께 한국어 요약 파일 `profile-summary.md`를 원자적으로 저장한다.

---

## 4. OAuth 전용 수집 규약 & 무비밀·경로 감옥 보안

### 4-1. 공급자별 OAuth 수집 및 API 종량제 제외 규칙
1. **`antigravity`** (기본 `enabled`):
   - `agy models`를 파싱해 `google`(`gemini-*`)·`anthropic` 3P(`claude-*`)·`openai` 3P(`gpt-*`)로 분리 저장한다.
   - `agy usage --json`에서 `gemini-weekly`, `gemini-5h`, `3p-weekly`, `3p-5h` 잔여율·리셋 시각·`disabled` 플래그를 수집한다.
   - `orca account list`에서 관리 계정 수(`managedAccountCount`)와 활성 계정 존재 여부(`hasActiveAccount`)만 추출하고 계정 이메일/UUID는 폐기한다. `orca account select`는 절대 호출하지 않는다.
2. **`claude`** (기본 `enabled`):
   - `claude auth status`에서 `loggedIn === true` 및 OAuth(`claude.ai` 등, API 키 제외, 만료 전)를 확인하고 `planTier`/`subscriptionType`만 보존한다(`email`, `orgId`, `orgName`, `storedLoginOrganizationUuid` 즉시 폐기).
3. **`codex`** (기본 `disabled`):
   - `codex login status`는 출력이 `stderr`로 나오는 CLI 특성을 반영해 `stdout`+`stderr` 결합 문자열에서 `Logged in using ChatGPT`를 판별하며 API 키 로그인은 `oauthEligible: false`로 제외한다.
   - `~/.codex/config.toml`에서 `model`, `model_reasoning_effort`, `model_context_window` 3줄만 비비밀 정규식 파싱한다.
   - `~/.codex/sessions/**/*.jsonl` 최근 정규 파일에서 `rate_limits` 메타(`primary`, `secondary`, `plan_type`, `rate_limit_reached_type`)만 추출하며 대화 본문/프롬프트는 읽지 않는다.
4. **`opencode`** (기본 `disabled`):
   - `opencode auth list`에서 `Credentials` 섹션의 `oauth` 공급자만 수집하고 `api` 공급자(`kimi-for-coding api` 등) 및 `Environment` 섹션의 종량제 키(`Amazon Bedrock`, `OpenRouter`, `DeepSeek`, `Moonshot AI`, `OPENAI_API_KEY`, `GOOGLE_GENERATIVE_AI_API_KEY` 등)는 `excludedNonOauthCount`에 제외 기록한다.
   - `opencode models`에서도 검증된 OAuth 공급자 접두사 모델만 포함하고 비OAuth/무료 프리셋(`amazon-bedrock/*`, `openrouter/*`, `opencode/*` 등)은 제외한다.
5. **독립 `gemini` CLI**: Orca 미지원 독립 `gemini` CLI는 호출·수집 대상에서 영구 제외한다.

### 4-2. 무비밀·무PII & 경로 감옥(`0700`/`0600`·원자적 교체)
- `~/.claude/.credentials.json`, `~/.codex/auth.json`, `~/.local/share/opencode/auth.json` 원본 자격증명 파일은 절대 열지 않는다.
- 모든 외부 CLI는 고정 화이트리스트 7종만 `spawnSync(..., { shell: false })`로 실행한다.
- 모든 저장·출력 텍스트/객체는 토큰 패턴(`sk-`, `ghp_`, `gho_`, `AIza`, `Bearer `, JWT `eyJ...`) 및 이메일 레닥션(`redactDeep`)을 거친다.
- 쓰기 대상은 `resolveStateDir`로 `<home>/.local/state/gon-orca-bots/model-advisor/` 감옥 내부임과 경로 구성 요소 내 심볼릭 링크·`..` 부재를 검증하고, 디렉터리 `0700`·파일 `0600` 권한으로 같은 폴더 임시 파일(`O_EXCL | O_NOFOLLOW`) 작성 후 `renameSync` 원자적 교체를 강제한다.

---

## 5. 추천 알고리즘 & PR #26(Option A) 호환 가드

### 5-1. Option A 호환 가드 기본값
- `allow3pOpus: false` (`max3pModel: "claude-sonnet-5-5-high"`): 기본 상태에서 Antigravity 3P는 `claude-sonnet-5-5-high` 상한을 넘지 않는다(`allow3pOpus: true` 설정 시에만 고위험 3P `claude-opus-5-5-high` 허용).
- `min3pWeeklyFraction: 0.10`: `3p-weekly <= 0.10`이면 3P 후보를 비가용(`quota:3p-weekly_below_threshold`)으로 차단한다.
- `blockOnSubscriptionError: true`: 로컬 `claude`에 `billing_error` 또는 `auth_error` 활성 쿨다운이 등록되어 있으면 3P 우회를 차단(`subscriptionErrorBlocked: true`, `secondary: null`)한다. 반면 `usage_limit` 쿨다운일 때는 3P 할당량이 가드 기준을 넘으면 정상적으로 2순위 3P로 전환한다.

### 5-2. 작업별 추천 규칙
1. **`pr_review`**:
   - `authorAgent`에서 가문(`google` / `anthropic` / `openai` / `unknown`)을 판별하며 `unknown`은 `effectiveRisk: "high"`로 승격한다.
   - `anthropic` 작성물 → 반대 가문 `antigravity` `gemini-4-carbon-high`(high) / `gemini-4-neon-xhigh`(standard).
   - `google` / `unknown` 작성물 → ① 로컬 `claude` (`claude-opus-5-5` 또는 `claude-sonnet-5-5`, `effort: "high"`, `timeoutMs: 600000`) → ② Option A 가드 통과 시 `antigravity` 3P(`claude-sonnet-5-5-high`) → ③ 정책상 허용(`enabled` / `emergency_only`)된 이종 가문(`codex` / 비-google `opencode`) 우선 확인, 없으면 작성자 서브모델 반전(`Carbon ↔ Neon`) Gemini (`gemini-4-neon-xhigh` / `gemini-4-carbon-high`, `sameFamilyFallback: true`, `requiresTrackAOnFallback: true`, `requiresOwnerConfirmationOnFallback: true`).
2. **`decision_panel`**:
   - `panelistA`: Google 가문 `antigravity` (`gemini-4-carbon-high` / `gemini-4-neon-xhigh`).
   - `panelistB`: ① 로컬 `claude` → ② Option A 통과 `antigravity` 3P → ③ 정책 허용 이종 가문(`codex` / `opencode`) → ④ 모두 불가 시 서브모델 반전 Gemini + `crossFamilyDegraded: true` 경고.
3. **`design_consult`**:
   - `primary` 최적 설계 모델 + 반대 관점 검증용 `counterpart`(이종 가문 불가 시 `null`) + 요금제·할당량 근거(`reasons`) 및 경고(`warnings`)를 반환한다.

---

## 6. 전용 경량 봇 운영 및 2단계 PR-B 연동 인터페이스

- **전용 봇 (`templates/model-advisor.SOUL.md`)**: 본체는 `antigravity` **`Gemini 4 Hydrogen (High)`** (`gemini-4-hydrogen-high`) 또는 **`Gemini 4 Neon (High)`** (`gemini-4-neon-high`) 단독 모델을 유지해 수집·분석·상담 품질을 확보한다.
- **PR-B 연동 설계 (이번 PR-A에서는 미수정)**:
  - `src/triage-router.mjs`의 리뷰 워커 선택 경로에서 1순위로 `model-advisor`(`recommendModels` 또는 CLI `node ... model-advisor.mjs recommend --task pr_review --compact`)를 호출해 실시간 쿨다운·3P 한도·정책 변경을 자동 반영한다.
  - 프로파일 미수집·손상·예외 발생 시 `triage-router.mjs`는 즉시 기존 정적 `resolveCrossReviewer` 규칙으로 Fail-Safe 폴백한다.
  - `scripts/install.mjs`에 `model-advisor.mjs` 배포, `templates/model-advisor.SOUL.md` 복사, `orca bot create --offer` 등록을 추가하는 작업은 PR-B 및 소유자 별도 승인 후 진행한다.
