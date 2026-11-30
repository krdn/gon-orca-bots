# gon-orca-bots (v2.1.0)

Orca 다중 에이전트 환경을 위한 **멀티프로젝트 분리형 자율 에이전트 오케스트레이션 · 이종 가문 교차검증 · 다중 언어(TS/Rust/Docker) 스칼라 정량 평가 · 재귀적 자가 개선(RSI) 코어 프레임워크**입니다.

`Claude Opus 5.5` × `GPT-6.2 Astra` 2차 블라인드 교차 검토 합의를 통해 **금융 도메인 전용 6봇(`gon-stock03-*`)**과 **비금융 전 프로젝트 범용 중립 4봇(`dev-orchestrator · dev-core · dev-ui · dev-reviewer`, `ops: null → dev-core` 폴백)** 및 **전체 공용 3봇(`생성봇 · decision-arbiter · orca-optimizer`)**의 **13봇 물리 분리 아키텍처(`v2.1.0`)**를 완성했습니다. 이를 통해 금융 KIS/원장 규칙과 범용 TS/React·Rust(Cargo/Axum/SQLx)·Docker(`192.168.0.5`) 규칙 간의 프롬프트 오염과 GitHub 이벤트 이중 발화를 원천 차단합니다.

---

## 1. v2.0 핵심 업그레이드 하이라이트 (Opus 5.5 × Astra 6.2 블라인드 감사 반영)

| 영역 | v2.0 핵심 기능 및 보안·격리 불변식 | 구현 모듈 |
| --- | --- | --- |
| **1. Zero-Config 다중 언어 스택 레지스트리** | 코드 실행 없이(`Zero-Exec`, 심볼릭 링크 거부, `baseRef` `git show` 위변조 방어) `Cargo.toml`·`package.json`·`docker-compose.yml`을 스캔해 스택·경로 규칙·격리 `verifyCommands` 배열 자동 추론, `SQLX_OFFLINE=true` 및 `DATABASE_URL`/토큰 제거로 `192.168.0.5` 운영 DB 접촉 원천 차단 | [`project-registry.mjs`](./src/project-registry.mjs) |
| **2. 동적 멀티프로젝트 트리아지 & 단일 잠금 보존** | 구조화 단서(`project`/`repo`/`repoPath`/`cwd`/`prUrl`) 자동 해석 및 단서 충돌 시 `ASK_USER_CLARIFICATION` Fail-Closed 중단, 슬러그 경로 탈출(`../../`) 차단, `gon-stock03` 4종 표기 모두 `/tmp/gon-stock03-kis.lock` 상수 귀속 + 타 저장소 중립 기본값·공유 군단 자동 주입 | [`triage-router.mjs`](./src/triage-router.mjs) |
| **3. 범용 TS/Rust/Docker 스칼라 평가기** | 빈 증거·테스트 삭제 실격(`0점`), 신규 억제 주석(`@ts-ignore`, `eslint-disable`, `#[allow]`, `.skip`, `#[ignore]`) 0건 Hard Gate, Docker Compose 15종 정적 매트릭스(`127.0.0.1`/`::1` 바인딩 강제, `network_mode: host`·미해석 `${}` Fail-Closed, DB 호스트 `./data`·`./volumes` 바인드 검증) | [`universal-eval.mjs`](./src/universal-eval.mjs) |
| **4. 멀티프로젝트 원장 격리 & 2단계 계층형 Taste** | `canonicalRepoKey`(`owner/repo`) 기반 `decision-gate` 캐시 격리(타 저장소 동일 PR 번호·`patchId` 오적중 차단), 기록 순서 무관 `global → <project>` 2단계 Taste 루브릭 병합(`locked` 불변 보호, `disabled` 툼스톤, `[0.1, 3.0]` 클램프) | [`decision-gate.mjs`](./src/decision-gate.mjs) · [`arbiter-eval.mjs`](./src/arbiter-eval.mjs) · [`taste-ledger.mjs`](./src/taste-ledger.mjs) |
| **5. 강화된 RSI 등반 가드 & `orca-optimizer` 전담 봇** | `.tsx` 테스트·`Cargo.toml`·`package.json`·`clippy.toml` 수정 차단, 더러운 워킹트리 진입 차단(`requireCleanStart`), 결정론 점수 후퇴 차단(`requireDeterministicGain`), 전 프로젝트 정량 채점·RSI·위생 전담 `bot:orca-optimizer` 도입 | [`rsi-climber.mjs`](./src/rsi-climber.mjs) · [`orca-optimizer.SOUL.md`](./templates/orca-optimizer.SOUL.md) |

