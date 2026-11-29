# gon-orca-bots

Orca 다중 에이전트 환경을 위한 **자율 에이전트 오케스트레이션 · 교차검증 · 정량 평가 · 재귀적 자가 개선(RSI) 코어 프레임워크**입니다.

단순히 프롬프트에 의존하는 챗봇 구성을 넘어, **판단(`TypeSafe Jev` 보정 확률)과 결정(`순수 코드 진리표`)의 물리적 분리**, **순수 `Antigravity` 단일 런타임 내 `Google Gemini 4` ↔ `Anthropic Claude 5.5` 이종 모델 가문 반전 감사**, 그리고 **4대 자율 에이전트 엔지니어링 원칙(HOTL · Human Attention · Evaluation · Hill Climbing)**을 외부 패키지 의존성 `0개`의 표준 Node.js 모듈로 구현했습니다.

---

## 1. 4대 핵심 작동 원칙 (Core Pillars)

| 원칙 | 핵심 개념 | 구현 모듈 및 코드 가드레일 |
| --- | --- | --- |
| **1. Human on the Loop**<br>*(루프 위의 인간)* | 에이전트가 24시간 자율 구동하되, 명확한 목표(`Goal`)·트리거(`Automation`)·위임 한도(`Action`)·물리적 금지선(`Governance`) 안에서만 작동 | [`triage-router.mjs`](./src/triage-router.mjs) · [`decision-gate.mjs`](./src/decision-gate.mjs) · [`arbiter-eval.mjs`](./src/arbiter-eval.mjs)<br>(`TIER_0` 저위험 자율 확정 / `TIER_2` Hard Gate 영구 잠금 / `--ledger` 멱등 캐시) |
| **2. Human Attention**<br>*(인간의 주의력 최적화)* | 가장 희소한 자원인 인간의 집중력을 아끼기 위해 95% 루틴 업무는 무음·다이제스트로 처리하고, **5%의 Taste(안목·매력도·방향성)**만 질문해 자산화 | [`taste-ledger.mjs`](./src/taste-ledger.mjs) · [`automation-precheck.mjs`](./src/automation-precheck.mjs) · [`token-audit.mjs`](./src/token-audit.mjs) · [`post-close-sync.mjs`](./src/post-close-sync.mjs)<br>(무변경·휴장일 0토큰 스킵, 0토큰 실효 비용·위생 감사, 장후 동기화 단일 스크립트 압축) |
| **3. Evaluation**<br>*(프로덕트 손실 함수)* | 이진 `PASS/FAIL` 절벽을 넘어 비즈니스 노하우와 암묵지를 **`0.00 ~ 100.00` 연속 스칼라 점수(Gradient)**와 시뮬레이션으로 수치화 | [`eval-harness.mjs`](./src/eval-harness.mjs) · [`gon-stock03-eval.mjs`](./src/gon-stock03-eval.mjs)<br>(`Hard Gate(0/1)` × `[정량 지표 + Jev 보정 확률]` - `LOC 복잡도 페널티`) |
| **4. Hill Climbing**<br>*(재귀적 자가 개선 RSI)* | 평가 점수를 기준으로 격리 브랜치에서 가설 수정·채점을 반복해 점수를 단계적으로 끌어올리며, 지표 해킹과 과적합을 자동 롤백 | [`rsi-climber.mjs`](./src/rsi-climber.mjs)<br>(`Scope Fence` + `SHA-256 해시 잠금` + `Train/Holdout` 검증 기반 `Keep-or-Revert`) |

---

## 2. 전체 아키텍처 다이어그램

