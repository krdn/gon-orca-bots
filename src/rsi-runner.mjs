#!/usr/bin/env node
/**
 * 커널 샌드박스·3면 프로그램 잠금·v2 계통 원장 기반 무인 RSI 등반 드라이버 CLI (`rsi-runner.mjs`).
 *
 * 서브커맨드:
 * - `lock`: 신뢰 기준 SHA의 Git blob에서 `program.md` 계약·평가기·고정 데이터를 스냅샷(`0444`)하고 사전 계획을 검증한다.
 * - `run`: 링크 워크트리(`rsi/` 브랜치)·배타 잠금·`bwrap` 샌드박스 강제 아래에서 Keep-or-Revert 등반을 수행한다.
 * - `verify`: 런 디렉터리의 잠금·스냅샷·패치·원장 v2 무결성을 사후 재검증한다.
 * - `recover`: 중단된 런의 `PREPARE` / `iteration` / `run_end` 저널과 워크트리 HEAD를 대조해 확정 SHA를 판별한다.
 * - `digest`: 원장 v2로부터 인간 보고용 3줄 다이제스트(`formatAttentionDigest`)를 생성한다.
 *
 * Hard Gate: 이 러너는 어떤 경우에도 `git push`, PR 생성, `install:system`, `SOUL.md` 수정을 수행하지 않는다.
 */

import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

import { formatAttentionDigest, runHillClimbLoop } from "./rsi-climber.mjs";
import {
  buildMutationEnv,
  createAgentCliAdapter,
  createCommandAdapter,
  createPatchJsonAdapter,
  detectSandbox,
  runBoundedProcess,
} from "./rsi-exec.mjs";
import {
  assertIsolatedRsiWorktree,
  createGuardedGitWorkspace,
  createHardenedGit,
  readRegularFileNoFollow,
  redactHistoryForProposer,
  sanitizeSubject,
  sha256Hex,
} from "./rsi-guard.mjs";
import {
  analyzeLedgerRecovery,
  appendLedgerV2Record,
  buildBranchSuggestions,
  classifySteppingStone,
  computeLineageId,
  computeNodeId,
  createProgramLock,
  DEFAULT_MAX_SINGLE_PATCH_BYTES,
  DEFAULT_MAX_TOTAL_PATCH_BYTES,
  formatKstTimestamp,
  readRsiLedger,
  verifyProgramLock,
} from "./rsi-program.mjs";

const __filename = fileURLToPath(import.meta.url);

/** 기본 RSI 상태 루트 디렉터리 (`~/.local/state/gon-orca-bots/rsi`) */
export function getDefaultRsiStateDir(homeDir = process.env.GON_ORCA_BOTS_HOME || os.homedir()) {
  return path.join(path.resolve(homeDir), ".local/state/gon-orca-bots/rsi");
}

/**
 * 새 런 식별자(`runId`)를 생성한다.
 * @param {Date} [now]
 * @returns {string}
 */
export function generateRunId(now = new Date()) {
  const kst = new Date(now.getTime() + 9 * 60 * 60 * 1000);
  const stamp = kst.toISOString().replace(/[-:]/g, "").slice(0, 13);
  const rand = randomBytes(3).toString("hex");
  return `rsi-${stamp}-${rand}`;
}

/**
 * 숫자 배열의 중앙값(Median)을 반환한다.
 * @param {number[]} values
 * @returns {number}
 */
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]
    : +((sorted[mid - 1] + sorted[mid]) / 2).toFixed(4);
}

/**
 * 워크트리 단위 단일 작성자 배타 잠금 파일을 획득한다.
 * 이미 살아 있는 프로세스가 잠금을 보유 중이면 즉시 `WORKTREE_ALREADY_LOCKED` 예외를 발생시킨다.
 *
 * @param {string} worktreeRealPath
 * @param {string} runId
 * @param {string} stateRootDir
 */
function acquireWorktreeRunLock(worktreeRealPath, runId, stateRootDir) {
  const locksDir = path.join(path.resolve(stateRootDir), "locks");
  mkdirSync(locksDir, { recursive: true, mode: 0o700 });
  const wtHash = sha256Hex(worktreeRealPath).slice(0, 16);
  const lockPath = path.join(locksDir, `rsi-wt-${wtHash}.lock`);

  const tryCreate = () => {
    const fd = openSync(lockPath, "wx", 0o600);
    const payload = JSON.stringify({
      pid: process.pid,
      runId,
      worktree: worktreeRealPath,
      acquiredAtKst: formatKstTimestamp(),
    });
    writeSync(fd, `${payload}\n`);
    closeSync(fd);
  };

  try {
    tryCreate();
  } catch (err) {
    if (err && typeof err === "object" && err.code === "EEXIST") {
      let existing = null;
      try {
        existing = JSON.parse(readFileSync(lockPath, "utf8"));
      } catch {
        existing = null;
      }
      const ownerPid = existing?.pid;
      let alive = false;
      if (typeof ownerPid === "number" && ownerPid > 0) {
        try {
          process.kill(ownerPid, 0);
          alive = true;
        } catch {
          alive = false;
        }
      }
      if (alive || !ownerPid) {
        const lockErr = /** @type {Error & { code: string }} */ (
          new Error(
            `워크트리(${worktreeRealPath})에 이미 실행 중인 RSI 런 잠금이 존재합니다(pid=${ownerPid ?? "unknown"}).`
          )
        );
        lockErr.code = "WORKTREE_ALREADY_LOCKED";
        throw lockErr;
      }
      // 프로세스 종료가 확인된 스태일 잠금 교체
      try {
        unlinkSync(lockPath);
      } catch {
        // 무시
      }
      tryCreate();
    } else {
      throw err;
    }
  }

  return {
    lockPath,
    release() {
      try {
        const cur = JSON.parse(readFileSync(lockPath, "utf8"));
        if (cur?.pid === process.pid && cur?.runId === runId) {
          unlinkSync(lockPath);
        }
      } catch {
        // 이미 제거된 경우 무시
      }
    },
  };
}

/**
 * 평가 출력 JSON을 정규화하여 `runHillClimbLoop` 평가 결과와 `metricVector`를 추출한다.
 * @param {string} rawStdout
 * @param {string} phaseLabel
 */
