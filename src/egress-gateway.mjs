#!/usr/bin/env node
/**
 * 무자격증명 온디맨드 UDS Egress 게이트웨이 (`src/egress-gateway.mjs`).
 *
 * Agent Substrate `atenet-egress`의 핵심 보안 패턴을 외부 npm 의존성 0·유휴 데몬 0·Node >=20
 * 표준 모듈만으로 경량 이식한다.
 *
 * 지원 모드:
 * 1. `reverse_inject`: 워커는 격리 netns 내부 루프백(`/g/<routeId>/...`)과 일회성 스텁 토큰만 사용하고,
 *    실제 시크릿 헤더는 호스트 게이트웨이 메모리에서만 허용된 HTTPS 업스트림에 주입한다(샌드박스 내 시크릿 0B).
 * 2. `connect_allowlist`: 베이스 URL 변경이 불가능한 CLI/SDK를 위한 표준 `CONNECT host:port` 터널.
 *    동적 TLS MITM 없이 명시적 허용 호스트·포트(기본 443)만 단일 DNS 검증 IP로 직결한다.
 *
 * Fail-Closed 불변식:
 * - IPv4/IPv6 사설·루프백·CGNAT(Tailscale 100.64/10)·링크로컬·IPv4-mapped·NAT64·6to4·ULA·zoneId 전수 차단.
 * - 단일 DNS 해석(`all: true`) 전수 검증 + IP 피닝으로 DNS Rebinding TOCTOU 원천 차단.
 * - 301/302/303/307/308 자동 추종 금지 및 `502 EGRESS_REDIRECT_BLOCKED` 차단(자격증명 교차 오리진 유출 0).
 * - HTTP 스머글링(CL+TE, 복수 CL)·경로 순회(`..`, `%2e`, `%2f`, `%5c`, `\`, `%00`, `@`) 전면 거부.
 */

import { randomBytes, timingSafeEqual } from "node:crypto";
import dns from "node:dns";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";

/** 라우트 식별자 허용 정규식 */
const SAFE_ROUTE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** HTTP 헤더 이름 허용 정규식 (RFC 7230 token) */
const SAFE_HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

/** 호스트명 라벨 허용 정규식 */
const SAFE_HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

/** 비표준 숫자/8진수/16진수 IPv4 표기 탐지 정규식 */
const NUMERIC_OR_RADIX_LABEL_RE = /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i;

/** 허용 HTTP 메서드 집합 */
const ALLOWED_HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]);

/** 리다이렉트 차단 대상 상태 코드 */
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

/** 업스트림 전달 전 인바운드에서 무조건 제거할 민감·홉바이홉 헤더 */
export const STRIPPED_INBOUND_HEADERS = Object.freeze([
  "authorization",
  "proxy-authorization",
  "cookie",
  "x-api-key",
  "x-goog-api-key",
  "x-egress-session",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-forwarded-proto",
  "forwarded",
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-connection",
]);

const STRIPPED_INBOUND_SET = new Set(STRIPPED_INBOUND_HEADERS);

/** 응답에서 기본 제거할 홉바이홉 헤더 */
const STRIPPED_RESPONSE_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/** auth.headerName으로 절대 주입할 수 없는 프로토콜 제어 헤더 */
const FORBIDDEN_AUTH_HEADER_NAMES = new Set([
  "host",
  "connection",
  "content-length",
  "transfer-encoding",
  "te",
  "trailer",
  "upgrade",
  "proxy-connection",
]);

/** 기본 리소스 상한 */
export const DEFAULT_EGRESS_LIMITS = Object.freeze({
  maxConcurrentRequests: 8,
  maxTotalRequests: 200,
  maxRequestBytes: 2 * 1024 * 1024,
  maxResponseBytes: 10 * 1024 * 1024,
  upstreamTimeoutMs: 30_000,
  connectIdleTimeoutMs: 30_000,
  maxConnectBytes: 20 * 1024 * 1024,
  allowedConnectPorts: Object.freeze([443]),
});

/**
 * 표준 IPv4 문자열을 부호 없는 32비트 정수로 엄격 파싱한다.
 * @param {string} ip
 * @returns {number | null}
 */
function parseStrictIpv4ToUint32(ip) {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const oct = Number(part);
    if (!Number.isInteger(oct) || oct < 0 || oct > 255) return null;
    value = ((value << 8) | oct) >>> 0;
  }
  return value;
}

/**
 * 두 개의 16비트 IPv6 그룹을 표준 IPv4 점분리 문자열로 변환한다.
 * @param {number} hi16
 * @param {number} lo16
 * @returns {string}
 */
function ipv6GroupsToIpv4(hi16, lo16) {
  return `${(hi16 >>> 8) & 0xff}.${hi16 & 0xff}.${(lo16 >>> 8) & 0xff}.${lo16 & 0xff}`;
}

/**
 * 표준 IPv6 문자열(압축 `::` 및 점분리 IPv4 접미사 포함)을 8개의 16비트 정수 배열로 엄격 파싱한다.
 * @param {string} ip
 * @returns {number[] | null}
 */
function parseStrictIpv6ToGroups(ip) {
  if (typeof ip !== "string" || !ip || ip.includes("%")) return null;
  const lower = ip.toLowerCase();
  const doubleColonParts = lower.split("::");
  if (doubleColonParts.length > 2) return null;

  /**
   * IPv6 절반 구간을 16비트 그룹 배열로 파싱한다.
   * @param {string} segment
   * @param {boolean} allowIpv4Tail
   * @returns {number[] | null}
   */
  const parseHalf = (segment, allowIpv4Tail) => {
    if (!segment) return [];
    const tokens = segment.split(":");
    /** @type {number[]} */
    const out = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i];
      if (!tok) return null;
      if (tok.includes(".")) {
        if (!allowIpv4Tail || i !== tokens.length - 1) return null;
        const v4 = parseStrictIpv4ToUint32(tok);
        if (v4 === null) return null;
        out.push((v4 >>> 16) & 0xffff, v4 & 0xffff);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseHalf(doubleColonParts[0], true);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseHalf(doubleColonParts[0], false);
  const right = parseHalf(doubleColonParts[1], true);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

/**
 * IP 주소가 사설·루프백·링크로컬·CGNAT(Tailscale)·예약·내장 IPv4 금지 대역에 해당하는지
 * Fail-Closed로 판별한다. 파싱 불가능한 입력은 무조건 금지(`true`)를 반환한다.
 *
 * @param {unknown} rawIp - 검증할 IP 문자열
 * @returns {boolean} 금지 대역이거나 유효하지 않으면 `true`, 허용 가능한 공인 IP면 `false`
 */
export function isForbiddenIpAddress(rawIp) {
  if (typeof rawIp !== "string") return true;
  const ip = rawIp.trim();
  if (!ip || ip !== rawIp || /[\s%[\]\x00-\x1f\x7f]/.test(ip)) return true;

  const family = net.isIP(ip);
  if (family === 0) return true;

  if (family === 4) {
    const n = parseStrictIpv4ToUint32(ip);
    if (n === null) return true;
    const first = n >>> 24;
    const firstTwo = n >>> 16;
    const firstThree = n >>> 8;

    // 0.0.0.0/8 (this network)
    if (first === 0) return true;
    // 10.0.0.0/8 (RFC1918)
    if (first === 10) return true;
    // 100.64.0.0/10 (RFC6598 CGNAT / Tailscale 100.x)
    if ((n >>> 22) === ((100 << 2) | 1)) return true;
    // 127.0.0.0/8 (루프백 — 127.0.0.1:4303/4304 포함)
    if (first === 127) return true;
    // 169.254.0.0/16 (링크로컬 & 클라우드 메타데이터 169.254.169.254)
    if (firstTwo === 0xa9fe) return true;
    // 172.16.0.0/12 (RFC1918)
    if ((n >>> 20) === ((172 << 4) | 1)) return true;
    // 192.0.0.0/24 (IETF 프로토콜 할당), 192.0.2.0/24 (TEST-NET-1), 192.88.99.0/24 (6to4 relay)
    if (firstThree === 0xc00000 || firstThree === 0xc00002 || firstThree === 0xc05863) return true;
    // 192.168.0.0/16 (RFC1918 — 홈서버 192.168.0.5 포함)
    if (firstTwo === 0xc0a8) return true;
    // 198.18.0.0/15 (벤치마크), 198.51.100.0/24 (TEST-NET-2)
    if ((n >>> 17) === ((198 << 7) | 9) || firstThree === 0xc63364) return true;
    // 203.0.113.0/24 (TEST-NET-3)
    if (firstThree === 0xcb0071) return true;
    // 224.0.0.0/4 (멀티캐스트), 240.0.0.0/4 (예약·브로드캐스트)
    if ((n >>> 28) >= 14) return true;
    return false;
  }

  // IPv6 전수 검사
  const g = parseStrictIpv6ToGroups(ip);
  if (!g) return true;

  // ::/128, ::1/128, 및 폐기된 ::/96 (IPv4-compatible IPv6) 전면 차단
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return true;
  }

  // ::ffff:0:0/96 (IPv4-mapped IPv6 — dotted-quad 및 hex 표기 모두 내장 IPv4 추출 재귀 검증)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return isForbiddenIpAddress(ipv6GroupsToIpv4(g[6], g[7]));
  }

  // ::ffff:0:0:0/96 (RFC 2765 IPv4-translated IPv6 — 내장 IPv4 추출 재귀 검증)
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
    return isForbiddenIpAddress(ipv6GroupsToIpv4(g[6], g[7]));
  }

  // 64:ff9b::/96 (Well-Known NAT64 — 내장 IPv4 추출 재귀 검증)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return isForbiddenIpAddress(ipv6GroupsToIpv4(g[6], g[7]));
  }

  // 64:ff9b:1::/48 (RFC 8215 Local-Use NAT64 — 사설 전용 대역 전면 차단)
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) {
    return true;
  }

  // 100::/64 (RFC 6666 Discard-Only)
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) {
    return true;
  }

  // 2001::/32 (Teredo) 및 2001:db8::/32 (문서용) 및 2001:2::/48 (벤치마크)
  if (g[0] === 0x2001 && (g[1] === 0x0000 || g[1] === 0x0db8)) {
    return true;
  }
  if (g[0] === 0x2001 && g[1] === 0x0002 && g[2] === 0x0000) {
    return true;
  }

  // 2002::/16 (6to4 — 내장 IPv4 추출 재귀 검증)
  if (g[0] === 0x2002) {
    return isForbiddenIpAddress(ipv6GroupsToIpv4(g[1], g[2]));
  }

  // fc00::/7 (Unique Local Address)
  if ((g[0] & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-local) 및 fec0::/10 (폐기된 Site-local)
  if ((g[0] & 0xffc0) === 0xfe80 || (g[0] & 0xffc0) === 0xfec0) return true;
  // ff00::/8 (Multicast)
  if ((g[0] & 0xff00) === 0xff00) return true;

  return false;
}

