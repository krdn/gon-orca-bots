import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  buildReport,
  collectSources,
  detectModelPolicyDriftUnit,
  loadModelPolicySsot,
  scanDocuments,
} from "../src/context-hygiene.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const AS_OF = "2026-12-26T15:00:00+09:00";
const AS_OF_MS = Date.parse(AS_OF);

/**
 * CH011 테스트용 최소 격리 홈·저장소 픽스처를 생성한다.
 * @param {string} rootDir
 * @param {{ bots?: Record<string, { soul?: string, memory?: string }>, automations?: Array<{ id?: string, name?: string, prompt?: string }> }} [opts]
 */
async function createCh011Fixture(rootDir, opts = {}) {
  const homeDir = path.join(rootDir, "home");
  const repoRoot = path.join(homeDir, "orca/projects/gon-orca-bots");

  await mkdir(path.join(homeDir, ".orca/bots"), { recursive: true });
  await mkdir(path.join(homeDir, ".agents/skills/gon-orca-bots"), { recursive: true });
  await mkdir(path.join(repoRoot, "profiles"), { recursive: true });
  await mkdir(path.join(repoRoot, "src"), { recursive: true });
  await mkdir(path.join(repoRoot, "templates"), { recursive: true });

  const bots = opts.bots || {
    "dev-reviewer": {
      soul: readFileSync(path.join(REPO_ROOT, "templates/dev-reviewer.SOUL.md"), "utf8"),
      memory: "# MEMORY\n\n- 정상 기록.\n",
    },
  };
  for (const [botName, spec] of Object.entries(bots)) {
    const botDir = path.join(homeDir, ".orca/bots", botName);
    await mkdir(botDir, { recursive: true });
    await writeFile(
      path.join(botDir, "bot.json"),
      JSON.stringify({ id: `id-${botName}`, name: botName, agent: "antigravity" }),
      "utf8"
    );
    await writeFile(path.join(botDir, "SOUL.md"), spec.soul ?? `# ${botName}\n\n- 정상.\n`, "utf8");
    await writeFile(path.join(botDir, "MEMORY.md"), spec.memory ?? "# MEMORY\n\n- 정상.\n", "utf8");
  }

  await writeFile(
    path.join(homeDir, ".agents/skills/gon-orca-bots/SKILL.md"),
    "# gon-orca-bots\n\n- 정상 전역 스킬.\n",
    "utf8"
  );
  const profileBots = {
    orchestrator: "bot:dev-orchestrator",
    core: "bot:dev-core",
    ui: "bot:dev-core",
    reviewer: "bot:dev-reviewer",
    ops: "bot:dev-core",
  };
  await writeFile(
    path.join(repoRoot, "profiles/gon-stock03.json"),
    `${JSON.stringify({ project: "gon-stock03", bots: profileBots }, null, 2)}\n`,
    "utf8"
  );
  await writeFile(
    path.join(repoRoot, "src/triage-router.mjs"),
    [
      "export const BUILTIN_PROFILES = Object.freeze({",
      '  "gon-stock03": Object.freeze({',
      `    bots: Object.freeze(${JSON.stringify(profileBots)}),`,
      "  }),",
      "});",
      "export function decideRoute() {",
      '  const reviewWorker = { agent: "codex", model: "gpt-6.3-astra", effort: "high", sameFamilyFallback: false };',
      "  return { reviewWorker };",
      "}",
      "",
    ].join("\n"),
    "utf8"
  );
  await writeFile(
    path.join(repoRoot, "src/project-registry.mjs"),
    [
      "export const GON_STOCK03_FLEET_BOTS = Object.freeze({",
      '  orchestrator: "bot:dev-orchestrator",',
      '  core: "bot:dev-core",',
      '  ui: "bot:dev-core",',
      '  reviewer: "bot:dev-reviewer",',
      '  ops: "bot:dev-core",',
      '  regularOps: "bot:gon-stock03-ops",',
      '  analyst: "bot:gon-stock03-analyst",',
      "});",
      "",
    ].join("\n"),
    "utf8"
  );
  await writeFile(
    path.join(repoRoot, "src/model-policy.json"),
    readFileSync(path.join(REPO_ROOT, "src/model-policy.json"), "utf8"),
    "utf8"
  );
  for (const name of [
    "dev-orchestrator.SOUL.md",
    "dev-core.SOUL.md",
    "dev-ui.SOUL.md",
    "dev-reviewer.SOUL.md",
    "orca-optimizer.SOUL.md",
  ]) {
    await writeFile(path.join(repoRoot, "templates", name), `# ${name}\n\n- 정상.\n`, "utf8");
  }

  let automationsJsonPath = null;
  if (opts.automations) {
    automationsJsonPath = path.join(rootDir, "automations.json");
    await writeFile(automationsJsonPath, JSON.stringify(opts.automations, null, 2), "utf8");
  }
  return { homeDir, repoRoot, automationsJsonPath };
}