function parseEvaluationStdout(rawStdout, phaseLabel) {
  const trimmed = String(rawStdout || "").trim();
  if (!trimmed) {
    return {
      totalScore: 0,
      deterministicScore: null,
      hardGatesPassed: false,
      lowestComponents: [],
      components: [],
      metricVector: {},
      error: `${phaseLabel} 평가 출력이 비어 있습니다.`,
    };
  }

  // 여러 줄일 경우 마지막 유효 JSON 라인 또는 전체 JSON 파싱 시도
  let parsed = null;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).reverse();
    for (const line of lines) {
      const s = line.trim();
      if (s.startsWith("{") && s.endsWith("}")) {
        try {
          parsed = JSON.parse(s);
          break;
        } catch {
          // 계속 탐색
        }
      }
    }
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      totalScore: 0,
      deterministicScore: null,
      hardGatesPassed: false,
      lowestComponents: [],
      components: [],
      metricVector: {},
      error: `${phaseLabel} 평가 JSON 파싱 실패`,
    };
  }

  const totalScore =
    typeof parsed.totalScore === "number" && Number.isFinite(parsed.totalScore)
      ? parsed.totalScore
      : Number.NaN;
  const deterministicScore =
    typeof parsed.deterministicScore === "number" && Number.isFinite(parsed.deterministicScore)
      ? parsed.deterministicScore
      : typeof parsed.totalScore === "number" &&
          Number.isFinite(parsed.totalScore) &&
          parsed.tasteScore === undefined
        ? parsed.totalScore
        : null;
  const hardGatesPassed = parsed.hardGatesPassed === true;
  const components = Array.isArray(parsed.components) ? parsed.components : [];
  const lowestComponents = Array.isArray(parsed.lowestComponents)
    ? parsed.lowestComponents
    : [...components].sort((a, b) => (a.normalizedScore ?? 0) - (b.normalizedScore ?? 0));

  /** @type {Record<string, number>} */
  const metricVector = {};
  if (parsed.metricVector && typeof parsed.metricVector === "object") {
    for (const [k, v] of Object.entries(parsed.metricVector)) {
      if (typeof v === "number" && Number.isFinite(v)) metricVector[k] = v;
    }
  } else {
    for (const comp of components) {
      if (comp && typeof comp.id === "string" && typeof comp.normalizedScore === "number") {
        metricVector[comp.id] = comp.normalizedScore;
      }
    }
  }

  return {
    totalScore,
    deterministicScore,
    hardGatesPassed,
    lowestComponents,
    components,
    metricVector,
  };
}

/**
 * 현재 워크트리 변경분의 순증 줄 수와 순증 바이트를 계산해 `antiBloat` 한도를 검사한다.
 *
 * @param {ReturnType<typeof createHardenedGit>} hardenedGit
 * @param {ReturnType<typeof import("./rsi-guard.mjs").collectChangeSet>} changeSet
 * @param {{ maxNetAddedLines: number | null, maxNetAddedBytes: number | null }} antiBloat
 */
function checkAntiBloatFence(hardenedGit, changeSet, antiBloat) {
  if (antiBloat.maxNetAddedLines === null && antiBloat.maxNetAddedBytes === null) {
    return { ok: true };
  }

  let netLines = 0;
  let netBytes = 0;

  // 추적 파일 numstat 계산
  const numstatText = hardenedGit.execText([
    "diff",
    "--numstat",
    "--no-renames",
    "--no-ext-diff",
    "--no-textconv",
    changeSet.safeSha,
  ]);
  for (const line of numstatText.split("\n")) {
    if (!line.trim()) continue;
    const [addedStr, deletedStr] = line.split("\t");
    const added = Number(addedStr);
    const deleted = Number(deletedStr);
    if (Number.isFinite(added) && Number.isFinite(deleted)) {
      netLines += added - deleted;
    }
  }

  // 엔트리별 바이트 차이 및 신규 untracked 줄 수 반영
  for (const ent of changeSet.entries) {
    let beforeBytes = 0;
    if (ent.status !== "?" && ent.status !== "A") {
      try {
        const prevSizeStr = hardenedGit
          .execText(["cat-file", "-s", `${changeSet.safeSha}:${ent.path}`])
          .trim();
        beforeBytes = Number(prevSizeStr) || 0;
      } catch {
        beforeBytes = 0;
      }
    }
    const afterBytes = ent.status === "D" ? 0 : ent.size ?? 0;
    netBytes += afterBytes - beforeBytes;

    if (ent.status === "?") {
      try {
        const { buffer } = readRegularFileNoFollow(path.join(hardenedGit.worktree, ent.path));
        netLines += buffer.toString("utf8").split("\n").length;
      } catch {
        // 무시
      }
    }
  }

  if (antiBloat.maxNetAddedLines !== null && netLines > antiBloat.maxNetAddedLines) {
    return {
      ok: false,
      reasonCode: "ANTI_BLOAT_EXCEEDED",
      details: `순증 줄 수(${netLines}줄)가 antiBloat.maxNetAddedLines(${antiBloat.maxNetAddedLines}줄)를 초과했습니다.`,
    };
  }
  if (antiBloat.maxNetAddedBytes !== null && netBytes > antiBloat.maxNetAddedBytes) {
    return {
      ok: false,
      reasonCode: "ANTI_BLOAT_EXCEEDED",
      details: `순증 크기(${netBytes}B)가 antiBloat.maxNetAddedBytes(${antiBloat.maxNetAddedBytes}B)를 초과했습니다.`,
    };
  }
  return { ok: true };
}

/**
 * 기준 커밋(`safeSha`) 대비 현재 후보 변경의 unified patch 텍스트(신규 허용 파일 포함)를 생성한다.
 * @param {ReturnType<typeof createHardenedGit>} hardenedGit
 * @param {ReturnType<typeof import("./rsi-guard.mjs").collectChangeSet> | null} changeSet
 * @returns {Buffer | null}
 */
