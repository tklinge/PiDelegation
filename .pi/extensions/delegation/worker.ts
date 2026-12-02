/**
 * PiDelegation — worker runner (DESIGN.md §7).
 *
 * Spawns one `pi --mode rpc --session <file>` per task (cwd = plan repo),
 * parses the JSONL event stream defensively, enforces the single-budget
 * context watchdog (one-shot 75% wrap-up nudge / hard-ceiling graceful
 * abort), the turn cap and loop detector, and extracts the mandated report.
 *
 * The transport is behind an interface (RpcTransport today, speaking pi's
 * JSONL RPC protocol — `rpc.md` below means pi's own bundled
 * `docs/rpc.md`); tests inject
 * fakes via RunWorkerOptions.transport.
 */

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DelegationConfig, FailureReason, SteerNote, TaskLanded, Usage } from "./types.ts";
import { DEFAULT_CONFIG, EMPTY_USAGE } from "./types.ts";
import { capToBytes } from "./prompts.ts";

// ---------------------------------------------------------------- invocation

/**
 * True when `script` is recognizably pi's own entry point (a path inside the
 * @earendil-works/pi-coding-agent package). Deliberately narrow: a false
 * negative only costs the PATH lookup, a false positive spawns a foreign script
 * as if it were pi.
 */
function isPiEntryScript(script: string): boolean {
	return /(^|[/\\])@earendil-works[/\\]pi-coding-agent([/\\]|$)/.test(script);
}

/**
 * Decide what the worker child process actually runs.
 *
 * Same technique as the bundled subagent example (run pi's own entry script with
 * the current interpreter, so global npm installs, bun, etc. all work) — but the
 * `process.argv[1]` fast path is gated on that script actually being a pi entry:
 * argv[1] is only pi's CLI when this module is loaded *by* pi. Under a test
 * harness or an SDK embedder it is some unrelated script, and spawning it as the
 * worker re-runs that script instead of pi — `test/tools.test.mjs` fork-bombed
 * itself exactly that way (worker → test suite → worker → …). Anything not
 * identifiable as pi falls back to `pi` on PATH — except under a host that is neither
 * node nor bun, where the current interpreter is re-run with the same args (they are pi's
 * args, so nothing foreign is spliced in).
 */
export function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && isPiEntryScript(currentScript) && fs.existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}
	const execName = path.basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(execName)) {
		return { command: process.execPath, args };
	}
	return { command: "pi", args };
}

// ---------------------------------------------------------------- transport

/** Parsed worker-stream signals (transport-agnostic). */
export interface WorkerEvent {
	type: "text_delta" | "thinking_delta" | "tool_start" | "tool_end" | "turn" | "session";
	text?: string; // delta text / tool summary line
	finalText?: string; // authoritative text of a finished assistant message
	toolName?: string;
	toolArgs?: unknown;
	toolIsError?: boolean;
	turns?: number;
	/** Latest cumulative provider usage (totalTokens = current context size). */
	usage?: Usage & { totalTokens: number };
	sessionId?: string;
}

/**
 * Transport interface (DESIGN.md §7.1). RpcTransport delivers the mission as a
 * `prompt` command and supports mid-task steering + graceful abort.
 */
export interface WorkerTransport {
	start(onEvent: (ev: WorkerEvent) => void, onExit: (info: { code: number | null; stderr: string }) => void): void;
	abort(opts?: { graceMs?: number; sendAbortCommand?: boolean }): void;
	/**
	 * Optional: queue a mid-task steering message (rpc.md `steer`). Returns
	 * true when the message was written to a live worker; false when there is
	 * no channel or the worker is gone/settled. Must never throw.
	 */
	steer?(message: string): boolean;
	readonly running: boolean;
}

/** One-shot nudge at 75% of the effective context budget; carries both numbers + percent. */
export function nudgeMessage(usage: number, budget: number): string {
	const pct = Math.round((usage / budget) * 100);
	return (
		`Your context is now ${usage} tokens — ${pct}% of your ${budget}-token budget. ` +
		"Start converging: finish what is essential, stop starting new work, and produce your final report now. " +
		"If the work genuinely cannot be finished this way, say so explicitly in your report."
	);
}

/** Reference nudge for the default budget, at its 75% tier. */
export const NUDGE_MESSAGE = nudgeMessage(Math.floor(DEFAULT_CONFIG.contextBudgetTokens * 0.75), DEFAULT_CONFIG.contextBudgetTokens);

/** Turn-budget nudge: one-shot steer at 75% of the effective turn cap. */
export function turnNudgeMessage(turns: number, budget: number): string {
	const pct = Math.round((turns / budget) * 100);
	return `You have used ${turns} of ${budget} turns (${pct}%). You are running low on turns — converge: finish what you are doing and prepare to hand off. If the work genuinely cannot be finished in the remaining turns, say so explicitly in your handoff report.`;
}

/** Reference turn nudge for the default turn cap, at its 75% tier. */
export const TURN_NUDGE_MESSAGE = turnNudgeMessage(Math.floor(DEFAULT_CONFIG.maxTurns * 0.75), DEFAULT_CONFIG.maxTurns);

/** Final instruction at the hard ceiling, sent just before the graceful abort. */
export const BUDGET_STOP_MESSAGE =
	"Stop working now. Write your final report immediately in the mandated report format: status, what is done, what remains. Do not start any new reads, edits, or tool calls.";

/** Final instruction at the turn cap, sent just before the graceful stop (handoff). */
export const TURN_STOP_MESSAGE =
	"Stop working now. You have reached your turn budget. Reply with ONLY your handoff report in the mandated report format " +
	"(### Digest / ## Summary / ## Files Changed / ## Verification / ## Open Issues / Needs Decision): status, what you completed, " +
	"what remains, the exact next step, and the state of any half-finished file. Do not start any new reads, edits, or tool calls, " +
	"and do not summarize anything you have not done.";

/** Fallback kill-ladder delays used by `abort()` when the graceful RPC-abort
 * does not settle the worker in time. SIGTERM at termMs, SIGKILL at killMs. */
export const ABORT_KILL_DELAYS = { termMs: 10_000, killMs: 15_000 };

/**
 * Schedule the two-stage fallback kill (SIGTERM → SIGKILL) as unref'd
 * setTimeouts. Both callbacks are guarded by try/catch (kill on a dead
 * process is a no-op, but the guard is defensive). Returns the first timer
 * so the caller can track it (e.g. double-abort guard).
 */
export function scheduleKillLadder(kill: (signal: NodeJS.Signals) => void, delays: { termMs: number; killMs: number } = ABORT_KILL_DELAYS): NodeJS.Timeout {
	const term = setTimeout(() => {
		try {
			kill("SIGTERM");
		} catch {
			/* already dead */
		}
	}, delays.termMs);
	term.unref?.();
	const killT = setTimeout(() => {
		try {
			kill("SIGKILL");
		} catch {
			/* already dead */
		}
	}, delays.killMs);
	killT.unref?.();
	return term;
}

interface WorkerTransportOpts {
	cwd: string;
	sessionPath: string;
	name: string;
	model?: string;
	thinking?: string;
	systemAppend?: string; // written to a temp file, passed via --append-system-prompt
	missionPrompt: string;
}

/**
 * Line reassembly for the worker RPC stdout stream (rpc.md: one JSON object
 * per line). Feed arbitrary chunks — only complete lines are emitted, in
 * order; the tail is held until its newline arrives (or the stream closes).
 * On EOF, a pending partial line is emitted, mirroring the transport's close
 * handler. Extracted verbatim from RpcTransport's stdout handling so the
 * wire layer can be byte-fed in tests (test/guards.test.mjs `rpc-wire-*`);
 * behavior is byte-identical to the inlined version.
 */
export class LineBuffer {
	private buf = "";

	/** Consume one chunk of text; emit every complete line it contains. */
	feed(text: string, onLine: (line: string) => void): void {
		this.buf += text;
		const lines = this.buf.split("\n");
		this.buf = lines.pop() ?? "";
		for (const line of lines) onLine(line);
	}

