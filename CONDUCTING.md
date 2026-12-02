# Conducting a plan

Operator notes for the **conductor** session — the one that owns the plan and dispatches
workers. Design and rationale: `DESIGN.md` (§7.4 verification, §8.2 protocol, §5.5 review
gate). This file is about *running* a plan without shooting yourself; it was written after
one real plan hit all three of its own failure modes in a row — a task cut off mid-work by
the turn cap, a doc-vs-engine task-id mismatch, and a verification pass that cost more than
the work it checked.

The short version: **the tool reports what it observed, not what is true.** Every summary
field is a hint. Your own `git status`, the repo's own gate, and the task's report file on
disk are the evidence.

## Sizing

Set both budgets per task; do not accept the defaults reflexively. `maxTurns` default is
**120**, `contextBudgetTokens` default comes from config (131072 unless the repo or a
profile says otherwise; the worker is nudged at 75% and stops gracefully above the
ceiling).

Turn budgets are what bite on local models, where a trivial task runs in 15–30s — the
work is cheap, the *context* is not:

| Task shape | Turns | Notes |
|---|---|---|
| Scan / read-only research | 5–15 | usually better as `dispatch_scout` |
| Mechanical edit (rename, add a field, config key) | 15–25 | |
| Code + its tests, one file or two | 40–60 | |
| Code + tests + run the repo gate + fix fallout | 90–130 | the repo-gate run and its fallout are what cost the turns |
| Cross-cutting refactor with verification | 130+ | split it instead |

The context budget, not the turn cap, is the real cost governor: a 120-turn ceiling that
the context ceiling reaches first is harmless, while a turn cap that bites mid-work
destroys the report (§Failure playbook). If you cannot tell how big a task is, make the
mission narrower rather than raising the cap.

**Every user message at a decision point is weighed, not obeyed**: substantial direction
goes into the next mission or the outlook; trivial or off-plan asks you may handle
directly and note it.

## Task ids are dispatch order

`nextTaskId` assigns `t1, t2, …` **in the order tasks are dispatched** — never by outlook
position. (Mid-plan changes come in two tiers, and only the first keeps the plan: **Tier 1**
= the approach holds but the scope changed, so you edit the plan doc and re-open review;
**Tier 2** = the approach itself is infeasible, so you supersede the plan and start a fresh
one — `DESIGN.md` §5.5.) Drop or reorder an outlook item mid-plan (a Tier-1 scope change)
and the doc's numbered list and the engine's ids diverge permanently: the doc said "Task 4"
while the engine said `t5`.

So: after any Tier-1 change, edit the plan doc → `set_outlook(reReview: true)` →
re-read `plan_status` **before** dispatching, and refer to tasks by engine id
(`t5`), not by document position. Doc numbers are editorial; `tN` is the truth.

And you no longer have to hold the bridge in your head: `plan_status` prints an
`Outlook → tasks:` block (each `tN` paired with the outlook item it came from, `(nearest
match?)` when the title only approximately matches, `—` when nothing matches, and any
outlook item no task consumed listed last), and `final-report.md` carries the same list as
`## Outlook → tasks`. Read that instead of re-deriving the mapping from commit messages —
it is computed at render time, so nothing is ever written back into the hashed plan doc.

## Resume or re-run

- **Resume** (`resumeTaskId="t7"`) when the worker's own context is what you need: it
  explored for 80 turns, hit the cap or the budget, and re-deriving that state would cost
  the same again. The worker keeps its session and gets a WORKING STATE block
  (`prompts.ts resumePreambleLine`) with its last output and the git state — and, if the
  previous run was cut off without a report, an explicit warning that no handoff exists.
- **Re-run fresh** when the *mission* was wrong: a misunderstood scope, a missing
  constraint, a bad approach. Resuming a misunderstandings does not improve it.
- A `done` task is not resumable (the guard rejects it) — except one that ended
  `overBudget` or `overTurns`, which are both resumable with a fresh budget.

## Verifying a worker's result

A digest is a claim. Check it with the repo's own gates — for this repo,
`npm run check` (typecheck → lint → format → five suites → load check), and the crash drills only
when a worker touched worker/transport stop paths.

