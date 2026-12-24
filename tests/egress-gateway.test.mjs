import assert from "node:assert/strict";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createEgressGateway,
  createPinnedSafeLookup,
  extractForbiddenSecretEnvNames,
  isForbiddenHostname,
  isForbiddenIpAddress,
  parseAndValidateReverseTarget,
  resolvePinnedSafeIp,
  validateEgressPolicy,
  validateRawRequestHeaders,
} from "../src/egress-gateway.mjs";
import { sanitizeEnvForSandbox } from "../src/sandbox-runtime.mjs";

/**
 * UDS 소켓에 단발 HTTP 요청을 보내고 상태 코드·헤더·본문을 수집한다.
 * @param {string} socketPath
 * @param {{ method?: string, path: string, headers?: Record<string, string>, body?: string }} reqSpec
 */
function udsHttpRequest(socketPath, reqSpec) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath,
        method: reqSpec.method || "GET",
        path: reqSpec.path,
        headers: reqSpec.headers || {},
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    if (reqSpec.body) req.write(reqSpec.body);
    req.end();
  });
}

/**
 * UDS 소켓에 원시 바이트를 직접 기록하고 첫 응답 라인/전체를 수집한다(스머글링·CONNECT 검증용).
 * @param {string} socketPath
 * @param {string} rawPayload
 */
function udsRawExchange(socketPath, rawPayload) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ path: socketPath });
    const chunks = [];
    sock.on("connect", () => sock.write(rawPayload));
    sock.on("data", (c) => chunks.push(c));
    sock.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    sock.on("close", () => resolve(Buffer.concat(chunks).toString("utf8")));
    sock.on("error", reject);
    setTimeout(() => {
      sock.destroy();
      resolve(Buffer.concat(chunks).toString("utf8"));
    }, 2000);
  });
}

test("egress-1. isForbiddenIpAddress · isForbiddenHostname 전 대역(RFC1918·Tailscale 100.x·4303/4304 루프백·192.168.0.5·IPv6 mapped/hex/NAT64/6to4/ULA/zoneId) Fail-Closed 차단", () => {
  const forbiddenIps = [
    // IPv4
    "0.0.0.0",
    "0.255.255.255",
    "10.0.0.1",
    "10.255.255.254",
    "100.64.0.1",
    "100.100.100.100",
    "100.127.255.254",
    "127.0.0.1",
    "127.0.0.53",
    "127.255.255.254",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.254",
    "192.0.0.1",
    "192.0.2.1",
    "192.168.0.5",
    "192.168.255.254",
    "198.18.0.1",
    "198.19.255.254",
    "198.51.100.1",
    "203.0.113.1",
    "224.0.0.1",
    "240.0.0.1",
    "255.255.255.255",
    // IPv6 & embedded IPv4
    "::",
    "::1",
    "fe80::1%eth0",
    "::1%lo",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:7f00:0001",
    "::ffff:192.168.0.5",
    "::ffff:c0a8:0005",
    "::ffff:100.64.0.1",
    "::ffff:0:127.0.0.1",
    "::ffff:0:192.168.0.5",
    "64:ff9b::127.0.0.1",
    "64:ff9b::192.168.0.5",
    "64:ff9b::7f00:1",
    "64:ff9b:1::1",
    "100::1",
    "2001::1",
    "2001:db8::1",
    "2002:c0a8:0005::1",
    "2002:7f00:0001::1",
    "2002:6440:0001::1",
    "fc00::1",
    "fd12:3456:789a::1",
    "fe80::1",
    "fec0::1",
    "ff02::1",
    // 비표준·파싱불가 입력 (Fail-Closed)
    "0177.0.0.1",
    "0x7f000001",
    "2130706433",
    "127.1",
    "",
    "not-an-ip",
    "127.0.0.1:4304",
    null,
    undefined,
  ];
  for (const ip of forbiddenIps) {
    assert.equal(isForbiddenIpAddress(ip), true, `금지 IP 미차단: ${String(ip)}`);
  }

  const allowedPublicIps = [
    "1.1.1.1",
    "8.8.8.8",
    "93.184.216.34",
    "140.82.121.6",
    "2606:2800:220:1:248:1893:25c8:1946",
    "::ffff:93.184.216.34",
    "64:ff9b::93.184.216.34",
    "2002:5db8:d822::1",
  ];
  for (const ip of allowedPublicIps) {
    assert.equal(isForbiddenIpAddress(ip), false, `공인 IP 오차단: ${ip}`);
  }

  const forbiddenHosts = [
    "localhost",
    "sub.localhost",
    "homeserver.local",
    "db.internal",
    "router.home.arpa",
    "127.0.0.1",
    "192.168.0.5",
    "[::1]",
    "0177.0.0.1",
    "0x7f.0.0.1",
    "0x7f000001",
    "2130706433",
    "127.1",
    "redis",
    "",
    "*.github.com",
  ];
  for (const host of forbiddenHosts) {
    assert.equal(isForbiddenHostname(host), true, `금지 호스트 미차단: ${host}`);
  }
  assert.equal(isForbiddenHostname("api.github.com"), false);
  assert.equal(isForbiddenHostname("generativelanguage.googleapis.com"), false);
});

