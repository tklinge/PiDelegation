# Security

PiDelegation spawns full pi agents as workers. Read
[README → Security and trust](./README.md#security-and-trust) first: it states
the model in one screen — no sandbox, no permission layer, a worker can do
anything the pi user can do in the target directory.

This page is about reporting and scope, not about repeating that.

## Threat model, in one paragraph

The controls this extension ships are **oversight and cost controls**: digests
instead of transcripts (so a human actually reads something), enforced
context/turn budgets and loop detection (so a stalled worker costs a bounded
amount), a human plan-review gate (so a human signs the plan before execution
starts), and on-disk plan state with crash recovery. None of them restrict what
a worker *can* do. If you need containment — a worker that must not be able to
reach the network, a path, or a credential — PiDelegation does not provide it;
run workers in a container or a VM instead. Worker output re-enters the
conductor's context as untrusted text, so treat a plan's reports and digests as
untrusted input, not as audit evidence.

## What is not a vulnerability

- A worker modifying, deleting, or committing to whatever repository you
  dispatched it into. That is the documented design, not a bypass.
- A plan executing after you approved it, doing what the approved plan of record
  said. The review gate binds the exact bytes you approved (`sha256`); editing
  that doc later re-arms the gate rather than inheriting the approval.
- Prompt injection in a worker's own context that changes what the worker did
  *inside its task*, if a human then reviewed and accepted the resulting digest
  and diff. Where injection matters is when it survives into the *next* mission
  through the digest — that is a real concern, and it is why digests are capped
  and human-visible rather than silently consumed.
- Cost overrun up to the configured budgets (budgets are heuristics about cost
  and attention, not accounting: `usage.totalTokens` is reported by the model
  server, and local servers underreport it — see DESIGN.md §12.2).

## Reporting

Report vulnerabilities privately: **GitHub security advisory** against
[`tklinge/PiDelegation`](https://github.com/tklinge/PiDelegation/security/advisories/new),
or `titus@titusklinge.com` if the advisory flow is unavailable. Please don't
open a public issue for anything exploitable.

Include: pi version (`pi --version`), extension version
(`node -p "require('./package.json').version"`), the exact reproduction
(including which model/profile you dispatched), and anything from the affected
plan directory under `~/.pi/plans/<plan-id>/` you are willing to share — plan
state is plain JSON and readable by design.

## Supported versions

Pre-1.0: only the latest release is supported; earlier `0.x` releases are
superseded rather than patched. Plan state written by an older version is read
defensively, but the on-disk format is not a stability commitment yet. Anything
published at 1.0 or later follows the version policy in `RELEASING.md`.

## Scope of this project

PiDelegation is a personal research tool for local-model inference, published
as-is under MIT. It has had no external security review, and the review gate in
particular is a human attention aid, not a security boundary.
