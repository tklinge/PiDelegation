# DESIGN — Option C: two-tier context budget + RpcTransport

Option C = (a) switch the worker transport from `--mode json` to pi's **RPC mode**
(`--mode rpc`, JSONL commands on stdin / events on stdout), (b) split the single
context-budget abort into a **soft warn tier** (96k: live `⚠` + one-shot steering
nudge) and a **hard ceiling** (128k: graceful abort that asks the worker to write
its final report), and (c) a **graceful-finish rule**: a task stopped at the
ceiling that still produced a valid final report is recorded `done` with
`overBudget: true` instead of `failed`.

All line numbers below were verified against the current tree
(`.pi/extensions/delegation/`, `test/`). Code snippets use tabs, matching the
codebase style.

---

## 1. RpcTransport (worker.ts)

### 1.1 Why RPC mode (verified against pi's `docs/rpc.md`)

- The current `JsonTransport` spawns `pi -p --mode json` with
  `stdio: ["ignore", "pipe", "pipe"]` (worker.ts:177-180) — **stdin is closed**,
  so no mid-task message can be injected and abort is only SIGTERM (worker.ts:204-219).
- RPC mode (rpc.md, "Starting RPC Mode"): commands are "JSON objects sent to
  stdin, one per line"; responses are JSON objects with `type: "response"`;
  events are streamed to stdout as JSON lines. Framing: "strict JSONL semantics
  with LF (`\n`) as the only record delimiter … Accept optional `\r\n` input by
  stripping a trailing `\r` … Node `readline` is not protocol-compliant" (splits
  on U+2028/2029). Our existing `buffer.split("\n")` loop is compliant; keep it.
- The exact protocol messages we use (quoted from rpc.md):
  - prompt: `{"id": "req-1", "type": "prompt", "message": "Hello, world!"}` —
    "Send a user prompt to the agent."
  - steer: `{"type": "steer", "message": "Stop and do this instead"}` —
    "Queue a steering message while the agent is running. It is delivered after
    the current assistant turn finishes executing its tool calls, before the
    next LLM call."
  - abort: `{"type": "abort"}` — "Abort the current agent operation."
  - settled: `{"type": "agent_settled"}` — "Emitted after the full session-level
    run settles. At this point Pi will not continue automatically through retry,
    compaction retry, or queued follow-up messages."
  - responses look like `{"type": "response", "command": "steer", "success": true}`.
- Termination: in `-p --mode json` the run ends when the process exits. In RPC
  mode the process stays alive waiting for more commands, so **`agent_settled`
  is the completion signal**; process exit remains the fallback (crash / kill).

### 1.2 `WorkerTransport` interface (worker.ts:56-59)

Extend with an optional steering method (existing fakes keep working — the
worker calls `transport.steer?.(msg)`, and every call site is wrapped so a
steering send can never throw into the event loop, same "UI must never kill the
run" convention as `emit`/`emitStats` at worker.ts:366-392):

```ts
export interface WorkerTransport {
	start(onEvent: (ev: WorkerEvent) => void, onExit: (info: { code: number | null; stderr: string }) => void): void;
	abort(): void;
	/**
	 * Optional: queue a mid-task steering message (rpc.md `steer`). Returns
	 * true when the message was written to a live worker; false when there is
	 * no channel or the worker is gone/settled. Must never throw.
	 */
	steer?(message: string): boolean;
	readonly running: boolean;
}
```

### 1.3 `RpcTransport` (replaces `JsonTransport` as the default)

New class `class RpcTransport implements WorkerTransport` in worker.ts.
`JsonTransport` is **deleted** — its line mapping is the only reusable part and
moves into a shared helper (§1.4). `runWorker`'s default-transport
construction (worker.ts:352-356) switches to `new RpcTransport({...})` with the
same opts shape (`JsonTransportOpts` renamed `WorkerTransportOpts` — same
fields). `RunWorkerOptions.transport` (worker.ts:319) is untouched: fakes are
still injected the same way.

`start(onEvent, onExit)`:
- Args: `["--mode", "rpc", "--no-extensions", "--session", o.sessionPath,
  "--name", o.name]` + optional `--model` / `--thinking` /
  `--append-system-prompt` (temp-file handling unchanged). **Drop `-p` and drop
  the mission CLI arg** — rpc.md's examples start RPC mode with no positional
  prompt; the mission is delivered as a command.
- `spawn(invocation.command, invocation.args, { cwd: o.cwd, shell: false,
  stdio: ["pipe", "pipe", "pipe"] })` — stdin is now a pipe.
- `this.pid = this.proc.pid ?? null` immediately (public field, exactly as
  today). `runWorker` reads `transport.pid` after `start()` returns
  (worker.ts:489-495) and fires `onSpawn({ pid, pidStartTime })` — **unchanged**,
  so the `Task.pid` / `Task.pidStartTime` bookkeeping (index.ts:334-341) and the
  startup recovery scan's orphan kill (`recoverStalePlans` →
  `killProcessLadder`, worker.ts:580-603) keep working: the RPC process is a
  real child whose pid lives on the task record.
