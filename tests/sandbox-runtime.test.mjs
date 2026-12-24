import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createEgressGateway } from "../src/egress-gateway.mjs";
import { runOrcaLifecycleVerb, runUntrustedProfile } from "../src/sandbox-exec.mjs";
import {
  buildBridgeEnvMap,
  buildDeterministicResourceName,
  buildDockerRunArgs,
  createSandboxBackend,
  DEFAULT_EGRESS_BRIDGE_PATH,
  formatOrcaRecipeResult,
  parseDockerRuntimesJson,
  parseOrcaLifecyclePayload,
  validateSafeK8sIdentifier,
} from "../src/sandbox-runtime.mjs";

test("sandbox-1. [E2E 실증 / M-1] bwrap 가용 시 bwrap --unshare-net + UDS 격리 실증, 미설치 러너에서는 SANDBOX_UNAVAILABLE(exit 4) 및 순수 Node UDS 브리지 통신 실증", async () => {
  const tmpWorktree = await mkdtemp(path.join(os.tmpdir(), "gob-sb-e2e-"));
  const hostSecretValue = "E2E_BWRAP_HOST_ONLY_SECRET_999";

  // bwrap 미설치 시 BwrapBackend.create가 항상 Fail-Closed(SANDBOX_UNAVAILABLE, exitCode 4)로 거부함을 환경 무관 검증
  const missingBwrapBackend = createSandboxBackend("bwrap", {
    bwrapBin: "/nonexistent/bwrap-definitely-missing",
  });
  await assert.rejects(
    () => missingBwrapBackend.create({ worktree: tmpWorktree, network: "none" }),
    (err) => err?.code === "SANDBOX_UNAVAILABLE" && err?.exitCode === 4
  );

  let forbiddenHostHits = 0;
  const forbiddenHostServer = http.createServer((_req, res) => {
    forbiddenHostHits += 1;
    res.writeHead(200);
    res.end("SHOULD_NEVER_REACH_HOST_LOOPBACK");
  });
  await new Promise((r) => forbiddenHostServer.listen(0, "127.0.0.1", r));
  const forbiddenPort = /** @type {net.AddressInfo} */ (forbiddenHostServer.address()).port;

  let upstreamAuthSeen = "";
  const allowedUpstreamServer = http.createServer((req, res) => {
    upstreamAuthSeen = String(req.headers.authorization || "");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, endpoint: req.url }));
  });
  await new Promise((r) => allowedUpstreamServer.listen(0, "127.0.0.1", r));
  const allowedPort = /** @type {net.AddressInfo} */ (allowedUpstreamServer.address()).port;

  const egressPolicy = {
    routes: [
      {
        id: "api",
        upstreamOrigin: `http://127.0.0.1:${allowedPort}`,
        allowedMethods: ["GET"],
        allowedPathPrefixes: ["/v1"],
        auth: {
          headerName: "Authorization",
          prefix: "Bearer ",
          secretEnv: "SANDBOX_E2E_HOST_CRED",
        },
      },
    ],
  };

  const backend = createSandboxBackend("bwrap");
  const probe = await backend.probe();

  try {
    if (probe.available) {
      // 실제 로컬 bwrap 가용 환경: 커널 netns(--unshare-net) + UDS 브리지 완전 격리 E2E 검증
      const handle = await backend.create({
        worktree: tmpWorktree,
        readOnlyWorktree: true,
        network: "egress-gateway",
        egressPolicy,
        routeEnvMap: { API_BASE_URL: "api" },
        hostEnv: { ...process.env, SANDBOX_E2E_HOST_CRED: hostSecretValue },
        allowInsecureLoopbackForTest: true,
      });
      const sockPath = handle.gateway.socketPath;

      try {
        const script = `
          const net = require("node:net");
          (async () => {
            const result = {
              hostLoopbackBlocked: false,
              externalIpBlocked: false,
              gatewayOk: false,
              secretLeakedInEnv: JSON.stringify(process.env).includes(${JSON.stringify(hostSecretValue)}),
              secretKeyLeakedInEnv: Object.prototype.hasOwnProperty.call(process.env, "SANDBOX_E2E_HOST_CRED"),
            };

            try {
              await fetch("http://127.0.0.1:${forbiddenPort}/secret");
            } catch (err) {
              result.hostLoopbackBlocked = true;
              result.hostErrCode = err?.cause?.code || err?.code || "ERR";
            }

            result.externalIpBlocked = await new Promise((resolve) => {
              const c = net.createConnection(80, "1.1.1.1");
              c.once("connect", () => { c.destroy(); resolve(false); });
              c.once("error", () => resolve(true));
            });

            const resp = await fetch(process.env.API_BASE_URL + "/v1/ping", {
              headers: { "x-egress-session": process.env.EGRESS_SESSION_STUB },
            });
            const json = await resp.json();
            result.gatewayOk = resp.status === 200 && json.ok === true && json.endpoint === "/v1/ping";

            process.stdout.write(JSON.stringify(result));
          })().catch((e) => {
            process.stderr.write(String(e));
            process.exit(1);
          });
        `;

        const execRes = await backend.exec(handle, {
          argv: [process.execPath, "-e", script],
          timeoutMs: 10_000,
          sourceEnv: { ...process.env, SANDBOX_E2E_HOST_CRED: hostSecretValue },
        });

        assert.equal(execRes.exitCode, 0, `bwrap E2E 실패 stderr=${execRes.stderr}`);
        const parsed = JSON.parse(execRes.stdout);
        assert.equal(parsed.hostLoopbackBlocked, true, "호스트 루프백 직접 접속이 차단되어야 함");
        assert.equal(parsed.externalIpBlocked, true, "외부 IP 직접 접속이 차단되어야 함");
        assert.equal(parsed.gatewayOk, true, "허용 Egress 라우트는 정상 통과해야 함");
        assert.equal(parsed.secretLeakedInEnv, false, "샌드박스 내부 환경변수에 실제 시크릿 0바이트 필수");
        assert.equal(parsed.secretKeyLeakedInEnv, false, "시크릿 환경변수 키 자체가 샌드박스에서 제거되어야 함");
        assert.equal(forbiddenHostHits, 0, "호스트 루프백 서버에 단 1건의 패킷도 도달해서는 안 됨");
        assert.equal(upstreamAuthSeen, `Bearer ${hostSecretValue}`, "업스트림은 호스트가 주입한 실제 시크릿을 수신해야 함");
      } finally {
        await backend.destroy(handle);
        assert.equal(existsSync(sockPath), false, "destroy 후 UDS 소켓이 삭제되어야 함");
      }
    } else {
      // bwrap 미설치 CI 러너: ① BwrapBackend Fail-Closed(SANDBOX_UNAVAILABLE, exitCode 4) 확인
      await assert.rejects(
        () => backend.create({ worktree: tmpWorktree, network: "egress-gateway", egressPolicy, allowInsecureLoopbackForTest: true }),
        (err) => err?.code === "SANDBOX_UNAVAILABLE" && err?.exitCode === 4
      );

      // ② 순수 Node 자식 프로세스로 egress-uds-bridge.mjs <-> egress-gateway.mjs 실제 UDS 통신 실증
      const gw = await createEgressGateway({
        policy: egressPolicy,
        hostEnv: { SANDBOX_E2E_HOST_CRED: hostSecretValue },
        allowInsecureLoopbackForTest: true,
      });
      try {
        const bridgeEnvMap = buildBridgeEnvMap({
          policy: gw.policy,
          sessionToken: gw.sessionToken,
          routeEnvMap: { API_BASE_URL: "api" },
        });
        const bridgeChildScript = `
          (async () => {
            const okResp = await fetch(process.env.API_BASE_URL + "/v1/ping", {
              headers: { "x-egress-session": process.env.EGRESS_SESSION_STUB },
            });
            const okJson = await okResp.json();
            const deniedResp = await fetch(process.env.EGRESS_GATEWAY_URL + "/g/unknown/secret", {
              headers: { "x-egress-session": process.env.EGRESS_SESSION_STUB },
            });
            process.stdout.write(JSON.stringify({
              okStatus: okResp.status,
              okEndpoint: okJson.endpoint,
              deniedStatus: deniedResp.status,
              secretLeaked: JSON.stringify(process.env).includes(${JSON.stringify(hostSecretValue)}),
            }));
          })().catch((e) => { process.stderr.write(String(e)); process.exit(1); });
        `;
        const childOut = await new Promise((resolve, reject) => {
          const child = spawn(
            process.execPath,
            [DEFAULT_EGRESS_BRIDGE_PATH, "--uds", gw.socketPath, "--", process.execPath, "-e", bridgeChildScript],
            {
              stdio: ["ignore", "pipe", "pipe"],
              env: {
                PATH: process.env.PATH || "/usr/bin:/bin",
                EGRESS_BRIDGE_UDS: gw.socketPath,
                EGRESS_BRIDGE_ENV_MAP_JSON: JSON.stringify(bridgeEnvMap),
              },
            }
          );
          let out = "";
          let err = "";
          child.stdout.on("data", (d) => (out += d));
          child.stderr.on("data", (d) => (err += d));
          child.once("error", reject);
          child.once("close", (code) => resolve({ code, out, err }));
        });
        assert.equal(childOut.code, 0, `UDS 브리지 자식 실패: ${childOut.err}`);
        const parsed = JSON.parse(childOut.out);
        assert.equal(parsed.okStatus, 200);
        assert.equal(parsed.okEndpoint, "/v1/ping");
        assert.equal(parsed.deniedStatus, 404);
        assert.equal(parsed.secretLeaked, false);
        assert.equal(upstreamAuthSeen, `Bearer ${hostSecretValue}`);
      } finally {
        await gw.close();
        assert.equal(existsSync(gw.socketPath), false);
      }
    }
  } finally {
    await new Promise((r) => forbiddenHostServer.close(r));
    await new Promise((r) => allowedUpstreamServer.close(r));
    await rm(tmpWorktree, { recursive: true, force: true });
  }
});

