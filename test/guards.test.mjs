/**
 * PiDelegation — worker guard/abort unit tests (no LLM, no network).
 *
 * Run from anywhere:  node test/guards.test.mjs
 *
 * Uses pi's bundled jiti to load the extension's TS directly. Locate jiti via
 * PI_JITI env var, or auto-derive from `which pi` (shared harness:
 * test/helpers/harness.mjs — jiti locator, watchdog, check counter).
 */
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createCheck, createWatchdog, findJiti, importCreateJiti } from "./helpers/harness.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------- watchdog
// Hard per-suite wall-clock cap + section tracking (see helpers/harness.mjs).
const wd = createWatchdog({ capMs: 180000 });
const section = wd.section;

// resolved while the REAL HOME is still in effect; also handed to the
// runGit child fixture so the child locates the SAME pi install (it inherits
// the faked HOME below)
const jitiPath = findJiti();
const { createJiti } = await importCreateJiti(jitiPath);
// Fake HOME BEFORE importing the extension (plan rule: tests must never touch
// the real ~/.pi/plans). The jiti locator above already resolved against the
// real home, so faking it here is safe; worker.ts itself never reads HOME.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pideleg-guards-home-"));
const jiti = createJiti(import.meta.url);
const {
	runWorker,
	parseMessageEnd,
	mapEventLine,
	LineBuffer,
	nudgeMessage,
	NUDGE_MESSAGE,
	BUDGET_STOP_MESSAGE,
	turnNudgeMessage,
	TURN_NUDGE_MESSAGE,
	TURN_STOP_MESSAGE,
	capDiffstat,
	recordGitState,
	gitStatusBlock,
	taskGitDelta,
	taskFileDelta,
	gitChangedSinceSha,
	runGit,
	changedFilesSummary,
	landedFromDelta,
	landedSummary,
	hashWorkingTreePaths,
	getPiInvocation,
	isJsonObject,
	summarizeToolCall,
	syncSleepMs,
	noReportDigest,
	cumulativeState,
} = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/worker.ts"));
const { DEFAULT_CONFIG } = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/types.ts"));

const CFG = {
	contextBudgetTokens: 128000,
	reportCapBytes: 8192,
	digestCapBytes: 1536,
	maxAttachedReportBytes: 32768,
	maxTurns: 60,
	loopThresholdWarn: 3,
	loopThresholdAbort: 5,
	model: null,
	thinking: null,
	gitRecord: true,
};

// FakeTransport (extended, graceful-finish): records steer/abort, exposes settled
// signaling (settled in fakes = finish(0), i.e. the agent_settled path).
class FakeTransport {
	constructor(script) {
		this.script = script;
		this.aborted = false;
		this.abortSent = false;
		this.steered = [];
		this.running = true;
		this.onEventCb = null;
		this.onExitCb = null;
	}
	start(onEvent, onExit) {
		this.onEventCb = onEvent;
		this.onExitCb = onExit;
		for (const ev of this.script) this.push(ev);
		if (this.running) setTimeout(() => this.finish(0), 20); // clean-exit fallback
	}
	push(ev) {
		this.onEventCb(ev);
	}
	steer(m) {
		this.steered.push(m);
		return this.running; // false once settled/finished
	}
	abort() {
		this.aborted = true;
		this.abortSent = true;
		if (this.running) this.finish(null);
	}
	finish(code) {
		if (!this.running) return;
		this.running = false;
		this.onExitCb({ code, stderr: "" });
	}
}

const base = { cwd: "/tmp", sessionPath: "/tmp/x.jsonl", name: "t", missionPrompt: "m", config: CFG };
const usage = (total) => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: total });
const toolStart = (args) => ({ type: "tool_start", toolName: "bash", toolArgs: args, text: "→ bash" });

const check = createCheck(wd);

// 1. loop detector: 5× identical consecutive calls → loop_detected + abort
section("1. loop-detector");
{
	const t = new FakeTransport([
		{ type: "session", sessionId: "s1" },
		toolStart({ command: "ls" }),
		toolStart({ command: "ls" }),
		toolStart({ command: "ls" }),
		toolStart({ command: "ls" }),
		toolStart({ command: "ls" }),
	]);
	const r = await runWorker({ ...base, transport: t });
	check("loop-detector", r.failureReason === "loop_detected" && t.aborted, `reason=${r.failureReason} aborted=${t.aborted}`);
}

// 2. loop reset: alternating / different-args calls never trip
section("2. loop-reset");
{
	const t = new FakeTransport([
		toolStart({ command: "ls" }),
		toolStart({ command: "pwd" }),
		toolStart({ command: "ls" }),
		toolStart({ command: "pwd" }),
		toolStart({ command: "ls", extra: 1 }),
		toolStart({ command: "ls", extra: 1 }),
		toolStart({ command: "ls", extra: 1 }),
		toolStart({ command: "ls", extra: 2 }),
		{ type: "turn", turns: 1, finalText: "### Digest\n- ok" },
	]);
	const r = await runWorker({ ...base, transport: t });
	check("loop-reset", r.failureReason === null && !t.aborted, `reason=${r.failureReason}`);
}

// 3. context watchdog: totalTokens > budget → context_budget_exceeded
section("3. context-watchdog");
{
	const t = new FakeTransport([
		{ type: "turn", turns: 1, finalText: "x", usage: usage(50000) },
		{ type: "text_delta", text: "working…", usage: usage(128001) },
	]);
	const r = await runWorker({ ...base, transport: t });
	check("context-watchdog", r.failureReason === "context_budget_exceeded" && t.aborted && r.peakContextTokens === 128001, `reason=${r.failureReason} peak=${r.peakContextTokens}`);
}

// 4. turn cap: 3 assistant messages with maxTurns=2 → max_turns
section("4. turn-cap");
{
	const evs = [];
	for (let i = 0; i < 3; i++) evs.push({ type: "turn", turns: 1, finalText: `m${i}`, usage: usage(1000) });
	const t = new FakeTransport(evs);
	const r = await runWorker({ ...base, config: { ...CFG, maxTurns: 2 }, transport: t });
	check("turn-cap", r.failureReason === "max_turns" && r.turns === 3 && t.aborted, `reason=${r.failureReason} turns=${r.turns}`);
}

// 5. user abort (signal) → failureReason "aborted", transport aborted
section("5. user-abort");
{
	const ac = new AbortController();
	const t = new FakeTransport([{ type: "text_delta", text: "start" }]); // no exit on its own
	const p = runWorker({ ...base, transport: t, signal: ac.signal });
	setTimeout(() => ac.abort(), 10);
	const r = await p;
	check("user-abort", r.failureReason === "aborted" && t.aborted && t.steered.length === 0, `reason=${r.failureReason} steered=${t.steered.length}`);
}

// 6. clean completion: finalText from message_end authoritative, usage summed
section("6. clean-completion");
{
	const t = new FakeTransport([
		{ type: "text_delta", text: "partial" },
		{ type: "turn", turns: 1, finalText: "### Digest\n- done", usage: usage(1234) },
		{ type: "turn", turns: 1, finalText: "### Digest\n- final text", usage: usage(2000) },
	]);
	const r = await runWorker({ ...base, transport: t });
	check(
		"clean-run",
		r.failureReason === null && r.finalText === "### Digest\n- final text" && r.turns === 2 && r.peakContextTokens === 2000 && r.exitCode === 0,
		`reason=${r.failureReason} final=${JSON.stringify(r.finalText)} turns=${r.turns}`,
	);
}

// 7. process error: non-zero exit → error
section("7. process-error");
{
	const t = new FakeTransport([]);
	const p = runWorker({ ...base, transport: t });
	setTimeout(() => t.finish(1), 5);
	const r = await p;
	check("process-error", r.failureReason === "error" && r.exitCode === 1, `reason=${r.failureReason}`);
}

// 8. no-usage turn counting: assistant message_end with text but NO provider
section("8. no-usage-turn-counting");
// usage still counts as a turn (turns:1, usage undefined) and trips max_turns
{
	const parsed = parseMessageEnd({
		type: "message_end",
		message: { role: "assistant", content: [{ type: "text", text: "hello" }] },
	});
	check("parse-message-end-no-usage", parsed?.type === "turn" && parsed.turns === 1 && parsed.finalText === "hello" && parsed.usage === undefined, JSON.stringify(parsed));
	const withUsage = parseMessageEnd({
		type: "message_end",
		message: { role: "assistant", content: [{ type: "text", text: "hi" }], usage: { totalTokens: 42 } },
	});
	check("parse-message-end-with-usage", withUsage?.turns === 1 && withUsage.usage?.totalTokens === 42, JSON.stringify(withUsage));
	check("parse-message-end-non-assistant", parseMessageEnd({ type: "message_end", message: { role: "user", content: [] } }) === null);
	// run: turns with no usage still trip the max_turns guard
	const evs = [];
	for (let i = 0; i < 3; i++) evs.push({ type: "turn", turns: 1, finalText: `m${i}` }); // no usage
	const t = new FakeTransport(evs);
	const r = await runWorker({ ...base, config: { ...CFG, maxTurns: 2 }, transport: t });
	check("turn-cap-no-usage", r.failureReason === "max_turns" && r.turns === 3 && t.aborted, `reason=${r.failureReason} turns=${r.turns}`);
}

// 9. capDiffstat: short text unchanged; long text capped (lines/bytes) with marker
section("9. capDiffstat");
{
	const short = "a.ts | 1 +\nb.ts | 2 -";
	check("capdiffstat-short-unchanged", capDiffstat(short) === short, capDiffstat(short));
	const long = Array.from({ length: 50 }, (_, i) => `file${i}.ts | ${i} +`).join("\n");
	const capped = capDiffstat(long);
	const cl = capped.split("\n");
	check("capdiffstat-line-cap", cl.length === 31 && cl[0] === "file0.ts | 0 +", `${cl.length} lines, first=${cl[0]}`);
	check("capdiffstat-line-marker", cl[30] === "  … 20 more line(s) omitted", cl[30]);
	const wide = Array.from({ length: 5 }, () => "x".repeat(1200)).join("\n");
	const cappedB = capDiffstat(wide);
	const clb = cappedB.split("\n");
	check("capdiffstat-byte-cap", clb.length >= 2 && Buffer.byteLength(clb.slice(0, -1).join("\n"), "utf8") <= 4096, `${clb.length} lines`);
	// the two leading spaces are the marker's real left padding (worker.ts
	// capDiffstat appends "\n  … N more line(s) omitted") — not a typo
	// biome-ignore lint/complexity/noAdjacentSpacesInRegex: matching capDiffstat's two-space marker indent
	check("capdiffstat-byte-marker", /^  … \d+ more line\(s\) omitted$/.test(clb.at(-1)), clb.at(-1));
}

