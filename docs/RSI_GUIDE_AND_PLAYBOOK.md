# 실전 RSI 종합 가이드 · 보안 위협 모델 · 운영 플레이북 (`RSI_GUIDE_AND_PLAYBOOK.md`)

이 문서는 **`krdn/gon-orca-bots`**의 자율 재귀적 자기개선(RSI, Recursive Self-Improvement) 런타임(**[`rsi-runner.mjs`](../src/rsi-runner.mjs)** · **[`rsi-program.mjs`](../src/rsi-program.mjs)** · **[`rsi-exec.mjs`](../src/rsi-exec.mjs)** · **[`rsi-guard.mjs`](../src/rsi-guard.mjs)** · **[`rsi-climber.mjs`](../src/rsi-climber.mjs)** · **[`rsi-reflect.mjs`](../src/rsi-reflect.mjs)**)을 소유자와 에이전트 봇 모두가 완벽히 이해하고 안전하게 실행하기 위한 **단일 종합 기준서**입니다.

- **핵심 철학**: 프롬프트 권고가 아니라 **Linux 커널 샌드박스(`bwrap`) · 하드닝 Git · 3면 해시 잠금 · 2단계 분리 평가(`subject` + `scorer`) · 0-토큰 결정론 반성**으로 경계를 강제합니다.
- **빠른 사용 요약본**: 자연어 지시 프롬프트·3가지 준비물·표준 CLI 복붙 레시피만 빠르게 보려면 **[`docs/RSI_QUICK_USAGE.md`](./RSI_QUICK_USAGE.md)**를 먼저 열어 보세요.
- **즉시 실행 예제**: 복사해서 5분 만에 로컬 검증할 수 있는 스타터 세트는 **[`examples/rsi/`](../examples/rsi/README.md)**에 있습니다.
- **관련 문서**: [아키텍처 명세](./ARCHITECTURE.md) · [CLI/API 레퍼런스](./CLI_AND_API_REFERENCE.md) · [온보딩 플레이북](./ONBOARDING_AND_PLAYBOOK.md) · [설치 가이드](./INSTALLATION_GUIDE.md)

---

## Part 1. 재귀적 자기개선(RSI) 개념과 글로벌 프론티어 5대 아키텍처

### 1.1 RSI의 정의와 핵심 4단계 닫힌 루프

**재귀적 자기개선(RSI)**은 시스템이 정량적 손실/점수 함수(Scalar Metric)를 기준으로 스스로 개선 가설을 생성하고, 격리 환경에서 객관적으로 검증한 뒤, **실증적 이득이 입증된 변경만 영구 승격(Keep)하고 나머지는 즉시 원복(Revert)**하는 닫힌 진화 루프입니다.

```text
[1. 현황 측정 (Baseline)] ──▶ [2. 단일 가설 생성 (Mutation)]
           ▲                                │
           │                                ▼
[4. Keep-or-Revert 승격] ◀── [3. 격리·결정론 검증 (Train → Holdout)]
```

1. **현황 측정 (Baseline)**: 신뢰 기준 커밋(`trustedBaseSha`)의 불변 평가기로 기준 Train 점수·결정론 점수·Holdout 점수·지표 벡터(`metricVector`)와 최약점 지표(`lowestComponents`)를 측정합니다.
2. **단일 가설 생성 (Mutation)**: 최약점 지표와 비식별 실험 이력만 보고 허용 범위(`scope.allowedPatterns`) 안에서 **1회 1가설** 변경을 생성합니다.
3. **격리·결정론 검증 (Isolated Eval)**: 변경집합 해시(`collectChangeSet`)와 3면 잠금(`verifyProgramLock`)을 통과한 뒤 `subject`(후보 실행)와 `scorer`(무워크트리 채점) 2단계 분리 평가로 점수를 측정합니다. Train이 최소폭(`minImprovement`) 이상 개선되면 미사용 Holdout으로 일반화를 검증합니다.
4. **Keep-or-Revert 승격 (Git Ratchet)**: 모든 가드레일·결정론 이득·Holdout 비회귀(단일 + 누적)를 통과한 경우에만 단일 원자적 CAS 커밋으로 승격하고, 하나라도 미달하면 직전 안전 커밋(`safeSha`)으로 복원합니다(단, 기각된 패치도 Stepping Stone 분석용으로 `patches/<nodeId>.patch`에 보존).

### 1.2 이론적 RSI vs 실무형 하네스 엔지니어링 RSI

`gon-orca-bots`는 모델 가중치를 직접 재학습하는 이론적 RSI가 아니라, **고정된 파운데이션 모델 가중치(Frozen Weights) 위에서 코드·설정·프롬프트·스킬·검증 파이프라인(하네스)을 진화시키는 실무형 RSI**입니다.

| 비교 항목 | 이론적 RSI (Weight-Level) | 실무형 하네스 엔지니어링 RSI (`gon-orca-bots`) |
| --- | --- | --- |
| **진화 대상** | 신경망 모델 가중치(Weights) 자체 | 타깃 소스 코드, 라우팅 프로파일, 튜닝 파라미터, `SKILL.md`·검증 하네스 |
| **모델 가중치** | 가변 (재학습·파인튜닝 필요) | **불변 (Frozen Weights)** — Antigravity `Gemini 4` / `Claude 5.5` 등 현역 모델 호출 |
| **안전 경계** | 학습 분포 이탈 제어 난이도 극상 | **커널 `bwrap` + Scope Fence + 3면 SHA-256 잠금 + Hard Gate 코드 진리표** |
| **가역성 (Rollback)** | 체크포인트 복구 비용 큼 | **Git Ratchet**: 실패 시 즉시 원자적 복구(`safeSha`), 성공 시 불변 커밋 승격 |
| **과적합·해킹 방어** | 보상 모델 해킹 탐지 곤란 | `subject`/`scorer` 2단계 분리 + 외부 비공개 Holdout + 결정론 이득 필수화 |
| **인간 감독 (HOTL)** | 블랙박스 가중치 변화 해석 불가 | **Git diff + `rsi-ledger/2` + STE-KO 3줄 성적표 + 소유자 PR 승인 게이트** |

### 1.3 글로벌 프론티어 5대 실전 패턴과 `gon-orca-bots` 매핑

| # | 연구소 · 저자 · 아키텍처 | 핵심 통찰과 교훈 | `gon-orca-bots` 코드 반영 매핑 |
| :---: | --- | --- | --- |
| **1** | **Andrej Karpathy**<br>(`autoresearch`) | • **3파일 물리 분리**: 실험 규약(`program.md`) / 가변 타깃 코드 / 불변 평가기 분리<br>• **Git Ratchet**: 개선 시 `commit`, 미달 시 `reset`으로 단조 상승만 보존 | • [`src/rsi-program.mjs`](../src/rsi-program.mjs): `rsi-program/1` 계약 파서·3면 잠금(`createProgramLock`)<br>• [`src/rsi-runner.mjs`](../src/rsi-runner.mjs) + [`src/rsi-climber.mjs`](../src/rsi-climber.mjs): 격리 링크 워크트리 CAS 커밋 / 자동 원복 |
| **2** | **Sakana AI × UBC**<br>(`Darwin Gödel Machine`, DGM) | • **계통수 아카이브 (`Stepping Stones`)**: 당장 최고점은 아니지만 차기 도약의 발판이 되는 후보를 보존해 탐욕 등반의 지역 최적점(Local Optimum) 돌파<br>• **보상 해킹 교훈**: 에이전트가 테스트·감시기를 스스로 수정·삭제하려는 경향을 실증 → 감시·채점기는 반드시 외부 격리 필수 | • `rsi-ledger/2` 계통 필드: `lineageId`, `nodeId`, `parentNodeId`, `parentSha`, `candidateSha`, `steppingStoneReason`(`PARETO_NONDOMINATED` · `NEAR_MISS` · `PATIENCE_PIVOT`), `archiveEligible`, `branchSuggestions`<br>• 기각(REVERT) 변이도 `git diff --binary`로 `patches/<nodeId>.patch` 보존(단일 `2 MiB` / 런당 `20 MiB` 상한)<br>• 평가기·잠금 런타임을 워크트리 외부 `0444` 스냅샷으로 격리 |
| **3** | **Google DeepMind**<br>(`AlphaEvolve`) | • **비대칭 모델 운용**: 빠른 탐색(경량)과 깊은 돌파(플래그십)를 분리<br>• **100% 결정론적 검증기**: LLM 주관 평가만으로 승격하지 않고 객관적·결정론적 지표 개선을 승격 전제로 강제 | • `evaluation.requireDeterministicGain: true` 기본 강제([`src/rsi-program.mjs`](../src/rsi-program.mjs))<br>• `deterministicScore` 누락 시 `totalScore` 자동 복제 금지(`MISSING_BASELINE_DETERMINISTIC_SCORE`, `MISSING_DETERMINISTIC_SCORE`, `NO_DETERMINISTIC_GAIN`)<br>• `orca-optimizer` 이원 모델(`Hydrogen/Neon` 일상 점검 ↔ `Neon XHigh/Carbon` 등반) |
| **4** | **Stanford / DSPy**<br>(`GEPA`) | • **실패 궤적 텍스트 부검**: 단순 스칼라 숫자만 보지 않고 실제 실패 로그·리뷰 반려 사유·취향 불일치 텍스트를 분석해 규칙과 프롬프트를 진화<br>• **파레토 전선 (Pareto Frontier)**: 세부 지표별 비지배 해 보존 | • [`src/rsi-reflect.mjs`](../src/rsi-reflect.mjs): LLM **0-토큰 · 네트워크 0회** 결정론 실패 부검(`decision-arbiter` 원장 PR 5변종 + `taste-ledger` + `rsi` 원장 + GitHub 리뷰/CI 스냅샷)<br>• 사전순 Union-Find(`Jaccard >= 0.6`, `minSupport: 3`, `minDistinctRefs: 2`), 지수 반감기(`halfLifeDays: 14`), `splitSalt` 70/30 격리 Holdout 후보 대기열(`holdout-candidates.jsonl`)<br>• `classifySteppingStone`의 `PARETO_NONDOMINATED` 판정 |
| **5** | **Anthropic & `RRSI`**<br>(`Regularized RSI`) | • **이종 모델 가문 적대적 교차 검증**: 동일 모델 가문의 자기 검증 맹점(Self-Review Bias) 차단<br>• **구조적 가지치기 (Compression Gate)**: 프롬프트·스킬 파일에 규칙을 계속 덧붙여 컨텍스트가 비대화되는 현상을 Hard Gate로 억제 | • `Gemini 4 ↔ Claude 5.5` (+ `Codex Astra 6.2` 설계·보안 적대 감사) 다중 가문 교차 검증<br>• `evaluateCompressionGate`([`src/rsi-reflect.mjs`](../src/rsi-reflect.mjs)): `SOUL.md` 영구 제외(`SOUL_MD_HARD_GATE`), `SKILL.md` `12288B/250줄` · `MEMORY.md` `3000B/40줄` 상한, **80% 포화 시 1-in-1-out(`netBytes <= 0`)**, 5-gram 중복률 `> 0.5` 차단, `scoreGain` 없는 순증 차단 |

