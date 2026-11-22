# PiDelegation

A pi extension for **conductor-driven, serial subagent delegation**, built for
**local LLM inference**: your main pi session (the "conductor") plans one
narrow mission at a time and dispatches a worker agent per mission.

Delegating work to an agent is the easy part. **Supervising it is a bandwidth
problem**: a worker produces tens of thousands of tokens of transcript, no
human reads those, and in practice nothing gets reviewed. So the summary you do
read is not a convenience feature — it is the whole oversight surface, and
compression is not an optimization layered over supervision, it is where
supervision either survives or doesn't. The question this design is an answer
to: **what information has to survive compression for a monitor — a human, or
another model — to still be useful?**

What that commitment turns into, one line each:

- **A digest, not a transcript.** Each task reports a structured ≤1.5 KB
  digest (`digestCapBytes: 1536`) and the conductor's context receives the
  digest rather than the worker transcript.
- **Budgets are enforced, not suggested.** Per-task context ceiling, turn
  limits, and loop detection are checked in the worker's guard loop and abort
  it, so a stalled or looping worker costs a bounded amount of time and tokens.
- **A human signs the plan before anything executes.** `start_plan` writes a
  plan of record and `dispatch_task` stays blocked until that plan is approved
  (`reviewGate: "hard"` by default; `advisory` warns instead, `off` is the
  deliberate no-human-in-the-loop setting).
- **The plan of record is on disk** (`~/.pi/plans/<id>/`), so supervision does
  not live only in a context window: a crash, power loss, or lost session
  resumes without redoing finished work.
- **A runaway worker is visible and killable.** Heartbeat liveness, a live
  worker view in `/plan`, and orphan-worker reaping with a PID-reuse guard.

