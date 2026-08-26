# PiDelegation — Design

A pi extension for **conductor-driven, serial subagent delegation** optimized for
**local LLM inference**.

> Status: design v1 (agreed via discussion 2026-08-19/20). See `README.md` for orientation.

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
   ~1.5KB digests per task, never worker transcripts. Plan truth lives on disk, so the
   conductor context is disposable (compactable, even replaceable by a new session).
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
- Interactive mid-task steering of workers by the user (v1.1; the RPC transport is
  delivered — used by the context-watchdog nudge — but user-driven steering is open).
- Recursively self-planning workers (the conductor refines via new dispatches instead).
- Auto-commit policy (the conductor decides commits; §10).
- Multi-plan concurrency (one active plan per session; §6.4).

## 2. Prior art (what we studied and why we build)

| Project | Take |
|---|---|
| `examples/extensions/subagent` (bundled) | Spawn-based worker pattern, JSON-mode stream parsing, rendering. **Reused as the worker-runner base pattern.** |
| `pi-conductor` (npm, pre-release) | Closest conceptual cousin: LLM orchestrator + `handoff` envelope + visit caps + resumable runs. We borrow **visit/turn caps** and **structured handoff enforcement**; we differ in reactive missions (vs manifest roles), conductor-in-main-session, and context (not USD) budgets. Candidate benchmark arm for the experiment (§12). |
| `@mjasnikovs/pi-task` (AGPL) | "Built for local LLMs": **loop detector, failure classifier, retry-with-sharper-emphasis** — borrowed as concepts (not code). |
| `pi-squad` | DAG + parallel + independent **review gate** + digest-with-overflow-to-file. We borrow the review-gate idea for `complete_plan`; its DAG core is exactly what we deliberately dropped. |
| `pi-subagents-j0k3r` | Polished worker machinery incl. live steering; no plan level. Reference for v1.1 RPC/steering work. |

**Our differentiators:** context budgeting as an enforced first-class quantity;
reactive soft-outlook execution; conductor = the user's main session; recovery artifacts
in `~/.pi/plans/`.

A 2026-08-21 survey of the pi-package ecosystem (plan/todo/subagent/multi-model
packages, ~16 candidates) reinforced these choices and motivated M6-pre — see
`RESEARCH.md §1`.

## 3. Core concepts

| Term | Meaning |
|---|---|
| **Conductor** | The user's main pi session. It plans incrementally, dispatches tasks, reads digests, decides commits, and talks to the user. No hidden orchestrator process. |
| **Worker** | A short-lived `pi --mode rpc` subprocess with a fresh (or resumed) session, a narrow mission, bounded attached context, default coding tools, and a mandated report format. Dumb: it cannot affect the plan. |
| **Plan** | A record in `~/.pi/plans/<plan-id>/`: goal, target repo, growing task log, advisory outlook, final report. The single source of truth. |
| **Task** | One dispatched worker run: `running → done | failed | cancelled | interrupted`. Each task keeps a report file, its worker session file, and git-state bookkeeping. |
| **Report** | Worker's final structured message (cap 8KB), saved to disk. Injected (in full) into tasks the conductor explicitly attaches it to. |
| **Digest** | ≤1.5KB section of the report (`### Digest`). The only per-task content that enters conductor context. |
| **Outlook** | Advisory ordered list of intended-but-undispatched tasks. Items are bare strings (back-compat) OR objects `{title, profile?, detail?, mission?}` — the "Epic sub-task" shape (M8): `profile` = intended model profile, `detail` = 1–3 sentences of what/why, `mission` = optional pre-drafted mission, which is **advisory** — the conductor reuses/adapts it at dispatch (§8.2). Drives the progress UI and re-briefing; freely editable; not a contract. |

## 4. Architecture

```
                        ┌────────────────────────────────────────────┐
                        │  MAIN PI SESSION  (cwd: anywhere)          │
 user ⇄ chat/steer/esc ⇄│  conductor LLM  +  delegation extension    │
                        │    tools: start_plan, dispatch_task,       │
                        │          set_outlook, complete_plan,       │
                        │          plan_status                       │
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
          final-report.md    written by complete_plan
```

- **Serial guarantee:** the executor refuses a second `dispatch_task` while one is running.
- **Abort propagation:** Esc in the main session aborts the running tool call → the tool's
  `ctx.signal` fires → SIGTERM (5s) → SIGKILL on the worker.
- **User messages while a worker runs** queue as steering and reach the conductor at the
  next decision point (task boundary) — native pi message-queue semantics, zero extra code.

## 5. Lifecycle

### 5.1 Normal flow