---

## 2. 전체 아키텍처 다이어그램 (v2.0 Shared Elite Fleet)

```mermaid
flowchart LR
    subgraph Repos["동시 운영 멀티프로젝트"]
        R1["krdn/gon-stock03\n(금융·KIS·모의투자)"]
        R2["krdn/orca-chat-tts · gon-orca-bots\n(CLI · 에이전트 코어)"]
        R3["신규 풀스택 웹 서비스\n(TS/React + Rust/Axum/SQLx + Docker)"]
    end

    subgraph Registry["Zero-Config 레지스트리 & 라우터"]
        PR["project-registry.mjs\n(무실행 스택 스캔 · SQLX_OFFLINE 격리)"]
        TR["triage-router.mjs\n(동적 프로젝트 해석 · Gemini 4 ↔ Claude 5.5)"]
    end

    subgraph Fleet["단일 정예 공유 봇 군단 (무경합 --chat new 분리)"]
        B1["orchestrator · core · ui · reviewer · ops\n(인플레이스 멀티프로젝트 겸임)"]
        B2["decision-arbiter\n(네임스페이스 원장 · 2인 블라인드 심사)"]
        B3["orca-optimizer (신규)\n(범용 스칼라 채점 · 격리 RSI · Compose 검증)"]
        B4["gon-stock03-analyst\n(금융 도메인 전용)"]
    end

    subgraph Eval["계층형 평가 & RSI 엔진"]
        TL[("taste-ledger.jsonl\n(global → project 2단계 병합)")]
        UE["universal-eval.mjs & gon-stock03-eval.mjs\n(0~100 연속 스칼라 손실 함수)"]
        RSI["rsi-climber.mjs\n(Keep-or-Revert 등반)"]
    end

    Repos --> PR --> TR --> Fleet
    B3 --> UE & RSI
    TL --> UE
```

### 순수 Antigravity 기반 Gemini 4 ↔ Claude 5.5 이종 가문 공유 군단 토폴로지

모든 봇과 워커의 런타임을 **`Antigravity`** 단일 에이전트로 일원화하고, **`Google Gemini 4` 가문(`gemini-5h`/`gemini-weekly` 공유 버킷)**과 **`Anthropic Claude 5.5` 가문(`3p-5h`/`3p-weekly` 독립 3P 버킷)**의 반전 구조로 자기 검증(Self-Review)과 쿼터 고갈을 동시에 차단합니다. 타 프로젝트 안건은 확인 없이 처음부터 **`--chat new` + `[<slug>]` 접두사**로 완벽 격리합니다.

