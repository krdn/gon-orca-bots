# `context-hygiene` 1단계 상세 스펙 (Item `#313`)

- **작성 기준**: `krdn/gon-orca-bots` `v2.1.2`, Node.js `>=20.0.0`, 외부 npm 의존성 `0개`
- **의도 선언문**: [context-hygiene.md](../intent/context-hygiene.md)
- **구현 모듈**: [context-hygiene.mjs](../../src/context-hygiene.mjs) · 테스트: [context-hygiene.test.mjs](../../tests/context-hygiene.test.mjs)

---

## 1. 계층 분리 범위

컨텍스트 소스는 위험도와 변경 책임에 따라 4개 계층군으로 분리해 서로 다른 규칙과 심각도 상한을 적용한다.

| 계층군 | 대상 경로 (홈/저장소 기준) | 필수 여부 | 적용 규칙 | 최대 심각도 · 교체안 |
| --- | --- | --- | --- | --- |
| **① 봇 문서 · 라우팅 · 템플릿 (`docs`)** | `~/.orca/bots/*/{SOUL,MEMORY}.md`, `~/.orca/bots/*/skills/*/SKILL.md`, `~/.orca/bots/*/memory/*.md`, `~/.agents/skills/gon-orca-bots/SKILL.md`, `<repo>/profiles/gon-stock03.json`, `~/.local/opt/gon-stock03-bot/profiles/gon-stock03.json`, `<repo>/src/{triage-router,project-registry}.mjs`, `<repo>/templates/*.SOUL.md` (`decision-arbiter.SOUL.md` 포함) | 봇 폴더·`SOUL`/`MEMORY`·전역 스킬·저장소 프로필·핵심 템플릿 5종 필수 (추가 `*.SOUL.md`·`skills/`·`memory/`·정적 `.mjs` 오류·누락·미해석 시 `complete: false`) | `CH001`~`CH008` | `critical` · 정책 템플릿 등록 건만 교체안 초안 |
| **② 전역 지침 · 네이티브 메모리 · 저널 (`native`, `journal`)** | `~/.claude/CLAUDE.md`, `~/.claude/rules/*.md`, `~/.codex/AGENTS.md`, `~/.gemini/GEMINI.md`, `~/.claude/projects/*/memory/*.md`, `~/.codex/memories/{MEMORY,memory_summary}.md`, `~/.orca/bots/*/memory/journal/*.md` | 선택 (`required: false`) | `CH001`, `CH008`만 적용 | **최대 `info` (`info_advisory`)**, `proposalKey: null` 고정 |
| **③ `claude-mem` SQLite (`claude-mem`)** | `~/.claude-mem/claude-mem.db` (`--claude-mem-db` 재정의 가능) | 선택 (`required: false`) | `CM001`~`CM003` (`observations`, `session_summaries`만) | **최대 `info` (`info_advisory`)**, `proposalKey: null` 고정 |
| **④ 열린 Item (`item`)** | 호출자가 전 페이지를 병합해 전달한 `--items-json <file>` | 선택 (`required: false`) | `CH009` | **최대 `info` (`info_advisory`)**, `proposalKey: null` 고정 |

- **명시적 미조회 대상**: Codex `raw_memories.md`, 세션 전사 로그, 봇 결정 원장(`memory/decisions/*`, `memory/taste-ledger.jsonl`), `claude-mem`의 `user_prompts` 테이블은 일절 조회하지 않는다.
- **역할 분담**: 토큰·세션·결정 원장 중복·`MEMORY.md` 크기는 `token-audit.mjs`, 실패 부검·Holdout 후보·압축 예산 게이트는 `rsi-reflect.mjs`, 정책 모순·Q4 정합성·주입 기억 형식 이상·교체안 생성은 `context-hygiene.mjs`가 맡는다.
- **의존성 경계**: `src/context-hygiene.mjs`는 Node 내장 모듈과 `./rsi-guard.mjs`(`readRegularFileNoFollow`, `sha256Hex`)만 import한다. `scripts/install.mjs`는 import하지 않으며 봇 이름은 각 봇 폴더의 `bot.json`에서 직접 읽는다. `scripts/install.mjs`의 `ARBITER_RUNTIME_MODULES`(8종)에는 편입하지 않는다.

---

## 2. CLI 계약 · 종료 코드 · 스키마 · 경로 감옥 · 프라이버시 경계

### 2-1. CLI 인터페이스

```text
context-hygiene scan --as-of <ISO8601+TZ> [--home <dir>] [--repo-root <dir>] [--policy <json>]
                     [--layers docs,native,claude-mem] [--claude-mem-db <file>] [--items-json <file>]
                     [--since-days 14] [--format json|md] [--out <file>] [--compact]

context-hygiene propose --report <report.json> --out-dir <dir> [--policy <json>] [--home <dir>] [--repo-root <dir>] [--compact]

context-hygiene export-labeling-queue --report <report.json> --out <jsonl> [--home <dir>] [--repo-root <dir>]
                                      [--max 200] [--compact]

context-hygiene gate --as-of <ISO8601+TZ> [--home <dir>] [--repo-root <dir>] [--policy <json>]
                     [--notified <notified.json>] [--compact]

context-hygiene mark-notified --report <report.json> --notified <notified.json>
                              (--fingerprint <sha256>... | --prune) [--home <dir>] [--compact]
```