/**
 * 호스트명이 리터럴 IP·비표준 숫자/8진수/16진수 IP·로컬/내부 도메인에 해당하는지
 * Fail-Closed로 판별한다.
 *
 * @param {unknown} rawHost - 검증할 호스트명
 * @returns {boolean} 금지 대상이거나 유효하지 않으면 `true`, 허용 가능한 공인 도메인이면 `false`
 */
export function isForbiddenHostname(rawHost) {
  if (typeof rawHost !== "string") return true;
  const trimmed = rawHost.trim();
  if (!trimmed || trimmed !== rawHost || /[\s/@:\\[\]%\x00-\x1f\x7f]/.test(trimmed)) return true;

  const lower = trimmed.endsWith(".") ? trimmed.slice(0, -1).toLowerCase() : trimmed.toLowerCase();
  if (!lower || lower.length > 253 || lower.includes("..")) return true;

  // 리터럴 IP (IPv4/IPv6) 차단
  if (net.isIP(lower) !== 0) return true;

  // 비표준 숫자/8진수/16진수 IP 표기 차단 (예: 0177.0.0.1, 0x7f000001, 2130706433, 127.1)
  const labels = lower.split(".");
  if (labels.every((lbl) => NUMERIC_OR_RADIX_LABEL_RE.test(lbl))) return true;

  // 단일 라벨 호스트명(예: localhost, redis, db) 및 로컬/내부 전용 TLD 차단
  if (labels.length < 2) return true;
  if (
    lower === "localhost" ||
    lower.endsWith(".localhost") ||
    lower === "local" ||
    lower.endsWith(".local") ||
    lower === "internal" ||
    lower.endsWith(".internal") ||
    lower === "home.arpa" ||
    lower.endsWith(".home.arpa") ||
    lower === "localdomain" ||
    lower.endsWith(".localdomain") ||
    lower === "ip6-localhost" ||
    lower === "ip6-loopback"
  ) {
    return true;
  }

  return !SAFE_HOSTNAME_RE.test(lower);
}

/**
 * 테스트 전용 루프백 호스트 허용 여부를 판별한다.
 * @param {string} hostname
 * @returns {boolean}
 */
function isTestLoopbackHost(hostname) {
  const lower = String(hostname || "").trim().toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "::1" || lower === "[::1]";
}

/**
 * 정책 오류 객체를 일관된 오류 코드와 함께 생성한다.
 * @param {string} code
 * @param {string} message
 * @returns {Error & { code: string }}
 */
function policyError(code, message) {
  const err = /** @type {Error & { code: string }} */ (new Error(message));
  err.code = code;
  return err;
}

/**
 * 정수 상한 옵션을 검증한다.
 * @param {unknown} val
 * @param {string} field
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
function validatePositiveInt(val, field, min, max, fallback) {
  if (val === undefined || val === null) return fallback;
  if (typeof val !== "number" || !Number.isInteger(val) || val < min || val > max) {
    throw policyError("INVALID_EGRESS_POLICY", `${field}는 ${min}~${max} 범위 정수여야 합니다.`);
  }
  return val;
}

/**
 * Egress 게이트웨이 정책 객체를 Fail-Closed로 검증·정규화한다.
 *
 * @param {Record<string, any>} rawPolicy - 원시 정책 JSON 객체
 * @param {{ allowInsecureLoopbackForTest?: boolean }} [options] - 프로그램 전용 테스트 옵션(CLI 미노출)
 * @returns {{
 *   schemaVersion: "egress-policy/1",
 *   routes: Array<{
 *     id: string,
 *     upstreamOrigin: string,
 *     upstreamHostname: string,
 *     upstreamProtocol: "https:" | "http:",
 *     upstreamPort: number,
 *     allowedMethods: string[],
 *     allowedPathPrefixes: string[],
 *     auth: null | {
 *       headerName: string,
 *       prefix: string,
 *       secretEnv: string | null,
 *       secretResolver: (() => string | undefined) | null,
 *     },
 *     stripResponseHeaders: string[],
 *     maxRequestBytes: number,
 *     maxResponseBytes: number,
 *     timeoutMs: number,
 *   }>,
 *   allowedConnectHosts: Record<string, number[]>,
 *   allowedConnectPorts: number[],
 *   requireSessionToken: boolean,
 *   maxConcurrentRequests: number,
 *   maxTotalRequests: number,
 *   maxRequestBytes: number,
 *   maxResponseBytes: number,
 *   upstreamTimeoutMs: number,
 *   connectIdleTimeoutMs: number,
 *   maxConnectBytes: number,
 * }}
 */
