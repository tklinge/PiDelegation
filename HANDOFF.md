# PiDelegation — Handoff / Current State

> Read order for a fresh session: **DESIGN.md** (the spec — it is the contract) →
> **this file** (state, operational notes, next milestone) → the code in
> `.pi/extensions/delegation/` (small; read top to bottom: types → config →
> plan-store → prompts → worker → index).

## State (as of commit `4beb7e3` + M2)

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
  full plan lifecycle + protocol injection, 20 checks).
- **M3 is next** (UI: /plan overlay, rich tool-row rendering). M4 (handoffs/
  review drill), M5 (pilot) remain.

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
2. **TUI automation quirks** (if scripting with a pty, e.g. python `pty` module):
   slash-command **autocomplete eats the first Enter** — type the command, wait
   ~2s, send `\r` **twice** (paced) to submit. Quit = Ctrl+C twice (`\x03\x03`).
   Set the pty winsize (e.g. 160×40). Ready-state marker in output: the model
   line (`…Qwen… thinking off`).
3. **Esc during a *command* is a no-op by design** — command handlers have no
   agent-turn signal. Esc-abort of workers is the **M2 `dispatch_task` surface**:
   the tool's `execute(toolCallId, params, signal, onUpdate, ctx)` signal param →
   `runWorker({ signal })` → SIGTERM(5s)→SIGKILL → status `cancelled`. The signal
   path itself is unit-tested (`test/guards.test.mjs` case 5).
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
9. **Demo artifacts** from M1 + M2 verification live in `~/.pi/plans/`
   (M1: `20260819-*` plans — one done, one kill→interrupted→resumed, one
   max_turns-failed; M2: `20260819-160215-m2-verification-three` — complete
   3-task plan with forced max_turns failure + retry) — useful as format
   reference; feel free to delete.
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

**Suggested first actions for a fresh session:**
1. Read DESIGN.md, this file, then the six extension files (~1,400 lines total).
2. `node test/guards.test.mjs` (sanity, no LLM).
3. One short live smoke: `pi -p --no-extensions -e .pi/extensions/delegation
   --thinking off "/delegation-test list the .md files in this repo and report"`.
4. Build M2 in the order: store generalizations → tools → conductor protocol →
   widget → verification.
