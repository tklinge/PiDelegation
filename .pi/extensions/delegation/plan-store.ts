/**
 * PiDelegation — plan store (DESIGN.md §5.4, §6.1, §10).
 *
 * Layout: ~/.pi/plans/<plan-id>/
 *   plan.json            — atomically rewritten on every change
 *   tasks/<id>/report.md
 *   tasks/<id>/session.jsonl
 *   final-report.md
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import type { Plan, Task, OutlookItem } from "./types.ts";
import { IS_TERMINAL_PLAN } from "./types.ts";
import { loadConfig } from "./config.ts";
import {
	extractReport,
	gitChangedSinceSha,
	isPidAlive,
	killProcessLadder,
	readProcStartTime,
	recordGitState,
	runGit,
} from "./worker.ts";

// ---------------------------------------------------------------- paths

export function plansDir(): string {
	return path.join(os.homedir(), CONFIG_DIR_NAME, "plans");
}

export function planDir(planId: string): string {
	return path.join(plansDir(), planId);
}

export function planJsonPath(planId: string): string {
	return path.join(planDir(planId), "plan.json");
}

export function taskDir(planId: string, taskId: string): string {
	return path.join(planDir(planId), "tasks", taskId);
}

export function reportPath(planId: string, taskId: string): string {
	return path.join(taskDir(planId, taskId), "report.md");
}

export function sessionPath(planId: string, taskId: string): string {
	return path.join(taskDir(planId, taskId), "session.jsonl");
}

export function finalReportPath(planId: string): string {
	return path.join(planDir(planId), "final-report.md");
}

// ---------------------------------------------------------------- ids

export function newPlanId(goal: string): string {
	const now = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	const stamp =
		`${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
		`-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
	const slug =
		goal
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.split("-")
			.filter(Boolean)
			.slice(0, 3)
			.join("-") || "plan";
	return `${stamp}-${slug}`;
}

/** Next sequential task id in a plan: t1, t2, ... */
export function nextTaskId(plan: Plan): string {
	return `t${plan.tasks.length + 1}`;
}

// ---------------------------------------------------------------- atomic IO

/**
 * Atomic write: write to a temp file in the same directory, then rename over
 * the target. A crash mid-write therefore never leaves a truncated plan.json.
 */
export function atomicWrite(file: string, data: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
	fs.writeFileSync(tmp, data, { encoding: "utf8" });
	fs.renameSync(tmp, file);
}

/** Read + parse a plan.json. Returns null when missing or malformed. */
export function loadPlan(planId: string): Plan | null {
	try {
		const raw = fs.readFileSync(planJsonPath(planId), "utf8");
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || !parsed.id || !Array.isArray(parsed.tasks)) return null;
		return parsed as Plan;
	} catch {
		return null;
	}
}

/**
 * Persist a plan atomically. Stamps updatedAt. Never throws for I/O on a
 * healthy disk; callers may still catch for genuinely broken systems.
 */
export function savePlan(plan: Plan): void {
	const json = JSON.stringify(plan, null, 2) + "\n";
	atomicWrite(planJsonPath(plan.id), json);
}

export function ensureTaskDir(planId: string, taskId: string): void {
	fs.mkdirSync(taskDir(planId, taskId), { recursive: true });
}

/** List all plans on disk (any repo), newest first. Malformed dirs are skipped. */
export function listPlans(): Plan[] {
	let entries: string[] = [];
	try {
		entries = fs.readdirSync(plansDir());
	} catch {
		return [];
	}
	const plans: Plan[] = [];
	for (const entry of entries) {
		const plan = loadPlan(entry);
		if (plan) plans.push(plan);
	}
	plans.sort((a, b) => (a.id < b.id ? 1 : a.id > b.id ? -1 : 0));
	return plans;
}

/** Non-terminal plans (recovery affordance for plan_status / startup scan). */
export function listRecoverablePlans(): Plan[] {
	return listPlans().filter((p) => !IS_TERMINAL_PLAN(p));
}

// ---------------------------------------------------------------- mutations

