/**
 * PiDelegation — prompt assembly (DESIGN.md §6.2, §7.3).
 */

import type { DelegationConfig } from "./types.ts";

/** Report format block (shared by mission, system protocol, and fallback logic). */
export const REPORT_FORMAT = `### Digest
- (≤5 short bullets; ≤1.5KB — the only part your supervisor reads)
## Summary
(what was done, why)
## Files Changed
(path — one-line what/why, or "None")
## Verification
(checks you ran on the touched files and their results, or "None")
## Open Issues / Needs Decision
(items requiring the author's judgment, or "None")`;

/**
 * Worker requirement bullets — SINGLE SOURCE (AUDIT U7/P8): rendered verbatim
 * in BOTH the system protocol and the mission's REQUIREMENTS block so the two
 * copies can never drift. The report FORMAT deliberately stays in both (recency
 * helps local models; DESIGN.md §13.6) — only the requirement bullets are shared.
 */
export const WORKER_REQUIREMENTS: string[] = [
	"- Work autonomously until the mission's acceptance criteria are met, or you cannot proceed well.",
	"- Stay strictly within the mission's scope. Do not start tangential work.",
	"- Do NOT commit to git. Do NOT create files outside the mission's scope (temp files go in /tmp).",
	"- Verify your work where feasible (run the repo's own checks on the files you touched, compile, etc.).",
	"- If the work is larger than you can finish well, stop cleanly and report exactly what remains.",
	"- Keep your context lean: read only the files the mission needs.",
];

/**
 * Worker protocol, passed via --append-system-prompt (~15 lines, DESIGN.md §7.3).
 */
export function workerProtocol(cfg: DelegationConfig): string {
	return `You are a focused delegation worker with ONE narrow mission (stated in the user message).
${WORKER_REQUIREMENTS.join("\n")}
- Context budget: your hard context ceiling is ~${Math.round(cfg.contextBudgetTokens / 1000)}k tokens — the executor will nudge you once at 75% of it and gracefully stop you above it. Past the 75% mark, do not start new large file reads — wrap up cleanly: finish what you are mid-way through and write your final report rather than starting anything new.
- Your FINAL message must be EXACTLY the report below, nothing else (full report ≤ ${Math.round(cfg.reportCapBytes / 1024)}KB):

${REPORT_FORMAT}`;
}

/**
 * Resume preamble line (AUDIT U15): per-status phrasing — "failed/
 * interrupted/cancelled" read fine as adjectives, but "done" (over-budget
 * resume) does not, so each resumable status gets its own sentence.
 */
export function resumePreambleLine(id: string, status: string, overTurns = false): string {
	switch (status) {
		case "failed":
			return `- This continues task ${id} (previous status: failed). It stopped before finishing — continue where it left off.`;
		case "cancelled":
			return `- This continues task ${id} (previous status: cancelled). It was cancelled mid-work — continue where it left off.`;
		case "done":
			if (overTurns) {
				return `- This continues task ${id} (previous status: done, over turns — the turn budget ran out). It stopped at the turn cap with a handoff report, so its work may be incomplete — continue where it left off; you get a fresh turn budget.`;
			}
			return `- This continues task ${id} (previous status: done, over budget). It finished but ran past the context budget, so its work may be incomplete — continue where it left off.`;
		default:
			return `- This continues task ${id} (previous status: ${status}). It was interrupted mid-work — continue where it left off.`;
	}
}

export interface AttachedReport {
	taskId: string;
	title: string;
	content: string;
}

export interface WorkingState {
	/** Present when resuming a failed/interrupted/cancelled/done-over-budget task. */
	resumedTaskId?: string;
	resumedTaskStatus?: string;
	partialReport?: string;
	/**
	 * True when the resumed task's worker session file exists (checked at resume
	 * time) and the new worker reuses it, so its history is actually restored.
	 * When false the worker gets a clean session and must treat the resume as a
	 * fresh re-run (the partial report is its only memory).
	 */
	sessionRestored?: boolean;
	/** git status --porcelain + short diffstat of uncommitted changes (may be ""). */
	gitState?: string;
	/** Present when the resumed task is done + overTurns (turn cap hit with valid handoff report). */
	resumedTaskOverTurns?: boolean;
}