	/** EOF (stream close): emit the pending partial line, if any. */
	flush(onLine: (line: string) => void): void {
		if (this.buf.trim()) onLine(this.buf);
	}
}

class RpcTransport implements WorkerTransport {
	private proc: ChildProcess | null = null;
	private killTimer: NodeJS.Timeout | null = null;
	private stderr = "";
	private settled = false;
	/** Worker child process id, captured right after spawn. */
	pid: number | null = null;
	running = false;

	constructor(private opts: WorkerTransportOpts) {}

	start(onEvent: (ev: WorkerEvent) => void, onExit: (info: { code: number | null; stderr: string }) => void): void {
		const o = this.opts;

		const args: string[] = [
			"--mode",
			"rpc",
			"--no-extensions", // workers never load extensions (no recursion, no trust prompts)
			"--session",
			o.sessionPath,
			"--name",
			o.name,
		];
		if (o.model) args.push("--model", o.model);
		if (o.thinking) args.push("--thinking", o.thinking);

		let tmpSystemFile: string | null = null;
		if (o.systemAppend?.trim()) {
			tmpSystemFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "pideleg-")), "worker-protocol.md");
			fs.writeFileSync(tmpSystemFile, o.systemAppend, { encoding: "utf8", mode: 0o600 });
			args.push("--append-system-prompt", tmpSystemFile);
		}
		// No `-p`, no positional mission: RPC mode is command-driven — the
		// mission is delivered as a `prompt` command on stdin (rpc.md).

		const invocation = getPiInvocation(args);
		const lineBuffer = new LineBuffer();
		let exited = false;

		const finish = (code: number | null) => {
			if (exited) return;
			exited = true;
			this.running = false;
			if (tmpSystemFile) fs.rmSync(path.dirname(tmpSystemFile), { recursive: true, force: true });
			onExit({ code, stderr: this.stderr.slice(-4000) });
		};

		const settle = () => {
			if (this.settled || exited) return;
			this.settled = true;
			const proc = this.proc;
			this.running = false;
			// end the stdin channel so pi can exit
			try {
				proc?.stdin?.end();
			} catch {
				/* already closed */
			}
			exited = true;
			if (tmpSystemFile) fs.rmSync(path.dirname(tmpSystemFile), { recursive: true, force: true });
			onExit({ code: 0, stderr: this.stderr.slice(-4000) });
			// reap backstop: if pi lingers after settling, SIGTERM at +5s, SIGKILL at +10s
			const term = setTimeout(() => {
				try {
					if (proc && proc.exitCode === null) proc.kill("SIGTERM");
				} catch {
					/* gone */
				}
			}, 5000);
			term.unref?.();
			const kill = setTimeout(() => {
				try {
					if (proc && proc.exitCode === null) proc.kill("SIGKILL");
				} catch {
					/* gone */
				}
			}, 10000);
			kill.unref?.();
		};

		const processLine = (line: string) => {
			if (!line.trim()) return;
			let ev: unknown;
			try {
				ev = JSON.parse(line);
			} catch {
				return; // defensive: ignore non-JSON lines (e.g. stray warnings)
			}
			if (isJsonObject(ev) && ev.type === "agent_settled") {
				// rpc.md: full session-level run settled — no retry, compaction
				// retry, or queued follow-up will continue automatically. This is
				// the completion signal in RPC mode.
				settle();
				return;
			}
			mapEventLine(line, onEvent);
		};

		this.proc = spawn(invocation.command, invocation.args, {
			cwd: o.cwd,
			shell: false,
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.pid = this.proc.pid ?? null;
		this.running = true;
		// Mission as the first RPC command (rpc.md: JSON objects on stdin, one per line).
		this.send({ type: "prompt", message: o.missionPrompt });

		this.proc.stdin?.on("error", () => {
			/* EPIPE/ECONNRESET when the worker dies before we close the pipe — never throw */
		});
		this.proc.stdout?.on("data", (data: Buffer) => {
			lineBuffer.feed(data.toString(), processLine);
		});
		this.proc.stderr?.on("data", (data: Buffer) => {
			this.stderr += data.toString();
		});
		this.proc.on("error", (err) => {
			this.stderr += `\nspawn error: ${err.message}`;
			finish(null);
		});
		this.proc.on("close", (code) => {
			lineBuffer.flush(processLine);
			finish(code); // fallback: crash before any agent_settled, or the kill timers
		});
	}

	/** Write one JSONL command to the worker's stdin; false when there is no live channel. */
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

	/** Queue a mid-task steering message (rpc.md `steer`). Never throws. */
	steer(message: string): boolean {
		if (!this.running || this.settled) return false;
		return this.send({ type: "steer", message });
	}

	abort(opts: { graceMs?: number; sendAbortCommand?: boolean } = {}): void {
		const proc = this.proc;
		// killTimer set ⇒ a ladder is already armed: a second abort adds nothing
		// (and must not schedule a second ladder); if the run has since settled, the armed
		// ladder still fires and `proc.kill` on a dead child is a no-op (Node returns false;
		// a throwing ESRCH is caught inside scheduleKillLadder).
		if (!proc || this.killTimer) return;
		// 1) graceful: rpc.md "abort" — let the worker finish its final output and
		// emit agent_settled (settle() resolves the run). OPT OUT for a handoff
		// request: the abort command cancels the turn the report would be written in.
		if (this.running && opts.sendAbortCommand !== false) {
			this.send({ type: "abort" });
		}
		// 2) fallback ladder: SIGTERM at termMs, SIGKILL +5s (only if still alive).
		// The grace window IS the deadline when no abort command was sent.
		const termMs = opts.graceMs ?? ABORT_KILL_DELAYS.termMs;
		this.killTimer = scheduleKillLadder(proc.kill.bind(proc), { termMs, killMs: termMs + 5_000 });
	}
}

/**
 * Narrow an untrusted JSON value (worker stdout line, session.jsonl entry) to
 * a string-keyed record. Arrays and null are rejected: the code below only
 * ever reads named fields, and `ev?.type` on a non-object was always
 * `undefined` (i.e. the ignore-by-design path) — so rejecting is equivalent.
 */
