import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { installSystem } from "../scripts/install.mjs";
import { decideRoute } from "../src/triage-router.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

/**
 * 저장소 `templates/*.SOUL.md` 파일을 읽는다.
 * @param {string} name
 */
function readSoulTemplate(name) {
  return readFileSync(path.join(REPO_ROOT, "templates", name), "utf8");
}

test("p6-1. 병목 ①: 모든 하위 봇 및 총괄 SOUL 템플릿은 비기상 --type status 회신을 금지하고 --type handoff / reply --id 규약과 중복 감사 차단을 명시한다", () => {
  const orch = readSoulTemplate("dev-orchestrator.SOUL.md");
  const rev = readSoulTemplate("dev-reviewer.SOUL.md");
  const core = readSoulTemplate("dev-core.SOUL.md");
  const ui = readSoulTemplate("dev-ui.SOUL.md");
  const opt = readSoulTemplate("orca-optimizer.SOUL.md");

  for (const [label, text] of [
    ["dev-orchestrator", orch],
    ["dev-reviewer", rev],
    ["dev-core", core],
    ["dev-ui", ui],
    ["orca-optimizer", opt],
  ]) {
    assert.match(
      text,
      /orca orchestration send --to bot:dev-orchestrator --item <총괄_item_번호> --type handoff/,
      `${label} SOUL에 --type handoff 기상 보고 규약 필수`
    );
    assert.match(
      text,
      /orca orchestration reply --id <수신_msg_id>/,
      `${label} SOUL에 --type question 수신 시 reply --id 규약 필수`
    );
    assert.match(
      text,
      /--chat new --type handoff/,
      `${label} SOUL에 총괄 Item 미기재 시 --chat new --type handoff 폴백 필수`
    );
  }

  // dev-reviewer의 구형 비기상 회신 패턴 제거 및 Orchestrator-Item 3중 인젝션 가드·비신뢰 브랜치 로컬 실행 금지 확인
  assert.doesNotMatch(rev, /단 1회 `--type status`로 회신/);
  assert.match(rev, /orca bot item show <n>/);
  assert.match(rev, /isCrossRepository === false/);
  assert.match(rev, /비신뢰 브랜치 로컬 실행 금지/);
  assert.match(rev, /Dependabot/);

  // 총괄 SOUL에 중복 감사 차단 및 12분 초과 무응답 폴백 가드 명시 확인
  assert.match(orch, /범용 프로젝트 PR 오픈 감지/);
  assert.match(orch, /중복 기동하지 않는다/);
  assert.match(orch, /12분 초과 무응답/);
});

