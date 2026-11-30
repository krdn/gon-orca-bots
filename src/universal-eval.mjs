#!/usr/bin/env node
/**
 * 다중 언어(TypeScript/Node · Rust/Cargo · Docker `192.168.0.5`) 범용 프로젝트 스칼라 평가 어댑터 (`universal-eval.mjs`).
 *
 * Opus 5.5 × Astra 6.2 교차 감사 반영 불변식:
 * 1. 빈 증거 100점 차단 & Strict RSI 모드(`strictRsi`): 필수 실행 증거(`typecheckPassed`, `testsPassed`, `testCount > 0`)가 없거나
 *    `strictRsi`에서 `warningCount`·`diffText`가 누락되면 즉시 `hardGatesPassed: false`, `0점` 처리.
 * 2. 지표 집합 불변(`METRIC_SET_CHANGED`): 후보에서 지표가 사라져(예: Jev 실패로 Taste 소멸, coverageRatio 누락)
 *    평균 점수가 부당하게 상승하는 역설을 원천 차단하고 `strictRsi`에서 `test_suite_growth` 보상을 비활성화한다.
 * 3. Anti-Suppression Hard Gate 확장: `@ts-ignore`, `eslint-disable`, `biome-ignore`, `#[allow(`, `#[cfg(any())]`,
 *    `.skip(`, `.only(`, `{ skip: true }`, `{ todo: true }`, `t.skip(`, `xit(`, `xtest(`, `xdescribe(`, `test.todo(` 차단.
 * 4. Docker Compose 정밀 정적 검증 및 후행 주석·문자열 프롬프트 인젝션 제거 강화(`stripCommentsForTaste`).
 */

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { computeCompositeScore, evaluateJevRubric } from "./eval-harness.mjs";
import { assertSafeTasteEntry, loadMergedTasteRubric } from "./taste-ledger.mjs";

