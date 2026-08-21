/**
 * PiDelegation — worker runner (DESIGN.md §7).
 *
 * Spawns one `pi -p --mode json --session <file>` per task (cwd = plan repo),
 * parses the JSONL event stream defensively, enforces the context watchdog,
 * turn cap and loop detector, and extracts the mandated report.
 *
 * The transport is behind an interface (JsonTransport today) so v1.1 can swap
 * in an `--mode rpc` transport without touching the rest of the extension.
 */

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DelegationConfig, FailureReason, Usage } from "./types.ts";
import { EMPTY_USAGE } from "./types.ts";
import { capToBytes } from "./prompts.ts";

// ---------------------------------------------------------------- invocation

/** Same technique as the bundled subagent example: works for global npm installs, bun, etc. */
export function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtualScript = currentScript?.startsWith("/$bunfs/root/");
	if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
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
 * Transport interface (DESIGN.md §7.1). v1.1 replaces JsonTransport with an
 * RPC transport for mid-task steering + graceful abort.
 */
export interface WorkerTransport {
	start(onEvent: (ev: WorkerEvent) => void, onExit: (info: { code: number | null; stderr: string }) => void): void;
	abort(): void;
	readonly running: boolean;
}

interface JsonTransportOpts {
	cwd: string;
	sessionPath: string;
	name: string;
	model?: string;
	thinking?: string;
	systemAppend?: string; // written to a temp file, passed via --append-system-prompt
	missionPrompt: string;
}

class JsonTransport implements WorkerTransport {
	private proc: ChildProcess | null = null;
	private killTimer: NodeJS.Timeout | null = null;
	private stderr = "";
	running = false;

	constructor(private opts: JsonTransportOpts) {}

