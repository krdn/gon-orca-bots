# Orca 다중 봇 모델 정밀 분석 및 최적 선택 가이드 (`MODEL_SELECTION_GUIDE.md`)

> **작성 기준일**: `2026-12-02` (`v2.1.2` Q4 · 리뷰 실행기 현행화)
> **적용 범위**: `krdn/gon-orca-bots` 공용 라우터(`triage-router.mjs` · `decision-gate.mjs`), 공용 개발 4봇(`dev-*`) · 금융 정기 작업 2봇(`gon-stock03-ops`, `gon-stock03-analyst`) · 공용 3봇, 이벤트·스케줄 자동화 및 Home Chat 운용 표준 (총괄·구현·운영·분석·위원회 패널 `Antigravity` · PR 교차 감사 및 위원회 Panelist B **3단계 사다리: ① Antigravity 3P 상한 `claude-sonnet-5-5-high` → ② 3P 소진 시 비상 `codex` `gpt-6.2-sol(medium)` → ③ 서브모델 반전 `Gemini 4` 동일 가문 폴백**, 로컬 `claude: disabled` 기본)

---

## 1. 개요 및 핵심 결론

이 문서는 순수 **`Antigravity CLI`** 단일 런타임이 지원하는 **현역 모델 19종(6개 패밀리)** 및 **단종 8종**에 대한 공식 벤치마크·2원 쿼터 버킷 구조 분석, 그리고 실제 다중 봇 환경의 `Antigravity` 런타임 실측 데이터를 종합해 **역할·작업·위험도별 최적 모델 선택 기준**을 정의합니다.

> [!IMPORTANT]
> **2026-11-29 기준 3대 핵심 전환 결론**
> 1. **순수 `Antigravity` 주력 + 3단계 이종 가문 PR 리뷰·패널 사다리 (`claude: disabled`, `codex: emergency_only`)**: 총괄·구현·운영·분석은 **`Google Gemini 4` 가문(`gemini-5h`/`gemini-weekly` 공유 버킷)**이 전담하고, 독립 PR 감사(`reviewer`)와 의사결정 위원회 `Panelist B`는 **① 1순위 `Antigravity` 3P 상한 `claude-sonnet-5-5-high`(`3p-5h`/`3p-weekly`, 고위험 포함 3P `Opus` 금지) → ② 2순위 3P 정상 쿼터 소진 시 비상 이종 `codex` `gpt-6.2-sol`(`effort: "medium"`, `gpt-6.3-astra` 금지) → ③ 3순위 모두 소진 시 Gemini 4 서브모델 반전 동일 가문 폴백(`fallbackReviewWorker`)** 순으로 동작해 자기 검증(Self-Review)과 단일 쿼터 풀 고갈을 동시에 차단합니다(로컬 `claude` CLI는 미가입 `disabled` 기본, 향후 재가입 `claude: enabled` 시만 `model-advisor` 경유 복귀).
> 2. **2026-11-30 공식 단종 즉시 대응**: `Gemini 4 Argon`(`gemini-4-argon-*`, `gemini-pro-orchestrator-argon`), `Gemini 3.8 Flash`(`gemini-3.8-flash-*`), `GPT-OSS 120B`(`gpt-oss-120b-medium`)은 2026-11-30부로 공식 제거되므로 모든 봇·자동화·코드에서 신규 지정을 금지하고 `Carbon` · `Neon` · `Hydrogen` · `Claude 5.5` 체계로 완전 이관합니다.
> 3. **Gemini 4 모델 위계 정방향 교정 (`Carbon` → `Neon` → `Hydrogen`)**:
>    - **`Gemini 4 Carbon` (Tier S)**: 경량 모델이 아니라 **가장 무겁고 깊은 장시간 심층 추론·고위험 구현/설계 플래그십**입니다.
>    - **`Gemini 4 Neon` (Tier A+)**: 프론티어 지능과 빠른 완수 속도를 결합한 **일상 주력 올라운더 스윗스팟**입니다(`Carbon` 대비 태스크당 비용 **32% 절감**, 내부 테스트 최저 환각률, 컨텍스트 **512K**).
>    - **`Gemini 4 Hydrogen` (Tier B)**: 구형 `Argon`(AAII 50점)을 능가하는 **초고속·고효율 에이전트 실행 모델**입니다(AAII **51-54점**, Terminal-Bench 4.1 **57.0%**).

### 핵심 모델 티어 요약 (`Antigravity` 단일 런타임 · 2원 가문 · 2원 쿼터 풀)

| 티어 | 모델 패밀리 | 가문 / 쿼터 버킷 | 핵심 강점 및 권장 포지션 |
| :---: | --- | --- | --- |
| **Tier S** | `Gemini 4 Carbon` | Google / Gemini 공유 | 장시간 심층 추론 · 고위험 KIS/원장/보안 설계·구현 · `Panelist A` · `Claude` 폴백 작성물 반전 감사 |
| **Tier S (3P)** | `Claude Opus 5.5` | Anthropic / Claude & GPT 3P | Gemini 한도 0% 소모 · 고위험 PR/대형 설계 적대적 교차 감사 · `Panelist B` 주력 |
| **Tier A+** | `Gemini 4 Neon` | Google / Gemini 공유 | 일상 주력 올라운더(총괄 조율 · 일반 백엔드/UI 구현 · 정기 분석 · 표준 `TIER_1` `Panelist A`) · `Carbon` 대비 비용 32% 절감 |
| **Tier A (3P)** | `Claude Sonnet 5.5` | Anthropic / Claude & GPT 3P | Gemini 한도 0% 소모 · 일반 백엔드/UI PR 고속 이종 교차 감사 · `Panelist B` 표준/폴백 |
| **Tier B** | `Gemini 4 Hydrogen` | Google / Gemini 공유 | 초고속 코디네이터 본체(`decision-arbiter`, `reviewer` 기동) · 일상 Ops/초동 CI · 순수 문서/경량 보완 |

---

## 2. 지원 모델 전체 카탈로그 및 공식 벤치마크 비교

### 2.1 현역 모델 전체 명세표 (`Antigravity` 19종 · 6개 패밀리)

`agy models` 기준 현역 19개 엔트리(6개 패밀리)의 공식 스펙·벤치마크 비교표입니다.