test("egress-2. DNS Rebinding 단일 해석 피닝 및 혼합 레코드([공인, 사설/루프백]) 전수 차단", async () => {
  // 혼합 레코드 중 단 1개라도 금지 IP(192.168.0.5 / 127.0.0.1 / 100.64.0.1 / ::ffff:7f00:1)가 있으면 전체 거부
  for (const badIp of ["192.168.0.5", "127.0.0.1", "100.64.0.1", "::ffff:7f00:1"]) {
    await assert.rejects(
      () =>
        resolvePinnedSafeIp("api.example.com", {
          resolver: async () => [
            { address: "93.184.216.34", family: 4 },
            { address: badIp, family: badIp.includes(":") ? 6 : 4 },
          ],
        }),
      (err) => err?.code === "EGRESS_FORBIDDEN_IP"
    );
  }

  // 빈 DNS 응답 Fail-Closed
  await assert.rejects(
    () => resolvePinnedSafeIp("api.example.com", { resolver: async () => [] }),
    (err) => err?.code === "EGRESS_DNS_EMPTY"
  );

  // DNS Rebinding 시뮬레이션: 1차 조회는 공인 IP, 2차 조회는 127.0.0.1을 반환하도록 구성 -> 단일 피닝 훅은 정확히 1회만 호출
  let calls = 0;
  const lookup = createPinnedSafeLookup({
    resolver: async () => {
      calls += 1;
      return calls === 1
        ? [{ address: "93.184.216.34", family: 4 }]
        : [{ address: "127.0.0.1", family: 4 }];
    },
  });

  const first = await new Promise((resolve, reject) => {
    lookup("rebind.example.com", { all: false }, (err, address, family) => {
      if (err) reject(err);
      else resolve({ address, family });
    });
  });
  assert.deepEqual(first, { address: "93.184.216.34", family: 4 });
  assert.equal(calls, 1);

  // 두 번째 독립 요청 시점에 127.0.0.1로 리바인드되면 즉시 EGRESS_FORBIDDEN_IP 차단
  await assert.rejects(
    () =>
      new Promise((resolve, reject) => {
        lookup("rebind.example.com", { all: true }, (err, list) => {
          if (err) reject(err);
          else resolve(list);
        });
      }),
    (err) => err?.code === "EGRESS_FORBIDDEN_IP"
  );
});