export function isJsonObject(v: unknown): v is Record<string, unknown> {
	return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Field reader for untrusted JSON: the value when it is a string, else `dflt`. */
function strField(v: unknown, dflt = ""): string {
	return typeof v === "string" ? v : dflt;
}

/** Field reader for untrusted JSON: the value when it is a number, else `dflt`. */
function numField(v: unknown, dflt = 0): number {
	return typeof v === "number" ? v : dflt;
}

/** Node error code (EPERM/ESRCH…) off an unknown throw value, or undefined. */
function nodeErrCode(e: unknown): string | undefined {
	return typeof e === "object" && e !== null && "code" in e && typeof e.code === "string" ? e.code : undefined;
}

/**
 * Map one worker JSONL line (rpc.md event stream) to WorkerEvents; unknown
 * types (incl. `response`, `agent_settled`, `agent_start`, `agent_end`,
 * `turn_*`, …) are ignored by design (defensive parsing). Exported so tests
 * can unit-test the RPC-specific lines.
 */
export function mapEventLine(line: string, onEvent: (ev: WorkerEvent) => void): void {
	line = line.replace(/\r$/, ""); // rpc.md: accept CRLF input by stripping a trailing \r
	if (!line.trim()) return;
	let ev: unknown;
	try {
		ev = JSON.parse(line);
	} catch {
		return; // defensive: ignore non-JSON lines (e.g. stray warnings)
	}
	if (!isJsonObject(ev)) return; // was `switch (ev?.type)`: a non-object had no .type → ignored
	switch (ev.type) {
		case "session":
			onEvent({ type: "session", sessionId: strField(ev.id) });
			break;
		case "message_update": {
			const inner = isJsonObject(ev.assistantMessageEvent) ? ev.assistantMessageEvent : undefined;
			const rawUsage = isJsonObject(ev.usage) ? ev.usage : undefined;
			const usage: (Usage & { totalTokens: number }) | undefined =
				rawUsage && typeof rawUsage.totalTokens === "number"
					? {
							input: numField(rawUsage.input),
							output: numField(rawUsage.output),
							cacheRead: numField(rawUsage.cacheRead),
							cacheWrite: numField(rawUsage.cacheWrite),
							totalTokens: rawUsage.totalTokens,
						}
					: undefined;
			if (inner?.type === "text_delta" && typeof inner.delta === "string") {
				onEvent({ type: "text_delta", text: inner.delta, usage });
			} else if (inner?.type === "thinking_delta" && typeof inner.delta === "string") {
				onEvent({ type: "thinking_delta", text: inner.delta, usage });
			}
			break;
		}
		case "message_end": {
			const turn = parseMessageEnd(ev);
			if (turn) onEvent(turn);
			break;
		}
		case "tool_execution_start": {
			const toolName = strField(ev.toolName);
			onEvent({
				type: "tool_start",
				toolName,
				toolArgs: ev.args,
				text: summarizeToolCall(toolName, ev.args),
			});
			break;
		}
		case "tool_execution_end": {
			const toolName = strField(ev.toolName);
			onEvent({
				type: "tool_end",
				toolName,
				toolIsError: !!ev.isError,
				text: `→ ${toolName} ${ev.isError ? "(error)" : "(ok)"}`,
			});
			break;
		}
		// all other event types: ignored by design (defensive parsing)
	}
}

// ---------------------------------------------------------------- helpers

/**
 * Parse a worker `message_end` JSONL event into a `turn` WorkerEvent.
 * Every assistant message counts as exactly one turn, independent of whether
 * the provider reported usage; `usage` is attached only when a numeric
 * totalTokens is present. Returns null for non-assistant messages.
 */
export function parseMessageEnd(ev: unknown): WorkerEvent | null {
	const msg = isJsonObject(ev) && isJsonObject(ev.message) ? ev.message : undefined;
	// msg is either undefined or a guarded non-null object, so `!msg` can never
	// be true for a falsy non-nullish value — `msg?.role` is the identical test
	if (msg?.role !== "assistant") return null;
	const msgText = Array.isArray(msg.content)
		? (msg.content as { type?: string; text?: string }[])
				.filter((c) => c?.type === "text")
				.map((c) => c.text ?? "")
				.join("")
		: "";
	const out: WorkerEvent = { type: "turn", turns: 1, finalText: msgText };
	const rawUsage = isJsonObject(msg.usage) ? msg.usage : undefined;
	if (rawUsage && typeof rawUsage.totalTokens === "number") {
		out.usage = {
			input: numField(rawUsage.input),
			output: numField(rawUsage.output),
			cacheRead: numField(rawUsage.cacheRead),
			cacheWrite: numField(rawUsage.cacheWrite),
			totalTokens: rawUsage.totalTokens,
		};
	}
	return out;
}

export function summarizeToolCall(toolName: string, args: unknown): string {
	try {
		const a = args as Record<string, unknown>;
		switch (toolName) {
			case "bash":
				return `→ bash ${String(a?.command ?? "").slice(0, 80)}`;
			case "read":
				return `→ read ${String(a?.file_path ?? a?.path ?? "").slice(0, 80)}`;
			case "write":
				return `→ write ${String(a?.file_path ?? a?.path ?? "").slice(0, 80)}`;
			case "edit":
				return `→ edit ${String(a?.file_path ?? a?.path ?? "").slice(0, 80)}`;
			default: {
				const s = JSON.stringify(args);
				return `→ ${toolName} ${s.length > 60 ? s.slice(0, 60) + "…" : s}`;
			}
		}
	} catch {
		return `→ ${toolName}`;
	}
}

/** Stable JSON rendering with object keys sorted (arrays keep order) — the args half of
 * `callSignature`, which adds the tool name. */
function stableStringify(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
	if (value && typeof value === "object") {
		const keys = Object.keys(value).sort();
		return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify((value as Record<string, unknown>)[k])}`).join(",")}}`;
	}
	return JSON.stringify(value) ?? "null";
}

/** Stable signature for loop detection: toolName + args with sorted keys. */
function callSignature(toolName: string, args: unknown): string {
	try {
		return `${toolName}:${stableStringify(args)}`;
	} catch {
		return `${toolName}:${String(args)}`;
	}
}

// ---------------------------------------------------------------- run worker

export interface RunWorkerOptions {
	cwd: string;
	sessionPath: string;
	name: string;
	missionPrompt: string;
	systemAppend?: string;
	config: DelegationConfig;
	/** Final model "provider/id" (resolved upstream by resolveWorkerModel). */
	model?: string;
	/** Final thinking level (resolved upstream); null = no --thinking flag. */
	thinking?: string | null;
	/** User-abort signal (Esc in the conductor). */
	signal?: AbortSignal;
	/** fires once with the worker child's pid + /proc starttime right after spawn. */
	onSpawn?: (info: { pid: number; pidStartTime: string | null }) => void;
	/** Live tail line (throttled ~1s) + per-event line. */
	onUpdate?: (line: string) => void;
	/** Live telemetry (throttled ~1s): current peak context + turn count. */
	onStats?: (stats: { peakContextTokens: number; turns: number }) => void;
	/**
	 * Mid-task steering (DESIGN.md §7.5): called once with a sender for this run's
	 * transport, and again with null when the run finishes. The conductor's `steer_worker`
	 * tool and the /plan live view use that sender; it must not exist after the run ends.
	 */
	onSteerable?: (send: ((text: string, source: "conductor" | "human") => boolean) | null) => void;
	/** Optional transport override (tests / fakes). */
	transport?: WorkerTransport;
}

export interface WorkerResult {
	exitCode: number | null;
	/** Final assistant text (last non-empty text message), "" when none. */
	finalText: string;
	turns: number;
	usage: Usage;
	peakContextTokens: number;
	/** Set when the task did not complete cleanly (guard abort, user abort, process error). */
	failureReason: FailureReason;
	/** Notes steered in mid-task (§7.5), in delivery order; undefined when unsteered. */
	steerings?: SteerNote[];
	/**
	 * Ms between the turn-cap handoff request and the run settling (§5.2) — set only when the
	 * cap fired, so `handoffGraceMs` can be calibrated on measured values instead of guesses.
	 */
	handoffMs?: number;
	stderrTail: string;
	sessionId?: string;
}

/**
 * Run one worker to completion. Resolves (never rejects) with a WorkerResult;
 * `failureReason` is null on clean completion.
 */