// 10. git-state recording (DESIGN.md §10): real git repos in /tmp, no LLM
section("10. git-state-recording");
{
	const makeRepo = (withCommit = true) => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pideleg-git-"));
		const git = (args) =>
			execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], {
				cwd: dir,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			});
		git(["init", "-b", "main"]);
		git(["config", "user.email", "test@example.com"]);
		git(["config", "user.name", "Test"]);
		if (withCommit) {
			fs.writeFileSync(path.join(dir, "a.txt"), "a\n");
			git(["add", "a.txt"]);
			git(["commit", "-m", "init"]);
		}
		return { dir, git };
	};
	const repos = [];

	// (a) clean repo: isGit, not dirty, no changedFiles; preamble block empty
	const r1 = makeRepo();
	repos.push(r1.dir);
	const clean = recordGitState(r1.dir);
	check("gitstate-clean", clean.isGit === true && clean.dirty === false && clean.changedFiles.length === 0 && clean.preSha !== undefined, JSON.stringify(clean));
	check("gitstatusblock-clean-empty", gitStatusBlock(r1.dir) === "", JSON.stringify(gitStatusBlock(r1.dir)));

	// (b) dirty one tracked file + one untracked: both listed in changedFiles
	fs.writeFileSync(path.join(r1.dir, "a.txt"), "a modified\n");
	fs.writeFileSync(path.join(r1.dir, "untracked.txt"), "new\n");
	const dirty = recordGitState(r1.dir);
	check("gitstate-dirty", dirty.dirty === true && dirty.changedFiles.includes("a.txt") && dirty.changedFiles.includes("untracked.txt"), JSON.stringify(dirty.changedFiles));

	// (c) per-task delta: snapshot pre, touch ONE more file, snapshot post
	const pre = recordGitState(r1.dir);
	fs.writeFileSync(path.join(r1.dir, "b.txt"), "b\n");
	const post = recordGitState(r1.dir);
	check("gitdelta-only-new-file", JSON.stringify(taskGitDelta(pre, post)) === JSON.stringify(["b.txt"]), JSON.stringify(taskGitDelta(pre, post)));
	check("gitdelta-empty-when-nothing-new", taskGitDelta(post, post).length === 0, JSON.stringify(taskGitDelta(post, post)));

	// (d) non-git pre snapshot → []
	const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "pideleg-nogit-"));
	repos.push(nonGitDir);
	const nonGit = recordGitState(nonGitDir);
	check("gitstate-nongit", nonGit.isGit === false && nonGit.changedFiles.length === 0);
	check("gitdelta-nongit-empty", taskGitDelta(nonGit, post).length === 0 && taskGitDelta(pre, nonGit).length === 0);

	// (e) dirty preamble block: porcelain + short diffstat labels
	const block = gitStatusBlock(r1.dir);
	check(
		"gitstatusblock-dirty",
		block.includes("git status --porcelain:") && block.includes("git diff --stat:") && block.includes("a.txt"),
		block.replace(/\n/g, " | ").slice(0, 120),
	);

	// (f) CONTENT-based per-task delta: a diff of the task's own work must be a diff of
	// its work only. Baseline: a.txt and
	// keep.txt already dirty (the normal state under "workers never commit"),
	// gone.txt committed and clean. The "task" rewrites a.txt, adds new.txt,
	// deletes gone.txt — and leaves keep.txt alone.
	{
		const r = makeRepo();
		repos.push(r.dir);
		fs.writeFileSync(path.join(r.dir, "a.txt"), "a\nbaseline wip\n");
		fs.writeFileSync(path.join(r.dir, "keep.txt"), "keep\nbaseline wip\n");
		fs.writeFileSync(path.join(r.dir, "gone.txt"), "gone\n");
		r.git(["add", "gone.txt"]);
		r.git(["commit", "-qm", "gone"]);
		const pre = recordGitState(r.dir);
		check("filedelta-baseline-dirty", pre.dirty === true && pre.changedFiles.length === 2, JSON.stringify(pre.changedFiles));
		fs.writeFileSync(path.join(r.dir, "a.txt"), "a\nrewritten by the task\n");
		fs.writeFileSync(path.join(r.dir, "new.txt"), "new\n");
		fs.rmSync(path.join(r.dir, "gone.txt"));
		const post = recordGitState(r.dir);
		const d = taskFileDelta(pre, post, r.dir);
		const dj = JSON.stringify(d);
		check("filedelta-rewrote-predirty-file", d.touched.includes("a.txt") && d.alsoTouchedBefore.includes("a.txt"), dj);
		check("filedelta-added-file", d.touched.includes("new.txt") && !d.alsoTouchedBefore.includes("new.txt"), dj);
		check("filedelta-deleted-clean-file", d.touched.includes("gone.txt"), dj);
		check("filedelta-untouched-carryover-not-attributed", d.untouchedCarryover.length === 1 && d.untouchedCarryover[0] === "keep.txt" && !d.touched.includes("keep.txt"), dj);
		check("filedelta-predirty-count", d.preDirtyCount === 2 && d.unverified === false, dj);
		// the old path-presence delta misses a.txt — asserted so nobody "simplifies"
		// back to it: this is the exact shape that printed `changed files: none`
		check(
			"filedelta-beats-path-presence-delta",
			!taskGitDelta(pre, post).includes("a.txt") && d.touched.includes("a.txt"),
			JSON.stringify({ old: taskGitDelta(pre, post), touched: d.touched }),
		);

		// (g) a mid-task commit is not invisible: HEAD moved, tree went clean
		const r2 = makeRepo();
		repos.push(r2.dir);
		fs.writeFileSync(path.join(r2.dir, "c.txt"), "c\n");
		r2.git(["add", "c.txt"]);
		const pre2 = recordGitState(r2.dir);
		r2.git(["commit", "-qm", "task work"]);
		const post2 = recordGitState(r2.dir);
		const d2 = taskFileDelta(pre2, post2, r2.dir);
		check("filedelta-committed-mid-task", post2.dirty === false && d2.committed.includes("c.txt") && d2.touched.includes("c.txt"), JSON.stringify(d2));
		check(
			"filedelta-commit-detection-needs-repo",
			!taskFileDelta(pre2, post2).committed.includes("c.txt") && taskFileDelta(pre2, post2, r2.dir).committed.includes("c.txt"),
			JSON.stringify(taskFileDelta(pre2, post2)),
		);

		// (h) a task that changed NOTHING with a dirty baseline says so honestly
		const r3 = makeRepo();
		repos.push(r3.dir);
		fs.writeFileSync(path.join(r3.dir, "a.txt"), "a\npre-existing\n");
		const pre3 = recordGitState(r3.dir);
		const d3 = taskFileDelta(pre3, recordGitState(r3.dir), r3.dir);
		check("filedelta-no-op-on-dirty-baseline", d3.touched.length === 0 && d3.untouchedCarryover.length === 1 && d3.preDirtyCount === 1, JSON.stringify(d3));
		check(
			"changedfiles-summary-noop-dirty-baseline",
			changedFilesSummary({ changedFiles: [], preDirtyCount: 1 }) === "none by this task (1 path(s) were already dirty at task start, left untouched)",
			changedFilesSummary({ changedFiles: [], preDirtyCount: 1 }),
		);
		check(
			"changedfiles-summary-unverified-empty-is-unknown",
			/^unknown — baseline was already dirty \(1 path\(s\)\).*verify with git status\/diff$/.test(
				changedFilesSummary({ changedFiles: [], preDirtyCount: 1, changedFilesUnverified: true }),
			),
			changedFilesSummary({ changedFiles: [], preDirtyCount: 1, changedFilesUnverified: true }),
		);
		check(
			"changedfiles-summary-qualifies-list",
			changedFilesSummary({ changedFiles: ["a.txt", "b.txt"], preDirtyCount: 3 }) === "a.txt, b.txt (2 this task; 3 path(s) were already dirty at task start)",
			changedFilesSummary({ changedFiles: ["a.txt", "b.txt"], preDirtyCount: 3 }),
		);
		check("changedfiles-summary-clean-baseline", changedFilesSummary({ changedFiles: [] }) === "none" && changedFilesSummary({ changedFiles: ["x"] }) === "x");

		// (i2) git-derived per-task numstat (tier A): +N/−M from git, never from the
		// worker's words — and honestly labelled where no pre-image exists.
		{
			const r4 = makeRepo();
			repos.push(r4.dir);
			// baseline: pre-dirty.txt was already dirty at task start; clean.txt is
			// committed (so HEAD is its baseline); bin.dat is a committed "binary"
			fs.writeFileSync(path.join(r4.dir, "pre-dirty.txt"), "one\n");
			fs.writeFileSync(path.join(r4.dir, "clean.txt"), "c1\nc2\nc3\n");
			fs.writeFileSync(path.join(r4.dir, "bin.dat"), "binary-ish\n");
			fs.writeFileSync(path.join(r4.dir, "gone.txt"), "gone\n");
			r4.git(["add", "clean.txt", "bin.dat", "gone.txt"]);
			r4.git(["commit", "-qm", "baseline"]);
			const pre4 = recordGitState(r4.dir);
			// "the task": rewrites the pre-dirty file, edits a clean one, adds one
			// untracked file, deletes a tracked one, rewrites bin.dat with new bytes
			fs.writeFileSync(path.join(r4.dir, "pre-dirty.txt"), "one\ntwo\nthree\n");
			fs.writeFileSync(path.join(r4.dir, "clean.txt"), "c1\nCHANGED\n");
			fs.writeFileSync(path.join(r4.dir, "new.txt"), "n1\nn2\n");
			fs.rmSync(path.join(r4.dir, "gone.txt"));
			fs.writeFileSync(path.join(r4.dir, "bin.dat"), "\u0000\u0001\u0002binary bytes\n");
			const d4 = taskFileDelta(pre4, recordGitState(r4.dir), r4.dir);
			const ns = (p) => d4.numstat.find((n) => n.path === p);
			const dj4 = JSON.stringify(d4);
			check("numstat-newly-dirty-tracked", ns("clean.txt")?.added === 1 && ns("clean.txt")?.deleted === 2 && ns("clean.txt")?.untracked === false, dj4);
			check("numstat-untracked-file-exit1", ns("new.txt")?.added === 2 && ns("new.txt")?.deleted === 0 && ns("new.txt")?.untracked === true, dj4);
			check("numstat-deleted-file", ns("gone.txt")?.added === 0 && ns("gone.txt")?.deleted === 1, dj4);
			// THE honesty criterion: a path already dirty at task start has no
			// pre-image (hash-object without -w wrote nothing), so it is reported by
			// path and EXCLUDED from the sums — never guessed.
			check(
				"numstat-dirty-at-start-is-unattributable-not-summed",
				d4.unattributable.includes("pre-dirty.txt") &&
					d4.numstat.find((n) => n.path === "pre-dirty.txt") === undefined &&
					landedFromDelta(d4).unattributable?.includes("pre-dirty.txt") &&
					!landedSummary({ landed: landedFromDelta(d4) }).includes("pre-dirty"),
				dj4,
			);
			// binary output ("-	-") yields null counts, surfaced as unmeasurable — not 0
			check("numstat-binary-null-unmeasurable", ns("bin.dat")?.added === null && ns("bin.dat")?.deleted === null && landedFromDelta(d4).unmeasurable === 1, dj4);
			const sum = landedFromDelta(d4);
			check("numstat-sums-exclude-unattributable", sum.added === 3 && sum.deleted === 3 && sum.files === 3, JSON.stringify(sum));
			check(
				"numstat-summary-text-shape",
				landedSummary({ landed: sum }) === "landed: +3 −3 in 3 files (+ 1 file unattributable: dirty at task start, no pre-image) (1 file binary/unmeasurable)" &&
					landedSummary({ landed: sum }, true) === "landed +3 −3 in 3 files (+ 1 file unattributable: dirty at task start) (1 file binary/unmeasurable)",
				landedSummary({ landed: sum }),
			);
			check(
				"numstat-nothing-changed-renders-nothing",
				landedSummary({ landed: landedFromDelta(taskFileDelta(pre4, pre4, r4.dir)) }) === "landed: nothing (+0 −0)",
				JSON.stringify(landedFromDelta(taskFileDelta(pre4, pre4, r4.dir))),
			);
		}

		// (i3) a worker that committed mid-task (against the rule) is still
		// attributable: both shas exist, so git diff <preSha> <postSha> is exact even
		// for a path that was dirty at task start.
		{
			const r5 = makeRepo();
			repos.push(r5.dir);
			fs.writeFileSync(path.join(r5.dir, "wip.txt"), "one\n");
			const pre5 = recordGitState(r5.dir);
			fs.writeFileSync(path.join(r5.dir, "wip.txt"), "one\ntwo\n");
			r5.git(["add", "wip.txt"]);
			r5.git(["commit", "-qm", "worker committed anyway"]);
			const d5 = taskFileDelta(pre5, recordGitState(r5.dir), r5.dir);
			const s5 = landedFromDelta(d5);
			check(
				"numstat-worker-commit-attributable-via-two-shas",
				d5.committed.includes("wip.txt") && s5.added === 2 && s5.deleted === 0 && s5.files === 1 && s5.unattributable === undefined,
				JSON.stringify({ d5, s5 }),
			);
		}

		// (i4) no git, and no stderr noise: an off-repo delta yields no counts at all
		{
			const off = fs.mkdtempSync(path.join(os.tmpdir(), "pideleg-numstat-nogit-"));
			repos.push(off);
			const offState = recordGitState(off);
			const dOff = taskFileDelta(offState, offState, off);
			check("numstat-nongit-empty", dOff.numstat.length === 0 && dOff.unattributable.length === 0, JSON.stringify(dOff));
			check(
				"numstat-nongit-summary-silent",
				landedSummary({ landed: landedFromDelta(dOff) }) === "landed: nothing (+0 −0)" && landedSummary({}) === "",
				"absent record renders nothing",
			);
		}

		// (i) hashing: 40-hex for a real path, marker for a missing one, {} off-repo
		const hz = hashWorkingTreePaths(r.dir, ["a.txt", "not-there.txt", "R  old.txt -> new.txt"]);
		check("hashworktree-paths-shapes", /^[0-9a-f]{40}$/.test(hz["a.txt"]) && hz["not-there.txt"] === "<absent>" && /^[0-9a-f]{40}$/.test(hz["new.txt"]), JSON.stringify(hz));
		// off-repo `hash-object` is just a hasher, so real paths still hash; what it
		// must never do is invent a hash for a path it cannot read
		fs.writeFileSync(path.join(nonGitDir, "f.txt"), "f\n");
		const hzOff = hashWorkingTreePaths(nonGitDir, ["f.txt", "not-there.txt"]);
		check("hashworktree-paths-off-repo-no-invented-hash", /^[0-9a-f]{40}$/.test(hzOff["f.txt"]) && hzOff["not-there.txt"] === "<absent>", JSON.stringify(hzOff));

		// (j) non-git snapshots degrade to an empty, non-crashing delta
		check("filedelta-nongit-empty", taskFileDelta(nonGit, post, r.dir).touched.length === 0 && taskFileDelta(pre, nonGit, r.dir).touched.length === 0);
	}

	// (k) cumulative per-plan delta artifact: working tree vs the plan's
	// baseline — read-only, gitignored paths out, untracked paths NAMED (a diff cannot
	// carry them), and capped middle-out like reports.
	{
		const cr = makeRepo();
		repos.push(cr.dir);
		const base = recordGitState(cr.dir).preSha;
		fs.writeFileSync(path.join(cr.dir, "a.txt"), "a by task one\n"); // tracked edit
		fs.writeFileSync(path.join(cr.dir, "b.txt"), "b untracked new file\n"); // new file
		fs.writeFileSync(path.join(cr.dir, ".gitignore"), "ignored-dir/\n");
		fs.mkdirSync(path.join(cr.dir, "ignored-dir"));
		fs.writeFileSync(path.join(cr.dir, "ignored-dir", "secret.log"), "noise\n");
		const cs = cumulativeState(cr.dir, base, 4096);
		check("cumulative-present", cs !== null && typeof cs.diff === "string", JSON.stringify(cs)?.slice(0, 60));
		check(
			"cumulative-diff-carries-tracked-edit",
			cs.diff.includes("+a by task one") && cs.diff.includes("a.txt") && !cs.truncated && cs.removedBytes === 0,
			cs.diff.replace(/\n/g, " | ").slice(0, 100),
		);
		check(
			"cumulative-untracked-named-not-silently-missing",
			cs.untracked.includes("b.txt") && !cs.diff.includes("b untracked new file") && cs.stat.includes("a.txt"),
			`${JSON.stringify(cs.untracked)} stat:${cs.stat.slice(0, 40)}`,
		);
		check("cumulative-gitignored-excluded", !cs.untracked.some((p) => p.includes("secret.log")) && !cs.diff.includes("noise"), JSON.stringify(cs.untracked));
		const csCap = cumulativeState(cr.dir, base, 60);
		check(
			"cumulative-capped-middle-out",
			csCap.truncated === true && csCap.removedBytes > 0 && csCap.diff.includes("middle truncated") && Buffer.byteLength(csCap.diff, "utf8") < 300,
			`removed=${csCap.removedBytes} bytes=${Buffer.byteLength(csCap.diff, "utf8")}`,
		);
		check(
			"cumulative-refuses-bad-inputs",
			cumulativeState(cr.dir, "", 4096) === null && cumulativeState(cr.dir, "deadbeefdeadbeef", 4096) === null && cumulativeState(nonGitDir, base ?? "x", 4096) === null,
			JSON.stringify([cumulativeState(cr.dir, "", 4096), cumulativeState(nonGitDir, base ?? "x", 4096)]),
		);
		// unchanged tree vs its own HEAD: an empty, complete artifact (not null)
		const rEmpty = makeRepo();
		repos.push(rEmpty.dir);
		const csEmpty = cumulativeState(rEmpty.dir, recordGitState(rEmpty.dir).preSha, 4096);
		check("cumulative-clean-is-empty-not-null", csEmpty !== null && csEmpty.diff === "" && csEmpty.stat === "" && csEmpty.untracked.length === 0, JSON.stringify(csEmpty));
	}

	for (const dir of repos) fs.rmSync(dir, { recursive: true, force: true });
}

