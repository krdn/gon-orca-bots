# 신규 프로젝트 온보딩 및 실전 운영 플레이북 (`ONBOARDING_AND_PLAYBOOK.md`)

이 문서는 이미 `gon-orca-bots` (`v2.1.2`)가 설치된 환경에서 새로운 소프트웨어 프로젝트를 도입하는 **Zero-Config 범용 `dev-*` 4봇 즉시 온보딩(10초, 기본 권장)** 절차 및 독립 전용 군단 생성 절차와, 일상 개발·고위험 심사·안목 축적·야간 자율 등반(RSI)의 **4대 실전 운영 시나리오**를 안내합니다.

> [!NOTE]
> **새로운 PC·서버에 프레임워크와 7개 기본 봇을 처음부터 설치하려는 경우**에는 **[`docs/INSTALLATION_GUIDE.md`](./INSTALLATION_GUIDE.md)**의 **원클릭 자동 부트스트랩 설치 가이드**를 먼저 진행하세요.

> **[v2.1.2 기본 권장: Q4 공용 `dev-*` 4봇 군단 즉시 온보딩 (신규 봇·프로파일 생성 0개)]**
> `v2.1.2` Q4 기준선에 따라 `krdn/gon-stock03`의 개발·PR·리뷰·문서·의존성·주간 구조 점검까지 포함한 **전 소프트웨어 프로젝트 공용 개발 4봇(`dev-orchestrator · dev-core · dev-ui · dev-reviewer`, `ops` 개발 라우팅 → `dev-core`)** + 공용 3봇(`생성봇 · decision-arbiter · orca-optimizer`)이 상시 준비되어 있습니다(`gon-stock03` 평일 장전·장후 정기 주식 작업만 전용 `gon-stock03-ops`·`gon-stock03-analyst`가 유지).
> 1. **즉시 개발 시작**: `orca repo list`에 저장소를 등록한 뒤 **`bot:dev-orchestrator`** 채팅에 프로젝트 이름(또는 저장소 경로)과 요구사항을 입력하면 `project-registry.mjs`가 TS/React·Rust(`Cargo`/Axum/SQLx)·Docker 매니페스트를 무실행 자동 스캔하고 `[<slug>]` 전용 세션과 격리 자식 워크트리로 분배합니다.
> 2. **GitHub 자동화 연결 (선택, 10초)**: 원격 GitHub 저장소에서 PR 오픈·CI 실패·보안 경보 자동 감지를 켜려면 **`bot:생성봇`**에게 *"새 저장소 `<owner/repo>`를 범용 자동화 3건(`7a662075`, `e7f08ce9`, `2138179c`) 허용목록에 추가해줘"*라고 한 줄만 지시하면 이중 발화 없이 즉시 연동됩니다.

---

## Part 1. 특수 도메인 독립 군단 신설 시 토폴로지 선택 가이드 *(선택 사항)*

모든 프로젝트에 6개 봇을 만들 필요는 없습니다. 프로젝트의 복잡도와 화면 유무에 맞춰 아래 3가지 표준 프리셋 중 하나를 선택합니다(전원 순수 **`Antigravity`** 단일 런타임 기반 `Gemini 4 ↔ Claude 5.5` 이종 가문 교차 체제).

