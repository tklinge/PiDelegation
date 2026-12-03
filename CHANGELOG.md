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
  *installed* pi's own types) and Biome lint (`npm run lint`) gates; `npm run
  check` chains
  typecheck → lint → format → the five no-LLM test suites → the extension load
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

### Fixes from running the tool on its own repository (2026-11-27)

Found by running the extension against this repo with itself in charge.

- **The outlook's intent never reached the human who approves the plan.** In a real plan,
  9 of 10 outlook items carried only `title`, because the item schema was
  `Union([String, Object])` and pi renders a union as its one-line description — the
  object branch, and with it `detail`/`mission`, was invisible in the prompt, so guessing
  the string form lost those fields with no error and no hint. The plan-of-record doc then
  showed the reviewer a checklist of titles while the real intent sat unseen in
  `plan.json`. Now the schema offers the **object form only** (title + profile/detail/
  mission visible to the model); bare strings are still accepted and **normalized** to
  `{ title }` by the new `plan-store.normalizeOutlook` (used by `createPlan`/`setOutlook`/
  both tool handlers — stored outlook is always objects, blank items/fields dropped); the
  review doc renders `- mission: …` (middle-out cap 2 KiB, one line, never re-flowed) as
  does the doc parser (`- mission:` sub-line → `mission`); the echo marks under-supplied
  items `(title only)`. `/plan`'s Epic view already rendered detail+mission; the Outlook
  pane stays a one-line list by design (§12.6).
- **The middle-out report cap had a hole for single-line text** (found while testing the
  above): one long line fell back to a head-only cut — the exact tail this cap exists to
  protect was thrown away, and its marker embedded a newline. Single-line text is now
  capped middle-out by code-point walk (never splits a surrogate pair); only a budget too
  small for any head+tail cut falls back to the head cut.
- **Doc drift was discovered at the worst moment**: only inside a
  `dispatch_task` rejection, after the mission had been composed. `plan_status` now prints
  the gate state from a pure re-hash of the doc of record — `⏸ pending`, `✓ approved, doc
  unchanged`, `⚠ DOC DRIFTED since approval: dispatch will re-arm the gate`, or `✓ approved
  — ⚠ plan doc NOT READABLE` — via one shared detector (`reviewDriftCheck`) used by both
  the gate and the status view, so they cannot disagree and the status view never mutates.
  Also in this item: `set_outlook` bumps `plan.version` only when the normalized outlook
  actually changes (an identical re-set no longer churns the `reviewed@vN, now vM`
  indicator; a REORDER still does — the list is ordered and the human approved an order),
  and the rendered plan doc now states that step numbers are editorial while `tN` ids come
  from dispatch order (the divergence a plan hits as soon as outlook items are dropped or
  reordered). Verified NOT a defect: the
  `/plan` `a` double-press affordance (§12.10). Flagged, not fixed: the mirror fallback in
  `reviewDocAbs()` (§12.10).
- **The conductor had no operational guidance** — the three operator
  mistakes that motivated this file each traced to a fact that existed nowhere a conductor
  would read it. New **`CONDUCTING.md`** (ships in the tarball, linked from README and
  AGENTS.md): sizing table (mechanical edit 15–25 turns · code+tests 40–60 ·
  code+tests+verification 90–130 · split anything past 130), *task ids are dispatch
  order* (why a Tier-1 scope change makes doc numbers and `tN` diverge, and what to
  re-read before dispatching), the resume-vs-re-run rule, the verify pattern with a
  copyable mission template (`verifies=` + `cumulative.diff` + the repo's gate),
  hand-off/attachment etiquette, and a failure playbook keyed to the exact result lines
  (`over budget`, `over turns` + `⚠ NO REPORT`, `Digest (derived)`, `changed files:
  none`, `loop_detected`, `spawn_failed`, orphaned `running`). Also: a terse **Operating
  discipline** bullet in the injected protocol (`conductor.ts`) — measured cost +~290
  tokens on a ~1.57k-token block, documented in §8.2 along with the fact that the old
  "~700–800 tokens" figure understated it; and the operational numbers moved into the
  tool descriptions an operator actually reads mid-task (`maxTurns` now states the
  default, the sizing bands and what a cut-off task is recorded as; `resumeTaskId` says
  it carries the worker's session and when that is the right move; `attachReports`
  already stated the cap and the path alternative).
- **Independent verification had no cheap entry point** (revised per the maintainer's
  decision: criteria stay the conductor's). A verify worker had to re-derive the
  plan's state from raw git, so the operator re-ran `npm run check` repeatedly instead.
  Now: every task settle refreshes `~/.pi/plans/<id>/cumulative.diff` — working tree vs
  the plan's baseline sha, gitignored paths out, **untracked paths named** in the
  `cumulative.stat.txt` sidecar (which also carries the diffstat, baseline and any
  truncation) — computed read-only (`worker.ts cumulativeState`: no stash, no index
  writes) and capped middle-out by the new `cumulativeDiffCapBytes`. Plus the
  **verify convention**: `dispatch_task(verifies="t7")` records that this task's job was
  to check t7 (validated before creation: unknown id or a running target rejects), and
  both directions render in `/plan`, `plan_status`, the dispatch result and
  `final-report.md` ("t1 … verified by t3"). No engine behavior is attached — the
  verifier is an ordinary worker with a "verify, do not fix" mission (§7.4).
- **A cut-off task could report success with a mid-sentence "digest"** (and the turn cap
  made that routine). The default `maxTurns` was 60 — sized for toy tasks, while
  three of ten real tasks needed ~90–130 and were cut at 62; and the turn-cap stop
  asked for a handoff report and sent the rpc `abort` in the same breath, which
  cancels the very turn the handoff would be written in, so the report almost never
  arrived. The result was a `✓ done (over turns)` header over a digest of *"Now I'll
  make the edits. Batch 1: …"*. Now: default `maxTurns` **120**; a turn-cap stop
  steers for the handoff and then leaves the worker alone for `handoffGraceMs`
  (default 45s, kill-laddered) instead of aborting the turn; and a cap stop with no
  report format becomes `done` + `overTurns` + **`reportMissing`**, with the digest
  replaced by an explicit `no report: interrupted at turn N of M …` record, a
  `# ⚠ No worker report` header on the on-disk report, `⚠ NO REPORT (cut off)` in the
  result header, `⚠ no-report` in the plan doc/overlay, and a resume preamble that
  tells the next worker no handoff exists (DESIGN.md §5.2, §6.2).
