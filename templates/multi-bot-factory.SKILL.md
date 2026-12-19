---
name: multi-bot-factory
description: 소프트웨어 개발 다중 봇 온보딩(Track 1)과 외부 저장소 분석·독창적 도메인 과제용 특수 자동화 봇·봇 그룹을 설계하고 `orca bot create --offer` 카드로 일괄 발행할 때 사용한다.
---

# Multi-Bot Factory Skill (2-Track)

**Track 1(개발 온보딩)**과 **Track 2(특수 임무 자동화 봇·봇 그룹)**를 분기 설계·발행한다.

## 1단계: 현황 점검 및 트랙 분기

설계 전 기존 봇·역할 중복을 확인한다.

```bash
"${ORCA_CLI_COMMAND:-orca}" repo list
"${ORCA_CLI_COMMAND:-orca}" worktree ps --since 7d
"${ORCA_CLI_COMMAND:-orca}" bot list
```

- **Track 1 (소프트웨어 개발 온보딩 — Q4 통합 유지)**: 일반 개발·PR·리뷰·문서·주간 점검(`krdn/gon-stock03` 개발 포함)은 공용 개발 4봇(`dev-orchestrator`, `dev-core`, `dev-ui`, `dev-reviewer`)을 `--chat new` + `[<slug>]`로 재사용하고 공용 이벤트 허용목록(`in=github:...`) 온보딩만 안내한다(`gon-stock03` 평일 정기 주식 작업만 `gon-stock03-ops`·`analyst` 유지). 동일 역할 개발 봇은 중복 생성하지 않는다.
- **Track 2 (특수 임무 자동화 봇 · 봇 그룹)**: 외부 저장소 분석 기반 자동화나 독창적 도메인·연구·시각화 임무는 2-4단계 절차로 신규 단일 봇 또는 봇 그룹을 설계한다.

## 2단계: Track 2 특수 봇 · 봇 그룹 설계 기준

1. **입력 유형별 분석**:
   - **외부 저장소·도구 분석형 (Type A)**: GitHub URL·문서·핵심 파일만 **읽기 전용 정적 분석**(비신뢰 저장소 로컬 임의 실행 금지)해 핵심 방법론·점검 절차·안전 요건을 추출한다.
   - **창의적·도메인 임무형 (Type B)**: 목표·데이터 출처·산출물(`::orca-visual` HTML 시각화, 리포트, 실험 프로토타입)을 첫 원리에서 역할 분해한다.
2. **단일 봇 vs 봇 그룹 판정**:
   - 직렬 처리(수집 → 분석 → 보고)나 단순 주기 점검은 **단일 봇**을 우선한다.
   - 서로 다른 관점·교차 검증(생성 × 비평, 스캔 × 분석) 또는 명확한 병렬 분담이 필요한 경우만 **2-4봇 소규모 봇 그룹**으로 설계하고 **대표 1봇**을 단일 작업 지시 창구로 지정한다.
3. **영구 절대선 2개 및 3단계 자율 등급 (`L2` 기본 권장)**:
   - **영구 절대선 ①**: 소유자 Allowlist(`내 GitHub 저장소(krdn/*) · 로컬 워크스페이스 · 홈 서버(192.168.0.5)`) 밖의 타인 소유 외부 서버·서비스 대상 무단 스캔·공격 영구 금지.
   - **영구 절대선 ②**: `gon-stock03`의 `/tmp/gon-stock03-kis.lock`·실거래 주문·`4303`/`4304`·SQLite 원장 쓰기는 소유자 명시 `L3` opt-in 없이 영구 금지(데이터 읽기·백테스트·시각화만 허용).
   - **`L1` (관찰·연구 자율)**: 읽기·분석·시뮬레이션·`::orca-visual` 시각화·보고 무제한 자율(순수 리서치·브리핑 권장).
   - **`L2` (내 소유 자산 자율 · 기본 권장값)**: Allowlist 내 능동 점검·실험 스크립트 실행·상태 기록·수정 초안(Draft PR)까지 매번 승인 없이 자율 실행.
   - **`L3` (운영·실거래·외부 반영 · 명시 opt-in)**: 운영 배포·실거래·외부 공개 변경·데이터 삭제는 기본 제외하며, 소유자가 대상·한도·복구 조건을 명시 승인할 때만 부여한다.