| 구분 | **3봇 경량 체제**<br>(`minimal-3bot.json`) | **5봇 표준 풀스택 체제**<br>(`standard-web-docker.json`) | **6봇 도메인 분석 체제**<br>(`gon-stock03.json`) |
| --- | --- | --- | --- |
| **적합 대상** | CLI 도구, NPM 라이브러리, 소형 API 백엔드, 마이크로서비스 | Docker + 운영 서버 배포형 React/Next.js 풀스택 웹 서비스 | 금융·데이터 수집·리플레이 등 상시 외부 원문 분석 파이프라인이 있는 시스템 |
| **공용 공유 봇**<br>*(신규 생성 0개)* | `bot:생성봇` + `bot:decision-arbiter` | `bot:생성봇` + `bot:decision-arbiter` | `bot:생성봇` + `bot:decision-arbiter` |
| **프로젝트 전용 봇** | 1. `<proj>-orchestrator` (`Neon XHigh` 주력 / 초대형 `Carbon High`)<br>2. `<proj>-core` (일반 `Neon High/XHigh` · 고위험 `Carbon High` · 초동 CI `Hydrogen Medium`)<br>3. `<proj>-reviewer` (기동·문서 `Hydrogen` + 일반 `Claude Sonnet 5.5` · 고위험 `Claude Opus 5.5` 반전 감사) | 3봇 체제 +<br>4. `<proj>-ui` (`Neon High`, 브라우저 실측)<br>5. `<proj>-ops` (`Hydrogen Medium/High`, 주간 드리프트) | 5봇 체제 +<br>6. `<proj>-analyst` (정기 `Neon High` · 심층 `Neon XHigh`/`Carbon High`, 정기 브리핑·리플레이 성과 평가) |
| **폴백 동작** | `ui`·`ops`가 `null`이므로 프론트·문서 작업도 라우터가 자동으로 `core` 봇에 배정 | 파일 소유권 비겹침(`server/*` vs `src/*` vs `docs/*`)으로 병렬 충돌 원천 차단 | 코드 개발 5봇과 도메인 데이터 분석 봇을 물리적으로 분리해 원장·주문 경계 보호 |

---

## Part 2. 새 프로젝트 10분 온보딩 절차 (Step-by-Step)

### Step 1. 프로젝트 프로파일 JSON 생성 (2분)

`profiles/standard-web-docker.json` (또는 `minimal-3bot.json`)을 복사하여 `profiles/<my-project>.json`을 만듭니다. 수정할 부분은 **`project`, `bots`, `pathRules` 세 곳뿐**입니다.

```bash
cp ./profiles/standard-web-docker.json ./profiles/billing-portal.json
```

```json
{
  "project": "billing-portal",
  "criticalDomainKey": "security_infra_db",
  "exclusiveLockKey": "singleDeployOrDbLock",
  "bots": {
    "orchestrator": "bot:billing-portal-orchestrator",
    "core": "bot:billing-portal-core",
    "ui": "bot:billing-portal-ui",
    "reviewer": "bot:billing-portal-reviewer",
    "ops": "bot:billing-portal-ops"
  },
  "pathRules": {
    "critical": ["(^|/)Dockerfile", "(^|/)docker-compose.*\\.ya?ml$", "(^|/)\\.env", "^server/(auth|billing|db)/", "^prisma/"],
    "backend": ["^\\.github/workflows/", "(^|/)package(-lock)?\\.json$", "^server/", "^tests/(?!e2e/).*\\.test\\.ts$"],
    "ui": ["^src/(pages|components)/", "^tests/e2e/", "(^|/)playwright\\.config\\.ts$"],
    "designAudit": ["^prisma/schema\\.prisma$", "(^|/)docker-compose.*\\.ya?ml$", "^docs/adr/"]
  }
}
```

생성 직후 결정론 라우팅이 의도대로 분기되는지 1초 만에 검증합니다:

```bash
node ./src/triage-router.mjs \
  --config ./profiles/billing-portal.json \
  --state '{"event":"pr_opened","files":["prisma/schema.prisma","src/pages/Plans.tsx"]}'
```

### Step 2. `bot:생성봇`으로 봇 생성 카드 일괄 발행 및 에이전트·모델 초기 세팅 (5분)

> [!WARNING]
> **2026-11-30 공식 단종 모델 사용 금지**: `Gemini 4 Argon`(`gemini-4-argon-*`, `gemini-pro-orchestrator-argon`), `Gemini 3.8 Flash`(`gemini-3.8-flash-*`), `GPT-OSS 120B`(`gpt-oss-120b-medium`)은 2026-11-30부로 제거되므로 신규 봇·자동화·UI 셀렉터에 절대 지정하지 마세요. 또한 모든 코디네이터 봇에는 `Orchestrator (...)` 이원화 모드 대신 **단일 추론 모델**을 직접 지정합니다. 상세 기준은 **[`docs/MODEL_SELECTION_GUIDE.md`](./MODEL_SELECTION_GUIDE.md)**를 참조하세요.

