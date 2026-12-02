---
name: multi-bot-factory
description: 프로젝트별 역할 분담형 다중 봇(총괄·리뷰·CI/버그·트리아지·릴리스)을 설계하고 `orca bot create --offer` 카드로 일괄 생성·표준화할 때 사용한다.
---

# Multi-Bot Factory Skill

프로젝트의 저장소, 워크스페이스, 기존 봇 구성을 점검한 뒤 역할이 겹치지 않는 다중 봇 세트를 설계하고 생성 카드를 발행한다.

## 1단계: 현재 프로젝트·봇 상태 점검

다중 봇을 설계하기 전에 반드시 최신 명령 출력으로 현황을 확인한다.

```bash
"${ORCA_CLI_COMMAND:-orca}" repo list
"${ORCA_CLI_COMMAND:-orca}" worktree ps --since 7d
"${ORCA_CLI_COMMAND:-orca}" bot list
```

- 이미 동일 역할의 봇이 존재하면 중복 생성하지 않고 역할 조정이나 통합을 제안한다.
  - **`gon-orca-bots v2.1.2` Q4 통합 개발 군단 원칙**: `krdn/gon-stock03`을 포함한 전 소프트웨어 프로젝트의 개발·PR·리뷰·문서·의존성·주간 구조 점검은 공용 개발 4봇(`dev-orchestrator · dev-core · dev-ui · dev-reviewer`, `ops` 개발 라우팅은 `dev-core`) + 공용 3봇(`decision-arbiter`, `orca-optimizer`, `생성봇`)으로 통합 운영한다(`krdn/gon-stock03`의 평일 장전·장후 정기 주식 작업만 전용 `gon-stock03-ops`·`gon-stock03-analyst`가 유지하며, `/tmp/gon-stock03-kis.lock` 및 실거래·4303/4304·SQLite 원장 Hard Gate를 불변 준수). 일반 웹·백엔드·CLI 프로젝트(TS/React, Rust/Cargo/Axum/SQLx, Docker)는 신규 봇을 중복 생성하지 않고 `dev-*` 공용 4봇을 `--chat new` + `[<slug>]` 격리 세션으로 재사용하며, 신규 저장소 온보딩 시 공용 이벤트 자동화 3건의 저장소 ID 허용목록(`in=github:...`)에 추가한다.
- 대상 프로젝트의 `worktree` 식별자(`id:<repo-id>::<path>` 또는 `name:<displayName>`)를 확보한다.
  - 주의: 기존에 활성 에이전트가 열린 워크트리를 새 봇에 넘길 경우 소유자 의도를 확인한다.

## 2단계: 역할별 다중 봇 토폴로지 및 `Gemini 4 ↔ Claude 5.5` 이종 가문 표준

프로젝트 특성에 맞게 2-6개의 전문 봇 조합을 설계하고, 동일 모델 가문 자기 검증(Self-Review)과 단일 쿼터 풀 고갈을 동시에 막기 위해 총괄·구현·운영·분석은 **`Antigravity` `Google Gemini 4`**, 독립 교차 감사는 **로컬 Claude Code CLI (`--agent claude`)** 우선(Claude 쿼터 소진 시 Gemini 폴백 + 동일 가문 폴백 표기·Track A 가드 유지) 체제를 기본 적용한다.

