#!/usr/bin/env node
/**
 * 비신뢰 외부 워크로드(포크 PR 검증 · 웹 수집 · 서드파티 MCP) 격리 실행 및
 * Orca `environmentRecipes` 라이프사이클 CLI (`src/sandbox-exec.mjs`).
 *
 * - 외부 npm 의존성 0, 유휴 상시 데몬 0, 호스트 시크릿 샌드박스 유입 0바이트.
 * - 기본 백엔드는 비특권 `bwrap --unshare-net`이며, `docker`는 명시적 `--backend docker` 지정 시에만 구동한다.
 * - `lifecycle <create|suspend|resume|destroy>`는 `orca-per-workspace-env` 규격에 맞춰
 *   stdout에 `schemaVersion: 1` 단일 JSON 객체만 출력하고 모든 진단 로그는 stderr로 분리한다.
 */

import { readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  buildDeterministicResourceName,
  createSandboxBackend,
  detectSandboxBackends,
  formatOrcaRecipeResult,
  parseOrcaLifecyclePayload,
} from "./sandbox-runtime.mjs";

/**
 * 비신뢰 외부 워크로드 표준 프로파일 3종.
 * 신뢰 내부 저장소의 `--setup skip` Fast-Path에는 적용하지 않고 비신뢰 작업에만 선택 적용한다.
 */
export const UNTRUSTED_EXEC_PROFILES = Object.freeze({
  "fork-pr-verify": Object.freeze({
    id: "fork-pr-verify",
    description: "외부 포크 PR 오프라인 검증 (네트워크 완전 차단 · 시크릿 0바이트)",
    defaultBackend: "bwrap",
    network: "none",
    readOnlyWorktree: false,
    exposeGitMetadata: true,
    requireEgressPolicy: false,
    defaultTimeoutMs: 120_000,
  }),
  "web-fetch-isolated": Object.freeze({
    id: "web-fetch-isolated",
    description: "외부 웹/문서 수집기 격리 실행 (허용 도메인 전용 · 무자격증명 Egress)",
    defaultBackend: "bwrap",
    network: "egress-gateway",
    readOnlyWorktree: true,
    exposeGitMetadata: false,
    requireEgressPolicy: true,
    defaultTimeoutMs: 60_000,
  }),
  "mcp-untrusted": Object.freeze({
    id: "mcp-untrusted",
    description: "서드파티 MCP 서버 격리 실행 (지정 API 전용 호스트 시크릿 주입 · 시크릿 0바이트)",
    defaultBackend: "bwrap",
    network: "egress-gateway",
    readOnlyWorktree: true,
    exposeGitMetadata: false,
    requireEgressPolicy: true,
    defaultTimeoutMs: 120_000,
  }),
});

/**
 * 프로파일 기반 비신뢰 격리 명령을 단발 실행하고 `finally`에서 게이트웨이·핸들을 즉시 정리한다.
 *
 * @param {{
 *   profile: "fork-pr-verify" | "web-fetch-isolated" | "mcp-untrusted",
 *   worktree: string,
 *   argv: string[],
 *   backend?: "bwrap" | "docker",
 *   readOnlyWorktree?: boolean,
 *   egressPolicy?: Record<string, any> | null,
 *   routeEnvMap?: Record<string, string>,
 *   auditLogPath?: string | null,
 *   timeoutMs?: number,
 *   requireGvisor?: boolean,
 *   image?: string,
 *   passEnv?: string[],
 *   hostEnv?: Record<string, string | undefined>,
 *   resolver?: (host: string, opts: { all: true, verbatim: true }) => Promise<Array<{ address: string, family: number }>>,
 *   allowInsecureLoopbackForTest?: boolean,
 * }} options
 */
