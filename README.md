# PiDelegation

A pi extension for **conductor-driven, serial subagent delegation**, built for
**local LLM inference**: your main pi session plans incrementally and dispatches
narrow-context worker agents one at a time, each with a small mission, bounded
inputs, and a structured report. All plan state lives on disk
(`~/.pi/plans/<id>/`), so any crash or session loss resumes trivially.

- **Design:** [`DESIGN.md`](./DESIGN.md) — the full specification (concepts, state
  format, worker runner, conductor protocol, UI, git policy, experiment plan,
  milestones). Read this first.
- **Status:** design agreed; implementation starts at milestone M0 (see
  `DESIGN.md` §15).

## Layout

```
.pi/extensions/delegation/   # the extension (built during M0–M4)
```

## Requirements

- pi (`@earendil-works/pi-coding-agent`) — version pinned here once M1 verifies
  the JSON event-stream shape against the installed pi.
- A local OpenAI-compatible model server (developed against: unsloth server,
  Qwen 27B GGUF, 262k context) configured via `~/.pi/agent/models.json`.

## Setup (once implemented)

```bash
# from this repo, try the extension without installing:
pi -e .pi/extensions/delegation
# or auto-discover by running pi inside this repo (project trust required)
```
