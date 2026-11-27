# 아키텍처 및 핵심 설계 명세 (`ARCHITECTURE.md`)

이 문서는 **`gon-orca-bots`**가 지향하는 자율 에이전트 운영 철학 4대 축(**Human on the Loop · Human Attention · Evaluation · Hill Climbing**)과, 이를 코드 수준에서 강제하는 결정론적 진리표·수식·안전 불변식을 상세히 기술합니다.

---

## 1. 4대 핵심 운영 철학 (Design Philosophy)

| 핵심 축 | 기존 방식의 한계 | `gon-orca-bots`의 엔지니어링 해법 |
| --- | --- | --- |
| **1. Human on the Loop**<br>*(루프 위의 인간)* | **Human-in-the-Loop(HITL)**: 사소한 문서·테스트 변경까지 매번 인간 승인을 기다려 작업이 멈추거나, 반대로 무제약 자율 실행 시 에이전트가 스펙을 벗어나 '산으로 가는' 드리프트 발생 | **Bounded Autonomy(경계 내 자율성)**: `Goal`(수용 기준) · `Automation`(이벤트/스케줄 트리거) · `Action`(`TIER_0` 자율 실행 한도) · `Governance`(코드 진리표 Hard Gate & 3중 물리 울타리)로 24시간 안전 가동 |
| **2. Human Attention**<br>*(인간의 주의력 최적화)* | 에이전트는 무한히 확장 가능하지만 **인간의 검토 시간은 가장 희소한 병목**임. 중간 인사 메일·루틴 승인 알림이 쌓이면 정작 중요한 의사결정 품질이 저하됨 | **95% 무개입 다이제스트 + 5% Taste 집중**: 객관적 기술 정답이 있는 95%는 자율 처리 후 3줄 요약으로 묶고, 인간은 **5%의 Taste(안목·매력도·정책 방향성·Hard Gate)**에만 개입 |
| **3. Evaluation**<br>*(정량적 평가 체계)* | `PASS` / `FAIL` 이진 테스트만으로는 변경이 어제보다 나아졌는지 기울기(Gradient)를 알 수 없으며, 문체·UX·설계 품격 같은 인간의 암묵지가 프롬프트에만 머묾 | **Product-level Loss Function**: `Hard Gate(0/1)` 승수 위에 결정론 정량 지표와 **TypeSafe Jev 보정 확률(`noul` 0.0~1.0)**을 결합해 `0.00 ~ 100.00` 연속 스칼라 점수 산출 |
| **4. Hill Climbing**<br>*(재귀적 자가 개선 RSI)* | 1회성 생성 후 사람이 직접 시행착오를 반복하며 프롬프트·파라미터를 수동 튜닝함. 에이전트 자율 튜닝 시 테스트 삭제·과적합(Goodhart's Law) 위험 존재 | **Keep-or-Revert + 4중 방어**: 격리 자식 브랜치에서 단일 가설 수정 후 평가기 `SHA-256` 해시·허용 경로·`Train/Holdout` 동반 통과 시에만 `Keep`, 아니면 즉시 `git reset --hard` `Revert` |

---

## 2. 전체 시스템 계층 및 상호작용 구조

시스템은 **① 전 프로젝트 공용 계층(100% 공유)**과 **② 프로젝트별 인스턴스 계층(프로파일 기반 스캐폴딩)**의 2계층으로 분리됩니다.

```mermaid
flowchart TB
    Owner["👤 소유자 (Human on the Loop)\n5% Taste 결정 · Tier 2 Hard Gate 최종 승인"]

    subgraph Global["🌐 계층 1: 전 프로젝트 공용 인프라 (재생성 불필요 · 100% 공유)"]
        Factory["bot:생성봇\n(다중 봇 토폴로지 설계 · 생성 카드 발행)"]
        Arbiter["bot:decision-arbiter\n(Stage 1 Jev → Stage 2 Argon+Astra 블라인드 → Stage 3 합의)"]
        TasteDB[("taste-ledger.jsonl\n(소유자 선택·기각 사유 → Jev 루브릭 변환)")]
    end

    subgraph Project["📦 계층 2: 프로젝트별 역할 분담 봇 세트 (3봇 ~ 6봇)"]
        Orch["<proj>-orchestrator\n(Gemini 4 Argon High 단일 추론 · 총괄 조율)"]
        Core["<proj>-core\n(Codex GPT-6.2 Astra · 백엔드/보안/CI)"]
        UI["<proj>-ui\n(Gemini 4 Neon High · 화면/접근성/E2E)"]
        Rev["<proj>-reviewer\n(작성 계열 반전 독립 감사 · Self-Review 차단)"]
        Ops["<proj>-ops\n(Codex GPT-6.2 Sol · 드리프트 점검/문서)"]
    end

    subgraph Engine["⚙️ 계층 3: 결정론적 코어 스크립트 엔진 (src/)"]
        TR["triage-router.mjs\n(--profile / --config)"]
        PRE["automation-precheck.mjs\n(Fail-Open 무변경/휴장일 스킵)"]
        EH["eval-harness.mjs\n(0~100 Loss Function + SHA-256 잠금)"]
        RSI["rsi-climber.mjs\n(Keep-or-Revert 등반 러너)"]
    end

    Owner <-->|"Needs you 원클릭 승인 / 3줄 다이제스트"| Orch
    Owner -->|"기각·선호 피드백"| TasteDB
    TasteDB -->|"암묵지 noul 문항 주입"| EH
    Factory -->|"프로파일 & 봇 스캐폴딩"| Project
    Orch -->|"트리아지 호출"| TR
    Orch <-->|"정책·고위험 PR Track A 심사"| Arbiter
    Orch -->|"격리 worktree 위임"| Core & UI & Ops
    Core & UI -->|"PR 오픈 이벤트 단일 트리거"| Rev
    Rev -->|"감사 판정 (--item <n>)"| Orch
    Core & UI -->|"야간 자율 개선"| RSI
    RSI -->|"채점 요청"| EH
```

---

## 3. 판단(System One)과 결정(코드 진리표)의 분리 원칙

일반적인 에이전트 프레임워크는 LLM에게 *"이 작업을 누구에게 맡길지, 위험한지 판단해서 바로 실행해"*라고 프롬프트로 지시합니다. 이 방식은 프롬프트 해석 흔들림이나 컨텍스트 오염 시 치명적인 권한 오남용을 일으킵니다.

`gon-orca-bots`는 **판단(Judgment)**과 **결정(Decision)**을 물리적으로 분리합니다:

1. **판단기 (`TypeSafe Jev` — System One)**:
   - 입력 텍스트·상태(시크릿 필드 자동 제거)를 읽고 사전에 타입이 고정된 원자 질문들에 대해 **`choice`(분류)** 또는 **`noul`(`0.00 ~ 1.00` 보정 확률)**만 반환합니다.
   - 어떠한 쉘 명령도 실행하지 않으며 파일도 수정하지 않습니다.
2. **결정기 (순수 JavaScript 진리표 — `decideRoute`, `decideGate`, `evaluatePanel`, `decideKeepOrRevert`)**:
   - Jev가 반환한 숫자와 선택지를 `if/else` 결정론적 진리표에 통과시켜 **항상 100% 재현 가능한 동일한 라우팅·잠금 결정**을 내립니다.
   - **확률 경계 규약**: `YES >= 0.70`, `NO <= 0.30`, 그리고 **`0.30 < p < 0.70` 애매 구간은 보수적으로 인간 확인(`ASK_USER_CLARIFICATION` 또는 `TIER_2` 상향)으로 처리**합니다.

### 3.1 트리아지 라우터 (`triage-router.mjs`) 진리표

| 우선순위 | 조건 | 반환 `action` | 실행 에이전트 (`primaryWorker`) | 감사 에이전트 (`reviewWorker`) | 비고 |
| :---: | --- | --- | --- | --- | --- |
| **0** | `pr_opened` / `pr_pushed` + `files` 존재 | *(경로 결정론 단락)* | 파일 경로 정규식(`pathRules`)으로 도메인 즉시 확정 | 반대 계열 자동 배정 | **Jev 호출 생략 (0ms, 토큰 0)** |
| **1** | `touches_hard_gate >= 0.70` | `BLOCK_REQUIRE_USER_APPROVAL` | `null` (기동 차단) | `null` | 소유자 사전 승인 필수 |
| **2** | `0.30 < touches_hard_gate < 0.70` | `ASK_USER_CLARIFICATION` | `null` (기동 보류) | `null` | 경계 구간 안전 확인 |
| **3** | `bug_ci_debug` & `ci_is_infra >= 0.70` & 비핵심 도메인 | `INSPECT_AND_RERUN_CI` | `codex / gpt-6.2-sol (medium)` | `null` | 코드 수정 워커 생성 방지 |
| **4** | 핵심 고위험 도메인 (`criticalDomainKey`) + 설계 단계 | `DISPATCH_ISOLATED_WORKER` | `antigravity / gemini-4-argon-high` | `codex / gpt-6.2-astra` | 독점 리소스 잠금 활성화 |
| **5** | 핵심 고위험 도메인 (`criticalDomainKey`) + 구현/디버깅 | `DISPATCH_ISOLATED_WORKER` | `codex / gpt-6.2-astra (high)` | `antigravity / gemini-4-argon-high` | 독점 리소스 잠금 활성화 |
| **6** | `ui_ux_frontend` 도메인 | `DISPATCH_ISOLATED_WORKER` | `antigravity / gemini-4-neon-high` | `codex / gpt-6.2-astra` | `useOrcaBrowser: true` |
| **7** | `backend_general` 또는 `needs_argon_design_audit >= 0.70` | `DISPATCH_ISOLATED_WORKER` | `codex / gpt-6.2-astra (high)` | `antigravity / gemini-4-argon-high` | 설계 감사 승격 포함 |
| **8** | 순수 문서·일상 유지보수 (`docs_chore`) | `DISPATCH_LIGHTWEIGHT` | `codex / gpt-6.2-sol (medium)` | `null` | 경량 처리 (`ops` 봇 배정) |
| **예외** | Jev 타임아웃(35s)·파싱 오류·잘못된 프로파일 | `ERROR_FALLBACK_MANUAL` | `null` (Fail-Closed) | `null` | 수동 판단 전환 |

> **위험도 바닥값 강제 (Floor Clamp)**: 자연어 설명이 *"문서 오타 수정"*처럼 보이더라도 실제 변경 파일 목록(`files`)에 `Dockerfile`, `.github/workflows/ci.yml`, `package.json`, `.env` 등이 포함되어 있으면 코드가 Jev의 판단을 덮어써 강제로 상위 위험 도메인(`backend_general` 또는 `criticalDomainKey`)으로 격상합니다.

---

## 4. `Antigravity + Codex` 2원 교차검증 및 의사결정 위원회 (`decision-arbiter`)

단일 모델 계열이 코드를 짜고 같은 계열 모델이 리뷰하면 동일한 맹점(Blind Spot)을 공유하는 **자기 검증 오류(Self-Review Bias)**가 발생합니다. 이를 막기 위해 전 생태계를 **Google `Antigravity`(Gemini 4 계열)**와 **OpenAI `Codex`(GPT-6.2 계열)**의 이종 대칭 구조로 운용합니다.

### 4.1 3단계 의사결정 파이프라인 (`Phase 2 — Bounded HOTL: tier0_auto`)

1. **Stage 1 (`decision-gate.mjs`)**:
   - **보안 입력 차단**: `secret`, `token`, `password`, `api_key`, `cano`, `account_no`, `order_no` 키가 패킷 어디에든 존재하면 Jev 호출 전에 즉시 `ERROR_FALLBACK_MANUAL`(`TIER_2`)로 차단합니다.
   - **`Track A` 결정론 우회**: 고위험 PR 병합 사전 심사(`advisoryOnly: true`)는 Jev 네트워크 장애가 단일 실패점이 되지 않도록 외부 호출 없이 0ms 만에 `RUN_ADVISORY_PANEL_LOCKED`(`TIER_2` 영구 잠금 + 2인 블라인드 패널 소집)를 반환합니다.
   - **일반 안건 분기**:
     - `touches_hard_gate >= 0.30` → `LOCK_OWNER_APPROVAL_ONLY` (`TIER_2`)
     - `missing_blocking_fact >= 0.70` → `NEED_FACT_CHECK` (추측 결정 금지, 선행 사실 조사 지시)
     - 가역적(`>= 0.70`) & 저위험(`low_risk_chore`) & 정책 선호 아님(`< 0.30`) & 패널 불필요(`< 0.30`) → `FAST_PATH_SINGLE` (`TIER_0`)
     - 그 외 → `RUN_BLIND_PANEL` (`TIER_0` 또는 `TIER_1`)
2. **Stage 2 (블라인드 2인 독립 패널)**:
   - **Panelist A**: `antigravity / gemini-4-argon-high` (아키텍처·정책 일관성·보안 리스크 렌즈)
   - **Panelist B**: `codex / gpt-6.2-astra` (구현 타당성·유지보수성·엣지 케이스 렌즈, 쿼터 한도 시 `gpt-6.2-sol`)
   - 두 워커는 서로의 의견을 볼 수 없으며 동일한 고정 선택지 키(`opt1`, `opt2`)에 대해 근거·필수 조건(`must_have_conditions`)·가장 강한 반대 논거(`strongest_counterargument`)·근거 공백(`evidence_gaps`)을 제출합니다.
3. **Stage 3 (`arbiter-eval.mjs`)**:
   - **보수적 등급 상향**: $\text{effectiveTier} = \max(\text{Stage1 Tier}, \text{Panel A Tier}, \text{Panel B Tier})$
   - **`TIER_2` 영구 잠금**: 만장일치 여부와 무관하게 무조건 `LOCK_OWNER_APPROVAL_ONLY` (`autoApproved: false`).
   - **`TIER_0` 자율 확정 (`mode: "tier0_auto"`)**: `A.choice === B.choice` 만장일치이고 `effectiveTier === "TIER_0"`이며 `evidenceGaps.length === 0`일 때만 `AUTO_APPROVE_TIER_0` (`autoApproved: true`)로 즉시 통과합니다.
   - **불일치 즉시 회부 (`Panelist C` 폐지)**: `A.choice !== B.choice`이면 제3 모델 다수결로 소수 의견을 덮지 않고, 양측 반대 논거를 모두 보존해 `ESCALATE_OWNER_SPLIT`으로 소유자에게 회부합니다.

---

## 5. 하이브리드 정량 평가 수식 (`eval-harness.mjs`)

연속적인 언덕 오르기(Hill Climbing)가 가능하도록 모든 평가 대상을 **`0.00 ~ 100.00` 스칼라 점수**로 치환합니다.

### 5.1 통합 점수 계산식

$$\text{TotalScore} = \mathbb{I}_{\text{frozen}} \cdot \mathbb{I}_{\text{hardGates}} \cdot \operatorname{clamp}_{[0, 100]}\!\Big( 100 \cdot \big( W_D \cdot \bar{S}_{\text{det}} + W_T \cdot \bar{S}_{\text{taste}} \big) - P_{\text{loc}} \Big)$$

1. **보호 파일 무결성 지시함수 ($\mathbb{I}_{\text{frozen}} \in \{0, 1\}$)**:
   - 평가 시작 전 기록한 보호 파일들(평가 스크립트, 테스트 스위트, Holdout 정답지)의 `SHA-256` 해시와 하나라도 다르면 즉시 `0점` (`TAMPERED_FROZEN_FILES`) 처리합니다.
2. **이진 Hard Gate 지시함수 ($\mathbb{I}_{\text{hardGates}} \in \{0, 1\}$)**:
   - 타입 검사, 단위 테스트 통과, 시크릿 미노출, 최대 낙폭 한도 등 필수 불변식 중 하나라도 실패하면 즉시 `0점` 처리합니다.
3. **결정론적 지표 가중 평균 ($\bar{S}_{\text{det}} \in [0, 1]$)**:
   - **상향 지표 (`higher_is_better`)**: $s(x) = \operatorname{clamp}_{[0,1]}\!\left(\frac{x - \text{floor}}{\text{target} - \text{floor}}\right)$
   - **하향 지표 (`lower_is_better`)**: $s(x) = \operatorname{clamp}_{[0,1]}\!\left(\frac{\text{ceiling} - x}{\text{ceiling} - \text{target}}\right)$
4. **암묵지 Jev 확률 가중 평균 ($\bar{S}_{\text{taste}} \in [0, 1]$)**:
   - `taste-ledger.mjs`에서 추출된 소유자 안목 기준들에 대한 TypeSafe Jev `noul` 보정 확률들의 가중 평균입니다.
   - 기본 카테고리 비중은 $W_D = 0.75, W_T = 0.25$이며, 한쪽 카테고리가 비어 있으면 존재하는 카테고리가 자동으로 `1.0` 비중을 갖습니다.
5. **복잡도 페널티 ($P_{\text{loc}}$ — Occam's Razor)**:
   - $P_{\text{loc}} = \min\!\big(P_{\max},\; \max(0, \Delta\text{LOC} - L_{\text{free}}) \times \lambda\big)$
   - 기본값: $L_{\text{free}} = 30\text{줄}$, $\lambda = 0.02\text{점/줄}$, $P_{\max} = 10\text{점}$. 즉, 미세한 점수 상승을 위해 수백 줄의 비대한 코드를 덧붙이는 행위를 억제합니다.

---

## 6. RSI Hill Climbing (`rsi-climber.mjs`) & Goodhart's Law 4중 방어

```mermaid
sequenceDiagram
    participant C as rsi-climber.mjs
    participant G as Git Child Worktree
    participant F as Scope & SHA-256 Guard
    participant E as eval-harness.mjs (Train / Holdout)

    C->>G: 1. 브랜치 안전 확인 (main/master 실행 즉시 차단)
    C->>E: 2. 초기 기준선 측정 (S_train0, S_holdout0) 및 SHA-256 매니페스트 고정
    loop 예산 범위 내 반복 (maxIterations / maxWallTimeMs / maxConsecutiveReverts)
        C->>G: 3. 최약점(lowestComponents) 기반 단일 가설 변경 적용
        C->>F: 4. 보호 파일 SHA-256 대조 & 허용 경로(Scope Fence) 검사
        alt 해시 변조 또는 금지 경로 접촉
            F-->>C: 위반 감지 (TAMPERED_FROZEN_FILES / OUT_OF_SCOPE_EDIT)
            C->>G: git reset --hard <safeSha> && git clean -fd (즉시 Revert)
        else 가드레일 통과
            C->>E: 5. Train 점수 측정 (S_train)
            alt Hard Gate 실패 또는 S_train < S_train_best + minImprovement
                C->>G: git reset --hard <safeSha> && git clean -fd (Revert)
            else Train 유의미 개선 달성
                C->>E: 6. 미사용 Holdout 점수 측정 (S_holdout)
                alt S_holdout < S_holdout_best - tolerance (과적합 감지!)
                    C->>G: git reset --hard <safeSha> && git clean -fd (HOLDOUT_REGRESSION Revert)
                else Train 개선 & Holdout 무퇴보 검증 완료
                    C->>G: git add -A && git commit (KEEP · 새 safeSha 승격!)
                end
            end
        end
    end
    C-->>C: 7. formatAttentionDigest()로 인간 보고용 3줄 성적표 생성
```

### 4중 방어 요약
1. **물리적 브랜치 잠금**: `main` / `master` 브랜치에서는 `createGitWorkspaceAdapter`가 실행 자체를 거부합니다.
2. **Scope Fence (`verifyScopeFence`)**: 화이트리스트(`allowedPatterns`) 밖 파일이나 금지 목록(`tests/`, `.env`, `eval-harness.mjs`, `STATE.md` 등) 수정 시 평가조차 돌리지 않고 즉시 롤백합니다.
3. **Frozen Eval Hash (`verifyFrozenManifest`)**: 에이전트가 점수를 올리기 위해 테스트나 정답지 JSON을 건드리면 `SHA-256` 불일치로 0점 실격 및 원상복구됩니다.
4. **Train / Holdout 이원 검증**: 학습 데이터셋에만 맞춘 과적합(Overfitting) 규칙은 미사용 Holdout 검증 단계에서 `HOLDOUT_REGRESSION`으로 걸러집니다.

---

## 7. 컨텍스트 위생 및 토큰 최적화 규약

다중 봇 운용 시 가장 흔한 비용 병목인 중계 토큰 누적을 막기 위해 4가지 통신 규약을 표준화했습니다:

1. **PR 감사 단일 트리거**: 구현 봇(`core`·`ui`)이 초안 PR을 열 때 수동으로 리뷰 봇에 메시지를 보내지 않고, GitHub `pr_opened` 이벤트 자동화 단 하나만 감사를 기동합니다(`PR 번호 + head SHA` 중복 검사로 이중 감사 0건 보장).
2. **혼합 세션 프로토콜**: 진행 중인 다른 안건이 없는 순차 단일 작업은 하위 봇의 `Home Chat`을 재사용하고, **동일 봇에 2건 이상 병렬 위임할 때와 `decision-arbiter` 블라인드 심사일 때만 `--chat new` 격리 세션**을 엽니다.
3. **복귀 주소 `--item <n>` 일원화**: 총괄 봇이 `new-chat`으로 문맥을 교체하더라도 하위 봇 보고가 유실되지 않도록 모든 결과 회신 주소는 채팅 ID 대신 **총괄 봇 소유 `--item <n>`**으로 고정합니다.
4. **Fail-Open 스케줄 사전 검사 (`automation-precheck.mjs`)**: 휴장일이나 최근 7일간 커밋·워킹트리 변경이 0건인 주간 점검은 LLM 세션을 깨우기 전에 쉘 레벨에서 스킵(`exit 1`)하여 유휴 토큰 소모를 0으로 줄입니다. 단, 스크립트 오류나 달력 연도 만료 시에는 조용한 점검 누락을 막기 위해 반드시 정상 실행(`exit 0`, Fail-Open)합니다.
