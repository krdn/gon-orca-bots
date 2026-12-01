# gon-orca-bots (v2.1.2)

Orca 다중 에이전트 환경을 위한 **멀티프로젝트 물리 분리형 자율 에이전트 오케스트레이션 · 이종 가문 교차검증 · 다중 언어(TS/Rust/Docker) 스칼라 정량 평가 · 재귀적 자가 개선(RSI) 코어 프레임워크**입니다.

`Claude Opus 5.5` × `GPT-6.2 Astra` 적대적 블라인드 교차 검토 합의를 통해 **비금융 전 프로젝트 범용 중립 4봇(`dev-orchestrator · dev-core · dev-ui · dev-reviewer`, `ops: null → dev-core` 자동 폴백)**, **금융 도메인 전용 6봇(`gon-stock03-*`)**, **전 프로젝트 공용 3봇(`생성봇 · decision-arbiter · orca-optimizer`)**의 **13봇 완전 물리 분리 아키텍처(`v2.1.2`)**와 **커널 샌드박스(`bwrap`) 기반 무인 RSI 런타임·0-토큰 반성 루프**를 구현했습니다. 외부 npm 의존성 `0개`의 표준 Node.js 실행 모듈 **17종**과 원클릭 부트스트랩 설치기([`scripts/install.mjs`](./scripts/install.mjs))로 동작합니다.

---

## 1. v2.1 핵심 설계 및 보안·격리 불변식

| 영역 | 핵심 기능 및 안전 불변식 (`Opus 5.5 × Astra 6.2` 만장일치 반영) | 구현 모듈 |
| --- | --- | --- |
| **1. 물리적 군단 이원화 & 상시 유휴 비용 `0`** | 오직 `canonicalRepoKey === "krdn/gon-stock03"`만 금융 6봇(`GON_STOCK03_FLEET_BOTS`)과 `/tmp/gon-stock03-kis.lock`을 사용하며, 그 외 모든 저장소(동명 타 조직 저장소 포함)는 범용 4봇(`GENERIC_FLEET_BOTS`: `bot:dev-*`)으로 격리. `Antigravity` 단일 런타임으로 유휴 시 토큰 소모 `0` 보장 | [`project-registry.mjs`](./src/project-registry.mjs) · [`triage-router.mjs`](./src/triage-router.mjs) |
| **2. Zero-Config 다중 언어 스택 스캐너** | 코드 실행 없이(`Zero-Exec`, 심볼릭 링크 거부, `--base-ref` `git show` 위변조 방어) `Cargo.toml`·`package.json`·`docker-compose.yml`을 정적 분석해 스택·경로 규칙·`verifyCommands` 배열 추출. `SQLX_OFFLINE=true` 및 `DATABASE_URL`/토큰 제거로 `192.168.0.5` 운영 DB 접촉 원천 차단 | [`project-registry.mjs`](./src/project-registry.mjs) |
| **3. 명시 저장소 ID 허용목록 기반 이벤트 분리** | GitHub 이벤트 자동화는 `in=workspace`(계정 전체 기동 낭비) 대신 비금융 저장소 ID 허용목록(`1474543976`, `1476186472`, ...)과 금융 저장소 ID(`1457793681`)를 물리 분리해 **이중 발화(Double-Wake) `0건`** 달성 | `dev-reviewer` · `dev-core` 자동화 3종 |
| **4. 범용 TS/Rust/Docker 스칼라 평가기** | 빈 증거·테스트 삭제 실격(`0점`), 신규 억제 주석(`@ts-ignore`, `eslint-disable`, `#[allow]`, `.skip`, `#[ignore]`) 0건 Hard Gate, Docker Compose 15종 정적 매트릭스(`127.0.0.1`/`::1` 바인딩 강제, `network_mode: host`·미해석 `${}` Fail-Closed, DB 호스트 `./data`·`./volumes` 바인드 검증) | [`universal-eval.mjs`](./src/universal-eval.mjs) |
| **5. 네임스페이스 원장 격리 & 2단계 계층형 Taste** | `canonicalRepoKey`(`owner/repo`) 기반 `decision-gate` 캐시·중복 집계 격리, 기록 순서 무관 `global → <project>` 2단계 Taste 루브릭 병합(`locked` 불변 보호, `disabled` 툼스톤, `[0.1, 3.0]` 클램프) 및 클린 워킹트리 한정 RSI 등반 | [`decision-gate.mjs`](./src/decision-gate.mjs) · [`taste-ledger.mjs`](./src/taste-ledger.mjs) · [`rsi-climber.mjs`](./src/rsi-climber.mjs) |
| **6. 커널 샌드박스 무인 RSI & 0-토큰 실패 반성** | `bwrap` 커널 격리 + 링크 자식 워크트리(`rsi/`) + `program.md` Git blob 3면 잠금 + **2단계 분리 평가(`subject` 무Git·무Holdout → `scorer` 무워크트리·fd 3 `nonce`)**, DGM형 `rsi-ledger/2` 패치 보존, `rsi-reflect` 0-토큰 실패 군집화·격리 Holdout 대기열·RRSI 압축 게이트 | [`rsi-runner.mjs`](./src/rsi-runner.mjs) · [`rsi-program.mjs`](./src/rsi-program.mjs) · [`rsi-exec.mjs`](./src/rsi-exec.mjs) · [`rsi-guard.mjs`](./src/rsi-guard.mjs) · [`rsi-reflect.mjs`](./src/rsi-reflect.mjs) |

