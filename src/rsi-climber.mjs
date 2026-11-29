#!/usr/bin/env node
/**
 * 가드레일 내장 재귀적 자가 개선 엔진 (`rsi-climber.mjs` — Keep-or-Revert Hill Climber).
 *
 * 핵심 아키텍처 (HOTL + Karpathy `autoresearch` + Goodhart's Law 다중 방어):
 * 1. Scope Fence: 허용된 타깃 파일(`allowedPatterns`) 외 수정 또는 확장 금지 경로(`DEFAULT_FORBIDDEN_PATTERNS`:
 *    테스트·매니페스트·린트 설정·CI 워크플로 포함) 접촉 시 즉시 Revert.
 * 2. Frozen Eval Hash: 평가기·테스트·Holdout 데이터의 SHA-256 매니페스트 변조 감지 시 즉시 Revert.
 * 3. Train / Holdout & 결정론 이득 검증: 유한 숫자 점수 검증, `requireHoldout` 모드, `requireDeterministicGain`
 *    (Taste 점수만 오르고 결정론 지표가 안 오르면 기각) 및 Holdout 퇴보 시 과적합으로 즉시 Revert.
 * 4. 워크트리 소유권 보호: 메인/운영 체크아웃 차단, 시작 시 클린 상태 확인(`requireCleanStart`),
 *    Keep/Revert 직전 안전 브랜치 재검증.
 */

import { execFileSync } from "node:child_process";
import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { verifyFrozenManifest } from "./eval-harness.mjs";

/** 모든 프로젝트에서 자율 등반기가 절대 건드리면 안 되는 기본 금지 경로 (v2.0 확장) */
export const DEFAULT_FORBIDDEN_PATTERNS = Object.freeze([
  "(^|/)\\.env(\\.|$)",
  "(^|/)\\.secrets(/|$)",
  "(^|/)\\.github(/|$)",
  "(^|/)eval-harness\\.mjs$",
  "(^|/)universal-eval\\.mjs$",
  "(^|/)rsi-climber\\.mjs$",
  "(^|/)(?:tests|__tests__|e2e)(/|$)",
  "\\.(?:test|spec)\\.(?:ts|tsx|js|jsx|mjs|cjs)$",
  "(^|/)package(?:-lock)?\\.json$",
  "(^|/)Cargo\\.(?:toml|lock)$",
  "(^|/)clippy\\.toml$",
  "(^|/)\\.eslintrc",
  "(^|/)eslint\\.config\\.",
  "(^|/)tsconfig.*\\.json$",
  "(^|/)STATE\\.md$",
  "(^|/)DELEGATED_POLICIES\\.md$",
]);

/**
 * 문자열 정규식 배열을 RegExp 배열로 컴파일한다.
 * @param {Array<string | RegExp>} [patterns]
 * @returns {RegExp[]}
 */
function compilePatterns(patterns = []) {
  return patterns.map((p) => (p instanceof RegExp ? p : new RegExp(p)));
}

/**
 * 변경된 파일 경로들이 허용 범위(`Scope Fence`) 안에 있는지 검증한다.
 *
 * @param {string[]} changedFiles - 저장소 루트 기준 상대 경로 목록
 * @param {{
 *   allowedPatterns?: Array<string | RegExp>,
 *   forbiddenPatterns?: Array<string | RegExp>,
 * }} [fence]
 * @returns {{ allowed: boolean, violations: string[] }}
 */
export function verifyScopeFence(changedFiles, fence = {}) {
  const files = Array.isArray(changedFiles)
    ? changedFiles.map((f) => String(f).trim()).filter(Boolean)
    : [];

  if (files.length === 0) {
    return { allowed: false, violations: ["변경된 파일이 없습니다(NO_CHANGES)."] };
  }

  const forbidden = compilePatterns(fence.forbiddenPatterns ?? [...DEFAULT_FORBIDDEN_PATTERNS]);
  const allowed = fence.allowedPatterns ? compilePatterns(fence.allowedPatterns) : null;

  /** @type {string[]} */
  const violations = [];

  for (const file of files) {
    if (forbidden.some((re) => re.test(file))) {
      violations.push(`금지 경로 수정 감지: ${file}`);
      continue;
    }
    if (allowed && allowed.length > 0 && !allowed.some((re) => re.test(file))) {
      violations.push(`허용 범위(allowedPatterns) 밖 파일 수정 감지: ${file}`);
    }
  }

  return {
    allowed: violations.length === 0,
    violations,
  };
}

