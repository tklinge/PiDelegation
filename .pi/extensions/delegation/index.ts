/**
 * PiDelegation — entry point (DESIGN.md §15).
 *
 * Startup recovery scan (marks stale "running" tasks "interrupted");
 * worker runner + hidden /delegation-test command (kept for dev use);
 * conductor tools (start_plan, dispatch_task, set_outlook, complete_plan,
 * plan_status) + conductor protocol injection (§8.2) + widget (§9.1).
 * All five tools are registered always-active — setActiveTools is never
 * called mid-session, because tool schemas ride the request prefix and any
 * change to them would invalidate the KV cache (full re-prefill).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { Type } from "typebox";
import type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { DelegationConfig, OutlookItem, Plan, Task } from "./types.ts";
import { IS_RESUMABLE_TASK } from "./types.ts";
import { loadConfig, renderProfileTable, resolveEffectiveBudget } from "./config.ts";
import {
	addTask,
	atomicWrite,
	completePlan,
	createPlan,
	ensureTaskDir,
	finalReportPath,
	listPlans,
	listRecoverablePlans,
	loadPlan,
	nextTaskId,
	openIssuesInReport,
	planDir,
	readLastAssistantText,
	recoverStalePlans,
	reportPath,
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
	annotateInPlannotator,
	detectPlannotatorPresence,
	plannotatorExecutionMode,
	queryReviewStatus,
	triggerPlanReview,
} from "./plannotator-bridge.ts";
import {
	createEvidenceStore,
	parsePlanFile,
	renderPlanReviewMarkdown,
	sha256Hex,
	writePlanDoc,
	type ReviewEvidence,
} from "./review.ts";
import type { AttachedReport, WorkingState } from "./prompts.ts";
import { buildMissionPrompt, workerProtocol } from "./prompts.ts";
import { capDiffstat, extractReport, gitStatusBlock, recordGitState, runGit, taskGitDelta, runWorker } from "./worker.ts";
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

// Executor-side saves skip (and warn about) a missing/corrupt on-disk plan —
// warned at most once per plan id (AUDIT C1/A9).
const corruptSaveWarned = new Set<string>();

// ---------------------------------------------------------------- review gate state (§2.1–2.3)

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
// Fail-fast executionMode warning: at most once per session.
let warnedExecMode = false;

/** Emit function for the shared event bus (null until the extension is installed). */
function plannotatorEmit(): ((channel: string, payload: unknown) => void) | null {
	if (!piApi) return null;
	return (channel, payload) => {
		try {
			piApi?.events.emit(channel, payload);
		} catch {
			/* never crash a UI callback over bus delivery */
		}
	};
}

function getActivePlan(): Plan | null {
	if (!activePlanId) return null;
	const plan = loadPlan(activePlanId);
	return plan && plan.status === "active" ? plan : null;
}

// shared live state for the /plan overlay (§9.2 live tail) + the widget.
// The overlay re-reads this (and plan.json from disk) on a 1s-class interval.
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
 * invalid defaultProfile (C4), but a bad GLOBAL config must never crash pi at
 * startup: on error we warn and omit the table (empty string), so the bad
 * defaultProfile instead surfaces at first dispatch with the friendly C4 error.
 * Returns a "\n<table>" suffix, or "" when no global profiles (or on error).
 */
export function globalProfileTableSuffix(): string {
	try {
		const t = renderProfileTable(loadConfig(), "Global model profiles:");
		return t ? `\n${t}` : "";
	} catch (err) {
		console.warn(
			`[delegation] startup: could not render global profile table (${err}) — continuing without it; a bad global defaultProfile will surface at first dispatch.`,
		);
		return "";
	}
}

function injectProtocolMessage(pi: ExtensionAPI, ctx: ExtensionContext, plan: Plan): void {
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
		find(
			provider: string,
			modelId: string,
		): { reasoning?: boolean; thinkingLevelMap?: Record<string, unknown> } | undefined;
	} | null;
}

/**
 * Registry validation for a resolved (model, thinking) pair (RESEARCH.md §4.2):
 * rejects thinking on non-reasoning models and unsupported thinking levels.
 * Registry miss (unknown model / registry not ready) → warn and pass through.
 */
