# Spec: `생성봇` 특수 자동화 봇·봇 그룹 팩토리 확장 — V1

- **작성 기준**: `krdn/gon-orca-bots` `v2.1.2`, Node.js `>=20.0.0`, 외부 npm 의존성 `0개`
- **작성 일자**: `2026-12-16 (KST)`
- **의도 선언문**: [special-bot-factory.md](../intent/special-bot-factory.md)
- **핵심 대상 파일**: [multi-bot-factory.SKILL.md](../../templates/multi-bot-factory.SKILL.md) · `templates/bot-factory.SOUL.md` *(신규)* · [install.mjs](../../scripts/install.mjs) · `tests/special-bot-factory.test.mjs` *(신규)*

---

## 0. 명시적 전제 (Assumptions)

구현 전 아래 5가지 전제를 먼저 고정한다. 맞지 않는 항목이 있으면 스펙 승인 단계에서 바로 교정한다.

1. 기존 Orca 봇 이름 `"생성봇"`(`STANDARD_CORE_BOTS[0]`)과 스킬 이름 `multi-bot-factory`는 그대로 유지하며, 신규 표준 SOUL 템플릿 파일명은 기존 템플릿 관례(ASCII kebab-case)를 따라 `templates/bot-factory.SOUL.md`로 둔다.
2. 일반 `npm run install:system` 실행 시 기존 `~/.orca/bots/<생성봇>/SOUL.md`는 덮어쓰지 않고 `skills/multi-bot-factory/SKILL.md`만 동기화한다. `bot-factory.SOUL.md` 반영은 소유자 승인 후 `npm run install:souls`(`--apply-souls`) 또는 신규 장비 최초 설치 시에만 적용한다.
3. `templates/multi-bot-factory.SKILL.md`는 RRSI 압축 게이트 80% 포화선(`9,830B` / `200줄`) 미만으로 유지해 컨텍스트 비대화와 압축 게이트 위반을 원천 차단한다.
4. 특수 봇 그룹의 기본 협업 구조는 **대표 1봇(단일 작업 지시 창구) + 역할별 하위 봇 1-3개**이며, 봇 간 통신은 기존 `orca orchestration send` 규약을 기본으로 한다(구현 전 `orca bot create --help`로 네이티브 그룹 플래그 지원 여부를 확인해 호환 안내).
5. `생성봇`이 외부 GitHub 저장소·오픈소스 도구를 분석할 때는 읽기 전용 정적 조회(문서·구조·소스 열람)만 수행하며, 비신뢰 외부 저장소의 코드를 로컬에서 임의 실행하지 않는다.

---

## 1. Objective (목표 및 운영 설계)

기존 소프트웨어 개발용 다중 봇 팩토리(`생성봇`)에 **특수 임무 자동화 봇·봇 그룹 설계·발행 트랙(Track 2)**을 추가한다. 사용자는 슬래시 명령이나 별도 설정 위치를 외우지 않고 `생성봇` 채팅 한 곳에서 외부 저장소 분석 요청이나 독창적 도메인 과제를 던져 목적 특화 봇·봇 그룹을 생성한다.

### 1.1 2-Track 라우팅 구조 (기존 Q4 개발 봇과 충돌 방지)

| 트랙 | 입력 요청 성격 | `생성봇` 처리 방식 |
| --- | --- | --- |
| **Track 1: 소프트웨어 개발 온보딩** *(기존 유지)* | 일반 웹·백엔드·CLI 저장소의 개발·PR·리뷰·CI·문서 자동화 | 기존 Q4 공용 개발 4봇(`dev-orchestrator`, `dev-core`, `dev-ui`, `dev-reviewer`)을 `--chat new` + `[<slug>]`로 재사용하고 저장소 허용목록(`in=github:...`) 온보딩만 안내한다. 동일 역할 개발 봇은 중복 생성하지 않는다. |
| **Track 2: 특수 임무 자동화 봇 · 봇 그룹** *(신규)* | ① 외부 GitHub 저장소·도구·방법론 분석 기반 봇화 ② 독창적 연구·시각화·주기적 점검·도메인 운영 자동화 | 임무 특성에 맞춰 **단일 봇 또는 2-4봇 소규모 봇 그룹**을 설계하고, 1턴 안에 **핵심 설계표 + `orca bot create --offer` 카드**를 함께 제시한다. |