---

## 2. 전체 아키텍처 다이어그램 (v2.1 · 13봇 완전 물리 분리 체제)

```mermaid
flowchart LR
    subgraph Repos["동시 운영 멀티프로젝트"]
        R1["krdn/gon-stock03 (1457793681)\n(금융·KIS·모의투자)"]
        R2["krdn/orca-chat-tts · gon-orca-bots\n(CLI · 에이전트 코어)"]
        R3["신규 풀스택 웹 서비스\n(TS/React + Rust/Axum/SQLx + Docker)"]
    end

    subgraph Router["Zero-Config 레지스트리 & 라우터 (~/.local/opt/gon-orca-bots)"]
        PR["project-registry.mjs\n(무실행 스캔 · SQLX_OFFLINE 격리)"]
        TR["triage-router.mjs\n(canonicalRepoKey 분기 · Gemini 4 ↔ Claude 5.5)"]
    end

    subgraph DevFleet["🛠️ 범용 개발 4봇 군단 (비금융 전 프로젝트)"]
        D1["dev-orchestrator · dev-core (문서 겸임)\ndev-ui · dev-reviewer"]
    end

    subgraph StockFleet["📈 금융 전용 6봇 군단 (krdn/gon-stock03 전용)"]
        S1["gon-stock03-orchestrator · core · ui\nreviewer · ops · analyst"]
    end

    subgraph Shared["🌐 전 프로젝트 공용 3봇"]
        G1["생성봇 (다중 봇 팩토리)"]
        G2["decision-arbiter (네임스페이스 위원회)"]
        G3["orca-optimizer (스칼라·RSI·주간 위생)"]
    end

    R2 & R3 --> PR --> TR --> DevFleet
    R1 --> TR --> StockFleet
    DevFleet & StockFleet <--> G2 & G3
```

### 순수 Antigravity 기반 13봇 역할·모델·격리 매트릭스 (`Gemini 4 ↔ Claude 5.5` 반전 감사)

전원 **`Antigravity`** 단일 런타임으로 통일되어 있으며, **`Google Gemini 4` 공유 버킷**과 **`Anthropic Claude 5.5` 독립 3P 버킷**의 반전 구조로 자기 검증(Self-Review)과 쿼터 고갈을 동시에 차단합니다.