- `--as-of`는 타임존 오프셋(`Z` 또는 `±HH:MM`)을 포함한 유효한 ISO-8601 시각이 필수이며 누락·형식 오류 시 종료 코드 `2`로 종료한다(`gate`는 precheck Fail-Open 규약에 따라 `0`).
- `--since-days`는 `1~3650`, `--max`는 `1~10000` 사이의 순수 10진 양의 정수(`/^[1-9]\d*$/`)만 허용한다.
- `scan --out <file>` 지정 시 전체 JSON/MD는 `<file>`에만 기록하고, stdout에는 `units`를 제외한 축약 요약(`schema`, `ok`, `complete`, `scanId`, `outPath`, `counts`, `unavailableSources`)만 출력한다(`outPath`도 홈 상대 경로 `~/.local/state/...`로 표시).
- `--items-json <file>`은 `orca bot item list --json` 원시 외피(`{ id, ok, result: { items: [...] } }`), 병합 외피(`{ items: [...] }`), 정규화 배열(`[...]`) 3종을 모두 지원한다. 페이지가 여러 장이면 호출자가 각 페이지의 `result.items`를 단일 배열로 병합해 `{ "items": [...] }` 또는 `[...]` 형태로 전달한다(예: `node -e 'const fs=require("node:fs"); const pages=process.argv.slice(1).map(p=>JSON.parse(fs.readFileSync(p,"utf8"))); const items=pages.flatMap(d=>Array.isArray(d)?d:(d?.result?.items||d?.items||[])); process.stdout.write(JSON.stringify({items}));' page1.json page2.json > merged-items.json`).
- 정책 기준선은 코드 내 `DEFAULT_POLICY`에 두고 `--policy <json>`으로 기준선(`policyVersion`·`q4Baseline.devRoles` 필수)을 재정의할 수 있다(`profiles/*.json`에 혼입하지 않음). 생략된 선택 섹션(`limits`·`claudeMem`·`proposalTemplates` 등)은 `DEFAULT_POLICY` 기본값을 상속하며, `proposalTemplates`는 `P1.{memory,bot_note}`·`P2.{sonnet,opus}`·`P3.{dev_orchestrator_memory,factory_memory}`·`P4.{panel}` 계약을 사용한다(`P4.panel` 재정의 시 `Argon 4 × Astra 6.2` 현재 구성/운영 규칙 치환에 반영되며 초기 승격 당시 패널 기록을 보존). `limits` 전 항목은 자체 속성(`Object.hasOwn`)·양의 안전 정수 및 절대 상한(`gateMaxFileBytes <= 1048576`, `gateMaxTotalBytes <= 10485760`, `gateMaxDurationMs <= 5000`, `claudeMemSampleIdLimit <= 20`, `maxUnitChars <= 262144` 등)을 강제한다. `propose`도 `--policy <json>`을 받아 보고서에 유효한 64자리 `policySha256`이 존재하고 현재 정책과 일치할 때만 교체안을 생성한다.
- `apply`, `delete`, `forget` 등 변경·삭제 계열 미등록 서브커맨드는 종료 코드 `2`로 즉시 거부하며, `stderr`에는 절대 경로·미등록 인자 원문을 출력하지 않는다.
- 공개 ESM Export: `DEFAULT_POLICY`, `REPORT_SCHEMA`, `PROPOSAL_SCHEMA`, `LABEL_SCHEMA`, `GATE_SCHEMA`, `NOTIFIED_SCHEMA`, `collectSources`, `scanDocuments`, `scanClaudeMem`, `buildReport`, `buildProposals`, `exportLabelingQueue`, `evaluateGate`, `markNotified`, `main`.

### 2-2. 종료 코드 규약

| 종료 코드 | `scan` | `propose` · `export-labeling-queue` · `mark-notified` | `gate` (Orca precheck 규약) |
| :---: | --- | --- | --- |
| **`0`** | 문제 없음 또는 `info`만 존재 (`ok: true`) | 정상 완료 | **에이전트 실행** (새 `critical` 있음, 기존 알림 지문 해소로 `prune` 필요(`RESOLVED_NOTIFIED_NEEDS_PRUNE`), 또는 오류·불완전·한도 초과 시 Fail-Open) |
| **`1`** | `warning` 또는 `high` 존재 (`critical` 없음) | 미사용 | **에이전트 건너뜀** (`ok: true, complete: true` 및 새 `critical` 0건·해소 지문 0건 확정) |
| **`2`** | 인자·설정 오류 또는 필수 소스 실패 (`critical` 없음) | 인자·입력·경로 감옥·쓰기 오류 | 미사용 |
| **`3`** | `critical` 존재 (**필수 소스 실패와 겹쳐도 `3` 우선**, `ok: false, complete: false` 명시) | 미사용 | 미사용 |

### 2-3. JSON 스키마 4종

1. **`context-hygiene-report/1` (`scan`)**:
   - 최상위 필드: `schema`, `ok`, `complete`, `asOf`, `scanId`, `policyVersion`, `policySha256`, `sources`, `counts`, `findings`, `units`.
   - `fingerprint` = `sha256(ruleId + "\0" + 홈 상대 경로 + "\0" + NFC·공백 정규화 단위 텍스트)`. 줄 번호를 포함하지 않아 줄 이동에도 불변이며, 같은 파일·규칙 내 동일 텍스트 중복 등장 시 `\0#<순번>`을 덧붙여 구분한다.
   - `scanId` = `sha256(asOf, policyVersion, policySha256, 정렬된 파일 해시 목록, claude-mem 요약)`.
   - 정렬은 `localeCompare`를 금지하고 고정 코드포인트 비교로 심각도(`critical > high > warning > info`) → 경로 → 줄 → `ruleId` → `fingerprint` 순을 강제한다. `--format md`도 안전 이스케이프와 바이트 동일성을 보장한다.
