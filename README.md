# gon-orca-bots

Orca 다중 에이전트 환경에서 **`Antigravity`(Gemini 4 Argon/Neon) + `Codex`(GPT-6.2 Astra/Sol) 2원 교차검증 체제**와 **TypeSafe Jev(System One) + 결정론적 코드 진리표**를 모든 프로젝트에 재사용하기 위한 범용 다중 봇 코어 패키지입니다.

---

## 1. 아키텍처 개요

```mermaid
flowchart LR
    subgraph Shared["전 프로젝트 공용 인프라 (100% 공유)"]
        F["bot:생성봇\n(다중 봇 팩토리)"]
        A["bot:decision-arbiter\n(Jev + Argon 4 + Astra 6.2 블라인드 심사)"]
    end

    subgraph Engine["범용 코어 엔진 (src/)"]
        R["triage-router.mjs\n(--profile / --config)"]
        P["automation-precheck.mjs\n(--mode weekly-ops-drift)"]
        G["decision-gate.mjs & arbiter-eval.mjs"]
    end

    subgraph Profiles["프로젝트별 프로파일 (profiles/)"]
        P1["gon-stock03.json\n(6봇 · KIS/원장/금융 특화)"]
        P2["standard-web-docker.json\n(5봇 · Docker/DB/웹 표준)"]
        P3["minimal-3bot.json\n(3봇 · 경량 API/CLI/라이브러리)"]
    end

    F -->|"프로파일 & 생성 카드 발행"| Profiles
    Profiles --> R
    A --> G
```

### 핵심 설계 원칙
1. **판단은 Jev, 결정은 코드 진리표**: 자연어 의도·위험 확률(`noul`, `choice`)은 Jev가 산출하되, 실제 워커 배정·승인 잠금(`Hard Gate`)·폴백은 결정론적 코드(`decideRoute`, `decideGate`)가 수행합니다.
2. **PR 이벤트 0ms 결정론 단락(Fast-Path)**: `pr_opened`·`pr_pushed`처럼 변경 파일 목록(`files`)이 확정된 이벤트는 외부 Jev 호출 없이 프로파일의 `pathRules` 정규식만으로 0ms 만에 즉시 분기합니다.
3. **작성 계열 반전 감사(Self-Review 원천 차단)**:
   - `Codex`(`gpt-6.2-astra`) 구현 → `Antigravity`(`gemini-4-argon-high`) 독립 감사
   - `Antigravity`(`gemini-4-neon-high` / `argon-high`) 구현·설계 → `Codex`(`gpt-6.2-astra`, 한도 시 `gpt-6.2-sol`) 독립 감사
4. **Fail-Closed & Fail-Open 이원 안전장치**:
   - 트리아지·의사결정 게이트 오류 시에는 워커 기동을 멈추고 소유자 수동 승인으로 잠그는 **Fail-Closed**(`ERROR_FALLBACK_MANUAL`)를 적용합니다.
   - 스케줄 자동화 사전 검사(`automation-precheck.mjs`) 오류 시에는 조용한 점검 누락을 막기 위해 정상 실행(`exit 0`)으로 통과시키는 **Fail-Open**을 적용합니다.

---

## 2. 디렉터리 구조

