# Orca 다중 봇 모델 정밀 분석 및 최적 선택 가이드 (`MODEL_SELECTION_GUIDE.md`)

> **작성 기준일**: `2026-11-29`  
> **적용 범위**: `krdn/gon-orca-bots` 공용 라우터(`triage-router.mjs` · `decision-gate.mjs`), 8개 Orca 다중 봇, 8개 이벤트·스케줄 자동화 및 Home Chat 운용 표준

---

## 1. 개요 및 핵심 결론

이 문서는 `Antigravity CLI` 지원 모델 **27종(9개 패밀리)**과 이종 협업 축인 `Codex` **2종**에 대한 공식 벤치마크·쿼터 구조 분석, 그리고 실제 다중 봇 환경 **344개 세션 · 2.86억 실효 토큰** 실측 데이터를 종합해 **역할·작업·위험도별 최적 모델 선택 기준**을 정의합니다.

> [!IMPORTANT]
> **2026-11-29 기준 3대 핵심 전환 결론**
> 1. **2026-11-30 공식 단종 즉시 대응**: `Gemini 4 Argon`(`gemini-4-argon-*`, `gemini-pro-orchestrator-argon`), `Gemini 3.8 Flash`(`gemini-3.8-flash-*`), `GPT-OSS 120B`(`gpt-oss-120b-medium`)은 2026-11-30부로 공식 제거되므로 모든 봇·자동화·코드에서 신규 지정을 금지하고 `Carbon` · `Neon` · `Hydrogen` 체계로 완전 이관합니다.
> 2. **Gemini 4 모델 위계 정방향 교정 (`Carbon` → `Neon` → `Hydrogen`)**:
>    - **`Gemini 4 Carbon` (Tier S)**: 경량 모델이 아니라 **가장 무겁고 깊은 장시간 심층 추론·적대적 감사 플래그십**입니다.
>    - **`Gemini 4 Neon` (Tier A+)**: 프론티어 지능과 빠른 완수 속도를 결합한 **일상 주력 올라운더 스윗스팟**입니다(`Carbon` 대비 태스크당 비용 **32% 절감**, 내부 테스트 최저 환각률, 컨텍스트 **512K**).
>    - **`Gemini 4 Hydrogen` (Tier B)**: 구형 `Argon`(AAII 50점)을 능가하는 **초고속·고효율 에이전트 실행 모델**입니다(AAII **51-54점**, Terminal-Bench 4.1 **57.0%**).
> 3. **독립 3P 쿼터 버킷(`Claude Opus 5.5` · `Sonnet 5.5`)의 전략적 결합**: Gemini 공유 쿼터 버킷을 0% 소모하는 파트너(3P) 독립 풀을 고위험 보안 감사 및 제3 가문 교차 검증 폴백 축으로 편입해, 쿼터 한도 도달 시에도 **Self-Review 금지 불변식**을 유지합니다.

### 핵심 모델 티어 요약

| 티어 | 모델 패밀리 | 쿼터 버킷 | 핵심 강점 및 권장 포지션 |
| :---: | --- | --- | --- |
| **Tier S** | `Gemini 4 Carbon` | Gemini 공유 | 장시간 심층 추론 · 아키텍처/보안 적대적 감사 · 고위험 `Track A` 심사 |
| **Tier S (3P)** | `Claude Opus 5.5` | Claude/GPT 독립 3P | Gemini 한도 0% 소모 · 고위험 보안 감사 및 `Panelist A` 최상위 폴백 |
| **Tier A+** | `Gemini 4 Neon` | Gemini 공유 | 일상 주력 올라운더(총괄 조율 · 일반 PR 감사 · UI 구현 · 정기 분석) · `Carbon` 대비 비용 32% 절감 |
| **Tier A+ (Codex)** | `Codex GPT-6.2 Astra` | Codex 독립 | 872K 컨텍스트 · 백엔드/원장/CI 구현 · `Antigravity` 작성물 교차 감사 · `Panelist B` |
| **Tier A (3P)** | `Claude Sonnet 5.5` | Claude/GPT 독립 3P | Gemini/Codex 한도 압박 시 고속 이종 코드 리뷰 폴백 |
| **Tier B** | `Gemini 4 Hydrogen` | Gemini 공유 | 초고속 코디네이터 본체(`decision-arbiter`) · 순수 문서/경량 보완(구형 `Argon` 이상 지능) |
| **Tier B (Codex)** | `Codex GPT-6.2 Sol` | Codex 독립 | 일상 운영 점검 · 장후 결정론 동기화 · 초동 CI 트리아지 · `Astra` 한도 시 읽기 조사 폴백 |

---

## 2. 지원 모델 전체 카탈로그 및 공식 벤치마크 비교

### 2.1 현역 모델 전체 명세표 (`Antigravity` 19종 + `Codex` 2종)

`agy models` 기준 현역 19개 엔트리(6개 패밀리)와 협업 축 `Codex` 2종의 공식 스펙·벤치마크 비교표입니다.

