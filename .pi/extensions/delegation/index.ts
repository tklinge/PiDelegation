/**
 * PiDelegation — entry point (DESIGN.md §15).
 *
 * Startup recovery scan (marks stale "running" tasks "interrupted");
 * worker runner + hidden /delegation-test command (kept for dev use);
 * conductor tools (start_plan, dispatch_task, set_outlook, set_plan_notes, complete_plan,
 * plan_status, dispatch_scout, steer_worker) + conductor protocol injection (§8.2) + widget
 * (§9.1). All eight tools are registered always-active — setActiveTools is never
 * called mid-session, because tool schemas ride the request prefix and any
 * change to them would invalidate the KV cache (full re-prefill).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { Type } from "typebox";
import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { DelegationConfig, OutlookItem, Plan, SteerNote, Task } from "./types.ts";
import { IS_RESUMABLE_TASK, DEFAULT_CONFIG } from "./types.ts";
import { loadConfig, renderProfileTable, resolveEffectiveBudget } from "./config.ts";
import {
	addTask,
	approvedDocPath,
	atomicWrite,
	artifactDir,
	ensureArtifactsDir,
	completePlan,
	createPlan,
	ensureTaskDir,
	formatDirListing,
	listDirListing,
	listPlans,
	listRecoverablePlans,
	loadPlan,
	nextTaskId,
	normalizeOutlook,
	openIssuesInReport,
	outlookTaskMapLines,
	handoffLabel,
	planDir,
	readLastAssistantText,
	recoverStalePlans,
	reportPath,
	resumedInto,
	sanitizeSessionFile,
	savePlan,
	savePlanMerged,
	sessionPath,
	setOutlook,
	supersedePlan,
	verifyTaskFilePath,
	writePrivateFile,
} from "./plan-store.ts";
import {
	applyApprovalEvidence,
	approvedBytesForStorage,
	classifyDocDrift,
	createEvidenceStore,
	describeDocDrift,
	parsePlanFile,
	renderPlanReviewMarkdown,
	sha256Hex,
	writePlanDoc,
} from "./review.ts";
import type { DocDriftShape } from "./review.ts";
import type { AttachedReport, WorkingState } from "./prompts.ts";
import { buildMissionPrompt, capToBytes, workerProtocol, STANDING_RULES_INJECT_MAX_BYTES } from "./prompts.ts";
import {
	capDiffstat,
	changedFilesSummary,
	cumulativeState,
	extractReport,
	gitStatusBlock,
	landedFromDelta,
	landedSummary,
	noReportDigest,
	recordGitState,
	runGit,
	taskFileDelta,
	runWorker,
} from "./worker.ts";
import type { WorkerResult } from "./worker.ts";
import { PROTOCOL_CUSTOM_TYPE, conductorProtocolText, protocolInjection } from "./conductor.ts";
import {
	clearPlanWidget,
	dispatchRenderCall,
	dispatchRenderResult,
	formatDuration,
	formatTokensK,
	notifyUser,
	planSummaryText,
	renderOutlookItem,
	setPlanWidget,
	setScoutWidget,
	usageString,
	PlanOverlayComponent,
	type DispatchResultDetails,
	type RunningInfo,
	type UiCtx,
} from "./ui.ts";

// ---------------------------------------------------------------- session state

// DESIGN.md §6.4: one active plan per pi session. In-memory per session
// (extension instances are per-session); recovered from disk via
// plan.ownerSession on session_start.
let activePlanId: string | null = null;
let piApi: ExtensionAPI | null = null;

// DESIGN.md §4: the executor refuses a second dispatch while one is running.
// Shared by the conductor tools and the /delegation-test command.
const runningPlans = new Set<string>();
const isBusy = (planId: string) => runningPlans.has(planId);

/**
 * Live steering channels, keyed `planId/taskId` (§7.5). Registration happens the moment a
 * worker's transport exists and is revoked when the run ends, so `steer_worker` (and the
 * /plan composer) can only ever reach a worker that is actually running. Serial execution
 * means at most one entry per plan.
 */
const steerChannels = new Map<string, (text: string, source: "conductor" | "human") => boolean>();

// Executor-side saves skip (and warn about) a missing/corrupt on-disk plan —
// warned at most once per plan id.
const corruptSaveWarned = new Set<string>();

// ---------------------------------------------------------------- review gate state (DESIGN.md §5.5)

// Session-scoped review evidence store (in-memory + appendEntry persistence).
const evidenceStore = createEvidenceStore((customType, data) => {
	try {
		piApi?.appendEntry(customType, data as Record<string, unknown>);
	} catch {
		/* persistence is best-effort; the in-memory copy serves this session */
	}
});

// Last UI-capable context (event handlers have no ctx of their own).
let lastUiCtx: UiCtx | null = null;

function getActivePlan(): Plan | null {
	if (!activePlanId) return null;
	const plan = loadPlan(activePlanId);
	return plan && plan.status === "active" ? plan : null;
}

// shared live state for the /plan overlay (§9.2 live tail) + the widget.
// The overlay re-reads this (and plan.json from disk) on its 500ms refresh (ui.ts
// PlanOverlayComponent's timer); runWorker's own live telemetry is throttled to ~1s.
const LIVE_TAIL_CAP = 400;
const overlayState: {
	running: RunningInfo | null;
	liveTail: string[];
	livePath: string | null;
	livePartial: string | null;
} = {
	running: null,
	liveTail: [],
	livePath: null,
	livePartial: null,
};

function sessionFileOf(ctx: ExtensionContext | ExtensionCommandContext | undefined): string | null {
	try {
		return ctx?.sessionManager?.getSessionFile?.() ?? null;
	} catch {
		return null;
	}
}

/** Rebind (or clear) the in-memory active plan from disk for this session. */
function refreshOwnership(ctx: ExtensionContext): void {
	const sf = sessionFileOf(ctx);
	activePlanId = sf ? (listRecoverablePlans().find((p) => p.ownerSession === sf)?.id ?? null) : null;
}

/**
 * Guarded, startup-time builder for the dispatch_task description's GLOBAL
 * profile table (frozen at tool registration). loadConfig() throws on an
 * invalid defaultProfile, but a bad GLOBAL config must never crash pi at
 * startup: on error we warn and omit the table (empty string), so the bad
 * defaultProfile instead surfaces at first dispatch with the friendly C4 error.
 * Returns a "\n<table>" suffix, or "" when no global profiles (or on error).
 */
export function globalProfileTableSuffix(): string {
	try {
		const t = renderProfileTable(loadConfig(), "Global model profiles:");
		return t ? `\n${t}` : "";
	} catch (err) {
		console.warn(`[delegation] startup: could not render global profile table (${err}) — continuing without it; a bad global defaultProfile will surface at first dispatch.`);
		return "";
	}
}

/**
 * The report-size facts an operator actually needs mid-task, for a
 * registration-time tool description: the attachment budget and the on-disk
 * alternative. Derived from the merged GLOBAL config like the profile table
 * above, falling back to the built-in defaults — a bad global config must never
 * crash pi at startup, and a description that lies about the numbers is worse
 * than none (the byte budget is what made five attachments a hard rejection).
 */
export function reportCapsHint(): string {
	let cfg = DEFAULT_CONFIG;
	try {
		cfg = loadConfig();
	} catch {
		/* bad global config — quote the built-in defaults */
	}
	return (
		`Reports are capped on disk at ${cfg.reportCapBytes} bytes (middle-out: head + tail kept, elided sections named in the marker). ` +
		`attachReports totals must stay under ${cfg.maxAttachedReportBytes} bytes — beyond a couple of reports, do NOT attach: pass the report paths in the mission instead, ` +
		`workers read ~/.pi/plans/<planId>/tasks/<taskId>/report.md themselves.`
	);
}

function injectProtocolMessage(pi: ExtensionAPI, _ctx: ExtensionContext, plan: Plan): void {
	try {
		const cfg = loadConfig(plan.repo);
		const profileTable = renderProfileTable(cfg);
		pi.sendMessage(
			{
				customType: PROTOCOL_CUSTOM_TYPE,
				content: conductorProtocolText(plan, profileTable, cfg.contextBudgetTokens),
				display: false,
			},
			{ deliverAs: "steer" },
		);
	} catch {
		/* before_agent_start will (re)inject on the next run */
	}
}

// ---------------------------------------------------------------- model/thinking resolution

/** Structural ctx for resolveWorkerModel (no full pi type needed; unit-testable). */
export interface ResolveWorkerModelCtx {
	model?: { provider: string; id: string } | null;
	thinkingLevel?: string;
	modelRegistry?: {
		find(provider: string, modelId: string): { reasoning?: boolean; thinkingLevelMap?: Record<string, unknown> } | undefined;
	} | null;
}

/**
 * Registry validation for a resolved (model, thinking) pair: rejects thinking
 * on non-reasoning models and unsupported thinking levels. Nothing upstream
 * checks this — profiles (§11) are user config and §7.1 hands the resolved
 * pair straight to the worker's `--model`/`--thinking` flags, so a bad
 * combination would otherwise surface only as a worker that fails silently.
 * Registry miss (unknown model / registry not ready) → warn and pass through.
 */
function validateModelThinking(model: string | undefined, thinking: string | null, registry: ResolveWorkerModelCtx["modelRegistry"]): void {
	if (!model) return; // inherit — nothing to validate
	if (!thinking) return; // no --thinking — nothing to validate
	const i = model.indexOf("/");
	const provider = i < 0 ? "" : model.slice(0, i);
	const id = i < 0 ? model : model.slice(i + 1);
	let m: { reasoning?: boolean; thinkingLevelMap?: Record<string, unknown> } | undefined;
	try {
		m = registry?.find?.(provider, id);
	} catch {
		m = undefined;
	}
	if (!m) {
		console.warn(`[delegation] model registry lookup missed for ${model}; passing through`);
		return;
	}
	if (m.reasoning === false) {
		throw new Error(`'${model}' does not support thinking; omit thinking or pick another profile`);
	}
	// Hoisted: the narrowing on the mutable `m` is not carried into the filter
	// callback's closure, so `m.thinkingLevelMap[k]` would re-widen there.
	const levelMap = m.thinkingLevelMap;
	if (levelMap && levelMap[thinking] == null) {
		const supported = Object.keys(levelMap).filter((k) => levelMap[k] != null);
		throw new Error(`'${model}' does not support thinking level '${thinking}'. Supported: ${supported.join(", ")}`);
	}
}

/**
 * Resolve the worker model/thinking for one dispatch (pure; throws on bad
 * profile or unsupported model/thinking combination).
 *
 * model:    params.model ?? profile.model ?? config.model ?? conductor session model
 * thinking: params.thinking ?? profile.thinking ?? config.thinking ?? conductor thinkingLevel
 * profile:  params.profile ?? config.defaultProfile (bookkeeping: "custom" when
 * explicit model/thinking deviate; undefined when the profile system
 * didn't participate — omit for back-compat).
 * selectedProfile: the chosen profile name BEFORE "custom" bookkeeping (null
 * when the profile system didn't participate) — the effective budget resolves
 * from it, so a deviated dispatch that still names a profile books that
 * profile's budget.
 */
export function resolveWorkerModel(
	ctx: ResolveWorkerModelCtx,
	params: { profile?: string; model?: string; thinking?: string },
	cfg: DelegationConfig,
): { model: string | undefined; thinking: string | null; profile: string | undefined; selectedProfile: string | null } {
	const conductorModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
	const conductorThinking = ctx.thinkingLevel ?? null;
	const profileName = params.profile ?? cfg.defaultProfile ?? null;
	const profile = profileName ? (cfg.profiles?.[profileName] ?? null) : null;
	if (profileName && !profile) {
		throw new Error(`Unknown profile '${profileName}'. Available: ` + [...Object.entries(cfg.profiles ?? {})].map(([n, p]) => `${n} — ${p.description ?? ""}`).join(", "));
	}
	let model: string | undefined;
	// a selected profile is AUTHORITATIVE for its dimensions — no fall-through
	// to config.model / conductor once a profile object is present.
	if (params.model) model = params.model;
	else if (profile) model = profile.model;
	else if (cfg.model) model = cfg.model;
	else model = conductorModel;

	let thinking: string | null;
	if (params.thinking != null) thinking = params.thinking;
	else if (profile)
		thinking = profile.thinking; // may be null => no --thinking flag
	else if (cfg.thinking != null) thinking = cfg.thinking;
	else thinking = conductorThinking;

	const deviated = params.model != null || params.thinking != null;
	const bookProfile = deviated ? "custom" : (profileName ?? undefined);

	validateModelThinking(model, thinking, ctx.modelRegistry);
	return { model, thinking, profile: bookProfile, selectedProfile: profileName };
}

// ---------------------------------------------------------------- review gate helpers (DESIGN.md §5.5)

/**
 * Absolute path of the plan's doc of record: the repo doc named by `plan.review.file`, and
 * nothing else. The plan-dir copy (`~/.pi/plans/<id>/plan.md`) is a WORKER-FACING MIRROR,
 * never an approval source — it is re-synced only at start_plan/resubmit, so the old
 * fallback let approval bind bytes in a file no editor shows the human, and let drift
 * compare a stale copy instead of reporting "unreadable".
 * Every reader (the gate's `reviewDriftCheck`, `manualApproveReview` and `resubmitReview`, all
 * via `readReviewDoc`) resolves through here, so strictness here is
 * the review gate's one-path rule: a missing repo doc reads as unreadable — approval is refused,
 * `plan_status` says NOT READABLE, dispatch re-arms. Approval evidence hashes THIS doc;
 * post-approval edits must be visible to `resubmit`/`show`/dispatch re-verification.
 */
function reviewDocAbs(plan: Plan): string | null {
	if (!plan.review?.file) return null;
	return path.resolve(plan.repo, plan.review.file);
}

function readReviewDoc(plan: Plan): string | null {
	const abs = reviewDocAbs(plan);
	if (!abs) return null;
	try {
		return fs.readFileSync(abs, "utf8");
	} catch {
		return null;
	}
}

/**
 * Persist the bytes an approval bound, so a LATER drift can be described (line counts +
 * which headings were touched). This is the classification baseline of DESIGN.md §5.5 and it
 * decides NOTHING: it is never hashed, never an approval input, never a substitute for the
 * doc of record (`reviewDocAbs` still reads exactly one file). Over the size cap, or on a
 * write failure, there is simply no baseline: the drift message degrades to "no detail
 * available" and the gate blocks exactly as before.
 */
function recordApprovedBytes(plan: Plan, doc: string): string | undefined {
	const payload = approvedBytesForStorage(doc);
	if (payload === null) return undefined;
	const abs = approvedDocPath(plan.id);
	try {
		atomicWrite(abs, payload);
		return abs;
	} catch {
		return undefined;
	}
}

/** The persisted approved bytes, or null when there is no usable baseline (older plan,
 * missing/truncated file). Reads ONLY this plan's own `approved-doc.md`: a plan.json naming
 * any other path is ignored rather than read. */
function readApprovedBytes(plan: Plan): string | null {
	const recorded = plan.review?.approvedBytesPath;
	if (!recorded) return null;
	const abs = approvedDocPath(plan.id);
	if (path.resolve(recorded) !== abs) return null;
	try {
		return fs.readFileSync(abs, "utf8");
	} catch {
		return null;
	}
}

/** A re-armed gate has no approval to diff against: drop the baseline with the rest of the
 * approval evidence, so the NEXT drift classifies against the NEXT approval and never
 * against bytes nobody approved. */
function clearApprovedBytes(plan: Plan): void {
	if (!plan.review?.approvedBytesPath) return;
	const abs = approvedDocPath(plan.id);
	delete plan.review.approvedBytesPath;
	try {
		fs.rmSync(abs, { force: true });
	} catch {
		/* stale baseline file left behind is inert: nothing reads it without the field */
	}
}

/**
 * One shared announcement for every path that re-arms the gate (drift at dispatch,
 * unreadable doc at dispatch, `/planreview resubmit` incl. `set_outlook(reReview: true)`).
 * Before this the human learned about a re-armed gate only when the conductor reported a
 * rejected dispatch — a round trip through the model for a fact the human can settle with
 * one glance and one keypress. Warning level: it costs the human a decision.
 *
 * It also repaints the widget: a drift re-arm writes `status: "pending"` but nothing
 * refreshed the widget, which kept showing `review ✓` against its own toast.
 */
function announceReviewRearm(ctx: UiCtx, plan: Plan, detail: string): void {
	setPlanWidget(ctx, plan, null);
	notifyUser(ctx, `⏸ Review gate re-armed for plan ${plan.id} — ${detail} The human re-approves with /plan (key a) or /planreview approve.`, "warning");
}

