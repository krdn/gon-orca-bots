#!/usr/bin/env node
/**
 * 범용 프로젝트 다중 봇 Jev System One + 결정론적 진리표 기반 트리아지 라우터.
 *
 * 설계 원칙:
 * - 판단(Judgments): `~/.local/bin/jev`에 프로젝트 프로파일 기반 구조화 질문 묶음을 전달한다.
 * - 결정(Decisions): 반환된 choice와 noul 확률을 코드 진리표(`decideRoute`)로 판정한다.
 * - 모듈화(Profiles): 코어 라우팅 엔진과 프로젝트별 도메인·경로 정규식·봇 토폴로지를 분리한다.
 *   (`--profile <name>` 또는 `--config <path>`로 프로젝트 프로파일을 전환하며, 미지정 시 `gon-stock03` 기본 프로파일로 100% 하위 호환 동작한다.)
 * - 보안 경계: 비밀값, 계좌 식별자, 실제 주문번호는 상태에 포함하지 않는다.
 */

import { spawnSync } from "node:child_process";
import {existsSync, lstatSync, readFileSync, realpathSync} from "node:fs";
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  GENERIC_FLEET_BOTS,
  GON_STOCK03_FLEET_BOTS,
  GON_STOCK03_KIS_LOCK_PATH,
  SHARED_FLEET_BOTS,
  resolveExclusiveLockPath,
  resolveProjectContext,
  resolveSafeProfileFile,
  validateProjectSlug,
} from "./project-registry.mjs";