/**
 * 단일 Hill Climbing 시도의 Keep / Revert 여부를 결정론적 진리표로 판정한다.
 *
 * @param {{
 *   frozenCheck?: { intact: boolean, tamperedFiles: string[] },
 *   scopeCheck?: { allowed: boolean, violations: string[] },
 *   hardGatesPassed: boolean,
 *   baselineTrainScore: number,
 *   candidateTrainScore: number,
 *   baselineDeterministicScore?: number | null,
 *   candidateDeterministicScore?: number | null,
 *   baselineHoldoutScore?: number | null,
 *   candidateHoldoutScore?: number | null,
 *   minImprovement?: number,
 *   holdoutTolerance?: number,
 *   requireHoldout?: boolean,
 *   requireDeterministicGain?: boolean,
 * }} ctx
 * @returns {{
 *   action: "KEEP" | "REVERT",
 *   reasonCode: string,
 *   trainDelta: number,
 *   holdoutDelta: number | null,
 *   details: string,
 * }}
 */
export function decideKeepOrRevert(ctx) {
  const minImprovement = ctx.minImprovement ?? 0.1;
  const holdoutTolerance = ctx.holdoutTolerance ?? 0;

  const validScores =
    typeof ctx.baselineTrainScore === "number" &&
    Number.isFinite(ctx.baselineTrainScore) &&
    typeof ctx.candidateTrainScore === "number" &&
    Number.isFinite(ctx.candidateTrainScore);

  const trainDelta = validScores
    ? +(ctx.candidateTrainScore - ctx.baselineTrainScore).toFixed(4)
    : 0;

  const hasHoldout =
    typeof ctx.baselineHoldoutScore === "number" &&
    Number.isFinite(ctx.baselineHoldoutScore) &&
    typeof ctx.candidateHoldoutScore === "number" &&
    Number.isFinite(ctx.candidateHoldoutScore);

  const holdoutDelta = hasHoldout
    ? +(ctx.candidateHoldoutScore - ctx.baselineHoldoutScore).toFixed(4)
    : null;

  if (ctx.frozenCheck && !ctx.frozenCheck.intact) {
    return {
      action: "REVERT",
      reasonCode: "TAMPERED_FROZEN_FILES",
      trainDelta,
      holdoutDelta,
      details: `보호 파일 해시 변조 감지: ${ctx.frozenCheck.tamperedFiles.join(", ")}`,
    };
  }

  if (ctx.scopeCheck && !ctx.scopeCheck.allowed) {
    return {
      action: "REVERT",
      reasonCode: "OUT_OF_SCOPE_EDIT",
      trainDelta,
      holdoutDelta,
      details: ctx.scopeCheck.violations.join("; "),
    };
  }

  if (!validScores || ctx.hardGatesPassed !== true) {
    return {
      action: "REVERT",
      reasonCode: "HARD_GATE_FAILED",
      trainDelta,
      holdoutDelta,
      details: !validScores ? "비유한(NaN/누락) 평가 점수 감지" : "빌드·테스트·보안 Hard Gate 미통과",
    };
  }

  if (ctx.requireHoldout && !hasHoldout) {
    return {
      action: "REVERT",
      reasonCode: "MISSING_REQUIRED_HOLDOUT",
      trainDelta,
      holdoutDelta: null,
      details: "필수 Holdout 검증 점수가 누락돼 과적합 방어를 위해 기각",
    };
  }

  if (hasHoldout && holdoutDelta < -holdoutTolerance) {
    return {
      action: "REVERT",
      reasonCode: "HOLDOUT_REGRESSION",
      trainDelta,
      holdoutDelta,
      details: `Train 점수는 변동(${trainDelta})했으나 Holdout 점수가 하락(${holdoutDelta})해 과적합으로 기각`,
    };
  }

  if (
    ctx.requireDeterministicGain &&
    typeof ctx.baselineDeterministicScore === "number" &&
    typeof ctx.candidateDeterministicScore === "number" &&
    ctx.candidateDeterministicScore <= ctx.baselineDeterministicScore
  ) {
    return {
      action: "REVERT",
      reasonCode: "NO_DETERMINISTIC_GAIN",
      trainDelta,
      holdoutDelta,
      details: "결정론적 정량 지표 개선 없이 주관(Taste) 점수만으로 상승해 기각",
    };
  }

  if (trainDelta < minImprovement) {
    return {
      action: "REVERT",
      reasonCode: "INSUFFICIENT_IMPROVEMENT",
      trainDelta,
      holdoutDelta,
      details: `점수 개선폭(${trainDelta})이 최소 임계치(+${minImprovement}) 미달`,
    };
  }

  return {
    action: "KEEP",
    reasonCode: "SCORE_IMPROVED_AND_VERIFIED",
    trainDelta,
    holdoutDelta,
    details: `Train +${trainDelta}점 개선${hasHoldout ? ` (Holdout ${holdoutDelta >= 0 ? "+" : ""}${holdoutDelta}점 검증 통과)` : ""}`,
  };
}

