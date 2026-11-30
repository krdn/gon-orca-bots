---
name: gon-orca-bots
description: krdn/gon-orca-bots v2.1.2 프레임워크의 12종 모듈(멀티프로젝트 Zero-Config 스택 레지스트리, 동적 트리아지 라우팅, 네임스페이스 의사결정 게이트, 계층형 인간 안목 원장, 범용 TS/Rust/Docker 및 금융 스칼라 정량 평가, RSI Keep-or-Revert 자동 등반, 장후 동기화, 자동화 사전 검사, 토큰·위생 감사)과 부트스트랩 설치·진단기(install.mjs)를 실행·점검·온보딩할 때 사용한다. "멀티프로젝트 라우팅", "스택 스캔", "Docker 포트 점검", "범용 평가기", "토큰 감사", "위생 점검", "트리아지 라우터", "의사결정 게이트", "취향 원장", "Taste Ledger", "RSI 등반", "힐클라이밍", "장전 브리핑 채점", "orca-optimizer", "gon-orca-bots" 요청 시 사용.
---

# gon-orca-bots v2.1.2 멀티프로젝트 통합 운영 스킬

`krdn/gon-orca-bots`(`~/orca/projects/gon-orca-bots`, 중립 배포 경로 `~/.local/opt/gon-orca-bots`, `v2.1.2`)의 **12종 실행 모듈**을 표준 CLI로 호출해 **범용 중립 4봇 군단(`dev-orchestrator`, `dev-core`, `dev-ui`, `dev-reviewer`)**, **금융 전용 6봇 군단(`gon-stock03-*`)**, **전 프로젝트 공용 3봇(`decision-arbiter`, `orca-optimizer`, `생성봇`)** 총 13봇 생태계를 무충돌로 운영한다.

## 1. 핵심 원칙 및 군단 분리 불변식

- **기본 루트**: `~/orca/projects/gon-orca-bots` (중립 런타임 심볼릭 링크: `~/.local/opt/gon-orca-bots` → `~/.local/opt/gon-stock03-bot`, 위원회: `~/.local/opt/decision-arbiter`)
- **무의존성 · 상시 유휴 토큰 `0`**: 외부 npm 패키지 `0개`(순수 Node.js `>=20.0.0`), 신규 범용 4봇은 `Antigravity` 런타임(`Look around` 미실행) 및 자체 `cron 0건`으로 유휴 비용 `0`을 유지한다.
- **멀티프로젝트 4대 안전 불변식**:
  1. **물리적 군단 이원화 (`GON_STOCK03_FLEET_BOTS` vs `GENERIC_FLEET_BOTS`)**: 오직 `canonicalRepoKey === "krdn/gon-stock03"`만 금융 6봇과 `/tmp/gon-stock03-kis.lock`을 사용하며, 그 외 모든 저장소(`orca-chat-tts`, `gon-orca-bots`, 신규 TS/Rust/Docker 서비스)는 `bot:dev-*` 범용 4봇(`ops: null → dev-core` 폴백)과 `--chat new` + `[<slug>]` 세션으로 배정된다.
  2. **명시 저장소 ID 허용목록 기반 이벤트 분리**: GitHub 이벤트 자동화는 `in=workspace` 대신 비금융 저장소 ID 허용목록(`1474543976`, `1476186472`, ...)을 사용해 `gon-stock03`(`1457793681`)과의 이중 발화를 0토큰으로 차단한다.
  3. **오프라인 검증 환경 & CI 미구축 가드**: `verifyCommands` 실행 시 `SQLX_OFFLINE=true` 및 `DATABASE_URL`/토큰 제거로 `192.168.0.5` 운영 DB 접촉을 차단하며, 원격 CI가 없는 저장소 PR은 `dev-reviewer`가 무검증 PASS 대신 격리 오프라인 검증을 1회 직접 수행한다.
  4. **인라인 시각 카드**: `ORCA_CHAT_SCRATCH_DIR`가 설정된 Orca 채팅 보고 시 `/opt/Orca/resources/native-chat-visuals/skills/orca-chat-visuals/SKILL.md` 규격의 HTML 시각 카드를 함께 제공한다.

## 2. 작업별 실행 명령 (12종 모듈)

### ① 멀티프로젝트 정규 키 해석 및 다중 언어 Zero-Config 스택 스캐너 (`project-registry.mjs`)
코드 실행 없이(`Zero-Exec`, 심볼릭 링크 거부, `--base-ref` `git show` 위변조 방어) `Cargo.toml`·`package.json`·`docker-compose.yml`을 정적 분석해 스택 태그, 경로 규칙, 격리 `verifyCommands` 배열을 생성한다.

```bash
# 저장소 무실행 정적 스캔 (PR 심사 시 --base-ref origin/main 권장)
node ~/orca/projects/gon-orca-bots/src/project-registry.mjs scan \
  --repo /home/gon/orca/projects/gon-orca-bots --compact

# 구조화 이벤트 단서(project/repo/repoPath/cwd/prUrl) 정규화 및 충돌 검증
node ~/orca/projects/gon-orca-bots/src/project-registry.mjs resolve \
  --require-explicit --compact \
  --state '{"repo":"krdn/orca-chat-tts"}'
```

