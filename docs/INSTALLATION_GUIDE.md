# 신규 시스템 전체 설치 및 부트스트랩 가이드 (`INSTALLATION_GUIDE.md`)

이 문서는 새로운 PC나 서버(Linux · macOS)에 **`gon-orca-bots` (`v2.1.2`)** 다중 봇 프레임워크를 처음부터 설치하고 초기 구성을 마치는 전체 절차를 안내합니다.

> [!TIP]
> **이미 프레임워크가 설치된 시스템**에 새로운 소프트웨어 저장소만 추가(온보딩)하려는 경우에는 본 문서 대신 **[`docs/ONBOARDING_AND_PLAYBOOK.md`](./ONBOARDING_AND_PLAYBOOK.md)**의 **10초 즉시 온보딩** 절차를 참조하세요.

---

## 1. 설치 아키텍처 및 설치 범위 선택

`gon-orca-bots`는 외부 npm 패키지를 단 하나도 설치하지 않는(`dependencies: 0`) 순수 Node.js 표준 모듈 **18종**과 Orca 에이전트 설정 템플릿 10종으로 구성됩니다. 또한 모든 모듈과 설치 스크립트가 `os.homedir()`(`$HOME`)를 동적 인식하므로 계정명이 `gon`이 아닌 장비에서도 별도 수동 치환 없이 즉시 동작합니다.

### 어떤 봇 세트를 설치해야 하나요?

| 설치 유형 | 대상 봇 수 | 구성 봇 목록 | 권장 대상 |
| --- | :---: | --- | --- |
| **표준 공용 설치 (기본 권장)** | **7개** | • **공용 3봇**: `생성봇`, `decision-arbiter`, `orca-optimizer`<br>• **공용 개발 4봇**: `dev-orchestrator`, `dev-core`, `dev-ui`, `dev-reviewer` | 웹·백엔드·CLI·Rust·Docker 및 `krdn/gon-stock03` 개발·PR·리뷰·주간 구조 점검까지 통합 운영하는 모든 신규 장비 |
| **금융 정기 주식 작업 확장 설치** | **9개** | 표준 7개 봇 +<br>• **금융 정기 작업 전용 2봇**: `gon-stock03-ops`, `gon-stock03-analyst` | `krdn/gon-stock03`의 평일 장전 브리핑·점검(`08:15`/`08:30`)과 장후 시세 동기화·성과 평가(`15:40`/`15:45`)까지 함께 운영하는 경우 |

### 설치 후 디렉터리 배치 구조

```mermaid
flowchart TD
    Repo["~/orca/projects/gon-orca-bots\n(Git 원본 저장소 · scripts/install.mjs)"]

    subgraph LocalOpt["로컬 실행 런타임 (~/.local/opt)"]
        StockOpt["~/.local/opt/gon-stock03-bot/\n(18종 .mjs 실행 모듈 + profiles/)"]
        NeutralLink["~/.local/opt/gon-orca-bots\n(중립 심볼릭 링크 -> gon-stock03-bot)"]
        ArbiterOpt["~/.local/opt/decision-arbiter/\n(위원회 8종 .mjs 모듈 + SOUL.template.md)"]
    end

    subgraph GlobalSkill["전역 에이전트 스킬 (~/.agents/skills)"]
        GSkill["~/.agents/skills/gon-orca-bots/SKILL.md\n($HOME 경로 자동 치환본)"]
    end

    subgraph OrcaBots["Orca 봇 홈 (~/.orca/bots/* · bot.json 이름 자동 매칭)"]
        B1["생성봇 (skills/multi-bot-factory)"]
        B2["dev-orchestrator · dev-ui (표준 SOUL.md)"]
        B3["dev-core (SOUL.md + skills/bug-reproduction)"]
        B4["dev-reviewer (SOUL.md + skills/pr-review-checklist)"]
        B5["decision-arbiter (SOUL.md + memory/decisions + taste-ledger.jsonl)"]
        B6["orca-optimizer (SOUL.md · 주간 위생 감사)"]
    end

    Repo -- "npm run install:system" --> LocalOpt & GlobalSkill
    Repo -- "npm run install:souls" --> OrcaBots
    NeutralLink -. "symlink" .-> StockOpt
```