| 패밀리 | CLI 모델 ID (`agy models` / `codex`) | 출시일 / 구분 | 주요 공식 벤치마크 및 기술 특성 | 권장 용도 |
| --- | --- | --- | --- | --- |
| **Gemini 4 Carbon** | `gemini-4-carbon-low`<br>`gemini-4-carbon-medium`<br>`gemini-4-carbon-high` | `2026-11-10`<br>Antigravity 1P | CursorBench 4.0 **#1**, Perplexity WANDR **#1** · 최상위 사고·출력 밀도(실측 스텝당 평균 2,511 tok) | 고위험 KIS·원장·보안·설계 적대적 감사, `Track A` `Panelist A`, 초대형 마이그레이션 총괄 |
| **Gemini 4 Neon** | `gemini-4-neon-low`<br>`gemini-4-neon-medium`<br>`gemini-4-neon-high`<br>`gemini-4-neon-xhigh` | `2026-11-18`<br>Antigravity 1P | 컨텍스트 **512K** · AA Coding Agent Index **#1 (58.6)**, Zapier AutomationBench **#1 (56.3%)**, AAII **#3 (61점, `xhigh`)** · `Carbon` 대비 비용 **32% 절감**, 최저 환각률 | 총괄 오케스트레이터(`xhigh`), 일반 PR 감사(`high`/`xhigh`), UI 구현·정기 브리핑(`high`), `TIER_1` 표준 패널(`xhigh`) |
| **Gemini 4 Hydrogen** | `gemini-4-hydrogen-low`<br>`gemini-4-hydrogen-medium`<br>`gemini-4-hydrogen-high`<br>`gemini-4-hydrogen-xhigh` | `2026-11-12`<br>Antigravity 1P | 전 플랜 코어 모델 · AAII **51점 (`xhigh` 54점)** · Terminal-Bench 4.1 **57.0%** (`3.8 Flash` 18.2%의 **3.1배**) | `decision-arbiter` 본체 코디네이터(`high`), 순수 문서 감사(`medium`), 단순 문구/스타일 보완(`high`) |
| **Orchestrator (2-Phase)** | `gemini-pro-orchestrator-neon`<br>`gemini-pro-orchestrator` *(Carbon)* | Antigravity 1P<br>Plan & Execute | 플래너(`Neon`/`Carbon`/`Opus 5.5`) + 실행기(`Hydrogen`/`Sonnet 5.5`) 양방향 협업 · 고정 추론 예산(`--effort` 미지원) · Terminal-Bench 4.1 단독 플래너 대비 쿼터 **24% 절감**, 속도 **19% 단축** | 정형화된 다중 파일 보일러플레이트 생성 워커에 **제한적 허용** (코디네이터 본체 사용 금지, 3.2절 참조) |
| **Claude Opus 5.5** | `claude-opus-5-5-low`<br>`claude-opus-5-5-medium`<br>`claude-opus-5-5-high` | Antigravity 3P<br>독립 파트너 풀 | Gemini 공유 쿼터 0% 차감 · 최상위 추론·아키텍처/보안 교차 검증 역량 | Gemini 쿼터 압박 시 고위험 PR 감사 및 `decision-arbiter` `Panelist A` 최상위 폴백(`high`) |
| **Claude Sonnet 5.5** | `claude-sonnet-5-5-low`<br>`claude-sonnet-5-5-medium`<br>`claude-sonnet-5-5-high` | Antigravity 3P<br>독립 파트너 풀 | Gemini 공유 쿼터 0% 차감 · 빠른 응답 속도·이종 가문 정적 코드 분석 | `Codex` 한도 도달 시 `Antigravity` 작성물 고속 이종 코드 리뷰 폴백(`high`) |
| **Codex GPT-6.2 Astra** | `gpt-6.2-astra` (`high` / `xhigh`) | Codex 독립 축 | 컨텍스트 **872K** · 높은 캐시 적중률(실측 **97.8%**)과 정밀 코드 수정·디버깅 강점 | 백엔드·원장·CI 구현(`core`), 선행 설계 스펙(`ops` 승격), `Antigravity` 작성물 정적 교차 감사, `Panelist B` |
| **Codex GPT-6.2 Sol** | `gpt-6.2-sol` (`medium` / `high`) | Codex 독립 축 | 경량·저비용 운영 자동화 및 빠른 로그 트리아지 최적화 | 일상 장전/장후 점검(`ops`, `medium`), 주간 구조 드리프트(`high`), 초동 CI 실패 감시(`medium`), `Astra` 한도 시 폴백(`high`) |

### 2.2 2026-11-30 공식 단종 모델 목록 (8종 · 신규 지정 금지)

> [!WARNING]
> 아래 8개 모델(`agy models` 기준 3개 패밀리)은 **2026-11-30 공식 단종** 예정입니다. 기존 `SOUL.md`, 자동화 설정, 라우터 스크립트, 워크플로 템플릿에서 즉시 제거하고 권장 대체 모델로 전환해야 합니다.

| 단종 패밀리 | 제거 대상 CLI 모델 ID | 기존 포지션 | 공식 대체 모델 | 전환 시 개선 효과 |
| --- | --- | --- | --- | --- |
| **Gemini 4 Argon** | `gemini-4-argon-low`<br>`gemini-4-argon-medium`<br>`gemini-4-argon-high` | 구형 중·고성능 주력 (AAII 50점) | 일상·감사: `gemini-4-neon-high` / `xhigh`<br>고위험 감사: `gemini-4-carbon-high`<br>경량 실행: `gemini-4-hydrogen-high` | `Hydrogen`(51-54점)만으로도 구형 `Argon`(50점) 지능 상회, `Neon`은 환각 최저·512K·비용 최적화 |
| **Orchestrator (Argon)** | `gemini-pro-orchestrator-argon` | 구형 2-Phase 오케스트레이터 | 코디네이터: `gemini-4-neon-xhigh` 단일 모델<br>정형 생성 워커: `gemini-pro-orchestrator-neon` | 코디네이터 강등 오류 제거 및 최신 `Neon` 플래너 성능 확보 |
| **Gemini 3.8 Flash** | `gemini-3.8-flash-low`<br>`gemini-3.8-flash-medium`<br>`gemini-3.8-flash-high` | 구형 초경량 모델 (Terminal-Bench 4.1 18.2%) | `gemini-4-hydrogen-medium` / `high` | Terminal-Bench 4.1 **57.0%** 달성(기존 대비 **3.1배** 에이전트 실행 정확도) |
| **GPT-OSS 120B** | `gpt-oss-120b-medium` | 오픈웨이트 보조 모델 | `gemini-4-hydrogen-medium` 또는 `gpt-6.2-sol` | 도구 호출 안정성 및 멀티스텝 코딩 정확도 대폭 향상 |