- Immediately after spawn: `this.send({ type: "prompt", message:
  o.missionPrompt })` (pipe is buffered; write cannot block).
- `proc.stdin.on("error", () => {})` — swallow EPIPE/ECONNRESET when the worker
  dies before we close the pipe; never throw.
- stdout: keep the existing `buffer += data.toString(); split("\n")` loop
  (rpc.md-compliant), then `processLine(line)` where `processLine` = the shared
  mapper (§1.4) **plus** the settled handling:

```ts
case "agent_settled":
	// rpc.md: full run settled — no retry/compaction/follow-up will continue
	// automatically. This is the completion signal in RPC mode.
	this.settle();
	break;
```

- `settle()` (idempotent): `this.running = false; this.proc?.stdin?.end()`
  (end the channel so pi can exit), `onExit({ code: 0, stderr:
  this.stderr.slice(-4000) })`, then a **reap backstop**: SIGTERM after 5s,
  SIGKILL after 10s (both `unref()`-ed, guarded by liveness) in case pi lingers.
  Clean up the temp system-prompt file here and in `finish()`.
- `proc.on("close", (code) => finish(code))` stays as the **fallback** (crash
  before any `agent_settled`, or the kill timers). `finish`/`settle` share one
  `exited` guard (as today's `finish`, worker.ts:140-147) so a late close after
  settle is a no-op.
- stderr accumulation, spawn-error path (`finish(null)`), temp-file cleanup:
  unchanged from today.

`send(obj: unknown): boolean`:

```ts
private send(obj: unknown): boolean {
	const stdin = this.proc?.stdin;
	if (!stdin) return false;
	try {
		stdin.write(JSON.stringify(obj) + "\n");
		return true;
	} catch {
		return false; // EPIPE etc. — worker gone; callers fall back to kill
	}
}
```

`steer(message: string): boolean`:

```ts
steer(message: string): boolean {
	if (!this.running || this.settled) return false;
	return this.send({ type: "steer", message });
}
```

(Contract: "true" = bytes written to a live child's stdin, i.e. best-effort
accepted; a `{"type":"response","command":"steer","success":false}` line is
ignored by the mapper like all `response` lines — log to the stderr tail at
most, never throw.)

`abort(): void` — **graceful RPC abort with a hard fallback ladder**:

```ts
abort(): void {
	const proc = this.proc;
	if (!proc || (this.killTimer && !this.running)) return;
	if (this.running) {
		// 1) graceful: rpc.md "abort" — let the worker finish its final
		//    output and emit agent_settled (settle() resolves the run)
		this.send({ type: "abort" });
	}
	// 2) fallback: SIGTERM at +10s, SIGKILL at +15s (only if still alive)
	this.killTimer = setTimeout(() => { try { if (this.running) proc.kill("SIGTERM"); } catch {} }, 10_000);
	this.killTimer.unref?.();
	const killTimer2 = setTimeout(() => { try { proc.kill("SIGKILL"); } catch {} }, 15_000);
	killTimer2.unref?.();
}
```

User Esc goes through the same `transport.abort()` (worker.ts:405-414) — in RPC
mode it is therefore graceful too (the worker is asked to stop; the 10s/15s
ladder is the hard backstop). The startup-scan orphan ladder
(`killProcessLadder`, 5s SIGTERM→SIGKILL) is untouched and independent.

### 1.4 Shared line mapper

Extract the body of today's `processLine` (worker.ts:136-173: `session`,
`message_update`, `message_end`→`parseMessageEnd`, `tool_execution_start`,
`tool_execution_end`) into:

