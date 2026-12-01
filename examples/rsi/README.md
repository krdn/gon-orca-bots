# RSI 스타터 예제 세트 (`examples/rsi/`)

이 디렉터리는 **`gon-orca-bots`**의 무인 RSI 러너([`src/rsi-runner.mjs`](../../src/rsi-runner.mjs))를 처음 도입할 때 그대로 복사해 5분 안에 로컬에서 검증할 수 있는 **2단계 분리 평가(`subject` + `scorer`) 및 `patch-json` 변이 제안기 스타터 세트**입니다.

전체 아키텍처·보안 위협 모델·CLI 레퍼런스는 **[`docs/RSI_GUIDE_AND_PLAYBOOK.md`](../../docs/RSI_GUIDE_AND_PLAYBOOK.md)**를 참고하세요.

---

## 1. 디렉터리 구성

```text
examples/rsi/
├── README.md                  # 본 문서 (구조 설명 및 5분 로컬 실행 가이드)
├── program.example.md         # parseProgramMarkdown · validateProgramContract 통과 표준 rsi-program/1 계약
├── propose-weights-patch.mjs  # [변이 어댑터] 순수 Node.js patch-json 제안기 예제 (1회차 개선 패치 -> 2회차 stop)
└── eval/
    ├── run-subject.mjs        # [Stage 1: subject] 읽기 전용 워크트리에서 후보 설정 실행 (정답지·Git·Holdout 비가시)
    └── score-subject.mjs      # [Stage 2: scorer] 무워크트리 격리 환경에서 {CAPTURE_FILE} 채점 후 단일 JSON 출력
```

### 왜 `subject`와 `scorer`를 두 파일로 나누나요?
- **`run-subject.mjs` (`subject`)**: 워크트리 내 가변 대상(`tuning/weights.json`)을 읽어 **라벨 없는 입력 특징**에 대한 예측값만 `stdout`으로 출력합니다. 정답 라벨·`score-subject.mjs`·`.git`·Holdout에 물리적으로 접근할 수 없습니다.
- **`score-subject.mjs` (`scorer`)**: 워크트리가 `--tmpfs`로 완전히 가려진 상태에서 호스트가 넘긴 `{CAPTURE_FILE}`과 정답 라벨(`train` 내장 라벨 또는 외부 `{HOLDOUT_DIR}/holdout-labels.json`)을 대조해 `parseStrictEvaluationJson` 규격의 단일 JSON만 출력합니다.
- **`propose-weights-patch.mjs` (`patch-json`)**: 워크트리 읽기 전용·무네트워크(`--unshare-net`) 환경에서 `stdin` JSON을 읽어 `tuning/weights.json` 보정 패치(`{ kind: "patch", hypothesis, edits }`)를 반환하며, 이미 보정된 상태나 2회차에는 `{ kind: "stop", hypothesis: null }`로 깔끔히 종료합니다.

---

## 2. 5분 로컬 실행 따라하기 (Quickstart)

### 단계 1. 2단계 평가기 단독 동작 확인 (1분, 워크트리 불필요)

별도 저장소나 워크트리를 만들지 않고도 `run-subject.mjs` → 캡처 JSON → `score-subject.mjs` 흐름을 즉시 테스트할 수 있습니다.

```bash
# 1) 데모 파라미터로 Stage 1(subject) 실행 결과를 캡처 JSON으로 포장
node --input-type=module -e '
  import { execFileSync } from "node:child_process";
  import { writeFileSync } from "node:fs";
  const stdout = execFileSync(process.execPath, ["examples/rsi/eval/run-subject.mjs", "--split", "train", "--demo"], { encoding: "utf8" });
  writeFileSync("/tmp/rsi-demo-capture.json", JSON.stringify({
    exitCode: 0, signal: null, timedOut: false, truncated: false, durationMs: 5, stdout, stderr: ""
  }));
'

# 2) Stage 2(scorer)로 캡처 파일 채점 -> totalScore · deterministicScore · hardGatesPassed · metricVector 확인
node examples/rsi/eval/score-subject.mjs \
  --capture /tmp/rsi-demo-capture.json \
  --split train
```

### 단계 2. `program.example.md` 계약 유효성 검증 (1분)

```bash
node --input-type=module -e '
  import { readFileSync } from "node:fs";
  import { parseProgramMarkdown } from "./src/rsi-program.mjs";
  const parsed = parseProgramMarkdown(readFileSync("examples/rsi/program.example.md", "utf8"));
  console.log(JSON.stringify({ ok: true, project: parsed.contract.project, programSha256: parsed.programSha256 }, null, 2));
'
```