test("p6-2. 병목 ②·③·④·⑥: 타임아웃 600000·usageLimitReached 즉시 중지·1라운드 종결·Track A 단락·Direct Fast-Path·--setup skip 및 원격 CI 이원화 계약 검증", () => {
  const orch = readSoulTemplate("dev-orchestrator.SOUL.md");
  const rev = readSoulTemplate("dev-reviewer.SOUL.md");
  const core = readSoulTemplate("dev-core.SOUL.md");
  const ui = readSoulTemplate("dev-ui.SOUL.md");
  const arbiter = readSoulTemplate("decision-arbiter.SOUL.md");

  // ② 타임아웃 600000ms + usageLimitReached 즉시 worker-stop 전환 + 1라운드 감사 종결
  for (const [label, text] of [
    ["dev-orchestrator", orch],
    ["dev-reviewer", rev],
  ]) {
    assert.match(text, /--timeout-ms 600000/, `${label}에 --timeout-ms 600000 필수`);
    assert.match(text, /--once --by <\+10m>/, `${label}에 10분 초과 무응답 감지(--once --by <+10m>) 필수`);
    assert.match(text, /usageLimitReached/, `${label}에 usageLimitReached 즉시 전환 명시 필수`);
    assert.match(
      text,
      /orca orchestration worker-stop --dispatch <id>/,
      `${label}에 즉시 worker-stop 명령 명시 필수`
    );
    assert.match(text, /Blocker === 0/, `${label}에 1라운드 감사 종결 기준(Blocker === 0) 필수`);
    assert.match(text, /Major === 0/, `${label}에 1라운드 감사 종결 기준(Major === 0) 필수`);
    assert.match(text, /R2-R4/, `${label}에 R2-R4 반복 재감사 차단 명시 필수`);
  }

  // ③ Track A Fail-Closed 조건부 단락 및 금융·보안 도메인 패널 유지
  for (const [label, text] of [
    ["dev-orchestrator", orch],
    ["decision-arbiter", arbiter],
  ]) {
    assert.match(text, /FAST_TRACK_OWNER_APPROVAL_LOCKED/, `${label}에 FAST_TRACK_OWNER_APPROVAL_LOCKED 필수`);
    assert.match(text, /independentHeteroAuditPassed/, `${label}에 independentHeteroAuditPassed 필수`);
    assert.match(text, /heteroAudit/, `${label}에 heteroAudit 지문 증거 검증 필수`);
    assert.match(text, /auditDisagreement/, `${label}에 auditDisagreement 명시적 false 가드 필수`);
    assert.match(text, /kis_order_ledger/, `${label}에 금융 도메인 패널 유지 명시 필수`);
    assert.match(text, /security_infra_db/, `${label}에 보안 도메인 패널 유지 명시 필수`);
    assert.match(text, /requiresTrackAOnFallback/, `${label}에 동일 가문 폴백 Track A 예외 필수`);
    assert.match(text, /destructiveMigration/, `${label}에 파괴적 마이그레이션 Track A 예외 필수`);
    assert.match(text, /multiPrStackConflict/, `${label}에 스택 충돌 Track A 예외 필수`);
  }

  // ④ 이중 코디네이터 경유 제거(Direct Worker Fast-Path) · 선행 조사 통합 · 80턴/15만 토큰 회전
  assert.match(orch, /Direct Worker Fast-Path/);
  assert.match(orch, /orca orchestration worker-start --repo <slug> --worktree new-child --setup skip --item <n>/);
  assert.match(orch, /80턴/);
  assert.match(orch, /15만 토큰/);

  // ⑥ --setup skip 및 원격 CI 유무별 로컬 검증 이원화
  for (const [label, text] of [
    ["dev-orchestrator", orch],
    ["dev-core", core],
    ["dev-ui", ui],
  ]) {
    assert.match(text, /--setup skip/, `${label}에 --setup skip 필수`);
    assert.match(text, /원격 GitHub Actions CI/, `${label}에 원격 CI 유무별 이원화 필수`);
    assert.match(text, /verifyCommands/, `${label}에 비-CI 저장소 전체 verifyCommands 필수 유지`);
  }
  assert.match(ui, /단일 Playwright 스펙/);
});

test("p6-3. 격리 임시 HOME에 개정된 SOUL 6종을 배포한 뒤 context-hygiene scan을 실행해도 template·soul·routing(CH002 포함) 위반이 0건이다", async () => {
  const tmpHome = await mkdtemp(path.join(os.tmpdir(), "p6-hygiene-check-"));
  try {
    const botsRoot = path.join(tmpHome, ".orca/bots");
    for (const botName of [
      "dev-orchestrator",
      "dev-core",
      "dev-ui",
      "dev-reviewer",
      "decision-arbiter",
      "orca-optimizer",
    ]) {
      const dir = path.join(botsRoot, botName);
      await mkdir(dir, { recursive: true });
      await writeFile(path.join(dir, "bot.json"), JSON.stringify({ id: `id-${botName}`, name: botName }), "utf8");
      await writeFile(path.join(dir, "MEMORY.md"), `# ${botName}\n\n- 정상 요약.\n`, "utf8");
    }

    const installed = installSystem({ homeDir: tmpHome, repoRoot: REPO_ROOT, applySouls: true });
    assert.equal(installed.ok, true);

    const scanRes = spawnSync(
      process.execPath,
      [
        path.join(REPO_ROOT, "src/context-hygiene.mjs"),
        "scan",
        "--home",
        tmpHome,
        "--repo-root",
        REPO_ROOT,
        "--layers",
        "docs",
        "--as-of",
        "2026-12-10T18:00:00+09:00",
        "--compact",
      ],
      { encoding: "utf8", maxBuffer: 20 * 1024 * 1024 }
    );
    assert.equal(scanRes.status, 0, `context-hygiene 위반 감지: ${scanRes.stdout}\n${scanRes.stderr}`);
    const report = JSON.parse(scanRes.stdout.trim());
    assert.equal(report.ok, true);
    assert.equal(report.complete, true);
    assert.deepEqual(
      report.findings.filter(
        (f) => f.layer === "template" || f.layer === "soul" || f.layer === "routing" || f.ruleId === "CH002"
      ),
      []
    );
    for (const botName of [
      "dev-orchestrator",
      "dev-core",
      "dev-ui",
      "dev-reviewer",
      "decision-arbiter",
      "orca-optimizer",
    ]) {
      const soulSrc = report.sources.find((s) => s.id === `bot:${botName}:SOUL.md`);
      assert.equal(soulSrc?.status, "ok", `layer: soul ${botName}/SOUL.md 스캔 완료 필수`);
    }
    const rwAnalyzer = report.sources.find((s) => s.id === "analyzer:triage-router-review-worker");
    assert.equal(rwAnalyzer?.status, "ok");
  } finally {
    await rm(tmpHome, { recursive: true, force: true });
  }
});