| 군단 구분 | 봇 이름 | 권장 모델 · 추론 수준 | 핵심 책임 및 격리 경계 |
| :---: | --- | --- | --- |
| **범용 4봇**<br>*(비금융 전체)* | `dev-orchestrator` | **`Gemini 4 Neon (XHigh)`** 주력 / 초대형 `Carbon (High)` | `--require-explicit-project` 트리아지, 프로젝트별 `--chat new` + `[<slug>]` 세션 분리 조율, `watch-pr <owner/repo>#n` |
| **범용 4봇** | `dev-core` | 일반 **`Neon (High/XHigh)`** · 고위험 **`Carbon (High)`** · 초동 CI `Hydrogen (Medium)` | TS/Node·Rust(`Cargo`/Axum/SQLx)·Docker·CLI 구현, 선행 설계 스펙(`docs/plans/*`)·문서(`ops` 폴백) 겸임, `verifyCommands` 오프라인 검증 |
| **범용 4봇** | `dev-ui` | **`Gemini 4 Neon (High)`** / 대형 `Neon (XHigh)` | React/Next/Vite 화면·접근성 구현, `127.0.0.1` 동적 빈 포트 E2E 및 Orca 내장 브라우저 4중 격리 실측 |
| **범용 4봇** | `dev-reviewer` | 일반 **`Claude Sonnet 5.5 (High)`** · 고위험 **`Claude Opus 5.5 (High)`** *(Claude 작성물은 `Carbon/Neon` 반전)* | `-R <owner/repo>` 고정 이종 가문 정적 감사, **원격 CI 미구축 저장소는 격리 오프라인 검증 1회 직접 수행**(무검증 PASS 차단) |
| **전 프로젝트 공용** | `orca-optimizer` | 일상 **`Hydrogen/Neon (High)`** · 등반 **`Neon (XHigh)` / `Carbon (High)`** | `universal-eval` 스칼라 채점, Compose 15종 정적 검증, 격리 자식 워크트리 RSI 등반, 월요일 07:45 주간 토큰·드리프트·원장 위생 감사 |
| **전 프로젝트 공용** | `decision-arbiter` | 본체 **`Hydrogen (High)`** + `Carbon/Neon` × `Opus/Sonnet 5.5` | `"project": "<owner/repo>"` 네임스페이스 원장 기반 블라인드 2인 심사 (`TIER_0`·만장일치 `TIER_1` 자율 확정) |
| **전 프로젝트 공용** | `생성봇` | 설계 **`Carbon (High)` / `Neon (XHigh)`** · 조회 `Neon/Hydrogen (High)` | 신규 다중 봇 토폴로지 설계·생성 카드 발행 및 신규 저장소 허용목록 온보딩 |
| **금융 전용 6봇**<br>*(gon-stock03)* | `gon-stock03-*`<br>*(6개 봇)* | `orchestrator` · `core` · `ui` · `reviewer` · `ops` · `analyst` | `krdn/gon-stock03`(`1457793681`) 단독 고정 운영, `/tmp/gon-stock03-kis.lock` 단일 세션 보호, 평일 장전·장후 브리핑·동기화·리플레이 전담 |

---

## 3. 상세 문서 가이드 (`docs/` · `examples/`)

- 📦 **[신규 시스템 전체 설치 및 부트스트랩 가이드 (`docs/INSTALLATION_GUIDE.md`)](./docs/INSTALLATION_GUIDE.md)** *(새 PC·서버 최초 설치 시 필독)*
- 📐 **[아키텍처 및 핵심 설계 명세 (`docs/ARCHITECTURE.md`)](./docs/ARCHITECTURE.md)**
- 🔄 **[실전 RSI 종합 가이드 · 보안 위협 모델 · 운영 플레이북 (`docs/RSI_GUIDE_AND_PLAYBOOK.md`)](./docs/RSI_GUIDE_AND_PLAYBOOK.md)** *(5대 프론티어 패턴 · 적대적 감사 원장 · `rsi-runner`/`rsi-reflect` 상세 매뉴얼)*
- 🧪 **[복사 즉시 실행 가능한 RSI 스타터 예제 세트 (`examples/rsi/`)](./examples/rsi/README.md)** *(`program.example.md` · `subject` + `scorer` 2단계 평가기 · 5분 로컬 실행)*
- 🛠️ **[CLI 및 프로그래밍 API 상세 레퍼런스 (`docs/CLI_AND_API_REFERENCE.md`)](./docs/CLI_AND_API_REFERENCE.md)**
- 🚀 **[신규 프로젝트 온보딩 및 실전 운영 플레이북 (`docs/ONBOARDING_AND_PLAYBOOK.md`)](./docs/ONBOARDING_AND_PLAYBOOK.md)**
- 📈 **[`gon-stock03` 금융 도메인 실전 적용 및 상세 사용 매뉴얼 (`docs/GON_STOCK03_GUIDE.md`)](./docs/GON_STOCK03_GUIDE.md)**
- 🧠 **[Orca 다중 봇 모델 정밀 분석 및 최적 선택 가이드 (`docs/MODEL_SELECTION_GUIDE.md`)](./docs/MODEL_SELECTION_GUIDE.md)**

---

## 4. 디렉터리 및 17종 모듈 · 스타터 예제 · 부트스트랩 설치기 · 10종 템플릿 구성