```ts
/** Map one worker JSONL line (rpc.md event stream) to WorkerEvents; unknown
 *  types (incl. `response`, `agent_start`, `agent_end`, `turn_*`, …) ignored. */
export function mapEventLine(line: string, onEvent: (ev: WorkerEvent) => void): void
```

`RpcTransport` calls it for every line and adds the `agent_settled` case.
Exported so tests can unit-test the RPC-specific lines (see §6).

`sessionId` note: rpc.md's event table has no `session` event (that was a
`-p --mode json` artifact). `mapEventLine` keeps the `session` case
defensively; `WorkerResult.sessionId` may be `undefined` under RPC — harmless,
nothing in index.ts consumes it (task identity uses `sessionPath`, which is
known on disk).

---

## 2. Config: `contextWarnTokens` (types.ts, config.ts)

**Decision: keep the name `contextBudgetTokens`; do NOT rename.** Its semantics
become "hard safety ceiling" (default raised 96_000 → 128_000), documented in
the field comment, config sample, and tool description. Renaming
(e.g. `contextCeilingTokens`) would churn: `DelegationConfig` +
`DEFAULT_CONFIG` (types.ts:108, 134), `KNOWN_KEYS` (config.ts:28), every
`delegation.json` written by users/repos (the key would silently stop
working), the `dispatch_task` schema param (index.ts:711) and its
override plumbing (index.ts:285/297, 817), the tool description, both test
CFG fixtures (guards.test.mjs `CFG`, tools.test.mjs `baseCfg`), and ~8
DESIGN.md references — for zero behavioral gain. The new key is purely
additive.

**types.ts**

```ts
export interface DelegationConfig {
	/** Context watchdog SOFT threshold (usage.totalTokens): one-shot live ⚠ + steering nudge to wrap up. */
	contextWarnTokens: number;
	/** Context watchdog HARD ceiling (usage.totalTokens): graceful abort asking for the final report. */
	contextBudgetTokens: number;
	...
}

export const DEFAULT_CONFIG: DelegationConfig = {
	contextWarnTokens: 96_000,
	contextBudgetTokens: 128_000,
	...
};
```

**config.ts**
- `KNOWN_KEYS` (config.ts:28): insert `"contextWarnTokens"` before
  `"contextBudgetTokens"` (coercion path `coerceNumber` already handles all
  plain-number keys — no other change in the load loop).
- Sanity ordering, mirroring the existing loop-threshold fix
  (config.ts:134-135). Behavior on violation: the *soft* tier is clamped
  down, never the ceiling:

```ts
// sanity: warn/abort thresholds must be ordered (warn fires below the hard ceiling)
if (cfg.contextWarnTokens >= cfg.contextBudgetTokens)
	cfg.contextWarnTokens = Math.max(1, cfg.contextBudgetTokens - 32_000);
```

