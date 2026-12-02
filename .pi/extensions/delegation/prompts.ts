/**
 * PiDelegation — prompt assembly (DESIGN.md §6.2, §7.3).
 */

import type { DelegationConfig } from "./types.ts";

/**
 * Report format block (shared by mission, system protocol, and fallback logic).
 * SINGLE SOURCE: rendered verbatim in BOTH `workerProtocol()` and the mission's
 * REQUIREMENTS block — do not fork a second copy of this text.
 *
 * TWO POSITIONS ARE LOAD-BEARING, not styling (DESIGN.md §6.2):
 * 1. The digest's LAST bullet is the mandated `caveat:` line, and the report's
 *    LAST section is `## Caveats / could not verify`. Both digests and full
 *    reports are capped **middle-out** by `capToBytes` (below): head ~70% plus a
 *    protected tail ~30%, so the cut lands in the MIDDLE and the tail survives.
 * 2. Therefore the *mandate* is what makes uncertainty present and the *last
 *    position* is what makes it survive a cap hit. Rationale for protecting the
 *    tail is documented on `capToBytes`: three reports in one real plan arrived
 *    byte-identical at the 8 KB cap, each minus its Needs Decision section.
 * A real run overturned two audit claims whose caveats existed only deep inside
 * reports nobody read until adjudication — the digest is the supervision surface,
 * so uncertainty has to be REQUIRED there, and required LAST.
 * Do not "tidy" the ordering of either block.
 */
export const REPORT_FORMAT = `### Digest
- (≤5 short bullets; ≤1.5KB — the only part your supervisor reads; the caveat bullet is one of those ≤5, not an addition to them)
- ...
- caveat: <what you did not verify / could not check / what contradicts your claim> — or 'caveat: none'
## Summary
(what was done, why)
## Files Changed
(path — one-line what/why, or "None")
## Verification
(checks you ran on the touched files and their results, or "None")
## Open Issues / Needs Decision
(items requiring the author's judgment, or "None")
## Caveats / could not verify
(what you did not check, what you could not check, what would change your verdict — or "None")`;

/**
 * Worker requirement bullets — SINGLE SOURCE: rendered verbatim
 * in BOTH the system protocol and the mission's REQUIREMENTS block so the two
 * copies can never drift. The report FORMAT deliberately stays in both (recency
 * helps local models; DESIGN.md §12.6) — only the requirement bullets are shared.
 */
export const WORKER_REQUIREMENTS: string[] = [
	"- Work autonomously until the mission's acceptance criteria are met, or you cannot proceed well.",
	"- Stay strictly within the mission's scope. Do not start tangential work.",
	"- Do NOT commit to git. Do NOT create files outside the mission's scope. Anything later work must read goes in the ARTIFACT DIR named in the mission (it is durable); throwaway scratch alone goes in /tmp — /tmp is NOT durable.",
	"- Verify your work where feasible (run the repo's own checks on the files you touched, compile, etc.).",
	"- If the work is larger than you can finish well, stop cleanly and report exactly what remains.",
	"- Keep your context lean: read only the files the mission needs.",
];

/**
 * Worker protocol, passed via --append-system-prompt (24 lines with the default caps: the
 * 6 shared requirement bullets, the budget/final-message lines, and the 14-line
 * REPORT_FORMAT; DESIGN.md §7.3's "~15 lines" describes the older, shorter copy — the code
 * here is authoritative, and the count moves only if REQUIREMENTS or REPORT_FORMAT changes).
 */
export function workerProtocol(cfg: DelegationConfig): string {
	return `You are a focused delegation worker with ONE narrow mission (stated in the user message).
${WORKER_REQUIREMENTS.join("\n")}
- Context budget: your hard context ceiling is ~${Math.round(cfg.contextBudgetTokens / 1000)}k tokens — the executor will nudge you once at 75% of it and gracefully stop you above it. Past the 75% mark, do not start new large file reads — wrap up cleanly: finish what you are mid-way through and write your final report rather than starting anything new.
- Your FINAL message must be EXACTLY the report below, nothing else (full report ≤ ${Math.round(cfg.reportCapBytes / 1024)}KB):

${REPORT_FORMAT}`;
}

