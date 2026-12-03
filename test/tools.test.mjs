/**
 * PiDelegation — conductor tools unit tests (no LLM, no network).
 *
 * Run from anywhere:  node test/tools.test.mjs
 *
 * Loads the extension entry via pi's bundled jiti (see guards.test.mjs) with a
 * fake ExtensionAPI + fake HOME, and drives the plan lifecycle tools:
 * start_plan → plan_status → set_outlook → dispatch_task validation →
 * complete_plan → ownership release, plus protocol injection.
 * Also covers /plan command registration + non-TUI text summary, outlook
 * staleness heuristic, plan summary text, dispatch_task tool-row renderers
 * (live partial + expanded result), and a headless /plan overlay pass, plus
 * KV-stable always-active tools — all eight tools stay active for the whole
 * session and setActiveTools is never called across a full
 * start_plan → dispatch → complete_plan lifecycle.
 *
 * NOTE: dispatch_task is NOT run end-to-end here (it spawns a real worker);
 * its live behavior is covered by the integration drills under test/scripts
 * + guards.test.mjs.
 *
 * Jiti locator, watchdog, and check-counter come from the shared harness
 * (test/helpers/harness.mjs); the pi locator below (version report +
 * spawn-smoke) is suite-local.
 */
import { execSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createCheck, createWatchdog, findPiInstalls, importCreateJiti } from "./helpers/harness.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------- watchdog
// Hard per-suite wall-clock cap + section tracking (see helpers/harness.mjs).
const wd = createWatchdog({ capMs: 180000 });
const section = wd.section;

// pi locator: the shared harness locator (helpers/harness.mjs) resolves the pi
// install (plain global npm install OR the managed ~/.pi/agent installer
// layout); this suite only needs the package dir, for the version report and
// the spawn-smoke. Returns { pkgRoot, version, cli } or null when pi cannot be
// located at all.
function fromPiPkgRoot(pkgRoot) {
	const pj = path.join(pkgRoot, "package.json");
	let version = null;
	let cli = null;
	try {
		const meta = JSON.parse(fs.readFileSync(pj, "utf8"));
		version = meta.version ?? null;
		const b = meta.bin;
		const rel = (typeof b === "string" ? b : b && (b.pi ?? Object.values(b)[0])) || null;
		if (rel) cli = path.join(pkgRoot, rel);
	} catch {
		/* unparseable package.json */
	}
	return { pkgRoot, version, cli };
}
// Evaluated while the REAL HOME is still in effect (the locator's last
// candidate is a path under os.homedir()); the suite fakes HOME below.
const piInstalls = findPiInstalls();
function locatePi() {
	for (const { pkgDir } of piInstalls) {
		if (pkgDir && fs.existsSync(path.join(pkgDir, "package.json"))) return fromPiPkgRoot(pkgDir);
	}
	return null;
}

// pi's own node_modules: where its bundled typebox / pi-tui live (aliased into
// the jiti load below instead of installing our own copies).
const piBase =
	(piInstalls.find((i) => fs.existsSync(path.join(i.nodeModulesDir, "typebox"))) ?? piInstalls[0])?.nodeModulesDir ??
	path.join(os.homedir(), ".local", "lib", "node_modules", "@earendil-works", "pi-coding-agent", "node_modules");

const { createJiti } = await importCreateJiti();

// Real home first (for locating pi's packages), then fake HOME so plans +
// agent config never touch the real ~/.pi
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pideleg-tools-"));
process.env.HOME = tmpHome;

// Stub for @earendil-works/pi-coding-agent (the extension only uses
// CONFIG_DIR_NAME + getAgentDir from it; everything else is type-only).
const stubFile = path.join(tmpHome, "pi-coding-agent-stub.mjs");
fs.writeFileSync(
	stubFile,
	`import * as path from "node:path";
import * as os from "node:os";
export const CONFIG_DIR_NAME = ".pi";
export const getAgentDir = () => path.join(os.homedir(), CONFIG_DIR_NAME, "agent");
`,
);

// GLOBAL config fixture (fake home): a "glob" profile that appears ONLY in the
// frozen, registration-time dispatch_task description (global-only summary).
// Repo configs written later in the tests override/extend it — the per-result
// echoes must carry the repo-EFFECTIVE table, not the description's.
{
	const agentDir = path.join(tmpHome, ".pi", "agent");
	fs.mkdirSync(agentDir, { recursive: true });
	fs.writeFileSync(
		path.join(agentDir, "delegation.json"),
		JSON.stringify({
			// keep this suite's pre-gate behavior as-is (regression baseline);
			// the review gate itself is tested explicitly in the "t2-review-gate" section.
			reviewGate: "off",
			profiles: { glob: { model: "unsloth/global-only-model", thinking: null, contextBudgetTokens: 111000 } },
		}),
	);
}

const jiti = createJiti(import.meta.url, {
	// interopDefault: false → require() returns the raw module.exports object
	// (no read-caching interop proxy), so the runWorker swaps below stay visible
	// to index.ts across multiple installs/restores.
	interopDefault: false,
	alias: {
		"@earendil-works/pi-coding-agent": stubFile,
		typebox: path.join(piBase, "typebox", "build", "index.mjs"),
		"@earendil-works/pi-tui": path.join(piBase, "@earendil-works", "pi-tui", "dist", "index.js"),
	},
});

const { default: registerExtension } = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "index.ts"));

// ---------------------------------------------------------------- fakes
section("fakes");

const scratchRepo = path.join(tmpHome, "scratch-repo");
fs.mkdirSync(scratchRepo, { recursive: true });
// scratch repo is a REAL (initially clean) git repo so the gitRecord paths and
// the dispatch WORKING STATE preamble (DESIGN.md §10) are exercised for real
{
	const git = (args) => execSync(`git ${args}`, { cwd: scratchRepo, stdio: ["ignore", "pipe", "ignore"] });
	git("init -b main");
	git("config user.email test@example.com");
	git("config user.name Test");
	fs.writeFileSync(path.join(scratchRepo, "seed.txt"), "seed\n");
	git("add seed.txt");
	git("commit -m init");
}

const fakeSessionFile = path.join(tmpHome, "sessions", "fake-session.jsonl");

const tools = {};
const commands = {};
const eventHandlers = {};
const sentMessages = [];
const sentUserMessages = [];
// review-evidence sink: the evidence store persists every lifecycle entry through
// pi's appendEntry, so capturing it here is the only observation channel for the
// gate's evidence log (and how the two approval channels are compared)
const evidenceEntries = [];
// pi makes freshly registered tools active by default and the extension
// never trims them — all eight delegation tools stay active for the session
// (KV-stable: setActiveTools must never be called)
// the harness's view of pi's active tool set: everything the extension registers (the
// real ctx starts with these active; the extension never calls setActiveTools)
let activeTools = [
	"read",
	"bash",
	"edit",
	"write",
	"grep",
	"find",
	"ls",
	"start_plan",
	"dispatch_task",
	"steer_worker",
	"dispatch_scout",
	"set_outlook",
	"set_plan_notes",
	"complete_plan",
	"plan_status",
];
const setActiveCalls = [];
const widgetCalls = [];
const notifications = [];

const piEventListeners = {};
const fakePi = {
	on: (name, handler) => {
		const list = eventHandlers[name] ?? [];
		list.push(handler);
		eventHandlers[name] = list;
	},
	registerTool: (def) => {
		tools[def.name] = def;
	},
	registerCommand: (name, def) => {
		commands[name] = def;
	},
	events: {
		on: (channel, cb) => {
			const l = piEventListeners[channel] ?? [];
			l.push(cb);
			piEventListeners[channel] = l;
		},
	}, // pi event-bus listeners
	getActiveTools: () => [...activeTools],
	setActiveTools: (names) => {
		setActiveCalls.push([...names]);
		activeTools = [...names];
	},
	sendMessage: (msg, _opts) => {
		sentMessages.push(msg);
	},
	sendUserMessage: (content, options) => {
		sentUserMessages.push({ content, options });
		return Promise.resolve();
	},
	appendEntry: (customType, data) => {
		evidenceEntries.push({ type: customType, data });
	},
};

const fakeCtx = {
	cwd: scratchRepo,
	hasUI: true,
	model: null,
	thinkingLevel: "off",
	sessionManager: {
		getSessionFile: () => fakeSessionFile,
		buildContextEntries: () => [],
	},
	ui: {
		setWidget: (id, content) => widgetCalls.push([id, content]),
		notify: (text, level) => notifications.push([text, level]),
		setStatus: () => {},
	},
};

registerExtension(fakePi);

// fire session_start (fresh session, nothing on disk yet)
for (const h of eventHandlers.session_start ?? []) await h({}, fakeCtx);

// ---------------------------------------------------------------- checks
section("checks (lifecycle)");

const check = createCheck(wd, { dashExtra: true });

// ---------------------------------------------------------------- installed-pi version (informational)
section("p2-pi-version");
{
	// Not a pin: pi releases often, and a docs/tooling repo must not go red
	// every time it does. The suites below ARE the compatibility signal — run
	// them after a pi upgrade (and the load check in the README) and fix what
	// breaks; the version is printed so a failure report says what it broke on.
	const pi = locatePi();
	const installed = pi ? pi.version : null;
	console.log(`INFO pi-version — running against pi ${installed ?? "(not located by the locator)"}`);
	check("pi-locator-found", pi != null, installed ? `located pi ${installed}` : "no pi package.json version found by locator");
}

// ---------------------------------------------------------------- spawn-smoke (bogus model) — pi locator + real pi child
section("p9-spawn-smoke");
{
	const P9_TIMEOUT_MS = 30000; // hard cap; bogus-model pi exits in <1s, this is belt-and-braces
	const pi = locatePi();
	if (!pi?.cli) {
		console.log("SKIP p9-spawn-smoke — pi CLI could not be located on this machine");
	} else {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pideleg-p9-"));
		const session = path.join(tmp, "sess.jsonl");
		fs.writeFileSync(session, "");
		let pid = null;
		let code = null;
		let writeThrew = false;
		let killedByTimeout = false;
		const child = spawn(process.execPath, [pi.cli, "--mode", "rpc", "--session", session, "--model", "bogus/p9-no-such-model"], {
			cwd: tmp,
			shell: false,
			stdio: ["pipe", "pipe", "pipe"],
		});
		pid = child.pid ?? null;
		child.stdout.on("data", () => {}); // drain
		child.stderr.on("data", () => {}); // drain
		child.stdin.on("error", () => {}); // EPIPE when the bogus-model pi exits early — never throw
		child.on("error", () => {}); // spawn error — never uncaught
		const killer = setTimeout(() => {
			killedByTimeout = true;
			try {
				child.kill("SIGKILL");
			} catch {
				/* gone */
			}
		}, P9_TIMEOUT_MS);
		const exited = new Promise((resolve) => {
			child.on("close", (c) => {
				code = c;
				clearTimeout(killer);
				resolve();
			});
		});
		try {
			child.stdin.write(JSON.stringify({ type: "prompt", message: "p9 smoke" }) + "\n");
		} catch {
			writeThrew = true;
		}
		await exited;
		check("p9-spawn-pid", typeof pid === "number" && pid > 0, `pid=${pid}`);
		check("p9-spawn-exited-in-time", !killedByTimeout, `killedByTimeout=${killedByTimeout} code=${code}`);
		check("p9-spawn-exit-code-is-number", typeof code === "number", `code=${code} type=${typeof code}`);
		check("p9-spawn-exit-nonzero", typeof code === "number" && code !== 0, `code=${code} (observed: bogus model → pi exits 1, "Model ... not found" on stderr, no stdout)`);
		check("p9-spawn-write-did-not-throw", !writeThrew, writeThrew ? "stdin.write threw" : "write ok");
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

const readPlan = (id) => JSON.parse(fs.readFileSync(path.join(tmpHome, ".pi", "plans", id, "plan.json"), "utf8"));
let secondPlanId = null;

// all tools registered (dispatch_scout was once missing from this list — steer_worker
// extended it, and now set_plan_notes: the gap stays closed so a dropped registration
// actually fails here)
check(
	"tools-registered",
	["start_plan", "dispatch_task", "steer_worker", "set_outlook", "set_plan_notes", "complete_plan", "plan_status", "dispatch_scout"].every((n) => tools[n]),
	Object.keys(tools).join(","),
);

// all tools active right after load (no plan), setActiveTools never called
check(
	"tools-always-active-idle",
	["start_plan", "dispatch_task", "steer_worker", "set_outlook", "set_plan_notes", "complete_plan", "plan_status", "dispatch_scout"].every((n) => activeTools.includes(n)) &&
		setActiveCalls.length === 0,
	activeTools.join(","),
);

// start_plan
let planId;
{
	const res = await tools.start_plan.execute("tc1", { goal: "Tools unit test", outlook: ["A", "B"] }, new AbortController().signal, () => {}, fakeCtx);
	planId = res.details.planId;
	const plan = readPlan(planId);
	check(
		"start-plan",
		plan.status === "active" && plan.repo === scratchRepo && plan.outlook.length === 2 && plan.ownerSession === fakeSessionFile,
		JSON.stringify({ status: plan.status, outlook: plan.outlook, ownerSession: plan.ownerSession }),
	);
	check(
		"start-plan-protocol-sent",
		sentMessages.some((m) => m.customType === "delegation-protocol"),
		`${sentMessages.length} message(s)`,
	);
	check(
		"plan-tools-still-active",
		activeTools.includes("dispatch_task") && activeTools.includes("set_outlook") && activeTools.includes("complete_plan") && setActiveCalls.length === 0,
		`active=${activeTools.length} · setActiveTools calls: ${setActiveCalls.length}`,
	);
	check(
		"widget-set",
		widgetCalls.some(([, l]) => Array.isArray(l) && l[0].includes("idle")),
		JSON.stringify(widgetCalls.at(-1)),
	);
}

// start_plan again → ownership error
{
	let threw = null;
	try {
		await tools.start_plan.execute("tc2", { goal: "Second plan" }, new AbortController().signal, () => {}, fakeCtx);
	} catch (e) {
		threw = e.message;
	}
	check("start-plan-ownership", /already owns active plan/.test(threw ?? ""), threw ?? "no throw");
}

// the rejected second start_plan must be a CLEAN refusal — pin the
// actual behavior: no fresh plan appears on disk and the first plan is untouched.
{
	const planDirs = fs.readdirSync(path.join(tmpHome, ".pi", "plans"));
	check("refused-start-leaves-one-plan", planDirs.length === 1 && planDirs[0] === planId, planDirs.join(","));
	const untouched = readPlan(planId);
	check(
		"refused-start-leaves-original-plan-untouched",
		untouched.status === "active" && untouched.goal === "Tools unit test" && untouched.outlook.length === 2,
		JSON.stringify({ status: untouched.status, goal: untouched.goal, outlook: untouched.outlook }),
	);
}

// plan_status shows the active plan
{
	const res = await tools.plan_status.execute("tc3", {}, new AbortController().signal, () => {}, fakeCtx);
	const text = res.content[0].text;
	check("plan-status", text.includes(`Active plan: ${planId}`) && text.includes("outlook (2): A · B"), text.slice(0, 80));
}

// set_outlook replaces the outlook
// one block per section is this file's layout (a section's consts stay out of
// module scope and out of the neighbours' reach); this one declares none today
// so the finding is style-only — the block is kept for that uniform shape
// biome-ignore lint/complexity/noUselessLoneBlockStatements: deliberate per-section scope block, house test layout
{
	await tools.set_outlook.execute("tc4", { titles: ["A2", "B2", "C2"] }, new AbortController().signal, () => {}, fakeCtx);
	check(
		"set-outlook",
		readPlan(planId)
			.outlook.map((o) => o.title)
			.join(",") === "A2,B2,C2",
		JSON.stringify(readPlan(planId).outlook),
	);
}

// dispatch_task validation errors (no worker spawned)
{
	let threw = null;
	try {
		await tools.dispatch_task.execute("tc5", { mission: "m", attachReports: ["t9"] }, new AbortController().signal, () => {}, fakeCtx);
	} catch (e) {
		threw = e.message;
	}
	check("dispatch-attach-unknown", /unknown task or missing report "t9"/.test(threw ?? ""), threw ?? "no throw");

	threw = null;
	try {
		await tools.dispatch_task.execute("tc6", { mission: "m", resumeTaskId: "t9" }, new AbortController().signal, () => {}, fakeCtx);
	} catch (e) {
		threw = e.message;
	}
	check("dispatch-resume-unknown", /unknown task "t9"/.test(threw ?? ""), threw ?? "no throw");

	// the parameter description must name the guard's FULL resumable set —
	// a done (over budget) task is resumable, and the description used to omit it
	{
		const desc = tools.dispatch_task.parameters?.properties?.resumeTaskId?.description ?? "";
		check(
			"resume-desc-covers-overbudget-and-inquiry",
			// the point is that the description teaches BOTH uses: recovery (incl. the
			// non-obvious done-but-over-budget case) and inquiry into a done task's evidence.
			// Drop either clause and this fails, so the affordance cannot silently vanish.
			desc.includes("failed/interrupted/cancelled") &&
				/done one that finished over budget/.test(desc) &&
				desc.includes("reportMissing") &&
				desc.includes("(a) RECOVERY") &&
				desc.includes("(b) INQUIRY"),
			desc,
		);
	}

	// attachReports byte-overflow rejection (§7.3): craft a task with a report
	// larger than maxAttachedReportBytes (32KB default) on disk
	{
		const taskDir = path.join(tmpHome, ".pi", "plans", planId, "tasks", "t1");
		fs.mkdirSync(taskDir, { recursive: true });
		fs.writeFileSync(path.join(taskDir, "report.md"), "x".repeat(40_000));
		const pj = path.join(tmpHome, ".pi", "plans", planId, "plan.json");
		const planJson = JSON.parse(fs.readFileSync(pj, "utf8"));
		planJson.tasks.push({
			id: "t1",
			title: "big",
			mission: "m",
			attachedReports: [],
			status: "done",
			failureReason: null,
			reportPath: path.join(taskDir, "report.md"),
			sessionPath: path.join(taskDir, "session.jsonl"),
		});
		fs.writeFileSync(pj, JSON.stringify(planJson, null, 2) + "\n");

		threw = null;
		try {
			await tools.dispatch_task.execute("tc6b", { mission: "m", attachReports: ["t1"] }, new AbortController().signal, () => {}, fakeCtx);
		} catch (e) {
			threw = e.message;
		}
		check("dispatch-attach-overflow", /exceeding maxAttachedReportBytes 32768/.test(threw ?? ""), threw ?? "no throw");
		// the rejection must also name the way out: on a long plan five attached
		// reports overflow the cap, so the message has to say that writing report
		// PATHS into the mission text is what actually works
		check(
			"dispatch-attach-overflow-names-path-alternative",
			/report paths in the mission|report PATHS/i.test(threw ?? "") && (threw ?? "").includes("tasks/<id>/report.md"),
			(threw ?? "").slice(-170),
		);
		// no task may have been created for the rejected dispatch
		check("dispatch-attach-overflow-no-task", JSON.parse(fs.readFileSync(pj, "utf8")).tasks.length === 1);
	}
}

// protocol (re)injection via before_agent_start
{
	const handler = eventHandlers.before_agent_start?.at(-1);
	check("before-agent-start-registered", typeof handler === "function");
	const injection = await handler({}, fakeCtx);
	check("protocol-injected-when-missing", injection?.message?.customType === "delegation-protocol" && injection.message.display === false, injection?.message ? "message" : "none");
	fakeCtx.sessionManager.buildContextEntries = () => [{ type: "custom_message", customType: "delegation-protocol", content: "x", display: false }];
	const second = await handler({}, fakeCtx);
	check("protocol-not-duplicated", second === undefined, second ? JSON.stringify(second).slice(0, 60) : "undefined");
	fakeCtx.sessionManager.buildContextEntries = () => [];
}

// complete_plan writes final-report.md, marks complete, releases ownership
{
	const res = await tools.complete_plan.execute("tc7", { summary: "Summary of verification." }, new AbortController().signal, () => {}, fakeCtx);
	const plan = readPlan(planId);
	const finalReport = path.join(tmpHome, ".pi", "plans", planId, "final-report.md");
	check(
		"complete-plan",
		plan.status === "complete" && fs.existsSync(finalReport) && res.details.finalReport === finalReport,
		JSON.stringify({ status: plan.status, finalReport: res.details.finalReport }),
	);
	const reportText = fs.readFileSync(finalReport, "utf8");
	check(
		"final-report-content",
		reportText.includes("## Summary") &&
			reportText.includes("Summary of verification.") &&
			reportText.includes("## Open Issues / Needs Decision") &&
			reportText.includes("## Plan commits"),
		reportText.slice(0, 60).replace(/\n/g, " "),
	);
	check(
		"plan-tools-still-active-after-complete",
		["start_plan", "dispatch_task", "set_outlook", "complete_plan", "plan_status"].every((n) => activeTools.includes(n)) && setActiveCalls.length === 0,
		`setActiveTools calls: ${setActiveCalls.length}`,
	);
	check("widget-cleared", widgetCalls.at(-1)?.[1] === undefined, JSON.stringify(widgetCalls.at(-1)));
	check(
		"notification",
		notifications.some(([t, l]) => t.includes("completed") && l === "info"),
		JSON.stringify(notifications.at(-1)),
	);

	// ownership released → a new plan can start in the same session
	const res2 = await tools.start_plan.execute("tc8", { goal: "After completion" }, new AbortController().signal, () => {}, fakeCtx);
	check("ownership-released", res2.details.planId !== planId && readPlan(res2.details.planId).status === "active", res2.details.planId);
	secondPlanId = res2.details.planId;
}

// ---------------------------------------------------------------- /plan overlay + rendering checks
section("/plan overlay + rendering");

// ui module (same jiti instance → same module cache as index.ts)
const ui = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "ui.ts"));
const fakeTheme = { fg: (_c, t) => t, bold: (t) => t };

// outlook staleness heuristic (§9.2)
{
	const fakePlan = {
		id: "20260819-000000-overlay-test",
		goal: "Overlay unit test",
		repo: scratchRepo,
		status: "active",
		outlook: ["Polish chapter03", "Fix typos", "Keep me", "ab"],
		tasks: [
			{ id: "t1", title: "Polish chapter03", status: "done" },
			{ id: "t2", title: "Fix typos in ch05", status: "failed" },
			{ id: "t3", title: "Keep me running", status: "running" },
		],
	};
	const m = ui.staleOutlookMarkers(fakePlan);
	check("stale-outlook-markers", m.get(0) === "t1" && m.get(1) === "t2" && !m.has(2) && !m.has(3), JSON.stringify([...m.entries()]));
}

// plan text summary (non-TUI /plan)
{
	const plan = readPlan(secondPlanId);
	const text = ui.planSummaryText(plan);
	check(
		"plan-summary-text",
		text.includes(`Plan ${plan.id} — ${plan.status}`) && text.includes(`goal: ${plan.goal}`) && text.includes("outlook"),
		text.slice(0, 80).replace(/\n/g, " "),
	);
}

// dispatch_task tool-row renderers (§9.3)
{
	const live = ui.dispatchRenderResult(
		{
			content: [{ type: "text", text: "x" }],
			details: { live: { taskId: "t4", title: "Polish chapter04", toolLine: "→ bash wc -l f.md", tail: "working on it", peakContextTokens: 41234, budgetTokens: 96000, turns: 3 } },
		},
		{ expanded: false, isPartial: true },
		fakeTheme,
	);
	const ptext = live.render(160).join("\n");
	check(
		"render-row-live",
		ptext.includes("⏳ t4 Polish chapter04") && ptext.includes("→ bash wc -l f.md") && ptext.includes("ctx 41k/96k ▓▓▓░░░░░ 43%") && ptext.includes("turn 3"),
		ptext.replace(/\n/g, " | ").slice(0, 120),
	);
	const details = {
		status: "done",
		taskId: "t1",
		title: "Scan",
		digest: "### Digest\n- a\n- b\n- c\n- d",
		changedFiles: ["x.md", "y.md"],
		turns: 2,
		peakContextTokens: 41234,
		usage: { input: 1000, output: 200, cacheRead: 3000, cacheWrite: 0 },
		reportPath: "/tmp/r.md",
		durationMs: 123456,
		openIssues: ["decide X"],
	};
	const expanded = ui.dispatchRenderResult({ content: [], details }, { expanded: true, isPartial: false }, fakeTheme);
	const etext = expanded.render(160).join("\n");
	check(
		"render-row-result-expanded",
		etext.includes("✓ t1 Scan") && etext.includes("- d") && etext.includes("2m3s") && etext.includes("2 file(s)") && etext.includes("decide X") && etext.includes("/tmp/r.md"),
		etext.replace(/\n/g, " | ").replace(/ {2,}/g, " ").slice(0, 120),
	);
	const collapsed = ui.dispatchRenderResult({ content: [], details }, { expanded: false, isPartial: false }, fakeTheme);
	const ctext = collapsed.render(160).join("\n");
	check("render-row-result-collapsed", !ctext.includes("- d") && !ctext.includes("decide X") && ctext.includes("- b"));

	// graceful-finish: color-recording theme — the ctx line's color is captured with it
	const paintLog = [];
	const recTheme = {
		fg: (c, t) => {
			paintLog.push([c, t]);
			return t;
		},
		bold: (t) => t,
	};

	// live row mid-value under the budget: 41k/131k → 31%, 3 filled cells, dim color
	paintLog.length = 0;
	const liveMid = ui.dispatchRenderResult(
		{
			content: [{ type: "text", text: "x" }],
			details: { live: { taskId: "t4", title: "Polish chapter04", tail: "working", peakContextTokens: 41234, budgetTokens: 131072, turns: 3 } },
		},
		{ expanded: false, isPartial: true },
		recTheme,
	);
	const lmidText = liveMid.render(160).join("\n");
	check(
		"render-row-live-mid-value",
		lmidText.includes("ctx 41k/131k ▓▓▓░░░░░ 31%") && paintLog.some(([c, t]) => c === "dim" && t.includes("ctx 41k/131k ▓▓▓░░░░░ 31%")),
		lmidText.replace(/\n/g, " | ").slice(0, 120),
	);

	// live row under the 75% tier: dim color
	paintLog.length = 0;
	const liveDim = ui.dispatchRenderResult(
		{
			content: [{ type: "text", text: "x" }],
			details: { live: { taskId: "t4", title: "Polish chapter04", tail: "working", peakContextTokens: 41234, budgetTokens: 128000, turns: 3 } },
		},
		{ expanded: false, isPartial: true },
		recTheme,
	);
	const ldimText = liveDim.render(160).join("\n");
	check(
		"render-row-live-under-tier-dim",
		ldimText.includes("ctx 41k/128k ▓▓▓░░░░░ 32%") && paintLog.some(([c, t]) => c === "dim" && t.includes("ctx 41k/128k ▓▓▓░░░░░ 32%")),
		ldimText.replace(/\n/g, " | ").slice(0, 120),
	);

	// live row at/over the 75% tier: warning color
	paintLog.length = 0;
	const liveWarn = ui.dispatchRenderResult(
		{
			content: [{ type: "text", text: "x" }],
			details: { live: { taskId: "t4", title: "Polish chapter04", tail: "wrapping up", peakContextTokens: 97000, budgetTokens: 128000, turns: 41 } },
		},
		{ expanded: false, isPartial: true },
		recTheme,
	);
	const lwarnText = liveWarn.render(160).join("\n");
	check(
		"render-row-live-warning-tier",
		lwarnText.includes("ctx 97k/128k ▓▓▓▓▓▓░░ 76%") && paintLog.some(([c, t]) => c === "warning" && t.includes("ctx 97k/128k ▓▓▓▓▓▓░░ 76%")),
		lwarnText.replace(/\n/g, " | ").slice(0, 120),
	);

	// unknown budget: bare `ctx NNk` fallback, no NaN/undefined
	paintLog.length = 0;
	const liveNoBudget = ui.dispatchRenderResult(
		{ content: [{ type: "text", text: "x" }], details: { live: { taskId: "t4", title: "Polish chapter04", tail: "working", peakContextTokens: 97000, turns: 5 } } },
		{ expanded: false, isPartial: true },
		recTheme,
	);
	const lnbText = liveNoBudget.render(160).join("\n");
	check(
		"render-row-live-no-budget-fallback",
		lnbText.includes("ctx 97k · turn 5") && !lnbText.includes("NaN") && !lnbText.includes("undefined") && !lnbText.includes("/"),
		lnbText.replace(/\n/g, " | ").slice(0, 120),
	);

	// result row: done + overBudget — warning indicator, still a ✓ success row
	const obDetails = {
		status: "done",
		taskId: "t9",
		title: "Big task",
		digest: "### Digest\n- over but done",
		changedFiles: [],
		turns: 40,
		peakContextTokens: 130000,
		overBudget: true,
		usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 },
		reportPath: "/tmp/r9.md",
		durationMs: 61000,
	};
	const obExpanded = ui.dispatchRenderResult({ content: [], details: obDetails }, { expanded: true, isPartial: false }, fakeTheme);
	const obText = obExpanded.render(160).join("\n");
	check(
		"render-row-result-overbudget",
		obText.includes("✓ t9 Big task") && obText.includes("⚠ over budget") && obText.includes("130k"),
		obText.replace(/\n/g, " | ").replace(/ {2,}/g, " ").slice(0, 160),
	);
	const obCollapsed = ui.dispatchRenderResult({ content: [], details: obDetails }, { expanded: false, isPartial: false }, fakeTheme);
	const obCtext = obCollapsed.render(160).join("\n");
	check("render-row-result-overbudget-collapsed", obCtext.includes("⚠over") && !obCtext.includes("⚠ over budget"), obCtext.replace(/\n/g, " | ").slice(0, 120));
}

// /plan command: registered + non-TUI text summary branch
{
	check("plan-command-registered", typeof commands.plan?.handler === "function", Object.keys(commands).join(","));
	await commands.plan.handler("", fakeCtx); // fakeCtx has no mode → text branch
	const text = notifications.at(-1)?.[0] ?? "";
	check("plan-text-summary", text.includes(`Plan ${secondPlanId} — active`) && text.includes(`goal: After completion`), text.slice(0, 100).replace(/\n/g, " "));
}

// /plan overlay headless pass (§9.2): main view, report pager, live tail, esc
{
	// report must sit INSIDE the plan dir (path trust boundary):
	// standard layout plans/<planId>/tasks/t1/report.md — an out-of-dir path is
	// refused by verifyTaskFilePath and the pager flashes instead of opening
	const overlayReport = path.join(tmpHome, ".pi", "plans", "20260819-000000-overlay-test", "tasks", "t1", "report.md");
	fs.mkdirSync(path.dirname(overlayReport), { recursive: true });
	fs.writeFileSync(overlayReport, Array.from({ length: 200 }, (_, i) => `line ${i + 1}: some report content`).join("\n"));
	const fakePlan = {
		id: "20260819-000000-overlay-test",
		goal: "Overlay unit test",
		repo: scratchRepo,
		status: "active",
		outlook: ["Polish chapter03", "Fix typos", "Keep me"],
		tasks: [
			{
				id: "t1",
				title: "Polish chapter03",
				status: "done",
				reportPath: overlayReport,
				peakContextTokens: 41234,
				turns: 3,
				startedAt: new Date(Date.now() - 120000).toISOString(),
				endedAt: new Date(Date.now() - 60000).toISOString(),
			},
			{ id: "t2", title: "Fix typos in ch05", status: "failed", failureReason: "max_turns", turns: 60 },
		],
	};
	let renders = 0;
	const tui = { requestRender: () => renders++, terminal: { columns: 160, rows: 40 } };
	const comp = new ui.PlanOverlayComponent({
		tui,
		theme: fakeTheme,
		// this component is never closed in this section (esc leaves a pager, not
		// the overlay), so the sink is a no-op; overlay close itself is asserted
		// for comp2 below ("overlay-close")
		done: () => {},
		getSnapshot: () => ({ plan: fakePlan, recoverable: [], running: null, liveLines: ["→ bash ls", "… thinking", "hello world"] }),
	});
	const out = comp.render(160).join("\n");
	check(
		"overlay-main-view",
		out.includes("PLAN 20260819-000000-overlay-test — active") &&
			out.includes("goal: Overlay unit test") &&
			out.includes("TASKS") &&
			out.includes("OUTLOOK (3)") &&
			out.includes("‹ran as t1›") &&
			out.includes("✓ t1") &&
			out.includes("✗ t2") &&
			out.includes("max_turns") &&
			out.includes("r:report") &&
			out.includes("esc close"),
		out.split("\n").slice(0, 6).join(" ").slice(0, 140),
	);
	// selection move + open report pager
	comp.handleInput("j");
	comp.handleInput("k"); // back to t1
	comp.handleInput("r");
	const rep = comp.render(160).join("\n");
	check(
		"overlay-report-pager",
		rep.startsWith("REPORT —") && rep.includes("lines 1–32 of 200") && rep.includes("line 5: some report content"),
		rep.split("\n").pop()?.slice(0, 100),
	);
	comp.handleInput("j"); // down one line
	check("overlay-report-scroll", comp.render(160).join("\n").includes("lines 2–"));
	comp.handleInput("\x1b"); // esc → back to main
	check("overlay-report-back", comp.render(160).join("\n").includes("OUTLOOK (3)"));
	// live tail view: no running task → flash message, stays on main
	comp.handleInput("l");
	const noLive = comp.render(160).join("\n");
	check("overlay-live-none", noLive.includes("no task running") && noLive.includes("OUTLOOK (3)"), noLive.split("\n").filter((l) => l.includes("⚠"))[0] ?? "no flash");
	comp.dispose();

	// live view with a running task
	let closed2 = false;
	const comp2 = new ui.PlanOverlayComponent({
		tui,
		theme: fakeTheme,
		done: () => {
			closed2 = true;
		},
		getSnapshot: () => ({
			plan: fakePlan,
			recoverable: [],
			running: { taskId: "t3", startedAt: new Date(Date.now() - 12000).toISOString(), peakContextTokens: 5000, turns: 2 },
			liveLines: ["→ bash ls", "… thinking", "hello world"],
		}),
	});
	comp2.handleInput("l");
	const liv = comp2.render(160).join("\n");
	check(
		"overlay-live-tail",
		liv.includes("LIVE — t3 running") && liv.includes("→ bash ls") && liv.includes("hello world") && liv.includes("3 line(s) · at tail"),
		liv.split("\n").slice(0, 4).join(" ").slice(0, 120),
	);
	comp2.handleInput("\x1b");
	comp2.handleInput("q");
	check("overlay-close", closed2 === true);
	comp2.dispose();
	check("overlay-interval-runs", renders > 0, `${renders} re-render(s)`);
}

// ---------------------------------------------------------------- resumeTaskId session continuity (DESIGN.md §5.3)
section("resumeTaskId continuity");
//
// Fake transport: swap runWorker on the worker module for a capture-only stub
// (same jiti instance → same module cache as index.ts), then drive dispatch_task
// end-to-end with no LLM. Verifies (a) the resumed task's session file is reused
// by the new task, and (b) the delivered mission prompt's restore-vs-rerun line
// matches whether the session file exists.
{
	const workerMod = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/worker.ts"));
	const realRunWorker = workerMod.runWorker;
	let captured = null;
	workerMod.runWorker = async (opts) => {
		captured = { sessionPath: opts.sessionPath, missionPrompt: opts.missionPrompt };
		return {
			exitCode: 0,
			finalText: "### Digest\n- resumed ok\n## Summary\nx\n## Files Changed\nNone\n## Verification\nNone\n## Open Issues / Needs Decision\nNone",
			turns: 1,
			usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
			peakContextTokens: 1000,
			failureReason: null,
			stderrTail: "",
		};
	};

	const pj = path.join(tmpHome, ".pi", "plans", secondPlanId, "plan.json");
	// dirty the repo so the next dispatch's WORKING STATE preamble carries the
	// git status block (DESIGN.md §10); restored to clean before the fresh dispatch
	fs.writeFileSync(path.join(scratchRepo, "seed.txt"), "seed\nwip\n");
	// failed task t1 WITH a real session file on disk
	const t1Dir = path.join(tmpHome, ".pi", "plans", secondPlanId, "tasks", "t1");
	fs.mkdirSync(t1Dir, { recursive: true });
	const t1Session = path.join(t1Dir, "session.jsonl");
	fs.writeFileSync(t1Session, JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "I finished part one." }] } }) + "\n");
	// interrupted task t2 whose session file is missing
	const t2Dir = path.join(tmpHome, ".pi", "plans", secondPlanId, "tasks", "t2");
	fs.mkdirSync(t2Dir, { recursive: true });
	const t2Session = path.join(t2Dir, "session.jsonl"); // intentionally NOT written
	const pj0 = JSON.parse(fs.readFileSync(pj, "utf8"));
	pj0.tasks.push(
		{
			id: "t1",
			title: "resumable w/ session",
			mission: "m1",
			attachedReports: [],
			status: "failed",
			failureReason: "max_turns",
			reportPath: path.join(t1Dir, "report.md"),
			sessionPath: t1Session,
		},
		{
			id: "t2",
			title: "resumable w/o session",
			mission: "m2",
			attachedReports: [],
			status: "interrupted",
			failureReason: null,
			reportPath: path.join(t2Dir, "report.md"),
			sessionPath: t2Session,
		},
	);
	fs.writeFileSync(pj, JSON.stringify(pj0, null, 2) + "\n");

	// (a) resume t1 (session exists): new task reuses t1's session file
	await tools.dispatch_task.execute("tr1", { mission: "resume m1", title: "Resume t1", resumeTaskId: "t1" }, new AbortController().signal, () => {}, fakeCtx);
	const planAfter1 = readPlan(secondPlanId);
	const new1 = planAfter1.tasks.at(-1);
	check(
		"resume-session-path-reused",
		new1.sessionPath === t1Session && new1.reportPath === path.join(tmpHome, ".pi", "plans", secondPlanId, "tasks", new1.id, "report.md"),
		JSON.stringify({ id: new1.id, sessionPath: new1.sessionPath, expected: t1Session }),
	);
	check("resume-worker-got-t1-session", captured?.sessionPath === t1Session, captured?.sessionPath);
	// dirty tree → WORKING STATE preamble includes the git status block
	{
		const mp = captured?.missionPrompt ?? "";
		check(
			"preamble-git-state-dirty",
			mp.includes("WORKING STATE") && mp.includes("git status --porcelain:") && mp.includes("git diff --stat:") && mp.includes(" M seed.txt"),
			mp
				.split("\n")
				.filter((l) => l.includes("seed.txt") || l.includes("WORKING"))
				.join(" | ")
				.slice(0, 160),
		);
	}
	check(
		"resume-prompt-restored-line",
		(captured?.missionPrompt ?? "").includes("Its session history is restored: do not repeat work it already did.") &&
			(captured?.missionPrompt ?? "").includes("I finished part one."),
		(captured?.missionPrompt ?? "").split("\n").find((l) => l.includes("restored")) ?? (captured?.missionPrompt ?? "").slice(0, 100),
	);
	// per-status preamble grammar — t1 was failed (not "continues failed task")
	check(
		"resume-preamble-phrasing-failed",
		(captured?.missionPrompt ?? "").includes("This continues task t1 (previous status: failed).") && !(captured?.missionPrompt ?? "").includes("continues failed task"),
		(captured?.missionPrompt ?? "").split("\n").find((l) => l.includes("This continues")) ?? "(none)",
	);
	check("resume-task-done", new1.status === "done", new1.status);
	// the executor stamped a liveness heartbeat while the task ran
	check("resume-task-heartbeat", Number.isFinite(Date.parse(new1.heartbeatAt ?? "")), new1.heartbeatAt ?? "(none)");

	// (b) resume t2 (session file missing): fresh re-run line, no false restoration claim
	await tools.dispatch_task.execute("tr2", { mission: "resume m2", title: "Resume t2", resumeTaskId: "t2" }, new AbortController().signal, () => {}, fakeCtx);
	const planAfter2 = readPlan(secondPlanId);
	const new2 = planAfter2.tasks.at(-1);
	check(
		"resume-missing-session-path",
		new2.sessionPath === t2Session && new2.sessionPath !== new1.sessionPath,
		JSON.stringify({ id: new2.id, sessionPath: new2.sessionPath, expected: t2Session }),
	);
	check(
		"resume-prompt-fresh-rerun-line",
		(captured?.missionPrompt ?? "").includes("No saved worker session was found — treat this as a fresh re-run") &&
			!(captured?.missionPrompt ?? "").includes("Its session history is restored"),
		(captured?.missionPrompt ?? "").split("\n").find((l) => l.includes("fresh re-run")) ?? (captured?.missionPrompt ?? "").slice(0, 100),
	);
	// per-status preamble grammar — t2 was interrupted
	check(
		"resume-preamble-phrasing-interrupted",
		(captured?.missionPrompt ?? "").includes("This continues task t2 (previous status: interrupted).") && !(captured?.missionPrompt ?? "").includes("continues interrupted task"),
		(captured?.missionPrompt ?? "").split("\n").find((l) => l.includes("This continues")) ?? "(none)",
	);

	// ALL four resumable statuses get grammatical phrasing (unit level —
	// buildMissionPrompt is the single source of the preamble line)
	{
		const promptsMod = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/prompts.ts"));
		for (const [status, expectLine] of [
			["failed", "This continues task t2 (previous status: failed)."],
			["interrupted", "This continues task t2 (previous status: interrupted)."],
			["cancelled", "This continues task t2 (previous status: cancelled)."],
			["done", "This continues task t2 (previous status: done, over budget)."],
		]) {
			const mp = promptsMod.buildMissionPrompt({
				taskId: "t3",
				title: "T",
				mission: "m",
				workingState: { resumedTaskId: "t2", resumedTaskStatus: status },
			});
			check(
				`resume-preamble-status:${status}`,
				mp.includes(expectLine) && !mp.includes(`continues ${status} task`) && !mp.includes("continues previously"),
				mp.split("\n").find((l) => l.includes("This continues")) ?? "(none)",
			);
		}
	}

	// non-resume dispatch is unchanged: fresh session file for its own task id
	// (repo restored to clean so the preamble carries no git block)
	execSync(`git checkout -- seed.txt`, { cwd: scratchRepo, stdio: ["ignore", "pipe", "ignore"] });
	await tools.dispatch_task.execute("tr3", { mission: "fresh mission", title: "Fresh t3" }, new AbortController().signal, () => {}, fakeCtx);
	const new3 = readPlan(secondPlanId).tasks.at(-1);
	check(
		"fresh-dispatch-session-path",
		new3.sessionPath === path.join(tmpHome, ".pi", "plans", secondPlanId, "tasks", new3.id, "session.jsonl"),
		JSON.stringify({ id: new3.id, sessionPath: new3.sessionPath }),
	);
	check(
		"fresh-dispatch-no-resume-line",
		!(captured?.missionPrompt ?? "").includes("This continues") && !(captured?.missionPrompt ?? "").includes("WORKING STATE"),
		(captured?.missionPrompt ?? "").slice(0, 80).replace(/\n/g, " "),
	);

	workerMod.runWorker = realRunWorker;
}

// ---------------------------------------------------------------- graceful-finish at the hard ceiling
section("graceful-finish");
//
// Same runWorker-swap harness: the worker module is stubbed to report a stop at
// the context ceiling; the executor's reclassification to done+overBudget (and
// the unchanged failed path without a report) is exercised end-to-end.
{
	const workerMod = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/worker.ts"));
	const realRunWorker = workerMod.runWorker;
	let lastCfg = null;
	const usage = { input: 100, output: 50, cacheRead: 0, cacheWrite: 0 };
	const ceilingResult = (finalText) => ({
		exitCode: 0,
		finalText,
		turns: 40,
		usage,
		peakContextTokens: 130000,
		failureReason: "context_budget_exceeded",
		stderrTail: "",
	});
	workerMod.runWorker = async (opts) => {
		lastCfg = opts.config;
		return ceilingResult("### Digest\n- over but done\n## Summary\nx\n## Files Changed\nNone\n## Verification\nNone\n## Open Issues / Needs Decision\nNone");
	};

	// (a) valid report at the ceiling → done + overBudget (explicit 128000 budget keeps the
	// "ceiling 128000 tokens" marker consistent with the 130000 peak above it)
	const resG = await tools.dispatch_task.execute(
		"tg1",
		{ mission: "graceful g1", title: "Graceful g1", contextBudgetTokens: 128000 },
		new AbortController().signal,
		() => {},
		fakeCtx,
	);
	const gtask = readPlan(secondPlanId).tasks.at(-1);
	check(
		"graceful-finish-done-overbudget",
		gtask.status === "done" && gtask.overBudget === true && gtask.failureReason === null && gtask.peakContextTokens === 130000,
		JSON.stringify({ id: gtask.id, status: gtask.status, overBudget: gtask.overBudget, fr: gtask.failureReason, peak: gtask.peakContextTokens }),
	);
	{
		const rep = fs.readFileSync(gtask.reportPath, "utf8");
		check(
			"graceful-finish-report-marker",
			rep.includes("<!-- over-budget: peak 130000 tokens > ceiling 128000 tokens -->") && !rep.includes("<!-- failure:"),
			rep
				.split("\n")
				.filter((l) => l.startsWith("<!--"))
				.join(" | "),
		);
	}
	check("graceful-finish-details-flag", resG.details.overBudget === true, JSON.stringify(resG.details.overBudget));
	check(
		"graceful-finish-content-text",
		resG.content[0].text.includes("(over budget)") && resG.content[0].text.includes("resume via resumeTaskId"),
		resG.content[0].text.split("\n").slice(0, 2).join(" | "),
	);
	// the session-line resume hint IS offered for a done (over budget) task —
	// the resume guard accepts it
	check(
		"resume-hint-overbudget-offered",
		resG.content[0].text.includes(`worker session: ${gtask.sessionPath} (resume with resumeTaskId="${gtask.id}")`),
		resG.content[0].text.split("\n").find((l) => l.startsWith("worker session")) ?? "(none)",
	);
	// plan_status task lines flag the done task that finished over budget
	const psG = await tools.plan_status.execute("tg1ps", {}, new AbortController().signal, () => {}, fakeCtx);
	const psGText = psG.content[0].text;
	check(
		"plan-status-overbudget-marker",
		psGText.includes(`${gtask.id} [done]`) && psGText.includes("⚠ over-budget"),
		psGText
			.split("\n")
			.filter((l) => l.includes(gtask.id))
			.join(" | ") || psGText.slice(0, 120),
	);

	// (b) same stop but empty report → failed path unchanged
	workerMod.runWorker = async (opts) => {
		lastCfg = opts.config;
		return ceilingResult("");
	};
	const resF = await tools.dispatch_task.execute("tg2", { mission: "graceful g2", title: "Graceful g2" }, new AbortController().signal, () => {}, fakeCtx);
	const ftask = readPlan(secondPlanId).tasks.at(-1);
	check(
		"graceful-finish-empty-report-failed",
		ftask.status === "failed" && ftask.failureReason === "context_budget_exceeded" && ftask.overBudget === undefined,
		JSON.stringify({ id: ftask.id, status: ftask.status, fr: ftask.failureReason, overBudget: ftask.overBudget }),
	);
	{
		const frep = fs.readFileSync(ftask.reportPath, "utf8");
		check(
			"graceful-finish-failure-marker",
			frep.includes("<!-- failure: context_budget_exceeded -->") && !frep.includes("over-budget"),
			frep
				.split("\n")
				.filter((l) => l.startsWith("<!--"))
				.join(" | "),
		);
	}
	// the session-line resume hint IS offered for a failed task — the guard accepts it
	check(
		"resume-hint-failed-offered",
		resF.content[0].text.includes(`worker session: ${ftask.sessionPath} (resume with resumeTaskId="${ftask.id}")`),
		resF.content[0].text.split("\n").find((l) => l.startsWith("worker session")) ?? "(none)",
	);

	// (c) an over-budget done task is resumable; a plain done task is not
	workerMod.runWorker = async (opts) => {
		lastCfg = opts.config;
		return { exitCode: 0, finalText: "### Digest\n- resumed ok", turns: 1, usage, peakContextTokens: 1000, failureReason: null, stderrTail: "" };
	};
	await tools.dispatch_task.execute("tg3", { mission: "graceful g3", title: "Graceful g3", resumeTaskId: gtask.id }, new AbortController().signal, () => {}, fakeCtx);
	const rtask = readPlan(secondPlanId).tasks.at(-1);
	check("graceful-finish-resume-overbudget-ok", rtask.status === "done", JSON.stringify({ id: rtask.id, status: rtask.status }));
	const plainDone = readPlan(secondPlanId).tasks.find((t) => t.status === "done" && !t.overBudget);
	let threw = null;
	try {
		await tools.dispatch_task.execute("tg4", { mission: "m", resumeTaskId: plainDone.id }, new AbortController().signal, () => {}, fakeCtx);
	} catch (e) {
		threw = e.message;
	}
	check("resume-plain-done-still-throws", /only failed\/interrupted\/cancelled/.test(threw ?? ""), threw ?? "no throw");
	// a PLAIN done task is NOT offered a resume hint — the guard would reject it
	const resPlain = await tools.dispatch_task.execute("tg6", { mission: "graceful g6", title: "Graceful g6" }, new AbortController().signal, () => {}, fakeCtx);
	const plainTask = readPlan(secondPlanId).tasks.at(-1);
	check(
		"resume-hint-plain-done-absent",
		plainTask.status === "done" &&
			plainTask.overBudget !== true &&
			resPlain.content[0].text.includes(`worker session: ${plainTask.sessionPath}`) &&
			!resPlain.content[0].text.includes("resume with resumeTaskId="),
		resPlain.content[0].text.split("\n").find((l) => l.startsWith("worker session")) ?? "(none)",
	);

	// (d) effective-budget precedence: dispatch param > profile > global
	const precCfgFile = path.join(scratchRepo, ".pi", "delegation.json");
	fs.mkdirSync(path.dirname(precCfgFile), { recursive: true });
	fs.writeFileSync(
		precCfgFile,
		JSON.stringify({
			contextBudgetTokens: 100000,
			profiles: { prec: { model: "unsloth/m1", thinking: null, contextBudgetTokens: 90000 } },
			defaultProfile: "prec",
		}),
	);
	try {
		// no dispatch param → the profile budget wins over the global default
		await tools.dispatch_task.execute("tg5", { mission: "m", title: "Ceil", profile: "prec" }, new AbortController().signal, () => {}, fakeCtx);
		check("dispatch-budget-profile-over-global", lastCfg?.contextBudgetTokens === 90000, JSON.stringify({ budget: lastCfg?.contextBudgetTokens }));
		// a dispatch param overrides the profile budget
		await tools.dispatch_task.execute("tg5b", { mission: "m", title: "Ceil2", profile: "prec", contextBudgetTokens: 50000 }, new AbortController().signal, () => {}, fakeCtx);
		check("dispatch-budget-param-over-profile", lastCfg?.contextBudgetTokens === 50000, JSON.stringify({ budget: lastCfg?.contextBudgetTokens }));
	} finally {
		fs.rmSync(precCfgFile, { force: true });
	}

	workerMod.runWorker = realRunWorker;
}

// ---------------------------------------------------------------- graceful-finish at the turn cap
section("graceful-finish-turns");
//
// Mirror of the over-budget graceful-finish section above, but for the
// turn-cap variant: failureReason "max_turns" + non-empty finalText →
// done + overTurns; empty finalText → failed + max_turns. Resume is
// accepted for done+overTurns tasks (IS_RESUMABLE_TASK).
{
	const workerMod = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/worker.ts"));
	const realRunWorker = workerMod.runWorker;
	// Pin the cap this section asserts against (it used to be the built-in default,
	// which is now 120 — the section must mean "cap 60" whatever the default is).
	const turnCfgFile = path.join(scratchRepo, ".pi", "delegation.json");
	fs.writeFileSync(turnCfgFile, JSON.stringify({ reviewGate: "off", maxTurns: 60 }));
	const usage = { input: 200, output: 80, cacheRead: 10, cacheWrite: 5 };
	const turnResult = (finalText) => ({
		exitCode: 0,
		finalText,
		turns: 61,
		usage,
		peakContextTokens: 50000,
		failureReason: "max_turns",
		stderrTail: "",
	});
	workerMod.runWorker = async (_opts) => {
		return turnResult("### Digest\n- over turns but done\n## Summary\nx\n## Files Changed\nNone\n## Verification\nNone\n## Open Issues / Needs Decision\nNone");
	};

	// (a) valid handoff report at the turn cap → done + overTurns
	const resT = await tools.dispatch_task.execute("tt1", { mission: "turn cap t1", title: "Turn cap t1" }, new AbortController().signal, () => {}, fakeCtx);
	const ttask = readPlan(secondPlanId).tasks.at(-1);
	check(
		"turn-cap-done-overturns",
		ttask.status === "done" && ttask.overTurns === true && ttask.failureReason === null && ttask.turns === 61,
		JSON.stringify({ id: ttask.id, status: ttask.status, overTurns: ttask.overTurns, fr: ttask.failureReason, turns: ttask.turns }),
	);
	{
		const rep = fs.readFileSync(ttask.reportPath, "utf8");
		check(
			"turn-cap-report-marker",
			rep.includes("<!-- over-turns: 61 turns > cap 60 turns -->") && !rep.includes("<!-- failure:"),
			rep
				.split("\n")
				.filter((l) => l.startsWith("<!--"))
				.join(" | "),
		);
	}
	check("turn-cap-details-flag", resT.details.overTurns === true, JSON.stringify(resT.details.overTurns));
	check(
		"turn-cap-content-text",
		resT.content[0].text.includes("(over turns)") && resT.content[0].text.includes("Over turns:") && resT.content[0].text.includes("resumeTaskId"),
		resT.content[0].text.split("\n").slice(0, 3).join(" | "),
	);
	check(
		"turn-cap-resume-hint-offered",
		resT.content[0].text.includes(`worker session: ${ttask.sessionPath} (resume with resumeTaskId="${ttask.id}")`),
		resT.content[0].text.split("\n").find((l) => l.startsWith("worker session")) ?? "(none)",
	);
	const psT = await tools.plan_status.execute("tt1ps", {}, new AbortController().signal, () => {}, fakeCtx);
	const psTText = psT.content[0].text;
	check(
		"turn-cap-plan-status-marker",
		psTText.includes(`${ttask.id} [done]`) && psTText.includes("⚠ over-turns"),
		psTText
			.split("\n")
			.filter((l) => l.includes(ttask.id))
			.join(" | "),
	);

	// (b) EMPTY finalText at the turn cap → unchanged failed path
	workerMod.runWorker = async (_opts) => {
		return turnResult("");
	};
	// the dispatch's on-disk effect is what the checks below read back
	await tools.dispatch_task.execute("tt2", { mission: "turn cap t2", title: "Turn cap t2" }, new AbortController().signal, () => {}, fakeCtx);
	const tftask = readPlan(secondPlanId).tasks.at(-1);
	check(
		"turn-cap-empty-report-failed",
		tftask.status === "failed" && tftask.failureReason === "max_turns" && !tftask.overTurns,
		JSON.stringify({ id: tftask.id, status: tftask.status, fr: tftask.failureReason, overTurns: tftask.overTurns }),
	);
	{
		const frep = fs.readFileSync(tftask.reportPath, "utf8");
		check(
			"turn-cap-failure-marker",
			frep.includes("<!-- failure: max_turns -->") && !frep.includes("over-turns"),
			frep
				.split("\n")
				.filter((l) => l.startsWith("<!--"))
				.join(" | "),
		);
	}

	// (c) a done+overTurns task is resumable via resumeTaskId
	workerMod.runWorker = async (_opts) => {
		return { exitCode: 0, finalText: "### Digest\n- resumed ok after turn cap", turns: 2, usage, peakContextTokens: 1000, failureReason: null, stderrTail: "" };
	};
	await tools.dispatch_task.execute("tt3", { mission: "turn cap t3 resume", title: "Turn cap t3", resumeTaskId: ttask.id }, new AbortController().signal, () => {}, fakeCtx);
	const trtask = readPlan(secondPlanId).tasks.at(-1);
	check("turn-cap-resume-overturns-ok", trtask.status === "done", JSON.stringify({ id: trtask.id, status: trtask.status }));

	// (d) the REAL failure mode: cut off at the cap with NO report
	// format — mid-sentence text must never travel as a conclusion
	workerMod.runWorker = async (_opts) => {
		return turnResult("Now I'll make the edits. Batch 1: `biome.json` (useTemplate exception) + `index.ts`:");
	};
	const resNR = await tools.dispatch_task.execute("tt4", { mission: "turn cap t4 no report", title: "Turn cap t4" }, new AbortController().signal, () => {}, fakeCtx);
	const tntask = readPlan(secondPlanId).tasks.at(-1);
	check(
		"turn-cap-no-report-flagged",
		tntask.reportMissing === true && tntask.overTurns === true && tntask.digestDerived !== true,
		JSON.stringify({ reportMissing: tntask.reportMissing, overTurns: tntask.overTurns, digestDerived: tntask.digestDerived }),
	);
	check(
		"turn-cap-no-report-digest-is-interruption-record",
		tntask.digest.startsWith("no report: interrupted at turn 61 of 60") && tntask.digest.includes("NOT a conclusion") && tntask.digest.includes("Batch 1"),
		tntask.digest.replace(/\n/g, " | ").slice(0, 130),
	);
	check(
		"turn-cap-no-report-header-warns",
		resNR.content[0].text.includes("⚠ NO REPORT (cut off)") && resNR.content[0].text.includes("NO REPORT:") && !resNR.content[0].text.includes("Digest (derived"),
		resNR.content[0].text.split("\n").slice(0, 2).join(" | "),
	);
	{
		const nrep = fs.readFileSync(tntask.reportPath, "utf8");
		check(
			"turn-cap-no-report-file-honest",
			nrep.startsWith("<!-- no report: interrupted, report format never written -->") &&
				nrep.includes("# ⚠ No worker report") &&
				nrep.includes("# Worker's raw final output") &&
				nrep.includes("Batch 1"),
			nrep.split("\n").slice(0, 3).join(" | "),
		);
	}
	check("turn-cap-no-report-details-flag", resNR.details.reportMissing === true, JSON.stringify(resNR.details.reportMissing));

	// (e) resuming it must NOT claim a handoff report exists
	let resumePrompt = "";
	workerMod.runWorker = async (o) => {
		resumePrompt = o.missionPrompt;
		return { exitCode: 0, finalText: "### Digest\n- resumed after cut-off", turns: 2, usage, peakContextTokens: 1000, failureReason: null, stderrTail: "" };
	};
	await tools.dispatch_task.execute(
		"tt5",
		{ mission: "resume the cut-off task", title: "Resume cut-off", resumeTaskId: tntask.id },
		new AbortController().signal,
		() => {},
		fakeCtx,
	);
	check(
		"turn-cap-no-report-resume-preamble-honest",
		resumePrompt.includes("wrote NO report") && resumePrompt.includes("re-establish state"),
		resumePrompt.split("\n").find((l) => l.includes("continues task")) ?? "(no resume line)",
	);

	workerMod.runWorker = realRunWorker;
	fs.rmSync(turnCfgFile, { force: true });
}

// ---------------------------------------------------------------- effective profile echo + booked budget
//
// The dispatch_task DESCRIPTION is a frozen GLOBAL-config summary; the
// EFFECTIVE table (repo .pi/delegation.json merged over global, per-profile
// effective budgets, default marked ONLY when configured) is echoed in the
// start_plan and dispatch_task results. A deviated dispatch that still NAMES
// a profile books that profile's budget, not the global default.
{
	const workerMod = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/worker.ts"));
	const realRunWorker = workerMod.runWorker;
	let lastCfg = null;
	workerMod.runWorker = async (opts) => {
		lastCfg = opts.config;
		return {
			exitCode: 0,
			finalText: "### Digest\n- echo ok\n## Summary\nx\n## Files Changed\nNone\n## Verification\nNone\n## Open Issues / Needs Decision\nNone",
			turns: 1,
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
			peakContextTokens: 100,
			failureReason: null,
			stderrTail: "",
		};
	};

	const cfgFile = path.join(scratchRepo, ".pi", "delegation.json");
	const echoCtx = {
		...fakeCtx,
		sessionManager: {
			getSessionFile: () => path.join(tmpHome, "sessions", "echo-session.jsonl"),
			buildContextEntries: () => [],
		},
	};
	// repo config: own budget (88888), a repo-only profile with its own budget
	// (77777 → 78k), and a REPLACE of the global "glob" profile (no own budget →
	// inherits the merged global 88888 → 89k). No defaultProfile anywhere yet.
	fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
	fs.writeFileSync(
		cfgFile,
		JSON.stringify({
			contextBudgetTokens: 88888,
			profiles: {
				glob: { model: "unsloth/repo-replaces-global", thinking: "low" },
				repo: { model: "unsloth/repo-only-model", thinking: null, contextBudgetTokens: 77777 },
			},
		}),
	);
	try {
		for (const h of eventHandlers.session_start ?? []) await h({}, echoCtx);

		// (1) the frozen description stays GLOBAL-only: the repo profiles are
		// invisible there, and the rewording points at the per-result echo
		const desc = tools.dispatch_task.description;
		check(
			"echo-description-global-only",
			desc.includes("global-only-model") && desc.includes("111k budget") && !desc.includes("repo-only-model") && !desc.includes("repo-replaces-global"),
			desc.includes("Global model profiles:") ? "desc has global table" : "no table in desc",
		);
		check(
			"echo-description-reworded",
			/GLOBAL-config summary/.test(desc) && /echoed in the start_plan and dispatch_task results/.test(desc),
			(desc.match(/Model profiles:.*$/m) ?? ["?"]).join(" ").slice(0, 160),
		);

		// (2) start_plan result echoes the EFFECTIVE (repo-merged) table
		const start = await tools.start_plan.execute("ee1", { goal: "profile echo", outlook: ["x"] }, new AbortController().signal, () => {}, echoCtx);
		const startText = start.content[0].text;
		check(
			"echo-start-plan-repo-profile",
			startText.includes("repo (unsloth/repo-only-model, no thinking, · 78k budget)"),
			startText.split("\n").find((l) => l.includes("repo (")) ?? "no repo line",
		);
		check(
			"echo-start-plan-replaced-global",
			startText.includes("glob (unsloth/repo-replaces-global, thinking low, · 89k budget)"),
			startText.split("\n").find((l) => l.includes("glob (")) ?? "no glob line",
		);
		check(
			"echo-start-plan-no-default-line",
			!startText.includes("Choose the profile per task by nature of the work; default:"),
			"default line present although defaultProfile unset",
		);

		// (3) dispatch_task result echoes it too; no profile named → merged global budget
		const d1 = await tools.dispatch_task.execute("ee2", { mission: "echo d1", title: "Echo d1" }, new AbortController().signal, () => {}, echoCtx);
		check(
			"echo-dispatch-result",
			d1.content[0].text.includes("repo (unsloth/repo-only-model, no thinking, · 78k budget)"),
			d1.content[0].text.split("\n").find((l) => l.includes("repo (")) ?? "no repo line",
		);
		check("echo-budget-merged-global", lastCfg?.contextBudgetTokens === 88888, String(lastCfg?.contextBudgetTokens));

		// (4) C3: deviated dispatch (explicit thinking) that NAMES a profile books
		// the PROFILE's budget, not the global default; bookkeeping stays "custom"
		await tools.dispatch_task.execute("ee3", { mission: "echo d2", title: "Echo d2", profile: "repo", thinking: "low" }, new AbortController().signal, () => {}, echoCtx);
		const echoPlan = readPlan(start.details.planId);
		check("c3-deviated-books-profile-budget", lastCfg?.contextBudgetTokens === 77777, String(lastCfg?.contextBudgetTokens));
		check("c3-bookkeeping-still-custom", echoPlan.tasks[1].profile === "custom", JSON.stringify(echoPlan.tasks[1].profile));

		// (5) the dispatch param still wins over the profile budget
		await tools.dispatch_task.execute(
			"ee4",
			{ mission: "echo d3", title: "Echo d3", profile: "repo", contextBudgetTokens: 55555 },
			new AbortController().signal,
			() => {},
			echoCtx,
		);
		check("echo-budget-param-still-wins", lastCfg?.contextBudgetTokens === 55555, String(lastCfg?.contextBudgetTokens));

		// (6) defaultProfile set in the repo config → the default is MARKED in the
		// echo and a plain dispatch books the default profile's own budget
		fs.writeFileSync(
			cfgFile,
			JSON.stringify({
				contextBudgetTokens: 88888,
				defaultProfile: "repo",
				profiles: {
					glob: { model: "unsloth/repo-replaces-global", thinking: "low" },
					repo: { model: "unsloth/repo-only-model", thinking: null, contextBudgetTokens: 77777 },
				},
			}),
		);
		const d6 = await tools.dispatch_task.execute("ee5", { mission: "echo d4", title: "Echo d4" }, new AbortController().signal, () => {}, echoCtx);
		check(
			"echo-default-marked",
			d6.content[0].text.includes("Choose the profile per task by nature of the work; default: repo."),
			d6.content[0].text.split("\n").find((l) => l.includes("default:")) ?? "no default line",
		);
		check("echo-default-profile-budget", lastCfg?.contextBudgetTokens === 77777, String(lastCfg?.contextBudgetTokens));

		await tools.complete_plan.execute("ee6", { summary: "echo done" }, new AbortController().signal, () => {}, echoCtx);
		fs.rmSync(path.join(tmpHome, ".pi", "plans", start.details.planId), { recursive: true, force: true });
	} finally {
		fs.rmSync(cfgFile, { force: true });
		workerMod.runWorker = realRunWorker;
	}
}

// ---------------------------------------------------------------- per-profile context budget (single-budget system)
{
	const { loadConfig, resolveEffectiveBudget } = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/config.ts"));
	const cfgFile = path.join(scratchRepo, ".pi", "delegation.json");
	fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
	try {
		// a profile-level budget parses and wins over the global default for that profile
		fs.writeFileSync(
			cfgFile,
			JSON.stringify({
				contextBudgetTokens: 131072,
				profiles: { deep: { model: "unsloth/deep-model", thinking: "xhigh", contextBudgetTokens: 196608 } },
			}),
		);
		const c1 = loadConfig(scratchRepo);
		check(
			"profile-budget-parses-and-wins",
			c1.contextBudgetTokens === 131072 && c1.profiles.deep?.contextBudgetTokens === 196608,
			JSON.stringify({ global: c1.contextBudgetTokens, deep: c1.profiles.deep?.contextBudgetTokens }),
		);
		// the budget is optional: profiles without one keep it undefined (fall back to global)
		fs.writeFileSync(
			cfgFile,
			JSON.stringify({
				contextBudgetTokens: 100000,
				profiles: {
					a: { model: "unsloth/a", thinking: null, contextBudgetTokens: 50000 },
					b: { model: "unsloth/b", thinking: "low" },
				},
			}),
		);
		const c2 = loadConfig(scratchRepo);
		check(
			"profile-budget-optional-absent",
			c2.contextBudgetTokens === 100000 && c2.profiles.a?.contextBudgetTokens === 50000 && c2.profiles.b?.contextBudgetTokens === undefined,
			JSON.stringify(c2.profiles),
		);
		// single resolver: param > profile-own > global; "custom" (deviated
		// bookkeeping) and null fall through to the global default
		check(
			"resolver-precedence",
			resolveEffectiveBudget(c2, "a") === 50000 &&
				resolveEffectiveBudget(c2, "b") === 100000 &&
				resolveEffectiveBudget(c2, "custom") === 100000 &&
				resolveEffectiveBudget(c2, null) === 100000 &&
				resolveEffectiveBudget(c2, "a", 12345) === 12345,
			JSON.stringify({
				own: resolveEffectiveBudget(c2, "a"),
				inherit: resolveEffectiveBudget(c2, "b"),
				custom: resolveEffectiveBudget(c2, "custom"),
				param: resolveEffectiveBudget(c2, "a", 12345),
			}),
		);
	} finally {
		fs.rmSync(cfgFile, { force: true });
	}
}

// stale plan visibility in plan_status (new session, other owner)
{
	const otherCtx = {
		...fakeCtx,
		sessionManager: {
			getSessionFile: () => path.join(tmpHome, "sessions", "other-session.jsonl"),
			buildContextEntries: () => [],
		},
	};
	for (const h of eventHandlers.session_start ?? []) await h({}, otherCtx); // no ownership for this session
	const res = await tools.plan_status.execute("tc9", {}, new AbortController().signal, () => {}, otherCtx);
	const text = res.content[0].text;
	check(
		"plan-status-stale-listing",
		text.includes("No active plan") && text.includes("Non-terminal plans on disk") && text.includes(secondPlanId),
		text.slice(0, 120).replace(/\n/g, " "),
	);
}

// ---------------------------------------------------------------- open-issues heading robustness + mission-prompt report cap
{
	const { openIssuesInReport } = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/plan-store.ts"));
	const { buildMissionPrompt } = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/prompts.ts"));
	const body = ["- decide X", "- fix Y"].join("\n");
	// all three heading variants (incl. other levels) extract the same section body
	for (const h of ["## Open Issues / Needs Decision", "## Open Issues", "## Needs Decision", "### Open Issues", "# Needs Decision"]) {
		const rep = `### Digest\n- x\n## Summary\ns\n## Files Changed\nNone\n${h}\n${body}\n`;
		const got = openIssuesInReport(rep);
		check(`open-issues-heading:${h}`, JSON.stringify(got) === JSON.stringify(["- decide X", "- fix Y"]), JSON.stringify(got));
	}
	// a "None" answer (any variant) still yields []
	check("open-issues-none-empty", openIssuesInReport("## Summary\ns\n## Open Issues / Needs Decision\nNone\n").length === 0);
	check("open-issues-none-bullet", openIssuesInReport("## Needs Decision\n- None\n").length === 0);
	// mission prompt renders the configured report cap (default 8KB, custom 16KB)
	const defPrompt = buildMissionPrompt({ taskId: "t9", title: "T", mission: "m" });
	check("mission-prompt-cap-default", defPrompt.includes("full report ≤ 8KB"), defPrompt.split("\n").find((l) => l.includes("full report")) ?? "");
	const bigPrompt = buildMissionPrompt({ taskId: "t9", title: "T", mission: "m", reportCapBytes: 16384 });
	check("mission-prompt-cap-custom", bigPrompt.includes("full report ≤ 16KB") && !bigPrompt.includes("≤ 8KB"), bigPrompt.split("\n").find((l) => l.includes("full report")) ?? "");

	// capToBytes truncation carries an in-text marker with the byte count
	const { capToBytes } = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/prompts.ts"));
	// a realistic over-cap report: digest + summary, a fat middle, and the
	// reviewer-relevant tail (that tail is what a reviewer reads). Short markdown
	// lines, as workers actually write them — so the line-boundary cuts can fill
	// the budget instead of wasting it on one enormous line.
	const longReport =
		[
			"### Digest",
			"- shipped the widget",
			"",
			"## Summary",
			...Array.from({ length: 300 }, (_, i) => `- summary line ${i}: did the thing and checked it`),
			"",
			"## Verification",
			...Array.from({ length: 300 }, (_, i) => `- npm run check pass ${i}`),
			"",
			"## Notes",
			...Array.from({ length: 300 }, (_, i) => `- note ${i}`),
			"",
			"## Open Issues / Needs Decision",
			"- the flaky overlay suite needs an owner — decide before the next task",
		].join("\n") + "\n";
	{
		const [same, zero] = capToBytes("abc", 100);
		check("cap-bytes-untouched", same === "abc" && zero === 0 && !same.includes("truncated"), `${JSON.stringify(same)} / ${zero}`);
		// A single long line (one-paragraph mission, minified text) is capped MIDDLE-OUT
		// too — the promise of this cap is that the END survives, and the end is exactly
		// what a head cut throws away. (This assertion used to pin the head-only fallback,
		// which is how the single-line hole stayed invisible.)
		const [capped, removed] = capToBytes("a".repeat(500), 100);
		check(
			"cap-bytes-marker",
			removed > 300 && capped.startsWith("a".repeat(40)) && capped.endsWith("a") && capped.includes("middle truncated") && Buffer.byteLength(capped, "utf8") <= 150,
			`removed=${removed} bytes=${Buffer.byteLength(capped, "utf8")} tail=${JSON.stringify(capped.slice(-20))}`,
		);
		// the tiny-budget fallback stays a plain head cut (a marker would not fit at all)
		const [tiny, tinyRemoved] = capToBytes("b".repeat(500), 50);
		check(
			"cap-bytes-tiny-budget-head-only",
			tinyRemoved === 450 && tiny.startsWith("b".repeat(50)) && !tiny.includes("middle") && tiny.includes("[truncated: 450 bytes removed]"),
			tiny.slice(-40),
		);
		// multi-byte boundary, single line: é is 2 bytes/char — middle-out must not split a
		// character at EITHER cut, so the output is pure é plus the marker
		const [c2, r2] = capToBytes("é".repeat(200), 100);
		check(
			"cap-bytes-multibyte",
			r2 > 100 && c2.startsWith("é".repeat(20)) && c2.endsWith("é") && /^é+… \[middle truncated: \d+ bytes removed[^\]]*\]é+$/.test(c2) && !c2.includes("\ufffd"),
			`removed=${r2} tail=${JSON.stringify(c2.slice(-30))}`,
		);
		// MIDDLE-OUT: a report's tail is the reviewer-relevant part
		// (`## Open Issues / Needs Decision`, hand-off notes) — head-only capping used
		// to delete exactly that. Head + tail are kept, the middle is cut on line
		// boundaries, and the marker names the sections that fell in the cut.
		{
			const [c3, r3] = capToBytes(longReport, 900);
			const markerLine = c3.split("\n").find((l) => l.startsWith("… [")) ?? "";
			check(
				"cap-bytes-middle-keeps-head-and-tail",
				r3 > 0 && c3.startsWith("### Digest") && c3.includes("shipped the widget") && c3.includes("the flaky overlay suite needs an owner"),
				`removed=${r3} bytes=${Buffer.byteLength(c3, "utf8")}`,
			);
			check("cap-bytes-marker-names-elided-sections", /^… \[middle truncated: \d+ bytes removed; \d+ section\(s\) elided: "[^"]*"/.test(markerLine), markerLine.slice(0, 120));
			check("cap-bytes-middle-within-budget", Buffer.byteLength(c3, "utf8") <= 900 + 170, String(Buffer.byteLength(c3, "utf8")));
			// and the budget is actually USED (line-boundary cutting must not throw
			// most of the cap away): head + tail together fill the kept bytes
			check("cap-bytes-fills-budget", Buffer.byteLength(c3, "utf8") >= 900 * 0.6, String(Buffer.byteLength(c3, "utf8")));
			// every kept line is a COMPLETE line of the original (no mid-line cut)
			const origLines = new Set(longReport.split("\n"));
			const splitLine = c3.split("\n").find((l) => !l.startsWith("… [") && !origLines.has(l));
			check("cap-bytes-no-split-lines", splitLine === undefined, JSON.stringify(splitLine?.slice(0, 60)) ?? "");
		}
	}
	// the digest path keeps the truncation count visible (marker rides in the digest)
	const { extractReport } = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/worker.ts"));
	const smallCfg = { reportCapBytes: 8192, digestCapBytes: 64 };
	{
		// explicit `### Digest` section, longer than the digest cap: capped
		// middle-out, so a digest cannot silently lose its last line either
		const { digest, digestDerived } = extractReport("### Digest\n" + "x".repeat(200) + "\nLAST DIGEST LINE", smallCfg);
		check(
			"cap-digest-section-marker",
			!digestDerived && /\[middle truncated: \d+ bytes removed/.test(digest) && /^x+/.test(digest) && digest.trimEnd().endsWith("LAST DIGEST LINE"),
			digest.slice(-60),
		);
		// derived digest (no `### Digest` section) is capped with the marker too
		// a derived digest with no `### Digest` heading is one blob of text → the
		// single-line middle-out path; the last words still survive
		const { digest: d2, digestDerived: dd2 } = extractReport("word ".repeat(100), smallCfg);
		check("cap-digest-derived-marker", dd2 && /\[middle truncated: \d+ bytes removed/.test(d2) && d2.trimEnd().endsWith("word"), d2.slice(-45));
		// the ON-DISK report path: truncated, yet its `Needs Decision` tail survives
		const rep = extractReport(longReport, { reportCapBytes: 900, digestCapBytes: 1536 });
		check(
			"extract-report-keeps-needs-decision",
			rep.reportTruncated === true &&
				rep.report.includes("Needs Decision") &&
				rep.report.includes("the flaky overlay suite needs an owner") &&
				rep.digest.includes("shipped the widget"),
			rep.report
				.split("\n")
				.find((l) => l.startsWith("… ["))
				?.slice(0, 90) ?? "(no marker)",
		);
	}
}

// ---------------------------------------------------------------- mandated caveats: extraction, aggregation, cap survival
//
// The digest's mandated `caveat:` bullet and the report's `## Caveats / could not
// verify` section (DESIGN.md §6.2). Two regression risks are pinned here:
// (1) a report that now has a section AFTER `## Open Issues / Needs Decision` must
// still aggregate Needs Decision exactly as before; (2) reports written by older
// versions have no caveats section at all — they must aggregate to []/"None".
{
	const prompts = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/prompts.ts"));
	const planStore = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/plan-store.ts"));
	const { REPORT_FORMAT, capToBytes } = prompts;
	const { caveatsInReport, aggregateCaveats, openIssuesInReport, buildFinalReport } = planStore;

	// the mandate is single-sourced: the bullet appears once in REPORT_FORMAT, and both
	// render sites (workerProtocol, buildMissionPrompt) pick it up verbatim
	const caveatLines = REPORT_FORMAT.split("\n").filter((l) => /^-[ \t]+caveat:/i.test(l));
	check("caveat-bullet-exactly-once-in-format", caveatLines.length === 1, JSON.stringify(caveatLines));
	const protoText = prompts.workerProtocol({ contextBudgetTokens: 131072, reportCapBytes: 8192 });
	const missionText = prompts.buildMissionPrompt({ taskId: "t1", title: "T", mission: "m", reportCapBytes: 8192 });
	check(
		"caveat-bullet-renders-in-both-sites",
		(protoText.match(/^- caveat:/gim)?.length ?? 0) === 1 && (missionText.match(/^- caveat:/gim)?.length ?? 0) === 1,
		`${protoText.match(/^- caveat:/gim)?.length}/${missionText.match(/^- caveat:/gim)?.length}`,
	);
	// it is a digest bullet (inside the ### Digest block) and the LAST one of that block
	{
		const digestBlock = REPORT_FORMAT.split("\n")
			.slice(1)
			.slice(
				0,
				REPORT_FORMAT.split("\n")
					.slice(1)
					.findIndex((l) => l.startsWith("## ")),
			);
		check("caveat-bullet-is-last-digest-line", /^-[ \t]+caveat:/i.test(digestBlock[digestBlock.length - 1]), digestBlock.at(-1));
		// and the caveats section is the LAST section of the report body
		check(
			"caveats-section-is-last",
			REPORT_FORMAT.trimEnd().startsWith("### Digest") && /^## Caveats \/ could not verify$/m.test(REPORT_FORMAT) && REPORT_FORMAT.trimEnd().endsWith('— or "None")'),
			REPORT_FORMAT.trimEnd().split("\n").slice(-2).join(" | ").slice(0, 100),
		);
	}
	// placement claim, tested not asserted: a cap-hit digest keeps the caveat bullet
	{
		const longDigest = [
			"### Digest",
			"- shipped the widget",
			...Array.from({ length: 60 }, (_, i) => `- bullet ${i}: did the thing and verified it with a check`),
			"- caveat: the overlay suite was never run on Windows",
		].join("\n");
		const [capped] = capToBytes(longDigest, 400);
		check(
			"caveat-bullet-survives-digest-cap",
			Buffer.byteLength(capped, "utf8") < Buffer.byteLength(longDigest, "utf8") && capped.includes("the overlay suite was never run on Windows") && /- caveat:/.test(capped),
			capped.replace(/\n/g, " | ").slice(-90),
		);
	}

	// extraction: heading variants, and "None" filtered
	for (const h of ["## Caveats / could not verify", "## Caveats", "### Caveats / could not verify", "# caveats / could not verify"]) {
		const got = caveatsInReport(
			`### Digest\n- x\n## Summary\ns\n## Open Issues / Needs Decision\n- decide X\n${h}\n- not tested on Windows\n- unmeasurable: no local model server\n`,
		);
		check(`caveats-heading:${h}`, JSON.stringify(got) === JSON.stringify(["- not tested on Windows", "- unmeasurable: no local model server"]), JSON.stringify(got));
	}
	check("caveats-none-empty", caveatsInReport("## Summary\ns\n## Caveats / could not verify\nNone\n").length === 0);
	check("caveats-none-bullet", caveatsInReport("## Caveats / could not verify\n- None\n").length === 0);
	check("caveats-absent-empty", caveatsInReport("### Digest\n- x\n## Summary\ns\n## Open Issues / Needs Decision\n- decide X\n").length === 0);

	// REGRESSION: the new trailing section must not break Needs Decision extraction
	{
		const rep = "### Digest\n- x\n## Summary\ns\n## Open Issues / Needs Decision\n- decide X\n- fix Y\n## Caveats / could not verify\n- not tested on Windows\n";
		check(
			"open-issues-unaffected-by-trailing-caveats",
			JSON.stringify(openIssuesInReport(rep)) === JSON.stringify(["- decide X", "- fix Y"]),
			JSON.stringify(openIssuesInReport(rep)),
		);
		check("caveats-do-not-swallow-open-issues", JSON.stringify(caveatsInReport(rep)) === JSON.stringify(["- not tested on Windows"]), JSON.stringify(caveatsInReport(rep)));
		// and the inverse ordering (a malformed worker report that inverts the sections)
		const inv = "## Caveats / could not verify\n- weak spot\n## Open Issues / Needs Decision\n- decide X\n";
		check(
			"caveats-before-open-issues-both-extract",
			caveatsInReport(inv).length === 1 && openIssuesInReport(inv).length === 1,
			`${JSON.stringify(caveatsInReport(inv))}|${JSON.stringify(openIssuesInReport(inv))}`,
		);
	}

	// aggregation into final-report.md, through the real plan-dir path trust boundary
	{
		const id = "20260821-000000-caveats-test";
		const now = new Date().toISOString();
		const mk = (taskId, reportText) => {
			const dir = path.join(tmpHome, ".pi", "plans", id, "tasks", taskId);
			fs.mkdirSync(dir, { recursive: true });
			const rp = path.join(dir, "report.md");
			fs.writeFileSync(rp, reportText);
			return { id: taskId, title: `T ${taskId}`, mission: "m", attachedReports: [], status: "done", failureReason: null, reportPath: rp, startedAt: now, endedAt: now };
		};
		const taskWithCaveats = mk(
			"t1",
			"### Digest\n- a\n## Open Issues / Needs Decision\n- decide X\n## Caveats / could not verify\n- not tested on Windows\n- the flaky suite was left running\n",
		);
		const taskNoCaveats = mk("t2", "### Digest\n- b\n## Open Issues / Needs Decision\n- decide Z\n## Caveats / could not verify\nNone\n");
		const taskLegacy = mk("t3", "### Digest\n- c\n## Summary\ns\n## Verification\nran npm test\n## Open Issues / Needs Decision\n- old-style report, no caveats section\n");
		const badPath = { ...mk("t4", "## Caveats / could not verify\n- must never be read\n"), reportPath: "/etc/passwd" };
		const plan = {
			id,
			version: 1,
			goal: "g",
			repo: scratchRepo,
			createdAt: now,
			updatedAt: now,
			status: "complete",
			outlook: [],
			tasks: [taskWithCaveats, taskNoCaveats, taskLegacy, badPath],
		};
		check(
			"aggregate-caveats-only-real-lines",
			JSON.stringify(aggregateCaveats(plan)) === JSON.stringify([{ taskId: "t1", lines: ["- not tested on Windows", "- the flaky suite was left running"] }]),
			JSON.stringify(aggregateCaveats(plan)),
		);
		const fr = buildFinalReport(plan, "summary");
		const frLines = fr.split("\n");
		const caveatsIdx = frLines.indexOf("## Caveats / could not verify");
		const issuesIdx = frLines.indexOf("## Open Issues / Needs Decision");
		check("final-report-caveats-section-before-open-issues", caveatsIdx >= 0 && issuesIdx > caveatsIdx, `caveats@${caveatsIdx} issues@${issuesIdx}`);
		check(
			"final-report-caveats-lines",
			frLines[caveatsIdx + 1] === "- [t1] not tested on Windows" && frLines[caveatsIdx + 2] === "- [t1] the flaky suite was left running",
			frLines.slice(caveatsIdx + 1, caveatsIdx + 3).join(" | "),
		);
		// the aggregation must NOT have leaked caveats into Needs Decision, nor dropped its lines
		const issuesBody = frLines.slice(issuesIdx + 1).filter((l) => l.startsWith("- ["));
		check(
			"final-report-open-issues-still-complete",
			issuesBody.length === 3 && issuesBody.every((l) => /\[(t1|t2|t3)\]/.test(l)) && !issuesBody.some((l) => /Windows|flaky suite/.test(l)),
			issuesBody.join(" | "),
		);
		// back-compat: a plan whose reports predate the section prints None, never crashes
		const legacyPlan = { ...plan, tasks: [taskLegacy, taskNoCaveats] };
		const frLegacy = buildFinalReport(legacyPlan, "summary");
		const lIdx = frLegacy.split("\n").indexOf("## Caveats / could not verify");
		check(
			"final-report-caveats-none-when-empty",
			frLegacy.split("\n")[lIdx + 1] === "None",
			frLegacy
				.split("\n")
				.slice(lIdx, lIdx + 2)
				.join(" | "),
		);
		// corrupt recorded path is skipped, never read
		check(
			"aggregate-caveats-skips-corrupt-path",
			!aggregateCaveats({ ...plan, tasks: [badPath] }).some((e) => e.lines.some((l) => /root:/.test(l))),
			JSON.stringify(aggregateCaveats({ ...plan, tasks: [badPath] })),
		);
	}
}

// ---------------------------------------------------------------- protocol/mission requirement dedupe
//
// Owner decision: the report FORMAT stays in BOTH copies (recency helps local
// models), but the requirement BULLETS are single-sourced (WORKER_REQUIREMENTS)
// and must render identically in the system protocol and the mission. This is
// the regression guard: if either call site drifts back to its own wording, the
// joined shared text stops appearing verbatim in one of the two rendered copies.
{
	const prompts = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/prompts.ts"));
	const { workerProtocol, buildMissionPrompt, WORKER_REQUIREMENTS, REPORT_FORMAT } = prompts;
	const cfg = { contextBudgetTokens: 131072, reportCapBytes: 8192 };
	const proto = workerProtocol(cfg);
	const mission = buildMissionPrompt({ taskId: "t1", title: "T", mission: "m", reportCapBytes: 8192 });
	const bullets = WORKER_REQUIREMENTS.join("\n");
	check("p8-bullets-single-sourced-protocol", proto.includes(bullets), proto.split("\n").slice(0, 8).join(" | ").slice(0, 200));
	check(
		"p8-bullets-single-sourced-mission",
		mission.includes(bullets),
		mission
			.split("\n")
			.filter((l) => l.startsWith("- "))
			.join(" | ")
			.slice(0, 200),
	);
	// the old drifted wording must be gone from both copies
	check("p8-no-drifted-temp-files-variant", !proto.includes("temp files: /tmp") && !mission.includes("temp files: /tmp"), "");
	// the report format is kept in BOTH (owner decision — recency)
	check("p8-format-kept-in-both", proto.includes(REPORT_FORMAT) && mission.includes(REPORT_FORMAT), "");
}

// ---------------------------------------------------------------- heartbeat liveness + recovery scan
//
// "running in plan.json ⟹ a live executor owns it" — proven by heartbeatAt.
// Four fake plans written directly on disk; the startup scan must interrupt
// only the missing/stale heartbeats and leave live executors + terminal tasks
// (and their plans) untouched. Truth is verified by re-reading plan.json.
{
	const planStore = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "plan-store.ts"));
	const { recoverStalePlans, RECOVERY_GRACE_MS } = planStore;
	check("recovery-grace-exported", RECOVERY_GRACE_MS === 30_000, String(RECOVERY_GRACE_MS));

	const nowMs = Date.now();
	const iso = (msAgo) => new Date(nowMs - msAgo * 1000).toISOString();
	const mkTask = (extra = {}) => ({
		id: "t1",
		title: "scan task",
		mission: "m",
		attachedReports: [],
		status: "running",
		failureReason: null,
		...extra,
	});
	const writeFakePlan = (id, goal, task) => {
		const dir = path.join(tmpHome, ".pi", "plans", id);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(
			path.join(dir, "plan.json"),
			JSON.stringify({ id, version: 1, goal, repo: scratchRepo, createdAt: iso(7200), updatedAt: iso(60), status: "active", outlook: [], tasks: [task] }, null, 2) + "\n",
		);
	};

	writeFakePlan("scan-a-no-hb", "scan test a", mkTask()); // (a) running, NO heartbeat
	writeFakePlan("scan-b-stale-hb", "scan test b", mkTask({ heartbeatAt: iso(60) })); // (b) running, heartbeat 60s old
	writeFakePlan("scan-c-live-hb", "scan test c", mkTask({ heartbeatAt: iso(5) })); // (c) running, heartbeat 5s old (live)
	writeFakePlan("scan-d-done", "scan test d", mkTask({ status: "done", heartbeatAt: iso(600), endedAt: iso(500) })); // (d) done

	const changed = recoverStalePlans(nowMs);
	const changedIds = changed.map((p) => p.id).sort();

	const a = readPlan("scan-a-no-hb");
	const b = readPlan("scan-b-stale-hb");
	const c = readPlan("scan-c-live-hb");
	const d = readPlan("scan-d-done");
	check("scan-no-heartbeat-interrupted", a.tasks[0].status === "interrupted" && !!a.tasks[0].endedAt, a.tasks[0].status);
	check("scan-stale-heartbeat-interrupted", b.tasks[0].status === "interrupted" && !!b.tasks[0].endedAt, b.tasks[0].status);
	check("scan-live-heartbeat-stays-running", c.tasks[0].status === "running", c.tasks[0].status);
	check("scan-done-task-untouched", d.tasks[0].status === "done", d.tasks[0].status);
	check("scan-changed-list-exact", JSON.stringify(changedIds) === JSON.stringify(["scan-a-no-hb", "scan-b-stale-hb"]), changedIds.join(",") || "(none)");

	// clean up the four fake plans so they don't leak into other assertions
	for (const id of ["scan-a-no-hb", "scan-b-stale-hb", "scan-c-live-hb", "scan-d-done"]) {
		fs.rmSync(path.join(tmpHome, ".pi", "plans", id), { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------- resolveWorkerModel (profiles + per-dispatch selection)
//
// Pure unit tests of the resolver — no LLM, no plan lifecycle. Re-importing
// index.ts is safe: jiti's module cache returns the same instance fakePi was
// already registered against.
{
	const indexMod = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "index.ts"));
	const { resolveWorkerModel } = indexMod;

	const baseCfg = (over = {}) => ({
		contextBudgetTokens: 96000,
		reportCapBytes: 8192,
		digestCapBytes: 1536,
		maxAttachedReportBytes: 32768,
		maxTurns: 60,
		loopThresholdWarn: 3,
		loopThresholdAbort: 5,
		model: null,
		thinking: null,
		gitRecord: true,
		profiles: {},
		defaultProfile: undefined,
		...over,
	});
	const mkCtx = (model, thinkingLevel, findImpl) => ({
		model,
		thinkingLevel,
		modelRegistry: findImpl ? { find: findImpl } : undefined,
	});
	const resolveOrErr = (params, cfg, ctx) => {
		try {
			return { r: resolveWorkerModel(ctx, params, cfg) };
		} catch (e) {
			return { err: e.message };
		}
	};

	const mainProfile = { model: "Lemonade/Qwen3.8-27B-GGUF", thinking: "medium", description: "x" };

	// (a) back-compat: no profiles → inherit conductor model/thinking, profile undefined
	{
		const o = resolveOrErr({}, baseCfg(), mkCtx({ provider: "unsloth", id: "m" }, "off"));
		check("resolve-backcompat-inherit", !o.err && o.r.model === "unsloth/m" && o.r.thinking === "off" && o.r.profile === undefined, o.err ?? JSON.stringify(o.r));
	}
	// (b) default profile wins over conductor inheritance
	{
		const cfg = baseCfg({ profiles: { main: mainProfile }, defaultProfile: "main" });
		const o = resolveOrErr({}, cfg, mkCtx(null, "off"));
		check("resolve-default-profile", !o.err && o.r.model === "Lemonade/Qwen3.8-27B-GGUF" && o.r.thinking === "medium" && o.r.profile === "main", o.err ?? JSON.stringify(o.r));
	}
	// (c) explicit profile (thinking null → no --thinking flag)
	{
		const cfg = baseCfg({ profiles: { main: mainProfile, coder: { model: "Lemonade/Qwen3-Coder-Next-GGUF", thinking: null } } });
		const o = resolveOrErr({ profile: "coder" }, cfg, mkCtx(null, "off"));
		check("resolve-explicit-profile", !o.err && o.r.model === "Lemonade/Qwen3-Coder-Next-GGUF" && o.r.thinking === null && o.r.profile === "coder", o.err ?? JSON.stringify(o.r));
	}
	// (d) explicit model deviates: other dimension still from the (default) profile
	{
		const cfg = baseCfg({ profiles: { main: mainProfile }, defaultProfile: "main" });
		const o = resolveOrErr({ model: "Lemonade/other" }, cfg, mkCtx(null, "off"));
		check("resolve-explicit-model-custom", !o.err && o.r.model === "Lemonade/other" && o.r.thinking === "medium" && o.r.profile === "custom", o.err ?? JSON.stringify(o.r));
	}
	// (e) explicit thinking deviates: model still from the default profile
	{
		const cfg = baseCfg({ profiles: { main: mainProfile }, defaultProfile: "main" });
		const o = resolveOrErr({ thinking: "xhigh" }, cfg, mkCtx(null, "off"));
		check(
			"resolve-explicit-thinking-custom",
			!o.err && o.r.thinking === "xhigh" && o.r.model === "Lemonade/Qwen3.8-27B-GGUF" && o.r.profile === "custom",
			o.err ?? JSON.stringify(o.r),
		);
	}
	// (f) unknown profile throws with the available list (name + description)
	{
		const cfg = baseCfg({ profiles: { main: mainProfile }, defaultProfile: "main" });
		const o = resolveOrErr({ profile: "nope" }, cfg, mkCtx(null, "off"));
		check("resolve-unknown-profile-throws", o.err !== undefined && /Unknown profile 'nope'/.test(o.err) && o.err.includes("main — x"), o.err ?? JSON.stringify(o.r));
	}
	// (g) config.model fallback (no profile system participating)
	{
		const o = resolveOrErr({}, baseCfg({ model: "Lemonade/cfgmodel" }), mkCtx(null, "off"));
		check("resolve-config-model-fallback", !o.err && o.r.model === "Lemonade/cfgmodel" && o.r.thinking === "off" && o.r.profile === undefined, o.err ?? JSON.stringify(o.r));
	}
	// (h) non-reasoning model + thinking → rejected
	{
		const cfg = baseCfg({ profiles: { coder: { model: "Lemonade/NoThink", thinking: "low" } } });
		const o = resolveOrErr(
			{ profile: "coder" },
			cfg,
			mkCtx(null, "off", () => ({ reasoning: false })),
		);
		check("resolve-no-thinking-model-rejected", o.err !== undefined && /does not support thinking/.test(o.err), o.err ?? JSON.stringify(o.r));
	}
	// (i) unsupported thinking level → rejected, message lists supported levels
	{
		const map = { off: "x", low: null, medium: "y" };
		const o = resolveOrErr(
			{ thinking: "low" },
			baseCfg({ model: "Lemonade/Lvl" }),
			mkCtx(null, "off", () => ({ reasoning: true, thinkingLevelMap: map })),
		);
		check(
			"resolve-unsupported-level-rejected",
			o.err !== undefined && /does not support thinking level 'low'/.test(o.err) && o.err.includes("medium"),
			o.err ?? JSON.stringify(o.r),
		);
	}
	// (j) supported thinking level → passes
	{
		const map = { off: "x", low: null, medium: "y" };
		const o = resolveOrErr(
			{ thinking: "medium" },
			baseCfg({ model: "Lemonade/Lvl" }),
			mkCtx(null, "off", () => ({ reasoning: true, thinkingLevelMap: map })),
		);
		check("resolve-supported-level-passes", !o.err && o.r.thinking === "medium" && o.r.model === "Lemonade/Lvl", o.err ?? JSON.stringify(o.r));
	}
	// (k) registry miss → warn + pass through (no throw)
	{
		const cfg = baseCfg({ profiles: { coder: { model: "Lemonade/Unknown", thinking: "low" } } });
		let warned = "";
		const realWarn = console.warn;
		console.warn = (msg) => {
			warned = String(msg);
		};
		let o;
		try {
			o = resolveOrErr(
				{ profile: "coder" },
				cfg,
				mkCtx(null, "off", () => undefined),
			);
		} finally {
			console.warn = realWarn;
		}
		check(
			"resolve-registry-miss-passes",
			!o.err && o.r.model === "Lemonade/Unknown" && o.r.thinking === "low" && warned.includes("passing through"),
			`${o.err ?? "ok"} / warn: ${warned || "(none)"}`,
		);
	}
}

// ---------------------------------------------------------------- plan overlay: mission view
// (the former framed-feedback checks were removed with that feature)
{
	const fakePlan2 = {
		id: "20260819-000000-mission-test",
		goal: "Mission test",
		repo: scratchRepo,
		status: "active",
		outlook: ["A"],
		tasks: [
			{ id: "t1", title: "Do the thing", mission: "Do the thing\nline two", status: "done" },
			{ id: "t2", title: "More", mission: "more", status: "done" },
		],
	};
	const tui = { requestRender: () => {}, terminal: { columns: 160, rows: 40 } };
	const comp = new ui.PlanOverlayComponent({
		tui,
		theme: fakeTheme,
		done: () => {},
		getSnapshot: () => ({ plan: fakePlan2, recoverable: [], running: null, liveLines: [] }),
	});
	// 'm' mission view on the selected task (index 0, mission with two lines)
	comp.handleInput("m");
	let out = comp.render(160).join("\n");
	check(
		"overlay-mission-view",
		out.startsWith("MISSION — t1 Do the thing") && out.includes("Do the thing") && out.includes("line two"),
		out.split("\n").slice(0, 3).join(" | ").slice(0, 120),
	);
	comp.handleInput("\x1b");
	out = comp.render(160).join("\n");
	check("overlay-mission-back-to-main", out.includes("TASKS") && out.includes("OUTLOOK (1)"), out.split("\n").slice(0, 2).join(" | ").slice(0, 100));
	comp.dispose();
}

// ---------------------------------------------------------------- surfacing model/thinking/profile
{
	// (a) widget line appends the running task's profile (idle line unchanged)
	const fakeWidgetPlan = { id: "20260821-000000-widget-test", tasks: [], outlook: [] };
	const wRunning = { taskId: "t4", startedAt: new Date().toISOString(), peakContextTokens: 41000, turns: 2, profile: "coder" };
	const wWith = ui.widgetLines(fakeWidgetPlan, wRunning).join(" ");
	check("widget-running-profile", wWith.includes("coder") && wWith.includes("t4 running"), wWith);
	const wIdle = ui.widgetLines(fakeWidgetPlan, null).join(" ");
	check("widget-idle-unchanged", wIdle.endsWith("· idle") && !wIdle.includes("coder"), wIdle);
	// (b) widget line with a known budget shows the parenthesized percent; without one, bare `ctx NNk`
	const wBudget = ui
		.widgetLines(fakeWidgetPlan, { taskId: "t4", startedAt: new Date().toISOString(), peakContextTokens: 41000, turns: 2, profile: "coder", budgetTokens: 131072 })
		.join(" ");
	check("widget-running-budget-pct", wBudget.includes("ctx 41k/131k (31%)"), wBudget);
	check("widget-running-no-budget-bare", wWith.includes("ctx 41k") && !wWith.includes("/") && !wWith.includes("NaN") && !wWith.includes("undefined"), wWith);
	// call row shows the requested profile
	const callText = ui.dispatchRenderCall({ title: "T", mission: "m", profile: "fast" }, fakeTheme).render(160).join("\n");
	check("render-call-profile", callText.includes("T") && callText.includes("fast"), callText.slice(0, 80));

	// (b) final result row appends `· <profile> · thinking …|no-thinking` (only when profile present)
	const dWith = ui.dispatchRenderResult(
		{
			content: [],
			details: {
				status: "done",
				taskId: "t1",
				title: "X",
				digest: "### Digest\n- a",
				changedFiles: ["f"],
				turns: 1,
				peakContextTokens: 1000,
				profile: "main",
				thinking: "medium",
				usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 0 },
				reportPath: "/r.md",
			},
		},
		{ expanded: false, isPartial: false },
		fakeTheme,
	);
	const dWithText = dWith.render(160).join("\n");
	check(
		"render-row-result-profile",
		dWithText.includes("main") && dWithText.includes("thinking medium"),
		dWithText.split("\n").find((l) => l.includes("turns")) ?? "no stats line",
	);
	const dCompat = ui.dispatchRenderResult(
		{
			content: [],
			details: {
				status: "done",
				taskId: "t1",
				title: "X",
				digest: "### Digest\n- a",
				changedFiles: ["f"],
				turns: 1,
				peakContextTokens: 1000,
				usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 0 },
				reportPath: "/r.md",
			},
		},
		{ expanded: false, isPartial: false },
		fakeTheme,
	);
	const dCompatText = dCompat.render(160).join("\n");
	check("render-row-result-backcompat", !dCompatText.includes("no-thinking") && !dCompatText.includes(" · main"), dCompatText.split("\n").find((l) => l.includes("turns")) ?? "");

	// (c) final-report.md per-task index gains profile/model/thinking
	const planStore = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "plan-store.ts"));
	const now = new Date().toISOString();
	const finalPlan = {
		id: "20260821-000000-final-test",
		version: 1,
		goal: "g",
		repo: scratchRepo,
		createdAt: now,
		updatedAt: now,
		status: "complete",
		outlook: [],
		tasks: [
			{
				id: "t1",
				title: "T",
				mission: "m",
				attachedReports: [],
				status: "done",
				failureReason: null,
				digest: "- d",
				profile: "coder",
				model: "Lemonade/Qwen3-Coder-Next-GGUF",
				thinking: null,
				turns: 2,
				peakContextTokens: 1000,
				startedAt: now,
				endedAt: now,
			},
		],
	};
	const finalReport = planStore.buildFinalReport(finalPlan, "summary");
	check(
		"final-report-model-info",
		finalReport.includes("profile coder") && finalReport.includes("model Lemonade/Qwen3-Coder-Next-GGUF") && finalReport.includes("no-thinking"),
		finalReport.split("\n").find((l) => l.includes("profile coder")) ?? "no profile line",
	);
	// back-compat: a task with no profile/model/thinking renders the same meta as before
	const legacyReport = planStore.buildFinalReport({ ...finalPlan, tasks: [{ ...finalPlan.tasks[0], profile: undefined, model: undefined, thinking: undefined }] }, "summary");
	check(
		"final-report-backcompat",
		!legacyReport.includes("profile ") && !legacyReport.includes("model ") && !legacyReport.includes("no-thinking"),
		legacyReport.split("\n").find((l) => l.includes("turns 2")) ?? "no meta line",
	);

	// (d) plan_status task-log lines include the profile (last check: rebinds fakeCtx to secondPlan)
	const pj2 = path.join(tmpHome, ".pi", "plans", secondPlanId, "plan.json");
	const p2 = JSON.parse(fs.readFileSync(pj2, "utf8"));
	const t0 = p2.tasks[0];
	t0.status = "done";
	t0.profile = "coder";
	t0.model = "Lemonade/Qwen3-Coder-Next-GGUF";
	t0.thinking = "high";
	fs.writeFileSync(pj2, JSON.stringify(p2, null, 2));
	for (const h of eventHandlers.session_start ?? []) await h({}, fakeCtx); // rebind active plan for fakeCtx
	const psRes = await tools.plan_status.execute("tc-plan-status", {}, new AbortController().signal, () => {}, fakeCtx);
	const psText = psRes.content[0].text;
	const t0Line = psText.split("\n").find((l) => l.includes(`[${t0.status}] ${t0.title}`)) ?? "";
	check("plan-status-profile", t0Line.includes(` · coder`), t0Line.slice(0, 120));
}
// ---------------------------------------------------------------- interruption resilience (recovery paths, no LLM)
section("interruption resilience");
//
// (a) /proc liveness helpers sanity; (b) REAL orphan kill of a throwaway
// `sleep 300`; (c) back-compat for a task with no pid recorded (an old plan) or a
// dead pid → interrupted, never killed; (d) resume-time session-file sanitization;
// (e) partial-report + git-state backfill in a real scratch git repo. Fake plan dirs
// are cleaned up
// as we go so they never leak into other assertions.
{
	const workerMod = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "worker.ts"));
	const { isPidAlive, readProcStartTime } = workerMod;
	const planStore4 = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "plan-store.ts"));
	const { recoverStalePlans, sanitizeSessionFile, readLastAssistantText } = planStore4;
	const { spawn: cpSpawn } = await import("node:child_process");

	const nowMs4 = Date.now();
	const iso4 = (msAgo) => new Date(nowMs4 - msAgo).toISOString();
	const mkTask4 = (extra = {}) => ({
		id: "t1",
		title: "recovery task",
		mission: "m",
		attachedReports: [],
		status: "running",
		failureReason: null,
		...extra,
	});
	const writeFakePlan4 = (id, goal, task, repo) => {
		const dir = path.join(tmpHome, ".pi", "plans", id);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(
			path.join(dir, "plan.json"),
			JSON.stringify({ id, version: 1, goal, repo, createdAt: iso4(7200_000), updatedAt: iso4(1000), status: "active", outlook: [], tasks: [task] }, null, 2) + "\n",
		);
	};

	// (a) /proc helpers sanity: pid 1 is alive with a starttime; a freshly
	// exited child is a confirmed-dead pid (robust against pid_max quirks)
	const st1 = readProcStartTime(1);
	check("proc-starttime-readable-for-pid1", typeof st1 === "string" && st1.length > 0, String(st1));
	check("pid-alive-true-for-pid1", isPidAlive(1) === true);
	const deadProc = cpSpawn(process.execPath, ["-e", "setTimeout(()=>{},50)"]);
	await new Promise((res) => deadProc.on("exit", res));
	const deadPid = deadProc.pid;
	check("pid-alive-false-for-exited-child", isPidAlive(deadPid) === false, `pid ${deadPid}`);

	// (b) orphan kill (REAL): a live `sleep 300` recorded as the worker pid of
	// a stale-running task must be killed by the scan + reported via callback
	const sleepProc = cpSpawn("sleep", ["300"]);
	await new Promise((res) => setTimeout(res, 200)); // let the child exec so /proc/<pid>/stat exists
	const sleepPid = sleepProc.pid;
	const sleepStart = readProcStartTime(sleepPid);
	writeFakePlan4("orphan-kill-test", "orphan kill", mkTask4({ heartbeatAt: iso4(60_000), pid: sleepPid, pidStartTime: sleepStart }), scratchRepo);
	const killed = [];
	const changed4 = recoverStalePlans(nowMs4, 30_000, (info) => killed.push(info));
	const killPlan = readPlan("orphan-kill-test");
	check("recovery-scan-stamps-orphan-task-interrupted", killPlan.tasks[0].status === "interrupted" && !!killPlan.tasks[0].endedAt, killPlan.tasks[0].status);
	// the SIGTERM'd child may linger as a zombie until libuv reaps it — poll briefly
	let aliveAfter = true;
	// poll first, sleep only while the child lives: same poll/sleep counts and
	// same final aliveAfter as the old assign-in-loop-condition form
	for (let i = 0; i < 40; i++) {
		aliveAfter = isPidAlive(sleepPid);
		if (!aliveAfter) break;
		await new Promise((r) => setTimeout(r, 250));
	}
	check("recovery-scan-kills-matching-orphan", !aliveAfter, `pid ${sleepPid} still alive=${aliveAfter}`);
	check(
		"orphan-kill-callback-reports-pid-plan-task",
		killed.length === 1 && killed[0].pid === sleepPid && killed[0].planId === "orphan-kill-test" && killed[0].taskId === "t1",
		JSON.stringify(killed),
	);
	check(
		"orphan-kill-plan-in-changed-list",
		changed4
			.map((p) => p.id)
			.sort()
			.join(",") === "orphan-kill-test",
		changed4.map((p) => p.id).join(","),
	);
	fs.rmSync(path.join(tmpHome, ".pi", "plans", "orphan-kill-test"), { recursive: true, force: true });

	// (c) back-compat: (c1) old plan with NO pid field → interrupted, no callback;
	// (c2) recorded pid already dead → interrupted, NOT killed, no callback
	writeFakePlan4("orphan-kill-nopid", "orphan kill, no pid recorded", mkTask4({ heartbeatAt: iso4(60_000) }), scratchRepo);
	writeFakePlan4("orphan-kill-deadpid", "orphan kill, dead pid", mkTask4({ heartbeatAt: iso4(60_000), pid: deadPid, pidStartTime: "12345" }), scratchRepo);
	const killed2 = [];
	const changed5 = recoverStalePlans(nowMs4, 30_000, (info) => killed2.push(info));
	const c1 = readPlan("orphan-kill-nopid");
	const c2 = readPlan("orphan-kill-deadpid");
	check("orphan-kill-backcompat-when-no-pid", c1.tasks[0].status === "interrupted", c1.tasks[0].status);
	check("orphan-kill-dead-pid-still-interrupted-not-killed", c2.tasks[0].status === "interrupted", c2.tasks[0].status);
	check(
		"orphan-kill-no-callback-for-nopid-or-deadpid",
		killed2.length === 0 &&
			changed5
				.map((p) => p.id)
				.sort()
				.join(",") === "orphan-kill-deadpid,orphan-kill-nopid",
		`killed=${JSON.stringify(killed2)} changed=${changed5.map((p) => p.id).join(",")}`,
	);
	for (const id of ["orphan-kill-nopid", "orphan-kill-deadpid"]) {
		fs.rmSync(path.join(tmpHome, ".pi", "plans", id), { recursive: true, force: true });
	}

	// (d) sanitize at resume: 3 valid JSONL lines + a truncated final line
	const sessCorrupt = path.join(tmpHome, "sess-corrupt.jsonl");
	const validLines = [
		JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "do the thing" }] } }),
		JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "working..." }] } }),
		JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "sanitized text" }] } }),
	];
	fs.writeFileSync(sessCorrupt, validLines.join("\n") + "\n{" + '"type":"message","mess', { encoding: "utf8" });
	const sRes = sanitizeSessionFile(sessCorrupt);
	check("sanitize-reports-dropped-trailing-bytes", !!sRes && sRes.droppedBytes > 0, JSON.stringify(sRes));
	const sLines = fs.readFileSync(sessCorrupt, "utf8").split("\n");
	const sNonEmpty = sLines.filter((l) => l.trim() !== "");
	const allParse = sNonEmpty.every((l) => {
		try {
			JSON.parse(l);
			return true;
		} catch {
			return false;
		}
	});
	check("sanitize-leaves-three-parseable-lines", sNonEmpty.length === 3 && allParse, `${sNonEmpty.length} non-empty line(s), allParse=${allParse}`);
	check("sanitize-preserves-last-assistant-text", readLastAssistantText(sessCorrupt) === "sanitized text", readLastAssistantText(sessCorrupt));
	// clean file → 0 dropped, content untouched
	const sessClean = path.join(tmpHome, "sess-clean.jsonl");
	const cleanContent = validLines.join("\n") + "\n";
	fs.writeFileSync(sessClean, cleanContent, { encoding: "utf8" });
	const cRes = sanitizeSessionFile(sessClean);
	check("sanitize-clean-file-zero-dropped-unchanged", !!cRes && cRes.droppedBytes === 0 && fs.readFileSync(sessClean, "utf8") === cleanContent, JSON.stringify(cRes));
	// missing file → null
	check("sanitize-missing-file-returns-null", sanitizeSessionFile(path.join(tmpHome, "nope.jsonl")) === null);
	fs.rmSync(sessCorrupt, { force: true });
	fs.rmSync(sessClean, { force: true });

	// (d2) sanitize MID-file corruption (not only trailing): a non-JSON line
	// in the middle of the file is dropped too, and the exact survivors survive
	const sessMid = path.join(tmpHome, "sess-mid.jsonl");
	const midGarbage = "{mid-file-garbage-not-json";
	fs.writeFileSync(sessMid, [validLines[0], midGarbage, validLines[1], validLines[2]].join("\n") + "\n", { encoding: "utf8" });
	const mRes = sanitizeSessionFile(sessMid);
	// contract: empty lines are kept — the trailing "" from split("\n") survives
	// the drop of the mid-garbage line, so the rewritten file ends with a blank
	// line ("\n\n")
	const mExpected = validLines.join("\n") + "\n\n";
	check("sanitize-mid-corruption-drops-garbage-bytes", !!mRes && mRes.droppedBytes === Buffer.byteLength(midGarbage, "utf8"), JSON.stringify(mRes));
	check("sanitize-mid-corruption-survivors-exact", fs.readFileSync(sessMid, "utf8") === mExpected, fs.readFileSync(sessMid, "utf8").split("\n").join(" | "));
	check("sanitize-mid-corruption-last-assistant-intact", readLastAssistantText(sessMid) === "sanitized text", readLastAssistantText(sessMid));
	fs.rmSync(sessMid, { force: true });

	// (e) report + git-state backfill: REAL scratch git repo with uncommitted changes
	const bbRepo = path.join(tmpHome, "backfill-repo");
	fs.mkdirSync(bbRepo, { recursive: true });
	{
		const git = (args) => execSync(`git ${args}`, { cwd: bbRepo, stdio: ["ignore", "pipe", "ignore"] });
		git("init -b main");
		git("config user.email test@example.com");
		git("config user.name Test");
		fs.writeFileSync(path.join(bbRepo, "a.txt"), "one\n");
		git("add a.txt");
		git("commit -m init");
		fs.writeFileSync(path.join(bbRepo, "a.txt"), "one\ntwo\n"); // tracked, modified
		fs.writeFileSync(path.join(bbRepo, "b.txt"), "untracked\n"); // new file
	}
	const bbHead = execSync(`git rev-parse HEAD`, { cwd: bbRepo, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8" }).trim();
	// session file at its STANDARD location (<planDir>/tasks/t1/session.jsonl):
	// the recovery scan verifies recorded paths against the plan dir, so a session outside the plan dir is refused
	const bbSession = path.join(tmpHome, ".pi", "plans", "backfill-test", "tasks", "t1", "session.jsonl");
	fs.mkdirSync(path.dirname(bbSession), { recursive: true });
	fs.writeFileSync(
		bbSession,
		[
			JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "do it" }] } }),
			JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "I got partway done." }] } }),
		].join("\n") + "\n",
		{ encoding: "utf8" },
	);
	writeFakePlan4("backfill-test", "report backfill", mkTask4({ heartbeatAt: iso4(60_000), sessionPath: bbSession, preSha: bbHead }), bbRepo);
	const changed6 = recoverStalePlans(nowMs4, 30_000);
	const eb = readPlan("backfill-test");
	const t = eb.tasks[0];
	check("recovery-stamps-stale-task-interrupted", t.status === "interrupted", t.status);
	const rp = path.join(tmpHome, ".pi", "plans", "backfill-test", "tasks", "t1", "report.md");
	const reportOk = fs.existsSync(rp) && fs.readFileSync(rp, "utf8").includes("I got partway done.") && fs.readFileSync(rp, "utf8").includes("recovered on restart");
	check("recovery-writes-partial-report-from-session", t.reportPath === rp && reportOk, t.reportPath ?? "(no reportPath)");
	check("recovery-derives-digest-from-session", typeof t.digest === "string" && t.digest.includes("I got partway done."), (t.digest ?? "").slice(0, 60));
	check("recovery-backfills-postsha-and-dirty", t.postSha === bbHead && t.dirtyAfter === true, `postSha=${t.postSha} dirtyAfter=${t.dirtyAfter}`);
	check("recovery-backfills-changed-files", Array.isArray(t.changedFiles) && t.changedFiles.includes("a.txt") && t.changedFiles.includes("b.txt"), JSON.stringify(t.changedFiles));
	check(
		"recovery-backfill-plan-in-changed-list",
		changed6
			.map((p) => p.id)
			.sort()
			.join(",") === "backfill-test",
		changed6.map((p) => p.id).join(","),
	);
	fs.rmSync(path.join(tmpHome, ".pi", "plans", "backfill-test"), { recursive: true, force: true });
	fs.rmSync(bbSession, { force: true });
	fs.rmSync(bbRepo, { recursive: true, force: true });
}

// ---------------------------------------------------------------- T4a: recovery scan — mismatched starttime (live pid, wrong starttime)
//
// A live pid with a DIFFERENT starttime (PID-reuse simulation) must NOT be
// killed. Read plan-store.ts:342-345: the kill path requires `sameProc` to be
// true, but `task.status = "interrupted"` is stamped UNCONDITIONALLY after the
// kill check. So the assertions are: process still alive, callback NOT fired,
// but task IS marked interrupted (that is what the code does).
{
	const { spawn: cpSpawn } = await import("node:child_process");
	const workerModT4 = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "worker.ts"));
	const { isPidAlive, readProcStartTime } = workerModT4;
	const planStoreT4 = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "plan-store.ts"));
	const { recoverStalePlans } = planStoreT4;

	// spawn a long-lived child; its pid is alive and has a real starttime
	const liveProc = cpSpawn("sleep", ["300"]);
	await new Promise((res) => setTimeout(res, 200)); // let /proc/<pid>/stat materialize
	const livePid = liveProc.pid;
	const realStart = readProcStartTime(livePid);
	check("t4a-live-proc-alive", isPidAlive(livePid), `pid ${livePid} alive`);
	check("t4a-real-starttime-read", typeof realStart === "string" && realStart.length > 0, String(realStart));

	// MUTATE the starttime: a different string (simulate PID reuse)
	const mutatedStart = String(parseInt(realStart, 10) + 1);
	check("t4a-starttime-mutated", mutatedStart !== realStart, `real=${realStart} mutated=${mutatedStart}`);

	// write a fake plan: running task with the live pid but WRONG starttime
	const t4aPlanId = "t4a-mismatch-test";
	const nowMsT4 = Date.now();
	const isoT4 = (msAgo) => new Date(nowMsT4 - msAgo).toISOString();
	const dir = path.join(tmpHome, ".pi", "plans", t4aPlanId);
	fs.mkdirSync(dir, { recursive: true });
	fs.writeFileSync(
		path.join(dir, "plan.json"),
		JSON.stringify(
			{
				id: t4aPlanId,
				version: 1,
				goal: "T4a mismatch",
				repo: scratchRepo,
				createdAt: isoT4(7200_000),
				updatedAt: isoT4(1000),
				status: "active",
				outlook: [],
				tasks: [
					{
						id: "t1",
						title: "mismatch task",
						mission: "m",
						attachedReports: [],
						status: "running",
						failureReason: null,
						heartbeatAt: isoT4(60_000),
						pid: livePid,
						pidStartTime: mutatedStart,
					},
				],
			},
			null,
			2,
		) + "\n",
	);

	// run the scan; track orphan-killed callback
	const killedT4 = [];
	const changedT4 = recoverStalePlans(nowMsT4, 30_000, (info) => killedT4.push(info));

	// assertions:
	// 1) the live process is STILL ALIVE (not killed — starttime mismatch defeats the kill)
	check("t4a-proc-still-alive", isPidAlive(livePid), `pid ${livePid} should still be alive after scan`);
	// 2) the orphan-killed callback was NOT fired
	check("t4a-no-kill-callback", killedT4.length === 0, `killed=${JSON.stringify(killedT4)}`);
	// 3) the task IS marked interrupted (plan-store.ts:343 stamps it unconditionally)
	const t4aPlan = JSON.parse(fs.readFileSync(path.join(dir, "plan.json"), "utf8"));
	check("t4a-task-interrupted", t4aPlan.tasks[0].status === "interrupted", `status=${t4aPlan.tasks[0].status}`);
	check("t4a-task-ended-stamped", !!t4aPlan.tasks[0].endedAt, `endedAt=${t4aPlan.tasks[0].endedAt}`);
	// 4) the plan appeared in the changed list
	check(
		"t4a-in-changed-list",
		changedT4.some((p) => p.id === t4aPlanId),
		`changed=${changedT4.map((p) => p.id).join(",")}`,
	);

	// cleanup: kill the live child + remove the fake plan
	try {
		liveProc.kill("SIGKILL");
	} catch {
		/* already gone */
	}
	fs.rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- T4b: scheduleKillLadder ordering (fast, no LLM)
//
// Spawn a child that traps SIGTERM (writes a marker file then exits).
// Call scheduleKillLadder with short delays (200ms / 500ms). Assert: the marker
// file exists (SIGTERM actually delivered at the first delay) and the child is
// DEAD within ~1s total (the ladder completed). This asserts the real
// ordering/scheduling logic in <1s. Note: abort()'s rpc-graceful-first step
// remains drill-only (covered by the conductor-only crash drill, which needs a live model server).
{
	const { spawn: cpSpawn } = await import("node:child_process");
	const workerModT4b = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "worker.ts"));
	const { scheduleKillLadder, ABORT_KILL_DELAYS } = workerModT4b;

	// verify the exported defaults are correct
	check("t4b-default-delays", ABORT_KILL_DELAYS.termMs === 10_000 && ABORT_KILL_DELAYS.killMs === 15_000, JSON.stringify(ABORT_KILL_DELAYS));

	const markerPath = path.join(tmpHome, "t4b-TERM-marker");
	try {
		fs.unlinkSync(markerPath);
	} catch {
		/* not there yet */
	}

	// Node child: on SIGTERM, write the marker file and stay alive (so SIGKILL is needed)
	const child = cpSpawn(process.execPath, ["-e", `const fs=require("fs");process.on("SIGTERM",()=>{fs.writeFileSync("${markerPath}","" )});setInterval(()=>{},1000);`]);
	await new Promise((res) => setTimeout(res, 200)); // let the child start
	check("t4b-child-alive-before", child.exitCode === null, `exitCode=${child.exitCode}`);

	// call the ladder with short delays
	const timer = scheduleKillLadder(child.kill.bind(child), { termMs: 200, killMs: 500 });
	check("t4b-timer-returned", timer !== undefined && typeof timer.unref === "function", `timer=${typeof timer}`);

	// wait for SIGKILL to fire + process to die (500ms + margin)
	await new Promise((res) => setTimeout(res, 900));

	// assertions:
	// 1) the marker file exists — SIGTERM was actually delivered at the first delay
	check("t4b-term-marker-exists", fs.existsSync(markerPath), `marker=${markerPath} exists=${fs.existsSync(markerPath)}`);
	// 2) the child is DEAD — SIGKILL at the second delay killed it
	check("t4b-child-dead", child.exitCode !== null || child.signalCode !== null, `exitCode=${child.exitCode} signalCode=${child.signalCode}`);

	// cleanup
	try {
		fs.unlinkSync(markerPath);
	} catch {
		/* ok */
	}
	try {
		child.kill("SIGKILL");
	} catch {
		/* already dead */
	}
}

// ---------------------------------------------------------------- T4c: killProcessLadder SIGKILL escalation (no LLM)
section("T4c killProcessLadder");
//
// Spawn a child that IGNORES SIGTERM (bash traps TERM, then sleeps). Call
// killProcessLadder and measure elapsed time. The child must die by SIGKILL
// at the ~5s deadline: elapsed >= 4500 proves the SIGTERM step was ineffective
// (the orphan ignored it — the escalation, not the first step, is under test),
// elapsed <= 6500 proves SIGKILL fired at the deadline. This is the only
// branch of killProcessLadder beyond the initial SIGTERM that was previously
// untested.
{
	const { spawn: cpSpawn } = await import("node:child_process");
	const workerModT4c = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "worker.ts"));
	const { killProcessLadder, isPidAlive } = workerModT4c;

	// Spawn an orphan that ignores SIGTERM
	const orphan = cpSpawn("bash", ["-c", 'trap "" TERM; sleep 300']);
	await new Promise((res) => setTimeout(res, 300)); // let bash + sleep start
	const orphanPid = orphan.pid;
	check("t4c-orphan-alive-before", orphanPid !== undefined && isPidAlive(orphanPid), `pid=${orphanPid} alive=${isPidAlive(orphanPid)}`);

	// killProcessLadder is synchronous — it blocks up to 5s polling liveness
	const start = Date.now();
	const attempted = killProcessLadder(orphanPid);
	const elapsed = Date.now() - start;

	// let the event loop process the orphan's exit event so the OS reaps it
	await new Promise((res) => setTimeout(res, 200));

	// assertions:
	// (a) the ladder attempted a kill (SIGTERM was sent, ESRCH not raised)
	check("t4c-attempted-true", attempted === true, `attempted=${attempted}`);
	// (b) elapsed >= 4500 proves SIGTERM was INEFFECTIVE (orphan ignored it);
	//     elapsed <= 6500 proves SIGKILL fired at the 5s deadline
	check("t4c-escalation-elapsed", elapsed >= 4500 && elapsed <= 6500, `elapsed=${elapsed}ms`);
	// (c) the orphan is DEAD after the ladder (SIGKILL reaped it)
	check("t4c-orphan-dead-after", !isPidAlive(orphanPid), `pid=${orphanPid} alive=${isPidAlive(orphanPid)}`);

	// cleanup: ensure no leaked sleep 300 (killProcessLadder already sent SIGKILL,
	// this is a belt-and-suspenders fallback for a red test)
	try {
		orphan.kill("SIGKILL");
	} catch {
		/* already dead */
	}
}

// ---------------------------------------------------------------- KV-stable always-active tools (full lifecycle)
section("KV-stable always-active");
//
// In its own session (fresh session file): start_plan → dispatch (stubbed
// worker) → complete_plan. The extension must NEVER call setActiveTools
// (tool schemas ride the request prefix; any change invalidates the KV cache),
// and all eight tools must stay active throughout. The runtime "no plan" guard
// must still fire once the plan is gone.
{
	const workerMod = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/worker.ts"));
	const realRunWorker = workerMod.runWorker;
	workerMod.runWorker = async () => ({
		exitCode: 0,
		finalText: "### Digest\n- kv ok\n## Summary\nx\n## Files Changed\nNone\n## Verification\nNone\n## Open Issues / Needs Decision\nNone",
		turns: 1,
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		peakContextTokens: 100,
		failureReason: null,
		stderrTail: "",
	});

	const kvCtx = {
		...fakeCtx,
		sessionManager: {
			getSessionFile: () => path.join(tmpHome, "sessions", "kv-session.jsonl"),
			buildContextEntries: () => [],
		},
	};
	for (const h of eventHandlers.session_start ?? []) await h({}, kvCtx);
	const allFive = () => ["start_plan", "dispatch_task", "set_outlook", "complete_plan", "plan_status"].every((n) => activeTools.includes(n));
	check("kv-active-after-load", allFive() && setActiveCalls.length === 0, activeTools.join(","));

	const kvStart = await tools.start_plan.execute("tkv-a", { goal: "always-active lifecycle", outlook: ["t"] }, new AbortController().signal, () => {}, kvCtx);
	check("kv-active-after-start", allFive() && setActiveCalls.length === 0, `plan ${kvStart.details.planId} · setActiveTools calls: ${setActiveCalls.length}`);

	await tools.dispatch_task.execute("tkv-b", { mission: "kv trivial task", title: "kv trivial" }, new AbortController().signal, () => {}, kvCtx);
	check("kv-active-after-dispatch", allFive() && setActiveCalls.length === 0, `setActiveTools calls: ${setActiveCalls.length}`);

	await tools.complete_plan.execute("tkv-c", { summary: "kv done" }, new AbortController().signal, () => {}, kvCtx);
	check("kv-active-after-complete", allFive() && setActiveCalls.length === 0, `setActiveTools calls: ${setActiveCalls.length}`);

	// with no active plan the plan-driving tools refuse at RUNTIME (guard is
	// the execute-time check, not tool hiding) — exact message must be unchanged
	let noPlanErr = null;
	try {
		await tools.set_outlook.execute("tkv-d", { titles: ["x"] }, new AbortController().signal, () => {}, kvCtx);
	} catch (e) {
		noPlanErr = e.message;
	}
	check("kv-no-plan-guard-set-outlook", noPlanErr === "No active plan in this session — call start_plan first.", noPlanErr ?? "no throw");
	let noPlanErr2 = null;
	try {
		await tools.dispatch_task.execute("tkv-e", { mission: "m" }, new AbortController().signal, () => {}, kvCtx);
	} catch (e) {
		noPlanErr2 = e.message;
	}
	check("kv-no-plan-guard-dispatch", noPlanErr2 === "No active plan in this session — call start_plan first.", noPlanErr2 ?? "no throw");

	workerMod.runWorker = realRunWorker;
}

// ---------------------------------------------------------------- outlook enrichment (string | OutlookItem)
//
// (a) compact rendering of mixed string/object outlooks; (b) an OLD plan.json
// with string-only outlooks loads + renders byte-identical to the legacy string-only output;
// (c) start_plan/set_outlook with object items store losslessly (mission?
// round-trips through plan.json); (d) staleOutlookMarkers matches an object
// item by its `title`; (e) planSummaryText + plan_status carry the compact form.
{
	const mixed = ["Plain string item", { title: "Structured task", profile: "coder", detail: "What this does and why." }, { title: "No profile here" }];
	// (a) compact render: strings unchanged (no brackets); objects [profile] title / title
	check("t4-render-item-string", ui.renderOutlookItem("Plain string item") === "Plain string item");
	check("t4-render-item-profile", ui.renderOutlookItem({ title: "Structured task", profile: "coder" }) === "[coder] Structured task");
	check("t4-render-item-noprofile", ui.renderOutlookItem({ title: "No profile here" }) === "No profile here");
	check(
		"t4-render-mixed-join",
		mixed.map((i) => ui.renderOutlookItem(i)).join(" · ") === "Plain string item · [coder] Structured task · No profile here",
		mixed.map((i) => ui.renderOutlookItem(i)).join(" | "),
	);

	// (b) OLD plan.json (string-only outlook) — loadPlan never rewrites the file
	// and the compact join is byte-identical to a plain `outlook.join(" · ")`
	{
		const dir = path.join(tmpHome, ".pi", "plans", "old-string-outlook");
		fs.mkdirSync(dir, { recursive: true });
		const raw =
			JSON.stringify(
				{
					id: "old-string-outlook",
					version: 1,
					goal: "legacy plan",
					repo: scratchRepo,
					createdAt: "2026-08-19T00:00:00.000Z",
					updatedAt: "2026-08-19T01:00:00.000Z",
					status: "complete",
					outlook: ["Alpha work", "Beta work"],
					tasks: [],
				},
				null,
				2,
			) + "\n";
		fs.writeFileSync(path.join(dir, "plan.json"), raw);
		const planStoreT4 = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "plan-store.ts"));
		const oldPlan = planStoreT4.loadPlan("old-string-outlook");
		check("t4-old-plan-loads-strings", !!oldPlan && JSON.stringify(oldPlan.outlook) === JSON.stringify(["Alpha work", "Beta work"]), JSON.stringify(oldPlan?.outlook));
		const oldSum = oldPlan ? ui.planSummaryText(oldPlan) : "";
		check(
			"t4-old-plan-summary-identical",
			oldSum.includes("outlook (2): Alpha work · Beta work") && !oldSum.includes("["),
			oldSum.split("\n").find((l) => l.startsWith("outlook")) ?? "no outlook line",
		);
		check("t4-old-plan-file-untouched", fs.readFileSync(path.join(dir, "plan.json"), "utf8") === raw);
		fs.rmSync(dir, { recursive: true, force: true });
	}

	// (c) start_plan with a MIXED outlook stores losslessly + compact result text;
	// then set_outlook with object items (mission?) round-trips through plan.json
	const t4Ctx = {
		...fakeCtx,
		sessionManager: {
			getSessionFile: () => path.join(tmpHome, "sessions", "t4-session.jsonl"),
			buildContextEntries: () => [],
		},
	};
	for (const h of eventHandlers.session_start ?? []) await h({}, t4Ctx);
	const t4Start = await tools.start_plan.execute("t4s", { goal: "Outlook enrichment", outlook: mixed }, new AbortController().signal, () => {}, t4Ctx);
	const t4PlanId = t4Start.details.planId;
	// what lands on disk is the normalized OBJECT form — a bare title becomes
	// { title }, which is what lets the review doc show intent at all. Nothing is lost:
	// every field of `mixed` is present.
	check(
		"t4-start-plan-mixed-lossless",
		JSON.stringify(readPlan(t4PlanId).outlook) ===
			JSON.stringify([{ title: "Plain string item" }, { title: "Structured task", profile: "coder", detail: "What this does and why." }, { title: "No profile here" }]),
		JSON.stringify(readPlan(t4PlanId).outlook),
	);
	check(
		"t4-start-plan-text-compact",
		t4Start.content[0].text.includes("  1. Plain string item (title only)\n  2. [coder] Structured task (detail)\n  3. No profile here (title only)"),
		t4Start.content[0].text
			.split("\n")
			.filter((l) => /^\s+\d+\. /.test(l))
			.join(" | ") ?? "no echo lines",
	);
	const t4NewOutlook = [{ title: "Draft mission task", profile: "deep", detail: "Why this matters.", mission: "Full pre-drafted mission text." }, "Back to a string"];
	const t4Set = await tools.set_outlook.execute("t4o", { titles: t4NewOutlook }, new AbortController().signal, () => {}, t4Ctx);
	check(
		"t4-set-outlook-lossless",
		JSON.stringify(readPlan(t4PlanId).outlook) ===
			JSON.stringify([{ title: "Draft mission task", profile: "deep", detail: "Why this matters.", mission: "Full pre-drafted mission text." }, { title: "Back to a string" }]),
		JSON.stringify(readPlan(t4PlanId).outlook),
	);
	check("t4-mission-round-trip", readPlan(t4PlanId).outlook[0].mission === "Full pre-drafted mission text.");
	check(
		"t4-set-outlook-text-compact",
		t4Set.content[0].text.includes("  1. [deep] Draft mission task (detail, mission)\n  2. Back to a string"),
		t4Set.content[0].text
			.split("\n")
			.filter((l) => /^\s+\d+\. /.test(l))
			.join(" | ") ?? "no echo lines",
	);

	// (d) staleOutlookMarkers matches an OBJECT item by its title (same heuristic as strings)
	{
		const markerPlan = {
			id: "20260823-000000-marker-test",
			goal: "g",
			repo: scratchRepo,
			status: "active",
			outlook: [{ title: "Polish ch03" }, "Other thing"],
			tasks: [{ id: "t1", title: "Polish ch03 (reading)", status: "done" }],
		};
		const m = ui.staleOutlookMarkers(markerPlan);
		check("t4-stale-markers-object-by-title", m.get(0) === "t1" && !m.has(1), JSON.stringify([...m.entries()]));
	}

	// (e) planSummaryText + plan_status carry the compact rendering
	{
		const sum = ui.planSummaryText(readPlan(t4PlanId));
		check(
			"t4-summary-text-compact",
			sum.includes("outlook (2): [deep] Draft mission task · Back to a string"),
			sum.split("\n").find((l) => l.startsWith("outlook")) ?? "no outlook line",
		);
		const ps = await tools.plan_status.execute("t4p", {}, new AbortController().signal, () => {}, t4Ctx);
		check(
			"t4-plan-status-compact",
			ps.content[0].text.includes("outlook (2): [deep] Draft mission task · Back to a string"),
			ps.content[0].text.split("\n").find((l) => l.startsWith("outlook")) ?? "no outlook line",
		);
	}

	// release the session's plan so no t4 plan leaks into later assertions
	await tools.complete_plan.execute("t4c", { summary: "t4 done" }, new AbortController().signal, () => {}, t4Ctx);
	fs.rmSync(path.join(tmpHome, ".pi", "plans", t4PlanId), { recursive: true, force: true });
}

// ---------------------------------------------------------------- /plan overlay — `p` (plan Epic) / `g` (goal) pagers + tasks-pane profile retention
{
	const t5Now = Date.now();
	const iso5 = (msAgo) => new Date(t5Now - msAgo).toISOString();
	const longGoal =
		"Ship a delegation conductor that keeps the KV cache stable across the whole plan lifecycle and gives the user a first-class, readable picture of the entire plan: every planned task with its intended profile, what it will do, and the pre-drafted mission, plus an executed task log with digests.";
	const t5Plan = {
		id: "20260823-204621-overlay-t5",
		goal: longGoal,
		repo: scratchRepo,
		createdAt: iso5(3600_000),
		updatedAt: iso5(60_000),
		status: "active",
		outlook: [
			{
				title: "Draft mission task",
				profile: "deep",
				detail: "Write the mission body with the four mandated headings and verify the report lands on disk.",
				mission: "Step one: read NOTES.md. Step two: implement the change. Step three: run the tests and report back with the mandatory headings.",
			},
			"Back to a string",
		],
		tasks: [
			{
				id: "t1",
				title: "Draft mission task",
				mission: "m",
				status: "done",
				profile: "deep",
				peakContextTokens: 41234,
				digest: "### Digest\n- implemented the mission body\n- verified report",
				startedAt: iso5(600_000),
				endedAt: iso5(480_000),
			},
			{ id: "t2", title: "Running task", mission: "m", status: "running", profile: "coder", startedAt: iso5(30_000) },
		],
	};
	let t5Closed = false;
	const t5Tui = { requestRender: () => {}, terminal: { columns: 100, rows: 40 } };
	const comp = new ui.PlanOverlayComponent({
		tui: t5Tui,
		theme: fakeTheme,
		done: () => {
			t5Closed = true;
		},
		getSnapshot: () => ({ plan: t5Plan, recoverable: [], running: { taskId: "t2", startedAt: iso5(30_000), peakContextTokens: 5000, turns: 1, profile: "coder" }, liveLines: [] }),
	});

	// (a) `p` opens the plan Epic pager: full goal + outlook detail/mission + task log w/ profile
	comp.handleInput("p");
	let out = comp.render(100).join("\n");
	check("overlay-plan-pager-opens", out.startsWith("PLAN — 20260823-204621-overlay-t5 (active)"), out.split("\n")[0]);
	check(
		"overlay-plan-goal-full",
		out.includes("Ship a delegation conductor") && out.includes("executed task log") && out.includes("digests."),
		out.split("\n").slice(2, 7).join(" ").slice(0, 120),
	);
	check("overlay-plan-outlook-compact", out.includes("1. [deep] Draft mission task") && out.includes("2. Back to a string"));
	check("overlay-plan-outlook-detail", out.includes("detail: Write the mission body"));
	check("overlay-plan-outlook-mission", out.includes("Step one: read NOTES.md") && out.includes("mandatory headings."));
	check(
		"overlay-plan-task-log",
		out.includes("✓ t1 Draft mission task") && out.includes("profile deep") && out.includes("ctx 41k") && out.includes("digest: implemented the mission body"),
		out
			.split("\n")
			.filter((l) => l.includes("t1 "))
			.join(" | ")
			.slice(0, 140),
	);
	check("overlay-plan-task-running", out.includes("⏳ t2 Running task") && out.includes("profile coder"), out.split("\n").find((l) => l.includes("t2 Running")) ?? "no line");
	check(
		"overlay-plan-no-clip",
		comp.render(100).every((l) => [...l].length <= 100),
		`widest=${Math.max(...comp.render(100).map((l) => [...l].length))}`,
	);
	comp.handleInput("\x1b");
	check("overlay-plan-esc-to-main", comp.render(100).join("\n").includes("TASKS"));

	// (b) `g` opens the full-goal pager — multi-line goal at width 100 wraps, never truncates
	comp.handleInput("g");
	out = comp.render(100).join("\n");
	check("overlay-goal-opens", out.startsWith("goal: 20260823-204621-overlay-t5"), out.split("\n")[0]);
	const t5Body = comp.render(100).slice(1, -1);
	check("overlay-goal-multiline", t5Body.length > 2, `${t5Body.length} body line(s)`);
	check("overlay-goal-full-text", t5Body.join(" ").replace(/\s+/g, " ").trim() === longGoal.replace(/\s+/g, " ").trim(), t5Body.join(" ").slice(0, 100));
	comp.handleInput("\x1b");
	check("overlay-goal-esc-to-main", comp.render(100).join("\n").includes("TASKS"));

	// (d) second Esc closes the overlay
	comp.handleInput("\x1b");
	check("overlay-esc-closes", t5Closed === true);
	comp.dispose();

	// (c) tasks-pane profile retention at a narrow width: hints drop first, then duration;
	// the profile tag (most important meta) is retained — for both done AND running (⏳) rows
	{
		const narrowPlan = {
			id: "20260823-204621-narrow",
			goal: "Narrow width test",
			repo: scratchRepo,
			status: "active",
			outlook: [],
			tasks: [
				{
					id: "t1",
					title: "A fairly long task title for width tests",
					status: "done",
					profile: "coder",
					peakContextTokens: 41234,
					reportPath: "/tmp/r.md",
					startedAt: iso5(150_000),
					endedAt: iso5(30_000),
				},
				{ id: "t2", title: "Running one", status: "running", profile: "fast", startedAt: iso5(10_000) },
			],
		};
		const comp3 = new ui.PlanOverlayComponent({
			tui: { requestRender: () => {}, terminal: { columns: 28, rows: 40 } },
			theme: fakeTheme,
			done: () => {},
			getSnapshot: () => ({ plan: narrowPlan, recoverable: [], running: { taskId: "t2", startedAt: iso5(10_000), peakContextTokens: 0 }, liveLines: [] }),
		});
		const narrow = comp3.render(28).join("\n");
		const t1line = narrow.split("\n").find((l) => l.includes("t1")) ?? "";
		const t2line = narrow.split("\n").find((l) => l.includes("t2")) ?? "";
		check("overlay-narrow-profile-retained", t1line.includes("coder") && t2line.includes("fast"), JSON.stringify({ t1line, t2line }));
		check("overlay-narrow-hints-dropped-first", !t1line.includes("r:report") && !t2line.includes("l:live"), t1line + " | " + t2line);
		check("overlay-narrow-duration-dropped", !t1line.includes("2m0s"), t1line);
		check("overlay-narrow-ctx-retained", t1line.includes("ctx 41k"), t1line);
		comp3.dispose();
	}
}

// ---------------------------------------------------------------- start_plan / set_outlook result echo (self-correction affordance)
//
// The tool results echo back the
// STORED outlook shape — one line per item, compact form + a field-presence
// suffix for object items — so the conductor can check what actually landed.
// Mixed string/object outlook; suffixes must be exact; and the FULL
// detail/mission text must NOT be echoed (context bloat).
{
	const t8Ctx = {
		...fakeCtx,
		sessionManager: {
			getSessionFile: () => path.join(tmpHome, "sessions", "t8-session.jsonl"),
			buildContextEntries: () => [],
		},
	};
	for (const h of eventHandlers.session_start ?? []) await h({}, t8Ctx);
	const t8Outlook = [
		"Bare string item",
		{ title: "Detail only", profile: "main", detail: "What it does — long detail text that must not be echoed." },
		{ title: "Full epic item", profile: "deep", detail: "Why it matters.", mission: "Step one… long pre-drafted mission that must not be echoed." },
		{ title: "Title only" },
		{ title: "Mission only", profile: "fast", mission: "Another pre-drafted mission." },
	];
	const t8Start = await tools.start_plan.execute("t8s", { goal: "Outlook echo", outlook: t8Outlook }, new AbortController().signal, () => {}, t8Ctx);
	const t8StartText = t8Start.content[0].text;
	check(
		"t8-start-plan-echo-lines",
		t8StartText.includes(
			"outlook (5):\n" +
				"  1. Bare string item (title only)\n" +
				"  2. [main] Detail only (detail)\n" +
				"  3. [deep] Full epic item (detail, mission)\n" +
				"  4. Title only (title only)\n" +
				"  5. [fast] Mission only (mission)",
		),
		t8StartText
			.split("\n")
			.filter((l) => /^\s*\d+\. |^outlook/.test(l))
			.join(" | "),
	);
	check(
		"t8-start-plan-echo-no-bloat",
		!t8StartText.includes("long detail text that must not be echoed") &&
			!t8StartText.includes("long pre-drafted mission that must not be echoed") &&
			!t8StartText.includes("Step one…"),
		"detail/mission bodies leaked into the result",
	);

	const t8Set = await tools.set_outlook.execute("t8o", { titles: t8Outlook }, new AbortController().signal, () => {}, t8Ctx);
	const t8SetText = t8Set.content[0].text;
	check(
		"t8-set-outlook-echo-lines",
		t8SetText.includes(
			"Outlook replaced with 5 item(s):\n" +
				"  1. Bare string item (title only)\n" +
				"  2. [main] Detail only (detail)\n" +
				"  3. [deep] Full epic item (detail, mission)\n" +
				"  4. Title only (title only)\n" +
				"  5. [fast] Mission only (mission)",
		),
		t8SetText
			.split("\n")
			.filter((l) => /^\s*\d+\./.test(l))
			.join(" | "),
	);
	check(
		"t8-set-outlook-echo-no-bloat",
		!t8SetText.includes("long detail text that must not be echoed") && !t8SetText.includes("Step one…"),
		"detail/mission bodies leaked into the result",
	);
	check(
		"t8-set-outlook-stored-lossless",
		JSON.stringify(readPlan(t8Start.details.planId).outlook) === JSON.stringify(t8Outlook.map((o) => (typeof o === "string" ? { title: o } : o))),
	);

	// empty outlook → the pre-existing one-line "(none)" fallback stays
	const t8Empty = await tools.set_outlook.execute("t8e", { titles: [] }, new AbortController().signal, () => {}, t8Ctx);
	check("t8-set-outlook-empty-none", t8Empty.content[0].text.includes("Outlook replaced with 0 item(s):\n(none)"), t8Empty.content[0].text.split("\n")[0]);

	// release the session's plan so no t8 plan leaks into later assertions
	await tools.complete_plan.execute("t8c", { summary: "t8 done" }, new AbortController().signal, () => {}, t8Ctx);
	fs.rmSync(path.join(tmpHome, ".pi", "plans", t8Start.details.planId), { recursive: true, force: true });
}

// ---------------------------------------------------------------- conductor visibility — profile-table budgets + protocol retry doctrine
{
	const cfgMod = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/config.ts"));
	const { renderProfileTable } = cfgMod;
	const { conductorProtocolText } = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/conductor.ts"));

	const t2Plan = { id: "20260826-000000-t2-test", goal: "conductor visibility", repo: scratchRepo, status: "active" };

	const table = renderProfileTable({
		contextBudgetTokens: 100000,
		defaultProfile: "main",
		profiles: {
			deep: { model: "unsloth/deep", thinking: "xhigh", description: "deep work", contextBudgetTokens: 196608 },
			main: { model: "unsloth/main", thinking: "medium" },
		},
	});
	// a profile's OWN budget (k-notation) wins over the global one
	check("t2-table-own-budget", table.includes("deep (unsloth/deep, thinking xhigh, · 197k budget)") && table.includes("deep work"), table.split("\n")[1] ?? "no deep line");
	// a profile WITHOUT a budget inherits the GLOBAL budget (k-notation)
	check("t2-table-inherited-global", table.includes("main (unsloth/main, thinking medium, · 100k budget)"), table.split("\n")[2] ?? "no main line");
	// the new budget-semantics line is present (existing default line kept)
	check(
		"t2-table-semantics-line",
		table.includes(
			"Workers get a wrap-up nudge at 75% of the budget and a graceful stop above it; raise it per task with dispatch_task's contextBudgetTokens when a job is large.",
		) && table.includes("Choose the profile per task by nature of the work; default: main."),
		table.split("\n").slice(-2).join(" | "),
	);
	// no contextBudgetTokens on the cfg → never renders "undefined"/NaN (falls
	// back to the 131k default); no defaultProfile → NO "default:" line
	const noGlobal = renderProfileTable({ profiles: { solo: { model: "unsloth/solo", thinking: null } } });
	check("t2-table-no-global-fallback", !/undefined|NaN/.test(noGlobal) && noGlobal.includes("· 131k budget"), noGlobal.split("\n")[1] ?? "");
	check("t2-table-no-default-line-when-unset", !noGlobal.includes("default:"), noGlobal.split("\n").join(" | "));

	// protocol: budget bullet + retry doctrine in the failure item
	const proto = conductorProtocolText(t2Plan, table);
	check(
		"t2-protocol-budget-bullet",
		proto.includes("defaults to a 131k-token budget") &&
			proto.includes("one wrap-up nudge at 75%") &&
			proto.includes("dispatch_task's contextBudgetTokens (param > profile > global)"),
		proto.split("\n").find((l) => l.startsWith("- Budget:")) ?? "no budget bullet",
	);
	// the bullet renders the CONFIGURED global budget when one is passed
	const protoCfg = conductorProtocolText(t2Plan, table, 90000);
	check(
		"t2-protocol-budget-bullet-configured",
		protoCfg.includes("defaults to a 90k-token budget") && !protoCfg.includes("131k"),
		protoCfg.split("\n").find((l) => l.startsWith("- Budget:")) ?? "no budget bullet",
	);
	check(
		"t2-protocol-retry-doctrine",
		proto.includes("context_budget_exceeded") &&
			proto.includes("LARGER contextBudgetTokens (+50–100k)") &&
			proto.includes("sharpened mission") &&
			proto.includes("never the same budget unchanged"),
		proto.split("\n").find((l) => l.startsWith("5.")) ?? "no item 5",
	);
}

// ---------------------------------------------------------------- plan-state integrity
section("plan-state integrity");
//
// (a) TWO-WRITER: a dispatch holds a plan snapshot while a concurrent
// set_outlook writes from a fresh read; the executor's heartbeat tick and
// final save must be disk-fresh re-read-merges so BOTH changes persist.
// (b) CORRUPT PLAN: a bogus recorded sessionPath outside the plan
// dir must be refused (victim file byte-identical, task stays
// failed/interrupted, no new task created); a torn/minimal plan.json is
// normalized by loadPlan and plan_status/complete_plan degrade without
// throwing; garbage/truncated plan.json → loadPlan null.
// (c) HEARTBEAT DISK ERROR: a read-only plan dir makes the tick's
// save fail — the run must survive with exactly one warning.
// (d) PERMS: plan dir 0700, plan.json / report / session 0600, umask
// independent (stat the real temp-HOME files).
//
// The 10s heartbeat interval is captured via a scoped setInterval patch
// (restored in finally) so ticks fire deterministically without waiting.
{
	const workerModI = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/worker.ts"));
	const planStoreI = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/plan-store.ts"));
	const { verifyTaskFilePath } = planStoreI;
	const realRunWorkerI = workerModI.runWorker;

	const sig = new AbortController().signal;
	const ctxI = (name) => ({
		...fakeCtx,
		sessionManager: {
			getSessionFile: () => path.join(tmpHome, "sessions", name),
			buildContextEntries: () => [],
		},
	});
	const waitUntil = async (fn, ms = 3000) => {
		const t0 = Date.now();
		for (;;) {
			if (fn()) return true;
			if (Date.now() - t0 > ms) return false;
			await new Promise((r) => setTimeout(r, 10));
		}
	};
	/** Patch setInterval/clearInterval to capture the executor's 10s heartbeat tick. */
	const captureTicks = () => {
		const ticks = [];
		const realSet = globalThis.setInterval;
		const realClear = globalThis.clearInterval;
		globalThis.setInterval = (cb, ms) => {
			ticks.push({ cb, ms });
			return { fake: true, ms };
		};
		globalThis.clearInterval = () => {};
		return {
			ticks,
			hb: () => ticks.find((t) => t.ms === 10_000) ?? null,
			restore: () => {
				globalThis.setInterval = realSet;
				globalThis.clearInterval = realClear;
			},
		};
	};
	const doneWorker =
		(writeSession = false) =>
		async (opts) => {
			if (writeSession) {
				// simulate the worker (a separate pi process) creating its session file
				fs.writeFileSync(opts.sessionPath, JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "hi" }] } }) + "\n", {
					encoding: "utf8",
				});
			}
			return {
				exitCode: 0,
				finalText: "### Digest\n- integrity ok\n## Summary\nx\n## Files Changed\nNone\n## Verification\nNone\n## Open Issues / Needs Decision\nNone",
				turns: 1,
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
				peakContextTokens: 100,
				failureReason: null,
				stderrTail: "",
			};
		};

	// (a) TWO-WRITER: concurrent set_outlook + executor heartbeat/final save
	{
		const cap = captureTicks();
		let resolveWorker;
		let gateDone = false;
		const gate = new Promise((r) => {
			resolveWorker = r;
		});
		const release = () => {
			if (!gateDone) {
				gateDone = true;
				resolveWorker();
			}
		};
		workerModI.runWorker = async () => {
			await gate;
			return {
				exitCode: 0,
				finalText: "### Digest\n- two writer\n## Summary\nx\n## Files Changed\nNone\n## Verification\nNone\n## Open Issues / Needs Decision\nNone",
				turns: 1,
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
				peakContextTokens: 100,
				failureReason: null,
				stderrTail: "",
			};
		};
		try {
			const ctxA = ctxI("int-a.jsonl");
			for (const h of eventHandlers.session_start ?? []) await h({}, ctxA);
			const startA = await tools.start_plan.execute("iw1", { goal: "two writer", outlook: ["orig1", "orig2"] }, sig, () => {}, ctxA);
			const planIdA = startA.details.planId;

			let dispatchP;
			try {
				dispatchP = tools.dispatch_task.execute("iw2", { mission: "two writer mission", title: "Two writer" }, sig, () => {}, ctxA);
			} catch (e) {
				dispatchP = Promise.reject(e);
			}
			// by the time dispatch is parked in the (gated) worker, the task is
			// stamped running on disk
			const stamped = await waitUntil(() => {
				const p = readPlan(planIdA);
				return p.tasks.length === 1 && p.tasks[0].status === "running";
			});
			check("iw-task-running-on-disk", stamped, "task never reached running on disk");

			// concurrent writer (sibling tool call): set_outlook from a FRESH read
			const outlookRes = await tools.set_outlook.execute("iw3", { titles: ["survivor"] }, sig, () => {}, ctxA);
			check("iw-outlook-fresh-write-landed", JSON.stringify(readPlan(planIdA).outlook) === JSON.stringify([{ title: "survivor" }]), JSON.stringify(readPlan(planIdA).outlook));
			// the nudge counts the actually-running task (sibling-call scenario) —
			// the gated dispatch stamped its task running on disk before this call
			check(
				"nudge-counts-running-task",
				outlookRes.content[0].text.includes("1 running") && !outlookRes.content[0].text.includes("0 running"),
				outlookRes.content[0].text.split("\n").pop(),
			);

			// the executor's 10s heartbeat tick fires while its snapshot is stale
			const tick = cap.hb();
			check("iw-heartbeat-tick-captured", !!tick, `captured: ${cap.ticks.map((t) => t.ms).join(",")}`);
			if (tick) tick.cb();

			// the task ends → the executor's final save
			release();
			const dispatchRes = await dispatchP;

			const finalPlan = readPlan(planIdA);
			const t1 = finalPlan.tasks[0];
			check("iw-outlook-survives-heartbeat-and-final", JSON.stringify(finalPlan.outlook) === JSON.stringify([{ title: "survivor" }]), JSON.stringify(finalPlan.outlook));
			check("iw-task-update-persists-too", t1.status === "done" && Number.isFinite(Date.parse(t1.heartbeatAt ?? "")), JSON.stringify({ status: t1.status, hb: t1.heartbeatAt }));
			// the dispatch result is read from DISK truth: the nudge reflects the
			// concurrent set_outlook (1 item), not the executor's stale snapshot (2)
			check("iw-result-sees-fresh-outlook", dispatchRes.content[0].text.includes("1 outlook item(s)"), dispatchRes.content[0].text.split("\n").pop());
			await tools.complete_plan.execute("iw4", { summary: "iw done" }, sig, () => {}, ctxA);
			fs.rmSync(path.join(tmpHome, ".pi", "plans", planIdA), { recursive: true, force: true });
		} finally {
			release();
			cap.restore();
		}
	}

	// (b1) CORRUPT PLAN: bogus recorded sessionPath outside the plan dir —
	// resume must refuse, the victim file must stay byte-identical, and the
	// task record must stay failed (no new task created)
	{
		const ctxB = ctxI("int-b.jsonl");
		for (const h of eventHandlers.session_start ?? []) await h({}, ctxB);
		const startB = await tools.start_plan.execute("ib1", { goal: "corrupt resume" }, sig, () => {}, ctxB);
		const planIdB = startB.details.planId;
		const victim = path.join(tmpHome, "int-b-victim.txt");
		const victimContent = "do not touch me\nline two\n";
		fs.writeFileSync(victim, victimContent, { encoding: "utf8" });
		const pjB = path.join(tmpHome, ".pi", "plans", planIdB, "plan.json");
		const planObjB = JSON.parse(fs.readFileSync(pjB, "utf8"));
		planObjB.tasks.push({
			id: "t1",
			title: "corrupted",
			mission: "m",
			attachedReports: [],
			status: "failed",
			failureReason: "error",
			sessionPath: victim,
			reportPath: path.join(tmpHome, ".pi", "plans", planIdB, "tasks", "t1", "report.md"),
		});
		fs.writeFileSync(pjB, JSON.stringify(planObjB, null, 2) + "\n");

		let threw = null;
		try {
			await tools.dispatch_task.execute("ib2", { mission: "resume corrupted", title: "Resume t1", resumeTaskId: "t1" }, sig, () => {}, ctxB);
		} catch (e) {
			threw = e.message;
		}
		check("iw-resume-bogus-session-refused", /outside the plan dir/.test(threw ?? ""), threw ?? "no throw");
		check("iw-resume-victim-untouched", fs.readFileSync(victim, "utf8") === victimContent, "victim file changed!");
		check(
			"iw-resume-task-unchanged-failed",
			readPlan(planIdB).tasks.length === 1 && readPlan(planIdB).tasks[0].status === "failed" && readPlan(planIdB).tasks[0].failureReason === "error",
			JSON.stringify(readPlan(planIdB).tasks.map((t) => `${t.id}:${t.status}`)),
		);

		// verifyTaskFilePath unit: standard layout + resume shape (another task's
		// session in the same plan) pass; absent → re-derived; outside → null
		const std1 = path.join(tmpHome, ".pi", "plans", planIdB, "tasks", "t1", "session.jsonl");
		check("verify-standard-layout-passes", verifyTaskFilePath(planIdB, "t1", std1, "session") === std1, String(verifyTaskFilePath(planIdB, "t1", std1, "session")));
		check(
			"verify-absent-rederives-standard",
			verifyTaskFilePath(planIdB, "t2", undefined, "session") === path.join(tmpHome, ".pi", "plans", planIdB, "tasks", "t2", "session.jsonl"),
			"",
		);
		check("verify-resume-shape-passes", verifyTaskFilePath(planIdB, "t2", std1, "session") === std1, String(verifyTaskFilePath(planIdB, "t2", std1, "session")));
		check(
			"verify-outside-refused",
			verifyTaskFilePath(planIdB, "t1", victim, "session") === null && verifyTaskFilePath(planIdB, "t1", path.join(tmpHome, "..", "escape.txt"), "session") === null,
			"",
		);
		check("verify-report-outside-refused", verifyTaskFilePath(planIdB, "t1", victim, "report") === null, "");

		await tools.complete_plan.execute("ib3", { summary: "ib done" }, sig, () => {}, ctxB);
		fs.rmSync(path.join(tmpHome, ".pi", "plans", planIdB), { recursive: true, force: true });
		fs.rmSync(victim, { force: true });
	}

	// (b2) TORN/MINIMAL plan.json: loadPlan normalizes (no throw in
	// plan_status/complete_plan); garbage + truncated → loadPlan null
	{
		const ctxC = ctxI("int-c.jsonl");
		const tornOwner = path.join(tmpHome, "sessions", "int-c.jsonl");
		const dirTorn = path.join(tmpHome, ".pi", "plans", "torn-plan-1");
		fs.mkdirSync(dirTorn, { recursive: true });
		fs.writeFileSync(
			path.join(dirTorn, "plan.json"),
			JSON.stringify(
				{
					id: "torn-plan-1",
					version: 1,
					goal: "torn",
					repo: scratchRepo,
					createdAt: "2026-08-29T00:00:00.000Z",
					updatedAt: "2026-08-29T00:00:01.000Z",
					status: "active",
					ownerSession: tornOwner,
					tasks: [{ id: "t1" }, null, 42],
				},
				null,
				2,
			) + "\n",
		);
		const dirGarbage = path.join(tmpHome, ".pi", "plans", "garbage-plan");
		fs.mkdirSync(dirGarbage, { recursive: true });
		fs.writeFileSync(path.join(dirGarbage, "plan.json"), "{ not json");
		const dirTrunc = path.join(tmpHome, ".pi", "plans", "trunc-plan");
		fs.mkdirSync(dirTrunc, { recursive: true });
		const fullT = JSON.stringify(
			{
				id: "trunc-plan",
				version: 1,
				goal: "g",
				repo: scratchRepo,
				createdAt: "2026-08-29T00:00:00.000Z",
				updatedAt: "2026-08-29T00:00:00.000Z",
				status: "active",
				outlook: [],
				tasks: [{ id: "t1", status: "done" }],
			},
			null,
			2,
		);
		fs.writeFileSync(path.join(dirTrunc, "plan.json"), fullT.slice(0, Math.floor(fullT.length / 2)));

		const normalized = planStoreI.loadPlan("torn-plan-1");
		check(
			"torn-normalized-shape",
			!!normalized &&
				Array.isArray(normalized.outlook) &&
				normalized.outlook.length === 0 &&
				normalized.tasks.length === 1 &&
				normalized.tasks[0].status === "interrupted" &&
				normalized.tasks[0].title === "" &&
				normalized.tasks[0].peakContextTokens === undefined,
			JSON.stringify(normalized?.tasks ?? normalized),
		);
		check("torn-garbage-loadplan-null", planStoreI.loadPlan("garbage-plan") === null, "");
		check("torn-truncated-loadplan-null", planStoreI.loadPlan("trunc-plan") === null, "");

		for (const h of eventHandlers.session_start ?? []) await h({}, ctxC);
		let psThrew = null;
		let psText = "";
		try {
			const r = await tools.plan_status.execute("ic1", {}, sig, () => {}, ctxC);
			psText = r.content[0].text;
		} catch (e) {
			psThrew = e.message;
		}
		check("torn-plan-status-no-throw", psThrew === null && psText.includes("Active plan: torn-plan-1") && psText.includes("outlook (0): none"), psThrew ?? psText.slice(0, 100));

		let cpThrew = null;
		try {
			await tools.complete_plan.execute("ic2", { summary: "torn complete" }, sig, () => {}, ctxC);
		} catch (e) {
			cpThrew = e.message;
		}
		check(
			"torn-complete-plan-no-throw",
			cpThrew === null && readPlan("torn-plan-1").status === "complete" && fs.existsSync(path.join(dirTorn, "final-report.md")),
			cpThrew ?? readPlan("torn-plan-1").status,
		);
		for (const d of [dirTorn, dirGarbage, dirTrunc]) fs.rmSync(d, { recursive: true, force: true });
	}

	// (c) HEARTBEAT DISK ERROR: read-only plan dir → the tick's save throws;
	// the run must survive with exactly one warning, then complete cleanly
	{
		const capC = captureTicks();
		let resolveWorkerC;
		let gateDoneC = false;
		const gateC = new Promise((r) => {
			resolveWorkerC = r;
		});
		const releaseC = () => {
			if (!gateDoneC) {
				gateDoneC = true;
				resolveWorkerC();
			}
		};
		workerModI.runWorker = async () => {
			await gateC;
			return {
				exitCode: 0,
				finalText: "### Digest\n- survived\n## Summary\nx\n## Files Changed\nNone\n## Verification\nNone\n## Open Issues / Needs Decision\nNone",
				turns: 1,
				usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
				peakContextTokens: 100,
				failureReason: null,
				stderrTail: "",
			};
		};
		try {
			const ctxD = ctxI("int-d.jsonl");
			for (const h of eventHandlers.session_start ?? []) await h({}, ctxD);
			const startD = await tools.start_plan.execute("id1", { goal: "disk error" }, sig, () => {}, ctxD);
			const planIdD = startD.details.planId;
			let dispatchP;
			try {
				dispatchP = tools.dispatch_task.execute("id2", { mission: "disk error mission", title: "Disk error" }, sig, () => {}, ctxD);
			} catch (e) {
				dispatchP = Promise.reject(e);
			}
			const stampedD = await waitUntil(() => {
				const p = readPlan(planIdD);
				return p.tasks.length === 1 && p.tasks[0].status === "running";
			});
			check("hb-task-running-on-disk", stampedD, "task never reached running on disk");

			const planDirD = path.join(tmpHome, ".pi", "plans", planIdD);
			fs.chmodSync(planDirD, 0o555); // read-only: plan.json writes must fail with EACCES
			const warns = [];
			const realWarn = console.warn;
			console.warn = (...a) => {
				warns.push(a.map((x) => String(x)).join(" "));
				realWarn(...a);
			};
			let tickThrew = null;
			try {
				const tick = capC.hb();
				check("hb-heartbeat-tick-captured", !!tick, `captured: ${capC.ticks.map((t) => t.ms).join(",")}`);
				if (tick) {
					try {
						tick.cb();
						tick.cb();
					} catch (e) {
						tickThrew = e.message;
					} // two beats while read-only
				}
			} finally {
				fs.chmodSync(planDirD, 0o700);
				console.warn = realWarn;
			}
			check("hb-tick-did-not-throw", tickThrew === null, tickThrew ?? "");
			check("hb-disk-error-warned-once", warns.filter((w) => /plan save failed|heartbeat save failed/.test(w)).length === 1, JSON.stringify(warns));

			releaseC();
			await dispatchP;
			const tD = readPlan(planIdD).tasks[0];
			check("hb-run-completes-after-disk-error", tD.status === "done", tD.status);

			await tools.complete_plan.execute("id3", { summary: "hb done" }, sig, () => {}, ctxD);
			fs.rmSync(planDirD, { recursive: true, force: true });
		} finally {
			releaseC();
			capC.restore();
		}
	}

	// (d) PERMS: plan dir 0700; plan.json / report / session 0600 (umask-
	// independent — the stubbed worker creates session.jsonl under the ambient
	// umask, the executor tightens it)
	// sub-case block, the layout every (a)-(d) sub-case in this section uses: the
	// consts here already live in the nested try, so the finding is style-only
	// and the autofix would dedent ~24 lines of integration checks for nothing
	// biome-ignore lint/complexity/noUselessLoneBlockStatements: deliberate sub-case grouping block, house test layout
	{
		workerModI.runWorker = doneWorker(true);
		try {
			const ctxE = ctxI("int-e.jsonl");
			for (const h of eventHandlers.session_start ?? []) await h({}, ctxE);
			const startE = await tools.start_plan.execute("ip1", { goal: "perms" }, sig, () => {}, ctxE);
			const planIdE = startE.details.planId;
			await tools.dispatch_task.execute("ip2", { mission: "perms mission", title: "Perms" }, sig, () => {}, ctxE);
			await tools.complete_plan.execute("ip3", { summary: "ip done" }, sig, () => {}, ctxE);

			const mode = (p) => fs.statSync(p).mode & 0o777;
			const planDirE = path.join(tmpHome, ".pi", "plans", planIdE);
			const t1dir = path.join(planDirE, "tasks", "t1");
			check("perm-plan-dir-0700", mode(planDirE) === 0o700, `0${mode(planDirE).toString(8)}`);
			check("perm-plan-json-0600", mode(path.join(planDirE, "plan.json")) === 0o600, `0${mode(path.join(planDirE, "plan.json")).toString(8)}`);
			check("perm-task-dir-0700", mode(t1dir) === 0o700, `0${mode(t1dir).toString(8)}`);
			// the artifacts PARENT gets the same 0700 as its task subdirs (recursive mkdir
			// otherwise lands it at the ambient 0775 — verifier defect t12-L7)
			check("perm-artifacts-parent-0700", mode(path.join(planDirE, "artifacts")) === 0o700, `0${mode(path.join(planDirE, "artifacts")).toString(8)}`);
			check("perm-artifacts-task-dir-0700", mode(path.join(planDirE, "artifacts", "t1")) === 0o700, `0${mode(path.join(planDirE, "artifacts", "t1")).toString(8)}`);
			check("perm-report-0600", mode(path.join(t1dir, "report.md")) === 0o600, `0${mode(path.join(t1dir, "report.md")).toString(8)}`);
			check("perm-session-0600", mode(path.join(t1dir, "session.jsonl")) === 0o600, `0${mode(path.join(t1dir, "session.jsonl")).toString(8)}`);
			check("perm-final-report-0600", mode(path.join(planDirE, "final-report.md")) === 0o600, `0${mode(path.join(planDirE, "final-report.md")).toString(8)}`);
			fs.rmSync(planDirE, { recursive: true, force: true });
		} finally {
			/* runWorker restored below */
		}
	}

	workerModI.runWorker = realRunWorkerI;
}

// ---------------------------------------------------------------- empty mission / invalid thinking rejected at tool boundary
{
	// start a fresh plan for these tests (new session to avoid "already owns" error)
	const ctxC17 = { ...fakeCtx, sessionManager: { getSessionFile: () => path.join(tmpHome, "sessions", "c17.jsonl"), buildContextEntries: () => [] } };
	for (const h of eventHandlers.session_start ?? []) await h({}, ctxC17);
	const c17res = await tools.start_plan.execute("c17s", { goal: "C17 validation tests" }, new AbortController().signal, () => {}, ctxC17);
	const c17planId = c17res.details.planId;

	// empty mission
	let c17err;
	try {
		await tools.dispatch_task.execute("c17a", { mission: "   " }, new AbortController().signal, () => {}, ctxC17);
	} catch (e) {
		c17err = e;
	}
	check("c17-empty-mission-rejected", c17err !== undefined && /mission is empty/.test(c17err.message), c17err?.message ?? "no throw");

	// whitespace-only mission
	let c17err2;
	try {
		await tools.dispatch_task.execute("c17b", { mission: "\t\n  " }, new AbortController().signal, () => {}, ctxC17);
	} catch (e) {
		c17err2 = e;
	}
	check("c17-whitespace-mission-rejected", c17err2 !== undefined && /mission is empty/.test(c17err2.message), c17err2?.message ?? "no throw");

	// invalid thinking level
	let c17err3;
	try {
		await tools.dispatch_task.execute("c17c", { mission: "valid m", thinking: "bogus" }, new AbortController().signal, () => {}, ctxC17);
	} catch (e) {
		c17err3 = e;
	}
	check(
		"c17-bogus-thinking-rejected",
		c17err3 !== undefined && /invalid thinking level 'bogus'/.test(c17err3.message) && c17err3.message.includes("off") && c17err3.message.includes("xhigh"),
		c17err3?.message ?? "no throw",
	);

	// empty string thinking
	let c17err4;
	try {
		await tools.dispatch_task.execute("c17d", { mission: "valid m", thinking: "" }, new AbortController().signal, () => {}, ctxC17);
	} catch (e) {
		c17err4 = e;
	}
	check("c17-empty-thinking-rejected", c17err4 !== undefined && /invalid thinking level/.test(c17err4.message), c17err4?.message ?? "no throw");

	// valid thinking levels pass (use the stubbed worker)
	const workerModC17 = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "worker.ts"));
	const realRunWorkerC17 = workerModC17.runWorker;
	workerModC17.runWorker = async () => ({
		exitCode: 0,
		finalText: "### Digest\n- ok\n## Summary\nx\n## Files Changed\nNone\n## Verification\nNone\n## Open Issues / Needs Decision\nNone",
		turns: 1,
		usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 },
		peakContextTokens: 1000,
		failureReason: null,
		stderrTail: "",
	});
	try {
		await tools.dispatch_task.execute("c17e", { mission: "valid m", thinking: "low" }, new AbortController().signal, () => {}, ctxC17);
		const t = readPlan(c17planId).tasks.at(-1);
		check("c17-valid-thinking-passes", t.status === "done", t.status);
	} finally {
		workerModC17.runWorker = realRunWorkerC17;
	}

	// complete the plan to free it
	await tools.complete_plan.execute("c17f", { summary: "c17 done" }, new AbortController().signal, () => {}, ctxC17);
}

// ---------------------------------------------------------------- C4: defaultProfile validation
{
	const { loadConfig } = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "config.ts"));
	const cfgFileC4 = path.join(scratchRepo, ".pi", "delegation.json");
	fs.mkdirSync(path.dirname(cfgFileC4), { recursive: true });
	try {
		// valid: defaultProfile names a known profile
		fs.writeFileSync(
			cfgFileC4,
			JSON.stringify({
				profiles: { alpha: { model: "unsloth/a", thinking: null }, beta: { model: "unsloth/b", thinking: "low" } },
				defaultProfile: "alpha",
			}),
		);
		const ok = loadConfig(scratchRepo);
		check("c4-valid-defaultprofile-loads", ok.defaultProfile === "alpha" && ok.profiles.alpha !== undefined, JSON.stringify(ok.defaultProfile));

		// invalid: defaultProfile names a nonexistent profile
		fs.writeFileSync(
			cfgFileC4,
			JSON.stringify({
				profiles: { alpha: { model: "unsloth/a", thinking: null }, beta: { model: "unsloth/b", thinking: "low" } },
				defaultProfile: "nope",
			}),
		);
		let c4err;
		try {
			loadConfig(scratchRepo);
		} catch (e) {
			c4err = e;
		}
		check("c4-bad-defaultprofile-throws", c4err !== undefined && /defaultProfile 'nope'/.test(c4err.message), c4err?.message ?? "no throw");
		check("c4-bad-defaultprofile-lists-available", c4err?.message.includes("alpha") && c4err.message.includes("beta"), c4err?.message ?? "");

		// back-compat: no defaultProfile → loads fine
		fs.writeFileSync(
			cfgFileC4,
			JSON.stringify({
				profiles: { alpha: { model: "unsloth/a", thinking: null } },
			}),
		);
		const noc4 = loadConfig(scratchRepo);
		check("c4-no-defaultprofile-ok", noc4.defaultProfile === undefined, JSON.stringify(noc4.defaultProfile));
	} finally {
		fs.rmSync(cfgFileC4, { force: true });
	}
}

// ---------------------------------------------------------------- C4b: startup guard — a bad GLOBAL defaultProfile must not crash registration
section("c4b-startup-guard");
{
	const globalCfgFile = path.join(tmpHome, ".pi", "agent", "delegation.json");
	const originalGlobal = fs.existsSync(globalCfgFile) ? fs.readFileSync(globalCfgFile, "utf8") : null;
	const { globalProfileTableSuffix } = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "index.ts"));
	const { loadConfig: loadConfigStartup } = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "config.ts"));
	const warns = [];
	const realWarn = console.warn;
	console.warn = (...a) => {
		warns.push(a.join(" "));
	};
	try {
		// bad GLOBAL defaultProfile (names a profile that does not exist)
		fs.writeFileSync(
			globalCfgFile,
			JSON.stringify({
				profiles: { glob: { model: "unsloth/global-only-model", thinking: null, contextBudgetTokens: 111000 } },
				defaultProfile: "ghost",
			}),
		);
		// (a) C4 dispatch-time throw intact: loadConfig() (global, no repo) still throws
		let startErr;
		try {
			loadConfigStartup();
		} catch (e) {
			startErr = e;
		}
		check("c4b-startup-loadconfig-global-throws", startErr !== undefined && /defaultProfile 'ghost'/.test(startErr.message), startErr?.message ?? "no throw");
		// (b) the registration-time builder does NOT throw — returns "" and warns
		let suffix;
		let builderThrew = null;
		try {
			suffix = globalProfileTableSuffix();
		} catch (e) {
			builderThrew = e;
		}
		check("c4b-startup-builder-no-throw", builderThrew === null, builderThrew?.message ?? "ok");
		check("c4b-startup-builder-empty", suffix === "", JSON.stringify(suffix));
		check(
			"c4b-startup-builder-warned",
			warns.some((w) => /startup: could not render global profile table/.test(w)),
			warns.join(" | "),
		);
	} finally {
		console.warn = realWarn;
		// restore the original global fixture so later tests see the valid config
		if (originalGlobal !== null) fs.writeFileSync(globalCfgFile, originalGlobal);
	}
}

// ---------------------------------------------------------------- C7: worker spawn rejection → task failed + report + clean result
section("C7 worker spawn rejection");
{
	const workerModC7 = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "worker.ts"));
	const realRunWorkerC7 = workerModC7.runWorker;
	workerModC7.runWorker = async () => {
		throw new Error("spawn EACCES: permission denied");
	};

	// start a fresh plan (new session to avoid "already owns" error)
	const ctxC7 = { ...fakeCtx, sessionManager: { getSessionFile: () => path.join(tmpHome, "sessions", "c7.jsonl"), buildContextEntries: () => [] } };
	for (const h of eventHandlers.session_start ?? []) await h({}, ctxC7);
	const c7res = await tools.start_plan.execute("c7s", { goal: "C7 spawn rejection" }, new AbortController().signal, () => {}, ctxC7);
	const c7planId = c7res.details.planId;

	try {
		const res = await tools.dispatch_task.execute("c7d", { mission: "will fail to spawn" }, new AbortController().signal, () => {}, ctxC7);
		// task record is failed
		const plan = readPlan(c7planId);
		const task = plan.tasks.at(-1);
		check("c7-task-failed", task.status === "failed", task.status);
		check("c7-failure-reason", task.failureReason !== null && /spawn_failed/.test(task.failureReason) && /EACCES/.test(task.failureReason), task.failureReason);
		// report file exists with failure marker
		check("c7-report-exists", task.reportPath !== undefined && fs.existsSync(task.reportPath), task.reportPath);
		const reportContent = task.reportPath ? fs.readFileSync(task.reportPath, "utf8") : "";
		check("c7-report-failure-marker", reportContent.includes("<!-- failure:") && /spawn_failed/.test(reportContent), reportContent.slice(0, 80));
		// dispatch result renders without throwing
		check(
			"c7-result-renders",
			typeof res.content?.[0]?.text === "string" && res.content[0].text.includes("✗") && res.content[0].text.includes("failed"),
			res.content?.[0]?.text?.slice(0, 80) ?? "no text",
		);
	} finally {
		workerModC7.runWorker = realRunWorkerC7;
	}

	await tools.complete_plan.execute("c7f", { summary: "c7 done" }, new AbortController().signal, () => {}, ctxC7);
}

// ---------------------------------------------------------------- concurrency: parallel sibling tool calls
section("concurrency-outlook-vs-complete");
//
// pi executes the sibling tool calls of one assistant message in PARALLEL
// (Promise.all over toolUseBlocks in pi-coding-agent). Tool handlers used to
// write back the plan.json snapshot they loaded at entry (getActivePlan), so
// an interleaved sibling write (entry-load A → entry-load B → save A → save B)
// let the later save clobber the earlier sibling's fields. The rule that prevents it is
// DESIGN.md §6.4 (Concurrency rule).
// The tool-side write sites now merge against the current on-disk state at
// write time (plan-store savePlanMerged; completePlan is disk-fresh), so
// concurrent tool-side writes merge instead of clobber.
//
// Drives the two tool-side writes (set_outlook + complete_plan) with
// Promise.all against the SAME on-disk plan — each handler loads its own
// entry snapshot via getActivePlan(); NO in-memory plan object is shared
// between the two calls. Both writes must survive in the final plan.json:
// the new outlook AND complete_plan's status (with the summary in
// final-report.md).
{
	const concCtx = { ...fakeCtx, sessionManager: { getSessionFile: () => path.join(tmpHome, "sessions", "concurrency.jsonl"), buildContextEntries: () => [] } };
	for (const h of eventHandlers.session_start ?? []) await h({}, concCtx);
	const concStart = await tools.start_plan.execute("conc1", { goal: "concurrency guard", outlook: ["initial item"] }, new AbortController().signal, () => {}, concCtx);
	const concId = concStart.details.planId;

	const [concOut, concComplete] = await Promise.all([
		tools.set_outlook.execute("conc2", { titles: ["concurrent A", "concurrent B"] }, new AbortController().signal, () => {}, concCtx),
		tools.complete_plan.execute("conc3", { summary: "concurrency summary" }, new AbortController().signal, () => {}, concCtx),
	]);

	const concPlan = readPlan(concId);
	check(
		"tool-concurrency-outlook-vs-complete-both-resolve",
		typeof concOut?.content?.[0]?.text === "string" && typeof concComplete?.content?.[0]?.text === "string",
		`outlook=${String(concOut?.content?.[0]?.text).slice(0, 40)} · complete=${String(concComplete?.content?.[0]?.text).slice(0, 40)}`,
	);
	check("tool-concurrency-outlook-vs-complete-status-complete", concPlan.status === "complete", `status=${concPlan.status}`);
	check(
		"tool-concurrency-outlook-vs-complete-outlook-survived",
		JSON.stringify(concPlan.outlook) === JSON.stringify([{ title: "concurrent A" }, { title: "concurrent B" }]),
		JSON.stringify(concPlan.outlook),
	);
	check("tool-concurrency-outlook-vs-complete-tasks-unchanged", Array.isArray(concPlan.tasks) && concPlan.tasks.length === 0, `tasks=${concPlan.tasks?.length}`);
	const concReport = path.join(tmpHome, ".pi", "plans", concId, "final-report.md");
	check("tool-concurrency-outlook-vs-complete-final-report-summary", fs.existsSync(concReport) && fs.readFileSync(concReport, "utf8").includes("concurrency summary"), concReport);
}

// ---------------------------------------------------------------- serial execution: busy rejection
section("serial-busy-rejection");
//
// The executor is serial per plan (DESIGN §4, invariant "Serial execution" —
// flagged "no named test" in 02-testing §6): while a task is running, a
// second dispatch_task must be rejected AND must not create a second task
// record in plan.json. The runner is gated the way the existing dispatch
// tests fake the worker (swap workerMod.runWorker for a stub awaiting a
// deferred).
{
	const busyCtx = { ...fakeCtx, sessionManager: { getSessionFile: () => path.join(tmpHome, "sessions", "busy.jsonl"), buildContextEntries: () => [] } };
	for (const h of eventHandlers.session_start ?? []) await h({}, busyCtx);
	const busyStart = await tools.start_plan.execute("busy1", { goal: "serial busy guard", outlook: ["t"] }, new AbortController().signal, () => {}, busyCtx);
	const busyId = busyStart.details.planId;

	const workerMod = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/worker.ts"));
	const realRunWorker = workerMod.runWorker;
	let releaseGate = null;
	const gate = new Promise((r) => {
		releaseGate = r;
	});
	workerMod.runWorker = async () => {
		await gate;
		return {
			exitCode: 0,
			finalText: "### Digest\n- gated\n## Summary\nx\n## Files Changed\nNone\n## Verification\nNone\n## Open Issues / Needs Decision\nNone",
			turns: 1,
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
			peakContextTokens: 100,
			failureReason: null,
			stderrTail: "",
		};
	};

	const busyDispatch = tools.dispatch_task.execute("busy2", { mission: "first (gated) mission", title: "First gated" }, new AbortController().signal, () => {}, busyCtx);
	// the dispatch handler runs synchronously up to its first await — by the
	// time execute() has been called, the t1 task record is already on disk
	// (status "running") and the plan is marked busy in-memory
	await new Promise((r) => setImmediate(r));
	const busyPlanRunning = readPlan(busyId);
	check(
		"serial-busy-rejection-first-task-running",
		busyPlanRunning.tasks?.length === 1 && busyPlanRunning.tasks[0].id === "t1" && busyPlanRunning.tasks[0].status === "running",
		JSON.stringify(busyPlanRunning.tasks?.map((t) => [t.id, t.status])),
	);

	let busyErr = null;
	try {
		await tools.dispatch_task.execute("busy3", { mission: "second mission", title: "Second" }, new AbortController().signal, () => {}, busyCtx);
	} catch (e) {
		busyErr = e.message;
	}
	check("serial-busy-rejection-second-rejected", busyErr === `Plan ${busyId} already has a running task — wait for it to finish (serial execution).`, busyErr ?? "no throw");
	const busyPlanAfter = readPlan(busyId);
	check(
		"serial-busy-rejection-no-second-task-record",
		busyPlanAfter.tasks?.length === 1 && busyPlanAfter.tasks[0].id === "t1",
		JSON.stringify(busyPlanAfter.tasks?.map((t) => t.id)),
	);

	// cleanup: release the gate so the gated dispatch completes, then restore
	releaseGate();
	try {
		await busyDispatch;
	} catch {
		/* the gated dispatch's outcome is not under test */
	}
	workerMod.runWorker = realRunWorker;
	const busyPlanDone = readPlan(busyId);
	check("serial-busy-rejection-task-finished", busyPlanDone.tasks?.[0]?.status === "done", `status=${busyPlanDone.tasks?.[0]?.status}`);
}

// ---------------------------------------------------------------- /proc degradation warning (liveness when /proc is absent)
section("proc-availability-warning");
{
	const workerMod11 = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "worker.ts"));
	const { isProcUnavailable, warnProcUnavailableOnce, readProcStartTime } = workerMod11;

	// the root probe must agree with the filesystem (platform-agnostic)
	check("proc-probe-agrees-with-filesystem", isProcUnavailable("/proc") === !fs.existsSync("/proc"), `probe=${isProcUnavailable("/proc")} exists=${fs.existsSync("/proc")}`);
	check("proc-probe-missing-root-unavailable", isProcUnavailable("/nonexistent-probe-root") === true, "expected true");

	// one-time emission for an unavailable root (fresh module instance → flag unset)
	const warnings = [];
	const origWarn = console.warn;
	console.warn = (msg) => warnings.push(String(msg));
	let emitted = null;
	let second = null;
	try {
		emitted = warnProcUnavailableOnce("/nonexistent-probe-root");
		second = warnProcUnavailableOnce("/nonexistent-probe-root");
	} finally {
		console.warn = origWarn;
	}
	check(
		"proc-warning-emitted-only-once",
		emitted === true && second === false && warnings.length === 1 && /\/proc/.test(warnings[0]) && /PID-reuse/.test(warnings[0]),
		JSON.stringify({ emitted, second, warnings }),
	);
	// an available root never emits, even after the flag is already set
	check("proc-warning-suppressed-when-root-present", warnProcUnavailableOnce("/proc") === false && warnings.length === 1, `count=${warnings.length}`);

	// production path: readProcStartTime on a confirmed-dead pid warns exactly
	// when /proc is absent (the degradation this section covers), never on an ordinary Linux death
	const { spawn: cpSpawn11 } = await import("node:child_process");
	const deadProc11 = cpSpawn11(process.execPath, ["-e", "setTimeout(()=>{},50)"]);
	await new Promise((res) => deadProc11.on("exit", res));
	const expectWarn = fs.existsSync("/proc") ? 0 : 1;
	let prodWarns = 0;
	const origWarn2 = console.warn;
	console.warn = () => prodWarns++;
	let st11 = null;
	try {
		st11 = readProcStartTime(deadProc11.pid);
	} finally {
		console.warn = origWarn2;
	}
	check("proc-warning-for-dead-pid-matches-platform", st11 === null && prodWarns === expectWarn, `st=${st11} warns=${prodWarns} expect=${expectWarn}`);
}

// ---------------------------------------------------------------- T2 review gate
section("t2-review-gate");
{
	const gateCfgFile = path.join(scratchRepo, ".pi", "delegation.json");
	// A prior section leaves an active plan with non-terminal tasks (one per
	// session, not completable via the tool) — mark it aborted on disk (direct
	// plan.json surgery, the same technique earlier sections use).
	{
		const plansDir = path.join(tmpHome, ".pi", "plans");
		for (const id of fs.existsSync(plansDir) ? fs.readdirSync(plansDir) : []) {
			const pj = path.join(plansDir, id, "plan.json");
			try {
				const p = JSON.parse(fs.readFileSync(pj, "utf8"));
				if (p.status === "active") {
					p.status = "aborted";
					fs.writeFileSync(pj, JSON.stringify(p, null, 2));
				}
			} catch {
				/* unreadable — ignore */
			}
		}
	}
	// default hard — dispatch is blocked until a human approves the review
	fs.writeFileSync(gateCfgFile, JSON.stringify({ reviewGate: "hard" }));
	// Every other dispatch in this suite stubs runWorker; this section dispatched
	// REAL ones — an unbounded real spawn: `pi --mode rpc` under the fake HOME has
	// no model, never settles, and the section sat there until the suite watchdog
	// killed it (and before the getPiInvocation fix, the "worker" was THIS VERY
	// SUITE re-spawned, recursing). Stub it like the neighbors do and use the call
	// record to assert what the gate actually controls: blocked ⇒ no worker
	// spawned, approved ⇒ exactly one.
	const workerModGate = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "worker.ts"));
	const realRunWorkerGate = workerModGate.runWorker;
	const gateWorkerCalls = [];
	workerModGate.runWorker = async (opts) => {
		gateWorkerCalls.push(opts?.mission ?? "");
		return {
			exitCode: 0,
			finalText: "### Digest\n- gate drill ok\n## Summary\nx\n## Files Changed\nNone\n## Verification\nNone\n## Open Issues / Needs Decision\nNone",
			turns: 1,
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
			peakContextTokens: 100,
			failureReason: null,
			stderrTail: "",
		};
	};
	let gateErr = null;
	let gatePlanId;
	try {
		const res = await tools.start_plan.execute("tg1", { goal: "Review gate drill", outlook: ["G1"] }, new AbortController().signal, () => {}, fakeCtx);
		gatePlanId = res.details.planId;
	} catch (e) {
		gateErr = e.message;
	}
	check("gate-plan-created", gateErr === null && !!gatePlanId, gateErr ?? "");
	const gatePlan = gatePlanId ? readPlan(gatePlanId) : null;
	check(
		"gate-plan-pending",
		!!gatePlan?.review && gatePlan.review.status === "pending" && (gatePlan.review.contentHash?.length ?? 0) >= 16,
		JSON.stringify(gatePlan?.review ?? null),
	);
	gateErr = null;
	try {
		await tools.dispatch_task.execute("tg2", { mission: "should be blocked" }, new AbortController().signal, () => {}, fakeCtx);
	} catch (e) {
		gateErr = e.message;
	}
	check("gate-dispatch-blocked", /awaiting human review/.test(gateErr ?? "") && gateWorkerCalls.length === 0, gateErr ?? "no throw");

	// manual approval via the /planreview command (the headless approval channel)
	const beforeApprove = sentUserMessages.length;
	await commands.planreview.handler("approve", fakeCtx);
	const approvedPlan = readPlan(gatePlanId);
	check(
		"gate-manual-approve",
		approvedPlan.review.status === "approved" && approvedPlan.review.source === "manual" && !!approvedPlan.review.approvedAt,
		JSON.stringify(approvedPlan.review),
	);
	// the conductor is told out-of-band approval happened (nothing else unblocks it)
	await new Promise((r) => setTimeout(r, 20));
	check(
		"gate-manual-approve-injects",
		sentUserMessages.length > beforeApprove && sentUserMessages.at(-1).content.includes("[Review approved]") && sentUserMessages.at(-1).content.includes(gatePlanId),
		JSON.stringify(sentUserMessages.at(-1)),
	);

	// approved evidence unblocks dispatch
	gateErr = null;
	try {
		await tools.dispatch_task.execute("tg3", { mission: "m" }, new AbortController().signal, () => {}, fakeCtx);
	} catch (e) {
		gateErr = e.message;
	}
	check("gate-dispatch-after-approve", gateErr === null, gateErr ?? "");
	check("gate-dispatch-after-approve-spawned-worker", gateWorkerCalls.length === 1, JSON.stringify(gateWorkerCalls));

	// /planreview resubmit re-arms the gate; the pending review must not keep
	// printing stale approval evidence (approvedAt/source/feedback cleared)
	await commands.planreview.handler("resubmit", fakeCtx);
	const rearmedPlan = readPlan(gatePlanId);
	check(
		"gate-resubmit-clears-evidence",
		rearmedPlan.review.status === "pending" &&
			rearmedPlan.review.approvedAt === undefined &&
			rearmedPlan.review.source === undefined &&
			rearmedPlan.review.feedback === undefined &&
			(rearmedPlan.review.contentHash?.length ?? 0) >= 16,
		JSON.stringify(rearmedPlan.review),
	);
	// re-approve so the rest of the lifecycle sees the expected approved state
	await commands.planreview.handler("approve", fakeCtx);
	check(
		"gate-reapprove-after-resubmit",
		readPlan(gatePlanId).review.status === "approved" && readPlan(gatePlanId).review.source === "manual",
		JSON.stringify(readPlan(gatePlanId).review),
	);

	// ND-4a: /planreview resubmit hashes the REPO doc of record (not the frozen
	// plan-dir copy) and re-syncs the worker-facing mirror
	const repoDocPath = path.join(scratchRepo, readPlan(gatePlanId).review.file);
	const hashBefore = readPlan(gatePlanId).review.contentHash;
	fs.appendFileSync(repoDocPath, "\nPost-approval human edit.\n");
	await commands.planreview.handler("resubmit", fakeCtx);
	const afterResubmit = readPlan(gatePlanId).review;
	check(
		"gate-resubmit-hashes-repo-doc",
		afterResubmit.status === "pending" && (afterResubmit.contentHash ?? "") !== hashBefore,
		`${String(afterResubmit.contentHash).slice(0, 12)} vs ${String(hashBefore).slice(0, 12)}`,
	);
	check(
		"gate-resubmit-resyncs-mirror",
		fs.readFileSync(path.join(tmpHome, ".pi", "plans", gatePlanId, "plan.md"), "utf8") === fs.readFileSync(repoDocPath, "utf8"),
		"plan-dir mirror diverges from the doc of record",
	);
	await commands.planreview.handler("approve", fakeCtx);

	// ND-4b: post-approval drift is caught at dispatch — hard mode re-arms the
	// gate (an edited doc is a different doc, DESIGN §5.5) and blocks
	const tasksBeforeDrift = readPlan(gatePlanId).tasks.length;
	fs.appendFileSync(repoDocPath, "\nDrift after approval.\n");
	gateErr = null;
	try {
		await tools.dispatch_task.execute("tg3b", { mission: "drifted plan" }, new AbortController().signal, () => {}, fakeCtx);
	} catch (e) {
		gateErr = e.message;
	}
	const driftPlan = readPlan(gatePlanId);
	check(
		"gate-drift-rearms-at-dispatch",
		/dispatch_task blocked.*changed after approval/.test(gateErr ?? "") &&
			driftPlan.review.status === "pending" &&
			driftPlan.review.approvedAt === undefined &&
			driftPlan.tasks.length === tasksBeforeDrift &&
			gateWorkerCalls.length === 1,
		`${gateErr ?? "no throw"} workerCalls=${gateWorkerCalls.length}`,
	);
	// re-approving the drifted doc opens the gate again
	await commands.planreview.handler("approve", fakeCtx);
	gateErr = null;
	try {
		await tools.dispatch_task.execute("tg3c", { mission: "re-approved" }, new AbortController().signal, () => {}, fakeCtx);
	} catch (e) {
		gateErr = e.message;
	}
	check("gate-dispatch-after-drift-reapprove", gateErr === null, gateErr ?? "");
	check("gate-dispatch-after-drift-reapprove-spawned-worker", gateWorkerCalls.length === 2, JSON.stringify(gateWorkerCalls));

	// A SYNCHRONOUS sendUserMessage throw (pi-version-dependent) must not
	// break manual approval — injectReviewMessage swallows it (notify already
	// surfaced the event)
	await commands.planreview.handler("resubmit", fakeCtx); // pending again
	const realSendUserMessage = fakePi.sendUserMessage;
	fakePi.sendUserMessage = () => {
		throw new Error("simulated sync sendUserMessage throw");
	};
	let approveSyncThrew = null;
	try {
		await commands.planreview.handler("approve", fakeCtx);
	} catch (e) {
		approveSyncThrew = e.message;
	} finally {
		fakePi.sendUserMessage = realSendUserMessage;
	}
	check(
		"gate-approve-survives-sync-send-throw",
		approveSyncThrew === null && readPlan(gatePlanId).review.status === "approved",
		approveSyncThrew ?? JSON.stringify(readPlan(gatePlanId).review),
	);

	// ND-5: set_outlook bumps plan.version (drift indicator becomes real);
	// Tier-1 re-review + approval re-syncs reviewedVersion and clears the drift
	const versionBefore = readPlan(gatePlanId).version;
	await tools.set_outlook.execute("tg8", { titles: ["G1", "G2 (added)"] }, new AbortController().signal, () => {}, fakeCtx);
	const vPlan = readPlan(gatePlanId);
	check("outlook-bumps-version", vPlan.version === versionBefore + 1, `v${versionBefore} -> v${vPlan.version}`);
	check(
		"outlook-shows-review-drift",
		vPlan.review.status === "approved" && vPlan.review.reviewedVersion < vPlan.version,
		`reviewed@v${vPlan.review.reviewedVersion} vs v${vPlan.version}`,
	);
	await tools.set_outlook.execute("tg9", { titles: ["G1", "G2 (added)"], reReview: true }, new AbortController().signal, () => {}, fakeCtx);
	check("tier1-rereview-rearms", readPlan(gatePlanId).review.status === "pending", JSON.stringify(readPlan(gatePlanId).review));
	await commands.planreview.handler("approve", fakeCtx);
	const syncedPlan = readPlan(gatePlanId);
	check("approve-syncs-reviewed-version", syncedPlan.review.reviewedVersion === syncedPlan.version, `reviewed@v${syncedPlan.review.reviewedVersion} vs v${syncedPlan.version}`);
	await tools.complete_plan.execute("tg6", { summary: "Gate drill complete." }, new AbortController().signal, () => {}, fakeCtx);

	// advisory: dispatch proceeds, the human is only notified
	fs.writeFileSync(gateCfgFile, JSON.stringify({ reviewGate: "advisory" }));
	await tools.start_plan.execute("tg4", { goal: "Advisory gate drill", outlook: ["A1"] }, new AbortController().signal, () => {}, fakeCtx);
	gateErr = null;
	try {
		await tools.dispatch_task.execute("tg5", { mission: "m" }, new AbortController().signal, () => {}, fakeCtx);
	} catch (e) {
		gateErr = e.message;
	}
	check("gate-advisory-not-blocked", gateErr === null, gateErr ?? "");
	check("gate-advisory-still-spawned-worker", gateWorkerCalls.length === 3, JSON.stringify(gateWorkerCalls));
	await tools.complete_plan.execute("tg7", { summary: "Advisory drill complete." }, new AbortController().signal, () => {}, fakeCtx);
	workerModGate.runWorker = realRunWorkerGate;
	fs.rmSync(gateCfgFile, { force: true });
}

// ---------------------------------------------------------------- approval binds the doc as it stands
//
// The one intentional behavior change of this plan (DESIGN.md §5.5, Decisions §6):
// approval re-reads and re-hashes the doc of record, so a gate re-armed by drift
// is closable by approving — while dispatch still compares the doc against the
// APPROVED-AT hash, so a later edit re-arms again (both directions asserted here).
// Evidence entries are observed through pi's appendEntry sink (the store's only
// persistence channel), which is also what makes the two approval channels
// comparable.
section("approval-binds-current-doc");
{
	const workerMod = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/worker.ts"));
	const realRunWorker = workerMod.runWorker;
	const reviewMod = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/review.ts"));
	const sha = (s) => reviewMod.sha256Hex(s);
	const gateCfg = path.join(scratchRepo, ".pi", "delegation.json");
	fs.writeFileSync(gateCfg, JSON.stringify({ reviewGate: "hard" }));

	workerMod.runWorker = async () => ({
		exitCode: 0,
		finalText: "### Digest\n- gate ok\n## Summary\nx\n## Files Changed\nNone\n## Verification\nNone\n## Open Issues / Needs Decision\nNone",
		turns: 1,
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		peakContextTokens: 100,
		failureReason: null,
		stderrTail: "",
	});

	let gateSeq = 0;
	const startGatePlan = async (goal) => {
		const res = await tools.start_plan.execute(`tgate-a${gateSeq++}`, { goal, outlook: ["Review gate step"] }, new AbortController().signal, () => {}, fakeCtx);
		return res.details.planId;
	};
	const gateDocPath = (id) => path.join(scratchRepo, readPlan(id).review.file);
	const gateDiskHash = (id) => sha(fs.readFileSync(gateDocPath(id), "utf8"));
	const gateDispatch = async (mission) => {
		try {
			await tools.dispatch_task.execute(`tgate-b${gateSeq++}`, { mission }, new AbortController().signal, () => {}, fakeCtx);
			return null;
		} catch (e) {
			return e.message;
		}
	};
	const gateDone = async () => {
		await tools.complete_plan.execute(`tgate-c${gateSeq++}`, { summary: "Review-gate drill complete." }, new AbortController().signal, () => {}, fakeCtx);
	};
	const approvals = () => evidenceEntries.filter((e) => e.data.event === "approved");

	try {
		// ---- direction 1: approval closes the gate; an edit AFTER approval re-arms it
		const id1 = await startGatePlan("Approval binds doc");
		await commands.planreview.handler("approve", fakeCtx);
		const p1 = readPlan(id1);
		check(
			"approve-rehashes-current-doc",
			p1.review.status === "approved" && p1.review.contentHash === gateDiskHash(id1),
			`${String(p1.review.contentHash).slice(0, 12)} vs disk ${gateDiskHash(id1).slice(0, 12)}`,
		);
		check(
			"approve-evidence-binds-doc-hash",
			approvals().at(-1)?.data.contentHash === gateDiskHash(id1) && approvals().at(-1)?.data.source === "manual",
			JSON.stringify(approvals().at(-1)?.data ?? null),
		);
		check("dispatch-allowed-after-approve", (await gateDispatch("unchanged doc")) === null, "guard: unchanged doc dispatches");

		// an edit AFTER approval: the drift check keeps its teeth
		const evidBefore = evidenceEntries.length;
		fs.appendFileSync(gateDocPath(id1), "\nLate human edit.\n");
		const driftedHash = gateDiskHash(id1);
		const driftErr = await gateDispatch("edited doc");
		const p2 = readPlan(id1);
		const pendingEvidence = evidenceEntries
			.slice(evidBefore)
			.map((e) => e.data)
			.filter((d) => d.event === "pending");
		check(
			"doc-edit-after-approval-blocks-dispatch",
			/dispatch_task blocked.*changed after approval/.test(driftErr ?? "") && p2.review.status === "pending" && p2.review.approvedAt === undefined,
			driftErr ?? JSON.stringify(p2.review),
		);
		check("drift-rearm-records-pending-evidence", pendingEvidence.length === 1 && pendingEvidence[0].contentHash === driftedHash, JSON.stringify(pendingEvidence));
		check(
			"drift-block-message-says-approve-changed-doc",
			/read it first/.test(driftErr ?? "") && /re-approve the changed doc/.test(driftErr ?? "") && /\/planreview approve/.test(driftErr ?? ""),
			driftErr ?? "no throw",
		);
		// the direction that was broken: approving now closes the drift-re-armed gate
		await commands.planreview.handler("approve", fakeCtx);
		const p3 = readPlan(id1);
		check(
			"approve-closes-drift-re-armed-gate",
			p3.review.status === "approved" && p3.review.contentHash === driftedHash && (await gateDispatch("re-approved")) === null,
			JSON.stringify(readPlan(id1).review),
		);
		check(
			"approve-after-drift-evidence-binds-new-hash",
			approvals().at(-1)?.data.contentHash === driftedHash && approvals().at(-1)?.data.source === "manual",
			JSON.stringify(approvals().at(-1)?.data ?? null),
		);

		// re-approving an unchanged approved doc = no-op (no new evidence, approvedAt kept)
		const approvedAt1 = readPlan(id1).review.approvedAt;
		const approvalsBefore = approvals().length;
		const notesBefore = notifications.length;
		await commands.planreview.handler("approve", fakeCtx);
		check(
			"reapprove-unchanged-is-noop",
			readPlan(id1).review.approvedAt === approvedAt1 && approvals().length === approvalsBefore,
			`approvedAt ${readPlan(id1).review.approvedAt} vs ${approvedAt1}, evidence ${approvals().length} vs ${approvalsBefore}`,
		);
		check(
			"reapprove-unchanged-still-notifies",
			notifications.length > notesBefore && /already approved/.test(notifications.at(-1)[0]),
			JSON.stringify(notifications.at(-1) ?? null),
		);
		await gateDone();

		// ---- a conductor edit BEFORE any approval: the approval must bind it
		const id2 = await startGatePlan("Edit before approval");
		fs.appendFileSync(gateDocPath(id2), "\nConductor edit while pending.\n");
		const editedHash = gateDiskHash(id2);
		await commands.planreview.handler("approve", fakeCtx);
		check("approve-binds-pre-approval-edit", readPlan(id2).review.contentHash === editedHash, JSON.stringify(readPlan(id2).review.contentHash));
		check("dispatch-allowed-after-pre-approval-edit", (await gateDispatch("first task")) === null, "approval must bind the edited doc");
		await gateDone();

		// ---- an absent doc must never satisfy the gate, NOT EVEN via the plan-dir mirror:
		// the mirror is worker-facing and re-synced only at start/resubmit, so approving its
		// bytes would bind approval to a file the human never opens (DESIGN.md §12.10).
		const id3 = await startGatePlan("Missing doc");
		fs.rmSync(gateDocPath(id3));
		check("mirror-does-not-rescue-a-missing-doc", fs.existsSync(path.join(tmpHome, ".pi", "plans", id3, "plan.md")), "the mirror must still be present for this to prove anything");
		const missingNotes = notifications.length;
		await commands.planreview.handler("approve", fakeCtx);
		check("missing-doc-refuses-approval", readPlan(id3).review.status === "pending" && readPlan(id3).review.approvedAt === undefined, JSON.stringify(readPlan(id3).review));
		check(
			"missing-doc-refusal-names-the-path",
			notifications.length > missingNotes && /not readable on disk/.test(notifications.at(-1)[0]) && notifications.at(-1)[0].includes(readPlan(id3).review.file),
			JSON.stringify(notifications.at(-1) ?? null),
		);
		await gateDone();

		// ---- the /plan overlay `a` path produces the SAME evidence shape
		const id4 = await startGatePlan("Overlay approval");
		fs.appendFileSync(gateDocPath(id4), "\nEdit before overlay approval.\n");
		const overlayHash = gateDiskHash(id4);
		let overlayComp = null;
		const overlayCtx = {
			...fakeCtx,
			mode: "tui",
			ui: {
				...fakeCtx.ui,
				custom: async (factory) => {
					overlayComp = factory({ requestRender: () => {}, terminal: { columns: 120, rows: 40 } }, { fg: (_c, t) => t, bold: (t) => t }, undefined, () => {});
					return undefined;
				},
			},
		};
		await commands.plan.handler("", overlayCtx);
		const approvalsBeforeOverlay = approvals().length;
		check("overlay-approval-flow-opens", overlayComp != null, String(overlayComp));
		if (overlayComp) {
			try {
				overlayComp.handleInput("a"); // arms the double-press confirm
				overlayComp.handleInput("a"); // approves (manual evidence)
			} finally {
				overlayComp.dispose?.();
			}
		}
		const overlayEntry = approvals().at(-1)?.data;
		const cmdEntry = approvals()[approvalsBeforeOverlay - 1]?.data;
		check(
			"overlay-approve-records-manual-evidence",
			approvals().length === approvalsBeforeOverlay + 1 && overlayEntry?.source === "manual" && overlayEntry?.contentHash === overlayHash,
			JSON.stringify(overlayEntry ?? null),
		);
		check(
			"approval-channels-record-identical-shape",
			JSON.stringify(Object.keys(overlayEntry ?? {}).sort()) === JSON.stringify(Object.keys(cmdEntry ?? {}).sort()) &&
				cmdEntry?.source === overlayEntry?.source &&
				cmdEntry?.event === overlayEntry?.event &&
				typeof overlayEntry?.contentHash === "string" &&
				/^[0-9a-f]{64}$/.test(String(overlayEntry?.contentHash)),
			`overlay=${JSON.stringify(overlayEntry ?? null)} cmd=${JSON.stringify(cmdEntry ?? null)}`,
		);
		check("overlay-approve-closes-gate", (await gateDispatch("approved via key a")) === null, "key-a approval must close the gate");
		await gateDone();

		// ---- advisory is unchanged: drift warns and dispatches
		fs.writeFileSync(gateCfg, JSON.stringify({ reviewGate: "advisory" }));
		const id5 = await startGatePlan("Advisory drift");
		await commands.planreview.handler("approve", fakeCtx);
		fs.appendFileSync(gateDocPath(id5), "\nAdvisory drift edit.\n");
		const advisoryNotes = notifications.length;
		check("advisory-drift-still-dispatches", (await gateDispatch("advisory drifted")) === null, "advisory must still dispatch");
		check(
			"advisory-drift-warns",
			notifications.length > advisoryNotes && notifications.slice(advisoryNotes).some(([t]) => /changed after approval/.test(t)),
			JSON.stringify(notifications.slice(advisoryNotes).map(([t]) => t.slice(0, 60))),
		);
		// advisory re-arms on drift too (status back to pending), and a re-approval there
		// binds the doc exactly as in hard mode
		check("advisory-drift-rearms-gate", readPlan(id5).review.status === "pending", JSON.stringify(readPlan(id5).review));
		await commands.planreview.handler("approve", fakeCtx);
		check(
			"advisory-reapprove-binds-doc",
			readPlan(id5).review.status === "approved" && readPlan(id5).review.contentHash === gateDiskHash(id5) && (await gateDispatch("advisory re-approved")) === null,
			JSON.stringify(readPlan(id5).review),
		);
		await gateDone();
		fs.rmSync(gateCfg, { force: true });
	} finally {
		workerMod.runWorker = realRunWorker;
	}
}

// ---------------------------------------------------------------- changedFiles on a dirty baseline
// The bug this repo shipped with: the per-task delta was porcelain-path
// presence, so a task that rewrote a file which was ALREADY dirty reported
// `changed files: none` — and under "workers never commit" a dirty baseline is
// the normal state. Asserted end-to-end here (unit coverage of the delta itself
// is in guards.test.mjs §10): the dispatch result text and the plan record must
// both stay honest whether the task wrote something or nothing at all.
section("item5-changed-files-dirty-baseline");
{
	const workerMod5 = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "worker.ts"));
	const realRunWorker5 = workerMod5.runWorker;
	const cfg5 = path.join(scratchRepo, ".pi", "delegation.json");
	fs.writeFileSync(cfg5, JSON.stringify({ reviewGate: "off" }));
	const preDirty = path.join(scratchRepo, "item5-pre.txt");
	const byTask = path.join(scratchRepo, "item5-new.txt");
	fs.writeFileSync(preDirty, "pre-existing wip\n"); // dirty BEFORE the task
	const done5 = (text) => async () => ({
		exitCode: 0,
		finalText: `### Digest\n- ${text}\n## Summary\nx\n## Files Changed\nNone\n## Verification\nNone\n## Open Issues / Needs Decision\nNone`,
		turns: 1,
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		peakContextTokens: 100,
		failureReason: null,
		stderrTail: "",
	});
	const res5 = async (mission) => (await tools.dispatch_task.execute("ci5", { mission }, new AbortController().signal, () => {}, fakeCtx)).content[0].text;

	try {
		const start5 = await tools.start_plan.execute("ci5a", { goal: "Item 5 delta drill", outlook: ["D1", "D2"] }, new AbortController().signal, () => {}, fakeCtx);
		const id5 = start5.details.planId;
		// task 1: rewrites the pre-dirty file AND adds a new one
		workerMod5.runWorker = async () => {
			fs.writeFileSync(preDirty, "pre-existing wip\nrewritten by the task\n");
			fs.writeFileSync(byTask, "written by the task\n");
			return done5("wrote both")();
		};
		const text1 = await res5("rewrite the pre-dirty file, add a new one");
		const plan5 = readPlan(id5);
		const task1 = plan5.tasks[0];
		check(
			"item5-dirty-baseline-lists-rewritten-file",
			task1.changedFiles?.includes("item5-pre.txt") && task1.changedFiles?.includes("item5-new.txt"),
			JSON.stringify(task1.changedFiles),
		);
		check(
			"item5-result-text-names-rewritten-file",
			text1.includes("changed files:") && text1.includes("item5-pre.txt") && !/^changed files: none$/m.test(text1),
			text1.split("\n").find((l) => l.startsWith("changed files")) ?? "(no changed-files line)",
		);
		// git-derived landed line (tier A): ABOVE the digest, counts from git not from
		// the worker, and the pre-dirty path counted as unattributable rather than summed
		{
			const landedLine1 = text1.split("\n").find((l) => l.startsWith("landed:")) ?? "(no landed line)";
			const digestIdx = text1.split("\n").findIndex((l) => l.startsWith("Digest"));
			const landedIdx = text1.split("\n").findIndex((l) => l.startsWith("landed:"));
			check("item5-landed-line-above-digest", landedIdx >= 0 && digestIdx >= 0 && landedIdx < digestIdx, `landed@${landedIdx} digest@${digestIdx}`);
			check(
				"item5-landed-counts-are-git-derived",
				task1.landed?.added === 1 && task1.landed?.deleted === 0 && task1.landed?.files === 1 && task1.landed?.unattributable?.includes("item5-pre.txt"),
				`${JSON.stringify(task1.landed)} | ${landedLine1}`,
			);
			check("item5-landed-unattributable-labelled", /\(\+ \d+ files? unattributable: dirty at task start, no pre-image\)/.test(landedLine1), landedLine1);
		}
		check("item5-record-qualifies-baseline", (task1.preDirtyCount ?? 0) >= 1 && task1.changedFilesUnverified !== true, `preDirtyCount=${task1.preDirtyCount}`);

		// task 2: writes NOTHING while the tree stays dirty — this used to print the
		// same `changed files: none` as a genuinely clean no-op
		workerMod5.runWorker = done5("changed nothing");
		const text2 = await res5("change nothing");
		const plan5b = readPlan(id5);
		const task2 = plan5b.tasks[1];
		check(
			"item5-noop-does-not-claim-untouched-dirt",
			(task2.changedFiles?.length ?? 0) === 0 && (task2.preDirtyCount ?? 0) >= 2,
			JSON.stringify({ changedFiles: task2.changedFiles, preDirtyCount: task2.preDirtyCount }),
		);
		check(
			"item5-noop-result-text-is-honest",
			!/^changed files: none$/m.test(text2) && /changed files: none by this task \(\d+ path\(s\) were already dirty at task start/.test(text2),
			text2.split("\n").find((l) => l.startsWith("changed files")) ?? "(no changed-files line)",
		);
		check(
			"item5-noop-landed-nothing",
			/^landed: nothing \(\+0 −0\)$/m.test(text2) && (task2.landed?.files ?? -1) === 0 && (task2.landed?.added ?? -1) === 0,
			`${text2.split("\n").find((l) => l.startsWith("landed"))} | ${JSON.stringify(task2.landed)}`,
		);
		// final-report.md carries the same git-derived cluster on the task meta line
		{
			const planStore5 = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "plan-store.ts"));
			const frPath = path.join(planStore5.planDir(id5), "final-report.md");
			await tools.complete_plan.execute("ci5b", { summary: "Item 5 delta drill complete." }, new AbortController().signal, () => {}, fakeCtx);
			const fr = fs.readFileSync(frPath, "utf8");
			check(
				"item5-final-report-carries-landed",
				/landed \+1 −0 in 1 file \(\+ \d+ files? unattributable: dirty at task start\)/.test(fr),
				fr.split("\n").find((l) => l.includes("landed +")) ?? "(no landed meta in final-report)",
			);
		}
	} finally {
		workerMod5.runWorker = realRunWorker5;
		fs.rmSync(cfg5, { force: true });
		for (const f of [preDirty, byTask]) fs.rmSync(f, { force: true });
	}
}

// ---------------------------------------------------------------- T3 dispatch_scout
section("t3-dispatch-scout");
{
	const workerMod = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "worker.ts"));
	const planStore = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "plan-store.ts"));
	const realRunWorker = workerMod.runWorker;
	workerMod.runWorker = async () => ({
		exitCode: 0,
		finalText: "### Digest\n- scouted ok\n## Summary\nx\n## Files Changed\nNone\n## Verification\nNone\n## Open Issues / Needs Decision\nNone",
		turns: 5,
		usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
		peakContextTokens: 4200,
		failureReason: null,
		stderrTail: "",
	});
	let scoutErr = null;
	let scoutRes = null;
	try {
		scoutRes = await tools.dispatch_scout.execute("ts1", { mission: "Check how X is implemented", title: "Scout check" }, new AbortController().signal, () => {}, fakeCtx);
	} catch (e) {
		scoutErr = e.message;
	}
	check("scout-runs", scoutErr === null && scoutRes?.details?.status === "done", scoutErr ?? JSON.stringify(scoutRes?.details));
	const scoutText = scoutRes?.content?.[0]?.text ?? "";
	check("scout-result-shape", /scout t1 \[done\]/.test(scoutText) && scoutText.includes("- scouted ok") && /report: .*report\.md/.test(scoutText), scoutText.slice(0, 160));
	const sp = scoutRes?.details?.scratchPlan;
	const spj = sp ? readPlan(sp) : null;
	check("scout-scratch-terminal", !!spj && spj.status === "complete", JSON.stringify({ id: sp, status: spj?.status }));
	check("scout-scratch-not-recoverable", !planStore.listRecoverablePlans().some((p) => p.id === sp), JSON.stringify(planStore.listRecoverablePlans().map((p) => p.id)));
	const finalRep = sp ? fs.readFileSync(path.join(tmpHome, ".pi", "plans", sp, "final-report.md"), "utf8") : "";
	check("scout-final-report", finalRep.includes("Scout [done]"), finalRep.slice(0, 120));
	workerMod.runWorker = realRunWorker;
}

// ---------------------------------------------------------------- T9 scout operator surface
// Widget + notifications are CONDUCTOR-side state, so they are asserted through the harness's
// captured widget/notify records (the same channel t7's `resubmit-widget-pending` uses) — the
// stubbed worker is observed from inside, where the scout's widget line is provably live.
section("t9-scout-surface");
{
	const workerMod9 = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "worker.ts"));
	const real9 = workerMod9.runWorker;
	const ok9 = (title) => ({
		exitCode: 0,
		finalText: `### Digest\n- scouted: ${title}\n## Summary\nx\n## Files Changed\nNone\n## Verification\nNone\n## Open Issues / Needs Decision\nNone`,
		turns: 4,
		usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
		peakContextTokens: 4000,
		failureReason: null,
		stderrTail: "",
	});
	const surfRepo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-deleg-scout9-surf-"));
	const scoutRepo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-deleg-scout9-"));
	const otherRepo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-deleg-scout9-other-"));
	// the widget/notify scouts run in their OWN repo so their scratch plans cannot join the
	// recent-scouts list below (which is proven against hand-written plans only)
	const wCtx = {
		...fakeCtx,
		cwd: surfRepo,
		sessionManager: { getSessionFile: () => path.join(tmpHome, "sessions", "scout9-surf-session.jsonl"), buildContextEntries: () => [] },
	};
	for (const h of eventHandlers.session_start ?? []) await h({}, wCtx);
	const sCtx = {
		...fakeCtx,
		cwd: scoutRepo,
		sessionManager: { getSessionFile: () => path.join(tmpHome, "sessions", "scout9-session.jsonl"), buildContextEntries: () => [] },
	};
	for (const h of eventHandlers.session_start ?? []) await h({}, sCtx);

	// ---- no active plan: widget set while the scout runs, cleared after; start + finish notify
	let widgetInsideRun = null;
	workerMod9.runWorker = async () => {
		widgetInsideRun = widgetCalls.at(-1)?.[1] ?? null;
		return ok9("alive");
	};
	const w9 = widgetCalls.length;
	const n9 = notifications.length;
	const s1 = await tools.dispatch_scout.execute("ts9a", { mission: "Check X", title: "Surface probe" }, new AbortController().signal, () => {}, wCtx);
	check(
		"scout-widget-set-while-running",
		Array.isArray(widgetInsideRun) && /^⏳ scout Surface-probe — running \d+s/.test(widgetInsideRun[0] ?? ""),
		JSON.stringify(widgetInsideRun),
	);
	check("scout-widget-cleared-after", s1.details.status === "done" && widgetCalls.slice(w9).at(-1)?.[1] === undefined, JSON.stringify(widgetCalls.slice(w9).at(-1)));
	check(
		"scout-notifies-start",
		notifications.slice(n9).some(([t, l]) => l === "info" && t.startsWith('\u25b6 scout "Surface probe" started (cwd ') && t.includes(surfRepo)),
		JSON.stringify(notifications.slice(n9).map(([t, l]) => [l, t.slice(0, 50)])),
	);
	check(
		"scout-notifies-finish-done",
		notifications.slice(n9).some(([t, l]) => l === "info" && t.startsWith('\u2713 scout "Surface probe" done') && /report: .*report\.md$/.test(t)),
		JSON.stringify(notifications.slice(n9).map(([t, l]) => [l, t.slice(0, 50)])),
	);

	// ---- non-done finish → warning, and the scout still reports its scratch plan
	workerMod9.runWorker = async () => ({ ...ok9("dead"), exitCode: 137, failureReason: "crashed" });
	const n9b = notifications.length;
	const s2 = await tools.dispatch_scout.execute("ts9b", { mission: "Crash", title: "Crash probe" }, new AbortController().signal, () => {}, wCtx);
	check(
		"scout-notify-warning-on-not-done",
		s2.details.status !== "done" && notifications.slice(n9b).some(([t, l]) => l === "warning" && t.startsWith("Scout ") && t.includes(s2.details.scratchPlan)),
		JSON.stringify(notifications.slice(n9b).map(([t, l]) => [l, t.slice(0, 60)])),
	);
	check(
		"scout-finish-not-info-on-failure",
		!notifications.slice(n9b).some(([t, l]) => l === "info" && t.startsWith("\u2713 scout")),
		JSON.stringify(notifications.slice(n9b).map(([t, l]) => [l, t.slice(0, 40)])),
	);

	// ---- recent scouts: repo filter, cap, newest-first, corrupt plan.json, empty omission
	workerMod9.runWorker = async () => ok9("ok");
	const plansRoot = path.join(tmpHome, ".pi", "plans");
	const mkScoutPlan = (id, repo, createdAt, status) => {
		fs.mkdirSync(path.join(plansRoot, id), { recursive: true, mode: 0o700 });
		const report = path.join(plansRoot, id, "t1", "report.md");
		fs.mkdirSync(path.dirname(report), { recursive: true, mode: 0o700 });
		fs.writeFileSync(report, "### Digest\n- ok\n");
		fs.writeFileSync(
			path.join(plansRoot, id, "plan.json"),
			JSON.stringify(
				{
					id,
					version: 1,
					goal: `scout: probe ${id}`,
					repo,
					createdAt,
					updatedAt: createdAt,
					status: "complete",
					outlook: [],
					tasks: [{ id: "t1", title: `probe ${id}`, mission: "m", attachedReports: [], status, failureReason: null, reportPath: report }],
				},
				null,
				2,
			),
		);
		return report;
	};
	// 3 matching + 1 other-repo + 1 corrupt, written out of id/created order so order is proven
	const rA = mkScoutPlan("20260101-000003-c", scoutRepo, "2026-01-01T00:00:03.000Z", "done");
	mkScoutPlan("20260101-000001-a", scoutRepo, "2026-01-01T00:00:01.000Z", "done");
	mkScoutPlan("20260101-000002-b", scoutRepo, "2026-01-01T00:00:02.000Z", "failed");
	mkScoutPlan("20260101-000004-foreign", otherRepo, "2026-01-01T00:00:04.000Z", "done");
	fs.mkdirSync(path.join(plansRoot, "20260101-000005-corrupt"), { recursive: true });
	fs.writeFileSync(path.join(plansRoot, "20260101-000005-corrupt", "plan.json"), "{not json at all");
	// 3 more matching, so the repo holds 6 → the cap must bite
	for (const [i, id] of ["20260101-000006-d", "20260101-000007-e", "20260101-000008-f"].entries()) mkScoutPlan(id, scoutRepo, `2026-01-01T00:00:0${6 + i}.000Z`, "done");

	const p9 = await tools.start_plan.execute("ts9c", { goal: "Scout surface drill", outlook: ["A"] }, new AbortController().signal, () => {}, sCtx);
	const p9id = p9.details.planId;
	const st9 = await tools.plan_status.execute("ts9d", {}, new AbortController().signal, () => {}, sCtx);
	const st9text = st9.content[0].text;
	const scoutBlock =
		st9text
			.split("Recent scouts for this repo")[1]
			?.split("\n")
			.filter((l) => l.startsWith("  ")) ?? [];
	check(
		"recent-scouts-block-present-and-shaped",
		scoutBlock.length === 5 && scoutBlock.every((l) => /\s\[(done|failed)\] — report: \S+report\.md$/.test(l)),
		JSON.stringify(scoutBlock.map((l) => l.trim().slice(0, 40))),
	);
	check(
		"recent-scouts-caps-at-five-of-six",
		scoutBlock.length === 5 && !scoutBlock.some((l) => l.includes("20260101-000001-a")),
		`${scoutBlock.length} lines: ${scoutBlock.map((l) => l.trim().split(" ")[0]).join(",")}`,
	);
	check(
		"recent-scouts-newest-first",
		scoutBlock[0].includes("20260101-000008-f") &&
			scoutBlock[1].includes("20260101-000007-e") &&
			scoutBlock[2].includes("20260101-000006-d") &&
			scoutBlock[3].includes("20260101-000003-c"),
		scoutBlock.map((l) => l.trim().split(" ")[0]).join(","),
	);
	check("recent-scouts-filter-by-repo", !st9text.includes("20260101-000004-foreign"), st9text.split("Recent scouts")[1]?.slice(0, 200).replace(/\n/g, " | ") ?? "(no block)");
	check(
		"recent-scouts-skips-corrupt-plan-json",
		!st9text.includes("20260101-000005-corrupt") && st9text.includes(`Active plan: ${p9id}`),
		"plan_status returned its normal output despite an unparseable plan.json",
	);
	check("recent-scouts-line-carries-report-path", st9text.includes(rA), st9text.split("\n").find((l) => l.includes("20260101-000003-c")) ?? "(missing)");
	await tools.complete_plan.execute("ts9z", { summary: "surface drill host done" }, new AbortController().signal, () => {}, sCtx);

	// ---- empty case: a repo with no scouts gets NO block (no noise)
	const emptyRepo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-deleg-scout9-empty-"));
	const eCtx = {
		...fakeCtx,
		cwd: emptyRepo,
		sessionManager: { getSessionFile: () => path.join(tmpHome, "sessions", "scout9-empty-session.jsonl"), buildContextEntries: () => [] },
	};
	for (const h of eventHandlers.session_start ?? []) await h({}, eCtx);
	const eStart = await tools.start_plan.execute("ts9e", { goal: "No scouts here", outlook: ["A"] }, new AbortController().signal, () => {}, eCtx);
	const emptyPlanId = eStart.details.planId;
	const stEmpty = await tools.plan_status.execute("ts9f", {}, new AbortController().signal, () => {}, eCtx);
	check("recent-scouts-omitted-when-empty", !stEmpty.content[0].text.includes("Recent scouts for this repo"), stEmpty.content[0].text.slice(0, 120).replace(/\n/g, " | "));

	// ---- cross-repo scout must NOT copy into the active plan's artifacts, and must say so.
	// The active plan is the emptyRepo one (one active plan per session); the scout below runs
	// with cwd = scoutRepo. Before the fix the copy went in regardless of repo, so repo A's plan
	// ended up listing a probe of repo B it never asked for.
	workerMod9.runWorker = async () => ok9("cross");
	const sCross = await tools.dispatch_scout.execute("ts9g", { mission: "Probe the wrong repo", title: "Cross repo" }, new AbortController().signal, () => {}, sCtx);
	workerMod9.runWorker = real9;
	const crossText = sCross.content[0].text;
	check(
		"scout-artifact-copy-skipped-cross-repo",
		sCross.details.artifactCopy === undefined && /no artifact copy/.test(crossText) && /different repo/.test(crossText),
		crossText.split("\n").find((l) => l.startsWith("no artifact copy")) ?? crossText.split("\n").join(" | ").slice(0, 160),
	);
	const eArt = path.join(plansRoot, emptyPlanId, "artifacts");
	check(
		"scout-cross-repo-wrote-nothing-into-plan-artifacts",
		!(fs.existsSync(eArt) ? fs.readdirSync(eArt) : []).some((n) => n.startsWith("scout-")),
		fs.existsSync(eArt) ? fs.readdirSync(eArt).join(",") : "(no artifacts dir — as intended)",
	);
	// and the same scout under a plan of its OWN repo still copies (no over-correction)
	await tools.complete_plan.execute("ts9h", { summary: "empty host done" }, new AbortController().signal, () => {}, eCtx);
	await tools.start_plan.execute("ts9i", { goal: "Same repo host", outlook: ["A"] }, new AbortController().signal, () => {}, sCtx);
	workerMod9.runWorker = async () => ok9("same");
	const sSame = await tools.dispatch_scout.execute("ts9j", { mission: "Probe my own repo", title: "Same repo" }, new AbortController().signal, () => {}, sCtx);
	workerMod9.runWorker = real9;
	check(
		"scout-artifact-copy-still-works-same-repo",
		typeof sSame.details.artifactCopy === "string" && fs.existsSync(sSame.details.artifactCopy) && /artifact copy \(dir, active plan/.test(sSame.content[0].text),
		sSame.content[0].text.split("\n").find((l) => l.startsWith("artifact copy")) ?? "(no copy line)",
	);
	// widget hand-back: with a plan active the scout's line is replaced by the plan's own line
	// (not by nothing — the plan is still there), and completion clears the widget entirely
	check(
		"scout-widget-handed-back-to-plan",
		!(widgetCalls.at(-1)?.[1] ?? []).some((l) => l.startsWith("⏳ scout")) && (widgetCalls.at(-1)?.[1] ?? []).some((l) => l.startsWith("⏳")),
		JSON.stringify(widgetCalls.at(-1)?.[1]),
	);
	await tools.complete_plan.execute("ts9k", { summary: "scout surface drill" }, new AbortController().signal, () => {}, sCtx);
	check("scout-widget-cleared-on-complete", widgetCalls.at(-1)?.[1] === undefined, JSON.stringify(widgetCalls.at(-1)?.[1]));
}

// ---------------------------------------------------------------- T4 agile re-review + supersede
section("t4-agile-review");
{
	const plansDir = path.join(tmpHome, ".pi", "plans");
	const cfgFile = path.join(scratchRepo, ".pi", "delegation.json");
	// abort any leftover active plans (same surgery as the t2 section)
	for (const id of fs.existsSync(plansDir) ? fs.readdirSync(plansDir) : []) {
		const pj = path.join(plansDir, id, "plan.json");
		try {
			const p = JSON.parse(fs.readFileSync(pj, "utf8"));
			if (p.status === "active") {
				p.status = "aborted";
				fs.writeFileSync(pj, JSON.stringify(p, null, 2));
			}
		} catch {}
	}

	// ---- Tier 1 re-review modes (explicit default / always / never) ----
	fs.writeFileSync(cfgFile, JSON.stringify({ reviewGate: "hard" })); // reviewReReview defaults to "explicit"
	const resA = await tools.start_plan.execute("t4a", { goal: "Tier 1 drill", outlook: ["A1"] }, new AbortController().signal, () => {}, fakeCtx);
	const planA = resA.details.planId;
	await commands.planreview.handler("approve", fakeCtx);
	let pjA = readPlan(planA);
	check("t4-approved-baseline", pjA.review.status === "approved", JSON.stringify(pjA.review));
	await tools.set_outlook.execute("t4b", { titles: ["A1b"] }, new AbortController().signal, () => {}, fakeCtx);
	pjA = readPlan(planA);
	check("t4-explicit-no-rereview", pjA.review.status === "approved", JSON.stringify(pjA.review));
	await tools.set_outlook.execute("t4c", { titles: ["A1c"], reReview: true }, new AbortController().signal, () => {}, fakeCtx);
	pjA = readPlan(planA);
	check("t4-explicit-rereview-pending", pjA.review.status === "pending" && !!pjA.review.contentHash, JSON.stringify(pjA.review));
	fs.writeFileSync(cfgFile, JSON.stringify({ reviewGate: "hard", reviewReReview: "always" }));
	await commands.planreview.handler("approve", fakeCtx);
	await tools.set_outlook.execute("t4d", { titles: ["A1d"] }, new AbortController().signal, () => {}, fakeCtx);
	pjA = readPlan(planA);
	check("t4-always-rereview", pjA.review.status === "pending", JSON.stringify(pjA.review));
	fs.writeFileSync(cfgFile, JSON.stringify({ reviewGate: "hard", reviewReReview: "never" }));
	await commands.planreview.handler("approve", fakeCtx);
	const resT4e = await tools.set_outlook.execute("t4e", { titles: ["A1e"], reReview: true }, new AbortController().signal, () => {}, fakeCtx);
	check("t4-never-ignored-note", /reReview ignored/.test(resT4e.content[0].text), resT4e.content[0].text.slice(-120));
	pjA = readPlan(planA);
	check("t4-never-stays-approved", pjA.review.status === "approved", JSON.stringify(pjA.review));
	await tools.complete_plan.execute("t4f", { summary: "Tier 1 drill done." }, new AbortController().signal, () => {}, fakeCtx);

	// ---- Tier 2 supersede ----
	fs.writeFileSync(cfgFile, JSON.stringify({ reviewGate: "hard" }));
	const resB = await tools.start_plan.execute("t4g", { goal: "Tier 2 drill", outlook: ["B1"] }, new AbortController().signal, () => {}, fakeCtx);
	const planB = resB.details.planId;
	let supErr = null;
	try {
		await tools.complete_plan.execute("t4h", { summary: "Attempted; infeasible.", superseded: true }, new AbortController().signal, () => {}, fakeCtx);
	} catch (e) {
		supErr = e.message;
	}
	check("t4-supersede-requires-reason", /requires reason/.test(supErr ?? ""), supErr ?? "no throw");
	const resB2 = await tools.complete_plan.execute(
		"t4i",
		{
			summary: "Did X; the Y pathway is infeasible because Z; carry over the W findings.",
			superseded: true,
			reason: "Y pathway infeasible (evidence in t1 report)",
			successorPlanFile: "local/next.md",
		},
		new AbortController().signal,
		() => {},
		fakeCtx,
	);
	const pjB = readPlan(planB);
	check("t4-superseded-status", pjB.status === "superseded", pjB.status);
	check(
		"t4-superseded-by",
		pjB.supersededBy === "local/next.md" && pjB.supersededReason === "Y pathway infeasible (evidence in t1 report)",
		JSON.stringify({ sb: pjB.supersededBy, sr: pjB.supersededReason }),
	);
	const frB = fs.readFileSync(path.join(plansDir, planB, "final-report.md"), "utf8");
	check("t4-superseded-report-section", frB.includes("## Superseded — Y pathway infeasible") && frB.includes("Successor plan file: local/next.md"), frB.slice(0, 260));
	check("t4-supersede-result-hint", /start_plan\(planFile=local\/next\.md\)/.test(resB2.content[0].text), resB2.content[0].text.slice(0, 240));
}

// ------------------------------------------------- intent reaches the human
section("outlook-intent-reaches-reviewer");
{
	// The gate's whole premise is that a human reads the plan doc. A pre-drafted mission
	// that only ever lived in plan.json was invisible there, so the reviewer approved
	// titles while the intent sat unread.
	const intentCtx = {
		...fakeCtx,
		sessionManager: {
			getSessionFile: () => path.join(tmpHome, "sessions", "intent-session.jsonl"),
			buildContextEntries: () => [],
		},
	};
	for (const h of eventHandlers.session_start ?? []) await h({}, intentCtx);
	const intentRes = await tools.start_plan.execute(
		"tintent",
		{
			goal: "Intent reaches the reviewer",
			outlook: [
				{ title: "Bare title from a lazy caller" },
				{
					title: "Item with intent",
					profile: "balanced",
					detail: "Why this task exists at all.",
					mission: `Read a.txt.\nAppend line 2.\nAcceptance: wc -l says 2 and the reviewer can see this step before approving.`,
				},
			],
		},
		new AbortController().signal,
		() => {},
		intentCtx,
	);
	const intentPlanId = intentRes.details.planId;
	const doc = fs.readFileSync(path.join(scratchRepo, readPlan(intentPlanId).review.file), "utf8");
	check(
		"intent-doc-shows-detail",
		doc.includes("  - Why this task exists at all."),
		doc
			.split("\n")
			.filter((l) => l.includes("Why this"))
			.join(" | "),
	);
	check(
		"intent-doc-shows-mission",
		doc.includes("  - mission: Read a.txt. Append line 2. Acceptance: wc -l says 2 and the reviewer can see this step before approving."),
		doc
			.split("\n")
			.filter((l) => l.includes("mission:"))
			.join(" | ")
			.slice(0, 120),
	);
	check(
		"intent-bare-string-normalized-not-dropped",
		JSON.stringify(readPlan(intentPlanId).outlook[0]) === JSON.stringify({ title: "Bare title from a lazy caller" }),
		JSON.stringify(readPlan(intentPlanId).outlook[0]),
	);
	check(
		"intent-echo-admits-title-only",
		intentRes.content[0].text.includes("1. Bare title from a lazy caller (title only)"),
		intentRes.content[0].text.split("\n").find((l) => l.includes("lazy")) ?? "(missing)",
	);
	await tools.complete_plan.execute("tintentc", { summary: "intent check done" }, new AbortController().signal, () => {}, intentCtx);
}

// ------------------------------------------- cumulative artifact + verify convention
section("cumulative-and-verify");
{
	const workerMod = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/worker.ts"));
	const planStore = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "plan-store.ts"));
	const { buildFinalReport, planDir } = planStore;
	const realRunWorker = workerMod.runWorker;
	const usage = { input: 200, output: 80, cacheRead: 10, cacheWrite: 5 };
	const ok = (text) => ({
		exitCode: 0,
		finalText: `### Digest\n- ${text}\n## Summary\nx\n## Files Changed\nNone\n## Verification\nNone\n## Open Issues / Needs Decision\nNone`,
		turns: 3,
		usage,
		peakContextTokens: 5000,
		failureReason: null,
		stderrTail: "",
	});
	const cRepo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-deleg-cum-"));
	const cgit = (args) => execSync(`git ${args}`, { cwd: cRepo, stdio: ["ignore", "pipe", "ignore"] });
	cgit("init -q -b main");
	cgit("config user.email t@t");
	cgit("config user.name t");
	fs.writeFileSync(path.join(cRepo, "tracked.txt"), "original\n");
	fs.writeFileSync(path.join(cRepo, ".gitignore"), "ignored.log\n");
	cgit("add -A");
	cgit("commit -qm init");
	// a DIRTY BASELINE before the first task — the normal state under "workers never commit"
	fs.writeFileSync(path.join(cRepo, "tracked.txt"), "original\npre-existing dirt\n");

	const cCtx = {
		...fakeCtx,
		cwd: cRepo,
		sessionManager: {
			getSessionFile: () => path.join(tmpHome, "sessions", "cum-session.jsonl"),
			buildContextEntries: () => [],
		},
	};
	for (const h of eventHandlers.session_start ?? []) await h({}, cCtx);
	const cStart = await tools.start_plan.execute(
		"tcum",
		{ goal: "Cumulative artifact", outlook: [{ title: "One" }, { title: "Two" }] },
		new AbortController().signal,
		() => {},
		cCtx,
	);
	const cPlanId = cStart.details.planId;

	// task 1: edits a tracked file
	workerMod.runWorker = async () => {
		fs.writeFileSync(path.join(cRepo, "tracked.txt"), "original\npre-existing dirt\nfrom task one\n");
		return ok("touched tracked.txt");
	};
	await tools.dispatch_task.execute("tcum1", { mission: "edit tracked.txt", title: "One" }, new AbortController().signal, () => {}, cCtx);
	const diff1 = fs.readFileSync(path.join(planDir(cPlanId), "cumulative.diff"), "utf8");
	const stat1 = fs.readFileSync(path.join(planDir(cPlanId), "cumulative.stat.txt"), "utf8");
	check(
		"cumulative-written-after-first-task",
		diff1.includes("from task one") && diff1.includes("pre-existing dirt") && stat1.includes("tracked.txt") && /^baseline: [0-9a-f]{40} /m.test(stat1),
		`${diff1.replace(/\n/g, " | ").slice(0, 90)} :: ${stat1.split("\n")[1]}`,
	);

	// task 2: adds a new (untracked) file — the artifact is CUMULATIVE: both edits in one file
	workerMod.runWorker = async () => {
		fs.writeFileSync(path.join(cRepo, "new-from-two.txt"), "from task two\n");
		fs.writeFileSync(path.join(cRepo, "ignored.log"), "must never appear\n");
		return ok("added new-from-two.txt");
	};
	const cRes2 = await tools.dispatch_task.execute("tcum2", { mission: "add a new file", title: "Two" }, new AbortController().signal, () => {}, cCtx);
	const diff2 = fs.readFileSync(path.join(planDir(cPlanId), "cumulative.diff"), "utf8");
	const stat2 = fs.readFileSync(path.join(planDir(cPlanId), "cumulative.stat.txt"), "utf8");
	check(
		"cumulative-is-cumulative-across-tasks",
		diff2.includes("from task one") && stat2.includes("new-from-two.txt") && stat2.includes("## untracked paths"),
		`${diff2.includes("from task one")} / ${stat2.includes("new-from-two.txt")}`,
	);
	check(
		"cumulative-gitignored-and-result-pointer",
		!diff2.includes("must never appear") && !stat2.includes("must never appear") && cRes2.content[0].text.includes("cumulative.diff"),
		cRes2.content[0].text.split("\n").find((l) => l.includes("cumulative")) ?? "(no pointer line)",
	);

	// TRUNCATION DISCLOSURE (verifier t12-L1): a capped cumulative.diff must name which
	// changed paths the elision ate — a half-delta artifact read as complete is worse than
	// none. Direct call with a deliberately tiny cap (the 1 MiB default is what keeps real
	// plans uncut; only the disclosure logic is under test here). Re-calling
	// writeCumulativeArtifacts rewrites both artifacts, which nothing below re-reads.
	{
		const indexModCum = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "index.ts"));
		fs.writeFileSync(path.join(cRepo, "m_big.txt"), Array.from({ length: 60 }, (_, i) => `big line ${i} padded padded padded padded padded`).join("\n") + "\n");
		fs.writeFileSync(path.join(cRepo, "z_last.txt"), Array.from({ length: 12 }, (_, i) => `z tail line ${i} padded out long enough`).join("\n") + "\n");
		cgit("add -A");
		const cumPlan = planStore.loadPlan(cPlanId);
		const cumPath = indexModCum.writeCumulativeArtifacts(cumPlan, cumPlan.tasks[cumPlan.tasks.length - 1], { gitRecord: true, cumulativeDiffCapBytes: 800 });
		const statT = fs.readFileSync(path.join(planDir(cPlanId), "cumulative.stat.txt"), "utf8");
		const diffT = fs.readFileSync(path.join(planDir(cPlanId), "cumulative.diff"), "utf8");
		check(
			"cumulative-truncated-stat-names-elided-paths",
			!!cumPath &&
				Buffer.byteLength(diffT, "utf8") <= 800 &&
				/TRUNCATED/.test(statT) &&
				statT.includes("z_last.txt — covered by cumulative.diff: NO") &&
				statT.includes("m_big.txt — covered by cumulative.diff: yes"),
			statT
				.split("\n")
				.filter((l) => l.includes("covered by"))
				.join(" | ")
				.slice(0, 220),
		);
		check(
			"cumulative-truncated-stat-says-verify-against-git",
			/verify against `git diff /.test(statT),
			statT.split("\n").find((l) => l.startsWith("When anything")) ?? "(no guidance line)",
		);
	}

	// verify convention: recorded, refused for unknown ids, and rendered everywhere
	const cVer = await tools.dispatch_task.execute(
		"tcum3",
		{ mission: "verify task one: run the gate, do not fix", title: "Verify one", verifies: "t1" },
		new AbortController().signal,
		() => {},
		cCtx,
	);
	const cTasks = planStore.loadPlan(cPlanId).tasks;
	check("verify-records-field", cTasks[2].verifies === "t1" && cTasks[1].verifies === undefined, JSON.stringify(cTasks.map((t) => [t.id, t.verifies])));
	check("verify-result-says-what-it-is", cVer.content[0].text.includes("verifies: t1"), cVer.content[0].text.split("\n").find((l) => l.includes("verifies")) ?? "(none)");
	const cTasks2 = planStore.loadPlan(cPlanId).tasks.length;
	let verifyErr = "";
	try {
		await tools.dispatch_task.execute("tcum4", { mission: "bogus verifies", verifies: "t99" }, new AbortController().signal, () => {}, cCtx);
	} catch (e) {
		verifyErr = e instanceof Error ? e.message : String(e);
	}
	check(
		"verify-unknown-id-rejects-before-creating",
		/no task in this plan/.test(verifyErr) && planStore.loadPlan(cPlanId).tasks.length === cTasks2,
		`${verifyErr.slice(0, 70)} / tasks=${planStore.loadPlan(cPlanId).tasks.length}`,
	);
	const cPs = await tools.plan_status.execute("tcumps", {}, new AbortController().signal, () => {}, cCtx);
	check(
		"verify-renders-in-plan-status",
		cPs.content[0].text.includes("verifies t1") && ui.planSummaryText(planStore.loadPlan(cPlanId)).includes("verified by t3"),
		`${cPs.content[0].text.split("\n").find((l) => l.includes("t3"))} / ${ui
			.planSummaryText(planStore.loadPlan(cPlanId))
			.split("\n")
			.find((l) => l.includes("verified by"))}`,
	);
	const cFinal = buildFinalReport(planStore.loadPlan(cPlanId), "cumulative + verify check");
	check(
		"verify-and-artifact-in-final-report",
		cFinal.includes("t1 ✓") && cFinal.includes("verified by t3") && cFinal.includes("verifies t1") && cFinal.includes("cumulative.diff"),
		cFinal
			.split("\n")
			.filter((l) => l.includes("verified by") || l.includes("cumulative"))
			.join(" | ")
			.slice(0, 140),
	);

	await tools.complete_plan.execute("tcumc", { summary: "cumulative + verify" }, new AbortController().signal, () => {}, cCtx);
	workerMod.runWorker = realRunWorker;
	fs.rmSync(cRepo, { recursive: true, force: true });
}

// ---------------------------------------------- artifacts dir (durable worker output)
section("plan-artifacts");
{
	const workerModA = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/worker.ts"));
	const planStoreA = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "plan-store.ts"));
	const promptsA = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "prompts.ts"));
	const realWorkerA = workerModA.runWorker;
	const usageA = { input: 100, output: 40, cacheRead: 0, cacheWrite: 0 };
	const okA = (text) => ({
		exitCode: 0,
		finalText: `### Digest\n- ${text}\n## Summary\nx\n## Files Changed\nNone\n## Verification\nNone\n## Open Issues / Needs Decision\nNone`,
		turns: 2,
		usage: usageA,
		peakContextTokens: 3000,
		failureReason: null,
		stderrTail: "",
	});
	const aRepo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-deleg-art-"));
	fs.mkdirSync(path.join(aRepo, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(aRepo, ".pi", "delegation.json"), JSON.stringify({ reviewGate: "off" }));
	const aCtx = {
		...fakeCtx,
		cwd: aRepo,
		sessionManager: { getSessionFile: () => path.join(tmpHome, "sessions", "art-session.jsonl"), buildContextEntries: () => [] },
	};
	for (const h of eventHandlers.session_start ?? []) await h({}, aCtx);
	try {
		// WORKER_REQUIREMENTS: /tmp must no longer be the only place a temp file may go
		const reqLine = promptsA.WORKER_REQUIREMENTS.find((l) => l.includes("/tmp")) ?? "";
		check(
			"requirements-distinguish-durable-from-scratch",
			/artifact/i.test(reqLine) && /durable/i.test(reqLine) && !/\(temp files go in \/tmp\)/.test(reqLine),
			reqLine.slice(0, 160),
		);
		// single source still holds: the same bullet is in the system protocol AND the mission
		const reqText = promptsA.WORKER_REQUIREMENTS.join("\n");
		check(
			"requirements-artifact-line-single-sourced",
			promptsA.workerProtocol({ contextBudgetTokens: 131072, reportCapBytes: 8192 }).includes(reqText) &&
				promptsA.buildMissionPrompt({ taskId: "t1", title: "T", mission: "m" }).includes(reqText),
			"both renderings must carry the bullet verbatim",
		);
		// buildMissionPrompt renders the artifact dir when the caller supplies one, and
		// omitting it stays valid (back-compat for callers/tests that pass no such field)
		const withAdir = promptsA.buildMissionPrompt({
			taskId: "t1",
			title: "T",
			mission: "m",
			planContext: { planDocPath: "/p/plan.md", artifactDir: "/home/x/.pi/plans/p1/artifacts/t1" },
		});
		const withoutAdir = promptsA.buildMissionPrompt({ taskId: "t1", title: "T", mission: "m", planContext: { planDocPath: "/p/plan.md" } });
		check(
			"mission-artifact-dir-labelled-durable",
			withAdir.includes("Artifact dir: /home/x/.pi/plans/p1/artifacts/t1") && /durable/i.test(withAdir.split("Artifact dir:")[1].split("\n")[0]),
			withAdir.split("\n").find((l) => l.startsWith("Artifact dir:")) ?? "(no artifact-dir line)",
		);
		check("mission-artifact-dir-optional", withoutAdir.includes("Plan of record:") && !withoutAdir.includes("Artifact dir:"), "omitting artifactDir must not change the block");

		const aStart = await tools.start_plan.execute(
			"tart1",
			{ goal: "Artifact dir drill", outlook: [{ title: "Writes" }, { title: "Silent" }] },
			new AbortController().signal,
			() => {},
			aCtx,
		);
		const aId = aStart.details.planId;
		// task 1: the mission names the artifact dir, and the worker writes into it
		let capturedMission = "";
		workerModA.runWorker = async (opts) => {
			capturedMission = opts.missionPrompt ?? "";
			fs.writeFileSync(path.join(planStoreA.artifactDir(aId, "t1"), "findings.md"), "1234567890\n");
			return okA("wrote an artifact");
		};
		const aRes1 = await tools.dispatch_task.execute("tart1a", { mission: "write a durable finding", title: "Writes" }, new AbortController().signal, () => {}, aCtx);
		const aText1 = aRes1.content[0].text;
		const aDir1 = planStoreA.artifactDir(aId, "t1");
		check("artifact-dir-exists-per-task", fs.existsSync(aDir1) && fs.statSync(aDir1).isDirectory(), aDir1);
		check(
			"mission-names-artifact-dir-abs-path",
			capturedMission.includes(`Artifact dir: ${aDir1}`),
			capturedMission.split("\n").find((l) => l.startsWith("Artifact dir:")) ?? "(missing)",
		);
		check(
			"dispatch-result-lists-artifact",
			/^[ \t]*artifacts: /m.test(aText1) && aText1.includes("findings.md") && /findings\.md \(11 B\)/.test(aText1),
			aText1.split("\n").find((l) => l.startsWith("artifacts:")) ?? "(no artifacts line)",
		);
		// task 2 writes NOTHING → the case that must stay silent (no new line, no noise)
		workerModA.runWorker = async () => okA("wrote nothing");
		const aRes2 = await tools.dispatch_task.execute("tart1b", { mission: "change nothing", title: "Silent" }, new AbortController().signal, () => {}, aCtx);
		const aText2 = aRes2.content[0].text;
		check(
			"dispatch-result-silent-on-empty-artifacts",
			fs.existsSync(planStoreA.artifactDir(aId, "t2")) && !/artifacts:/m.test(aText2),
			aText2
				.split("\n")
				.filter((l) => l.startsWith("artifacts:"))
				.join(" | ") || "(silent, as intended)",
		);
		// a scout with an ACTIVE plan leaves a copy in the plan's artifacts dir — the WHOLE
		// scratch artifact dir, not just report.md: the mission tells the scout its artifact
		// dir is durable, and this copy is what makes that true under an active plan. The stub
		// writes into the dir NAMED IN ITS OWN MISSION, so the test also proves the named dir
		// is the collected dir.
		let scoutDbg = "";
		workerModA.runWorker = async (opts) => {
			const mm = opts.missionPrompt ?? "";
			const adirMatch = /Artifact dir: (\S+)/.exec(mm);
			if (adirMatch) {
				fs.mkdirSync(adirMatch[1], { recursive: true });
				fs.writeFileSync(path.join(adirMatch[1], "scout-findings.md"), "durable scout output\n");
			}
			scoutDbg = `adir=${adirMatch ? adirMatch[1] : "NONE"} hasMISSION=${mm.includes("MISSION")} keys=${Object.keys(opts).join(",")}`;
			return okA("scouted the repo");
		};
		const aScout = await tools.dispatch_scout.execute("tarts1", { mission: "Audit the repo layout", title: "Layout audit: repo" }, new AbortController().signal, () => {}, aCtx);
		const aScoutText = aScout.content[0].text;
		const scoutRoot = path.join(planStoreA.planDir(aId), "artifacts");
		const copyDir1 = typeof aScout.details.artifactCopy === "string" ? aScout.details.artifactCopy : "";
		check(
			"scout-copied-into-active-plan-artifacts",
			copyDir1.startsWith(scoutRoot) &&
				/^scout-1-Layout-audit-repo-\d{8}-\d{6}/.test(path.basename(copyDir1)) &&
				fs.existsSync(path.join(copyDir1, "report.md")) &&
				aScoutText.includes("artifact copy") &&
				/report: .*report\.md/.test(aScoutText),
			`${aScoutText.split("\n").find((l) => l.startsWith("artifact copy")) ?? "(no copy line)"}`,
		);
		check(
			"scout-copy-carries-whole-artifact-dir-not-just-report",
			fs.existsSync(path.join(copyDir1, "scout-findings.md")) && fs.readFileSync(path.join(copyDir1, "scout-findings.md"), "utf8").includes("durable scout output"),
			`${fs.existsSync(copyDir1) ? fs.readdirSync(copyDir1).join(",") : "(no copy dir)"} :: ${scoutDbg.slice(0, 160)}`,
		);
		check(
			"scout-artifacts-parent-and-scout-dir-0700",
			(fs.statSync(scoutRoot).mode & 0o777) === 0o700 && (fs.statSync(copyDir1).mode & 0o777) === 0o700,
			`parent 0${(fs.statSync(scoutRoot).mode & 0o777).toString(8)} dir 0${(fs.statSync(copyDir1).mode & 0o777).toString(8)}`,
		);
		// second scout → n increments (and a non-alnum-heavy slug stays inside 40 chars);
		// the scratch-plan-id suffix makes the name collision-proof, so the slug cap is now
		// checked on the slug SEGMENT, not the whole dir name
		const aScout2 = await tools.dispatch_scout.execute(
			"tarts2",
			{ mission: "Probe X", title: "!!! weird /// title ??? that is very long indeed" },
			new AbortController().signal,
			() => {},
			aCtx,
		);
		const scoutDirs = fs
			.readdirSync(scoutRoot)
			.filter((n) => n.startsWith("scout-"))
			.sort();
		check(
			"scout-copy-numbered-and-slug-capped",
			scoutDirs.length === 2 &&
				scoutDirs[1].startsWith("scout-2-") &&
				scoutDirs[1].includes("weird-title-that-is-very-long-indeed".slice(0, 40)) &&
				/^scout-2-.{1,40}-\d{8}-\d{6}/.test(scoutDirs[1]) &&
				aScout2.content[0].text.includes(scoutDirs[1]),
			JSON.stringify(scoutDirs),
		);
		// collision-proof: DELETE a copy and re-dispatch — `n` repeats, but the scratch-plan-id
		// suffix keeps the dir distinct (this is exactly the reuse a bare counter cannot survive)
		fs.rmSync(path.join(scoutRoot, scoutDirs[1]), { recursive: true, force: true });
		const aScout2b = await tools.dispatch_scout.execute(
			"tarts2b",
			{ mission: "Probe X again", title: "!!! weird /// title ??? that is very long indeed" },
			new AbortController().signal,
			() => {},
			aCtx,
		);
		const scoutDirsB = fs
			.readdirSync(scoutRoot)
			.filter((n) => n.startsWith("scout-"))
			.sort();
		check(
			"scout-copy-name-collision-proof-after-delete",
			scoutDirsB.length === 2 &&
				scoutDirsB.some((n) => n.startsWith("scout-2-") && n !== scoutDirs[1]) &&
				typeof aScout2b.details.artifactCopy === "string" &&
				fs.existsSync(aScout2b.details.artifactCopy),
			JSON.stringify({ before: scoutDirs[1], after: scoutDirsB }),
		);
		workerModA.runWorker = async () => okA("scouted the repo");
		// final report: ## Artifacts lists the non-empty task dir + the scout copies
		const aFinal = planStoreA.buildFinalReport(planStoreA.loadPlan(aId), "artifact drill");
		const artSection = aFinal.split("## Artifacts")[1]?.split("\n")[1] ?? "";
		check(
			"final-report-artifacts-section",
			aFinal.includes("## Artifacts") &&
				aFinal.includes(`\`${aDir1}\` (t1)`) &&
				aFinal.includes("findings.md") &&
				aFinal.includes("scout-1-Layout-audit-repo") &&
				!aFinal.includes(`\`${planStoreA.artifactDir(aId, "t2")}\` (t2)`),
			(aFinal.split("## Artifacts")[1] ?? "").slice(0, 200).replace(/\n/g, " | "),
		);
		check("final-report-artifacts-says-not-in-diff", /NOT part of `cumulative\.diff`/.test(artSection) || /NOT part of `cumulative\.diff`/.test(aFinal), artSection.slice(0, 120));
		await tools.complete_plan.execute("tart1c", { summary: "artifact drill" }, new AbortController().signal, () => {}, aCtx);
		// NO active plan → scout behaves exactly as before: no copy, no copy line
		const aScout3 = await tools.dispatch_scout.execute("tarts3", { mission: "No plan here", title: "Orphan scout" }, new AbortController().signal, () => {}, aCtx);
		check(
			"scout-without-active-plan-unchanged",
			!aScout3.content[0].text.includes("artifact copy") && aScout3.details.artifactCopy === undefined && /report: .*report\.md/.test(aScout3.content[0].text),
			aScout3.content[0].text.split("\n").join(" | ").slice(0, 160),
		);
		// a plan with nothing durable → "None."
		const emptyPlan = planStoreA.createPlan("empty artifacts", aRepo, []);
		const aEmpty = planStoreA.buildFinalReport(emptyPlan, "empty");
		check("final-report-artifacts-none", /## Artifacts\nNone\./.test(aEmpty), (aEmpty.split("## Artifacts")[1] ?? "").slice(0, 60).replace(/\n/g, " | "));
		// listing cap: >20 entries → at most 20 named + a `… N more` marker, never contents
		for (let i = 0; i < 25; i++) fs.writeFileSync(path.join(aDir1, `f${String(i).padStart(2, "0")}.txt`), "x");
		const listing = planStoreA.listDirListing(aDir1);
		const listed = planStoreA.formatDirListing(listing);
		check(
			"artifact-listing-capped-at-20",
			listing.total === 26 && listing.entries.length === 20 && /… 6 more$/.test(listed) && !listed.includes("x\n") && !listed.includes("findings"),
			listed.slice(-60),
		);
	} finally {
		workerModA.runWorker = realWorkerA;
		fs.rmSync(aRepo, { recursive: true, force: true });
	}
}

// -------------------------------------- ergonomics: pre-dispatch drift, version churn
section("ergonomics-drift-and-version");
{
	const reviewMod = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/review.ts"));
	const cfgFile = path.join(scratchRepo, ".pi", "delegation.json");
	fs.writeFileSync(cfgFile, JSON.stringify({ reviewGate: "hard" }));
	const docPathOf = (id) => path.join(scratchRepo, readPlan(id).review.file);

	const dStart = await tools.start_plan.execute("tdrift", { goal: "Drift visible early", outlook: ["Step one"] }, new AbortController().signal, () => {}, fakeCtx);
	const dId = dStart.details.planId;
	check(
		"drift-render-says-ids-are-editorial",
		reviewMod.renderPlanReviewMarkdown(readPlan(dId), { now: "t" }).includes("assigned in **dispatch order**"),
		"doc must state the numbering rule",
	);
	await commands.planreview.handler("approve", fakeCtx);
	check("drift-approved-before-edit", readPlan(dId).review.status === "approved", JSON.stringify(readPlan(dId).review.status));
	const psClean = await tools.plan_status.execute("tdrift-ps1", {}, new AbortController().signal, () => {}, fakeCtx);
	check(
		"drift-clean-status",
		psClean.content[0].text.includes("review: ✓ approved, doc unchanged"),
		psClean.content[0].text.split("\n").find((l) => l.includes("review:")) ?? "(no review line)",
	);

	fs.appendFileSync(docPathOf(dId), "\nEdited after approval, on purpose.\n");
	const psDrift = await tools.plan_status.execute("tdrift-ps2", {}, new AbortController().signal, () => {}, fakeCtx);
	check(
		"drift-shown-in-plan-status-before-dispatch",
		psDrift.content[0].text.includes("⚠ DOC DRIFTED") && psDrift.content[0].text.includes("/planreview approve"),
		psDrift.content[0].text.split("\n").find((l) => l.includes("review:")) ?? "(no review line)",
	);
	check("drift-status-does-not-mutate", readPlan(dId).review.status === "approved", "plan_status must warn, not re-arm");
	const psDrift2 = await tools.plan_status.execute("tdrift-ps3", {}, new AbortController().signal, () => {}, fakeCtx);
	check("drift-status-is-repeatable", psDrift2.content[0].text.includes("⚠ DOC DRIFTED"), "a read-only check must stay stable across calls");
	let driftBlock = "";
	try {
		await tools.dispatch_task.execute("tdrift-d", { mission: "should be blocked by drift" }, new AbortController().signal, () => {}, fakeCtx);
	} catch (e) {
		driftBlock = e instanceof Error ? e.message : String(e);
	}
	check(
		"drift-still-blocks-at-dispatch",
		/changed after approval/.test(driftBlock) && readPlan(dId).review.status === "pending",
		`${driftBlock.slice(0, 60)} / ${readPlan(dId).review.status}`,
	);
	const psAfter = await tools.plan_status.execute("tdrift-ps4", {}, new AbortController().signal, () => {}, fakeCtx);
	check("pending-status-says-blocked", psAfter.content[0].text.includes("⏸ pending"), psAfter.content[0].text.split("\n").find((l) => l.includes("review:")) ?? "(none)");

	// unreadable doc: status must say it cannot verify — and the plan-dir mirror must NOT
	// rescue it (strict reader: the doc of record is the only file the gate ever reads).
	fs.rmSync(docPathOf(dId), { force: true });
	await commands.planreview.handler("approve", fakeCtx).catch(() => {});
	fs.appendFileSync(docPathOf(dId), "# x\n");
	await commands.planreview.handler("approve", fakeCtx);
	const mirrorBeforeDelete = fs.readFileSync(path.join(tmpHome, ".pi", "plans", dId, "plan.md"), "utf8");
	fs.rmSync(docPathOf(dId));
	check(
		"drift-mirror-still-present",
		mirrorBeforeDelete.length > 0 && fs.existsSync(path.join(tmpHome, ".pi", "plans", dId, "plan.md")),
		"mirror must survive for the next check to be meaningful",
	);
	const psUnreadable = await tools.plan_status.execute("tdrift-ps5", {}, new AbortController().signal, () => {}, fakeCtx);
	check(
		"unreadable-doc-status-is-honest",
		psUnreadable.content[0].text.includes("NOT READABLE") && !psUnreadable.content[0].text.includes("DOC DRIFTED"),
		psUnreadable.content[0].text.split("\n").find((l) => l.includes("review:")) ?? "(none)",
	);
	// and the gate agrees with the status view rather than riding the mirror
	let mirrorBlock = "";
	try {
		await tools.dispatch_task.execute("tdrift-mirror", { mission: "must not ride the mirror" }, new AbortController().signal, () => {}, fakeCtx);
	} catch (e) {
		mirrorBlock = e instanceof Error ? e.message : String(e);
	}
	check(
		"dispatch-refuses-when-only-the-mirror-exists",
		/readable|not found|doc/i.test(mirrorBlock) && readPlan(dId).review.status === "pending",
		`${mirrorBlock.slice(0, 70)} / ${readPlan(dId).review.status}`,
	);
	await tools.complete_plan.execute("tdrift-c", { summary: "drift status checks" }, new AbortController().signal, () => {}, fakeCtx);

	// cosmetic version churn: an identical set_outlook must not move the version, a real
	// change (or a reorder) must
	const vStart = await tools.start_plan.execute(
		"tver",
		{
			goal: "Version churn",
			outlook: [
				{ title: "A", detail: "d" },
				{ title: "B", profile: "fast" },
			],
		},
		new AbortController().signal,
		() => {},
		fakeCtx,
	);
	const vId = vStart.details.planId;
	const v0 = readPlan(vId).version;
	await tools.set_outlook.execute(
		"tver1",
		{
			titles: [
				{ title: "A", detail: "d" },
				{ title: "B", profile: "fast" },
			],
		},
		new AbortController().signal,
		() => {},
		fakeCtx,
	);
	check("version-stable-on-identical-outlook", readPlan(vId).version === v0, `v${v0} → v${readPlan(vId).version}`);
	await tools.set_outlook.execute(
		"tver2",
		{
			titles: [
				{ title: "B", profile: "fast" },
				{ title: "A", detail: "d" },
			],
		},
		new AbortController().signal,
		() => {},
		fakeCtx,
	);
	check("version-bumps-on-reorder", readPlan(vId).version === v0 + 1, `→ v${readPlan(vId).version} (order is meaning here)`);
	await tools.set_outlook.execute(
		"tver3",
		{
			titles: [
				{ title: "A", detail: "d" },
				{ title: "B", profile: "fast" },
			],
		},
		new AbortController().signal,
		() => {},
		fakeCtx,
	);
	check("version-bumps-on-real-change", readPlan(vId).version === v0 + 2, `→ v${readPlan(vId).version}`);
	await tools.complete_plan.execute("tver-c", { summary: "version churn checks" }, new AbortController().signal, () => {}, fakeCtx);
	fs.rmSync(cfgFile, { force: true });
}

// ------------------------------------------------- drift CLASSIFICATION + re-arm notification
//
// The classification describes a drift; it never decides one. The headline check here is
// `drift-decision-identical-with-and-without-baseline`: two plans, the same post-approval
// edit, one with its persisted approved bytes stripped (the state of a plan approved by an
// older version) — both must block, with the same verdict and the same instruction, one of
// them just without the detail clause. Plus: the human is told AT the re-arm (notify +
// widget), not when the conductor reports a rejected dispatch.
section("drift-classification-and-rearm-notify");
{
	const wmod = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/worker.ts"));
	const realWorker = wmod.runWorker;
	const store = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/plan-store.ts"));
	const cfgFile = path.join(scratchRepo, ".pi", "delegation.json");
	fs.writeFileSync(cfgFile, JSON.stringify({ reviewGate: "hard" }));
	const clsCalls = [];
	// how many worker spawns the section itself asked for (a blocked dispatch must add none)
	let spawnsAllowed = 0;
	wmod.runWorker = async (opts) => {
		clsCalls.push(opts?.mission ?? "");
		return {
			exitCode: 0,
			finalText: "### Digest\n- cls ok\n## Summary\nx\n## Files Changed\nNone\n## Verification\nNone\n## Open Issues / Needs Decision\nNone",
			turns: 1,
			usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
			peakContextTokens: 100,
			failureReason: null,
			stderrTail: "",
		};
	};
	let cseq = 0;
	const clsPlan = async (goal, extra = {}) =>
		(await tools.start_plan.execute(`tcls${cseq++}`, { goal, outlook: ["Step one"], ...extra }, new AbortController().signal, () => {}, fakeCtx)).details.planId;
	const clsDoc = (id) => path.join(scratchRepo, readPlan(id).review.file);
	const clsBaseline = (id) => store.approvedDocPath(id);
	const clsDispatch = async (mission) => {
		try {
			await tools.dispatch_task.execute(`tcls-d${cseq++}`, { mission }, new AbortController().signal, () => {}, fakeCtx);
			return null;
		} catch (e) {
			return e instanceof Error ? e.message : String(e);
		}
	};
	const clsReviewLine = async () =>
		(await tools.plan_status.execute(`tcls-s${cseq++}`, {}, new AbortController().signal, () => {}, fakeCtx)).content[0].text.split("\n").find((l) => l.includes("review:")) ?? "";
	const APPENDIX = "\n## Appendix\n\nAdjudication: t1 landed clean, no follow-up.\n";
	const appendAppendix = (id) => fs.appendFileSync(clsDoc(id), APPENDIX);
	const rearmNotices = (since) => notifications.slice(since).filter(([t, l]) => l === "warning" && /Review gate re-armed/.test(t));
	const lastWidget = (since) =>
		widgetCalls
			.slice(since)
			.map(([, c]) => (c ?? []).join(" "))
			.at(-1) ?? "";

	try {
		// ---- the baseline lands in the plan dir at approval, and is not the doc of record
		const id = await clsPlan("Classification drill");
		await commands.planreview.handler("approve", fakeCtx);
		const p1 = readPlan(id);
		check(
			"baseline-recorded-at-approval",
			typeof p1.review.approvedBytesPath === "string" && p1.review.approvedBytesPath === clsBaseline(id) && fs.existsSync(clsBaseline(id)),
			JSON.stringify(p1.review.approvedBytesPath ?? null),
		);
		check("baseline-holds-the-approved-bytes", fs.readFileSync(clsBaseline(id), "utf8") === fs.readFileSync(clsDoc(id), "utf8"), "the baseline is the bytes the human approved");
		check(
			"baseline-is-not-the-worker-mirror",
			clsBaseline(id) !== path.join(tmpHome, ".pi", "plans", id, "plan.md") && fs.existsSync(path.join(tmpHome, ".pi", "plans", id, "plan.md")),
			"approved-doc.md is its own file; the worker mirror stays the worker mirror",
		);

		// ---- appendix-only drift: still a hard block, and the message says what changed
		appendAppendix(id);
		const lineDrift = await clsReviewLine();
		check(
			"classify-plan-status-quotes-the-appendix",
			lineDrift.includes("⚠ DOC DRIFTED") && lineDrift.includes('"## Appendix"') && lineDrift.includes("no change under") && lineDrift.includes("/planreview approve"),
			lineDrift,
		);
		const notesBefore = notifications.length;
		const widgetsBefore = widgetCalls.length;
		const clsErr = await clsDispatch("appendix-only drift");
		check(
			"classify-block-message-carries-the-classification",
			/dispatch_task blocked.*changed after approval/.test(clsErr ?? "") &&
				/What changed: \+\d+\/\u22120 lines; new "## Appendix" only/.test(clsErr ?? "") &&
				/re-approve the changed doc/.test(clsErr ?? "") &&
				/read it first/.test(clsErr ?? "") &&
				/\/planreview approve/.test(clsErr ?? ""),
			clsErr ?? "no throw",
		);
		check(
			"classify-appendix-still-blocks-and-rearms",
			readPlan(id).review.status === "pending" && readPlan(id).review.approvedAt === undefined && clsCalls.length === spawnsAllowed,
			`${readPlan(id).review.status} workerCalls=${clsCalls.length}`,
		);
		const driftNotices = rearmNotices(notesBefore);
		check(
			"rearm-notify-fires-at-drift",
			driftNotices.length === 1 &&
				/changed after approval/.test(driftNotices[0][0]) &&
				/new "## Appendix" only/.test(driftNotices[0][0]) &&
				/\/planreview approve/.test(driftNotices[0][0]),
			JSON.stringify(notifications.slice(notesBefore).map(([t, l]) => [l, t.slice(0, 50)])),
		);
		check(
			"rearm-widget-stops-claiming-approved",
			lastWidget(widgetsBefore).includes("⏸ review pending") && !lastWidget(widgetsBefore).includes("review ✓"),
			lastWidget(widgetsBefore),
		);
		check("rearm-clears-the-baseline", readPlan(id).review.approvedBytesPath === undefined && !fs.existsSync(clsBaseline(id)), JSON.stringify(readPlan(id).review));

		// re-approval binds the new bytes AND records a baseline for them
		await commands.planreview.handler("approve", fakeCtx);
		check(
			"reapproval-records-a-baseline-for-the-new-bytes",
			readPlan(id).review.approvedBytesPath === clsBaseline(id) && fs.readFileSync(clsBaseline(id), "utf8") === fs.readFileSync(clsDoc(id), "utf8"),
			JSON.stringify(readPlan(id).review.approvedBytesPath ?? null),
		);
		check("dispatch-allowed-after-classified-drift-reapprove", (await clsDispatch("re-approved")) === null, "classification must not add a second block");
		spawnsAllowed = clsCalls.length;
		await tools.complete_plan.execute("tcls-e1", { summary: "classification drill" }, new AbortController().signal, () => {}, fakeCtx);

		// ---- THE invariant: the verdict is identical with and without a baseline.
		// Two plans, the SAME goal, the SAME post-approval edit, dispatched one at a time (the
		// gate always acts on the session's active plan). B's plan.json has its
		// approvedBytesPath removed — exactly the state of a plan approved by an older version.
		// Both must be blocked, both must re-arm, and their messages must be byte-identical once
		// the classification clause (and the plan id) is masked out: the classification can add
		// information, never authority.
		{
			const mask = (s) =>
				s
					.replace(/\d{8}-\d{6}-[a-z0-9-]+/g, "<id>")
					.replace(/\(+.*?\)+(?=: dispatch will re-arm)/, "(<detail>)")
					.replace(/What changed: .*?\. The human must/, "What changed: <detail>. The human must");
			const idA = await clsPlan("Baseline identity");
			await commands.planreview.handler("approve", fakeCtx);
			appendAppendix(idA);
			const lineA = await clsReviewLine();
			const errA = await clsDispatch("with baseline");
			const afterA = readPlan(idA).review;
			await commands.planreview.handler("approve", fakeCtx);
			await tools.complete_plan.execute("tcls-eA", { summary: "identity A" }, new AbortController().signal, () => {}, fakeCtx);

			const idB = await clsPlan("Baseline identity");
			await commands.planreview.handler("approve", fakeCtx);
			appendAppendix(idB);
			{
				const pj = store.planJsonPath(idB);
				const raw = JSON.parse(fs.readFileSync(pj, "utf8"));
				delete raw.review.approvedBytesPath;
				fs.writeFileSync(pj, JSON.stringify(raw, null, 2));
			}
			check(
				"baseline-stripped-from-b",
				readPlan(idB).review.approvedBytesPath === undefined && !!readPlan(idB).review.contentHash,
				JSON.stringify(readPlan(idB).review.approvedBytesPath ?? null),
			);
			const lineB = await clsReviewLine();
			const errB = await clsDispatch("no baseline");
			const afterB = readPlan(idB).review;

			check(
				"identity-pairs-edit-identical",
				fs.readFileSync(clsDoc(idA), "utf8").endsWith(APPENDIX) && fs.readFileSync(clsDoc(idB), "utf8").endsWith(APPENDIX),
				"both docs must have received the same appended appendix block for this to prove anything",
			);
			check(
				"no-baseline-still-blocks",
				/dispatch_task blocked.*changed after approval/.test(errB ?? "") && afterB.status === "pending" && afterB.approvedAt === undefined && clsCalls.length === spawnsAllowed,
				errB ?? "no throw",
			);
			check("no-baseline-says-no-detail", /What changed: no detail available \(approved bytes not recorded\)\./.test(errB ?? ""), errB ?? "no throw");
			check(
				"with-baseline-blocks-and-says-what-changed",
				/dispatch_task blocked.*changed after approval/.test(errA ?? "") &&
					/What changed: \+\d+\/\u22120 lines; new "## Appendix" only/.test(errA ?? "") &&
					afterA.status === "pending" &&
					afterA.approvedAt === undefined,
				`${errA?.slice(0, 90)} / ${afterA.status}`,
			);
			const mA = mask(errA ?? "");
			const mB = mask(errB ?? "");
			let k = 0;
			while (k < mA.length && k < mB.length && mA[k] === mB[k]) k++;
			check(
				"drift-decision-identical-with-and-without-baseline",
				mA === mB &&
					afterA.status === afterB.status &&
					/^[0-9a-f]{64}$/.test(String(afterA.contentHash)) &&
					/^[0-9a-f]{64}$/.test(String(afterB.contentHash)) &&
					clsCalls.length === spawnsAllowed,
				`first diff @${k}: A[…${mA.slice(Math.max(0, k - 40), k + 40)}…] B[…${mB.slice(Math.max(0, k - 40), k + 40)}…]`,
			);
			check(
				"plan-status-drift-line-identical-modulo-detail",
				mask(lineA) === mask(lineB) && lineA.includes("DOC DRIFTED") && !lineB.includes('"## Appendix"') && lineB.includes("no detail available"),
				`A=${lineA.slice(0, 90)} | B=${lineB.slice(0, 90)}`,
			);
			await commands.planreview.handler("approve", fakeCtx);
			await tools.complete_plan.execute("tcls-eB", { summary: "identity B" }, new AbortController().signal, () => {}, fakeCtx);
		}

		// ---- the two other re-arm paths notify too
		await clsPlan("Rearm notify paths");
		await commands.planreview.handler("approve", fakeCtx);
		const resubmitNotes = notifications.length;
		const resubmitWidgets = widgetCalls.length;
		await commands.planreview.handler("resubmit", fakeCtx);
		check(
			"resubmit-notifies-human",
			rearmNotices(resubmitNotes).length === 1 && /re-hashed/.test(rearmNotices(resubmitNotes)[0][0]) && /doc content unchanged/.test(rearmNotices(resubmitNotes)[0][0]),
			JSON.stringify(notifications.slice(resubmitNotes).map(([t, l]) => [l, t.slice(0, 60)])),
		);
		check("resubmit-widget-pending", lastWidget(resubmitWidgets).includes("⏸ review pending"), lastWidget(resubmitWidgets));
		await commands.planreview.handler("approve", fakeCtx);
		const outlookNotes = notifications.length;
		await tools.set_outlook.execute("tcls-o1", { titles: ["Step one", "Step two"], reReview: true }, new AbortController().signal, () => {}, fakeCtx);
		check(
			"set-outlook-rereview-notifies-human",
			rearmNotices(outlookNotes).length === 1 && /\u23f8 Review gate re-armed/.test(rearmNotices(outlookNotes)[0][0]),
			JSON.stringify(notifications.slice(outlookNotes).map(([t, l]) => [l, t.slice(0, 60)])),
		);
		await commands.planreview.handler("approve", fakeCtx);
		await tools.complete_plan.execute("tcls-e2", { summary: "rearm notify" }, new AbortController().signal, () => {}, fakeCtx);

		// ---- size guard: an over-cap doc records no baseline, and still blocks on drift
		{
			const bigRel = "big-plan-doc.md";
			const filler = `## Filler\n\n${"filler line for the persisted-bytes size guard\n".repeat(12000)}`;
			fs.writeFileSync(path.join(scratchRepo, bigRel), `# Big doc\n\n## Steps\n\n- [ ] One\n\n${filler}\n`);
			check(
				"oversize-doc-is-over-cap",
				Buffer.byteLength(fs.readFileSync(path.join(scratchRepo, bigRel), "utf8"), "utf8") > 262144,
				`${Buffer.byteLength(fs.readFileSync(path.join(scratchRepo, bigRel), "utf8"), "utf8")} bytes`,
			);
			const idBig = await clsPlan("", { goal: "Big doc", planFile: bigRel });
			await commands.planreview.handler("approve", fakeCtx);
			check(
				"over-cap-approval-records-no-baseline",
				readPlan(idBig).review.approvedBytesPath === undefined && !fs.existsSync(clsBaseline(idBig)),
				JSON.stringify(readPlan(idBig).review.approvedBytesPath ?? null),
			);
			fs.appendFileSync(clsDoc(idBig), "\nAn over-cap doc still drifts.\n");
			const errBig = await clsDispatch("over-cap drift");
			check(
				"over-cap-drift-still-blocks-without-detail",
				/dispatch_task blocked.*changed after approval/.test(errBig ?? "") &&
					/What changed: no detail available \(approved bytes not recorded\)\./.test(errBig ?? "") &&
					readPlan(idBig).review.status === "pending" &&
					clsCalls.length === spawnsAllowed,
				errBig ?? "no throw",
			);
			await commands.planreview.handler("approve", fakeCtx);
			await tools.complete_plan.execute("tcls-e3", { summary: "size guard" }, new AbortController().signal, () => {}, fakeCtx);
		}

		// ---- the stored approved bytes CANNOT satisfy the gate (classification data only)
		{
			const idM = await clsPlan("Baseline is not the doc");
			await commands.planreview.handler("approve", fakeCtx);
			const baselineBefore = fs.existsSync(clsBaseline(idM));
			fs.rmSync(clsDoc(idM));
			check(
				"unreadable-baseline-still-on-disk",
				baselineBefore && fs.existsSync(clsBaseline(idM)),
				"the approved-bytes copy exists — if it could satisfy the gate, everything after this would pass for the wrong reason",
			);
			const lineUnreadable = await clsReviewLine();
			check(
				"unreadable-with-baseline-still-says-not-readable",
				lineUnreadable.includes("NOT READABLE") && !lineUnreadable.includes("DOC DRIFTED") && !/\+\d+\/\u2212\d+ lines/.test(lineUnreadable),
				lineUnreadable,
			);
			const approvedAtBefore = readPlan(idM).review.approvedAt;
			const refuseNotes = notifications.length;
			await commands.planreview.handler("approve", fakeCtx);
			const afterRefusal = readPlan(idM).review;
			check(
				"baseline-does-not-rescue-approval",
				afterRefusal.approvedAt === approvedAtBefore && fs.existsSync(clsBaseline(idM)) && !fs.existsSync(clsDoc(idM)),
				`${JSON.stringify(afterRefusal.approvedAt ?? null)} vs ${JSON.stringify(approvedAtBefore ?? null)}; baseline still on disk: ${fs.existsSync(clsBaseline(idM))}`,
			);
			check(
				"unreadable-doc-still-refuses-reapproval",
				notifications.slice(refuseNotes).some(([t, l]) => l === "warning" && /not readable on disk/.test(t) && t.includes(readPlan(idM).review.file)),
				JSON.stringify(notifications.slice(refuseNotes).map(([t, l]) => [l, t.slice(0, 60)])),
			);
			const errM = await clsDispatch("must not read the baseline");
			check(
				"baseline-does-not-rescue-dispatch",
				/not readable on disk/.test(errM ?? "") && readPlan(idM).review.status === "pending" && clsCalls.length === spawnsAllowed,
				errM ?? "no throw",
			);
			await tools.complete_plan.execute("tcls-e4", { summary: "baseline is not the doc" }, new AbortController().signal, () => {}, fakeCtx);
		}
	} finally {
		wmod.runWorker = realWorker;
		fs.rmSync(cfgFile, { force: true });
	}
}

// ------------------------------------------------- mid-task steering end-to-end
section("steer-while-running");
{
	const workerMod = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/worker.ts"));
	const realRunWorker = workerMod.runWorker;
	const usage = { input: 200, output: 80, cacheRead: 10, cacheWrite: 5 };
	const settle = async (fn, ms = 4000) => {
		const t0 = Date.now();
		for (;;) {
			if (fn()) return true;
			if (Date.now() - t0 > ms) return false;
			await new Promise((r) => setTimeout(r, 10));
		}
	};
	let release;
	const gate = new Promise((r) => {
		release = r;
	});
	let activeGate = gate; // the stub awaits whatever gate is current, so a second run can hang too
	let captured = null; // what the real executor contract hands us: (text, source) => bool
	const fakeSends = [];
	// The stub mimics runWorker's contract: register a steering sender, stay live until
	// released (activeGate), and hand back what was injected. The second run gets its own
	// gate so the channel is live while both taskId variants are exercised.
	workerMod.runWorker = async (o) => {
		o.onSteerable?.((text, source) => {
			captured = { text, source };
			fakeSends.push(captured);
			return true;
		});
		await activeGate;
		o.onSteerable?.(null);
		return {
			exitCode: 0,
			finalText: "### Digest\n- steered ok\n## Summary\nx\n## Files Changed\nNone\n## Verification\nNone\n## Open Issues / Needs Decision\nNone",
			turns: 4,
			usage,
			peakContextTokens: 4000,
			// a cap-stop that DID write its handoff: exercises the measured-window surface
			// (handoffLabel) on the result line and the task record, alongside steering
			failureReason: "max_turns",
			handoffMs: 12_345,
			stderrTail: "",
			steerings: [{ at: new Date().toISOString(), source: "conductor", text: captured.text, turnAtSend: 2 }],
		};
	};

	const sCtx = {
		...fakeCtx,
		sessionManager: {
			getSessionFile: () => path.join(tmpHome, "sessions", "steer-session.jsonl"),
			buildContextEntries: () => [],
		},
	};
	for (const h of eventHandlers.session_start ?? []) await h({}, sCtx);
	const sStart = await tools.start_plan.execute("tsteer", { goal: "Steer while running", outlook: ["Long task"] }, new AbortController().signal, () => {}, sCtx);
	const sId = sStart.details.planId;

	// refusing when nothing runs must be explicit, not silent
	let preErr = "";
	try {
		await tools.steer_worker.execute("tsteer0", { message: "too early" }, new AbortController().signal, () => {}, sCtx);
	} catch (e) {
		preErr = e instanceof Error ? e.message : String(e);
	}
	check("steer-refuses-when-idle", /no running task/.test(preErr), preErr.slice(0, 80));

	const dispatchP = tools.dispatch_task.execute("tsteer1", { mission: "long task", title: "Long" }, new AbortController().signal, () => {}, sCtx);
	await settle(() => readPlan(sId).tasks[0]?.status === "running");
	const sRes = await tools.steer_worker.execute("tsteer2", { message: "the overlay suite is flaky, do not trust its green" }, new AbortController().signal, () => {}, sCtx);
	check(
		"steer-delivered-to-running-worker",
		fakeSends.length === 1 && fakeSends[0].source === "conductor" && fakeSends[0].text.includes("do not trust its green"),
		JSON.stringify(fakeSends),
	);
	check(
		"steer-result-explains-what-arrives",
		sRes.content[0].text.includes("Injected into t1") && sRes.content[0].text.includes("[conductor note, turn N]") && sRes.details.delivered === true,
		sRes.content[0].text.split("\n")[0],
	);
	check(
		"steer-empty-refused",
		await tools.steer_worker
			.execute("tsteer3", { message: "   " }, new AbortController().signal, () => {}, sCtx)
			.then(
				() => "no-throw",
				(e) => /empty/.test(e.message),
			),
		"empty message must not be delivered",
	);
	check("steer-does-not-cancel-the-run", readPlan(sId).tasks[0].status === "running", readPlan(sId).tasks[0].status);

	release();
	const doneRes = await dispatchP;
	check("steer-survives-to-completion", doneRes.details.task?.status === "done" || /done/.test(doneRes.content[0].text), doneRes.content[0].text.split("\n")[0]);
	check(
		"steer-landed-in-the-task-record",
		readPlan(sId).tasks[0].steerings?.length === 1 && readPlan(sId).tasks[0].steerings[0].source === "conductor" && readPlan(sId).tasks[0].steerings[0].turnAtSend === 2,
		JSON.stringify(readPlan(sId).tasks[0].steerings),
	);
	// the measured handoff window reaches the task record, the result line, and the report file
	check("steer-run-carries-handoff-ms", readPlan(sId).tasks[0].handoffMs === 12_345, String(readPlan(sId).tasks[0].handoffMs));
	check(
		"handoff-window-renders-in-the-result",
		doneRes.content[0].text.includes("handoff report after 12.3s"),
		doneRes.content[0].text.split("\n").find((l) => l.includes("handoff")) ?? "(no handoff line)",
	);
	// and the report heads with the steering record, ABOVE the worker's own text (§7.5)
	const steerReport = fs.readFileSync(readPlan(sId).tasks[0].reportPath, "utf8");
	check(
		"report-heads-with-the-steering-record",
		steerReport.startsWith("> **Executor note — mid-task steering:**") &&
			steerReport.includes("conductor@turn 2") &&
			steerReport.includes("do not trust its green") &&
			steerReport.indexOf("Executor note") < steerReport.indexOf("### Digest"),
		`${steerReport.split("\n")[0].slice(0, 110)}…`,
	);
	const sPs = await tools.plan_status.execute("tsteerps", {}, new AbortController().signal, () => {}, sCtx);
	check("steer-shown-in-plan-status", sPs.content[0].text.includes("steered ×1"), sPs.content[0].text.split("\n").find((l) => l.includes("t1")) ?? "(no line)");

	// channel revoked at run end → a later steer cannot reach a dead worker
	let postErr = "";
	try {
		await tools.steer_worker.execute("tsteer4", { message: "too late" }, new AbortController().signal, () => {}, sCtx);
	} catch (e) {
		postErr = e instanceof Error ? e.message : String(e);
	}
	check("steer-refuses-after-run-end", /no running task/.test(postErr), postErr.slice(0, 80));

	// a taskId that does not name the live task rejects instead of touching something else
	// (the already-resolved gate keeps this second run short — the steering under test is
	// identical whether the stub hangs or not)
	// a taskId that does not name the live task rejects instead of touching something else.
	// The second run hangs on its own gate so its channel is live for both calls below.
	let release2;
	activeGate = new Promise((r) => {
		release2 = r;
	});
	const sDispatch2 = tools.dispatch_task.execute("tsteer5", { mission: "long task 2", title: "Long 2" }, new AbortController().signal, () => {}, sCtx);
	await settle(() => readPlan(sId).tasks[1]?.status === "running");
	check(
		"steer-taskid-mismatch-rejects",
		await tools.steer_worker
			.execute("tsteer6", { message: "wrong addressee", taskId: "t1" }, new AbortController().signal, () => {}, sCtx)
			.then(
				() => "no-throw",
				(e) => /is not the running task/.test(e.message) && fakeSends.length === 1,
			),
		"mismatched taskId must reject without delivering",
	);
	const sRes2 = await tools.steer_worker.execute("tsteer7", { message: "right addressee", taskId: "t2" }, new AbortController().signal, () => {}, sCtx);
	check(
		"steer-taskid-match-delivers",
		fakeSends.length === 2 && fakeSends[1].text === "right addressee" && /Injected into t2/.test(sRes2.content[0].text),
		JSON.stringify(fakeSends),
	);
	release2();
	await sDispatch2;
	check(
		"steer-second-task-record-independent",
		readPlan(sId).tasks[1].steerings?.[0]?.text === "right addressee" && readPlan(sId).tasks[0].steerings?.[0]?.text === "the overlay suite is flaky, do not trust its green",
		JSON.stringify(readPlan(sId).tasks.map((t) => t.steerings?.[0]?.text)),
	);
	await tools.complete_plan.execute("tsteerc", { summary: "steering checks" }, new AbortController().signal, () => {}, sCtx);
	workerMod.runWorker = realRunWorker;
}

// ---------------------------------------------------------------- resume back-link + outlook→task map
section("Resume back-link + outlook map");
//
// (a) a resume sets `resumedFrom` on the successor and back-patches `resumedBy` onto the
// predecessor, and BOTH survive a plan.json reload (the executor's disk-fresh merge write is the
// only thing that can persist the predecessor's new field); (b) the completion warning stops
// counting a cleanly-resumed thread twice and never undercounts when the successor also died or
// the back-link dangles; (c) the Outlook → tasks map renders exact / nearest / unmapped and names
// an unconsumed outlook item; (d) an OLD plan.json without the fields loads unchanged.
{
	const workerModL = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/worker.ts"));
	const planStoreL = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/plan-store.ts"));
	const realRunWorkerL = workerModL.runWorker;
	const okWorker = async () => ({
		exitCode: 0,
		finalText: "### Digest\n- link ok\n## Summary\nx\n## Files Changed\nNone\n## Verification\nNone\n## Open Issues / Needs Decision\nNone",
		turns: 1,
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
		peakContextTokens: 100,
		failureReason: null,
		stderrTail: "",
	});
	workerModL.runWorker = okWorker;
	const sig = new AbortController().signal;
	const rlCtx = {
		...fakeCtx,
		sessionManager: {
			getSessionFile: () => path.join(tmpHome, "sessions", "resume-link-session.jsonl"),
			buildContextEntries: () => [],
		},
	};
	for (const h of eventHandlers.session_start ?? []) await h({}, rlCtx);
	const rlPj = (id) => path.join(tmpHome, ".pi", "plans", id, "plan.json");
	const writePlan = (id, mut) => {
		const p = readPlan(id);
		mut(p);
		fs.writeFileSync(rlPj(id), JSON.stringify(p, null, 2) + "\n");
	};

	const rlStart = await tools.start_plan.execute("rl1", { goal: "resume back-link drill", outlook: ["Outlook one", "Outlook two"] }, sig, () => {}, rlCtx);
	const rlId = rlStart.details.planId;
	await tools.dispatch_task.execute("rl2", { mission: "first mission", title: "Outlook one" }, sig, () => {}, rlCtx); // t1 done
	// kill t1 on disk so the resume is legal (the stub worker always succeeds)
	writePlan(rlId, (p) => {
		p.tasks[0].status = "failed";
		p.tasks[0].failureReason = "max_turns";
	});
	await tools.dispatch_task.execute("rl3", { mission: "resume of t1", title: "Outlook one resumed", resumeTaskId: "t1" }, sig, () => {}, rlCtx); // t2 done

	// (a) both halves of the link, from disk (raw JSON) and through the normalizing loader
	const rlDisk = readPlan(rlId);
	check(
		"resume-backlink-on-disk",
		rlDisk.tasks[1].resumedFrom === "t1" && rlDisk.tasks[0].resumedBy === "t2",
		JSON.stringify(rlDisk.tasks.map((t) => [t.id, t.status, t.resumedFrom, t.resumedBy])),
	);
	const rlLoaded = planStoreL.loadPlan(rlId);
	check(
		"resume-backlink-loader-roundtrip",
		rlLoaded.tasks[1].resumedFrom === "t1" && rlLoaded.tasks[0].resumedBy === "t2",
		JSON.stringify(rlLoaded?.tasks?.map((t) => [t.id, t.resumedFrom, t.resumedBy])),
	);
	// the merged write, not just the snapshot: the successor's push and the predecessor's
	// back-patch are ONE disk write, so a plan.json re-read shows both
	check(
		"resume-predecessor-status-untouched",
		rlLoaded.tasks[0].status === "failed" && rlLoaded.tasks[1].status === "done",
		`${rlLoaded.tasks[0].status}/${rlLoaded.tasks[1].status}`,
	);

	// (b) the link renders on the not-done row and the counts line splits the thread
	const rlPs = await tools.plan_status.execute("rl4", {}, sig, () => {}, rlCtx);
	const rlPsText = rlPs.content[0].text;
	const rlT1Line = rlPsText.split("\n").find((l) => l.startsWith("  t1 ")) ?? "";
	check("plan-status-row-shows-resumed-by", rlT1Line.includes("→ resumed by t2"), rlT1Line.slice(0, 160));
	const rlT2Line = rlPsText.split("\n").find((l) => l.startsWith("  t2 ")) ?? "";
	check("plan-status-row-shows-resumes", rlT2Line.includes("resumes t1"), rlT2Line.slice(0, 160));
	const rlCounts = rlPsText.split("\n").find((l) => l.startsWith("tasks:")) ?? "";
	check("plan-status-counts-closed-by-resume", rlCounts.includes("0 genuinely open") && rlCounts.includes("1 closed by resume (t1→t2)"), rlCounts);

	// (c) Outlook → tasks: exact (t1), nearest (t2), unconsumed item; an unmapped task later
	const rlMap = rlPsText.slice(rlPsText.indexOf("Outlook → tasks:"));
	check("plan-status-outlook-map-exact", /\bt1 Outlook one$/m.test(rlMap), rlMap.split("\n").slice(0, 4).join(" | ").slice(0, 200));
	check("plan-status-outlook-map-nearest", /\bt2 Outlook one \(nearest match\?\)/m.test(rlMap), rlMap.split("\n").slice(0, 4).join(" | ").slice(0, 200));
	check("plan-status-outlook-map-unconsumed", /— Outlook two \(no task yet\)/m.test(rlMap), rlMap.split("\n").slice(0, 6).join(" | ").slice(0, 240));

	// the /plan text summary renders the link too
	const rlSum = ui.planSummaryText(rlLoaded, null);
	check("plan-summary-row-shows-resumed-by", rlSum.includes("→ resumed by t2"), rlSum.split("\n").find((l) => l.includes("t1 ")) ?? "");

	// (b2) completion warning: nothing open, one thread closed by resume
	const rlDone = await tools.complete_plan.execute("rl5", { summary: "resume chain drill" }, sig, () => {}, rlCtx);
	check(
		"complete-warn-closed-by-resume",
		rlDone.content[0].text.includes("0 task(s) genuinely open; 1 closed by resume (t1→t2)") && !rlDone.content[0].text.includes("ended in a non-done state"),
		rlDone.content[0].text.split("\n")[2] ?? rlDone.content[0].text,
	);
	check("complete-details-split", rlDone.details.notDone === 1 && rlDone.details.openTasks === 0 && rlDone.details.closedByResume === 1, JSON.stringify(rlDone.details));
	// the final report renders the link AND the map
	const rlFinal = fs.readFileSync(rlDone.details.finalReport, "utf8");
	const rlT1Meta =
		rlFinal
			.split("### t1")[1]
			?.split("\n")
			.find((l) => l.startsWith("_")) ?? "";
	check("final-report-resumed-by", rlT1Meta.includes("→ resumed by t2"), rlT1Meta.slice(0, 200));
	check(
		"final-report-outlook-map",
		rlFinal.includes("## Outlook → tasks") && rlFinal.includes("t1 Outlook one") && rlFinal.includes("— Outlook two (no task yet)"),
		rlFinal.split("## Outlook → tasks")[1]?.split("\n").slice(1, 6).join(" | ").slice(0, 200),
	);

	// (b3) NEVER UNDERCOUNT: a chain whose successor also died → 1 genuinely open + 1 closed.
	// Hand-written plans here (the counting is what is under test, not the executor).
	const rlCtx2 = {
		...fakeCtx,
		sessionManager: { getSessionFile: () => path.join(tmpHome, "sessions", "resume-link-session2.jsonl"), buildContextEntries: () => [] },
	};
	for (const h of eventHandlers.session_start ?? []) await h({}, rlCtx2);
	const chainStart = await tools.start_plan.execute("rl6", { goal: "resume counting", outlook: ["Chain work"] }, sig, () => {}, rlCtx2);
	const chainId = chainStart.details.planId;
	const T = (id, status, extra = {}) => ({ id, title: `Task ${id}`, mission: "m", attachedReports: [], status, failureReason: status === "done" ? null : "max_turns", ...extra });
	writePlan(chainId, (p) => {
		p.tasks = [T("t1", "failed", { resumedBy: "t2" }), T("t2", "failed")];
	});
	const chainRes = await tools.complete_plan.execute("rl7", { summary: "dead chain" }, sig, () => {}, rlCtx2);
	check(
		"complete-warn-successor-also-failed",
		chainRes.content[0].text.includes("1 task(s) genuinely open; 1 closed by resume (t1→t2)"),
		chainRes.content[0].text.split("\n")[2] ?? chainRes.content[0].text,
	);

	// (b4) a DANGLING back-link (successor absent from the plan) is open, never closed — the link
	// can only ever move a task from open to closed when it points at real work.
	const rlCtx3 = {
		...fakeCtx,
		sessionManager: { getSessionFile: () => path.join(tmpHome, "sessions", "resume-link-session3.jsonl"), buildContextEntries: () => [] },
	};
	for (const h of eventHandlers.session_start ?? []) await h({}, rlCtx3);
	const dangStart = await tools.start_plan.execute("rl8", { goal: "dangling back-link", outlook: [] }, sig, () => {}, rlCtx3);
	const dangId = dangStart.details.planId;
	writePlan(dangId, (p) => {
		p.tasks = [T("t1", "failed", { resumedBy: "t99" })];
	});
	const dangRes = await tools.complete_plan.execute("rl9", { summary: "dangling" }, sig, () => {}, rlCtx3);
	check(
		"complete-warn-dangling-backlink-is-open",
		dangRes.content[0].text.includes("1 task(s) ended in a non-done state") &&
			!dangRes.content[0].text.includes("closed by resume") &&
			dangRes.details.openTasks === 1 &&
			dangRes.details.closedByResume === 0,
		`${dangRes.content[0].text.split("\n")[2] ?? dangRes.content[0].text} | ${JSON.stringify(dangRes.details)}`,
	);

	// (b5) NO resume anywhere → the ORIGINAL wording, byte-identical
	const rlCtx4 = {
		...fakeCtx,
		sessionManager: { getSessionFile: () => path.join(tmpHome, "sessions", "resume-link-session4.jsonl"), buildContextEntries: () => [] },
	};
	for (const h of eventHandlers.session_start ?? []) await h({}, rlCtx4);
	const oldStart = await tools.start_plan.execute("rl10", { goal: "no resume here", outlook: [] }, sig, () => {}, rlCtx4);
	const oldId = oldStart.details.planId;
	writePlan(oldId, (p) => {
		p.tasks = [T("t1", "failed")];
	});
	const oldRes = await tools.complete_plan.execute("rl11", { summary: "plain failure" }, sig, () => {}, rlCtx4);
	check(
		"complete-warn-legacy-wording",
		oldRes.content[0].text.includes("1 task(s) ended in a non-done state — make sure the user knows what that means for the goal."),
		oldRes.content[0].text.split("\n")[2] ?? oldRes.content[0].text,
	);

	// (d) BACK-COMPAT: a task object with no resumedFrom/resumedBy keys at all (an older writer)
	// loads with the fields undefined, and a non-string value is DROPPED, never trusted or thrown on
	const legacyId = "20261201-000000-legacy-resume";
	fs.mkdirSync(path.join(tmpHome, ".pi", "plans", legacyId, "tasks"), { recursive: true });
	fs.writeFileSync(
		rlPj(legacyId),
		JSON.stringify({
			id: legacyId,
			version: 1,
			goal: "old plan",
			repo: scratchRepo,
			createdAt: new Date(0).toISOString(),
			updatedAt: new Date(0).toISOString(),
			status: "active",
			outlook: ["Old item"],
			tasks: [
				{ id: "t1", title: "Old item", mission: "m", attachedReports: [], status: "failed", failureReason: "error" },
				{ id: "t2", title: "Junk link", mission: "m", attachedReports: [], status: "done", failureReason: null, resumedBy: 42 },
			],
		}),
	);
	const legacyPlan = planStoreL.loadPlan(legacyId);
	check(
		"legacy-plan-resume-fields-undefined",
		legacyPlan !== null && legacyPlan.tasks.length === 2 && legacyPlan.tasks[0].resumedFrom === undefined && legacyPlan.tasks[0].resumedBy === undefined,
		JSON.stringify(legacyPlan?.tasks?.[0] ? [legacyPlan.tasks[0].resumedFrom, legacyPlan.tasks[0].resumedBy] : null),
	);
	check("malformed-resumedby-dropped", legacyPlan.tasks[1].resumedBy === undefined, String(legacyPlan?.tasks?.[1]?.resumedBy));
	// and such a plan renders: no arrow appears, and the map still prints
	const legacyFinal = planStoreL.buildFinalReport(legacyPlan, "legacy");
	check(
		"legacy-final-report-renders",
		!legacyFinal.includes("resumed by") && legacyFinal.includes("## Outlook → tasks") && legacyFinal.includes("t1 Old item") && legacyFinal.includes("t2 —"),
		legacyFinal.split("## Outlook → tasks")[1]?.split("\n").slice(1, 4).join(" | ").slice(0, 160),
	);

	fs.rmSync(path.join(tmpHome, ".pi", "plans", legacyId), { recursive: true, force: true });
	workerModL.runWorker = realRunWorkerL;
}

// ---------------------------------------------------------------- outlook→task matcher tiers
section("Outlook map matcher tiers");
//
// The map's matching quality, unit-tested straight against plan-store (no dispatch — the matcher is
// pure over plan.outlook + plan.tasks). Every case below is a REAL drift pair from this plan's own
// 10-task run, where the old exact/substring matcher mapped 6 of 10 and then told the conductor the
// other four items had "no task yet". Tiers: exact (normalized title) → mission (shared mission
// text, the signal the protocol actually creates) → title fuzz (thresholded token containment).
// The two failure directions are both tested: a re-titled pair must map, an unrelated pair must NOT.
{
	const ps = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/plan-store.ts"));
	const P = (outlook, tasks) => ({ outlook, tasks: tasks.map(([id, title, mission]) => ({ id, title, mission: mission ?? "" })) });
	const mapOf = (outlook, tasks) => ps.outlookTaskMap(P(outlook, tasks));
	const entryOf = (m, id) => m.tasks.find((e) => e.taskId === id);

	// (1) the four real re-title pairs, in their real shape (article + arrow, word order, added word,
	// added word). Titles only — no mission — so these prove the TITLE normalization does its job.
	const real = mapOf(
		[
			"Resume back-link and the outlook→task map",
			"Doc-only guidance: anchor drift, appendix placement, CHANGELOG rollup",
			"Overlay surfacing: landed diffstat + standing rules",
			"Feasibility map for the gate drift change",
		],
		[
			["t2", "Resume back-link and outlook→task map"],
			["t8", "Doc-only guidance: anchor drift and appendix placement"],
			["t10", "Overlay surfacing: landed + standing rules"],
			["t6", "Gate drift-classification feasibility map"],
		],
	);
	check(
		"outlook-map-real-article-arrow",
		entryOf(real, "t2").outlook === "Resume back-link and the outlook→task map" && entryOf(real, "t2").via === "exact",
		JSON.stringify(entryOf(real, "t2")),
	);
	check(
		"outlook-map-real-stopword-list",
		entryOf(real, "t8").outlook === "Doc-only guidance: anchor drift, appendix placement, CHANGELOG rollup" &&
			entryOf(real, "t8").via === "title" &&
			entryOf(real, "t8").nearest === true,
		JSON.stringify(entryOf(real, "t8")),
	);
	check(
		"outlook-map-real-dropped-word",
		entryOf(real, "t10").outlook === "Overlay surfacing: landed diffstat + standing rules" && entryOf(real, "t10").via === "title",
		JSON.stringify(entryOf(real, "t10")),
	);
	// the word-order case — no shared prefix at all, only the thresholded tier can reach it
	check(
		"outlook-map-real-word-order",
		entryOf(real, "t6").outlook === "Feasibility map for the gate drift change" && entryOf(real, "t6").via === "title",
		JSON.stringify(entryOf(real, "t6")),
	);
	// and NOTHING in that plan is left claiming "no task yet" — the confidently-wrong half of the bug
	check("outlook-map-real-no-unconsumed", real.unconsumed.length === 0, JSON.stringify(real.unconsumed));

	// (2) GUARD — an unrelated pair stays `—`, and the item stays unconsumed. This is the new failure
	// mode: a fuzzy tier that matches anything is worse than the strict matcher it replaces.
	const far = mapOf(["Overlay surfacing: landed diffstat + standing rules"], [["t1", "Scout report digest and report path"]]);
	check(
		"outlook-map-unrelated-dash",
		entryOf(far, "t1").outlook === null &&
			entryOf(far, "t1").via === null &&
			far.unconsumed.length === 1 &&
			far.unconsumed[0] === "Overlay surfacing: landed diffstat + standing rules",
		`${JSON.stringify(entryOf(far, "t1"))} | ${JSON.stringify(far.unconsumed)}`,
	);
	// and the rendering says so in both forms
	const farLines = ps.outlookTaskMapLines(P(["Overlay surfacing: landed diffstat + standing rules"], [["t1", "Scout report digest and report path"]]), "");
	check(
		"outlook-map-unrelated-renders",
		farLines.some((l) => l.startsWith("t1 —")) && farLines.some((l) => l === "— Overlay surfacing: landed diffstat + standing rules (no task yet)"),
		farLines.join(" | "),
	);
	// one shared domain word is not a mapping
	const oneWord = mapOf(["Verify the plan"], [["t1", "Plan artifacts directory"]]);
	check("outlook-map-one-shared-word-not-a-match", entryOf(oneWord, "t1").outlook === null, JSON.stringify(entryOf(oneWord, "t1")));

	// (3) an exact match must beat a fuzzier competitor for the SAME task: the strict item is listed
	// second, so a first-come fuzzy pick would take the wrong one.
	const exactWins = mapOf(["Gate drift classification + re-arm notification", "Gate drift-classification feasibility map"], [["t1", "Gate drift-classification feasibility map"]]);
	check(
		"outlook-map-exact-beats-fuzzy",
		entryOf(exactWins, "t1").outlook === "Gate drift-classification feasibility map" && entryOf(exactWins, "t1").via === "exact",
		JSON.stringify(entryOf(exactWins, "t1")),
	);

	// (4) MISSION tier — the signal the protocol actually creates: the conductor is told to reuse/adapt
	// the pre-drafted mission, so a task whose title was re-invented outright still links by mission.
	const drafted =
		"Split the review-gate drift check into classifications so the block message can name the cause. Edit reviewDriftCheck in review.ts, keep the dispatch-site wording, add a test per class, run npm run check.";
	const adapted =
		"Classify review-gate doc drift before blocking. reviewDriftCheck in review.ts returns a bare boolean today; make it name the cause (edited doc, unreadable doc, no doc) and have the dispatch block message print the class. Add one test per class and finish with npm run check green.";
	const mTier = mapOf([{ title: "Completely different editorial heading", mission: drafted }], [["t1", "Feasibility map for the gate drift change", adapted]]);
	check(
		"outlook-map-mission-tier",
		entryOf(mTier, "t1").outlook === "Completely different editorial heading" && entryOf(mTier, "t1").via === "mission" && entryOf(mTier, "t1").nearest === true,
		JSON.stringify(entryOf(mTier, "t1")),
	);
	// thin mission text ("verify, do not fix") overlaps everything and proves nothing → no mission link
	const thin = mapOf(
		[{ title: "Overlay surfacing: landed diffstat + standing rules", mission: "verify, do not fix" }],
		[["t1", "Scout report digest and report path", "verify, do not fix"]],
	);
	check("outlook-map-thin-mission-no-link", entryOf(thin, "t1").outlook === null, JSON.stringify(entryOf(thin, "t1")));

	// (5) NON-EXCLUSIVE by design: a resume chain legitimately maps two tasks to one item, so both
	// rows name the same outlook item and it is NOT listed as unconsumed.
	const chain = mapOf(
		["Resume back-link and the outlook→task map"],
		[
			["t2", "Resume back-link and outlook→task map"],
			["t3", "Resume back-link and outlook→task map (redo)"],
		],
	);
	check(
		"outlook-map-resume-chain-shares-item",
		entryOf(chain, "t2").outlook === entryOf(chain, "t3").outlook && chain.unconsumed.length === 0,
		`${JSON.stringify(chain.tasks)} | ${JSON.stringify(chain.unconsumed)}`,
	);

	// (6) back-compat: a string outlook item and an OutlookItem with no mission behave identically
	const strItem = mapOf(["Plan artifacts directory"], [["t1", "Plan artifacts directory"]]);
	check(
		"outlook-map-string-outlook-item",
		entryOf(strItem, "t1").outlook === "Plan artifacts directory" && entryOf(strItem, "t1").via === "exact",
		JSON.stringify(entryOf(strItem, "t1")),
	);
}

// ---------------------------------------------------------------- standing rules (Plan.notes / set_plan_notes)
section("standing-rules");
//
// Plan-lifetime execution constraints (DESIGN.md §6.1, §7.3, §8.1). What matters is not that
// a field persists but that a worker dispatched AFTER the write receives the block, above its
// MISSION — so the dispatch path is driven end-to-end with the runWorker stub (as in the
// plan-artifacts section), and the ordering is asserted on the captured mission text.
{
	const workerModN = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/worker.ts"));
	const planStoreN = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "plan-store.ts"));
	const promptsN = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "prompts.ts"));
	const realWorkerN = workerModN.runWorker;
	const usageN = { input: 100, output: 40, cacheRead: 0, cacheWrite: 0 };
	const okN = (text) => ({
		exitCode: 0,
		finalText: `### Digest\n- ${text}\n## Summary\nx\n## Files Changed\nNone\n## Verification\nNone\n## Open Issues / Needs Decision\nNone`,
		turns: 2,
		usage: usageN,
		peakContextTokens: 3000,
		failureReason: null,
		stderrTail: "",
	});
	const nRepo = fs.mkdtempSync(path.join(os.tmpdir(), "pi-deleg-notes-"));
	fs.mkdirSync(path.join(nRepo, ".pi"), { recursive: true });
	fs.writeFileSync(path.join(nRepo, ".pi", "delegation.json"), JSON.stringify({ reviewGate: "off" }));
	const nCtx = {
		...fakeCtx,
		cwd: nRepo,
		sessionManager: { getSessionFile: () => path.join(tmpHome, "sessions", "notes-session.jsonl"), buildContextEntries: () => [] },
	};
	for (const h of eventHandlers.session_start ?? []) await h({}, nCtx);
	let capturedN = "";
	try {
		// ---- unit level: buildMissionPrompt places the block, caps it, and omits it when unset
		const plain = promptsN.buildMissionPrompt({ taskId: "t1", title: "T", mission: "do the thing" });
		const withRules = promptsN.buildMissionPrompt({
			taskId: "t1",
			title: "T",
			mission: "do the thing",
			standingRules: "Locate by TEXT.\nKill what you spawn.",
		});
		check(
			"standing-rules-block-above-mission",
			withRules.includes("STANDING RULES") &&
				withRules.indexOf("STANDING RULES") < withRules.indexOf("MISSION") &&
				withRules.indexOf("STANDING RULES") > withRules.indexOf("Task t1: T"),
			withRules.split("\n").slice(0, 4).join(" | ").slice(0, 160),
		);
		check(
			"standing-rules-labelled-plan-lifetime-not-criteria",
			withRules.includes("plan-lifetime constraints") && withRules.includes("do not change the acceptance criteria"),
			withRules.split("\n")[2] ?? "(no label line)",
		);
		check("standing-rules-content-present", withRules.includes("Locate by TEXT.\nKill what you spawn."), "");
		check(
			"standing-rules-absent-when-unset",
			!plain.includes("STANDING RULES") && plain === promptsN.buildMissionPrompt({ taskId: "t1", title: "T", mission: "do the thing", standingRules: "   " }),
			"unset/blank → an unchanged mission",
		);
		const bigRules = `${"rule one\n".repeat(400)}\nfinal rule survives\n`;
		const cappedRules = promptsN.buildMissionPrompt({ taskId: "t1", title: "T", mission: "m", standingRules: bigRules });
		const rulesSlice = cappedRules.slice(cappedRules.indexOf("STANDING RULES"), cappedRules.indexOf("MISSION"));
		check(
			"standing-rules-injection-capped-2048-with-marker",
			Buffer.byteLength(rulesSlice, "utf8") < 2400 && /truncated/.test(rulesSlice),
			`${Buffer.byteLength(rulesSlice, "utf8")} bytes; marker: ${(rulesSlice.match(/\[[^\]]*truncated[^\]]*\]/) ?? ["none"])[0].slice(0, 60)}`,
		);

		// ---- no active plan → a tool error that names the tool and the reason
		let noPlanErr = null;
		try {
			await tools.set_plan_notes.execute("tn0", { notes: "orphan rule" }, new AbortController().signal, () => {}, nCtx);
		} catch (e) {
			noPlanErr = e;
		}
		check(
			"standing-rules-no-plan-error",
			noPlanErr !== null && /set_plan_notes/.test(noPlanErr.message) && /no active plan/i.test(noPlanErr.message),
			noPlanErr?.message ?? "(no error thrown)",
		);

		const nStart = await tools.start_plan.execute(
			"tn1",
			{ goal: "Standing rules drill", outlook: [{ title: "Ruled" }, { title: "Scout" }] },
			new AbortController().signal,
			() => {},
			nCtx,
		);
		const nId = nStart.details.planId;
		const nNotes = () => readPlan(nId).notes;

		// ---- replace, then the result's byte count + echo
		const nSet = await tools.set_plan_notes.execute("tn2", { notes: "Locate by surrounding TEXT, never by line number." }, new AbortController().signal, () => {}, nCtx);
		check(
			"standing-rules-replace-result-bytes-and-echo",
			nSet.content[0].text.includes(`replaced (${Buffer.byteLength("Locate by surrounding TEXT, never by line number.", "utf8")} bytes)`) &&
				nSet.content[0].text.includes("Locate by surrounding TEXT"),
			nSet.content[0].text.split("\n")[0],
		);
		check("standing-rules-replace-persisted", nNotes() === "Locate by surrounding TEXT, never by line number.", String(nNotes()));

		// ---- append: joins, and re-setting an identical rule does NOT stack
		await tools.set_plan_notes.execute("tn3", { notes: "Locate by surrounding TEXT, never by line number.", mode: "append" }, new AbortController().signal, () => {}, nCtx);
		check("standing-rules-append-dedups-identical", nNotes() === "Locate by surrounding TEXT, never by line number.", JSON.stringify(nNotes()));
		const nApp = await tools.set_plan_notes.execute(
			"tn4",
			{ notes: "Before reporting, kill what you spawned and prove it with pgrep.", mode: "append" },
			new AbortController().signal,
			() => {},
			nCtx,
		);
		check(
			"standing-rules-append-joins-with-blank-line",
			nNotes() === "Locate by surrounding TEXT, never by line number.\n\nBefore reporting, kill what you spawned and prove it with pgrep." &&
				nApp.content[0].text.includes("appended"),
			JSON.stringify(nNotes()),
		);

		// ---- the 4096-byte write rejection leaves NOTHING behind
		const beforeOver = nNotes();
		let overErr = null;
		try {
			await tools.set_plan_notes.execute("tn5", { notes: "x".repeat(4200), mode: "append" }, new AbortController().signal, () => {}, nCtx);
		} catch (e) {
			overErr = e;
		}
		check(
			"standing-rules-write-over-4096-rejected",
			overErr !== null && /4096/.test(overErr.message) && /REJECTED/.test(overErr.message) && /trim/i.test(overErr.message),
			overErr?.message.slice(0, 140) ?? "(no error thrown)",
		);
		check("standing-rules-over-cap-not-persisted", nNotes() === beforeOver, `on disk: ${String(nNotes()).slice(0, 60)}`);

		// ---- the injection cap is warned about at the write, not silently applied later
		const nWarn = await tools.set_plan_notes.execute("tn6", { notes: "r\n".repeat(1400) }, new AbortController().signal, () => {}, nCtx);
		check(
			"standing-rules-over-injection-cap-warns",
			nWarn.content[0].text.includes(String(promptsN.STANDING_RULES_INJECT_MAX_BYTES)) &&
				Buffer.byteLength(nNotes(), "utf8") > promptsN.STANDING_RULES_INJECT_MAX_BYTES &&
				Buffer.byteLength(nNotes(), "utf8") <= 2 * promptsN.STANDING_RULES_INJECT_MAX_BYTES,
			nWarn.content[0].text.split("\n")[0],
		);

		// ---- THE point: a task dispatched AFTER the write carries the block above its MISSION
		await tools.set_plan_notes.execute(
			"tn7",
			{ notes: "Locate by surrounding TEXT, never by line number.\nBefore reporting, kill what you spawned and prove it with pgrep." },
			new AbortController().signal,
			() => {},
			nCtx,
		);
		workerModN.runWorker = async (opts) => {
			capturedN = opts.missionPrompt ?? "";
			return okN("did it under the rules");
		};
		await tools.dispatch_task.execute("tn8", { mission: "Apply the rename across the docs", title: "Ruled" }, new AbortController().signal, () => {}, nCtx);
		check(
			"standing-rules-dispatched-mission-carries-block-above-mission",
			capturedN.includes("STANDING RULES") &&
				capturedN.indexOf("STANDING RULES") < capturedN.indexOf("MISSION") &&
				capturedN.includes("kill what you spawned and prove it with pgrep"),
			capturedN.split("\n").slice(0, 5).join(" | ").slice(0, 200),
		);
		// the rules are plan-lifetime, not task text: the mission itself is intact below them
		check(
			"standing-rules-mission-text-intact",
			capturedN.includes("Apply the rename across the docs") && !capturedN.includes("STANDING RULES", capturedN.indexOf("MISSION")),
			capturedN.split("\nMISSION")[1]?.slice(0, 40) ?? "(no mission block)",
		);

		// ---- scout under an active plan inherits them (same rule as the artifact-dir copy)
		workerModN.runWorker = async (opts) => {
			capturedN = opts.missionPrompt ?? "";
			return okN("scouted under the rules");
		};
		await tools.dispatch_scout.execute("tn9", { mission: "Inventory the doc tree", title: "Scout" }, new AbortController().signal, () => {}, nCtx);
		check(
			"standing-rules-scout-under-plan-inherits",
			capturedN.includes("STANDING RULES") && capturedN.indexOf("STANDING RULES") < capturedN.indexOf("MISSION"),
			capturedN.split("\n").slice(0, 3).join(" | ").slice(0, 140),
		);
		workerModN.runWorker = realWorkerN;

		// ---- plan_status surfaces them (byte count + text)
		const nStatus = await tools.plan_status.execute("tn10", {}, new AbortController().signal, () => {}, nCtx);
		const nStatusText = nStatus.content[0].text;
		check(
			"standing-rules-plan-status-line",
			nStatusText.includes(`standing rules: ${Buffer.byteLength(nNotes(), "utf8")} bytes`) && nStatusText.includes("kill what you spawned"),
			nStatusText.split("\n").find((l) => l.startsWith("standing rules:")) ?? "(no standing rules line)",
		);

		// ---- final-report.md records them near the top (the durable record of the instruction)
		const nFinal = planStoreN.buildFinalReport(planStoreN.loadPlan(nId), "notes drill");
		check(
			"standing-rules-final-report-section-after-summary",
			nFinal.includes("## Standing rules") &&
				nFinal.indexOf("## Standing rules") > nFinal.indexOf("## Summary") &&
				nFinal.indexOf("## Standing rules") < nFinal.indexOf("## Tasks") &&
				nFinal.includes("kill what you spawned"),
			nFinal.split("## Standing rules")[1]?.split("\n").slice(1, 4).join(" | ").slice(0, 140),
		);

		// ---- the review gate is untouched: no version bump, no review-state change
		const nPre = readPlan(nId);
		const nReviewBefore = JSON.stringify(nPre.review ?? null);
		await tools.set_plan_notes.execute("tn11", { notes: "A later rule", mode: "append" }, new AbortController().signal, () => {}, nCtx);
		const nPost = readPlan(nId);
		check(
			"standing-rules-no-version-bump-no-gate-touch",
			nPost.version === nPre.version && JSON.stringify(nPost.review ?? null) === nReviewBefore && nPost.notes.includes("A later rule"),
			JSON.stringify({ version: [nPre.version, nPost.version], review: nReviewBefore === JSON.stringify(nPost.review ?? null) }),
		);

		// ---- reload persistence (notes survive a fresh plan.json read)
		check("standing-rules-survive-reload", planStoreN.loadPlan(nId).notes === readPlan(nId).notes, String(planStoreN.loadPlan(nId).notes).slice(0, 60));

		await tools.complete_plan.execute("tn12", { summary: "notes drill" }, new AbortController().signal, () => {}, nCtx);

		// ---- a scout with NO active plan: mission composed exactly as before (no block)
		workerModN.runWorker = async (opts) => {
			capturedN = opts.missionPrompt ?? "";
			return okN("scouted with no plan");
		};
		await tools.dispatch_scout.execute("tn13", { mission: "No plan here", title: "Orphan scout" }, new AbortController().signal, () => {}, nCtx);
		check("standing-rules-scout-without-plan-unchanged", !capturedN.includes("STANDING RULES"), capturedN.split("\n").slice(0, 3).join(" | ").slice(0, 120));
		workerModN.runWorker = realWorkerN;

		// ---- back-compat: an old plan.json (no notes) loads, renders and dispatches unchanged
		const legacyN = "20261101-000000-notes-legacy";
		const legacyDirN = path.join(tmpHome, ".pi", "plans", legacyN);
		fs.mkdirSync(path.join(legacyDirN, "tasks"), { recursive: true });
		fs.writeFileSync(
			`${legacyDirN}/plan.json`,
			JSON.stringify({
				id: legacyN,
				version: 3,
				goal: "pre-notes plan",
				repo: nRepo,
				createdAt: new Date(0).toISOString(),
				updatedAt: new Date(0).toISOString(),
				status: "active",
				outlook: [],
				tasks: [{ id: "t1", title: "Old", mission: "m", attachedReports: [], status: "done", failureReason: null }],
			}),
		);
		const legacyPlanN = planStoreN.loadPlan(legacyN);
		check("legacy-plan-notes-absent", legacyPlanN !== null && legacyPlanN.notes === undefined, JSON.stringify(legacyPlanN?.notes));
		const legacyFinalN = planStoreN.buildFinalReport(legacyPlanN, "legacy");
		check(
			"legacy-final-report-has-no-standing-rules",
			!legacyFinalN.includes("## Standing rules") && legacyFinalN.includes("## Tasks"),
			legacyFinalN.split("\n").slice(6, 9).join(" | ").slice(0, 120),
		);
		// a non-string (hand-torn) notes value is dropped, never injected
		fs.writeFileSync(`${legacyDirN}/plan.json`, JSON.stringify({ ...legacyPlanN, notes: 42 }, null, 2));
		check("malformed-notes-dropped", planStoreN.loadPlan(legacyN).notes === undefined, JSON.stringify(planStoreN.loadPlan(legacyN).notes));
		fs.rmSync(legacyDirN, { recursive: true, force: true });
	} finally {
		workerModN.runWorker = realWorkerN;
		fs.rmSync(nRepo, { recursive: true, force: true });
	}
}

// ---------------------------------------------------------------- plan-store runtime symbols
section("plan-store-runtime-symbols");
//
// Direct unit tests for plan-store's OWN exported runtime surface — the layer every tool handler
// sits on top of, previously reached only indirectly (if at all). Priorities, in order:
// (1) the write path's FILE MODE: plan state and the approved-doc bytes the review gate hashes
//     land through atomicWrite/writePrivateFile, so a mode regression is a security regression —
//     asserted under an explicitly permissive umask (000), where a naive write would land 0666;
// (2) the failure half of the write path: a failed write must not truncate or re-permission what
//     is already on disk, and a successful one must leave no temp file behind;
// (3) id ordering/collision (newPlanId/nextTaskId/createPlan's -N suffix);
// (4) the ON-DISK shape after the supersede and resume transitions, plus what listPlans does with
//     a plans dir that contains junk.
// Isolation: this suite fakes HOME at import; the blocks that need an EMPTY plans root swap
// process.env.HOME to a second temp dir (plansDir() re-reads os.homedir() per call) and restore it
// in a finally, so nothing here can see or touch the plans earlier sections left behind — or the
// operator's real ~/.pi/plans.
{
	const ps = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "plan-store.ts"));
	const typesPS = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "types.ts"));
	const modeOf = (p) => fs.statSync(p).mode & 0o777;
	const oct = (p) => modeOf(p).toString(8);

	// ------------------------------------------------ write path: mode, retries, failures
	const ioDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-deleg-store-io-"));
	const roDir = path.join(ioDir, "ro");
	const keepFile = path.join(roDir, "keep.md");
	fs.mkdirSync(roDir);
	fs.writeFileSync(keepFile, "precious\n");
	fs.chmodSync(keepFile, 0o600);
	const prevUmask = process.umask(0o000); // deliberately permissive for this block
	try {
		// atomicWrite: new file → 0600 explicitly, NOT the umask default (which is 0666 here)
		const f1 = path.join(ioDir, "plan.json");
		ps.atomicWrite(f1, "one\n");
		check("atomicwrite-new-file-is-0600", modeOf(f1) === 0o600, `mode=${oct(f1)} under umask 000`);
		check("atomicwrite-new-file-bytes", fs.readFileSync(f1, "utf8") === "one\n", JSON.stringify(fs.readFileSync(f1, "utf8")));
		// the temp file is renamed, never left beside the target
		check("atomicwrite-leaves-no-temp-file", fs.readdirSync(ioDir).filter((n) => n.includes(".tmp-")).length === 0, fs.readdirSync(ioDir).join(","));
		// retry over a file a pre-fix run (or an outside writer) left WORLD-READABLE: the rename
		// must land both the new bytes and 0600 — this is the approved-doc.md re-write path
		const f2 = path.join(ioDir, "approved-doc.md");
		fs.writeFileSync(f2, "old bytes longer than the replacement\n\n\n");
		fs.chmodSync(f2, 0o644);
		ps.atomicWrite(f2, "new\n");
		check("atomicwrite-over-0644-restores-0600", modeOf(f2) === 0o600, `mode=${oct(f2)}`);
		check("atomicwrite-retry-lands-new-bytes", fs.readFileSync(f2, "utf8") === "new\n", JSON.stringify(fs.readFileSync(f2, "utf8")));
		check(
			"atomicwrite-retry-leaves-no-temp-file",
			fs.readdirSync(ioDir).filter((n) => n.includes(".tmp-")).length === 0 && fs.readdirSync(ioDir).includes("approved-doc.md"),
			fs.readdirSync(ioDir).join(","),
		);
		// a FAILED atomicWrite must not truncate or re-permission the file that is already there —
		// the whole point of tmp+rename (a crash mid-write leaves the previous plan.json intact)
		fs.chmodSync(roDir, 0o500); // no create/rename possible in this dir
		let awCode = null;
		try {
			ps.atomicWrite(keepFile, "truncating write\n");
		} catch (e) {
			awCode = e?.code ?? String(e);
		}
		check("atomicwrite-failure-throws", awCode === "EACCES", String(awCode));
		check(
			"atomicwrite-failure-keeps-bytes-and-mode",
			fs.readFileSync(keepFile, "utf8") === "precious\n" && modeOf(keepFile) === 0o600,
			`bytes=${JSON.stringify(fs.readFileSync(keepFile, "utf8"))} mode=${oct(keepFile)}`,
		);
		check("atomicwrite-failure-leaves-no-temp-file", fs.readdirSync(roDir).join(",") === "keep.md", fs.readdirSync(roDir).join(","));
		fs.chmodSync(roDir, 0o700);
		// writePrivateFile: the non-rename sibling (report.md, cumulative.diff, approved-doc bytes)
		const g1 = path.join(ioDir, "report.md");
		ps.writePrivateFile(g1, "digest\n");
		check("writeprivatefile-new-file-is-0600", modeOf(g1) === 0o600, `mode=${oct(g1)} under umask 000`);
		const g2 = path.join(ioDir, "cumulative.diff");
		fs.writeFileSync(g2, "world-readable before\n");
		fs.chmodSync(g2, 0o644);
		ps.writePrivateFile(g2, "now private\n");
		check("writeprivatefile-over-0644-restores-0600", modeOf(g2) === 0o600, `mode=${oct(g2)} — the mode-at-creation path cannot fix an existing file; the explicit chmod does`);
		check("writeprivatefile-over-0644-lands-new-bytes", fs.readFileSync(g2, "utf8") === "now private\n", JSON.stringify(fs.readFileSync(g2, "utf8")));
		// a retry truncates: bytes from a LONGER first write must not survive at the tail
		ps.writePrivateFile(g2, "short\n");
		check("writeprivatefile-retry-truncates", fs.readFileSync(g2, "utf8") === "short\n", JSON.stringify(fs.readFileSync(g2, "utf8")));
		let wpCode = null;
		fs.chmodSync(roDir, 0o500); // read-only again: no create allowed
		try {
			ps.writePrivateFile(path.join(roDir, "x.md"), "boom\n");
		} catch (e) {
			wpCode = e?.code ?? String(e);
		}
		check("writeprivatefile-failure-throws", wpCode === "EACCES", String(wpCode));
		check("writeprivatefile-failure-creates-nothing", fs.readdirSync(roDir).sort().join(",") === "keep.md", fs.readdirSync(roDir).join(","));
		fs.chmodSync(roDir, 0o700);
		// atomicWrite creates a missing parent chain (callers: the repo review doc, final-report.md);
		// the created dirs are ambient-mode (only the FILE is guaranteed private) — pinned so a later
		// hardening of this path is a deliberate change, not a silent one.
		const nested = path.join(ioDir, "n1", "n2", "deep.md");
		ps.atomicWrite(nested, "d\n");
		check("atomicwrite-creates-missing-parents", fs.readFileSync(nested, "utf8") === "d\n" && modeOf(nested) === 0o600, `mode=${oct(nested)}`);
		check("atomicwrite-parent-dirs-are-ambient-mode", modeOf(path.dirname(nested)) !== 0o600, `parent mode=${oct(path.dirname(nested))} — file private, parents not`);
		// writePrivateFile does NOT create parents — a typo'd path fails loudly rather than
		// silently planting a plan file in the wrong place
		let enoent = null;
		try {
			ps.writePrivateFile(path.join(ioDir, "no-such-dir", "r.md"), "x\n");
		} catch (e) {
			enoent = e?.code ?? String(e);
		}
		check("writeprivatefile-does-not-create-parents", enoent === "ENOENT" && !fs.existsSync(path.join(ioDir, "no-such-dir")), String(enoent));
	} finally {
		process.umask(prevUmask);
		fs.rmSync(ioDir, { recursive: true, force: true });
	}

	// ------------------------------------------------ ids: shape, clock, slug, ordering, collision
	{
		const idA = ps.newPlanId("Cover plan-store runtime symbols (incl. file-mode assertions)");
		check("newplanid-shape-time-prefixed", /^\d{8}-\d{6}-[a-z0-9]+(?:-[a-z0-9]+){0,2}$/.test(idA), idA);
		// the stamp is LOCAL time in fixed-width fields — the only reason listPlans' plain id sort
		// is a chronological sort. Pinned against the local clock, tolerant of a second boundary.
		const driftMs = Math.abs(
			new Date(
				Number(idA.slice(0, 4)),
				Number(idA.slice(4, 6)) - 1,
				Number(idA.slice(6, 8)),
				Number(idA.slice(9, 11)),
				Number(idA.slice(11, 13)),
				Number(idA.slice(13, 15)),
			).getTime() - Date.now(),
		);
		check("newplanid-stamp-is-current-local-time", driftMs <= 2000, `${idA.slice(0, 15)} drift ${driftMs}ms`);
		check("newplanid-slug-first-three-words", idA.endsWith("-cover-plan-store"), idA);
		check("newplanid-slug-casefolds-and-trims", ps.newPlanId("  Alpha BETA gamma delta  ").endsWith("-alpha-beta-gamma"), ps.newPlanId("  Alpha BETA gamma delta  "));
		check("newplanid-junk-goal-falls-back-to-plan", ps.newPlanId("  !!! --- ???  ").endsWith("-plan"), ps.newPlanId("  !!! --- ???  "));
		// monotonic: rapid calls never go backwards, and every id sorts AFTER an older hand-written
		// id, i.e. lexicographic id order == chronological order (what listPlans relies on)
		const ids = Array.from({ length: 200 }, () => ps.newPlanId("monotonic probe"));
		check(
			"newplanid-monotonic-non-decreasing",
			ids.every((id, i) => i === 0 || id >= ids[i - 1]),
			ids[0] === ids[199] ? `${ids[0]} (all equal, same second)` : `${ids[0]} → ${ids[199]}`,
		);
		check("newplanid-orders-after-older-ids", ids[0] > "20191231-235959-plan" && ids[199] > "20200101-000000-plan", `${ids[0]} vs 20191231-235959-plan`);
		// the id itself carries NO random part (slug is a pure function of the goal), which is
		// exactly why createPlan needs the -N collision suffix below
		check(
			"newplanid-slug-is-pure-function-of-goal",
			ps.newPlanId("Same Goal Here").slice(16) === ps.newPlanId("same goal here").slice(16),
			`${ps.newPlanId("Same Goal Here").slice(16)} / ${ps.newPlanId("same goal here").slice(16)}`,
		);
		check("newplanid-ids-unique-across-rapid-calls", new Set(ids).size <= 2, `${new Set(ids).size} distinct of ${ids.length} (a second boundary is the only allowed split)`);
	}

	// ------------------------------------------------ plans root: listPlans, collisions, transitions
	{
		const storeHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-deleg-store-home-"));
		const outerHome = process.env.HOME;
		process.env.HOME = storeHome; // plansDir() re-reads os.homedir() → a clean, private plans root
		try {
			check("listplans-with-no-plans-dir", ps.listPlans().length === 0 && !fs.existsSync(ps.plansDir()), ps.plansDir());
			fs.mkdirSync(ps.plansDir(), { recursive: true });
			check("listplans-empty-dir", ps.listPlans().length === 0, ps.plansDir());
			// junk in the plans dir: a stray FILE, a dir with no plan.json, a malformed one, and one
			// missing the hard-gate fields — none may crash the listing, none may be listed
			fs.writeFileSync(path.join(ps.plansDir(), "stray-notes.txt"), "not a plan\n");
			fs.mkdirSync(path.join(ps.plansDir(), "20260101-000000-no-json"), { recursive: true });
			fs.mkdirSync(path.join(ps.plansDir(), "20260101-000000-bad-json"), { recursive: true });
			fs.writeFileSync(path.join(ps.plansDir(), "20260101-000000-bad-json", "plan.json"), "{not json");
			fs.mkdirSync(path.join(ps.plansDir(), "20260101-000000-no-tasks"), { recursive: true });
			fs.writeFileSync(path.join(ps.plansDir(), "20260101-000000-no-tasks", "plan.json"), JSON.stringify({ id: "20260101-000000-no-tasks", goal: "no tasks array" }));
			const alpha = ps.createPlan("Alpha goal", "/r", ["a"], "20260201-000000-alpha");
			const beta = ps.createPlan("Beta goal", "/r", ["b"], "20260301-000000-beta");
			const junkListed = ps.listPlans().map((p) => p.id);
			check("listplans-skips-junk", junkListed.length === 2, junkListed.join(","));
			check("listplans-lists-real-plans", junkListed.includes(alpha.id) && junkListed.includes(beta.id), junkListed.join(","));
			check("listplans-newest-first", junkListed[0] === "20260301-000000-beta" && junkListed[1] === "20260201-000000-alpha", junkListed.join(","));
			// a terminal plan drops out of the recovery list but stays listed
			ps.updatePlan(alpha, { status: "superseded" });
			check(
				"listrecoverable-excludes-terminal",
				ps.listPlans().length === 2 &&
					ps
						.listRecoverablePlans()
						.map((p) => p.id)
						.join(",") === "20260301-000000-beta",
				ps
					.listRecoverablePlans()
					.map((p) => p.id)
					.join(","),
			);
			ps.updatePlan(alpha, { status: "active" });

			// createPlan's collision suffix: second-granular ids collide on rapid successive plans
			{
				const goal = "Collision probe goal";
				let landed = null;
				let expected = "";
				for (let attempt = 0; attempt < 6 && landed === null; attempt++) {
					const b = ps.newPlanId(goal);
					for (const taken of [b, `${b}-2`, `${b}-3`]) {
						fs.mkdirSync(ps.planDir(taken), { recursive: true });
						fs.writeFileSync(ps.planJsonPath(taken), "{}");
					}
					const created = ps.createPlan(goal, "/r", []);
					// only trustworthy if the clock did not tick between the probe and the create
					if (ps.newPlanId(goal) === b) {
						landed = created;
						expected = `${b}-4`;
					} else {
						fs.rmSync(ps.planDir(created.id), { recursive: true, force: true });
						for (const taken of [b, `${b}-2`, `${b}-3`]) fs.rmSync(ps.planDir(taken), { recursive: true, force: true });
					}
				}
				check("createplan-takes-first-free-suffix", landed !== null && landed.id === expected, landed ? `${landed.id} (expected ${expected})` : "clock ticked on every attempt");
				if (landed) {
					check("createplan-suffix-plan-is-loadable", ps.loadPlan(landed.id)?.goal === goal, String(ps.loadPlan(landed.id)?.goal));
					fs.rmSync(ps.planDir(landed.id), { recursive: true, force: true });
					for (const taken of [ps.newPlanId(goal), `${ps.newPlanId(goal)}-2`, `${ps.newPlanId(goal)}-3`]) fs.rmSync(ps.planDir(taken), { recursive: true, force: true });
				}
				// an explicit planId that exists is REFUSED, and the refusal writes nothing
				fs.mkdirSync(ps.planDir("dup-id"), { recursive: true });
				fs.writeFileSync(ps.planJsonPath("dup-id"), "{}");
				let dupMsg = "";
				try {
					ps.createPlan("x", "/r", [], "dup-id");
				} catch (e) {
					dupMsg = e?.message ?? String(e);
				}
				check("createplan-explicit-existing-id-refuses", /plan already exists: dup-id/.test(dupMsg), dupMsg);
				check("createplan-refusal-writes-nothing", fs.readFileSync(ps.planJsonPath("dup-id"), "utf8") === "{}", fs.readFileSync(ps.planJsonPath("dup-id"), "utf8"));
				fs.rmSync(ps.planDir("dup-id"), { recursive: true, force: true });
			}
			// nextTaskId: sequential by convention, and length-based in fact
			check("nexttaskid-empty-is-t1", ps.nextTaskId({ tasks: [] }) === "t1", ps.nextTaskId({ tasks: [] }));
			check("nexttaskid-dense-follows-count", ps.nextTaskId({ tasks: [{ id: "t1" }, { id: "t2" }] }) === "t3", ps.nextTaskId({ tasks: [{ id: "t1" }, { id: "t2" }] }));
			// KNOWN LIMITATION, pinned not fixed: numbering is `tasks.length + 1`, so a GAPPED
			// plan.json (hand-torn — the engine has no task-removal path) yields an id that already
			// exists, and addTask/updateTask would then see two t3 rows.
			const gapped = { tasks: [{ id: "t1" }, { id: "t3" }] };
			const gapId = ps.nextTaskId(gapped);
			check(
				"nexttaskid-gapped-plan-reuses-an-existing-id",
				gapId === "t3" && gapped.tasks.some((t) => t.id === gapId),
				`${gapId} collides with an existing task id when numbering has gaps`,
			);

			// addTask / updateTask persist (they are the write path the dispatch handler uses)
			{
				const p = ps.createPlan("Mutation goal", "/r", ["m"], "20260401-000000-mutate");
				const added = ps.addTask(p, { id: "t1", title: "One", mission: "mission one", attachedReports: [], status: "running", failureReason: null });
				const afterAdd = ps.loadPlan(p.id);
				check(
					"addtask-persists-to-disk",
					afterAdd.tasks.length === 1 && afterAdd.tasks[0].id === "t1" && afterAdd.tasks[0].status === "running",
					JSON.stringify(afterAdd.tasks.map((t) => [t.id, t.status])),
				);
				check(
					"addtask-returns-the-same-plan-object",
					added === p && p.tasks.length === 1,
					"in-memory push + savePlan of the snapshot — the merge-on-write path is savePlanMerged, not this",
				);
				const same = ps.updateTask(afterAdd, "t1", { status: "done", failureReason: null, digest: "d" });
				const afterUpdate = ps.loadPlan(p.id);
				check(
					"updatetask-persists-patch",
					afterUpdate.tasks[0].status === "done" && afterUpdate.tasks[0].digest === "d",
					JSON.stringify([afterUpdate.tasks[0].status, afterUpdate.tasks[0].digest]),
				);
				check("updatetask-returns-the-same-plan-object", same === afterAdd && same.tasks[0] === afterAdd.tasks[0], "snapshot write-back, not a reload");
				let uMsg = "";
				try {
					ps.updateTask(afterUpdate, "t9", { status: "done" });
				} catch (e) {
					uMsg = e?.message ?? String(e);
				}
				check("updatetask-unknown-task-throws", /unknown task: t9/.test(uMsg), uMsg);
				check("updatetask-unknown-leaves-disk-unchanged", ps.loadPlan(p.id).tasks[0].status === "done", ps.loadPlan(p.id).tasks[0].status);
				fs.rmSync(ps.planDir(p.id), { recursive: true, force: true });
			}

			// ------------------------------------------------ path shapes + ensure* idempotency
			{
				const id = "20260501-000000-paths";
				check(
					"paths-hang-off-plans-root",
					ps.planDir(id) === path.join(ps.plansDir(), id) &&
						ps.planJsonPath(id) === path.join(ps.planDir(id), "plan.json") &&
						ps.finalReportPath(id) === path.join(ps.planDir(id), "final-report.md") &&
						ps.artifactsDir(id) === path.join(ps.planDir(id), "artifacts") &&
						ps.artifactDir(id, "t1") === path.join(ps.artifactsDir(id), "t1") &&
						ps.taskDir(id, "t1") === path.join(ps.planDir(id), "tasks", "t1") &&
						ps.reportPath(id, "t1") === path.join(ps.taskDir(id, "t1"), "report.md") &&
						ps.sessionPath(id, "t1") === path.join(ps.taskDir(id, "t1"), "session.jsonl"),
					ps.artifactDir(id, "t1"),
				);
				check(
					"final-report-path-sits-at-plan-dir-root",
					path.dirname(ps.finalReportPath(id)) === ps.planDir(id) && path.basename(ps.finalReportPath(id)) === "final-report.md",
					ps.finalReportPath(id),
				);
				check(
					"artifacts-is-sibling-of-tasks",
					path.dirname(ps.artifactsDir(id)) === ps.planDir(id) && !ps.artifactDir(id, "t1").startsWith(ps.taskDir(id, "t1") + path.sep),
					`${ps.artifactsDir(id)} vs ${ps.taskDir(id, "t1")}`,
				);
				const prevU = process.umask(0o000);
				try {
					const adir = ps.ensureArtifactsDir(id);
					check("ensure-artifacts-dir-creates-private-0700", adir === ps.artifactsDir(id) && modeOf(adir) === 0o700, `mode=${oct(adir)} under umask 000`);
					check("ensure-artifacts-dir-parent-plan-dir-private", modeOf(ps.planDir(id)) === 0o700, `plan dir mode=${oct(ps.planDir(id))}`);
					fs.writeFileSync(path.join(adir, "keep.txt"), "x\n");
					ps.ensureArtifactsDir(id);
					ps.ensureArtifactsDir(id);
					check("ensure-artifacts-dir-idempotent", fs.readdirSync(adir).join(",") === "keep.txt" && modeOf(adir) === 0o700, `${fs.readdirSync(adir).join(",")} mode=${oct(adir)}`);
					ps.ensureTaskDir(id, "t1");
					const td = ps.taskDir(id, "t1");
					const atd = ps.artifactDir(id, "t1");
					check(
						"ensure-task-dir-creates-task-and-artifact-dirs",
						fs.statSync(td).isDirectory() && fs.statSync(atd).isDirectory() && modeOf(td) === 0o700 && modeOf(atd) === 0o700,
						`task=${oct(td)} artifact=${oct(atd)}`,
					);
					fs.writeFileSync(path.join(atd, "finding.md"), "1\n");
					fs.chmodSync(atd, 0o755);
					fs.chmodSync(td, 0o755);
					ps.ensureTaskDir(id, "t1");
					check(
						"ensure-task-dir-idempotent-and-re-asserts-0700",
						modeOf(td) === 0o700 && modeOf(atd) === 0o700 && fs.readFileSync(path.join(atd, "finding.md"), "utf8") === "1\n",
						`task=${oct(td)} artifact=${oct(atd)}`,
					);
					// a plan dir that is world-readable (written before the 0700 treatment existed)
					// self-heals on the next savePlan — and plan.json itself is 0600 either way
					fs.chmodSync(ps.planDir(id), 0o755);
					ps.savePlan({ id, version: 1, goal: "g", repo: "/r", createdAt: "c", updatedAt: "u", status: "active", outlook: [], tasks: [] });
					check(
						"saveplan-re-asserts-plan-dir-0700",
						modeOf(ps.planDir(id)) === 0o700 && modeOf(ps.planJsonPath(id)) === 0o600,
						`dir=${oct(ps.planDir(id))} json=${oct(ps.planJsonPath(id))}`,
					);
				} finally {
					process.umask(prevU);
				}
				fs.rmSync(ps.planDir(id), { recursive: true, force: true });
			}

			// ------------------------------------------------ resume + supersede: on-disk shape
			{
				const T = (id, status, extra = {}) => ({
					id,
					title: `Task ${id}`,
					mission: "mission",
					attachedReports: [],
					status,
					failureReason: status === "done" ? null : "max_turns",
					...extra,
				});
				const rp = ps.createPlan("Supersede drill", "/r", ["Work"], "20260601-000000-supersede");
				ps.addTask(rp, T("t1", "failed"));
				ps.ensureTaskDir(rp.id, "t1");
				ps.writePrivateFile(
					ps.reportPath(rp.id, "t1"),
					"# t1 report\n\n## Open Issues / Needs Decision\n\n- t1 needs the schema decided\n- none\n\n## Caveats / could not verify\n\n- t1 could not run the drills\n",
				);
				ps.updateTask(rp, "t1", { reportPath: ps.reportPath(rp.id, "t1"), resumedBy: "t2" });
				ps.addTask(rp, T("t2", "done", { resumedFrom: "t1" }));
				ps.ensureTaskDir(rp.id, "t2");
				ps.writePrivateFile(ps.reportPath(rp.id, "t2"), "# t2 report\n\n## Open Issues / Needs Decision\n\nNone\n");
				ps.updateTask(rp, "t2", { reportPath: ps.reportPath(rp.id, "t2") });
				// a report OUTSIDE the plan dir must be skipped, never read (path-trust boundary) —
				// it WOULD contribute issues, so its absence proves the refusal rather than a parse miss
				const outside = path.join(storeHome, "outside-report.md");
				fs.writeFileSync(outside, "## Open Issues / Needs Decision\n\n- SMUGGLED from outside the plan dir\n");
				ps.addTask(rp, T("t3", "done", { reportPath: outside }));
				ps.updateTask(rp, "t3", { reportPath: outside });
				// and one with NO report at all: skipped, no crash
				ps.addTask(rp, T("t4", "cancelled"));

				const disk = ps.loadPlan(rp.id);
				check(
					"resume-both-halves-on-disk",
					disk.tasks[0].resumedBy === "t2" && disk.tasks[1].resumedFrom === "t1",
					JSON.stringify(disk.tasks.map((t) => [t.id, t.resumedFrom, t.resumedBy])),
				);
				// resumedInto: one link, only when it points at a task that EXISTS
				check("resumedinto-links-predecessor-to-successor", ps.resumedInto(disk.tasks[0], disk) === "t2", String(ps.resumedInto(disk.tasks[0], disk)));
				check("resumedinto-null-without-backlink", ps.resumedInto(disk.tasks[1], disk) === null, String(ps.resumedInto(disk.tasks[1], disk)));
				const dangling = { tasks: [T("t1", "failed", { resumedBy: "t99" })] };
				check("resumedinto-dangling-backlink-is-null", ps.resumedInto(dangling.tasks[0], dangling) === null, String(ps.resumedInto(dangling.tasks[0], dangling)));
				// the chain is NEVER followed: t1 → t2 holds even when t2 itself died
				const chain = { tasks: [T("t1", "failed", { resumedBy: "t2" }), T("t2", "failed", { resumedBy: "t3" }), T("t3", "done")] };
				check(
					"resumedinto-does-not-follow-the-chain",
					ps.resumedInto(chain.tasks[0], chain) === "t2" && ps.resumedInto(chain.tasks[1], chain) === "t3",
					`${ps.resumedInto(chain.tasks[0], chain)} / ${ps.resumedInto(chain.tasks[1], chain)}`,
				);
				check("resumedinto-empty-plan-safe", ps.resumedInto(T("t1", "failed", { resumedBy: "t2" }), { tasks: [] }) === null, "no successor on disk → open");

				// aggregateOpenIssues is RESUME-BLIND: the cleanly-resumed predecessor's open issues are
				// still aggregated (the report is the audit trail); the resume filtering lives in the
				// completion counts (index.ts: `closed by resume`), NOT here. Pinned as-is.
				const agg = ps.aggregateOpenIssues(disk);
				check(
					"aggregate-open-issues-includes-resume-closed-task",
					agg.length === 1 && agg[0].taskId === "t1" && agg[0].lines.some((l) => l.includes("t1 needs the schema decided")),
					JSON.stringify(agg),
				);
				check("aggregate-open-issues-drops-none-answers", !JSON.stringify(agg).includes("None") && agg.every((g) => g.lines.length > 0), JSON.stringify(agg));
				check("aggregate-open-issues-skips-outside-plan-report", !JSON.stringify(agg).includes("SMUGGLED"), JSON.stringify(agg));
				check(
					"aggregate-open-issues-skips-task-without-report",
					agg.every((g) => g.taskId !== "t4"),
					JSON.stringify(agg.map((g) => g.taskId)),
				);
				check(
					"aggregate-caveats-same-boundary",
					ps
						.aggregateCaveats(disk)
						.map((g) => g.taskId)
						.join(",") === "t1",
					JSON.stringify(ps.aggregateCaveats(disk)),
				);

				// supersedePlan: the report AND plan.json must both record the transition
				const reportFile = ps.supersedePlan(disk, "the approach was infeasible because X", "schema cannot be frozen mid-plan", "local/next-plan.md");
				check("supersede-returns-final-report-path", reportFile === ps.finalReportPath(rp.id) && fs.existsSync(reportFile), reportFile);
				const raw = JSON.parse(fs.readFileSync(ps.planJsonPath(rp.id), "utf8"));
				check(
					"supersede-plan-json-shape",
					raw.status === "superseded" && raw.supersededReason === "schema cannot be frozen mid-plan" && raw.supersededBy === "local/next-plan.md",
					JSON.stringify([raw.status, raw.supersededReason, raw.supersededBy]),
				);
				check("supersede-stamps-updatedAt", typeof raw.updatedAt === "string" && raw.updatedAt !== raw.createdAt, `${raw.createdAt} → ${raw.updatedAt}`);
				check(
					"supersede-keeps-tasks-and-loads",
					ps.loadPlan(rp.id)?.tasks.length === 4 && typesPS.IS_TERMINAL_PLAN(ps.loadPlan(rp.id)) === true,
					String(ps.loadPlan(rp.id)?.tasks.length),
				);
				check(
					"supersede-excludes-plan-from-recovery",
					ps
						.listRecoverablePlans()
						.map((p) => p.id)
						.join(",")
						.includes("beta") &&
						!ps
							.listRecoverablePlans()
							.map((p) => p.id)
							.includes(rp.id),
					ps
						.listRecoverablePlans()
						.map((p) => p.id)
						.join(","),
				);
				const rep = fs.readFileSync(reportFile, "utf8");
				check(
					"supersede-report-header-section",
					rep.includes("## Superseded — schema cannot be frozen mid-plan") && rep.includes("This plan was superseded"),
					rep.split("\n").find((l) => l.startsWith("## Superseded")) ?? "(no heading)",
				);
				check(
					"supersede-report-names-successor",
					rep.includes("Successor plan file: local/next-plan.md"),
					rep.split("\n").find((l) => l.startsWith("Successor plan file:")) ?? "(no successor line)",
				);
				check(
					"supersede-report-carries-summary-and-aggregated-issues",
					rep.includes("the approach was infeasible because X") && rep.includes("- [t1] t1 needs the schema decided") && !rep.includes("SMUGGLED"),
					rep.split("## Open Issues")[1]?.split("\n").slice(1, 4).join(" | ").slice(0, 160),
				);
				check(
					"supersede-report-carries-caveats",
					rep.includes("- [t1] t1 could not run the drills"),
					rep.split("## Caveats")[1]?.split("\n").slice(1, 3).join(" | ").slice(0, 120),
				);
				check(
					"supersede-report-resume-arrows",
					(rep.split("### t1")[1] ?? "").includes("→ resumed by t2") && (rep.split("### t2")[1] ?? "").includes("resumes t1"),
					(rep.split("### t1")[1] ?? "").split("\n")[1]?.slice(0, 160) ?? "(no t1 row)",
				);
				check("supersede-final-report-is-0600", modeOf(reportFile) === 0o600, `mode=${oct(reportFile)}`);
				// what supersede does NOT require: a successor file (optional). A SECOND supersede of
				// the SAME plan is also allowed (no terminal-state guard) — and note it does not clear a
				// successor recorded by an earlier supersede, so pin the fresh-plan case here.
				const rp2 = ps.createPlan("Supersede without successor", "/r", [], "20260602-000000-supersede2");
				const again = ps.supersedePlan(rp2, "again", "second reason");
				check(
					"supersede-without-successor-is-allowed",
					JSON.parse(fs.readFileSync(ps.planJsonPath(rp2.id), "utf8")).supersededBy === undefined && fs.readFileSync(again, "utf8").includes("## Superseded — second reason"),
					String(JSON.parse(fs.readFileSync(ps.planJsonPath(rp2.id), "utf8")).supersededBy),
				);
				const rere = ps.loadPlan(rp.id);
				check(
					"re-supersede-is-not-guarded-against",
					ps.loadPlan(rp.id)?.status === "superseded" && ps.supersedePlan(rere, "re", "third reason") === ps.finalReportPath(rp.id),
					String(ps.loadPlan(rp.id)?.status),
				);
				// an EMPTY reason is NOT rejected here — the requirement is enforced one layer up, in
				// complete_plan (index.ts). Pinned so the two layers' split stays visible.
				ps.supersedePlan(ps.loadPlan(rp.id), "s", "");
				const emptyReason = fs.readFileSync(ps.finalReportPath(rp.id), "utf8");
				check(
					"supersede-empty-reason-degrades-silently",
					JSON.parse(fs.readFileSync(ps.planJsonPath(rp.id), "utf8")).status === "superseded" && !emptyReason.includes("## Superseded"),
					`status superseded, report has no Superseded heading: ${!emptyReason.includes("## Superseded")}`,
				);
			}
		} finally {
			process.env.HOME = outerHome;
			fs.rmSync(storeHome, { recursive: true, force: true });
		}
	}
}

// ---------------------------------------------------------------- protocol/config/prompts/index helper units (plan §3 gap)
section("helper-units-protocol-config-prompts");
//
// Direct unit tests for the exported protocol/digest/config helpers — the text the
// conductor and workers actually exchange. Until now these symbols (protocolInjection,
// PROTOCOL_CUSTOM_TYPE, resumePreambleLine, kNotation, appendPlanNotes, reportCapsHint)
// were reachable only indirectly through the tool/UI layer. Fake HOME (tmpHome) is
// already in effect; the Plan used here is built with the plan-store creator, never
// hand-rolled (a literal would drift from the real shape and pin a fiction).
{
	const conductorT7 = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/conductor.ts"));
	const promptsT7 = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/prompts.ts"));
	const configT7 = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/config.ts"));
	const indexT7 = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/index.ts"));
	const typesT7 = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/types.ts"));
	const planStoreT7 = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/plan-store.ts"));
	const { protocolInjection, PROTOCOL_CUSTOM_TYPE } = conductorT7;
	const { resumePreambleLine, capToBytes } = promptsT7;
	const { kNotation } = configT7;
	const { appendPlanNotes, reportCapsHint } = indexT7;

	// A real Plan from the plan-store creator under the fake HOME.
	const t7Plan = planStoreT7.createPlan("Helper coverage drill", "/tmp/t7-repo", ["First"], "20261202-000000-t7helpers");
	const ctxWith = (entries) => ({ sessionManager: { buildContextEntries: () => entries } });

	// ---- protocolInjection: the (re)injection predicate ----------------------
	// Load-bearing mechanism: while a plan is active the protocol rides the session as one
	// custom message; before_agent_start re-injects it when MISSING and must EXCLUDE it from
	// re-prompted history when PRESENT. Break the predicate one way and protocol text
	// duplicates into every re-prompt; break it the other and the worker loses its rules.
	check("protocol-custom-type-constant", PROTOCOL_CUSTOM_TYPE === "delegation-protocol", JSON.stringify(PROTOCOL_CUSTOM_TYPE));

	// PRESENT (exact envelope: custom_message + the protocol customType) → nothing to inject
	const presentInjection = protocolInjection(ctxWith([{ type: "custom_message", customType: PROTOCOL_CUSTOM_TYPE, content: "x", display: false }]), t7Plan);
	check("protocol-injection-skipped-when-present", presentInjection === undefined, JSON.stringify(presentInjection)?.slice(0, 80) ?? "undefined");

	// a custom_message of a DIFFERENT customType is not the protocol → re-inject
	const otherType = protocolInjection(ctxWith([{ type: "custom_message", customType: "some-other-extension", content: "x" }]), t7Plan);
	check(
		"protocol-injection-fires-for-other-custom-type",
		otherType?.message?.customType === PROTOCOL_CUSTOM_TYPE && otherType.message.display === false,
		JSON.stringify(otherType?.message?.customType) ?? "undefined",
	);

	// a plain message is not a custom message → re-inject
	const plainMsg = protocolInjection(ctxWith([{ type: "message", role: "user", content: "hello" }]), t7Plan);
	check("protocol-injection-fires-for-plain-message", plainMsg !== undefined && plainMsg.message?.customType === PROTOCOL_CUSTOM_TYPE, plainMsg ? "injected" : "undefined");

	// right customType under the WRONG type field must not count as present (that would
	// silently stop re-injecting a protocol the session never carries)
	const wrongType = protocolInjection(ctxWith([{ type: "message", customType: PROTOCOL_CUSTOM_TYPE, content: "x" }]), t7Plan);
	check("protocol-injection-right-customtype-wrong-type", wrongType !== undefined, wrongType ? "injected" : "undefined");

	// malformed/partial entries must not throw and must not count as present
	let malformedThrew = null;
	let malformed = null;
	try {
		malformed = protocolInjection(ctxWith([null, undefined, {}, { type: "custom_message" }, { customType: PROTOCOL_CUSTOM_TYPE }, "a string", 42]), t7Plan);
	} catch (e) {
		malformedThrew = e;
	}
	check(
		"protocol-injection-malformed-entries-no-throw",
		malformedThrew === null && malformed !== undefined && malformed.message?.customType === PROTOCOL_CUSTOM_TYPE,
		malformedThrew ? malformedThrew.message : malformed ? "injected" : "undefined",
	);

	// a sessionManager that throws (or is absent) reads as "no protocol" — never fatal
	let throwErr = null;
	let throwInject = null;
	try {
		throwInject = protocolInjection(
			{
				sessionManager: {
					buildContextEntries: () => {
						throw new Error("session gone");
					},
				},
			},
			t7Plan,
		);
		throwInject = [throwInject, protocolInjection({}, t7Plan)];
	} catch (e) {
		throwErr = e;
	}
	check(
		"protocol-injection-unreadable-session-means-missing",
		throwErr === null && throwInject !== undefined && throwInject.every((i) => i?.message?.customType === PROTOCOL_CUSTOM_TYPE),
		throwErr ? throwErr.message : "both injected",
	);

	// the injected envelope itself: shape + the plan facts + profile table + k-notated budget
	const inj = protocolInjection(ctxWith([]), t7Plan, "Available model profiles:\n - fast (m, no thinking, · 8k budget)", 90000);
	check(
		"protocol-injection-envelope-shape",
		inj?.message?.customType === "delegation-protocol" &&
			inj.message.display === false &&
			typeof inj.message.content === "string" &&
			inj.message.content.includes(`plan ${t7Plan.id} is ACTIVE`) &&
			inj.message.content.includes("Helper coverage drill") &&
			inj.message.content.trimEnd().endsWith("· 8k budget)"),
		Object.keys(inj?.message ?? {}).join(","),
	);
	const injDefault = protocolInjection(ctxWith([]), t7Plan);
	check(
		"protocol-injection-budget-knotation",
		injDefault.message.content.includes(`${kNotation(typesT7.DEFAULT_CONFIG.contextBudgetTokens)}-token budget`) && inj.message.content.includes("90k-token budget"),
		inj.message.content.match(/Budget: each task defaults to a \S+-token/)?.[0] ?? "(no budget bullet)",
	);

	// ---- kNotation: the number formatting budgets and displays share ----------
	// Exact suffix and the rounding edge at 10k (whole k) and at the 1-decimal band.
	check("k-notation-zero-small", kNotation(0) === "0k" && kNotation(1) === "0k" && kNotation(500) === "0.5k", `${kNotation(0)}/${kNotation(1)}/${kNotation(500)}`);
	check("k-notation-rounds-to-k", kNotation(999) === "1k" && kNotation(1000) === "1k" && kNotation(1024) === "1k", `${kNotation(999)}/${kNotation(1024)}`);
	check(
		"k-notation-decimal-band-rounding-edge",
		kNotation(1449) === "1.4k" && kNotation(1450) === "1.5k" && kNotation(1499) === "1.5k" && kNotation(1500) === "1.5k",
		`${kNotation(1449)}/${kNotation(1450)}`,
	);
	check(
		"k-notation-10k-boundary-whole-k",
		kNotation(9999) === "10k" && kNotation(10000) === "10k" && kNotation(10499) === "10k" && kNotation(10500) === "11k",
		`${kNotation(9999)}/${kNotation(10499)}/${kNotation(10500)}`,
	);
	check("k-notation-large", kNotation(131072) === "131k" && kNotation(1500000) === "1500k", `${kNotation(131072)}/${kNotation(1500000)}`);
	// negative/NaN/Infinity/fraction admit NO live call site (coerceNumber and
	// resolveEffectiveBudget guard positive-finite before kNotation is reached) — pinned as
	// non-throwing behavior documentation, not as a rendering contract.
	check(
		"k-notation-nonpositive-nonfinite-nonthrowing",
		kNotation(-1000) === "-1k" && kNotation(Number.NaN) === "NaNk" && kNotation(Number.POSITIVE_INFINITY) === "Infinityk" && kNotation(1500.4) === "1.5k",
		`${kNotation(-1000)}/${kNotation(Number.NaN)}`,
	);

	// ---- resumePreambleLine: the resume back-link line ------------------------
	// Every resumable status gets its own sentence (per-status phrasing is the point);
	// the reportMissing variant must NEVER imply a handoff report exists.
	const rFailed = resumePreambleLine("t3", "failed");
	const rCancelled = resumePreambleLine("t3", "cancelled");
	const rInterrupted = resumePreambleLine("t3", "interrupted");
	const rUnknown = resumePreambleLine("t3", "aborted-by-kernel");
	const rDoneBudget = resumePreambleLine("t3", "done");
	const rDoneTurns = resumePreambleLine("t3", "done", true);
	const rNoReport = resumePreambleLine("t3", "done", true, true);
	check(
		"resume-line-shape-bullet-names-task",
		[rFailed, rCancelled, rInterrupted, rDoneBudget, rNoReport].every((l) => l.startsWith("- ") && l.includes("This continues task t3")),
		rFailed.slice(0, 60),
	);
	check("resume-line-failed", rFailed.includes("(previous status: failed)") && rFailed.includes("stopped before finishing"), rFailed.slice(-60));
	check("resume-line-cancelled", rCancelled.includes("(previous status: cancelled)") && rCancelled.includes("cancelled mid-work"), rCancelled.slice(-60));
	check("resume-line-interrupted", rInterrupted.includes("(previous status: interrupted)") && rInterrupted.includes("interrupted mid-work"), rInterrupted.slice(-60));
	check(
		"resume-line-unknown-status-quotes-raw-status",
		rUnknown.includes("(previous status: aborted-by-kernel)") && rUnknown.includes("interrupted mid-work"),
		rUnknown.slice(0, 80),
	);
	check(
		"resume-line-done-over-budget",
		rDoneBudget.includes("done, over budget") && rDoneBudget.includes("ran past the context budget") && !rDoneBudget.includes("turn"),
		rDoneBudget.slice(-80),
	);
	check(
		"resume-line-done-over-turns",
		rDoneTurns.includes("over turns — the turn budget ran out") && rDoneTurns.includes("handoff report") && rDoneTurns.includes("fresh turn budget"),
		rDoneTurns.slice(-90),
	);
	check(
		"resume-line-report-missing-wins-over-status",
		rNoReport.includes("wrote NO report") && rNoReport.includes("fresh budget") && !rNoReport.includes("handoff report") && !rNoReport.includes("over turns"),
		rNoReport.slice(0, 90),
	);
	// call-site defaults (WorkingState in buildMissionPrompt): no status → "interrupted";
	// no resumedTaskId at all → NO resume line (git-only working state stays quiet)
	const wsLine = promptsT7
		.buildMissionPrompt({ taskId: "t4", title: "T", mission: "m", workingState: { resumedTaskId: "t3" } })
		.split("\n")
		.find((l) => l.includes("continues task"));
	check("resume-line-callsite-status-defaults-interrupted", wsLine?.includes("previous status: interrupted") === true, wsLine ?? "(no resume line)");
	const wsGitOnly = promptsT7.buildMissionPrompt({ taskId: "t4", title: "T", mission: "m", workingState: { gitState: " M file.txt" } });
	check(
		"resume-line-absent-without-task-id",
		!wsGitOnly.includes("continues task") && wsGitOnly.includes("M file.txt") && wsGitOnly.includes("uncommitted changes"),
		"git-only state → no resume line",
	);
	// the resumed-into/resumed-by PAIR side of the back-link (plan-store.resumedInto) is
	// pinned in the plan-store-runtime-symbols section (resumedinto-* checks above).

	// ---- appendPlanNotes: the standing-rules merge helper ---------------------
	check(
		"append-notes-to-empty",
		appendPlanNotes(undefined, " Rule A. ") === "Rule A." && appendPlanNotes("", "Rule A.") === "Rule A." && appendPlanNotes(" \n ", "Rule A.") === "Rule A.",
		JSON.stringify(appendPlanNotes(undefined, " Rule A. ")),
	);
	check("append-notes-join-blank-line", appendPlanNotes("A.", "B.") === "A.\n\nB.", JSON.stringify(appendPlanNotes("A.", "B.")));
	// dedupe is LINE-wise after trim — the tool description promises it
	check(
		"append-notes-dedup-after-trim",
		appendPlanNotes("A.", "  A.  ") === "A." && appendPlanNotes("A.\n\nB.", "A.") === "A.\n\nB.",
		JSON.stringify(appendPlanNotes("A.", "  A.  ")),
	);
	check(
		"append-notes-dedup-linewise-preserves-order",
		appendPlanNotes("A.\n\nB.", "B.\nC.\nD.") === "A.\n\nB.\n\nC.\n\nD.",
		JSON.stringify(appendPlanNotes("A.\n\nB.", "B.\nC.\nD.")),
	);
	check("append-notes-blank-lines-stripped", appendPlanNotes("\n\nA.\n \n", "\n\nB.\n\n") === "A.\n\nB.", JSON.stringify(appendPlanNotes("\n\nA.\n \n", "\n\nB.\n\n")));
	// unicode survives the merge byte-intact (the helper never re-encodes)
	check(
		"append-notes-unicode-intact",
		appendPlanNotes("🚫 never sed -i.", "🧹 kill what you spawn 🧹") === "🚫 never sed -i.\n\n🧹 kill what you spawn 🧹",
		JSON.stringify(appendPlanNotes("🚫 never sed -i.", "🧹 kill what you spawn 🧹")),
	);
	// The 4096 WRITE cap is enforced by set_plan_notes (pinned by
	// standing-rules-write-over-4096-rejected above), NOT here: the helper must pass text
	// through whole, so the tool can reject with a byte count instead of silently cutting.
	{
		const big = `règle ${"é".repeat(50)}.`.repeat(1000); // >4096 bytes, multi-byte heavy
		const joined = appendPlanNotes("base rule", big);
		check(
			"append-notes-helper-does-not-cap",
			joined.startsWith("base rule\n\n") && Buffer.byteLength(joined, "utf8") === Buffer.byteLength("base rule", "utf8") + 2 + Buffer.byteLength(big, "utf8"),
			`${Buffer.byteLength(joined, "utf8")} bytes`,
		);
	}
	// the INJECTION cap (2048, middle-out) must not split a 4-byte emoji at either cut —
	// the é (2-byte) case is pinned above; surrogate pairs are the split-prone class
	{
		const intact = (s) => !s.includes("\ufffd") && Buffer.from(s, "utf8").toString("utf8") === s;
		const [cEm, rEm] = capToBytes("😀".repeat(500), 200);
		check(
			"cap-bytes-emoji-single-line-no-split",
			rEm > 0 && cEm.startsWith("😀") && cEm.endsWith("😀") && cEm.includes("middle truncated") && intact(cEm) && Buffer.byteLength(cEm, "utf8") <= 200,
			`removed=${rEm} bytes=${Buffer.byteLength(cEm, "utf8")}`,
		);
		const multi = Array.from({ length: 200 }, (_, i) => `rule ${i} 😀 do the thing`).join("\n") + "\n";
		const [cMul, rMul] = capToBytes(multi, 2048);
		check(
			"cap-bytes-emoji-multiline-no-split",
			rMul > 0 && cMul.startsWith("rule 0 😀") && cMul.trimEnd().endsWith("do the thing") && intact(cMul),
			`removed=${rMul} bytes=${Buffer.byteLength(cMul, "utf8")}`,
		);
	}

	// ---- reportCapsHint: the digest/report cap hint text ----------------------
	// The dangerous direction is a hint that lies about the numbers (the byte budget is
	// what makes five attachments a hard rejection), so pin both sources: derived from the
	// merged GLOBAL config, and the built-in defaults when that config is broken.
	{
		const globalCfgFile = path.join(tmpHome, ".pi", "agent", "delegation.json");
		const originalGlobal = fs.readFileSync(globalCfgFile, "utf8");
		const D = typesT7.DEFAULT_CONFIG;
		try {
			// derived from config: configured numbers must appear verbatim
			fs.writeFileSync(globalCfgFile, JSON.stringify({ reportCapBytes: 12345, maxAttachedReportBytes: 54321 }));
			const derived = reportCapsHint();
			check("caps-hint-quotes-configured-bytes", derived.includes("capped on disk at 12345 bytes") && derived.includes("under 54321 bytes"), derived.slice(0, 120));
			// broken global config (bad defaultProfile) must NOT crash registration and must
			// fall back to the built-in defaults, quoted exactly
			fs.writeFileSync(globalCfgFile, JSON.stringify({ defaultProfile: "ghost", reportCapBytes: 12345 }));
			let hintErr = null;
			let fallback = null;
			try {
				fallback = reportCapsHint();
			} catch (e) {
				hintErr = e;
			}
			check(
				"caps-hint-falls-back-to-defaults-on-bad-config",
				hintErr === null && fallback.includes(`capped on disk at ${D.reportCapBytes} bytes`) && fallback.includes(`under ${D.maxAttachedReportBytes} bytes`),
				hintErr ? hintErr.message : fallback.slice(0, 120),
			);
			// the hint's actual purpose: tell the conductor the on-disk alternative to attaching
			check(
				"caps-hint-names-middleout-and-path-alternative",
				derived.includes("middle-out") && /report paths in the mission/i.test(derived) && derived.includes("tasks/<taskId>/report.md"),
				derived.slice(-160),
			);
		} finally {
			fs.writeFileSync(globalCfgFile, originalGlobal);
		}
		// with the suite's fixture config restored, the hint agrees with loadConfig()
		const merged = configT7.loadConfig();
		const restored = reportCapsHint();
		check(
			"caps-hint-matches-merged-config",
			restored.includes(`capped on disk at ${merged.reportCapBytes} bytes`) && restored.includes(`under ${merged.maxAttachedReportBytes} bytes`),
			restored.slice(0, 90),
		);
	}
}

// ---------------------------------------------------------------- dev-command arg parsing
section("dev-command parsing (/delegation-test --resume)");

{
	const { parseDelegationTestResume } = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "index.ts"));
	const ID = "20261202-213922-index-ts-tail";
	const r = (s) => parseDelegationTestResume(s);

	// the regression: `[:tN]` must actually bind a task. The shipped pattern used a greedy
	// `(\S+)` for the plan id, which swallowed ":t2" (the whole token is non-space), so the task
	// group never bound and the form the usage line advertises degraded to an unloadable plan id.
	const withTask = r(`--resume ${ID}:t2`);
	check("resume-task-suffix-binds", withTask?.planId === ID && withTask?.taskId === "t2", JSON.stringify(withTask));
	check("resume-task-suffix-multidigit", r(`--resume ${ID}:t12`)?.taskId === "t12", JSON.stringify(r(`--resume ${ID}:t12`)));
	// and the plan-only form must stay plan-only, not invent a task
	const planOnly = r(`--resume ${ID}`);
	check("resume-plan-only-has-no-task", planOnly?.planId === ID && planOnly?.taskId === undefined, JSON.stringify(planOnly));
	// the id must survive whole (slug digits and hyphens included) — a group that stopped early
	// would look like a pass while loading the wrong plan
	check("resume-plan-id-not-truncated", planOnly?.planId === ID && !planOnly?.planId.includes(":"), String(planOnly?.planId));

	// surrounding whitespace is the caller's trim, not part of the id
	const trimmed = r(`   --resume   ${ID}:t3   `);
	check("resume-tolerates-surrounding-whitespace", trimmed?.planId === ID && trimmed?.taskId === "t3", JSON.stringify(trimmed));

	// --- non-resume input must return null so it falls through as a MISSION, not error out ---
	for (const [name, s] of [
		["resume-plain-mission-is-null", "write the parser and its tests"],
		["resume-flag-alone-is-null", "--resume"],
		["resume-missing-id-is-null", "--resume   "],
		["resume-empty-is-null", ""],
		["resume-lookalike-flag-is-null", `--resumeX ${ID}`],
		["resume-trailing-token-is-null", `--resume ${ID} extra`],
		["resume-space-before-task-is-null", `--resume ${ID} :t2`],
	]) {
		check(name, r(s) === null, JSON.stringify(s));
	}

	// --- malformed task suffixes must NOT silently become a plan-only resume: a wrong-but-
	// accepted parse would resume the wrong thing, which is worse than falling through ---
	for (const [name, s] of [
		["resume-non-t-suffix-is-null", `--resume ${ID}:9`],
		["resume-non-numeric-task-is-null", `--resume ${ID}:tx`],
		["resume-empty-suffix-is-null", `--resume ${ID}:`],
		["resume-colon-only-is-null", "--resume :t2"],
		["resume-uppercase-task-is-null", `--resume ${ID}:T2`],
		// documented consequence of excluding `:` from the plan-id group: a slug containing a
		// colon is not a plan id this tool can accept. Plan ids are `YYYYMMDD-HHMMSS-<slug>`.
		["resume-colon-in-slug-is-null", "--resume 2026-12-02:odd:t2"],
	]) {
		check(name, r(s) === null, JSON.stringify(s));
	}
}

// ---------------------------------------------------------------- cleanup
section("cleanup");

const failures = check.failures;
console.log(failures === 0 ? "ALL TOOLS TESTS PASSED" : `${failures} FAILURES`);
fs.rmSync(tmpHome, { recursive: true, force: true });
process.exit(failures === 0 ? 0 : 1);