---

## 2. 사전 요구사항 점검 (Prerequisites)

설치를 시작하기 전에 아래 4가지 항목을 확인합니다.

1. **OS 및 기본 CLI**:
   - Linux(Ubuntu 등) 또는 macOS
   - **Node.js `>= 20.0.0`** (`node -v`로 확인 — 외부 npm 패키지 설치 불필요)
   - `git` 및 GitHub CLI (`gh auth status`로 로그인 상태 확인, 미로그인 시 `gh auth login`)
2. **Orca 및 `Antigravity` 런타임**:
   - Orca 설치 및 실행 완료 (`orca --version` 또는 Orca 내장 터미널 확인)
   - `Antigravity` 에이전트 로그인 완료 (**`Google Gemini 4` 공유 버킷** + **`Anthropic Claude 5.5` 독립 3P 버킷** 활성화)
3. **선택 도구 (`jev` CLI · Linux `bwrap` · Linux `orca-chat-tts` 음성 브리핑)**:
   - 모호한 비경로 자연어 질문 트리아지, `decision-gate.mjs` 6종 확률 게이트, `taste-ledger.mjs` Jev 루브릭 채점을 사용하려면 TypeSafe `jev` 실행 파일을 `~/.local/bin/jev`(또는 `JEV_BIN` 환경변수 경로)에 배치합니다.
   - Linux 커널 샌드박스 기반 무인 RSI 러너(`rsi-runner.mjs`)를 실행하려면 `bubblewrap`(`bwrap --version`)이 필요하며, 상세 설정 및 실행 절차는 **[`docs/RSI_GUIDE_AND_PLAYBOOK.md`](./RSI_GUIDE_AND_PLAYBOOK.md)**를 참조하세요.
   - Linux 데스크톱 환경에서 **`--with-tts` 챗 음성 브리핑 연동**을 함께 사용하려면 **`python3`** 및 **`ffmpeg`(`ffplay` 포함)** 가 필요합니다(`sudo apt install -y ffmpeg`).
   - *참고:* `jev`나 `ffmpeg`가 없더라도 파일 경로 기반 결정론 트리아지(`triage-router.mjs`), TS/Rust/Docker 정적 평가(`universal-eval.mjs`), `rsi-runner`/`rsi-reflect`는 100% 정상 동작합니다.

---

## 3. 빠른 자동 설치 절차 (기본 권장 · 약 5~10분)

[`scripts/install.mjs`](../scripts/install.mjs) 부트스트랩 도구를 사용하면 수동 파일 복사나 경로 치환 없이 3단계로 설치가 완료됩니다.

### Step 1. 저장소 클론 · 자체 검증 · 런타임 배포 (1분)

```bash
mkdir -p ~/orca/projects
git clone https://github.com/krdn/gon-orca-bots.git ~/orca/projects/gon-orca-bots
cd ~/orca/projects/gon-orca-bots

# 1) 전체 단위·통합·보안·부트스트랩·문서 정합성 테스트 검증 (165종 전항목 PASS 확인)
npm test

# 2) ~/.local/opt 런타임 모듈·심볼릭 링크 및 전역 스킬 자동 설치
npm run install:system
```

실행 즉시 아래 항목이 현재 `$HOME` 경로에 맞춰 멱등(Idempotent)하게 구성됩니다:
- `~/.local/opt/gon-stock03-bot/*.mjs` (18종 실행 권한 `755` 부여) 및 `profiles/*.json`
- `~/.local/opt/gon-orca-bots` → `~/.local/opt/gon-stock03-bot` 중립 심볼릭 링크
- `~/.local/opt/decision-arbiter/*.mjs` (위원회 8종 모듈 + `SOUL.template.md`)
- `~/.agents/skills/gon-orca-bots/SKILL.md` (`$HOME` 자동 치환본)