- `dispatch_task` tool schema: keep only the existing
  `contextBudgetTokens` override param; update its description to "Per-task
  context HARD-ceiling override (graceful-abort threshold; the warn nudge
  stays at the config's contextWarnTokens)". No new `contextWarnTokens` tool
  param (config-only knob; keeps the KV-stable tool schema minimal — M8 rule).

Back-compat: an existing config file with only `contextBudgetTokens: 96000`
now means "hard ceiling 96k, warn clamped to 64k" — stricter warn, same
abort point as before. Acceptable; document in DESIGN.md §11.

---

## 3. Watchdog + nudge (worker.ts `handleEvent`)

Replace the single comparison at worker.ts:427 with two tiers, both inside
the existing `if (ev.usage && ev.usage.totalTokens > 0)` block, **before** the
`switch`. New locals in `runWorker`: `let ctxWarned = false;`

```ts
		// context watchdog — soft tier: one-shot warn + steering nudge
		if (!ctxWarned && !guardReason && ev.usage.totalTokens > cfg.contextWarnTokens) {
			ctxWarned = true;
			emit(`⚠ context ${ev.usage.totalTokens}k-class over warn budget ${cfg.contextWarnTokens} — nudging worker to wrap up`);
			safeSteer(NUDGE_MESSAGE);
		}
		// context watchdog — hard ceiling: graceful abort (final report first)
		if (!guardReason && ev.usage.totalTokens > cfg.contextBudgetTokens) {
			abortForBudget(ev.usage.totalTokens);
		}
```

`safeSteer` (never throws into the event loop; mirrors `emit`):

```ts
	const safeSteer = (message: string): boolean => {
		try {
			return transport.steer?.(message) ?? false;
		} catch {
			return false; // UI/transport must never kill the run
		}
	};
```

`abortForBudget` (new; distinct from `abortFor` because it wants to steer
first). It reuses the `guardReason` latch, so the soft tier can never fire
after it and vice versa:

```ts
	const abortForBudget = (peak: number) => {
		if (guardReason) return;
		guardReason = "context_budget_exceeded";
		emit(`✗ context budget ${cfg.contextBudgetTokens} exceeded (peak ${peak}) — graceful stop: final report requested`);
		const steered = safeSteer(BUDGET_STOP_MESSAGE);
		if (!steered) emit(`⚠ steering unavailable — hard abort fallback`);
		transport.abort(); // RpcTransport: RPC abort + 10s SIGTERM / 15s SIGKILL
	};
```

If steering is not possible (worker settling too soon, `steer` returns false,
or a fake without `steer`), the path degrades to a hard abort: `abort()` still
carries the kill ladder, so nothing hangs. `result.failureReason` stays
`"context_budget_exceeded"` — reclassification to `done`+`overBudget` happens
in index.ts (§5), and only there.

**Exact message texts** (module-level constants in worker.ts, near the
transport):

```ts
/** One-shot nudge at the soft (warn) threshold. */
export const NUDGE_MESSAGE =
	"Your context usage has exceeded the suggested budget of ~96k tokens; past this point cost, caching and performance degrade. " +
	"Please wrap up now: finish what you are mid-way through and write your final report in the mandated format (status, what is done, what remains), and do not start any new large file reads. " +
	"If the work genuinely cannot be finished this way, say so explicitly in your report.";

/** Final instruction at the hard ceiling, sent just before the graceful abort. */
export const BUDGET_STOP_MESSAGE =
	"Stop working now. Write your final report immediately in the mandated report format: status, what is done, what remains. Do not start any new reads, edits, or tool calls.";
```

(Note: the `~96k` wording is the default; the message is intentionally
static — the exact warn value is already in the live `⚠` line.)

All other guards (loop detector, turn cap, user Esc via `onSignal`) are
unchanged.

---

## 4. Worker prompt (prompts.ts)

Add one paragraph to `workerProtocol` (prompts.ts:18-31) — inserted after the
`- Keep your context lean: read only the files the mission needs.` bullet, so
the 96k target is visible before the report block. Render the configured value,
don't hardcode:

```ts
- Context budget: aim to finish under ~${Math.round(cfg.contextWarnTokens / 1000)}k tokens of context. Past that point cost and prompt caching degrade and the worker slows down; the executor will nudge you once when you cross it. You may exceed it when genuinely beneficial, but once you are over, do not start new large file reads — wrap up cleanly: finish what you are mid-way through and write your final report rather than starting anything new.
```

`buildMissionPrompt` (mission body) is unchanged — the budget is protocol
context, not mission text.

---

## 5. Graceful-finish rule (index.ts, types.ts, plan-store.ts, ui.ts)

### 5.1 `executeTask` (index.ts:294-414)

At the status decision (index.ts:347-349), insert the reclassification:

```ts
	const extracted = extractReport(result.finalText, cfg);
	// Graceful-finish rule (Option C): a stop at the HARD context ceiling is
	// still a success when the worker delivered a valid final report.
	// "Valid" := result.finalText is non-empty after trimming — equivalently,
	// extracted.report is NOT the "(no final text)" fallback (extractReport
	// never returns empty; worker.ts:530-532).
	const overBudgetStop = result.failureReason === "context_budget_exceeded";
	const gracefulFinish = overBudgetStop && result.finalText.trim() !== "";
	const failed = result.failureReason !== null && !gracefulFinish;
	const status = !failed ? "done" : result.failureReason === "aborted" ? "cancelled" : "failed";
```

Report assembly (the `if (failed)` block at index.ts:357-375 becomes an
if/else-if):

```ts
	if (failed) {
		// unchanged: `<!-- failure: ... -->` + git state + stderr
	} else if (gracefulFinish) {
		reportText += `\n\n<!-- over-budget: peak ${result.peakContextTokens} tokens > ceiling ${cfg.contextBudgetTokens} tokens -->`;
	}
```

The `updateTask` patch (index.ts:378-403) gains one field:

```ts
			// Option C: hard-ceiling stop that still produced a valid report
			overBudget: gracefulFinish || undefined,
```

and, for the graceful case, `failureReason: gracefulFinish ? null : result.failureReason`
(the `Task.failureReason` doc — "Null when status is done or running" — stays
true; `overBudget` carries the distinction).

`failureReason: "context_budget_exceeded"` interaction, spelled out:
- valid report → `status: "done"`, `failureReason: null`, `overBudget: true`,
  over-budget marker in report;
- empty/absent report → unchanged: `status: "failed"`,
  `failureReason: "context_budget_exceeded"`, `<!-- failure: ... -->` marker,
  no `overBudget`;
- `"aborted"` (user Esc) → still `"cancelled"`; `"error"`/`max_turns`/
  `loop_detected` → still `"failed"`. Untouched.

**Conductor-facing surfaces**

- `formatDispatchResult` (index.ts:422-440): first line becomes
  `✓ t2 "…" — done (over budget)` when `t.overBudget`; and a new line replaces
  the `if (t.status !== "done")` exclusive — when `t.overBudget`, push:
  `Over budget: peak ${t.peakContextTokens} exceeded the ceiling — the report may be incomplete: accept it, or resume via resumeTaskId="${t.id}".`
  The existing failure-decision line stays for non-done statuses only.
- `DispatchResultDetails` (index.ts:895-916 / ui.ts:149-170): add
  `overBudget?: boolean`; dispatch's `details` construction (index.ts:~980)
  adds `overBudget: doneTask.overBudget`.
- Resume: `IS_RESUMABLE_TASK` (types.ts:151-152) becomes
  `t.status === "failed" || t.status === "interrupted" || t.status === "cancelled" || (t.status === "done" && !!t.overBudget)`
  so the conductor can resume an over-budget done task (it reuses the task's
  session, per §5.3 machinery — unchanged). Update the two user-facing
  messages that enumerate resumable statuses (dispatch_task resume guard
  index.ts:~745, and the /delegation-test "no resumable task" line
  index.ts:~1240) to mention "done (over budget)".
- `plan_status` task lines (index.ts:1021): append
  `${t.overBudget ? " · ⚠ over-budget" : ""}` after the ctx field.
- `emitTaskOutcome` (/delegation-test, index.ts:~1310): add
  `if (doneTask.overBudget) lines.push("   ⚠ over budget: finished with valid report above the hard ceiling")`.

**plan-store.ts** — `updateTask` is a plain `Partial<Task>` merge
(plan-store.ts:193-199): no change needed. `buildFinalReport` per-task meta
(plan-store.ts:~400-412): insert `t.overBudget ? "⚠ over-budget" : null,`
next to the `ctx peak` entry.

**ui.ts**

- `DispatchResultDetails`: add `overBudget?: boolean`.
- `DispatchLiveDetails` (ui.ts:143-152): add `warnTokens?: number`.
- Live row (ui.ts `dispatchRenderResult` isPartial branch, ui.ts:~175-190):
  the ctx line denominator becomes the **warn target**, and it turns
  warning-colored at/over warn:

```ts
		const peak = live.peakContextTokens ?? 0;
		const denom = live.warnTokens ?? live.budgetTokens ?? 0;
		const over = denom > 0 && peak > denom;
		lines.push(paint(theme, over ? "warning" : "dim", `  ctx ${formatTokensK(peak)}/${formatTokensK(denom)} · turn ${live.turns ?? 0}`));
```

  (index.ts live `details` at index.ts:~855 adds `warnTokens: cfg.contextWarnTokens`;
  `budgetTokens` stays for back-compat of the fixture contract.)
- Result row: after the digest block, `if (options.expanded && d.overBudget)` →
  `text += "\n" + paint(theme, "warning", "  ⚠ over budget: peak " + formatTokensK(d.peakContextTokens ?? 0) + " > ceiling — accept the report or resume");`
  (and in the collapsed stats line append ` · ⚠over` when `d.overBudget`).
  Icon/color stay `✓`/`success` — it is a done task.
- `/plan` overlay tasks pane (`renderMain`, ui.ts:~770-800): add
  `t.overBudget ? "⚠over-budget" : null` to the meta fields array (kept in
  the drop order AFTER hints, before ctx — it is telemetry-level).
- `planSummaryText` (non-TUI /plan, ui.ts:~186): add
  `t.overBudget ? "⚠ over-budget" : null` to the `extra` array.
- Widget (`widgetLines`): unchanged — it is plain text (no colors); the peak
  ctx is already shown, and the live tool row now carries the warn coloring.

---

## 6. Test matrix

### 6.1 `test/guards.test.mjs`

**Fixture changes**
- `CFG`: add `contextWarnTokens: 96000`; change `contextBudgetTokens` to
  `128000`.
- `FakeTransport` gains steering + settle recording (the "RpcTransport fake"):

```js
// FakeTransport (extended): records steer/abort, exposes settled signaling.
steered = [];
abortSent = false;
steer(m) { this.steered.push(m); return this.running; } // false once settled/finished
abort() { this.aborted = true; this.abortSent = true; if (this.running) this.finish(null); }
// settled signaling in fakes = finish(0) (the agent_settled path)
```

Existing cases 1, 2, 4-11 are unaffected (they never call `steer`; the worker
uses `transport.steer?.(...)` so fakes without it work). Case 3's event must
move above the new ceiling: `usage(100001)` → `usage(128001)`.

**New/changed cases**

1. `context-watchdog-soft-no-abort` (warn does not abort): script
   `[text_delta usage(97000), turn usage(97500) finalText "### Digest\n- ok"]`
   → `failureReason === null && !t.aborted && t.steered.length === 1`.
2. `context-watchdog-nudge-once`: script with usage 97000 → 100000 → 105000
   (three usage-carrying events) then clean turn → `t.steered.length === 1`,
   `t.steered[0]` contains "wrap up now", and the `onUpdate` lines include one
   line starting `⚠ context` and one line containing "nudging worker".
3. `context-watchdog-graceful-abort-at-ceiling`: subclass whose `abort()`
   emulates the RPC graceful stop — push a final turn then settle:

   ```js
   class GracefulFake extends FakeTransport {
     constructor(script, finalReport) { super(script); this.finalReport = finalReport; }
     abort() { super.abort(); this.abortSent = true;
       this.push({ type: "turn", turns: 1, finalText: this.finalReport }); this.finish(0); }
   }
   ```

   Script: `turn usage(97000)` (warn), `text_delta usage(130000)` (ceiling),
   finalReport `"### Digest\n- stopped cleanly"`. Expect:
   `failureReason === "context_budget_exceeded"`, `t.abortSent`,
   `t.steered.length === 2` (nudge + stop),
   `t.steered[1]` contains "Stop working now",
   `r.finalText === "### Digest\n- stopped cleanly"` (final output after the
   abort is still captured), `r.peakContextTokens === 130000`, `r.exitCode === 0`.
4. `context-watchdog-steer-unavailable-hard-fallback`: fake whose `steer()`
   returns `false` (or is deleted), ceiling script, plain `abort()` →
   `finish(null)`. Expect: `failureReason === "context_budget_exceeded"`,
   `t.aborted`, `r.finalText === ""` — reason classification unchanged; the
   "⚠ steering unavailable — hard abort fallback" line appears in `onUpdate`.
5. `context-watchdog-no-report-unchanged`: ceiling script, abort, no assistant
   text at all → `failureReason === "context_budget_exceeded"`,
   `finalText === ""` (this is the failed path; graceful finish is index-level).
6. `user-abort` (existing case 5): unchanged — still `"aborted"`, and assert
   `t.steered.length === 0` (user Esc never nudges).
7. **RpcTransport protocol fakes** (unit, no spawn) — import the new
   `mapEventLine` + `NUDGE_MESSAGE`/`BUDGET_STOP_MESSAGE`:
   - `mapEventLine('{"type":"agent_settled"}', onEvent)` → must be consumed by
     the transport's own case, i.e. `mapEventLine` returns/leaves it unhandled
     without emitting — assert `onEvent` NOT called and no throw.
   - `response` line (`{"type":"response","command":"steer","success":true}`)
     → ignored (no event, no throw).
   - `message_end` with `\r`-stripped CRLF input still parses (pass
     `'{"type":"message_end","message":{...}}\r'`).
   - message constants: `NUDGE_MESSAGE` contains "96k" and "explicitly";
     `BUDGET_STOP_MESSAGE` starts with "Stop working now".
   (A true spawn-based RpcTransport test needs a live `pi`; defer to the M4-style
   scripted verification drill, same as the current M2/M3 note in
   tools.test.mjs header.)

### 6.2 `test/tools.test.mjs`

**Live-row / result-row renderer cases** (the §9.3 block, ~line 350):
- update the existing `render-row-live` fixture to include
  `warnTokens: 96000` alongside `budgetTokens: 96000` — output
  `ctx 41k/96k` must stay byte-identical (denominator = warnTokens ?? budgetTokens).
- new `render-row-live-warn`: `peakContextTokens: 97000, warnTokens: 96000`
  → text contains `ctx 97k/96k`; assert warning color via a
  color-recording theme (wrap the existing `fakeTheme.fg` to capture
  `(color, text)` pairs; the ctx line must be painted `"warning"`, while the
  41k case is painted `"dim"`).
- new `render-row-result-overbudget`: details
  `{ status: "done", overBudget: true, peakContextTokens: 130000, ... }`
  expanded → contains `⚠ over budget` and `130k`; icon line still `✓`.

**Graceful-finish through `dispatch_task`** (extend the runWorker-swap block
used by the resume section, ~line 462): stub
`workerMod.runWorker` to return
`{ exitCode: 0, finalText: "### Digest\n- over but done\n## …", turns: 40,
usage: {...}, peakContextTokens: 130000, failureReason:
"context_budget_exceeded", stderrTail: "" }`, dispatch a fresh task, then
check on the persisted plan + tool result:
- task `status === "done"`, `overBudget === true`, `failureReason === null`,
  `peakContextTokens === 130000`;
- report file on disk contains
  `<!-- over-budget: peak 130000 tokens > ceiling 128000 tokens -->` and does
  NOT contain `<!-- failure:`;
- the `execute` return value has `details.overBudget === true` and content
  text containing `(over budget)` and `resume via resumeTaskId`;
- `workerMod.runWorker` stub returning the same result with
  `finalText: ""` → task `status === "failed"`,
  `failureReason === "context_budget_exceeded"`, `overBudget` absent (failed
  path unchanged);
- resuming the over-budget done task: `dispatch_task.execute(...,
  { resumeTaskId: <that task> })` does not throw (IS_RESUMABLE_TASK extended);
  resuming a plain done task still throws "only … can be resumed".

**Ceiling dispatch override** (same runWorker-swap harness): dispatch with
`{ contextBudgetTokens: 50000 }` → the captured `opts.config`
(`executeTask` builds it from loadConfig + overrides, index.ts:296-298) has
`contextBudgetTokens === 50000`, AND — exercising the config sanity clamp —
`contextWarnTokens === 18000` (96000 default >= 50000 → 50000 − 32000).

**Config sanity unit** (tools.test loads config.ts via index's deps, or import
`config.ts` through jiti directly): write a repo-layer
`<scratchRepo>/.pi/delegation.json` with `{"contextWarnTokens": 200000,
"contextBudgetTokens": 150000}` → `loadConfig(scratchRepo)` yields
`contextWarnTokens === 118000` (150000 − 32000), `contextBudgetTokens === 150000`; a file with
only `{"contextBudgetTokens": 96000}` → warn clamped to `64000`. Restore
(delete the file) after the case.

---

## 7. Docs

**DESIGN.md** (all references verified):
- §1 overview, lines 13-14: "a watchdog enforces a per-task context budget
  (default 96k, target ceiling 128k)" → "a two-tier context watchdog: a
  **warn nudge at 96k** (live ⚠ + one-shot steering message asking the worker
  to wrap up) and a **hard safety ceiling at 128k** (graceful abort; a task
  that still produced a valid final report is recorded `done` + `overBudget`)".
- Line 32 / §13 v1.1 (lines 576-578): "Mid-task steering of workers (v1.1, via
  RPC transport)" → mark delivered by Option C; the v1.1 RPC bullet becomes
  "RpcTransport (`--mode rpc`) — delivered: one-shot budget nudge + graceful
  abort; open: interactive mid-task steering from the overlay/user".
