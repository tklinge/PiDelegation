/**
 * PiDelegation — UI (DESIGN.md §9).
 *
 * Persistent widget (§9.1), notifications (§9.4), tool-row renderers (§9.3);
 * /plan overlay (§9.2 — tasks pane, outlook pane, report pager, live
 * transcript pager), rich dispatch_task live/result rendering (§9.3).
 *
 * All functions are safe no-ops outside TUI/RPC (guarded on `ctx.hasUI`),
 * so print/json modes only pay for console fallbacks.
 */

import * as fs from "node:fs";
import { Text, matchesKey, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import type { ThemeColor } from "@earendil-works/pi-coding-agent";
import type { Plan, Task, Usage, OutlookItem } from "./types.ts";
import { transcriptLines } from "./transcript.ts";
import { verifyTaskFilePath } from "./plan-store.ts";
import { landedSummary } from "./worker.ts";
import { capToBytes } from "./prompts.ts";

// Minimal structural ctx type: satisfied by both event ctx and tool ctx.
export interface DelegationUi {
	setWidget(id: string, content: string[] | undefined, opts?: { placement?: string }): void;
	notify(text: string, level?: "info" | "warning" | "error"): void;
}
export interface UiCtx {
	hasUI: boolean;
	ui?: DelegationUi;
}

export interface RunningInfo {
	taskId: string;
	startedAt: string; // ISO
	peakContextTokens: number;
	turns?: number;
	profile?: string; // resolved profile name (surfaced in the widget line)
	/** Effective context budget (tokens) for this task — denominator for the live fill (back-compat: optional). */
	budgetTokens?: number;
	/** Effective turn cap for this task — denominator for the live turn bar (back-compat: optional). */
	turnsBudget?: number;
}

// ---------------------------------------------------------------- helpers

export function planSlug(plan: Plan): string {
	// plan id = <YYYYMMDD-HHMMSS>-<slug> (possibly -N collision suffix)
	return plan.id.replace(/^\d{8}-\d{6}-/, "");
}

export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms)) return "unknown";
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m${s % 60}s`;
	return `${Math.floor(m / 60)}h${m % 60}m`;
}

export function formatTokensK(n: number): string {
	if (!n || n <= 0) return "0";
	return n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

/** True when `budget` is a usable denominator (finite, positive). */
function validBudget(b?: number): b is number {
	return typeof b === "number" && Number.isFinite(b) && b > 0;
}

/** 8-char context fill bar: `▓`/`░`, filled cells = round(usage/budget * 8) clamped to [0,8].
 * The clamp covers finite ratios only: `ctxBar(0, 0)` returns "" (0/0 → NaN, and `"▓".repeat(NaN)`
 * is 0 cells), while a non-zero usage over a 0 budget fills the bar (Infinity clamps to 8).
 * Callers never feed it a bad denominator: `ctxFill`/`ctxPct` guard on `validBudget` and print a
 * bare count instead. */
export function ctxBar(usage: number, budget: number): string {
	const cells = Math.max(0, Math.min(8, Math.round((usage / budget) * 8)));
	return "▓".repeat(cells) + "░".repeat(8 - cells);
}

/** `98k/131k ▓▓▓▓▓▓░░ 75%` (live row / live-view header); bare `41k` when the budget is unknown. */
export function ctxFill(usage: number, budget?: number): string {
	const u = formatTokensK(usage);
	if (!validBudget(budget)) return u;
	return `${u}/${formatTokensK(budget)} ${ctxBar(usage, budget)} ${Math.round((usage / budget) * 100)}%`;
}

/** `41k/131k (31%)` (widget line / overlay task-list rows); bare `41k` when the budget is unknown. */
export function ctxPct(usage: number, budget?: number): string {
	const u = formatTokensK(usage);
	if (!validBudget(budget)) return u;
	return `${u}/${formatTokensK(budget)} (${Math.round((usage / budget) * 100)}%)`;
}

/** At/over the 75%-of-budget warning tier (single-budget system). */
export function ctxWarningTier(usage: number, budget?: number): boolean {
	return validBudget(budget) && usage / budget >= 0.75;
}

/** 8-cell turns fill bar: `▓`/`░`, filled cells = round(used/budget * 8) clamped to [0,8].
 * Same degenerate case as `ctxBar`: `turnBar(0, 0)` returns "" (NaN → `repeat` 0 cells); the
 * `turnFill`/`turnPct` callers guard on `validBudget` first. */
export function turnBar(used: number, budget: number): string {
	const cells = Math.max(0, Math.min(8, Math.round((used / budget) * 8)));
	return "▓".repeat(cells) + "░".repeat(8 - cells);
}

/** `45/60 ▓▓▓▓▓▓░░ 75%` (live row / live-view header); bare `45` when the budget is unknown. */
export function turnFill(used: number, budget?: number): string {
	if (!validBudget(budget)) return String(used);
	return `${used}/${budget} ${turnBar(used, budget)} ${Math.round((used / budget) * 100)}%`;
}

/** `45/60 (75%)` (widget line / overlay task-list rows); bare `turns 45` when the budget is unknown. */
export function turnPct(used: number, budget?: number): string {
	if (!validBudget(budget)) return `turns ${used}`;
	return `turns ${used}/${budget} (${Math.round((used / budget) * 100)}%)`;
}

/** At/over the 75%-of-turn-cap warning tier. */
export function turnWarningTier(used: number, budget?: number): boolean {
	return validBudget(budget) && used / budget >= 0.75;
}

export function usageString(u?: Usage): string {
	if (!u) return "tokens -";
	return `tokens ${formatTokensK(u.input)}↑ ${formatTokensK(u.output)}↓ R${formatTokensK(u.cacheRead)} W${formatTokensK(u.cacheWrite)}`;
}

/** Status icon per DESIGN.md §9.2. */
export function taskStatusIcon(status: Task["status"]): string {
	switch (status) {
		case "done":
			return "✓";
		case "failed":
			return "✗";
		case "running":
			return "⏳";
		case "cancelled":
			return "↷";
		case "interrupted":
			return "⌀";
	}
}

/** Elapsed duration for a task (running tasks count up to now). */
export function taskDurationLabel(t: Task, now = Date.now()): string | null {
	if (!t.startedAt) return null;
	const end = t.endedAt ? new Date(t.endedAt).getTime() : t.status === "running" ? now : NaN;
	if (!Number.isFinite(end)) return null;
	const ms = end - new Date(t.startedAt).getTime();
	if (!Number.isFinite(ms) || ms < 0) return null;
	return formatDuration(ms);
}

// ---------------------------------------------------------------- widget (§9.1)

/**
 * `⏳ api-refactor · 3 done · 12 planned · t4 running 2m13s · ctx 41k · balanced`
 * Idle with plan: `… · 3 done · 12 planned · idle`.
 */
export function widgetLines(plan: Plan, running: RunningInfo | null): string[] {
	const done = plan.tasks.filter((t) => t.status === "done").length;
	const planned = plan.outlook.length;
	const base = `${planSlug(plan)} · ${done} done · ${planned} planned`;
	const superseded = plan.status === "superseded" ? " · ↪ superseded" : "";
	const review = plan.review?.status === "pending" ? " · ⏸ review pending" : plan.review ? " · review ✓" : "";
	if (running) {
		const elapsed = formatDuration(Date.now() - new Date(running.startedAt).getTime());
		const ctx = running.peakContextTokens > 0 ? ` · ctx ${ctxPct(running.peakContextTokens, running.budgetTokens)}` : "";
		const turns = running.turns != null ? ` · ${turnPct(running.turns, running.turnsBudget)}` : "";
		const profile = running.profile ? ` · ${running.profile}` : "";
		return [`⏳ ${base}${superseded}${review} · ${running.taskId} running ${elapsed}${ctx}${turns}${profile}`];
	}
	return [`⏳ ${base}${superseded}${review} · idle`];
}

export function setPlanWidget(ctx: UiCtx, plan: Plan, running: RunningInfo | null): void {
	if (!ctx.hasUI || !ctx.ui) return;
	try {
		ctx.ui.setWidget("delegation", widgetLines(plan, running));
	} catch {
		/* UI must never break a run */
	}
}

/**
 * Scout widget line (PROPOSAL §9): `⏳ scout api-scan — running 12s · ctx 4k/131k`. A scout has
 * no plan of its own to show, so the line names itself instead of a plan. The point is
 * visibility *while it runs*: before this a wandering scout had no widget line and no budget in
 * the UI while burning the same inference server an approved plan was queued behind.
 */
export function scoutWidgetLines(slug: string, running: RunningInfo): string[] {
	const elapsed = formatDuration(Date.now() - new Date(running.startedAt).getTime());
	const ctx = running.peakContextTokens > 0 ? ` · ctx ${ctxPct(running.peakContextTokens, running.budgetTokens)}` : "";
	const turns = running.turns != null ? ` · ${turnPct(running.turns, running.turnsBudget)}` : "";
	return [`⏳ scout ${slug} — running ${elapsed}${ctx}${turns}`];
}

export function setScoutWidget(ctx: UiCtx, slug: string, running: RunningInfo): void {
	if (!ctx.hasUI || !ctx.ui) return;
	try {
		ctx.ui.setWidget("delegation", scoutWidgetLines(slug, running));
	} catch {
		/* UI must never break a run */
	}
}

export function clearPlanWidget(ctx: UiCtx): void {
	if (!ctx.hasUI || !ctx.ui) return;
	try {
		ctx.ui.setWidget("delegation", undefined);
	} catch {
		/* ignore */
	}
}

// ---------------------------------------------------------------- notifications (§9.4)

export function notifyUser(ctx: UiCtx, text: string, level: "info" | "warning" | "error" = "info"): void {
	if (ctx.hasUI && ctx.ui) {
		try {
			ctx.ui.notify(text, level);
		} catch {
			console.log(text);
		}
	} else {
		console.log(text);
	}
}

// ---------------------------------------------------------------- outlook rendering + staleness (§9.2)

const normalizeTitle = (s: string): string => s.toLowerCase().replace(/\s+/g, " ").trim();

/**
 * the ONE compact renderer for outlook items (used by the overlay's outlook pane and its `p`
 * Epic view, planSummaryText, plan_status and start_plan/set_outlook
 * results — `staleOutlookMarkers` matches on the raw title and does NOT render through here).
 * Bare strings render exactly as before (no brackets); objects render
 * `[profile] title` — brackets only when a profile is set.
 */
export function renderOutlookItem(item: string | OutlookItem): string {
	if (typeof item === "string") return item;
	return item.profile ? `[${item.profile}] ${item.title}` : item.title;
}

/**
 * Advisory-outlook staleness heuristic (DESIGN.md §9.2, "keep it simple"):
 * for each outlook item's title (objects match on `title`; strings on the raw
 * value), find the first already-run task (any terminal
 * status) whose title is equal or a substring match in either direction.
 * Returns a map from outlook index → task id (stale-marked).
 */
export function staleOutlookMarkers(plan: Plan): Map<number, string> {
	const markers = new Map<number, string>();
	const ran = plan.tasks.filter((t) => t.status !== "running");
	for (const [i, item] of plan.outlook.entries()) {
		const o = normalizeTitle(typeof item === "string" ? item : item.title);
		if (o.length < 4) continue; // too short to match reliably
		for (const t of ran) {
			const tt = normalizeTitle(t.title);
			if (tt.length < 4) continue;
			if (o === tt || tt.includes(o) || o.includes(tt)) {
				markers.set(i, t.id);
				break;
			}
		}
	}
	return markers;
}

// ---------------------------------------------------------------- plan text summary (non-TUI /plan)

/** Plain-text plan summary (non-TUI `/plan` output, DESIGN.md §9.2). `liveRunning` supplies the live budget for the running row (optional). */
export function planSummaryText(plan: Plan, liveRunning?: RunningInfo | null): string {
	const done = plan.tasks.filter((t) => t.status === "done").length;
	const notDone = plan.tasks.filter((t) => t.status !== "done" && t.status !== "running").length;
	const running = plan.tasks.filter((t) => t.status === "running");
	const lines: string[] = [];
	lines.push(
		`Plan ${plan.id} — ${plan.status}` +
			(plan.status === "superseded" && plan.supersededReason ? ` (↪ superseded — ${plan.supersededReason}${plan.supersededBy ? ` · successor: ${plan.supersededBy}` : ""})` : ""),
	);
	lines.push(`goal: ${plan.goal}`);
	lines.push(`repo: ${plan.repo}`);
	const run = running[0];
	const runDesc = run
		? `${run.id} running${run.peakContextTokens ? ` · ctx ${ctxPct(run.peakContextTokens, liveRunning?.budgetTokens)}` : ""}${run.turns != null ? ` · ${turnPct(run.turns, liveRunning?.turnsBudget)}` : ""}`
		: "idle";
	lines.push(`tasks: ${plan.tasks.length} total (${done} done, ${notDone} not done) · ${runDesc}`);
	// verify convention (DESIGN.md §7.4): show both directions so a scroller can see at a glance
	// which work has been independently checked
	const verifiedBy = new Map<string, string[]>();
	for (const t of plan.tasks) {
		if (!t.verifies) continue;
		const arr = verifiedBy.get(t.verifies) ?? [];
		arr.push(t.id);
		verifiedBy.set(t.verifies, arr);
	}
	for (const t of plan.tasks) {
		const extra = [
			t.peakContextTokens ? `ctx ${formatTokensK(t.peakContextTokens)}` : null,
			t.overBudget ? "⚠ over-budget" : null, // graceful-finish: done above the hard ceiling
			t.verifies ? `verifies ${t.verifies}` : null,
			verifiedBy.get(t.id)?.length ? `verified by ${verifiedBy.get(t.id)?.join(", ")}` : null,
			// resume back-link: the closed-by-resume rows must not read as open failures
			t.resumedBy ? `→ resumed by ${t.resumedBy}` : null,
			taskDurationLabel(t),
			t.reportPath ? `report: ${t.reportPath}` : null,
		]
			.filter(Boolean)
			.join(" · ");
		lines.push(`  ${taskStatusIcon(t.status)} ${t.id} [${t.status}${t.failureReason ? `: ${t.failureReason}` : ""}] ${t.title}${extra ? `  (${extra})` : ""}`);
	}
	lines.push(`outlook (${plan.outlook.length}): ${plan.outlook.map(renderOutlookItem).join(" · ") || "none"}`);
	return lines.join("\n");
}

// ---------------------------------------------------------------- tool rows (§9.3)

/**
 * Structural subset of pi's `Theme` (pi exports it as a class with private
 * state, so we describe only what the tool rows use — pi's own `Theme` is
 * assignable to this). `fg`'s color parameter is pi's `ThemeColor` token union:
 * declaring it as plain `string` would make pi's Theme NON-assignable here
 * (parameter contravariance) — the render callbacks are the check.
 */
type Theme = { fg?: (color: ThemeColor, text: string) => string; bold?: (t: string) => string };
const paint = (theme: Theme, color: ThemeColor, text: string): string => (theme.fg ? theme.fg(color, text) : text);

export function dispatchRenderCall(args: unknown, theme: Theme) {
	const a = (args ?? {}) as Record<string, unknown>;
	let text = paint(theme, "toolTitle", theme.bold ? theme.bold("dispatch_task") : "dispatch_task");
	if (typeof a.title === "string") text += ` ${paint(theme, "muted", a.title.slice(0, 60))}`;
	if (typeof a.profile === "string") text += ` ${paint(theme, "muted", a.profile)}`;
	const mission = String(a.mission ?? "")
		.replace(/\s+/g, " ")
		.trim();
	if (mission) {
		text += "\n" + paint(theme, "dim", `  ${mission.slice(0, 80)}${mission.length > 80 ? "…" : ""}`);
	}
	const extras: string[] = [];
	if (Array.isArray(a.attachReports) && a.attachReports.length > 0) {
		extras.push(paint(theme, "warning", `attach [${(a.attachReports as string[]).join(", ")}]`));
	}
	if (typeof a.resumeTaskId === "string") extras.push(paint(theme, "warning", `(resume ${a.resumeTaskId})`));
	if (extras.length > 0) text += " " + extras.join(" ");
	return new Text(text, 0, 0);
}

/** Live telemetry embedded in the streaming (isPartial) tool result. */
export interface DispatchLiveDetails {
	taskId?: string;
	title?: string;
	/** Last tool-activity line (→ …). */
	toolLine?: string;
	/** Last text/thinking tail or guard line. */
	tail?: string;
	peakContextTokens?: number;
	/** Effective context budget (tokens) — denominator for the live fill bar. */
	budgetTokens?: number;
	/** Effective turn cap — denominator for the live turn bar. */
	turnsBudget?: number;
	turns?: number;
}

export interface DispatchResultDetails {
	status: string;
	failureReason?: string | null;
	taskId: string;
	title: string;
	digest?: string;
	digestDerived?: boolean;
	changedFiles?: string[];
	/** Paths already dirty at task start — qualifies the file count. */
	preDirtyCount?: number;
	/** The delta could not be fully content-compared. */
	changedFilesUnverified?: boolean;
	turns?: number;
	peakContextTokens?: number;
	usage?: Usage;
	reportPath?: string;
	durationMs?: number;
	/** resolved profile name ("custom" for deviated dispatches). */
	profile?: string;
	/** resolved thinking level (null/absent → no --thinking flag). */
	thinking?: string | null;
	/** "Open Issues / Needs Decision" lines from the task report. */
	openIssues?: string[];
	/** graceful-finish: done at/over the hard context ceiling with a valid report. */
	overBudget?: boolean;
	/** graceful-finish: done at/over the turn cap with a valid handoff report. */
	overTurns?: boolean;
	/** Cap stop with no report at all — the digest is the interruption record. */
	reportMissing?: boolean;
}

export function dispatchRenderResult(result: unknown, options: { expanded?: boolean; isPartial?: boolean }, theme: Theme) {
	if (options.isPartial) {
		// §9.3 live row: last tool line + text/thinking tail + ctx NNk/budget · turn n
		const live = (result as { details?: { live?: DispatchLiveDetails } })?.details?.live;
		if (live && (live.taskId || live.toolLine || live.tail)) {
			const lines: string[] = [];
			if (live.taskId) {
				lines.push(paint(theme, "warning", `⏳ ${live.taskId} ${live.title ?? ""} — worker running`));
			}
			if (live.toolLine) lines.push(paint(theme, "muted", `  ${live.toolLine}`));
			if (live.tail) lines.push(paint(theme, "dim", `  ${live.tail.slice(-140)}`));
			// Single-budget system: denominator is the effective budget; warning-colored at/over the 75% tier
			const peak = live.peakContextTokens ?? 0;
			const turnsUsed = live.turns ?? 0;
			const ctxWarn = ctxWarningTier(peak, live.budgetTokens);
			const turnWarn = turnWarningTier(turnsUsed, live.turnsBudget);
			const color = ctxWarn || turnWarn ? "warning" : "dim";
			lines.push(paint(theme, color, `  ctx ${ctxFill(peak, live.budgetTokens)} · turn ${turnFill(turnsUsed, live.turnsBudget)}`));
			return new Text(lines.join("\n"), 0, 0);
		}
		// fallback: plain tail from the content text
		const r = (result ?? {}) as { content?: { type?: string; text?: string }[] };
		const tail = Array.isArray(r.content) ? (r.content.find((c) => c?.type === "text")?.text ?? "").trim() : "";
		return new Text(paint(theme, "muted", `worker running${tail ? ` — ${tail.slice(-120)}` : "…"}`), 0, 0);
	}
	const d = (result as { details?: DispatchResultDetails })?.details;
	if (!d) {
		const text = ((result as { content?: { type?: string; text?: string }[] })?.content ?? []).find((c) => c?.type === "text")?.text ?? "";
		return new Text(text.slice(0, 2000), 0, 0);
	}
	// §9.3 result row: status icon, digest, changed-file count,
	// turns ↑ ↓ R W · ctx peak · duration, report path; expanded → full digest + open issues.
	const icon = d.status === "done" ? "✓" : d.status === "cancelled" ? "↷" : "✗";
	const color = d.status === "done" ? "success" : d.status === "cancelled" ? "warning" : "error";
	let text = paint(theme, color, `${icon} ${d.taskId} ${d.title} [${d.status}${d.failureReason ? `: ${d.failureReason}` : ""}]`);
	const digestLines = (d.digest ?? "").split("\n").filter((l) => l.trim());
	for (const line of options.expanded ? digestLines : digestLines.slice(0, 3)) {
		text += "\n" + paint(theme, "muted", `  ${line}`);
	}
	if (options.expanded && d.digestDerived) {
		text += "\n" + paint(theme, "warning", "  ⚠ digest derived (worker omitted `### Digest`)");
	}
	if (options.expanded && d.overBudget) {
		text += "\n" + paint(theme, "warning", `  ⚠ over budget: peak ${formatTokensK(d.peakContextTokens ?? 0)} > ceiling — accept the report or resume`);
	}
	if (options.expanded && d.overTurns) {
		text += "\n" + paint(theme, "warning", `  ⚠ over turns: reached the turn cap with a valid handoff report — accept it or resume`);
	}
	if (d.reportMissing) {
		text += "\n" + paint(theme, "error", `  ⚠ NO REPORT: cut off at the cap without a report — the digest is the interruption record, verify with git`);
	}
	// resolved model info appended when a profile was in play
	const modelInfo = d.profile ? ` · ${d.profile} · ${d.thinking ? `thinking ${d.thinking}` : "no-thinking"}` : "";
	const stats =
		`turns ${d.turns ?? "?"}` +
		(d.usage ? ` ${formatTokensK(d.usage.input)}↑ ${formatTokensK(d.usage.output)}↓ R${formatTokensK(d.usage.cacheRead)} W${formatTokensK(d.usage.cacheWrite)}` : "") +
		` · ctx peak ${formatTokensK(d.peakContextTokens ?? 0)} · ${d.changedFiles?.length ?? 0} file(s)` +
		// an empty list is only "no work" when the baseline was clean
		(d.preDirtyCount ? ` (baseline already dirty: ${d.preDirtyCount})` : "") +
		(d.changedFilesUnverified ? " ⚠unverified" : "") +
		(d.overBudget ? " · ⚠over" : "") +
		(d.overTurns ? " · ⚠over-turns" : "") +
		modelInfo +
		(d.durationMs != null ? ` · ${formatDuration(d.durationMs)}` : "");
	text += "\n" + paint(theme, "dim", `  ${stats}`);
	if (options.expanded && d.openIssues && d.openIssues.length > 0) {
		text += "\n" + paint(theme, "warning", "  open issues / needs decision:");
		for (const issue of d.openIssues) text += "\n" + paint(theme, "warning", `    - ${issue.replace(/^[-*][ \t]*/, "")}`);
	}
	if (d.reportPath) text += "\n" + paint(theme, "dim", `  report: ${d.reportPath}`);
	return new Text(text, 0, 0);
}

