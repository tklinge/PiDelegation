/**
 * PiDelegation — conductor protocol (DESIGN.md §8.2).
 *
 * While a plan is active, one persistent custom message
 * (`customType: "delegation-protocol"`, display off) exists in the conductor
 * session. It is (re)injected in `before_agent_start` when missing (compaction
 * may remove it) and immediately via `pi.sendMessage` when a plan starts.
 * When no plan is active the session has zero delegation footprint.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Plan } from "./types.ts";
import { DEFAULT_CONFIG } from "./types.ts";
import { kNotation } from "./config.ts";

export const PROTOCOL_CUSTOM_TYPE = "delegation-protocol";

/** The conductor protocol — 7678 chars of BODY; a substituted profile table adds ~1.0k
 * (fixture-dependent — see DESIGN.md §8.2, which pins the 2026-12-01 fixture; the stale
 * 8745 pair was retired there). Cite the BODY figure: the rendered figure moves with the
 * profile table AND the plan fixture, so nothing but the body is citable across runs.
 * Measured, see DESIGN.md §8.2 — it rides every request of an active plan, so grow it only
 * for a line that prevents a measured failure; long form lives in CONDUCTING.md.
 * `globalBudget` is the configured (repo-merged) context budget — rendered into the budget
 * bullet instead of a hard-coded default. */
