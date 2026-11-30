#!/usr/bin/env node
/**
 * 경계 강제 자식 프로세스 실행기 · `bwrap` 커널 샌드박스 · 변이 어댑터 모듈 (`rsi-exec.mjs`).
 *
 * 핵심 불변식:
 * 1. `runBoundedProcess`: `shell: false`, `detached: true` 프로세스 그룹 실행, `performance.now()` 단조 시계 타임아웃,
 *    stdout/stderr 바이트 상한 절단(또는 즉시 실패), `process.kill(-pid, "SIGTERM")` -> 유예 후 `SIGKILL` 및 `finally` 그룹 소거.
 * 2. `detectSandbox` & `buildBwrapArgs`: `--ro-bind / /` 읽기 전용 루트 위에 오직 대상 워크트리만 쓰기 바인드하고
 *    `.git` 포인터는 읽기 전용 고정, 자격증명·봇 홈·D-Bus·런/Holdout 상태 경로를 마스킹하며 PID/IPC/UTS/(선택)NET 네임스페이스를 분리한다.
 * 3. `buildMutationEnv`: `buildSafeExecEnv` 기반 위에 Git 하드닝 env를 주입하고 `GH_*`/`GITHUB_*`/`ORCA_*`/`SSH_AUTH_SOCK`/`NODE_OPTIONS` 등을 원천 차단한다.
 * 4. 3종 변이 어댑터(`patch-json` · `command` · `agent-cli`)를 단일 안전 실행 계층 위에서 일관되게 구동한다.
 */

import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

import { buildSafeExecEnv, DEFAULT_SAFE_ENV_POLICY } from "./project-registry.mjs";
import { verifyScopeFence } from "./rsi-climber.mjs";
import {
  HARDENED_GIT_ENV_OVERRIDES,
  normalizeRepoPath,
  readRegularFileNoFollow,
  RSI_HARD_FORBIDDEN,
  sanitizeSubject,
  sha256Hex,
} from "./rsi-guard.mjs";

/** 변이·평가 자식 프로세스에 절대 전달할 수 없는 환경변수 키 정규식 */
export const FORBIDDEN_MUTATION_ENV_RE =
  /^(?:GH_|GITHUB_|ORCA_|SSH_AUTH_SOCK$|SSH_AGENT_PID$|GPG_|GNUPGHOME$|NODE_OPTIONS$|NPM_CONFIG_|npm_config_|LD_PRELOAD$|LD_LIBRARY_PATH$|DATABASE_URL$|.*_DATABASE_URL$|.*_TOKEN$|.*_SECRET$|.*_PASSWORD$|.*_API_KEY$|.*_PRIVATE_KEY$|INFISICAL_|KIS_)/;

/** 기본 stdin 최대 허용 바이트 (256 KiB) */
export const DEFAULT_MAX_STDIN_BYTES = 256 * 1024;

/** 기본 stdout 최대 허용 바이트 (2 MiB) */
export const DEFAULT_MAX_STDOUT_BYTES = 2 * 1024 * 1024;

/** 기본 stderr 최대 허용 바이트 (512 KiB) */
export const DEFAULT_MAX_STDERR_BYTES = 512 * 1024;

/**
 * 샌드박스 내부에서 반드시 가려야 하는 기본 민감·상태 경로 목록을 생성한다.
 *
 * @param {{
 *   homeDir?: string,
 *   uid?: number,
 *   runDir?: string | null,
 *   holdoutDir?: string | null,
 * }} [opts]
 * @returns {string[]}
 */
export function getDefaultSandboxHidePaths(opts = {}) {
  const homeDir = path.resolve(opts.homeDir || process.env.GON_ORCA_BOTS_HOME || os.homedir());
  const uid = typeof opts.uid === "number" ? opts.uid : typeof process.getuid === "function" ? process.getuid() : 1000;
  const list = [
    path.join(homeDir, ".config/gh"),
    path.join(homeDir, ".git-credentials"),
    path.join(homeDir, ".ssh"),
    path.join(homeDir, ".gnupg"),
    path.join(homeDir, ".orca"),
    path.join(homeDir, ".codex"),
    `/run/user/${uid}/bus`,
    path.join(homeDir, ".local/state/gon-orca-bots"),
  ];
  if (opts.runDir) list.push(path.resolve(opts.runDir));
  if (opts.holdoutDir) list.push(path.resolve(opts.holdoutDir));
  return [...new Set(list)];
}

/**
 * 현재 호스트에서 `bwrap`(bubblewrap) 샌드박스가 실제로 동작 가능한지 프로브 실행으로 검증한다.
 *
 * @param {{ bwrapBin?: string }} [options]
 * @returns {{ available: boolean, backend: "bwrap" | null, bwrapBin: string, reason: string | null }}
 */