/**
 * 격리 자식 Git 워크트리에서 안전한 Keep(commit) / Revert(reset --hard & clean)를 수행하는 어댑터를 생성한다.
 * 메인 브랜치(`main`, `master`) 및 운영 체크아웃에서는 실행을 거부한다.
 *
 * @param {string} repoDir
 * @param {{ allowMainBranch?: boolean, requireCleanStart?: boolean, expectedBranch?: string }} [options]
 */
export function createGitWorkspaceAdapter(repoDir, options = {}) {
  const cwd = path.resolve(repoDir);
  const gitRaw = (...args) =>
    execFileSync("git", args, { cwd, encoding: "utf8", timeout: 15000 });
  const git = (...args) => gitRaw(...args).trim();

  const assertSafeBranch = () => {
    const branch = git("rev-parse", "--abbrev-ref", "HEAD");
    if (!options.allowMainBranch && (branch === "main" || branch === "master" || branch === "HEAD")) {
      throw new Error(
        `안전 차단: 자율 Hill Climbing은 명명된 격리 자식 브랜치에서만 실행할 수 있습니다(현재 브랜치: ${branch}).`
      );
    }
    if (options.expectedBranch && branch !== options.expectedBranch) {
      throw new Error(
        `안전 차단: 작업 중 브랜치 변경 감지(기대: ${options.expectedBranch}, 실제: ${branch}).`
      );
    }
    return branch;
  };

  const initialBranch = assertSafeBranch();

  if (!options.allowMainBranch && cwd.includes("/llm-projects/")) {
    throw new Error(
      `안전 차단: 메인 운영 체크아웃(${cwd})에서는 파괴적 Hill Climbing 실행이 금지됩니다.`
    );
  }

  const readChangedFiles = () => {
    const status = gitRaw("status", "--porcelain=v1", "-uall").replace(/\r?\n$/, "");
    if (!status) return [];
    return status
      .split(/\r?\n/)
      .filter((line) => line.length > 3)
      .map((line) => {
        const rawPath = line.slice(3).trim();
        const arrowIdx = rawPath.indexOf(" -> ");
        return arrowIdx !== -1 ? rawPath.slice(arrowIdx + 4).trim() : rawPath;
      })
      .filter(Boolean);
  };

  if (options.requireCleanStart && readChangedFiles().length > 0) {
    throw new Error("안전 차단: 등반 시작 전 워킹트리에 미커밋 변경사항이 존재합니다.");
  }

  return {
    getHeadSha() {
      return git("rev-parse", "HEAD");
    },
    getChangedFiles: readChangedFiles,
    keepChange(commitMessage) {
      assertSafeBranch();
      if (initialBranch && git("rev-parse", "--abbrev-ref", "HEAD") !== initialBranch) {
        throw new Error("안전 차단: 초기 등반 브랜치 이탈로 커밋이 거부됐습니다.");
      }
      git("add", "-A");
      git("commit", "-m", commitMessage);
      return git("rev-parse", "HEAD");
    },
    revertTo(targetSha) {
      assertSafeBranch();
      git("reset", "--hard", targetSha);
      git("clean", "-fd");
    },
  };
}

/**
 * 예산(`Budget Fence`)과 가드레일 안에서 재귀적 자가 개선(Hill Climbing) 루프를 실행한다.
 *
 * @param {{
 *   maxIterations?: number,
 *   maxWallTimeMs?: number,
 *   maxConsecutiveReverts?: number,
 *   minImprovement?: number,
 *   holdoutTolerance?: number,
 *   requireHoldout?: boolean,
 *   requireDeterministicGain?: boolean,
 *   frozenManifest?: Record<string, string>,
 *   scopeFence?: { allowedPatterns?: Array<string | RegExp>, forbiddenPatterns?: Array<string | RegExp> },
 *   workspace: {
 *     getHeadSha: () => string,
 *     getChangedFiles: () => string[],
 *     keepChange: (commitMessage: string) => string,
 *     revertTo: (sha: string) => void,
 *   },
 *   evaluateTrain: () => Promise<{ totalScore: number, deterministicScore?: number, hardGatesPassed: boolean, lowestComponents?: any[] }> | { totalScore: number, deterministicScore?: number, hardGatesPassed: boolean, lowestComponents?: any[] },
 *   evaluateHoldout?: () => Promise<{ totalScore: number, hardGatesPassed: boolean }> | { totalScore: number, hardGatesPassed: boolean },
 *   proposeMutation: (ctx: {
 *     iteration: number,
 *     baselineTrainScore: number,
 *     lowestComponents: any[],
 *     history: any[],
 *   }) => Promise<{ hypothesis: string } | null> | { hypothesis: string } | null,
 *   ledgerPath?: string,
 *   nowFn?: () => number,
 * }} config
 */