| 패밀리 | CLI 모델 ID (`agy models`) | 출시일 / 버킷 | 주요 공식 벤치마크 및 기술 특성 | 권장 용도 |
| --- | --- | --- | --- | --- |
| **Gemini 4 Carbon** | `gemini-4-carbon-low`<br>`gemini-4-carbon-medium`<br>`gemini-4-carbon-high` | `2026-11-10`<br>1P Gemini 공유 | CursorBench 4.0 **#1**, Perplexity WANDR **#1** · 최상위 사고·출력 밀도(실측 스텝당 평균 2,511 tok) | 고위험 KIS·원장·보안 설계·구현(`core`), `Track A` `Panelist A`, 초대형 마이그레이션 총괄, `Claude` 작성물 반전 감사 |
| **Gemini 4 Neon** | `gemini-4-neon-low`<br>`gemini-4-neon-medium`<br>`gemini-4-neon-high`<br>`gemini-4-neon-xhigh` | `2026-11-18`<br>1P Gemini 공유 | 컨텍스트 **512K** · AA Coding Agent Index **#1 (58.6)**, Zapier AutomationBench **#1 (56.3%)**, AAII **#3 (61점, `xhigh`)** · `Carbon` 대비 비용 **32% 절감**, 최저 환각률 | 총괄 오케스트레이터(`xhigh`), 일반 백엔드·UI 구현(`high`), 대형 설계 구현(`xhigh`), 정기 브리핑(`high`), `TIER_1` 표준 `Panelist A`(`xhigh`) |
| **Gemini 4 Hydrogen** | `gemini-4-hydrogen-low`<br>`gemini-4-hydrogen-medium`<br>`gemini-4-hydrogen-high`<br>`gemini-4-hydrogen-xhigh` | `2026-11-12`<br>1P Gemini 공유 | 전 플랜 코어 모델 · AAII **51점 (`xhigh` 54점)** · Terminal-Bench 4.1 **57.0%** (`3.8 Flash` 18.2%의 **3.1배**) | `decision-arbiter`·`reviewer` 본체 기동(`high`), 일상 Ops·초동 CI·순수 문서 감사(`medium`), 주간 드리프트(`high`), 단순 문구 보완(`high`) |
| **Orchestrator (2-Phase)** | `gemini-pro-orchestrator-neon`<br>`gemini-pro-orchestrator` *(Carbon)* | 1P Gemini 공유<br>Plan & Execute | 플래너(`Neon`/`Carbon`/`Opus 5.5`) + 실행기(`Hydrogen`/`Sonnet 5.5`) 양방향 협업 · 고정 추론 예산(`--effort` 미지원) · Terminal-Bench 4.1 단독 플래너 대비 쿼터 **24% 절감**, 속도 **19% 단축** | 정형화된 다중 파일 보일러플레이트 생성 워커에 **제한적 허용** (코디네이터 본체 사용 금지, 3.2절 참조) |
| **Claude Opus 5.5** | 로컬 OAuth: `claude-opus-5-5`<br>3P(`agy`): `claude-opus-5-5-low/medium/high` *(기본 `allow3pOpus: false` 상한으로 자동·조건부 폴백 금지)* | 로컬 OAuth / 3P 독립 파트너 풀 | Gemini 공유 쿼터 **0% 차감** · 최상위 추론·보안 경계·적대적 반대 논거 도출 역량 | 로컬 `claude` CLI 고위험 KIS·원장·보안·대형 설계 PR 독립 교차 감사 및 `decision-arbiter` `Panelist B` 1순위 주력(`high`) |
| **Claude Sonnet 5.5** | `claude-sonnet-5-5-low`<br>`claude-sonnet-5-5-medium`<br>`claude-sonnet-5-5-high` | 3P 독립 파트너 풀 | Gemini 공유 쿼터 **0% 차감** · 빠른 응답 속도·이종 가문 정적 코드 분석 | 일반 백엔드·UI PR 독립 교차 감사(`high`), `decision-arbiter` `Panelist B` 일반/폴백(`high`) |

### 2.2 2026-11-30 공식 단종 모델 목록 (8종 · 신규 지정 금지)

> [!WARNING]
> 아래 8개 모델(`agy models` 기준 3개 패밀리)은 **2026-11-30 공식 단종** 예정입니다. 기존 `SOUL.md`, 자동화 설정, 라우터 스크립트, 워크플로 템플릿에서 즉시 제거하고 권장 대체 모델로 전환해야 합니다.

| 단종 패밀리 | 제거 대상 CLI 모델 ID | 기존 포지션 | 공식 대체 모델 | 전환 시 개선 효과 |
| --- | --- | --- | --- | --- |
| **Gemini 4 Argon** | `gemini-4-argon-low`<br>`gemini-4-argon-medium`<br>`gemini-4-argon-high` | 구형 중·고성능 주력 (AAII 50점) | 일상·구현: `gemini-4-neon-high` / `xhigh`<br>고위험: `gemini-4-carbon-high`<br>경량 실행: `gemini-4-hydrogen-high` | `Hydrogen`(51-54점)만으로도 구형 `Argon`(50점) 지능 상회, `Neon`은 환각 최저·512K·비용 최적화 |
| **Orchestrator (Argon)** | `gemini-pro-orchestrator-argon` | 구형 2-Phase 오케스트레이터 | 코디네이터: `gemini-4-neon-xhigh` 단일 모델<br>정형 생성 워커: `gemini-pro-orchestrator-neon` | 코디네이터 강등 오류 제거 및 최신 `Neon` 플래너 성능 확보 |
| **Gemini 3.8 Flash** | `gemini-3.8-flash-low`<br>`gemini-3.8-flash-medium`<br>`gemini-3.8-flash-high` | 구형 초경량 모델 (Terminal-Bench 4.1 18.2%) | `gemini-4-hydrogen-medium` / `high` | Terminal-Bench 4.1 **57.0%** 달성(기존 대비 **3.1배** 에이전트 실행 정확도) |
| **GPT-OSS 120B** | `gpt-oss-120b-medium` | 오픈웨이트 보조 모델 | `gemini-4-hydrogen-medium` / `high` | 도구 호출 안정성 및 멀티스텝 코딩 정확도 대폭 향상 |

---

## 3. 쿼터(Quota) 버킷 아키텍처 및 `Orchestrator` 모드 심층 분석

### 3.1 2원 독립 쿼터 풀 구조 (`Gemini Models` 공유 버킷 vs `Claude & GPT` 독립 3P 버킷)

`gon-orca-bots` 생태계는 순수 `Antigravity` 단일 런타임 안에서 단일 쿼터 고갈로 전체 파이프라인이 멈추는 현상과 동일 가문 자기 검증(Self-Review)을 동시에 차단하기 위해 **물리적으로 분리된 2개의 독립 쿼터 버킷**을 대칭 운용합니다.

