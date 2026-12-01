# Pilot RSI Program: `standard-web-docker` 다중스택 라우팅 프로파일 등반 (`rsi-program/1`)

```json
{
  "schemaVersion": "rsi-program/1",
  "project": "krdn/gon-orca-bots",
  "objective": "profiles/standard-web-docker.json의 pathRules 정규식을 점진 보강해 TS/React · Docker Compose v2 · Rust/Cargo/SQLx · 모노레포 라우팅 정확도를 높이고 하위 마크다운 과잉 매칭을 방지한다",
  "scope": {
    "allowedPatterns": [
      "^profiles/standard-web-docker\\.json$"
    ],
    "extraForbiddenPatterns": [
      "^examples/rsi/pilot-web-profile/"
    ]
  },
  "budget": {
    "maxIterations": 6,
    "maxWallTimeMs": 300000,
    "maxConsecutiveReverts": 3,
    "maxConsecutiveErrors": 2,
    "maxHoldoutQueries": 6,
    "minImprovement": 0.5,
    "holdoutTolerance": 0,
    "cumulativeHoldoutTolerance": 0
  },
  "mutation": {
    "adapter": "patch-json",
    "argv": [
      "node",
      "{EVAL_DIR}/examples/rsi/pilot-web-profile/propose-profile-mutation.mjs"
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
          "{EVAL_DIR}/examples/rsi/pilot-web-profile/eval/run-subject.mjs",
          "--split",
          "train"
        ],
        "timeoutMs": 30000
      },
      "scorer": {
        "argv": [
          "node",
          "{EVAL_DIR}/examples/rsi/pilot-web-profile/eval/score-routing.mjs",
          "--capture",
          "{CAPTURE_FILE}",
          "--cases",
          "{EVAL_DIR}/examples/rsi/pilot-web-profile/train-cases.json",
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
          "{EVAL_DIR}/examples/rsi/pilot-web-profile/eval/run-subject.mjs",
          "--split",
          "holdout"
        ],
        "timeoutMs": 30000
      },
      "scorer": {
        "argv": [
          "node",
          "{EVAL_DIR}/examples/rsi/pilot-web-profile/eval/score-routing.mjs",
          "--capture",
          "{CAPTURE_FILE}",
          "--cases",
          "{HOLDOUT_DIR}/standard-web-docker-holdout.json",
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
      "critical_accuracy",
      "backend_accuracy",
      "ui_accuracy",
      "docs_accuracy"
    ],
    "requireDeterministicGain": true,
    "noiseRuns": 1
  },
  "frozen": {
    "repoPaths": [
      "examples/rsi/pilot-web-profile/train-cases.json",
      "examples/rsi/pilot-web-profile/propose-profile-mutation.mjs",
      "examples/rsi/pilot-web-profile/eval/run-subject.mjs",
      "examples/rsi/pilot-web-profile/eval/score-routing.mjs"
    ],
    "externalPaths": [
      "/home/gon/.local/state/gon-orca-bots/sealed/standard-web-docker-holdout.json"
    ]
  },
  "antiBloat": {
    "maxNetAddedLines": 25,
    "maxNetAddedBytes": 2048
  },
  "lineage": {
    "lineageId": null,
    "parentNodeId": null
  }
}
```

## 에이전트 변이 지시문 (Instructions)

- 허용 대상은 `profiles/standard-web-docker.json` 단일 파일의 `pathRules`뿐이며, `bots`·`descriptions`·`criticalDomainKey`·`exclusiveLockKey`는 절대 변경하지 않는다.
- 1회 iteration마다 1개 도메인(`critical` → `backend` → `ui`)씩 점진적으로 보강하며, 하위 마크다운(`*.md`)이 실행 코드 도메인으로 과잉 매칭되지 않도록 부정 전방탐색 또는 확장자 제약을 유지한다.
- 전체 매칭 와일드카드(`.*`, `.+`, `^.*$` 등)나 컴파일 불가능한 정규식 추가를 금지한다.
- 더 이상 개선할 도메인 가설이 없으면 `{ kind: "stop", hypothesis: null }`을 반환한다.