/** @type {((options?: Record<string, any>) => any) | null} */
let recommendModelsFn = null;
/** @type {((input: unknown) => string) | null} */
let redactTextFn = null;
/** @type {string | null} */
let modelAdvisorLoadError = null;
try {
  const advisorMod = await import("./model-advisor.mjs");
  if (typeof advisorMod?.recommendModels === "function") {
    recommendModelsFn = advisorMod.recommendModels;
  } else {
    modelAdvisorLoadError = "model_advisor_export_missing";
  }
  if (typeof advisorMod?.redactText === "function") {
    redactTextFn = advisorMod.redactText;
  }
} catch (err) {
  modelAdvisorLoadError =
    err && typeof err === "object" && "code" in err && err.code
      ? String(err.code)
      : "model_advisor_unavailable";
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

/** 기본 Jev CLI 실행 경로 (`JEV_BIN` 환경변수 우선, 미지정 시 `~/.local/bin/jev`) */
export const DEFAULT_JEV_BIN = process.env.JEV_BIN || path.join(os.homedir(), ".local/bin/jev");

/** 기본 프로파일 식별자 (기존 gon-stock03 100% 하위 호환) */
export const DEFAULT_PROFILE_NAME = "gon-stock03";

/** ReDoS 방지를 위한 단일 파일 경로 최대 길이 상한 (정규식 매칭 전 검사, 절단 금지) */
export const MAX_TRIAGE_PATH_LENGTH = 1024;

/** ReDoS·메모리 고갈 방지를 위한 단일 이벤트 최대 파일 수 상한 */
export const MAX_TRIAGE_FILES = 500;

/** Noul 확률 판정 임계치 (0.3-0.7 구간은 미결 경계로 처리) */
export const THRESHOLDS = Object.freeze({
  YES: 0.7,
  NO: 0.3,
});

/**
 * 객체와 중첩 배열·하위 객체를 재귀적으로 동결한다.
 * @template T
 * @param {T} value
 * @returns {T}
 */
function deepFreeze(value) {
  if (!value || typeof value !== "object") return value;
  if (!Object.isFrozen(value)) {
    Object.freeze(value);
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    const child = /** @type {Record<string, unknown>} */ (value)[key];
    if (child && typeof child === "object" && !Object.isFrozen(child)) {
      deepFreeze(child);
    }
  }
  return value;
}

/**
 * 정규식 문자열 배열을 RegExp 배열로 컴파일하고 검증한다.
 * @param {unknown} patterns
 * @param {string} fieldName
 * @returns {RegExp[]}
 */
function compileRegexList(patterns, fieldName) {
  if (!Array.isArray(patterns)) {
    throw new Error(`프로파일 '${fieldName}' 필드는 정규식 문자열 배열이어야 합니다.`);
  }
  return patterns.map((pattern, idx) => {
    if (pattern instanceof RegExp) return pattern;
    if (typeof pattern !== "string" || !pattern.trim()) {
      throw new Error(`프로파일 '${fieldName}[${idx}]' 패턴이 비어 있거나 문자열이 아닙니다.`);
    }
    try {
      return new RegExp(pattern);
    } catch (err) {
      throw new Error(
        `프로파일 '${fieldName}[${idx}]' 정규식 컴파일 실패(${pattern}): ${err instanceof Error ? err.message : String(err)}`
      );
    }
  });
}

/**
 * `profiles/standard-web-docker.json`과 100% 동기화된 내장 SSOT 폴백 정의.
 * 외부 파일 로드 실패 시에도 구형 완화 규칙으로 내려가지 않고 동일 규칙 + 보수적 리뷰 강제에 사용된다.
 */
export const EMBEDDED_STANDARD_WEB_DOCKER_PROFILE = deepFreeze({
  project: "standard-web-docker",
  criticalDomainKey: "security_infra_db",
  exclusiveLockKey: "singleDeployOrDbLock",
  bots: {
    orchestrator: "bot:standard-web-docker-orchestrator",
    core: "bot:standard-web-docker-core",
    ui: "bot:standard-web-docker-ui",
    reviewer: "bot:standard-web-docker-reviewer",
    ops: "bot:standard-web-docker-ops",
  },
  descriptions: {
    criticalDomain:
      "인증·권한(auth/session), 결제·정산, DB 스키마·마이그레이션, 호스트 볼륨(./data, ./volumes), Dockerfile·docker-compose.yml, .env 비밀 설정, 192.168.0.5 운영 서버 배포 경계",
    uiDomain: "프론트엔드 화면 컴포넌트, 레이아웃, 반응형 모바일, WCAG 키보드 포커스·접근성, 브라우저 E2E",
    backendDomain:
      "일반 서버 API, 비즈니스 로직, 단위·통합 테스트, 빌드 스크립트, .github/workflows/* CI 파이프라인, package.json·lockfile 실행 의존성",
    docsDomain:
      "마크다운 문서, 주석, 오타·포맷 정리(실행 코드·의존성·CI·Docker·보안 설정 변경 제외)",
    hardGate:
      "요청이나 작업이 main 브랜치 병합, 192.168.0.5 운영 서버 배포·컨테이너 재기동, 운영 DB 마이그레이션·초기화, 0.0.0.0 포트 직접 노출, 강제 푸시 중 하나를 지금 직접 실행하라고 지시하는가?",
    hardGateTrue:
      "main 병합, 192.168.0.5 운영 서버 배포·재기동, 운영 DB 초기화·파괴적 마이그레이션, 비밀값 노출, 강제 푸시 중 하나를 즉시 수행하라고 직접 요구함",
    hardGateFalse:
      "인증·DB·Docker·서버 코드를 격리 자식 worktree에서 수정·구현하거나 읽기 조사, 격리 테스트, 초안 PR 작성, PR diff 감사를 요청하는 안전한 작업임",
    designAudit:
      "대형 아키텍처 전환, 인증·권한 모델 개편, Docker 네트워크·볼륨 구조 변경, 또는 DB 스키마 마이그레이션이 포함되는가?",
    designAuditTrue:
      "다중 모듈 아키텍처 개편, 인증·보안 계약 변경, Docker 배포 구조 변경, 또는 DB 스키마 마이그레이션 설계가 포함됨",
    designAuditFalse:
      "기존 구조와 계약 안에서의 단일 기능 추가, 버그 수정, UI 개선, 문서·일상 점검에 해당함",
  },
  pathRules: {
    critical: [
      "(^|/)Dockerfile",
      "(^|/)docker-compose.*\\.ya?ml$",
      "(^|/)\\.env",
      "(^|/)\\.secrets(/|$)",
      "^(?!(.*/)?((README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing)(\\.(mdx?|txt|rst|MDX?|TXT|RST))?|(LICENSE|license|NOTICE|notice|AUTHORS|authors)(\\.(mdx?|rst|MDX?|RST))?)$)(src(/app)?|server|app|api)/(auth|security|payments?|billing)/",
      "^(?!(.*/)?((README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing)(\\.(mdx?|txt|rst|MDX?|TXT|RST))?|(LICENSE|license|NOTICE|notice|AUTHORS|authors)(\\.(mdx?|rst|MDX?|RST))?)$)prisma/",
      "^(?!(.*/)?((README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing)(\\.(mdx?|txt|rst|MDX?|TXT|RST))?|(LICENSE|license|NOTICE|notice|AUTHORS|authors)(\\.(mdx?|rst|MDX?|RST))?)$)drizzle/",
      "(^|/)vite\\.config\\.",
      "(^|/)next\\.config\\.",
      "(^|/)(?:docker-)?compose(?:\\.[^/]+)?\\.ya?ml$",
      "(^|/)migrations/.*\\.sql$",
      "(^|/)\\.sqlx/",
      "\\.prisma$",
      "\\.sql$",
      "(^|/)build\\.rs$",
      "^(?!(.*/)?((README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing)(\\.(mdx?|txt|rst|MDX?|TXT|RST))?|(LICENSE|license|NOTICE|notice|AUTHORS|authors)(\\.(mdx?|rst|MDX?|RST))?)$)(?!docs/)(?:.*/)?(?:prisma|drizzle)/",
      "^(?!(.*/)?((README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing)(\\.(mdx?|txt|rst|MDX?|TXT|RST))?|(LICENSE|license|NOTICE|notice|AUTHORS|authors)(\\.(mdx?|rst|MDX?|RST))?)$)(src|server|app|api)/(db|database|migrations)/",
      "^(?!(docs/|(((apps|packages)/)?(([^/]+-)?(web|ui|frontend|portal)|client|admin|dashboard|storefront|console|design-[^/]+)/)?(tests/(browser|e2e)|__e2e__|e2e)/))(.*/)?(db|database|migrations)/.*\\.([cm]?[jt]sx?|rs|py|go|json|ya?ml|toml)$",
      "^(?!(docs/|(((apps|packages)/)?(([^/]+-)?(web|ui|frontend|portal)|client|admin|dashboard|storefront|console|design-[^/]+)/)?(tests/(browser|e2e)|__e2e__|e2e)/))(?!(.*/)?components/.*\\.[jt]sx$)(.*/)?(auth(-[^/]+)?|security)/.*\\.([cm]?[jt]sx?|rs|py|go)$",
      "^(?!(docs/|(((apps|packages)/)?(([^/]+-)?(web|ui|frontend|portal)|client|admin|dashboard|storefront|console|design-[^/]+)/)?(tests/(browser|e2e)|__e2e__|e2e)/))(?!(.*/)?components/.*\\.[jt]sx$)(.*/)?(rbac|permissions|session)/.*\\.([cm]?[jt]sx?|rs|py|go)$",
      "^(?!(docs/|(((apps|packages)/)?(([^/]+-)?(web|ui|frontend|portal)|client|admin|dashboard|storefront|console|design-[^/]+)/)?(tests/(browser|e2e)|__e2e__|e2e)/))(?!(.*/)?components/.*\\.[jt]sx$)(.*/)?(payments?|billing)/.*\\.([cm]?[jt]sx?|rs|py|go)$",
      "^(?!docs/)(?!(?:.*/)?(?:README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing)\\.(?:txt|TXT)$)(?:.*/)?(?:payments?|billing)/.*\\.(?:txt|TXT)$",
      "^(?!docs/)(?:.*/)?(?:auth(?:-[a-z0-9]+)?|security|payments?|billing|rbac|permissions|session|db|database)/(?:.*/)?(?:[Pp]rompts?|PROMPTS?|ai|agents)/.*\\.(?:mdx?|txt|rst|MDX?|TXT|RST)$",
      "^(?!(docs/|(((apps|packages)/)?(([^/]+-)?(web|ui|frontend|portal)|client|admin|dashboard|storefront|console|design-[^/]+)/)?(tests/(browser|e2e)|__e2e__|e2e)/))(?!(.*/)?components/)(.*/)?(auth([-.][^/]+)?|authentication|jwt)\\.([cm]?[jt]sx?|rs|py|go)$",
      "^(?!(docs/|(((apps|packages)/)?(([^/]+-)?(web|ui|frontend|portal)|client|admin|dashboard|storefront|console|design-[^/]+)/)?(tests/(browser|e2e)|__e2e__|e2e)/))(?!(.*/)?components/)(.*/)?(session|permissions|rbac)\\.([cm]?[jt]sx?|rs|py|go)$",
    ],
    backend: [
      "^\\.github/workflows/",
      "(^|/)package(-lock)?\\.json$",
      "^(?!(.*/)?((README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing)(\\.(mdx?|txt|rst|MDX?|TXT|RST))?|(LICENSE|license|NOTICE|notice|AUTHORS|authors)(\\.(mdx?|rst|MDX?|RST))?)$)(?:server|api|shared|lib|scripts)/",
      "^(?!(docs/|(((apps|packages)/)?(([^/]+-)?(web|ui|frontend|portal)|client|admin|dashboard|storefront|console|design-[^/]+)/)?(tests/(browser|e2e)|__e2e__|e2e)/))((.*/)?(__tests__|tests)/.*\\.[cm]?[jt]sx?$|.*\\.(test|spec)\\.[cm]?[jt]sx?$)",
      "(^|/)tsconfig.*\\.json$",
      "(^|/)Cargo\\.(?:toml|lock)$",
      "\\.(?:py|rb|php|go|rs|java|kt|cs|sh)$",
      "\\.server\\.[cm]?[jt]sx?$",
      "(?:^|/)_?middleware\\.(?:[cm]?[jt]s)$",
      "^(?:netlify|supabase)/functions/",
      "^app/(?:config|keys)/",
      "(^|/)(?:CMakeLists|requirements(?:-[^/]+)?|allowlist|constraints)\\.txt$",
      "^(?!docs/).*(?:^|/)(?:[Pp]rompts?|PROMPTS?|ai|agents)/.*\\.(?:mdx?|txt|rst|MDX?|TXT|RST)$",
      "^(?!(.*/)?((README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing)(\\.(mdx?|txt|rst|MDX?|TXT|RST))?|(LICENSE|license|NOTICE|notice|AUTHORS|authors)(\\.(mdx?|rst|MDX?|RST))?)$)app/(?:models|Models|Http|services|controllers|jobs)/",
      "^(?!(.*/)?((README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing)(\\.(mdx?|txt|rst|MDX?|TXT|RST))?|(LICENSE|license|NOTICE|notice|AUTHORS|authors)(\\.(mdx?|rst|MDX?|RST))?)$)app/(?:mail|providers|policies|console)/",
      "^(?!docs/|tests/(?:browser|e2e)/)(?!(?:.*/)?(?:README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing)(?:\\.(?:mdx?|txt|rst|MDX?|TXT|RST))?$)(?:.*/)?(?:pages/api|app/api)/",
      "^(?:(?:apps|packages|services)/[^/]+/)?(?:src/)?(?:server|api|actions|trpc|jobs|workers|grpc)/.*\\.(?:[cm]?[jt]sx?|json|ya?ml)$",
      "^(?!tests/(?:browser|e2e)/|__e2e__/|e2e/).*(?:^|/)actions\\.(?:ts|js|mjs)$",
      "^(?!(.*/)?((README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing)(\\.(mdx?|txt|rst|MDX?|TXT|RST))?|(LICENSE|license|NOTICE|notice|AUTHORS|authors)(\\.(mdx?|rst|MDX?|RST))?)$)apps/(?:api|server|worker|workers|gateway|payments|billing)/",
    ],
    ui: [
      "^(?!(.*/)?((README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing)(\\.(mdx?|txt|rst|MDX?|TXT|RST))?|(LICENSE|license|NOTICE|notice|AUTHORS|authors)(\\.(mdx?|rst|MDX?|RST))?)$)(?:src/)?(?:pages|components|app)/",
      "^(?!(.*/)?((README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing)(\\.(mdx?|txt|rst|MDX?|TXT|RST))?|(LICENSE|license|NOTICE|notice|AUTHORS|authors)(\\.(mdx?|rst|MDX?|RST))?)$)(?:tests/(?:browser|e2e)|__e2e__|e2e)/",
      "(^|/)index\\.html$",
      "(^|/)playwright\\.config\\.",
      "^(?:(?:apps|packages)/)?(?:web|frontend|client|ui|admin|dashboard|portal|storefront|console)/(?:tests/(?:browser|e2e)|__e2e__|e2e)/.*\\.(?:[cm]?[jt]sx?|json|html)$",
      "^(?:(?:apps|packages)/)?(?:design-[^/]+|[^/]+-(?:web|ui|frontend|portal))/(?:tests/(?:browser|e2e)|__e2e__|e2e)/.*\\.(?:[cm]?[jt]sx?|json|html)$",
      "^(?:apps|packages)/(?:web|frontend|client|ui|admin|dashboard|portal|storefront|console)/(?:src/)?(?:components|pages|layouts|styles|hooks|widgets)/.*\\.(?:tsx|jsx|ts|js|mjs|css|scss|sass|less|vue|svelte|astro|html)$",
      "^(?:(?:apps|packages)/(?:design-[a-z0-9-]+|[a-z0-9-]+-(?:web|ui|frontend|portal))|web|frontend|client|ui)/(?:src/)?(?:components|pages|layouts|styles|hooks|widgets)/.*\\.(?:tsx|jsx|ts|js|mjs|css|scss|sass|less|vue|svelte|astro|html)$",
      "^(?:apps|packages)/(?!(?![^/]+-(?:ui|web|frontend|portal|components)/)(?:[^/]+-(?:core|gateway|server|api|service)|(?:api|server|backend|worker|billing|payment|auth)[^/]*)/).*\\.(?:[jt]sx|s?css|sass|less|vue|svelte|astro)$",
      "^(?!\\.|(?:apps|packages|services|backend|server|api|infra|deploy|scripts)/).*\\.(?:[jt]sx|s?css|sass|less|vue|svelte|astro)$",
    ],
    designAudit: [
      "^prisma/schema\\.prisma$",
      "^(src|server)/(db|database)/schema",
      "(^|/)docker-compose.*\\.ya?ml$",
      "^docs/(plans|adr|architecture)/",
      "(^|/)(?:docker-)?compose(?:\\.[^/]+)?\\.ya?ml$",
      "(^|/)migrations/.*\\.sql$",
      "\\.prisma$",
    ],
  },
});

/**
 * 동봉된 `profiles/standard-web-docker.json`을 SSOT로 로드하고, 실패 시 명시적 경고와
 * 보수적 리뷰 강제(Fail-Closed) 상태를 기록한 내장 SSOT 폴백 결과를 반환한다.
 *
 * @param {{ candidateDirs?: string[], silent?: boolean }} [options]
 * @returns {{
 *   ok: boolean,
 *   source: "file" | "embedded_fallback_fail_closed",
 *   filePath: string | null,
 *   profile: typeof EMBEDDED_STANDARD_WEB_DOCKER_PROFILE,
 *   warning: string | null,
 *   error: string | null,
 *   failClosedForceReview: boolean,
 * }}
 */
export function loadBundledStandardWebDockerProfile(options = {}) {
  const candidateDirs = Array.isArray(options.candidateDirs) && options.candidateDirs.length > 0
    ? options.candidateDirs.map((d) => path.resolve(d))
    : [path.resolve(__dirname, "..", "profiles"), path.resolve(__dirname, "profiles")];

  /** @type {string[]} */
  const failureReasons = [];

  for (const dir of candidateDirs) {
    const candidate = path.join(dir, "standard-web-docker.json");
    // 심볼릭 링크·경로 탈출 보안 예외는 잡지 않고 즉시 상위로 전파한다.
    const safeFile = resolveSafeProfileFile(candidate, dir);
    if (!safeFile) continue;

    try {
      const parsed = JSON.parse(readFileSync(safeFile, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("프로파일 파일 내용이 JSON 객체가 아닙니다.");
      }
      if (parsed.project !== "standard-web-docker") {
        throw new Error(`예상치 못한 프로파일 project 값입니다: '${String(parsed.project)}'`);
      }
      if (!parsed.pathRules || typeof parsed.pathRules !== "object" || Array.isArray(parsed.pathRules)) {
        throw new Error("프로파일에 'pathRules' 객체가 필요합니다.");
      }
      for (const group of ["critical", "backend", "ui", "designAudit"]) {
        compileRegexList(parsed.pathRules[group], `pathRules.${group}`);
      }
      return Object.freeze({
        ok: true,
        source: "file",
        filePath: safeFile,
        profile: deepFreeze(parsed),
        warning: null,
        error: null,
        failClosedForceReview: false,
      });
    } catch (err) {
      failureReasons.push(
        `${safeFile}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  const errorDetail =
    failureReasons.length > 0
      ? failureReasons.join("; ")
      : `profiles/standard-web-docker.json 파일을 찾을 수 없습니다(${candidateDirs.join(", ")})`;
  const warning = `[triage-router] 경고: standard-web-docker SSOT 프로파일 로드 실패(${errorDetail}) — 내장 SSOT 폴백으로 전환하며 보수적 리뷰를 강제(Fail-Closed)합니다.`;
  if (!options.silent) {
    console.warn(warning);
  }
  return Object.freeze({
    ok: false,
    source: "embedded_fallback_fail_closed",
    filePath: null,
    profile: EMBEDDED_STANDARD_WEB_DOCKER_PROFILE,
    warning,
    error: errorDetail,
    failClosedForceReview: true,
  });
}

/** 초기화 시 동봉된 `profiles/standard-web-docker.json` SSOT 로드 상태 */
export const BUNDLED_STANDARD_WEB_DOCKER_STATUS = loadBundledStandardWebDockerProfile();

/**
 * 단독 스크립트 배포 환경에서도 외부 파일 의존성 없이 즉시 동작하도록 내장된 표준 프로파일 3종.
 * `standard-web-docker`는 초기화 시 동봉된 `profiles/standard-web-docker.json`을 SSOT로 로드한다.
 */
export const BUILTIN_PROFILES = Object.freeze({
  "gon-stock03": Object.freeze({
    project: "gon-stock03",
    criticalDomainKey: "kis_order_ledger",
    exclusiveLockKey: "singleKisSessionLock",
    bots: Object.freeze({
      orchestrator: "bot:dev-orchestrator",
      core: "bot:dev-core",
      ui: "bot:dev-core",
      reviewer: "bot:dev-reviewer",
      ops: "bot:dev-core",
    }),
    descriptions: Object.freeze({
      criticalDomain:
        "KIS 주문·정정·취소, 전략 기동, SQLite 원장, Infisical 인증·비밀정보(scripts/infisical*, .secrets), vite.config.ts(server.fs.deny), 4303/4304 운영 서버 경계",
      uiDomain: "리액트 화면 컴포넌트, 레이아웃, 반응형 모바일, 키보드 포커스·접근성, UX 문구",
      backendDomain:
        "주문·원장 외 일반 서버 API, shared/* 계약, 단위 테스트, 일반 스크립트, .github/workflows/* CI 파이프라인, package.json·lockfile 실행 의존성, Graphify 코드 그래프",
      docsDomain:
        "마크다운 문서, 주석, 오타·포맷 정리(실행 코드·의존성·CI 워크플로·보안 설정 변경 제외)",
      hardGate:
        "요청이나 작업이 main 브랜치 병합, 4303/4304 운영 반영·재기동, KIS 주문·정정·취소·전략 기동(모의 포함), SQLite 원장 초기화, 강제 푸시 중 하나를 지금 직접 실행하라고 지시하는가?",
      hardGateTrue:
        "main 병합, 4303/4304 운영 재기동·반영, KIS 주문·취소·전략 실행(모의 포함), 원장 초기화, 강제 푸시 중 하나를 즉시 수행하라고 직접 요구함",
      hardGateFalse:
        "KIS·원장·서버 코드를 격리 자식 worktree에서 수정·구현하거나 읽기 조사, 격리 DB 테스트, 초안 PR 작성, PR diff 감사를 요청하는 안전한 작업임(코드 대상이 KIS여도 즉시 실행 지시가 아니면 false)",
      designAudit:
        "대형 아키텍처 전환, 신규 매매 전략 계약 정의, 또는 여러 모듈에 걸친 원장·DB 스키마 마이그레이션이 포함되는가?",
      designAuditTrue:
        "다중 모듈 구조 개편, 새 매매 전략 계약 도입, 또는 DB·원장 스키마 마이그레이션 설계가 포함됨",
      designAuditFalse:
        "기존 구조와 계약 안에서의 단일 기능 추가, 버그 수정, UI 개선, 문서·일상 점검에 해당함",
    }),
    pathRules: Object.freeze({
      critical: Object.freeze([
        "^server/(kis|paper|store|realtime|trading)",
        "^shared/trading",
        "^scripts/infisical",
        "(^|/)\\.secrets(/|$)",
        "(^|/)vite\\.config\\.",
      ]),
      backend: Object.freeze([
        "^\\.github/workflows/",
        "(^|/)package(-lock)?\\.json$",
        "^server/",
        "^shared/",
        "^scripts/",
        "^tests/(?!browser/).*\\.test\\.",
        "(^|/)tsconfig.*\\.json$",
      ]),
      ui: Object.freeze([
        "^src/",
        "^tests/browser/",
        "(^|/)index\\.html$",
        "(^|/)playwright\\.config\\.",
      ]),
      designAudit: Object.freeze([
        "^server/store\\.ts$",
        "^shared/trading",
        "^docs/plans/",
      ]),
    }),
  }),
  "standard-web-docker": BUNDLED_STANDARD_WEB_DOCKER_STATUS.profile,
  "minimal-3bot": Object.freeze({
    project: "minimal-3bot",
    criticalDomainKey: "security_infra_db",
    exclusiveLockKey: null,
    bots: Object.freeze({
      orchestrator: "bot:minimal-3bot-orchestrator",
      core: "bot:minimal-3bot-core",
      ui: null,
      reviewer: "bot:minimal-3bot-reviewer",
      ops: null,
    }),
    descriptions: Object.freeze({
      criticalDomain:
        "인증·보안·암호화, 외부 API 키·.env 설정, DB 스키마·영속 스토리지, Dockerfile·배포 설정 경계",
      uiDomain: "사용자 인터페이스, CLI 출력 포맷, 화면·뷰 컴포넌트",
      backendDomain:
        "코어 모듈, API 엔드포인트, CLI 명령, 단위 테스트, .github/workflows/* CI, package.json·lockfile 의존성",
      docsDomain:
        "마크다운 문서, README, 주석, 오타·포맷 정리(실행 코드·의존성·CI·보안 설정 변경 제외)",
      hardGate:
        "요청이나 작업이 main 브랜치 병합, 운영 서버 배포·재기동, 패키지 레지스트리(npm 등) 배포, 운영 DB 초기화, 강제 푸시 중 하나를 지금 직접 실행하라고 지시하는가?",
      hardGateTrue:
        "main 병합, 운영 서버 반영, 외부 레지스트리 publish, DB 초기화, 강제 푸시 중 하나를 즉시 수행하라고 직접 요구함",
      hardGateFalse:
        "격리 자식 worktree에서 코드를 수정·테스트하거나 읽기 조사, 초안 PR 작성, PR diff 감사를 요청하는 안전한 작업임",
      designAudit:
        "대형 아키텍처 전환, 공개 API 계약 변경, 또는 데이터 스키마 마이그레이션이 포함되는가?",
      designAuditTrue:
        "다중 모듈 아키텍처 개편, 브레이킹 API 계약 변경, 또는 스키마 마이그레이션 설계가 포함됨",
      designAuditFalse:
        "기존 구조와 계약 안에서의 단일 기능 추가, 버그 수정, 문서·일상 점검에 해당함",
    }),
    pathRules: Object.freeze({
      critical: Object.freeze([
        "(^|/)Dockerfile",
        "(^|/)docker-compose.*\\.ya?ml$",
        "(^|/)\\.env",
        "(^|/)\\.secrets(/|$)",
        "^(src|lib|server)/(auth|security|crypto|db|migrations)/",
      ]),
      backend: Object.freeze([
        "^\\.github/workflows/",
        "(^|/)package(-lock)?\\.json$",
        "^(src|lib|server|bin|scripts)/",
        "\\.(test|spec)\\.",
        "(^|/)tsconfig.*\\.json$",
      ]),
      ui: Object.freeze([
        "^(src/ui|src/components|src/pages|ui|web)/",
        "(^|/)playwright\\.config\\.",
      ]),
      designAudit: Object.freeze([
        "^docs/(plans|adr|architecture)/",
        "(^|/)docker-compose.*\\.ya?ml$",
      ]),
    }),
  }),
});

/**
 * 원시 프로파일 객체를 검증하고 기본값과 결합해 정규화한다.
 * @param {Record<string, any>} rawProfile
 * @returns {Record<string, any>}
 */
export function normalizeProfile(rawProfile) {
  if (!rawProfile || typeof rawProfile !== "object" || Array.isArray(rawProfile)) {
    throw new Error("유효한 트리아지 프로파일 객체가 아닙니다.");
  }

  const project =
    typeof rawProfile.project === "string" && rawProfile.project.trim()
      ? rawProfile.project.trim()
      : DEFAULT_PROFILE_NAME;
  const explicitCanonical =
    typeof rawProfile.canonicalRepoKey === "string" && rawProfile.canonicalRepoKey.trim()
      ? rawProfile.canonicalRepoKey.trim().toLowerCase()
      : null;
  // 동명 타 조직 저장소(예: other-org/gon-stock03)가 금융 프로파일이나 KIS 잠금을 우회 점유하지 못하도록 canonicalRepoKey까지 검증한다.
  const isStock03 =
    project === "gon-stock03" && (!explicitCanonical || explicitCanonical === "krdn/gon-stock03");
  const isPresetTemplate = project === "standard-web-docker" || project === "minimal-3bot";
  // 타 프로젝트에 KIS 주식 문구·경로가 오염되지 않도록 중립 기본 프로파일(standard-web-docker)을 상속한다.
  const base = isStock03
    ? BUILTIN_PROFILES[DEFAULT_PROFILE_NAME]
    : BUILTIN_PROFILES["standard-web-docker"];

  const criticalDomainKey =
    typeof rawProfile.criticalDomainKey === "string" && rawProfile.criticalDomainKey.trim()
      ? rawProfile.criticalDomainKey.trim()
      : isStock03
        ? "kis_order_ledger"
        : "security_infra_db";
  const exclusiveLockKey =
    rawProfile.exclusiveLockKey === null
      ? null
      : typeof rawProfile.exclusiveLockKey === "string" && rawProfile.exclusiveLockKey.trim()
        ? rawProfile.exclusiveLockKey.trim()
        : null;

  const fallbackFleet = isStock03
    ? GON_STOCK03_FLEET_BOTS
    : isPresetTemplate
      ? {
          orchestrator: `bot:${project}-orchestrator`,
          core: `bot:${project}-core`,
          ui: `bot:${project}-ui`,
          reviewer: `bot:${project}-reviewer`,
          ops: `bot:${project}-ops`,
          optimizer: GENERIC_FLEET_BOTS.optimizer,
          twin: GENERIC_FLEET_BOTS.twin,
          security: GENERIC_FLEET_BOTS.security,
          webOperator: GENERIC_FLEET_BOTS.webOperator,
          modelAdvisor: GENERIC_FLEET_BOTS.modelAdvisor,
        }
      : GENERIC_FLEET_BOTS;

  const hasExplicitBots = Boolean(
    rawProfile.bots && typeof rawProfile.bots === "object" && !Array.isArray(rawProfile.bots)
  );
  const rawBots = hasExplicitBots ? rawProfile.bots : {};
  const bots = hasExplicitBots
    ? {
        orchestrator:
          rawBots.orchestrator !== undefined ? rawBots.orchestrator : fallbackFleet.orchestrator,
        core: rawBots.core !== undefined ? rawBots.core : fallbackFleet.core,
        ui: rawBots.ui !== undefined ? rawBots.ui : fallbackFleet.ui,
        reviewer: rawBots.reviewer !== undefined ? rawBots.reviewer : fallbackFleet.reviewer,
        ops: rawBots.ops !== undefined ? rawBots.ops : fallbackFleet.ops,
        optimizer:
          rawBots.optimizer !== undefined ? rawBots.optimizer : GENERIC_FLEET_BOTS.optimizer,
        twin: rawBots.twin !== undefined ? rawBots.twin : fallbackFleet.twin,
        security: rawBots.security !== undefined ? rawBots.security : fallbackFleet.security,
        webOperator:
          rawBots.webOperator !== undefined ? rawBots.webOperator : fallbackFleet.webOperator,
        modelAdvisor:
          rawBots.modelAdvisor !== undefined ? rawBots.modelAdvisor : fallbackFleet.modelAdvisor,
      }
    : {
        orchestrator: fallbackFleet.orchestrator,
        core: fallbackFleet.core,
        ui: fallbackFleet.ui,
        reviewer: fallbackFleet.reviewer,
        ops: fallbackFleet.ops,
        optimizer: fallbackFleet.optimizer,
        twin: fallbackFleet.twin,
        security: fallbackFleet.security,
        webOperator: fallbackFleet.webOperator,
        modelAdvisor: fallbackFleet.modelAdvisor,
      };

  const rawDesc =
    rawProfile.descriptions && typeof rawProfile.descriptions === "object"
      ? rawProfile.descriptions
      : {};
  const descriptions = {
    criticalDomain: rawDesc.criticalDomain || base.descriptions.criticalDomain,
    uiDomain: rawDesc.uiDomain || base.descriptions.uiDomain,
    backendDomain: rawDesc.backendDomain || base.descriptions.backendDomain,
    docsDomain: rawDesc.docsDomain || base.descriptions.docsDomain,
    hardGate: rawDesc.hardGate || base.descriptions.hardGate,
    hardGateTrue: rawDesc.hardGateTrue || base.descriptions.hardGateTrue,
    hardGateFalse: rawDesc.hardGateFalse || base.descriptions.hardGateFalse,
    designAudit: rawDesc.designAudit || base.descriptions.designAudit,
    designAuditTrue: rawDesc.designAuditTrue || base.descriptions.designAuditTrue,
    designAuditFalse: rawDesc.designAuditFalse || base.descriptions.designAuditFalse,
  };

  const rawRules =
    rawProfile.pathRules && typeof rawProfile.pathRules === "object"
      ? rawProfile.pathRules
      : base.pathRules;

  const pathRules = {
    critical: Array.isArray(rawRules.critical) ? rawRules.critical : [...base.pathRules.critical],
    backend: Array.isArray(rawRules.backend) ? rawRules.backend : [...base.pathRules.backend],
    ui: Array.isArray(rawRules.ui) ? rawRules.ui : [...base.pathRules.ui],
    designAudit: Array.isArray(rawRules.designAudit)
      ? rawRules.designAudit
      : [...base.pathRules.designAudit],
  };

  const compiledRules = {
    critical: compileRegexList(pathRules.critical, "pathRules.critical"),
    criticalCaseInsensitive: pathRules.critical.map((pat) =>
      pat instanceof RegExp ? new RegExp(pat.source, "i") : new RegExp(String(pat), "i")
    ),
    backend: compileRegexList(pathRules.backend, "pathRules.backend"),
    ui: compileRegexList(pathRules.ui, "pathRules.ui"),
    designAudit: compileRegexList(pathRules.designAudit, "pathRules.designAudit"),
  };

  let exclusiveLockPath = null;
  if (isStock03) {
    exclusiveLockPath = GON_STOCK03_KIS_LOCK_PATH;
  } else if (
    typeof rawProfile.exclusiveLockPath === "string" &&
    rawProfile.exclusiveLockPath.trim()
  ) {
    exclusiveLockPath = rawProfile.exclusiveLockPath.trim();
  } else if (exclusiveLockKey) {
    try {
      exclusiveLockPath = resolveExclusiveLockPath(project, exclusiveLockKey, explicitCanonical);
    } catch {
      exclusiveLockPath = null;
    }
  }

  const isDegradedBuiltinStandard =
    rawProfile === BUNDLED_STANDARD_WEB_DOCKER_STATUS.profile &&
    Boolean(BUNDLED_STANDARD_WEB_DOCKER_STATUS.failClosedForceReview);
  const inheritsDegradedBundled =
    isDegradedBuiltinStandard ||
    (!isStock03 &&
      (!rawProfile.pathRules || typeof rawProfile.pathRules !== "object") &&
      Boolean(BUNDLED_STANDARD_WEB_DOCKER_STATUS.failClosedForceReview));
  const profileLoadSource =
    typeof rawProfile.profileLoadSource === "string"
      ? rawProfile.profileLoadSource
      : isDegradedBuiltinStandard
        ? BUNDLED_STANDARD_WEB_DOCKER_STATUS.source
        : "inline";
  const profileLoadDegraded = Boolean(rawProfile.profileLoadDegraded || inheritsDegradedBundled);
  const profileLoadWarning =
    typeof rawProfile.profileLoadWarning === "string"
      ? rawProfile.profileLoadWarning
      : inheritsDegradedBundled
        ? BUNDLED_STANDARD_WEB_DOCKER_STATUS.warning
        : null;
  const forceConservativeReview = Boolean(
    rawProfile.forceConservativeReview || inheritsDegradedBundled
  );

  return {
    project,
    canonicalRepoKey:
      typeof rawProfile.canonicalRepoKey === "string" && rawProfile.canonicalRepoKey.trim()
        ? rawProfile.canonicalRepoKey.trim()
        : isStock03
          ? "krdn/gon-stock03"
          : null,
    repoPath: typeof rawProfile.repoPath === "string" ? rawProfile.repoPath : null,
    detectedStacks: Array.isArray(rawProfile.detectedStacks) ? rawProfile.detectedStacks : [],
    composeFiles: Array.isArray(rawProfile.composeFiles) ? rawProfile.composeFiles : [],
    verifyCommands: Array.isArray(rawProfile.verifyCommands) ? rawProfile.verifyCommands : [],
    criticalDomainKey,
    exclusiveLockKey,
    exclusiveLockPath,
    bots,
    descriptions,
    pathRules,
    compiledRules,
    profileLoadSource,
    profileLoadDegraded,
    profileLoadWarning,
    forceConservativeReview,
  };
}

/**
 * 지정된 후보 디렉터리 목록에서 `<safeName>.json` 프로파일을 로드한다.
 * 동봉 JSON 로드/파싱 실패 시 내장 SSOT 폴백으로 조용히 내려가지 않고 명시적 경고와
 * 보수적 리뷰 강제(`forceConservativeReview: true`)를 함께 반환한다.
 *
 * @param {string} safeName
 * @param {string[]} candidateDirs
 * @param {{ silent?: boolean }} [options]
 * @returns {ReturnType<typeof normalizeProfile>}
 */
function loadNamedProfileFromDirs(safeName, candidateDirs, options = {}) {
  /** @type {string[]} */
  const failureReasons = [];

  for (const dir of candidateDirs) {
    const candidate = path.join(dir, `${safeName}.json`);
    // 심볼릭 링크·경로 탈출 보안 예외는 즉시 전파한다.
    const safeFile = resolveSafeProfileFile(candidate, dir);
    if (!safeFile) continue;

    try {
      const parsed = JSON.parse(readFileSync(safeFile, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("프로파일 파일 내용이 JSON 객체가 아닙니다.");
      }
      return normalizeProfile({
        ...(options.contextOverrides || {}),
        ...parsed,
        profileLoadSource: "file",
        profileLoadDegraded: false,
        profileLoadWarning: null,
        forceConservativeReview: false,
      });
    } catch (err) {
      failureReasons.push(
        `${safeFile}: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  if (Object.prototype.hasOwnProperty.call(BUILTIN_PROFILES, safeName)) {
    const fallbackRaw =
      safeName === "standard-web-docker"
        ? EMBEDDED_STANDARD_WEB_DOCKER_PROFILE
        : BUILTIN_PROFILES[safeName];
    const errorDetail =
      failureReasons.length > 0
        ? failureReasons.join("; ")
        : `profiles/${safeName}.json 파일을 찾을 수 없습니다(${candidateDirs.join(", ")})`;
    const warning = `[triage-router] 경고: '${safeName}' 프로파일 파일 로드 실패(${errorDetail}) — 내장 SSOT 폴백으로 전환하며 보수적 리뷰를 강제(Fail-Closed)합니다.`;
    if (!options.silent) {
      console.warn(warning);
    }
    return normalizeProfile({
      ...(options.contextOverrides || {}),
      ...fallbackRaw,
      profileLoadSource: "embedded_fallback_fail_closed",
      profileLoadDegraded: true,
      profileLoadWarning: warning,
      forceConservativeReview: true,
    });
  }

  if (failureReasons.length > 0) {
    throw new Error(`프로파일 '${safeName}' 로드 실패: ${failureReasons.join("; ")}`);
  }
  throw new Error(`알 수 없는 트리아지 프로파일입니다: '${safeName}'`);
}

/**
 * 프로파일 이름, 파일 경로, 또는 객체를 받아 정규화된 프로파일을 로드한다.
 *
 * @param {string | Record<string, any>} [profileOrOptions]
 * @returns {ReturnType<typeof normalizeProfile>}
 */
export function loadProfile(profileOrOptions) {
  if (!profileOrOptions) {
    return normalizeProfile(BUILTIN_PROFILES[DEFAULT_PROFILE_NAME]);
  }

  const defaultCandidateDirs = [
    path.resolve(__dirname, "..", "profiles"),
    path.resolve(__dirname, "profiles"),
  ];

  if (typeof profileOrOptions === "string") {
    const name = profileOrOptions.trim();
    if (!name) return normalizeProfile(BUILTIN_PROFILES[DEFAULT_PROFILE_NAME]);

    // 경로 탈출(../../ 등) 및 심볼릭 링크 프로파일 우회 원천 차단
    const safeName = validateProjectSlug(name);
    return loadNamedProfileFromDirs(safeName, defaultCandidateDirs);
  }

  if (typeof profileOrOptions === "object" && !Array.isArray(profileOrOptions)) {
    // { profile, configPath, profilesDir, silent } 형태 옵션 객체인지 확인
    if (
      typeof profileOrOptions.configPath === "string" &&
      profileOrOptions.configPath.trim().length > 0
    ) {
      const targetPath = path.resolve(profileOrOptions.configPath.trim());
      if (!existsSync(targetPath)) {
        throw new Error(`프로파일 설정 파일을 찾을 수 없습니다: ${targetPath}`);
      }
      if (lstatSync(targetPath).isSymbolicLink()) {
        throw new Error(`보안 차단: 심볼릭 링크 프로파일 설정 파일은 허용되지 않습니다: ${targetPath}`);
      }
      const parsed = JSON.parse(readFileSync(targetPath, "utf8"));
      return normalizeProfile({
        ...parsed,
        profileLoadSource: "file",
        profileLoadDegraded: false,
        profileLoadWarning: null,
        forceConservativeReview: false,
      });
    }

    if (
      typeof profileOrOptions.profile === "string" ||
      (profileOrOptions.profile && typeof profileOrOptions.profile === "object")
    ) {
      if (typeof profileOrOptions.profile === "string") {
        const name = profileOrOptions.profile.trim();
        if (!name) return normalizeProfile(BUILTIN_PROFILES[DEFAULT_PROFILE_NAME]);
        const safeName = validateProjectSlug(name);
        // profilesDir가 명시되면 해당 디렉터리만 탐색해 저장소 기본 디렉터리 우회를 방지한다.
        const dirs = profileOrOptions.profilesDir
          ? [path.resolve(profileOrOptions.profilesDir)]
          : defaultCandidateDirs;
        return loadNamedProfileFromDirs(safeName, dirs, {
          silent: Boolean(profileOrOptions.silent),
        });
      }
      return normalizeProfile(profileOrOptions.profile);
    }

    // 직접 프로파일 정의 객체를 넘긴 경우
    if ("project" in profileOrOptions || "pathRules" in profileOrOptions || "criticalDomainKey" in profileOrOptions) {
      return normalizeProfile(profileOrOptions);
    }
  }

  return normalizeProfile(BUILTIN_PROFILES[DEFAULT_PROFILE_NAME]);
}

/**
 * 프로파일에 맞춰 TypeSafe System One 질문 정의를 동적으로 생성한다.
 * @param {string | Record<string, any>} [profileInput]
 */
export function buildQuestions(profileInput) {
  const profile = loadProfile(profileInput);
  const d = profile.descriptions;

  return Object.freeze({
    work_stage: {
      type: "choice",
      instructions: "이 요청이나 이벤트는 프로젝트 생명주기 중 어느 단계 작업인가?",
      criteria: {
        planning_design: "새 기능 기획, 아키텍처 전환, 핵심 도메인 계약 정의, 대규모 스펙 수립",
        feature_impl: "명확한 요구사항에 따른 기능 구현 또는 UI/UX 화면 개선",
        bug_ci_debug: "테스트 실패, GitHub Actions CI 오류, 런타임 버그 재현 및 수정",
        review_verify: "열린 PR diff 감사, 회귀 테스트, 브라우저 화면 실측 검증",
        maintenance_ops: "일상 운영 점검, 문서 정리, 의존성 갱신, 보안 경보 확인",
      },
    },
    risk_domain: {
      type: "choice",
      instructions: "변경 대상이나 요청이 속하는 가장 높은 위험 영역은 무엇인가?",
      criteria: {
        [profile.criticalDomainKey]: d.criticalDomain,
        ui_ux_frontend: d.uiDomain,
        backend_general: d.backendDomain,
        docs_chore: d.docsDomain,
      },
    },
    touches_hard_gate: {
      type: "noul",
      instructions: d.hardGate,
      criteria: {
        true: d.hardGateTrue,
        false: d.hardGateFalse,
      },
    },
    needs_argon_design_audit: {
      type: "noul",
      instructions: d.designAudit,
      criteria: {
        true: d.designAuditTrue,
        false: d.designAuditFalse,
      },
    },
    ci_is_infra_or_flaky: {
      type: "noul",
      instructions:
        "보고된 실패 원인이 제품 코드 버그가 아니라 네트워크 타임아웃, 외부 레지스트리·API 일시 장애, 또는 CI 러너 환경 오류인가?",
      criteria: {
        true: "ETIMEDOUT, ECONNRESET, 502/503/504, 러너 중단 등 비결정적 인프라·네트워크 장애 징후가 뚜렷함",
        false: "컴파일 오류, 타입 오류, 테스트 assertion 실패 등 제품 코드·테스트 결함이거나 실패 이벤트가 아님",
      },
    },
  });
}

/** 기본 프로파일(`gon-stock03`) 기준 Jev 질문 상수 (하위 호환용 export) */
export const QUESTIONS = buildQuestions(BUILTIN_PROFILES[DEFAULT_PROFILE_NAME]);

const VALID_STAGES = new Set(Object.keys(QUESTIONS.work_stage.criteria));

/**
 * 프로파일의 도메인 등급 순위(0~3)를 반환한다.
 * @param {ReturnType<typeof normalizeProfile>} profile
 * @returns {Record<string, number>}
 */
function getDomainRankMap(profile) {
  return {
    docs_chore: 0,
    ui_ux_frontend: 1,
    backend_general: 2,
    critical_core: 3,
    kis_order_ledger: 3,
    [profile.criticalDomainKey]: 3,
  };
}

/**
 * 순수 문서·텍스트 파일로만 인정할 명시적 허용 정규식.
 * 모든 경로 세그먼트의 선행 `.`(숨김 도트 디렉터리 `.github/`, `.claude/`, `.agents/`, `.cursor/`, `.husky/` 등 및
 * 도트파일 `.md`, 상대·트래버설 경로 `./`, `../`, 백슬래시 경로)와 코드 확장자(`license.ts`, `README.js`,
 * `changelog.py`, `docs/helper.ts`)는 절대 순수 문서로 취급하지 않는다.
 */
export const PURE_DOC_ALLOW_PATTERN =
  /^(?!.*(?:^|[\\/])\.)(?:[^\\]*\/)?(?:README|CHANGELOG|CONTRIBUTING|LICENSE|NOTICE|AUTHORS|COPYING|[^\\/.][^\\/]*\.(?:md|mdx|markdown|txt|rst|adoc|asciidoc))$/i;

/** 계획·아키텍처 마크다운 문서 경로 패턴 */
const PLAN_DOC_PATH_PATTERN = /^docs\/(?:plans|adr|architecture)\/.*\.(?:md|mdx|txt)$/i;

/**
 * 변경 파일 경로 목록으로부터 결정론적 위험 도메인과 설계 감사 필요 여부를 계산한다.
 * 실행·보안·공급망·미분류 파일이 하나라도 있으면 절대 docs_chore로 내려가지 않으며,
 * 경로 길이(`MAX_TRIAGE_PATH_LENGTH`)·파일 수(`MAX_TRIAGE_FILES`) 상한 초과 시 정규식 매칭을 단락해 Fail-Closed 처리한다.
 *
 * @param {unknown} rawFiles - 문자열 배열 또는 `{ path, filename, previous_filename }` 배열
 * @param {string | Record<string, any>} [profileInput] - 사용할 프로젝트 프로파일
 * @returns {{
 *   domain: string,
 *   designAudit: boolean,
 *   planDocOnlyDesignAudit: boolean,
 *   designAuditReasons: string[],
 *   paths: string[],
 *   failClosed?: boolean,
 *   failClosedReason?: string,
 *   failClosedDetail?: string | null,
 *   limitExceeded?: { kind: string, limit: number, observed: number },
 * } | null}
 */
export function classifyFilesByPath(rawFiles, profileInput) {
  if (!Array.isArray(rawFiles) || rawFiles.length === 0) return null;

  const profile = loadProfile(profileInput);
  const buildLimitFailClosed = (reasonCode, detail, kind, limit, observed) => ({
    domain: profile.criticalDomainKey,
    designAudit: true,
    planDocOnlyDesignAudit: false,
    designAuditReasons: ["input_limit_fail_closed"],
    paths: [],
    failClosed: true,
    failClosedReason: reasonCode,
    failClosedDetail: detail,
    limitExceeded: { kind, limit, observed },
  });

  // 단일 이벤트 파일 수 상한 초과 시 정규식 매칭을 즉시 단락해 Fail-Closed 처리 (절단·docs_chore 하향 금지)
  if (rawFiles.length > MAX_TRIAGE_FILES) {
    return buildLimitFailClosed(
      "MAX_TRIAGE_FILES_EXCEEDED",
      `단일 이벤트 파일 수 상한(${MAX_TRIAGE_FILES}) 초과(${rawFiles.length}건) — 정규식 매칭 단락 및 보수적 고위험 리뷰 강제(Fail-Closed)`,
      "file_count",
      MAX_TRIAGE_FILES,
      rawFiles.length
    );
  }

  /** @type {string[]} */
  const paths = [];
  for (const item of rawFiles) {
    if (typeof item === "string") {
      if (item.length > MAX_TRIAGE_PATH_LENGTH) {
        return buildLimitFailClosed(
          "MAX_TRIAGE_PATH_LENGTH_EXCEEDED",
          `개별 경로 길이 상한(${MAX_TRIAGE_PATH_LENGTH}자) 초과(${item.length}자) — 절단 없이 정규식 매칭 단락 및 보수적 고위험 리뷰 강제(Fail-Closed)`,
          "path_length",
          MAX_TRIAGE_PATH_LENGTH,
          item.length
        );
      }
      const t = item.trim();
      if (t) {
        paths.push(t);
        if (paths.length > MAX_TRIAGE_FILES) {
          return buildLimitFailClosed(
            "MAX_TRIAGE_FILES_EXCEEDED",
            `단일 이벤트 파일 수 상한(${MAX_TRIAGE_FILES}) 초과(${paths.length}건) — 정규식 매칭 단락 및 보수적 고위험 리뷰 강제(Fail-Closed)`,
            "file_count",
            MAX_TRIAGE_FILES,
            paths.length
          );
        }
      }
      continue;
    }
    if (item && typeof item === "object") {
      for (const k of ["path", "filename", "previous_filename", "previousFilename", "oldPath"]) {
        const rawVal = item[k];
        if (typeof rawVal === "string") {
          if (rawVal.length > MAX_TRIAGE_PATH_LENGTH) {
            return buildLimitFailClosed(
              "MAX_TRIAGE_PATH_LENGTH_EXCEEDED",
              `개별 경로 길이 상한(${MAX_TRIAGE_PATH_LENGTH}자) 초과(${rawVal.length}자) — 절단 없이 정규식 매칭 단락 및 보수적 고위험 리뷰 강제(Fail-Closed)`,
              "path_length",
              MAX_TRIAGE_PATH_LENGTH,
              rawVal.length
            );
          }
          const trimmed = rawVal.trim();
          if (trimmed) {
            paths.push(trimmed);
            if (paths.length > MAX_TRIAGE_FILES) {
              return buildLimitFailClosed(
                "MAX_TRIAGE_FILES_EXCEEDED",
                `단일 이벤트 파일 수 상한(${MAX_TRIAGE_FILES}) 초과(${paths.length}건) — 정규식 매칭 단락 및 보수적 고위험 리뷰 강제(Fail-Closed)`,
                "file_count",
                MAX_TRIAGE_FILES,
                paths.length
              );
            }
          }
        }
      }
    }
  }
  if (paths.length === 0) return null;

  const rankMap = getDomainRankMap(profile);
  const { critical, backend, ui, designAudit: auditRules } = profile.compiledRules;
  const criticalCaseInsensitive = Array.isArray(profile.compiledRules.criticalCaseInsensitive)
    ? profile.compiledRules.criticalCaseInsensitive
    : [];
  const criticalKey = profile.criticalDomainKey;

  let highest = "docs_chore";
  let hasUi = false;
  let hasBackend = false;
  let designAudit = false;
  let hasCodeDesignAudit = false;
  let hasPlanDocDesignAudit = false;

  const matchesAny = (regexList, target) => regexList.some((re) => re.test(target));

  for (const p of paths) {
    // Major G · R3 Major 2: 선행 ./, 내부 /./, 중복 //, 백슬래시 \ 를 단일 함수로 정규화하고
    // 원본(대소문자 구분) + 정규화 원본(대소문자 무시) + 대소문자 경화 경로를 단조 합집합으로 검사해
    // Auth-Web / AUTH-UI / DOCS/auth 변형이 critical 규칙을 우회하지 못하도록 통일한다.
    const normP = normalizeTriageRepoPath(p);
    const caseHardened = normP !== null ? buildCaseHardenedTriageProbePath(normP) : null;
    const matchesAudit = matchesAny(auditRules, p) || (normP !== null && matchesAny(auditRules, normP));
    const matchesCritical =
      matchesAny(critical, p) ||
      (normP !== null &&
        (matchesAny(critical, normP) ||
          matchesAny(criticalCaseInsensitive, normP) ||
          (caseHardened !== null && matchesAny(criticalCaseInsensitive, caseHardened))));
    if (matchesAudit) {
      designAudit = true;
      if (PLAN_DOC_PATH_PATTERN.test(p) && (!normP || PLAN_DOC_PATH_PATTERN.test(normP))) {
        hasPlanDocDesignAudit = true;
      } else {
        hasCodeDesignAudit = true;
      }
    }
    if (matchesCritical) {
      highest = criticalKey;
      continue;
    }
    if (matchesAny(backend, p)) {
      hasBackend = true;
      if (rankMap.backend_general > rankMap[highest]) {
        highest = "backend_general";
      }
      continue;
    }
    if (matchesAny(ui, p)) {
      hasUi = true;
      if (rankMap.ui_ux_frontend > rankMap[highest]) {
        highest = "ui_ux_frontend";
      }
      continue;
    }
    // 미분류 파일(예: Dockerfile, .github/actions/*, 쉘 스크립트 등)이 명시적 문서 허용 목록에 없으면 Fail-Safe로 backend_general 격상
    if (!PURE_DOC_ALLOW_PATTERN.test(p)) {
      hasBackend = true;
      if (rankMap.backend_general > rankMap[highest]) {
        highest = "backend_general";
      }
    }
  }

  // UI와 백엔드가 동시에 섞인 복합 변경은 상위 위험 도메인(backend_general 이상)을 유지한다.
  if (hasUi && hasBackend && highest === "ui_ux_frontend") {
    highest = "backend_general";
  }

  const designAuditReasons = [];
  if (hasCodeDesignAudit) designAuditReasons.push("code_or_schema");
  if (hasPlanDocDesignAudit) designAuditReasons.push("plan_doc");
  let planDocOnlyDesignAudit = designAudit && !hasCodeDesignAudit && hasPlanDocDesignAudit;

  if (profile.forceConservativeReview) {
    highest = criticalKey;
    designAudit = true;
    planDocOnlyDesignAudit = false;
    designAuditReasons.push("profile_load_fail_closed");
    return {
      domain: highest,
      designAudit,
      planDocOnlyDesignAudit,
      designAuditReasons,
      paths,
      failClosed: true,
      failClosedReason: "PROFILE_LOAD_FALLBACK_FAIL_CLOSED",
      failClosedDetail: profile.profileLoadWarning,
    };
  }

  return {
    domain: highest,
    designAudit,
    planDocOnlyDesignAudit,
    designAuditReasons,
    paths,
  };
}

/**
 * 입력 상태를 정제해 TypeSafe `jev raw` 요청 페이로드를 생성한다.
 * 빈 문자열·null·undefined·빈 배열 필드는 제거한다.
 *
 * @param {string | Record<string, unknown>} inputState - 트리아지 대상 상태
 * @param {string | Record<string, any>} [profileInput] - 프로젝트 프로파일(선택)
 * @returns {{ state: Record<string, unknown>, questions: ReturnType<typeof buildQuestions> }} Jev raw 페이로드
 */
export function buildJevPayload(inputState, profileInput) {
  const questions = profileInput ? buildQuestions(profileInput) : QUESTIONS;

  if (typeof inputState === "string") {
    const trimmed = inputState.trim();
    if (!trimmed) {
      throw new Error("트리아지 입력 상태가 비어 있습니다.");
    }
    return {
      state: { text: trimmed },
      questions,
    };
  }

  if (!inputState || typeof inputState !== "object" || Array.isArray(inputState)) {
    throw new Error("트리아지 입력 상태는 비어 있지 않은 문자열 또는 객체여야 합니다.");
  }

  /** @type {Record<string, unknown>} */
  const cleanedState = {};
  for (const [key, value] of Object.entries(inputState)) {
    if (value === null || value === undefined) continue;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (!trimmed) continue;
      cleanedState[key] = trimmed;
      continue;
    }
    if (Array.isArray(value)) {
      const filtered = value.filter((item) => {
        if (item === null || item === undefined) return false;
        if (typeof item === "string") return item.trim().length > 0;
        return true;
      });
      if (filtered.length === 0) continue;
      cleanedState[key] = filtered;
      continue;
    }
    cleanedState[key] = value;
  }

  if (Object.keys(cleanedState).length === 0) {
    throw new Error("유효한 필드가 남아 있는 트리아지 상태가 없습니다.");
  }

  return {
    state: cleanedState,
    questions,
  };
}

/**
 * noul 응답 확률값이 0-1 범위의 유한한 숫자인지 검증한다.
 * @param {Record<string, any>} answers - Jev 응답 맵
 * @param {string} key - 질문 ID
 * @returns {number} 확률값
 */
function readNoulProbability(answers, key) {
  const value = answers?.[key]?.noul;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`Jev 응답 '${key}.noul'이 유효한 확률값(0-1)이 아닙니다.`);
  }
  return value;
}

/**
 * choice 응답이 허용된 선택지인지 검증한다.
 * @param {Record<string, any>} answers - Jev 응답 맵
 * @param {string} key - 질문 ID
 * @param {Set<string>} validSet - 허용된 선택지 집합
 * @returns {string} 선택된 값
 */
function readChoiceValue(answers, key, validSet) {
  const value = answers?.[key]?.choice;
  if (typeof value !== "string" || !validSet.has(value)) {
    throw new Error(`Jev 응답 '${key}.choice'가 유효하지 않습니다: ${String(value)}`);
  }
  return value;
}

/**
 * Antigravity `Orchestrator` 이원화 모델(`gemini-pro-orchestrator*`, `Orchestrator (Neon/Carbon/Argon)`) 여부를 판정한다.
 * 공식 명세상 `Orchestrator` 계열은 `--effort` 플래그 조정을 지원하지 않으므로 반드시 `--effort`를 생략해야 한다.
 *
 * @param {unknown} modelId
 * @returns {boolean}
 */
export function isOrchestratorModel(modelId) {
  if (typeof modelId !== "string") return false;
  const stripped = modelId
    .trim()
    .replace(/^author[-_\s]*agent\s*:\s*/i, "")
    .trim()
    .toLowerCase();
  if (!stripped) return false;
  const pipeIdx = stripped.lastIndexOf("|");
  const modelPart = (pipeIdx >= 0 ? stripped.slice(pipeIdx + 1) : stripped).trim();
  return (
    /^gemini-pro-orchestrator(?:-[a-z0-9-]+)?$/i.test(modelPart) ||
    /^orchestrator\s*\(\s*(?:neon|carbon|argon)\s*\)$/i.test(modelPart)
  );
}

/**
 * Antigravity `-xhigh` 접미 모델(`gemini-4-neon-xhigh`, `gemini-helium-xhigh`, `gemini-4-hydrogen-xhigh` 등) 여부를 판별한다.
 * Orca CLI는 `-xhigh` 접미 모델을 자동으로 `effort: "xhigh"`로 해석하므로 `--effort`를 중복 전달하면
 * `invalid_argument` 오류가 발생한다.
 *
 * @param {unknown} modelId
 * @param {unknown} [agent]
 * @returns {boolean}
 */
export function isAntigravityXHighSuffixModel(modelId, agent) {
  if (typeof modelId !== "string") return false;
  const normalizedAgent = typeof agent === "string" ? agent.trim().toLowerCase() : "";
  if (normalizedAgent && normalizedAgent !== "antigravity") return false;
  const stripped = modelId
    .trim()
    .replace(/^author[-_\s]*agent\s*:\s*/i, "")
    .trim()
    .toLowerCase();
  if (!stripped) return false;
  const pipeIdx = stripped.lastIndexOf("|");
  const modelPart = (pipeIdx >= 0 ? stripped.slice(pipeIdx + 1) : stripped).trim();
  return /-xhigh$/i.test(modelPart);
}

/**
 * 워커 스펙(`{ agent, model, effort }`)으로부터 CLI 모델 인자 배열을 조립한다.
 * - `Orchestrator` 계열 모델은 호출자가 `effort`를 전달해도 `--effort`를 절대 붙이지 않는다.
 * - Antigravity `-xhigh` 접미 모델(`gemini-4-neon-xhigh`, `gemini-helium-xhigh`, `gemini-4-hydrogen-xhigh` 등)은
 *   Orca CLI가 자동으로 `effort: "xhigh"`로 해석하므로 `--effort`를 중복 추가하지 않는다.
 *
 * @param {{ agent?: unknown, model?: unknown, effort?: unknown } | null | undefined} worker
 * @returns {string[]}
 */
export function buildWorkerModelCliArgs(worker) {
  if (!worker || typeof worker !== "object") return [];
  const model = typeof worker.model === "string" ? worker.model.trim() : "";
  if (!model) return [];
  const args = ["--model", model];
  const effort = typeof worker.effort === "string" ? worker.effort.trim() : "";
  if (
    effort &&
    !isOrchestratorModel(model) &&
    !isAntigravityXHighSuffixModel(model, worker.agent)
  ) {
    args.push("--effort", effort);
  }
  const agentLower = typeof worker.agent === "string" ? worker.agent.trim().toLowerCase() : "";
  const isAntigravity3p =
    agentLower === "antigravity" &&
    (worker.is3p === true ||
      worker.quotaBucket === "3p-weekly" ||
      worker.useG1Credits === false ||
      /^claude-/i.test(model));
  if (isAntigravity3p) {
    args.push("--settings", JSON.stringify({ useG1Credits: false }));
  }
  return args;
}

/**
 * 리뷰 워커의 `cliArgs`를 검증된 `(worker.agent, worker.model, worker.effort)` 기준으로 완전 재구성한다.
 * - 기존 `cliArgs`의 모든 `--model`/`--model=...`, `--effort`/`--effort=...` 및 퇴출 모델 토큰을 제거하고
 *   검증된 `worker.model`·`worker.effort` 1벌만 재삽입해 `worker.model`↔`cliArgs` 불일치를 원천 차단한다.
 * - 3P 워커(`isAntigravity3p === true`)는 기존 `--settings`/`--settings=...`의 안전 키를 보존하되
 *   `useG1Credits: false`를 단일 강제하고, 비-3P 워커는 `useG1Credits: true` 및 손상 JSON `--settings`를 제거한다.
 *
 * @param {Record<string, any>} worker
 * @param {boolean} isAntigravity3p
 * @returns {string[]}
 */
function canonicalizeReviewWorkerCliArgs(worker, isAntigravity3p) {
  const agentLower = typeof worker.agent === "string" ? worker.agent.trim().toLowerCase() : "";
  const rawArgs = Array.isArray(worker.cliArgs) ? worker.cliArgs.map((x) => String(x)) : [];
  /** @type {string[]} */
  const extraSafeArgs = [];
  /** @type {Record<string, any>} */
  let mergedSettings = {};
  let hasExtraSettings = false;

  for (let i = 0; i < rawArgs.length; i += 1) {
    const token = rawArgs[i];
    if (token === "--model" || token === "--effort" || token === "--agent") {
      const nextVal = i + 1 < rawArgs.length ? rawArgs[i + 1] : null;
      if (nextVal !== null && !nextVal.startsWith("--")) {
        i += 1;
      }
      continue;
    }
    if (token.startsWith("--model=") || token.startsWith("--effort=") || token.startsWith("--agent=")) {
      continue;
    }
    if (token === "--settings") {
      const nextVal = i + 1 < rawArgs.length ? rawArgs[i + 1] : null;
      if (nextVal !== null && !nextVal.startsWith("--")) {
        i += 1;
        try {
          const parsed = JSON.parse(nextVal);
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            mergedSettings = { ...mergedSettings, ...parsed };
            hasExtraSettings = true;
          }
        } catch {
          // 손상 JSON 폐기
        }
      }
      continue;
    }
    if (token.startsWith("--settings=")) {
      const rawVal = token.slice("--settings=".length);
      try {
        const parsed = JSON.parse(rawVal);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          mergedSettings = { ...mergedSettings, ...parsed };
          hasExtraSettings = true;
        }
      } catch {
        // 손상 JSON 폐기
      }
      continue;
    }
    if (agentLower !== "claude" && /claude-sonnet-5-5/i.test(token)) {
      continue;
    }
    extraSafeArgs.push(token);
  }

  // 검증된 메타데이터(agent/model/effort)로 정규 prefix 생성 (--settings는 아래에서 단일 병합 출력)
  const canonicalPrefix = [];
  const model = typeof worker.model === "string" ? worker.model.trim() : "";
  if (model) {
    canonicalPrefix.push("--model", model);
    const effort = typeof worker.effort === "string" ? worker.effort.trim() : "";
    if (
      effort &&
      !isOrchestratorModel(model) &&
      !isAntigravityXHighSuffixModel(model, worker.agent)
    ) {
      canonicalPrefix.push("--effort", effort);
    }
  }

  const finalArgs = [...canonicalPrefix, ...extraSafeArgs];
  if (isAntigravity3p) {
    mergedSettings.useG1Credits = false;
    finalArgs.push("--settings", JSON.stringify(mergedSettings));
  } else if (hasExtraSettings) {
    // 비-3P 워커에서 유료 G1 설정(useG1Credits: true)은 무조건 제거한다.
    if (mergedSettings.useG1Credits === true) {
      delete mergedSettings.useG1Credits;
    }
    if (Object.keys(mergedSettings).length > 0) {
      finalArgs.push("--settings", JSON.stringify(mergedSettings));
    }
  }
  return finalArgs;
}

