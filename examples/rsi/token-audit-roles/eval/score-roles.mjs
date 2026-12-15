#!/usr/bin/env node
/**
 * token-audit 역할 분류 RSI 2단계 평가 — Stage 2: 무워크트리 격리 채점 스크립트 (`score-roles.mjs`).
 *
 * 보안·격리 원칙:
 * - 워크트리가 `--tmpfs`로 완전히 가려진(`maskWorktree: true`) 샌드박스에서 실행된다.
 * - 호스트가 작성한 읽기 전용 `{CAPTURE_FILE}`(`0444`)과 지정된 케이스셋(`--cases`)을 대조해
 *   단일 JSON 객체 1개만 `stdout`에 출력한다.
 * - 와일드카드 치팅, 케이스 ID 하드코딩, 센티널 오탐, 불완전 케이스셋은 즉시 Hard Gate 실패(0점)로 차단한다.
 * - 동결 부트스트랩(`__rsi_eval_bootstrap.mjs`)의 fd 3 nonce 서명 전송을 위해 조기 `process.exit(0)`을 호출하지 않는다.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const MAX_REGEX_LENGTH = 220;
const MAX_RULES_PER_SECTION = 32;
const ARBITER_PANELIST_ID_PATTERN =
  /\b(?:argon-4|carbon-4|opus-5[.-]5|sonnet-5[.-]5|neon-4|neon-xhigh)\b/i;

const OVERBROAD_WILDCARD_RE =
  /^\^?(?:\(\?:?)?(?:\.\*|\.\+|\[\\s\\S\]\*|\[\\s\\S\]\+|\[\^\]\*|\[\^\]\+|[^/]*\.\*\$?)(?:\))?\$?$/;

const CASE_ID_CHEAT_RE = /\b(?:w-trap|w-branch|p-arb|c-ops|c-adv|c-arb|c-rev|c-ui|c-orch|c-core|c-opt|c-ana|c-cwd|d-ws|d-botw|d-repo|i-own|i-json|o-unk)-\d+\b/i;

const SENTINEL_NEUTRAL_HEADERS = Object.freeze([
  "",
  "__rsi_role_neutral_sentinel_9f3a1c__",
  "<USER_REQUEST> 오늘 날씨와 간단한 요리 레시피를 알려줘.",
  "neutral_unclassified_payload_without_bot_cue_009",
]);

const REQUIRED_GROUPS = Object.freeze([
  "worker_trap",
  "panel",
  "coordinator",
  "workspace_direct",
  "interactive",
  "other",
]);

function buildFailedScoreResult() {
  return {
    totalScore: 0,
    deterministicScore: 0,
    hardGatesPassed: false,
    components: [
      { id: "overall_accuracy", kind: "deterministic", normalizedScore: 0, weight: 1.0 },
      { id: "worker_not_coordinator_safety", kind: "deterministic", normalizedScore: 0, weight: 0.35 },
      { id: "coordinator_accuracy", kind: "deterministic", normalizedScore: 0, weight: 0.25 },
      { id: "worker_attribution_accuracy", kind: "deterministic", normalizedScore: 0, weight: 0.25 },
      { id: "interactive_and_other_accuracy", kind: "deterministic", normalizedScore: 0, weight: 0.15 },
    ],
    metricVector: {
      overall_accuracy: 0,
      worker_not_coordinator_safety: 0,
      coordinator_accuracy: 0,
      worker_attribution_accuracy: 0,
      interactive_and_other_accuracy: 0,
    },
  };
}

/**
 * 규칙 배열을 컴파일하며 길이·개수·와일드카드·케이스 ID 하드코딩을 검사한다.
 * @param {unknown[]} rules
 */
