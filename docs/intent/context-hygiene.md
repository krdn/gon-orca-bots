# `context-hygiene` 의도 선언문 (Intent Statement)

- **관련 안건**: Orca Orchestrator Item `#313`
- **확정 일자**: 2026-12-02 (KST)
- **대상 저장소**: `krdn/gon-orca-bots` (1단계 PR-A 결정론 린터 완료 · PR-B 고위험 Q4 라우팅·리뷰 Gemini 폴백·SOUL 템플릿 5종 반영)
- **상세 설계서**: [context-hygiene-spec.md](../plans/context-hygiene-spec.md)

---

## 1. 핵심 의도 요약 (Outcome · User · Why now · Success · Constraint · Out of scope)

### Outcome (달성하려는 결과)
다중 봇 생태계(`dev-*`, `gon-stock03-*`, 공용 3봇)의 `SOUL.md`·`MEMORY.md`·`SKILL.md`·절차 노트(`memory/*.md`)·라우팅 프로필·정적 `.mjs` 기본값·템플릿·열린 Item·`claude-mem` 주입 기억 사이에 누적된 **정책 충돌·구형 규칙·위험 명령 지시·형식 오염**을 0-LLM 토큰 결정론 스캐너(`src/context-hygiene.mjs`)로 자동 탐지하고, 소유자가 안전하게 검토·승인할 수 있는 로컬 교체안 번들과 일일 `critical` 즉시 알림 게이트를 구축한다.

### User (사용자 및 소비 주체)
- **최종 승인·결정자**: 시스템 소유자 (주간 교체안 승인 Item, 일일 `critical` 경보 Item, 라벨링 정답 확정 및 2단계 승인 담당).
- **자동 감사 실행자**: `orca-optimizer` 봇 (월요일 주간 감사 `2e787d1f` ⑥단계 및 일일 08:05 KST `gate` 사전 검사).
- **구현·감사 협업자**: `dev-orchestrator` · `dev-core` · `dev-reviewer` · `decision-arbiter` (PR-A/PR-B 단계별 검증 및 감사).

### Why now (지금 수행해야 하는 이유)
1. **안전 경계 충돌(P1 `critical`)**: 일부 봇 메모리와 절차 노트에 3중 확인(`MERGED`+`HEAD=headRefOid`, 활성 터미널 `0`, 클린 워킹트리) 없는 강제 워크트리 정리 지시가 잔존해 작업물 유실 위험이 존재한다.
2. **라우팅·템플릿·메모리 불일치(P2·P3·P4)**: 소유자가 확정한 Q4 역할 분담 기준선과 저장소 프로필·라우터 기본값·SOUL 템플릿·봇 메모리 사이에 불일치가 발견되었으며, 현 상태에서 `install:souls`를 실행하면 배포본이 Q4 이전 상태로 되돌아가는 회귀 위험이 있다.
3. **기억 재주입 루프 방지 필요**: 감사 과정에서 원문을 그대로 출력하거나 `claude-mem` 제외 설정 없이 반복 점검하면 오염 문장이 관찰 DB에 재주입되는 악순환이 발생한다.

### Success (성공 기준)
1. **탐지 정확도와 오탐 방지**: 정책에 등록된 규칙(`CH001`~`CH009`, `CM001`~`CM003`)과 오탐 방지 가드(`G1`~`G7` 및 `## Never` 부정 헤딩 상속)가 합성 회귀 픽스처에서 유효 기록 오탐 `0건`, 핵심 충돌 전수 탐지를 달성한다.
2. **무수정·무노출·결정론 보장**: `scan` 출력(stdout·JSON·Markdown·stderr)에 원문·비밀값·토큰·계좌번호·URL query가 `0바이트`로 차단되고, 동일 입력·파일 순서 무관 바이트 동일성과 줄 이동 `fingerprint` 불변성이 검증된다.
3. **격리 배포·독립 실행**: 외부 npm 의존성 `0개`와 Node.js `>=20.0.0` 호환(동적 `node:sqlite`)을 유지하며, 임시 `HOME` 배포 후 배포 위치에서 단독 실행이 성공하고 `ARBITER_RUNTIME_MODULES` 8종 불변을 유지한다.
4. **PR 위험도 분리**: 봇 동작을 바꾸지 않는 PR-A(린터·문서·테스트)와 고위험 동작 변경 PR-B(Q4 라우팅·감사 실행기·템플릿)를 명확히 분리해 교차 감사와 승인 게이트를 준수한다.