---

## 3. 쿼터(Quota) 버킷 아키텍처 및 `Orchestrator` 모드 심층 분석

### 3.1 3원 독립 쿼터 풀 구조

`gon-orca-bots` 생태계는 단일 프로바이더 쿼터 고갈로 전체 파이프라인이 멈추는 현상과 동일 계열 자기 검증(Self-Review)을 동시에 차단하기 위해 **3개의 물리적으로 분리된 쿼터 버킷**을 조합해 운용합니다.

```mermaid
flowchart LR
    subgraph Pool1["풀 1: Gemini Models 공유 버킷 (gemini-5h + gemini-weekly)"]
        direction TB
        C["Gemini 4 Carbon\n(고단가 · 고위험 감사/설계)"]
        N["Gemini 4 Neon\n(표준 단가 · 일상 주력 -32%)"]
        H["Gemini 4 Hydrogen\n(초저단가 · 코디네이터/경량)"]
    end

    subgraph Pool2["풀 2: Claude & GPT 독립 3P 버킷 (3p-5h + 3p-weekly)"]
        direction TB
        OP["Claude Opus 5.5\n(Gemini 한도 0% 소모 · 고위험 폴백)"]
        SN["Claude Sonnet 5.5\n(Gemini/Codex 한도 0% · 고속 이종 리뷰)"]
    end

    subgraph Pool3["풀 3: Codex 프로바이더 독립 버킷"]
        direction TB
        AS["GPT-6.2 Astra (872K)\n(백엔드 구현 · UI 교차 감사 · Panelist B)"]
        SO["GPT-6.2 Sol\n(운영 점검 · 장후 동기화 · 초동 CI)"]
    end

    Task["작업·PR·심사 요청"] -->|"일상 총괄·UI·일반 PR·정기 분석"| N
    Task -->|"고위험 KIS/원장/보안·Track A"| C
    Task -->|"패킷 중계 본체·순수 문서"| H
    Task -->|"백엔드/CI 구현·AG 작성물 감사"| AS
    Task -->|"일상 운영·초동 CI"| SO

    C -.->|"Gemini 5h/주간 압박 시\n0% 차감 전환"| OP
    AS -.->|"Codex 한도 도달 시\n이종 가문 유지"| SN
    AS -.->|"읽기 조사·경량 감사 폴백"| SO
```

1. **`Gemini Models` 공유 버킷 (`gemini-5h` 5시간 탄력 한도 + `gemini-weekly` 주간 한도)**:
   - 모든 `Gemini 4` 모델(`Carbon` · `Neon` · `Hydrogen`)은 **토큰 단가 비례 차감(Cost-proportional consumption)** 방식으로 동일 버킷을 공유합니다.
   - 따라서 고단가 `Carbon`을 일상 라우팅·패킷 중계(`decision-arbiter` 본체)나 일반 백엔드 PR 리뷰에 남발하면 주간 가동률이 급격히 소모됩니다. 반대로 본체를 `Hydrogen`으로, 일반 PR·조율을 `Neon`으로 분리하면 고위험 구간에 `Carbon` 예산을 집중 투입할 수 있습니다.
2. **`Claude and GPT models` 독립 3P 버킷 (`3p-5h` + `3p-weekly`)**:
   - `Antigravity` CLI를 통해 호출되지만 `Gemini` 버킷과 완전히 분리되어 **Gemini 쿼터를 0% 소모**합니다.
   - Gemini 주간 한도가 임박한 고부하 구간에 `Claude Opus 5.5 (High)`를 고위험 감사 및 `Panelist A`로 투입하고, `Codex` 한도 도달 시 `Claude Sonnet 5.5 (High)`를 `Antigravity` 작성 PR의 이종 리뷰어로 투입하면 품질 저하와 자기 검증 없이 연속 가동할 수 있습니다.
3. **`Codex` 프로바이더 독립 버킷 (`gpt-6.2-astra` · `gpt-6.2-sol`)**:
   - 백엔드 코어 구현(`core`), 일상 운영(`ops`), `Antigravity` 작성 PR 교차 감사를 분담해 단일 공급자 병목과 동일 모델 맹점(Blind Spot)을 원천 차단합니다.

### 3.2 `Gemini 4 단일 추론 모델` vs `Orchestrator (...)` 이원화 모드 실전 비교

`Antigravity`가 제공하는 `Orchestrator (Neon)` (`gemini-pro-orchestrator-neon`) 및 `Orchestrator (Carbon)` (`gemini-pro-orchestrator`)은 **2-Phase Plan & Execute** 구조로, 상위 플래너가 계획을 세운 뒤 `exit_plan_mode`를 거쳐 경량 실행기(`Hydrogen` / `Sonnet 5.5`)로 제어권을 넘기고, 오류 발생 시 다시 플래너로 역핸드오프(Reverse Handoff)합니다.