```mermaid
flowchart LR
    subgraph Global["전 프로젝트 100% 공용 인프라"]
        F["bot:생성봇\n(다중 봇 팩토리)"]
        A["bot:decision-arbiter\n(Hydrogen 본체 · Gemini 4 Carbon/Neon × Claude Opus/Sonnet 5.5 블라인드 심사)"]
        TL[("taste-ledger.jsonl\n(5% 인간 안목 원장)")]
    end

    subgraph Core["gon-orca-bots 코어 엔진 (src/ · 10종)"]
        TR["triage-router.mjs\n(--profile / --config / Fail-Safe)"]
        PRE["automation-precheck.mjs\n(Fail-Open 사전 검사)"]
        AUD["token-audit.mjs & post-close-sync.mjs\n(0-토큰 감사 · 장후 결정론 동기화)"]
        EH["eval-harness.mjs\n(0~100 스칼라 채점 + SHA-256 잠금)"]
        RSI["rsi-climber.mjs\n(Keep-or-Revert 등반 엔진)"]
    end

    subgraph Profiles["프로젝트별 프로파일 (profiles/)"]
        P1["gon-stock03.json / -rsi.json\n(6봇 · 금융/KIS/리플레이)"]
        P2["standard-web-docker.json\n(5봇 · Docker/운영서버 풀스택 웹)"]
        P3["minimal-3bot.json\n(3봇 · 소형 API/CLI/라이브러리)"]
    end

    F -->|"생성 카드 & 프로파일"| Profiles
    Profiles --> TR & RSI
    TL -->|"Jev noul 루브릭"| EH
    RSI -->|"Train / Holdout 검증"| EH
    A -->|"Phase 3: delegated"| TR
```

### 순수 Antigravity 기반 Gemini 4 ↔ Claude 5.5 이종 가문 교차검증 토폴로지 (Self-Review 원천 차단)

모든 봇과 워커의 런타임을 **`Antigravity`** 단일 에이전트로 일원화하고, **`Google Gemini 4` 가문(`gemini-5h`/`gemini-weekly` 공유 버킷)**과 **`Anthropic Claude 5.5` 가문(`3p-5h`/`3p-weekly` 독립 3P 버킷)**의 2원 모델 가문 · 2원 독립 쿼터 풀 반전 구조로 자기 검증(Self-Review)과 단일 쿼터 고갈을 동시에 차단합니다.

| 역할 봇 | 기본 에이전트 | 권장 모델 · 추론 수준 | 핵심 책임 및 이종 가문 교차 감사 원칙 |
| --- | :---: | --- | --- |
| `<proj>-orchestrator` | `Antigravity` | **`Gemini 4 Neon (XHigh)`** 주력 / 초대형 `Carbon (High)` / 평시 `Neon (High)` | Jev 1차 트리아지, 파일 소유권·독점 리소스 잠금 조율, 고위험 PR `Track A` 회부 (단일 모델 유지) |
| `<proj>-core` | `Antigravity` | 일반 **`Gemini 4 Neon (High/XHigh)`** · 고위험 **`Carbon (High)`** · 초동 CI `Hydrogen (Medium)` | 백엔드·보안·DB·원장 구현 및 CI 디버깅 → **일반 `Claude Sonnet 5.5 (High)` · 고위험/설계 `Claude Opus 5.5 (High)`이 독립 감사** |
| `<proj>-ui` | `Antigravity` | **`Gemini 4 Neon (High)`** / 대형 `Neon (XHigh)` · 단순 문구 `Hydrogen (High)` | 프론트엔드·접근성 구현 및 Orca 브라우저 실측 → **`Claude Sonnet 5.5 (High)`이 독립 감사** (대형 설계 시 `Claude Opus 5.5`) |
| `<proj>-reviewer` | `Antigravity` | 기동·문서 `Hydrogen (High/Medium)` + 일반 **`Claude Sonnet 5.5 (High)`** · 고위험 **`Claude Opus 5.5 (High)`** *(Claude 작성물은 `Carbon`/`Neon` 반전)* | `PR 오픈 감지` 단일 트리거 기동, **실제 작성 가문(`Gemini` ≠ `Claude`) 반전 · 읽기 전용 정적 감사(`--worktree current`, 로컬 재빌드·E2E 금지)** 강제 |
| `<proj>-ops` | `Antigravity` | 일상 **`Gemini 4 Hydrogen (Medium)`** / 주간 `Hydrogen (High)` / 선행 설계 스펙 `Neon (XHigh)` · `Carbon (High)` | 일상 점검, 장후 결정론 동기화(`post-close-sync.mjs`), 주간 드리프트 점검(`--precheck`), 선행 설계 스펙 |
| `<proj>-analyst` *(6봇)* | `Antigravity` | 정기 **`Gemini 4 Neon (High)`** / 심층·리플레이 `Neon (XHigh)` · 복합 인과 `Carbon (High)` | 공식 피드 원문 인용·독립 반대 근거 브리핑(`08:15`/`15:45`) 및 `morning-replay` 스칼라 성과 평가 |
| `decision-arbiter` *(공용)* | `Antigravity` | 본체 **`Gemini 4 Hydrogen (High)`** + Panelist A `Carbon (High)` / `Neon (XHigh)` × Panelist B `Claude Opus 5.5 (High)` / `Sonnet 5.5 (High)` | 전 프로젝트 정책·설계 블라인드 2인 심사 (`TIER_0`·만장일치 `TIER_1` 자율 확정 · `--ledger` 멱등 캐시 · 불일치 시 즉시 소유자 회부) |