### Constraint (절대 제약 및 불변식)
- **읽기 전용·무적용 원칙**: `src/context-hygiene.mjs`에 `apply`·`delete`·`forget`·DB 쓰기·네트워크·자식 프로세스(Python/`sqlite3` 포함)를 구현하지 않는다.
- **경로 감옥과 파일 권한**: 모든 출력 파일은 `realpath` 기준 `~/.local/state/gon-orca-bots/context-hygiene/` 하위로 엄격 제한하고, 심볼릭 링크·FIFO·경로 탈출(`..`)·기존 파일 덮어쓰기를 거부하며 디렉터리 `0700`·파일 `0600` 권한을 강제한다(`notified.json`만 같은 폴더 임시 파일 + atomic rename 허용).
- **의존성 격리**: `src/context-hygiene.mjs`는 Node 내장 모듈과 `./rsi-guard.mjs`만 참조하며 `scripts/install.mjs`를 import하지 않는다. `ARBITER_RUNTIME_MODULES`(8종)에 편입하지 않는다.
- **실데이터 무복사**: 저장소 문서·테스트·픽스처에는 실제 로컬 `MEMORY.md` 원문, 비밀값, 실제 `claude-mem` 관찰 원문을 절대 복사하지 않고 최소화된 합성 픽스처만 사용한다.
- **승인 게이트 엄수**: PR-B 병합 전 `install:souls` 실행을 금지하며, `install:system`, `MEMORY.md`/`SOUL.md` 수정, `orca bot memory forget`, `~/.claude-mem/settings.json` 변경, 자동화 등록·수정은 모두 별도 소유자 승인을 거친다.

### Out of scope / Non-goals (비목표)
- **자율 수정·자동 `forget`**: 린터나 자동화 에이전트가 소유자 승인 없이 봇 `MEMORY.md`·`SOUL.md`·`SKILL.md` 또는 `claude-mem.db`를 직접 수정·삭제하지 않는다.
- **범용 LLM 의미 모순 탐지**: 1단계는 정책에 등록된 결정론 규칙만 확정하며, 미등록 자유 문장의 일반 의미 모순까지 전수 탐지한다고 주장하지 않는다.
- **PR-A와 PR-B의 승인 경계 분리**: PR-A에서는 린터·문서·테스트만 도입했고, 고위험 동작 변경(`profiles/gon-stock03.json`, `src/triage-router.mjs`, `src/project-registry.mjs`, SOUL 템플릿 5종)은 본 PR-B에서 별도 교차 감사·Track A·소유자 최종 승인을 거쳐 반영한다. 실제 `$HOME` 런타임 배포(`install:system`/`install:souls`)는 PR-B 병합 후 별도 승인 절차로 유지한다.
- **1단계 내 무인 RSI 등반 실행**: 1단계는 라벨링 큐 내보내기 계약(`context-hygiene-label/1`)과 Holdout 봉인 설계까지만 준비하며, 2단계 조건부 RSI는 7대 진입 조건 충족과 소유자 별도 승인 전까지 개시하지 않는다.
- **토큰·크기 중복 감사**: 토큰 사용량, 결정 원장 중복, `MEMORY.md`/`SKILL.md` 크기·압축 예산은 기존 `token-audit.mjs`와 `rsi-reflect.mjs`가 계속 전담한다.

---

## 2. Q2~Q4 및 P2 소유자 확정 기준선 (Item `#313`)