1. Orca에서 **`생성봇`** 채팅을 열고 다음과 같이 요청합니다:
   > *"`billing-portal` 저장소에 맞춰 5봇 표준 체제 생성 카드를 발행하고 표준 SOUL.md를 구성해 줘."*
2. 채팅에 표시된 **Create bot** 카드를 눌러 봇을 생성합니다.
3. Orca UI의 **Bots 설정** 및 각 봇의 열린 **Home Chat 모델 셀렉터**를 아래 순수 `Antigravity` 표준에 맞춰 세팅합니다:
   - GitHub 커넥터 연결: `orchestrator`, `core`, `reviewer` 3개 봇에 대상 리포지토리 연결

| 봇 Home Chat | 기본 에이전트 | UI 모델 셀렉터 초기 권장값 | 추론 수준 | 비고 |
| --- | :---: | --- | :---: | --- |
| `<proj>-orchestrator` | `Antigravity` | **`Gemini 4 Neon (XHigh)`** | `XHigh` | 초대형 마이그레이션 시 `Carbon (High)` 상향 |
| `decision-arbiter` *(공용)* | `Antigravity` | **`Gemini 4 Hydrogen (High)`** | `High` | 본체 비용 최소화, 심사는 `Carbon`/`Neon XHigh` × `Claude Opus/Sonnet 5.5` 패널에 위임 |
| `<proj>-core` | `Antigravity` | **`Gemini 4 Neon (High)`** | `High` | 대형 설계 `Neon (XHigh)`, 고위험 보안·DB `Carbon (High)`, 초동 CI `Hydrogen (Medium)` |
| `<proj>-ui` | `Antigravity` | **`Gemini 4 Neon (High)`** | `High` | 대형 다중 화면 리팩터링 `Neon (XHigh)` · 단순 문구 `Hydrogen (High)` |
| `<proj>-reviewer` | `Antigravity` | **`Gemini 4 Hydrogen (High)`** | `High` | 본체 분기 후 일반 PR `Claude Sonnet 5.5 (High)`, 고위험 PR `Claude Opus 5.5 (High)`, `Claude` 작성물은 `Carbon/Neon` 반전 |
| `<proj>-ops` | `Antigravity` | **`Gemini 4 Hydrogen (Medium)`** | `Medium` | 주간 점검 `Hydrogen (High)`, 선행 설계 스펙(`docs/plans/*`) 작성 시 `Neon (XHigh)` / `Carbon (High)` 승격 |
| `<proj>-analyst` *(6봇)* | `Antigravity` | **`Gemini 4 Neon (High)`** | `High` | 심층 리플레이·거시 이벤트 `Neon (XHigh)` / `Carbon (High)` |

### Step 3. 필수 이벤트·스케줄 자동화 3종 등록 (3분)

프로젝트 운영의 핵심 루프를 깨우는 최소 자동화 3종입니다(불필요한 중복 트리거 방지를 위해 최초 PR 감사는 오직 `pr_opened` 자동화 1개만 등록합니다):