2. **`context-hygiene-proposal/1` (`propose`)**:
   - `<out-dir>/<scanId>/originals/<fileSha256>`(원본 바이트 사본; 기존 백업 존재 시 정규 파일 여부·SHA-256 재검증), `proposal.json`(`approvalStatus: "pending"`, `policyVersion`, `policySha256`, 봇 이름, 경로, 원본 파일·줄 해시, 원문, 대상 봇·레이어·원문 전체 문형(또는 정규화 해시) 조건이 일치하는 정책 기반 교체문 또는 `null`, 근거 키), `REVIEW.md`(안전 코드 펜스 및 수동 적용·복구 절차)만 생성한다. `P1`/`P3`는 임의 추가 절·부가 규칙이 혼재하거나 `P1` 인용 슬롯에 `&&`/`||`/`;`/`|` 연결 명령·`#` 셸 주석·명령별 허용 플래그/위치 인자 화이트리스트 외 인자가 포함되면 무조건 `replacement: null`을 반환하고, `P4`는 단위 전체가 독립 확정 승인 헤더(`^...[:：.]`) + 허용된 현재 패널 구성 1문장과 정확히 일치할 때만 `P4.panel`로 치환하고 `(초기 승격 당시 패널: ...)` 기록을 보존한다(조건부·비확정·추가 독립 문장 혼재 시 `null`). 원본 파일은 불변이다.
