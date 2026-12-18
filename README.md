# gon-orca-bots

Orca 다중 에이전트 환경을 위한 **멀티프로젝트 자율 오케스트레이션 · 이종 모델 가문 교차검증 · 다중 언어(TS/Rust/Docker) 스칼라 정량 평가 · 3계층 재귀적 자가 개선(RSI) 코어 프레임워크**입니다.

- **핵심 스펙**: 외부 npm 의존성 **`0개`** · 순수 Node.js(`>=20.0.0`) 실행 모듈 **`22종`** (`package.json` CLI `bin` `18개`) · 단위/통합/적대적 보안/E2E 테스트 **`21개` 스위트** · 상시 유휴 토큰 **`0`**
- **이종 가문 교차 감사 · 단독 `Gemini 4` 구현 · 3P 상한 보호 · 원클릭 배포**: 코디네이터 본체·격리 구현 워커·시황 분석·감사 모두 캐시 친화적 **단독 `Gemini 4`** 모델(일반 `gemini-4-neon-high`, 비금융·비보안 대형설계 `gemini-4-neon-xhigh`, 고위험·`kis_order_ledger`·`security_infra_db`·DB 마이그레이션·`build.rs` `gemini-4-carbon-high`, `docs_chore` `gemini-4-hydrogen-medium`)을 사용하며, 독립 PR 감사는 **3단계 리뷰 우선순위(3P·Codex 리뷰 전용)**(① **1순위 Antigravity 3P 차등 허용** — 일반 `claude-sonnet-5-5-high` / 고위험·외부 `claude-opus-5-5-high`, `3p-weekly < 0.25` 시 Sonnet 자동 강등, `<= 0.05` 또는 `3p-5h <= 0` 시 전환, 결제·인증 오류 시 우회 금지 → ② **2순위 비상 이종 `codex` `gpt-6.2-sol`** `secondaryReviewWorker`, `effort: medium`, 5h 잔여 `<= 0.30` 즉시 차단·`orca-usage-readings.json` 실시간 공유자 사용량 반영, `gpt-6.3-astra` 금지 → ③ **3순위 최후 폴백 `gemini-4-carbon-high`** `fallbackReviewWorker`, 원 작성자가 `gemini-4-carbon*`인 경우만 `gemini-4-neon-xhigh` 반전, Track A·소유자 확인 가드 유지, 1R `PASS`·R2 증분 델타)로 Self-Review를 차단합니다. 일반 구현·최적화 봇(`dev-core`·`dev-ui`·`orca-optimizer`)은 Gemini 한도 시에도 3P·Codex로 폴백하지 않습니다. 다중 계정(`$HOME`) 멱등 부트스트랩 설치·진단기([`scripts/install.mjs`](./scripts/install.mjs))로 어느 Linux·macOS 장비에서도 즉시 배포할 수 있습니다.

### 6대 핵심 기둥

| # | 핵심 기둥 | 핵심 기능 및 안전 불변식 | 주요 모듈 |
| :-: | --- | --- | --- |
| **1** | **Zero-Config 다중 언어 스택 스캐너 & 오프라인 검증 격리** | 코드 실행 없이(`Zero-Exec`, 심볼릭 링크 거부, `--base-ref` `git show` 위변조 방어) `Cargo.toml`·`package.json`·`docker-compose.yml`을 정적 분석해 스택·경로 규칙·`verifyCommands`를 추출합니다. `buildSafeExecEnv`(`SQLX_OFFLINE=true` 및 `DATABASE_URL`·토큰 제거)로 오프라인 검증 모드를 강제하고 `192.168.0.5` 운영 DB 접속 정보·자격증명 환경변수 주입을 차단합니다 *(커널 네트워크 차단은 `rsi-exec.mjs`의 `bwrap --unshare-net` 영역)*. | [`project-registry.mjs`](./src/project-registry.mjs) |
| **2** | **동적 트리아지 라우팅 & 프로파일 기반 유연한 군단 배정** | `canonicalRepoKey`(`owner/repo`) 정규화·충돌 검증, PR 변경 파일 경로 결정론 단락(`0ms`·`0토큰`), rename 전후 경로 검사 및 미분류 파일 Fail-Safe 격상을 수행합니다. 프로파일 설정에 따라 범용 `dev-*` 군단 또는 전용 도메인 군단으로 유연하게 매핑합니다. | [`triage-router.mjs`](./src/triage-router.mjs) · [`project-registry.mjs`](./src/project-registry.mjs) |
| **3** | **범용 TS/Rust/Docker 스칼라 평가기 & Compose 15종 정적 검증** | 빈 증거·테스트 개수 감소·신규 억제 주석(`@ts-ignore`, `eslint-disable`, `#[allow]`, `.skip`, `#[ignore]`)을 즉시 `0점` 실격 처리합니다. Docker Compose 15종 정적 매트릭스(`127.0.0.1`/`::1` 루프백 강제, `network_mode: host`·미해석 `${}` Fail-Closed, DB `./data`·`./volumes` 바인드 검증)로 `0~100` 연속 스칼라 점수를 산출합니다. | [`universal-eval.mjs`](./src/universal-eval.mjs) · [`eval-harness.mjs`](./src/eval-harness.mjs) · [`gon-stock03-eval.mjs`](./src/gon-stock03-eval.mjs) |
| **4** | **네임스페이스 의사결정 위원회 & 2단계 계층형 Taste 원장** | `canonicalRepoKey` 단위 `decision-gate` `Track A` 멱등 캐시(`--ledger`)와 `case_id` 사건 결속으로 2인 블라인드 합의(`Gemini 4` × `Claude 5.5`)를 집행합니다. 기록 순서와 무관하게 `global → <project>` 2단계 Taste 루브릭을 병합(`locked` 불변 보호, `disabled` 툼스톤, `[0.1, 3.0]` 클램프)합니다. | [`decision-gate.mjs`](./src/decision-gate.mjs) · [`arbiter-eval.mjs`](./src/arbiter-eval.mjs) · [`taste-ledger.mjs`](./src/taste-ledger.mjs) |
| **5** | **`bwrap` 커널 샌드박스 기반 무인 RSI 등반 러너** | 링크 자식 워크트리(`rsi/*`)와 `bwrap` 커널 격리 안에서 `program.md`(`rsi-program/1`) Git blob 3면 잠금, 2단계 분리 평가(`subject` 무Git·무Holdout → `scorer` 무워크트리·fd 3 `nonce`), 단일 CAS 승격 및 DGM형 `rsi-ledger/2` 계통수·패치 보존을 강제합니다. | [`rsi-runner.mjs`](./src/rsi-runner.mjs) · [`rsi-program.mjs`](./src/rsi-program.mjs) · [`rsi-exec.mjs`](./src/rsi-exec.mjs) · [`rsi-guard.mjs`](./src/rsi-guard.mjs) · [`rsi-climber.mjs`](./src/rsi-climber.mjs) |
| **6** | **0-토큰 실패 부검 반성 & RRSI 문서 압축 게이트** | LLM `0토큰`·네트워크 `0회`로 의사결정·Taste·RSI·GitHub 실패 기록을 사전순 Union-Find로 군집화하고 `splitSalt` 70/30 격리 Holdout 대기열(`holdout-candidates.jsonl`)을 생성합니다. `SOUL.md` 영구 제외, 80% 포화 시 1-in-1-out, 5-gram 중복 차단으로 컨텍스트 비대화를 방지합니다. | [`rsi-reflect.mjs`](./src/rsi-reflect.mjs) · [`token-audit.mjs`](./src/token-audit.mjs) |

---

## 1. 전체 시스템 아키텍처 & 봇 토폴로지

