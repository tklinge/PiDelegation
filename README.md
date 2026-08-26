# PiDelegation

A pi extension for **conductor-driven, serial subagent delegation**, built for
**local LLM inference**: your main pi session plans incrementally and dispatches
narrow-context worker agents one at a time, each with a small mission, bounded
inputs, and a structured report. All plan state lives on disk
(`~/.pi/plans/<id>/`), so any crash or session loss resumes trivially.

- **Design:** [`DESIGN.md`](./DESIGN.md) — the full specification (concepts, state
  format, worker runner, conductor protocol, UI, git policy, experiment plan,
  milestones). Read this first.
- **Status:** M0–M9 implemented and verified (2026-08-21 – 2026-08-25). M5 pilot complete; M6-pre delivered multi-model dispatch (model profiles), framed plan feedback, and power-failure resilience. **M6 (2026-08-22):** full 20-chapter profile-mixed editorial pass on ThinkPython complete (22/22 tasks, 0 failures — see HANDOFF.md). **M7 (2026-08-22):** examples restructure pass on ThinkPython complete (merged to ThinkPython `main` as bfc808c). **M8 (2026-08-23/24):** conductor KV stability (all five delegation tools always-active), worker thinking visible in the `/plan` live views, and the upgraded plan outlook (items can carry `profile` / `detail` / a pre-drafted `mission`) with overlay `p` (plan "Epic") and `g` (goal) views. **M9 (2026-08-25):** `/plan` pager rework — the `l` live view is now a less-like, word-wrapped, head-anchored pager over the running task's *full session transcript* with stick-to-tail (pinned to the tail while streaming; `↑`/`k` releases and holds position; `↓`/`end` re-sticks), and the `m` (mission) and `r` (report) pagers now word-wrap at the terminal width instead of clipping. Remaining scope: **pi-package packaging / sharing** (open). Specs live in `DESIGN.md`; the M6-pre research archive is [`RESEARCH.md`](./RESEARCH.md).
- **Handoff:** [`HANDOFF.md`](./HANDOFF.md) — current state, verified environment
  facts, operational gotchas, and the M2 scope/checklist. Read this before
  continuing work.
- **Tests:** `node test/guards.test.mjs` — worker guard/abort unit tests (no LLM);
  `node test/tools.test.mjs` — conductor plan-lifecycle tool tests (no LLM);
  `node test/transcript.test.mjs` — worker session transcript reader unit tests
  (session.jsonl → display lines, no LLM); `node test/overlay.test.mjs` — `/plan`
  overlay pager unit tests (mission/report wrapping, transcript-backed live view
  stick-to-tail, no LLM).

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

## Model profiles (M6-pre)

Workers can run on different models per task; the conductor picks. Define named
profiles in `~/.pi/agent/delegation.json` or `<repo>/.pi/delegation.json`
(repo entries override same-named global entries; repo `defaultProfile` wins if
set):

```jsonc
{
  "defaultProfile": "main",
  "profiles": {
    "main":  { "model": "Lemonade/Qwen3.8-27B-GGUF",         "thinking": "medium",
               "description": "Strong all-round quality at moderate speed. Default." },
    "deep":  { "model": "Lemonade/Qwen3.8-27B-GGUF",         "thinking": "xhigh",
               "description": "Slowest, deepest reasoning. Design/architecture." },
    "coder": { "model": "Lemonade/Qwen3-Coder-Next-GGUF",    "thinking": null,
               "description": "Fast coding model, no thinking. Well-scoped implementation." },
    "fast":  { "model": "Lemonade/Qwen3.6-35B-A3B-MTP-GGUF", "thinking": null,
               "description": "Very fast. Bulk mechanical work, scans, simple passes." }
  }
}
```

`dispatch_task` accepts optional `profile` / `model` / `thinking` params (the
default profile is `main`; `thinking: null` = no `--thinking` flag). Model
choice is validated against the model registry (thinking on a non-reasoning
model or an unsupported thinking level is rejected with an actionable error).

**Plan feedback (M6-pre):** the `/plan` overlay's `f` key and the
`/planfb <text>` command send framed `[Plan feedback]` messages to the
conductor, which must act on them before the next dispatch — review is
read-only, with no human editing of the plan.

**Plan outlook (M8):** outlook items are bare strings (back-compat) or objects
`{title, profile?, detail?, mission?}` — intended profile, 1–3 sentence
what/why, and an optional pre-drafted mission, which is *advisory*: the
conductor reuses/adapts it at dispatch. Compact renderings (outlook pane,
`plan_status`, tool results) show `[profile] title` (brackets only when a
profile is set). The `/plan` overlay's `p` key opens the full plan "Epic"
(goal, repo, every item's detail/mission, executed task log) and `g` the full
goal; `start_plan`/`set_outlook` results echo back the stored items (compact
line + field-presence suffix) so the conductor can self-correct.
