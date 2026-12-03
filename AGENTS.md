# AGENTS.md — developer guidance

Guidance for agents (and humans) working **on this repo**. Orientation:
`README.md`. Spec: `DESIGN.md`.

## Repo layout

- `.pi/extensions/delegation/` — the extension (10 TS modules; see
  `DESIGN.md` §15 for per-file notes).
- `test/` — 5 no-LLM node test suites, `test/helpers/harness.mjs` (shared
  locator/watchdog/check counter), and `test/scripts/` with 2 LLM
  crash-drill scripts.
- `scripts/typecheck.mjs` — links the installed pi's types into
  `node_modules/` for `npm run typecheck` (repo-only, like `test/`).
- `tsconfig.json`, `biome.json` — the two check configs (no build step).
- `README.md`, `DESIGN.md`, `AGENTS.md`, `CONDUCTING.md`, `CHANGELOG.md`,
  `RELEASING.md`, `SECURITY.md` — docs (all ship in the tarball; `package.json`
  `files`). `CONDUCTING.md` is operator guidance for a conductor session (task
  sizing, resume-vs-re-run, the verify pattern, failure playbook) — read it
  before running a plan in this repo. `package.json` is the npm/pi package
  manifest: `pi` manifest key, `files` allowlist, scripts (checks only —
  there is still no build step) and pinned devDependencies.
  `package-lock.json` is committed for `npm ci` and excluded from the
  tarball.
- `local/` — maintainer-only (audits, eval, research); gitignored.

## Install (global, repo-safe)

Install by **symlink, not copy**:

```bash
ln -s "$PWD/.pi/extensions/delegation" ~/.pi/agent/extensions/delegation
```

Every pi session then loads the working-tree code (no build step; `/reload`
picks up edits — see "Extension edits apply only to FRESH pi processes"), and
inside this repo the global symlink and the project-local copy **dedupe to a
single load** because pi keys auto-discovered resources by realpath (see
"Extension loading is realpath-deduped"). A copy — `rsync`, or `pi install
npm:/git:` after publish — is *not* repo-safe: two realpaths → `Tool
"start_plan" conflicts with …` in this checkout, and a project `.pi/settings.json`
`"extensions": ["-<path>"]` entry cannot disable a user-scope extension to
work around it. Uninstall: `rm ~/.pi/agent/extensions/delegation`.

## Code conventions