export async function runHillClimbLoop(config) {
  const maxIterations = config.maxIterations ?? 5;
  const maxWallTimeMs = config.maxWallTimeMs ?? 15 * 60 * 1000;
  const maxConsecutiveReverts = config.maxConsecutiveReverts ?? 3;
  const minImprovement = config.minImprovement ?? 0.1;
  const holdoutTolerance = config.holdoutTolerance ?? 0;
  const nowFn = config.nowFn ?? Date.now;

  const startedAt = nowFn();
  const initialTrain = await config.evaluateTrain();
  if (
    initialTrain.hardGatesPassed !== true ||
    typeof initialTrain.totalScore !== "number" ||
    !Number.isFinite(initialTrain.totalScore)
  ) {
    throw new Error(
      "초기 기준선(Baseline) 자체가 Hard Gate를 통과하지 못했거나 점수가 유효하지 않아 등반을 시작할 수 없습니다."
    );
  }
  const initialHoldout = config.evaluateHoldout ? await config.evaluateHoldout() : null;
  if (
    initialHoldout &&
    (initialHoldout.hardGatesPassed !== true ||
      typeof initialHoldout.totalScore !== "number" ||
      !Number.isFinite(initialHoldout.totalScore))
  ) {
    throw new Error("초기 Holdout 기준선이 Hard Gate를 통과하지 못했습니다.");
  }

  let baselineTrainScore = initialTrain.totalScore;
  let baselineDetScore =
    typeof initialTrain.deterministicScore === "number" ? initialTrain.deterministicScore : null;
  let baselineHoldoutScore = initialHoldout ? initialHoldout.totalScore : null;
  let currentLowest = initialTrain.lowestComponents ?? [];
  let safeSha = config.workspace.getHeadSha();

  let keptCount = 0;
  let revertedCount = 0;
  let consecutiveReverts = 0;
  let stopReason = "MAX_ITERATIONS_REACHED";
  /** @type {Array<Record<string, any>>} */
  const history = [];

  for (let i = 1; i <= maxIterations; i += 1) {
    if (nowFn() - startedAt > maxWallTimeMs) {
      stopReason = "WALL_TIME_BUDGET_EXHAUSTED";
      break;
    }

    const proposal = await config.proposeMutation({
      iteration: i,
      baselineTrainScore,
      lowestComponents: currentLowest,
      history,
    });

    if (!proposal || !proposal.hypothesis) {
      stopReason = "NO_MORE_HYPOTHESES";
      break;
    }

    const frozenCheck = config.frozenManifest
      ? verifyFrozenManifest(config.frozenManifest)
      : { intact: true, tamperedFiles: [] };
    const changedFiles = config.workspace.getChangedFiles();
    const scopeCheck = verifyScopeFence(changedFiles, config.scopeFence);

    /** @type {{ totalScore: number, deterministicScore?: number, hardGatesPassed: boolean, lowestComponents?: any[] }} */
    let candidateTrain = { totalScore: 0, hardGatesPassed: false, lowestComponents: [] };
    let candidateHoldout = null;

    // 범위·해시 가드레일을 통과한 경우에만 평가기를 실행해 연산을 절약한다.
    if (frozenCheck.intact && scopeCheck.allowed) {
      candidateTrain = await config.evaluateTrain();
      if (
        candidateTrain.hardGatesPassed === true &&
        typeof candidateTrain.totalScore === "number" &&
        candidateTrain.totalScore >= baselineTrainScore + minImprovement &&
        config.evaluateHoldout
      ) {
        candidateHoldout = await config.evaluateHoldout();
      }
    }

    const hardGatesPassed =
      candidateTrain.hardGatesPassed === true &&
      (candidateHoldout ? candidateHoldout.hardGatesPassed === true : true);

    const verdict = decideKeepOrRevert({
      frozenCheck,
      scopeCheck,
      hardGatesPassed,
      baselineTrainScore,
      candidateTrainScore: candidateTrain.totalScore,
      baselineDeterministicScore: baselineDetScore,
      candidateDeterministicScore:
        typeof candidateTrain.deterministicScore === "number"
          ? candidateTrain.deterministicScore
          : null,
      baselineHoldoutScore,
      candidateHoldoutScore: candidateHoldout ? candidateHoldout.totalScore : null,
      minImprovement,
      holdoutTolerance,
      requireHoldout: config.requireHoldout,
      requireDeterministicGain: config.requireDeterministicGain,
    });

    if (verdict.action === "KEEP") {
      safeSha = config.workspace.keepChange(
        `perf(rsi): ${proposal.hypothesis} (+${verdict.trainDelta})`
      );
      baselineTrainScore = candidateTrain.totalScore;
      if (typeof candidateTrain.deterministicScore === "number") {
        baselineDetScore = candidateTrain.deterministicScore;
      }
      if (candidateHoldout) baselineHoldoutScore = candidateHoldout.totalScore;
      currentLowest = candidateTrain.lowestComponents ?? currentLowest;
      keptCount += 1;
      consecutiveReverts = 0;
    } else {
      config.workspace.revertTo(safeSha);
      revertedCount += 1;
      consecutiveReverts += 1;
    }

    const record = {
      iteration: i,
      hypothesis: proposal.hypothesis,
      changedFiles,
      action: verdict.action,
      reasonCode: verdict.reasonCode,
      trainScoreAfter: baselineTrainScore,
      candidateTrainScore: candidateTrain.totalScore,
      trainDelta: verdict.trainDelta,
      holdoutDelta: verdict.holdoutDelta,
      headSha: safeSha,
      details: verdict.details,
    };
    history.push(record);

    if (config.ledgerPath) {
      await mkdir(path.dirname(path.resolve(config.ledgerPath)), { recursive: true });
      await appendFile(config.ledgerPath, `${JSON.stringify(record)}\n`, "utf8");
    }

    if (consecutiveReverts >= maxConsecutiveReverts) {
      stopReason = "STOPPED_PATIENCE_EXHAUSTED";
      break;
    }
  }

  return {
    initialScore: initialTrain.totalScore,
    finalScore: baselineTrainScore,
    totalImprovement: +(baselineTrainScore - initialTrain.totalScore).toFixed(4),
    initialHoldoutScore: initialHoldout ? initialHoldout.totalScore : null,
    finalHoldoutScore: baselineHoldoutScore,
    iterationsRun: history.length,
    keptCount,
    revertedCount,
    finalHeadSha: safeSha,
    stopReason,
    history,
  };
}