function buildCandidatePatchBuffer(hardenedGit, changeSet) {
  if (!changeSet || changeSet.entries.length === 0) return null;
  try {
    const trackedPatch = hardenedGit.execBuffer([
      "diff",
      "--binary",
      "--no-renames",
      "--no-ext-diff",
      "--no-textconv",
      changeSet.safeSha,
    ]);
    /** @type {Buffer[]} */
    const chunks = [trackedPatch];

    for (const ent of changeSet.entries) {
      if (ent.status === "?") {
        const abs = path.join(hardenedGit.worktree, ent.path);
        const { buffer } = readRegularFileNoFollow(abs);
        const lines = buffer.toString("utf8").split("\n");
        const header = [
          `diff --git a/${ent.path} b/${ent.path}`,
          "new file mode 100644",
          "--- /dev/null",
          `+++ b/${ent.path}`,
          `@@ -0,0 +1,${lines.length} @@`,
          ...lines.map((l) => `+${l}`),
          "",
        ].join("\n");
        chunks.push(Buffer.from(header, "utf8"));
      }
    }

    const combined = Buffer.concat(chunks);
    return combined.length > 0 ? combined : null;
  } catch {
    return null;
  }
}

/**
 * 무인 RSI 등반(`rsi-runner run`)을 실행한다.
 *
 * @param {{
 *   worktree: string,
 *   programRef: string,
 *   runId?: string,
 *   stateDir?: string,
 *   runDir?: string,
 *   holdoutDir?: string,
 *   maxIterationsOverride?: number,
 *   dryRun?: boolean,
 *   allowUnsandboxed?: boolean,
 *   sentinelPaths?: string[],
 *   bwrapBin?: string,
 *   maxTotalPatchBytes?: number,
 * }} options
 */
