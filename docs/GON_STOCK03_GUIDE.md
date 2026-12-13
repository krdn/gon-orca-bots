# `gon-stock03` 금융 도메인 실전 적용 현황 및 상세 사용 매뉴얼 (`GON_STOCK03_GUIDE.md`)

이 문서는 `gon-orca-bots`의 4대 자율 에이전트 운영 기준(**Human on the Loop · Human Attention · Evaluation · Hill Climbing**)이 국내 주식·ETF 모의운용 및 전략 연구 플랫폼인 **`krdn/gon-stock03`**에 어떻게 적용되어 있는지와, **채팅 자연어 지시 및 터미널 CLI를 통한 실전 사용법**을 상세히 설명합니다.

---

## 1. `gon-stock03` 금융 도메인 적용 아키텍처 및 컴포넌트 현황

`gon-stock03` 메인 저장소(`~/llm-projects/gon-stock03`)의 운영 코드와 SQLite 원장(`.local/workspace.sqlite`)을 오염시키지 않도록, 모든 트리아지·평가·등반 모듈은 **외부 독립 런타임(`~/.local/opt/gon-stock03-bot/` 및 `~/.local/opt/decision-arbiter/`)에서 읽기 전용 또는 격리 자식 워크트리(`--worktree new-child`) 기반으로 동작**합니다.

```mermaid
flowchart TB
    Owner["👤 소유자 (Human on the Loop)\n최종 main 병합 승인 · 패널 불일치(DISAGREE_2) 결정 · 5% Taste 피드백"]

    subgraph Bots["🤖 Q4 기준선: 공용 dev-* 4봇(개발·PR·리뷰·주간점검) + 금융 정기 2봇 + 공용 위원회"]
        Orch["bot:dev-orchestrator\n(Gemini 4 Neon XHigh 주력 / 초대형 Carbon High · 총괄 조율)"]
        Arb["bot:decision-arbiter\n(Hydrogen High 본체 · Phase 3 Delegated · Gemini 4 Carbon/Neon XHigh × Claude Opus/Sonnet 5.5 블라인드 심사)"]
        Core["bot:dev-core\n(Gemini 4 Neon High/XHigh · 고위험 Carbon High · 백엔드/KIS/원장/CI/월 08:00 주간 점검)"]
        UI["bot:dev-ui\n(Gemini 4 Neon High · 16화면/E2E/브라우저 실측)"]
        Rev["bot:dev-reviewer\n(기동·문서 Hydrogen · 로컬 Claude CLI Sonnet/Opus 5.5 우선 · 쿼터 소진 시 Gemini 폴백)"]
        Ops["bot:gon-stock03-ops\n(Gemini 4 Hydrogen Medium · 08:30 장전 점검 / 15:40 post-close-sync)"]
        Ana["bot:gon-stock03-analyst\n(정기 Neon High · 심층 Neon XHigh/Carbon High · 08:15 장전 브리핑 / 15:45 장후 평가)"]
    end

    subgraph Runtime["⚙️ 로컬 런타임 엔진 (~/.local/opt/gon-stock03-bot · 중립 링크 ~/.local/opt/gon-orca-bots · 총 18종 중 금융·공용 모듈)"]
        TR["triage-router.mjs\n(profiles/gon-stock03.json · Fail-Safe · --compact)"]
        EV["gon-stock03-eval.mjs\n(브리핑 & 리플레이 0~100 스칼라 채점)"]
        RSI["rsi-climber.mjs\n(profiles/gon-stock03-rsi.json 가드레일)"]
        PRE["automation-precheck.mjs & post-close-sync.mjs\n(krx-trading-day 스킵 · 15:40 결정론 동기화)"]
        AUD["token-audit.mjs & taste-ledger.mjs\n(0-토큰 실효 비용·위생 감사 · Taste 원장)"]
    end

    Owner <-->|"최종 병합 승인 / 불일치 결정"| Orch
    Owner -->|"기각·취향 피드백"| AUD
    Orch <-->|"선행 설계(TIER_1) & Track A(TIER_2) 심사"| Arb
    Orch --> TR & RSI
    Orch --> Core & UI & Ops & Ana
    Core & UI -->|"PR 오픈 단일 이벤트"| Rev
    Ana -->|"스칼라 품질 채점"| EV
    PRE -->|"휴장일·무변경 스킵"| Ops & Ana
```