### ② 동적 멀티프로젝트 트리아지 라우팅 (`triage-router.mjs`)
명시적 `--profile` 미지정 시에도 입력 상태의 구조화 단서로부터 대상 프로젝트를 자동 식별·스캔하여 물리적 분리 군단(`gon-stock03-*` 금융 6봇 vs `dev-*` 범용 4봇)과 순수 `Antigravity` 내 `Gemini 4 ↔ Claude 5.5` 이종 가문 워커를 배정한다(단서 충돌 시 `ASK_USER_CLARIFICATION`으로 즉시 중단).

```bash
# gon-stock03 기본 라우팅 (100% 하위 호환)
node ~/orca/projects/gon-orca-bots/src/triage-router.mjs \
  --compact --state '{"event":"pr_opened","files":["server/kis.ts"]}'

# 타 프로젝트 자동 식별 + 명시적 프로젝트 단서 강제 모드
node ~/orca/projects/gon-orca-bots/src/triage-router.mjs \
  --require-explicit-project --compact \
  --state '{"repo":"krdn/orca-chat-tts","event":"pr_opened","files":["bin/orca-tts"]}'
```

### ③ 범용 TS/Rust/Docker 스칼라 평가 및 정적 배포 검증 (`universal-eval.mjs`)
빈 증거·테스트 개수 감소 차단, 신규 억제 주석(`@ts-ignore`, `eslint-disable`, `#[allow]`, `.skip`, `#[ignore]`) 0건 Hard Gate, 그리고 Docker Compose 로컬 루프백(`127.0.0.1` / `::1`) 바인딩·`network_mode: host` 금지·미해석 `${}` Fail-Closed·상태형 DB 호스트 볼륨(`./data`, `./volumes`) 검증을 결합해 `0.00-100.00` 연속 점수를 산출한다.

```bash
# 저장소 내 모든 Docker Compose 파일 루프백·볼륨 안전성 정적 점검
node ~/orca/projects/gon-orca-bots/src/universal-eval.mjs compose-check \
  --repo <저장소경로> --compact

# 범용 프로젝트 실행 리포트 + 계층형 Taste 원장 결합 스칼라 채점
node ~/orca/projects/gon-orca-bots/src/universal-eval.mjs score \
  --file <report.json> \
  --taste-ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl \
  --compact
```

### ④ 블라인드 의사결정 게이트 및 네임스페이스 원장 (`decision-gate.mjs` · `arbiter-eval.mjs`)
`canonicalRepoKey`(`owner/repo`) 단위로 `--ledger` 캐시를 엄격 격리해 타 저장소의 동일 PR 번호·`patchId` 오적중을 원천 차단한다.

```bash
node ~/orca/projects/gon-orca-bots/src/decision-gate.mjs \
  --ledger ~/.orca/bots/decision-arbiter/memory/decisions \
  --compact \
  --state '{"case_id":"prop-1","project":"krdn/gon-stock03","advisoryOnly":true,"prNumber":101,"headSha":"abc1234","question":"PR #101 병합 사전 심사"}'
```

### ⑤ 2단계 계층형 인간 안목 원장 (`taste-ledger.mjs`)
원장 기록 순서와 무관하게 **`global` 최신 리비전 → `<project>` 최신 리비전** 2단계로 병합하며, `locked: true` 전역 안전 불변식 보호, `disabled: true` 로컬 비활성화, `[0.1, 3.0]` 가중치 클램프를 지원한다.

```bash
node ~/.local/opt/decision-arbiter/taste-ledger.mjs export-jev \
  --ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl \
  --project gon-stock03
```

### ⑥ 금융 도메인 스칼라 채점 및 RSI 등반 엔진 (`eval-harness.mjs` · `gon-stock03-eval.mjs` · `rsi-climber.mjs`)
- `gon-stock03-eval.mjs`: 장전 브리핑(`briefing`) 및 `morning-replay`(`replay`) 채점 전용.
- `rsi-climber.mjs`: 확장 금지 경로(`.tsx` 테스트, `__tests__/`, `e2e/`, `Cargo.toml`, `package.json`, `clippy.toml`), `requireCleanStart: true`, `requireHoldout: true`, `requireDeterministicGain: true` 가드를 내장한 ESM 등반 모듈.

### ⑦ 0-토큰 비용·위생 감사, 사전 검사 및 장후 동기화 (`token-audit.mjs` · `automation-precheck.mjs` · `post-close-sync.mjs`)
```bash
# 멀티프로젝트 세션 귀속 및 네임스페이스 원장 중복·MEMORY 3KB 상한 감사
node ~/orca/projects/gon-orca-bots/src/token-audit.mjs --days 7 --compact
```

### ⑧ 부트스트랩 동기화·진단 및 전체 테스트 스위트 검증 (66종)
코드나 프로파일을 수정한 뒤에는 로컬 런타임 동기화(`install:system`), 정합성 진단(`doctor`), 66종 단위·통합·멀티프로젝트·부트스트랩 테스트를 실행한다.

```bash
npm --prefix ~/orca/projects/gon-orca-bots test
npm --prefix ~/orca/projects/gon-orca-bots run install:system
npm --prefix ~/orca/projects/gon-orca-bots run doctor
```
