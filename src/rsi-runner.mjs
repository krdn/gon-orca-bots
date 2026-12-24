#!/usr/bin/env node
/**
 * 커널 샌드박스·3면 프로그램 잠금·v2 계통 원장 기반 무인 RSI 등반 드라이버 CLI (`rsi-runner.mjs`).
 *
 * 2차 적대적 교차 감사 보완 불변식:
 * - 고정 경로 커널 `flock` 워크트리 배타 잠금(`/tmp/orca-lock-rsi-<wtSha16>.lock`) 및 `runDir` 재사용 금지.
 * - Holdout 스냅샷(`<runDir>/holdout-snap/`) 물리 분리 및 변이·Train 평가 샌드박스에서 Holdout 3경로 완전 마스킹.
 * - 결정론 점수 자동 복제 금지, `{OUT_DIR}/result.json` 우선 채널 및 단일 JSON 엄격 파싱(마지막 줄 폴백 제거),
 *   `noiseRuns` 전수 샘플 계약·지표 불변성 검증.
 * - 임시 인덱스(`GIT_INDEX_FILE`) 기반 `git diff --binary` 패치 보존, 비복구 격리 종료 코드(`3`), 전수 예외 종료 구분(`1`).
 */

import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createEgressGateway } from "./egress-gateway.mjs";
import { formatAttentionDigest, runHillClimbLoop } from "./rsi-climber.mjs";
import {
  buildMutationEnv,
  createAgentCliAdapter,
  createCommandAdapter,
  createPatchJsonAdapter,
  detectSandbox,
  runBoundedProcess,
} from "./rsi-exec.mjs";
import { buildBridgeEnvMap, DEFAULT_EGRESS_BRIDGE_PATH } from "./sandbox-runtime.mjs";
import {
  assertIsolatedRsiWorktree,
  computeImportClosure,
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
  computeLockDigestSha256,
  computeNodeId,
  createProgramLock,
  DEFAULT_MAX_SINGLE_PATCH_BYTES,
  DEFAULT_MAX_TOTAL_PATCH_BYTES,
  formatKstTimestamp,
  readRsiLedger,
  validateLedgerTransitions,
  verifyProgramLock,
} from "./rsi-program.mjs";

const __filename = fileURLToPath(import.meta.url);

const FLOCK_AVAILABLE = (() => {
  const r = spawnSync("flock", ["--version"], { encoding: "utf8", timeout: 3000 });
  return !r.error && r.status === 0;
})();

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
 * `stateDir`와 무관하게 동일 워크트리에 대해 항상 동일한 고정 배타 잠금 파일 경로를 반환한다.
 * @param {string} worktreeRealPath
 * @returns {string}
 */
export function resolveWorktreeLockPath(worktreeRealPath) {
  const real = realpathSync(path.resolve(worktreeRealPath));
  return `/tmp/orca-lock-rsi-${sha256Hex(real).slice(0, 16)}.lock`;
}

/**
 * 커널 `flock(LOCK_EX | LOCK_NB)` 기반으로 워크트리 단일 작성자 배타 잠금을 획득한다.
 * 스태일 파일 삭제(unlink) 경쟁 없이 프로세스 수명과 1:1로 묶인다.
 *
 * @param {string} worktreeRealPath
 * @param {string} runId
 * @returns {Promise<{ lockPath: string, release: () => Promise<void> }>}
 */