export async function runUntrustedProfile(options) {
  const profileDef = UNTRUSTED_EXEC_PROFILES[options?.profile];
  if (!profileDef) {
    const err = new Error(`지원하지 않는 비신뢰 실행 프로파일입니다: '${String(options?.profile)}'`);
    err.code = "UNKNOWN_EXEC_PROFILE";
    err.exitCode = 2;
    throw err;
  }

  const backendKind = options.backend || profileDef.defaultBackend;
  if (backendKind !== "bwrap" && backendKind !== "docker") {
    const err = new Error(`runUntrustedProfile은 bwrap 또는 docker 백엔드만 지원합니다: '${backendKind}'`);
    err.code = "UNSUPPORTED_EXEC_BACKEND";
    err.exitCode = 2;
    throw err;
  }

  if (profileDef.requireEgressPolicy && !options.egressPolicy) {
    const err = new Error(
      `프로파일 '${profileDef.id}'는 명시적 egressPolicy가 필수입니다(Fail-Closed).`
    );
    err.code = "MISSING_EGRESS_POLICY";
    err.exitCode = 2;
    throw err;
  }

  // web-fetch-isolated는 무자격증명 전용 프로파일이므로 auth 주입 설정을 Fail-Closed 차단
  if (
    profileDef.id === "web-fetch-isolated" &&
    Array.isArray(options.egressPolicy?.routes) &&
    options.egressPolicy.routes.some((r) => r && r.auth !== undefined && r.auth !== null)
  ) {
    const err = new Error(
      "web-fetch-isolated 프로파일에서는 auth 시크릿 주입을 사용할 수 없습니다(무자격증명 전용)."
    );
    err.code = "FORBIDDEN_AUTH_IN_WEB_FETCH";
    err.exitCode = 2;
    throw err;
  }

  const backend =
    options.backendInstance ||
    createSandboxBackend(backendKind, options.bwrapBin ? { bwrapBin: options.bwrapBin } : {});
  const probeRes = await backend.probe();
  if (!probeRes.available) {
    const err = new Error(
      `필수 샌드박스 백엔드('${backendKind}')를 사용할 수 없어 Fail-Closed로 실행을 중단합니다: ${probeRes.reason || "unavailable"}`
    );
    err.code = "SANDBOX_UNAVAILABLE";
    err.exitCode = 4;
    throw err;
  }

  const handle = await backend.create({
    worktree: options.worktree,
    readOnlyWorktree: options.readOnlyWorktree ?? profileDef.readOnlyWorktree,
    exposeGitMetadata: profileDef.exposeGitMetadata,
    network: profileDef.network,
    egressPolicy: profileDef.network === "egress-gateway" ? options.egressPolicy : null,
    routeEnvMap: options.routeEnvMap || {},
    auditLogPath: options.auditLogPath ?? null,
    hostEnv: options.hostEnv ?? process.env,
    resolver: options.resolver,
    allowInsecureLoopbackForTest: options.allowInsecureLoopbackForTest === true,
    requireGvisor: Boolean(options.requireGvisor),
    image: options.image,
  });

  try {
    const res = await backend.exec(handle, {
      argv: options.argv,
      timeoutMs: options.timeoutMs ?? profileDef.defaultTimeoutMs,
      passEnv: options.passEnv || [],
      sourceEnv: options.hostEnv ?? process.env,
    });
    return {
      ok: res.exitCode === 0 && !res.timedOut && !res.lingeringProcesses,
      profile: profileDef.id,
      backend: backendKind,
      network: profileDef.network,
      ...res,
    };
  } finally {
    await backend.destroy(handle);
  }
}

/**
 * Orca `environmentRecipes` (`create`/`suspend`/`resume`/`destroy`) 라이프사이클 명령을 실행하고
 * `schemaVersion: 1` 단일 결과 객체를 반환한다.
 *
 * @param {{
 *   verb: "create" | "suspend" | "resume" | "destroy",
 *   backend: "docker" | "substrate",
 *   stdinText?: string,
 *   env?: Record<string, string | undefined>,
 *   projectRoot?: string,
 *   image?: string,
 *   template?: string,
 *   atespace?: string,
 *   sshHost?: string,
 *   sshPort?: number,
 *   sshUsername?: string,
 *   sshIdentityFile?: string,
 *   pairingCode?: string,
 *   connectionMode?: "ssh" | "orca-server",
 *   requireGvisor?: boolean,
 *   backendInstance?: ReturnType<typeof createSandboxBackend>,
 * }} options
 */
