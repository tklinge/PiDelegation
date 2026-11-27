# AGENTS.md — developer guidance

Guidance for agents (and humans) working **on this repo**. Orientation:
`README.md`. Spec: `DESIGN.md`.

## Repo layout

- `.pi/extensions/delegation/` — the extension (10 TS modules; see
  `DESIGN.md` §16 for per-file notes).
- `test/` — 5 no-LLM node test suites + `test/scripts/` with 2 LLM
  crash-drill scripts.
- `DESIGN.md`, `README.md` — docs. `package.json` is publish metadata
  only (v0.1.0, npm publish pending) — there is still no build step.
- `local/` — maintainer-only (audits, eval, research); gitignored.

## Install (global, repo-safe)

Install by **symlink, not copy**:

```bash
ln -s "$PWD/.pi/extensions/delegation" ~/.pi/agent/extensions/delegation
```

Every pi session then loads the working-tree code (no build step; `/reload`
picks up edits — gotcha 13), and inside this repo the global symlink and the
project-local copy **dedupe to a single load** because pi keys auto-discovered
resources by realpath (gotcha 12). A copy — `rsync`, or `pi install npm:/git:`
after publish — is *not* repo-safe: two realpaths → `Tool "start_plan"
conflicts with …` in this checkout, and a project `.pi/settings.json`
`"extensions": ["-<path>"]` entry cannot disable a user-scope extension to
work around it. Uninstall: `rm ~/.pi/agent/extensions/delegation`.

## Code conventions