- **Report truncation deleted the most actionable part.** Reports were capped
  head-only at `reportCapBytes`, so the sections a conductor and a human reviewer
  act on — `## Open Issues / Needs Decision`, hand-off notes for the next task —
  were the first thing to go (three reports came out byte-identical at the cap,
  each minus exactly that, and the plan's last task had to reconstruct the
  missing content from the code). `capToBytes` is now **middle-out**: ~70% head
  (`### Digest` + Summary) plus the trailing lines, cut on line boundaries, with a
  marker that names the elided section headings
  (`… [middle truncated: 24627 bytes removed; 2 section(s) elided: "Verification",
  "Notes"]`). The same policy applies to a capped digest. Attachments: the
  over-budget rejection now names the way out (pass report **paths** — workers
  read `~/.pi/plans/<id>/tasks/<id>/report.md`), and `attachReports`' description
  states both caps and that alternative up front (DESIGN.md §6.2, §11).

- **`changedFiles` could report "none" for real edits (silent, misleading).**
  The per-task delta compared *porcelain path presence* before vs after, so any
  file already dirty when the task started was excluded from its delta even when
  the worker rewrote it — and because workers never commit, a dirty baseline is
  the normal state of a multi-task plan. The delta is now **content-based**
  (`taskFileDelta`): dirty paths are content-hashed in both snapshots, so a
  rewrite of a pre-dirty file counts, untouched pre-existing dirt does not, a
  mid-task commit is picked up from the HEAD move, and the task record carries
  `preDirtyCount` so an empty list reads as "this task changed nothing" rather
  than "git shows nothing". The dispatch result, plan doc and overlay say it in
  words instead of printing a bare `none` (DESIGN.md §10).
- **A running task could not be corrected.** The engine had steering (the RPC `steer`
  frame the budget and turn nudges ride), but nothing outside `runWorker()` could reach
  it: a correction spotted mid-run had to wait for the task to end and cost a
  re-dispatch — and the operator watching the live view, the one person positioned to
  catch a doomed approach early, had **no input at all**. New
  **`steer_worker`** tool (always-active, like the rest) injects one note into the live
  worker; `/plan`'s live view takes **`n`** for the same channel from the human side.
  Both frame what the worker sees — `[conductor note, turn N]` / `[operator note, turn
  N]` plus a line stating the note changes neither the acceptance criteria nor the
  budgets — because worker output is untrusted text and the input boundary has to stay
  visible in the transcript; a human note is never labelled `conductor`. Both record it:
  `Task.steerings` (timestamp, source, turn, text, `human: true` for the human path)
  shows up as `steered ×N` in `plan_status` and the dispatch result, and in
  `final-report.md` with sources and turn numbers, so "it did that itself" stays
  distinguishable from "it was told at turn 12". The sender is registered per
  `planId/taskId` for the lifetime of the run and revoked in its `finally`, so a
  `running` task with no live stdin is a **refusal with a reason**, never a silent drop.
  Steering is information, not authority: it cannot touch budgets, the review gate, or
  criteria, and it does not cancel (Esc does). The injected protocol gains one bullet
  (~730 chars, ~180 tokens on a ~1.66k-token block — measured, §8.2), whose last
  sentence exists to stop the failure mode this feature invites: coaching a worker every
  turn. `CONDUCTING.md` has the operator half (DESIGN.md §7.5).
