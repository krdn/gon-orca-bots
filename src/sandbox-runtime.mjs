#!/usr/bin/env node
/**
 * 플러그형 샌드박스 실행기 및 Orca `environmentRecipes` × Agent Substrate 1:1 호환 런타임
 * (`src/sandbox-runtime.mjs`).
 *
 * 3계층 백엔드(`SandboxBackend`) 계약:
 * 1. `BwrapBackend` (로컬 기본값): 비특권 `bwrap --unshare-net` + 선택적 온디맨드 UDS Egress 브리지.
 *    호스트 루프백·LAN·추상 소켓(`@/tmp/.X11-unix/X0` 등)을 커널 netns 수준에서 완전 차단한다.
 * 2. `DockerBackend` (명시적 선택 전용): 호스트 Docker의 rootful 경계를 존중해 자동 폴백으로 쓰지 않으며,
 *    `--network=none --cap-drop=ALL --security-opt=no-new-privileges:true --read-only --tmpfs /tmp`
 *    하드닝을 강제한다. `docker info`에서 `runsc`(gVisor) 감지 시 자동 적용하고 `requireGvisor: true` 시
 *    미설치면 Fail-Closed(`exitCode: 4`)로 거부한다.
 * 3. `SubstrateBackend` (향후 K8s 1.36+ `kubectl ate` 계약 어댑터): `Actor`의 `create`/`suspend --mode=sync`/
 *    `resume`/`delete`를 `execFile` 인자 배열과 엄격한 식별자 정규식(`SAFE_K8S_NAME_RE`)으로 1:1 매핑한다.
 */

import { execFile as execFileCb, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  createEgressGateway,
  extractForbiddenSecretEnvNames,
} from "./egress-gateway.mjs";
import {
  buildMutationEnv,
  detectSandbox,
  FORBIDDEN_MUTATION_ENV_RE,
  runBoundedProcess,
} from "./rsi-exec.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** 샌드박스 내부에 읽기 전용 바인드할 순수 Node UDS 브리지 절대 경로 */
export const DEFAULT_EGRESS_BRIDGE_PATH = path.join(__dirname, "egress-uds-bridge.mjs");

/** K8s / Substrate Actor·Atespace·Template 식별자 및 Docker 인스턴스 이름 허용 정규식 (인자 주입 원천 차단) */
export const SAFE_K8S_NAME_RE = /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/;

/** Docker 이미지 참조 안전 정규식 (선행 하이픈·공백·셸 메타문자 차단) */
const SAFE_DOCKER_IMAGE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/@:-]{0,254}$/;

/** Docker 메모리/CPU 제한 안전 정규식 */
const SAFE_DOCKER_MEMORY_RE = /^\d+[kmgKMG]?$/;
const SAFE_DOCKER_CPUS_RE = /^\d+(?:\.\d{1,2})?$/;

/**
 * 오류 코드가 포함된 런타임 예외를 생성한다.
 * @param {string} code
 * @param {string} message
 * @param {number} [exitCode]
 * @returns {Error & { code: string, exitCode?: number }}
 */
function runtimeError(code, message, exitCode) {
  const err = /** @type {Error & { code: string, exitCode?: number }} */ (new Error(message));
  err.code = code;
  if (typeof exitCode === "number") err.exitCode = exitCode;
  return err;
}

/**
 * K8s/Substrate 식별자가 RFC 1123 DNS 라벨 규격(`SAFE_K8S_NAME_RE`)에 부합하는지 엄격 검증한다.
 *
 * @param {unknown} raw - 검증할 식별자
 * @param {string} fieldName - 오류 메시지용 필드명
 * @returns {string}
 */
export function validateSafeK8sIdentifier(raw, fieldName) {
  if (typeof raw !== "string") {
    throw runtimeError("INVALID_IDENTIFIER", `${fieldName}은(는) 문자열이어야 합니다.`, 2);
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed !== raw || !SAFE_K8S_NAME_RE.test(trimmed)) {
    throw runtimeError(
      "INVALID_IDENTIFIER",
      `안전하지 않은 ${fieldName} 식별자입니다('${raw}'): /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/ 규칙을 위반했습니다.`,
      2
    );
  }
  return trimmed;
}

/**
 * `ORCA_VM_INSTANCE_ID`와 `ORCA_RECIPE_ID`로 결정론적 리소스 이름을 생성한다.
 * `create` 실패/타임아웃 후 `recipeResult`가 없는 `destroy` 호출에서도 동일 리소스를 회수할 수 있다.
 *
 * @param {string} recipeId
 * @param {string} instanceId
 * @returns {string}
 */
export function buildDeterministicResourceName(recipeId, instanceId) {
  const sanitize = (s) =>
    String(s || "")
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "");
  const r = sanitize(recipeId || "sandbox") || "sandbox";
  const inst = sanitize(instanceId);
  if (!inst) {
    throw runtimeError("MISSING_INSTANCE_ID", "결정론적 리소스 이름 생성을 위해 instanceId가 필수입니다.", 2);
  }
  const combined = `orca-${r}-${inst}`.slice(0, 63).replace(/-+$/, "");
  return validateSafeK8sIdentifier(combined, "resourceName");
}

/**
 * 게이트웨이 정책의 시크릿 환경변수 이름이 샌드박스 실행 환경으로 유입되지 않도록
 * 검증·차단하고 안전한 환경변수 객체를 반환한다.
 *
 * @param {{
 *   sourceEnv?: Record<string, string | undefined>,
 *   passEnv?: string[],
 *   extraFixed?: Record<string, string>,
 *   egressPolicy?: Record<string, any> | null,
 *   extraForbiddenEnvNames?: Iterable<string>,
 *   homeDir?: string,
 *   tmpDir?: string,
 * }} [options]
 * @returns {Record<string, string>}
 */
export function sanitizeEnvForSandbox(options = {}) {
  const forbiddenNames = new Set([
    ...extractForbiddenSecretEnvNames(options.egressPolicy),
    ...(options.extraForbiddenEnvNames || []),
  ]);
  return buildMutationEnv({
    kind: "command",
    sourceEnv: options.sourceEnv,
    passEnv: options.passEnv,
    forbiddenEnvNames: forbiddenNames,
    homeDir: options.homeDir,
    tmpDir: options.tmpDir,
    extraFixed: options.extraFixed,
  });
}

/**
 * 인-샌드박스 브리지(`egress-uds-bridge.mjs`)에 전달할 비비밀 라우트 매핑 JSON을 생성한다.
 * 실제 호스트 시크릿 값은 단 1바이트도 포함하지 않는다.
 *
 * @param {{
 *   policy: ReturnType<import("./egress-gateway.mjs").validateEgressPolicy>,
 *   sessionToken: string,
 *   routeEnvMap?: Record<string, string>,
 * }} params
 * @returns {Record<string, string>}
 */