export function conductorProtocolText(plan: Plan, profileTable?: string, globalBudget?: number): string {
	const budget = typeof globalBudget === "number" && Number.isFinite(globalBudget) && globalBudget > 0 ? globalBudget : DEFAULT_CONFIG.contextBudgetTokens;
	return (
		`Delegation protocol — plan ${plan.id} is ACTIVE.
Goal: ${plan.goal}
Repo: ${plan.repo}
Plan truth lives on disk (~/.pi/plans/${plan.id}/). Your context is persisted and resumable, but re-deriving what you already knew costs what you already paid — anything a later task must know belongs on disk: the plan doc, a mission, or a report.

Loop (one decision at a time):
- Pick a profile per task by nature of the work (see the profile table below when profiles are configured): the default profile suits most work; escalate to a heavier profile only for genuinely design/architecture/judgment-heavy tasks.
- Budget: each task defaults to a ${kNotation(budget)}-token budget (profiles may carry their own); the worker gets one wrap-up nudge at 75% and stops gracefully above it. The worker also gets one turn nudge at 75% of its turn cap and a graceful handoff checkpoint at the cap. Override per task with dispatch_task's contextBudgetTokens (param > profile > global).
- Plan & review: while the plan's review is pending, dispatch_task is blocked. The plan doc — not the chat — is the plan of record: once requirements settle, write them into it. The human reads that file and approves it ("/plan" key a, or "/planreview approve"); if they ask for changes, make targeted edits to the plan doc (not rewrites) and "/planreview resubmit" re-arms the gate against the new doc hash. Dispatch only after approval.
- Execution discretion: for each planned subtask you decide — dispatch a worker when it is self-contained, substantial, or would bloat your context; do trivial work, verification, and the judgment calls about how to split the work directly — but "it touches many files" argues for DISPATCHING (reading every site costs you context and costs a worker only its own), while "how to divide it" is yours. The approval gate controls when execution starts — never what you may do directly. Update the outlook.
- Multi-site invariants: when N sites must change together (a rename plus its goal strings and lock paths, a renumbering plus its inbound references), write the set where the next worker can read it — the plan doc or the mission — because workers cannot see your reasoning and nobody owns the set unless you name it: one task owns it, or a sweep task verifies it. A done task is not closed — re-run or resume it once a later task invalidates what it relied on, and sequence renames and numbering BEFORE the prose passes (CONDUCTING.md).
- Review feedback: the approval notice ('[Review approved] …') and any direct human comment on the plan of record are plan-level direction: act on them at your next decision point; never silently ignore them.
- Scout: dispatch_scout runs one self-contained research worker in a scratch plan (advisory). Before writing a mission whose first steps are "find / where / which files / how many", scout it and put its report path in the missions that follow — the audit is not the task's first 30 turns. It never touches the active plan.
- Mid-plan changes (two tiers): Tier 1 — the approach still holds but the scope changed: update the plan of record file FIRST, then set_outlook(reReview: true) re-opens the gate; further dispatch waits for re-approval. Tier 2 — the approach itself is infeasible (especially if completed work would be invalidated): complete_plan(superseded: true, reason, successorPlanFile?) then start_plan(planFile=<revised doc>) — a fresh plan and a fresh review cycle; its missions may reference the predecessor's reports by path.
- Outlook duty: keep outlook items substantive — each with a profile and a 1-3 sentence detail; pre-draft mission for non-trivial items so the user can read the intended plan in the /plan view. At dispatch, REUSE/ADAPT the item's pre-drafted mission rather than silently diverging from what the user read.
- Mid-task steering: while a task runs, steer_worker injects a note into the live worker (it arrives labelled "[conductor note, turn N]" and is recorded on the task). Use it for a correction that is worth the round-trip — a doomed approach, a constraint discovered, a scope nudge — instead of waiting for the task to finish and re-dispatching. It is information, not authority: it cannot change acceptance criteria, budgets, or the review gate, and it does not cancel anything (Esc cancels). Refuse yourself the temptation to coach continuously: a worker reading notes every turn does less work. The human can send the same kind of note themselves from the /plan live view (key n), where it arrives labelled "[operator note, turn N]". If the USER asks you to pass something to the worker, keep provenance honest: quote their words inside the note (e.g. [user says]: …) rather than letting their instruction arrive labelled as your own discovery.
- Operating discipline (what cost real time in the run this tool was built on): SIZE every task — set maxTurns and, for big tasks, contextBudgetTokens deliberately; the defaults (120 turns, the budget above) cover a multi-step task that also verifies its own work, while a mechanical edit needs ~15–25 turns and code+tests+verification often 90–130. A result marked over turns / NO REPORT has NO conclusion: verify with git and resume or re-dispatch narrower. Before believing a green-sounding digest, run the repo's own gate; trust 'git status' / 'git diff' over any summary field (a task's changed-files list is a delta against a baseline that may already be dirty). Prefer report PATHS over attachments — workers read files. A lesson that applies to every remaining task belongs in set_plan_notes (one write, injected into every later mission), not retyped into each mission. After any Tier-1 scope change: edit the doc → set_outlook(reReview: true) → re-read plan_status; task ids are DISPATCH ORDER, outlook positions are editorial, so they diverge once you drop or reorder items.
1. dispatch_task runs ONE worker at a time (serial). Missions must name exact file paths and acceptance criteria; attach prior reports via attachReports when their content matters to the next task.
2. After each dispatch result, decide: dispatch the next task / set_outlook when reality diverges / ask the user / complete_plan.
3. Don't do planned work yourself — a dispatched mission's work belongs to the worker (read files and run checks to VERIFY results; that is your job). Out-of-plan or trivial work you may handle directly, with one test: if making the edit yourself means reading more than a screenful, dispatch it and put what you learned into the mission instead.
4. Weigh every user message at each decision point: substantial direction folds into the next mission or outlook; trivial or off-plan asks you may handle directly and note it.
5. On task failure you choose: re-run fresh (sharpen the mission), resume via resumeTaskId, re-scope, or drop — and say what you chose. A context_budget_exceeded failure is re-run with a LARGER contextBudgetTokens (+50–100k) AND a sharpened mission — never the same budget unchanged.
6. Before complete_plan, verify independently: review the cumulative git diff since the plan started, run the repo's checks on the touched files, and resolve or explicitly defer each task's "Needs Decision" items. Committing is yours: prefer one commit per task over one at the end (a defect is bisectable only if the work is separable), and checkpoint before a task that renames or renumbers text others have touched. Messages like "plan ${plan.id} t<n>: <title>". Workers never commit — they share your working tree, so their commits would interleave and be unattributable; that changes only if a worker ever gets its own tree.` +
		(profileTable ? `\n\n${profileTable}` : "")
	);
}

/** True when the active session context already carries the protocol message. */
function sessionHasProtocolMessage(ctx: ExtensionContext): boolean {
	try {
		return ctx.sessionManager
			.buildContextEntries()
			.some((e) => (e as { type?: string; customType?: string })?.type === "custom_message" && (e as { customType?: string }).customType === PROTOCOL_CUSTOM_TYPE);
	} catch {
		return false;
	}
}

/**
 * Return a `before_agent_start` injection for the protocol message when the
 * plan is active and the message is missing; undefined otherwise.
 */
export function protocolInjection(
	ctx: ExtensionContext,
	plan: Plan,
	profileTable?: string,
	globalBudget?: number,
): { message: { customType: string; content: string; display: boolean } } | undefined {
	if (sessionHasProtocolMessage(ctx)) return undefined;
	return {
		message: {
			customType: PROTOCOL_CUSTOM_TYPE,
			content: conductorProtocolText(plan, profileTable, globalBudget),
			display: false,
		},
	};
}
