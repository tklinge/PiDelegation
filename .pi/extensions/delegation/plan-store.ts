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
import type { Plan, Task, TaskLanded, OutlookItem, PlanReview } from "./types.ts";
import { IS_TERMINAL_PLAN } from "./types.ts";
import { loadConfig } from "./config.ts";
import { changedFilesSummary, landedSummary, extractReport, gitChangedSinceSha, isPidAlive, killProcessLadder, readProcStartTime, recordGitState, runGit } from "./worker.ts";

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

/**
 * The plan-dir copy of the doc bytes the review approval bound (`approved-doc.md`).
 * Read by NOTHING that decides anything: it is the baseline the drift classifier diffs
 * against so the block message can say what changed (DESIGN.md §5.5, §12.10). It is NOT
 * the doc of record (`plan.review.file` — see `reviewDocAbs` in index.ts) and NOT the
 * worker-facing `plan.md` mirror; it must never be hashed as an approval input or offered
 * as a fallback when the doc of record is missing.
 */
export function approvedDocPath(planId: string): string {
	return path.join(planDir(planId), "approved-doc.md");
}

/**
 * The plan's durable ARTIFACT directory (`DESIGN.md` §7.4): worker output that is
 * not a report (findings files, harnesses, generated data) — outside the repo, so
 * never in `cumulative.diff`, and durable (unlike `/tmp`). Per-task subdir: `artifactDir()`.
 * Scout copies land as `artifacts/scout-<n>-<slug>-<scratch-plan-id>/` (no task id — a scout
 * is not a task; the plan-id suffix is what makes the name collision-proof, §7.4).
 */
export function artifactsDir(planId: string): string {
	return path.join(planDir(planId), "artifacts");
}

export function artifactDir(planId: string, taskId: string): string {
	return path.join(artifactsDir(planId), taskId);
}

/**
 * Create the plan's `artifacts/` PARENT dir with the same 0700 treatment as its
 * per-task subdirs (`ensureTaskDir`): mkdir's mode is umask-masked and recursive
 * creation leaves intermediate dirs at the ambient default (0775 observed), so chmod
 * explicitly, best-effort. Called from `ensureTaskDir` and the scout-copy path so no
 * creator of an artifact dir can land a 0775 parent by accident.
 */
export function ensureArtifactsDir(planId: string): string {
	const dir = artifactsDir(planId);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		fs.chmodSync(dir, 0o700); // explicit: mkdir's mode is umask-masked
	} catch {
		/* best-effort */
	}
	return dir;
}

/** Max entries the artifact listing shows per dir (writing is uncapped; LISTING is capped). */
export const ARTIFACT_LISTING_CAP = 20;

export interface DirListing {
	/** `bytes` is null for subdirectories (shown as `name/`). */
	entries: { name: string; bytes: number | null }[];
	/** Total entries in the dir (>= entries.length when the listing was capped). */
	total: number;
}

/**
 * Depth-1 listing of a dir for ARTIFACT REPORTING: entry names + file sizes from
 * `stat` only — the engine never reads artifact CONTENTS (no new trust surface;
 * `verifyTaskFilePath` stays scoped to report/session). null when unreadable.
 */
export function listDirListing(dir: string, cap = ARTIFACT_LISTING_CAP): DirListing | null {
	let names: string[];
	try {
		names = fs.readdirSync(dir).sort();
	} catch {
		return null;
	}
	const entries: { name: string; bytes: number | null }[] = [];
	for (const name of names.slice(0, cap)) {
		try {
			const st = fs.statSync(path.join(dir, name));
			entries.push(st.isDirectory() ? { name: `${name}/`, bytes: null } : { name, bytes: st.size });
		} catch {
			entries.push({ name, bytes: null }); // vanished between readdir and stat: name only
		}
	}
	return { entries, total: names.length };
}

/** Render a listing as `name (N B)` entries + a `… N more` marker when capped. */
export function formatDirListing(l: DirListing): string {
	const shown = l.entries.map((e) => (e.bytes == null ? e.name : `${e.name} (${e.bytes} B)`));
	if (l.total > l.entries.length) shown.push(`… ${l.total - l.entries.length} more`);
	return shown.join(", ");
}

// ---------------------------------------------------------------- ids

