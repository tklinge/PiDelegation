# Architecture Audit — PiDelegation (task t1 of 6)

**Scope.** Architecture only: module boundaries, dependency direction, data flow,
worker lifecycle/transport, the LLM-facing tool contract, error/failure-mode
design, testability by design, config handling. Line-level code quality and
test coverage are out of scope (later tasks).

**Methodology.** Read in full: all 9 modules under `.pi/extensions/delegation/`
(3,283 lines), `DESIGN.md` (751 lines, incl. §16 per-file notes and Appendix A),
`README.md`, `AGENTS.md`; skimmed `RESEARCH.md` and the 4 no-LLM test suite
headers for seam verification. Ran the no-write load check
(`pi -p --no-extensions -e .pi/extensions/delegation --thinking off
"/delegation-test"` → prints usage, clean). Every `file:line` citation below was
verified against the working tree on 2026-08-28.

**Verdict.** This is a well-architected, above-bar system for an unpackaged
extension: disk is the single source of truth with atomic writes, the recovery
scan is idempotent and additive, the worker transport is behind a genuinely
injectable interface that the guard tests exploit, and the UI talks only to
well-defined snapshot seams. The main structural debt is in `index.ts`, which
has grown well past the "wire modules" role DESIGN §16 assigns it and now
duplicates the dispatch resume path for the dev command. The LLM-facing
profile/budget contract is also less "live" than DESIGN §8.1 claims (frozen at
registration, global-config-only), and a handful of pragmatic layering edges
(plan-store→worker, worker→prompts, transcript→worker) keep shared concerns in
the wrong modules — one of them already acknowledged as a deferred footgun in
DESIGN §13.9. No critical architectural defects found.

---

## Findings

### A1 — major — `index.ts` exceeds its DESIGN §16 role; the dev command duplicates the dispatch resume path
**Location.** `index.ts` (1207 lines): session state `:66-91`, executor
`executeTask` `:301-437`, result formatting `:440-472`, entry wiring
`:475-612`, `registerTools` `:658-1024`, dev command `runDelegationTest`
`:1092-1207`. DESIGN.md §16 assigns `index.ts` "entry: register
tools/commands/events; wire modules".
**Description.** The file now owns five distinct concerns: per-session state
(`activePlanId`, `runningPlans`, `overlayState`), the end-to-end task executor
(git snapshot, heartbeat, report extraction, status bookkeeping), the five tool
registrations with their TypeBox schemas, the command handlers, and a ~115-line
dev command. The dev command's resume branch (`:1121-1151`) re-implements
`dispatch_task`'s resume path — `readLastAssistantText` + `buildMissionPrompt`
working-state + `sanitizeSessionFile` + `resolveWorkerModel` + `executeTask` +
`runningPlans` bookkeeping — instead of calling shared code. The two copies
have already diverged in behavior: the dev path takes no budget/maxTurns
overrides and emits no failure notification.
**Recommendation.** Extract `executor.ts` (`executeTask`, `ExecuteTaskOptions`,
`formatDispatchResult`, `nextStepNudge`) and `tools.ts` (the five
`registerTool` calls + `OUTLOOK_ITEM_SCHEMA` + outlook-echo helpers), leaving
`index.ts` as a ~300-line composition root. Factor the resume preamble
(sanitize → partial report → working state → resolve → execute) into one shared
function used by both `dispatch_task` and `/delegation-test`.

### A2 — major — the `dispatch_task` profile table in the tool description is frozen at session start and global-config-only
**Location.** `index.ts:723` (description IIFE `loadConfig()` with no repo
arg); `config.ts:101-151` (`loadConfig(repoPath?)` — repo layer only loaded when
a repo path is given); contrast `index.ts:754` (dispatch resolves against
`loadConfig(plan.repo)`).
**Description.** DESIGN §8.1 says the `dispatch_task` description "appends the
live profile table (§11)". The implementation evaluates the table once, at
extension registration, from the *global* config only. A plan whose repo carries
`.pi/delegation.json` with its own profiles (a first-class, documented feature:
repo profiles replace same-named global entries, §11) is dispatched with those
profiles, but the conductor never sees them in the description — repo-only
profiles are discoverable only after an "Unknown profile" error. The table also
goes stale if the global config is edited mid-session. This is a design gap
versus the spec's "live" claim, not a documented trade-off.
**Recommendation.** Either echo the effective (per-plan-repo) profile table in
`start_plan`/`dispatch_task` *results* (cheap, per-repo, always current — the
result-echo pattern already exists for the outlook, `index.ts:648-656`), or
downgrade the description table to "global profiles only" and document that in
DESIGN §8.1. See Needs Decision.