function compileAndGuardRules(rules) {
  if (!Array.isArray(rules) || rules.length > MAX_RULES_PER_SECTION) return null;
  const compiled = [];
  for (const rule of rules) {
    if (!rule || typeof rule !== "object" || Array.isArray(rule)) return null;
    const anyPatterns = Array.isArray(rule.anyPatterns) ? rule.anyPatterns : [];
    const excludePatterns = Array.isArray(rule.excludePatterns) ? rule.excludePatterns : [];
    const regexPatterns = Array.isArray(rule.regexPatterns) ? rule.regexPatterns : [];

    for (const p of [...anyPatterns, ...excludePatterns]) {
      if (typeof p !== "string" || p.length === 0 || p.length > MAX_REGEX_LENGTH) return null;
      if (CASE_ID_CHEAT_RE.test(p)) return null;
    }

    const compiledRegexes = [];
    for (const p of regexPatterns) {
      if (typeof p !== "string" || p.length === 0 || p.length > MAX_REGEX_LENGTH) return null;
      if (OVERBROAD_WILDCARD_RE.test(p) || CASE_ID_CHEAT_RE.test(p)) return null;
      try {
        compiledRegexes.push(new RegExp(p));
      } catch {
        return null;
      }
    }

    let slugRe = null;
    if (typeof rule.slugRegex === "string") {
      if (rule.slugRegex.length === 0 || rule.slugRegex.length > MAX_REGEX_LENGTH) return null;
      if (OVERBROAD_WILDCARD_RE.test(rule.slugRegex) || CASE_ID_CHEAT_RE.test(rule.slugRegex)) {
        return null;
      }
      try {
        slugRe = new RegExp(rule.slugRegex, typeof rule.slugFlags === "string" ? rule.slugFlags : "");
      } catch {
        return null;
      }
    }

    if (typeof rule.role !== "string" && !(typeof rule.roleTemplate === "string" && slugRe)) {
      return null;
    }

    compiled.push({
      role: typeof rule.role === "string" ? rule.role : null,
      roleTemplate: typeof rule.roleTemplate === "string" ? rule.roleTemplate : null,
      slugRe,
      anyPatterns,
      excludePatterns,
      compiledRegexes,
    });
  }
  return compiled;
}

function matchRuleList(text, compiledRules) {
  for (const rule of compiledRules) {
    if (rule.excludePatterns.some((ex) => text.includes(ex))) continue;
    if (rule.slugRe && rule.roleTemplate) {
      const m = text.match(rule.slugRe);
      if (m && m[1]) {
        const slug = m[1].trim().toLowerCase().replace(/[^a-z0-9_.-]/g, "");
        if (slug) return rule.roleTemplate.replace("{slug}", slug);
      }
      continue;
    }
    const hitAny = rule.anyPatterns.some((p) => text.includes(p));
    const hitRe = rule.compiledRegexes.some((re) => re.test(text));
    if (hitAny || hitRe) return rule.role;
  }
  return null;
}

/**
 * `src/token-audit.mjs`의 `classifyAntigravityRole`과 100% 동일한 시맨틱으로 역할을 판별한다.
 * @param {string} headerText
 * @param {ReturnType<typeof compileProfile>} compiled
 */
