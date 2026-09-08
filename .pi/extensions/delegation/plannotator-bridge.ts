/**
 * PiDelegation — Plannotator bridge (plan doc §2.3, §2.5, §2.12).
 *
 * Talks to the (optionally installed) @plannotator/pi-extension exclusively
 * through pi's plain-string event bus — no imports of Plannotator code, so the
 * two extensions stay independently upgradable (README-sanctioned companion
 * pattern). Channel strings and payload shapes mirror v0.27.x
 * `plannotator-events.ts`; re-verify on Plannotator version bumps.
 *
 * Channels (plain strings — never import the constants):
 *   request:  "plannotator:request"
 *             { requestId, action, payload, respond(response) }
 *   results:  "plannotator:review-result" { reviewId, approved, feedback?, savedPath? }
 *             "plannotator:plan-approved" { cwd, planFilePath, planContent, feedback? }
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

export const REQUEST_CHANNEL = "plannotator:request";
export const REVIEW_RESULT_CHANNEL = "plannotator:review-result";
export const PLAN_APPROVED_CHANNEL = "plannotator:plan-approved";

const DEFAULT_TIMEOUT_MS = 2500;

export type PlannotatorResponse<T> =
	| { status: "handled"; result: T }
	| { status: "unavailable"; error?: string }
	| { status: "error"; error: string };

type Emit = (channel: string, payload: unknown) => void;

/**
 * Send a request to the Plannotator listener on the shared event bus.
 * Resolves `null` on timeout (not loaded / not responding) — callers treat
 * that as "unavailable" and degrade (PATH C). A non-response within the
 * timeout is the runtime probe for "installed but not loaded" (§2.3).
 */