- **TypeScript, loaded directly by pi (jiti).** No build step, no
  runtime npm deps (node built-ins + pi's own packages only). The
  packaging decision was taken: `package.json` exists as publish
  metadata (no `dependencies`, no scripts, no build) — do not add a
  bundler or lint config without one.
- Run the extension for development: auto-discovery inside this repo (project
  trust required), or `pi -e .pi/extensions/delegation/index.ts` — prefer the
  `index.ts` file form over `-e <dir>`, which only loads cleanly alongside the
  global symlink when paired with `--no-extensions` (gotcha 12). The global
  install symlink (above) needs no special handling in-repo.
- **Tests** are plain `.mjs` files that import the extension TS through pi's
  bundled jiti. The locator tries `PI_JITI`, then `which pi`, then a standard
  global install path. Modules that import
  `@earendil-works/pi-coding-agent` (plan-store) get a jiti `alias` to
  `…/pi-coding-agent/dist/index.js` (or a small stub); `typebox` and
  `@earendil-works/pi-tui` are aliased into pi's own `node_modules`; tests set
  a fake `process.env.HOME` *before* importing to isolate `~/.pi/plans`.
  Follow these patterns when adding tests (see `test/guards.test.mjs` header).
- **Workers never commit.** The conductor commits standalone work as
  `plan <id> t<n>: <title>`.
- **File edits: use the `edit`/`write` tools only.** Never patch files via
  bash heredocs, `sed -i`, `perl -i`, or python scripts — shell-based surgery
  has previously destroyed a plan's worth of work and was partially
  unrecoverable. If an `edit` fails (oldText not found), re-read the file and
  retry with the actual current text.
- **Never run `git checkout`, `git restore`, or anything that discards
  working-tree changes** to "satisfy" a cleanliness criterion — "git status
  must be clean of code changes" means "I did not modify code", not "force the
  tree back to HEAD".
- **All five test suites must be green** before considering any change done.
- Commit nothing from worker/dev runs unless explicitly told to; end work with
  a report including a "Needs Decision" section.

## Running the tests

No-LLM (fast, run on every change — ~17s total):

```bash
node test/guards.test.mjs && node test/tools.test.mjs \
  && node test/review.test.mjs && node test/transcript.test.mjs && node test/overlay.test.mjs
pi -p --no-extensions -e .pi/extensions/delegation --thinking off "/delegation-test"   # load check; prints usage
```

The suites also carry an **installed-pi version report** (informational:
`tools.test.mjs` prints the pi version it ran against — there is **no pin**; pi
releases often, so the suites plus the load check *are* the compatibility test,
run them after upgrading pi), a **spawn-smoke** (a real `pi --mode rpc` child with a
bogus model), **kill-ladder** ordering tests, and a **per-suite watchdog** (hard
wall-clock cap that fails the suite on an async hang).

LLM crash drills (**need a live local model server**; shape drill missions
multi-step — gotcha 9). Both **self-preflight in ≤30s** (fail fast when the model
server is down) and are **single-instance** (`flock` on `$BASE/.lock` + a pgrep
preflight):

```bash
bash test/scripts/m4-crash-drill.sh   # kill -9 the whole process group mid-task
bash test/scripts/m6-crash-drill.sh   # kill -9 the conductor only (orphan-kill path); the kill is gated to a fresh pacing-sleep window (FATAL outside it — re-run the drill)
```

## Operational gotchas (learned the hard way — read before debugging)

1. **Quick dev loop (no LLM):** the load check above loads the extension and
   doubles as a syntax/load check. Commands *do dispatch* in print mode; with
   `ctx.hasUI` false the extension prints via `console.log`
   (`emit()` / `makeLineSink()` in index.ts).
2. **TUI automation quirks (pty scripting):** plain chat prompts need only one
   `\r` after a short pause — the double-Enter quirk is **slash-commands
   only** (autocomplete eats the first). Quit = Ctrl+C twice (paced). Set the
   pty winsize (160×40) and `TERM`. Ready-state marker: the model line in the
   TUI. A running `dispatch_task` shows as the widget line
   `⏳ <slug> … t1 running <n>s` — poll for it before sending Esc.
3. **Esc-abort semantics:** Esc in the TUI mid-tool-call aborts the agent turn
   → the `dispatch_task` execute signal fires → RPC `abort` (graceful) → 10s SIGTERM → 15s SIGKILL → task
   `cancelled` (`failureReason: aborted`) + partial report. Esc while the
   `/plan` overlay is open is consumed by the overlay (never cancels a
   worker); Esc during a *command* is a no-op by design.
4. **jiti test loading:** see Conventions — locator, aliases, stub, fake
   HOME. Don't guess; read the test headers.
5. **TUI vs print:** `ctx.model` / `ctx.thinkingLevel` exist in both;
   `ctx.hasUI` is false in print/json; `ctx.ui.setStatus/notify/setWidget`
   work in TUI (and RPC) — guard them behind `ctx.hasUI`.
6. **Extension API — read the docs, don't guess:** the installed
   `@earendil-works/pi-coding-agent` docs (`docs/extensions.md`:
   `registerTool` incl. `promptSnippet`/`promptGuidelines`,
   `sendMessage`/`sendUserMessage`, `before_agent_start` injection, widgets)
   and the bundled `examples/extensions/subagent/index.ts` (the worker-spawn
   pattern this extension is built on).
7. **pi internals (verified on the pinned version):** `setActiveTools`
   updates `agent.state.tools`, re-sliced for every LLM call (tools enabled
   mid-run are callable in the same agent run), but the system prompt's
   "Available tools" text is NOT re-rendered mid-run.
   `pi.sendUserMessage` **throws while streaming** — always pass
   `deliverAs` when not idle: `followUp` while a worker runs, `steer` while
   the conductor is mid-turn, plain call only when idle (this is the
   mechanism behind the review-outcome injection, `reviewDeliverAs`).
8. **`ctx.ui.custom` facts:** the factory gets `(tui, theme, keybindings,
   done)`; return a Component whose `render(width)` returns string lines (pi
   wraps it; the editor is hidden while open, `done()` restores it). Parse
   keys with `matchesKey`/`parseKey` from `@earendil-works/pi-tui`.
   `tui.requestRender()` triggers a repaint (used by the live-view interval).
   Extension slash-commands execute immediately even during streaming, so
   `/plan` opens mid-task.
9. **Local models are fast:** trivial worker tasks finish in 15–30s. For
   live-tail / Esc / crash drills, make missions multi-step (e.g. several
   appends each followed by a `wc -l` check, or `sleep` between steps) to get
   a usable 60–120s window.
10. **`kill -9` of the conductor ORPHANS the worker** (it is a child
    process). Any drill that simulates a crash must kill the **whole process
    group**: launch under `setsid`, kill with `kill -9 -- -PGID`, then
    `pgrep`-check that no worker survived (what `m4-crash-drill.sh` does).
    `m6-crash-drill.sh` deliberately does the *inverse* (plain
    `kill -9 <pid>` on the conductor only) to exercise the orphan-kill path.
11. **Provider `totalTokens` underreports** real context size on local
    servers (see DESIGN.md Known Issues) — budget metrics are trend data; do
    not calibrate anything against assumed context sizes.
12. **Extension loading is realpath-deduped — `pi -e <dir>` is the one unsafe
    form** (verified on pi 1.6.1). pi dedupes auto-discovered extensions by
    **realpath** (`getResourcePathKey` → `realpathSync`, with project scope
    winning the dedupe), so the global install symlink (see "Install") and this
    repo's project-local copy collapse to **one** load — even when running pi
    inside this repo. What still loads twice and errors with
    `Tool "start_plan" conflicts with …`:
    (a) `pi -e <dir>` **without** `--no-extensions` — the `-e` entry keys on the
    directory, whose realpath ≠ `…/index.ts`, so dedupe misses it;
    (b) any *copied* install (genuinely different realpath).
    `pi -e <path>/index.ts` dedupes fine, and `--no-extensions` drops
    auto-discovery entirely — which is why the load check (above) is safe.
    Note a project `.pi/settings.json` `"extensions": ["-<path>"]` entry can
    disable **project-scope** resources only, never user-scope ones.
13. **Extension edits apply only to FRESH pi processes** — a running session
    keeps its in-memory copy. Restart pi to pick up changes (or `/reload` in a
    live TUI).
14. **Git noise:** any `git` call in a non-repo dir must be spawned with
    `stdio: ["ignore","pipe","ignore"]` on `execFileSync` to silence
    `fatal: not a git repository` (worker.ts does this).
15. **Workers are child `pi --mode rpc` processes driven over a JSONL stdio channel**
    (RpcTransport, `worker.ts`): spawn is `pi --mode rpc --no-extensions --session <…>
    --name <…> [--model …] [--thinking …] [--append-system-prompt <tmp>]`; the mission
    is the FIRST command on the worker's stdin (`{"type":"prompt","message":…}` — no
    `-p`, no positional prompt); completion is the `agent_settled` event on stdout
    (process exit is only the crash/kill fallback); mid-task `steer` and graceful
    `abort` ride the same stdin channel. The `--no-extensions` flag is deliberate (in
    the transport): no recursion into the delegation extension, no project-trust prompt
    hangs. Don't "fix" this.