#### Linux 신규 장비 음성 브리핑 원클릭 연동 (`--with-tts` · 선택)

두 저장소(`krdn/gon-orca-bots`와 `krdn/orca-chat-tts`)의 독립성을 유지한 채, 신규 Linux 장비에서 봇 런타임과 음성 브리핑(화자 호칭 포함)을 한 번에 연결하려면 `--with-tts` 옵션을 사용합니다.

```bash
# 1) 오디오 재생기(ffplay) 사전 설치 (Ubuntu/Debian Linux)
sudo apt install -y ffmpeg

# 2) 런타임·전역 스킬 + orca-chat-tts 클론/설치 + 봇별 음성·화자 호칭 활성화
npm --prefix ~/orca/projects/gon-orca-bots run install:with-tts

# 3) 커스텀 저장소 URL/경로 또는 venv 생략 지정 시
node ~/orca/projects/gon-orca-bots/scripts/install.mjs --with-tts \
  --tts-repo https://github.com/krdn/orca-chat-tts.git \
  --tts-dir ~/dev/orca-chat-tts \
  [--tts-skip-venv]

# 4) TTS 연동 상태까지 포함해 실패 여부 판정 진단
npm --prefix ~/orca/projects/gon-orca-bots run doctor:with-tts
```

`--with-tts` 실행 시 동작 및 안전장치:
- **Linux 전용 가드**: 비-Linux 플랫폼(`darwin` 등)에서는 기본 런타임·전역 스킬 배포 후 TTS 연동 단계만 차단(TTS 파일·프로세스 미실행)되며 `ok: false`와 종료 코드 `1`을 반환합니다.
- **저장소 안전 동기화 및 경고**: `~/dev/orca-chat-tts`가 없으면 `git clone -- <repo> <dir>`로 클론하고, 이미 존재하면 `install.sh` 존재 여부를 먼저 확인해 기존 비관련 디렉터리 덮어쓰기를 거부합니다. 기존 `.git` 체크아웃에서 `origin` 원격이 `--tts-repo`와 다르거나 현재 브랜치가 `main`이 아닌 경우(또는 detached `HEAD`)에는 `warnings`에 경고를 기록하고(`originUrl` 노출), 로컬 수정(`dirty`)·비-`main` 브랜치·detached `HEAD`에서는 자동 동기화를 건너뛰고 현재 체크아웃으로 설치하며, 클린 `main` 브랜치만 `fetch origin main` + `merge --ff-only origin/main`으로 추적·갱신합니다.
- **격리 홈·XDG 경로 정합성**: `--home`으로 격리 홈을 지정하면 호출 셸의 `ORCA_TTS_SOURCE_REPO`·`ORCA_TTS_*`·`XDG_*` 환경변수 누수를 차단하고 `<homeDir>` 하위 경로를 사용합니다. 실제 홈 실행·진단에서는 사용자의 기존 `XDG_CONFIG_HOME`·`ORCA_TTS_CONFIG_PATH`를 보존하며 `orca-chat-tts`의 `resolve_paths()`와 동일한 우선순위로 `config.json` 경로를 해석합니다.
- **자동 연동 항목**: `bash <ttsDir>/install.sh`로 `~/.local/bin/orca-tts` CLI, `~/.gemini/config/hooks.json` `Stop` 훅, `~/.gemini/GEMINI.md` 마커 블록을 반영한 뒤 `orca-tts bot-voices on`을 실행해 역할군별 음성(`botVoices.enabled: true`)을 활성화합니다. 최초 설정 시 화자 호칭 안내는 기본 `on-change`(쿨다운 `180초`)로 설정되며, 기존 사용자가 `botVoices.announce: "off"` 등 별도 모드를 이미 설정해 둔 경우에는 기존 값을 덮어쓰지 않고 보존합니다.
- **헤드리스 서버 호환**: 기본 `npm run doctor`는 `report.tts`를 참고 정보로만 수집하고 `report.ok`에 영향을 주지 않으므로, TTS가 없는 헤드리스 서버에서도 기존과 동일하게 통과합니다. `npm run doctor:with-tts`(`--check --with-tts`)만 미구성 시 종료 코드 `1`로 실패 판정합니다.

