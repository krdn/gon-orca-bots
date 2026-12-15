#!/usr/bin/env node
/**
 * token-audit 역할 분류 RSI 2단계 평가 — Stage 1: 후보 프로파일 실행 스크립트 (`run-subject.mjs`).
 *
 * 보안·격리 원칙:
 * - `bwrap` 읽기 전용 워크트리, 무네트워크(`--unshare-net`), Git 메타데이터 비가시,
 *   채점기(`score-roles.mjs`) 및 Holdout 비가시 환경에서 실행된다.
 * - 워크트리의 `profiles/token-audit-roles.json`을 읽어 스키마와 모든 정규식 컴파일 유효성을 검증한 뒤
 *   정규화된 규칙 객체를 `stdout` 단일 JSON으로 출력한다.
 */

import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const TARGET_PROFILE_REL = path.join("profiles", "token-audit-roles.json");

/**
 * 규칙 항목의 문자열·정규식 유효성을 검증한다.
 * @param {unknown} rule
 * @param {string} label
 */
function validateRuleEntry(rule, label) {
  if (!rule || typeof rule !== "object" || Array.isArray(rule)) {
    throw new Error(`${label}: 규칙 항목은 객체여야 합니다.`);
  }
  const hasRole = typeof rule.role === "string" && rule.role.trim().length > 0;
  const hasTemplate =
    typeof rule.roleTemplate === "string" &&
    rule.roleTemplate.includes("{slug}") &&
    typeof rule.slugRegex === "string" &&
    rule.slugRegex.trim().length > 0;
  if (!hasRole && !hasTemplate) {
    throw new Error(`${label}: role 또는 roleTemplate+slugRegex가 필요합니다.`);
  }
  if (hasTemplate) {
    new RegExp(rule.slugRegex, typeof rule.slugFlags === "string" ? rule.slugFlags : "");
  }
  if (rule.anyPatterns !== undefined) {
    if (!Array.isArray(rule.anyPatterns)) {
      throw new Error(`${label}.anyPatterns는 배열이어야 합니다.`);
    }
    for (const p of rule.anyPatterns) {
      if (typeof p !== "string" || !p.trim()) {
        throw new Error(`${label}.anyPatterns 항목은 비어 있지 않은 문자열이어야 합니다.`);
      }
    }
  }
  if (rule.regexPatterns !== undefined) {
    if (!Array.isArray(rule.regexPatterns)) {
      throw new Error(`${label}.regexPatterns는 배열이어야 합니다.`);
    }
    for (const p of rule.regexPatterns) {
      if (typeof p !== "string" || !p.trim()) {
        throw new Error(`${label}.regexPatterns 항목은 비어 있지 않은 문자열이어야 합니다.`);
      }
      new RegExp(p);
    }
  }
  if (rule.excludePatterns !== undefined) {
    if (!Array.isArray(rule.excludePatterns)) {
      throw new Error(`${label}.excludePatterns는 배열이어야 합니다.`);
    }
    for (const p of rule.excludePatterns) {
      if (typeof p !== "string" || !p.trim()) {
        throw new Error(`${label}.excludePatterns 항목은 비어 있지 않은 문자열이어야 합니다.`);
      }
    }
  }
}

/**
 * 워크트리 내 `profiles/token-audit-roles.json`을 읽고 구조·정규식 유효성을 검증한다.
 * @param {string} worktreeDir
 * @param {string} [split]
 */