### 적용 완료 구성요소 일람

| 영역 | 런타임 경로 / 대상 봇 | 핵심 역할 및 안전 경계 |
| --- | --- | --- |
| **트리아지 프로파일** | [`profiles/gon-stock03.json`](../profiles/gon-stock03.json) · [`src/triage-router.mjs`](../src/triage-router.mjs) | `kis_order_ledger` 고위험 경로 자동 감지·`singleKisSessionLock: true` 강제, `Dockerfile`/`.github/actions/*` 미분류 파일 `backend_general` Fail-Safe 격상, rename 전후 경로 검사, `planDocOnlyDesignAudit` 구분 및 `--compact` 출력 |
| **읽기 전용 정적 감사** | `bot:dev-reviewer` | `--worktree current` 읽기 전용 환경에서 3단계 이종 사다리(① 1순위 Antigravity 3P `claude-sonnet-5-5-high` → ② 2순위 3P 소진 시 비상 `codex` `gpt-6.2-sol(medium)` → ③ 3순위 서브모델 반전 `Gemini 4`, 동일 가문 폴백 표기 및 Track A 가드)로 고정 OID diff·원문 조회와 GitHub CI 체크 대조만 수행(로컬 중복 빌드·E2E 금지) |
| **도메인 평가 어댑터** | [`src/gon-stock03-eval.mjs`](../src/gon-stock03-eval.mjs) | 장전 브리핑(`briefing`)과 `morning-replay.ts`(`replay`) 결과를 `0.00 ~ 100.00` 연속 스칼라 점수와 최약점(`lowestComponents`)으로 변환 |
| **RSI 안전 울타리** | [`profiles/gon-stock03-rsi.json`](../profiles/gon-stock03-rsi.json) | 최대 6회·15분·연속 3회 미개선 중단(`Budget Fence`), **`server/kis.ts` · `paper.ts` · `store.ts` · `.secrets` · `tests/` 영구 수정 차단(`Scope Fence`)** |
| **HOTL 자율 위임 & 멱등 캐시** | `bot:decision-arbiter` · [`src/decision-gate.mjs`](../src/decision-gate.mjs) · [`src/arbiter-eval.mjs`](../src/arbiter-eval.mjs) | • **`TIER_0`/`TIER_1`**: 만장일치 시 Draft PR·교차 감사까지 자율 주행 (`planDocOnlyDesignAudit` + 선행 원장 승인 시 중복 패널 생략)<br>• **`Track A`(`TIER_2`)**: `advisoryOnly` PR 식별자 필수 가드 + `--ledger` 기반 `patchId`/`headSha` 멱등 캐시(`CACHED_ADVISORY_LOCKED`), `arbiter-eval.mjs --append-log --compact`로 월별 원장 자동 기록 |
| **정기 자동화 · 장후 동기화 · 주간 구조 점검** | `gon-stock03-analyst` (`08:15`/`15:45`)<br>`gon-stock03-ops` (`08:30`/`15:40`)<br>`dev-core` (월 `08:00` 이관) | [`automation-precheck.mjs`](../src/automation-precheck.mjs)로 휴장일·무변경 스킵, 평일 `08:30~08:55` 장전 점검 시 `POST /api/kis/check`(기준잔고 관측 → `Autopilot` `baselineUnverified` 동시 해소) 및 관찰용 `POST /api/morning/generate`(승인 `approve` 금지) 정렬, `15:40` 장후 동기화는 [`post-close-sync.mjs`](../src/post-close-sync.mjs) 단일 호출로 시세·마스터 동기화 직후 `GET /api/morning`→조건부 1회 `POST /api/morning/close`까지 압축(단발 `4304_DOWN` 비에스컬레이션, 연속 2거래일 이상·실패 시만 총괄 보고), `15:45` 장후 평가는 `/api/morning` 마감 지표와 `autopilot.dailyClose`를 교차 점검, [`token-audit.mjs`](../src/token-audit.mjs)로 0-토큰 실효 비용·위생 상시 감사 |