export async function runOrcaLifecycleVerb(options) {
  const { verb, backend: backendKind } = options;
  if (backendKind !== "docker" && backendKind !== "substrate") {
    const err = new Error(
      `Orca environmentRecipes lifecycle은 docker 또는 substrate 백엔드만 지원합니다: '${String(backendKind)}'`
    );
    err.code = "UNSUPPORTED_LIFECYCLE_BACKEND";
    err.exitCode = 2;
    throw err;
  }
  const env = options.env ?? process.env;
  const backend = options.backendInstance || createSandboxBackend(backendKind);

  /**
   * m-4: Docker SSH 모드에서 호스트 자신(`127.0.0.1:22` 등)으로의 기본 폴백 오접속을 Fail-Closed 차단하고
   * 명시적 격리 대상(`--ssh-host`, `--ssh-port`)을 강제 검증한다.
   * @param {"ssh" | "orca-server"} mode
   */
  const resolveValidatedSshTarget = (mode) => {
    if (mode !== "ssh") return null;
    if (backendKind === "docker") {
      const host = typeof options.sshHost === "string" ? options.sshHost.trim() : "";
      const port = options.sshPort;
      if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
        const err = new Error(
          "Docker SSH 모드에서는 기본값(127.0.0.1:22) 폴백이 금지됩니다. 컨테이너에 매핑된 --ssh-host와 --ssh-port를 명시하거나 --connection-mode orca-server를 사용하세요."
        );
        err.code = "MISSING_EXPLICIT_DOCKER_SSH_TARGET";
        err.exitCode = 2;
        throw err;
      }
      const lowerHost = host.toLowerCase();
      if ((lowerHost === "127.0.0.1" || lowerHost === "localhost" || lowerHost === "::1") && port === 22) {
        const err = new Error(
          "Docker SSH 모드에서 루프백 22번 포트(호스트 sshd 오접속 위험)는 허용되지 않습니다. 컨테이너 랜덤 매핑 포트(예: -p 127.0.0.1::22)를 명시하세요."
        );
        err.code = "FORBIDDEN_HOST_DEFAULT_SSH_PORT";
        err.exitCode = 2;
        throw err;
      }
      return {
        host,
        port,
        username: options.sshUsername || "orca",
        identityFile: options.sshIdentityFile,
        identitiesOnly: Boolean(options.sshIdentityFile),
      };
    }

    return {
      host: options.sshHost || "127.0.0.1",
      port: options.sshPort ?? 22,
      username: options.sshUsername || "orca",
      identityFile: options.sshIdentityFile,
      identitiesOnly: Boolean(options.sshIdentityFile),
    };
  };

  if (verb === "create") {
    const recipeId = String(env.ORCA_RECIPE_ID || backendKind).trim();
    const instanceId = String(env.ORCA_VM_INSTANCE_ID || "").trim();
    if (!instanceId) {
      const err = new Error("create에는 ORCA_VM_INSTANCE_ID 환경변수가 필수입니다.");
      err.code = "MISSING_INSTANCE_ID";
      err.exitCode = 2;
      throw err;
    }
    const mode = options.connectionMode || "ssh";
    const sshTarget = resolveValidatedSshTarget(mode);
    const resourceName = buildDeterministicResourceName(recipeId, instanceId);
    const projectRoot = options.projectRoot || "/workspace";

    const handle = await backend.create({
      recipeId,
      instanceId,
      actorName: resourceName,
      image: options.image || "node:22-slim",
      template: options.template || "orca-worker",
      atespace: options.atespace || "default",
      projectRoot,
      requireGvisor: Boolean(options.requireGvisor),
    });

    return formatOrcaRecipeResult({
      mode,
      projectRoot: handle.projectRoot || projectRoot,
      backend: backendKind,
      resourceId: handle.resourceId,
      instanceId,
      atespace: handle.atespace,
      ...(mode === "ssh"
        ? { ssh: sshTarget }
        : {
            pairingCode: options.pairingCode || "",
          }),
    });
  }

  const parsed = parseOrcaLifecyclePayload(options.stdinText || "", env);

  if (verb === "suspend") {
    await backend.suspend({
      resourceId: parsed.resourceId,
      actorName: parsed.resourceId,
      instanceId: parsed.instanceId,
      recipeId: parsed.recipeId,
      atespace: parsed.atespace,
    });
    return null;
  }

  if (verb === "resume") {
    const mode = options.connectionMode || "ssh";
    const sshTarget = resolveValidatedSshTarget(mode);
    const resumed = await backend.resume({
      resourceId: parsed.resourceId,
      actorName: parsed.resourceId,
      instanceId: parsed.instanceId,
      recipeId: parsed.recipeId,
      atespace: parsed.atespace,
      projectRoot: parsed.projectRoot,
    });
    return formatOrcaRecipeResult({
      mode,
      projectRoot: resumed.projectRoot || parsed.projectRoot,
      backend: backendKind,
      resourceId: resumed.resourceId,
      instanceId: parsed.instanceId,
      atespace: resumed.atespace || parsed.atespace,
      ...(mode === "ssh"
        ? { ssh: sshTarget }
        : {
            pairingCode: options.pairingCode || "",
          }),
    });
  }

  if (verb === "destroy") {
    await backend.destroy({
      resourceId: parsed.resourceId,
      actorName: parsed.resourceId,
      instanceId: parsed.instanceId,
      recipeId: parsed.recipeId,
      atespace: parsed.atespace,
    });
    return null;
  }

  const err = new Error(`지원하지 않는 lifecycle 동사입니다: '${String(verb)}'`);
  err.code = "UNKNOWN_LIFECYCLE_VERB";
  err.exitCode = 2;
  throw err;
}