function validateModelThinking(
	model: string | undefined,
	thinking: string | null,
	registry: ResolveWorkerModelCtx["modelRegistry"],
): void {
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
	if (m.thinkingLevelMap && m.thinkingLevelMap[thinking] == null) {
		const supported = Object.keys(m.thinkingLevelMap).filter((k) => m.thinkingLevelMap[k] != null);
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
 * profile's budget (AUDIT C3).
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
		throw new Error(
			`Unknown profile '${profileName}'. Available: ` +
				[...Object.entries(cfg.profiles ?? {})]
					.map(([n, p]) => `${n} — ${p.description ?? ""}`)
					.join(", "),
		);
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
	else if (profile) thinking = profile.thinking; // may be null => no --thinking flag
	else if (cfg.thinking != null) thinking = cfg.thinking;
	else thinking = conductorThinking;

	const deviated = params.model != null || params.thinking != null;
	const bookProfile = deviated ? "custom" : (profileName ?? undefined);

	validateModelThinking(model, thinking, ctx.modelRegistry);
	return { model, thinking, profile: bookProfile, selectedProfile: profileName };
}

/**
 * framed plan feedback (RESEARCH.md §4.3). The deliverAs choice is
 * pure so it is unit-testable: a running worker wins (message is consumed at the
 * next decision point via the native queue); otherwise steer if the conductor is
 * mid-turn; undefined (plain send) when idle.
 */
export function pickFeedbackDeliverAs(workerRunning: boolean, idle: boolean): "steer" | "followUp" | undefined {
	if (workerRunning) return "followUp";
	if (!idle) return "steer";
	return undefined;
}

/** Send one framed plan-feedback message to the conductor (works in ALL modes). */
function sendPlanFeedback(ctx: { isIdle?: () => boolean }, text: string): Promise<unknown> {
	const workerRunning = overlayState.running != null;
	let idle = true;
	try {
		idle = ctx?.isIdle ? !!ctx.isIdle() : true;
	} catch {
		idle = true;
	}
	const deliverAs = pickFeedbackDeliverAs(workerRunning, idle);
	return piApi!.sendUserMessage(`[Plan feedback] ${text}`, deliverAs ? { deliverAs } : undefined);
}

function safeIdle(ctx: { isIdle?: () => boolean } | undefined): boolean {
	try {
		return ctx?.isIdle ? !!ctx.isIdle() : true;
	} catch {
		return true;
	}
}

// ---------------------------------------------------------------- review gate helpers (§2.1–2.3)

/** Absolute path of the plan's review doc (plan-dir copy preferred). */
function reviewDocAbs(plan: Plan): string | null {
	if (!plan.review) return null;
	const inPlanDir = path.join(planDir(plan.id), "plan.md");
	if (fs.existsSync(inPlanDir)) return inPlanDir;
	const rel = path.resolve(plan.repo, plan.review.file);
	return fs.existsSync(rel) ? rel : null;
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

/** steer|followUp choice for review messages (owned by the review gate, not /planfb). */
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
	Promise.resolve(piApi?.sendUserMessage(text, deliverAs ? { deliverAs } : undefined)).catch(() => {
		/* delivery failure is non-fatal — the notify already surfaced the event */
	});
}

/** Manual approval evidence (/plan key a, /planreview approve). */
function manualApproveReview(ctx: UiCtx, plan: Plan): void {
	if (!plan.review) {
		notifyUser(ctx, "No review state on this plan (reviewGate off or legacy plan).", "info");
		return;
	}
	if (plan.review.status === "approved") {
		notifyUser(ctx, `Plan ${plan.id} review already approved (${plan.review.approvedAt ?? "earlier"}).`, "info");
		return;
	}
	plan.review.status = "approved";
	plan.review.source = "manual";
	plan.review.approvedAt = new Date().toISOString();
	savePlan(plan);
	const entry: ReviewEvidence = {
		planId: plan.id,
		event: "approved",
		source: "manual",
		contentHash: plan.review.contentHash,
		at: plan.review.approvedAt,
	};
	evidenceStore.record(entry);
	notifyUser(ctx, `Plan ${plan.id} review approved (manual) — dispatch unblocked.`, "info");
}

/** (Re-)trigger the browser review with the CURRENT doc (re-hashed on drift). */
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
	plan.review.status = "pending";
	plan.review.contentHash = hash;
	savePlan(plan);
	evidenceStore.record({ planId: plan.id, event: "pending", contentHash: hash, at: new Date().toISOString() });
	const emitFn = plannotatorEmit();
	const start = emitFn ? await triggerPlanReview(emitFn, content, plan.review.file) : null;
	if (start) {
		plan.review.reviewId = start.reviewId;
		savePlan(plan);
		notifyUser(ctx, `Review (re)opened for ${plan.review.file} — approve in the browser UI.`, "info");
	} else {
		notifyUser(ctx, "Plannotator not available — review stays pending. Approve manually: /plan (key a) or /planreview approve.", "warning");
	}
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
	/** Selected profile name BEFORE "custom" bookkeeping (null when unset) — the effective budget resolves from it (AUDIT C3). */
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
 * Plan writes are DISK-FRESH (AUDIT C1/A9): every executor-side save re-reads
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
	// effective budget — single resolver (AUDIT A8/C3): dispatch param >
	// selected profile's own > global
	cfg.contextBudgetTokens = resolveEffectiveBudget(cfg, opts.selectedProfile ?? null, opts.overrides?.contextBudgetTokens);
	if (opts.overrides?.maxTurns != null) cfg.maxTurns = opts.overrides.maxTurns;
	const now = () => new Date().toISOString();

	// Path trust boundary (AUDIT C10/D2): re-derive/verify this task's session
	// + report paths against the plan dir — a corrupt plan.json must never
	// make the executor spawn with (or write/truncate) a file outside it.
	const sessionFile = verifyTaskFilePath(plan.id, task.id, task.sessionPath, "session");
	const reportFile = verifyTaskFilePath(plan.id, task.id, task.reportPath, "report");
	if (sessionFile === null || reportFile === null) {
		console.warn(
			`[delegation] task ${task.id} (plan ${plan.id}): recorded file path outside the plan dir (corrupt plan.json) — refusing to run`,
		);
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
				console.warn(
					`[delegation] plan ${plan.id} missing or corrupt on disk at executor save (task ${task.id}) — skipping save; stale snapshot not resurrected`,
				);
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
		// executor liveness stamp: refreshed every 10s while the worker runs so
		// the startup recovery scan can tell a live executor from a crashed one
		heartbeatAt: now(),
	});

	// Liveness heartbeat: cleared in the finally below so it stops
	// on ALL paths (success, failure, abort) once the worker finishes.
	// The tick is wrapped (AUDIT C2): it is the only unguarded async callback
	// in the executor, and a disk I/O error (ENOSPC/EACCES) here must log
	// once and continue — never crash the conductor process.
	const heartbeatTimer = setInterval(
		() => {
			try {
				saveTask({ heartbeatAt: new Date().toISOString() });
			} catch (err) {
				if (!ioSaveWarned) {
					ioSaveWarned = true;
					console.warn(
						`[delegation] heartbeat save failed for ${task.id} (plan ${plan.id}): ${err instanceof Error ? err.message : String(err)} — continuing`,
					);
				}
			}
		},
		10_000,
	);

	try {
		const missionPrompt =
			opts.missionPromptOverride ??
			buildMissionPrompt({ taskId: task.id, title: task.title, mission: task.mission, reportCapBytes: cfg.reportCapBytes });

		let result;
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
			});
		} catch (spawnErr: unknown) {
			// C7: worker transport spawn rejected — record failure, write report, return clean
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
		// extracted.report is NOT the "(no final text)" fallback (extractReport
		// never returns empty; worker.ts:530-532).
		const overBudgetStop = result.failureReason === "context_budget_exceeded";
		const overTurnsStop = result.failureReason === "max_turns";
		const gracefulFinish = (overBudgetStop || overTurnsStop) && result.finalText.trim() !== "";
		const failed = result.failureReason !== null && !gracefulFinish;
		const status = !failed ? "done" : result.failureReason === "aborted" ? "cancelled" : "failed";

		// one post-worker git snapshot, shared by the failure report and the task
		// record so they always agree (DESIGN.md §5.2)
		const postGit = cfg.gitRecord ? recordGitState(plan.repo) : null;

		let reportText = extracted.report;
		if (failed) {
			// partial report: last assistant text + git state (DESIGN.md §5.2)
			const extra: string[] = [`\n\n<!-- failure: ${result.failureReason} -->`];
			if (postGit?.isGit) {
				extra.push(
					`\n## Git State At Stop\n- HEAD: ${postGit.preSha ?? "?"}\n- dirty: ${postGit.dirty ? "yes" : "no"}`,
				);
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
		writePrivateFile(reportFile, reportText);
		// D7: the worker (a separate pi process) creates session.jsonl under its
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
			overBudget: gracefulFinish && result.failureReason === "context_budget_exceeded" || undefined,
			// graceful-finish: turn-cap stop that still produced a valid handoff report
			overTurns: gracefulFinish && result.failureReason === "max_turns" || undefined,
			digest: extracted.digest,
			digestDerived: extracted.digestDerived || undefined,
			reportPath: reportFile,
			sessionPath: sessionFile,
			dirtyAfter: postGit?.dirty,
			// changedFiles = what THIS task did (per-task delta: post minus pre, DESIGN.md
			// §10); dirtyAfter/postSha stay whole-tree state. Falls back to the whole
			// dirty tree when there is no usable pre snapshot.
			changedFiles:
				preGit?.isGit && postGit?.isGit ? taskGitDelta(preGit, postGit) : postGit?.changedFiles,
			postSha: postGit?.preSha,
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
		return { task, exitCode: result.exitCode };
	} finally {
		clearInterval(heartbeatTimer);
	}
}

// ---------------------------------------------------------------- conductor result text

function nextStepNudge(plan: Plan): string {
	const done = plan.tasks.filter((t) => t.status === "done").length;
	// count, don't hard-code: pi can run sibling tool calls concurrently, so a
	// plan_status/set_outlook may legitimately observe a running task (AUDIT U16)
	const running = plan.tasks.filter((t) => t.status === "running").length;
	return `Plan ${plan.id} active: ${plan.outlook.length} outlook item(s), ${done}/${plan.tasks.length} task(s) done, ${running} running — dispatch the next task, update the outlook (set_outlook), or complete the plan (complete_plan) after verifying.`;
}

/**
 * Effective-profile echo for tool results (AUDIT A2/P6): the dispatch_task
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

/** Full tool result text for a finished dispatch (what the conductor LLM reads). */
function formatDispatchResult(plan: Plan, t: Task): string {
	const icon = t.status === "done" ? "✓" : t.status === "cancelled" ? "↷" : "✗";
	const lines: string[] = [];
	lines.push(`${icon} ${t.id} "${t.title}" — ${t.status}${t.overBudget ? " (over budget)" : t.overTurns ? " (over turns)" : t.failureReason ? ` (${t.failureReason})` : ""}`);
	if (t.digest) lines.push(`Digest${t.digestDerived ? " (derived — worker omitted `### Digest`)" : ""}:\n${t.digest}`);
	lines.push(`changed files: ${t.changedFiles?.length ? t.changedFiles.join(", ") : "none"}`);
	lines.push(`turns ${t.turns ?? 0} · ctx peak ${formatTokensK(t.peakContextTokens ?? 0)} · ${usageString(t.usage)}`);
	if (t.reportPath) lines.push(`report: ${t.reportPath}`);
	// resume hint only when the resume guard (IS_RESUMABLE_TASK) will accept it —
	// a plain done task's session is not resumable (AUDIT U6)
	if (t.sessionPath) lines.push(`worker session: ${t.sessionPath}${IS_RESUMABLE_TASK(t) ? ` (resume with resumeTaskId="${t.id}")` : ""}`);
	if (t.overBudget) {
		lines.push(
			`Over budget: peak ${t.peakContextTokens} exceeded the ceiling — the report may be incomplete: accept it, or resume via resumeTaskId="${t.id}".`,
		);
	} else if (t.overTurns) {
		lines.push(
			`Over turns: ${t.turns ?? 0} turns reached the turn cap — the handoff report may be incomplete: accept it, or resume via resumeTaskId="${t.id}" for a fresh turn budget.`,
		);
	} else if (t.status !== "done") {
		lines.push(
			`Failure decision is yours: re-run fresh (sharpen the mission), resume via resumeTaskId="${t.id}", re-scope, or drop from the outlook — say what you chose.`,
		);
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
		let changed;
		const orphans: { planId: string; taskId: string; pid: number }[] = [];
		try {
			changed = recoverStalePlans(Date.now(), undefined, (info) => orphans.push(info));
		} catch (err) {
			console.error(`[delegation] recovery scan failed: ${err}`);
			return;
		}
		if (changed.length > 0) {
			let summary = changed
				.map(
					(p) =>
						`${p.id} (${p.repo}) — ${p.tasks.filter((t) => t.status === "interrupted").length} interrupted task(s)`,
				)
				.join("; ");
			if (orphans.length > 0) {
				summary +=
					`; killed ${orphans.length} orphan worker process(es): ${orphans.map((o) => `${o.taskId}@${o.planId} (pid ${o.pid})`).join(", ")}`;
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
		// review gate: restart recovery (risk R9) + fail-fast executionMode warning (§2.5)
		try {
			const rplan = getActivePlan();
			if (rplan?.review) {
				if (rplan.review.status === "pending" && rplan.review.reviewId && piApi) {
					const rec = await queryReviewStatus(plannotatorEmit()!, rplan.review.reviewId);
					if (rec.status === "completed" && rec.approved) {
						rplan.review.status = "approved";
						rplan.review.source = "plannotator";
						rplan.review.approvedAt = new Date().toISOString();
						if (rec.feedback) rplan.review.feedback = rec.feedback;
						savePlan(rplan);
						evidenceStore.record({
							planId: rplan.id,
							event: "approved",
							source: "plannotator",
							contentHash: rplan.review.contentHash,
							reviewId: rplan.review.reviewId,
							at: rplan.review.approvedAt,
						});
						notifyUser(ctx, `Plan ${rplan.id} review approved (recovered at session start) — dispatch unblocked.`, "info");
					} else if (rec.status === "pending") {
						notifyUser(ctx, `Plan ${rplan.id} review still pending — approve in the browser UI, or /planreview resubmit / key a.`, "info");
					}
				}
				if (!warnedExecMode) {
					const presence = detectPlannotatorPresence();
					const mode = plannotatorExecutionMode(rplan.repo);
					if (presence.installed && mode !== "external") {
						warnedExecMode = true;
						notifyUser(
							ctx,
							`Plannotator runs in '${mode}' mode here — approving a plan via /plannotator-plan-mode in this repo would let Plannotator (not the delegation conductor) execute it. Set executionMode to "external" in .pi/plannotator.json ({"executionMode":"external"}). The start_plan review path is unaffected.`,
							"warning",
						);
					}
				}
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
			// A bad config must never break agent start (C4): skip protocol
			// re-injection this round; the C4 error still surfaces at dispatch.
			console.warn(`[delegation] before_agent_start: skipping protocol re-injection — config error: ${err}`);
			return undefined;
		}
		const profileTable = renderProfileTable(cfg);
		return protocolInjection(ctx, plan, profileTable, cfg.contextBudgetTokens);
	});

	// review gate: async results from the Plannotator bridge (§2.1–2.3).
	// Both handlers are defensive — a malformed event must never crash the host.
	pi.events.on("plannotator:review-result", (ev: unknown) => {
		try {
			const e = ev as { reviewId?: unknown; approved?: unknown; feedback?: unknown };
			if (!e || typeof e.reviewId !== "string") return;
			const plan = getActivePlan();
			if (plan?.review && plan.review.status === "pending" && plan.review.reviewId === e.reviewId) {
				const at = new Date().toISOString();
				if (e.approved === true) {
					plan.review.status = "approved";
					plan.review.source = "plannotator";
					plan.review.approvedAt = at;
					if (typeof e.feedback === "string" && e.feedback) plan.review.feedback = e.feedback;
					savePlan(plan);
					evidenceStore.record({ planId: plan.id, event: "approved", source: "plannotator", contentHash: plan.review.contentHash, reviewId: e.reviewId, at });
					if (lastUiCtx) notifyUser(lastUiCtx, `Plan ${plan.id} approved — dispatch unblocked.`, "info");
					injectReviewMessage(`[Review approved] Plan ${plan.id}: the human approved the plan of record (${plan.review.file}) in the Plannotator UI. Dispatch the first task.`);
				} else {
					const feedback = typeof e.feedback === "string" ? e.feedback : "(no feedback)";
					plan.review.feedback = feedback;
					savePlan(plan);
					evidenceStore.record({ planId: plan.id, event: "denied", source: "plannotator", reviewId: e.reviewId, feedback, at });
					if (lastUiCtx) notifyUser(lastUiCtx, `Plan ${plan.id} review denied — revise the plan doc; re-open with /plan (key o) or /planreview resubmit.`, "warning");
					injectReviewMessage(
						`[Review denied] Plan ${plan.id}: the human rejected the plan of record (${plan.review.file}). Feedback: ${feedback}. ` +
							`Make targeted edits to the plan doc (not a rewrite), then ask the user to re-open the review (/plan key o or /planreview resubmit).`,
					);
				}
				return;
			}
			// advisory final-report review (§2.7): the plan is already terminal — find it
			// on disk by reviewId (complete_plan(openForReview) recorded it there)
			const frp = listPlans().find((p) => p.finalReportReview?.status === "pending" && p.finalReportReview.reviewId === e.reviewId);
			if (frp) {
				const at = new Date().toISOString();
				const feedback = typeof e.feedback === "string" ? e.feedback : "";
				savePlanMerged(frp.id, (p) => {
					if (p.finalReportReview) {
						p.finalReportReview.status = "resolved";
						p.finalReportReview.resolvedAt = at;
					}
				});
				if (e.approved === true) {
					if (lastUiCtx) notifyUser(lastUiCtx, `Final report for plan ${frp.id} accepted in the advisory review.`, "info");
				} else {
					if (lastUiCtx) notifyUser(lastUiCtx, `Final report for plan ${frp.id}: review feedback received — revise the report.`, "info");
					injectReviewMessage(
						`[Plan review · final report] Plan ${frp.id}: the human annotated final-report.md. Feedback: ${feedback || "(no feedback)"}. ` +
							`Revise the report file (targeted edits), then re-open the review (/planreview final resubmit) so the user can see the changes.`,
					);
				}
			}
		} catch {
			/* defensive: event handling must never crash the host */
		}
	});
	pi.events.on("plannotator:plan-approved", (ev: unknown) => {
		try {
			const e = ev as { cwd?: unknown; planFilePath?: unknown; planContent?: unknown; feedback?: unknown };
			const plan = getActivePlan();
			if (!e || typeof e.planFilePath !== "string" || typeof e.planContent !== "string" || !plan?.review) return;
			const abs = path.resolve(typeof e.cwd === "string" ? e.cwd : plan.repo, e.planFilePath);
			const pendingAbs = path.resolve(plan.repo, plan.review.file);
			if (abs !== pendingAbs) return; // approval for a different doc
			const hash = sha256Hex(e.planContent);
			if (plan.review.contentHash && hash !== plan.review.contentHash) {
				if (lastUiCtx) notifyUser(lastUiCtx, `Plan ${plan.id}: approved doc differs from the pending doc (hash mismatch) — re-review required.`, "warning");
				return;
			}
			if (plan.review.status !== "pending") return;
			const at = new Date().toISOString();
			plan.review.status = "approved";
			plan.review.source = "plannotator";
			plan.review.approvedAt = at;
			if (typeof e.feedback === "string" && e.feedback) plan.review.feedback = e.feedback;
				savePlan(plan);
				evidenceStore.record({ planId: plan.id, event: "approved", source: "plannotator", contentHash: hash, at });
				if (lastUiCtx) notifyUser(lastUiCtx, `Plan ${plan.id} approved (plannotator plan-mode handoff) — dispatch unblocked.`, "info");
				injectReviewMessage(`[Plan approved] Plan ${plan.id}: the human approved the plan of record (${plan.review.file}) via Plannotator's plan mode. Dispatch the first task.`);
		} catch {
			/* defensive: event handling must never crash the host */
		}
	});

	registerTools(pi);

	// /plan overlay (DESIGN.md §9.2) — TUI: custom component; other modes: text summary.
	pi.registerCommand("plan", {
		description:
			"Delegation plan: tasks, outlook, report browser (r), live worker tail (l) — TUI overlay; text summary in other modes",
		handler: async (_args, ctx) => {
			if (ctx.mode === "tui" && ctx.hasUI && typeof ctx.ui?.custom === "function") {
				await ctx.ui.custom<void>((tui, theme, _keybindings, done) =>
					new PlanOverlayComponent(
						{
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
							// 'f' in the overlay sends framed plan feedback (RESEARCH.md §4.3)
							sendFeedback: (text: string) => {
								sendPlanFeedback(ctx, text).catch((err: unknown) => {
									// C9: never rethrow — surface a visible warning
									const msg = err instanceof Error ? err.message : String(err);
									console.warn(`[delegation] plan feedback failed: ${msg}`);
								});
							},
							// 'a' in the overlay approves the review manually (manual evidence)
							approveReview: () => {
								const p = getActivePlan();
								if (p) manualApproveReview(ctx as UiCtx, p);
							},
							// 'o' in the overlay opens in Plannotator (else built-in pagers)
							openInPlannotator: (target: string) => {
								void (async () => {
									const p = getActivePlan();
									if (!p || !piApi) return;
									const presence = detectPlannotatorPresence();
									if (!presence.installed) {
										notifyUser(ctx as UiCtx, "Plannotator not installed — use the built-in pagers (r report · m mission · p plan · g goal).", "warning");
										return;
									}
									try {
										if (target.startsWith("task:")) {
											const t = p.tasks.find((x) => x.id === target.slice(5));
											if (!t) return;
											if (t.reportPath && fs.existsSync(t.reportPath)) {
												const rp = verifyTaskFilePath(p.id, t.id, t.reportPath, "report");
												if (rp === null) {
													notifyUser(ctx as UiCtx, `report path outside plan dir (corrupt plan.json) — refusing: ${t.reportPath}`, "warning");
													return;
												}
												const out = plannotatorEmit()
													? await annotateInPlannotator(plannotatorEmit()!, { filePath: rp })
													: { unavailable: true };
												if ("unavailable" in out) {
													notifyUser(ctx as UiCtx, "Plannotator not loaded in this session — use the built-in pagers.", "warning");
													return;
												}
												if (!out.exit && out.feedback) injectReviewMessage(`[Plan review · ${t.id} report] ${out.feedback}`);
											} else {
												const out = plannotatorEmit()
													? await annotateInPlannotator(plannotatorEmit()!, {
															filePath: `${t.id}-mission.md`,
															markdown: `# Mission ${t.id}: ${t.title}\n\n${t.mission ?? "(no mission)"}`,
														})
													: { unavailable: true };
												if ("unavailable" in out) {
													notifyUser(ctx as UiCtx, "Plannotator not loaded in this session — use the built-in pagers.", "warning");
													return;
												}
												if (!out.exit && out.feedback) injectReviewMessage(`[Plan review · ${t.id} mission] ${out.feedback}`);
											}
										} else if (target === "finalReport") {
											const fp = finalReportPath(p.id);
											if (!fs.existsSync(fp)) {
												notifyUser(ctx as UiCtx, "No final report on disk yet.", "warning");
												return;
											}
											const out = plannotatorEmit()
												? await annotateInPlannotator(plannotatorEmit()!, { filePath: fp })
												: { unavailable: true };
											if ("unavailable" in out) {
												notifyUser(ctx as UiCtx, "Plannotator not loaded in this session — use the built-in pagers.", "warning");
												return;
											}
											if (!out.exit && out.feedback) injectReviewMessage(`[Plan review · final report] ${out.feedback}`);
										} else {
											// plan of record: (re-)trigger the plan review (re-hashed on drift)
											await resubmitReview(ctx as UiCtx, p);
										}
									} catch (err) {
										const msg = err instanceof Error ? err.message : String(err);
										notifyUser(ctx as UiCtx, `open-in-plannotator failed: ${msg}`, "warning");
									}
								})();
							},
						},
					),
				);
				return;
			}
			// non-TUI (print/json): plain text summary instead (§9.2)
			const plan = getActivePlan();
			const lines = plan
				? [planSummaryText(plan, overlayState.running)]
				: ["No active plan in this session (start one with start_plan)."];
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
					lines.push(
						`  ${p.id} — ${p.goal} — repo ${p.repo} — ${p.tasks.length} task(s) — updated ${age === "unknown" ? "at unknown time" : `${age} ago`}`,
					);
				}
			}
			emit(ctx, lines.join("\n"));
		},
	});

	// /planreview — review gate, headless (status/approve/show/resubmit; §2.9).
	pi.registerCommand("planreview", {
		description: "Review gate (headless): /planreview [status|approve|show|resubmit]",
		handler: async (args, ctx) => {
			lastUiCtx = ctx as UiCtx;
			const parts = ((args ?? "").trim().split(/\s+/)).filter(Boolean);
			// advisory final-report review (§2.7) — works with NO active plan
			if (parts[0] === "final") {
				const sub = (parts[1] ?? "status").toLowerCase();
				const frp = listPlans().find((p) => p.finalReportReview);
				if (!frp?.finalReportReview) {
					emit(ctx, "No final-report review on record (complete_plan(openForReview: true) opens one).");
					return;
				}
				const fr = finalReportPath(frp.id);
				if (sub === "status") {
					emit(ctx, `final-report review: ${frp.finalReportReview.status} — plan ${frp.id} · reviewId ${frp.finalReportReview.reviewId}${frp.finalReportReview.resolvedAt ? ` · resolved ${frp.finalReportReview.resolvedAt}` : ""}\n  report: ${fr}`);
				} else if (sub === "show") {
					let content: string | null = null;
					try {
						content = fs.readFileSync(fr, "utf8");
					} catch {
						content = null;
					}
					if (content === null) emit(ctx, `final report not found on disk: ${fr}`);
					else emit(ctx, content.length > 4000 ? `${content.slice(0, 4000)}\n… [truncated ${content.length - 4000} chars]` : content);
				} else if (sub === "resubmit") {
					if (!piApi) {
						emit(ctx, "Plannotator API unavailable — cannot re-open the review.");
						return;
					}
					let content: string | null = null;
					try {
						content = fs.readFileSync(fr, "utf8");
					} catch {
						content = null;
					}
					if (content === null) {
						emit(ctx, `final report not found on disk: ${fr}`);
						return;
					}
					const start = piApi ? await triggerPlanReview(plannotatorEmit()!, content, fr) : null;
					if (start) {
						savePlanMerged(frp.id, (p) => {
							p.finalReportReview = { reviewId: start.reviewId, status: "pending" };
						});
						emit(ctx, `Final-report review re-opened for ${fr} (reviewId ${start.reviewId}).`);
					} else {
						emit(ctx, "Plannotator not available in this session — review not opened.");
					}
				} else {
					emit(ctx, "Usage: /planreview final [status|show|resubmit]");
				}
				return;
			}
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
				const lines = [`review: ${r.status}${drift}${r.source ? ` [${r.source}]` : ""}`, `  doc: ${r.file}`];
				if (r.contentHash) lines.push(`  hash: ${r.contentHash.slice(0, 16)}…`);
				if (r.reviewId && r.status === "pending") lines.push(`  reviewId: ${r.reviewId}`);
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

	// /planfb — framed plan feedback, non-TUI fallback for the /plan
	// overlay's 'f' key. Works in all modes (sendUserMessage is an API method).
	pi.registerCommand("planfb", {
		description: "Send framed plan feedback to the conductor (non-TUI fallback for the /plan overlay 'f' key)",
		handler: async (args, ctx) => {
			const text = args.trim();
			if (!text) {
				emit(ctx, "Usage: /planfb <feedback text>");
				return;
			}
			await sendPlanFeedback(ctx, text);
			emit(ctx, `Plan feedback sent (${pickFeedbackDeliverAs(overlayState.running != null, safeIdle(ctx)) ?? "idle"}).`);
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
// all five tools are registered always-active (KV-stable: no setActiveTools
// ever, so the request prefix stays cacheable). The "no plan" guard for
// dispatch_task/set_outlook/complete_plan is the runtime check in their
// execute functions, not tool hiding.

// outlook item = back-compat bare string OR "Epic sub-task" object
// {title, profile?, detail?, mission?} (types.ts OutlookItem).
const OUTLOOK_ITEM_SCHEMA = Type.Union(
	[
		Type.String({ description: "Short task title" }),
		Type.Object({
			title: Type.String({ description: "Short task title (one line)" }),
			profile: Type.Optional(Type.String({ description: "Intended model profile name" })),
			detail: Type.Optional(Type.String({ description: "1-3 sentences: what this task will do and why" })),
			mission: Type.Optional(
				Type.String({ description: "Optional pre-drafted full mission text (advisory — the conductor adapts it at dispatch)" }),
			),
		}),
	],
	{
		description:
			"A planned task: a short title string, or an object with title, intended profile, a 1-3 sentence detail and an optional pre-drafted mission",
	},
);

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
			goal: Type.Optional(
				Type.String({ description: "What the plan accomplishes (1-2 sentences). Optional when planFile has a '# <goal>' heading." }),
			),
			repo: Type.Optional(
				Type.String({ description: "Absolute path of the target repo (default: current working directory)" }),
			),
			outlook: Type.Optional(
				Type.Array(OUTLOOK_ITEM_SCHEMA, {
					description:
						"Advisory ordered list of intended tasks (~5-20 items, each a short title or an object {title, profile?, detail?, mission?}); not a contract",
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
				throw new Error(
					`This session already owns active plan ${existing.id} — advance it with plan_status / dispatch_task (one active plan per session).`,
				);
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
			let outlook: Array<string | OutlookItem> = params.outlook ?? [];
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
					outlook = parsed.outlook.map((o) =>
						o.profile || o.detail ? { title: o.title, ...(o.profile ? { profile: o.profile } : {}), ...(o.detail ? { detail: o.detail } : {}) } : o.title,
					);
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
			// review gate (§2.1): doc of record + evidence + browser review trigger
			const cfg = loadConfig(repo);
			let reviewBlock = "";
			if (cfg.reviewGate !== "off") {
				const doc = planDocContent ?? renderPlanReviewMarkdown(plan, { now: new Date().toISOString() });
				const hash = sha256Hex(doc);
				const docRel = planDocContent
					? path.relative(repo, path.resolve(repo, params.planFile as string))
					: path.join(cfg.reviewDocDir, `${plan.id}.md`);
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
					reviewBlock = "\nReview satisfied immediately (an identical document was already approved this session).";
				} else {
					plan.review = { status: "pending", file: docRel, contentHash: hash, reviewedVersion: plan.version };
					const presence = detectPlannotatorPresence();
					const start = presence.installed && piApi ? await triggerPlanReview(plannotatorEmit()!, doc, docRel) : null;
					if (start) {
						plan.review.reviewId = start.reviewId;
						reviewBlock = `\nReview opened in Plannotator for ${docRel} — dispatch_task stays BLOCKED until the human approves. On denial: revise the doc (targeted edits), then /plan (key o) or /planreview resubmit re-opens the review.`;
					} else if (presence.installed) {
						reviewBlock = `\nPlannotator is installed but not loaded in this session — the review could NOT be opened (gate pending). Open it: /plan (key o) or /planreview resubmit; approve manually: /plan (key a) or /planreview approve.`;
					} else {
						reviewBlock = `\nPlannotator is not installed — review gate is pending without a browser UI. Approve manually: /plan (key a) or /planreview approve (or install with: pi install npm:@plannotator/pi-extension).`;
					}
				}
				savePlan(plan);
				evidenceStore.record({
					planId: plan.id,
					event: plan.review.status === "pending" ? "pending" : "approved",
					source: plan.review.source,
					contentHash: hash,
					reviewId: plan.review.reviewId,
					at: new Date().toISOString(),
				});
			}
			return {
				content: [
					{
						type: "text",
						text: `Plan ${plan.id} created (repo: ${repo}).\n` +
							(plan.outlook.length
								? `outlook (${plan.outlook.length}):\n${outlookEchoLines(plan.outlook)}\n`
								: "outlook (0): (none)\n") +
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
			"Run ONE worker on the active plan (serial; refuses a second dispatch while one runs). The worker gets a fresh session, the mission, optionally attached prior reports and (on resume) its own prior session. Long-running: streams live. Returns status, digest, changed files, usage/peak context and the report path. Model profiles: the table below (when global profiles exist) is a GLOBAL-config summary only — repo-level profiles and their effective budgets are NOT listed in this description; the effective profile table for the active plan's repo is echoed in the start_plan and dispatch_task results, so choose profiles from the most recently echoed table." + globalProfileTableSuffix(),
		promptSnippet: "Run one worker task serially on the active plan (long-running)",
		promptGuidelines: [
			"dispatch_task missions must name exact file paths and acceptance criteria; attach prior reports via attachReports when their content matters.",
			"Run exactly one dispatch_task at a time; after each result decide: next task / set_outlook / ask the user / complete_plan.",
		],
		parameters: Type.Object({
			mission: Type.String({
				description: "Full mission text: exact file paths, what to do, acceptance criteria",
			}),
			title: Type.Optional(Type.String({ description: "Short task title (default: first words of the mission)" })),
			attachReports: Type.Optional(
				Type.Array(Type.String(), { description: 'Task ids whose full report.md to attach (e.g. ["t1"])' }),
			),
			resumeTaskId: Type.Optional(
				Type.String({ description: 'Resume a failed/interrupted/cancelled task, or a done task that finished over budget (e.g. "t2"), with its worker session' }),
			),
			contextBudgetTokens: Type.Optional(
				Type.Number({ description: "Per-task context HARD-ceiling override (graceful-abort threshold; precedence: dispatch param > profile > global; the wrap-up nudge fires once at 75% of the effective budget)" }),
			),
			maxTurns: Type.Optional(Type.Number({ description: "Per-task turn cap override" })),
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

			// review gate (§2.1): dispatch requires approval evidence (hard) or warns (advisory)
			if (plan.review && plan.review.status === "pending") {
				if (cfg.reviewGate === "hard") {
					throw new Error(
						`dispatch_task blocked: plan ${plan.id} is awaiting human review (doc: ${plan.review.file}). ` +
							`Approve in the Plannotator review UI, or manually via /plan (key a) / /planreview approve. (reviewGate: hard)`,
					);
				}
				notifyUser(ctx, `reviewGate advisory: plan ${plan.id} is still awaiting review — dispatching anyway.`, "warning");
			}

			// C17: reject empty/whitespace-only missions at the tool boundary
			if (!params.mission || !params.mission.trim()) {
				throw new Error("dispatch_task: mission is empty — provide a non-empty mission string.");
			}
			// C17: reject invalid thinking levels (must be one of the allowed set)
			const ALLOWED_THINKING = ["off", "minimal", "low", "medium", "high", "xhigh"];
			if (params.thinking != null && !ALLOWED_THINKING.includes(params.thinking)) {
				throw new Error(`dispatch_task: invalid thinking level '${params.thinking}' — allowed: ${ALLOWED_THINKING.join("|")}.`);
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
						throw new Error(
							`attachReports: unknown task or missing report "${id}" (tasks: ${plan.tasks.map((x) => x.id).join(", ") || "none"})`,
						);
					}
					// path trust boundary (AUDIT C10/D2): a recorded reportPath outside
					// the plan dir is refused, never read
					const rp = verifyTaskFilePath(plan.id, t.id, t.reportPath, "report");
					if (rp === null) {
						throw new Error(
							`attachReports: task ${t.id}'s recorded reportPath (${t.reportPath}) is outside the plan dir (corrupt plan.json) — refusing to read it.`,
						);
					}
					const content = fs.readFileSync(rp, "utf8");
					totalBytes += Buffer.byteLength(content, "utf8");
					attached.push({ taskId: t.id, title: t.title, content });
				}
				if (totalBytes > cfg.maxAttachedReportBytes) {
					throw new Error(
						`Dispatch rejected: attached reports total ${totalBytes} bytes, exceeding maxAttachedReportBytes ${cfg.maxAttachedReportBytes}. Remove attachments or split the work across tasks.`,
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
					// path trust boundary (AUDIT C10/D2): the recorded sessionPath is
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
					if (r && r.droppedBytes > 0)
						console.warn(`[delegation] sanitized worker session for ${resumedTask.id}: dropped ${r.droppedBytes} corrupt byte(s)`);
					return {
						resumedTaskId: t.id,
						resumedTaskStatus: t.status,
						partialReport: readLastAssistantText(eff),
						// honest preamble: only claim restoration when the session file actually exists
						sessionRestored: fs.existsSync(eff),
						gitState,
						resumedTaskOverTurns: t.overTurns || undefined,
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
				status: "running",
				failureReason: null,
				reportPath: reportPath(plan.id, taskId),
				// resume (DESIGN.md §5.3): reuse the resumed task's session file so the
				// worker really continues its own session; the new task keeps its own
				// report path + task dir. Non-resume: fresh session file. The session
				// value is the verified (plan-dir-confined) path from above.
				sessionPath: resumedTask
					? (resumedSession ?? sessionPath(plan.id, resumedTask.id))
					: sessionPath(plan.id, taskId),
				profile: resolved.profile,
				model: resolved.model,
				thinking: resolved.thinking,
			};
			ensureTaskDir(plan.id, taskId);
			// Disk-fresh merge write (savePlanMerged): a concurrent sibling tool call (pi
			// runs sibling calls in parallel) may have written the plan since the entry
			// snapshot was loaded — merge the new task against the current on-disk state
			// instead of clobbering its fields with this entry snapshot.
			const savedTask = savePlanMerged(plan.id, (p) => {
				p.tasks.push(task);
			});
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
				planContext: cfg.planDocPointer
					? (() => {
							const inPlanDir = path.join(planDir(plan.id), "plan.md");
							const planDocPath = fs.existsSync(inPlanDir)
								? inPlanDir
								: plan.review
									? path.resolve(plan.repo, plan.review.file)
									: undefined;
							const prior = plan.tasks.filter((t) => t.status === "done" && t.reportPath).slice(-5).map((t) => t.reportPath as string);
							return { planDocPath, priorReportPaths: prior.length > 0 ? prior : undefined };
						})()
					: undefined,
			});

			const startedAtMs = Date.now();
			// single budget resolver (AUDIT A8/C3): param > selected profile's own > global;
			// resolves from the SELECTED profile name, so a deviated dispatch that still
			// names a profile books that profile's budget (never the "custom" label)
			const budget = resolveEffectiveBudget(cfg, resolved.selectedProfile, params.contextBudgetTokens);
			const turnsBudget = params.maxTurns ?? cfg.maxTurns;
			const running: RunningInfo = { taskId, startedAt: new Date(startedAtMs).toISOString(), peakContextTokens: 0, turns: 0, profile: resolved.profile, budgetTokens: budget, turnsBudget };
			let lastWidgetUpdate = 0;
			// expose live state to the /plan overlay (§9.2) + live tool row (§9.3)
			overlayState.running = running;
			overlayState.liveTail = [];
			overlayState.livePath = task.sessionPath;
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
						// live view (t2): the in-flight assistant text/thinking tail line;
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
					notifyUser(
						ctx,
						`Task ${doneTask.id} ${doneTask.status}${doneTask.failureReason ? ` (${doneTask.failureReason})` : ""} — ${plan.id}`,
						"warning",
					);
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
					turns: doneTask.turns,
					peakContextTokens: doneTask.peakContextTokens,
					usage: doneTask.usage,
					reportPath: doneTask.reportPath,
					durationMs: Date.now() - startedAtMs,
					openIssues,
					overBudget: doneTask.overBudget, // graceful-finish: done at the hard ceiling with a valid report
					overTurns: doneTask.overTurns, // graceful-finish: done at the turn cap with a valid handoff report
					profile: doneTask.profile, // resolved model info surfaced in the result row
					thinking: doneTask.thinking,
				};
				// the result reflects DISK truth: a concurrent set_outlook (sibling
				// tool call) may have updated the plan while the task ran (AUDIT C1/A9)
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
		promptGuidelines: [
			"Use set_outlook when reality diverges from the plan's intended task list (add, drop, reorder, rename).",
		],
		parameters: Type.Object({
			titles: Type.Array(OUTLOOK_ITEM_SCHEMA, {
				description:
					"New ordered list of intended tasks (replaces the outlook); each a short title string or an object {title, profile?, detail?, mission?}",
			}),
			reReview: Type.Optional(
				Type.Boolean({
					description:
						"Tier 1: re-open the human review gate after this outlook change (the approach holds, the scope changed) — update the plan of record first.",
				}),
			),
		}),
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const plan = getActivePlan();
			if (!plan) throw new Error("No active plan in this session — call start_plan first.");
			// Disk-fresh merge write (savePlanMerged): a concurrent sibling tool call (pi
			// runs sibling calls in parallel) may have written the plan since the entry
			// snapshot was loaded — merge the new outlook against the current on-disk
			// state instead of clobbering its fields with this entry snapshot.
			const savedOutlook = savePlanMerged(plan.id, (p) => {
				p.outlook = [...params.titles];
			});
			plan.outlook = [...params.titles]; // keep the entry snapshot in sync (widget + nextStepNudge below)
			if (!savedOutlook) setOutlook(plan, params.titles); // legacy: disk plan missing/corrupt → snapshot save (old behavior)
			setPlanWidget(ctx, savedOutlook ?? plan, null);
			// Tier 1 re-review (plan doc §2.6): re-open the gate when the conductor
			// asks (reReview, explicit mode) or on every outlook change (always mode);
			// never mode ignores the parameter. The plan of record must be updated first.
			let reReviewNote = "";
			let cfg: DelegationConfig | undefined;
			try {
				cfg = loadConfig(plan.repo);
			} catch {
				/* a config error must never break set_outlook (C4) */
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
						text: `Outlook replaced with ${params.titles.length} item(s):\n${params.titles.length ? outlookEchoLines(params.titles) : "(none)"}\n${nextStepNudge(plan)}${reReviewNote}`,
					},
				],
				details: { outlook: params.titles },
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
			openForReview: Type.Optional(
				Type.Boolean({
					description: "After completing, open final-report.md for an ADVISORY human review (no gate — the plan is already terminal); annotations come back to you as a follow-up message.",
				}),
			),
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
				if (!params.reason?.trim())
					throw new Error("complete_plan(superseded: true) requires reason — why the pathway failed and what the successor should carry over.");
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
			const notDone = plan.tasks.filter((t) => t.status !== "done").length;
			// advisory final-report review (§2.7): no gate — the plan is already terminal
			let reviewNote = "";
			if (params.openForReview === true) {
				if (!piApi) {
					reviewNote = "\nopenForReview requested but the extension API is unavailable — no review opened.";
				} else {
					let reportContent: string | null = null;
					try {
						reportContent = fs.readFileSync(finalReport, "utf8");
					} catch {
						reportContent = null;
					}
					const start = reportContent && piApi ? await triggerPlanReview(plannotatorEmit()!, reportContent, finalReport) : null;
					if (start) {
						savePlanMerged(plan.id, (p) => {
							p.finalReportReview = { reviewId: start.reviewId, status: "pending" };
						});
						reviewNote = `\nFinal report opened for ADVISORY review — your annotations come back as a follow-up message; revise ${finalReport} and re-open (/planreview final resubmit) if the user should see the changes.`;
					} else {
						reviewNote = "\nPlannotator not available in this session — final-report review not opened (the report is on disk; open it in Plannotator later).";
					}
				}
			}
			return {
				content: [
					{
						type: "text",
						text:
							`Plan ${plan.id} complete.\nfinal report: ${finalReport}` +
							(notDone > 0
								? `\n⚠ ${notDone} task(s) ended in a non-done state — make sure the user knows what that means for the goal.`
								: "") +
							reviewNote +
							`\nNow tell the user: what was accomplished, what you verified and how, and anything still open.`,
					},
				],
				details: { planId: plan.id, finalReport, tasks: plan.tasks.length, notDone },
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
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const plan = getActivePlan();
			const lines: string[] = [];
			if (plan) {
				const done = plan.tasks.filter((t) => t.status === "done").length;
				const notDone = plan.tasks.filter((t) => t.status !== "done" && t.status !== "running").length;
				lines.push(`Active plan: ${plan.id}`);
				lines.push(`goal: ${plan.goal}`);
				lines.push(`repo: ${plan.repo}`);
				const git = recordGitState(plan.repo);
				if (git.isGit) lines.push(`git: HEAD ${git.preSha ?? "?"} · dirty: ${git.dirty ? "yes" : "no"}`);
				lines.push(`tasks: ${plan.tasks.length} total (${done} done, ${notDone} not done, ${plan.tasks.filter((t) => t.status === "running").length} running)`);
				for (const t of plan.tasks) {
					lines.push(`  ${t.id} [${t.status}] ${t.title}${t.peakContextTokens ? ` · ctx ${formatTokensK(t.peakContextTokens)}` : ""}${t.overBudget ? " · ⚠ over-budget" : ""}${t.overTurns ? " · ⚠ over-turns" : ""}${t.profile ? ` · ${t.profile}` : ""}`);
					if (t.digest) {
						const firstBullet = t.digest.split("\n").map((l) => l.trim()).find((l) => l.startsWith("-"));
						if (firstBullet) lines.push(`      ${firstBullet}`);
					}
				}
				lines.push(`outlook (${plan.outlook.length}): ${plan.outlook.map(renderOutlookItem).join(" · ") || "none"}`);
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

	// dispatch_scout (plan doc §2.10): one-off research worker in a SCRATCH plan —
	// no plan required, distinct from dispatch_task (which is plan-bound and
	// review-gated). The scratch plan is marked complete right after the run, so
	// it is terminal and invisible to the recovery scan; the report stays on disk.
	pi.registerTool({
		name: "dispatch_scout",
		label: "Dispatch Scout",
		description:
			"One-off scout worker: runs a single self-contained research mission in a SCRATCH plan (never the active plan) and returns status + digest + report path. No plan required; works with an active plan. Advisory result — distinct from dispatch_task, which dispatches into the active plan.",
		promptSnippet: "Run a one-off scout worker (no plan needed)",
		promptGuidelines: ["Use dispatch_scout for quick, self-contained research that should not touch the active plan (e.g. 'how does repo X do Y')."],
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
			try {
				const { task: doneTask } = await executeTask({
					plan,
					task,
					model: resolved.model,
					thinking: resolved.thinking,
					profile: resolved.profile,
					selectedProfile: resolved.selectedProfile,
					signal,
					overrides: {
						contextBudgetTokens: params.contextBudgetTokens,
						maxTurns: params.maxTurns,
					},
				});
				// terminal the scratch plan (its final report records the scout outcome) —
				// it must never surface in the recovery scan (listRecoverablePlans)
				const firstBullet = doneTask.digest?.split("\n").map((l) => l.trim()).find((l) => l.startsWith("-"));
				completePlan(plan, `Scout [${doneTask.status}] ${doneTask.title} — ${firstBullet ?? "(no digest)"}`);
				return {
					content: [
						{
							type: "text",
							text: [
								`scout ${doneTask.id} [${doneTask.status}${doneTask.failureReason ? `: ${doneTask.failureReason}` : ""}] ${doneTask.title}`,
								doneTask.digest ? `digest:\n${doneTask.digest.trim()}` : "digest: (none)",
								`report: ${doneTask.reportPath}`,
								`turns ${doneTask.turns ?? 0} · ctx peak ${doneTask.peakContextTokens ?? 0}`,
							].join("\n"),
						},
					],
					details: { status: doneTask.status, reportPath: doneTask.reportPath, scratchPlan: plan.id },
				};
			} finally {
				runningPlans.delete(plan.id);
			}
		},
	});
}

// ---------------------------------------------------------------- dev command (/delegation-test)

async function runDelegationTest(args: string, ctx: ExtensionCommandContext): Promise<void> {
	const argStr = args.trim();
	if (!argStr) {
		emit(ctx, "Usage: /delegation-test <mission> | /delegation-test --resume <planId>[:tN]");
		return;
	}

	const onLine = makeLineSink(ctx);

	const resumeMatch = argStr.match(/^--resume\s+(\S+)(?::(t\d+))?$/);
	if (resumeMatch) {
		const [, planArg, taskArg] = resumeMatch;
		const plan = loadPlan(planArg);
		if (!plan) {
			emit(ctx, `No such plan: ${planArg}`);
			return;
		}
		const task = taskArg
			? plan.tasks.find((t) => t.id === taskArg)
			: [...plan.tasks].reverse().find((t) => IS_RESUMABLE_TASK(t));
		if (!task) {
			emit(
				ctx,
				`Plan ${plan.id} has no resumable task${taskArg ? ` ${taskArg}` : ""} (resumable: failed/interrupted/cancelled, or done (over budget); statuses: ${plan.tasks
					.map((t) => `${t.id}:${t.status}`)
					.join(", ") || "empty"})`,
			);
			return;
		}
		// path trust boundary (AUDIT C10/D2): the recorded sessionPath is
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
		if (r && r.droppedBytes > 0)
			console.warn(`[delegation] sanitized worker session for ${task.id}: dropped ${r.droppedBytes} corrupt byte(s)`);
		runningPlans.add(plan.id);
		emit(ctx, `▶ ${plan.id} ${task.id}: resuming worker (session ${task.sessionPath})…`);
		try {
			const { task: doneTask } = await executeTask({ plan, task, model: resolved.model, thinking: resolved.thinking, profile: resolved.profile, selectedProfile: resolved.selectedProfile, onLine, missionPromptOverride: prompt });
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
		const { task: doneTask } = await executeTask({ plan, task, model: resolved.model, thinking: resolved.thinking, profile: resolved.profile, selectedProfile: resolved.selectedProfile, onLine });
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
	if (doneTask.digestDerived) lines.push("   ⚠ digest derived (worker omitted `### Digest`)");
	lines.push(`   report: ${doneTask.reportPath}`);
	lines.push(`   session: ${doneTask.sessionPath}`);
	lines.push(`   plan: ${plan.id}`);
	emit(ctx, lines.join("\n"));
}