---

## 3. 상세 문서 가이드 (`docs/`)

전체 설계 수식, 10개 모듈의 CLI/API 명세, 신규 프로젝트 도입 플레이북은 아래 전문 문서에 상세히 정리되어 있습니다.

- 📐 **[아키텍처 및 핵심 설계 명세 (`docs/ARCHITECTURE.md`)](./docs/ARCHITECTURE.md)**
  - 판단(Jev)과 결정(코드 진리표) 분리 구조, 순수 `Antigravity` (`Gemini 4 ↔ Claude 5.5`) 라우터·위원회 진리표 및 멱등 캐시, 2원 독립 쿼터 풀 구조, 하이브리드 Loss Function 수식, Goodhart's Law 4중 방어 시퀀스, 토큰 최적화·읽기 전용 정적 감사 규약
- 🛠️ **[CLI 및 프로그래밍 API 상세 레퍼런스 (`docs/CLI_AND_API_REFERENCE.md`)](./docs/CLI_AND_API_REFERENCE.md)**
  - `src/` 하위 10개 모듈 전체의 CLI 플래그, 입력·출력 JSON 스키마 전문, 프로파일 작성 규격, Node.js `import` 함수 시그니처 및 판정 코드 일람
- 🚀 **[신규 프로젝트 온보딩 및 실전 운영 플레이북 (`docs/ONBOARDING_AND_PLAYBOOK.md`)](./docs/ONBOARDING_AND_PLAYBOOK.md)**
  - 3봇/5봇/6봇 토폴로지 선택 기준, 새 프로젝트 10분 온보딩 Step-by-Step, 자동화 등록 템플릿, 실전 시나리오 4선(표준 PR·Track A 심사·Taste 축적·야간 RSI 등반) 및 트러블슈팅
- 📈 **[`gon-stock03` 금융 도메인 실전 적용 및 상세 사용 매뉴얼 (`docs/GON_STOCK03_GUIDE.md`)](./docs/GON_STOCK03_GUIDE.md)**
  - `gon-stock03` 6봇 + `Phase 3(delegated)` 자율 주행 구조, 읽기 전용 정적 감사·장후 동기화(`post-close-sync.mjs`)·0-토큰 감사(`token-audit.mjs`), 장전 브리핑·`morning-replay` CLI 채점 기준표
- 🧠 **[Orca 다중 봇 모델 정밀 분석 및 최적 선택 가이드 (`docs/MODEL_SELECTION_GUIDE.md`)](./docs/MODEL_SELECTION_GUIDE.md)**
  - `Antigravity` 현역 19종(6개 패밀리) 카탈로그와 단종 8종 대응, 2원 독립 쿼터 버킷(`Gemini Models` vs `Claude & GPT` 3P)·`Orchestrator` 이원화 모드 실전 비교, Antigravity 모델 런타임 실측 통계, 8개 봇·8개 자동화·라우터 작업별 최적 모델 매핑 및 폴백 체크리스트

---

## 4. 디렉터리 및 모듈 구성