```text
gon-orca-bots/
├── README.md                              # v2.1.2 13봇 분리 아키텍처·RSI 런타임 개요 및 빠른 시작 안내
├── package.json                           # v2.1.2 ESM 패키지 · 15종 CLI(bin) + install/doctor 스크립트 (외부 의존성 0개)
├── scripts/
│   └── install.mjs                        # [v2.1.2] 다중 계정($HOME) 멱등 부트스트랩 설치·SOUL 주입·doctor 진단기
├── docs/                                  # 설치 설명서·설계서·RSI 종합 가이드·CLI/API 레퍼런스·온보딩·모델 가이드 (7종)
├── examples/
│   └── rsi/                               # 복사 즉시 실행 RSI 스타터 세트 (program.example.md · propose-weights-patch · eval/*)
├── profiles/                              # gon-stock03 / gon-stock03-rsi / standard-web-docker / minimal-3bot
├── src/                                   # 17종 코어·멀티프로젝트·RSI·도메인 실행 모듈 (os.homedir & realpathSync 호환)
│   ├── project-registry.mjs               # [v2.1] 군단 이원화(GENERIC vs GON_STOCK03) & 무실행 다중 언어 스택 스캐너
│   ├── triage-router.mjs                  # [v2.1] 동적 멀티프로젝트 트리아지 라우터 (동명 외부 저장소 우회 차단)
│   ├── universal-eval.mjs                 # [v2.0] 범용 TS/Rust/Docker 스칼라 평가기 & Compose 루프백·볼륨 정적 검증기
│   ├── decision-gate.mjs                  # [v2.0] Stage 1 게이트 (canonicalRepoKey 네임스페이스 원장 캐시 격리)
│   ├── arbiter-eval.mjs                   # [v2.0] Stage 3 블라인드 합의 판정기 (repo/canonicalRepoKey/policyVersion 보존)
│   ├── taste-ledger.mjs                   # [v2.0] 2단계 계층형(global → project) 안목 원장 (locked 보호 · disabled 툼스톤)
│   ├── eval-harness.mjs                   # Hard Gate × 정량 지표 × Jev 확률 통합 채점 코어 (SHA-256 잠금)
│   ├── rsi-climber.mjs                    # Keep-or-Revert 등반 코어 엔진 (의존성 주입 가드 · 누적 Holdout · CAS 커밋)
│   ├── rsi-guard.mjs                      # Git 하드닝 · 변경집합 TOCTOU · 제어면/ignored 복원 · 6필드 히스토리 비식별 가드
│   ├── rsi-exec.mjs                       # bwrap 커널 샌드박스 · 프로세스 그룹 종료 · patch-json/command/agent-cli 어댑터
│   ├── rsi-program.mjs                    # rsi-program/1 계약 파서 · 신뢰 SHA 3면 잠금 · 2단계 평가 강제 · 계통 원장 v2
│   ├── rsi-runner.mjs                     # 무인 RSI 드라이버 CLI (lock / run / verify / recover / digest)
│   ├── rsi-reflect.mjs                    # 0-토큰 실패 부검 Union-Find · 격리 Holdout 대기열 · RRSI 압축 게이트 CLI
│   ├── automation-precheck.mjs            # 주간 무변경 드리프트(--repo) & KRX 거래일 Fail-Open 검사기
│   ├── gon-stock03-eval.mjs               # gon-stock03 장전 브리핑 & morning-replay 스칼라 평가 어댑터
│   ├── token-audit.mjs                    # [v2.1] 13봇 프롬프트 위생 & dev-* 우선 세션 귀속·원장 중복 감사기
│   └── post-close-sync.mjs                # gon-stock03 장후 시세·마스터 결정론 동기화 헬퍼
├── templates/                             # 범용 4봇·공용 봇 SOUL 및 운영·감사 스킬 표준 템플릿 (10종)
│   ├── dev-orchestrator.SOUL.md           # 범용 총괄 봇 표준 지침 (주식 용어 0건)
│   ├── dev-core.SOUL.md                   # 범용 백엔드·Rust·문서 구현 봇 표준 지침
│   ├── dev-ui.SOUL.md                     # 범용 프론트엔드·4중 브라우저 격리 봇 표준 지침
│   ├── dev-reviewer.SOUL.md               # 범용 이종 가문 교차 감사 봇 표준 지침 (CI 부재 오프라인 검증 포함)
│   ├── orca-optimizer.SOUL.md             # 교차 프로젝트 스칼라 채점·rsi-runner 등반·rsi-reflect 반성·위생 전담 봇 지침
│   ├── decision-arbiter.SOUL.md           # 네임스페이스 의사결정 위원회 봇 지침
│   ├── gon-orca-bots.SKILL.md             # gon-orca-bots 17종 모듈 통합 운영 전역 스킬 (RRSI 압축 예산 준수)
│   ├── multi-bot-factory.SKILL.md         # 다중 봇 팩토리 설계·온보딩 스킬
│   ├── pr-review-checklist.SKILL.md       # 범용 TS/Rust/SQL/Docker PR 감사 체크리스트 스킬
│   └── bug-reproduction.SKILL.md          # 최소 재현 테스트 선행 디버깅 스킬
└── tests/                                 # 전체 단위·통합·적대적 보안·문서/예제 정합성 테스트 스위트 (13파일 · 총 97종)
    ├── install-bootstrap.test.mjs         # [v2.1.2] 임시 HOME 2회 멱등 설치·bot.json 매핑·ARBITER 폐포 검증 (4종)
    ├── v2-multi-project.test.mjs          # [v2.1] 4종 표기·슬러그 보안·복합 스택·군단 이원화·Compose 15종 검증 (9종)
    ├── triage-router.test.mjs             # 라우터·프로파일·미분류 Fail-Safe·Gemini↔Claude 분기 테스트 (17종)
    ├── decision-arbiter.test.mjs          # 의사결정 게이트·합의 판정·원장 캐시·사건 결속 테스트 (16종)
    ├── hotl-rsi.test.mjs                  # Taste 원장 · Eval Harness · RSI 해킹/과적합 차단 실증 (8종)
    ├── rsi-adversarial.test.mjs           # 적대적 Git 커밋 우회·TOCTOU·ignored 오염·제어면 변조 격리 검증 (12종)
    ├── rsi-runner.test.mjs                # 2단계 평가 강제·fd 3 nonce·bwrap 무Git 격리·CAS·recover 전수 검증 (9종)
    ├── rsi-reflect.test.mjs               # 0-토큰 결정론 군집·Holdout 대기열·RRSI 압축 게이트 검증 (4종)
    ├── rsi-docs-examples.test.mjs         # 스타터 예제 계약/평가·실제 rsi-runner E2E·SKILL 압축·링크 정합성 검증 (5종)
    ├── automation-precheck.test.mjs       # KRX 휴장일 & 주간 드리프트 Fail-Open 사전 검사 테스트 (4종)
    ├── gon-stock03-eval.test.mjs          # gon-stock03 브리핑·리플레이·RSI 통합 테스트 (3종)
    ├── post-close-sync.test.mjs           # 장후 결정론 동기화 상태·에스컬레이션 테스트 (3종)
    └── token-audit.test.mjs               # 세션 파서 및 MEMORY·원장 위생 감사 테스트 (3종)
```