export function loadAndValidateRoleProfile(worktreeDir, split = "train") {
  const resolvedRoot = path.resolve(worktreeDir);
  const targetPath = path.join(resolvedRoot, TARGET_PROFILE_REL);
  if (!existsSync(targetPath)) {
    throw new Error(`프로파일 파일을 찾을 수 없습니다: ${targetPath}`);
  }
  const lst = lstatSync(targetPath);
  if (lst.isSymbolicLink() || !lst.isFile()) {
    throw new Error(`심볼릭 링크 또는 비일반 프로파일 파일은 거부됩니다: ${targetPath}`);
  }
  const realRoot = realpathSync(resolvedRoot);
  const realTarget = realpathSync(targetPath);
  if (!realTarget.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error(`워크트리 경계를 벗어난 프로파일 경로는 거부됩니다: ${realTarget}`);
  }
  const parsed = JSON.parse(readFileSync(realTarget, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("profiles/token-audit-roles.json은 JSON 객체여야 합니다.");
  }
  if (parsed.schemaVersion !== "token-audit-roles/1") {
    throw new Error(`지원하지 않는 schemaVersion: ${String(parsed.schemaVersion)}`);
  }
  if (parsed.target !== "antigravity") {
    throw new Error(`예상 target 불일치: ${String(parsed.target)}`);
  }
  if (typeof parsed.guardDispatchedWorkerBeforeCoordinator !== "boolean") {
    throw new Error("guardDispatchedWorkerBeforeCoordinator는 불리언이어야 합니다.");
  }
  if (!Array.isArray(parsed.cwdDirectPrefixes) || parsed.cwdDirectPrefixes.length === 0) {
    throw new Error("cwdDirectPrefixes는 비어 있지 않은 배열이어야 합니다.");
  }
  for (let i = 0; i < parsed.cwdDirectPrefixes.length; i += 1) {
    const item = parsed.cwdDirectPrefixes[i];
    if (
      !item ||
      typeof item !== "object" ||
      Array.isArray(item) ||
      typeof item.segment !== "string" ||
      !item.segment.startsWith("/") ||
      item.segment.length <= 1
    ) {
      throw new Error(`cwdDirectPrefixes[${i}].segment가 유효하지 않습니다.`);
    }
    if (typeof item.fallbackSlug !== "string" || !item.fallbackSlug.trim()) {
      throw new Error(`cwdDirectPrefixes[${i}].fallbackSlug가 유효하지 않습니다.`);
    }
    if (
      item.nestedGroups !== undefined &&
      (!Array.isArray(item.nestedGroups) ||
        item.nestedGroups.some((g) => typeof g !== "string" || !g.trim()))
    ) {
      throw new Error(`cwdDirectPrefixes[${i}].nestedGroups는 비공백 문자열 배열이어야 합니다.`);
    }
  }
  if (!Array.isArray(parsed.workerRules) || parsed.workerRules.length === 0) {
    throw new Error("workerRules는 비어 있지 않은 배열이어야 합니다.");
  }
  parsed.workerRules.forEach((r, i) => validateRuleEntry(r, `workerRules[${i}]`));
  if (typeof parsed.workerFallbackRole !== "string" || !parsed.workerFallbackRole.trim()) {
    throw new Error("workerFallbackRole은 비어 있지 않은 문자열이어야 합니다.");
  }
  if (!Array.isArray(parsed.coordinatorRules) || parsed.coordinatorRules.length === 0) {
    throw new Error("coordinatorRules는 비어 있지 않은 배열이어야 합니다.");
  }
  parsed.coordinatorRules.forEach((r, i) => validateRuleEntry(r, `coordinatorRules[${i}]`));
  if (!Array.isArray(parsed.interactiveRules)) {
    throw new Error("interactiveRules는 배열이어야 합니다.");
  }
  parsed.interactiveRules.forEach((r, i) => validateRuleEntry(r, `interactiveRules[${i}]`));

  return {
    ok: true,
    schemaVersion: parsed.schemaVersion,
    target: parsed.target,
    split,
    profile: parsed,
  };
}

function getOpt(args, flag) {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--")
    ? args[idx + 1]
    : undefined;
}

export function main(argv = process.argv.slice(2)) {
  const rawSplit = getOpt(argv, "--split") || process.env.RSI_SPLIT || "train";
  const split = rawSplit === "holdout" ? "holdout" : "train";
  const output = loadAndValidateRoleProfile(process.cwd(), split);
  console.log(JSON.stringify(output));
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