export async function runWorker(opts: RunWorkerOptions): Promise<WorkerResult> {
	const cfg = opts.config;
	// single-budget watchdog: one-shot nudge at 75% of the effective budget, hard stop above it
	const nudgeAt = Math.floor(cfg.contextBudgetTokens * 0.75);
	// turn-budget watchdog: one-shot nudge at 75% of the effective turn cap, graceful handoff at the cap
	const turnNudgeAt = Math.floor(cfg.maxTurns * 0.75);
	// model/thinking are resolved upstream (resolveWorkerModel); opts carry the final values.
	const model = opts.model;
	// `null` means "no --thinking flag" upstream; the transport option is
	// `string | undefined` and tests it for truthiness, so null ≡ undefined here.
	const thinking = opts.thinking ?? undefined;

	const transport: WorkerTransport =
		opts.transport ??
		new RpcTransport({
			cwd: opts.cwd,
			sessionPath: opts.sessionPath,
			name: opts.name,
			model,
			thinking,
			systemAppend: opts.systemAppend,
			missionPrompt: opts.missionPrompt,
		});

	const result: WorkerResult = {
		exitCode: null,
		finalText: "",
		turns: 0,
		usage: { ...EMPTY_USAGE },
		peakContextTokens: 0,
		failureReason: null,
		stderrTail: "",
	};

	let guardReason: Exclude<FailureReason, null> | null = null;
	let ctxWarned = false; // one-shot soft-tier latch (graceful-finish rule)
	let turnsWarned = false; // one-shot turn-budget soft-tier latch
	let userAborted = false;
	let tailText = ""; // current assistant message text (live)
	let tailThinking = ""; // current assistant message thinking (live)
	let lastAssistantText = "";
	let loopSig: string | null = null;
	let loopCount = 0;
	let loopWarned = false;
	let lastUpdate = 0;
	let lastStats = 0;
	// set once the worker's final text contains the report format's digest heading —
	// used only to decide whether to warn about an expired handoff window
	const guardEmittedRef = { reportSeen: false };
	/** Set when the turn cap asked for a handoff, so the settle can time the window (§5.2). */
	let handoffRequestedAt: number | null = null;

	const emit = (line: string) => {
		const now = Date.now();
		if (now - lastUpdate >= 1000 || line.startsWith("→") || line.startsWith("✗") || line.startsWith("⚠") || line.startsWith("↪")) {
			lastUpdate = now;
			try {
				opts.onUpdate?.(line);
			} catch {
				/* UI must never kill the run */
			}
		}
	};

	const emitStats = () => {
		const now = Date.now();
		if (now - lastStats < 1000) return;
		lastStats = now;
		try {
			opts.onStats?.({ peakContextTokens: result.peakContextTokens, turns: result.turns });
		} catch {
			/* UI must never kill the run */
		}
	};

	const abortFor = (reason: Exclude<FailureReason, null>) => {
		if (guardReason) return;
		guardReason = reason;
		emit(`✗ aborted by guard: ${reason}`);
		transport.abort();
	};

	// Never throws into the event loop (same convention as emit/emitStats).
	const safeSteer = (message: string): boolean => {
		try {
			return transport.steer?.(message) ?? false;
		} catch {
			return false; // UI/transport must never kill the run
		}
	};

	// Mid-task steering channel for the conductor and the human (DESIGN §7.5). A note is
	// LABELLED with its source before it reaches the worker's stdin — worker output is
	// untrusted text, so the input boundary must stay visible — and it is counted only when
	// the transport accepted it. It cannot extend a budget or a turn cap: the guards read
	// only their own latches, and a note is just another message in the queue.
	const injected: SteerNote[] = [];
	const sendSteering = (text: string, source: "conductor" | "human"): boolean => {
		const trimmed = text.trim();
		if (!trimmed) return false;
		const framed =
			`[${source === "human" ? "operator" : "conductor"} note, turn ${result.turns}] ${trimmed}\n` +
			"This is new information from whoever is running you, arriving mid-task. Fold it into what you are doing; if it invalidates your approach, say so in your report. It does not change your mission's acceptance criteria or your budgets.";
		const ok = safeSteer(framed);
		if (ok) {
			const note: SteerNote = { at: new Date().toISOString(), source, text: trimmed, turnAtSend: result.turns };
			if (source === "human") note.human = true;
			injected.push(note);
			emit(`↪ ${source} note injected at turn ${result.turns}`);
		}
		return ok;
	};
	opts.onSteerable?.(sendSteering);

	// Hard-ceiling stop: steer for the final report first, then abort (Rpc
	// Transport: RPC abort + 10s SIGTERM / 15s SIGKILL; fakes: kill/finish).
	const abortForBudget = (peak: number) => {
		if (guardReason) return;
		guardReason = "context_budget_exceeded";
		emit(`✗ context budget ${cfg.contextBudgetTokens} exceeded (peak ${peak}) — graceful stop: final report requested`);
		const steered = safeSteer(BUDGET_STOP_MESSAGE);
		if (!steered) emit(`⚠ steering unavailable — hard abort fallback`);
		transport.abort();
	};

	// Turn-cap stop: ask for the handoff report, then give the worker a real
	// window to write one. The old shape steered and aborted in the same breath —
	// and the RPC abort cancels the very turn the report would be written in, so
	// the "graceful handoff" almost never arrived — repeatedly, tasks ended
	// `done (over turns)` with a mid-sentence digest. Here: no abort
	// command, and the kill ladder is armed at handoffGraceMs; agent_settled
	// resolves the run as soon as the report lands.
	const abortForTurns = () => {
		if (guardReason) return;
		guardReason = "max_turns";
		const grace = cfg.handoffGraceMs > 0 ? cfg.handoffGraceMs : 45_000;
		const steered = safeSteer(TURN_STOP_MESSAGE);
		if (!steered) {
			emit(`✗ turn budget ${cfg.maxTurns} reached — hard abort (no steer channel)`);
			transport.abort();
			return;
		}
		emit(`✗ turn budget ${cfg.maxTurns} reached — handoff requested; waiting up to ${Math.round(grace / 1000)}s for the report`);
		// measured, not assumed: whether handoffGraceMs is generous or stingy is a fact about
		// real models, and the only way to learn it is to time the window every time it fires.
		handoffRequestedAt = Date.now();
		transport.abort({ graceMs: grace, sendAbortCommand: false });
		setTimeout(
			() => {
				if (!guardEmittedRef.reportSeen) emit(`⚠ handoff window expired (${Math.round(grace / 1000)}s) — no report from the worker; using the interrupted-run record`);
			},
			Math.max(0, grace - 3_000),
		).unref?.();
	};

	const onSignal = () => {
		if (userAborted || guardReason) return;
		userAborted = true;
		emit("✗ aborted by user");
		transport.abort();
	};
	if (opts.signal) {
		if (opts.signal.aborted) onSignal();
		else opts.signal.addEventListener("abort", onSignal, { once: true });
	}

	const handleEvent = (ev: WorkerEvent) => {
		if (ev.type === "session") {
			result.sessionId = ev.sessionId;
			return;
		}
		if (ev.usage && ev.usage.totalTokens > 0) {
			if (ev.usage.totalTokens > result.peakContextTokens) {
				result.peakContextTokens = ev.usage.totalTokens;
			}
			emitStats();
			// context watchdog — soft tier: one-shot nudge at 75% of the effective budget
			if (!ctxWarned && !guardReason && ev.usage.totalTokens > nudgeAt) {
				ctxWarned = true;
				emit(`⚠ context ${ev.usage.totalTokens} over 75% of budget ${cfg.contextBudgetTokens} — nudging worker to wrap up`);
				safeSteer(nudgeMessage(ev.usage.totalTokens, cfg.contextBudgetTokens));
			}
			// context watchdog — hard ceiling: graceful abort (final report first)
			if (!guardReason && ev.usage.totalTokens > cfg.contextBudgetTokens) {
				abortForBudget(ev.usage.totalTokens);
			}
		}
		switch (ev.type) {
			case "text_delta":
				tailText += ev.text ?? "";
				emit(tailText.slice(-200).replace(/\n+/g, " ⏎ ").trimEnd());
				break;
			case "thinking_delta":
				// stream the ACTUAL thinking text into the live tail (replaces
				// the old "… thinking" placeholder). Exact line format: `◆ ` + the
				// trailing 200 chars of the accumulated thinking for the CURRENT
				// assistant message, with newlines joined as " ⏎ " (mirroring the text-
				// delta path) and trailing whitespace trimmed. Accumulation resets on
				// each turn, so a new thinking segment after a text turn starts a
				// fresh `◆ …` line from its beginning. Same ~1s throttle as text.
				tailThinking += ev.text ?? "";
				emit(`◆ ${tailThinking.slice(-200).replace(/\n+/g, " ⏎ ").trimEnd()}`);
				break;
			case "tool_start": {
				emit(ev.text ?? `→ ${ev.toolName}`);
				const sig = callSignature(ev.toolName ?? "", ev.toolArgs);
				if (sig === loopSig) loopCount++;
				else {
					loopSig = sig;
					loopCount = 1;
					loopWarned = false;
				}
				if (loopCount >= cfg.loopThresholdAbort) {
					abortFor("loop_detected");
				} else if (loopCount >= cfg.loopThresholdWarn && !loopWarned) {
					loopWarned = true;
					emit(`⚠ loop warning: same call ${loopCount}× in a row (abort at ${cfg.loopThresholdAbort}×)`);
				}
				break;
			}
			case "tool_end":
				emit(ev.text ?? "");
				break;
			case "turn": {
				if (ev.turns) result.turns++;
				if (ev.finalText?.trim()) {
					lastAssistantText = ev.finalText;
					if (/^###[ \t]+Digest[ \t]*(\r?\n|$)/m.test(ev.finalText)) guardEmittedRef.reportSeen = true;
				}
				if (ev.usage) {
					result.usage.input += ev.usage.input;
					result.usage.output += ev.usage.output;
					result.usage.cacheRead += ev.usage.cacheRead;
					result.usage.cacheWrite += ev.usage.cacheWrite;
				}
				tailText = "";
				tailThinking = "";
				emitStats();
				// turn watchdog — soft tier: one-shot nudge at 75% of the effective turn cap
				if (!turnsWarned && !guardReason && result.turns > turnNudgeAt) {
					turnsWarned = true;
					emit(`⚠ turns ${result.turns} of ${cfg.maxTurns} — nudging worker to hand off soon`);
					safeSteer(turnNudgeMessage(result.turns, cfg.maxTurns));
				}
				// turn watchdog — hard cap: graceful handoff (final report first)
				if (!guardReason && result.turns > cfg.maxTurns) {
					abortForTurns();
				}
				break;
			}
		}
	};

	await new Promise<void>((resolve) => {
		transport.start(handleEvent, ({ code, stderr }) => {
			result.exitCode = code;
			result.stderrTail = stderr.slice(-2000);
			resolve();
		});
		// spawn happens synchronously inside transport.start, so the
		// real RpcTransport already has a numeric pid here. Fake transports without
		// one simply never fire onSpawn.
		const pid = (transport as unknown as { pid?: number | null }).pid;
		if (typeof pid === "number") {
			opts.onSpawn?.({ pid, pidStartTime: readProcStartTime(pid) });
		}
	});

	// finalize failure reason (priority: guard > user abort > process error)
	if (guardReason) {
		result.failureReason = guardReason;
	} else if (userAborted) {
		result.failureReason = "aborted";
	} else if (result.exitCode !== 0) {
		result.failureReason = "error";
	}
	result.finalText = lastAssistantText;
	result.steerings = injected.length ? injected : undefined;
	if (handoffRequestedAt) result.handoffMs = Date.now() - handoffRequestedAt;
	opts.onSteerable?.(null); // the channel closes with the run — never steer a dead worker
	return result;
}

// ---------------------------------------------------------------- report extraction

export interface ExtractedReport {
	/** Full final text capped to reportCapBytes. */
	report: string;
	reportTruncated: boolean;
	/** ≤ digestCapBytes; from `### Digest` when present, else derived. */
	digest: string;
	/** True when the worker omitted `### Digest` and we fell back (DESIGN.md §6.2). */
	digestDerived: boolean;
}

/**
 * Digest for a run stopped at a hard cap that never wrote `### Digest`.
 *
 * The old behavior derived the digest from the last assistant text, so a task cut
 * off mid-thought arrived looking like a conclusion — e.g. a dispatch digest of
 * "Now I'll make the edits. Batch 1: `biome.json` (useTemplate exception) +
 * `index.ts`:" under a `✓ done (over turns)` header. This makes the absence of a
 * report the first fact the conductor reads, keeps a short excerpt as evidence
 * (explicitly labelled as not a conclusion), and never invents a status.
 */
export function noReportDigest(o: {
	reason: "max_turns" | "context_budget_exceeded";
	turns: number;
	maxTurns: number;
	contextBudgetTokens?: number;
	peakContextTokens?: number;
	lastText: string;
	excerptBytes?: number;
	/**
	 * Git-derived landed facts for this task (`landedFromDelta`). When present the
	 * landed line is written into the digest ABOVE the last-words quote, so a
	 * cap-hit that landed 41 insertions is not information-free just because the
	 * worker was cut off mid-sentence; the quote stays labelled evidence, NOT a
	 * conclusion. Absent (no git, or a plan written before the field existed) →
	 * the digest text is byte-identical to the pre-landed shape.
	 */
	landed?: TaskLanded;
}): string {
	const why =
		o.reason === "max_turns"
			? `interrupted at turn ${o.turns} of ${o.maxTurns}`
			: `interrupted over the context budget (${o.peakContextTokens ?? "?"} > ${o.contextBudgetTokens ?? "?"} tokens)`;
	const text = (o.lastText || "").trim().replace(/\s+/g, " ");
	const budget = o.excerptBytes ?? 200;
	let excerpt = text;
	while (Buffer.byteLength(excerpt, "utf8") > budget) excerpt = excerpt.slice(0, -1);
	const quoted = excerpt ? `\nIts last words (evidence, NOT a conclusion): "${excerpt}${excerpt !== text ? "…" : ""}"` : "\nIt produced no output at all.";
	return `no report: ${why} — the worker never wrote the report format (no handoff arrived before the stop).${o.landed ? `\n${landedSummary({ landed: o.landed })}` : ""}${quoted}`;
}

export function extractReport(finalText: string, cfg: DelegationConfig): ExtractedReport {
	const text = finalText.trim();
	const [report, omitted] = capToBytes(text || "(no final text)", cfg.reportCapBytes);
	const reportTruncated = omitted > 0;

	// Locate the `### Digest` section: from that heading line to the next heading line.
	const digestSection = (() => {
		const lineStart = text.indexOf("### Digest");
		if (lineStart === -1) return null;
		// ensure it starts a line and is a heading (### Digest, not #### etc.)
		const lineHead = text.lastIndexOf("\n", lineStart);
		if (lineStart !== lineHead + 1) return null;
		const rest = text.slice(lineStart);
		if (!/^###[ \t]+Digest[ \t]*\r?\n/.test(rest)) return null;
		const body = rest.replace(/^###[ \t]+Digest[ \t]*\r?\n/, "");
		// cut at the next line that is a heading
		const nextHeading = body.search(/\n[ \t]*#{1,6}[ \t]/);
		return (nextHeading === -1 ? body : body.slice(0, nextHeading + 1)).trim() || null;
	})();
	let digest: string;
	let digestDerived = false;
	if (digestSection) {
		digest = digestSection;
		const [capped] = capToBytes(digest, cfg.digestCapBytes);
		digest = capped;
	} else {
		digestDerived = true;
		const [capped] = capToBytes(text || "(no output)", cfg.digestCapBytes);
		digest = capped;
	}
	return { report, reportTruncated, digest, digestDerived };
}

// ---------------------------------------------------------------- process liveness

/** True when a process with this pid exists. EPERM counts as alive (the process is real, just
 * not ours to signal — the caller's kill then fails and is swallowed); only ESRCH and friends
 * mean "gone". Never throws. */
export function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e: unknown) {
		return nodeErrCode(e) === "EPERM";
	}
}

/**
 * /proc/<pid>/stat field 22 (starttime). The comm field (field 2) is wrapped in
 * parentheses and may itself contain spaces/parens, so split on the LAST ")";
 * the remainder starts at field 3, making starttime (field 22) index 19. Null
 * on any error / missing (non-Linux, dead pid, races).
 */
export function readProcStartTime(pid: number): string | null {
	try {
		const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
		const close = raw.lastIndexOf(")");
		if (close === -1 || close >= raw.length - 1) return null;
		const fields = raw
			.slice(close + 1)
			.split(/\s+/)
			.filter(Boolean);
		// fields[0] is stat field 3 (state); field 22 => index 22 - 3 = 19
		const v = fields[19];
		return v && /^\d+$/.test(v) ? v : null;
	} catch {
		// a missing /proc (non-Linux) silently degrades the PID-reuse guard —
		// surface that once; an ordinary dead pid on Linux must not warn
		warnProcUnavailableOnce();
		return null;
	}
}

// ---------------------------------------------------------------- /proc availability

let procUnavailableWarned = false;

/** True when the proc root (default "/proc") is not accessible — i.e. non-Linux. */
export function isProcUnavailable(root: string = "/proc"): boolean {
	try {
		fs.accessSync(root);
		return false;
	} catch {
		return true;
	}
}

/**
 * One-time (per process) visibility for the /proc-unavailable degradation: on non-Linux
 * systems /proc/<pid>/stat cannot be read, so the recovery scan's PID-reuse
 * guard can never confirm an orphaned worker's identity and will NOT kill it
 * (the task is stamped interrupted, but the worker process may keep running).
 * A dead pid on Linux does NOT trigger the warning (/proc exists). Returns
 * true only when the warning is emitted now.
 */
export function warnProcUnavailableOnce(root: string = "/proc"): boolean {
	if (procUnavailableWarned || !isProcUnavailable(root)) return false;
	procUnavailableWarned = true;
	console.warn(
		"delegation: /proc is not available (non-Linux) — worker PID-reuse guard degraded: the recovery scan cannot confirm orphan workers by starttime and will not kill them (they are stamped interrupted but may keep running).",
	);
	return true;
}

/** Synchronous sleep (the recovery scan is synchronous). */
export function syncSleepMs(ms: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Best-effort kill ladder: SIGTERM → wait up to ~5s (polling liveness every
 * ~250ms) → SIGKILL if still alive. Returns false only when the first SIGTERM could not
 * reach the process at all (ESRCH — already gone — or EPERM, which must not enter the
 * polling loop); every other path returns true, including "SIGTERM landed, SIGKILL followed".
 * Never throws.
 */
export function killProcessLadder(pid: number): boolean {
	try {
		process.kill(pid, "SIGTERM");
	} catch (e: unknown) {
		if (nodeErrCode(e) === "ESRCH") return false;
		return false; // unexpected (EPERM etc.) — do not loop on a process we can't signal
	}
	const deadline = Date.now() + 5_000;
	for (;;) {
		if (!isPidAlive(pid)) return true;
		if (Date.now() >= deadline) break;
		syncSleepMs(250);
	}
	try {
		process.kill(pid, "SIGKILL");
	} catch {
		/* already dead */
	}
	return true;
}

// ---------------------------------------------------------------- git state (DESIGN.md §10)

export interface GitState {
	isGit: boolean;
	preSha?: string;
	dirty: boolean;
	/** porcelain lines, capped. */
	statusLines: string[];
	changedFiles: string[];
	/**
	 * Untracked paths (`?? ` porcelain entries) — the same list `changedFiles`
	 * carries, filtered to the ones git has no index entry for. Snapshot-only.
	 * The numstat probe needs it: an untracked path is counted against
	 * `/dev/null`, not against HEAD (tier A, DESIGN.md §10).
	 */
	untrackedFiles: string[];
	/**
	 * Working-tree content hash per dirty path (`git hash-object --no-filters`,
	 * raw bytes, nothing written to the object DB), keyed by the destination path
	 * of a rename. Snapshot-only — never persisted into plan.json. This is what
	 * makes the per-task delta content-based instead of path-presence-based:
	 * a path that was already dirty and is byte-identical afterwards was NOT
	 * touched by this task, and one whose bytes changed was, no matter which
	 * state it started in (DESIGN.md §10).
	 * Absent/empty when hashing was impossible → the delta degrades to path
	 * presence and marks itself unverified.
	 */
	contentHashes?: Record<string, string>;
}

/** Marker hash for a dirty path that has no readable file (deleted). */
const ABSENT_HASH = "<absent>";

/** Run one git command, capturing stdout; null on any error (incl. non-repo). */
export function runGit(cwd: string, args: string[]): string | null {
	try {
		return execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			timeout: 10_000,
			stdio: ["ignore", "pipe", "ignore"],
		}) as string;
	} catch {
		return null;
	}
}

/**
 * `git diff --no-index` exits **1** when the two sides differ, which is the
 * success case for a numstat probe — so its stdout must be read off the error
 * object, never the exit status. Only status 1 is accepted; anything else (a
 * missing path: `error: Could not access …`) yields null, and stderr is
 * inherited-suppressed like `runGit` (AGENTS.md "Git noise in non-repo dirs").
 */
function runGitExit1Ok(cwd: string, args: string[]): string | null {
	try {
		return execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			timeout: 10_000,
			stdio: ["ignore", "pipe", "ignore"],
		}) as string;
	} catch (err) {
		const e = err as { status?: number; stdout?: unknown };
		if (e.status === 1 && typeof e.stdout === "string") return e.stdout;
		return null;
	}
}