---

## 5. 빠른 시작 (Quick Start)

```bash
# 0. 신규 장비 1줄 런타임·전역 스킬 설치 및 상태 진단 (상세: docs/INSTALLATION_GUIDE.md)
npm --prefix ~/orca/projects/gon-orca-bots run install:system
npm --prefix ~/orca/projects/gon-orca-bots run doctor

# 1. 전체 97종 테스트 스위트 실행 (외부 패키지 설치 불필요)
npm --prefix ~/orca/projects/gon-orca-bots test

# 2. 중립 배포 경로(~/.local/opt/gon-orca-bots)로 임의 프로젝트 무실행 스택 스캔
node ~/.local/opt/gon-orca-bots/project-registry.mjs scan \
  --repo ~/orca/projects/gon-orca-bots --compact

# 3. 비금융 프로젝트 자동 식별 트리아지 라우팅 (-> bot:dev-* 배정 확인)
node ~/.local/opt/gon-orca-bots/triage-router.mjs \
  --require-explicit-project --compact \
  --state '{"repo":"krdn/orca-chat-tts","event":"pr_opened","files":["bin/orca-tts"]}'

# 4. Docker Compose 루프백(127.0.0.1) 바인딩 및 DB 호스트 볼륨 안전성 정적 검사
node ~/.local/opt/gon-orca-bots/universal-eval.mjs compose-check \
  --repo <프로젝트경로> --compact

# 5. 커널 샌드박스(bwrap) 가용성 점검 및 RSI 가이드·예제 확인 (상세: docs/RSI_GUIDE_AND_PLAYBOOK.md)
node ~/.local/opt/gon-orca-bots/rsi-exec.mjs --detect-sandbox
```
