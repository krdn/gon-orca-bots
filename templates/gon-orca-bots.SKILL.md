---
name: gon-orca-bots
description: krdn/gon-orca-bots v2.1.2 22종 모듈(스택 레지스트리, 트리아지, OAuth 모델 어드바이저, 의사결정 게이트, Taste 원장, 범용·금융 평가, bwrap RSI, 반성·압축 게이트, 컨텍스트 정화, 토큰 감사, 프로젝트 아틀라스)과 install.mjs 실행·점검. "멀티프로젝트 라우팅", "스택 스캔", "Docker 포트 점검", "범용 평가기", "토큰 감사", "위생 점검", "컨텍스트 정화", "context-hygiene", "트리아지 라우터", "의사결정 게이트", "취향 원장", "Taste Ledger", "RSI 등반", "rsi-runner", "rsi-reflect", "압축 게이트", "힐클라이밍", "장전 브리핑 채점", "model-advisor", "모델 추천", "OAuth 모델", "project-atlas", "프로젝트 아틀라스", "orca-optimizer", "gon-orca-bots" 요청 시 사용.
---

# gon-orca-bots v2.1.2 멀티프로젝트·RSI 통합 운영 스킬

`krdn/gon-orca-bots`(`~/.local/opt/gon-orca-bots`) **22종 모듈**로 개발 4봇(`dev-*`)·`gon-stock03` 정기 2봇(`ops`·`analyst`)·공용 4봇(`decision-arbiter`·`orca-optimizer`·`model-advisor`·`생성봇`)을 운영한다.

## 1. 핵심 원칙 · 단독 모델 · 3P 상한 · 안전 불변식

- **경로·무의존성**: `~/orca/projects/gon-orca-bots` (`~/.local/opt/gon-orca-bots`, `decision-arbiter`), 외부 npm `0`, Node `>=20`, 유휴 토큰 `0`.
- **단독 모델·경계**: 본체·구현·감사 모두 단독 모델(일반 `gemini-4-neon-high`, 비금융 대형 `gemini-4-neon-xhigh` [`--effort` 생략], 고위험·`kis_order_ledger`·`security_infra_db`·DB 마이그레이션·`build.rs` `gemini-4-carbon-high`, 문서·위생 `gemini-4-hydrogen-medium`/`high`). 3회 무진전 조기 보고, 500줄 초과 통읽기 금지, `/swarm`·`/teamwork` 대화형 전용.
- **파이프라인 4대 규칙**:
  1. **Q4·KIS**: `gon-stock03` 개발·리뷰는 `dev-*`, 정기 주식은 `ops`·`analyst`, `/tmp/gon-stock03-kis.lock`·실거래·4303/4304·원장 Hard Gate 강제.
  2. **Fast-Path·기상 `handoff`**: `--worktree new-child --setup skip` 직통 기동, CI 유무별 검증 이원화(`SQLX_OFFLINE=true`), `--type handoff`/`reply --id` 보고.
  3. **1R 감사·3단계 이종 사다리(3P·Codex 리뷰 전용)**: `Author-Agent` 반전(구현·최적화 봇 3P·Codex 폴백 금지). 1순위 3P(일반 `claude-sonnet-5-5-high`, 고위험 `claude-opus-5-5-high`, `<0.25` 강등, `<=0.05` 전환) → 2순위 `codex` `gpt-6.2-sol`(`medium`, 5h `<=0.30` 차단, `orca-usage-readings.json`, `gpt-6.3-astra` 금지) → 3순위 `gemini-4-carbon-high`(`Carbon` 작성 시 `gemini-4-neon-xhigh` + Track A), `Blocker=0·Major=0` 1R `PASS`·R2 델타.
  4. **반자동 봇 협업·시각 카드**: 일회성은 12개 상설 봇·`worker-start`로 처리(Bot Sprawl 방지), 상설 역할 공백 시만 `dev-orchestrator`가 `bot:생성봇` `--type question` 자문 → 현재 채팅 `orca bot create --offer` 승인 → `--type handoff` 위임. `ORCA_CHAT_SCRATCH_DIR` 시 `orca-chat-visuals/SKILL.md` 병행.