16. **Local-model serving efficiency:** switching to a conductor session with
    a large context re-prefills its KV cache — size the llama.cpp KV cache
    large enough to hold your biggest conductor context, or expect full
    re-reads on every switch.
17. **Recovery-scan grace:** the heartbeat-liveness scan only interrupts
    tasks whose heartbeat is >30s old/missing; a crash inside the grace
    window is picked up at the *next* session start (DESIGN.md Known Issues).
18. **pty marker races:** TUI frames render in bursts — a marker drawn in the
    same repaint as one you already waited on is "stale". Capture
    `len(out)` *before* the triggering keypress and check new bytes with an
    offset window (`saw(marker, since)` pattern), not a second sequential
    `wait_for`.
19. **The review gate is first-party — do not re-externalise it.** `start_plan`
    writes the plan-of-record doc and `sha256`-hashes it; `dispatch_task` throws
    while `plan.review.status === "pending"`; approval is `/plan` key `a` (double
    press → `manualApproveReview`) or `/planreview approve`, and both record the
    same evidence, so keep them equivalent. Approval calls `injectReviewMessage`
    — without that the conductor sits idle after a human approves, because nothing
    else tells it the gate opened. Doc drift is detected by hash: `dispatch_task`
    re-verifies the doc of record (`plan.review.file`, repo-relative — NOT the
    plan-dir mirror) against the approval evidence on every dispatch and re-arms
    the gate on drift (hard blocks, advisory warns); `/planreview resubmit`
    re-hashes the repo doc and re-syncs the plan-dir mirror; `set_outlook(reReview:
    true)` is the conductor-facing re-arm path. `set_outlook` bumps `plan.version`
    so the `reviewed@vN, now vM` indicator is real (approval re-syncs
    `reviewedVersion`). An earlier revision bridged a third-party browser review
    UI over pi's event bus; that was removed because the oversight path must not
    depend on a package whose event contract we do not control — don't reintroduce
    that shape (no `pi.events.emit` round-trips for the gate).

## Known issues & future direction