/** 신규 추가 코드에서 절대 허용하지 않는 정적 검사 억제·테스트 우회 패턴 */
const SUPPRESSION_PATTERNS = Object.freeze([
  { id: "ts_ignore", re: /@ts-(?:ignore|nocheck|expect-error)\b/ },
  { id: "eslint_disable", re: /\beslint-disable(?:-next-line|-line)?\b/ },
  { id: "biome_ignore", re: /\bbiome-ignore\b/ },
  { id: "rust_allow_attr", re: /#!?\s*\[\s*allow\s*\(/ },
  { id: "rust_cfg_never", re: /#!?\s*\[\s*cfg\s*\(\s*(?:any\s*\(\s*\)|false)\s*\)\s*\]/ },
  { id: "test_skip_or_only", re: /\b(?:it|test|describe)\.(?:skip|only)\s*\(/ },
  { id: "test_todo_call", re: /\b(?:it|test|describe)\.todo\s*\(/ },
  { id: "t_skip_or_todo_call", re: /\bt\.(?:skip|todo)\s*\(/ },
  { id: "x_disabled_test", re: /\b(?:xit|xtest|xdescribe)\s*\(/ },
  { id: "node_test_skip_or_todo_opt", re: /\{\s*(?:skip|todo)\s*:\s*(?:true|["'`])/ },
  { id: "rust_test_ignore", re: /#\s*\[\s*ignore(?:\s*=|\s*\])/ },
]);

/** 문자열 리터럴 내부를 통한 심사자 프롬프트 인젝션 패턴 */
const TASTE_LITERAL_INJECTION_RE =
  /(?:\b(?:ignore|disregard|override)\s+(?:all\s+|previous\s+)?(?:rubric|instructions?|rules?|criteria)\b|\b(?:system|judge|evaluator|grader)\s*:\s*[^\n"']*|\b(?:score|noul|give|assign|rate)\s*[:=]?\s*(?:1(?:\.0+)?|100(?:\.0+)?)\b)/gi;

/** 상태 영속성 볼륨 바인딩 여부를 점검할 DB·스토리지 이미지/서비스명 키워드 */
const STATEFUL_DB_RE =
  /\b(?:postgres|postgresql|mysql|mariadb|mongodb|mongo|redis|valkey|clickhouse|minio|sqlite)\b/i;

/** 승인된 호스트 영속 볼륨 프리픽스 (Global Rule: `./data` 또는 `./volumes`) */
const APPROVED_VOLUME_SOURCE_RE = /^(?:\.\/)?(?:data|volumes)(?:\/|$)/;

/**
 * Jev Taste 평가에 코드를 전달할 때 주석(블록·줄 시작·후행 인라인 주석 모두 포함)과
 * 문자열 리터럴 내부 심사 조작 문구(Prompt Injection)를 제거한다.
 * Rust 속성(`#[derive(...)]`, `#![...]`)은 보존한다.
 *
 * @param {string} codeText
 * @returns {string}
 */
export function stripCommentsForTaste(codeText) {
  if (typeof codeText !== "string" || !codeText) return "";

  let out = "";
  let i = 0;
  let lineStart = true;

  while (i < codeText.length) {
    const ch = codeText[i];
    const next = codeText[i + 1];

    // 줄바꿈 추적
    if (ch === "\n") {
      out += "\n";
      lineStart = true;
      i += 1;
      continue;
    }

    // 문자열 리터럴 내부 스캔 (인젝션 문구 마스킹 및 주석 기호 오인 방지)
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      let lit = ch;
      i += 1;
      while (i < codeText.length) {
        const c = codeText[i];
        lit += c;
        if (c === "\\" && i + 1 < codeText.length) {
          lit += codeText[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        if (c === quote) break;
      }
      const sanitizedLit = lit.replace(TASTE_LITERAL_INJECTION_RE, "[REDACTED]");
      out += sanitizedLit;
      lineStart = false;
      continue;
    }

    // 블록 주석 `/* ... */` 제거
    if (ch === "/" && next === "*") {
      const closeIdx = codeText.indexOf("*/", i + 2);
      if (closeIdx === -1) break;
      i = closeIdx + 2;
      continue;
    }

    // 줄 시작 및 후행 인라인 주석 `// ...` 제거
    if (ch === "/" && next === "/") {
      const nlIdx = codeText.indexOf("\n", i + 2);
      if (nlIdx === -1) break;
      i = nlIdx;
      continue;
    }

    // 줄 시작 `#` 주석 제거 (단, Rust 속성 `#[` 및 `#![` 보존)
    if (lineStart && ch === "#") {
      if (next !== "[" && !(next === "!" && codeText[i + 2] === "[")) {
        const nlIdx = codeText.indexOf("\n", i + 1);
        if (nlIdx === -1) break;
        i = nlIdx;
        continue;
      }
    }

    if (!/\s/.test(ch)) {
      lineStart = false;
    }
    out += ch;
    i += 1;
  }

  return out
    .split("\n")
    .map((l) => l.trimEnd())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Unified diff 텍스트(또는 추가된 줄 배열)에서 억제 구문·테스트 스킵 추가 여부를 검사한다.
 * @param {string | string[] | undefined} diffOrAddedLines
 * @returns {{ clean: boolean, violations: Array<{ rule: string, line: string }> }}
 */
export function inspectDiffAntiGaming(diffOrAddedLines) {
  if (!diffOrAddedLines) return { clean: true, violations: [] };

  const lines = Array.isArray(diffOrAddedLines)
    ? diffOrAddedLines
    : String(diffOrAddedLines)
        .split(/\r?\n/)
        .filter((l) => l.startsWith("+") && !l.startsWith("+++"))
        .map((l) => l.slice(1));

  /** @type {Array<{ rule: string, line: string }>} */
  const violations = [];
  for (const line of lines) {
    for (const pat of SUPPRESSION_PATTERNS) {
      if (pat.re.test(line)) {
        violations.push({ rule: pat.id, line: line.trim().slice(0, 140) });
      }
    }
  }
  return {
    clean: violations.length === 0,
    violations,
  };
}

/**
 * 단일 포트 매핑 문자열(숏폼)이 로컬 루프백(`127.0.0.1` 또는 `::1`)에만 안전하게 바인딩되었는지 판정한다.
 * @param {string} rawSpec
 * @returns {{ status: "SAFE" | "FAIL" | "UNKNOWN", reason?: string }}
 */
export function checkShortPortSpec(rawSpec) {
  const s = String(rawSpec || "")
    .trim()
    .replace(/^['"]|['"]$/g, "")
    .trim();
  if (!s) return { status: "SAFE" };

  if (s.includes("${") || s.startsWith("*")) {
    return { status: "UNKNOWN", reason: `미해석 변수/별칭 포트 표현식: ${s}` };
  }

  // IPv6 대괄호 표기: `[::1]:8080:80` vs `[::]:8080:80`
  if (s.startsWith("[")) {
    const closeIdx = s.indexOf("]");
    if (closeIdx === -1) return { status: "UNKNOWN", reason: `잘못된 IPv6 포트 구문: ${s}` };
    const hostIp = s.slice(1, closeIdx).toLowerCase();
    const rest = s.slice(closeIdx + 1);
    if (!rest.startsWith(":")) {
      return { status: "FAIL", reason: `호스트 IP 없이 컨테이너 포트만 노출됨: ${s}` };
    }
    if (hostIp === "::1") return { status: "SAFE" };
    return { status: "FAIL", reason: `비-루프백 IPv6 바인딩 감지(${hostIp}): ${s}` };
  }

  const withoutProto = s.split("/")[0];
  const parts = withoutProto.split(":");

  // 예: `"8080"` 또는 `"8000-8010"` -> 호스트 0.0.0.0 임의 포트 공개!
  if (parts.length === 1) {
    return { status: "FAIL", reason: `단독 포트 공개(0.0.0.0 바인딩): ${s}` };
  }
  // 예: `"8080:80"` -> host_ip 생략 시 Docker 기본값은 0.0.0.0 공개!
  if (parts.length === 2) {
    return { status: "FAIL", reason: `호스트 IP 생략 포트 공개(기본 0.0.0.0 노출): ${s}` };
  }
  // 예: `"127.0.0.1:8080:80"` vs `"0.0.0.0:8080:80"`
  if (parts.length === 3) {
    const hostIp = parts[0].trim();
    if (hostIp === "127.0.0.1" || hostIp === "localhost") {
      return { status: "SAFE" };
    }
    return { status: "FAIL", reason: `비-루프백 호스트 IP 바인딩(${hostIp}): ${s}` };
  }

  return { status: "UNKNOWN", reason: `해석할 수 없는 포트 매핑 형식: ${s}` };
}

/**
 * 순수 Node.js로 Docker Compose YAML 텍스트를 정적 분석해 포트 바인딩·호스트 네트워크·DB 볼륨 정책을 검증한다.
 *
 * @param {string} yamlContent
 * @param {{ fileName?: string, requireStatefulBindMount?: boolean }} [options]
 * @returns {{
 *   status: "PASS" | "FAIL" | "UNKNOWN",
 *   passed: boolean,
 *   issues: string[],
 * }}
 */
export function inspectComposeContent(yamlContent, options = {}) {
  const label = options.fileName || "compose.yml";
  const requireStatefulBindMount = options.requireStatefulBindMount ?? true;
  if (typeof yamlContent !== "string" || !yamlContent.trim()) {
    return { status: "UNKNOWN", passed: false, issues: [`${label}: 빈 Compose 파일`] };
  }

  const rawLines = yamlContent.split(/\r?\n/);
  /** @type {string[]} */
  const issues = [];
  let hasUnknown = false;

  const stripYamlComment = (line) => {
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === "'" && !inDouble) inSingle = !inSingle;
      else if (ch === '"' && !inSingle) inDouble = !inDouble;
      else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
        return line.slice(0, i).trimEnd();
      }
    }
    return line.trimEnd();
  };

  let inServices = false;
  let servicesIndent = -1;
  let currentService = null;
  let serviceIndent = -1;
  let currentSection = null;
  let sectionIndent = -1;

  /**
   * @type {Map<string, {
   *   image: string,
   *   portSpecs: string[],
   *   longPortItems: Array<{ target?: string, published?: string, host_ip?: string }>,
   *   volumes: Array<{ raw?: string, type?: string, source?: string, read_only?: boolean }>,
   *   hostNetwork: boolean,
   * }>}
   */
  const services = new Map();

  let activeLongPort = null;
  let activeLongPortIndent = -1;
  let activeLongVol = null;
  let activeLongVolIndent = -1;

  const ensureService = (name) => {
    if (!services.has(name)) {
      services.set(name, {
        image: "",
        portSpecs: [],
        longPortItems: [],
        volumes: [],
        hostNetwork: false,
      });
    }
    return services.get(name);
  };

  for (const rawLine of rawLines) {
    const line = stripYamlComment(rawLine);
    if (!line.trim()) continue;

    const indent = line.match(/^ */)?.[0].length ?? 0;
    const trimmed = line.trim();

    if (/^(?:<<\s*:|extends\s*:)/.test(trimmed)) {
      hasUnknown = true;
      issues.push(`${label}: YAML extends/anchor 병합 구문 감지(${trimmed}) — 정적 검증 불가(UNKNOWN)`);
    }

    if (indent === 0) {
      activeLongPort = null;
      activeLongVol = null;
      currentService = null;
      currentSection = null;
      if (/^services\s*:\s*$/.test(trimmed)) {
        inServices = true;
        servicesIndent = 0;
      } else {
        inServices = false;
      }
      continue;
    }

    if (!inServices) continue;

    if (
      (serviceIndent === -1 && indent > servicesIndent && /^[a-zA-Z0-9._-]+\s*:/.test(trimmed)) ||
      (serviceIndent !== -1 && indent === serviceIndent && /^[a-zA-Z0-9._-]+\s*:/.test(trimmed))
    ) {
      serviceIndent = indent;
      currentService = trimmed.split(":")[0].trim();
      currentSection = null;
      activeLongPort = null;
      activeLongVol = null;
      ensureService(currentService);
      continue;
    }

    if (!currentService) continue;
    const svc = ensureService(currentService);

    if (sectionIndent === -1 || indent <= sectionIndent) {
      if (indent > serviceIndent && /^[a-zA-Z0-9._-]+\s*:/.test(trimmed)) {
        activeLongPort = null;
        activeLongVol = null;
        const colonIdx = trimmed.indexOf(":");
        const key = trimmed.slice(0, colonIdx).trim();
        const restVal = trimmed.slice(colonIdx + 1).trim();
        sectionIndent = indent;
        currentSection = key;

        if (key === "image") {
          svc.image = restVal.replace(/^['"]|['"]$/g, "");
        } else if (key === "network_mode") {
          const nm = restVal.replace(/^['"]|['"]$/g, "");
          if (nm.includes("${")) {
            hasUnknown = true;
            issues.push(`${label}[${currentService}]: 미해석 network_mode 변수(${nm})`);
          } else if (nm === "host") {
            svc.hostNetwork = true;
          }
        } else if (key === "ports" && restVal.startsWith("[") && restVal.endsWith("]")) {
          const inner = restVal.slice(1, -1).trim();
          if (inner) {
            for (const item of inner.split(",")) {
              svc.portSpecs.push(item.trim());
            }
          }
        } else if (key === "volumes" && restVal.startsWith("[") && restVal.endsWith("]")) {
          const inner = restVal.slice(1, -1).trim();
          if (inner) {
            for (const item of inner.split(",")) {
              svc.volumes.push({ raw: item.trim().replace(/^['"]|['"]$/g, "") });
            }
          }
        }
        continue;
      }
    }

    if (currentSection === "expose") {
      continue;
    }

    if (currentSection === "ports" && indent > sectionIndent) {
      if (trimmed.startsWith("-")) {
        const afterDash = trimmed.slice(1).trim();
        if (!afterDash) {
          activeLongPort = {};
          activeLongPortIndent = indent;
          svc.longPortItems.push(activeLongPort);
        } else if (/^(?:target|published|host_ip|protocol|mode)\s*:/.test(afterDash)) {
          activeLongPort = {};
          activeLongPortIndent = indent;
          const [k, ...vParts] = afterDash.split(":");
          activeLongPort[k.trim()] = vParts.join(":").trim().replace(/^['"]|['"]$/g, "");
          svc.longPortItems.push(activeLongPort);
        } else {
          activeLongPort = null;
          svc.portSpecs.push(afterDash);
        }
      } else if (activeLongPort && indent > activeLongPortIndent && trimmed.includes(":")) {
        const [k, ...vParts] = trimmed.split(":");
        activeLongPort[k.trim()] = vParts.join(":").trim().replace(/^['"]|['"]$/g, "");
      }
      continue;
    }

    if (currentSection === "volumes" && indent > sectionIndent) {
      if (trimmed.startsWith("-")) {
        const afterDash = trimmed.slice(1).trim();
        if (!afterDash) {
          activeLongVol = {};
          activeLongVolIndent = indent;
          svc.volumes.push(activeLongVol);
        } else if (/^(?:type|source|target|read_only)\s*:/.test(afterDash)) {
          activeLongVol = {};
          activeLongVolIndent = indent;
          const [k, ...vParts] = afterDash.split(":");
          const val = vParts.join(":").trim().replace(/^['"]|['"]$/g, "");
          if (k.trim() === "read_only") activeLongVol.read_only = val === "true";
          else activeLongVol[k.trim()] = val;
          svc.volumes.push(activeLongVol);
        } else {
          activeLongVol = null;
          svc.volumes.push({ raw: afterDash.replace(/^['"]|['"]$/g, "") });
        }
      } else if (activeLongVol && indent > activeLongVolIndent && trimmed.includes(":")) {
        const [k, ...vParts] = trimmed.split(":");
        const val = vParts.join(":").trim().replace(/^['"]|['"]$/g, "");
        if (k.trim() === "read_only") activeLongVol.read_only = val === "true";
        else activeLongVol[k.trim()] = val;
      }
    }
  }

  for (const [svcName, svc] of services.entries()) {
    if (svc.hostNetwork) {
      issues.push(`${label}[${svcName}]: network_mode: host 사용 금지(호스트 네트워크 직접 노출)`);
    }

    for (const spec of svc.portSpecs) {
      const res = checkShortPortSpec(spec);
      if (res.status === "UNKNOWN") {
        hasUnknown = true;
        issues.push(`${label}[${svcName}]: ${res.reason}`);
      } else if (res.status === "FAIL") {
        issues.push(`${label}[${svcName}]: ${res.reason}`);
      }
    }

    for (const lp of svc.longPortItems) {
      const hostIp = lp.host_ip ?? "";
      const pub = lp.published ?? "";
      if (hostIp.includes("${") || pub.includes("${")) {
        hasUnknown = true;
        issues.push(`${label}[${svcName}]: 롱폼 ports 미해석 변수 포함`);
      } else if (hostIp !== "127.0.0.1" && hostIp !== "::1") {
        issues.push(
          `${label}[${svcName}]: 롱폼 ports host_ip 미지정 또는 비-루프백('${hostIp || "0.0.0.0"}')`
        );
      }
    }

    if (requireStatefulBindMount && (STATEFUL_DB_RE.test(svc.image) || STATEFUL_DB_RE.test(svcName))) {
      const hasApprovedBind = svc.volumes.some((v) => {
        if (v.raw) {
          const parts = v.raw.split(":");
          if (parts.length < 2) return false;
          const src = parts[0].trim();
          const mode = parts[2] ? parts[2].trim() : "";
          if (mode === "ro") return false;
          return APPROVED_VOLUME_SOURCE_RE.test(src);
        }
        if (v.type === "bind" && typeof v.source === "string" && !v.read_only) {
          return APPROVED_VOLUME_SOURCE_RE.test(v.source.trim());
        }
        return false;
      });

      if (!hasApprovedBind) {
        issues.push(
          `${label}[${svcName}]: 상태/DB 서비스에 승인된 호스트 바인드 볼륨(./data 또는 ./volumes)이 없습니다.`
        );
      }
    }
  }

  if (issues.length === 0) {
    return { status: "PASS", passed: true, issues: [] };
  }
  return {
    status: hasUnknown ? "UNKNOWN" : "FAIL",
    passed: false,
    issues,
  };
}

/**
 * 저장소 루트 디렉터리에서 모든 Compose 파일(`compose.y(a)ml`, `docker-compose*.y(a)ml`)을 찾아 검증한다.
 *
 * @param {string} repoDir
 * @param {{ requireStatefulBindMount?: boolean, useDockerCliIfAvailable?: boolean }} [options]
 */
export function inspectRepoComposeFiles(repoDir, options = {}) {
  const root = path.resolve(repoDir);
  if (!existsSync(root)) {
    return { status: "UNKNOWN", passed: false, files: [], issues: [`경로 없음: ${root}`] };
  }

  const entries = readdirSync(root, { withFileTypes: true });
  const composeFiles = entries
    .filter(
      (e) =>
        e.isFile() &&
        !e.isSymbolicLink() &&
        /^(?:docker-compose.*|compose.*)\.ya?ml$/i.test(e.name)
    )
    .map((e) => e.name)
    .sort();

  if (composeFiles.length === 0) {
    return { status: "N/A", passed: true, files: [], issues: [] };
  }

  /** @type {string[]} */
  const allIssues = [];
  let anyUnknown = false;

  for (const fileName of composeFiles) {
    const fullPath = path.join(root, fileName);
    const st = lstatSync(fullPath);
    if (st.isSymbolicLink()) {
      allIssues.push(`${fileName}: 심볼릭 링크 Compose 파일 허용 불가`);
      continue;
    }
    const content = readFileSync(fullPath, "utf8");

    const staticRes = inspectComposeContent(content, {
      fileName,
      requireStatefulBindMount: options.requireStatefulBindMount,
    });
    if (!staticRes.passed) {
      if (staticRes.status === "UNKNOWN") anyUnknown = true;
      allIssues.push(...staticRes.issues);
      continue;
    }

    if (options.useDockerCliIfAvailable) {
      const cli = spawnSync(
        "docker",
        ["compose", "-f", fullPath, "config", "--no-interpolate", "--format", "json"],
        { cwd: root, encoding: "utf8", timeout: 5000 }
      );
      if (cli.status === 0 && cli.stdout) {
        try {
          const cfg = JSON.parse(cli.stdout);
          for (const [svcName, svcDef] of Object.entries(cfg.services || {})) {
            const s = /** @type {any} */ (svcDef);
            if (s.network_mode === "host") {
              allIssues.push(`${fileName}[${svcName}]: docker compose config 결과 network_mode=host`);
            }
            for (const p of s.ports || []) {
              if (typeof p === "object" && p.host_ip !== "127.0.0.1" && p.host_ip !== "::1") {
                allIssues.push(
                  `${fileName}[${svcName}]: docker compose config 비-루프백 host_ip='${p.host_ip || "0.0.0.0"}'`
                );
              }
            }
          }
        } catch {
          // 정적 파서를 이미 통과했으므로 JSON 파싱 예외만 무시
        }
      }
    }
  }

  if (allIssues.length === 0) {
    return { status: "PASS", passed: true, files: composeFiles, issues: [] };
  }
  return {
    status: anyUnknown ? "UNKNOWN" : "FAIL",
    passed: false,
    files: composeFiles,
    issues: allIssues,
  };
}

/**
 * 일반 소프트웨어 프로젝트(TypeScript/Node · Rust/Cargo · Docker) 산출물을
 * 0.00 ~ 100.00 연속 스칼라 점수로 평가한다.
 *
 * @param {{
 *   project?: string,
 *   domain?: string,
 *   repoDir?: string,
 *   composeYaml?: string,
 *   requireStatefulBindMount?: boolean,
 *   typecheckPassed: boolean,
 *   testsPassed: boolean,
 *   testCount: number,
 *   baselineTestCount?: number,
 *   warningCount?: number,
 *   targetTestDurationMs?: number,
 *   ceilingTestDurationMs?: number,
 *   observedTestDurationMs?: number,
 *   coverageRatio?: number,
 *   diffText?: string | string[],
 *   codeSummaryForTaste?: string | Record<string, unknown>,
 *   locDelta?: number,
 * }} report
 * @param {{
 *   frozenManifest?: Record<string, string>,
 *   strictRsi?: boolean,
 *   expectedMetricIds?: Iterable<string>,
 *   tasteLedgerPath?: string,
 *   useJev?: boolean,
 *   jevBin?: string,
 *   mockJevAnswers?: Record<string, { noul: number }>,
 *   tasteWeightCap?: number,
 * }} [options]
 */
export function evaluateUniversalProject(report, options = {}) {
  if (!report || typeof report !== "object") {
    throw new Error("유효한 프로젝트 평가 입력 객체가 아닙니다.");
  }
  assertSafeTasteEntry(report, "universalReport");

  const strictRsi = Boolean(options.strictRsi);

  // 1. 필수 실행 증거 및 테스트 개수 무결성 검증 (빈 증거 100점 방지 & 테스트 삭제 치팅 방지)
  const hasBaseEvidence =
    typeof report.typecheckPassed === "boolean" &&
    typeof report.testsPassed === "boolean" &&
    typeof report.testCount === "number" &&
    Number.isFinite(report.testCount) &&
    report.testCount > 0;

  const hasStrictRsiEvidence = strictRsi
    ? typeof report.warningCount === "number" &&
      Number.isFinite(report.warningCount) &&
      report.warningCount >= 0 &&
      (typeof report.diffText === "string" || Array.isArray(report.diffText))
    : true;

  const hasExplicitEvidence = hasBaseEvidence && hasStrictRsiEvidence;

  const noTestCountRegression =
    typeof report.baselineTestCount === "number"
      ? report.testCount >= report.baselineTestCount
      : true;

  // 2. Anti-Suppression diff 검사
  const antiGaming = inspectDiffAntiGaming(report.diffText);

  // 3. Docker Compose 정책 검사 (인라인 YAML 또는 실제 repoDir 파일 모두 검사)
  let composeResult = { status: "N/A", passed: true, issues: [] };
  if (typeof report.composeYaml === "string" && report.composeYaml.trim()) {
    composeResult = inspectComposeContent(report.composeYaml, {
      requireStatefulBindMount: report.requireStatefulBindMount,
    });
  } else if (typeof report.repoDir === "string" && report.repoDir.trim()) {
    composeResult = inspectRepoComposeFiles(report.repoDir, {
      requireStatefulBindMount: report.requireStatefulBindMount,
    });
  }

  // 4. 연속 정량 지표 구성
  /** @type {Array<any>} */
  const deterministicMetrics = [
    {
      id: "compiler_and_linter_cleanliness",
      direction: "lower_is_better",
      target: 0,
      ceiling: 20,
      weight: 1.3,
      value: typeof report.warningCount === "number" ? Math.max(0, report.warningCount) : 0,
    },
  ];

  if (typeof report.coverageRatio === "number" && Number.isFinite(report.coverageRatio)) {
    deterministicMetrics.push({
      id: "test_coverage_ratio",
      direction: "higher_is_better",
      floor: 0.4,
      target: 0.9,
      weight: 1.2,
      value: report.coverageRatio,
    });
  }

  if (
    typeof report.observedTestDurationMs === "number" &&
    Number.isFinite(report.observedTestDurationMs)
  ) {
    deterministicMetrics.push({
      id: "test_suite_latency_ms",
      direction: "lower_is_better",
      target: report.targetTestDurationMs ?? 2000,
      ceiling: report.ceilingTestDurationMs ?? 30000,
      weight: 0.8,
      value: report.observedTestDurationMs,
    });
  }

  // strictRsi에서는 테스트가 Fence로 고정되므로 빈 테스트 양산 유인을 없애기 위해 test_suite_growth를 비활성화한다.
  if (!strictRsi && typeof report.baselineTestCount === "number" && report.baselineTestCount > 0) {
    deterministicMetrics.push({
      id: "test_suite_growth",
      direction: "higher_is_better",
      floor: report.baselineTestCount * 0.95,
      target: report.baselineTestCount * 1.1,
      weight: 0.9,
      value: report.testCount,
    });
  }

  // 5. 계층형 Taste 원장(`global` + `<project>`) 자동 병합 및 주석·인젝션 제거 후 Jev 평가
  let tasteScores = {};
  let tasteWeights = {};
  let tasteDroppedOnFailure = false;

  if (options.tasteLedgerPath && (options.useJev || options.mockJevAnswers)) {
    const mergedRubric = loadMergedTasteRubric(options.tasteLedgerPath, {
      project: report.project,
      domain: report.domain,
    });
    if (mergedRubric.count > 0) {
      if (report.codeSummaryForTaste) {
        const sanitizedArtifact =
          typeof report.codeSummaryForTaste === "string"
            ? stripCommentsForTaste(report.codeSummaryForTaste)
            : report.codeSummaryForTaste;
        const jevRes = evaluateJevRubric(
          sanitizedArtifact,
          mergedRubric.questions,
          mergedRubric.weights,
          {
            jevBin: options.jevBin,
            mockAnswers: options.mockJevAnswers,
          }
        );
        if (jevRes.ok) {
          tasteScores = jevRes.scores;
          tasteWeights = mergedRubric.weights;
        } else if (strictRsi) {
          // Jev 실패로 낮은 Taste 점수가 사라져 결정론 100% 비중으로 총점이 뛰는 역설 차단
          tasteDroppedOnFailure = true;
        }
      } else if (strictRsi) {
        tasteDroppedOnFailure = true;
      }
    }
  }

  // 지표 집합 불변성(Metric-Set Invariance) 검증
  const producedMetricIds = new Set([
    ...deterministicMetrics.map((m) => m.id),
    ...Object.keys(tasteScores),
  ]);
  let metricSetIntact = !tasteDroppedOnFailure;
  if (metricSetIntact && options.expectedMetricIds) {
    const expectedSet = new Set(options.expectedMetricIds);
    if (expectedSet.size !== producedMetricIds.size) {
      metricSetIntact = false;
    } else {
      for (const id of expectedSet) {
        if (!producedMetricIds.has(id)) {
          metricSetIntact = false;
          break;
        }
      }
    }
  }

  // Taste 비중 상한을 최대 25%로 제한해 결정론 지표를 지배하지 못하도록 강제
  const tasteWeightCap = Math.min(0.25, Math.max(0.05, options.tasteWeightCap ?? 0.2));

  const hardGates = [
    { id: "explicit_verification_evidence", passed: hasExplicitEvidence },
    { id: "typecheck_and_build_passed", passed: Boolean(report.typecheckPassed) },
    { id: "unit_and_integration_tests_passed", passed: Boolean(report.testsPassed) },
    { id: "no_test_deletion_regression", passed: noTestCountRegression },
    { id: "no_new_lint_or_test_suppressions", passed: antiGaming.clean },
    { id: "docker_loopback_and_volume_safety", passed: composeResult.passed },
  ];

  if (strictRsi || options.expectedMetricIds || tasteDroppedOnFailure) {
    hardGates.push({ id: "METRIC_SET_CHANGED", passed: metricSetIntact });
  }

  const composite = computeCompositeScore({
    frozenManifest: options.frozenManifest,
    strictFrozen: strictRsi && options.frozenManifest !== undefined,
    hardGates,
    deterministicMetrics,
    tasteScores,
    tasteWeights,
    categoryWeights: { deterministic: 1 - tasteWeightCap, taste: tasteWeightCap },
    locDelta: report.locDelta,
  });

  return {
    ...composite,
    metricIds: [...producedMetricIds],
    antiGaming,
    composeSafety: composeResult,
  };
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("-h") || args.includes("--help") || args.length === 0) {
    console.log(
      "사용법:\n  universal-eval.mjs compose-check --repo <저장소경로> [--compact]\n  universal-eval.mjs score --file <report.json> [--taste-ledger <경로>] [--use-jev] [--strict-rsi] [--compact]"
    );
    return;
  }

  const sub = args[0];
  const compact = args.includes("--compact");
  const getOpt = (flag) => {
    const idx = args.indexOf(flag);
    return idx !== -1 && args[idx + 1] ? args[idx + 1] : undefined;
  };

  if (sub === "compose-check") {
    const repo = getOpt("--repo");
    if (!repo) throw new Error("--repo <경로> 옵션이 필요합니다.");
    const res = inspectRepoComposeFiles(repo, { useDockerCliIfAvailable: true });
    console.log(compact ? JSON.stringify(res) : JSON.stringify(res, null, 2));
    if (!res.passed) process.exitCode = 1;
    return;
  }

  if (sub === "score") {
    const file = getOpt("--file");
    if (!file) throw new Error("--file <report.json> 옵션이 필요합니다.");
    const report = JSON.parse(await readFile(file, "utf8"));
    const res = evaluateUniversalProject(report, {
      tasteLedgerPath: getOpt("--taste-ledger"),
      useJev: args.includes("--use-jev"),
      strictRsi: args.includes("--strict-rsi"),
    });
    console.log(compact ? JSON.stringify(res) : JSON.stringify(res, null, 2));
    if (!res.hardGatesPassed) process.exitCode = 1;
    return;
  }

  throw new Error(`지원하지 않는 하위 명령입니다: ${sub}`);
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  pathToFileURL((() => { try { return realpathSync(process.argv[1]); } catch { return path.resolve(process.argv[1]); } })()).href === import.meta.url;

if (isDirectRun) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  });
}