Do **not** trust the summary field alone:

- `changed files:` is a content-based **delta** against the task's baseline. When it is
  empty and `preDirtyCount > 0` it means *"this task changed nothing"*, not *"git shows
  nothing"* — the tree may be dirty from earlier tasks (workers never commit, so a dirty
  baseline is the normal state). If it says `unknown — … verify with git`, verify with git.
- `landed: +41 −3 in 2 files` (in the dispatch result, above the digest; `landed +N −M`
  in `plan_status`, `final-report.md` and a no-report digest) is **git-derived**, not the
  worker's claim: `git diff --numstat` against HEAD for paths that were clean at task start,
  against `/dev/null` for untracked ones, and `<preSha>..<postSha>` when HEAD moved.
  What it proves: bytes landed, and how many. What it does **not** prove: that they are
  *right* (a wrong change still counts), or that every path is attributed — a path already
  dirty at task start has no pre-image in the engine, so it is reported as
  `(+ N file(s) unattributable: dirty at task start, no pre-image)` and **never summed**.
  Under one-commit-per-task that set is empty and the numbers are exact; when it is not,
  the count is the honest limit, and `git diff` is still the arbiter. `binary/unmeasurable`
  means git refused to number the file — not that it changed zero lines.
- `✓ done` + `⚠ NO REPORT (cut off)` means there is **no conclusion** (§Failure playbook).
- `Digest (derived)` means the worker never wrote the report format; the text is its last
  words, not a summary.
- **Read the digest's last bullet first.** The report format mandates a final digest bullet,
  `caveat: <what you did not verify / could not check / what contradicts your claim>` or
  `caveat: none`. It is mandated *and* placed last because caps cut middle-out, so the tail
  survives. A digest ending `caveat: none` is a STRONGER claim than a digest with no caveat
  bullet at all (the worker affirmatively says it has no unverified ground; silence says
  nothing was asked), so it is the first line to read — and a missing bullet means the worker
  ignored the format, which downgrades everything above it. In the run that motivated this,
  two overturned audit claims both had their caveat somewhere in the report body and none of
  it on the supervision surface.

To verify **cheaply**, dispatch a verify task instead of doing it yourself:

```
dispatch_task(
  mission="VERIFY, DO NOT FIX. Read ~/.pi/plans/<id>/cumulative.diff (and cumulative.stat.txt
           for untracked paths). Run `npm run check` in <repo>. For each file in the diff,
           read the change and judge it against t7's mission: <criteria>. Report: what you
           ran, what you saw, verdict per criterion, and anything you would not merge.",
  verifies="t7",
  title="Verify t7",
)
```