```mermaid
flowchart LR
    subgraph Pool1["풀 1: Gemini Models 공유 버킷 (gemini-5h + gemini-weekly · Google 가문)"]
        direction TB
        C["Gemini 4 Carbon\n(고단가 · 고위험 구현/설계 · Panelist A)"]
        N["Gemini 4 Neon\n(표준 단가 · 총괄/일반 구현/UI/분석 -32%)"]
        H["Gemini 4 Hydrogen\n(초저단가 · 코디네이터 본체/Ops/초동 CI/문서)"]
    end

    subgraph Pool2["풀 2: Claude & GPT 독립 3P 버킷 (3p-5h + 3p-weekly · Anthropic 가문)"]
        direction TB
        OP["Claude Opus 5.5\n(Gemini 한도 0% 소모 · 고위험 PR 감사 · Panelist B)"]
        SN["Claude Sonnet 5.5\n(Gemini 한도 0% 소모 · 일반 PR 감사 · Panelist B 폴백)"]
    end

    Task["작업·PR·심사 요청"] -->|"총괄·일반 백엔드/UI·정기 분석"| N
    Task -->|"고위험 KIS/원장/보안·Panelist A"| C
    Task -->|"패킷 중계 본체·일상 Ops·초동 CI·문서"| H
    Task -->|"고위험/대형 설계 PR 감사·Panelist B"| OP
    Task -->|"일반 백엔드/UI PR 감사"| SN

    OP -.->|"3P Opus 한도 절약 시"| SN
    C -.->|"Claude 폴백 작성 PR\n반전 감사"| OP
    N -.->|"Claude 폴백 일반 PR\n반전 감사"| SN
```

1. **`Gemini Models` 공유 버킷 (`gemini-5h` 5시간 탄력 한도 + `gemini-weekly` 주간 한도)**:
   - 모든 `Gemini 4` 모델(`Carbon` · `Neon` · `Hydrogen`)은 **토큰 단가 비례 차감(Cost-proportional consumption)** 방식으로 동일 풀을 공유합니다.
   - 따라서 고단가 `Carbon`을 패킷 중계(`decision-arbiter` 본체), 일상 운영(`ops`), 일반 백엔드 구현에 남발하면 주간 가동률이 급격히 소모됩니다. 본체·운영은 `Hydrogen`으로, 총괄·일반 구현·UI·분석은 `Neon`으로 분리하고 고위험 KIS·원장·보안·`Track A` `Panelist A`에만 `Carbon` 예산을 집중 투입합니다.
2. **`Claude & GPT` 파트너 3P 독립 버킷 (`3p-5h` + `3p-weekly`)**:
   - 동일한 `Antigravity` CLI를 통해 호출되지만 `Gemini` 버킷과 완전히 분리되어 **Gemini 쿼터를 0% 소모**합니다.
   - 모든 `Gemini 4` 작성 PR의 독립 교차 감사(`reviewer`: 일반 `Claude Sonnet 5.5 High` · 고위험/설계 `Claude Opus 5.5 High`)와 의사결정 위원회 `Panelist B`를 이 독립 버킷이 전담함으로써 **이종 가문 교차검증 불변식**과 **쿼터 풀 분산**을 동시에 달성합니다.

### 3.2 `Gemini 4 단일 추론 모델` vs `Orchestrator (...)` 이원화 모드 실전 비교

`Antigravity`가 제공하는 `Orchestrator (Neon)` (`gemini-pro-orchestrator-neon`) 및 `Orchestrator (Carbon)` (`gemini-pro-orchestrator`)은 **2-Phase Plan & Execute** 구조로, 상위 플래너가 계획을 세운 뒤 `exit_plan_mode`를 거쳐 경량 실행기(`Hydrogen` / `Sonnet 5.5`)로 제어권을 넘기고, 오류 발생 시 다시 플래너로 역핸드오프(Reverse Handoff)합니다.

| 비교 항목 | 단일 추론 모델 (`Neon XHigh` / `Carbon High` / `Hydrogen High`) | `Orchestrator (...)` 이원화 모드 |
| --- | --- | --- |
| **내부 실행 구조** | 계획·도구 호출·CLI 플래그 조합·결과 판정을 동일 모델이 일관 수행 | 플래너(`Neon`/`Carbon`/`Opus 5.5`) 계획 → `exit_plan_mode` → 경량 실행기(`Hydrogen`/`Sonnet 5.5`) 위임 |
| **추론 예산 제어** | `--effort` (`low`/`medium`/`high`) 제어 가능 *(단, Antigravity `-xhigh` 접미 모델은 Orca CLI가 자동 `effort: xhigh` 해석하므로 `--effort` 중복 생략)* | 고정 추론 예산 (`--effort` 미지원) |
| **벤치마크 특성** | 단독 플래너 기준 최고 일관성 및 규칙 준수율 | 정형 단독 코딩 벤치마크(Terminal-Bench 4.1)에서 쿼터 **24% 절감**, 속도 **19% 단축** |
| **다중 봇 코디네이터 실측 결과** | Hard Gate, 브랜치 보호, `orca orchestration` 플래그 정확도 안정적 | **실측 스텝의 59%가 경량 실행기 강등 구간**에서 실행되며 정교한 CLI 제약 누락 → 플래너 역핸드오프 루프 발생 → **오히려 총 토큰 증가** |
| **권장 적용 정책** | **모든 Orca 봇 코디네이터 · 감사 워커 · `decision-arbiter` 패널 기본 원칙** | 정형화된 다중 파일 보일러플레이트 생성·반복 스캐폴딩 워커에만 **제한적 허용** |

> [!TIP]
> **실전 원칙**: 총괄(`orchestrator`), 감사(`reviewer`), 위원회(`decision-arbiter`), 팩토리(`생성봇`)처럼 **Hard Gate 준수, 브랜치 보호, 정교한 `orca` CLI 플래그 제어**가 핵심인 코디네이터에는 절대 `Orchestrator (...)` 이원화 모드를 지정하지 않고, **`Gemini 4 Neon (XHigh)` · `Carbon (High)` · `Hydrogen (High)` · `Claude Opus/Sonnet 5.5 (High)` 단일 추론 모델**을 직접 지정합니다.

---

## 4. 실전 `Antigravity` 워크로드 정량 실측

실제 운영 중인 다중 봇 생태계의 최근 7일 `Antigravity` 트랜스크립트(**193세션 · 6,413턴 · 221.74M 실효 토큰**)를 `token-audit.mjs`와 동일한 **실효 토큰(캐시 읽기 0.1 가중치) 공식**으로 전수 계측한 결과입니다.