총괄·본체 조율·격리 자식 워크트리 구현·운영·분석은 모두 **`Antigravity` (`Google Gemini 4` 단독 모델 — 일반 `Neon High`, 비금융·비보안 대형설계 `Neon XHigh`, 고위험·`kis_order_ledger`·`security_infra_db`·DB 마이그레이션·`build.rs` `Carbon High`, 문서·초동 `Hydrogen Medium`, 3회 연속 무진전 조기 보고 · 500줄 초과 통읽기 금지)**, 독립 PR 교차 감사는 **3단계 리뷰 우선순위(3P·Codex 리뷰 전용)**(① **1순위 Antigravity 3P 차등 허용** — 일반 `claude-sonnet-5-5-high` / 고위험·미기재 `claude-opus-5-5-high`, `3p-weekly < 0.25` 시 Sonnet 자동 강등, `<= 0.05` 또는 `3p-5h <= 0` 시 전환, `timeoutMs: 600000` → ② **2순위 정상 한도 소진 시 `worker-stop` 후 비상 이종 `codex` `gpt-6.2-sol`** `secondaryReviewWorker`, `effort: medium`, 5h 잔여 `<= 0.30` 즉시 차단·`orca-usage-readings.json` 실시간 공유자 사용량 반영, `gpt-6.3-astra` 금지 → ③ **3순위 둘 다 불가 시 최후 폴백 `gemini-4-carbon-high`** `fallbackReviewWorker`, 원 작성자가 `gemini-4-carbon*`인 경우만 `gemini-4-neon-xhigh` 반전, `sameFamilyFallback: true`, `Track A`/소유자 확인 가드 유지 · 1R `PASS`·R2 증분 델타) 체제로 Self-Review를 차단합니다. 소유자 Q4 확정 기준선에 따라 `krdn/gon-stock03`의 **개발·PR·리뷰·문서·의존성·주간 구조 점검(`4865af35` → `dev-core` 이관)**은 공용 **`dev-*` 4봇 군단**이 단일 KIS 잠금(`/tmp/gon-stock03-kis.lock`) 및 실거래/모의·`4303`/`4304`·SQLite 원장 Hard Gate 하에 전담하고, **평일 장전·장후 정기 주식 작업**은 전용 **`gon-stock03-ops` · `gon-stock03-analyst`**가 유지합니다. (`/swarm`·`/teamwork`는 사용자 대화형 전용 `Quota Heavy` 명령이므로 무인 봇 파이프라인에서는 호출하지 않습니다.)

```mermaid
flowchart LR
    subgraph Projects["대상 멀티프로젝트 저장소"]
        P1["풀스택 웹 · 백엔드 · CLI\n(TS/React · Rust/Axum/SQLx · Docker)"]
        P2["krdn/gon-stock03 금융 도메인\n(KIS 단일 잠금 · 4303/4304 · SQLite Hard Gate)"]
    end

    subgraph Core["코어 레지스트리 & 라우터 (~/.local/opt/gon-orca-bots)"]
        PR["project-registry.mjs\n(Zero-Exec 스캔 · SQLX_OFFLINE 격리)"]
        TR["triage-router.mjs\n(Q4 dev-* 개발 라우팅 · 3단계 리뷰: 3P Sonnet → Codex Sol → Gemini 반전)"]
    end

    subgraph Fleet["실행 · 감사 군단 (Q4 역할 분담 기준선)"]
        DEV["전 프로젝트 공용 개발 4봇\ndev-orchestrator · dev-core(문서·주간점검 겸임)\ndev-ui · dev-reviewer(3P Sonnet → Codex Sol)"]
        FIN["gon-stock03 정기 주식 작업 전용 2봇\ngon-stock03-ops (08:30·15:40)\ngon-stock03-analyst (08:15·15:45)"]
    end

    subgraph Shared["전 프로젝트 공용 3봇"]
        ARB["decision-arbiter\n(네임스페이스 2인 블라인드 위원회 · Taste 원장)"]
        OPT["orca-optimizer\n(universal-eval · RSI 등반 · 주간 위생/반성/컨텍스트 정화)"]
        FAC["생성봇\n(토폴로지 설계 · 저장소 허용목록 온보딩)"]
    end

    subgraph RSILoop["3계층 RSI · 0-토큰 반성 피드백 루프"]
        RUN["rsi-runner.mjs (Inner Loop)\nbwrap 링크 워크트리 · subject/scorer 2단계 · CAS"]
        LED["rsi-ledger/2 · patches/*.patch (Outer Loop)\nDGM 계통수 · Stepping Stones 분기"]
        REF["rsi-reflect.mjs (Middle Loop)\n0-토큰 실패 부검 · 격리 Holdout 대기열 · 압축 게이트"]
    end

    Owner["소유자 (Human on the Loop)\nHard Gate 승인 · 5% Taste · Holdout 검수"]

    P1 --> PR --> TR
    P2 --> PR
    TR -->|"전 프로젝트 개발·PR·리뷰·문서"| DEV
    P2 -.->|"평일 장전·장후 정기 스케줄"| FIN

    DEV & FIN <--> ARB
    DEV & FIN <--> OPT
    FAC -.->|"온보딩 · 허용목록"| DEV & FIN

    OPT --> RUN --> LED
    RUN -->|"REVERT · ERROR"| REF
    ARB -->|"거부 · Taste 불일치"| REF
    REF -->|"압축 검증 하네스 · program.md"| OPT
    LED -->|"verify 통과 개선 Draft PR"| DEV
    REF -.->|"승인 대기 Holdout 후보"| Owner
    DEV & FIN <-->|"Needs you 승인 · 3줄 다이제스트"| Owner
```

### 역할 · 모델 (고사양 다이어트 · `3P Sonnet → Codex Sol → Gemini 4 반전` 사다리) · 격리 경계 매트릭스