- **The composer cap forced notes through the conductor's voice.** A mid-flight correction
  with its reason in it does not fit in 400 characters, so the human's realistic move was to
  ask the conductor to pass it on — and that note arrives labelled `[conductor note]`, which
  is the one thing the labelling exists to prevent. The composer now caps at `NOTE_DRAFT_MAX`
  (1500) — a paragraph fits, a mission does not — and the relay path is fixed at the source
  instead of by growing the UI: a protocol clause and a `steer_worker` guideline require the
  user's words to be quoted inside a relayed note (`[user says]: …`) rather than flattened
  into the conductor's own framing (§7.5, AGENTS.md → "Mid-task steering goes through the worker's stdin";
  the whole injected protocol block re-measured at ~6.9k chars / ≈1.7k tokens, and the single
  steering bullet alone at ~945 chars — two different measurements, not two accounts of one)
  [this figure is superseded — see the 2026-11-29 entry, which cites the table-independent
  body length; the table-substituted number drifts with profile descriptions]
- **`handoffGraceMs` was a guess, and nothing in the output could prove it right or wrong.**
  A turn-cap stop asked for a handoff report and waited, but neither the wait nor its outcome
  was recorded, so "is 45s enough for a real model?" had no answer. The worker now times the
  window (`handoffMs`: handoff request → run settled) and one shared formatter (`handoffLabel`)
  prints it wherever a capped task is shown — dispatch result, completion line, `final-report.md`
  — as `handoff report after 12.3s` or `handoff window 45.0s with no report`. Read across runs
  it separates the two failure modes the old output conflated: a value at the ceiling **with**
  `reportMissing` means more seconds would not have helped (the model was not going to write a
  report); a value well under it means the window has slack and could shrink (§5.2,
  CONDUCTING.md playbook).
- **A steered task's own report said nothing about being steered.** The notes were in
  `plan.json`, `plan_status` and `final-report.md`, but `report.md` — the file the `/plan`
  pager shows and the one a human opens by hand, with no `plan.json` beside it — read as if
  every course change had been the worker's idea. It now opens with one executor-labelled
  line (`> **Executor note — mid-task steering:** 2 note(s) reached this worker while it ran:
  conductor@turn 12 "…"; operator@turn 31 "…"`), deliberately ABOVE the body and never inside
  it: the body is the worker's claim about its work, and the whole point of the labels is that
  input from outside is visible (§7.5).

- **The gate could hash a file the human never sees** (found re-reading the mirror-flagged
  drift item above).
  `reviewDocAbs()` fell back to the plan-dir mirror when the repo doc of record was missing,
  and **both** readers resolve through it — the gate's `reviewDriftCheck` *and*
  `manualApproveReview`. So with the repo doc deleted, an approval bound **the mirror's
  bytes**: a file no editor shows the human, re-synced only at `start_plan`/`resubmit`, hence
  possibly older than what they last read — flatly contradicting §5.5's promise that approval
  re-reads the doc of record — while drift compared that same stale copy instead of reporting
  "unreadable". `reviewDocAbs()` now resolves `plan.review.file` and nothing else, and
  "unreadable" is a case in every direction rather than a silent pass: approval refused (as
  before), `plan_status` prints `⚠ plan doc NOT READABLE` (as before), and a **hard-gate
  dispatch re-arms and refuses** just as it does on drift — recording `contentHash: null`
  ("no bytes to hash", deliberately distinct from "changed") in the evidence log and naming
  the mirror as *not* the doc of record in the error, so the restore path is obvious. The
  mirror keeps the only job its name implies: pointing workers at the plan
  (`planContext.planDocPath`). Tests assert the strictness from three directions — the
  mirror does not rescue a missing doc, drift still names the mirror, and dispatch refuses
  when only the mirror exists (§5.5, §12.10).

- **Dev gate broken on the managed pi install layout.** The pi/jiti locator only
  understood a plain global npm install; `npm run check` could not start under
  `~/.pi/agent/install/releases/<ver>/`. One shared locator
  (`findPiInstalls()` in `test/helpers/harness.mjs`) now resolves both layouts —
  and `scripts/typecheck.mjs` imports it instead of keeping a second copy.
- **Worker spawn could recurse into the host process.** `getPiInvocation()`
  treated `process.argv[1]` as the pi CLI whenever it existed; that holds only
  inside pi, so a test harness (or an SDK embedder) spawned *itself* as the
  worker — `test/tools.test.mjs` fork-bombed this way. The fast path now
  requires a path inside `@earendil-works/pi-coding-agent`, else `pi` on PATH.