### 단계 3. 격리 링크 자식 워크트리에서 `rsi-runner` 실전 E2E 검증 (3분)

실제 프로젝트 저장소에 본 스타터 세트(`examples/rsi/` 전체)를 그대로 배치하고 `rsi-runner`를 실행하는 표준 절차입니다.

```bash
# 1) 격리 링크 자식 워크트리 생성 (반드시 rsi/ 브랜치 접두사 사용)
orca worktree create \
  --repo name:<대상저장소명> \
  --name rsi-example-tune \
  --branch rsi/example-tune \
  --base-branch origin/main \
  --json

# 2) 대상 워크트리에 examples/rsi/ 전체(program.example.md · propose-weights-patch.mjs · eval/*.mjs)와
#    초기 가변 타깃 설정(tuning/weights.json)을 배치하고 커밋
WT=/home/gon/orca/workspaces/<대상저장소명>/rsi-example-tune
mkdir -p "$WT/examples/rsi/eval" "$WT/tuning"
cp ~/orca/projects/gon-orca-bots/examples/rsi/program.example.md "$WT/examples/rsi/"
cp ~/orca/projects/gon-orca-bots/examples/rsi/propose-weights-patch.mjs "$WT/examples/rsi/"
cp ~/orca/projects/gon-orca-bots/examples/rsi/eval/run-subject.mjs "$WT/examples/rsi/eval/"
cp ~/orca/projects/gon-orca-bots/examples/rsi/eval/score-subject.mjs "$WT/examples/rsi/eval/"
cat <<'EOF' > "$WT/tuning/weights.json"
{
  "signalWeight": 0.5,
  "penaltyWeight": 0.1,
  "threshold": 0.55
}
EOF
git -C "$WT" add examples/rsi tuning/weights.json
git -C "$WT" commit -m "chore(rsi): 스타터 RSI 계약·제안기·평가기 및 초기 가중치 배치"

# 3) Holdout 정답 파일(holdout-labels.json)은 Git에 커밋하지 말고 외부 비공개 경로에 보관!
mkdir -p -m 700 ~/.local/state/gon-orca-bots/sealed/example-holdout
cat <<'EOF' > ~/.local/state/gon-orca-bots/sealed/example-holdout/holdout-labels.json
{
  "h1": { "label": "positive", "expectedProb": 0.90 },
  "h2": { "label": "negative", "expectedProb": 0.15 },
  "h3": { "label": "positive", "expectedProb": 0.80 },
  "h4": { "label": "negative", "expectedProb": 0.20 }
}
EOF
chmod 400 ~/.local/state/gon-orca-bots/sealed/example-holdout/holdout-labels.json

# 4) 사전 계약·샌드박스 점검(--dry-run) 후 실제 등반 실행 (exitCode 0, keptCount 1, 점수 상승 확인)
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs run \
  --worktree "$WT" \
  --program-ref HEAD:examples/rsi/program.example.md \
  --holdout-dir ~/.local/state/gon-orca-bots/sealed/example-holdout \
  --dry-run --compact

node ~/.local/opt/gon-orca-bots/rsi-runner.mjs run \
  --worktree "$WT" \
  --program-ref HEAD:examples/rsi/program.example.md \
  --holdout-dir ~/.local/state/gon-orca-bots/sealed/example-holdout \
  --compact

# 5) 실행 완료 후 출력된 runDir로 사후 무결성 검증(verify) 및 3줄 성적표(digest) 생성
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs verify --run-dir ~/.local/state/gon-orca-bots/rsi/<runId> --worktree "$WT" --compact
node ~/.local/opt/gon-orca-bots/rsi-runner.mjs digest --run-dir ~/.local/state/gon-orca-bots/rsi/<runId>
```

> [!TIP]
> `examples/rsi/program.example.md`의 `mutation` 섹션은 기본값으로 무네트워크 최고 보안 모드(`patch-json`)와 동봉된 `{EVAL_DIR}/examples/rsi/propose-weights-patch.mjs`를 사용합니다. `command` 또는 `agent-cli` 어댑터로 전환하는 방법은 [`docs/RSI_GUIDE_AND_PLAYBOOK.md` Part 3 Step 3](../../docs/RSI_GUIDE_AND_PLAYBOOK.md#step-3-변이-어댑터-3종patch-json-command-agent-cli-선택-및-설정)을 참고하세요.
