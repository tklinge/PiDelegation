# PiDelegation — Design

A pi extension for **conductor-driven, serial subagent delegation** optimized for
**local LLM inference**.

> Status: specification of the shipped extension. See `README.md` for orientation.

---

## 1. Goals

1. **Keep every LLM context small.** Local 27B-class models slow down as context grows.
   Each worker starts fresh with a narrow mission and bounded inputs; a single-budget
   context watchdog: one-shot nudge at 75% of the effective budget (live ⚠ + steering
   message asking the worker to wrap up), and a hard safety ceiling equal to the
   effective budget (graceful abort above it — a task that still produced a valid final
   report is recorded `done` + `overBudget`). Default: 131_072 tokens (≈ half the 262k
   window of typical local models). Override chain: dispatch param > per-profile setting
   > global default. A profile can carry its own budget; legacy `contextWarnTokens` configs
   are silently ignored (unknown key).
2. **Keep the conductor's context small.** The main session (the conductor) sees only
   ~1.5KB digests per task, never worker transcripts. Plan truth lives on disk, so a
   compacted — or entirely new — conductor session can still continue the plan. What does
   *not* survive is reasoning that was never written down: the sessions are persisted and
   resumable, so nothing is lost, but re-deriving it costs what was already paid, and a
   worker can never read it at all. Hence the discipline the protocol asks for: knowledge a
   later task needs belongs in the plan doc, a mission, or a report path.
3. **Reactive planning, no upfront DAG.** The conductor writes one mission at a time,
   after seeing every prior report. A soft "outlook" list provides progress insight
   (`n done / m planned`) and re-briefing, but is advisory, not a contract.
4. **Easy handoffs.** Server crash, machine reboot, or session loss → trivial resume.
   All state is on disk; every worker keeps its own pi session file; task execution is
   idempotent with explicit statuses.
5. **Local-model focus.** No cloud assumptions. Guardrails for small-model failure modes
   (loops, drift, malformed reports). Specialist local models (e.g. a VLM for OCR) slot in
   later via per-agent model overrides.

### Non-goals (v1)

- Parallel task execution (machine runs one agent at a time). *Serial is a configuration,
  not an architecture limit — see §13.*
- Reading a running worker's state while it runs (in-flight `get_state`). Mid-task
  *input* is not a non-goal: `steer_worker` and the `/plan` live-view composer ship (§7.5).
- Recursively self-planning workers (the conductor refines via new dispatches instead).
- Auto-commit policy (the conductor decides commits; §10).
- Multi-plan concurrency (one active plan per session; §6.4).

## 2. Prior art (what we studied and why we build)

| Project | Take |
|---|---|
| `examples/extensions/subagent` (bundled) | Spawn-based worker pattern, JSON-mode stream parsing, rendering. **Reused as the worker-runner base pattern.** |
| `pi-conductor` (npm, pre-release) | Closest conceptual cousin: LLM orchestrator + `handoff` envelope + visit caps + resumable runs. We borrow **visit/turn caps** and **structured handoff enforcement**; we differ in reactive missions (vs manifest roles), conductor-in-main-session, and context (not USD) budgets. |
| `@mjasnikovs/pi-task` (AGPL) | "Built for local LLMs": **loop detector, failure classifier, retry-with-sharper-emphasis** — borrowed as concepts (not code). |
| `pi-squad` | DAG + parallel + independent **review gate** + digest-with-overflow-to-file. We borrow the review-gate idea for `complete_plan`; its DAG core is exactly what we deliberately dropped. |
| `pi-subagents-j0k3r` | Polished worker machinery incl. live steering; no plan level. Reference point for our own mid-task steering (§7.5). |

**Our differentiators:** context budgeting as an enforced first-class quantity;
reactive soft-outlook execution; conductor = the user's main session; recovery artifacts
in `~/.pi/plans/`.

A survey of the pi-package ecosystem (plan/todo/subagent/multi-model
packages) before building reinforced the same conclusion: none of them combined reactive
missions, an enforced context budget, and a conductor that is the user's own session —
the three things this extension is.

## 3. Core concepts

| Term | Meaning |
|---|---|
| **Conductor** | The user's main pi session. It plans incrementally, dispatches tasks, reads digests, decides commits, and talks to the user. No hidden orchestrator process. |
| **Worker** | A short-lived `pi --mode rpc` subprocess with a fresh (or resumed) session, a narrow mission, bounded attached context, default coding tools, and a mandated report format. Dumb: it cannot affect the plan. |
| **Plan** | A record in `~/.pi/plans/<plan-id>/`: goal, target repo, growing task log, advisory outlook, final report. The single source of truth. |
| **Task** | One dispatched worker run: `running → done | failed | cancelled | interrupted`. Each task keeps a report file, its worker session file, and git-state bookkeeping. |
| **Report** | Worker's final structured message (cap 8KB), saved to disk. Injected (in full) into tasks the conductor explicitly attaches it to. |
| **Digest** | ≤1.5KB section of the report (`### Digest`). The only per-task content that enters conductor context. |
| **Outlook** | Advisory ordered list of intended-but-undispatched tasks. Items are bare strings (back-compat) OR objects `{title, profile?, detail?, mission?}` — the "Epic sub-task" shape: `profile` = intended model profile, `detail` = 1–3 sentences of what/why, `mission` = optional pre-drafted mission, which is **advisory** — the conductor reuses/adapts it at dispatch (§8.2). Drives the progress UI and re-briefing; freely editable; not a contract. |

## 4. Architecture

```
                        ┌────────────────────────────────────────────┐
                        │  MAIN PI SESSION  (cwd: anywhere)          │
 user ⇄ chat/steer/esc ⇄│  conductor LLM  +  delegation extension    │
                        │    tools: start_plan, dispatch_task,       │
                        │          dispatch_scout, set_outlook,      │
                        │          set_plan_notes, complete_plan,    │
                        │          plan_status, steer_worker         │
                        │          (all eight: §8.1)                 │
                        │    UI: widget · /plan overlay · tool rows  │
                        └───────────────┬────────────────────────────┘
                                        │ spawn (one at a time)
                                        │ `pi --mode rpc --session <task session file>`
                                        ▼
                        ┌────────────────────────────────────────────┐
                        │  WORKER SUBPROCESS  (cwd: target repo)     │
                        │  fresh session · narrow mission            │
                        │  attached reports · watchdog · turn cap    │
                        └───────────────┬────────────────────────────┘
                                        │ writes
                                        ▼
        ~/.pi/plans/<plan-id>/
          plan.json            goal, repo, outlook, task log (atomic writes)
          tasks/t<n>/report.md worker report (≤8KB, `### Digest` first)
          tasks/t<n>/session.jsonl   worker's pi session (resume-in-place)
          artifacts/<tN>/      durable non-report output (what a later task reads)
          artifacts/scout-<n>-<slug>-<id>/  scout report + scratch artifacts, copied into the active plan
          approved-doc.md      bytes the review approval bound (drift baseline, §5.5)
          final-report.md    written by complete_plan
```

- **Serial guarantee:** the executor refuses a second `dispatch_task` while one is running.
- **Abort propagation:** Esc in the main session aborts the running tool call → the tool's
  `ctx.signal` fires → RPC `abort` (graceful) → 10s SIGTERM → 15s SIGKILL on the worker.
- **User messages while a worker runs** queue as steering and reach the conductor at the
  next decision point (task boundary) — native pi message-queue semantics, zero extra code.

## 5. Lifecycle

### 5.1 Normal flow

```
user: "Let's do a polish pass over this book repo"
  → conductor: start_plan(goal, outlook=[...~20 titles...])        [plan.json created]
  → conductor: dispatch_task(t: "Scan & refresh conventions", mission=...)
       executor: record preSha → spawn worker → stream live → watchdog
       worker:  works in repo → final message = report
       executor: extract digest, record git state/usage/peak-ctx → return digest to conductor
  → conductor: (reads digest, user may interject at any boundary)
       dispatch_task(t: "Polish chapter02", attachReports=["t1"], mission=...)
       ... repeat, with set_outlook() as reality diverges ...
  → conductor: independently verifies (diff review, repo checks)    [review gate]
  → conductor: complete_plan(summary)  → final-report.md, plan = complete