export function detectSandbox(options = {}) {
  const bwrapBin = options.bwrapBin || "bwrap";
  const res = spawnSync(
    bwrapBin,
    [
      "--ro-bind",
      "/",
      "/",
      "--dev",
      "/dev",
      "--proc",
      "/proc",
      "--tmpfs",
      "/tmp",
      "--unshare-pid",
      "--unshare-ipc",
      "--unshare-uts",
      "--die-with-parent",
      "--new-session",
      "--",
      process.execPath,
      "-e",
      "process.exit(0)",
    ],
    {
      encoding: "utf8",
      timeout: 5000,
      stdio: ["ignore", "pipe", "pipe"],
    }
  );

  if (res.error) {
    return {
      available: false,
      backend: null,
      bwrapBin,
      reason: `bwrap 실행 불가: ${res.error.message}`,
    };
  }
  if (res.status !== 0) {
    return {
      available: false,
      backend: null,
      bwrapBin,
      reason: `bwrap 프로브 실패(code=${res.status}): ${(res.stderr || "").trim().slice(0, 240)}`,
    };
  }
  return {
    available: true,
    backend: "bwrap",
    bwrapBin,
    reason: null,
  };
}

/**
 * `bwrap` 커널 격리 실행 인자 배열을 생성한다.
 *
 * - 루트 파일시스템은 `--ro-bind / /`로 읽기 전용 고정한다.
 * - `readOnlyWorktree: false`(기본 변이 모드)일 때만 `worktree`를 쓰기 바인드하고, `worktree/.git`은 항상 읽기 전용으로 재바인드한다.
 * - `hidePaths` 중 실제 호스트에 존재하는 디렉터리는 `--tmpfs`, 파일·소켓·심볼릭 링크는 `--ro-bind /dev/null`로 마스킹한다
 *   (`--ro-bind / /` 아래에서 미존재 경로에 `--tmpfs` mkdir를 시도해 실패하는 커널 제약을 방지하며, `assumeExistingDirs: true`일 때는 정적 테스트용으로 모두 `--tmpfs`를 생성한다).
 *
 * @param {{
 *   worktree: string,
 *   readOnlyWorktree?: boolean,
 *   writableExtra?: string[],
 *   roBinds?: string[],
 *   hidePaths?: string[],
 *   shareNet?: boolean,
 *   homeDir?: string,
 *   uid?: number,
 *   runDir?: string | null,
 *   holdoutDir?: string | null,
 *   assumeExistingDirs?: boolean,
 * }} profile
 * @returns {string[]}
 */
export function buildBwrapArgs(profile) {
  if (!profile || typeof profile.worktree !== "string" || !profile.worktree.trim()) {
    throw new Error("buildBwrapArgs: worktree 절대 경로가 필요합니다.");
  }
  const worktreeAbs = existsSync(profile.worktree)
    ? realpathSync(path.resolve(profile.worktree))
    : path.resolve(profile.worktree);
  const dotGitAbs = path.join(worktreeAbs, ".git");
  const readOnlyWorktree = Boolean(profile.readOnlyWorktree);
  const shareNet = Boolean(profile.shareNet);

  const defaultHides = getDefaultSandboxHidePaths({
    homeDir: profile.homeDir,
    uid: profile.uid,
    runDir: profile.runDir,
    holdoutDir: profile.holdoutDir,
  });
  const mergedHidePaths = [...new Set([...defaultHides, ...(profile.hidePaths || [])])];

  /** @type {string[]} */
  const args = [
    "--ro-bind",
    "/",
    "/",
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/tmp",
  ];

  // 테스트 등에서 homeDir가 /tmp 하위에 생성된 경우에도 운영(/home/*)과 동일하게 읽기 전용 홈으로 먼저 바인드한다.
  if (profile.homeDir) {
    const resolvedHome = path.resolve(profile.homeDir);
    if (
      resolvedHome.startsWith("/tmp/") &&
      (profile.assumeExistingDirs || existsSync(resolvedHome))
    ) {
      args.push("--ro-bind", resolvedHome, resolvedHome);
    }
  }

  // 은닉 경로를 먼저 마스킹한 뒤 필요한 roBinds / writableExtra를 마운트해 런 전용 프롬프트 파일 등의 정밀 노출을 허용한다.
  for (const rawHide of mergedHidePaths) {
    if (!rawHide) continue;
    const hideAbs = path.resolve(rawHide);
    // 워크트리가 은닉 상위 경로 내부일 경우 워크트리를 가리지 않도록 보호
    if (worktreeAbs === hideAbs || worktreeAbs.startsWith(`${hideAbs}${path.sep}`)) {
      continue;
    }

    if (profile.assumeExistingDirs) {
      args.push("--tmpfs", hideAbs);
      continue;
    }

    let lst = null;
    try {
      lst = lstatSync(hideAbs);
    } catch {
      lst = null;
    }
    if (!lst) {
      // 호스트에 존재하지 않는 경로는 --ro-bind / / 아래에서 생성·열람 모두 불가능하므로 mkdir 오류 방지를 위해 생략
      continue;
    }
    if (lst.isDirectory() && !lst.isSymbolicLink()) {
      args.push("--tmpfs", hideAbs);
    } else {
      args.push("--ro-bind", "/dev/null", hideAbs);
    }
  }

  if (readOnlyWorktree) {
    args.push("--ro-bind", worktreeAbs, worktreeAbs);
  } else {
    args.push("--bind", worktreeAbs, worktreeAbs);
  }

  if (profile.assumeExistingDirs || existsSync(dotGitAbs)) {
    args.push("--ro-bind", dotGitAbs, dotGitAbs);
  }

  for (const roPath of profile.roBinds || []) {
    if (!roPath) continue;
    const abs = path.resolve(roPath);
    if (profile.assumeExistingDirs || existsSync(abs)) {
      args.push("--ro-bind", abs, abs);
    }
  }

  for (const rwPath of profile.writableExtra || []) {
    if (!rwPath) continue;
    const abs = path.resolve(rwPath);
    if (profile.assumeExistingDirs || existsSync(abs)) {
      args.push("--bind", abs, abs);
    }
  }

  args.push("--unshare-pid", "--unshare-ipc", "--unshare-uts");
  if (!shareNet) {
    args.push("--unshare-net");
  }
  args.push("--die-with-parent", "--new-session", "--chdir", worktreeAbs, "--");
  return args;
}