---

### Step 2. Orca 7개 기본 봇 생성 및 표준 `SOUL.md`·스킬 일괄 주입 (3분)

> [!IMPORTANT]
> Orca는 각 봇의 `bot.json`, `AGENTS.md`, `CLAUDE.md`를 직접 생성·관리하므로 `~/.orca/bots/` 아래에 폴더를 수동 `mkdir`로 만들면 안 됩니다. 반드시 Orca UI 또는 `orca bot create --offer` 생성 카드를 통해 봇을 먼저 만든 뒤 지침을 주입하세요.

1. **팩토리 봇(`생성봇`) 최초 1개 생성**:
   - Orca 좌측 사이드바에서 **New Bot**을 눌러 이름을 **`생성봇`**, 기본 에이전트를 **`Antigravity`**로 지정해 생성합니다.
   - 터미널에서 `npm run install:system`을 한 번 더 실행하면 `생성봇`의 실제 폴더명이 `bot-1`이든 `생성봇`이든 `bot.json`의 `"name": "생성봇"`을 자동 추적해 `skills/multi-bot-factory/SKILL.md`를 설치합니다.
2. **나머지 6개 핵심 봇 카드 일괄 발행**:
   - **`생성봇` 채팅**(또는 Orca 봇 컨텍스트가 연결된 터미널)에서 아래 명령을 실행하고, 채팅 화면에 나타난 **Create bot** 카드 6개를 차례로 클릭합니다.
   ```bash
   npm --prefix ~/orca/projects/gon-orca-bots run offer:bots
   ```
   *(직접 개별 명령으로 띄우려면 아래 명령을 사용합니다)*
   ```bash
   orca bot create --offer --name "dev-orchestrator" --purpose "전 프로젝트(gon-stock03 개발 포함) 총괄 트리아지·세션 격리·PR 감시 오케스트레이터"
   orca bot create --offer --name "dev-core"         --purpose "전 프로젝트 공용 백엔드(TS/Rust/Docker·KIS/원장)·설계 문서·주간 구조 점검·CI 복구 구현 봇"
   orca bot create --offer --name "dev-ui"           --purpose "전 프로젝트 공용 프론트엔드(React/Next/Vite)·접근성·브라우저 E2E 검증 봇"
   orca bot create --offer --name "dev-reviewer"     --purpose "전 프로젝트 공용 PR·보안 3단계 이종 가문(1순위 Antigravity 3P Sonnet 5.5 → 2순위 비상 Codex gpt-6.2-sol → 3순위 반전 Gemini 4) 독립 교차 감사 봇"
   orca bot create --offer --name "decision-arbiter" --purpose "네임스페이스 원장 기반 고위험 의사결정 2인 블라인드 심사 위원회 봇"
   orca bot create --offer --name "orca-optimizer"   --purpose "멀티프로젝트 스칼라 정량 채점·격리 RSI 등반·주간 토큰/위생 감사 봇"
   ```
3. **표준 `SOUL.md` 6종 · 전용 스킬 · 의사결정 원장 일괄 주입**:
   - 6개 봇 생성을 마친 뒤 아래 한 줄을 실행합니다.
   ```bash
   npm --prefix ~/orca/projects/gon-orca-bots run install:souls
   ```
   - 이 명령은 `~/.orca/bots/*/bot.json`을 전수 스캔하여 현재 `$HOME` 경로로 치환된 표준 `SOUL.md` 6종, `dev-core`의 `bug-reproduction` 스킬, `dev-reviewer`의 `pr-review-checklist` 스킬, 그리고 `decision-arbiter/memory/{decisions,taste-ledger.jsonl}` 원장 구조를 한 번에 세팅합니다.
   - *(안전장치)* 이후 평시 업데이트(`npm run install:system`)는 소유자가 커스터마이징한 `SOUL.md`를 덮어쓰지 않으며, 명시적으로 `--apply-souls`(`npm run install:souls`)를 준 경우에만 `SOUL.md`를 갱신합니다.

