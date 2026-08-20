/**
 * PiDelegation — conductor tools unit tests (M2+M3; no LLM, no network).
 *
 * Run from anywhere:  node test/tools.test.mjs
 *
 * Loads the extension entry via pi's bundled jiti (see guards.test.mjs) with a
 * fake ExtensionAPI + fake HOME, and drives the plan lifecycle tools:
 * start_plan → plan_status → set_outlook → dispatch_task validation →
 * complete_plan → ownership release, plus protocol injection.
 * M3 adds: /plan command registration + non-TUI text summary, outlook
 * staleness heuristic, plan summary text, dispatch_task tool-row renderers
 * (live partial + expanded result), and a headless /plan overlay pass.
 *
 * NOTE: dispatch_task is NOT run end-to-end here (it spawns a real worker);
 * its live behavior is covered by the M2/M3 verification plans + guards.test.mjs.
 */
import { createRequire } from "node:module";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function findJiti() {
	const candidates = [];
	if (process.env.PI_JITI) candidates.push(process.env.PI_JITI);
	try {
		const piBin = execSync("which pi", { encoding: "utf8" }).trim();
		const real = fs.realpathSync(piBin);
		candidates.push(path.join(path.dirname(real), "..", "node_modules", "jiti", "lib", "jiti.mjs"));
	} catch {
		/* no pi on PATH */
	}
	candidates.push(
		path.join(os.homedir(), ".local", "lib", "node_modules", "@earendil-works", "pi-coding-agent", "node_modules", "jiti", "lib", "jiti.mjs"),
	);
	for (const c of candidates) if (c && fs.existsSync(c)) return c;
	throw new Error("cannot locate pi's bundled jiti (set PI_JITI)");
}

const { createJiti } = await import(new URL(`file://${findJiti()}`).href);

// Real home first (for locating pi's packages), then fake HOME so plans +
// agent config never touch the real ~/.pi
const realHome = os.homedir();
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

const piBase = path.join(
	realHome,
	".local", "lib", "node_modules", "@earendil-works", "pi-coding-agent", "node_modules",
);
const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": stubFile,
		"typebox": path.join(piBase, "typebox", "build", "index.mjs"),
		"@earendil-works/pi-tui": path.join(piBase, "@earendil-works", "pi-tui", "dist", "index.js"),
	},
});

const { default: registerExtension } = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation", "index.ts"));

// ---------------------------------------------------------------- fakes

const scratchRepo = path.join(tmpHome, "scratch-repo");
fs.mkdirSync(scratchRepo, { recursive: true });

const fakeSessionFile = path.join(tmpHome, "sessions", "fake-session.jsonl");

const tools = {};
const commands = {};
const eventHandlers = {};
const sentMessages = [];
// pi makes freshly registered tools active by default; session_start's
// refreshPlanTools must trim the plan-driving ones while no plan is active
let activeTools = ["read", "bash", "edit", "write", "grep", "find", "ls", "start_plan", "dispatch_task", "set_outlook", "complete_plan", "plan_status"];
const widgetCalls = [];
const notifications = [];

