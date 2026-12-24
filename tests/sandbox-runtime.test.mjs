import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { runOrcaLifecycleVerb, runUntrustedProfile } from "../src/sandbox-exec.mjs";
import {
  buildDeterministicResourceName,
  buildDockerRunArgs,
  createSandboxBackend,
  detectSandboxBackends,
  formatOrcaRecipeResult,
  parseDockerRuntimesJson,
  parseOrcaLifecyclePayload,
  validateSafeK8sIdentifier,
} from "../src/sandbox-runtime.mjs";

test("sandbox-1. [E2E 실증] bwrap --unshare-net + UDS 브리지: 호스트 미허용 루프백(4303/4304 모사)은 ECONNREFUSED 차단되고 허용 게이트웨이 라우트만 시크릿 0바이트로 통과", async () => {
  const probe = detectSandboxBackends();
  assert.equal(probe.bwrap.available, true, `로컬 호스트 bwrap --unshare-net 가용 필수: ${probe.bwrap.reason}`);

  const tmpWorktree = await mkdtemp(path.join(os.tmpdir(), "gob-sb-e2e-"));
  const hostSecretValue = "E2E_BWRAP_HOST_ONLY_SECRET_999";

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

  const backend = createSandboxBackend("bwrap");
  const handle = await backend.create({
    worktree: tmpWorktree,
    readOnlyWorktree: true,
    network: "egress-gateway",
    egressPolicy: {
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
    },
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

        // 1) 호스트 루프백 미허용 포트 직접 접속 시도 -> 커널 --unshare-net 차단 검증
        try {
          await fetch("http://127.0.0.1:${forbiddenPort}/secret");
        } catch (err) {
          result.hostLoopbackBlocked = true;
          result.hostErrCode = err?.cause?.code || err?.code || "ERR";
        }

        // 2) 외부 공인 IP 직접 TCP 접속 시도 -> ENETUNREACH 차단 검증
        result.externalIpBlocked = await new Promise((resolve) => {
          const c = net.createConnection(80, "1.1.1.1");
          c.once("connect", () => { c.destroy(); resolve(false); });
          c.once("error", () => resolve(true));
        });

        // 3) 허용 게이트웨이 라우트 호출 (워커는 스텁 토큰만 전달)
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
    await new Promise((r) => forbiddenHostServer.close(r));
    await new Promise((r) => allowedUpstreamServer.close(r));
    await rm(tmpWorktree, { recursive: true, force: true });
  }
});

test("sandbox-2. DockerBackend: 하드닝 인자 강제, runsc 자동 감지, requireGvisor Fail-Closed(exit 4), 4수명주기(create/suspend/resume/destroy) 목업 검증", async () => {
  // runsc 자동 감지 파싱
  assert.deepEqual(parseDockerRuntimesJson('{"runc":{},"runsc":{}}'), {
    runtimes: ["runc", "runsc"],
    gvisorAvailable: true,
  });
  assert.deepEqual(parseDockerRuntimesJson('{"runc":{}}'), {
    runtimes: ["runc"],
    gvisorAvailable: false,
  });

  // buildDockerRunArgs 하드닝 인자 검증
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

  // 정상 4수명주기 (create -> exec -> suspend -> resume -> destroy)
  const dockerWithGvisor = createSandboxBackend("docker", {
    execSync: () => JSON.stringify({ runc: {}, runsc: {} }),
    runner: async (bin, args) => {
      calls.push([bin, ...args]);
      return { exitCode: 0, stdout: "cid-gvisor\n", stderr: "" };
    },
  });
  const handle = await dockerWithGvisor.create({
    recipeId: "devbox",
    instanceId: "abc123",
    image: "node:22-slim",
    requireGvisor: true,
  });
  assert.equal(handle.runtime, "runsc");
  assert.equal(handle.resourceId, "orca-devbox-abc123");

  await dockerWithGvisor.exec(handle, { argv: ["node", "-v"] });
  await dockerWithGvisor.suspend(handle);
  await dockerWithGvisor.resume(handle);
  await dockerWithGvisor.destroy(handle);

  assert.equal(calls[0][1], "run");
  assert.ok(calls[0].includes("--runtime=runsc"));
  assert.deepEqual(calls[1], ["docker", "exec", "orca-devbox-abc123", "node", "-v"]);
  assert.deepEqual(calls[2], ["docker", "stop", "-t", "10", "orca-devbox-abc123"]);
  assert.deepEqual(calls[3], ["docker", "start", "orca-devbox-abc123"]);
  assert.deepEqual(calls[4], ["docker", "rm", "-f", "orca-devbox-abc123"]);
});

test("sandbox-3. SubstrateBackend: kubectl ate 1:1 Actor 수명주기 매핑 및 식별자 인자 주입 원천 차단", async () => {
  // 식별자 인자 주입 차단 검증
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

test("sandbox-4. Orca environmentRecipes schemaVersion:1 계약 · recipeResult 누락 시 멱등 destroy · 비신뢰 프로파일(fork-pr-verify / web-fetch-isolated)", async () => {
  // recipeResult가 없는 실패 create 후 destroy 페이로드에서도 결정론 resourceId 복원
  const parsed = parseOrcaLifecyclePayload(JSON.stringify({ instanceId: "VM_42" }), {
    ORCA_RECIPE_ID: "local-box",
  });
  assert.equal(parsed.resourceId, buildDeterministicResourceName("local-box", "VM_42"));
  assert.equal(parsed.resourceId, "orca-local-box-vm-42");

  // SSH / Orca-server schemaVersion: 1 JSON 계약 검증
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

  // recipeResult 누락 stdin으로 destroy 호출해도 동일 결정론 이름 삭제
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

  // web-fetch-isolated 프로파일은 auth 주입 설정 거부 (Fail-Closed)
  const tmpWt = await mkdtemp(path.join(os.tmpdir(), "gob-sb-prof-"));
  try {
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

    // fork-pr-verify 오프라인 실행 실증
    const forkRes = await runUntrustedProfile({
      profile: "fork-pr-verify",
      worktree: tmpWt,
      argv: [process.execPath, "-e", "process.stdout.write(process.env.SQLX_OFFLINE || '')"],
    });
    assert.equal(forkRes.ok, true);
    assert.equal(forkRes.stdout, "true");
  } finally {
    await rm(tmpWt, { recursive: true, force: true });
  }
});