---

### Step 3. 모델 셀렉터 · GitHub 커넥터 · 필수 자동화 4건 설정 및 최종 진단 (3분)

1. **에이전트 및 초기 모델 설정** ([`docs/MODEL_SELECTION_GUIDE.md`](./MODEL_SELECTION_GUIDE.md) 기준):
   - 모든 봇의 기본 에이전트가 **`Antigravity`**인지 확인합니다(`Antigravity` 봇은 `Look around` 백그라운드 탐색이 돌지 않아 평시 유휴 토큰 소모가 `0`입니다).
   - 각 봇 **Home Chat 상단 모델 셀렉터**를 아래 권장값으로 맞춥니다:

   | 봇 이름 | 기본 에이전트 | Home Chat 권장 모델 | 역할 요약 |
   | --- | :---: | --- | --- |
   | `dev-orchestrator` | `Antigravity` | **`Gemini 4 Neon (XHigh)`** | 프로젝트 자동 식별 트리아지, `[<slug>]` 세션 격리 조율 |
   | `dev-core` | `Antigravity` | **`Gemini 4 Neon (High)`** | 백엔드·Rust·Docker·문서 구현, 오프라인 검증 |
   | `dev-ui` | `Antigravity` | **`Gemini 4 Neon (High)`** | 프론트엔드 구현 및 동적 포트 브라우저 E2E 실측 |
   | `dev-reviewer` | `Antigravity` *(감사 워커: ① 3P `Sonnet 5.5` → ② `codex` `gpt-6.2-sol` → ③ 반전 `Gemini 4`)* | **`Gemini 4 Hydrogen (High)`** | 초동 분기 후 ① Antigravity 3P `claude-sonnet-5-5-high` → ② 3P 소진 시 비상 `codex` `gpt-6.2-sol(medium)` → ③ 모두 소진 시 서브모델 반전 `Gemini 4`(동일 가문 표기 + Track A 가드) |
   | `decision-arbiter` | `Antigravity` | **`Gemini 4 Hydrogen (High)`** | `Gemini 4 (Neon/Carbon)` × ① 3P `Claude Sonnet 5.5` / ② 비상 `Codex GPT-6.2-Sol` 2인 블라인드 위원회 진행 |
   | `orca-optimizer` | `Antigravity` | **`Gemini 4 Hydrogen (High)`** | 스칼라 채점, Compose 검사, 격리 RSI, 주간 위생 감사 |
   | `생성봇` | `Antigravity` | **`Gemini 4 Neon (XHigh)`** | 신규 봇 설계·생성 카드 발행 및 자동화 허용목록 관리 |

2. **GitHub 커넥터 연결 (3개 봇)**:
   - `dev-orchestrator`, `dev-core`, `dev-reviewer` 각 채팅에서 `"GitHub 연결해줘"`라고 입력하거나 `orca bot connectors --offer github`를 실행해 표시된 **Connect GitHub** 카드로 계정을 연결합니다.

