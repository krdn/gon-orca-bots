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

- 동일 역할 봇이 이미 있으면 중복 생성하지 않고 역할 조정·통합을 제안한다.
  - **`gon-orca-bots v2.1.2` Q4 통합 원칙**: `krdn/gon-stock03` 포함 전 소프트웨어 프로젝트의 개발·PR·리뷰·문서·의존성·주간 구조 점검은 공용 개발 4봇(`dev-orchestrator · dev-core · dev-ui · dev-reviewer`, `ops→dev-core`) + 공용 3봇(`decision-arbiter · orca-optimizer · 생성봇`)으로 통합한다(`gon-stock03` 평일 장전·장후 정기 주식 작업만 전용 `gon-stock03-ops`·`analyst` 유지, `/tmp/gon-stock03-kis.lock`·실거래·4303/4304·원장 Hard Gate 불변). 신규 저장소는 `dev-*`를 `--chat new` + `[<slug>]`로 재사용하고 공용 이벤트 자동화 3건 허용목록(`in=github:...`)에 추가한다.
- 대상 프로젝트 `worktree` 식별자(`id:<repo-id>::<path>` 또는 `name:<displayName>`)를 확보하며, 활성 에이전트 워크트리 이관 전 소유자 의도를 확인한다.

## 2단계: 역할별 다중 봇 토폴로지 및 `Gemini 4 ↔ 3단계 이종 가문` 표준

프로젝트 특성에 맞게 2-6개 전문 봇을 설계하고, 자기 검증(Self-Review)과 단일 쿼터 고갈을 막기 위해 총괄·구현·운영·분석은 **`Antigravity` `Gemini 4`**, 독립 교차 감사는 **3단계 이종 사다리(① 1순위 Antigravity 3P `claude-sonnet-5-5-high` → ② 2순위 비상 `codex` `gpt-6.2-sol` `medium` → ③ 3순위 서브모델 반전 `Gemini 4` + 동일 가문 표기·Track A/소유자 확인 가드)** 체제를 적용한다(미가입 로컬 `claude` 기본 기동 및 3P `Opus`·Codex `gpt-6.3-astra` 금지).

| 역할 | 권장 이름 예시 | 기본 에이전트 (`bot.json`) | 권장 모델 · 추론 수준 | 핵심 책임 및 교차 검증 규칙 |
| --- | --- | --- | --- | --- |
| 총괄 오케스트레이터 | `<proj>-orchestrator` | `Antigravity` | 평시 `Neon (High)` / 비금융 대형 `Neon (XHigh)` / 고위험 경계 `Carbon (High)` | Jev 1차 분류, 파일 소유권 조율, 고위험 PR `Track A` 회부 및 Hard Gate 관리 |
| 코어 백엔드·CI | `<proj>-core` | `Antigravity` | 일반 `Neon (High)` · 비금융 대형 `Neon (XHigh)` · 고위험 `Carbon (High)` · 초동 CI `Hydrogen (Medium)` | 백엔드·보안·원장 구현, 문서·주간 구조 점검, CI 수정 (`PR 오픈 감지`로 3P `Sonnet 5.5` → 비상 `Codex Sol` 교차 감사) |
| 프론트엔드·E2E | `<proj>-ui` | `Antigravity` | `Gemini 4 Neon (High)` / 대형 `Neon (XHigh)` / 단순 `Hydrogen (High)` | 화면·접근성 구현 및 브라우저 실측 (Antigravity 3P `claude-sonnet-5-5-high` → 비상 `codex` `gpt-6.2-sol` 교차 감사) |
| PR·보안 독립 감사 | `<proj>-reviewer` | `Antigravity` *(워커: 1순위 3P `Sonnet 5.5` → 2순위 `codex` `gpt-6.2-sol`)* | 기동·문서 `Hydrogen (High)` + ① 1순위 Antigravity 3P `claude-sonnet-5-5-high` (`high`, 3P Opus 금지) → ② 2순위 비상 `codex` `gpt-6.2-sol` (`medium`, Astra 금지) → ③ 3순위 서브모델 반전 `Gemini 4` *(고위험 `Carbon↔Neon XHigh`, 일반 `Neon→Hydrogen High`, 동일 가문 표기·가드 / `Claude`·`Codex` 작성은 일반 `Neon High`·고위험 `Carbon High` 반전)* | **작성 가문 반전** · 3단계 사다리 · `PR+head SHA` 중복 억제 |
| 정기 운영 (특수) | `<proj>-ops` | `Antigravity` | 일상 `Hydrogen (Medium)` | 장전·장후 정기 주식 점검 및 결정론 시세 동기화 (`gon-stock03-ops` 유지) |
| 도메인 분석·브리핑 | `<proj>-analyst` | `Antigravity` | 정기 `Neon (High)` / 심층 `Neon (XHigh)` · `Carbon (High)` | 공식 원문 인용·반대 근거 대칭 분석 및 성과 리플레이 (`gon-stock03-analyst` 유지) |

- 모든 봇은 읽기·보고(`Never` 규칙)로 시작하며 병합·댓글·배포 등 외부 변경은 소유자 승인 게이트를 명시한다.