export function createPlan(goal: string, repo: string, outlook: Array<string | OutlookItem>, planId?: string, ownerSession?: string): Plan {
	// second-granular ids can collide on rapid successive plans → suffix -2, -3, ...
	let id = planId ?? newPlanId(goal);
	if (planId) {
		if (fs.existsSync(planJsonPath(id))) throw new Error(`plan already exists: ${id}`);
	} else {
		const base = id;
		let n = 2;
		while (fs.existsSync(planJsonPath(id))) id = `${base}-${n++}`;
	}
	const now = new Date().toISOString();
	const plan: Plan = {
		id,
		version: 1,
		goal,
		repo,
		createdAt: now,
		updatedAt: now,
		status: "active",
		outlook: [...outlook],
		ownerSession: ownerSession ?? undefined,
		tasks: [],
	};
	if (fs.existsSync(planJsonPath(plan.id))) {
		throw new Error(`plan already exists: ${plan.id}`);
	}
	fs.mkdirSync(planDir(plan.id), { recursive: true });
	savePlan(plan);
	return plan;
}

export function addTask(plan: Plan, task: Task): Plan {
	plan.tasks.push(task);
	savePlan(plan);
	return plan;
}

/** Patch plan-level fields (outlook, status, ownerSession, ...). */
export function updatePlan(plan: Plan, patch: Partial<Plan>): Plan {
	Object.assign(plan, patch);
	savePlan(plan);
	return plan;
}

export function setOutlook(plan: Plan, titles: Array<string | OutlookItem>): Plan {
	return updatePlan(plan, { outlook: [...titles] });
}

export function updateTask(plan: Plan, taskId: string, patch: Partial<Task>): Plan {
	const task = plan.tasks.find((t) => t.id === taskId);
	if (!task) throw new Error(`unknown task: ${taskId}`);
	Object.assign(task, patch);
	savePlan(plan);
	return plan;
}

/**
 * Liveness window for the startup recovery scan: a live executor refreshes
 * task.heartbeatAt every ~10s, so a heartbeat fresher than this counts as live.
 */
export const RECOVERY_GRACE_MS = 30_000;

/**
 * Startup recovery scan (DESIGN.md §5.4 step 1): "running in plan.json ⟹ a
 * live executor owns it", proven by heartbeatAt. A running task is marked
 * "interrupted" ONLY when its heartbeat is stale or missing — no heartbeat,
 * unparseable (Date.parse → NaN), or older than graceMs before nowMs. Plans
 * still owned by a live executor are left untouched. Known cosmetic window: a
 * scan within graceMs of a real crash sees a fresh heartbeat and changes
 * nothing; the next session start picks the task up. Returns the plans that
 * were modified.
 *
 * M6-pre.4 (R1/R3/R4): before stamping "interrupted" the scan also (R1) kills
 * an orphaned worker — a task whose recorded pid is alive AND whose /proc
 * starttime matches the recorded one (a fresh heartbeat already `continue`s
 * above, so a live same-starttime pid is by definition orphaned; absent pid
 * or starttime mismatch → no kill, back-compat); (R3) backfills a partial
 * report + digest from the worker session; (R4) backfills git state so the
 * next dispatch's WORKING STATE preamble is complete after a power loss.
 * onOrphanKilled is invoked once per killed orphan (notify the user).
 */
export function recoverStalePlans(
	nowMs = Date.now(),
	graceMs = RECOVERY_GRACE_MS,
	onOrphanKilled?: (info: { planId: string; taskId: string; pid: number }) => void,
): Plan[] {
	const changed: Plan[] = [];
	for (const plan of listRecoverablePlans()) {
		let dirty = false;
		for (const task of plan.tasks) {
			if (task.status !== "running") continue;
			let stale = !task.heartbeatAt;
			if (!stale) {
				const age = nowMs - Date.parse(task.heartbeatAt);
				stale = !Number.isFinite(age) || age > graceMs;
			}
			if (!stale) continue;
			// M6-pre.4 (R1): orphan-kill — only when we have a recorded pid and its
			// starttime matches (defeats PID reuse). Fresh heartbeats `continue`
			// above, so a legitimately live worker (another live window) is never
			// touched — the M4 cross-session fix is preserved.
			if (typeof task.pid === "number") {
				const alive = isPidAlive(task.pid);
				const curStart = alive ? readProcStartTime(task.pid) : null;
				const sameProc =
					alive &&
					typeof task.pidStartTime === "string" &&
					curStart !== null &&
					curStart === task.pidStartTime;
				if (sameProc && killProcessLadder(task.pid)) {
					onOrphanKilled?.({ planId: plan.id, taskId: task.id, pid: task.pid });
				}
			}
			task.status = "interrupted";
			if (!task.endedAt) task.endedAt = new Date().toISOString();
			backfillInterruptedTask(plan, task);
			dirty = true;
		}
		if (dirty) {
			savePlan(plan);
			changed.push(plan);
		}
	}
	return changed;
}