### 1.2 Track 2 입력 유형 2종 및 단일 봇 vs 봇 그룹 판정 기준

1. **입력 유형별 분석 절차**:
   - **Type A (외부 저장소·프레임워크 분석형)**: 외부 URL·문서·핵심 파일만 읽기 전용으로 정적 분석해 ① 핵심 방법론·점검/실행 절차 ② 필요한 로컬 도구·의존성 ③ 안전·격리 요건을 추출해 생성할 봇의 `SKILL.md`/`--does` 초안으로 변환한다.
   - **Type B (창의적·도메인 임무형)**: 목표·데이터 출처·산출물 형식(예: `::orca-visual` HTML 시각화, 정기 리포트, 실험 프로토타입)을 첫 원리에서 역할 분해해 봇/그룹 워크플로로 설계한다.
2. **단일 봇 vs 봇 그룹 판정 규칙**:
   - **단일 봇 (기본 우선)**: 직렬 파이프라인(수집 → 분석 → 시각화/보고)이나 단순 주기 점검은 1개 봇으로 설계해 토큰·관리 비용을 최소화한다.
   - **2-4봇 소규모 봇 그룹**: 서로 다른 사고 관점이나 교차 검증(예: 탐색·생성 × 적대적 비평, 스캔 × 원인 분석/패치 초안), 또는 실행·보고의 명확한 병렬 분담이 필요한 경우에만 구성한다. 이때 **대표 1봇**을 단일 작업 지시 창구로 지정한다.

### 1.3 영구 절대선 2개 및 3단계 자율 권한 모델 (기본 `L2`)

모든 특수 봇·봇 그룹의 `--does`·`SOUL.md`에는 아래 **영구 절대선 2개**와 **선택된 자율 등급(`L1`/`L2`/`L3`)**을 명시한다.

- **영구 절대선 ① (외부 무단 스캔·공격 차단)**: 소유자 허용 대상 목록(Allowlist: 내 GitHub 저장소, 로컬 환경, `192.168.0.5`) 밖의 타인 소유 호스트·도메인·서비스에 대한 능동 스캔, 취약점 탐색, 공격성 요청을 영구 금지한다.
- **영구 절대선 ② (`gon-stock03` 실거래·원장 경계)**: `/tmp/gon-stock03-kis.lock`, 실거래 주문, `4303`/`4304`, SQLite 원장 쓰기는 소유자의 명시적 `L3` opt-in 승인 없이는 영구 금지한다(시세·리플레이 데이터 읽기, 백테스트, 그래프 시각화는 허용).

| 자율 등급 | 허용 범위 | 권장 용도 | 승인 게이트 |
| :---: | --- | --- | --- |
| **`L1` (관찰·연구 자율)** | 데이터 읽기, 분석, 시뮬레이션, `::orca-visual` 인라인 시각화, 보고서 작성 | 순수 리서치, 시황·문서 요약, 읽기 전용 브리핑 봇 | 파일·코드 수정 및 능동 실행 시 소유자 승인 |
| **`L2` (내 소유 자산 자율 · 기본 권장값)** | 소유자 Allowlist(내 저장소, 로컬, `192.168.0.5`, 자식 워크트리) 안에서 능동 점검, 실험 스크립트 실행, 상태 기록, 수정 초안(Draft PR) 작성 | 주기적 내 서버·저장소 보안 점검 봇, 실험 코드·그래프 프로토타입 봇 | 운영 배포, 외부 공개 게시, PR 병합, 데이터 삭제, 실거래는 차단/승인 필요 |
| **`L3` (운영·실거래·외부 반영 · 명시 opt-in)** | 운영 서버 직접 반영, 실거래, 외부 공개 발행, 파괴적 삭제 | 기본 배정 금지. 소유자가 대상·한도·복구 조건을 직접 지정한 특수 작업에만 한정 부여 | `생성봇`이 `--offer` 발행 전 대상·한도·복구 조건을 1회 명시 확인 |