| 비교 항목 | 단일 추론 모델 (`Neon XHigh` / `Carbon High` / `Hydrogen High`) | `Orchestrator (...)` 이원화 모드 |
| --- | --- | --- |
| **내부 실행 구조** | 계획·도구 호출·CLI 플래그 조합·결과 판정을 동일 모델이 일관 수행 | 플래너(`Neon`/`Carbon`/`Opus 5.5`) 계획 → `exit_plan_mode` → 경량 실행기(`Hydrogen`/`Sonnet 5.5`) 위임 |
| **추론 예산 제어** | `--effort` (`low`/`medium`/`high`/`xhigh`) 세밀 제어 가능 | 고정 추론 예산 (`--effort` 미지원) |
| **벤치마크 특성** | 단독 플래너 기준 최고 일관성 및 규칙 준수율 | 정형 단독 코딩 벤치마크(Terminal-Bench 4.1)에서 쿼터 **24% 절감**, 속도 **19% 단축** |
| **다중 봇 코디네이터 실측 결과** | Hard Gate, 브랜치 보호, `orca orchestration` 플래그 정확도 안정적 | **실측 스텝의 59%가 경량 실행기 강등 구간**에서 실행되며 정교한 CLI 제약 누락 → 플래너 역핸드오프 루프 발생 → **오히려 총 토큰 증가** |
| **권장 적용 정책** | **모든 Orca 봇 코디네이터 · 감사 워커 · `decision-arbiter` 패널 기본 원칙** | 정형화된 다중 파일 보일러플레이트 생성·반복 스캐폴딩 워커에만 **제한적 허용** |

> [!TIP]
> **실전 원칙**: 총괄(`orchestrator`), 감사(`reviewer`), 위원회(`decision-arbiter`), 팩토리(`생성봇`)처럼 **Hard Gate 준수, 브랜치 보호, 정교한 `orca` CLI 플래그 제어**가 핵심인 코디네이터에는 절대 `Orchestrator (...)` 이원화 모드를 지정하지 않고, **`Gemini 4 Neon (XHigh)` · `Carbon (High)` · `Hydrogen (High)` 단일 추론 모델**을 직접 지정합니다.

---

## 4. 실전 다중 봇 워크로드 정량 실측 (344 세션 · 2.86억 실효 토큰)

실제 운영 중인 다중 봇 생태계의 최근 7일 트랜스크립트를 `token-audit.mjs`와 동일한 **실효 토큰(캐시 읽기 0.1 가중치) 공식**으로 전수 계측한 결과입니다.

$$\text{effectiveTokens} = \text{uncachedInput} + 0.1 \times \text{cachedInput} + \text{output}$$

### 4.1 최근 7일 프로바이더 및 역할별 실측 통계

| 구분 / 역할 | 프로바이더 | 세션 수 | 턴 수 | 원시 토큰 | 실효 토큰 | 캐시 적중률 | 분석 및 구조 개선 근거 |
| --- | :---: | ---: | ---: | ---: | ---: | ---: | --- |
| **Antigravity 합계** | `AG` | **193** | **6,413** | **11.85억** | **221.74M** | - | 전체 실효 토큰의 77.5% 점유 |
| **Codex 합계** | `Codex` | **151** | **3,653** | **4.15억** | **64.33M** | - | 전체 실효 토큰의 22.5% 점유 |
| **전체 합계** | `AG + Codex` | **344** | **10,066** | **16.00억** | **286.07M** | - | 주간 다중 봇 실효 소비 기준선 |
| `coordinator:gon-stock03-reviewer` | `AG` | 106 | 3,771 | - | **120.71M** | 92.4% | **AG 전체의 54.4% 차지(최대 병목)** → 위험도 3단 분기(`Neon`/`Carbon`/`Hydrogen`) 및 읽기 전용 정적 감사 도입의 직접 근거 |
| `worker:gon-stock03-ag` | `AG` | 10 | 612 | - | **20.81M** | 95.3% | UI·격리 AG 워커 구현 및 브라우저 실측 |
| `coordinator:gon-stock03-orchestrator` | `AG` | 3 | 205 | - | **13.34M** | 81.3% | 장기 Home Chat 누적 시 캐시 효율 하락 → **15만 토큰 전환 기준** 및 `Neon XHigh` 주력화 |
| `worker:gon-stock03-impl` | `Codex` | 21 | 1,045 | - | **12.28M** | **97.8%** | 세션당 평균 실효 **58.5만 토큰** — 전 역할 중 최고 토큰 효율(격리 `Astra` 구현 표준 검증) |
| `coordinator:bot-2` (`생성봇`) | `AG` | 4 | 198 | - | **8.49M** | 86.4% | 다중 봇 설계·정밀 감사 세션 |
| `worker:codex-review` | `Codex` | 9 | 393 | - | **5.81M** | **95.6%** | `Antigravity` 작성물 대상 `Astra` 이종 교차 감사 고효율 입증 |

### 4.2 로컬 트랜스크립트 모델별 런타임 동작 실측

| 모델 ID | 관측 세션 | 총 스텝 | 평균 지연 | 중위 지연 | 캐시 적중률 | 스텝당 평균 출력 | 관측 특이사항 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| `gemini-4-neon-high` | 160 | 2,937 | **4.7s** | **3.0s** | **93.6%** | 1,874 tok | 최대 컨텍스트 **512K** 관측, 에러 **0건** — 일상 주력 모델의 속도·안정성 입증 |
| `gemini-4-neon-xhigh` | 7 | 312 | **4.5s** | **3.0s** | **91.9%** | 1,724 tok | 높은 추론 예산에도 중위 3.0s 유지, 에러 **0건** — 총괄·복합 PR 스윗스팟 |
| `gemini-4-carbon-high` | 6 | 191 | 8.3s | 3.0s | 89.0% | **2,511 tok** | **최고 사고·출력 밀도**(일반 모델 대비 출력 +34%), 에러 **0건** — 고위험 적대적 감사 특화 |
| `gemini-4-hydrogen-high` | 7 | 148 | 7.6s | 6.0s | 84.8% | 1,521 tok | 관측 컨텍스트 **473K+** 처리, 에러 **0건** — 대형 컨텍스트에서도 안정적인 초저단가 실행기 |
| `gemini-4-argon-high` *(단종)* | 172 | 2,144 | 3.8s | - | 88.9% | 1,565 tok | 2026-11-30 제거 예정 — `Neon` 대비 캐시율(-4.7%p)·출력 밀도 모두 열위 확인 |