// 11. thinking stream: thinking_delta events stream the ACTUAL thinking
section("11. thinking-stream");
// text into the live tail with a `◆ ` prefix (mirroring the text-delta path);
// the old `… thinking` placeholder must be gone on this path; text deltas
// keep working alongside. The ~1s emit throttle is real-time, so events are
// pushed with short sleeps in between.
{
	const lines = [];
	class SlowTransport {
		running = true;
		onEventCb = null;
		onExitCb = null;
		start(onEvent, onExit) {
			this.onEventCb = onEvent;
			this.onExitCb = onExit;
		}
		push(ev) {
			this.onEventCb(ev);
		}
		abort() {
			this.finish();
		}
		finish() {
			if (!this.running) return;
			this.running = false;
			this.onExitCb({ code: 0, stderr: "" });
		}
	}
	const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
	const t = new SlowTransport();
	const p = runWorker({ ...base, transport: t, onUpdate: (l) => lines.push(l) });
	// First thinking delta: first emit of the run always passes the throttle.
	t.push({ type: "thinking_delta", text: "I will " });
	// More deltas: accumulate across the throttle window (suppressed until the
	// next event after the window) — one containing a newline to check the
	// " ⏎ " joining.
	t.push({ type: "thinking_delta", text: "first analyze the codebase\nstep two" });
	await sleep(1050);
	t.push({ type: "thinking_delta", text: "" }); // flush: emits the full accumulated line
	// Text delta in the same turn: emitted WITHOUT the `◆ ` prefix.
	await sleep(1050);
	t.push({ type: "text_delta", text: "Now doing the work" });
	// Turn boundary: resets both accumulations.
	t.push({ type: "turn", turns: 1, finalText: "Now doing the work" });
	// New thinking segment after the text turn: fresh `◆ …` line from its start.
	await sleep(1050);
	t.push({ type: "thinking_delta", text: "second segment thinking" });
	t.finish();
	const r = await p;
	check(
		"thinking-stream-prefix",
		lines.includes("◆ I will") && lines.includes("◆ I will first analyze the codebase ⏎ step two"),
		JSON.stringify(lines.filter((l) => l.startsWith("◆ "))),
	);
	check("thinking-stream-fresh-segment", lines.includes("◆ second segment thinking"), JSON.stringify(lines.filter((l) => l.startsWith("◆ "))));
	check("thinking-stream-no-placeholder", !lines.some((l) => l.includes("… thinking")), "");
	check(
		"thinking-stream-text-alongside",
		lines.includes("Now doing the work") && lines.indexOf("Now doing the work") < lines.indexOf("◆ second segment thinking"),
		JSON.stringify(lines),
	);
	check("thinking-stream-clean", r.failureReason === null && r.turns === 1, `reason=${r.failureReason}`);
}

// 12. two-tier context watchdog (graceful-finish rule, part 1)
section("12. two-tier-context-watchdog");