export function newPlanId(goal: string): string {
	const now = new Date();
	const pad = (n: number) => String(n).padStart(2, "0");
	const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` + `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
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
 * The file is always 0600 (explicit, umask-independent — DESIGN.md §5.4).
 */
export function atomicWrite(file: string, data: string): void {
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
	fs.writeFileSync(tmp, data, { encoding: "utf8" });
	fs.chmodSync(tmp, 0o600);
	fs.renameSync(tmp, file);
}

/**
 * Write a plan-owned file 0600, umask-independent: mode at creation plus
 * a best-effort chmod for pre-existing files. For crash-safety (rename over
 * the target) use atomicWrite instead.
 */
export function writePrivateFile(file: string, data: string): void {
	fs.writeFileSync(file, data, { encoding: "utf8", mode: 0o600 });
	try {
		fs.chmodSync(file, 0o600);
	} catch {
		/* best-effort */
	}
}

/**
 * Path trust boundary: a task's stored sessionPath/reportPath
 * is disk-controlled content (plan.json) and is NEVER used as an arbitrary
 * filesystem path. `stored === undefined` → the re-derived standard layout
 * (DESIGN §6.3: <plansRoot>/<planId>/tasks/<taskId>/…). A stored value is
 * usable only when it resolves under this plan's directory — the standard
 * layout, or the resume shape (a task reusing another task's session file
 * within the same plan, DESIGN §5.3). Anything else → null: the caller must
 * REFUSE (never read/write/truncate a file outside the plan dir).
 */
export function verifyTaskFilePath(planId: string, taskId: string, stored: string | undefined, kind: "session" | "report"): string | null {
	const derived = kind === "session" ? sessionPath(planId, taskId) : reportPath(planId, taskId);
	if (typeof stored !== "string" || stored.length === 0) return derived;
	const resolved = path.resolve(stored);
	const root = planDir(planId);
	return resolved.startsWith(root + path.sep) ? resolved : null;
}

/** Defensively normalize the optional review-evidence block (malformed → dropped). */
function parseReviewField(v: unknown): PlanReview | undefined {
	if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
	const r = v as Record<string, unknown>;
	const status = r.status === "approved" ? "approved" : r.status === "pending" ? "pending" : undefined;
	if (!status) return undefined;
	if (typeof r.file !== "string" || !r.file.trim()) return undefined;
	if (typeof r.reviewedVersion !== "number" || !Number.isFinite(r.reviewedVersion)) return undefined;
	const out: PlanReview = { status, file: r.file.trim(), reviewedVersion: r.reviewedVersion };
	const source = r.source === "manual" ? "manual" : undefined;
	if (source) out.source = source;
	if (typeof r.contentHash === "string" && r.contentHash) out.contentHash = r.contentHash;
	if (typeof r.approvedAt === "string" && r.approvedAt) out.approvedAt = r.approvedAt;
	if (typeof r.feedback === "string" && r.feedback) out.feedback = r.feedback;
	// drift-classification baseline (types.ts `approvedBytesPath`): a path string, optional, and
	// an older plan.json simply lacks it. Malformed → dropped, which degrades the drift message
	// to "no detail available" — it can never change what the gate blocks on.
	if (typeof r.approvedBytesPath === "string" && r.approvedBytesPath.trim()) out.approvedBytesPath = r.approvedBytesPath.trim();
	return out;
}

/**
 * Defensively normalize the optional `landed` block (malformed → dropped).
 * The sums are arithmetic a human may act on, so a partially-torn object is not
 * trusted: all three required numerics must be finite non-negative numbers, and
 * the `unattributable` list keeps only its string entries. Absent on plans
 * written before the field existed → stays absent.
 */
function parseLandedField(v: unknown): TaskLanded | undefined {
	if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
	const l = v as Record<string, unknown>;
	const num = (x: unknown) => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? x : undefined);
	const added = num(l.added);
	const deleted = num(l.deleted);
	const files = num(l.files);
	if (added === undefined || deleted === undefined || files === undefined) return undefined;
	const out: TaskLanded = { added, deleted, files };
	const unmeasurable = num(l.unmeasurable);
	if (unmeasurable !== undefined) out.unmeasurable = unmeasurable;
	if (Array.isArray(l.unattributable)) {
		const paths = l.unattributable.filter((p): p is string => typeof p === "string" && p.trim() !== "");
		if (paths.length > 0) out.unattributable = paths;
	}
	return out;
}

/**
 * Read + parse a plan.json. Returns null when missing or malformed.
 * A passing file is minimum-shape normalized: torn/hand-torn field-level
 * holes (missing outlook, null/absent task fields, missing numerics, junk
 * array entries) are repaired so plan_status/complete_plan degrade gracefully
 * instead of throwing in result formatting. The id + tasks
 * validation is the hard gate; this is not a schema validator.
 */
export function loadPlan(planId: string): Plan | null {
	try {
		const raw = fs.readFileSync(planJsonPath(planId), "utf8");
		const parsed = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || !parsed.id || !Array.isArray(parsed.tasks)) return null;
		// plan-level minimum shape
		parsed.outlook = Array.isArray(parsed.outlook) ? parsed.outlook.filter((x: unknown) => typeof x === "string" || (x !== null && typeof x === "object")) : [];
		if (typeof parsed.goal !== "string") parsed.goal = "";
		if (typeof parsed.repo !== "string") parsed.repo = "";
		if (parsed.status !== "active" && parsed.status !== "complete" && parsed.status !== "aborted" && parsed.status !== "superseded") parsed.status = "active";
		if (typeof parsed.supersededBy !== "string") parsed.supersededBy = undefined;
		if (typeof parsed.supersededReason !== "string") parsed.supersededReason = undefined;
		// standing rules (types.ts `notes`): optional, so a plan written before the field existed
		// loads untouched; a non-string (hand-torn/corrupt) or whitespace-only value is dropped
		// rather than injected into every later mission.
		if (!(typeof parsed.notes === "string" && parsed.notes.trim())) parsed.notes = undefined;
		parsed.review = parseReviewField(parsed.review);
		if (!Number.isFinite(parsed.version)) parsed.version = 1;
		if (typeof parsed.createdAt !== "string") parsed.createdAt = new Date(0).toISOString();
		if (typeof parsed.updatedAt !== "string") parsed.updatedAt = new Date(0).toISOString();
		// task-level minimum shape (entries without a string id are unaddressable → dropped)
		const TASK_STATUSES = ["running", "done", "failed", "cancelled", "interrupted"] as const;
		// `parsed` is the untyped JSON.parse result, so chaining straight off it
		// leaves the callbacks implicitly any; route through a typed local so the
		// guard's predicate actually reaches the map callback.
		const rawTasks: unknown[] = parsed.tasks; // Array.isArray-guarded above
		parsed.tasks = rawTasks
			// Only the `id` is checked here; the map below normalizes every other
			// field to the Task minimum shape, and the function returns
			// `parsed as Plan` — same assertion, now stated once, on the guard.
			.filter((t: unknown): t is Task => t !== null && typeof t === "object" && typeof (t as Task).id === "string")
			.map((t) => {
				if (typeof t.title !== "string") t.title = "";
				if (typeof t.mission !== "string") t.mission = "";
				if (!Array.isArray(t.attachedReports)) t.attachedReports = [];
				if (!TASK_STATUSES.includes(t.status as (typeof TASK_STATUSES)[number])) t.status = "interrupted";
				if (t.failureReason !== null && typeof t.failureReason !== "string") t.failureReason = null;
				if (typeof t.peakContextTokens !== "number") t.peakContextTokens = undefined;
				if (typeof t.turns !== "number") t.turns = undefined;
				if (t.usage !== null && typeof t.usage !== "object") t.usage = undefined;
				// git-derived landed facts: optional (absent on older plans), malformed → dropped
				t.landed = parseLandedField(t.landed);
				// resume back-link (types.ts `resumedFrom`/`resumedBy`): optional, so a plan written
				// before the field existed loads untouched; a non-string (hand-torn/corrupt) value is
				// dropped rather than trusted — completion accounting dereferences these ids.
				if (typeof t.resumedFrom !== "string" || !t.resumedFrom) t.resumedFrom = undefined;
				if (typeof t.resumedBy !== "string" || !t.resumedBy) t.resumedBy = undefined;
				return t;
			});
		return parsed as Plan;
	} catch {
		return null;
	}
}