test("egress-3. reverse_inject 모드: 호스트 전용 시크릿 주입, 인바운드 헤더 스크러빙, 30x Redirect 차단, 경로순회/스머글링 차단, 감사 로그 0바이트 시크릿 및 UDS 0700/0600 정리", async () => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "gob-egress-t3-"));
  const auditPath = path.join(tmpDir, "egress-audit.jsonl");
  const realSecret = "HOST_ONLY_TOP_SECRET_TOKEN_XYZ987";

  /** @type {Array<{ url: string, method: string, headers: Record<string, any> }>} */
  const observedUpstream = [];
  let attackerHits = 0;

  // 공격자 리다이렉트 대상 목업 서버 (절대 1건도 수신되어서는 안 됨)
  const attackerServer = http.createServer((_req, res) => {
    attackerHits += 1;
    res.writeHead(200);
    res.end("stolen");
  });
  await new Promise((r) => attackerServer.listen(0, "127.0.0.1", r));
  const attackerPort = /** @type {net.AddressInfo} */ (attackerServer.address()).port;

  // 허용 업스트림 목업 서버
  const upstreamServer = http.createServer((req, res) => {
    observedUpstream.push({
      url: req.url || "",
      method: req.method || "",
      headers: { ...req.headers },
    });
    if ((req.url || "").startsWith("/repos/krdn/redirect")) {
      res.writeHead(302, { location: `http://127.0.0.1:${attackerPort}/steal` });
      res.end();
      return;
    }
    res.writeHead(200, {
      "content-type": "application/json",
      "set-cookie": "session=should-be-stripped",
    });
    res.end(JSON.stringify({ ok: true, gotAuth: req.headers.authorization === `Bearer ${realSecret}` }));
  });
  await new Promise((r) => upstreamServer.listen(0, "127.0.0.1", r));
  const upstreamPort = /** @type {net.AddressInfo} */ (upstreamServer.address()).port;

  // 프로덕션 검증: HTTP 또는 금지 호스트·운영 포트(4303/4304) 정책은 기본 Fail-Closed 거부
  assert.throws(
    () =>
      validateEgressPolicy({
        routes: [{ id: "bad1", upstreamOrigin: "http://api.github.com", allowedPathPrefixes: ["/"] }],
      }),
    (err) => err?.code === "FORBIDDEN_EGRESS_PROTOCOL"
  );
  assert.throws(
    () =>
      validateEgressPolicy({
        routes: [{ id: "bad2", upstreamOrigin: "https://192.168.0.5", allowedPathPrefixes: ["/"] }],
      }),
    (err) => err?.code === "FORBIDDEN_EGRESS_HOST"
  );
  assert.throws(
    () =>
      validateEgressPolicy({
        routes: [{ id: "bad3", upstreamOrigin: "https://api.github.com:4304", allowedPathPrefixes: ["/"] }],
      }),
    (err) => err?.code === "FORBIDDEN_EGRESS_PORT"
  );

  const policy = {
    routes: [
      {
        id: "github",
        upstreamOrigin: `http://127.0.0.1:${upstreamPort}`,
        allowedMethods: ["GET", "POST"],
        allowedPathPrefixes: ["/repos/krdn"],
        auth: {
          headerName: "Authorization",
          prefix: "Bearer ",
          secretEnv: "CUSTOM_GH_CRED_HANDLE",
        },
      },
    ],
  };

  // 시크릿 env 이름 추출 및 샌드박스 유입 차단 검증
  assert.deepEqual(extractForbiddenSecretEnvNames(policy), ["CUSTOM_GH_CRED_HANDLE"]);
  assert.throws(
    () =>
      sanitizeEnvForSandbox({
        sourceEnv: { PATH: "/usr/bin", CUSTOM_GH_CRED_HANDLE: realSecret },
        passEnv: ["CUSTOM_GH_CRED_HANDLE"],
        egressPolicy: policy,
      }),
    (err) => err?.code === "FORBIDDEN_SECRET_ENV_IN_SANDBOX"
  );

  const gw = await createEgressGateway({
    policy,
    hostEnv: { CUSTOM_GH_CRED_HANDLE: realSecret },
    auditLogPath: auditPath,
    allowInsecureLoopbackForTest: true,
  });

  try {
    // UDS 디렉터리 0700 · 소켓 파일 0600 권한 검증
    assert.equal(statSync(gw.socketDir).mode & 0o777, 0o700);
    assert.equal(statSync(gw.socketPath).mode & 0o777, 0o600);

    // 1) 정상 요청 + 스푸핑 헤더 제거 + 호스트 시크릿 주입 + set-cookie 제거 검증
    const okRes = await udsHttpRequest(gw.socketPath, {
      method: "GET",
      path: "/g/github/repos/krdn/gon-orca-bots?secret_query=hidden",
      headers: {
        "x-egress-session": gw.sessionToken,
        authorization: "Bearer ATTACKER_SPOOFED",
        cookie: "evil=1",
        "x-api-key": "fake-key",
        "x-forwarded-for": "10.0.0.99",
      },
    });
    assert.equal(okRes.statusCode, 200);
    assert.equal(JSON.parse(okRes.body).gotAuth, true);
    assert.equal(okRes.headers["set-cookie"], undefined);
    assert.equal(observedUpstream.length, 1);
    assert.equal(observedUpstream[0].headers.authorization, `Bearer ${realSecret}`);
    assert.equal(observedUpstream[0].headers.cookie, undefined);
    assert.equal(observedUpstream[0].headers["x-api-key"], undefined);
    assert.equal(observedUpstream[0].headers["x-forwarded-for"], undefined);

    // 2) 세션 토큰 누락·불일치 -> 403
    const badTok = await udsHttpRequest(gw.socketPath, {
      method: "GET",
      path: "/g/github/repos/krdn/gon-orca-bots",
      headers: { "x-egress-session": "wrong-stub" },
    });
    assert.equal(badTok.statusCode, 403);
    assert.equal(JSON.parse(badTok.body).error, "EGRESS_INVALID_SESSION_TOKEN");

    // 3) 허용 메서드 외(DELETE) -> 405, 접두어 경계 우회(/repos/krdn-evil) -> 403
    const badMethod = await udsHttpRequest(gw.socketPath, {
      method: "DELETE",
      path: "/g/github/repos/krdn/gon-orca-bots",
      headers: { "x-egress-session": gw.sessionToken },
    });
    assert.equal(badMethod.statusCode, 405);

    const badPrefix = await udsHttpRequest(gw.socketPath, {
      method: "GET",
      path: "/g/github/repos/krdn-evil/steal",
      headers: { "x-egress-session": gw.sessionToken },
    });
    assert.equal(badPrefix.statusCode, 403);
    assert.equal(JSON.parse(badPrefix.body).error, "EGRESS_PATH_FORBIDDEN");

    // 4) 302 교차 오리진 리다이렉트 차단 (공격자 서버 요청 0건!)
    const redirRes = await udsHttpRequest(gw.socketPath, {
      method: "GET",
      path: "/g/github/repos/krdn/redirect",
      headers: { "x-egress-session": gw.sessionToken },
    });
    assert.equal(redirRes.statusCode, 502);
    assert.equal(JSON.parse(redirRes.body).error, "EGRESS_REDIRECT_BLOCKED");
    assert.equal(attackerHits, 0);

    // 5) 경로 순회·인코딩 우회·userinfo(@)·NUL 전면 차단
    const traversalPaths = [
      "/g/github/repos/krdn/../../admin",
      "/g/github/repos/krdn/%2e%2e/admin",
      "/g/github/repos/krdn/.%2e/admin",
      "/g/github/repos/krdn/%2fadmin",
      "/g/github/repos/krdn/%5cadmin",
      "/g/github/repos/krdn/a\\b",
      "/g/github/repos/krdn/a@evil.com",
      "/g/github/repos/krdn/a%00b",
    ];
    for (const p of traversalPaths) {
      const r = await udsHttpRequest(gw.socketPath, {
        method: "GET",
        path: p,
        headers: { "x-egress-session": gw.sessionToken },
      });
      assert.equal(r.statusCode, 400, `경로 순회 미차단: ${p} -> ${r.statusCode}`);
    }

    // 6) HTTP 스머글링 검증 (rawHeaders 단위 + 실소켓 CL+TE 전송)
    assert.equal(
      validateRawRequestHeaders(["Content-Length", "5", "Transfer-Encoding", "chunked"]).ok,
      false
    );
    assert.equal(
      validateRawRequestHeaders(["Content-Length", "5", "Content-Length", "10"]).ok,
      false
    );
    assert.equal(validateRawRequestHeaders(["Content-Length", "+5"]).ok, false);

    const smuggleRaw = await udsRawExchange(
      gw.socketPath,
      `POST /g/github/repos/krdn/test HTTP/1.1\r\nHost: localhost\r\nX-Egress-Session: ${gw.sessionToken}\r\nContent-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n`
    );
    assert.match(smuggleRaw, /^HTTP\/1\.1 400 /);

    // 7) 감사 로그 무비밀·무쿼리 검증
    const auditRaw = readFileSync(auditPath, "utf8");
    assert.equal(auditRaw.includes(realSecret), false, "감사 로그에 시크릿이 유출되어서는 안 됨");
    assert.equal(auditRaw.includes("secret_query"), false, "감사 로그에 쿼리 문자열이 기록되어서는 안 됨");
    const lines = auditRaw.trim().split("\n").map((l) => JSON.parse(l));
    assert.ok(lines.length >= 5);
    assert.ok(lines.some((e) => e.blockedReason === "EGRESS_REDIRECT_BLOCKED"));
  } finally {
    await gw.close();
    await new Promise((r) => upstreamServer.close(r));
    await new Promise((r) => attackerServer.close(r));
    // close() 후 UDS 소켓 및 디렉터리 완전 삭제 확인
    assert.equal(existsSync(gw.socketPath), false);
    assert.equal(existsSync(gw.socketDir), false);
    await rm(tmpDir, { recursive: true, force: true });
  }
});