$$\text{effectiveTokens} = \text{uncachedInput} + 0.1 \times \text{cachedInput} + \text{output}$$

### 4.1 최근 7일 주요 역할별 `Antigravity` 실측 통계

| 역할 | 세션 수 | 턴 수 | 실효 토큰 | 캐시 적중률 | 분석 및 구조 개선 근거 |
| --- | ---: | ---: | ---: | ---: | --- |
| **Antigravity 합계** | **193** | **6,413** | **221.74M** | - | 원시 토큰 11.85억 기준 주간 실효 소비 기준선 |
| `coordinator:gon-stock03-reviewer` | 106 | 3,771 | **120.71M** | 92.4% | **전체의 54.4% 차지(최대 병목)** → `Hydrogen High` 경량 기동 + `Claude Sonnet/Opus 5.5` 3P 버킷 분기 및 읽기 전용 정적 감사 도입의 직접 근거 |
| `worker:gon-stock03-ag` | 10 | 612 | **20.81M** | 95.3% | 격리 워커 구현 및 브라우저 실측 — 95%대 높은 캐시 효율 입증 |
| `coordinator:gon-stock03-orchestrator` | 3 | 205 | **13.34M** | 81.3% | 장기 Home Chat 누적 시 캐시 효율 하락 → **15만 토큰 전환 기준** 및 `Neon XHigh` 주력화 |
| `coordinator:bot-2` (`생성봇`) | 4 | 198 | **8.49M** | 86.4% | 다중 봇 설계·정밀 감사 세션 |

### 4.2 로컬 트랜스크립트 `Antigravity` 모델별 런타임 동작 실측

| 모델 ID | 관측 세션 | 총 스텝 | 평균 지연 | 중위 지연 | 캐시 적중률 | 스텝당 평균 출력 | 관측 특이사항 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `gemini-4-neon-high` | 160 | 2,937 | **4.7s** | **3.0s** | **93.6%** | 1,874 tok | 최대 컨텍스트 **512K** 관측, 에러 **0건** — 일상 주력 모델의 속도·안정성 입증 |
| `gemini-4-neon-xhigh` | 7 | 312 | **4.5s** | **3.0s** | **91.9%** | 1,724 tok | 높은 추론 예산에도 중위 3.0s 유지, 에러 **0건** — 총괄·대형 설계 스윗스팟 |
| `gemini-4-carbon-high` | 6 | 191 | 8.3s | 3.0s | 89.0% | **2,511 tok** | **최고 사고·출력 밀도**(일반 모델 대비 출력 +34%), 에러 **0건** — 고위험 구현/설계 특화 |
| `gemini-4-hydrogen-high` | 7 | 148 | 7.6s | 6.0s | 84.8% | 1,521 tok | 관측 컨텍스트 **473K+** 처리, 에러 **0건** — 대형 컨텍스트에서도 안정적인 초저단가 실행기 |
| `gemini-4-argon-high` *(단종)* | 172 | 2,144 | 3.8s | - | 88.9% | 1,565 tok | 2026-11-30 제거 예정 — `Neon` 대비 캐시율(-4.7%p)·출력 밀도 모두 열위 확인 |

> [!NOTE]
> **실측 핵심 인사이트**: `coordinator:gon-stock03-reviewer` 단일 역할이 `Antigravity` 전체 실효 토큰의 **54.4% (120.71M)**를 소비하고 있었습니다. `reviewer` 기동 본체를 초저단가 `Hydrogen (High)`로 경량화하고, 실제 코드 감사를 독립 3P 버킷인 **`Claude Sonnet 5.5 (High)`(일반 PR)** · **`Claude Opus 5.5 (High)`(고위험/설계 PR)**으로 분기하며 **`--worktree current` 읽기 전용 정적 감사**를 강제함으로써 Gemini 공유 버킷 병목 해소와 이종 가문 교차검증을 동시에 달성합니다.

---

## 5. 역할·작업별 최적 모델 선정 기준 및 매핑 매트릭스

### 5.1 작업 성격별 모델 선택 의사결정 플로우차트

```mermaid
flowchart TD
    Start["새 작업 · PR · 심사 요청 수신"] --> Q1{"패킷 중계 본체 · 일상 Ops ·\n초동 CI · 순수 문서인가?"}

    Q1 -->|"예"| M_H["Gemini 4 Hydrogen\n(본체/주간 High · 일상/CI/문서 Medium)"]
    Q1 -->|"아니오"| Q2{"PR 독립 교차 감사 또는\n블라인드 패널 심사인가?"}

    Q2 -->|"예: Gemini 작성물 감사\n또는 Panelist B"| Q3{"고위험(KIS/원장/보안)\n또는 대형 설계(Track A)인가?"}
    Q3 -->|"예"| M_OPUS["Claude Opus 5.5 (High)\n독립 3P 버킷 · 적대적 교차 감사"]
    Q3 -->|"아니오: 일반 PR/표준 심사"| M_SONNET["Claude Sonnet 5.5 (High)\n독립 3P 버킷 · 고속 이종 감사"]

    Q2 -->|"예: Claude 폴백 작성물 반전 감사\n또는 Panelist A"| Q4{"고위험 도메인 또는\nTrack A 심사인가?"}
    Q4 -->|"예"| M_CARBON["Gemini 4 Carbon (High)\nGoogle 가문 최상위 추론"]
    Q4 -->|"아니오"| M_NEON_REV["Gemini 4 Neon\n(반전 감사 · 표준 패널 XHigh)"]

    Q2 -->|"아니오: 총괄·구현·UI·분석"| Q5{"고위험 KIS/원장/보안 경계 또는\n초대형 마이그레이션인가?"}
    Q5 -->|"예"| M_CARBON
    Q5 -->|"아니오: 총괄/대형 설계/심층 분석"| M_NEON_XH["Gemini 4 Neon (XHigh)"]
    Q5 -->|"아니오: 일반 백엔드·UI·정기 브리핑"| M_NEON_H["Gemini 4 Neon (High)"]
```

### 5.2 8개 표준 봇 역할별 최적 모델 매핑표 (전원 `Antigravity` 일원화)

