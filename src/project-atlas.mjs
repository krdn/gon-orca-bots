#!/usr/bin/env node
import { spawn } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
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
  event add  --dir <path> --pr <n|pending> --slug <slug> --node <id> --one-line <text> --why <text> [--impact <text>] [--before <text>] [--after <text>] [--milestone <id>] [--type <type>] [--status <done|in_progress|planned>] [--compact]
  backfill   --dir <path> [--repo .] [--write] [--compact]
  import-v1  --input <v1-project.json> --out-dir <path> [--compact]
`;

/**
 * CLI 인자 목록에서 단일 플래그·다중 값 옵션을 파싱한다.
 * @param {string[]} tokens
 */
function parseFlags(tokens) {
  /** @type {Record<string, string[]>} */
  const values = {};
  /** @type {Set<string>} */
  const booleans = new Set();
  const booleanFlagNames = new Set([
    "--compact",
    "--no-open",
    "--include-superseded",
    "--write",
    "-h",
    "--help",
  ]);

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (!tok.startsWith("-")) continue;
    const eqIdx = tok.indexOf("=");
    if (eqIdx !== -1) {
      const key = tok.slice(0, eqIdx);
      const val = tok.slice(eqIdx + 1);
      if (!values[key]) values[key] = [];
      values[key].push(val);
      continue;
    }
    if (booleanFlagNames.has(tok)) {
      booleans.add(tok);
      continue;
    }
    const next = tokens[i + 1];
    if (next === undefined || (next.startsWith("--") && booleanFlagNames.has(next))) {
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
        ? "cmd"
        : "xdg-open";
  const cmdArgs =
    process.platform === "win32" ? ["/c", "start", "", fileUrl] : [fileUrl];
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

  let flags;
  try {
    flags = parseFlags(rest);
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
      const res = importV1Atlas(input, outDir);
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