// ---------------------------------------------------------------- /plan overlay (§9.2)

/** Snapshot the overlay re-reads on every refresh (truth stays on disk). */
export interface PlanSnapshot {
	/** This session's active plan, or null. */
	plan: Plan | null;
	/** Other non-terminal plans on disk (recovery affordance). */
	recoverable: Plan[];
	/** Task currently running in this session (for the widget/live view). */
	running: RunningInfo | null;
	/** Recent worker tail lines (newest last) — fallback body for the live view. */
	liveLines: string[];
	/** Path of the running task's session.jsonl (live view re-reads it, size-cached). */
	livePath?: string | null;
	/** The single in-flight assistant text/thinking tail line (absent/empty when not mid-stream). */
	livePartial?: string | null;
}

/** Structural TUI handle (pi-tui TUI satisfies this). */
export interface PlanOverlayTui {
	requestRender(): void;
	terminal: { columns: number; rows: number };
}

/** Structural theme (pi-tui interactive Theme satisfies this). */
export interface PlanOverlayTheme {
	fg(color: string, text: string): string;
	bold(text: string): string;
}

type OverlayView = "main" | "report" | "live" | "mission" | "plan" | "goal";

/**
 * The `/plan` overlay (DESIGN.md §9.2): read-only custom TUI.
 *
 * Views:
 *   main   — plan header, tasks pane (selectable), outlook pane (stale-marked)
 *   report — read-only pager over the selected task's report.md (`r`);
 *            word-wrapped at the terminal width, never clipped
 *   live   — less-like pager over the running task's full session transcript
 *            (`l`): word-wrapped, head-anchored scrolling with stick-to-tail —
 *            pinned to the tail while new output streams; ↑/k releases the tail
 *            and holds position; ↓/j back to the tail or `end` re-sticks
 *   plan   — read-only pager over the plan "Epic" text: full goal, repo, every
 *            planned outlook item (title/profile/detail/mission) + task log (`p`)
 *   goal   — read-only pager over the full (wrapped, never truncated) goal (`g`)
 *
 * Keys (main): ↑/↓ or j/k select · r report · m mission · l live · p plan ·
 *              g goal · a approve (double-press; only while a review is pending) ·
 *              esc/q/ctrl-c close. There is no `f` key: the framed feedback input it
 *              once documented was removed, and `a` (review approval) took its place.
 * Keys (report/plan/goal/mission pagers): ↑/↓ scroll · pgup/pgdn page ·
 *              home/end (also ctrl-a/ctrl-e) · esc/ctrl-c back (esc/ctrl-c in
 *              main closes). ctrl-c in a sub-view returns to main.
 * Keys (live): same pager keys; stick-to-tail as described above; `t` toggles
 *              raw thinking (`◆ ` lines, shown by default) vs collapsed
 *              `◆ thinking (N lines)` markers; `n` composes a note to the
 *              running worker (mid-task steering — enter sends, esc discards).
 *
 * The overlay never blocks the agent loop: it refreshes on a 500ms interval
 * by re-reading plan state through getSnapshot() and requesting a re-render.
 */