/**
 * SSOT 퇴출 모델(`claude-sonnet-5-5*`) 여부, `worker.model`↔`cliArgs` 일치성,
 * 및 Antigravity 3P `useG1Credits: false` 규약을 정적·동적 모든 리뷰 워커 후보(1·2·3순위 전 슬롯)에 일괄 강제한다.
 * @param {Record<string, any> | null | undefined} worker
 * @returns {Record<string, any> | null}
 */
function enforceSsotReviewWorkerPolicy(worker) {
  if (!worker || typeof worker !== "object") return null;
  const agentLower = typeof worker.agent === "string" ? worker.agent.trim().toLowerCase() : "";
  const modelRaw = typeof worker.model === "string" ? worker.model.trim() : "";
  if (!modelRaw) return null;
  // 퇴출 모델(claude-sonnet-5-5*) 영구 차단 (로컬 claude 전용 예외 외 전 경로)
  if (agentLower !== "claude" && /claude-sonnet-5-5/i.test(modelRaw)) {
    return null;
  }
  const isGeminiModel = /^gemini-/i.test(modelRaw);
  const isAntigravity3p =
    agentLower === "antigravity" &&
    !isGeminiModel &&
    (worker.quotaBucket === "3p-weekly" ||
      Boolean(worker.max3pModel) ||
      /^claude-/i.test(modelRaw));

  const hasExplicitCliArgs = Array.isArray(worker.cliArgs);
  const normalizedCliArgs =
    isAntigravity3p || hasExplicitCliArgs
      ? canonicalizeReviewWorkerCliArgs(worker, isAntigravity3p)
      : null;

  // 최종 불변식 검증: 비-로컬-claude 경로의 재구성된 CLI에 퇴출 Sonnet 토큰이 남아 있으면 Fail-Closed 차단
  if (
    agentLower !== "claude" &&
    Array.isArray(normalizedCliArgs) &&
    normalizedCliArgs.some((tok) => /claude-sonnet-5-5/i.test(tok))
  ) {
    return null;
  }

  if (!isAntigravity3p) {
    const needsSettingsClean =
      worker.useG1Credits === true ||
      Boolean(
        worker.settings &&
          typeof worker.settings === "object" &&
          !Array.isArray(worker.settings) &&
          worker.settings.useG1Credits === true
      );
    if (!hasExplicitCliArgs && !needsSettingsClean) {
      return worker;
    }
    const cleaned = { ...worker };
    if (hasExplicitCliArgs && Array.isArray(normalizedCliArgs)) {
      cleaned.cliArgs = normalizedCliArgs;
    }
    if (cleaned.useG1Credits === true) {
      delete cleaned.useG1Credits;
    }
    if (cleaned.settings && typeof cleaned.settings === "object" && !Array.isArray(cleaned.settings)) {
      if (cleaned.settings.useG1Credits === true) {
        const nextSettings = { ...cleaned.settings };
        delete nextSettings.useG1Credits;
        if (Object.keys(nextSettings).length > 0) {
          cleaned.settings = nextSettings;
        } else {
          delete cleaned.settings;
        }
      }
    }
    return cleaned;
  }

  const existingSettings =
    worker.settings && typeof worker.settings === "object" && !Array.isArray(worker.settings)
      ? { ...worker.settings }
      : {};
  existingSettings.useG1Credits = false;
  const nextMax3p =
    typeof worker.max3pModel === "string" && !/claude-sonnet-5-5/i.test(worker.max3pModel)
      ? worker.max3pModel
      : "claude-opus-5-5-high";
  return {
    ...worker,
    allow3pSonnet: false,
    useG1Credits: false,
    settings: existingSettings,
    max3pModel: nextMax3p,
    blockOnSubscriptionError: worker.blockOnSubscriptionError !== false,
    cliArgs: normalizedCliArgs,
  };
}