| 역할 | 권장 이름 예시 | 기본 에이전트 (`bot.json`) | 권장 모델 · 추론 수준 | 핵심 책임 및 교차 검증 규칙 |
| --- | --- | --- | --- | --- |
| 총괄 오케스트레이터 | `<proj>-orchestrator` | `Antigravity` | `Gemini 4 Neon (XHigh)` / 초대형 `Carbon (High)` / 평시 `Neon (High)` | Jev 1차 분류, 파일 소유권 조율, 고위험 PR `Track A` 회부 및 Hard Gate 관리 |
| 코어 백엔드·CI | `<proj>-core` | `Antigravity` | 일반 `Neon (High/XHigh)` · 고위험 `Carbon (High)` · 초동 CI `Hydrogen (Medium)` | 백엔드·보안·원장 구현, 문서·주간 구조 점검 및 CI 버그 수정 (`PR 오픈 감지`로 로컬 Claude CLI가 교차 감사) |
| 프론트엔드·E2E | `<proj>-ui` | `Antigravity` | `Gemini 4 Neon (High)` / 대형 `Neon (XHigh)` / 단순 `Hydrogen (High)` | 화면·접근성 구현 및 브라우저 실측 (로컬 Claude CLI `Sonnet/Opus 5.5`로 이종 가문 교차 감사) |
| PR·보안 독립 감사 | `<proj>-reviewer` | `Antigravity` (감사 워커: 로컬 `claude` 우선) | 기동·문서 `Hydrogen (High)` + 일반 로컬 `--agent claude --model claude-sonnet-5-5 --effort high` · 고위험 `claude-opus-5-5 --effort high` *(쿼터 소진 시 Gemini `Carbon/Neon XHigh` 폴백 · 동일 가문 폴백 표기 + Track A 가드 / `Claude` 작성물은 `Carbon/Neon XHigh` 반전)* | **실제 작성 가문(`Gemini` ≠ `Claude`) 반전 원칙** 및 위험도 3단 분기 적용, `PR+head SHA` 중복 감사 억제 |
| 정기 운영 (특수 도메인) | `<proj>-ops` | `Antigravity` | 일상 `Hydrogen (Medium)` | 장전·장후 정기 주식 점검 및 결정론 시세 동기화 (`gon-stock03-ops` 유지) |
| 도메인 분석·브리핑 | `<proj>-analyst` | `Antigravity` | 정기 `Gemini 4 Neon (High)` / 심층 `Neon (XHigh)` · `Carbon (High)` | 공식 데이터 원문 인용·반대 근거 대칭 분석 및 성과 리플레이 평가 (`gon-stock03-analyst` 유지) |

- 모든 봇은 기본적으로 읽기·보고(`Never` 규칙)로 시작하며, 외부 변경(병합, 댓글 게시, 배포)은 소유자 승인 게이트를 명시하도록 안내한다.

## 3단계: `orca bot create --offer` 연속 실행으로 생성 카드 제안

설계가 확정되면 봇마다 `orca bot create --offer`를 실행해 채팅에 생성 카드를 제시한다.

```bash
"${ORCA_CLI_COMMAND:-orca}" bot create --offer \
  --name "<bot-name>" \
  --purpose "<봇의 핵심 목적 한 문장>" \
  --template "<template-id>" \
  --watches "<감시할 저장소·이슈·PR·CI·문서>" \
  --does "<수행할 구체적 작업>" \
  --reports "<보고 채널·형식(한국어 STE-KO)>" \
  --worktree "<selector>"
```

- `--template`을 지정하면 내장 스킬이 새 봇 홈에 자동 포함된다. 커스텀 총괄 봇은 `--template`을 생략하고 `--purpose`, `--watches`, `--does`, `--reports`를 구체적으로 적는다.
- `--worktree`는 새 봇이 첫 턴에 인수할 워크스페이스가 있을 때만 포함한다.
- 카드는 소유자가 직접 **Create bot**을 클릭해야 실제로 생성된다.

## 4단계: 봇 간 협업(`orchestration send`) 컨텍스트 격리 및 토큰 절감 표준

생성 완료 후 토큰 폭증과 문맥 오염을 막기 위해 아래 핵심 규약을 간결히 반영한다(여러 `SOUL.md`에 장문을 중복 복붙하지 않고 핵심 규칙만 적는다).

- **PR 감사 단일 트리거 및 읽기 전용 정적 감사 (CI 중복 빌드·E2E 금지)**:
  - `github.pr_opened` 자동화를 유일한 최초 감사 트리거로 두고, 구현 봇(`core`·`ui`·`ops`)은 PR 본문 상단에 `Author-Agent`와 `Orchestrator-Item: #<n>`만 기입하며 최초 수동 `[Review]` `handoff`와 비-critical 일반 작업의 워커 내부 중복 외부 리뷰(`review-llm`)를 생략한다(후속 수정 커밋 재감사만 기존 감사 `--chat <id>`로 요청).
  - 교차 감사 워커는 빈 `--worktree new-child` 대신 `--worktree current` 읽기 전용 환경에서 고정 OID diff·원문 조회와 GitHub CI 체크 대조만 수행하며, 로컬 `npm ci`·빌드·전체 테스트·E2E 재실행을 금지한다.
