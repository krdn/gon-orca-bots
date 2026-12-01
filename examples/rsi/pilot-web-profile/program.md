# Pilot RSI Program: `standard-web-docker` 다중스택 라우팅 프로파일 등반 (`rsi-program/1`)

```json
{
  "schemaVersion": "rsi-program/1",
  "project": "krdn/gon-orca-bots",
  "objective": "src/triage-router.mjs classifyFilesByPath 시맨틱 기준으로 profiles/standard-web-docker.json의 pathRules를 점진 보강해 다중스택 라우팅 정확도를 높이고 코드·비밀 문서 하향 및 모노레포 UI/서버/E2E 경계 회귀를 원천 차단한다",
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
- 채점기는 실제 `src/triage-router.mjs` `classifyFilesByPath`와 100% 동일한 정규식 원문 컴파일(`new RegExp(pattern)`) 및 `critical` → `backend` → `ui` → `PURE_DOC_ALLOW_PATTERN`(`docs`) → `backend`(Fail-Safe) 시맨틱을 적용한다.
- `(^|/)Dockerfile`, `(^|/)\.env`, `(^|/)\.secrets(/|$)` 및 확장자가 명시된 규칙에는 문서 제외 조건을 붙이지 않으며, 보안·서버·백엔드 디렉터리 규칙은 표준 문서 파일명(`NOT_STD_DOC`)만 제외하고 `docs/`를 선행 차단해 런타임 프롬프트와 키·코드 파일의 `docs_chore` 하향을 원천 차단한다.
- 단일 패턴 길이 상한 `260`자 및 단계별 `antiBloat`(`maxNetAddedLines: 25`, `maxNetAddedBytes: 2048`) 한도 안에서 4단계(`critical 인프라·DB+designAudit` → `critical 보안·인증·프롬프트` → `backend` → `ui`)를 상태 기반으로 점진 적용하며 모두 적용 완료 시 `{ kind: "stop", hypothesis: null }`을 반환한다.