```bash
# 1) PR 오픈 단일 감사 트리거 -> reviewer 봇
orca automations create --bot billing-portal-reviewer \
  --name "billing-portal PR 오픈 감지" \
  --on "github.pr_opened repo=github:<owner>/<repo> from=me" \
  --agent antigravity --model gemini-4-hydrogen-high \
  --prompt "열린 PR의 Author-Agent와 변경 파일을 확인해 동일 PR+head SHA 중복이면 NO_REPLY로 종료하고, 작성 가문과 반대 가문 모델(Gemini 작성->일반 백엔드/UI Claude Sonnet 5.5 High · 고위험/대형 설계 Claude Opus 5.5 High · 순수 문서 Hydrogen Medium, Claude 작성->Gemini 4 Carbon/Neon 반전)로 읽기 전용 독립 교차 감사한 뒤 총괄 Item에 1회 보고하라."

# 2) CI 실패 초동 감시 -> core 봇 (경량 Hydrogen 모델로 인프라 장애 선별 후 코드 버그만 Neon/Carbon 승격)
orca automations create --bot billing-portal-core \
  --name "billing-portal CI 실패 감시" \
  --on "github.ci_failed repo=github:<owner>/<repo>" \
  --agent antigravity --model gemini-4-hydrogen-medium \
  --prompt "이미 총괄 watch-pr이 걸린 PR이면 중복 개입 없이 NO_REPLY로 종료하고, 인프라 일시 장애면 재실행을 권고하며, 제품 코드 결함이면 격리 worktree에서 수정 워커(일반 gemini-4-neon-high / 고위험 gemini-4-carbon-high)를 기동하라."

# 3) 주간 코드·문서 드리프트 점검 -> ops 봇 (7일간 무변경 시 토큰 0 소모 Fail-Open precheck 포함)
orca automations create --bot billing-portal-ops \
  --name "billing-portal 주간 구조·산출물 점검" \
  --cron "0 8 * * 1" --tz "Asia/Seoul" \
  --precheck "node ~/orca/projects/gon-orca-bots/src/automation-precheck.mjs --mode weekly-ops-drift --repo /path/to/billing-portal" \
  --agent antigravity --model gemini-4-hydrogen-high \
  --prompt "최근 7일 병합 커밋 대비 STATE.md 및 아키텍처 문서 드리프트를 점검하고 이상이 있을 때만 보고하라."
```

---

## Part 3. 실전 운영 시나리오 플레이북 4선

### 시나리오 A: 기능 구현부터 독립 교차 감사·병합까지의 표준 흐름

1. **요청 접수 (`orchestrator`)**: 소유자가 기능 또는 버그 이슈를 지시하면 총괄 봇이 `orca bot item add`로 추적 Item(예: `#12`)을 만들고 `triage-router.mjs`를 실행합니다.
2. **격리 구현 (`core` 또는 `ui`)**:
   - 총괄 봇이 `targetBot`에 **6대 필수 브리프(① 목적 ② 이슈 번호 ③ 허용·금지 경로 ④ 참조 라인 ⑤ 검증 명령 ⑥ 복귀 주소 `--item 12`)**를 전달합니다.
   - 담당 봇은 메인 브랜치를 절대 건드리지 않고 `--worktree new-child`에서 테스트 통과 후 **초안(Draft) PR**을 엽니다.
   - PR 본문 최상단에 `Author-Agent: antigravity|gemini-4-neon-high` (고위험 시 `antigravity|gemini-4-carbon-high`) 및 `Orchestrator-Item: #12`를 기입하며, **수동 리뷰 요청 메시지는 보내지 않습니다.**
3. **자동 이종 가문 반전 감사 (`reviewer`)**:
   - `PR 오픈 감지` 자동화가 깨어나 `Gemini 4` 작성물은 일반 백엔드·UI 로컬 `Claude Sonnet 5.5 (High)` · 고위험/대형 설계 로컬 `Claude Opus 5.5 (High)` · 순수 문서 `Gemini 4 Hydrogen (Medium)`이, `Claude 5.5` 폴백 작성물은 `Gemini 4 Carbon (High)` / 일반 `Neon (XHigh)`이 교차 감사한 뒤 총괄 `--item 12`에 `PASS` / `REQUEST_CHANGES` 판정을 1회 남깁니다.
4. **최종 승인 요청 (`orchestrator` → 소유자)**:
   - 일반 PR은 즉시 Orca `Needs you` 카드로 소유자 병합 승인을 요청하고, 고위험(`criticalDomainKey` · `argonDesignAudit` · CI/보안 설정 변경) PR은 **시나리오 B(`Track A`)**를 거친 뒤 올립니다.