/**
 * Persist a plan atomically. Stamps updatedAt. Never throws for I/O on a
 * healthy disk; callers may still catch for genuinely broken systems.
 * Re-asserts the plan dir's 0700 so pre-existing (world-readable) plans
 * self-heal on their first write after an upgrade.
 */
export function savePlan(plan: Plan): void {
	const json = JSON.stringify(plan, null, 2) + "\n";
	atomicWrite(planJsonPath(plan.id), json);
	try {
		fs.chmodSync(planDir(plan.id), 0o700);
	} catch {
		/* best-effort */
	}
}

/**
 * Disk-fresh read-merge-write for a single plan: reload the plan from disk,
 * apply `patch` to the FRESH copy, persist it, and return the saved plan
 * (null when the plan is missing/corrupt on disk — callers keep their legacy
 * snapshot behavior in that case).
 *
 * Why: pi executes the sibling tool calls of one assistant message in PARALLEL
 * (Promise.all over toolUseBlocks in pi-coding-agent). A tool handler that
 * writes back the snapshot it loaded at entry clobbers a concurrent sibling
 * write whenever the interleaving is entry-load(A) → entry-load(B) → save(A) →
 * save(B). Merging against the current on-disk state at write time makes
 * concurrent tool-side writes merge instead of clobber. The load→patch→save
 * sequence is fully synchronous (no await), so it is atomic with respect to
 * pi's single-threaded tool execution.
 */
export function savePlanMerged(planId: string, patch: (plan: Plan) => void): Plan | null {
	const fresh = loadPlan(planId);
	if (!fresh) return null;
	patch(fresh);
	savePlan(fresh);
	return fresh;
}

export function ensureTaskDir(planId: string, taskId: string): void {
	const dir = taskDir(planId, taskId);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		fs.chmodSync(dir, 0o700); // explicit: mkdir's mode is umask-masked
	} catch {
		/* best-effort */
	}
	// the task's durable artifact dir (§7.4) is created with it, so the mission can
	// name a path that exists before the worker starts (the 0700 parent first, so the
	// recursive creation below never lands an ambient-mode `artifacts/` dir)
	ensureArtifactsDir(planId);
	const adir = artifactDir(planId, taskId);
	fs.mkdirSync(adir, { recursive: true, mode: 0o700 });
	try {
		fs.chmodSync(adir, 0o700);
	} catch {
		/* best-effort */
	}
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

/**
 * Normalize whatever the conductor passed into stored `OutlookItem` objects. The tool
 * schema used to be `Union([String, Object])`; a union
 * whose object branch is invisible in the rendered prompt means a model that guesses
 * the string form also loses `detail`/`mission` silently — which is what happened in
 * practice: almost every outlook item carried only `title`, so the
 * plan-of-record doc never held the written intent a human was asked to approve.
 *
 * The schema now lists the OBJECT form only (all four fields visible to the model);
 * bare strings are still accepted and normalized here, because pi does not
 * schema-validate tool args and plan files written before this change contain them.
 * Trimmed; blank items and blank optional fields dropped rather than stored as noise.
 */