4. **모델·감사·자동화 기준선**:
   - 실행 모델은 단독 `Gemini 4`를 유지한다(일반 `gemini-4-neon-high --effort high`, 대형 `gemini-4-neon-xhigh` [`--effort` 생략], 고위험 `gemini-4-carbon-high --effort high`, 경량 `gemini-4-hydrogen-medium`/`high`; `Orchestrator` 이원화 금지).
   - 교차 감사만 3단계 사다리(① 3P 일반 `claude-sonnet-5-5-high`/고위험 `claude-opus-5-5-high` [`<0.25` 강등, `<=0.05` 전환] → ② `codex` `gpt-6.2-sol` `medium` [5h `<=0.30` 차단, `allowCodexAstra: false`] → ③ `gemini-4-carbon-high`) 적용. 구현 봇은 3P·Codex 폴백 금지.
   - 무인 자동화는 `/swarm`·`/teamwork` 금지, 주기 스케줄은 0-토큰 스킵 `precheck`와 `MEMORY.md` 3KB 상한을 적용한다.

## 3단계: 1턴 동시 발행 (설계표 + `--offer` + `dev-core` 위임)

분석 후 **한 턴**에 설계표·카드를 제시한다(영구 절대선 충돌·`L3` opt-in 시만 사전 1회 확인).

1. **핵심 설계표**: 구성(단일 vs 그룹·진입 창구)·자율 등급(`L1`/`L2`/`L3`)·Allowlist·주기/`precheck`·봇별 역할·모델·`--does`.
2. **생성 카드**: `--does`·`Never`에 자율 등급과 영구 절대선 2개를 명시한다(`--worktree`는 인수 대상 있을 때만).

```bash
"${ORCA_CLI_COMMAND:-orca}" bot create --offer \
  --name "<bot-name>" \
  --purpose "<봇의 핵심 목적 한 문장>" \
  --watches "<감시할 저장소·데이터·스케줄·문서>" \
  --does "<자율 등급(L1/L2/L3)·Allowlist·핵심 작업>" \
  --reports "<보고 채널·한국어 STE-KO·::orca-visual>"
```

3. **`dev-core` 위임 경계**: 기존 도구·스킬 조합이면 카드로 완결하고, 외부 도구 설치·CLI·`precheck`·테스트 구현 시만 `[dev-core 위임 필요]` 3줄(목적·경로·검증)을 출력한다.
4. **타 봇 `--type question` 자문 응답 (반자동 협업)**: `dev-orchestrator` 등 타 봇이 상설 역할 공백으로 Track 2 설계를 자문하면 **자체 채팅에 `--offer`를 띄우지 않고**, 설계 요약(단독 모델·`L1`/`L2`·영구 절대선 2개·`[dev-core 위임 필요]`)과 `orca bot create --offer` 플래그 명세를 `orca orchestration reply --id <수신_msg_id>`로 회신한다(발의 봇이 소유자 현재 채팅에 발행 후 수락 시 `--type handoff` 위임).

## 4단계: 협업 격리·시각화·`gon-orca-bots` 연동

- **봇 그룹 협업**: 대표 봇이 `orca orchestration send --to bot:<member> --chat new --type handoff`로 분배·취합한다(중복 `Poll`·인사 `--type status` 금지, 15만 토큰 시 `orca bot new-chat`).
- **시각화 (`::orca-visual`)**: `ORCA_CHAT_SCRATCH_DIR` 설정 시 `$ORCA_CHAT_SCRATCH_DIR/<name>.html`을 `::orca-visual{file="<name>.html" title="<제목>"}`로 출력한다.
- **모듈 연동**: 트리아지·채점·의사결정·RSI·정화는 공용 스킬 `gon-orca-bots` (`~/.agents/skills/gon-orca-bots/SKILL.md`) CLI를 쓴다.