See **DESIGN.md §13 (Known Issues)** and **§14 (Future Direction)** — the
single source of truth (pi-version drift, `totalTokens` underreport, orphan
EPIPE window, recovery-scan grace, KV re-prefill, structured-outlook
compliance, deferred footguns; packaging, v1.1 steering, ROLES, v2 ideas).

## Manual `/plan` regression procedure

Rerun to regression-test the overlay (needs a live model server):

```bash
rm -rf /tmp/m3-hand && mkdir -p /tmp/m3-hand && cd /tmp/m3-hand
git init -q -b main && git config user.email t@t && git config user.name t
echo hi > README.md && git add -A && git commit -qm init
# from the scratch repo, load the extension by path (mind gotcha 12 — with the
# global install symlink present, `-e <dir>` needs --no-extensions, or point -e
# at index.ts):
cd /tmp/m3-hand && pi -e <this-repo>/.pi/extensions/delegation/index.ts --thinking off
```

1. **Start a plan (review gate):** ask the conductor to call `start_plan`
   (goal "Manual check", outlook `["Long append drill"]`). Expect: the review
   doc written (`.pi/plan-review/<id>.md`), a review line in the widget
   (`⏸ review pending`), and **`dispatch_task` is BLOCKED until approval**
   (`reviewGate: hard` default). Approve with the `/plan` overlay key `a`
   (press twice) or `/planreview approve`. (Drill shortcut: set
   `{"reviewGate":"off"}` in the scratch repo's `.pi/delegation.json`.)
2. **Long task:** now `dispatch_task` with a multi-step mission (e.g. "create
   drill.txt by appending lines 1..400 in EIGHT 50-line seq commands, each
   followed by a `wc -l` check"). Expect: start notification, widget
   `⏳ … · t1 running …`, live tool row.
3. **While it runs:** `/plan` (double-Enter — gotcha 2) → overlay: review
   line (`review: approved …`), tasks pane `⏳ t1 …`, outlook, hint line
   (adds `a approve` while a review is pending). `l` → live transcript view
   (word-wrapped, stick-to-tail; `↑`/`k` releases, `↓`/`end` re-sticks; the
   worker's thinking is shown raw per-line with a `◆ ` prefix by default —
   `T` collapses each thinking block to one `◆ thinking (N lines)` marker). `p` → plan
   "Epic" view, `g` →
   goal view. `Esc` back, `Esc` close (never cancels the worker).
4. **Headless approval:** in a no-TUI session (`pi -p …`) drive the same gate
   with `/planreview status|show|approve|resubmit` → the gate unblocks with no
   TUI present, and the conductor receives `[Review approved] …`.
5. **Steer at the boundary:** while t1 runs, send a normal chat message
   ("When the task ends, say 'boundary-steer-ok' before your next action.") —
   it queues and the conductor acts on it at t1's completion.
6. **Report pager:** once t1 shows `✓`, `/plan`, select t1, `r` → report
   pager (footer `lines 1–N of M · ↑/↓ j/k pgup/pgdn · ctrl-a/ctrl-e top/end · esc/ctrl-c back`).
7. **Esc-cancel:** dispatch a second task, then Esc in chat → tool row flips
   to `↷ t2 … — cancelled (aborted)` + a warning notify `Task t2 cancelled (aborted) — <plan-id>`.
8. **Scout:** `dispatch_scout(mission=…)` with no (or an active) plan →
   scratch worker runs, result = status + digest + report path; the scratch
   plan is `complete` and absent from `listRecoverablePlans` / recovery scans.
9. **Mid-plan Tier 1:** `set_outlook(…, reReview: true)` after editing the
   plan doc → review re-opens (widget `⏸ review pending`), dispatch blocked
   until re-approval; `/planreview status|show|resubmit` for headless control.
10. **Complete:** ask for `complete_plan` with a one-sentence summary →
    `Plan … completed — ~/.pi/plans/<id>/final-report.md` notification,
    widget cleared; `plan_status` now says "No active plan" (intended —
    DESIGN.md Known Issues). Tier 2: `complete_plan(superseded: true, reason,
    successorPlanFile?)` → status `superseded` + `↪ superseded` in `/plan` +
    "Superseded — <reason>" report section. Inspect the plan dir, then
    `rm -rf` the scratch plan.