export function recordGitState(repo: string, maxLines = 50): GitState {
	const top = runGit(repo, ["rev-parse", "--is-inside-work-tree"]);
	if (top !== "true\n") {
		return { isGit: false, dirty: false, statusLines: [], changedFiles: [], untrackedFiles: [] };
	}
	const sha = runGit(repo, ["rev-parse", "HEAD"])?.trim();
	const porcelain = runGit(repo, ["status", "--porcelain=v1"]) ?? "";
	const lines = porcelain.split("\n").filter(Boolean);
	const changedFiles = lines.map((l) => (l.length >= 4 ? l.slice(3) : l)).slice(0, 200);
	return {
		isGit: true,
		preSha: sha,
		dirty: lines.length > 0,
		statusLines: lines.slice(0, maxLines),
		changedFiles,
		untrackedFiles: lines
			.filter((l) => l.startsWith("?? "))
			.map((l) => l.slice(3))
			.slice(0, 200),
		contentHashes: hashWorkingTreePaths(repo, changedFiles),
	};
}

/**
 * Content hashes for `paths` (rename lines hashed by destination), one batch
 * `git hash-object --stdin-paths` call. A count mismatch (a path name containing
 * a newline, a path that vanished mid-call) yields {} rather than a partial,
 * positionally-paired map — a wrong pairing would silently misreport a delta.
 */