---

### 시나리오 B: 고위험 PR 병합 전 `Track A` 블라인드 사전 심사

DB 스키마, 인증·결제·원장, Docker 네트워크, `.github/workflows/*`가 변경된 고위험 PR은 소유자에게 올리기 전 `bot:decision-arbiter`의 2인 블라인드 심사를 거칩니다.

```bash
# 총괄 봇이 decision-arbiter에 질문(--type question; 동시 병렬 시에만 --chat new) 발송
orca orchestration send \
  --to bot:decision-arbiter \
  --type question \
  --subject "Track A: PR #48 DB 마이그레이션 및 인덱스 변경 병합 사전 심사" \
  --body '{
    "case_id": "pr48_track_a_merge",
    "project": "owner/billing-portal",
    "advisoryOnly": true,
    "prNumber": 48,
    "headSha": "a1b2c3d4e5f67890",
    "patchId": "patch_pr48_v1",
    "category": "architecture_tradeoff",
    "question": "PR #48의 비차단 Minor 1건을 수용해 Squash Merge할지(opt1), 마이그레이션 롤백 스크립트 보강 후 재감사할지(opt2) 판정",
    "options": {
      "opt1": "현재 HEAD 기준으로 Squash Merge 권장 및 사후 모니터링 조건 제시",
      "opt2": "다운그레이드 SQL 보강 커밋 후 재감사 지시"
    }
  }'
```
- `decision-arbiter`는 `advisoryOnly: true`에 의해 **`TIER_2` 소유자 잠금을 100% 유지**한 상태로 `Google Gemini 4 Carbon`과 `Anthropic Claude Opus 5.5`의 독립 찬반 논거·필수 선행 조건을 취합해 총괄 봇에 회신합니다.
- 덕분에 소유자는 긴 코드 diff를 처음부터 다 읽지 않아도 **양측 모델 가문이 찾아낸 가장 날카로운 반대 논거 2줄과 체크리스트만 보고 10초 만에 승인 여부**를 결정할 수 있습니다.

---

### 시나리오 C: 소유자의 `5% Taste` 피드백 축적 및 자동 루브릭화

소유자가 에이전트 권장안(`opt1`) 대신 다른 방향(`opt2`)을 선택했거나 UI/문체/설계 취향을 피드백했을 때 이를 영구 자산화하는 절차입니다.

```bash
# 1) 소유자의 안목 피드백을 원장에 1줄 추가
node ./src/taste-ledger.mjs record \
  --ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl \
  --entry '{
    "caseId": "pr61_error_toast_tone",
    "project": "global",
    "domain": "ui_ux",
    "tier": "TIER_1",
    "agentRecommendedChoice": "opt1",
    "ownerChoice": "opt2",
    "tasteSummary": "오류 메시지에 내부 예외 스택이나 영문 코드를 노출하지 말고 사용자가 취할 다음 행동 1가지를 한국어로 안내한다",
    "rubricCriterion": {
      "id": "actionable_korean_error_copy",
      "question": "사용자 대면 오류 문구가 내부 기술 용어 없이 다음 해결 행동을 명확한 한국어로 안내하는가?",
      "positiveCriteria": "원인과 사용자가 즉시 취할 수 있는 행동이 간결한 한국어로 안내됨",
      "negativeCriteria": "원시 에러 코드·스택이 노출되거나 모호한 실패 통보만 표시됨",
      "weight": 1.2
    }
  }'

# 2) 다음 평가부터 Jev noul 질문 세트로 즉시 추출되어 점수에 반영됨
node ./src/taste-ledger.mjs export-jev \
  --ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl \
  --domain ui_ux
```

---

### 시나리오 D: 격리 링크 워크트리 무인 RSI 등반(`rsi-runner`) 및 주간 반성 진화(`rsi-reflect`)