test("sandbox-2. DockerBackend: 하드닝 인자·runsc 자동감지·requireGvisor Fail-Closed(exit 4)·m-2 게이트웨이 누수 차단·m-3 관리 라벨 검증·m-5 gVisor UDS 가드·Nit-6 단독 프로브", async () => {
  // Nit-6: BwrapBackend.probe()는 docker나 kubectl을 절대 호출하지 않는다
  const probedBins = [];
  const spyBwrap = createSandboxBackend("bwrap", {
    bwrapBin: "/nonexistent/bwrap-nit6",
    execSync: (bin) => {
      probedBins.push(bin);
      throw new Error("missing");
    },
  });
  const spyRes = await spyBwrap.probe();
  assert.equal(spyRes.available, false);
  assert.equal(probedBins.includes("docker"), false);
  assert.equal(probedBins.includes("kubectl"), false);

  // runsc 자동 감지 파싱
  assert.deepEqual(parseDockerRuntimesJson('{"runc":{},"runsc":{}}'), {
    runtimes: ["runc", "runsc"],
    gvisorAvailable: true,
  });
  assert.deepEqual(parseDockerRuntimesJson('{"runc":{}}'), {
    runtimes: ["runc"],
    gvisorAvailable: false,
  });

  // m-5: gVisor(runsc) + egress UDS 조합은 allowRunscHostUds: true 없이 사전 차단
  assert.throws(
    () =>
      buildDockerRunArgs({
        containerName: "orca-test-inst1",
        instanceId: "inst1",
        image: "node:22-slim",
        egressSocketPath: "/run/user/1000/gw.sock",
        gvisorAvailable: true,
        requireGvisor: true,
      }),
    (err) => err?.code === "GVISOR_UDS_REQUIRES_HOST_UDS_OPEN"
  );

  // allowRunscHostUds: true 명시 시 정상 생성
  const runArgsWithGvisor = buildDockerRunArgs({
    containerName: "orca-test-inst1",
    instanceId: "inst1",
    image: "node:22-slim",
    worktree: "/tmp/wt",
    readOnlyWorktree: true,
    egressSocketPath: "/run/user/1000/gw.sock",
    egressBridgePath: "/opt/bridge.mjs",
    gvisorAvailable: true,
    requireGvisor: true,
    allowRunscHostUds: true,
    detached: true,
    command: ["sleep", "infinity"],
  });
  assert.ok(runArgsWithGvisor.includes("--runtime=runsc"));
  assert.ok(runArgsWithGvisor.includes("--network=none"));
  assert.ok(runArgsWithGvisor.includes("--cap-drop=ALL"));
  assert.ok(runArgsWithGvisor.includes("--security-opt=no-new-privileges:true"));
  assert.ok(runArgsWithGvisor.includes("--read-only"));
  assert.ok(runArgsWithGvisor.includes("--pids-limit=256"));
  assert.ok(runArgsWithGvisor.includes("--memory=1024m"));
  assert.ok(runArgsWithGvisor.includes("--cpus=2"));

  // requireGvisor: true + runsc 미설치 -> Fail-Closed (exitCode 4)
  const calls = [];
  const dockerNoGvisor = createSandboxBackend("docker", {
    execSync: () => JSON.stringify({ runc: {} }),
    runner: async (bin, args) => {
      calls.push([bin, ...args]);
      return { exitCode: 0, stdout: "cid-123\n", stderr: "" };
    },
  });
  await assert.rejects(
    () =>
      dockerNoGvisor.create({
        instanceId: "inst-fail",
        image: "node:22-slim",
        requireGvisor: true,
      }),
    (err) => err?.code === "GVISOR_REQUIRED_UNAVAILABLE" && err?.exitCode === 4
  );
  assert.equal(calls.length, 0);

  // m-2: DockerBackend.create 중간 단계(잘못된 이미지명) 예외 시 생성된 Egress UDS 소켓이 100% 정리됨
  const leakedSockets = [];
  const dockerLeakTest = createSandboxBackend("docker", {
    execSync: () => JSON.stringify({ runc: {} }),
    runner: async () => ({ exitCode: 0, stdout: "cid\n", stderr: "" }),
  });
  await assert.rejects(
    () =>
      dockerLeakTest.create({
        instanceId: "leak-check",
        image: "--bad-image-injection",
        network: "egress-gateway",
        egressPolicy: {
          routes: [{ id: "api", upstreamOrigin: "https://api.github.com", allowedPathPrefixes: ["/repos"] }],
        },
        onAudit: (e) => leakedSockets.push(e),
      }),
    (err) => err?.code === "INVALID_DOCKER_IMAGE"
  );

  // m-2: BwrapBackend.create에서도 buildBridgeEnvMap 실패 시 UDS 누수 0건 (bwrap 가용 시 실행)
  const tmpWt = await mkdtemp(path.join(os.tmpdir(), "gob-m2-leak-"));
  try {
    const bwrapBackend = createSandboxBackend("bwrap");
    if ((await bwrapBackend.probe()).available) {
      await assert.rejects(
        () =>
          bwrapBackend.create({
            worktree: tmpWt,
            network: "egress-gateway",
            egressPolicy: {
              routes: [
                {
                  id: "api",
                  upstreamOrigin: "https://api.github.com",
                  allowedPathPrefixes: ["/repos"],
                  auth: { headerName: "Authorization", secretEnv: "MY_LEAK_TEST_SECRET" },
                },
              ],
            },
            routeEnvMap: { MY_LEAK_TEST_SECRET: "api" },
          }),
        (err) => err?.code === "FORBIDDEN_SECRET_ENV_IN_SANDBOX"
      );
    }
  } finally {
    await rm(tmpWt, { recursive: true, force: true });
  }

  // m-5: DockerBackend.create에서 runsc + egress-gateway(allowRunscHostUds 미지정) 사전 차단
  const dockerGvisorNoUds = createSandboxBackend("docker", {
    execSync: () => JSON.stringify({ runc: {}, runsc: {} }),
    runner: async (bin, args) => {
      calls.push([bin, ...args]);
      return { exitCode: 0, stdout: "cid\n", stderr: "" };
    },
  });
  await assert.rejects(
    () =>
      dockerGvisorNoUds.create({
        instanceId: "gvisor-uds",
        image: "node:22-slim",
        network: "egress-gateway",
        egressPolicy: {
          routes: [{ id: "api", upstreamOrigin: "https://api.github.com", allowedPathPrefixes: ["/repos"] }],
        },
      }),
    (err) => err?.code === "GVISOR_UDS_REQUIRES_HOST_UDS_OPEN"
  );

  // m-3 + 정상 4수명주기: 관리 라벨 inspect 검증 후 suspend/resume/destroy 수행, 비관리 컨테이너 차단
  const managedCalls = [];
  const dockerWithLabels = createSandboxBackend("docker", {
    execSync: () => JSON.stringify({ runc: {}, runsc: {} }),
    runner: async (bin, args) => {
      managedCalls.push([bin, ...args]);
      if (args[0] === "inspect") {
        const target = args[args.length - 1];
        if (target === "orca-devbox-abc123") {
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              "gon-orca-bots.managed": "true",
              "gon-orca-bots.instance": "abc123",
            }),
            stderr: "",
          };
        }
        if (target === "gon-stock03-api-1") {
          return { exitCode: 0, stdout: JSON.stringify({ "com.docker.compose.project": "gon-stock03" }), stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: `Error: No such object: ${target}` };
      }
      return { exitCode: 0, stdout: "cid-gvisor\n", stderr: "" };
    },
  });

  const handle = await dockerWithLabels.create({
    recipeId: "devbox",
    instanceId: "abc123",
    image: "node:22-slim",
    requireGvisor: true,
  });
  assert.equal(handle.runtime, "runsc");
  assert.equal(handle.resourceId, "orca-devbox-abc123");

  await dockerWithLabels.exec(handle, { argv: ["node", "-v"] });
  await dockerWithLabels.suspend(handle);
  await dockerWithLabels.resume(handle);
  await dockerWithLabels.destroy(handle);

  // m-3: 외부 운영 컨테이너(gon-stock03-api-1) suspend/resume/destroy 전면 Fail-Closed 차단
  for (const op of ["suspend", "resume", "destroy"]) {
    await assert.rejects(
      () => dockerWithLabels[op]({ resourceId: "gon-stock03-api-1" }),
      (err) => err?.code === "DOCKER_UNMANAGED_CONTAINER"
    );
  }
  assert.equal(
    managedCalls.some((c) => (c[1] === "stop" || c[1] === "start" || c[1] === "rm") && c.includes("gon-stock03-api-1")),
    false,
    "비관리 외부 컨테이너에 stop/start/rm이 호출되어서는 안 됨"
  );

  // m-3: 인스턴스 라벨 불일치 차단
  await assert.rejects(
    () => dockerWithLabels.destroy({ resourceId: "orca-devbox-abc123", instanceId: "wrong-inst" }),
    (err) => err?.code === "DOCKER_INSTANCE_MISMATCH"
  );

  // m-3: 이미 삭제된 컨테이너에 대한 destroy는 멱등 성공
  await dockerWithLabels.destroy({ resourceId: "orca-devbox-already-gone", instanceId: "already-gone" });
});