| 봇 역할 (`bot.json`) | 기본 에이전트 | 기본 주력 모델 | 승격 / 경량화 / 안전 폴백 모델 | 선정 근거 |
| --- | :---: | --- | --- | --- |
| **`생성봇` (Multi-Bot Factory)** | `Antigravity` | **`Gemini 4 Neon (XHigh)`** *(일상 설계)*<br>**`Gemini 4 Carbon (High)`** *(정밀 설계)* | 단순 카드 발행 `Neon (High)` · 초경량 조회 `Hydrogen (High)` | 다중 봇 토폴로지·권한 경계 설계 시 이원화 강등 오류 차단 및 최상위 설계 정합성 확보 |
| **`<proj>-orchestrator`** | `Antigravity` | **`Gemini 4 Neon (XHigh)`** | 초대형 마이그레이션·복합 장애 **`Carbon (High)`** · 단순 트리아지 `Neon (High)` / `Hydrogen (High)` | 중위 3.0s 속도와 AAII 61점 지능의 최적 균형, 단일 모델 유지로 Hard Gate·CLI 플래그 정확도 보장 |
| **`<proj>-core`** | `Antigravity` | 일반 **`Gemini 4 Neon (High)`** · 비금융 대형 **`Neon (XHigh)`** | 고위험 KIS·원장·보안·DB 마이그레이션·`build.rs` **`Carbon (High)`** · 초동 CI **`Hydrogen (Medium)`** · Gemini 한도 시 소유자 확인 후 3P 상한 **`Claude Sonnet 5.5 (High)`** 대체(`allow3pOpus: false`) | Coding Agent Index #1(58.6)·512K 컨텍스트·32% 비용 절감 주력, 고위험 경계만 `Carbon` 집중 투입 |
| **`<proj>-ui`** | `Antigravity` | **`Gemini 4 Neon (High)`** | 다중 화면 대형 리팩터링 **`Neon (XHigh)`** · 단순 문구/스타일 **`Hydrogen (High)`** | 512K 컨텍스트·최저 환각률로 다중 컴포넌트 구현 및 Orca 브라우저 실측 최적화 |
| **`<proj>-reviewer`** | `Antigravity` *(감사 워커: ① `Antigravity 3P` 상한 `Sonnet` → ② 비상 `codex` `gpt-6.2-sol` → ③ 반전 `Gemini 4`)* | 본체 기동 **`Gemini 4 Hydrogen (High)`** + 1순위 3P **`claude-sonnet-5-5-high`** | 일반·고위험 1순위 Antigravity 3P 상한 **`claude-sonnet-5-5-high`** (`3p-weekly > 0.10`·`3p-5h` 확인, `allow3pOpus: false`, 고위험 포함 3P Opus 금지) → 2순위 3P 정상 소진 시 비상 **`codex` `gpt-6.2-sol`** (`effort: "medium"`, `gpt-6.3-astra` 금지) → 3순위 모두 소진 시 서브모델 반전 `Gemini 4`(고위험 `Carbon↔Neon XHigh`, 일반 `Neon→Hydrogen High`, 동일 가문 표기·가드) · 순수 문서 `Hydrogen (Medium)` · `Claude`/`Codex` 작성 PR은 일반 **`Neon (High)`** / 고위험 **`Carbon (High)`** 반전 *(로컬 `claude`는 재가입 `claude: enabled` 시만 복귀)* | 본체 기동 비용 최소화 + 3단계 이종 사다리로 교차 감사 최우선 유지 및 고비용 모델 과소비 차단 |
| **`<proj>-ops`** | `Antigravity` | 일상 **`Gemini 4 Hydrogen (Medium)`** | 주간 구조 점검 **`Hydrogen (High)`** · 선행 설계 스펙(`docs/plans/*`) **`Neon (XHigh)`** / **`Carbon (High)`** | 결정론 스크립트(`post-close-sync.mjs`) 실행·문서 현행화 초저비용 유지, 설계 스펙만 정밀 모델 승격 |
| **`<proj>-analyst`** | `Antigravity` | 정기 **`Gemini 4 Neon (High)`** | 거시·공시 심층·`morning-replay` **`Neon (XHigh)`** · 복합 수리/인과 추론 **`Carbon (High)`** | 원문 직접 인용(`quote`) 환각 최소화 및 정형 08:15/15:45 자동화 비용 최적화 |
| **`decision-arbiter`** *(공용)* | `Antigravity` | 본체 **`Gemini 4 Hydrogen (High)`** *(또는 `Neon Medium`)* | Panelist A (`Google` 공유 버킷): 고위험·`Track A` **`Carbon (High)`** / 표준 `TIER_1` **`Neon (High)`**<br>Panelist B (이종 3단계 사다리 · `allow3pOpus: false`): 1순위 Antigravity 3P 상한 **`claude-sonnet-5-5-high`**, 2순위 3P 소진 시 비상 **`codex` `gpt-6.2-sol`** (`medium`, `emergencyOnly: true`), 3순위 서브모델 반전 **`Gemini 4`** (`sameFamilyFallback: true`, `requiresOwnerConfirmationOnFallback: true`) | 본체는 패킷 정제·워커 기동·결정론 집계만 수행해 쿼터 절약, 핵심 추론은 `Google` × 이종 블라인드 2인 패널에 집중 |

### 5.3 8개 자동화(이벤트 3종 · 스케줄 5종) 최적 런치 모델 및 `precheck` 조합표