export interface PlanOverlayOptions {
	tui: PlanOverlayTui;
	theme: PlanOverlayTheme;
	done: () => void;
	getSnapshot: () => PlanSnapshot;
	/** manual review-approval sink (a key) — records manual evidence in index.ts. */
	approveReview?: () => void;
	/**
	 * Mid-task steering sink (live-view `n`): send a human note to the running worker and
	 * report whether it was delivered (index.ts wires this to the live transport channel).
	 */
	steerRunning?: (text: string) => { ok: boolean; why?: string };
}

/**
 * Cap on the live-view note composer (§7.5). Long enough that a correction WITH its reason
 * fits (the old 400 forced a cryptic one-liner); short enough that it stays a note rather
 * than an unplanned mission — new requirements belong in the plan doc plus
 * `set_outlook(reReview: true)`, where the human's approval gate still applies.
 */
const NOTE_DRAFT_MAX = 1500;

/**
 * Byte cap for the standing-rules block in the `p` Epic view. The engine's own
 * injection cap is 2048 B (prompts.ts), but the Epic view is a scrolling overview:
 * a full 2 KB block would push OUTLOOK/TASKS past the fold every time. The cut is
 * marked (`… [truncated: N bytes removed]`) and the line names where the full text
 * lives, so the block is an acknowledgement, never a summary pretending to be whole.
 */