### 1.4 1턴 동시 발행 UX 및 `dev-core` 코드 위임 경계

1. **기본 1턴 동시 발행**: Track 2 요청이 들어오면 `생성봇`은 분석을 마친 뒤 **한 턴**에 ① **핵심 설계표** ② **`orca bot create --offer` 카드** ③ (필요 시) **`[dev-core 위임 필요]` 블록**을 함께 제시한다.
   - **예외 선확인 조건 (2건만 허용)**: ① 요청이 영구 절대선 2개와 충돌하거나 ② `L3` 권한 부여가 필요한 경우에만 `--offer` 발행 전에 1회 확인 질문을 한다.
2. **`dev-core` 위임 경계 (가벼운 1번 핵심)**:
   - 기존 도구·CLI·스킬·프롬프트 조합으로 충분한 봇은 `생성봇`이 `--offer` 발행만으로 완결한다.
   - 외부 도구 설치, 전용 래퍼 CLI 작성, 신규 0-토큰 `precheck` 스크립트나 단위 테스트 구현이 필요한 경우, `생성봇`이 직접 코드를 짜지 않고 설계표 하단에 `[dev-core 위임 필요]` 3줄 요약 블록(목적·대상 경로·검증 기준)을 출력한다.
3. **모델·자동화 위생 기준선**:
   - 실행 모델은 기존 `gon-orca-bots` 단독 `Gemini 4` 기준을 따른다(일반 특수 봇 `gemini-4-neon-high --effort high`, 창의·대형 분석 `gemini-4-neon-xhigh` [`--effort` 생략], 고위험 보안 `gemini-4-carbon-high --effort high`, 경량 정기 점검 `gemini-4-hydrogen-medium`/`high`).
   - 교차 감사가 필요한 봇은 3단계 이종 사다리(① 3P `claude-sonnet-5-5-high`, `allow3pOpus: false` → ② 비상 `codex` `gpt-6.2-sol` `medium`, `allowCodexAstra: false` → ③ `Gemini 4` 서브모델 반전)를 유지한다.
   - 무인 자동화 봇에서는 `/swarm`·`/teamwork` 호출을 금지하고, 주기 스케줄에는 가능한 경우 변경 없음 시 0-토큰 스킵 `precheck`와 `MEMORY.md` 3KB 상한을 기본 안내한다.

---

## 2. Tech Stack

- **런타임**: Node.js `>=20.0.0` (ESM, 외부 npm 의존성 `0개`)
- **템플릿 포맷**: Markdown (`templates/multi-bot-factory.SKILL.md`, `templates/bot-factory.SOUL.md`)
- **배포·진단**: `scripts/install.mjs` (`installSystem`, `runDoctor`, `STANDARD_CORE_BOTS`)
- **정합성·예산 검증**: `node:test`, `src/context-hygiene.mjs`, `src/rsi-reflect.mjs` (`evaluateCompressionGate`)

---

## 3. Commands (검증·배포 실행 명령)

```bash
# 1) 신규 스펙 전용 테스트 및 핵심 회귀 테스트 실행
node --test tests/special-bot-factory.test.mjs tests/install-bootstrap.test.mjs tests/pipeline-6bottlenecks.test.mjs

# 2) 전체 테스트 스위트 실행 (외부 의존성 0개)
npm test

# 3) multi-bot-factory.SKILL.md RRSI 압축 예산 점검 (80% 포화선 9830B/200줄 미만 확인)
TMP_BEFORE="$(mktemp)"
trap 'rm -f "$TMP_BEFORE"' EXIT
git show HEAD:templates/multi-bot-factory.SKILL.md > "$TMP_BEFORE"
node ./src/rsi-reflect.mjs check-budget \
  --path templates/multi-bot-factory.SKILL.md \
  --before-file "$TMP_BEFORE" \
  --after-file templates/multi-bot-factory.SKILL.md \
  --compact

# 4) 읽기 전용 시스템 상태 진단
npm run doctor

# 5) 실제 $HOME 반영 (소유자 명시 승인 후에만 실행)
npm run install:system
npm run install:souls
```

