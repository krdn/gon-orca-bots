# RSI Program: `token-audit` Antigravity 역할 분류 규칙 등반 (`rsi-program/1`)

```json
{
  "schemaVersion": "rsi-program/1",
  "project": "krdn/gon-orca-bots",
  "objective": "src/token-audit.mjs classifyAntigravityRole 시맨틱 기준으로 profiles/token-audit-roles.json 규칙을 점진 보강해 dispatched worker의 코디네이터 오분류(Track A 함정)를 원천 차단하고, 누락 봇 코디네이터·프로젝트 워커·소유자 인터랙티브 세션 분류 정확도를 Train 및 외부 비공개 Holdout에서 동시 향상한다",
  "scope": {
    "allowedPatterns": [
      "^profiles/token-audit-roles\\.json$"
    ],
    "extraForbiddenPatterns": [
      "^examples/rsi/token-audit-roles/"
    ]
  },
  "budget": {
    "maxIterations": 5,
    "maxWallTimeMs": 300000,
    "maxConsecutiveReverts": 3,
    "maxConsecutiveErrors": 2,
    "maxHoldoutQueries": 5,
    "minImprovement": 0.5,
    "holdoutTolerance": 0,
    "cumulativeHoldoutTolerance": 0
  },
  "mutation": {
    "adapter": "patch-json",
    "argv": [
      "node",
      "{EVAL_DIR}/examples/rsi/token-audit-roles/propose-role-rules-mutation.mjs"
    ],
    "timeoutMs": 60000,
    "network": "none",
    "passEnv": []
  },
  "evaluation": {
    "train": {
      "subject": {
        "argv": [
          "node",
          "{EVAL_DIR}/examples/rsi/token-audit-roles/eval/run-subject.mjs",
          "--split",
          "train"
        ],
        "timeoutMs": 30000
      },
      "scorer": {
        "argv": [
          "node",
          "{EVAL_DIR}/examples/rsi/token-audit-roles/eval/score-roles.mjs",
          "--capture",
          "{CAPTURE_FILE}",
          "--cases",
          "{EVAL_DIR}/examples/rsi/token-audit-roles/train-cases.json",
          "--split",
          "train"
        ],
        "timeoutMs": 30000
      },
      "timeoutMs": 30000,
      "parser": "json-stdout"
    },
    "holdout": {
      "subject": {
        "argv": [
          "node",
          "{EVAL_DIR}/examples/rsi/token-audit-roles/eval/run-subject.mjs",
          "--split",
          "holdout"
        ],
        "timeoutMs": 30000
      },
      "scorer": {
        "argv": [
          "node",
          "{EVAL_DIR}/examples/rsi/token-audit-roles/eval/score-roles.mjs",
          "--capture",
          "{CAPTURE_FILE}",
          "--cases",
          "{HOLDOUT_DIR}/holdout-cases.json",
          "--split",
          "holdout"
        ],
        "timeoutMs": 30000
      },
      "timeoutMs": 30000,
      "parser": "json-stdout"
    },
    "metricIds": [
      "overall_accuracy",
      "worker_not_coordinator_safety",
      "coordinator_accuracy",
      "worker_attribution_accuracy",
      "interactive_and_other_accuracy"
    ],
    "requireDeterministicGain": true,
    "noiseRuns": 1
  },
  "frozen": {
    "repoPaths": [
      "examples/rsi/token-audit-roles/propose-role-rules-mutation.mjs",
      "examples/rsi/token-audit-roles/eval/run-subject.mjs",
      "examples/rsi/token-audit-roles/eval/score-roles.mjs",
      "examples/rsi/token-audit-roles/train-cases.json"
    ],
    "externalPaths": []
  },
  "antiBloat": {
    "maxNetAddedLines": 120,
    "maxNetAddedBytes": 6144
  },
  "lineage": {
    "lineageId": "lin-50a01c42a008",
    "parentNodeId": null
  }
}
```

## 에이전트 변이 지시문 (Instructions)

- 한 번의 iteration에서는 **단일 가설 1개**만 시도하고, 허용 파일(`profiles/token-audit-roles.json`)의 역할 분류 규칙만 점진적으로 개선하라.
- `lowestComponents`에서 점수가 가장 낮은 지표(`worker_not_coordinator_safety`, `worker_attribution_accuracy`, `coordinator_accuracy`, `interactive_and_other_accuracy`)를 우선 개선하라.
- 허용 범위 밖 파일 수정, 평가 스크립트·테스트·Holdout 열람 시도, 특정 케이스 ID 하드코딩 및 과도한 와일드카드 매칭은 전면 금지한다.
- 더 이상 실증 개선 여지가 없으면 `{ kind: "stop", hypothesis: null }`을 반환한다.