3. **운영할 저장소 등록 및 필수 자동화 4건 생성**:
   - 작업할 저장소를 Orca에 등록한 뒤 `orca automations trigger-options --bot dev-reviewer` 출력에서 저장소 불변 참조값(`github:<설치ID>:<저장소ID>`, 예: `github:185352800:1474543976`)을 확인합니다.
   ```bash
   # 1) 범용 PR 오픈 단일 감사 트리거 -> dev-reviewer
   orca automations create --bot dev-reviewer \
     --name "범용 프로젝트 PR 오픈 감지" \
     --on "github.pr_opened in=github:<설치ID>:<저장소ID>" \
     --agent antigravity --model gemini-4-hydrogen-high \
     --prompt "열린 PR의 저장소(<owner/repo>), Author-Agent, 변경 파일을 확인해 동일 PR+head SHA 중복이면 NO_REPLY로 종료하고, 작성 가문 반대 모델(Gemini 작성->1순위 Antigravity 3P --agent antigravity --model claude-sonnet-5-5-high --effort high [고위험 포함 3P Opus 금지] -> 2순위 3P 정상 소진 시 비상 --agent codex --model gpt-6.2-sol --effort medium [gpt-6.3-astra 금지] -> 3순위 모두 소진 시 서브모델 반전 Gemini 4 [동일 가문 폴백 감사 표기 및 Track A·소유자 확인 가드 유지], Claude/Codex 작성->일반 gemini-4-neon-high / 고위험 gemini-4-carbon-high --effort high 반전)로 읽기 전용 교차 감사(원격 CI 미구축 저장소는 격리 오프라인 검증 1회 포함) 후 총괄 Item에 보고하라."

   # 2) 범용 CI 실패 초동 감시 -> dev-core
   orca automations create --bot dev-core \
     --name "범용 프로젝트 CI 실패 감시" \
     --on "github.ci_failed in=github:<설치ID>:<저장소ID>" \
     --agent antigravity --model gemini-4-hydrogen-medium \
     --prompt "이미 총괄 watch-pr이 걸린 PR이면 NO_REPLY로 종료하고, 일시 인프라면 재실행을 권고하며, 제품 코드 결함이면 격리 자식 워크트리에서 수정 워커(일반 gemini-4-neon-high / 고위험 gemini-4-carbon-high)를 기동하라."

   # 3) 범용 보안 경보 감시 -> dev-reviewer
   orca automations create --bot dev-reviewer \
     --name "범용 프로젝트 보안 경보 감시" \
     --on "github.security_alert in=github:<설치ID>:<저장소ID>" \
     --agent antigravity --model gemini-4-hydrogen-high \
     --prompt "발생한 보안 경보(Dependabot/Code Scanning/Secret Scanning)의 심각도와 영향 범위를 분석해 dev-orchestrator에 보고하라."

   # 4) 주간 토큰·원장·드리프트 위생 감사 -> orca-optimizer (무활동 주간 0토큰 precheck 포함)
   orca automations create --bot orca-optimizer \
     --name "멀티프로젝트 주간 토큰·원장·Compose 위생 감사" \
     --cron "45 7 * * 1" --tz "Asia/Seoul" \
     --precheck 'node -e '\''import("node:child_process").then(({execFileSync})=>{const out=execFileSync(process.execPath,[process.env.HOME+"/.local/opt/gon-orca-bots/token-audit.mjs","--days","7","--compact"],{encoding:"utf8"});const r=JSON.parse(out);const n=Object.values(r.totalsByProvider||{}).reduce((s,p)=>s+(p.sessions||0),0);process.exit(n>0||(r.hygieneWarnings||[]).length>0?0:1);})'\''' \
     --agent antigravity --model gemini-4-hydrogen-high \
     --prompt "node ~/.local/opt/gon-orca-bots/token-audit.mjs --days 7 --compact 결과와 MEMORY.md 3KB 상한, 원장 중복 여부를 점검해 경보가 있을 때만 요약 보고하고 이상이 없으면 NO_REPLY로 종료하라."
   ```

4. **원클릭 상태 진단(`doctor`)으로 최종 확인**:
   ```bash
   npm --prefix ~/orca/projects/gon-orca-bots run doctor
   ```
   출력 JSON에서 `"ok": true`, `"symlinkOk": true`, `"deployedModulesCount": 18`, `"missingCoreBots": []`가 확인되면 모든 설치가 완벽히 끝난 것입니다!

---

## 4. 기존 시스템 업데이트 (버전 업그레이드 절차)

원격 저장소에 새 버전이 릴리스되었을 때 기존 시스템의 런타임 모듈과 전역 스킬을 최신 상태로 동기화하는 명령입니다(기존 `SOUL.md` 커스터마이징과 `taste-ledger.jsonl` 원장 데이터는 100% 보존됩니다):