export async function acquireWorktreeRunLock(worktreeRealPath, runId) {
  const lockPath = resolveWorktreeLockPath(worktreeRealPath);

  if (FLOCK_AVAILABLE) {
    const holder = spawn(
      "flock",
      [
        "-n",
        "-E",
        "42",
        lockPath,
        process.execPath,
        "-e",
        'process.stdout.write("LOCKED\\n"); process.stdin.resume(); process.stdin.on("end", () => process.exit(0));',
      ],
      {
        stdio: ["pipe", "pipe", "pipe"],
      }
    );

    const acquired = await new Promise((resolve, reject) => {
      let stdoutBuf = "";
      holder.stdout.on("data", (chunk) => {
        stdoutBuf += chunk.toString("utf8");
        if (stdoutBuf.includes("LOCKED")) {
          resolve(true);
        }
      });
      holder.once("error", (err) => reject(err));
      holder.once("close", (code) => {
        if (code === 42) {
          resolve(false);
        } else if (!stdoutBuf.includes("LOCKED")) {
          reject(new Error(`flock 잠금 프로세스 비정상 종료(code=${code})`));
        }
      });
    });

    if (!acquired) {
      const lockErr = /** @type {Error & { code: string }} */ (
        new Error(`워크트리(${worktreeRealPath})에 이미 실행 중인 RSI 커널 배타 잠금이 존재합니다(${lockPath}).`)
      );
      lockErr.code = "WORKTREE_ALREADY_LOCKED";
      throw lockErr;
    }

    return {
      lockPath,
      async release() {
        await new Promise((resolve) => {
          holder.once("close", () => resolve(undefined));
          try {
            holder.stdin.end();
          } catch {
            try {
              holder.kill("SIGTERM");
            } catch {
              // 무시
            }
            resolve(undefined);
          }
          setTimeout(() => {
            try {
              holder.kill("SIGKILL");
            } catch {
              // 무시
            }
            resolve(undefined);
          }, 500);
        });
      },
    };
  }

  // flock 미설치 환경용 원자적 디렉터리 잠금 폴백
  const dirLockPath = `${lockPath}.d`;
  try {
    mkdirSync(dirLockPath, { mode: 0o700 });
    writeFileSync(
      path.join(dirLockPath, "owner.json"),
      JSON.stringify({ pid: process.pid, runId, worktree: worktreeRealPath }),
      "utf8"
    );
  } catch {
    const lockErr = /** @type {Error & { code: string }} */ (
      new Error(`워크트리(${worktreeRealPath})에 이미 실행 중인 RSI 배타 잠금이 존재합니다.`)
    );
    lockErr.code = "WORKTREE_ALREADY_LOCKED";
    throw lockErr;
  }

  return {
    lockPath: dirLockPath,
    async release() {
      rmSync(dirLockPath, { recursive: true, force: true });
    },
  };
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
 * 단일 JSON 평가 결과 문자열을 엄격 검증·정규화한다.
 * - 마지막 줄 폴백을 절대 사용하지 않으며 전체 문자열이 단일 유효 JSON 객체 1개여야 한다(stdout 위조 차단).
 * - `deterministicScore` 누락 시 `totalScore`를 자동 복제하지 않고 `null`을 그대로 보존한다.
 * - 제안기로 전달될 `lowestComponents`는 안전한 스칼라 화이트리스트 구조로만 추출한다.
 *
 * @param {string} rawJsonText
 * @param {string} phaseLabel
 */
export function parseStrictEvaluationJson(rawJsonText, phaseLabel) {
  const trimmed = String(rawJsonText || "").trim();
  if (!trimmed || !trimmed.startsWith("{") || !trimmed.endsWith("}")) {
    return {
      valid: false,
      totalScore: Number.NaN,
      deterministicScore: null,
      hardGatesPassed: false,
      lowestComponents: [],
      components: [],
      metricVector: {},
      error: `${phaseLabel} 평가 출력이 단일 JSON 객체 형식이 아닙니다.`,
    };
  }

  let parsed = null;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return {
      valid: false,
      totalScore: Number.NaN,
      deterministicScore: null,
      hardGatesPassed: false,
      lowestComponents: [],
      components: [],
      metricVector: {},
      error: `${phaseLabel} 평가 출력 단일 JSON 파싱 실패(다중 JSON 또는 로그 혼입 차단).`,
    };
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {
      valid: false,
      totalScore: Number.NaN,
      deterministicScore: null,
      hardGatesPassed: false,
      lowestComponents: [],
      components: [],
      metricVector: {},
      error: `${phaseLabel} 평가 출력이 객체가 아닙니다.`,
    };
  }

  const totalScore =
    typeof parsed.totalScore === "number" && Number.isFinite(parsed.totalScore)
      ? parsed.totalScore
      : Number.NaN;

  // 결정론 점수 자동 복제 금지: 명시적 유한 숫자일 때만 인정
  const deterministicScore =
    typeof parsed.deterministicScore === "number" && Number.isFinite(parsed.deterministicScore)
      ? parsed.deterministicScore
      : null;

  const hardGatesPassed = parsed.hardGatesPassed === true;
  const rawComponents = Array.isArray(parsed.components) ? parsed.components : [];
  const components = rawComponents
    .filter((c) => c && typeof c === "object" && typeof c.id === "string")
    .map((c) => ({
      id: String(c.id).replace(/[^a-zA-Z0-9._:-]/g, "_").slice(0, 64),
      kind: c.kind === "taste" ? "taste" : "deterministic",
      normalizedScore:
        typeof c.normalizedScore === "number" && Number.isFinite(c.normalizedScore)
          ? +c.normalizedScore.toFixed(4)
          : 0,
      weight:
        typeof c.weight === "number" && Number.isFinite(c.weight) && c.weight > 0
          ? +c.weight.toFixed(4)
          : 1,
    }));

  const lowestComponents = [...components].sort((a, b) => a.normalizedScore - b.normalizedScore);

  /** @type {Record<string, number>} */
  const metricVector = {};
  if (parsed.metricVector && typeof parsed.metricVector === "object" && !Array.isArray(parsed.metricVector)) {
    for (const [k, v] of Object.entries(parsed.metricVector)) {
      if (typeof v === "number" && Number.isFinite(v)) {
        metricVector[String(k)] = v;
      }
    }
  } else {
    for (const comp of components) {
      metricVector[comp.id] = comp.normalizedScore;
    }
  }

  return {
    valid: true,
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
 */
function checkAntiBloatFence(hardenedGit, changeSet, antiBloat) {
  if (antiBloat.maxNetAddedLines === null && antiBloat.maxNetAddedBytes === null) {
    return { ok: true };
  }

  let netLines = 0;
  let netBytes = 0;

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
 * 워크트리 기본 인덱스를 건드리지 않고 임시 인덱스(`GIT_INDEX_FILE`)를 사용해
 * 미추적 파일·바이너리·무개행 파일까지 `git apply` 호환이 보장되는 `git diff --binary` 패치를 생성한다.
 *
 * @param {ReturnType<typeof createHardenedGit>} hardenedGit
 * @param {ReturnType<typeof import("./rsi-guard.mjs").collectChangeSet> | null} changeSet
 * @param {string} scratchDir
 * @returns {Buffer | null}
 */
function buildCandidatePatchBuffer(hardenedGit, changeSet, scratchDir) {
  if (!changeSet || changeSet.entries.length === 0) return null;
  const tmpIndex = path.join(
    scratchDir,
    `.tmp-patch-idx-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  );
  const envOverrides = { GIT_INDEX_FILE: tmpIndex };
  const verifiedPaths = changeSet.entries.map((e) => e.path);
  const nulPaths = Buffer.from(`${verifiedPaths.join("\0")}\0`, "utf8");

  try {
    hardenedGit.execBuffer(["read-tree", changeSet.safeSha], { envOverrides });
    hardenedGit.execBuffer(["add", "-A", "--pathspec-from-file=-", "--pathspec-file-nul"], {
      input: nulPaths,
      envOverrides,
    });
    const patchBuf = hardenedGit.execBuffer(
      [
        "diff",
        "--cached",
        "--binary",
        "--no-renames",
        "--no-ext-diff",
        "--no-textconv",
        changeSet.safeSha,
      ],
      { envOverrides }
    );
    return patchBuf.length > 0 ? patchBuf : null;
  } catch {
    return null;
  } finally {
    rmSync(tmpIndex, { force: true });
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

  // 3. 고정 경로 커널 flock 배타 잠금 획득
  let wtLock;
  try {
    wtLock = await acquireWorktreeRunLock(wtInfo.worktree, runId);
  } catch (err) {
    return {
      ok: false,
      exitCode: 2,
      code: err?.code || "WORKTREE_ALREADY_LOCKED",
      error: err instanceof Error ? err.message : String(err),
      runId,
    };
  }

  /** @type {Awaited<ReturnType<typeof createEgressGateway>> | null} */
  let egressGateway = null;

  try {
    // 4. 신뢰 baseSha의 Git blob으로부터 프로그램 잠금 및 스냅샷 생성 (기존 runDir 재사용 즉시 거부)
    let programLock;
    try {
      programLock = createProgramLock({
        worktree: wtInfo.worktree,
        programRef: options.programRef,
        runDir,
        runId,
        hardenedGit,
        runtimeEntryFiles: [__filename],
        allowInsecureLoopbackForTest: options.allowInsecureLoopbackForTest === true,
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
    const securityWarnings = Array.isArray(contract.securityWarnings) ? [...contract.securityWarnings] : [];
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
        mutationNetwork: contract.mutation.network,
        securityWarnings,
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
      : programLock.holdoutSnapDir;

    if (options.holdoutDir) {
      const resolvedOptHoldout = existsSync(effectiveHoldoutDir)
        ? realpathSync(effectiveHoldoutDir)
        : effectiveHoldoutDir;
      if (
        resolvedOptHoldout === wtInfo.worktree ||
        resolvedOptHoldout.startsWith(`${wtInfo.worktree}${path.sep}`) ||
        wtInfo.worktree.startsWith(`${resolvedOptHoldout}${path.sep}`)
      ) {
        return {
          ok: false,
          exitCode: 2,
          code: "EXTERNAL_PATH_OVERLAPS_WORKTREE",
          error: `--holdout-dir('${effectiveHoldoutDir}')는 워크트리('${wtInfo.worktree}')와 중첩될 수 없습니다.`,
          runId,
        };
      }
    }

    // 변이 및 Train 평가에서 완전히 가려야 할 모든 Holdout 관련 경로 목록
    const allSecretHoldoutPaths = [
      ...new Set([
        programLock.holdoutSnapDir,
        effectiveHoldoutDir,
        ...contract.frozen.externalPaths,
      ]),
    ];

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
          stagedPatchBuf = buildCandidatePatchBuffer(hardenedGit, changeSet, runDir);
          const lockCheck = verifyProgramLock(programLock, {
            worktree: wtInfo.worktree,
            hardenedGit,
          });
          if (!lockCheck.intact) {
            return {
              ok: false,
              fatal: lockCheck.runtimeTampered,
              skipWorkspaceRevert: lockCheck.runtimeTampered,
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
              skipWorkspaceRevert: lockCheck.runtimeTampered,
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

    // 6. 평가 명령 실행 클로저 (비공개 fd 3 + 일회용 256-bit nonce 봉투 서명, subject/scorer 2단계 격리, 빈 기준선 metricIds 고정)
    let evalCallSeq = 0;
    /** @type {Set<string> | null} */
    let pinnedMetricIds = contract.evaluation.metricIds
      ? new Set(contract.evaluation.metricIds)
      : null;
    /** @type {Record<string, number>} */
    let baselineMetricVector = {};

    const replaceEvalPlaceholders = (rawArgv, captureFilePath = "") =>
      rawArgv.map((arg) =>
        String(arg)
          .replaceAll("{EVAL_DIR}", programLock.evalDir)
          .replaceAll("{HOLDOUT_DIR}", effectiveHoldoutDir)
          .replaceAll("{OUT_DIR}", "/tmp")
          .replaceAll("{CAPTURE_FILE}", captureFilePath)
      );

    /**
     * 동결 부트스트랩(`__rsi_eval_bootstrap.mjs`)과 비공개 fd 3 + 일회용 256-bit `nonce` 채널로
     * 채점 명령을 실행하고 서명이 검증된 단일 JSON 결과만 반환한다(Claude R1 = Astra M8).
     */
    const runSealedScorerProcess = async ({
      resolvedArgv,
      timeoutMs,
      evalSandbox,
      splitKind,
      extraSafeEnv,
    }) => {
      const secretNonce = randomBytes(32).toString("hex");
      const bin0 = String(resolvedArgv[0]);
      const binBase = path.posix.basename(bin0.replace(/\\/g, "/")).toLowerCase();
      const isNodeScorer = binBase === "node" || binBase === "nodejs";

      let bootstrapArgv;
      /** @type {Record<string, string>} */
      let extraInternalEnv;

      if (isNodeScorer) {
        let scriptIdx = -1;
        for (let i = 1; i < resolvedArgv.length; i += 1) {
          if (!String(resolvedArgv[i]).startsWith("-")) {
            scriptIdx = i;
            break;
          }
        }
        const nodeFlags = scriptIdx > 1 ? resolvedArgv.slice(1, scriptIdx) : [];
        const targetAndArgs = scriptIdx >= 1 ? resolvedArgv.slice(scriptIdx) : [];
        bootstrapArgv = [bin0, ...nodeFlags, programLock.bootstrapSnapPath];
        extraInternalEnv = {
          __RSI_FD3_NONCE: secretNonce,
          __RSI_FD3_MODE: "node-import",
          __RSI_FD3_TARGET_JSON: JSON.stringify(targetAndArgs),
        };
      } else {
        bootstrapArgv = [process.execPath, programLock.bootstrapSnapPath];
        extraInternalEnv = {
          __RSI_FD3_NONCE: secretNonce,
          __RSI_FD3_MODE: "spawn-sub",
          __RSI_FD3_TARGET_JSON: JSON.stringify(resolvedArgv),
        };
      }

      const evalEnv = buildMutationEnv({
        kind: "eval",
        extraFixed: {
          RSI_SPLIT: splitKind,
          ...(extraSafeEnv || {}),
        },
      });

      const procRes = await runBoundedProcess({
        argv: bootstrapArgv,
        cwd: wtInfo.worktree,
        env: evalEnv,
        extraInternalEnv,
        timeoutMs,
        enableSecretFd3: true,
        failOnTruncation: true,
        sandbox: evalSandbox,
        bwrapBin: sandboxCheck.bwrapBin,
      });

      if (
        procRes.lingeringProcesses ||
        Boolean(procRes.killError) ||
        procRes.timedOut ||
        procRes.exitCode !== 0 ||
        procRes.signal ||
        procRes.truncated ||
        procRes.fd3Truncated
      ) {
        return null;
      }

      const rawFd3 = String(procRes.fd3Output || "").trim();
      if (!rawFd3 || !rawFd3.startsWith("{") || !rawFd3.endsWith("}")) {
        return null;
      }

      let envelope = null;
      try {
        envelope = JSON.parse(rawFd3);
      } catch {
        return null;
      }

      if (
        !envelope ||
        typeof envelope !== "object" ||
        Array.isArray(envelope) ||
        envelope.__rsiNonce !== secretNonce ||
        typeof envelope.raw !== "string"
      ) {
        return null;
      }

      return parseStrictEvaluationJson(envelope.raw, splitKind);
    };

    const invokeEvalSpec = async (spec, splitKind) => {
      const evalStart = performance.now();
      const runs = splitKind === "train" ? contract.evaluation.noiseRuns : 1;
      /** @type {Array<ReturnType<typeof parseStrictEvaluationJson>>} */
      const samples = [];

      const failResult = () => ({
        totalScore: 0,
        deterministicScore: undefined,
        hardGatesPassed: false,
        lowestComponents: [],
        components: [],
        metricVector: {},
      });

      const forbiddenScriptBasenames = new Set([
        ".npmrc",
        ".netrc",
        ".git-credentials",
        ".claude.json",
        "auth.json",
        ".credentials.json",
        "hosts.yml",
        "id_rsa",
        "id_ed25519",
      ]);

      /**
       * 인자 배열에서 은닉 경로(/tmp, /mnt/data/tmp, 호스트 TMPDIR, $HOME 등) 아래에 있는
       * 안전한 외부 스크립트 정규 파일만 파일 단위로 추출한다(Claude N2).
       * @param {string[]} tokens
       * @returns {string[]}
       */
      const collectSafeSingleFileBinds = (tokens) => {
        /** @type {string[]} */
        const fileBinds = [];
        for (const rawTok of tokens || []) {
          const tok = String(rawTok || "").trim();
          if (!tok || !path.isAbsolute(tok) || !existsSync(tok)) continue;
          try {
            const realTok = realpathSync(tok);
            if (!lstatSync(realTok).isFile()) continue;
            if (realTok.startsWith("/run/") || realTok.startsWith("/var/run/")) continue;
            if (forbiddenScriptBasenames.has(path.basename(realTok))) continue;
            if (
              allSecretHoldoutPaths.some(
                (hp) =>
                  realTok === hp ||
                  realTok.startsWith(`${hp}${path.sep}`) ||
                  tok === hp ||
                  tok.startsWith(`${hp}${path.sep}`)
              )
            ) {
              continue;
            }
            if (realTok.startsWith(`${runDir}${path.sep}`)) {
              if (realTok.startsWith(`${programLock.evalDir}${path.sep}`)) {
                if (/\.(?:[cm]?js)$/i.test(realTok)) {
                  fileBinds.push(...computeImportClosure([realTok]));
                } else {
                  fileBinds.push(realTok);
                }
              }
              continue;
            }
            fileBinds.push(realTok);
          } catch {
            // 무시
          }
        }
        return [...new Set(fileBinds)];
      };

      for (let r = 0; r < runs; r += 1) {
        evalCallSeq += 1;

        if (!spec.subject || !spec.scorer) {
          lastEvalDurationMs = +(performance.now() - evalStart).toFixed(2);
          return failResult();
        }

        // 2단계 물리 분리 강제 모드 (Claude R1 = Astra Blocker 1 & Claude G1):
        // ① Subject: 읽기 전용 워크트리, 결과 채널 없음, Holdout 전수 은닉,
        //    {EVAL_DIR} 전체가 아닌 subject 참조 동결 파일(및 상대 import 폐포)만 파일 단위 --ro-bind!
        //    또한 비참조 동결 파일(scorer.mjs 등)의 워크트리 사본뿐 아니라 Git 객체(gitCommonDir/gitDir/.git 및 외부 메인 체크아웃)까지
        //    exposeGitMetadata: false로 전면 봉인해 `git show HEAD:eval/scorer.mjs`·객체 직접 스캔 유출을 원천 차단!
        const captureFilePath = path.join(evalOutRoot, `capture-${splitKind}-${evalCallSeq}.json`);
        const subjArgv = replaceEvalPlaceholders(spec.subject.argv, "");
        const subjAllowedRelList =
          splitKind === "holdout"
            ? programLock.subjectAccess?.holdoutRelPaths || []
            : programLock.subjectAccess?.trainRelPaths || [];
        const subjAllowedRelSet = new Set(subjAllowedRelList);
        const subjFrozenFileBinds = subjAllowedRelList
          .map((rel) => path.join(programLock.evalDir, rel))
          .filter((p) => existsSync(p));
        const subjExtraFileBinds = collectSafeSingleFileBinds(subjArgv);
        const hiddenNonSubjectRepoFiles = (programLock.subjectAccess?.allRepoFrozenRelPaths || [])
          .filter((rel) => !subjAllowedRelSet.has(rel))
          .map((rel) => path.join(wtInfo.worktree, rel));

        const subjSandbox = useSandbox
          ? {
              worktree: wtInfo.worktree,
              gitDir: hardenedGit.gitDir,
              gitCommonDir: hardenedGit.commonGitDir,
              exposeGitMetadata: false,
              readOnlyWorktree: true,
              maskWorktree: false,
              shareNet: false,
              runDir,
              holdoutDir: effectiveHoldoutDir,
              holdoutSnapDir: programLock.holdoutSnapDir,
              externalHoldoutPaths: allSecretHoldoutPaths,
              hidePaths: hiddenNonSubjectRepoFiles,
              roBinds: [...new Set([...subjFrozenFileBinds, ...subjExtraFileBinds])],
              writableExtra: [],
            }
          : null;

        const subjEnv = buildMutationEnv({
          kind: "eval",
          extraFixed: { RSI_SPLIT: splitKind, RSI_EVAL_STAGE: "subject" },
        });

        const subjRes = await runBoundedProcess({
          argv: subjArgv,
          cwd: wtInfo.worktree,
          env: subjEnv,
          timeoutMs: spec.subject.timeoutMs,
          failOnTruncation: true,
          sandbox: subjSandbox,
          bwrapBin: sandboxCheck.bwrapBin,
        });

        if (subjRes.lingeringProcesses || Boolean(subjRes.killError)) {
          lastEvalDurationMs = +(performance.now() - evalStart).toFixed(2);
          return failResult();
        }

        const capturePayload = JSON.stringify({
          exitCode: subjRes.exitCode,
          signal: subjRes.signal,
          timedOut: subjRes.timedOut,
          truncated: subjRes.truncated,
          durationMs: subjRes.durationMs,
          stdout: subjRes.stdout,
          stderr: subjRes.stderr,
        });
        writeFileSync(captureFilePath, `${capturePayload}\n`, { encoding: "utf8", mode: 0o444 });
        chmodSync(captureFilePath, 0o444);

        // ② Scorer: 워크트리 미마운트(maskWorktree: true -> --tmpfs <worktree>) 상태로 캡처 파일만 채점!
        const scorerArgv = replaceEvalPlaceholders(spec.scorer.argv, captureFilePath);
        const scorerSandbox = useSandbox
          ? splitKind === "holdout"
            ? {
                worktree: wtInfo.worktree,
                readOnlyWorktree: true,
                maskWorktree: true,
                shareNet: false,
                runDir,
                holdoutDir: null,
                holdoutSnapDir: null,
                externalHoldoutPaths: [],
                roBinds: [
                  programLock.evalDir,
                  captureFilePath,
                  programLock.holdoutSnapDir,
                  ...(existsSync(effectiveHoldoutDir) ? [effectiveHoldoutDir] : []),
                  ...contract.frozen.externalPaths.filter((p) => existsSync(p)),
                ],
                writableExtra: [],
              }
            : {
                worktree: wtInfo.worktree,
                readOnlyWorktree: true,
                maskWorktree: true,
                shareNet: false,
                runDir,
                holdoutDir: effectiveHoldoutDir,
                holdoutSnapDir: programLock.holdoutSnapDir,
                externalHoldoutPaths: allSecretHoldoutPaths,
                roBinds: [programLock.evalDir, captureFilePath],
                writableExtra: [],
              }
          : null;

        const parsedSample = await runSealedScorerProcess({
          resolvedArgv: scorerArgv,
          timeoutMs: spec.scorer.timeoutMs,
          evalSandbox: scorerSandbox,
          splitKind,
          extraSafeEnv: {
            RSI_EVAL_STAGE: "scorer",
            RSI_SAMPLE_INDEX: String(r + 1),
            RSI_SUBJECT_CAPTURE_FILE: captureFilePath,
          },
        });

        if (!parsedSample) {
          lastEvalDurationMs = +(performance.now() - evalStart).toFixed(2);
          return failResult();
        }
        samples.push(parsedSample);
      }

      lastEvalDurationMs = +(performance.now() - evalStart).toFixed(2);

      // noiseRuns 전수 샘플 계약 및 유한 점수 검증 (Astra M3)
      for (const s of samples) {
        if (
          !s.valid ||
          !s.hardGatesPassed ||
          typeof s.totalScore !== "number" ||
          !Number.isFinite(s.totalScore)
        ) {
          return {
            totalScore: 0,
            deterministicScore: undefined,
            hardGatesPassed: false,
            lowestComponents: samples[0]?.lowestComponents || [],
            components: samples[0]?.components || [],
            metricVector: samples[0]?.metricVector || {},
          };
        }
        if (
          splitKind === "train" &&
          contract.evaluation.requireDeterministicGain &&
          (typeof s.deterministicScore !== "number" || !Number.isFinite(s.deterministicScore))
        ) {
          return {
            totalScore: s.totalScore,
            deterministicScore: undefined,
            hardGatesPassed: true,
            lowestComponents: s.lowestComponents,
            components: s.components,
            metricVector: s.metricVector,
          };
        }
      }

      // 전수 샘플 지표 집합 일치 및 pinnedMetricIds 불변성 검증 (Astra M2: 빈 집합 []도 그대로 고정!)
      if (splitKind === "train") {
        const firstKeys = Object.keys(samples[0].metricVector).sort();
        if (pinnedMetricIds === null) {
          pinnedMetricIds = new Set(firstKeys);
        }
        for (const s of samples) {
          const curKeys = Object.keys(s.metricVector).sort();
          const sameLen = curKeys.length === pinnedMetricIds.size;
          const allMatch = sameLen && curKeys.every((k) => pinnedMetricIds?.has(k));
          if (!allMatch) {
            return {
              totalScore: 0,
              deterministicScore: undefined,
              hardGatesPassed: false,
              failedGates: ["METRIC_SET_CHANGED"],
              lowestComponents: samples[0].lowestComponents,
              components: samples[0].components,
              metricVector: s.metricVector,
            };
          }
        }
      }

      const first = samples[0];
      const medTotal = median(samples.map((s) => s.totalScore));
      const allHaveDet = samples.every(
        (s) => typeof s.deterministicScore === "number" && Number.isFinite(s.deterministicScore)
      );
      const medDet = allHaveDet
        ? median(samples.map((s) => /** @type {number} */ (s.deterministicScore)))
        : undefined;

      return {
        totalScore: medTotal,
        deterministicScore: medDet,
        hardGatesPassed: true,
        lowestComponents: first.lowestComponents,
        components: first.components,
        metricVector: first.metricVector,
      };
    };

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

    // 7. 변이 어댑터 생성 (Claude N2: /tmp, /mnt/data/tmp, 호스트 TMPDIR, $HOME 등 은닉 경로 내 외부 스크립트 파일 단위 --ro-bind!)
    const resolveMutArgv = (rawArr) =>
      (rawArr || []).map((tok) => String(tok).replaceAll("{EVAL_DIR}", programLock.evalDir));

    const resolvedMutArgv = contract.mutation.argv ? resolveMutArgv(contract.mutation.argv) : null;
    const resolvedMutTemplate = contract.mutation.argvTemplate
      ? resolveMutArgv(contract.mutation.argvTemplate)
      : null;

    const forbiddenMutBasenames = new Set([
      ".npmrc",
      ".netrc",
      ".git-credentials",
      ".claude.json",
      "auth.json",
      ".credentials.json",
      "hosts.yml",
      "id_rsa",
      "id_ed25519",
    ]);

    const extraMutRoBinds = [];
    for (const rawTok of resolvedMutArgv || resolvedMutTemplate || []) {
      const tok = String(rawTok || "").trim();
      if (!tok || !path.isAbsolute(tok) || !existsSync(tok)) continue;
      try {
        const realTok = realpathSync(tok);
        if (!lstatSync(realTok).isFile()) continue;
        if (realTok.startsWith("/run/") || realTok.startsWith("/var/run/")) continue;
        if (forbiddenMutBasenames.has(path.basename(realTok))) continue;
        if (
          allSecretHoldoutPaths.some(
            (hp) =>
              realTok === hp ||
              realTok.startsWith(`${hp}${path.sep}`) ||
              tok === hp ||
              tok.startsWith(`${hp}${path.sep}`)
          )
        ) {
          continue;
        }
        if (realTok.startsWith(`${runDir}${path.sep}`)) {
          if (realTok.startsWith(`${programLock.evalDir}${path.sep}`)) {
            if (/\.(?:[cm]?js)$/i.test(realTok)) {
              extraMutRoBinds.push(...computeImportClosure([realTok]));
            } else {
              extraMutRoBinds.push(realTok);
            }
          }
          continue;
        }
        extraMutRoBinds.push(realTok);
      } catch {
        // 무시
      }
    }

    // 변이 단계가 egress-gateway 모드인 경우에만 온디맨드 0600 UDS 게이트웨이 기동 (subject/scorer에는 절대 미연결)
    const egressAuditPath =
      contract.mutation.network === "egress-gateway"
        ? path.join(runDir, "egress-audit.jsonl")
        : null;
    /** @type {Record<string, string> | null} */
    let egressBridgeEnvMap = null;
    if (contract.mutation.network === "egress-gateway") {
      if (!useSandbox) {
        return {
          ok: false,
          exitCode: 4,
          code: "EGRESS_REQUIRES_SANDBOX",
          error: "mutation.network='egress-gateway' 모드는 커널 샌드박스(bwrap --unshare-net) 없이 실행할 수 없습니다.",
          runId,
        };
      }
      egressGateway = await createEgressGateway({
        policy: contract.mutation.egressPolicy,
        hostEnv: options.egressHostEnv ?? process.env,
        auditLogPath: egressAuditPath,
        resolver: options.egressResolver,
        allowInsecureLoopbackForTest: options.allowInsecureLoopbackForTest === true,
      });
      egressBridgeEnvMap = buildBridgeEnvMap({
        policy: egressGateway.policy,
        sessionToken: egressGateway.sessionToken,
        routeEnvMap: contract.mutation.routeEnvMap || {},
      });
    }

    const baseMutationSandbox = useSandbox
      ? {
          worktree: wtInfo.worktree,
          gitDir: hardenedGit.gitDir,
          gitCommonDir: hardenedGit.commonGitDir,
          exposeGitMetadata: true,
          readOnlyWorktree: false,
          shareNet: contract.mutation.network === "shared",
          runDir,
          holdoutDir: effectiveHoldoutDir,
          holdoutSnapDir: programLock.holdoutSnapDir,
          externalHoldoutPaths: allSecretHoldoutPaths,
          authRoBinds:
            contract.mutation.adapter === "agent-cli" && contract.mutation.network !== "egress-gateway"
              ? contract.mutation.authRoBinds || []
              : [],
          roBinds: [...new Set(extraMutRoBinds)],
          ...(egressGateway
            ? {
                egressSocketPath: egressGateway.socketPath,
                egressBridgePath: DEFAULT_EGRESS_BRIDGE_PATH,
              }
            : {}),
        }
      : null;

    const mutationEnv = buildMutationEnv({
      kind: contract.mutation.adapter,
      passEnv: contract.mutation.passEnv,
      forbiddenEnvNames: egressGateway ? egressGateway.forbiddenSecretEnvNames : [],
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
              egressBridgeEnvMap: egressBridgeEnvMap || undefined,
              env: mutationEnv,
            })
          : createAgentCliAdapter({
              argvTemplate: /** @type {string[]} */ (resolvedMutTemplate),
              worktree: wtInfo.worktree,
              runDir,
              timeoutMs: contract.mutation.timeoutMs,
              shareNet: contract.mutation.network === "shared",
              sandbox: baseMutationSandbox,
              egressBridgeEnvMap: egressBridgeEnvMap || undefined,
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
        adapter: { kind: contract.mutation.adapter, network: contract.mutation.network },
        sandbox: useSandbox ? "bwrap" : "unsandboxed",
        securityWarnings,
        egressAuditPath,
        startedAtKst: formatKstTimestamp(),
        baseline: {
          train: trainBase.totalScore,
          deterministic:
            typeof trainBase.deterministicScore === "number" ? trainBase.deterministicScore : null,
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
        requireGuard: true,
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
            if (
              res.hardGatesPassed &&
              contract.evaluation.requireDeterministicGain &&
              (typeof res.deterministicScore !== "number" || !Number.isFinite(res.deterministicScore))
            ) {
              const err = /** @type {Error & { code: string }} */ (
                new Error(
                  "기준선(Baseline) 평가 결과에 필수 deterministicScore가 누락되어 등반을 시작할 수 없습니다."
                )
              );
              err.code = "MISSING_BASELINE_DETERMINISTIC_SCORE";
              throw err;
            }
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
        code: err?.code || "BASELINE_OR_LOOP_FAILED",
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
      "IGNORED_TREE_CORRUPTED",
      "WORKSPACE_RECOVERY_FAILED",
      "LINGERING_MUTATION_PROCESS",
    ]);
    const tamperedStopped = tamperedStopReasons.has(summary.stopReason);

    // 전 회차가 예외(ITERATION_EXCEPTION / STOPPED_ERROR_BUDGET)로 끝난 경우 정상 완료(0)와 명확히 구분 (Blocker C1)
    const allIterationsErrored =
      summary.stopReason === "STOPPED_ERROR_BUDGET" ||
      (summary.iterationsRun > 0 && summary.errorCount === summary.iterationsRun);

    const exitCode = tamperedStopped ? 3 : allIterationsErrored ? 1 : 0;

    return {
      ok: exitCode === 0,
      exitCode,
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
      securityWarnings,
      egressAuditPath,
      runDir,
      ledgerPath,
    };
  } finally {
    if (egressGateway) {
      try {
        await egressGateway.close();
      } catch {
        // 무시
      }
    }
    await wtLock.release();
  }
}

/**
 * 런 디렉터리(`program.lock.json`, 잠금 해시 자체, 비어 있지 않은 스냅샷, 필수 원장 v2, 패치 해시)의 사후 무결성을 엄격 검증한다.
 * @param {{ runDir: string, worktree?: string, allowMissingLedger?: boolean }} options
 */
export function verifyRunDirectory(options) {
  const runDir = path.resolve(options.runDir);
  const lockJsonPath = path.join(runDir, "program.lock.json");
  const ledgerPath = path.join(runDir, "ledger.jsonl");

  if (!existsSync(lockJsonPath)) {
    return {
      ok: false,
      exitCode: 2,
      lockSha256: null,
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
      lockSha256: null,
      issues: [`program.lock.json 읽기 실패: ${err instanceof Error ? err.message : String(err)}`],
    };
  }

  if (!lockData || typeof lockData !== "object" || lockData.schema !== "rsi-program-lock/1") {
    issues.push("유효한 rsi-program-lock/1 스키마가 아닙니다.");
  }
  if (typeof lockData?.lockSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(lockData.lockSha256)) {
    issues.push("lockSha256 해시가 누락되었거나 형식이 유효하지 않습니다.");
  }
  const fileEntries =
    lockData && lockData.files && typeof lockData.files === "object" && !Array.isArray(lockData.files)
      ? Object.entries(lockData.files)
      : [];
  if (fileEntries.length === 0) {
    issues.push("잠금 매니페스트(files)가 비어 있습니다.");
  }

  // 잠금 파일 자체의 내용 재해시 대조
  if (issues.length === 0) {
    try {
      const recomputedLockSha = computeLockDigestSha256(lockData);
      if (recomputedLockSha !== lockData.lockSha256) {
        issues.push(
          `program.lock.json 자체 해시 불일치(expected=${lockData.lockSha256}, actual=${recomputedLockSha})`
        );
      }
    } catch (err) {
      issues.push(`잠금 다이제스트 재계산 실패: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // 스냅샷 파일 재해시 및 읽기 전용 모드 검사
  for (const [key, spec] of fileEntries) {
    try {
      const snap = readRegularFileNoFollow(spec.snapshotPath);
      if ((snap.mode & 0o222) !== 0) {
        issues.push(`스냅샷 파일 쓰기 비트 노출: ${key}`);
      }
      if (spec.gitMode === "100755" && (snap.mode & 0o111) === 0) {
        issues.push(`실행형 스냅샷 파일 실행 비트 손실: ${key}`);
      }
      if (sha256Hex(snap.buffer) !== spec.sha256) {
        issues.push(`스냅샷 해시 불일치: ${key}`);
      }
    } catch {
      issues.push(`스냅샷 파일 누락 또는 링크 변조: ${key}`);
    }
  }

  if (options.worktree) {
    const fullCheck = verifyProgramLock(lockData, { worktree: options.worktree });
    if (!fullCheck.intact) {
      issues.push(...fullCheck.tamperedFiles);
    }
  }

  // 원장 필수 존재 · 상태 전이(`validateLedgerTransitions`) · 패치 무결성 검사 (Astra M3 & M5)
  if (!existsSync(ledgerPath)) {
    if (!options.allowMissingLedger) {
      issues.push(`필수 실행 원장(ledger.jsonl)이 존재하지 않습니다: ${ledgerPath}`);
    }
  } else {
    const parsedLedger = readRsiLedger(ledgerPath);
    const transCheck = validateLedgerTransitions(parsedLedger);
    if (!transCheck.valid) {
      issues.push(transCheck.reason);
    } else {
      if (lockData?.runId && transCheck.runId !== lockData.runId) {
        issues.push(
          `원장 runId(${transCheck.runId})와 program.lock.json runId(${lockData.runId})가 일치하지 않습니다.`
        );
      }
      if (lockData?.lockSha256 && transCheck.startRec?.lockSha256 !== lockData.lockSha256) {
        issues.push("원장 run_start.lockSha256과 program.lock.json이 일치하지 않습니다.");
      }
    }

    for (const rec of parsedLedger.records) {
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
    lockSha256: lockData?.lockSha256 ?? null,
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
    securityWarnings: Array.isArray(startRec.securityWarnings) ? startRec.securityWarnings : [],
    summary,
  };
}

/**
 * CLI 인자에서 플래그 값을 추출한다.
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
        "  rsi-runner verify  --run-dir <abs> [--worktree <abs>] [--allow-missing-ledger] [--compact]",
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
      allowMissingLedger: argv.includes("--allow-missing-ledger"),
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
    if (!existsSync(ledgerPath)) {
      emit({
        ok: false,
        status: "quarantined",
        code: "LEDGER_MISSING",
        error: `복구 대상 원장을 찾을 수 없습니다: ${ledgerPath}`,
      });
      return 4;
    }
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