	start(onEvent: (ev: WorkerEvent) => void, onExit: (info: { code: number | null; stderr: string }) => void): void {
		const o = this.opts;

		const args: string[] = [
			"--mode",
			"json",
			"-p",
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
			tmpSystemFile = path.join(
				fs.mkdtempSync(path.join(os.tmpdir(), "pideleg-")),
				"worker-protocol.md",
			);
			fs.writeFileSync(tmpSystemFile, o.systemAppend, { encoding: "utf8", mode: 0o600 });
			args.push("--append-system-prompt", tmpSystemFile);
		}
		args.push(o.missionPrompt);

		const invocation = getPiInvocation(args);
		let buffer = "";
		let exited = false;

		const finish = (code: number | null) => {
			if (exited) return;
			exited = true;
			this.running = false;
			if (tmpSystemFile) fs.rmSync(path.dirname(tmpSystemFile), { recursive: true, force: true });
			onExit({ code, stderr: this.stderr.slice(-4000) });
		};

		const processLine = (line: string) => {
			if (!line.trim()) return;
			let ev: any;
			try {
				ev = JSON.parse(line);
			} catch {
				return; // defensive: ignore non-JSON lines (e.g. stray warnings)
			}
			switch (ev?.type) {
				case "session":
					onEvent({ type: "session", sessionId: ev.id });
					break;
				case "message_update": {
					const inner = ev.assistantMessageEvent;
					const usage: Usage & { totalTokens: number } | undefined =
						ev.usage && typeof ev.usage.totalTokens === "number"
							? {
									input: ev.usage.input ?? 0,
									output: ev.usage.output ?? 0,
									cacheRead: ev.usage.cacheRead ?? 0,
									cacheWrite: ev.usage.cacheWrite ?? 0,
									totalTokens: ev.usage.totalTokens,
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
				case "tool_execution_start":
					onEvent({
						type: "tool_start",
						toolName: ev.toolName,
						toolArgs: ev.args,
						text: summarizeToolCall(ev.toolName, ev.args),
					});
					break;
				case "tool_execution_end":
					onEvent({
						type: "tool_end",
						toolName: ev.toolName,
						toolIsError: !!ev.isError,
						text: `→ ${ev.toolName} ${ev.isError ? "(error)" : "(ok)"}`,
					});
					break;
				// all other event types: ignored by design (defensive parsing)
			}
		};

		this.proc = spawn(invocation.command, invocation.args, {
			cwd: o.cwd,
			shell: false,
			stdio: ["ignore", "pipe", "pipe"],
		});
		this.running = true;

		this.proc.stdout?.on("data", (data: Buffer) => {
			buffer += data.toString();
			const lines = buffer.split("\n");
			buffer = lines.pop() ?? "";
			for (const line of lines) processLine(line);
		});
		this.proc.stderr?.on("data", (data: Buffer) => {
			this.stderr += data.toString();
		});
		this.proc.on("error", (err) => {
			this.stderr += `\nspawn error: ${err.message}`;
			finish(null);
		});
		this.proc.on("close", (code) => {
			if (buffer.trim()) processLine(buffer);
			finish(code);
		});
	}

	abort(): void {
		const proc = this.proc;
		if (!proc || !this.running) return;
		try {
			proc.kill("SIGTERM");
		} catch {
			/* already dead */
		}
		this.killTimer = setTimeout(() => {
			try {
				if (this.running) proc.kill("SIGKILL");
			} catch {
				/* already dead */
			}
		}, 5000);
		this.killTimer.unref?.();
	}
}

// ---------------------------------------------------------------- helpers

/**
 * Parse a worker `message_end` JSONL event into a `turn` WorkerEvent.
 * Every assistant message counts as exactly one turn, independent of whether
 * the provider reported usage; `usage` is attached only when a numeric
 * totalTokens is present. Returns null for non-assistant messages.
 */
export function parseMessageEnd(ev: any): WorkerEvent | null {
	const msg = ev?.message;
	if (!msg || msg.role !== "assistant") return null;
	const msgText = Array.isArray(msg.content)
		? (msg.content as { type?: string; text?: string }[])
				.filter((c) => c?.type === "text")
				.map((c) => c.text ?? "")
				.join("")
		: "";
	const out: WorkerEvent = { type: "turn", turns: 1, finalText: msgText };
	if (msg.usage && typeof msg.usage.totalTokens === "number") {
		out.usage = {
			input: msg.usage.input ?? 0,
			output: msg.usage.output ?? 0,
			cacheRead: msg.usage.cacheRead ?? 0,
			cacheWrite: msg.usage.cacheWrite ?? 0,
			totalTokens: msg.usage.totalTokens,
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

/** Stable signature for loop detection: toolName + args with sorted keys. */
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
	/** Live tail line (throttled ~1s) + per-event line. */
	onUpdate?: (line: string) => void;
	/** Live telemetry (throttled ~1s): current peak context + turn count. */
	onStats?: (stats: { peakContextTokens: number; turns: number }) => void;
	/** Optional transport override (tests / future RPC). */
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
	stderrTail: string;
	sessionId?: string;
}

/**
 * Run one worker to completion. Resolves (never rejects) with a WorkerResult;
 * `failureReason` is null on clean completion.
 */
export async function runWorker(opts: RunWorkerOptions): Promise<WorkerResult> {
	const cfg = opts.config;
	// M6-pre.1: model/thinking are resolved upstream (resolveWorkerModel); opts carry the final values.
	const model = opts.model;
	const thinking = opts.thinking;

	const transport: WorkerTransport =
		opts.transport ??
		new JsonTransport({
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
	let userAborted = false;
	let tailText = ""; // current assistant message text (live)
	let lastAssistantText = "";
	let loopSig: string | null = null;
	let loopCount = 0;
	let loopWarned = false;
	let lastUpdate = 0;
	let lastStats = 0;

	const emit = (line: string) => {
		const now = Date.now();
		if (now - lastUpdate >= 1000 || line.startsWith("→")) {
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
			// context watchdog
			if (ev.usage.totalTokens > cfg.contextBudgetTokens) {
				abortFor("context_budget_exceeded");
			}
		}
		switch (ev.type) {
			case "text_delta":
				tailText += ev.text ?? "";
				emit(tailText.slice(-200).replace(/\n+/g, " ⏎ ").trimEnd());
				break;
			case "thinking_delta":
				emit(`… thinking`);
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
				if (ev.finalText !== undefined && ev.finalText.trim()) lastAssistantText = ev.finalText;
				if (ev.usage) {
					result.usage.input += ev.usage.input;
					result.usage.output += ev.usage.output;
					result.usage.cacheRead += ev.usage.cacheRead;
					result.usage.cacheWrite += ev.usage.cacheWrite;
				}
				tailText = "";
				emitStats();
				if (result.turns > cfg.maxTurns) {
					abortFor("max_turns");
				}
				break;
			}
		}
	};

	await new Promise<void>((resolve) => {
		transport.start(
			handleEvent,
			({ code, stderr }) => {
				result.exitCode = code;
				result.stderrTail = stderr.slice(-2000);
				resolve();
			},
		);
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

// ---------------------------------------------------------------- git state (DESIGN.md §10)

export interface GitState {
	isGit: boolean;
	preSha?: string;
	dirty: boolean;
	/** porcelain lines, capped. */
	statusLines: string[];
	changedFiles: string[];
}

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

export function recordGitState(repo: string, maxLines = 50): GitState {
	const top = runGit(repo, ["rev-parse", "--is-inside-work-tree"]);
	if (top !== "true\n") {
		return { isGit: false, dirty: false, statusLines: [], changedFiles: [] };
	}
	const sha = runGit(repo, ["rev-parse", "HEAD"])?.trim();
	const porcelain = runGit(repo, ["status", "--porcelain=v1"]) ?? "";
	const lines = porcelain.split("\n").filter(Boolean);
	return {
		isGit: true,
		preSha: sha,
		dirty: lines.length > 0,
		statusLines: lines.slice(0, maxLines),
		changedFiles: lines
			.map((l) => (l.length >= 4 ? l.slice(3) : l))
			.slice(0, 200),
	};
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

/**
 * Cap a git diffstat at `maxLines` lines and `maxBytes` bytes (whichever hits
 * first), appending a "… N more line(s) omitted" marker line when truncated.
 */
export function capDiffstat(
	text: string,
	maxLines = 30,
	maxBytes = 4096,
): string {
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