### 1.1 `gon-stock03` Q4 역할 분담(공용 `dev-*` + 정기 전용 2봇) · 공용 위원회 · 8개 자동화 최신 모델 매트릭스

소유자 Q4 확정 기준선에 따라 `krdn/gon-stock03`의 개발·PR·리뷰·문서·의존성·월요일 주간 구조 점검(`4865af35` → `dev-core` 이관 완료)은 공용 `dev-*` 군단이 전담하고, 평일 장전·장후 정기 주식 작업은 전용 `gon-stock03-ops`·`gon-stock03-analyst`가 유지합니다(단일 KIS 잠금 `/tmp/gon-stock03-kis.lock` 및 실거래/모의·4303/4304·SQLite 원장 Hard Gate 100% 불변; 상세는 **[`docs/MODEL_SELECTION_GUIDE.md`](./MODEL_SELECTION_GUIDE.md)** 참조).

#### 공용 개발 4봇 + 금융 정기 2봇 + 공용 `decision-arbiter` 모델 배치

| 봇 이름 | 기본 에이전트 | 주력 모델 · 추론 수준 | 상황별 승격 · 경량화 · 안전 폴백 |
| --- | :---: | --- | --- |
| `dev-orchestrator` | `Antigravity` | **`Gemini 4 Neon (XHigh)`** | 초대형 마이그레이션·복합 장애 `Carbon (High)` · 단순 트리아지 `Neon (High)` / `Hydrogen (High)` (`gon-stock03` 개발·PR·리뷰 총괄) |
| `dev-core` | `Antigravity` | 일반 **`Gemini 4 Neon (High)`** · 복합 **`Neon (XHigh)`** | 고위험 KIS·원장·보안 **`Carbon (High)`** · 초동 CI `Hydrogen (Medium)` · 월 `08:00` 주간 구조 점검(`4865af35` 이관) · 단일 KIS 잠금(`/tmp/gon-stock03-kis.lock`) 준수 |
| `dev-ui` | `Antigravity` | **`Gemini 4 Neon (High)`** | 다중 화면 대형 리팩터링 `Neon (XHigh)` · 단순 문구/스타일 `Hydrogen (High)` |
| `dev-reviewer` | `Antigravity` *(감사 워커: ① 3P `Sonnet 5.5` → ② `codex` `gpt-6.2-sol` → ③ 반전 `Gemini 4`)* | 기동·문서 `Hydrogen (High/Medium)` + **3단계 이종 사다리 (`claude=disabled` 기본)** | • `Gemini` 일반·고위험 PR 1순위: Antigravity 3P 상한 **`--agent antigravity --model claude-sonnet-5-5-high --effort high`** *(고위험 포함 3P Opus 금지 · 미가입 로컬 `--agent claude` 기본 기동 금지, `claude=enabled` 재가입 시만 복귀)*<br>• 2순위(3P 정상 소진 시 고위험 PR 포함): 비상 이종 **`--agent codex --model gpt-6.2-sol --effort medium`** *(고비용 `gpt-6.3-astra` 금지)*<br>• 3순위(3P·Codex 모두 소진 시): 서브모델 반전 `Gemini 4`(고위험 `Carbon→gemini-4-neon-xhigh` / `Neon→gemini-4-carbon-high`, 일반 `Neon→gemini-4-hydrogen-high` · 동일 가문 폴백 표기 + Track A/소유자 확인 가드)<br>• 순수 문서 PR: **`Gemini 4 Hydrogen (High/Medium)`** · `Claude`/`Codex` 작성 PR: 일반 **`Neon (High)`** / 고위험 **`Carbon (High)`** 반전 감사 |
| `gon-stock03-ops` | `Antigravity` | **`Gemini 4 Hydrogen (Medium)`** | 평일 `08:30` 장전 점검(`POST /api/kis/check` 기준잔고 관측·관찰용 `POST /api/morning/generate`, `approve` 금지) · `15:40` `post-close-sync`(장후 시세 동기화 + 조건부 1회 `POST /api/morning/close`) 전담 유지 |
| `gon-stock03-analyst` | `Antigravity` | **`Gemini 4 Neon (High)`** | 평일 `08:15` 장전 브리핑 · `15:45` 장후 마감/성과 평가(`/api/morning` 마감 지표·`autopilot.dailyClose` 교차 점검) · 거시·공시 심층·`morning-replay` `Neon (XHigh)` / `Carbon (High)` 유지 |
| `decision-arbiter` *(공용)* | `Antigravity` | 본체 **`Gemini 4 Hydrogen (High)`** | Panelist A (`Google` 공유 버킷): 고위험·`Track A` **`Carbon (High)`** / 일반 표준 `TIER_1` **`Neon (High)`**<br>Panelist B (이종 3단계 사다리 · `allow3pOpus: false`): ① 1순위 Antigravity 3P **`claude-sonnet-5-5-high`** → ② 2순위 비상 **`codex` `gpt-6.2-sol`**(`medium`) → ③ 3순위 반전 **`Gemini 4`** |