> [!NOTE]
> **실측 핵심 인사이트**: `coordinator:gon-stock03-reviewer` 단일 역할이 Antigravity 전체 실효 토큰의 **54.4% (120.71M)**를 소비하고 있었습니다. 모든 PR에 일괄 최상위 모델을 투입하거나 로컬 재빌드·E2E를 중복 실행하는 대신, **① 일반 백엔드 PR `Neon (High)`(-32% 비용) ② 고위험 보안/원장/설계 PR만 `Carbon (High)`(또는 3P `Opus 5.5`) ③ 순수 문서 PR `Hydrogen (Medium)` ④ `--worktree current` 읽기 전용 정적 감사**로 분기함으로써 품질 손실 없이 Gemini 공유 쿼터 소모를 구조적으로 절감할 수 있습니다.

---

## 5. 역할·작업별 최적 모델 선정 기준 및 매핑 매트릭스

### 5.1 작업 성격별 모델 선택 의사결정 플로우차트

```mermaid
flowchart TD
    Start["새 작업 · PR · 심사 요청 수신"] --> Q1{"역할이 패킷 중계·집계\n또는 순수 문서/단순 문구인가?"}

    Q1 -->|"예: AG 코디네이터/문서"| M_H["Gemini 4 Hydrogen\n(본체 High / 문서 Medium)"]
    Q1 -->|"예: 일상 Ops/초동 CI"| M_SOL["Codex GPT-6.2 Sol\n(일상 Medium / 주간 High)"]
    Q1 -->|"아니오"| Q2{"실제 코드 구현 주체가\n백엔드·원장·보안·CI인가?"}

    Q2 -->|"예: 백엔드/원장 구현"| M_ASTRA["Codex GPT-6.2 Astra\n(High · 872K)"]
    Q2 -->|"아니오"| Q3{"PR 독립 교차 감사 또는\n블라인드 패널 심사인가?"}

    Q3 -->|"예: AG 작성물 감사"| M_XASTRA{"Codex 한도 여유 있는가?"}
    M_XASTRA -->|"여유 있음"| M_ASTRA
    M_XASTRA -->|"한도 도달"| M_SONNET["Claude Sonnet 5.5 (High)\n또는 GPT-6.2 Sol (High)"]

    Q3 -->|"예: Codex 작성물 감사\n또는 Panelist A"| Q4{"고위험 도메인(KIS/원장/보안)\n또는 대형 설계(Track A)인가?"}
    Q4 -->|"예: 고위험/Track A"| M_CARB_CHK{"Gemini 5h/주간 쿼터 여유?"}
    M_CARB_CHK -->|"여유 있음"| M_CARBON["Gemini 4 Carbon (High)\n적대적 심층 감사"]
    M_CARB_CHK -->|"압박/한도"| M_OPUS["Claude Opus 5.5 (High)\n독립 3P 버킷 0% 차감"]
    Q4 -->|"아니오: 일반 PR/표준 TIER_1"| M_NEON_REV["Gemini 4 Neon\n(일반 High / 복합·패널 XHigh)"]

    Q3 -->|"아니오: 총괄·UI·분석·설계"| Q5{"초대형 마이그레이션 또는\n복합 장애·정밀 감사인가?"}
    Q5 -->|"예"| M_CARBON
    Q5 -->|"아니오: 총괄/대형 UI/심층 분석"| M_NEON_XH["Gemini 4 Neon (XHigh)"]
    Q5 -->|"아니오: 일반 UI/정기 브리핑"| M_NEON_H["Gemini 4 Neon (High)"]
```

### 5.2 8개 표준 봇 역할별 Before → After 매핑표