The plan's `cumulative.diff` is the whole plan's working-tree delta vs where the plan
started, rewritten after every task (`DESIGN.md §7.4`) — but it is **capped** (middle-out,
1 MiB default), so if `cumulative.stat.txt` says `CAPPED`/`TRUNCATED` the artifact is NOT
the whole delta: verify against `git diff <baseline>` directly (the baseline sha is the
stat file's `baseline:` line). The stat file's covered-paths list names which changed
paths the cut removed — but if that list cannot tell you which files are missing (it is
itself capped, or a path says `yes (header present)` and you need its full body), do the
`git diff` regardless. `verifies="t7"` records the
relationship so `/plan`, `plan_status` and `final-report.md` show "t7 … verified by t9".
Nothing in the engine enforces "do not fix" — say it in the mission, and give the verifier
a mission whose success condition is a *judgement*, not an edit. If the verifier reports
a defect, dispatch a fix task; do not fix it yourself unless it is a one-liner (then note
it in the outlook).

**Name the criteria, and consider two verifiers.** `verifies` does not mean "run the tests";
it means "apply what this mission names". A gate command proves nothing about a deliverable
the gate cannot see — renamed identifiers still compile, rewritten comments still lint, prose
quality is invisible to `npm run check`. For those, put a rubric in the mission: what to
sample, what counts as a pass per site, and a threshold that fails the task. Two independent
verifiers with different lenses beat one thorough one — e.g. a *cold reader* (does every
changed sentence explain itself to someone with no project history?) and a *maintainer* (does
each claim still match the code?). In the run this guidance came from, the two lenses found
different defects, and the maintainer-lens one found the bug no test could: three comments
citing §7.5 for a convention that lives in §7.4.

Before `complete_plan`: read the cumulative diff yourself (`git diff <plan baseline>`),
run the gate, and resolve or explicitly defer **every** task's `Needs Decision` item —
`complete_plan` aggregates them, so a skipped one is visible in the final report. Read the
aggregated `## Caveats / could not verify` block **alongside** `## Open Issues / Needs
Decision` before completing: the two are printed next to each other on purpose. A Needs
Decision item is a question you must answer; a caveat is ground nobody checked, and a plan can
complete with every decision resolved while its last three tasks each quietly noted "the suite
was never run against the real server". `None` in that block is only reassuring if the digests
of the tasks that produced it also say `caveat: none`.

## Hand-offs and attachments

- Put hand-off content **in the report**, in a section (`## Open Issues / Needs Decision`
  or a final bullet of `## Summary`). Reports are capped on disk at `reportCapBytes`
  **middle-out** — head and tail kept, the elided middle named in the marker — so the
  tail survives, but a 40-line wall of prose in the middle will not.
- Prefer report **paths** over `attachReports` beyond a couple of reports: the total
  attach budget is `maxAttachedReportBytes` (~32 KB) and exceeding it *rejects the
  dispatch*, wasting the mission you just composed. A worker can read
  `~/.pi/plans/<id>/tasks/<id>/report.md` itself; that scales to a long plan.
- The mission is the worker's only reliable input at turn 0. Anything you know that can
  change the outcome — "biome's `useOptionalChain` autofix is unsafe, do not apply it
  blindly" — belongs in the mission, not in a later steer.

### Standing rules

Some knowledge is true for every remaining task and is not scope. That is what
`set_plan_notes` is for (DESIGN.md §6.1): it writes plan-lifetime **execution constraints**
into `Plan.notes`, and every later mission carries them in a `STANDING RULES` block above its
`MISSION` (capped middle-out at 2 KiB). One write replaces the habit of retyping the same
paragraph into each mission — which fails exactly once per plan, at the task nobody re-typed
it for. The two archetypes:

- **How to locate an edit.** "Locate sites by surrounding TEXT, never by line number: the
  numbering drifted in an earlier pass." A worker given a stale line number edits the wrong
  paragraph and its report still reads green.
- **Teardown of processes you spawn.** "Before reporting, kill every process you started and
  prove it with `pgrep`." In the run this came from, one task skipped that and a leaked
  interpreter ate ~4 core-hours fighting the inference server — a constraint that existed
  only in the conductor's head.

The rule of thumb: **if it is true for every remaining task and is not scope, it is a standing
rule; if a human should approve it, it is the plan doc** (a doc edit re-arms the review gate,
which is the correct cost for a change of intent). Standing rules are `HOW` to work, never
`WHAT` to build: they cannot touch the gate, budgets, or acceptance criteria, and a rule that
only one task needs belongs in that task's mission instead. Keep the whole set inside the
4 KiB write cap — when it outgrows 2 KiB the injected copy starts losing its middle.

## Steering a running task

Once a worker is live, `steer_worker` can still reach it (DESIGN.md §7.5). Use it when the
news is worth a round-trip *now*: you spotted a doomed approach in the live view, a
constraint turned out to be different, or the scope of the running task just got smaller.
It is not a chat channel — a note arrives labelled `[conductor note, turn N]`, says it
changes neither the acceptance criteria nor the budgets, and is recorded on the task
(`steered ×N` in `plan_status`, sources and turn numbers in `final-report.md`, and the task's
`report.md` opens with an `Executor note — mid-task steering` line above the worker's text,
so the fact is visible even to someone reading that file alone).

- **One note, one reason.** Say the thing and stop. A worker reading a note every turn does
  less work and its transcript stops being evidence of what it could do unaided — which is
  the thing you are evaluating on the first runs of a new repo.
- **Don't steer what you should have written.** If the correction is generic (how to run the
  gate, which files are off-limits), the mission was thin: fix the mission template, not
  the run.