- **A drift re-arm blocked with no information and told nobody.** Appending a
  non-binding appendix to an approved plan of record produced the same hard block as
  rewriting the plan's intent — correct, and information-free: the human had to open the
  doc to learn whether anything was worth reading, and heard about the re-arm only when
  the conductor reported a rejected dispatch. Every approval now persists the bytes it
  bound (`~/.pi/plans/<id>/approved-doc.md`, `plan.review.approvedBytesPath`, capped at
  256 KiB) and `classifyDocDrift` (`review.ts`, pure) describes a detected drift against
  them — line counts, which headings were touched, additions-only-in-new-sections,
  whitespace-only — printed in the `dispatch_task` block message, in `plan_status`, in
  `/planreview status`, and in a new `warning` notification fired at the re-arm itself on
  all three re-arm paths (the widget is repainted too, which a drift re-arm used to leave
  saying `review ✓` against its own toast). What this is NOT: hash-projection over
  "binding" sections, or a conductor-triggered re-approval — the party the gate exists to
  hold does not get to classify what is binding. The verdict is still `sha256(live doc)
  vs contentHash`; the baseline is never hashed and read by nothing that decides (§5.5,
  §12.10); a plan with no baseline (approved before this, or over the cap) blocks
  identically and says `no detail available (approved bytes not recorded)` — asserted by
  `drift-decision-identical-with-and-without-baseline`, with the bytes-file-cannot-satisfy-
  the-gate half in `baseline-does-not-rescue-approval` / `-dispatch`.

### Conductor protocol and tool descriptions (2026-11-29)

Prose-only changes from a self-audit of a 10-task plan, which asked what the
injected guidance was steering the conductor toward and found four phrasings
that narrowed correct behavior. No logic, no schema change.

- **"your own context is disposable" was false**, and its falsity was the point:
  pi persists both transcripts (the conductor's session file, and each worker's
  `session.jsonl`, which is what a resume replays), so nothing is lost — the real
  cost is re-deriving state you did not write down. Reworded to say that, and
  paired with a **new `Multi-site invariants` bullet**: when N sites must change
  together (a rename plus its goal strings and lock paths, a renumbering plus its
  inbound references), the set belongs on disk — plan doc or mission — because
  workers cannot see the conductor's reasoning and nobody owns the set until it is
  named. Also states that a done task is not closed, and that renames/numbering
  should be sequenced before prose passes. This is the root cause of the run's only
  escaped defect (three comments citing §7.5 for the verify convention, §7.4).
- **"do trivial, cross-cutting, or verification work directly" pushed the wrong
  way on its middle term.** Work spanning many files is expensive *in conductor
  context* (read every site) and cheap for a worker, so "it touches many files"
  is an argument for dispatching; "how should this be divided" is the conductor's
  call. The gate sentence it displaced is restored verbatim — the gate gates start
  time, never direct work. Rule 3 now gives a concrete test: if editing it yourself
  means reading more than a screenful, dispatch it.
- **`resumeTaskId` was described as failure recovery only**, so its second use was
  invisible: interrogating a *successful* worker for the command it ran or the line
  it read, instead of the conductor re-reading that file in its own context. Added,
  with the limit stated — retrieval works, but asking a model to justify its own
  past judgment produces a retrofit.
- **`verifies:` was defined as "runs the repo's own gate commands"** — code-shaped,
  which made rubric-shaped review unimaginable. Now: applies whatever criteria the
  mission names (gate commands, a scored rubric with a pass threshold, a
  reading-lens review).
- **`dispatch_scout` was framed as "quick lookups"**, which excluded the case that
  mattered: an audit or inventory whose report later tasks should read while
  nothing changes. Description and `promptGuidelines` broadened; the protocol now
  says to carry its report path into following missions.
- **Commit guidance said *whether*, not *when*.** Now states the preference for
  one commit per task (a defect is bisectable only if the work is separable) and
  why workers never commit — they share the conductor's working tree, so their
  commits would interleave and be unattributable. That reason is also the stated
  precondition for ever granting a worker commit rights (§13, per-task worktrees).
- **Protocol size, re-measured and made citable.** Body: **7542 chars** (was
  6275); the 4-profile example table adds 1065, giving **8609 chars ≈ 2.15k
  tokens**. Net **+1267 chars (+~320 tokens/request)** — above this file's own
  "roughly neutral" target, disclosed rather than rounded away; the additions buy
  two failures this run actually paid for. The figure is now cited as the body
  length, because the table-substituted number moves whenever someone rewords a
  profile description (§8.2).

### Fixes from running the tool on its own repository (2026-12-01)