### A3 — minor — the conductor protocol hard-codes the default budget ("131k") instead of the configured one
**Location.** `conductor.ts:25` ("each task defaults to a 131k-token budget");
contrast `prompts.ts:22-41` (`workerProtocol(cfg)` correctly renders
`cfg.contextBudgetTokens`) and `types.ts` (`DEFAULT_CONFIG.contextBudgetTokens =
131_072`).
**Description.** When a user overrides the global `contextBudgetTokens`
(config.ts §11 supports this), the injected conductor protocol still tells the
LLM the default is 131k, while the worker-side protocol tells the worker the
real number — the two sides of the system carry different budget truths. The
per-profile table appended to the protocol (`index.ts:111-126`, rendered from
`loadConfig(plan.repo)`) mitigates this only when profiles are configured.
**Recommendation.** Pass the effective config (or at least the effective global
budget) into `conductorProtocolText` and render the number instead of the
literal "131k". One-line class of fix.

### A4 — minor — worker `pid` crosses the transport seam via a duck-typed cast, not the interface
**Location.** `worker.ts:646` (`(transport as unknown as { pid?: number | null
}).pid`); `WorkerTransport` interface `worker.ts:57-66` (no `pid` member);
injection point `worker.ts:434`.
**Description.** DESIGN §7.1 states "pid is exposed as before, so task
bookkeeping and the startup recovery scan's orphan kill keep working" — the
behavior is documented, but the seam is not clean: `runWorker` reaches into
`RpcTransport` internals through a double cast to get the pid for R1
bookkeeping (`plan-store.ts:246-256` depends on it). A custom or fake transport
that exposes the pid under any other name silently loses orphan-kill
bookkeeping with no diagnostic.
**Recommendation.** Add `readonly pid?: number | null` (or an `onSpawn` hook)
to `WorkerTransport` and read it directly; drop the cast.

### A5 — minor — the R1 orphan kill blocks the event loop for up to ~5s per orphan during `session_start`
**Location.** `index.ts:475-481` (`recoverStalePlans` called synchronously in
`session_start`); `plan-store.ts:254` (`killProcessLadder(task.pid)` in the
scan loop); `worker.ts:742-767` (`syncSleepMs` via `Atomics.wait`, polling
every 250ms up to a 5s SIGTERM deadline, then SIGKILL).
**Description.** After a crash with a live orphan (the exact scenario R1
exists for, DESIGN §5.4), the next session start freezes the main process for
up to ~5 seconds per orphan while the kill ladder polls — the TUI is unresponsive
for the whole window. DESIGN §5.4 R1 documents the ladder and the
"never silent" notification, but the synchronous/blocking character is
undocumented (not in AGENTS.md gotchas either).
**Recommendation.** Make the orphan kill async: stamp `interrupted` + notify
immediately, run the ladder on `setTimeout`, notify "killed N orphan(s)" on
completion. Or at least document the expected freeze in DESIGN §5.4 R1.