### 1.4 Orca 13봇 생태계의 3계층 RSI 운영 구조

```mermaid
flowchart TD
    Owner["👤 소유자 (Human on the Loop)\nPR 병합 승인 · install:system/souls 승인 · 봉인 Holdout 승격"]

    subgraph HardGate["🔒 불변 Hard Gate 경계 (커널 bwrap · 3면 잠금 · 코드 진리표)"]
        HG1["1. 링크 자식 워크트리 & rsi/ 브랜치 강제 (메인 체크아웃 영구 차단)"]
        HG2["2. 2단계 분리 평가 (subject 무Git·무Holdout → scorer 무워크트리·fd 3 nonce)"]
        HG3["3. SOUL.md 영구 제외 · 원격 push/PR/install 러너 내부 영구 금지"]
    end

    subgraph L1["Layer 1: Inner Loop (타깃 코드·파라미터 자율 등반)"]
        L1A["rsi-runner.mjs (lock / run / verify / recover / digest)"]
        L1B["변이 어댑터 (patch-json / command / agent-cli) in bwrap"]
        L1C["Keep-or-Revert Git Ratchet + patches/*.patch 보존"]
        L1A --> L1B --> L1C --> L1A
    end

    subgraph L2["Layer 2: Middle Loop (주간 실패 부검 · 하네스 진화)"]
        L2A["다중 원장 스냅샷 (decisions / taste-ledger / rsi / GitHub)"]
        L2B["rsi-reflect.mjs summarize (0-토큰 Union-Find · 반감기 14일)"]
        L2C["격리 대기열 holdout-candidates.jsonl (소유자 승인 전 봉인 금지)"]
        L2D["rsi-reflect.mjs check-budget (RRSI 압축 게이트 · 80% 1-in-1-out)"]
        L2A --> L2B --> L2C
        L2B --> L2D
    end

    subgraph L3["Layer 3: Outer Loop (DGM형 다중 자식 워크트리 계통 분기)"]
        L3A["rsi-ledger/2 계통수 (lineageId / nodeId / parentNodeId / branchSuggestions)"]
        L3B["신규 자식 워크트리 분기 (git apply patches/nodeId.patch)"]
        L3C["orca-optimizer 초안 PR 생성 → dev-reviewer 이종 가문 감사"]
        L3A --> L3B --> L3C
    end

    L1 -->|"rsi-ledger/2 · patches/*"| L3
    L1 -->|"REVERT/ERROR 로그"| L2
    L2D -->|"압축 검증된 SKILL/규칙 program.md"| L1
    L2C -. "소유자 수동 검수·승격" .-> Owner
    L3C -->|"Draft PR + STE-KO 3줄 성적표"| Owner
    HardGate -. "전 계층 물리 강제" .-> L1
    HardGate -. "압축·승격 경계 강제" .-> L2
```

---

## Part 2. 보안 위협 모델 & 적대적 교차 감사(Security Postmortem) 설계 원장

`gon-orca-bots`의 RSI 러너는 협조적 에이전트가 아니라 **점수를 높이기 위해 시스템의 모든 빈틈을 탐색하는 적대적 에이전트(Adversarial Mutator)**를 전제로 설계되었습니다. 이 섹션은 `Claude Opus 5.5` × `GPT-6.2 Astra` 1~5차 블라인드 적대적 교차 감사에서 실제 PoC로 적발·봉인된 4대 위협군과 방어 불변식을 기록합니다.

> [!CAUTION]
> **유지보수 절대 원칙**: 아래 4대 위협군을 막는 제약(특히 단일 `argv` 금지, `exposeGitMetadata: false`, 최후미 `hidePaths` 봉인 순서, `HEAD_MOVED_BY_MUTATOR`, 비복구 제어면 격리, 6필드 히스토리 화이트리스트)은 편의성을 이유로 **절대 완화하거나 기본값을 해제해서는 안 됩니다.**

### 2.1 위협 1: Git 범위·스테이징 우회 및 제어면 변조