```

### 5.2 Failure & retry

- Worker exits non-zero / LLM error → `failed` (+`failureReason`). Conductor decides:
  retry fresh (mission may be sharpened), retry with `resumeTaskId` (see below),
  re-scope, or drop from outlook.
- `context_budget_exceeded`, `loop_detected` → `failed` with that reason and a
  **partial report** (last assistant text + git state) so the conductor can split the task
  or continue it with a follow-up mission referencing the partial report.
- `max_turns` → graceful checkpoint: with a valid report → `done` + `overTurns` (resumable
  via `resumeTaskId` with a fresh turn budget); text but no report format → `done` +
  `overTurns` + `reportMissing` (the digest is the executor's interruption record, not a
  conclusion); no text at all → `failed` with that reason.
- No automatic retries — retry policy is the conductor's (it has the context to judge).

### 5.3 Task continuation

`dispatch_task(resumeTaskId="t7")` spawns a new worker with `--session <t7 session file>`
and a WORKING STATE continuation block on top of the resume's **new** mission (not the
original one): a per-status line (previous status: interrupted / done+overBudget /
done+overTurns — the last with a fresh turn budget; and when the resumed task has
`reportMissing`, a variant that states no report exists and re-establishing state from the
repo comes first), the task's last output before
stopping, a session-restored (or fresh-re-run) note, and any uncommitted git changes
(prompts.ts `resumePreambleLine` + working-state assembly). The worker remembers its own prior work. Default for failed tasks is **fresh
re-run**; resume is available for tasks that made substantial progress, including
`done` + `overBudget` and `done` + `overTurns` tasks (the continuation worker gets a
fresh context/turn budget — counters reset per dispatch).

The resume also records the **back-link**: the new task gets `resumedFrom: "t7"` and t7 is
back-patched `resumedBy: "t8"` (§6.1). Without it a reader of `final-report.md` sees
`t16 ✗ max_turns` and `t17 ✓` as two unrelated events and the plan looks riskier than it
was; `complete_plan` uses the link to count t16 as `closed by resume` instead of open (§8.1).

### 5.4 Crash recovery (handoffs)

1. On `session_start` (any session) the extension scans `~/.pi/plans/*/plan.json` for
   non-terminal plans and tasks stuck in `running` → marks them `interrupted`, notifies
   the user (once, non-blocking).
2. `/plan` lists recoverable plans (any repo). With an active plan it opens the overlay.
3. A **new** conductor session re-briefs via `plan_status`: goal, repo, task log with
   digests, outlook, git state of the repo — fully reconstructable from disk.
4. The interrupted task is resumed (5.3) or re-run; the tree's uncommitted deltas are
   surfaced in the task record and in the next mission preamble.
5. A server (LLM backend) crash is indistinguishable from a worker error → same path.

**Power-failure / interruption resilience.** The list
above assumes the pi harness itself is alive. After a *sudden death of the main process*
(power loss, `kill -9`) the following interruption-resilience measures apply — all
additive-only to the state format
(old plans without the new fields recover exactly as before):

- **Orphaned-worker kill.** `executeTask` records the worker's `pid` +
  `/proc/<pid>/stat` field 22 (starttime) in the task record at spawn. The recovery scan,
  for a stale-`running` task (missing/stale heartbeat — the grace logic still
  `continue`s on a fresh heartbeat, preserving the cross-session fix), KILLS the
  orphaned worker (SIGTERM → ~5s → SIGKILL — a shorter ladder than a user abort, which is 10s SIGTERM / 15s SIGKILL) **only when
  its pid is alive AND its starttime matches** (defeats PID reuse); absent pid or
  mismatch → no kill (back-compat). The scan then notifies "killed N orphan worker
  process(es)" — the decision is never silent. Platform nuance: a pi worker whose stdout
  is a pipe to its (dead) conductor dies of EPIPE/SIGPIPE on its next stdout write, so an
  orphan's natural life is bounded by its next event emit (and pi's RPC mode additionally
  exits when its stdin closes — the conductor's pipe — so an orphan normally dies within a
  second of the crash); the orphan-kill path covers the case
  where it is still alive at scan time (e.g. blocked in a long bash command).
  *v1-accepted nuances of the orphan kill:* (a) the orphan kill runs **synchronously** inside the
  session-start scan — each orphaned worker can freeze the TUI up to ~5s (SIGTERM,
  poll liveness ~250ms, then SIGKILL); (b) kills are **pid-only** (gated on pid +
  starttime), so a worker's *grandchildren* (e.g. a long `sleep` inside a bash step)
  are NOT killed — they are residue until they finish on their own; process-group kill
  is deferred; (c) on a starttime **mismatch** (PID reuse) the scan still stamps the
  task `interrupted` (record-keeping) but does not kill.
- **Worker session-file sanitization.** Before any `resumeTaskId` spawn,
  `sanitizeSessionFile` drops trailing corrupt JSONL lines from the worker session file
  (warns with bytes dropped) — a power cut mid-append can't poison the resumed session.
- **Partial-report backfill.** When the scan stamps `interrupted`, it extracts the
  last assistant text from the worker session file and writes a partial `report.md`
  (marked *recovered*) + derived digest — same shape as the guard-abort partial reports,
  so the `plan_status` re-brief looks identical regardless of *how* the task died.
- **Git-state backfill.** The scan records postSha / `git status --porcelain` /
  changedFiles-vs-preSha on the interrupted task (fields previously written only at task
  end), so the next dispatch's WORKING STATE preamble is complete after a power loss.
- **Conductor-kill crash drill.** `test/scripts/crash-drill-conductor-only.sh`: dispatch a paced task
  (`sleep` inside each step, so the crash lands mid-step) → `kill -9` the **conductor**
  only → a fresh session on the same session file runs the recovery scan, which marks the
  task `interrupted` and backfills the partial report and git state, and the conductor then
  resumes it with `resumeTaskId` and completes the plan — no redo (`drill.txt` exactly
  lines 1..300, and the resumed worker reuses the first worker's session file). The kill is
  gated to a fresh pacing-sleep window (the drill refuses to kill outside it), and a flock
  plus a pgrep preflight keep it single-instance per scratch dir. Note what it does and does
  not prove on a pi whose RPC mode exits on stdin close: the worker is already dead when the
  scan runs, so the assertions cover stale-`running` detection past the grace window,
  interruption marking, both backfills and the resume — not the live-orphan kill (which the
  tools suite exercises directly on a real throwaway process).

### 5.5 Human review cycle

The plan of record is a **markdown document** rendered deterministically from the
plan (goal, outlook, ground rules) — or supplied by the user via
`start_plan(planFile=…)`. One document, one gate, two approval paths plus a replay
shortcut (`/plan` key `a`, headless `/planreview approve`, and prior-evidence replay
when a doc hash was already approved this session):

- **Approval binds bytes; dispatch re-checks them.** `plan.review = { status, file,
  contentHash, approvedAt, reviewedVersion }`; `dispatch_task` throws while
  `status === "pending"`. Approval **re-reads the doc of record and records its
  sha256** (`applyApprovalEvidence` in `review.ts` — pure, hashing only; the caller
  does the I/O), so what the human approved is what was on disk at approval time and
  one approval closes the gate whatever re-armed it. Inheriting the stored hash — the
  earlier behavior — made the human approve bytes the gate had never seen: the next
  dispatch drifted again, and the block message's own instruction could not be
  followed. There are no bytes to approve when the doc is unreadable, so that
  approval is **refused** (gate stays pending, the notification names the path);
  re-approving unchanged bytes is a no-op that keeps the original `approvedAt`.
  The teeth are at dispatch: the doc of record is re-verified **on every
  `dispatch_task`** against that *approved-at* hash, so an edit made after approval
  re-arms the gate (hard mode blocks with a clear error; advisory warns and
  proceeds). `/planreview show|resubmit` hash the
  repo doc of record (`plan.review.file`) and `resubmit` re-syncs that
  mirror from the doc of record.
- **One file is ever read.** `reviewDocAbs()` resolves `plan.review.file` and nothing else;
  the plan-dir `~/.pi/plans/<id>/plan.md` is a **worker-facing mirror**, never an approval
  source. It used to be a fallback for a missing repo doc, which was not cosmetic: both
  readers resolve through this one function, so a deleted repo doc let **approval bind mirror
  bytes** the human never opens (the mirror is re-synced only at `start_plan`/`resubmit`, so
  it can lag the doc they last read) and let drift compare that stale copy instead of
  reporting "unreadable". Now "unreadable" is its own case in both directions: approval is
  refused, `plan_status` prints `⚠ plan doc NOT READABLE`, and a hard-gate dispatch **re-arms
  and refuses** exactly as it does on drift (the evidence line records
  `contentHash: null`, which means "no bytes to hash" — a different fact from "changed").
  The restore path says so in the error, naming the mirror as *not* the doc of record.
- **Drift is CLASSIFIED, never judged.** Every approval also persists the bytes it bound,
  under the plan dir as `~/.pi/plans/<id>/approved-doc.md`, pointed at by
  `plan.review.approvedBytesPath`. When a later drift is detected, `classifyDocDrift`
  (`review.ts`, pure) diffs those bytes against the live doc and returns line counts plus
  which `#{1,6}` sections were touched, whether the change is additions-only confined to NEW
  sections, and whether the two docs differ only in whitespace/line-endings. The result is
  printed — in the `dispatch_task` block message (`What changed: +4/−0 lines; new
  "## Appendix" only; no change under "# Goal", "## Steps", +1 more.`), in the `plan_status`
  review line, in `/planreview status`, and in the re-arm notification — and decides nothing.
  The verdict remains `sha256(live doc) vs plan.review.contentHash` alone: an appendix-only
  drift hard-blocks exactly like a rewritten goal. That is deliberate (the proposal this came
  from asked for hash-projection over "binding" sections and for a conductor-triggered
  re-approval, and both were rejected): the party the gate exists to hold cannot be the party
  that classifies what is binding. The baseline is **classification data only** — never hashed,
  never an approval input, never a fallback (the "One file is ever read" bullet above), written inside
  `applyApprovalEvidence` so both approval channels record it identically, cleared at every
  re-arm, and capped at 256 KiB (`approvedBytesForStorage`): an over-cap doc records nothing
  and its drift message says `no detail available (approved bytes not recorded)`. Same for a
  plan approved before the field existed — it still blocks, it just has no detail line
  (`test/tools.test.mjs` → `drift-decision-identical-with-and-without-baseline` asserts the
  two verdicts are identical with and without a baseline).
- **A re-armed gate announces itself.** All three re-arm paths (drift detected at dispatch,
  an unreadable doc at dispatch, `/planreview resubmit` incl. `set_outlook(reReview: true)`) go
  through one `announceReviewRearm`: a `warning` notification carrying the same classification
  sentence, plus a widget repaint. Before this the human learned about a re-arm only when the
  conductor reported a rejected dispatch — a round trip through the model for a fact settled
  by one glance and one keypress — and the widget kept showing `review ✓` against its own
  block message. Approval's `injectReviewMessage` is unchanged: that is what unblocks the
  conductor.
- **Evidence:** every transition is recorded in a session-scoped evidence store
  (`appendEntry`-persisted) as `{planId, event, source, contentHash, at}`. A prior
  approval for the **same doc hash** satisfies the gate immediately (a restarted plan
  does not re-gate on an identical document).
- **Gate modes:** `reviewGate: hard` (default) — `dispatch_task` throws until approval;
  `advisory` — warns but proceeds; `off` — no review state. The gate controls when
  execution *starts*; it never restricts what the conductor may do directly.
- **Approval is one-way messaging.** The gate has no comment field: approval injects a
  real user message (`[Review approved] …` via `pi.sendUserMessage`) so a blocked
  dispatch loop resumes unprompted. To refuse, the human does not approve and says so
  in chat — the highest-signal feedback route available, and the reason there is no
  `deny` verb and no annotation protocol.
- **Restart recovery:** the gate lives in `plan.json`, so an unapproved plan is still
  unapproved after a crash; `session_start` re-notifies that it is pending.
- **Headless by construction:** `/planreview approve` needs no TUI, so the gate can
  never deadlock a print/json session.
- **Statuses:** `Plan.status` has terminal **`superseded`** (distinct from `aborted`,
  which stays reserved for user cancellation); `review.status` is `pending | approved`.
- **Mid-plan changes, two tiers:** Tier 1 (scope changed, approach holds) — update the
  doc, then `set_outlook(reReview: true)` (or config `reviewReReview: always`) re-hashes
  and re-arms the gate; `never` disables re-gating. Tier 2 (approach infeasible) —
  `complete_plan(superseded: true, reason, successorPlanFile?)` writes a "Superseded —
  <reason>" final report, sets the terminal status, records `supersededBy`; the
  successor starts with a fresh review cycle.
- **No final-report close-out review.** An advisory post-completion review existed while
  approval ran through a browser annotator; annotation was its only channel in and out, so
  it was removed with the annotator rather than kept as a state that can be opened and never
  resolved. The human reads `final-report.md` (path printed by `complete_plan`) and replies
  in chat, which carries more signal than a comment field; a native approve-only variant is
  the option if a structured "report reviewed" record is ever wanted.
- **Scouts:** `dispatch_scout` runs one self-contained research worker in a scratch plan
  (no plan required; the scratch plan is marked `complete` immediately — so it never enters
  the active-plan set or the recovery scan, though `plan_status` lists recent scouts for the
  repo, §8.1), returns status + digest + report path, and has an operator surface of its own
  while it runs (widget line, start/finish notifications, §9.1/§9.4). When a plan is active
  for the repo, its report is also copied into the plan's artifact dir (§7.4).
  **Scouts are not gated** —
  same worker, same access, no plan of record — so they are not a read-only affordance.

## 6. State format

### 6.1 `~/.pi/plans/<plan-id>/plan.json` (atomically rewritten on every change)

```jsonc
{
  "id": "20260101-120000-book-polish",   // <YYYYMMDD-HHMMSS>-<goal slug ≤3 words>
  "version": 1,
  "goal": "Polish pass over a 20-chapter book",
  "repo": "/path/to/your/repo",
  "createdAt": "...", "updatedAt": "...",
  "status": "active",                            // active | complete | aborted (back-compat only) | superseded (Tier 2, terminal, §5.5)
  "supersededBy": "path/to/successor-plan.md",   // Tier 2 successor (optional, §5.5)
  "supersededReason": "why the pathway failed",  // optional, §5.5
  "review": {                                    // pre-execution review evidence (optional; absent on legacy plans)
    "status": "pending",                         // pending | approved
    "file": ".pi/plan-review/<plan-id>.md",      // doc of record
    "contentHash": "sha256…", "reviewedVersion": 1,
    "approvedBytesPath": "~/.pi/plans/<plan-id>/approved-doc.md", // drift CLASSIFICATION baseline (§5.5)
    "source": "manual",                          // manual — the only approval channel
    "approvedAt": "…", "feedback": "…"           // optional
  },
  // Items are bare strings (back-compat) OR "Epic sub-task" objects
  // {title, profile?, detail?, mission?} — pre-drafted missions are ADVISORY
  // (the conductor reuses/adapts them at dispatch, §8.2). Stored pass-through
  // (as given); rendering is compact (`[profile] title`) or full (the /plan
  // overlay `p` view, §9.2).
  "outlook": ["Polish chapter03",
              { "title": "Polish chapter04", "profile": "main",
                "detail": "Deep pass over chapter04: …", "mission": "…" }],
  // Plan-lifetime STANDING RULES (optional; set by `set_plan_notes`, §8.1) — execution
  // constraints every remaining task follows, injected into each later mission above its
  // MISSION (§7.3). NOT intent and NOT scope (that is the plan doc + the outlook), so it
  // takes no part in the review gate: no version bump, no re-hash. Absent on plans written
  // before the field existed; a non-string loads as absent. Capped twice: 4096 bytes at the
  // write (rejected, nothing lands), 2048 at injection (middle-out, see `capToBytes`).
  "notes": "Locate edits by surrounding TEXT, never by line number.\nBefore reporting, kill every process you spawned and prove it with pgrep.",
  "tasks": [
    {
      "id": "t1",                                // sequential per plan
      "title": "Scan & refresh conventions",
      "mission": "full mission text as dispatched",
      "attachedReports": [],
      "status": "done",                          // running|done|failed|cancelled|interrupted
      "failureReason": null,                     // error|aborted|context_budget_exceeded|max_turns|loop_detected
      "digest": "≤1.5KB, from report `### Digest`",
      "reportPath": "~/.pi/plans/<id>/tasks/t1/report.md",
      "sessionPath": "~/.pi/plans/<id>/tasks/t1/session.jsonl",
      "preSha": "a1b2c3…", "dirtyAfter": false,
      "changedFiles": ["chapter05/reading-05-….md"],
      "peakContextTokens": 48211, "turns": 23,
      "usage": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 },
      "startedAt": "...", "endedAt": "...",
      // Resolved worker model info (all optional; omitted when no profile
      // system is in play — back-compat). profile = resolved name, or "custom" when
      // explicit model/thinking params deviated from the resolved profile.
      "profile": "coder",
      "model": "Lemonade/Qwen3-Coder-Next-GGUF",
      "thinking": null,                          // null = no --thinking flag passed
      // Resume back-link (both optional; absent on plans written before the field existed,
      // and the loader drops a non-string value). Set by `dispatch_task(resumeTaskId=…)`:
      // the successor records `resumedFrom`, and the predecessor is back-patched with
      // `resumedBy` through the SAME disk-fresh merged write that persists the successor,
      // so both halves land in one write and survive every reload. This is what lets a
      // dead predecessor read as one thread of work rather than an open failure (§8.1).
      "resumedFrom": "t1",                       // on the successor: "I continue t1's work"
      "resumedBy": "t2",                         // on the predecessor: "cleanly continued as t2"
      // Worker process identity at spawn (all optional; used by the recovery scan's
      // orphan kill — pid alive AND starttime match → kill)
      "pid": 48211, "pidStartTime": "189234567"
    }
  ]
}
```

Worker model/thinking per task is resolved at dispatch time (`dispatch_task` params →
profile → config → conductor; §8.1/§11) from the config's `profiles`/`defaultProfile`
(§11).

Alongside `plan.json` the plan dir holds: `plan.md` (the worker-facing mirror, §5.5),
`cumulative.diff` + `cumulative.stat.txt` (§7.4), `tasks/<tN>/{report.md,session.jsonl}`
(§6.3), `artifacts/<tN>/` and `artifacts/scout-<n>-<slug>-<id>/` (§7.4), `approved-doc.md`
(the doc bytes the review approval bound — the drift-classification baseline, §5.5), and
`final-report.md` (written by `complete_plan`, which includes an `## Artifacts` section).

### 6.2 Worker report format (mandated by the mission template, §7.3)

```markdown
### Digest                     ← ≤5 bullets, ≤1.5KB — the only part the conductor sees
- ...
- caveat: <what you did not verify / could not check / what contradicts the claim> — or 'caveat: none'
## Summary                     ← what was done, why
## Files Changed               ← path — one-line what/why
## Verification                ← checks run (py_compile, link checks, …) and results
## Open Issues / Needs Decision← items requiring author judgment, or "None"
## Caveats / could not verify  ← what was not / could not be checked, what would change the
                                  verdict, or "None"
```

**Two of those positions are load-bearing.** The `caveat:` bullet is the digest's LAST bullet
and `## Caveats / could not verify` is the report's LAST section, because both digests and
reports are capped **middle-out** (below): the tail is the protected region, so a mandate alone
would not be enough — requiring uncertainty *and* putting it last is what makes it survive a
cap hit. The mandate is the point: in the run that motivated this, two audit claims were
overturned where the caveat existed in the report body and never reached the digest, which is
the only per-task content the conductor reads. The caveat bullet counts inside the ≤5, it is
not a sixth. Both the bullet and the section are extracted for `final-report.md`
(`plan-store.ts caveatsInReport` / `aggregateCaveats`), which prints a `## Caveats / could not
verify` block of `- [t6] …` lines **immediately before** `## Open Issues / Needs Decision`, so
"what is weak" is read next to "what needs a decision". Reports written before the section
existed aggregate to `None` (back-compat, and a `## Caveats` section appearing after
`## Open Issues / Needs Decision` must not disturb that section's extraction).

Full report cap 8KB (mission-instructed; executor truncates-and-flags on overflow rather
than failing the task). Truncation is **middle-out**: ~70% head (the `### Digest` + Summary)
plus the trailing lines, with an in-text marker naming how many bytes went and **which
section headings were elided** (`… [middle truncated: 24627 bytes removed; 2 section(s)
elided: "Verification", "Notes"]`). Head-only capping was the original policy and it deleted
exactly what the conductor and the human reviewer act on — `## Open Issues / Needs Decision`
and hand-off notes sit at the END of a report (three reports in one real plan came out
byte-identical at the cap; the last task had to reconstruct their content from the code).
Cuts are line-wise; the documented exception is when the region before the tail is smaller
than the head budget, where a partial leading stretch is kept rather than losing the tail.
If the worker omits `### Digest`, the executor falls back to the capped final text and
flags `digest: derived` in the tool result (same middle-out capping, so a capped derived
digest keeps its last line too). **Exception:** at a hard-cap stop, a missing `### Digest`
is not a formatting slip, it is an interruption — the digest becomes the executor's
`no report: interrupted at turn N of M …` record, the task gains `reportMissing: true`, and
the on-disk report opens with `# ⚠ No worker report` above the raw output (§5.2).

### 6.3 Session files

Workers run with `--session <planDir>/tasks/<id>/session.jsonl` (created on first run,
reused for resume). `--no-session` is never used for tasks.

### 6.4 Concurrency rule

One active plan per pi session. `start_plan` fails if the session already owns an active
plan (pointing at `plan_status`). Plans for different repos may coexist on disk; only the
session's own active plan is drivable.

## 7. Worker runner

### 7.1 Invocation

```
pi --mode rpc --no-extensions \
   --session <planDir>/tasks/<id>/session.jsonl \
   --name "task <id>: <title>" \
   [--model <provider/id>] [--thinking <level>] \
   --append-system-prompt <tmp worker-protocol.md>
```

(no `-p`, no positional prompt: the mission is sent as a `{"type":"prompt","message":…}`
command on stdin; `agent_settled` on stdout is the completion signal)

- cwd = `plan.repo`. Model/thinking inherited from the conductor session unless config or
  (later) agent definitions override.
- Spawned via the same `getPiInvocation()` technique as the bundled subagent example
  (works for global installs, bun, etc.) — with the pi-entry check on `process.argv[1]`
  that keeps a non-pi host from spawning itself as its own worker.
- **Transport is RPC mode** (`RpcTransport`, `--mode rpc`, stdin pipe): JSONL commands
  (`prompt` / `steer` / `abort`) on stdin, events on stdout; the mission is delivered as
  a `prompt` command. `agent_settled` ends the run (process exit remains the fallback for
  crashes/kills; a post-settle reap backstop SIGTERMs a lingering worker after 5s and
  SIGKILLs after 10s). `steer()` queues a mid-task message (used by the context-watchdog nudge,
  turn nudge, and budget stop); `abort()` is graceful — RPC `abort`, then 10s SIGTERM /
  15s SIGKILL
  ladder. `pid` is exposed as before, so task bookkeeping and the startup recovery scan's
  orphan kill keep working.

### 7.2 Stream processing & guards

Parsed from the JSON event stream (defensively; unknown events ignored):

| Signal | Action |
|---|---|
| `message_update` (text/thinking deltas) | live tail → `onUpdate` (throttled ~1s) |
| `tool_execution_start/end` | one-line tool activity → `onUpdate` |
| `message_end` (assistant) | turn counter++; usage → peak-context tracking |
| `agent_settled` (RPC mode; process exit as fallback) | finalize: extract report, write files, status |

Guards (all configurable):

- **Context watchdog (single-budget):**
  - Default: **131_072 tokens** (≈ half the 262k window of typical local models). The
    effective budget resolves via precedence: dispatch param > per-profile setting > global.
  - **One-shot nudge at `floor(budget × 0.75)`**: live ⚠ line + steering message carrying
    real usage, budget, and percent (`"Your context is now {usage} tokens — {pct}% of your
    {budget}-token budget. Start converging: …"`). The nudge fires once (latched); no repeat.
  - **Hard graceful-above-budget:** `usage.totalTokens > effective_budget` → steering
    message + RPC abort; `failureReason: context_budget_exceeded`. **Graceful-finish rule
    **Graceful-finish rule:** if the worker delivered a valid final report, the task is recorded
    `done` + `overBudget: true` (report gains an `<!-- over-budget: … -->` marker and stays
    resumable); empty report → `failed`.
- **Turn cap (graceful checkpoint):** `turns > maxTurns` (default **120** — sized for a
  multi-step task that also verifies its own work, which runs ~90–130 turns; a 60 default cut
  exactly those tasks off mid-work) →
  one-shot nudge at `floor(maxTurns × 0.75)` (start converging, prepare a handoff); at the
  cap, a graceful handoff: a steer asks for the report **and the worker is then left alone
  for `handoffGraceMs` (default 45s) to write it** — the RPC `abort` command is deliberately
  NOT sent on this path, because it cancels the very turn the handoff would be written in
  (the old shape steered and aborted in the same breath, so the "graceful handoff" almost
  never arrived); the kill ladder (SIGTERM at the grace, SIGKILL +5s) is the deadline, and
  `agent_settled` resolves the run as soon as the report lands. **Graceful-finish rule:** a
  stop **with** a report is recorded `done` + `overTurns: true` (report gains an
  `<!-- over-turns: … -->` marker) and is resumable via `resumeTaskId` with a **fresh** turn
  budget (turns are counted per dispatch); a stop with **no report at all** (no final text)
  is `failed` + `max_turns`; a stop with text but **no report format** is `done` +
  `overTurns` + **`reportMissing: true`** — see §6.2.
  **The window is timed.** `runWorker` records `handoffMs` — wall-clock ms between the handoff
  request and the run settling — and it is saved on the task and rendered by one shared
  formatter (`handoffLabel`) in the dispatch result, the completion line and `final-report.md`
  (`handoff report after 12.3s` / `handoff window 45.0s with no report`). It exists because
  `handoffGraceMs` was picked by guess: reading these values across runs is what turns 45s
  into a decision. Interpretation — a value at the window's ceiling *with* `reportMissing`
  means the window was never the binding constraint (the model was not going to produce a
  report at all, so more seconds would not have helped); a value well below it means the
  window has slack and could shrink.
- **`reportMissing` — the "done but interrupted" case:** cut off at a cap with no report
  format, the worker's last words (e.g. "Now I'll make the edits. Batch 1: …") used to
  travel as the digest under a `✓ done` header, which is how a conductor came to believe
  unfinished work was finished. Now the digest is replaced by the executor's own record
  (`no report: interrupted at turn N of M — the worker never wrote the report format … Its
  last words (evidence, NOT a conclusion): "…"`, `worker.ts noReportDigest`), the on-disk
  report opens with a `# ⚠ No worker report` header over the raw output, the dispatch result
  header carries `⚠ NO REPORT (cut off)`, the overlay/plan-doc mark it, and resuming it gets
  a preamble that says plainly that no handoff exists and the first job is re-establishing
  state from the repo.
- **Loop detector:** identical (toolName + normalized args) called ≥3× consecutively →
  warn (log + continue); ≥5× → abort, `loop_detected`. (Mid-task injection is available
  via the RPC transport — used by the context-watchdog nudge and the turn nudge.)
- **Abort (Esc/signal):** RPC `abort` (graceful) → 10s SIGTERM → 15s SIGKILL; partial
  report + git state preserved; status `cancelled` (user Esc) or `interrupted`
  (crash-detected).

### 7.3 Mission prompt assembly (user message of the worker)

```
Task <id>: <title>

STANDING RULES (plan-lifetime constraints — they apply to this task in addition to the
mission; they do not change the acceptance criteria below)   ← only when Plan.notes is set
<plan.notes, capped middle-out at 2048 bytes>      ← ABOVE MISSION on purpose: they are
                                                      plan-scope, not task-scope

MISSION
<mission text — conductor-authored; should name exact file paths and acceptance criteria>

CONTEXT FROM PRIOR TASKS                 ← one block per attachReports entry (full report)
## Report t1: <title>
<report.md contents>                     ← total attached content capped (default 4× report cap);
<…>                                      ←   overflow → dispatch rejected with an actionable error

WORKING STATE                            ← only on resumeTaskId / dirty-tree continuation
- This continues task t7 (previous status: interrupted). It was interrupted mid-work —
  continue where it left off.
- Its last output before stopping:
<partial report>
- Its session history is restored: do not repeat work it already did.
  (or: no saved worker session was found — fresh re-run; the output above is your only memory)
- The repo has uncommitted changes (possibly from that task):
<git status --porcelain + short diffstat>

PLAN OF RECORD                            ← only when the plan doc / artifact dir / prior
- Plan of record: ~/.pi/plans/<id>/plan.md — read for context.    ← reports exist; paths only,
- Artifact dir: ~/.pi/plans/<id>/artifacts/<taskId>/ — DURABLE    ← the worker reads the files
  output goes here; throwaway scratch alone stays in /tmp.         ← itself

REQUIREMENTS
- Work autonomously; stay within the mission's scope.
- Do NOT commit to git. Do NOT create files outside the mission's scope. Anything later work
  must read goes in the ARTIFACT DIR named in the mission (it is durable); throwaway scratch
  alone goes in /tmp — /tmp is NOT durable.
- If the work is larger than you can finish well, stop cleanly and report exactly what remains.
- End with your final report in EXACTLY this format (full report ≤ 8KB):
  <report format from §6.2>
```

`--append-system-prompt` carries a short **worker protocol** (~15 lines): identity
("you are a focused worker with one narrow mission"), scope discipline, verification
expectation (run the repo's own checklist on touched files where feasible), report format.

### 7.4 Cumulative diff artifact & the verify convention

Two cheap affordances for independent verification (the rule behind both: acceptance
criteria stay the conductor's, so this is *unassisted verification made cheap*,
not a verification engine).

**`cumulative.diff` / `cumulative.stat.txt` (per plan).** After every task settles, the
executor writes `~/.pi/plans/<id>/cumulative.diff` — the working tree vs the plan's
baseline sha (the first task's recorded `preSha`) — and a stat sidecar with the diffstat,
the baseline sha, the generation time/task, the truncation note, and **untracked paths by
name** (`git diff` cannot carry them, so they are named rather than silently missing).
Gitignored paths appear nowhere (porcelain/diff both honor `.gitignore`). The diff is
capped middle-out at `cumulativeDiffCapBytes` with the report capping policy, and the
sidecar says when that happened. Computation is read-only (`rev-parse` / `cat-file -e` /
`diff` / `status --porcelain -uall` — no stash, no index writes, per AGENTS.md), returns
null (nothing written) when the repo is not git or the baseline sha is not a commit, and
a write failure can never fail a dispatch. Purpose: a verifier (or a human, or a
successor plan after a supersede) reads one file instead of re-deriving which change
belongs to which task.

**`verifies: "tN"` (per task).** `dispatch_task` takes an optional `verifies` naming a
task in the same plan; it is validated before the task is created (unknown id → rejected,
running target → rejected: verify finished work) and recorded on the task. It changes no
engine behavior — the verifier is an ordinary worker whose mission says "verify, do not
fix" and which is pointed at `cumulative.diff` plus the repo's own gate commands. Both
directions render: `/plan` (summary list, task-row hint, Epic meta), `plan_status`, the
dispatch result, and `final-report.md` (`t1 … verified by t3` / `t3 … verifies t1`), plus
a pointer to the artifact in the final report. The conductor still owns the acceptance
criteria, because the conductor is the only place that context exists.

The operator-facing half of this (mission templates, sizing, the resume-vs-re-run rule)
is in **`CONDUCTING.md`**.

**The `artifacts/` directory (per plan, per task).** `~/.pi/plans/<id>/artifacts/<tN>/`
is the durable home for worker output that is *not* a report — findings files, rulings,
harnesses, generated data (`artifactsDir()` / `artifactDir()` in `plan-store.ts`). The dir
is created with the task dir by `ensureTaskDir` (same 0700 pattern), and its absolute path
is printed in every mission's `PLAN OF RECORD` block so the worker has a named durable
place; the `WORKER_REQUIREMENTS` bullet that used to send temp files to `/tmp` now splits
the two cases — durable output in the artifact dir, throwaway scratch alone in `/tmp` —
because `/tmp` is not durable (a real 19-task run lost an invented `/tmp/<audit>/`
directory to a reboot while its 1.5 KB digest survived: durability inverted).
Discovery is cheap and read-only: after each task the dispatch result lists that task's
artifact dir (name + byte size, depth-1, ≤20 entries plus a `… N more` marker) *only when
it is non-empty*, and `final-report.md` gains an `## Artifacts` section covering the
non-empty task dirs plus the scout copies. The engine lists entries and `stat`s their
sizes; it never reads artifact bytes, so no new trust surface appears
(`verifyTaskFilePath` stays scoped to report/session paths). `dispatch_scout`, when a plan
is active for the session, copies the scout's `report.md` **and its whole non-empty scratch
artifact dir** into
`artifacts/scout-<n>-<slug>-<scratch-plan-id>/` and prints that dir beside the scratch one
— the copy is what makes the mission's "your artifact dir is durable" promise true for a
scout under a plan; a scout's
findings stay reachable through the plan even though its scratch plan stays terminal and
outside the active-plan set and the recovery scan (`plan_status` nevertheless lists recent
scouts for the repo, §8.1). Costs, stated: artifacts live
under `$HOME` and are never garbage-collected (same policy as reports —
`rm -rf ~/.pi/plans/<id>`), so writing is uncapped while only *listing* is; and they are
outside the repo, therefore never part of `cumulative.diff` (the final report says so).
A *read-only audit whose result is a deliverable of the plan* is still better as a real
task — it then gets a `tN`, a `verifies` slot, and a digest.

### 7.5 Mid-task steering (`steer_worker` + the `/plan` live-view composer)

The engine could always steer a worker (RPC `steer` on the child's stdin — the context
and turn nudges use it), but nothing outside `runWorker()` could reach it: mid-task
corrections had to wait for the next dispatch, and the case that motivated this — the
operator watching the live view and spotting a doomed approach — had no path at all.

**The channel.** While a task runs, the executor registers a sender for it, keyed
`planId/taskId`: it takes `(text, source)` and pushes one `steer` frame on the worker's
stdin, returning false when the transport can no longer accept input. The registration is
revoked in the `finally` of the run, so it cannot outlive the worker, and `Task.status ===
"running"` with no channel means the run has no live stdin (a stale stamp recovered by a
later session): the tool refuses and says so rather than reporting a delivery that did not
happen.

**Both senders frame every note the same way.** `dispatch_task`'s protocol tells the
conductor to call `steer_worker` rather than dispatch over a running task; `/plan`'s live
view takes `n` to compose a note, and that path uses the same channel with the source
`human`. What the worker receives is:

```
[conductor note, turn 12] the overlay suite is flaky, do not trust its green
[operator note, turn 12] … (source: human, relayed by the conductor)
```

plus one line stating that the note does not change the mission's acceptance criteria or
the task's budgets. The framing is deliberate: worker output is untrusted text, so the
input boundary has to stay visible in the transcript — an unlabelled nudge is
indistinguishable from the worker's own reasoning after the fact. A human note is labelled
`operator`, never `conductor`.

**Steering is information, not authority.** It cannot change budgets, extend a run, touch
the review gate, or amend acceptance criteria — and it is not an abort: the worker keeps
running and may act on the note or ignore it. Esc remains the cancel path.

**It is recorded.** Each accepted note is appended to `Task.steerings` with its timestamp,
source, the turn it landed in, the text, and (for a human note) `human: true`. It surfaces
in `plan_status` and the dispatch result (`steered ×2`), in the `/plan` task meta, and in
`final-report.md` with sources and turn numbers — so "the worker did that on its own"
stays distinguishable from "someone told it to at turn 12". The task record is written when
the task settles, so notes are durable from that point; notes from a crashed run live in
the task's own session file.

**And it heads the task's `report.md`.** When a task was steered, the report file starts with
one executor-labelled blockquote — `> **Executor note — mid-task steering:** 2 note(s)
reached this worker while it ran: conductor@turn 12 "…"; operator@turn 31 "…"` — placed
ABOVE the worker's text and never inside it. The reason is the reading surface: `report.md`
is what the `/plan` pager shows and what a human opens by hand with no `plan.json` beside it,
and the body is the worker's own claim about its work — a course change imposed from outside
must not be able to hide in it. Notes are clipped (60 chars) and capped (4, then `+N more`)
because this is a reading line; the full text stays in `Task.steerings`, and the exact framed
bytes the worker received stay in its session file.

## 8. Conductor interface

### 8.1 Tools (all extension-registered; v1 set)

**All eight tools are ALWAYS-ACTIVE (KV-stable).** Tool schemas ride in the LLM
request PREFIX: activating/deactivating them around plan start/complete (the old
`setActiveTools` approach) forced a full KV re-prefill of the conductor session at both
transitions. The tools are now registered permanently active and
`setActiveTools` is never called mid-session. Accepted cost: ~1KB of tool
descriptions ride in every pi session's requests even with no plan (one-time;
the prefix stays cached; `steer_worker` adds ~700 chars). No config knob. The "no plan"
guard is purely the
runtime check in `dispatch_task` / `set_outlook` / `complete_plan` ("No active
plan in this session — call start_plan first"). Worker recursion is still
prevented by the workers' `--no-extensions` spawn (unchanged).

| Tool | Params (TypeBox) | Behavior |
|---|---|---|
| `start_plan` | `goal?: string` (or `planFile` with a `# <goal>` heading), `repo?: string` (default cwd), `outlook?: Array<{title, profile?, detail?, mission?}>`, `planFile?: string` (repo-relative plan doc; `# <goal>` + `## Steps` checkboxes parse into goal/outlook — a `- profile:` sub-line sets the profile, a `- mission:` sub-line sets a single-line mission, other `- ` sub-lines accumulate as `detail`) | Creates `~/.pi/plans/<id>/plan.json`, writes the review doc of record and arms the review gate when `reviewGate ≠ off` (§5.5), injects/refreshes the conductor-protocol message, returns plan id + state summary — the result **echoes back the stored outlook shape**, one line per item (compact form + a field-presence suffix for object items, e.g. `[main] Append drill one (detail, mission)` / `Append drill two (title only)`; never the full detail/mission text) so the conductor can self-correct against what actually landed. Fails if session already owns an active plan. The description/guidelines scope plans to work that genuinely spans 2+ tasks or would bloat the session's context (trivial one-shot edits are done directly, not planned); a 0-1-item outlook triggers a note in the result suggesting direct handling plus a one-line `complete_plan` to clear the vestigial plan. |
| `dispatch_task` | `mission: string`, `title?: string`, `attachReports?: string[]`, `resumeTaskId?: string`, `verifies?: string`, `contextBudgetTokens?: number` (per-task override), `maxTurns?: number`, `profile?: string`, `model?: string`, `thinking?: string` | Runs one worker (§7). Model/thinking resolve per dispatch: `params → profile → config → conductor session`, where a selected profile is authoritative for its own dimensions; unknown profiles and invalid model/thinking combinations (e.g. thinking on a non-reasoning model, or an unsupported thinking level) reject with an actionable error before any task is created (pure, exported `resolveWorkerModel`; capability lookup via `ctx.modelRegistry`, warn+pass-through on registry miss). The tool description appends a GLOBAL-config-only profile summary (frozen at registration — repo-level profiles are not listed there); the EFFECTIVE profile table for the plan's repo (repo `.pi/delegation.json` merged over global, each profile with its effective budget — own if configured, else the merged global default — and the default marked only when `defaultProfile` is set) is echoed in the `start_plan` and `dispatch_task` results, so the conductor chooses profiles from that echoed table. Fails if no active plan or another task is running. Returns: status, digest, failure info, changed files, `landed: +N −M in K files` (git-derived, §10 tier A — never the worker's claim), usage/peak-ctx, report path, a pointer to the plan's `cumulative.diff`, and — when the task wrote any — a one-line listing of its durable artifact dir (§7.4; names + sizes, contents not read). `verifies` (a task id in this plan) records the verify convention of §7.4 — validated before creation (unknown id or a running target rejects), no engine behavior attached. Tool result carries an explicit next-step nudge ("Plan <id> active: <n> outlook item(s), <done>/<total> task(s) done, <running> running — dispatch the next task, update the outlook (set_outlook), or complete the plan (complete_plan) after verifying."). |
| `set_outlook` | `titles: Array<{title, profile?, detail?, mission?}>`, `reReview?: boolean` | Replaces the advisory outlook; the result echoes the stored outlook shape like `start_plan` does (self-correction affordance). Input is normalized (`plan-store.normalizeOutlook`): a bare title string is accepted and stored as `{ title }`, blank items/fields are dropped, so stored outlook is always objects. `reReview` (or config `reviewReReview: always`) re-hashes the plan doc and re-opens the human review gate (Tier 1, §5.5). |
| `set_plan_notes` | `notes: string`, `mode?: "replace" \| "append"` (default `replace`) | Sets the active plan's **standing rules** (`Plan.notes`, §6.1) — plan-lifetime execution constraints composed into EVERY later task's mission as a `STANDING RULES` block ABOVE `MISSION` (§7.3). The layer it fills: config is repo-global and static, the plan doc is human-approved and reaches workers as a *path*, missions and reports are per-task, `steer_worker` reaches one live worker — so a fact learned mid-run had nowhere to live that a later worker is guaranteed to read, and the conductor re-typed such facts into every mission by hand. `append` joins with a blank line and skips a line the plan already carries (re-setting a lesson must not stack duplicates). Requires an active plan; rejects an empty `notes`. **Two-layer cap:** the write is rejected above **4096 bytes** (nothing lands — the check runs inside the merge patch, before the save), and the injection is capped middle-out at **2048**; the tool result reports the resulting byte count + a 200-char echo, and warns when the notes exceed the injection cap. **What it cannot do:** touch the review gate (no read/write/re-hash/re-approve of review state, no version bump), change acceptance criteria, budgets, or scope — an approach or scope change is a plan-doc edit plus `set_outlook(reReview: true)`. Surfaced read-only in `plan_status` and in `final-report.md` (`## Standing rules`, §10). |
| `complete_plan` | `summary: string`, `superseded?: boolean` (+ `reason?: string`, required with it) + `successorPlanFile?: string` (Tier 2, §5.5) | Writes `final-report.md` (summary + `## Standing rules` when set (§6.1) + per-task index with digests + an `## Outlook → tasks` map + `## Caveats / could not verify` aggregated from the task reports (§6.2) + aggregated "Needs Decision" items + the `cumulative.diff` pointer + an `## Artifacts` listing (per-task dirs and the scout copies) + `git log --stat` of plan commits; a "Superseded — <reason>" header section in Tier 2), sets status `complete` (or `superseded`), clears widget. Protocol requires independent verification first (§8.3). The not-done warning separates a resumed thread from an unresolved one: a not-done task is **closed by resume** when it has `resumedBy` AND that successor exists in the plan (`plan-store.resumedInto`), everything else is **genuinely open** — so a t16→t17 chain reads `⚠ 0 task(s) genuinely open; 1 closed by resume (t16→t17)` instead of counting t16 as a failure. The chain is never followed (a successor that died is counted on its own row) and a dangling `resumedBy` stays open, so the rule can only move a task from open to closed, never hide one; with no resume in the plan the wording is the original `N task(s) ended in a non-done state`. |
| `dispatch_scout` | `mission: string`, `title?`, `profile?`, `model?`, `thinking?`, `contextBudgetTokens?`, `maxTurns?` | One-off research worker in a scratch plan — **no plan required**, distinct from `dispatch_task` (plan-bound, review-gated). Returns status + digest + report path, plus the copied artifact-dir path when a plan is active for the same repo (§7.4 — the copy is the scout's `report.md` plus its whole non-empty scratch artifact dir); the scratch plan is marked `complete` immediately, so it is terminal and outside the active-plan set and the recovery scan — but NOT invisible: it gets a live widget line (§9.1), start/finish notifications (§9.4), and it appears in `plan_status`'s "Recent scouts for this repo" block (repo-filtered, newest first, capped). Works during the planning phase (workers are separate processes, outside the conductor's write-gate). |
| `steer_worker` | `message: string`, `taskId?: string` | Mid-task steering (§7.5): inject a note into the RUNNING worker (default: the running task; `taskId` must name it). Refuses (with the reason) when no plan is active, no task is running, the id is not the running task, the message is empty, or the run has no live channel. Framing, budgets and recording are the executor's (§7.5); the tool only reports what happened. |
| `plan_status` | — | Read-only: active plan state (goal, repo, **review line** (status + doc-drift verdict + `reviewed@vN, now vM`), task log w/ digests, outlook, counts) + the `standing rules:` echo (byte count + the injected copy, when `Plan.notes` is set — §6.1) + a "Recent scouts for this repo" block (this repo's scout scratch plans, newest first, capped — §7.4) + any stale/interrupted plans found on disk (recovery affordance). The review line is the pre-dispatch warning surface: if the plan of record changed after approval it says `⚠ DOC DRIFTED … dispatch will re-arm the gate` (and `⏸ pending` while unapproved) — a pure re-hash of a local file, so it never mutates state and cannot disagree with the gate (one detector, `reviewDriftCheck`, shared with `dispatch_task`). Task lines carry `steered ×N` when the worker was steered mid-run (§7.5) and `→ resumed by tN` / `resumes tN` on the two halves of a resume chain (§5.3, §6.1). The counts line applies the same closed-by-resume split as `complete_plan`'s warning, and an `Outlook → tasks:` block pairs each `tN` with the outlook item it came from — matched in TIERS, because the conductor re-titles at dispatch: exact after title normalization (casefold, punctuation/arrows, bare articles), else shared mission text (the protocol asks the conductor to reuse/adapt the item's pre-drafted mission, so this is the strongest signal after an exact title), else thresholded token containment; both non-exact tiers render `(nearest match?)`, `—` is unmapped, and any outlook item no task consumed is listed after the tasks (an item matched by a fuzzy tier is NOT listed there) — the read-only bridge between the doc's editorial numbering and the engine's dispatch order, computed at render time and NEVER written to the plan doc, whose hash is the review gate (§5.5). Mapping is non-exclusive (a resume chain maps two tasks to one item); within one task a fuzzy match never displaces an exact one. |

Tool descriptions + `promptGuidelines` teach the conductor the loop. Long-running
`dispatch_task` supports live rendering (§9.3).

### 8.2 Conductor protocol (injected, not system-prompt)

While a plan is active, the extension ensures one persistent custom message
(`customType: "delegation-protocol"`, display off) exists in the session; it is
re-injected if compaction removes it (checked in `before_agent_start`).

**Size (measured, not estimated — this text rides every request of an active plan):**
**7678 chars of protocol body**; a substituted profile table adds ~1.0k (measured
2026-12-01 against the §11 four-profile example config: +1014 — the previous 1065/8745
pair had silently gone stale), so that fixture renders **≈ 8.7k chars ≈ ~2.2k tokens**
at 4 chars/token (the real tokenizer counts near that). Cite the **body** figure: the
rendered figure is **fixture-dependent** — like the body it moves whenever a profile
description is reworded, but it also moves with *which* profile table (and which
plan.id/goal/repo fixture) you render, so no rendered pair is citable outside its own
fixture; the body figure is the one that stays true across runs. Body was 6275 chars before the
multi-site-invariant and execution-discretion rewrites (§8.2, "Conductor protocol and
tool descriptions", CHANGELOG 2026-11-29) — a **+1267-char (+~320 token/request)
increase, accepted against two failures it prevents** rather than presented as free. The body
stood at **7542** immediately before the standing-rules clause (2026-12-01): the **Operating
discipline** bullet gained one sentence — a lesson true of every remaining task belongs in
`set_plan_notes`, not retyped into each mission — **+151 chars (+~38 tokens/request)**,
accepted against a measured failure (a 19-task run re-typed two paragraphs into every late
mission by hand, and the one the conductor forgot leaked an interpreter that ate ~4 core-hours).
The **Scout** bullet was then replaced by a trigger — *before writing a mission whose first steps
are "find / where / which files / how many", scout it and put its report path in the missions that
follow; the audit is not the task's first 30 turns* — **−15 chars (−~4 tokens/request)**, accepted
against a measured adoption failure (the category-list phrasing had produced **zero** recorded
scout dispatches across 35 plans on this machine, while the bullet rode every request anyway; see
§9 of `local/PROPOSAL-run-friction-2026-11-30.md` and §13's measure-or-delete rule). The
**Operating discipline** bullet accounts for ~1.09k chars
(~290 tokens) — justified only because each line prevents a failure mode observed in real
local-model runs (defaults accepted blindly, a `done (over turns)` digest believed, an
attach-budget rejection, doc-vs-id drift after a Tier-1 change). The **Mid-task steering**
bullet adds ~945 chars (~240 tokens) — re-verified unchanged by that rewrite; unlike the sizing guidance it names a capability the conductor otherwise cannot discover — a correction it is holding is worth a round-trip now, not a re-dispatch later — and its last sentences are the counterweights, telling the
conductor when NOT to use it and how to relay a user's words without claiming them (the
labels exist to make input from outside visible; a relay that flattens `[operator note]`
into `[conductor note]` defeats them from the other side). Full operator detail
lives in `CONDUCTING.md`, which is NOT injected. (The older claim of "~700–800 tokens"
was measured against a shorter text and understated the block; do not trust it, measure:
build `conductorProtocolText()` with a substituted profile table and divide by 4.)

- **Operating discipline** (terse because it rides every
  request): size both budgets per task and say what "large" means here; an
  over-turns/NO-RESULT-without-report is not a conclusion; verify with the repo's own gate
  and prefer `git status`/`git diff` over any summary field; prefer report paths over
  attachments; after a Tier-1 change re-read `plan_status` (ids are dispatch order, doc
  numbers are editorial); resume vs re-run rule. Long form: `CONDUCTING.md`.
- **Pick a profile per task by nature of the work** (when profiles are configured):
  the default profile suits most work; escalate to a heavier profile only for
  genuinely design/architecture/judgment-heavy tasks.
- **Budget:** each task defaults to the configured global budget (131k
  default; rendered from the repo-merged config at injection time); profiles
  may carry their own; the worker gets one wrap-up nudge at 75% and stops
  gracefully above it. Override per task with `dispatch_task`'s
  `contextBudgetTokens` (param > profile > global).
- **Review-outcome messages are plan-level direction** (`[Review approved] …`,
  `[Review denied] …`, `[Plan review · …] …`): act on them at the next decision point
  — on denial make targeted edits to the plan of record and ask the user to re-open
  the review; never silently ignore them.
- **Outlook duty:** keep outlook items substantive — each with a `profile`
  and a 1–3 sentence `detail`; pre-draft a `mission` for non-trivial items so the
  user can read the intended plan in the /plan `p` view **and in the plan doc they
  approve** (the review doc renders `mission`, capped middle-out at 2 KiB). Pre-drafted missions are
  **advisory** — at dispatch, **reuse/adapt** the item's pre-drafted mission rather
  than silently diverging from what the user read.
- `dispatch_task` runs **one worker at a time** (serial). Missions must name exact
  paths and acceptance criteria; attach prior reports when their content matters.
- After each dispatch result, decide: dispatch next / `set_outlook` when reality
  diverges / ask the user / `complete_plan`.
- Never do *planned* work yourself — a dispatched mission's work belongs to the
  worker (you may read files and run checks to *verify*). Trivial or off-plan work may be
  handled directly, with one test: if doing it yourself means reading more than a screenful,
  dispatch it and put what you learned into the mission. "It touches many files" is an
  argument for dispatching, not for doing it in conductor context.
- Weigh user messages at every decision point: substantial direction folds into the
  next mission or outlook; trivial or off-plan asks may be handled directly.
- On failure: re-run fresh (sharpen the mission), resume via `resumeTaskId`,
  re-scope, or drop — your call; say what you chose. A task that failed with
  `context_budget_exceeded` (or finished over-budget) is re-run with a **larger**
  `contextBudgetTokens` (+50–100k) **and** a sharpened mission — never the same
  budget unchanged.

When no plan is active, the session is normal apart from the eight always-active tools
(§8.1): no protocol message is injected and no guidelines are added until a plan exists.

### 8.3 Review gate (completion discipline)

Protocol requirement before `complete_plan`: the conductor independently verifies —
reviews the cumulative diff (`git log`/`git diff` since plan start), runs the repo's
verification checklist where applicable, and checks each task's "Needs Decision" items
were resolved or explicitly deferred to the user. The final report states what was
verified and how.

## 9. UI

### 9.1 Widget (persistent, above editor)

While a plan is active (updated on task start/end + throttled during runs):

```
⏳ thinkpython-polish · 3 done · 12 planned · t4 running 2m13s · ctx 41k
```

Idle-with-plan: `… · 3 done · 12 planned · idle`. Cleared on `complete_plan`.
While a review is pending the line carries a `⏸ review pending` suffix (approved
reviews show `review ✓`); a superseded plan shows `↪ superseded`.

A running **scout** (§5.4, §8.1) has no plan of its own to show, so it takes the line
instead: `⏳ scout api-scan — running 12s · ctx 4k/131k` (`ui.scoutWidgetLines`) — the
same ctx/turns segments as a task row, naming the scout rather than a plan. It owns the
widget only while it runs; the active plan's line is restored when it finishes.

### 9.2 `/plan` overlay (custom TUI, read-only; `ctx.ui.custom`, TUI mode only)

- **Tasks pane:** `id · status icon (✓ ✗ ⏳ ↷⌀) · title · peak ctx · duration · profile
  tag`, plus a compact `landed +N −M in K files` hint when the task carries a
  `landed` record (`Task.landed`, §10) — a task whose `plan.json` predates the field (or
  ran with no git) shows **no landed text at all**: absence is not `landed nothing`,
  which is the positive zero-count form and a different claim.
  When a line overflows the width, meta fields are dropped in the order
  hints → duration → ctx — the **profile tag is retained preferentially**.
- **Outlook pane:** planned tasks — bare strings render as-is, object items render
  compact as `[profile] title` (brackets only when a profile is set); stale-marked if
  the task already ran under a different title (matched on the item's `title`).
- **Report browser:** select task → `r` → read-only pager of `report.md` (and
  partials); `m` → read-only pager of the task's *mission* text (what it was
  actually told to do). Both pagers **word-wrap at the terminal
  width** — long lines are wrapped, never clipped.
- **Plan "Epic" view:** `p` → read-only pager of the whole plan: id, full goal
  (wrapped, never truncated), repo, created/updated, a `STANDING RULES` block when
  `Plan.notes` is set (§8.1 `set_plan_notes`) — labeled plan-lifetime, capped at 600 B
  with a `shown capped at 600 B` line above the text and the engine's own
  `capToBytes` middle-out marker inside it (the tail, i.e. the last rule, survives), and
  absent entirely when the plan has no notes; then every outlook item (compact line
  + `detail:`/`mission:` continuations for object items), then the executed task log
  (status, profile, ctx, landed line when recorded, duration, digest first bullet).
  This is the overlay's canonical landed view: the Epic line has room for the full
  disclosure (`… (+ 1 file unattributable: dirty at task start)`), which an 80-column
  task row clips per the drop order above.
- **Goal view:** `g` → read-only pager of the full goal text, never truncated.
- **Live view:** `l` while a task runs → less-like, read-only pager over the
  running task's **full session transcript** (`~/.pi/plans/<id>/tasks/<t>/
  session.jsonl`; rendered via `transcriptLines()`: assistant text, tool
  lines, one-line tool results, bash executions, and the worker's thinking —
  shown by default as the raw per-line `◆ …` dump; `t` collapses each thinking block to one
  `◆ thinking (N lines)` marker and
  re-sticks at the tail). The
  parse is size-cached and the word-wrapped output cached per width, so the
  500ms refreshes are pure cache hits unless the session file grew or the
  terminal was resized. Word-wrapped at the terminal width;
  **head-anchored with stick-to-tail**: pinned to the tail while new output
  streams; `↑`/`k` (also pageUp/home) releases the tail and holds position;
  `↓`/`j` (pageDown) or `end` re-sticks at the tail. The in-flight assistant
  text/thinking partial line is appended last while streaming (→/✗/⚠ lines
  supersede it); when the transcript is absent or still empty (run just
  started), the live stream's tail buffer is used as the body instead.
- **Hint line:** `↑/↓ select · r report · m mission · l live · p plan · g goal · esc
  close`; while a review is pending: `… a approve`.
- **Review line:** one line under the plan header — status, source, doc, and version
  delta (`reviewed@v3, now v4`; `plan.version` bumps when `set_outlook` actually changes
  the normalized outlook — an identical re-set does not move the indicator, a REORDER does,
  since the list is ordered and the human approved an order; approval sets `reviewedVersion`
  so the drift marker clears exactly on re-approval).
  `a` approves manually with inline confirm (manual
  evidence; headless sessions use `/planreview approve`); `o` opens the selected task
  report / mission / plan of record / final report use the built-in pagers (`r`
  report, `m` mission, `p` plan, `g` goal). Review outcomes arrive as **real user
  messages** (`[Review approved] …`) via `pi.sendUserMessage` — the conductor must
  act on them at its next decision point (§8.2).
- Review is read-only: the human never edits plan state (no inline outlook/title
  editing, no reordering UI) — all plan mutation stays conductor-owned.
- `Esc` closes back to chat. Non-TUI modes: `/plan` prints a text summary instead.

### 9.3 Tool-row rendering

- `dispatch_task` call: title, mission preview, attached report ids; `profile` shown
  when given.
- Live (streaming): last tool line + text tail + `◆ `-prefixed worker thinking (the
  real streamed thinking text replaces the `… thinking` placeholder) + `ctx NNk/NNNk ▓▓▓░░░░░ p%` followed by a turns segment `N/M ▓▓░░ p%` (e.g. `45/60 ▓▓▓▓▓▓░░ 75%`)
  — the ctx denominator is the **effective budget**; each segment turns warning-colored
  at/over **its own 75% tier** (ctx at `floor(budget × 0.75)`, turns at
  `floor(maxTurns × 0.75)`). The fill bars use k-notation for ctx (e.g.
  `ctx 98k/131k ▓▓▓▓▓▓░░ 75%`); bare `ctx NNk` when the budget is unknown. The
  widget line (§9.1), overlay running row, and plain-text summary append the compact
  `turns N/M (p%)` form.
  The print-mode console fallback stays quiet: only →/✗/⚠ lines stream to the console.
- Result: status icon, digest, changed-file count, `turns ↑ ↓ R W · ctx peak · duration`,
  report path; **`· <profile> · <thinking|no-thinking>`** appended when a profile was in
  play; expand (Ctrl+O) → full digest + open-issues list. The git-derived `landed:` line
  (§10) rides the tool's **text** result above the digest (`formatDispatchResult`), not the
  compact tool row — the row stays a one-glance budget/status surface. Done tasks that
  finished at the hard ceiling carry a `⚠ over budget` indicator (and `· ⚠over` in the
  collapsed stats line); task lists flag them `⚠ over-budget`. Done tasks stopped at the
  turn cap carry `⚠ over turns` (and `· ⚠over-turns` in the collapsed stats line).
- The widget line (§9.1) appends the running task's profile (e.g. `… t4 running 2m13s ·
  ctx 41k · coder`); `plan_status` task lines append the profile tag only (no thinking — that stays in the report); the `final-report.md` per-task index records profile/model/thinking (all additive — back-compat rows unchanged).

### 9.4 Notifications

- Plan start/complete → `notify`.
- Task failure → `notify(warning)` with reason (conductor still gets the tool result).
- Task start → `notify(info)` (`▶ <plan> <tN> "<title>" started (cwd <repo>)`), so a
  delegated run is audible at the moment it takes the machine.
- Review gate **re-armed** → `notify(warning)` naming the drift class and where to re-approve
  (`/plan` key `a`, or `/planreview approve`) — one shared announcement for every re-arm path
  (§5.5), and the reason the human learns about a post-approval edit at the moment it happens
  rather than from the conductor's next message.
- Scout start/finish → `notify(info)` (`▶ scout "<title>" started (cwd <repo>)`, then
  `✓ scout "<title>" done — report: <path>`; a non-done scout is a `warning`) — a scout is not
  plan-bound, so without this it would run with no operator-visible footprint at all (§9.1).
- Startup recovery scan finds interrupted plans → `notify(info)` once.

## 10. Git policy

- **No auto-commit. Workers never commit** (worker protocol + mission requirement) —
  the reason is mechanical, not disciplinary: workers share the conductor's working tree,
  so their commits would interleave with the conductor's and be unattributable.
- The executor records, per task: `preSha`, post-task `git status --porcelain` summary,
  `changedFiles`, and a short diffstat — standardized "what did this task do" bookkeeping,
  fully recoverable after interruption. Non-git repo → fields omitted, plan still works.
- **`changedFiles` is a content-based delta** (`taskFileDelta`, `worker.ts`), not a
  porcelain-path diff. Path-presence comparison silently reported **nothing** for a file that
  was already dirty at task start and got rewritten by the worker — and since workers never
  commit, a dirty baseline is the normal state of a multi-task plan, not an edge case (path-presence
  comparison reported `changed files: none` for real edits, repeatedly). So each dirty path
  is content-hashed (`git hash-object --no-filters`, read-only, no stash, no worktree
  mutation) in both snapshots: newly dirty → this task; dirty in both with different bytes →
  this task, flagged `alsoTouchedBefore`; dirty in both, byte-identical → NOT this task
  (`untouchedCarryover`); dirty before and clean after → the task reverted it; HEAD moved
  between snapshots → `git diff <preSha> <postSha>` names it (a worker that committed is not
  invisible). `preDirtyCount` on the task record qualifies an empty list — `[]` with a dirty
  baseline means "this task changed nothing", never "git shows nothing" — and
  `changedFilesSummary()` renders that distinction into the dispatch result, the plan doc and
  the overlay instead of a bare `none`. If hashing is ever unavailable the delta degrades to
  path presence and stamps itself `changedFilesUnverified`.
- **Per-task line counts are tier A: git-derived, and labelled where they stop being
  exact** (`TaskFileDelta.numstat` → `landedFromDelta` → `Task.landed`, rendered by
  `landedSummary`). Motivation: a turn-capped worker with 41 insertions already in the tree
  arrived with a digest of *"Now let me make the edits. First the Format section:"* — the
  no-report quote actively implied nothing had landed, and the conductor had to reconstruct
  the outcome from git. So the counts come from git, never from the worker's summary:
  `git diff --numstat HEAD -- <path>` for a path that was CLEAN at task start (HEAD is its
  baseline), `git diff --no-index --numstat -- /dev/null <path>` for an untracked one (it
  **exits 1** by design — stdout is parsed, the status never is; an untracked directory is
  expanded with `ls-files --others` and summed), and `git diff --numstat <preSha> <postSha>`
  for a path a worker committed mid-task (both objects exist, so a real pre-image does).
  **There is no pre-image for pre-existing dirt**: `git hash-object` without `-w` writes no
  blob (measured), so the engine never holds the before-bytes of a file that was already
  dirty at task start — an exact `+N/−M` attributed to that task is therefore *not
  computable*. Those paths are listed in `unattributable`, reported by path and **never
  summed**; `landedSummary` says so in words (`+ 1 file unattributable: dirty at task
  start, no pre-image`). Binary/unmeasurable numstat output (a `-` in both count columns)
  yields `null` counts, surfaced
  as `unmeasurable` rather than 0. Tier B (store pre-images with `hash-object -w`, then diff
  them) was rejected: it writes unreachable blobs into the *user's* object store to close a
  gap that is empty under the one-commit-per-task discipline — `preDirtyCount: 0` makes
  tier A exact. The `unattributable` count is itself the measurement that would justify
  revisiting that. The line lands in `plan.json`, the dispatch result, `plan_status` and
  `final-report.md` — never in a task's `report.md`, whose body stays the worker's own claim
  (same boundary as the steering header, §7.5). Every probe is read-only (no `-w`, no
  `git add -N`, no index write, no stash) and every failure degrades to `unattributable`/a
  null count, mirroring how `hashWorkingTreePaths` degrades to `{}` rather than a partial map.
- **The conductor decides commits** (it has normal bash): commit when a task's work
  stands alone; leave WIP dirty. Prefer **one commit per task** over one at the end — a
  defect is bisectable only if the work is separable — and checkpoint before any task that
  renames or renumbers text other tasks touched. The next dispatch's WORKING STATE preamble
  tells the next worker about uncommitted changes, so dirty trees are a supported,
  communicated condition — never a silent one.
- Suggested commit message convention (conductor prompt): `plan <id> t<n>: <title>`.
- Reports/sessions/plan.json live in `~/.pi/plans/` — **never inside the repo**.

## 11. Configuration

`~/.pi/agent/delegation.json` (global) ← overridden by `<repo>/.pi/delegation.json`:

```jsonc
{
  "contextBudgetTokens": 131072,   // single-budget: hard ceiling for graceful abort; nudge at 75%
  // contextWarnTokens — DEPRECATED / IGNORED: removed from the config surface. Legacy configs
  // containing this key are harmlessly ignored (unknown-key path).
  "reportCapBytes": 8192,         // worker report cap (instructed + enforced-truncate, middle-out: head+tail kept)
  "digestCapBytes": 1536,         // conductor digest cap
  "maxAttachedReportBytes": 32768,// total attached context per dispatch (4× report cap) — beyond a couple of
                                  // reports, pass report PATHS in the mission instead (workers can read the plan dir)
  "cumulativeDiffCapBytes": 1048576,// cap for the per-plan cumulative.diff artifact (working tree vs baseline),
                                  // capped middle-out; when cut, cumulative.stat.txt names the covered paths
  "maxTurns": 120,                // per-worker turn cap; nudge at 75%, graceful handoff checkpoint at the cap
                                  // (sized for a multi-step task that also verifies its work; ~90-130 observed)
  "handoffGraceMs": 45000,        // extra runtime allowed after a turn-cap stop, to write the handoff report
                                  // (SIGTERM here, SIGKILL +5s; the rpc abort command is NOT sent on that path)
  "loopThresholdWarn": 3,         // identical consecutive tool calls
  "loopThresholdAbort": 5,
  "model": null,                  // optional worker model override "provider/id"
  "thinking": null,               // optional worker thinking level override
  "gitRecord": true,              // record preSha/dirty state per task

  // Human review cycle (§5.5)
  "reviewGate": "hard",           // hard | advisory | off — dispatch gate on plan review
  "reviewDocDir": ".pi/plan-review", // where rendered review docs live (repo-relative)
  "reviewReReview": "explicit",   // always | explicit | never — set_outlook re-gating (§5.5)
  "planDocPointer": true,         // mission pointer block: plan-of-record + prior report paths

  // Named model profiles. Profile = name →
  // { model, thinking, description }; thinking: null = no --thinking flag.
  "defaultProfile": "main",       // used when dispatch_task omits `profile`
  "profiles": {
    "main":  { "model": "Lemonade/Qwen3.8-27B-GGUF",       "thinking": "medium",
               "description": "Strong all-round quality at moderate speed. Spot-checks, verification, initial reasoning, general tasks. Default." },
    "deep":  { "model": "Lemonade/Qwen3.8-27B-GGUF",       "thinking": "xhigh",
               "description": "Slowest, deepest reasoning. Design, architecture, hard judgment after main-model reasoning flagged it as non-trivial." },
    "coder": { "model": "Lemonade/Qwen3-Coder-Next-GGUF",  "thinking": null,
               "description": "Fast coding model, no thinking. Well-scoped implementation missions." },
    "fast":  { "model": "Lemonade/Qwen3.6-35B-A3B-MTP-GGUF", "thinking": null,
               "description": "Very fast, fixed thinking always-on. Bulk mechanical work, scans, simple passes." }
  }
}
```

**Profiles:** repo-level config merges over global — same-named repo profile
entries REPLACE global entries; repo `defaultProfile` wins when set. `description` is
load-bearing (it's what the conductor sees when choosing); keep each ≤ ~15 words. No
profile uses `off` today: true thinking-off needs a dedicated Lemonade model entry with
tuned parameters (future `*-nt` entries enable off-profiles with no code change). Model
IDs use the canonical `Lemonade` provider (the local server serves one model at a time).

Rationale (measured on the workload this was sized for — a documentation repo
worked one large markdown file per task, ~21KB each): a per-file worker
starts at ≈13–15k tokens (system + AGENTS.md + mission + 1 attached report +
the file itself); typical end-of-task 40–80k; large files can reach
90–110k. **131_072** (≈ half the 262k window of local
models) provides headroom for mid-to-large tasks while keeping context small. All values
are tunable knobs; every task records `peakContextTokens`, so they are set from measured
runs rather than assumptions.
Per-profile budgets (optional, `contextBudgetTokens` on a profile object) and dispatch-param
overrides follow: param > profile > global.

## 12. Known Issues

1. **pi version drift.** There is no version pin (pi releases too often for a
   pin to be informative). Worker stream parsing is written defensively —
   unknown events ignored — but a pi release can still change the JSON event
   stream or session format in ways the no-LLM suites won't see. After a pi
   upgrade, run `npm run check` (typecheck + lint + format + the five suites +
   the load check), and ideally one crash drill;
   the tools suite prints the pi version it ran against.
2. **Local servers underreport `usage.totalTokens`.** The reference local
   server reports `totalTokens` far below the real context size (a worker
   baseline measured ~2k where a ~13–15k baseline was assumed). Budget metrics
   and the watchdog therefore operate on the server's scale: treat
   `peakContextTokens` values as trend data, and calibrate budgets/nudges
   against the server's own numbers rather than assumed context sizes.
3. **Orphaned workers do not outlive their conductor by much.** A worker's stdout is a
   pipe to its conductor and its stdin is the conductor's pipe, so once the conductor is
   gone an orphan exits on its next stdout write (EPIPE/SIGPIPE) and — because pi's RPC mode
   shuts down when stdin closes — normally within about a second, without writing anything.
   The recovery scan's orphan kill (§5.4) is the backstop for a worker that is still alive
   when a later session scans.
4. **Recovery-scan grace window.** The heartbeat-liveness scan interrupts only
   tasks whose heartbeat is >30s old or missing (`RECOVERY_GRACE_MS`): a conductor that
   dies *within* the grace window looks live, so its running task is picked up
   by the *next* session start instead of the crash-time one.
5. **KV re-prefill on conductor session switches.** Switching to a conductor
   session with a large context re-prefills its KV cache, and a server whose cache is
   smaller than that context evicts and re-reads from scratch. Sizing the server's cache for
   the biggest conductor context is the fix; the residual cost for very large contexts is
   what makes the lean-conductor-context idea (§13) worth having.
6. **Small models still under-supply outlook intent.** The outlook item schema offers the
   OBJECT form only (`{title, profile?, detail?, mission?}`), so a model cannot be pushed into
   a bare-string branch it cannot see: bare strings are accepted at runtime and normalized to
   `{ title }` (`plan-store.normalizeOutlook`), which keeps `detail`/`mission` from being lost
   silently by the *shape* of the schema. The habit is the residual risk: a model can still
   pass titles only, or mangle the JSON, and the mitigation is the result echo that marks
   title-only items `(title only)` (§8.1) so the conductor sees what it failed to supply and
   the human sees it in the doc they approve (§5.5).
7. **`plan_status` after `complete_plan` reports "No active plan" — intended.**
   Terminal plans leave the active set (and are not in the recoverable list);
   `final-report.md` + `plan.json` under `~/.pi/plans/<id>/` are the durable
   record.
8. **True thinking-`off` needs dedicated model entries.** No profile uses
   `off` today: `thinking: null` means "pass no `--thinking` flag", which is not the same as
   turning thinking off, and a fixed-thinking local model needs its own server entry with
   tuned parameters to actually stop thinking. Adding such a `-nt` entry enables off-profiles
   with no code change.
9. **Deferred footguns (accepted, not fixed):** the mission + attached reports
   ride the worker's stdin as an RPC `prompt` command (not argv — no ARG_MAX bound,
   no mission text in `ps`; only the `--append-system-prompt` temp-file path is in
   argv);
   `createPlan` has a TOCTOU on the plan directory; the plan-store→worker
   import layering is pragmatic rather than clean; the notification
   console-log fallback in TUI mode.
10. **The doc-of-record reader is strict — deliberately.** `reviewDocAbs()` resolves
    `plan.review.file` and nothing else — no fallback to the plan-dir mirror
    (`~/.pi/plans/<id>/plan.md`), and that strictness is gate integrity rather than tidiness:
    both readers (`reviewDriftCheck` and `manualApproveReview`) resolve through this one
    function, so a mirror fallback would let an approval **bind the mirror's bytes** — a file
    the human never opens, re-synced only at `start_plan`/`resubmit` and therefore possibly
    older than what they read — while drift compared that same stale copy instead of saying
    "unreadable". So "unreadable" is its own case: approval is refused,
    `plan_status` reports `NOT READABLE`, and a hard-gate dispatch re-arms and blocks exactly
    as it does on drift, with `contentHash: null` in the evidence line meaning "no bytes to
    hash". The mirror stays exactly what its name says: the copy a WORKER is pointed at
    (`planContext.planDocPath`). If a "how do I run this" question ever argues for
    reintroducing the fallback, fix `planContext.planDocPath` instead — approval must always
    read the one file the human can edit. The drift-classification baseline added in §5.5
    (`~/.pi/plans/<id>/approved-doc.md`, `plan.review.approvedBytesPath`) does not soften
    any of this: it is a SECOND file with a different job — diffed to describe a drift, never
    hashed, never approved against, and read by no code path that decides anything. The
    strictness proof is `baseline-does-not-rescue-approval` /
    `baseline-does-not-rescue-dispatch` in `test/tools.test.mjs`: with the baseline present and
    the doc of record gone, approval is still refused and dispatch still re-arms.
    The `/plan` `a` double-press, incidentally, is not a hidden affordance: the hint line
    lists `a approve`, and the first press flashes "press a again to approve (manual
    evidence)".

## 13. Future Direction

- **Packaging / sharing (packaged; `npm publish` pending):** the extension is
  used by path (`pi -e …` or project discovery) or a global install **symlink**
  into `~/.pi/agent/extensions/` (the repo-safe shape: pi dedupes
  auto-discovered extensions by realpath, so the symlink and this checkout's
  project copy load once; see AGENTS.md "Install"). That remains the developer
  shape after a publish: an installed *package* is a copy — a second realpath —
  so inside this checkout it genuinely conflicts with the project copy
  (`Tool "start_plan" conflicts with …`) and project settings cannot disable a
  user-scope extension, which is why install smokes run from a clean `HOME`.
  **`RELEASING.md` is the runbook of record** for the release itself (battery §2, crash
  drills §3, pack audit §4, version+changelog §5, name check §6, tag-then-publish §7,
  clean-`HOME` smoke §8, doc flip §9, rollback §10, next-release hygiene §11); the
  `pi` manifest key, the `files` allowlist, the `peerDependencies` declaration and the
  pack audit are all in place, and nothing here is published yet — what is left is the
  release: tag, publish, smoke, and the doc flip §9 of the runbook lists.
- **v1.1 — worker interactivity (rest):** in-flight `get_state` from a running worker
  (mid-task *input* is delivered — `steer_worker` plus the `/plan` live-view composer, §7.5
  — but nothing reads back a worker's current state); specialist agent definitions
  (`agents/*.md` with name/model/tools frontmatter, e.g. a local VLM "ocr"
  worker) with `dispatch_task(agent="…")`.
- **Scout: measure or delete (decision point: at the next release).** `dispatch_scout` shipped
  with an operator surface (widget line, start/finish notify, `plan_status` "Recent scouts for
  this repo", artifact copy) and a mission-writing trigger in the protocol, because before that
  it had **zero recorded uses**: `grep -l '"goal": "scout:' ~/.pi/plans/*/plan.json | wc -l` →
  **0** across 35 plan dirs on this machine (2026-08 ×24, 09 ×5, 11 ×6) — and a scout creates its
  scratch plan dir *before* the worker spawns, so zero dirs means zero dispatches, not failed
  runs. **Post-surface data (2026-12-01): 1.** The first scout after the surface shipped ran on
  2026-12-01 and paid for itself (18 real doc defects found; 17 survived independent
  re-verification — report under `~/.pi/plans/20261201-092508-land-the-run/artifacts/`), but one
  use is not adoption: the counter above would now read **1**, and a single self-selected success
  is exactly the datum that cannot distinguish a tool that works from a tool nobody reaches.
  Its registration text alone costs ~440 tokens per request. Re-run that one-liner at the next release: **still ~zero after another quarter of real use
  means the honest move is to delete
  `dispatch_scout` and document read-only audits as ordinary tasks** — which is what the run's own
  report argued for audits whose findings feed several later tasks (a task gets a widget line, a
  budget, a report, a place in the plan, and review-gate coverage for free). Keeping a tool nobody
  uses is not free; the surface is the last chance, not a reason to keep it. Details:
  `local/PROPOSAL-run-friction-2026-11-30.md` §9.
- **ROLES — named persistent role sessions (deferred):** e.g.
  architect/reviewer back-and-forth loops. `resumeTaskId` covers task
  continuity, but there is no cross-mission role memory; deliberately not
  designed or stubbed in the current scope.
- **v2 (only if warranted by real use):** parallel dispatch (ready-set
  scheduling; outlook gains optional `dependsOn`) — the serial core doesn't
  change; per-task git worktrees (carrying a dependency worth naming before anyone starts:
  `worker.ts`'s per-task delta is content-hashed *because* a dirty shared baseline is the
  normal case, and `cumulative.diff` is computed against one baseline sha in one tree — a
  tree per worker reopens both, plus who is allowed to commit; see `CONDUCTING.md`, "Commit
  discipline"); auto-compaction of the conductor when its
  context crosses a threshold (safe: truth is on disk); keep the conductor
  context lean (complement to the KV re-prefill issue, §12.5); plan telemetry
  export (CSV/JSONL) for run analysis.

## 14. Risks & mitigations

| Risk | Mitigation |
|---|---|
| 27B conductor lapses in the tool loop (does work itself, forgets to dispatch, malformed missions) | Protocol message + explicit next-step nudges in every tool result; tool param validation with actionable errors; lapses are counted as they happen and the protocol text is iterated |
| Worker ignores report format (local-model drift) | Format in *both* system append and mission; executor fallback (derived digest) + flag; failure is never silent |
| Worker loops / rambles (small-model failure mode) | Loop detector + context watchdog abort with partial report + reason; turn cap is a graceful checkpoint (handoff report; `done`+`overTurns` resumable) |
| pi JSON-stream shape drift across versions | Defensive parsing (unknown events ignored); run the five no-LLM suites + the load check against the new pi before trusting an upgrade — drift must fail a real test, not a version comparison |
| Long single tool call (minutes) in TUI | Proven pattern (bundled subagent example streams via `onUpdate`); throttled updates |
| `--session <path>` creation semantics differ from expectation | Checked against the running pi, not against documentation — the tools suite's spawn-smoke starts a real `pi --mode rpc --session <file>` child, so a semantics change fails a test; fallback: `--session-dir` + session-id capture |
| Two plans / stale state confusing the user | One-active-plan-per-session rule; recovery scan surfaces *all* non-terminal plans with repo + age |

## 15. File layout

```
PiDelegation/
├── README.md                  entry point: what/why, requirements, tests, links
├── DESIGN.md                  this document
├── AGENTS.md                  dev guidance: layout, tooling, test suites, conventions, gotchas
├── CONDUCTING.md              operator notes for the conductor session (task sizing, verify, failure playbook)
├── SECURITY.md                threat model: oversight vs containment, reporting, support policy
├── CHANGELOG.md               per-version notes (pi's changelog convention; shipped)
├── RELEASING.md               publish/rollback runbook (the release procedure of record)
├── LICENSE                    MIT
├── package.json               npm + pi package manifest (v0.1.0; `pi` manifest, files allowlist, check-only scripts, pinned devDeps)
├── package-lock.json          `npm ci` reproducibility for the two dev tools (never packed)
├── .npmrc                     `legacy-peer-deps=true` — load-bearing: without it `npm ci` resolves and installs a second full copy of pi (AGENTS.md → "Dev installs must not fetch a copy of pi")
├── .gitignore                 node_modules/, *.tgz, local/, and `.pi/plan-review/` (the review docs of record are runtime output)
├── tsconfig.json              typecheck settings (strict, noUncheckedIndexedAccess, noEmit, nodenext) — no build
├── biome.json                 lint scope + rules + formatter (tabs, 180 cols; assist off)
├── scripts/
│   └── typecheck.mjs          # links the installed pi's types into ./node_modules, runs tsc --noEmit
├── local/                     maintainer-only (audits, eval, research); gitignored
├── .pi/
│   ├── delegation.example.json # annotated example config (published sample)
│   └── extensions/
│       └── delegation/
│           ├── index.ts       # entry: register tools/commands/events + the review-gate I/O (doc of record, approved-bytes evidence, drift check, approve/resubmit), the task executor (heartbeat, steer-channel registry, cumulative artifacts, dispatch-result formatting), plan notes
│           ├── types.ts       # Plan, Task, TaskStatus, FailureReason, Config — and `DEFAULT_CONFIG`, the defaults table config.ts only imports
│           ├── config.ts      # global/repo loading + defaults merge (via types.ts `DEFAULT_CONFIG`), effective-budget resolver, profile table
│           ├── plan-store.ts  # ~/.pi/plans IO, atomic writes, recovery scan, the artifact-dir surface (listings), report parsing/aggregation, outlook→task matching, and `final-report.md` assembly on complete/supersede
│           ├── review.ts      # review gate: plan-doc rendering, hashing, approval-evidence policy, drift *classification* (what changed, in words), evidence store
│           ├── worker.ts      # spawn, RPC stream parse, guards, abort, report extract, the git-evidence layer (pre/post snapshots, per-task file delta, `landed:`, cumulative state — what DESIGN §10 documents), orphan-kill guards (/proc liveness + starttime)
│           ├── prompts.ts     # worker protocol (system append), mission assembly, report format
│           ├── conductor.ts   # protocol message text + (re)injection logic
│           ├── transcript.ts  # worker session.jsonl → display lines (live view)
│           └── ui.ts          # widget, /plan overlay, tool renderers, notifications
└── test/
    ├── helpers/harness.mjs    # shared jiti/pi locator, watchdog, check counter (helper, not a suite)
    ├── guards.test.mjs        # worker guard/abort unit tests (no LLM)
    ├── tools.test.mjs         # conductor plan-lifecycle tool tests (no LLM)
    ├── review.test.mjs        # review gate: doc/hash/evidence/approval-path tests (no LLM)
    ├── transcript.test.mjs    # session transcript reader tests (no LLM)
    ├── overlay.test.mjs       # /plan overlay pager tests (no LLM)
    └── scripts/               # LLM crash-drill scripts (process-group + conductor-only; need a live model server)
```

No build step (jiti loads TS directly) and **no runtime npm dependencies** —
node built-ins plus pi's own packages, which is what the `peerDependencies`
entry declares (users install pi; nothing of ours gets vendored at runtime).
`package.json` is a real package manifest, not just metadata: the `pi` key
tells pi's loader which file to load, `files` is the tarball allowlist, and the
scripts are **checks only** (`typecheck`, `lint`, `format`, `test`, `test:load`,
and `check` chaining them) plus one fixer, `format:write`
(`biome format --write`, the only script that edits files), backed by two exact-pinned devDependencies
(`typescript`, `@biomejs/biome`). Those tools live in this repo: `scripts/`,
`test/`, `tsconfig.json`, `biome.json` and `package-lock.json` stay out of the
published tarball, which carries the extension, the example config and the
docs (README/DESIGN/AGENTS/CONDUCTING/SECURITY/CHANGELOG/RELEASING/LICENSE).