| 역할 봇 | 운영 범위 | 권장 모델 · 추론 수준 | 핵심 책임 및 멀티프로젝트 격리 원칙 |
| --- | :---: | --- | --- |
| `gon-stock03-orchestrator` | **전 프로젝트 공유** | **`Gemini 4 Neon (XHigh)`** 주력 / 초대형 `Carbon (High)` | 동적 트리아지, 파일·잠금 조율(`/tmp/gon-stock03-kis.lock` vs `/tmp/orca-lock-<slug>-*`), 타 저장소 무조건 `--chat new` 분리 |
| `gon-stock03-core` | **전 프로젝트 공유** | 일반 **`Neon (High/XHigh)`** · 고위험 **`Carbon (High)`** · 초동 CI `Hydrogen (Medium)` | TS/Node 및 Rust(Cargo/Axum/SQLx) 백엔드·보안·DB 구현 (`SQLX_OFFLINE=true`, `192.168.0.5` 운영 DB 무접촉) |
| `gon-stock03-ui` | **전 프로젝트 공유** | **`Gemini 4 Neon (High)`** / 대형 `Neon (XHigh)` | React/웹 화면·접근성 구현, 동적 가용 포트(`listen(0)`) E2E 및 Orca 브라우저 4중 격리 실측 |
| `gon-stock03-reviewer` | **전 프로젝트 공유** | 일반 **`Claude Sonnet 5.5 (High)`** · 고위험 **`Claude Opus 5.5 (High)`** *(Claude 작성물은 `Carbon`/`Neon` 반전)* | 작성 모델 가문 반전 · `--worktree current` 읽기 전용 정적 감사 (Rust `build.rs`/SQLx, Docker 루프백·볼륨, 억제 주석 감사) |
| `gon-stock03-ops` | **전 프로젝트 공유** | 일상 **`Hydrogen (Medium/High)`** / 선행 설계 `Neon (XHigh)` · `Carbon (High)` | `gon-stock03` 정기 점검·장후 동기화 전담 유지 + 타 프로젝트 문서·`.project-map`·설계 스펙 `--chat new` 겸임 |
| `orca-optimizer` *(신규)* | **전 프로젝트 공유** | 일상 **`Hydrogen/Neon (High)`** / 등반 **`Neon (XHigh)` · `Carbon (High)`** | `universal-eval` 스칼라 채점, Docker Compose 정적 검증, 격리 자식 워크트리 RSI 등반, `token-audit`·`taste-ledger` 위생 (`gon-stock03` 금융 RSI는 제외) |
| `decision-arbiter` | **전 프로젝트 공유** | 본체 **`Hydrogen (High)`** + `Carbon/Neon` × `Opus/Sonnet 5.5` | `canonicalRepoKey` 네임스페이스 원장 기반 블라인드 2인 심사 (`TIER_0`·만장일치 `TIER_1` 자율 확정) |
| `gon-stock03-analyst` | `gon-stock03` 전용 | 정기 **`Neon (High)`** / 리플레이 `Neon (XHigh)` · `Carbon (High)` | 국내 주식·거시·공시 원문 인용 브리핑 및 `morning-replay` 금융 도메인 성과 평가 |

---

## 3. 상세 문서 가이드 (`docs/`)

- 📐 **[아키텍처 및 핵심 설계 명세 (`docs/ARCHITECTURE.md`)](./docs/ARCHITECTURE.md)**
- 🛠️ **[CLI 및 프로그래밍 API 상세 레퍼런스 (`docs/CLI_AND_API_REFERENCE.md`)](./docs/CLI_AND_API_REFERENCE.md)**
- 🚀 **[신규 프로젝트 온보딩 및 실전 운영 플레이북 (`docs/ONBOARDING_AND_PLAYBOOK.md`)](./docs/ONBOARDING_AND_PLAYBOOK.md)**
- 📈 **[`gon-stock03` 금융 도메인 실전 적용 및 상세 사용 매뉴얼 (`docs/GON_STOCK03_GUIDE.md`)](./docs/GON_STOCK03_GUIDE.md)**
- 🧠 **[Orca 다중 봇 모델 정밀 분석 및 최적 선택 가이드 (`docs/MODEL_SELECTION_GUIDE.md`)](./docs/MODEL_SELECTION_GUIDE.md)**

---

## 4. 디렉터리 및 12종 모듈 구성

