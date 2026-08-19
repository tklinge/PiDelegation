/**
 * PiDelegation — entry point (DESIGN.md §15).
 *
 * M0: startup recovery scan (marks stale "running" tasks "interrupted").
 * M1: worker runner + hidden /delegation-test command to exercise it.
 *
 * M2/M3 add the conductor tools (start_plan, dispatch_task, ...) and UI.
 */

import * as fs from "node:fs";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import type { Plan, Task } from "./types.ts";
import { IS_RESUMABLE_TASK } from "./types.ts";
import { loadConfig } from "./config.ts";
import {
	createPlan,
	ensureTaskDir,
	loadPlan,
	nextTaskId,
	readLastAssistantText,
	recoverStalePlans,
	reportPath,
	savePlan,
	sessionPath,
	updateTask,
} from "./plan-store.ts";
import { buildMissionPrompt, workerProtocol } from "./prompts.ts";
import { extractReport, gitStatusBlock, recordGitState, runWorker } from "./worker.ts";

// ---------------------------------------------------------------- concurrency lock

// DESIGN.md §4: the executor refuses a second dispatch while one is running.
// In-memory per pi session (extension instances are per-session); plan.json on
// disk is the durable source of truth (the recovery scan handles crashes).
const runningPlans = new Set<string>();
const isBusy = (planId: string) => runningPlans.has(planId);

// ---------------------------------------------------------------- output helpers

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

/**
 * Run (or resume) one task end-to-end: mark running, record git state, spawn
 * the worker, extract the report, persist plan + report files.
 *
 * @param missionPromptOverride resume preamble (WORKING STATE); otherwise the
 *   prompt is assembled from the task's stored mission.
 */
async function executeTask(
	plan: Plan,
	task: Task,
	model: string | undefined,
	thinking: string | undefined,
	ctx: ExtensionCommandContext,
	onLine: (line: string) => void,
	missionPromptOverride?: string,
): Promise<{ task: Task }> {
	const cfg = loadConfig(plan.repo);
	const now = () => new Date().toISOString();

	const preGit = cfg.gitRecord ? recordGitState(plan.repo) : null;
	updateTask(plan, task.id, {
		status: "running",
		failureReason: null,
		startedAt: task.startedAt ?? now(),
		preSha: preGit?.preSha,
	});

	const missionPrompt =
		missionPromptOverride ??
		buildMissionPrompt({ taskId: task.id, title: task.title, mission: task.mission });

	const result = await runWorker({
		cwd: plan.repo,
		sessionPath: task.sessionPath!,
		name: `task ${task.id}: ${task.title}`,
		missionPrompt,
		systemAppend: workerProtocol(cfg),
		config: cfg,
		model,
		thinking,
		onUpdate: onLine,
	});

	const extracted = extractReport(result.finalText, cfg);
	const failed = result.failureReason !== null;
	const status = !failed ? "done" : result.failureReason === "aborted" ? "cancelled" : "failed";

	let reportText = extracted.report;
	if (failed) {
		// partial report: last assistant text + git state (DESIGN.md §5.2)
		const postGit = cfg.gitRecord ? recordGitState(plan.repo) : null;
		const extra: string[] = [`\n\n<!-- failure: ${result.failureReason} -->`];
		if (postGit?.isGit) {
			extra.push(
				`\n## Git State At Stop\n- HEAD: ${postGit.preSha ?? "?"}\n- dirty: ${postGit.dirty ? "yes" : "no"}`,
			);
			if (postGit.dirty) extra.push(postGit.statusLines.map((l) => `  ${l}`).join("\n"));
		}
		if (result.stderrTail.trim()) {
			extra.push(`\n## Worker stderr\n\`\`\`\n${result.stderrTail.trim()}\n\`\`\``);
		}
		reportText += extra.join("\n");
	}

	ensureTaskDir(plan.id, task.id);
	fs.writeFileSync(task.reportPath!, reportText, { encoding: "utf8" });

	const postGit = cfg.gitRecord ? recordGitState(plan.repo) : null;
	updateTask(plan, task.id, {
		status,
		failureReason: result.failureReason,
		digest: extracted.digest,
		digestDerived: extracted.digestDerived || undefined,
		reportPath: task.reportPath,
		sessionPath: task.sessionPath,
		dirtyAfter: postGit?.dirty,
		changedFiles: postGit?.changedFiles,
		postSha: postGit?.preSha,
		peakContextTokens: result.peakContextTokens,
		turns: result.turns,
		usage: result.usage,
		endedAt: now(),
	});

	// telemetry for the demo/tool result
	const icon = status === "done" ? "✓" : status === "cancelled" ? "↷" : "✗";
	const doneTask = plan.tasks.find((t) => t.id === task.id)!;
	const lines = [
		`${icon} ${doneTask.id} [${status}${result.failureReason ? `: ${result.failureReason}` : ""}] ${doneTask.title}`,
		`   turns ${result.turns} · ctx peak ${result.peakContextTokens} · exit ${result.exitCode}`,
		`   digest: ${doneTask.digest?.split("\n").slice(0, 3).join(" ") ?? "(none)"}`,
	];
	if (doneTask.digestDerived) lines.push("   ⚠ digest derived (worker omitted `### Digest`)");
	lines.push(`   report: ${doneTask.reportPath}`);
	lines.push(`   session: ${doneTask.sessionPath}`);
	lines.push(`   plan: ${plan.id}`);
	emit(ctx, lines.join("\n"));
	return { task: doneTask };
}

