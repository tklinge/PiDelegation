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
  digest rather than the worker transcript. Its last bullet is a mandated
  `caveat:` line — what the worker did *not* verify — and the full report ends
  with a `## Caveats / could not verify` section the conductor does not see
  (DESIGN.md §6.2): an unqualified "done" is treated as an unfinished claim.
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
  approval. Approval binds the doc *as it stands when you approve it* (it is
  re-read and re-hashed at that moment), so after a drift re-arm you are
  approving the changed text — re-read the doc before approving, that is the
  whole point of the gate. Approving a doc whose hash was already approved this
  session re-satisfies the gate immediately (evidence, not clicks), and an
  approval with no readable doc is refused rather than recorded. When drift is
  detected the message now says **what changed** (`+12/−0 lines; new "## Appendix"
  only; no change under "# Goal", "## Steps"`) and a warning notification fires at the
  re-arm itself, so you hear about it without waiting for a rejected dispatch — the
  decision is unchanged: any drift still re-arms the gate and still needs a human.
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
worker tail · `p` plan · `g` goal · `a` approve (while pending) · `n` note the
running worker (from the live view).

**Standing rules.** A fact that is true for every remaining task, and is not scope, goes in
`set_plan_notes` (DESIGN.md §6.1) — one write, and it is composed into every later mission
above its `MISSION`, capped middle-out at 2 KiB. The two archetypes from the run that produced
it: **how to locate an edit** ("locate sites by surrounding TEXT, never by line number — the
numbering in this file is off by two after the earlier pass") and **teardown of what you
spawn** ("before reporting, kill every process you started and prove it with `pgrep`; a leaked
interpreter starves the inference server for everyone"). The rule of thumb: if a human should
approve it, it belongs in the plan of record (that re-arms the gate, correctly); if it is how
to work rather than what to build, it is a standing rule. The run this came from re-typed both
paragraphs into every late mission by hand, the conductor dropped one once, and the leaked
interpreter it caused cost about four core-hours.

**Correcting a task mid-run.** While a worker runs, `steer_worker` injects one
note into it — labelled `[conductor note, turn N]`, recorded on the task, and
unable to change the acceptance criteria, the budgets, or the review gate. The
human path is the same channel from the live view (`n`), labelled `[operator
note]`. It is a correction, not a cockpit: one note with a reason, or the
mission was too thin. See `CONDUCTING.md`.

## Quickstart

The extension is used in-place from this repo (TypeScript, no build step — pi
loads it via jiti). The package is publish-ready (`package.json` v0.1.0, with
a `pi` manifest pointing at the extension and the `pi-package` keyword pi's
package gallery looks for) but **not published yet**; the publish/rollback
procedure is [`RELEASING.md`](./RELEASING.md). Once published, the user-side
install is `pi install npm:pi-delegation` (persistent) or
`pi -e npm:pi-delegation` (try it once, no install) — until then both 404,
so use the in-repo forms below.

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
`~/.pi/plans/<plan-id>/` (never inside the target repo) — including each task's
`artifacts/<taskId>/` dir (and the scout copies under `artifacts/scout-<n>-<slug>/`), the
durable home for worker output a later task must read
(`/tmp` is not durable; see DESIGN.md §7.4).

> **Install shape matters (AGENTS.md → "Extension loading is realpath-deduped"):** pi
> dedupes auto-discovered extensions by **realpath**, so a global **symlink**
> into `~/.pi/agent/extensions/` loads exactly once — even when you run pi
> inside this repo, where the project-local copy and the symlink collapse to a
> single load. A *copy* (`rsync`, or `pi install npm:/git:` once published) does
> not: two realpaths → `Tool "start_plan" conflicts with …` in this checkout,
> and a project `.pi/settings.json` entry cannot disable a user-scope extension
> to work around it. With the symlink in place, the one form to avoid is
> `pi -e <dir>` **without** `--no-extensions` (that entry keys on the directory,
> so both copies load); `pi -e …/index.ts` and the `--no-extensions` load check
> are both fine. Consequence for the published package: an npm install is a
> copy, so install smokes belong in a **scratch `HOME`** (and a scratch repo),
> never in this checkout — `RELEASING.md` §4 and §8 are the scripted versions.

## Security and trust

Read this before pointing a worker at a repository (reporting a vulnerability,
and what we deliberately do *not* treat as one, is in
[SECURITY.md](./SECURITY.md)):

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
- [`AGENTS.md`](./AGENTS.md) — developer guidance: repo layout, tooling, how
  to run the test suites, code conventions, operational gotchas.
- [`CHANGELOG.md`](./CHANGELOG.md) — what changed in each packaged version
  (`## <version> - <date>` headings, which pi's package-update viewer parses).
- [`RELEASING.md`](./RELEASING.md) — the publish/rollback runbook: the battery,
  the crash drills, the pack audit, the clean-`HOME` install smoke, the
  post-publish doc flip.
- [`SECURITY.md`](./SECURITY.md) — the oversight-vs-containment distinction, what
  is not treated as a vulnerability, how to report one, and the pre-1.0 support
  policy.
- [`CONDUCTING.md`](./CONDUCTING.md) — operator notes for the conductor session:
  task sizing, why ids are dispatch order, resume-vs-re-run, how to verify a worker
  cheaply (`cumulative.diff` + the verify convention), hand-off etiquette, and a
  failure playbook keyed to the result lines.
- Maintainer checkouts also carry a research archive
  (`local/RESEARCH.md`) — gitignored, not shipped in a public clone, and
  therefore never cited from shipped code or docs.

## Requirements

- **pi** (`@earendil-works/pi-coding-agent`) — **no version pin**; pi releases
  too often for a pin to be anything but a recurring false alarm. What has
  actually been run: the battery below (typecheck, lint, format, the five
  suites, the load check) — always against the **installed** pi, the one whose types
  `npm run typecheck` links. Which pi that was is recorded by the run itself
  (the tools suite prints the version), so keep that output as the evidence
  rather than pinning a number here. The crash drills need a live model server and are
  the part to re-run by hand after an upgrade. The suites plus the load check
  *are* the compatibility test — the tools suite prints the pi version it ran
  against. The features this extension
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

Two commands cover everything: `npm test` runs the five no-LLM suites in
order, and `npm run check` is the full battery — typecheck → lint → format →
the five suites → the load check. That one command is what you run after a pi
upgrade.

```bash
npm test        # guards, tools, review, transcript, overlay (~25s)
npm run check   # typecheck + lint + format + the five suites + the load check
```

The suites are plain node scripts that load the extension TS via pi's bundled
jiti (no LLM, no network, no model server). They share one helper —
`test/helpers/harness.mjs`: the pi/jiti locator, the per-suite watchdog, and
the PASS/FAIL counter — and each still runs standalone from any cwd:

```bash
node test/guards.test.mjs      # worker guards: budget nudge/abort, turns, loops, resume
node test/tools.test.mjs       # conductor plan-lifecycle tools, review gate, rendering
node test/review.test.mjs      # review foundation: renderer, plan-file parser, evidence, approval paths
node test/transcript.test.mjs  # worker session.jsonl → display lines
node test/overlay.test.mjs     # /plan overlay pagers (wrapping, live-view stick-to-tail)
```

The load check (also no LLM call) is part of `npm run check` and can be run
alone:

```bash
pi -p --no-extensions -e .pi/extensions/delegation --thinking off "/delegation-test"
```

Two crash-drill scripts exercise crash recovery end-to-end and **require a
live local model server** (they dispatch a real paced worker, then `kill -9`).
Both self-preflight in ≤30s when the server is down and are single-instance:

- `test/scripts/crash-drill-process-group.sh` — kills the whole process group mid-task;
  verifies recovery-scan + resume with no redo.
- `test/scripts/crash-drill-conductor-only.sh` — kills the conductor *only*; verifies the
  orphaned worker is killed by the recovery scan and the task resumes
  cleanly.

### Tooling (repo-only)

- `npm run typecheck` (`scripts/typecheck.mjs`) locates the **installed** pi —
  the same way the suites find its jiti — links *that* install's own
  `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`, `typebox` and
  `@types/node` into the gitignored `node_modules/`, and runs `tsc --noEmit`
  over the extension. Linking pi's
  copies instead of installing our own is the point: the types being checked
  are the ones the running pi ships, which is what keeps the no-pin policy
  honest.
- `npm run lint` is Biome lint with `--error-on-warnings` (biome fails the
  process only on error severity, so without the flag a warning-level finding
  passes the gate — run it through `npm run lint` rather than `npx biome lint`
  by hand, which is the un-flagged form and will disagree with the gate);
  `npm run format` is Biome format (enabled by
  decision, house settings: tabs, 180 cols — the churn was 15 files,
  +2,277/−1,278, versus 14,065 lines at Biome's default 80). Both are in
  `npm run check`; fix formatting yourself with `npm run format:write`.
  House style (tabs, double
  quotes, long lines) is what the formatter now enforces.
- DevDependencies are pinned **exact** (`typescript` 5.9.3,
  `@biomejs/biome` 2.6.9) so a silent minor bump cannot show up as someone
  else's new findings; `package-lock.json` is committed for `npm ci`.
- **None of this ships.** `test/`, `scripts/`, `tsconfig.json`, `biome.json`
  and `package-lock.json` are excluded from the published tarball, so
  `npm test` / `npm run check` / `npm run typecheck` / `npm run lint` are
  repo commands: they do not work from an installed package, and an installed
  package has no tests to run.

## Contributing

Run `npm run check` before sending anything; it is the whole gate and it is
fast. Formatting is a tool call, not a style debate — run
`npm run format:write` (tabs, double quotes, 180 cols are what it enforces;
wrapped markdown prose is outside its scope — match the surrounding file
rather than re-flowing it). Test conventions
and the operational gotchas live in [`AGENTS.md`](./AGENTS.md); the suites are
the compatibility harness, so a change to worker/transport behavior is only
done when they are green, and behavior that cannot be covered without a model
server gets a note in the manual procedure instead. Make normal commits: the
`plan <id> t<n>: <title>` convention is how the *conductor* of a delegation
run labels its work, not a rule for contributors.

## License

MIT — see [LICENSE](./LICENSE).