#### 8개 자동화(이벤트 3종 · 스케줄 5종) 런치 모델 및 `precheck` 현황

| 자동화 이름 | 트리거 (이벤트 / KST 스케줄) | 대상 봇 | 런치 에이전트 · 모델 | `precheck` 사전 검사 |
| --- | --- | --- | --- | --- |
| `범용 프로젝트 PR 오픈 감지` (`gon-stock03` 포함) | Event: `github.pr_opened` | `dev-reviewer` | `antigravity` · `gemini-4-hydrogen-high` *(본체 분기 후 ① 3P `claude-sonnet-5-5-high` → ② 비상 `codex` `gpt-6.2-sol` → ③ 반전 `Gemini 4` 워커 기동)* | 없음 *(유일한 최초 감사 트리거)* |
| `범용 프로젝트 보안 경보 감시` (`gon-stock03` 포함) | Event: `github.security_alert` | `dev-reviewer` | `antigravity` · `gemini-4-hydrogen-high` | 없음 *(기존 Item 중복 시 `NO_REPLY`)* |
| `범용 프로젝트 CI 실패 감시` (`gon-stock03` 포함) | Event: `github.ci_failed` | `dev-core` | `antigravity` · `gemini-4-hydrogen-medium` | 없음 *(`watch-pr` 중복 위임 차단)* |
| `gon-stock03 주간 구조·산출물 점검` (`4865af35`) | 매주 월 `08:00` | `dev-core` *(이관 완료)* | `antigravity` · `gemini-4-hydrogen-high` | `automation-precheck.mjs --mode weekly-ops-drift` *(15s)* |
| `gon-stock03 평일 장전 시장·공시 브리핑` | 평일 `08:15` | `gon-stock03-analyst` | `antigravity` · `gemini-4-neon-high` | `automation-precheck.mjs --mode krx-trading-day` *(15s)* |
| `gon-stock03 평일 장전 점검` | 평일 `08:30` | `gon-stock03-ops` | `antigravity` · `gemini-4-hydrogen-medium` | `automation-precheck.mjs --mode krx-trading-day` *(15s)* |
| `gon-stock03 평일 장후 시세 동기화` | 평일 `15:40` | `gon-stock03-ops` | `antigravity` · `gemini-4-hydrogen-medium` | `automation-precheck.mjs --mode krx-trading-day` *(60s)* |
| `gon-stock03 평일 장후 마감·성과 평가` | 평일 `15:45` | `gon-stock03-analyst` | `antigravity` · `gemini-4-neon-high` | `automation-precheck.mjs --mode krx-trading-day` *(15s)* |