- **A note cannot rescue an over-budget task, and nothing here cancels one.** If it is
  wandering, Esc cancels and you re-dispatch narrower; if it is out of turns, the handoff
  path (§Failure playbook) applies — steering after the cap is just noise on a closing file.
- **The human has the same channel** (`/plan` live view, `n`), labelled `[operator note]`, and
  it holds ~1500 characters — enough for a correction with its reason, so they can say it in
  their own words. If they instead ask you to pass something on, **quote them inside the note**
  (`[user says]: …`): a relay that arrives as your own discovery destroys the only signal a
  reader has about who said what. If a note of that kind appears, treat it as user input at
  your next decision point — it outranks your guess, and it is not you.

## Failure playbook

| Result | What it means | Move |
|---|---|---|
| `✗ failed (context_budget_exceeded)` | hit the hard ceiling, partial report | re-dispatch with `contextBudgetTokens` **+50–100k** AND a narrower mission — never the same budget unchanged; resume only if its exploration was good |
| `✓ done (over budget)` | finished above the ceiling | accept, or resume for the last mile with a bigger ceiling |
| `✓ done (over turns)` | cap reached, handoff attempted | the result also prints `handoff report after 12.3s` — that number is the window's measured cost, not decoration: near the ceiling means the grace is too short (or pointless, if paired with NO REPORT), well under it means 45s has slack. If `⚠ NO REPORT` → no conclusion: check `git diff`, then resume (fresh turn budget) or re-dispatch narrower. `no report: interrupted at turn N of M` in the digest is the executor's record, not the worker's claim |
| `Digest (derived — worker omitted ### Digest)` | it stopped without writing the format | treat as unverified; check the report file on disk |
| `changed files: none` with a dirty tree | this task genuinely changed nothing (or the delta is `unknown`) | read the report; verify with git |
| `✗ … ⚠ NO REPORT` but `landed: +41 −3 in 2 files` | the worker was cut off mid-sentence **after** writing real changes | the landed line is git's answer, not the worker's — trust it over the last-words quote, read the diff, commit or resume |
| `✗ failed (loop_detected)` | ≥5 identical consecutive tool calls | the mission let it wander: sharpen the target and the stop condition |
| `↷ cancelled (aborted)` | you Esc'd it | resume if its partial report has usable work |
| `spawn_failed` | the worker could not start | model/profile/endpoint problem, not a task problem |
| task left `running` after a crash | orphaned executor | the startup recovery scan interrupts it after the 30s heartbeat grace (`plan_status` shows it); re-dispatch or resume |

## What the plan doc is for

The doc of record (`.pi/plan-review/<id>.md`, mirrored into the plan dir) is what the human
approves; `dispatch_task` stays blocked while its review is pending, and drift after
approval re-arms the gate at the next dispatch. Consequences:

- Put the intent **in the doc**, not only in chat: outlook items with `detail` and a
  pre-drafted `mission` render into it (mission capped middle-out at 2 KiB), so what the
  human approves is what the worker will be told.
- When they ask for changes: targeted edits to the doc, then `/planreview resubmit` (or
  `set_outlook(reReview: true)` if the scope moved). Do not rewrite an approved doc wholesale.
- A resubmit re-arms the gate on the doc's **new** hash; approving binds the bytes that
  exist at approval time. Formatting-only repair of an approved doc still needs a
  resubmit + re-approval — that is intended, not a papercut to work around.
- **An appendix that records evidence or output is not intent.** An adjudication table, a
  drift list, per-chapter notes, a pasted transcript: keep those in the plan's `artifacts/`
  dir and link them by path from the doc. An appendix that records **intent** belongs in the
  doc and should re-arm the gate — that is the gate working. Either way the drift message now
  says which `##` sections were touched (`What changed: +4/−0 lines; new "## Appendix" only;
  no change under "# Goal", "## Steps"`), so the cost of appending is visible without reading
  the doc — and the human hears about the re-arm the moment it happens (a warning
  notification + a `⏸ review pending` widget), not when the conductor reports a rejected
  dispatch. Classification is commentary: an appendix-only drift still hard-blocks until a
  human re-approves.