프롬프트·스킬 정밀도, 라우팅 규칙, 튜닝 파라미터처럼 **스칼라 점수 측정이 가능한 대상**을 `bwrap` 커널 샌드박스와 2단계 분리 평가(`subject` + `scorer`) 아래 자율 최적화하는 표준 패턴입니다. 전체 개념·위협 모델·스키마·복구 절차는 **[`docs/RSI_GUIDE_AND_PLAYBOOK.md`](./RSI_GUIDE_AND_PLAYBOOK.md)**, 5분 실행 예제는 **[`examples/rsi/`](../examples/rsi/README.md)**를 참조하세요.

```bash
# 1) 반드시 메인 체크아웃이 아닌 링크된 격리 자식 워크트리(rsi/* 브랜치) 생성
orca worktree create \
  --repo "name:<대상저장소명>" \
  --name rsi-tune-weights \
  --branch rsi/tune-weights \
  --base-branch origin/main \
  --json

# 2) 신뢰 커밋의 program.md(rsi-program/1, subject+scorer 2단계 분리 필수)로 사전 점검 후 실행
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs run \
  --worktree "$HOME/orca/workspaces/<대상저장소명>/rsi-tune-weights" \
  --program-ref HEAD:examples/rsi/program.example.md \
  --holdout-dir "$HOME/.local/state/gon-orca-bots/sealed/<프로젝트>-holdout" \
  --dry-run --compact

# 3) 본 실행(--dry-run 제거) 완료 후 잠금·원장 v2·패치 무결성 검증 및 3줄 성적표 생성
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs verify --run-dir "$HOME/.local/state/gon-orca-bots/rsi/<runId>"
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs digest --run-dir "$HOME/.local/state/gon-orca-bots/rsi/<runId>"

# 4) 주간 0-토큰 실패 부검 및 스킬 패치 압축 게이트(check-budget) 검증
node ~/.local/opt/gon-orca-bots/rsi-reflect.mjs summarize \
  --as-of 2026-12-01T09:00:00+09:00 \
  --project "<owner/repo>" \
  --decisions-dir ~/.orca/bots/decision-arbiter/memory/decisions \
  --taste-ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl \
  --rsi-dir ~/.local/state/gon-orca-bots/rsi \
  --compact
```

- `rsi-runner`는 원격 푸시·PR 생성·`install:system`을 직접 수행하지 않습니다. `verify` 통과 및 유의미한 개선(`totalImprovement > 0` & Holdout 무퇴보)이 입증된 경우에만 `orca-optimizer`가 **단 1개의 Draft PR**을 제안합니다.
- 유의미한 개선이 없었다면 PR을 열지 않고 `digest` 3줄 요약만 Item에 기록해 소유자의 주의력을 보호합니다.

---

## Part 4. 트러블슈팅 및 안전 점검 체크리스트

| 증상 / 상황 | 원인 및 즉시 해결 방법 |
| --- | --- |
| `triage-router` 또는 `decision-gate`가 `ERROR_FALLBACK_MANUAL`을 반환함 | ① 입력 JSON에 `token`, `secret`, `api_key`, `cano` 등 금지된 민감 키가 포함되었거나 ② `~/.local/bin/jev` 바이너리 미설치/네트워크 타임아웃 발생. 출력의 `"error"` 메시지를 확인하고 민감 필드를 제거하세요. |
| `rsi-climber` 실행 시 시작 즉시 예외 발생 (`안전 차단: ... 현재 브랜치: main`) | 메인 브랜치 직접 오염 방지 가드레일이 정상 작동한 것입니다. 격리 자식 워크트리(`--worktree new-child`) 또는 `rsi/*` 피처 브랜치에서 실행하세요. |
| 모든 가설이 `OUT_OF_SCOPE_EDIT`으로 `Revert`됨 | `scopeFence.allowedPatterns` 정규식이 저장소 루트 기준 상대 경로(예: `^src/prompts/`)와 일치하는지 `git status --porcelain=v1` 출력 기준으로 확인하세요. |
| `Train` 점수는 크게 올랐는데 `HOLDOUT_REGRESSION`으로 계속 기각됨 | 가설이 학습 케이스에만 맞춘 과적합(Overfitting) 상태입니다. 특정 파일명·날짜 하드코딩을 피하고 일반화된 규칙으로 가설을 수정해야 통과합니다. |
| 주간 점검 자동화가 실행되지 않고 `skipped_precheck`로 표시됨 | 정상 동작입니다. `automation-precheck.mjs`가 최근 7일간 신규 커밋과 미커밋 변경이 0건임을 확인해 불필요한 LLM 토큰 소모를 절약한 결과입니다. |