/**
 * 변이 또는 평가 자식 프로세스용 무자격증명·Git 하드닝 환경변수를 생성하고 금지 키 부재를 검증한다.
 *
 * @param {{
 *   kind?: "patch-json" | "command" | "agent-cli" | "eval",
 *   sourceEnv?: Record<string, string | undefined>,
 *   passEnv?: string[],
 *   homeDir?: string,
 *   tmpDir?: string,
 *   extraFixed?: Record<string, string>,
 * }} [options]
 * @returns {Record<string, string>}
 */
export function buildMutationEnv(options = {}) {
  const sourceEnv = options.sourceEnv ?? process.env;
  const base = buildSafeExecEnv(sourceEnv, DEFAULT_SAFE_ENV_POLICY);

  /** @type {Record<string, string>} */
  const env = {
    ...base,
    ...HARDENED_GIT_ENV_OVERRIDES,
  };

  if (options.homeDir) env.HOME = path.resolve(options.homeDir);
  if (options.tmpDir) env.TMPDIR = path.resolve(options.tmpDir);

  for (const key of options.passEnv || []) {
    const trimmedKey = String(key || "").trim();
    if (!trimmedKey) continue;
    if (FORBIDDEN_MUTATION_ENV_RE.test(trimmedKey)) {
      const err = new Error(
        `계약 보안 위반: 금지된 민감 환경변수('${trimmedKey}')는 passEnv로 전달할 수 없습니다.`
      );
      err.code = "FORBIDDEN_PASS_ENV";
      throw err;
    }
    const val = sourceEnv?.[trimmedKey];
    if (typeof val === "string") {
      env[trimmedKey] = val;
    }
  }

  if (options.extraFixed) {
    for (const [k, v] of Object.entries(options.extraFixed)) {
      if (FORBIDDEN_MUTATION_ENV_RE.test(k)) {
        const err = new Error(`금지된 환경변수('${k}') 주입이 차단됐습니다.`);
        err.code = "FORBIDDEN_PASS_ENV";
        throw err;
      }
      env[k] = String(v);
    }
  }

  // 최종 사후 검증: 혹시라도 금지 패턴 키가 남아 있으면 즉시 제거·차단
  for (const k of Object.keys(env)) {
    if (FORBIDDEN_MUTATION_ENV_RE.test(k)) {
      delete env[k];
    }
  }

  return env;
}

/**
 * 프로세스 그룹(`-pid`)이 아직 살아 있는지 `kill(-pid, 0)`으로 확인한다.
 * @param {number} pid
 * @returns {boolean}
 */
export function isProcessGroupAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && typeof err === "object" && err.code === "EPERM");
  }
}

/**
 * 짧은 시간 대기한다.
 * @param {number} ms
 */
