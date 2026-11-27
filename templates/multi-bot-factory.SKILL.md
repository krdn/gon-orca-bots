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
- 대상 프로젝트의 `worktree` 식별자(`id:<repo-id>::<path>` 또는 `name:<displayName>`)를 확보한다.
  - 주의: 기존에 활성 에이전트가 열린 워크트리를 새 봇에 넘길 경우 소유자 의도를 확인한다.

## 2단계: 역할별 다중 봇 토폴로지 및 `Antigravity + Codex` 2원 모델 표준

프로젝트 특성에 맞게 2-6개의 전문 봇 조합을 설계하고, 중계 토큰 낭비와 동일 계열 자기 검증(Self-Review)을 막기 위해 **`Antigravity`(Gemini 4) + `Codex`(GPT-6.2) 2원 체제**를 기본 적용한다.

| 역할 | 권장 이름 예시 | 기본 에이전트 (`bot.json`) | 권장 모델 · 추론 수준 | 핵심 책임 및 교차 검증 규칙 |
| --- | --- | --- | --- | --- |
| 총괄 오케스트레이터 | `<proj>-orchestrator` | `Antigravity` | `Gemini 4 Argon (High)` / 평시 `Neon (XHigh)` | Jev 1차 분류, 파일 소유권 조율, 고위험 PR `Track A` 회부 및 Hard Gate 관리 |
| 코어 백엔드·CI | `<proj>-core` | `Codex` | `gpt-6.2-astra` (`high`) / 조사·초동 CI `gpt-6.2-sol` (`medium`/`high`) | 백엔드·보안·원장 구현 및 CI 버그 수정 (`PR 오픈 감지` 자동화로 `Argon`이 감사) |
| 프론트엔드·E2E | `<proj>-ui` | `Antigravity` | `Gemini 4 Neon (High)` / 대형 `Neon (XHigh)` | 화면·접근성 구현 및 브라우저 실측 (감사 시 `Codex`로 교차 위임) |
| PR·보안 독립 감사 | `<proj>-reviewer` | `Antigravity` | `Gemini 4 Argon (High)` + `Antigravity` 작성물은 `gpt-6.2-astra`/`sol` (`high`) | **실제 작성 계열 ≠ 감사 계열 반전 원칙** 적용, `PR+head SHA` 중복 감사 억제 |
| 운영·문서·드리프트 | `<proj>-ops` | `Codex` | 일상 `gpt-6.2-sol` (`medium`/`high`) / 선행 설계 스펙 `gpt-6.2-astra` (`high`) | 장전·주간 드리프트 점검, 문서 현행화, 이슈·의존성 트리아지 |
| 도메인 분석·브리핑 | `<proj>-analyst` | `Antigravity` | 정기 `Gemini 4 Neon (High)` / 심층 `Argon (High)` | 공식 데이터 원문 인용·반대 근거 대칭 분석 및 성과 리플레이 평가 |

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

- **PR 감사 단일 트리거 (자동화 우선 · 최초 수동 `handoff` 금지)**:
  - `github.pr_opened` 자동화를 유일한 최초 감사 트리거로 두고, 구현 봇(`core`·`ui`·`ops`)은 PR 본문 상단에 `Author-Agent`와 `Orchestrator-Item: #<n>`만 기입하며 최초 수동 `[Review]` `handoff`를 보내지 않는다(후속 수정 커밋 재감사만 기존 감사 `--chat <id>`로 요청).
- **3단 컨텍스트 라우팅 및 `--item <n>` 복귀 표준화**:
  - 신규 독립 작업(`handoff|question`)은 기존 작업 Item에 연결된 채팅이 없을 때만 최초 1회 `--chat new`로 열고 생성 채팅 ID를 Item에 기록하며, 후속 지시는 기존 `--chat <id>` 또는 수신 봇 소유 `--item <n>`(택일)을 재사용한다.
  - 닫힌 구 Home Chat 단절을 막기 위해 하위 봇 브리프의 결과 복귀 주소는 `chat:<id>` 대신 **총괄 소유 `--item <n>`**으로 일원화한다(`reviewer`도 총괄 `--item <n>`으로 `PR·head SHA·감사 모델·판정·근거`를 `--type status` 1회만 회신).
- **인사성 `status` · 이중 보고 · 반복 `Poll` 금지**:
  - *"착수했다"*, *"병합 완료 사후 인사"* 등 중간 `--type status` 발송과 워커 대기 중 반복 `Poll` 루프를 금지한다. 자동화(`resultsTo: chat`)는 이상·조치 필요 건만 총괄에 1회 전달해 이중 보고를 막는다.
- **총괄 문맥 교체 안전 수칙**:
  - 총괄 Home Chat 누적 토큰이 약 15만 토큰을 넘거나 작업 묶음이 마감되면 소유자에게 전환을 안내하며, 소유자 요청으로 `orca bot new-chat` 실행 전 미결 Item·진행 중 위임·활성 `watch-pr` 대기를 먼저 확인한다.