export function plannotatorRequest<T>(
	emit: Emit,
	action: string,
	payload: Record<string, unknown>,
	timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<PlannotatorResponse<T> | null> {
	return new Promise((resolve) => {
		let settled = false;
		const timer = setTimeout(() => {
			if (!settled) {
				settled = true;
				resolve(null);
			}
		}, timeoutMs);
		const respond = (response: PlannotatorResponse<T>) => {
			if (!settled) {
				settled = true;
				clearTimeout(timer);
				resolve(response);
			}
		};
		try {
			emit(REQUEST_CHANNEL, {
				requestId: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`,
				action,
				payload,
				respond,
			});
		} catch {
			if (!settled) {
				settled = true;
				clearTimeout(timer);
				resolve(null);
			}
		}
	});
}

// ---------------------------------------------------------------- presence detection (§2.3)

/**
 * Layered static detection: we look for positive install markers (settings
 * packages, agent npm deps, extensions dirs). Not installed → deterministic
 * PATH-C behavior, no probing at all.
 */
export function detectPlannotatorPresence(): { installed: boolean; why: string } {
	let agentDir = "";
	try {
		agentDir = getAgentDir();
	} catch {
		/* getAgentDir failed → nothing found below */
	}
	try {
		const raw = fs.readFileSync(path.join(agentDir, "settings.json"), "utf8");
		const parsed = JSON.parse(raw) as { packages?: unknown };
		if (
			Array.isArray(parsed.packages) &&
			parsed.packages.some((p) => typeof p === "string" && p.includes("@plannotator/pi-extension"))
		) {
			return { installed: true, why: "settings.json packages" };
		}
	} catch {
		/* no settings.json */
	}
	try {
		const raw = fs.readFileSync(path.join(agentDir, "npm", "package.json"), "utf8");
		const parsed = JSON.parse(raw) as { dependencies?: Record<string, unknown> };
		if (parsed.dependencies && "@plannotator/pi-extension" in parsed.dependencies) {
			return { installed: true, why: "agent npm deps" };
		}
	} catch {
		/* no agent npm package.json */
	}
	for (const dir of [path.join(agentDir, "extensions"), path.join(process.cwd(), ".pi", "extensions")]) {
		try {
			for (const entry of fs.readdirSync(dir)) {
				if (entry.includes("plannotator")) {
					return { installed: true, why: `extensions dir ${path.basename(dir)}` };
				}
			}
		} catch {
			/* dir absent */
		}
	}
	return { installed: false, why: "no @plannotator/pi-extension marker in settings/npm/extensions" };
}

// ---------------------------------------------------------------- plan-review

export interface PlanReviewStart {
	reviewId: string;
}

/**
 * Open the browser plan review. Plannotator responds IMMEDIATELY with
 * { status: "pending", reviewId }; the human's decision arrives later on
 * REVIEW_RESULT_CHANNEL (or via review-status re-query after restarts).
 */
export async function triggerPlanReview(
	emit: Emit,
	planContent: string,
	planFilePath?: string,
): Promise<PlanReviewStart | null> {
	const res = await plannotatorRequest<{ status: "pending"; reviewId: string }>(
		emit,
		"plan-review",
		{ planContent, planFilePath, origin: "pi-delegation" },
	);
	if (res && res.status === "handled" && res.result && res.result.status === "pending" && typeof res.result.reviewId === "string") {
		return { reviewId: res.result.reviewId };
	}
	return null;
}

export type ReviewStatusRecovery =
	| { status: "pending" }
	| { status: "completed"; approved: boolean; feedback?: string }
	| { status: "missing" }
	| { status: "unavailable" };

/** Re-query a persisted reviewId (restart recovery; risk R9). */
export async function queryReviewStatus(emit: Emit, reviewId: string): Promise<ReviewStatusRecovery> {
	type S =
		| { status: "pending" }
		| ({ status: "completed" } & { approved: boolean; feedback?: string })
		| { status: "missing" };
	const res = await plannotatorRequest<S>(emit, "review-status", { reviewId });
	if (res === null) return { status: "unavailable" };
	if (res.status !== "handled") return { status: "unavailable" };
	if (res.result.status === "pending") return { status: "pending" };
	if (res.result.status === "completed") return { status: "completed", approved: res.result.approved, feedback: res.result.feedback };
	return { status: "missing" };
}

// ---------------------------------------------------------------- annotate (overlay `o`)

export interface AnnotateOutcome {
	feedback: string;
	/** True when the reviewer closed the session without providing feedback. */
	exit?: boolean;
	/** True when the reviewer clicked Approve in review-gate mode. */
	approved?: boolean;
}

/**
 * Open a markdown annotation session (synchronous request/response).
 * `markdown` allows inline content (e.g. a task's mission text) — no temp file.
 */
export async function annotateInPlannotator(
	emit: Emit,
	opts: { filePath: string; markdown?: string },
): Promise<AnnotateOutcome | { unavailable: true }> {
	const res = await plannotatorRequest<AnnotateOutcome>(emit, "annotate", {
		filePath: opts.filePath,
		markdown: opts.markdown,
	});
	if (res === null || res.status !== "handled") return { unavailable: true };
	return res.result;
}

// ---------------------------------------------------------------- execution mode (fail-fast, §2.5)

/**
 * Effective Plannotator executionMode for a repo: project `<repo>/.pi/plannotator.json`
 * wins over global `<agentDir>/plannotator.json`; bundled default is "automatic".
 */
export function plannotatorExecutionMode(repo: string): string {
	let mode: string | null = null;
	const files: string[] = [];
	try {
		files.push(path.join(getAgentDir(), "plannotator.json"));
	} catch {
		/* no agent dir */
	}
	files.push(path.join(repo, ".pi", "plannotator.json"));
	for (const file of files) {
		try {
			const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { executionMode?: unknown };
			if (typeof parsed.executionMode === "string" && parsed.executionMode.trim()) {
				mode = parsed.executionMode.trim(); // project layer is read last → wins
			}
		} catch {
			/* missing/malformed layer → skip */
		}
	}
	return mode ?? "automatic";
}