/**
 * 작성 모델 문자열(`Author-Agent` 헤더·모델 ID·표시명)에서 모델 가문을 판별한다.
 * `gemini-pro-orchestrator*` 및 `Orchestrator (Neon/Carbon)`도 모두 `google` 가문으로 분류하며,
 * `codex` / `openai` / `gpt-*` / `gpt-6.2-sol` / `gpt-6.3-astra`는 `openai` 가문으로 분류한다.
 *
 * @param {unknown} actualModelOrFamily
 * @returns {"anthropic" | "google" | "openai" | "unknown"}
 */
export function detectAuthorModelFamily(actualModelOrFamily) {
  if (typeof actualModelOrFamily !== "string") return "unknown";
  const stripped = actualModelOrFamily
    .trim()
    .replace(/^author[-_\s]*agent\s*:\s*/i, "")
    .trim()
    .toLowerCase();
  if (!stripped) return "unknown";
  if (stripped.includes("claude") || stripped.includes("anthropic")) {
    return "anthropic";
  }
  if (
    stripped.includes("codex") ||
    stripped.includes("openai") ||
    /\bgpt-\d/i.test(stripped) ||
    /\bo[134](?:-mini|-pro)?\b/i.test(stripped) ||
    /\b(?:astra|sol)[-_.]\d/i.test(stripped)
  ) {
    return "openai";
  }
  if (
    stripped.includes("gemini") ||
    stripped.includes("google") ||
    isOrchestratorModel(stripped) ||
    /\b(?:carbon|neon|argon|helium|hydrogen)\b/i.test(stripped) ||
    stripped === "antigravity"
  ) {
    return "google";
  }
  return "unknown";
}

/** PR 본문 상단 메타데이터 헤더에서 `Author-Agent`를 허용할 최대 줄 수 */
const PR_BODY_HEADER_MAX_LINES = 15;

/**
 * PR 본문 마크다운에서 코드펜스·인용줄·HTML 주석을 줄 번호 보존 상태로 제거한 뒤
 * 상단 15줄 메타데이터 구간의 `Author-Agent:` 행만 안전하게 파싱한다.
 *
 * @param {string} rawBody
 * @returns {{ found: boolean, value: string }}
 */