| 봇 역할 (`bot.json`) | 기본 에이전트 | Before (기존·단종 체계) | After 기본 모델 | 승격 / 경량화 / 폴백 모델 | 선정 근거 |
| --- | :---: | --- | --- | --- | --- |
| **`생성봇` (Multi-Bot Factory)** | `Antigravity` | `gemini-4-argon-high` / `Orchestrator` 혼용 | **`Gemini 4 Carbon (High)`** *(정밀 설계)*<br>**`Gemini 4 Neon (XHigh)`** *(일상 설계)* | 단순 카드 발행 `Neon (High)` · 초경량 조회 `Hydrogen (High)` | 다중 봇 토폴로지·권한 경계 설계 시 이원화 강등 오류 차단 및 최상위 설계 정합성 확보 |
| **`<proj>-orchestrator`** | `Antigravity` | `gemini-4-argon-high` / `Orchestrator (Argon)` | **`Gemini 4 Neon (XHigh)`** | 초대형 마이그레이션·복합 장애 **`Carbon (High)`** · 단순 트리아지 `Neon (High)` / `Hydrogen (High)` | 중위 3.0s 속도와 AAII 61점 지능의 최적 균형, 단일 모델 유지로 Hard Gate·CLI 플래그 정확도 보장 |
| **`<proj>-reviewer`** | `Antigravity` | 일괄 `gemini-4-argon-high` (AG 54.4% 병목) | 일반 PR **`Gemini 4 Neon (High)`** *(복합 `XHigh`)* | 고위험·설계 **`Carbon (High)`** *(쿼터 압박 시 **`Opus 5.5 High`**)* · 순수 문서 **`Hydrogen (Medium)`** · AG 작성물 **`Codex Astra (High)`** *(폴백 `Sol High` / `Sonnet 5.5 High`)* | 위험도 3단 분기 + 읽기 전용 정적 감사로 주간 AG 실효 토큰 54.4% 병목 해소 및 Self-Review 원천 차단 |
| **`decision-arbiter`** *(공용)* | `Antigravity` | 고비용 본체 + `Argon` × `Astra` 패널 | 본체 **`Gemini 4 Hydrogen (High)`** *(또는 `Neon Medium`)* | Panelist A: 고위험·`Track A` **`Carbon (High)`** *(폴백 **`Opus 5.5 High`**)* / 표준 `TIER_1` **`Neon (XHigh)`**<br>Panelist B: **`Codex Astra (High)`** *(폴백 `Sol High`)* | 본체는 패킷 정제·워커 기동·결정론 집계만 수행해 쿼터 절약, 핵심 추론 예산은 블라인드 패널에 집중 |
| **`<proj>-ui`** | `Antigravity` | `gemini-4-argon-high` / `3.8 Flash` | **`Gemini 4 Neon (High)`** | 다중 화면 대형 리팩터링 **`Neon (XHigh)`** · 단순 문구/스타일 **`Hydrogen (High)`** | Coding Agent Index #1(58.6) · 512K 컨텍스트 · 최저 환각률로 다중 컴포넌트 및 브라우저 실측 최적화 |
| **`<proj>-analyst`** | `Antigravity` | `gemini-4-argon-high` | 정기 **`Gemini 4 Neon (High)`** | 거시·공시 심층·`morning-replay` **`Neon (XHigh)`** · 복합 수리/인과 추론 **`Carbon (High)`** | 원문 직접 인용(`quote`) 환각 최소화 및 정형 08:15/15:45 자동화 비용 최적화 |
| **`<proj>-core`** | `Codex` | `gpt-6.2-astra` (`high`) | **`Codex GPT-6.2 Astra` (`high`)** | 읽기 조사 폴백 `gpt-6.2-sol (high)` · 한도 시 소유자 확인 후 고위험 `Carbon (High)` / 일반 `Neon (XHigh)` | 872K 컨텍스트·97.8% 캐시율로 세션당 실효 58.5만 토큰의 최고 백엔드·원장 구현 효율 입증 |
| **`<proj>-ops`** | `Codex` | `gpt-6.2-sol` (`medium`) | 일상 **`Codex GPT-6.2 Sol` (`medium`)** | 주간 구조 점검 **`Sol (high)`** · 선행 설계 스펙(`docs/plans/*`) **`Astra (high)`** *(폴백 `Neon XHigh` / `Carbon High`)* | 결정론 스크립트(`post-close-sync.mjs`) 실행·문서 현행화 저비용 유지, 설계 스펙만 정밀 모델 승격 |

### 5.3 8개 자동화(이벤트 3종 · 스케줄 5종) 최적 런치 모델 및 `precheck` 조합표

| 자동화 이름 | 트리거 (이벤트 / KST 스케줄) | 대상 봇 | 런치 에이전트 · 모델 (`effort`) | `precheck` 사전 검사 (0-토큰 스킵) | 설계 의도 |
| --- | --- | --- | --- | --- | --- |
| **PR 오픈 감지** | Event: `github.pr_opened` (owner) | `reviewer` | `antigravity` · **`gemini-4-neon-high`** | 없음 *(단일 최초 감사 트리거)* | 일반 PR 즉시 직접 감사, 고위험/AG 작성 PR은 본체가 `Carbon`/`Opus 5.5` 또는 `Astra` 워커로 분기 |
| **보안 경보 감시** | Event: `github.security_alert` | `reviewer` | `antigravity` · **`gemini-4-neon-high`** | 없음 *(기존 Item 중복 시 `NO_REPLY`)* | 경보 1차 분류 후 고위험 코드·시크릿 취약점 패치는 `Carbon (High)` / `Opus 5.5 (High)` 감사 대상으로 표기 |
| **CI 실패 감시** | Event: `github.ci_failed` | `core` | `codex` · **`gpt-6.2-sol` (`medium`)** | 없음 *(`watch-pr` 중복 위임 방지)* | 초동 로그 판별·인프라 플래키 분류를 초저비용으로 처리하고 실코드 결함 시에만 `Astra` 구현 위임 |
| **주간 구조·산출물 점검** | Schedule: 매주 월 `08:00` | `ops` | `codex` · **`gpt-6.2-sol` (`high`)** | `automation-precheck.mjs --mode weekly-ops-drift` *(15s)* | 최근 7일 병합 커밋이 0건이면 LLM 기동 없이 0토큰 스킵, 변경 시 `high` 추론으로 드리프트 점검 |
| **평일 장전 시장·공시 브리핑** | Schedule: 평일 `08:15` | `analyst` | `antigravity` · **`gemini-4-neon-high`** | `automation-precheck.mjs --mode krx-trading-day` *(15s)* | KRX 휴장일 0토큰 스킵, 최저 환각률 `Neon (High)`로 공식 피드 원문 인용 브리핑 생성 |
| **평일 장전 점검** | Schedule: 평일 `08:30` | `ops` | `codex` · **`gpt-6.2-sol` (`medium`)** | `automation-precheck.mjs --mode krx-trading-day` *(15s)* | KRX 휴장일 스킵, `STATE.md`·미커밋·CI·포트 읽기 전용 10줄 요약 |
| **평일 장후 시세 동기화** | Schedule: 평일 `15:40` | `ops` | `codex` · **`gpt-6.2-sol` (`medium`)** | `automation-precheck.mjs --mode krx-trading-day` *(60s)* | `post-close-sync.mjs` 결정론 단일 스크립트 실행으로 다중 도구 턴 제거(단발 미기동 비에스컬레이션) |
| **평일 장후 마감·성과 평가** | Schedule: 평일 `15:45` | `analyst` | `antigravity` · **`gemini-4-neon-high`** | `automation-precheck.mjs --mode krx-trading-day` *(15s)* | KRX 휴장일 스킵, 당일 마감 요약·보유 유지 대비 순기여 평가 자동화 |

