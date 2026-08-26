# PiDelegation — Handoff / Current State

> Read order for a fresh session: **DESIGN.md** (the spec — it is the contract) →
> **this file** (state, operational notes, next milestone) → the code in
> `.pi/extensions/delegation/` (read top to bottom: types → config → plan-store →
> prompts → worker → conductor → ui → index).
>
> **Staleness note (post-M9 single-budget, 2026-08-25):** the old Option-C two-tier
> watchdog (warn at `contextWarnTokens` / hard ceiling at `contextBudgetTokens`) has been
> replaced by a **single per-task context budget** with default **131_072 tokens**, a
> one-shot wrap-up nudge at 75% of the effective budget, and graceful-above-budget abort.
> Per-profile budgets (optional `contextBudgetTokens` on a profile) and dispatch-param
> overrides follow: param > profile > global. Legacy configs still containing
> `contextWarnTokens` are ignored harmlessly. Recorded results (e.g. the M5 metrics)
> stand as written.

## State (as of 2026-08-24 — M0–M5 + M6-pre + M6 editorial pass + M7 (examples restructure) + M8 (conductor KV stability + plan visibility) all done; **remaining open scope: M6 packaging** (pi-package packaging/sharing) — see "M8 done & verified" below; M8 spec + decisions in "M8 kickoff notes" at the bottom (kept for the record))

- **M0 done & verified:** scaffold, types, config (global/repo layers), plan store
  with atomic tmp+rename writes, startup recovery scan (stale `running` →
  `interrupted`), collision-safe plan ids. Atomic-write crash-kill verified
  (SIGKILL mid-write of a 4MB plan.json → previous version intact).
- **M1 done & verified:** worker runner (`worker.ts`) + hidden
  `/delegation-test` command. Demonstrated end-to-end with the local model:
  fresh run, `kill -9` mid-run, recovery scan, resume (same session file, worker
  verified-and-finished instead of redoing work), `max_turns` guard live, plus
  fake-transport unit tests for every guard (`test/guards.test.mjs`, run with
  `node test/guards.test.mjs` — no LLM needed).
- **M2 done & verified:** conductor tools (DESIGN.md §8): `start_plan`,
  `dispatch_task` (attachReports w/ byte cap, resumeTaskId, per-dispatch
  contextBudgetTokens/maxTurns overrides, Esc→signal→cancelled wiring, serial
  lock shared with /delegation-test), `set_outlook`, `complete_plan` (writes
  `final-report.md`: summary + per-task index w/ digests + aggregated
  "Needs Decision" + `git log --stat --grep "plan <id>"`), `plan_status` (active
  plan + stale plans on disk). Conductor protocol message
  (`customType: "delegation-protocol"`, display off): injected via
  `pi.sendMessage(deliverAs: "steer")` at plan start AND re-injected in
  `before_agent_start` if compaction removed it; no plan → zero footprint
  (plan-driving tools also dynamically deactivated via `setActiveTools` —
  **SUPERSEDED by M8: all five tools are now always-active; `setActiveTools` is
  never called; see the M8 entry below**).
  Widget (§9.1): `⏳ <slug> · n done · m planned · [tN running 2m13s · ctx 41k | idle]`,
  live-updated (throttled 2s via new `runWorker` `onStats` callback), cleared on
  complete. Notifications: plan start/complete, task failure (warning).
  Minimal `dispatch_task` renderCall/renderResult (TUI; full live renderer is M3).
  Verification: scripted 3-task plan in a fresh scratch repo driven by the local
  Qwen as conductor in one print run — t1 done, t2 forced `max_turns` failure
  (per-dispatch `maxTurns=1`), fresh re-dispatch t3 done, t4 done,
  `complete_plan`; plan.json + final-report.md + partial failure report all per
  spec (demo artifacts: `~/.pi/plans/20260819-160215-m2-verification-three/`).
  New no-LLM test: `node test/tools.test.mjs` (fake ExtensionAPI, fake HOME,
  full plan lifecycle + protocol injection; 22 checks after the M3 pre-checks).
- **M3 pre-checks done & verified (2026-08-19):** before building UI, the
  untested M2 paths were exercised live with the local model:
  - **Esc-abort end-to-end in a real TUI** (pty-scripted, `pi -e …` in a scratch
    repo): `start_plan` → long `dispatch_task` → Esc mid-run. Worker killed at
    exactly 100/200 lines of work; task recorded `cancelled` / `failureReason
    aborted`; partial report written with `<!-- failure: aborted -->` +
    "Git State At Stop"; widget went
    `idle → t1 running 0s → running 10s · ctx 2k → idle`; warning + complete
    notifications fired; plan completed in the same TUI session. Reference
    artifacts: `~/.pi/plans/20260819-180614-m3-pre-check/` (complete plan with
    a cancelled task + partial report).
  - **Session resume / ownership rebind:** plan created in a print session
    pinned to `--session <file>`; a *second* process resuming that file saw
    `plan_status` → `Active plan: …` (rebind from `plan.ownerSession` works).
  - **attachReports byte-overflow rejection** (§7.3) now unit-tested in
    `test/tools.test.mjs` (22 checks total, no LLM).
  - Stale M1 demo plans deleted; `~/.pi/plans/` now holds only two terminal
    reference plans (M2 verification + abort drill).