export function normalizeOutlook(items: Array<string | OutlookItem> | unknown): OutlookItem[] {
	const out: OutlookItem[] = [];
	if (!Array.isArray(items)) return out;
	for (const raw of items) {
		if (typeof raw === "string") {
			const title = raw.trim();
			if (title) out.push({ title });
			continue;
		}
		if (!raw || typeof raw !== "object") continue;
		const src = raw as Partial<OutlookItem>;
		const title = typeof src.title === "string" ? src.title.trim() : "";
		if (!title) continue;
		const item: OutlookItem = { title };
		for (const key of ["profile", "detail", "mission"] as const) {
			const v = typeof src[key] === "string" ? (src[key] as string).trim() : "";
			if (v) item[key] = v;
		}
		out.push(item);
	}
	return out;
}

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
		outlook: normalizeOutlook(outlook),
		ownerSession: ownerSession ?? undefined,
		tasks: [],
	};
	if (fs.existsSync(planJsonPath(plan.id))) {
		throw new Error(`plan already exists: ${plan.id}`);
	}
	fs.mkdirSync(planDir(plan.id), { recursive: true, mode: 0o700 });
	try {
		fs.chmodSync(planDir(plan.id), 0o700); // explicit: mkdir's mode is umask-masked
	} catch {
		/* best-effort */
	}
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
	return updatePlan(plan, { outlook: normalizeOutlook(titles) });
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
 * before stamping "interrupted" the scan also kills
 * an orphaned worker (DESIGN.md §5.4) — a task whose recorded pid is alive AND whose /proc
 * starttime matches the recorded one (a fresh heartbeat already `continue`s
 * above, so a live same-starttime pid is by definition orphaned; absent pid
 * or starttime mismatch → no kill, back-compat); it backfills a partial
 * report + digest from the worker session, and backfills git state so the
 * next dispatch's WORKING STATE preamble is complete after a power loss.
 * onOrphanKilled is invoked once per killed orphan (notify the user).
 */