function sleepMs(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 프로세스 그룹 전체에 `SIGTERM` 후 유예 시간 뒤 `SIGKILL`을 전송해 잔류 후손 프로세스를 완전 소거한다.
 *
 * @param {number | undefined} pid
 * @param {number} [graceMs]
 */
export async function killProcessGroup(pid, graceMs = 1500) {
  if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return;
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    return;
  }

  const deadline = performance.now() + Math.max(20, graceMs);
  while (performance.now() < deadline) {
    if (!isProcessGroupAlive(pid)) return;
    await sleepMs(25);
  }

  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    return;
  }

  const hardDeadline = performance.now() + 300;
  while (performance.now() < hardDeadline && isProcessGroupAlive(pid)) {
    await sleepMs(15);
  }
}

/**
 * 시간·출력 바이트·프로세스 그룹 수명이 엄격히 제한된 단일 자식 프로세스를 실행한다.
 *
 * @param {{
 *   argv: string[],
 *   cwd: string,
 *   env?: Record<string, string>,
 *   stdinText?: string,
 *   maxStdinBytes?: number,
 *   timeoutMs: number,
 *   killGraceMs?: number,
 *   maxStdoutBytes?: number,
 *   maxStderrBytes?: number,
 *   maxOutputBytes?: number,
 *   failOnTruncation?: boolean,
 *   sandbox?: Parameters<typeof buildBwrapArgs>[0] | null,
 *   bwrapBin?: string,
 * }} spec
 * @returns {Promise<{
 *   exitCode: number | null,
 *   signal: string | null,
 *   timedOut: boolean,
 *   truncated: boolean,
 *   durationMs: number,
 *   stdout: string,
 *   stderr: string,
 *   pid: number | null,
 *   argvResolved: string[],
 * }>}
 */
export async function runBoundedProcess(spec) {
  if (!spec || !Array.isArray(spec.argv) || spec.argv.length === 0) {
    throw new Error("runBoundedProcess: 비어 있지 않은 argv 배열이 필요합니다.");
  }
  for (const item of spec.argv) {
    if (typeof item !== "string") {
      throw new Error("runBoundedProcess: 모든 argv 원소는 문자열이어야 합니다.");
    }
  }
  if (typeof spec.timeoutMs !== "number" || !Number.isFinite(spec.timeoutMs) || spec.timeoutMs <= 0) {
    throw new Error("runBoundedProcess: 양수 timeoutMs가 필수입니다.");
  }

  const cwd = path.resolve(spec.cwd);
  const env = spec.env ?? buildMutationEnv();
  const maxStdinBytes = spec.maxStdinBytes ?? DEFAULT_MAX_STDIN_BYTES;
  const maxStdoutBytes = spec.maxOutputBytes ?? spec.maxStdoutBytes ?? DEFAULT_MAX_STDOUT_BYTES;
  const maxStderrBytes = spec.maxOutputBytes ?? spec.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;
  const killGraceMs = spec.killGraceMs ?? 1500;

  const stdinBuf =
    spec.stdinText !== undefined ? Buffer.from(String(spec.stdinText), "utf8") : null;
  if (stdinBuf && stdinBuf.length > maxStdinBytes) {
    const err = new Error(
      `stdin 크기(${stdinBuf.length}B)가 허용 상한(${maxStdinBytes}B)을 초과했습니다.`
    );
    err.code = "STDIN_TOO_LARGE";
    throw err;
  }

  const argvResolved = spec.sandbox
    ? [spec.bwrapBin || "bwrap", ...buildBwrapArgs(spec.sandbox), ...spec.argv]
    : [...spec.argv];

  const startPerf = performance.now();
  const child = spawn(argvResolved[0], argvResolved.slice(1), {
    cwd,
    env,
    detached: true,
    shell: false,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const pid = typeof child.pid === "number" ? child.pid : null;
  let timedOut = false;
  let truncated = false;
  let abortTriggered = false;

  /** @type {Buffer[]} */
  const outChunks = [];
  let outBytes = 0;
  /** @type {Buffer[]} */
  const errChunks = [];
  let errBytes = 0;

  const triggerGroupAbort = () => {
    if (abortTriggered) return;
    abortTriggered = true;
    if (pid) {
      void killProcessGroup(pid, killGraceMs);
    }
  };

  child.stdout.on("data", (/** @type {Buffer} */ chunk) => {
    const remaining = maxStdoutBytes - outBytes;
    if (remaining > 0) {
      if (chunk.length <= remaining) {
        outChunks.push(chunk);
        outBytes += chunk.length;
      } else {
        outChunks.push(chunk.subarray(0, remaining));
        outBytes += remaining;
        truncated = true;
        if (spec.failOnTruncation) triggerGroupAbort();
      }
    } else {
      truncated = true;
      if (spec.failOnTruncation) triggerGroupAbort();
    }
  });

  child.stderr.on("data", (/** @type {Buffer} */ chunk) => {
    const remaining = maxStderrBytes - errBytes;
    if (remaining > 0) {
      if (chunk.length <= remaining) {
        errChunks.push(chunk);
        errBytes += chunk.length;
      } else {
        errChunks.push(chunk.subarray(0, remaining));
        errBytes += remaining;
        truncated = true;
        if (spec.failOnTruncation) triggerGroupAbort();
      }
    } else {
      truncated = true;
      if (spec.failOnTruncation) triggerGroupAbort();
    }
  });

  child.stdin.on("error", () => {
    // 자식이 먼저 종료하여 발생하는 EPIPE 무시
  });
  if (stdinBuf) {
    child.stdin.end(stdinBuf);
  } else {
    child.stdin.end();
  }

  const timeoutHandle = setTimeout(() => {
    timedOut = true;
    triggerGroupAbort();
  }, Math.max(1, Math.floor(spec.timeoutMs)));

  let exitCode = null;
  let signal = null;
  /** @type {Error | null} */
  let spawnError = null;

  try {
    await new Promise((resolve) => {
      child.once("error", (err) => {
        spawnError = err;
        resolve(undefined);
      });
      child.once("close", (code, sig) => {
        exitCode = code;
        signal = sig;
        resolve(undefined);
      });
    });
  } finally {
    clearTimeout(timeoutHandle);
    // 부모가 먼저 종료하고 백그라운드 후손이 그룹에 남아 있는 경우를 원천 제거
    if (pid) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // ESRCH 정상 종료 상태
      }
      const cleanupDeadline = performance.now() + 200;
      while (performance.now() < cleanupDeadline && isProcessGroupAlive(pid)) {
        await sleepMs(10);
      }
    }
  }

  if (spawnError) {
    const err = new Error(`프로세스 실행 실패(${argvResolved[0]}): ${spawnError.message}`);
    err.code = "SPAWN_FAILED";
    throw err;
  }

  const durationMs = +(performance.now() - startPerf).toFixed(2);
  return {
    exitCode,
    signal,
    timedOut,
    truncated,
    durationMs,
    stdout: Buffer.concat(outChunks).toString("utf8"),
    stderr: Buffer.concat(errChunks).toString("utf8"),
    pid,
    argvResolved,
  };
}

