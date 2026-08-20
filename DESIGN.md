# PiDelegation — Design

A pi extension for **conductor-driven, serial subagent delegation** optimized for
**local LLM inference**.

> Status: design v1 (agreed via discussion 2026-08-19/20). See `README.md` for orientation.

---

## 1. Goals

1. **Keep every LLM context small.** Local 27B-class models slow down as context grows.
   Each worker starts fresh with a narrow mission and bounded inputs; a watchdog enforces
   a per-task context budget (default 96k, target ceiling 128k).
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
- Mid-task steering of workers (v1.1, via RPC transport).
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

## 3. Core concepts

| Term | Meaning |
|---|---|
| **Conductor** | The user's main pi session. It plans incrementally, dispatches tasks, reads digests, decides commits, and talks to the user. No hidden orchestrator process. |
| **Worker** | A short-lived `pi -p --mode json` subprocess with a fresh (or resumed) session, a narrow mission, bounded attached context, default coding tools, and a mandated report format. Dumb: it cannot affect the plan. |
| **Plan** | A record in `~/.pi/plans/<plan-id>/`: goal, target repo, growing task log, advisory outlook, final report. The single source of truth. |
| **Task** | One dispatched worker run: `running → done | failed | cancelled | interrupted`. Each task keeps a report file, its worker session file, and git-state bookkeeping. |
| **Report** | Worker's final structured message (cap 8KB), saved to disk. Injected (in full) into tasks the conductor explicitly attaches it to. |
| **Digest** | ≤1.5KB section of the report (`### Digest`). The only per-task content that enters conductor context. |
| **Outlook** | Advisory ordered list of intended-but-undispatched task titles. Drives the progress UI and re-briefing; freely editable; not a contract. |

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
                                        │ `pi -p --mode json --session <task session file>`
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
  "outlook": ["Polish chapter03", "Polish chapter04", "..."],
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
      "startedAt": "...", "endedAt": "..."
    }
  ]
}
```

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
pi --mode json -p \
   --session <planDir>/tasks/<id>/session.jsonl \
   --name "task <id>: <title>" \
   [--model <provider/id>] [--thinking <level>] \
   --append-system-prompt <tmp worker-protocol.md> \
   "<assembled mission prompt>"
```

- cwd = `plan.repo`. Model/thinking inherited from the conductor session unless config or
  (later) agent definitions override.
- Spawned via the same `getPiInvocation()` technique as the bundled subagent example
  (works for global installs, bun, etc.).
- **Transport is behind an interface** (`start → events`, `abort()`) so v1.1 can swap
  JSON-mode for `--mode rpc` (enabling mid-task steering + graceful abort) without
  touching the rest of the extension.

### 7.2 Stream processing & guards

Parsed from the JSON event stream (defensively; unknown events ignored):

| Signal | Action |
|---|---|
| `message_update` (text/thinking deltas) | live tail → `onUpdate` (throttled ~1s) |
| `tool_execution_start/end` | one-line tool activity → `onUpdate` |
| `message_end` (assistant) | turn counter++; usage → peak-context tracking |
| `agent_end` / process exit | finalize: extract report, write files, status |

Guards (all configurable):

- **Context watchdog:** `usage.totalTokens > contextBudgetTokens` (default 96_000) →
  abort, `failureReason: context_budget_exceeded`, write partial report.
- **Turn cap:** `turns > maxTurns` (default 60) → abort, `max_turns`.
- **Loop detector:** identical (toolName + normalized args) called ≥3× consecutively →
  warn (injected note is *not* possible mid-JSON-mode; instead: log + continue); ≥5× →
  abort, `loop_detected`. (Mid-task injection is a v1.1 RPC feature.)
- **Abort (Esc/signal):** SIGTERM → 5s → SIGKILL; partial report + git state preserved;
  status `cancelled` (user Esc) or `interrupted` (crash-detected).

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