| 구분 | 봇 이름 | 권장 모델 · 추론 수준 | 핵심 책임 및 격리 경계 |
| :---: | --- | --- | --- |
| **공용 개발 4봇** | `dev-orchestrator` | 일상 조율 **`Hydrogen/Neon (High)`** · 비금융 대형 설계 `Neon (XHigh)` *(`Carbon`은 고위험 경계 전용)* | `gon-stock03` 개발 포함 전 프로젝트 `--require-explicit-project` 트리아지, Direct Fast-Path(`--setup skip`)·기상 `--type handoff`/`reply --id` 규약·`80턴`/`15만 토큰` 회전, `FAST_TRACK_OWNER_APPROVAL_LOCKED` 단락 조율 |
| **공용 개발 4봇** | `dev-core` | 일반 단독 **`Neon (High)`** · 비금융 대형 설계 **`Neon (XHigh)`** · 고위험(KIS·보안·DB·`build.rs`) 전용 **`Carbon (High)`** · 문서/초동 CI **`Hydrogen (Medium)`** | TS/Node·Rust(`Cargo`/Axum/SQLx)·Docker·KIS/원장 백엔드 구현, 설계 스펙(`docs/plans/*`)·문서·주간 점검 겸임, `--setup skip`·원격 CI 유무별 로컬 검증 이원화(`SQLX_OFFLINE=true`), 3회 무진전 조기 보고 |
| **공용 개발 4봇** | `dev-ui` | 일반 단독 **`Neon (High)`** · 대형설계 단독 **`Neon (XHigh)`** · 문구/ARIA/문서 단독 **`Hydrogen (High/Medium)`** | `gon-stock03` 포함 전 웹 프로젝트 React/Next/Vite UI·접근성 구현, `127.0.0.1` 동적 빈 포트 E2E 및 Orca 내장 브라우저 4중 격리 실측, 원격 CI 시 단일 Playwright 스펙 경량 검증 |
| **공용 개발 4봇** | `dev-reviewer` | 기동 `Hydrogen (High)` + ① 1순위 **`Antigravity 3P`** 차등(일반 **`claude-sonnet-5-5-high`** / 고위험 **`claude-opus-5-5-high`**, `3p-weekly < 0.25` 강등, `<= 0.05` 전환) → ② 2순위(3P 소진 시) 비상 이종 **`codex` `gpt-6.2-sol`** (`effort: medium`, 5h `<= 0.30` 차단, `gpt-6.3-astra` 금지, `secondaryReviewWorker`) → ③ 3순위 최후 폴백 **`gemini-4-carbon-high`** (`Carbon` 작성 시 `gemini-4-neon-xhigh` 반전, `fallbackReviewWorker`) | `-R <owner/repo>` 고정 읽기 전용 이종 가문 교차 감사(로컬 `claude: disabled`, `codex: emergency_only` 기준; 재가입 `claude: enabled` 시 `model-advisor` 하위 호환), **1R `Blocker=0·Major=0` 즉시 `PASS`·R2 증분 델타**, 비신뢰 브랜치 로컬 실행 금지 |
| **전 프로젝트 공용** | `orca-optimizer` | 일상·위생 **`Hydrogen (High)`** · RSI 등반 **`Neon (High/XHigh)`** *(`Carbon`은 고위험 경계 전용)* | `universal-eval` 스칼라 채점, Compose 15종 정적 검증, 격리 링크 워크트리 `rsi-runner` 등반, `rsi-reflect`·`token-audit`·`context-hygiene` 주간/일일 위생 감사, 기상 `--type handoff` 회신 |
| **전 프로젝트 공용** | `decision-arbiter` | 본체 **`Hydrogen (High)`** + `Panelist A` 비금융 `Neon (High/XHigh)` / 고위험 전용 `Carbon (High)` × `Panelist B` 1순위 `3P Sonnet 5.5` → 2순위 비상 `Codex GPT-6.2-Sol` | `canonicalRepoKey` 네임스페이스 원장·멱등 캐시(`--ledger`) 기반 블라인드 2인 심사 (`TIER_0`·위임 `TIER_1` 자율 확정, 비금융·비보안 `FAST_TRACK_OWNER_APPROVAL_LOCKED` 단락, `TIER_2` 영구 잠금) |
| **전 프로젝트 공용** | `model-advisor` | 본체 **`Hydrogen (High)`** (`claude: disabled`, `codex: emergency_only`, `maxCodexModel: gpt-6.2-sol`) | 로컬 OAuth·할당량·Artificial Analysis 지표 1회 수집 및 0-토큰 실시간 추천(`pr_review`·`decision_panel`·`design_consult`) |
| **전 프로젝트 공용** | `생성봇` | 설계 **`Neon (XHigh)`** *(고위험만 `Carbon`)* · 조회 `Hydrogen/Neon (High)` | 신규 다중 봇 토폴로지 설계·생성 카드 발행 및 GitHub 자동화 저장소 ID 허용목록 온보딩 |
| **금융 정기 작업 2봇** | `gon-stock03-ops` · `gon-stock03-analyst` | `ops`: `Hydrogen (Medium)` · `analyst`: `Neon (High/XHigh)` | `krdn/gon-stock03` 평일 장전 브리핑(`08:15`)·장전 점검(`08:30`)·장후 시세 동기화(`15:40`)·장후 성과 평가(`15:45`) 전담 유지 (`/tmp/gon-stock03-kis.lock` 및 실거래·`4303`/`4304`·SQLite 원장 Hard Gate 불변) |

---

## 2. 실전 3계층 재귀적 자가 개선 (RSI) & 0-토큰 반성 아키텍처

`gon-orca-bots`는 고정된 파운데이션 모델 가중치(Frozen Weights) 위에서 타깃 코드·라우팅 프로파일·파라미터·`SKILL.md`·검증 하네스를 정량 스칼라 지표로 자율 진화시키는 **실무형 하네스 엔지니어링 RSI**를 구현합니다. 일상 복붙 프롬프트·표준 CLI 레시피는 **[`docs/RSI_QUICK_USAGE.md`](./docs/RSI_QUICK_USAGE.md)**, 상세 위협 모델·`rsi-program/1` 계약 스키마·종료 코드 매뉴얼은 **[`docs/RSI_GUIDE_AND_PLAYBOOK.md`](./docs/RSI_GUIDE_AND_PLAYBOOK.md)**를 참조하세요.

### 글로벌 5대 프론티어 패턴 반영 요약

| # | 프론티어 패턴 | 핵심 통찰 | `gon-orca-bots` 구현 매핑 |
| :-: | --- | --- | --- |
| **1** | **Karpathy `autoresearch`** | 실험 규약(`program.md`)·가변 타깃·불변 평가기의 물리 분리와 Keep-or-Revert Git Ratchet | [`rsi-program.mjs`](./src/rsi-program.mjs) `rsi-program/1` 계약·3면 잠금, [`rsi-runner.mjs`](./src/rsi-runner.mjs)·[`rsi-climber.mjs`](./src/rsi-climber.mjs) 격리 워크트리 CAS 승격·즉시 원복 |
| **2** | **Sakana `Darwin Gödel Machine` (DGM)** | 당장 최고점이 아닌 Stepping Stones 계통수 보존으로 지역 최적점 돌파 + 채점기 외부 격리 | `rsi-ledger/2` 계통수(`lineageId`·`nodeId`·`parentNodeId`·`PARETO_NONDOMINATED`/`NEAR_MISS`/`PATIENCE_PIVOT`·`branchSuggestions`) + 기각 패치 `patches/<nodeId>.patch` 보존 |
| **3** | **DeepMind `AlphaEvolve`** | 경량 탐색 ↔ 플래그십 돌파의 비대칭 모델 운용과 100% 결정론적 검증기 승격 전제 | `evaluation.requireDeterministicGain: true` 기본 강제(`deterministicScore` 누락 시 `totalScore` 자동 복제 금지) + `Hydrogen/Neon` ↔ `Neon XHigh/Carbon` 이원 운용 |
| **4** | **Stanford DSPy `GEPA`** | 단순 점수가 아닌 실패 궤적 텍스트 부검 기반 규칙 진화 + 세부 지표 파레토 전선 | [`rsi-reflect.mjs`](./src/rsi-reflect.mjs) LLM `0토큰`·네트워크 `0회` 사전순 Union-Find(`Jaccard >= 0.6`, 반감기 14일) 군집화, `splitSalt` 70/30 격리 Holdout 대기열 |
| **5** | **Anthropic & `RRSI`** | 이종 모델 가문 적대적 교차 검증 + 프롬프트/스킬 비대화 억제 압축 게이트 | `Gemini 4 ↔ Claude 5.5` 반전 교차 감사 + `evaluateCompressionGate`(`SOUL.md` 영구 제외, `SKILL.md` `12288B/250줄`·`MEMORY.md` `3000B/40줄`, 80% 포화 1-in-1-out, 5-gram 중복 차단) |

### 3계층 RSI 운영 루프