const EPIC_NOTES_MAX_BYTES = 600;

export class PlanOverlayComponent {
	private view: OverlayView = "main";
	private selected = 0;
	private reportText = ""; // raw report text; wrapped at render time
	private reportPath = "";
	private reportOffset = 0; // top line of the wrapped body
	// live view: head-anchored top-line offset over the wrapped body +
	// stick-to-tail flag (less-like: pinned to the tail until scrolled back)
	private liveOffset = 0;
	private liveStick = true;
	/** live-view note composer (mid-task steering, §7.5): null when not composing. */
	private noteDraft: string | null = null;
	private liveCache: { path: string; size: number; lines: string[]; wrapped: Map<number, string[]> } | null = null; // size- AND width-cached transcript
	/** Live view: show raw `◆ ` thinking lines (default) instead of collapsed markers. Toggled by `t`; the footer hint renders it lowercase like the other single-key hints (single keys arrive lowercased, so shift-T works too). */
	private showThinking = true;
	// mission view (m) — read-only pager over the selected task's mission text
	private missionText = ""; // raw mission text; wrapped at render time
	private missionOffset = 0;
	private missionTitle = "";
	// plan (Epic) + goal pagers — content is rebuilt from the live
	// snapshot on every render; only the scroll offset is kept
	private planOffset = 0;
	private goalOffset = 0;
	/** review approve (a key): double-press confirm timestamp (0 = not armed). */
	private confirmApproveAt = 0;
	private flashMsg = "";
	private flashUntil = 0;
	private timer: ReturnType<typeof setInterval> | null = null;

	constructor(private opts: PlanOverlayOptions) {
		// closing the overlay via done() must also stop the refresh timer
		// (pi may not call dispose()); idempotent with dispose()
		const done = opts.done;
		this.opts = {
			...opts,
			done: () => {
				this.dispose();
				done();
			},
		};
		this.timer = setInterval(() => {
			try {
				this.opts.tui.requestRender();
			} catch {
				/* tui may be gone */
			}
		}, 500);
		this.timer.unref?.();
	}

	dispose(): void {
		if (this.timer) clearInterval(this.timer);
		this.timer = null;
	}

	invalidate(): void {
		/* render() rebuilds the visible body from the snapshot every time. The state that
		 * does persist across renders is self-invalidating or re-read on entry (the live
		 * transcript cache keys on the session file's size; report/mission text is read when
		 * its view is opened), so there is nothing for a caller to force here. */
	}

