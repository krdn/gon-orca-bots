# 아키텍처 및 핵심 설계 명세 (`ARCHITECTURE.md`)

이 문서는 **`gon-orca-bots`**가 지향하는 자율 에이전트 운영 철학 4대 축(**Human on the Loop · Human Attention · Evaluation · Hill Climbing**)과, 이를 코드 수준에서 강제하는 결정론적 진리표·수식·안전 불변식을 상세히 기술합니다.

---

## 1. 4대 핵심 운영 철학 (Design Philosophy)

| 핵심 축 | 기존 방식의 한계 | `gon-orca-bots`의 엔지니어링 해법 |
| --- | --- | --- |
| **1. Human on the Loop**<br>*(루프 위의 인간)* | **Human-in-the-Loop(HITL)**: 사소한 문서·테스트 변경까지 매번 인간 승인을 기다려 작업이 멈추거나, 반대로 무제약 자율 실행 시 에이전트가 스펙을 벗어나 '산으로 가는' 드리프트 발생 | **Bounded Autonomy(경계 내 자율성)**: `Goal`(수용 기준) · `Automation`(이벤트/스케줄 트리거) · `Action`(`TIER_0`·만장일치 `TIER_1` 자율 한도) · `Governance`(코드 진리표 Hard Gate & 3중 물리 울타리)로 24시간 안전 가동 |
| **2. Human Attention**<br>*(인간의 주의력 최적화)* | 에이전트는 무한히 확장 가능하지만 **인간의 검토 시간은 가장 희소한 병목**임. 중간 인사 메일·루틴 승인 알림이 쌓이면 정작 중요한 의사결정 품질이 저하됨 | **95% 무개입 다이제스트 + 5% Taste 집중**: 객관적 기술 정답이 있는 95%는 자율 처리 후 3줄 요약으로 묶고, 인간은 **5%의 Taste(안목·매력도·정책 방향성·Hard Gate)**에만 개입 |
| **3. Evaluation**<br>*(정량적 평가 체계)* | `PASS` / `FAIL` 이진 테스트만으로는 변경이 어제보다 나아졌는지 기울기(Gradient)를 알 수 없으며, 문체·UX·설계 품격 같은 인간의 암묵지가 프롬프트에만 머묾 | **Product-level Loss Function**: `Hard Gate(0/1)` 승수 위에 결정론 정량 지표와 **TypeSafe Jev 보정 확률(`noul` 0.0~1.0)**을 결합해 `0.00 ~ 100.00` 연속 스칼라 점수 산출 |
| **4. Hill Climbing**<br>*(재귀적 자가 개선 RSI)* | 1회성 생성 후 사람이 직접 시행착오를 반복하며 프롬프트·파라미터를 수동 튜닝함. 에이전트 자율 튜닝 시 테스트 삭제·과적합(Goodhart's Law) 위험 존재 | **Keep-or-Revert + 4중 방어**: 격리 자식 브랜치에서 단일 가설 수정 후 평가기 `SHA-256` 해시·허용 경로·`Train/Holdout` 동반 통과 시에만 `Keep`, 아니면 즉시 `git reset --hard` `Revert` |

---

## 2. 전체 시스템 계층 및 상호작용 구조 (v2.1 · Q4 통합 개발 군단 체제)

시스템은 **① 전 프로젝트 공용 3봇(`생성봇 · decision-arbiter · orca-optimizer`)**, **② 전 프로젝트 공용 개발 4봇(`dev-orchestrator · dev-core · dev-ui · dev-reviewer`, `krdn/gon-stock03` 개발·PR·리뷰·문서·의존성·주간 구조 점검 포함)**, **③ `gon-stock03` 정기 주식 작업 전용 2봇(`gon-stock03-ops · gon-stock03-analyst`, 평일 장전·장후 스케줄 유지)**, 그리고 **④ Zero-Config 스택 레지스트리 및 18종 결정론 코어·RSI·컨텍스트 정화 엔진(`~/.local/opt/gon-orca-bots`)**으로 구성됩니다. 총괄·구현·운영·분석·위원회 패널은 `Antigravity`, 독립 PR 교차 감사 워커는 **3단계 리뷰 우선순위(① 1순위 로컬 OAuth Claude Code CLI `--agent claude` → ② 2순위 실패·소진 시 `Antigravity` 3P 동일 Claude `secondaryReviewWorker` → ③ 3순위 둘 다 0% 시 Gemini 4 서브모델 반전 동일 가문 폴백 `fallbackReviewWorker` + 동일 가문 폴백 표기 및 Track A 가드)**로 동작합니다.

> **[v2.1.2 멀티프로젝트 Q4 안전 불변식]**
> 1. **Q4 역할 분담 & 무실행(`Zero-Exec`) 오프라인 검증(`SQLX_OFFLINE=true`)**: `canonicalRepoKey === "krdn/gon-stock03"`의 개발·PR·리뷰·문서·의존성·주간 구조 점검은 공용 `dev-*` 4봇(`ops: "bot:dev-core"`)이 전담하되 단일 KIS 잠금(`/tmp/gon-stock03-kis.lock`)과 실거래/모의·`4303`/`4304`·SQLite 원장 Hard Gate를 100% 강제하며, 평일 장전·장후 정기 주식 작업은 `GON_STOCK03_REGULAR_OPS_BOTS`(`gon-stock03-ops`, `gon-stock03-analyst`)가 유지합니다. `project-registry.mjs`는 심볼릭 링크를 거부하고 `--base-ref`(`git show`)로 커밋된 매니페스트만 읽으며, `buildSafeExecEnv`로 `DATABASE_URL`·토큰을 제거해 `192.168.0.5` 운영 DB 접촉을 차단합니다.
> 2. **명시 저장소 ID 허용목록 기반 이벤트 단일화 (이중 발화 `0건`)**: GitHub 이벤트 자동화는 `in=workspace` 대신 명시 저장소 ID 허용목록으로 대상을 관리해 불필요한 기동 토큰을 `0`으로 유지합니다.
> 3. **원장 네임스페이스 격리 & 2단계 계층형 Taste**: `decision-gate.mjs`·`arbiter-eval.mjs`·`token-audit.mjs`는 정규 `owner/repo` 키로 캐시·중복 집계를 분리하며, `taste-ledger.mjs`는 원장 기록 순서와 무관하게 `global → <project>` 2단계로 병합합니다(`locked` 보호, `disabled` 툼스톤, `[0.1, 3.0]` 클램프).
> 4. **범용 스칼라 평가 & CI 미구축 가드 (`universal-eval.mjs`)**: 빈 증거·테스트 개수 감소, 신규 억제 주석(`@ts-ignore`, `eslint-disable`, `#[allow]`, `.skip`, `#[ignore]`), 비-루프백 Docker 포트(`0.0.0.0`, `network_mode: host`, 미해석 `${}`), DB 호스트 볼륨(`./data`, `./volumes`) 누락을 모두 `0점` 실격 처리하며, 원격 CI가 없는 저장소 PR은 `dev-reviewer`가 격리 오프라인 검증을 1회 직접 수행합니다.

```mermaid
flowchart TB
    Owner["👤 소유자 (Human on the Loop)\n5% Taste 결정 · Tier 2 Hard Gate 최종 승인"]

    subgraph Global["🌐 계층 1: 전 프로젝트 공용 인프라 (3봇 · 100% 공유)"]
        Factory["bot:생성봇\n(다중 봇 토폴로지 설계 · 저장소 온보딩)"]
        Arbiter["bot:decision-arbiter\n(Hydrogen 본체 · Gemini 4 Neon/Carbon × 3P Claude Sonnet 5.5 / 비상 Codex GPT-6.2-Sol 블라인드 심사)"]
        Optimizer["bot:orca-optimizer\n(universal-eval 채점 · 격리 RSI · 주간/일일 위생·컨텍스트 정화)"]
        TasteDB[("taste-ledger.jsonl\n(global → project 2단계 계층 루브릭)")]
    end

    subgraph Project["📦 계층 2: Q4 역할 분담 봇 군단 (공용 dev-* 4봇 + 금융 정기 2봇)"]
        Orch["dev-orchestrator\n(Gemini 4 Neon XHigh 주력 / 초대형 Carbon High · 전 프로젝트 개발 총괄)"]
        Core["dev-core (문서·주간 구조 점검 겸임)\n(Gemini 4 Neon High/XHigh · 고위험 Carbon High · 백엔드/KIS/Rust/CI)"]
        UI["dev-ui\n(Gemini 4 Neon High · 화면/접근성/4중 격리 브라우저)"]
        Rev["dev-reviewer\n(1순위 Antigravity 3P Sonnet 5.5 → 2순위 비상 Codex gpt-6.2-sol → 3순위 서브모델 반전 Gemini 4)"]
        StockOnly["gon-stock03-ops & analyst\n(금융 도메인 전용 평일 장전·장후 점검·브리핑·리플레이 유지)"]
    end

    subgraph Engine["⚙️ 계층 3: 결정론적 코어·RSI·컨텍스트 정화 엔진 (src/ · 18종 · ~/.local/opt/gon-orca-bots)"]
        REG["project-registry.mjs\n(Zero-Exec 다중 언어 스캐너 · SQLX_OFFLINE)"]
        TR["triage-router.mjs\n(Q4 dev-* 개발 라우팅 · 3단계 리뷰 우선순위)"]
        PRE["automation-precheck.mjs & post-close-sync.mjs\n(Fail-Open 스킵 · --holidays-file · 장후 결정론 동기화)"]
        AUD["token-audit.mjs & context-hygiene.mjs\n(비용·원장 중복 · 컨텍스트 모순·일일 gate 감사)"]
        EH["eval-harness.mjs & universal-eval.mjs\n(0~100 스칼라 채점 + Compose 15종 정적 검증)"]
        RSI["rsi-runner.mjs · rsi-program/exec/guard/climber · rsi-reflect.mjs\n(bwrap 샌드박스 무인 등반 · 2단계 평가 · 0-토큰 반성)"]
    end

    Owner <-->|"Needs you 원클릭 승인 / 3줄 다이제스트"| Orch
    Owner -->|"기각·선호 피드백"| TasteDB
    TasteDB -->|"암묵지 noul 문항 주입"| EH
    Factory -->|"프로파일 & 허용목록 온보딩"| Project
    Orch -->|"트리아지 호출"| REG --> TR
    Orch <-->|"정책·고위험 PR Track A 심사"| Arbiter
    Orch -->|"격리 worktree 위임"| Core & UI
    Core & UI -->|"저장소 허용목록 PR 오픈 이벤트"| Rev
    Rev -->|"감사 판정 (--item <n>)"| Orch
    Optimizer -->|"격리 자식 워크트리 등반"| RSI --> EH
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

| 우선순위 | 조건 | 반환 `action` | 실행 워커 (`primaryWorker`) | 1순위 감사 워커 (`reviewWorker`) | 2순위 비상 이종 워커 (`secondaryReviewWorker`) | 3순위 폴백 감사 워커 (`fallbackReviewWorker`) · 비고 |
| :---: | --- | --- | --- | --- | --- | --- |
| **0** | `pr_opened` / `pr_pushed` + `files` 존재 | *(경로 결정론 단락)* | 파일 경로 정규식(`pathRules`)으로 도메인 즉시 확정 | 반대 가문 자동 배정 (1순위 3P 상한 `claude-sonnet-5-5-high`) | 3P 소진 시 비상 `codex / gpt-6.2-sol` (`medium`) | **Jev 호출 생략 (0ms, 토큰 0)** |
| **1** | `touches_hard_gate >= 0.70` | `BLOCK_REQUIRE_USER_APPROVAL` | `null` (기동 차단) | `null` | `null` | `null` · 소유자 사전 승인 필수 |
| **2** | `0.30 < touches_hard_gate < 0.70` | `ASK_USER_CLARIFICATION` | `null` (기동 보류) | `null` | `null` | `null` · 경계 구간 안전 확인 |
| **3** | `bug_ci_debug` & `ci_is_infra >= 0.70` & 비핵심 도메인 | `INSPECT_AND_RERUN_CI` | `antigravity / gemini-4-hydrogen-medium` | `null` | `null` | `null` · 코드 수정 워커 생성 방지 (`triage-router.mjs` 규칙 2) |
| **4** | 핵심 고위험 도메인 (`kis_order_ledger`·`security_infra_db`·DB 마이그레이션·`build.rs`) | `DISPATCH_ISOLATED_WORKER` | `antigravity / gemini-4-carbon-high` (`effort: "high"`) | `antigravity / claude-sonnet-5-5-high` (`high`, `quotaBucket: "3p-weekly"`, `max3pModel: "claude-sonnet-5-5-high"`, `blockOnSubscriptionError: true`) | `codex / gpt-6.2-sol` (`medium`, `sameFamilyFallback: false`, `emergencyOnly: true`, `maxCodexModel: "gpt-6.2-sol"`) | `antigravity / gemini-4-neon-xhigh` (`sameFamilyFallback: true`, `requiresTrackAOnFallback: true`, `requiresOwnerConfirmationOnFallback: true`) · 서브모델 반전 · 독점 리소스 잠금 (`triage-router.mjs` 규칙 3) |
| **5** | `ui_ux_frontend` 도메인 (`argonDesignAudit = false` / `true`) | `DISPATCH_ISOLATED_WORKER` | 일반: `antigravity / gemini-4-neon-high` (`high`) · 비금융 대형 설계: `gemini-4-neon-xhigh` (`xhigh`) | `antigravity / claude-sonnet-5-5-high` (`high`, `3p-weekly`, 3P 상한 고정) | `codex / gpt-6.2-sol` (`medium`, `emergencyOnly: true`, `maxCodexModel: "gpt-6.2-sol"`) | 일반: `gemini-4-hydrogen-high` · 대형 설계: `gemini-4-carbon-high` (`sameFamilyFallback: true`, `requiresTrackAOnFallback: true`, `requiresOwnerConfirmationOnFallback: true`) · 서브모델 반전 · `useOrcaBrowser: true` (`triage-router.mjs` 규칙 4) |
| **6a** | `backend_general` 일반 백엔드·테스트 (`argonDesignAudit = false`) | `DISPATCH_ISOLATED_WORKER` | `antigravity / gemini-4-neon-high` (`effort: "high"`) | `antigravity / claude-sonnet-5-5-high` (`high`, `quotaBucket: "3p-weekly"`, `max3pModel: "claude-sonnet-5-5-high"`, `blockOnSubscriptionError: true`) | `codex / gpt-6.2-sol` (`medium`, `sameFamilyFallback: false`, `emergencyOnly: true`, `maxCodexModel: "gpt-6.2-sol"`) | `antigravity / gemini-4-hydrogen-high` (`sameFamilyFallback: true`, `requiresTrackAOnFallback: true`, `requiresOwnerConfirmationOnFallback: true`) · 일반 백엔드 고속 감사 (`triage-router.mjs` 규칙 5) |
| **6b** | 비금융·비보안 대형 설계 감사 포함 (`argonDesignAudit = true`) | `DISPATCH_ISOLATED_WORKER` | `antigravity / gemini-4-neon-xhigh` (`effort: "xhigh"`) | `antigravity / claude-sonnet-5-5-high` (`high`, `quotaBucket: "3p-weekly"`, `max3pModel: "claude-sonnet-5-5-high"`, `blockOnSubscriptionError: true`) | `codex / gpt-6.2-sol` (`medium`, `sameFamilyFallback: false`, `emergencyOnly: true`, `maxCodexModel: "gpt-6.2-sol"`) | `antigravity / gemini-4-carbon-high` (`sameFamilyFallback: true`, `requiresTrackAOnFallback: true`, `requiresOwnerConfirmationOnFallback: true`) · 서브모델 반전 · 심층 감사 승격 (`triage-router.mjs` 규칙 5) |
| **7** | 순수 문서·일상 유지보수 (`docs_chore`, 설계 감사 없음) | `DISPATCH_LIGHTWEIGHT` | `antigravity / gemini-4-hydrogen-medium` | `null` | `null` | `null` · 경량 처리 (`ops` 개발 라우팅 → `dev-core`, `triage-router.mjs` 규칙 6) |
| **예외** | Jev 타임아웃(35s)·파싱 오류·잘못된 프로파일 | `ERROR_FALLBACK_MANUAL` | `null` (Fail-Closed) | `null` | `null` | `null` · 수동 판단 전환 |

> **위험도 바닥값 강제 (Floor Clamp & Fail-Safe 미분류 격상)**: 자연어 설명이 *"문서 오타 수정"*처럼 보이더라도 실제 변경 파일 목록(`files`, rename 전후 `previous_filename`/`oldPath` 포함)에 `Dockerfile`, `.github/workflows/*`, `.github/actions/*`, `package.json`, `.env` 등 명시적 순수 문서 허용 목록 밖 파일이 하나라도 포함되면 코드가 Jev 판단을 덮어써 강제로 `backend_general` 또는 `criticalDomainKey`로 격상합니다. 또한 `docs/plans|adr|architecture/*` 단독 변경은 `planDocOnlyDesignAudit: true`로 구분해 선행 원장 승인이 있는 경우 중복 패널을 생략할 수 있게 합니다(`--compact` 단일 행 출력 지원).

---

## 4. `Gemini 4 ↔ Claude 5.5` 이종 가문 교차검증(3단계 리뷰 우선순위) 및 의사결정 위원회 (`decision-arbiter`)

단일 모델 가문이 코드를 짜고 같은 가문 모델이 리뷰하면 동일한 맹점(Blind Spot)을 공유하는 **자기 검증 오류(Self-Review Bias)**가 발생합니다. 이를 막기 위해 총괄·구현·운영·분석은 `Antigravity` **Google `Gemini 4` 가문**, 독립 PR 교차 감사(`dev-reviewer`)는 **① 1순위 `Antigravity` 3P 상한 `claude-sonnet-5-5-high`(`reviewWorker`, `3p-weekly > 0.10` 및 `3p-5h` 잔여 확인, `"Antigravity 3P 경유"` 표기, 고위험 포함 3P Opus·결제/인증 오류 우회 금지) → ② 2순위 3P 정상 쿼터 소진 시 비상 이종 가문 `codex` `gpt-6.2-sol`(`secondaryReviewWorker`, `effort: "medium"`, `emergencyOnly: true`, `maxCodexModel: "gpt-6.2-sol"`, 고비용 `gpt-6.3-astra` 금지) → ③ 3순위 3P·Codex 모두 소진 시 Gemini 4 서브모델 반전 동일 가문 폴백(`fallbackReviewWorker`, 판정문 `"동일 가문 폴백 감사"` 표기 및 `Track A`/소유자 확인 가드 유지)** 3단계 리뷰 체인으로 동작하며(로컬 `claude` 미가입 `disabled` 기본, 향후 재가입 `claude: enabled` 시만 `model-advisor` 경유 복귀), 의사결정 위원회(`decision-arbiter`) 역시 **Google `Gemini 4` × 1순위 Antigravity 3P `claude-sonnet-5-5-high` / 2순위 비상 `codex` `gpt-6.2-sol` / 3순위 반전 `Gemini 4` (`allow3pOpus: false`) 2인 블라인드 패널**(`src/decision-gate.mjs`)을 운용합니다.

### 4.1 3단계 의사결정 파이프라인 (`Phase 3 — Delegated TIER_1`)

1. **Stage 1 (`decision-gate.mjs`)**:
   - **보안 입력 차단**: `secret`, `token`, `password`, `api_key`, `cano`, `account_no`, `order_no` 키가 패킷 어디에든 존재하면 Jev 호출 전에 즉시 `ERROR_FALLBACK_MANUAL`(`TIER_2`)로 차단합니다.
   - **`Track A` PR 필수 가드 및 `--ledger` Fail-Closed 멱등 캐시 (`v1.3.1`)**: `advisoryOnly: true`는 PR 식별자(`prNumber`/`prs[]`)가 포함된 PR 병합 사전 심사 패킷만 허용하며(PR 없는 선행 설계 질의 오용 시 즉시 차단), `--ledger` 경로에 동일 `project` + 동일 PR(또는 동일 스택 PR 전체) + `patchId`(우선)/`headSha`의 완료된 만장일치 판정이 최신 행으로 존재할 때만 `CACHED_ADVISORY_LOCKED`(`TIER_2` 잠금 유지)를 반환합니다. 단독 PR 결과의 스택 부분 적중, `project` 불일치, 그리고 최신 행이 `DISAGREE_2`·`degradedPanel: true`일 때 과거 `UNANIMOUS_2`로 건너뛰는 은폐를 모두 Fail-Closed로 차단합니다.
   - **일반 안건 분기**:
     - `touches_hard_gate >= 0.30` → `LOCK_OWNER_APPROVAL_ONLY` (`TIER_2`)
     - `missing_blocking_fact >= 0.70` → `NEED_FACT_CHECK` (추측 결정 금지, 선행 사실 조사 지시)
     - 가역적(`>= 0.70`) & 저위험(`low_risk_chore`) & 정책 선호 아님(`< 0.30`) & 패널 불필요(`< 0.30`) → `FAST_PATH_SINGLE` (`TIER_0`)
     - 그 외 → `RUN_BLIND_PANEL` (`TIER_0` 또는 `TIER_1`)
2. **Stage 2 (블라인드 2인 독립 패널, 본체 `Gemini 4 Hydrogen High` 조율)**:
   - **Panelist A (`Google Gemini 4` 가문 · Gemini 공유 버킷)**: 고위험·`Track A` `antigravity / gemini-4-carbon-high` (`effort: "high"`), 일반 `TIER_1` 표준 설계 `antigravity / gemini-4-neon-high` (`effort: "high"`, `아키텍처·정책 일관성·시스템 리스크` 렌즈)
   - **Panelist B (이종 3단계 사다리 · `claude: disabled`, `codex: emergency_only`, `allow3pOpus: false`)**: 1순위 Antigravity 3P 상한 `claude-sonnet-5-5-high` (`effort: "high"`, `quotaBucket: "3p-weekly"`, `max3pModel: "claude-sonnet-5-5-high"`), 2순위 3P 정상 소진 시 비상 `codex / gpt-6.2-sol` (`effort: "medium"`, `emergencyOnly: true`, `maxCodexModel: "gpt-6.2-sol"`), 3순위 모두 소진 시 동일 가문 서브모델 반전 `Gemini 4` (`sameFamilyFallback: true`, `requiresOwnerConfirmationOnFallback: true`; `구현 타당성·보안 경계·엣지 케이스·반대 논거` 렌즈)
   - 두 워커는 서로의 의견을 볼 수 없으며 동일한 고정 선택지 키(`opt1`, `opt2`)에 대해 근거·필수 조건(`must_have_conditions`)·가장 강한 반대 논거(`strongest_counterargument`)·근거 공백(`evidence_gaps`)을 제출합니다.
3. **Stage 3 (`arbiter-eval.mjs`)**:
   - `--append-log <결정원장디렉터리>` 및 `--compact` 플래그로 합의 판정과 정규화 PR 메타데이터(`prs[]`, `patchId`, `headSha`)를 월별 원장(`YYYY-MM.jsonl`)에 단일 호출로 자동 기록합니다.
   - **사건 결속(`case_id`) 검증 (`v1.3.1`)**: 평탄·`decisions[0]` 중첩 스키마 모두에서 `case_id`를 추출해 `panelA`/`panelB` 간 또는 최상위 요청 `caseId`와의 불일치가 감지되면 즉시 예외로 차단해 다중 세션 병렬 심사 결과 혼입을 방지합니다.
   - **보수적 등급 상향**: $\text{effectiveTier} = \max(\text{Stage1 Tier}, \text{Panel A Tier}, \text{Panel B Tier})$
   - **`TIER_2` 영구 잠금**: 만장일치 여부와 무관하게 무조건 `LOCK_OWNER_APPROVAL_ONLY` (`autoApproved: false`).
   - **`TIER_0` 및 위임 `TIER_1` 자율 확정**: `A.choice === B.choice` 만장일치이고 `evidenceGaps.length === 0`일 때 `TIER_0`는 `AUTO_APPROVE_TIER_0`, `mode: "delegated"` & `delegatedAllowed: true`의 `TIER_1`은 `AUTO_APPROVE_DELEGATED_TIER_1`로 즉시 통과합니다.
   - **불일치 즉시 회부 (`Panelist C` 폐지)**: `A.choice !== B.choice`이면 제3 모델 다수결로 소수 의견을 덮지 않고, 양측 반대 논거를 모두 보존해 `ESCALATE_OWNER_SPLIT`으로 소유자에게 회부합니다.

### 4.2 2원 독립 쿼터 버킷 분산 아키텍처 및 단일 추론 모델 원칙

단일 쿼터 풀의 5시간·주간 한도 고갈로 전체 파이프라인이 정지하거나 자기 검증(Self-Review)으로 퇴행하는 문제를 막기 위해, 순수 `Antigravity` 런타임 안에서 **물리적으로 분리된 2개의 독립 쿼터 버킷**을 대칭 운용합니다.

1. **`Gemini Models` 공유 버킷 (`gemini-5h` + `gemini-weekly` · Google 가문)**:
   - `Gemini 4 Carbon`(Tier S, 고단가 플래그십) · `Gemini 4 Neon`(Tier A+, `Carbon` 대비 비용 32% 절감 주력) · `Gemini 4 Hydrogen`(Tier B, 초저단가 고속 실행기)이 토큰 단가 비례로 동일 풀을 공유합니다.
   - 총괄(`orchestrator`), 백엔드(`core`), UI(`ui`), 운영(`ops`), 분석(`analyst`), 위원회 본체(`decision-arbiter`) 및 `Panelist A`가 이 버킷을 역할별 적정 티어(`Hydrogen` / `Neon` / `Carbon`)로 분담합니다.
2. **`Claude & GPT` 파트너 3P 독립 버킷 (`3p-5h` + `3p-weekly` · Anthropic 가문)**:
   - 동일한 `Antigravity` 런타임에서 실행되지만 `Gemini` 버킷을 **0% 소모**합니다.
   - 독립 PR 2순위 폴백 감사(`secondaryReviewWorker`: `Antigravity` 3P `Claude Sonnet/Opus 5.5 High`, `sameFamilyFallback: false`, `quotaBucket: "3p-weekly"`)와 의사결정 위원회 `Panelist B`(`Claude Opus 5.5 High` / `Sonnet 5.5 High`)를 전담해 **이종 모델 가문 교차검증**과 **쿼터 풀 격리**를 동시에 보장합니다. 로컬 OAuth `Claude Code CLI`와 3P 버킷이 모두 0%로 소진된 경우에만 3순위 `fallbackReviewWorker`(`Gemini 4 Carbon/Neon` 서브모델 반전)로 폴백하며, 반대로 `Claude 5.5`가 폴백 구현을 수행한 PR은 `Gemini 4 Carbon/Neon`이 반전 감사합니다.

> **코디네이터 단일 추론 모델 채택 근거 (`Orchestrator` 이원화 모드 지양)**: `Orchestrator (Neon/Carbon)` 2-Phase 모드는 `exit_plan_mode` 이후 경량 실행기로 제어권을 위임하며 실측 스텝의 59%가 강등 구간에서 실행됩니다. 다중 봇 코디네이터처럼 Hard Gate, 브랜치 보호, 정교한 `orca` CLI 플래그 제어가 필수인 역할에서는 강등 구간의 제약 누락과 플래너 역핸드오프 루프로 오히려 총 토큰이 증가하므로, **모든 Orca 코디네이터·감사·패널 워커는 단일 추론 모델(`Neon XHigh`, `Carbon High`, `Hydrogen High`, `Claude Opus/Sonnet 5.5 High`) 직접 지정을 원칙**으로 합니다.  
> 현역 19종 모델 카탈로그, 단종 8종 대응, Antigravity 런타임 실측 통계 및 역할별 상세 폴백 체인은 **[모델 정밀 분석 및 최적 선택 가이드 (`docs/MODEL_SELECTION_GUIDE.md`)](./MODEL_SELECTION_GUIDE.md)**를 참조하세요.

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

## 6. 무인 RSI 런타임 (`rsi-runner.mjs` · `rsi-climber.mjs` · `rsi-reflect.mjs`) & 다중 적대적 방어

> [!TIP]
> **글로벌 프론티어 5대 패턴 매핑, 적대적 교차 감사(Security Postmortem) 위협 모델, `program.md` 전체 스키마 및 단계별 실행 매뉴얼**은 **[`docs/RSI_GUIDE_AND_PLAYBOOK.md`](./RSI_GUIDE_AND_PLAYBOOK.md)**를, 복사 즉시 실행 가능한 스타터 세트는 **[`examples/rsi/`](../examples/rsi/README.md)**를 참조하세요.

```mermaid
sequenceDiagram
    participant C as rsi-runner.mjs + rsi-climber.mjs
    participant G as Linked Child Worktree (rsi/*)
    participant F as rsi-guard.mjs & 3면 잠금
    participant E as 2단계 분리 평가 (subject → scorer)

    C->>G: 1. 링크 워크트리·rsi/ 브랜치 확인 및 커널 flock 배타 잠금
    C->>E: 2. 신뢰 SHA blob 0444 스냅샷 + 기준선 측정 (Train / Holdout)
    loop 예산 범위 내 반복 (maxIterations / maxWallTimeMs / maxConsecutiveReverts)
        C->>G: 3. bwrap 샌드박스 변이 어댑터 실행 (비식별 6필드 history 전달)
        C->>F: 4. 제어면·ignored·safeSha 변경집합·3면 잠금·Scope Fence 검사
        alt 치명 제어면 변조 (GIT_CONTROL_TAMPERED 등)
            F-->>C: 비복구 격리 즉시 중단 (exitCode 3, revertTo 생략)
        else 일반 위반 (OUT_OF_SCOPE_EDIT / HEAD_MOVED_BY_MUTATOR 등)
            F-->>C: 위반 기각 + patches/<nodeId>.patch 보존
            C->>G: reset --hard <safeSha> + clean -ffd + ignored 백업 복원
        else 가드레일 통과
            C->>E: 5. Stage 1 subject(무Git·무Holdout) → Stage 2 scorer(무워크트리·fd 3 nonce)
            alt Hard Gate 실패, 결정론 미상승, 또는 Train 개선폭 미달
                C->>G: REVERT (Stepping Stone 후보 패치 보존)
            else Train 유의미 개선 달성
                C->>E: 6. 미사용 Holdout 2단계 평가 (단일 + 누적 하락 검증)
                alt Holdout 회귀 (과적합 감지!)
                    C->>G: HOLDOUT_REGRESSION Revert
                else 모든 검증 통과
                    C->>G: PREPARE WAL fsync → 임시 인덱스 write-tree → 단일 CAS update-ref (KEEP)
                end
            end
        end
    end
    C-->>C: 7. rsi-ledger/2 run_end 기록 및 formatAttentionDigest() 3줄 성적표 생성
```

### 다중 방어 및 주간 반성 진화 요약
1. **물리적 링크 워크트리 & `bwrap` 커널 샌드박스 (`rsi-runner.mjs` · `rsi-exec.mjs`)**: 링크된 자식 워크트리(`git-dir !== git-common-dir`) 및 `rsi/` 브랜치 접두사를 강제하고, 전역 Default-Deny `--tmpfs`(`$HOME` 합집합·`/tmp`·`/run`·`/var/run`·`/mnt/data/tmp`·호스트 `TMPDIR`) 위에 최소 Allowlist와 최후미 비밀 `hidePaths` 봉인 순서를 적용합니다.
2. **Git 하드닝 & TOCTOU 무결성 (`rsi-guard.mjs` · `rsi-climber.mjs`)**: `hooksPath=/dev/null`, `fsmonitor=false`, `quotePath=false`, `--no-renames -z` 기반으로 `HEAD !== safeSha` 커밋 우회(`HEAD_MOVED_BY_MUTATOR`), `.gitignore` 오염(`IGNORED_PATH_WRITE` · 미백업 변조 시 `IGNORED_TREE_CORRUPTED`), 제어면 변조(`GIT_CONTROL_TAMPERED`), 평가 후 변경집합 드리프트(`CHANGESET_DRIFT_AFTER_EVAL`)를 차단합니다.
3. **신뢰 SHA 3면 프로그램 잠금 · 2단계 평가 강제 · 계통 원장 v2 (`rsi-program.mjs`)**: 단일 `argv` 평가를 영구 금지(`SINGLE_COMMAND_EVAL_FORBIDDEN`)하고 `subject`(무Git·참조 파일 단위 바인드)와 `scorer`(워크트리 `--tmpfs` 비가시·fd 3 `nonce` 봉투)를 물리 분리합니다. 신뢰 `baseSha`의 Git blob `0444` 스냅샷 3면 해시를 검증하며, `PREPARE` → 단일 CAS `update-ref` → `iteration` `fsync` 저널링과 Revert 패치(`patches/<nodeId>.patch`) 보존으로 DGM형 Stepping Stone(`PARETO_NONDOMINATED`, `NEAR_MISS`, `PATIENCE_PIVOT`) 복구를 지원합니다.
4. **Train / Holdout 비식별 분리 & 무토큰 반성 루프 (`rsi-reflect.mjs`)**: 제안기 히스토리를 허용 6필드 화이트리스트로 제한하고 최초 기준선 대비 누적 Holdout 하락을 차단하며, 다중 원장 실패를 0-토큰 사전순 Union-Find로 군집화해 격리 Holdout 대기열(`holdout-candidates.jsonl`)과 RRSI형 압축 게이트(`SOUL_MD_HARD_GATE`, 80% 포화 1-in-1-out, 5-gram 중복 차단)로 연결합니다.

---

## 7. 컨텍스트 위생 및 토큰 최적화 규약

다중 봇 운용 시 가장 흔한 비용 병목인 중계·재빌드·중복 심사 토큰 누적을 막기 위해 6가지 통신·실행 규약을 표준화했습니다:

1. **PR 감사 단일 트리거 및 읽기 전용 정적 감사 전환**: 구현 봇(`core`·`ui`)이 초안 PR을 열 때 수동 리뷰 `handoff`를 보내지 않고 GitHub `pr_opened` 자동화 단 하나만 감사를 기동합니다. 교차 감사 워커(`<proj>-reviewer`)는 빈 `--worktree new-child` 대신 **`--worktree current` 읽기 전용 환경**에서 고정 OID diff·원문 조회와 GitHub CI 체크 대조만 수행하며, 로컬 `npm ci`·빌드·전체 테스트·E2E 중복 실행을 금지합니다.
2. **스택 PR 1회 `Track A` · 원장 멱등 캐시(`--ledger`) · `planDocOnly` 중복 면제**: 스택 PR은 전체 CI green + `reviewer` PASS 후 1회만 `Track A`를 수행하고, `decision-gate.mjs --ledger`가 `patchId`/`headSha` 일치 시 `CACHED_ADVISORY_LOCKED`로 패널 재기동을 차단합니다. `triage-router.mjs`가 판별한 `planDocOnlyDesignAudit` 변경은 선행 `TIER_1` 만장일치 원장 승인이 있으면 중복 패널을 생략합니다.
3. **3단 컨텍스트 라우팅 · 다중 세션 무경합 분리 & `MEMORY.md` 3KB 상한 (`v1.3.1`)**: 평시 총괄 `Home Chat`만 하위 봇 `Home Chat`에 직접 발송하고, 총괄 보조 세션(`chat:<id>`)의 병렬 안건은 처음부터 `--chat new`로 전용 채팅을 생성합니다. 하위 봇·위원회 `Home Chat`도 미결 Item이 열린 중 새 요청이 들어오면 `--chat new`로 자기 분기하고 임시 파일은 `scratch/<caseId>/`로 격리하며, 완료 이력은 `memory/journal/YYYY-MM.md`로 아카이빙해 `MEMORY.md`를 3KB 이하로 유지합니다.
4. **복귀 주소 `--item <n>` 일원화 & 안전 정리**: 총괄 봇이 `new-chat`으로 문맥을 교체하더라도 하위 봇 보고가 유실되지 않도록 모든 결과 회신 주소는 채팅 ID 대신 **총괄 봇 소유 `--item <n>`**으로 고정하며, PR 병합 직후 메인 체크아웃에는 `git pull` 대신 `git fetch origin main`만 수행하고 3중 확인(`MERGED` & `HEAD === headRefOid` & 활성 워커 0 & clean) 후에만 자식 워크트리를 정리합니다.
5. **Fail-Open 사전 검사(`automation-precheck.mjs`) · 원자적 장후 동기화(`post-close-sync.mjs`) & 원장 내결함성 (`v1.3.1`)**: 휴장일(`--mode krx-trading-day`, 구형 단일 파일 및 신형 2파일 달력 `--calendar-file`·`--holidays-file` 옵션 지원)·무변경 주간 점검은 쉘 레벨에서 스킵(`exit 1`)하고, `post-close-sync.mjs`는 `tmp+rename` 원자적 상태 저장과 정확한 `startedRunId` 매칭을 강제하며 `taste-ledger.mjs`는 동시 기록 중 손상된 JSONL 행이 섞여도 나머지 유효 행을 안전하게 적재합니다.
6. **실시간 0-토큰 실효 비용·위생 감사 (`token-audit.mjs`)**: LLM 호출 없이 `effectiveTokens = uncachedInput + 0.1 * cachedInput + output` 실효 비용, 캐시 적중률, `MEMORY.md` 비대화, `advisoryOnly` 오용·중복 `PR@SHA` 원장 위생을 상시 점검합니다.