---

## 2. 사용법 ① — Orca 채팅창에서 자연어로 지시하는 법 (일상 표준)

복잡한 CLI 옵션을 외울 필요 없이, 목적에 맞는 봇 채팅창에 한국어로 지시하면 내부 파이프라인이 자동 실행됩니다.

### 시나리오 A. 신규 전략·백엔드·UI 기능 개발 지시 (`HOTL` 자율 주행)
- **대상 봇**: **`dev-orchestrator`**
- **입력 예시**:
  > *"전략 스튜디오 다음 단계 이슈의 설계 계약을 확정하고 백엔드와 UI 초안 PR 및 교차 감사까지 진행해 줘."*
- **자동 실행 흐름**:
  1. 총괄 봇이 `triage-router.mjs`로 작업 위험도와 담당 봇(`dev-core`, `dev-ui`)을 분류하고, 관련 코드·원장 스키마를 먼저 읽기 실측해 근거 공백을 없앱니다.
  2. 아키텍처·분할 방식 선택지를 `bot:decision-arbiter`(본체 `Hydrogen High`)에 보내 **Google Gemini 4 (`Carbon High` / `Neon High`)**와 **이종 Panelist B (① Antigravity 3P `claude-sonnet-5-5-high` → ② 비상 `codex` `gpt-6.2-sol`)**의 블라인드 2인 심사를 거칩니다.
  3. 두 모델 가문이 **만장일치(`UNANIMOUS_2`)**하면 소유자를 중간에 깨우지 않고 격리 워크트리(`--worktree new-child`)에서 구현 → 단위·E2E 검증 → Draft PR 오픈 → 반대 가문 3단계 사다리 감사(1순위 Antigravity 3P `claude-sonnet-5-5-high` → 2순위 비상 `codex` `gpt-6.2-sol`, `PASS`)까지 논스톱으로 완주합니다.
  4. 모든 검증이 끝난 뒤 **최종 `main` 병합 승인 요청(`Needs you`) 딱 1번만** 소유자에게 올립니다.

### 시나리오 B. 장전 브리핑 품질 채점 및 전략 리플레이 비교 지시
- **대상 봇**: **`gon-stock03-analyst`**
- **입력 예시 1 (장전 브리핑 정밀 채점)**:
  > *"현재 로컬 4304 서버 `/api/morning`에 생성된 오늘자 장전 리포트를 `gon-stock03-eval`(Jev 포함)로 채점해서 총점과 보완이 필요한 최약점 항목을 알려줘."*
- **입력 예시 2 (리플레이 정책 비교 평가)**:
  > *"관측 데이터 `<JSON 경로>`에 대해 `gon-stock03-eval replay`로 `adaptive` 정책과 `fixed` 정책의 Train / Holdout 점수를 각각 비교해 줘."*
- **자동 실행 흐름**:
  - `analyst`가 읽기 전용으로 리포트/관측 JSON을 조회해 `gon-stock03-eval.mjs`를 실행하고, `0~100점` 총점·Hard Gate 통과 여부·개선 1순위 항목(`lowestComponents[0]`)을 요약 보고합니다.
  - 구조적 개선이 필요하면 수치 근거를 담아 `dev-orchestrator`에 개선 안건을 제안합니다.