```
user: "Let's do a polish pass on ThinkPython"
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
- `context_budget_exceeded`, `max_turns`, `loop_detected` → `failed` with that reason and a
  **partial report** (last assistant text + git state) so the conductor can split the task
  or continue it with a follow-up mission referencing the partial report.
- No automatic retries — retry policy is the conductor's (it has the context to judge).

### 5.3 Task continuation

`dispatch_task(resumeTaskId="t7")` spawns a new worker with `--session <t7 session file>`
and a "continue where you left off" preamble (original mission + partial report + current
git state). The worker remembers its own prior work. Default for failed tasks is **fresh
re-run**; resume is available for tasks that made substantial progress.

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

**M6-pre.4 — power-failure / interruption resilience (R1–R5, 2026-08-21).** The list
above assumes the pi harness itself is alive. After a *sudden death of the main process*
(power loss, `kill -9`) the following was added — all additive-only to the state format
(old plans without the new fields recover exactly as before):

- **R1 — orphaned-worker kill.** `executeTask` records the worker's `pid` +
  `/proc/<pid>/stat` field 22 (starttime) in the task record at spawn. The recovery scan,
  for a stale-`running` task (missing/stale heartbeat — the M4 grace logic still
  `continue`s on a fresh heartbeat, preserving the cross-session fix), KILLS the
  orphaned worker (SIGTERM → 5s → SIGKILL, the same ladder as a user abort) **only when
  its pid is alive AND its starttime matches** (defeats PID reuse); absent pid or
  mismatch → no kill (back-compat). The scan then notifies "killed N orphan worker
  process(es)" — the decision is never silent. Platform nuance: a pi worker whose stdout
  is a pipe to its (dead) conductor dies of EPIPE/SIGPIPE on its next stdout write, so an
  orphan's natural life is bounded by its next event emit; R1's kill path covers the case
  where it is still alive at scan time (e.g. blocked in a long bash command).
- **R2 — session-file sanitization.** Before any `resumeTaskId` spawn,
  `sanitizeSessionFile` drops trailing corrupt JSONL lines from the worker session file
  (warns with bytes dropped) — a power cut mid-append can't poison the resumed session.
- **R3 — partial-report backfill.** When the scan stamps `interrupted`, it extracts the
  last assistant text from the worker session file and writes a partial `report.md`
  (marked *recovered*) + derived digest — same shape as the guard-abort partial reports,
  so the `plan_status` re-brief looks identical regardless of *how* the task died.
- **R4 — git-state backfill.** The scan records postSha / `git status --porcelain` /
  changedFiles-vs-preSha on the interrupted task (fields previously written only at task
  end), so the next dispatch's WORKING STATE preamble is complete after a power loss.
- **R5 — harness-kill drill.** `test/scripts/m6-crash-drill.sh`: dispatch a paced task
  (`sleep` between steps so the orphan is still alive), `kill -9` the **conductor** only
  → the worker orphans and survives → a fresh session's recovery scan kills it +
  backfills → the resumed run completes with no redo (drill.txt exactly lines 1..300).

## 6. State format

### 6.1 `~/.pi/plans/<plan-id>/plan.json` (atomically rewritten on every change)

```jsonc
{
  "id": "20260820-093012-thinkpython-polish",   // <YYYYMMDD-HHMMSS>-<goal slug ≤3 words>
  "version": 1,
  "goal": "Polish pass over the ThinkPython textbook",
  "repo": "/home/titus/Documents/Projects/ThinkPython",
  "createdAt": "...", "updatedAt": "...",
  "status": "active",                            // active | complete | aborted
  // M8: items are bare strings (back-compat) OR "Epic sub-task" objects
  // {title, profile?, detail?, mission?} — pre-drafted missions are ADVISORY
  // (the conductor reuses/adapts them at dispatch, §8.2). Stored pass-through
  // (as given); rendering is compact (`[profile] title`) or full (the /plan
  // overlay `p` view, §9.2).
  "outlook": ["Polish chapter03",
              { "title": "Polish chapter04", "profile": "main",
                "detail": "Deep pass over chapter04: …", "mission": "…" }],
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
      // M6-pre.1: resolved worker model info (all optional; omitted when no profile
      // system is in play — back-compat). profile = resolved name, or "custom" when
      // explicit model/thinking params deviated from the resolved profile.
      "profile": "coder",
      "model": "Lemonade/Qwen3-Coder-Next-GGUF",
      "thinking": null,                          // null = no --thinking flag passed
      // M6-pre.4 (R1): worker process identity at spawn (all optional; used by the
      // recovery scan's orphan-kill — pid alive AND starttime match → kill)
      "pid": 48211, "pidStartTime": "189234567"
    }
  ]
}
```

Worker model/thinking per task is resolved at dispatch time (`dispatch_task` params →
profile → config → conductor; §8.1/§11) from the config's `profiles`/`defaultProfile`
(§11).

### 6.2 Worker report format (mandated by the mission template, §7.3)

```markdown
### Digest                     ← ≤5 bullets, ≤1.5KB — the only part the conductor sees
- ...
## Summary                     ← what was done, why
## Files Changed               ← path — one-line what/why
## Verification                ← checks run (py_compile, link checks, …) and results
## Open Issues / Needs Decision← items requiring author judgment, or "None"
```

Full report cap 8KB (mission-instructed; executor truncates-and-flags on overflow rather
than failing the task). If the worker omits `### Digest`, the executor falls back to the
first 1.5KB of the final text and flags `digest: derived` in the tool result.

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
pi --mode rpc \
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
  (works for global installs, bun, etc.).
