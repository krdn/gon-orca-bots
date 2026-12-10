---
name: gon-orca-bots
description: krdn/gon-orca-bots v2.1.2 18종 실행 모듈(스택 레지스트리, 트리아지 라우팅, 의사결정 게이트, Taste 원장, 범용·금융 스칼라 평가, bwrap RSI 러너, 실패 반성·압축 게이트, 컨텍스트 정화·모순 감사, 토큰·위생 점검)과 install.mjs를 실행·점검할 때 사용한다. "멀티프로젝트 라우팅", "스택 스캔", "Docker 포트 점검", "범용 평가기", "토큰 감사", "위생 점검", "컨텍스트 정화", "context-hygiene", "트리아지 라우터", "의사결정 게이트", "취향 원장", "Taste Ledger", "RSI 등반", "rsi-runner", "rsi-reflect", "압축 게이트", "힐클라이밍", "장전 브리핑 채점", "orca-optimizer", "gon-orca-bots" 요청 시 사용.
---

# gon-orca-bots v2.1.2 멀티프로젝트·RSI 통합 운영 스킬

`krdn/gon-orca-bots`(`~/.local/opt/gon-orca-bots`) **18종 모듈**로 개발 4봇(`dev-*`), `gon-stock03` 정기 2봇(`ops`·`analyst`), 공용 3봇(`decision-arbiter`·`orca-optimizer`·`생성봇`)을 운영한다.

## 1. 핵심 원칙 · 모델 이원화 · 안전 불변식

- **경로·무의존성**: `~/orca/projects/gon-orca-bots` (`~/.local/opt/gon-orca-bots`, `decision-arbiter`), 외부 npm `0개`(Node `>=20`), 유휴 토큰 `0`.
- **모델 이원화·폭주·경계**: 본체·분석·감사는 단독 `Gemini 4` 유지. 격리 구현 워커는 일반 `gemini-pro-orchestrator-neon` / 고위험·대형설계 `gemini-pro-orchestrator`(`--effort` 생략)를 쓰되 `kis_order_ledger` `gemini-4-carbon-high --effort high`·`docs_chore` `gemini-4-hydrogen-medium --effort medium`·초동 조사 단독은 예외. 3회 무진전 시 조기 보고하며 `/swarm`·`/teamwork`는 대화형 전용(`disable-model-invocation`, `Quota Heavy`)으로 무인 봇 호출 금지.
- **파이프라인 4대 규칙**:
  1. **Q4·KIS 경계**: `gon-stock03` 개발·리뷰는 `dev-*`, 정기 주식은 `ops`·`analyst`가 맡고 `/tmp/gon-stock03-kis.lock`·실거래·4303/4304·원장 Hard Gate를 강제한다.
  2. **Direct Fast-Path·기상 `handoff`**: 단일 영역은 `--worktree new-child --setup skip` 직통 기동, 원격 CI 유무별 검증 이원화(`SQLX_OFFLINE=true`), 비기상 `status` 대신 `--type handoff`/`reply --id`로 보고한다.
  3. **1R 감사·3P 즉시 전환**: `Author-Agent`(`gemini-pro-orchestrator*` 포함) 가문 반전. 일반 `claude-sonnet-5-5`, 고위험·외부 `claude-opus-5-5`(`--timeout-ms 600000`) 우선, `usageLimitReached` 시 즉시 `worker-stop` 후 3P(`*-high`) 전환, `Blocker=0·Major=0` 시 1R `PASS` 종결.
  4. **시각 카드**: `ORCA_CHAT_SCRATCH_DIR` 설정 시 `orca-chat-visuals/SKILL.md` HTML 카드를 병행 제공한다.

## 2. 작업별 실행 명령 (18종 모듈)

### ① 스택 스캔 및 트리아지 라우팅 (`project-registry.mjs` · `triage-router.mjs`)
`Zero-Exec` 스캔과 `Orchestrator` 이원화·`buildWorkerModelCliArgs`(`--effort` 생략)·3단 감사(`claude` → 3P → Gemini 반전)를 배정한다.

```bash
node ~/.local/opt/gon-orca-bots/project-registry.mjs scan --repo ~/orca/projects/gon-orca-bots --compact
node ~/.local/opt/gon-orca-bots/project-registry.mjs resolve --require-explicit --compact --state '{"repo":"krdn/orca-chat-tts"}'
node ~/.local/opt/gon-orca-bots/triage-router.mjs --require-explicit-project --compact --state '{"repo":"krdn/orca-chat-tts","event":"pr_opened","files":["bin/orca-tts"]}'
```

### ② 범용 TS/Rust/Docker 스칼라 평가 (`universal-eval.mjs` · `eval-harness.mjs` · `gon-stock03-eval.mjs`)
억제 주석(`@ts-ignore`, `eslint-disable`, `#[allow]`, `.skip`) 0건 Hard Gate와 Compose 루프백(`127.0.0.1`/`::1`)·DB 볼륨(`./data`, `./volumes`) 15종을 검증해 `0~100` 채점(`gon-stock03-eval.mjs`는 `briefing`/`replay` 전용).

