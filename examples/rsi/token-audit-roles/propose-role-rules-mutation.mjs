#!/usr/bin/env node
/**
 * token-audit 역할 분류 RSI `patch-json` 상태 기반 점진 변이 제안기 (`propose-role-rules-mutation.mjs`).
 *
 * 설계 원칙:
 * - 현재 `profiles/token-audit-roles.json` 상태를 검사해 미적용된 단일 가설(1→2→3)만 1건 제안하고,
 *   모두 적용 완료 시 `{ kind: "stop", hypothesis: null }`을 반환한다.
 * - 특정 케이스 ID·해시 하드코딩 없이 범용 구조 규칙만 적용한다.
 */

import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const TARGET_PROFILE_PATH = "profiles/token-audit-roles.json";

const STAGE1_WORKER_RULES = Object.freeze([
  {
    role: "worker:dev-reviewer",
    anyPatterns: [
      "PR diff 독립 교차 감사",
      "PR 독립 교차 감사",
      "PR diff 감사",
      "이종 가문 독립 리뷰",
      "R2 증분 델타 재감사",
      "R2 델타 증분 재감사",
      "dev-reviewer 규약",
    ],
  },
  {
    roleTemplate: "worker:{slug}-ag",
    slugRegex: "\\bkrdn/([a-z0-9][a-z0-9_.-]*)(?:#\\d+)?\\b",
    slugFlags: "i",
  },
  {
    role: "worker:gon-stock03-ag",
    anyPatterns: ["gon-stock03"],
  },
]);

const STAGE2_COORDINATOR_ADDITIONS = Object.freeze([
  {
    role: "coordinator:gon-stock03-ops",
    anyPatterns: [
      "to bot:gon-stock03-ops",
      "# gon-stock03-ops",
      "평일 장전 점검을 읽기 전용으로 수행",
      "주간 구조 드리프트 및 분석 산출물 최신성 점검",
    ],
  },
  {
    role: "coordinator:model-advisor",
    anyPatterns: ["to bot:model-advisor", "# model-advisor"],
  },
  {
    role: "coordinator:decision-arbiter",
    anyPatterns: ["2인 블라인드 설계 심사", "TIER_1 2인 블라인드", "TIER_2 2인 블라인드"],
  },
  {
    role: "coordinator:dev-reviewer",
    anyPatterns: [
      "원문 독립 교차 재감사",
      "R2 증분 델타 재감사",
      "R2 델타 증분 재감사",
    ],
  },
  {
    role: "coordinator:dev-ui",
    regexPatterns: ["프론트엔드\\s+[^\\n]{0,40}정적\\s*실측"],
  },
]);

const STAGE3_CWD_PREFIXES = Object.freeze([
  {
    segment: "/orca/projects/",
    fallbackSlug: "gon-orca-bots",
  },
  {
    segment: "/llm-projects/",
    fallbackSlug: "gon-stock03",
  },
  {
    segment: "/dev/",
    fallbackSlug: "dev",
    nestedGroups: ["apps", "docs", "agents"],
  },
]);

const STAGE3_INTERACTIVE_RULES = Object.freeze([
  {
    role: "interactive:owner",
    regexPatterns: ["(?:^|<USER_REQUEST>\\s*)\\s*/(?:grill-me|plan|boost|teamwork)(?:\\s|$)"],
  },
]);

const STAGE4_SLUG_REGEX =
  "\\bkrdn/(?!alpha-|feat-|fix-|rsi-|chore-|hotfix-|pr-)([a-z0-9][a-z0-9_-]*)(?![.][.])(?:#\\d+)?(?=$|[\\s.,:;)\"'`\\]}])";

const STAGE5_SLUG_REGEX =
  "\\bkrdn/(?!alpha-|feat-|fix-|rsi-|chore-|hotfix-|pr-)([a-z0-9][a-z0-9_-]*)(?![a-zA-Z0-9_./-])(?:#\\d+)?";

const STAGE4_INTERACTIVE_REGEX =
  "(?:^\\s*|<USER_REQUEST>(?:\\s|\\\\[nr])*)/(?:grill-me|plan|boost|teamwork)(?:\\s|\\\\[nr]|$)";

function mergeCoordinatorRules(existing, additions) {
  const out = existing.map((r) => ({
    ...r,
    anyPatterns: Array.isArray(r.anyPatterns) ? [...r.anyPatterns] : undefined,
    regexPatterns: Array.isArray(r.regexPatterns) ? [...r.regexPatterns] : undefined,
  }));
  for (const add of additions) {
    const found = out.find((r) => r.role === add.role);
    if (found) {
      if (Array.isArray(add.anyPatterns)) {
        found.anyPatterns = found.anyPatterns || [];
        for (const p of add.anyPatterns) {
          if (!found.anyPatterns.includes(p)) found.anyPatterns.push(p);
        }
      }
      if (Array.isArray(add.regexPatterns)) {
        found.regexPatterns = found.regexPatterns || [];
        for (const p of add.regexPatterns) {
          if (!found.regexPatterns.includes(p)) found.regexPatterns.push(p);
        }
      }
    } else {
      out.push({ ...add });
    }
  }
  return out;
}

