/**
 * PiDelegation — shared types (DESIGN.md §3, §6).
 */

export type PlanStatus = "active" | "complete" | "aborted" | "superseded";

/** Evidence for the pre-execution review cycle (DESIGN.md §5.5). */
export interface PlanReview {
	status: "pending" | "approved";
	/** How the evidence was produced (manual approval is the only channel). */
	source?: "manual";
	/** Plan-of-record path (repo-relative; plan-dir copy for workers). */
	file: string;
	/** sha256 hex of the approved doc. */
	contentHash?: string;
	approvedAt?: string;
	/** Latest denial feedback / approval notes. */
	feedback?: string;
	/**
	 * Absolute path of the plan-dir copy of the bytes this approval bound (`approved-doc.md`,
	 * DESIGN.md §5.5). CLASSIFICATION DATA ONLY: it lets the engine describe a later drift
	 * (line counts + which headings were touched). It is never hashed, never read by
	 * `reviewDocAbs`, and cannot satisfy the gate — the sole arbiter stays
	 * `sha256(live doc) vs contentHash`. Absent for approvals made before this field, or for
	 * docs over the size cap: drift then blocks exactly as before, without the detail line.
	 */
	approvedBytesPath?: string;
	/** plan.version at approval (drift indicator). */
	reviewedVersion: number;
}

export type TaskStatus = "running" | "done" | "failed" | "cancelled" | "interrupted";

/** Why a task did not finish cleanly. Null when status is "done" or "running". */
export type FailureReason =
	| "error" // process error / non-zero exit / LLM error
	| "aborted" // user Esc (→ status "cancelled")
	| "context_budget_exceeded"
	| "max_turns"
	| "loop_detected"
	| null;

/**
 * `Task.failureReason` as PERSISTED: the fixed kinds above plus a free-form
 * diagnostic for the one failure the union cannot express — `spawn_failed:
 * <msg>` (the spawn catch in index.ts `executeTask`). That string is written to
 * plan.json, rendered verbatim in the `/plan` rows/report, and asserted by
 * test/tools.test.mjs (c7-failure-reason); the plan loader's sanitizer likewise
 * accepts any string (`plan-store.ts`), so the record field was always wider
 * than the union. The union itself stays the type of worker/guard verdicts
 * (`worker.ts`), which are always fixed kinds. `(string & {})` keeps the
 * literal members autocompletable instead of collapsing to `string`.
 */
export type TaskFailureReason = FailureReason | (string & {});

export interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
}

export const EMPTY_USAGE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