Found by a second self-run — a 19-task plan of which this batch is the
follow-up. Each entry names the failure the run actually paid for.

- **A plan's working output died with the box.** Every durable thing a worker
  produced — audit tables, measurement scripts, draft harnesses — went to `/tmp`,
  because the worker requirements said so, while the 1.5 KB digest that summarized
  it survived in `plan.json`. A 19-task run therefore kept its conclusions and lost
  its evidence. Now `ensureTaskDir` creates `~/.pi/plans/<id>/artifacts/<tN>/` (0700)
  per task, the mission spells the path out to the worker, a non-empty dir is listed
  in the dispatch result (name + size, depth-1, cap 20, stat-only), and
  `final-report.md` aggregates it under `## Artifacts` — which also answers why the
  artifacts are not in `cumulative.diff`: they are output, not the tree delta.
  Scouts (`dispatch_scout`) copy their `report.md` into the **active** plan's
  `artifacts/scout-<n>-<slug>/`, so a probe's findings belong to the plan that asked
  for them instead of to an anonymous scratch plan nobody will open again (§7.4).
- **A resumed task was invisible in both directions, and a resumed failure was
  counted as still open.** A `t16 → t17` resume left no trace in `plan.json`, so
  `complete_plan`'s `⚠ N task(s) ended in a non-done state` counted t16 as open work
  while t17 had already closed it, and nothing showed which task superseded which.
  `Task.resumedFrom`/`resumedBy` are now set at dispatch and back-patched onto the
  predecessor inside the same `savePlanMerged` write (so they reach `plan.json`), and
  the completion warning splits **genuinely open** from **closed by resume
  (`t16→t17`)**; the rule never follows a chain, so a task whose successor is itself
  unresolved still counts — the split cannot undercount. Same batch: the outlook
  mapping the conductor had been re-deriving from commit messages is now a read-only
  `Outlook → tasks:` block in `plan_status` and `## Outlook → tasks` in
  `final-report.md` (exact match, `(nearest match?)`, unmapped `—`, and any outlook
  item no task consumed listed last). Nothing is stamped into the hashed plan-of-record
  doc — the map is computed at render time, so it cannot re-arm the review gate (§6.1).
- **A task that landed real work looked like it landed nothing.** When the
  mid-run diff listing came back empty there was no way to distinguish "this task
  changed nothing" from "this task changed things the listing could not see"; the run
  ended with a task that stopped at 45/45 turns with 41 insertions in the tree while
  its last words read *"Now let me make the edits."* `taskFileDelta` now carries
  git-derived `numstat[]` per path plus an `unattributable[]` list, and
  `Task.landed` renders `landed: +41 −3 in 2 files` above the digest, inside the
  NO-REPORT digest, in `plan_status` and in `final-report.md`. Read-only git
  throughout (no `-w`, no `add -N`, no index or stash write). The honesty boundary is
  the part that matters: a path already dirty at task start has no pre-image in the
  engine, so it is listed as `unattributable` and **never summed** — under
  one-commit-per-task the set is empty and the numbers are exact; when it is not, the
  count is the honest limit and `git diff` stays the arbiter (§10).
- **Worker uncertainty existed nowhere the supervision surface showed.** Reports
  carried caveats in their prose; nothing aggregated them, and the run had two audit
  claims overturned on exactly that gap — in both, the caveat was somewhere in the
  body and none of it was on the surface a human read. `REPORT_FORMAT` now mandates
  `caveat: <what you did not verify / could not check / what contradicts your claim>`
  as the digest's **last** bullet and `## Caveats / could not verify` as the report's
  last section, with `caveatsInReport`/`aggregateCaveats` printing them in
  `final-report.md` beside `## Open Issues / Needs Decision`. The mandate is placement,
  not size: `capToBytes` cuts the middle and protects the tail, so requiring caveats
  LAST puts them in the region a cap hit preserves — which is why no cap was raised.
  A digest ending `caveat: none` is a stronger claim than one with no bullet at all
  (§6.2, CONDUCTING.md → "Verifying a worker's result").
- **The same paragraph was retyped into every mission, and was dropped once.**
  Two facts were true for every remaining task of the run — locate by text not line
  number (the numbering had drifted), and kill what you spawn before reporting. One
  late mission omitted the second and a leaked interpreter ate ~4 core-hours fighting
  the inference server. New 8th always-active tool **`set_plan_notes`** writes
  plan-lifetime `Plan.notes`; every later mission carries them in a `STANDING RULES`
  block **above** its `MISSION` (write rejected >4096 B, injection capped 2048 B
  middle-out), they are echoed in `plan_status` and `final-report.md` so the durable
  record shows what every worker was told, and scouts inherit them under an active
  plan. Standing rules are `HOW` to work, never `WHAT` to build: they cannot touch
  budgets, the review gate, or acceptance criteria. Injected-protocol body cost:
  **7542 → 7693 chars (+151, ~38 tokens/request)**, both quoting sites updated (§6.1,
  §8.2).