| Tool | Params (TypeBox) | Behavior |
|---|---|---|
| `start_plan` | `goal: string`, `repo?: string` (default cwd), `outlook?: string[]` | Creates `~/.pi/plans/<id>/plan.json`, injects/refreshes the conductor-protocol message, returns plan id + state summary. Fails if session already owns an active plan. |
| `dispatch_task` | `mission: string`, `title?: string`, `attachReports?: string[]`, `resumeTaskId?: string`, `contextBudgetTokens?: number`, `maxTurns?: number` | Runs one worker (§7). Fails if no active plan or another task is running. Returns: status, digest, failure info, changed files, usage/peak-ctx, report path. Tool result carries an explicit next-step nudge ("Plan <id> active: m outlook items, 0 running — dispatch next, update outlook, or complete."). |
| `set_outlook` | `titles: string[]` | Replaces the advisory outlook. |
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

- **Tasks pane:** `id · status icon (✓ ✗ ⏳ ↷⌀) · title · peak ctx · duration`
- **Outlook pane:** planned titles (stale-marked if the task already ran under a different title)
- **Report browser:** select task → `r` → read-only pager of `report.md` (and partials)
- **Live tail:** `l` while a task runs → streaming worker tail (text/thinking + tool lines)
- `Esc` closes back to chat. Non-TUI modes: `/plan` prints a text summary instead.

### 9.3 Tool-row rendering

- `dispatch_task` call: title, mission preview, attached report ids.
- Live (streaming): last tool line + text/thinking tail + `ctx NNk/96k · turn n`.
- Result: status icon, digest, changed-file count, `turns ↑ ↓ R W · ctx peak · duration`,
  report path; expand (Ctrl+O) → full digest + open-issues list.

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
  "contextBudgetTokens": 96000,   // watchdog abort threshold per worker
  "reportCapBytes": 8192,         // worker report cap (instructed + enforced-truncate)
  "digestCapBytes": 1536,         // conductor digest cap
  "maxAttachedReportBytes": 32768,// total attached context per dispatch (4× report cap)
  "maxTurns": 60,                 // per-worker turn cap
  "loopThresholdWarn": 3,         // identical consecutive tool calls
  "loopThresholdAbort": 5,
  "model": null,                  // optional worker model override "provider/id"
  "thinking": null,               // optional worker thinking level override
  "gitRecord": true               // record preSha/dirty state per task
}
```

Rationale (measured against ThinkPython): chapter worker starts ≈13–15k tokens
(system + AGENTS.md + mission + 1 dep report + ~21KB chapter); typical end-of-task
40–80k; large chapters can reach 90–110k. 96k sits above typical, below the 128k
comfort line. All values are tunable knobs; the pilot logs `peakContextTokens` per task
so we set them from data.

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

- Wall time per arm; per-task peak context (must stay < 128k; target < 96k).
- Total tokens (in/out/cache) per arm.
- Quality: human review of diffs (fixes made, regressions introduced, missed issues).
- Recovery drill: `kill -9` mid-task in arm 2 → restart → resume → verify clean continuation.
- Conductor reliability: count of protocol lapses (conductor doing worker work, missed
  dispatches, malformed missions) — informs protocol-prompt iteration.

**Success bar (proposed):** arm 2 finishes the scope with peak contexts < 96k on ≥80% of
tasks, quality ≥ baseline on human review, and the recovery drill works end-to-end.

## 13. Roadmap

**v1 (this design):** as specified. JSON-mode workers. Conductor steering only.

**v1.1:**
- RPC worker transport (`--mode rpc`): mid-task steering from the overlay/user, graceful
  `abort`, in-flight `get_state`.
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
| **M5** pilot | ThinkPython 4-chapter pilot (arm 2) + baseline (arm 1) [+ optional arm 3] | metrics table vs success bar (§12); tune §11 knobs from `peakContextTokens` data |
| **M6** (optional) | full 20-chapter pass; pi-package packaging; v1.1 RPC spike | — |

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
- Numbers: 96k budget / 8KB report / 1.5KB digest / 60 turns — initial values, tunable,
  to be set from pilot telemetry.
- Cross-session recovery-scan false-stamping (any new session start — even a
  quick load-check `pi -p` — stamped another live window's running task
  `interrupted`) → **heartbeat liveness** (executor stamps `task.heartbeatAt`
  ~every 10s while the task runs; the startup scan only interrupts tasks
  whose heartbeat is >30s old or missing; decided with user 2026-08-20, M4).