test("p6-4. Item #591: SOUL 템플릿 4종·decideRoute의 단독 Gemini 4 복귀, 3P Sonnet 상한, R2 증분 델타 및 보존 계약(3회 무진전·/swarm·레거시 호환)을 검증한다", () => {
  const orch = readSoulTemplate("dev-orchestrator.SOUL.md");
  const core = readSoulTemplate("dev-core.SOUL.md");
  const ui = readSoulTemplate("dev-ui.SOUL.md");
  const rev = readSoulTemplate("dev-reviewer.SOUL.md");

  for (const [label, text] of [
    ["dev-orchestrator", orch],
    ["dev-core", core],
    ["dev-ui", ui],
  ]) {
    assert.match(text, /gemini-4-neon-high --effort high/, `${label}에 단독 gemini-4-neon-high --effort high 필수`);
    assert.match(text, /gemini-4-carbon-high --effort high/, `${label}에 단독 gemini-4-carbon-high --effort high 필수`);
    assert.match(text, /gemini-4-hydrogen-medium/, `${label}에 docs_chore 단독 Hydrogen Medium 필수`);
    assert.match(text, /3회 연속 진전/, `${label}에 3회 연속 무진전 조기 보고 가드 필수`);
    assert.match(text, /500줄 초과/, `${label}에 500줄 초과 통읽기 금지 가드 필수`);
  }

  // core·ui 구현 SOUL에는 gemini-pro-orchestrator 자동 기동 금지
  assert.doesNotMatch(core, /gemini-pro-orchestrator/);
  assert.doesNotMatch(ui, /gemini-pro-orchestrator/);

  for (const [label, text] of [
    ["dev-orchestrator", orch],
    ["dev-core", core],
  ]) {
    assert.match(text, /kis_order_ledger/, `${label}에 kis_order_ledger 명시 필수`);
    assert.match(text, /gemini-4-carbon-high --effort high/, `${label}에 KIS 단독 Carbon High --effort high 필수`);
  }

  // decideRoute 전 경로에 gemini-pro-orchestrator 미사용 확인
  const routeCases = [
    { work_stage: { choice: "feature_impl" }, risk_domain: { choice: "kis_order_ledger" }, touches_hard_gate: { noul: 0 }, needs_argon_design_audit: { noul: 0 }, ci_is_infra_or_flaky: { noul: 0 } },
    { work_stage: { choice: "feature_impl" }, risk_domain: { choice: "security_infra_db" }, touches_hard_gate: { noul: 0 }, needs_argon_design_audit: { noul: 0.85 }, ci_is_infra_or_flaky: { noul: 0 } },
    { work_stage: { choice: "feature_impl" }, risk_domain: { choice: "ui_ux_frontend" }, touches_hard_gate: { noul: 0 }, needs_argon_design_audit: { noul: 0.1 }, ci_is_infra_or_flaky: { noul: 0 } },
    { work_stage: { choice: "feature_impl" }, risk_domain: { choice: "ui_ux_frontend" }, touches_hard_gate: { noul: 0 }, needs_argon_design_audit: { noul: 0.85 }, ci_is_infra_or_flaky: { noul: 0 } },
    { work_stage: { choice: "feature_impl" }, risk_domain: { choice: "backend_general" }, touches_hard_gate: { noul: 0 }, needs_argon_design_audit: { noul: 0.1 }, ci_is_infra_or_flaky: { noul: 0 } },
    { work_stage: { choice: "feature_impl" }, risk_domain: { choice: "backend_general" }, touches_hard_gate: { noul: 0 }, needs_argon_design_audit: { noul: 0.85 }, ci_is_infra_or_flaky: { noul: 0 } },
    { work_stage: { choice: "maintenance_ops" }, risk_domain: { choice: "docs_chore" }, touches_hard_gate: { noul: 0 }, needs_argon_design_audit: { noul: 0.1 }, ci_is_infra_or_flaky: { noul: 0 } },
  ];
  for (const answers of routeCases) {
    const profile = answers.risk_domain.choice === "security_infra_db" ? "standard-web-docker" : "gon-stock03";
    const dec = decideRoute(answers, profile);
    assert.doesNotMatch(dec.primaryWorker?.model || "", /gemini-pro-orchestrator/);
  }

  assert.match(orch, /\/swarm/);
  assert.match(orch, /\/teamwork/);
  assert.match(orch, /disable-model-invocation/);
  assert.match(orch, /Quota Heavy/);
  assert.match(orch, /prev_head/);
  assert.match(orch, /payment is past due/);

  assert.match(rev, /gemini-pro-orchestrator\*/);
  assert.match(rev, /claude-sonnet-5-5-high/);
  assert.match(rev, /gpt-6\.2-sol/);
  assert.match(rev, /gpt-6\.3-astra.*금지/);
  assert.match(rev, /claude-opus-5-5-high/);
  assert.match(rev, /0\.25/);
  assert.match(rev, /0\.30/);
  assert.match(rev, /prev_head/);
  assert.match(rev, /payment is past due/);
  assert.match(rev, /500줄 초과/);
});