1. **Layer 1 — Inner Loop ([`rsi-runner.mjs`](./src/rsi-runner.mjs) 무인 등반)**: 링크 자식 워크트리(`rsi/*` 브랜치)에서 `bwrap` 커널 격리 변이 어댑터(`patch-json` / `command` / `agent-cli`)를 실행하고, 2단계 분리 평가(`Train` 개선 및 계약 내 `evaluation.holdout` 구성 시 회차·누적 하락폭이 `budget.holdoutTolerance`(기본값 `0`)·`budget.cumulativeHoldoutTolerance`(생략 시 `budget.holdoutTolerance` 상속 — 둘 다 생략 시 모두 `0`으로 비회귀 강제, 회차 허용치만 양수로 지정하면 누적 허용치도 해당 값을 따름) 이내)와 결정론적 점수 이득(`evaluation.requireDeterministicGain: true` 기본값 · 계약에서 `false` 해제 가능, `> 0` 순증 필수) 조건을 모두 충족한 변경만 `KEEP`(단일 CAS 커밋 승격)합니다. 하나라도 위반하면 즉시 `git reset --hard`로 `safeSha`에 원복(`REVERT`)하며 기각 패치는 아카이브에 보존합니다.
2. **Layer 2 — Middle Loop ([`rsi-reflect.mjs`](./src/rsi-reflect.mjs) 주간 실패 부검·Holdout 대기열·압축 게이트)**: `decision-arbiter` 원장(PR 식별 5변종)·`taste-ledger.jsonl`·`rsi` 원장(보안 가드 위반 9종은 `securityClusters`로 분리)·GitHub 리뷰/CI 스냅샷을 0-토큰 결정론 군집화해 격리 대기열(`holdout-candidates.jsonl`, 소유자 승인 전 봉인 승격 금지)과 `check-budget` RRSI 압축 게이트로 연결합니다.
3. **Layer 3 — Outer Loop (`rsi-ledger/2` DGM 계통수·패치 아카이브)**: `run_end.branchSuggestions`와 `patches/<nodeId>.patch`를 토대로 유망 Stepping Stone에서 새 자식 워크트리를 분기해 후속 등반을 이어가며, `verify` 통과 및 실증 개선이 입증된 최종 결과만 `orca-optimizer`가 Draft PR로 제안하고 `dev-reviewer`가 이종 가문 감사합니다.

### 4대 보안 불변식 (Adversarial Security Invariants)

1. **`bwrap` `$HOME`·`/run` 기본 `--tmpfs` 은닉 + 최후미 비밀 봉인**: `HOME`/`os.homedir`/`os.userInfo().homedir` 합집합과 `/tmp`, `/run`, `/var/run`, `/var/tmp`, `/mnt/data/tmp`, 호스트 `TMPDIR`을 기본 `--tmpfs`로 백지화하고 최소 툴체인 Allowlist만 `--ro-bind` 복원한 뒤, 5단계 마운트 **맨 마지막**에 Holdout·비참조 동결 파일·비노출 Git 경로(`hidePaths`)를 봉인합니다.
2. **단일 `argv` 영구 금지 & 2단계 물리 분리 평가 강제**: 단일 명령 평가 모드는 `SINGLE_COMMAND_EVAL_FORBIDDEN`(종료 코드 `2`)으로 영구 차단하며, **`subject`**(무Git·무Holdout·참조 동결 파일 단위 `--ro-bind`) → 호스트 `0444` `{CAPTURE_FILE}` → **`scorer`**(워크트리 `--tmpfs` 완전 비가시·동결 부트스트랩 비공개 fd 3 + 256-bit `nonce` 봉투) 2단계 분리만 허용합니다.
3. **`safeSha` 기준 전용 인덱스 단일 CAS 승격 & 제어면 변조 즉시 격리**: `HEAD !== safeSha` 커밋 우회(`HEAD_MOVED_BY_MUTATOR`)와 평가 후 TOCTOU(`CHANGESET_DRIFT_AFTER_EVAL`)를 차단하고, 전용 임시 인덱스(`GIT_INDEX_FILE`) `write-tree` + `PREPARE` WAL `fsync` → 단일 CAS `git update-ref`로만 승격합니다. `.git` 제어면 변조(`GIT_CONTROL_TAMPERED`)나 미백업 `.gitignore` 훼손(`IGNORED_TREE_CORRUPTED`) 감지 시 파괴적 `revertTo`를 절대 호출하지 않고 즉시 비복구 격리 중단합니다(종료 코드 `3`).
4. **`SOUL.md` 영구 제외 & 80% 포화 1-in-1-out `Compression Gate`**: `SOUL.md` / `*.SOUL.md` 자율 수정은 경로 우회 포함 영구 차단(`SOUL_MD_HARD_GATE`)되며, `SKILL.md`(`12288B/250줄`)·`MEMORY.md`(`3000B/40줄`)가 **80% 포화**에 도달하면 `netBytes <= 0` 1-in-1-out(`SATURATION_1_IN_1_OUT_REQUIRED`) 및 신규 5-gram 중복률 `> 0.5`·무효율 순증을 Hard Gate로 차단합니다.

### 실전 검증 하이라이트