- **스택 PR 1회 `Track A` · 원장 멱등 캐시(`--ledger`) · `plan_doc_only` 중복 면제**:
  - 스택 PR은 하위 개별 PR마다 `Track A`를 부르지 않고 스택 전체 CI green + `reviewer` PASS 후 1회만 심사하며, `decision-gate.mjs --ledger ... --compact`로 동일 PR·버전 지문(`patchId`/`headSha`) 재심사를 차단하고 선행 `TIER_1` 만장일치 원장 승인이 있는 `plan_doc_only` 변경은 중복 패널을 생략한다.
- **3단 컨텍스트 라우팅 · 다중 세션 무경합 분리 · 안전 정리 표준**:
  - 평시 **총괄 `Home Chat`만** 하위 봇(`core·ui·ops·analyst·decision-arbiter`)의 `Home Chat`에 직접 발송하고, **총괄 보조 세션(`chat:<id>`)에서 시작하는 병렬 안건은 처음부터 하위 봇에 `--chat new`로 전용 채팅을 생성**하며, 하위 봇 `Home Chat`도 미결 Item(`orca bot item list --here --status in_progress,needs-you,waiting`)이 열린 중 새 작업이 들어오면 `--to bot:<self> --chat new`로 즉시 자기 분기한다(복귀 주소는 **총괄 소유 `--item <n>`** 일원화).
  - 워커 전체 검증 로그는 `(LOG=$(mktemp /tmp/verify.XXXXXX.log); { ...; } >"$LOG" 2>&1; rc=$?; ...; exit "$rc")` 그룹 리다이렉트로 격리하고, 로컬 감시 서버(`tsx watch`/Vite) 무승인 재기동을 막기 위해 PR 병합 직후에는 메인 체크아웃에 `git pull` 대신 `git fetch origin main`만 실행하며 3중 확인(`MERGED` & `HEAD === headRefOid` & 활성 워커 0 & clean) 후에만 자기 자식 워크트리를 제거한다.
  - 완료된 이슈/PR 장문 기록은 `memory/journal/YYYY-MM.md`로 아카이빙해 각 봇 `MEMORY.md`를 3KB 이하(불변 규칙 중심)로 유지하고, 필요 시 `token-audit.mjs`로 0토큰 실효 비용과 위생 경보를 점검한다.
- **인사성 `status` · 이중 보고 · 수동 CI `Poll` 금지**:
  - 중간 인사성 `--type status`, 워커 전체 테스트 통과 로그 무제한 출력(`> log 2>&1; tail -n 40` 사용), 수동 `gh pr checks` 반복 폴링 루프(`watch-pr` 이벤트 우선)를 금지하며, 단발 로컬 서버 미기동(`4304_DOWN`)은 연속 2거래일 이상일 때만 총괄에 전달한다.
- **총괄 문맥 교체 안전 수칙**:
  - 총괄 Home Chat 누적 토큰이 약 15만 토큰을 넘거나 작업 묶음이 마감되면 소유자에게 전환을 안내하며, 소유자 요청으로 `orca bot new-chat` 실행 전 미결 Item·진행 중 위임·활성 `watch-pr` 대기를 먼저 확인한다.

## 5단계: Orca 채팅 인라인 HTML 시각화 (`orca-chat-visuals`) 및 `gon-orca-bots` 운영 연동

- **인라인 시각 카드(`::orca-visual`) 기본 제공**:
  - `ORCA_CHAT_SCRATCH_DIR` 환경변수가 설정된 Orca 채팅에서 다중 봇 토폴로지 설계안, `token-audit.mjs` 토큰·위생 감사, `gon-stock03-eval.mjs` 스칼라 채점 리포트를 보고할 때는 `/opt/Orca/resources/native-chat-visuals/skills/orca-chat-visuals/SKILL.md` 규격에 따라 `$ORCA_CHAT_SCRATCH_DIR/<name>.html`을 생성하고 본문에 `::orca-visual{file="<name>.html" title="<제목>"}`을 함께 출력한다.
  - 모든 색상은 Orca 라이브 테마 토큰(`var(--background,#fff)`, `var(--foreground,#171717)`, `var(--card,#f8fafc)`, `var(--border,#e2e8f0)`, `var(--chart-1)`-`var(--chart-5)`)과 폴백 값을 쌍으로 작성한다.
- **`gon-orca-bots` 18종 모듈 연동**:
  - 봇 생성 후 운영·감사·트리아지·의사결정 게이트·RSI 등반 요청은 공용 스킬 `gon-orca-bots`(`~/.agents/skills/gon-orca-bots/SKILL.md`)의 표준 CLI로 실행한다.