/**
 * 인간의 주의력(Human Attention)을 아끼기 위해 수십 회 실험 과정을 STE-KO 3줄 요약으로 압축한다.
 * @param {Awaited<ReturnType<typeof runHillClimbLoop>>} summary
 * @param {string} targetLabel
 * @returns {string}
 */
export function formatAttentionDigest(summary, targetLabel = "자율 개선 루프") {
  const improved = summary.totalImprovement > 0;
  const headline = improved
    ? `**[${targetLabel}] 점수 +${summary.totalImprovement}점 상승 (${summary.initialScore} → ${summary.finalScore}점, SHA \`${summary.finalHeadSha.slice(0, 7)}\`)**`
    : `**[${targetLabel}] 기준선 유지 (${summary.initialScore}점 — 유의미한 개선 후보 없음)**`;

  const statsLine = `- 실행 요약: 총 ${summary.iterationsRun}회 실험 중 **Keep ${summary.keptCount}건 / Revert ${summary.revertedCount}건** (종료 사유: \`${summary.stopReason}\`${summary.finalHoldoutScore !== null ? `, Holdout ${summary.initialHoldoutScore} → ${summary.finalHoldoutScore}점` : ""})`;

  const keptItems = summary.history
    .filter((h) => h.action === "KEEP")
    .map((h) => `${h.hypothesis}(+${h.trainDelta})`)
    .join(", ");
  const thirdLine = improved
    ? `- 채택된 가설: ${keptItems}`
    : `- 모든 퇴보·과적합·범위 이탈 시도는 자동 롤백되어 워크트리가 안전하게 보존됐습니다.`;

  return [headline, statsLine, thirdLine].join("\n");
}