/**
 * Compare the plan of record's CURRENT bytes with the hash the approval was recorded
 * against — PURE and shared by the dispatch gate and the read-only `plan_status` view, so
 * the two cannot disagree. Returns null when there is no approval to drift
 * from; `hash: null` means the doc is unreadable, which is NOT drift (dispatch re-arms only
 * on a changed, readable doc; approving unreadable bytes is refused elsewhere).
 *
 * `plan_status` uses this to say "drifted — re-approval needed" BEFORE an operator composes
 * a long mission and has the dispatch rejected. It does not mutate.
 *
 * `shape` is the CLASSIFICATION of a detected drift (what changed, in lines and `##`
 * headings), computed only when a drift was detected AND the approval recorded its bytes
 * (`approvedBytesPath`); null means "drifted, no detail". It is commentary beside the same
 * verdict — the verdict is still `sha256(live doc) vs review.contentHash`, and no shape ever
 * changes what blocks (DESIGN.md §5.5).
 */
function reviewDriftCheck(plan: Plan): { drifted: boolean; hash: string | null; shape: DocDriftShape | null } | null {
	if (plan.review?.status !== "approved" || !plan.review.contentHash) return null;
	const doc = readReviewDoc(plan);
	if (doc === null) return { drifted: false, hash: null, shape: null };
	const hash = sha256Hex(doc);
	const drifted = hash !== plan.review.contentHash;
	return { drifted, hash, shape: drifted ? classifyDocDrift(readApprovedBytes(plan), doc) : null };
}

/** steer|followUp choice for review messages (owned by the review gate). */
function reviewDeliverAs(): "steer" | "followUp" | undefined {
	if (overlayState.running != null) return "followUp";
	try {
		const idle = (lastUiCtx as { isIdle?: () => boolean } | null)?.isIdle;
		if (typeof idle === "function" && !idle.call(lastUiCtx)) return "steer";
	} catch {
		/* default below */
	}
	return undefined;
}

function injectReviewMessage(text: string): void {
	const deliverAs = reviewDeliverAs();
	// try/catch (not just .catch): some pi versions throw synchronously from
	// sendUserMessage (e.g. while streaming without deliverAs); the notify in
	// the caller already surfaced the event, so delivery failure is non-fatal.
	try {
		Promise.resolve(piApi?.sendUserMessage(text, deliverAs ? { deliverAs } : undefined)).catch(() => {
			/* async delivery failure is non-fatal */
		});
	} catch {
		/* sync throw — non-fatal, same policy */
	}
}

/**
 * Manual approval (/plan key a, /planreview approve) — the ONE approval path both
 * channels share, so they cannot drift apart. All the semantics live
 * in `applyApprovalEvidence` (review.ts, unit-tested); this is I/O + delivery.
 *
 * Approval binds the doc AS IT STANDS: it is re-read and re-hashed here,
 * because the stored hash is whatever last armed the gate and is unreachable to
 * the human after a drift re-arm — so approving had to be repeated blindly, or
 * routed through `resubmit`. An unreadable doc is refused: the gate never opens
 * on absent bytes.
 */
function manualApproveReview(ctx: UiCtx, plan: Plan): void {
	if (!plan.review) {
		notifyUser(ctx, "No review state on this plan (reviewGate off or legacy plan).", "info");
		return;
	}
	const doc = readReviewDoc(plan);
	// The baseline file is written only when an approval is actually going to be recorded
	// (re-approving the same bytes is a no-op and must not touch the plan dir). The test mirrors
	// `applyApprovalEvidence`'s no-op case; the POLICY stays in that function — this only decides
	// whether to spend one write. Both approval channels run through here, so both record the
	// same evidence and the same baseline.
	const willRecord = doc !== null && !(plan.review.status === "approved" && plan.review.contentHash === sha256Hex(doc));
	const outcome = applyApprovalEvidence(plan, doc, new Date().toISOString(), doc !== null && willRecord ? { approvedBytesPath: recordApprovedBytes(plan, doc) } : undefined);
	if (outcome.kind === "refused") {
		notifyUser(
			ctx,
			`Cannot approve plan ${plan.id}: the plan of record (${plan.review.file}) is not readable on disk — the gate stays pending. Restore the doc, then /planreview approve.`,
			"warning",
		);
		return;
	}
	if (outcome.kind === "unchanged") {
		notifyUser(ctx, `Plan ${plan.id} review already approved (${plan.review.approvedAt ?? "earlier"}) — the plan of record is unchanged.`, "info");
		return;
	}
	plan.review = outcome.review;
	savePlan(plan);
	evidenceStore.record(outcome.evidence);
	notifyUser(
		ctx,
		outcome.rehashed
			? `Plan ${plan.id} review approved (manual) — the doc had changed since the recorded hash, so the gate now binds the CHANGED plan of record. Dispatch unblocked.`
			: `Plan ${plan.id} review approved (manual) — dispatch unblocked.`,
		"info",
	);
	// The human approved out-of-band (overlay key a / headless command): tell the
	// conductor, so a blocked dispatch loop resumes without being asked to retry.
	injectReviewMessage(`[Review approved] Plan ${plan.id}: the human approved the plan of record (${plan.review.file}). Dispatch the first task.`);
}

/** Re-arm the review gate with the CURRENT doc (re-hashed on drift). */
async function resubmitReview(ctx: UiCtx, plan: Plan): Promise<void> {
	if (!plan.review) {
		notifyUser(ctx, "No review state on this plan (reviewGate off or legacy plan).", "info");
		return;
	}
	const content = readReviewDoc(plan);
	if (content === null) {
		notifyUser(ctx, `Review doc not found on disk: ${plan.review.file}`, "warning");
		return;
	}
	const hash = sha256Hex(content);
	// classify the change BEFORE the baseline goes away, so the human is told what the re-arm
	// is about (and `plan_status`/dispatch stay consistent with this wording)
	const baseline = readApprovedBytes(plan);
	const changedDetail =
		baseline === null
			? "no change detail (approved bytes not recorded)"
			: baseline === content
				? "doc content unchanged, re-hash only"
				: describeDocDrift(classifyDocDrift(baseline, content));
	plan.review.status = "pending";
	plan.review.contentHash = hash;
	// A re-armed gate must not keep printing stale approval evidence (status/overlay
	// show `approved: <ISO> [manual]` from these fields regardless of status).
	delete plan.review.source;
	delete plan.review.approvedAt;
	delete plan.review.feedback;
	clearApprovedBytes(plan);
	savePlan(plan);
	evidenceStore.record({ planId: plan.id, event: "pending", contentHash: hash, at: new Date().toISOString() });
	// keep the worker-facing plan-dir mirror in sync with the doc of record
	try {
		atomicWrite(path.join(planDir(plan.id), "plan.md"), content);
	} catch {
		/* mirror resync is best-effort */
	}
	announceReviewRearm(ctx, plan, `${plan.review.file} re-hashed (${changedDetail}). `);
}

// ---------------------------------------------------------------- output helpers (commands)

function makeLineSink(ctx: ExtensionCommandContext): (line: string) => void {
	if (ctx.hasUI) {
		return (line) => ctx.ui.setStatus("delegation", line);
	}
	// non-TUI (print/json): keep stdout useful without spamming every delta
	return (line) => {
		if (line.startsWith("→") || line.startsWith("✗") || line.startsWith("⚠")) {
			console.log(`  ${line}`);
		}
	};
}

function emit(ctx: ExtensionCommandContext, text: string): void {
	if (ctx.hasUI) ctx.ui.notify(text, "info");
	else console.log(text);
}

// ---------------------------------------------------------------- task execution

export interface ExecuteTaskOptions {
	plan: Plan;
	task: Task;
	model?: string;
	thinking?: string | null;
	/** Resolved profile name ("custom" for deviated dispatches); persisted on the task record. */
	profile?: string;
	/** Selected profile name BEFORE "custom" bookkeeping (null when unset) — the effective budget resolves from it. */
	selectedProfile?: string | null;
	/** User-abort signal (Esc in the conductor) → status "cancelled". */
	signal?: AbortSignal;
	/** Live tail line (already throttled by runWorker). */
	onLine?: (line: string) => void;
	/** Live telemetry (throttled ~1s): peak context + turns (for the widget). */
	onStats?: (stats: { peakContextTokens: number; turns: number }) => void;
	/** Pre-assembled mission prompt (resume preamble / attached reports). */
	missionPromptOverride?: string;
	/** Per-dispatch config overrides (DESIGN.md §8.1). */
	overrides?: Partial<Pick<DelegationConfig, "contextBudgetTokens" | "maxTurns">>;
}

/**
 * Run (or resume) one task end-to-end: mark running, record git state, spawn
 * the worker, extract the report, persist plan + report files. Returns the
 * updated task and the worker exit code. Never throws for worker failures —
 * they are recorded on the task (DESIGN.md §5.2).
 *
 * Plan writes are DISK-FRESH: every executor-side save re-reads
 * the plan from disk and patches ONLY this task by id, so concurrent writes
 * made from fresh reads (set_outlook / complete_plan — pi runs sibling tool
 * calls concurrently) are never clobbered by this executor's stale
 * in-memory snapshot. If the on-disk plan is missing/corrupt at save time the
 * save is skipped with a one-time warning — the stale snapshot is never
 * resurrected over it.
 */
async function executeTask(opts: ExecuteTaskOptions): Promise<{ task: Task; exitCode: number | null }> {
	const { plan, task } = opts;
	const cfg: DelegationConfig = { ...loadConfig(plan.repo) };
	// effective budget — single resolver: dispatch param >
	// selected profile's own > global
	cfg.contextBudgetTokens = resolveEffectiveBudget(cfg, opts.selectedProfile ?? null, opts.overrides?.contextBudgetTokens);
	if (opts.overrides?.maxTurns != null) cfg.maxTurns = opts.overrides.maxTurns;
	const now = () => new Date().toISOString();

	// Path trust boundary: re-derive/verify this task's session
	// + report paths against the plan dir — a corrupt plan.json must never
	// make the executor spawn with (or write/truncate) a file outside it.
	const sessionFile = verifyTaskFilePath(plan.id, task.id, task.sessionPath, "session");
	const reportFile = verifyTaskFilePath(plan.id, task.id, task.reportPath, "report");
	if (sessionFile === null || reportFile === null) {
		console.warn(`[delegation] task ${task.id} (plan ${plan.id}): recorded file path outside the plan dir (corrupt plan.json) — refusing to run`);
		Object.assign(task, { status: "failed", failureReason: "error", endedAt: now() });
		try {
			const fresh = loadPlan(plan.id);
			const ft = fresh?.tasks.find((t) => t.id === task.id);
			if (fresh && ft) {
				Object.assign(ft, task);
				savePlan(fresh);
			}
		} catch {
			/* never break the refusal */
		}
		return { task, exitCode: null };
	}

	// Disk-fresh executor-side save (see function doc): re-read the plan, patch
	// this task by id, save. Never throws — a missing/corrupt plan skips the
	// save (warned once per plan) and a disk I/O error warns once per task
	// (the liveness stamp then degrades to the documented recovery-scan
	// grace-window semantics).
	let ioSaveWarned = false;
	const saveTask = (patch: Partial<Task>): void => {
		Object.assign(task, patch); // keep the in-memory record complete for the caller
		const fresh = loadPlan(plan.id);
		if (!fresh) {
			if (!corruptSaveWarned.has(plan.id)) {
				corruptSaveWarned.add(plan.id);
				console.warn(`[delegation] plan ${plan.id} missing or corrupt on disk at executor save (task ${task.id}) — skipping save; stale snapshot not resurrected`);
			}
			return;
		}
		const ft = fresh.tasks.find((t) => t.id === task.id);
		if (!ft) {
			if (!corruptSaveWarned.has(plan.id)) {
				corruptSaveWarned.add(plan.id);
				console.warn(`[delegation] task ${task.id} not found in fresh plan ${plan.id} — skipping save`);
			}
			return;
		}
		Object.assign(ft, patch);
		try {
			savePlan(fresh);
		} catch (err) {
			if (!ioSaveWarned) {
				ioSaveWarned = true;
				console.warn(
					`[delegation] plan save failed for ${task.id} (plan ${plan.id}): ${err instanceof Error ? err.message : String(err)} — continuing; liveness falls back to the recovery-scan grace window`,
				);
			}
		}
	};

	const preGit = cfg.gitRecord ? recordGitState(plan.repo) : null;
	saveTask({
		status: "running",
		failureReason: null,
		startedAt: task.startedAt ?? now(),
		preSha: preGit?.preSha,
		// recorded up front (not only at the end) so an interrupted task's
		// recovery-path changedFiles — which is HEAD-based and therefore includes
		// whatever the baseline already carried — is qualified too
		preDirtyCount: preGit?.changedFiles.length || undefined,
		// executor liveness stamp: refreshed every 10s while the worker runs so
		// the startup recovery scan can tell a live executor from a crashed one
		heartbeatAt: now(),
	});

	// Liveness heartbeat: cleared in the finally below so it stops
	// on ALL paths (success, failure, abort) once the worker finishes.
	// The tick is wrapped: it is the only unguarded async callback
	// in the executor, and a disk I/O error (ENOSPC/EACCES) here must log
	// once and continue — never crash the conductor process.
	const heartbeatTimer = setInterval(() => {
		try {
			saveTask({ heartbeatAt: new Date().toISOString() });
		} catch (err) {
			if (!ioSaveWarned) {
				ioSaveWarned = true;
				console.warn(`[delegation] heartbeat save failed for ${task.id} (plan ${plan.id}): ${err instanceof Error ? err.message : String(err)} — continuing`);
			}
		}
	}, 10_000);

	try {
		const missionPrompt = opts.missionPromptOverride ?? buildMissionPrompt({ taskId: task.id, title: task.title, mission: task.mission, reportCapBytes: cfg.reportCapBytes });
		// NOTE: deliberately no standingRules here — /delegation-test is the dev harness for the
		// mission assembly itself (workerProtocol + REQUIREMENTS rendering with the configured
		// caps); it runs against a synthetic task, not a live plan, so there are no plan-lifetime
		// rules to inject. The dispatch_task path above is the one that composes them.

		let result: WorkerResult;
		try {
			result = await runWorker({
				cwd: plan.repo,
				sessionPath: sessionFile,
				name: `task ${task.id}: ${task.title}`,
				missionPrompt,
				systemAppend: workerProtocol(cfg),
				config: cfg,
				model: opts.model,
				thinking: opts.thinking,
				signal: opts.signal,
				onSpawn: (info) => {
					// record worker pid + starttime so a post-crash recovery
					// scan can detect + kill an orphan (disk-fresh save; never breaks the run)
					saveTask({ pid: info.pid, pidStartTime: info.pidStartTime ?? undefined });
				},
				onUpdate: opts.onLine,
				onStats: opts.onStats,
				onSteerable: (send) => {
					const key = `${plan.id}/${task.id}`;
					if (send) steerChannels.set(key, send);
					else steerChannels.delete(key);
				},
			});
		} catch (spawnErr: unknown) {
			// worker transport spawn rejected — record failure, write report, return clean
			const errMsg = spawnErr instanceof Error ? spawnErr.message : String(spawnErr);
			const failureReason = `spawn_failed: ${errMsg}`;
			const reportFile = reportPath(plan.id, task.id);
			ensureTaskDir(plan.id, task.id);
			writePrivateFile(reportFile, `<!-- failure: ${failureReason} -->\n\nWorker spawn rejected: ${errMsg}\n`);
			saveTask({
				status: "failed",
				failureReason,
				reportPath: reportFile,
				sessionPath: sessionFile,
				endedAt: now(),
				profile: opts.profile,
				model: opts.model,
				thinking: opts.thinking,
			});
			return { task, exitCode: null };
		}

		const extracted = extractReport(result.finalText, cfg);
		// Graceful-finish rule: a stop at the HARD context ceiling is
		// still a success when the worker delivered a valid final report.
		// "Valid" := result.finalText is non-empty after trimming — equivalently,
		// extracted.report is NOT the "(no final text)" fallback (extractReport caps
		// `text || "(no final text)"`, so it never returns an empty report).
		const overBudgetStop = result.failureReason === "context_budget_exceeded";
		const overTurnsStop = result.failureReason === "max_turns";
		// A hard-cap stop whose worker never wrote the report format: the last
		// assistant sentence is NOT a conclusion and must not travel as one —
		// turn-cap cutoffs repeatedly arrived as `✓ done (over turns)` with a
		// digest of "Now I'll make the edits. Batch 1: …". Replace the derived
		// digest with an explicit "no report" record and flag the task.
		const noReport = (overBudgetStop || overTurnsStop) && extracted.digestDerived;
		// one post-worker git snapshot, shared by the no-report digest, the failure
		// report and the task record so they always agree (DESIGN.md §5.2) — it is taken
		// BEFORE the digest is composed because the landed line is git-derived, and a
		// cut-off worker's own words are not the evidence for what it landed
		const postGit = cfg.gitRecord ? recordGitState(plan.repo) : null;
		const delta = preGit?.isGit && postGit?.isGit ? taskFileDelta(preGit, postGit, plan.repo) : null;
		const landed = delta ? landedFromDelta(delta) : undefined;
		if (noReport) {
			extracted.digest = noReportDigest({
				reason: overTurnsStop ? "max_turns" : "context_budget_exceeded",
				turns: result.turns,
				maxTurns: cfg.maxTurns,
				contextBudgetTokens: cfg.contextBudgetTokens,
				peakContextTokens: result.peakContextTokens,
				lastText: result.finalText === "(no final text)" ? "" : result.finalText,
				landed,
			});
			extracted.digestDerived = false; // the digest is now ours, not an excerpt
		}
		const gracefulFinish = (overBudgetStop || overTurnsStop) && result.finalText.trim() !== "";
		const failed = result.failureReason !== null && !gracefulFinish;
		const status = !failed ? "done" : result.failureReason === "aborted" ? "cancelled" : "failed";

		let reportText = extracted.report;
		if (noReport) {
			// loud, first thing in the on-disk report too: whoever opens the file must
			// not read a cut-off transcript as a finished report
			reportText =
				`<!-- no report: interrupted, report format never written -->\n\n# ⚠ No worker report\n\n${extracted.digest}\n\n---\n\n# Worker's raw final output\n\n` + reportText;
		}
		if (failed) {
			// partial report: last assistant text + git state (DESIGN.md §5.2)
			const extra: string[] = [`\n\n<!-- failure: ${result.failureReason} -->`];
			if (postGit?.isGit) {
				extra.push(`\n## Git State At Stop\n- HEAD: ${postGit.preSha ?? "?"}\n- dirty: ${postGit.dirty ? "yes" : "no"}`);
				if (postGit.dirty) {
					extra.push(postGit.statusLines.map((l) => `  ${l}`).join("\n"));
					// size of the delta, not just porcelain lines: capped diffstat, indented like gitStatusBlock
					const diffstat = runGit(plan.repo, ["diff", "--stat", "HEAD"]);
					if (diffstat?.trim()) {
						const capped = capDiffstat(diffstat.trim());
						const indented = capped.split("\n").map((l) => (l.startsWith("  …") ? l : `  ${l}`));
						extra.push(`git diff --stat:\n${indented.join("\n")}`);
					}
				}
			}
			if (result.stderrTail.trim()) {
				extra.push(`\n## Worker stderr\n\`\`\`\n${result.stderrTail.trim()}\n\`\`\``);
			}
			reportText += extra.join("\n");
		} else if (gracefulFinish) {
			// graceful-finish: hard-ceiling stop that still produced a valid report
			reportText += overBudgetStop
				? `\n\n<!-- over-budget: peak ${result.peakContextTokens} tokens > ceiling ${cfg.contextBudgetTokens} tokens -->`
				: `\n\n<!-- over-turns: ${result.turns} turns > cap ${cfg.maxTurns} turns -->`;
		}

		ensureTaskDir(plan.id, task.id);
		// Mid-task steering heads the report as executor metadata, ABOVE the worker's text and
		// never inside it (§7.5): the report is read in the `/plan` pager — or by hand — with no
		// plan.json beside it, and whoever reads it alone must be able to tell a course change
		// the worker chose from one it was told to make. Truncated here, full text in the task.
		if (result.steerings?.length) reportText = `${steeringHeader(result.steerings)}\n\n${reportText}`;
		writePrivateFile(reportFile, reportText);
		// the worker (a separate pi process) creates session.jsonl under its
		// own umask — tighten it now that the worker is done (best-effort).
		try {
			if (fs.existsSync(sessionFile)) fs.chmodSync(sessionFile, 0o600);
		} catch {
			/* best-effort */
		}

		saveTask({
			status,
			// graceful finish: the done+overBudget distinction is carried by overBudget
			failureReason: gracefulFinish ? null : result.failureReason,
			// graceful-finish: hard-ceiling stop that still produced a valid report
			overBudget: (gracefulFinish && result.failureReason === "context_budget_exceeded") || undefined,
			// graceful-finish: turn-cap stop that still produced a valid handoff report
			overTurns: (gracefulFinish && result.failureReason === "max_turns") || undefined,
			digest: extracted.digest,
			digestDerived: extracted.digestDerived || undefined,
			// a cap stop with no report at all: `digest` is the executor's record of
			// the interruption, not a summary of completed work
			reportMissing: noReport || undefined,
			// how long the handoff window actually took (only set when the turn cap fired) —
			// the measurement that turns handoffGraceMs from a guess into a decision
			handoffMs: result.handoffMs,
			reportPath: reportFile,
			sessionPath: sessionFile,
			dirtyAfter: postGit?.dirty,
			// changedFiles = what THIS task did, by CONTENT (DESIGN.md §10): a file that was
			// already dirty at task start and got rewritten by the worker counts, and a dirty
			// file the worker never touched does not. preDirtyCount qualifies an empty list so
			// "the worker changed nothing" can never read as "git shows nothing"; dirtyAfter /
			// postSha stay whole-tree state. Without a usable pre snapshot: whole dirty tree.
			changedFiles: delta?.touched ?? postGit?.changedFiles,
			preDirtyCount: delta ? delta.preDirtyCount || undefined : undefined,
			changedFilesUnverified: delta?.unverified || undefined,
			// git-derived line counts for what this task landed (§10 tier A); omitted when
			// there is no git, so renderers print nothing rather than a false +0 −0
			landed,
			postSha: postGit?.preSha,
			steerings: result.steerings,
			peakContextTokens: result.peakContextTokens,
			turns: result.turns,
			usage: result.usage,
			endedAt: now(),
			// the record always reflects what actually ran
			profile: opts.profile,
			model: opts.model,
			thinking: opts.thinking,
		});

		// `task` carries every patch applied above (saveTask keeps the in-memory
		// record complete) — return it as the authoritative task record
		try {
			writeCumulativeArtifacts(plan, task, cfg);
		} catch {
			/* the artifact is a convenience; a failed write must not fail the task */
		}
		return { task, exitCode: result.exitCode };
	} finally {
		clearInterval(heartbeatTimer);
		// Last-resort steering revocation: `onSteerable(null)` normally closes the channel,
		// but a throw anywhere in the executor must not leave a sender pointing at a worker
		// that is gone (delete of an absent key is a no-op).
		steerChannels.delete(`${plan.id}/${task.id}`);
	}
}

