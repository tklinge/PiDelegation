# PiDelegation — Handoff / Current State

> Read order for a fresh session: **DESIGN.md** (the spec — it is the contract) →
> **this file** (state, operational notes, next milestone) → the code in
> `.pi/extensions/delegation/` (read top to bottom: types → config → plan-store →
> prompts → worker → conductor → ui → index).

## State (as of commit `d413ac5` — M0–M2 + M3 pre-checks)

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
  (plan-driving tools also dynamically deactivated via `setActiveTools`).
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
- **M3 is next** (UI: `/plan` overlay, rich tool-row rendering, notifications
  pass). M4 (handoffs/review drill), M5 (pilot) remain.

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
   LLM call.
8. **Standalone jiti tests needing `typebox`/`pi-tui`** (see
   `test/tools.test.mjs`): alias `typebox` →
   `…/pi-coding-agent/node_modules/typebox/build/index.mjs`,
   `@earendil-works/pi-tui` →
   `…/pi-coding-agent/node_modules/@earendil-works/pi-tui/dist/index.js`, and
   stub `@earendil-works/pi-coding-agent` with a tiny mjs exporting
   `CONFIG_DIR_NAME` + `getAgentDir` (avoids loading all of pi). Set a fake
   `process.env.HOME` *before* importing the extension to isolate `~/.pi/plans`
9. **Demo artifacts** in `~/.pi/plans/` (M1 scratch plans were deleted on
   2026-08-19; keep these two terminal references): `20260819-160215-m2-verification-three`
   (complete 3-task plan, forced `max_turns` failure + retry, final-report.md)
   and `20260819-180614-m3-pre-check` (complete plan whose single task was
   Esc-cancelled mid-run — reference for cancelled/partial-report shape).
10. **Workers run with `--no-extensions`** (deliberate, in `JsonTransport`): no
    recursion into the delegation extension, no project-trust prompt hangs.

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

## M3 scope (DESIGN.md §9.2, §9.3, §9.4 — "UI")

M2 already ships: widget (§9.1, live-verified), notifications (plan start/
complete, task failure — live-verified), minimal `dispatch_task`
renderCall/renderResult. M3 delivers the rest of §9:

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

## M3 kickoff prompt (paste into a fresh agent session in this repo)

```
You're continuing PiDelegation (this repo). Milestones M0–M2 plus the M3
pre-checks (live Esc-abort, session-resume rebind, attach-overflow test) are
done and committed. Read, in order: DESIGN.md (the spec — it's the contract),
HANDOFF.md (current state, environment facts, gotchas, M3 scope + verification
criterion), then the extension files in .pi/extensions/delegation/ (types →
config → plan-store → prompts → worker → conductor → ui → index).
Before changing anything, run:
  1. node test/guards.test.mjs
  2. node test/tools.test.mjs
  3. pi -p --no-extensions -e .pi/extensions/delegation --thinking off "/delegation-test"
Then implement milestone M3 exactly per DESIGN.md §9.2, §9.3 and §9.4, using
the scope breakdown and verification criterion in HANDOFF.md (manual/pty TUI
pass: /plan overlay idle+running, report paging, live tail, steer, Esc-cancel,
complete, all UI cleared).
Practical notes: the only model is local Qwen 27B (default, --thinking off,
~30s per short mission) — keep test missions short and expect LLM steps to be
slow; prefer no-LLM checks where possible. Scratch repo for the TUI pass:
/tmp/m2-verify/repo (git repo, safe to dirty) or make a fresh one. Reference
plans in ~/.pi/plans/ (M2 verification + abort drill) show the exact
plan.json/report.md shapes; the abort-drill plan has a cancelled task with a
partial report. Do not start M4 until the M3 verification passes and is
committed as "plan m3: /plan overlay + tool-row rendering + notifications
pass". Report the demo (pty transcript highlights + plan.json) before stopping.
```