- **A scout was invisible, and its findings had no home.** `dispatch_scout` had **zero recorded
  uses** on this machine (35 plan dirs, `grep '"goal": "scout:"'` → 0; a scout writes its scratch
  plan before the worker spawns, so zero dirs means zero dispatches) while its registration text
  cost ~440 tokens per request — and an operator had nothing to look at: no widget line, no
  notification, no `plan_status` entry, nothing in `ui.ts`. The sharp edge: a scout that wanders
  shows no line and no budget while it burns the same inference server an approved plan is queued
  behind. It now sets the widget (`⏳ scout <slug> — running Ns · ctx …`, updated on the same
  2s cadence as `dispatch_task`, handed back to the active plan's line — or cleared — in the
  existing `finally`) and notifies at start and finish (`info`, `warning` on a non-`done`
  status), with `scout` in the wording so it is never mistaken for a plan task. `plan_status`
  gained a **Recent scouts for this repo** block (≤5, newest first, realpath-matched, a corrupt
  `plan.json` skipped silently — the block is absent when empty): a previous scout's report being
  *findable* is what turns a throwaway probe into a reusable input. The protocol's Scout bullet
  swapped its category list for a trigger (*before writing a mission whose first steps are
  "find / where / which files / how many", scout it and put its report path in the missions that
  follow — the audit is not the task's first 30 turns*); body **7693 → 7678 chars (−15, ~−4
  tokens/request)**, both quoting sites updated (§8.2). Measure-or-delete now sits in §13 with
  the one-liner and the release as decision point. **Fix, same area:** the scout → active-plan
  artifact copy did not check that the plan's repo matched the scout's cwd, so a scout run in
  repo B was copied into a plan belonging to repo A; the copy now requires the realpath match and
  says so in the result text when it skips, because the recent-scouts list, the artifacts listing
  and `final-report.md` must agree about which plan a scout belongs to (§7.4).
- **Two facts the engine knew, the overlay did not show.** The `/plan` overlay is what a
  human actually reads during a run, and it had no place for either of them. `Task.landed`
  (git-derived, §10) reached the dispatch result, `plan_status` and `final-report.md` but not
  a single overlay line, so the operator's own view of a finished task still said only
  turns and ctx; and `Plan.notes` standing rules (§8.1 `set_plan_notes`) were injected into
  every mission, echoed by `plan_status`, printed in the final report — and visible nowhere
  the operator would look, which is a rule they will contradict. The compact landed form
  (`landed +41 −3 in 2 files`, the same `landedSummary(t, true)` the tool result uses — no
  second renderer) now rides the main task row **and** the `p` Epic task log; the Epic line is
  the canonical one, because it carries the whole disclosure (`+ 1 file unattributable: dirty
  at task start`) that an 80-column row clips under the existing meta drop order. The honest
  half is the **absence**: a `plan.json` predating the field, or a no-git run, renders no
  landed text anywhere — `landed nothing` is the measured-zero form and a different claim
  (§9.2, `test/overlay.test.mjs` §12). Standing rules render in the `p` Epic view under a
  `STANDING RULES (plan-lifetime — carried into every later mission…)` header, capped at 600 B
  with a `shown capped at 600 B` line and the engine's own middle-out marker inside the text
  (the last rule survives the cut), and **absent entirely when `notes` is unset**. No new key,
  no new modal, no engine change — rendering only.
- **The `Outlook → tasks` map was confidently wrong, which is worse than no map.** It matched
  exact normalized titles, else a substring either way — and a live 10-task run mapped **6 of 10**,
  every miss a re-title at dispatch (`the outlook→task map` vs `outlook→task map`, `landed diffstat +
  standing rules` vs `landed + standing rules`, `Feasibility map for the gate drift change` vs
  `Gate drift-classification feasibility map` — word order). Each miss rendered `—` **and** then put
  its outlook item in the "(no task yet)" list, so the conductor was told in the same breath that the
  work both did not exist and was still outstanding. Matching is now TIERED: exact after
  normalization (casefold, punctuation/arrows stripped, bare `the/a/an` dropped, compared as tokens)
  → **mission overlap** (an outlook item's pre-drafted `mission` against the mission actually
  dispatched: a contiguous shared distinctive run, or high containment over distinctive vocabulary)
  → thresholded title-token containment. Mission text is its own tier, ahead of title fuzz, because
  the protocol tells the conductor to reuse/adapt the pre-drafted mission — a re-titled dispatch is
  routine, a rewritten mission is not, so it is the stronger link; thin mission text (under 8
  distinctive tokens — "verify, do not fix") links nothing. Both non-exact tiers keep the existing
  `(nearest match?)` label, so the output shape is unchanged (exact / `(nearest match?)` / `—` plus
  unconsumed items); `via` is exposed on the returned entries for tests, never rendered. Matching
  stays **non-exclusive** — a resume chain legitimately maps two tasks to one item, which is why the
  exact-vs-fuzz ordering is enforced per task and NOT across tasks (the cross-task version of that
  guard mis-marks resumed successors; t2 removed it for exactly that reason). An item matched by any
  tier is no longer listed as unconsumed (§6.1, §8.1; `test/tools.test.mjs` → "Outlook map matcher
  tiers": the four real pairs, both failure directions — a fuzzy tier that matches anything is the
  new failure mode — and an exact match beating a fuzzier competitor).