const fakePi = {
	on: (name, handler) => {
		(eventHandlers[name] ??= []).push(handler);
	},
	registerTool: (def) => {
		tools[def.name] = def;
	},
	registerCommand: (name, def) => {
		commands[name] = def;
	},
	getActiveTools: () => [...activeTools],
	setActiveTools: (names) => {
		activeTools = [...names];
	},
	sendMessage: (msg, _opts) => {
		sentMessages.push(msg);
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

let failures = 0;
const check = (name, cond, extra = "") => {
	console.log(`${cond ? "PASS" : "FAIL"} ${name}${extra ? ` — ${extra}` : ""}`);
	if (!cond) failures++;
};

const readPlan = (id) => JSON.parse(fs.readFileSync(path.join(tmpHome, ".pi", "plans", id, "plan.json"), "utf8"));
let secondPlanId = null;

// all five tools registered
check(
	"tools-registered",
	["start_plan", "dispatch_task", "set_outlook", "complete_plan", "plan_status"].every((n) => tools[n]),
	Object.keys(tools).join(","),
);

// plan-driving tools inactive without a plan
check(
	"tools-hidden-when-idle",
	!activeTools.includes("dispatch_task") && !activeTools.includes("complete_plan") && activeTools.includes("start_plan"),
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
	check("start-plan-protocol-sent", sentMessages.some((m) => m.customType === "delegation-protocol"), `${sentMessages.length} message(s)`);
	check("plan-tools-activated", activeTools.includes("dispatch_task") && activeTools.includes("set_outlook") && activeTools.includes("complete_plan"), activeTools.join(","));
	check("widget-set", widgetCalls.some(([, l]) => Array.isArray(l) && l[0].includes("idle")), JSON.stringify(widgetCalls.at(-1)));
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

// plan_status shows the active plan
{
	const res = await tools.plan_status.execute("tc3", {}, new AbortController().signal, () => {}, fakeCtx);
	const text = res.content[0].text;
	check("plan-status", text.includes(`Active plan: ${planId}`) && text.includes("outlook (2): A · B"), text.slice(0, 80));
}

// set_outlook replaces the outlook
{
	await tools.set_outlook.execute("tc4", { titles: ["A2", "B2", "C2"] }, new AbortController().signal, () => {}, fakeCtx);
	check("set-outlook", readPlan(planId).outlook.join(",") === "A2,B2,C2", readPlan(planId).outlook.join(","));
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
		// no task may have been created for the rejected dispatch
		check("dispatch-attach-overflow-no-task", JSON.parse(fs.readFileSync(pj, "utf8")).tasks.length === 1);
	}
}

// protocol (re)injection via before_agent_start
{
	const handler = eventHandlers.before_agent_start?.at(-1);
	check("before-agent-start-registered", typeof handler === "function");
	const injection = await handler({}, fakeCtx);
	check(
		"protocol-injected-when-missing",
		injection?.message?.customType === "delegation-protocol" && injection.message.display === false,
		injection?.message ? "message" : "none",
	);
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
		reportText.includes("## Summary") && reportText.includes("Summary of verification.") &&
			reportText.includes("## Open Issues / Needs Decision") && reportText.includes("## Plan commits"),
		reportText.slice(0, 60).replace(/\n/g, " "),
	);
	check("plan-tools-deactivated", !activeTools.includes("dispatch_task") && !activeTools.includes("complete_plan"), activeTools.join(","));
	check("widget-cleared", widgetCalls.at(-1)?.[1] === undefined, JSON.stringify(widgetCalls.at(-1)));
	check("notification", notifications.some(([t, l]) => t.includes("completed") && l === "info"), JSON.stringify(notifications.at(-1)));

	// ownership released → a new plan can start in the same session
	const res2 = await tools.start_plan.execute("tc8", { goal: "After completion" }, new AbortController().signal, () => {}, fakeCtx);
	check("ownership-released", res2.details.planId !== planId && readPlan(res2.details.planId).status === "active", res2.details.planId);
	secondPlanId = res2.details.planId;
}

// ---------------------------------------------------------------- M3 checks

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
	check(
		"stale-outlook-markers",
		m.get(0) === "t1" && m.get(1) === "t2" && !m.has(2) && !m.has(3),
		JSON.stringify([...m.entries()]),
	);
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
		{ content: [{ type: "text", text: "x" }], details: { live: { taskId: "t4", title: "Polish chapter04", toolLine: "→ bash wc -l f.md", tail: "working on it", peakContextTokens: 41234, budgetTokens: 96000, turns: 3 } } },
		{ expanded: false, isPartial: true },
		fakeTheme,
	);
	const ptext = live.render(160).join("\n");
	check(
		"render-row-live",
		ptext.includes("⏳ t4 Polish chapter04") && ptext.includes("→ bash wc -l f.md") && ptext.includes("ctx 41k/96k") && ptext.includes("turn 3"),
		ptext.replace(/\n/g, " | ").slice(0, 120),
	);
	const details = {
		status: "done", taskId: "t1", title: "Scan", digest: "### Digest\n- a\n- b\n- c\n- d",
		changedFiles: ["x.md", "y.md"], turns: 2, peakContextTokens: 41234,
		usage: { input: 1000, output: 200, cacheRead: 3000, cacheWrite: 0 },
		reportPath: "/tmp/r.md", durationMs: 123456, openIssues: ["decide X"],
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
	const overlayReport = path.join(tmpHome, "overlay-report.md");
	fs.writeFileSync(overlayReport, Array.from({ length: 200 }, (_, i) => `line ${i + 1}: some report content`).join("\n"));
	const fakePlan = {
		id: "20260819-000000-overlay-test",
		goal: "Overlay unit test",
		repo: scratchRepo,
		status: "active",
		outlook: ["Polish chapter03", "Fix typos", "Keep me"],
		tasks: [
			{ id: "t1", title: "Polish chapter03", status: "done", reportPath: overlayReport, peakContextTokens: 41234, turns: 3, startedAt: new Date(Date.now() - 120000).toISOString(), endedAt: new Date(Date.now() - 60000).toISOString() },
			{ id: "t2", title: "Fix typos in ch05", status: "failed", failureReason: "max_turns", turns: 60 },
		],
	};
	let closed = false;
	let renders = 0;
	const tui = { requestRender: () => renders++, terminal: { columns: 160, rows: 40 } };
	const comp = new ui.PlanOverlayComponent({
		tui,
		theme: fakeTheme,
		done: () => {
			closed = true;
		},
		getSnapshot: () => ({ plan: fakePlan, recoverable: [], running: null, liveLines: ["→ bash ls", "… thinking", "hello world"] }),
	});
	const out = comp.render(160).join("\n");
	check(
		"overlay-main-view",
		out.includes("PLAN 20260819-000000-overlay-test — active") && out.includes("goal: Overlay unit test") &&
		out.includes("TASKS") && out.includes("OUTLOOK (3)") && out.includes("‹ran as t1›") &&
		out.includes("✓ t1") && out.includes("✗ t2") && out.includes("max_turns") && out.includes("r:report") && out.includes("esc close"),
		out.split("\n").slice(0, 6).join(" ").slice(0, 140),
	);
	// selection move + open report pager
	comp.handleInput("j");
	comp.handleInput("k"); // back to t1
	comp.handleInput("r");
	const rep = comp.render(160).join("\n");
	check("overlay-report-pager", rep.startsWith("REPORT —") && rep.includes("lines 1–32 of 200") && rep.includes("line 5: some report content"), rep.split("\n").pop()?.slice(0, 100));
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
		getSnapshot: () => ({ plan: fakePlan, recoverable: [], running: { taskId: "t3", startedAt: new Date(Date.now() - 12000).toISOString(), peakContextTokens: 5000, turns: 2 }, liveLines: ["→ bash ls", "… thinking", "hello world"] }),
	});
	comp2.handleInput("l");
	const liv = comp2.render(160).join("\n");
	check("overlay-live-tail", liv.includes("LIVE TAIL — t3 running") && liv.includes("→ bash ls") && liv.includes("hello world") && liv.includes("3 line(s) buffered"), liv.split("\n").slice(0, 4).join(" ").slice(0, 120));
	comp2.handleInput("\x1b");
	comp2.handleInput("q");
	check("overlay-close", closed2 === true);
	comp2.dispose();
	check("overlay-interval-runs", renders > 0, `${renders} re-render(s)`);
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
	check("plan-status-stale-listing", text.includes("No active plan") && text.includes("Non-terminal plans on disk") && text.includes(secondPlanId), text.slice(0, 120).replace(/\n/g, " "));
}

// ---------------------------------------------------------------- cleanup

console.log(failures === 0 ? "ALL TOOLS TESTS PASSED" : `${failures} FAILURES`);
fs.rmSync(tmpHome, { recursive: true, force: true });
process.exit(failures === 0 ? 0 : 1);