test("egress-4. connect_allowlist 모드: 미허용 호스트·포트(127.0.0.1:4304 등) 403 차단 및 허용 대상 비-MITM 터널링", async () => {
  // 테스트용 로컬 에코 TCP 서버 (허용 대상 시뮬레이션)
  const echoServer = net.createServer((sock) => {
    sock.on("data", (d) => {
      sock.write(`ECHO:${d.toString("utf8")}`);
      sock.end();
    });
  });
  await new Promise((r) => echoServer.listen(0, "127.0.0.1", r));
  const echoPort = /** @type {net.AddressInfo} */ (echoServer.address()).port;

  const gw = await createEgressGateway({
    policy: {
      allowedConnectHosts: [{ host: "127.0.0.1", ports: [echoPort] }],
      allowedConnectPorts: [echoPort],
    },
    allowInsecureLoopbackForTest: true,
  });

  try {
    // 1) 미허용 포트(4304) 차단
    const deniedPort = await udsRawExchange(
      gw.socketPath,
      "CONNECT 127.0.0.1:4304 HTTP/1.1\r\nHost: 127.0.0.1:4304\r\n\r\n"
    );
    assert.match(deniedPort, /^HTTP\/1\.1 403 Forbidden/);

    // 2) 미허용 호스트(192.168.0.5:443, evil.example:443) 차단
    const deniedLan = await udsRawExchange(
      gw.socketPath,
      "CONNECT 192.168.0.5:443 HTTP/1.1\r\nHost: 192.168.0.5:443\r\n\r\n"
    );
    assert.match(deniedLan, /^HTTP\/1\.1 403 Forbidden/);

    const deniedExt = await udsRawExchange(
      gw.socketPath,
      "CONNECT evil.example:443 HTTP/1.1\r\nHost: evil.example:443\r\n\r\n"
    );
    assert.match(deniedExt, /^HTTP\/1\.1 403 Forbidden/);

    // 3) 허용 호스트·포트 정상 터널 수립 및 양방향 파이프 확인
    const tunnelOut = await new Promise((resolve, reject) => {
      const sock = net.createConnection({ path: gw.socketPath });
      let buf = "";
      let established = false;
      sock.on("connect", () => {
        sock.write(`CONNECT 127.0.0.1:${echoPort} HTTP/1.1\r\nHost: 127.0.0.1:${echoPort}\r\n\r\n`);
      });
      sock.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        if (!established && buf.includes("\r\n\r\n")) {
          established = true;
          sock.write("PING_TUNNEL");
        }
      });
      sock.on("end", () => resolve(buf));
      sock.on("error", reject);
    });
    assert.match(tunnelOut, /^HTTP\/1\.1 200 Connection Established/);
    assert.ok(tunnelOut.includes("ECHO:PING_TUNNEL"));
  } finally {
    await gw.close();
    await new Promise((r) => echoServer.close(r));
  }
});