- **Transport is RPC mode** (`RpcTransport`, `--mode rpc`, stdin pipe): JSONL commands
  (`prompt` / `steer` / `abort`) on stdin, events on stdout; the mission is delivered as
  a `prompt` command. `agent_settled` ends the run (process exit remains the fallback for
  crashes/kills). `steer()` queues a mid-task message (used by the context-watchdog nudge
  and budget stop); `abort()` is graceful — RPC `abort`, then 10s SIGTERM / 15s SIGKILL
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
    (Option C unchanged):** if the worker delivered a valid final report, the task is recorded
    `done` + `overBudget: true` (report gains an `<!-- over-budget: … -->` marker and stays
    resumable); empty report → `failed`.
- **Turn cap:** `turns > maxTurns` (default 60) → abort, `max_turns`.
- **Loop detector:** identical (toolName + normalized args) called ≥3× consecutively →
  warn (log + continue); ≥5× → abort, `loop_detected`. (Mid-task injection is available
  via the RPC transport — used by the context-watchdog nudge.)
- **Abort (Esc/signal):** RPC `abort` (graceful) → 10s SIGTERM → 15s SIGKILL; partial
  report + git state preserved; status `cancelled` (user Esc) or `interrupted`
  (crash-detected).

### 7.3 Mission prompt assembly (user message of the worker)

```
Task <id>: <title>

MISSION
<mission text — conductor-authored; should name exact file paths and acceptance criteria>

CONTEXT FROM PRIOR TASKS                 ← one block per attachReports entry (full report)
## Report t1: <title>
<report.md contents>                     ← total attached content capped (default 4× report cap);
<…>                                      ←   overflow → dispatch rejected with an actionable error

WORKING STATE                            ← only on resumeTaskId / dirty-tree continuation
- This continues interrupted task t7. Its partial report:
<partial report>
- The repo has uncommitted changes from that task:
<git status --porcelain + short diffstat>

REQUIREMENTS
- Work autonomously; stay within the mission's scope.
- Do NOT commit to git. Do NOT create files outside the mission's scope (temp files: /tmp).
- If the work is larger than you can finish well, stop cleanly and report exactly what remains.
- End with your final report in EXACTLY this format (full report ≤ 8KB):
  <report format from §6.2>
```