export function validateEgressPolicy(rawPolicy, options = {}) {
  const allowTestLoopback = options?.allowInsecureLoopbackForTest === true;
  if (!rawPolicy || typeof rawPolicy !== "object" || Array.isArray(rawPolicy)) {
    throw policyError("INVALID_EGRESS_POLICY", "egressPolicy는 객체여야 합니다.");
  }

  const schemaVersion = rawPolicy.schemaVersion ?? "egress-policy/1";
  if (schemaVersion !== "egress-policy/1") {
    throw policyError(
      "INVALID_EGRESS_POLICY",
      `지원하지 않는 egressPolicy schemaVersion입니다: '${String(schemaVersion)}'`
    );
  }

  const maxConcurrentRequests = validatePositiveInt(
    rawPolicy.maxConcurrentRequests,
    "maxConcurrentRequests",
    1,
    128,
    DEFAULT_EGRESS_LIMITS.maxConcurrentRequests
  );
  const maxTotalRequests = validatePositiveInt(
    rawPolicy.maxTotalRequests,
    "maxTotalRequests",
    1,
    10_000,
    DEFAULT_EGRESS_LIMITS.maxTotalRequests
  );
  const maxRequestBytes = validatePositiveInt(
    rawPolicy.maxRequestBytes,
    "maxRequestBytes",
    1024,
    64 * 1024 * 1024,
    DEFAULT_EGRESS_LIMITS.maxRequestBytes
  );
  const maxResponseBytes = validatePositiveInt(
    rawPolicy.maxResponseBytes,
    "maxResponseBytes",
    1024,
    128 * 1024 * 1024,
    DEFAULT_EGRESS_LIMITS.maxResponseBytes
  );
  const upstreamTimeoutMs = validatePositiveInt(
    rawPolicy.upstreamTimeoutMs,
    "upstreamTimeoutMs",
    100,
    300_000,
    DEFAULT_EGRESS_LIMITS.upstreamTimeoutMs
  );
  const connectIdleTimeoutMs = validatePositiveInt(
    rawPolicy.connectIdleTimeoutMs,
    "connectIdleTimeoutMs",
    100,
    600_000,
    DEFAULT_EGRESS_LIMITS.connectIdleTimeoutMs
  );
  const maxConnectBytes = validatePositiveInt(
    rawPolicy.maxConnectBytes,
    "maxConnectBytes",
    1024,
    256 * 1024 * 1024,
    DEFAULT_EGRESS_LIMITS.maxConnectBytes
  );

  // CONNECT 허용 포트 검증 (기본 [443])
  const rawConnectPorts = rawPolicy.allowedConnectPorts ?? DEFAULT_EGRESS_LIMITS.allowedConnectPorts;
  if (!Array.isArray(rawConnectPorts) || rawConnectPorts.length === 0) {
    throw policyError("INVALID_EGRESS_POLICY", "allowedConnectPorts는 비어 있지 않은 포트 배열이어야 합니다.");
  }
  const allowedConnectPorts = [];
  for (const p of rawConnectPorts) {
    if (typeof p !== "number" || !Number.isInteger(p) || p < 1 || p > 65535) {
      throw policyError("INVALID_EGRESS_POLICY", `유효하지 않은 CONNECT 포트입니다: ${String(p)}`);
    }
    if (!allowTestLoopback && (p === 4303 || p === 4304)) {
      throw policyError("FORBIDDEN_EGRESS_PORT", `운영 포트(${p})는 Egress 정책에 허용할 수 없습니다.`);
    }
    allowedConnectPorts.push(p);
  }
  const uniqueConnectPorts = [...new Set(allowedConnectPorts)].sort((a, b) => a - b);

  // Mode 1: reverse_inject 라우트 검증
  const rawRoutes = rawPolicy.routes ?? [];
  if (!Array.isArray(rawRoutes)) {
    throw policyError("INVALID_EGRESS_POLICY", "routes는 배열이어야 합니다.");
  }
  const seenRouteIds = new Set();
  /** @type {Array<any>} */
  const routes = [];
  let hasAnyAuthRoute = false;

  for (const rawRoute of rawRoutes) {
    if (!rawRoute || typeof rawRoute !== "object" || Array.isArray(rawRoute)) {
      throw policyError("INVALID_EGRESS_POLICY", "각 route 항목은 객체여야 합니다.");
    }
    const id = typeof rawRoute.id === "string" ? rawRoute.id.trim() : "";
    if (!SAFE_ROUTE_ID_RE.test(id)) {
      throw policyError("INVALID_EGRESS_ROUTE_ID", `유효하지 않은 route.id입니다: '${String(rawRoute.id)}'`);
    }
    if (seenRouteIds.has(id)) {
      throw policyError("DUPLICATE_EGRESS_ROUTE_ID", `중복된 route.id입니다: '${id}'`);
    }
    seenRouteIds.add(id);

    if (typeof rawRoute.upstreamOrigin !== "string" || !rawRoute.upstreamOrigin.trim()) {
      throw policyError("INVALID_EGRESS_ORIGIN", `route '${id}'의 upstreamOrigin이 필수입니다.`);
    }
    let parsedOrigin;
    try {
      parsedOrigin = new URL(rawRoute.upstreamOrigin.trim());
    } catch {
      throw policyError("INVALID_EGRESS_ORIGIN", `route '${id}'의 upstreamOrigin URL 파싱 실패`);
    }
    if (parsedOrigin.username || parsedOrigin.password) {
      throw policyError("INVALID_EGRESS_ORIGIN", `route '${id}'의 upstreamOrigin에 userinfo(@)를 넣을 수 없습니다.`);
    }
    if (parsedOrigin.pathname !== "/" || parsedOrigin.search || parsedOrigin.hash) {
      throw policyError("INVALID_EGRESS_ORIGIN", `route '${id}'의 upstreamOrigin은 순수 origin(스킴+호스트+포트)만 허용합니다.`);
    }
    const isHttps = parsedOrigin.protocol === "https:";
    const isAllowedTestHttp =
      allowTestLoopback && parsedOrigin.protocol === "http:" && isTestLoopbackHost(parsedOrigin.hostname);
    if (!isHttps && !isAllowedTestHttp) {
      throw policyError(
        "FORBIDDEN_EGRESS_PROTOCOL",
        `route '${id}'의 업스트림 프로토콜은 https:만 허용됩니다('${parsedOrigin.protocol}').`
      );
    }

    const upstreamHostname = parsedOrigin.hostname.toLowerCase();
    if (!(allowTestLoopback && isTestLoopbackHost(upstreamHostname))) {
      if (isForbiddenHostname(upstreamHostname)) {
        throw policyError(
          "FORBIDDEN_EGRESS_HOST",
          `route '${id}'의 업스트림 호스트('${upstreamHostname}')는 금지 대상입니다.`
        );
      }
    }

    const upstreamPort = parsedOrigin.port
      ? Number(parsedOrigin.port)
      : parsedOrigin.protocol === "https:"
        ? 443
        : 80;
    if (!allowTestLoopback && (upstreamPort === 4303 || upstreamPort === 4304)) {
      throw policyError("FORBIDDEN_EGRESS_PORT", `route '${id}'는 운영 포트(${upstreamPort})를 지정할 수 없습니다.`);
    }

    const rawMethods = rawRoute.allowedMethods ?? ["GET"];
    if (!Array.isArray(rawMethods) || rawMethods.length === 0) {
      throw policyError("INVALID_EGRESS_METHODS", `route '${id}'의 allowedMethods가 비어 있습니다.`);
    }
    const allowedMethods = [];
    for (const m of rawMethods) {
      const upper = typeof m === "string" ? m.trim().toUpperCase() : "";
      if (!ALLOWED_HTTP_METHODS.has(upper)) {
        throw policyError("INVALID_EGRESS_METHODS", `route '${id}'에 허용되지 않은 HTTP 메서드: '${String(m)}'`);
      }
      allowedMethods.push(upper);
    }

    const rawPrefixes = rawRoute.allowedPathPrefixes;
    if (!Array.isArray(rawPrefixes) || rawPrefixes.length === 0) {
      throw policyError(
        "INVALID_EGRESS_PATH_PREFIX",
        `route '${id}'는 하나 이상의 allowedPathPrefixes를 명시해야 합니다.`
      );
    }
    const allowedPathPrefixes = [];
    for (const rawPref of rawPrefixes) {
      if (typeof rawPref !== "string" || !rawPref.startsWith("/")) {
        throw policyError(
          "INVALID_EGRESS_PATH_PREFIX",
          `route '${id}'의 pathPrefix는 '/'로 시작해야 합니다: '${String(rawPref)}'`
        );
      }
      if (/[\x00-\x1f\x7f\\@?]/.test(rawPref) || rawPref.includes("..")) {
        throw policyError(
          "INVALID_EGRESS_PATH_PREFIX",
          `route '${id}'의 pathPrefix에 허용되지 않는 문자 또는 '..'이 포함되었습니다: '${rawPref}'`
        );
      }
      const norm = rawPref.length > 1 && rawPref.endsWith("/") ? rawPref.slice(0, -1) : rawPref;
      allowedPathPrefixes.push(norm);
    }

    let auth = null;
    if (rawRoute.auth !== undefined && rawRoute.auth !== null) {
      if (typeof rawRoute.auth !== "object" || Array.isArray(rawRoute.auth)) {
        throw policyError("INVALID_EGRESS_AUTH", `route '${id}'의 auth는 객체 또는 null이어야 합니다.`);
      }
      const headerName = typeof rawRoute.auth.headerName === "string" ? rawRoute.auth.headerName.trim() : "";
      if (!headerName || !SAFE_HEADER_NAME_RE.test(headerName) || FORBIDDEN_AUTH_HEADER_NAMES.has(headerName.toLowerCase())) {
        throw policyError("INVALID_EGRESS_AUTH", `route '${id}'의 auth.headerName이 안전하지 않습니다: '${headerName}'`);
      }
      const prefix = rawRoute.auth.prefix !== undefined ? String(rawRoute.auth.prefix) : "";
      if (/[\r\n\x00]/.test(prefix)) {
        throw policyError("INVALID_EGRESS_AUTH", `route '${id}'의 auth.prefix에 제어 문자를 포함할 수 없습니다.`);
      }
      const secretEnv =
        typeof rawRoute.auth.secretEnv === "string" && rawRoute.auth.secretEnv.trim()
          ? rawRoute.auth.secretEnv.trim()
          : null;
      const secretResolver =
        typeof rawRoute.auth.secretResolver === "function" ? rawRoute.auth.secretResolver : null;
      if (secretEnv && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(secretEnv)) {
        throw policyError("INVALID_EGRESS_AUTH", `route '${id}'의 auth.secretEnv 형식이 잘못되었습니다: '${secretEnv}'`);
      }
      if (!secretEnv && !secretResolver) {
        throw policyError(
          "INVALID_EGRESS_AUTH",
          `route '${id}'의 auth에는 secretEnv 또는 secretResolver가 필수입니다.`
        );
      }
      hasAnyAuthRoute = true;
      auth = { headerName, prefix, secretEnv, secretResolver };
    }

    const rawStripResp = rawRoute.stripResponseHeaders ?? ["set-cookie"];
    if (!Array.isArray(rawStripResp)) {
      throw policyError("INVALID_EGRESS_POLICY", `route '${id}'의 stripResponseHeaders는 문자열 배열이어야 합니다.`);
    }
    const stripResponseHeaders = rawStripResp
      .filter((h) => typeof h === "string" && h.trim())
      .map((h) => h.trim().toLowerCase());

    routes.push({
      id,
      upstreamOrigin: parsedOrigin.origin,
      upstreamHostname,
      upstreamProtocol: /** @type {"https:" | "http:"} */ (parsedOrigin.protocol),
      upstreamPort,
      allowedMethods: [...new Set(allowedMethods)],
      allowedPathPrefixes: [...new Set(allowedPathPrefixes)],
      auth,
      stripResponseHeaders: [...new Set(stripResponseHeaders)],
      maxRequestBytes: validatePositiveInt(
        rawRoute.maxRequestBytes,
        `routes[${id}].maxRequestBytes`,
        1024,
        64 * 1024 * 1024,
        maxRequestBytes
      ),
      maxResponseBytes: validatePositiveInt(
        rawRoute.maxResponseBytes,
        `routes[${id}].maxResponseBytes`,
        1024,
        128 * 1024 * 1024,
        maxResponseBytes
      ),
      timeoutMs: validatePositiveInt(
        rawRoute.timeoutMs,
        `routes[${id}].timeoutMs`,
        100,
        300_000,
        upstreamTimeoutMs
      ),
    });
  }

  // Mode 2: connect_allowlist 호스트 검증 (원시 배열 및 정규화된 { [host]: ports[] } 맵 모두 멱등 허용)
  const rawConnectHosts = rawPolicy.allowedConnectHosts ?? [];
  /** @type {Array<string | { host: string, ports?: number[] }>} */
  let connectEntries = [];
  if (Array.isArray(rawConnectHosts)) {
    connectEntries = rawConnectHosts;
  } else if (rawConnectHosts && typeof rawConnectHosts === "object") {
    for (const [hostKey, portsVal] of Object.entries(rawConnectHosts)) {
      connectEntries.push({ host: hostKey, ports: /** @type {number[]} */ (portsVal) });
    }
  } else {
    throw policyError("INVALID_EGRESS_POLICY", "allowedConnectHosts는 배열 또는 호스트별 포트 맵이어야 합니다.");
  }
  /** @type {Record<string, number[]>} */
  const allowedConnectHosts = {};
  for (const entry of connectEntries) {
    let rawHost = "";
    let entryPorts = uniqueConnectPorts;
    if (typeof entry === "string") {
      rawHost = entry.trim().toLowerCase();
    } else if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      rawHost = typeof entry.host === "string" ? entry.host.trim().toLowerCase() : "";
      if (entry.ports !== undefined) {
        if (!Array.isArray(entry.ports) || entry.ports.length === 0) {
          throw policyError("INVALID_EGRESS_POLICY", `CONNECT 호스트 '${rawHost}'의 ports가 비어 있습니다.`);
        }
        entryPorts = [];
        for (const p of entry.ports) {
          if (typeof p !== "number" || !Number.isInteger(p) || p < 1 || p > 65535) {
            throw policyError("INVALID_EGRESS_POLICY", `CONNECT 호스트 '${rawHost}'의 포트가 잘못되었습니다: ${String(p)}`);
          }
          if (!allowTestLoopback && (p === 4303 || p === 4304)) {
            throw policyError("FORBIDDEN_EGRESS_PORT", `운영 포트(${p})는 CONNECT에 허용할 수 없습니다.`);
          }
          entryPorts.push(p);
        }
        entryPorts = [...new Set(entryPorts)].sort((a, b) => a - b);
      }
    } else {
      throw policyError("INVALID_EGRESS_POLICY", "allowedConnectHosts 원소는 문자열 또는 { host, ports } 객체여야 합니다.");
    }

    if (!rawHost || rawHost.includes("*")) {
      throw policyError("FORBIDDEN_EGRESS_HOST", `CONNECT 허용 호스트에 와일드카드나 빈 값을 사용할 수 없습니다: '${rawHost}'`);
    }
    if (!(allowTestLoopback && isTestLoopbackHost(rawHost)) && isForbiddenHostname(rawHost)) {
      throw policyError("FORBIDDEN_EGRESS_HOST", `CONNECT 허용 목록에 금지 호스트('${rawHost}')를 등록할 수 없습니다.`);
    }
    allowedConnectHosts[rawHost] = entryPorts;
  }

  if (routes.length === 0 && Object.keys(allowedConnectHosts).length === 0) {
    throw policyError(
      "EMPTY_EGRESS_POLICY",
      "egressPolicy에는 하나 이상의 reverse_inject route 또는 allowedConnectHosts가 필요합니다."
    );
  }

  // Nit-1: 시크릿 주입(auth) 라우트가 1개 이상이면 requireSessionToken: false 지정 시에도 강제 true 유지
  const requireSessionToken = hasAnyAuthRoute
    ? true
    : typeof rawPolicy.requireSessionToken === "boolean"
      ? rawPolicy.requireSessionToken
      : false;

  return {
    schemaVersion: "egress-policy/1",
    routes,
    allowedConnectHosts,
    allowedConnectPorts: uniqueConnectPorts,
    requireSessionToken,
    maxConcurrentRequests,
    maxTotalRequests,
    maxRequestBytes,
    maxResponseBytes,
    upstreamTimeoutMs,
    connectIdleTimeoutMs,
    maxConnectBytes,
  };
}