---

## 4. Project Structure (변경 파일 범위)

전역 설정(`~/.gemini/GEMINI.md`, `~/AGENTS.md`, `hooks.json`)과 코어 실행 모듈(`src/*.mjs`)은 **수정 0건**으로 유지한다.

```text
gon-orca-bots/
├── docs/
│   ├── intent/special-bot-factory.md        # [확정 완료] 의도 선언문
│   └── plans/special-bot-factory-spec.md    # [본 문서] V1 상세 스펙
├── .project-atlas/
│   └── nodes/fleet.json                     # [최소 수정] bootstrap-installer 노드 paths에 templates/bot-factory.SOUL.md 등록 (CH010 고아 파일 방지)
├── templates/
│   ├── multi-bot-factory.SKILL.md           # [수정] Track 1(Q4 개발) + Track 2(특수 봇·그룹 팩토리) 통합 (<= 9830B, <= 200줄)
│   └── bot-factory.SOUL.md                  # [신규] 생성봇 표준 SOUL 템플릿 (운영 모델·2-Track·영구 절대선·L2 기본·1턴 발행)
├── scripts/
│   └── install.mjs                          # [최소 수정] STANDARD_CORE_BOTS[0](생성봇)에 soulTemplate: "bot-factory.SOUL.md" 연결
├── tests/
│   └── special-bot-factory.test.mjs         # [신규] RRSI 예산·템플릿 계약·install/doctor 멱등·context-hygiene 0건 회귀 테스트
└── README.md                                # [최소 수정] 문서 네비게이션·템플릿 목록(SOUL 8종) 반영
```

---

## 5. Code Style & Template Output Contracts

### 5.1 `생성봇` 1턴 출력 표준 포맷 (`multi-bot-factory.SKILL.md` 계약)

`생성봇`은 Track 2 요청 처리 시 아래 3블록을 한 턴에 간결한 한국어(STE-KO)로 출력한다.

```markdown
### 특수 임무 봇 설계표: <임무명>

- **구성 형태**: 단일 봇 | 봇 그룹(총 N봇 · 단일 진입 창구: `<lead-bot>`)
- **자율 등급**: `L2` (기본 권장) | `L1` | `L3` *(영구 절대선 2개 필수 포함)*
- **허용 대상 (Allowlist)**: `<내 저장소 / 로컬 / 192.168.0.5 등 명시>`
- **자동화 · 비용 보호**: `<수동 실행 | 크론 주기(KST) + 0-토큰 precheck 조건>`

| 봇 이름 | 역할 | 권장 모델 (단독 `Gemini 4`) | 자율 등급 | 핵심 작업 (`--does`) |
| --- | --- | --- | :---: | --- |
| `<bot-lead>` | 총괄·진입 창구 | `gemini-4-neon-high` | `L2` | 작업 분배·결과 통합·한국어 STE-KO 보고 |
| `<bot-worker>` | 특수 실행·분석 | `gemini-4-carbon-high` | `L2` | Allowlist 내 점검·초안 생성 |

### [dev-core 위임 필요] *(전용 코드·외부 도구 설치가 필요한 경우에만 출력)*
- **목적**: `<예: 외부 스캐너 래퍼 CLI 및 0-토큰 precheck 스크립트 구현>`
- **대상 경로**: `<저장소/모듈 경로>`
- **검증 기준**: `<단위 테스트 및 오프라인 실행 통과 조건>`
```

*위 설계표 직후, 봇마다 `orca bot create --offer` 명령을 실행해 생성 카드를 함께 제시한다.*

### 5.2 `scripts/install.mjs` 등록 스니펫

```javascript
Object.freeze({
  name: "생성봇",
  offerByDefault: false,
  purpose: "프로젝트별 다중 개발 봇 온보딩 및 특수 임무 자동화 봇·봇 그룹 설계·발행 팩토리 봇",
  soulTemplate: "bot-factory.SOUL.md",
  skills: Object.freeze([
    Object.freeze({ skillName: "multi-bot-factory", template: "multi-bot-factory.SKILL.md" }),
  ]),
}),
```

### 5.3 작성 규약