- It is also the durable home for **things only you currently know**. Your context is
  persisted and resumable (pi keeps your session file and each worker's), so nothing is
  lost — but re-deriving it costs what you already paid, and a worker can never read it at
  all. Anything a *later* task must know belongs in the doc, in that item's `mission`, or in
  a report path you hand forward.

## Sequencing and multi-site invariants

A **multi-site invariant** is a set of locations that must move together: a file rename plus
the paths and goal strings inside it, a section renumbering plus every inbound `§` reference,
a config key plus its docs and its test fixture. The failure mode is not that a worker is
lazy — it is that each task is locally correct and the *set* is nobody's job, so N correct
edits compose into one wrong result. That is how this repo acquired a comment citing the
wrong section number: the renumbering task and the comment-rewriting task were both right.

What to do when you discover one:

1. **Write the set down where a worker can read it** — the plan doc, or the mission text of
   the item that owns it. Enumerate the sites; do not describe the category.
2. **Give the set one owner.** Either one task changes all of it, or a task changes it and a
   later sweep task verifies completeness with the exact grep. Splitting it across tasks with
   no verifier is how pieces go missing.
3. **Sequence to avoid it.** Settle names, numbering and shared conventions *before* the
   passes that write prose against them. A rename that lands at t7 means t2–t6 each wrote
   text that had to be rewritten; the doc you are paying to polish twice is the cost of the
   ordering.
4. **A done task is not closed.** When a later task invalidates a fact an earlier one relied
   on, re-run or resume that earlier task instead of repairing its output in three places
   yourself — a repair you do in conductor context is invisible to the next worker, and it
   leaves the earlier task's report describing work the tree no longer contains.

**An audit's line numbers are a snapshot, not a contract.** Audits emit positions; later
edits move them; fixers chase stale lines and edit the wrong paragraph while their report
still reads green. Locate by **text**: a fix mission quotes the exact phrase
(`rg -n "<exact phrase>"`) and re-locates before editing, never a line number. Ask the audit
side too — audit missions should report **locators, not positions** (a quoted phrase plus
the heading path it sits under), which is the cheaper fix and makes the audit's claims
re-checkable after the file moves. And when you compose a fix task that follows an audit
task, say in the mission that the files may have moved since the audit and roughly how many
edits have landed on them since — the worker cannot see the audit's date.

Related: `dispatch_scout` is the cheap way to *find* these before committing to an order — a
blast-radius or cross-reference audit is exactly an inventory-shaped scout mission, and its
report lands on disk where later missions can cite it.

## Commit discipline

Commits are the conductor's job and its decision. Two rules of thumb:

- **One commit per task beats one at the end.** When a defect turns up in task 4's work,
  bisecting and reverting both require that task's work to be separable. A single tidy
  22-file commit is easy to read and impossible to attribute.
- **Checkpoint before any task that renames or renumbers** text other tasks have touched. If
  it goes wrong, you want a tree to return to that is not the one it broke.

Workers never commit, and the reason is mechanical rather than disciplinary: they share your
working tree, so their commits would interleave with yours and be unattributable. Any future
design that gives a worker commit rights needs its own tree first (`DESIGN.md §13`, per-task
worktrees) — and note that such a design also reopens the per-task-delta story, because
`worker.ts` treats a dirty baseline as normal (which is why the delta is content-hashed) and
`cumulative.diff` is computed against a single baseline in a single tree.
- **Check drift before you compose a mission:** `plan_status` prints the gate state —
  `⏸ pending`, `✓ approved, doc unchanged`, or `⚠ DOC DRIFTED since approval (+4/−0 lines;
  new "## Appendix" only; no change under "# Goal", "## Steps", +1 more): dispatch will
  re-arm the gate` — from a pure re-hash of the doc, no dispatch required to find out. The
  parenthetical tells you whether there is anything to read before you approve it; it never
  changes what blocks, and a plan approved before the baseline was recorded just says
  `no detail available (approved bytes not recorded)`.
- Step numbers in the doc are editorial; engine task ids (`tN`) are assigned in dispatch
  order. The rendered doc says so, and `CONDUCTING.md` → "Task ids are dispatch order"
  explains what to re-read after a scope change.