	handleInput(data: string): void {
		const key = this.parseKey(data);
		if (!key) return;
		const snap = this.safeSnapshot();
		if (this.view === "main") {
			const n = snap.plan?.tasks.length ?? 0;
			if (key === "escape" || key === "q" || key === "ctrlC") {
				this.opts.done();
				return;
			}
			if (key === "up" || key === "k") {
				if (n > 0) this.selected = (this.selected + n - 1) % n;
				return;
			}
			if (key === "down" || key === "j") {
				if (n > 0) this.selected = (this.selected + 1) % n;
				return;
			}
			if (key === "r") {
				const task = snap.plan?.tasks[this.selected];
				if (!task?.reportPath) {
					this.setFlash("no report for this task yet");
					return;
				}
				// path trust boundary: never read a recorded report
				// path that lies outside its plan dir (corrupt plan.json)
				const rp = snap.plan ? verifyTaskFilePath(snap.plan.id, task.id, task.reportPath, "report") : null;
				if (rp === null) {
					this.setFlash(`report path outside plan dir (corrupt plan.json) — refusing: ${task.reportPath}`);
					return;
				}
				try {
					this.reportText = fs.readFileSync(rp, "utf8");
					this.reportPath = rp;
					this.reportOffset = 0;
					this.view = "report";
				} catch {
					this.setFlash(`cannot read report: ${rp}`);
				}
				return;
			}
			if (key === "l") {
				if (!snap.running) {
					this.setFlash("no task running");
					return;
				}
				this.liveOffset = 0;
				this.liveStick = true;
				this.view = "live";
				return;
			}
			if (key === "m") {
				const task = snap.plan?.tasks[this.selected];
				if (!task) {
					this.setFlash("no task selected");
					return;
				}
				this.missionText = task.mission ?? "(no mission)";
				this.missionOffset = 0;
				this.missionTitle = `${task.id} ${task.title}`;
				this.view = "mission";
				return;
			}
			// `p` → plan "Epic" pager, `g` → full goal pager
			if (key === "p") {
				if (!snap.plan) {
					this.setFlash("no active plan");
					return;
				}
				this.planOffset = 0;
				this.view = "plan";
				return;
			}
			if (key === "g") {
				if (!snap.plan) {
					this.setFlash("no active plan");
					return;
				}
				this.goalOffset = 0;
				this.view = "goal";
				return;
			}
			if (key === "a") {
				const review = snap.plan?.review;
				if (!review) {
					this.setFlash("no review state on this plan");
					return;
				}
				if (review.status !== "pending") {
					this.setFlash("review already approved");
					return;
				}
				if (this.confirmApproveAt > 0 && Date.now() - this.confirmApproveAt < 5000) {
					this.confirmApproveAt = 0;
					const cb = this.opts.approveReview;
					if (cb) {
						cb();
						this.setFlash("review approved (manual) — dispatch unblocked");
					} else {
						this.setFlash("manual approval not available");
					}
					return;
				}
				this.confirmApproveAt = Date.now();
				this.setFlash("press a again to approve (manual evidence)");
				return;
			}
			return;
		}
		if (this.view === "report") {
			if (key === "escape" || key === "q" || key === "ctrlC") {
				this.view = "main";
				return;
			}
			const total = this.wrapText(this.reportText, this.opts.tui.terminal.columns).length;
			this.reportOffset = this.scrollPager(this.reportOffset, total, key);
			return;
		}
		if (this.view === "mission") {
			if (key === "escape" || key === "q" || key === "ctrlC") {
				this.view = "main";
				return;
			}
			const total = this.wrapText(this.missionText, this.opts.tui.terminal.columns).length;
			this.missionOffset = this.scrollPager(this.missionOffset, total, key);
			return;
		}
		if (this.view === "plan") {
			if (key === "escape" || key === "q" || key === "ctrlC") {
				this.view = "main";
				return;
			}
			const total = snap.plan ? this.buildEpicLines(snap.plan, this.opts.tui.terminal.columns).length : 0;
			this.planOffset = this.scrollPager(this.planOffset, total, key);
			return;
		}
		if (this.view === "goal") {
			if (key === "escape" || key === "q" || key === "ctrlC") {
				this.view = "main";
				return;
			}
			const total = snap.plan ? this.wrapText(snap.plan.goal, this.opts.tui.terminal.columns).length : 0;
			this.goalOffset = this.scrollPager(this.goalOffset, total, key);
			return;
		}
		// live: head-anchored pager over the wrapped transcript with stick-to-tail
		if (this.noteDraft !== null) {
			// Composer mode: collect a note and send it to the running worker. Enter sends,
			// Esc aborts, empty sends nothing — a sent note is framed and recorded by the
			// executor, so the overlay only has to report what happened.
			if (key === "escape" || key === "ctrlC") {
				this.noteDraft = null;
				this.setFlash("note discarded");
				return;
			}
			if (key === "enter") {
				const text = this.noteDraft.trim();
				this.noteDraft = null;
				if (!text) {
					this.setFlash("empty note — nothing sent");
					return;
				}
				const res = this.opts.steerRunning?.(text);
				this.setFlash(res?.ok ? "note injected — the worker sees it labelled [operator note]" : `not sent: ${res?.why ?? "no steering channel"}`);
				return;
			}
			if (key === "backspace") {
				this.noteDraft = this.noteDraft.slice(0, -1);
				return;
			}
			if (data.length === 1 && !data.startsWith("\x1b") && data >= " ") {
				// 1500 chars: a correction with a reason in it fits, which at the old 400 it did
				// not — and the human's alternative ("tell the conductor") relabels their words as
				// the conductor's, which is the one thing the labelling exists to prevent.
				// Still a one-liner on purpose: a paragraph of new requirements belongs in the plan
				// doc plus set_outlook(reReview), not in a live worker's stdin.
				if (this.noteDraft.length < NOTE_DRAFT_MAX) this.noteDraft += data;
				return;
			}
			return;
		}
		if (key === "escape" || key === "q" || key === "ctrlC") {
			if (this.noteDraft !== null) this.noteDraft = null; // leaving the view abandons the draft
			this.view = "main";
			return;
		}
		if (key === "n") {
			if (!snap.running || !this.opts.steerRunning) {
				this.setFlash(snap.running ? "steering unavailable in this context" : "no task running");
				return;
			}
			this.noteDraft = "";
			return;
		}
		const total = this.liveWrappedTotal(snap);
		const page = this.pageHeight();
		const bottom = Math.max(0, total - page);
		const top = this.liveStick ? bottom : Math.min(this.liveOffset, Math.max(0, total - 1));
		if (key === "home") {
			this.liveStick = false;
			this.liveOffset = 0;
		} else if (key === "up" || key === "k" || key === "pageUp") {
			this.liveStick = false; // scrolling back releases the tail pin
			this.liveOffset = Math.max(0, top - (key === "pageUp" ? page : 1));
		} else if (key === "down" || key === "j" || key === "pageDown") {
			this.liveOffset = Math.min(bottom, top + (key === "pageDown" ? page : 1));
			if (this.liveOffset >= bottom) this.liveStick = true; // back at the tail → re-stick
		} else if (key === "end") {
			this.liveOffset = bottom;
			this.liveStick = true;
		} else if (key === "t") {
			// Toggle raw thinking: per-line `◆ …` dump ↔ collapsed markers.
			// The body length changes a lot, so re-stick at the tail.
			this.showThinking = !this.showThinking;
			this.liveCache = null; // thinking rendering changed → re-parse
			this.liveStick = true;
			this.liveOffset = 0;
			this.setFlash(this.showThinking ? "thinking shown raw" : "thinking collapsed");
		}
		return;
	}

	/** Parse raw terminal input into a small key vocabulary. */
	private parseKey(data: string): string {
		if (matchesKey(data, "escape")) return "escape";
		// Raw control bytes (no kitty/CSI wrapper): ctrl-a→home, ctrl-e→end,
		// ctrl-c→a dedicated close/back key. Checked before the single-char catch-all.
		if (data === "\x01") return "home";
		if (data === "\x05") return "end";
		if (data === "\x03") return "ctrlC";
		// Enter / Backspace matter for the live-view note composer; matched before the
		// single-char catch-all, which would otherwise swallow both control bytes.
		if (data === "\r" || data === "\n") return "enter";
		if (data === "\x7f" || data === "\b" || data === "\x08") return "backspace";
		if (matchesKey(data, "up")) return "up";
		if (matchesKey(data, "down")) return "down";
		if (matchesKey(data, "pageUp")) return "pageUp";
		if (matchesKey(data, "pageDown")) return "pageDown";
		if (matchesKey(data, "home")) return "home";
		if (matchesKey(data, "end")) return "end";
		if (data.length === 1 && !data.startsWith("\x1b")) return data.toLowerCase();
		return "";
	}

	private pageHeight(): number {
		const rows = this.opts.tui.terminal.rows;
		return Math.max(4, Math.min(40, rows - 8));
	}

	/** shared pager scroll (same key vocabulary as the report/mission pagers). */
	private scrollPager(offset: number, total: number, key: string): number {
		const page = this.pageHeight();
		const maxOffset = Math.max(0, total - 1);
		if (key === "up" || key === "k") return Math.max(0, offset - 1);
		if (key === "down" || key === "j") return Math.min(maxOffset, offset + 1);
		if (key === "pageUp") return Math.max(0, offset - page);
		if (key === "pageDown") return Math.min(maxOffset, offset + page);
		if (key === "home") return 0;
		// `end` lands on a FULL last page (window top = max(0, total - page)), not a
		// one-line page at the very bottom (total - 1).
		if (key === "end") return Math.max(0, total - page);
		return offset;
	}

	/** plain-text word wrap (long tokens are hard-split) — wraps, never clips. */
	private wrapText(text: string, width: number, indent = ""): string[] {
		const lines: string[] = [];
		const max = Math.max(4, width - indent.length);
		for (const raw of text.split("\n")) {
			const t = raw.replace(/\s+/g, " ").trim();
			if (!t) {
				lines.push("");
				continue;
			}
			let cur = "";
			const push = (w: string) => {
				if (!cur) cur = w;
				else if (visibleWidth(cur) + 1 + visibleWidth(w) <= max) cur += ` ${w}`;
				else {
					lines.push(indent + cur);
					cur = w;
				}
			};
			for (const w of t.split(" ")) {
				// hard-split over-long words by VISIBLE width (CJK/emoji aware), never
				// breaking a surrogate pair — replaces the slice-by-code-units loop.
				for (const piece of this.hardSplit(w, max)) push(piece);
			}
			if (cur) lines.push(indent + cur);
		}
		return lines;
	}