/**
 * Egress 정책에서 호스트 주입용으로 참조하는 모든 시크릿 환경변수 이름 집합을 추출한다.
 * 이 집합의 변수는 샌드박스 자식 프로세스 `env`로 절대 전달될 수 없다.
 *
 * @param {ReturnType<typeof validateEgressPolicy> | Record<string, any> | null | undefined} policy
 * @returns {string[]}
 */
export function extractForbiddenSecretEnvNames(policy) {
  if (!policy || typeof policy !== "object") return [];
  /** @type {Set<string>} */
  const names = new Set();
  for (const route of policy.routes || []) {
    const envName = route?.auth?.secretEnv;
    if (typeof envName === "string" && envName.trim()) {
      names.add(envName.trim());
    }
  }
  return [...names].sort();
}

/**
 * 단일 DNS 해석(`all: true`)으로 반환된 모든 A/AAAA 레코드를 전수 검증한 뒤,
 * 단 1개라도 금지 IP가 섞여 있으면 즉시 전체를 거부하고 통과 시 검증된 단일 IP를 반환한다.
 *
 * @param {string} hostname
 * @param {{
 *   resolver?: (host: string, opts: { all: true, verbatim: true }) => Promise<Array<{ address: string, family: number }>>,
 *   allowInsecureLoopbackForTest?: boolean,
 *   preferredFamily?: 0 | 4 | 6,
 * }} [options]
 * @returns {Promise<{ address: string, family: 4 | 6 }>}
 */
export async function resolvePinnedSafeIp(hostname, options = {}) {
  const allowTestLoopback = options?.allowInsecureLoopbackForTest === true;
  const host = String(hostname || "").trim().toLowerCase();

  if (allowTestLoopback && isTestLoopbackHost(host)) {
    return { address: "127.0.0.1", family: 4 };
  }

  if (isForbiddenHostname(host)) {
    throw policyError("EGRESS_FORBIDDEN_HOST", `금지된 업스트림 호스트명입니다: '${host}'`);
  }

  const resolver =
    typeof options?.resolver === "function"
      ? options.resolver
      : (h, o) => dns.promises.lookup(h, o);

  let records;
  try {
    records = await resolver(host, { all: true, verbatim: true });
  } catch (err) {
    throw policyError(
      "EGRESS_DNS_FAILED",
      `DNS 조회 실패(${host}): ${err instanceof Error ? err.message : String(err)}`
    );
  }

  if (!Array.isArray(records) || records.length === 0) {
    throw policyError("EGRESS_DNS_EMPTY", `DNS 응답이 비어 있습니다: '${host}'`);
  }

  /** @type {Array<{ address: string, family: 4 | 6 }>} */
  const validated = [];
  for (const rec of records) {
    const addr = typeof rec?.address === "string" ? rec.address.trim() : "";
    const fam = net.isIP(addr);
    if ((fam !== 4 && fam !== 6) || isForbiddenIpAddress(addr)) {
      throw policyError(
        "EGRESS_FORBIDDEN_IP",
        `DNS 해석 결과에 금지된 IP 대역이 포함되어 연결을 차단했습니다(host=${host}).`
      );
    }
    validated.push({ address: addr, family: /** @type {4 | 6} */ (fam) });
  }

  const pref = options?.preferredFamily;
  const chosen =
    pref === 4 || pref === 6
      ? validated.find((r) => r.family === pref) || validated[0]
      : validated[0];
  return chosen;
}

/**
 * `http.request`/`https.request`/`net.connect`에 주입할 단일 해석 IP 피닝 `lookup` 함수를 생성한다.
 *
 * @param {{
 *   resolver?: (host: string, opts: { all: true, verbatim: true }) => Promise<Array<{ address: string, family: number }>>,
 *   allowInsecureLoopbackForTest?: boolean,
 * }} [options]
 */
export function createPinnedSafeLookup(options = {}) {
  return function pinnedSafeLookup(hostname, lookupOpts, callback) {
    const cb = typeof lookupOpts === "function" ? lookupOpts : callback;
    const opts = typeof lookupOpts === "object" && lookupOpts !== null ? lookupOpts : {};
    const preferredFamily = opts.family === 4 || opts.family === 6 ? opts.family : 0;

    resolvePinnedSafeIp(hostname, {
      resolver: options.resolver,
      allowInsecureLoopbackForTest: options.allowInsecureLoopbackForTest,
      preferredFamily,
    })
      .then((pinned) => {
        if (opts.all) {
          cb(null, [{ address: pinned.address, family: pinned.family }]);
        } else {
          cb(null, pinned.address, pinned.family);
        }
      })
      .catch((err) => {
        cb(err);
      });
  };
}