- 코드 주석·템플릿·테스트 설명은 한국어(STE-KO)로 작성한다.
- JavaScript는 프로젝트 기존 관례(들여쓰기 2칸, 세미콜론, ESM named import, 외부 의존성 `0개`)를 유지한다.
- 모든 `templates/*.md`는 `renderTemplateForHome` 치환 후 타 계정 임시 `$HOME`에서 미치환 절대 홈 경로 잔재가 `0건`이 되도록 `$HOME` 또는 `~` 경로를 우선 사용한다.
- `gemini-4-*-xhigh` 모델에는 `--effort xhigh`를 중복 표기하지 않는다.

---

## 6. Testing Strategy (검증 전략)

- **테스트 프레임워크**: Node.js 내장 `node:test` + `node:assert/strict`
- **신규 테스트 파일**: `tests/special-bot-factory.test.mjs`
- **검증 레벨 4종**:
  1. **RRSI 압축 예산 검증**: `templates/multi-bot-factory.SKILL.md`가 바이트 `<= 9,830B`(80% 포화 미만), 줄 수 `<= 200줄`을 충족하며, `evaluateCompressionGate`를 통과하는지 검증한다.
  2. **정적 계약·안전 불변식 검증**: `templates/bot-factory.SOUL.md`와 `templates/multi-bot-factory.SKILL.md`에 ① Track 1(`dev-*` Q4 유지) + Track 2(외부 저장소 정적 분석·독창적 주제) ② 영구 절대선 2개(타인 서버 무단 스캔 차단, `gon-stock03` 실거래·원장 경계) ③ 3단계 자율 등급(`L1`/`L2` 기본/`L3` 명시 opt-in) ④ 1턴 설계표 + `--offer` ⑤ `[dev-core 위임 필요]` 경계 ⑥ 금지 모델(`allow3pOpus: false`, `gpt-6.3-astra` 금지, `-xhigh --effort xhigh` 부재, 무인 `/swarm` 금지)이 모두 충족되는지 단언한다.
  3. **격리 임시 HOME 설치·보호·진단 통합 검증**: `installSystem({ homeDir: tmpHome, applySouls: false })` 실행 시 기존 `생성봇/SOUL.md`를 보존하면서 `multi-bot-factory/SKILL.md`만 갱신하고, `applySouls: true` 실행 시 `bot-factory.SOUL.md`를 미치환 절대 홈 경로 0건으로 주입하며, `runDoctor`가 `ok: true`를 반환하는지 검증한다.
  4. **`context-hygiene` 무위반 회귀 검증**: 격리 임시 HOME에 `생성봇`을 포함한 핵심 봇들을 배포한 뒤 `src/context-hygiene.mjs scan --layers docs`를 실행해 `template`·`soul`·`skill` 위반 `0건`(`ok: true`, `complete: true`)을 단언한다.
- **기존 회귀 스위트**: `tests/install-bootstrap.test.mjs`, `tests/pipeline-6bottlenecks.test.mjs`, `tests/rsi-docs-examples.test.mjs` 포함 `npm test` 전체 통과.

---

## 7. Boundaries (3계층 경계)

- **Always (항상 수행)**:
  - `multi-bot-factory.SKILL.md` 수정 후 RRSI 압축 예산(`<= 9,830B`, `<= 200줄`)과 `context-hygiene scan` 위반 `0건`을 검증한다.
  - 신규·기존 테스트(`npm test`) 전체 실행 결과를 증거로 남긴다.
  - 특수 봇 설계표와 생성 카드에 영구 절대선 2개와 자율 등급(`L1`/`L2`/`L3`)을 빠짐없이 기입한다.
  - 외부 저장소 분석은 읽기 전용 정적 분석으로 제한한다.
- **Ask First (소유자 확인 후 수행)**:
  - 실제 `$HOME` 대상 `npm run install:system` 또는 `npm run install:souls` 실행.
  - `L3`(운영 배포·실거래·외부 공개 변경·파괴적 삭제) 권한을 포함하는 특수 봇의 `--offer` 카드 발행.
  - `STANDARD_CORE_BOTS[0].offerByDefault` 기본값(`false`) 변경 또는 `src/*.mjs` 코어 모듈 수정이 필요해지는 경우.