## 3단계: `orca bot create --offer` 연속 실행으로 생성 카드 제안

설계가 확정되면 봇마다 `orca bot create --offer`로 생성 카드를 제시한다.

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

- `--template` 지정 시 내장 스킬이 자동 포함된다. 커스텀 총괄 봇은 `--template` 생략 후 목적·감시·작업·보고를 구체 기재한다.
- `--worktree`는 첫 턴 인수 워크스페이스가 있을 때만 포함하며, 카드는 소유자가 **Create bot** 클릭 시 생성된다.

## 4단계: 봇 간 협업(`orchestration send`) 컨텍스트 격리 및 토큰 절감 표준

토큰 폭증과 문맥 오염을 막기 위해 아래 핵심 규약만 간결히 반영한다(여러 `SOUL.md` 장문 중복 복붙 금지).

- **PR 감사 단일 트리거 · 읽기 전용 정적 감사 (CI 중복 빌드·E2E 금지)**:
  - `github.pr_opened` 자동화를 유일한 최초 감사 트리거로 두고 구현 봇은 PR 상단에 `Author-Agent`·`Orchestrator-Item: #<n>`만 기입하며 최초 수동 `[Review]` `handoff`와 비-critical 중복 `review-llm`을 생략한다(후속 보완 재감사만 기존 `--chat <id>` 요청).
  - 교차 감사 워커는 `--worktree current` 읽기 전용으로 고정 OID diff·원문 조회와 GitHub CI 체크 대조만 수행하며 로컬 `npm ci`·빌드·E2E 재실행을 금지한다.
- **스택 PR 1회 `Track A` · 원장 멱등 캐시(`--ledger`) · `plan_doc_only` 면제**:
  - 스택 PR은 전체 CI green + `reviewer` PASS 후 1회만 `Track A` 심사하고, `decision-gate.mjs --ledger ... --compact`로 동일 지문(`patchId`/`headSha`) 재심사를 차단하며, 선행 `TIER_1` 만장일치 승인된 `plan_doc_only`는 중복 패널을 생략한다.
- **3단 컨텍스트 라우팅 · 무경합 세션 분리 · 안전 정리**:
  - 평시 **총괄 `Home Chat`만** 하위 봇 `Home Chat`에 직접 발송하고, 보조 세션(`chat:<id>`) 병렬 안건은 처음부터 `--chat new`를 생성하며, 하위 봇 `Home Chat`도 미결 Item(`in_progress,needs-you,waiting`)이 있으면 `--to bot:<self> --chat new`로 즉시 자기 분기한다(복귀는 총괄 `--item <n>` 일원화).
  - 검증 로그는 `(LOG=$(mktemp /tmp/verify.XXXXXX.log); { ...; } >"$LOG" 2>&1; rc=$?; ...; exit "$rc")`로 격리하고, PR 병합 직후 메인 체크아웃은 `git pull` 대신 `git fetch origin main`만 실행하며 3중 확인(`MERGED` & `HEAD === headRefOid` & 활성 워커 0 & clean) 후에만 자기 자식 워크트리를 제거한다.
  - 완료 기록은 `memory/journal/YYYY-MM.md`로 아카이빙해 `MEMORY.md`를 3KB 이하로 유지하고 `token-audit.mjs`로 비용·위생을 점검한다.
- **인사성 `status` · 이중 보고 · 수동 CI `Poll` 금지**:
  - 중간 인사성 `--type status`, 전체 로그 무제한 출력(`tail -n 40` 사용), 수동 `gh pr checks` 폴링(`watch-pr` 우선)을 금지하며, 단발 `4304_DOWN`은 연속 2거래일 이상일 때만 에스컬레이션한다.
- **총괄 문맥 교체**: 누적 약 15만 토큰 도달 또는 작업 묶음 마감 시 소유자에게 전환을 안내하고 `orca bot new-chat` 전 미결 Item·위임·`watch-pr`를 확인한다.

## 5단계: 인라인 HTML 시각화 (`orca-chat-visuals`) 및 `gon-orca-bots` 18종 연동

- **`::orca-visual` 제공**: `ORCA_CHAT_SCRATCH_DIR` 설정 채팅에서 토폴로지·`token-audit.mjs`·`gon-stock03-eval.mjs` 보고 시 `/opt/Orca/resources/native-chat-visuals/skills/orca-chat-visuals/SKILL.md` 규격으로 `$ORCA_CHAT_SCRATCH_DIR/<name>.html`을 생성하고 `::orca-visual{file="<name>.html" title="<제목>"}`을 출력한다(색상은 Orca 테마 토큰 `var(--background,#fff)`, `var(--foreground,#171717)`, `var(--card,#f8fafc)`, `var(--border,#e2e8f0)`, `var(--chart-1)`-`var(--chart-5)`와 폴백 쌍 사용).
- **`gon-orca-bots` 18종 모듈**: 생성 후 운영·감사·트리아지·의사결정·RSI 등반은 공용 스킬 `gon-orca-bots`(`~/.agents/skills/gon-orca-bots/SKILL.md`) 표준 CLI로 실행한다.