export function hashWorkingTreePaths(repo: string, paths: string[], maxPaths = 200): Record<string, string> {
	const dest = (p: string) => (p.includes(" -> ") ? p.slice(p.lastIndexOf(" -> ") + 4) : p);
	const targets = paths.map(dest).slice(0, maxPaths);
	if (targets.length === 0) return {};
	const out: Record<string, string> = {};
	const onDisk: string[] = [];
	for (const p of targets) {
		let isFile = false;
		try {
			isFile = fs.statSync(path.join(repo, p)).isFile();
		} catch {
			isFile = false;
		}
		if (isFile) onDisk.push(p);
		else out[p] = ABSENT_HASH;
	}
	if (onDisk.length === 0) return out;
	try {
		const stdout = execFileSync("git", ["hash-object", "--no-filters", "--stdin-paths"], {
			cwd: repo,
			encoding: "utf8",
			input: `${onDisk.join("\n")}\n`,
			timeout: 10_000,
			stdio: ["pipe", "pipe", "ignore"],
		}) as string;
		const hashes = stdout.split("\n").filter(Boolean);
		if (hashes.length !== onDisk.length) return out; // unusable pairing → degrade
		onDisk.forEach((p, i) => {
			out[p] = hashes[i] ?? ABSENT_HASH;
		});
		return out;
	} catch {
		return out; // no hashes for the live paths → delta stays path-presence-only
	}
}

/**
 * files changed vs a base sha — tracked `git diff --name-only <sha>`
 * union untracked `??` paths from `git status --porcelain=v1`, deduplicated,
 * order-preserving. Returns [] when not a git work tree or the sha is unusable.
 */
export function gitChangedSinceSha(repo: string, sha: string): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	const add = (p: string) => {
		p = p.trim();
		if (p && !seen.has(p)) {
			seen.add(p);
			out.push(p);
		}
	};
	if (runGit(repo, ["rev-parse", "--is-inside-work-tree"]) !== "true\n") return [];
	for (const line of (runGit(repo, ["diff", "--name-only", sha]) ?? "").split("\n")) add(line);
	for (const line of (runGit(repo, ["status", "--porcelain=v1"]) ?? "").split("\n")) {
		if (line.startsWith("?? ")) add(line.slice(3));
	}
	return out;
}

/**
 * Per-task delta (DESIGN.md §10): porcelain paths dirty in `post` but not
 * already dirty in `pre` — i.e. what THIS task did, not the whole dirty tree.
 * Rename lines ("R  old -> new") compare by destination path. Returns [] when
 * either snapshot is not from a git repo.
 */
export function taskGitDelta(pre: GitState, post: GitState): string[] {
	if (!pre.isGit || !post.isGit) return [];
	const dest = (p: string) => (p.includes(" -> ") ? p.slice(p.lastIndexOf(" -> ") + 4) : p);
	const prePaths = new Set(pre.changedFiles.map(dest));
	return post.changedFiles.map(dest).filter((p) => !prePaths.has(p));
}