| 자동화 이름 | 트리거 (이벤트 / KST 스케줄) | 대상 봇 | 런치 에이전트 · 모델 | `precheck` 사전 검사 (0-토큰 스킵) | 설계 의도 |
| --- | --- | --- | --- | --- | --- |
| **PR 오픈 감지** | Event: `github.pr_opened` (owner) | `reviewer` | `antigravity` · **`gemini-4-hydrogen-high`** | 없음 *(단일 최초 감사 트리거)* | 초저비용 본체가 중복·위험도 분류 후 `Claude Sonnet/Opus 5.5`(또는 `Claude` 작성물 시 `Carbon/Neon`) 읽기 전용 감사 워커 기동 |
| **보안 경보 감시** | Event: `github.security_alert` | `reviewer` | `antigravity` · **`gemini-4-hydrogen-high`** | 없음 *(기존 Item 중복 시 `NO_REPLY`)* | 경보 1차 분류 후 고위험 코드·시크릿 취약점 패치는 `Claude Opus 5.5 (High)` 감사 대상으로 표기 |
| **CI 실패 감시** | Event: `github.ci_failed` | `core` | `antigravity` · **`gemini-4-hydrogen-medium`** | 없음 *(`watch-pr` 중복 위임 방지)* | 초동 로그 판별·인프라 플래키 분류를 초저비용으로 처리하고 실코드 결함 시에만 `Neon`/`Carbon` 구현 위임 |
| **주간 구조·산출물 점검** | Schedule: 매주 월 `08:00` | `ops` | `antigravity` · **`gemini-4-hydrogen-high`** | `automation-precheck.mjs --mode weekly-ops-drift` *(15s)* | 최근 7일 병합 커밋이 0건이면 LLM 기동 없이 0토큰 스킵, 변경 시 `high` 추론으로 드리프트 점검 |
| **평일 장전 시장·공시 브리핑** | Schedule: 평일 `08:15` | `analyst` | `antigravity` · **`gemini-4-neon-high`** | `automation-precheck.mjs --mode krx-trading-day` *(`--calendar-file`, `--holidays-file`, 15s)* | KRX 휴장일 0토큰 스킵, 최저 환각률 `Neon (High)`로 공식 피드 원문 인용 브리핑 생성 |
| **평일 장전 점검** | Schedule: 평일 `08:30` | `ops` | `antigravity` · **`gemini-4-hydrogen-medium`** | `automation-precheck.mjs --mode krx-trading-day` *(`--calendar-file`, `--holidays-file`, 15s)* | KRX 휴장일 스킵, `STATE.md`·미커밋·CI·포트 읽기 점검 + `POST /api/kis/check`(기준잔고 관측·`baselineUnverified` 해소) 및 관찰용 `POST /api/morning/generate`(`approve`·주문·무장 금지) |
| **평일 장후 시세 동기화** | Schedule: 평일 `15:40` | `ops` | `antigravity` · **`gemini-4-hydrogen-medium`** | `automation-precheck.mjs --mode krx-trading-day` *(`--calendar-file`, `--holidays-file`, 60s)* | `post-close-sync.mjs` 결정론 단일 스크립트 실행으로 시세·마스터 동기화 직후 조건부 1회 `POST /api/morning/close`까지 압축(단발 미기동 비에스컬레이션) |
| **평일 장후 마감·성과 평가** | Schedule: 평일 `15:45` | `analyst` | `antigravity` · **`gemini-4-neon-high`** | `automation-precheck.mjs --mode krx-trading-day` *(`--calendar-file`, `--holidays-file`, 15s)* | KRX 휴장일 스킵, `/api/morning` 장후 마감 3대 지표·보유 유지 대비 순기여와 `autopilot.dailyClose` 교차 점검 자동화 |

> *(참고: `automation-precheck.mjs --mode krx-trading-day`는 신형 2파일 구조에서 기본적으로 `--calendar-file` 경로 기준 `<calendarDir>/quant/krx-holidays-data.ts`를 자동 탐색하며, 분리된 커스텀 휴장일 데이터 파일은 **`--holidays-file <path>`**로 직접 지정할 수 있습니다. 파일 누락·파싱 실패·연도 만료 시에는 Fail-Open(`exit 0`)으로 통과합니다.)*

### 5.4 `triage-router.mjs` · `decision-gate.mjs` 코드 레벨 라우팅 규칙 요약

모델 선택은 프롬프트 기억에만 의존하지 않고 `src/triage-router.mjs`와 `src/decision-gate.mjs` 코드 진리표로 결정론적 강제됩니다.

1. **`triage-router.mjs` (`decideRoute` & `resolveCrossReviewer` — 3단계 이종 사다리)**:
   - **인프라·플래키 CI 실패** (`bug_ci_debug` & `ci_is_infra >= 0.70`, 비핵심/비설계): `primaryWorker = antigravity / gemini-4-hydrogen-medium`, `reviewWorker = null`, `secondaryReviewWorker = null`, `fallbackReviewWorker = null`.
   - **핵심 고위험 경계** (`criticalDomainKey` — `kis_order_ledger`·`security_infra_db`·DB 마이그레이션·`build.rs`, 설계·구현 공통):
     - `primaryWorker = antigravity / gemini-4-carbon-high` (`effort: "high"`)
     - 1순위 `reviewWorker = antigravity / claude-sonnet-5-5-high` (`effort: "high"`, `sameFamilyFallback: false`, `quotaBucket: "3p-weekly"`, `max3pModel: "claude-sonnet-5-5-high"`, `blockOnSubscriptionError: true`) → 2순위 `secondaryReviewWorker = codex / gpt-6.2-sol` (`effort: "medium"`, `sameFamilyFallback: false`, `emergencyOnly: true`, `maxCodexModel: "gpt-6.2-sol"`) → 3순위 `fallbackReviewWorker = antigravity / gemini-4-neon-xhigh` (`effort: "xhigh"`, `sameFamilyFallback: true`, `requiresTrackAOnFallback: true`, `requiresOwnerConfirmationOnFallback: true`)
   - **UI/UX 프론트엔드** (`ui_ux_frontend`):
     - 일반(`argonDesignAudit === false`): `primaryWorker = antigravity / gemini-4-neon-high` (`effort: "high"`) ↔ 1순위 `reviewWorker = antigravity / claude-sonnet-5-5-high` (`effort: "high"`, `3p-weekly`, `max3pModel` 고정) → 2순위 `secondaryReviewWorker = codex / gpt-6.2-sol` (`effort: "medium"`, `emergencyOnly: true`, `maxCodexModel: "gpt-6.2-sol"`) → 3순위 `fallbackReviewWorker = antigravity / gemini-4-hydrogen-high` (`effort: "high"`, `sameFamilyFallback: true`, `requiresTrackAOnFallback: true`, `requiresOwnerConfirmationOnFallback: true`, `useOrcaBrowser: true`).
     - 비금융·비보안 대형 설계(`argonDesignAudit === true`): `primaryWorker = antigravity / gemini-4-neon-xhigh` (`effort: "xhigh"`) ↔ 1순위 `antigravity / claude-sonnet-5-5-high` (`max3pModel` 고정) → 2순위 `codex / gpt-6.2-sol` (`effort: "medium"`, `emergencyOnly: true`) → 3순위 `antigravity / gemini-4-carbon-high` (`effort: "high"`, 서브모델 반전, `requiresTrackAOnFallback: true`, `useOrcaBrowser: true`).
   - **일반 백엔드 vs 비금융·비보안 대형 설계 감사 분기** (`backend_general` 또는 `argonDesignAudit === true`):
     - **`argonDesignAudit === false` (일반 백엔드·테스트)**: `primaryWorker = antigravity / gemini-4-neon-high` (`effort: "high"`) ↔ 1순위 `reviewWorker = antigravity / claude-sonnet-5-5-high` (`effort: "high"`, `quotaBucket: "3p-weekly"`, `max3pModel: "claude-sonnet-5-5-high"`, `blockOnSubscriptionError: true`) → 2순위 `secondaryReviewWorker = codex / gpt-6.2-sol` (`effort: "medium"`, `emergencyOnly: true`, `maxCodexModel: "gpt-6.2-sol"`) → 3순위 `fallbackReviewWorker = antigravity / gemini-4-hydrogen-high` (`effort: "high"`, `sameFamilyFallback: true`, `requiresTrackAOnFallback: true`, `requiresOwnerConfirmationOnFallback: true`)
     - **`argonDesignAudit === true` (비금융·비보안 대형 설계·리팩터링 승격)**: `primaryWorker = antigravity / gemini-4-neon-xhigh` (`effort: "xhigh"`) ↔ 1순위 `reviewWorker = antigravity / claude-sonnet-5-5-high` (`effort: "high"`, `quotaBucket: "3p-weekly"`, `max3pModel: "claude-sonnet-5-5-high"`, `blockOnSubscriptionError: true`) → 2순위 `secondaryReviewWorker = codex / gpt-6.2-sol` (`effort: "medium"`, `emergencyOnly: true`, `maxCodexModel: "gpt-6.2-sol"`) → 3순위 `fallbackReviewWorker = antigravity / gemini-4-carbon-high` (`effort: "high"`, 서브모델 반전, `sameFamilyFallback: true`, `requiresTrackAOnFallback: true`, `requiresOwnerConfirmationOnFallback: true`)
   - **저위험 문서·유지보수** (`docs_chore`, 설계 감사 없음): `primaryWorker = antigravity / gemini-4-hydrogen-medium`, `reviewWorker = null`, `secondaryReviewWorker = null`, `fallbackReviewWorker = null`.
   - **이종 가문 교차 리뷰어 헬퍼 (`resolveCrossReviewer(actualModelOrFamily, { highRisk })`)**:
     - `Claude` / `Codex(OpenAI)` 가문 입력(`"claude"`, `"antigravity|claude-sonnet-5-5-high"`, `"codex|gpt-6.2-sol"` 등) → 기본 고위험 `antigravity / gemini-4-carbon-high` (`effort: "high"`, 폴백 `gemini-4-neon-xhigh`), 일반(`highRisk === false`) `antigravity / gemini-4-neon-high` (`effort: "high"`, 폴백 `gemini-4-hydrogen-high`, `secondaryReviewWorker: null`, `sameFamilyFallback: false`, `requiresTrackAOnFallback: true`).
     - 그 외 기본(`Gemini` 가문 입력: `"gemini"`, `"antigravity"`, `"gemini-4-*"`, `"gemini-pro-orchestrator*"`, `"Orchestrator (Neon/Carbon)"` 등) → 1순위 Antigravity 3P `claude-sonnet-5-5-high` (`effort: "high"`, `max3pModel: "claude-sonnet-5-5-high"`, `quotaBucket: "3p-weekly"`, `blockOnSubscriptionError: true`), 2순위 `secondaryReviewWorker` (`codex / gpt-6.2-sol`, `effort: "medium"`, `emergencyOnly: true`, `maxCodexModel: "gpt-6.2-sol"`), 3순위 `fallbackReviewWorker`는 작성 서브모델을 반전(고위험 `Carbon → gemini-4-neon-xhigh`, `Neon → gemini-4-carbon-high`, 일반 `Neon → gemini-4-hydrogen-high`)하며 `sameFamilyFallback: true`, `requiresTrackAOnFallback: true`, `requiresOwnerConfirmationOnFallback: true`를 반환한다(향후 로컬 `claude: enabled` 재가입 시 `model-advisor` 오버레이로 로컬 `claude-opus-5-5`/`claude-sonnet-5-5` 하위 호환 복귀).