/**
 * Resume preamble line: per-status phrasing — "failed/
 * interrupted/cancelled" read fine as adjectives, but "done" (over-budget
 * resume) does not, so each resumable status gets its own sentence.
 */
export function resumePreambleLine(id: string, status: string, overTurns = false, reportMissing = false): string {
	if (reportMissing) {
		// the honest variant: this resume has NO report to pick up, so the first job
		// is re-establishing state — never imply a handoff exists
		return `- This continues task ${id} (previous status: ${status}). It was CUT OFF at its budget and wrote NO report — assume nothing about what it finished: first re-establish state from the repo (git status/diff, the files named in the mission), then continue where the work actually stopped. You get a fresh budget.`;
	}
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
	/** True when the resumed task ended with NO report at all (cut off at a cap). */
	resumedTaskReportMissing?: boolean;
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
	planContext?: { planDocPath?: string; priorReportPaths?: string[] /** Durable per-task artifact dir (absolute); see DESIGN.md §7.4. */; artifactDir?: string };
	/**
	 * Plan-lifetime standing rules (`Plan.notes`, set by the conductor via `set_plan_notes`;
	 * DESIGN.md §6.1, §7.3). Rendered as a labelled block ABOVE `MISSION` and capped
	 * middle-out at `STANDING_RULES_INJECT_MAX_BYTES` — the worker sees the plan's execution
	 * constraints before its
	 * own task text, and the label says out loud that they do not change the acceptance
	 * criteria below. Absent/blank → no block (a plan that never used the feature composes an
	 * unchanged mission).
	 */
	standingRules?: string;
}): string {
	const parts: string[] = [];
	parts.push(`Task ${opts.taskId}: ${opts.title}`);
	// FIRST block after the task line, before MISSION: these rules are plan-lifetime, so putting
	// them under the mission heading would read as task scope (they are also the last thing to
	// survive a cap — see capToBytes' middle-out rationale).
	if (opts.standingRules?.trim()) {
		const [rules] = capToBytes(opts.standingRules.trim(), STANDING_RULES_INJECT_MAX_BYTES);
		parts.push(`\nSTANDING RULES (plan-lifetime constraints — they apply to this task in addition to the mission; they do not change the acceptance criteria below)\n${rules}`);
	}
	parts.push(`\nMISSION\n${opts.mission.trim()}`);

	if (opts.attachedReports && opts.attachedReports.length > 0) {
		const blocks = opts.attachedReports.map((r) => `## Report ${r.taskId}: ${r.title}\n${r.content.trim()}`);
		parts.push(`\nCONTEXT FROM PRIOR TASKS\n${blocks.join("\n\n")}`);
	}

	const ws = opts.workingState;
	if (ws && (ws.resumedTaskId || ws.gitState)) {
		const lines: string[] = [];
		if (ws.resumedTaskId) {
			lines.push(resumePreambleLine(ws.resumedTaskId, ws.resumedTaskStatus ?? "interrupted", ws.resumedTaskOverTurns === true, ws.resumedTaskReportMissing === true));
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
	if (pc && (pc.planDocPath || pc.artifactDir || (pc.priorReportPaths && pc.priorReportPaths.length > 0))) {
		const lines: string[] = [];
		if (pc.planDocPath) lines.push(`Plan of record: ${pc.planDocPath} — read for context.`);
		if (pc.artifactDir)
			lines.push(
				`Artifact dir: ${pc.artifactDir} — DURABLE output goes here: any file a later task (or you, on a resume) must read belongs in this dir. Throwaway scratch alone stays in /tmp.`,
			);
		if (pc.priorReportPaths && pc.priorReportPaths.length > 0)
			lines.push(`Prior task reports: ${pc.priorReportPaths.join(", ")} — attach-reports content was inlined above; read further detail from these files.`);
		parts.push(`\nPLAN OF RECORD\n${lines.join("\n")}`);
	}

	parts.push(`\nREQUIREMENTS
${WORKER_REQUIREMENTS.join("\n")}
- End with your final report in EXACTLY this format (full report ≤ ${Math.round((opts.reportCapBytes ?? 8192) / 1024)}KB):
${REPORT_FORMAT}`);

	return parts.join("\n");
}

/**
 * Byte cap on the STANDING RULES block at INJECTION (middle-out, so the tail survives).
 * ONE definition: `buildMissionPrompt` applies it, and `index.ts` (set_plan_notes warning,
 * plan_status echo) references it so the reported cap cannot drift from the applied one.
 * Its documented relative is the WRITE cap, `PLAN_NOTES_MAX_BYTES` (index.ts, 4096) —
 * exactly 2× this, so notes that pass the write gate can still be cut at injection,
 * by design (the write cap bounds the blob; this one protects the mission).
 */
export const STANDING_RULES_INJECT_MAX_BYTES = 2048;

/**
 * Cap content to a byte budget: `[cappedText, removedBytes]`.
 *
 * Truncated output always carries an in-text marker, so an LLM reader can never
 * mistake a partial report/digest for a complete one.
 *
 * The cut is **middle-out, never head-only**. A report's LAST sections are the
 * reviewer-relevant ones — `## Open Issues / Needs Decision`, the hand-off notes
 * for the next task — and head-only capping deleted exactly those: in one real plan,
 * three reports came out byte-identical at the 8 KB cap, each minus its
 * Needs Decision section, and the plan's last task had to reconstruct that
 * content from the code. So keep roughly the first 70% (`### Digest` + Summary,
 * what a reader orients on) and the rest as the tail, cut the middle, and NAME
 * the section headings that fell in the cut so the reader knows what is missing.
 *
 * Everything in the main path is computed line-wise: a cut never splits a line (and therefore
 * never splits a multi-byte character either). The character-sliced fallbacks are the stated
 * exceptions: the head-only cut and the partial leading stretch slice by UTF-16 unit, so either
 * can strand half a surrogate pair (a lone surrogate measures 3 bytes, which is what the
 * byte-trim loop compares). The single-line branch IS code-point-walked and never splits one.
 * The tail is computed first, since
 * it is the part being protected; if the final line alone is bigger than the
 * tail's slice, it is kept whole and the head takes what is left. Two
 * degradations, both honest: when the budget is too small for a head+tail cut at
 * all it falls back to a plain head cut whose marker text is the original
 * `[truncated: N bytes removed]`; when the region
 * before the tail is smaller than the head budget (so no whole-line head can pair
 * with the tail) it keeps a partial leading stretch — one cut line is a better
 * price than losing the tail. A marker longer than its reserve degrades to the
 * short form rather than blowing the budget.
 */
export function capToBytes(text: string, maxBytes: number): [string, number] {
	const total = Buffer.byteLength(text, "utf8");
	if (total <= maxBytes) return [text, 0];
	const headOnly = (): [string, number] => {
		let cut = text.slice(0, maxBytes);
		while (Buffer.byteLength(cut, "utf8") > maxBytes) cut = cut.slice(0, -1);
		const removed = total - Buffer.byteLength(cut, "utf8");
		return [`${cut}\n… [truncated: ${removed} bytes removed]`, removed];
	};
	const reserve = Math.min(160, Math.floor(maxBytes / 3)); // room for the marker
	const keep = maxBytes - reserve;
	if (keep < 40) return headOnly();
	if (!text.includes("\n")) {
		// One long line (a mission written as a single paragraph, a minified line): still
		// middle-out — the whole point of the cap is that the END survives, and the end is
		// exactly what a head cut throws away. Cut on safe boundaries: a head that would
		// split a surrogate pair loses that half-character instead.
		const cps = Array.from(text);
		const tailBudget = keep - Math.floor(keep * 0.7);
		const headBudget = keep - tailBudget;
		// walk code points (not UTF-16 units): a cut never splits a surrogate pair
		let headEnd = 0;
		let hb = 0;
		for (const cp of cps) {
			const b = Buffer.byteLength(cp, "utf8");
			if (hb + b > headBudget) break;
			hb += b;
			headEnd++;
		}
		let tailStart = cps.length;
		let tb = 0;
		for (let i = cps.length - 1; i >= 0; i--) {
			const cp = cps[i];
			if (cp === undefined) continue; // unreachable: i is bounded by cps.length
			const b = Buffer.byteLength(cp, "utf8");
			if (tb + b > tailBudget) break;
			tb += b;
			tailStart = i;
		}
		const head = cps.slice(0, headEnd).join("");
		const tail = cps.slice(Math.max(headEnd, tailStart)).join("");
		if (head.length === 0 || tail.length === 0) return headOnly();
		const removed1 = total - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8");
		let marker1 = `… [middle truncated: ${removed1} bytes removed; the rest of this line fell in the cut]`;
		if (Buffer.byteLength(marker1, "utf8") > reserve) marker1 = `… [middle truncated: ${removed1} bytes removed]`;
		return [`${head}${marker1}${tail}`, removed1];
	}

	const lines = text.split("\n");
	const width = (n: number) => Buffer.byteLength(lines.slice(0, n).join("\n"), "utf8") + (n > 0 ? 1 : 0);
	// trailing blank lines are not worth keeping, but ride along in the tail
	let end = lines.length;
	while (end > 0 && lines[end - 1] === "") end--;

	// tail first: whole trailing lines while they fit ~30% of the kept budget,
	// with the final line always taken (it is worth more than head bytes)
	const tailBudget = keep - Math.floor(keep * 0.7);
	let take = 0;
	for (let i = end - 1; i >= 0; i--) {
		const line = lines[i];
		if (line === undefined) continue; // unreachable: i < end ≤ lines.length
		const add = Buffer.byteLength(line, "utf8") + 1;
		if (take > 0 && width(end) - width(i) + add > tailBudget) break;
		take++;
	}
	const headBudget = Math.max(20, keep - (width(end) - width(end - take)));
	let give = 0;
	for (let i = 0; i < end - take; i++) {
		const line = lines[i];
		if (line === undefined) continue; // unreachable: end - take ≤ lines.length
		const add = Buffer.byteLength(line, "utf8") + 1;
		if (give > 0 && width(give) + add > headBudget) break;
		give++;
	}
	if (take === 0 || give === 0) return headOnly(); // no tail, or no head line fits at all
	let head: string;
	if (give >= end - take) {
		// The head region (everything before the tail) is smaller than the head
		// budget, so no whole-line cut can pair it with the tail. Keep a partial
		// leading stretch + the tail — losing the tail to protect a whole line is
		// the wrong trade (this is the one case where a line may be cut).
		let cut = text.slice(0, headBudget);
		while (Buffer.byteLength(cut, "utf8") > headBudget) cut = cut.slice(0, -1);
		if (cut.length === 0) return headOnly();
		head = cut;
	} else {
		head = `${lines.slice(0, give).join("\n")}\n`;
	}
	const tail = lines.slice(end - take).join("\n") + (text.endsWith("\n") ? "\n" : "");
	const removed = total - Buffer.byteLength(head, "utf8") - Buffer.byteLength(tail, "utf8");
	const elided = lines
		.slice(give, end - take)
		.filter((l) => /^#{1,6}[ \t]+\S/.test(l))
		.filter((l) => !head.includes(l))
		.map((l) => l.replace(/^#+[ \t]*/, "").trim());
	let marker =
		`… [middle truncated: ${removed} bytes removed` +
		(elided.length > 0
			? `; ${elided.length} section(s) elided: ${elided
					.slice(0, 4)
					.map((h) => `"${h}"`)
					.join(", ")}${elided.length > 4 ? ` +${elided.length - 4} more` : ""}`
			: "; no section heading fell in the cut") +
		"]";
	if (Buffer.byteLength(marker, "utf8") > reserve) marker = `… [middle truncated: ${removed} bytes removed]`;
	return [`${head}${marker}\n${tail}`, removed];
}