test("ch011-1. model-policy.json SSOT 로드 및 6종 정책 드리프트 단위 탐지를 검증한다", () => {
  const policy = loadModelPolicySsot(path.join(REPO_ROOT, "src/model-policy.json"));
  assert.equal(policy.schema, "model-policy-ssot/1");
  assert.equal(policy.guardrails.allow3pSonnet, false);
  assert.equal(policy.guardrails.allowCodexAstra, true);

  const cases = [
    [
      "allowCodexAstra-false",
      "- 기본 정책은 `allowCodexAstra: false`이며 `gpt-6.3-astra` 금지 상태를 유지한다.",
      "POLICY_DRIFT_ALLOW_CODEX_ASTRA_FALSE",
    ],
    [
      "retired-sonnet-55",
      "- 일반 PR은 1순위 `--agent antigravity --model claude-sonnet-5-5-high --effort high`로 감사한다.",
      "POLICY_DRIFT_RETIRED_SONNET_55",
    ],
    [
      "pro-only-gate",
      "- `plan_type === \"pro\"`인 경우에만 `gpt-6.3-astra`를 허용하고 Plus 계정은 `gpt-6.3-astra`를 차단한다.",
      "POLICY_DRIFT_PRO_ONLY_CODEX_GATE",
    ],
    [
      "chatgpt-pro-stale-title",
      "이종 2인 블라인드 패널(`Gemini 4 Carbon` × `OpenAI ChatGPT Pro GPT-6.3-Astra`)",
      "POLICY_DRIFT_PRO_ONLY_CODEX_GATE",
    ],
    [
      "threshold-mismatch-codex-5h",
      "- Codex 최소 임계치는 `minCodex5hFraction: 0.30` 및 `codex: emergency_only`로 유지한다.",
      "POLICY_DRIFT_THRESHOLD_MISMATCH",
    ],
    [
      "threshold-mismatch-3p-005",
      "- 3P 진입 조건은 `3p-weekly > 0.05`일 때 Opus로 전환한다.",
      "POLICY_DRIFT_THRESHOLD_MISMATCH",
    ],
    [
      "missing-useG1Credits-false",
      "- 2순위 3P 전환 시 `--agent antigravity --model claude-opus-5-5-high --effort high`를 실행한다.",
      "POLICY_DRIFT_MISSING_USE_G1_CREDITS_FALSE",
    ],
    [
      "useG1Credits-true",
      "- 3P 호출에 `--settings '{\"useG1Credits\":true}'`를 전달해 유료 크레딧을 사용한다.",
      "POLICY_DRIFT_MISSING_USE_G1_CREDITS_FALSE",
    ],
    [
      "xhigh-duplicate-effort",
      "- 구현 워커는 `--agent antigravity --model gemini-4-neon-xhigh --effort xhigh`로 기동한다.",
      "POLICY_DRIFT_XHIGH_DUPLICATE_EFFORT",
    ],
  ];

  for (const [name, line, expectedKey] of cases) {
    const hits = detectModelPolicyDriftUnit(line, policy, { docHasUseG1CreditsFalse: false });
    assert.ok(
      hits.some((h) => h.messageKey === expectedKey),
      `${name}: ${expectedKey} 탐지 필수 (실제=${JSON.stringify(hits)})`
    );
  }
});