- **M3 done & verified (2026-08-20):** UI per DESIGN.md §9.2–§9.4.
  - **`/plan` overlay** (`PlanOverlayComponent` in ui.ts, opened via
    `ctx.ui.custom`, TUI mode only; non-TUI prints a text summary via
    `planSummaryText`). Panes: plan header + goal, **tasks** (`> ✓ t1 title
    ctx 3k 29s r:report`, status icons ✓ ✗ ⏳ ↷, ↑/↓ selection with sliding
    window), **outlook** with stale
    `‹ran as tN›` heuristic marks, **recoverable plans** section, hint line.
    `r` → read-only report pager (j/k/↑/↓ scroll, g/G home/end, line+page
    footer); `l` → **live worker tail** (last N lines of the running task,
    500ms auto-refresh via `overlayState.liveTail` shared with the widget);
    flash messages for invalid actions; Esc/q closes (Esc in a subview goes
    back one level first). Overlay re-reads plan.json from disk every 500ms
    (truth stays on disk); `dispose()` clears timers.
  - **Rich `dispatch_task` tool-row rendering** (§9.3): live partial row
    (`⏳ t1 title — worker running` / `→ last tool line` / text tail /
    `ctx 2k/96k · turn 0`, streamed via `onUpdate` `details.live`); final
    row (`✓ t1 title [done]` + 3-line digest collapsed / full expanded +
    `turns 4 2k↑ 473↓ R7k W0 · ctx peak 3k · 2 file(s) · 29s` + open-issues
    list when expanded + report path). Print-mode fallbacks unchanged.
  - **Notifications pass** (§9.4): confirmed — plan start/complete, task
    failure + cancel warnings (all live-observed in pty runs).
  - **Verification (pty TUI runs, local Qwen, `pi -e …` scratch repo —
    script `/tmp/m3-verify/m3_tui_test.py` — GONE: /tmp was reclaimed by the
    system on 2026-08-20 (m2/m3 pty scripts are lost; acceptable, M3 is
    fully verified with the manual-pass transcript on record):**
    every feature observed rendering correctly across runs 3–6: overlay main
    view (tasks+outlook+stale marks), live tail on a running task, tool-row
    live partial AND final result, report pager open+scroll, Esc-cancel →
    `↷ t2 … [cancelled: aborted]` + warning, `Plan … completed — <final-report>`
    notification, widget cleared after complete, conductor auto-advance at
    task boundaries. Caveat on pty scripting: no *single* all-green pty run
    (the scripted pass kept racing the very fast local model — t1-class tasks
    finish in ~15–30s; script-side marker races, not product bugs).
    **Superseded:** the manual `/plan` pass was completed on 2026-08-20 in
    one transcript (plan `20260820-091320-manual-m3-check`, since deleted):
    overlay main view, live tail, **steering at a task boundary under the M3
    UI**, report pager, Esc-cancel (t2 recorded `cancelled: aborted`,
    confirmed in final-report.md), `complete_plan` + notification, widget
    cleared — all green. M3 is now fully verified.
  - No-LLM tests extended: `test/tools.test.mjs` now covers
    `staleOutlookMarkers`, `planSummaryText`, `dispatchRenderResult` live +
    final (collapsed/expanded) and a headless full `PlanOverlayComponent`
    pass (main/report pager/live views, key handling, interval, close).
- **Polish pass done & verified (2026-08-20, commit `2df1ffd`)** — plan
  `20260820-100357-polish-pass-before` (t1–t5), per DESIGN.md §5.3/§15:
  - **Resume session continuity fixed (was a bug):** `dispatch_task
    (resumeTaskId=…)` now points the new task's `sessionPath` at the resumed
    task's session file (DESIGN.md §5.3), so the worker really continues its
    own session (previously the new task always got a fresh session file and
    the "continue where you left off" preamble was a lie). The preamble is now
    honest via `WorkingState.sessionRestored`: it only claims "session history
    is restored" when the session file exists; otherwise it says the resume is
    a fresh re-run and the partial report is the only memory. Verified live in
    scratch plan `20260820-111108-polish-resume-verify`: t1 failed `max_turns`
    mid-drill, t2 resumed via `resumeTaskId` → same session file (23 entries,
    both runs), and the resumed worker did NOT redo work (drill.txt = exactly
    seq 1..100, diff-verified). Kept as a **third terminal reference plan**
    alongside the two M2/M3 references (see note 9).
  - **`max_turns` no longer depends on provider usage:** `message_end` counts
    every assistant message as one turn (`parseMessageEnd` in worker.ts;
    `usage` attached only when a numeric `totalTokens` is present); previously
    a provider without usage → turns stayed 0 → the guard was dead.
  - **Consistency trio:** the mission prompt's report cap now uses
    `cfg.reportCapBytes` (was hardcoded 8KB); `openIssuesInReport` matches
    "Open Issues", "Needs Decision" and "Open Issues / Needs Decision" headings
    (any heading level 1–6); `gitStatusBlock` diffstat is capped (30 lines /
    4096 bytes via the `capDiffstat` helper, "… N more line(s) omitted" marker)
    so a dirty tree can't bloat every mission.
  - **Hardening sweep:** `start_plan` clean error on a missing repo or dangling
    symlink (`statSync` try/catch); `formatDuration` returns "unknown" for
    non-finite input (rendered as "updated at unknown time" in
    `plan_status`/stale listings); `executeTask` uses ONE post-worker git
    snapshot for both the partial report and the task record (§5.2); the
    `/plan` overlay's refresh timer is also cleared when the overlay is closed
    via `done()` (pi may not call `dispose()`).
  - **Tests:** `node test/guards.test.mjs` and `node test/tools.test.mjs`
    extended (resume sessionPath + honest-preamble checks, `parseMessageEnd`
    + no-usage turn-cap checks, open-issues heading variants, `capDiffstat`,
    mission-prompt cap) — all pass.
  - **Operational gotcha (new):** editing the extension only takes effect in
    **fresh pi processes** — a conductor session that loaded the code earlier
    keeps the old in-memory copy (observed: a dispatch from the pre-fix
    conductor process used the old resume path even after the fix was
    committed). Restart/re-launch pi to pick up extension changes.
  - **Known footguns intentionally deferred** (M4+ candidates): mission+reports
    passed via argv (visible in `ps`, ARG_MAX-bounded); `createPlan` TOCTOU;
    plan-store→worker import layering; notify console-log fallback in TUI.
    (The cross-session recovery-scan item was removed from this list on
    2026-08-20 — observed live 3× and decided: Option A, heartbeat liveness;
    see operational note 16 + the M4 part 2 section.)
- **M4 part 1 done & verified (2026-08-20)** — plan
  `20260820-120003-m4-handoffs-review` (t1–t3, all conductor-verified with the
  local model; t1 committed): git-state recording per §5.4.4 (per-task
  `changedFiles` delta + capped diffstat in partial reports), the
  crash-recovery drill (`kill -9` mid-task → new session on the same session
  file → recovery scan → resume → complete, no redo), and a scripted
  budget-overflow re-dispatch verification. Full details in the "M4 part 1
  (done) / M4 part 2 (done)" section below.
- **M4 part 2 done & verified (2026-08-20) — M4 COMPLETE** — plan
  `20260820-144559-pidelegation-m4-part` (t1–t3): heartbeat liveness per the
  spec in the M4 part 2 section below. `Task.heartbeatAt` (types.ts);
  `executeTask` stamps it at the running mark and refreshes every 10s via a
  timer cleared in `finally` (covers dispatch_task AND /delegation-test);
  `recoverStalePlans(nowMs, graceMs)` with `RECOVERY_GRACE_MS = 30_000` — a
  running task is interrupted ONLY when its heartbeat is missing, unparseable,
  or >30s old. No-LLM tests: four fake-plan scan cases (no-hb → interrupted;
  60s-hb → interrupted; 5s-hb → untouched; done → untouched) +
  changed-list-exact + heartbeat-on-record check in `test/tools.test.mjs`.
  Extended crash drill (`test/scripts/m4-crash-drill.sh` (vendored from
  `/tmp/m4-crash-drill/drill.sh` on 2026-08-20; writes to `$BASE=/tmp/m4-crash-drill`)
  Phase 1b NEGATIVE +
  grace-window wait in Phase 3): a fresh second pi window (`pi -p` load
  check) started WHILE t1 was live did NOT stamp it (t1 still "running",
  zero Recovery lines), then kill -9 -- -PGID → 15s grace wait → Recovery →
  interrupted → resume on the same session file → drill.txt exactly 1..400,
  no redo → complete; all six original assertions + the negative case pass.
  New terminal reference plan: `20260820-151117-m4-crash-drill` (replaces
  `20260820-125433-m4-crash-drill`, deleted by the drill's phase 0). Both
  no-LLM suites green. M5 (pilot) is the only remaining milestone.
- **M5 done & verified (2026-08-20) — ThinkPython pilot: arm 2 (delegation) +
  arm 1 (baseline)** — plan `20260820-160043-m5-pilot-arm`, repo
  `/home/titus/Documents/Projects/ThinkPython`, base `main@eb45716`.
  All four pre-kickoff decisions honored (watchdog deferred, branches
  `m5/m2-delegation` + `m5/m1-baseline` from one base SHA with delegation
  first, t1 wrote `.pi/delegation.json` with `maxTurns: 120`, one plan —
  the pilot never needed to span sessions).
  - **Arm 2 (delegation): 7 tasks, all done, 0 guard aborts, 0 conductor
    lapses.** t1 config/scope/branch; t2 repo-wide conventions audit
    (0 findings — repo clean post-editorial-pass); t3 ch05 deep pass
    (0 — turtle chapter); t4 ch11 (5 fixes: missing `# NOTE:` demo markers
    ×5, unused `import os`, stale pre-3.11 `TypeError` transcript); t5 ch13
    (3: punctuation transcript vs localized pg43.txt, 2 bare-dict
    annotations); t6 ch19, largest reading 33.9KB/6 scaffolds (6: wrong
    ch-ref ch13→ch12 for `mean`, ex03 scaffold missing `Deck.shuffle` that
    its own docstring instructs — the only learner-facing bug found, unit
    traceback `<string>`→`<stdin>`, 3 annotation tightenings); t7 final
    consistency pass (0). Conductor committed 4 plan commits
    (`e84b4d6`, `96b206e`, `fd1bbf4`, `e89630a`); every worker fix was
    independently spot-verified by the conductor (live Python 3.14
    wording, `mean` location, pg43.txt byte scan, demos execute).
    Metrics: **129 worker turns, 108.4 min worker wall (127 min
    end-to-end incl. conductor review), peak server-reported ctx per task
    7.6k/37.9k/24.0k/35.8k/42.1k/59.5k/22.5k — all < 96k** (server
    underreports ~1/5, note 15 — trend only; peaks track reading size).
    Token totals ≈ 135k in / 95k out / 3.28M cache-read.
  - **Arm 1 (baseline): single plain pi session, same scope prompt, same
    model + thinking.** **114 min wall, 44 turns, peak server-reported ctx
    104k** (vs 59.5k max for any single arm-2 worker), tokens 75k in / 31k
    out / 2.42M cache-read. Fixed 4 files / ~9 changes: correctly found the
    same 3 content fixes (ch13 punctuation, ch11 `# NOTE:` markers, ch19
    `run_doctests` annotation) **but missed all 5 factual/consequential
    findings arm 2 made** (ch11 `TypeError` transcript + unused import,
    ch19 ch-ref, ex03 missing `Deck.shuffle`, `<stdin>` transcript). Its two
    extra annotation calls (ch13 `add_bigram`, ch19 `add`) are stylistic
    and non-conflicting.
  - **Success bar (§12): PASS.** Peak ctx < 96k on 7/7 (100% ≥ 80%) tasks
    (server-reported, trend caveat); quality ≥ baseline on human review —
    arm 2's findings are a strict superset including the only real bug;
    recovery drill works end-to-end — verified in M4 part 2 (reference plan
    `20260820-151117-m4-crash-drill`); the pilot itself ran without
    crashes/interruptions so no in-pilot drill was needed.
    Wall time was a WASH (114 vs 108.4+review min) — delegation's win in
    this pilot is context isolation + finding quality, not speed.
  - **Deferred to author (8 non-blocking Needs Decision items, consolidated
    in `~/.pi/plans/20260820-160043-m5-pilot-arm/tasks/t7/report.md`):**
    confirm 4-chapter selection (ch05/ch11/ch13/ch19); ch03 `File:` refs
    point at demos not scaffolds (add scaffolds or amend AGENTS.md); AGENTS.md
    "open with" phrasing for the Attribution section; confirm 3.11+
    `TypeError` wording preference; plus minor judgment calls from t5/t6
    (demo 4002-vs-4003 guard, bare `successor_map`, paste/timing-dependent
    transcript values, demo `mean` int-args, unused demo helpers).
  - **Pilot observations for iteration:** trivial missions on this repo are
    near-zero (repo was just editorial-passed) — chapter-scale missions
    (10–35 min) are the realistic work unit; `maxTurns: 120` was ample
    (max used: 33); `attachReports` of the prior chapter report helped fix
    style continuity (CHANGELOG entries matched house style unprompted);
    context isolation held exactly as designed (each worker restarted at
    ~8–24k; conductor never saw a chapter body). Arm 3 (pi-conductor)
    skipped — optional, and the unsloth server constraint made it low-value.
  - **Branch disposition + author decisions (2026-08-20, all user-confirmed):**
    arm 2 merged into `main` as **`4866fc6`** (user re-did the no-ff merge
    and excluded `.pi/delegation.json` — pilot machinery stays off `main`;
    re-add if future delegated work in that repo wants `maxTurns: 120`).
    NOT pushed (origin only tracks `v3`). Both `m5/*` branches deleted
    (baseline diff preserved in this plan's `final-report.md` + arm-1
    session under `baseline/session.jsonl`). Chapter selection
    (ch05/ch11/ch13/ch19) confirmed fine. **M6 deferred** on user decision.
- **M6-pre done & verified (2026-08-21) — M6-pre COMPLETE** — plan
  `20260821-102747-implement-m6-pre` (t1–t5, self-delegated; commits 19e441a,
  f016825, 684b1c1, 9fe4711, beb6ad6). Absorbs RESEARCH.md §4–§8 (DESIGN.md now
  carries the spec; RESEARCH.md is retained as the research archive).
  - **M6-pre.1 — model profiles + per-dispatch selection.** `profiles` map
    (name → `{model, thinking, description}`) + `defaultProfile` in
    `delegation.json` (global/repo merge: same-named repo profiles replace
    global; repo `defaultProfile` wins if set). `dispatch_task` gained
    optional `profile`/`model`/`thinking` params; pure exported
    `resolveWorkerModel(ctx, params, cfg)` resolves `params → profile → config
    → conductor` (a selected profile is authoritative for its dimensions),
    validates against `ctx.modelRegistry.find` (rejects thinking on
    non-reasoning models + unsupported thinking levels per `thinkingLevelMap`;
    registry miss → console.warn + pass-through), and rejects BEFORE creating
    a task. Resolved profile/model/thinking recorded on the Task (`profile` =
    resolved name, `"custom"` when explicit model/thinking deviate, omitted
    when no profile system is in play — back-compat). The four profiles:
    `main` (Lemonade/Qwen3.8-27B-GGUF, medium, **default**), `deep` (same,
    xhigh), `coder` (Lemonade/Qwen3-Coder-Next-GGUF, no thinking), `fast`
    (Lemonade/Qwen3.6-35B-A3B-MTP-GGUF, no thinking); no profile uses `off`.
    `worker.ts` passes the resolved model/thinking (null thinking → no
    `--thinking` flag). Live-verified: a 3-task mixed-profile plan spawned the
    correct `--model`/`--thinking` per task.
  - **M6-pre.2 — framed plan feedback.** `/plan` overlay `f` key (single-line
    input; Enter sends, Esc cancels) and `/planfb <text>` command (all modes)
    both send a real user message `[Plan feedback] <text>` via
    `pi.sendUserMessage(…, {deliverAs})` — `followUp` while a worker runs
    (consumed at the task boundary), `steer` while the conductor is mid-turn,
    plain when idle (pure `pickFeedbackDeliverAs`, unit-tested). Overlay `m`
    key = read-only mission view for the selected task. Protocol bullet
    requires the conductor to act on `[Plan feedback]` before the next
    dispatch. **No human editing of the plan** — read-only review + framed
    feedback only. Live-verified: feedback injected mid-task was consumed at
    the boundary and the conductor visibly updated the outlook.
  - **M6-pre.3 — UI surfacing.** profile/model/thinking surfaced in the
    widget line, `dispatch_task` call + result tool rows, `/plan` tasks pane,
    `plan_status` log lines, and `final-report.md` per-task index (all
    additive; back-compat rows unchanged).
  - **M6-pre.4 — power-failure resilience (R1–R5).** Task gains `pid` +
    `pidStartTime` (recorded at spawn via an onSpawn hook; `/proc/<pid>/stat`
    field 22 starttime defeats PID reuse). The recovery scan, for a
    stale-`running` task, KILLS an orphaned worker (SIGTERM→5s→SIGKILL) only
    when its pid is alive AND starttime matches (fresh heartbeat still
    `continue`s → the M4 cross-session fix is preserved; absent pid or
    mismatch → no kill, back-compat) and notifies "killed N orphan worker
    process(es)"; `sanitizeSessionFile` drops trailing corrupt JSONL lines
    before any `resumeTaskId` spawn (R2); on interrupting a task the scan
    backfills a partial report.md + digest from the last assistant text (R3)
    and git state postSha/dirtyAfter/changedFiles-vs-preSha (R4). R5 =
    `test/scripts/m6-crash-drill.sh`: kill -9 the **conductor** only → worker
    orphans and survives → a fresh session's recovery scan kills it +
    backfills + the resumed run does no redo (drill.txt exactly 1..300).
    **A1–A7 all PASS.** Platform finding recorded: a pi worker whose stdout is
    a pipe to its (dead) conductor dies of EPIPE/SIGPIPE on its next stdout
    write, so an orphan's natural life is bounded by its next event emit; R1's
    kill path handles the still-alive-at-scan-time case (e.g. blocked in a
    long bash command). The drill paces the mission (`sleep 45` between
    appends) so the orphan is alive to be killed. See DESIGN.md §5.4
    (M6-pre.4 subsection) and operational notes 20–21 below.
- **M6 editorial pass done & verified (2026-08-22) — M6 half COMPLETE** — plan
  `20260821-184526-m6-one-delegated` (ThinkPython repo, 22/22 tasks done,
  0 failures, 0 retries; final report at
  `~/.pi/plans/20260821-184526-m6-one-delegated/final-report.md`). Full 20-chapter
  delegated editorial pass on `m6/editor-pass-all` from main@4866fc6:
  conventions audit (fast) → ch01–ch20 deep passes one-task-each (main) →
  final consistency pass (fast). 11 plan commits, 20 files +261/−35. 11
  chapters clean, 11 fixed: incl. a **real learner-facing bug** (ch09
  `check_word2` wrong TOTEM E-position constraint, wrongly accepting BEGEM),
  stale Python 3.14 error transcripts (ch06/ch12), stale `math.sqrt(5)` repr
  (ch04), false script-vs-REPL claim (ch03), wrong turtle-coordinate pitfall
  text (ch17), "Six R's"→"five R's" (ch20), doctest-shape conversion (ch14
  ex01), `# NOTE:` marker backfill (ch08/10/12), annotation cleanups (ch10/14/
  17/18); dated CHANGELOG entry per fixed chapter. **Success bar (all PASS):**
  (1) per-chapter metrics on par with or better than M5 — 3–16 min/chapter,
  total worker wall **3h35m vs the 8–14h estimate** (M5's 10–35 min/chapter
  estimate over-predicted ~3×); peak-ctx trend 9k–54k server-reported, all
  < 96k; (2) completeness — 20/20 terminal; (3) **over-editing check** — all
  four M5 control chapters (ch05/11/13/19) returned ZERO edits; (4) conductor
  health — 0 lapses across 22 dispatches, zero worker work by the conductor.
  Profile usage: `fast` for both repo-wide scans (audit 27 turns/6m52s;
  consistency 48/8m15s), `main` for all 20 chapter passes; `coder`/`deep`
  unused (allowed, not forced — conductor found no need). Review gate done
  independently by the conductor (own py_compile 99/99, own link/File: checker,
  diff review at every commit boundary, live-Python re-verification of the
  trickier fixes). **DEFERRED TO AUTHOR (5 non-blocking, in final report):**
  ch08 instructions while-loop/recursion residue (editorial rewrite); ch14
  ex02 doctest-vs-program-style preference (+ demo doctest writes to cwd);
  ch12 ex07 scaffold-vs-demo signature alignment; plus minor leave-as-is
  candidates (ch01 python/python3, ch19 mean-arg types + unittest transcript,
  ch20 extra coaching topics, ch13 ex03 program-style). **Author decisions
  (2026-08-22):** ch12 ex07 — ALIGNED (demo `is_reducible` now takes the
  scaffold's `(word, word_set)` spec, memo kept as optional 3rd arg; 40/40
  demo doctests + 0.17s full-wordlist scan; ThinkPython `cef90e1`). Minor
  leave-as-is pile — CONFIRMED leave. ch08 + ch14 ex02 — done 2026-08-22
  directly (conductor discretion: small, precisely-verifiable edits; commit
  `347ad86` on main): ch08 instructions rewritten to match the adapted
  reading (zero `while`/recursion residue — note: recursion is ch06, not
  ch09 as the t9 report claimed); ch14 ex02 converted to house doctest shape
  (tempfile shelf, 11/11 doctests + capstone claim verified) and the demo's
  `replace_all` doctest moved to tempfile (19/19). **All M6 editorial-pass
  items now closed.** **Branch disposition DONE (2026-08-22):** squash-merged into main as
  `085b0d0` ("Editorial pass across all 20 chapters" — public-facing, per-chapter
  bullet list), `.pi/delegation.json` EXCLUDED from the commit (pilot machinery
  stays off main; file remains untracked in the working tree for future
  delegated work in that repo); `m6/editor-pass-all` deleted; main NOT pushed
  (origin tracks `v3` only, as M5). M6 remainder: pi-package packaging (see
  kickoff notes).
- **M8 done & verified (2026-08-23/24)** — plan
  `20260823-204621-fix-the-conductor` (t1–t8; commits in the standing style
  `plan <id> t<n>: <title>` — t1–t7: aade209, c3a9c02, 7b4d16a, ab254b3,
  75a5a50, 8e5048e; t8 lands with the sign-off commit; spec + 5 decisions in the "M8 kickoff notes" section below, marked
  done and kept for the record). Shipped per task:
  - **t2 — KV-stable always-active tools:** `refreshPlanTools()` + all three
    `setActiveTools` call sites retired — all five delegation tools are
    registered always-active and `setActiveTools` is never called mid-session
    (tool schemas ride the LLM request prefix; pre-M8 plan start/complete
    forced a full KV re-prefill). The "no active plan" runtime checks are the
    only guard; accepted cost ~1KB tool descriptions per session, no config
    knob; worker recursion still prevented by the `--no-extensions` spawn.
  - **t3 — thinking stream:** the worker's `thinking_delta` placeholder
    (`… thinking`) is gone — real thinking text streams as `◆ `-prefixed lines
    into the live tail and tool-row live line (~1s throttle, 200-char tail,
    reset per assistant message); print-mode console stays →/✗/⚠-only.
  - **t4 — outlook enrichment:** outlook items = `string` (back-compat) OR
    `{title, profile?, detail?, mission?}` (pass-through normalization; old
    plans byte-identical); ONE compact renderer `[profile] title` everywhere
    (outlook pane, planSummaryText, plan_status, tool results); conductor
    protocol gains the outlook-authoring duty (substantive items, pre-drafted
    missions advisory — reuse/adapt at dispatch).
  - **t5 — overlay plan/goal views:** `p` = read-only plan "Epic" pager (id,
    full goal, repo, timestamps, every outlook item w/ `detail:`/`mission:`
    continuations, executed task log w/ profile/ctx/duration/digest); `g` =
    full-goal pager; tasks pane retains the profile tag preferentially on
    overflow (drop order hints → duration → ctx); hint line now `r report · m
    mission · l live · p plan · g goal · f feedback`.
  - **t6 — all-green pass;** **t7 — live TUI verification** (pty TUI, Lemonade
    27B @ xhigh, scratch repo): checks **(b)–(f) PASS** (mission view; real
    `◆ ` thinking in the live tail with zero placeholders; dispatch_task
    immediately callable after start_plan in the same session; widget clears
    + plan_status still works after complete_plan; tool availability
    unchanged across the full lifecycle); check **(a) PARTIAL** — the `p`
    view rendered the goal/outlook/`[profile]` tag/detail lines correctly, but
    the pre-drafted *mission* block was never live-observable because the local
    model failed structured-outlook compliance twice (run 1 silently dropped
    item-1's `detail`/`mission`, self-reported; run 2 mangled the JSON);
    the UI rendered exactly what was stored, and the mission-render path is
    covered by t5's headless overlay test — no product bug found in the
    TUI/overlay.
  - **t8 — docs + sign-off:** DESIGN.md/README.md updated to match the code;
    start_plan/set_outlook results now **echo back the stored outlook shape**
    (one line per item: compact form + field-presence suffix, e.g. `[main]
    Append drill one (detail, mission)` vs `Append drill two (title only)`; full
    detail/mission text deliberately NOT echoed — context bloat) so the
    conductor can self-correct against what actually landed (t7 Needs
    Decision item 1, conductor-approved option ii). t7 issue (2) disposition:
    `plan_status` printing "No active plan in this session" after
    `complete_plan` is **INTENDED pre-existing behavior** (terminal plans
    leave the active set; `final-report.md` is the durable record) — not a
    bug; documented in the M8 kickoff notes section.
  - **Tests (fresh run 2026-08-24):** `node test/guards.test.mjs` — 29
    checks, ALL GUARD TESTS PASSED; `node test/tools.test.mjs` — 162 checks,
    ALL TOOLS TESTS PASSED (incl. 8 new t8 echo checks: mixed
    string/object outlook, exact suffixes `(detail)`/`(detail, mission)`/
    `(mission)`/`(title only)`, no detail/mission body leakage, empty
    fallback); load check `pi -p --no-extensions -e
    .pi/extensions/delegation --thinking off "/delegation-test"` prints usage.
  - New operational gotcha recorded: `pi -e <path>` conflicts with the
    global extension symlink — see op note 23.
- **M9 done & verified (2026-08-25)** — `/plan` UI pager rework (t1–t3).
  Feedback: the `l` view only showed a small in-memory tail buffer and the
  mission/report pagers clipped long lines. Now: new
  `.pi/extensions/delegation/transcript.ts` (`transcriptLines(sessionPath)` —
  worker `session.jsonl` → plain display lines: `◆ ` thinking, text, tool
  calls, one-line results, bash); the `l` view is a less-like, **word-wrapped,
  head-anchored, stick-to-tail pager over the running task's FULL session
  transcript** (↑/k releases the tail and holds position; ↓/end re-sticks),
  with the in-flight partial tail line appended last and the old `liveTail`
  buffer as fallback (`ui.ts`); `m`/`r` pagers word-wrap at terminal width;
  snapshot now provides `livePath` + `livePartial` (`index.ts`). Verified with
  all 4 no-LLM node suites — guards, tools, transcript (new), overlay (new) —
  all passing. **Operational note:** the live view reads
  `~/.pi/plans/<id>/tasks/<t>/session.jsonl` live while a task runs (size-cached,
  defensive against partial trailing lines).
- **SUPERSEDED (2026-08-20): M4 COMPLETE** — part 1 and part 2 both landed;
  see the M4 part 1 / M4 part 2 sections below. M5 (pilot) landed 2026-08-20 —
  see the M5 entry above.

## Environment facts (verified against pi 0.84.2 — pinned in README)

- **Only configured model:** `unsloth/unsloth/Qwen3.8-27B-GGUF` (local,
  127.0.0.1:8888, ~262k context). It's the pi default model, so spawned workers
  need no `--model`. Pass `--thinking off` for fast test runs. Keep test
  missions short ("list the .md files in this repo and report" runs in ~30s).
- **`pi -p --mode json --session <abs-path>`**: creates the session file
  (auto-creates parent dirs); resume keeps the same session id and appends
  entries. JSON stream: `session / agent_start / turn_* / message_start|update|end
  / agent_end`; `message_update` is delta-only (`assistantMessageEvent`) with
  cumulative top-level `usage` (`usage.totalTokens` = current context size);
  tools emit `tool_execution_start|update|end`.
- **`fatal: not a git repository` noise** from any `git` call must be silenced
  with `stdio: ["ignore","pipe","ignore"]` on `execFileSync` (worker.ts does this).

## Operational notes (learned the hard way — read before debugging)

1. **Quick dev loop (no LLM):** `pi -p --no-extensions -e .pi/extensions/delegation
   --thinking off "/delegation-test"` prints usage — this loads the extension, so
   it doubles as a syntax/load check. Commands **do dispatch in print mode**; when
   `ctx.hasUI` is false the extension prints via `console.log` (see `emit()` /
   `makeLineSink()` in index.ts) and only tool/guard lines stream live.
2. **TUI automation quirks** (verified with a working pty script — see
   `/tmp/m2-verify/esc_test.py` while it still exists): plain chat prompts need
   only **one** `\r` after a short pause (the double-Enter quirk is
   **slash-commands only** — autocomplete eats the first). Quit = Ctrl+C twice
   (`\x03` then `\x03`, paced). Set the pty winsize (160×40) and `TERM`.
   Ready-state marker: the model line (`…Qwen… thinking off`). A running
   `dispatch_task` shows up as the widget line `⏳ <slug> … t1 running <n>s`
   — poll for that before sending Esc. `\x1b` (Esc) mid-tool-call aborts the
   worker cleanly (see M3 pre-check below).
3. **Esc-abort of workers is live-verified (M3 pre-check):** Esc in the TUI
   aborts the agent turn → the `dispatch_task` execute signal fires →
   SIGTERM(5s)→SIGKILL → task `cancelled` + `failureReason aborted` + partial
   report + widget reset. Note the worker's `✗ aborted by user` line goes only
   to the (interrupted) tool row, not to the transcript. Esc during a *command*
   is a no-op by design (command handlers have no agent-turn signal).
4. **Standalone TS tests:** the repo is not a node project. Load extension TS via
   pi's bundled jiti (see `test/guards.test.mjs` header for the locator,
   overridable with `PI_JITI`). If a module imports
   `@earendil-works/pi-coding-agent` (plan-store does, for `CONFIG_DIR_NAME`),
   pass jiti an `alias` mapping it to
   `…/pi-coding-agent/dist/index.js`.
5. **pi TUI vs print differences** to know for M2: `ctx.model` /
   `ctx.thinkingLevel` are available in both; `ctx.hasUI` false in print/json;
   `ctx.ui.setStatus/notify/setWidget` work in TUI (and RPC) and are safe no-ops
   to guard behind `ctx.hasUI`.
6. **Extension API ref** (don't guess — read):
   `~/.local/lib/node_modules/@earendil-works/pi-coding-agent/docs/extensions.md`
   (esp. `registerTool` incl. `promptSnippet`/`promptGuidelines`, `sendMessage`,
   `before_agent_start` message injection, widgets). Bundled
   `examples/extensions/subagent/index.ts` is the worker-spawn pattern we reused.
7. **pi internals verified for M2** (dist, 0.84.2): `setActiveTools` updates
   `agent.state.tools`, and `prepareNextTurnWithContext` re-slices it for every
   LLM call — tools enabled mid-run (e.g. `dispatch_task` after `start_plan`)
   are callable in the *same* agent run. The system prompt's "Available tools"
   text is NOT re-rendered mid-run (stale snippets are cosmetic; tool schemas +
   descriptions are live). `pi.sendMessage({deliverAs:"steer"})` from inside a
   tool's `execute` works and lands as a `custom_message` entry before the next
   LLM call. (M8 note: the extension no longer relies on this — all five
   delegation tools are registered always-active and `setActiveTools` is never
   called; the internals above remain true as documented.)
8. **Standalone jiti tests needing `typebox`/`pi-tui`** (see
   `test/tools.test.mjs`): alias `typebox` →
   `…/pi-coding-agent/node_modules/typebox/build/index.mjs`,
   `@earendil-works/pi-tui` →
   `…/pi-coding-agent/node_modules/@earendil-works/pi-tui/dist/index.js`, and
   stub `@earendil-works/pi-coding-agent` with a tiny mjs exporting
   `CONFIG_DIR_NAME` + `getAgentDir` (avoids loading all of pi). Set a fake
   `process.env.HOME` *before* importing the extension to isolate `~/.pi/plans`
9. **Demo artifacts** in `~/.pi/plans/` (M1 scratch plans were deleted on
   2026-08-19; keep these six terminal references): `20260819-160215-m2-verification-three`
   (complete 3-task plan, forced `max_turns` failure + retry, final-report.md),
   `20260819-180614-m3-pre-check` (complete plan whose single task was
   Esc-cancelled mid-run — reference for cancelled/partial-report shape),
   `20260820-111108-polish-resume-verify` (t1 failed `max_turns` mid-drill,
   t2 resumed via `resumeTaskId` on the SAME session file without redoing work
   — reference for session-resume shape, see the 2026-08-20 polish entry),
   `20260820-151117-m4-crash-drill` (`kill -9` crash drill, M4 part 2 EXTENDED:
   live second pi window during t1 did NOT stamp it — heartbeat liveness
   negative case; then t1 interrupted, t2 resumed on the same session file
   without redo — reference for crash-recovery shape), and
   `20260820-132717-m4-verification-pass` (forced `context_budget_exceeded`
   + fresh re-dispatch + `attachReports` — reference for budget-overflow
   re-dispatch shape), and
   `20260820-160043-m5-pilot-arm` (the M5 ThinkPython pilot, arm 2: 7-task
   plan with 4 plan commits on `m5/m2-delegation` — first production pilot;
   arm 1 baseline session lives in the plan dir under `baseline/session.jsonl`), and
   `20260821-153314-m6-crash-drill` (M6-pre.4 R5: conductor `kill -9` → worker
   orphan survives → recovery scan kills it (pid + starttime) + partial-report/
   git backfill + no-redo resume, drill.txt exactly 1..300 — the
   power-failure recovery reference).
10. **Workers run with `--no-extensions`** (deliberate, in `JsonTransport`): no
    recursion into the delegation extension, no project-trust prompt hangs.
11. **M3/`ctx.ui.custom` facts** (verified against dist, 0.84.2): the factory
    gets `(tui, theme, keybindings, done)`; return a Component whose
    `render(width)` returns string lines — pi wraps it in its own container
    (the editor is hidden while open, `done()` restores it). Keys reach the
    component's `handleInput`; parse with `matchesKey`/`parseKey` from
    `@earendil-works/pi-tui` (legacy terminal: lone `\x1b` = Esc after a
    short resolve timeout — no ambiguity to handle). An Esc while the overlay
    is open is **consumed by the overlay** (it does NOT cancel a running
    worker). `tui.terminal.columns/rows` give the size; `tui.requestRender()`
    triggers a repaint (used by the 500ms live-tail interval). **Extension
    slash-commands execute immediately even during streaming**
    (`_tryExtensionCommand` in agent-session.js runs before the
    steering-queue path) — so `/plan` opens mid-task.
12. **Local model is FAST** (2026-08-20): trivial worker tasks complete in
    15–30s; a 200-line `seq`-append drill takes ~25s. For live-tail / Esc
    drills, make missions multi-step (e.g. 8 appends × `wc -l` check) to get
    a 60–120s window.
13. **pty-script gotcha (M3):** TUI frames render in bursts — a marker drawn
    in the same repaint as a marker you already waited on will be "stale"
    by the time your next wait starts. Capture `len(out)` *before* the
    triggering keypress and check new bytes with an offset window (the
    `saw(marker, since)` pattern from the lost `/tmp/m3-verify/m3_tui_test.py`
   — re-derive if needed), not a
    second sequential `wait_for`.
14. **A plain `kill -9` of the conductor ORPHANS the worker** (M4 crash
    drill, 2026-08-20): the worker is a child of the conductor process; a
    plain `kill -9` of the conductor leaves the worker running, and it would
    race the resumed worker. Any crash drill must kill the **whole process
    group**: launch the conductor under `setsid` and kill with
    `kill -9 -- -PGID`, then `pgrep`-check that no worker survived (this is
    exactly what `test/scripts/m4-crash-drill.sh` does).
15. **Provider `totalTokens` calibration (unsloth local server):** the server
    reports FAR smaller `usage.totalTokens` than real context — measured
    worker baseline ~2.2k; the assumed 13–15k baseline does NOT hold for this
    server's numbers (measured 2026-08-20). Consequence: `contextBudgetTokens`
    of 24000 and 20000 both let the drill task finish; the context-budget
    watchdog was only forced to abort at 2500. All recorded
    `peakContextTokens` values are on this scale. **Flag for M5: §11/§12
    budget calibration must be done against this server's usage numbers, not
    against assumed context sizes.**
16. **Cross-session recovery-scan false-stamping — observed live, DECIDED
    (2026-08-20):** ANY new pi session start — even a quick load-check
    `pi -p` — runs the startup recovery scan, and a scan from one window
    stamps another LIVE window's running task `interrupted` on disk + fires a
    bogus Recovery notify; it self-heals only when the live executor's final
    status write lands. Observed 3× live in the M4 sessions. Decided with the
    user: fix via **Option A — heartbeat liveness** ("running in plan.json ⟹
    a live executor owns it"). Implementation spec + kickoff prompt: M4 part
    2 section below. Until part 2 lands, treat a recovery notify for a plan
    owned by another live window as cosmetic — do not re-dispatch from it.
    **FIXED in M4 part 2 (2026-08-20, commit be83568):** heartbeat liveness —
    see the M4 part 2 section; the extended crash drill's Phase 1b negative
    case proves a live second window no longer false-stamps.
17. **`ctx.modelRegistry.find(provider, id)` (verified 2026-08-21, M6-pre.1):**
    extensions get a `ModelRegistry`; the synchronous `find` returns a `Model`
    with `reasoning: boolean` and an optional `thinkingLevelMap` (levels mapped
    to `null` = unsupported; holes are first-class). This is the sanctioned
    capability-lookup for model/thinking validation — used by
    `resolveWorkerModel` (rejects thinking on non-reasoning models and
    unsupported levels; registry miss → console.warn + pass-through).
18. **`pi.sendUserMessage(text, {deliverAs})` (verified 2026-08-21, M6-pre.2):**
    sends a *real user message* from an extension (reference: bundled
    `examples/extensions/send-user-message.ts`). The plain call **throws while
    streaming** — always pass `deliverAs` when not idle: `"followUp"` when a
    worker task is running (queued, consumed at the next decision point),
    `"steer"` while the conductor is mid-turn, plain call only when idle.
    This is the mechanism behind the `/plan` overlay `f` key and `/planfb`.
19. **The local model server is `Lemonade` at 127.0.0.1:13305** (verified
    2026-08-21, M6-pre): models `Qwen3.8-27B-GGUF`,
    `Qwen3-Coder-Next-GGUF`, `Qwen3.6-35B-A3B-MTP-GGUF` (see
    `~/.pi/agent/models.json`; the same models are also listed under
    `unsloth`, but profile model IDs use the canonical `Lemonade` provider —
    the server serves one model at a time).
20. **Local-model serving efficiency: switching conductor sessions with large
    contexts is a KV re-prefill** (author, 2026-08-21): switching TO a
    conductor session with a large context re-prefills its KV (observed
    ~260→136 tok/s prefill at 100k, ~24→10 tok/s gen while it happens). ROOT
    CAUSE FOUND & FIXED: the llama.cpp server KV cache was sized too small and
    was EVICTING large contexts, forcing full re-reads; it has since been
    QUADRUPLED, so large-context switches are now cheap. **Open v2 idea:** the
    conductor (outer) session context grows unbounded while workers start
    fresh/small — consider how to keep the conductor's context lean (the
    worker-context-isolation value prop holds; see DESIGN.md §13 note).
21. **Orphaned pi workers die of EPIPE on their next stdout write** (R5 drill
    finding, 2026-08-21): a pi worker's stdout is a pipe to its conductor,
    so after the conductor dies the orphan dies of EPIPE/SIGPIPE on its next
    event emit — its natural orphan window is short (it only survives while
    stdout-silent, e.g. inside a long bash command). The M6 drill
    (`test/scripts/m6-crash-drill.sh`) therefore PACES the mission (`sleep 45`
    inside each append step) and kills the conductor exactly mid-step, so the
    orphan is alive for the recovery scan to kill it (R1). Note this drill
    deliberately kills the conductor *only* (plain `kill -9 <pid>`, no
    process-group kill) — the inverse of note 14 / the M4 drill.
22. **Extension availability for out-of-repo runs (verified 2026-08-21):** the
    delegation extension is symlinked into the GLOBAL auto-discovery dir —
    `~/.pi/agent/extensions/delegation -> ~/Documents/Projects/PiDelegation/.pi/
    extensions/delegation` — so plain `pi` in ANY repo loads it (no `-e` flag,
    no project-trust dependency; global extensions load before trust
    resolution, so the startup recovery scan is always active). Verified with
    the load check (`pi -p --thinking off "/delegation-test"` in ThinkPython →
    prints usage). Consequence: source edits in the PiDelegation repo apply to
    every fresh pi process everywhere (standing rule: new processes only;
    `/reload` in a live TUI). Remove the symlink when packaging lands (M6) and
    the package takes over distribution.
23. **`pi -e <path>` CONFLICTS with the global extension symlink** (2026-08-23,
    M8 t7): launching `pi -e .pi/extensions/delegation` (or its absolute path)
    while the extension is ALSO loaded via the global symlink
    `~/.pi/agent/extensions/delegation` (op note 22) fails with a tool-name
    conflict (`Tool "start_plan" conflicts with …`) — the tools get registered
    twice. In-repo runs during development must move the global symlink aside
    first (t7 did exactly this, then restored it) or rely on project discovery
    without `-e`; out-of-repo runs use the symlink alone (no `-e`). Note the
    quick load check `pi -p --no-extensions -e .pi/extensions/delegation`
    (op note 1) is conflict-free because `--no-extensions` suppresses the
    global load.

## M2 scope (DESIGN.md §8, §9.1, §15 — "conductor tools") — done

New/changed files per the design's layout: **`conductor.ts`** (protocol message
text + reinjection), **`ui.ts`** (widget + notifications; keep M3's overlay out
of scope), **`index.ts`** (register tools + events; the `/delegation-test`
command can stay as-is for dev use).

1. **Tools (TypeBox schemas, all five):**
   - `start_plan(goal, repo?=cwd, outlook?)` → `createPlan` (plan-store exists);
     fail if this session already owns an active plan (§6.4 — track per-session
     in a module-level let, recoverable from disk otherwise); refresh widget;
     notify.
   - `dispatch_task(mission, title?, attachReports?, resumeTaskId?,
     contextBudgetTokens?, maxTurns?)` → the real `executeTask` (generalize the
     M1 command's logic: per-dispatch config overrides, attach full
     `report.md` contents with `maxAttachedReportBytes` total cap → overflow
     rejects with an actionable error; `resumeTaskId` reuses the M1 resume
     preamble; **wire the `execute` signal param into `runWorker`**; serial
     lock already exists in index.ts — lift it so tools share it; tool result =
     status, digest (+`digest: derived` flag), failure info, changed files,
     usage/peak-ctx, report path, **plus an explicit next-step nudge** per §8.1).
   - `set_outlook(titles)` — trivial store update.
   - `complete_plan(summary)` — write `final-report.md` (summary + per-task
     index w/ digests + aggregated "Needs Decision" + `git log --stat` of plan
     commits), status `complete`, clear widget. Review gate (§8.3) is a
     protocol/prompt requirement, not code.
   - `plan_status()` — read-only state incl. stale plans from disk (recovery
     affordance, §5.4).
2. **Conductor protocol (§8.2):** `conductor.ts` — one persistent custom message
   (`customType: "delegation-protocol"`, `display: false`) while a plan is
   active; inject via `before_agent_start` if missing (compaction may remove
   it); ~300 tokens of protocol text per the design. No plan → zero footprint.
   Also `promptSnippet`/`promptGuidelines` on the tools.
3. **Widget (§9.1):** one line above the editor, updated on task start/end and
   throttled during runs (`ctx.ui.setWidget`); idle-with-plan and cleared on
   complete. Notifications: plan start/complete/aborted, task failure
   (`notify(warning)`), startup recovery (already in M1).
4. **Tool-row rendering:** minimal for M2 (a `renderResult` showing digest +
   stats is enough; the rich live renderer is M3).

**M2 verification (per §15):** a scripted **3-task plan in a scratch repo**
(fresh `git init`), including **one forced failure + conductor retry** (cheapest
force-failure: a scratch-repo `.pi/delegation.json` with tiny `maxTurns`, or a
mission the model must fail — your call), ending in `complete_plan`; plus
`node test/guards.test.mjs` still green. Commit as
`plan m2: conductor tools + protocol + widget`.

## M3 scope (DESIGN.md §9.2, §9.3, §9.4 — "UI") — **DONE, see State above**

(kept for the record) M2 already shipped: widget (§9.1, live-verified),
notifications, minimal `dispatch_task` renderCall/renderResult. M3 delivered
the rest of §9:

1. **`/plan` overlay** (§9.2) via `ctx.ui.custom` — **TUI mode only**
   (`ctx.mode === "tui"`); non-TUI modes print a text summary instead. Panes:
   - **Tasks:** `id · status icon (✓ ✗ ⏳ ↷ ⌀) · title · peak ctx · duration`
   - **Outlook:** planned titles, stale-marked where a task already ran under a
     different title (heuristic: prefix/substring match — keep it simple)
   - **Report browser:** select task → `r` → read-only pager of `report.md`
     (and partials); `l` while a task runs → live worker tail; Esc closes back
     to chat. Reuse `readLastAssistantText`-style parsing only if needed —
     reports are plain files, just read them.
   - The overlay must not block the agent loop; refresh on
     `tool_execution_end` / `turn_end` events or a 1s interval while open.
2. **Rich tool-row rendering** (§9.3) for `dispatch_task`: live row = last tool
   line + text/thinking tail + `ctx NNk/budget · turn n`; result row = status
   icon, digest, changed-file count, `turns ↑ ↓ R W · ctx peak · duration`,
   report path; Ctrl+O expanded → full digest + open-issues list. `onUpdate`
   already streams lines with stats-free text — extend `onStats`/`details`
   plumbing as needed. Keep M2's fallbacks working in print mode.
3. **Notifications pass** (§9.4): confirm startup-recovery notify, plan
   aborted path (no abort tool in v1 — nothing to do), task failure (done).
4. **Verification (per §15):** a **manual TUI pass** — start a short plan in a
   scratch repo, open `/plan` while idle and while a task runs (outlook +
   live tail `l`), page a report (`r`), steer the conductor at a task boundary,
   **Esc-cancel** a running task (re-confirm M2 path under the new renderer),
   complete the plan, confirm widget/overlay all clear. pty scripting works
   (see note 2 + `/tmp/m2-verify/esc_test.py` pattern); manual is fine too.
   No-LLM checks: extend `test/tools.test.mjs` where logic is testable (stale
   outlook matching, summary text).

Commit as `plan m3: /plan overlay + tool-row rendering + notifications pass`.

## Manual `/plan` test (COMPLETED 2026-08-20 — procedure kept for re-verification)

Performed 2026-08-20; all steps green in a single transcript, including the
boundary-steer check. Scratch plans were inspected and deleted afterwards
(`~/.pi/plans/` holds only the two reference plans again). Steps (rerun for
regression):

```bash
rm -rf /tmp/m3-hand && mkdir -p /tmp/m3-hand && cd /tmp/m3-hand
git init -q -b main && git config user.email t@t && git config user.name t
echo hi > README.md && git add -A && git commit -qm init
pi -e /home/titus/Documents/Projects/PiDelegation/.pi/extensions/delegation --thinking off
```

1. **Start a plan + long task** (type, then Enter; ~30s for the conductor to
   react): “Call start_plan with goal 'Manual M3 check' and outlook
   ['Long append drill']. Then immediately call dispatch_task with title
   'Long append drill' and mission "Create drill.txt in the repo root by
   appending lines 1..400 using EIGHT bash commands of 50 lines each (seq).
   After EACH append run 'wc -l drill.txt' as a separate bash command. Report
   when done." Do not complete the plan yet.”
   → expect: `▶ … started (cwd …)` notification, widget
   `⏳ manual-m3-check · 0 done · 1 planned · t1 running …`, and the **live
   tool row** (`⏳ t1 … — worker running / → bash … / ctx …`).
2. **While it runs:** type `/plan` + Enter (if autocomplete eats the first
   Enter, press it again). → overlay: plan header, TASKS pane (`⏳ t1 …`),
   OUTLOOK (`‹ran as t1›` appears once t1 finishes), hint line. Press `l`
   → LIVE TAIL with the worker's recent lines (auto-refreshing). `Esc` →
   back, `Esc` → close (Esc in the overlay never cancels the worker).
3. **Steer at the boundary:** while t1 still runs, type a normal chat message
   (one Enter): “When the task ends, say 'boundary-steer-ok' before your next
   action.” → it queues and the conductor acts on it at t1's completion
   (look for the phrase in its next text/tool call).
4. **Report pager:** once t1 shows `✓` in the tool row, open `/plan` again,
   make sure t1 is selected (`↑/↓`), press `r` → REPORT pager (page footer
   `lines 1–N / M`); `j`/`k` (or ↑/↓) scroll, PgUp/PgDown page,
   Ctrl+A/Ctrl+E jump to start/end, `Esc` back, `Esc` close.
5. **Esc-cancel:** start another task (prompt: “dispatch_task again, title
   'Drill two', same 400-line drill, different filename drill2.txt”), then
   press `Esc` in chat while it runs → tool row flips to
   `↷ t2 Drill two [cancelled: aborted]` + `Warning: Task t2 cancelled` line.
6. **Complete:** “Call complete_plan with a one-sentence summary.” →
   `Plan … completed — ~/.pi/plans/<id>/final-report.md` notification, widget
   gone, overlay (if reopened) shows `— complete` + recoverable section.
7. Inspect: `ls ~/.pi/plans/<id>/tasks/t1/ && head -40 …/final-report.md`.
   Then `rm -rf ~/.pi/plans/<id>` to keep only the reference plans.

Pty-script alternative (automates 1,2,4–6; known to race the fast model —
see notes 12–13): `python3 -u /tmp/m3-verify/m3_tui_test.py` (recreates
`/tmp/m3-verify/repo`; needs the scratch plans in `~/.pi/plans` cleaned first).

## M4 kickoff notes (M3 signed off 2026-08-20) — **SUPERSEDED 2026-08-20: M4 part 1 landed** (kept for the record)

**SUPERSEDED (2026-08-20):** M4 part 1 has landed — git-state recording (t1,
committed), the crash-recovery drill (t2) and the budget-overflow scripted
verification (t3) all passed, and the cross-session recovery-scan decision is
made: **Option A, heartbeat liveness** (implementation spec + M4 part 2
kickoff prompt in the section below). The kickoff prompt below is kept for
the record.

Context that was current when written: **Resume (DESIGN.md §5.3) is fixed and
live-verified** (see the 2026-08-20 polish entry in State), which the
crash-recovery drill relied on.

M4 = DESIGN.md §15 M4 row "handoffs & review": git-state recording (surface a
task's uncommitted repo delta in its record + the next mission preamble,
§5.4.4), the crash-recovery drill (`kill -9` mid-task → *new* session →
`plan_status` re-brief → resume/re-run → complete), and the review-gate
protocol (§8.3) exercised for real at `complete_plan`. Read order and
pre-flight checks: DESIGN.md → HANDOFF.md → code, then run
`node test/guards.test.mjs`, `node test/tools.test.mjs`,
`pi -p --no-extensions -e .pi/extensions/delegation --thinking off "/delegation-test"`
(all must be green before changing anything).
Verification shape per §15: scripted multi-task plan in a scratch repo with at
least one budget-overflow re-dispatch, plus no-LLM guard tests.

**M4 kickoff prompt** (paste as first message in a fresh session):

> Start M4 ("handoffs & review") of PiDelegation. Read DESIGN.md → HANDOFF.md
> (State + M4 kickoff notes + operational notes) → the code in
> .pi/extensions/delegation/ top to bottom. Pre-flight: run
> `node test/guards.test.mjs`, `node test/tools.test.mjs` and the
> `/delegation-test` load check — all must be green. Then start a plan with
> outlook covering: (1) git-state recording per §5.4.4 — surface each task's
> uncommitted repo delta in its task record AND the next mission's preamble
> (gitStatusBlock + capDiffstat already exist in worker.ts; note the preSha/
> postSha/dirtyAfter/changedFiles fields are already on Task — close the gaps);
> (2) the cross-session recovery-scan design decision (see the 2026-08-20
> polish entry — decide with me, don't guess);
> (3) the crash-recovery drill: `kill -9` mid-task → NEW session →
> `plan_status` re-brief → resume (session continuity is fixed + verified,
> see `20260820-111108-polish-resume-verify`) → complete;
> (4) review-gate protocol (§8.3) exercised for real at `complete_plan`
> (conductor must independently verify the cumulative diff + repo checks and
> resolve/defer every "Needs Decision" item — see how the polish plan did it);
> (5) verification: scripted multi-task plan in a scratch repo incl. one
> budget-overflow re-dispatch, plus no-LLM tests; (6) update HANDOFF +
> sign-off commit. Reminders: workers never commit (conductor commits as
> "plan <id> t<n>: <title>"); extension edits only apply to FRESH pi
> processes; the local model is fast (15–30s per trivial task) — make drill
> missions multi-step.

## M4 part 1 (done) / M4 part 2 — recovery scan: decision, spec, kickoff

### M4 part 1 — done & verified (2026-08-20, plan `20260820-120003-m4-handoffs-review`)

t1–t3, all conductor-verified with the real local model:

- **t1 — git-state recording (§5.4.4), committed:** `Task.changedFiles` is now
  the PER-TASK delta (new `taskGitDelta(pre, post)` in worker.ts: porcelain
  paths dirty in post but not pre; rename lines compare by destination path;
  `[]` when either snapshot is non-git; fallback to the whole dirty tree when
  there is no pre snapshot) — `dirtyAfter`/`postSha` stay whole-tree. Failed
  tasks' partial reports ("Git State At Stop") now include a capped
  `git diff --stat HEAD`. The next-mission WORKING STATE preamble path
  (`gitStatusBlock`) was verified as-is. No-LLM tests added to both suites
  (real /tmp git fixtures).
- **t2 — crash-recovery drill (§5.4 end-to-end), no code changes:**
  `/tmp/m4-crash-drill/drill.sh` proved it in a single run, all assertions
  pass, ~2m44s total: session 1 (print-mode conductor pinned to `s1.jsonl`,
  launched under `setsid`) starts the plan + dispatches a 400-line 8×seq
  append drill; mid-run `kill -9 -- -PGID` (whole process group — see
  operational note 14). plan.json still says "running" (the dead executor
  never wrote a terminal status). Session 2 = a fresh pi process on the SAME
  session file → the recovery scan printed "Recovery: marked stale running
  tasks interrupted", ownership rebound, `plan_status` re-brief, resume via
  `resumeTaskId`, `complete_plan`. Result plan
  `20260820-125433-m4-crash-drill`: t1 interrupted, t2 done,
  `t2.sessionPath === t1.sessionPath`, drill.txt exactly lines 1..400 with no
  duplicates (no redo), final-report.md present. Artifacts in
  `/tmp/m4-crash-drill/` (drill.sh, s1.log, s2.log, plan dumps, procs
  evidence).
- **t3 — scripted verification with budget-overflow re-dispatch, no code
  changes:** `/tmp/m4-verify` — one print-mode Qwen conductor run drove a
  3-task plan in a scratch repo: t1 forced `context_budget_exceeded` via a
  per-dispatch `contextBudgetTokens` override, t2 fresh re-dispatch done,
  t3 `attachReports: ["t2"]` done, `complete_plan`. Result plan
  `20260820-132717-m4-verification-pass`: all 6 assertions pass (failure
  marker + Git State At Stop in t1's partial report, t3's attachedReports,
  notes.md content, no-commits fallback in final-report.md). (Budget
  calibration caveat: see operational note 15.)

### M4 part 2 — cross-session recovery scan: decision + spec — **DONE & VERIFIED (2026-08-20, plan `20260820-144559-pidelegation-m4-part`)**

**Done:** `Task.heartbeatAt` added (types.ts); `executeTask` stamps it at the running mark and refreshes every 10s via a timer cleared in `finally`; `recoverStalePlans` now takes `(nowMs, graceMs)` with `RECOVERY_GRACE_MS = 30_000` — a running task is interrupted only when its heartbeat is missing, unparseable, or >30s old. Verification: four no-LLM scan tests in `test/tools.test.mjs` (no-hb / 60s-hb / 5s-hb / done) plus the extended crash drill with Phase 1b negative case (a live second `pi -p` window during t1 did NOT stamp it) and a 35s grace-window wait before Phase 3 session 2 (a scan within 30s of a real crash sees a fresh heartbeat and changes nothing; the drill waits for the grace window for this reason). Both no-LLM suites green; commit be83568.

**Decision (with the user, 2026-08-20): heartbeat liveness (Option A)** —
"running in plan.json ⟹ a live executor owns it". Rejected: B (startedAt
grace only — long tasks still get falsely stamped), C (accept & document).
Background: operational note 16 (footgun observed live 3× this session).

Spec:

- `types.ts`: add `heartbeatAt?: string` to `Task` (executor liveness stamp,
  ISO).
- `index.ts` `executeTask`: set `heartbeatAt` when stamping the task
  "running"; while the worker runs, stamp `heartbeatAt` every 10s via a
  private timer cleared in a `finally` (covers `dispatch_task` AND
  `/delegation-test`, both go through `executeTask`).
- `plan-store.ts` `recoverStalePlans`: `export const RECOVERY_GRACE_MS =
  30_000`; new optional params `recoverStalePlans(nowMs = Date.now(),
  graceMs = RECOVERY_GRACE_MS)`; a running task is marked `interrupted` ONLY
  when `!t.heartbeatAt || nowMs - Date.parse(t.heartbeatAt) > graceMs`.
- Known cosmetic: a scan within 30s of a real crash sees a still-fresh
  heartbeat and changes nothing; the next session start picks it up. Fine.
- No-LLM tests (tools.test.mjs or a new file): fake plans in the fake HOME,
  using the `nowMs` injection: (a) running + no `heartbeatAt` → interrupted;
  (b) running + `heartbeatAt` = now−60s → interrupted; (c) running +
  `heartbeatAt` = now−5s → untouched; (d) terminal task → untouched.
- Re-verification: extend `/tmp/m4-crash-drill/drill.sh` with a NEGATIVE case
  — while t1 is running, run a quick load check `pi -p -e
  .pi/extensions/delegation --thinking off "/delegation-test"` (prints usage,
  exits); assert afterwards that t1 is STILL "running" in plan.json (no false
  stamp, no Recovery line for this plan); then the existing kill →
  interrupted → resume → complete assertions must still pass.
- Then: review gate per DESIGN.md §8.3, `complete_plan`, HANDOFF sign-off;
  conductor commits as "plan <id> t<n>: <title>".

**M4 part 2 kickoff prompt** (paste as first message in a fresh pi session):

> Continue PiDelegation M4 (part 2: recovery scan). Read DESIGN.md →
> HANDOFF.md (M4 part 1 state, M4 part 2 spec, operational notes) → the code
> in .pi/extensions/delegation/ (types.ts, plan-store.ts, index.ts,
> worker.ts). Pre-flight: run node test/guards.test.mjs, node
> test/tools.test.mjs and the /delegation-test load check — all must be
> green. Then start a plan with outlook: (1) implement heartbeat liveness per
> the M4 part 2 spec (types/executeTask timer/recoverStalePlans grace) + the
> four no-LLM scan tests; (2) re-run the crash drill
> /tmp/m4-crash-drill/drill.sh EXTENDED with the negative live-load-check
> case — a live second window must not stamp a running task, and the kill →
> interrupted → resume → complete path must still pass; (3) review gate per
> §8.3 + complete + update HANDOFF to M4 done + sign-off commit. Reminders:
> workers never commit (conductor commits as "plan <id> t<n>: <title>");
> extension edits only apply to FRESH pi processes; crash kills must take the
> whole process group (setsid + kill -9 -- -PGID); the local model is fast
> (15–30s per trivial task) — make drill missions multi-step.

## M5 kickoff notes (M4 signed off 2026-08-20) — **DONE 2026-08-20, see M5 entry in State** (kept for the record)

M5 = DESIGN.md §12/§15: the **ThinkPython pilot** (repo
`/home/titus/Documents/Projects/ThinkPython` — clean tree, AGENTS.md present,
no `.pi/delegation.json` yet). Scope per §12: conventions task + 4 chapter
tasks (incl. ch19, the largest reading) + final consistency pass ≈ 6 tasks;
arm 2 (delegation) first, then arm 1 (baseline: one plain pi session, same
scope), [+ optional arm 3 pi-conductor]. Success bar: peak contexts < 96k on
≥80% of tasks, quality ≥ baseline on human review, recovery drill works.

**Decisions (with the user, 2026-08-20, before kickoff):**

1. **Context watchdog: DEFERRED for the pilot.** Operational note 15 stands:
   the unsloth server underreports `usage.totalTokens` (~1/5 of reality), so
   the 96k `contextBudgetTokens` abort threshold effectively never fires
   within the 262k window. *(stale post-Option-C: 96k is now the soft warn/nudge
   threshold; the abort ceiling is 128k)* For M5, treat `maxTurns` + loop detection as the
   operative guards; judge the §12 success bar on observable quantities
   (turns, wall time, quality) with server-reported `peakContextTokens` as a
   TREND indicator only. Revisit a char-based local context estimate only if
   the pilot actually hits context-limit errors.
2. **Arm isolation + order:** run arm 2 (delegation) and arm 1 (baseline) on
   **separate branches from the same base SHA** (e.g. `m5/m2-delegation`,
   `m5/m1-baseline`); record the base SHA in the plan goal or first task
   report so diffs stay comparable. **Delegation arm first** (machinery is
   fresh, failures cheap to debug), baseline second.
3. **First M5 task = repo config:** create
   `/home/titus/Documents/Projects/ThinkPython/.pi/delegation.json` with pilot
   knobs — in particular `maxTurns: 120` (60 looks tight for chapter-scale
   missions with many read/edit/verify cycles); keep other defaults and note
   the watchdog caveat in a comment-less JSON sibling note in the plan.
4. **The pilot will span multiple conductor sessions** (chapter tasks run
   10–30+ min). On a dead/restarted session: re-attach the SAME session file
   (`pi --session <file>` or resume in TUI) → `plan_status` re-brief →
   `dispatch_task(resumeTaskId=…)` for the interrupted task (M4 recovery
   handles it). **Never start a second plan for the same goal.**

**Outlook for the kickoff plan** (~9 tasks, advisory):
(t1) ThinkPython repo config (`.pi/delegation.json`) + pilot scope check
(which 4 chapters; confirm ch19 included) + create branch `m5/m2-delegation`
from a recorded base SHA; (t2) conventions task; (t3–t6) the 4 chapter
tasks (incl. ch19); (t7) final consistency pass over the 4; (t8) baseline arm
1 on branch `m5/m1-baseline` (one plain pi session, same scope); (t9) metrics
table vs the §12 success bar + HANDOFF update + sign-off commit.

Pre-flight (all green before changing anything): `node test/guards.test.mjs`,
`node test/tools.test.mjs`, and the load check `pi -p --no-extensions -e
.pi/extensions/delegation --thinking off "/delegation-test"` (prints usage).

**M5 kickoff prompt** (paste as first message in a fresh pi session):

> Start PiDelegation M5 (ThinkPython pilot, arm 2 first). Read DESIGN.md
> (§11–§15 + report format §6.2) → HANDOFF.md (State, M5 kickoff notes +
> decisions, operational notes — esp. 12, 14, 15, 16) → the code in
> .pi/extensions/delegation/ if a task touches it. Pre-flight: run
> node test/guards.test.mjs, node test/tools.test.mjs and the
> /delegation-test load check — all must be green. Then start a plan in repo
> /home/titus/Documents/Projects/ThinkPython with the outlook from the M5
> kickoff notes. Honor the four pre-kickoff decisions: watchdog deferred
> (maxTurns/loop detection are the operative guards; judge success on turns/
> wall-time/quality), separate branches m5/m2-delegation and m5/m1-baseline
> from one recorded base SHA with delegation first, first task writes
> .pi/delegation.json (maxTurns 120), and the pilot may span sessions —
> re-attach the same session file and resume, never a second plan for the
> same goal. Reminders: workers never commit (conductor commits as "plan
> <id> t<n>: <title>"); extension edits only apply to FRESH pi processes;
> crash kills take the whole process group (setsid + kill -9 -- -PGID); the
> local model is fast — chapter missions are the exception (10–30+ min),
> trivial missions still need multi-step shaping for drills.

---

## M6-pre kickoff notes (scope change 2026-08-21) — **DONE (2026-08-21) — see "M6-pre done & verified" in State; kept for the record**

**What changed.** The user commissioned ecosystem research (pi packages for
plan/todo + subagents + model/thinking selection). Result: **keep PiDelegation as
the core** — no prebuilt package combines disk plan-of-record + crash recovery +
subagent dispatch, and none offers per-*dispatch* model/thinking selection (all do
static per-role or inheritance). New milestone **M6-pre** replaces M5 as the active
scope. The full research + approved design lives in **`RESEARCH.md`** — §4–§8 is
the spec to implement; §1 is the survey; §7 records the resolved decisions.

**Decisions (user, 2026-08-21 — do not relitigate):**
- Canonical provider for worker model IDs: **`Lemonade`** (unsloth serves one model
  at a time).
- Profiles (in `delegation.json`; §4.1 of RESEARCH.md has the exact block):
  `main` = `Lemonade/Qwen3.8-27B-GGUF` + `medium` (**default**); `deep` = same model
  + `xhigh` (escalation for design/architecture); `coder` =
  `Lemonade/Qwen3-Coder-Next-GGUF` + `thinking: null`; `fast` =
  `Lemonade/Qwen3.6-35B-A3B-MTP-GGUF` + `thinking: null`.
- Deviated dispatches (explicit `model`/`thinking` off-profile) record
  `profile: "custom"`.
- **No profile uses `off`**: true thinking-off needs dedicated Lemonade model
  entries with tuned parameters (future `*-nt` entries → no code change needed).
- Plan review = read-only review + framed feedback to the model (overlay `f`,
  `/planfb`); **no human editing of the plan**.
- New requirement: **interruption resilience** (power failure) — RESEARCH.md §8
  (R1 orphan-kill is the real gap; R2 session sanitization; R3 partial-report
  backfill; R4 git backfill; R5 harness-kill drill).

**Verified environment facts (2026-08-21, pi 0.84.2 pin unchanged):**
- Extensions get `ctx.modelRegistry: ModelRegistry` (dist/core/extensions/types.d.ts
  L221): synchronous `find(provider, id)` → `Model` with `reasoning: boolean` and
  optional `thinkingLevelMap` (levels mapped to `null` = unsupported; holes are
  first-class). This is the sanctioned capability-lookup pattern (same as the npm
  `pi-subagent-model-selection` package).
  - `Lemonade/Qwen3.8-27B-GGUF`: reasoning, map `off/low/medium/xhigh` supported,
    `minimal/high/max` null.
  - `Lemonade/Qwen3-Coder-Next-GGUF`: `reasoning: false` → any `--thinking` is a
    validation error.
  - `Lemonade/Qwen3.6-35B-A3B-MTP-GGUF`: reasoning, **no** thinkingLevelMap (fixed
    mode) → profiles pass no `--thinking`.
- `pi.sendUserMessage(text, { deliverAs: "steer" | "followUp" })` sends a real user
  message from an extension (reference: bundled
  `examples/extensions/send-user-message.ts`). Plain call throws while streaming —
  always pass `deliverAs` when not idle.
- Existing plumbing to reuse: `executeTask` already accepts `model`/`thinking`
  options (index.ts ~L156/213); today they're hardcoded to the conductor session's
  `ctx.model`/`ctx.thinkingLevel` (~L598–616, L836). `worker.ts` appends
  `--model`/`--thinking` flags only when set (re-verify the null-thinking path in
  M6-pre.1).

**Operating notes for M6-pre (in addition to the standing notes above):**
- Previous milestones were developed via self-delegation: `start_plan` in the
  PiDelegation repo itself, tasks committed as `plan <id> t<n>: <title>` (see git
  log). Do the same; RESEARCH.md §6 M6-pre.1–.4 is the outlook.
- The implementing session should now run on 27B `medium` (the new `main`
  default) — deliberate dogfood. Escalate to `xhigh` for the trickier pieces
  (recovery-scan changes in M6-pre.4) if the conductor/user judges it needed.
- All changes are additive to the plan state format; old plans must keep
  recovering exactly as before (unit-test this: no-config back-compat, no-pid
  recovery).
- Pre-flight: `node test/guards.test.mjs` + `node test/tools.test.mjs` green before
  and after each sub-milestone.

**M6-pre kickoff prompt** (paste as first message in a fresh pi session in this
repo, model = Lemonade 27B medium):

> Start PiDelegation M6-pre (multi-model dispatch + plan review + interruption
> resilience). Read RESEARCH.md in full — §4–§8 is the approved design/spec, §7
> the decisions, §1 the ecosystem survey — then HANDOFF.md (M6-pre kickoff notes
> + State + operational notes), then the code in .pi/extensions/delegation/ as
> needed. Pre-flight: node test/guards.test.mjs and node test/tools.test.mjs,
> both green. Track the work with start_plan in THIS repo (self-delegation, as
> prior milestones; outlook = M6-pre.1–.4 from RESEARCH.md §6), commits as
> "plan <id> t<n>: <title>". Implement in order M6-pre.1 → .4; after each
> sub-milestone re-run both test files. Honor: Lemonade provider IDs, the four
> profiles with main (medium) default, "custom" for deviated dispatches, no
> `off` profiles, validation via ctx.modelRegistry with pass-through warn on
> lookup miss, no human plan editing, R1–R5 resilience scope, additive-only
> state format. When done: update DESIGN.md/HANDOFF.md/README.md to absorb
> RESEARCH.md (M6-pre.3) and sign off.

---

## M6 kickoff notes (re-scoped with the user, 2026-08-21) — **DONE 2026-08-22 — see "M6 editorial pass done & verified" in State; kept for the record**

DESIGN.md's M6 row says "pi-package packaging/sharing; M5 re-validation as a
profile-mixed experiment". With the user (2026-08-21), the re-validation half
was **re-scoped**: instead of re-running the M5 4-chapter scope from the
pre-pilot base `eb457166`, run a **full production editorial pass over ALL 20
chapters** on current main — the question becomes "how could an editor pass
work, end to end". Packaging remains the other M6 half (sequencing open).

**Decisions (with the user, 2026-08-21):**

1. **Base = current ThinkPython `main` @ 4866fc6** (M5 fixes merged). New
   branch `m6/editor-pass-all`. ch05/ch11/ch13/ch19 were already deeply passed
   by M5 → they serve as **control tasks**: a well-behaved pass finds ≈0 there
   (measures over-editing, previously unmeasured). No new arm-1 baseline
   (nothing about the baseline changed; M5 arm 1 stands).
2. **One chapter per task** (20 chapter tasks), plus repo-wide conventions
   audit (first) and final consistency pass (last) → ~23 tasks total. ch01 and
   ch20 have no exercise scaffolds but still get the full reading/instructions
   deep pass.
3. **Profiles: allowed with a stated policy** (not forced): chapter deep
   passes → `main`; repo-wide scans (conventions audit, consistency pass) →
   `fast`; mechanical fix follow-ups → `coder`; `deep` only for genuine
   design/architecture questions. Every dispatch records its profile →
   per-task metrics column.
4. **Failure rule:** worker abort (turn cap / loop) → retry ONCE with a fresh,
   tighter mission; still failing → record the task failed-with-reason and
   CONTINUE to the next chapter. The pass must complete; gaps must be visible
   in the final report. Never silently skip.
5. **Scale expectation:** ~8–14 h worker wall + conductor review; the run
   spans multiple sessions (may run overnight). Same rule as M5: re-attach the
   SAME session file → `plan_status` → `dispatch_task(resumeTaskId=…)`.
   **Never a second plan for the same goal.**
6. **Success bar:** (1) per-chapter table turns/wall/peak-ctx/profile/
   findings, aggregate vs M5's 10–35 min per chapter; (2) completeness — all 20
   chapters terminal (done or failed-with-reason); (3) the 4 pre-reviewed
   chapters come back ~clean (over-editing check); (4) conductor health over a
   23-dispatch run (lapse rate, context growth — stress-tests the
   conductor-context-bloat risk a 7-task pilot couldn't). Findings consolidate
   in the final report → human review gate → branch disposition by the user
   (merge/discard, as M5).
7. Watchdog stays DEFERRED (HANDOFF note 15: server underreports totalTokens
   ~1/5); `maxTurns: 120` + loop detection are the operative guards;
   server-reported peak context is trend-only.

**Prep done (2026-08-21):** branch `m6/editor-pass-all` created from
`4866fc6`; `/home/titus/Documents/Projects/ThinkPython/.pi/delegation.json`
written: `maxTurns: 120`, `defaultProfile: main`, four profiles (main =
Qwen3.8-27B medium; deep = Qwen3.8-27B xhigh; coder = Qwen3-Coder-Next, no
thinking; fast = Qwen3.6-35B-A3B-MTP, no thinking — model IDs verified against
`~/.pi/agent/models.json`).

**M6 kickoff prompt** (paste as first message in a fresh pi session in
ThinkPython, model = Lemonade/Qwen3.8-27B-GGUF medium):

> Start PiDelegation M6 (ThinkPython full editorial pass, profile-mixed). You
> are in /home/titus/Documents/Projects/ThinkPython on branch
> m6/editor-pass-all (from main@4866fc6); .pi/delegation.json is already in
> place (maxTurns 120; profiles main/deep/coder/fast, default main — read it).
> Read PiDelegation's DESIGN.md (§6–§9, §11 + report format) and HANDOFF.md
> ("M6 kickoff notes" + operational notes, esp. 15) — both in
> /home/titus/Documents/Projects/PiDelegation — then this repo's AGENTS.md
> (house checks). Goal: ONE delegated editorial pass over ALL 20 chapters,
> plus a repo-wide conventions audit and a final consistency pass, tracked by
> ONE plan (start_plan in THIS repo; advisory outlook: scope-check →
> conventions audit → ch01…ch20 one task each → final consistency pass).
> Per-chapter deep pass (a)–(f): (a) scaffold shape; (b) doctest
> achievability; (c) execute & verify every reading code snippet; (d) 1:1
> exercise mapping + all File: refs resolve; (e) demo # NOTE: markers;
> (f) modern type annotations. Add a dated CHANGELOG entry when fixes land.
> Profile policy (per dispatch, nature of work): chapter deep passes → main;
> repo-wide scans (conventions audit, consistency pass) → fast; mechanical fix
> follow-ups → coder; deep only for genuine design/architecture questions.
> ch05/ch11/ch13/ch19 were already deeply passed (M5, merged in 4866fc6) —
> control tasks: expect near-clean, do NOT re-edit or polish already-compliant
> content; report a clean pass when zero fixes. Failures: abort → retry ONCE
> with a fresh tighter mission; still failing → record failed-with-reason and
> CONTINUE — the pass must complete, gaps visible in the final report, never
> silently skip. This run spans multiple sessions (~8–14 h; may run
> overnight): on a dead/restarted session re-attach the SAME session file →
> plan_status → dispatch_task(resumeTaskId=…); NEVER a second plan for this
> goal. Workers never commit (you commit at task boundaries as "plan <id>
> t<n>: <title>"). Judge on turns/wall-time/quality; server-reported context
> is trend-only. Final report: per-chapter metrics (turns, wall, peak ctx,
> profile, findings) + consolidated findings list for human review.

---

## M7 kickoff notes (examples restructure, scoped with the user 2026-08-22) — **DONE 2026-08-22, merged to ThinkPython main**

**Result (2026-08-22):** Executed as a single delegation plan
(`20260822-071348-m7-examples-restructure`, 24 tasks, zero task failures,
~single session run). All decisions held; no deviations. Every code chapter
(ch02–ch19) has `chapterNN/examples/` with 1–3 concept-bounded,
production-style examples (verified: 128 `.py` compile, 21 example-doctest
files green, ch19 unittest suite 18/18, zero stale demo refs, all README/
File: links resolve). ch03 bug-hunt scripts in `exercises/` (bugs preserved)
+ 3 new house-shape exercises + 1 example; ch01/ch20 no-op as scoped; all 12
solution-bearing chapters (ch08–ch19) carry agent-only `## Reference
Solutions` sections, each verified green against scaffold doctests. M5/M6
control chapters (ch05/ch11/ch13/ch19) checked — prior fixes survived. Author
follow-ups applied: CHANGELOG "What This Adaptation Changes" reworded from
demo-script wording (commit 07bee77); ch16 reading's inline `add_time`/
`__add__` teaching content left as-is (author: fine). Branch
`m7/examples-restructure` squashed to one commit and merged into ThinkPython
`main` as **bfc808c** (2026-08-22); local branch retained.

User-requested structural pass on ThinkPython (branch
`m7/examples-restructure` from main@347ad86, created 2026-08-22):

1. **Replace the per-chapter demo scripts with a `chapterNN/examples/`
   directory** of practical, production-style example programs — "this is
   what production code would look like in a job" — using **only concepts
   from chapterNN and earlier chapters** (docstrings, type annotations, small
   functions, `__main__` guards, error handling within known concepts; at
   least one example per chapter should combine current + previous-chapter
   concepts).
2. **Ensure every chapter whose reading teaches code has practice exercises**
   where possible.
3. **Assess `unittest` coverage and use classic unittest suites where the
   textbook supports it**, rather than doctest alone.

**Pre-research facts (verified 2026-08-22):**
- Chapter-root code inventory: ch01 `test_setup.py` (env check), ch02
  `chaos.py`, ch03 `demo_print.py`/`demo_input.py` (**intentional-bug hunt
  assets for its exercises**, not examples), ch05 `draw_square/snail/shapes.py`,
  ch06 `countdown.py`/`draw_tree.py`, ch07–ch19 one `demo_*.py` each (ch17 also
  `draw_shapes.py`), ch20 none. 49 `demo_` mentions across 11 readings +
  AGENTS.md + README (+CHANGELOG history, untouchable).
- **Item 2 gap: ch03** (12 code fences, ZERO exercises). ch01/ch02/ch20 have
  no reading code — presumed out of scope, recon must confirm with
  justifications.
- **Item 3 answer: the book DOES cover `unittest`** — ch19 "Debugging"
  (reading L800–840: `TestCase`, `unittest.main`, a runnable suite).
  `unittest` is therefore a known concept from ch19 onward.
- **Key coupling — demos double as the solution bank:** all 20 instruction
  files carry a "Solution awareness" line naming their demo(s); AGENTS.md has
  three demo-tied house conventions (layout line, "scaffolds vs demos",
  `# NOTE:` solution-marker rule). ch03's bug-hunt scripts are exercise
  assets, not examples.

**Decisions (1 CONFIRMED by the author 2026-08-22; the rest are conductor
defaults standing as approved — the run must not re-litigate these; report
deviations as Needs Decision):**
1. **Solution bank moves OUT of code, INTO the chapter instructions
   (confirmed by author).** `examples/` must NOT contain exercise solutions.
   When a demo file is deleted, its exercise-solution functions are EXTRACTED
   and embedded in the chapter's `.github/instructions/chapterNN.instructions.md`
   under an agent-only `## Reference Solutions` section — visible to the AI
   coach (for checking learner work), NEVER to the learner. Each chapter's
   "Solution awareness" line becomes: reference solutions live in this file —
   never show or paste them; coach with hints; scaffold doctests are the
   executable spec; keep reference solutions in sync with the scaffolds.
   Demos without exercise solutions (worked-example style, e.g. ch04/ch05/
   ch06/ch07 per t1's map) need no extraction — their solution-awareness note
   simply states the examples cover the concepts. The `# NOTE:` marker
   convention retires with the demo files.
2. **Layout:** `chapterNN/examples/` (chapter-local, matching the repo's
   per-chapter layout); **1–3 examples per code chapter, ~20–80 lines each**.
   Old demo scripts are deleted in the same task that lands their replacement
   and updates that chapter's reading + instructions refs.
3. **Exercise assets stay with exercises:** ch03's bug-hunt scripts move to
   `chapter03/exercises/` (intentional bugs preserved; instructions `File:`
   refs updated). `test_setup.py` stays at the ch01 root (environment check,
   not a concept example). `chaos.py` moves to `chapter02/examples/` (it IS a
   practical example).
4. **unittest policy (answers item 3):** ch19's examples ship a classic
   `test_*.py` unittest suite (book-taught, best-practice demonstration);
   chapters 03–18 examples may use doctests where natural; scaffolds KEEP the
   house doctest convention (ch04 onward) — unittest does not replace it.
5. **ch03 gets new practice exercises** (house scaffold shape, doctest specs)
   in its chapter task; ch01/ch02/ch20 documented as out of scope unless
   recon finds reading-taught concepts worth exercising.
6. **Concept-boundary rule is a hard check:** each chapter task verifies its
   examples use no concept first taught after chapterNN (recon's t1 spec
   should carry a per-chapter "known concepts" one-liner list).

**Spec for t1 (recon + conventions, profile `deep`):** inventory + reference
map (every demo mention, incl. cross-chapter imports, e.g. ch17
draw_shapes), per-chapter known-concepts list, confirm item-2 scope calls,
then apply the GLOBAL convention changes: AGENTS.md (replace demo/
`# NOTE:` conventions with examples/ + the instructions-embedded Reference
Solutions convention), README (layout line), and a dated CHANGELOG entry.
Chapters then execute the spec.

**Outlook (~22 tasks, advisory):** t1 recon + global conventions (deep) →
t2–t21 one task per chapter ch01–ch20 (main; ch20 = confirm no-op + doc
consistency) → t22 final consistency pass (fast): all refs resolve, repo-wide
py_compile, all doctest/unittest suites green, AGENTS/README/CHANGELOG
consistent, no stale demo mentions outside CHANGELOG history.

**Scale/ops:** creative work — expect 15–40 min/chapter, ~8–15 h total,
spans sessions (same never-a-second-plan rule). `.pi/delegation.json` already
in the working tree (maxTurns 120, four profiles). Global extension symlink
(op note 22) makes plain `pi` load the delegation tools. Success bar:
(1) every code chapter has 1–3 concept-bounded, executed, best-practice
examples and its old demo deleted with zero stale refs; (2) ch03 exercises
land, item-2 scope calls justified; (3) ch19 unittest suite runs green and is
referenced from the reading/instructions; (4) control: ch05/ch11/ch13/ch19
example rewrites must not regress M5/M6 content fixes (spot-check the known
fixes survive — e.g. ch11 NOTE: markers' replacement convention, ch13/ch19
content). Workers never commit; conductor commits "plan <id> t<n>: <title>";
abort → retry once → record + continue.

**M7 kickoff prompt** (paste as first message in a fresh pi session in
ThinkPython, model = Lemonade/Qwen3.8-27B-GGUF medium):

> Start PiDelegation M7 (ThinkPython examples restructure). You are in
> /home/titus/Documents/Projects/ThinkPython on branch
> m7/examples-restructure (from main@347ad86); .pi/delegation.json is in
> place (maxTurns 120; profiles main/deep/coder/fast, default main). Read
> PiDelegation's HANDOFF.md "M7 kickoff notes" (in
> /home/titus/Documents/Projects/PiDelegation) — the approved spec and
> decisions live there, do NOT re-litigate them — then this repo's AGENTS.md
> and README. Goal: per-chapter `chapterNN/examples/` directories of 1–3
> practical, production-style example programs (docstrings, type
> annotations, small functions, __main__ guards, error handling within known
> concepts; ≥1 example combines current + previous-chapter concepts) using
> ONLY concepts from chapterNN and earlier; old demo scripts deleted in the
> same task with all reading/instructions refs updated; ch03 bug-hunt
> scripts move to exercises/ (bugs preserved); ch03 gains new house-shape
> practice exercises; ch19 examples ship a classic test_*.py unittest suite
> (unittest is book-taught in ch19 Debugging); doctest stays the scaffold
> convention; exercise solutions are NEVER written into examples — when a
> demo is deleted, extract its solution functions into that chapter's
> instructions file under an agent-only "## Reference Solutions" section
> (coach may check against them, never show or paste them; scaffold
> doctests are the executable spec). One plan in THIS repo (advisory outlook: recon+global
> conventions → ch01…ch20 one task each → final consistency pass). Profile
> policy: recon/spec → deep; chapter tasks → main; final consistency → fast.
> Per-chapter verification: execute every example (side-effectful ones in a
> /tmp copy), run its doctests/unittests, grep the chapter for stale demo
> refs, and check the concept boundary against t1's known-concepts list.
> This run spans sessions (~8–15 h): on a dead/restarted session re-attach
> the SAME session file → plan_status → dispatch_task(resumeTaskId=…); NEVER
> a second plan. Workers never commit (you commit at task boundaries as
> "plan <id> t<n>: <title>"); abort → retry ONCE with a tighter mission →
> still failing record failed-with-reason and CONTINUE. Dated CHANGELOG entry
> per touched chapter. Final report: per-chapter metrics + example inventory
> + any Needs Decision items for the author.

---

## M8 kickoff notes (2026-08-23) — **DONE 2026-08-23/24 — see "M8 done & verified" in State; kept for the record**

**Background (user observations from the 2026-08-22 production runs — M6
editorial pass / M7 — now being fixed):**
- Plan start AND plan end each caused a **KV-cache invalidation (full
  re-prefill) of the conductor session** — very expensive when the conductor
  context is large.
- **No invalidation happens BETWEEN dispatched tasks** (tool results append at
  the tail) — that part is correct and must be preserved.
- **The worker's actual thinking is discarded:** `worker.ts` (~L435) does
  `case "thinking_delta": emit("… thinking")` — the delta content is parsed
  (L147–148) then thrown away, so the `/plan` live tail and the tool row only
  ever show the placeholder `… thinking`.
- The user wants to read a **substantive, detailed plan of action** from the
  `/plan` overlay — "an Epic in a Jira ticket with sub-tasks that will
  eventually be given to agents, and even those sub-tasks having some details
  (maybe even the planned mission for each agent)" — so they can inspect and
  steer before/during execution. Steer = ordinary chat messages to the
  conductor (no new feedback channel).
- A per-task **"mission" reader key `m` already exists** from M6-pre.2
  (ui.ts `view = "mission"`, ~L475) — the user confirmed it is helpful; make
  it discoverable, do not rebuild it.

**Decisions (with the user, 2026-08-23 — do NOT relitigate; report deviations
as Needs Decision):**

1. **KV-stable tool registration (the KV fix).** Root cause: `refreshPlanTools()`
   (index.ts L103) calls `piApi.setActiveTools()` when a plan starts (adds
   dispatch_task/set_outlook/complete_plan) and when it completes (removes
   them) — tool schemas ride in the LLM request PREFIX, so both transitions
   force a full re-prefill. Fix: **ALL FIVE delegation tools (start_plan,
   dispatch_task, set_outlook, complete_plan, plan_status) are registered
   ALWAYS-ACTIVE**; `setActiveTools` is never called mid-session; the
   "no plan" guard becomes purely the existing runtime check in
   dispatch_task/set_outlook/complete_plan ("No active plan in this session —
   call start_plan first"). **Accepted cost (user-approved):** ~1KB of tool
   descriptions ride in every pi session's requests even with no plan
   (one-time; the prefix stays cached). **NO config knob.** Conductor-protocol
   message injection stays as-is (append-only custom message = tail =
   cache-safe). **Worker recursion is ALREADY prevented** — workers spawn with
   `--no-extensions` (JsonTransport, worker.ts L89; op note 10) — so the
   delegation tools never exist inside a worker; this needs no change, only a
   verification check in t2. Docs claims that tools are "dynamically
   deactivated via setActiveTools" (DESIGN.md §8, the HANDOFF M2 entry, the
   README) must be updated by the docs task (t8).
2. **NO plan-approval enforcement and NO new feedback channel** (user
   explicitly declined code-enforcement). Do not add `approve_plan`, no
   `/planok`, do not touch `/planfb` or the overlay `f` key. The
   approval/steering story is: a readable detailed plan (decision 5) +
   ordinary steering messages.
3. **ROLES (named persistent role sessions, e.g. architect/reviewer
   back-and-forth loops): DEFERRED to a future planning round.** Do not design
   or stub them in M8; this section records the deferral (also goes into
   DESIGN.md §13 via t8).
4. **THINKING VISIBILITY:** stream the worker's ACTUAL thinking text into the
   live tail and the `/plan` overlay live view (replacing the placeholder).
   The worker session name/path already appears in tool results — that covers
   "attach to a named session"; no terminal-attach work. **Keep the
   print-mode console fallback quiet:** do not spam thinking lines in
   print/json mode — rule: only →/✗/⚠ lines stream to the console, as today.
5. **PLAN STRUCTURE (upgraded outlook):** outlook items become `string`
   (back-compat) OR an object `{title, profile?, detail?, mission?}` — the
   "Epic sub-task" shape: `title` (short line), `profile?` (intended model
   profile), `detail?` (1–3 sentences: what this task will do and why),
   `mission?` (optional PRE-DRAFTED full mission text the conductor intends
   to dispatch). Pre-drafted missions are **ADVISORY**: the conductor still
   writes the real mission at dispatch time (reactive planning, DESIGN.md
   §1/§3 — after seeing prior reports), but the conductor protocol must
   require it to **reuse/adapt the pre-drafted mission** rather than silently
   diverging from what the user read and approved. **Compact renderings**
   (outlook pane, `plan_status`, start_plan/set_outlook results, widget):
   `[<profile>] <title>` (brackets only when profile set; bare strings render
   exactly as today). **Full renderings** (new `/plan` overlay `p` view — see
   t5): the Epic document — goal, repo, then each planned item with
   title/profile/detail/mission, then the executed task log. **State format is
   additive-only:** existing plans with string outlooks render unchanged.

**Per-task spec** (shape: file(s) + symbols, what to do, acceptance criteria):

- **t2 — KV-stable tools.** `index.ts` — retire `refreshPlanTools()` (L103)
  and all three of its call sites (session_start rebind ~L491, start_plan
  ~L644, complete_plan ~L950) so the five tools are permanently active at
  registration and NO `setActiveTools` call happens on session_start rebind,
  start_plan, or complete_plan; keep start_plan/plan_status behavior
  (they are always active today); verify `--no-extensions` is still passed by
  JsonTransport (worker.ts L89) — **report it, change nothing**. Acceptance:
  no `setActiveTools` call remains reachable in index.ts; the "no active
  plan" errors still fire (dispatch_task ~L694, set_outlook ~L915,
  complete_plan ~L946); a no-LLM test (extend `test/tools.test.mjs`) asserts
  all five tools are active right after load AND still active after a full
  start→dispatch→complete lifecycle.
- **t3 — thinking stream.** `worker.ts` — replace the `thinking_delta`
  placeholder (`case "thinking_delta": emit("… thinking")`, ~L435; deltas
  already arrive at L147–148) with the streamed thinking content: accumulate
  deltas per assistant message, emit with a distinguishable prefix (spec
  choice: `◆ ` + the trailing line fragment, newline-joined like text deltas;
  t3 must document the exact line format in its report), respecting the
  existing ~1s throttle (L376) and `LIVE_TAIL_CAP` (index.ts L78); the ui.ts
  live view + the tool-row live line must render it without breaking existing
  rows; the print-mode console fallback must NOT emit thinking lines (only
  →/✗/⚠, as today). Acceptance: a fake-transport unit test in
  `test/guards.test.mjs` feeding `thinking_delta` events asserts the new
  lines appear and the `… thinking` placeholder is gone on that path; all
  existing guard tests pass.
- **t4 — plan structure (outlook enrichment).** `types.ts` (L81
  `outlook: string[]` → union `Array<string | OutlookItem>` with
  `OutlookItem = {title: string; profile?: string; detail?: string;
  mission?: string}`); `plan-store.ts` (`createPlan` L145 / `setOutlook`
  ~L190 — **spec pick: pass-through normalization** — items are stored exactly
  as given (strings stay strings), so old plans stay byte-identical and
  mixed outlooks round-trip losslessly; all rendering goes through ONE
  compact/full render helper so strings and objects are handled in one place);
  `index.ts` (start_plan ~L618 + set_outlook TypeBox schemas accepting
  `string | {title, profile?, detail?, mission?}`; `plan_status` compact
  rendering); `conductor.ts` (protocol text updated to instruct: write
  substantive outlook items — `profile` + 1–3 sentence `detail`; pre-draft
  `mission` for non-trivial tasks — and to reuse/adapt the pre-drafted
  mission at dispatch instead of silently diverging from it); `ui.ts`
  (compact `[profile] title` rendering in the outlook pane L618–628,
  `planSummaryText` L168/191, `staleOutlookMarkers` ~L145 must match on the
  item's `title`, and dispatchRenderCall/result wherever outlook is shown).
  Acceptance: no-LLM tests for shaping/normalization + compact rendering
  (mixed string/object outlooks; an old plan.json with string outlooks
  renders unchanged; `set_outlook` with objects; `mission?` round-trips into
  plan.json); both test files green.
- **t5 — /plan overlay plan view.** `ui.ts` `PlanOverlayComponent` — add a
  `p` key → a read-only PAGER of the plan-overview "Epic" text (plan id,
  goal, repo, created/updated, every planned outlook item with
  title/profile/detail/mission using the t4 rendering, then the per-task
  log: id/status/title/profile/ctx/duration + digest), built by reusing the
  existing report-pager mechanics (the `view = "report"` pattern);
  update the hint line to advertise r (report), m (mission), l (live), p
  (plan), f (feedback); keep the existing `m` mission view (~L475) as-is —
  its discoverability comes from the hint line only. Acceptance: a headless
  overlay test in `test/tools.test.mjs` extended for the p view (opens,
  content contains the goal + rendered outlook items incl. a detail and a
  mission, Esc back then closes); existing overlay tests pass.
- **t6 — test + load pass.** Run `node test/guards.test.mjs`,
  `node test/tools.test.mjs`, and the load check `pi -p --no-extensions -e
  .pi/extensions/delegation --thinking off "/delegation-test"` (prints
  usage); fix anything broken. Acceptance: all three green, report exact
  commands + results.
- **t7 — live TUI verification.** In a SCRATCH repo (e.g. `/tmp/m8-verify`,
  launched with `pi -e /home/titus/Documents/Projects/PiDelegation/.pi/
  extensions/delegation`): start a small 2-task plan where the CONDUCTOR is
  instructed (in the test prompt) to give `start_plan` structured outlook
  items (at least one with `profile` + `detail` + a pre-drafted `mission`);
  shape the missions per op note 12 (multi-step, e.g. the 400-line seq-append
  drill) and use the DEFAULT conductor model so thinking is ON. Verify live:
  (a) overlay `p` view renders the Epic text (goal + structured outlook incl.
  the mission); (b) overlay `m` view shows the dispatched mission; (c) overlay
  `l` live view shows REAL thinking text (not `… thinking`); (d)
  `dispatch_task` is callable immediately after `start_plan` in the SAME
  session (the t2 property — no tool-activation round-trip needed); (e) after
  `complete_plan` the widget clears and `plan_status` still works; (f) report
  whether tool availability changed across the plan lifecycle (it must not —
  t2). Reminder: extension edits only apply to FRESH pi processes; delete the
  scratch plan dir afterwards (keep reference plans). Acceptance: report lists
  each check (a)–(f) with observed evidence.
- **t8 — docs + sign-off.** `DESIGN.md` (§3 concepts table — outlook;
  §6.1 outlook shape; §8.1/§8.2 — always-active tools + the protocol's
  outlook-authoring duty; §9.2 overlay keys incl. `p`; §9.3 thinking in the
  live tail; §13 roadmap — M8 row + the roles deferral note), `README.md`
  (wherever it describes the outlook / profiles), `HANDOFF.md` State entry
  "M8 done & verified" with metrics. Historical record mentions of
  `setActiveTools` (the M2 State entry, op note 7) get a "(M8: tools now
  always-active)" superseded note rather than a rewrite. The conductor
  commits as `plan <id> t<n>: <title>` (not the kickoff author). Acceptance:
  no stale "setActiveTools / dynamically deactivated" claims remain in the
  docs; the State line is consistent with the section above.

**Pre-flight checklist (all green before changing anything):**

```bash
node test/guards.test.mjs
node test/tools.test.mjs
pi -p --no-extensions -e .pi/extensions/delegation --thinking off "/delegation-test"   # prints usage
```

**t7 evidence note (appended by t8, 2026-08-24):**

- **Check (a) mission block unobservable — model, not product.**
  Qwen3.8-27B@xhigh failed structured-outlook compliance in BOTH live runs:
  run 1 silently dropped item 1's `detail`/`mission` (the conductor
  self-reported: "in my start_plan call I only sent the title"); run 2
  mangled the JSON (prompt tail stuffed into `profile`, item 2 lost; an
  announced `set_outlook` repair never landed in plan.json). The `p` view UI
  itself was verified correct: it rendered exactly what was stored (plan
  id/goal/repo/timestamps, `[main]` compact tag, `detail:` line, TASKS log,
  pager footer) and the mission-render path is covered by t5's headless
  overlay test (`overlay-plan-outlook-mission`). Disposition: accepted with
  the headless coverage, PLUS the t8 start_plan/set_outlook result echo so
  the conductor can self-correct against the stored shape (Needs Decision
  item 1, option ii).
- **`plan_status` after `complete_plan` shows "No active plan" — INTENDED
  pre-existing behavior (since M2; unchanged by M8), confirmed 2026-08-24:**
  `getActivePlan()` requires `status === "active"`, so a terminal plan leaves
  the active set (and is not in the recoverable list either); the
  `final-report.md` + plan.json in `~/.pi/plans/<id>/` are the durable record.
  Not a bug (t7 Needs Decision item 2).

**Standard reminders:** workers never commit (the conductor commits as
`plan <id> t<n>: <title>`); extension edits apply to **FRESH pi processes**
only; the local model is fast (15–30s per trivial task) — shape drill
missions multi-step (op note 12); crash drills, if used, must kill the whole
process group (`setsid` + `kill -9 -- -PGID`, op note 14).

**M8 kickoff prompt** (paste as first message in a fresh pi session in this
repo, model = Lemonade/Qwen3.8-27B-GGUF medium):

> Start PiDelegation M8 (conductor KV stability + plan visibility). Read
> DESIGN.md → HANDOFF.md ("M8 kickoff notes" — the approved spec + decisions
> live there, do NOT relitigate them — plus State + operational notes, esp.
> 10, 12, 14, 20) → the code in .pi/extensions/delegation/ top to bottom
> (types → config → plan-store → prompts → worker → conductor → ui → index).
> Pre-flight: node test/guards.test.mjs, node test/tools.test.mjs, and the
> /delegation-test load check — all must be green. Track the work with
> start_plan in THIS repo (self-delegation, as prior milestones); the
> per-task spec in the M8 kickoff notes is the outlook: t2 KV-stable tools
> (retire refreshPlanTools — all five delegation tools always-active, zero
> setActiveTools mid-session, runtime "no active plan" guards stay, verify +
> report --no-extensions in JsonTransport); t3 thinking stream (replace the
> "… thinking" placeholder in worker.ts with real streamed thinking text,
> ◆-prefixed, ~1s throttle + LIVE_TAIL_CAP, quiet in print mode); t4 outlook
> enrichment (outlook items = string | {title, profile?, detail?,
> mission?}; pass-through normalization; compact render "[profile] title";
> conductor protocol requires substantive outlook items + reuse/adapt of
> pre-drafted missions at dispatch); t5 /plan overlay p view (read-only Epic
> pager: goal, repo, structured outlook incl. detail+mission, task log; hint
> line advertises r/m/l/p/f; existing m view untouched); t6 test + load pass
> (both suites + load check green); t7 live TUI verification in a scratch
> repo (structured outlook with a pre-drafted mission, real thinking in the
> l view, p view renders the Epic, dispatch right after start_plan in the
> same session, widget clears after complete_plan, tool availability
> unchanged across the lifecycle); t8 docs + sign-off (DESIGN.md §3/§6.1/
> §8.1/§8.2/§9.2/§9.3/§13 incl. roles deferral, README outlook/profiles,
> HANDOFF State "M8 done & verified"). Honor the five 2026-08-23 decisions:
> always-active tools (accepted ~1KB cost, NO config knob), NO plan-approval
> enforcement and NO new feedback channel, roles DEFERRED (do not design or
> stub), thinking visible in TUI live views only (print mode stays
> →/✗/⚠-only), additive-only state format (string outlooks render
> unchanged). Reminders: workers never commit (you commit at task boundaries
> as "plan <id> t<n>: <title>"); extension edits only apply to FRESH pi
> processes; the local model is fast — make drill missions multi-step
> (400-line seq-append shape); delete scratch plan dirs afterwards (keep
> reference plans).
