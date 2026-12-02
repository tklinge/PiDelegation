/**
 * PiDelegation — plan review cycle (DESIGN.md §5.5).
 *
 * Pure module: rendering, parsing, hashing, atomic doc writes, and the
 * session-scoped evidence store. No pi event-bus imports — the review gate in
 * index.ts is built on these primitives plus two approval channels (the /plan
 * overlay `a` key and the headless /planreview approve).
 */

import * as crypto from "node:crypto";
import * as path from "node:path";
import type { Plan, PlanReview } from "./types.ts";
import { atomicWrite } from "./plan-store.ts";

/** sha256 hex digest (doc hash for the review gate). */
export function sha256Hex(content: string): string {
	return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

// Pure string helper, for capping the outlook's mission text in the review doc (no cycle:
// prompts.ts imports config/types only).
import { capToBytes } from "./prompts.ts";

/**
 * Deterministic doc renderer (DESIGN.md §5.5): deterministic markdown for a plan created
 * from goal + outlook (no planFile). Emits a `# <goal>` heading and a
 * `## Steps` checklist so parsePlanFile can read it back. `now` is injectable
 * for deterministic tests.
 */
export function renderPlanReviewMarkdown(plan: Plan, opts?: { now?: string }): string {
	const now = opts?.now ?? new Date().toISOString();
	const lines: string[] = [];
	lines.push(`# ${plan.goal.trim()}`);
	lines.push("");
	lines.push(`Plan of record for \`${plan.id}\` — repo \`${plan.repo}\`, rendered ${now}.`);
	lines.push("");
	lines.push("## Steps");
	lines.push("");
	// The doc numbers steps, the engine numbers tasks, and they are NOT
	// the same numbering (ids come from dispatch order). Say it in the doc the human reads,
	// rather than re-deriving ids into the doc (which would re-hash an approved doc on every
	// dispatch).
	lines.push(
		"_Advisory outlook. Each step becomes an engine task whose id (`tN`) is assigned in **dispatch order**, so the numbering here is editorial and can diverge from `tN` after a scope change — refer to tasks by `tN`._",
	);
	lines.push("");
	for (const item of plan.outlook) {
		if (typeof item === "string") {
			lines.push(`- [ ] ${item.trim()}`);
			continue;
		}
		const title = (item.title ?? "").trim() || "(untitled)";
		lines.push(`- [ ] ${title}`);
		if (item.profile) lines.push(`  - profile: ${item.profile}`);
		const detail = typeof item.detail === "string" ? item.detail.trim() : "";
		if (detail) lines.push(`  - ${detail}`);
		const mission = typeof item.mission === "string" ? item.mission.replace(/\s+/g, " ").trim() : "";
		if (mission) {
			// If the plan-of-record doc does not show the task intent, the human
			// approves titles while the real intent sits unseen in plan.json. Capped at 2 KiB (the
			// doc must stay short enough for a human to approve), middle-out so the next step survives the cut.
			lines.push(`  - mission: ${capToBytes(mission, 2048)[0]}`);
		}
	}
	if (plan.outlook.length === 0) lines.push("- (no outlook yet)");
	lines.push("");
	lines.push("## Ground rules");
	lines.push("");
	lines.push("- The Steps list is the advisory outlook; the conductor dispatches workers (or does work directly) — the boxes are not checkboxes to tick.");
	lines.push("- While this plan's review is pending, dispatch_task stays gated until this document is approved (hash-checked).");
	return lines.join("\n") + "\n";
}

export interface ParsedPlanDoc {
	/** First `# ` heading; fallback: first line of a `## Context` section; else "". */
	goal: string;
	/** `- [ ]` checklist items (title + optional `profile:`/`mission:`/detail sub-lines). Empty when no checklist. */
	outlook: Array<{ title: string; profile?: string; detail?: string; mission?: string }>;
	/** sha256 hex of the full document. */
	contentHash: string;
}

/** Group 1 of a regex match, as a string. The five patterns in `parsePlanFile`
 * below all have a mandatory `(.+)`/`(.+?)` first group, so the `""` branch is
 * unreachable there — it is the total form of the read (a group that did not
 * participate has no text), and `""` is already that parser's "no goal" / "no
 * text" value. Do NOT reuse it for a pattern with an optional group. */
function firstGroup(m: RegExpMatchArray): string {
	return m[1] ?? "";
}

/** Parse a plan-of-record markdown doc (DESIGN.md §5.5). Pure — no I/O. */
export function parsePlanFile(content: string): ParsedPlanDoc {
	const lines = content.split(/\r?\n/);
	let goal = "";
	const outlook: ParsedPlanDoc["outlook"] = [];
	let current: ParsedPlanDoc["outlook"][number] | null = null;
	for (const raw of lines) {
		const line = raw.replace(/\s+$/, "");
		if (!goal) {
			const h = line.match(/^#\s+(.+?)\s*$/);
			if (h) {
				goal = firstGroup(h).trim();
				continue;
			}
		}
		const item = line.match(/^-\s*\[\s?\]\s+(.+?)\s*$/);
		if (item) {
			const text = firstGroup(item).trim();
			if (/^\(.*\)$/.test(text)) {
				current = null; // placeholder line, e.g. "(no outlook yet)"
				continue;
			}
			current = { title: text };
			outlook.push(current);
			continue;
		}
		if (/^#/.test(line)) {
			current = null; // a new section ends item enrichment
			continue;
		}
		if (current) {
			const sub = raw.trim().match(/^-\s+(.+)$/);
			if (sub) {
				const text = firstGroup(sub).trim();
				const pm = text.match(/^profile:\s*(.+)$/);
				const mm = text.match(/^mission:\s*(.+)$/);
				if (pm) current.profile = firstGroup(pm).trim();
				else if (mm)
					current.mission = firstGroup(mm).trim(); // single-line in the doc form; the tool field is free-form
				else current.detail = current.detail ? `${current.detail} ${text}` : text;
			}
		}
	}
	if (!goal) {
		const idx = lines.findIndex((l) => /^##\s+Context\s*$/i.test(l.trim()));
		if (idx >= 0) {
			for (const rest of lines.slice(idx + 1)) {
				const t = rest.trim();
				if (!t) continue;
				if (/^#/.test(t)) break;
				goal = t;
				break;
			}
		}
	}
	return { goal, outlook, contentHash: sha256Hex(content) };
}

/**
 * Write a rendered plan-of-record doc atomically under `<repo>/<docDir>/<file>`.
 * Returns the absolute path written.
 */
export function writePlanDoc(repo: string, docDir: string, file: string, content: string): string {
	const abs = path.join(repo, docDir, file);
	atomicWrite(abs, content);
	return abs;
}

/** One review lifecycle event (persisted to the session log via appendEntry). */
export interface ReviewEvidence {
	planId: string;
	/** "denied" is retained for evidence logs written by older versions. */
	event: "pending" | "approved" | "denied";
	source?: "manual";
	/**
	 * The bytes the event binds to; `null` = re-armed because the doc of record was NOT
	 * READABLE (no bytes to hash), which is a different fact from "changed" and must stay
	 * distinguishable in the log.
	 */
	contentHash?: string | null;
	feedback?: string;
	/** ISO timestamp. */
	at: string;
}

export interface EvidenceStore {
	record(entry: ReviewEvidence): void;
	latest(planId: string): ReviewEvidence | undefined;
	all(planId: string): ReviewEvidence[];
	/** Most recent approval (any plan) for a doc hash — satisfies the gate immediately on restart of an identical plan. */
	findApprovedByHash(hash: string): ReviewEvidence | undefined;
}

/**
 * What an approval attempt decided, given the doc-of-record bytes the caller
 * read at approval time (see `applyApprovalEvidence`). Discriminated on `kind`
 * so the caller cannot forget the refusal case.
 */
export type ApprovalOutcome =
	/** Gate closed on these bytes. `rehashed` = the hash the gate carried differs from them. */
	| { kind: "approved"; review: PlanReview; evidence: ReviewEvidence; rehashed: boolean }
	/** The recorded hash already matches these bytes: nothing to re-date, nothing to record. */
	| { kind: "unchanged"; review: PlanReview; evidence: null; rehashed: false }
	/**
	 * Refused — there were no doc bytes to bind: the doc of record was unreadable,
	 * or (unreachable from index.ts, which guards it first) the plan carries no
	 * review state at all. The gate stays EXACTLY as it is: absent bytes must never
	 * satisfy it.
	 */
	| { kind: "refused"; review: null; evidence: null; rehashed: false };

/**
 * Optional input to `applyApprovalEvidence`: the path where the caller has persisted
 * THIS approval's doc bytes (the drift-classification baseline). The bytes are
 * classification data only — never an approval input; the gate's arbiter stays
 * `sha256(live doc) vs review.contentHash`. Omit it (or pass undefined) and the
 * approval simply records no baseline, which degrades later drift messages to
 * "no detail available", never to a different verdict.
 */
export interface ApprovalOptions {
	approvedBytesPath?: string;
}

/**
 * Approval policy of the review gate: approval binds the bytes that exist AT
 * APPROVAL TIME. The caller re-reads the doc of record and passes
 * it here, so approval can always close the gate whatever re-armed it (drift
 * check at dispatch, `resubmit`, `set_outlook(reReview)`). Inheriting the stored
 * hash instead — the old behavior — left the human approving bytes the gate had
 * never seen: the next dispatch drifted again, and the block message's own
 * instruction could not be followed. The drift check keeps its teeth because it
 * compares the doc against THIS approved-at hash: an edit made after approval
 * still re-arms and blocks.
 *
 * `at` is the injected ISO timestamp. Pure — hashing only, no I/O, no clock. A
 * plan with no `review` block answers `refused` too (there is nothing to bind),
 * which keeps the function total; index.ts checks that case separately because it
 * has its own message for it.
 */
export function applyApprovalEvidence(plan: Plan, docContent: string | null, at: string, opts?: ApprovalOptions): ApprovalOutcome {
	const current = plan.review;
	if (!current || docContent === null) return { kind: "refused", review: null, evidence: null, rehashed: false };
	const contentHash = sha256Hex(docContent);
	// Re-approving the SAME bytes is a no-op: keep the original approval time and
	// evidence (a fresh entry every keypress would bury the real lifecycle events).
	// The baseline is deliberately NOT rewritten here: the existing one already
	// describes these exact bytes (or there is none, and drift stays unclassified).
	if (current.status === "approved" && current.contentHash === contentHash) {
		return { kind: "unchanged", review: current, evidence: null, rehashed: false };
	}
	const review: PlanReview = {
		...current,
		status: "approved",
		source: "manual",
		contentHash,
		approvedAt: at,
		// approval re-syncs the reviewed@vN indicator (set_outlook bumps plan.version)
		reviewedVersion: plan.version,
	};
	// The baseline is part of THIS approval, so it is set (or cleared) inside the new
	// block: a re-approval after drift must describe the NEW bytes, never keep diffing
	// against the pre-drift copy.
	if (opts?.approvedBytesPath) review.approvedBytesPath = opts.approvedBytesPath;
	else delete review.approvedBytesPath;
	return {
		kind: "approved",
		review,
		rehashed: current.contentHash !== undefined && current.contentHash !== contentHash,
		evidence: { planId: plan.id, event: "approved", source: "manual", contentHash, at },
	};
}

// ---------------------------------------------------------------- drift CLASSIFICATION (DESIGN.md §5.5, §12.10)

/**
 * Cap on the copy of the approved doc persisted for drift classification. Docs of
 * record measure single-digit KB in practice (largest found: 12.5 KB); beyond this
 * cap the engine stores nothing and the drift message degrades to "no detail
 * available" — the plan dir must not grow with a second copy of a huge doc.
 */
export const APPROVED_BYTES_MAX_BYTES = 256 * 1024;

/**
 * The persisted-baseline size guard: the bytes to store, or null = store nothing.
 * Pure so the cap is unit-testable without touching a plan dir.
 */
export function approvedBytesForStorage(content: string, maxBytes = APPROVED_BYTES_MAX_BYTES): string | null {
	return Buffer.byteLength(content, "utf8") <= maxBytes ? content : null;
}

/** Pseudo-heading naming content before the doc's first heading (rare; every
 * engine-rendered doc starts with `# <goal>`). Printed quoted like a real heading. */
export const DOC_TOP_SECTION = "(document top)";

/**
 * Heading line → its text INCLUDING the hashes, as written (`"## Steps"`), which is how
 * the classification message quotes it. Same `#{1,6}` + whitespace shape as the section
 * slicers in plan-store.ts (`openIssuesInReport`/`caveatsInReport`) — this repo treats that
 * regex as a multi-site invariant, so do not fork a variant here.
 */
function headingTitle(line: string): string | null {
	const m = line.match(/^#{1,6}[ \t]+\S.*$/);
	return m ? m[0].trim() : null;
}

/** Ordered heading names + the body lines under each. Duplicate heading names merge into
 * one section (plan docs have one section per heading; a merged name is still the right
 * thing to print, and a body edit under either occurrence still marks it touched). */
function docSections(lines: string[]): { order: string[]; bodies: Map<string, string[]> } {
	const order: string[] = [];
	const bodies = new Map<string, string[]>();
	let current = DOC_TOP_SECTION;
	for (const raw of lines) {
		const h = headingTitle(raw);
		if (h !== null) {
			current = h;
			if (!bodies.has(current)) {
				order.push(current);
				bodies.set(current, []);
			}
			continue;
		}
		if (!bodies.has(current)) {
			order.push(current);
			bodies.set(current, []);
		}
		const bucket = bodies.get(current);
		if (bucket) bucket.push(raw);
	}
	return { order, bodies };
}

/** Bounded line-count diff: trim the common prefix/suffix, then LCS over what is left
 * (two-row DP over the `b` side, so memory is O(columns) = O(mb.length), not the table's
 * O(rows × columns)). If the middle is bigger than the cell cap the whole
 * middle counts as rewritten — a bounded, still-deterministic answer; docs of record are
 * a few KB, so the cap is a guard rail, not a path anything takes. */
const LCS_CELL_CAP = 4_000_000;
function lineDiffCounts(a: string[], b: string[]): { added: number; removed: number } {
	let p = 0;
	while (p < a.length && p < b.length && a[p] === b[p]) p++;
	let s = 0;
	while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
	const ma = a.slice(p, a.length - s);
	const mb = b.slice(p, b.length - s);
	if (ma.length === 0) return { added: mb.length, removed: 0 };
	if (mb.length === 0) return { added: 0, removed: ma.length };
	if (ma.length * mb.length > LCS_CELL_CAP) return { added: mb.length, removed: ma.length };
	let prev = new Int32Array(mb.length + 1);
	let cur = new Int32Array(mb.length + 1);
	for (let i = 1; i <= ma.length; i++) {
		cur[0] = 0;
		for (let j = 1; j <= mb.length; j++) {
			// Typed-array reads are total: an index outside the buffer reads 0, so `?? 0`
			// restates the runtime value rather than inventing one. All three indices are
			// in [0, mb.length] by the loop bounds and the two zero-length early returns.
			const diag = prev[j - 1] ?? 0;
			const above = prev[j] ?? 0;
			const left = cur[j - 1] ?? 0;
			cur[j] = ma[i - 1] === mb[j - 1] ? diag + 1 : Math.max(above, left);
		}
		const swap = prev;
		prev = cur;
		cur = swap;
	}
	// prev.length === mb.length + 1, so mb.length is its last index; `?? 0` is the
	// typed array's own out-of-range value (the answer an empty LCS row would give).
	const matched = prev[mb.length] ?? 0;
	return { added: mb.length - matched, removed: ma.length - matched };
}

/** Quote + cap a heading list the way prompts.ts caps elided section names. */
function quoteHeadings(names: string[], max: number): string {
	const shown = names.slice(0, max).map((n) => `"${n}"`);
	if (names.length > shown.length) shown.push(`+${names.length - shown.length} more`);
	return shown.join(", ");
}

/**
 * What changed between the APPROVED bytes and the current doc of record — for
 * CLASSIFICATION ONLY. This never feeds the gate: the verdict stays
 * `sha256(live doc) vs review.contentHash`, and every shape below blocks exactly as an
 * unclassified drift does (DESIGN.md §5.5; the classification of "binding" must not be made
 * by the party the gate exists to hold).
 *
 * Returns null when there is no baseline to compare against (a plan approved before this
 * feature, a baseline file that is missing/truncated, or an unreadable doc) — the caller
 * then says so in words and blocks as before.
 *
 * Pure: no I/O, no clock, deterministic (heading order is the doc's own order).
 */
export interface DocDriftShape {
	/** lines added (current doc relative to the approved copy) */
	added: number;
	removed: number;
	/** heading sections whose content differs, in doc order */
	headingsTouched: string[];
	/** headings the human approved that are byte-identical (the "no change under …" clause) */
	headingsUnchanged: string[];
	/** additions only, and every added line sits under a heading that did not exist before */
	headingsOnlyAdditions: boolean;
	/** the docs differ only in trailing whitespace / line endings / trailing blank lines */
	identicalExceptWhitespace: boolean;
}

export function classifyDocDrift(approved: string | null, current: string | null): DocDriftShape | null {
	if (approved === null || current === null) return null;
	// same split as parsePlanFile (CRLF-tolerant), or a CRLF doc reports phantom drift
	const a = approved.split(/\r?\n/);
	const b = current.split(/\r?\n/);
	const normalize = (lines: string[]) =>
		lines
			.map((l) => l.replace(/\s+$/g, ""))
			.join("\n")
			.replace(/\s+$/g, "");
	if (normalize(a) === normalize(b)) {
		return { added: 0, removed: 0, headingsTouched: [], headingsUnchanged: [], headingsOnlyAdditions: false, identicalExceptWhitespace: true };
	}
	const counts = lineDiffCounts(a, b);
	const secA = docSections(a);
	const secB = docSections(b);
	const names = [...secA.order];
	for (const n of secB.order) if (!names.includes(n)) names.push(n);
	const touched: string[] = [];
	const unchanged: string[] = [];
	for (const n of names) {
		const ba = secA.bodies.get(n);
		const bb = secB.bodies.get(n);
		if (ba === undefined || bb === undefined) {
			touched.push(n); // present in only one doc: a section added or removed
			continue;
		}
		if (ba.join("\n") === bb.join("\n")) {
			if (n !== DOC_TOP_SECTION) unchanged.push(n);
		} else {
			touched.push(n);
		}
	}
	const addedOnlySections = touched.length > 0 && touched.every((n) => !secA.bodies.has(n));
	return {
		added: counts.added,
		removed: counts.removed,
		headingsTouched: touched,
		headingsUnchanged: unchanged,
		headingsOnlyAdditions: counts.removed === 0 && counts.added > 0 && addedOnlySections,
		identicalExceptWhitespace: false,
	};
}

/**
 * The one wording for a drift classification, shared by the dispatch block message,
 * `plan_status`, `/planreview status` and the re-arm notification, so the four surfaces
 * cannot fork (they already drifted once — DESIGN.md §5.5). Emits ONLY the classification;
 * each surface keeps its own verdict text and its own how-to-approve instruction.
 */
export function describeDocDrift(shape: DocDriftShape | null): string {
	if (!shape) return "no detail available (approved bytes not recorded)";
	if (shape.identicalExceptWhitespace) return "+0/\u22120 lines; whitespace/newline-only edit, no text changed";
	const parts = [`+${shape.added}/\u2212${shape.removed} lines`];
	if (shape.headingsTouched.length === 0) parts.push("no heading section identified");
	else parts.push(`${shape.headingsOnlyAdditions ? "new " : ""}${quoteHeadings(shape.headingsTouched, 3)}${shape.headingsTouched.length === 1 ? " only" : ""}`);
	if (shape.headingsUnchanged.length > 0) parts.push(`no change under ${quoteHeadings(shape.headingsUnchanged, 2)}`);
	return parts.join("; ");
}

/**
 * Session-scoped evidence store. The extension instance is per-session, so an
 * in-memory map plus best-effort `appendEntry` persistence suffices: the map
 * serves fast lookups this session, the session log serves restart recovery
 * (an identical doc hash re-satisfies the gate after a restart).
 */
export function createEvidenceStore(appendEntry?: (customType: string, data: unknown) => void): EvidenceStore {
	const byPlan = new Map<string, ReviewEvidence[]>();
	return {
		record(entry: ReviewEvidence): void {
			const list = byPlan.get(entry.planId) ?? [];
			list.push(entry);
			byPlan.set(entry.planId, list);
			try {
				appendEntry?.("delegation-review-evidence", entry);
			} catch {
				/* persistence is best-effort; the in-memory copy serves this session */
			}
		},
		latest(planId: string): ReviewEvidence | undefined {
			const list = byPlan.get(planId);
			return list && list.length > 0 ? list[list.length - 1] : undefined;
		},
		all(planId: string): ReviewEvidence[] {
			return [...(byPlan.get(planId) ?? [])];
		},
		findApprovedByHash(hash: string): ReviewEvidence | undefined {
			let found: ReviewEvidence | undefined;
			for (const list of byPlan.values()) {
				for (const e of list) {
					if (e.event === "approved" && e.contentHash === hash) found = e;
				}
			}
			return found;
		},
	};
}