- **The verification artifact quietly contained half the delta.** `cumulative.diff` — the one
  file `CONDUCTING.md` names as a verifier's input — is capped middle-out, and its old 256 KiB
  default swallowed README, RELEASING and every test file but one's tail on a doc/test-heavy
  self-run plan (~1.6k of 3.6k insertions elided) while `cumulative.stat.txt` disclosed only the
  byte count, never *which files* vanished — so the next verifier reads a half-delta as complete,
  which is worse than having no artifact. Three-part fix: default cap raised to **1 MiB**
  (`DEFAULT_CONFIG.cumulativeDiffCapBytes`, types.ts); when a cut *does* happen the stat file now
  lists every changed path with a `covered by cumulative.diff: yes/no` marker (capped at 200
  paths, and saying so when capped) plus a "verify against `git diff <baseline>`" instruction;
  and `CONDUCTING.md` → "Verifying a worker's result" tells the operator to fall back to the
  git diff whenever the stat file says truncated or cannot name what is missing (§7.4;
  `test/tools.test.mjs` → `cumulative-truncated-stat-names-elided-paths`).

### Code quality pass (2026-12-02)

An in-repo audit of the checks themselves — what the gate actually enforces,
what the docs claim it enforces, and what the typechecker was configured to
see. Executed as a plan against this repo; every number below was measured
before and after, not asserted.

- **The formatter went from "off, permanently" to enabled and gated.**
  `biome.json` now carries `formatter: { enabled: true, indentStyle: "tab",
  lineWidth: 180 }` — the house settings, not Biome's defaults: at 80 columns
  enabling would have churned 14,065 lines (3,187 extension `.ts` + 10,878
  `test/**/*.mjs`); at tabs/180 the real churn was 15 files, +2,277/−1,278
  (extension `.ts` 693 lines, `test/**/*.mjs` 2,862). New `npm run format`
  (`biome format`) and `npm run format:write` scripts; `format` is chained
  into `npm run check`, now typecheck → lint → format → the five suites →
  load check. `assist` stays off deliberately (organizeImports is churn
  without correctness gain); the linter is untouched (`recommended` + the one
  `style/useTemplate: "off"` exception). Verified before enabling, not
  assumed: the whole battery ran green over a formatted clone, no test reads
  extension source text or asserts whitespace-sensitive prompt text, and
  post-format PASS counts were identical to pre-format. The honest cost at
  180 cols: single-statement guard bodies collapse onto the condition line and
  long template literals wrap — string values stay byte-identical and the
  output is stable. The format commit carries nothing else, honoring the
  standing rule (AGENTS.md → "The formatter is enabled").
- **`noUncheckedIndexedAccess` adopted, with the bill paid up front.**
  `strict` alone reported 0 errors; the flag reported 64, collapsing to 26
  distinct index reads across 7 files — fixed in 59 insertions / 33 deletions
  with **zero** `!` assertions, zero casts on index reads, zero
  `@ts-expect-error`. Declined, with the reasons recorded so the question is
  not re-litigated from zero: `exactOptionalPropertyTypes` (46 sites) and
  `noPropertyAccessFromIndexSignature` (115 sites) — shape noise, no bug class
  behind either.
- **Coverage filled on four surfaces** (+266 checks there, 950 → 1,216 overall
  for the coverage tasks; the plan's final total is 1,217, the extra check
  being the child-ran guard added when the two toothless checks below were
  rebuilt — every figure here is a `PASS`-line count run from an archive of the
  named commit, not a diff stat): the plan-store surface in **tools** (583→663,
  +513 lines, `7708307`), the worker's git and JSONL edges in **guards**
  (125→159, +314, `8c2538c`), the ui formatters and widget lines in **overlay**
  (94→208, +463, `64a2ee3`), and the protocol/notes/config helpers back in
  **tools** (663→701, +292, `5e8ad5e`); review 130 and transcript 18 unchanged.
  (The first version of this bullet had the first two of those four swapped.)