/**
 * 워크트리 내부에서 허용 패턴에 부합하는 정규 파일 목록과 해시·UTF-8 본문을 읽기 전용으로 수집한다.
 * @param {string} worktree
 * @param {Array<string | RegExp>} allowedPatterns
 * @param {Array<string | RegExp>} forbiddenPatterns
 */
function collectAllowedReadableFiles(worktree, allowedPatterns, forbiddenPatterns) {
  const root = realpathSync(path.resolve(worktree));
  /** @type {Array<{ path: string, sha256: string, utf8: string }>} */
  const out = [];

  const walk = (dirAbs, relPrefix) => {
    const entries = readdirSync(dirAbs, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0
    );
    for (const ent of entries) {
      if (ent.name === ".git" || ent.name === "node_modules" || ent.name === "target") continue;
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const abs = path.join(dirAbs, ent.name);
      const lst = lstatSync(abs);
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        walk(abs, rel);
      } else if (lst.isFile()) {
        const fence = verifyScopeFence([rel], {
          allowedPatterns,
          forbiddenPatterns,
          requireAllowedPatterns: true,
        });
        if (fence.allowed && lst.size <= 256 * 1024) {
          const { buffer } = readRegularFileNoFollow(abs);
          out.push({
            path: rel,
            sha256: sha256Hex(buffer),
            utf8: buffer.toString("utf8"),
          });
        }
      }
    }
  };

  walk(root, "");
  return out;
}

/**
 * 읽기 전용 입력 -> JSON 패치 명세(`{ hypothesis, edits: [{ path, beforeSha256, utf8 }] }`)를 반환받아
 * 해시·범위·정규 파일 무결성을 검증한 뒤 원자적으로 적용하는 `patch-json` 변이 어댑터를 생성한다.
 *
 * @param {{
 *   argv: string[],
 *   worktree: string,
 *   allowedPatterns: Array<string | RegExp>,
 *   forbiddenPatterns?: Array<string | RegExp>,
 *   timeoutMs: number,
 *   sandbox?: Parameters<typeof buildBwrapArgs>[0] | null,
 *   env?: Record<string, string>,
 * }} config
 */