### 5.4 `triage-router.mjs` · `decision-gate.mjs` 코드 레벨 라우팅 규칙 요약

모델 선택은 프롬프트 기억에만 의존하지 않고 `src/triage-router.mjs`와 `src/decision-gate.mjs` 코드 진리표로 결정론적 강제됩니다.

1. **`triage-router.mjs` (`decideRoute` & `resolveCrossReviewer`)**:
   - **인프라·플래키 CI 실패** (`bug_ci_debug` & `ci_is_infra >= 0.70`, 비핵심/비설계): `primaryWorker = codex / gpt-6.2-sol (medium)`, `reviewWorker = null`.
   - **핵심 고위험 경계** (`criticalDomainKey` — KIS·원장·인증·보안·Docker/DB):
     - 설계 단계(`planning_design`): `primaryWorker = antigravity / gemini-4-carbon-high` ↔ `reviewWorker = codex / gpt-6.2-astra (high)`
     - 구현·디버깅 단계: `primaryWorker = codex / gpt-6.2-astra (high)` ↔ `reviewWorker = antigravity / gemini-4-carbon-high`
   - **UI/UX 프론트엔드** (`ui_ux_frontend`): `primaryWorker = antigravity / gemini-4-neon-high` ↔ `reviewWorker = codex / gpt-6.2-astra (high)` (`useOrcaBrowser: true`).
   - **일반 백엔드 vs 대형 설계 감사 분기** (`backend_general` 또는 `argonDesignAudit === true`):
     - `primaryWorker = codex / gpt-6.2-astra (high)` 고정.
     - **`argonDesignAudit === false` (일반 백엔드·테스트)**: `reviewWorker = antigravity / gemini-4-neon-high` (**`Carbon` 대비 32% 비용 절감**).
     - **`argonDesignAudit === true` (스키마·매매계약·설계 감사 승격)**: `reviewWorker = antigravity / gemini-4-carbon-high`.
   - **저위험 문서·유지보수** (`docs_chore`, 설계 감사 없음): `primaryWorker = codex / gpt-6.2-sol (medium)`, `reviewWorker = null`.
   - **이종 교차 리뷰어 헬퍼 (`resolveCrossReviewer(actualPrimaryAgent, { highRisk })`)**:
     - `actualPrimaryAgent === "antigravity"` → `codex / gpt-6.2-astra (high)` (폴백 `gpt-6.2-sol`, Codex 한도 시 3P `claude-sonnet-5-5-high` 가능).
     - 그 외(`codex` 등) → 기본 안전값(`highRisk !== false`) `antigravity / gemini-4-carbon-high`, 일반 작업(`highRisk === false`) `gemini-4-neon-high` (폴백 `claude-opus-5-5-high`).
2. **`decision-gate.mjs` (`PANEL_PROFILES` — 2인 이종 블라인드 대결)**:
   - **`Panelist A` (`id: "carbon-4"`, 아키텍처·정책·리스크 렌즈)**:
     - 고위험 `TIER_1` · `Track A` 기본: `antigravity / gemini-4-carbon-high` (`effort: "high"`)
     - 일반 `TIER_1` 표준 설계 (`standardModel`): `antigravity / gemini-4-neon-xhigh`
     - Gemini 쿼터 압박 폴백 (`fallbackModel`): `antigravity / claude-opus-5-5-high` (독립 3P 버킷)
   - **`Panelist B` (`id: "astra-6.2"`, 구현 타당성·유지보수성 렌즈)**:
     - 기본: `codex / gpt-6.2-astra` (`effort: "high"`)
     - 문서/경량 또는 한도 폴백 (`fallbackModel`): `codex / gpt-6.2-sol` (`effort: "high"`)
   - **`Panelist C` 폐지**: 두 패널이 불일치(`A !== B`)하면 단일 계열 편향·토큰 낭비를 막기 위해 제3 타이브레이커를 띄우지 않고 `ESCALATE_OWNER_SPLIT`로 소유자에게 즉시 회부합니다.

---

## 6. 다중 봇 모델 운영 체크리스트

### 6.1 Orca UI 열린 Home Chat 모델 셀렉터 권장값

Orca 앱에서 각 봇의 기본 Home Chat을 열어둘 때 모델 셀렉터에 맞춰 두어야 할 권장 상시 설정입니다.

