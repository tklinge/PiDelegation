# PiDelegation

A pi extension for **conductor-driven, serial subagent delegation**, built for
**local LLM inference**. Your main pi session (the "conductor") plans
incrementally and dispatches narrow-context worker agents one at a time — each
with a small mission, bounded inputs, a hard context budget, and a structured
report. The conductor reads only a ≤1.5KB digest per task, never worker
transcripts. All plan state lives on disk (`~/.pi/plans/<id>/`), so any crash,
power loss, or session loss resumes trivially.

Core design:

- **Small contexts, enforced.** Every worker runs under a single per-task
  context budget (default 131_072 tokens ≈ half a 262k window): one-shot
  wrap-up nudge at 75%, graceful stop above it (a task that already produced a
  valid report is kept `done` + `overBudget`). Overridable per profile and per
  dispatch (precedence: dispatch param > profile > global).
- **Reactive planning, no upfront DAG.** The conductor writes one mission at a
  time, after seeing every prior digest; an advisory "outlook" list gives
  progress and a readable intended plan (items can carry `profile`, `detail`,
  and a pre-drafted `mission`).
- **Multi-model dispatch.** Named model profiles; the conductor picks the
  profile/model/thinking per task.
- **Recoverable by construction.** Disk plan of record, per-worker session
  files, heartbeat liveness, orphan-worker kill, partial-report and git-state
  backfill after a hard crash.

## Documentation

- [`DESIGN.md`](./DESIGN.md) — the full specification: concepts, lifecycle,
  state format, worker runner, conductor protocol, UI, git policy,
  configuration, known issues, future direction. Read this first.
- [`AGENTS.md`](./AGENTS.md) — developer guidance: repo layout, how to run the
  test suites, code conventions, operational gotchas.
- [`RESEARCH.md`](./RESEARCH.md) — research archive: pi-package ecosystem
  survey and the design decisions behind multi-model dispatch + plan review.

## Requirements

- pi (`@earendil-works/pi-coding-agent`) — **pinned: 0.85.0**. Verified on
  that version: `pi -p --mode json --session <absolute-path>` creates the
  session file on first run and resumes it (stable session id, entries
  appended); the JSON event stream emits `session` / `agent_start` /
  `turn_*` / `message_start|update|end` / `agent_end`, with
  `message_update` carrying delta-only content + cumulative top-level `usage`,
  and `tool_execution_start|end` for tool activity. Worker stream parsing is
  defensive (unknown events ignored), but **re-verify on upgrade before
  bumping this pin.**
- A local OpenAI-compatible model server (e.g. llama.cpp/unsloth, 27B-class
  GGUF with a large context window) configured via `~/.pi/agent/models.json`.

## Install / layout

```
.pi/extensions/delegation/   # the extension (TypeScript, no build step)
```

```bash
# from this repo, try the extension without installing:
pi -e .pi/extensions/delegation
# or auto-discover by running pi inside this repo (project trust required)
```

Plan state is stored in `~/.pi/plans/<plan-id>/` (never inside the target
repo). Configuration: `~/.pi/agent/delegation.json` (global) overlaid by
`<repo>/.pi/delegation.json` — budgets, caps, and named model profiles; see
[DESIGN.md §11](./DESIGN.md).

## Tests

Four no-LLM unit suites (plain node, load the extension TS via pi's bundled
jiti):

```bash
node test/guards.test.mjs      # worker guards: budget nudge/abort, turns, loops, resume
node test/tools.test.mjs       # conductor plan-lifecycle tools, rendering, /plan overlay
node test/transcript.test.mjs  # worker session.jsonl → display lines
node test/overlay.test.mjs     # /plan overlay pagers (wrapping, live-view stick-to-tail)
```

Plus a quick extension load check (no LLM call):

```bash
pi -p --no-extensions -e .pi/extensions/delegation --thinking off "/delegation-test"
```

Two crash-drill scripts exercise crash recovery end-to-end and **require a
live local model server** (they dispatch a real paced worker, then `kill -9`):

- `test/scripts/m4-crash-drill.sh` — kills the whole process group mid-task;
  verifies recovery-scan + resume with no redo.
- `test/scripts/m6-crash-drill.sh` — kills the conductor *only*; verifies the
  orphaned worker is killed by the recovery scan and the task resumes
  cleanly.