- **Two toothless checks rebuilt** (the independent verifier's finding: a test
  that cannot fail is worse than no test).
  `rungit-nongit-no-stderr-leak` and its
  `rungit-teeth-check-guarded-vs-unguarded` control spied on the **parent's**
  `process.stderr.write`, which is not the channel AGENTS.md → "Git noise in
  non-repo dirs" is about: `runGit` must keep git's `fatal: not a git
  repository` off fd 2, and an inherited child writes to the descriptor, past
  any JS-level hook — with `runGit`'s `stdio[2]` flipped to `"inherit"` the
  `fatal:` reached the terminal 7× and both checks still PASSed. They now drive
  the real `runGit` in a child process (`test/helpers/rungit-child.mjs`) whose
  fd 2 the parent captures, with the unguarded call as a same-spawn control on
  that channel and a `rungit-nongit-child-ran` guard so an empty capture can
  never pass by absence; the same flip now FAILs both checks (scratch clone,
  suite exit 1). `biome lint` is back to **0 findings** from the 4 this plan's
  own tests introduced (3 from `8c2538c`, 1 from `64a2ee3`) — the gate could
  not see them, because plain `biome lint` exits 0 on warnings and 2 of the 4
  were info-level, which even `--error-on-warnings` ignores. Cleared without
  suppression: two declaration-free section blocks removed and
  `Object.prototype.hasOwnProperty.call` → `Object.hasOwn`; no new
  `biome-ignore`, no rule turned off. guards 159 → 160 (the `+1` is
  `rungit-nongit-child-ran`, which is what makes an empty capture impossible to
  pass by absence).
- **Lint severity is now configured so the gate cannot miss findings again.**
  `lint` runs `biome lint --error-on-warnings`, and `style.noNonNullAssertion`
  is escalated to `error` in `biome.json` (zero findings today, so it costs
  nothing and makes the plan's zero-`!` guarantee enforced rather than
  instructed). Reproduced on the rule that actually slipped: `noPrototypeBuiltins`
  at warn → bare `biome lint` exits **0**, with the flag exits **1**. Escalation
  is per-rule on purpose: a group-level severity (`"complexity": "error"`)
  enables every rule in the group, not the recommended subset, and measured 146
  findings here. Info-level findings remain invisible to the gate, so the new
  rule is fix-or-escalate in the same commit whenever one appears.
- **Fixed: `/delegation-test --resume <planId>:tN` never selected a task.** The
  pattern was `^--resume\s+(\S+)(?::(t\d+))?$`; `\S+` is greedy and the whole
  token is non-space, so it swallowed `:tN` and the task group never bound — the
  input parsed as a plan id ending in `:t2` and failed to load, while the usage
  line advertised the form. Group 1 is now `[^\s:]+`, which encodes the actual
  invariant (plan ids are `YYYYMMDD-HHMMSS-<slug>`, no colons) instead of relying
  on backtracking. Bounded blast radius: the real `dispatch_task(resumeTaskId)`
  path passes a structured tool argument and never touches this parser, so
  production resume was always fine — only the dev command was broken. Found by
  reading the `index.ts` tail comment-by-comment, not by a failure report: the
  reason it survived is that `/delegation-test` argument parsing had **no tests
  at all**, so the parser is now an exported pure function
  (`parseDelegationTestResume`) with 18 direct checks covering the task form, the
  plan-only form, whitespace, malformed suffixes (`:9`, `:tx`, `:`, `:T2`), and
  every non-resume input that must fall through as a mission rather than error.
  Teeth verified by reverting the pattern in a scratch clone: 8 checks FAIL and
  the suite exits 1. tools 701 → 719, so the battery stands at 1,235 checks.
- **23 wrong comments fixed in the extension** — stale section cites, comments
  describing behavior the code no longer has, and citations pointing at the
  wrong mechanism.
- **Documentation accuracy pass.** The formatter decision, the `check`
  composition, and the `tsconfig.json` settings were each described — wrongly,
  in some places still quoting the pre-adoption tree — across `AGENTS.md`,
  `README.md`, `DESIGN.md`, `CONDUCTING.md`, `RELEASING.md` and this file; all
  six now state the same truth, including the stale "~8.3k churn of ~6.5k
  lines" figures (the tree is 8,598 extension TS lines + 11,192 test `.mjs`
  lines). `README.md` → Contributing now says "run `npm run format:write`"
  instead of "there is no formatter — match the surrounding file", which had
  become advice that produces a failing gate. (Both tree-size figures are
  snapshots taken for that pass: 8,598 extension TS lines, 11,192 test `.mjs`
  lines — the latter is 11,284 now that `test/helpers/rungit-child.mjs` has
  landed, which is exactly why no check depends on them.)