/**
 * 원시 HTTP 헤더 배열(`req.rawHeaders`)에서 HTTP 요청 스머글링 징후(CL+TE 동시 존재,
 * 복수 또는 비정상 `Content-Length`, 미지원 `Transfer-Encoding`)를 Fail-Closed 검증한다.
 *
 * @param {string[]} rawHeaders
 * @returns {{ ok: true, contentLength: number | null, connectionTokens: Set<string> } | { ok: false, code: string, message: string }}
 */
export function validateRawRequestHeaders(rawHeaders) {
  if (!Array.isArray(rawHeaders) || rawHeaders.length % 2 !== 0) {
    return { ok: false, code: "EGRESS_INVALID_HEADERS", message: "rawHeaders 형식이 유효하지 않습니다." };
  }

  let clCount = 0;
  /** @type {number | null} */
  let contentLength = null;
  let hasTe = false;
  /** @type {Set<string>} */
  const connectionTokens = new Set();

  for (let i = 0; i < rawHeaders.length; i += 2) {
    const name = String(rawHeaders[i] || "").toLowerCase();
    const value = String(rawHeaders[i + 1] ?? "");

    if (name === "content-length") {
      clCount += 1;
      if (clCount > 1) {
        return {
          ok: false,
          code: "EGRESS_HTTP_SMUGGLING",
          message: "복수 Content-Length 헤더는 스머글링 방지를 위해 거부됩니다.",
        };
      }
      if (!/^\d+$/.test(value)) {
        return {
          ok: false,
          code: "EGRESS_INVALID_CONTENT_LENGTH",
          message: "유효하지 않은 Content-Length 값입니다.",
        };
      }
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < 0) {
        return {
          ok: false,
          code: "EGRESS_INVALID_CONTENT_LENGTH",
          message: "Content-Length 범위가 안전 정수 한계를 초과했습니다.",
        };
      }
      contentLength = parsed;
    } else if (name === "transfer-encoding") {
      hasTe = true;
      if (value.trim().toLowerCase() !== "chunked") {
        return {
          ok: false,
          code: "EGRESS_HTTP_SMUGGLING",
          message: `지원하지 않는 Transfer-Encoding입니다: '${value}'`,
        };
      }
    } else if (name === "connection") {
      for (const tok of value.split(",")) {
        const clean = tok.trim().toLowerCase();
        if (clean) connectionTokens.add(clean);
      }
    }
  }

  if (hasTe && clCount > 0) {
    return {
      ok: false,
      code: "EGRESS_HTTP_SMUGGLING",
      message: "Transfer-Encoding과 Content-Length가 동시에 존재하여 요청을 차단합니다.",
    };
  }

  return { ok: true, contentLength, connectionTokens };
}

/**
 * 원시 요청 URL(`/g/<routeId>/...`)의 경로 순회·인코딩 우회·경로 접두어 경계를 검증한다.
 *
 * @param {string} rawUrl
 * @param {Map<string, ReturnType<typeof validateEgressPolicy>["routes"][number]>} routeMap
 * @returns {{
 *   ok: true,
 *   route: ReturnType<typeof validateEgressPolicy>["routes"][number],
 *   targetUrl: URL,
 * } | { ok: false, statusCode: number, code: string, message: string }}
 */
export function parseAndValidateReverseTarget(rawUrl, routeMap) {
  if (typeof rawUrl !== "string" || !rawUrl.startsWith("/")) {
    return { ok: false, statusCode: 400, code: "EGRESS_INVALID_URL", message: "유효하지 않은 요청 경로입니다." };
  }
  if (/[\x00-\x1f\x7f]/.test(rawUrl) || /%00/i.test(rawUrl)) {
    return { ok: false, statusCode: 400, code: "EGRESS_INVALID_URL", message: "요청 경로에 제어 문자 또는 NUL이 포함되었습니다." };
  }

  const qIdx = rawUrl.indexOf("?");
  const rawPath = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
  const rawSearch = qIdx === -1 ? "" : rawUrl.slice(qIdx);

  if (/[\\@]/.test(rawPath) || /%(?:2f|5c)/i.test(rawPath)) {
    return {
      ok: false,
      statusCode: 400,
      code: "EGRESS_PATH_TRAVERSAL",
      message: "역슬래시·userinfo(@) 또는 인코딩된 구분자(%2f/%5c)는 허용되지 않습니다.",
    };
  }

  if (!rawPath.startsWith("/g/")) {
    return { ok: false, statusCode: 404, code: "EGRESS_UNKNOWN_ROUTE", message: "게이트웨이 경로는 /g/<routeId>/ 형식이어야 합니다." };
  }

  const afterG = rawPath.slice(3);
  const slashIdx = afterG.indexOf("/");
  const routeId = slashIdx === -1 ? afterG : afterG.slice(0, slashIdx);
  const upstreamRawPath = slashIdx === -1 ? "/" : afterG.slice(slashIdx);

  if (!SAFE_ROUTE_ID_RE.test(routeId)) {
    return { ok: false, statusCode: 404, code: "EGRESS_UNKNOWN_ROUTE", message: "유효하지 않은 routeId입니다." };
  }

  const route = routeMap.get(routeId);
  if (!route) {
    return { ok: false, statusCode: 404, code: "EGRESS_UNKNOWN_ROUTE", message: `등록되지 않은 Egress 라우트입니다: '${routeId}'` };
  }

  // 모든 원시 경로 세그먼트에 대해 '..' / '.' 및 %2e 조합 경로 이탈을 사전 차단
  for (const seg of upstreamRawPath.split("/")) {
    if (!seg) continue;
    let decodedSeg;
    try {
      decodedSeg = decodeURIComponent(seg);
    } catch {
      return { ok: false, statusCode: 400, code: "EGRESS_INVALID_URL", message: "잘못된 퍼센트 인코딩 경로 세그먼트입니다." };
    }
    if (
      decodedSeg === "." ||
      decodedSeg === ".." ||
      decodedSeg.includes("/") ||
      decodedSeg.includes("\\") ||
      decodedSeg.includes("\0")
    ) {
      return { ok: false, statusCode: 400, code: "EGRESS_PATH_TRAVERSAL", message: "경로 순회(..) 시도가 차단되었습니다." };
    }
  }

  let targetUrl;
  try {
    targetUrl = new URL(`${upstreamRawPath}${rawSearch}`, route.upstreamOrigin);
  } catch {
    return { ok: false, statusCode: 400, code: "EGRESS_INVALID_URL", message: "업스트림 대상 URL 조합에 실패했습니다." };
  }

  if (targetUrl.origin !== route.upstreamOrigin || targetUrl.username || targetUrl.password) {
    return { ok: false, statusCode: 400, code: "EGRESS_ORIGIN_MISMATCH", message: "업스트림 origin 불일치가 감지되었습니다." };
  }

  const normPath = targetUrl.pathname;
  const prefixMatched = route.allowedPathPrefixes.some((prefix) => {
    if (prefix === "/") return normPath.startsWith("/");
    return normPath === prefix || normPath.startsWith(`${prefix}/`);
  });
  if (!prefixMatched) {
    return {
      ok: false,
      statusCode: 403,
      code: "EGRESS_PATH_FORBIDDEN",
      message: `허용되지 않은 경로 접두어 요청입니다(route=${routeId}).`,
    };
  }

  return { ok: true, route, targetUrl };
}

/**
 * 상수 시간 비교(`crypto.timingSafeEqual`)로 일회성 세션 스텁 토큰을 검증한다.
 * @param {string | undefined} candidate
 * @param {string} expected
 * @returns {boolean}
 */