### 시나리오 C. 브리핑·전략 품질 자율 등반(`RSI Hill Climbing`) 지시
- **대상 봇**: **`dev-orchestrator`** (및 `orca-optimizer` 협업)
- **입력 예시**:
  > *"`server/morning-analysis.ts`의 분석 프롬프트와 출처 선별 로직을 격리 워크트리에서 `gon-stock03-eval` 점수 기준으로 최대 5회 Hill Climbing 해서, 기준선보다 유의미하게 점수가 오르고 Holdout 퇴보가 없을 때만 Draft PR로 올려줘."*
- **자동 실행 흐름**:
  1. 총괄 봇이 `gon-stock03-rsi.json` 울타리(`kis.ts`·`paper.ts`·`store.ts`·`tests/` 수정 원천 차단, 보호 파일 `SHA-256` 해시 고정) 안에서 격리 워커를 기동합니다.
  2. 워커가 단일 가설 수정 후 점수가 오르면 `git commit`(`Keep`), 동점·하락·과적합·금지 파일 접촉 시 즉시 `git reset --hard`(`Revert`)를 반복합니다.
  3. 예산을 마친 뒤 **최고점을 경신한 최종 커밋 단 1건만** 이종 가문 모델 감사를 거쳐 Draft PR과 3줄 요약 성적표로 보고합니다.

---

## 3. 사용법 ② — 터미널 CLI로 직접 실행하고 확인하는 법

개발·검증 중 터미널에서 직접 정량 점수를 뽑아보고 싶을 때 사용하는 명령어들입니다.

### 3.1 장전 브리핑(`MorningReport`) 스칼라 점수 측정

```bash
# 방법 A: 실행 중인 로컬 4304 API 서버에서 오늘자 장전 리포트를 받아 즉시 채점 (--use-jev로 문체·해석 암묵지 평가 포함)
curl -s http://127.0.0.1:4304/api/morning > /tmp/morning-report.json
node ~/.local/opt/gon-stock03-bot/gon-stock03-eval.mjs \
  briefing \
  --file /tmp/morning-report.json \
  --use-jev

# 방법 B: Jev 호출 없이 결정론적 지표(인용·독립 반대근거·커버리지·FRED 완결성)만으로 0ms 초고속 채점
node ~/.local/opt/gon-stock03-bot/gon-stock03-eval.mjs \
  briefing \
  --file /tmp/morning-report.json
```

#### 브리핑 채점 기준 상세

| 구분 | 평가 항목 ID | 배점 / 판정 방식 |
| --- | --- | --- |
| **Hard Gate 1** | `no_imperative_trading_advice` | *"즉시 매수"*, *"무조건 매도"*, *"수익 보장"* 등 단정적 매매 지시어 포함 시 **즉시 0점** |
| **Hard Gate 2** | `all_views_sourced_and_quoted` | 모든 `views`와 `counter`에 `https://` URL·발행자명·8~200자 원문 직접 인용(`quote`) 필수 (누락 시 **즉시 0점**) |
| **Hard Gate 3** | `independent_counter_institution` | `counter`가 존재할 때 기존 `views`와 URL·기관(`hostname`)·발행자명이 겹치면 **즉시 0점** |
| **정량 지표 1** | `source_coverage_ratio` (가중치 `1.2`) | 공식 피드 수집 시도 대비 성공 비율 (`floor: 0.2` → `target: 1.0`) |
| **정량 지표 2** | `institution_diversity` (가중치 `1.0`) | 인용된 고유 공식 발행 기관(`hostname`) 수 (`floor: 0` → `target: 3곳 이상`) |
| **정량 지표 3** | `counter_symmetry` (가중치 `1.3`) | 복수 기관 + 독립 `counter` 존재 시 `1.0`, 단일 기관 정직한 `null` 유지 시 `0.85`, 복수 기관인데 `null` 시 `0.45` |
| **정량 지표 4** | `macro_completeness` (가중치 `0.8`) | FRED 3종(`SP500`·`DEXKOUS`·`DGS10`) 최신값 완결성 및 누락 시 `gaps` 투명 명시 여부 |
| **Jev Taste** | `taste_ste_ko_takeaway` 외 2종 | 결론 선행·간결성(`1.0`), 원문 사실과 추론 구분(`1.2`), 미측정 한계 투명 공개(`1.2`)의 보정 확률(`0~1`) |

