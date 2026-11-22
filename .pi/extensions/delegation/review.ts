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
import type { Plan } from "./types.ts";
import { atomicWrite } from "./plan-store.ts";

/** sha256 hex digest (doc hash for the review gate). */
export function sha256Hex(content: string): string {
	return crypto.createHash("sha256").update(content, "utf8").digest("hex");
}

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
	for (const item of plan.outlook) {
		if (typeof item === "string") {
			lines.push(`- [ ] ${item.trim()}`);
			continue;
		}
		const title = (item.title ?? "").trim() || "(untitled)";
		lines.push(`- [ ] ${title}`);
		if (item.profile) lines.push(`  - profile: ${item.profile}`);
		if (item.detail && item.detail.trim()) lines.push(`  - ${item.detail.trim()}`);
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
	/** `- [ ]` checklist items (title + optional `profile:`/detail sub-lines). Empty when no checklist. */
	outlook: Array<{ title: string; profile?: string; detail?: string }>;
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
				if (pm) current.profile = pm[1].trim();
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
	contentHash?: string;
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