```text
gon-orca-bots/
├── package.json
├── profiles/
│   ├── gon-stock03.json          # 금융·모의투자 6봇 프로파일 (기본값, 100% 하위 호환)
│   ├── gon-stock03-rsi.json      # gon-stock03 도메인 RSI 등반용 Scope/Budget 가드레일 설정
│   ├── standard-web-docker.json  # Docker + 운영 서버 배포형 풀스택 웹 5봇 프로파일
│   └── minimal-3bot.json         # 소형 API·CLI·라이브러리용 3봇 경량 프로파일
├── src/
│   ├── triage-router.mjs         # 범용 프로파일 기반 Jev 트리아지 라우터
│   ├── automation-precheck.mjs   # 주간 드리프트(--repo) & 거래일 Fail-Open 사전 검사기
│   ├── decision-gate.mjs         # decision-arbiter Stage 1 게이트 (Track A 우회 지원)
│   ├── arbiter-eval.mjs          # decision-arbiter Stage 3 블라인드 합의 판정기 (tier0_auto 지원)
│   ├── taste-ledger.mjs          # 인간의 5% 안목(Taste) 원장 & Jev noul 루브릭 변환기
│   ├── eval-harness.mjs          # Hard Gate × 정량 지표 × Jev 확률 통합 채점기 (SHA-256 변조 차단)
│   ├── rsi-climber.mjs           # Scope/Budget/Holdout 가드레일 내장 Keep-or-Revert 등반 엔진
│   └── gon-stock03-eval.mjs      # gon-stock03 장전 브리핑 & morning-replay 스칼라 평가 어댑터
├── templates/
│   ├── decision-arbiter.SOUL.md  # 공용 의사결정 위원회 봇 SOUL 템플릿 (Phase 2 HOTL)
│   └── multi-bot-factory.SKILL.md # 다중 봇 팩토리 설계·생성 스킬 표준
└── tests/
    ├── triage-router.test.mjs       # 라우터 & 다중 프로파일 단위 테스트 (15종)
    ├── decision-arbiter.test.mjs    # 의사결정 게이트 & 합의 판정 단위 테스트 (14종)
    ├── hotl-rsi.test.mjs            # Taste 원장 · Eval Harness · RSI 등반 실증 테스트 (6종)
    ├── gon-stock03-eval.test.mjs    # gon-stock03 브리핑·리플레이·RSI 통합 테스트 (3종)
    └── automation-precheck.test.mjs # 자동화 사전 검사기 단위 테스트 (4종)
```

---

## 3. 범용 트리아지 라우터(`triage-router.mjs`) 사용법

### ① 내장·등록 프로파일 목록 확인
```bash
node ./src/triage-router.mjs --list-profiles
```

### ② 기본 프로파일(`gon-stock03`) 실행 (기존 호출과 100% 하위 호환)
```bash
node ./src/triage-router.mjs --state '{"event":"pr_opened","files":["vite.config.ts","docs/STATE.md"]}'
```

### ③ 표준 Docker 웹 프로젝트 프로파일(`standard-web-docker`) 실행
```bash
node ./src/triage-router.mjs \
  --profile standard-web-docker \
  --state '{"event":"pr_opened","files":["docker-compose.yml","src/auth/login.ts"]}'
```

### ④ 소형 프로젝트 3봇 프로파일(`minimal-3bot`) 또는 커스텀 JSON(`--config`) 실행
```bash
# 3봇 경량 프로파일 (ui/ops가 없어도 core 봇으로 자동 폴백 배정)
node ./src/triage-router.mjs \
  --profile minimal-3bot \
  --state '{"event":"pr_opened","files":["README.md"]}'

# 외부 커스텀 프로파일 파일 직접 지정
node ./src/triage-router.mjs \
  --config /path/to/my-project-profile.json \
  --state '{"event":"pr_opened","files":["src/index.ts"]}'
```

---

## 4. 새 프로젝트 온보딩 (5분 가이드)

1. **`profiles/<new-project>.json` 생성**:
   - 풀스택 웹 앱은 `profiles/standard-web-docker.json`을, 소형 백엔드·CLI는 `profiles/minimal-3bot.json`을 복사해 `project`, `bots`, `pathRules`만 프로젝트 폴더 구조에 맞게 수정합니다.
2. **공용 봇 2개 즉시 연결**:
   - `bot:생성봇`과 `bot:decision-arbiter`는 새로 만들지 않고 기존 봇을 그대로 공유합니다.
3. **프로젝트 전용 봇 생성**:
   - `bot:생성봇`에게 *"새 프로젝트 `<repo>`에 맞춰 3봇(또는 5봇) 생성 카드를 발행해 줘"*라고 요청합니다.
4. **주간 드리프트 사전 검사 연결**:
   - 주간 점검 자동화의 `--precheck`에 아래 명령을 등록해 7일간 무변경 시 토큰 소모를 0으로 줄입니다.
   ```bash
   node /home/gon/.local/opt/gon-stock03-bot/automation-precheck.mjs --mode weekly-ops-drift --repo /path/to/new-project
   ```

---

## 5. 테스트 실행

```bash
npm test
# 총 33개 단위 테스트 (triage-router 15 + decision-arbiter 14 + automation-precheck 4) 실행
```