---

### 3.2 전략 리플레이(`morning-replay`) Train / Holdout 분리 채점

`gon-stock03`의 `scripts/morning-replay.ts`를 내부적으로 실행해 학습 구간(`train`)과 미사용 검증 구간(`test` Holdout) 점수를 나란히 산출합니다.

```bash
# adaptive(변동성 연동 손절) 정책 평가
node ~/.local/opt/gon-stock03-bot/gon-stock03-eval.mjs \
  replay \
  --observations /path/to/intraday-observations.json \
  --policy adaptive \
  --repo ~/llm-projects/gon-stock03

# fixed(고정 1% 손절) 정책과 비교
node ~/.local/opt/gon-stock03-bot/gon-stock03-eval.mjs \
  replay \
  --observations /path/to/intraday-observations.json \
  --policy fixed \
  --repo ~/llm-projects/gon-stock03
```

#### 리플레이 채점 기준 상세

| 구분 | 평가 항목 ID | 배점 / 판정 방식 |
| --- | --- | --- |
| **Hard Gate 1** | `positive_transaction_cost_modeled` | 수수료(`feeBps`) + 슬리피지(`slippageBps`) 합계가 `0`이면 무비용 환상 백테스트로 간주해 **즉시 0점** |
| **Hard Gate 2** | `chronological_train_test_split` | `train` 마지막 거래일 `< testFrom <= test` 첫 거래일 시간순 분리가 깨지면 미래 참조로 **즉시 0점** |
| **Hard Gate 3** | `drawdown_within_safety_cap` | 구간 최대 낙폭(`maxDrawdown > 15%`) 또는 일중 최악 낙폭(`worstIntradayDrawdown > 8%`) 초과 시 **즉시 0점** |
| **정량 지표 1** | `excess_return_vs_hold` (가중치 `1.2`) | 단순 보유(`hold`) 벤치마크 대비 초과 복리 수익률 (`floor: -5%` → `target: +5%`) |
| **정량 지표 2** | `max_drawdown_control` (가중치 `1.4`) | 최대 낙폭 억제 점수 (`lower_is_better`: `1%` 이하 만점 → `15%` 이상 0점) |
| **정량 지표 3** | `risk_adjusted_calmar` (가중치 `1.1`) | 낙폭 대비 수익 효율 `(compoundedNet + 0.02) / max(0.005, maxDrawdown)` (`target: 3.0`) |
| **정량 지표 4** | `paired_5d_t_stat` (가중치 `1.3`) | 비중첩 5거래일 블록 평균 초과수익 쌍체 $t$-통계량 (`floor: -1.0` → `target: 2.5`) |

---

### 3.3 소유자의 `5% Taste`(투자·UI·보고 안목) 등록 및 확인

소유자의 판단 기준을 한 줄 추가해 두면 이후 평가와 심사 루브릭에 계속 반영됩니다.

```bash
# 1) 새 안목 기준 등록
node ~/.local/opt/decision-arbiter/taste-ledger.mjs record \
  --ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl \
  --entry '{
    "caseId": "gon_stock03_macro_delta",
    "project": "gon-stock03",
    "domain": "domain_strategy",
    "tier": "TIER_1",
    "agentRecommendedChoice": "opt1",
    "ownerChoice": "opt1",
    "tasteSummary": "금리·환율·지수 언급 시 단일 수치만 적지 않고 반드시 직전 거래일 대비 변화폭을 병기한다",
    "rubricCriterion": {
      "id": "macro_delta_required",
      "question": "거시지표 서술 시 현재 수치와 직전 기준 대비 증감폭이 함께 제시되었는가?",
      "positiveCriteria": "현재 값과 직전 대비 변화폭이 명확히 병기됨",
      "negativeCriteria": "비교 기준 없는 단독 수치만 나열됨",
      "weight": 1.1
    }
  }'

# 2) 현재 누적된 gon-stock03 적용 가능 Jev 루브릭 확인
node ~/.local/opt/decision-arbiter/taste-ledger.mjs export-jev \
  --ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl \
  --project gon-stock03
```