// 12a. 75% nudge does not abort: one nudge, clean finish (budget 128000 → nudgeAt 96000)
{
	const t = new FakeTransport([
		{ type: "text_delta", text: "working", usage: usage(97000) },
		{ type: "turn", turns: 1, finalText: "### Digest\n- ok", usage: usage(97500) },
	]);
	const r = await runWorker({ ...base, transport: t });
	check(
		"context-watchdog-soft-no-abort",
		r.failureReason === null && !t.aborted && t.steered.length === 1 && r.exitCode === 0,
		`reason=${r.failureReason} aborted=${t.aborted} steered=${t.steered.length} exit=${r.exitCode}`,
	);
}

// 12a2. nudge does NOT fire at/below 75%: peak just under nudgeAt → no steer, no abort
{
	const t = new FakeTransport([
		{ type: "text_delta", text: "a", usage: usage(95999) },
		{ type: "text_delta", text: "b", usage: usage(96000) },
		{ type: "turn", turns: 1, finalText: "### Digest\n- ok", usage: usage(96000) },
	]);
	const r = await runWorker({ ...base, transport: t });
	check(
		"context-watchdog-no-nudge-below-75",
		r.failureReason === null && !t.aborted && t.steered.length === 0 && r.peakContextTokens === 96000,
		`reason=${r.failureReason} steered=${t.steered.length} peak=${r.peakContextTokens}`,
	);
}

// 12b. nudge sent exactly once across multiple over-warn events; live ⚠ line emitted
{
	const lines = [];
	const t = new FakeTransport([
		{ type: "text_delta", text: "a", usage: usage(97000) },
		{ type: "text_delta", text: "b", usage: usage(100000) },
		{ type: "text_delta", text: "c", usage: usage(105000) },
		{ type: "turn", turns: 1, finalText: "### Digest\n- ok" },
	]);
	const r = await runWorker({ ...base, transport: t, onUpdate: (l) => lines.push(l) });
	check(
		"context-watchdog-nudge-once",
		r.failureReason === null &&
			t.steered.length === 1 &&
			t.steered[0].includes("97000") &&
			t.steered[0].includes("128000") &&
			t.steered[0].includes("explicitly") &&
			lines.some((l) => l.startsWith("⚠ context")) &&
			lines.some((l) => l.includes("nudging worker")),
		`steered=${JSON.stringify(t.steered)} lines=${JSON.stringify(lines)}`,
	);
}

// 12c. ceiling: graceful abort sequence — steer stop, worker settles with a final report
{
	class GracefulFake extends FakeTransport {
		constructor(script, finalReport) {
			super(script);
			this.finalReport = finalReport;
		}
		abort() {
			this.aborted = true;
			this.abortSent = true;
			// emulate the RPC graceful stop: final turn, then agent_settled (finish(0))
			this.push({ type: "turn", turns: 1, finalText: this.finalReport });
			this.finish(0);
		}
	}
	const t = new GracefulFake(
		[
			{ type: "turn", turns: 1, finalText: "mid-work", usage: usage(97000) },
			{ type: "text_delta", text: "…", usage: usage(130000) },
		],
		"### Digest\n- stopped cleanly",
	);
	const r = await runWorker({ ...base, transport: t });
	check(
		"context-watchdog-graceful-abort-at-ceiling",
		r.failureReason === "context_budget_exceeded" &&
			t.aborted &&
			t.abortSent &&
			t.steered.length === 2 &&
			t.steered[1].includes("Stop working now") &&
			r.finalText === "### Digest\n- stopped cleanly" &&
			r.peakContextTokens === 130000 &&
			r.exitCode === 0,
		`reason=${r.failureReason} steered=${t.steered.length} final=${JSON.stringify(r.finalText)} peak=${r.peakContextTokens} exit=${r.exitCode}`,
	);
}

// 12d. ceiling with steering unavailable → hard-abort fallback (reason unchanged)
{
	class NoSteerFake extends FakeTransport {
		steer(_m) {
			return false;
		}
	}
	const lines = [];
	const t = new NoSteerFake([{ type: "text_delta", text: "x", usage: usage(130000) }]);
	const r = await runWorker({ ...base, transport: t, onUpdate: (l) => lines.push(l) });
	check(
		"context-watchdog-steer-unavailable-hard-fallback",
		r.failureReason === "context_budget_exceeded" && t.aborted && r.finalText === "" && lines.some((l) => l.includes("steering unavailable")),
		`reason=${r.failureReason} final=${JSON.stringify(r.finalText)} lines=${JSON.stringify(lines)}`,
	);
}

// 12e. ceiling with no assistant text → failed path (graceful finish is index-level)
{
	const t = new FakeTransport([{ type: "text_delta", text: "", usage: usage(130000) }]);
	const r = await runWorker({ ...base, transport: t });
	check(
		"context-watchdog-no-report-unchanged",
		r.failureReason === "context_budget_exceeded" && r.finalText === "" && t.aborted,
		`reason=${r.failureReason} final=${JSON.stringify(r.finalText)}`,
	);
}

// 12h. turn watchdog — soft tier: one-shot nudge at 75% of the effective turn cap
{
	const evs = [];
	for (let i = 0; i < 8; i++) evs.push({ type: "turn", turns: 1, finalText: `m${i}`, usage: usage(1000) });
	const lines = [];
	const t = new FakeTransport(evs);
	const r = await runWorker({ ...base, config: { ...CFG, maxTurns: 10 }, transport: t, onUpdate: (l) => lines.push(l) });
	check(
		"turn-watchdog-nudge-at-75",
		r.failureReason === null &&
			!t.aborted &&
			t.steered.length === 1 &&
			t.steered[0].includes("8 of 10 turns") &&
			t.steered[0].includes("80%") &&
			t.steered[0].includes("handoff report") &&
			lines.some((l) => l.startsWith("⚠ turns")) &&
			lines.some((l) => l.includes("nudging worker")),
		`steered=${JSON.stringify(t.steered)} reason=${r.failureReason} lines=${JSON.stringify(lines)}`,
	);
}

// 12i. turn watchdog — hard cap: graceful handoff (steer stop, worker delivers handoff report)
{
	class TurnGracefulFake extends FakeTransport {
		constructor(script, finalReport) {
			super(script);
			this.finalReport = finalReport;
		}
		abort() {
			this.aborted = true;
			this.abortSent = true;
			this.push({ type: "turn", turns: 1, finalText: this.finalReport });
			this.finish(0);
		}
	}
	const evs = [];
	for (let i = 0; i < 11; i++) evs.push({ type: "turn", turns: 1, finalText: `work${i}`, usage: usage(1000) });
	const lines = [];
	const t = new TurnGracefulFake(evs, "### Digest\n- handoff at cap");
	const r = await runWorker({ ...base, config: { ...CFG, maxTurns: 10 }, transport: t, onUpdate: (l) => lines.push(l) });
	check(
		"turn-watchdog-graceful-cap",
		r.failureReason === "max_turns" &&
			t.aborted &&
			t.abortSent &&
			t.steered.length === 2 &&
			t.steered[0].includes("8 of 10 turns") &&
			t.steered[1].includes("Stop working now") &&
			t.steered[1].includes("turn budget") &&
			t.steered[1].includes("handoff report") &&
			r.finalText === "### Digest\n- handoff at cap" &&
			r.turns === 12 &&
			r.exitCode === 0 &&
			lines.some((l) => l.startsWith("✗ turn budget")),
		`reason=${r.failureReason} steered=${t.steered.length} final=${JSON.stringify(r.finalText)} turns=${r.turns} exit=${r.exitCode} lines=${JSON.stringify(lines)}`,
	);
	// the handoff window is now TIMED, not assumed — this is the number handoffGraceMs should
	// eventually be set from (DESIGN.md §5.2), so it must exist whenever the cap fired
	check("turn-watchdog-handoff-window-measured", typeof r.handoffMs === "number" && r.handoffMs >= 0 && r.handoffMs < 30_000, `handoffMs=${r.handoffMs}`);
}

// 12j. turn watchdog — hard cap with no assistant text → failed path (graceful finish is index-level)
{
	const evs = [];
	for (let i = 0; i < 11; i++) evs.push({ type: "turn", turns: 1, finalText: "", usage: usage(1000) });
	const t = new FakeTransport(evs);
	const r = await runWorker({ ...base, config: { ...CFG, maxTurns: 10 }, transport: t });
	check("turn-watchdog-no-report-failed", r.failureReason === "max_turns" && r.finalText === "" && t.aborted, `reason=${r.failureReason} final=${JSON.stringify(r.finalText)}`);
}

// 12k. turn message constants: text content checks
{
	const nm = turnNudgeMessage(45, 60);
	check("turn-nudge-message-text", nm.includes("45 of 60 turns") && nm.includes("75%") && nm.includes("handoff report"), nm.slice(0, 60));
	// The default turn cap is a tuned constant that has moved before and will move
	// again, so this asserts the RELATIONSHIP (the exported constant is the 75% nudge of
	// the default cap) plus the current default's literal shape, instead of pinning the
	// 45/60 pair this suite was written against.
	check(
		"turn-nudge-message-default",
		typeof TURN_NUDGE_MESSAGE === "string" &&
			TURN_NUDGE_MESSAGE === turnNudgeMessage(Math.floor(DEFAULT_CONFIG.maxTurns * 0.75), DEFAULT_CONFIG.maxTurns) &&
			TURN_NUDGE_MESSAGE.includes("90 of 120 turns (75%)"),
		TURN_NUDGE_MESSAGE.slice(0, 60),
	);
	check(
		"turn-stop-message-text",
		TURN_STOP_MESSAGE.startsWith("Stop working now") && TURN_STOP_MESSAGE.includes("turn budget") && TURN_STOP_MESSAGE.includes("handoff report"),
		TURN_STOP_MESSAGE.slice(0, 60),
	);
}

// 12f. settled termination: agent_settled (finish(0)) resolves cleanly, no abort
{
	const t = new FakeTransport([{ type: "turn", turns: 1, finalText: "### Digest\n- settled", usage: usage(5000) }]);
	const p = runWorker({ ...base, transport: t });
	setTimeout(() => t.finish(0), 5); // the agent_settled path
	const r = await p;
	check("settled-termination", r.failureReason === null && r.exitCode === 0 && !t.aborted, `reason=${r.failureReason} exit=${r.exitCode}`);
}