```text
gon-orca-bots/
├── README.md                         # v2.0 멀티프로젝트 개요 및 빠른 시작 안내
├── package.json                      # v2.0.0 ESM 패키지 및 12종 CLI bin 등록 (외부 의존성 0개)
├── docs/                             # 설계서·CLI/API 레퍼런스·온보딩 플레이북·모델 가이드 (5종)
├── profiles/                         # gon-stock03 / gon-stock03-rsi / standard-web-docker / minimal-3bot
├── src/                              # 12종 코어·멀티프로젝트·도메인 실행 모듈
│   ├── project-registry.mjs          # [v2 신규] 정규 저장소 키 해석기 & 무실행 다중 언어(TS/Rust/Docker) 스택 스캐너
│   ├── triage-router.mjs             # [v2 확장] 동적 멀티프로젝트 Jev 트리아지 라우터 (경로 탈출 차단 · 중립 기본값)
│   ├── universal-eval.mjs            # [v2 신규] 범용 TS/Rust/Docker 스칼라 평가기 & Compose 루프백·볼륨 정적 검증기
│   ├── decision-gate.mjs             # [v2 확장] Stage 1 게이트 (canonicalRepoKey 네임스페이스 원장 캐시 격리)
│   ├── arbiter-eval.mjs              # [v2 확장] Stage 3 블라인드 합의 판정기 (repo/canonicalRepoKey/policyVersion 보존)
│   ├── taste-ledger.mjs              # [v2 확장] 2단계 계층형(global → project) 안목 원장 (locked 보호 · disabled 툼스톤)
│   ├── eval-harness.mjs              # Hard Gate × 정량 지표 × Jev 확률 통합 채점 코어 (SHA-256 잠금)
│   ├── rsi-climber.mjs               # [v2 확장] Keep-or-Revert 등반 엔진 (requireCleanStart · 확장 금지 경로 · 결정론 이득 검증)
│   ├── automation-precheck.mjs       # 주간 무변경 드리프트(--repo) & KRX 거래일 Fail-Open 검사기
│   ├── gon-stock03-eval.mjs          # gon-stock03 장전 브리핑 & morning-replay 스칼라 평가 어댑터
│   ├── token-audit.mjs               # [v2 확장] 멀티프로젝트 워커 귀속 & 네임스페이스 원장 중복·MEMORY 위생 감사기
│   └── post-close-sync.mjs           # gon-stock03 장후 시세·마스터 결정론 동기화 헬퍼
├── templates/                        # decision-arbiter / orca-optimizer SOUL 및 운영 스킬 템플릿 (4종)
└── tests/                            # 전체 단위·통합·멀티프로젝트 보안 테스트 스위트 (총 62종 전수 통과)
    ├── v2-multi-project.test.mjs     # [v2 신규] 4종 표기·슬러그 보안·복합 스택·원장 격리·Taste 병합·Compose 15종 검증 (8종)
    ├── triage-router.test.mjs        # 라우터·프로파일·미분류 Fail-Safe·Gemini↔Claude 분기 테스트 (17종)
    ├── decision-arbiter.test.mjs     # 의사결정 게이트·합의 판정·원장 캐시·사건 결속 테스트 (16종)
    ├── hotl-rsi.test.mjs             # Taste 원장 · Eval Harness · RSI 해킹/과적합 차단 실증 (8종)
    ├── automation-precheck.test.mjs  # KRX 휴장일 & 주간 드리프트 Fail-Open 사전 검사 테스트 (4종)
    ├── gon-stock03-eval.test.mjs     # gon-stock03 브리핑·리플레이·RSI 통합 테스트 (3종)
    ├── post-close-sync.test.mjs      # 장후 결정론 동기화 상태·에스컬레이션 테스트 (3종)
    └── token-audit.test.mjs          # 세션 파서 및 MEMORY·원장 위생 감사 테스트 (3종)
```

---

## 5. 빠른 시작 (Quick Start)

```bash
# 1. 전체 62종 테스트 스위트 실행 (외부 패키지 설치 불필요)
npm --prefix ~/orca/projects/gon-orca-bots test

# 2. 임의 프로젝트(TS/React/Rust/Docker) 무실행 스택 스캔 및 격리 검증 명령 추출
node ~/orca/projects/gon-orca-bots/src/project-registry.mjs scan \
  --repo /home/gon/orca/projects/gon-orca-bots --compact

# 3. 멀티프로젝트 자동 식별 트리아지 라우팅
node ~/orca/projects/gon-orca-bots/src/triage-router.mjs \
  --require-explicit-project --compact \
  --state '{"repo":"krdn/orca-chat-tts","event":"pr_opened","files":["bin/orca-tts"]}'

# 4. Docker Compose 루프백(127.0.0.1) 바인딩 및 DB 호스트 볼륨 안전성 정적 검사
node ~/orca/projects/gon-orca-bots/src/universal-eval.mjs compose-check \
  --repo <프로젝트경로> --compact
```