export function proposeNextMutation(worktreeDir) {
  const absPath = path.join(path.resolve(worktreeDir), TARGET_PROFILE_PATH);
  const rawBefore = readFileSync(absPath, "utf8");
  const beforeSha256 = createHash("sha256").update(rawBefore, "utf8").digest("hex");
  const current = JSON.parse(rawBefore);

  // Stage 1: Dispatched worker 격리 가드 최우선화 + 리뷰/범용 리포 워커 귀속
  if (current.guardDispatchedWorkerBeforeCoordinator !== true) {
    const next = {
      ...current,
      guardDispatchedWorkerBeforeCoordinator: true,
      workerRules: STAGE1_WORKER_RULES,
      workerFallbackRole: "worker:antigravity",
    };
    return {
      kind: "patch",
      hypothesis:
        "Stage 1: dispatched worker 가드를 코디네이터 규칙보다 최우선 격리하고 리뷰·범용 krdn/<slug> 워커 귀속을 활성화해 Track A 코디네이터 오분류를 원천 차단한다",
      edits: [
        {
          path: TARGET_PROFILE_PATH,
          beforeSha256,
          utf8: `${JSON.stringify(next, null, 2)}\n`,
        },
      ],
    };
  }

  // Stage 2: 누락 봇 코디네이터 시그니처 보강
  const hasOpsCoord = current.coordinatorRules.some((r) => r.role === "coordinator:gon-stock03-ops");
  const hasAdvisorCoord = current.coordinatorRules.some((r) => r.role === "coordinator:model-advisor");
  if (!hasOpsCoord || !hasAdvisorCoord) {
    const next = {
      ...current,
      coordinatorRules: mergeCoordinatorRules(current.coordinatorRules, STAGE2_COORDINATOR_ADDITIONS),
    };
    return {
      kind: "patch",
      hypothesis:
        "Stage 2: 누락된 현행 봇 코디네이터(gon-stock03-ops, model-advisor, decision-arbiter 블라인드 심사, dev-reviewer 재감사, dev-ui 정적 실측) 시그니처를 보강한다",
      edits: [
        {
          path: TARGET_PROFILE_PATH,
          beforeSha256,
          utf8: `${JSON.stringify(next, null, 2)}\n`,
        },
      ],
    };
  }

  // Stage 3: /orca/projects·중첩 /dev 경로 직접 리포 지원 및 소유자 슬래시 인터랙티브 세션 분리
  const hasOrcaProjects = current.cwdDirectPrefixes.some((p) => p.segment === "/orca/projects/");
  const hasInteractive =
    Array.isArray(current.interactiveRules) && current.interactiveRules.length > 0;
  if (!hasOrcaProjects || !hasInteractive) {
    const next = {
      ...current,
      cwdDirectPrefixes: STAGE3_CWD_PREFIXES,
      interactiveRules: STAGE3_INTERACTIVE_RULES,
    };
    return {
      kind: "patch",
      hypothesis:
        "Stage 3: /orca/projects 및 중첩 /dev/(apps|docs|agents) 직접 리포 CWD 추출과 소유자 슬래시 인터랙티브(/grill-me·/plan·/boost·/teamwork) 역할 분리를 추가한다",
      edits: [
        {
          path: TARGET_PROFILE_PATH,
          beforeSha256,
          utf8: `${JSON.stringify(next, null, 2)}\n`,
        },
      ],
    };
  }

  // Stage 4 (Gen 2): 실전 447세션 피드백 반영 — JSON 이스케이프(\n) 슬래시 커맨드 + 브랜치명 오매칭 차단
  const slugRule = current.workerRules.find((r) => typeof r.slugRegex === "string");
  const interactiveRule = (current.interactiveRules || []).find((r) => r.role === "interactive:owner");
  const hasEscapedSlash =
    interactiveRule &&
    Array.isArray(interactiveRule.regexPatterns) &&
    interactiveRule.regexPatterns.includes(STAGE4_INTERACTIVE_REGEX);
  const needsStage4 =
    !hasEscapedSlash ||
    (slugRule && slugRule.slugRegex !== STAGE4_SLUG_REGEX && slugRule.slugRegex !== STAGE5_SLUG_REGEX);
  if (needsStage4) {
    const next = {
      ...current,
      workerRules: current.workerRules.map((r) =>
        typeof r.slugRegex === "string" ? { ...r, slugRegex: STAGE4_SLUG_REGEX } : r
      ),
      interactiveRules: [
        {
          role: "interactive:owner",
          regexPatterns: [STAGE4_INTERACTIVE_REGEX],
        },
      ],
    };
    return {
      kind: "patch",
      hypothesis:
        "Stage 4: 실전 전사 로그의 JSON 이스케이프(\\n) 슬래시 커맨드와 git 브랜치명(krdn/alpha-*·feat-*·fix-*·..) 오매칭을 정밀 차단한다",
      edits: [
        {
          path: TARGET_PROFILE_PATH,
          beforeSha256,
          utf8: `${JSON.stringify(next, null, 2)}\n`,
        },
      ],
    };
  }

  // Stage 5 (Gen 3): 한국어 조사(krdn/<repo>의/을/를)가 바로 붙는 슬러그 경계 허용 + git range(..) 차단 유지
  if (slugRule && slugRule.slugRegex !== STAGE5_SLUG_REGEX) {
    const next = {
      ...current,
      workerRules: current.workerRules.map((r) =>
        typeof r.slugRegex === "string" ? { ...r, slugRegex: STAGE5_SLUG_REGEX } : r
      ),
    };
    return {
      kind: "patch",
      hypothesis:
        "Stage 5: 한국어 조사(krdn/<repo>의 등) 직결 경계를 허용하면서 브랜치명·git range(..) 오매칭 차단을 유지한다",
      edits: [
        {
          path: TARGET_PROFILE_PATH,
          beforeSha256,
          utf8: `${JSON.stringify(next, null, 2)}\n`,
        },
      ],
    };
  }

  return { kind: "stop", hypothesis: null };
}

export function main() {
  const proposal = proposeNextMutation(process.cwd());
  console.log(JSON.stringify(proposal));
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