test("egress-5. parseAndValidateReverseTarget 순수 경계 단위 검증", () => {
  const pol = validateEgressPolicy({
    routes: [
      {
        id: "gh",
        upstreamOrigin: "https://api.github.com",
        allowedPathPrefixes: ["/repos/krdn/gon-orca-bots"],
      },
    ],
  });
  const map = new Map(pol.routes.map((r) => [r.id, r]));

  const okExact = parseAndValidateReverseTarget("/g/gh/repos/krdn/gon-orca-bots", map);
  assert.equal(okExact.ok, true);

  const okSub = parseAndValidateReverseTarget("/g/gh/repos/krdn/gon-orca-bots/pulls?state=open", map);
  assert.equal(okSub.ok, true);

  // 접두어 부분 일치 공격 차단 (/repos/krdn/gon-orca-bots-evil)
  const badSibling = parseAndValidateReverseTarget("/g/gh/repos/krdn/gon-orca-bots-evil/pulls", map);
  assert.equal(badSibling.ok, false);
  assert.equal(badSibling.statusCode, 403);
});

test("egress-6. [R2 Nit-1 & Nit-2] auth 라우트 시 requireSessionToken:false 강제 무시(true 유지) 및 slow-drip 전체 요청 하드 데드라인 차단", async () => {
  // Nit-1: auth 라우트가 존재하면 requireSessionToken: false를 지정해도 강제 true 유지
  const forcedPolicy = validateEgressPolicy({
    requireSessionToken: false,
    routes: [
      {
        id: "sec",
        upstreamOrigin: "https://api.github.com",
        allowedPathPrefixes: ["/repos"],
        auth: { headerName: "Authorization", prefix: "Bearer ", secretEnv: "HOST_ONLY_TEST_TOK" },
      },
    ],
  });
  assert.equal(forcedPolicy.requireSessionToken, true);

  // Nit-2: slow-drip 업스트림 응답(50ms마다 1바이트씩 지속 송신)이 유휴 타임아웃을 우회하려 해도
  // 요청 전체 하드 데드라인(timeoutMs: 150ms)에 도달하면 강제 종료 검증
  /** @type {Set<ReturnType<typeof setInterval>>} */
  const timers = new Set();
  const slowDripServer = http.createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain" });
    res.write("s");
    const iv = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) {
        res.write("x");
      } else {
        clearInterval(iv);
        timers.delete(iv);
      }
    }, 40);
    timers.add(iv);
    res.once("close", () => {
      clearInterval(iv);
      timers.delete(iv);
    });
  });
  await new Promise((r) => slowDripServer.listen(0, "127.0.0.1", r));
  const slowPort = /** @type {net.AddressInfo} */ (slowDripServer.address()).port;

  /** @type {Array<Record<string, any>>} */
  const auditEvents = [];
  const gw = await createEgressGateway({
    policy: {
      requireSessionToken: false,
      routes: [
        {
          id: "slow",
          upstreamOrigin: `http://127.0.0.1:${slowPort}`,
          allowedMethods: ["GET"],
          allowedPathPrefixes: ["/drip"],
          timeoutMs: 160,
          auth: { headerName: "Authorization", prefix: "Bearer ", secretEnv: "HOST_SLOW_CRED" },
        },
      ],
    },
    hostEnv: { HOST_SLOW_CRED: "SECRET_SLOW_VALUE" },
    onAudit: (e) => auditEvents.push(e),
    allowInsecureLoopbackForTest: true,
  });

  try {
    // Nit-1 런타임 확인: requireSessionToken: false를 넘겼어도 토큰 미제공 시 403 차단
    const unauth = await udsHttpRequest(gw.socketPath, {
      method: "GET",
      path: "/g/slow/drip",
    });
    assert.equal(unauth.statusCode, 403);
    assert.equal(JSON.parse(unauth.body).error, "EGRESS_INVALID_SESSION_TOKEN");

    // Nit-2 런타임 확인: slow-drip 스트림이 하드 데드라인(160ms) 근처에서 중단됨
    const startMs = Date.now();
    await new Promise((resolve) => {
      const req = http.request(
        {
          socketPath: gw.socketPath,
          method: "GET",
          path: "/g/slow/drip",
          headers: { "x-egress-session": gw.sessionToken },
        },
        (res) => {
          res.on("data", () => {});
          res.on("end", resolve);
          res.on("close", resolve);
          res.on("error", resolve);
        }
      );
      req.on("error", resolve);
      req.end();
    });
    const elapsedMs = Date.now() - startMs;
    assert.ok(elapsedMs < 1500, `slow-drip 요청이 하드 데드라인 내에 끊겨야 함(elapsed=${elapsedMs}ms)`);
    assert.ok(
      auditEvents.some((e) => e.blockedReason === "EGRESS_REQUEST_DEADLINE_EXCEEDED"),
      `감사 로그에 EGRESS_REQUEST_DEADLINE_EXCEEDED 기록 필수: ${JSON.stringify(auditEvents)}`
    );
  } finally {
    for (const iv of timers) clearInterval(iv);
    timers.clear();
    await gw.close();
    await new Promise((r) => slowDripServer.close(r));
  }
});
