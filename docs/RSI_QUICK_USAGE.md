# RSI 실전 빠른 사용 가이드 (`RSI_QUICK_USAGE.md`)

> **`krdn/gon-orca-bots`에 구현된 재귀적 자기 개선(RSI)을 일상에서 바로 복사·붙여넣기해 쓰는 실전 빠른 참조서입니다.**
> 보안 위협 모델·`rsi-program/1` 전체 스키마·종료 코드 상세 매뉴얼은 **[`docs/RSI_GUIDE_AND_PLAYBOOK.md`](./RSI_GUIDE_AND_PLAYBOOK.md)**를 참고하세요.

- **바로가기**: [프로젝트 개요 (`README.md`)](../README.md) · [RSI 종합 가이드 (`RSI_GUIDE_AND_PLAYBOOK.md`)](./RSI_GUIDE_AND_PLAYBOOK.md) · [설치·자동화 등록 가이드 (`INSTALLATION_GUIDE.md`)](./INSTALLATION_GUIDE.md) · [5분 스타터 예제 (`examples/rsi/`)](../examples/rsi/README.md) · [PR #5 실전 등반 계약 (`pilot-web-profile`)](../examples/rsi/pilot-web-profile/program.md)

---

## 1. 가장 쉬운 방법 — Orca 채팅에 자연어로 지시하기 (일상 권장)

평소에는 복잡한 CLI 플래그를 직접 입력할 필요 없이 **`bot:dev-orchestrator` 채팅에 `대상 저장소 + 개선 대상 + 정량 기준` 한 문장만 지시**하면 됩니다.

### 바로 복붙하는 프롬프트 템플릿 3종

1. **`krdn/orca-chat-tts` — 발음·숫자 낭독 규칙 개선**
   > `krdn/orca-chat-tts` 저장소에서 발음·숫자 낭독 치환 규칙을 RSI로 개선해 줘. 오프라인 발음 케이스 Train과 외부 봉인 Holdout 기준으로 정확도를 높이고 기존 회귀는 0건으로 유지한 뒤, `verify` 통과 시 Draft PR만 열어 줘.

2. **`krdn/gon-stock03` — 오프라인 리플레이 필터 임계값 개선 (운영·실거래 무접촉)**
   > `krdn/gon-stock03` 저장소에서 오프라인 `morning-replay` 데이터 기준으로 샤프 지수 개선과 최대 낙폭(MDD) 축소 목표의 필터 임계값을 RSI로 최적화해 줘. **KIS 실거래·`4303`/`4304` 운영 반영·운영 DB·SQLite 원장 파일은 절대 건드리지 말고**, 격리 워크트리에서 오프라인 검증과 `verify`를 통과한 경우에만 Draft PR을 열어 줘.

3. **`krdn/gon-orca-bots` — 라우팅 프로파일 정밀화**
   > `krdn/gon-orca-bots` 저장소에서 `profiles/standard-web-docker.json`의 `pathRules` 라우팅 정확도를 `triage-router` 시맨틱과 외부 봉인 Holdout 기준으로 RSI 등반해 줘. `antiBloat` 한도와 기존 회귀 0건을 지킨 결과만 `verify` 통과 후 Draft PR로 올려 줘.

### 지시 후 내부에서 자동 수행되는 4단계 흐름

```text
[1. 봉인 Holdout 분리] ──▶ [2. bwrap 커널 격리 무인 등반] ──▶ [3. 이종 가문 교차 감사] ──▶ [4. Needs you 승인]
```

1. **봉인 Holdout 분리**: 정답 평가셋은 Git 저장소와 워크트리 바깥의 `~/.local/state/gon-orca-bots/sealed/`에 물리 격리해 변이 에이전트와 `subject` 단계에서 절대 열람할 수 없게 차단합니다.
2. **`orca-optimizer` `bwrap` 커널 격리 무인 등반 (`KEEP` / `REVERT`)**: 링크 자식 워크트리(`rsi/*` 브랜치)와 Linux `bubblewrap`(`bwrap`) 안에서 1회 1가설로 변이를 적용합니다. `Train` 개선(`>= budget.minImprovement`), 결정론 점수 순증(`evaluation.requireDeterministicGain: true` 기본값 · 계약에서 `false` 해제 가능), 그리고 계약 내 `evaluation.holdout` 구성 시 회차·누적 하락폭이 `budget.holdoutTolerance`(기본값 `0`)·`budget.cumulativeHoldoutTolerance`(생략 시 `budget.holdoutTolerance` 상속 — 둘 다 생략 시 모두 `0`으로 비회귀 강제, 회차 허용치만 양수로 지정하면 누적 허용치도 해당 값을 따름) 이내인 조건을 모두 충족한 변경만 전용 임시 인덱스 기반 단일 CAS 커밋으로 `KEEP`하고, 하나라도 미달하면 즉시 `safeSha`로 `REVERT`합니다. *(금융 도메인 `krdn/gon-stock03`은 프로파일 구성에 따라 통합 `dev-*` 군단이 직접 전담하거나 전용 `gon-stock03-*` 프로파일([`profiles/gon-stock03.json`](../profiles/gon-stock03.json))로 매핑할 수 있으며, 어느 구성이든 단일 KIS 잠금(`/tmp/gon-stock03-kis.lock`)과 실거래·`4303`/`4304`·SQLite 원장 Hard Gate를 동일하게 강제합니다.)*
3. **이종 가문 적대적 교차 감사 (`Codex Astra 6.2` · `Claude Opus 5.5`)**: 사후 `rsi-runner verify` 통과 결과를 초안(Draft) PR로 올린 뒤, 작성 가문과 다른 모델 가문(`Codex Astra 6.2` · `Claude Opus 5.5` 등)이 보상 해킹·경계 반례·회귀 여부를 블라인드로 교차 감사합니다.
4. **최종 병합 직전에만 `Needs you` 승인 확인**: `rsi-runner` 내부는 원격 푸시·`master`/`main` 병합이 영구 차단되어 있으며, 모든 검증과 교차 감사가 끝난 뒤 병합 직전에만 소유자에게 `Needs you` 승인을 요청합니다.

---

## 2. 새 프로젝트에 직접 붙일 때 필요한 3가지 준비물

신규 저장소에 RSI를 직접 붙일 때는 아래 두 예제를 그대로 복사해 타깃 파일과 평가 기준만 바꾸면 가장 빠릅니다.

- **5분 스타터 예제 세트**: [`examples/rsi/README.md`](../examples/rsi/README.md) (`program.example.md` · `propose-weights-patch.mjs` · `eval/run-subject.mjs` · `eval/score-subject.mjs`)
- **실전 등반 완료 예제**: [`examples/rsi/pilot-web-profile/program.md`](../examples/rsi/pilot-web-profile/program.md) (`propose-profile-mutation.mjs` · `eval/run-subject.mjs` · `eval/score-routing.mjs` · `train-cases.json`)

### ① 계약서 (`program.md` · `schemaVersion: "rsi-program/1"`)

신뢰 기준 커밋의 Git blob에서 직접 읽어 3면 잠금(`program.lock.json`)합니다. 파일은 `64 KiB` 이하, **YAML frontmatter(`---`) 금지**, 정확히 **단일 ```` ```json ```` 코드펜스 1개**만 포함해야 하며, 스키마 외 미지 키(`UNKNOWN_CONTRACT_KEY`)는 즉시 차단됩니다.

| 핵심 섹션 | 실제 스키마 필드 (`src/rsi-program.mjs`) | 역할 및 불변 제약 |
| --- | --- | --- |
| **가변 허용 범위** | `scope.allowedPatterns` | 수정 허용 경로 정규식 배열(**`^` 시작 앵커 필수**, `^.*`·`^.+` 전면 금지) |
| **금지·동결 경계** | `scope.extraForbiddenPatterns`, `frozen.repoPaths`, `frozen.externalPaths` | `RSI_HARD_FORBIDDEN` + 추가 금지 패턴 + 신뢰 커밋 Git blob 동결(`0444`/`0555`) 및 외부 Holdout 경로 지정 |
| **비대화 억제** | `antiBloat.maxNetAddedLines`, `antiBloat.maxNetAddedBytes` | 단일 iteration 순증 줄·바이트 상한(초과 시 `ANTI_BLOAT_EXCEEDED`, 미적용 시 키 자체를 생략) |
| **실행·회귀 예산** | `budget.{maxIterations, maxWallTimeMs, maxConsecutiveReverts, maxConsecutiveErrors, maxHoldoutQueries, minImprovement, holdoutTolerance, cumulativeHoldoutTolerance}` | 반복·시간·연속 기각/오류 서킷 브레이커, 최소 Train 상승폭(`minImprovement`), 단일·누적 Holdout 하락 허용폭(`holdoutTolerance` 기본값 `0`, `cumulativeHoldoutTolerance` 생략 시 `holdoutTolerance` 상속 — 둘 다 생략 시 비회귀 강제, 회차 허용치만 양수 지정 시 누적 허용치도 해당 값을 따름) |
| **변이·평가 명세** | `mutation.{adapter, argv\|argvTemplate, timeoutMs, network, passEnv}`, `evaluation.{train, holdout, metricIds, requireDeterministicGain, noiseRuns}` | `patch-json` / `command` / `agent-cli` 선택, 2단계 분리 평가(`subject` + `scorer`) 강제, `requireDeterministicGain: true`(기본값 · 계약에서 `false` 해제 가능) |

### ② 2단계 분리 평가기 (`subject` + `scorer`)

보상 해킹(후보 코드가 채점기 메모리·환경변수·정답 파일을 조작해 `100점`을 위조하는 공격)을 물리적으로 차단하기 위해 단일 `argv` 평가 모드는 `SINGLE_COMMAND_EVAL_FORBIDDEN`(종료 코드 `2`)으로 영구 금지됩니다.

- **Stage 1 — `subject`** (예: [`examples/rsi/eval/run-subject.mjs`](../examples/rsi/eval/run-subject.mjs), [`examples/rsi/pilot-web-profile/eval/run-subject.mjs`](../examples/rsi/pilot-web-profile/eval/run-subject.mjs))
  - 읽기 전용 워크트리·무네트워크(`--unshare-net`)·`.git` 비가시·Holdout 및 `scorer` 비가시 상태에서 후보 타깃만 실행해 예측 결과를 `stdout`으로 출력합니다.
  - 러너가 이를 호스트 `0444` 읽기 전용 `{CAPTURE_FILE}` JSON으로 직렬화합니다.
- **Stage 2 — `scorer`** (예: [`examples/rsi/eval/score-subject.mjs`](../examples/rsi/eval/score-subject.mjs), [`examples/rsi/pilot-web-profile/eval/score-routing.mjs`](../examples/rsi/pilot-web-profile/eval/score-routing.mjs))
  - 워크트리가 `--tmpfs`로 완전히 가려진(`maskWorktree: true`) 상태에서 `{CAPTURE_FILE}`과 정답셋(`{EVAL_DIR}` 또는 `{HOLDOUT_DIR}`)만 대조합니다.
  - 동결 부트스트랩(`__rsi_eval_bootstrap.mjs`)이 비공개 **fd 3 + 256-bit `nonce` 봉투**로 결과를 회수하므로, Node `scorer`는 **단일 JSON 객체 1개**(`totalScore`, `deterministicScore`, `hardGatesPassed`, `components`, `metricVector`)만 출력하고 `process.exit(0)` 없이 정상 반환해야 합니다.

### ③ 변이 제안기 (`proposer`)

예제 파일: [`examples/rsi/propose-weights-patch.mjs`](../examples/rsi/propose-weights-patch.mjs), [`examples/rsi/pilot-web-profile/propose-profile-mutation.mjs`](../examples/rsi/pilot-web-profile/propose-profile-mutation.mjs)

- **`patch-json` 어댑터 (권장 · 최고 보안)**: 워크트리 읽기 전용·무네트워크(`network: "none"`)에서 `stdin` JSON(현재 허용 파일 원문 + `sha256` + 최약점 지표 + 비식별 6필드 이력)을 받아 아래 JSON 규약을 `stdout`으로 반환합니다. 러너(`src/rsi-exec.mjs`)는 `beforeSha256`·범위를 검증한 뒤 워크트리에 파일별 순차 기록(`writeFileSync`)하며(비정상 중단 시 `recover` 진단 또는 `safeSha` 리셋으로 복구), 평가와 잠금 재검증을 모두 통과한 승격 단계에서 **전용 임시 인덱스(`GIT_INDEX_FILE`) 단일 CAS 커밋**으로 확정합니다.
  - 패치 제안 시: `{ "kind": "patch", "hypothesis": "<한 줄 가설>", "edits": [{ "path": "<상대경로>", "beforeSha256": "<64-hex>", "utf8": "<변경 후 파일 전문>" }] }`
  - 종료 시: `{ "kind": "stop", "hypothesis": null }`
- **`command` / `agent-cli` 어댑터**: 워크트리 허용 파일을 직접 수정한 뒤 `stdout` 마지막 줄에 `RSI_HYPOTHESIS: <한 줄 가설>`을 출력하고, 더 시도할 가설이 없으면 `RSI_NO_MORE_HYPOTHESES`를 출력합니다.

### 확정 레퍼런스 — `master` 병합 완료 PR #5 실전 등반 성과

실제 운영 프로파일을 대상으로 `bwrap` 커널 격리 무인 등반 + 5차 이종 교차 감사를 통과해 `master`에 정식 병합된 실전 기준선입니다.

| 항목 | 실측 결과 (`krdn/gon-orca-bots` PR #5) |
| --- | --- |
| **대상 파일 · 계약** | [`profiles/standard-web-docker.json`](../profiles/standard-web-docker.json) · [`examples/rsi/pilot-web-profile/program.md`](../examples/rsi/pilot-web-profile/program.md) |
| **Git 공개 Train 점수 (144건)** | **`52.78 → 100.0`** (원시 `52.7778 → 100`, `+47.2222`, `KEEP 4 / REVERT 0 / ERROR 0`, `NO_MORE_HYPOTHESES`, [`train-cases.json`](../examples/rsi/pilot-web-profile/train-cases.json)) |
| **로컬 봉인 Holdout (20건)** | **`50.0 → 100.0`** (`+50.0`, 저장소 외부 비공개 봉인 세트 기준 · 원문 미커밋) |
| **계약·무결성 검증** | `antiBloat` (`25줄 / 2048B`) 및 단일 정규식 `<= 260자` 전 단계 준수, `rsi-runner verify` `ok: true` |

---

## 3. 터미널에서 직접 돌리는 표준 CLI 레시피 (`rsi-runner` & `rsi-reflect`)

> **실행 전제**: 반드시 메인 체크아웃이 아닌 **링크 자식 워크트리** + **`rsi/*` 브랜치**에서 실행하고, `program.md`와 동결 평가 스크립트는 사전에 커밋되어 있어야 합니다. (`node ~/.local/opt/gon-orca-bots/rsi-exec.mjs --detect-sandbox`로 `bwrap` 가용성을 먼저 확인하세요.)
> **주의 (`runDir` 재사용 금지)**: `src/rsi-runner.mjs`의 `lock`과 `run`은 모두 내부에서 `createProgramLock`을 호출해 기존 `runDir` 덮어쓰기를 `RUN_DIR_ALREADY_EXISTS`로 차단합니다. 따라서 `lock`은 단독 사전 검증용으로 사용하고, 본 등반은 `run`이 내부 잠금과 함께 새로 생성한 `runDir`을 받아 이후 `verify`·`digest`·`recover`에서 일관되게 재사용하세요.

### ① 기준 커밋 `BASE_SHA` 추출 및 계약 3면 잠금 단독 사전 검증 (`lock`)

```bash
WT="$HOME/orca/workspaces/my-project/rsi-tune-example"
BASE_SHA="$(git -C "$WT" rev-parse HEAD)"

# 1) (선택) 등반 전 계약 스키마·신뢰 커밋 Git blob 0444/0555 스냅샷·잠금만 단독 사전 검증
node "$HOME/.local/opt/gon-orca-bots/rsi-runner.mjs" lock \
  --worktree "$WT" \
  --program-ref "${BASE_SHA}:examples/rsi/program.example.md" \
  --compact
```

### ② 사전 점검(`--dry-run`) 후 실제 무인 등반 실행 (`run`) 및 `RUN_DIR` 획득

```bash
WT="$HOME/orca/workspaces/my-project/rsi-tune-example"
BASE_SHA="$(git -C "$WT" rev-parse HEAD)"
HOLDOUT_DIR="$HOME/.local/state/gon-orca-bots/sealed/my-project-holdout"

# 2-A) 실제 변이 없이 격리 워크트리·bwrap·계약·잠금만 사전 점검
node "$HOME/.local/opt/gon-orca-bots/rsi-runner.mjs" run \
  --worktree "$WT" \
  --program-ref "${BASE_SHA}:examples/rsi/program.example.md" \
  --holdout-dir "$HOLDOUT_DIR" \
  --dry-run \
  --compact

# 2-B) 실제 무인 등반 실행 (run이 새 runDir을 생성·잠금; 필요 시 --max-iterations N으로 단축 가능)
RUN_JSON="$(node "$HOME/.local/opt/gon-orca-bots/rsi-runner.mjs" run \
  --worktree "$WT" \
  --program-ref "${BASE_SHA}:examples/rsi/program.example.md" \
  --holdout-dir "$HOLDOUT_DIR" \
  --compact)"
RUN_DIR="$(printf '%s' "$RUN_JSON" | node -e 'const d = JSON.parse(require("node:fs").readFileSync(0, "utf8")); process.stdout.write(d.runDir || "");')"
: "${RUN_DIR:?runDir 추출 실패}"
```

### ③ 사후 무결성 검증 (`verify`) · 3줄 성적표 (`digest`) · 중단 복구 판별 (`recover`)

```bash
WT="$HOME/orca/workspaces/my-project/rsi-tune-example"
# 위 2-B에서 획득한 RUN_DIR이 비어 있으면 고정 경로로 폴백하지 않고 즉시 중단
# (새 터미널에서 이어서 실행할 때는 먼저 RUN_DIR="$HOME/.local/state/gon-orca-bots/rsi/rsi-..."를 지정)
: "${RUN_DIR:?RUN_DIR 미설정: 먼저 2-B의 run 출력에서 runDir을 지정하세요}"

# 3) 잠금 해시·스냅샷 권한·원장 v2 전이·보존 패치 SHA-256 일괄 검증 (Draft PR 전 필수)
node "$HOME/.local/opt/gon-orca-bots/rsi-runner.mjs" verify \
  --run-dir "$RUN_DIR" \
  --worktree "$WT" \
  --compact

# 4) 소유자 보고용 STE-KO 3줄 성적표 생성 (--compact 추가 시 JSON 출력)
node "$HOME/.local/opt/gon-orca-bots/rsi-runner.mjs" digest \
  --run-dir "$RUN_DIR" \
  --label "my-project-rsi"

# 5) 강제 종료·정전 등 중단 런의 읽기 전용 WAL 상태 판별 (워크트리 미변경)
node "$HOME/.local/opt/gon-orca-bots/rsi-runner.mjs" recover \
  --run-dir "$RUN_DIR" \
  --worktree "$WT" \
  --compact
```

### ④ 0-토큰 주간 실패 부검 (`summarize`) 및 문서 압축 예산 검사 (`check-budget`)

```bash
# 6) LLM 0토큰·네트워크 0회 다중 원장 실패 군집화 및 격리 Holdout 후보 대기열 생성
#    (--as-of에는 +09:00 또는 Z 명시적 타임존 필수)
node "$HOME/.local/opt/gon-orca-bots/rsi-reflect.mjs" summarize \
  --as-of 2026-12-01T09:00:00+09:00 \
  --project krdn/gon-orca-bots \
  --decisions-dir "$HOME/.orca/bots/decision-arbiter/memory/decisions" \
  --taste-ledger "$HOME/.orca/bots/decision-arbiter/memory/taste-ledger.jsonl" \
  --rsi-dir "$HOME/.local/state/gon-orca-bots/rsi" \
  --split-salt-file "$HOME/.local/state/gon-orca-bots/sealed/split.salt" \
  --out-holdout-queue "$HOME/.local/state/gon-orca-bots/reflect/holdout-candidates.jsonl" \
  --compact

# 7) SKILL.md / MEMORY.md 패치 전 RRSI 압축 게이트 검사 (SOUL.md 영구 차단 · 80% 포화 1-in-1-out)
#    --score-gain은 선택 인자(생략 시 null → 순증 없을 때 생략 가능; 순증 패치일 때만 실측 양수 점수 이득 전달)
BEFORE_TMP="$(mktemp)"
trap 'rm -f "$BEFORE_TMP"' EXIT
git show master:templates/gon-orca-bots.SKILL.md > "$BEFORE_TMP"
node "$HOME/.local/opt/gon-orca-bots/rsi-reflect.mjs" check-budget \
  --path templates/gon-orca-bots.SKILL.md \
  --before-file "$BEFORE_TMP" \
  --after-file templates/gon-orca-bots.SKILL.md \
  --compact
```

---

## 4. 자동 주간 반성 루프 & 적용 타깃 가이드

### 매주 월요일 `07:45` KST 자동 주간 반성 감사

현재 운영 중인 **Orca 월요일 `07:45` KST 자동화 카드** 기준(`orca-optimizer` 담당; 신규 장비 초기 수동 등록·부트스트랩 절차는 **[`docs/INSTALLATION_GUIDE.md`](./INSTALLATION_GUIDE.md)** 참조)으로 아래 순서의 0-토큰 사전 검사 및 반성 감사가 수행됩니다.

1. **0-토큰 사전 스킵 게이트 (`--precheck`)**: `token-audit` 기반으로 **최근 7일 활성 세션**, **`~/.local/state/gon-orca-bots/rsi` 이력 항목**, **위생 경고**를 확인해 셋 다 없으면 토큰을 쓰지 않고 즉시 스킵(`exit 1`)합니다.
2. **통합 위생·반성 집계**: 활동이나 이상이 있으면 `token-audit`(비용·`MEMORY.md` 3KB·원장 중복), Docker Compose 정적 드리프트, `rsi-reflect summarize`(의사결정·Taste·RSI 실패 0-토큰 군집화, 보안 가드 위반은 `securityClusters` 별도 분리)를 일괄 점검해 이상 시에만 보고합니다.
3. **격리 대기열 승격 경계**: 추출된 Holdout 후보는 `~/.local/state/gon-orca-bots/reflect/holdout-candidates.jsonl`(`quarantined_pending_owner_approval`)에만 적재되며, **소유자가 직접 검수·승인하기 전에는 봉인 Holdout 디렉터리로 절대 자동 승격되지 않습니다.**

### RSI 최적 타깃 vs 제외 타깃

| 구분 | 적용 권장 (**최적 타깃**) | 적용 금지 (**제외 타깃 / Hard Gate**) |
| --- | --- | --- |
| **기준** | 명확한 **결정론 스칼라 점수**와 외부 Holdout으로 객관 검증 가능한 대상 | 주관적 미감 영역, 되돌릴 수 없는 운영 변경, 평가·보안 경계 자체 |
| **구체 예시** | • 라우팅 프로파일·경로 정규식(`profiles/*.json`)<br>• 발음·숫자 낭독 사전 및 텍스트 정규화 규칙(`krdn/orca-chat-tts`)<br>• 구조화 프롬프트·`SKILL.md` (`check-budget` 압축 게이트 통과 전제)<br>• 오프라인 리플레이·백테스트 필터 임계값·랭킹 가중치<br>• 결정론 파서·인덱싱·연산 성능 최적화 | • 주관적 UI 미감·브랜딩·화면 레이아웃 디자인<br>• KIS 실거래·주문·`4303`/`4304` 반영·SQLite 원장 초기화<br>• 운영 서버(`192.168.0.5`) 배포·컨테이너 재기동·운영 DB 마이그레이션<br>• `main`/`master` 병합·강제 푸시·`npm run install:system`/`install:souls`<br>• 평가기(`subject`/`scorer`)·테스트·`SOUL.md`·보안 가드 자체 수정 |

### 심화 레퍼런스

- **종합 설계·위협 모델·전체 스키마·종료 코드**: [`docs/RSI_GUIDE_AND_PLAYBOOK.md`](./RSI_GUIDE_AND_PLAYBOOK.md)
- **신규 장비 설치·부트스트랩·자동화 등록**: [`docs/INSTALLATION_GUIDE.md`](./INSTALLATION_GUIDE.md)
- **프로젝트 전체 아키텍처·17종 모듈 요약**: [`README.md`](../README.md)
- **5분 로컬 Quickstart 스타터 예제**: [`examples/rsi/README.md`](../examples/rsi/README.md)
- **PR #5 실전 등반 계약·제안기·평가기**: [`examples/rsi/pilot-web-profile/program.md`](../examples/rsi/pilot-web-profile/program.md)
- **17종 모듈 전체 CLI·ESM API 명세**: [`docs/CLI_AND_API_REFERENCE.md`](./CLI_AND_API_REFERENCE.md)