- §7.1 (lines 260-278): invocation block →
  `pi --mode rpc --session … --name … [--model …] [--thinking …]
  --append-system-prompt …` (no `-p`, no positional prompt — mission sent as
  `{"type":"prompt","message":…}` on stdin); replace the "Transport is behind
  an interface … v1.1 can swap" paragraph with the delivered design:
  RPC mode, stdin pipe, `steer`/`abort` commands, `agent_settled` as the
  completion signal (process exit as fallback), 10s SIGTERM / 15s SIGKILL
  abort ladder, `pid` exposure unchanged.
- §7.2 (lines 288-300): the "Context watchdog" bullet becomes the two-tier
  table rows (warn → nudge, ceiling → graceful abort); the loop-detector
  "(Mid-task injection is a v1.1 RPC feature.)" note → "mid-task injection is
  available via the RPC transport (used by the context nudge)"; the abort
  bullet → "RPC `abort` (graceful) → 10s SIGTERM → 15s SIGKILL" for Esc
  too.
- §9.3 (lines 449-453): live row `ctx NNk/96k · turn n` — denominator is now
  the **warn target** and the line is warning-colored at/over it; result row
  gains the `⚠ over budget` indicator; task lists gain `⚠ over-budget` on
  done-over-budget tasks.
- §11 (lines 483-487): config sample gains
  `"contextWarnTokens": 96000,  // watchdog WARN threshold: live ⚠ + one-shot steering nudge`
  and `"contextBudgetTokens": 128000,  // watchdog HARD ceiling: graceful abort (done+overBudget when a valid report exists)`;
  add the sanity rule (warn ≥ budget → warn := budget − 32000) and the
  back-compat note (§2 above).