/**
 * M6-pre.4 (R3 + R4): after stamping a task "interrupted", recover what the
 * sudden death would otherwise have lost — (R3) the last assistant text from
 * the worker session becomes a partial report.md + digest, same shape as the
 * guard-abort partial reports; (R4) a fresh git snapshot (postSha/dirtyAfter/
 * changedFiles vs preSha) so WORKING STATE preambles are complete. Never throws.
 */
function backfillInterruptedTask(plan: Plan, task: Task): void {
	try {
		const cfg = loadConfig(plan.repo);
		// R3: partial-report backfill
		if (task.sessionPath && fs.existsSync(task.sessionPath)) {
			const text = readLastAssistantText(task.sessionPath);
			if (text.trim()) {
				ensureTaskDir(plan.id, task.id);
				const rp = reportPath(plan.id, task.id);
				fs.writeFileSync(rp, text + "\n\n<!-- failure: interrupted (partial, recovered on restart) -->\n", { encoding: "utf8" });
				const { digest, digestDerived } = extractReport(text, cfg);
				task.reportPath = rp;
				task.digest = digest;
				task.digestDerived = digestDerived || undefined;
			}
		}
		// R4: git-state backfill
		if (cfg.gitRecord) {
			const post = recordGitState(plan.repo);
			if (post.isGit) {
				task.postSha = post.preSha;
				task.dirtyAfter = post.dirty;
				task.changedFiles = task.preSha ? gitChangedSinceSha(plan.repo, task.preSha) : post.changedFiles;
			}
		}
	} catch {
		/* recovery must never break the scan */
	}
}

/**
 * M6-pre.4 (R2): sanitize a worker session file after an interruption.
 * Keeps empty lines and lines that parse as JSON; drops trailing corrupt
 * (non-empty, unparseable) lines left by a power cut mid-append and rewrites
 * the file atomically. Returns `{ droppedBytes }` (0 when clean), or null
 * when the file is missing / unreadable. Never throws.
 */
export function sanitizeSessionFile(file: string): { droppedBytes: number } | null {
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch {
		return null;
	}
	let droppedBytes = 0;
	const kept: string[] = [];
	for (const line of raw.split("\n")) {
		const ok = line.trim() === "" || (() => {
			try {
				JSON.parse(line);
				return true;
			} catch {
				return false;
			}
		})();
		if (ok) {
			kept.push(line);
		} else {
			droppedBytes += Buffer.byteLength(line, "utf8");
		}
	}
	if (droppedBytes > 0) {
		atomicWrite(file, kept.join("\n") + "\n");
	}
	return { droppedBytes };
}

// ---------------------------------------------------------------- final report (§8.1)

/**
 * Parse the open-issues section of one report (matching "## Open Issues / Needs
 * Decision", "## Open Issues", or "## Needs Decision" at any heading level 1-6;
 * excluding "None" answers and empty sections). Returns [] when absent.
 */