export function buildBridgeEnvMap({ policy, sessionToken, routeEnvMap = {} }) {
  /** @type {Record<string, string>} */
  const envMap = {};
  const forbiddenSecrets = new Set(extractForbiddenSecretEnvNames(policy));
  const routeIds = new Set(policy.routes.map((r) => r.id));

  if (policy.requireSessionToken && sessionToken) {
    envMap.EGRESS_SESSION_STUB = sessionToken;
  }

  for (const route of policy.routes) {
    const defaultKey = `EGRESS_ROUTE_${route.id.toUpperCase().replace(/[^A-Z0-9]+/g, "_")}_URL`;
    envMap[defaultKey] = `http://127.0.0.1:{PORT}/g/${route.id}`;
  }

  if (Object.keys(policy.allowedConnectHosts || {}).length > 0) {
    envMap.HTTPS_PROXY = "http://127.0.0.1:{PORT}";
    envMap.https_proxy = "http://127.0.0.1:{PORT}";
  }

  for (const [envKey, templateOrRouteId] of Object.entries(routeEnvMap)) {
    const cleanKey = String(envKey || "").trim();
    if (!cleanKey || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleanKey)) continue;
    if (forbiddenSecrets.has(cleanKey)) {
      throw runtimeError(
        "FORBIDDEN_SECRET_ENV_IN_SANDBOX",
        `routeEnvMap에 호스트 시크릿 환경변수('${cleanKey}')를 지정할 수 없습니다.`,
        2
      );
    }
    const val = String(templateOrRouteId || "").trim();
    if (routeIds.has(val)) {
      envMap[cleanKey] = `http://127.0.0.1:{PORT}/g/${val}`;
    } else if (val === "{SESSION_STUB}") {
      envMap[cleanKey] = sessionToken;
    } else if (/^http:\/\/127\.0\.0\.1:\{PORT\}\/g\/[a-z0-9][a-z0-9_-]{0,63}(?:\/[^\s]*)?$/.test(val)) {
      envMap[cleanKey] = val;
    } else {
      throw runtimeError(
        "INVALID_ROUTE_ENV_MAP",
        `routeEnvMap['${cleanKey}']는 등록된 routeId, '{SESSION_STUB}', 또는 로컬 브리지 URL 템플릿만 허용합니다.`,
        2
      );
    }
  }

  return envMap;
}

/**
 * 비동기 `execFile` 기본 실행기 (`shell: false` 고정).
 * @param {string} bin
 * @param {string[]} args
 * @param {{ cwd?: string, env?: Record<string, string | undefined>, timeoutMs?: number }} [opts]
 * @returns {Promise<{ exitCode: number | null, stdout: string, stderr: string, error?: Error | null }>}
 */
function defaultExecFileAsync(bin, args, opts = {}) {
  return new Promise((resolve) => {
    execFileCb(
      bin,
      args,
      {
        cwd: opts.cwd,
        env: opts.env,
        timeout: opts.timeoutMs ?? 60_000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: "utf8",
      },
      (err, stdout, stderr) => {
        if (err) {
          const code = typeof err.code === "number" ? err.code : 1;
          resolve({ exitCode: code, stdout: String(stdout || ""), stderr: String(stderr || ""), error: err });
          return;
        }
        resolve({ exitCode: 0, stdout: String(stdout || ""), stderr: String(stderr || ""), error: null });
      }
    );
  });
}

/**
 * `docker info --format '{{json .Runtimes}}'` 출력을 파싱해 가용 런타임과 `runsc`(gVisor) 존재를 판별한다.
 *
 * @param {string} rawJson
 * @returns {{ runtimes: string[], gvisorAvailable: boolean }}
 */
export function parseDockerRuntimesJson(rawJson) {
  try {
    const parsed = JSON.parse(String(rawJson || "").trim() || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { runtimes: [], gvisorAvailable: false };
    }
    const runtimes = Object.keys(parsed).sort();
    const gvisorAvailable = runtimes.some(
      (name) => name === "runsc" || name.startsWith("runsc-") || name.includes("gvisor")
    );
    return { runtimes, gvisorAvailable };
  } catch {
    return { runtimes: [], gvisorAvailable: false };
  }
}

/**
 * `bwrap` 백엔드만 단독으로 경량 프로브한다(`docker info`·`kubectl ate` 미호출, Nit-6).
 * @param {{ bwrapBin?: string, execSync?: (bin: string, args: string[], opts?: any) => string }} [options]
 */