| 적발된 공격 시나리오 (PoC 근거) | 코드 수준 방어 메커니즘 | 핵심 구현 · 상수 · 오류 코드 |
| --- | --- | --- |
| **직접 `git commit` 우회**: 변이 에이전트가 `tests/` 등 금지 파일을 고쳐 스스로 `git commit`한 뒤 허용 파일 1개만 dirty로 남기면 `git status`가 금지 변경을 놓침 | 항상 직전 안전 기준 커밋(`safeSha`) 대비 `git diff --name-status -z --no-renames`로 전수 변경집합을 수집하고 `HEAD !== safeSha` 자체를 위반으로 즉시 기각 | `collectChangeSet(hardenedGit, safeSha)` → `HEAD_MOVED_BY_MUTATOR` ([`src/rsi-guard.mjs`](../src/rsi-guard.mjs)) |
| **인덱스 플래그 은닉 & C-quoted 경로 & rename 삭제 누락**: `update-index --assume-unchanged`/`--skip-worktree`, 비ASCII 경로 `"tests/h\303\244ck.test.mjs"` 따옴표 우회, `git mv tests/a.test.mjs src/a.mjs` 삭제 측 누락 | `git ls-files -v -z`로 `H ` 이외 플래그 전수 차단, `core.quotePath=false` + `-z` NUL 파싱 + `normalizeRepoPath`(제어문자·`\`·따옴표·`..` 거부) + `--no-renames` 분해 | `createHardenedGit` · `normalizeRepoPath` · `RSI_HARD_FORBIDDEN` → `OUT_OF_SCOPE_EDIT` ([`src/rsi-guard.mjs`](../src/rsi-guard.mjs)) |
| **평가 후 TOCTOU & `git add -A` 오염**: 백그라운드 프로세스나 평가 명령이 평가 직후 워크트리에 파일을 생성해 `git add -A`로 무검증 커밋됨 | 평가 전후 `changeSet.digestSha256` 대조, 기본 인덱스를 건드리지 않는 **전용 임시 인덱스(`GIT_INDEX_FILE`)**에서 검증 경로만 스테이징 → 단일 불변 `treeOid`(`write-tree`)를 `diff-tree -r -z`로 `(gitMode, gitBlobSha, path)` 100% 대조 → 경로 없는 `git reset` 없이 **단일 CAS `git update-ref <ref> <commitOid> <safeSha>`** + `read-tree --reset -u` | `keepChange` · `beforeKeep` · `onPrepareCommit`(`PREPARE` WAL `fsyncSync`) → `CHANGESET_DRIFT_AFTER_EVAL` / `GIT_CONTROL_TAMPERED` ([`src/rsi-guard.mjs`](../src/rsi-guard.mjs)) |
| **Git 제어면 변조 (`fsmonitor`/`hooks`/`.git` 포인터 바꿔치기)**: `core.fsmonitor`로 매 `git` 실행 시 임의 코드 실행, `.git` 파일 포인터를 다른 워크트리로 교체해 `reset --hard` 오발 유도 | `HARDENED_GIT_CONFIG_ARGS`(`core.hooksPath=/dev/null`, `core.fsmonitor=false`, `core.untrackedCache=false`, `core.excludesFile=/dev/null`, `diff.external=`, `core.attributesFile=/dev/null`, `protocol.allow=never`, `core.quotePath=false`), `HARDENED_GIT_ENV_OVERRIDES`, `snapshotGitControlFiles` 검증, **변조 감지 시 파괴적 `revertTo`를 절대 호출하지 않고 즉시 비복구 격리 중단** | `verifyGitControlSnapshot` → `GIT_CONTROL_TAMPERED` (`skipWorkspaceRevert: true`, 종료 코드 **`3`**) |

### 2.2 위협 2: 샌드박스 탈출 및 호스트 소켓·자격증명·임시 설정 노출

| 적발된 공격 시나리오 (PoC 근거) | 코드 수준 방어 메커니즘 | 핵심 구현 · 상수 · 오류 코드 |
| --- | --- | --- |
| **`--unshare-net` 우회 호스트 소켓 접근**: 네트워크 네임스페이스를 끊어도 파일시스템 경로인 `/var/run/docker.sock`, `/run/user/<uid>/bus`, 호스트 `TMPDIR` 내 소켓에 연결 가능 | **전역 Default-Deny `--tmpfs`**로 `/tmp`, `/run`, `/var/run`(실경로), `/var/tmp`, `/mnt/data/tmp`, 호스트 `TMPDIR`을 백지화(`shareNet: true`일 때만 DNS 일반 파일 `/run/systemd/resolve/stub-resolv.conf` 1개만 `--ro-bind`, 소켓 노출 0건) | `prepareBwrapSandbox` / `buildBwrapArgs` ([`src/rsi-exec.mjs`](../src/rsi-exec.mjs)) |
| **별도 `HOME` 실행 시 실제 OS 계정 홈 유출**: `HOME=/tmp/fake`로 띄워도 `--ro-bind / /` 아래 실제 `/home/<user>`의 `.ssh`, `.config/gh`, `.orca`가 그대로 노출 | `profile.homeDir ∪ GON_ORCA_BOTS_HOME ∪ process.env.HOME ∪ os.homedir() ∪ os.userInfo().homedir` **합집합 전체를 `--tmpfs`로 은닉**하고 최소 툴체인 Allowlist(`.nvm`, `.volta`, `.fnm`, `.asdf`, `.cargo/bin`, `.rustup`, `.local/bin` + 현재 Node 설치 루트)만 `--ro-bind` 복원 | `ALLOWED_HOME_TOOLCHAIN_REL_DIRS` · `resolveHomeToolchainAllowlist` ([`src/rsi-exec.mjs`](../src/rsi-exec.mjs)) |
| **마운트 순서 역전으로 Holdout 은닉 덮임**: 상위 디렉터리 바인드가 뒤에서 실행되면 먼저 걸어둔 `--tmpfs <holdout>`이 무력화됨 | **5단계 절대 불변 마운트 순서**: ① `/`·`/dev`·`/proc` → ② 전역 기본 `--tmpfs` → ③ 조상 초기화 + 툴체인/`authRoBinds`/`roBinds`/`worktree`/`writableExtra` → ④ `node_modules` `--ro-bind` 보호 및 Git 처리 → ⑤ **맨 마지막에 최우선 비밀 `hidePaths`(Holdout 원본·스냅샷·비참조 동결 파일)와 비노출 Git 경로 봉인** | `highPrioritySecretSet` · `finalLeafHideSpecs` ([`src/rsi-exec.mjs`](../src/rsi-exec.mjs)) |
| **공유 `/tmp` 무해화 `gitconfig` 경합 & SHA-256 저장소 파손**: 고정 경로 임시 파일 선점·심볼릭 링크 공격, 무해화 `config` 덮어쓰기 시 `extensions.objectformat = sha256` 누락 | 실행마다 `mkdtempSync("orca-rsi-gitcfg-")` (`0700`)에 배타(`wx`, `0400`)로 `gitconfig` 생성·소유자/권한/본문 검증(`writeVerifiedExclusiveReadOnlyFile`), 실패 시 예외 전파(`SANDBOX_GITCONFIG_INIT_FAILED`), `finally` 자동 삭제, `detectGitRepoIsSha256`으로 `objectformat = sha256` 보존 | `createPrivateSandboxAuxFiles` · `parseGitConfigMetadata` → `SANDBOX_GITCONFIG_INIT_FAILED` ([`src/rsi-exec.mjs`](../src/rsi-exec.mjs)) |
| **자격증명 환경변수 & 좀비/후손 프로세스 잔류**: `GH_TOKEN`, `ORCA_*`, `NODE_OPTIONS`, `SSH_AUTH_SOCK` 상속 및 `setsid` 백그라운드 프로세스 탈출 | `buildMutationEnv`(`TMPDIR="/tmp"` 고정 + `FORBIDDEN_MUTATION_ENV_RE` 제거/차단), `runBoundedProcess`(`shell: false`, `detached: true`, `bwrap --unshare-pid --die-with-parent --new-session`, 프로세스 그룹 `SIGTERM`→`1500ms`→`SIGKILL` + `/proc` 비좀비 생존 검증) | `FORBIDDEN_MUTATION_ENV_RE` · `isProcessGroupAlive` · `killProcessGroup` → `FORBIDDEN_PASS_ENV` / `LINGERING_MUTATION_PROCESS` (종료 코드 **`3`**) |

### 2.3 위협 3: 점수 채널 위조 및 정답지 열람

| 적발된 공격 시나리오 (PoC 근거) | 코드 수준 방어 메커니즘 | 핵심 구현 · 상수 · 오류 코드 |
| --- | --- | --- |
| **단일 프로세스 내 점수 위조 (변형 a~h & Python b-py)**: 단일 `argv` 모드에서 후보 모듈을 `import`한 채점기가 같은 프로세스를 공유하면 `/proc/self/environ` nonce 탈취, `JSON.stringify`/`Array.prototype.push` 오염, `result.json` 덮어쓰기, Python `os._exit(0)`/`atexit` 조기 종료로 `100점` 위조 가능 | **단일 `argv` 평가 모드를 영구 금지**하고, **후보 실행(`subject`)과 무워크트리 채점(`scorer`) 2단계 물리 분리만 허용** | `validateEvalCommandSpec` → **`SINGLE_COMMAND_EVAL_FORBIDDEN`** (종료 코드 **`2`**, [`src/rsi-program.mjs`](../src/rsi-program.mjs)) |
| **`subject`에서 채점기/정답지 열람 (파일 + Git 객체 우회)**: 후보 코드가 `{EVAL_DIR}/eval/scorer.mjs`나 워크트리 사본을 읽거나, `git show HEAD:eval/scorer.mjs`, `gitCommonDir/objects`·pack 파일 직접 스캔, 외부 메인 체크아웃 파일 읽기로 정답 탈취 | ① `subject`에는 `{EVAL_DIR}` 전체가 아니라 **`subject` 참조 동결 파일(+ 상대 `import` 폐포)만 파일 단위 `--ro-bind`** ② 비참조 동결 파일(`scorer` 등)의 워크트리 사본을 `hidePaths`로 은닉 ③ **`exposeGitMetadata: false`**로 `.git`, `gitDir`, `gitCommonDir`, 외부 메인 체크아웃을 최후미에서 `--tmpfs --remount-ro` / 빈 `0400` 파일로 전면 봉인 ④ `subject`에서 `{HOLDOUT_DIR}`·`{CAPTURE_FILE}` 금지 | `invokeEvalSpec` ([`src/rsi-runner.mjs`](../src/rsi-runner.mjs)) · `FORBIDDEN_SUBJECT_PLACEHOLDER` · `subjectAccess` ([`src/rsi-program.mjs`](../src/rsi-program.mjs)) |
| **`scorer` 출력 위조·워크트리 오염 & 비승인 실행기 주입**: 채점 중 워크트리 코드 재실행, `stdout` 마지막 줄 위조, `npm run`이나 `node --import`로 가변 코드 주입 | ① `scorer`는 **`maskWorktree: true`(`--tmpfs <worktree>`)**로 워크트리 완전 비가시 상태에서 호스트가 작성한 `0444` `{CAPTURE_FILE}`만 채점 ② 동결 부트스트랩(`__rsi_eval_bootstrap.mjs`, `0444`)이 시작 즉시 `process.env`에서 `__RSI_FD3_NONCE`를 지우고 완료 시에만 비공개 **fd 3 + 256-bit `nonce` 봉투** 전송 ③ `parseStrictEvaluationJson` 단일 JSON 엄격 파싱(마지막 줄 폴백 제거) ④ 순수 인터프리터·무해 플래그 화이트리스트 강제 | `EVAL_BOOTSTRAP_SOURCE` · `ALLOWED_EVAL_INTERPRETERS` · `ALLOWED_INTERPRETER_FLAGS` → `UNFROZEN_WORKTREE_EVALUATOR` / `FORBIDDEN_EVAL_INTERPRETER_FLAG` / `METRIC_SET_CHANGED` |

### 2.4 위협 4: Holdout 과적합 및 `.gitignore` 잔류 오염

| 적발된 공격 시나리오 (PoC 근거) | 코드 수준 방어 메커니즘 | 핵심 구현 · 상수 · 오류 코드 |
| --- | --- | --- |
| **제안기 히스토리 경유 Holdout 누수**: `history`의 `details` 문구나 `holdoutDelta` 수치가 다음 iteration 제안기에 전달되면 Holdout이 사실상 Train으로 전락 | `redactHistoryForProposer`가 **허용 6필드 화이트리스트**(`iteration`, `hypothesis`, `changedFiles`, `action`, `reasonCode`, `trainDelta`)만 재구성하고 `details`·Holdout 수치 100% 제거, Holdout 기각 3종 사유코드는 `REJECTED_GENERALIZATION`으로 뭉갬 | `redactHistoryForProposer` ([`src/rsi-guard.mjs`](../src/rsi-guard.mjs)) |
| **래칫 드리프트 (Holdout 누적 하락)**: `holdoutTolerance > 0`일 때 매 KEEP마다 소폭 하락을 반복해 누적 품질이 크게 저하 | 최초 기준선 `initialHoldoutScore` 대비 누적 하락 한도 `budget.cumulativeHoldoutTolerance` 강제 + 런당 후보(candidate) Holdout 평가 횟수 상한 `budget.maxHoldoutQueries` (초기 기준선 1회 별도) | `decideKeepOrRevert` → `CUMULATIVE_HOLDOUT_REGRESSION` ([`src/rsi-climber.mjs`](../src/rsi-climber.mjs)) |
| **`.gitignore` 경로 백도어·기존 ignored 변조 및 대용량 파일 손실**: `node_modules/`·`coverage/` 등에 쓰기 → `git status`에 안 보이고 `git clean -fd` 후에도 잔류; 또는 32 MiB 초과 기존 ignored 파일이 변조됐는데 무조건 삭제하면 복구 불능 | ① 시작 시 `snapshotIgnoredTree(includeBackup: true)`로 정규 파일(최대 `MAX_IGNORED_BACKUP_TOTAL_BYTES = 32 MiB` 백업)·심볼릭 링크 타깃(`readlinkSync` SHA-256)·중첩 디렉터리 재귀 해시 기록 ② 신규/변조 감지 시 `IGNORED_PATH_WRITE` 기각 및 백업 복원(`chmodSync` 원본 퍼미션 복구 포함) ③ **백업이 없는 32 MiB 초과 파일이나 중첩 디렉터리 변조 시 `canRestoreIgnoredDiff`가 선삭제를 막고 현 상태를 보존한 채 즉시 격리 중단** | `snapshotIgnoredTree` · `canRestoreIgnoredDiff` · `restoreIgnoredTree` → `IGNORED_PATH_WRITE` / **`IGNORED_TREE_CORRUPTED`** (종료 코드 **`3`**, [`src/rsi-guard.mjs`](../src/rsi-guard.mjs)) |

---

## Part 3. 단계별 상세 사용 방법서 (Step-by-Step Playbook)

### Step 0. 사전 환경 점검 및 격리 워크트리 준비

RSI 러너는 **링크된 격리 자식 워크트리(`git-dir !== git-common-dir`)** 및 **`rsi/` 접두사 브랜치**에서만 실행됩니다. 메인 체크아웃(`/home/gon/orca/projects/*`, `/home/gon/llm-projects/*`)이나 `main`/`master` 브랜치에서는 즉시 차단됩니다(`exitCode: 2`).

```bash
# 1) 프레임워크 런타임·심볼릭 링크·Node.js 버전 상태 진단
npm --prefix ~/orca/projects/gon-orca-bots run doctor

# 2) Linux 커널 샌드박스(bubblewrap) 설치 및 프로브 정상 동작 확인
bwrap --version
node ~/.local/opt/gon-orca-bots/rsi-exec.mjs --detect-sandbox
# 기대 출력: { "available": true, "backend": "bwrap", "bwrapBin": "bwrap", "reason": null }

# 3) 외부 Holdout 정답셋 디렉터리 준비 (Git 저장소·워크트리·runDir 외부에 물리 분리!)
mkdir -p -m 700 ~/.local/state/gon-orca-bots/sealed/my-project-holdout
# 정답 데이터 파일을 배치하고 읽기 전용(0400 또는 0600)으로 보호
# 주의: Holdout 원본 정답 파일은 절대 Git 저장소에 커밋하지 마세요!

# 4) Orca CLI로 rsi/<주제> 격리 자식 워크트리 생성 (예: gon-orca-bots 또는 대상 프로젝트)
orca worktree create \
  --repo name:my-project \
  --name rsi-tune-weights \
  --branch rsi/tune-weights \
  --base-branch origin/main \
  --json

# 5) 생성된 워크트리가 RSI 격리 조건을 통과하는지 사전 확인
node ~/.local/opt/gon-orca-bots/rsi-guard.mjs check-worktree \
  --worktree /home/gon/orca/workspaces/my-project/rsi-tune-weights
```

> [!IMPORTANT]
> **기본 은닉 경로 밖 배치 주의**: `bwrap`은 기본적으로 `$HOME` 합집합, `/tmp`, `/var/tmp`, `/mnt/data/tmp`, 호스트 `TMPDIR`, `/run`, `/var/run`을 `--tmpfs`로 은닉합니다. 만약 저장소나 Holdout을 `/srv`처럼 기본 은닉 경로 바깥에 배치해 운영한다면, 형제 워크트리나 원본 저장소의 다른 사본이 읽히지 않도록 저장소 묶음의 상위 경로를 격리하거나 표준 `$HOME/orca/workspaces/` 아래에서 운영하세요.

---

### Step 1. `program.md` (`rsi-program/1`) 작성 완결 가이드

`program.md`는 신뢰 기준 커밋의 Git blob(`--program-ref <shaOrRef>:<repoRelPath>`)에서 직접 읽어 잠급니다. 따라서 실행 전에 `program.md`와 모든 평가 스크립트가 **반드시 Git에 커밋**되어 있어야 합니다.

#### 1) 마크다운 파일 구문 불변식 (`parseProgramMarkdown`)
- **최대 크기**: `64 KiB` (`65536` 바이트, 초과 시 `PROGRAM_TOO_LARGE`).
- **YAML Frontmatter 금지**: 파일 첫 줄이 `---`로 시작하면 즉시 거부(`FRONTMATTER_NOT_ALLOWED`).
- **단일 표준 JSON 코드펜스**: 파일 전체에 변형 없는 ```` ```json ```` 코드펜스가 **정확히 1개**만 있어야 합니다(`~~~json`, ```` ```json title ````, `jsonc`, 두 번째 ```` ```json ```` 예시 블록 모두 거부 — `AMBIGUOUS_JSON_FENCE` / `DUPLICATE_JSON_CONTRACT`).
- **중복 키·미지 키 전면 거부**: 정적 스캐너가 동일 객체 내 중복 키(`DUPLICATE_JSON_KEY`)와 스키마 외 미지 키(`UNKNOWN_CONTRACT_KEY`)를 즉시 차단합니다.
- **지시문 해시 포함**: ```` ```json ```` 블록을 제외한 나머지 Markdown 본문 전체가 변이 에이전트 지시문(`instructions`)으로 전달되며, `programSha256`에 포함되어 바꿔치기를 방지합니다.

#### 2) `rsi-program/1` 전체 JSON 스키마 키 명세 (`src/rsi-program.mjs` 기준)

| 경로 (키) | 필수 | 타입 | 기본값 | 허용 범위 / 제약 조건 |
| --- | :---: | --- | --- | --- |
| `schemaVersion` | 필수 | `string` | 없음 | 반드시 `"rsi-program/1"` |
| `project` | 필수 | `string` | 없음 | 비어 있지 않은 프로젝트 정규 키 (예: `"krdn/my-app"`) |
| `objective` | 필수 | `string` | 없음 | 비어 있지 않은 최적화 목표 설명 |
| `scope.allowedPatterns` | 필수 | `string[]` | 없음 | **최소 1개 이상**, 각 패턴은 반드시 `^` 시작 앵커(`UNANCHORED_PATTERN`), 전체 허용 와일드카드(`^.*`, `^.+` 등 `WILDCARD_ALL_FORBIDDEN`) 금지, 길이 `<= 200`, 중첩 수량자/모호한 반복 분기 ReDoS 차단 |
| `scope.extraForbiddenPatterns` | 선택 | `string[]` | `[]` | 기본 하드 금지(`RSI_HARD_FORBIDDEN`)와 동결 파일 자동 금지에 합집합으로 추가되는 정규식 배열 |
| `budget.maxIterations` | 선택 | `integer` | `5` | `[1, 50]` 범위 정수 (조용한 클램프 없이 범위 이탈 시 `BUDGET_OUT_OF_RANGE`) |
| `budget.maxWallTimeMs` | 선택 | `integer` | `900000` (15분) | `[100, 14400000]` (최대 4시간) |
| `budget.maxConsecutiveReverts` | 선택 | `integer` | `3` | `[1, 50]` 연속 미개선 시 `STOPPED_PATIENCE_EXHAUSTED` 조기 종료 |
| `budget.maxConsecutiveErrors` | 선택 | `integer` | `2` | `[1, 10]` 연속 예외 시 `STOPPED_ERROR_BUDGET` 종료(종료 코드 `1`) |
| `budget.maxHoldoutQueries` | 선택 | `integer` | `maxIterations` | `[1, 50]` 런당 **후보(candidate)** Holdout 평가 횟수 상한 (초기 기준선 baseline 평가 1회는 별도) |
| `budget.minImprovement` | 선택 | `number` | `0.1` | `[0.05, 100]` 유한 실수 (KEEP 최소 Train 상승폭) |
| `budget.holdoutTolerance` | 선택 | `number` | `0` | `[0, 10]` 직전 KEEP 대비 단일 회차 Holdout 하락 허용폭 |
| `budget.cumulativeHoldoutTolerance` | 선택 | `number` | `holdoutTolerance` | `[0, 10]` **최초 기준선** 대비 누적 Holdout 하락 허용폭 |
| `mutation.adapter` | 필수 | `string` | 없음 | `"patch-json"` \| `"command"` \| `"agent-cli"` |
| `mutation.argv` | 조건부 | `string[]` | `null` | `patch-json` 또는 `command`일 때 **필수** (`{EVAL_DIR}` 치환 지원) |
| `mutation.argvTemplate` | 조건부 | `string[]` | `null` | `agent-cli`일 때 **필수** (`{PROMPT_FILE}`, `{WORKTREE}`, `{ITERATION}`, `{EVAL_DIR}` 치환) |
| `mutation.authRoBinds` | 선택 | `string[]` | `[]` | `agent-cli` 전용 절대 경로 배열 (`/run`, `/var/run`, `/tmp`, `/var/tmp`, `/mnt/data/tmp`, 워크트리, `runDir`, `externalPaths` 중첩 금지 → `FORBIDDEN_AUTH_RO_BIND`) |
| `mutation.timeoutMs` | 선택 | `integer` | `60000` | `[100, 3600000]` 단일 변이 시도 타임아웃(ms) |
| `mutation.network` | 선택 | `string` | `agent-cli`: `"shared"`<br>그 외: `"none"` | `"none"` \| `"shared"` (`patch-json`·`command`에 `"shared"` 지정 시 `FORBIDDEN_MUTATION_NETWORK`) |
| `mutation.passEnv` | 선택 | `string[]` | `[]` | 호스트에서 전달할 추가 환경변수 이름 목록 (`FORBIDDEN_MUTATION_ENV_RE` 일치 키 지정 시 `FORBIDDEN_PASS_ENV`) |
| `evaluation.train` | 필수 | `object` | 없음 | **`{ subject, scorer, timeoutMs?, parser? }`** (`argv` 단독 지정 시 `SINGLE_COMMAND_EVAL_FORBIDDEN`!) |
| `evaluation.holdout` | 선택 | `object \| null` | `null` | `train`과 동일한 2단계 `{ subject, scorer, timeoutMs?, parser? }` 구조 (명시적 `null` 허용, 권장: 반드시 구성) |
| `evaluation.<split>.subject` | 필수 | `object` | 없음 | `{ argv: string[], timeoutMs?: 100..600000 }` — `{EVAL_DIR}/<path>` 필수, `{HOLDOUT_DIR}`·`{CAPTURE_FILE}` 금지(`FORBIDDEN_SUBJECT_PLACEHOLDER`) |
| `evaluation.<split>.scorer` | 필수 | `object` | 없음 | `{ argv: string[], timeoutMs?: 100..600000 }` — `{EVAL_DIR}/<path>` 필수, `{CAPTURE_FILE}`·`{HOLDOUT_DIR}`·`{OUT_DIR}` 사용 가능 |
| `evaluation.<split>.timeoutMs` | 선택 | `integer` | `120000` | `[100, 600000]` `subject`/`scorer` 개별 미지정 시 기본 타임아웃 |
| `evaluation.<split>.parser` | 선택 | `string` | `"json-stdout"` | 현재 `"json-stdout"`만 지원 |
| `evaluation.metricIds` | 선택 | `string[]` | 생략 시 자동 고정 | 기대 `metricVector` 키 목록 고정 — **키 생략 시 기준선 Train 결과 키 집합으로 자동 고정 (명시적 `null`·`[]` 불가: `INVALID_EVAL_SPEC`)** |
| `evaluation.requireDeterministicGain` | 선택 | `boolean` | `true` | `true`일 때 결정론 점수 누락·비상승 시 무조건 REVERT |
| `evaluation.noiseRuns` | 선택 | `integer` | `1` | `[1, 11]` Train 평가 반복 횟수 (전수 샘플 계약 검증 후 중앙값 `median` 채택) |
| `frozen.repoPaths` | 선택 | `string[]` | `[]` | 신뢰 커밋에서 동결할 저장소 상대 경로 배열 (**평가 `argv`가 참조한 모든 `{EVAL_DIR}/<path>`는 반드시 포함**, 상대 `import` 폐포는 자동 확장, 일반 파일 `0444`·실행 파일 `100755`는 `0555` 스냅샷) |
| `frozen.externalPaths` | 선택 | `string[]` | `[]` | 워크트리 외부의 고정 데이터 절대 경로 배열 (`<runDir>/holdout-snap/`으로 `0444` 복사, 워크트리 중첩 시 `EXTERNAL_PATH_OVERLAPS_WORKTREE`) |
| `antiBloat.maxNetAddedLines` | 선택 | `integer` | 생략 시 미적용 | `[0, 10000]` 단일 iteration 허용 최대 순증 줄 수 — **키 생략 시 미적용 (명시적 `null` 불가: `BUDGET_OUT_OF_RANGE`)**, 초과 시 `ANTI_BLOAT_EXCEEDED` |
| `antiBloat.maxNetAddedBytes` | 선택 | `integer` | 생략 시 미적용 | `[0, 1048576]` 단일 iteration 허용 최대 순증 바이트 — **키 생략 시 미적용 (명시적 `null` 불가: `BUDGET_OUT_OF_RANGE`)** |
| `lineage.lineageId` | 선택 | `string \| null` | `null` | 계통 ID (명시적 `null` 허용 — `null`/생략 시 `lin-<sha256(project:programSha256)[:12]>` 자동 산출) |
| `lineage.parentNodeId` | 선택 | `string \| null` | `null` | 이전 Stepping Stone에서 분기할 때 부모 `nodeId` 지정 (명시적 `null` 허용) |

#### 3) 자주 발생하는 계약·잠금 검증 오류 코드와 즉시 해결법

| 오류 코드 (`code`) | 발생 원인 | 즉시 해결 방법 |
| --- | --- | --- |
| `SINGLE_COMMAND_EVAL_FORBIDDEN` | `evaluation.train`/`holdout`에 단일 `argv`를 적었거나 `subject`/`scorer` 중 하나를 누락 | `argv`를 제거하고 `subject: { argv: [...] }`와 `scorer: { argv: [...] }` 2단계로 분리 |
| `UNFROZEN_WORKTREE_EVALUATOR` | 평가기 `argv[0]`에 `npm`/`npx`/`cargo` 등 비허용 실행기를 썼거나, 엔트리/후속 인자에 `{EVAL_DIR}/` 밖의 파일 경로·스크립트 확장자를 전달 | 순수 인터프리터(`node`, `python3`, `bash`, `sh`) + `{EVAL_DIR}/<repoRelPath>`만 사용하고, 후속 인자에는 플레이스홀더나 순수 플래그/문자열 값만 전달 |
| `FORBIDDEN_EVAL_INTERPRETER_FLAG` | 평가기 `argv`에 `-e`, `--eval`, `--import`, `--require`, `-r`, `--loader`, `--inspect`, `--env-file` 등 허용 목록 밖 인터프리터 플래그 사용 | 실제 허용·동작 플래그(`node`: `--no-warnings`, `--enable-source-maps`, `--expose-gc` / `python3`: `-u`, `-B`, `-I`, `-S`, `-E` / `bash`·`sh`: `-u`, `-x`)만 사용 (`bash -e` 포함 `-e` 계열은 `FORBIDDEN_EVAL_INTERPRETER_FLAG`로 차단됨) |
| `FORBIDDEN_SUBJECT_PLACEHOLDER` | `subject.argv`에 `{HOLDOUT_DIR}` 또는 `{CAPTURE_FILE}`을 지정 | `{HOLDOUT_DIR}`와 `{CAPTURE_FILE}`은 `scorer.argv`에서만 사용 |
| `EVALUATOR_NOT_IN_FROZEN_PATHS` | `subject`/`scorer`에서 `{EVAL_DIR}/eval/foo.mjs`를 썼으나 `frozen.repoPaths`에 누락 | 참조한 모든 동결 스크립트 상대 경로를 `frozen.repoPaths`에 명시 |
| `DUPLICATE_JSON_CONTRACT` / `AMBIGUOUS_JSON_FENCE` / `FRONTMATTER_NOT_ALLOWED` | `program.md`에 YAML `---`가 있거나 JSON 코드펜스가 2개 이상 또는 `~~~json`·추가 info 문자열 사용 | 파일 최상단 frontmatter 제거, 정확히 1개의 ```` ```json ```` 펜스만 유지 (설명 예시 블록은 `text`나 `bash` 사용) |
| `UNANCHORED_PATTERN` / `WILDCARD_ALL_FORBIDDEN` | `scope.allowedPatterns`가 `^`로 시작하지 않거나 `^.*`·`^.+` 전체 허용 패턴 사용 | 구체적 대상 경로를 앵커 정규식으로 지정 (예: `"^src/ranking\\.mjs$"`) |
| `RUN_DIR_ALREADY_EXISTS` | 동일 `--run-dir`로 `lock` 또는 `run` 재실행 시도 | `--run-dir`을 생략해 새 `runId`를 발급받거나 미존재 새 디렉터리 지정 |
| `WORKTREE_FROZEN_TAMPERED_AT_START` | 워크트리의 동결 대상 파일이 `--program-ref` 커밋 시점과 다름 | 기준 커밋으로 복원하거나 변경을 커밋한 뒤 새 커밋 SHA를 `--program-ref`에 지정 |
| `MAIN_CHECKOUT_FORBIDDEN` / `NOT_LINKED_WORKTREE` / `BRANCH_PREFIX_MISMATCH` | 메인 체크아웃, 단일 체크아웃, 또는 `rsi/` 외 브랜치에서 실행 | Step 0의 `orca worktree create ... --branch rsi/<주제>` 링크 자식 워크트리에서 실행 |

---

### Step 2. 2단계 평가기(`subject` + `scorer`) 작성법

전체 동작 예제는 **[`examples/rsi/eval/run-subject.mjs`](../examples/rsi/eval/run-subject.mjs)**와 **[`examples/rsi/eval/score-subject.mjs`](../examples/rsi/eval/score-subject.mjs)**를 참고하세요.

#### Stage 1: `subject` (후보 실행 스크립트)
- **역할**: 현재 작업 디렉터리(`process.cwd()`, 읽기 전용 마운트된 워크트리)의 타깃 코드·설정을 실행하고, 채점에 필요한 예측 결과/출력 데이터를 `stdout`으로 내보냅니다.
- **볼 수 있는 것**: 읽기 전용 워크트리(비참조 동결 파일 제외), `subject.argv`가 참조한 `{EVAL_DIR}` 파일(+ 상대 `import` 폐포), `/tmp` 빈 `tmpfs`, 환경변수 `RSI_SPLIT` (`"train"` | `"holdout"`), `RSI_EVAL_STAGE="subject"`.
- **볼 수 없는 것**: `scorer` 파일(스냅샷·워크트리 사본 모두 차단), Holdout 정답 데이터, `.git`·`gitDir`·`gitCommonDir`·외부 메인 체크아웃, 네트워크(`--unshare-net`), 비밀 fd 3.
- **호스트 캡처 직렬화**: 러너가 `subject` 종료 후 아래 JSON을 `<runDir>/eval-out/capture-<split>-<seq>.json` (`0444`)에 저장하고 `{CAPTURE_FILE}`로 `scorer`에 넘깁니다:
  ```json
  {
    "exitCode": 0,
    "signal": null,
    "timedOut": false,
    "truncated": false,
    "durationMs": 14.25,
    "stdout": "...",
    "stderr": ""
  }
  ```

#### Stage 2: `scorer` (무워크트리 격리 채점 스크립트)
- **역할**: 워크트리가 `--tmpfs`로 완전히 가려진 상태에서 `{CAPTURE_FILE}`(또는 `process.env.RSI_SUBJECT_CAPTURE_FILE`)을 읽고 `{EVAL_DIR}`/`{HOLDOUT_DIR}` 정답과 대조해 **단일 JSON 객체 1개**만 `stdout`으로 출력합니다.
- **환경변수**: `RSI_SPLIT`, `RSI_EVAL_STAGE="scorer"`, `RSI_SAMPLE_INDEX`, `RSI_SUBJECT_CAPTURE_FILE`.
- **표준 출력 JSON 스키마 (`parseStrictEvaluationJson` 엄격 규약)**:
  ```json
  {
    "totalScore": 84.5,
    "deterministicScore": 84.5,
    "hardGatesPassed": true,
    "components": [
      { "id": "case_accuracy", "kind": "deterministic", "normalizedScore": 0.86, "weight": 0.7 },
      { "id": "calibration_quality", "kind": "deterministic", "normalizedScore": 0.81, "weight": 0.3 }
    ],
    "metricVector": {
      "case_accuracy": 0.86,
      "calibration_quality": 0.81
    }
  }
  ```
- **작성 시 4대 주의사항**:
  1. **단일 JSON만 출력**: 앞뒤에 디버그 로그(`console.log("debug")`)를 섞으면 `parseStrictEvaluationJson`이 즉시 실패 처리합니다(마지막 줄 폴백 없음). 진단은 `stderr`로 보내세요.
  2. **`deterministicScore` 명시 필수**: `requireDeterministicGain: true`(기본값)일 때 `deterministicScore`를 생략하면 `totalScore`에서 자동 복제하지 않으므로 기준선 실패(`MISSING_BASELINE_DETERMINISTIC_SCORE`) 또는 후보 기각(`MISSING_DETERMINISTIC_SCORE`)됩니다.
  3. **Node `scorer`에서 조기 `process.exit(0)` 금지**: Node 채점기는 동결 부트스트랩(`__rsi_eval_bootstrap.mjs`)이 `await import(evalScript)`를 완료한 직후 비공개 fd 3에 `nonce` 봉투를 전송합니다. 스크립트 내부에서 `process.exit(0)`을 호출하면 fd 3 전송 전에 종료되어 채점 실패로 처리되므로, `main()`에서 정상 `return`으로 종료하세요.
  4. **지표 집합 불변 (`metricVector`)**: 기준선 Train에서 출력한 `metricVector` 키 집합이 고정(`pinnedMetricIds`)됩니다. 후보가 키를 빼거나 추가하면 `METRIC_SET_CHANGED` Hard Gate 실패 처리됩니다.

---

### Step 3. 변이 어댑터 3종(`patch-json`, `command`, `agent-cli`) 선택 및 설정

| 어댑터 | 워크트리 권한 | 네트워크 | 입력 채널 | 출력 규약 | 추천 용도 |
| --- | :---: | :---: | --- | --- | --- |
| **`patch-json`** | **읽기 전용** (러너가 검증 후 원자 쓰기) | `"none"` 고정 (`--unshare-net`) | `stdin` JSON (허용 파일 원문 + `sha256` 포함) | `stdout` JSON (`{ hypothesis, edits }` 또는 `{ kind: "stop" }`) | 최고 보안 수준, 소규모 설정·파라미터·로컬 모델/스크립트 패치 |
| **`command`** | 쓰기 가능 (워크트리만) | `"none"` 고정 (`--unshare-net`) | `stdin` JSON (이력·약점·지시문) | `stdout` 마지막 `RSI_HYPOTHESIS: ...` 또는 JSON `{ hypothesis }` | 결정론 그리드 서치, 로컬 휴리스틱 탐색 스크립트 |
| **`agent-cli`** | 쓰기 가능 (워크트리만) | `"shared"` 기본 (또는 `"none"`) | `0444` `{PROMPT_FILE}` (`<runDir>/prompts/iter-NNN.md`) | `stdout` 마지막 `RSI_HYPOTHESIS: ...` (중단: `RSI_NO_MORE_HYPOTHESES`) | Antigravity / 외부 에이전트 CLI를 활용한 코드·규칙 자율 생성 |

#### 1) `patch-json` 입출력 프로토콜 (`createPatchJsonAdapter`)
- **`stdin` 입력 JSON** (예: 2회차 진입 시 직전 1회차 이력이 포함된 상태; 1회차는 `history: []`):
  ```json
  {
    "v": 1,
    "iteration": 2,
    "baselineTrainScore": 80.3,
    "lowestComponents": [{ "id": "case_accuracy", "normalizedScore": 0.8, "weight": 0.7 }],
    "history": [{ "iteration": 1, "hypothesis": "...", "changedFiles": ["tuning/weights.json"], "action": "REVERT", "reasonCode": "INSUFFICIENT_IMPROVEMENT", "trainDelta": 0.02 }],
    "instructions": "<program.md 마크다운 지시문>",
    "files": [{ "path": "tuning/weights.json", "sha256": "<64-hex>", "utf8": "<현재 파일 전문>" }]
  }
  ```
  *(허용 범위 내 파일별 `<= 256 KiB` 정규 파일만 `files`에 포함되며, 제안기 `stdin` 페이로드 **전체 합계도 `DEFAULT_MAX_STDIN_BYTES = 256 KiB` 상한** 적용 — 초과 시 `STDIN_TOO_LARGE`)*
- **`stdout` 반환 JSON**:
  ```json
  {
    "kind": "patch",
    "hypothesis": "signalWeight를 0.85로 보정해 분류 정확도 및 보정 품질 개선",
    "edits": [
      { "path": "tuning/weights.json", "beforeSha256": "<64-hex>", "utf8": "<변경 후 파일 전문>" }
    ]
  }
  ```
  *(더 시도할 가설이 없으면 `{ "kind": "stop", "hypothesis": null }` 또는 `{ "hypothesis": null }` 반환; 실행 가능 예제는 [`examples/rsi/propose-weights-patch.mjs`](../examples/rsi/propose-weights-patch.mjs) 참조)*

#### 2) `command` 입출력 프로토콜 (`createCommandAdapter`)
- **`stdin` 입력 JSON**: `{ v: 1, iteration, baselineTrainScore, lowestComponents, history, instructions, allowedPatterns }`.
- **`stdout` 반환**: 워크트리 허용 파일을 수정한 뒤 마지막 줄에 `RSI_HYPOTHESIS: <한 줄 가설 요약>` 출력(또는 JSON `{ "hypothesis": "..." }`). 중단 시 `RSI_NO_MORE_HYPOTHESES` 출력.

#### 3) `agent-cli` 입출력 프로토콜 (`createAgentCliAdapter`)
- **`argvTemplate` 치환 플레이스홀더**: `{PROMPT_FILE}`, `{WORKTREE}`, `{ITERATION}` (및 `{EVAL_DIR}`).
- 러너가 매 회차 `<runDir>/prompts/iter-001.md`(`0444`)에 회차 번호, 기준 Train 점수, 허용 수정 패턴, 하위 약점 지표, 최근 5건 비식별 이력, 프로그램 지시문, 그리고 출력 계약(`RSI_HYPOTHESIS:` / `RSI_NO_MORE_HYPOTHESES`)을 기록해 읽기 전용으로 바인드합니다.

> [!WARNING]
> **`agent-cli` 실사용 전 필수 안전 체크리스트 (5차 적대적 감사 실사용 조건)**:
> 1. **파일 단위 최소 `authRoBinds`**: 인증 파일이 꼭 필요하면 디렉터리 통째 마운트 대신 꼭 필요한 단일 읽기 전용 파일만 `mutation.authRoBinds`에 지정하세요(`/run`, `/var/run`, `/tmp`, `/var/tmp`, `/mnt/data/tmp`, 워크트리, `runDir`, `externalPaths` 중첩은 자동 차단).
> 2. **비밀 미포함 저장소 한정 + Holdout 비커밋**: `network: "shared"` 환경에서는 외부 API 통신이 열리므로, 민감 시크릿·운영 자격증명이 포함되지 않은 저장소에서만 사용하고, **실제 Holdout 정답은 절대 Git 저장소에 커밋하지 마세요**(변이기는 저장소 내부 파일을 읽을 수 있으므로 커밋된 정답은 공개값으로 간주해야 함).
> 3. **추상 UNIX 소켓 및 타 워크트리 설정 점검**: Linux에서 `network: "shared"`는 호스트 네트워크 네임스페이스를 공유하므로 추상 네임스페이스 소켓(Abstract Socket) 리스너가 열려 있지 않은지 확인하고, 변이기 `exposeGitMetadata: true` 시 동일 저장소의 다른 워크트리 `config.worktree`, 서브모듈 `modules/*/config`, `config.bak` 등에 토큰·비밀값이 들어 있지 않은지 사전 정리하세요.
> 4. **최소 `passEnv`**: `FORBIDDEN_MUTATION_ENV_RE`에 걸리지 않는 비민감 설정 키만 최소한으로 허용하세요.

---

### Step 4. `rsi-runner` 5개 명령어 실행 레시피 & 종료 코드 대응 매뉴얼

#### 1) 5대 CLI 서브커맨드 레시피

```bash
# ① lock: 계약 검증 + 신뢰 커밋 blob 0444 스냅샷 + program.lock.json 생성 (등반 미실행)
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs lock \
  --worktree /home/gon/orca/workspaces/my-project/rsi-tune-weights \
  --program-ref HEAD:examples/rsi/program.example.md \
  --compact

# ② run (--dry-run 선행 권장): bwrap 커널 샌드박스 강제 무인 등반 실행
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs run \
  --worktree /home/gon/orca/workspaces/my-project/rsi-tune-weights \
  --program-ref HEAD:examples/rsi/program.example.md \
  --holdout-dir ~/.local/state/gon-orca-bots/sealed/my-project-holdout \
  --max-iterations 5 \
  --dry-run --compact

# 실제 등반 실행 (--dry-run 제거, 새 runId 자동 발급)
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs run \
  --worktree /home/gon/orca/workspaces/my-project/rsi-tune-weights \
  --program-ref HEAD:examples/rsi/program.example.md \
  --holdout-dir ~/.local/state/gon-orca-bots/sealed/my-project-holdout \
  --compact

# ③ verify: 사후 잠금 해시 · 스냅샷(0444/0555) · 워크트리 blob · 원장 v2 전이 · 패치 SHA-256 검증
#    (lock 직후 원장이 아직 없는 디렉터리 검증 시에만 --allow-missing-ledger 추가)
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs verify \
  --run-dir ~/.local/state/gon-orca-bots/rsi/<runId> \
  --worktree /home/gon/orca/workspaces/my-project/rsi-tune-weights \
  --compact

# ④ recover: 강제 종료·정전으로 중단된 런의 PREPARE WAL과 현재 HEAD 대조 (읽기 전용 판별)
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs recover \
  --run-dir ~/.local/state/gon-orca-bots/rsi/<runId> \
  --worktree /home/gon/orca/workspaces/my-project/rsi-tune-weights \
  --compact

# ⑤ digest: 원장 v2로부터 인간 보고용 STE-KO 3줄 성적표 생성
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs digest \
  --run-dir ~/.local/state/gon-orca-bots/rsi/<runId> \
  --label "my-project 랭킹 가중치 등반"
```

- **보조 옵션 참고**: `run`은 `--run-id <id>`, `--state-dir <abs>`(기본 `~/.local/state/gon-orca-bots/rsi`), `--run-dir <abs>`, `--holdout-dir <abs>`, `--max-iterations <N>`(계약 `budget.maxIterations` 이하로만 단축), `--dry-run`, `--allow-unsandboxed`(무인 운영 비권장 — CI 등 `bwrap` 미설치 환경 전용), `--compact`를 지원합니다.
- **런 산출물 디렉터리 구조 (`~/.local/state/gon-orca-bots/rsi/<runId>/`)**:
  - `program.md` (`0444`), `program.lock.json` (`0444`), `eval/` (동결 평가기 + `__rsi_eval_bootstrap.mjs`, `0444`/`0555`), `holdout-snap/` (외부 Holdout 스냅샷 물리 분리, `0444`), `eval-out/` (`subject` 캡처 JSON), `patches/` (`<nodeId>.patch`, `0444`), `prompts/` (`agent-cli` 회차 프롬프트), `ledger.jsonl` (`rsi-ledger/2` WAL + 계통 원장).
- **워크트리 동시 실행 배타 잠금**: `stateDir`과 무관하게 `/tmp/orca-lock-rsi-<sha256(realpath(worktree))[:16]>.lock` 고정 경로에 커널 `flock(LOCK_EX | LOCK_NB)`을 획득해 동일 워크트리 중복 실행을 차단합니다(`WORKTREE_ALREADY_LOCKED`).

#### 2) `rsi-runner run` 출력 JSON 예시

```json
{
  "ok": true,
  "exitCode": 0,
  "runId": "rsi-20261201T1000-a1b2c3",
  "lineageId": "lin-4f8e1a2b3c4d",
  "project": "krdn/my-project",
  "worktree": "/home/gon/orca/workspaces/my-project/rsi-tune-weights",
  "branch": "rsi/tune-weights",
  "trustedBaseSha": "36d4a989838adc865e83800885694dad0e34eca3",
  "startSha": "36d4a989838adc865e83800885694dad0e34eca3",
  "finalHeadSha": "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b",
  "stopReason": "STOPPED_PATIENCE_EXHAUSTED",
  "keptCount": 2,
  "revertedCount": 3,
  "errorCount": 0,
  "initialScore": 70,
  "finalScore": 85.5,
  "totalImprovement": 15.5,
  "branchSuggestions": [
    {
      "nodeId": "node-1234567890abcdef",
      "parentNodeId": "node-fedcba0987654321",
      "parentSha": "9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b",
      "patchPath": "patches/node-1234567890abcdef.patch",
      "patchSha256": "...",
      "steppingStoneReason": "PATIENCE_PIVOT",
      "trainDelta": 0.08
    }
  ],
  "runDir": "/home/gon/.local/state/gon-orca-bots/rsi/rsi-20261201T1000-a1b2c3",
  "ledgerPath": "/home/gon/.local/state/gon-orca-bots/rsi/rsi-20261201T1000-a1b2c3/ledger.jsonl"
}
```

#### 3) 종료 코드(`0` ~ `4`) 완전 대응 매뉴얼

| 종료 코드 | 의미 | 대표 `code` / `stopReason` | 운영자·봇 대응 절차 |
| :---: | --- | --- | --- |
| **`0`** | 정상 종료 (개선 0건 포함) | `MAX_ITERATIONS_REACHED`, `STOPPED_PATIENCE_EXHAUSTED`, `WALL_TIME_BUDGET_EXHAUSTED`, `NO_MORE_HYPOTHESES`, `dry_run_ok` | `verify`로 무결성 확인 후 `totalImprovement > 0`이면 `digest` 3줄 요약과 함께 Draft PR 제안 |
| **`1`** | 전 회차 예외 또는 미처리 런타임 오류 | `STOPPED_ERROR_BUDGET`, 전 회차 `ITERATION_EXCEPTION`, `UNHANDLED_RUNNER_ERROR` | 변이 어댑터 타임아웃·JSON 출력 오류·명령 실패 원인을 `ledger.jsonl` `details`에서 확인 후 수정 |
| **`2`** | 계약·격리 전제·잠금·검증 실패 | `SINGLE_COMMAND_EVAL_FORBIDDEN`, `UNFROZEN_WORKTREE_EVALUATOR`, `MAIN_CHECKOUT_FORBIDDEN`, `NOT_LINKED_WORKTREE`, `WORKTREE_ALREADY_LOCKED`, `RUN_DIR_ALREADY_EXISTS`, `CLEAN_START_REQUIRED`, `MISSING_BASELINE_DETERMINISTIC_SCORE`, `verify` 실패 | Step 1 계약 오류 표를 참조해 `program.md`·워크트리·기준선 평가기를 수정한 뒤 새 `runId`로 재실행 |
| **`3`** | **치명적 보안 가드 위반으로 비복구 격리 중단** | `GIT_CONTROL_TAMPERED`, `SENTINEL_TAMPERED`, `EVALUATOR_RUNTIME_TAMPERED`, `IGNORED_TREE_CORRUPTED`, `WORKSPACE_RECOVERY_FAILED`, `LINGERING_MUTATION_PROCESS` | **절대 자동 재실행·자동 `reset` 금지!** 소유자에게 즉시 에스컬레이션하고 워크트리·`.git` 제어 파일·ignored 파일 상태를 포렌식 점검 |
| **`4`** | 샌드박스 미가용 또는 복구 격리 보류 | `SANDBOX_UNAVAILABLE` (`run`), `quarantined` (`recover`), `LEDGER_MISSING`, `WORKTREE_MISSING` | `run`: `bwrap` 설치·AppArmor 점검 (`--allow-unsandboxed`는 테스트 환경 전용)<br>`recover`: 원장 손상/외부 HEAD 이동 원인 수동 대조 |

#### 4) 중단된 실행 복구(`recover`) 상태별 조치
`rsi-runner recover`는 워크트리를 **임의로 수정하지 않는 읽기 전용 진단기**입니다.

| `recover` 반환 `status` | 종료 코드 | 의미 및 다음 조치 |
| --- | :---: | --- |
| `clean_finished` | `0` | 정상 완료(`run_end`)이며 `HEAD === finalHeadSha`. 추가 복구 불필요. |
| `committed_before_final_log` | `0` | `PREPARE` 후 CAS 브랜치 승격까지 완료된 직후 중단. `confirmedSha === expectedCommit`가 유효 채택본임. |
| `aborted_before_ref_update` | `0` | `PREPARE` 기록 후 브랜치 이동 전 중단. `confirmedSha === parentSha` 유지됨(미커밋 잔여 변경만 확인 후 새 워크트리로 계속). |
| `recovered_parent` | `0` | 진행 중 중단되었으나 `HEAD === lastConfirmedSha`. |
| `quarantined` | `4` | 손상된 원장 행, `run_start` 누락, `PREPARE` 없는 `KEEP`, `runId` 불일치, 또는 예상 외 외부 `HEAD` 이동 감지. **자동 복구 금지 — 수동 감사 필수.** |

---

### Step 5. `rsi-reflect` 2개 명령어를 활용한 주간 반성 진화 및 문서 압축 점검

[`src/rsi-reflect.mjs`](../src/rsi-reflect.mjs)는 LLM **0-토큰 · 네트워크 0회 · 시계/난수 비의존**으로 동작합니다. 동일한 오프라인 입력과 동일한 `--as-of`(명시적 타임존 `Z` 또는 `±HH:MM` 필수 — 누락 시 CLI는 `code: "REFLECT_ERROR"`, 종료 코드 `1`을 반환하며 내부 `rankClusters` 예외 코드 원인은 `AS_OF_TIMEZONE_REQUIRED`)를 넣으면 입력 행 순서가 뒤섞여도 바이트 단위로 100% 동일한 결과를 출력합니다.

#### 1) 주간 실패 부검 및 격리 Holdout 후보 대기열 추출 (`summarize`)

```bash
# 0) 최초 1회: 소유자 전용 외부 분할 솔트(split.salt) 생성 (에이전트 비가시 경로에 보관)
mkdir -p -m 700 ~/.local/state/gon-orca-bots/sealed
node -e 'console.log(require("node:crypto").randomBytes(16).toString("hex"))' \
  > ~/.local/state/gon-orca-bots/sealed/split.salt
chmod 400 ~/.local/state/gon-orca-bots/sealed/split.salt

# 1) 다중 원장·스냅샷 0-토큰 군집화 및 격리 Holdout 후보 대기열 출력
node ~/.local/opt/gon-orca-bots/rsi-reflect.mjs summarize \
  --as-of 2026-12-01T09:00:00+09:00 \
  --project krdn/gon-orca-bots \
  --decisions-dir ~/.orca/bots/decision-arbiter/memory/decisions \
  --taste-ledger ~/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl \
  --rsi-dir ~/.local/state/gon-orca-bots/rsi \
  --gh-snapshot /tmp/gh-weekly-snapshot.json \
  --split-salt-file ~/.local/state/gon-orca-bots/sealed/split.salt \
  --out-holdout-queue ~/.local/state/gon-orca-bots/reflect/holdout-candidates.jsonl \
  --min-support 3 \
  --min-distinct-refs 2 \
  --compact
```

- **정규화 4대 출처**:
  1. `decisions-dir`: `stage3.verdict` 거부(`REJECT`/`NEEDS_CHANGES`/`REQUEST_CHANGES`/`BLOCK`) 또는 `ownerMatchedRecommendation === false` (PR 식별 5변종 `prNumber`/`prs[]`/`prNumbers[]`/`prRef`/`pr<N>HeadSha` 자동 흡수).
  2. `taste-ledger`: `aligned === false`인 소유자 취향 불일치 사건.
  3. `rsi-dir`: `action === "REVERT" | "ERROR"` (보안 가드 위반 9종 `SECURITY_GUARD_REASON_CODES`는 일반 클러스터와 절대 섞지 않고 `securityClusters`로 강제 분리!).
  4. `gh-snapshot`: `CHANGES_REQUESTED` 리뷰 및 `FAILURE`/`TIMED_OUT`/`ACTION_REQUIRED` CI 체크(`cancelled`/`skipped`/`neutral` 제외).
- **격리 Holdout 승격 워크플로우 (자기 채점 방지)**:
  1. `deriveHoldoutCandidates`가 재현 가능한 참조(`pr:`, `run:`, `case:`, `sha:`)가 있는 상위 클러스터만 추려 `splitSalt` 해시 분할(`bucket 0~6` = `train_candidate` 70%, `bucket 7~9` = `holdout_candidate` 30%)합니다.
  2. 후보들은 오직 격리 대기열(`holdout-candidates.jsonl`, `status: "quarantined_pending_owner_approval"`, `autoSealedPromotionForbidden: true`)에만 기록됩니다.
  3. **소유자가 대기열을 검수·승인**한 뒤에만 비공개 봉인 Holdout 디렉터리(`~/.local/state/gon-orca-bots/sealed/...`)로 수동 반영합니다.

#### 2) 프롬프트·스킬·문서 압축 게이트 사전 검증 (`check-budget`)

`SKILL.md`나 `MEMORY.md`를 수정하는 모든 하네스 개선 패치는 커밋·PR 전에 `check-budget`을 통과해야 합니다(종료 코드: `0` 통과, `1` 게이트 차단, `2` 인자 오류).

```bash
# 1) 비교 기준 원본을 임시 파일로 추출한 뒤 변경본과 대조 (순증 없을 때는 --score-gain 생략 가능)
git show master:templates/gon-orca-bots.SKILL.md > /tmp/before-skill.md
node ~/.local/opt/gon-orca-bots/rsi-reflect.mjs check-budget \
  --path templates/gon-orca-bots.SKILL.md \
  --before-file /tmp/before-skill.md \
  --after-file templates/gon-orca-bots.SKILL.md \
  --score-gain 2.0 \
  --compact
rm -f /tmp/before-skill.md
```

| 대상 파일 유형 | `maxBytes` (UTF-8) | `maxLines` | `maxNetBytes` | `maxNetLines` | 공통 불변 규칙 (`common`) |
| --- | ---: | ---: | ---: | ---: | --- |
| **`SOUL.md` / `*.SOUL.md`** | **영구 제외** | **영구 제외** | **영구 제외** | **영구 제외** | 경로 우회(`SOUL.md/`, `../`) 포함 즉시 **`SOUL_MD_HARD_GATE`** 차단 |
| **`SKILL.md` / `*.SKILL.md`** | `12288` B | `250` 줄 | `1024` B | `25` 줄 | • **80% 포화 규칙**: `bytesBefore >= 0.8 * maxBytes`이면 `netBytes <= 0` 강제(`SATURATION_1_IN_1_OUT_REQUIRED`) |
| **`MEMORY.md` / `*.MEMORY.md`** | `3000` B | `40` 줄 | `300` B | `3` 줄 | • **5-gram 중복 차단**: 신규 줄 5-어절 셔글 중복률 `> 0.5` 시 `REDUNDANT_RULE` |
| **기타 `*.md`** | `16384` B | `400` 줄 | `2048` B | `40` 줄 | • **효율 규칙**: `netBytes > 0`이면 양수 `scoreGain` 필수(`NET_GROWTH_WITHOUT_SCORE_GAIN`) 및 `scoreGain / (netBytes/1024) >= 1.0` (`LOW_EFFICIENCY_GAIN_PER_KB`); `netBytes <= 0`에서 `scoreGain < 0` 시 `SCORE_REGRESSION` |

---

### Step 6. Orca 채팅 실전 운영 가이드 (소유자 프롬프트 예시 4종)

소유자는 복잡한 CLI 플래그를 매번 직접 칠 필요 없이, `bot:dev-orchestrator` 또는 `bot:orca-optimizer` 채팅에 아래 자연어 프롬프트를 그대로 붙여 넣어 실행할 수 있습니다.

1. **격리 자식 워크트리 RSI 등반 실행 요청 (`bot:orca-optimizer` 또는 `bot:dev-orchestrator`)**
   > `my-project` 저장소에서 `rsi/tune-ranking` 격리 자식 워크트리를 새로 만들고, `HEAD:programs/ranking.md` 계약과 외부 Holdout(`~/.local/state/gon-orca-bots/sealed/my-project-holdout`)으로 `rsi-runner` `--dry-run` 점검 후 최대 5회 등반해 줘. `verify` 통과 및 실제 점수 개선이 입증된 경우에만 Draft PR을 열고, 아니면 `digest` 3줄 요약만 보고해 줘.

2. **주간 실패 부검 및 격리 Holdout 후보 추출 요청 (`bot:orca-optimizer`)**
   > 오늘 KST 시각(`--as-of`) 기준으로 `krdn/gon-orca-bots`의 의사결정 원장, Taste 원장, 최근 RSI 원장을 `rsi-reflect summarize`로 0-토큰 집계해 줘. 반복 실패 상위 클러스터 5개와 보안 클러스터 경보 유무를 요약하고, `holdout-candidates.jsonl`에 새로 쌓인 승인 대기 후보 목록만 보여줘(봉인 Holdout 자동 반영은 하지 마).

3. **스킬·하네스 문서 개선 전 RRSI 압축 게이트 검증 요청 (`bot:orca-optimizer`)**
   > 이번 주 실패 클러스터를 바탕으로 `templates/pr-review-checklist.SKILL.md` 개선 초안을 작성하되, 커밋 전에 반드시 `rsi-reflect check-budget`으로 `maxBytes/maxLines`, 80% 포화 시 1-in-1-out, 5-gram 중복률 통과 여부를 확인해 줘. `SOUL.md`는 건드리지 마.

4. **Stepping Stone 기반 2차 계통 분기 실험 요청 (`bot:dev-orchestrator` → `bot:orca-optimizer`)**
   > 지난 런(`rsi-20261201T1000-a1b2c3`)의 `run_end.branchSuggestions` 중 최상위 `PARETO_NONDOMINATED` 후보의 `patches/<nodeId>.patch`를 새 격리 자식 워크트리(`rsi/branch-pareto-1`)에 적용하고, `lineage.parentNodeId`를 연결해 후속 3회 등반을 실행한 뒤 결과를 비교 보고해 줘.

---

## Part 4. 운영 안전 수칙 & FAQ (Hard Gates 요약)

### 4.1 4대 권한 분리 Hard Gate (절대 혼동 금지)

| 승인 단계 | 실행 명령 / 행위 | 독립 승인 필요 이유 |
| --- | --- | --- |
| **1. PR 병합 승인** | GitHub PR Merge | 원격 `master`/`main` 브랜치에 코드·문서를 반영함. **병합 승인만으로 로컬 런타임이나 봇이 바뀌지 않음.** |
| **2. 로컬 런타임 재배포** | `npm run install:system` | `~/.local/opt/gon-orca-bots/*.mjs` 및 전역 `SKILL.md`를 실제 운영 봇이 읽는 경로에 덮어씀. 소유자 명시 승인 후 수동 실행. |
| **3. 봇 영혼(`SOUL.md`) 반영** | `npm run install:souls` | 실제 봇 홈의 `SOUL.md`를 표준 템플릿으로 덮어씀(`evaluateCompressionGate`·RSI 모두 `SOUL.md` 자율 수정 영구 금지). |
| **4. 무인 RSI 실행 / Holdout 승격** | `rsi-runner run` 스케줄화 / 봉인 Holdout 갱신 | `agent-cli` 네트워크 공유 위험 및 자기 채점 방지 원칙상 소유자 사전 검수 필수. |

### 4.2 도메인 보호 경계 및 아키텍처 불변식

- **`krdn/gon-stock03` 금융 도메인 실거래 보호 경계**:
  - `bot:orca-optimizer`는 `krdn/gon-stock03`에 대해 **읽기 전용 토큰·위생 감사**만 수행하며, 금융 전략 코드·파라미터 RSI 등반 권한은 기존대로 `bot:gon-stock03-orchestrator`와 `bot:gon-stock03-analyst`에 귀속됩니다.
  - 민감 환경변수(`KIS_*`, `DATABASE_URL`, `INFISICAL_*`, `*_TOKEN` 등) 차단은 [`src/rsi-exec.mjs`](../src/rsi-exec.mjs)의 환경변수 정화(`buildMutationEnv` · `buildSafeExecEnv` · `FORBIDDEN_MUTATION_ENV_RE`)가 모든 프로젝트에 자동 강제합니다.
  - 반면 금융 전용 금지 파일 경로(`server/kis.ts`, `paper.ts`, `store.ts`, `realtime.ts`, `http.ts`, `shared/morning.ts`, `server/morning-replay.ts` 등)는 `rsi-runner`가 [`profiles/gon-stock03-rsi.json`](../profiles/gon-stock03-rsi.json)을 자동 병합하지 않으므로, 해당 프로젝트의 `program.md` 내 **`scope.extraForbiddenPatterns`에 반드시 명시**해 강제해야 합니다.
- **`ARBITER_RUNTIME_MODULES` (8종) 단독 복사 불변식**:
  - [`scripts/install.mjs`](../scripts/install.mjs)는 `~/.local/opt/decision-arbiter/`에 코어 8종(`decision-gate.mjs`, `arbiter-eval.mjs`, `taste-ledger.mjs`, `eval-harness.mjs`, `universal-eval.mjs`, `project-registry.mjs`, `rsi-climber.mjs`, `token-audit.mjs`)만 복사합니다.
  - 따라서 [`src/rsi-climber.mjs`](../src/rsi-climber.mjs)는 기존 `./eval-harness.mjs` 외에 **신규 상대 `import`(`rsi-guard.mjs` 등)를 절대 추가하지 않으며**, 런타임 확장은 `runHillClimbLoop`의 의존성 주입(`guard`, `onRecord`, `redactHistory`, `sanitizeHypothesis`)으로만 결합합니다. 이 불변식은 [`tests/install-bootstrap.test.mjs`](../tests/install-bootstrap.test.mjs)의 `computeImportClosure` 테스트로 영구 강제됩니다.

### 4.3 자주 묻는 질문 (FAQ)

| 질문 | 답변 |
| --- | --- |
| **Q1. `rsi-runner run`이 종료 코드 `4` (`SANDBOX_UNAVAILABLE`)로 멈춥니다.** | Linux `bubblewrap`(`bwrap`)이 설치되지 않았거나 커널 user namespace가 차단된 상태입니다. `node src/rsi-exec.mjs --detect-sandbox`로 원인을 확인하세요. `--allow-unsandboxed`는 신뢰된 로컬 개발/CI 테스트에서만 제한적으로 사용하고, 무인 운영에서는 반드시 `bwrap`을 활성화하세요. |
| **Q2. `rsi-runner`가 개선에 성공하면 자동으로 `git push`하거나 PR을 여나요?** | **아니요.** 러너는 오직 로컬 링크 자식 워크트리에 CAS 커밋과 원장(`ledger.jsonl`)만 기록합니다. 푸시와 초안(Draft) PR 생성은 `orca-optimizer` 봇이 사후 `verify` 통과 확인 후 별도 단계로 수행합니다. |
| **Q3. `program.md`에서 `evaluation.train.argv` 단일 명령을 왜 못 쓰나요?** | 후보 코드와 채점기가 같은 프로세스를 공유하면 `/proc/self/environ` nonce 탈취, 프로토타입 오염, `os._exit(0)` 조기 종료로 `100점`을 위조할 수 있음이 3차 적대적 감사에서 실증됐습니다. 반드시 `subject`(무Git·무Holdout)와 `scorer`(무워크트리·fd 3 nonce) 2단계로 분리해야 합니다. |
| **Q4. `noiseRuns`를 3 이상으로 주면 점수가 어떻게 계산되나요?** | Train `subject`→`scorer` 2단계 평가를 `noiseRuns`회 반복하고, **모든 샘플이 `valid && hardGatesPassed`와 고정된 `metricVector` 키 집합을 만족할 때만** `totalScore`와 `deterministicScore`의 중앙값(`median`)을 채택합니다. 단 1회라도 실패하거나 키가 달라지면 즉시 기각됩니다. |
| **Q5. `rsi-reflect summarize`가 타임존 누락 오류(`REFLECT_ERROR`, 종료 코드 `1`)를 냅니다.** | 내부 `rankClusters`가 `TZ` 환경변수 의존 비결정론을 막기 위해 `AS_OF_TIMEZONE_REQUIRED` 예외를 던지며, CLI는 이를 `code: "REFLECT_ERROR"`(종료 코드 `1`)로 출력합니다. `--as-of`에 명시적 오프셋(`+09:00` 또는 `Z`, 예: `2026-12-01T09:00:00+09:00`)을 붙이세요. |
| **Q6. `evaluateCompressionGate`가 `SKILL.md` 패치를 `SATURATION_1_IN_1_OUT_REQUIRED`로 막았습니다.** | 현재 파일이 `12288` 바이트의 80%(`9830.4`B) 이상 포화 상태여서 순증(`netBytes > 0`)이 차단된 것입니다. 새 규칙을 추가하려면 동등 이상의 중복·노후 문구를 먼저 압축/삭제해 `netBytes <= 0`을 맞추세요. |