/** What one task did to the working tree, classified (see `taskFileDelta`). */
export interface TaskFileDelta {
	/** Paths THIS task changed: newly dirty, dirty-with-different-bytes, reverted to clean, or committed. */
	touched: string[];
	/** Touched paths that were already dirty when the task started. */
	alsoTouchedBefore: string[];
	/** Paths dirty in both snapshots with identical bytes — the task left them alone. */
	untouchedCarryover: string[];
	/** Paths recorded because HEAD moved between the two snapshots (a commit happened mid-task). */
	committed: string[];
	/** How many paths were already dirty at task start (0 ⇒ clean baseline). */
	preDirtyCount: number;
	/** True when at least one overlap could not be content-compared → `touched` is path-presence-only there. */
	unverified: boolean;
	/**
	 * Per-path line counts for the paths this task can be credited with (tier A,
	 * DESIGN.md §10). `added`/`deleted` are null for a path git could not number
	 * (a binary file's `-	-`, or a diff it refused to count) — never 0.
	 * Empty when there is no git, or no repo was passed to `taskFileDelta`.
	 */
	numstat: TaskNumstat[];
	/**
	 * Paths in `alsoTouchedBefore` that are not in `committed`: the bytes differ
	 * from the task's start, but no pre-image exists to diff against (`git
	 * hash-object` without `-w` writes nothing, so the engine never held the
	 * before-bytes). Reported by path and counted, NEVER summed into `+N/−M`.
	 */
	unattributable: string[];
}

/**
 * One path's git-derived line counts (tier A: from git, never from the worker's
 * summary). `untracked` records which probe was used, so a reader can tell a
 * HEAD-diff count from a `/dev/null` one.
 */
export interface TaskNumstat {
	path: string;
	added: number | null;
	deleted: number | null;
	untracked: boolean;
}

/**
 * Parse one `--numstat` payload: the first non-empty line's first two fields.
 * A `-` field (a binary file) is **null**, never 0 — the aggregate has to be
 * able to say "this file was not measured". No line at all is also null (the
 * diff produced nothing countable), which the caller reports as unmeasurable.
 */
function parseNumstatLine(out: string | null): { added: number | null; deleted: number | null } {
	const line = (out ?? "").split("\n").find((l) => l.trim() !== "");
	if (!line) return { added: null, deleted: null };
	const cols = line.split("\t");
	const num = (s: string | undefined): number | null => (s !== undefined && /^\d+$/.test(s) ? Number(s) : null);
	return { added: num(cols[0]), deleted: num(cols[1]) };
}

/**
 * Line counts for one path this task touched (tier A, DESIGN.md §10) — read-only
 * git, chosen by how the path is known:
 * - committed mid-task → `git diff --numstat <preSha> <postSha> -- <path>` (exact:
 *   both sides exist as objects, so the pre-image is available even for a path
 *   that was dirty when the task started);
 * - untracked → `git diff --no-index --numstat -- /dev/null <path>` (exits 1 by
 *   design, so its stdout is read off the error; an untracked **directory**
 *   (`?? dir/` in porcelain) is expanded with `ls-files --others` and summed);
 * - tracked and newly dirty → `git diff --numstat HEAD -- <path>` (HEAD is the
 *   baseline, because the path was clean at task start).
 * No `-w`, no `git add -N`, no index write: the whole point of tier A is that
 * the engine holds no pre-image of pre-existing dirt, so it does not pretend to.
 */
function numstatForPath(repo: string, p: string, base: [string, string] | null, untracked: boolean): { added: number | null; deleted: number | null } {
	if (base) return parseNumstatLine(runGit(repo, ["diff", "--numstat", base[0], base[1], "--", p]));
	if (!untracked) return parseNumstatLine(runGit(repo, ["diff", "--numstat", "HEAD", "--", p]));
	if (p.endsWith("/")) {
		// an untracked directory: git has no single line for it — sum its files
		const listed = (runGit(repo, ["ls-files", "--others", "--exclude-standard", "--", p]) ?? "").split("\n").filter(Boolean).slice(0, 200);
		if (listed.length === 0) return { added: null, deleted: null };
		let added = 0;
		let deleted = 0;
		let measurable = false;
		for (const f of listed) {
			const c = parseNumstatLine(runGitExit1Ok(repo, ["diff", "--no-index", "--numstat", "--", "/dev/null", f]));
			if (c.added === null || c.deleted === null) continue;
			measurable = true;
			added += c.added;
			deleted += c.deleted;
		}
		return measurable ? { added, deleted } : { added: null, deleted: null };
	}
	return parseNumstatLine(runGitExit1Ok(repo, ["diff", "--no-index", "--numstat", "--", "/dev/null", p]));
}

/**
 * The honest per-task delta (DESIGN.md §10). `taskGitDelta()`
 * answers "which paths became dirty", which silently reports **nothing** for a
 * file that was already dirty when the task started and got rewritten by it —
 * and because "workers never commit" is the rule, a dirty baseline is the normal
 * state, not an edge case. (That premise is load-bearing: a per-worker git worktree
 * would start every task clean and make this content-hashing unnecessary — but it
 * would also invalidate `cumulative.diff`, which diffs one baseline sha in one tree;
 * see DESIGN.md §13 and CONDUCTING.md "Commit discipline".) This compares *content*:
 *
 * - dirty only in `post` → touched (the task made it dirty);
 * - dirty in both, bytes differ → touched + alsoTouchedBefore;
 * - dirty in both, bytes identical → untouchedCarryover (NOT this task's work);
 * - dirty in `pre`, clean in `post` → touched (the task reverted/restored it);
 * - HEAD moved between snapshots → everything `git diff <preSha> <postSha>`
 *   names is touched (a worker that committed, or amended, is not invisible).
 *
 * Needs no working-tree mutation and no stash — hashing is read-only, so this
 * stays inside the AGENTS.md "never discard working-tree changes" rule.
 * `repo` enables the commit comparison; without it a moved HEAD is not detected.
 */
export function taskFileDelta(pre: GitState, post: GitState, repo?: string): TaskFileDelta {
	const dest = (p: string) => (p.includes(" -> ") ? p.slice(p.lastIndexOf(" -> ") + 4) : p);
	const touched: string[] = [];
	const alsoTouchedBefore: string[] = [];
	const untouchedCarryover: string[] = [];
	const committed: string[] = [];
	const touchedSet = () => new Set(touched);
	if (!pre.isGit || !post.isGit) {
		return { touched, alsoTouchedBefore, untouchedCarryover, committed, preDirtyCount: 0, unverified: false, numstat: [], unattributable: [] };
	}
	const prePaths = pre.changedFiles.map(dest);
	const postPaths = post.changedFiles.map(dest);
	const preSet = new Set(prePaths);
	const postSet = new Set(postPaths);
	let unverified = false;
	const h = (side: GitState, p: string) => side.contentHashes?.[p];

	for (const p of postPaths) {
		if (!preSet.has(p)) {
			touched.push(p);
			continue;
		}
		const a = h(pre, p);
		const b = h(post, p);
		if (!a || !b) {
			// no content evidence: assume the task may have touched it, and say so
			unverified = true;
			touched.push(p);
			alsoTouchedBefore.push(p);
			continue;
		}
		if (a === b) untouchedCarryover.push(p);
		else {
			touched.push(p);
			alsoTouchedBefore.push(p);
		}
	}
	// dirty before, clean now: the task restored/reverted it — that is a change
	for (const p of prePaths) {
		if (!postSet.has(p)) {
			touched.push(p);
			alsoTouchedBefore.push(p);
		}
	}
	// HEAD moved during the task: the diff between the two HEADs is its work too
	if (repo && pre.preSha && post.preSha && pre.preSha !== post.preSha) {
		for (const line of (runGit(repo, ["diff", "--name-only", pre.preSha, post.preSha]) ?? "").split("\n")) {
			const p = line.trim();
			if (!p) continue;
			committed.push(p);
			if (!touchedSet().has(p)) {
				touched.push(p);
				alsoTouchedBefore.push(p);
			}
		}
	}
	// line counts (tier A): git-derived, per path, after the classification above
	const numstat: TaskNumstat[] = [];
	const unattributable: string[] = [];
	if (repo && pre.preSha && post.preSha && touched.length > 0) {
		const committedSet = new Set(committed);
		const alsoSet = new Set(alsoTouchedBefore);
		const untrackedPost = new Set(post.untrackedFiles);
		const moved = pre.preSha !== post.preSha ? ([pre.preSha, post.preSha] as [string, string]) : null;
		for (const p of touched.slice(0, 200)) {
			// a mid-task commit is attributable even for a path that was dirty at
			// start: both shas exist, so a real pre-image does too
			const base = committedSet.has(p) ? moved : null;
			if (!base && alsoSet.has(p)) {
				unattributable.push(p);
				continue;
			}
			const untracked = untrackedPost.has(p);
			const c = numstatForPath(repo, p, base, untracked);
			numstat.push({ path: p, added: c.added, deleted: c.deleted, untracked });
		}
		for (const p of alsoTouchedBefore) {
			if (!committedSet.has(p) && !unattributable.includes(p)) unattributable.push(p);
		}
	}
	return {
		touched,
		alsoTouchedBefore,
		untouchedCarryover,
		committed,
		preDirtyCount: pre.changedFiles.length,
		unverified,
		numstat,
		unattributable,
	};
}

