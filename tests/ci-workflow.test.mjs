import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const CI_WORKFLOW_PATH = path.join(REPO_ROOT, ".github/workflows/ci.yml");

/**
 * YAML 문자열에서 따옴표(`'`, `"`) 바깥의 `# ...` 주석만 제거한다.
 * 주석 내 텍스트가 정규식 단언을 오탐으로 통과하거나 실패하게 만드는 문제를 방지한다.
 * @param {string} raw
 * @returns {string}
 */
function stripYamlComments(raw) {
  return String(raw)
    .split(/\r?\n/)
    .map((line) => {
      let inSingle = false;
      let inDouble = false;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (ch === "'" && !inDouble) {
          if (inSingle && line[i + 1] === "'") {
            i += 1;
            continue;
          }
          inSingle = !inSingle;
          continue;
        }
        if (ch === '"' && !inSingle) {
          if (inDouble && i > 0 && line[i - 1] === "\\") {
            continue;
          }
          inDouble = !inDouble;
          continue;
        }
        if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
          return line.slice(0, i).replace(/\s+$/, "");
        }
      }
      return line;
    })
    .join("\n");
}

/**
 * 들여쓰기 0인 최상위 YAML 키 섹션을 추출한다.
 * @param {string} text
 * @param {string} key
 * @returns {string}
 */
function extractTopLevelSection(text, key) {
  const lines = text.split(/\r?\n/);
  const headerRe = new RegExp(`^${key}\\s*:`);
  const start = lines.findIndex((line) => headerRe.test(line));
  if (start === -1) return "";

  const collected = [lines[start]];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() !== "" && /^\S/.test(line)) {
      break;
    }
    collected.push(line);
  }
  return collected.join("\n");
}

/**
 * 섹션 텍스트 내부에서 지정된 키의 하위 블록을 들여쓰기 기준으로 추출한다.
 * @param {string} section
 * @param {string} key
 * @returns {string}
 */
function extractNestedBlock(section, key) {
  const lines = section.split(/\r?\n/);
  const headerRe = new RegExp(`^(\\s+)${key}\\s*:`);
  let start = -1;
  let baseIndent = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(headerRe);
    if (match) {
      start = i;
      baseIndent = match[1].length;
      break;
    }
  }
  if (start === -1) return "";

  const collected = [lines[start]];
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() === "") {
      collected.push(line);
      continue;
    }
    const indent = line.match(/^(\s*)/)[1].length;
    if (indent <= baseIndent) {
      break;
    }
    collected.push(line);
  }
  return collected.join("\n");
}

/**
 * CI 워크플로 파일을 읽고 주석을 제거한 본문을 반환한다.
 * @returns {string}
 */
function loadNormalizedWorkflow() {
  assert.equal(existsSync(CI_WORKFLOW_PATH), true, `.github/workflows/ci.yml 파일이 존재해야 합니다: ${CI_WORKFLOW_PATH}`);
  return stripYamlComments(readFileSync(CI_WORKFLOW_PATH, "utf8"));
}