	/**
	 * Split one over-long word into visible-width chunks (each ≤ max cells) that
	 * never break a surrogate pair. CJK (1 unit, 2 cells) and emoji (2 units,
	 * 2+ cells) round-trip exactly: concatenating the chunks reproduces the word.
	 */
	private hardSplit(word: string, max: number): string[] {
		const chunks: string[] = [];
		let cur = "";
		let curW = 0;
		for (const ch of word) {
			// iterate by code point (keeps surrogate pairs whole)
			const w = visibleWidth(ch);
			if (cur && curW + w > max) {
				chunks.push(cur);
				cur = ch;
				curW = w;
			} else {
				cur += ch;
				curW += w;
			}
		}
		if (cur) chunks.push(cur);
		return chunks;
	}

	/** first substantive digest line — prefers a `-`/`*` bullet, skips heading lines. */
	private digestFirstBullet(digest: string | undefined): string {
		const lines = (digest ?? "")
			.split("\n")
			.map((l) => l.trim())
			.filter(Boolean);
		const bullet = lines.find((l) => /^[-*][ \t]/.test(l)) ?? lines.find((l) => !l.startsWith("#"));
		return (bullet ?? "").replace(/^[-*][ \t]*/, "").trim();
	}

	private setFlash(msg: string): void {
		this.flashMsg = msg;
		this.flashUntil = Date.now() + 2500;
		try {
			this.opts.tui.requestRender();
		} catch {
			/* ignore */
		}
	}

	private safeSnapshot(): PlanSnapshot {
		try {
			return this.opts.getSnapshot();
		} catch {
			return { plan: null, recoverable: [], running: null, liveLines: [] };
		}
	}

	render(width: number): string[] {
		const snap = this.safeSnapshot();
		let lines: string[];
		if (this.view === "report") lines = this.renderReport(width);
		else if (this.view === "live") lines = this.renderLive(snap, width);
		else if (this.view === "mission") lines = this.renderMission(width);
		else if (this.view === "plan") lines = this.renderPlan(snap, width);
		else if (this.view === "goal") lines = this.renderGoal(snap, width);
		else lines = this.renderMain(snap, width);
		return lines.map((l) => truncateToWidth(l, width));
	}

	// -- main view ----------------------------------------------------------

	private renderMain(snap: PlanSnapshot, width: number): string[] {
		const f = (c: string, t: string) => this.opts.theme.fg(c, t);
		const lines: string[] = [];
		const plan = snap.plan;
		if (!plan) {
			lines.push(f("accent", this.opts.theme.bold("PLAN — none active in this session")));
			lines.push(f("muted", "Start one with start_plan. /plan lists recoverable plans below."));
			lines.push("");
		} else {
			const done = plan.tasks.filter((t) => t.status === "done").length;
			const running = snap.running;
			const state = running
				? `${running.taskId} running ${formatDuration(Date.now() - new Date(running.startedAt).getTime())}${running.peakContextTokens ? ` · ctx ${ctxPct(running.peakContextTokens, running.budgetTokens)}` : ""}${running.turns != null ? ` · ${turnPct(running.turns, running.turnsBudget)}` : ""}`
				: "idle";
			lines.push(
				f(
					plan.status === "superseded" ? "warning" : "accent",
					this.opts.theme.bold(
						plan.status === "superseded"
							? `PLAN ${plan.id} — ↪ superseded${plan.supersededReason ? ` — ${plan.supersededReason}` : ""}${plan.supersededBy ? ` (successor: ${plan.supersededBy})` : ""}`
							: `PLAN ${plan.id} — ${plan.status}`,
					),
				),
			);
			lines.push(`${f("muted", "goal: ")}${plan.goal}`);
			lines.push(`${f("muted", "repo: ")}${plan.repo}`);
			lines.push(f("muted", `tasks: ${plan.tasks.length} total (${done} done) · outlook: ${plan.outlook.length} · ${state}`));
			if (plan.review) {
				if (plan.review.status === "pending") {
					lines.push(f("warning", `review: PENDING — ${plan.review.file} (a approve)`));
				} else {
					const drift = plan.review.reviewedVersion < plan.version ? ` (reviewed@v${plan.review.reviewedVersion}, now v${plan.version})` : "";
					lines.push(f("success", `review: approved${drift} — ${plan.review.file}`));
				}
			}
			lines.push("");
			// tasks pane
			lines.push(f("toolTitle", this.opts.theme.bold("TASKS")));
			if (plan.tasks.length === 0) lines.push(f("dim", "  (none dispatched yet)"));
			// task window follows the selection (last `maxTasks` tasks by default)
			const maxTasks = 15;
			const nTasks = plan.tasks.length;
			this.selected = Math.min(this.selected, Math.max(0, nTasks - 1));
			const start = Math.min(Math.max(0, nTasks - maxTasks), Math.max(0, this.selected - maxTasks + 1));
			if (start > 0) lines.push(f("dim", `  … ${start} earlier task(s) (↑/↓ scrolls)`));
			for (let i = start; i < Math.min(nTasks, start + maxTasks); i++) {
				const t = plan.tasks[i];
				if (t === undefined) break; // unreachable: i < nTasks and plan.tasks is a dense array
				const isSelected = i === this.selected;
				const cursor = isSelected ? ">" : " ";
				const iconColor = t.status === "done" ? "success" : t.status === "running" ? "warning" : t.status === "failed" ? "error" : "muted";
				const icon = f(iconColor, taskStatusIcon(t.status));
				const dur = taskDurationLabel(t);
				const ctx = t.peakContextTokens ? `ctx ${formatTokensK(t.peakContextTokens)}` : "";
				const overBudgetTag = t.overBudget ? "⚠over-budget" : ""; // graceful-finish (telemetry-level meta)
				const profileTag = t.profile ?? ""; // short profile tag in the meta
				const hints: string[] = [];
				if (t.reportPath) hints.push("r:report");
				// what actually landed, git-derived (§10 tier A) — OMITTED when the task has
				// no landed record (a pre-numstat plan or a no-git run): absence is not "landed
				// nothing", which is a different, positive claim.
				if (t.landed) hints.push(landedSummary(t, true));
				if (t.verifies) hints.push(`verifies ${t.verifies}`);
				if (t.resumedBy) hints.push(`→ resumed by ${t.resumedBy}`); // closed-by-resume row (types.ts)
				if (t.steerings?.length) hints.push(`steered ×${t.steerings.length}`); // mid-task notes (§7.5)
				if (t.status === "running") hints.push("l:live");
				if (t.failureReason) hints.push(t.failureReason);
				const hintsStr = hints.join(" ");
				// `id · icon · title · meta` (DESIGN.md §9.2); the title gets the slack.
				// the profile tag is the most important meta field —
				// when the line overflows the width it is RETAINED; fields are
				// dropped in the order hints → duration → ctx, and the profile
				// only drops if the line is impossible.
				const prefix = `${cursor} ${icon} ${t.id}  `;
				const active = new Set([ctx, overBudgetTag, dur ?? "", profileTag, hintsStr].filter(Boolean));
				const metaFields = () => [ctx, overBudgetTag, dur ?? "", profileTag, hintsStr].filter((x) => x !== "" && active.has(x));
				// visible cell width (icons like ⏳/✓ can be 2 cells — pi-tui's truncateToWidth agrees)
				const metaLen = () => {
					const mf = metaFields();
					return mf.length ? mf.reduce((n, x) => n + visibleWidth(x), 0) + 2 * (mf.length - 1) + 2 : 0;
				};
				const prefixLen = visibleWidth(prefix);
				const dropOrder = [hintsStr, overBudgetTag, dur ?? "", ctx, profileTag]; // profile last
				let title = "";
				let plain = prefix;
				for (let pass = 0; pass <= dropOrder.length; pass++) {
					title = this.fitTitle(t.title, width, prefixLen + metaLen());
					const mf = metaFields();
					plain = prefix + title + (mf.length ? "  " + mf.join("  ") : "");
					if (visibleWidth(plain) <= width) break;
					const victim = dropOrder[pass];
					if (victim) active.delete(victim);
				}
				lines.push(isSelected ? f("accent", plain) : f("muted", plain));
				if (title.length < t.title.length) lines.push(f("dim", `      ${t.title}`));
			}
			lines.push("");
			// outlook pane (stale-marked where a task already ran under a similar title)
			const stale = staleOutlookMarkers(plan);
			lines.push(f("toolTitle", this.opts.theme.bold(`OUTLOOK (${plan.outlook.length}) — advisory`)));
			if (plan.outlook.length === 0) lines.push(f("dim", "  (empty)"));
			const maxOutlook = 15;
			for (const [i, o] of plan.outlook.slice(0, maxOutlook).entries()) {
				const staleAs = stale.get(i);
				const line = staleAs ? f("dim", `  ${i + 1}. ${renderOutlookItem(o)}  ‹ran as ${staleAs}›`) : f("muted", `  ${i + 1}. ${renderOutlookItem(o)}`);
				lines.push(line);
			}
			if (plan.outlook.length > maxOutlook) lines.push(f("dim", `  … ${plan.outlook.length - maxOutlook} more`));
		}
		// recoverable plans (recovery affordance)
		if (snap.recoverable.length > 0) {
			lines.push("");
			lines.push(f("toolTitle", this.opts.theme.bold("RECOVERABLE PLANS ON DISK")));
			for (const p of snap.recoverable.slice(0, 5)) {
				const interrupted = p.tasks.filter((t) => t.status === "interrupted").length;
				lines.push(f("muted", `  ${p.id} — ${p.goal} — ${p.tasks.length} task(s)${interrupted ? `, ${interrupted} interrupted` : ""} — ${p.repo}`));
			}
		}
		if (this.flashMsg && Date.now() < this.flashUntil) lines.push(f("warning", `  ⚠ ${this.flashMsg}`));
		lines.push("");
		lines.push(
			f(
				"dim",
				snap.plan?.review?.status === "pending"
					? "  ↑/↓ select · r report · m mission · l live · p plan · g goal · a approve · ctrl-c/esc close"
					: "  ↑/↓ select · r report · m mission · l live · p plan · g goal · ctrl-c/esc close",
			),
		);
		return lines;
	}