export function createPatchJsonAdapter(config) {
  const worktreeRoot = realpathSync(path.resolve(config.worktree));
  const forbidden = [...RSI_HARD_FORBIDDEN, ...(config.forbiddenPatterns || [])];

  return {
    kind: /** @type {const} */ ("patch-json"),
    async propose(ctx) {
      const files = collectAllowedReadableFiles(worktreeRoot, config.allowedPatterns, forbidden);
      const payload = JSON.stringify({
        v: 1,
        iteration: ctx.iteration,
        baselineTrainScore: ctx.baselineTrainScore,
        lowestComponents: ctx.lowestComponents || [],
        history: ctx.history || [],
        instructions: ctx.instructions || "",
        files,
      });

      // patch-json 제안기는 읽기 전용 워크트리 + 네트워크 차단 샌드박스로 실행 가능
      const sandboxProfile = config.sandbox
        ? { ...config.sandbox, readOnlyWorktree: true, shareNet: false }
        : null;

      const res = await runBoundedProcess({
        argv: config.argv,
        cwd: worktreeRoot,
        env: config.env ?? buildMutationEnv({ kind: "patch-json" }),
        stdinText: payload,
        timeoutMs: config.timeoutMs,
        failOnTruncation: true,
        sandbox: sandboxProfile,
      });

      if (res.timedOut) {
        const err = new Error(`patch-json 변이 제안기 타임아웃(${config.timeoutMs}ms)`);
        err.code = "MUTATION_TIMEOUT";
        throw err;
      }
      if (res.truncated) {
        const err = new Error("patch-json 변이 제안기 출력이 상한을 초과해 절단됐습니다.");
        err.code = "MUTATION_OUTPUT_TRUNCATED";
        throw err;
      }
      if (res.exitCode !== 0 || res.signal) {
        const err = new Error(
          `patch-json 제안기 비정상 종료(code=${res.exitCode}, signal=${res.signal}): ${res.stderr.trim().slice(0, 200)}`
        );
        err.code = "MUTATION_NONZERO_EXIT";
        throw err;
      }

      let parsed;
      try {
        parsed = JSON.parse(res.stdout.trim());
      } catch (parseErr) {
        const err = new Error(
          `patch-json 출력 JSON 파싱 실패: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`
        );
        err.code = "MUTATION_INVALID_JSON";
        throw err;
      }

      if (!parsed || typeof parsed !== "object") {
        const err = new Error("patch-json 응답이 객체가 아닙니다.");
        err.code = "MUTATION_INVALID_JSON";
        throw err;
      }
      if (parsed.kind === "stop" || parsed.hypothesis === null) {
        return null;
      }
      if (typeof parsed.hypothesis !== "string" || !parsed.hypothesis.trim()) {
        return null;
      }
      if (!Array.isArray(parsed.edits) || parsed.edits.length === 0) {
        const err = new Error("patch-json 응답에 유효한 edits 배열이 없습니다.");
        err.code = "MUTATION_EMPTY_EDITS";
        throw err;
      }

      // 1단계: 모든 edit의 경로·Scope Fence·실제 정규 파일 여부·beforeSha256 일치 여부를 먼저 검증(원자성 보장)
      /** @type {Array<{ absPath: string, mode: number, nextBuf: Buffer }>} */
      const stagedWrites = [];
      /** @type {Set<string>} */
      const seenPaths = new Set();

      for (const edit of parsed.edits) {
        if (!edit || typeof edit !== "object") {
          const err = new Error("잘못된 edit 항목입니다.");
          err.code = "MUTATION_INVALID_EDIT";
          throw err;
        }
        const normRel = normalizeRepoPath(String(edit.path ?? ""));
        if (seenPaths.has(normRel)) {
          const err = new Error(`중복된 edit 경로가 감지됐습니다: ${normRel}`);
          err.code = "MUTATION_DUPLICATE_EDIT";
          throw err;
        }
        seenPaths.add(normRel);

        const fence = verifyScopeFence([normRel], {
          allowedPatterns: config.allowedPatterns,
          forbiddenPatterns: forbidden,
          requireAllowedPatterns: true,
        });
        if (!fence.allowed) {
          const err = new Error(`patch-json 범위 위반: ${fence.violations.join("; ")}`);
          err.code = "OUT_OF_SCOPE_EDIT";
          throw err;
        }

        if (typeof edit.beforeSha256 !== "string" || !/^[a-f0-9]{64}$/i.test(edit.beforeSha256)) {
          const err = new Error(`edit.beforeSha256 형식이 유효하지 않습니다: ${normRel}`);
          err.code = "MUTATION_HASH_MISMATCH";
          throw err;
        }
        if (typeof edit.utf8 !== "string") {
          const err = new Error(`edit.utf8 문자열이 누락됐습니다: ${normRel}`);
          err.code = "MUTATION_INVALID_EDIT";
          throw err;
        }

        const absTarget = path.join(worktreeRoot, normRel);
        const parentReal = realpathSync(path.dirname(absTarget));
        if (parentReal !== worktreeRoot && !parentReal.startsWith(`${worktreeRoot}${path.sep}`)) {
          const err = new Error(`워크트리 외부 경로 접근 차단: ${normRel}`);
          err.code = "OUT_OF_SCOPE_EDIT";
          throw err;
        }

        const currentFile = readRegularFileNoFollow(absTarget);
        const actualSha = sha256Hex(currentFile.buffer);
        if (actualSha !== edit.beforeSha256.toLowerCase()) {
          const err = new Error(
            `beforeSha256 불일치(${normRel}): expected=${edit.beforeSha256}, actual=${actualSha}`
          );
          err.code = "MUTATION_HASH_MISMATCH";
          throw err;
        }

        stagedWrites.push({
          absPath: absTarget,
          mode: currentFile.mode,
          nextBuf: Buffer.from(edit.utf8, "utf8"),
        });
      }

      // 2단계: 모든 검증 통과 후 일괄 기록
      for (const w of stagedWrites) {
        writeFileSync(w.absPath, w.nextBuf, { mode: w.mode });
      }

      return {
        hypothesis: sanitizeSubject(parsed.hypothesis),
        exitCode: res.exitCode,
        timedOut: false,
        durationMs: res.durationMs,
      };
    },
  };
}