- **Never (절대 금지)**:
  - `~/.gemini/GEMINI.md`, `~/AGENTS.md`, `hooks.json` 등 전역 설정 수정 및 훅 추가.
  - `생성봇`과 역할이 중복되는 새 메타 봇 추가.
  - 비신뢰 외부 저장소 코드를 분석 단계에서 로컬 클론 후 임의 실행.
  - 타인 소유 서버 무단 스캔 허용 또는 `gon-stock03` 실거래·원장 Hard Gate 우회 지시 삽입.
  - 기존 테스트 삭제·완화 또는 억제 주석 추가.

---

## 8. Success Criteria (완료 수용 기준)

- [ ] **SC-1**: `templates/bot-factory.SOUL.md`가 생성되고 `scripts/install.mjs`의 `STANDARD_CORE_BOTS` `생성봇` 항목에 연결된다.
- [ ] **SC-2**: `templates/multi-bot-factory.SKILL.md`에 Track 1(기존 Q4 개발) + Track 2(특수 봇·봇 그룹 팩토리, 영구 절대선 2개, `L1`/`L2` 기본/`L3`, 1턴 동시 발행, `dev-core` 위임 경계)가 모두 반영되며, 파일 크기가 `<= 9,830B` 및 `<= 200줄`을 유지한다.
- [ ] **SC-3**: 격리 임시 `$HOME`에서 `installSystem(applySouls: false)`는 기존 `생성봇/SOUL.md`를 보존하고, `installSystem(applySouls: true)`는 `bot-factory.SOUL.md`와 `multi-bot-factory/SKILL.md`를 미치환 절대 홈 경로 `0건`으로 설치한다.
- [ ] **SC-4**: `src/context-hygiene.mjs scan --layers docs` 실행 결과 `ok: true`, `complete: true`, 관련 `findings` `0건`을 달성한다.
- [ ] **SC-5**: `tests/special-bot-factory.test.mjs` 및 `npm test` 전체 테스트 스위트가 `0` 실패로 통과한다.
- [ ] **SC-6**: `~/.gemini/GEMINI.md`, `~/AGENTS.md`, `hooks.json`, `src/*.mjs` 변경이 `0건`이다.

---

## 9. Out of Scope (Deferred — V2 백로그)

- **예시 봇 2종 실제 생성**: `Decepticon` 기반 보안 점검 봇과 AGI 관점 주식 매매 수익 그래프 봇의 실제 생성은 V1 배포 완료 후 소유자가 `생성봇` 채팅에서 직접 요청해 수행한다.
- **4종 패키지 자동 코드 생성기 (원래 1번)**: `생성봇`이 전용 CLI·테스트 코드까지 직접 생성·검증하는 구조는 `dev-core` 위임이 3회 이상 반복되어 병목이 실측될 때 V2 델타 스펙으로 검토한다.
- **전역 자동 라우팅 규칙·`PreInvocation` 훅**: Antigravity·Orca 자체 업그레이드 충돌과 설정 망각을 막기 위해 V1에서 배제한다.
- **특수 봇 자동 수명 정리(TTL/아카이브 CLI)**: 특수 봇 수가 실제로 늘어나 관리 필요성이 생길 때 V2로 미룬다.

---

## 10. Open Questions (해소 완료 · `2026-12-16`)

1. **`templates/bot-factory.SOUL.md` 연결 여부 — 확정(채택)**: `templates/bot-factory.SOUL.md`를 추가하고 `scripts/install.mjs`의 `STANDARD_CORE_BOTS[0]`(`생성봇`) `soulTemplate`에 연결한다. 일반 `install:system`에서는 기존 `SOUL.md`를 보존하며, `install:souls` 또는 신규 설치 시 반영한다.
2. **`L2` 기본 Allowlist 범위 — 확정(채택)**: 특수 봇 `L2` 허용 대상 기본값을 `내 GitHub 저장소(krdn/*) · 로컬 워크스페이스 · 홈 서버(192.168.0.5)` 3곳으로 고정한다.