| 봇 Home Chat | UI 모델 셀렉터 권장값 | 추론 수준 (`Effort`) | 비고 (주의사항) |
| --- | --- | :---: | --- |
| `bot:생성봇` | `Gemini 4 Neon (XHigh)` 또는 `Gemini 4 Carbon (High)` | `XHigh` / `High` | `Orchestrator (...)` 모드 선택 금지 |
| `bot:<proj>-orchestrator` | **`Gemini 4 Neon (XHigh)`** | `XHigh` | 누적 약 15만 토큰 도달 시 새 Home Chat 전환 안내 |
| `bot:<proj>-reviewer` | **`Gemini 4 Neon (High)`** | `High` | 고위험 PR은 `Carbon (High)`/`Opus 5.5` 워커, AG 작성 PR은 `Astra` 워커 분기 |
| `bot:decision-arbiter` | **`Gemini 4 Hydrogen (High)`** | `High` | 본체 비용 최소화, 누적 약 12건 심사 시 새 Home Chat 전환 안내 |
| `bot:<proj>-ui` | **`Gemini 4 Neon (High)`** | `High` | 대형 다중 화면 리팩터링 시에만 `Neon (XHigh)` 일시 상향 |
| `bot:<proj>-analyst` | **`Gemini 4 Neon (High)`** | `High` | 주간 리플레이·대형 거시 이벤트 시 `Neon (XHigh)` / `Carbon (High)` |
| `bot:<proj>-core` | **`GPT-6.2 Astra`** | `High` | `~/.codex/config.toml` 기본값이 `sol`이어도 구현 시 `--model gpt-6.2-astra --effort high` 명시 |
| `bot:<proj>-ops` | **`GPT-6.2 Sol`** | `Medium` | 주간 점검은 `High`, 선행 설계 스펙 작성 시에만 `Astra (High)` 승격 |

### 6.2 쿼터 한도 도달 시 안전한 폴백 체인 (Self-Review 절대 금지 불변식)

> [!CAUTION]
> **절대 불변식 (No Self-Review Invariant)**: 어떤 쿼터 한도나 장애 상황에서도 **코드를 구현한 동일 모델 계열이 그 PR의 최종 감사를 수행해서는 안 됩니다.** 폴백 모델로 감사된 PR은 `Track A` 사전 심사 대상에 자동 포함해 이중 방어를 유지합니다.

| 장애 / 한도 상황 | 1차 안전 폴백 | 2차 안전 폴백 | 절대 금지 행위 |
| --- | --- | --- | --- |
| **Gemini `5h` / `weekly` 한도 압박** *(고위험 PR 감사 · `Panelist A`)* | `antigravity / claude-opus-5-5-high` *(독립 3P 버킷, Gemini 0% 차감)* | 일반 백엔드 PR에 한해 `claude-sonnet-5-5-high` | `Codex` 작성 PR을 `Codex`로 자가 감사하는 행위 |
| **Gemini 한도 압박** *(총괄 · UI 구현)* | 총괄·UI: `gemini-4-neon-high` → `gemini-4-hydrogen-high` | 소유자 확인 후 `claude-sonnet-5-5-high` 전환 | `Orchestrator (...)` 이원화 모드로 코디네이터 강등 |
| **`Codex Astra` 한도 도달** *(읽기 조사 · `AG` 작성 PR 감사)* | `codex / gpt-6.2-sol (high)` | `antigravity / claude-sonnet-5-5-high` *(제3 가문 3P 버킷 — Gemini 작성물과 이종 유지)* | `Gemini` 작성 UI PR을 `Gemini` 모델로 직접 `PASS` 판정하는 행위 |
| **`Codex Astra` 한도 도달** *(고위험 KIS·원장·보안 구현)* | 한도 해제 대기 또는 소유자 확인 후 `antigravity / gemini-4-carbon-high` 대체 구현 | 대체 구현된 PR의 감사는 반드시 `codex / gpt-6.2-sol (high)` 또는 `claude-opus-5-5-high` 이종 교차 | 대체 구현 직후 `Antigravity` 계열이 자가 리뷰하는 행위 |

### 6.3 `token-audit.mjs` 기반 주간 모델 비용·코디네이터 비대화 점검 절차

매주 1회(또는 대형 마일스톤 직후) LLM 토큰을 0개 사용하는 결정론 감사기 `token-audit.mjs`로 모델 배분 효율과 컨텍스트 위생을 점검합니다.

```bash
# 1) 최근 7일 프로바이더·역할별 실효 토큰 및 위생 경보 1줄 요약 (0 LLM Tokens)
node ./src/token-audit.mjs --days 7 --compact

# 2) 상세 JSON 리포트 확인 (코디네이터 비대화 · 캐시율 저하 · MEMORY.md 3KB 초과 · 원장 중복 점검)
node ./src/token-audit.mjs --days 7
```

**주간 점검 4대 임계치 체크리스트**:
- [ ] **단일 역할 편중 경보**: `coordinator:<proj>-reviewer` 등 특정 코디네이터가 프로바이더 전체 실효 토큰의 **40% 이상**을 독점하면, 일반 PR에 `Carbon`이 오배정되었거나 로컬 재빌드/중복 `handoff`가 재발했는지 즉시 점검합니다.
- [ ] **캐시 적중률 저하 점검**: 주력 구현·리뷰 워커(`worker:*-impl`, `worker:codex-review`, `reviewer`)의 캐시 적중률이 **85% 미만**으로 급락하면, 시스템 프롬프트 변동·무분별한 `--chat new` 남발·과도한 로그 출력을 점검합니다.
- [ ] **Home Chat 및 `MEMORY.md` 상한 확인**: 총괄 Home Chat 누적 토큰 **약 15만 토큰**, `decision-arbiter`·하위 봇 Home Chat 누적 **약 12건** 초과 여부 및 모든 봇 `MEMORY.md` **3KB 이하** 유지 여부를 확인합니다.
- [ ] **단종 모델 잔존 스캔**: `token-audit.mjs` 모델별 집계 또는 봇 설정에 `gemini-4-argon-*`, `gemini-3.8-flash-*`, `gpt-oss-120b-*` 호출 흔적이 0건인지 확인합니다.
