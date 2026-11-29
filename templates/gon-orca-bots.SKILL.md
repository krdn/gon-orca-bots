---
name: gon-orca-bots
description: krdn/gon-orca-bots 프레임워크의 10종 모듈(토큰·위생 감사, 트리아지 라우팅, 블라인드 의사결정 게이트, 인간 안목 원장, 스칼라 정량 평가, RSI Keep-or-Revert 자동 등반, 장후 동기화, 자동화 사전 검사)을 실행·점검·온보딩할 때 사용한다. "토큰 감사", "위생 점검", "보조 탭 정리", "트리아지 라우터", "의사결정 게이트", "취향 원장", "Taste Ledger", "RSI 등반", "힐클라이밍", "장전 브리핑 채점", "gon-orca-bots" 요청 시 사용.
---

# gon-orca-bots 통합 운영 스킬

`krdn/gon-orca-bots`(`~/orca/projects/gon-orca-bots`)의 10종 실행 모듈을 표준 CLI로 호출해 다중 봇 생태계의 토큰·위생 감사, 트리아지, 의사결정 심사, 정량 평가, 재귀적 자가 개선(RSI)을 수행한다.

## 1. 모듈 경로 및 기본 원칙

- 기본 루트: `~/orca/projects/gon-orca-bots`
- 외부 패키지 의존성 `0개`(순수 Node.js `>=20.0.0`)로 동작하며, 토큰 절감을 위해 자동화·봇 파이프라인에서는 `--compact` 플래그를 우선 사용한다.
- `ORCA_CHAT_SCRATCH_DIR`가 설정된 Orca 채팅에서 감사·채점·토폴로지 결과를 보고할 때는 `/opt/Orca/resources/native-chat-visuals/skills/orca-chat-visuals/SKILL.md` 규격에 따라 인라인 HTML 시각 카드(`::orca-visual{file="..." title="..."}`)를 함께 제공한다.

## 2. 작업별 실행 명령

### ① 다중 봇 실효 토큰 비용 및 MEMORY·원장 위생 감사 (`token-audit.mjs`)
LLM 토큰을 0개 소모하며 최근 N일간 봇별 실효 토큰 비용, 캐시 적중률, `MEMORY.md` 3KB 상한 초과 여부, 의사결정 원장 중복을 감사한다.

```bash
# 요약 감사 (1줄 JSON)
node ~/orca/projects/gon-orca-bots/src/token-audit.mjs --days 7 --compact

# 상세 감사 리포트
node ~/orca/projects/gon-orca-bots/src/token-audit.mjs --days 7
```

- `coordinatorBloatWarnings[]`는 토큰 수가 아니라 사용자 메시지 12건 이상 기준(`coordinatorMsgWarn`)이다(총괄 `SOUL.md`의 15만 토큰 안내 기준과 별개).
- 경고 감지 시 `orca bot new-chat`을 자동 실행하지 않고(소유자 요청 시 해당 봇 Home Chat에서만 실행), `orca bot item list`·`orca bot work list`·열린 PR을 30줄 이내로 요약해 소유자에게 새 채팅 전환을 안내한다.

### ② 프로파일 기반 트리아지 라우팅 (`triage-router.mjs`)
이벤트와 변경 파일 목록을 프로파일(`gon-stock03`, `standard-web-docker`, `minimal-3bot`) 규칙과 Jev 보정 확률로 분류해 담당 봇과 `Track A`(`decision-arbiter`) 회부 여부를 결정한다.

```bash
# 내장 프로파일 목록 조회
node ~/orca/projects/gon-orca-bots/src/triage-router.mjs --list-profiles

# 변경 파일 트리아지 실행
node ~/orca/projects/gon-orca-bots/src/triage-router.mjs \
  --profile gon-stock03 \
  --compact \
  --state '{"event":"pr_opened","files":["server/kis.ts"]}'
```

### ③ 블라인드 의사결정 게이트 및 합의 판정 (`decision-gate.mjs` · `arbiter-eval.mjs`)
- **Stage 1 (`decision-gate.mjs`)**: 시크릿 노출 차단, `advisoryOnly` PR 번호 필수 가드, `--ledger` 기반 동일 `PR+patchId/headSha` 멱등 캐시 히트 여부를 판별한다.
- **Stage 3 (`arbiter-eval.mjs`)**: 순수 `Antigravity` 내 이종 모델 가문인 Panelist A(`Gemini 4 Carbon` / `Neon XHigh`)와 Panelist B(`Claude Opus 5.5` / `Sonnet 5.5`, 독립 3P 버킷)의 블라인드 응답을 대조해 `TIER_0` 자율 확정 또는 소유자 에스컬레이션을 판정하고 `--append-log`로 원장에 기록한다.

