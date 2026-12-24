#!/usr/bin/env node
/**
 * 격리 네트워크 네임스페이스(`bwrap --unshare-net` / `docker --network=none`) 내부용
 * 순수 Node 루프백(`127.0.0.1:0`) ↔ 호스트 Egress UDS(`/run/egress/gateway.sock`) TCP 브리지
 * (`src/egress-uds-bridge.mjs`).
 *
 * 특징:
 * - 외부 npm 의존성 0, `socat`/`slirp4netns`/`pasta` 불필요.
 * - 원시 TCP 바이트 스트림을 그대로 UDS로 중계하므로 `reverse_inject` HTTP와 `connect_allowlist`
 *   `CONNECT` 터널을 모두 투명하게 지원한다.
 * - 실제 자격증명을 단 1바이트도 알지 못하며, 자식 워커 종료 시 브리지 소켓을 즉시 정리한다.
 */

import { spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * 격리 네임스페이스 내부 루프백(`127.0.0.1:0`)을 호스트 바인드 UDS 소켓으로 중계하는
 * 경량 TCP 브리지를 시작한다.
 *
 * @param {string} udsPath - 샌드박스 내부에 바인드된 게이트웨이 UDS 경로
 * @param {{ host?: string, port?: number }} [options]
 * @returns {Promise<{ host: string, port: number, close: () => Promise<void> }>}
 */
export async function startUdsTcpBridge(udsPath, options = {}) {
  if (typeof udsPath !== "string" || !udsPath.trim()) {
    throw new Error("startUdsTcpBridge: 유효한 UDS 소켓 경로가 필요합니다.");
  }

  const bindHost = options.host || "127.0.0.1";
  const bindPort = typeof options.port === "number" ? options.port : 0;
  /** @type {Set<net.Socket>} */
  const sockets = new Set();

  const server = net.createServer((clientSock) => {
    sockets.add(clientSock);
    const udsSock = net.createConnection({ path: udsPath });
    sockets.add(udsSock);

    const tearDown = () => {
      if (!clientSock.destroyed) clientSock.destroy();
      if (!udsSock.destroyed) udsSock.destroy();
    };

    clientSock.pipe(udsSock);
    udsSock.pipe(clientSock);

    clientSock.once("error", tearDown);
    udsSock.once("error", tearDown);
    clientSock.once("close", () => {
      sockets.delete(clientSock);
      if (!udsSock.destroyed) udsSock.destroy();
    });
    udsSock.once("close", () => {
      sockets.delete(udsSock);
      if (!clientSock.destroyed) clientSock.destroy();
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(bindPort, bindHost, () => {
      server.off("error", reject);
      resolve(undefined);
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : bindPort;

  const close = async () => {
    for (const sock of sockets) {
      try {
        sock.destroy();
      } catch {
        // 무시
      }
    }
    sockets.clear();
    await new Promise((resolve) => {
      try {
        server.close(() => resolve(undefined));
      } catch {
        resolve(undefined);
      }
    });
  };

  return { host: bindHost, port: actualPort, close };
}

/**
 * 브리지 래퍼 CLI 진입점.
 * 사용법: `node /run/egress/bridge.mjs [--uds /run/egress/gateway.sock] -- <cmd> [args...]`
 *
 * 환경변수 계약(비비밀 wiring 전용):
 * - `EGRESS_BRIDGE_UDS`: UDS 경로 (기본 `/run/egress/gateway.sock`)
 * - `EGRESS_BRIDGE_ENV_MAP_JSON`: `{ "GITHUB_API_URL": "http://127.0.0.1:{PORT}/g/github", ... }`
 *   `{PORT}` 치환자만 실제 리슨 포트로 대체하고 내부 `EGRESS_BRIDGE_*` 변수는 자식에게 전달 전 제거한다.
 */
async function main() {
  const argv = process.argv.slice(2);
  let udsPath = process.env.EGRESS_BRIDGE_UDS || "/run/egress/gateway.sock";
  let sepIdx = argv.indexOf("--");

  const flagSlice = sepIdx === -1 ? argv : argv.slice(0, sepIdx);
  for (let i = 0; i < flagSlice.length; i += 1) {
    if (flagSlice[i] === "--uds" && flagSlice[i + 1]) {
      udsPath = flagSlice[i + 1];
      i += 1;
    }
  }

  const targetArgv = sepIdx === -1 ? [] : argv.slice(sepIdx + 1);
  if (targetArgv.length === 0) {
    process.stderr.write("egress-uds-bridge: '-- <cmd> [args...]' 실행 대상이 필요합니다.\n");
    process.exit(2);
  }

  const bridge = await startUdsTcpBridge(udsPath);
  const childEnv = { ...process.env };
  const rawEnvMap = childEnv.EGRESS_BRIDGE_ENV_MAP_JSON || "";
  delete childEnv.EGRESS_BRIDGE_UDS;
  delete childEnv.EGRESS_BRIDGE_ENV_MAP_JSON;

  childEnv.EGRESS_GATEWAY_URL = `http://${bridge.host}:${bridge.port}`;
  if (rawEnvMap) {
    try {
      const parsed = JSON.parse(rawEnvMap);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof k === "string" && typeof v === "string") {
            childEnv[k] = v.replaceAll("{PORT}", String(bridge.port));
          }
        }
      }
    } catch {
      await bridge.close();
      process.stderr.write("egress-uds-bridge: EGRESS_BRIDGE_ENV_MAP_JSON 파싱 실패\n");
      process.exit(2);
    }
  }

  const child = spawn(targetArgv[0], targetArgv.slice(1), {
    stdio: "inherit",
    shell: false,
    env: childEnv,
  });

  const forwardSignal = (sig) => {
    try {
      child.kill(sig);
    } catch {
      // 무시
    }
  };
  process.on("SIGTERM", () => forwardSignal("SIGTERM"));
  process.on("SIGINT", () => forwardSignal("SIGINT"));

  const exitStatus = await new Promise((resolve) => {
    child.once("error", (err) => {
      process.stderr.write(`egress-uds-bridge: 자식 실행 실패: ${err.message}\n`);
      resolve({ code: 127, signal: null });
    });
    child.once("close", (code, signal) => {
      resolve({ code, signal });
    });
  });

  await bridge.close();

  if (exitStatus.signal) {
    process.exit(128);
  }
  process.exit(typeof exitStatus.code === "number" ? exitStatus.code : 1);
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
    process.stderr.write(`egress-uds-bridge 오류: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