// 12g. mapEventLine: RPC-specific lines ignored; CRLF tolerated; message constants exact
{
	const seen = [];
	const onEvent = (ev) => seen.push(ev);
	mapEventLine('{"type":"agent_settled"}', onEvent);
	check("map-event-line-settled-unhandled", seen.length === 0, JSON.stringify(seen));
	mapEventLine('{"type":"response","command":"steer","success":true}', onEvent);
	check("map-event-line-response-ignored", seen.length === 0, JSON.stringify(seen));
	mapEventLine('{"type":"message_end","message":{"role":"assistant","content":[{"type":"text","text":"hi"}]}}\r', onEvent);
	check("map-event-line-crlf-message-end", seen.length === 1 && seen[0].type === "turn" && seen[0].finalText === "hi", JSON.stringify(seen));
	const nm = nudgeMessage(100_000, 128_000);
	check("nudge-message-text", nm.includes("100000") && nm.includes("128000") && nm.includes("78%") && nm.includes("explicitly"), nm.slice(0, 60));
	check(
		"nudge-message-dynamic-usage-budget",
		typeof NUDGE_MESSAGE === "string" &&
			NUDGE_MESSAGE.includes("98304") &&
			NUDGE_MESSAGE.includes("131072") &&
			NUDGE_MESSAGE.includes("75%") &&
			NUDGE_MESSAGE === nudgeMessage(98_304, 131_072),
		NUDGE_MESSAGE.slice(0, 60),
	);
	check("budget-stop-message-text", BUDGET_STOP_MESSAGE.startsWith("Stop working now"), BUDGET_STOP_MESSAGE.slice(0, 40));
}

// 13. legacy config key: an old config file still carrying the removed warn-tier
section("13. legacy-config-key");
// key must load harmlessly (key built at RUNTIME so a repo-wide grep stays clean)
{
	const legacyKey = ["context", "Warn", "Tokens"].join("");
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pideleg-legacycfg-"));
	const stub = path.join(dir, "pi-stub.mjs");
	fs.writeFileSync(
		stub,
		`import * as path from "node:path";
export const CONFIG_DIR_NAME = ".pi";
export const getAgentDir = () => path.join("${dir}", "agent"); // empty: no global config
`,
	);
	const cfgJiti = createJiti(import.meta.url, { alias: { "@earendil-works/pi-coding-agent": stub } });
	const { loadConfig } = await cfgJiti.import(path.join(repoRoot, ".pi/extensions/delegation/config.ts"));
	const repo = path.join(dir, "repo");
	fs.mkdirSync(path.join(repo, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(repo, ".pi", "delegation.json"), JSON.stringify({ [legacyKey]: 96000, contextBudgetTokens: 150000 }));
	let err = null;
	let c = null;
	try {
		c = loadConfig(repo);
	} catch (e) {
		err = e;
	}
	check("legacy-warn-key-ignored-harmless", err === null && c.contextBudgetTokens === 150000 && !(legacyKey in c), `err=${err} budget=${c?.contextBudgetTokens}`);
	fs.rmSync(dir, { recursive: true, force: true });
}

// 14. RPC wire layer: byte-feeding through the REAL transport logic —
// LineBuffer (RpcTransport's stdout line reassembly, extracted into
// worker.ts) + mapEventLine (the per-line mapper processLine calls for
// every non-settled line). No copies: the helper below only threads chunks
// through those two real functions, exactly like the transport's `stdout
// data` handler (feed per chunk) and `close` handler (flush). Note:
// processLine's `agent_settled` interception is transport state and is not
// exercised here; mapEventLine itself ignores settle/unknown lines.
section("14. rpc-wire");
{
	const wire = (chunks, { flush = false } = {}) => {
		const buf = new LineBuffer();
		const events = [];
		const onLine = (line) => mapEventLine(line, (ev) => events.push(ev));
		for (const c of chunks) buf.feed(c, onLine);
		if (flush) buf.flush(onLine);
		return events;
	};

	// (i) One complete line split across THREE chunks, the middle one cutting
	// mid-JSON (the "type" key left unterminated in chunk 1): nothing emits
	// until the newline arrives, then exactly one well-formed event.
	{
		const line =
			JSON.stringify({
				type: "message_end",
				message: { role: "assistant", content: [{ type: "text", text: "hello wire" }], usage: { totalTokens: 42 } },
			}) + "\n";
		const buf = new LineBuffer();
		const events = [];
		const onLine = (l) => mapEventLine(l, (ev) => events.push(ev));
		buf.feed(line.slice(0, 6), onLine); // '{"type'
		const n1 = events.length;
		buf.feed(line.slice(6, 20), onLine); // ':"message_end"' — mid-JSON
		const n2 = events.length;
		buf.feed(line.slice(20), onLine); // remainder incl. trailing \n
		check(
			"rpc-wire-split-chunk",
			n1 === 0 && n2 === 0 && events.length === 1 && events[0].type === "turn" && events[0].finalText === "hello wire" && events[0].usage?.totalTokens === 42,
			`n1=${n1} n2=${n2} ${JSON.stringify(events)}`,
		);
	}

	// (ii) Several complete lines in ONE chunk: all mapped, in order.
	{
		const l1 = JSON.stringify({ type: "session", id: "sess-a" });
		const l2 = JSON.stringify({ type: "tool_execution_start", toolName: "bash", args: { command: "ls -la" } });
		const l3 = JSON.stringify({ type: "tool_execution_end", toolName: "bash", isError: false });
		const evs = wire([`${l1}\n${l2}\n${l3}\n`]);
		check(
			"rpc-wire-multi-line",
			evs.length === 3 &&
				evs[0].type === "session" &&
				evs[0].sessionId === "sess-a" &&
				evs[1].type === "tool_start" &&
				evs[1].toolName === "bash" &&
				evs[2].type === "tool_end" &&
				evs[2].toolName === "bash" &&
				evs[2].text === "→ bash (ok)",
			JSON.stringify(evs),
		);
	}

	// (iii) CRLF endings — pins ACTUAL behavior: each line's trailing \r is
	// stripped by mapEventLine (rpc.md "accept CRLF input"), so CRLF-terminated
	// lines map exactly like their LF twins; the CRLF-only blank line left by
	// a trailing "\r\n\r\n" trims to empty and is silently ignored.
	{
		const l1 = JSON.stringify({ type: "session", id: "sess-crlf" });
		const l2 = JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "crlf ok" }] } });
		const evs = wire([`${l1}\r\n${l2}\r\n\r\n`]);
		check(
			"rpc-wire-crlf",
			evs.length === 2 && evs[0].type === "session" && evs[0].sessionId === "sess-crlf" && evs[1].type === "turn" && evs[1].finalText === "crlf ok",
			JSON.stringify(evs),
		);
	}

	// (iv) EOF while a partial line is buffered: held until the stream closes,
	// then the close handler's `if (buffer.trim()) processLine(buffer)` emits
	// it — a last line without a trailing newline is NOT lost (fed here in
	// two chunks, neither carrying a newline).
	{
		const line = JSON.stringify({ type: "session", id: "sess-eof" }); // no trailing \n
		const buf = new LineBuffer();
		const events = [];
		const onLine = (l) => mapEventLine(l, (ev) => events.push(ev));
		buf.feed(line.slice(0, 12), onLine);
		buf.feed(line.slice(12), onLine);
		const nMid = events.length; // still 0 — newline never arrived
		buf.flush(onLine); // = the transport's close handler
		check("rpc-wire-eof-partial", nMid === 0 && events.length === 1 && events[0].type === "session" && events[0].sessionId === "sess-eof", JSON.stringify(events));
	}

	// (iv-b) EOF with a TRUNCATED (invalid-JSON) pending tail — pins ACTUAL
	// behavior: the close path's defensive JSON.parse (processLine /
	// mapEventLine) silently drops it — no throw, no event (a worker killed
	// mid-write leaves its partial line untraced).
	{
		const evs = wire([JSON.stringify({ type: "session", id: "x" }).slice(0, 9)], { flush: true });
		check("rpc-wire-eof-truncated-tail", evs.length === 0, JSON.stringify(evs));
	}

	// (v) Graceful abort while a line is pending — pins ACTUAL behavior:
	// RpcTransport.abort() (worker.ts) sends an "abort" RPC command and
	// schedules the kill ladder; it NEVER touches the stdout line buffer. So
	// a line pending at abort time is neither dropped nor emitted early — it
	// is processed only when the process actually closes (EOF flush).
	{
		const line = JSON.stringify({ type: "session", id: "sess-abort" }); // no trailing \n
		const buf = new LineBuffer();
		const events = [];
		const onLine = (l) => mapEventLine(l, (ev) => events.push(ev));
		buf.feed(line.slice(0, 12), onLine);
		buf.feed(line.slice(12), onLine);
		// (graceful abort happens here — abort() never touches the buffer)
		const nAtAbort = events.length;
		buf.flush(onLine); // process closes (kill ladder) → EOF
		check("rpc-wire-abort-partial", nAtAbort === 0 && events.length === 1 && events[0].type === "session" && events[0].sessionId === "sess-abort", JSON.stringify(events));
	}

	// (vi) Malformed JSON line — pins ACTUAL behavior (defensive; NOT fixed
	// here if one argues it should be surfaced): non-JSON lines are silently
	// ignored (mapEventLine's JSON.parse catch), no throw, no event, and the
	// stream continues — the next well-formed line still maps. A truncated
	// JSON object (cut mid-write, newline-terminated) is ignored the same way.
	{
		const good = JSON.stringify({ type: "session", id: "sess-after-bad" });
		const evs = wire([`garbage: not json at all\n{"type":"sess\n${good}\n`]);
		check("rpc-wire-bad-json", evs.length === 1 && evs[0].type === "session" && evs[0].sessionId === "sess-after-bad", JSON.stringify(evs));
	}

	// Blank lines — bare LF and CRLF-only alike — emit nothing.
	{
		const good = JSON.stringify({ type: "session", id: "sess-blank" });
		const evs = wire([`\n${good}\r\n\n\n`]);
		check("rpc-wire-blank-lines", evs.length === 1 && evs[0].type === "session" && evs[0].sessionId === "sess-blank", JSON.stringify(evs));
	}
}