test("ch011-2. 정상 부정문·Pro 고위험 xhigh 예외·CLI 경계 안내 및 실제 저장소 SOUL 템플릿 9종 전체가 CH011 오탐 0건이다", async () => {
  const policy = loadModelPolicySsot(path.join(REPO_ROOT, "src/model-policy.json"));
  const safeLines = [
    "- `claude-sonnet-5-5` 감사 투입은 전면 금지(퇴출)하며 `allow3pSonnet: false`를 유지한다.",
    "- `plan_type === \"pro\"` 고위험 작업에만 `xhigh` 선택 허용(Plus/`non-pro`는 `high` 상한 고정).",
    "- `worker-start`는 `--model gemini-4-neon-xhigh` (`--effort` 생략)를 쓰고 `--model gemini-4-neon --effort xhigh` 중복 지정은 금지한다.",
    "- 2순위 무료 3P `--agent antigravity --model claude-opus-5-5-high --effort high --settings '{\"useG1Credits\":false}'` (`3p-weekly >= 0.25` & `3p-5h >= 0.20`, `< 0.25` 동결·`< 0.05` 하드 서킷브레이커).",
    "- 구 `allowCodexAstra: false` 및 `codex: emergency_only` 정책은 2026-12-26부로 폐지되었다.",
  ];
  for (const line of safeLines) {
    const hits = detectModelPolicyDriftUnit(line, policy);
    assert.deepEqual(hits, [], `정상 문구 오탐 0건 필수: ${line} -> ${JSON.stringify(hits)}`);
  }

  // 실제 저장소 templates/*.md 전체(9종 SOUL + 2종 SKILL 등) 문서 전역 면제 없이 CH011 0건 검증
  const templateFiles = (await readdir(path.join(REPO_ROOT, "templates"))).filter((f) => f.endsWith(".md")).sort();
  assert.ok(templateFiles.length >= 11, "저장소 템플릿 9종 SOUL + SKILL 존재 필수");
  for (const fname of templateFiles) {
    const content = readFileSync(path.join(REPO_ROOT, "templates", fname), "utf8");
    for (const [idx, line] of content.split(/\r?\n/).entries()) {
      const hits = detectModelPolicyDriftUnit(line, policy);
      assert.deepEqual(
        hits,
        [],
        `저장소 템플릿 ${fname}:${idx + 1} CH011 오탐 0건 필수 -> ${JSON.stringify(hits)}`
      );
    }
  }
});