// Cap on the covered-paths list `cumulative.stat.txt` writes when the diff was capped (the
// diff itself is capped separately, by cfg.cumulativeDiffCapBytes).
const CUMULATIVE_COVERED_LIST_CAP = 200;

/**
 * Write the plan's cumulative delta artifacts: after every task,
 * `~/.pi/plans/<id>/cumulative.diff` (working tree vs the plan's baseline sha) plus
 * `cumulative.stat.txt` (stat, baseline, untracked paths, truncation note). Purpose: an
 * independent verifier — or a human, or a crashed run's successor — reads ONE file
 * instead of re-deriving which change belongs to which task from raw git.
 *
 * Baseline = the first task that recorded a preSha (HEAD at the first task's start).
 * Returns the diff path, or null when there is nothing to write (no baseline, repo is
 * not git, or `gitRecord: false`). Callers wrap it in try/catch: an artifact is a
 * convenience and must never fail a dispatch.
 *
 * When the diff is capped, `cumulative.stat.txt` also lists every changed path with a
 * covered/not-covered marker (capped at `CUMULATIVE_COVERED_LIST_CAP` paths) — a reader
 * must be able to tell WHICH files the elision ate, or a half-delta artifact reads as
 * complete.
 */
export function writeCumulativeArtifacts(plan: Plan, task: Task, cfg: DelegationConfig): string | null {
	if (!cfg.gitRecord) return null;
	const base = plan.tasks.find((t) => t.preSha)?.preSha ?? task.preSha;
	if (!base) return null;
	const st = cumulativeState(plan.repo, base, cfg.cumulativeDiffCapBytes);
	if (!st) return null;
	const diffPath = path.join(planDir(plan.id), "cumulative.diff");
	const statPath = path.join(planDir(plan.id), "cumulative.stat.txt");
	const diffBytes = Buffer.byteLength(st.diff, "utf8");
	// When the diff was capped, name the paths the elision may have eaten. `covered: yes`
	// means the path's diff header/section start survives IN the capped file — the cut can
	// still fall inside a covered path's body (middle-out elides the middle of the whole
	// diff, not per-file), so `yes` is a floor, not a promise. A path whose header fell into
	// the cut region is `no` — that part of the delta is provably NOT in the artifact.
	let coveredSection = "";
	if (st.truncated && st.files.length > 0) {
		const shown = st.files.slice(0, CUMULATIVE_COVERED_LIST_CAP);
		const lines = shown.map(
			(p) =>
				`- ${p} — covered by cumulative.diff: ${st.diff.includes(` b/${p}`) ? "yes (header present; the cut may still fall inside)" : "NO — not in the artifact, verify against the git diff below"}`,
		);
		if (st.files.length > shown.length) lines.push(`… (+${st.files.length - shown.length} more paths not listed — verify against the git diff below)`);
		coveredSection = `\n## TRUNCATED: every changed path, covered by cumulative.diff (cap ${cfg.cumulativeDiffCapBytes} B, ${st.removedBytes} B elided middle-out; list capped at ${CUMULATIVE_COVERED_LIST_CAP} paths)\n${lines.join("\n")}\nWhen anything says NO — or the list is capped, or in doubt — verify against \`git diff ${base}\` directly.\n`;
	}
	const stat = [
		"# cumulative working-tree state vs the plan's baseline",
		`plan: ${plan.id}`,
		`baseline: ${base} (HEAD at the first task's start)`,
		`generated: ${new Date().toISOString()} after task: ${task.id}`,
		`diff: cumulative.diff (${diffBytes} bytes${st.truncated ? ` — CAPPED middle-out at ${cfg.cumulativeDiffCapBytes}: ${st.removedBytes} bytes elided; the covered-paths section below names what the cut removed; read the files for the cut region` : ", complete"})`,
		...(coveredSection ? [coveredSection] : []),
		"",
		`## git diff --stat ${base}`,
		st.stat || "(no tracked changes)",
		"",
		"## untracked paths — NOT included in cumulative.diff (git diff cannot); read them if they matter",
		st.untracked.length ? st.untracked.map((p) => `- ${p}`).join("\n") : "(none)",
		"",
	].join("\n");
	writePrivateFile(diffPath, st.diff);
	writePrivateFile(statPath, stat);
	return diffPath;
}

// ---------------------------------------------------------------- scout → active-plan artifact copy

/** Slug for a scout's artifact dir / widget line (shared so the two always agree). */
function scoutSlug(title: string): string {
	return (
		title
			.replace(/[^A-Za-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40)
			.replace(/-+$/, "") || "scout"
	);
}

/**
 * Realpath compare of two repo paths (scouts ↔ plans, §7.4 + §9): equal after realpath resolve
 * means the same working tree. Any failure to resolve (path gone, not a dir) is "different" —
 * these comparisons only ever *grant* an attribution, so an error must fall closed.
 */
function sameRepo(a: string | undefined, b: string | undefined): boolean {
	if (!a || !b) return false;
	try {
		return fs.realpathSync(a) === fs.realpathSync(b);
	} catch {
		return false;
	}
}

/**
 * Recent scout reports for one repo, newest first (PROPOSAL §9 — the discoverability half: a
 * previous scout's report being FINDABLE is what turns a throwaway probe into a reusable input).
 * Scans the plan store for scratch plans (`goal` starts with `scout:`) whose repo matches
 * `repo` (realpath). `listPlans()` already skips an unreadable/corrupt plan.json and never
 * throws, so this cannot throw out of `plan_status`. Cap 5; empty array = omit the block.
 */
const RECENT_SCOUTS_CAP = 5;
function recentScoutReports(repo: string): { id: string; status: string; reportPath: string }[] {
	const found: { id: string; createdAt: string; status: string; reportPath: string }[] = [];
	for (const p of listPlans()) {
		if (typeof p.goal !== "string" || !p.goal.startsWith("scout:")) continue;
		if (!sameRepo(p.repo, repo)) continue;
		const last = p.tasks[p.tasks.length - 1];
		if (!last?.reportPath) continue;
		found.push({ id: p.id, createdAt: p.createdAt ?? "", status: last.status, reportPath: last.reportPath });
	}
	// createdAt (ms precision) because plan ids are only second-granular and get a `-N` collision
	// suffix, so id order is not reliably time order for scouts dispatched in the same second.
	found.sort((a, b) => (b.createdAt < a.createdAt ? -1 : b.createdAt > a.createdAt ? 1 : b.id < a.id ? -1 : 1));
	return found.slice(0, RECENT_SCOUTS_CAP).map(({ id, status, reportPath }) => ({ id, status, reportPath }));
}

/**
 * Copy a scout's durable output into the ACTIVE plan's artifact dir (§7.4): the scratch plan
 * is terminal and absent from `plan_status`/the recovery scan, so without this copy a
 * scout's findings are reachable only through an unrelated timestamped dir. The copy is the
 * WHOLE scratch artifact dir (everything the scout wrote there, not just `report.md`) plus
 * `report.md` itself — the mission tells every worker its artifact dir is durable, and when a
 * plan is active this copy is what makes that promise true for a scout too. Lands beside the
 * per-task dirs as `artifacts/scout-<n>-<slug>-<scratch-plan-id>/`: the scratch plan id (a
 * timestamp, unique per plan) is what makes the name collision-proof where `<n>` alone is
 * not — a deleted scout dir lets `<n>` repeat, and two scouts in the same second would share
 * it. Pure convenience — wrapped in try/catch by the caller, exactly like
 * `writeCumulativeArtifacts`, so a copy failure can never fail a scout.
 *
 * The CALLER must first verify the active plan's repo matches the scout's (realpath) — a scout
 * run in repo B must not be attributed to a plan in repo A, because the recent-scouts list,
 * the artifacts listing and `final-report.md` all have to agree about which plan a scout
 * belongs to. Consistency beats convenience here.
 */
function copyScoutArtifactsToActivePlan(activePlanId: string, scratchPlanId: string, taskId: string, reportSrc: string | undefined, title: string): string | null {
	const hasReport = !!reportSrc && fs.existsSync(reportSrc);
	const scratchArt = artifactDir(scratchPlanId, taskId);
	let hasArtifacts = false;
	try {
		hasArtifacts = fs.existsSync(scratchArt) && fs.readdirSync(scratchArt).length > 0;
	} catch {
		/* unreadable scratch dir → treat as absent; the report copy can still proceed */
	}
	if (!hasReport && !hasArtifacts) return null;
	const root = ensureArtifactsDir(activePlanId);
	let existing: string[] = [];
	try {
		existing = fs.readdirSync(root).filter((n) => n.startsWith("scout-"));
	} catch {
		/* no artifacts dir yet (ensureArtifactsDir just failed best-effort) — start at 1 */
	}
	const slug = scoutSlug(title);
	const dir = path.join(root, `scout-${existing.length + 1}-${slug}-${scratchPlanId}`);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		fs.chmodSync(dir, 0o700); // explicit: mkdir's mode is umask-masked
	} catch {
		/* best-effort */
	}
	if (hasReport) fs.copyFileSync(reportSrc as string, path.join(dir, "report.md"));
	if (hasArtifacts) {
		try {
			fs.cpSync(scratchArt, dir, { recursive: true });
		} catch {
			/* best-effort: a partial copy still beats losing the whole scratch dir */
		}
	}
	return dir;
}

// ---------------------------------------------------------------- conductor result text

function nextStepNudge(plan: Plan): string {
	const done = plan.tasks.filter((t) => t.status === "done").length;
	// count, don't hard-code: pi can run sibling tool calls concurrently, so a
	// plan_status/set_outlook may legitimately observe a running task
	const running = plan.tasks.filter((t) => t.status === "running").length;
	return `Plan ${plan.id} active: ${plan.outlook.length} outlook item(s), ${done}/${plan.tasks.length} task(s) done, ${running} running — dispatch the next task, update the outlook (set_outlook), or complete the plan (complete_plan) after verifying.`;
}

/**
 * Effective-profile echo for tool results: the dispatch_task
 * DESCRIPTION only carries a GLOBAL-config summary (frozen at registration),
 * so the EFFECTIVE table — repo-level `.pi/delegation.json` merged over
 * global, each profile with its effective budget (own, else the merged
 * global default), the default marked only when configured — is echoed in
 * the start_plan result and in every dispatch_task result. Empty when no
 * profiles are configured.
 */
function profileEchoBlock(plan: Plan): string {
	const table = renderProfileTable(
		loadConfig(plan.repo),
		`Effective model profiles for this plan's repo (global config + repo .pi/delegation.json; repo entries override same-named global ones):`,
	);
	return table ? `${table}\n` : "";
}

/**
 * The one-line record of mid-task steering that heads a task's report.md (§7.5).
 *
 * Deliberately visually separate from the worker's own words (a labelled blockquote, first
 * thing in the file) rather than appended to the body: the body is the worker's claim about
 * its work, and the point of the note is that something OUTSIDE the worker changed it. Notes
 * are clipped and capped here because the report is a reading surface; `Task.steerings` keeps
 * every full note, and the worker's session file keeps the exact framed text it received.
 */