export async function executeRsiRun(options) {
  const stateRootDir = path.resolve(options.stateDir || getDefaultRsiStateDir());
  const runId = options.runId || generateRunId();
  const runDir = path.resolve(options.runDir || path.join(stateRootDir, runId));

  // 1. 격리 링크 워크트리 및 rsi/ 브랜치 강제 확인 (실패 시 exitCode 2)
  let wtInfo;
  let hardenedGit;
  try {
    hardenedGit = createHardenedGit(options.worktree);
    wtInfo = assertIsolatedRsiWorktree(hardenedGit.worktree, {
      requireLinkedWorktree: true,
      requiredBranchPrefix: "rsi/",
      hardenedGit,
    });
  } catch (err) {
    return {
      ok: false,
      exitCode: 2,
      code: err?.code || "WORKTREE_ISOLATION_FAILED",
      error: err instanceof Error ? err.message : String(err),
      runId,
    };
  }

  // 2. 샌드박스 가용성 감지 (무인 모드 기본 필수; 미가용이고 allowUnsandboxed 미지정 시 exitCode 4)
  const sandboxCheck = detectSandbox({ bwrapBin: options.bwrapBin });
  if (!sandboxCheck.available && !options.allowUnsandboxed) {
    return {
      ok: false,
      exitCode: 4,
      code: "SANDBOX_UNAVAILABLE",
      error: `커널 샌드박스(bwrap)를 사용할 수 없으며 --allow-unsandboxed가 지정되지 않아 실행을 중단합니다: ${sandboxCheck.reason}`,
      runId,
    };
  }
  const useSandbox = sandboxCheck.available;

  // 3. 단일 워크트리 배타 잠금 획득
  let wtLock;
  try {
    wtLock = acquireWorktreeRunLock(wtInfo.worktree, runId, stateRootDir);
  } catch (err) {
    return {
      ok: false,
      exitCode: 2,
      code: err?.code || "WORKTREE_ALREADY_LOCKED",
      error: err instanceof Error ? err.message : String(err),
      runId,
    };
  }

  try {
    // 4. 신뢰 baseSha의 Git blob으로부터 프로그램 잠금 및 스냅샷 생성
    let programLock;
    try {
      programLock = createProgramLock({
        worktree: wtInfo.worktree,
        programRef: options.programRef,
        runDir,
        runId,
        hardenedGit,
        runtimeEntryFiles: [__filename],
      });
    } catch (err) {
      return {
        ok: false,
        exitCode: 2,
        code: err?.code || "PROGRAM_LOCK_FAILED",
        error: err instanceof Error ? err.message : String(err),
        runId,
      };
    }

    const contract = programLock.contract;
    const lineageId =
      contract.lineage.lineageId || computeLineageId(contract.project, programLock.programSha256);

    if (options.dryRun) {
      return {
        ok: true,
        exitCode: 0,
        status: "dry_run_ok",
        runId,
        lineageId,
        project: contract.project,
        worktree: wtInfo.worktree,
        branch: wtInfo.branch,
        trustedBaseSha: programLock.trustedBaseSha,
        lockSha256: programLock.lockSha256,
        sandbox: useSandbox ? "bwrap" : "unsandboxed",
        runDir,
      };
    }

    const patchesDir = path.join(runDir, "patches");
    const evalOutRoot = path.join(runDir, "eval-out");
    const ledgerPath = path.join(runDir, "ledger.jsonl");
    mkdirSync(patchesDir, { recursive: true, mode: 0o700 });
    mkdirSync(evalOutRoot, { recursive: true, mode: 0o700 });

    const effectiveHoldoutDir = options.holdoutDir
      ? path.resolve(options.holdoutDir)
      : path.join(programLock.evalDir, "_external");

    // 5. 하드닝된 워크스페이스 + 3면 잠금 검증 + PREPARE WAL 트랜잭션 어댑터 조립
    let currentIteration = 0;
    let currentParentNodeId = contract.lineage.parentNodeId ?? null;
    /** @type {Buffer | null} */
    let stagedPatchBuf = null;
    let lastMutationDurationMs = 0;
    let lastEvalDurationMs = 0;
    let holdoutQueriesUsed = 0;

    let guarded;
    try {
      guarded = createGuardedGitWorkspace(wtInfo.worktree, {
        requireLinkedWorktree: true,
        requiredBranchPrefix: "rsi/",
        requireCleanStart: true,
        sentinelPaths: options.sentinelPaths || [],
        extraBeforeEvaluate: ({ changeSet }) => {
          stagedPatchBuf = buildCandidatePatchBuffer(hardenedGit, changeSet);
          const lockCheck = verifyProgramLock(programLock, {
            worktree: wtInfo.worktree,
            hardenedGit,
          });
          if (!lockCheck.intact) {
            return {
              ok: false,
              fatal: lockCheck.runtimeTampered,
              stopReason: lockCheck.runtimeTampered ? "EVALUATOR_RUNTIME_TAMPERED" : undefined,
              reasonCode: lockCheck.reasonCode || "TAMPERED_FROZEN_FILES",
              details: `프로그램 잠금 무결성 위반: ${lockCheck.tamperedFiles.join(", ")}`,
            };
          }
          const bloatRes = checkAntiBloatFence(hardenedGit, changeSet, contract.antiBloat);
          if (!bloatRes.ok) {
            return {
              ok: false,
              fatal: false,
              reasonCode: bloatRes.reasonCode,
              details: bloatRes.details,
            };
          }
          return { ok: true };
        },
        extraAfterEvaluate: () => {
          const lockCheck = verifyProgramLock(programLock, {
            worktree: wtInfo.worktree,
            hardenedGit,
          });
          if (!lockCheck.intact) {
            return {
              ok: false,
              fatal: lockCheck.runtimeTampered,
              stopReason: lockCheck.runtimeTampered ? "EVALUATOR_RUNTIME_TAMPERED" : undefined,
              reasonCode: lockCheck.reasonCode || "TAMPERED_FROZEN_FILES",
              details: `평가 직후 잠금 재검증 실패(TOCTOU): ${lockCheck.tamperedFiles.join(", ")}`,
            };
          }
          return { ok: true };
        },
        onPrepareCommit: ({ parentSha, candidateTree, expectedCommit, commitMessage }) => {
          const nodeId = computeNodeId(runId, currentIteration);
          appendLedgerV2Record(ledgerPath, {
            schema: "rsi-ledger/2",
            type: "PREPARE",
            runId,
            lineageId,
            iteration: currentIteration,
            nodeId,
            parentNodeId: currentParentNodeId,
            parentSha,
            candidateTree,
            expectedCommit,
            candidatePatchSha256: stagedPatchBuf ? sha256Hex(stagedPatchBuf) : null,
            commitMessage,
            loggedAtKst: formatKstTimestamp(),
          });
        },
      });
    } catch (err) {
      return {
        ok: false,
        exitCode: 2,
        code: err?.code || "CLEAN_START_REQUIRED",
        error: err instanceof Error ? err.message : String(err),
        runId,
      };
    }

    // 6. 평가 명령 실행 클로저 (스냅샷 스크립트 + 읽기 전용 워크트리 샌드박스 + 지표 불변성 강제)
    let evalCallSeq = 0;
    /** @type {Set<string> | null} */
    let pinnedMetricIds = contract.evaluation.metricIds
      ? new Set(contract.evaluation.metricIds)
      : null;
    /** @type {Record<string, number>} */
    let baselineMetricVector = {};

    const invokeEvalSpec = async (spec, splitKind) => {
      const evalStart = performance.now();
      const runs = splitKind === "train" ? contract.evaluation.noiseRuns : 1;
      /** @type {Array<ReturnType<typeof parseEvaluationStdout>>} */
      const samples = [];

      for (let r = 0; r < runs; r += 1) {
        evalCallSeq += 1;
        const outDir = path.join(evalOutRoot, `${splitKind}-${evalCallSeq}`);
        mkdirSync(outDir, { recursive: true, mode: 0o700 });

        const resolvedArgv = spec.argv.map((arg) =>
          arg
            .replaceAll("{EVAL_DIR}", programLock.evalDir)
            .replaceAll("{HOLDOUT_DIR}", effectiveHoldoutDir)
            .replaceAll("{OUT_DIR}", outDir)
        );

        const evalSandbox = useSandbox
          ? {
              worktree: wtInfo.worktree,
              readOnlyWorktree: true,
              shareNet: false,
              runDir,
              holdoutDir: splitKind === "train" ? effectiveHoldoutDir : null,
              roBinds: [
                programLock.evalDir,
                ...(splitKind === "holdout" && existsSync(effectiveHoldoutDir)
                  ? [effectiveHoldoutDir]
                  : []),
              ],
              writableExtra: [outDir],
            }
          : null;

        const evalEnv = buildMutationEnv({
          kind: "eval",
          extraFixed: {
            RSI_SPLIT: splitKind,
            RSI_OUT_DIR: outDir,
          },
        });

        const procRes = await runBoundedProcess({
          argv: resolvedArgv,
          cwd: wtInfo.worktree,
          env: evalEnv,
          timeoutMs: spec.timeoutMs,
          sandbox: evalSandbox,
          bwrapBin: sandboxCheck.bwrapBin,
        });

        if (procRes.timedOut || procRes.exitCode !== 0 || procRes.signal) {
          lastEvalDurationMs = +(performance.now() - evalStart).toFixed(2);
          return {
            totalScore: 0,
            deterministicScore: 0,
            hardGatesPassed: false,
            lowestComponents: [],
            components: [],
            metricVector: {},
          };
        }

        samples.push(parseEvaluationStdout(procRes.stdout, splitKind));
      }

      lastEvalDurationMs = +(performance.now() - evalStart).toFixed(2);

      if (
        samples.some(
          (s) => !s.hardGatesPassed || typeof s.totalScore !== "number" || !Number.isFinite(s.totalScore)
        )
      ) {
        return {
          totalScore: 0,
          deterministicScore: 0,
          hardGatesPassed: false,
          lowestComponents: samples[0]?.lowestComponents || [],
          components: samples[0]?.components || [],
          metricVector: samples[0]?.metricVector || {},
        };
      }

      const first = samples[0];
      const observedMetricIds = Object.keys(first.metricVector);
      if (splitKind === "train") {
        if (!pinnedMetricIds && observedMetricIds.length > 0) {
          pinnedMetricIds = new Set(observedMetricIds);
        } else if (pinnedMetricIds && pinnedMetricIds.size > 0) {
          const sameSize = observedMetricIds.length === pinnedMetricIds.size;
          const allPresent =
            sameSize && observedMetricIds.every((id) => pinnedMetricIds?.has(id));
          if (!allPresent) {
            return {
              totalScore: 0,
              deterministicScore: 0,
              hardGatesPassed: false,
              failedGates: ["METRIC_SET_CHANGED"],
              lowestComponents: first.lowestComponents,
              components: first.components,
              metricVector: first.metricVector,
            };
          }
        }
      }

      const medTotal = median(samples.map((s) => s.totalScore));
      const allHaveDet = samples.every(
        (s) => typeof s.deterministicScore === "number" && Number.isFinite(s.deterministicScore)
      );
      const medDet = allHaveDet
        ? median(samples.map((s) => /** @type {number} */ (s.deterministicScore)))
        : null;

      return {
        totalScore: medTotal,
        deterministicScore: medDet ?? undefined,
        hardGatesPassed: true,
        lowestComponents: first.lowestComponents,
        components: first.components,
        metricVector: first.metricVector,
      };
    };

    // 기준선 평가 전 잠금 무결성 1회 선검증
    const initialLockVerify = verifyProgramLock(programLock, {
      worktree: wtInfo.worktree,
      hardenedGit,
    });
    if (!initialLockVerify.intact) {
      return {
        ok: false,
        exitCode: 2,
        code: initialLockVerify.reasonCode || "INITIAL_LOCK_TAMPERED",
        error: `기준선 평가 전 잠금 검증 실패: ${initialLockVerify.tamperedFiles.join(", ")}`,
        runId,
      };
    }

    // 7. 변이 어댑터 생성 ({EVAL_DIR} 치환 및 /tmp 하위 외부 실행 스크립트 읽기 전용 바인드 지원)
    const resolveMutArgv = (rawArr) =>
      (rawArr || []).map((tok) => String(tok).replaceAll("{EVAL_DIR}", programLock.evalDir));

    const resolvedMutArgv = contract.mutation.argv ? resolveMutArgv(contract.mutation.argv) : null;
    const resolvedMutTemplate = contract.mutation.argvTemplate
      ? resolveMutArgv(contract.mutation.argvTemplate)
      : null;

    const extraMutRoBinds = [];
    for (const tok of resolvedMutArgv || resolvedMutTemplate || []) {
      if (tok.startsWith("/tmp/") && existsSync(tok) && !tok.startsWith(`${runDir}${path.sep}`)) {
        extraMutRoBinds.push(tok);
      }
      if (tok.startsWith(programLock.evalDir) && existsSync(programLock.evalDir)) {
        extraMutRoBinds.push(programLock.evalDir);
      }
    }

    const baseMutationSandbox = useSandbox
      ? {
          worktree: wtInfo.worktree,
          readOnlyWorktree: false,
          shareNet: contract.mutation.network === "shared",
          runDir,
          holdoutDir: effectiveHoldoutDir,
          roBinds: [...new Set(extraMutRoBinds)],
        }
      : null;

    const mutationEnv = buildMutationEnv({
      kind: contract.mutation.adapter,
      passEnv: contract.mutation.passEnv,
    });

    const adapterInstance =
      contract.mutation.adapter === "patch-json"
        ? createPatchJsonAdapter({
            argv: /** @type {string[]} */ (resolvedMutArgv),
            worktree: wtInfo.worktree,
            allowedPatterns: contract.scope.allowedPatterns,
            forbiddenPatterns: programLock.effectiveForbiddenPatterns,
            timeoutMs: contract.mutation.timeoutMs,
            sandbox: baseMutationSandbox,
            env: mutationEnv,
          })
        : contract.mutation.adapter === "command"
          ? createCommandAdapter({
              argv: /** @type {string[]} */ (resolvedMutArgv),
              worktree: wtInfo.worktree,
              timeoutMs: contract.mutation.timeoutMs,
              sandbox: baseMutationSandbox,
              env: mutationEnv,
            })
          : createAgentCliAdapter({
              argvTemplate: /** @type {string[]} */ (resolvedMutTemplate),
              worktree: wtInfo.worktree,
              runDir,
              timeoutMs: contract.mutation.timeoutMs,
              shareNet: contract.mutation.network === "shared",
              sandbox: baseMutationSandbox,
              env: mutationEnv,
            });

    const startSha = guarded.workspace.getHeadSha();
    let runStartWritten = false;
    let totalSavedPatchBytes = 0;
    const maxTotalPatchBytes = options.maxTotalPatchBytes ?? DEFAULT_MAX_TOTAL_PATCH_BYTES;
    /** @type {Array<Record<string, any>>} */
    const v2IterationRecords = [];

    const writeRunStartIfNeeded = (trainBase, holdoutBase) => {
      if (runStartWritten) return;
      runStartWritten = true;
      baselineMetricVector = trainBase.metricVector || {};
      appendLedgerV2Record(ledgerPath, {
        schema: "rsi-ledger/2",
        type: "run_start",
        runId,
        lineageId,
        project: contract.project,
        worktree: wtInfo.worktree,
        branch: wtInfo.branch,
        trustedBaseSha: programLock.trustedBaseSha,
        startSha,
        programSha256: programLock.programSha256,
        lockSha256: programLock.lockSha256,
        evaluatorRuntimeSha256: programLock.evaluatorRuntimeSha256,
        adapter: { kind: contract.mutation.adapter },
        sandbox: useSandbox ? "bwrap" : "unsandboxed",
        startedAtKst: formatKstTimestamp(),
        baseline: {
          train: trainBase.totalScore,
          holdout: holdoutBase ? holdoutBase.totalScore : null,
          holdoutPassed: holdoutBase ? holdoutBase.hardGatesPassed : null,
          metricVector: baselineMetricVector,
        },
      });
    };

    let cachedInitialTrain = null;
    let baselineEvaluated = false;

    const maxIterations =
      typeof options.maxIterationsOverride === "number" && options.maxIterationsOverride > 0
        ? Math.min(options.maxIterationsOverride, contract.budget.maxIterations)
        : contract.budget.maxIterations;

    let summary;
    try {
      summary = await runHillClimbLoop({
        maxIterations,
        maxWallTimeMs: contract.budget.maxWallTimeMs,
        maxConsecutiveReverts: contract.budget.maxConsecutiveReverts,
        maxConsecutiveErrors: contract.budget.maxConsecutiveErrors,
        minImprovement: contract.budget.minImprovement,
        holdoutTolerance: contract.budget.holdoutTolerance,
        cumulativeHoldoutTolerance: contract.budget.cumulativeHoldoutTolerance,
        requireHoldout: Boolean(contract.evaluation.holdout),
        requireDeterministicGain: contract.evaluation.requireDeterministicGain,
        scopeFence: {
          allowedPatterns: contract.scope.allowedPatterns,
          forbiddenPatterns: programLock.effectiveForbiddenPatterns,
          requireAllowedPatterns: true,
        },
        workspace: guarded.workspace,
        guard: guarded.guard,
        redactHistory: redactHistoryForProposer,
        sanitizeHypothesis: sanitizeSubject,
        evaluateTrain: async () => {
          const res = await invokeEvalSpec(contract.evaluation.train, "train");
          if (!baselineEvaluated) {
            cachedInitialTrain = res;
            if (!contract.evaluation.holdout && res.hardGatesPassed) {
              baselineEvaluated = true;
              writeRunStartIfNeeded(res, null);
            }
          }
          return res;
        },
        evaluateHoldout: contract.evaluation.holdout
          ? async () => {
              if (!baselineEvaluated) {
                const hRes = await invokeEvalSpec(contract.evaluation.holdout, "holdout");
                baselineEvaluated = true;
                if (cachedInitialTrain && cachedInitialTrain.hardGatesPassed && hRes.hardGatesPassed) {
                  writeRunStartIfNeeded(cachedInitialTrain, hRes);
                }
                return hRes;
              }
              if (holdoutQueriesUsed >= contract.budget.maxHoldoutQueries) {
                return { totalScore: Number.NaN, hardGatesPassed: false };
              }
              holdoutQueriesUsed += 1;
              return invokeEvalSpec(contract.evaluation.holdout, "holdout");
            }
          : undefined,
        proposeMutation: async (ctx) => {
          currentIteration = ctx.iteration;
          stagedPatchBuf = null;
          lastMutationDurationMs = 0;
          lastEvalDurationMs = 0;
          const mutStart = performance.now();
          try {
            const prop = await adapterInstance.propose({
              ...ctx,
              instructions: programLock.instructions,
              allowedPatterns: contract.scope.allowedPatterns,
            });
            lastMutationDurationMs = +(performance.now() - mutStart).toFixed(2);
            return prop;
          } catch (err) {
            lastMutationDurationMs = +(performance.now() - mutStart).toFixed(2);
            throw err;
          }
        },
        onRecord: async (rec, extra) => {
          const nodeId = computeNodeId(runId, rec.iteration);
          let patchSha256 = null;
          let patchPath = null;
          let patchBytes = 0;

          if (stagedPatchBuf && stagedPatchBuf.length > 0) {
            patchSha256 = sha256Hex(stagedPatchBuf);
            patchBytes = stagedPatchBuf.length;
            if (
              patchBytes <= DEFAULT_MAX_SINGLE_PATCH_BYTES &&
              totalSavedPatchBytes + patchBytes <= maxTotalPatchBytes
            ) {
              const relPatch = `patches/${nodeId}.patch`;
              const absPatch = path.join(runDir, relPatch);
              writeFileSync(absPatch, stagedPatchBuf, { mode: 0o444 });
              patchPath = relPatch;
              totalSavedPatchBytes += patchBytes;
            }
          }

          const candTrain = extra?.candidateTrain || null;
          const candHoldout = extra?.candidateHoldout || null;
          const candMetricVec = candTrain?.metricVector || {};

          const stone = classifySteppingStone({
            action: rec.action,
            reasonCode: rec.reasonCode,
            trainDelta: rec.trainDelta,
            baselineMetricVector,
            candidateMetricVector: candMetricVec,
            hardGatesPassed: candTrain ? candTrain.hardGatesPassed : false,
          });

          const v2Rec = {
            schema: "rsi-ledger/2",
            type: "iteration",
            runId,
            lineageId,
            nodeId,
            parentNodeId: currentParentNodeId,
            parentSha: extra?.parentSha ?? rec.headSha,
            candidateSha: rec.action === "KEEP" ? extra?.candidateSha ?? rec.headSha : null,
            resultSha: rec.headSha,
            patchSha256,
            patchPath,
            patchBytes,
            iteration: rec.iteration,
            hypothesis: rec.hypothesis,
            changedFiles: rec.changedFiles || [],
            action: rec.action,
            reasonCode: rec.reasonCode,
            scores: {
              train: rec.candidateTrainScore,
              trainAfter: rec.trainScoreAfter,
              trainDelta: rec.trainDelta,
              holdoutEvaluated: Boolean(candHoldout),
              holdout: candHoldout ? candHoldout.totalScore : null,
              holdoutDelta: rec.holdoutDelta,
              deterministic:
                typeof candTrain?.deterministicScore === "number"
                  ? candTrain.deterministicScore
                  : null,
              metricVector: candMetricVec,
            },
            steppingStoneReason: stone.steppingStoneReason,
            archiveEligible: stone.archiveEligible,
            durationMs: {
              mutation: lastMutationDurationMs,
              eval: lastEvalDurationMs,
            },
            details: rec.details,
            loggedAtKst: formatKstTimestamp(),
          };

          appendLedgerV2Record(ledgerPath, v2Rec);
          v2IterationRecords.push(v2Rec);

          if (rec.action === "KEEP") {
            currentParentNodeId = nodeId;
            if (Object.keys(candMetricVec).length > 0) {
              baselineMetricVector = candMetricVec;
            }
          }
        },
      });
    } catch (err) {
      return {
        ok: false,
        exitCode: 2,
        code: "BASELINE_OR_LOOP_FAILED",
        error: err instanceof Error ? err.message : String(err),
        runId,
      };
    }

    const branchSuggestions = buildBranchSuggestions(v2IterationRecords, summary.stopReason);
    appendLedgerV2Record(ledgerPath, {
      schema: "rsi-ledger/2",
      type: "run_end",
      runId,
      lineageId,
      stopReason: summary.stopReason,
      finalHeadSha: summary.finalHeadSha,
      keptCount: summary.keptCount,
      revertedCount: summary.revertedCount,
      errorCount: summary.errorCount,
      initialScore: summary.initialScore,
      finalScore: summary.finalScore,
      initialHoldoutScore: summary.initialHoldoutScore,
      finalHoldoutScore: summary.finalHoldoutScore,
      branchSuggestions,
      endedAtKst: formatKstTimestamp(),
    });

    const tamperedStopReasons = new Set([
      "GIT_CONTROL_TAMPERED",
      "SENTINEL_TAMPERED",
      "EVALUATOR_RUNTIME_TAMPERED",
    ]);
    const tamperedStopped = tamperedStopReasons.has(summary.stopReason);

    return {
      ok: !tamperedStopped,
      exitCode: tamperedStopped ? 3 : 0,
      runId,
      lineageId,
      project: contract.project,
      worktree: wtInfo.worktree,
      branch: wtInfo.branch,
      trustedBaseSha: programLock.trustedBaseSha,
      startSha,
      finalHeadSha: summary.finalHeadSha,
      stopReason: summary.stopReason,
      keptCount: summary.keptCount,
      revertedCount: summary.revertedCount,
      errorCount: summary.errorCount,
      initialScore: summary.initialScore,
      finalScore: summary.finalScore,
      totalImprovement: summary.totalImprovement,
      branchSuggestions,
      runDir,
      ledgerPath,
    };
  } finally {
    wtLock.release();
  }
}

