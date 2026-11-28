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
	// Dogfood item 7.3: the doc numbers steps, the engine numbers tasks, and they are NOT
	// the same numbering (ids come from dispatch order). Say it in the doc the human reads,
	// rather than re-deriving ids into the doc (which would re-hash an approved doc on every
	// dispatch).
	lines.push("_Advisory outlook. Each step becomes an engine task whose id (`tN`) is assigned in **dispatch order**, so the numbering here is editorial and can diverge from `tN` after a scope change — refer to tasks by `tN`._");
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
			// dogfood item 6b: if the plan-of-record doc does not show the task intent, the human
			// approves titles while the real intent sits unseen in plan.json. Capped at 2 KiB (the
			// reviewer asked for a short doc), middle-out so the next step survives the cut.
			lines.push(`  - mission: ${capToBytes(mission, 2048)[0]}`);
		}
	}
	if (plan.outlook.length === 0) lines.push("- (no outlook yet)");
	lines.push("");
	lines.push("## Ground rules");
	lines.push("");
	lines.push(
		"- The Steps list is the advisory outlook; the conductor dispatches workers (or does work directly) — the boxes are not checkboxes to tick.",
	);
	lines.push(
		"- While this plan's review is pending, dispatch_task stays gated until this document is approved (hash-checked).",
	);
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
				goal = h[1].trim();
				continue;
			}
		}
		const item = line.match(/^-\s*\[\s?\]\s+(.+?)\s*$/);
		if (item) {
			const text = item[1].trim();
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
				const text = sub[1].trim();
				const pm = text.match(/^profile:\s*(.+)$/);
				const mm = text.match(/^mission:\s*(.+)$/);
				if (pm) current.profile = pm[1].trim();
				else if (mm) current.mission = mm[1].trim(); // single-line in the doc form; the tool field is free-form
				else current.detail = current.detail ? `${current.detail} ${text}` : text;
			}
		}
	}
	if (!goal) {
		const idx = lines.findIndex((l) => /^##\s+Context\s*$/i.test(l.trim()));
		if (idx >= 0) {
			for (let i = idx + 1; i < lines.length; i++) {
				const t = lines[i].trim();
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
 * Approval policy of the review gate: approval binds the bytes that exist AT
 * APPROVAL TIME (finding F8). The caller re-reads the doc of record and passes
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
export function applyApprovalEvidence(plan: Plan, docContent: string | null, at: string): ApprovalOutcome {
	const current = plan.review;
	if (!current || docContent === null) return { kind: "refused", review: null, evidence: null, rehashed: false };
	const contentHash = sha256Hex(docContent);
	// Re-approving the SAME bytes is a no-op: keep the original approval time and
	// evidence (a fresh entry every keypress would bury the real lifecycle events).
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
	return {
		kind: "approved",
		review,
		rehashed: current.contentHash !== undefined && current.contentHash !== contentHash,
		evidence: { planId: plan.id, event: "approved", source: "manual", contentHash, at },
	};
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
