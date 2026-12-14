#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * `project-atlas` 통합 CLI 및 ESM 진입점 (`src/project-atlas.mjs`).
 *
 * 지원 하위 명령:
 * - validate --dir <path> [--compact]
 * - compile --dir <path> [--out <path>] [--compact]
 * - render --dir <path> [--out <path>] [--compact]
 * - open --dir <path> [--out <path>] [--no-open] [--compact]
 * - query --dir <path> [--paths a,b] [--node id] [--keyword kw] [--include-superseded] [--max-bytes 2048] [--compact]
 * - audit --dir <path> [--repo .] [--compact]
 * - event add --dir <path> --pr <n|pending> --slug <slug> --node <id> --one-line <text> --why <text> [...]
 * - backfill --dir <path> [--repo .] [--write] [--compact]
 * - import-v1 --input <v1-project.json> --out-dir <path> [--compact]
 */

import {
  ATLAS_SCHEMA_VERSION,
  COMPILED_SCHEMA_ID,
  CONTROL_MODES,
  CORE_NODE_KINDS,
  DECISION_STATUSES,
  DEFAULT_QUERY_MAX_BYTES,
  EDGE_TYPES,
  EVENT_STATUSES,
  EVIDENCE_TYPES,
  MAX_EASY_BYTES,
  NODE_LAYERS,
  NODE_STATUSES,
  ROADMAP_STATUSES,
  SLICE_DATA_NOTICE,
  SLICE_SCHEMA_ID,
  VERIFICATION_STATES,
  addAtlasEvent,
  auditAtlas,
  backfillAtlasEvents,
  compileAtlas,
  importV1Atlas,
  loadAndValidateAtlas,
  matchesAnyPathPattern,
  matchesPathPattern,
  queryAtlas,
  scanSecurityViolations,
  validateAtlas,
} from "./project-atlas-core.mjs";
import { escapeHtmlText, escapeJsonForHtmlScript, renderAtlasHtml } from "./project-atlas-viewer.mjs";

export {
  ATLAS_SCHEMA_VERSION,
  COMPILED_SCHEMA_ID,
  CONTROL_MODES,
  CORE_NODE_KINDS,
  DECISION_STATUSES,
  DEFAULT_QUERY_MAX_BYTES,
  EDGE_TYPES,
  EVENT_STATUSES,
  EVIDENCE_TYPES,
  MAX_EASY_BYTES,
  NODE_LAYERS,
  NODE_STATUSES,
  ROADMAP_STATUSES,
  SLICE_DATA_NOTICE,
  SLICE_SCHEMA_ID,
  VERIFICATION_STATES,
  addAtlasEvent,
  auditAtlas,
  backfillAtlasEvents,
  compileAtlas,
  escapeHtmlText,
  escapeJsonForHtmlScript,
  importV1Atlas,
  loadAndValidateAtlas,
  matchesAnyPathPattern,
  matchesPathPattern,
  queryAtlas,
  renderAtlasHtml,
  scanSecurityViolations,
  validateAtlas,
};

const HELP_TEXT = `사용법: project-atlas <subcommand> [options]

하위 명령:
  validate   --dir <path> [--compact]
  compile    --dir <path> [--out <path>] [--compact]
  render     --dir <path> [--out <path>] [--compact]
  open       --dir <path> [--out <path>] [--no-open] [--compact]
  query      --dir <path> [--paths a,b] [--node id] [--keyword kw] [--include-superseded] [--max-bytes 2048] [--compact]
  audit      --dir <path> [--repo .] [--compact]
  event add  --dir <path> --pr <n|pending> --slug <slug> --node <id> --one-line <text> --why <text> [--impact <text>] [--before <text>] [--after <text>] [--milestone <id>] [--type <type>] [--status <done|in_progress|planned>] [--date <YYYY-MM-DD>] [--decision <id>] [--commit <sha>] [--compact]
  backfill   --dir <path> [--repo .] [--write] [--compact]
  import-v1  --input <v1-project.json> --out-dir <path> [--force] [--compact]
`;