	/** Fit a title into the remaining width (visible cells); returns the (possibly truncated) title. */
	private fitTitle(title: string, width: number, used: number): string {
		const room = Math.max(4, width - used);
		const plain = title.replace(/\s+/g, " ");
		if (visibleWidth(plain) <= room) return plain;
		let out = "";
		let vw = 0;
		for (const ch of plain) {
			const cw = visibleWidth(ch);
			if (vw + cw > room - 1) break;
			out += ch;
			vw += cw;
		}
		return out + "…";
	}

	// -- report pager -------------------------------------------------------

	private renderReport(width: number): string[] {
		const f = (c: string, t: string) => this.opts.theme.fg(c, t);
		const lines: string[] = [];
		lines.push(f("accent", this.opts.theme.bold(`REPORT — ${this.reportPath}`)));
		const body = this.wrapText(this.reportText, width);
		const page = this.pageHeight();
		const total = body.length;
		const maxOffset = Math.max(0, total - 1);
		const offset = Math.min(this.reportOffset, maxOffset);
		const end = Math.min(total, offset + page);
		for (const line of body.slice(offset, end)) lines.push(f("muted", line));
		if (this.flashMsg && Date.now() < this.flashUntil) lines.push(f("warning", `  ⚠ ${this.flashMsg}`));
		lines.push(f("dim", `  lines ${offset + 1}–${end} of ${total || 0} · ↑/↓ j/k pgup/pgdn · ctrl-a/ctrl-e top/end · esc/ctrl-c back`));
		return lines;
	}

	// -- mission pager ---------------------------------------------

	private renderMission(width: number): string[] {
		const f = (c: string, t: string) => this.opts.theme.fg(c, t);
		const lines: string[] = [];
		lines.push(f("accent", this.opts.theme.bold(`MISSION — ${this.missionTitle}`)));
		const body = this.wrapText(this.missionText, width);
		const page = this.pageHeight();
		const total = body.length;
		const maxOffset = Math.max(0, total - 1);
		const offset = Math.min(this.missionOffset, maxOffset);
		const end = Math.min(total, offset + page);
		for (const line of body.slice(offset, end)) lines.push(f("muted", line));
		if (this.flashMsg && Date.now() < this.flashUntil) lines.push(f("warning", `  ⚠ ${this.flashMsg}`));
		lines.push(f("dim", `  lines ${offset + 1}–${end} of ${total || 0} · ↑/↓ j/k pgup/pgdn · ctrl-a/ctrl-e top/end · esc/ctrl-c back`));
		return lines;
	}

	// -- plan "Epic" pager -------------------------------------

	/**
	 * the plan-overview "Epic" text, built from the live plan snapshot:
	 * plan id; FULL goal (wrapped, never truncated); repo; created/updated;
	 * STANDING RULES (plan.notes, when set — capped at EPIC_NOTES_MAX_BYTES with the
	 * engine's own visible truncation marker inside the text); OUTLOOK (n) — every
	 * planned item (compact line via renderOutlookItem +
	 * indented `detail`/`mission` continuations for object items);
	 * TASKS (n) — per-task log lines (id, status, title, profile, ctx, landed line
	 * (when recorded), duration,
	 * digest first bullet; ≤3 wrapped lines per task).
	 */
	private buildEpicLines(plan: Plan, width: number): string[] {
		const wrap = (t: string, ind: string) => this.wrapText(t, width, ind);
		const lines: string[] = [];
		lines.push(`id: ${plan.id}`);
		lines.push("goal:");
		lines.push(...wrap(plan.goal, "  "));
		lines.push(`repo: ${plan.repo}`);
		lines.push(`created: ${plan.createdAt}`);
		lines.push(`updated: ${plan.updatedAt}`);
		lines.push("");
		// standing rules (types.ts `notes`): plan-lifetime constraints every later
		// mission carries — an operator who cannot see them is an operator who will
		// contradict them. Capped with a visible marker; absent when unset (not "none").
		if (plan.notes?.trim()) {
			const n = plan.notes.trim();
			const [capped, removed] = capToBytes(n, EPIC_NOTES_MAX_BYTES);
			lines.push(`STANDING RULES (plan-lifetime — carried into every later mission, above its MISSION; ${Buffer.byteLength(n, "utf8")} B on disk, set with set_plan_notes)`);
			if (removed > 0)
				lines.push(
					`     — shown capped at ${EPIC_NOTES_MAX_BYTES} B; the engine's own injection cut is marked inside the text below (full text: plan_status / plan.json \`notes\`)`,
				);
			lines.push(...wrap(capped, "  | "));
			lines.push("");
		}
		lines.push(`OUTLOOK (${plan.outlook.length}):`);
		if (plan.outlook.length === 0) lines.push("  (empty)");
		plan.outlook.forEach((item, i) => {
			const o = typeof item === "string" ? null : item;
			lines.push(`  ${i + 1}. ${renderOutlookItem(item)}`);
			if (o?.detail) lines.push(...wrap(`detail: ${o.detail}`, "     "));
			if (o?.mission) {
				lines.push("     mission:");
				lines.push(...wrap(o.mission, "       "));
			}
		});
		lines.push("");
		lines.push(`TASKS (${plan.tasks.length}):`);
		const verifiedByEpic = new Map<string, string[]>();
		for (const t of plan.tasks) {
			if (!t.verifies) continue;
			const arr = verifiedByEpic.get(t.verifies) ?? [];
			arr.push(t.id);
			verifiedByEpic.set(t.verifies, arr);
		}
		if (plan.tasks.length === 0) lines.push("  (none dispatched yet)");
		for (const t of plan.tasks) {
			const meta = [
				t.profile ? `profile ${t.profile}` : null,
				t.peakContextTokens ? `ctx ${formatTokensK(t.peakContextTokens)}` : null,
				// git-derived landed line (worker.ts landedSummary); omitted when the task
				// has no landed record — absence ≠ "landed nothing"
				t.landed ? landedSummary(t, true) : null,
				t.verifies ? `verifies ${t.verifies}` : null,
				verifiedByEpic.get(t.id)?.length ? `verified by ${verifiedByEpic.get(t.id)?.join(", ")}` : null,
				// whose words changed this task mid-flight (§7.5)
				t.steerings?.length ? `steered ×${t.steerings.length} (${t.steerings.map((n) => `${n.source}@t${n.turnAtSend ?? "?"}`).join(", ")})` : null,
				taskDurationLabel(t),
			]
				.filter(Boolean)
				.join(" · ");
			lines.push(`  ${taskStatusIcon(t.status)} ${t.id} ${t.title}${meta ? ` · ${meta}` : ""}`);
			const firstBullet = this.digestFirstBullet(t.digest);
			if (firstBullet) lines.push(...wrap(`digest: ${firstBullet}`, "     ").slice(0, 2));
		}
		return lines;
	}