| 실증 케이스 | 실행 조건 및 격리 검증 | 실측 점수 개선 결과 |
| --- | --- | --- |
| **실전 파일럿 등반 — `standard-web-docker` 라우팅 프로파일** ([`examples/rsi/pilot-web-profile/program.md`](./examples/rsi/pilot-web-profile/program.md), PR #5 `master` 병합) | `bwrap` 커널 샌드박스 + `patch-json` 무네트워크 + `subject`/`scorer` 2단계 분리 + 5차 이종 교차 감사 (`profiles/standard-web-docker.json`, `rsi-runner verify` `ok: true`) | **`Git 공개 Train 144건 52.78 → 100.0`** (원시 `52.7778 → 100`, `KEEP 4 / REVERT 0`) / **`로컬 봉인 Holdout 20건 50.0 → 100.0`** *(저장소 외부 비공개 봉인 세트 기준)* |
| **Quickstart 스타터 등반 E2E** ([`examples/rsi/`](./examples/rsi/README.md)) | `bwrap` 커널 샌드박스 + `patch-json` 무네트워크 + `subject`/`scorer` 2단계 분리 ([`tests/rsi-docs-examples.test.mjs`](./tests/rsi-docs-examples.test.mjs) `docs-rsi-5` 자동 E2E 검증, `lock → run → verify(ok: true) → digest`) | **`Train 80.3 → 99.08`** / **`Holdout 77.28 → 98.90`** (`KEEP 1건`, 원시값 `99.076` / `98.896`) |

---

## 3. 상세 문서 & 스타터 예제 네비게이션 (`docs/` · `examples/`)

| 문서 / 예제 | 핵심 내용 및 추천 독자 |
| --- | --- |
| 📦 **[신규 시스템 전체 설치 및 부트스트랩 가이드 (`docs/INSTALLATION_GUIDE.md`)](./docs/INSTALLATION_GUIDE.md)** | 새 PC·서버 최초 설치, `scripts/install.mjs` 멱등 부트스트랩, 봇 생성·`SOUL.md` 주입, `doctor` 진단 |
| 📐 **[아키텍처 및 핵심 설계 명세 (`docs/ARCHITECTURE.md`)](./docs/ARCHITECTURE.md)** | HOTL 4대 운영 철학, 판단(System One) vs 결정(코드 진리표) 분리, `eval-harness` 수식, 컨텍스트 위생 규약 |
| ⚡ **[RSI 실전 빠른 사용 가이드 (`docs/RSI_QUICK_USAGE.md`)](./docs/RSI_QUICK_USAGE.md)** | Orca 채팅 복붙 프롬프트 3종, 신규 프로젝트 3가지 준비물, `rsi-runner`/`rsi-reflect` 표준 CLI 복붙 레시피, 주간 반성·타깃 기준 |
| 🔄 **[실전 RSI 종합 가이드 · 보안 위협 모델 · 운영 플레이북 (`docs/RSI_GUIDE_AND_PLAYBOOK.md`)](./docs/RSI_GUIDE_AND_PLAYBOOK.md)** | 글로벌 5대 패턴, 적대적 감사 4대 위협 원장, `rsi-program/1` 전체 스키마, `rsi-runner`/`rsi-reflect` CLI 및 복구 매뉴얼 |
| 🧪 **[복사 즉시 실행 RSI 스타터 예제 세트 (`examples/rsi/README.md`)](./examples/rsi/README.md)** | `program.example.md` · `propose-weights-patch.mjs` · 2단계 `run-subject.mjs`/`score-subject.mjs` 5분 로컬 Quickstart |
| 🛠️ **[CLI 및 프로그래밍 API 상세 레퍼런스 (`docs/CLI_AND_API_REFERENCE.md`)](./docs/CLI_AND_API_REFERENCE.md)** | 22종 실행 모듈의 전체 CLI 서브커맨드·플래그, 입출력 JSON 스키마, 종료 코드 및 Node.js ESM Export 명세 |
| 🧹 **[컨텍스트 정화 의도 선언문 & 1단계 상세 스펙 (`docs/intent/context-hygiene.md` · `docs/plans/context-hygiene-spec.md`)](./docs/plans/context-hygiene-spec.md)** | [의도 선언문](./docs/intent/context-hygiene.md) · Q4 기준선 · `CH001`~`CH009`/`CM001`~`CM003` 규칙 · `G1`~`G7` 가드 · `claude-mem` 재주입 차단 · 2단계 조건부 RSI 계약 |
| 🧭 **[OAuth 모델 어드바이저 의도 선언문 & 상세 스펙 (`docs/intent/model-advisor.md` · `docs/plans/model-advisor-spec.md`)](./docs/plans/model-advisor-spec.md)** | [의도 선언문](./docs/intent/model-advisor.md) · OAuth 전용 필터링 · Artificial Analysis 평가 · `triage-router` Fail-Safe 오버레이(`applyModelAdvisorReviewOverlay`) · `STANDARD_CORE_BOTS` 등록 |
| 🏭 **[`생성봇` 특수 자동화 봇·봇 그룹 팩토리 의도 선언문 & V1 스펙 (`docs/intent/special-bot-factory.md` · `docs/plans/special-bot-factory-spec.md`)](./docs/plans/special-bot-factory-spec.md)** | [의도 선언문](./docs/intent/special-bot-factory.md) · Track 1(Q4 개발)/Track 2(외부 저장소 정적 분석·독창적 주제) · 영구 절대선 2개 + `L2` 기본 자율 · 1턴 동시 발행 · `dev-core` 위임 경계 |
| 🚀 **[신규 프로젝트 온보딩 및 실전 운영 플레이북 (`docs/ONBOARDING_AND_PLAYBOOK.md`)](./docs/ONBOARDING_AND_PLAYBOOK.md)** | 범용 `dev-*` 10초 즉시 온보딩, 3/5/6봇 프로파일 커스터마이징, 기능 개발·Track A·Taste·RSI 4대 운영 시나리오 및 쿼터 폴백 |
| 📈 **[`gon-stock03` 금융 도메인 실전 적용 및 상세 사용 매뉴얼 (`docs/GON_STOCK03_GUIDE.md`)](./docs/GON_STOCK03_GUIDE.md)** | 장전 브리핑·리플레이 스칼라 채점(`gon-stock03-eval`), 장후 결정론 동기화(`post-close-sync`), KIS·원장 보호 경계 |
| 🧠 **[Orca 다중 봇 모델 정밀 분석 및 최적 선택 가이드 (`docs/MODEL_SELECTION_GUIDE.md`)](./docs/MODEL_SELECTION_GUIDE.md)** | `Antigravity` 현역 19종 모델 카탈로그, 2원 독립 쿼터 버킷, 실측 트랜스크립트 통계, 역할별 최적 모델 및 안전 폴백 체인 |

---

## 4. 디렉터리 및 22종 실행 모듈 · 12종 템플릿 · 21개 테스트 스위트 구조

```text
gon-orca-bots/
├── README.md                              # 프로젝트 개요 · 아키텍처 · 3계층 RSI · 문서 네비게이션 · 빠른 시작
├── package.json                           # ESM 패키지 · 18개 CLI(bin) · install/doctor/test 스크립트 (외부 의존성 0개)
├── .project-atlas/                        # 프로젝트 구조·진화·의사결정 분할 원본(v2; dist/ 산출물은 .gitignore 제외)
├── scripts/
│   └── install.mjs                        # 다중 계정($HOME) 멱등 부트스트랩 설치 · SOUL/스킬 주입 · doctor 진단기 (8개 핵심 봇)
├── docs/                                  # 종합 설계·설치·RSI 빠른/종합·CLI/API·온보딩·금융·모델·컨텍스트 정화·어드바이저 가이드
│   ├── INSTALLATION_GUIDE.md              # 신규 시스템 전체 설치 및 부트스트랩 가이드
│   ├── ARCHITECTURE.md                    # 4대 철학 · 결정론 진리표 · 평가 수식 · 컨텍스트 위생 설계 명세
│   ├── RSI_QUICK_USAGE.md                 # RSI 실전 빠른 사용 가이드 (복붙 프롬프트 · 3가지 준비물 · 표준 CLI 레시피)
│   ├── RSI_GUIDE_AND_PLAYBOOK.md          # 실전 RSI 종합 가이드 · 적대적 위협 모델 · 운영 플레이북
│   ├── CLI_AND_API_REFERENCE.md           # 22종 실행 모듈 CLI 옵션 및 ESM API 상세 레퍼런스
│   ├── ONBOARDING_AND_PLAYBOOK.md         # 신규 프로젝트 온보딩 및 4대 실전 운영 시나리오
│   ├── GON_STOCK03_GUIDE.md               # gon-stock03 금융 도메인 실전 적용 매뉴얼
│   ├── MODEL_SELECTION_GUIDE.md           # Antigravity 현역 19종 모델 분석 · 2원 쿼터 · 역할별 선택 기준
│   ├── intent/context-hygiene.md          # Item #313 컨텍스트 정화 의도 선언문 (Q2~Q4 기준선 · 제약 · 비목표)
│   ├── intent/model-advisor.md            # Item #593 OAuth 모델 어드바이저 의도 선언문
│   ├── intent/special-bot-factory.md      # 생성봇 특수 자동화 봇·봇 그룹 팩토리 확장 의도 선언문
│   ├── plans/context-hygiene-spec.md      # context-hygiene 1단계 상세 스펙 (규칙·가드·경로 감옥·일일 gate·2단계 계약)
│   ├── plans/model-advisor-spec.md        # model-advisor 1·2단계 상세 스펙 (OAuth 수집·AA 점수화·triage-router PR-B 연동)
│   └── plans/special-bot-factory-spec.md  # 생성봇 특수 자동화 봇·봇 그룹 팩토리 V1 상세 스펙 (2-Track · L2 기본 · dev-core 위임)
├── examples/
│   └── rsi/                               # 복사 즉시 실행 RSI 스타터 및 실전 파일럿 예제 세트
│       ├── README.md                      # 스타터 구조 설명 및 단계별 로컬 E2E 가이드
│       ├── program.example.md             # rsi-program/1 표준 계약 예제 (2단계 subject+scorer · patch-json)
│       ├── propose-weights-patch.mjs      # 무네트워크 순수 Node.js patch-json 변이 제안기 예제
│       ├── eval/
│       │   ├── run-subject.mjs            # Stage 1 subject: 읽기 전용 워크트리 후보 실행 (무Git·무Holdout)
│       │   └── score-subject.mjs          # Stage 2 scorer: 무워크트리 격리 채점 및 단일 JSON 출력
│       └── pilot-web-profile/             # PR #5 실전 등반 완료 예제 (program.md · proposer · eval · train 144건)
├── profiles/                              # 도메인·규모별 트리아지 및 RSI 가드레일 프로파일 (4종)
│   ├── standard-web-docker.json           # React/Next + Docker + 운영 서버 배포형 표준 풀스택 프로파일
│   ├── minimal-3bot.json                  # CLI · 라이브러리 · 소형 백엔드 3봇 경량 프로파일
│   ├── gon-stock03.json                   # gon-stock03 금융 도메인 트리아지 프로파일 (KIS·원장 경계)
│   └── gon-stock03-rsi.json               # gon-stock03 RSI 전용 Scope/Budget 가드레일 프로파일
├── src/                                   # 외부 의존성 0개 순수 Node.js 실행 모듈 (22종 · os.homedir & realpathSync 호환)
│   ├── project-registry.mjs               # Zero-Exec 다중 언어 스택 스캐너 · SQLX_OFFLINE 격리 · 군단 매핑
│   ├── triage-router.mjs                  # 프로파일 기반 동적 트리아지 라우터 (model-advisor Fail-Safe 오버레이 · Author-Agent 가문 판별)
│   ├── model-advisor.mjs                  # 로컬 OAuth 모델·할당량·Artificial Analysis 평가 수집 및 최적 모델 추천 CLI
│   ├── universal-eval.mjs                 # 범용 TS/Rust/Docker 스칼라 평가기 & Compose 15종 루프백·볼륨 정적 검증기
│   ├── decision-gate.mjs                  # 의사결정 위원회 Stage 1 게이트 (원장 캐시 격리 · 비금융/비보안 FAST_TRACK 단락)
│   ├── arbiter-eval.mjs                   # 의사결정 위원회 Stage 3 블라인드 합의 판정기 (case_id 결속 · 월별 원장 기록)
│   ├── taste-ledger.mjs                   # 2단계 계층형(global -> project) 안목 원장 (locked 보호 · disabled 툼스톤)
│   ├── eval-harness.mjs                   # Hard Gate x 결정론 지표 x Jev 확률 통합 스칼라 채점 코어 (SHA-256 잠금)
│   ├── rsi-climber.mjs                    # Keep-or-Revert 등반 코어 엔진 (DI 가드 · 누적 Holdout · CAS 커밋)
│   ├── rsi-guard.mjs                      # Git 하드닝 · 변경집합 TOCTOU · 제어면/ignored 복원 · 6필드 비식별 가드
│   ├── rsi-exec.mjs                       # bwrap 커널 샌드박스 · 프로세스 그룹 종료 · patch-json/command/agent-cli 어댑터
│   ├── rsi-program.mjs                    # rsi-program/1 계약 파서 · 신뢰 SHA 3면 잠금 · 2단계 평가 강제 · 계통 원장 v2
│   ├── rsi-runner.mjs                     # 무인 RSI 드라이버 CLI (lock / run / verify / recover / digest)
│   ├── rsi-reflect.mjs                    # 0-토큰 실패 부검 Union-Find · 격리 Holdout 대기열 · RRSI 압축 게이트 CLI
│   ├── automation-precheck.mjs            # ci-failed · pr-opened · 주간 무변경 드리프트(--repo) · KRX 거래일(--calendar-file · --holidays-file) 사전 검사기
│   ├── gon-stock03-eval.mjs               # gon-stock03 장전 브리핑 & morning-replay 스칼라 평가 어댑터
│   ├── token-audit.mjs                    # 실시간 0-토큰 실효 비용 · MEMORY.md 3KB · 결정 원장 중복 위생 감사기
│   ├── context-hygiene.mjs                # 0-토큰 컨텍스트 모순 탐지 · 로컬 교체안 · 라벨링 큐 · 일일 gate CLI
│   ├── post-close-sync.mjs                # gon-stock03 장후 시세·마스터 동기화 및 조건부 장후 마감 기록 헬퍼
│   ├── project-atlas.mjs                  # 프로젝트 구조·진화·의사결정 아틀라스 통합 CLI (validate/render/query/audit/backfill)
│   ├── project-atlas-core.mjs             # 분할 스키마 v2 · P0 공개 보안 검증기 · 2KB AI 기억 슬라이스 · 4규칙 드리프트 엔진
│   └── project-atlas-viewer.mjs           # 외부 의존성 0개 4뷰 인터랙티브 한국어 SVG·타임라인·의사결정 HTML 뷰어
├── templates/                             # 표준 봇 SOUL(8종) 및 운영·감사 SKILL(4종) 템플릿 (총 12종)
│   ├── bot-factory.SOUL.md                # 생성봇 표준 지침 (Track 1 개발 온보딩 + Track 2 특수 자동화 봇·봇 그룹 팩토리)
│   ├── dev-orchestrator.SOUL.md           # 범용 총괄 봇 표준 지침
│   ├── dev-core.SOUL.md                   # 범용 백엔드·Rust·Docker·문서 구현 봇 표준 지침
│   ├── dev-ui.SOUL.md                     # 범용 프론트엔드·4중 브라우저 격리 봇 표준 지침
│   ├── dev-reviewer.SOUL.md               # 범용 이종 가문 교차 감사 봇 표준 지침 (CI 부재 오프라인 검증 포함)
│   ├── orca-optimizer.SOUL.md             # 교차 프로젝트 스칼라 채점 · RSI 등반 · 주간 실패 반성·위생 전담 봇 지침
│   ├── decision-arbiter.SOUL.md           # 네임스페이스 의사결정 위원회 봇 지침
│   ├── model-advisor.SOUL.md              # 로컬 OAuth·할당량·Artificial Analysis 어드바이저 경량 봇 지침
│   ├── gon-orca-bots.SKILL.md             # 22종 모듈 통합 운영 전역 스킬 (RRSI 압축 예산 준수)
│   ├── multi-bot-factory.SKILL.md         # 다중 봇 팩토리 토폴로지 설계·온보딩 스킬
│   ├── pr-review-checklist.SKILL.md       # 범용 TS/Rust/SQL/Docker PR 감사 체크리스트 스킬
│   └── bug-reproduction.SKILL.md          # 최소 재현 테스트 선행 디버깅 스킬
└── tests/                                 # 단위 · 통합 · 적대적 보안 · E2E 테스트 스위트 (21파일)
    ├── install-bootstrap.test.mjs         # 임시 HOME 2회 멱등 설치 · --with-tts 격리 env · model-advisor 등록 · ARBITER 폐포 검증 (14종)
    ├── v2-multi-project.test.mjs          # 4종 표기 · 슬러그 보안 · 복합 스택 · Q4 군단 매핑 · Compose 15종 검증 (9종)
    ├── triage-router.test.mjs             # 단독 Gemini 4 · Author-Agent 가문 판별 · 3단계 리뷰 분기 · ReDoS/SSOT Fail-Closed (30종)
    ├── model-advisor.test.mjs             # OAuth 필터링 · AA 평가/점수화 · SSRF/경로감옥 · resetTime/opencode 슬러그 회귀 (18종)
    ├── model-advisor-integration.test.mjs # triage-router Fail-Safe 오버레이(usage_limit/billing_error/정책 해금/CLI 플래그) (4종)
    ├── decision-arbiter.test.mjs          # 의사결정 게이트 · FAST_TRACK 단락 · 합의 판정 · 원장 캐시 · 사건 결속 (17종)
    ├── hotl-rsi.test.mjs                  # Taste 원장 · Eval Harness · RSI 해킹/과적합 차단 (8종)
    ├── rsi-adversarial.test.mjs           # 적대적 Git 커밋 우회 · TOCTOU · ignored 오염 · 제어면 변조 격리 (12종)
    ├── rsi-runner.test.mjs                # 2단계 평가 강제 · fd 3 nonce · bwrap 무Git 격리 · CAS · recover (9종)
    ├── rsi-reflect.test.mjs               # 0-토큰 결정론 군집 · Holdout 대기열 · RRSI 압축 게이트 (4종)
    ├── rsi-docs-examples.test.mjs         # 스타터 예제 계약/평가 · rsi-runner E2E · SKILL 압축 · 문서 링크/CLI 정합성 (6종)
    ├── pilot-routing-parity.test.mjs      # standard-web-docker 실전 RSI 등반 채점기·라우터 동치 및 경계 반례 검증 (7종)
    ├── automation-precheck.test.mjs       # ci-failed · pr-opened · KRX 휴장일(--holidays-file 포함) & 주간 드리프트 사전 검사 (8종)
    ├── gon-stock03-eval.test.mjs          # gon-stock03 브리핑 · 리플레이 · RSI 통합 (3종)
    ├── post-close-sync.test.mjs           # 장후 결정론 동기화 · 조건부 morning/close · 기본 limit=35/maxWaitMs=180s · 경계 1ms 폴링 · 타임아웃 클램핑 · API 범위 검증 (16종)
    ├── token-audit.test.mjs               # 세션 파서 및 MEMORY · 원장 위생 감사 (3종)
    ├── context-hygiene.test.mjs           # CH001~CH009·CM001~CM003·G1~G7·3단계 CH002-SOUL·PR-B 통합 해소 검증 (49종)
    ├── pipeline-6bottlenecks.test.mjs     # 6대 병목 최적화 · 기상 handoff · Orchestrator/CH002 SOUL 정합성 검증 (4종)
    ├── ci-workflow.test.mjs               # GitHub Actions Node 20/22 CI 워크플로 정적 검증 (4종)
    ├── project-atlas.test.mjs             # P0 공개 보안 차단 · 결정론 compile/render · 2KB query · 드리프트 4규칙 · gon-stock03 확장 (10종)
    └── special-bot-factory.test.mjs       # 생성봇 2-Track·영구 절대선·L2 기본·RRSI 예산·install/doctor·context-hygiene 회귀 검증 (5종)
```

---

## 5. 빠른 시작 & 핵심 CLI 레시피 (Quick Start)

### ① 부트스트랩 설치 · 상태 진단 · Linux 음성 브리핑 연동 · 전체 테스트

```bash
# 로컬 런타임(~/.local/opt/gon-orca-bots, ~/.local/opt/decision-arbiter) 및 전역 스킬 멱등 설치
npm --prefix ~/orca/projects/gon-orca-bots run install:system

# [Linux 전용 선택] 신규 장비에 orca-chat-tts 음성 브리핑(화자 호칭 포함)까지 원클릭 자동 연동
# - 사전 요구사항(음성 출력): sudo apt install -y ffmpeg  (ffplay 제공)
# - ~/dev/orca-chat-tts 자동 클론·install.sh 배포 + bot-voices on(화자 호칭 기본 on-change, 180초 쿨다운)
npm --prefix ~/orca/projects/gon-orca-bots run install:with-tts
# 또는 직접 CLI 실행: node ./scripts/install.mjs --with-tts [--tts-repo <URL|경로>] [--tts-dir <경로>] [--tts-skip-venv]

# 읽기 전용 설치 정합성·심볼릭 링크·22종 모듈 해시·봇 상태 진단 (헤드리스 서버 호환)
npm --prefix ~/orca/projects/gon-orca-bots run doctor

# [Linux 전용] orca-chat-tts 훅·GEMINI 마커·botVoices·ffplay까지 포함해 실패 여부 판정 진단
npm --prefix ~/orca/projects/gon-orca-bots run doctor:with-tts

# 전체 단위·통합·적대적 보안·E2E 테스트 실행 (외부 npm 패키지 불필요)
npm --prefix ~/orca/projects/gon-orca-bots test
```

### ② 무실행 스택 스캔 · 동적 트리아지 라우팅 · Docker Compose 정적 검사

```bash
# 임의 프로젝트 Zero-Exec 스택·경로 규칙·오프라인 verifyCommands 추출
node ~/.local/opt/gon-orca-bots/project-registry.mjs scan \
  --repo ~/orca/projects/gon-orca-bots --compact

# 명시 프로젝트 기반 결정론 트리아지 라우팅 (PR 경로 단락 · model-advisor Fail-Safe 오버레이)
node ~/.local/opt/gon-orca-bots/triage-router.mjs \
  --require-explicit-project --compact \
  --state '{"repo":"krdn/orca-chat-tts","event":"pr_opened","files":["bin/orca-tts"]}'
# (오버레이 생략: --no-advisor / 격리 홈·오프라인: --advisor-home <dir> --advisor-offline)

# 로컬 OAuth 모델·할당량·Artificial Analysis 스냅샷 수집 및 PR 리뷰 최적 모델 추천
node ~/.local/opt/gon-orca-bots/model-advisor.mjs collect --write-summary --compact
node ~/.local/opt/gon-orca-bots/model-advisor.mjs recommend \
  --task pr_review --risk high --author-agent "antigravity|gemini-4-carbon-high" --compact

# Docker Compose 15종 루프백(127.0.0.1/::1) 바인딩 및 DB 호스트 볼륨(./data, ./volumes) 정적 검사
node ~/.local/opt/gon-orca-bots/universal-eval.mjs compose-check \
  --repo <프로젝트경로> --compact
```

### ③ 커널 샌드박스(`bwrap`) 무인 RSI 등반 (`lock` · `run` · `verify` · `recover` · `digest`)

```bash
# 1) Linux bubblewrap 커널 샌드박스 가용성 점검
node ~/.local/opt/gon-orca-bots/rsi-exec.mjs --detect-sandbox

# 2) 신뢰 커밋 blob 3면 잠금 및 계약 검증 (링크 자식 워크트리 · rsi/* 브랜치 필수)
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs lock \
  --worktree <링크자식워크트리> \
  --program-ref HEAD:examples/rsi/program.example.md \
  --compact

# 3) 사전 점검(--dry-run) 후 실제 무인 등반 실행
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs run \
  --worktree <링크자식워크트리> \
  --program-ref HEAD:examples/rsi/program.example.md \
  --holdout-dir ~/.local/state/gon-orca-bots/sealed/<프로젝트>-holdout \
  --dry-run --compact

node ~/.local/opt/gon-orca-bots/rsi-runner.mjs run \
  --worktree <링크자식워크트리> \
  --program-ref HEAD:examples/rsi/program.example.md \
  --holdout-dir ~/.local/state/gon-orca-bots/sealed/<프로젝트>-holdout \
  --compact

# 4) 사후 무결성 검증(verify), 중단 런 읽기 전용 복구 판별(recover), 3줄 성적표 생성(digest)
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs verify \
  --run-dir ~/.local/state/gon-orca-bots/rsi/<runId> \
  --worktree <링크자식워크트리> --compact

node ~/.local/opt/gon-orca-bots/rsi-runner.mjs recover \
  --run-dir ~/.local/state/gon-orca-bots/rsi/<runId> \
  --worktree <링크자식워크트리> --compact

node ~/.local/opt/gon-orca-bots/rsi-runner.mjs digest \
  --run-dir ~/.local/state/gon-orca-bots/rsi/<runId> \
  --label "<작업라벨>"
```

### ④ 주간 0-토큰 실패 부검 · RRSI 문서 압축 예산 검사 · 토큰 위생 감사

```bash
# 1) 다중 원장(decisions · taste-ledger · rsi) 0-토큰 실패 군집화 및 격리 Holdout 대기열 생성
node ~/.local/opt/gon-orca-bots/rsi-reflect.mjs summarize \
  --as-of 2026-12-01T09:00:00+09:00 \
  --project krdn/gon-orca-bots \
  --decisions-dir ~/.orca/bots/decision-arbiter/memory/decisions \
  --taste-ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl \
  --rsi-dir ~/.local/state/gon-orca-bots/rsi \
  --split-salt-file ~/.local/state/gon-orca-bots/sealed/split.salt \
  --out-holdout-queue ~/.local/state/gon-orca-bots/reflect/holdout-candidates.jsonl \
  --compact

# 2) SKILL.md / MEMORY.md 패치 전 RRSI 압축 게이트 검증 (SOUL.md 영구 차단 · 80% 포화 1-in-1-out)
git show master:templates/gon-orca-bots.SKILL.md > /tmp/before-skill.md
node ~/.local/opt/gon-orca-bots/rsi-reflect.mjs check-budget \
  --path templates/gon-orca-bots.SKILL.md \
  --before-file /tmp/before-skill.md \
  --after-file templates/gon-orca-bots.SKILL.md \
  --compact
rm -f /tmp/before-skill.md

# 3) 최근 7일 0-토큰 실효 비용 · MEMORY.md(3KB) · 결정 원장 위생 감사
node ~/.local/opt/gon-orca-bots/token-audit.mjs --days 7 --compact
```

---

## 6. 상시 이벤트 감시 & 주간 자동화 운영 · Hard Gate 원칙

### 상시 이벤트 감시 3종 & 주간 통합 감사 자동화

GitHub 이벤트 자동화는 `in=workspace`(계정 전체 기동) 대신 **명시 저장소 ID 허용목록**(`github:<설치ID>:<저장소ID>`)으로 대상 저장소를 분리해 불필요한 **이중 발화(Double-Wake) `0건`**과 상시 유휴 토큰 `0`을 유지합니다.

| 구분 | 트리거 / 스케줄 (KST) | 담당 봇 | 실행 방식 및 0-토큰 보호 |
| --- | --- | :---: | --- |
| **PR 오픈 감지** | `github.pr_opened` *(저장소 ID 허용목록 · `gon-stock03` 포함)* | `dev-reviewer` | `automation-precheck.mjs pr-opened`로 종료(`CLOSED`/`MERGED`)·기감사 `headRefOid` 0-토큰 스킵. 유일한 최초 PR 감사 트리거로 **3단계 리뷰 사다리**(① 1순위 Antigravity 3P 일반 `claude-sonnet-5-5-high` / 고위험 `claude-opus-5-5-high`, `3p-weekly < 0.25` 강등, `<= 0.05` 전환 → ② 2순위 3P 소진 시 비상 이종 `codex` `gpt-6.2-sol` `effort: medium`, 5h `<= 0.30` 차단, `gpt-6.3-astra` 금지 → ③ 3순위 `gemini-4-carbon-high` [`Carbon` 작성 시 `gemini-4-neon-xhigh` 반전] `fallbackReviewWorker` + Track A/소유자 확인 가드, 1R `PASS`·R2 증분 델타) 감사 후 기상 `--type handoff` 1회 보고 |
| **CI 실패 감시** | `github.ci_failed` *(저장소 ID 허용목록)* | `dev-core` | `automation-precheck.mjs ci-failed` Fail-Closed 가드(활성 `working` 워커·유효 `watch-pr` 보유 비기본 브랜치만 `SKIP`, 고아·기본 브랜치 `RUN`) + `Hydrogen (Medium)` 초동 분류 후 제품 코드 결함만 단독 `Gemini 4` 격리 워커로 분기 |
| **보안 경보 감시** | `github.security_alert` *(저장소 ID 허용목록)* | `dev-reviewer` | Dependabot · Code Scanning · Secret Scanning 경보 심각도와 영향 범위를 분석해 `dev-orchestrator`에 기상 `--type handoff` 1회 보고(기존 Item 중복 시 `NO_REPLY`) |
| **멀티프로젝트 주간 토큰·원장·Compose·RSI 반성·컨텍스트 정화 감사** | 매주 월요일 `07:45` | `orca-optimizer` | 자동화 카드의 `token-audit` 기반 `--precheck`가 최근 7일 활성 세션·RSI 이력·위생 경고를 사전 검사해 모두 없을 때 0-토큰 스킵(`exit 1`). 실행 시 `token-audit` · `MEMORY.md` 3KB · 결정 원장 중복 · Compose 정적 드리프트 · `rsi-reflect` 주간 실패 부검 · `context-hygiene` ⑥단계 주간 감사를 일괄 점검 |
| **일일 `critical` 컨텍스트 정화 게이트** | 매일 `08:05` | `orca-optimizer` | `context-hygiene.mjs gate` precheck로 새 `critical` 또는 해소 지문 정리(`prune`) 필요 시에만 기동(이상이 없으면 0-토큰 스킵) |

*(참고: [`src/automation-precheck.mjs`](./src/automation-precheck.mjs) 모듈은 `ci-failed`·`pr-opened` 이벤트 사전 검사, 주간 코드·`.project-map` 무변경 드리프트(`--mode weekly-ops-drift`), KRX 거래일(`--mode krx-trading-day`, `--calendar-file`·`--holidays-file` 옵션으로 구형 단일/신형 2파일 달력 지원) 사전 검사를 담당하며, 금융 도메인 전용 평일 장전·장후 스케줄 5종 구성은 [`docs/GON_STOCK03_GUIDE.md`](./docs/GON_STOCK03_GUIDE.md)를 참조하세요.)*

### 소유자 사전 승인 필수 Hard Gate 원칙

아래 행위는 어떤 자동화·워커·RSI 러너도 자율 실행할 수 없으며, 반드시 **소유자의 명시적 승인**을 거쳐야 합니다.

- **`main` / `master` 브랜치 병합 및 강제 푸시**: 모든 구현·RSI 결과물은 격리 자식 워크트리와 초안(Draft) PR로만 제안합니다(`rsi-runner` 내부는 원격 `push`·PR 생성 자체 영구 금지).
- **운영 서버(`192.168.0.5`) 배포 · Docker 컨테이너 재기동 · `0.0.0.0` 포트 개방 · 운영 DB 마이그레이션/초기화**: 모든 빌드·테스트 검증은 `SQLX_OFFLINE=true` 및 민감 환경변수 제거 오프라인 격리 환경에서만 수행합니다.
- **KIS 실거래 · 주문/정정/취소 · 전략 기동 · `4303`/`4304` 운영 반영 · SQLite 원장 초기화**: `/tmp/gon-stock03-kis.lock` 단일 세션 잠금과 금융 도메인 보호 경계를 영구 유지합니다.
- **로컬 런타임 재배포(`npm run install:system`) 및 봇 영혼(`SOUL.md`) 덮어쓰기(`npm run install:souls`)**: 원격 PR 병합 승인과 분리된 별도 승인 단계이며, `SOUL.md`는 RSI·압축 게이트에서 영구 제외됩니다.
- **외부 봉인 Holdout 정답셋 갱신 및 무인 RSI `agent-cli` 상시 스케줄 승격**: `rsi-reflect`가 추출한 `holdout-candidates.jsonl`은 소유자 검수 전 봉인 디렉터리로 자동 승격하지 않습니다.