function probeBwrapOnly(options = {}) {
  const bwrapBin = options.bwrapBin || "bwrap";
  const runSync =
    typeof options.execSync === "function"
      ? options.execSync
      : (bin, args, opts) =>
          execFileSync(bin, args, { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"], ...opts });

  const bwrapBase = detectSandbox({ bwrapBin });
  let bwrapNetns = false;
  if (bwrapBase.available) {
    try {
      runSync(bwrapBin, [
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--tmpfs",
        "/tmp",
        "--tmpfs",
        "/run",
        "--unshare-net",
        "--unshare-pid",
        "--die-with-parent",
        "--",
        process.execPath,
        "-e",
        "process.exit(0)",
      ]);
      bwrapNetns = true;
    } catch {
      bwrapNetns = false;
    }
  }

  return {
    available: bwrapBase.available && bwrapNetns,
    bin: bwrapBin,
    capabilities: {
      netns: bwrapNetns,
      udsBridge: bwrapBase.available && bwrapNetns,
      suspendResume: false,
      seccomp: false,
    },
    reason: bwrapBase.available ? (bwrapNetns ? null : "bwrap --unshare-net 프로브 실패") : bwrapBase.reason,
  };
}

/**
 * `docker` 백엔드만 단독 프로브한다(rootful 경계 존중: 명시적 선택용, `runsc` 자동 감지).
 * @param {{ dockerBin?: string, execSync?: (bin: string, args: string[], opts?: any) => string }} [options]
 */
function probeDockerOnly(options = {}) {
  const dockerBin = options.dockerBin || "docker";
  const runSync =
    typeof options.execSync === "function"
      ? options.execSync
      : (bin, args, opts) =>
          execFileSync(bin, args, { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"], ...opts });

  let dockerAvailable = false;
  let dockerRuntimes = [];
  let gvisorAvailable = false;
  let dockerReason = null;
  try {
    const out = runSync(dockerBin, ["info", "--format", "{{json .Runtimes}}"]);
    const parsed = parseDockerRuntimesJson(out);
    dockerAvailable = true;
    dockerRuntimes = parsed.runtimes;
    gvisorAvailable = parsed.gvisorAvailable;
  } catch (err) {
    dockerReason = `docker 프로브 실패: ${err instanceof Error ? err.message : String(err)}`;
  }

  return {
    available: dockerAvailable,
    bin: dockerBin,
    runtimes: dockerRuntimes,
    gvisorAvailable,
    explicitOptInOnly: true,
    capabilities: {
      netns: dockerAvailable,
      udsBridge: dockerAvailable,
      suspendResume: dockerAvailable,
      seccomp: dockerAvailable,
    },
    reason: dockerReason,
  };
}

/**
 * `substrate`(`kubectl ate`) 백엔드만 단독 프로브한다.
 * @param {{ kubectlBin?: string, execSync?: (bin: string, args: string[], opts?: any) => string }} [options]
 */
function probeSubstrateOnly(options = {}) {
  const kubectlBin = options.kubectlBin || "kubectl";
  const runSync =
    typeof options.execSync === "function"
      ? options.execSync
      : (bin, args, opts) =>
          execFileSync(bin, args, { encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"], ...opts });

  let substrateAvailable = false;
  let substrateReason = null;
  try {
    runSync(kubectlBin, ["ate", "--help"]);
    substrateAvailable = true;
  } catch (err) {
    substrateReason = `kubectl ate 미설치 또는 비가용: ${err instanceof Error ? err.message : String(err)}`;
  }

  return {
    available: substrateAvailable,
    bin: kubectlBin,
    capabilities: {
      netns: substrateAvailable,
      udsBridge: false,
      suspendResume: substrateAvailable,
      seccomp: substrateAvailable,
    },
    reason: substrateReason,
  };
}

/**
 * 현재 호스트에서 사용 가능한 3계층 샌드박스 백엔드(`bwrap`, `docker`, `substrate`)를 읽기 전용으로 프로브한다.
 *
 * @param {{
 *   bwrapBin?: string,
 *   dockerBin?: string,
 *   kubectlBin?: string,
 *   execSync?: (bin: string, args: string[], opts?: any) => string,
 * }} [options]
 */
export function detectSandboxBackends(options = {}) {
  return {
    bwrap: probeBwrapOnly(options),
    docker: probeDockerOnly(options),
    substrate: probeSubstrateOnly(options),
  };
}

/**
 * 로컬 기본 `bwrap` 백엔드(`BwrapBackend`)를 생성한다.
 * `--unshare-net`을 상시 강제하고, `network: "egress-gateway"` 요청 시에만 온디맨드 UDS 게이트웨이를
 * `create`에서 시작해 `destroy`에서 즉시 정리한다.
 *
 * @param {{ bwrapBin?: string, bridgePath?: string, execSync?: (bin: string, args: string[], opts?: any) => string }} [options]
 */
export function createBwrapBackend(options = {}) {
  const bwrapBin = options.bwrapBin || "bwrap";
  const bridgePath = options.bridgePath || DEFAULT_EGRESS_BRIDGE_PATH;

  return {
    id: /** @type {const} */ ("bwrap"),

    async probe() {
      return probeBwrapOnly({ bwrapBin, execSync: options.execSync });
    },

    /**
     * @param {{
     *   worktree: string,
     *   readOnlyWorktree?: boolean,
     *   exposeGitMetadata?: boolean,
     *   network?: "none" | "egress-gateway",
     *   egressPolicy?: Record<string, any> | null,
     *   routeEnvMap?: Record<string, string>,
     *   hostEnv?: Record<string, string | undefined>,
     *   auditLogPath?: string | null,
     *   onAudit?: (entry: Record<string, any>) => void,
     *   resolver?: (host: string, opts: { all: true, verbatim: true }) => Promise<Array<{ address: string, family: number }>>,
     *   allowInsecureLoopbackForTest?: boolean,
     *   roBinds?: string[],
     *   writableExtra?: string[],
     *   hidePaths?: string[],
     *   instanceId?: string,
     * }} spec
     */
    async create(spec) {
      if (!spec || typeof spec.worktree !== "string" || !spec.worktree.trim()) {
        throw runtimeError("INVALID_SANDBOX_SPEC", "BwrapBackend.create: worktree 경로가 필수입니다.", 2);
      }
      const probeRes = probeBwrapOnly({ bwrapBin, execSync: options.execSync });
      if (!probeRes.available) {
        throw runtimeError(
          "SANDBOX_UNAVAILABLE",
          probeRes.reason || "bwrap 커널 샌드박스를 사용할 수 없어 Fail-Closed로 차단합니다.",
          4
        );
      }
      const network = spec.network ?? "none";
      if (network !== "none" && network !== "egress-gateway") {
        throw runtimeError(
          "INVALID_SANDBOX_NETWORK",
          `BwrapBackend는 network 'none' 또는 'egress-gateway'만 허용합니다(입력: '${network}').`,
          2
        );
      }

      const worktreeAbs = existsSync(spec.worktree)
        ? realpathSync(path.resolve(spec.worktree))
        : path.resolve(spec.worktree);
      const instanceId = spec.instanceId || `bwrap-${randomBytes(6).toString("hex")}`;

      let gateway = null;
      let bridgeEnvMap = null;
      if (network === "egress-gateway") {
        if (!spec.egressPolicy) {
          throw runtimeError(
            "MISSING_EGRESS_POLICY",
            "network: 'egress-gateway' 지정 시 egressPolicy가 필수입니다.",
            2
          );
        }
        gateway = await createEgressGateway({
          policy: spec.egressPolicy,
          hostEnv: spec.hostEnv ?? process.env,
          auditLogPath: spec.auditLogPath ?? null,
          onAudit: spec.onAudit,
          resolver: spec.resolver,
          allowInsecureLoopbackForTest: spec.allowInsecureLoopbackForTest === true,
        });
      }

      // m-2: createEgressGateway 성공 이후 후속 단계 예외 시 UDS 리스너·소켓 디렉터리 즉시 정리
      try {
        if (gateway) {
          bridgeEnvMap = buildBridgeEnvMap({
            policy: gateway.policy,
            sessionToken: gateway.sessionToken,
            routeEnvMap: spec.routeEnvMap || {},
          });
        }

        return {
          backend: /** @type {const} */ ("bwrap"),
          resourceId: instanceId,
          instanceId,
          worktree: worktreeAbs,
          network,
          readOnlyWorktree: Boolean(spec.readOnlyWorktree),
          exposeGitMetadata: Boolean(spec.exposeGitMetadata),
          roBinds: spec.roBinds || [],
          writableExtra: spec.writableExtra || [],
          hidePaths: spec.hidePaths || [],
          gateway,
          bridgeEnvMap,
          forbiddenSecretEnvNames: gateway ? gateway.forbiddenSecretEnvNames : [],
          destroyed: false,
        };
      } catch (err) {
        if (gateway) {
          await gateway.close().catch(() => {});
        }
        throw err;
      }
    },

    /**
     * @param {any} handle
     * @param {{
     *   argv: string[],
     *   timeoutMs?: number,
     *   stdinText?: string,
     *   passEnv?: string[],
     *   extraFixedEnv?: Record<string, string>,
     *   sourceEnv?: Record<string, string | undefined>,
     *   maxOutputBytes?: number,
     * }} cmd
     */
    async exec(handle, cmd) {
      if (!handle || handle.backend !== "bwrap" || handle.destroyed) {
        throw runtimeError("INVALID_SANDBOX_HANDLE", "유효하거나 활성 상태인 bwrap 핸들이 아닙니다.", 2);
      }
      if (!cmd || !Array.isArray(cmd.argv) || cmd.argv.length === 0) {
        throw runtimeError("INVALID_EXEC_SPEC", "exec에는 비어 있지 않은 argv 배열이 필요합니다.", 2);
      }

      const env = sanitizeEnvForSandbox({
        sourceEnv: cmd.sourceEnv ?? process.env,
        passEnv: cmd.passEnv || [],
        extraFixed: cmd.extraFixedEnv,
        egressPolicy: handle.gateway?.policy ?? null,
        extraForbiddenEnvNames: handle.forbiddenSecretEnvNames,
      });

      const useGateway = Boolean(handle.gateway);
      const effectiveArgv = useGateway
        ? [process.execPath, "/run/egress/bridge.mjs", "--uds", "/run/egress/gateway.sock", "--", ...cmd.argv]
        : [...cmd.argv];

      /** @type {Record<string, string>} */
      const extraInternalEnv = useGateway
        ? {
            EGRESS_BRIDGE_UDS: "/run/egress/gateway.sock",
            EGRESS_BRIDGE_ENV_MAP_JSON: JSON.stringify(handle.bridgeEnvMap || {}),
          }
        : {};

      const sandboxProfile = {
        worktree: handle.worktree,
        readOnlyWorktree: handle.readOnlyWorktree,
        exposeGitMetadata: handle.exposeGitMetadata,
        shareNet: false,
        roBinds: handle.roBinds,
        writableExtra: handle.writableExtra,
        hidePaths: handle.hidePaths,
        ...(useGateway
          ? {
              egressSocketPath: handle.gateway.socketPath,
              egressBridgePath: bridgePath,
            }
          : {}),
      };

      return runBoundedProcess({
        argv: effectiveArgv,
        cwd: handle.worktree,
        env,
        extraInternalEnv,
        stdinText: cmd.stdinText,
        timeoutMs: cmd.timeoutMs ?? 60_000,
        maxOutputBytes: cmd.maxOutputBytes,
        sandbox: sandboxProfile,
        bwrapBin,
      });
    },

    async suspend() {
      throw runtimeError(
        "UNSUPPORTED_LIFECYCLE",
        "BwrapBackend는 무상태 프로세스 격리 전용으로 suspend를 지원하지 않습니다(DockerBackend 또는 SubstrateBackend 사용).",
        2
      );
    },

    async resume() {
      throw runtimeError(
        "UNSUPPORTED_LIFECYCLE",
        "BwrapBackend는 무상태 프로세스 격리 전용으로 resume을 지원하지 않습니다(DockerBackend 또는 SubstrateBackend 사용).",
        2
      );
    },

    async destroy(handle) {
      if (!handle || handle.destroyed) return;
      handle.destroyed = true;
      if (handle.gateway) {
        await handle.gateway.close();
      }
    },
  };
}

/**
 * Docker 하드닝 실행 인자 배열을 생성한다.
 * (`--network=none`, `--cap-drop=ALL`, `--security-opt=no-new-privileges:true`, `--read-only`,
 * `--tmpfs /tmp`, `--pids-limit`, `--memory`, `--cpus`, `--user`, `runsc` 자동 적용).
 *
 * @param {{
 *   containerName: string,
 *   instanceId: string,
 *   image: string,
 *   worktree?: string | null,
 *   readOnlyWorktree?: boolean,
 *   egressSocketPath?: string | null,
 *   egressBridgePath?: string | null,
 *   memory?: string,
 *   cpus?: string,
 *   pidsLimit?: number,
 *   uid?: number,
 *   gid?: number,
 *   gvisorAvailable?: boolean,
 *   requireGvisor?: boolean,
 *   detached?: boolean,
 *   command?: string[],
 *   env?: Record<string, string>,
 * }} spec
 * @returns {string[]}
 */
export function buildDockerRunArgs(spec) {
  const containerName = validateSafeK8sIdentifier(spec.containerName, "containerName");
  const instanceId = validateSafeK8sIdentifier(spec.instanceId, "instanceId");
  const image = typeof spec.image === "string" ? spec.image.trim() : "";
  if (!image || !SAFE_DOCKER_IMAGE_RE.test(image) || image.startsWith("-")) {
    throw runtimeError("INVALID_DOCKER_IMAGE", `안전하지 않은 Docker 이미지 지정입니다: '${String(spec.image)}'`, 2);
  }
  const memory = spec.memory || "1024m";
  if (!SAFE_DOCKER_MEMORY_RE.test(memory)) {
    throw runtimeError("INVALID_DOCKER_OPTION", `유효하지 않은 memory 옵션입니다: '${memory}'`, 2);
  }
  const cpus = String(spec.cpus ?? "2");
  if (!SAFE_DOCKER_CPUS_RE.test(cpus)) {
    throw runtimeError("INVALID_DOCKER_OPTION", `유효하지 않은 cpus 옵션입니다: '${cpus}'`, 2);
  }
  const pidsLimit = spec.pidsLimit ?? 256;
  if (!Number.isInteger(pidsLimit) || pidsLimit < 16 || pidsLimit > 4096) {
    throw runtimeError("INVALID_DOCKER_OPTION", `유효하지 않은 pidsLimit 값입니다: ${String(pidsLimit)}`, 2);
  }

  if (spec.requireGvisor && !spec.gvisorAvailable) {
    throw runtimeError(
      "GVISOR_REQUIRED_UNAVAILABLE",
      "requireGvisor: true가 요청되었으나 호스트 Docker에 runsc(gVisor) 런타임이 설치되어 있지 않아 Fail-Closed로 차단합니다.",
      4
    );
  }
  // m-5: gVisor(runsc)는 기본적으로 호스트 UDS 연결을 차단하므로 allowRunscHostUds: true 없이 egress UDS 바인드 금지
  if (spec.gvisorAvailable && spec.egressSocketPath && spec.allowRunscHostUds !== true) {
    throw runtimeError(
      "GVISOR_UDS_REQUIRES_HOST_UDS_OPEN",
      "runsc(gVisor) 런타임에서 호스트 Egress UDS 소켓을 사용하려면 호스트 런타임 --host-uds=open 구성을 확인한 뒤 allowRunscHostUds: true를 명시해야 합니다.",
      2
    );
  }

  const uid = typeof spec.uid === "number" ? spec.uid : typeof process.getuid === "function" ? process.getuid() : 1000;
  const gid = typeof spec.gid === "number" ? spec.gid : typeof process.getgid === "function" ? process.getgid() : 1000;

  /** @type {string[]} */
  const args = ["run"];
  if (spec.detached) {
    args.push("-d");
  } else {
    args.push("--rm");
  }

  if (spec.gvisorAvailable) {
    args.push("--runtime=runsc");
  }

  args.push(
    "--name",
    containerName,
    "--network=none",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges:true",
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=256m",
    "--tmpfs",
    "/run:rw,noexec,nosuid,size=16m",
    `--pids-limit=${pidsLimit}`,
    `--memory=${memory}`,
    `--cpus=${cpus}`,
    "--user",
    `${uid}:${gid}`,
    "--label",
    "gon-orca-bots.managed=true",
    "--label",
    `gon-orca-bots.instance=${instanceId}`
  );

  if (spec.worktree) {
    const wtAbs = path.resolve(spec.worktree);
    const mode = spec.readOnlyWorktree ? "ro" : "rw";
    args.push("-v", `${wtAbs}:/workspace:${mode}`, "-w", "/workspace");
  }

  if (spec.egressSocketPath) {
    args.push("-v", `${path.resolve(spec.egressSocketPath)}:/run/egress/gateway.sock:rw`);
    if (spec.egressBridgePath) {
      args.push("-v", `${path.resolve(spec.egressBridgePath)}:/run/egress/bridge.mjs:ro`);
    }
  }

  if (spec.env && typeof spec.env === "object") {
    for (const [k, v] of Object.entries(spec.env)) {
      if (FORBIDDEN_MUTATION_ENV_RE.test(k)) {
        throw runtimeError(
          "FORBIDDEN_SECRET_ENV_IN_SANDBOX",
          `Docker 컨테이너에 금지된 민감 환경변수('${k}')를 전달할 수 없습니다.`,
          2
        );
      }
      args.push("-e", `${k}=${String(v)}`);
    }
  }

  args.push(image);
  if (Array.isArray(spec.command) && spec.command.length > 0) {
    args.push(...spec.command);
  }
  return args;
}

/**
 * 명시적 선택 전용 하드닝 `DockerBackend`를 생성한다.
 * 호스트 Docker가 rootful일 수 있으므로 자동 기본 폴백으로 사용하지 않는다.
 *
 * @param {{
 *   dockerBin?: string,
 *   bridgePath?: string,
 *   runner?: typeof defaultExecFileAsync,
 *   execSync?: (bin: string, args: string[], opts?: any) => string,
 * }} [options]
 */
export function createDockerBackend(options = {}) {
  const dockerBin = options.dockerBin || "docker";
  const bridgePath = options.bridgePath || DEFAULT_EGRESS_BRIDGE_PATH;
  const runner = options.runner || defaultExecFileAsync;

  const probeInternal = () => probeDockerOnly({ dockerBin, execSync: options.execSync });

  /**
   * m-3: 외부 운영 컨테이너(예: gon-stock03-api-1) 오조작 방지를 위해
   * `docker inspect`로 `gon-orca-bots.managed === "true"` 및 `instance` 라벨 일치를 사전 검증한다.
   *
   * @param {string} resourceId
   * @param {string | null | undefined} expectedInstanceId
   * @param {{ allowMissing?: boolean }} [opts]
   * @returns {Promise<{ exists: boolean }>}
   */
  const assertManagedDockerContainer = async (resourceId, expectedInstanceId, opts = {}) => {
    const inspectRes = await runner(
      dockerBin,
      ["inspect", "--format", "{{json .Config.Labels}}", resourceId],
      { timeoutMs: 15_000 }
    );
    if (inspectRes.exitCode !== 0) {
      if (opts.allowMissing && /no such (?:object|container)/i.test(inspectRes.stderr || "")) {
        return { exists: false };
      }
      throw runtimeError(
        "DOCKER_INSPECT_FAILED",
        `Docker 관리 라벨 검증 실패(${resourceId}): ${(inspectRes.stderr || "").trim().slice(0, 200)}`,
        1
      );
    }

    let labels = null;
    try {
      labels = JSON.parse(String(inspectRes.stdout || "").trim() || "{}");
    } catch {
      throw runtimeError(
        "DOCKER_UNMANAGED_CONTAINER",
        `Docker 컨테이너(${resourceId}) 라벨 JSON을 파싱할 수 없어 Fail-Closed로 차단합니다.`,
        2
      );
    }
    if (!labels || typeof labels !== "object" || labels["gon-orca-bots.managed"] !== "true") {
      throw runtimeError(
        "DOCKER_UNMANAGED_CONTAINER",
        `관리 라벨(gon-orca-bots.managed=true)이 없는 외부 컨테이너('${resourceId}') 조작을 차단했습니다.`,
        2
      );
    }
    if (
      typeof expectedInstanceId === "string" &&
      expectedInstanceId.trim() &&
      labels["gon-orca-bots.instance"] !== expectedInstanceId.trim()
    ) {
      throw runtimeError(
        "DOCKER_INSTANCE_MISMATCH",
        `컨테이너('${resourceId}')의 instance 라벨이 요청('${expectedInstanceId}')과 일치하지 않아 조작을 차단했습니다.`,
        2
      );
    }
    return { exists: true };
  };

  return {
    id: /** @type {const} */ ("docker"),

    async probe() {
      return probeInternal();
    },

    async create(spec) {
      const probeRes = probeInternal();
      if (!probeRes.available) {
        throw runtimeError("SANDBOX_UNAVAILABLE", probeRes.reason || "Docker 백엔드를 사용할 수 없습니다.", 4);
      }
      if (spec.requireGvisor && !probeRes.gvisorAvailable) {
        throw runtimeError(
          "GVISOR_REQUIRED_UNAVAILABLE",
          "requireGvisor: true가 요청되었으나 Docker에 runsc(gVisor) 런타임이 없어 Fail-Closed로 차단합니다.",
          4
        );
      }

      const recipeId = spec.recipeId || "sandbox";
      const instanceId = validateSafeK8sIdentifier(
        spec.instanceId || `dk-${randomBytes(5).toString("hex")}`,
        "instanceId"
      );
      const containerName = buildDeterministicResourceName(recipeId, instanceId);
      const network = spec.network ?? "none";

      // m-5: gVisor + egress-gateway 조합 사전 가드 (게이트웨이 생성 전에 차단)
      if (network === "egress-gateway" && probeRes.gvisorAvailable && spec.allowRunscHostUds !== true) {
        throw runtimeError(
          "GVISOR_UDS_REQUIRES_HOST_UDS_OPEN",
          "runsc(gVisor) 런타임에서 egress-gateway(호스트 UDS 바인드)를 사용하려면 allowRunscHostUds: true를 명시해야 합니다.",
          2
        );
      }

      let gateway = null;
      let bridgeEnvMap = null;
      if (network === "egress-gateway") {
        if (!spec.egressPolicy) {
          throw runtimeError("MISSING_EGRESS_POLICY", "DockerBackend egress-gateway 모드에는 egressPolicy가 필수입니다.", 2);
        }
        gateway = await createEgressGateway({
          policy: spec.egressPolicy,
          hostEnv: spec.hostEnv ?? process.env,
          auditLogPath: spec.auditLogPath ?? null,
          onAudit: spec.onAudit,
          resolver: spec.resolver,
          allowInsecureLoopbackForTest: spec.allowInsecureLoopbackForTest === true,
        });
      }

      // m-2: createEgressGateway 이후 모든 후속 검증/기동 예외 시 UDS 소켓·디렉터리 즉시 100% 정리
      try {
        if (gateway) {
          bridgeEnvMap = buildBridgeEnvMap({
            policy: gateway.policy,
            sessionToken: gateway.sessionToken,
            routeEnvMap: spec.routeEnvMap || {},
          });
        }

        const env = sanitizeEnvForSandbox({
          sourceEnv: spec.sourceEnv ?? process.env,
          passEnv: spec.passEnv || [],
          extraFixed: spec.extraFixedEnv,
          egressPolicy: gateway?.policy ?? null,
        });

        const runArgs = buildDockerRunArgs({
          containerName,
          instanceId,
          image: spec.image || "node:22-slim",
          worktree: spec.worktree || null,
          readOnlyWorktree: Boolean(spec.readOnlyWorktree),
          egressSocketPath: gateway?.socketPath || null,
          egressBridgePath: gateway ? bridgePath : null,
          memory: spec.memory || "1024m",
          cpus: spec.cpus || "2",
          pidsLimit: spec.pidsLimit ?? 256,
          gvisorAvailable: probeRes.gvisorAvailable,
          requireGvisor: Boolean(spec.requireGvisor),
          allowRunscHostUds: Boolean(spec.allowRunscHostUds),
          detached: true,
          command: spec.entrypointCommand || ["sleep", "infinity"],
          env,
        });

        const res = await runner(dockerBin, runArgs, { timeoutMs: spec.timeoutMs ?? 60_000 });
        if (res.exitCode !== 0) {
          throw runtimeError(
            "DOCKER_CREATE_FAILED",
            `Docker 컨테이너 기동 실패(code=${res.exitCode}): ${res.stderr.trim().slice(0, 240)}`,
            1
          );
        }

        const containerId = res.stdout.trim() || containerName;
        return {
          backend: /** @type {const} */ ("docker"),
          resourceId: containerName,
          containerId,
          instanceId,
          recipeId,
          runtime: probeRes.gvisorAvailable ? "runsc" : "runc",
          worktree: spec.worktree ? path.resolve(spec.worktree) : null,
          projectRoot: spec.projectRoot || "/workspace",
          network,
          gateway,
          bridgeEnvMap,
          forbiddenSecretEnvNames: gateway ? gateway.forbiddenSecretEnvNames : [],
          runArgs,
          destroyed: false,
        };
      } catch (err) {
        if (gateway) {
          await gateway.close().catch(() => {});
        }
        throw err;
      }
    },

    async exec(handle, cmd) {
      if (!handle || handle.backend !== "docker" || handle.destroyed) {
        throw runtimeError("INVALID_SANDBOX_HANDLE", "활성 상태인 docker 핸들이 아닙니다.", 2);
      }
      if (!cmd || !Array.isArray(cmd.argv) || cmd.argv.length === 0) {
        throw runtimeError("INVALID_EXEC_SPEC", "exec에는 비어 있지 않은 argv 배열이 필요합니다.", 2);
      }
      const target = validateSafeK8sIdentifier(handle.resourceId, "resourceId");
      /** @type {string[]} */
      const execArgs = ["exec"];
      if (handle.gateway) {
        execArgs.push(
          "-e",
          "EGRESS_BRIDGE_UDS=/run/egress/gateway.sock",
          "-e",
          `EGRESS_BRIDGE_ENV_MAP_JSON=${JSON.stringify(handle.bridgeEnvMap || {})}`
        );
      }
      execArgs.push(target);
      if (handle.gateway) {
        execArgs.push("node", "/run/egress/bridge.mjs", "--uds", "/run/egress/gateway.sock", "--", ...cmd.argv);
      } else {
        execArgs.push(...cmd.argv);
      }
      const res = await runner(dockerBin, execArgs, { timeoutMs: cmd.timeoutMs ?? 60_000 });
      return {
        exitCode: res.exitCode,
        signal: null,
        timedOut: false,
        truncated: false,
        lingeringProcesses: false,
        stdout: res.stdout,
        stderr: res.stderr,
        argvResolved: [dockerBin, ...execArgs],
      };
    },

    async suspend(handleOrRef) {
      const resourceId = validateSafeK8sIdentifier(
        handleOrRef?.resourceId ||
          buildDeterministicResourceName(handleOrRef?.recipeId || "sandbox", handleOrRef?.instanceId),
        "resourceId"
      );
      await assertManagedDockerContainer(resourceId, handleOrRef?.instanceId, { allowMissing: false });
      const res = await runner(dockerBin, ["stop", "-t", "10", resourceId], { timeoutMs: 30_000 });
      if (res.exitCode !== 0) {
        throw runtimeError("DOCKER_SUSPEND_FAILED", `Docker suspend 실패: ${res.stderr.trim().slice(0, 200)}`, 1);
      }
      return {
        backend: /** @type {const} */ ("docker"),
        resourceId,
        instanceId: handleOrRef?.instanceId || null,
        state: "suspended",
      };
    },

    async resume(handleOrRef) {
      const resourceId = validateSafeK8sIdentifier(
        handleOrRef?.resourceId ||
          buildDeterministicResourceName(handleOrRef?.recipeId || "sandbox", handleOrRef?.instanceId),
        "resourceId"
      );
      await assertManagedDockerContainer(resourceId, handleOrRef?.instanceId, { allowMissing: false });
      const res = await runner(dockerBin, ["start", resourceId], { timeoutMs: 30_000 });
      if (res.exitCode !== 0) {
        throw runtimeError("DOCKER_RESUME_FAILED", `Docker resume 실패: ${res.stderr.trim().slice(0, 200)}`, 1);
      }
      return {
        backend: /** @type {const} */ ("docker"),
        resourceId,
        instanceId: handleOrRef?.instanceId || null,
        projectRoot: handleOrRef?.projectRoot || "/workspace",
        state: "running",
      };
    },

    async destroy(handleOrRef) {
      const resourceId = validateSafeK8sIdentifier(
        handleOrRef?.resourceId ||
          buildDeterministicResourceName(handleOrRef?.recipeId || "sandbox", handleOrRef?.instanceId),
        "resourceId"
      );
      if (handleOrRef?.gateway) {
        await handleOrRef.gateway.close();
      }
      const inspectCheck = await assertManagedDockerContainer(resourceId, handleOrRef?.instanceId, {
        allowMissing: true,
      });
      if (!inspectCheck.exists) {
        if (handleOrRef && typeof handleOrRef === "object") {
          handleOrRef.destroyed = true;
        }
        return;
      }
      const res = await runner(dockerBin, ["rm", "-f", resourceId], { timeoutMs: 30_000 });
      if (handleOrRef && typeof handleOrRef === "object") {
        handleOrRef.destroyed = true;
      }
      // 이미 삭제된 컨테이너에 대한 멱등 destroy 허용
      if (res.exitCode !== 0 && !/no such container/i.test(res.stderr)) {
        throw runtimeError("DOCKER_DESTROY_FAILED", `Docker destroy 실패: ${res.stderr.trim().slice(0, 200)}`, 1);
      }
    },
  };
}

/**
 * 향후 K8s 1.36+ Agent Substrate (`kubectl ate`) 1:1 호환 계약 어댑터(`SubstrateBackend`)를 생성한다.
 * 모든 식별자를 `SAFE_K8S_NAME_RE`로 검증하고 `execFile` 인자 배열만 사용해 인자 주입을 원천 차단한다.
 *
 * @param {{
 *   kubectlBin?: string,
 *   runner?: typeof defaultExecFileAsync,
 *   execSync?: (bin: string, args: string[], opts?: any) => string,
 * }} [options]
 */
export function createSubstrateBackend(options = {}) {
  const kubectlBin = options.kubectlBin || "kubectl";
  const runner = options.runner || defaultExecFileAsync;

  return {
    id: /** @type {const} */ ("substrate"),

    async probe() {
      return probeSubstrateOnly({ kubectlBin, execSync: options.execSync });
    },

    async create(spec) {
      const atespace = validateSafeK8sIdentifier(spec.atespace || "default", "atespace");
      const template = validateSafeK8sIdentifier(spec.template || "orca-worker", "template");
      const actorName = spec.actorName
        ? validateSafeK8sIdentifier(spec.actorName, "actorName")
        : buildDeterministicResourceName(spec.recipeId || "substrate", spec.instanceId);

      /** @type {string[]} */
      const createArgs = [
        "ate",
        "create",
        "actor",
        actorName,
        "--atespace",
        atespace,
        "--template",
        template,
      ];
      if (spec.egressPolicyName) {
        const policyName = validateSafeK8sIdentifier(spec.egressPolicyName, "egressPolicyName");
        createArgs.push("--egress-policy", policyName);
      }

      const res = await runner(kubectlBin, createArgs, { timeoutMs: spec.timeoutMs ?? 60_000 });
      if (res.exitCode !== 0) {
        throw runtimeError(
          "SUBSTRATE_CREATE_FAILED",
          `kubectl ate create 실패(code=${res.exitCode}): ${res.stderr.trim().slice(0, 240)}`,
          1
        );
      }

      return {
        backend: /** @type {const} */ ("substrate"),
        resourceId: actorName,
        actorName,
        atespace,
        template,
        instanceId: spec.instanceId || actorName,
        projectRoot: spec.projectRoot || "/workspace",
        argvResolved: [kubectlBin, ...createArgs],
      };
    },

    async exec(handle, cmd) {
      const actorName = validateSafeK8sIdentifier(handle?.actorName || handle?.resourceId, "actorName");
      const atespace = validateSafeK8sIdentifier(handle?.atespace || "default", "atespace");
      if (!cmd || !Array.isArray(cmd.argv) || cmd.argv.length === 0) {
        throw runtimeError("INVALID_EXEC_SPEC", "SubstrateBackend.exec: 비어 있지 않은 argv가 필요합니다.", 2);
      }
      const execArgs = ["ate", "exec", "actor", actorName, "--atespace", atespace, "--", ...cmd.argv];
      const res = await runner(kubectlBin, execArgs, { timeoutMs: cmd.timeoutMs ?? 60_000 });
      return {
        exitCode: res.exitCode,
        signal: null,
        timedOut: false,
        truncated: false,
        lingeringProcesses: false,
        stdout: res.stdout,
        stderr: res.stderr,
        argvResolved: [kubectlBin, ...execArgs],
      };
    },

    async suspend(handleOrRef) {
      const actorName = validateSafeK8sIdentifier(
        handleOrRef?.actorName ||
          handleOrRef?.resourceId ||
          buildDeterministicResourceName(handleOrRef?.recipeId || "substrate", handleOrRef?.instanceId),
        "actorName"
      );
      const atespace = validateSafeK8sIdentifier(handleOrRef?.atespace || "default", "atespace");
      const args = ["ate", "suspend", "actor", actorName, "--atespace", atespace, "--mode=sync"];
      const res = await runner(kubectlBin, args, { timeoutMs: 60_000 });
      if (res.exitCode !== 0) {
        throw runtimeError("SUBSTRATE_SUSPEND_FAILED", `kubectl ate suspend 실패: ${res.stderr.trim().slice(0, 200)}`, 1);
      }
      return {
        backend: /** @type {const} */ ("substrate"),
        resourceId: actorName,
        actorName,
        atespace,
        state: "suspended",
        argvResolved: [kubectlBin, ...args],
      };
    },

    async resume(handleOrRef) {
      const actorName = validateSafeK8sIdentifier(
        handleOrRef?.actorName ||
          handleOrRef?.resourceId ||
          buildDeterministicResourceName(handleOrRef?.recipeId || "substrate", handleOrRef?.instanceId),
        "actorName"
      );
      const atespace = validateSafeK8sIdentifier(handleOrRef?.atespace || "default", "atespace");
      const args = ["ate", "resume", "actor", actorName, "--atespace", atespace];
      const res = await runner(kubectlBin, args, { timeoutMs: 60_000 });
      if (res.exitCode !== 0) {
        throw runtimeError("SUBSTRATE_RESUME_FAILED", `kubectl ate resume 실패: ${res.stderr.trim().slice(0, 200)}`, 1);
      }
      return {
        backend: /** @type {const} */ ("substrate"),
        resourceId: actorName,
        actorName,
        atespace,
        projectRoot: handleOrRef?.projectRoot || "/workspace",
        state: "running",
        argvResolved: [kubectlBin, ...args],
      };
    },

    async destroy(handleOrRef) {
      const actorName = validateSafeK8sIdentifier(
        handleOrRef?.actorName ||
          handleOrRef?.resourceId ||
          buildDeterministicResourceName(handleOrRef?.recipeId || "substrate", handleOrRef?.instanceId),
        "actorName"
      );
      const atespace = validateSafeK8sIdentifier(handleOrRef?.atespace || "default", "atespace");
      const args = ["ate", "delete", "actor", actorName, "--atespace", atespace];
      const res = await runner(kubectlBin, args, { timeoutMs: 60_000 });
      if (res.exitCode !== 0 && !/not found/i.test(res.stderr)) {
        throw runtimeError("SUBSTRATE_DESTROY_FAILED", `kubectl ate delete 실패: ${res.stderr.trim().slice(0, 200)}`, 1);
      }
    },
  };
}

/**
 * 지정된 백엔드 종류(`bwrap` | `docker` | `substrate`)의 `SandboxBackend` 인스턴스를 생성한다.
 *
 * @param {"bwrap" | "docker" | "substrate"} kind
 * @param {Record<string, any>} [options]
 */
export function createSandboxBackend(kind, options = {}) {
  if (kind === "bwrap") return createBwrapBackend(options);
  if (kind === "docker") return createDockerBackend(options);
  if (kind === "substrate") return createSubstrateBackend(options);
  throw runtimeError("UNKNOWN_SANDBOX_BACKEND", `지원하지 않는 샌드박스 백엔드입니다: '${String(kind)}'`, 2);
}

/**
 * Orca `environmentRecipes` (`orca-per-workspace-env` 규격) `schemaVersion: 1` JSON 결과를 생성·검증한다.
 *
 * @param {{
 *   mode: "ssh" | "orca-server",
 *   projectRoot: string,
 *   backend: "docker" | "substrate",
 *   resourceId: string,
 *   instanceId: string,
 *   atespace?: string,
 *   ssh?: {
 *     label?: string,
 *     host: string,
 *     port: number,
 *     username: string,
 *     identityFile?: string,
 *     identitiesOnly?: boolean,
 *   },
 *   pairingCode?: string,
 *   egressPolicyId?: string | null,
 * }} spec
 */
export function formatOrcaRecipeResult(spec) {
  if (!spec || typeof spec.projectRoot !== "string" || !spec.projectRoot.startsWith("/")) {
    throw runtimeError("INVALID_RECIPE_RESULT", "projectRoot는 원격 절대 경로여야 합니다.", 2);
  }
  const resourceId = validateSafeK8sIdentifier(spec.resourceId, "resourceId");
  const userData = {
    backend: spec.backend,
    resourceId,
    instanceId: spec.instanceId || resourceId,
    ...(spec.atespace ? { atespace: spec.atespace } : {}),
    ...(spec.egressPolicyId ? { egressPolicyId: spec.egressPolicyId } : {}),
  };

  if (spec.mode === "ssh") {
    const ssh = spec.ssh;
    if (!ssh || !ssh.host || !Number.isInteger(ssh.port) || ssh.port < 1 || ssh.port > 65535 || !ssh.username) {
      throw runtimeError("INVALID_RECIPE_RESULT", "SSH 모드에는 host, port, username이 필수입니다.", 2);
    }
    /** @type {Record<string, any>} */
    const target = {
      label: ssh.label || `orca-${spec.backend}-${resourceId}`,
      host: ssh.host,
      port: ssh.port,
      username: ssh.username,
    };
    if (ssh.identityFile) target.identityFile = ssh.identityFile;
    if (ssh.identitiesOnly !== undefined) target.identitiesOnly = Boolean(ssh.identitiesOnly);

    return {
      schemaVersion: 1,
      connection: {
        type: "ssh",
        projectRoot: spec.projectRoot,
        target,
      },
      userData,
    };
  }

  if (spec.mode === "orca-server") {
    if (typeof spec.pairingCode !== "string" || !spec.pairingCode.trim()) {
      throw runtimeError("INVALID_RECIPE_RESULT", "orca-server 모드에는 pairingCode가 필수입니다.", 2);
    }
    return {
      schemaVersion: 1,
      pairingCode: spec.pairingCode.trim(),
      projectRoot: spec.projectRoot,
      userData,
    };
  }

  throw runtimeError("INVALID_RECIPE_RESULT", `지원하지 않는 recipe 모드입니다: '${String(spec.mode)}'`, 2);
}

/**
 * Orca `suspend`/`resume`/`destroy` 라이프사이클 stdin JSON 페이로드를 파싱하고,
 * `create` 실패로 `recipeResult`가 없는 경우에도 `ORCA_VM_INSTANCE_ID`로 결정론적 `resourceId`를 해석한다.
 *
 * @param {string} rawStdin
 * @param {Record<string, string | undefined>} [env]
 */
export function parseOrcaLifecyclePayload(rawStdin, env = process.env) {
  let payload = {};
  const trimmed = String(rawStdin || "").trim();
  if (trimmed) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed;
      }
    } catch {
      throw runtimeError("INVALID_LIFECYCLE_PAYLOAD", "Orca 라이프사이클 stdin JSON 파싱에 실패했습니다.", 2);
    }
  }

  const recipeId = String(payload.recipeId || env.ORCA_RECIPE_ID || "sandbox").trim();
  const instanceId = String(
    payload.instanceId || payload.recipeResult?.userData?.instanceId || env.ORCA_VM_INSTANCE_ID || ""
  ).trim();
  const explicitResourceId = payload.recipeResult?.userData?.resourceId || null;
  const resourceId = explicitResourceId
    ? validateSafeK8sIdentifier(explicitResourceId, "resourceId")
    : buildDeterministicResourceName(recipeId, instanceId);

  return {
    recipeId,
    instanceId: instanceId || resourceId,
    resourceId,
    backend: payload.recipeResult?.userData?.backend || null,
    atespace: payload.recipeResult?.userData?.atespace || "default",
    projectRoot:
      payload.recipeResult?.connection?.projectRoot ||
      payload.recipeResult?.projectRoot ||
      "/workspace",
    raw: payload,
  };
}