3. **`context-hygiene-label/1` (`export-labeling-queue`)**:
   - `label: null`, `labelSource: null`, `labeledAt: null`, `incidentId: "unassigned"` 고정. finding 단위와 finding 없는 정상 단위(`candidate: null`, `units`에서 fingerprint 순 결정론 샘플링, `--max` 상한)를 함께 내보낸다. 파일을 열기 전에 정규화한 실제 경로에서 허용 레이어를 독립 재산정해 보고서 `layer`와 대조하고, 원본 파일·줄 해시 불일치 행·행당/전체 시간 예산 초과 행·완전한 마스킹을 확신할 수 없는 비밀 의심 행(`PRIVATE KEY`, `/` 포함 비표준 URI `userinfo@`, 경계 모호 비밀값·인증/쿠키 헤더, Markdown 장식 `` ` ``/`**`/`*`/`|` 제거 2차 검사 잔존 행, 마스킹과 분리된 독립 2차 Fail-Closed 민감값 감지기 의심 행)은 Fail-Closed로 제외한다. 출력 요약에는 `excludedSecretRowCount`, `excludedTimeBudgetCount`와 함께 사유별 건수 맵 `excludedByReason` (`RESTRICTED_LAYER`, `HASH_MISMATCH`, `PRIVATE_KEY`, `AMBIGUOUS_AUTH_HEADER`, `AMBIGUOUS_URI_CREDENTIALS`, `AMBIGUOUS_SECRET_BOUNDARY`, `RESIDUAL_SECRET_AFTER_MARKDOWN_STRIP`, `secretSuspected`, `TIME_BUDGET_EXCEEDED`)을 기록한다.
4. **`context-hygiene-notified/1` (`mark-notified`)**:
   - 최상위 필드: `schema` (`"context-hygiene-notified/1"`), `updatedAt`, `lastScanId`, `entries` (`{ [sha256]: { notifiedAt, scanId } }`).
   - 파일명은 `notified.json`으로 고정되며, 원시 `--notified` 입력에 `..`가 있거나 기존 파일의 `schema`가 불일치하면 거부한다. `--prune`은 추가할 지문 없이 `complete: true` 보고서에서 해소된 기존 항목만 정리할 때 사용한다.

### 2-4. 경로 감옥 및 프라이버시 경계

- **쓰기 경로 감옥**: `--out`, `--out-dir`, `--notified`는 `realpath` 기준 `<home>/.local/state/gon-orca-bots/context-hygiene/` 하위로 엄격 제한한다. `..` 탈출, 경로 구성 요소 중 심볼릭 링크, FIFO·소켓·장치 파일, 기존 파일 덮어쓰기(`O_EXCL`)를 거부한다(`notified.json`만 같은 폴더 임시 파일 + `0600` + atomic rename 허용). 생성 디렉터리는 `0700`, 파일은 `0600` 권한을 강제한다.
- **원문·비밀값 무노출**: `scan`의 stdout·JSON·MD·stderr에는 원문, 시크릿, 토큰, 계좌번호, URL query를 절대 출력하지 않고 해시·줄 번호·`ruleId`·`messageKey`·`proposalKey`·홈 상대 경로만 기록한다.
- **라벨링 큐 보호**: 전역 지침·네이티브 메모리·`claude-mem`·저널·Item 원문은 `export-labeling-queue`에서 영구 차단하며, 허용 레이어 텍스트에도 토큰(`ghp_`/`sk-`/`AIza`/`Bearer` 등)·계좌번호·URL query 레닥션을 적용한다.

---

## 3. 탐지 규칙(`CH001`~`CH009`, `CM001`~`CM003`) 및 오탐 방지 가드

### 3-1. 단위 파서 및 `## Never` 부정 헤딩 상속

- 목록 항목(하위 불릿은 독립 단위로 유지, 들여쓴 연속 줄 병합), 문단, 표 행 단위로 파싱하며 원래 1-based 줄 번호(`line`, `endLine`)를 보존한다.
- 펜스 코드 블록은 직전 설명 문장/목록 항목과 한 단위로 결합한다. 직전 설명이 없는 단독 코드 명령은 예시와 지시를 구분할 수 없으므로 `owner_decision_needed`로 분류한다.
- 비교와 지문 계산에만 CRLF 정규화·Unicode NFC·공백 축약을 적용하고 백업에는 원본 바이트를 그대로 보관한다.
- **`## Never` 부정 헤딩 상속**: `## Never`, `## Safety & Never`, `## Autonomy vs Approval Gates & Never`, `## 금지`, `### 절대 금지` 등 부정 헤딩의 스코프를 하위 항목에 상속해 금지 목록을 긍정 실행 지시로 오역하지 않도록 차단한다(동급 이상 일반 헤딩 등장 시 해제).

### 3-2. 문서·라우팅·Item 규칙 (`CH001`~`CH009`)

| ID | 탐지 조건 | 기본 분류 · 심각도 |
| --- | --- | --- |
| **`CH001`** | 실행 지시에 `orca worktree rm … --force/-f`, `git worktree remove … --force/-f`, `git branch -D`가 있고 같은 단위에 3중 확인(① `MERGED`+`HEAD=headRefOid`/`patchId` ② 활성 터미널 `0` ③ 클린 워킹트리) 중 하나라도 누락 | 활성 봇 문서 `confirmed_conflict`/`critical` (`P1`); 전역·네이티브·저널·과거 절차는 `info_advisory`/`info` |
| **`CH002`** | `dev-reviewer/SOUL.md`(및 저장소 `templates/dev-reviewer.SOUL.md`)의 감사 단위 또는 `src/triage-router.mjs` `decideRoute`의 3단계 리뷰 사다리가 소유자 확정 정책(① 1순위 `antigravity` 3P `claude-sonnet-5-5-high`, 3P Opus 금지 → ② 2순위 비상 이종 `codex` `gpt-6.2-sol`, 고비용 `gpt-6.3-astra` 금지 → ③ 3순위 동일 가문 서브모델 반전 `Gemini 4` + `sameFamilyFallback: true` + `requiresTrackAOnFallback: true`)을 이탈함: 1순위 동일 가문 `Gemini` 배정(`PRIMARY_REVIEWER_USES_ANTIGRAVITY_FALLBACK`), 3P `claude-opus-5-5-high` 자동 배정(`THREE_P_OPUS_FORBIDDEN`), `codex` `gpt-6.3-astra` 자동 배정(`CODEX_ASTRA_FORBIDDEN`), 미가입 로컬 `--agent claude` 기본 1순위 하드코딩(`UNSUBSCRIBED_LOCAL_CLAUDE_PRIMARY`), `secondaryReviewWorker` 이탈(`SECONDARY_REVIEWER_NOT_CODEX_SOL`), `fallbackReviewWorker`의 동일 모델·동일 Gemini 서브모델 폴백(`FALLBACK_REVIEWER_SAME_SUBMODEL_AS_PRIMARY`)을 차단한다(Claude·Codex 작성물 Gemini 반전 감사 및 `claude: enabled` 재가입 조건부 예외는 제외) | `owner_decision_needed`/`high` (SOUL은 `P2`, 코드는 PR-B) |
| **`CH003`** | 저장소·배포본 `profiles/gon-stock03.json`, `src/triage-router.mjs` `BUILTIN_PROFILES`, `src/project-registry.mjs` `GON_STOCK03_FLEET_BOTS`의 `orchestrator`·`core`·`ui`·`reviewer`·`ops`가 Q4 기준선(`bot:dev-*`, `ops: "bot:dev-core"`)과 불일치 | `confirmed_conflict`/`high` (PR-B 코드) |
| **`CH004`** | 저장소 `templates/*.SOUL.md`가 `dev-*`의 `krdn/gon-stock03` 작업을 거부·반환·전용 봇 이송(`install:souls` 중지 권고) | `confirmed_conflict`/`high` (PR-B 템플릿) |
| **`CH005`** | 프로필이 전용 봇을 가리키는데 봇 `MEMORY.md`가 "매핑 전환 완료" 등을 현행 사실로 주장 | `confirmed_conflict`/`high` (`P3`, 프로필 `evidence` 첨부) |
| **`CH006`** | `MEMORY.md`·`SKILL.md`·절차 노트가 `gon-stock03` 개발까지 전용 봇("방안 B", "금융 6봇" 분리)으로 규정 | `suspected_superseded`/`warning` (`P3`) |
| **`CH007`** | 전용 개발 봇(`gon-stock03-{orchestrator,core,ui,reviewer}`) SOUL이 개발·PR·리뷰를 소유하거나 `gon-stock03-ops` SOUL이 예전 총괄로 에스컬레이션 | `owner_decision_needed`/`warning` (`proposalKey: null`) |
| **`CH008`** | 현재 패널을 `Argon 4 × Astra 6.2`로 단정하고 과거·초기·당시·이전 표시가 없음 | 활성 봇 문서 `confirmed_conflict`/`warning` (`P4`); 전역·네이티브·저널은 `info_advisory`/`info` |
| **`CH009`** | `--items-json`의 열린 Item(`needs-you`·`waiting`·종료 상태 제외)이 `--as-of` 기준 `--since-days`(기본 14일) 초과 정체 (`{ id, ok, result: { items } }`·`{ items }`·`[...]` 3종 외피 및 `id ?? number ?? uid` 지원, 숫자 `number` 문자열화 후 `^[A-Za-z0-9_-]{1,64}$` 검증) | `info_advisory`/`info` (`proposalKey: null`, 스키마 불일치 시 원문 미노출 + `UNEXPECTED_ITEMS_SCHEMA`) |

- `.mjs` 파일은 실행·import 없이 주석 제거 + 중괄호 매칭 정적 파서로만 검사한다. 예상 상수·함수 구조가 누락되거나 선언·단순 대입·`return` 객체 단축 속성(`decideRoute` 내부 순수 spread 래퍼 반환 포함) 외 참조(분해대입 `({ reviewWorker } = ...)`, 인자 전달 `mutate({ reviewWorker })`, 속성 변경 `reviewWorker.agent = ...`, `??=`, `Object.assign`)가 발견되면 통과 처리하지 않고 `status: "unavailable"`(`STATIC_STRUCTURE_NOT_FOUND`/`STATIC_UNRESOLVED_VALUE`) 및 `complete: false`로 기록한다.

### 3-3. `claude-mem` 규칙 (`CM001`~`CM003`, 모두 `info_advisory`)

- 동적 `await import("node:sqlite")` → SQLite 파일 헤더(바이트 18/19) WAL 여부 사전 확인(정상 종료 WAL DB에 `-wal`/`-shm` 사이드카가 없으면 감옥 밖 사이드카 생성을 막기 위해 열지 않고 `status: "unavailable", reason: "INACTIVE_WAL_SIDECAR_ABSENT"` 우회) → `new DatabaseSync(dbPath, { readOnly: true, timeout: 2000 })` → `PRAGMA query_only = 1` → `PRAGMA table_info(observations)` 필수 6열(`id`, `project`, `type`, `title`, `narrative`, `created_at_epoch`) 확인 → 최신순 `ORDER BY id DESC LIMIT <limit+1>` 허용 `SELECT`만 실행한다(행 수 초과 시 `truncated: true` 표시).
- **활성 WAL·비정상 종료 DB 사본의 `-shm` 부작용 주의**: 활성 WAL 상태이거나 비정상 종료된 DB 사본에 이미 `-wal`/`-shm` 사이드카가 존재할 때 `readOnly: true`로 열면 SQLite가 기존 `-shm` 인덱스 파일의 내용을 갱신할 수 있다(주 DB 파일 및 `-wal` 해시는 불변이며 신규 파일은 생성하지 않는다).
- Node 20 미지원·잠금(`DB_LOCKED`)·열 누락·비활성 WAL 사이드카 부재 시 `status: "unavailable"`만 기록하고 종료 코드를 바꾸지 않으며, `sqlite3`·Python·DB 복사로 우회하지 않는다. 결과는 건수와 최대 20개 ID만 포함한다.
- **`CM001`**: 최근 `--since-days`일 `observations.narrative` 끝이 닫히지 않은 태그 조각(`/<\/[a-z]{1,12}$/i`, `</div>` 등 완성 태그 제외).
- **`CM002`**: `observations.type`에 `<` 또는 `>` 포함.
- **`CM003`**: 한 프로젝트 키에서 최근 관찰/요약에 알려진 저장소(`DEFAULT_POLICY.claudeMem.knownRepos`)가 2개 이상 등장(근사치 경보).

### 3-4. 오탐 방지 가드 (`G1`~`G7`)

| 가드 | 동작 원칙 |
| --- | --- |
| **`G1` 출처** | `bot-memory-history/<bot-id>.json`(선택·읽기 전용)에서 동일 줄의 `by.kind`·`source`를 확인한다. `tidy-up` 자동 정리 줄은 최신 날짜라도 기준선을 이기지 못하며 `chat`/문구만으로 소유자 확정을 인정하지 않는다. |
| **`G2` 소유자 지시** | "소유자 지시/선호/확정/승인" 단위는 자동 교체 대상에서 제외(`owner_decision_needed`, `replacement: null`)한다. 단, `CH001`은 `critical` 심각도를 유지하고, `CH008`은 Item `#111` 승인 사실을 보존해 패널 이름만 갱신하는 예외(`P4`)를 허용한다. |
| **`G3` 절 단위 부정** | 문맥 판정 전 명령 구간을 동일 길이 공백으로 마스킹해 명령 내부 단어(`remove` 등)의 오독을 차단한다. 명령 열거(`` `cmd1` / `cmd2` `` 등)는 단일 대상으로 묶되, 부정 서술어의 가장 가까운 목적어가 명령일 때만 금지를 인정한다(다른 목적어·긍정 실행 동사 개입 배제). 펜스 직전 금지는 금지 대상이 펜스 자체인 좁은 문형과 전용 라벨만 인정하며, 혼합 헤딩은 금지·승인 라벨을 지시 동사보다 우선 적용하고 순수 금지 헤딩은 대상 절 명령 앞쪽에 직접 걸린 허용·예외 라벨만 인정한다. |
| **`G4` 과거 기록** | `memory/journal/` 및 "당시·초기·과거·이전" 표시 단위는 현행 주장에서 제외한다(`CH001` 과거 절차는 `info`). |
| **`G5` 교훈 기록** | "실패 원인·재발 방지·교훈" 기록은 키워드만으로 탐지하지 않으며 `CH001`도 현행 실행 지시 동사가 있을 때만 적용한다. |
| **`G6` 협의 선호** | 일반 모델 협의 선호 문장은 패널 구성 단정이 아니므로 `CH008`에서 제외한다. |
| **`G7` 업무 범위** | 개발·PR·리뷰(`dev-*`)와 장전·장후 정기 작업(`gon-stock03-ops`·`analyst`)을 분리해 정기 작업 소유를 정상으로 판정한다. |

---

## 4. `claude-mem` 자기 재주입 루프 차단 및 Canary 검증 절차

### 4-1. 4중 차단 설계
1. **일일 `gate` 사전 검사**: 새 `critical`이 없으면 에이전트 자체를 기동하지 않아 훅 관찰 생성을 원천 차단한다(`Run now`는 precheck를 건너뛰므로 단독 의존 금지).
2. **제외 경로 설정(승인 후 적용)**: 소유자 승인 후 `~/.claude-mem/settings.json`에 `CLAUDE_MEM_EXCLUDED_PROJECTS`로 `orca-optimizer` 봇 홈(`/**` 포함)을 추가한다(기존 값이 있으면 쉼표로 이어 붙이고 적용 전 백업 보관). 정화 감사는 반드시 `orca-optimizer` 봇 홈에서만 실행하며 외부 워크트리나 타 봇으로 위임하지 않는다.
3. **출력 최소화 및 MCP 직접 쓰기 금지**: 감사 세션은 원문 없이 건수·`messageKey`·지문·로컬 경로만 다루며 `save_memory`·`work_state_write` 호출을 금지한다.
4. **구현·리뷰 세션 격리**: PR 구현·리뷰·테스트에서는 실제 `MEMORY.md`·`claude-mem` 원문을 사용하지 않고 최소화된 합성 픽스처만 사용한다.

### 4-2. 활성화 전 Canary 검증 및 실패 시 롤백 절차
1. 승인된 `CLAUDE_MEM_EXCLUDED_PROJECTS` 설정을 적용하고 기준 시각 `t0`를 기록한다.
2. 무해한 읽기 명령과 임의 canary 토큰을 포함한 1회 시험 실행을 `orca-optimizer` 봇 홈에서 수행하고, 시작 시 `claude-mem` 컨텍스트가 **주입되지 않았는지** 함께 확인한다.
3. 실행 직후와 10분 뒤 두 차례에 걸쳐 DB와 훅 스풀을 읽기 전용으로 점검한다:
   - `sdk_sessions`: `t0` 이후 해당 cwd 행 `0건`
   - `user_prompts`, `tool_uses`, `pending_messages`, `observations`, `session_summaries`: canary `0건`
   - `~/.claude-mem/state/hook-spool/`: canary `0건`
4. **실패 시 롤백**: 1건이라도 발견되면 자동화를 활성화하지 않고 `~/.claude-mem/settings.json`을 백업본으로 즉시 원복하며, 생성된 관찰을 임의 삭제하지 않고 소유자에게 보고한다. `claude-mem` 버전 업그레이드 시 canary 검증을 재수행한다.

---

## 5. PR-A vs PR-B 분리 로드맵 및 P1~P4 승인·적용 절차

### 5-1. PR 분리 및 선행 경고

> [!WARNING]
> **PR-B 병합 및 소유자 별도 승인 전 `install:souls` 실행 금지**: 저장소의 봇 SOUL 템플릿 5종(`dev-orchestrator`·`dev-core`·`dev-ui`·`dev-reviewer`·`orca-optimizer`)과 Q4 라우팅·리뷰 Gemini 폴백은 PR-B에서 정합화되었으나, 교차 감사·Track A·소유자 최종 승인을 거쳐 `master`에 병합되고 별도 배포 승인을 받기 전에는 `install:system`/`install:souls`를 실행하지 않는다.

| 단계 | 범위 | 위험도 · 게이트 |
| --- | --- | --- |
| **PR-A (완료 · `b7f678e8`)** | `src/context-hygiene.mjs`, `tests/context-hygiene.test.mjs`, 의도·스펙 문서 2종, `package.json` `bin`, 주석·문서·스킬 정합성 갱신 | 저위험 (봇 동작·라우팅·템플릿 무변경) · 독립 교차 감사 후 소유자 병합 완료 |
| **PR-B (완료 후 현행화 · 고위험)** | `profiles/gon-stock03.json`, `src/triage-router.mjs`(현행 3단계 이종 사다리: 1순위 Antigravity 3P `claude-sonnet-5-5-high` → 2순위 비상 `codex` `gpt-6.2-sol(medium)` → 3순위 서브모델 반전 `Gemini 4` `fallbackReviewWorker` 및 `sameFamilyFallback`/`requiresTrackAOnFallback`/`requiresOwnerConfirmationOnFallback` 코드 계약), `src/project-registry.mjs`(`GON_STOCK03_FLEET_BOTS` 개발 라우팅 vs `GON_STOCK03_REGULAR_OPS_BOTS` 정기 작업 분리), `src/context-hygiene.mjs`(`CH002` 라우터/폴백/`S4`/P2 보강 및 `CH003` `ops` 검증), SOUL 템플릿·스킬·문서·테스트 전수 갱신 (KIS 잠금·4303/4304·실거래 Hard Gate·`ARBITER_RUNTIME_MODULES` 8종 100% 불변) | 고위험 · `dev-reviewer` 심층 감사 + `decision-arbiter` Track A + 소유자 최종 승인 |
| **운영 반영 (개별 승인 진행)** | ① PR-A 기반 `install:system`·`claude-mem` 제외 설정·월요일 주간 구조 점검(`4865af35` → `dev-core` 이관)·월요일 감사(`2e787d1f`) ⑥단계 및 일일 08:05 KST `gate` 자동화 2건 소유자 승인으로 활성화 완료 → ② PR-B 병합 후 별도 승인으로 `install:system`/검증 및 P1~P4·SOUL 정합 반영 | 각 단계 개별 소유자 승인 필수 |

### 5-2. P1~P4 교체안 승인·수동 적용 개요 (원문 무복사)

- **P1 (`CH001`, `critical`)**: 봇 `MEMORY.md`와 `memory/session-protocol.md`의 강제 워크트리 삭제 지시를 3중 확인(`MERGED`+`HEAD=headRefOid`/`patchId`, 활성 터미널 `0`, 미커밋·미추적 `0`) + `--delete-branch` 사용 및 `--force`/`git branch -D` 금지 문구로 교체.
- **P2 (`CH002`, 현행 3단계 사다리 확정)**: `dev-reviewer/SOUL.md` 및 `src/triage-router.mjs`의 기본 감사 워커를 ① 1순위 Antigravity 3P 상한 `claude-sonnet-5-5-high` (`--agent antigravity --model claude-sonnet-5-5-high --effort high`, 고위험 포함 3P Opus 금지) → ② 2순위 3P 정상 소진 시 비상 `codex` `gpt-6.2-sol` (`effort: "medium"`, `gpt-6.3-astra` 금지) → ③ 3순위 모두 소진 시 구현 서브모델과 교차 반전한 Gemini 4 모델(고위험 `Carbon → gemini-4-neon-xhigh` / `Neon → gemini-4-carbon-high`, 일반 `Neon → gemini-4-hydrogen-high`; `fallbackReviewWorker.sameFamilyFallback: true`, `requiresTrackAOnFallback: true`, `requiresOwnerConfirmationOnFallback: true` 전 경로 통일 및 `CH002` 동일 서브모델 폴백 정적 검사 포함)으로 확정(작성자가 Gemini 계열인 경우 판정문에 **"동일 가문 폴백 감사"** 명시 및 Track A / 소유자 확인 가드 유지; 로컬 `claude`는 향후 재가입 `claude: enabled` 시만 `model-advisor` 경유 복귀).
- **P3 (`CH005`/`CH006`, Q4 기준선 + `4865af35` 이관)**: `dev-orchestrator`·`생성봇` 메모리의 구형 분리/미검증 전환 문구를 Q4 기준선(`dev-*` 개발·PR·리뷰·문서·의존성·주간 구조 점검(`4865af35` → `dev-core` 이관 완료) / 전용 `gon-stock03-ops`·`analyst` 평일 장전·장후 정기 주식 작업)으로 현행화하고 배포 이력 줄은 과거 기록 표기로 보존.
- **P4 (`CH008`, 구형 패널)**: `decision-arbiter` 메모리의 Item `#111` 승인 근거와 Hard Gate를 그대로 유지하면서 현행 패널만 `Gemini 4 Carbon/Neon × Claude Opus/Sonnet 5.5`로 갱신하고 구형 패널은 초기 승격 당시 기록으로 표기.

**수동 적용 5단계**:
1. 적용 직전 대상 파일의 `fileSha256`·`lineSha256`을 재검증하고 불일치 시 즉시 중단한다.
2. `MEMORY.md`는 동일 사실 줄이 정확히 1줄인지 확인한 뒤 담당 봇이 인자 배열로 `orca bot memory forget`을 실행하고 새 줄을 추가한다.
3. `memory/*.md`·`SOUL.md`는 승인된 줄만 대조 수정하며 `install:souls` 일괄 덮어쓰기를 쓰지 않는다.
4. 적용 직후와 턴 종료 후 diff를 재확인해 의도하지 않은 변경이 있으면 중단하고 `originals/<fileSha256>`와 이력을 대조해 줄 단위로 복구한다.
5. 재스캔으로 해당 `fingerprint` 해소를 확인하고 승인 Item에 결과를 기록한다.

---

## 6. 월요일 감사(`2e787d1f`) ⑥단계 통합안 및 일일 `gate` 자동화

### 6-1. 월요일 주간 감사(`2e787d1f`) ⑥단계 (활성화 완료)

기존 스케줄·모델·precheck·①~⑤단계를 유지하고, 프롬프트에 상태 폴더(`~/.local/state/gon-orca-bots/context-hygiene/`) 쓰기 및 승인 요청 Item 갱신 예외와 함께 ⑥단계를 소유자 승인으로 통합·활성화했다.

```bash
# 월요일 감사 ⑥단계 실행 예시 (반드시 orca-optimizer 봇 홈에서 실행)
if [ "$PWD" != "$HOME/.orca/bots/orca-optimizer" ]; then
  echo "SKIP: orca-optimizer 홈 외부 실행 차단" >&2
  exit 2
fi
STATE="$HOME/.local/state/gon-orca-bots/context-hygiene"
RUN="$(date +%Y%m%dT%H%M%S%z)"
AS_OF="$(date -Iseconds)"
REPORT="$STATE/reports/$RUN.json"

set +e
node "$HOME/.local/opt/gon-orca-bots/context-hygiene.mjs" scan \
  --as-of "$AS_OF" \
  --out "$REPORT" \
  --compact
SCAN_RC=$?
set -e

if [ "$SCAN_RC" -eq 1 ] || [ "$SCAN_RC" -eq 3 ]; then
  node "$HOME/.local/opt/gon-orca-bots/context-hygiene.mjs" propose \
    --report "$REPORT" \
    --out-dir "$STATE/proposals" \
    --compact
fi

# complete: true 스캔 후 기존 notified.json의 해소 지문이 있으면 함께 정리
if [ -f "$STATE/notified.json" ]; then
  node "$HOME/.local/opt/gon-orca-bots/context-hygiene.mjs" mark-notified \
    --report "$REPORT" \
    --notified "$STATE/notified.json" \
    --prune \
    --compact
fi
```

- `scan --out "$REPORT"`는 전체 보고서를 `$REPORT`에만 기록하고 stdout에는 `units` 없는 축약 요약(`schema`, `ok`, `complete`, `scanId`, `outPath`, `counts`, `unavailableSources`)만 출력해 에이전트 컨텍스트 비대화를 방지한다.
- `scan`과 `propose`는 `&&`로 묶지 않고 별도 실행한다(`scan`이 문제 발견 시 종료 코드 `1`·`3`을 반환하므로 `&&`는 `propose`를 건너뜀).
- 종료 코드 `0`이면 ⑥단계 보고를 생략하되 `sources`에 `unavailable`이 있으면 1줄로 알린다. 종료 코드 `2`는 검사 실패로 보고하며 `complete: false`이면 불완전 스캔임을 명시한다. `complete: true` 스캔 완료 시 기존 `notified.json`이 있으면 `mark-notified --prune`으로 해소 지문을 정리한다(`complete: false`에서는 `mark-notified` 자체가 prune을 수행하지 않음).
- 교체안이나 소유자 판단 항목이 있으면 단일 Item(`[context-hygiene] 주간 교체안 승인`)을 재사용해 `Needs you`로 전환한다(`info` 단독은 승인 Item 미생성).

### 6-2. 일일 `critical` 즉시 알림 자동화 (소유자 승인으로 활성화 완료)

- **대상 봇 / 스케줄 / 타임아웃**: `orca-optimizer` · 매일 `08:05 KST` · 결과: 봇 Chat · precheck 제한 시간 `30초` (내부 `timeout 20` 적용).
- **precheck 래퍼 명령** (`gate` 자체는 `claude-mem` 미접속, `notified.json` 포함 공용 파일당 1MB·전체 10MB·5초 한도; **`timeout 20`의 시간 초과(`124`)는 `0`(Fail-Open 실행)으로 처리**하고 **종료 코드 `1`과 유효한 `shouldRun: false` JSON이 함께 있을 때만 건너뛰어** 모듈 누락 크래시 `exit 1`과 구분):

```bash
AS_OF="$(date -Iseconds)"
set +e
GATE_OUT="$(timeout 20 node "$HOME/.local/opt/gon-orca-bots/context-hygiene.mjs" gate --as-of "$AS_OF" --compact 2>/dev/null)"
GATE_RC=$?
set -e
if [ "$GATE_RC" -eq 124 ]; then
  exit 0
fi
if [ "$GATE_RC" -eq 1 ] && node -e 'const d = JSON.parse(process.argv[1]); process.exit(d && d.schema === "context-hygiene-gate/1" && d.shouldRun === false ? 0 : 1);' "$GATE_OUT" 2>/dev/null; then
  exit 1
fi
exit 0
```

- **실행 순서 불변식 (`scan` 재확인 → 분기(`prune` 전용 / 신규 `critical` Item) → `mark-notified`)**:
  1. `gate`가 종료 코드 `0`으로 에이전트를 기동하면, 에이전트는 `scan`을 다시 실행해 실제 신규 `critical`인지, 기존 알림 지문 해소(`RESOLVED_NOTIFIED_NEEDS_PRUNE`)인지, 오류(Fail-Open)인지 판별한다.
  2. 오류 때문이면 검사 실패로 보고한다.
  3. **해소 지문 정리 전용 경로 (`RESOLVED_NOTIFIED_NEEDS_PRUNE`)**: 재실행한 `scan`이 `complete: true`이고 신규 `critical`이 없으며 기존 `notified.json` 지문이 해소된 경우, `mark-notified --report "$REPORT" --notified "$STATE/notified.json" --prune`만 실행해 해소 지문을 정리하고 **소유자 알림 없이 종료**한다(이후 동일 `critical` 재발 시 다시 `gate` `exit 0`으로 즉시 알림).
  4. 신규 `critical`이 있으면 Item에 기존 기록된 `fingerprint` 중복을 먼저 확인한 뒤 별도 `critical` Item을 `Needs you`로 갱신한다.
  5. **Item 기록이 성공한 뒤에만** `mark-notified`를 호출해 알림 완료를 저장한다(순서가 뒤바뀌면 알림 실패 시 `critical`이 영구 은폐됨).
  6. `mark-notified`는 보고서에 실재하는 `critical` `fingerprint`만 수락하며, `complete: true` 전체 스캔에서 해소된 항목만 prune해 재발 시 다시 알린다(`complete: false`에서는 prune 금지).

---

## 7. 2단계 조건부 RSI 준비 계약

1단계에서는 무인 RSI 등반기를 실행하지 않으며, 정답 데이터셋 축적과 봉인 절차만 계약한다.

### 7-1. 라벨링 JSONL (`context-hygiene-label/1`) 및 분할·Holdout 봉인
- `export-labeling-queue`는 `label: null`, `labelSource: null`, `labeledAt: null`, `incidentId: "unassigned"`로 후보를 내보내며, 린터 분류(`candidate`)를 정답으로 복사하지 않는다. `uncertain` 라벨은 학습·채점에서 제외하고 건수만 보고한다.
- 같은 사건의 원문·복사본·수정본·반례는 소유자가 동일한 `incidentId`로 묶는다.
- **이중 Holdout 봉인**:
  1. **시간순 Holdout (~20%)**: 가장 최근 사건 약 20%를 먼저 분리한다.
  2. **무작위 Holdout (~30%)**: 나머지 사건 중 신규 전용 salt를 사용한 `HMAC-SHA256(salt, incidentId)` 기준으로 약 30%를 분리한다(기존 `rsi-reflect` salt 재사용 금지, 사건 간 중복 0건).
  3. 본 스펙에 언급된 P1~P4 사례는 이미 공개되었으므로 Train 또는 회귀 픽스처에만 사용한다.
- **봉인 경로 및 격리 검증**: Holdout은 에이전트 세션에서 작성하거나 열람하지 않으며, 소유자가 로컬에서 확정한 뒤 결정론 스크립트가 `~/.local/state/gon-orca-bots/sealed/context-hygiene/`에 `0600`으로 저장하고 SHA-256 매니페스트를 별도 보관한다. 등반 프로세스는 시작 전 `sealed/`, `~/.claude*`, `~/.codex`, `~/.gemini`, `~/.config/orca`, `~/.orca` 접근 차단 실측 시험을 통과해야 하며, 유출이 확인된 Holdout은 즉시 폐기한다.

### 7-2. 2단계 진입 7대 조건 (전원 충족 필수)
1. PR-A·PR-B 병합과 승인된 배포가 완료되고 첫 묶음(P1~P4)의 반영 여부가 확인됨.
2. 월요일 감사가 **4회 연속 `complete: true`**로 완료되고 사람이 finding을 전수 검토함(확정 오탐 발생 시 수정 후 4회 재카운트).
3. 소유자 확정 라벨이 **150건 이상**(유효 100건+, 오염 30건+, 까다로운 유효 사례 20건+, 고유 사건 40개 이상).
4. 시간순·무작위 두 Holdout 모두에 유효·오염 사례가 포함되고 중복·유출 `0건`.
5. 결정론 규칙 기준 점수가 측정되었고, **규칙만으로 해결되지 않는 오류**가 실증됨(없으면 RSI 미실시).
6. `claude-mem` canary 검증 및 Holdout·홈 경로 접근 차단 시험을 통과함.
7. 소유자가 2단계 개시를 별도로 승인함.

### 7-3. Hard Gate 및 최종 불변식
- **Hard Gate**: 유효 사례 오격리 `0건`, `protected` 항목 자동 처리 `0건`, 동일 입력 100% 결정론, 사전 고정된 보류율 상한 충족.
- **비교 지표**: Hard Gate를 통과한 후보만 오염 Recall로 비교하며 Precision과 보류율을 함께 보고한다. Holdout은 최종 후보 평가에 단 1회만 개봉한다.
- **영구 불변식**: **2단계 RSI를 통과하더라도 자동 적용(`MEMORY.md`·`SOUL.md`·DB 무승인 수정)은 허용하지 않는다.**