| 항목 | 확정 내용 | 적용 경계 |
| --- | --- | --- |
| **Q2 (적용 방식)** | 1단계는 **읽기 전용 탐지 + 로컬 교체안(`propose`) + 승인 후 담당 봇 수동 1건씩 적용**만 허용한다. | `apply`·`delete`·`forget` CLI 미구현, 자동 수정 금지 |
| **Q3 (알림·감사 주기 · 자동화 2건 활성화)** | 월요일 주간 감사(`2e787d1f`) ⑥단계 및 매일 08:05 KST `critical` 즉시 알림 `gate` 자동화 **2건 모두 소유자 승인으로 활성화 완료**되었다. | `info` 단독은 승인 Item 미생성, `complete:false`에서는 알림 기록 삭제 금지 |
| **Q4 (봇 역할 분담 + 주간 구조 점검 이관)** | `krdn/gon-stock03`의 **개발·PR·리뷰·문서·의존성 및 월요일 08:00 주간 구조 점검(`4865af35` → `dev-core` 이관 완료)**은 공용 `dev-*` 군단(`dev-orchestrator`·`dev-core`·`dev-ui`·`dev-reviewer`, `ops: "bot:dev-core"`)이 전담하고, **평일 장전·장후 정기 주식 작업은 전용 봇**(`gon-stock03-ops`·`gon-stock03-analyst`)이 유지한다. | KIS 단일 잠금(`/tmp/gon-stock03-kis.lock`)·실거래/모의 주문·정정·취소·전략 기동·4303/4304·SQLite 원장 Hard Gate 100% 불변, 전용 봇 임의 삭제·비활성화 금지 |
| **P2 (리뷰 실행기 및 3단계 이종 사다리 확정)** | 기본 이종 가문 감사 워커(`claude=disabled`, `codex=emergency_only`)는 **① 1순위 Antigravity 3P 상한 `claude-sonnet-5-5-high`** (`--agent antigravity --model claude-sonnet-5-5-high --effort high`, 고위험 포함 3P `Opus` 금지) → **② 2순위 3P 정상 소진 시 비상 `codex` `gpt-6.2-sol`** (`effort: "medium"`, `gpt-6.3-astra` 금지) → **③ 3순위 3P·Codex 모두 소진 시 서브모델 반전 Gemini 4** (고위험 `Carbon → gemini-4-neon-xhigh` / `Neon → gemini-4-carbon-high`, 일반 `Neon → gemini-4-hydrogen-high`) 순서를 사용한다 *(로컬 `claude` CLI는 향후 재가입 `claude: enabled` 시만 `model-advisor` 경유 복귀)*. | 작성자가 Gemini 계열인 경우 `fallbackReviewWorker`에 `sameFamilyFallback: true`, `requiresTrackAOnFallback: true`, `requiresOwnerConfirmationOnFallback: true`를 전 경로 통일 명시하고 판정문에 **"동일 가문 폴백 감사"** 및 `Track A`/소유자 확인 가드를 유지한다. |

---

## 3. 금지 사항 체크리스트

1. 메인 체크아웃 직접 수정, PR-B 병합 전 `install:souls` 실행, 미승인 `install:system` 실행을 금지한다.
2. `scan` 출력, 채팅 보고, Item 본문, PR 본문에 봇 메모리 원문·관찰 본문·토큰·계좌번호·URL query를 넣지 않는다.
3. 감사 실행 세션에서 `save_memory`·`work_state_write`를 호출하거나 다른 봇·외부 워크트리로 감사를 위임하지 않는다.
4. `claude-mem` 제외 설정 적용 후 canary 검증에서 1건이라도 기록·주입이 감지되면 자동화를 켜지 않고 즉시 원복한다.
5. 2단계 RSI를 통과하더라도 자동 적용(무승인 `MEMORY.md`/`SOUL.md` 수정)은 영구적으로 허용하지 않는다.