export interface Task {
	/** Sequential per plan: "t1", "t2", ... */
	id: string;
	title: string;
	/** Full mission text as dispatched. */
	mission: string;
	/** Ids of tasks whose full report.md was attached to this worker. */
	attachedReports: string[];
	status: TaskStatus;
	failureReason: TaskFailureReason;
	/** graceful-finish: done at/over the hard context ceiling but with a valid final report. */
	overBudget?: boolean;
	/** graceful-finish: done at/over the turn cap but with a valid handoff report. */
	overTurns?: boolean;
	/**
	 * A hard-cap stop (turns or context) where the worker never wrote the report
	 * format and no handoff arrived: `digest` is the executor's "no report"
	 * record, not a summary of completed work (DESIGN.md §6.2).
	 */
	reportMissing?: boolean;
	/**
	 * Wall-clock ms between the turn-cap handoff request and the run settling (§5.2).
	 * Present only when the cap fired. This is the evidence `handoffGraceMs` was chosen
	 * without: how long a real model actually needs to write a handoff report. A value at
	 * the window's ceiling alongside `reportMissing` means the window was not the binding
	 * constraint (the model was not going to produce a report at all) — a value well below
	 * it means the window has slack.
	 */
	handoffMs?: number;
	/** ≤ digestCapBytes, plus a short "[truncated: N bytes removed]" marker when capped. From report `### Digest` (or derived — see digestDerived). */
	digest?: string;
	/** True when the executor had to fall back (worker omitted `### Digest`). */
	digestDerived?: boolean;
	reportPath?: string;
	sessionPath?: string;
	// git bookkeeping (omitted/undefined when repo is not git or gitRecord is off)
	preSha?: string;
	postSha?: string;
	dirtyAfter?: boolean;
	changedFiles?: string[];
	/**
	 * Paths already dirty when this task started (0 ⇒ clean baseline). The delta
	 * is content-based (worker.ts `taskFileDelta`), so this only qualifies the
	 * list: `changedFiles: []` with `preDirtyCount > 0` means "this task changed
	 * nothing", not "git shows nothing".
	 */
	preDirtyCount?: number;
	/** True when part of the delta could not be content-compared (hashes unavailable). */
	changedFilesUnverified?: boolean;
	/**
	 * What this task LANDED, counted by git rather than by the worker's own report
	 * (worker.ts `landedFromDelta`). Tier A: the counts come from `git diff
	 * --numstat` against HEAD for paths that were CLEAN at task start, against
	 * `/dev/null` for untracked ones, and from `<preSha>..<postSha>` when HEAD
	 * moved mid-task. `files` counts only the paths that were actually counted,
	 * and `unmeasurable` counts the ones git refused to number (binary) — those
	 * are never silently 0.
	 * Honest limitation, same framing as `changedFiles`/`preDirtyCount`: a path
	 * that was already dirty at task start has no pre-image held by the engine
	 * (`hash-object` without `-w` writes nothing), so it is listed in
	 * `unattributable` by path and NEVER summed. Under the one-commit-per-task
	 * discipline `preDirtyCount` is 0 and these numbers are exact; when it is
	 * not, the `unattributable` count is the field that says so.
	 */
	landed?: TaskLanded;
	/**
	 * Notes steered into this task's worker WHILE it ran (§7.5) — conductor or human, each
	 * with the turn it landed on. Absent/empty means the worker ran unsteered.
	 */
	steerings?: SteerNote[];
	/**
	 * Task id this task VERIFYs (e.g. "t7" → shown as "t7 verified by t9"). A convention,
	 * not an engine mode: the verifier is an ordinary dispatched worker
	 * whose mission is "verify, do not fix", armed with the plan's `cumulative.diff` and
	 * the repo's own gate commands; the conductor owns the acceptance criteria because it
	 * is the only place that context exists. Set by `dispatch_task(verifies=…)`, shown in
	 * `/plan`, `plan_status` and `final-report.md`.
	 */
	verifies?: string;
	/**
	 * Task id this task RESUMES ("I continue t16's work"), set by `dispatch_task(resumeTaskId=…)`.
	 * The link exists because a resumed thread is ONE thread of work and a post-hoc reader has no
	 * way to know it otherwise: `t16 ✗ max_turns` followed by `t17 ✓` reads as a failure plus an
	 * unrelated success, so the final report overstates the risk of a clean run. Only the successor
	 * knows who it continued, so the successor records it; `resumedBy` is the mirror written back
	 * onto the predecessor at the same moment (index.ts, dispatch path).
	 */
	resumedFrom?: string;
	/**
	 * Task id that cleanly CONTINUED this task ("closed as t17"). This is what lets completion
	 * separate a dead end from a thread that was picked up: a not-done task with a live `resumedBy`
	 * successor is `closed by resume`, not an open problem. Back-patched through the same disk-fresh
	 * merged write that persists the successor, so a plan.json written by an older version simply
	 * has no link and counts as before (back-compat).
	 */
	resumedBy?: string;
	// telemetry
	peakContextTokens?: number;
	turns?: number;
	usage?: Usage;
	startedAt?: string;
	endedAt?: string;
	/** Executor liveness stamp (ISO); set while the worker runs so the startup recovery scan can distinguish live from crashed executors. */
	heartbeatAt?: string;
	// resolved model/thinking the worker ran on (all optional, back-compat).
	// profile is the resolved profile name; "custom" for dispatches that deviated
	// via explicit model/thinking params.
	profile?: string;
	model?: string;
	thinking?: string | null;
	// worker process identity at spawn, so the startup recovery
	// scan can detect + kill an orphaned worker after a sudden main-process death
	// (all optional, back-compat: old plans without these recover as before).
	pid?: number;
	/** /proc/<pid>/stat field 22 (starttime) at spawn, to defeat PID reuse. */
	pidStartTime?: string;
}

/**
 * The git-derived line counts attributed to one task (`Task.landed`). Produced
 * by `landedFromDelta` from a `TaskFileDelta`'s numstat; sanitized on load
 * (plan-store.ts), so a malformed record from a hand-torn plan.json is dropped
 * rather than trusted.
 */