/** Assemble the worker's user message (DESIGN.md §7.3). */
export function buildMissionPrompt(opts: {
	taskId: string;
	title: string;
	mission: string;
	attachedReports?: AttachedReport[];
	workingState?: WorkingState;
	/** Report size cap in bytes rendered into the report-format instruction (default 8192). */
	reportCapBytes?: number;
	/** Plan-of-record + prior-report paths (paths only — the worker reads files itself). */
	planContext?: { planDocPath?: string; priorReportPaths?: string[] };
}): string {
	const parts: string[] = [];
	parts.push(`Task ${opts.taskId}: ${opts.title}`);
	parts.push(`\nMISSION\n${opts.mission.trim()}`);

	if (opts.attachedReports && opts.attachedReports.length > 0) {
		const blocks = opts.attachedReports.map(
			(r) => `## Report ${r.taskId}: ${r.title}\n${r.content.trim()}`,
		);
		parts.push(`\nCONTEXT FROM PRIOR TASKS\n${blocks.join("\n\n")}`);
	}

	const ws = opts.workingState;
	if (ws && (ws.resumedTaskId || ws.gitState)) {
		const lines: string[] = [];
		if (ws.resumedTaskId) {
			lines.push(resumePreambleLine(ws.resumedTaskId, ws.resumedTaskStatus ?? "interrupted", ws.resumedTaskOverTurns === true));
			if (ws.partialReport?.trim()) {
				lines.push(`- Its last output before stopping:\n${ws.partialReport.trim()}`);
			}
			if (ws.sessionRestored) {
				lines.push("- Its session history is restored: do not repeat work it already did.");
			} else {
				lines.push("- No saved worker session was found — treat this as a fresh re-run; the partial output above is your only memory of prior work.");
			}
		}
		if (ws.gitState?.trim()) {
			lines.push("- The repo has uncommitted changes (possibly from that task):\n" + ws.gitState.trim());
		}
		parts.push(`\nWORKING STATE\n${lines.join("\n")}`);
	}

	const pc = opts.planContext;
	if (pc && (pc.planDocPath || (pc.priorReportPaths && pc.priorReportPaths.length > 0))) {
		const lines: string[] = [];
		if (pc.planDocPath) lines.push(`Plan of record: ${pc.planDocPath} — read for context.`);
		if (pc.priorReportPaths && pc.priorReportPaths.length > 0)
			lines.push(
				`Prior task reports: ${pc.priorReportPaths.join(", ")} — attach-reports content was inlined above; read further detail from these files.`,
			);
		parts.push(`\nPLAN OF RECORD\n${lines.join("\n")}`);
	}

	parts.push(`\nREQUIREMENTS
${WORKER_REQUIREMENTS.join("\n")}
- End with your final report in EXACTLY this format (full report ≤ ${Math.round((opts.reportCapBytes ?? 8192) / 1024)}KB):
${REPORT_FORMAT}`);

	return parts.join("\n");
}

/** Cap content to a byte budget; returns [content, truncatedBytes].
 * Truncated output carries an in-text marker (AUDIT U8) so an LLM reader can
 * never mistake a partial report/digest for a complete one. */
export function capToBytes(text: string, maxBytes: number): [string, number] {
	const buf = Buffer.from(text, "utf8");
	if (buf.byteLength <= maxBytes) return [text, 0];
	let cut = text.slice(0, maxBytes);
	while (Buffer.byteLength(cut, "utf8") > maxBytes) cut = cut.slice(0, -1);
	const removed = buf.byteLength - Buffer.byteLength(cut, "utf8");
	return [`${cut}\n… [truncated: ${removed} bytes removed]`, removed];
}