- **TypeScript, loaded directly by pi (jiti).** No build step, no
  runtime npm deps (node built-ins + pi's own packages only). The
  packaging decision was taken: `package.json` carries the publish
  metadata plus a `pi` manifest and check-only scripts (`test`,
  `test:load`, `typecheck`, `lint`, `format`, `check`) — still no
  `dependencies`,
  still no build, and devDependencies are the two check tools only. Do
  not add a bundler or a build step; a new devDependency is a packaging
  decision, not a convenience.
- Run the extension for development: auto-discovery inside this repo (project
  trust required), or `pi -e .pi/extensions/delegation/index.ts` — prefer the
  `index.ts` file form over `-e <dir>`, which only loads cleanly alongside the
  global symlink when paired with `--no-extensions` (see "Extension loading is realpath-deduped").
  The global install symlink (above) needs no special
  handling in-repo.
- **Tests** are plain `.mjs` files that import the extension TS through pi's
  bundled jiti. The locator lives in `test/helpers/harness.mjs` — one
  `findPiInstalls()` walks `PI_JITI` → `which pi` (both the npm shim and the
  managed installer's `<agentDir>/bin/pi` → `install/current-version` →
  `install/releases/<ver>/` layout, where deps are hoisted) → a standard global
  install path, and yields `{ nodeModulesDir, pkgDir }` pairs; suites import
  `findJiti` / `importCreateJiti` (or `findPiInstalls` directly, as
  `tools.test.mjs` does for pi's own `node_modules`), `createWatchdog` and
  `createCheck` from it rather than carrying their own copies — and
  `scripts/typecheck.mjs` imports the same function instead of mirroring it, so
  an install-layout fix lands once. Modules that import
  `@earendil-works/pi-coding-agent` (plan-store) get a jiti `alias` to
  `…/pi-coding-agent/dist/index.js` (or a small stub); `typebox` and
  `@earendil-works/pi-tui` are aliased into pi's own `node_modules` — the
  alias maps stay **suite-local**, because they are load-order-coupled to each
  suite's fake-`HOME`/stub setup. Tests set a fake `process.env.HOME` *before*
  importing to isolate `~/.pi/plans`.
  Follow these patterns when adding tests (see `test/guards.test.mjs` header).
- **Workers never commit** — they share the conductor's working tree, so their commits
  would interleave and be unattributable. The conductor commits as
  `plan <id> t<n>: <title>`, preferably one commit per task rather than one at the end (a
  defect is bisectable only if the work is separable). Granting a worker commit rights
  needs its own tree first (`DESIGN.md §13` per-task worktrees — which also reopens
  `taskFileDelta` and `cumulative.diff`, both built on one shared tree).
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

## Tooling

Pinned devDependencies, **exact** (no `^`): `typescript` 5.9.3,
`@biomejs/biome` 2.6.9. Both tools report findings that depend on their
version, so a silent minor bump must not appear as new errors in someone
else's diff; bump them deliberately, in their own commit, with the resulting
finding deltas in the message. There is no build step — these are check-only
tools, and everything in this section is **repo-only**: `scripts/`, `test/`,
`tsconfig.json`, `biome.json` and `package-lock.json` stay out of the published
tarball (`package.json` `files`), so an installed package has no tests and no
checks — an npm user installs pi plus the extension, nothing else.

- `npm run check` — the whole battery in one command: typecheck → lint → format →
  the five suites → load check. This is the gate; run it after every change and
  after every pi upgrade. It is also **the conductor's verification command**: a
  dispatched task is not believed green until this passes over the worktree the
  worker left (`CONDUCTING.md` → "Verifying a worker's result"). Give a verify
  worker exactly two things in its mission: this command, and
  `~/.pi/plans/<id>/cumulative.diff` (the plan's whole working-tree delta; durable
  non-report output — worker findings files, harnesses, scout copies — lives beside it
  under `~/.pi/plans/<id>/artifacts/<tN>/`, listed by `final-report.md`'s `## Artifacts`
  section and never part of `cumulative.diff` — DESIGN.md §7.4).
- `npm test` — the five no-LLM suites in order (guards, tools, review,
  transcript, overlay), each still runnable standalone as
  `node test/<suite>.test.mjs`. This + the load check is the pi-compatibility
  test (no pi pin — DESIGN.md §12.1).
- `npm run test:load` — `pi -p --no-extensions -e .pi/extensions/delegation
  --thinking off "/delegation-test"`; loads the extension and prints its usage
  line (the `--no-extensions` form is the safe one — see "Extension loading is realpath-deduped";
  the load check doubles as a syntax/load check per "Quick dev loop (no LLM)").
- `npm run typecheck` — `node scripts/typecheck.mjs`: locates the **installed**
  pi through the one shared locator (`findPiInstalls()` in
  `test/helpers/harness.mjs`: `PI_JITI` → `which pi` (npm shim **or** the managed
  installer's `install/releases/<ver>/` layout) → standard global path), symlinks
  *that* install's `@earendil-works/pi-coding-agent`,
  `@earendil-works/pi-tui`, `typebox` and `@types/node` into the gitignored
  `./node_modules`, then runs `tsc --noEmit -p tsconfig.json`. Linking pi's own
  copies instead of installing our own is deliberate: the checked types are then
  identical to the types the running pi ships, which is how the no-pin policy
  (§12.1) stays honest. A missing package prints
  `[typecheck] note: missing … — skipped …` and is not fatal in itself, but the
  run then dies in `tsc` on the unresolved import — loud by consequence, never a
  silent green (same "verify against reality" posture as §12.1). Not finding pi
  at all is a hard error. `tsconfig.json` keeps `strict`,
  `noUncheckedIndexedAccess`, `noEmit`,
  `allowImportingTsExtensions`, `module`/`moduleResolution: nodenext`.
  `noUncheckedIndexedAccess` was adopted with cost accounting: `strict` alone
  reports 0 errors; the flag reported 64 errors collapsing to 26 distinct index
  reads across 7 files, fixed in 59 insertions / 33 deletions with zero `!`
  assertions, zero casts on index reads and zero `@ts-expect-error`. DECLINED,
  with reasons recorded so the question is not re-litigated from zero:
  `exactOptionalPropertyTypes` (46 sites) and
  `noPropertyAccessFromIndexSignature` (115 sites) — shape noise, no bug class
  behind either.
- `npm run lint` — `biome lint --error-on-warnings`; the **scope lives in
  `biome.json`**
  (`files.includes`: the extension's `.ts` files plus `test/`'s `.mjs`; `local/`
  and `node_modules/` drop out via `vcs.useIgnoreFile`). Rules stay at biome's
  `recommended` preset with exactly two deviations, both in `style`: one
  **off** (`useTemplate` — its 57 findings sat on model-facing strings, the
  worker protocol text and the tool descriptions, where "fixing" the style means
  re-flowing prompt content nobody asked to change) and one **escalated to
  `error`** (`noNonNullAssertion`, zero findings today, so the escalation is
  free; see the severity note below). Any further `off`/override needs a finding it
  silences, cited in the commit message — `noConsole` fires zero times under
  2.6.9 recommended, so it gets no override. Findings that must stay as written
  carry a `biome-ignore` with its reason; four sites today: the empty-mission
  guard in `index.ts` (pi does not schema-validate tool args, so `?.` would
  raise a TypeError on a non-string `mission` where the current form produces
  the intended tool error), the two deliberate grouping blocks in
  `test/tools.test.mjs`, and the two-space marker regex in
  `test/guards.test.mjs`.
- **Lint severity is the gate's blind spot, so it is configured, not assumed
  (owner decision, 2026-12-02).** Biome only fails the process on *error*
  severity, and `recommended` ships rules at warn and info too — so a tree can
  drift and `npm run check` still prints green. Measured, not theorised: an
  added `"constructor" in o && o.hasOwnProperty(k)` yields
  `lint/suspicious/noPrototypeBuiltins` at **warn**, bare `biome lint` exits
  **0**, and `biome lint --error-on-warnings` exits **1**. That is not
  hypothetical — the code-quality pass of 2026-12-02 regressed lint from 0
  findings to 4 (2 warn + 2 info) and the gate stayed green the whole way
  through. Two consequences:
  - `lint` runs with `--error-on-warnings`, which closes the warn class for
    every rule at once, with no per-rule maintenance.
  - Where a rule matters enough to be fatal at *info* too, escalate **that rule**
    in `biome.json` (e.g. `"noNonNullAssertion": "error"`) so the exit code
    follows the config and no flag is needed to remember it. **Never escalate a
    group** (`"complexity": "error"`): a group-level severity enables *every*
    rule in the group, not the recommended subset, which measured 146 findings
    on this tree and would quietly void the "recommended preset" policy above.
  - **Info-level findings are still invisible to the gate** unless escalated —
    `--error-on-warnings` does not catch them. So: when a new info finding
    appears, either fix it or escalate that rule in the same commit, and cite
    the finding, exactly as the `off` rule above requires.
  This is the same move as chaining `format` into `check`: the guarantee is
  enforced by the gate rather than remembered by the worker.
- **The formatter is enabled** (reverses the earlier "off, permanently" —
  adopted 2026-12-02 in its own isolated commit, as the standing rule required).
  `biome.json` → `formatter: { enabled: true, indentStyle: "tab", lineWidth: 180 }` —
  the house settings, not biome's defaults; `assist` stays off deliberately
  (organizeImports is churn without correctness gain). Enforced by the new
  `npm run format` (`biome format`), chained into `npm run check`; fix with
  `npm run format:write`. The linter is unchanged: `recommended` + exactly one
  exception, `style.useTemplate: "off"`. Real churn of enabling, with pinned
  biome 2.6.9, counted by `git diff --numstat` so the number is reproducible
  and means what it says — **both sides count**, so a re-wrapped line counts
  twice: 15 files, +2,277/−1,278, made of 9 extension `.ts` files at
  +345/−348 and 6 `test/**/*.mjs` files at +1,932/−930. Reproduce it with
  `git archive <pre-format-sha> | tar -x -C /tmp/x`, enable the formatter in
  that copy, `git init && git add -A && git commit`, format again, and read
  `git diff --numstat`. At biome's default 80 columns the same operation
  churns 14,065 lines (extension 3,187, tests 10,878) — the width is part of
  the decision, not a detail, because 180 is what keeps prompt template
  literals and guard bodies from being re-flowed beyond recognition. Verified
  before enabling,
  not assumed: the whole battery ran green over a formatted clone; no test
  reads extension source text and none asserts whitespace-sensitive prompt
  text, so source reflow cannot break a text-matching assertion; post-format
  PASS counts were identical to pre-format. The honest cost at 180 cols: biome
  collapses single-statement guard bodies onto the condition line and wraps
  long template literals — string values stay byte-identical and the output is
  stable. Durable rule, honored rather than conditional: a formatter-style
  reflow is its own isolated commit, and no other diff rides along with it.
  House style is what biome now enforces: tabs, double quotes, long lines
  fine; keep diffs minimal and reviewable.
- **Dev installs must not fetch a copy of pi.** `package.json` declares the three
  host-provided packages as `peerDependencies` (what pi's packaging docs require
  of a published extension), so `.npmrc` sets `legacy-peer-deps=true`: without
  it, `npm ci` in this checkout resolves and installs a **second** full copy of
  pi with its entire dependency tree (lockfile 218 → 1549 lines, 136 packages).
  `omit=peer` does not help — npm still resolves the peer tree into the lockfile.
  Same boundary as `scripts/typecheck.mjs` enforces from the other side: one pi,
  the installed one.
- **No CI, deliberately** (owner decision, 2026-11-27): the battery is
  front-loaded into `npm run check` and run by hand, because the drills that
  would catch the drift CI exists to catch need a live local model server and
  cannot run hosted. If CI ever lands it should be a thin wrapper over that one
  command; `RELEASING.md` §2/§11 state the manual duty out loud instead of
  pretending a bot covers it.

## Running the tests

No-LLM (fast, run on every change; `npm test` chains these five, and
`npm run check` adds typecheck, lint, format and the load check):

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
multi-step — see "Local models are fast"). Both **self-preflight in ≤30s** (fail fast when the model
server is down) and are **single-instance** (`flock` on `$BASE/.lock` + a pgrep
preflight):

```bash
bash test/scripts/crash-drill-process-group.sh   # kill -9 the whole process group mid-task
bash test/scripts/crash-drill-conductor-only.sh  # kill -9 the conductor only (orphan-kill path); the kill is gated to a fresh pacing-sleep window (FATAL outside it — re-run the drill)
```

They load the extension by **project discovery** (no `-e`): their scratch repo lives under
`/tmp`, inside this checkout, so the upward scan always finds the project copy — and any
`-e` of it (`<dir>` or `<dir>/index.ts`) collides with the scanned dir and pi refuses to
start (`Tool "start_plan" conflicts with …`, see "Extension loading is realpath-deduped").

## Operational gotchas (learned the hard way — read before debugging)

Entries are **named**, and that name is the citation: quote it
(`AGENTS.md` → "Extension loading is realpath-deduped"). Do **not** cite an
entry by its position — the numbers below are list artifacts, they shift on
any insert or remove, and a positional citation then points at the wrong
thing without warning.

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
   → the `dispatch_task` execute signal fires → RPC `abort` (graceful) → SIGTERM at 10s → SIGKILL at 15s → task
   `cancelled` (`failureReason: aborted`) + partial report. That 10s/15s pair is the **Esc/default**
   ladder (`ABORT_KILL_DELAYS`, `worker.ts`), and 15s is *absolute from the abort*, not 15s after the
   TERM: `abort()` arms `scheduleKillLadder({termMs, killMs: termMs + 5_000})`, so SIGKILL follows
   SIGTERM by 5s. Other ladders have their own timings: the turn-cap handoff arms the same ladder at
   `handoffGraceMs` (default 45s) +5s and deliberately sends **no** abort command (the abort cancels
   the turn the handoff report is written in); the post-`agent_settled` reap backstop is SIGTERM +5s
   then SIGKILL +10s; the orphan/recovery kill (`killProcessLadder`) is SIGTERM → ~5s liveness poll →
   SIGKILL. Esc while the
   `/plan` overlay is open is consumed by the overlay (never cancels a
   worker); Esc during a *command* is a no-op by design.
4. **jiti test loading:** see Conventions — the jiti `alias` maps, the stub,
   the fake-HOME ordering (all deliberately per-suite: they are load-order
   coupled). The **locator**, the per-suite **watchdog** and the PASS/FAIL
   counter live in ONE place, `test/helpers/harness.mjs` — a locator fix (new
   pi install layout, new jiti path) lands there and all five suites get it at
   once; `findJiti({wantPiPkgRoot})` is the only variant. The harness is never
   run directly (`npm test` names the five files, so a file under `helpers/`
   cannot become a suite), and each suite still runs standalone from any cwd.
   Don't guess; read the test headers.
5. **TUI vs print context:** `ctx.model` / `ctx.thinkingLevel` exist in both;
   `ctx.hasUI` is false in print/json; `ctx.ui.setStatus/notify/setWidget`
   work in TUI (and RPC) — guard them behind `ctx.hasUI`.
6. **Extension API — read the docs, don't guess:** the installed
   `@earendil-works/pi-coding-agent` docs (`docs/extensions.md`:
   `registerTool` incl. `promptSnippet`/`promptGuidelines`,
   `sendMessage`/`sendUserMessage`, `before_agent_start` injection, widgets)
   and the bundled `examples/extensions/subagent/index.ts` (the worker-spawn
   pattern this extension is built on).
7. **pi internals observed on the installed pi (re-check after an upgrade —
   there is no pin):** re-verified against pi **1.7.0**
   (`~/.pi/agent/install/releases/1.7.0/node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.js`):
   `setActiveTools` → `_setActiveTools()` updates `agent.state.tools` (re-sliced for every LLM call, so
   tools enabled mid-run are callable in the same agent run) **and calls `_rebuildSystemPrompt(...)`**,
   which recomputes `_baseSystemPromptOptions` — the earlier claim here, that the system prompt's
   "Available tools" text is NOT re-rendered mid-run, is wrong as of that version. What the rebuild does
   *not* do is rewrite an in-flight request: the new options reach the model as a diffed system message
   on the **next agent turn** (pi's own comment on `setActiveToolsByName`: "Changes take effect on the
   next agent turn") — which is the effect the old note was reaching for. **Moot for this extension:** we
   never call `setActiveTools` — all eight tools are registered always-active (DESIGN.md §8), so no path
   of ours reaches any of this. Keep treating this entry as *version-scoped observation* rather than
   law: pi's internals are not a contract we hold, so re-check on every upgrade.
   `pi.sendUserMessage` **throws while streaming** — always pass
   `deliverAs` when not idle: `followUp` while a worker runs, `steer` while
   the conductor is mid-turn, plain call only when idle (this is the
   mechanism behind the review-outcome injection, `reviewDeliverAs`).
   Post-approval **doc drift is checked from `plan.review.contentHash`** by
   `reviewDriftCheck()`, which is pure (no mutation) and shared by the gate and
   `plan_status` — so `plan_status` can say `⚠ DOC DRIFTED` before a dispatch composes a
   mission the gate would then reject, and the two cannot disagree. The verdict is
   **classified**, not just true/false: approval also persists the doc bytes it bound
   (`plan.review.approvedBytesPath` → the plan dir's `approved-doc.md`), and drift is
   diffed against those, so the block message can say *what* changed (edited doc vs
   unreadable doc vs no baseline) instead of "something moved". Every re-arm path —
   drift at dispatch, unreadable doc, `/planreview resubmit`, `set_outlook(reReview:
   true)` — goes through one `announceReviewRearm()`, which `notify`s the human with the
   class and where to re-approve; the human must hear it at the re-arm, not from the
   conductor's next message.
- **`reviewDocAbs()` reads one file, on purpose:** `plan.review.file`, never the plan-dir
  mirror (`~/.pi/plans/<id>/plan.md`), which exists only to point WORKERS at the plan
  (`planContext.planDocPath`). Every reader of the doc of record — the gate's
  `reviewDriftCheck`, `manualApproveReview`, `resubmitReview`, and the `/planreview show` command —
  resolves through the one `readReviewDoc()` wrapper into this function, so the old mirror fallback
  was a gate-integrity bug, not a wart: a deleted repo doc let approval bind mirror bytes the human
  never sees, and let drift compare
  that stale copy instead of reporting "unreadable". Do not reintroduce a fallback — if a
  worker needs the doc, fix the pointer. An unreadable doc must stay a three-way no: approval
  refused, `plan_status` says `NOT READABLE`, hard-gate dispatch re-arms and blocks
  (evidence line `contentHash: null` = "no bytes to hash", not "changed"). DESIGN.md §12.10.
8. **`ctx.ui.custom` facts:** the factory gets `(tui, theme, keybindings,
   done)`; return a Component whose `render(width)` returns string lines (pi
   wraps it; the editor is hidden while open, `done()` restores it). This code
   matches keys with `matchesKey` from `@earendil-works/pi-tui` and wraps it in the overlay's own
   private `parseKey(data)` (a small key vocabulary — escape/home/end/ctrlC/enter/backspace/arrows —
   where raw control bytes are checked *before* the single-char catch-all that would otherwise swallow
   them); pi-tui does export its own `parseKey`, but the overlay does not import it.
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
    `pgrep`-check that no worker survived (what `crash-drill-process-group.sh` does).
    `crash-drill-conductor-only.sh` deliberately does the *inverse* (plain
    `kill -9 <pid>` on the conductor only) to exercise the orphan-kill path.
11. **Provider `totalTokens` underreports** real context size on local
    servers (see DESIGN.md Known Issues) — budget metrics are trend data; do
    not calibrate anything against assumed context sizes.
12. **Extension loading is realpath-deduped — `pi -e <dir>` is the one unsafe
    form.** pi dedupes auto-discovered extensions by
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
14. **Git noise in non-repo dirs:** any `git` call in a non-repo dir must be spawned with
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
    hangs. Don't "fix" this. `getPiInvocation()` has **three** branches: (1) `process.argv[1]`
    is an existing file recognizably inside `@earendil-works/pi-coding-agent` (and not a bun virtual
    `/$bunfs/root/` path) → run that entry script with the current interpreter; (2) the interpreter is
    neither node nor bun → re-run the current host binary with the same args (they are pi's args); (3)
    otherwise → `pi` on PATH, which is also where a bun virtual-script host lands. That gate is
    load-bearing: trusting argv[1] outright makes any non-pi host (test harness, SDK embedder) spawn
    *itself* as the worker, which is how `test/tools.test.mjs` once recursed into a fork bomb.
16. **Local-model serving efficiency:** switching to a conductor session with
    a large context re-prefills its KV cache — size the llama.cpp KV cache
    large enough to hold your biggest conductor context, or expect full
    re-reads on every switch.
17. **Recovery-scan grace:** the heartbeat-liveness scan only interrupts
    tasks whose heartbeat is >30s old/missing; a crash inside the grace
    window is picked up at the *next* session start (DESIGN.md Known Issues).
18. **pty marker races:** TUI frames render in bursts — a marker drawn in the
    same repaint as one you already waited on is "stale". The pattern: capture the output
    length *before* the triggering keypress, then poll only the bytes appended after that
    offset (an offset window) for the marker — rather than issuing a second sequential
    `wait_for`, which can never see a marker that arrived inside a chunk you already
    consumed. This is a pattern to write into an ad-hoc pty harness, **not a committed
    helper**: no such function exists in this repo, and neither shipped drill under
    `test/scripts/` waits on TUI markers at all (they poll `/proc` and the plan dir).
19. **The review gate is first-party — do not re-externalise it.** `start_plan`
    writes the plan-of-record doc and `sha256`-hashes it; `dispatch_task` throws
    while `plan.review.status === "pending"`. Three mechanisms, one gate:
    **approve** (`/plan` key `a`, double press, or `/planreview approve`) —
    `manualApproveReview` **re-reads the doc of record and records its hash**, so
    approval binds the bytes that exist *at approval time* and can close a gate
    whatever re-armed it (the old behavior — inheriting the stored hash — made
    the human approve bytes the gate had never seen, and the block message's own
    instruction could not be followed); an unreadable doc is **refused**, the gate
    stays pending and the notify names the path, and re-approving unchanged bytes
    is a no-op. The pure policy is `applyApprovalEvidence` (`review.ts`), the I/O
    is `manualApproveReview` (`index.ts`). **`/planreview resubmit`** is the
    conductor-facing re-arm: re-hash the repo doc, flip to `pending`, clear the
    stale approval evidence, re-sync the plan-dir mirror. **`set_outlook(reReview:
    true)`** is the Tier-1 re-arm after an outlook change — bumps `plan.version` **only when the
    outlook actually changed** (`set_outlook` compares `JSON.stringify(p.outlook)` against the prior
    value, so re-writing an identical outlook re-arms the gate but leaves the version alone; a
    reordering *does* bump — the outlook is ordered and the human approved an order), which is what
    keeps the `reviewed@vN, now vM` indicator honest — and delegates to
    `resubmitReview`. **The teeth stay at dispatch:** `dispatch_task` re-verifies
    the doc of record (`plan.review.file`, repo-relative — NOT the plan-dir
    mirror) against the **approved-at** hash on every dispatch and re-arms on
    drift (hard blocks, advisory warns), so an edit made after approval still
    blocks; the drift is **classified** against the bytes that approval persisted
    (`approvedBytesPath` / `approved-doc.md`), and each re-arm fires one shared
    `announceReviewRearm()` notify naming the class. Keep the two approval channels equivalent — they are one code path by
    construction, and `tools.test.mjs` asserts the evidence they record has the
    same shape (`approval-channels-record-identical-shape`), so a forked channel fails a
    test rather than surprising a human. Approval calls `injectReviewMessage` —
    without that the conductor sits idle after a human approves, because nothing
    else tells it the gate opened. An earlier revision bridged a third-party browser
    review UI over pi's event bus; that was removed because the oversight path must not
    depend on a package whose event contract we do not control — don't reintroduce
    that shape (no `pi.events.emit` round-trips for the gate).
20. **Mid-task steering goes through the worker's stdin, not pi's message bus.** While a
    run is live the executor registers a sender per `planId/taskId` (`steerChannels`,
    `index.ts`); `steer_worker` and the `/plan` live-view composer (`n`) are its only two
    callers, and both frame the note (`[conductor note, turn N]` / `[operator note, turn
    N]` + a line saying criteria and budgets are unchanged) and record it on the task
    (`Task.steerings`) — worker output is untrusted text, so the input boundary stays
    visible in the transcript and `final-report.md` can distinguish "it did that itself"
    from "it was told at turn N" (DESIGN.md §7.5). The task's own `report.md` is headed with
    an `Executor note — mid-task steering` line ABOVE the worker's text for the same reason:
    the report is read alone (the `/plan` pager, or by hand), and the body is the worker's
    claim about its work — keep the metadata out of the body, never inside it. The registration is revoked in the run's
    `finally`, so a `running` task with no channel (a stale stamp recovered by a later
    session) is a **refusal**, not a silent drop. Steering is information, not authority:
    it cannot touch budgets, the review gate, or acceptance criteria, and it never cancels
    (Esc does). The conductor protocol spends ~945 chars on it — the anti-coaching sentence
    and the relay-provenance sentence are both load-bearing, keep them if the bullet is ever
    re-flowed. The `/plan` composer caps a note at `NOTE_DRAFT_MAX` (1500 chars): room for a
    correction with its reason, short of an unplanned mission, and long enough that the
    human's words do not have to travel through the conductor's voice to reach the worker.
21. **The conductor runs stale extension code mid-plan.** A running pi keeps its in-memory
    copy of the extension (see "Extension edits apply only to FRESH pi processes"), so a
    feature added by an EARLIER TASK OF THE SAME PLAN is invisible to the rest of that plan:
    the executor that computes a task's git delta, the dispatch-result renderer, the `/plan`
    overlay and the tool registrations all live in the conductor process. Workers are fresh
    `pi --mode rpc` children (see "Workers are child `pi --mode rpc` processes…") and DO pick
    the new code up — which is why a worker-side change (the mandated `caveat:` digest bullet)
    showed up on the very next dispatch while an executor-side change (the `landed:` line, and
    `set_plan_notes` as an 8th tool) stayed absent until the session was reloaded. The move:
    `/reload` (or restart) **between tasks** whenever a task changed extension code, and when
    "the feature is missing" turns up, ask which process runs that code before believing it is
    a defect — a tool that is registered on disk but absent from the live session is a stale
    conductor, not a broken registration.
22. **Never commit while a task is running.** `taskFileDelta` treats every path
    `git diff <preSha> <postSha>` names as the task's work when HEAD moves inside the task's
    window (`worker.ts`) — the rule exists so a worker that commits cannot be invisible, and
    it fires just as hard on the CONDUCTOR's commits, since the delta cannot tell who moved
    HEAD. Observed: a `git commit` batched in parallel with a dispatch charged 9 files to a
    read-only scout that touched nothing, `preDirtyCount: 9` and all. Serial dispatch is the
    engine's guarantee; keeping commits outside the task window is yours — commit before you
    dispatch or after the result lands, never alongside it.

## Known issues & future direction

See **DESIGN.md §12 (Known Issues)** and **§13 (Future Direction)** — the
single source of truth (pi-version drift, `totalTokens` underreport, orphan
EPIPE window, recovery-scan grace, KV re-prefill, structured-outlook
compliance, deferred footguns; packaging, v1.1 steering, ROLES, v2 ideas).

## Manual `/plan` regression procedure

Rerun to regression-test the overlay (needs a live model server):

```bash
rm -rf /tmp/plan-overlay-drill && mkdir -p /tmp/plan-overlay-drill && cd /tmp/plan-overlay-drill
git init -q -b main && git config user.email t@t && git config user.name t
echo hi > README.md && git add -A && git commit -qm init
# from the scratch repo, load the extension by path (mind "Extension loading is realpath-deduped"
# — with the global install symlink present, `-e <dir>` needs
# --no-extensions, or point -e at index.ts):
cd /tmp/plan-overlay-drill && pi -e <this-repo>/.pi/extensions/delegation/index.ts --thinking off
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
3. **While it runs:** `/plan` (double-Enter — see "TUI automation quirks") → overlay: review
   line (`review: approved …`), tasks pane `⏳ t1 …`, outlook, hint line
   (adds `a approve` while a review is pending). `l` → live transcript view
   (word-wrapped, stick-to-tail; `↑`/`k` releases, `↓`/`end` re-sticks; the
   worker's thinking is shown raw per-line with a `◆ ` prefix by default —
   `t` collapses each thinking block to one `◆ thinking (N lines)` marker). In the live
view, `n` opens a note composer — type a correction, Enter sends it (Esc discards): the
worker gets `[operator note, turn N]` and the task row later shows `steered ×1`. `p` → plan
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