export interface TaskLanded {
	/** Summed added lines — only over counted paths. */
	added: number;
	/** Summed deleted lines — only over counted paths. */
	deleted: number;
	/** Paths actually counted (the denominator of the `+N −M` sums). */
	files: number;
	/** Counted-attempt paths git would not number (binary); excluded from the sums. */
	unmeasurable?: number;
	/** Paths this task touched that were already dirty at task start: reported, never summed. */
	unattributable?: string[];
}

/**
 * A mid-task steering note that was actually delivered to a running worker
 * (DESIGN.md §7.5). Recorded on the task so a post-hoc reader can tell "the worker
 * did this on its own" from "someone told it to at turn N". `text` is what the sender
 * wrote; the framed text that reached stdin is that plus a `[conductor note, turn N]` /
 * `[operator note, turn N]` label — the label exists because worker output is untrusted
 * text and the input boundary must stay visible.
 */
export interface SteerNote {
	at: string;
	source: "conductor" | "human";
	text: string;
	/** Worker turns consumed when the note was sent (0 if it beat the first turn event). */
	turnAtSend?: number;
	/** Explicit origin flag for filtering/overlay display (a human note, from /plan `n`). */
	human?: boolean;
}

/** Advisory planned task ("Epic sub-task" shape; strings stay back-compat). */
export interface OutlookItem {
	/** Short line: what the task is. */
	title: string;
	/** Intended model profile name. */
	profile?: string;
	/** 1–3 sentences: what this task will do and why. */
	detail?: string;
	/** Optional pre-drafted full mission text (advisory — the conductor adapts it at dispatch). */
	mission?: string;
}

export interface Plan {
	/** <YYYYMMDD-HHMMSS>-<goal slug, ≤3 words> */
	id: string;
	version: number;
	goal: string;
	/** Absolute path of the target repo (worker cwd). */
	repo: string;
	createdAt: string;
	updatedAt: string;
	status: PlanStatus;
	/** Pre-execution review evidence; absent on legacy plans → unrestricted. */
	review?: PlanReview;
	/**
	 * Tier-2 successor: the repo-relative PATH of the revised plan doc the successor starts
	 * from (set when this plan is superseded) — it is `complete_plan`'s `successorPlanFile`,
	 * stored verbatim by `supersedePlan`, NOT a plan id. Rendered as "successor: <path>".
	 */
	supersededBy?: string;
	/** Why the pathway failed (set when this plan is superseded; DESIGN.md §5.5). */
	supersededReason?: string;
	/** Advisory ordered list of intended-but-undispatched tasks (string back-compat | OutlookItem). */
	outlook: Array<string | OutlookItem>;
	/**
	 * Plan-lifetime STANDING RULES (DESIGN.md §6.1, §7.3): execution constraints that apply to
	 * every remaining task of this plan — how to locate an edit, what to tear down before
	 * reporting, which gate to run. Not intent and not scope: the plan doc (human-approved,
	 * drift-gated) owns what the plan is trying to do, and the outlook owns what is left to
	 * dispatch; this field owns how each worker must execute. Workers get its bytes IN the
	 * mission (the doc reaches them as a path only), which is exactly why this layer exists —
	 * a fact learned mid-run has nowhere else to live that a later worker is guaranteed to
	 * read: config is repo-global and static, missions and reports are per-task, and
	 * `steer_worker` reaches only the one live worker. Absent on plans written before the
	 * field existed. Capped: 4096 bytes at the write boundary, 2048 at injection — an
	 * uncapped field here becomes an unreviewed intent channel next to the approved doc.
	 */
	notes?: string;
	/** pi session file that owns this plan (one-active-plan-per-session, §6.4; recovered from disk). */
	ownerSession?: string;
	tasks: Task[];
}

/** A named model profile (DESIGN.md §11): what a worker model runs on + why. */
export interface Profile {
	model: string;
	thinking: string | null;
	description?: string;
	/** Optional per-profile context budget (tokens); precedence: dispatch param > profile > global. */
	contextBudgetTokens?: number;
}