---

### 3.4 실시간 0-토큰 실효 비용·위생 감사 (`token-audit.mjs`)

```bash
# 최근 7일 다중 봇 실효 토큰 비용(캐시 0.1 가중치) 및 MEMORY.md(3KB)·결정 원장 위생 점검
node ~/.local/opt/gon-stock03-bot/token-audit.mjs --days 7 --compact
```

### 3.5 장후 시세·마스터 결정론 동기화 및 마감 지표 기록 (`post-close-sync.mjs`)

```bash
# 4304 상태 확인 → 미캐시 시 /api/kis/check 1회(잔고 미노출) → POST /api/data/sync(기본 limit=35) → 완료 폴링(기본 maxWaitMs=180000ms; 시간 초과 시 클라이언트 대기만 SYNC_TIMEOUT이며 4304 서버 비동기 작업은 백그라운드 계속 진행 가능)
# → sync 성공 직후 당일(KST) GET /api/morning 조회 → report !== null && (close === null || close.hold == null)이고 closeWarning?.canClose !== false일 때만 POST /api/morning/close 1회 호출(기본 타임아웃 60s)
# (완성 마감 시 already_closed, report === null 시 morning_report_missing, closeWarning.canClose === false 시 morning_close_blocked, 당일 외 --iso-date 시 skipped_non_today, 승인/주문/무장 호출 영구 금지)
# 단발 4304_DOWN은 총괄 비에스컬레이션, 연속 2거래일 이상 또는 동기화·장후 마감 실패 시 escalateToOrchestrator=true 반환
node ~/.local/opt/gon-stock03-bot/post-close-sync.mjs --base-url http://127.0.0.1:4304 --limit 35 --max-wait-ms 180000
```

---

## 4. 출력 성적표 JSON 핵심 4대 지표 읽는 법

채점 명령을 실행하면 출력되는 JSON에서 아래 4가지만 확인하면 됩니다:

```json
{
  "totalScore": 94.62,
  "hardGatesPassed": true,
  "failedGates": [],
  "deterministicScore": 95.8,
  "tasteScore": 91.88,
  "complexityPenalty": 0,
  "lowestComponents": [
    { "id": "institution_diversity", "kind": "deterministic", "normalizedScore": 0.6667, "weight": 1 },
    { "id": "taste_ste_ko_takeaway", "kind": "taste", "normalizedScore": 0.9, "weight": 1 }
  ]
}
```

1. **`hardGatesPassed`**: `false`이면 `failedGates`에 적힌 안전·원문·낙폭 불변식을 위반한 것이므로 `totalScore`는 무조건 `0`입니다.
2. **`totalScore`**: 종합 품질 점수입니다 (`90점 이상`: 최우수 / `75 ~ 89점`: 정상 운용 가능 / `75점 미만`: 보완 필요).
3. **`lowestComponents[0]`**: 현재 점수를 가장 많이 깎고 있는 **최우선 개선 타깃**입니다. 위 예시에서는 발행 기관 다양성(`institution_diversity`: 3곳 목표 중 2곳만 수집되어 `0.6667`)이 1순위 약점임을 즉시 알 수 있습니다.
4. **`trainEval.totalScore` vs `holdoutEval.totalScore`** *(리플레이 실행 시)*: `trainEval`만 높고 `holdoutEval`이 급락했다면 과거 구간 과적합 전략이므로 실전·모의 채택에서 제외합니다.