test("p6-5. [Item #601 템플릿 SOUL 가드] decision-arbiter 3P Sonnet 상한 통일·품질 경계 보존, dev-* 비금융 대형 Neon XHigh vs 고위험 Carbon High 정합 및 -xhigh --effort 생략을 검증한다", () => {
  const arbiter = readSoulTemplate("decision-arbiter.SOUL.md");
  const orch = readSoulTemplate("dev-orchestrator.SOUL.md");
  const core = readSoulTemplate("dev-core.SOUL.md");
  const ui = readSoulTemplate("dev-ui.SOUL.md");
  const rev = readSoulTemplate("dev-reviewer.SOUL.md");

  // 1) decision-arbiter.SOUL.md: 1순위 3P 차등(일반 Sonnet / 고위험 Opus, <0.25 강등) + 2순위 Codex gpt-6.2-sol(5h <=0.30 차단) + Panelist A 고사양 다이어트 경계 보존
  assert.match(arbiter, /claude-opus-5-5-high/);
  assert.match(arbiter, /allow3pOpus:\s*true/);
  assert.match(arbiter, /minCodex5hFraction:\s*0\.30/);
  assert.match(arbiter, /allowCodexAstra:\s*false/);
  assert.match(arbiter, /--agent antigravity --model claude-sonnet-5-5-high --effort high/);
  assert.match(arbiter, /--agent codex --model gpt-6\.2-sol --effort medium/);
  assert.match(arbiter, /payment is past due/);
  assert.match(arbiter, /--agent antigravity --model gemini-4-carbon-high --effort high/);
  assert.match(arbiter, /--agent antigravity --model gemini-4-neon-high --effort high/);
  assert.match(arbiter, /--agent antigravity --model gemini-4-neon-xhigh/);
  assert.doesNotMatch(arbiter, /gemini-4-hydrogen-xhigh/);

  // 2) [PR #29 R3 회귀] 모든 SOUL 템플릿에서 -xhigh 접미 모델과 --effort xhigh 중복 전달 문자열 전면 금지
  for (const [label, text] of [
    ["decision-arbiter", arbiter],
    ["dev-orchestrator", orch],
    ["dev-core", core],
    ["dev-ui", ui],
    ["dev-reviewer", rev],
  ]) {
    assert.doesNotMatch(
      text,
      /gemini-4-[a-z0-9-]+-xhigh\s+--effort\s+xhigh/i,
      `${label} SOUL에 -xhigh 모델과 --effort xhigh 중복 전달 문구가 존재하면 안 됨`
    );
  }

  // 3) dev-orchestrator / dev-core / dev-ui SOUL: 비금융 대형 Neon XHigh(--effort 생략) vs 고위험 Carbon High(high) 정합
  for (const [label, text] of [
    ["dev-orchestrator", orch],
    ["dev-core", core],
    ["dev-ui", ui],
  ]) {
    assert.match(
      text,
      /--agent antigravity --model gemini-4-neon-xhigh/,
      `${label} SOUL에 비금융·비보안 대형 구현 --agent antigravity --model gemini-4-neon-xhigh 명시 필수`
    );
    assert.match(
      text,
      /gemini-4-neon-high --effort high/,
      `${label} SOUL에 일반 구현 gemini-4-neon-high --effort high 유지 필수`
    );
    assert.match(
      text,
      /gemini-4-hydrogen-medium --effort medium/,
      `${label} SOUL에 docs_chore gemini-4-hydrogen-medium --effort medium 유지 필수`
    );
    assert.match(
      text,
      /argonDesignAudit === true[^\n]*--agent antigravity --model gemini-4-neon-xhigh/,
      `${label} SOUL에서 비금융 대형 argonDesignAudit === true는 --agent antigravity --model gemini-4-neon-xhigh로 매핑되어야 함`
    );
  }

  for (const [label, text] of [
    ["dev-orchestrator", orch],
    ["dev-core", core],
  ]) {
    assert.match(text, /kis_order_ledger/, `${label} SOUL에 kis_order_ledger 고위험 경계 명시 필수`);
    assert.match(text, /security_infra_db/, `${label} SOUL에 security_infra_db 고위험 경계 명시 필수`);
    assert.match(text, /DB 마이그레이션/, `${label} SOUL에 DB 마이그레이션 고위험 경계 명시 필수`);
    assert.match(text, /build\.rs/, `${label} SOUL에 build.rs 고위험 경계 명시 필수`);
    assert.match(
      text,
      /gemini-4-carbon-high --effort high/,
      `${label} SOUL에 고위험 경계 gemini-4-carbon-high --effort high 유지 필수`
    );
  }
});