	private renderPlan(snap: PlanSnapshot, width: number): string[] {
		const f = (c: string, t: string) => this.opts.theme.fg(c, t);
		const lines: string[] = [];
		const plan = snap.plan;
		if (!plan) {
			lines.push(f("accent", this.opts.theme.bold("PLAN — none active in this session")));
			lines.push(f("dim", "  esc/q back"));
			return lines;
		}
		lines.push(f("accent", this.opts.theme.bold(`PLAN — ${plan.id} (${plan.status})`)));
		const body = this.buildEpicLines(plan, width);
		const page = this.pageHeight();
		const total = body.length;
		const offset = Math.min(this.planOffset, Math.max(0, total - 1));
		const end = Math.min(total, offset + page);
		for (const line of body.slice(offset, end)) lines.push(f("muted", line));
		if (this.flashMsg && Date.now() < this.flashUntil) lines.push(f("warning", `  ⚠ ${this.flashMsg}`));
		lines.push(f("dim", `  lines ${offset + 1}–${end} of ${total || 0} · ↑/↓ j/k pgup/pgdn · ctrl-a/ctrl-e top/end · esc/ctrl-c back`));
		return lines;
	}

	// -- goal pager (`g`) -----------------------------------------------------

	private renderGoal(snap: PlanSnapshot, width: number): string[] {
		const f = (c: string, t: string) => this.opts.theme.fg(c, t);
		const lines: string[] = [];
		const plan = snap.plan;
		if (!plan) {
			lines.push(f("accent", this.opts.theme.bold("GOAL — none active in this session")));
			lines.push(f("dim", "  esc/q back"));
			return lines;
		}
		lines.push(f("accent", this.opts.theme.bold(`goal: ${plan.id}`)));
		const body = this.wrapText(plan.goal, width);
		const page = this.pageHeight();
		const total = body.length;
		const offset = Math.min(this.goalOffset, Math.max(0, total - 1));
		const end = Math.min(total, offset + page);
		for (const line of body.slice(offset, end)) lines.push(f("muted", line));
		lines.push(f("dim", `  ${total} line(s) · ↑/↓ j/k pgup/pgdn · ctrl-a/ctrl-e top/end · esc/ctrl-c back`));
		return lines;
	}

	// -- live view (transcript-backed, less-like, stick-to-tail) -------------

	/**
	 * Wrapped, ready-to-print body of the live view: the transcript (size-cached
	 * parse + per-width wrapped cache) or the liveLines fallback, with the
	 * in-flight partial line appended last. Wrapping the full transcript is the
	 * expensive part and the session file only grows when the worker appends a
	 * message, so the 500ms refreshes normally hit the wrap cache and cost ~0.
	 * The partial changes every stream tick and is never cached.
	 */
	private liveWrapped(snap: PlanSnapshot, width: number): string[] {
		const w = Math.max(4, width);
		let base: string[];
		const lines = snap.livePath ? this.readLiveTranscript(snap.livePath) : [];
		if (lines.length === 0) {
			base = this.wrapText((snap.liveLines ?? []).join("\n"), w);
		} else {
			// readLiveTranscript() above populated liveCache whenever `lines` is
			// non-empty; guard instead of asserting so a cache-less edge case just
			// re-wraps (no caching) rather than throwing inside render.
			const cache = this.liveCache;
			if (!cache) {
				base = this.wrapText(lines.join("\n"), w);
			} else {
				let wrapped = cache.wrapped.get(w);
				if (!wrapped) {
					wrapped = this.wrapText(lines.join("\n"), w);
					cache.wrapped.set(w, wrapped);
				}
				base = wrapped;
			}
		}
		const partial = (snap.livePartial ?? "").trim();
		return partial ? [...base, ...this.wrapText(partial, w)] : base;
	}

	/**
	 * transcriptLines with a size cache: stat the file first and skip re-parsing
	 * when its byte length is unchanged since the last read. Thinking blocks are
	 * collapsed to marker lines only when `showThinking` is off (`t` in the live
	 * view — which also invalidates this cache). Defensive — never throws
	 * (missing/deleted file → previous lines or []).
	 */
	private readLiveTranscript(sessionPath: string): string[] {
		try {
			const size = fs.statSync(sessionPath).size;
			if (this.liveCache && this.liveCache.path === sessionPath && this.liveCache.size === size) {
				return this.liveCache.lines;
			}
			const lines = transcriptLines(sessionPath, { collapseThinking: !this.showThinking });
			this.liveCache = { path: sessionPath, size, lines, wrapped: new Map() };
			return lines;
		} catch {
			return this.liveCache?.lines ?? [];
		}
	}

	/** Wrapped length of the live body at the given width (page math for input). */
	private liveWrappedTotal(snap: PlanSnapshot, width?: number): number {
		return this.liveWrapped(snap, width ?? this.opts.tui.terminal.columns).length;
	}

	private renderLive(snap: PlanSnapshot, width: number): string[] {
		const f = (c: string, t: string) => this.opts.theme.fg(c, t);
		const lines: string[] = [];
		const running = snap.running;
		const headerMain = `LIVE — ${running ? `${running.taskId} running ${formatDuration(Date.now() - new Date(running.startedAt).getTime())}` : "no task running"}`;
		const headerCtx = running?.peakContextTokens ? ` · ctx ${ctxFill(running.peakContextTokens, running.budgetTokens)}` : "";
		const headerTurns = running?.turns != null ? ` · ${turnFill(running.turns, running.turnsBudget)}` : "";
		// The color lookups below need `running`; each segment is only non-empty
		// when `running` is set, but state that explicitly instead of leaning on
		// the string test to carry the invariant (both tiers are pure math).
		const ctxWarn = running ? ctxWarningTier(running.peakContextTokens, running.budgetTokens) : false;
		const turnWarn = running ? turnWarningTier(running.turns ?? 0, running.turnsBudget) : false;
		const headerCtxSeg = headerCtx ? f(ctxWarn ? "warning" : "accent", this.opts.theme.bold(headerCtx)) : "";
		const headerTurnsSeg = headerTurns ? f(turnWarn ? "warning" : "accent", this.opts.theme.bold(headerTurns)) : "";
		lines.push(f("accent", this.opts.theme.bold(headerMain)) + headerCtxSeg + headerTurnsSeg);
		const wrapped = this.liveWrapped(snap, width);
		const page = this.pageHeight();
		const total = wrapped.length;
		const bottom = Math.max(0, total - page);
		const top = this.liveStick ? bottom : Math.min(this.liveOffset, Math.max(0, total - 1));
		if (total === 0) {
			lines.push(f("dim", "  (no worker output yet)"));
		} else {
			const end = Math.min(total, top + page);
			for (const l of wrapped.slice(top, end)) {
				lines.push(f(l.startsWith("→") ? "muted" : l.startsWith("✗") || l.startsWith("⚠") ? "warning" : "dim", l));
			}
		}
		if (this.flashMsg && Date.now() < this.flashUntil) lines.push(f("warning", `  ⚠ ${this.flashMsg}`));
		if (this.noteDraft !== null) {
			// Note composer (mid-task steering, §7.5): replaces the hint line while composing.
			// Framing and the task record are the executor's job; the overlay shows where it goes.
			lines.push(f("accent", `  note → ${running?.taskId ?? "?"}: ${this.noteDraft}▏`));
			lines.push(f("dim", "  enter send · esc discard · the worker sees it labelled [operator note], and the task record keeps it"));
			return lines;
		}
		lines.push(
			this.liveStick
				? f("dim", `  ${total} line(s) · at tail${running ? " · live" : ""} · t thinking ${this.showThinking ? "on" : "off"} · n note · esc/q back`)
				: f("warning", `  line ${Math.min(total, top + 1)} of ${total} · scrolled back — ↓/end to return to tail`),
		);
		return lines;
	}
}