2. **`decision-gate.mjs` (`PANEL_PROFILES` — 2인 이종 가문 블라인드 대결 · `allow3pOpus: false` 정합)**:
   - **`Panelist A` (`id: "carbon-4"`, `standardId: "neon-4"`, `아키텍처·정책 일관성·시스템 리스크`)**:
     - 고위험(금융·보안·DB·인프라) `TIER_1` · `Track A`: `antigravity / gemini-4-carbon-high` (`effort: "high"`)
     - 일반/표준(`TIER_1` 등 비고위험, `standardModel`): `antigravity / gemini-4-neon-high` (`standardEffort: "high"`)
   - **`Panelist B` (`id: "sonnet-5.5"`, `구현 타당성·보안 경계·엣지 케이스·반대 논거`)**:
     - 1순위 Antigravity 3P 상한: `antigravity / claude-sonnet-5-5-high` (`effort: "high"`, `quotaBucket: "3p-weekly"`, `allow3pOpus: false`, `max3pModel: "claude-sonnet-5-5-high"`, `blockOnSubscriptionError: true`)
     - 2순위 비상 이종 폴백(`secondaryFallback`): `codex / gpt-6.2-sol` (`effort: "medium"`, `emergencyOnly: true`, `maxCodexModel: "gpt-6.2-sol"`)
     - 3순위 동일 가문 서브모델 반전(`tertiaryFallback`): `antigravity / Gemini 4` (고위험 `gemini-4-neon-xhigh` / 일반 `gemini-4-hydrogen-high`, `sameFamilyFallback: true`, `requiresTrackAOnFallback: true`, `requiresOwnerConfirmationOnFallback: true`)
   - **`Panelist C` 폐지**: 두 패널이 불일치(`A !== B`)하면 단일 가문 편향·토큰 낭비를 막기 위해 제3 타이브레이커를 띄우지 않고 `ESCALATE_OWNER_SPLIT`로 소유자에게 즉시 회부합니다.

---

## 6. 다중 봇 모델 운영 체크리스트

### 6.1 Orca UI 열린 Home Chat 모델 셀렉터 권장값

Orca 앱에서 각 봇의 기본 Home Chat을 열어둘 때 모델 셀렉터에 맞춰 두어야 할 권장 상시 설정입니다(전원 `Antigravity`).