test("ch011-3. SOUL·MEMORY·자동화 프롬프트(--automations-json) 통합 스캔에서 정책 드리프트를 0-토큰으로 탐지한다", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gon-ch011-"));
  try {
    const { homeDir, repoRoot, automationsJsonPath } = await createCh011Fixture(tmp, {
      bots: {
        "decision-arbiter": {
          // 실제 런타임 decision-arbiter/SOUL.md 3행 구 문구 재현
          soul: [
            "# decision-arbiter",
            "",
            "이종 2인 블라인드 패널(`Gemini 4 Carbon` × `OpenAI ChatGPT Pro GPT-6.3-Astra`)으로 판정한다.",
            "",
          ].join("\n"),
          memory: [
            "# MEMORY",
            "",
            "- 기본 정책: `allowCodexAstra: false`, `minCodex5hFraction: 0.30` 유지.",
            "",
          ].join("\n"),
        },
        "dev-reviewer": {
          soul: readFileSync(path.join(REPO_ROOT, "templates/dev-reviewer.SOUL.md"), "utf8"),
          memory: "# MEMORY\n\n- 정상 기록.\n",
        },
      },
      automations: [
        {
          id: "auto-pr-review",
          name: "PR 감사 자동화",
          prompt:
            "새 PR 감지 시 `--agent antigravity --model claude-sonnet-5-5-high --effort high`로 감사하고, 고위험은 `--agent antigravity --model claude-opus-5-5-high --effort high`를 호출한다.",
        },
        {
          id: "auto-clean",
          name: "정상 자동화",
          prompt:
            "1순위 `--agent codex --model gpt-6.3-astra --effort high`, Codex <= 20% 시 2순위 `--agent antigravity --model claude-opus-5-5-high --effort high --settings '{\"useG1Credits\":false}'`.",
        },
      ],
    });

    const collected = collectSources({
      homeDir,
      repoRoot,
      layers: ["docs"],
      automationsJsonPath,
    });
    const scanned = scanDocuments({
      documents: collected.documents,
      asOfMs: AS_OF_MS,
      repoRoot,
    });
    const { report } = buildReport({
      asOf: AS_OF,
      sources: collected.sources,
      analyzerStatuses: scanned.analyzerStatuses,
      fileHashes: collected.fileHashes,
      findings: scanned.findings,
      units: scanned.units,
    });

    assert.equal(report.complete, true);
    const ch011 = report.findings.filter((f) => f.ruleId === "CH011");

    // 1) decision-arbiter SOUL: ChatGPT Pro 단독 게이트 탐지
    assert.ok(
      ch011.some(
        (f) =>
          f.layer === "soul" &&
          f.source.path.includes("decision-arbiter/SOUL.md") &&
          f.messageKey === "POLICY_DRIFT_PRO_ONLY_CODEX_GATE"
      ),
      "decision-arbiter SOUL 구 ChatGPT Pro 문구 탐지 필수"
    );

    // 2) decision-arbiter MEMORY: allowCodexAstra:false + minCodex5hFraction:0.30 탐지
    assert.ok(
      ch011.some(
        (f) =>
          f.layer === "memory" &&
          f.source.path.includes("decision-arbiter/MEMORY.md") &&
          f.messageKey === "POLICY_DRIFT_ALLOW_CODEX_ASTRA_FALSE"
      )
    );
    assert.ok(
      ch011.some(
        (f) =>
          f.layer === "memory" &&
          f.source.path.includes("decision-arbiter/MEMORY.md") &&
          f.messageKey === "POLICY_DRIFT_THRESHOLD_MISMATCH"
      )
    );

    // 3) automations.json: auto-pr-review에서 Sonnet 5.5 + useG1Credits 누락 탐지, auto-clean은 0건
    const autoFindings = ch011.filter((f) => f.layer === "automation_prompt");
    assert.ok(autoFindings.some((f) => f.messageKey === "POLICY_DRIFT_RETIRED_SONNET_55"));
    assert.ok(autoFindings.some((f) => f.messageKey === "POLICY_DRIFT_MISSING_USE_G1_CREDITS_FALSE"));
    assert.equal(
      autoFindings.some((f) => f.source.path.includes("auto-clean")),
      false,
      "정상 자동화 프롬프트는 CH011 오탐 0건 필수"
    );

    // 4) 동기화된 dev-reviewer SOUL은 CH011 0건
    assert.equal(
      ch011.some((f) => f.source.path.includes("dev-reviewer/SOUL.md")),
      false,
      "동기화된 dev-reviewer SOUL은 CH011 0건 필수"
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ch011-4. [1R Major 8 & Minor 12 회귀] useG1Credits 문서 전역 면제 차단, --automations-json settings 보존, 4종 하한 전수 대조 및 Plus+Pro 병렬 오탐 방지를 검증한다", async () => {
  const policy = loadModelPolicySsot(path.join(REPO_ROOT, "src/model-policy.json"));

  // Major 8-1) 호출자가 docHasUseG1CreditsFalse: true를 넘겨도 개별 3P 명령에 --settings가 없으면 반드시 탐지
  const noExemption = detectModelPolicyDriftUnit(
    "--agent antigravity --model claude-opus-5-5-high --effort high",
    policy,
    { docHasUseG1CreditsFalse: true }
  );
  assert.ok(noExemption.some((h) => h.messageKey === "POLICY_DRIFT_MISSING_USE_G1_CREDITS_FALSE"));

  // 같은 문장/단락에 별도 useG1Credits: false 설명이 있어도 해당 백틱 명령에 --settings가 없으면 탐지
  const separateProse = detectModelPolicyDriftUnit(
    "다른 단락에 useG1Credits: false를 적더라도 `--agent antigravity --model claude-opus-5-5-high --effort high` 명령은 위반이다.",
    policy
  );
  assert.ok(separateProse.some((h) => h.messageKey === "POLICY_DRIFT_MISSING_USE_G1_CREDITS_FALSE"));

  // Minor 12-1) SSOT 4종 잔여량 하한(min3p5hFraction, minCodexWeeklyFraction 포함) 전수 드리프트 탐지
  const drift3p5h = detectModelPolicyDriftUnit("- 3P 5시간 하한은 `min3p5hFraction: 0.01`으로 낮춘다.", policy);
  assert.ok(
    drift3p5h.some((h) => h.messageKey === "POLICY_DRIFT_THRESHOLD_MISMATCH" && h.field === "guardrails.min3p5hFraction")
  );
  const driftCodexWeekly = detectModelPolicyDriftUnit("- Codex 주간 하한은 `minCodexWeeklyFraction: 0.10`을 쓴다.", policy);
  assert.ok(
    driftCodexWeekly.some(
      (h) => h.messageKey === "POLICY_DRIFT_THRESHOLD_MISMATCH" && h.field === "guardrails.minCodexWeeklyFraction"
    )
  );

  // Minor 12-2) Plus+Pro 병렬 허용 조건식은 POLICY_DRIFT_PRO_ONLY_CODEX_GATE 오탐 0건
  for (const parallelExpr of [
    'if (plan_type === "pro" || plan_type === "plus") allowCodex();',
    'if (plan_type === "plus" || plan_type === "pro") allowCodex();',
    'if (["plus", "pro"].includes(plan_type)) allowCodex();',
  ]) {
    assert.deepEqual(
      detectModelPolicyDriftUnit(parallelExpr, policy),
      [],
      `Plus+Pro 병렬 허용 오탐 0건 필수: ${parallelExpr}`
    );
  }

  // Major 8-2) 통합 스캔: 문서 다른 단락의 useG1Credits:false 면제 차단 + --automations-json settings 객체 보존 검사
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gon-ch011-m8-"));
  try {
    const { homeDir, repoRoot, automationsJsonPath } = await createCh011Fixture(tmp, {
      bots: {
        "dev-reviewer": {
          soul: [
            "# dev-reviewer",
            "",
            "- 일반 원칙: 모든 외부 호출에는 `useG1Credits: false`를 준수한다.",
            "",
            "- 별도 단락 명령: `--agent antigravity --model claude-opus-5-5-high --effort high`로 실행한다.",
            "",
          ].join("\n"),
        },
      },
      automations: [
        {
          id: "auto-settings-ok",
          name: "settings 정상 보존",
          agent: "antigravity",
          model: "claude-opus-5-5-high",
          effort: "high",
          settings: { useG1Credits: false },
        },
        {
          id: "auto-settings-missing",
          name: "settings 누락",
          agent: "antigravity",
          model: "claude-opus-5-5-high",
          effort: "high",
        },
        {
          id: "auto-settings-true",
          name: "settings useG1Credits true 위반",
          agent: "antigravity",
          model: "claude-opus-5-5-high",
          effort: "high",
          settings: { useG1Credits: true },
        },
      ],
    });

    const collected = collectSources({ homeDir, repoRoot, layers: ["docs"], automationsJsonPath });
    const scanned = scanDocuments({ documents: collected.documents, asOfMs: AS_OF_MS, repoRoot });
    const ch011 = scanned.findings.filter((f) => f.ruleId === "CH011");

    assert.ok(
      ch011.some(
        (f) =>
          f.layer === "soul" &&
          f.source.path.includes("dev-reviewer/SOUL.md") &&
          f.messageKey === "POLICY_DRIFT_MISSING_USE_G1_CREDITS_FALSE"
      ),
      "다른 단락의 useG1Credits:false로 별도 3P 명령 누락이 면제되면 안 됨"
    );
    assert.equal(
      ch011.some((f) => f.source.path.includes("auto-settings-ok")),
      false,
      "auto.settings={useG1Credits:false} 정상 자동화는 CH011 위반 0건 필수"
    );
    assert.ok(
      ch011.some(
        (f) =>
          f.source.path.includes("auto-settings-missing") &&
          f.messageKey === "POLICY_DRIFT_MISSING_USE_G1_CREDITS_FALSE"
      ),
      "auto.settings 누락 3P 자동화는 위반 탐지 필수"
    );
    assert.ok(
      ch011.some(
        (f) =>
          f.source.path.includes("auto-settings-true") &&
          f.messageKey === "POLICY_DRIFT_MISSING_USE_G1_CREDITS_FALSE"
      ),
      "auto.settings.useG1Credits=true 자동화는 위반 탐지 필수"
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("ch011-5. [R2 Major 8 & Minor 12 회귀] 개행·백틱 복수 명령 경계 격리, 따옴표·=·순서 무관 3P 플래그 판독 및 정수 0 임계치 드리프트 탐지를 검증한다", async () => {
  const policy = loadModelPolicySsot(path.join(REPO_ROOT, "src/model-policy.json"));
  const C = "orca orchestration worker-start --agent antigravity --model claude-opus-5-5-high --effort high";
  const S = `--settings '{"useG1Credits":false}'`;

  // 1) 개행 복수 명령: 1줄 정상 + 2줄 누락 -> 반드시 탐지
  const multiLineMissing = detectModelPolicyDriftUnit(`${C} ${S}\n${C}`, policy);
  assert.ok(
    multiLineMissing.some((h) => h.messageKey === "POLICY_DRIFT_MISSING_USE_G1_CREDITS_FALSE"),
    "C S\\nC 패턴은 2줄 누락을 탐지해야 함"
  );

  // 2) 백틱으로 감싼 체인 명령: `C S && C` -> 반드시 탐지
  const backtickChainMissing = detectModelPolicyDriftUnit(`\`${C} ${S} && ${C}\``, policy);
  assert.ok(
    backtickChainMissing.some((h) => h.messageKey === "POLICY_DRIFT_MISSING_USE_G1_CREDITS_FALSE"),
    "`C S && C` 패턴은 두 번째 명령 누락을 탐지해야 함"
  );

  // 3) 작은따옴표·큰따옴표·백틱·`=`·인자 순서 역전 변형 누락 모두 탐지
  const quotedVariants = [
    "orca orchestration worker-start --agent 'antigravity' --model 'claude-opus-5-5-high' --effort 'high'",
    'orca orchestration worker-start --agent "antigravity" --model "claude-opus-5-5-high" --effort "high"',
    "orca orchestration worker-start --agent=antigravity --model=claude-opus-5-5-high --effort=high",
    "orca orchestration worker-start --model='claude-opus-5-5-high' --agent='antigravity'",
    "orca orchestration worker-start --agent `antigravity` --model `claude-opus-5-5-high`",
  ];
  for (const variant of quotedVariants) {
    const res = detectModelPolicyDriftUnit(variant, policy);
    assert.ok(
      res.some((h) => h.messageKey === "POLICY_DRIFT_MISSING_USE_G1_CREDITS_FALSE"),
      `변형 구문 누락 탐지 필수: ${variant}`
    );
  }

  // 4) 정상 대조군: 모든 명령에 유효한 useG1Credits:false JSON 존재 시 위반 0건
  const validControls = [
    `${C} ${S}\n${C} ${S}`,
    `\`${C} ${S} && ${C} ${S}\``,
    `orca orchestration worker-start --settings '{"useG1Credits":false}' --model 'claude-opus-5-5-high' --agent 'antigravity'`,
    `orca orchestration worker-start --agent="antigravity" --model="claude-opus-5-5-high" --settings='{"useG1Credits":false}'`,
  ];
  for (const okCmd of validControls) {
    assert.deepEqual(
      detectModelPolicyDriftUnit(okCmd, policy),
      [],
      `정상 명령 대조군 위반 0건 필수: ${okCmd}`
    );
  }

  // 5) scanDocuments 경로에서도 단일 문단 내 `C S\nC` 개행 경계 보존 검증
  const tmp = await mkdtemp(path.join(os.tmpdir(), "gon-ch011-r2-"));
  try {
    const { homeDir, repoRoot } = await createCh011Fixture(tmp, {
      bots: {
        "dev-reviewer": {
          soul: ["# dev-reviewer", "", `${C} ${S}`, `${C}`, ""].join("\n"),
        },
      },
    });
    const collected = collectSources({ homeDir, repoRoot, layers: ["docs"] });
    const scanned = scanDocuments({ documents: collected.documents, asOfMs: AS_OF_MS, repoRoot });
    const soulHits = scanned.findings.filter(
      (f) =>
        f.ruleId === "CH011" &&
        f.layer === "soul" &&
        f.messageKey === "POLICY_DRIFT_MISSING_USE_G1_CREDITS_FALSE"
    );
    assert.ok(soulHits.length >= 1, "scanDocuments에서도 단일 문단 내 2줄째 누락을 탐지해야 함");
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }

  // 6) Minor 12 회귀: 4개 임계치 키 각각 정수 `: 0` 입력 시 모두 POLICY_DRIFT_THRESHOLD_MISMATCH 탐지
  for (const [key, field] of [
    ["minCodex5hFraction", "guardrails.minCodex5hFraction"],
    ["minCodexWeeklyFraction", "guardrails.minCodexWeeklyFraction"],
    ["min3pWeeklyOpusFraction", "guardrails.min3pWeeklyOpusFraction"],
    ["min3p5hFraction", "guardrails.min3p5hFraction"],
  ]) {
    const hitColon = detectModelPolicyDriftUnit(`- 정책 하한: ${key}: 0`, policy);
    assert.ok(
      hitColon.some((h) => h.messageKey === "POLICY_DRIFT_THRESHOLD_MISMATCH" && h.field === field),
      `${key}: 0 드리프트 탐지 필수`
    );
    const hitEq = detectModelPolicyDriftUnit(`const cfg = { ${key} = 0 };`, policy);
    assert.ok(
      hitEq.some((h) => h.messageKey === "POLICY_DRIFT_THRESHOLD_MISMATCH" && h.field === field),
      `${key} = 0 드리프트 탐지 필수`
    );
  }
});

test("ch011-6. [R3 Major 8 & Minor N4 회귀] 셸 따옴표 내부 백틱 보호, 줄 끝 주석 절단 및 비백틱 명령 앞 금지 문맥 오탐 차단을 검증한다", () => {
  const policy = loadModelPolicySsot(path.join(REPO_ROOT, "src/model-policy.json"));

  // 1) Major 8-A: 작은따옴표 --spec 내부 백틱(`foo bar`)이 명령을 분리하지 않아 설정 누락 탐지
  const quotedBacktickMissing = detectModelPolicyDriftUnit(
    "orca orchestration worker-start --agent antigravity --spec 'see `foo bar`' --model claude-opus-5-5-high --effort high",
    policy
  );
  assert.ok(
    quotedBacktickMissing.some((h) => h.messageKey === "POLICY_DRIFT_MISSING_USE_G1_CREDITS_FALSE"),
    "작은따옴표 내부 백틱 포함 명령의 useG1Credits:false 누락 탐지 필수"
  );

  // 2) Major 8-B: 줄 끝 셸 주석(# --settings '{"useG1Credits":false}')을 실제 설정으로 오인하지 않고 탐지
  const commentedSettingsMissing = detectModelPolicyDriftUnit(
    `orca orchestration worker-start --agent antigravity --model claude-opus-5-5-high --effort high # --settings '{"useG1Credits":false}'`,
    policy
  );
  assert.ok(
    commentedSettingsMissing.some((h) => h.messageKey === "POLICY_DRIFT_MISSING_USE_G1_CREDITS_FALSE"),
    "주석 내부 --settings는 무효 처리하여 누락 탐지 필수"
  );

  // 3) 정상 대조군: 큰따옴표 내부 # 및 백틱을 포함하면서 실제 --settings '{"useG1Credits":false}' 존재 -> 위반 0건
  const validQuotedHashAndTick = detectModelPolicyDriftUnit(
    `orca orchestration worker-start --agent antigravity --model claude-opus-5-5-high --spec "note #1 \`ok\`" --settings '{"useG1Credits":false}'`,
    policy
  );
  assert.deepEqual(validQuotedHashAndTick, []);

  // 4) Minor N4 회귀: 백틱 없는 단일 줄 앞쪽 금지 문맥("금지: orca ...")은 오탐 없이 [] 반환
  const prohibitedUnbackticked = detectModelPolicyDriftUnit(
    "금지: orca orchestration worker-start --agent antigravity --model claude-opus-5-5-high --effort high",
    policy
  );
  assert.deepEqual(prohibitedUnbackticked, []);
});

test("ch011-7. [R4 Major 8 회귀] 후행 셸 주석의 금지 문구 오면제 차단 및 결합 인용(foo' # bar', foo\" # bar\") 인자 탐지를 검증한다", () => {
  const policy = loadModelPolicySsot(path.join(REPO_ROOT, "src/model-policy.json"));

  // 1) 후행 셸 주석(# 유료 과금 금지)이 금지 문맥으로 오판되어 설정 누락을 면제하지 않아야 함
  const trailingCommentProhibit = detectModelPolicyDriftUnit(
    "orca orchestration worker-start --agent antigravity --model claude-opus-5-5-high --effort high # 유료 과금 금지",
    policy
  );
  assert.ok(
    trailingCommentProhibit.some((h) => h.messageKey === "POLICY_DRIFT_MISSING_USE_G1_CREDITS_FALSE"),
    "후행 셸 주석 내 금지 문구는 설정 누락을 면제하면 안 됨"
  );

  // 2) 결합 작은따옴표 인자(foo' # bar', foo's # bar') 내부 #을 주석으로 오절단하지 않고 뒤 --model 누락 탐지
  for (const joinedSingle of [
    "orca orchestration worker-start --agent antigravity --spec foo' # bar' --model claude-opus-5-5-high --effort high",
    "orca orchestration worker-start --agent antigravity --spec foo's # bar' --model claude-opus-5-5-high --effort high",
  ]) {
    const joinedSingleQuote = detectModelPolicyDriftUnit(joinedSingle, policy);
    assert.ok(
      joinedSingleQuote.some((h) => h.messageKey === "POLICY_DRIFT_MISSING_USE_G1_CREDITS_FALSE"),
      `결합 작은따옴표 인자 포함 명령의 설정 누락 탐지 필수: ${joinedSingle}`
    );
  }

  // 3) 결합 큰따옴표 인자(foo" # bar") 동일 탐지
  const joinedDoubleQuote = detectModelPolicyDriftUnit(
    'orca orchestration worker-start --agent antigravity --spec foo" # bar" --model claude-opus-5-5-high --effort high',
    policy
  );
  assert.ok(
    joinedDoubleQuote.some((h) => h.messageKey === "POLICY_DRIFT_MISSING_USE_G1_CREDITS_FALSE"),
    '결합 큰따옴표 인자(foo" # bar") 포함 명령의 설정 누락 탐지 필수'
  );

  // 4) 대조군: 앞쪽 금지 문맥(N4 무회귀) 및 영문 아포스트로피(don't) + 유효 --settings 조합 정상 통과
  assert.deepEqual(
    detectModelPolicyDriftUnit(
      "금지: orca orchestration worker-start --agent antigravity --model claude-opus-5-5-high --effort high",
      policy
    ),
    []
  );
  assert.deepEqual(
    detectModelPolicyDriftUnit(
      `don't skip flags: orca orchestration worker-start --agent antigravity --model claude-opus-5-5-high --settings '{"useG1Credits":false}'`,
      policy
    ),
    []
  );
});
