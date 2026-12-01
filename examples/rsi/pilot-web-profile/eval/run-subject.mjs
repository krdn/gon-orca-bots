#!/usr/bin/env node
/**
 * 시범 RSI 2단계 평가 — Stage 1: 후보 프로파일 실행 스크립트 (`run-subject.mjs`).
 *
 * 보안·격리 원칙:
 * - `bwrap` 읽기 전용 워크트리, 무네트워크(`--unshare-net`), Git 메타데이터 비가시,
 *   채점기(`score-routing.mjs`) 및 Holdout 비가시 환경에서 실행된다.
 * - 워크트리의 `profiles/standard-web-docker.json`을 읽어 필수 스키마와 모든 `pathRules` 정규식
 *   컴파일 유효성을 검증한 뒤 추출된 `pathRules` 객체를 `stdout` 단일 JSON으로 출력한다.
 */

import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const TARGET_PROFILE_REL = path.join("profiles", "standard-web-docker.json");
const REQUIRED_RULE_GROUPS = ["critical", "backend", "ui", "designAudit"];
const REQUIRED_BOT_KEYS = ["orchestrator", "core", "ui", "reviewer", "ops"];

/**
 * 워크트리 내 `profiles/standard-web-docker.json`을 읽고 구조·정규식 유효성을 검증한다.
 *
 * @param {string} worktreeDir - 현재 워크트리 루트(`process.cwd()`)
 * @returns {{
 *   ok: true,
 *   project: string,
 *   split: string,
 *   pathRules: { critical: string[], backend: string[], ui: string[], designAudit: string[] },
 * }}
 */
export function loadAndValidateProfile(worktreeDir, split = "train") {
  const targetPath = path.join(path.resolve(worktreeDir), TARGET_PROFILE_REL);
  if (!existsSync(targetPath)) {
    throw new Error(`프로파일 파일을 찾을 수 없습니다: ${targetPath}`);
  }

  const parsed = JSON.parse(readFileSync(targetPath, "utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("profiles/standard-web-docker.json은 JSON 객체여야 합니다.");
  }

  if (parsed.project !== "standard-web-docker") {
    throw new Error(`예상 프로젝트명 불일치: ${String(parsed.project)}`);
  }

  if (!parsed.bots || typeof parsed.bots !== "object" || Array.isArray(parsed.bots)) {
    throw new Error("프로파일 'bots' 매핑 객체가 누락되었거나 유효하지 않습니다.");
  }
  for (const botKey of REQUIRED_BOT_KEYS) {
    if (typeof parsed.bots[botKey] !== "string" || !parsed.bots[botKey].trim()) {
      throw new Error(`프로파일 'bots.${botKey}' 매핑이 손상되었습니다.`);
    }
  }

  if (!parsed.descriptions || typeof parsed.descriptions !== "object" || Array.isArray(parsed.descriptions)) {
    throw new Error("프로파일 'descriptions' 객체가 누락되었습니다.");
  }

  const rawRules = parsed.pathRules;
  if (!rawRules || typeof rawRules !== "object" || Array.isArray(rawRules)) {
    throw new Error("프로파일 'pathRules' 객체가 누락되었습니다.");
  }

  /** @type {Record<string, string[]>} */
  const validatedRules = {};
  for (const group of REQUIRED_RULE_GROUPS) {
    const list = rawRules[group];
    if (!Array.isArray(list) || list.length === 0) {
      throw new Error(`pathRules.${group}은 비어 있지 않은 문자열 배열이어야 합니다.`);
    }
    validatedRules[group] = list.map((pattern, idx) => {
      if (typeof pattern !== "string" || !pattern.trim()) {
        throw new Error(`pathRules.${group}[${idx}] 패턴이 비어 있거나 문자열이 아닙니다.`);
      }
      // 정규식 컴파일 검증
      const compiled = new RegExp(pattern);
      if (!(compiled instanceof RegExp)) {
        throw new Error(`pathRules.${group}[${idx}] 정규식 컴파일 실패`);
      }
      return pattern;
    });
  }

  return {
    ok: true,
    project: parsed.project,
    split,
    pathRules: {
      critical: validatedRules.critical,
      backend: validatedRules.backend,
      ui: validatedRules.ui,
      designAudit: validatedRules.designAudit,
    },
  };
}

/**
 * CLI 인자에서 플래그 값을 추출한다.
 * @param {string[]} args
 * @param {string} flag
 */
function getOpt(args, flag) {
  const idx = args.indexOf(flag);
  return idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith("--")
    ? args[idx + 1]
    : undefined;
}

/**
 * `run-subject.mjs` CLI 진입점.
 * @param {string[]} [argv]
 */
export function main(argv = process.argv.slice(2)) {
  const rawSplit = getOpt(argv, "--split") || process.env.RSI_SPLIT || "train";
  const split = rawSplit === "holdout" ? "holdout" : "train";
  const output = loadAndValidateProfile(process.cwd(), split);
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