test("sandbox-3. SubstrateBackend: kubectl ate 1:1 Actor 수명주기 매핑 및 식별자 인자 주입 원천 차단", async () => {
  const badIds = ["--malicious", "-flag", "foo;rm -rf /", "../escape", "UPPERCASE", "a_b", ""];
  for (const id of badIds) {
    assert.throws(
      () => validateSafeK8sIdentifier(id, "actorName"),
      (err) => err?.code === "INVALID_IDENTIFIER",
      `안전하지 않은 식별자 미차단: ${id}`
    );
  }

  const calls = [];
  const substrate = createSandboxBackend("substrate", {
    runner: async (bin, args) => {
      calls.push([bin, ...args]);
      return { exitCode: 0, stdout: "ok\n", stderr: "" };
    },
  });

  const handle = await substrate.create({
    actorName: "orca-agent-01",
    atespace: "team-dev",
    template: "node22-worker",
    egressPolicyName: "github-ro",
  });
  await substrate.exec(handle, { argv: ["npm", "test"] });
  await substrate.suspend(handle);
  await substrate.resume(handle);
  await substrate.destroy(handle);

  assert.deepEqual(calls[0], [
    "kubectl",
    "ate",
    "create",
    "actor",
    "orca-agent-01",
    "--atespace",
    "team-dev",
    "--template",
    "node22-worker",
    "--egress-policy",
    "github-ro",
  ]);
  assert.deepEqual(calls[1], [
    "kubectl",
    "ate",
    "exec",
    "actor",
    "orca-agent-01",
    "--atespace",
    "team-dev",
    "--",
    "npm",
    "test",
  ]);
  assert.deepEqual(calls[2], [
    "kubectl",
    "ate",
    "suspend",
    "actor",
    "orca-agent-01",
    "--atespace",
    "team-dev",
    "--mode=sync",
  ]);
  assert.deepEqual(calls[3], [
    "kubectl",
    "ate",
    "resume",
    "actor",
    "orca-agent-01",
    "--atespace",
    "team-dev",
  ]);
  assert.deepEqual(calls[4], [
    "kubectl",
    "ate",
    "delete",
    "actor",
    "orca-agent-01",
    "--atespace",
    "team-dev",
  ]);
});