/** 하위 명령별 허용 옵션 화이트리스트 (오타 플래그 조용한 무시 방지) */
const SUBCOMMAND_FLAGS = Object.freeze({
  validate: { value: ["--dir"], bool: ["--compact", "-h", "--help"] },
  compile: { value: ["--dir", "--out"], bool: ["--compact", "-h", "--help"] },
  render: { value: ["--dir", "--out"], bool: ["--compact", "-h", "--help"] },
  open: { value: ["--dir", "--out"], bool: ["--no-open", "--compact", "-h", "--help"] },
  query: {
    value: ["--dir", "--paths", "--node", "--keyword", "--max-bytes"],
    bool: ["--include-superseded", "--compact", "-h", "--help"],
  },
  audit: { value: ["--dir", "--repo"], bool: ["--compact", "-h", "--help"] },
  "event:add": {
    value: [
      "--dir",
      "--pr",
      "--slug",
      "--node",
      "--one-line",
      "--why",
      "--impact",
      "--before",
      "--after",
      "--milestone",
      "--type",
      "--status",
      "--date",
      "--decision",
      "--commit",
    ],
    bool: ["--compact", "-h", "--help"],
  },
  backfill: { value: ["--dir", "--repo"], bool: ["--write", "--compact", "-h", "--help"] },
  "import-v1": {
    value: ["--input", "--out-dir"],
    bool: ["--force", "--compact", "-h", "--help"],
  },
});

/**
 * CLI 인자 목록에서 단일 플래그·다중 값 옵션을 엄격 화이트리스트 기반으로 파싱한다.
 * 알 수 없는 옵션 오타(예: `--wirte`)나 예기치 않은 위치 인자를 조용히 무시하지 않고 오류로 거부한다.
 *
 * @param {string[]} tokens
 * @param {{ value: readonly string[], bool: readonly string[] }} spec
 */
function parseFlags(tokens, spec) {
  /** @type {Record<string, string[]>} */
  const values = {};
  /** @type {Set<string>} */
  const booleans = new Set();
  const allowedValueFlags = new Set(spec.value);
  const allowedBooleanFlags = new Set(spec.bool);

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok.startsWith("-")) {
      throw new Error(`예상치 못한 위치 인자입니다: ${tok}`);
    }
    const eqIdx = tok.indexOf("=");
    if (eqIdx !== -1) {
      const key = tok.slice(0, eqIdx);
      const val = tok.slice(eqIdx + 1);
      if (allowedBooleanFlags.has(key)) {
        throw new Error(`불리언 옵션에는 값을 지정할 수 없습니다: ${key}`);
      }
      if (!allowedValueFlags.has(key)) {
        throw new Error(`알 수 없는 옵션입니다: ${key}`);
      }
      if (!values[key]) values[key] = [];
      values[key].push(val);
      continue;
    }
    if (allowedBooleanFlags.has(tok)) {
      booleans.add(tok);
      continue;
    }
    if (!allowedValueFlags.has(tok)) {
      throw new Error(`알 수 없는 옵션입니다: ${tok}`);
    }
    const next = tokens[i + 1];
    if (next === undefined || next.startsWith("--")) {
      throw new Error(`옵션 값이 누락되었습니다: ${tok}`);
    }
    if (!values[tok]) values[tok] = [];
    values[tok].push(next);
    i += 1;
  }

  return {
    has: (flag) => booleans.has(flag),
    last: (flag, fallback = "") => {
      const arr = values[flag];
      return arr && arr.length > 0 ? arr[arr.length - 1] : fallback;
    },
    listCsv: (flag) => {
      const arr = values[flag] ?? [];
      return arr
        .flatMap((v) => v.split(","))
        .map((s) => s.trim())
        .filter(Boolean);
    },
  };
}

/**
 * 출력 파일 경로 및 상위/중간 디렉터리에 심볼릭 링크가 없는지 `lstat`으로 검증한다.
 *
 * @param {string} resolvedOut
 * @param {string} [atlasBaseDir]
 */
function assertSafeOutputPath(resolvedOut, atlasBaseDir = "") {
  if (existsSync(resolvedOut)) {
    const st = lstatSync(resolvedOut);
    if (st.isSymbolicLink() || st.isDirectory()) {
      throw new Error("심볼릭 링크 또는 디렉터리에는 출력 파일을 쓸 수 없습니다.");
    }
  }
  const parentDir = path.dirname(resolvedOut);
  if (existsSync(parentDir)) {
    const pst = lstatSync(parentDir);
    if (pst.isSymbolicLink() || !pst.isDirectory()) {
      throw new Error("심볼릭 링크 또는 비정상 출력 디렉터리는 허용되지 않습니다.");
    }
  }
  if (atlasBaseDir) {
    const baseAbs = path.resolve(atlasBaseDir);
    const rel = path.relative(baseAbs, resolvedOut);
    if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
      const parts = rel.split(path.sep);
      let cursor = baseAbs;
      for (let i = 0; i < parts.length; i += 1) {
        cursor = path.join(cursor, parts[i]);
        if (!existsSync(cursor)) break;
        const st = lstatSync(cursor);
        if (st.isSymbolicLink()) {
          throw new Error("출력 경로 상의 심볼릭 링크는 허용되지 않습니다.");
        }
        if (i < parts.length - 1 && !st.isDirectory()) {
          throw new Error("출력 경로 상의 상위 항목이 디렉터리가 아닙니다.");
        }
      }
    }
  }
}