## 2. 작업별 실행 명령 (22종 모듈 · `OPT=~/.local/opt/gon-orca-bots`)

### ① 스택 스캔·트리아지 (`project-registry.mjs` · `triage-router.mjs`)
`Zero-Exec` 스캔·단독 `Gemini 4`·3단 감사·`model-advisor` 오버레이(`--no-advisor`/`--advisor-home`/`--advisor-offline`) 배정.

```bash
node "$OPT/project-registry.mjs" scan --repo ~/orca/projects/gon-orca-bots --compact
node "$OPT/project-registry.mjs" resolve --require-explicit --compact --state '{"repo":"krdn/orca-chat-tts"}'
node "$OPT/triage-router.mjs" --require-explicit-project --compact --state '{"repo":"krdn/orca-chat-tts","event":"pr_opened","files":["bin/orca-tts"]}'
```

### ② 범용 TS/Rust/Docker 스칼라 평가 (`universal-eval.mjs` · `eval-harness.mjs` · `gon-stock03-eval.mjs`)
억제 주석(`@ts-ignore`·`eslint-disable`·`#[allow]`·`.skip`) 0건, Compose 루프백(`127.0.0.1`/`::1`)·볼륨(`./data`·`./volumes`) 15종 `0~100` 채점(`gon-stock03-eval`은 `briefing`/`replay`).

```bash
node "$OPT/universal-eval.mjs" compose-check --repo <저장소경로> --compact
node "$OPT/universal-eval.mjs" score --file <report.json> --taste-ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl --compact
```

### ③ 의사결정 게이트·Taste 원장 (`decision-gate.mjs` · `arbiter-eval.mjs` · `taste-ledger.mjs`)
`canonicalRepoKey` 캐시 격리, 비금융·비보안 `FAST_TRACK_OWNER_APPROVAL_LOCKED` 단락, `global → <project>` Taste 병합(`locked`·`disabled`·`[0.1, 3.0]`).

```bash
node "$OPT/decision-gate.mjs" --ledger ~/.orca/bots/decision-arbiter/memory/decisions --compact --state '{"case_id":"prop-1","project":"krdn/gon-stock03","advisoryOnly":true,"prNumber":101,"headSha":"abc1234","question":"PR #101 심사"}'
node ~/.local/opt/decision-arbiter/taste-ledger.mjs export-jev --ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl --project gon-stock03
```

### ④ 샌드박스 RSI 러너 (`rsi-runner.mjs` · `rsi-program.mjs` · `rsi-exec.mjs` · `rsi-guard.mjs` · `rsi-climber.mjs`)
매뉴얼 `docs/RSI_GUIDE_AND_PLAYBOOK.md`, 예제 `examples/rsi/`. `bwrap`+3면 잠금, **2단계 `subject`+`scorer`(fd 3 `nonce`)**, `requireDeterministicGain`, 종료 `0`~`4` 준수.

```bash
node "$OPT/rsi-runner.mjs" lock --worktree <링크워크트리> --program-ref HEAD:examples/rsi/program.example.md --compact
node "$OPT/rsi-runner.mjs" run --worktree <링크워크트리> --program-ref HEAD:examples/rsi/program.example.md --holdout-dir <외부Holdout> --dry-run --compact
node "$OPT/rsi-runner.mjs" verify|recover|digest --run-dir ~/.local/state/gon-orca-bots/rsi/<runId> --worktree <링크워크트리> --compact
```

### ⑤ 실패 부검 반성·RRSI 압축 게이트 (`rsi-reflect.mjs`)
Union-Find 군집화·격리 Holdout 대기열 생성 및 `check-budget`(`SOUL.md` 차단, `SKILL.md` `12288B/250줄`·80% 포화 1-in-1-out·5-gram 중복 `<= 0.5`) 검증.