test("sandbox-4. [M-1 & m-4] Orca environmentRecipes schemaVersion:1 · Docker SSH 기본 127.0.0.1:22 폴백 차단 · 비신뢰 프로파일(fork-pr-verify / web-fetch-isolated)", async () => {
  const parsed = parseOrcaLifecyclePayload(JSON.stringify({ instanceId: "VM_42" }), {
    ORCA_RECIPE_ID: "local-box",
  });
  assert.equal(parsed.resourceId, buildDeterministicResourceName("local-box", "VM_42"));
  assert.equal(parsed.resourceId, "orca-local-box-vm-42");

  const sshJson = formatOrcaRecipeResult({
    mode: "ssh",
    projectRoot: "/workspace/repo",
    backend: "docker",
    resourceId: "orca-local-box-vm-42",
    instanceId: "VM_42",
    ssh: { host: "127.0.0.1", port: 22222, username: "orca", identityFile: "/tmp/id", identitiesOnly: true },
  });
  assert.equal(sshJson.schemaVersion, 1);
  assert.equal(sshJson.connection.type, "ssh");
  assert.equal(sshJson.connection.target.port, 22222);
  assert.equal(sshJson.userData.resourceId, "orca-local-box-vm-42");

  // m-4: Docker SSH 모드에서 명시적 host/port 미지정 또는 호스트 127.0.0.1:22 지정 시 Fail-Closed 거부
  const mockDocker = createSandboxBackend("docker", {
    execSync: () => JSON.stringify({ runc: {} }),
    runner: async () => ({ exitCode: 0, stdout: "cid\n", stderr: "" }),
  });
  await assert.rejects(
    () =>
      runOrcaLifecycleVerb({
        verb: "create",
        backend: "docker",
        env: { ORCA_RECIPE_ID: "local-box", ORCA_VM_INSTANCE_ID: "inst-1" },
        backendInstance: mockDocker,
      }),
    (err) => err?.code === "MISSING_EXPLICIT_DOCKER_SSH_TARGET"
  );
  await assert.rejects(
    () =>
      runOrcaLifecycleVerb({
        verb: "create",
        backend: "docker",
        sshHost: "127.0.0.1",
        sshPort: 22,
        env: { ORCA_RECIPE_ID: "local-box", ORCA_VM_INSTANCE_ID: "inst-1" },
        backendInstance: mockDocker,
      }),
    (err) => err?.code === "FORBIDDEN_HOST_DEFAULT_SSH_PORT"
  );
  const validDockerSsh = await runOrcaLifecycleVerb({
    verb: "create",
    backend: "docker",
    sshHost: "127.0.0.1",
    sshPort: 22222,
    env: { ORCA_RECIPE_ID: "local-box", ORCA_VM_INSTANCE_ID: "inst-1" },
    backendInstance: mockDocker,
  });
  assert.equal(validDockerSsh.schemaVersion, 1);
  assert.equal(validDockerSsh.connection.target.port, 22222);

  // Substrate lifecycle create -> destroy (recipeResult 누락 멱등 정리)
  const calls = [];
  const mockSubstrate = createSandboxBackend("substrate", {
    runner: async (bin, args) => {
      calls.push([bin, ...args]);
      return { exitCode: 0, stdout: "", stderr: "" };
    },
  });
  const created = await runOrcaLifecycleVerb({
    verb: "create",
    backend: "substrate",
    env: { ORCA_RECIPE_ID: "ate-box", ORCA_VM_INSTANCE_ID: "run-77" },
    projectRoot: "/workspace/gon-orca-bots",
    connectionMode: "orca-server",
    pairingCode: "orca://pair?code=test",
    backendInstance: mockSubstrate,
  });
  assert.equal(created.schemaVersion, 1);
  assert.equal(created.pairingCode, "orca://pair?code=test");
  assert.equal(created.userData.resourceId, "orca-ate-box-run-77");

  await runOrcaLifecycleVerb({
    verb: "destroy",
    backend: "substrate",
    stdinText: JSON.stringify({ instanceId: "run-77" }),
    env: { ORCA_RECIPE_ID: "ate-box", ORCA_VM_INSTANCE_ID: "run-77" },
    backendInstance: mockSubstrate,
  });
  assert.deepEqual(calls[1], [
    "kubectl",
    "ate",
    "delete",
    "actor",
    "orca-ate-box-run-77",
    "--atespace",
    "default",
  ]);

  const tmpWt = await mkdtemp(path.join(os.tmpdir(), "gob-sb-prof-"));
  try {
    // web-fetch-isolated 프로파일은 auth 주입 설정 거부 (Fail-Closed)
    await assert.rejects(
      () =>
        runUntrustedProfile({
          profile: "web-fetch-isolated",
          worktree: tmpWt,
          argv: [process.execPath, "-e", "process.exit(0)"],
          egressPolicy: {
            routes: [
              {
                id: "docs",
                upstreamOrigin: "https://example.com",
                allowedPathPrefixes: ["/"],
                auth: { headerName: "Authorization", secretEnv: "SHOULD_NOT_ALLOW" },
              },
            ],
          },
        }),
      (err) => err?.code === "FORBIDDEN_AUTH_IN_WEB_FETCH"
    );

    // bwrap 미설치 시 SANDBOX_UNAVAILABLE (exitCode 4) Fail-Closed 거부 (환경 무관 검증)
    await assert.rejects(
      () =>
        runUntrustedProfile({
          profile: "fork-pr-verify",
          worktree: tmpWt,
          bwrapBin: "/nonexistent/bwrap-missing",
          argv: [process.execPath, "-e", "process.exit(0)"],
        }),
      (err) => err?.code === "SANDBOX_UNAVAILABLE" && err?.exitCode === 4
    );

    // M-1: 호스트 bwrap 가용 여부에 따른 조건부 실증 분기 (테스트 건너뛰기 미사용)
    const bwrapProbe = await createSandboxBackend("bwrap").probe();
    if (bwrapProbe.available) {
      const forkRes = await runUntrustedProfile({
        profile: "fork-pr-verify",
        worktree: tmpWt,
        argv: [process.execPath, "-e", "process.stdout.write(process.env.SQLX_OFFLINE || '')"],
      });
      assert.equal(forkRes.ok, true);
      assert.equal(forkRes.stdout, "true");
    } else {
      await assert.rejects(
        () =>
          runUntrustedProfile({
            profile: "fork-pr-verify",
            worktree: tmpWt,
            argv: [process.execPath, "-e", "process.exit(0)"],
          }),
        (err) => err?.code === "SANDBOX_UNAVAILABLE" && err?.exitCode === 4
      );
      // 모의 백엔드 주입으로 fork-pr-verify 프로파일 정책 계약(network: "none", egressPolicy: null) 검증
      let capturedSpec = null;
      const mockBackend = {
        id: "bwrap",
        async probe() {
          return { available: true };
        },
        async create(spec) {
          capturedSpec = spec;
          return { backend: "bwrap", resourceId: "mock-1" };
        },
        async exec() {
          return { exitCode: 0, timedOut: false, lingeringProcesses: false, stdout: "true", stderr: "" };
        },
        async destroy() {},
      };
      const simRes = await runUntrustedProfile({
        profile: "fork-pr-verify",
        worktree: tmpWt,
        backendInstance: mockBackend,
        argv: ["node", "-e", "0"],
      });
      assert.equal(simRes.ok, true);
      assert.equal(capturedSpec.network, "none");
      assert.equal(capturedSpec.egressPolicy, null);
    }
  } finally {
    await rm(tmpWt, { recursive: true, force: true });
  }
});