function steeringHeader(notes: SteerNote[]): string {
	const clip = (s: string, n: number) => {
		const one = s.replace(/\s+/g, " ").trim();
		return one.length > n ? `${one.slice(0, n - 1)}…` : one;
	};
	const shown = notes.slice(0, 4).map((n) => `${n.source}@turn ${n.turnAtSend ?? "?"} “${clip(n.text, 60)}”`);
	if (notes.length > shown.length) shown.push(`+${notes.length - shown.length} more`);
	return (
		`> **Executor note — mid-task steering:** ${notes.length} note(s) reached this worker while it ran: ` +
		`${shown.join("; ")}. The framing is the executor's, the words are the sender's; full text in plan.json (\`tasks[].steerings\`) ` +
		`and the framed text the worker saw is in its session file.`
	);
}

/** Full tool result text for a finished dispatch (what the conductor LLM reads). */
function formatDispatchResult(plan: Plan, t: Task): string {
	const icon = t.status === "done" ? "✓" : t.status === "cancelled" ? "↷" : "✗";
	const lines: string[] = [];
	const interrupted = t.reportMissing ? " — ⚠ NO REPORT (cut off)" : "";
	lines.push(
		`${icon} ${t.id} "${t.title}" — ${t.status}${t.overBudget ? " (over budget)" : t.overTurns ? " (over turns)" : t.failureReason ? ` (${t.failureReason})` : ""}${interrupted}`,
	);
	// git's answer, ABOVE the worker's claim: what actually landed in the tree.
	// Silent when there is no git record (no repo, gitRecord off, or an older
	// plan), where `changed files:` below carries the whole message.
	const landed = landedSummary(t);
	if (landed) lines.push(landed);
	if (t.digest) lines.push(`Digest${t.digestDerived ? " (derived — worker omitted `### Digest`)" : ""}:\n${t.digest}`);
	lines.push(`changed files: ${changedFilesSummary(t)}`);
	lines.push(`turns ${t.turns ?? 0} · ctx peak ${formatTokensK(t.peakContextTokens ?? 0)} · ${usageString(t.usage)}`);
	// the handoff window's measured cost, when the turn cap fired (§5.2)
	const handoff = handoffLabel(t.handoffMs, t.reportMissing);
	if (handoff) lines.push(handoff);
	if (t.verifies) lines.push(`verifies: ${t.verifies} — this task's job was to check that task's work, not to fix it`);
	// who talked to the worker mid-flight, and when — the record distinguishes "it did this
	// on its own" from "someone told it to at turn N" (§7.5)
	if (t.steerings?.length) {
		const bySource = new Map<string, number>();
		for (const n of t.steerings) bySource.set(n.source, (bySource.get(n.source) ?? 0) + 1);
		lines.push(
			`steered: ${t.steerings.length} note(s) — ${[...bySource].map(([s, c]) => `${c} ${s}`).join(", ")} — at turn(s) ${t.steerings.map((n) => n.turnAtSend ?? "?").join(", ")}`,
		);
	}
	// the plan-wide delta the next (verification) task should read instead of re-deriving it
	if (fs.existsSync(path.join(planDir(plan.id), "cumulative.diff"))) {
		lines.push(`cumulative diff of the plan so far: ${path.join(planDir(plan.id), "cumulative.diff")} (+ cumulative.stat.txt)`);
	}
	// what the worker left in its durable artifact dir (§7.4). Directory LISTING only —
	// the engine never reads artifact bytes. Silent when empty (the common case).
	{
		const adir = artifactDir(plan.id, t.id);
		const listing = listDirListing(adir);
		if (listing && listing.entries.length > 0) lines.push(`artifacts: ${adir} — ${formatDirListing(listing)} (durable; listing only, contents not read)`);
	}
	if (t.reportPath) lines.push(`report: ${t.reportPath}`);
	// resume hint only when the resume guard (IS_RESUMABLE_TASK) will accept it —
	// a plain done task's session is not resumable
	if (t.sessionPath) lines.push(`worker session: ${t.sessionPath}${IS_RESUMABLE_TASK(t) ? ` (resume with resumeTaskId="${t.id}")` : ""}`);
	if (t.overBudget) {
		lines.push(`Over budget: peak ${t.peakContextTokens} exceeded the ceiling — the report may be incomplete: accept it, or resume via resumeTaskId="${t.id}".`);
	} else if (t.reportMissing) {
		lines.push(
			`NO REPORT: the worker was cut off (${t.turns ?? 0} turns) without writing the report format and no handoff arrived. The digest above is the executor's record of the interruption, NOT a summary of completed work — verify with git, then resume via resumeTaskId="${t.id}" or re-dispatch with a narrower mission and a larger maxTurns.`,
		);
	} else if (t.overTurns) {
		lines.push(
			`Over turns: ${t.turns ?? 0} turns reached the turn cap — the handoff report may be incomplete: accept it, or resume via resumeTaskId="${t.id}" for a fresh turn budget.`,
		);
	} else if (t.status !== "done") {
		lines.push(`Failure decision is yours: re-run fresh (sharpen the mission), resume via resumeTaskId="${t.id}", re-scope, or drop from the outlook — say what you chose.`);
	}
	const echo = profileEchoBlock(plan);
	if (echo) lines.push(echo.trimEnd());
	lines.push(nextStepNudge(plan));
	return lines.join("\n");
}

// ---------------------------------------------------------------- entry

export default function (pi: ExtensionAPI) {
	piApi = pi;

	// startup recovery scan (DESIGN.md §5.4 step 1)
	// kill + report orphaned workers after a sudden death
	pi.on("session_start", async (_event, ctx) => {
		lastUiCtx = ctx as UiCtx;
		let changed: Plan[];
		const orphans: { planId: string; taskId: string; pid: number }[] = [];
		try {
			changed = recoverStalePlans(Date.now(), undefined, (info) => orphans.push(info));
		} catch (err) {
			console.error(`[delegation] recovery scan failed: ${err}`);
			return;
		}
		if (changed.length > 0) {
			let summary = changed.map((p) => `${p.id} (${p.repo}) — ${p.tasks.filter((t) => t.status === "interrupted").length} interrupted task(s)`).join("; ");
			if (orphans.length > 0) {
				summary += `; killed ${orphans.length} orphan worker process(es): ${orphans.map((o) => `${o.taskId}@${o.planId} (pid ${o.pid})`).join(", ")}`;
			}
			notifyUser(ctx, `Recovery: marked stale running tasks interrupted — ${summary}`, orphans.length > 0 ? "warning" : "info");
		}
		// rebind ownership + widget for this session (the delegation
		// tools are always active — no setActiveTools on rebind, KV-stable)
		try {
			refreshOwnership(ctx);
			const plan = getActivePlan();
			if (plan) setPlanWidget(ctx, plan, null);
			else clearPlanWidget(ctx);
		} catch (err) {
			console.error(`[delegation] session_start setup failed: ${err}`);
		}
		// review gate: restart recovery — an unapproved plan stays blocked
		// across a restart, because the gate lives on disk in plan.json, not in memory.
		try {
			const rplan = getActivePlan();
			if (rplan?.review?.status === "pending") {
				notifyUser(ctx, `Plan ${rplan.id} review still pending — approve with /plan (key a) or /planreview approve.`, "info");
			}
		} catch {
			/* review recovery is best-effort — never block session start */
		}
	});

	// (re)inject the conductor protocol when compaction removed it (§8.2)
	pi.on("before_agent_start", (_event, ctx) => {
		const plan = getActivePlan();
		if (!plan) return undefined;
		let cfg: DelegationConfig;
		try {
			cfg = loadConfig(plan.repo);
		} catch (err) {
			// A bad config must never break agent start: skip protocol
			// re-injection this round; the C4 error still surfaces at dispatch.
			console.warn(`[delegation] before_agent_start: skipping protocol re-injection — config error: ${err}`);
			return undefined;
		}
		const profileTable = renderProfileTable(cfg);
		return protocolInjection(ctx, plan, profileTable, cfg.contextBudgetTokens);
	});

	registerTools(pi);

	// /plan overlay (DESIGN.md §9.2) — TUI: custom component; other modes: text summary.
	pi.registerCommand("plan", {
		description: "Delegation plan: tasks, outlook, report browser (r), live worker tail (l) — TUI overlay; text summary in other modes",
		handler: async (_args, ctx) => {
			if (ctx.mode === "tui" && ctx.hasUI && typeof ctx.ui?.custom === "function") {
				await ctx.ui.custom<void>(
					(tui, theme, _keybindings, done) =>
						new PlanOverlayComponent({
							tui: tui as unknown as { requestRender(): void; terminal: { columns: number; rows: number } },
							theme: theme as unknown as { fg(color: string, text: string): string; bold(text: string): string },
							done: () => done(undefined),
							getSnapshot: () => {
								const plan = getActivePlan();
								let recoverable: Plan[] = [];
								try {
									recoverable = listRecoverablePlans().filter((p) => p.id !== plan?.id);
								} catch {
									/* disk read failure — overlay shows what it has */
								}
								return {
									plan,
									recoverable,
									running: overlayState.running,
									liveLines: overlayState.liveTail.slice(),
									livePath: overlayState.livePath,
									livePartial: overlayState.livePartial,
								};
							},
							// 'a' in the overlay approves the review manually (manual evidence)
							approveReview: () => {
								const p = getActivePlan();
								if (p) manualApproveReview(ctx as UiCtx, p);
							},
							// 'n' in the live view composes a note to the running worker (§7.5).
							// Same channel as steer_worker, different labelled source.
							steerRunning: (text) => {
								const p = getActivePlan();
								if (!p) return { ok: false, why: "no active plan" };
								// This session's own live task first (the overlay's `running` line is
								// session-local too); fall back to any task still marked running whose
								// channel this process holds.
								const live = overlayState.running?.taskId ?? p.tasks.find((x) => x.status === "running" && steerChannels.has(`${p.id}/${x.id}`))?.id;
								if (!live) return { ok: false, why: "no task running in this session" };
								const trimmed = text.trim();
								if (!trimmed) return { ok: false, why: "empty note" };
								const send = steerChannels.get(`${p.id}/${live}`);
								if (!send) return { ok: false, why: `no live channel for ${live}` };
								return send(trimmed, "human") ? { ok: true } : { ok: false, why: "the worker's stdin rejected it" };
							},
						}),
				);
				return;
			}
			// non-TUI (print/json): plain text summary instead (§9.2)
			const plan = getActivePlan();
			const lines = plan ? [planSummaryText(plan, overlayState.running)] : ["No active plan in this session (start one with start_plan)."];
			let stale: Plan[] = [];
			try {
				stale = listRecoverablePlans().filter((p) => p.id !== plan?.id);
			} catch {
				/* ignore */
			}
			if (stale.length > 0) {
				lines.push("", "Non-terminal plans on disk (recovery affordance):");
				for (const p of stale) {
					const age = formatDuration(Date.now() - new Date(p.updatedAt).getTime());
					lines.push(`  ${p.id} — ${p.goal} — repo ${p.repo} — ${p.tasks.length} task(s) — updated ${age === "unknown" ? "at unknown time" : `${age} ago`}`);
				}
			}
			emit(ctx, lines.join("\n"));
		},
	});

	// /planreview — review gate, headless (status/approve/show/resubmit).
	pi.registerCommand("planreview", {
		description: "Review gate (headless): /planreview [status|approve|show|resubmit]",
		handler: async (args, ctx) => {
			lastUiCtx = ctx as UiCtx;
			const parts = (args ?? "").trim().split(/\s+/).filter(Boolean);
			const plan = getActivePlan();
			if (!plan) {
				emit(ctx, "No active plan in this session.");
				return;
			}
			const cmd = (parts[0] || "status").toLowerCase();
			if (cmd === "status") {
				if (!plan.review) {
					emit(ctx, `plan ${plan.id}: no review state (reviewGate off or legacy plan).`);
					return;
				}
				const r = plan.review;
				const drift = r.status === "approved" && r.reviewedVersion < plan.version ? ` (reviewed@v${r.reviewedVersion}, now v${plan.version})` : "";
				const docDrift = reviewDriftCheck(plan);
				const driftNote =
					docDrift === null
						? ""
						: docDrift.hash === null
							? " — ⚠ plan doc not readable, cannot verify it still matches the approval"
							: docDrift.drifted
								? ` — ⚠ DOC DRIFTED since approval (${describeDocDrift(docDrift.shape)}): the gate re-arms at the next dispatch; re-approve (/plan key a, or /planreview approve)`
								: "";
				const lines = [`review: ${r.status}${drift}${driftNote}${r.source ? ` [${r.source}]` : ""}`, `  doc: ${r.file}`];
				if (r.contentHash) lines.push(`  hash: ${r.contentHash.slice(0, 16)}…`);
				if (r.approvedAt) lines.push(`  approved: ${r.approvedAt}`);
				if (r.feedback) lines.push(`  feedback: ${r.feedback.slice(0, 300)}`);
				emit(ctx, lines.join("\n"));
			} else if (cmd === "approve") {
				manualApproveReview(ctx as UiCtx, plan);
			} else if (cmd === "show") {
				const content = readReviewDoc(plan);
				if (content === null) {
					emit(ctx, plan.review ? `review doc not found on disk: ${plan.review.file}` : "no review state on this plan.");
					return;
				}
				emit(ctx, content.length > 4000 ? `${content.slice(0, 4000)}\n… [truncated ${content.length - 4000} chars]` : content);
			} else if (cmd === "resubmit") {
				await resubmitReview(ctx as UiCtx, plan);
			} else {
				emit(ctx, "Usage: /planreview [status|approve|show|resubmit]");
			}
		},
	});

	// hidden dev command to exercise the worker runner.
	//   /delegation-test <mission>              fresh run (scratch plan in ~/.pi/plans)
	//   /delegation-test --resume <planId>      resume last resumable task of a plan
	//   /delegation-test --resume <planId>:tN   resume a specific task
	pi.registerCommand("delegation-test", {
		description: "Dev: exercise the delegation worker runner (PiDelegation)",
		handler: async (args, ctx) => {
			try {
				await runDelegationTest(args, ctx);
			} catch (err) {
				const e = err instanceof Error ? err : new Error(String(err));
				console.error(`[delegation-test] ${e.stack ?? e.message}`);
				emit(ctx, `delegation-test error: ${e.message}`);
			}
		},
	});
}

// ---------------------------------------------------------------- tools (§8.1)
//
// all eight tools are registered always-active (KV-stable: no setActiveTools
// ever, so the request prefix stays cacheable). The "no plan" guard for
// dispatch_task/set_outlook/complete_plan is the runtime check in their
// execute functions, not tool hiding.

// outlook item = back-compat bare string OR "Epic sub-task" object
// {title, profile?, detail?, mission?} (types.ts OutlookItem).
// Outlook item: the OBJECT form is what the model sees — an item is always a task
// with a title and three optional fields. (It used to be Union([String, Object]);
// pi renders a union as its one-line description, so the object
// branch was invisible in the prompt and the conductor passed bare titles for
// almost every item, silently dropping the detail/mission it had written. Bare strings are still
// accepted at runtime — pi does not schema-validate args — and normalized to
// { title } by plan-store's normalizeOutlook.)
const OUTLOOK_ITEM_SCHEMA = Type.Object({
	title: Type.String({ description: "Short task title (one line)" }),
	profile: Type.Optional(Type.String({ description: "Intended model profile name" })),
	detail: Type.Optional(Type.String({ description: "1-3 sentences: what this task will do and why" })),
	mission: Type.Optional(Type.String({ description: "Optional pre-drafted full mission text (advisory — the conductor adapts it at dispatch)" })),
});

// Echo back the STORED
// outlook shape in start_plan/set_outlook results so the conductor can
// self-correct against what actually landed (the local model has been observed
// silently dropping structured fields). One line per item: compact form via
// renderOutlookItem + a field-presence suffix for object items — NEVER the
// full detail/mission text (context bloat). Bare strings render exactly as given.
function outlookEchoLine(item: string | OutlookItem, index: number): string {
	if (typeof item === "string") return `  ${index + 1}. ${item}`;
	const present = [item.detail ? "detail" : null, item.mission ? "mission" : null].filter(Boolean).join(", ");
	return `  ${index + 1}. ${renderOutlookItem(item)} (${present || "title only"})`;
}

function outlookEchoLines(items: Array<string | OutlookItem>): string {
	return items.map((item, i) => outlookEchoLine(item, i)).join("\n");
}

// Standing rules (`Plan.notes`, types.ts): the write-boundary ceiling. Two layers by design —
// the WRITE rejects above this so the conductor is told to trim while trimming is cheap (the
// rules still exist only in its context), and the INJECTION caps middle-out at
// STANDING_RULES_INJECT_MAX_BYTES (`prompts.ts`, 2048 — exactly half this) so a rules blob can
// never crowd out the mission of a task dispatched later, by a plan that grew its rules one
// append at a time.
const PLAN_NOTES_MAX_BYTES = 4096;
// Echo length in the set_plan_notes result — enough to confirm what landed, short of re-reading it.
const PLAN_NOTES_ECHO_CHARS = 200;

/**
 * Join an appended standing-rule onto existing notes: trim, drop blank lines, skip a line the
 * plan already carries, and join with a blank line.
 *
 * De-duplication is LINE-wise (exact match after trim). The failure this guards is the
 * conductor re-stating a lesson it already set — with a plain join that stacks duplicates,
 * and every duplicate spends the 4096-byte write budget and, at injection, 2 KiB of every
 * later mission. Line-wise is deliberately the whole rule: two lessons phrased differently
 * are two lessons, and a smarter similarity test would silently delete a constraint someone
 * meant to add.
 */
export function appendPlanNotes(existing: string | undefined, addition: string): string {
	const cur = (existing ?? "")
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l !== "");
	const lines = addition
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l !== "");
	for (const line of lines) if (!cur.includes(line)) cur.push(line);
	return cur.join("\n\n");
}

