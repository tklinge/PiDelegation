# PiDelegation

A pi extension for **conductor-driven, serial subagent delegation**, built for
**local LLM inference**: your main pi session plans incrementally and dispatches
narrow-context worker agents one at a time, each with a small mission, bounded
inputs, and a structured report. All plan state lives on disk
(`~/.pi/plans/<id>/`), so any crash or session loss resumes trivially.

- **Design:** [`DESIGN.md`](./DESIGN.md) — the full specification (concepts, state
  format, worker runner, conductor protocol, UI, git policy, experiment plan,
  milestones). Read this first.
- **Status:** M0 (scaffold + plan store + recovery scan), M1 (worker runner:
  spawn, stream parse, guards, report extract, resume), M2 (conductor tools
  start_plan / dispatch_task / set_outlook / complete_plan / plan_status, protocol
  injection, widget) and M3 (`/plan` overlay, rich `dispatch_task` tool-row
  rendering, notifications) implemented and verified; 2026-08-20 polish pass
  done (resume session continuity fix, usage-independent turn counting,
  consistency/hardening). Milestones M4 (handoffs & review) and M5 (pilot)
  remain (see `DESIGN.md` §15).
- **Handoff:** [`HANDOFF.md`](./HANDOFF.md) — current state, verified environment
  facts, operational gotchas, and the M2 scope/checklist. Read this before
  continuing work.
- **Tests:** `node test/guards.test.mjs` — worker guard/abort unit tests (no LLM);
  `node test/tools.test.mjs` — conductor plan-lifecycle tool tests (no LLM).

## Layout

```
.pi/extensions/delegation/   # the extension (built during M0–M4)
```

## Requirements

- pi (`@earendil-works/pi-coding-agent`) — **pinned: 0.84.2**.
  Verified on that version (2026-08-19): `pi -p --mode json --session <absolute-path>`
  creates the session file (auto-creating parent dirs) on first run and resumes it
  (stable session id, entries appended) on later runs; JSON event stream emits
  `session` / `agent_start` / `turn_*` / `message_start|update|end` / `agent_end`
  with `message_update` carrying delta-only `assistantMessageEvent` + cumulative
  top-level `usage`, and `tool_execution_start|end` for tool activity.
  Worker stream parsing in `worker.ts` is defensive (unknown events ignored), but
  re-verify on upgrade before bumping this pin.
- A local OpenAI-compatible model server (developed against: unsloth server,
  Qwen 27B GGUF, 262k context) configured via `~/.pi/agent/models.json`.

## Setup (once implemented)

```bash
# from this repo, try the extension without installing:
pi -e .pi/extensions/delegation
# or auto-discover by running pi inside this repo (project trust required)
```
