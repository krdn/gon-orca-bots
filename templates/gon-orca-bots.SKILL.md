---
name: gon-orca-bots
description: krdn/gon-orca-bots v2.1.2 프레임워크의 17종 실행 모듈(멀티프로젝트 Zero-Config 스택 레지스트리, 동적 트리아지 라우팅, 네임스페이스 의사결정 게이트, 계층형 인간 안목 원장, 범용 TS/Rust/Docker 및 금융 스칼라 정량 평가, bwrap 샌드박스 무인 RSI 러너 및 0-토큰 실패 반성·압축 게이트, 장후 동기화, 자동화 사전 검사, 토큰·위생 감사)과 부트스트랩 설치·진단기(install.mjs)를 실행·점검·온보딩할 때 사용한다. "멀티프로젝트 라우팅", "스택 스캔", "Docker 포트 점검", "범용 평가기", "토큰 감사", "위생 점검", "트리아지 라우터", "의사결정 게이트", "취향 원장", "Taste Ledger", "RSI 등반", "rsi-runner", "rsi-reflect", "압축 게이트", "힐클라이밍", "장전 브리핑 채점", "orca-optimizer", "gon-orca-bots" 요청 시 사용.
---

# gon-orca-bots v2.1.2 멀티프로젝트·RSI 통합 운영 스킬

`krdn/gon-orca-bots`(`~/orca/projects/gon-orca-bots`, 중립 배포 경로 `~/.local/opt/gon-orca-bots`, `v2.1.2`)의 **17종 실행 모듈**을 표준 CLI로 호출해 **범용 중립 4봇(`dev-orchestrator`, `dev-core`, `dev-ui`, `dev-reviewer`)**, **금융 전용 6봇(`gon-stock03-*`)**, **전 프로젝트 공용 3봇(`decision-arbiter`, `orca-optimizer`, `생성봇`)** 총 13봇 생태계를 무충돌로 운영한다.

## 1. 핵심 원칙 및 군단 분리 불변식

- **기본 루트**: `~/orca/projects/gon-orca-bots` (중립 링크 `~/.local/opt/gon-orca-bots` → `~/.local/opt/gon-stock03-bot`, 위원회 `~/.local/opt/decision-arbiter`)
- **무의존성 · 유휴 토큰 `0`**: 외부 npm 패키지 `0개`(Node.js `>=20.0.0`), 범용 4봇은 `Antigravity` 런타임(`Look around` 미실행) · 자체 `cron 0건`.
- **멀티프로젝트 4대 안전 불변식**:
  1. **군단 이원화 (`GON_STOCK03_FLEET_BOTS` vs `GENERIC_FLEET_BOTS`)**: `canonicalRepoKey === "krdn/gon-stock03"`만 금융 6봇과 `/tmp/gon-stock03-kis.lock`을 쓰며, 그 외 모든 저장소는 `bot:dev-*` 범용 4봇(`ops: null → dev-core`)과 `--chat new` + `[<slug>]` 세션으로 격리한다.
  2. **저장소 ID 허용목록 이벤트 분리**: GitHub 자동화는 `in=workspace` 대신 비금융 저장소 ID 허용목록(`1474543976`, `1476186472`, ...)을 써서 `gon-stock03`(`1457793681`)과의 이중 발화를 차단한다.
  3. **오프라인 검증 & CI 미구축 가드**: `verifyCommands`는 `SQLX_OFFLINE=true` 및 `DATABASE_URL`/토큰 제거로 `192.168.0.5` 운영 DB 접촉을 차단하며, 원격 CI 없는 PR은 `dev-reviewer`가 격리 오프라인 검증 1회를 직접 수행한다.
  4. **인라인 시각 카드**: `ORCA_CHAT_SCRATCH_DIR` 설정 채팅 보고 시 `orca-chat-visuals/SKILL.md` HTML 카드를 병행 제공한다.

## 2. 작업별 실행 명령 (17종 모듈)

### ① 스택 레지스트리 및 트리아지 라우팅 (`project-registry.mjs` · `triage-router.mjs`)
`Zero-Exec`(심볼릭 링크 거부, `--base-ref` `git show` 위변조 방어)로 TS/Rust/Docker 스택을 스캔하고 `Gemini 4 ↔ Claude 5.5` 이종 가문 워커를 배정한다.

```bash
node ~/.local/opt/gon-orca-bots/project-registry.mjs scan --repo /home/gon/orca/projects/gon-orca-bots --compact
node ~/.local/opt/gon-orca-bots/project-registry.mjs resolve --require-explicit --compact --state '{"repo":"krdn/orca-chat-tts"}'
node ~/.local/opt/gon-orca-bots/triage-router.mjs --require-explicit-project --compact --state '{"repo":"krdn/orca-chat-tts","event":"pr_opened","files":["bin/orca-tts"]}'
```