```bash
node "$OPT/rsi-reflect.mjs" summarize --as-of 2026-12-01T09:00:00+09:00 --project krdn/gon-orca-bots --decisions-dir ~/.orca/bots/decision-arbiter/memory/decisions --taste-ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl --rsi-dir ~/.local/state/gon-orca-bots/rsi --split-salt-file ~/.local/state/gon-orca-bots/sealed/split.salt --out-holdout-queue ~/.local/state/gon-orca-bots/reflect/holdout-candidates.jsonl --compact
git show master:templates/gon-orca-bots.SKILL.md > /tmp/before-skill.md && node "$OPT/rsi-reflect.mjs" check-budget --path SKILL.md --before-file /tmp/before-skill.md --after-file templates/gon-orca-bots.SKILL.md --compact
```

### ⑥ 정화·토큰·사전검사·장후 동기화 (`context-hygiene.mjs` · `token-audit.mjs` · `automation-precheck.mjs` · `post-close-sync.mjs`)
`token-audit` 비용·구독오류, `context-hygiene` `CH001`~`CH010`(`--atlas-dir`). `install:system`·`install:souls`는 승인 후 실행.

```bash
node "$OPT/automation-precheck.mjs" pr-opened --repo krdn/gon-orca-bots --pr 18 --head-ref-oid abc1234 --compact
node "$OPT/context-hygiene.mjs" scan --as-of "$(date -Iseconds)" --compact
node "$OPT/token-audit.mjs" --days 7 --compact && npm --prefix ~/orca/projects/gon-orca-bots run doctor
```

### ⑦ OAuth 모델·할당량·AA 어드바이저 (`model-advisor.mjs`)
무비밀(`0700`/`0600`) 추천(`claude: disabled`, `codex: emergency_only`, `allow3pOpus: true` [고위험·`<0.25` 강등·`<=0.05` 전환], `maxCodexModel: gpt-6.2-sol`, `minCodex5hFraction: 0.30`, `allowCodexAstra: false`).

```bash
node "$OPT/model-advisor.mjs" collect --write-summary --compact
node "$OPT/model-advisor.mjs" recommend --task pr_review --risk high --author-agent "antigravity|gemini-4-carbon-high" --compact
node "$OPT/model-advisor.mjs" status --live --format md
node "$OPT/model-advisor.mjs" policy --provider codex --mode enabled --compact
node "$OPT/model-advisor.mjs" cooldown --provider claude --set --reason usage_limit --until "2026-12-12T20:00:00+09:00" --compact
```

### ⑧ 프로젝트 아틀라스 (`project-atlas.mjs` · `project-atlas-core.mjs` · `project-atlas-viewer.mjs`)
분할 v2(P0 보안 차단)·`compile`·HTML `render`/`open`. 구현 전 `query --paths <대상> --compact`(≤2KB `hardGate` 우선·HTML 통읽기 금지), 기능·구조 PR `event add --pr pending`+`validate`, 병합 후 `backfill --write`·`render`, 주간 `audit`+`CH010` 감사.

```bash
node "$OPT/project-atlas.mjs" validate|compile|render|open --dir .project-atlas --compact
node "$OPT/project-atlas.mjs" query --dir .project-atlas --paths src/triage-router.mjs --compact
node "$OPT/project-atlas.mjs" audit --dir .project-atlas --repo . --compact
node "$OPT/project-atlas.mjs" event add --dir .project-atlas --pr pending --slug <slug> --node <id> --one-line "<요약>" --why "<이유>" --compact
node "$OPT/project-atlas.mjs" backfill --dir .project-atlas --repo . --write --compact
node "$OPT/project-atlas.mjs" import-v1 --input <v1-project.json> --out-dir <출력경로> --compact
```
