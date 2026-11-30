---
name: pr-review-checklist
description: How to review a pull request diff and report risky changes across TypeScript, Rust, SQL, and Docker projects, each with file and line.
---

# Reviewing a pull request

Read the whole diff before writing anything. Then read the code around each change that matters: callers, tests, and the files it touches indirectly.

## What to look for

1. **Behaviour changes.** Anything a user or another module would notice: a new default, a removed branch, a different error, changed ordering, a renamed setting.
2. **Edges.** Empty input, a missing value, a second call, a retry, a timeout, concurrent callers, a very large input.
3. **Missing or weakened tests.** A new branch or fixed bug with no test that would fail without the change, deleted test cases, or added suppressions (`@ts-ignore`, `@ts-expect-error`, `eslint-disable`, `#[allow(`, `.skip(`, `#[ignore]`).
4. **Risky edits.** DB schema migrations, `Cargo.toml`/`build.rs`/proc-macro changes, `package.json` lifecycle scripts, permission/auth checks, startup hooks, shared state, public APIs.
5. **Deployment & Docker invariants.** Any `Dockerfile` or `compose.yml`/`docker-compose.yml` port binding outside `127.0.0.1`/`::1`, `network_mode: host`, stateful DB services missing `./data` or `./volumes` host bind mounts, or hardcoded secrets/IPs.

## How to report

- One finding per bullet, most serious first (`Blocker`, `Major`, `Minor`).
- Each finding names the file and line (`src/retry.ts:42`) and says what goes wrong, for whom, and when.
- Explicitly state verification evidence (`원격 CI 통과` vs `로컬 오프라인 검증(원격 CI 미구축)` vs `미검증`).
- End with one line: `PASS` (ready for owner approval/merge) or `REQUEST_CHANGES` (what must change first).

## Limits

- Report here, in chat, and once to `bot:dev-orchestrator`'s item. Comment on the pull request only when your owner said you can.
- Never push to someone else's branch or contact production servers (`192.168.0.5`).