export function openIssuesInReport(raw: string): string[] {
	const start = raw.search(/^#{1,6}[ \t]+(?:Open Issues(?:[ \t]*\/\s*Needs Decision)?|Needs Decision)[ \t]*\r?\n/m);
	if (start === -1) return [];
	const body = raw.slice(start).replace(/^#{1,6}[^\n]*\n/, "");
	const nextHeading = body.search(/\n[ \t]*#{1,6}[ \t]/);
	const section = (nextHeading === -1 ? body : body.slice(0, nextHeading)).trim();
	return section
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l && !/^[-*][ \t]*$/.test(l) && !/^none\.?$/i.test(l.replace(/^[-*][ \t]*/, "")));
}

/**
 * Aggregate the "## Open Issues / Needs Decision" sections of all task
 * reports (excluding "None" answers and empty sections).
 */
export function aggregateOpenIssues(plan: Plan): { taskId: string; lines: string[] }[] {
	const out: { taskId: string; lines: string[] }[] = [];
	for (const t of plan.tasks) {
		if (!t.reportPath) continue;
		let raw = "";
		try {
			raw = fs.readFileSync(t.reportPath, "utf8");
		} catch {
			continue;
		}
		const lines = openIssuesInReport(raw);
		if (lines.length > 0) out.push({ taskId: t.id, lines });
	}
	return out;
}

/** Build final-report.md content (DESIGN.md §8.1). */
export function buildFinalReport(plan: Plan, summary: string): string {
	const lines: string[] = [];
	lines.push(`# Final report — ${plan.id}`);
	lines.push("");
	lines.push(`**Goal:** ${plan.goal}`);
	lines.push(`**Repo:** ${plan.repo}`);
	lines.push(`**Completed:** ${new Date().toISOString()}`);
	lines.push("");
	lines.push("## Summary");
	lines.push(summary.trim());
	lines.push("");
	lines.push("## Tasks");
	for (const t of plan.tasks) {
		const icon = t.status === "done" ? "✓" : t.status === "cancelled" ? "↷" : "✗";
		lines.push(`### ${t.id} ${icon} ${t.title}`);
		const meta = [
			t.status,
			t.failureReason ? `failure: ${t.failureReason}` : null,
			t.turns != null ? `turns ${t.turns}` : null,
			// M6-pre.3: which profile/model/thinking ran where (post-hoc analysis)
			t.profile ? `profile ${t.profile}` : null,
			t.model ? `model ${t.model}` : null,
			t.profile ? (t.thinking != null ? `thinking ${t.thinking}` : "no-thinking") : null,
			t.peakContextTokens ? `ctx peak ${t.peakContextTokens}` : null,
			t.overBudget ? "⚠ over-budget" : null, // Option C: done above the hard ceiling
			t.changedFiles?.length ? `files: ${t.changedFiles.join(", ")}` : null,
			durationLabel(t),
			t.reportPath ? `report: ${t.reportPath}` : null,
		].filter(Boolean).join(" · ");
		lines.push(`_${meta}_`);
		if (t.digest) lines.push(t.digest);
		lines.push("");
	}
	lines.push("## Open Issues / Needs Decision");
	const issues = aggregateOpenIssues(plan);
	if (issues.length === 0) lines.push("None");
	for (const issue of issues) {
		for (const line of issue.lines) lines.push(`- [${issue.taskId}] ${line.replace(/^[-*][ \t]*/, "")}`);
	}
	lines.push("");
	lines.push("## Plan commits (git log --stat)");
	const log =
		plan.repo && runGit(plan.repo, ["log", "--stat", `--grep=plan ${plan.id}`, "-20"])?.trim();
	if (log) lines.push("```\n" + log + "\n```");
	else lines.push(`No commits matching the \`plan ${plan.id}\` convention found (convention: plan <id> t<n>: <title>).`);
	return lines.join("\n") + "\n";
}

function durationLabel(t: Task): string | null {
	if (!t.startedAt || !t.endedAt) return null;
	const ms = new Date(t.endedAt).getTime() - new Date(t.startedAt).getTime();
	if (!Number.isFinite(ms) || ms < 0) return null;
	const s = Math.round(ms / 1000);
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	return `${m}m${s % 60}s`;
}

/** Write final-report.md, mark the plan complete, persist. Returns the report path. */
export function completePlan(plan: Plan, summary: string): string {
	atomicWrite(finalReportPath(plan.id), buildFinalReport(plan, summary));
	plan.status = "complete";
	plan.updatedAt = new Date().toISOString();
	savePlan(plan);
	return finalReportPath(plan.id);
}

/**
 * Read the last assistant text from a worker session file (used to build a
 * partial report / resume preamble after interruption). Session files are
 * JSONL entry trees; defensively skip anything malformed.
 */
export function readLastAssistantText(sessionFile: string): string {
	let raw = "";
	try {
		raw = fs.readFileSync(sessionFile, "utf8");
	} catch {
		return "";
	}
	let last = "";
	for (const line of raw.split("\n")) {
		if (!line.trim()) continue;
		try {
			const entry = JSON.parse(line);
			if (entry?.type !== "message") continue;
			const msg = entry.message;
			if (!msg || msg.role !== "assistant") continue;
			const text = (msg.content ?? [])
				.filter((c: { type?: string }) => c?.type === "text")
				.map((c: { text?: string }) => c.text ?? "")
				.join("");
			if (text.trim()) last = text;
		} catch {
			// ignore malformed line
		}
	}
	return last;
}