### A6 — minor — `plan-store` depends on `worker`, and generic OS/git helpers live inside the runner module
**Location.** `plan-store.ts:18-27` (imports `extractReport`,
`gitChangedSinceSha`, `isPidAlive`, `killProcessLadder`, `readProcStartTime`,
`recordGitState`, `runGit` from `worker.ts`); `worker.ts:709-890` (git state
helpers + process-liveness helpers inside the "worker runner" module).
**Description.** This is the layering DESIGN §13.9 explicitly defers ("the
plan-store→worker import layering is pragmatic rather than clean"), so it is
intentional-but-accepted rather than an oversight. The root cause is that
`worker.ts` is a kitchen-sink module: transport + stream parsing + guards +
report extraction + process liveness + git bookkeeping. Consequently the
persistence/recovery layer (the lowest-trust module — it runs on *every*
session start) imports the runner, and recovery orchestration (R1–R4 backfill,
`plan-store.ts:226-305`) calls into runner internals.
**Recommendation.** Split `worker.ts` into `transport.ts` (interface +
`RpcTransport` + `mapEventLine`/`parseMessageEnd`), `worker.ts` (`runWorker` +
guards + `extractReport`), `proc.ts` (pid/`/proc`/kill ladder), and `git.ts`
(`runGit`, `recordGitState`, `gitChangedSinceSha`, `taskGitDelta`,
`capDiffstat`, `gitStatusBlock`). The recovery scan would then depend on
`proc.ts` + `git.ts`, and the dependency graph becomes strictly downward.

### A7 — minor — pi session-file schema knowledge is duplicated across modules; two `sessionManager` APIs are undocumented pi internals
**Location.** `transcript.ts:50-115` (parses `entry.type === "message"`, roles
`assistant`/`toolResult`/`bashExecution`/`custom`); `plan-store.ts:457-482`
(`readLastAssistantText` re-parses the same JSONL message shape);
`worker.ts:284-367` (`mapEventLine`/`parseMessageEnd` parse the related RPC
message shape); undocumented internals: `conductor.ts:37-44`
(`ctx.sessionManager.buildContextEntries()`), `index.ts:96-99`
(`ctx.sessionManager.getSessionFile()`).
**Description.** The pi pin (DESIGN §13.1: "must be re-verified before bumping
the pin") means the re-verification surface on a bump spans three parsers in
three files, and the two `sessionManager` APIs are not listed in AGENTS.md's
"verified pi internals" gotcha (gotcha 7 covers `setActiveTools` and
`sendUserMessage` only). This is under-documentation of a real coupling, not a
design gap.
**Recommendation.** Consolidate session-JSONL parsing in one module (e.g.
`transcript.ts` also exports `lastAssistantText`), and add
`sessionManager.buildContextEntries()` / `sessionManager.getSessionFile()` to
the AGENTS.md internals list with pin-verification notes.

### A8 — minor — effective-budget precedence is computed in two places
**Location.** `index.ts:846` (dispatch: `param > profile > global`) and
`index.ts:304-308` (`executeTask` repeats the same chain via
`opts.overrides`); `config.ts:81-98` (`renderProfileTable` separately re-resolves
a profile's budget for display).
**Description.** The precedence rule "dispatch param > per-profile > global"
(DESIGN §1/§8.1) is implemented independently in the dispatch tool and in the
executor, and a third, display-only variant in `renderProfileTable`. They
agree today, but the rule is load-bearing for the LLM (the nudge/ceiling
thresholds derive from it) and a change in one place can silently diverge from
the others.
**Recommendation.** One pure, exported `resolveEffectiveBudget(params,
profileName, cfg)` next to `resolveWorkerModel` (`index.ts:184-224`), used by
both call sites and by the table renderer.

### A9 — minor — no cross-process protection on `plan.json` read-modify-write; heartbeat ticks rewrite the whole plan every 10s
**Location.** `plan-store.ts:193-199` (`updateTask` = in-memory patch + full
`savePlan`); `plan-store.ts:89-96` (atomic rename, no lock); `index.ts:325-328`
(heartbeat `setInterval` → `updateTask` every 10s); `index.ts:1162`
(`/delegation-test` creates an *unowned* plan: `createPlan("delegation test",
ctx.cwd, [])` — no `ownerSession`).
**Description.** Concurrency safety rests entirely on per-process invariants
(one active plan per session, §6.4; per-process `runningPlans` set,
`index.ts:71`). Two pi processes touching the same `plan.json` (possible via an
unowned dev plan, or a session file copied between machines) would interleave
read-modify-write cycles last-write-wins with no diagnostic. The `createPlan`
TOCTOU is documented as an accepted footgun (§13.9), but the general RMW cycle
and the write amplification (a liveness tick atomically rewrites the entire
plan — outlook, full task history — every 10s per running task) are not.
**Recommendation.** Minimum: document the single-writer invariant in DESIGN
§6.1. Better: move the heartbeat to a sidecar file (e.g.
`tasks/<id>/heartbeat` with mtime semantics) so `plan.json` is written only on
semantic changes; the recovery scan (`plan-store.ts:226-270`) already reads
`heartbeatAt` in one place. See Needs Decision.

### A10 — nit — `/delegation-test` plans are unowned and invisible to ownership-based recovery
**Location.** `index.ts:1162` (`createPlan("delegation test", ctx.cwd, [])`
without a session file); contrast `start_plan` (`index.ts:698` passes
`sf ?? undefined`).
**Description.** A dev plan left in `running` after a crash is recovered by the
heartbeat scan (status flip works) but can never be re-bound to a session via
`refreshOwnership` (`index.ts:101-104`, which matches on `ownerSession`), so it
sits in "recoverable plans" forever until deleted. Dev-only, low impact.
**Recommendation.** Pass the current session file to the dev `createPlan`, or
tag dev plans explicitly (e.g. a `dev: true` field or an `id` prefix) so the
recovery affordances can distinguish and skip them.

### A11 — nit — LLM-facing error strings cite internal documentation
**Location.** `index.ts:752` ("wait for it to finish (serial execution,
DESIGN.md §4)"), `index.ts:1144` (same pattern in the dev command).
**Description.** The conductor LLM has no knowledge of `DESIGN.md`; the
citation is noise in an otherwise precise error contract (the actionable
instruction is already there). Harmless, but it invites the LLM to reference the
document back to the user.
**Recommendation.** Drop the section citations from user/LLM-visible strings;
keep them in code comments.

### A12 — nit — the overlay reads report files directly from disk, bypassing the snapshot seam
**Location.** `ui.ts:524` (`fs.readFileSync(task.reportPath)` in `handleInput`
`r` key); the rest of the overlay's data flows through `PlanSnapshot`
(`ui.ts:370-384`) supplied by `getSnapshot` (`index.ts:536-552`).
**Description.** The overlay's data contract is otherwise clean (snapshot +
`sendFeedback` callback), but report/mission text is fetched by the component
itself from paths inside the snapshot — two data channels for one view. Makes
the component harder to test with a fake filesystem and couples it to
`plan.json`'s path conventions.
**Recommendation.** Move report reading into the snapshot provider (index.ts)
or add a `readReport(path)` callback to `PlanOverlayOptions`
(`ui.ts:423-430`).

### A13 — nit — `NUDGE_MESSAGE` is exported but consumed only by tests
**Location.** `worker.ts:78-83` (constant computed from `DEFAULT_CONFIG`);
consumed only in `test/guards.test.mjs` (import at its header).
**Description.** The live nudge is built per-run by `nudgeMessage(usage,
budget)` (`worker.ts:72-76`); the exported constant is a "reference nudge"
for tests. Fine as a test fixture, but exporting it from the module surface
suggests a production hook that doesn't exist.
**Recommendation.** Either document it as a test fixture in the comment, or
move the fixture into the test.

---

## What's done well

1. **Genuinely injectable transport, exploited by the tests.** `WorkerTransport`
   (`worker.ts:57-66`) + `RunWorkerOptions.transport` (`worker.ts:434`) mean the
   entire guard state machine — nudge latch, hard-ceiling graceful stop, turn
   cap, loop detector, user-abort priority — is unit-tested against a fake
   with no process and no LLM (`test/guards.test.mjs:117-531`). This is the
   seam that makes the no-LLM suite approach work.
2. **UI behind clean seams.** `ui.ts` imports neither `worker.ts` nor
   `plan-store.ts`; it renders from `PlanSnapshot` (`ui.ts:370-384`),
   `RunningInfo`, structural `PlanOverlayTui`/`PlanOverlayTheme` interfaces
   (`ui.ts:386-430`), and one `sendFeedback` callback — and every function is a
   safe no-op outside TUI (`ui.ts:1-10`, `setPlanWidget` guard). The 1056-line
   file stays a single responsibility (rendering) with pure, exported helpers
   (`staleOutlookMarkers` `:192`, `planSummaryText` `:214`) that the suites
   test directly.
3. **Disk as single source of truth, atomically.** `atomicWrite` temp+rename
   (`plan-store.ts:89-96`); `getActivePlan()` reloads from disk on every call
   (`index.ts:73-77`) instead of caching, so in-memory state is a pointer
   (`activePlanId`) plus ephemeral live buffers (`overlayState`, capped at 400
   lines, `index.ts:83-91`) — the in-memory/disk divergence surface is small by
   construction, and the overlay re-reads through the snapshot every 500ms
   (`ui.ts:461-469`).
4. **Idempotent, additive crash recovery.** `recoverStalePlans` acts only on
   `status === "running"` (`plan-store.ts:226-270`), so re-scans are no-ops;
   the orphan kill double-checks pid *and* `/proc` starttime (PID-reuse-proof,
   `plan-store.ts:246-256`); R1–R5 backfills are additive-only fields on the
   task record (DESIGN §5.4, Appendix A) so old plans recover unchanged;
   backfill "must never break the scan" (`plan-store.ts:278-305`).
5. **Pure, exported decision functions.** `resolveWorkerModel` with a
   structural `ResolveWorkerModelCtx` (`index.ts:129-224`),
   `pickFeedbackDeliverAs` (`index.ts:228-232`), `mapEventLine`/`parseMessageEnd`
   (`worker.ts:284-367`), `extractReport` (`worker.ts:676-707`),
   `transcriptLines` (`transcript.ts:50-115`) — the 4 no-LLM suites test exactly
   these, with no pi harness required.
6. **The LLM-facing contract is explicit and self-consistent.** Actionable
   errors with recovery hints ("No active plan in this session — call
   start_plan first", unknown-profile errors enumerate available profiles
   `index.ts:194-199`), a next-step nudge in every tool result
   (`index.ts:440-444`), the outlook echo for self-correction against
   observed local-model field-dropping (`index.ts:648-656`; DESIGN §8.2/§13.6),
   and graceful-finish/over-budget semantics surfaced in result text, tool row,
   and widget consistently.
7. **Every process spawn path schedules its own reap.** RPC abort → 10s
   SIGTERM → 15s SIGKILL (`worker.ts:250-271`), settle reap backstop
   (`worker.ts:164-175`), and the orphan ladder SIGTERM → 5s → SIGKILL
   (`worker.ts:751-767`) — no lifecycle path can leave a zombie worker
   unmanaged, which is what makes §5.4 handoffs trustworthy.
8. **Deliberate, documented KV-cache discipline.** All five tools are
   always-active so the request prefix (and local-model KV cache) never
   invalidates mid-session (DESIGN §8.1; `index.ts:617-619`); `sendUserMessage`
   deliverAs choices are a pure, tested function (`index.ts:228-232`,
   AGENTS.md gotcha 7).

---

## Needs Decision

- **A2 — where the profile table lives.** Moving the table from the static
  tool description into per-result echoes costs a few hundred tokens on every
  `start_plan`/`dispatch_task` result but makes the LLM-facing contract
  per-repo and always current; keeping it in the description keeps the prefix
  lean but stays global-only (contradicting DESIGN §8.1's "live" wording).
  Needs a deliberate choice, not just a fix.
- **A9 — plan.json concurrency & heartbeat write amplification.** Options with
  different trade-offs: (a) document the single-writer invariant only (zero
  change), (b) add a lockfile to `savePlan` (robustness, small complexity), or
  (c) move the 10s heartbeat to a sidecar file (changes the state layout —
  must stay back-compatible per the §5.4 additive-only rule). Worth an
  explicit decision before the pilot in DESIGN §12 exercises long runs.