test("ci-1. .github/workflows/ci.yml이 존재하며 워크플로 이름·최소 권한(contents: read)·동시 실행 취소를 선언한다", () => {
  const text = loadNormalizedWorkflow();

  assert.match(text, /^name:\s*['"]?CI['"]?\s*$/m, "워크플로 이름은 'CI'여야 합니다");

  const permissions = extractTopLevelSection(text, "permissions");
  assert.ok(permissions, "permissions 최상위 섹션이 필요합니다");
  assert.match(permissions, /\bcontents:\s*read\b/, "permissions에 contents: read 최소 권한이 필요합니다");
  assert.doesNotMatch(permissions, /:\s*write\b/, "permissions에 write 권한을 부여하면 안 됩니다");
  assert.doesNotMatch(permissions, /\bwrite-all\b/, "permissions에 write-all을 사용하면 안 됩니다");

  const concurrency = extractTopLevelSection(text, "concurrency");
  assert.ok(concurrency, "concurrency 최상위 섹션이 필요합니다");
  assert.match(concurrency, /\bgroup:\s*.*\$\{\{\s*github\.workflow\s*\}\}.*\$\{\{\s*github\.ref\s*\}\}/);
  assert.match(concurrency, /\bcancel-in-progress:\s*true\b/);
});

test("ci-2. 트리거가 master 대상 pull_request·push 및 workflow_dispatch를 포함한다", () => {
  const text = loadNormalizedWorkflow();
  const onSection = extractTopLevelSection(text, "on");
  assert.ok(onSection, "on 최상위 섹션이 필요합니다");

  for (const eventName of ["pull_request", "push"]) {
    const block = extractNestedBlock(onSection, eventName);
    assert.ok(block, `on 섹션에 ${eventName} 트리거가 필요합니다`);
    assert.match(
      block,
      /branches:\s*(\[\s*['"]?master['"]?\s*\]|[\r\n]+\s*-\s*['"]?master['"]?)/,
      `${eventName} 트리거는 master 브랜치를 대상으로 해야 합니다`
    );
  }

  assert.match(onSection, /^\s+workflow_dispatch\s*:/m, "수동 실행용 workflow_dispatch 트리거가 필요합니다");
});

test("ci-3. test 잡이 ubuntu-24.04 고정 러너·타임아웃 10분·Node 20/22 매트릭스(fail-fast: false)를 사용한다", () => {
  const text = loadNormalizedWorkflow();
  const jobsSection = extractTopLevelSection(text, "jobs");
  const testJob = extractNestedBlock(jobsSection, "test");
  assert.ok(testJob, "jobs 섹션에 test 잡이 필요합니다");

  assert.match(testJob, /\bruns-on:\s*['"]?ubuntu-24\.04['"]?\b/, "러너는 ubuntu-24.04로 고정해야 합니다");
  assert.doesNotMatch(testJob, /\bubuntu-latest\b/, "ubuntu-latest 대신 고정 버전을 사용해야 합니다");
  assert.match(testJob, /\btimeout-minutes:\s*10\b/, "timeout-minutes는 10분이어야 합니다");
  assert.match(testJob, /\bfail-fast:\s*false\b/, "매트릭스 fail-fast: false가 필요합니다");

  const nodeVersionMatch = testJob.match(/\bnode-version:\s*\[([^\]]+)\]/);
  assert.ok(nodeVersionMatch, "strategy.matrix.node-version 배열이 필요합니다");
  const versions = nodeVersionMatch[1]
    .split(",")
    .map((v) => v.trim().replace(/^['"]|['"]$/g, ""));
  assert.ok(versions.includes("20"), "Node 20 매트릭스가 포함되어야 합니다");
  assert.ok(versions.includes("22"), "Node 22 매트릭스가 포함되어야 합니다");

  assert.match(testJob, /uses:\s*actions\/checkout@v4\b/);
  assert.match(testJob, /uses:\s*actions\/setup-node@v4\b/);
  assert.match(testJob, /node-version:\s*\$\{\{\s*matrix\.node-version\s*\}\}/);
  assert.doesNotMatch(text, /\bnpm\s+ci\b/, "외부 의존성 0개 저장소이므로 npm ci를 사용하지 않습니다");
  assert.doesNotMatch(text, /\bcache:\s*['"]?npm['"]?\b/, "lockfile 부재 저장소이므로 npm cache를 켜지 않습니다");
});

test("ci-4. 단위 테스트(npm test)와 격리 임시 홈 부트스트랩 설치·진단 스모크 단계를 포함한다", () => {
  const text = loadNormalizedWorkflow();
  const jobsSection = extractTopLevelSection(text, "jobs");
  const testJob = extractNestedBlock(jobsSection, "test");
  assert.ok(testJob, "jobs 섹션에 test 잡이 필요합니다");

  assert.match(testJob, /\bCI:\s*['"]?(?:1|true)['"]?/);
  assert.match(testJob, /\bNODE_ENV:\s*['"]?test['"]?/);
  assert.match(testJob, /\bSQLX_OFFLINE:\s*['"]?true['"]?/);
  assert.match(testJob, /\brun:\s*npm test\b/);

  assert.match(testJob, /\bmktemp\s+-d\b/, "임시 홈 생성을 위해 mktemp -d를 사용해야 합니다");
  assert.match(testJob, /\btrap\b[\s\S]*\brm\s+-rf\b/, "임시 홈 정리를 위해 trap rm -rf를 사용해야 합니다");
  assert.match(testJob, /node\s+\.\/scripts\/install\.mjs\s+--home\s+"\$TMP_HOME"/);
  assert.match(testJob, /node\s+\.\/scripts\/install\.mjs\s+--check\s+--home\s+"\$TMP_HOME"/);
  assert.doesNotMatch(text, /\binstall:system\b/, "실운영 홈을 건드리는 install:system을 호출하면 안 됩니다");
});