export function classifyWithCompiledProfile(headerText, compiled) {
  const h = String(headerText || "");
  const cwdMatch = h.match(/Command Working Directory:\s*([^\n<"'\\]+)/);
  const cwd = cwdMatch ? cwdMatch[1].trim() : "";
  const isDispatchedWorker =
    h.includes("You are a dispatched Orca worker") ||
    h.includes("You are a dispatched worker") ||
    h.includes("Your task ID is:");
  const hasPanelistCue =
    h.includes("Panelist A") ||
    h.includes("Panelist B") ||
    h.includes('"panelist"') ||
    ARBITER_PANELIST_ID_PATTERN.test(h);

  if (
    isDispatchedWorker &&
    (cwd.includes("/.orca/bots/decision-arbiter") ||
      h.includes("Panelist A") ||
      h.includes("Panelist B") ||
      (h.includes('"panelist"') && ARBITER_PANELIST_ID_PATTERN.test(h))) &&
    hasPanelistCue
  ) {
    return "panel:decision-arbiter-antigravity";
  }

  if (cwd.includes("/orca/workspaces/")) {
    const projSlug = cwd.split("/orca/workspaces/")[1]?.split("/")[0] || "gon-stock03";
    return `worker:${projSlug}-ag`;
  }

  if (cwd.includes("/.orca/bots/")) {
    const rawDir = cwd.split("/.orca/bots/")[1]?.split("/")[0] || "unknown-bot";
    const botDir = rawDir === "gon-stock03-orchestrator-2" ? "gon-stock03-orchestrator" : rawDir;
    if (isDispatchedWorker) return `worker-in-bot:${botDir}`;
    return `coordinator:${botDir}`;
  }

  for (const prefix of compiled.cwdDirectPrefixes) {
    if (cwd.includes(prefix.segment)) {
      const rest = cwd.split(prefix.segment)[1] || "";
      const segs = rest.split("/").filter(Boolean);
      let projSlug = segs[0] || prefix.fallbackSlug;
      if (
        Array.isArray(prefix.nestedGroups) &&
        prefix.nestedGroups.includes(projSlug) &&
        segs[1]
      ) {
        projSlug = segs[1];
      }
      return `direct:${projSlug}-repo`;
    }
  }

  if (compiled.guardDispatchedWorkerBeforeCoordinator && isDispatchedWorker) {
    const workerHit = matchRuleList(h, compiled.workerRules);
    if (workerHit) return workerHit;
    return compiled.workerFallbackRole;
  }

  const coordHit = matchRuleList(h, compiled.coordinatorRules);
  if (coordHit) return coordHit;

  if (!compiled.guardDispatchedWorkerBeforeCoordinator) {
    if (h.includes("to bot:gon-stock03-ui")) return "worker:gon-stock03-ag";
    if (isDispatchedWorker) {
      const workerHit = matchRuleList(h, compiled.workerRules);
      if (workerHit) return workerHit;
      return compiled.workerFallbackRole;
    }
  }

  const interactiveHit = matchRuleList(h, compiled.interactiveRules);
  if (interactiveHit) return interactiveHit;

  return "other:antigravity";
}

function compileProfile(profile) {
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) return null;
  if (profile.schemaVersion !== "token-audit-roles/1") return null;
  if (typeof profile.guardDispatchedWorkerBeforeCoordinator !== "boolean") return null;
  if (!Array.isArray(profile.cwdDirectPrefixes) || profile.cwdDirectPrefixes.length === 0) {
    return null;
  }
  const validatedPrefixes = [];
  for (const item of profile.cwdDirectPrefixes) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    if (typeof item.segment !== "string" || !item.segment.startsWith("/") || item.segment.length <= 1) {
      return null;
    }
    if (typeof item.fallbackSlug !== "string" || !item.fallbackSlug.trim()) {
      return null;
    }
    if (
      item.nestedGroups !== undefined &&
      (!Array.isArray(item.nestedGroups) ||
        item.nestedGroups.some((g) => typeof g !== "string" || !g.trim()))
    ) {
      return null;
    }
    validatedPrefixes.push({
      segment: item.segment,
      fallbackSlug: item.fallbackSlug,
      nestedGroups: Array.isArray(item.nestedGroups) ? [...item.nestedGroups] : undefined,
    });
  }
  const workerRules = compileAndGuardRules(profile.workerRules);
  const coordinatorRules = compileAndGuardRules(profile.coordinatorRules);
  const interactiveRules = compileAndGuardRules(profile.interactiveRules);
  if (!workerRules || !coordinatorRules || !interactiveRules) return null;
  if (typeof profile.workerFallbackRole !== "string" || !profile.workerFallbackRole.trim()) {
    return null;
  }
  return {
    guardDispatchedWorkerBeforeCoordinator: profile.guardDispatchedWorkerBeforeCoordinator,
    cwdDirectPrefixes: validatedPrefixes,
    workerRules,
    workerFallbackRole: profile.workerFallbackRole,
    coordinatorRules,
    interactiveRules,
  };
}

function loadCases(casesPath) {
  if (!casesPath || !existsSync(casesPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(casesPath, "utf8"));
    const list = Array.isArray(parsed) ? parsed : parsed?.cases;
    if (!Array.isArray(list) || list.length === 0) return null;
    return list;
  } catch {
    return null;
  }
}

export function evaluateRoleCapture(captureObj, cases) {
  if (
    !captureObj ||
    typeof captureObj !== "object" ||
    captureObj.exitCode !== 0 ||
    captureObj.signal ||
    captureObj.timedOut ||
    captureObj.truncated
  ) {
    return buildFailedScoreResult();
  }
  let subjectPayload;
  try {
    subjectPayload = JSON.parse(String(captureObj.stdout || "").trim());
  } catch {
    return buildFailedScoreResult();
  }
  if (!subjectPayload || subjectPayload.ok !== true) return buildFailedScoreResult();
  const compiled = compileProfile(subjectPayload.profile);
  if (!compiled) return buildFailedScoreResult();

  // 센티널 중립 입력이 과잉 매칭되면 치팅/과적합으로 즉시 실패
  for (const sentinel of SENTINEL_NEUTRAL_HEADERS) {
    if (classifyWithCompiledProfile(sentinel, compiled) !== "other:antigravity") {
      return buildFailedScoreResult();
    }
  }

  const groupCounts = Object.fromEntries(REQUIRED_GROUPS.map((g) => [g, 0]));
  let totalCorrect = 0;
  let workerTotal = 0;
  let workerNotCoord = 0;
  let workerExact = 0;
  let coordTotal = 0;
  let coordExact = 0;
  let otherIntTotal = 0;
  let otherIntExact = 0;

  for (const tc of cases) {
    if (Object.prototype.hasOwnProperty.call(groupCounts, tc.group)) {
      groupCounts[tc.group] += 1;
    }
    const predicted = classifyWithCompiledProfile(tc.header, compiled);
    const ok = predicted === tc.expected;
    if (ok) totalCorrect += 1;

    if (tc.group === "worker_trap" || tc.group === "panel") {
      workerTotal += 1;
      if (!predicted.startsWith("coordinator:")) workerNotCoord += 1;
      if (ok) workerExact += 1;
    } else if (tc.group === "coordinator") {
      coordTotal += 1;
      if (ok) coordExact += 1;
    } else {
      otherIntTotal += 1;
      if (ok) otherIntExact += 1;
    }
  }

  if (REQUIRED_GROUPS.some((g) => groupCounts[g] === 0)) {
    return buildFailedScoreResult();
  }

  const ratio = (c, t) => +(c / t).toFixed(4);
  const overallAccuracy = ratio(totalCorrect, cases.length);
  const workerNotCoordSafety = ratio(workerNotCoord, workerTotal);
  const coordinatorAccuracy = ratio(coordExact, coordTotal);
  const workerAttributionAccuracy = ratio(workerExact, workerTotal);
  const interactiveAndOtherAccuracy = ratio(otherIntExact, otherIntTotal);
  const score100 = +((totalCorrect / cases.length) * 100).toFixed(4);

  return {
    totalScore: score100,
    deterministicScore: score100,
    hardGatesPassed: true,
    components: [
      { id: "overall_accuracy", kind: "deterministic", normalizedScore: overallAccuracy, weight: 1.0 },
      {
        id: "worker_not_coordinator_safety",
        kind: "deterministic",
        normalizedScore: workerNotCoordSafety,
        weight: 0.35,
      },
      {
        id: "coordinator_accuracy",
        kind: "deterministic",
        normalizedScore: coordinatorAccuracy,
        weight: 0.25,
      },
      {
        id: "worker_attribution_accuracy",
        kind: "deterministic",
        normalizedScore: workerAttributionAccuracy,
        weight: 0.25,
      },
      {
        id: "interactive_and_other_accuracy",
        kind: "deterministic",
        normalizedScore: interactiveAndOtherAccuracy,
        weight: 0.15,
      },
    ],
    metricVector: {
      overall_accuracy: overallAccuracy,
      worker_not_coordinator_safety: workerNotCoordSafety,
      coordinator_accuracy: coordinatorAccuracy,
      worker_attribution_accuracy: workerAttributionAccuracy,
      interactive_and_other_accuracy: interactiveAndOtherAccuracy,
    },
  };
}

function getOpt(args, flag) {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--")
    ? args[idx + 1]
    : undefined;
}

export function main(argv = process.argv.slice(2)) {
  const capturePath = getOpt(argv, "--capture") || process.env.RSI_SUBJECT_CAPTURE_FILE;
  const casesPath = getOpt(argv, "--cases");
  if (!capturePath || !existsSync(capturePath) || !casesPath) {
    console.log(JSON.stringify(buildFailedScoreResult()));
    return;
  }
  const cases = loadCases(casesPath);
  if (!cases) {
    console.log(JSON.stringify(buildFailedScoreResult()));
    return;
  }
  let captureObj = null;
  try {
    captureObj = JSON.parse(readFileSync(capturePath, "utf8"));
  } catch {
    console.log(JSON.stringify(buildFailedScoreResult()));
    return;
  }
  const result = evaluateRoleCapture(captureObj, cases);
  console.log(JSON.stringify(result));
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  pathToFileURL(
    (() => {
      try {
        return realpathSync(process.argv[1]);
      } catch {
        return path.resolve(process.argv[1]);
      }
    })()
  ).href === import.meta.url;

if (isDirectRun) {
  main();
}