`--append-system-prompt` carries a short **worker protocol** (~15 lines): identity
("you are a focused worker with one narrow mission"), scope discipline, verification
expectation (run the repo's own checklist on touched files where feasible), report format.

## 8. Conductor interface

### 8.1 Tools (all extension-registered; v1 set)

**All five tools are ALWAYS-ACTIVE (M8, KV-stable).** Tool schemas ride in the LLM
request PREFIX: activating/deactivating them (pre-M8 `setActiveTools` on plan
start/complete) forced a full KV re-prefill of the conductor session at both
transitions. The five tools are now registered permanently active and
`setActiveTools` is never called mid-session. Accepted cost: ~1KB of tool
descriptions ride in every pi session's requests even with no plan (one-time;
the prefix stays cached). No config knob. The "no plan" guard is purely the
runtime check in `dispatch_task` / `set_outlook` / `complete_plan` ("No active
plan in this session — call start_plan first"). Worker recursion is still
prevented by the workers' `--no-extensions` spawn (unchanged).

| Tool | Params (TypeBox) | Behavior |
|---|---|---|
| `start_plan` | `goal: string`, `repo?: string` (default cwd), `outlook?: Array<string \| {title, profile?, detail?, mission?}>` (M8) | Creates `~/.pi/plans/<id>/plan.json`, injects/refreshes the conductor-protocol message, returns plan id + state summary — the result **echoes back the stored outlook shape**, one line per item (compact form + a field-presence suffix for object items, e.g. `[main] Append drill one (detail, mission)` / `Append drill two (title only)`; never the full detail/mission text) so the conductor can self-correct against what actually landed (M8). Fails if session already owns an active plan. |
| `dispatch_task` | `mission: string`, `title?: string`, `attachReports?: string[]`, `resumeTaskId?: string`, `contextBudgetTokens?: number` (per-task override), `maxTurns?: number`, `profile?: string`, `model?: string`, `thinking?: string` (M6-pre.1) | Runs one worker (§7). Model/thinking resolve per dispatch: `params → profile → config → conductor session`, where a selected profile is authoritative for its own dimensions; unknown profiles and invalid model/thinking combinations (e.g. thinking on a non-reasoning model, or an unsupported thinking level) reject with an actionable error before any task is created (pure, exported `resolveWorkerModel`; capability lookup via `ctx.modelRegistry`, warn+pass-through on registry miss). The tool description appends the live profile table (§11). Fails if no active plan or another task is running. Returns: status, digest, failure info, changed files, usage/peak-ctx, report path. Tool result carries an explicit next-step nudge ("Plan <id> active: m outlook items, 0 running — dispatch next, update outlook, or complete."). |
| `set_outlook` | `titles: Array<string \| {title, profile?, detail?, mission?}>` (M8) | Replaces the advisory outlook; the result echoes the stored outlook shape like `start_plan` does (self-correction affordance, M8). |
| `complete_plan` | `summary: string` | Writes `final-report.md` (summary + per-task index with digests + aggregated "Needs Decision" items + `git log --stat` of plan commits), sets status `complete`, clears widget. Protocol requires independent verification first (§8.3). |
| `plan_status` | — | Read-only: active plan state (goal, repo, task log w/ digests, outlook, counts) + any stale/interrupted plans found on disk (recovery affordance). |

Tool descriptions + `promptGuidelines` teach the conductor the loop. Long-running
`dispatch_task` supports live rendering (§9.3).

### 8.2 Conductor protocol (injected, not system-prompt)

While a plan is active, the extension ensures one persistent custom message
(`customType: "delegation-protocol"`, display off) exists in the session; it is
re-injected if compaction removes it (checked in `before_agent_start`). Content (~300
tokens):

- A plan is active. Advance it with `dispatch_task`; after each result, decide: dispatch
  next / `set_outlook` / ask the user / `complete_plan`.
- **Pick a profile per task** (M6-pre.1): mechanical/bulk → `fast`; well-scoped
  implementation → `coder`; `main` (default) for general work, verification, and initial
  reasoning; escalate to `deep` only when a task is genuinely design/
  architecture/judgment-heavy.
- **`[Plan feedback]` messages are plan-level direction** (M6-pre.2): before the next
  `dispatch_task`, act on them — update `set_outlook`, re-scope the mission, or state
  why you're not changing course. Never silently ignore them.
- **Author the outlook substantively (M8):** each item is an object with a `profile`
  and a 1–3 sentence `detail`; pre-draft a `mission` for non-trivial items so the user
  can read the intended plan in the /plan overlay (`p` view). Pre-drafted missions are
  **advisory** — at dispatch, **reuse/adapt** the item's pre-drafted mission rather than
  silently diverging from what the user read.
- **`start_plan` / `set_outlook` results echo the stored outlook shape** (compact line
  + field-presence suffix per item, M8) — check it against what you intended and
  self-correct with `set_outlook` if fields were dropped or mangled (observed
  local-model failure mode).
- Never perform worker work yourself (you may read files and run checks to *verify*).
- Weigh user messages at every decision point; fold their feedback into missions.
- Missions must name exact paths and acceptance criteria; attach prior reports when their
  content matters.
- On failure: re-run fresh, resume, re-scope, or drop — your call; say what you chose.

When no plan is active, the session is 100% normal (no injected message, no guidelines).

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
   → Polish chapter04 (functions)
```

Idle-with-plan: `… · 3 done · 12 planned · idle`. Cleared on `complete_plan`.

### 9.2 `/plan` overlay (custom TUI, read-only; `ctx.ui.custom`, TUI mode only)

- **Tasks pane:** `id · status icon (✓ ✗ ⏳ ↷⌀) · title · peak ctx · duration · profile
  tag`; when a line overflows the width, meta fields are dropped in the order
  hints → duration → ctx — the **profile tag is retained preferentially** (M8).
- **Outlook pane:** planned tasks — bare strings render as-is, object items render
  compact as `[profile] title` (brackets only when a profile is set); stale-marked if
  the task already ran under a different title (matched on the item's `title`).
- **Report browser:** select task → `r` → read-only pager of `report.md` (and
  partials); `m` → read-only pager of the task's *mission* text (what it was
  actually told to do — M6-pre.2). Both pagers **word-wrap at the terminal
  width** — long lines are wrapped, never clipped.
- **Plan "Epic" view (M8):** `p` → read-only pager of the whole plan: id, full goal
  (wrapped, never truncated), repo, created/updated, every outlook item (compact line
  + `detail:`/`mission:` continuations for object items), then the executed task log
  (status, profile, ctx, duration, digest first bullet).
- **Goal view (M8):** `g` → read-only pager of the full goal text, never truncated.
- **Live view:** `l` while a task runs → less-like, read-only pager over the
  running task's **full session transcript** (`~/.pi/plans/<id>/tasks/<t>/
  session.jsonl`, re-read per refresh and size-cached; rendered via
  `transcriptLines()`: assistant text, the worker's real thinking with a `◆ `
  prefix — the `… thinking` placeholder is gone (M8) —, tool lines, one-line
  tool results, bash executions). Word-wrapped at the terminal width;
  **head-anchored with stick-to-tail**: pinned to the tail while new output
  streams; `↑`/`k` (also pageUp/home) releases the tail and holds position;
  `↓`/`j` (pageDown) or `end` re-sticks at the tail. The in-flight assistant
  text/thinking partial line is appended last while streaming (→/✗/⚠ lines
  supersede it); when the transcript is absent or still empty (run just
  started), the live stream's tail buffer is used as the body instead.
- **Hint line:** `↑/↓ select · r report · m mission · l live · p plan · g goal ·
  f feedback · esc close`.
- **Framed feedback (M6-pre.2):** `f` opens a single-line input; Enter sends
  `[Plan feedback] <text>` as a **real user message** via `pi.sendUserMessage` — it
  appears in the transcript exactly like user input (no hidden channel); Esc cancels the
  input. Delivery (`pickFeedbackDeliverAs`): `followUp` while a worker runs (consumed at
  the next decision point), `steer` while the conductor is mid-turn, plain send when
  idle. The conductor must act on it before the next dispatch (§8.2).
  Non-overlay fallback: **`/planfb <text>`** works in all modes (TUI or print) — same
  framed message, no overlay needed.
- Review is read-only: the human never edits plan state (no inline outlook/title
  editing, no reordering UI) — all plan mutation stays conductor-owned.
- `Esc` closes back to chat. Non-TUI modes: `/plan` prints a text summary instead.

### 9.3 Tool-row rendering

- `dispatch_task` call: title, mission preview, attached report ids; `profile` shown
  when given (M6-pre.3).
- Live (streaming): last tool line + text tail + `◆ `-prefixed worker thinking (M8: the
  real streamed thinking text replaces the `… thinking` placeholder) + `ctx NNk/NNNk ▓▓▓░░░░░ p% · turn n`
  — the denominator is the **effective budget** and the line turns warning-colored at/over
  the **75%-of-budget warning tier**. The fill bar uses k-notation for both numerator and
  denominator (e.g. `ctx 98k/131k ▓▓▓▓▓▓░░ 75%`); bare `ctx NNk` when the budget is unknown.
  The print-mode console fallback stays quiet: only →/✗/⚠ lines stream to the console.
- Result: status icon, digest, changed-file count, `turns ↑ ↓ R W · ctx peak · duration`,
  report path; **`· <profile> · <thinking|no-thinking>`** appended when a profile was in
  play (M6-pre.3); expand (Ctrl+O) → full digest + open-issues list. Done tasks that
  finished at the hard ceiling carry a `⚠ over budget` indicator (and `· ⚠over` in the
  collapsed stats line); task lists flag them `⚠ over-budget`.
- The widget line (§9.1) appends the running task's profile (e.g. `… t4 running 2m13s ·
  ctx 41k · coder`); `plan_status` task lines and the `final-report.md` per-task index
  include profile/thinking (all additive — back-compat rows unchanged).

### 9.4 Notifications

- Plan start/complete/aborted → `notify`.
- Task failure → `notify(warning)` with reason (conductor still gets the tool result).
- Startup recovery scan finds interrupted plans → `notify(info)` once.

## 10. Git policy

- **No auto-commit. Workers never commit** (worker protocol + mission requirement).
- The executor records, per task: `preSha`, post-task `git status --porcelain` summary,
  `changedFiles`, and a short diffstat — standardized "what did this task do" bookkeeping,
  fully recoverable after interruption. Non-git repo → fields omitted, plan still works.
- **The conductor decides commits** (it has normal bash): commit when a task's work
  stands alone; leave WIP dirty. The next dispatch's WORKING STATE preamble tells the
  next worker about uncommitted changes, so dirty trees are a supported, communicated
  condition — never a silent one.
- Suggested commit message convention (conductor prompt): `plan <id> t<n>: <title>`.
- Reports/sessions/plan.json live in `~/.pi/plans/` — **never inside the repo**.

## 11. Configuration

`~/.pi/agent/delegation.json` (global) ← overridden by `<repo>/.pi/delegation.json`:

```jsonc
{
  "contextBudgetTokens": 131072,   // single-budget: hard ceiling for graceful abort; nudge at 75%
  // contextWarnTokens — DEPRECATED / IGNORED: removed from the config surface. Legacy configs
  // containing this key are harmlessly ignored (unknown-key path).
  "reportCapBytes": 8192,         // worker report cap (instructed + enforced-truncate)
  "digestCapBytes": 1536,         // conductor digest cap
  "maxAttachedReportBytes": 32768,// total attached context per dispatch (4× report cap)
  "maxTurns": 60,                 // per-worker turn cap
  "loopThresholdWarn": 3,         // identical consecutive tool calls
  "loopThresholdAbort": 5,
  "model": null,                  // optional worker model override "provider/id"
  "thinking": null,               // optional worker thinking level override
  "gitRecord": true,              // record preSha/dirty state per task

  // M6-pre.1: named model profiles (RESEARCH.md §4.1). Profile = name →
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

**Profiles (M6-pre.1):** repo-level config merges over global — same-named repo profile
entries REPLACE global entries; repo `defaultProfile` wins when set. `description` is
load-bearing (it's what the conductor sees when choosing); keep each ≤ ~15 words. No
profile uses `off` today: true thinking-off needs a dedicated Lemonade model entry with
tuned parameters (future `*-nt` entries enable off-profiles with no code change). Model
IDs use the canonical `Lemonade` provider (the local server serves one model at a time).

Rationale (measured against ThinkPython): chapter worker starts ≈13–15k tokens
(system + AGENTS.md + mission + 1 dep report + ~21KB chapter); typical end-of-task
40–80k; large chapters can reach 90–110k. **131_072** (≈ half the 262k window of local
models) provides headroom for mid-to-large tasks while keeping context small. All values
are tunable knobs; the pilot logs `peakContextTokens` per task so we set them from data.
Per-profile budgets (optional, `contextBudgetTokens` on a profile object) and dispatch-param
overrides follow: param > profile > global.

## 12. Experiment plan (ThinkPython pilot)

**Scope (pilot first):** conventions task + 4 chapter tasks (incl. ch19, the largest
reading) + final consistency pass over the 4 ≈ 6 tasks. Then, if the machinery holds:
full 20-chapter pass.

**Arms (same scope, same model — local Qwen 27B via unsloth server):**

1. **Baseline:** single plain pi session, one prompt, no delegation.
2. **Delegation (this extension).**
3. *(optional)* **pi-conductor** off-the-shelf (explicitly supports local providers) —
   reference/benchmark only.

**Metrics (all from plan.json / session usage / git):**

- Wall time per arm; per-task peak context (mechanically: the nudge fires at 75% of the
  effective budget, graceful abort above it — must stay well under the ceiling,
  target < ~75%).
- Total tokens (in/out/cache) per arm.
- Quality: human review of diffs (fixes made, regressions introduced, missed issues).
- Recovery drill: `kill -9` mid-task in arm 2 → restart → resume → verify clean continuation.
- Conductor reliability: count of protocol lapses (conductor doing worker work, missed
  dispatches, malformed missions) — informs protocol-prompt iteration.

**Success bar (proposed):** arm 2 finishes the scope with peak contexts under the
75%-of-budget suggested target on ≥80% of tasks (where the one-shot nudge fires), none
above the ceiling, quality ≥ baseline on human review, and the recovery drill works
end-to-end.

## 13. Roadmap

**M6-pre (delivered 2026-08-21):** multi-model dispatch (named model profiles,
§11/§8.1), framed plan feedback (§9.2/§8.2), UI surfacing (§9.3), and power-failure
resilience R1–R5 (§5.4) — done and verified after the M5 pilot.

**M8 (delivered 2026-08-23/24):** conductor KV stability — all five tools
always-active, no `setActiveTools` mid-session (§8.1); worker thinking visibility —
`◆ `-prefixed real thinking in the TUI live views (§9.2/§9.3); plan-structure upgrade —
outlook items `string | {title, profile?, detail?, mission?}` with the protocol's
outlook-authoring duty and the start_plan/set_outlook result echo
(§3/§6.1/§8.1/§8.2); overlay `p` (plan "Epic") and `g` (full goal) views +
tasks-pane profile retention (§9.2). **ROLES — named persistent role sessions
(e.g. architect/reviewer back-and-forth loops): DEFERRED to a future planning round**
(M8 decision, 2026-08-23): `resumeTaskId` covers task continuity, but there is no
cross-mission role memory; M8 neither designs nor stubs them.

**M9 (delivered 2026-08-25):** single-budget context system replacing the old two-tier
watchdog: default **131_072 tokens** with a one-shot nudge at 75% of the effective budget,
per-profile `contextBudgetTokens` (optional, parsed from config), dispatch-param override
(precedence: param > profile > global), per-profile effective budget in the conductor's
profile table + protocol retry doctrine (`context_budget_exceeded` → re-run with a LARGER
budget (+50–100k) + sharpened mission), live fill bar + percent UI, and deprecated
`contextWarnTokens` removed from the config surface. (See T1–T4 reports in HANDOFF.md.)

**v1 (this design):** as specified. RPC-mode workers. Conductor steering only (user-facing
mid-task steering remains v1.1).

Model-switch efficiency note (2026-08-21): switching conductor sessions across
multi-profile dispatches re-prefills the conductor's large KV cache; the root cause
(llama.cpp KV cache sized too small → eviction → full re-reads) was found and fixed
(KV cache quadrupled). See HANDOFF.md operational notes for details and the open
v2 idea of keeping the conductor context lean.

**v1.1:**
- RpcTransport (`--mode rpc`) — **delivered**: one-shot budget nudge + graceful abort;
  **open**: interactive mid-task steering from the overlay/user, in-flight `get_state`.
- Specialist agent definitions (`agents/*.md`, frontmatter: name, model, tools) — enables
  e.g. a local VLM "ocr" worker; `dispatch_task(agent="…")`.

**v2 (only if warranted by pilot data):**
- Parallel dispatch (ready-set scheduling; outlook gains optional `dependsOn`) — the
  serial core doesn't change.
- Per-task git worktrees; auto-compaction of the conductor when its context crosses a
  threshold (safe: truth is on disk); plan telemetry export (CSV/JSONL) for experiment
  tracking; packaging as a shareable pi package.

## 14. Risks & mitigations

| Risk | Mitigation |
|---|---|
| 27B conductor lapses in the tool loop (does work itself, forgets to dispatch, malformed missions) | Protocol message + explicit next-step nudges in every tool result; tool param validation with actionable errors; pilot measures lapse rate and the prompt is iterated |
| Worker ignores report format (local-model drift) | Format in *both* system append and mission; executor fallback (derived digest) + flag; failure is never silent |
| Worker loops / rambles (small-model failure mode) | Turn cap, loop detector, context watchdog — all abort with partial report + reason |
| pi JSON-stream shape drift across versions | Defensive parsing (unknown events ignored); pin expected pi version in README; integration smoke test in M1 |
| Long single tool call (minutes) in TUI | Proven pattern (bundled subagent example streams via `onUpdate`); throttled updates |
| `--session <path>` creation semantics differ from expectation | Verified in M1 before building on it; fallback: `--session-dir` + session-id capture |
| Two plans / stale state confusing the user | One-active-plan-per-session rule; recovery scan surfaces *all* non-terminal plans with repo + age |

## 15. File layout & build milestones

```
PiDelegation/
├── README.md                  orientation + setup + pi version pin
├── DESIGN.md                  this document
└── .pi/
    └── extensions/
        └── delegation/
            ├── index.ts       # entry: register tools/commands/events; wire modules
            ├── types.ts       # Plan, Task, TaskStatus, FailureReason, Config
            ├── config.ts      # defaults + global/repo config loading
            ├── plan-store.ts  # ~/.pi/plans IO, atomic writes, recovery scan
            ├── worker.ts      # spawn, JSONL stream parse, guards, abort, report extract
            ├── prompts.ts     # worker protocol (system append), mission assembly, report format
            ├── conductor.ts   # protocol message text + (re)injection logic
            └── ui.ts          # widget, /plan overlay, tool renderers, notifications
```

No build step (jiti loads TS directly). No runtime npm deps expected (node built-ins +
pi packages only); `package.json` added only when packaging for sharing.

| Milestone | Delivers | Verification |
|---|---|---|
| **M0** scaffold | repo layout, types, config, plan-store (atomic write, recovery scan) | write/read/crash-kill the writer; scan finds stale plans |
| **M1** worker runner | spawn + stream parse + live updates + guards + report extract + resume; verify `--session <path>` semantics | hidden `/delegation-test <mission>` command; kill mid-run; inspect session file; resume it |
| **M2** conductor tools | start_plan / dispatch_task / set_outlook / complete_plan / plan_status + protocol injection + widget | scripted 3-task plan in a scratch repo (incl. one forced failure + retry) |
| **M3** UI | `/plan` overlay (tasks/outlook/reports/live tail), tool-row rendering, notifications | manual TUI pass: steer, Esc-cancel, report paging |
| **M4** handoffs & review | git-state recording, recovery drill, final report + review-gate protocol | `kill -9` mid-task → new session → `plan_status` → resume → complete; review checklist exercised |
| **M5** pilot | ThinkPython 4-chapter pilot (arm 2) + baseline (arm 1) [+ optional arm 3] | **DONE 2026-08-20** — success bar PASS (metrics table vs §12; see HANDOFF.md M5 entry) |
| **M6-pre** (2026-08-21) | M6-pre.1 model profiles + per-dispatch selection; M6-pre.2 framed plan feedback; M6-pre.3 UI surfacing; M6-pre.4 power-failure resilience R1–R5 | **DONE 2026-08-21** — live 3-task mixed-profile plan spawned correct `--model`/`--thinking` per task; mid-task feedback consumed at the task boundary (conductor updated outlook); R5 harness-kill drill A1–A7 all PASS (`test/scripts/m6-crash-drill.sh`) |
| **M6** (open) | pi-package packaging/sharing; M5 re-validation — re-scoped 2026-08-21 (user) as a full 20-chapter profile-mixed editorial pass on ThinkPython from main@4866fc6 | **Editorial pass DONE 2026-08-22** (22/22 tasks, 0 failures, all success-bar items PASS; see HANDOFF "M6 editorial pass done & verified"). Packaging remains (deferred behind M7) |
| **M7** (2026-08-22) | ThinkPython examples restructure: per-chapter `examples/` dirs of production-style, concept-bounded examples replacing demos; exercise-coverage gap fill (ch03); unittest suites where book-taught (ch19+) | **DONE 2026-08-22** — 24-task plan, zero task failures; merged to ThinkPython `main` as bfc808c (see HANDOFF "M7 kickoff notes") |
| **M8** (2026-08-23/24) | Conductor KV stability (all five tools always-active), worker thinking stream (`◆ ` lines in TUI live views), plan-structure upgrade (outlook items w/ profile/detail/pre-drafted mission) + overlay `p` (plan "Epic") / `g` (goal) views | **DONE 2026-08-23/24** — t7 live TUI verification: b–f PASS, a PARTIAL (model structured-output compliance, not a UI defect — mission rendering covered by the headless t5 test); see HANDOFF "M8 done & verified" |

---

### Appendix A — Decision log (abridged)

- Upfront DAG + separate planner → **dropped** (conductor re-decides every boundary anyway;
  surprises are the common case in editorial work; reactive missions get strictly better
  information per task). Soft outlook retained for progress + re-brief.
- Conductor = hidden spawned session (pi-conductor style) → **rejected** in favor of
  conductor = user's main session (direct conversation; native steer/cancel).
- Subprocess workers (JSON mode) over in-process SDK (simpler v1; serial makes overhead
  negligible; server-side model means no reload cost). RPC interface reserved for v1.1.
- Auto-commit → **rejected**; conductor-decided commits + standardized git-state recording.
- Reports in repo (`editorial-pass/` style) → **rejected**; `~/.pi/plans/` per user
  preference (recoverable, out of git).
- Numbers: 131k budget (single-budget, 75% nudge) / 8KB report / 1.5KB digest / 60 turns — initial values, tunable,
  to be set from pilot telemetry.
- Cross-session recovery-scan false-stamping (any new session start — even a
  quick load-check `pi -p` — stamped another live window's running task
  `interrupted`) → **heartbeat liveness** (executor stamps `task.heartbeatAt`
  ~every 10s while the task runs; the startup scan only interrupts tasks
  whose heartbeat is >30s old or missing; decided with user 2026-08-20, M4).
- **M6-pre (2026-08-21):** canonical worker provider **`Lemonade`** (the local
  server serves one model at a time); four named profiles with **`main`
  (Qwen3.8-27B, `medium`) as default** (`deep` xhigh / `coder` no-thinking /
  `fast`); deviated dispatches (explicit `model`/`thinking` off-profile) record
  **`profile: "custom"`**; no profile uses `off` yet (needs dedicated `-nt` model
  entries with tuned parameters — no code change needed later); model/thinking
  validation via **`ctx.modelRegistry`** (the sanctioned capability lookup) with
  **warn + pass-through** on registry miss; a selected profile is authoritative
  for its own dimensions (no fall-through to config/conductor).
- **M6-pre plan review (2026-08-21):** **NO human editing of the plan** — the
  overlay is read-only; humans give *framed feedback* (`f` / `/planfb`) that the
  protocol requires the conductor to act on before the next dispatch. The
  feedback message is a real user message (visible in the transcript), never a
  hidden channel.
- **M6-pre power-failure resilience (2026-08-21, R1–R5):** orphaned workers are
  identified by **pid + `/proc` starttime** (defeats PID reuse) and killed by the
  recovery scan (SIGTERM→5s→SIGKILL, notified); worker session files are
  sanitized before resume (R2); interrupted tasks get a **partial-report +
  git-state backfill** (R3/R4) so `plan_status` looks identical regardless of
  how the task died. Additive-only state format; old plans recover unchanged.