```bash
cd ~/orca/projects/gon-orca-bots
git pull --ff-only
npm test
npm run install:system
npm run doctor
```

표준 `SOUL.md` 템플릿 변경사항까지 모든 봇에 덮어쓰려면 `npm run install:souls`를 추가로 실행합니다.

---

## 5. 수동 설치 레퍼런스 (내부 동작 직접 수행 시)

부트스트랩 스크립트 없이 각 경로를 수동 제어하려는 경우 아래 순서와 동일하게 동작합니다:

```bash
# 1. 런타임 모듈·프로파일 배치 및 심볼릭 링크 생성
mkdir -p ~/.local/opt/gon-stock03-bot ~/.local/opt/decision-arbiter ~/.agents/skills/gon-orca-bots
cp -f ~/orca/projects/gon-orca-bots/src/*.mjs ~/.local/opt/gon-stock03-bot/
cp -rf ~/orca/projects/gon-orca-bots/profiles ~/.local/opt/gon-stock03-bot/
chmod +x ~/.local/opt/gon-stock03-bot/*.mjs
ln -sfn ~/.local/opt/gon-stock03-bot ~/.local/opt/gon-orca-bots

# 2. 위원회 모듈 배치
cp -f ~/orca/projects/gon-orca-bots/src/{decision-gate,arbiter-eval,taste-ledger,eval-harness,universal-eval,project-registry,rsi-climber,token-audit}.mjs \
  ~/.local/opt/decision-arbiter/
chmod +x ~/.local/opt/decision-arbiter/*.mjs

# 3. 타 계정($HOME != /home/gon)일 때 템플릿 경로 치환 후 전역 스킬 복사
perl -pe "s|/home/gon(?=/|\\\$|[\"'\\\`\\s)\\]])|\$ENV{HOME}|g" \
  ~/orca/projects/gon-orca-bots/templates/gon-orca-bots.SKILL.md \
  > ~/.agents/skills/gon-orca-bots/SKILL.md
```

---

## 6. 자주 묻는 질문 및 트러블슈팅 (FAQ)

| 질문 / 증상 | 원인 및 해결 방법 |
| --- | --- |
| **Orca가 봇 폴더를 `~/.orca/bots/dev-core` 대신 `~/.orca/bots/bot-3`으로 만들었습니다.** | 정상입니다. `npm run install:souls`(`scripts/install.mjs`)는 폴더명이 아니라 각 폴더 안의 `bot.json` 내 `"name"` 필드를 읽어 정확한 봇 홈에 `SOUL.md`와 스킬을 설치합니다. |
| **새 장비 계정명이 `ubuntu` / `macuser`인데 `/home/gon` 경로 오류가 나지 않나요?** | `v2.1.2`부터 코어 모듈 전체가 `os.homedir()`를 동적 참조하고, `install.mjs`가 모든 `SOUL.md`·`SKILL.md` 내 경로를 현재 `$HOME`으로 자동 변환하므로 별도 수정 없이 동작합니다. |
| **7개 봇을 다 켜 두면 가만히 있어도 토큰 비용이 나가나요?** | **전혀 나가지 않습니다(`0 토큰`).** 전원 `Antigravity` 런타임이라 주기적 `Look around`가 돌지 않으며, 유일한 주간 스케줄(`orca-optimizer` 월요일 07:45)도 최근 7일간 활동·경보가 0건이면 Node.js `--precheck` 단계에서 LLM 호출 없이 종료됩니다. |
| **`npm run doctor`에서 `jevOptional: false`로 표시됩니다.** | `~/.local/bin/jev`가 아직 설치되지 않은 상태입니다. 파일 경로가 포함된 PR/커밋 트리아지와 정적 검증(`universal-eval`, `token-audit`)은 그대로 작동하며, 확률 기반 의사결정 게이트(`decision-gate`)까지 쓰려면 `jev` 바이너리를 `~/.local/bin/jev`에 추가하세요. |
