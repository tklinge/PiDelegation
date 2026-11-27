# Changelog

All notable changes to `pi-delegation` are documented here. The format
follows pi's changelog convention (`## <version> - <date>` headings, which
pi's package-update viewer parses); entries are matched against the
`version` field in `package.json`.

## 0.1.0 - Unreleased

First packaged release of pi-delegation: oversight-first subagent
delegation for the pi coding agent (`@earendil-works/pi-coding-agent`,
[earendil-works/pi](https://github.com/earendil-works/pi), package
`packages/coding-agent`). A conductor session plans one narrow mission at
a time and dispatches serial worker subagents (`pi --mode rpc` children)
that report a bounded structured digest instead of a transcript.

### Oversight primitives

- **Digest, not transcript** — each worker finishes with a compact
  structured report (what was done, files touched, verification, open
  issues); the conductor never ingests raw worker transcripts.
- **Enforced budgets** — per-task context/token and turn budgets are
  checked in the worker's own guard loop (`worker.ts`: nudge at 75%,
  graceful stop at the ceiling, each asking for a final report), so an
  over-budget worker is interrupted with a partial report rather than
  left to run.
- **Review gate** — `start_plan` writes a hash-stamped plan-of-record doc
  and `dispatch_task` stays blocked until a human approves (`/plan` key
  `a`, or `/planreview approve` headless); doc drift re-arms the gate.
- **On-disk state** — plans live under `~/.pi/plans/<id>/` (plan.md, task
  reports, final report) so nothing depends on a live session's memory.
- **Crash recovery** — a new session recovery-scans heartbeat-stale
  worker tasks and re-adopts or interrupts them; workers are killed
  cleanly on abort (graceful → SIGTERM → SIGKILL ladder).

### Tooling

- Added TypeScript typecheck (`npm run typecheck`, run against the
  *installed* pi's own types) and Biome lint (`npm run lint`, lint-only —
  the formatter is deliberately off) gates; `npm run check` chains
  typecheck → lint → the five no-LLM test suites → the extension load
  check, which remains the pi-compatibility harness (there is no pi
  version pin). The five suites now share `test/helpers/harness.mjs`
  (jiti/pi locator, per-suite watchdog, check counter) and still run
  standalone. These are repo-only commands: `test/`, `scripts/`,
  `tsconfig.json` and `biome.json` are excluded from the published
  tarball.
- Added `RELEASING.md` — the publish/rollback runbook (battery, crash
  drills, pack audit, clean-`HOME` install smoke, doc flip).
- Fixed packaging: `package.json` now carries a `pi` manifest pointing at
  the extension, `pi-package` keyword, host-provided packages declared as
  `peerDependencies`, `engines` mirroring pi's own, repository metadata,
  and docs included in the published tarball — `pi install
  npm:pi-delegation` / `pi install ./pi-delegation-0.1.0.tgz` now
  discovers and loads the extension.
