/**
 * PiDelegation — UI (DESIGN.md §9).
 *
 * M2: persistent widget (§9.1), notifications (§9.4), minimal tool-row
 * renderers for dispatch_task (§9.3). The /plan overlay and the rich live
 * renderer arrive in M3.
 *
 * All functions are safe no-ops outside TUI/RPC (guarded on `ctx.hasUI`),
 * so print/json modes only pay for console fallbacks.
 */

import { Text } from "@earendil-works/pi-tui";
import type { Plan, Usage } from "./types.ts";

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
}

// ---------------------------------------------------------------- helpers

export function planSlug(plan: Plan): string {
	// plan id = <YYYYMMDD-HHMMSS>-<slug> (possibly -N collision suffix)
	return plan.id.replace(/^\d{8}-\d{6}-/, "");
}

export function formatDuration(ms: number): string {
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

export function usageString(u?: Usage): string {
	if (!u) return "tokens -";
	return `tokens ${formatTokensK(u.input)}↑ ${formatTokensK(u.output)}↓ R${formatTokensK(u.cacheRead)} W${formatTokensK(u.cacheWrite)}`;
}

// ---------------------------------------------------------------- widget (§9.1)

/**
 * `⏳ thinkpython-polish · 3 done · 12 planned · t4 running 2m13s · ctx 41k`
 * Idle with plan: `… · 3 done · 12 planned · idle`.
 */
export function widgetLines(plan: Plan, running: RunningInfo | null): string[] {
	const done = plan.tasks.filter((t) => t.status === "done").length;
	const planned = plan.outlook.length;
	const base = `${planSlug(plan)} · ${done} done · ${planned} planned`;
	if (running) {
		const elapsed = formatDuration(Date.now() - new Date(running.startedAt).getTime());
		const ctx = running.peakContextTokens > 0 ? ` · ctx ${formatTokensK(running.peakContextTokens)}` : "";
		return [`⏳ ${base} · ${running.taskId} running ${elapsed}${ctx}`];
	}
	return [`⏳ ${base} · idle`];
}

export function setPlanWidget(ctx: UiCtx, plan: Plan, running: RunningInfo | null): void {
	if (!ctx.hasUI || !ctx.ui) return;
	try {
		ctx.ui.setWidget("delegation", widgetLines(plan, running));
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

// ---------------------------------------------------------------- tool rows (§9.3, M2 minimal)

type Theme = { fg?: (color: string, text: string) => string; bold?: (t: string) => string };
const paint = (theme: Theme, color: string, text: string): string => (theme.fg ? theme.fg(color, text) : text);

export function dispatchRenderCall(args: unknown, theme: Theme) {
	const a = (args ?? {}) as Record<string, unknown>;
	let text = paint(theme, "toolTitle", theme.bold ? theme.bold("dispatch_task") : "dispatch_task");
	if (typeof a.title === "string") text += ` ${paint(theme, "muted", a.title.slice(0, 60))}`;
	const mission = String(a.mission ?? "").replace(/\s+/g, " ").trim();
	if (mission) {
		text += "\n" + paint(theme, "dim", `  ${mission.slice(0, 80)}${mission.length > 80 ? "…" : ""}`);
	}
	if (Array.isArray(a.attachReports) && a.attachReports.length > 0) {
		text += ` ${paint(theme, "warning", `attach [${(a.attachReports as string[]).join(", ")}]`)}`;
	}
	if (typeof a.resumeTaskId === "string") text += ` ${paint(theme, "warning", `(resume ${a.resumeTaskId})`)}`;
	return new Text(text, 0, 0);
}

export interface DispatchResultDetails {
	status: string;
	failureReason?: string | null;
	taskId: string;
	title: string;
	digest?: string;
	digestDerived?: boolean;
	changedFiles?: string[];
	turns?: number;
	peakContextTokens?: number;
	usage?: Usage;
	reportPath?: string;
	durationMs?: number;
}

export function dispatchRenderResult(result: unknown, options: { expanded?: boolean; isPartial?: boolean }, theme: Theme) {
	if (options.isPartial) {
		const r = (result ?? {}) as { content?: { type?: string; text?: string }[] };
		const tail = Array.isArray(r.content)
			? (r.content.find((c) => c?.type === "text")?.text ?? "").trim()
			: "";
		return new Text(paint(theme, "muted", `worker running${tail ? ` — ${tail.slice(-120)}` : "…"}`), 0, 0);
	}
	const d = (result as { details?: DispatchResultDetails })?.details;
	if (!d) {
		const text = ((result as { content?: { type?: string; text?: string }[] })?.content ?? [])
			.find((c) => c?.type === "text")?.text ?? "";
		return new Text(text.slice(0, 2000), 0, 0);
	}
	const icon = d.status === "done" ? "✓" : d.status === "cancelled" ? "↷" : "✗";
	const color = d.status === "done" ? "success" : d.status === "cancelled" ? "warning" : "error";
	let text = paint(theme, color, `${icon} ${d.taskId} ${d.title} [${d.status}${d.failureReason ? `: ${d.failureReason}` : ""}]`);
	const digestLines = (d.digest ?? "").split("\n").filter((l) => l.trim());
	const shown = options.expanded ? digestLines : digestLines.slice(0, 3);
	for (const line of shown) text += "\n" + paint(theme, "muted", `  ${line}`);
	if (options.expanded && d.digestDerived) text += "\n" + paint(theme, "warning", "  ⚠ digest derived (worker omitted `### Digest`)");
	const stats = `turns ${d.turns ?? "?"} · ctx peak ${formatTokensK(d.peakContextTokens ?? 0)} · ${d.changedFiles?.length ?? 0} file(s)` +
		(d.durationMs != null ? ` · ${formatDuration(d.durationMs)}` : "");
	text += "\n" + paint(theme, "dim", `  ${stats}`);
	if (options.expanded && d.usage) text += "\n" + paint(theme, "dim", `  ${usageString(d.usage)}`);
	if (d.reportPath) text += "\n" + paint(theme, "dim", `  report: ${d.reportPath}`);
	return new Text(text, 0, 0);
}