```bash
# Stage 1 게이트 (--ledger 멱등 캐시 포함)
node ~/orca/projects/gon-orca-bots/src/decision-gate.mjs \
  --ledger ~/.orca/bots/decision-arbiter/memory/decisions \
  --compact \
  --state '{"case_id":"prop-1","project":"krdn/gon-stock03","advisoryOnly":true,"prNumber":101,"headSha":"abc1234","question":"PR #101 병합 사전 심사"}'
```

### ④ 인간 안목 원장 (`taste-ledger.mjs`)
소유자가 실제 밝힌 기각·수정 사유만 비식별화해 기록하고, 일치율 통계와 `rubricCriterion`이 포함된 항목의 Jev `noul` 루브릭을 추출한다(도메인 평가기 자동 입력 통합 검증 전까지 자동 루브릭 승격이나 야간 자동 Draft PR 기동을 전제하지 않는다).

```bash
# 원장 통계 조회
node ~/.local/opt/decision-arbiter/taste-ledger.mjs stats \
  --ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl

# Jev 채점 루브릭 추출 (rubricCriterion 포함 항목 대상)
node ~/.local/opt/decision-arbiter/taste-ledger.mjs export-jev \
  --ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl \
  --project gon-stock03
```

### ⑤ 스칼라 정량 평가 및 `gon-stock03` 도메인 채점 (`eval-harness.mjs` · `gon-stock03-eval.mjs`)
이진 `Hard Gate(0/1)` × `[정량 지표 + Jev 보정 확률]` - `LOC 복잡도 페널티`로 `0.00-100.00` 연속 스칼라 점수를 산출한다.

```bash
# 보호 파일 SHA-256 해시 잠금 생성
node ~/orca/projects/gon-orca-bots/src/eval-harness.mjs freeze \
  --files "profiles/gon-stock03.json,tests/triage-router.test.mjs"

# gon-stock03 장전 브리핑 품질 채점
node ~/orca/projects/gon-orca-bots/src/gon-stock03-eval.mjs briefing \
  --file <morning-report.json>

# gon-stock03 장전 리플레이 전략 채점
node ~/orca/projects/gon-orca-bots/src/gon-stock03-eval.mjs replay \
  --observations <observations.json> --policy adaptive
```

### ⑥ RSI Keep-or-Revert 등반 엔진 (`rsi-climber.mjs` · ESM 라이브러리 모듈)
격리 워크트리에서 `Scope Fence`(허용 파일 화이트리스트), `SHA-256 평가기 잠금`, `Train/Holdout` 과적합 방어를 적용해 점수가 오른 커밋만 유지(`Keep`)하고 동점·하락 시 즉시 롤백(`Revert`)한다. 단독 CLI가 아닌 Node.js ESM 모듈(`runHillClimbLoop`, `createGitWorkspaceAdapter`, `verifyScopeFence`, `decideKeepOrRevert`)로 호출한다.

```js
import { runHillClimbLoop, createGitWorkspaceAdapter } from "~/orca/projects/gon-orca-bots/src/rsi-climber.mjs";
// profiles/gon-stock03-rsi.json 설정과 고정 eval 함수를 주입해 격리 브랜치에서만 실행
```

### ⑦ 자동화 사전 검사 및 장후 결정론 동기화 (`automation-precheck.mjs` · `post-close-sync.mjs`)
- `automation-precheck.mjs`: KRX 휴장일(`--mode krx-trading-day`) 또는 7일 무변경 저장소(`--mode weekly-ops-drift --repo <path>`)일 때 LLM 기동 없이 0토큰으로 종료한다.
- `post-close-sync.mjs`: 장후 시세·마스터 동기화를 단일 스크립트로 수행하고 연속 2거래일 이상 로컬 서버 미기동(`4304_DOWN`)일 때만 총괄 에스컬레이션 플래그를 세운다.
- 역할·작업별 최적 모델 선정 및 쿼터 폴백 기준은 `docs/MODEL_SELECTION_GUIDE.md`를 참조한다.

### ⑧ 전체 테스트 스위트 검증
코드나 프로파일을 수정한 뒤에는 반드시 50종 단위·통합 테스트를 실행한다(모델 선택 기준은 `docs/MODEL_SELECTION_GUIDE.md` 참조).

```bash
npm --prefix ~/orca/projects/gon-orca-bots test
```
