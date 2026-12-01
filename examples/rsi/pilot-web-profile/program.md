# Pilot RSI Program: `standard-web-docker` 다중스택 라우팅 프로파일 등반 (`rsi-program/1`)

```json
{
  "schemaVersion": "rsi-program/1",
  "project": "krdn/gon-orca-bots",
  "objective": "src/triage-router.mjs classifyFilesByPath 시맨틱 기준으로 profiles/standard-web-docker.json의 pathRules를 점진 보강해 다중스택 라우팅 정확도를 높이고 백엔드 앱·내부 API/DB·단위 테스트·순수 문서 경계 회귀를 차단한다",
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
    "maxNetAddedLines": 30,
    "maxNetAddedBytes": 4096
  },
  "lineage": {
    "lineageId": null,
    "parentNodeId": null
  }
}
```

## 에이전트 변이 지시문 (Instructions)

- 허용 대상은 `profiles/standard-web-docker.json` 단일 파일의 `pathRules`뿐이며, `bots`·`descriptions`·`criticalDomainKey`·`exclusiveLockKey`는 절대 변경하지 않는다.
- 채점기는 실제 `src/triage-router.mjs` `classifyFilesByPath`와 동일한 `critical` → `backend` → `ui` → `PURE_DOC_ALLOW_PATTERN`(`docs`) → `backend`(Fail-Safe) 시맨틱을 적용한다.
- 1회 iteration마다 1개 도메인 가설(`critical` 미탐 해소 → `backend` 경계 보호 및 기존 `ui`/문서 오탐 교정 → 모노레포 프론트엔드 `ui` 화이트리스트 보강)을 적용해 매 회차 결정론 점수 상승을 입증한다.
- 백엔드 전용 앱(`apps/payments/`, `apps/worker/`), 프론트엔드 내부 API/DB(`apps/web/src/api/`, `apps/web/src/server/db/`), 비브라우저 단위 테스트(`.tsx` 포함), 순수 문서(`.md`/`.mdx`/`.txt`/`.rst`, `README`/`CHANGELOG` 등)의 경계 회귀를 원천 차단한다.
- 전체 매칭 와일드카드(`.*`, `.+`, `^.*$` 등)나 컴파일 불가능한 정규식 추가를 금지하며, 추가 가설이 없으면 `{ kind: "stop", hypothesis: null }`을 반환한다.