/**
 * stdin 전체를 UTF-8 문자열로 읽는다.
 * @returns {Promise<string>}
 */
async function readAllStdin() {
  if (process.stdin.isTTY) return "";
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * 인자 배열에서 `--flag value` 값을 추출한다.
 */
function readFlag(args, flag) {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return undefined;
  return args[idx + 1];
}

/**
 * `sandbox-exec` CLI 메인 진입점.
 * @param {string[]} [argv]
 */
export async function main(argv = process.argv.slice(2)) {
  const cmd = argv[0];
  const compact = argv.includes("--compact");
  const emitStdout = (obj) => console.log(compact ? JSON.stringify(obj) : JSON.stringify(obj, null, 2));

  if (!cmd || cmd === "-h" || cmd === "--help") {
    console.log(
      [
        "사용법:",
        "  sandbox-exec.mjs doctor [--compact]",
        "  sandbox-exec.mjs profiles [--compact]",
        "  sandbox-exec.mjs run --profile <fork-pr-verify|web-fetch-isolated|mcp-untrusted> --worktree <경로> [--backend bwrap|docker] [--egress-policy <policy.json>] [--ro-worktree] [--timeout-ms <ms>] [--require-gvisor] [--compact] -- <cmd> [args...]",
        "  sandbox-exec.mjs lifecycle <create|suspend|resume|destroy> --backend <docker|substrate> [--project-root <경로>] [--image <이미지>] [--template <템플릿>] [--atespace <이름>]",
      ].join("\n")
    );
    return;
  }

  if (cmd === "doctor") {
    emitStdout({ ok: true, backends: detectSandboxBackends() });
    return;
  }

  if (cmd === "profiles") {
    emitStdout({ ok: true, profiles: UNTRUSTED_EXEC_PROFILES });
    return;
  }

  if (cmd === "run") {
    const sepIdx = argv.indexOf("--");
    const flagArgs = sepIdx === -1 ? argv.slice(1) : argv.slice(1, sepIdx);
    const targetArgv = sepIdx === -1 ? [] : argv.slice(sepIdx + 1);
    const profile = readFlag(flagArgs, "--profile");
    const worktree = readFlag(flagArgs, "--worktree");
    const backend = readFlag(flagArgs, "--backend");
    const policyPath = readFlag(flagArgs, "--egress-policy");
    const timeoutRaw = readFlag(flagArgs, "--timeout-ms");
    const image = readFlag(flagArgs, "--image");
    const roWorktree = flagArgs.includes("--ro-worktree") ? true : undefined;
    const requireGvisor = flagArgs.includes("--require-gvisor");

    if (!profile || !worktree || targetArgv.length === 0) {
      process.stderr.write("sandbox-exec run: --profile, --worktree, '-- <cmd>'가 필수입니다.\n");
      process.exitCode = 2;
      return;
    }

    const egressPolicy = policyPath ? JSON.parse(readFileSync(path.resolve(policyPath), "utf8")) : null;
    try {
      const res = await runUntrustedProfile({
        profile: /** @type {any} */ (profile),
        worktree,
        argv: targetArgv,
        backend: /** @type {any} */ (backend),
        readOnlyWorktree: roWorktree,
        egressPolicy,
        timeoutMs: timeoutRaw ? Number(timeoutRaw) : undefined,
        requireGvisor,
        image,
      });
      emitStdout(res);
      if (!res.ok) process.exitCode = typeof res.exitCode === "number" && res.exitCode > 0 ? res.exitCode : 1;
    } catch (err) {
      const code = typeof err?.exitCode === "number" ? err.exitCode : 2;
      emitStdout({
        ok: false,
        code: err?.code || "SANDBOX_EXEC_FAILED",
        error: err instanceof Error ? err.message : String(err),
      });
      process.exitCode = code;
    }
    return;
  }

  if (cmd === "lifecycle") {
    const verb = argv[1];
    const flagArgs = argv.slice(2);
    const backend = readFlag(flagArgs, "--backend");
    const projectRoot = readFlag(flagArgs, "--project-root");
    const image = readFlag(flagArgs, "--image");
    const template = readFlag(flagArgs, "--template");
    const atespace = readFlag(flagArgs, "--atespace");
    const sshHost = readFlag(flagArgs, "--ssh-host");
    const sshPortRaw = readFlag(flagArgs, "--ssh-port");
    const sshUsername = readFlag(flagArgs, "--ssh-username");
    const sshIdentityFile = readFlag(flagArgs, "--ssh-identity-file");
    const pairingCode = readFlag(flagArgs, "--pairing-code");
    const connectionMode = readFlag(flagArgs, "--connection-mode");
    const requireGvisor = flagArgs.includes("--require-gvisor");

    try {
      const stdinText = verb === "create" ? "" : await readAllStdin();
      const result = await runOrcaLifecycleVerb({
        verb: /** @type {any} */ (verb),
        backend: /** @type {any} */ (backend),
        stdinText,
        projectRoot,
        image,
        template,
        atespace,
        sshHost,
        sshPort: sshPortRaw ? Number(sshPortRaw) : undefined,
        sshUsername,
        sshIdentityFile,
        pairingCode,
        connectionMode: /** @type {any} */ (connectionMode),
        requireGvisor,
      });
      if (result) {
        // Orca environmentRecipes 계약: stdout에는 단일 JSON 객체만 출력
        process.stdout.write(`${JSON.stringify(result)}\n`);
      }
    } catch (err) {
      process.stderr.write(
        `sandbox-exec lifecycle ${String(verb)} 실패(${err?.code || "ERROR"}): ${err instanceof Error ? err.message : String(err)}\n`
      );
      process.exitCode = typeof err?.exitCode === "number" ? err.exitCode : 1;
    }
    return;
  }

  process.stderr.write(`알 수 없는 서브커맨드입니다: '${cmd}'\n`);
  process.exitCode = 2;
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
  main().catch((err) => {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(typeof err?.exitCode === "number" ? err.exitCode : 1);
  });
}