**Scope, honestly.** This is a personal research tool, not a framework:
strictly serial, pinned to one pi release, tuned for local inference — and its
budgets and gates are *heuristics about oversight*, not a proof about it. They
bound cost and give a human something small enough to actually read and
something to approve; they are not a sandbox and they do not limit what a
worker is able to do. Read [Security and trust](#security-and-trust) before
pointing a worker at a repository you care about.

Core design:

- **Reactive planning, no upfront DAG.** The conductor writes one mission at a
  time, after seeing every prior digest; an advisory "outlook" list gives
  progress and a readable intended plan (items can carry `profile`, `detail`,
  and a pre-drafted `mission`).
- **Multi-model dispatch.** Named model profiles; the conductor picks the
  profile/model/thinking per task.
- **Recoverable by construction.** Disk plan of record, per-worker session
  files, heartbeat liveness, orphan-worker kill, partial-report and git-state
  backfill after a hard crash.

## Workflow with Plannotator (plan → review → execute)

PiDelegation integrates with the optional `@plannotator/pi-extension`
plan-review tool (a separate npm package; delegation does not depend on it):
the plan of record is a **markdown document** that a human
reviews in the browser before any worker runs, and review outcomes flow back to
the conductor as real user messages. The extensions are independent — they only
talk over pi's plain-string event bus, and delegation works with or without
Plannotator installed.

**Setup:**

```bash
pi install npm:@plannotator/pi-extension     # the review tool (optional)
# per repo, so Plannotator never executes plans itself (external handoff mode):
echo '{"executionMode":"external"}' > .pi/plannotator.json
```

**The planning phase (primary front end).** Start a session with
`pi --plan` (or `/plannotator-plan-mode`; Ctrl+Alt+P toggles it). While it is on:
Plannotator's bundled planning contract is **enforced** — no code edits, no
commits, no destructive commands; only markdown planning files. The conductor
pair-plans in chat, the conversation converges into the plan file, and one-off
research runs via `dispatch_scout` (scratch workers are outside the write-gate).
When you approve the plan in the browser, Plannotator returns to idle (the
"plan mode off" notice, pre-planning model/thinking/tools restored) and the
conductor is **fully un-restricted** — from then on it edits directly and
dispatches workers at its own discretion; the approval gate controls when
execution *starts*, never what the conductor may do.

**The review gate.** `start_plan(planFile=…)` (or a rendered doc from `goal` +
`outlook`) writes the plan of record, opens it in Plannotator, and **blocks
`dispatch_task` until the review is approved** (`reviewGate: hard` default;
`advisory` warns instead; `off` disables). Approval can come from the
Plannotator UI, the `/plan` overlay key `a` (manual, inline confirm), or
headless `/planreview approve` — that last one is the guaranteed **PATH C**:
a session with no TUI and no Plannotator can never deadlock. Mid-plan changes:
Tier 1 `set_outlook(reReview: true)` re-opens the gate after the doc is updated
(config `reviewReReview: always|explicit|never`); Tier 2
`complete_plan(superseded: true, reason, successorPlanFile)` terminates the plan
as `↪ superseded` and starts the successor with a fresh review cycle. Close-out:
`complete_plan(openForReview: true)` opens `final-report.md` for an advisory
review whose annotations come back for revision.

**`/plan` overlay keys:** `↑/↓` select · `r` report · `m` mission · `l` live
worker tail · `p` plan · `g` goal · `a` approve (while pending) · `o` open in
Plannotator (report/mission/plan/final-report; closing without submitting
injects nothing — de-facto read-only). Headless companion:
`/planreview [status|approve|show|resubmit|final status|show|resubmit]`.

**CLI mapping (gotcha):** the Plannotator *skill* is CLI-first; in pi sessions
use the `/plannotator-*` slash commands (`plannotator annotate <f>` →
`/plannotator-annotate <f>`, `plannotator last` → `/plannotator-last`). The
`plannotator` binary exists only if the full multi-agent installer was run.

## Quickstart

The extension is used in-place from this repo (TypeScript, no build step — pi
loads it via jiti). There is no published npm package to install yet.

```
.pi/extensions/delegation/          # the extension (TypeScript, no build step)
.pi/delegation.example.json         # example repo config
```

```bash
# 1. try the extension without installing (from this repo):
pi -e .pi/extensions/delegation
#    — or auto-discover by running pi inside this repo (project trust required)

# 2. create a repo config from the example and set YOUR models:
cp .pi/delegation.example.json .pi/delegation.json

# 3. in a pi session: start a plan with `start_plan`, watch it in `/plan`
```

Configuration: `~/.pi/agent/delegation.json` (global) overlaid key-by-key by
`<repo>/.pi/delegation.json` — budgets, caps, and named model profiles. See
[DESIGN.md §11](./DESIGN.md). Plan state is stored in
`~/.pi/plans/<plan-id>/` (never inside the target repo).

> **Gotcha (AGENTS.md, gotcha 12):** `pi -e <path>` conflicts with a *global*
> extension symlink — if the extension is also linked into pi's global
> auto-discovery dir, its tools get registered twice (`Tool "start_plan"
> conflicts with …`). For in-repo dev runs, move the global symlink aside or
> rely on project discovery without `-e` (the `--no-extensions` load check is
> conflict-free).

## Security and trust

Read this before pointing a worker at a repository:

- **A worker is a full pi agent.** Each task spawns a child
  `pi --mode rpc --no-extensions` process (`.pi/extensions/delegation/worker.ts`)
  with the normal pi tools — bash, file read/edit/write — operating directly
  in the target repo.
- **There is no sandboxing and no permission layer.** The worker can do
  anything the pi user can do in that directory. Run it only on repos you are
  prepared to let it modify.
- **Workers never commit.** The worker's prompt requirements forbid git
  commits (`.pi/extensions/delegation/prompts.ts`); committing standalone work
  is the conductor's job.
- **Plan state is plain JSON** under `~/.pi/plans/` — readable and auditable
  while a plan runs.
- **Worker output re-enters the conductor's context as untrusted text.** A
  worker that ran arbitrary commands could craft its report or digest; budgets
  (context/turn) bound cost and length, not access.
- Workers load no pi extensions (`--no-extensions`), so they cannot pick up
  other tooling or trigger project-trust prompts.

## Platforms

- **Linux:** full behavior. The recovery scan uses a PID-reuse guard (the
  process start time from `/proc/<pid>/stat`) to confirm an orphaned worker's
  identity before killing it after a crash.
- **macOS / other systems without `/proc`:** everything else works, but the
  guard is disabled — the scan will stamp an orphaned worker `interrupted`
  but **cannot kill it**; the worker process may keep running. The extension
  prints a one-time warning about this degradation
  (`.pi/extensions/delegation/worker.ts`).

## Known limitations

- **Strictly serial** — one worker at a time, by design (the conductor acts on
  each digest before dispatching the next mission).
- **Pinned to a specific pi release** (see Requirements). The test suite
  enforces the pin: upgrading pi means re-verifying, then bumping the pin.
- Tuned for local LLM inference, but works with any pi model configuration.

## Documentation

- [`DESIGN.md`](./DESIGN.md) — the full specification: concepts, lifecycle,
  state format, worker runner, conductor protocol, UI, git policy,
  configuration, known issues, future direction. Read this first.
- [`AGENTS.md`](./AGENTS.md) — developer guidance: repo layout, how to run the
  test suites, code conventions, operational gotchas.
- Maintainer checkouts also carry a research archive
  (`local/RESEARCH.md`) — gitignored, not shipped in a public clone.

## Requirements

- pi (`@earendil-works/pi-coding-agent`) — **pinned: 0.85.1**. Verified on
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

## Tests

Five no-LLM unit suites (plain node, load the extension TS via pi's bundled
jiti):

```bash
node test/guards.test.mjs      # worker guards: budget nudge/abort, turns, loops, resume
node test/tools.test.mjs       # conductor plan-lifecycle tools, review gate, rendering
node test/transcript.test.mjs  # worker session.jsonl → display lines
node test/overlay.test.mjs     # /plan overlay pagers (wrapping, live-view stick-to-tail)
node test/review.test.mjs      # review foundation: renderer, plan-file parser, evidence, mission pointer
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

## License

MIT — see [LICENSE](./LICENSE).