test("p6-6. [Gemini Helium 1-A SOUL 정합] orca-optimizer·dev-core의 1-B 최소 안전 파일럿, Helium XHigh 4대 진입·금지 조건 및 -xhigh --effort 중복 금지를 검증한다", () => {
  const opt = readSoulTemplate("orca-optimizer.SOUL.md");
  const core = readSoulTemplate("dev-core.SOUL.md");

  for (const [label, text] of [
    ["orca-optimizer", opt],
    ["dev-core", core],
  ]) {
    assert.match(text, /gemini-helium-high/, `${label} SOUL에 1-B 파일럿 gemini-helium-high 명시 필수`);
    assert.match(text, /gemini-helium-xhigh/, `${label} SOUL에 2단계 게이트 gemini-helium-xhigh 명시 필수`);
    assert.doesNotMatch(
      text,
      /gemini-helium-xhigh\s+--effort\s+xhigh/i,
      `${label} SOUL에 gemini-helium-xhigh --effort xhigh 중복 전달 금지`
    );
    for (const gateToken of [
      "확정 명세",
      "제한된 수정 범위",
      "독립 검증 수단",
      "복구 가능성",
      "평가기 수정 금지",
      "테스트 변경 권한 분리",
      "원문·diff·테스트 근거 인용 필수",
    ]) {
      assert.ok(text.includes(gateToken), `${label} SOUL에 필수 게이트 문구('${gateToken}') 누락`);
    }
  }

  // 1-B 자동화 4종 정합화 확인
  assert.ok(opt.includes("멀티프로젝트 주간 토큰·원장·Compose·RSI·위생 감사"));
  assert.ok(opt.includes("gon-stock03 주간 전략 스튜디오 연구·아레나 자동화"));
  assert.ok(core.includes("범용 프로젝트 CI 실패 감시"));
  assert.ok(core.includes("gon-stock03 주간 구조·산출물 점검"));
});