- §12 (lines 540, 547-548): metrics line stays "must stay < 128k; target
  < 96k" (now mechanically: 128k = enforced ceiling, 96k = enforced nudge);
  success bar wording → "peak contexts under the 96k suggested target on
  ≥80% of tasks (nudge fires above it), none above the 128k ceiling".
- §15 / plan.json example (line 206): add `"overBudget": true` (optional) to
  the task-field comment list.

**HANDOFF.md** — historical log; do NOT rewrite history, add ONE staleness
note near the top and inline at the two load-bearing claims: line 925
("the 96k `contextBudgetTokens` abort threshold effectively never fires")
→ "*(stale post-Option-C: 96k is now the soft warn/nudge threshold; the abort
ceiling is 128k)*"; the success-bar lines 204/217 stay as recorded results.
**README.md** — no 96k/budget references found (grep-verified); no change.

---

## 8. Change summary (file → diff)

| File | Change |
|---|---|
| worker.ts | Delete `JsonTransport`; add shared `mapEventLine`, `RpcTransport` (`prompt` on start, `steer()`, graceful `abort()` 10s/15s, `agent_settled`→settle + reap, pid as before), `NUDGE_MESSAGE`/`BUDGET_STOP_MESSAGE`, two-tier watchdog in `handleEvent`, `WorkerTransport.steer?` |
| types.ts | `DelegationConfig.contextWarnTokens`, `DEFAULT_CONFIG` (96k warn / 128k ceiling), `Task.overBudget?`, extended `IS_RESUMABLE_TASK` |
| config.ts | `KNOWN_KEYS` + sanity clamp |
| prompts.ts | workerProtocol budget paragraph |
| index.ts | graceful-finish in `executeTask`, over-budget report marker, `updateTask` patch, `formatDispatchResult`, `DispatchResultDetails.overBudget`, live `details.warnTokens`, `plan_status`/`emitTaskOutcome` lines, resume messages, tool description |
| plan-store.ts | `buildFinalReport` meta: `⚠ over-budget` |
| ui.ts | `DispatchResultDetails.overBudget`, `DispatchLiveDetails.warnTokens` + warn coloring, result-row indicator, overlay/planSummaryText task-line markers |
| test/guards.test.mjs | §6.1 |
| test/tools.test.mjs | §6.2 |
| DESIGN.md / HANDOFF.md | §7 |