export function recoverStalePlans(nowMs = Date.now(), graceMs = RECOVERY_GRACE_MS, onOrphanKilled?: (info: { planId: string; taskId: string; pid: number }) => void): Plan[] {
	const changed: Plan[] = [];
	for (const plan of listRecoverablePlans()) {
		let dirty = false;
		for (const task of plan.tasks) {
			if (task.status !== "running") continue;
			const heartbeatAt = task.heartbeatAt;
			let stale = !heartbeatAt;
			if (heartbeatAt) {
				const age = nowMs - Date.parse(heartbeatAt);
				stale = !Number.isFinite(age) || age > graceMs;
			}
			if (!stale) continue;
			// orphan-kill — only when we have a recorded pid and its
			// starttime matches (defeats PID reuse). Fresh heartbeats `continue`
			// above, so a legitimately live worker (another live window) is never
			// touched — the liveness guarantee for other live windows is preserved.
			if (typeof task.pid === "number") {
				const alive = isPidAlive(task.pid);
				const curStart = alive ? readProcStartTime(task.pid) : null;
				const sameProc = alive && typeof task.pidStartTime === "string" && curStart !== null && curStart === task.pidStartTime;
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
 * after stamping a task "interrupted", recover what the
 * sudden death would otherwise have lost — the last assistant text from
 * the worker session becomes a partial report.md + digest, same shape as the
 * guard-abort partial reports; plus a fresh git snapshot (postSha/dirtyAfter/
 * changedFiles vs preSha) so WORKING STATE preambles are complete. Never throws.
 */
function backfillInterruptedTask(plan: Plan, task: Task): void {
	try {
		const cfg = loadConfig(plan.repo);
		// partial-report backfill — the recorded sessionPath is verified
		// against the plan dir first (a corrupt plan.json must never point the
		// recovery scan at a file outside the plan dir)
		const sess = verifyTaskFilePath(plan.id, task.id, task.sessionPath, "session");
		if (sess && fs.existsSync(sess)) {
			const text = readLastAssistantText(sess);
			if (text.trim()) {
				ensureTaskDir(plan.id, task.id);
				const rp = reportPath(plan.id, task.id);
				writePrivateFile(rp, text + "\n\n<!-- failure: interrupted (partial, recovered on restart) -->\n");
				const { digest, digestDerived } = extractReport(text, cfg);
				task.reportPath = rp;
				task.digest = digest;
				task.digestDerived = digestDerived || undefined;
			}
		}
		// git-state backfill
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
 * sanitize a worker session file after an interruption.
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
		const ok =
			line.trim() === "" ||
			(() => {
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
		// verify against the plan dir — a corrupt recorded path is skipped,
		// never read
		const rp = verifyTaskFilePath(plan.id, t.id, t.reportPath, "report");
		if (rp === null) continue;
		let raw = "";
		try {
			raw = fs.readFileSync(rp, "utf8");
		} catch {
			continue;
		}
		const lines = openIssuesInReport(raw);
		if (lines.length > 0) out.push({ taskId: t.id, lines });
	}
	return out;
}

/**
 * Parse the caveats section of one report (matching "## Caveats / could not
 * verify" or bare "## Caveats", at any heading level 1-6, case-tolerant on the
 * first letter; excluding "None" answers and empty sections). Returns [] when
 * absent — which is the NORMAL case for reports written before the section
 * existed, so callers must degrade to "None", never crash.
 *
 * Kept deliberately parallel to openIssuesInReport: same heading-regex shape,
 * same bullet filter, same "None" handling. The two sections are the pair of
 * honesty sections, and the aggregation rules must not drift apart.
 */
export function caveatsInReport(raw: string): string[] {
	const start = raw.search(/^#{1,6}[ \t]+[Cc]aveats(?:[ \t]*\/[ \t]*could not verify)?[ \t]*\r?\n/m);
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
 * Aggregate the "## Caveats / could not verify" sections of all task reports
 * (excluding "None" answers and empty sections). Same plan-dir path-trust
 * boundary as aggregateOpenIssues: a corrupt recorded path is skipped, never read.
 */
export function aggregateCaveats(plan: Plan): { taskId: string; lines: string[] }[] {
	const out: { taskId: string; lines: string[] }[] = [];
	for (const t of plan.tasks) {
		if (!t.reportPath) continue;
		const rp = verifyTaskFilePath(plan.id, t.id, t.reportPath, "report");
		if (rp === null) continue;
		let raw = "";
		try {
			raw = fs.readFileSync(rp, "utf8");
		} catch {
			continue;
		}
		const lines = caveatsInReport(raw);
		if (lines.length > 0) out.push({ taskId: t.id, lines });
	}
	return out;
}

/**
 * Resume back-link resolution (types.ts `resumedBy`). Returns the successor's id when this
 * not-done task was CLEANLY continued — it has `resumedBy` AND that task exists in the plan —
 * otherwise null (a dangling id is treated as open, so the link can only ever REDUCE the
 * open count when it is real).
 *
 * Why the chain is never followed: a successor that itself died is counted as open on its own
 * row, so following the chain would either double-count or hide a genuine dead end. One link,
 * evaluated per task, is the whole rule (DESIGN.md §8.1).
 */
export function resumedInto(t: Task, plan: Plan): string | null {
	if (!t.resumedBy) return null;
	return plan.tasks.some((x) => x.id === t.resumedBy) ? t.resumedBy : null;
}

/**
 * The outlook↔`tN` map (DESIGN.md §6.1). Two namespaces exist: the plan doc/outlook use
 * editorial titles, the engine assigns ids in DISPATCH order, and after any Tier-1 scope change
 * they diverge. This is the read-only bridge — computed, never persisted, and never written into
 * the plan-of-record doc (whose hash is the review gate's anchor). Matching is TIERED because the
 * conductor re-titles at dispatch: an exact normalized title, else mission-text overlap, else a
 * thresholded token containment (both non-exact tiers are marked `nearest` and render
 * `(nearest match?)`), else unmapped; outlook items no task consumed are returned separately
 * because THAT is the direction a conductor actually needs.
 *
 * The tiers exist in this order for an observed reason: a live 10-task run mapped only 6 of its
 * tasks, every miss a re-title at dispatch (`the outlook→task map` vs `outlook→task map`, word
 * order swapped, one word added). A bridge that answers `—` for those and then calls the item
 * "no task yet" is worse than no bridge — it is confidently wrong, and the conductor acts on it.
 *
 * Matching is NON-EXCLUSIVE (two tasks may map to one item, which is what a resume chain is), so
 * the "never steal an exact match" ordering is PER TASK, not per plan: within one task, exact
 * beats mission beats fuzz. A cross-task version of that guard was tried and removed — it
 * mis-marked resumed successors, which legitimately fuzzy-match the item their predecessor matched exactly.
 */
export interface OutlookTaskMap {
	/** One entry per task, in task order. `outlook` null = no plausible outlook item. */
	tasks: { taskId: string; outlook: string | null; nearest: boolean; via: OutlookMatchVia }[];
	/** Rendered outlook items no task matched (the unconsumed remainder). */
	unconsumed: string[];
}

/** Which tier produced a mapping. `exact` = normalized title equality; `mission` = mission-text
 * overlap (the conductor is told to reuse/adapt the pre-drafted mission, so this is the strongest
 * signal after an exact title); `title` = thresholded token containment. Rendered tiers are only
 * exact / nearest / none — `mission` and `title` both render `(nearest match?)`; `via` exists for
 * tests and diagnostics, never for output. */
export type OutlookMatchVia = "exact" | "mission" | "title" | null;

/** Bare articles: the only words title normalization drops, because `the X` and `X` are the same
 * title to a human and this exact difference broke a real map. */
const TITLE_STOP = new Set(["the", "a", "an"]);
/** Mission prose carries ordinary English, so its comparison drops a wider function-word set —
 * otherwise containment is dominated by shared stopwords and every pair looks alike. */
const MISSION_STOP = new Set([
	...TITLE_STOP,
	"and",
	"or",
	"to",
	"of",
	"in",
	"on",
	"for",
	"with",
	"by",
	"at",
	"as",
	"is",
	"are",
	"be",
	"it",
	"its",
	"that",
	"this",
	"from",
	"do",
	"not",
	"so",
	"than",
	"into",
	"their",
	"they",
]);
/** Title fuzz: token containment (shared / smaller side) over this, with at least this many shared
 * tokens. 2 shared is the floor because a real plan has short titles sharing one domain word
 * ("plan", "docs") and one shared word is not a mapping. */
const TITLE_FUZZ_RATIO = 0.75;
const TITLE_FUZZ_MIN_SHARED = 2;
/** Mission overlap: shared distinctive tokens, their containment ratio, and the floor on the
 * smaller mission's size under which mission text is too thin to mean anything ("verify, do not
 * fix" overlaps everything and proves nothing). */
const MISSION_MIN_SHARED = 6;
const MISSION_MIN_RATIO = 0.6;
const MISSION_MIN_TOKENS = 8;

function titleTokens(s: string): string[] {
	return s
		.toLowerCase()
		.replace(/[^a-z0-9 ]+/g, " ")
		.split(" ")
		.filter((w) => w !== "" && !TITLE_STOP.has(w));
}

function missionTokens(s: string): string[] {
	return s
		.toLowerCase()
		.replace(/[^a-z0-9 ]+/g, " ")
		.split(" ")
		.filter((w) => w !== "" && !MISSION_STOP.has(w));
}

/** Shared distinct tokens, and their ratio over the SMALLER distinct-token side — containment, not
 * Jaccard: a re-title that adds words (`+ CHANGELOG rollup`) keeps the task's tokens inside the
 * item's and should still read as the same thing. */
function tokenContainment(a: string[], b: string[]): { shared: number; ratio: number } {
	const setA = new Set(a);
	const setB = new Set(b);
	let shared = 0;
	for (const w of setA) if (setB.has(w)) shared++;
	const denom = Math.min(setA.size, setB.size);
	return { shared, ratio: denom === 0 ? 0 : shared / denom };
}

/** Mission-text link between an outlook item's pre-drafted mission and the mission actually
 * dispatched. Either signal suffices: a contiguous shared run of distinctive words (reuse, adapted
 * wording around it), or high containment over the distinctive vocabulary. */
function missionsLink(itemMission: string, taskMission: string): boolean {
	const a = missionTokens(itemMission);
	const b = missionTokens(taskMission);
	if (a.length < MISSION_MIN_TOKENS || b.length < MISSION_MIN_TOKENS) return false;
	const [shortT, longT] = a.length <= b.length ? [a, b] : [b, a];
	const run = shortT.slice(0, Math.min(10, shortT.length));
	if (run.length >= 6 && ` ${longT.join(" ")} `.includes(` ${run.join(" ")} `)) return true;
	const { shared, ratio } = tokenContainment(a, b);
	return shared >= MISSION_MIN_SHARED && ratio >= MISSION_MIN_RATIO;
}

export function outlookTaskMap(plan: Plan): OutlookTaskMap {
	const items: { title: string; mission: string | null }[] = [];
	for (const it of plan.outlook) {
		const title = typeof it === "string" ? it : it.title;
		if (title.trim() === "") continue;
		const mission = typeof it === "string" ? null : typeof it.mission === "string" && it.mission.trim() !== "" ? it.mission : null;
		items.push({ title, mission });
	}
	const consumed = new Set<number>();
	const tasks: OutlookTaskMap["tasks"] = [];
	for (const t of plan.tasks) {
		const tt = titleTokens(t.title);
		let idx = -1;
		let via: OutlookMatchVia = null;
		// 1. exact, after normalization (casefold, punctuation/arrows, bare articles)
		if (tt.length > 0) {
			const key = tt.join(" ");
			idx = items.findIndex((o) => titleTokens(o.title).join(" ") === key);
			if (idx >= 0) via = "exact";
		}
		// 2. mission overlap — ahead of title fuzz, because a re-title is routine and a rewritten
		// mission is not (the protocol asks the conductor to reuse/adapt the pre-drafted one)
		const taskMission = typeof t.mission === "string" ? t.mission : "";
		if (idx === -1 && taskMission.trim() !== "") {
			let best = -1;
			let bestScore = { shared: 0, ratio: 0 };
			items.forEach((o, i) => {
				if (o.mission === null || !missionsLink(o.mission, taskMission)) return;
				const s = tokenContainment(missionTokens(o.mission), missionTokens(taskMission));
				if (best === -1 || s.shared > bestScore.shared) {
					best = i;
					bestScore = s;
				}
			});
			if (best >= 0) {
				idx = best;
				via = "mission";
			}
		}
		// 3. title fuzz, best candidate wins (ties keep outlook order); still `nearest`, so it is
		// always visibly a guess
		if (idx === -1 && tt.length > 1) {
			let best = -1;
			let bestScore = { shared: 0, ratio: 0 };
			items.forEach((o, i) => {
				const s = tokenContainment(tt, titleTokens(o.title));
				if (s.ratio < TITLE_FUZZ_RATIO || s.shared < TITLE_FUZZ_MIN_SHARED) return;
				// a tied guess prefers an item no task has claimed yet, so a resumed successor does
				// not quietly take its predecessor's item when another candidate fits as well
				if (best === -1 || s.shared > bestScore.shared || (s.shared === bestScore.shared && consumed.has(best) && !consumed.has(i))) {
					best = i;
					bestScore = s;
				}
			});
			if (best >= 0) {
				idx = best;
				via = "title";
			}
		}
		if (idx >= 0) consumed.add(idx);
		const hit = idx >= 0 ? items[idx] : undefined;
		tasks.push({ taskId: t.id, outlook: hit ? hit.title : null, nearest: via !== null && via !== "exact", via });
	}
	return { tasks, unconsumed: items.filter((_, i) => !consumed.has(i)).map((o) => o.title) };
}

/** Compact one-line-per-pair rendering of outlookTaskMap (shared by plan_status and final-report.md). */
export function outlookTaskMapLines(plan: Plan, indent = "  "): string[] {
	const m = outlookTaskMap(plan);
	const lines: string[] = [];
	for (const e of m.tasks) lines.push(`${indent}${e.taskId} ${e.outlook === null ? "—" : `${e.outlook}${e.nearest ? " (nearest match?)" : ""}`}`);
	for (const o of m.unconsumed) lines.push(`${indent}— ${o} (no task yet)`);
	if (lines.length === 0) lines.push(`${indent}(no outlook items, no tasks)`);
	return lines;
}

/** Build final-report.md content (DESIGN.md §8.1). */
export function buildFinalReport(plan: Plan, summary: string, opts?: { supersededReason?: string; successorPlanFile?: string }): string {
	const lines: string[] = [];
	lines.push(`# Final report — ${plan.id}`);
	lines.push("");
	lines.push(`**Goal:** ${plan.goal}`);
	lines.push(`**Repo:** ${plan.repo}`);
	lines.push(`**Completed:** ${new Date().toISOString()}`);
	lines.push("");
	if (opts?.supersededReason) {
		// Tier 2 (DESIGN.md §5.5): the plan did NOT complete its goal — the header
		// section records why the pathway failed and what the successor carries over.
		lines.push(`## Superseded — ${opts.supersededReason}`);
		lines.push("");
		lines.push("This plan was superseded: the planned approach was found infeasible, so it did not complete its goal. What was done and what the successor should carry over:");
		lines.push("");
		lines.push(summary.trim());
		if (opts.successorPlanFile) {
			lines.push("");
			lines.push(`Successor plan file: ${opts.successorPlanFile}`);
		}
		lines.push("");
	}
	lines.push("## Summary");
	lines.push(summary.trim());
	lines.push("");
	// Standing rules (types.ts `notes`, §6.1/§7.3): the durable record of what EVERY worker of
	// this plan was told on top of its mission — one of the two reasons the field exists (the
	// other is the mission injection itself). Printed only when set, so a plan that never used
	// the feature renders exactly as it did before. The text is shown in full here: this file is
	// the audit trail, not a prompt, so it is the one place the 2 KiB injection cap does NOT
	// apply (the byte count tells a reader the mission copy was shorter).
	if (plan.notes?.trim()) {
		const n = plan.notes.trim();
		lines.push("## Standing rules");
		lines.push(`Set during the plan (${Buffer.byteLength(n, "utf8")} bytes); every dispatched task's mission carried them above its MISSION, capped at 2048 bytes.`);
		lines.push("");
		lines.push(n);
		lines.push("");
	}
	lines.push("## Tasks");
	// verify convention (DESIGN.md §7.4): show both directions — which task a task
	// checked, and who checked each task — so the report answers "was this verified?"
	const verifiedBy = new Map<string, string[]>();
	for (const t of plan.tasks) {
		if (!t.verifies) continue;
		const arr = verifiedBy.get(t.verifies) ?? [];
		arr.push(t.id);
		verifiedBy.set(t.verifies, arr);
	}
	for (const t of plan.tasks) {
		const icon = t.status === "done" ? "✓" : t.status === "cancelled" ? "↷" : "✗";
		lines.push(`### ${t.id} ${icon} ${t.title}`);
		const meta = [
			t.status,
			t.failureReason ? `failure: ${t.failureReason}` : null,
			t.turns != null ? `turns ${t.turns}` : null,
			// which profile/model/thinking ran where (post-hoc analysis)
			t.profile ? `profile ${t.profile}` : null,
			t.model ? `model ${t.model}` : null,
			t.profile ? (t.thinking != null ? `thinking ${t.thinking}` : "no-thinking") : null,
			t.peakContextTokens ? `ctx peak ${t.peakContextTokens}` : null,
			// git-derived line counts, not the worker's claim (DESIGN.md §10 tier A)
			t.landed ? landedSummary(t, true) : null,
			t.overBudget ? "⚠ over-budget" : null, // graceful-finish: done above the hard ceiling
			t.reportMissing ? "⚠ no-report (cut off)" : null, // cap stop with no report at all
			handoffLabel(t.handoffMs, t.reportMissing),
			t.verifies ? `verifies ${t.verifies}` : null,
			verifiedBy.get(t.id)?.length ? `verified by ${verifiedBy.get(t.id)?.join(", ")}` : null,
			// resume back-link: the arrow reads as "this thread continued as tN", which is what
			// makes a failed predecessor and its done successor one thread of work
			t.resumedBy ? `→ resumed by ${t.resumedBy}` : null,
			t.resumedFrom ? `resumes ${t.resumedFrom}` : null,
			t.steerings?.length ? `steered ×${t.steerings.length} (${t.steerings.map((n) => `${n.source}@t${n.turnAtSend ?? "?"}`).join(", ")})` : null, // content-based delta, qualified when the baseline was already dirty
			changedFilesSummary(t) !== "none" ? `files: ${changedFilesSummary(t)}` : null,
			durationLabel(t),
			t.reportPath ? `report: ${t.reportPath}` : null,
		]
			.filter(Boolean)
			.join(" · ");
		lines.push(`_${meta}_`);
		if (t.digest) lines.push(t.digest);
		lines.push("");
	}
	// The editorial outlook and the engine's `tN` ids are two namespaces; the mapping is
	// printed here so nobody has to hold the bridge in their head (or in commit messages).
	// Read-only: nothing is written back to the plan doc, whose hash is the review gate.
	lines.push("## Outlook → tasks");
	if (plan.outlook.length === 0) {
		lines.push("No outlook items — nothing to map.");
	} else {
		lines.push(...outlookTaskMapLines(plan, "- "));
		lines.push(
			"Task ids are assigned in dispatch order; the left column is the task, the right the outlook item it came from (`—` = no outlook match, `(nearest match?)` = best-effort match on shared mission or title wording).",
		);
	}
	lines.push("");
	lines.push("## Caveats / could not verify");
	// "What is weak" printed directly ABOVE "what needs a decision", so a reader of
	// final-report.md meets the uncertainty at the same moment they meet the open
	// questions. Older reports have no such section — aggregateCaveats returns []
	// for them and this prints "None".
	const caveats = aggregateCaveats(plan);
	if (caveats.length === 0) lines.push("None");
	for (const c of caveats) {
		for (const line of c.lines) lines.push(`- [${c.taskId}] ${line.replace(/^[-*][ \t]*/, "")}`);
	}
	lines.push("");
	lines.push("## Open Issues / Needs Decision");
	const issues = aggregateOpenIssues(plan);
	if (issues.length === 0) lines.push("None");
	for (const issue of issues) {
		for (const line of issue.lines) lines.push(`- [${issue.taskId}] ${line.replace(/^[-*][ \t]*/, "")}`);
	}
	lines.push("");
	lines.push("## Cumulative diff artifact");
	const cumulativeDiff = path.join(planDir(plan.id), "cumulative.diff");
	if (fs.existsSync(cumulativeDiff)) {
		lines.push(`\`${cumulativeDiff}\` — the whole plan's working-tree delta vs its baseline (\`cumulative.stat.txt\`: stat, baseline sha, untracked paths, truncation).`);
	} else {
		lines.push("Not written (no git baseline, or gitRecord off).");
	}
	lines.push("");
	// Durable non-report output (§7.4): what workers left in artifacts/<tN>/ and the
	// scout copies under artifacts/. Depth-1 listing only — the engine never reads
	// artifact bytes. Artifacts live in $HOME, outside the repo, so they are NOT in
	// cumulative.diff; say so here so a verifier does not go looking for them there.
	lines.push("## Artifacts");
	const artifactLines: string[] = [];
	for (const t of plan.tasks) {
		const adir = artifactDir(plan.id, t.id);
		const listing = listDirListing(adir);
		if (listing && listing.entries.length > 0) artifactLines.push(`- \`${adir}\` (${t.id}): ${formatDirListing(listing)}`);
	}
	const scoutRoot = artifactsDir(plan.id);
	let scoutNames: string[] = [];
	try {
		scoutNames = fs
			.readdirSync(scoutRoot)
			.filter((n) => n.startsWith("scout-"))
			.sort();
	} catch {
		/* no artifacts dir at all */
	}
	for (const name of scoutNames) {
		const sdir = path.join(scoutRoot, name);
		const listing = listDirListing(sdir);
		if (listing && listing.entries.length > 0) artifactLines.push(`- \`${sdir}\` (scout copy): ${formatDirListing(listing)}`);
	}
	if (artifactLines.length === 0) lines.push("None.");
	else {
		lines.push(...artifactLines);
		lines.push("Durable worker output under the plan dir (outside the repo — NOT part of `cumulative.diff`); listing only, contents not read.");
	}
	lines.push("");
	lines.push("## Plan commits (git log --stat)");
	const log = plan.repo && runGit(plan.repo, ["log", "--stat", `--grep=plan ${plan.id}`, "-20"])?.trim();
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

/**
 * What the turn-cap handoff window actually cost (§5.2), for any surface that shows a
 * capped task: `handoff report after 12.3s` when one arrived, `handoff window 45.0s with no
 * report` when the window ran out. Null unless the cap fired. Reading the pair across runs
 * is how `handoffGraceMs` stops being a guess: values near the ceiling alongside
 * `reportMissing` mean the window was never the binding constraint; values well under it
 * mean there is slack.
 */
export function handoffLabel(ms?: number, reportMissing?: boolean): string | null {
	if (ms == null || !Number.isFinite(ms) || ms < 0) return null;
	const s = `${(ms / 1000).toFixed(1)}s`;
	return reportMissing ? `handoff window ${s} with no report` : `handoff report after ${s}`;
}

/**
 * Write final-report.md, mark the plan complete, persist. Returns the report
 * path. Disk-fresh (savePlanMerged pattern): the report is built and the
 * status written against the CURRENT on-disk plan, so a concurrent sibling
 * tool call (pi runs sibling tool calls in parallel) is not clobbered by
 * this write. Falls back to the caller's snapshot when the disk plan is
 * missing/corrupt (legacy behavior).
 */
export function completePlan(plan: Plan, summary: string): string {
	const fresh = loadPlan(plan.id) ?? plan;
	atomicWrite(finalReportPath(plan.id), buildFinalReport(fresh, summary));
	fresh.status = "complete";
	fresh.updatedAt = new Date().toISOString();
	savePlan(fresh);
	if (fresh !== plan) {
		// keep the caller's entry snapshot consistent (status/updatedAt only —
		// mirrors what the old code stamped on the in-memory plan)
		plan.status = "complete";
		plan.updatedAt = fresh.updatedAt;
	}
	return finalReportPath(plan.id);
}

/**
 * Mark a plan superseded (Tier 2, DESIGN.md §5.5): the approach is infeasible —
 * the plan did not complete its goal. Writes final-report.md with a
 * "Superseded — <reason>" header section, sets the terminal status
 * `superseded`, and records the successor plan file when given. The plan dir
 * is preserved untouched — the infeasibility finding itself is reusable.
 */
export function supersedePlan(plan: Plan, summary: string, reason: string, successorPlanFile?: string): string {
	const fresh = loadPlan(plan.id) ?? plan;
	atomicWrite(finalReportPath(plan.id), buildFinalReport(fresh, summary, { supersededReason: reason, successorPlanFile }));
	fresh.status = "superseded";
	fresh.updatedAt = new Date().toISOString();
	fresh.supersededReason = reason;
	if (successorPlanFile) fresh.supersededBy = successorPlanFile;
	savePlan(fresh);
	if (fresh !== plan) {
		// keep the caller's entry snapshot consistent (mirrors completePlan)
		plan.status = "superseded";
		plan.updatedAt = fresh.updatedAt;
		plan.supersededReason = reason;
		if (successorPlanFile) plan.supersededBy = successorPlanFile;
	}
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
			if (msg?.role !== "assistant") continue;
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