```text
gon-orca-bots/
├── README.md                         # 프로젝트 개요 및 빠른 시작 안내
├── package.json                      # ESM 패키지 및 10종 CLI bin 등록 (외부 의존성 0개)
├── docs/
│   ├── ARCHITECTURE.md               # 4대 철학·진리표·평가 수식·안전 불변식·토큰 위생 심층 설계서
│   ├── CLI_AND_API_REFERENCE.md      # 10개 실행 모듈 입출력 스키마 및 CLI/Node API 매뉴얼
│   ├── ONBOARDING_AND_PLAYBOOK.md    # 새 프로젝트 10분 온보딩 & 실전 운영 플레이북 4선
│   ├── GON_STOCK03_GUIDE.md          # gon-stock03 금융 도메인 실전 적용 현황 및 상세 사용 매뉴얼
│   └── MODEL_SELECTION_GUIDE.md      # 순수 Antigravity(Gemini 4 · Claude 5.5) 모델 정밀 분석 및 최적 선택 가이드
├── profiles/
│   ├── gon-stock03.json              # 금융·모의투자 6봇 트리아지 프로파일 (기본값, 하위 호환)
│   ├── gon-stock03-rsi.json          # gon-stock03 도메인 RSI 등반 Scope/Budget 가드레일 설정
│   ├── standard-web-docker.json      # Docker + 운영 서버 배포형 풀스택 웹 5봇 표준 프로파일
│   └── minimal-3bot.json             # 소형 API·CLI·라이브러리용 3봇 경량 프로파일
├── src/                              # 10종 코어·도메인 실행 모듈
│   ├── triage-router.mjs             # 범용 프로파일 기반 Jev 트리아지 라우터 (순수 Antigravity Gemini 4 ↔ Claude 5.5 반전 · --compact)
│   ├── decision-gate.mjs             # decision-arbiter Stage 1 게이트 (시크릿·advisoryOnly PR 가드 · --ledger Fail-Closed 캐시 · --compact)
│   ├── arbiter-eval.mjs              # decision-arbiter Stage 3 블라인드 합의 판정기 (case_id 사건 결속 · delegated/tier0_auto · --append-log · --compact)
│   ├── taste-ledger.mjs              # 인간의 5% 안목(Taste) 원장 기록(손상 행 내결함성)·통계·Jev noul 루브릭 변환기
│   ├── eval-harness.mjs              # Hard Gate × 정량 지표 × Jev 확률 통합 채점기 (SHA-256 잠금)
│   ├── rsi-climber.mjs               # Scope/Budget/Holdout·detached HEAD·메인 체크아웃 차단 내장 Keep-or-Revert 등반 엔진
│   ├── automation-precheck.mjs       # 주간 무변경 드리프트(--repo) & KRX 거래일 Fail-Open 검사기
│   ├── gon-stock03-eval.mjs          # gon-stock03 장전 브리핑 & morning-replay 스칼라 평가 어댑터
│   ├── token-audit.mjs               # 실시간 0-토큰 실효 비용·캐시 적중률·MEMORY/원장 위생 감사기
│   └── post-close-sync.mjs           # gon-stock03 장후 시세·마스터 결정론 동기화 헬퍼 (원자적 상태 저장 · 정확한 runId 매칭 · 연속 2거래일 4304_DOWN 에스컬레이션)
├── templates/
│   ├── decision-arbiter.SOUL.md      # 공용 의사결정 위원회 봇 SOUL 템플릿 (Gemini 4 × Claude 5.5 · 원장 멱등 캐시 · 다중 세션 자기 분기)
│   ├── multi-bot-factory.SKILL.md    # 다중 봇 팩토리 설계·생성 스킬 표준 (순수 Antigravity · 읽기 전용 정적 감사 · 다중 세션 무경합 분리)
│   └── gon-orca-bots.SKILL.md        # gon-orca-bots 10종 모듈 통합 운영 스킬 템플릿
└── tests/                            # 전체 단위·통합·Dogfooding 테스트 스위트 (총 54종)
    ├── triage-router.test.mjs        # 라우터·다중 프로파일·미분류 Fail-Safe·rename·planDocOnly·Gemini↔Claude 분기 테스트 (17종)
    ├── decision-arbiter.test.mjs     # 의사결정 게이트·합의 판정·advisoryOnly 가드·Fail-Closed 원장 캐시·case_id 사건 결속 테스트 (16종)
    ├── hotl-rsi.test.mjs             # Taste 원장(손상 행 복원력) · Eval Harness · RSI 해킹/과적합/detached HEAD/메인 체크아웃 차단 실증 (8종)
    ├── gon-stock03-eval.test.mjs     # gon-stock03 브리핑·리플레이·RSI 통합 테스트 (3종)
    ├── automation-precheck.test.mjs  # Fail-Open 사전 검사기 테스트 (4종)
    ├── token-audit.test.mjs          # 0-토큰 실효 비용·중복 제거·원장/MEMORY 위생 감사 테스트 (3종)
    └── post-close-sync.test.mjs      # 장후 시세·마스터 동기화 · 정확한 runId 매칭 · 연속 4304_DOWN 에스컬레이션 테스트 (3종)
```

