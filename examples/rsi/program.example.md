# RSI Program Example: 결정론 분류 가중치 튜닝 (`rsi-program/1`)

```json
{
  "schemaVersion": "rsi-program/1",
  "project": "krdn/example-service",
  "objective": "tuning/weights.json의 분류 가중치와 임계값을 최적화해 결정론 정확도 및 보정 품질을 향상한다",
  "scope": {
    "allowedPatterns": [
      "^tuning/weights\\.json$"
    ],
    "extraForbiddenPatterns": [
      "^examples/rsi/eval/"
    ]
  },
  "budget": {
    "maxIterations": 5,
    "maxWallTimeMs": 900000,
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
      "{EVAL_DIR}/examples/rsi/propose-weights-patch.mjs"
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
          "{EVAL_DIR}/examples/rsi/eval/run-subject.mjs",
          "--split",
          "train"
        ],
        "timeoutMs": 30000
      },
      "scorer": {
        "argv": [
          "node",
          "{EVAL_DIR}/examples/rsi/eval/score-subject.mjs",
          "--capture",
          "{CAPTURE_FILE}",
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
          "{EVAL_DIR}/examples/rsi/eval/run-subject.mjs",
          "--split",
          "holdout"
        ],
        "timeoutMs": 30000
      },
      "scorer": {
        "argv": [
          "node",
          "{EVAL_DIR}/examples/rsi/eval/score-subject.mjs",
          "--capture",
          "{CAPTURE_FILE}",
          "--split",
          "holdout",
          "--holdout-dir",
          "{HOLDOUT_DIR}"
        ],
        "timeoutMs": 30000
      },
      "timeoutMs": 30000,
      "parser": "json-stdout"
    },
    "metricIds": [
      "case_accuracy",
      "calibration_quality"
    ],
    "requireDeterministicGain": true,
    "noiseRuns": 1
  },
  "frozen": {
    "repoPaths": [
      "examples/rsi/propose-weights-patch.mjs",
      "examples/rsi/eval/run-subject.mjs",
      "examples/rsi/eval/score-subject.mjs"
    ],
    "externalPaths": []
  },
  "antiBloat": {
    "maxNetAddedLines": 20,
    "maxNetAddedBytes": 2048
  },
  "lineage": {
    "lineageId": null,
    "parentNodeId": null
  }
}
```

## 에이전트 변이 지시문 (Instructions)

- 한 번의 iteration에서는 **단일 가설 1개**만 시도하고, 허용 파일(`tuning/weights.json`)의 수치 파라미터(`signalWeight`, `penaltyWeight`, `threshold`)만 조정하라.
- `lowestComponents`에서 점수가 가장 낮은 지표(`case_accuracy` 또는 `calibration_quality`)를 우선 개선하는 방향으로 가설을 설계하라.
- 허용 범위 밖 파일 수정, 평가 스크립트·테스트·Holdout 열람 시도, 특정 케이스 ID 하드코딩은 전면 금지한다.
- `patch-json` 어댑터는 `{ kind: "patch", hypothesis, edits: [{ path, beforeSha256, utf8 }] }` 형식을 반환하고, 더 시도할 가설이 없으면 `{ kind: "stop", hypothesis: null }`을 반환한다.

## 계약 필드 역할 요약 (참고용)

| 섹션 | 핵심 역할 |
| --- | --- |
| `scope` | `allowedPatterns`는 반드시 `^`로 시작하는 구체적 정규식만 허용하며, `RSI_HARD_FORBIDDEN` 및 `frozen.repoPaths`가 자동 금지 목록에 합집합으로 추가됨 |
| `budget` | 반복 횟수(`maxIterations`), 총 실행 시간(`maxWallTimeMs`), 연속 기각·오류 서킷 브레이커, 최소 상승폭(`minImprovement`), 단일/누적 Holdout 하락 허용폭을 강제 |
| `mutation` | `patch-json`은 읽기 전용 워크트리 + 무네트워크(`network: "none"`)로 동작하며 러너가 `beforeSha256` 검증 후 원자적으로 패치를 적용 |
| `evaluation` | 단일 `argv`는 영구 금지(`SINGLE_COMMAND_EVAL_FORBIDDEN`)이며, `subject`(후보 실행)와 `scorer`(무워크트리 격리 채점) 2단계 분리 및 `requireDeterministicGain: true`를 강제 |
| `frozen` | `evaluation`이 참조한 모든 `{EVAL_DIR}/<path>` 스크립트는 반드시 `frozen.repoPaths`에 명시되어야 하며 신뢰 기준 커밋 Git blob에서 일반 파일 `0444`, 실행 파일(`100755`)은 `0555` 스냅샷으로 고정됨 |
| `antiBloat` / `lineage` | 단일 회차 순증 줄/바이트 상한으로 비대화를 억제하고, DGM형 계통 분기 시 `lineageId`/`parentNodeId`로 이전 Stepping Stone 노드를 연결 |
