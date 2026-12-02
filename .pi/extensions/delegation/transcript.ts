/**
 * PiDelegation — worker session transcript reader (DESIGN.md §7).
 *
 * Converts a headless worker's session.jsonl (append-only JSONL) into plain
 * text display lines for the UI: one line per logical unit (thinking block,
 * text line, tool call, one-line tool result, bash execution, custom display
 * message). Pure — no ANSI, no wrapping, no width input; the caller wraps.
 * Reads defensively: the worker may still be appending, so unparseable lines
 * and unknown entry types are silently dropped and a missing file yields [].
 */

import * as fs from "node:fs";
import { isJsonObject, summarizeToolCall } from "./worker.ts";

export interface TranscriptOptions {
	/** Max chars kept from a tool-result body (default 120). */
	maxResultChars?: number;
	/**
	 * Collapse each thinking block to a single `◆ thinking (N lines)` marker
	 * instead of one `◆ ` line per thinking line (long thinking blocks can
	 * dwarf the actual work lines in the live view).
	 */
	collapseThinking?: boolean;
}

/** First non-empty line of a message's text content, or "". */
function firstTextLine(content: unknown): string {
	if (!Array.isArray(content)) return "";
	for (const block of content) {
		if (block?.type !== "text") continue;
		for (const line of String(block.text ?? "").split("\n")) {
			const t = line.trim();
			if (t) return t;
		}
	}
	return "";
}

/** `  ✓/✗ <toolName>: <first line>` truncated to maxResultChars. */
function toolResultLine(msg: unknown, maxResultChars: number): string {
	// session.jsonl is worker-written: read only through the record guard, so a
	// non-object message yields the same undefined fields the old `any` read gave
	const m = isJsonObject(msg) ? msg : {};
	const mark = m.isError ? "✗" : "✓";
	const name = String(m.toolName ?? "tool");
	const body = firstTextLine(m.content);
	const shown = body.length > maxResultChars ? body.slice(0, maxResultChars) + "…" : body;
	return `  ${mark} ${name}: ${shown}`.trimEnd();
}

/**
 * Read a worker session.jsonl and return its conversation as plain display
 * lines in file order. Never throws; missing/unreadable file → [].
 *
 * Skipped: session header, session_info, model_change, thinking_level_change,
 * branch entries, user messages (mission shown elsewhere), custom messages
 * with display !== true, unknown entry types, unparseable lines.
 */
export function transcriptLines(sessionPath: string, opts?: TranscriptOptions): string[] {
	const maxResultChars = opts?.maxResultChars ?? 120;
	let raw: string;
	try {
		raw = fs.readFileSync(sessionPath, "utf8");
	} catch {
		return [];
	}
	const lines: string[] = [];
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			continue; // defensive: trailing partial line while worker appends
		}
		// same drop-set as the old `!entry || typeof entry !== "object" ||
		// entry.type !== "message" || !entry.message` guard: a non-object message
		// has no `.role`, so it hit the switch default and emitted nothing anyway
		if (!isJsonObject(entry) || entry.type !== "message" || !isJsonObject(entry.message)) continue;
		const m = entry.message;
		const role = typeof m.role === "string" ? m.role : "";
		switch (role) {
			case "assistant": {
				const blocks = Array.isArray(m.content) ? m.content : [];
				for (const b of blocks) {
					if (b?.type === "thinking") {
						const t = String(b.thinking ?? "").split("\n");
						if (opts?.collapseThinking) {
							const n = t.filter((l) => l.trim()).length;
							if (n > 0) lines.push(`◆ thinking (${n} line${n === 1 ? "" : "s"})`);
						} else {
							for (const l of t) {
								if (l.trim()) lines.push(`◆ ${l}`);
							}
						}
					} else if (b?.type === "text") {
						for (const t of String(b.text ?? "").split("\n")) lines.push(t);
					} else if (b?.type === "toolCall") {
						// summarizeToolCall already emits its `→ ` prefix
						lines.push(summarizeToolCall(String(b.name ?? "tool"), b.arguments ?? b.args ?? null));
					}
					// image blocks etc.: ignored
				}
				break;
			}
			case "toolResult":
				lines.push(toolResultLine(m, maxResultChars));
				break;
			case "bashExecution": {
				const cmd = String(m.command ?? "")
					.replace(/\s+/g, " ")
					.trim()
					.slice(0, 120);
				const exit = m.exitCode;
				lines.push(`→ $ ${cmd}${typeof exit === "number" ? ` (exit ${exit})` : ""}`);
				break;
			}
			case "custom": {
				if (m.display !== true) break;
				const text =
					typeof m.content === "string"
						? m.content
						: Array.isArray(m.content)
							? m.content
									.filter((c: { type?: unknown; text?: unknown }) => c?.type === "text")
									.map((c: { type?: unknown; text?: unknown }) => String(c?.text ?? ""))
									.join("")
							: "";
				for (const t of text.split("\n")) lines.push(t);
				break;
			}
			default:
				// user, branchSummary, compactionSummary, unknown roles: skipped
				break;
		}
	}
	return lines;
}