// ------------------------------------------------------------------ 15. invocation
// getPiInvocation() decides what the worker child actually runs. Its first
// branch used to trust process.argv[1] as "the pi CLI", which is only true when
// the extension is loaded BY pi. Under a test harness (or an SDK embedder)
// argv[1] is an unrelated script, and spawning it as the worker re-runs THAT
// script — which, in test/tools.test.mjs, dispatches a worker, which re-runs the
// suite: a fork bomb (one generation per ~14s, each orphaned when the parent
// suite's watchdog kills it). Hence: only an argv[1] identifiable as pi's own
// entry may be spawned; everything else falls back to `pi` on PATH.
section("15. invocation");
{
	const origArgv1 = process.argv[1];
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pideleg-inv-"));
	try {
		// a) host script that is NOT pi (this suite's own file): never spawned
		process.argv[1] = path.join(repoRoot, "test", "tools.test.mjs");
		let inv = getPiInvocation(["--mode", "rpc", "--session", "s"]);
		check("invocation-host-script-not-spawned", !(inv.command === process.execPath && inv.args.includes(process.argv[1])), JSON.stringify(inv));
		check("invocation-host-script-falls-back-to-pi", inv.command === "pi" && inv.args.join(" ") === "--mode rpc --session s", JSON.stringify(inv));

		// b) a test file that happens to exist relative to cwd — the exact shape
		//    that recursed (`node test/tools.test.mjs --mode rpc …`)
		process.argv[1] = "test/guards.test.mjs";
		inv = getPiInvocation(["--mode", "rpc"]);
		check("invocation-relative-test-file-not-spawned", inv.command === "pi", JSON.stringify(inv));

		// c) argv[1] that IS a pi package entry (fake file, real path shape): the
		//    documented fast path still applies — run pi's own script directly
		const piEntry = path.join(tmp, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js");
		fs.mkdirSync(path.dirname(piEntry), { recursive: true });
		fs.writeFileSync(piEntry, "// fake pi entry\n");
		process.argv[1] = piEntry;
		inv = getPiInvocation(["--mode", "rpc"]);
		check("invocation-pi-entry-still-used", inv.command === process.execPath && inv.args[0] === piEntry && inv.args[1] === "--mode", JSON.stringify(inv));

		// d) a pi-shaped path that does not exist on disk → PATH fallback
		process.argv[1] = path.join(tmp, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "missing.js");
		inv = getPiInvocation(["--mode", "rpc"]);
		check("invocation-missing-pi-entry-falls-back", inv.command === "pi", JSON.stringify(inv));

		// e) bun virtual script path → PATH fallback (unchanged behavior)
		process.argv[1] = "/$bunfs/root/index.js";
		inv = getPiInvocation(["--mode", "rpc"]);
		check("invocation-bun-virtual-falls-back", inv.command === "pi", JSON.stringify(inv));
	} finally {
		process.argv[1] = origArgv1;
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

// --------------------------------------------------- 16. turn-cap handoff window + no-report digest
// The turn cap used to steer for a handoff report and abort in the same breath —
// and the rpc `abort` command cancels the very turn the report would be written
// in, so the "graceful handoff" almost never arrived: the task ended `done (over
// turns)` with a mid-sentence digest. Now: steer, wait
// handoffGraceMs (no abort command), and if nothing report-shaped arrives, say
// so in the log AND make the digest declare itself a non-conclusion.
section("16. turn-handoff-window");
{
	const { noReportDigest: _unused } = { noReportDigest }; // (imported at top of file)
	// sizing: a 60-turn default was sized for toy tasks — real local-model work here
	// runs ~90-130 turns, so the default has to sit above that or every long task is
	// cut mid-flight
	check(
		"defaults-turns-and-grace",
		DEFAULT_CONFIG.maxTurns === 120 && DEFAULT_CONFIG.handoffGraceMs === 45_000,
		`maxTurns=${DEFAULT_CONFIG.maxTurns} handoffGraceMs=${DEFAULT_CONFIG.handoffGraceMs}`,
	);

	class GraceTransport {
		constructor(reportText, finishAfterMs) {
			this.reportText = reportText;
			this.finishAfterMs = finishAfterMs;
			this.steered = [];
			this.abortOpts = null;
			this.aborted = false;
			this.running = true;
		}
		start(onEvent, onExit) {
			this.onEvent = onEvent;
			this.onExit = onExit;
			// three turns, cap is 2 → guard fires while the worker is mid-work
			this.onEvent({ type: "turn", turns: 1, finalText: "Now I'll make the edits. Batch 1:", usage: usage(1000) });
			this.onEvent({ type: "turn", turns: 1, finalText: "Now I'll make the edits. Batch 1: more work", usage: usage(1000) });
			this.onEvent({ type: "turn", turns: 1, finalText: "Now I'll make the edits. Batch 1: still working", usage: usage(1000) });
		}
		steer(m) {
			this.steered.push(m);
			if (this.reportText) {
				setTimeout(() => {
					if (!this.running) return;
					this.onEvent({ type: "turn", turns: 1, finalText: this.reportText, usage: usage(1000) });
					this.finish(0);
				}, this.finishAfterMs);
			}
			return this.running;
		}
		abort(opts) {
			this.aborted = true;
			this.abortOpts = opts ?? {};
			setTimeout(() => this.finish(null), this.finishAfterMs); // the ladder firing
		}
		finish(code) {
			if (!this.running) return;
			this.running = false;
			this.onExit({ code, stderr: "" });
		}
	}

	const reportBody = "### Digest\n- done: half the migration\n- remaining: the call sites\n";

	// (a) handoff arrives → the run waits for it (no abort command), settles clean
	{
		const lines = [];
		const t = new GraceTransport(reportBody, 40);
		const r = await runWorker({
			...base,
			config: { ...CFG, maxTurns: 2, handoffGraceMs: 45_000 },
			transport: t,
			onUpdate: (l) => lines.push(l),
		});
		check("handoff-waits-no-abort-command", t.aborted && t.abortOpts?.sendAbortCommand === false && t.abortOpts?.graceMs === 45_000, JSON.stringify(t.abortOpts));
		check(
			"handoff-requests-report-format",
			t.steered.some((s) => /ONLY your handoff report/.test(s) && /Needs Decision/.test(s)),
			t.steered.join("|").slice(0, 90),
		);
		check(
			"handoff-log-says-waiting",
			lines.some((l) => /handoff requested; waiting up to 45s/.test(l)),
			lines.join("|"),
		);
		check("handoff-report-arrived", r.failureReason === "max_turns" && r.finalText.includes("### Digest"), r.finalText.slice(0, 60));
	}

	// (b) no report arrives, the window expires → an explicit warning, and the
	// mid-sentence text is NOT presented as a conclusion
	{
		const lines = [];
		const t = new GraceTransport(null, 700); // nothing after the steer; ladder fires at 700ms
		const r = await runWorker({
			...base,
			config: { ...CFG, maxTurns: 2, handoffGraceMs: 3500 }, // expiry warning fires at 500ms, while the run lives
			transport: t,
			onUpdate: (l) => lines.push(l),
		});
		check(
			"handoff-window-expiry-warns",
			lines.some((l) => /handoff window expired/.test(l)),
			lines.join(" | ").slice(-120),
		);
		check("handoff-timeout-still-max-turns", r.failureReason === "max_turns" && r.turns >= 3, `reason=${r.failureReason} turns=${r.turns}`);
		check("handoff-no-phantom-report", !r.finalText.includes("### Digest"), r.finalText.slice(0, 40));
	}

	// (c) report arrives BEFORE the window closes → no expiry warning
	{
		const lines = [];
		const t = new GraceTransport(reportBody, 40);
		await runWorker({ ...base, config: { ...CFG, maxTurns: 2, handoffGraceMs: 3500 }, transport: t, onUpdate: (l) => lines.push(l) });
		check("handoff-report-arrives-no-expiry-warning", !lines.some((l) => /handoff window expired/.test(l)), lines.join(" | ").slice(-120));
	}

	// (d) no steer channel at all → immediate hard abort (no waiting)
	{
		const t = new GraceTransport(null, 5000);
		t.steer = () => false; // channel dead
		const r = await runWorker({ ...base, config: { ...CFG, maxTurns: 2, handoffGraceMs: 45_000 }, transport: t });
		check("handoff-no-channel-hard-abort", t.aborted && t.abortOpts?.graceMs === undefined && !t.running && r.failureReason === "max_turns", JSON.stringify(t.abortOpts));
	}

	// (e) the digest text itself
	const dr = noReportDigest({ reason: "max_turns", turns: 62, maxTurns: 60, lastText: "Now I'll make the edits. Batch 1: biome.json + index.ts:" });
	check(
		"noreport-digest-shape",
		dr.startsWith("no report: interrupted at turn 62 of 60") &&
			dr.includes("never wrote the report format") &&
			dr.includes("\"Now I'll make the edits.") &&
			dr.includes("NOT a conclusion"),
		dr.replace(/\n/g, " | ").slice(0, 150),
	);
	check(
		"noreport-digest-silence",
		noReportDigest({ reason: "max_turns", turns: 3, maxTurns: 2, lastText: "" }).includes("It produced no output at all."),
		noReportDigest({ reason: "max_turns", turns: 3, maxTurns: 2, lastText: "" }),
	);
	const dBudget = noReportDigest({
		reason: "context_budget_exceeded",
		turns: 9,
		maxTurns: 2,
		peakContextTokens: 130000,
		contextBudgetTokens: 128000,
		lastText: "x".repeat(500),
		excerptBytes: 40,
	});
	check(
		"noreport-digest-budget-shape",
		dBudget.startsWith("no report: interrupted over the context budget (130000 > 128000 tokens)") &&
			dBudget.trimEnd().endsWith('x…"') && // excerpt cut to its byte budget, marked
			Buffer.byteLength(dBudget, "utf8") < 320,
		`${Buffer.byteLength(dBudget, "utf8")} bytes: ${dBudget.slice(0, 60)}`,
	);
	// (f) the landed line inside a NO-REPORT digest (t3's untested leftover): a cap-hit
	// that landed work must read "what landed" BEFORE "what it was saying" — the ordering
	// is the point, since the quote is evidence and the counts are facts
	{
		const landed = { added: 41, deleted: 3, files: 2, unattributable: ["pre-dirty.txt"] };
		const dl = noReportDigest({ reason: "max_turns", turns: 62, maxTurns: 60, lastText: "Now I'll make the edits.", landed });
		const dlLines = dl.split("\n");
		const landedIdx = dlLines.findIndex((l) => l.startsWith("landed:"));
		const wordsIdx = dlLines.findIndex((l) => l.includes("Its last words"));
		check("noreport-digest-landed-line-present", landedIdx >= 0 && dl.includes("landed: +41 −3 in 2 files"), dl.replace(/\n/g, " | "));
		check("noreport-digest-landed-before-last-words", landedIdx >= 0 && wordsIdx >= 0 && landedIdx < wordsIdx, `landed@${landedIdx} words@${wordsIdx}`);
		// no landed record → byte-identical to the pre-landed shape (back-compat)
		check("noreport-digest-no-landed-unchanged", !noReportDigest({ reason: "max_turns", turns: 3, maxTurns: 2, lastText: "hi" }).includes("landed:"));
	}
}

// --------------------------------------------------- 17. mid-task steering channel
section("17. steer-channel");
{
	// A Hanging transport stays live until told otherwise, so a note can be sent while the
	// worker is mid-run — the state steer_worker and the /plan composer exist for.
	class HangingTransport {
		constructor() {
			this.steered = [];
			this.running = true;
		}
		start(onEvent, onExit) {
			this.onEvent = onEvent;
			this.onExit = onExit;
			this.onEvent({ type: "turn", turns: 1, finalText: "working", usage: usage(2000) });
			this.onEvent({ type: "turn", turns: 1, finalText: "still working", usage: usage(3000) });
		}
		steer(m) {
			this.steered.push(m);
			return this.running;
		}
		abort() {
			this.finish(null);
		}
		finish(code) {
			if (!this.running) return;
			this.running = false;
			this.onExit({ code, stderr: "" });
		}
	}

	const t = new HangingTransport();
	let sender; // undefined = never registered; null = revoked
	const lines = [];
	const p = runWorker({
		...base,
		transport: t,
		onUpdate: (l) => lines.push(l),
		onSteerable: (s) => {
			sender = s;
		},
	});
	await new Promise((r) => setTimeout(r, 30));
	check("steer-channel-registered", typeof sender === "function", String(sender));

	const okConductor = sender("the overlay suite is flaky, do not trust its green", "conductor");
	const okHuman = sender("user says: skip the README", "human");
	const okEmpty = sender("   ", "conductor");
	check("steer-delivered", okConductor === true && okHuman === true, `${okConductor}/${okHuman}`);
	check("steer-empty-refused", okEmpty === false, String(okEmpty));
	check(
		"steer-one-frame-per-note-labels-the-source",
		t.steered.length === 2 &&
			/^\[conductor note, turn 2\] /.test(t.steered[0]) &&
			t.steered[0].includes("do not trust its green") &&
			/^\[operator note, turn 2\] /.test(t.steered[1]) &&
			t.steered[1].includes("skip the README"),
		t.steered.map((s) => s.slice(0, 34)).join(" | "),
	);
	check("steer-says-it-is-not-authority", t.steered[0].includes("does not change your mission's acceptance criteria or your budgets"), t.steered[0].slice(-90));
	check(
		"steer-visible-in-the-tail",
		lines.some((l) => /↪ conductor note injected at turn 2/.test(l)) && lines.some((l) => /↪ human note injected at turn 2/.test(l)),
		lines.join(" | ").slice(-140),
	);

	t.finish(0);
	const r = await p;
	check(
		"steer-recorded-on-the-result",
		r.steerings?.length === 2 &&
			r.steerings[0].source === "conductor" &&
			r.steerings[0].turnAtSend === 2 &&
			r.steerings[0].text === "the overlay suite is flaky, do not trust its green" &&
			r.steerings[1].source === "human" &&
			r.steerings[1].human === true &&
			r.steerings[0].human === undefined &&
			/\d{4}-\d\d-\d\dT/.test(r.steerings[0].at),
		JSON.stringify(r.steerings),
	);
	check("steer-channel-revoked", sender === null, String(sender));

	// a run nobody steers carries no steerings field at all
	const clean = await runWorker({ ...base, transport: new FakeTransport([{ type: "turn", turns: 1, finalText: "### Digest\n- ok", usage: usage(500) }]) });
	check("steer-absent-when-unsteered", clean.steerings === undefined, JSON.stringify(clean.steerings));
	check("handoff-window-unset-when-cap-never-fired", clean.handoffMs === undefined, String(clean.handoffMs));
}

// ------------------------------------------------------------------ 18. worker runtime symbols
// Direct unit tests for the worker.ts runtime symbols no suite named before:
// isJsonObject (the JSONL frame predicate on the worker stdio channel — the
// untrusted-input boundary), summarizeToolCall (live-view line rendering),
// runGit (quiet git wrapper — AGENTS.md "Git noise in non-repo dirs"),
// gitChangedSinceSha (the layer UNDER the misattribution hazard: taskFileDelta
// charges every path git diff <preSha> <postSha> names, and cannot tell WHO
// moved HEAD), and syncSleepMs (blocking sleep of the synchronous recovery
// scan). taskFileDelta itself stays covered by section 10 — not duplicated.
section("18. worker-runtime-symbols");
// ---------------------------------------------------------------- isJsonObject
// The predicate gates every parsed worker-stdout line before any field read
// (mapEventLine / parseMessageEnd). Rejecting arrays/null/primitives is the
// load-bearing part; the __proto__ case pins what the predicate does NOT do.
check("jsonobj-accepts-empty-object", isJsonObject({}) === true);
check("jsonobj-accepts-plain-object", isJsonObject({ type: "session", id: "s" }) === true);
check(
	"jsonobj-rejects-arrays",
	isJsonObject([]) === false && isJsonObject([1, 2]) === false,
	"arrays are objects — the Array.isArray guard is what keeps an ev.type field-read off a list",
);
check("jsonobj-rejects-null", isJsonObject(null) === false, 'typeof null === "object" — the explicit null guard is load-bearing');
check(
	"jsonobj-rejects-primitives",
	isJsonObject("") === false && isJsonObject("session") === false && isJsonObject(0) === false && isJsonObject(true) === false && isJsonObject(undefined) === false,
	"incl. empty string (falsy but not object)",
);
check(
	"jsonobj-rejects-malformed-json-via-parse",
	(() => {
		try {
			return isJsonObject(JSON.parse('{"type":'));
		} catch {
			return "throws-before-predicate";
		}
	})() === "throws-before-predicate",
	"malformed JSON never reaches the predicate — JSON.parse throws first (mapEventLine's catch drops the line)",
);
check(
	"jsonobj-parses-jsonl-frames",
	isJsonObject(JSON.parse('{"type":"agent_settled"}')) === true &&
		isJsonObject(JSON.parse("[]")) === false &&
		isJsonObject(JSON.parse("null")) === false &&
		isJsonObject(JSON.parse('"x"')) === false &&
		isJsonObject(JSON.parse("3")) === false,
	"the predicate over JSON.parse output: objects pass, every other JSON value form fails",
);
// A frame whose key list includes __proto__/constructor: the predicate
// RETURNS TRUE (it is a shape check, not a sanitizer). That is safe only
// because JSON.parse does NOT invoke setters (the parsed __proto__ is a
// plain own property — prototype untouched) and because every reader here
// only reads named fields (ev.type, ev.args…), never writes keys into a
// shared object. Pinned so a future refactor that starts MERGING parsed
// frames into shared objects sees this test and re-thinks.
{
	const frame = JSON.parse('{"__proto__":{"polluted":"yes"},"constructor":"x"}');
	check(
		"jsonobj-proto-frame-accepted-but-inert",
		isJsonObject(frame) === true &&
			Object.getPrototypeOf(frame) === Object.prototype &&
			{}.polluted === undefined &&
			Object.prototype.polluted === undefined &&
			Object.hasOwn(frame, "__proto__"),
		"true (shape check), yet JSON.parse made __proto__ an own data property — prototype unchanged, nothing polluted",
	);
}

// ---------------------------------------------------------------- summarizeToolCall
// Live-view line renderer. Two truncation regimes coexist: the known-tool
// branches slice the FIELD at 80 chars (no ellipsis), the default branch
// truncates the stringified ARGS at 60 WITH an ellipsis. Both boundaries
// pinned just-under / exactly-at / just-over — this is where over-long args
// used to blow out the widget line.
check("summarize-bash", summarizeToolCall("bash", { command: "git status --porcelain" }) === "→ bash git status --porcelain");
check(
	"summarize-read-edit-write",
	summarizeToolCall("read", { file_path: "src/a.ts" }) === "→ read src/a.ts" &&
		summarizeToolCall("edit", { file_path: "b.ts" }) === "→ edit b.ts" &&
		summarizeToolCall("write", { path: "c.md" }) === "→ write c.md",
	"read/edit/write all render → <tool> <path>; read falls back to .path when .file_path is absent",
);
check(
	"summarize-read-filepath-wins-over-path",
	summarizeToolCall("read", { file_path: "real.ts", path: "other.ts" }) === "→ read real.ts",
	"the ?? ordering is file_path ?? path — pinned so a swap cannot silently re-point live lines",
);
check(
	"summarize-empty-or-absent-input",
	summarizeToolCall("bash", {}) === "→ bash " &&
		summarizeToolCall("read", {}) === "→ read " &&
		summarizeToolCall("bash", null) === "→ bash " &&
		summarizeToolCall("bash", undefined) === "→ bash ",
	"known tool + no/empty/null args → label + trailing space (empty field, not an error)",
);
check(
	"summarize-unknown-tool",
	summarizeToolCall("dispatch_task", { planId: "p", taskId: "t" }) === '→ dispatch_task {"planId":"p","taskId":"t"}',
	"unknown tool → JSON.stringify of the whole args object",
);
check(
	"summarize-unknown-tool-undefined-args-falls-back",
	summarizeToolCall("weird", undefined) === "→ weird" && summarizeToolCall("weird", () => 1) === "→ weird",
	"JSON.stringify(undefined) is undefined → s.length throws → catch yields the bare label (also for a non-serializable function arg)",
);
{
	// known-tool boundary: slice(0, 80), NO ellipsis
	const s79 = "a".repeat(79);
	const s80 = "b".repeat(80);
	const s81 = "c".repeat(81);
	check(
		"summarize-bash-truncation-80",
		summarizeToolCall("bash", { command: s79 }) === `→ bash ${s79}` &&
			summarizeToolCall("bash", { command: s80 }) === `→ bash ${s80}` &&
			summarizeToolCall("bash", { command: s81 }) === `→ bash ${"c".repeat(80)}`,
		"79 kept, 80 kept exactly, 81 → first 80 (silently, no ellipsis marker)",
	);
	// default-branch boundary: stringify longer than 60 → slice(0,60) + "…".
	// {"x":"<52 a>"} stringifies to exactly 60 chars; one more char → 61.
	const j60 = JSON.stringify({ x: "a".repeat(52) });
	const j61 = JSON.stringify({ x: "b".repeat(53) });
	check("summarize-truncation-fixture-lengths", j60.length === 60 && j61.length === 61, `stringified lengths are ${j60.length}/${j61.length} — must straddle the 60 boundary`);
	check(
		"summarize-unknown-truncation-60",
		summarizeToolCall("tool", { x: "a".repeat(52) }) === `→ tool ${j60}` && summarizeToolCall("tool", { x: "b".repeat(53) }) === `→ tool ${j61.slice(0, 60)}…`,
		"60 kept whole, 61 → first 60 + …",
	);
}

// ---------------------------------------------------------------- runGit
// The documented contract (AGENTS.md "Git noise in non-repo dirs"): a git
// call in a non-repo dir must NEVER leak `fatal: not a git repository` to
// the user's terminal, and must return null instead of throwing.
//
// The no-leak half of that is a property of DESCRIPTOR 2, so it is observed
// on descriptor 2: runGit runs in a CHILD process
// (test/helpers/rungit-child.mjs) whose fd 2 the parent captures with
// stdio:["ignore","pipe","pipe"]. The earlier revision of these two checks
// spied on the parent's `process.stderr.write` and so could not fail —
// execFileSync hands git the fd, and an "inherit" regression writes past
// any JS-level spy (measured: guard deleted, git's fatal leaked 7×, both
// checks still PASSed). Here a flipped stdio[2] lands in the capture.
{
	const dirs = [];
	try {
		const nonRepo = fs.mkdtempSync(path.join(os.tmpdir(), "pideleg-runGit-"));
		dirs.push(nonRepo);
		const childScript = path.join(repoRoot, "test/helpers/rungit-child.mjs");
		// PI_JITI pins the child to the SAME pi install this suite resolved
		// (the child inherits the faked HOME, so let it re-derive nothing)
		const spawnChild = (mode) =>
			spawnSync(process.execPath, [childScript, nonRepo, mode], {
				encoding: "utf8",
				timeout: 120_000,
				stdio: ["ignore", "pipe", "pipe"],
				env: { ...process.env, PI_JITI: jitiPath },
			});
		const parse = (out) => {
			try {
				return JSON.parse(String(out).trim().split("\n").pop() ?? "");
			} catch {
				return null;
			}
		};

		// guarded = the real runGit(); its fd 2 is what a terminal would see
		const guarded = spawnChild("guarded");
		const guardedReport = parse(guarded.stdout);
		const guardedFd2 = guarded.stderr ?? "";
		// ANTI-VACUITY: an empty capture must never count as a pass, so first
		// prove the child ran, reached runGit, and reported back. Without this
		// check a broken spawn would make the leak assertion true by absence.
		check(
			"rungit-nongit-child-ran",
			guarded.status === 0 && guardedReport?.ran === true && guardedReport.mode === "guarded",
			`status=${String(guarded.status)} signal=${String(guarded.signal)} report=${JSON.stringify(guardedReport)} stdout=${JSON.stringify(String(guarded.stdout).slice(0, 80))} stderr=${JSON.stringify(guardedFd2.slice(0, 120))}`,
		);
		check(
			"rungit-nongit-returns-null",
			guardedReport?.threw === "none" && guardedReport?.result === null,
			`child: threw=${JSON.stringify(guardedReport?.threw)} result=${JSON.stringify(guardedReport?.result)}`,
		);
		check(
			"rungit-nongit-no-stderr-leak",
			guardedReport?.ran === true && !/not a git repository|fatal:/.test(guardedFd2),
			`child fd 2 bytes during the call: ${JSON.stringify(guardedFd2.slice(0, 160)) || "(empty)"}`,
		);

		// Control on the CHANNEL (same dir, same spawn, same capture): the same
		// git call with stdio[2] = "inherit" — what a regression looks like —
		// must surface on the very fd the assertion above reads. If this fails,
		// the capture is dead and the no-leak pass above means nothing; it also
		// pins that git really writes that text here (else the regex could never
		// match and the no-leak check would pass vacuously).
		const unguarded = spawnChild("unguarded");
		const unguardedReport = parse(unguarded.stdout);
		const unguardedFd2 = unguarded.stderr ?? "";
		check(
			"rungit-teeth-check-guarded-vs-unguarded",
			unguardedReport?.ran === true && /not a git repository/.test(unguardedFd2) && !/not a git repository/.test(guardedFd2),
			`unguarded child fd 2: ${JSON.stringify(unguardedFd2.slice(0, 160)) || "(empty)"} | guarded child fd 2: ${JSON.stringify(guardedFd2.slice(0, 80)) || "(empty)"}`,
		);

		// normal-repo path: stdout captured verbatim (with trailing newline —
		// several call sites compare against "true\n" exactly), null on failure
		const r = fs.mkdtempSync(path.join(os.tmpdir(), "pideleg-runGit-repo-"));
		dirs.push(r);
		const git = (args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: r, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
		git(["init", "-b", "main"]);
		git(["config", "user.email", "test@example.com"]);
		git(["config", "user.name", "Test"]);
		check("rungit-repo-stdout", runGit(r, ["rev-parse", "--is-inside-work-tree"]) === "true\n", 'exact bytes incl. trailing newline — the !== "true\\n" guards depend on it');
		check("rungit-repo-failing-args-null", runGit(r, ["rev-parse", "--verify", "no-such-ref"]) === null, "non-zero exit inside a repo → null, no throw");
		check("rungit-bad-cwd-null", runGit(path.join(r, "no-such-dir"), ["status"]) === null, "nonexistent cwd → null too (ENOENT is also just an error)");
	} finally {
		for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------- gitChangedSinceSha
// The layer under the misattribution hazard. Pins the OBSERVED shape in all
// four directions; which of those shapes is "correct" is taskFileDelta's
// problem (section 10), not this function's — here it is pinned by test,
// not only by AGENTS.md prose.
{
	const dirs = [];
	try {
		const mk = (withCommit) => {
			const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pideleg-gcss-"));
			const git = (args) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
			git(["init", "-b", "main"]);
			git(["config", "user.email", "test@example.com"]);
			git(["config", "user.name", "Test"]);
			if (withCommit) {
				fs.writeFileSync(path.join(dir, "a.txt"), "one\ntwo\nthree\nfour\nfive\n");
				git(["add", "a.txt"]);
				git(["commit", "-m", "init"]);
			}
			return { dir, git };
		};

		// non-repo → [] regardless of sha (the guard, not the diff, decides)
		const off = fs.mkdtempSync(path.join(os.tmpdir(), "pideleg-gcss-off-"));
		dirs.push(off);
		check("gcss-nongit-empty", JSON.stringify(gitChangedSinceSha(off, "HEAD")) === "[]");

		// (a) HEAD did NOT move during the window: dirty edit + untracked file
		// both named, tracked-diff first, untracked second, deduplicated.
		{
			const { dir, git } = mk(true);
			dirs.push(dir);
			const sha = git(["rev-parse", "HEAD"]).trim();
			fs.writeFileSync(path.join(dir, "a.txt"), "one\nTWO\nthree\nfour\nfive\n");
			fs.writeFileSync(path.join(dir, "u.txt"), "u\n");
			const got = gitChangedSinceSha(dir, sha);
			check("gcss-head-still-moved-nothing", git(["rev-parse", "HEAD"]).trim() === sha, "sanity: this window moved no HEAD");
			check("gcss-window-a-unmoved-head", JSON.stringify(got) === JSON.stringify(["a.txt", "u.txt"]), JSON.stringify(got));

			// (b) HEAD MOVED because of a commit INSIDE the window: a tracked
			// file committed by (here) the conductor still appears against the
			// OLD sha — git diff <sha> cannot tell whose commit moved HEAD, so
			// this path WOULD be charged to whoever asks about the window.
			// This is the misattribution hazard's exact shape.
			git(["add", "a.txt"]);
			git(["commit", "-m", "conductor committed mid-window"]);
			const moved = gitChangedSinceSha(dir, sha);
			check(
				"gcss-window-b-head-moved-still-names-committed-path",
				git(["rev-parse", "HEAD"]).trim() !== sha && moved.includes("a.txt") && moved.includes("u.txt"),
				`sha=${sha.slice(0, 8)} moved=${JSON.stringify(moved)} — committed path STILL charged vs the old sha; the untracked one remains (status-based)`,
			);
			// from the NEW sha the committed change is invisible: identical
			// window, opposite verdict — "which sha you diffed" decides the
			// charge, not who did the work
			const newSha = git(["rev-parse", "HEAD"]).trim();
			check(
				"gcss-window-b-from-new-sha-committed-path-invisible",
				JSON.stringify(gitChangedSinceSha(dir, newSha)) === JSON.stringify(["u.txt"]),
				`from the post-commit sha the window reads as: ${JSON.stringify(gitChangedSinceSha(dir, newSha))}`,
			);

			// dirty-but-uncommitted also survives a HEAD move into the NEW sha's
			// view (the two channels — tracked diff + untracked status — are independent)
			fs.writeFileSync(path.join(dir, "a.txt"), "post-commit edit\n");
			check(
				"gcss-window-b-dirty-after-move",
				JSON.stringify(gitChangedSinceSha(dir, newSha)) === JSON.stringify(["a.txt", "u.txt"]),
				JSON.stringify(gitChangedSinceSha(dir, newSha)),
			);
		}

		// rename (R status): `git diff --name-only <sha>` on a rename reports
		// ONLY the destination path (git's own rename detection, default on for
		// a --name-only diff of a staged rename), so the source path NEVER
		// appears. A caller counting "files since sha" sees 1, not 2.
		{
			const { dir, git } = mk(true);
			dirs.push(dir);
			const sha = git(["rev-parse", "HEAD"]).trim();
			git(["mv", "a.txt", "b.txt"]);
			const got = gitChangedSinceSha(dir, sha);
			check(
				"gcss-rename-names-destination-only",
				JSON.stringify(got) === JSON.stringify(["b.txt"]),
				`observed: ${JSON.stringify(got)} — porcelain would say "R  a.txt -> b.txt", but the diff-based channel names only the destination; a similarity-poor rename (below git's threshold) WOULD split into del+add`,
			);
			// a rename detection CANNOT see (wholly different content) reads as
			// delete+add — two paths charged, both of them real
			git(["mv", "b.txt", "c.txt"]);
			fs.writeFileSync(path.join(dir, "c.txt"), "entirely\ndifferent\ncontent\nnow\n");
			const split = gitChangedSinceSha(dir, sha);
			check("gcss-low-similarity-rename-charges-both-paths", split.includes("a.txt") && split.includes("c.txt") && !split.includes("b.txt"), JSON.stringify(split));
		}
	} finally {
		for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------- syncSleepMs
// The recovery scan's blocking sleep (Atomics.wait on a fresh
// SharedArrayBuffer). Pinned NOT to return early, with a deliberately
// generous lower bound (40 of 50ms) and a small duration, so a loaded
// machine cannot flake it and the suite watchdog is never at risk.
{
	const t0 = Date.now();
	const ret = syncSleepMs(50);
	const elapsed = Date.now() - t0;
	check("syncsleep-no-early-return", elapsed >= 40, `elapsed=${elapsed}ms for a 50ms sleep (lower bound 40ms — timing-only assertion, tolerant of scheduler slop)`);
	check("syncsleep-returns-undefined", ret === undefined);
	// zero must not hang or throw (the recovery scan can compute 0)
	const t1 = Date.now();
	syncSleepMs(0);
	check("syncsleep-zero-returns-immediately", Date.now() - t1 < 200, `elapsed=${Date.now() - t1}ms`);
}

const failures = check.failures;
console.log(failures === 0 ? "ALL GUARD TESTS PASSED" : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