// ---------------------------------------------------------------- entry

export default function (pi: ExtensionAPI) {
	// M0: startup recovery scan (DESIGN.md §5.4 step 1)
	pi.on("session_start", (_event, ctx) => {
		let changed;
		try {
			changed = recoverStalePlans();
		} catch (err) {
			console.error(`[delegation] recovery scan failed: ${err}`);
			return;
		}
		if (changed.length > 0) {
			const summary = changed
				.map(
					(p) =>
						`${p.id} (${p.repo}) — ${p.tasks.filter((t) => t.status === "interrupted").length} interrupted task(s)`,
				)
				.join("; ");
			if (ctx.hasUI) ctx.ui.notify(`Recovery: marked stale running tasks interrupted — ${summary}`, "info");
			else console.log(`[delegation] recovery: ${summary}`);
		}
	});

	// M1: hidden dev command to exercise the worker runner.
	//   /delegation-test <mission>              fresh run (scratch plan in ~/.pi/plans)
	//   /delegation-test --resume <planId>      resume last resumable task of a plan
	//   /delegation-test --resume <planId>:tN   resume a specific task
	pi.registerCommand("delegation-test", {
		description: "Dev: exercise the delegation worker runner (PiDelegation M1)",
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

async function runDelegationTest(args: string, ctx: ExtensionCommandContext): Promise<void> {
	const argStr = args.trim();
	if (!argStr) {
		emit(ctx, "Usage: /delegation-test <mission> | /delegation-test --resume <planId>[:tN]");
		return;
		}
	{

			const onLine = makeLineSink(ctx);
			const model = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;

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
						`Plan ${plan.id} has no resumable task${taskArg ? ` ${taskArg}` : ""} (statuses: ${plan.tasks
							.map((t) => `${t.id}:${t.status}`)
							.join(", ") || "empty"})`,
					);
					return;
				}
				const partial = readLastAssistantText(task.sessionPath!);
				const prompt = buildMissionPrompt({
					taskId: task.id,
					title: task.title,
					mission: task.mission,
					workingState: {
						resumedTaskId: task.id,
						resumedTaskStatus: task.status,
						partialReport: partial,
						gitState: gitStatusBlock(plan.repo),
					},
				});
				if (isBusy(plan.id)) {
					emit(ctx, `Plan ${plan.id} already has a running task — wait for it to finish (DESIGN.md §4).`);
					return;
				}
				runningPlans.add(plan.id);
				emit(ctx, `▶ ${plan.id} ${task.id}: resuming worker (session ${task.sessionPath})…`);
				try {
					await executeTask(plan, task, model, ctx.thinkingLevel, ctx, onLine, prompt);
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
			plan.tasks.push(task);
			savePlan(plan);

			runningPlans.add(plan.id);
			emit(ctx, `▶ ${plan.id} ${task.id}: running worker (cwd ${plan.repo})…`);
			try {
				await executeTask(plan, task, model, ctx.thinkingLevel, ctx, onLine);
			} finally {
				runningPlans.delete(plan.id);
				if (ctx.hasUI) ctx.ui.setStatus("delegation", undefined);
			}
	}
}
