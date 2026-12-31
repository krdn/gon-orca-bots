---
name: gon-orca-bots
description: krdn/gon-orca-bots v2.1.2 22종 모듈(스택 레지스트리, 트리아지, OAuth 모델 어드바이저, 의사결정 게이트, Taste 원장, 범용·금융 평가, bwrap RSI, 반성·압축 게이트, 컨텍스트 정화, 토큰 감사, 프로젝트 아틀라스)과 install.mjs 실행·점검. "멀티프로젝트 라우팅", "스택 스캔", "Docker 포트 점검", "범용 평가기", "토큰 감사", "위생 점검", "컨텍스트 정화", "context-hygiene", "트리아지 라우터", "의사결정 게이트", "취향 원장", "Taste Ledger", "RSI 등반", "rsi-runner", "rsi-reflect", "압축 게이트", "힐클라이밍", "장전 브리핑 채점", "model-advisor", "모델 추천", "OAuth 모델", "project-atlas", "프로젝트 아틀라스", "orca-optimizer", "gon-orca-bots" 요청 시 사용.
---

# gon-orca-bots v2.1.2 멀티프로젝트·RSI 통합 운영 스킬

`krdn/gon-orca-bots`(`~/.local/opt/gon-orca-bots`) **22종 모듈**로 개발·심의·최적화·보안·트윈·`gon-stock03` 정기 봇 13종을 운영한다.

## 1. 핵심 원칙 · 모델 SSOT · 4중 격리

- **경로·무의존성**: `~/orca/projects/gon-orca-bots`(`~/.local/opt/gon-orca-bots`, `decision-arbiter`), 외부 npm `0`, Node `>=20`, 유휴 토큰 `0`.
- **단독 모델(`model-policy.json`)**: 일반 `neon-xhigh`/`high`, 고위험 `carbon-high`, 문서 `hydrogen-high`. 3회 무진전 조기 보고, 500줄 초과 통읽기·`/swarm` 무인 금지.
- **파이프라인 5대 규칙**:
  1. **Q4·KIS**: `gon-stock03` 개발·리뷰는 `dev-*`, 정기 주식은 `ops`·`analyst`, `/tmp/gon-stock03-kis.lock`·실거래·4303/4304·원장 Hard Gate 강제.
  2. **Fast-Path·기상 `handoff`**: `--worktree new-child --setup skip` 직통 기동, CI 유무별 검증 이원화(`SQLX_OFFLINE=true`), `--type handoff`/`reply --id` 보고.
  3. **1R 감사(`audit-dispatch.mjs`)**: ① Codex `gpt-6.3-astra high`(`>20%`) → ② 3P `opus-5-5-high`(`>=25%`, `useG1Credits:false`, Sonnet 퇴출) → ③ `carbon-high`/`neon-xhigh`+Track A, `Blocker=0·Major=0` 1R `PASS`.
  4. **반자동 협업**: 일회성은 상설 봇·`worker-start`(Bot Sprawl 방지), 역할 공백만 `bot:생성봇` `--type question` 자문 → `orca bot create --offer` → `--type handoff`. `ORCA_CHAT_SCRATCH_DIR` 시 `orca-chat-visuals` 병행.
  5. **브라우저 4중 격리·UI 검증**: 프리뷰·E2E는 `127.0.0.1` 동적 빈 포트(`0.0.0.0` 금지)만 바인딩하고 리스너 PID `cwd`가 자식 워크트리인지 대조한다. Orca 내장 브라우저는 `orca tab create --url http://127.0.0.1:$FREE_PORT/... --json` `browserPageId` 확보 후 `--worktree id:... --page <id>`(쓰기 `--expect-url`) 지정, `--focus`·`--worktree all` 금지, 종료 시 탭 닫기. CI 저장소는 `typecheck`+단일 Playwright 스펙 경량 검증.

## 2. 작업별 실행 명령 (22종 모듈 · `OPT=~/.local/opt/gon-orca-bots`)

### ① 스택 스캔·트리아지 (`project-registry.mjs` · `triage-router.mjs`)
`Zero-Exec` 스캔·단독 `Gemini 4`·3단 감사·`model-advisor` 오버레이 배정.

```bash
node "$OPT/project-registry.mjs" scan --repo ~/orca/projects/gon-orca-bots --compact
node "$OPT/project-registry.mjs" resolve --require-explicit --compact --state '{"repo":"krdn/orca-chat-tts"}'
node "$OPT/triage-router.mjs" --require-explicit-project --compact --state '{"repo":"krdn/orca-chat-tts","event":"pr_opened","files":["bin/orca-tts"]}'
```

### ② 범용 TS/Rust/Docker 평가 (`universal-eval.mjs` · `eval-harness.mjs` · `gon-stock03-eval.mjs`)
억제 주석(`@ts-ignore`·`eslint-disable`·`#[allow]`·`.skip`) 0건, Compose 루프백·볼륨 15종 `0~100` 채점(`gon-stock03-eval`: `briefing`/`replay`).

```bash
node "$OPT/universal-eval.mjs" compose-check --repo <저장소경로> --compact
node "$OPT/universal-eval.mjs" score --file <report.json> --taste-ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl --compact
```

### ③ 의사결정 게이트·Taste 원장 (`decision-gate.mjs` · `arbiter-eval.mjs` · `taste-ledger.mjs`)
`canonicalRepoKey` 캐시, 비금융 `FAST_TRACK_OWNER_APPROVAL_LOCKED`·`DEGRADED_SAME_FAMILY_OWNER_APPROVAL_LOCKED`, `global → <project>` Taste 병합(`record-outcome`).

