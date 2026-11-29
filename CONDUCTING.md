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
`npm run check` (typecheck → lint → five suites → load check), and the crash drills only
when a worker touched worker/transport stop paths.

Do **not** trust the summary field alone:

- `changed files:` is a content-based **delta** against the task's baseline. When it is
  empty and `preDirtyCount > 0` it means *"this task changed nothing"*, not *"git shows
  nothing"* — the tree may be dirty from earlier tasks (workers never commit, so a dirty
  baseline is the normal state). If it says `unknown — … verify with git`, verify with git.
- `✓ done` + `⚠ NO REPORT (cut off)` means there is **no conclusion** (§Failure playbook).
- `Digest (derived)` means the worker never wrote the report format; the text is its last
  words, not a summary.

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
started, rewritten after every task (`DESIGN.md §7.4`); `verifies="t7"` records the
relationship so `/plan`, `plan_status` and `final-report.md` show "t7 … verified by t9".
Nothing in the engine enforces "do not fix" — say it in the mission, and give the verifier
a mission whose success condition is a *judgement*, not an edit. If the verifier reports
a defect, dispatch a fix task; do not fix it yourself unless it is a one-liner (then note
it in the outlook).

Before `complete_plan`: read the cumulative diff yourself (`git diff <plan baseline>`),
run the gate, and resolve or explicitly defer **every** task's `Needs Decision` item —
`complete_plan` aggregates them, so a skipped one is visible in the final report.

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
- **Check drift before you compose a mission:** `plan_status` prints the gate state —
  `⏸ pending`, `✓ approved, doc unchanged`, or `⚠ DOC DRIFTED since approval: dispatch will
  re-arm the gate` — from a pure re-hash of the doc, no dispatch required to find out.
- Step numbers in the doc are editorial; engine task ids (`tN`) are assigned in dispatch
  order. The rendered doc says so, and `CONDUCTING.md` → "Task ids are dispatch order"
  explains what to re-read after a scope change.