/**
 * stdout 문자열에서 마지막 `RSI_HYPOTHESIS: ...` 라인 또는 JSON `{ hypothesis }`를 추출한다.
 * @param {string} stdout
 * @returns {{ stop: boolean, hypothesis: string | null }}
 */
export function parseHypothesisFromOutput(stdout) {
  const text = String(stdout || "");
  if (/\bRSI_NO_MORE_HYPOTHESES\b/.test(text)) {
    return { stop: true, hypothesis: null };
  }

  const lines = text.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const m = lines[i].match(/^\s*RSI_HYPOTHESIS:\s*(.+)\s*$/);
    if (m && m[1]) {
      const cleaned = sanitizeSubject(m[1]);
      return { stop: false, hypothesis: cleaned };
    }
  }

  const trimmed = text.trim();
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const obj = JSON.parse(trimmed);
      if (obj?.kind === "stop" || obj?.stop === true || obj?.hypothesis === null) {
        return { stop: true, hypothesis: null };
      }
      if (typeof obj?.hypothesis === "string" && obj.hypothesis.trim()) {
        return { stop: false, hypothesis: sanitizeSubject(obj.hypothesis) };
      }
    } catch {
      // 일반 텍스트 출력으로 간주
    }
  }

  return { stop: false, hypothesis: null };
}

/**
 * 네트워크 차단(`--unshare-net`) 상태에서 결정론 스크립트를 실행하는 `command` 변이 어댑터를 생성한다.
 *
 * @param {{
 *   argv: string[],
 *   worktree: string,
 *   timeoutMs: number,
 *   sandbox?: Parameters<typeof buildBwrapArgs>[0] | null,
 *   env?: Record<string, string>,
 * }} config
 */
export function createCommandAdapter(config) {
  const worktreeRoot = realpathSync(path.resolve(config.worktree));
  return {
    kind: /** @type {const} */ ("command"),
    async propose(ctx) {
      const stdinText = JSON.stringify({
        v: 1,
        iteration: ctx.iteration,
        baselineTrainScore: ctx.baselineTrainScore,
        lowestComponents: ctx.lowestComponents || [],
        history: ctx.history || [],
        instructions: ctx.instructions || "",
        allowedPatterns: ctx.allowedPatterns || [],
      });

      const sandboxProfile = config.sandbox ? { ...config.sandbox, shareNet: false } : null;
      const res = await runBoundedProcess({
        argv: config.argv,
        cwd: worktreeRoot,
        env: config.env ?? buildMutationEnv({ kind: "command" }),
        stdinText,
        timeoutMs: config.timeoutMs,
        sandbox: sandboxProfile,
      });

      if (res.timedOut) {
        const err = new Error(`command 변이 어댑터 타임아웃(${config.timeoutMs}ms)`);
        err.code = "MUTATION_TIMEOUT";
        throw err;
      }
      if (res.exitCode !== 0 || res.signal) {
        const err = new Error(
          `command 변이 어댑터 비정상 종료(code=${res.exitCode}, signal=${res.signal}): ${res.stderr.trim().slice(0, 200)}`
        );
        err.code = "MUTATION_NONZERO_EXIT";
        throw err;
      }

      const parsed = parseHypothesisFromOutput(res.stdout);
      if (parsed.stop || !parsed.hypothesis) {
        return null;
      }
      return {
        hypothesis: parsed.hypothesis,
        exitCode: res.exitCode,
        timedOut: false,
        durationMs: res.durationMs,
      };
    },
  };
}