```bash
node "$OPT/decision-gate.mjs" --ledger ~/.orca/bots/decision-arbiter/memory/decisions --compact --state '{"case_id":"prop-1","project":"krdn/gon-stock03","advisoryOnly":true,"prNumber":101,"headSha":"abc1234","question":"PR #101 심사"}'
node ~/.local/opt/decision-arbiter/taste-ledger.mjs export-jev --ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl --project gon-stock03
```

### ④ 샌드박스 RSI 러너 (`rsi-runner.mjs` · `rsi-program.mjs` · `rsi-exec.mjs` · `rsi-guard.mjs` · `rsi-climber.mjs`)
매뉴얼 `docs/RSI_GUIDE_AND_PLAYBOOK.md`, 예제 `examples/rsi/`. `bwrap`+3면 잠금, 2단계 `subject`+`scorer`(fd 3 `nonce`), `requireDeterministicGain`, 종료 `0`~`4`.

```bash
node "$OPT/rsi-runner.mjs" lock --worktree <링크워크트리> --program-ref HEAD:examples/rsi/program.example.md --compact
node "$OPT/rsi-runner.mjs" run --worktree <링크워크트리> --program-ref HEAD:examples/rsi/program.example.md --holdout-dir <외부Holdout> --dry-run --compact
node "$OPT/rsi-runner.mjs" verify|recover|digest --run-dir ~/.local/state/gon-orca-bots/rsi/<runId> --worktree <링크워크트리> --compact
```

### ⑤ 실패 부검 반성·RRSI 압축 게이트 (`rsi-reflect.mjs`)
Union-Find 군집화·Holdout 대기열 및 `check-budget`(`SOUL.md` 차단, `SKILL.md` `12288B/250줄`·80% 1-in-1-out·5-gram `<= 0.5`).

```bash
node "$OPT/rsi-reflect.mjs" summarize --as-of 2026-12-01T09:00:00+09:00 --project krdn/gon-orca-bots --decisions-dir ~/.orca/bots/decision-arbiter/memory/decisions --taste-ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl --rsi-dir ~/.local/state/gon-orca-bots/rsi --split-salt-file ~/.local/state/gon-orca-bots/sealed/split.salt --out-holdout-queue ~/.local/state/gon-orca-bots/reflect/holdout-candidates.jsonl --compact
git show master:templates/gon-orca-bots.SKILL.md > /tmp/before-skill.md && node "$OPT/rsi-reflect.mjs" check-budget --path SKILL.md --before-file /tmp/before-skill.md --after-file templates/gon-orca-bots.SKILL.md --compact
```

### ⑥ 정화·토큰·사전검사·장후 동기화 (`context-hygiene.mjs` · `token-audit.mjs` · `automation-precheck.mjs` · `post-close-sync.mjs`)
`token-audit` 비용·오류, `context-hygiene` `CH001`~`CH011`, `fleet-digest` 관제. `install:system`·`install:souls`는 승인 후 실행.

```bash
node "$OPT/automation-precheck.mjs" pr-opened --repo krdn/gon-orca-bots --pr 18 --head-ref-oid abc1234 --compact
node "$OPT/context-hygiene.mjs" scan --as-of "$(date -Iseconds)" --compact
node "$OPT/token-audit.mjs" --days 7 --compact && npm --prefix ~/orca/projects/gon-orca-bots run doctor
```

### ⑦ OAuth 모델·할당량·디스패치 (`model-policy.json` · `model-advisor.mjs` · `audit-dispatch.mjs`)
무비밀(`0700`/`0600`) SSOT(`claude: disabled`, `codex: enabled` [`>20%`], `allow3pOpus: true` [`>=25%`, `useG1Credits:false`], `allow3pSonnet: false`).

```bash
node "$OPT/model-advisor.mjs" collect --write-summary --compact
node "$OPT/model-advisor.mjs" recommend --task pr_review --risk high --author-agent "antigravity|gemini-4-carbon-high" --compact
node "$OPT/model-advisor.mjs" status --live --format md
node "$OPT/model-advisor.mjs" policy --provider codex --mode enabled --compact
node "$OPT/model-advisor.mjs" cooldown --provider claude --set --reason usage_limit --until "2026-12-12T20:00:00+09:00" --compact
```

### ⑧ 프로젝트 아틀라스 (`project-atlas.mjs` · `project-atlas-core.mjs` · `project-atlas-viewer.mjs`)
분할 v2(P0 차단)·`compile`·`render`/`open`. 착수 전 `query --paths <대상> --compact`(≤2KB `hardGate` 우선), 기능 PR `event add --pr pending`+`validate`, 병합 후 `backfill --write`·`render`, 주간 `audit`+`CH010`.

```bash
node "$OPT/project-atlas.mjs" validate|compile|render|open --dir .project-atlas --compact
node "$OPT/project-atlas.mjs" query --dir .project-atlas --paths src/triage-router.mjs --compact
node "$OPT/project-atlas.mjs" audit --dir .project-atlas --repo . --compact
node "$OPT/project-atlas.mjs" event add --dir .project-atlas --pr pending --slug <slug> --node <id> --one-line "<요약>" --why "<이유>" --compact
node "$OPT/project-atlas.mjs" backfill --dir .project-atlas --repo . --write --compact
node "$OPT/project-atlas.mjs" import-v1 --input <v1-project.json> --out-dir <출력경로> --compact
```