### ② 범용 TS/Rust/Docker 스칼라 평가 (`universal-eval.mjs` · `eval-harness.mjs` · `gon-stock03-eval.mjs`)
빈 증거·테스트 삭제·신규 억제 주석(`@ts-ignore`, `eslint-disable`, `#[allow]`, `.skip`) 0건 Hard Gate와 Compose 루프백(`127.0.0.1`/`::1`)·DB 호스트 볼륨(`./data`, `./volumes`) 15종 매트릭스를 검증해 `0~100` 점수를 산출한다(`gon-stock03-eval.mjs`는 금융 `briefing`/`replay` 전용).

```bash
node ~/.local/opt/gon-orca-bots/universal-eval.mjs compose-check --repo <저장소경로> --compact
node ~/.local/opt/gon-orca-bots/universal-eval.mjs score --file <report.json> --taste-ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl --compact
```

### ③ 의사결정 게이트 및 계층형 Taste 원장 (`decision-gate.mjs` · `arbiter-eval.mjs` · `taste-ledger.mjs`)
`canonicalRepoKey` 단위 `--ledger` 캐시 격리와 기록 순서 무관 `global → <project>` 2단계 Taste 병합(`locked` 보호, `disabled` 툼스톤, `[0.1, 3.0]` 클램프)을 수행한다.

```bash
node ~/.local/opt/gon-orca-bots/decision-gate.mjs --ledger ~/.orca/bots/decision-arbiter/memory/decisions --compact --state '{"case_id":"prop-1","project":"krdn/gon-stock03","advisoryOnly":true,"prNumber":101,"headSha":"abc1234","question":"PR #101 심사"}'
node ~/.local/opt/decision-arbiter/taste-ledger.mjs export-jev --ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl --project gon-stock03
```

### ④ 커널 샌드박스 무인 RSI 러너 (`rsi-runner.mjs` · `rsi-program.mjs` · `rsi-exec.mjs` · `rsi-guard.mjs` · `rsi-climber.mjs`)
상세 매뉴얼은 `docs/RSI_GUIDE_AND_PLAYBOOK.md`, 스타터 예제는 `examples/rsi/` 참조.
- **불변식**: 링크 워크트리(`rsi/`), `bwrap`, `program.md` Git blob 3면 잠금, **2단계 `subject`(무Git·무Holdout)+`scorer`(무워크트리·fd 3 `nonce`)**(단일 `argv` 금지), `requireDeterministicGain`, 종료 `0`/`1`(전회차 예외)/`2`(계약·격리)/`3`(보안 격리)/`4`(샌드박스 불가·복구 보류).

```bash
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs lock --worktree <링크워크트리> --program-ref HEAD:examples/rsi/program.example.md --compact
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs run --worktree <링크워크트리> --program-ref HEAD:examples/rsi/program.example.md --holdout-dir <외부Holdout> --dry-run --compact
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs verify --run-dir ~/.local/state/gon-orca-bots/rsi/<runId> --worktree <링크워크트리> --compact
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs recover --run-dir ~/.local/state/gon-orca-bots/rsi/<runId> --worktree <링크워크트리> --compact
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs digest --run-dir ~/.local/state/gon-orca-bots/rsi/<runId>
```

### ⑤ 0-토큰 실패 부검 반성 및 RRSI 압축 게이트 (`rsi-reflect.mjs`)
0-토큰 Union-Find 군집화 및 격리 Holdout 대기열(`holdout-candidates.jsonl`, 승인 전 봉인 금지)을 생성한다. `check-budget`은 `SOUL.md` 영구 차단, `SKILL.md` `12288B/250줄`·`MEMORY.md` `3000B/40줄`·80% 포화 1-in-1-out·5-gram 중복 `> 0.5`를 검사한다.

```bash
node ~/.local/opt/gon-orca-bots/rsi-reflect.mjs summarize --as-of 2026-12-01T09:00:00+09:00 --project krdn/gon-orca-bots --decisions-dir ~/.orca/bots/decision-arbiter/memory/decisions --taste-ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl --rsi-dir ~/.local/state/gon-orca-bots/rsi --split-salt-file ~/.local/state/gon-orca-bots/sealed/split.salt --out-holdout-queue ~/.local/state/gon-orca-bots/reflect/holdout-candidates.jsonl --compact
git show master:templates/gon-orca-bots.SKILL.md > /tmp/before-skill.md && node ~/.local/opt/gon-orca-bots/rsi-reflect.mjs check-budget --path SKILL.md --before-file /tmp/before-skill.md --after-file templates/gon-orca-bots.SKILL.md --compact
```

### ⑥ 0-토큰 감사·사전 검사·장후 동기화 및 부트스트랩 검증 (`token-audit.mjs` · `automation-precheck.mjs` · `post-close-sync.mjs`)
수정 후 97종 테스트를 검증하며, 로컬 런타임 반영(`install:system`)·`SOUL.md` 덮어쓰기(`install:souls`)는 소유자 승인 후 수동 실행한다.

```bash
node ~/.local/opt/gon-orca-bots/token-audit.mjs --days 7 --compact
npm --prefix ~/orca/projects/gon-orca-bots test
npm --prefix ~/orca/projects/gon-orca-bots run doctor
```