> **v1.3.1 다중 세션 동시성·무결성 보호 패치**: 다중 봇 병렬 실행 시 상태 경합과 문맥 혼입을 원천 차단하기 위해 ① `decision-gate.mjs` 원장 캐시 **Fail-Closed**(최신 `DISAGREE_2`/`degradedPanel` 시 과거 `UNANIMOUS_2` 반환 금지 + `project` 일치 강제), ② `arbiter-eval.mjs` `panelA`/`panelB`/`caseId` **사건 결속(`case_id`) 검증**, ③ `taste-ledger.mjs` 손상 JSONL 행 내결함성 적재, ④ `post-close-sync.mjs` 원자적 `tmp+rename` 상태 저장 및 정확한 `startedRunId` 매칭, ⑤ `rsi-climber.mjs` detached `HEAD` 및 `/llm-projects/` 메인 운영 체크아웃 파괴적 리셋 차단, ⑥ 봇 템플릿 3단 컨텍스트 자기 분기·`scratch/<caseId>/` 격리 규약을 반영했습니다.

---

## 5. 빠른 시작 (Quick Start)

### ① 요구 사항 및 전체 테스트 검증
Node.js `20.0.0` 이상이면 별도 패키지 설치 없이 즉시 실행됩니다.

```bash
git clone https://github.com/krdn/gon-orca-bots.git
cd gon-orca-bots
npm test
# ✔ pass 54 / fail 0 (전체 54개 단위·통합·실증 테스트 실행)
```

### ② 프로파일별 트리아지 라우팅 및 0-토큰 위생 감사 실행
```bash
# 내장 프로파일 목록 확인 (gon-stock03, standard-web-docker, minimal-3bot)
node ./src/triage-router.mjs --list-profiles

# Docker 풀스택 웹 프로젝트 PR 변경 파일 즉시 분기 (--compact 1줄 출력)
node ./src/triage-router.mjs \
  --profile standard-web-docker \
  --compact \
  --state '{"event":"pr_opened","files":["docker-compose.yml","src/auth/login.ts"]}'

# 최근 7일 다중 봇 실효 토큰 비용 및 MEMORY·원장 위생 감사 (0 LLM Tokens)
node ./src/token-audit.mjs --days 7 --compact
```

### ③ 인간 안목(Taste) 기록 및 정량 평가기 실행
```bash
# 1) 보호 대상 파일 SHA-256 해시 고정
node ./src/eval-harness.mjs freeze --files "profiles/standard-web-docker.json,tests/triage-router.test.mjs"

# 2) Taste 원장 일치율 조회 및 Jev 루브릭 추출
node ./src/taste-ledger.mjs stats --ledger ./taste-ledger.jsonl
node ./src/taste-ledger.mjs export-jev --ledger ./taste-ledger.jsonl

# 3) gon-stock03 장전 브리핑 / 리플레이 스칼라 점수 채점
node ./src/gon-stock03-eval.mjs briefing --file <morning-report.json> --use-jev
node ./src/gon-stock03-eval.mjs replay --observations <observations.json> --policy adaptive
```

---

## 라이선스

MIT License