/**
 * 런 디렉터리(`program.lock.json`, 스냅샷, 패치 해시, 원장 v2)의 사후 무결성을 검증한다.
 * @param {{ runDir: string, worktree?: string }} options
 */
export function verifyRunDirectory(options) {
  const runDir = path.resolve(options.runDir);
  const lockJsonPath = path.join(runDir, "program.lock.json");
  const ledgerPath = path.join(runDir, "ledger.jsonl");

  if (!existsSync(lockJsonPath)) {
    return {
      ok: false,
      exitCode: 2,
      issues: [`program.lock.json 파일을 찾을 수 없습니다: ${lockJsonPath}`],
    };
  }

  /** @type {string[]} */
  const issues = [];
  let lockData;
  try {
    lockData = JSON.parse(readRegularFileNoFollow(lockJsonPath).buffer.toString("utf8"));
  } catch (err) {
    return {
      ok: false,
      exitCode: 2,
      issues: [`program.lock.json 읽기 실패: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  // 스냅샷 파일 재해시 검사
  for (const [key, spec] of Object.entries(lockData.files || {})) {
    try {
      const snap = readRegularFileNoFollow(spec.snapshotPath);
      if (sha256Hex(snap.buffer) !== spec.sha256) {
        issues.push(`스냅샷 해시 불일치: ${key}`);
      }
    } catch {
      issues.push(`스냅샷 파일 누락 또는 링크 변조: ${key}`);
    }
  }

  // worktree가 함께 주어지면 3면 검증 수행
  if (options.worktree) {
    const fullCheck = verifyProgramLock(lockData, { worktree: options.worktree });
    if (!fullCheck.intact) {
      issues.push(...fullCheck.tamperedFiles);
    }
  }

  // 원장 및 패치 무결성 검사
  if (existsSync(ledgerPath)) {
    const { records, corruptLines } = readRsiLedger(ledgerPath);
    if (corruptLines > 0) {
      issues.push(`원장에 손상된 JSONL 행이 ${corruptLines}건 존재합니다.`);
    }
    for (const rec of records) {
      if (rec.type === "iteration" && rec.patchPath && rec.patchSha256) {
        const absPatch = path.join(runDir, rec.patchPath);
        try {
          const { buffer } = readRegularFileNoFollow(absPatch);
          if (sha256Hex(buffer) !== rec.patchSha256) {
            issues.push(`보존 패치 해시 불일치: ${rec.patchPath}`);
          }
        } catch {
          issues.push(`보존 패치 파일 누락: ${rec.patchPath}`);
        }
      }
    }
  }

  return {
    ok: issues.length === 0,
    exitCode: issues.length === 0 ? 0 : 2,
    runDir,
    lockSha256: lockData.lockSha256 ?? null,
    issues,
  };
}

/**
 * 런 디렉터리 원장으로부터 `formatAttentionDigest` 3줄 요약을 생성한다.
 * @param {{ runDir: string, label?: string }} options
 */
export function buildRunDigestFromDir(options) {
  const runDir = path.resolve(options.runDir);
  const ledgerPath = path.join(runDir, "ledger.jsonl");
  const { records } = readRsiLedger(ledgerPath);

  const startRec = records.find((r) => r.type === "run_start");
  const endRec = records.find((r) => r.type === "run_end");
  const iterRecs = records.filter((r) => r.type === "iteration");

  if (!startRec) {
    throw new Error(`유효한 run_start 레코드를 찾을 수 없습니다: ${ledgerPath}`);
  }

  const initialScore = startRec.baseline?.train ?? 0;
  const finalScore = endRec?.finalScore ?? initialScore;
  const summary = {
    initialScore,
    finalScore,
    totalImprovement: +(finalScore - initialScore).toFixed(4),
    initialHoldoutScore: startRec.baseline?.holdout ?? null,
    finalHoldoutScore: endRec?.finalHoldoutScore ?? startRec.baseline?.holdout ?? null,
    iterationsRun: iterRecs.length,
    keptCount: endRec?.keptCount ?? iterRecs.filter((r) => r.action === "KEEP").length,
    revertedCount: endRec?.revertedCount ?? iterRecs.filter((r) => r.action !== "KEEP").length,
    errorCount: endRec?.errorCount ?? iterRecs.filter((r) => r.action === "ERROR").length,
    finalHeadSha: endRec?.finalHeadSha ?? startRec.startSha,
    stopReason: endRec?.stopReason ?? "INCOMPLETE_RUN",
    history: iterRecs.map((r) => ({
      iteration: r.iteration,
      hypothesis: r.hypothesis,
      action: r.action,
      trainDelta: r.scores?.trainDelta ?? 0,
    })),
  };

  return {
    runId: startRec.runId,
    digest: formatAttentionDigest(summary, options.label || startRec.project || "자율 개선 루프"),
    summary,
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
 * `rsi-runner` CLI 메인 진입점.
 * @param {string[]} [argv]
 */
export async function main(argv = process.argv.slice(2)) {
  if (argv.length === 0 || argv.includes("-h") || argv.includes("--help")) {
    console.log(
      [
        "사용법:",
        "  rsi-runner lock    --worktree <abs> --program-ref <sha>:<path> [--run-dir <abs>] [--compact]",
        "  rsi-runner run     --worktree <abs> --program-ref <sha>:<path> [--run-id <id>] [--state-dir <abs>]",
        "                     [--run-dir <abs>] [--holdout-dir <abs>] [--max-iterations <N>] [--dry-run]",
        "                     [--allow-unsandboxed] [--compact]",
        "  rsi-runner verify  --run-dir <abs> [--worktree <abs>] [--compact]",
        "  rsi-runner recover --run-dir <abs> [--worktree <abs>] [--compact]",
        "  rsi-runner digest  --run-dir <abs> [--label <이름>] [--compact]",
      ].join("\n")
    );
    return 0;
  }

  const sub = argv[0];
  const compact = argv.includes("--compact");
  const emit = (obj) => {
    console.log(compact ? JSON.stringify(obj) : JSON.stringify(obj, null, 2));
  };

  if (sub === "lock") {
    const worktree = getOpt(argv, "--worktree");
    const programRef = getOpt(argv, "--program-ref");
    if (!worktree || !programRef) {
      emit({ ok: false, code: "MISSING_ARGS", error: "--worktree 및 --program-ref가 필요합니다." });
      return 2;
    }
    const runId = getOpt(argv, "--run-id") || generateRunId();
    const stateDir = getOpt(argv, "--state-dir") || getDefaultRsiStateDir();
    const runDir = getOpt(argv, "--out") || getOpt(argv, "--run-dir") || path.join(stateDir, runId);
    try {
      const git = createHardenedGit(worktree);
      const wtInfo = assertIsolatedRsiWorktree(git.worktree, {
        requireLinkedWorktree: true,
        requiredBranchPrefix: "rsi/",
        hardenedGit: git,
      });
      const lock = createProgramLock({
        worktree: wtInfo.worktree,
        programRef,
        runDir,
        runId,
        hardenedGit: git,
        runtimeEntryFiles: [__filename],
      });
      emit({
        ok: true,
        runId,
        runDir: lock.runDir,
        trustedBaseSha: lock.trustedBaseSha,
        programSha256: lock.programSha256,
        lockSha256: lock.lockSha256,
        project: lock.contract.project,
        allowedPatterns: lock.contract.scope.allowedPatterns,
      });
      return 0;
    } catch (err) {
      emit({
        ok: false,
        code: err?.code || "LOCK_ERROR",
        error: err instanceof Error ? err.message : String(err),
      });
      return 2;
    }
  }

  if (sub === "run") {
    const worktree = getOpt(argv, "--worktree");
    const programRef = getOpt(argv, "--program-ref");
    if (!worktree || !programRef) {
      emit({ ok: false, code: "MISSING_ARGS", error: "--worktree 및 --program-ref가 필요합니다." });
      return 2;
    }
    const maxIterStr = getOpt(argv, "--max-iterations");
    const res = await executeRsiRun({
      worktree,
      programRef,
      runId: getOpt(argv, "--run-id"),
      stateDir: getOpt(argv, "--state-dir"),
      runDir: getOpt(argv, "--run-dir"),
      holdoutDir: getOpt(argv, "--holdout-dir"),
      maxIterationsOverride: maxIterStr ? Number(maxIterStr) : undefined,
      dryRun: argv.includes("--dry-run"),
      allowUnsandboxed: argv.includes("--allow-unsandboxed"),
    });
    emit(res);
    return res.exitCode;
  }

  if (sub === "verify") {
    const runDir = getOpt(argv, "--run-dir");
    if (!runDir) {
      emit({ ok: false, code: "MISSING_ARGS", error: "--run-dir 옵션이 필요합니다." });
      return 2;
    }
    const res = verifyRunDirectory({
      runDir,
      worktree: getOpt(argv, "--worktree"),
    });
    emit(res);
    return res.exitCode;
  }

  if (sub === "recover") {
    const runDir = getOpt(argv, "--run-dir");
    if (!runDir) {
      emit({ ok: false, code: "MISSING_ARGS", error: "--run-dir 옵션이 필요합니다." });
      return 2;
    }
    const ledgerPath = path.join(path.resolve(runDir), "ledger.jsonl");
    const { records } = readRsiLedger(ledgerPath);
    const startRec = records.find((r) => r.type === "run_start");
    const wtPath = getOpt(argv, "--worktree") || startRec?.worktree;
    if (!wtPath || !existsSync(wtPath)) {
      emit({
        ok: false,
        status: "quarantined",
        code: "WORKTREE_MISSING",
        error: "복구 대조할 워크트리 경로를 확인할 수 없습니다.",
      });
      return 4;
    }
    const git = createHardenedGit(wtPath);
    const currentHeadSha = git.execText(["rev-parse", "HEAD"]).trim();
    const recRes = analyzeLedgerRecovery({ ledgerPath, currentHeadSha });
    emit(recRes);
    return recRes.exitCode;
  }

  if (sub === "digest") {
    const runDir = getOpt(argv, "--run-dir");
    if (!runDir) {
      emit({ ok: false, code: "MISSING_ARGS", error: "--run-dir 옵션이 필요합니다." });
      return 2;
    }
    const res = buildRunDigestFromDir({
      runDir,
      label: getOpt(argv, "--label"),
    });
    if (compact) {
      emit(res);
    } else {
      console.log(res.digest);
    }
    return 0;
  }

  emit({ ok: false, code: "UNKNOWN_SUBCOMMAND", error: `지원하지 않는 하위 명령: ${sub}` });
  return 2;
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
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      console.error(
        JSON.stringify({
          ok: false,
          code: "UNHANDLED_RUNNER_ERROR",
          error: err instanceof Error ? err.message : String(err),
        })
      );
      process.exitCode = 1;
    });
}