```bash
node ~/.local/opt/gon-orca-bots/universal-eval.mjs compose-check --repo <저장소경로> --compact
node ~/.local/opt/gon-orca-bots/universal-eval.mjs score --file <report.json> --taste-ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl --compact
```

### ③ 의사결정 게이트 및 계층형 Taste 원장 (`decision-gate.mjs` · `arbiter-eval.mjs` · `taste-ledger.mjs`)
`canonicalRepoKey` 원장 캐시 격리와 비금융·비보안 `FAST_TRACK_OWNER_APPROVAL_LOCKED` 단락, `global → <project>` Taste 병합(`locked`, `disabled`, `[0.1, 3.0]`)을 수행한다.

```bash
node ~/.local/opt/gon-orca-bots/decision-gate.mjs --ledger ~/.orca/bots/decision-arbiter/memory/decisions --compact --state '{"case_id":"prop-1","project":"krdn/gon-stock03","advisoryOnly":true,"prNumber":101,"headSha":"abc1234","question":"PR #101 심사"}'
node ~/.local/opt/decision-arbiter/taste-ledger.mjs export-jev --ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl --project gon-stock03
```

### ④ 샌드박스 RSI 러너 (`rsi-runner.mjs` · `rsi-program.mjs` · `rsi-exec.mjs` · `rsi-guard.mjs` · `rsi-climber.mjs`)
매뉴얼 `docs/RSI_GUIDE_AND_PLAYBOOK.md`, 예제 `examples/rsi/`. `bwrap`+3면 잠금, **2단계 `subject`+`scorer`(fd 3 `nonce`)**, `requireDeterministicGain`, 종료 `0`~`4` 준수.

```bash
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs lock --worktree <링크워크트리> --program-ref HEAD:examples/rsi/program.example.md --compact
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs run --worktree <링크워크트리> --program-ref HEAD:examples/rsi/program.example.md --holdout-dir <외부Holdout> --dry-run --compact
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs verify --run-dir ~/.local/state/gon-orca-bots/rsi/<runId> --worktree <링크워크트리> --compact
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs recover --run-dir ~/.local/state/gon-orca-bots/rsi/<runId> --worktree <링크워크트리> --compact
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs digest --run-dir ~/.local/state/gon-orca-bots/rsi/"$RUN_ID"
```

### ⑤ 0-토큰 실패 부검 반성 및 RRSI 압축 게이트 (`rsi-reflect.mjs`)
Union-Find 군집화·격리 Holdout 대기열(`holdout-candidates.jsonl`) 생성 및 `check-budget`(`SOUL.md` 차단, `SKILL.md` `12288B/250줄`·80% 포화 1-in-1-out·5-gram 중복 `> 0.5`) 검증.

```bash
node ~/.local/opt/gon-orca-bots/rsi-reflect.mjs summarize --as-of 2026-12-01T09:00:00+09:00 --project krdn/gon-orca-bots --decisions-dir ~/.orca/bots/decision-arbiter/memory/decisions --taste-ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl --rsi-dir ~/.local/state/gon-orca-bots/rsi --split-salt-file ~/.local/state/gon-orca-bots/sealed/split.salt --out-holdout-queue ~/.local/state/gon-orca-bots/reflect/holdout-candidates.jsonl --compact
git show master:templates/gon-orca-bots.SKILL.md > /tmp/before-skill.md && node ~/.local/opt/gon-orca-bots/rsi-reflect.mjs check-budget --path SKILL.md --before-file /tmp/before-skill.md --after-file templates/gon-orca-bots.SKILL.md --compact
```

### ⑥ 정화·토큰·사전검사·장후 동기화 (`context-hygiene.mjs` · `token-audit.mjs` · `automation-precheck.mjs` · `post-close-sync.mjs`)
수정 후 `npm test`로 검증하며 `install:system`·`install:souls`는 소유자 승인 후 수동 실행한다.

```bash
node ~/.local/opt/gon-orca-bots/automation-precheck.mjs pr-opened --repo krdn/gon-orca-bots --pr 18 --head-ref-oid abc1234 --compact
node ~/.local/opt/gon-orca-bots/automation-precheck.mjs ci-failed --branch feat/x --default-branch master --has-live-active-worker --compact
node ~/.local/opt/gon-orca-bots/context-hygiene.mjs scan --as-of "$(date -Iseconds)" --compact
node ~/.local/opt/gon-orca-bots/token-audit.mjs --days 7 --compact
npm --prefix ~/orca/projects/gon-orca-bots test && npm --prefix ~/orca/projects/gon-orca-bots run doctor
```
