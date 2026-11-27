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
strictly serial, single-machine, tuned for local inference — and its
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

## The plan review gate

`start_plan` writes a **plan of record** — a markdown document under
`<repo>/.pi/plan-review/` (`reviewDocDir`) — and **`dispatch_task` stays blocked
until a human approves it** (`reviewGate: "hard"` by default; `advisory` warns
instead; `off` drops the stage). The plan is a *file*, so the reviewer needs
nothing from PiDelegation but an editor:

- **What you approve is a hash.** The gate records `sha256` of the doc, so an
  edited doc is a different doc and a drifted plan cannot inherit an older
  approval. Approving a doc whose hash was already approved this session
  re-satisfies the gate immediately (evidence, not clicks).
- **Approve two ways.** `/plan` then key `a` (press twice — it is manual
  evidence, recorded as such), or headless `/planreview approve`. The
  headless path is why a session with no TUI and no browser UI can never
  deadlock.
- **The conductor finds out.** Approval injects a `[Review approved] …`
  message, so the blocked loop resumes on its own; every transition
  (pending/approved, doc hash, timestamp) is appended to a session-scoped
  evidence log you can read back.
- **Mid-plan changes.** Tier 1: edit the doc, then `set_outlook(reReview:
  true)` re-arms the gate against the new hash (`reviewReReview:
  always|explicit|never`). Tier 2: `complete_plan(superseded: true, reason,
  successorPlanFile)` ends the plan as `↪ superseded`, and the successor gets
  a fresh review cycle.
- **What the gate does not cover.** It controls when execution *starts*, not
  what the conductor may do afterwards, and it bounds nothing about a
  worker's access ([Security and trust](#security-and-trust)).
  `dispatch_scout` — a one-off research worker in a scratch plan, no plan of
  record — is **not** gated: it is the same worker with the same tools, so
  judge it as a worker, not as a read-only query.

**Headless control:** `/planreview [status|approve|show|resubmit]`.

**`/plan` overlay keys:** `↑/↓` select · `r` report · `m` mission · `l` live
worker tail · `p` plan · `g` goal · `a` approve (while pending).

## Quickstart

The extension is used in-place from this repo (TypeScript, no build step — pi
loads it via jiti). The repo is publish-ready (`package.json` v0.1.0) but the
npm package is not published yet; the publish checklist lives in `DESIGN.md`
§14.

```
.pi/extensions/delegation/          # the extension (TypeScript, no build step)
.pi/delegation.example.json         # example repo config
```

```bash
# 1. try the extension without installing (from this repo):
pi -e .pi/extensions/delegation/index.ts
#    (point -e at index.ts, not the directory — see the note below)
#    — or auto-discover by running pi inside this repo (project trust required)

# 2. install for all pi sessions — symlink, don't copy (see the note below):
ln -s "$PWD/.pi/extensions/delegation" ~/.pi/agent/extensions/delegation

# 3. create a repo config from the example and set YOUR models:
cp .pi/delegation.example.json .pi/delegation.json

# 4. in a pi session: start a plan with `start_plan`, watch it in `/plan`
```

Configuration: `~/.pi/agent/delegation.json` (global) overlaid key-by-key by
`<repo>/.pi/delegation.json` — budgets, caps, and named model profiles. See
[DESIGN.md §11](./DESIGN.md). Plan state is stored in
`~/.pi/plans/<plan-id>/` (never inside the target repo).

> **Install shape matters (AGENTS.md, gotcha 12; verified on pi 1.6.1):** pi
> dedupes auto-discovered extensions by **realpath**, so a global **symlink**
> into `~/.pi/agent/extensions/` loads exactly once — even when you run pi
> inside this repo, where the project-local copy and the symlink collapse to a
> single load. A *copy* (`rsync`, or `pi install npm:/git:` once published) does
> not: two realpaths → `Tool "start_plan" conflicts with …` in this checkout,
> and a project `.pi/settings.json` entry cannot disable a user-scope extension
> to work around it. With the symlink in place, the one form to avoid is
> `pi -e <dir>` **without** `--no-extensions` (that entry keys on the directory,
> so both copies load); `pi -e …/index.ts` and the `--no-extensions` load check
> are both fine.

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
- **Tracks a moving target.** This is a pi *extension*, so it depends on pi's
  extension API, JSON event stream and session format. There is deliberately
  no version pin — pi releases too often for a pin to be anything but a
  recurring false alarm. The suites plus the load check below are the
  compatibility test; run them after a pi upgrade and the tools suite prints
  the pi version it ran against.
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

- pi (`@earendil-works/pi-coding-agent`) — **no version pin**; developed on
  the 0.85.x series and re-verified against newer releases by running the
  suites (the tools suite prints the version). The features this extension
  relies on: `pi -p --mode json --session <absolute-path>` creating the
  session file on first run and resuming it (stable session id, entries
  appended); the JSON event stream emitting `session` / `agent_start` /
  `turn_*` / `message_start|update|end` / `agent_end`, with
  `message_update` carrying delta-only content + cumulative top-level `usage`,
  and `tool_execution_start|end` for tool activity. Worker stream parsing is
  defensive (unknown events ignored), but a pi upgrade can still break the
  runner quietly — that is what the crash drills and the suites are for.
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