export interface DelegationConfig {
	/** Context budget (usage.totalTokens): hard ceiling for a graceful abort; the wrap-up nudge fires once at 75%. */
	contextBudgetTokens: number;
	/** Worker report cap (instructed in mission + enforced by truncate-and-flag). */
	reportCapBytes: number;
	/** Conductor digest cap. */
	digestCapBytes: number;
	/** Total attached report content per dispatch (default 4× report cap). */
	maxAttachedReportBytes: number;
	/**
	 * Byte cap for the per-plan `cumulative.diff` artifact (working tree vs the plan's
	 * baseline), capped middle-out like reports. Generous on purpose: it exists so a
	 * verification worker can read the whole plan's delta in one file instead of
	 * re-deriving it from git; the stat sidecar records when a cut happened AND, when
	 * it did, which changed paths the elided region may have eaten. Sized at 1 MiB
	 * because a test-heavy plan blows the old 256 KiB default without anyone noticing:
	 * one real 3.6k-insertion plan had ~45% of its diff (README, RELEASING, every test
	 * file but one's tail) silently elided by the 256 KiB cap — a verification artifact
	 * that quietly contains half the delta is worse than none, since the next reader
	 * takes it as complete.
	 */
	cumulativeDiffCapBytes: number;
	/**
	 * Per-worker turn cap (assistant turns). Sized for a multi-step task that also
	 * verifies its own work (~90–130 turns observed for such tasks);
	 * the context budget, not this cap, is what bounds a runaway task's cost, and a
	 * cap hit is no longer fatal — the worker gets `handoffGraceMs` to write a
	 * handoff report first.
	 */
	maxTurns: number;
	/**
	 * How long a worker may keep running after a turn-cap stop, to write its
	 * handoff report (SIGTERM at this delay, SIGKILL +5s). The RPC abort command is
	 * deliberately NOT sent on that path — it would cancel the very turn the report
	 * is written in — so this grace window is the whole deadline.
	 */
	handoffGraceMs: number;
	/** Identical consecutive (toolName+args) calls → warn at this count. */
	loopThresholdWarn: number;
	/** Identical consecutive (toolName+args) calls → abort at this count. */
	loopThresholdAbort: number;
	/** Optional worker model override "provider/id"; null = inherit conductor. */
	model: string | null;
	/** Optional worker thinking level override; null = inherit conductor. */
	thinking: string | null;
	/** Record preSha/dirty state per task (requires a git repo). */
	gitRecord: boolean;
	/** Named model profiles: name → { model, thinking, description }. */
	profiles: Record<string, Profile>;
	/** Default profile used when dispatch_task omits `profile`; undefined = none. */
	defaultProfile?: string;
	/** Pre-execution review gate: hard = dispatch requires approval evidence; advisory = review offered, never blocks; off = no review. */
	reviewGate: "hard" | "advisory" | "off";
	/** Repo-relative dir for rendered plan-of-record docs (no-planFile path); must stay in-cwd. */
	reviewDocDir: string;
	/** Post-approval outlook drift re-opening review: never / explicit (only set_outlook(reReview:true)) / always. */
	reviewReReview: "never" | "explicit" | "always";
	/** Prepend the plan-of-record + prior-reports path block to dispatched missions. */
	planDocPointer: boolean;
}

export const DEFAULT_CONFIG: DelegationConfig = {
	contextBudgetTokens: 131_072,
	reportCapBytes: 8_192,
	digestCapBytes: 1_536,
	maxAttachedReportBytes: 32_768,
	cumulativeDiffCapBytes: 1_048_576,
	maxTurns: 120,
	handoffGraceMs: 45_000,
	loopThresholdWarn: 3,
	loopThresholdAbort: 5,
	model: null,
	thinking: null,
	gitRecord: true,
	profiles: {},
	defaultProfile: undefined,
	reviewGate: "hard",
	reviewDocDir: ".pi/plan-review",
	reviewReReview: "explicit",
	planDocPointer: true,
};

export const IS_TERMINAL_PLAN = (p: Plan) => p.status === "complete" || p.status === "aborted" || p.status === "superseded";

/** Tasks that can be re-run fresh or resumed via dispatch_task(resumeTaskId). */
export const IS_RESUMABLE_TASK = (t: Task) =>
	t.status === "failed" || t.status === "interrupted" || t.status === "cancelled" || (t.status === "done" && (!!t.overBudget || !!t.overTurns));