### 쿼터 한도 도달 시 안전 폴백 플레이북 (Self-Review 금지 불변식 유지)

5시간·주간 쿼터 한도에 도달하더라도 **구현 모델 가문(`Google Gemini 4` vs `Anthropic Claude 5.5`)이 자기 PR을 직접 승인(Self-Review)하는 행위는 절대 금지**됩니다. 아래 2원 독립 쿼터 버킷 폴백 순서를 따르고, 폴백 감사 PR은 `Track A` 사전 심사 대상에 포함하세요(전체 매트릭스는 **[`docs/MODEL_SELECTION_GUIDE.md`](./MODEL_SELECTION_GUIDE.md)** 참조).

| 한도 도달 버킷 | 대상 작업 | 안전한 폴백 전환 경로 | 금지 행위 |
| --- | --- | --- | --- |
| **`Antigravity 3P` 쿼터 소진 (`claude=disabled` 기본)** | PR 독립 교차 감사 (`dev-reviewer`) | ① 2순위 비상 이종 **`--agent codex --model gpt-6.2-sol --effort medium`**(`gpt-6.3-astra` 금지) → ② 3P·Codex 모두 소진 시 3순위 서브모델 반전 `Gemini 4`(고위험 `Carbon→gemini-4-neon-xhigh` / `Neon→gemini-4-carbon-high`, 일반 `Neon→gemini-4-hydrogen-high`) — 작성자가 Gemini 계열이면 판정문에 **"동일 가문 폴백 감사"**를 명시하고 전 경로 `Track A` / 소유자 확인 가드(`requiresTrackAOnFallback: true`, `requiresOwnerConfirmationOnFallback: true`)를 유지 | 동일 모델 자가 감사 · 3P `Opus`/Codex `gpt-6.3-astra` 우회 · 폴백 표기/가드 없이 동일 가문 자가 `PASS` |
| **`Claude & GPT` 3P 버킷 (`5h`/`weekly`)** | `decision-arbiter` `Panelist B` | 1순위 `antigravity / claude-sonnet-5-5-high` → 2순위 3P 소진 시 비상 **`codex / gpt-6.2-sol`**(`medium`, `emergencyOnly: true`) → 3순위 모두 소진 시 서브모델 반전 `Gemini 4`(`sameFamilyFallback: true`, `requiresOwnerConfirmationOnFallback: true`) 또는 소유자 회부 | 3P `claude-opus-5-5-high` · Codex `gpt-6.3-astra` 기동 · 자가 `PASS` |
| **`Gemini` 공유 버킷 (`5h`/`weekly`)** | 총괄 · 일반 구현 · UI | 1차 **`gemini-4-neon-high`** → **`gemini-4-hydrogen-high`** | `Orchestrator (...)` 이원화 모드 강등 |
| **`Gemini` 공유 버킷 (`5h`/`weekly`)** | 고위험 백엔드·원장 구현 | 한도 해제 대기 또는 소유자 확인 후 3P 상한 **`antigravity / claude-sonnet-5-5-high`** (`allow3pOpus: false`, 3P Opus 금지) 대체 구현 → **감사는 반드시 `Gemini 4 Carbon/Neon High` 반전** | 3P `claude-opus-5-5-high` 기동 · 대체 구현 직후 `Claude 5.5` 가문이 자가 감사 |