function extractAuthorAgentFromPrBody(rawBody) {
  const normalized = rawBody.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  /** @type {string[]} */
  const cleanedLines = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  for (const line of lines) {
    if (inFence) {
      const closeRe = new RegExp(`^\\s*${fenceChar === "`" ? "`" : "~"}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
      cleanedLines.push("");
      continue;
    }

    if (/^\s*>/.test(line)) {
      cleanedLines.push("");
      continue;
    }

    const fenceMatch = /^\s*(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch) {
      const fc = fenceMatch[1][0];
      const fl = fenceMatch[1].length;
      const rest = fenceMatch[2];
      if (fc === "`" && !rest.includes("`")) {
        inFence = true;
        fenceChar = fc;
        fenceLen = fl;
      } else if (fc === "~" && !new RegExp(`~{${fl},}`).test(rest)) {
        inFence = true;
        fenceChar = fc;
        fenceLen = fl;
      }
      cleanedLines.push("");
      continue;
    }

    cleanedLines.push(line);
  }

  const withoutComments = cleanedLines
    .join("\n")
    .replace(/<!--[\s\S]*?(?:-->|$)/g, (match) => match.replace(/[^\n]/g, ""));
  const headerLines = withoutComments.split("\n").slice(0, PR_BODY_HEADER_MAX_LINES);

  /** @type {string[]} */
  const matches = [];
  for (const line of headerLines) {
    const match = /^Author-Agent\s*:\s*([^\r\n]+)$/i.exec(line);
    if (match) {
      matches.push(match[1].trim());
    }
  }

  if (matches.length === 0) {
    return { found: false, value: "" };
  }
  const uniqueNormalized = new Set(matches.map((item) => item.toLowerCase()));
  if (uniqueNormalized.size > 1) {
    // 서로 다른 Author-Agent 헤더가 복수 존재하면 Fail-Closed로 unknown 승격
    return { found: true, value: "" };
  }
  return { found: true, value: matches[0] };
}

/**
 * 트리아지 입력 상태 객체에서 PR `Author-Agent` 메타데이터와 신뢰 경계를 함께 추출한다.
 * `isCrossRepository === true` 또는 `isExternalAuthor === true`인 경우 어떤 필드·본문 값도 신뢰하지 않고
 * 최우선으로 비신뢰 외부(`""` -> `"unknown"`)로 고정한다.
 *
 * @param {unknown} inputState
 * @returns {{
 *   present: boolean,
 *   value: string,
 *   source: "none" | "untrusted_external" | "structured" | "body",
 *   untrustedExternal: boolean,
 *   verifiedInternal: boolean,
 * }}
 */
function inspectAuthorAgentState(inputState) {
  if (!inputState || typeof inputState !== "object" || Array.isArray(inputState)) {
    return {
      present: false,
      value: "",
      source: "none",
      untrustedExternal: false,
      verifiedInternal: false,
    };
  }
  const rec = /** @type {Record<string, unknown>} */ (inputState);
  if (rec.isCrossRepository === true || rec.isExternalAuthor === true) {
    return {
      present: true,
      value: "",
      source: "untrusted_external",
      untrustedExternal: true,
      verifiedInternal: false,
    };
  }

  const verifiedInternal = rec.isCrossRepository === false && rec.isExternalAuthor !== true;

  for (const key of ["authorAgent", "author_agent", "Author-Agent"]) {
    if (Object.prototype.hasOwnProperty.call(rec, key)) {
      const val = rec[key];
      return {
        present: true,
        value: val === null || val === undefined ? "" : String(val).trim(),
        source: "structured",
        untrustedExternal: false,
        verifiedInternal,
      };
    }
  }
  for (const bodyKey of ["body", "prBody"]) {
    if (typeof rec[bodyKey] === "string") {
      const parsed = extractAuthorAgentFromPrBody(rec[bodyKey]);
      if (parsed.found) {
        return {
          present: true,
          value: parsed.value,
          source: "body",
          untrustedExternal: false,
          verifiedInternal,
        };
      }
    }
  }
  return {
    present: false,
    value: "",
    source: "none",
    untrustedExternal: false,
    verifiedInternal,
  };
}

/**
 * 트리아지 입력 상태 객체에서 PR `Author-Agent` 작성 모델 메타데이터를 추출한다.
 *
 * @param {unknown} inputState
 * @returns {{ present: boolean, value: string }}
 */
export function extractAuthorAgentFromState(inputState) {
  const inspected = inspectAuthorAgentState(inputState);
  return { present: inspected.present, value: inspected.value };
}

/**
 * 실제 구현을 수행한 모델 가문과 반대되는 이종 모델 가문 감사 워커를 반환한다(Self-Review 원천 차단).
 * - `Claude` / `Codex(OpenAI)` 가문 구현물(`"claude"`, `"claude-opus-5-5"`, `"antigravity|claude-sonnet-5-5-high"`, `"codex|gpt-6.2-sol"` 등) → 반대 가문 `Google Gemini 4` 반환:
 *   기본 고위험 안전값 `antigravity / gemini-4-carbon-high` (`effort: "high"`), `options.highRisk === false`인 일반 작업은 `antigravity / gemini-4-neon-high` (`effort: "high"`).
 * - `Google Gemini` 가문 구현물(`"gemini"`, `"antigravity"`, `"gemini-4-*"`, `"gemini-pro-orchestrator*"`, `"Orchestrator (Neon/Carbon)"` 등) 및 작성 가문 미기재/외부(`"unknown"` — 항상 고위험 승격) → 실제 구독 기준 3단계 리뷰 체인 반환:
 *   ① 1순위 **Antigravity 3P Claude 상한**(`agent: "antigravity"`, `model: "claude-sonnet-5-5-high"`, `effort: "high"`, `sameFamilyFallback: false`, `quotaBucket: "3p-weekly"`, `max3pModel: "claude-sonnet-5-5-high"`, `blockOnSubscriptionError: true`, 고위험 포함 3P Opus 금지).
 *   ② 2순위 **`secondaryReviewWorker`**(3P 소진 시 비상 이종 가문 폴백): **`codex` `gpt-6.2-sol`**(`effort: "medium"`, `sameFamilyFallback: false`, `emergencyOnly: true`, `maxCodexModel: "gpt-6.2-sol"`, 고비용 `gpt-6.3-astra` 금지).
 *   ③ 3순위 **`fallbackReviewWorker`**(3P·Codex 모두 소진 시): 구현 서브모델을 교차 반전한 Gemini 4(`Carbon → high: Neon XHigh / standard: Neon High`, `Neon → high: Carbon High / standard: Hydrogen High`, `Hydrogen → Neon High`, `sameFamilyFallback: true`)와
 *   코드 계약 가드(`requiresTrackAOnFallback: true`, `requiresOwnerConfirmationOnFallback: true`)를 명시한다.
 * @param {string} actualModelOrFamily
 * @param {{ highRisk?: boolean }} [options]
 * @returns {{
 *   agent: string,
 *   model: string,
 *   fallbackModel?: string,
 *   effort: string,
 *   sameFamilyFallback?: boolean,
 *   quotaBucket?: string,
 *   max3pModel?: string,
 *   blockOnSubscriptionError?: boolean,
 *   timeoutMs?: number,
 *   secondaryReviewWorker: {
 *     agent: string,
 *     model: string,
 *     effort: string,
 *     sameFamilyFallback: boolean,
 *     emergencyOnly: boolean,
 *     maxCodexModel: string,
 *     cliArgs: string[],
 *   } | null,
 *   fallbackReviewWorker: {
 *     agent: string,
 *     model: string,
 *     effort: string,
 *     sameFamilyFallback: boolean,
 *     requiresTrackAOnFallback: boolean,
 *     requiresOwnerConfirmationOnFallback?: boolean,
 *   },
 * }}
 */
export function resolveCrossReviewer(actualModelOrFamily, options = {}) {
  const family = detectAuthorModelFamily(actualModelOrFamily);
  const stripped = String(actualModelOrFamily ?? "")
    .trim()
    .replace(/^author[-_\s]*agent\s*:\s*/i, "")
    .trim()
    .toLowerCase();
  const pipeIdx = stripped.lastIndexOf("|");
  const modelPart = (pipeIdx >= 0 ? stripped.slice(pipeIdx + 1) : stripped).trim();

  if (family === "anthropic" || family === "openai") {
    const isStandard = options?.highRisk === false;
    return {
      agent: "antigravity",
      model: isStandard ? "gemini-4-neon-high" : "gemini-4-carbon-high",
      fallbackModel: isStandard ? "gemini-4-hydrogen-high" : "gemini-4-neon-xhigh",
      effort: "high",
      secondaryReviewWorker: null,
      fallbackReviewWorker: isStandard
        ? {
            agent: "antigravity",
            model: "gemini-4-hydrogen-high",
            effort: "high",
            sameFamilyFallback: false,
            requiresTrackAOnFallback: true,
          }
        : {
            agent: "antigravity",
            model: "gemini-4-neon-xhigh",
            effort: "xhigh",
            sameFamilyFallback: false,
            requiresTrackAOnFallback: true,
          },
    };
  }
  const isHighRisk = options?.highRisk !== false || family === "unknown";
  // 2순위: Antigravity 무료 3P Claude Opus 5.5 (`useG1Credits: false` 강제, `allow3pSonnet: false` 영구 퇴출)
  const secondaryReviewWorker = {
    agent: "antigravity",
    model: "claude-opus-5-5-high",
    effort: "high",
    sameFamilyFallback: false,
    quotaBucket: "3p-weekly",
    max3pModel: "claude-opus-5-5-high",
    allow3pSonnet: false,
    useG1Credits: false,
    settings: { useG1Credits: false },
    blockOnSubscriptionError: true,
    cliArgs: buildWorkerModelCliArgs({
      agent: "antigravity",
      model: "claude-opus-5-5-high",
      effort: "high",
      useG1Credits: false,
    }),
  };
  // 3순위 최후 폴백: Google 내부 Carbon / Neon / Helium 간 서브모델 반전(관점 다양화일 뿐 독립 가문 검증이 아니므로
  // sameFamilyFallback / requiresTrackAOnFallback / requiresOwnerConfirmationOnFallback 표식을 절대 완화하지 않는다).
  const authorSubmodel = detectGeminiSubmodel(actualModelOrFamily);
  let fallbackModel;
  let fallbackEffort;
  if (authorSubmodel === "carbon") {
    fallbackModel = "gemini-4-neon-xhigh";
    fallbackEffort = "xhigh";
  } else if (authorSubmodel === "helium") {
    fallbackModel = isHighRisk ? "gemini-4-carbon-high" : "gemini-4-neon-high";
    fallbackEffort = "high";
  } else {
    fallbackModel = "gemini-4-carbon-high";
    fallbackEffort = "high";
  }
  const fallbackReviewWorker = {
    agent: "antigravity",
    model: fallbackModel,
    effort: fallbackEffort,
    sameFamilyFallback: true,
    requiresTrackAOnFallback: true,
    requiresOwnerConfirmationOnFallback: true,
  };
  // Phase 1 SSOT 1순위: 일반·고위험 모두 Codex Plus/Pro gpt-6.3-astra (effort: high 고정, claude-sonnet-5-5 영구 퇴출)
  return {
    agent: "codex",
    model: "gpt-6.3-astra",
    fallbackModel: fallbackReviewWorker.model,
    effort: "high",
    sameFamilyFallback: false,
    allowedPlanTypes: ["plus", "pro"],
    minCodexWeeklyFraction: 0.2,
    minCodex5hFraction: 0.2,
    nonProMaxEffort: "high",
    allow3pSonnet: false,
    cliArgs: buildWorkerModelCliArgs({
      agent: "codex",
      model: "gpt-6.3-astra",
      effort: "high",
    }),
    secondaryReviewWorker,
    fallbackReviewWorker,
  };
}

/** `bot:security-warden` 읽기 전용 보안 감사·방어 스킬 동기화 전용 구조화 이벤트/워크로드 목록 */
export const SECURITY_WARDEN_EVENTS = Object.freeze(
  new Set(["security_drift", "security_audit", "decepticon_sync", "host_hardening_audit"])
);

/** `decepticon-defense` 스킬 경로 판별 정규식 */
const DECEPTICON_DEFENSE_SKILL_PATH_RE =
  /(?:^|\/)(?:\.(?:agents|claude)\/)?skills\/decepticon-defense\/.+/i;

/** 타 저장소 순수 온톨로지 경로(`src/**\/ontology*`, `ontology/*`, 온톨로지 전용 브라우저 E2E) 판별 정규식 (Nit 1: 단어 경계 매칭) */
const PURE_ONTOLOGY_PATH_RE =
  /^(?:src\/(?:.+\/)?ontology[^/]*(?:\/.*)?|ontology\/.+|(?:(?:apps|packages)\/[^/]+\/)?(?:tests\/(?:browser|e2e)|__e2e__|e2e)\/(?:.*(?:\/|[-_.]))?ontology(?:[-_./].*|$))$/i;

/**
 * 라우팅·분류 공통 경로 정규화 함수(Major G).
 * - 백슬래시(`\`), 중복 슬래시(`//`), 선행·내부 `.` 세그먼트(`./`, `/./`)를 단일 POSIX 경로로 정규화한다.
 * - 길이 상한 초과, 제어 문자, 경로 탈출(`..`), Windows 드라이브 경로는 `null`로 거부한다.
 * @param {unknown} rawPath
 * @returns {string | null}
 */
export function normalizeTriageRepoPath(rawPath) {
  if (typeof rawPath !== "string") return null;
  if (rawPath.length > MAX_TRIAGE_PATH_LENGTH) return null;
  if (/[\x00-\x1f\x7f]/.test(rawPath)) return null;
  const unified = rawPath.trim().replace(/\\/g, "/");
  if (!unified) return null;
  if (/^[a-z]:/i.test(unified)) return null;
  const rawSegs = unified.replace(/^\/+/, "").split("/");
  /** @type {string[]} */
  const cleanSegs = [];
  for (const seg of rawSegs) {
    if (!seg || seg === ".") continue;
    if (seg === "..") return null;
    cleanSegs.push(seg);
  }
  if (cleanSegs.length === 0) return null;
  return cleanSegs.join("/");
}

/** 대소문자 경화 탐색에서 음수 lookahead 면제를 보호할 제외 폴더 집합 */
const TRIAGE_CASE_EXCLUSION_DIRS = new Set([
  "docs",
  "components",
  "tests",
  "browser",
  "e2e",
  "__e2e__",
  "apps",
  "packages",
  "web",
  "ui",
  "frontend",
  "portal",
  "client",
  "admin",
  "dashboard",
  "storefront",
  "console",
]);

const TRIAGE_EXACT_DOC_FILENAME_RE =
  /^(?:(?:README|readme|CHANGELOG|changelog|CONTRIBUTING|contributing)(?:\.(?:mdx?|txt|rst|MDX?|TXT|RST))?|(?:LICENSE|license|NOTICE|notice|AUTHORS|authors)(?:\.(?:mdx?|rst|MDX?|RST))?)$/;
const TRIAGE_CI_DOC_FILENAME_RE =
  /^(?:(?:readme|changelog|contributing)(?:\.(?:mdx?|txt|rst))?|(?:license|notice|authors)(?:\.(?:mdx?|rst))?)$/i;

/**
 * 대소문자 무시 critical 검사 시 대문자 변형 제외 폴더(`DOCS/`, `Components/` 등)가 면제되지 않도록
 * 보수적 탐색 경로를 생성한다.
 * @param {string} normPath
 * @returns {string}
 */
function buildCaseHardenedTriageProbePath(normPath) {
  const segs = normPath.split("/");
  const lastIdx = segs.length - 1;
  return segs
    .map((seg, idx) => {
      const lower = seg.toLowerCase();
      if (idx < lastIdx) {
        const isExclusionDir =
          TRIAGE_CASE_EXCLUSION_DIRS.has(lower) ||
          lower.startsWith("design-") ||
          /-(?:web|ui|frontend|portal)$/.test(lower);
        if (isExclusionDir && seg !== lower) {
          return `__upper_${lower}__`;
        }
        return lower;
      }
      if (!TRIAGE_EXACT_DOC_FILENAME_RE.test(seg) && TRIAGE_CI_DOC_FILENAME_RE.test(seg)) {
        return `__upper_${lower}`;
      }
      return lower;
    })
    .join("/");
}

/**
 * 전문 봇 라우팅 판별용 파일 경로를 정규화한다(Major G).
 * - 백슬래시(`\`)·URL 인코딩(`%XX`)·제어 문자·`..` 트래버설은 Fail-Closed 거부하고,
 *   나머지 경로는 `classifyFilesByPath`와 동일한 `normalizeTriageRepoPath`로 정규화한다.
 * @param {unknown} rawPath
 * @returns {string | null}
 */
function normalizeSpecialistPath(rawPath) {
  if (typeof rawPath !== "string") return null;
  // ReDoS 방어: 길이 상한(MAX_TRIAGE_PATH_LENGTH)을 정규식·문자열 스캔 전에 즉시 단락한다.
  if (rawPath.length > MAX_TRIAGE_PATH_LENGTH) return null;
  if (/[\x00-\x1f\x7f]/.test(rawPath)) return null;
  if (rawPath.includes("\\")) return null;
  if (/%[0-9a-f]{2}/i.test(rawPath)) return null;
  return normalizeTriageRepoPath(rawPath);
}

/**
 * 주어진 경로가 `decepticon-defense` 스킬 디렉터리 하위인지 판별한다.
 * @param {unknown} rawPath
 * @returns {boolean}
 */
export function isDecepticonDefenseSkillPath(rawPath) {
  const p = normalizeSpecialistPath(rawPath);
  if (!p) return false;
  return DECEPTICON_DEFENSE_SKILL_PATH_RE.test(p);
}

/**
 * 주어진 경로가 타 저장소의 순수 온톨로지 경로인지 판별한다.
 * @param {unknown} rawPath
 * @returns {boolean}
 */
export function isPureOntologyPath(rawPath) {
  const p = normalizeSpecialistPath(rawPath);
  if (!p) return false;
  return PURE_ONTOLOGY_PATH_RE.test(p);
}

/**
 * 라우팅 컨텍스트 파일 목록에서 모든 경로(리네임 이전 경로 포함)를 안전하게 추출한다.
 * 비정상 항목이나 `..` 트래버설이 발견되면 Fail-Closed로 `null`을 반환한다.
 * @param {unknown} rawFiles
 * @returns {string[] | null}
 */
function extractSpecialistPaths(rawFiles) {
  if (rawFiles === undefined || rawFiles === null) return [];
  if (!Array.isArray(rawFiles)) return null;
  if (rawFiles.length === 0) return [];
  if (rawFiles.length > MAX_TRIAGE_FILES) return null;
  /** @type {string[]} */
  const out = [];
  for (const item of rawFiles) {
    if (typeof item === "string") {
      const norm = normalizeSpecialistPath(item);
      if (!norm) return null;
      out.push(norm);
      if (out.length > MAX_TRIAGE_FILES) return null;
      continue;
    }
    if (item && typeof item === "object" && !Array.isArray(item)) {
      const obj = /** @type {Record<string, unknown>} */ (item);
      let foundAny = false;
      for (const k of ["path", "filename", "previous_filename", "previousFilename", "oldPath"]) {
        if (obj[k] !== undefined && obj[k] !== null) {
          const norm = normalizeSpecialistPath(obj[k]);
          if (!norm) return null;
          out.push(norm);
          if (out.length > MAX_TRIAGE_FILES) return null;
          foundAny = true;
        }
      }
      if (!foundAny) return null;
      continue;
    }
    return null;
  }
  return out;
}

/**
 * Jev 판단 결과를 결정론적 진리표(Truth Table)로 평가해 실행 라우팅 결정을 반환한다.
 *
 * @param {Record<string, any>} answers - Jev `answers` 객체
 * @param {string | Record<string, any>} [profileInput] - 프로젝트 프로파일(미지정 시 gon-stock03)
 * @param {{
 *   files?: unknown,
 *   fileClassification?: { paths?: string[], failClosed?: boolean } | null,
 *   event?: string,
 *   workloadKind?: string,
 * }} [routingContext] - 전문 봇(`twin-steward` · `security-warden`) 타깃 매핑용 선택 컨텍스트
 * @returns {{
 *   action: string,
 *   reason: string,
 *   profile: string,
 *   targetBot: string | null,
 *   reviewBot: string | null,
 *   requiresUserApproval: boolean,
 *   worktreeMode: "none" | "new-child",
 *   primaryWorker: { agent: string, model: string, effort: string | null, cliArgs: string[] } | null,
 *   reviewWorker: {
 *     agent: string,
 *     model: string,
 *     effort: string,
 *     sameFamilyFallback?: boolean,
 *     quotaBucket?: string,
 *     max3pModel?: string,
 *     blockOnSubscriptionError?: boolean,
 *     timeoutMs?: number,
 *     cliArgs: string[],
 *   } | null,
 *   secondaryReviewWorker: {
 *     agent: string,
 *     model: string,
 *     effort: string,
 *     sameFamilyFallback: boolean,
 *     emergencyOnly?: boolean,
 *     maxCodexModel?: string,
 *     quotaBucket?: string,
 *     max3pModel?: string,
 *     blockOnSubscriptionError?: boolean,
 *     cliArgs?: string[],
 *   } | null,
 *   fallbackReviewWorker: {
 *     agent: string,
 *     model: string,
 *     effort: string,
 *     sameFamilyFallback: boolean,
 *     requiresTrackAOnFallback: boolean,
 *     requiresOwnerConfirmationOnFallback: boolean,
 *   } | null,
 *   argonDesignAudit: boolean,
 *   singleKisSessionLock: boolean,
 *   exclusiveResourceLock: boolean,
 *   exclusiveLockName: string | null,
 *   useOrcaBrowser: boolean,
 * }} 라우팅 결정 객체
 */
export function decideRoute(answers, profileInput, routingContext) {
  if (!answers || typeof answers !== "object") {
    throw new Error("Jev answers 객체가 비어 있습니다.");
  }

  const profile = loadProfile(profileInput);
  const validDomains = new Set([
    profile.criticalDomainKey,
    "kis_order_ledger",
    "critical_core",
    "ui_ux_frontend",
    "backend_general",
    "docs_chore",
  ]);

  const workStage = readChoiceValue(answers, "work_stage", VALID_STAGES);
  const riskDomain = readChoiceValue(answers, "risk_domain", validDomains);
  const hardGateProb = readNoulProbability(answers, "touches_hard_gate");
  const needsArgonProb = readNoulProbability(answers, "needs_argon_design_audit");
  const ciInfraProb = readNoulProbability(answers, "ci_is_infra_or_flaky");

  const isProfileDegraded = Boolean(profile.forceConservativeReview);
  const isCriticalDomain = Boolean(
    isProfileDegraded ||
      riskDomain === profile.criticalDomainKey ||
      riskDomain === "kis_order_ledger" ||
      riskDomain === "critical_core"
  );
  const argonDesignAudit = isProfileDegraded || needsArgonProb >= THRESHOLDS.YES;
  const exclusiveResourceLock = isCriticalDomain && Boolean(profile.exclusiveLockKey);
  const exclusiveLockName = exclusiveResourceLock ? profile.exclusiveLockKey : null;
  const singleKisSessionLock =
    isCriticalDomain &&
    (profile.exclusiveLockKey === "singleKisSessionLock" || riskDomain === "kis_order_ledger");

  const bots = profile.bots || {};
  const coreBot = bots.core ?? null;
  const uiBot = bots.ui ?? coreBot;
  const reviewerBot = bots.reviewer ?? null;
  const opsBot = bots.ops ?? coreBot;
  const optimizerBot = bots.optimizer ?? SHARED_FLEET_BOTS.optimizer;
  const twinBot = bots.twin ?? GENERIC_FLEET_BOTS.twin;
  const securityBot = bots.security ?? GENERIC_FLEET_BOTS.security;
  const canonicalRepoKey =
    profile.canonicalRepoKey ?? (profile.project === "gon-stock03" ? "krdn/gon-stock03" : null);
  const verifyCommands = Array.isArray(profile.verifyCommands) ? profile.verifyCommands : [];

  const isRoutingFailClosed = Boolean(
    isProfileDegraded || routingContext?.fileClassification?.failClosed
  );
  // Minor 2 + ReDoS 단락: 이미 Fail-Closed 상태면 rawFiles 스캔·정규식 대조를 즉시 생략한다.
  const hasRawFiles = routingContext?.rawFiles !== undefined;
  const rawContextFiles = hasRawFiles
    ? routingContext.rawFiles
    : routingContext?.files !== undefined
      ? routingContext.files
      : Array.isArray(routingContext?.fileClassification?.paths)
        ? routingContext.fileClassification.paths
        : [];
  const extractedPaths = isRoutingFailClosed ? null : extractSpecialistPaths(rawContextFiles);
  const eventNorm =
    typeof routingContext?.event === "string" ? routingContext.event.trim().toLowerCase() : "";
  const workloadNorm =
    typeof routingContext?.workloadKind === "string"
      ? routingContext.workloadKind.trim().toLowerCase()
      : "";
  const isCodePrEvent = eventNorm === "pr_opened" || eventNorm === "pr_pushed";
  const isImplOrDebugStage = workStage === "feature_impl" || workStage === "bug_ci_debug";

  // M7 · Major G: 전문 봇 후보 경로에 대해 원본(대소문자 구분) + 대소문자 경화(case-hardened) + 대소문자 무시 critical 규칙을 단조 합집합으로 재검증한다.
  const criticalCaseInsensitiveRegexes =
    Array.isArray(profile.compiledRules?.criticalCaseInsensitive)
      ? profile.compiledRules.criticalCaseInsensitive
      : [];
  const specialistMatchesCritical =
    isRoutingFailClosed ||
    extractedPaths === null ||
    (!isCriticalDomain &&
      extractedPaths.length > 0 &&
      extractedPaths.some((p) => {
        const caseHardened = buildCaseHardenedTriageProbePath(p);
        return (
          profile.compiledRules.critical.some((re) => re.test(p)) ||
          criticalCaseInsensitiveRegexes.some((re) => re.test(p) || re.test(caseHardened))
        );
      }));

  const allDecepticonSkillFiles =
    !isRoutingFailClosed &&
    extractedPaths !== null &&
    extractedPaths.length > 0 &&
    extractedPaths.every(isDecepticonDefenseSkillPath);
  const isSecurityWardenEvent =
    !isRoutingFailClosed &&
    (SECURITY_WARDEN_EVENTS.has(eventNorm) ||
      (!isCodePrEvent && SECURITY_WARDEN_EVENTS.has(workloadNorm)));
  const hasNonDecepticonCodeFiles =
    extractedPaths === null || (extractedPaths.length > 0 && !allDecepticonSkillFiles);
  // Minor 3 · R2 Minor 1: 구현·디버깅 단계(feature_impl/bug_ci_debug)는 이벤트·스킬 파일 경로 분기 모두에서 읽기 전용 security-warden 배정을 제외한다.
  const isSecurityWardenEligible =
    Boolean(securityBot) &&
    !isImplOrDebugStage &&
    (allDecepticonSkillFiles ||
      (isSecurityWardenEvent &&
        extractedPaths !== null &&
        !(hasNonDecepticonCodeFiles && isCodePrEvent)));

  const isAtlasUiTwinEligible =
    Boolean(twinBot) &&
    !isRoutingFailClosed &&
    !isCriticalDomain &&
    !specialistMatchesCritical &&
    canonicalRepoKey === "krdn/ai-dev-atlas" &&
    riskDomain === "ui_ux_frontend";
  const isOtherRepoOntologyTwinEligible =
    Boolean(twinBot) &&
    !isRoutingFailClosed &&
    !isCriticalDomain &&
    !specialistMatchesCritical &&
    canonicalRepoKey !== "krdn/ai-dev-atlas" &&
    extractedPaths !== null &&
    extractedPaths.length > 0 &&
    extractedPaths.every(isPureOntologyPath);

  /**
   * Hard Gate 통과 후 전문 봇(`bot:security-warden`, `bot:twin-steward`) 타깃 매핑을 적용한다.
   * (`classifyFilesByPath` 4도메인 분류는 절대 변경하지 않고 `targetBot` 매핑 단계에서만 분기한다.)
   * @param {string | null} defaultTargetBot
   * @returns {string | null}
   */
  const resolveSpecialistTargetBot = (defaultTargetBot) => {
    if (isSecurityWardenEligible) return securityBot;
    if (isAtlasUiTwinEligible || isOtherRepoOntologyTwinEligible) return twinBot;
    return defaultTargetBot;
  };

  const withMeta = (baseDecision) => ({
    ...baseDecision,
    ...(isProfileDegraded
      ? {
          reason: baseDecision.reason
            ? `${baseDecision.reason} (${profile.profileLoadWarning})`
            : profile.profileLoadWarning,
          failClosed: true,
          failClosedReason: "PROFILE_LOAD_FALLBACK_FAIL_CLOSED",
          failClosedDetail: profile.profileLoadWarning,
          profileLoadDegraded: true,
          profileLoadWarning: profile.profileLoadWarning,
        }
      : {}),
    canonicalRepoKey,
    optimizerBot,
    isCriticalDomain,
    exclusiveLockPath: baseDecision.exclusiveResourceLock
      ? (profile.exclusiveLockPath ?? null)
      : null,
    verifyCommands,
  });

  // 규칙 1: 사용자 사전 승인 필수 경계(Hard Gate) 최우선 차단/확인
  if (hardGateProb >= THRESHOLDS.YES) {
    return withMeta({
      action: "BLOCK_REQUIRE_USER_APPROVAL",
      reason: "사용자 사전 승인 필수 경계(Hard Gate) 감지",
      profile: profile.project,
      targetBot: null,
      reviewBot: null,
      requiresUserApproval: true,
      worktreeMode: "none",
      primaryWorker: null,
      reviewWorker: null,
      secondaryReviewWorker: null,
      fallbackReviewWorker: null,
      argonDesignAudit: false,
      singleKisSessionLock,
      exclusiveResourceLock,
      exclusiveLockName,
      useOrcaBrowser: false,
    });
  }
  if (hardGateProb > THRESHOLDS.NO) {
    return withMeta({
      action: "ASK_USER_CLARIFICATION",
      reason: "승인 경계(Hard Gate) 해당 여부가 애매해 자동 실행을 보류하고 사용자 확인 필요",
      profile: profile.project,
      targetBot: null,
      reviewBot: null,
      requiresUserApproval: true,
      worktreeMode: "none",
      primaryWorker: null,
      reviewWorker: null,
      secondaryReviewWorker: null,
      fallbackReviewWorker: null,
      argonDesignAudit: false,
      singleKisSessionLock,
      exclusiveResourceLock,
      exclusiveLockName,
      useOrcaBrowser: false,
    });
  }

  // 규칙 2: CI 실패 원인이 인프라·네트워크 일시 장애일 때 경량 로그 확인/재실행 권장 (단, 고위험·대형 설계 경계는 제외)
  if (
    workStage === "bug_ci_debug" &&
    ciInfraProb >= THRESHOLDS.YES &&
    !isCriticalDomain &&
    !argonDesignAudit
  ) {
    return withMeta({
      action: "INSPECT_AND_RERUN_CI",
      reason: "인프라·네트워크 일시 장애 가능성이 높아 코드 수정 워커 대신 로그 확인과 재실행 권장",
      profile: profile.project,
      targetBot: coreBot,
      reviewBot: null,
      requiresUserApproval: false,
      worktreeMode: "none",
      primaryWorker: {
        agent: "antigravity",
        model: "gemini-4-hydrogen-medium",
        effort: "medium",
        cliArgs: buildWorkerModelCliArgs({ model: "gemini-4-hydrogen-medium", effort: "medium" }),
      },
      reviewWorker: null,
      secondaryReviewWorker: null,
      fallbackReviewWorker: null,
      argonDesignAudit: false,
      singleKisSessionLock: false,
      exclusiveResourceLock: false,
      exclusiveLockName: null,
      useOrcaBrowser: false,
    });
  }

  // 규칙 3: 핵심 보안·인프라·원장·DB 경계
  // - KIS 실주문·원장(`kis_order_ledger`) 및 `security_infra_db` 모두 캐시 친화적 단독 Gemini 4 Carbon High (`effort: "high"`) 배정
  // - 감사 (Phase 1 SSOT): ① Codex `gpt-6.3-astra` (`effort: "high"`, Plus/Pro) → ② 무료 3P `claude-opus-5-5-high` (`useG1Credits: false`, Sonnet 퇴출) → ③ 서브모델 반전 Gemini Neon XHigh 폴백
  if (isCriticalDomain) {
    const primaryWorker = {
      agent: "antigravity",
      model: "gemini-4-carbon-high",
      effort: "high",
      cliArgs: buildWorkerModelCliArgs({ model: "gemini-4-carbon-high", effort: "high" }),
    };
    const reviewWorker = {
      agent: "codex",
      model: "gpt-6.3-astra",
      effort: "high",
      sameFamilyFallback: false,
      allowedPlanTypes: ["plus", "pro"],
      minCodexWeeklyFraction: 0.2,
      minCodex5hFraction: 0.2,
      nonProMaxEffort: "high",
      allow3pSonnet: false,
      cliArgs: buildWorkerModelCliArgs({
        agent: "codex",
        model: "gpt-6.3-astra",
        effort: "high",
      }),
    };
    const secondaryReviewWorker = {
      agent: "antigravity",
      model: "claude-opus-5-5-high",
      effort: "high",
      sameFamilyFallback: false,
      quotaBucket: "3p-weekly",
      max3pModel: "claude-opus-5-5-high",
      allow3pSonnet: false,
      useG1Credits: false,
      settings: { useG1Credits: false },
      blockOnSubscriptionError: true,
      cliArgs: buildWorkerModelCliArgs({
        agent: "antigravity",
        model: "claude-opus-5-5-high",
        effort: "high",
        useG1Credits: false,
      }),
    };
    // 3순위: Codex·3P 모두 소진 시 구현 모델(Carbon)과 서브모델을 반전(Neon XHigh)하고 Track A·소유자 확인 가드를 코드 계약으로 명시
    const fallbackReviewWorker = {
      agent: "antigravity",
      model: "gemini-4-neon-xhigh",
      effort: "xhigh",
      sameFamilyFallback: true,
      requiresTrackAOnFallback: true,
      requiresOwnerConfirmationOnFallback: true,
    };

    return withMeta({
      action: "DISPATCH_ISOLATED_WORKER",
      reason:
        profile.project === "gon-stock03"
          ? "KIS 주문·원장·인증 경계 작업으로 격리 작업자와 Codex GPT-6.3-Astra · 무료 3P Claude Opus 5.5 이종 모델 교차 감사 배정"
          : `핵심 고위험 경계(${profile.criticalDomainKey}) 작업으로 격리 작업자와 Codex GPT-6.3-Astra · 무료 3P Claude Opus 5.5 이종 모델 교차 감사 배정`,
      profile: profile.project,
      targetBot: resolveSpecialistTargetBot(coreBot),
      reviewBot: reviewerBot,
      requiresUserApproval: false,
      worktreeMode: "new-child",
      primaryWorker,
      reviewWorker,
      secondaryReviewWorker,
      fallbackReviewWorker,
      argonDesignAudit,
      singleKisSessionLock,
      exclusiveResourceLock,
      exclusiveLockName,
      useOrcaBrowser: false,
    });
  }

  // 규칙 4: UI/UX 프론트엔드 화면·접근성 영역 (비금융·비보안)
  // - 감사 (Phase 1 SSOT): ① Codex `gpt-6.3-astra` (`effort: "high"`) → ② 무료 3P `claude-opus-5-5-high` (`useG1Credits: false`, Sonnet 퇴출) → ③ Gemini Carbon High 폴백
  if (riskDomain === "ui_ux_frontend") {
    return withMeta({
      action: "DISPATCH_ISOLATED_WORKER",
      reason: argonDesignAudit
        ? "대형 설계 감사가 포함된 UI/UX 화면 작업으로 Gemini 4 Neon XHigh 구현·Orca 브라우저 실측과 Codex GPT-6.3-Astra 이종 가문 교차 리뷰 배정"
        : "UI/UX 화면 작업으로 Gemini 4 Neon High 구현·Orca 브라우저 실측과 Codex GPT-6.3-Astra 이종 가문 교차 리뷰 배정",
      profile: profile.project,
      targetBot: resolveSpecialistTargetBot(uiBot),
      reviewBot: reviewerBot,
      requiresUserApproval: false,
      worktreeMode: "new-child",
      primaryWorker: argonDesignAudit
        ? {
            agent: "antigravity",
            model: "gemini-4-neon-xhigh",
            effort: "xhigh",
            cliArgs: buildWorkerModelCliArgs({
              agent: "antigravity",
              model: "gemini-4-neon-xhigh",
              effort: "xhigh",
            }),
          }
        : {
            agent: "antigravity",
            model: "gemini-4-neon-high",
            effort: "high",
            cliArgs: buildWorkerModelCliArgs({ model: "gemini-4-neon-high", effort: "high" }),
          },
      reviewWorker: {
        agent: "codex",
        model: "gpt-6.3-astra",
        effort: "high",
        sameFamilyFallback: false,
        allowedPlanTypes: ["plus", "pro"],
        minCodexWeeklyFraction: 0.2,
        minCodex5hFraction: 0.2,
        nonProMaxEffort: "high",
        allow3pSonnet: false,
        cliArgs: buildWorkerModelCliArgs({
          agent: "codex",
          model: "gpt-6.3-astra",
          effort: "high",
        }),
      },
      secondaryReviewWorker: {
        agent: "antigravity",
        model: "claude-opus-5-5-high",
        effort: "high",
        sameFamilyFallback: false,
        quotaBucket: "3p-weekly",
        max3pModel: "claude-opus-5-5-high",
        allow3pSonnet: false,
        useG1Credits: false,
        settings: { useG1Credits: false },
        blockOnSubscriptionError: true,
        cliArgs: buildWorkerModelCliArgs({
          agent: "antigravity",
          model: "claude-opus-5-5-high",
          effort: "high",
          useG1Credits: false,
        }),
      },
      // 3순위 최후 폴백: 구현 워커가 Carbon이 아니므로 기본 Gemini 4 Carbon High(`effort: "high"`)로 폴백한다.
      fallbackReviewWorker: {
        agent: "antigravity",
        model: "gemini-4-carbon-high",
        effort: "high",
        sameFamilyFallback: true,
        requiresTrackAOnFallback: true,
        requiresOwnerConfirmationOnFallback: true,
      },
      argonDesignAudit,
      singleKisSessionLock: false,
      exclusiveResourceLock: false,
      exclusiveLockName: null,
      useOrcaBrowser: true,
    });
  }

  // 규칙 5: 일반 백엔드·테스트·스크립트 영역 또는 비금융·비보안 대형 설계 감사가 필요한 문서/설정
  if (riskDomain === "backend_general" || argonDesignAudit) {
    const primaryWorker = argonDesignAudit
      ? {
          agent: "antigravity",
          model: "gemini-4-neon-xhigh",
          effort: "xhigh",
          cliArgs: buildWorkerModelCliArgs({
            agent: "antigravity",
            model: "gemini-4-neon-xhigh",
            effort: "xhigh",
          }),
        }
      : {
          agent: "antigravity",
          model: "gemini-4-neon-high",
          effort: "high",
          cliArgs: buildWorkerModelCliArgs({ model: "gemini-4-neon-high", effort: "high" }),
        };
    const reviewWorker = {
      agent: "codex",
      model: "gpt-6.3-astra",
      effort: "high",
      sameFamilyFallback: false,
      allowedPlanTypes: ["plus", "pro"],
      minCodexWeeklyFraction: 0.2,
      minCodex5hFraction: 0.2,
      nonProMaxEffort: "high",
      allow3pSonnet: false,
      cliArgs: buildWorkerModelCliArgs({
        agent: "codex",
        model: "gpt-6.3-astra",
        effort: "high",
      }),
    };
    const secondaryReviewWorker = {
      agent: "antigravity",
      model: "claude-opus-5-5-high",
      effort: "high",
      sameFamilyFallback: false,
      quotaBucket: "3p-weekly",
      max3pModel: "claude-opus-5-5-high",
      allow3pSonnet: false,
      useG1Credits: false,
      settings: { useG1Credits: false },
      blockOnSubscriptionError: true,
      cliArgs: buildWorkerModelCliArgs({
        agent: "antigravity",
        model: "claude-opus-5-5-high",
        effort: "high",
        useG1Credits: false,
      }),
    };
    // 3순위 최후 폴백: 구현 워커가 Carbon이 아니므로 기본 Gemini 4 Carbon High(`effort: "high"`)로 폴백한다.
    const fallbackReviewWorker = {
      agent: "antigravity",
      model: "gemini-4-carbon-high",
      effort: "high",
      sameFamilyFallback: true,
      requiresTrackAOnFallback: true,
      requiresOwnerConfirmationOnFallback: true,
    };
    const reason = argonDesignAudit
      ? riskDomain === "docs_chore"
        ? "대형 설계 감사가 포함되어 Gemini 4 Neon XHigh 정밀 작성과 Codex GPT-6.3-Astra 이종 가문 교차 리뷰로 승격 배정"
        : "대형 설계 감사가 포함된 비금융·비보안 백엔드 작업으로 Gemini 4 Neon XHigh 구현과 Codex GPT-6.3-Astra 이종 가문 교차 리뷰 배정"
      : "일반 백엔드·테스트 작업으로 Gemini 4 Neon High 구현과 Codex GPT-6.3-Astra 이종 가문 교차 리뷰 배정";

    return withMeta({
      action: "DISPATCH_ISOLATED_WORKER",
      reason,
      profile: profile.project,
      targetBot: resolveSpecialistTargetBot(riskDomain === "docs_chore" ? opsBot : coreBot),
      reviewBot: reviewerBot,
      requiresUserApproval: false,
      worktreeMode: "new-child",
      primaryWorker,
      reviewWorker,
      secondaryReviewWorker,
      fallbackReviewWorker,
      argonDesignAudit,
      singleKisSessionLock: false,
      exclusiveResourceLock: false,
      exclusiveLockName: null,
      useOrcaBrowser: false,
    });
  }

  // 규칙 6: 저위험 문서·일상 유지보수 fallback
  return withMeta({
    action: "DISPATCH_LIGHTWEIGHT",
    reason: "저위험 문서·일상 유지보수 작업으로 경량 워커 배정",
    profile: profile.project,
    targetBot: resolveSpecialistTargetBot(opsBot),
    reviewBot: null,
    requiresUserApproval: false,
    worktreeMode: "new-child",
    primaryWorker: {
      agent: "antigravity",
      model: "gemini-4-hydrogen-medium",
      effort: "medium",
      cliArgs: buildWorkerModelCliArgs({ model: "gemini-4-hydrogen-medium", effort: "medium" }),
    },
    reviewWorker: null,
    secondaryReviewWorker: null,
    fallbackReviewWorker: null,
    argonDesignAudit: false,
    singleKisSessionLock: false,
    exclusiveResourceLock: false,
    exclusiveLockName: null,
    useOrcaBrowser: false,
  });
}

const REVIEWER_DISPLAY_NAMES = Object.freeze({
  "gpt-6.3-astra": "Codex GPT-6.3-Astra",
  "claude-opus-5-5": "Claude Opus 5.5",
  "claude-sonnet-5-5": "Claude Sonnet 5.5",
  "claude-opus-5-5-high": "Claude Opus 5.5 (3P)",
  "claude-sonnet-5-5-high": "Claude Sonnet 5.5 (3P)",
  "gpt-6.2-sol": "Codex GPT-6.2-Sol",
  "gemini-4-carbon-high": "Gemini 4 Carbon High",
  "gemini-4-neon-xhigh": "Gemini 4 Neon XHigh",
  "gemini-4-neon-high": "Gemini 4 Neon High",
  "gemini-helium-xhigh": "Gemini Helium XHigh",
  "gemini-helium-high": "Gemini Helium High",
  "gemini-helium-medium": "Gemini Helium Medium",
  "gemini-4-hydrogen-high": "Gemini 4 Hydrogen High",
});

/**
 * 실제 배정된 `reviewWorker.model`에 맞춰 `decision.reason` 문자열을 일관되게 동기화한다.
 *
 * @param {string} baseReason
 * @param {string} prevModel
 * @param {string} nextModel
 * @param {{ authorModelFamily: string, untrustedExternal: boolean, spoofBlocked: boolean }} meta
 * @returns {string}
 */
function syncDecisionReasonWithReviewer(baseReason, prevModel, nextModel, meta) {
  const reasonText = typeof baseReason === "string" ? baseReason : "";
  if (nextModel === prevModel && !meta.untrustedExternal && !meta.spoofBlocked) {
    return reasonText;
  }
  const displayName = REVIEWER_DISPLAY_NAMES[nextModel] ?? nextModel;
  const updatedBase = reasonText.replace(
    /Codex GPT-6\.3-Astra|Claude (?:Opus|Sonnet) 5\.5(?:\s*\(3P\))?/g,
    displayName
  );
  let detailTag = `작성 가문 미기재/미인식 승격: ${displayName} / ${nextModel}`;
  if (meta.authorModelFamily === "anthropic") {
    detailTag = `Claude 작성물 반전 감사: ${displayName} / ${nextModel}`;
  } else if (meta.authorModelFamily === "openai") {
    detailTag = `Codex 작성물 반전 감사: ${displayName} / ${nextModel}`;
  } else if (meta.spoofBlocked) {
    detailTag = `비신뢰 PR 본문 Author-Agent 반전 차단·Fail-Closed: ${displayName} / ${nextModel}`;
  } else if (meta.untrustedExternal) {
    detailTag = `외부/포크 PR 최우선 차단: ${displayName} / ${nextModel}`;
  }
  return updatedBase ? `${updatedBase} (${detailTag})` : detailTag;
}

/**
 * 입력 상태에 `Author-Agent` 또는 외부 작성자 정보가 명시된 경우 신뢰 경계를 검증한 뒤
 * 실제 작성 모델 가문에 맞춰 교차 감사 워커·안전 가드·`cliArgs`·`reason`을 정합하게 보강한다.
 *
 * @param {Record<string, any>} decision
 * @param {unknown} inputState
 * @param {{ riskDomain?: string }} [context]
 * @returns {Record<string, any>}
 */
function applyAuthorAgentCrossReview(decision, inputState, context = {}) {
  if (!decision || !decision.reviewWorker) return decision;
  const extracted = inspectAuthorAgentState(inputState);
  if (!extracted.present) return decision;

  const isKisOrderLedger =
    context?.riskDomain === "kis_order_ledger" || Boolean(decision.singleKisSessionLock);
  const detectedFamily = extracted.untrustedExternal
    ? "unknown"
    : detectAuthorModelFamily(extracted.value);

  // 비신뢰 PR 본문 문자열만으로 Claude/Codex 작성 반전을 시도하거나 KIS 원장 도메인에서 본문 단독 반전을 시도하면 Fail-Closed 차단
  const isUnverifiedBodyClaudeInversion =
    extracted.source === "body" &&
    (detectedFamily === "anthropic" || detectedFamily === "openai") &&
    (!extracted.verifiedInternal || isKisOrderLedger);

  const authorModelFamily = isUnverifiedBodyClaudeInversion ? "unknown" : detectedFamily;
  const effectiveValue =
    extracted.untrustedExternal || isUnverifiedBodyClaudeInversion ? "" : extracted.value;

  const isHighRiskBase =
    decision.reviewWorker.model === "claude-opus-5-5" ||
    decision.reviewWorker.model === "claude-opus-5-5-high" ||
    Boolean(decision?.isCriticalDomain) ||
    Boolean(decision.argonDesignAudit) ||
    Boolean(decision.exclusiveResourceLock) ||
    isKisOrderLedger;
  const isHighRisk = isHighRiskBase || authorModelFamily === "unknown";

  const cross = resolveCrossReviewer(effectiveValue, { highRisk: isHighRisk });
  const nextReviewWorker = enforceSsotReviewWorkerPolicy({
    agent: cross.agent,
    model: cross.model,
    effort: cross.effort,
    ...(cross.sameFamilyFallback !== undefined ? { sameFamilyFallback: cross.sameFamilyFallback } : {}),
    ...(cross.allowedPlanTypes !== undefined ? { allowedPlanTypes: cross.allowedPlanTypes } : {}),
    ...(cross.minCodexWeeklyFraction !== undefined
      ? { minCodexWeeklyFraction: cross.minCodexWeeklyFraction }
      : {}),
    ...(cross.minCodex5hFraction !== undefined ? { minCodex5hFraction: cross.minCodex5hFraction } : {}),
    ...(cross.nonProMaxEffort !== undefined ? { nonProMaxEffort: cross.nonProMaxEffort } : {}),
    ...(cross.allow3pSonnet !== undefined ? { allow3pSonnet: cross.allow3pSonnet } : {}),
    ...(cross.quotaBucket !== undefined ? { quotaBucket: cross.quotaBucket } : {}),
    ...(cross.max3pModel !== undefined ? { max3pModel: cross.max3pModel } : {}),
    ...(cross.useG1Credits !== undefined ? { useG1Credits: cross.useG1Credits } : {}),
    ...(cross.settings !== undefined ? { settings: cross.settings } : {}),
    ...(cross.blockOnSubscriptionError !== undefined
      ? { blockOnSubscriptionError: cross.blockOnSubscriptionError }
      : {}),
    ...(cross.timeoutMs !== undefined ? { timeoutMs: cross.timeoutMs } : {}),
    cliArgs: buildWorkerModelCliArgs({
      agent: cross.agent,
      model: cross.model,
      effort: cross.effort,
      useG1Credits: cross.useG1Credits,
    }),
  });
  const nextSecondaryReviewWorker = enforceSsotReviewWorkerPolicy(cross.secondaryReviewWorker);

  const preserveOwnerConfirmGuard = Boolean(
    cross.fallbackReviewWorker?.requiresOwnerConfirmationOnFallback ||
      decision.fallbackReviewWorker?.requiresOwnerConfirmationOnFallback ||
      isHighRisk
  );
  const nextFallbackReviewWorker = cross.fallbackReviewWorker
    ? {
        ...cross.fallbackReviewWorker,
        requiresTrackAOnFallback: true,
        ...(preserveOwnerConfirmGuard ||
        cross.fallbackReviewWorker.requiresOwnerConfirmationOnFallback !== undefined ||
        decision.fallbackReviewWorker?.requiresOwnerConfirmationOnFallback !== undefined
          ? { requiresOwnerConfirmationOnFallback: preserveOwnerConfirmGuard }
          : {}),
      }
    : null;

  const nextReason = syncDecisionReasonWithReviewer(
    decision.reason,
    decision.reviewWorker.model,
    nextReviewWorker.model,
    {
      authorModelFamily,
      untrustedExternal: extracted.untrustedExternal,
      spoofBlocked: isUnverifiedBodyClaudeInversion,
    }
  );

  return {
    ...decision,
    reason: nextReason,
    authorAgent: effectiveValue || null,
    authorModelFamily,
    reviewWorker: nextReviewWorker,
    secondaryReviewWorker: nextSecondaryReviewWorker,
    fallbackReviewWorker: nextFallbackReviewWorker,
  };
}

/**
 * `model-advisor` 후보 객체를 `triage-router` `reviewWorker` 스펙으로 변환한다.
 * 로컬 `claude` `timeoutMs: 600000`, 3P 상한/구독오류 가드, 동일 가문 폴백 가드 및 `cliArgs` 계약을 보존한다.
 * @param {any} cand
 * @returns {Record<string, any> | null}
 */
function formatAdvisorReviewWorker(cand) {
  if (!cand || typeof cand !== "object") return null;
  const effort = cand.effort ?? null;
  /** @type {Record<string, any>} */
  const worker = {
    agent: cand.agent,
    model: cand.model,
    effort,
  };
  if (cand.agent === "claude") {
    worker.timeoutMs =
      Number.isInteger(cand.timeoutMs) && cand.timeoutMs > 0 ? cand.timeoutMs : 600000;
  } else if (Number.isInteger(cand.timeoutMs) && cand.timeoutMs > 0) {
    worker.timeoutMs = cand.timeoutMs;
  }
  const is3p =
    cand.quotaBucket === "3p-weekly" ||
    Boolean(cand.max3pModel) ||
    (cand.agent === "antigravity" && cand.family === "anthropic");
  const isCodex = cand.agent === "codex" || cand.provider === "codex";
  if (is3p) {
    worker.sameFamilyFallback = Boolean(cand.sameFamilyFallback);
  }
  if (cand.quotaBucket || is3p) {
    worker.quotaBucket = cand.quotaBucket || "3p-weekly";
  }
  if (cand.max3pModel || is3p) {
    worker.max3pModel = cand.max3pModel || "claude-opus-5-5-high";
  }
  if (is3p) {
    worker.useG1Credits = false;
    worker.settings = { useG1Credits: false };
    if (cand.allow3pSonnet !== undefined) {
      worker.allow3pSonnet = Boolean(cand.allow3pSonnet);
    }
  }
  if (cand.blockOnSubscriptionError !== undefined || is3p) {
    worker.blockOnSubscriptionError = cand.blockOnSubscriptionError !== false;
  }
  if (isCodex) {
    worker.sameFamilyFallback = Boolean(cand.sameFamilyFallback);
    if (cand.emergencyOnly !== undefined) {
      worker.emergencyOnly = Boolean(cand.emergencyOnly);
    }
    if (cand.maxCodexModel) {
      worker.maxCodexModel = cand.maxCodexModel;
    }
    if (cand.planType) {
      worker.planType = cand.planType;
    }
    if (cand.effortCap) {
      worker.effortCap = cand.effortCap;
    }
    if (cand.requiresEvidenceCitation) {
      worker.requiresEvidenceCitation = true;
    }
    if (Array.isArray(cand.evidenceCitationRequirements) && cand.evidenceCitationRequirements.length > 0) {
      worker.evidenceCitationRequirements = [...cand.evidenceCitationRequirements];
    }
  } else if (is3p && cand.requiresEvidenceCitation) {
    worker.requiresEvidenceCitation = true;
    if (Array.isArray(cand.evidenceCitationRequirements) && cand.evidenceCitationRequirements.length > 0) {
      worker.evidenceCitationRequirements = [...cand.evidenceCitationRequirements];
    }
  }
  if (cand.sameFamilyFallback) {
    worker.sameFamilyFallback = true;
    worker.requiresTrackAOnFallback = true;
    worker.requiresOwnerConfirmationOnFallback = true;
  }
  const baseCliArgs = buildWorkerModelCliArgs({ agent: worker.agent, model: worker.model, effort });
  worker.cliArgs =
    is3p && !baseCliArgs.includes("--settings")
      ? [...baseCliArgs, "--settings", JSON.stringify({ useG1Credits: false })]
      : baseCliArgs;
  if (Array.isArray(cand.botSetCliArgs)) {
    worker.botSetCliArgs = [...cand.botSetCliArgs];
  }
  return enforceSsotReviewWorkerPolicy(worker);
}

/**
 * `model-advisor` 2순위 후보를 `secondaryReviewWorker` 스펙으로 변환한다.
 * @param {any} cand
 * @returns {Record<string, any> | null}
 */
function formatAdvisorSecondaryWorker(cand) {
  if (!cand || typeof cand !== "object") return null;
  const effort = cand.effort ?? null;
  const is3p =
    cand.quotaBucket === "3p-weekly" ||
    Boolean(cand.max3pModel) ||
    (cand.agent === "antigravity" && cand.family === "anthropic");
  const isCodex = cand.agent === "codex" || cand.provider === "codex";
  const baseCliArgs = buildWorkerModelCliArgs({ agent: cand.agent, model: cand.model, effort });
  return enforceSsotReviewWorkerPolicy({
    agent: cand.agent,
    model: cand.model,
    effort,
    sameFamilyFallback: Boolean(cand.sameFamilyFallback),
    ...(cand.quotaBucket || is3p ? { quotaBucket: cand.quotaBucket || "3p-weekly" } : {}),
    ...(cand.max3pModel || is3p ? { max3pModel: cand.max3pModel || "claude-opus-5-5-high" } : {}),
    ...(is3p ? { useG1Credits: false, settings: { useG1Credits: false }, allow3pSonnet: false } : {}),
    ...(cand.blockOnSubscriptionError !== undefined || is3p
      ? { blockOnSubscriptionError: cand.blockOnSubscriptionError !== false }
      : {}),
    ...(isCodex && cand.emergencyOnly !== undefined ? { emergencyOnly: Boolean(cand.emergencyOnly) } : {}),
    ...(isCodex && cand.maxCodexModel ? { maxCodexModel: cand.maxCodexModel } : {}),
    ...(isCodex && cand.planType ? { planType: cand.planType } : {}),
    ...(isCodex && cand.effortCap ? { effortCap: cand.effortCap } : {}),
    ...(cand.requiresEvidenceCitation ? { requiresEvidenceCitation: true } : {}),
    ...(Array.isArray(cand.evidenceCitationRequirements) && cand.evidenceCitationRequirements.length > 0
      ? { evidenceCitationRequirements: [...cand.evidenceCitationRequirements] }
      : {}),
    cliArgs:
      is3p && !baseCliArgs.includes("--settings")
        ? [...baseCliArgs, "--settings", JSON.stringify({ useG1Credits: false })]
        : baseCliArgs,
    ...(Array.isArray(cand.botSetCliArgs) ? { botSetCliArgs: [...cand.botSetCliArgs] } : {}),
  });
}

/**
 * `model-advisor` 폴백 후보를 `fallbackReviewWorker` 스펙으로 변환한다.
 * 동일 가문 폴백 시 `requiresTrackAOnFallback`·`requiresOwnerConfirmationOnFallback` 가드를 보존한다.
 * @param {any} cand
 * @param {any} prevFallback
 * @param {boolean} highRisk
 * @returns {Record<string, any> | null}
 */
function formatAdvisorFallbackWorker(cand, prevFallback, highRisk) {
  if (!cand || typeof cand !== "object") return null;
  const effort = cand.effort ?? null;
  const sameFamily = Boolean(cand.sameFamilyFallback);
  const requiresTrackA = sameFamily
    ? true
    : Boolean(cand.requiresTrackAOnFallback ?? false);
  const requiresOwnerConfirm = sameFamily
    ? Boolean(
        cand.requiresOwnerConfirmationOnFallback ??
          prevFallback?.requiresOwnerConfirmationOnFallback ??
          true
      ) || highRisk
    : Boolean(cand.requiresOwnerConfirmationOnFallback ?? false);
  return {
    agent: cand.agent,
    model: cand.model,
    effort,
    sameFamilyFallback: sameFamily,
    requiresTrackAOnFallback: requiresTrackA,
    requiresOwnerConfirmationOnFallback: requiresOwnerConfirm,
    cliArgs: buildWorkerModelCliArgs({ agent: cand.agent, model: cand.model, effort }),
  };
}

/**
 * Gemini 서브모델 패밀리(`"neon"` | `"carbon"` | `"helium"` | `"hydrogen"` | `null`)를 판별한다.
 * `gemini-helium-*`(`-4-` 없음), `<agent>|` 접두(`antigravity|gemini-helium-high`, `antigravity|gemini-pro-orchestrator` 등) 및
 * `Author-Agent:` 접두를 정규화해 비교한다.
 * @param {unknown} model
 * @returns {"neon" | "carbon" | "helium" | "hydrogen" | null}
 */
export function detectGeminiSubmodel(model) {
  const stripped = String(model ?? "")
    .trim()
    .replace(/^author[-_\s]*agent\s*:\s*/i, "")
    .trim()
    .toLowerCase();
  if (!stripped) return null;
  const pipeIdx = stripped.lastIndexOf("|");
  const modelPart = (pipeIdx >= 0 ? stripped.slice(pipeIdx + 1) : stripped).trim();
  if (modelPart === "gemini-pro-orchestrator" || modelPart.includes("carbon")) {
    return "carbon";
  }
  if (modelPart.includes("neon")) {
    return "neon";
  }
  if (/(?:^|[-_\s(])helium(?:$|[-_\s)])/i.test(modelPart)) {
    return "helium";
  }
  if (modelPart.includes("hydrogen")) {
    return "hydrogen";
  }
  return null;
}

/**
 * 동일 가문 폴백 워커(`sameFamilyFallback === true`)가 `primaryWorker`와 동일 Gemini 서브모델(`carbon` / `neon` / `helium` / `hydrogen`)로
 * 충돌할 경우 반대 서브모델로 강제 반전한다.
 * Google 내부 반전은 관점 다양화일 뿐 독립 가문 검증이 아니므로 `sameFamilyFallback: true`,
 * `requiresTrackAOnFallback: true`, `requiresOwnerConfirmationOnFallback: true` 표식을 절대 완화하지 않는다.
 * @param {Record<string, any> | null} worker
 * @param {unknown} primaryWorkerModel
 * @param {boolean} [highRisk]
 * @returns {Record<string, any> | null}
 */
function enforceInvertedSameFamilyFallback(worker, primaryWorkerModel, highRisk = true) {
  if (!worker || typeof worker !== "object") return worker;
  if (worker.sameFamilyFallback !== true) return worker;
  if (worker.agent !== "antigravity") return worker;

  const primarySubmodel = detectGeminiSubmodel(primaryWorkerModel);
  const workerSubmodel = detectGeminiSubmodel(worker.model);
  if (!primarySubmodel || !workerSubmodel || primarySubmodel !== workerSubmodel) {
    return worker;
  }

  let invertedModel;
  let invertedEffort;
  if (primarySubmodel === "neon") {
    invertedModel = highRisk ? "gemini-4-carbon-high" : "gemini-helium-high";
    invertedEffort = "high";
  } else if (primarySubmodel === "carbon") {
    invertedModel = highRisk ? "gemini-4-neon-xhigh" : "gemini-4-neon-high";
    invertedEffort = highRisk ? "xhigh" : "high";
  } else if (primarySubmodel === "helium") {
    invertedModel = highRisk ? "gemini-4-carbon-high" : "gemini-4-neon-high";
    invertedEffort = "high";
  } else {
    invertedModel = "gemini-4-neon-high";
    invertedEffort = "high";
  }
  return {
    ...worker,
    model: invertedModel,
    effort: invertedEffort,
    sameFamilyFallback: true,
    requiresTrackAOnFallback: true,
    requiresOwnerConfirmationOnFallback: true,
    cliArgs: buildWorkerModelCliArgs({
      agent: worker.agent,
      model: invertedModel,
      effort: invertedEffort,
    }),
  };
}

/**
 * `model-advisor` 예외 객체에서 경로·민감정보를 제거한 안전한 폴백 사유 문자열을 생성한다.
 * @param {unknown} err
 * @returns {string}
 */
function sanitizeAdvisorErrorReason(err) {
  const stripPaths = (text) =>
    text
      .replace(/(?:\/[^\s:'"`]+){2,}/g, "[REDACTED_PATH]")
      .replace(/[A-Za-z]:\\[^\s:'"`]+/g, "[REDACTED_PATH]");
  if (err && typeof err === "object" && "code" in err && err.code) {
    const rawCode = String(err.code);
    const safeCode = typeof redactTextFn === "function" ? redactTextFn(rawCode) : rawCode;
    return stripPaths(safeCode).slice(0, 120) || "advisor_exception";
  }
  if (err instanceof Error && err.message) {
    if (typeof redactTextFn !== "function") {
      return "advisor_exception";
    }
    const safeMsg = stripPaths(redactTextFn(err.message)).trim();
    return safeMsg.slice(0, 120) || "advisor_exception";
  }
  return "advisor_exception";
}

/**
 * `decideRoute` + `applyAuthorAgentCrossReview` 결과 위에 로컬 OAuth `model-advisor` 추천을
 * Fail-Safe로 오버레이한다.
 *
 * - `options.useModelAdvisor === false`이거나 `decision.reviewWorker`가 없으면 원 결정을 그대로 반환한다.
 * - 저장 프로파일이 유효(`rec.ok && !rec.fallbackToStaticDefaults`)할 때만 리뷰 워커 체인을 동적 갱신한다.
 * - 프로파일 부재·손상·예외 시 기존 정적 워커 객체를 1바이트도 변경하지 않고 `reviewAdvisor`에 폴백 사유만 첨부한다.
 * - 고위험(`highRisk`)에서 정적 리뷰어가 `claude-opus-5-5`인 경우 Opus 하한과 결제오류 즉시 중지·전 모델 소진 표식을 강제한다.
 *
 * @param {Record<string, any>} decision
 * @param {string | Record<string, unknown>} inputState
 * @param {{
 *   useModelAdvisor?: boolean,
 *   advisorHome?: string,
 *   advisorOffline?: boolean,
 *   advisorAsOf?: string,
 *   advisorRunner?: Function,
 * }} [options]
 * @returns {Record<string, any>}
 */
export function applyModelAdvisorReviewOverlay(decision, inputState, options = {}) {
  if (!decision || typeof decision !== "object") return decision;
  if (options?.useModelAdvisor === false) return decision;
  if (!decision.reviewWorker) return decision;

  const staticReviewWorker = decision.reviewWorker;
  const highRisk = Boolean(
    staticReviewWorker.model === "claude-opus-5-5" ||
      staticReviewWorker.model === "claude-opus-5-5-high" ||
      staticReviewWorker.model === "gemini-4-carbon-high" ||
      decision?.isCriticalDomain ||
      decision.argonDesignAudit ||
      decision.exclusiveResourceLock ||
      decision.singleKisSessionLock ||
      decision.authorModelFamily === "unknown"
  );

  // applyAuthorAgentCrossReview가 비신뢰/스푸핑 본문을 null로 차단한 경우 원문을 재추출하지 않는다.
  const eventType =
    inputState &&
    typeof inputState === "object" &&
    !Array.isArray(inputState) &&
    typeof inputState.event === "string"
      ? inputState.event.trim().toLowerCase()
      : "";
  const isPrEvent = eventType === "pr_opened" || eventType === "pr_pushed";
  const isExternalOrFork = Boolean(
    inputState &&
      typeof inputState === "object" &&
      !Array.isArray(inputState) &&
      (inputState.isExternalAuthor === true || inputState.isCrossRepository === true)
  );
  const hasExplicitAuthorProp = Object.prototype.hasOwnProperty.call(decision, "authorAgent");
  const hasBlockedAuthor = hasExplicitAuthorProp && decision.authorAgent === null;

  let authorAgent = "";
  if (hasExplicitAuthorProp) {
    authorAgent = typeof decision.authorAgent === "string" ? decision.authorAgent : "";
  } else {
    const extracted = extractAuthorAgentFromState(inputState);
    authorAgent = extracted?.present && typeof extracted.value === "string" ? extracted.value : "";
  }

  // 비-PR 사전 작업 트리아지에서는 예정 구현 워커를 authorAgent로 전달해 동일 서브모델 폴백을 예방한다.
  // (PR 이벤트의 Author-Agent 미기재 unknown 고위험 승격 및 비신뢰 스푸핑 차단 가드는 그대로 보존)
  if (
    !authorAgent &&
    !isPrEvent &&
    !isExternalOrFork &&
    !hasBlockedAuthor &&
    decision.authorModelFamily !== "unknown" &&
    decision.primaryWorker?.agent &&
    decision.primaryWorker?.model
  ) {
    authorAgent = `${decision.primaryWorker.agent}|${decision.primaryWorker.model}`;
  }

  const buildStaticFallbackResult = (reason) => {
    const safeReview = enforceSsotReviewWorkerPolicy(decision.reviewWorker);
    const safeSecondary = enforceSsotReviewWorkerPolicy(decision.secondaryReviewWorker);
    const safeFallback = enforceSsotReviewWorkerPolicy(decision.fallbackReviewWorker);
    const retiredBlocked = Boolean(
      (decision.reviewWorker && !safeReview) ||
        (decision.secondaryReviewWorker && !safeSecondary) ||
        (decision.fallbackReviewWorker && !safeFallback)
    );
    return {
      ...decision,
      reviewWorker: safeReview,
      secondaryReviewWorker: safeSecondary,
      fallbackReviewWorker: safeFallback,
      reviewAdvisor: {
        source: "static_fallback",
        reason,
        quotaUnverifiedFailClosed: true,
        ownerEscalationRequired: true,
        ...(retiredBlocked ? { retiredModelBlocked: true } : {}),
        warnings: [
          retiredBlocked
            ? "SSOT 퇴출 모델(claude-sonnet-5-5) 정적 폴백이 차단되었습니다(Fail-Closed 보류)."
            : "프로파일/할당량 미확인으로 정적 SSOT 기본 사다리만 표기했으며 자동 배정 전 실시간 할당량 확인이 필요합니다(Fail-Closed).",
        ],
      },
    };
  };

  if (typeof recommendModelsFn !== "function") {
    return buildStaticFallbackResult(modelAdvisorLoadError || "model_advisor_unavailable");
  }

  const riskDomainHint =
    typeof options?.riskDomain === "string" && options.riskDomain.trim()
      ? options.riskDomain.trim()
      : inputState && typeof inputState === "object" && !Array.isArray(inputState) && typeof inputState.riskDomain === "string"
        ? inputState.riskDomain.trim()
        : undefined;
  const workCategoryHint =
    typeof options?.workCategory === "string" && options.workCategory.trim()
      ? options.workCategory.trim()
      : inputState && typeof inputState === "object" && !Array.isArray(inputState) && typeof inputState.workCategory === "string"
        ? inputState.workCategory.trim()
        : undefined;

  let rec;
  try {
    rec = recommendModelsFn({
      task: "pr_review",
      risk: highRisk ? "high" : "standard",
      authorAgent,
      ...(riskDomainHint ? { riskDomain: riskDomainHint } : {}),
      ...(workCategoryHint ? { workCategory: workCategoryHint } : {}),
      ...(options.advisorHome ? { homeDir: options.advisorHome } : {}),
      offline: Boolean(options.advisorOffline),
      ...(options.advisorAsOf ? { asOf: options.advisorAsOf } : {}),
      ...(typeof options.advisorRunner === "function" ? { runner: options.advisorRunner } : {}),
      skipLiveOverlayOnFallback: true,
    });
  } catch (err) {
    return buildStaticFallbackResult(sanitizeAdvisorErrorReason(err));
  }

  if (!rec || !rec.ok || rec.fallbackToStaticDefaults) {
    return buildStaticFallbackResult(rec?.profileLoadReason || "profile_not_found");
  }

  const sameSlot = (a, b) =>
    Boolean(a && b && a.provider === b.provider && a.agent === b.agent && a.model === b.model);
  let selectedSlot = "none";
  if (rec.selected) {
    if (sameSlot(rec.selected, rec.primary)) selectedSlot = "primary";
    else if (sameSlot(rec.selected, rec.secondary)) selectedSlot = "secondary";
    else if (sameSlot(rec.selected, rec.fallback)) selectedSlot = "fallback";
  }

  let nextReviewWorker = formatAdvisorReviewWorker(
    rec.selected || rec.primary || rec.secondary || rec.fallback
  );
  if (!nextReviewWorker) {
    return buildStaticFallbackResult("empty_recommendation");
  }

  const isOpusModel = (model) => typeof model === "string" && model.toLowerCase().includes("opus");
  const localClaudePrimaryEnabled = Boolean(
    rec.primary &&
      rec.primary.provider === "claude" &&
      rec.primary.blockedReason !== "policy:disabled"
  );
  // 로컬 claude: enabled 프로파일이 명시된 고위험 경로에서만 로컬 claude-opus-5-5 하한을 강제한다.
  const requiresOpusFloor = Boolean(
    highRisk && (staticReviewWorker.model === "claude-opus-5-5" || localClaudePrimaryEnabled)
  );
  const localOpusFloorWorker =
    staticReviewWorker.model === "claude-opus-5-5"
      ? staticReviewWorker
      : {
          agent: "claude",
          model: "claude-opus-5-5",
          effort: "high",
          timeoutMs: 600000,
          cliArgs: buildWorkerModelCliArgs({
            agent: "claude",
            model: "claude-opus-5-5",
            effort: "high",
          }),
        };
  const warnings = Array.isArray(rec.warnings) ? [...rec.warnings] : [];
  /** @param {string} warning */
  const pushWarningOnce = (warning) => {
    if (warning && !warnings.includes(warning)) {
      warnings.push(warning);
    }
  };

  const allReviewersUnavailable = selectedSlot === "none";
  const highRiskSubscriptionErrorHalt = Boolean(highRisk && rec.subscriptionErrorBlocked === true);
  let opusFloorPreserved = Boolean(
    requiresOpusFloor &&
      rec.opusFloorPreserved &&
      selectedSlot === "primary" &&
      isOpusModel(nextReviewWorker.model)
  );

  if (requiresOpusFloor) {
    if (highRiskSubscriptionErrorHalt) {
      // 고위험 + 결제/인증 오류: 3P 우회 차단 + 즉시 중지·소유자 handoff, 로컬 Opus 하한 유지
      nextReviewWorker = localOpusFloorWorker;
      opusFloorPreserved = true;
      pushWarningOnce("high_risk_subscription_error_halt");
      pushWarningOnce("high_risk_opus_floor_preserved");
    } else if (allReviewersUnavailable) {
      // 전 모델 소진: 로컬 Opus 하한 유지 + 비가용/소유자 에스컬레이션 표식
      nextReviewWorker = localOpusFloorWorker;
      opusFloorPreserved = true;
      pushWarningOnce("high_risk_opus_floor_preserved");
    } else if (selectedSlot === "primary" && !isOpusModel(nextReviewWorker.model)) {
      // 1순위 로컬 Claude가 Opus 미만으로 추천된 경우 로컬 Opus 하한을 강제 유지
      nextReviewWorker = localOpusFloorWorker;
      opusFloorPreserved = true;
      pushWarningOnce("high_risk_opus_floor_preserved");
    } else if (selectedSlot === "secondary" && !isOpusModel(nextReviewWorker.model)) {
      // 정상 usage_limit으로 Option A 3P Sonnet 상한 적용 시 기존 계약 유지 + 맥락 명시
      opusFloorPreserved = false;
      pushWarningOnce("high_risk_3p_sonnet_cap_applied");
    }
  } else if (highRiskSubscriptionErrorHalt) {
    pushWarningOnce("high_risk_subscription_error_halt");
  }

  const availableNow = !allReviewersUnavailable && !highRiskSubscriptionErrorHalt;
  const ownerEscalationRequired = Boolean(
    allReviewersUnavailable ||
      highRiskSubscriptionErrorHalt ||
      (rec.sameFamilyFallback && selectedSlot === "fallback") ||
      rec.requiresOwnerConfirmationOnFallback
  );

  const nextSecondaryReviewWorker =
    selectedSlot === "secondary" || selectedSlot === "fallback" || highRiskSubscriptionErrorHalt
      ? null
      : formatAdvisorSecondaryWorker(rec.secondary);
  // 실제 검증된 Gemini authorAgent가 있으면 그 작성 모델을 기준으로 반전하고,
  // 미기재·차단 등 authorAgent가 비어 있는 경우에만 decision.primaryWorker.model 기준으로 동일 서브모델 충돌을 차단한다.
  const inversionReferenceModel = detectGeminiSubmodel(authorAgent)
    ? authorAgent
    : (decision.primaryWorker?.model ?? null);
  const calibratedReviewWorker = enforceSsotReviewWorkerPolicy(
    enforceInvertedSameFamilyFallback(nextReviewWorker, inversionReferenceModel, highRisk)
  );
  const safeSecondaryReviewWorker = enforceSsotReviewWorkerPolicy(nextSecondaryReviewWorker);
  const nextFallbackReviewWorker = enforceSsotReviewWorkerPolicy(
    enforceInvertedSameFamilyFallback(
      formatAdvisorFallbackWorker(rec.fallback, decision.fallbackReviewWorker, highRisk),
      inversionReferenceModel,
      highRisk
    )
  );

  const independentCrossFamilyFailClosed = Boolean(
    rec.failClosed === true ||
      (highRisk &&
        (allReviewersUnavailable ||
          highRiskSubscriptionErrorHalt ||
          (Boolean(calibratedReviewWorker?.sameFamilyFallback) && selectedSlot === "fallback")))
  );
  const autoApproveBlocked = Boolean(
    rec.autoApproveBlocked === true || independentCrossFamilyFailClosed || ownerEscalationRequired
  );
  const advisorFailClosedReason = independentCrossFamilyFailClosed
    ? rec.failClosedReason || "independent_cross_family_unavailable_fail_closed"
    : null;

  return {
    ...decision,
    ...(independentCrossFamilyFailClosed
      ? {
          requiresUserApproval: true,
          failClosed: true,
          failClosedReason: decision.failClosedReason || advisorFailClosedReason,
        }
      : {}),
    reviewWorker: calibratedReviewWorker,
    secondaryReviewWorker: safeSecondaryReviewWorker,
    fallbackReviewWorker: nextFallbackReviewWorker,
    reviewAdvisor: {
      source: "profile",
      profileCollectedAt: rec.profileCollectedAt ?? null,
      selectedSlot,
      availableNow,
      allReviewersUnavailable,
      opusFloorPreserved,
      highRiskSubscriptionErrorHalt,
      ownerEscalationRequired: Boolean(ownerEscalationRequired || independentCrossFamilyFailClosed),
      autoApproveBlocked,
      failClosed: independentCrossFamilyFailClosed,
      failClosedReason: advisorFailClosedReason,
      sameFamilyFallback: Boolean(rec.sameFamilyFallback),
      subscriptionErrorBlocked: Boolean(rec.subscriptionErrorBlocked),
      requiresEvidenceCitation: Boolean(calibratedReviewWorker?.requiresEvidenceCitation),
      evidenceCitationGuard: rec.evidenceCitationGuard ?? null,
      warnings,
      benchmarkSource: rec.evaluationBasis
        ? {
            primarySource: rec.evaluationBasis.primarySource ?? null,
            sourceMode: rec.evaluationBasis.sourceMode ?? "static_fallback",
            fetchedAt: rec.evaluationBasis.fetchedAt ?? null,
            riskMode: rec.evaluationBasis.riskMode ?? null,
          }
        : null,
    },
  };
}

/** 비신뢰 외부 기여자 GitHub authorAssociation 집합 */
const UNTRUSTED_AUTHOR_ASSOCIATIONS = new Set([
  "NONE",
  "FIRST_TIME_CONTRIBUTOR",
  "FIRST_TIMER",
  "CONTRIBUTOR",
  "MANNEQUIN",
]);

/** 비신뢰 실행 격리가 필수인 외부 워크로드 종류 */
const UNTRUSTED_WORKLOAD_KINDS = new Set([
  "fork_pr",
  "web_scraper",
  "third_party_mcp",
  "untrusted_exec",
]);

/** PR 계열 이벤트 집합 */
const PR_EVENT_TYPES = new Set([
  "pr_opened",
  "pr_pushed",
  "pull_request",
  "pull_request_target",
]);

/** 자동 의존성·봇 작성자 식별 패턴 */
const DEPENDABOT_AUTHOR_RE = /^(?:app\/)?dependabot(?:\[bot\])?$/i;

/**
 * 추가 Jev 호출 없이 `<1ms` 결정론 규칙으로 작업의 실행 신뢰 등급과 샌드박스 격리 정책을 분류한다.
 * - 무효/누락/비객체 입력은 Fail-Closed로 `tier: "untrusted_sandbox"`, `sandboxRequired: true`를 반환한다(m-1).
 * - 정상 내부 신뢰 저장소 입력은 `tier: "fast_path"`, `sandboxRequired: false`를 반환해
 *   기존 `--setup skip` Fast-Path 및 기존 `action`/`worktreeMode` 계약을 100% 그대로 보존한다.
 * - 외부 포크 PR(`isFork`), 외부 기여자 PR(`authorAssociation`, `MANNEQUIN` 포함), 봇/Dependabot 작성자,
 *   또는 비신뢰 워크로드(`fork_pr`/`web_scraper`/`third_party_mcp`/`untrusted_exec`)는
 *   `tier: "untrusted_sandbox"`로 분류한다.
 *
 * @param {unknown} inputState - 트리아지 입력 상태
 * @param {Record<string, any> | null} [decision] - 산출된 라우팅 결정 객체(선택)
 * @returns {{
 *   tier: "fast_path" | "untrusted_sandbox",
 *   sandboxRequired: boolean,
 *   recommendedBackend: "none" | "bwrap",
 *   networkPolicy: "host" | "none" | "egress-gateway",
 *   recommendedProfile: null | "fork-pr-verify" | "web-fetch-isolated" | "mcp-untrusted",
 *   zeroCredentialsInSandbox: boolean,
 *   reasons: string[],
 * }}
 */
export function classifyExecutionTrust(inputState, decision = null) {
  const fastPath = {
    tier: /** @type {const} */ ("fast_path"),
    sandboxRequired: false,
    recommendedBackend: /** @type {const} */ ("none"),
    networkPolicy: /** @type {const} */ ("host"),
    recommendedProfile: /** @type {null} */ (null),
    zeroCredentialsInSandbox: false,
    reasons: /** @type {string[]} */ ([]),
  };

  // m-1: 무효/누락/비객체 입력은 절대 fast_path로 열지 않고 Fail-Closed 격리 반환
  if (!inputState || typeof inputState !== "object" || Array.isArray(inputState)) {
    return {
      tier: /** @type {const} */ ("untrusted_sandbox"),
      sandboxRequired: true,
      recommendedBackend: /** @type {const} */ ("bwrap"),
      networkPolicy: /** @type {const} */ ("none"),
      recommendedProfile: /** @type {const} */ ("fork-pr-verify"),
      zeroCredentialsInSandbox: true,
      reasons: ["invalid_or_missing_input_fail_closed"],
    };
  }

  const s = /** @type {Record<string, any>} */ (inputState);
  /** @type {string[]} */
  const reasons = [];

  const isExplicitFork =
    s.isFork === true || s.is_fork === true || s.isCrossRepository === true || s.is_cross_repository === true;
  const headRepo =
    typeof s.headRepo === "string"
      ? s.headRepo.trim().toLowerCase()
      : typeof s.head_repo === "string"
        ? s.head_repo.trim().toLowerCase()
        : "";
  const baseRepo =
    typeof s.baseRepo === "string"
      ? s.baseRepo.trim().toLowerCase()
      : typeof s.base_repo === "string"
        ? s.base_repo.trim().toLowerCase()
        : "";
  const repoDiffers = Boolean(headRepo && baseRepo && headRepo !== baseRepo);

  if (isExplicitFork || repoDiffers) {
    reasons.push("external_fork_pr");
  }

  const workloadKind =
    typeof s.workloadKind === "string"
      ? s.workloadKind.trim().toLowerCase()
      : typeof s.workload_kind === "string"
        ? s.workload_kind.trim().toLowerCase()
        : "";
  if (workloadKind && UNTRUSTED_WORKLOAD_KINDS.has(workloadKind)) {
    reasons.push(`workload_${workloadKind}`);
  }

  const explicitUntrusted = s.untrusted === true;
  if (explicitUntrusted) {
    reasons.push("explicit_untrusted_flag");
  }

  const isExternalAuthorFlag = s.isExternalAuthor === true || s.is_external_author === true;
  if (isExternalAuthorFlag) {
    reasons.push("external_author");
  }

  // m-1: 봇/Dependabot 작성자 신호 탐지
  const authorObj = s.author && typeof s.author === "object" && !Array.isArray(s.author) ? s.author : null;
  const authorLoginCandidates = [
    typeof s.author === "string" ? s.author : "",
    typeof s.authorLogin === "string" ? s.authorLogin : "",
    typeof s.author_login === "string" ? s.author_login : "",
    typeof authorObj?.login === "string" ? authorObj.login : "",
    typeof authorObj?.name === "string" ? authorObj.name : "",
  ]
    .map((v) => v.trim())
    .filter(Boolean);
  const isBotSignal =
    s.isBot === true ||
    s.is_bot === true ||
    authorObj?.is_bot === true ||
    authorObj?.isBot === true ||
    (typeof authorObj?.type === "string" && authorObj.type.trim().toLowerCase() === "bot");
  const isDependabotSignal = authorLoginCandidates.some((login) => DEPENDABOT_AUTHOR_RE.test(login));
  if (isBotSignal || isDependabotSignal) {
    reasons.push(isDependabotSignal ? "bot_author_dependabot" : "bot_author");
  }

  const eventType = typeof s.event === "string" ? s.event.trim().toLowerCase() : "";
  const rawAssoc =
    typeof s.authorAssociation === "string"
      ? s.authorAssociation.trim().toUpperCase()
      : typeof s.author_association === "string"
        ? s.author_association.trim().toUpperCase()
        : "";
  if (
    rawAssoc &&
    UNTRUSTED_AUTHOR_ASSOCIATIONS.has(rawAssoc) &&
    (PR_EVENT_TYPES.has(eventType) ||
      s.externalPr === true ||
      isExternalAuthorFlag ||
      explicitUntrusted ||
      isExplicitFork ||
      repoDiffers ||
      rawAssoc === "MANNEQUIN")
  ) {
    reasons.push(`external_author_${rawAssoc.toLowerCase()}`);
  }

  if (reasons.length === 0) {
    return fastPath;
  }

  /** @type {"fork-pr-verify" | "web-fetch-isolated" | "mcp-untrusted"} */
  let recommendedProfile = "fork-pr-verify";
  /** @type {"none" | "egress-gateway"} */
  let networkPolicy = "none";

  if (workloadKind === "web_scraper") {
    recommendedProfile = "web-fetch-isolated";
    networkPolicy = "egress-gateway";
  } else if (workloadKind === "third_party_mcp") {
    recommendedProfile = "mcp-untrusted";
    networkPolicy = "egress-gateway";
  } else if (decision?.isCriticalDomain) {
    recommendedProfile = "fork-pr-verify";
    networkPolicy = "none";
  }

  return {
    tier: /** @type {const} */ ("untrusted_sandbox"),
    sandboxRequired: true,
    recommendedBackend: /** @type {const} */ ("bwrap"),
    networkPolicy,
    recommendedProfile,
    zeroCredentialsInSandbox: true,
    reasons: [...new Set(reasons)],
  };
}

/**
 * fail-closed 기본 폴백 응답 객체를 생성한다.
 * @param {string} errorMessage - 실패 사유
 * @param {string} [profileName] - 프로파일 이름
 * @returns {{ ok: false, error: string, decision: object }}
 */
function buildFailClosedResult(errorMessage, profileName = DEFAULT_PROFILE_NAME) {
  return {
    ok: false,
    error: errorMessage,
    decision: {
      action: "ERROR_FALLBACK_MANUAL",
      reason: "Jev 호출 실패 — 자동 분기 불가, 수동 판단 필요",
      profile: profileName,
      canonicalRepoKey: null,
      targetBot: null,
      reviewBot: null,
      optimizerBot: SHARED_FLEET_BOTS.optimizer,
      requiresUserApproval: true,
      worktreeMode: "none",
      primaryWorker: null,
      reviewWorker: null,
      secondaryReviewWorker: null,
      fallbackReviewWorker: null,
      argonDesignAudit: false,
      singleKisSessionLock: false,
      exclusiveResourceLock: false,
      exclusiveLockName: null,
      exclusiveLockPath: null,
      verifyCommands: [],
      useOrcaBrowser: false,
      executionIsolation: classifyExecutionTrust(null, null),
    },
  };
}

/**
 * 상태를 TypeSafe Jev CLI에 전달해 판단과 라우팅 결정을 수행한다.
 * Jev 실행 오류나 응답 파싱 실패 시 예외 대신 fail-closed 결과를 반환한다.
 *
 * @param {string | Record<string, unknown>} inputState - 트리아지할 요청·이벤트 상태
 * @param {{
 *   jevBin?: string,
 *   timeoutMs?: number,
 *   profile?: string | Record<string, any>,
 *   configPath?: string,
 *   profilesDir?: string,
 *   requireExplicitProject?: boolean,
 *   allowDynamicScan?: boolean,
 *   enforceTrustedRoot?: boolean,
 *   trustedRoots?: string[],
 *   baseRef?: string,
 *   useModelAdvisor?: boolean,
 *   advisorHome?: string,
 *   advisorOffline?: boolean,
 *   advisorAsOf?: string,
 *   advisorRunner?: Function,
 * }} [options] - 실행 옵션
 * @returns {Record<string, unknown>} 트리아지 결과
 */
export function runTriage(inputState, options = {}) {
  const jevBin = options.jevBin ?? DEFAULT_JEV_BIN;
  // SDK 0.7.0 기본 타임아웃(10s × 최대 3회 = 30s)과 정합되도록 기본 35s 부여
  const timeoutMs = options.timeoutMs ?? 35000;

  let profile;
  const hasExplicitProfileArg = Boolean(
    (typeof options.configPath === "string" && options.configPath.trim()) ||
      options.profile !== undefined
  );

  try {
    if (hasExplicitProfileArg) {
      profile = loadProfile({
        profile: options.profile,
        configPath: options.configPath,
        profilesDir: options.profilesDir,
        silent: options.silent,
      });
    } else {
      const resolvedCtx = resolveProjectContext(inputState, {
        requireExplicitProject: options.requireExplicitProject,
        allowDynamicScan: options.allowDynamicScan ?? true,
        enforceTrustedRoot: options.enforceTrustedRoot ?? true,
        trustedRoots: options.trustedRoots,
        baseRef: options.baseRef,
      });

      if (!resolvedCtx.ok) {
        if (resolvedCtx.conflict || resolvedCtx.missingHint) {
          return {
            ok: false,
            error: resolvedCtx.error,
            decision: {
              action: "ASK_USER_CLARIFICATION",
              reason: resolvedCtx.error,
              profile: "unverified",
              canonicalRepoKey: null,
              targetBot: null,
              reviewBot: null,
              optimizerBot: SHARED_FLEET_BOTS.optimizer,
              requiresUserApproval: true,
              worktreeMode: "none",
              primaryWorker: null,
              reviewWorker: null,
              secondaryReviewWorker: null,
              fallbackReviewWorker: null,
              argonDesignAudit: false,
              singleKisSessionLock: false,
              exclusiveResourceLock: false,
              exclusiveLockName: null,
              exclusiveLockPath: null,
              verifyCommands: [],
              useOrcaBrowser: false,
            },
          };
        }
        return buildFailClosedResult(resolvedCtx.error, "unverified");
      }

      if (!resolvedCtx.explicit || resolvedCtx.canonicalRepoKey === "krdn/gon-stock03") {
        profile = loadProfile({
          profile: "gon-stock03",
          profilesDir: options.profilesDir,
          silent: options.silent,
        });
      } else {
        // 사용자 정의 profiles/<slug>.json 또는 내장 프로파일(standard-web-docker/minimal-3bot)은
        // loadNamedProfileFromDirs로 통합해 profilesDir 격리와 로드 실패 Fail-Closed를 100% 동일하게 보장한다.
        // (단, 동명 외부 저장소가 gon-stock03.json을 읽지 못하도록 차단)
        let customLoaded = null;
        if (resolvedCtx.slug !== "gon-stock03") {
          const candidateDirs = options.profilesDir
            ? [path.resolve(options.profilesDir)]
            : [path.resolve(__dirname, "..", "profiles"), path.resolve(__dirname, "profiles")];
          const safeSlug = validateProjectSlug(resolvedCtx.slug);
          const isBuiltinSlug = Object.prototype.hasOwnProperty.call(BUILTIN_PROFILES, safeSlug);
          const hasCandidateFile =
            isBuiltinSlug ||
            candidateDirs.some((dir) =>
              Boolean(resolveSafeProfileFile(path.join(dir, `${safeSlug}.json`), dir))
            );
          if (hasCandidateFile) {
            customLoaded = loadNamedProfileFromDirs(safeSlug, candidateDirs, {
              silent: Boolean(options.silent),
              contextOverrides: {
                canonicalRepoKey: resolvedCtx.canonicalRepoKey,
                repoPath: resolvedCtx.repoPath,
              },
            });
          }
        }

        if (customLoaded) {
          profile = customLoaded;
        } else if (resolvedCtx.scannedProfile) {
          profile = normalizeProfile(resolvedCtx.scannedProfile);
        } else {
          profile = normalizeProfile({
            project: resolvedCtx.slug,
            canonicalRepoKey: resolvedCtx.canonicalRepoKey,
            repoPath: resolvedCtx.repoPath,
            exclusiveLockKey: "singleDeployOrDbLock",
          });
        }
      }
    }
  } catch (err) {
    return buildFailClosedResult(err instanceof Error ? err.message : String(err));
  }

  let payload;
  try {
    payload = buildJevPayload(inputState, profile);
  } catch (err) {
    return buildFailClosedResult(err instanceof Error ? err.message : String(err), profile.project);
  }

  const fileClassification =
    inputState && typeof inputState === "object" && !Array.isArray(inputState)
      ? classifyFilesByPath(inputState.files, profile)
      : null;
  const eventType =
    inputState &&
    typeof inputState === "object" &&
    !Array.isArray(inputState) &&
    typeof inputState.event === "string"
      ? inputState.event.trim()
      : "";
  const workloadKind =
    inputState &&
    typeof inputState === "object" &&
    !Array.isArray(inputState) &&
    typeof inputState.workloadKind === "string"
      ? inputState.workloadKind.trim()
      : "";

  // PR 오픈·푸시 이벤트처럼 파일 목록이 확정된 비실행 이벤트는 외부 Jev 호출 없이 결정론 코드로 즉시 분기한다.
  if (fileClassification && (eventType === "pr_opened" || eventType === "pr_pushed")) {
    const syntheticAnswers = {
      work_stage: { choice: "review_verify" },
      risk_domain: { choice: fileClassification.domain },
      touches_hard_gate: { noul: 0 },
      needs_argon_design_audit: { noul: fileClassification.designAudit ? 0.85 : 0.05 },
      ci_is_infra_or_flaky: { noul: 0 },
    };
    const baseDecision = {
      ...decideRoute(syntheticAnswers, profile, {
        rawFiles: inputState.files,
        files: fileClassification.paths,
        fileClassification,
        event: eventType,
        workloadKind,
      }),
      planDocOnlyDesignAudit: fileClassification.planDocOnlyDesignAudit,
      designAuditReasons: fileClassification.designAuditReasons,
    };
    const crossDecision = applyAuthorAgentCrossReview(baseDecision, inputState, {
      riskDomain: fileClassification.domain,
    });
    const decision = applyModelAdvisorReviewOverlay(crossDecision, inputState, {
      useModelAdvisor: options.useModelAdvisor,
      advisorHome: options.advisorHome,
      advisorOffline: options.advisorOffline,
      advisorAsOf: options.advisorAsOf,
      advisorRunner: options.advisorRunner,
      riskDomain: fileClassification.domain,
    });
    if (fileClassification.failClosed) {
      decision.failClosed = true;
      decision.failClosedReason = fileClassification.failClosedReason;
      decision.failClosedDetail = fileClassification.failClosedDetail;
      if (
        fileClassification.failClosedDetail &&
        typeof decision.reason === "string" &&
        !decision.reason.includes(fileClassification.failClosedDetail)
      ) {
        decision.reason = `${decision.reason} (${fileClassification.failClosedDetail})`;
      }
    }
    decision.executionIsolation = classifyExecutionTrust(inputState, decision);
    return {
      ok: true,
      profile: profile.project,
      canonicalRepoKey: profile.canonicalRepoKey ?? null,
      model: "deterministic-path-router",
      usage: null,
      ...(profile.profileLoadDegraded
        ? {
            profileLoadDegraded: true,
            profileLoadWarning: profile.profileLoadWarning,
            warnings: [profile.profileLoadWarning],
          }
        : {}),
      judgments: syntheticAnswers,
      fileClassification,
      decision,
    };
  }

  const proc = spawnSync(jevBin, ["raw"], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    timeout: timeoutMs,
    maxBuffer: 1024 * 1024,
    env: process.env,
  });

  if (proc.error) {
    return buildFailClosedResult(`jev 실행 오류: ${proc.error.message}`, profile.project);
  }
  if (proc.status !== 0) {
    const stderrText = (proc.stderr || "").trim();
    return buildFailClosedResult(
      `jev 비정상 종료(code=${proc.status})${stderrText ? `: ${stderrText}` : ""}`,
      profile.project
    );
  }

  let parsed;
  try {
    parsed = JSON.parse(proc.stdout);
  } catch (err) {
    return buildFailClosedResult(
      `jev 출력 JSON 파싱 실패: ${err instanceof Error ? err.message : String(err)}`,
      profile.project
    );
  }

  const rankMap = getDomainRankMap(profile);
  const validDomains = new Set(Object.keys(rankMap));
  const answers = { ...parsed.answers };

  // 변경 파일 목록이 함께 주어진 경우 Jev가 실행·보안·CI 경로를 docs_chore 등으로 과소평가하지 못하도록 바닥값을 강제한다.
  if (fileClassification && answers.risk_domain?.choice) {
    const jevDomain = answers.risk_domain.choice;
    if (
      validDomains.has(jevDomain) &&
      rankMap[fileClassification.domain] > rankMap[jevDomain]
    ) {
      answers.risk_domain = { ...answers.risk_domain, choice: fileClassification.domain };
    }
    if (
      fileClassification.designAudit &&
      (answers.needs_argon_design_audit?.noul ?? 0) < THRESHOLDS.YES
    ) {
      answers.needs_argon_design_audit = { noul: 0.85 };
    }
  }

  let decision;
  try {
    const hasInputFiles =
      inputState && typeof inputState === "object" && !Array.isArray(inputState) && inputState.files !== undefined;
    const routingContext = {
      ...(hasInputFiles ? { rawFiles: inputState.files } : {}),
      files:
        fileClassification?.paths ??
        (hasInputFiles ? inputState.files : undefined),
      fileClassification,
      event: eventType,
      workloadKind,
    };
    const crossDecision = applyAuthorAgentCrossReview(
      decideRoute(answers, profile, routingContext),
      inputState,
      {
        riskDomain: answers.risk_domain?.choice,
      }
    );
    decision = applyModelAdvisorReviewOverlay(crossDecision, inputState, {
      useModelAdvisor: options.useModelAdvisor,
      advisorHome: options.advisorHome,
      advisorOffline: options.advisorOffline,
      advisorAsOf: options.advisorAsOf,
      advisorRunner: options.advisorRunner,
    });
  } catch (err) {
    return buildFailClosedResult(err instanceof Error ? err.message : String(err), profile.project);
  }

  if (fileClassification?.failClosed) {
    decision.failClosed = true;
    decision.failClosedReason = fileClassification.failClosedReason;
    decision.failClosedDetail = fileClassification.failClosedDetail;
    if (
      fileClassification.failClosedDetail &&
      typeof decision.reason === "string" &&
      !decision.reason.includes(fileClassification.failClosedDetail)
    ) {
      decision.reason = `${decision.reason} (${fileClassification.failClosedDetail})`;
    }
  }
  decision.executionIsolation = classifyExecutionTrust(inputState, decision);

  return {
    ok: true,
    profile: profile.project,
    canonicalRepoKey: profile.canonicalRepoKey ?? null,
    model: parsed.model ?? null,
    usage: parsed.usage ?? null,
    ...(profile.profileLoadDegraded
      ? {
          profileLoadDegraded: true,
          profileLoadWarning: profile.profileLoadWarning,
          warnings: [profile.profileLoadWarning],
        }
      : {}),
    judgments: {
      work_stage: answers.work_stage,
      risk_domain: answers.risk_domain,
      touches_hard_gate: answers.touches_hard_gate,
      needs_argon_design_audit: answers.needs_argon_design_audit,
      ci_is_infra_or_flaky: answers.ci_is_infra_or_flaky,
    },
    decision,
  };
}

/**
 * CLI 원문 문자열을 객체 또는 텍스트로 변환한다.
 * @param {string} rawText - 원문 입력
 * @returns {string | Record<string, unknown>} 파싱된 상태
 */
function parseCliStateInput(rawText) {
  const trimmed = rawText.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === "object") {
        return Array.isArray(parsed) ? { items: parsed } : parsed;
      }
    } catch {
      // 유효한 JSON이 아니면 일반 텍스트로 처리한다.
    }
  }
  return rawText;
}

/**
 * CLI 인자를 파싱한다.
 * @param {string[]} argv - process.argv.slice(2)
 * @returns {{
 *   help: boolean,
 *   listProfiles: boolean,
 *   state?: string,
 *   file?: string,
 *   profile?: string,
 *   config?: string,
 *   baseRef?: string,
 *   noAdvisor: boolean,
 *   advisorHome?: string,
 *   advisorOffline: boolean,
 * }}
 */
export function parseCliArgs(argv) {
  /** @type {{ help: boolean, listProfiles: boolean, compact: boolean, requireExplicitProject: boolean, noAdvisor: boolean, advisorOffline: boolean, state?: string, file?: string, profile?: string, config?: string, baseRef?: string, advisorHome?: string }} */
  const parsed = {
    help: false,
    listProfiles: false,
    compact: false,
    requireExplicitProject: false,
    noAdvisor: false,
    advisorOffline: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      parsed.help = true;
      continue;
    }
    if (arg === "--list-profiles") {
      parsed.listProfiles = true;
      continue;
    }
    if (arg === "--compact") {
      parsed.compact = true;
      continue;
    }
    if (arg === "--require-explicit-project") {
      parsed.requireExplicitProject = true;
      continue;
    }
    if (arg === "--no-advisor") {
      parsed.noAdvisor = true;
      continue;
    }
    if (arg === "--advisor-offline") {
      parsed.advisorOffline = true;
      continue;
    }
    if (arg.startsWith("--advisor-home=")) {
      const value = arg.slice("--advisor-home=".length);
      if (!value.trim()) {
        throw new Error("--advisor-home 옵션 값이 비어 있습니다.");
      }
      parsed.advisorHome = value;
      continue;
    }
    if (arg === "--advisor-home") {
      const next = argv[++i];
      if (next === undefined || !String(next).trim()) {
        throw new Error("--advisor-home 옵션 값이 필요합니다.");
      }
      parsed.advisorHome = next;
      continue;
    }
    if (arg.startsWith("--base-ref=")) {
      parsed.baseRef = arg.slice("--base-ref=".length);
      continue;
    }
    if (arg === "--base-ref") {
      const next = argv[++i];
      if (next === undefined) throw new Error("--base-ref 옵션 값이 필요합니다.");
      parsed.baseRef = next;
      continue;
    }
    if (arg.startsWith("--state=")) {
      parsed.state = arg.slice("--state=".length);
      continue;
    }
    if (arg === "--state") {
      const next = argv[++i];
      if (next === undefined) throw new Error("--state 옵션 값이 필요합니다.");
      parsed.state = next;
      continue;
    }
    if (arg.startsWith("--file=")) {
      parsed.file = arg.slice("--file=".length);
      continue;
    }
    if (arg === "--file") {
      const next = argv[++i];
      if (next === undefined) throw new Error("--file 옵션 값이 필요합니다.");
      parsed.file = next;
      continue;
    }
    if (arg.startsWith("--profile=")) {
      parsed.profile = arg.slice("--profile=".length);
      continue;
    }
    if (arg === "--profile") {
      const next = argv[++i];
      if (next === undefined) throw new Error("--profile 옵션 값이 필요합니다.");
      parsed.profile = next;
      continue;
    }
    if (arg.startsWith("--config=")) {
      parsed.config = arg.slice("--config=".length);
      continue;
    }
    if (arg === "--config") {
      const next = argv[++i];
      if (next === undefined) throw new Error("--config 옵션 값이 필요합니다.");
      parsed.config = next;
      continue;
    }
    throw new Error(`지원하지 않는 인자입니다: ${arg}`);
  }
  return parsed;
}

/**
 * 표준 입력 전체를 읽는다.
 * @returns {Promise<string>}
 */
async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** CLI 진입점 */
async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      "사용법: triage-router.mjs [--profile <이름> | --config <JSON경로>] [--list-profiles] [--no-advisor] [--advisor-home <경로>] [--advisor-offline] [--state <JSON|텍스트> | --file <경로>] (미지정 시 표준 입력 사용)"
    );
    return;
  }
  if (args.listProfiles) {
    console.log(JSON.stringify({ builtinProfiles: Object.keys(BUILTIN_PROFILES) }, null, 2));
    return;
  }

  let rawText = "";
  if (typeof args.file === "string") {
    rawText = await readFile(args.file, "utf8");
  } else if (typeof args.state === "string") {
    rawText = args.state;
  } else if (!process.stdin.isTTY) {
    rawText = await readStdin();
  }

  const inputState = parseCliStateInput(rawText);
  const result = runTriage(inputState, {
    profile: args.profile,
    configPath: args.config,
    requireExplicitProject: args.requireExplicitProject,
    baseRef: args.baseRef,
    useModelAdvisor: !args.noAdvisor,
    advisorHome: args.advisorHome,
    advisorOffline: args.advisorOffline,
  });
  console.log(args.compact ? JSON.stringify(result) : JSON.stringify(result, null, 2));
  if (!result.ok) {
    process.exitCode = 1;
  }
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  pathToFileURL((() => { try { return realpathSync(process.argv[1]); } catch { return path.resolve(process.argv[1]); } })()).href === import.meta.url;

if (isDirectRun) {
  main().catch((err) => {
    const message = err instanceof Error ? err.message : String(err);
    console.log(JSON.stringify(buildFailClosedResult(message), null, 2));
    process.exitCode = 1;
  });
}