/**
 * 외부 에이전트 CLI를 격리 호출하고 `RSI_HYPOTHESIS:` 한 줄 요약을 파싱하는 `agent-cli` 어댑터를 생성한다.
 *
 * @param {{
 *   argvTemplate: string[],
 *   worktree: string,
 *   runDir: string,
 *   timeoutMs: number,
 *   shareNet?: boolean,
 *   sandbox?: Parameters<typeof buildBwrapArgs>[0] | null,
 *   env?: Record<string, string>,
 * }} config
 */
export function createAgentCliAdapter(config) {
  const worktreeRoot = realpathSync(path.resolve(config.worktree));
  const promptsDir = path.join(path.resolve(config.runDir), "prompts");
  mkdirSync(promptsDir, { recursive: true, mode: 0o700 });

  return {
    kind: /** @type {const} */ ("agent-cli"),
    async propose(ctx) {
      const promptFile = path.join(promptsDir, `iter-${String(ctx.iteration).padStart(3, "0")}.md`);
      const promptBody = [
        "# 자율 RSI 단일 가설 실험 지시서",
        "",
        `- Iteration: ${ctx.iteration}`,
        `- 현재 기준선 Train 점수: ${ctx.baselineTrainScore}`,
        `- 허용 수정 패턴: ${JSON.stringify(ctx.allowedPatterns || [])}`,
        `- 개선 우선 하위 지표: ${JSON.stringify((ctx.lowestComponents || []).slice(0, 3))}`,
        `- 직전 실험 이력(비식별): ${JSON.stringify((ctx.history || []).slice(-5))}`,
        "",
        "## 프로그램 지시문",
        ctx.instructions || "(추가 지시문 없음)",
        "",
        "## 출력 계약",
        "- 허용 패턴 내부 파일만 최소한으로 수정하라.",
        "- 작업 종료 시 마지막 줄에 반드시 `RSI_HYPOTHESIS: <한 줄 가설 요약>`을 출력하라.",
        "- 더 시도할 유효 가설이 없으면 `RSI_NO_MORE_HYPOTHESES`를 출력하라.",
      ].join("\n");

      writeFileSync(promptFile, `${promptBody}\n`, { encoding: "utf8", mode: 0o444 });
      chmodSync(promptFile, 0o444);

      const argv = config.argvTemplate.map((tok) =>
        String(tok)
          .replaceAll("{PROMPT_FILE}", promptFile)
          .replaceAll("{WORKTREE}", worktreeRoot)
          .replaceAll("{ITERATION}", String(ctx.iteration))
      );

      const sandboxProfile = config.sandbox
        ? {
            ...config.sandbox,
            shareNet: config.shareNet ?? true,
            roBinds: [...(config.sandbox.roBinds || []), promptFile],
          }
        : null;

      const res = await runBoundedProcess({
        argv,
        cwd: worktreeRoot,
        env: config.env ?? buildMutationEnv({ kind: "agent-cli" }),
        timeoutMs: config.timeoutMs,
        sandbox: sandboxProfile,
      });

      if (res.timedOut) {
        const err = new Error(`agent-cli 변이 어댑터 타임아웃(${config.timeoutMs}ms)`);
        err.code = "MUTATION_TIMEOUT";
        throw err;
      }
      if (res.exitCode !== 0 || res.signal) {
        const err = new Error(
          `agent-cli 비정상 종료(code=${res.exitCode}, signal=${res.signal}): ${res.stderr.trim().slice(0, 200)}`
        );
        err.code = "MUTATION_NONZERO_EXIT";
        throw err;
      }

      const parsed = parseHypothesisFromOutput(res.stdout);
      if (parsed.stop || !parsed.hypothesis) {
        return null;
      }
      return {
        hypothesis: parsed.hypothesis,
        exitCode: res.exitCode,
        timedOut: false,
        durationMs: res.durationMs,
        promptFile,
      };
    },
  };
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
  const args = process.argv.slice(2);
  if (args.includes("--detect-sandbox")) {
    console.log(JSON.stringify(detectSandbox(), null, 2));
  } else {
    console.log("사용법: rsi-exec.mjs --detect-sandbox");
  }
}