| 봇 Home Chat | UI 모델 셀렉터 권장값 | 추론 수준 (`Effort`) | 비고 (주의사항) |
| --- | --- | :---: | --- |
| `bot:생성봇` | `Gemini 4 Neon (XHigh)` 또는 `Gemini 4 Carbon (High)` | `XHigh` / `High` | `Orchestrator (...)` 모드 선택 금지 |
| `bot:<proj>-orchestrator` | **`Gemini 4 Neon (XHigh)`** | `XHigh` | 누적 약 15만 토큰 도달 시 새 Home Chat 전환 안내 |
| `bot:<proj>-core` | **`Gemini 4 Neon (High)`** | `High` | 대형 설계 `Neon (XHigh)`, 고위험 KIS·원장·보안 `Carbon (High)`, 초동 CI `Hydrogen (Medium)` |
| `bot:<proj>-ui` | **`Gemini 4 Neon (High)`** | `High` | 대형 다중 화면 리팩터링 시에만 `Neon (XHigh)` 일시 상향 |
| `bot:<proj>-reviewer` | **`Gemini 4 Hydrogen (High)`** | `High` | 본체는 분류·분기만 수행, 실제 감사는 일반 `Claude Sonnet 5.5` · 고위험 `Claude Opus 5.5` 워커 기동 |
| `bot:<proj>-ops` | **`Gemini 4 Hydrogen (Medium)`** | `Medium` | 주간 점검은 `Hydrogen (High)`, 선행 설계 스펙 작성 시에만 `Neon (XHigh)` / `Carbon (High)` 승격 |
| `bot:<proj>-analyst` | **`Gemini 4 Neon (High)`** | `High` | 주간 리플레이·대형 거시 이벤트 시 `Neon (XHigh)` / `Carbon (High)` |
| `bot:decision-arbiter` | **`Gemini 4 Hydrogen (High)`** | `High` | 본체 비용 최소화, 누적 약 12건 심사 시 새 Home Chat 전환 안내 |

### 6.2 쿼터 한도 도달 시 안전한 폴백 체인 (Self-Review 절대 금지 불변식)

> [!CAUTION]
> **절대 불변식 (No Self-Review Invariant)**: 어떤 쿼터 한도나 장애 상황에서도 **코드를 구현한 동일 모델 가문(`Google Gemini 4` vs `Anthropic Claude 5.5`)이 그 PR의 최종 감사를 수행해서는 안 됩니다.** 폴백 모델로 감사된 PR은 `Track A` 사전 심사 대상에 자동 포함해 이중 방어를 유지합니다.

| 장애 / 한도 상황 | 1차 안전 폴백 | 2차 안전 폴백 | 절대 금지 행위 |
| --- | --- | --- | --- |
| **`Antigravity 3P` 1순위 정상 쿼터 소진** *(PR 독립 교차 감사 · `claude=disabled` 기본)* | **2순위 (비상 이종 가문 `codex` · 고위험 포함)**: 3P `<= 0.10`·정상 쿼터 소진 확인 시 즉시 `worker-stop` → **`--agent codex --model gpt-6.2-sol --effort medium`** (`secondaryReviewWorker`, `sameFamilyFallback: false`, `emergencyOnly: true`, `maxCodexModel: "gpt-6.2-sol"`, 고비용 `gpt-6.3-astra` 금지; 단, 활성 1순위 공급자 자체 결제·인증 오류 시 임의 3P 우회 금지·원인 보고) | **3순위 (3P·Codex 모두 소진 시 동일 가문 반전)**: 작성 서브모델 반전(고위험 `Carbon → gemini-4-neon-xhigh` / `Neon → gemini-4-carbon-high`, 일반 `Neon → gemini-4-hydrogen-high`) + 판정문 **"동일 가문 폴백 감사"** 명시 및 전 경로 `requiresTrackAOnFallback: true`·`requiresOwnerConfirmationOnFallback: true` 가드 유지 | 동일 모델 자가 감사 · 3P `Opus`·Codex `gpt-6.3-astra` 우회 · 결제/인증 오류 시 임의 3P 우회 · 폴백 사실 미표기 · `Track A`/소유자 확인 가드 우회 `PASS` |
| **`Antigravity 3P` 버킷 소진** *(`decision-arbiter` `Panelist B`)* | 2순위 비상 이종 가문 `codex / gpt-6.2-sol` (`effort: "medium"`, `emergencyOnly: true`, `maxCodexModel: "gpt-6.2-sol"`) | 3P·Codex 모두 소진 시 3순위 동일 가문 서브모델 반전 `Gemini 4` (`sameFamilyFallback: true`, `requiresOwnerConfirmationOnFallback: true`) 또는 소유자 회부 | 3P `claude-opus-5-5-high` · Codex `gpt-6.3-astra` 기동 · `Gemini 4` 자가 `PASS` |
| **`Gemini` 공유 버킷 한도 압박** *(고위험 구현 · 총괄 · `Panelist A`)* | 총괄·구현: `gemini-4-neon-xhigh` → `gemini-4-neon-high` → `gemini-4-hydrogen-high` | 소유자 확인 후 3P 상한 `antigravity / claude-sonnet-5-5-high` 대체 구현 → **감사는 반드시 `Gemini 4 Carbon/Neon XHigh` 반전** | 대체 구현 직후 `Claude 5.5` 가문이 자가 리뷰하거나, `Orchestrator (...)` 이원화 모드로 코디네이터 강등 |

### 6.3 `token-audit.mjs` 기반 주간 모델 비용·코디네이터 비대화 점검 절차

매주 1회(또는 대형 마일스톤 직후) LLM 토큰을 0개 사용하는 결정론 감사기 `token-audit.mjs`로 모델 배분 효율과 컨텍스트 위생을 점검합니다.

```bash
# 1) 최근 7일 역할별 실효 토큰 및 위생 경보 1줄 요약 (0 LLM Tokens)
node ./src/token-audit.mjs --days 7 --compact

# 2) 상세 JSON 리포트 확인 (코디네이터 비대화 · 캐시율 저하 · MEMORY.md 3KB 초과 · 원장 중복 점검)
node ./src/token-audit.mjs --days 7
```

**주간 점검 4대 임계치 체크리스트**:
- [ ] **단일 역할 편중 경보**: `coordinator:<proj>-reviewer` 등 특정 코디네이터가 전체 실효 토큰의 **40% 이상**을 독점하면, 본체 모델이 `Hydrogen` 대신 고비용 모델로 열려 있거나 로컬 재빌드/중복 `handoff`가 재발했는지 즉시 점검합니다.
- [ ] **캐시 적중률 저하 점검**: 주력 구현·리뷰 워커(`worker:*-ag`, `reviewer`)의 캐시 적중률이 **85% 미만**으로 급락하면, 시스템 프롬프트 변동·무분별한 `--chat new` 남발·과도한 로그 출력을 점검합니다.
- [ ] **Home Chat 및 `MEMORY.md` 상한 확인**: 총괄 Home Chat 누적 토큰 **약 15만 토큰**, `decision-arbiter`·하위 봇 Home Chat 누적 **약 12건** 초과 여부 및 모든 봇 `MEMORY.md` **3KB 이하** 유지 여부를 확인합니다.
- [ ] **단종 모델 잔존 스캔**: `token-audit.mjs` 모델별 집계 또는 봇 설정에 `gemini-4-argon-*`, `gemini-3.8-flash-*`, `gpt-oss-120b-*` 호출 흔적이 0건인지 확인합니다.