function verifySessionStubConstantTime(candidate, expected) {
  if (typeof candidate !== "string" || !candidate || !expected) return false;
  const a = Buffer.from(candidate, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/**
 * 인바운드 요청 헤더에서 세션 스텁 토큰 후보를 추출한다(`x-egress-session`, `x-api-key`, `Authorization: Bearer`).
 * @param {http.IncomingHttpHeaders} headers
 * @returns {string[]}
 */
function extractSessionStubCandidates(headers) {
  /** @type {string[]} */
  const cands = [];
  if (typeof headers["x-egress-session"] === "string") {
    cands.push(headers["x-egress-session"].trim());
  }
  if (typeof headers["x-api-key"] === "string") {
    cands.push(headers["x-api-key"].trim());
  }
  if (typeof headers.authorization === "string") {
    const authVal = headers.authorization.trim();
    const m = /^Bearer\s+(.+)$/i.exec(authVal);
    if (m && m[1]) cands.push(m[1].trim());
  }
  return cands;
}

/**
 * 안전한 짧은 UDS 디렉터리 경로를 생성한다(Linux `UNIX_PATH_MAX=108B` 제약 준수).
 * @param {string | undefined} preferredBaseDir
 * @returns {{ socketDir: string, socketPath: string }}
 */
function allocatePrivateSocketPath(preferredBaseDir) {
  const candidates = [
    preferredBaseDir ? path.resolve(preferredBaseDir) : null,
    process.env.XDG_RUNTIME_DIR ? path.resolve(process.env.XDG_RUNTIME_DIR) : null,
    os.tmpdir(),
    "/tmp",
  ].filter(Boolean);

  for (const base of candidates) {
    try {
      mkdirSync(base, { recursive: true, mode: 0o700 });
      const dir = mkdtempSync(path.join(base, "gob-eg-"));
      chmodSync(dir, 0o700);
      const sockPath = path.join(dir, "g.sock");
      if (Buffer.byteLength(sockPath, "utf8") < 104) {
        return { socketDir: dir, socketPath: sockPath };
      }
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // 다음 후보 디렉터리 시도
    }
  }
  throw policyError("EGRESS_SOCKET_ALLOC_FAILED", "UDS 소켓 경로(104B 미만)를 할당하지 못했습니다.");
}

/**
 * 온디맨드 무자격증명 UDS Egress 게이트웨이를 생성하고 리스닝을 시작한다.
 * 워커 실행 직전 생성해 종료 시 `close()`로 즉시 정리하므로 유휴 상시 데몬과 유휴 메모리가 0이다.
 *
 * @param {{
 *   policy: Record<string, any>,
 *   hostEnv?: Record<string, string | undefined>,
 *   socketDir?: string,
 *   auditLogPath?: string | null,
 *   onAudit?: (entry: Record<string, any>) => void,
 *   resolver?: (host: string, opts: { all: true, verbatim: true }) => Promise<Array<{ address: string, family: number }>>,
 *   allowInsecureLoopbackForTest?: boolean,
 * }} options
 * @returns {Promise<{
 *   socketPath: string,
 *   socketDir: string,
 *   sessionToken: string,
 *   policy: ReturnType<typeof validateEgressPolicy>,
 *   forbiddenSecretEnvNames: string[],
 *   getStats: () => { activeRequests: number, totalRequests: number, blockedRequests: number },
 *   close: () => Promise<void>,
 * }>}
 */
export async function createEgressGateway(options) {
  if (!options || typeof options !== "object") {
    throw policyError("INVALID_EGRESS_OPTIONS", "createEgressGateway 옵션 객체가 필요합니다.");
  }

  const allowTestLoopback = options.allowInsecureLoopbackForTest === true;
  const policy = validateEgressPolicy(options.policy, {
    allowInsecureLoopbackForTest: allowTestLoopback,
  });
  const hostEnv = options.hostEnv ?? process.env;
  const forbiddenSecretEnvNames = extractForbiddenSecretEnvNames(policy);
  const routeMap = new Map(policy.routes.map((r) => [r.id, r]));
  const sessionToken = `egress-stub-${randomBytes(32).toString("hex")}`;
  const pinnedLookup = createPinnedSafeLookup({
    resolver: options.resolver,
    allowInsecureLoopbackForTest: allowTestLoopback,
  });

  const auditLogPath = options.auditLogPath ? path.resolve(options.auditLogPath) : null;
  if (auditLogPath) {
    mkdirSync(path.dirname(auditLogPath), { recursive: true, mode: 0o700 });
  }

  /**
   * 시크릿·쿼리·본문을 0바이트로 배제한 메타데이터 전용 감사 로그를 기록한다.
   * @param {Record<string, any>} entry
   */
  const recordAudit = (entry) => {
    const safeEntry = {
      ts: new Date().toISOString(),
      mode: entry.mode,
      routeId: entry.routeId ?? null,
      method: entry.method ?? null,
      targetHost: entry.targetHost ?? null,
      statusCode: entry.statusCode ?? null,
      blockedReason: entry.blockedReason ?? null,
      bytesIn: entry.bytesIn ?? 0,
      bytesOut: entry.bytesOut ?? 0,
      durationMs: typeof entry.durationMs === "number" ? +entry.durationMs.toFixed(2) : 0,
    };
    if (typeof options.onAudit === "function") {
      try {
        options.onAudit(safeEntry);
      } catch {
        // 감사 콜백 오류로 요청 정리 중단 금지
      }
    }
    if (auditLogPath) {
      try {
        appendFileSync(auditLogPath, `${JSON.stringify(safeEntry)}\n`, {
          encoding: "utf8",
          mode: 0o600,
        });
      } catch {
        // 무시
      }
    }
  };

  let activeRequests = 0;
  let totalRequests = 0;
  let blockedRequests = 0;
  let closed = false;
  /** @type {Set<net.Socket>} */
  const openSockets = new Set();

  const sendJsonError = (res, statusCode, code, message, auditMeta) => {
    blockedRequests += 1;
    recordAudit({
      ...auditMeta,
      statusCode,
      blockedReason: code,
    });
    if (!res.headersSent && !res.writableEnded) {
      const payload = Buffer.from(JSON.stringify({ ok: false, error: code, message }), "utf8");
      res.writeHead(statusCode, {
        "content-type": "application/json; charset=utf-8",
        "content-length": String(payload.length),
        connection: "close",
      });
      res.end(payload);
    } else if (!res.writableEnded) {
      res.destroy();
    }
  };

  const server = http.createServer((req, res) => {
    const startPerf = performance.now();
    const method = String(req.method || "GET").toUpperCase();

    if (closed) {
      sendJsonError(res, 503, "EGRESS_GATEWAY_CLOSING", "게이트웨이가 종료 중입니다.", {
        mode: "reverse_inject",
        method,
      });
      return;
    }

    if (totalRequests >= policy.maxTotalRequests) {
      sendJsonError(res, 429, "EGRESS_TOTAL_LIMIT_EXCEEDED", "최대 요청 수 상한을 초과했습니다.", {
        mode: "reverse_inject",
        method,
      });
      return;
    }
    if (activeRequests >= policy.maxConcurrentRequests) {
      sendJsonError(res, 429, "EGRESS_CONCURRENCY_LIMIT_EXCEEDED", "동시 요청 수 상한을 초과했습니다.", {
        mode: "reverse_inject",
        method,
      });
      return;
    }

    totalRequests += 1;
    activeRequests += 1;
    let released = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let requestDeadlineTimer = null;
    const clearDeadlineTimer = () => {
      if (requestDeadlineTimer !== null) {
        clearTimeout(requestDeadlineTimer);
        requestDeadlineTimer = null;
      }
    };
    const releaseSlot = () => {
      clearDeadlineTimer();
      if (released) return;
      released = true;
      activeRequests = Math.max(0, activeRequests - 1);
    };
    res.once("close", releaseSlot);
    res.once("finish", releaseSlot);

    // 1. HTTP 요청 스머글링 검증 (rawHeaders 기반)
    const rawHeaderCheck = validateRawRequestHeaders(req.rawHeaders || []);
    if (!rawHeaderCheck.ok) {
      sendJsonError(res, 400, rawHeaderCheck.code, rawHeaderCheck.message, {
        mode: "reverse_inject",
        method,
        durationMs: performance.now() - startPerf,
      });
      return;
    }

    // 2. 라우트·경로 순회·접두어 경계 검증
    const parsedTarget = parseAndValidateReverseTarget(req.url || "", routeMap);
    if (!parsedTarget.ok) {
      sendJsonError(res, parsedTarget.statusCode, parsedTarget.code, parsedTarget.message, {
        mode: "reverse_inject",
        method,
        durationMs: performance.now() - startPerf,
      });
      return;
    }

    const { route, targetUrl } = parsedTarget;

    // 3. 세션 스텁 토큰 검증 (상수 시간 비교)
    if (policy.requireSessionToken) {
      const cands = extractSessionStubCandidates(req.headers);
      const validStub = cands.some((c) => verifySessionStubConstantTime(c, sessionToken));
      if (!validStub) {
        sendJsonError(res, 403, "EGRESS_INVALID_SESSION_TOKEN", "유효한 Egress 세션 토큰이 필요합니다.", {
          mode: "reverse_inject",
          routeId: route.id,
          method,
          targetHost: route.upstreamHostname,
          durationMs: performance.now() - startPerf,
        });
        return;
      }
    }

    // 4. 허용 HTTP 메서드 검증
    if (!route.allowedMethods.includes(method)) {
      sendJsonError(res, 405, "EGRESS_METHOD_NOT_ALLOWED", `허용되지 않은 HTTP 메서드입니다: ${method}`, {
        mode: "reverse_inject",
        routeId: route.id,
        method,
        targetHost: route.upstreamHostname,
        durationMs: performance.now() - startPerf,
      });
      return;
    }

    // 5. 사전 Content-Length 바이트 상한 검증
    if (rawHeaderCheck.contentLength !== null && rawHeaderCheck.contentLength > route.maxRequestBytes) {
      sendJsonError(res, 413, "EGRESS_REQUEST_TOO_LARGE", "요청 본문 크기가 상한을 초과했습니다.", {
        mode: "reverse_inject",
        routeId: route.id,
        method,
        targetHost: route.upstreamHostname,
        durationMs: performance.now() - startPerf,
      });
      return;
    }

    // 6. 인바운드 헤더 스크러빙 + 호스트 메모리 전용 시크릿 주입
    /** @type {Record<string, string | string[]>} */
    const outHeaders = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lowerKey = k.toLowerCase();
      if (v === undefined) continue;
      if (STRIPPED_INBOUND_SET.has(lowerKey) || rawHeaderCheck.connectionTokens.has(lowerKey)) {
        continue;
      }
      outHeaders[lowerKey] = v;
    }
    outHeaders.host = targetUrl.host;

    if (route.auth) {
      let secretVal = "";
      if (route.auth.secretResolver) {
        const resolved = route.auth.secretResolver();
        secretVal = typeof resolved === "string" ? resolved : "";
      } else if (route.auth.secretEnv) {
        const envVal = hostEnv?.[route.auth.secretEnv];
        secretVal = typeof envVal === "string" ? envVal : "";
      }
      if (!secretVal) {
        sendJsonError(
          res,
          503,
          "EGRESS_SECRET_UNAVAILABLE",
          `호스트 자격증명(route=${route.id})을 해석할 수 없습니다.`,
          {
            mode: "reverse_inject",
            routeId: route.id,
            method,
            targetHost: route.upstreamHostname,
            durationMs: performance.now() - startPerf,
          }
        );
        return;
      }
      const injectedHeaderVal = `${route.auth.prefix}${secretVal}`;
      if (/[\r\n\x00]/.test(injectedHeaderVal)) {
        sendJsonError(res, 503, "EGRESS_SECRET_INVALID", "호스트 자격증명에 허용되지 않는 제어 문자가 포함되었습니다.", {
          mode: "reverse_inject",
          routeId: route.id,
          method,
          targetHost: route.upstreamHostname,
          durationMs: performance.now() - startPerf,
        });
        return;
      }
      outHeaders[route.auth.headerName.toLowerCase()] = injectedHeaderVal;
    }

    // 7. 요청 전체 하드 데드라인 타이머(Nit-2: slow-drip 요청·응답 지연 차단) + 본문 수신 후 단일 DNS 피닝 업스트림 호출
    /** @type {Buffer[]} */
    const bodyChunks = [];
    let bytesIn = 0;
    let bodyAborted = false;
    let deadlineExceeded = false;
    /** @type {http.ClientRequest | null} */
    let activeUpReq = null;
    /** @type {http.IncomingMessage | null} */
    let activeUpRes = null;

    requestDeadlineTimer = setTimeout(() => {
      if (res.writableEnded || deadlineExceeded) return;
      deadlineExceeded = true;
      bodyAborted = true;
      if (activeUpRes && !activeUpRes.destroyed) activeUpRes.destroy();
      if (activeUpReq && !activeUpReq.destroyed) activeUpReq.destroy();
      if (!req.destroyed) req.destroy();
      sendJsonError(
        res,
        504,
        "EGRESS_REQUEST_DEADLINE_EXCEEDED",
        `요청 전체 하드 데드라인(${route.timeoutMs}ms)을 초과하여 연결을 중단했습니다.`,
        {
          mode: "reverse_inject",
          routeId: route.id,
          method,
          targetHost: route.upstreamHostname,
          bytesIn,
          durationMs: performance.now() - startPerf,
        }
      );
    }, route.timeoutMs);
    if (typeof requestDeadlineTimer.unref === "function") {
      requestDeadlineTimer.unref();
    }

    req.on("data", (/** @type {Buffer} */ chunk) => {
      if (bodyAborted || deadlineExceeded) return;
      bytesIn += chunk.length;
      if (bytesIn > route.maxRequestBytes) {
        bodyAborted = true;
        sendJsonError(res, 413, "EGRESS_REQUEST_TOO_LARGE", "요청 본문 크기가 상한을 초과했습니다.", {
          mode: "reverse_inject",
          routeId: route.id,
          method,
          targetHost: route.upstreamHostname,
          bytesIn,
          durationMs: performance.now() - startPerf,
        });
        req.destroy();
        return;
      }
      bodyChunks.push(chunk);
    });

    req.on("error", () => {
      bodyAborted = true;
    });

    req.on("end", () => {
      if (bodyAborted || deadlineExceeded || res.writableEnded) return;
      const bodyBuf = bodyChunks.length > 0 ? Buffer.concat(bodyChunks) : null;
      if (bodyBuf && bodyBuf.length > 0) {
        outHeaders["content-length"] = String(bodyBuf.length);
      } else {
        delete outHeaders["content-length"];
      }

      const transport = route.upstreamProtocol === "https:" ? https : http;
      const reqOpts = {
        method,
        hostname: targetUrl.hostname,
        port: route.upstreamPort,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        headers: outHeaders,
        agent: false,
        autoSelectFamily: false,
        lookup: pinnedLookup,
        timeout: route.timeoutMs,
        ...(route.upstreamProtocol === "https:"
          ? {
              servername: targetUrl.hostname,
              minVersion: "TLSv1.2",
              rejectUnauthorized: !allowTestLoopback,
            }
          : {}),
      };

      const upReq = transport.request(reqOpts, (upRes) => {
        activeUpRes = upRes;
        if (deadlineExceeded) {
          upRes.destroy();
          return;
        }
        const upStatus = upRes.statusCode ?? 502;

        // 8. 30x Redirect 자동 추종 금지 및 교차 오리진 자격증명 유출 원천 차단
        if (REDIRECT_STATUS_CODES.has(upStatus)) {
          upRes.destroy();
          sendJsonError(
            res,
            502,
            "EGRESS_REDIRECT_BLOCKED",
            `업스트림 리다이렉트(${upStatus})는 자격증명 유출 방지를 위해 차단되었습니다.`,
            {
              mode: "reverse_inject",
              routeId: route.id,
              method,
              targetHost: route.upstreamHostname,
              bytesIn,
              durationMs: performance.now() - startPerf,
            }
          );
          return;
        }

        const stripRespSet = new Set([...STRIPPED_RESPONSE_HEADERS, ...route.stripResponseHeaders]);
        /** @type {Record<string, string | string[]>} */
        const cleanRespHeaders = {};
        for (const [k, v] of Object.entries(upRes.headers)) {
          const lowerK = k.toLowerCase();
          if (v === undefined || stripRespSet.has(lowerK)) continue;
          cleanRespHeaders[lowerK] = v;
        }

        res.writeHead(upStatus, cleanRespHeaders);

        let bytesOut = 0;
        let respOverflow = false;
        upRes.on("data", (/** @type {Buffer} */ chunk) => {
          if (respOverflow || deadlineExceeded) return;
          bytesOut += chunk.length;
          if (bytesOut > route.maxResponseBytes) {
            respOverflow = true;
            blockedRequests += 1;
            recordAudit({
              mode: "reverse_inject",
              routeId: route.id,
              method,
              targetHost: route.upstreamHostname,
              statusCode: 502,
              blockedReason: "EGRESS_RESPONSE_TOO_LARGE",
              bytesIn,
              bytesOut,
              durationMs: performance.now() - startPerf,
            });
            upRes.destroy();
            res.destroy();
            return;
          }
          res.write(chunk);
        });

        upRes.on("end", () => {
          if (respOverflow || deadlineExceeded) return;
          clearDeadlineTimer();
          if (!res.writableEnded) res.end();
          recordAudit({
            mode: "reverse_inject",
            routeId: route.id,
            method,
            targetHost: route.upstreamHostname,
            statusCode: upStatus,
            blockedReason: null,
            bytesIn,
            bytesOut,
            durationMs: performance.now() - startPerf,
          });
        });

        upRes.on("error", () => {
          if (!res.writableEnded) res.destroy();
        });
      });
      activeUpReq = upReq;

      upReq.on("timeout", () => {
        upReq.destroy(policyError("EGRESS_UPSTREAM_TIMEOUT", "업스트림 응답 시간이 초과되었습니다."));
      });

      upReq.on("error", (err) => {
        if (deadlineExceeded) return;
        const code =
          err && typeof err === "object" && typeof err.code === "string" && err.code.startsWith("EGRESS_")
            ? err.code
            : "EGRESS_UPSTREAM_ERROR";
        const statusCode =
          code === "EGRESS_FORBIDDEN_IP" || code === "EGRESS_FORBIDDEN_HOST"
            ? 403
            : code === "EGRESS_UPSTREAM_TIMEOUT"
              ? 504
              : 502;
        sendJsonError(
          res,
          statusCode,
          code,
          err instanceof Error ? err.message : "업스트림 연결 오류",
          {
            mode: "reverse_inject",
            routeId: route.id,
            method,
            targetHost: route.upstreamHostname,
            bytesIn,
            durationMs: performance.now() - startPerf,
          }
        );
      });

      if (bodyBuf && bodyBuf.length > 0) {
        upReq.end(bodyBuf);
      } else {
        upReq.end();
      }
    });
  });

  // HTTP 클라이언트 파서 오류(불량 스머글링 프레임 등) 시 명시적 400 응답 후 종료
  server.on("clientError", (_err, socket) => {
    blockedRequests += 1;
    recordAudit({
      mode: "reverse_inject",
      statusCode: 400,
      blockedReason: "EGRESS_HTTP_PARSE_ERROR",
    });
    if (socket.writable) {
      socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    } else {
      socket.destroy();
    }
  });

  // Mode 2: connect_allowlist (표준 HTTPS_PROXY 도메인·포트 허용목록 터널, 비-MITM)
  server.on("connect", (req, clientSocket, head) => {
    const startPerf = performance.now();
    openSockets.add(clientSocket);
    clientSocket.once("close", () => openSockets.delete(clientSocket));

    const rejectConnect = (statusLine, statusCode, reason, targetHost = null) => {
      blockedRequests += 1;
      recordAudit({
        mode: "connect_allowlist",
        method: "CONNECT",
        targetHost,
        statusCode,
        blockedReason: reason,
        durationMs: performance.now() - startPerf,
      });
      if (clientSocket.writable) {
        clientSocket.end(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\n\r\n`);
      } else {
        clientSocket.destroy();
      }
    };

    if (closed) {
      rejectConnect("503 Service Unavailable", 503, "EGRESS_GATEWAY_CLOSING");
      return;
    }
    if (totalRequests >= policy.maxTotalRequests) {
      rejectConnect("429 Too Many Requests", 429, "EGRESS_TOTAL_LIMIT_EXCEEDED");
      return;
    }
    if (activeRequests >= policy.maxConcurrentRequests) {
      rejectConnect("429 Too Many Requests", 429, "EGRESS_CONCURRENCY_LIMIT_EXCEEDED");
      return;
    }

    const rawAuthority = String(req.url || "").trim();
    const match = /^([^:\s/@[\]]+):(\d{1,5})$/.exec(rawAuthority);
    if (!match) {
      rejectConnect("400 Bad Request", 400, "EGRESS_CONNECT_INVALID_AUTHORITY");
      return;
    }
    const targetHost = match[1].toLowerCase();
    const targetPort = Number(match[2]);
    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
      rejectConnect("400 Bad Request", 400, "EGRESS_CONNECT_INVALID_PORT", targetHost);
      return;
    }

    const allowedPorts = policy.allowedConnectHosts[targetHost];
    if (!allowedPorts || !allowedPorts.includes(targetPort)) {
      rejectConnect("403 Forbidden", 403, "EGRESS_CONNECT_HOST_OR_PORT_DENIED", targetHost);
      return;
    }

    totalRequests += 1;
    activeRequests += 1;
    let released = false;
    const releaseSlot = () => {
      if (released) return;
      released = true;
      activeRequests = Math.max(0, activeRequests - 1);
    };

    resolvePinnedSafeIp(targetHost, {
      resolver: options.resolver,
      allowInsecureLoopbackForTest: allowTestLoopback,
    })
      .then((pinned) => {
        if (closed || clientSocket.destroyed) {
          releaseSlot();
          return;
        }
        const upstreamSocket = net.createConnection({
          host: pinned.address,
          port: targetPort,
          family: pinned.family,
          autoSelectFamily: false,
        });
        openSockets.add(upstreamSocket);
        upstreamSocket.once("close", () => openSockets.delete(upstreamSocket));

        let bytesIn = 0;
        let bytesOut = 0;
        let tunnelEstablished = false;
        let finalized = false;

        const finishTunnel = (blockedReason = null, statusCode = 200) => {
          if (finalized) return;
          finalized = true;
          releaseSlot();
          if (blockedReason) blockedRequests += 1;
          recordAudit({
            mode: "connect_allowlist",
            method: "CONNECT",
            targetHost,
            statusCode,
            blockedReason,
            bytesIn,
            bytesOut,
            durationMs: performance.now() - startPerf,
          });
          if (!clientSocket.destroyed) clientSocket.destroy();
          if (!upstreamSocket.destroyed) upstreamSocket.destroy();
        };

        upstreamSocket.setTimeout(policy.connectIdleTimeoutMs, () => {
          finishTunnel("EGRESS_CONNECT_IDLE_TIMEOUT", tunnelEstablished ? 200 : 504);
        });
        clientSocket.setTimeout(policy.connectIdleTimeoutMs, () => {
          finishTunnel("EGRESS_CONNECT_IDLE_TIMEOUT", tunnelEstablished ? 200 : 504);
        });

        upstreamSocket.once("connect", () => {
          tunnelEstablished = true;
          clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
          if (head && head.length > 0) {
            bytesIn += head.length;
            if (bytesIn > policy.maxConnectBytes) {
              finishTunnel("EGRESS_CONNECT_BYTE_LIMIT", 200);
              return;
            }
            upstreamSocket.write(head);
          }

          clientSocket.on("data", (/** @type {Buffer} */ chunk) => {
            bytesIn += chunk.length;
            if (bytesIn + bytesOut > policy.maxConnectBytes) {
              finishTunnel("EGRESS_CONNECT_BYTE_LIMIT", 200);
              return;
            }
            if (!upstreamSocket.destroyed) upstreamSocket.write(chunk);
          });
          upstreamSocket.on("data", (/** @type {Buffer} */ chunk) => {
            bytesOut += chunk.length;
            if (bytesIn + bytesOut > policy.maxConnectBytes) {
              finishTunnel("EGRESS_CONNECT_BYTE_LIMIT", 200);
              return;
            }
            if (!clientSocket.destroyed) clientSocket.write(chunk);
          });

          clientSocket.once("end", () => {
            if (!upstreamSocket.destroyed) upstreamSocket.end();
          });
          upstreamSocket.once("end", () => {
            if (!clientSocket.destroyed) clientSocket.end();
          });
        });

        upstreamSocket.once("error", () => {
          if (!tunnelEstablished && clientSocket.writable) {
            clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
          }
          finishTunnel(tunnelEstablished ? null : "EGRESS_CONNECT_UPSTREAM_ERROR", tunnelEstablished ? 200 : 502);
        });
        clientSocket.once("error", () => finishTunnel(null, tunnelEstablished ? 200 : 499));
        upstreamSocket.once("close", () => finishTunnel(null, tunnelEstablished ? 200 : 502));
        clientSocket.once("close", () => finishTunnel(null, tunnelEstablished ? 200 : 499));
      })
      .catch((err) => {
        releaseSlot();
        const code =
          err && typeof err === "object" && typeof err.code === "string"
            ? err.code
            : "EGRESS_DNS_FAILED";
        const isForbidden = code === "EGRESS_FORBIDDEN_IP" || code === "EGRESS_FORBIDDEN_HOST";
        rejectConnect(
          isForbidden ? "403 Forbidden" : "502 Bad Gateway",
          isForbidden ? 403 : 502,
          code,
          targetHost
        );
      });
  });

  server.on("connection", (sock) => {
    openSockets.add(sock);
    sock.once("close", () => openSockets.delete(sock));
  });

  const { socketDir, socketPath } = allocatePrivateSocketPath(options.socketDir);

  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.off("error", reject);
        resolve(undefined);
      });
    });
    chmodSync(socketPath, 0o600);
  } catch (err) {
    rmSync(socketDir, { recursive: true, force: true });
    throw err;
  }

  const close = async () => {
    if (closed) return;
    closed = true;
    for (const sock of openSockets) {
      try {
        sock.destroy();
      } catch {
        // 무시
      }
    }
    openSockets.clear();
    await new Promise((resolve) => {
      try {
        server.close(() => resolve(undefined));
      } catch {
        resolve(undefined);
      }
    });
    try {
      if (existsSync(socketPath)) unlinkSync(socketPath);
    } catch {
      // 무시
    }
    try {
      rmSync(socketDir, { recursive: true, force: true });
    } catch {
      // 무시
    }
  };

  return {
    socketPath,
    socketDir,
    sessionToken,
    policy,
    forbiddenSecretEnvNames,
    getStats: () => ({
      activeRequests,
      totalRequests,
      blockedRequests,
    }),
    close,
  };
}

/**
 * `egress-gateway` CLI 진입점 (`validate`, `probe-ip`).
 * @param {string[]} [argv]
 */
export async function main(argv = process.argv.slice(2)) {
  const cmd = argv[0];
  const compact = argv.includes("--compact");
  const emit = (obj) => console.log(compact ? JSON.stringify(obj) : JSON.stringify(obj, null, 2));

  if (!cmd || cmd === "-h" || cmd === "--help") {
    console.log(
      [
        "사용법:",
        "  egress-gateway.mjs validate --policy <policy.json> [--compact]",
        "  egress-gateway.mjs probe-ip <ip-or-host> [--compact]",
      ].join("\n")
    );
    return;
  }

  if (cmd === "validate") {
    const idx = argv.indexOf("--policy");
    const policyFile = idx !== -1 ? argv[idx + 1] : null;
    if (!policyFile) {
      emit({ ok: false, error: "--policy <policy.json> 인자가 필요합니다." });
      process.exitCode = 2;
      return;
    }
    try {
      const raw = JSON.parse(readFileSync(path.resolve(policyFile), "utf8"));
      const normalized = validateEgressPolicy(raw);
      emit({
        ok: true,
        schemaVersion: normalized.schemaVersion,
        routeCount: normalized.routes.length,
        connectHostCount: Object.keys(normalized.allowedConnectHosts).length,
        requireSessionToken: normalized.requireSessionToken,
        forbiddenSecretEnvNames: extractForbiddenSecretEnvNames(normalized),
      });
    } catch (err) {
      emit({
        ok: false,
        code: err?.code || "INVALID_EGRESS_POLICY",
        error: err instanceof Error ? err.message : String(err),
      });
      process.exitCode = 2;
    }
    return;
  }

  if (cmd === "probe-ip") {
    const target = argv[1];
    if (!target) {
      emit({ ok: false, error: "검사할 IP 또는 호스트명을 지정하세요." });
      process.exitCode = 2;
      return;
    }
    const ipFamily = net.isIP(target.trim());
    emit({
      ok: true,
      input: target,
      isIpLiteral: ipFamily !== 0,
      ipFamily,
      forbiddenIp: ipFamily !== 0 ? isForbiddenIpAddress(target) : null,
      forbiddenHostname: isForbiddenHostname(target),
    });
    return;
  }

  emit({ ok: false, error: `알 수 없는 서브커맨드입니다: '${cmd}'` });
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
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