function registerTools(pi: ExtensionAPI): void {
	pi.registerTool({
		name: "start_plan",
		label: "Start Plan",
		description:
			"Start a delegation plan in this session: creates ~/.pi/plans/<id>/plan.json with a goal, target repo and an advisory outlook. One active plan per session. Workers then run one at a time via dispatch_task. Only for work that genuinely spans multiple tasks or would bloat this session's context — trivial one-shot edits should be done directly, not planned.",
		promptSnippet: "Start a delegation plan for this session (goal + advisory outlook)",
		promptGuidelines: [
			"Use start_plan ONLY when the work genuinely spans 2+ tasks or would bloat this session's context (long research, many files). For trivial one-shot work — version bumps, typo fixes, single small edits — do it directly with edit/bash and do NOT create a plan. One active plan per session; advance it with dispatch_task.",
		],
		parameters: Type.Object({
			goal: Type.Optional(Type.String({ description: "What the plan accomplishes (1-2 sentences). Optional when planFile has a '# <goal>' heading." })),
			repo: Type.Optional(Type.String({ description: "Absolute path of the target repo (default: current working directory)" })),
			outlook: Type.Optional(
				Type.Array(OUTLOOK_ITEM_SCHEMA, {
					description:
						"Advisory ordered list of intended tasks (~5-20 items); each item is an object {title, profile?, detail?, mission?} — a bare title string is also accepted but carries no intent for the reviewer",
				}),
			),
			planFile: Type.Optional(
				Type.String({
					description:
						"Repo-relative markdown plan of record (preferred): the extension copies it into the plan dir, derives goal/outlook from it (overridable), and opens the human review gate.",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			lastUiCtx = ctx as UiCtx;
			const sf = sessionFileOf(ctx);
			const existing = sf ? listRecoverablePlans().find((p) => p.ownerSession === sf) : undefined;
			if (existing) {
				throw new Error(`This session already owns active plan ${existing.id} — advance it with plan_status / dispatch_task (one active plan per session).`);
			}
			const repo = params.repo ? path.resolve(ctx.cwd, params.repo) : ctx.cwd;
			let repoIsDir = false;
			try {
				repoIsDir = fs.statSync(repo).isDirectory();
			} catch {
				/* missing path or dangling symlink → not a directory */
			}
			if (!repoIsDir) {
				throw new Error(`repo not found or not a directory: ${repo}`);
			}
			let goal = params.goal ?? "";
			let outlook: Array<string | OutlookItem> = normalizeOutlook(params.outlook);
			let planDocContent: string | null = null;
			if (params.planFile) {
				const abs = path.resolve(repo, params.planFile);
				if (abs !== repo && !abs.startsWith(repo + path.sep)) {
					throw new Error(`planFile must stay inside the repo: ${params.planFile}`);
				}
				if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
					throw new Error(`planFile not found (or not a file): ${params.planFile}`);
				}
				planDocContent = fs.readFileSync(abs, "utf8");
				const parsed = parsePlanFile(planDocContent);
				if (!goal.trim() && parsed.goal) goal = parsed.goal;
				if (outlook.length === 0 && parsed.outlook.length > 0) {
					outlook = normalizeOutlook(parsed.outlook);
				}
			}
			if (!goal.trim()) {
				throw new Error("start_plan: goal required — pass goal, or planFile with a '# <goal>' heading.");
			}
			const plan = createPlan(goal, repo, outlook, undefined, sf ?? undefined);
			activePlanId = plan.id;
			setPlanWidget(ctx, plan, null);
			injectProtocolMessage(pi, ctx, plan);
			notifyUser(ctx, `Plan ${plan.id} started (${plan.outlook.length} outlook items, repo ${repo})`, "info");
			// review gate (DESIGN.md §5.5): doc of record + evidence, gate armed
			const cfg = loadConfig(repo);
			let reviewBlock = "";
			if (cfg.reviewGate !== "off") {
				const doc = planDocContent ?? renderPlanReviewMarkdown(plan, { now: new Date().toISOString() });
				const hash = sha256Hex(doc);
				const docRel = planDocContent ? path.relative(repo, path.resolve(repo, params.planFile as string)) : path.join(cfg.reviewDocDir, `${plan.id}.md`);
				atomicWrite(path.join(planDir(plan.id), "plan.md"), doc); // plan-dir copy (plan of record for workers)
				if (!planDocContent) writePlanDoc(repo, cfg.reviewDocDir, `${plan.id}.md`, doc);
				const prior = evidenceStore.findApprovedByHash(hash);
				if (prior) {
					plan.review = {
						status: "approved",
						source: prior.source,
						file: docRel,
						contentHash: hash,
						approvedAt: prior.at,
						feedback: prior.feedback,
						reviewedVersion: plan.version,
					};
					// a replayed approval is still an approval: record the baseline the first drift
					// on this plan will be classified against, or it would report no detail
					const replayBaseline = recordApprovedBytes(plan, doc);
					if (replayBaseline) plan.review.approvedBytesPath = replayBaseline;
					reviewBlock = "\nReview satisfied immediately (an identical document was already approved this session).";
				} else {
					plan.review = { status: "pending", file: docRel, contentHash: hash, reviewedVersion: plan.version };
					reviewBlock = `\nReview gate PENDING — dispatch_task is BLOCKED until the human approves the plan of record (${docRel}). Ask them to read that file, then approve it: /plan (key a) or /planreview approve. If they ask for changes, make targeted edits to the doc and /planreview resubmit re-arms the gate against the new doc hash.`;
				}
				savePlan(plan);
				evidenceStore.record({
					planId: plan.id,
					event: plan.review.status === "pending" ? "pending" : "approved",
					source: plan.review.source,
					contentHash: hash,
					at: new Date().toISOString(),
				});
			}
			return {
				content: [
					{
						type: "text",
						text:
							`Plan ${plan.id} created (repo: ${repo}).\n` +
							(plan.outlook.length ? `outlook (${plan.outlook.length}):\n${outlookEchoLines(plan.outlook)}\n` : "outlook (0): (none)\n") +
							profileEchoBlock(plan) +
							(plan.outlook.length < 2
								? "Note: 0-1 item plan — if the underlying request is a trivial one-shot edit, do it directly instead of dispatching, then clear this plan with a one-line complete_plan.\n"
								: "") +
							(plan.review?.status === "pending"
								? `Awaiting human review — do NOT dispatch yet.${reviewBlock}`
								: `Now dispatch the first task: dispatch_task(mission=...) — the mission must name exact file paths and acceptance criteria. One task at a time (serial).${reviewBlock}`),
					},
				],
				details: { planId: plan.id, repo, outlook: plan.outlook },
			};
		},
	});

	pi.registerTool({
		name: "dispatch_task",
		label: "Dispatch Task",
		description:
			"Run ONE worker on the active plan (serial; refuses a second dispatch while one runs). The worker gets a fresh session, the mission, optionally attached prior reports and (on resume) its own prior session. Long-running: streams live. Returns status, digest, changed files, usage/peak context and the report path. Model profiles: the table below (when global profiles exist) is a GLOBAL-config summary only — repo-level profiles and their effective budgets are NOT listed in this description; the effective profile table for the active plan's repo is echoed in the start_plan and dispatch_task results, so choose profiles from the most recently echoed table." +
			globalProfileTableSuffix(),
		promptSnippet: "Run one worker task serially on the active plan (long-running)",
		promptGuidelines: [
			"dispatch_task missions must name exact file paths and acceptance criteria; attach prior reports via attachReports when their content matters; when a fix task follows an audit task, say the files may have moved since the audit and to locate by text (quote the phrase), not by line number.",
			"Run exactly one dispatch_task at a time; after each result decide: next task / set_outlook / ask the user / complete_plan.",
		],
		parameters: Type.Object({
			mission: Type.String({
				description: "Full mission text: exact file paths, what to do, acceptance criteria",
			}),
			title: Type.Optional(Type.String({ description: "Short task title (default: first words of the mission)" })),
			attachReports: Type.Optional(
				Type.Array(Type.String(), {
					description: `Task ids whose full report.md to attach (e.g. ["t1"]). ${reportCapsHint()}`,
				}),
			),
			resumeTaskId: Type.Optional(
				Type.String({
					description:
						'Resume a task with its own worker session (it remembers its prior work). Two uses. (a) RECOVERY: a failed/interrupted/cancelled task, or a done one that finished over budget or with reportMissing (e.g. "t2"). (b) INQUIRY: a done task whose report is thin — ask it for the exact command it ran or the line it read; retrieval works, but do not ask it to justify a judgment call, it will retrofit one. RESUME when its context is what you need; re-run fresh (no resumeTaskId) when the MISSION was wrong',
				}),
			),
			verifies: Type.Optional(
				Type.String({
					description:
						'Task id whose work this task independently verifies (e.g. "t7"). A convention, not an engine mode: the verifier does NOT fix — it reads the plan\'s cumulative.diff and applies whatever criteria you name in the mission (repo gate commands, a scored rubric with a pass threshold, a reading-lens review), then reports; the task is recorded with verifies: "t7" so /plan, plan_status and final-report show "t7 verified by <this id>".',
				}),
			),
			contextBudgetTokens: Type.Optional(
				Type.Number({
					description:
						"Per-task context HARD-ceiling override (graceful-abort threshold; precedence: dispatch param > profile > global; the wrap-up nudge fires once at 75% of the effective budget)",
				}),
			),
			maxTurns: Type.Optional(
				Type.Number({
					description: `Per-task turn cap override (default ${DEFAULT_CONFIG.maxTurns}). Size it: a mechanical edit needs ~15–25, code-with-tests ~40–60, code+tests+verification 90–130. At the cap the worker is asked for a handoff report and gets ${Math.round(DEFAULT_CONFIG.handoffGraceMs / 1000)}s to write it; a task cut off with no report is recorded reportMissing — NOT a conclusion (docs: CONDUCTING.md §Sizing).`,
				}),
			),
			profile: Type.Optional(Type.String({ description: "Model profile name (see available profiles). Omit for the default." })),
			model: Type.Optional(Type.String({ description: 'Explicit model override "provider/id" (wins over profile)' })),
			thinking: Type.Optional(Type.String({ description: "Explicit thinking-level override: off|minimal|low|medium|high|xhigh (wins over profile)" })),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const plan = getActivePlan();
			if (!plan) throw new Error("No active plan in this session — call start_plan first.");
			if (isBusy(plan.id)) {
				throw new Error(`Plan ${plan.id} already has a running task — wait for it to finish (serial execution).`);
			}
			const cfg = loadConfig(plan.repo);
			lastUiCtx = ctx as UiCtx;

			// review gate (DESIGN.md §5.5): dispatch requires approval evidence (hard) or warns (advisory)
			if (plan.review && plan.review.status === "pending") {
				if (cfg.reviewGate === "hard") {
					throw new Error(
						`dispatch_task blocked: plan ${plan.id} is awaiting human review (doc: ${plan.review.file}). ` +
							`Have the human review that file and approve it — /plan (key a) or /planreview approve. (reviewGate: hard)`,
					);
				}
				notifyUser(ctx, `reviewGate advisory: plan ${plan.id} is still awaiting review — dispatching anyway.`, "warning");
			}

			// post-approval doc drift (DESIGN §5.5: "an edited doc is a different doc, so
			// a drifted plan cannot inherit an older approval"): re-verify the doc of
			// record's hash against the approval evidence on every dispatch.
			const drift = reviewDriftCheck(plan);
			if (drift?.drifted && plan.review) {
				const nowHash = drift.hash as string;
				const changed = describeDocDrift(drift.shape);
				plan.review.status = "pending";
				plan.review.contentHash = nowHash;
				delete plan.review.source;
				delete plan.review.approvedAt;
				delete plan.review.feedback;
				clearApprovedBytes(plan);
				savePlan(plan);
				evidenceStore.record({ planId: plan.id, event: "pending", contentHash: nowHash, at: new Date().toISOString() });
				// The human hears it now, not when the conductor reports a rejected dispatch; the
				// classification says whether there is anything to read before they approve.
				announceReviewRearm(ctx, plan, `the plan of record (${plan.review.file}) changed after approval (${changed}). `);
				if (cfg.reviewGate === "hard") {
					throw new Error(
						`dispatch_task blocked: plan ${plan.id}'s plan of record (${plan.review.file}) changed after approval — the gate is re-armed (an edited doc is a different doc). What changed: ${changed}. ` +
							`The human must re-approve the changed doc — approval binds the doc as it now stands, so read it first: /plan (key a) or /planreview approve.`,
					);
				}
				notifyUser(ctx, `reviewGate advisory: plan ${plan.id}'s plan of record changed after approval (${changed}) — gate re-armed, dispatching anyway.`, "warning");
			}
			// …and "unreadable" is its own case, not a silent pass: an approved plan whose doc
			// of record has vanished cannot prove the human's approval still refers to real
			// bytes, so a hard gate refuses and re-arms exactly as it does on drift. (With the
			// old mirror fallback this branch could not fire while the mirror survived.)
			else if (drift && drift.hash === null && plan.review && cfg.reviewGate === "hard") {
				plan.review.status = "pending";
				delete plan.review.source;
				delete plan.review.approvedAt;
				delete plan.review.feedback;
				clearApprovedBytes(plan);
				savePlan(plan);
				evidenceStore.record({ planId: plan.id, event: "pending", contentHash: null, at: new Date().toISOString() });
				announceReviewRearm(
					ctx,
					plan,
					`the plan of record (${plan.review.file}) is not readable on disk, so the approval cannot be re-verified — no bytes to hash, and no change to classify. `,
				);
				throw new Error(
					`dispatch_task blocked: plan ${plan.id}'s plan of record (${plan.review.file}) is not readable on disk, so the approval cannot be re-verified — the gate is re-armed. ` +
						`Restore or rewrite that file (the plan-dir copy at ~/.pi/plans/${plan.id}/plan.md is a worker-facing mirror, not the doc of record), then have the human re-approve: /plan (key a) or /planreview approve.`,
				);
			}

			// reject empty/whitespace-only missions at the tool boundary
			// params arrive straight from the model (pi does not schema-validate
			// tool args), so mission may be any JSON value: the explicit truthiness
			// check turns 0/""/null/undefined into this clean tool error, where
			// `!params.mission?.trim()` would throw a TypeError on a non-string
			// (e.g. 0 has no .trim). Not an optional-chain site in spirit.
			// biome-ignore lint/complexity/useOptionalChain: keeps the friendly empty-mission error for non-string model input
			if (!params.mission || !params.mission.trim()) {
				throw new Error("dispatch_task: mission is empty — provide a non-empty mission string.");
			}
			// reject invalid thinking levels (must be one of the allowed set)
			const ALLOWED_THINKING = ["off", "minimal", "low", "medium", "high", "xhigh"];
			if (params.thinking != null && !ALLOWED_THINKING.includes(params.thinking)) {
				throw new Error(`dispatch_task: invalid thinking level '${params.thinking}' — allowed: ${ALLOWED_THINKING.join("|")}.`);
			}

			// verify convention (DESIGN.md §7.4): validate BEFORE creating the
			// task so a typo cannot leave a bogus task record behind
			if (params.verifies != null) {
				const target = plan.tasks.find((x) => x.id === params.verifies);
				if (!target) {
					throw new Error(`dispatch_task: verifies="${params.verifies}" names no task in this plan (tasks: ${plan.tasks.map((x) => x.id).join(", ") || "none"}).`);
				}
				if (target.status === "running") {
					throw new Error(`dispatch_task: verifies="${params.verifies}" is still running — verify finished work, not a task in flight.`);
				}
			}

			// resolve model/thinking/profile BEFORE creating the task so a
			// bad profile (or unsupported model/thinking) rejects without leaving a task behind
			const resolved = resolveWorkerModel(ctx, { profile: params.profile, model: params.model, thinking: params.thinking }, cfg);

			// attach reports (full report.md; total capped, DESIGN.md §7.3)
			const attached: AttachedReport[] = [];
			if (params.attachReports?.length) {
				let totalBytes = 0;
				for (const id of params.attachReports) {
					const t = plan.tasks.find((x) => x.id === id);
					if (!t?.reportPath || !fs.existsSync(t.reportPath)) {
						throw new Error(`attachReports: unknown task or missing report "${id}" (tasks: ${plan.tasks.map((x) => x.id).join(", ") || "none"})`);
					}
					// path trust boundary: a recorded reportPath outside
					// the plan dir is refused, never read
					const rp = verifyTaskFilePath(plan.id, t.id, t.reportPath, "report");
					if (rp === null) {
						throw new Error(`attachReports: task ${t.id}'s recorded reportPath (${t.reportPath}) is outside the plan dir (corrupt plan.json) — refusing to read it.`);
					}
					const content = fs.readFileSync(rp, "utf8");
					totalBytes += Buffer.byteLength(content, "utf8");
					attached.push({ taskId: t.id, title: t.title, content });
				}
				if (totalBytes > cfg.maxAttachedReportBytes) {
					throw new Error(
						`Dispatch rejected: attached reports total ${totalBytes} bytes, exceeding maxAttachedReportBytes ${cfg.maxAttachedReportBytes}. ` +
							`Drop attachments or split the work across tasks — or attach nothing and put the report PATHS in the mission instead: a worker can read ` +
							`~/.pi/plans/${plan.id}/tasks/<id>/report.md itself (that scales past the byte budget and is the better default for long plans).`,
					);
				}
			}

			// resume preamble (DESIGN.md §5.3) + dirty-tree communication (§10)
			let resumedTask: Task | undefined;
			// verified session file of the resumed task (set when resumedTask is)
			let resumedSession: string | null = null;
			const workingState: WorkingState | undefined = (() => {
				const gitState = cfg.gitRecord ? gitStatusBlock(plan.repo) : "";
				if (params.resumeTaskId) {
					const t = plan.tasks.find((x) => x.id === params.resumeTaskId);
					if (!t) throw new Error(`resumeTaskId: unknown task "${params.resumeTaskId}"`);
					if (!IS_RESUMABLE_TASK(t)) {
						throw new Error(
							`resumeTaskId: task ${t.id} is "${t.status}" — only failed/interrupted/cancelled tasks, or done (over budget) tasks, can be resumed; dispatch a fresh task to re-run.`,
						);
					}
					resumedTask = t;
					// path trust boundary: the recorded sessionPath is
					// disk-controlled content — refuse the resume when it points outside
					// the plan dir (corrupt plan.json) instead of sanitizing/truncating
					// or continuing an arbitrary file
					const eff = verifyTaskFilePath(plan.id, t.id, t.sessionPath, "session");
					if (eff === null) {
						throw new Error(
							`resumeTaskId: task ${t.id}'s recorded sessionPath (${t.sessionPath}) is outside the plan dir (corrupt plan.json) — refusing to resume; re-run fresh instead.`,
						);
					}
					resumedSession = eff;
					// drop a trailing corrupt line left by a power cut
					// mid-append BEFORE the session is read for the preamble / resumed
					const r = sanitizeSessionFile(eff);
					if (r && r.droppedBytes > 0) console.warn(`[delegation] sanitized worker session for ${resumedTask.id}: dropped ${r.droppedBytes} corrupt byte(s)`);
					return {
						resumedTaskId: t.id,
						resumedTaskStatus: t.status,
						partialReport: readLastAssistantText(eff),
						// honest preamble: only claim restoration when the session file actually exists
						sessionRestored: fs.existsSync(eff),
						gitState,
						resumedTaskOverTurns: t.overTurns || undefined,
						resumedTaskReportMissing: t.reportMissing || undefined,
					};
				}
				return gitState ? { gitState } : undefined;
			})();

			const taskId = nextTaskId(plan);
			const task: Task = {
				id: taskId,
				title: params.title ?? params.mission.split(/\s+/).slice(0, 8).join(" "),
				mission: params.mission,
				attachedReports: attached.map((a) => a.taskId),
				verifies: params.verifies ?? undefined,
				// resume back-link: the successor records what it continues; the mirror
				// (`resumedBy` on the predecessor) is written in the same merged save below.
				resumedFrom: resumedTask?.id,
				status: "running",
				failureReason: null,
				reportPath: reportPath(plan.id, taskId),
				// resume (DESIGN.md §5.3): reuse the resumed task's session file so the
				// worker really continues its own session; the new task keeps its own
				// report path + task dir. Non-resume: fresh session file. The session
				// value is the verified (plan-dir-confined) path from above.
				sessionPath: resumedTask ? (resumedSession ?? sessionPath(plan.id, resumedTask.id)) : sessionPath(plan.id, taskId),
				profile: resolved.profile,
				model: resolved.model,
				thinking: resolved.thinking,
			};
			ensureTaskDir(plan.id, taskId);
			// Disk-fresh merge write (savePlanMerged): a concurrent sibling tool call (pi
			// runs sibling calls in parallel) may have written the plan since the entry
			// snapshot was loaded — merge the new task against the current on-disk state
			// instead of clobbering its fields with this entry snapshot.
			const resumeId = resumedTask?.id;
			const savedTask = savePlanMerged(plan.id, (p) => {
				p.tasks.push(task);
				// the back-link is written through THIS write, not a second one and not only on the
				// in-memory snapshot: pi runs sibling tool calls in parallel, so the merge is the only
				// place where persisting the predecessor's new field cannot clobber a concurrent edit.
				if (resumeId) {
					const prev = p.tasks.find((x) => x.id === resumeId);
					if (prev) prev.resumedBy = taskId;
				}
			});
			if (resumedTask) resumedTask.resumedBy = taskId; // keep the in-memory snapshot's mirror row in sync
			if (savedTask) {
				plan.tasks.push(task); // keep the entry snapshot in sync (widget, executor context, result formatting)
			} else {
				addTask(plan, task); // legacy: disk plan missing/corrupt → snapshot save (old behavior)
			}

			const missionPrompt = buildMissionPrompt({
				taskId,
				title: task.title,
				mission: params.mission,
				attachedReports: attached.length > 0 ? attached : undefined,
				workingState,
				reportCapBytes: cfg.reportCapBytes,
				// plan-lifetime standing rules (types.ts `notes`), rendered above the mission;
				// undefined when unset so a plan that never used them composes an unchanged mission
				standingRules: plan.notes?.trim() ? plan.notes : undefined,
				planContext: cfg.planDocPointer
					? (() => {
							const inPlanDir = path.join(planDir(plan.id), "plan.md");
							const planDocPath = fs.existsSync(inPlanDir) ? inPlanDir : plan.review ? path.resolve(plan.repo, plan.review.file) : undefined;
							const prior = plan.tasks
								.filter((t) => t.status === "done" && t.reportPath)
								.slice(-5)
								.map((t) => t.reportPath as string);
							// absolute artifact dir so the worker has a DURABLE place to put
							// output a later task must read (DESIGN.md §7.4; /tmp is not durable)
							return { planDocPath, priorReportPaths: prior.length > 0 ? prior : undefined, artifactDir: artifactDir(plan.id, taskId) };
						})()
					: undefined,
			});

			const startedAtMs = Date.now();
			// single budget resolver: param > selected profile's own > global;
			// resolves from the SELECTED profile name, so a deviated dispatch that still
			// names a profile books that profile's budget (never the "custom" label)
			const budget = resolveEffectiveBudget(cfg, resolved.selectedProfile, params.contextBudgetTokens);
			const turnsBudget = params.maxTurns ?? cfg.maxTurns;
			const running: RunningInfo = {
				taskId,
				startedAt: new Date(startedAtMs).toISOString(),
				peakContextTokens: 0,
				turns: 0,
				profile: resolved.profile,
				budgetTokens: budget,
				turnsBudget,
			};
			let lastWidgetUpdate = 0;
			// expose live state to the /plan overlay (§9.2) + live tool row (§9.3)
			overlayState.running = running;
			overlayState.liveTail = [];
			overlayState.livePath = task.sessionPath ?? null;
			overlayState.livePartial = null;
			let lastToolLine = "";
			let lastTailLine = "";
			setPlanWidget(ctx, plan, running);
			notifyUser(ctx, `▶ ${plan.id} ${taskId} "${task.title}" started (cwd ${plan.repo})`, "info");

			runningPlans.add(plan.id);
			try {
				const { task: doneTask } = await executeTask({
					plan,
					task,
					model: resolved.model,
					thinking: resolved.thinking,
					profile: resolved.profile,
					selectedProfile: resolved.selectedProfile,
					signal,
					onLine: (line) => {
						if (line.startsWith("→")) lastToolLine = line;
						else lastTailLine = line;
						overlayState.liveTail.push(line);
						if (overlayState.liveTail.length > LIVE_TAIL_CAP) {
							overlayState.liveTail.splice(0, overlayState.liveTail.length - LIVE_TAIL_CAP);
						}
						// live view: the in-flight assistant text/thinking tail line;
						// → tool lines and ✗/⚠ guard lines supersede any partial
						if (line.startsWith("→") || line.startsWith("✗") || line.startsWith("⚠")) {
							overlayState.livePartial = null;
						} else {
							overlayState.livePartial = line;
						}
						// live tail on the tool row (TUI, §9.3) + console fallback (print/json)
						try {
							onUpdate?.({
								content: [{ type: "text", text: line }],
								details: {
									live: {
										taskId,
										title: task.title,
										toolLine: lastToolLine,
										tail: lastTailLine,
										peakContextTokens: running.peakContextTokens,
										budgetTokens: budget,
										turns: running.turns ?? 0,
										turnsBudget,
									},
								},
							});
						} catch {
							/* ignore */
						}
						if (!ctx.hasUI && (line.startsWith("→") || line.startsWith("✗") || line.startsWith("⚠"))) {
							console.log(`  ${line}`);
						}
					},
					onStats: (stats) => {
						running.peakContextTokens = stats.peakContextTokens;
						running.turns = stats.turns;
						const now = Date.now();
						if (now - lastWidgetUpdate >= 2000) {
							lastWidgetUpdate = now;
							setPlanWidget(ctx, plan, running);
						}
					},
					missionPromptOverride: missionPrompt,
					overrides: {
						contextBudgetTokens: budget,
						maxTurns: params.maxTurns,
					},
				});

				setPlanWidget(ctx, plan, null);
				if (doneTask.status !== "done") {
					notifyUser(ctx, `Task ${doneTask.id} ${doneTask.status}${doneTask.failureReason ? ` (${doneTask.failureReason})` : ""} — ${plan.id}`, "warning");
				}
				// §9.3 expanded row: "Open Issues / Needs Decision" lines from the report
				let openIssues: string[] = [];
				try {
					if (doneTask.reportPath) openIssues = openIssuesInReport(fs.readFileSync(doneTask.reportPath, "utf8"));
				} catch {
					/* report unreadable — leave empty */
				}
				const details: DispatchResultDetails = {
					status: doneTask.status,
					failureReason: doneTask.failureReason,
					taskId: doneTask.id,
					title: doneTask.title,
					digest: doneTask.digest,
					digestDerived: doneTask.digestDerived,
					changedFiles: doneTask.changedFiles,
					preDirtyCount: doneTask.preDirtyCount,
					changedFilesUnverified: doneTask.changedFilesUnverified,
					turns: doneTask.turns,
					peakContextTokens: doneTask.peakContextTokens,
					usage: doneTask.usage,
					reportPath: doneTask.reportPath,
					durationMs: Date.now() - startedAtMs,
					openIssues,
					overBudget: doneTask.overBudget, // graceful-finish: done at the hard ceiling with a valid report
					overTurns: doneTask.overTurns, // graceful-finish: done at the turn cap with a valid handoff report
					reportMissing: doneTask.reportMissing, // cap stop with no report at all
					profile: doneTask.profile, // resolved model info surfaced in the result row
					thinking: doneTask.thinking,
				};
				// the result reflects DISK truth: a concurrent set_outlook (sibling
				// tool call) may have updated the plan while the task ran
				const resultPlan = loadPlan(plan.id) ?? plan;
				return {
					content: [{ type: "text", text: formatDispatchResult(resultPlan, doneTask) }],
					details,
				};
			} finally {
				runningPlans.delete(plan.id);
				overlayState.running = null;
				overlayState.livePath = null;
				overlayState.livePartial = null;
			}
		},
		renderCall: dispatchRenderCall,
		renderResult: dispatchRenderResult,
	});

	pi.registerTool({
		name: "set_outlook",
		label: "Set Outlook",
		description:
			"Replace the advisory outlook (ordered list of intended-but-undispatched task titles) of the active plan. The outlook is advisory — progress insight and re-briefing, not a contract.",
		promptSnippet: "Replace the advisory outlook list of the active plan",
		promptGuidelines: ["Use set_outlook when reality diverges from the plan's intended task list (add, drop, reorder, rename)."],
		parameters: Type.Object({
			titles: Type.Array(OUTLOOK_ITEM_SCHEMA, {
				description:
					"New ordered list of intended tasks (replaces the outlook); each item is an object {title, profile?, detail?, mission?} — a bare title string is also accepted but carries no intent for the reviewer",
			}),
			reReview: Type.Optional(
				Type.Boolean({
					description: "Tier 1: re-open the human review gate after this outlook change (the approach holds, the scope changed) — update the plan of record first.",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const plan = getActivePlan();
			if (!plan) throw new Error("No active plan in this session — call start_plan first.");
			// Same normalization as start_plan: titles arrive as strings or objects;
			// what lands on disk is always OutlookItem objects.
			const titles = normalizeOutlook(params.titles);
			// Disk-fresh merge write (savePlanMerged): a concurrent sibling tool call (pi
			// runs sibling calls in parallel) may have written the plan since the entry
			// snapshot was loaded — merge the new outlook against the current on-disk
			// state instead of clobbering its fields with this entry snapshot.
			const savedOutlook = savePlanMerged(plan.id, (p) => {
				const before = JSON.stringify(p.outlook ?? []);
				p.outlook = [...titles];
				// Version bump ONLY on a real change: the `reviewed@vN, now vM`
				// indicator is drift information, so re-writing an identical outlook must not move
				// it. Deliberate design choice: REORDERING does
				// bump — the outlook is an ordered list and the human approved an order.
				if (JSON.stringify(p.outlook) !== before) {
					p.version = (Number.isFinite(p.version) ? p.version : 1) + 1;
				}
			});
			plan.outlook = [...titles]; // keep the entry snapshot in sync (widget + nextStepNudge below)
			if (!savedOutlook) setOutlook(plan, titles); // legacy: disk plan missing/corrupt → snapshot save (old behavior)
			setPlanWidget(ctx, savedOutlook ?? plan, null);
			// Tier 1 re-review (DESIGN.md §5.5): re-open the gate when the conductor
			// asks (reReview, explicit mode) or on every outlook change (always mode);
			// never mode ignores the parameter. The plan of record must be updated first.
			let reReviewNote = "";
			let cfg: DelegationConfig | undefined;
			try {
				cfg = loadConfig(plan.repo);
			} catch {
				/* a config error must never break set_outlook */
			}
			if (params.reReview === true || cfg?.reviewReReview === "always") {
				if (cfg?.reviewReReview === "never") {
					reReviewNote = "\nreReview ignored (config reviewReReview: never).";
				} else if (!plan.review) {
					reReviewNote = "\nNo review state on this plan (reviewGate off or legacy plan) — nothing to re-open.";
				} else {
					await resubmitReview(ctx as UiCtx, plan);
					reReviewNote = "\nReview RE-OPENED (Tier 1) — dispatch_task is BLOCKED until the human re-approves the updated plan of record.";
				}
			}
			return {
				content: [
					{
						type: "text",
						text: `Outlook replaced with ${titles.length} item(s):\n${titles.length ? outlookEchoLines(titles) : "(none)"}\n${nextStepNudge(plan)}${reReviewNote}`,
					},
				],
				details: { outlook: titles },
			};
		},
	});

	// set_plan_notes (DESIGN.md §6.1, §7.3): plan-lifetime STANDING RULES — execution
	// constraints every remaining worker must follow, composed into every later mission above
	// its MISSION. The gap this closes: a fact learned mid-run had nowhere to live that a
	// later worker is guaranteed to read (config is repo-global and static, the plan doc is
	// human-approved and reaches workers as a PATH, missions and reports are per-task, and
	// steer_worker reaches one live worker), so the conductor re-typed the same paragraphs
	// into every mission by hand — and the run paid for the times it forgot.
	pi.registerTool({
		name: "set_plan_notes",
		label: "Set Plan Notes",
		description:
			"Set or append the ACTIVE plan's standing rules: plan-lifetime execution constraints composed into EVERY later task's mission (above its MISSION) — e.g. how to locate an edit safely, what to tear down before reporting, which gate to run. This is where a lesson learned mid-run goes when it applies to every remaining task: set it once instead of retyping it into each mission. Boundary: these are HOW to execute, not WHAT the plan is — an approach or scope change belongs in the plan of record plus set_outlook(reReview: true), and this tool cannot touch the review gate, acceptance criteria, or budgets. Capped: the resulting notes are rejected above 4096 bytes (trim them, the write leaves nothing behind) and missions carry them capped middle-out at 2048.",
		promptSnippet: "Set or append the active plan's standing rules for every remaining task",
		promptGuidelines: [
			"Use set_plan_notes when you learn something every remaining task must do (locate by text not line number; kill what you spawned before reporting) — one write instead of retyping it into each mission.",
			"Keep standing rules short and plan-lifetime; an approach or scope change is a plan-doc edit plus set_outlook(reReview: true), not a standing rule.",
		],
		parameters: Type.Object({
			notes: Type.String({
				description: "The standing-rule text (one rule per line/paragraph) — plan-lifetime execution constraints every remaining task must follow",
			}),
			mode: Type.Optional(
				Type.Union([Type.Literal("replace"), Type.Literal("append")], {
					description: 'How to apply the text: "replace" (default) overwrites the notes, "append" adds to them (blank-line separated, skipping lines the plan already carries).',
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const plan = getActivePlan();
			if (!plan)
				throw new Error("set_plan_notes: no active plan in this session — standing rules are plan-scoped, so start_plan first (repo-wide defaults belong in .pi/delegation.json).");
			const incoming = params.notes ?? "";
			if (!incoming.trim())
				throw new Error(
					"set_plan_notes: `notes` is empty — pass the rule text (this tool has no clear mode on purpose: replace with the text you actually want, or leave the rules alone).",
				);
			const mode = params.mode === "append" ? "append" : "replace";
			// Disk-fresh merge write (same reason as set_outlook: pi runs sibling tool calls in
			// parallel, so merging against on-disk state is the only way a concurrent write is
			// not clobbered). The size cap is enforced INSIDE the patch, which runs before the
			// save — so an over-cap write throws here and leaves nothing on disk.
			let committed: string | null = null;
			const saved = savePlanMerged(plan.id, (p) => {
				const next = mode === "append" ? appendPlanNotes(p.notes, incoming) : incoming.trim();
				const bytes = Buffer.byteLength(next, "utf8");
				if (bytes > PLAN_NOTES_MAX_BYTES) {
					const onDisk = Buffer.byteLength(p.notes ?? "", "utf8");
					throw new Error(
						`set_plan_notes: the resulting standing rules would be ${bytes} bytes, over the ${PLAN_NOTES_MAX_BYTES}-byte cap — the write was REJECTED and the notes are unchanged (${onDisk} bytes on disk). Trim them: keep what is true for every remaining task; a single task's detail belongs in that task's mission, plan intent belongs in the plan of record.`,
					);
				}
				p.notes = next;
				committed = next;
			});
			// legacy fallback: disk plan missing/corrupt → snapshot behavior (as set_outlook does)
			const notes = committed ?? (mode === "append" ? appendPlanNotes(plan.notes, incoming) : incoming.trim());
			plan.notes = notes; // keep the entry snapshot in sync (next dispatch composes from it)
			if (!saved) savePlan(plan);
			setPlanWidget(ctx as UiCtx, saved ?? plan, null);
			const bytes = Buffer.byteLength(notes, "utf8");
			const overInject =
				bytes > STANDING_RULES_INJECT_MAX_BYTES
					? ` — ⚠ missions carry these capped middle-out at ${STANDING_RULES_INJECT_MAX_BYTES} bytes, so ${bytes - STANDING_RULES_INJECT_MAX_BYTES} bytes will fall in the cut: trim.`
					: "";
			const echo = Array.from(notes).slice(0, PLAN_NOTES_ECHO_CHARS).join("").replace(/\n/g, " | ") + (Array.from(notes).length > PLAN_NOTES_ECHO_CHARS ? "…" : "");
			return {
				content: [{ type: "text", text: `Standing rules ${mode === "append" ? "appended" : "replaced"} (${bytes} bytes)${overInject}:\n${echo}` }],
				details: { notes, bytes, mode },
			};
		},
	});

	pi.registerTool({
		name: "steer_worker",
		label: "Steer Worker",
		description:
			"Send a note to the ONE worker that is currently running in this plan (mid-task steering). The note arrives labelled '[conductor note, turn N]' in the worker's context and is recorded on the task record. It cannot bypass the review gate, extend a budget, or change the mission's acceptance criteria — it is information, not authority. Refuses when no task is running (there is exactly one, serial execution).",
		promptSnippet: "Steer the running worker with information you discovered after dispatching",
		promptGuidelines: [
			"Use steer_worker only while a task is running and only for information that changes what the worker should do NOW (a hazard you just discovered, a file that is broken, a constraint you forgot to write into the mission).",
			"Do not use it to restate the mission, to ask for progress, or to add scope mid-flight — that is a new dispatch or a resume.",
			"One short paragraph. The worker sees '[conductor note, turn N]' before it, so the source boundary stays visible to it and to whoever reads the report later.",
			"If the USER asks you to pass a note on, keep provenance honest: either quote their words inside the message ('[user says]: …') or send your own framing — never let their instruction arrive labelled as your own discovery.",
		],
		parameters: Type.Object({
			message: Type.String({ description: "The note (short; it is delivered verbatim, labelled as from the conductor)" }),
			taskId: Type.Optional(
				Type.String({
					description:
						"Optional guard: the task id you believe is running. Execution is serial so there is only one — a mismatch rejects rather than steering a task you did not mean to touch.",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			lastUiCtx = ctx as UiCtx;
			const plan = getActivePlan();
			if (!plan) throw new Error("steer_worker: no active plan in this session — nothing is running.");
			const running = plan.tasks.filter((t) => t.status === "running");
			const [target] = running;
			if (!target) {
				throw new Error(`steer_worker: no running task in plan ${plan.id} — the note would go nowhere (dispatch_task first, or resume).`);
			}
			const text = typeof params.message === "string" ? params.message.trim() : "";
			if (!text) throw new Error("steer_worker: message is empty — nothing to send.");
			// Optional caller-side guard: with serial execution there is exactly one running
			// task, so an id mismatch means the conductor is confused about state — refuse.
			const wantId = typeof params.taskId === "string" ? params.taskId.trim() : "";
			if (wantId && wantId !== target.id) {
				throw new Error(`steer_worker: ${wantId} is not the running task (running: ${running.map((t) => t.id).join(", ")}) — nothing was sent.`);
			}
			const send = steerChannels.get(`${plan.id}/${target.id}`);
			if (!send) {
				throw new Error(
					`steer_worker: task ${target.id} is marked running but has no live steering channel (its transport is not up yet, or the run is being torn down) — wait or resume.`,
				);
			}
			if (!send(text, "conductor")) {
				throw new Error(`steer_worker: the worker's stdin rejected the note for ${target.id} (channel closed?) — it was NOT delivered.`);
			}
			return {
				content: [
					{
						type: "text",
						text:
							`Injected into ${target.id} ("${target.title}"). It arrives labelled "[conductor note, turn N]" and is recorded on the task record. ` +
							`It does not change the mission's acceptance criteria or the task's budgets.\n${nextStepNudge(plan)}`,
					},
				],
				details: { planId: plan.id, taskId: target.id, delivered: true },
			};
		},
	});

	pi.registerTool({
		name: "complete_plan",
		label: "Complete Plan",
		description:
			"Complete the active plan: writes final-report.md (summary + per-task index with digests + aggregated 'Needs Decision' items + git log --stat of plan commits), sets status complete, clears the widget. Review gate (protocol): independently verify the cumulative diff, run the repo's checks, and resolve or explicitly defer each task's 'Needs Decision' items BEFORE calling this.",
		promptSnippet: "Complete the active plan and write final-report.md (verify first)",
		promptGuidelines: [
			"Use complete_plan only after independently verifying the cumulative diff and the repo's checks, and after resolving or deferring every task's 'Needs Decision' items.",
		],
		parameters: Type.Object({
			summary: Type.String({
				description: "Final summary: what was done, what was verified and how, what remains open",
			}),
			superseded: Type.Optional(
				Type.Boolean({
					description: "Tier 2: mark the plan SUPERSEDED instead of complete (the approach itself is infeasible, possibly invalidating completed work). Requires reason.",
				}),
			),
			reason: Type.Optional(
				Type.String({
					description: "Required with superseded: why the pathway failed (evidence from the failed tasks) + what the successor should carry over.",
				}),
			),
			successorPlanFile: Type.Optional(
				Type.String({
					description: "With superseded: repo-relative path of the revised plan doc the successor plan will start from; recorded as supersededBy.",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const plan = getActivePlan();
			if (!plan) throw new Error("No active plan in this session — call start_plan first.");
			if (isBusy(plan.id)) throw new Error("A task is still running — wait for it to finish before completing the plan.");
			if (params.superseded) {
				if (!params.reason?.trim()) throw new Error("complete_plan(superseded: true) requires reason — why the pathway failed and what the successor should carry over.");
				const finalReport = supersedePlan(plan, params.summary, params.reason.trim(), params.successorPlanFile);
				activePlanId = null;
				clearPlanWidget(ctx);
				notifyUser(ctx, `Plan ${plan.id} superseded — ${params.reason.trim()}`, "warning");
				return {
					content: [
						{
							type: "text",
							text:
								`Plan ${plan.id} SUPERSEDED (status superseded, terminal).\nfinal report: ${finalReport}\n` +
								`\nStart the successor so its revised approach gets a FRESH review cycle before any work: ` +
								(params.successorPlanFile
									? `start_plan(planFile=${params.successorPlanFile}) — its missions may reference this plan's reports by path (the old plan dir is preserved).`
									: `put the revised approach in a plan doc, then start_plan(planFile=<doc>).`),
						},
					],
					details: { planId: plan.id, finalReport, superseded: true, successorPlanFile: params.successorPlanFile },
				};
			}
			const finalReport = completePlan(plan, params.summary);
			activePlanId = null;
			clearPlanWidget(ctx);
			notifyUser(ctx, `Plan ${plan.id} completed — ${finalReport}`, "info");
			const notDoneAll = plan.tasks.filter((t) => t.status !== "done");
			// A cleanly-resumed thread is ONE thread of work: count the dead predecessor as
			// CLOSED (its successor exists) and only the unresolved tail as genuinely open. A
			// dangling `resumedBy` stays open, and a successor that is itself not-done is still
			// counted — so this split can only move a task from "open" to "closed by resume", never
			// make the total smaller than it was.
			const closed = notDoneAll.filter((t) => resumedInto(t, plan) !== null);
			const open = notDoneAll.filter((t) => resumedInto(t, plan) === null);
			const notDone = notDoneAll.length;
			// with nothing resumed the message is the ORIGINAL one, byte for byte — the split (and
			// its new vocabulary) appears only when there is a resume chain to explain
			const chainNote = closed.length > 0 ? `${closed.length} closed by resume (${closed.map((t) => `${t.id}→${t.resumedBy}`).join(", ")})` : null;
			const warn =
				notDone === 0
					? ""
					: closed.length > 0
						? `\n⚠ ${open.length} task(s) genuinely open; ${chainNote} — make sure the user knows what that means for the goal.`
						: `\n⚠ ${notDone} task(s) ended in a non-done state — make sure the user knows what that means for the goal.`;
			return {
				content: [
					{
						type: "text",
						text:
							`Plan ${plan.id} complete.\nfinal report: ${finalReport}` + warn + `\nNow tell the user: what was accomplished, what you verified and how, and anything still open.`,
					},
				],
				details: { planId: plan.id, finalReport, tasks: plan.tasks.length, notDone, openTasks: open.length, closedByResume: closed.length },
			};
		},
	});

	pi.registerTool({
		name: "plan_status",
		label: "Plan Status",
		description:
			"Read-only state of the active delegation plan (goal, repo, task log with digests, outlook, counts, git state) plus any stale/interrupted plans found on disk (recovery affordance).",
		promptSnippet: "Show active delegation plan state and recoverable plans",
		promptGuidelines: ["Use plan_status to re-brief on plan progress or to find recoverable plans after a restart."],
		parameters: Type.Object({}),
		async execute(_toolCallId, _params, _signal, _onUpdate, _ctx) {
			const plan = getActivePlan();
			const lines: string[] = [];
			if (plan) {
				const done = plan.tasks.filter((t) => t.status === "done").length;
				const notDoneAll = plan.tasks.filter((t) => t.status !== "done" && t.status !== "running");
				// the same resume split as complete_plan's warning (see resumedInto): a not-done task
				// whose successor still exists in the plan is closed by resume, not an open problem.
				// The POPULATIONS differ, though: complete_plan counts `running` inside its not-done
				// set, while `notDoneAll` here drops `running` (reported separately as `runningTasks`),
				// so a live task is never counted as open AND as running.
				const closedResume = notDoneAll.filter((t) => resumedInto(t, plan) !== null);
				const notDone = notDoneAll.length - closedResume.length;
				const runningTasks = plan.tasks.filter((t) => t.status === "running").length;
				lines.push(`Active plan: ${plan.id}`);
				lines.push(`goal: ${plan.goal}`);
				lines.push(`repo: ${plan.repo}`);
				const git = recordGitState(plan.repo);
				if (git.isGit) lines.push(`git: HEAD ${git.preSha ?? "?"} · dirty: ${git.dirty ? "yes" : "no"}`);
				// the gate's state belongs in the pre-dispatch read: drift is
				// cheap to detect here and expensive to discover inside a rejected dispatch
				if (plan.review) {
					const rd = reviewDriftCheck(plan);
					const verdict =
						plan.review.status === "pending"
							? "⏸ pending — dispatch is blocked until the human approves"
							: rd?.hash === null
								? "✓ approved — ⚠ plan doc NOT READABLE, cannot confirm it still matches"
								: rd?.drifted
									? `✓ approved — ⚠ DOC DRIFTED since approval (${describeDocDrift(rd.shape)}): dispatch will re-arm the gate; re-approve (/plan key a, or /planreview approve)`
									: "✓ approved, doc unchanged";
					const vnote = plan.review.reviewedVersion < plan.version ? ` (reviewed@v${plan.review.reviewedVersion}, now v${plan.version})` : "";
					lines.push(`review: ${verdict}${vnote} · doc ${plan.review.file}`);
				}
				lines.push(
					`tasks: ${plan.tasks.length} total (${done} done, ${notDone} ${closedResume.length > 0 ? "genuinely open" : "not done"}, ${closedResume.length > 0 ? `${closedResume.length} closed by resume (${closedResume.map((t) => `${t.id}→${t.resumedBy}`).join(", ")}), ` : ""}${runningTasks} running)`,
				);
				for (const t of plan.tasks) {
					lines.push(
						`  ${t.id} [${t.status}] ${t.title}${t.peakContextTokens ? ` · ctx ${formatTokensK(t.peakContextTokens)}` : ""}${t.landed ? ` · ${landedSummary(t, true)}` : ""}${t.overBudget ? " · ⚠ over-budget" : ""}${t.overTurns ? " · ⚠ over-turns" : ""}${t.verifies ? ` · verifies ${t.verifies}` : ""}${t.resumedBy ? ` · → resumed by ${t.resumedBy}` : ""}${t.resumedFrom ? ` · resumes ${t.resumedFrom}` : ""}${t.steerings?.length ? ` · steered ×${t.steerings.length}` : ""}${t.profile ? ` · ${t.profile}` : ""}`,
					);
					if (t.digest) {
						const firstBullet = t.digest
							.split("\n")
							.map((l) => l.trim())
							.find((l) => l.startsWith("-"));
						if (firstBullet) lines.push(`      ${firstBullet}`);
					}
				}
				lines.push(`outlook (${plan.outlook.length}): ${plan.outlook.map(renderOutlookItem).join(" · ") || "none"}`);
				// standing rules (types.ts `notes`): the conductor must be able to see what every
				// later worker is being told without re-reading plan.json. Byte count first because
				// the injection cap is what decides whether the full text reaches a mission.
				if (plan.notes?.trim()) {
					const n = plan.notes.trim();
					const bytes = Buffer.byteLength(n, "utf8");
					const [capped] = capToBytes(n, STANDING_RULES_INJECT_MAX_BYTES);
					lines.push(
						`standing rules: ${bytes} bytes${bytes > STANDING_RULES_INJECT_MAX_BYTES ? ` (⚠ injected copy is capped middle-out at ${STANDING_RULES_INJECT_MAX_BYTES} — trim)` : ""} — set with set_plan_notes; in every later mission, above MISSION`,
					);
					lines.push(...capped.split("\n").map((l) => `  | ${l}`));
				}
				// the outlook↔tN bridge, printed rather than held in the conductor's head (skipped
				// when there is no outlook at all — then there is nothing to bridge)
				if (plan.outlook.length > 0) {
					lines.push("Outlook → tasks:");
					lines.push(...outlookTaskMapLines(plan, "      "));
				}
				// Recent scouts for this repo (PROPOSAL §9): scout scratch plans are terminal and
				// excluded from the recovery scan, so until now a probe's report was findable only
				// if the transcript that named it was still in context. Listing them is what makes a
				// previous scout a reusable input. Omitted entirely when there are none.
				const scouts = recentScoutReports(plan.repo);
				if (scouts.length > 0) {
					lines.push(`Recent scouts for this repo (${scouts.length}):`);
					for (const s of scouts) lines.push(`  ${s.id} [${s.status}] — report: ${s.reportPath}`);
				}
				lines.push(nextStepNudge(plan));
			} else {
				lines.push("No active plan in this session (start one with start_plan).");
				const stale = listRecoverablePlans();
				if (stale.length > 0) {
					lines.push("Non-terminal plans on disk (recovery affordance):");
					for (const p of stale) {
						const age = formatDuration(Date.now() - new Date(p.updatedAt).getTime());
						const interrupted = p.tasks.filter((t) => t.status === "interrupted").length;
						lines.push(
							`  ${p.id} — ${p.goal} — repo ${p.repo} — ${p.tasks.length} task(s), ${interrupted} interrupted — updated ${age === "unknown" ? "at unknown time" : `${age} ago`}${p.ownerSession ? ` — owner session: ${p.ownerSession}` : ""}`,
						);
					}
					lines.push("A session that owns such a plan (matching owner session) can drive it again; otherwise start a fresh plan.");
				}
			}
			return { content: [{ type: "text", text: lines.join("\n") }], details: {} };
		},
	});

	// dispatch_scout (DESIGN.md §8.1): one-off research worker in a SCRATCH plan —
	// no plan required, distinct from dispatch_task (which is plan-bound and
	// review-gated). The scratch plan is marked complete right after the run, so
	// it is terminal and invisible to the recovery scan; the report stays on disk.
	pi.registerTool({
		name: "dispatch_scout",
		label: "Dispatch Scout",
		description:
			"One-off scout worker: runs a single self-contained research mission in a SCRATCH plan (never the active plan) and returns status + digest + report path. Use it for anything whose RESULT later work should read while nothing changes: a lookup, a repo-wide audit or inventory, a feasibility probe, a blast-radius check before a risky change. No plan required; works with an active plan. Advisory result — distinct from dispatch_task, which dispatches into the active plan.",
		promptSnippet: "Run a one-off scout worker (no plan needed)",
		promptGuidelines: [
			"Use dispatch_scout for self-contained research that must not touch the active plan: a lookup ('how does repo X do Y'), a repo-wide audit or inventory, a feasibility probe, or a blast-radius check before a risky change. Its report is advisory — put its path in the later missions that need it.",
		],
		parameters: Type.Object({
			mission: Type.String({ description: "Self-contained mission: exact question, paths to inspect, what to report" }),
			title: Type.Optional(Type.String({ description: "Short title (default: first words of the mission)" })),
			profile: Type.Optional(Type.String({ description: "Model profile name (see available profiles)" })),
			model: Type.Optional(Type.String({ description: 'Explicit model override "provider/id" (wins over profile)' })),
			thinking: Type.Optional(Type.String({ description: "Explicit thinking-level override: off|minimal|low|medium|high|xhigh (wins over profile)" })),
			contextBudgetTokens: Type.Optional(Type.Number({ description: "Per-run context HARD-ceiling override (param > profile > global)" })),
			maxTurns: Type.Optional(Type.Number({ description: "Per-run turn cap override" })),
		}),
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			const repo = ctx.cwd;
			const cfg = loadConfig(repo);
			const resolved = resolveWorkerModel(ctx, { profile: params.profile, model: params.model, thinking: params.thinking }, cfg);
			const plan = createPlan(`scout: ${params.title ?? params.mission.split(/\s+/).slice(0, 6).join(" ")}`, repo, []);
			const taskId = nextTaskId(plan);
			const task: Task = {
				id: taskId,
				title: params.title ?? params.mission.split(/\s+/).slice(0, 8).join(" "),
				mission: params.mission,
				attachedReports: [],
				status: "running",
				failureReason: null,
				reportPath: reportPath(plan.id, taskId),
				sessionPath: sessionPath(plan.id, taskId),
			};
			ensureTaskDir(plan.id, taskId);
			addTask(plan, task);

			runningPlans.add(plan.id);
			// Standing rules reach a scout through the SAME rule as the artifact-dir copy below: the
			// active plan owns them, so a scout running under a plan inherits them (they are
			// repo-execution constraints — how to locate an edit, what to tear down — and a scout
			// works in that repo with those same tools) while a scout with no active plan is composed
			// without them. Composed HERE, always: the `executeTask` default prompt carries no
			// planContext, and the requirement text names "the ARTIFACT DIR named in the mission" —
			// the copy-back collects that dir, so the scout has to be told about it. Naming it is
			// conditional on `cfg.planDocPointer` (default true): with the flag off the scout's mission
			// carries no PLAN OF RECORD block at all, while `copyScoutArtifactsToActivePlan` below
			// still copies the scratch artifact dir into the active plan.
			const scoutPlan = getActivePlan();
			const scoutMissionPrompt = buildMissionPrompt({
				taskId,
				title: task.title,
				mission: params.mission,
				reportCapBytes: cfg.reportCapBytes,
				standingRules: scoutPlan?.notes?.trim() ? scoutPlan.notes : undefined,
				planContext: cfg.planDocPointer ? { artifactDir: artifactDir(plan.id, taskId) } : undefined,
			});
			// Operator surface (PROPOSAL §9): a scout used to be invisible — no widget line, no
			// notification, nothing while it burned the same inference server a gated plan waited
			// behind. Same affordance as dispatch_task, prefixed "scout" so a reader never mistakes
			// it for a plan task.
			const startedAtMs = Date.now();
			const budget = resolveEffectiveBudget(cfg, resolved.selectedProfile, params.contextBudgetTokens);
			const turnsBudget = params.maxTurns ?? cfg.maxTurns;
			const running: RunningInfo = {
				taskId,
				startedAt: new Date(startedAtMs).toISOString(),
				peakContextTokens: 0,
				turns: 0,
				profile: resolved.profile,
				budgetTokens: budget,
				turnsBudget,
			};
			const slug = scoutSlug(task.title);
			let lastWidgetUpdate = 0;
			setScoutWidget(ctx, slug, running);
			notifyUser(ctx, `▶ scout "${task.title}" started (cwd ${repo})`, "info");

			runningPlans.add(plan.id);
			try {
				const { task: doneTask } = await executeTask({
					plan,
					task,
					missionPromptOverride: scoutMissionPrompt,
					model: resolved.model,
					thinking: resolved.thinking,
					profile: resolved.profile,
					selectedProfile: resolved.selectedProfile,
					signal,
					onStats: (stats) => {
						running.peakContextTokens = stats.peakContextTokens;
						running.turns = stats.turns;
						const now = Date.now();
						if (now - lastWidgetUpdate >= 2000) {
							lastWidgetUpdate = now;
							setScoutWidget(ctx, slug, running);
						}
					},
					overrides: {
						contextBudgetTokens: params.contextBudgetTokens,
						maxTurns: params.maxTurns,
					},
				});
				// terminal the scratch plan (its final report records the scout outcome) —
				// it must never surface in the recovery scan (listRecoverablePlans)
				const firstBullet = doneTask.digest
					?.split("\n")
					.map((l) => l.trim())
					.find((l) => l.startsWith("-"));
				completePlan(plan, `Scout [${doneTask.status}] ${doneTask.title} — ${firstBullet ?? "(no digest)"}`);
				// when a plan is active for this session AND belongs to this scout's repo, its
				// artifacts dir gets a copy of the scout's WHOLE durable output — report plus scratch
				// artifact dir (§7.4): the scratch plan is terminal and invisible, so the copy is what
				// makes the scout's findings reachable by plan. The repo check is
				// not politeness — a scout run in repo B attributed to a plan in repo A makes the
				// artifacts listing, the recent-scouts block and final-report.md disagree. When it
				// does not match the copy is skipped and the result says so. Best-effort otherwise:
				// a copy failure must never fail the scout.
				let scoutCopyPath: string | null = null;
				let scoutCopyPlanId: string | null = null;
				let scoutCopySkippedRepo: string | null = null;
				try {
					const active = getActivePlan();
					if (active && sameRepo(active.repo, repo)) {
						const copy = copyScoutArtifactsToActivePlan(active.id, plan.id, doneTask.id, doneTask.reportPath, doneTask.title);
						if (copy) {
							scoutCopyPath = copy;
							scoutCopyPlanId = active.id;
						}
					} else if (active) {
						scoutCopySkippedRepo = active.id;
					}
				} catch {
					/* the copy is a convenience; a failure must not fail the scout */
				}
				notifyUser(
					ctx,
					doneTask.status === "done"
						? `✓ scout "${doneTask.title}" done — report: ${doneTask.reportPath}`
						: `Scout ${doneTask.status}${doneTask.failureReason ? ` (${doneTask.failureReason})` : ""} — ${plan.id}`,
					doneTask.status === "done" ? "info" : "warning",
				);
				return {
					content: [
						{
							type: "text",
							text: [
								`scout ${doneTask.id} [${doneTask.status}${doneTask.failureReason ? `: ${doneTask.failureReason}` : ""}] ${doneTask.title}`,
								doneTask.digest ? `digest:\n${doneTask.digest.trim()}` : "digest: (none)",
								`report: ${doneTask.reportPath}`,
								scoutCopyPath ? `artifact copy (dir, active plan ${scoutCopyPlanId}): ${scoutCopyPath}` : null,
								scoutCopySkippedRepo ? `no artifact copy (active plan ${scoutCopySkippedRepo} belongs to a different repo than this scout's cwd)` : null,
								`turns ${doneTask.turns ?? 0} · ctx peak ${doneTask.peakContextTokens ?? 0}`,
							]
								.filter(Boolean)
								.join("\n"),
						},
					],
					details: { status: doneTask.status, reportPath: doneTask.reportPath, scratchPlan: plan.id, artifactCopy: scoutCopyPath ?? undefined },
				};
			} finally {
				// the scout owns the widget line only while it runs: hand it back to the active
				// plan or clear it outright when there is no plan. `setPlanWidget(ctx, restore, null)`
				// takes `widgetLines`' no-running branch, so what comes back is the plan's IDLE line —
				// a plan task still running in this session is not restored as running by this call.
				runningPlans.delete(plan.id);
				const restore = getActivePlan();
				if (restore) setPlanWidget(ctx, restore, null);
				else clearPlanWidget(ctx);
			}
		},
	});
}

// ---------------------------------------------------------------- dev command (/delegation-test)

/** Parse the `/delegation-test --resume <planId>[:tN]` form.
 * Returns `null` for anything that is not a resume form — the caller then treats the whole
 * argument as a mission, which is how a bare `/delegation-test <mission>` reaches `executeTask`.
 *
 * Group 1 EXCLUDES `:` on purpose (`[^\s:]+`). A greedy `(\S+)` there — the obvious spelling —
 * swallows the `:tN` suffix because the whole token is non-space, so the optional task group
 * never binds and the `[:tN]` form the usage line advertises silently degrades to a plan id
 * that fails to load. Plan ids are `YYYYMMDD-HHMMSS-<slug>` and contain no colon, so refusing
 * the colon in group 1 encodes that invariant instead of relying on backtracking. */
export function parseDelegationTestResume(args: string): { planId: string; taskId?: string } | null {
	const m = args.trim().match(/^--resume\s+([^\s:]+)(?::(t\d+))?$/);
	const planId = m?.[1];
	if (!planId) return null;
	const taskId = m?.[2];
	return taskId ? { planId, taskId } : { planId };
}

async function runDelegationTest(args: string, ctx: ExtensionCommandContext): Promise<void> {
	const argStr = args.trim();
	if (!argStr) {
		emit(ctx, "Usage: /delegation-test <mission> | /delegation-test --resume <planId>[:tN]");
		return;
	}

	const onLine = makeLineSink(ctx);

	const resume = parseDelegationTestResume(argStr);
	if (resume) {
		const { planId: planArg, taskId: taskArg } = resume;
		const plan = loadPlan(planArg);
		if (!plan) {
			emit(ctx, `No such plan: ${planArg}`);
			return;
		}
		const task = taskArg ? plan.tasks.find((t) => t.id === taskArg) : [...plan.tasks].reverse().find((t) => IS_RESUMABLE_TASK(t));
		if (!task) {
			emit(
				ctx,
				`Plan ${plan.id} has no resumable task${taskArg ? ` ${taskArg}` : ""} (resumable: failed/interrupted/cancelled, or done (over budget); statuses: ${
					plan.tasks.map((t) => `${t.id}:${t.status}`).join(", ") || "empty"
				})`,
			);
			return;
		}
		// path trust boundary: the recorded sessionPath is
		// disk-controlled content — refuse the resume when it points outside the
		// plan dir (corrupt plan.json) instead of sanitizing an arbitrary file
		const devSession = verifyTaskFilePath(plan.id, task.id, task.sessionPath, "session");
		if (devSession === null) {
			emit(ctx, `Refusing resume: task ${task.id}'s recorded sessionPath is outside the plan dir (corrupt plan.json) — fix plan.json or re-run fresh.`);
			return;
		}
		const partial = readLastAssistantText(devSession);
		const cfg = loadConfig(plan.repo);
		// resolve first (default profile / config / conductor fallback)
		const resolved = resolveWorkerModel(ctx, {}, cfg);
		const prompt = buildMissionPrompt({
			taskId: task.id,
			title: task.title,
			mission: task.mission,
			reportCapBytes: cfg.reportCapBytes,
			// a resumed task is still a task OF this plan, so the plan's standing rules ride its
			// mission exactly as they do on a fresh dispatch (types.ts `notes`)
			standingRules: plan.notes?.trim() ? plan.notes : undefined,
			workingState: {
				resumedTaskId: task.id,
				resumedTaskStatus: task.status,
				partialReport: partial,
				// honest preamble: the in-place resume reuses the verified session
				// file, so only claim restoration when it actually exists
				sessionRestored: fs.existsSync(devSession),
				gitState: gitStatusBlock(plan.repo),
			},
		});
		if (isBusy(plan.id)) {
			emit(ctx, `Plan ${plan.id} already has a running task — wait for it to finish (serial execution).`);
			return;
		}
		// sanitize the session file before resume (same guard as
		// dispatch_task's resume branch) so a power-cut truncation never reaches the worker
		const r = sanitizeSessionFile(devSession);
		if (r && r.droppedBytes > 0) console.warn(`[delegation] sanitized worker session for ${task.id}: dropped ${r.droppedBytes} corrupt byte(s)`);
		runningPlans.add(plan.id);
		emit(ctx, `▶ ${plan.id} ${task.id}: resuming worker (session ${task.sessionPath})…`);
		try {
			const { task: doneTask } = await executeTask({
				plan,
				task,
				model: resolved.model,
				thinking: resolved.thinking,
				profile: resolved.profile,
				selectedProfile: resolved.selectedProfile,
				onLine,
				missionPromptOverride: prompt,
			});
			emitTaskOutcome(ctx, plan, doneTask);
		} finally {
			runningPlans.delete(plan.id);
			if (ctx.hasUI) ctx.ui.setStatus("delegation", undefined);
		}
		return;
	}

	const mission = argStr;
	const plan = createPlan("delegation test", ctx.cwd, []);
	const taskId = nextTaskId(plan);
	const task: Task = {
		id: taskId,
		title: mission.split(/\s+/).slice(0, 8).join(" "),
		mission,
		attachedReports: [],
		status: "running",
		failureReason: null,
		reportPath: reportPath(plan.id, taskId),
		sessionPath: sessionPath(plan.id, taskId),
	};
	ensureTaskDir(plan.id, taskId);
	addTask(plan, task);

	// resolve model/thinking/profile (default profile / config / conductor fallback)
	const cfg = loadConfig(plan.repo);
	const resolved = resolveWorkerModel(ctx, {}, cfg);

	runningPlans.add(plan.id);
	emit(ctx, `▶ ${plan.id} ${task.id}: running worker (cwd ${plan.repo})…`);
	try {
		const { task: doneTask } = await executeTask({
			plan,
			task,
			model: resolved.model,
			thinking: resolved.thinking,
			profile: resolved.profile,
			selectedProfile: resolved.selectedProfile,
			onLine,
		});
		emitTaskOutcome(ctx, plan, doneTask);
	} finally {
		runningPlans.delete(plan.id);
		if (ctx.hasUI) ctx.ui.setStatus("delegation", undefined);
	}
}

function emitTaskOutcome(ctx: ExtensionCommandContext, plan: Plan, doneTask: Task): void {
	const icon = doneTask.status === "done" ? "✓" : doneTask.status === "cancelled" ? "↷" : "✗";
	const lines = [
		`${icon} ${doneTask.id} [${doneTask.status}${doneTask.failureReason ? `: ${doneTask.failureReason}` : ""}] ${doneTask.title}`,
		`   turns ${doneTask.turns ?? 0} · ctx peak ${doneTask.peakContextTokens ?? 0}`,
		`   digest: ${doneTask.digest?.split("\n").slice(0, 3).join(" ") ?? "(none)"}`,
	];
	if (doneTask.overBudget) lines.push("   ⚠ over budget: finished with valid report above the hard ceiling");
	if (doneTask.overTurns) lines.push("   ⚠ over turns: finished with valid handoff report at the turn cap");
	if (handoffLabel(doneTask.handoffMs, doneTask.reportMissing)) lines.push(`   ${handoffLabel(doneTask.handoffMs, doneTask.reportMissing)}`);
	if (doneTask.digestDerived) lines.push("   ⚠ digest derived (worker omitted `### Digest`)");
	lines.push(`   report: ${doneTask.reportPath}`);
	lines.push(`   session: ${doneTask.sessionPath}`);
	lines.push(`   plan: ${plan.id}`);
	emit(ctx, lines.join("\n"));
}