/**
 * JSON 객체를 `--compact` 여부에 맞춰 직렬화한다.
 * @param {unknown} obj
 * @param {boolean} compact
 * @returns {string}
 */
function formatJson(obj, compact) {
  return compact ? JSON.stringify(obj) : JSON.stringify(obj, null, 2);
}

/**
 * 플랫폼 기본 브라우저로 로컬 HTML 파일을 비차단 실행한다.
 * @param {string} absHtmlPath
 * @returns {boolean}
 */
function tryOpenInBrowser(absHtmlPath) {
  const fileUrl = pathToFileURL(absHtmlPath).href;
  const cmd =
    process.platform === "darwin"
      ? "open"
      : process.platform === "win32"
        ? "rundll32.exe"
        : "xdg-open";
  const cmdArgs =
    process.platform === "win32" ? ["url.dll,FileProtocolHandler", fileUrl] : [fileUrl];
  try {
    const child = spawn(cmd, cmdArgs, {
      detached: true,
      stdio: "ignore",
    });
    child.on("error", () => {});
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * `project-atlas` CLI 본체 실행 함수 (단위 테스트에서도 직접 호출 가능).
 *
 * @param {string[]} argv
 * @param {{ stdout?: (line: string) => void, stderr?: (line: string) => void }} [io]
 * @returns {number} 종료 코드 (`0` 성공, `1` 실패)
 */
export function runCli(argv, io = {}) {
  const out = io.stdout ?? ((line) => console.log(line));
  const errOut = io.stderr ?? ((line) => console.error(line));

  if (argv.length === 0 || argv.includes("-h") || argv.includes("--help")) {
    out(HELP_TEXT.trimEnd());
    return 0;
  }

  const sub = argv[0];
  let rest = argv.slice(1);
  let subAction = "";
  if (sub === "event") {
    subAction = rest[0] ?? "";
    rest = rest.slice(1);
  }

  const commandKey = sub === "event" ? `event:${subAction}` : sub;
  const flagSpec = /** @type {Record<string, { value: readonly string[], bool: readonly string[] }>} */ (
    SUBCOMMAND_FLAGS
  )[commandKey];
  if (!flagSpec) {
    if (sub === "event") {
      errOut(`알 수 없는 event 하위 명령입니다('${subAction}'): 'event add'를 사용하세요.`);
    } else {
      errOut(`알 수 없는 하위 명령입니다: ${sub}\n\n${HELP_TEXT.trimEnd()}`);
    }
    return 1;
  }

  let flags;
  try {
    flags = parseFlags(rest, flagSpec);
  } catch (err) {
    errOut(err instanceof Error ? err.message : String(err));
    return 1;
  }
  const compact = flags.has("--compact");

  try {
    if (sub === "validate") {
      const dir = flags.last("--dir") || ".project-atlas";
      const res = validateAtlas(dir);
      out(formatJson(res, compact));
      return res.ok ? 0 : 1;
    }

    if (sub === "compile") {
      const dir = flags.last("--dir") || ".project-atlas";
      const outFile = flags.last("--out");
      const compiled = compileAtlas(dir);
      const serialized = formatJson(compiled, compact);
      if (outFile) {
        const resolvedOut = path.resolve(outFile);
        assertSafeOutputPath(resolvedOut, dir);
        mkdirSync(path.dirname(resolvedOut), { recursive: true });
        writeFileSync(resolvedOut, `${serialized}\n`, "utf8");
        out(
          formatJson(
            {
              ok: true,
              out: resolvedOut,
              bytes: Buffer.byteLength(serialized, "utf8"),
              projectId: compiled.meta.project.id,
              stats: compiled.stats,
            },
            compact
          )
        );
      } else {
        out(serialized);
      }
      return 0;
    }

    if (sub === "render" || sub === "open") {
      const dir = flags.last("--dir") || ".project-atlas";
      const outFile = flags.last("--out") || path.join(dir, "dist/index.html");
      const compiled = compileAtlas(dir);
      const html = renderAtlasHtml(compiled);

      if (sub === "render" && outFile === "-") {
        out(html);
        return 0;
      }

      const resolvedOut = path.resolve(outFile);
      assertSafeOutputPath(resolvedOut, dir);
      mkdirSync(path.dirname(resolvedOut), { recursive: true });
      writeFileSync(resolvedOut, html, "utf8");

      const shouldOpen = sub === "open" && !flags.has("--no-open");
      const opened = shouldOpen ? tryOpenInBrowser(resolvedOut) : false;

      out(
        formatJson(
          {
            ok: true,
            out: resolvedOut,
            url: pathToFileURL(resolvedOut).href,
            bytes: Buffer.byteLength(html, "utf8"),
            ...(sub === "open" ? { opened } : {}),
            projectId: compiled.meta.project.id,
            stats: compiled.stats,
          },
          compact
        )
      );
      return 0;
    }

    if (sub === "query") {
      const dir = flags.last("--dir") || ".project-atlas";
      const paths = flags.listCsv("--paths");
      const nodeIds = flags.listCsv("--node");
      const keyword = flags.last("--keyword");
      const includeSuperseded = flags.has("--include-superseded");
      const maxBytesRaw = flags.last("--max-bytes");
      const maxBytes = maxBytesRaw ? Number(maxBytesRaw) : DEFAULT_QUERY_MAX_BYTES;
      if (!Number.isFinite(maxBytes)) {
        throw new Error(`유효하지 않은 --max-bytes 숫자입니다: ${maxBytesRaw}`);
      }

      const slice = queryAtlas(dir, {
        paths,
        nodeIds,
        keyword,
        includeSuperseded,
        maxBytes,
        compact,
      });
      out(formatJson(slice, compact));
      return 0;
    }

    if (sub === "audit") {
      const dir = flags.last("--dir") || ".project-atlas";
      const repoRoot = flags.last("--repo") || ".";
      const report = auditAtlas(dir, { repoRoot });
      out(formatJson(report, compact));
      return report.ok ? 0 : 1;
    }

    if (sub === "event") {
      if (subAction !== "add") {
        throw new Error(`알 수 없는 event 하위 명령입니다('${subAction}'): 'event add'를 사용하세요.`);
      }
      const dir = flags.last("--dir") || ".project-atlas";
      const pr = flags.last("--pr");
      const slug = flags.last("--slug");
      const affectedNodes = flags.listCsv("--node");
      const oneLine = flags.last("--one-line");
      const why = flags.last("--why");
      if (!pr || !slug || affectedNodes.length === 0 || !oneLine || !why) {
        throw new Error(
          "event add 필수 옵션 누락: --pr <n|pending> --slug <slug> --node <id> --one-line <text> --why <text>"
        );
      }
      const res = addAtlasEvent(dir, {
        pr,
        slug,
        affectedNodes,
        oneLine,
        why,
        impact: flags.last("--impact") || undefined,
        before: flags.last("--before") || undefined,
        after: flags.last("--after") || undefined,
        milestoneId: flags.last("--milestone") || undefined,
        type: flags.last("--type") || undefined,
        status: /** @type {any} */ (flags.last("--status") || undefined),
        date: flags.last("--date") || undefined,
        decisionRefs: flags.listCsv("--decision"),
        commitSha: flags.last("--commit") || null,
      });
      out(formatJson(res, compact));
      return 0;
    }

    if (sub === "backfill") {
      const dir = flags.last("--dir") || ".project-atlas";
      const repoRoot = flags.last("--repo") || ".";
      const write = flags.has("--write");
      const res = backfillAtlasEvents(dir, { repoRoot, write });
      out(formatJson(res, compact));
      return 0;
    }

    if (sub === "import-v1") {
      const input = flags.last("--input");
      const outDir = flags.last("--out-dir");
      if (!input || !outDir) {
        throw new Error("import-v1 필수 옵션 누락: --input <v1-project.json> --out-dir <path>");
      }
      const res = importV1Atlas(input, outDir, { force: flags.has("--force") });
      out(formatJson(res, compact));
      return 0;
    }

    errOut(`알 수 없는 하위 명령입니다: ${sub}\n\n${HELP_TEXT.trimEnd()}`);
    return 1;
  } catch (err) {
    const structuredErrors = /** @type {any} */ (err)?.errors;
    if (Array.isArray(structuredErrors)) {
      errOut(
        formatJson(
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
            errors: structuredErrors,
          },
          compact
        )
      );
    } else {
      errOut(err instanceof Error ? err.message : String(err));
    }
    return 1;
  }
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
  process.exitCode = runCli(process.argv.slice(2));
}