/**
 * Aggregate a delta's numstat into the recordable `landed` facts. Paths with a
 * null count are counted in `unmeasurable` and excluded from the sums (they are
 * not "0 lines"); `unattributable` paths are never summed at all.
 */
export function landedFromDelta(d: TaskFileDelta): TaskLanded {
	const out: TaskLanded = { added: 0, deleted: 0, files: 0 };
	for (const n of d.numstat) {
		if (n.added === null || n.deleted === null) {
			out.unmeasurable = (out.unmeasurable ?? 0) + 1;
			continue;
		}
		out.added += n.added;
		out.deleted += n.deleted;
		out.files += 1;
	}
	if (d.unattributable.length > 0) out.unattributable = d.unattributable.slice(0, 50);
	return out;
}

/**
 * One-line, git-derived rendering of what a task landed: `landed: +41 −3 in 2
 * files (+ 1 file unattributable: dirty at task start, no pre-image)`. Empty
 * string when the task has no landed record (no git, or a pre-numstat plan) —
 * callers then print nothing, letting `changedFilesSummary` carry the message.
 */
export function landedSummary(t: { landed?: TaskLanded }, compact = false): string {
	const l = t.landed;
	if (!l) return "";
	const noun = (n: number) => `${n} file${n === 1 ? "" : "s"}`;
	if (l.files === 0 && !l.unmeasurable && !l.unattributable?.length) return compact ? "landed nothing" : "landed: nothing (+0 −0)";
	let s = compact ? `landed +${l.added} −${l.deleted} in ${noun(l.files)}` : `landed: +${l.added} −${l.deleted} in ${noun(l.files)}`;
	if (l.unattributable?.length) s += ` (+ ${noun(l.unattributable.length)} unattributable${compact ? ": dirty at task start" : ": dirty at task start, no pre-image"})`;
	if (l.unmeasurable) s += ` (${noun(l.unmeasurable)} binary/unmeasurable)`;
	return s;
}

/**
 * One-line, conductor-facing rendering of a task's `changedFiles` (the honest
 * replacement for a bare "none", which is what a dirty-baseline task used to
 * print). Used by the dispatch result, the plan doc and the overlay.
 */
export function changedFilesSummary(t: { changedFiles?: string[]; preDirtyCount?: number; changedFilesUnverified?: boolean }): string {
	const files = t.changedFiles ?? [];
	const preDirty = t.preDirtyCount ?? 0;
	const suffix = t.changedFilesUnverified ? " (unverified: content comparison unavailable)" : "";
	if (files.length > 0) {
		const also = preDirty > 0 ? ` (${files.length} this task; ${preDirty} path(s) were already dirty at task start)` : "";
		return `${files.join(", ")}${also}${suffix}`;
	}
	if (preDirty > 0) {
		return t.changedFilesUnverified
			? `unknown — baseline was already dirty (${preDirty} path(s)) and content comparison was unavailable: verify with git status/diff`
			: `none by this task (${preDirty} path(s) were already dirty at task start, left untouched)`;
	}
	return `none${suffix}`;
}

/**
 * Cap a git diffstat at `maxLines` lines and `maxBytes` bytes (whichever hits
 * first), appending a "… N more line(s) omitted" marker line when truncated.
 */
export function capDiffstat(text: string, maxLines = 30, maxBytes = 4096): string {
	const lines = text.split("\n");
	let out = lines.slice(0, maxLines).join("\n");
	if (Buffer.byteLength(out, "utf8") > maxBytes) {
		// never truncate mid-line: drop to the last complete line
		let cut = out.slice(0, maxBytes);
		while (Buffer.byteLength(cut, "utf8") > maxBytes) cut = cut.slice(0, -1);
		const nl = cut.lastIndexOf("\n");
		out = nl >= 0 ? cut.slice(0, nl) : "";
	}
	const kept = out === "" ? 0 : out.split("\n").length;
	const omitted = lines.length - kept;
	if (omitted > 0) {
		out = out ? `${out}\n  … ${omitted} more line(s) omitted` : `  … ${omitted} more line(s) omitted`;
	}
	return out;
}

/** git status block for the WORKING STATE preamble (porcelain + short diffstat). */
export function gitStatusBlock(repo: string): string {
	const state = recordGitState(repo);
	if (!state.isGit || !state.dirty) return "";
	const diffstat = runGit(repo, ["diff", "--stat", "HEAD"]);
	const parts = ["git status --porcelain:", ...state.statusLines.map((l) => `  ${l}`)];
	if (diffstat?.trim()) {
		const capped = capDiffstat(diffstat.trim());
		const indented = capped.split("\n").map((l) => (l.startsWith("  …") ? l : `  ${l}`));
		parts.push("git diff --stat:", ...indented);
	}
	return parts.join("\n");
}

/**
 * The plan's cumulative working-tree delta vs its baseline sha, for the
 * `cumulative.diff` / `cumulative.stat.txt` artifacts. An
 * independent verifier otherwise has to re-derive which change belongs to which task
 * from raw git — re-derivation that repeatedly burned whole verification runs.
 *
 * Read-only (porcelain + diff, no stash, no index writes — AGENTS.md), and honest
 * about its limits: `git diff <base>` covers tracked content only, so untracked
 * paths are listed by name in the stat artifact and never silently absent.
 * The diff is capped middle-out (`capToBytes`) so a huge plan cannot bloat a
 * verifier's context past its ceiling; the stat file records whether that happened.
 */
export function cumulativeState(
	repo: string,
	baseSha: string,
	capBytes: number,
): { diff: string; stat: string; untracked: string[]; files: string[]; truncated: boolean; removedBytes: number } | null {
	if (!baseSha) return null;
	if (runGit(repo, ["rev-parse", "--is-inside-work-tree"]) !== "true\n") return null;
	if (runGit(repo, ["cat-file", "-e", `${baseSha}^{commit}`]) === null) return null;
	const rawDiff = runGit(repo, ["diff", "--no-ext-diff", baseSha]) ?? "";
	const [diff, removedBytes] = capToBytes(rawDiff, capBytes);
	const statRaw = runGit(repo, ["diff", "--stat", baseSha]) ?? "";
	// every path the (uncapped) diff touches — the caller marks which of these survive
	// the cap, so a truncated artifact can say WHICH files it does not cover
	const filesRaw = runGit(repo, ["diff", "--name-only", baseSha]) ?? "";
	const files = filesRaw
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	const porcelain = runGit(repo, ["status", "--porcelain", "-uall"]) ?? "";
	const untracked = porcelain
		.split("\n")
		.filter((l) => l.startsWith("??"))
		.map((l) => l.slice(3).trim())
		.filter(Boolean);
	return {
		diff,
		stat: statRaw.trim(),
		untracked,
		files,
		truncated: removedBytes > 0,
		removedBytes,
	};
}
