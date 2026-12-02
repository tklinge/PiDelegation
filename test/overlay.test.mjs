/**
 * PiDelegation — /plan overlay pager unit tests (no LLM, no network).
 *
 * Run from anywhere:  node test/overlay.test.mjs
 *
 * Covers: mission wrapping, report wrapping, transcript-backed live view
 * (stick-to-tail, hold position across growth, end re-sticks, partial tail
 * line) and the liveLines fallback; plus direct unit tests of the pure
 * formatters (ctx bar/pct/fill, warning tier, token/duration formatting,
 * status icons, usage string, plan slug), scoutWidgetLines, and the guarded
 * UI wrappers (setPlanWidget/setScoutWidget/clearPlanWidget/notifyUser).
 *
 * Uses pi's bundled jiti to load the extension's TS directly. Locate jiti via
 * PI_JITI env var, or auto-derive from `which pi` (shared harness:
 * test/helpers/harness.mjs — jiti locator with pi-pkg-root discovery, watchdog,
 * check counter).
 */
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

const { jiti: jitiPath, piPkgRoot } = findJiti({ wantPiPkgRoot: true });
// Fake HOME (set before importing the extension) so the plan-dir path
// verification (~/.pi/plans) never touches the real ~/.pi. findJiti() above
// already located pi's packages under the real home.
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pideleg-overlay-home-"));
process.env.HOME = tmpHome;
const { createJiti } = await importCreateJiti(jitiPath);
// ui.ts imports @earendil-works/pi-tui (pi's own node_modules) and, via
// plan-store.ts, @earendil-works/pi-coding-agent (CONFIG_DIR_NAME only) —
// alias both so jiti can resolve them (the repo has no node_modules of its own).
const piTuiPath =
	piPkgRoot && fs.existsSync(path.join(piPkgRoot, "node_modules", "@earendil-works", "pi-tui")) ? path.join(piPkgRoot, "node_modules", "@earendil-works", "pi-tui") : undefined;
const stubFile = path.join(tmpHome, "pi-coding-agent-stub.mjs");
fs.writeFileSync(
	stubFile,
	`import * as path from "node:path";
import * as os from "node:os";
export const CONFIG_DIR_NAME = ".pi";
export const getAgentDir = () => path.join(os.homedir(), CONFIG_DIR_NAME, "agent");
`,
);
const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": stubFile,
		...(piTuiPath ? { "@earendil-works/pi-tui": piTuiPath } : {}),
	},
});
const {
	PlanOverlayComponent,
	turnBar,
	turnFill,
	turnPct,
	turnWarningTier,
	widgetLines,
	ctxBar,
	ctxFill,
	ctxPct,
	ctxWarningTier,
	formatTokensK,
	formatDuration,
	taskDurationLabel,
	taskStatusIcon,
	usageString,
	planSlug,
	scoutWidgetLines,
	setPlanWidget,
	setScoutWidget,
	clearPlanWidget,
	notifyUser,
} = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/ui.ts"));

const check = createCheck(wd);

// ---------------------------------------------------------------- fakes
section("fakes");

const UP = "\x1b[A";
const END = "\x1b[F";
const COLS = 80;
const ROWS = 30;
const PAGE = Math.max(4, Math.min(40, ROWS - 8)); // 22

/** Overlay with a controllable snapshot. Tracks done() calls. */
function mkOverlay(snap) {
	let current = snap;
	let doneCalls = 0;
	const ov = new PlanOverlayComponent({
		tui: { requestRender() {}, terminal: { columns: COLS, rows: ROWS } },
		theme: { fg: (_c, t) => t, bold: (t) => t },
		done() {
			doneCalls++;
		},
		getSnapshot: () => current,
	});
	return {
		ov,
		set(s) {
			current = s;
		},
		out() {
			return ov.render(COLS);
		},
		done() {
			return doneCalls;
		},
	};
}

/**
 * Collect every line of a report/mission-style pager by scrolling with `j`:
 * reconstructs the full wrapped body from the `lines A–B of N` status line.
 */
function collectPages(ov, width, maxPages = 30) {
	const map = new Map();
	let a = -1;
	for (let i = 0; i < maxPages; i++) {
		const o = ov.render(width);
		const st = /lines (\d+)–(\d+) of (\d+)/.exec(o[o.length - 1]);
		if (!st) break;
		const A = +st[1];
		o.slice(1, -1).forEach((l, idx) => {
			if (!map.has(A + idx)) map.set(A + idx, l);
		});
		if (A === a) break;
		a = A;
		ov.handleInput("j");
	}
	return [...map.values()];
}

// ---------------------------------------------------------------- fixtures
section("fixtures");

const plan = {
	id: "20260825-000000-test",
	status: "running",
	goal: "test goal",
	repo: "/tmp/repo",
	createdAt: "2026-08-25T00:00:00.000Z",
	updatedAt: "2026-08-25T00:00:00.000Z",
	outlook: [],
	tasks: [],
};
const running = { taskId: "t1", startedAt: new Date().toISOString(), peakContextTokens: 5000 };
const baseSnap = () => ({ plan, recoverable: [], running, liveLines: [] });

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pideleg-overlay-"));

/** Minimal session.jsonl writer: one assistant text message per line. */
function writeSession(p, texts, startIdx = 0) {
	const lines = [JSON.stringify({ type: "session", version: 3, id: "abc12345-0000-0000-0000-000000000000", timestamp: "2026-08-25T00:00:00.000Z", cwd: "/tmp" })];
	let prev = "hdr";
	texts.forEach((t, i) => {
		const id = String(startIdx + i + 1).padStart(8, "0");
		lines.push(
			JSON.stringify({
				type: "message",
				id,
				parentId: prev,
				timestamp: `2026-08-25T00:00:0${(i % 10) + 1}.000Z`,
				message: { role: "assistant", content: [{ type: "text", text: t }] },
			}),
		);
		prev = id;
	});
	fs.writeFileSync(p, lines.join("\n") + "\n", "utf8");
}

// ---------------------------------------------------------------- 1. mission wrapping
section("1. mission wrapping");

{
	const words = Array.from({ length: 30 }, (_, i) => `word${"x".repeat(5)}${String(i).padStart(2, "0")}`);
	const MISSION = words.join(" "); // single ~420-char line
	const task = { id: "t1", title: "task one", status: "running", mission: MISSION };
	plan.tasks = [task];
	const h = mkOverlay(baseSnap());
	h.ov.handleInput("m");
	const first = h.out();
	check("mission-header", first[0].startsWith("MISSION — t1 task one"), first[0]);
	const body = first.slice(1, -1);
	check("mission-wraps-to-multiple-lines", body.length >= 4, `lines=${body.length}`);
	check(
		"mission-lines-fits-width",
		body.every((l) => l.length <= COLS),
		`longest=${Math.max(...body.map((l) => l.length))}`,
	);
	const st = /lines (\d+)–(\d+) of (\d+)/.exec(first[first.length - 1]);
	check("mission-status-line", st !== null && +st[3] >= 4, first[first.length - 1]);
	// full text recoverable by scrolling: reconstruct all wrapped lines
	const full = collectPages(h.ov, COLS).join("\n").replace(/\n/g, " ");
	check("mission-full-text-recoverable", full === MISSION.replace(/\s+/g, " ").trim(), `len=${full.length} vs ${MISSION.length}`);
	check(
		"mission-all-words-present",
		words.every((w) => full.includes(w)),
		"",
	);
	h.ov.dispose();
}

// ---------------------------------------------------------------- 2. report wrapping
section("2. report wrapping");

{
	// report at its STANDARD location (<planDir>/tasks/<id>/report.md): the
	// pager verifies recorded report paths against the plan dir
	const reportPath = path.join(tmpHome, ".pi", "plans", plan.id, "tasks", "t1", "report.md");
	fs.mkdirSync(path.dirname(reportPath), { recursive: true });
	const longRun = "Y".repeat(300);
	const REPORT = `Short intro line.\n${longRun}\nEnd of report.\n`;
	fs.writeFileSync(reportPath, REPORT, "utf8");
	const task = { id: "t1", title: "task one", status: "done", mission: "m", reportPath };
	plan.tasks = [task];
	const h = mkOverlay(baseSnap());
	h.ov.handleInput("r");
	const first = h.out();
	check("report-header", first[0].startsWith("REPORT — "), first[0]);
	const body = first.slice(1, -1);
	check("report-wraps-to-multiple-lines", body.length >= 5, `lines=${body.length}`);
	check(
		"report-lines-fits-width",
		body.every((l) => l.length <= COLS),
		`longest=${Math.max(...body.map((l) => l.length))}`,
	);
	// the 300-char token hard-splits into 80/80/80/60 wrapped lines
	const y = (n) => "Y".repeat(n);
	// trailing empty string = the file's final newline
	const EXPECTED = ["Short intro line.", y(80), y(80), y(80), y(60), "End of report.", ""].join("\n");
	const full = collectPages(h.ov, COLS).join("\n");
	check("report-full-text-recoverable", full === EXPECTED, JSON.stringify(full.slice(0, 80)));
	check("report-long-run-reassembled", full.split("\n").slice(1, 5).join("") === longRun, `lines=${full.split("\n").length}`);
	h.ov.dispose();
}

// ---------------------------------------------------------------- 3. live transcript
section("3. live transcript");

{
	const sessionPath = path.join(dir, "session.jsonl");
	const alpha = (n) => `alpha ${String(n).padStart(2, "0")}`;
	writeSession(
		sessionPath,
		Array.from({ length: 30 }, (_, i) => alpha(i + 1)),
	);
	const snap = { ...baseSnap(), livePath: sessionPath, livePartial: null };
	const h = mkOverlay(snap);
	h.ov.handleInput("l");
	const first = h.out();
	check("live-header", first[0].startsWith("LIVE — t1 running"), first[0]);
	const body = first.slice(1, -1);
	check("live-stuck-shows-last-page", body.length === PAGE && body[0] === alpha(9) && body.at(-1) === alpha(30), `top=${body[0]} bottom=${body.at(-1)} n=${body.length}`);
	check("live-stuck-status", first[first.length - 1].includes("30 line(s) · at tail") && first[first.length - 1].includes("live"), first[first.length - 1]);

	// up releases the stick
	h.ov.handleInput(UP);
	const back = h.out();
	const backBody = back.slice(1, -1);
	check("live-up-releases-stick", backBody[0] === alpha(8) && backBody.at(-1) === alpha(29), `top=${backBody[0]} bottom=${backBody.at(-1)}`);
	check("live-scrolled-back-status", /line 8 of 30 · scrolled back — ↓\/end to return to tail/.test(back[back.length - 1]), back[back.length - 1]);

	// transcript GREWS (worker appends) → position is held
	const more = Array.from({ length: 10 }, (_, i) => alpha(31 + i));
	fs.appendFileSync(
		sessionPath,
		more
			.map((t) =>
				JSON.stringify({
					type: "message",
					id: String(30 + more.indexOf(t) + 1).padStart(8, "0"),
					parentId: "prev",
					timestamp: "2026-08-25T00:01:00.000Z",
					message: { role: "assistant", content: [{ type: "text", text: t }] },
				}),
			)
			.join("\n") + "\n",
		"utf8",
	);
	const grew = h.out();
	const grewBody = grew.slice(1, -1);
	check("live-growth-holds-position", grewBody[0] === alpha(8) && grewBody.at(-1) === alpha(29), `top=${grewBody[0]} bottom=${grewBody.at(-1)}`);
	check("live-growth-counts-new-lines", /line 8 of 40/.test(grew[grew.length - 1]), grew[grew.length - 1]);

	// in-flight partial tail line is appended last (visible while stuck at tail)
	h.set({ ...snap, livePartial: "streaming partial line" });
	const part = h.out();
	check("live-partial-counted-while-scrolled-back", /line 8 of 41/.test(part[part.length - 1]), part[part.length - 1]);

	// end re-sticks → tail of the grown transcript, partial line visible at bottom
	h.ov.handleInput(END);
	const end = h.out();
	const endBody = end.slice(1, -1);
	check("live-end-resticks", endBody.at(-1) === "streaming partial line" && endBody[0] === alpha(20), `top=${endBody[0]} bottom=${endBody.at(-1)}`);
	check("live-restuck-status", end[end.length - 1].includes("41 line(s) · at tail"), end[end.length - 1]);
	h.ov.dispose();
}

// ---------------------------------------------------------------- 3b. live thinking collapse + T toggle
section("3b. live thinking collapse");

{
	const sessionPath = path.join(dir, "think.jsonl");
	const thinkMsg = {
		type: "message",
		id: "00000001",
		parentId: "root",
		timestamp: "2026-08-25T00:02:00.000Z",
		message: {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "step one of the plan\nstep two of the plan\nstep three of the plan" },
				{ type: "text", text: "work line A" },
				{ type: "text", text: "work line B" },
				{ type: "text", text: "work line C" },
			],
		},
	};
	fs.writeFileSync(sessionPath, JSON.stringify(thinkMsg) + "\n", "utf8");
	const snap = { ...baseSnap(), livePath: sessionPath, livePartial: null };
	const h = mkOverlay(snap);
	h.ov.handleInput("l");
	let out = h.out();
	// default: raw per-line `◆ …` dump
	check(
		"live-thinking-raw-default",
		out.filter((l) => l.startsWith("◆ ")).length === 3 && out.some((l) => l.includes("step one of the plan")),
		JSON.stringify(out.filter((l) => l.startsWith("◆ "))),
	);
	check("live-thinking-count-raw", /6 line\(s\) · at tail/.test(out[out.length - 1]), out[out.length - 1]);
	check("live-thinking-footer-on-default", out[out.length - 1].includes("t thinking on"), out[out.length - 1]);
	// T → collapsed marker
	h.ov.handleInput("t");
	out = h.out();
	check("live-thinking-collapsed-on-toggle", out.includes("◆ thinking (3 lines)") && !out.some((l) => l.includes("step one of the plan")), JSON.stringify(out));
	check("live-thinking-count-collapsed", /4 line\(s\) · at tail/.test(out[out.length - 1]), out[out.length - 1]);
	check("live-thinking-footer-off", out[out.length - 1].includes("t thinking off"), out[out.length - 1]);
	// T again → raw (cache invalidated, body back to per-line form)
	h.ov.handleInput("t");
	out = h.out();
	check("live-thinking-back-to-raw", out.filter((l) => l.startsWith("◆ ")).length === 3 && /6 line\(s\) · at tail/.test(out[out.length - 1]), out[out.length - 1]);
	// perf fix: wrapped output is cached per width, so 500ms refreshes skip re-wrapping
	check("live-wrap-cache-populated", Array.isArray(h.ov.liveCache?.wrapped?.get?.(COLS)), `widths=${JSON.stringify(h.ov.liveCache ? [...h.ov.liveCache.wrapped.keys()] : null)}`);
	h.ov.dispose();
}

// ---------------------------------------------------------------- 4. liveLines fallback
section("4. liveLines fallback");

{
	const snap = { plan: null, recoverable: [], running, liveLines: ["buffer line a", "buffer line b", "buffer line c"] };
	const h = mkOverlay(snap);
	h.ov.handleInput("l");
	const out = h.out();
	const body = out.slice(1, -1);
	check("fallback-no-livepath-uses-buffer", JSON.stringify(body) === JSON.stringify(["buffer line a", "buffer line b", "buffer line c"]), JSON.stringify(body));
	check("fallback-status", out[out.length - 1].includes("3 line(s) · at tail"), out[out.length - 1]);
	h.ov.dispose();
}

// empty transcript (run just started) also falls back to liveLines
{
	const emptyPath = path.join(dir, "empty.jsonl");
	fs.writeFileSync(emptyPath, "", "utf8");
	const snap = { plan: null, recoverable: [], running, liveLines: ["early line"], livePath: emptyPath, livePartial: null };
	const h = mkOverlay(snap);
	h.ov.handleInput("l");
	const out = h.out();
	const body = out.slice(1, -1);
	check("fallback-empty-transcript-uses-buffer", JSON.stringify(body) === JSON.stringify(["early line"]), JSON.stringify(body));
	h.ov.dispose();
}

// ---------------------------------------------------------------- 5. key table (ctrl-a / ctrl-e / ctrl-c)
section("5. key table (ctrl-a / ctrl-e / ctrl-c)");

{
	// Report pager with 50 lines: scroll down, then test home/end/ctrl-c
	const task = { id: "t1", title: "key table", status: "done", mission: "m" };
	const reportPath = path.join(tmpHome, ".pi", "plans", plan.id, "tasks", "t1", "report.md");
	fs.mkdirSync(path.dirname(reportPath), { recursive: true });
	const lines = Array.from({ length: 50 }, (_, i) => `line ${String(i).padStart(2, "0")} ` + "x".repeat(50));
	fs.writeFileSync(reportPath, lines.join("\n") + "\n", "utf8");
	task.reportPath = reportPath;
	plan.tasks = [task];
	const h = mkOverlay(baseSnap());

	// Enter report view, scroll down 5 lines
	h.ov.handleInput("r");
	for (let i = 0; i < 5; i++) h.ov.handleInput("j");
	let out = h.out();
	check("key-table-scrolled", /lines 6–/.test(out[out.length - 1]), out[out.length - 1]);

	// \x01 (ctrl-a / home) → offset returns to 0
	h.ov.handleInput("\x01");
	out = h.out();
	check("key-table-ctrl-a-home", /lines 1–/.test(out[out.length - 1]), out[out.length - 1]);

	// \x05 (ctrl-e / end) → full last page (window top = max(0, total - page))
	h.ov.handleInput("\x05");
	out = h.out();
	const mEnd = /lines (\d+)–(\d+) of (\d+)/.exec(out[out.length - 1]);
	check("key-table-ctrl-e-reaches-end", mEnd !== null && +mEnd[2] === +mEnd[3], out[out.length - 1]);
	// Full last page: first visible line = max(1, total - page + 1)
	if (mEnd) {
		const total = +mEnd[3];
		const expectedTop = Math.max(1, total - PAGE + 1);
		check("key-table-ctrl-e-full-last-page", +mEnd[1] === expectedTop, `total=${total}, expected top=${expectedTop}, got ${mEnd[1]}`);
	}

	// \x03 (ctrl-c) in sub-view → back to main
	h.ov.handleInput("\x03");
	out = h.out();
	check(
		"key-table-ctrl-c-subview-back",
		out.some((l) => l.includes("TASKS")),
		out.slice(0, 2).join(" | "),
	);

	// \x03 (ctrl-c) in main → done() called
	h.ov.handleInput("\x03");
	check("key-table-ctrl-c-main-done", h.done() > 0, `done calls: ${h.done()}`);

	h.ov.dispose();
}

// ---------------------------------------------------------------- 6. end uniformity (report / mission / goal)
section("6. end uniformity (report / mission / goal)");

{
	const task = { id: "t1", title: "end test", status: "done", mission: ("m ".repeat(30) + " ").repeat(10).trim() };
	const reportPath = path.join(tmpHome, ".pi", "plans", plan.id, "tasks", "t1", "report.md");
	fs.mkdirSync(path.dirname(reportPath), { recursive: true });
	fs.writeFileSync(reportPath, Array.from({ length: 45 }, (_, i) => `r${String(i).padStart(2, "0")} ` + "y".repeat(60)).join("\n") + "\n", "utf8");
	task.reportPath = reportPath;
	plan.tasks = [task];
	plan.goal = Array.from({ length: 40 }, (_, i) => `goal line ${String(i).padStart(2, "0")} ` + "z".repeat(50)).join(" ");
	const h = mkOverlay(baseSnap());

	// Report pager: from top, one end → full last page
	h.ov.handleInput("r");
	h.ov.handleInput("\x05");
	let out = h.out();
	let m = /lines (\d+)–(\d+) of (\d+)/.exec(out[out.length - 1]);
	check("end-uniform-report", m !== null && +m[1] === Math.max(1, +m[3] - PAGE + 1), out[out.length - 1]);
	h.ov.handleInput("\x03"); // back to main

	// Mission pager: from top, one end → full last page
	h.ov.handleInput("m");
	h.ov.handleInput("\x05");
	out = h.out();
	m = /lines (\d+)–(\d+) of (\d+)/.exec(out[out.length - 1]);
	check("end-uniform-mission", m !== null && +m[1] === Math.max(1, +m[3] - PAGE + 1), out[out.length - 1]);
	h.ov.handleInput("\x03");

	// Goal pager: from top, one end → body shows the LAST page (goal footer uses
	// "N line(s)" format, not "lines X–Y of Z", so verify via body content).
	const goalTop = h
		.out()
		.slice(1, -1)
		.find((l) => l.includes("goal line 00"));
	h.ov.handleInput("g");
	check("end-uniform-goal-entered", goalTop !== undefined, "goal line 00 not visible at top");
	h.ov.handleInput("\x05");
	out = h.out();
	const goalBody = out.slice(1, -1);
	check("end-uniform-goal-top-gone", !goalBody.some((l) => l.includes("goal line 00")), "goal line 00 still visible after end");
	check(
		"end-uniform-goal-bottom-shown",
		goalBody.some((l) => l.includes("goal line 39")),
		"goal line 39 not visible after end",
	);

	h.ov.dispose();
	plan.goal = "test goal"; // restore
}

// ---------------------------------------------------------------- 7. wrapText CJK / emoji
section("7. wrapText CJK / emoji");

{
	// 100-CJK-char whitespace-free token at width 80: each CJK char = 2 cells → 200 cells total.
	// hardSplit chunks by visible width (≤ 80 cells each), never breaking a code point.
	const cjk = "漢".repeat(100);
	const task = { id: "t1", title: "cjk", status: "done", mission: cjk };
	plan.tasks = [task];
	const h = mkOverlay(baseSnap());
	h.ov.handleInput("m");
	const out = h.out();
	const body = out.slice(1, -1).filter((l) => l.length > 0);

	// Every visible line's width ≤ COLS (80)
	let maxW = 0;
	for (const l of body) {
		// Compute visible width: CJK = 2, ASCII = 1 (matches pi-tui visibleWidth for BMP)
		let w = 0;
		for (const ch of l) w += ch.codePointAt(0) > 0xff ? 2 : 1;
		maxW = Math.max(maxW, w);
	}
	check("cjk-width-fits", maxW <= COLS, `max visible width=${maxW}`);

	// Concatenating the body lines reproduces the token exactly (no spaces inserted between chunks
	// because each chunk is exactly max-width and doesn't fit alongside the next).
	const rejoined = body.join("");
	check("cjk-roundtrip", rejoined === cjk, `rejoined=${rejoined.length} chars, original=${cjk.length} chars`);
	h.ov.dispose();

	// Emoji-containing over-long token: "a🎉b" × 30 (each 🎉 = U+1F389, 2 code units, 2 cells).
	// No lone surrogates in any output line; pieces re-join to the exact token.
	const emoji = "a\u{1F389}b".repeat(30);
	const etask = { id: "t1", title: "emoji", status: "done", mission: emoji };
	plan.tasks = [etask];
	const h2 = mkOverlay(baseSnap());
	h2.ov.handleInput("m");
	const out2 = h2.out();
	const body2 = out2.slice(1, -1).filter((l) => l.length > 0);

	// No lone surrogates: every code point in every line is a valid standalone unit
	let loneSurrogate = false;
	for (const l of body2) {
		for (let i = 0; i < l.length; i++) {
			const cp = l.charCodeAt(i);
			if (cp >= 0xd800 && cp <= 0xdbff) {
				// high surrogate
				const next = l.charCodeAt(i + 1);
				if (!(next >= 0xdc00 && next <= 0xdfff)) {
					loneSurrogate = true;
					break;
				}
				i++; // skip low surrogate
			} else if (cp >= 0xdc00 && cp <= 0xdfff) {
				loneSurrogate = true;
				break;
			}
		}
		if (loneSurrogate) break;
	}
	check("emoji-no-lone-surrogates", !loneSurrogate, "lone surrogate found in output");

	// Round-trip: body lines re-join to the exact token
	const rejoined2 = body2.join("");
	check("emoji-roundtrip", rejoined2 === emoji, `rejoined=${rejoined2.length} chars, original=${emoji.length} chars`);
	h2.ov.dispose();
}

// ---------------------------------------------------------------- 9. turns bar helpers
section("9. turns-bar-helpers");

{
	// turnBar: 8-cell fill, filled cells = round(used/budget * 8) clamped to [0,8]
	check("turnBar-6-12", turnBar(6, 12) === "▓▓▓▓░░░░", turnBar(6, 12));
	check("turnBar-45-60", turnBar(45, 60) === "▓▓▓▓▓▓░░", turnBar(45, 60));
	check("turnBar-0-12", turnBar(0, 12) === "░░░░░░░░", turnBar(0, 12));
	check("turnBar-12-12", turnBar(12, 12) === "▓▓▓▓▓▓▓▓", turnBar(12, 12));
	check("turnBar-9-12", turnBar(9, 12) === "▓▓▓▓▓▓░░", turnBar(9, 12));

	// turnFill: `used/budget bar pct%` or bare `used` when budget unknown
	check("turnFill-6-12", turnFill(6, 12) === "6/12 ▓▓▓▓░░░░ 50%", turnFill(6, 12));
	check("turnFill-45-60", turnFill(45, 60) === "45/60 ▓▓▓▓▓▓░░ 75%", turnFill(45, 60));
	check("turnFill-45-nobudget", turnFill(45) === "45", turnFill(45));

	// turnPct: `turns used/budget (pct%)` or bare `turns used`
	check("turnPct-45-60", turnPct(45, 60) === "turns 45/60 (75%)", turnPct(45, 60));
	check("turnPct-45-nobudget", turnPct(45) === "turns 45", turnPct(45));

	// turnWarningTier: at/over 75% of budget
	check("turnWarningTier-45-60", turnWarningTier(45, 60) === true, String(turnWarningTier(45, 60)));
	check("turnWarningTier-44-60", turnWarningTier(44, 60) === false, String(turnWarningTier(44, 60)));
	check("turnWarningTier-9-12", turnWarningTier(9, 12) === true, String(turnWarningTier(9, 12)));
	check("turnWarningTier-8-12", turnWarningTier(8, 12) === false, String(turnWarningTier(8, 12)));
	check("turnWarningTier-nobudget", turnWarningTier(45) === false, String(turnWarningTier(45)));

	// component-render: live view header shows turnFill for a running task with turns/turnsBudget
	const h = mkOverlay({
		...baseSnap(),
		running: { taskId: "t1", startedAt: new Date().toISOString(), peakContextTokens: 5000, turns: 6, turnsBudget: 12 },
	});
	h.ov.handleInput("l");
	const out = h.out();
	check(
		"turnFill-rendered-in-live-header",
		out.some((l) => l.includes("6/12 ▓▓▓▓░░░░ 50%")),
		out.filter((l) => l.includes("turn") || l.includes("LIVE")).join(" | "),
	);
	h.ov.dispose();
}

// ---------------------------------------------------------------- 10. widget review suffix
section("10. widget-review-suffix");

{
	const mkPlan = (extra) => ({
		id: "20260912-000000-widget",
		goal: "Widget test",
		repo: "/tmp/r",
		status: "active",
		outlook: ["A"],
		tasks: [],
		...extra,
	});
	const wPlain = widgetLines(mkPlan({}), null)[0];
	check("widget-plain-idle", wPlain.endsWith("\u00b7 idle") && !wPlain.includes("review") && !wPlain.includes("superseded"), wPlain);
	const wPending = widgetLines(mkPlan({ review: { status: "pending", file: ".pi/plan-review/x.md" } }), null)[0];
	check("widget-review-pending", wPending.includes("\u23f8 review pending") && wPending.endsWith("\u00b7 idle"), wPending);
	const wApproved = widgetLines(mkPlan({ review: { status: "approved", file: ".pi/plan-review/x.md" } }), null)[0];
	check("widget-review-approved", wApproved.includes("review \u2713") && !wApproved.includes("pending"), wApproved);
	const wSuperseded = widgetLines(mkPlan({ status: "superseded", supersededReason: "path dead" }), null)[0];
	check("widget-superseded", wSuperseded.includes("\u21aa superseded"), wSuperseded);
	const wRun = widgetLines(mkPlan({ review: { status: "pending", file: "x.md" } }), { taskId: "t1", startedAt: new Date().toISOString() })[0];
	check("widget-running-with-review", wRun.includes("t1 running") && wRun.includes("\u23f8 review pending"), wRun);
}

// ---------------------------------------------------------------- 11. live-view note composer
section("11. live-note-composer");
{
	// mkOverlay's default opts have no steerRunning — the `n` key must refuse there, not
	// open a composer that can never send.
	const noSink = mkOverlay(baseSnap());
	noSink.ov.handleInput("l");
	noSink.ov.handleInput("n");
	check(
		"composer-unavailable-without-sink",
		noSink.out().some((l) => l.includes("steering unavailable")),
		noSink.out().slice(-2).join(" | "),
	);

	const sent = [];
	// One sink factory per recording array — separate arrays keep the sub-cases from aliasing.
	const okSink = (arr) => (text) => {
		arr.push(text);
		return { ok: true };
	};
	const h = mkOverlayWithSink(baseSnap(), okSink(sent));
	h.ov.handleInput("l"); // live view
	h.ov.handleInput("n"); // compose a note
	h.out();
	for (const ch of "fix a") h.ov.handleInput(ch);
	h.ov.handleInput("\x7f"); // backspace → "fix "
	const mid = h.out();
	check(
		"composer-shows-draft-and-destination",
		mid.some((l) => l.includes("note → t1: fix")) && mid.some((l) => l.includes("enter send") && l.includes("esc discard")),
		mid.slice(-2).join(" | "),
	);
	check("composer-does-not-send-while-typing", sent.length === 0, JSON.stringify(sent));
	h.ov.handleInput("\r"); // enter → send
	const after = h.out();
	check("enter-sends-the-note", sent.length === 1 && sent[0] === "fix", JSON.stringify(sent));
	check(
		"composer-flash-reports-delivery",
		after.some((l) => l.includes("note injected") && l.includes("[operator note]")),
		after.slice(-2).join(" | "),
	);

	// Esc discards; empty Enter sends nothing (separate sinks, so the arrays don't alias)
	const sent2 = [];
	const h2 = mkOverlayWithSink(baseSnap(), okSink(sent2));
	h2.ov.handleInput("l");
	h2.ov.handleInput("n");
	h2.ov.handleInput("x");
	h2.ov.handleInput("\x1b");
	h2.out();
	h2.ov.handleInput("\r"); // no longer composing: enter is inert in the pager
	check("esc-discards-the-draft", sent2.length === 0, JSON.stringify(sent2));

	const sent3 = [];
	const h3 = mkOverlayWithSink(baseSnap(), okSink(sent3));
	h3.ov.handleInput("l");
	h3.ov.handleInput("n");
	h3.ov.handleInput("\r");
	check("empty-note-is-not-sent", sent3.length === 0 && h3.out().some((l) => l.includes("nothing sent")), h3.out().slice(-2).join(" | "));

	// a sink that refuses must say why, on screen
	const h4 = mkOverlayWithSink(baseSnap(), () => ({ ok: false, why: "no live channel for t1" }));
	h4.ov.handleInput("l");
	h4.ov.handleInput("n");
	h4.ov.handleInput("y");
	h4.ov.handleInput("\r");
	check(
		"rejected-note-reports-why",
		h4.out().some((l) => l.includes("not sent: no live channel for t1")),
		h4.out().slice(-2).join(" | "),
	);

	// the live hint line advertises the key
	const h5 = mkOverlayWithSink(baseSnap(), () => ({ ok: true }));
	h5.ov.handleInput("l");
	check(
		"live-hint-advertises-note-key",
		h5.out().some((l) => l.includes("n note")),
		h5.out().slice(-1)[0],
	);

	// the composer fits a correction WITH its reason (the old 400-char cap did not)
	const long = [];
	const h7 = mkOverlayWithSink(baseSnap(), okSink(long));
	h7.ov.handleInput("l");
	h7.ov.handleInput("n");
	const longNote = `the gate is ${"npm run check ".repeat(60).trim()} — do not trust the suite's green until it passes`;
	for (const ch of longNote) h7.ov.handleInput(ch);
	h7.ov.handleInput("\r");
	check(
		"composer-takes-a-correction-with-its-reason",
		long.length === 1 && long[0] === longNote && longNote.length > 400 && longNote.length <= 1500,
		`sent=${long.length} wanted=${longNote.length} got=${long[0]?.length}`,
	);

	// and the cap still exists — it is a note, not an unplanned mission
	const capped = [];
	const h8 = mkOverlayWithSink(baseSnap(), okSink(capped));
	h8.ov.handleInput("l");
	h8.ov.handleInput("n");
	for (let i = 0; i < 1600; i++) h8.ov.handleInput("x");
	h8.ov.handleInput("\r");
	check("composer-still-caps-the-note", capped.length === 1 && capped[0].length === 1500, `delivered length=${capped[0]?.length}`);

	// the record is visible where a human reads it: main-list hint + Epic task meta
	const steeredPlan = {
		...plan,
		tasks: [
			{ id: "t9", title: "steered task", status: "done", steerings: [{ at: "2026-11-28T00:00:00.000Z", source: "human", text: "skip the README", turnAtSend: 7, human: true }] },
		],
	};
	const hs = mkOverlayWithSink({ plan: steeredPlan, recoverable: [], running: null, liveLines: [] }, () => ({ ok: true }));
	check(
		"main-list-hints-steered",
		hs.out().some((l) => l.includes("steered ×1")),
		hs.out().find((l) => l.includes("t9")) ?? "(no t9 line)",
	);
	hs.ov.handleInput("p");
	check(
		"epic-meta-names-source-and-turn",
		hs.out().some((l) => l.includes("steered ×1 (human@t7)")),
		hs.out().find((l) => l.includes("t9")) ?? "(no t9 line)",
	);
}

function mkOverlayWithSink(snap, steerRunning) {
	let doneCalls = 0;
	const ov = new PlanOverlayComponent({
		tui: { requestRender() {}, terminal: { columns: COLS, rows: ROWS } },
		theme: { fg: (_c, t) => t, bold: (t) => t },
		done() {
			doneCalls++;
		},
		getSnapshot: () => snap,
		steerRunning,
	});
	return { ov, out: () => ov.render(COLS), doneCalls: () => doneCalls };
}

// ---------------------------------------------------------------- 12. landed line + standing rules
section("12. landed-line-and-standing-rules");
{
	// A task WITH a landed record renders the compact git-derived line — in the
	// main task row AND the `p` Epic task log.
	const landedTask = {
		id: "t1",
		title: "landed task",
		status: "done",
		landed: { added: 41, deleted: 3, files: 2 },
	};
	const lp = { ...plan, notes: undefined, tasks: [landedTask] };
	const h = mkOverlay({ plan: lp, recoverable: [], running: null, liveLines: [] });
	const main = h.out();
	const row = main.find((l) => l.includes("t1")) ?? "(no t1 line)";
	check("main-row-renders-compact-landed", row.includes("landed +41 \u22123 in 2 files"), row);
	h.ov.handleInput("p");
	const epic = collectPages(h.ov, COLS);
	check(
		"epic-renders-compact-landed",
		epic.some((l) => l.includes("t1") && l.includes("landed +41 \u22123 in 2 files")),
		epic.filter((l) => l.includes("t1")).join(" | "),
	);
	h.ov.dispose();

	// The honesty/back-compat assertion: a plan.json predating `landed` (field
	// ABSENT) renders NO landed text anywhere — absence is not "landed nothing".
	const preLanded = { ...plan, notes: undefined, tasks: [{ id: "t2", title: "legacy record", status: "done" }] };
	const h2 = mkOverlay({ plan: preLanded, recoverable: [], running: null, liveLines: [] });
	const main2 = h2.out();
	check("no-landed-field-renders-no-landed-text-main", !main2.some((l) => l.includes("landed")), main2.find((l) => l.includes("t2")) ?? "(no t2 line)");
	h2.ov.handleInput("p");
	const epic2 = collectPages(h2.ov, COLS);
	check("no-landed-field-renders-no-landed-text-epic", !epic2.some((l) => l.includes("landed")), epic2.filter((l) => l.includes("t2")).join(" | "));
	h2.ov.dispose();

	// files === 0 (with git, measured) is the POSITIVE "landed nothing" claim —
	// a different statement from the absent field above, and it must render.
	const zeroTask = { ...plan, notes: undefined, tasks: [{ id: "t3", title: "zero task", status: "done", landed: { added: 0, deleted: 0, files: 0 } }] };
	const h3 = mkOverlay({ plan: zeroTask, recoverable: [], running: null, liveLines: [] });
	check("zero-files-renders-landed-nothing", (h3.out().find((l) => l.includes("t3")) ?? "").includes("landed nothing"), h3.out().find((l) => l.includes("t3")) ?? "(no t3 line)");
	h3.ov.dispose();

	// a landed record carrying unattributable paths says so (never silently sums
	// them). Checked in the Epic view: the row's 80-col meta budget clips the long
	// disclosure (the row drop order, documented §9.2), while the epic line carries
	// the landed summary early enough that the disclosure survives the width clip.
	// The engine's whole-string form is covered in tools.test.mjs (landedSummary).
	const dirtyTask = { ...plan, notes: undefined, tasks: [{ id: "t4", title: "dirty", status: "done", landed: { added: 5, deleted: 0, files: 1, unattributable: ["x.ts"] } }] };
	const h4 = mkOverlay({ plan: dirtyTask, recoverable: [], running: null, liveLines: [] });
	h4.ov.handleInput("p");
	check(
		"unattributable-disclosed-in-epic",
		collectPages(h4.ov, COLS).some((l) => l.includes("landed +5 \u22120 in 1 file") && l.includes("unattributable")),
		"(no disclosure)",
	);
	h4.ov.dispose();

	// -- standing rules (Plan.notes) in the `p` Epic view ------------------
	// unset → no STANDING RULES section at all (a plan without rules must look
	// exactly as before), and no landed text either on this fixture
	const noNotes = { ...plan, notes: undefined, tasks: [] };
	const h5 = mkOverlay({ plan: noNotes, recoverable: [], running: null, liveLines: [] });
	h5.ov.handleInput("p");
	check("no-notes-renders-no-standing-rules", !collectPages(h5.ov, COLS).some((l) => l.includes("STANDING RULES")), "(section present without notes)");
	h5.ov.dispose();

	// set → labeled, plan-lifetime wording, text visible
	const shortNotes = "Locate by text, never by line number.\nKill what you spawn before reporting.";
	const withNotes = { ...plan, notes: shortNotes, tasks: [] };
	const h6 = mkOverlay({ plan: withNotes, recoverable: [], running: null, liveLines: [] });
	h6.ov.handleInput("p");
	const epic6 = collectPages(h6.ov, COLS);
	check(
		"standing-rules-section-labeled",
		epic6.some((l) => l.includes("STANDING RULES") && l.includes("plan-lifetime")),
		epic6.find((l) => l.includes("STANDING RULES")) ?? "(no header)",
	);
	check(
		"standing-rules-text-visible",
		epic6.some((l) => l.includes("Locate by text, never by line number.")),
		"",
	);
	check("standing-rules-short-text-not-truncated", !epic6.some((l) => l.includes("truncated")), "");
	h6.ov.dispose();

	// over the display cap → visible truncation marker (the engine's own
	// capToBytes marker), and the tail survives (middle-out: the last rule stays)
	const manyRules = Array.from({ length: 40 }, (_, i) => `Rule ${String(i).padStart(2, "0")}: always verify the gate before reporting.`).join("\n");
	const longNotes = { ...plan, notes: manyRules, tasks: [] };
	const h7 = mkOverlay({ plan: longNotes, recoverable: [], running: null, liveLines: [] });
	h7.ov.handleInput("p");
	const epic7 = collectPages(h7.ov, COLS);
	check(
		"standing-rules-truncation-marked",
		epic7.some((l) => l.includes("truncated") && l.includes("bytes removed")),
		epic7.filter((l) => l.includes("truncated")).join(" | ") || "(no marker)",
	);
	check(
		"standing-rules-truncated-block-caps-shown",
		epic7.some((l) => l.includes("shown capped at 600 B")),
		"",
	);
	check(
		"standing-rules-tail-survives-the-cut",
		epic7.some((l) => l.includes("Rule 39:")),
		"",
	);
	h7.ov.dispose();
}

// ---------------------------------------------------------------- 13. ctx bar / ctxPct / ctxFill / warning tier
section("13. ctx-bar-boundaries");

{
	// ctxBar: the filled-cell count follows round(usage/budget*8) clamped to [0,8],
	// and the CHARACTER COUNT stays 8 across the whole range — a variable-width bar
	// would shift the whole widget line.
	const widths = [];
	for (const u of [0, 1, 6, 7, 62, 63, 74, 75, 76, 99, 100, 101, 130, 800]) {
		const bar = ctxBar(u, 100);
		widths.push([u, bar.length]);
		const filled = (bar.match(/\u2593/g) ?? []).length;
		const expected = Math.min(8, Math.max(0, Math.round((u / 100) * 8)));
		if (filled !== expected) check(`ctxBar-${u}-100-fill`, false, `filled=${filled} expected=${expected} bar=${JSON.stringify(bar)}`);
	}
	check(
		"ctxBar-width-constant-8-cells",
		widths.every(([, w]) => w === 8),
		`non-8: ${JSON.stringify(widths.filter(([, w]) => w !== 8))}`,
	);
	check("ctxBar-0pct", ctxBar(0, 100) === "\u2591\u2591\u2591\u2591\u2591\u2591\u2591\u2591", ctxBar(0, 100));
	check("ctxBar-75pct", ctxBar(75, 100) === "\u2593\u2593\u2593\u2593\u2593\u2593\u2591\u2591", ctxBar(75, 100));
	check("ctxBar-100pct", ctxBar(100, 100) === "\u2593\u2593\u2593\u2593\u2593\u2593\u2593\u2593", ctxBar(100, 100));
	check("ctxBar-over-100-clamps-full", ctxBar(130, 100) === "\u2593\u2593\u2593\u2593\u2593\u2593\u2593\u2593", ctxBar(130, 100));
	check("ctxBar-negative-clamps-empty", ctxBar(-10, 100) === "\u2591\u2591\u2591\u2591\u2591\u2591\u2591\u2591", ctxBar(-10, 100));
	// Degenerate budget (characterization, NOT a production path): the only caller
	// (ctxFill) guards with validBudget(budget>0), so ctxBar itself never sees 0 in
	// a rendered line. 5/0 → Infinity → clamps to a full 8-cell bar (width OK);
	// 0/0 → NaN cells → "" (empty). Pinned as-is: if the guard is ever removed the
	// 0/0 case must be fixed first.
	check("ctxBar-5-0-full-width", ctxBar(5, 0) === "\u2593\u2593\u2593\u2593\u2593\u2593\u2593\u2593", JSON.stringify(ctxBar(5, 0)));
	check("ctxBar-0-0-nan-characterization", ctxBar(0, 0) === "", JSON.stringify(ctxBar(0, 0)));

	// ctxFill: `98k/131k ▓▓▓▓▓▓░░ 75%` — note the displayed pct is ROUNDED (74.8% →
	// "75%") while ctxWarningTier(98000,131000) stays false; the two disagree by
	// rounding, not by bug. Pinned here so a future "fix" cannot drift silently.
	check("ctxFill-98-131", ctxFill(98000, 131000) === "98k/131k \u2593\u2593\u2593\u2593\u2593\u2593\u2591\u2591 75%", ctxFill(98000, 131000));
	check("ctxFill-0-usage", ctxFill(0, 131000) === "0/131k \u2591\u2591\u2591\u2591\u2591\u2591\u2591\u2591 0%", ctxFill(0, 131000));
	check("ctxFill-over-100", ctxFill(150000, 100000) === "150k/100k \u2593\u2593\u2593\u2593\u2593\u2593\u2593\u2593 150%", ctxFill(150000, 100000));
	check("ctxFill-no-budget-bare", ctxFill(41000) === "41k", ctxFill(41000));
	check("ctxFill-zero-budget-bare", ctxFill(41000, 0) === "41k", ctxFill(41000, 0));
	check("ctxFill-0-0-bare", ctxFill(0, 0) === "0", ctxFill(0, 0));

	// ctxPct: `41k/131k (31%)`; bare token form when the budget is missing/invalid
	check("ctxPct-41-131", ctxPct(41000, 131000) === "41k/131k (31%)", ctxPct(41000, 131000));
	check("ctxPct-0-usage", ctxPct(0, 100000) === "0/100k (0%)", ctxPct(0, 100000));
	check("ctxPct-over-100", ctxPct(150000, 100000) === "150k/100k (150%)", ctxPct(150000, 100000));
	check("ctxPct-no-budget-bare", ctxPct(41000) === "41k", ctxPct(41000));
	check("ctxPct-zero-budget-bare", ctxPct(41000, 0) === "41k", ctxPct(41000, 0));
	check("ctxPct-null-budget-bare", ctxPct(41000, null) === "41k", ctxPct(41000, null));
	// NaN usage (characterization): formatTokensK(NaN)→"0" but the percentage is
	// Math.round(NaN)→NaN, so "NaN%" would render. Unreachable today: every call
	// site feeds a provider-sourced number guarded by `peakContextTokens > 0`.
	check("ctxPct-nan-usage-characterization", ctxPct(Number.NaN, 131000) === "0/131k (NaN%)", ctxPct(Number.NaN, 131000));

	// ctxWarningTier: the 75% tier is INCLUSIVE — exactly at it warns (user-visible
	// signal; an off-by-one here is the bug class this suite exists to catch)
	check("ctxWarningTier-just-under", ctxWarningTier(7499, 10000) === false, String(ctxWarningTier(7499, 10000)));
	check("ctxWarningTier-exactly-at", ctxWarningTier(7500, 10000) === true, String(ctxWarningTier(7500, 10000)));
	check("ctxWarningTier-just-over", ctxWarningTier(7501, 10000) === true, String(ctxWarningTier(7501, 10000)));
	check("ctxWarningTier-74-100-false", ctxWarningTier(74, 100) === false, "false");
	check("ctxWarningTier-75-100-true", ctxWarningTier(75, 100) === true, "true");
	check("ctxWarningTier-0-usage-false", ctxWarningTier(0, 10000) === false, "false");
	check("ctxWarningTier-over-100-true", ctxWarningTier(130, 100) === true, "true");
	check("ctxWarningTier-no-budget-false", ctxWarningTier(41000) === false, "false");
	check("ctxWarningTier-zero-budget-false", ctxWarningTier(41000, 0) === false, "false");
	check("ctxWarningTier-nan-usage-false", ctxWarningTier(Number.NaN, 100) === false, "false");
}

// ---------------------------------------------------------------- 14. formatTokensK / formatDuration
section("14. token-and-duration-formatters");

{
	// formatTokensK: <1000 raw, >=1000 rounded k. 9999 → "10k" (rounds ACROSS the
	// k threshold), no M unit (999500 → "1000k"), half rounds up (10500 → "11k"),
	// 0/negative/NaN all collapse to "0" (the `!n` guard also catches NaN).
	check("fmtK-0", formatTokensK(0) === "0", formatTokensK(0));
	check("fmtK-1", formatTokensK(1) === "1", formatTokensK(1));
	check("fmtK-999", formatTokensK(999) === "999", formatTokensK(999));
	check("fmtK-1000", formatTokensK(1000) === "1k", formatTokensK(1000));
	check("fmtK-9999-rounds-to-10k", formatTokensK(9999) === "10k", formatTokensK(9999));
	check("fmtK-10000", formatTokensK(10000) === "10k", formatTokensK(10000));
	check("fmtK-10500-half-rounds-up", formatTokensK(10500) === "11k", formatTokensK(10500));
	check("fmtK-99500", formatTokensK(99500) === "100k", formatTokensK(99500));
	check("fmtK-999500-no-M-unit", formatTokensK(999500) === "1000k", formatTokensK(999500));
	check("fmtK-1.5M", formatTokensK(1500000) === "1500k", formatTokensK(1500000));
	check("fmtK-negative-0", formatTokensK(-100) === "0", formatTokensK(-100));
	check("fmtK-NaN-0", formatTokensK(Number.NaN) === "0", formatTokensK(Number.NaN));

	// formatDuration: units are `Xs` / `XmYs` / `XhYm` (NO day unit — a year
	// renders as hours); seconds are rounded, negative clamps to 0s,
	// non-finite → the literal "unknown" (the absent-duration form).
	check("fmtDur-0", formatDuration(0) === "0s", formatDuration(0));
	check("fmtDur-400ms-rounds-down", formatDuration(400) === "0s", formatDuration(400));
	check("fmtDur-500ms-rounds-up", formatDuration(500) === "1s", formatDuration(500));
	check("fmtDur-1500ms", formatDuration(1500) === "2s", formatDuration(1500));
	check("fmtDur-59499ms-under-minute", formatDuration(59499) === "59s", formatDuration(59499));
	check("fmtDur-exact-minute", formatDuration(60000) === "1m0s", formatDuration(60000));
	check("fmtDur-60500ms", formatDuration(60500) === "1m1s", formatDuration(60500));
	check("fmtDur-90s", formatDuration(90000) === "1m30s", formatDuration(90000));
	// the seconds rounding can carry across the minute→hour boundary: 3599.999s → 3600s → "1h0m"
	check("fmtDur-3599999ms-carries-to-hour", formatDuration(3599999) === "1h0m", formatDuration(3599999));
	check("fmtDur-1h1m", formatDuration(3661000) === "1h1m", formatDuration(3661000));
	check("fmtDur-negative-clamps-0s", formatDuration(-1000) === "0s", formatDuration(-1000));
	check("fmtDur-NaN-unknown", formatDuration(Number.NaN) === "unknown", formatDuration(Number.NaN));
	check("fmtDur-Infinity-unknown", formatDuration(Number.POSITIVE_INFINITY) === "unknown", formatDuration(Number.POSITIVE_INFINITY));
	check("fmtDur-one-year-hours-not-days", formatDuration(315360000000) === "87600h0m", formatDuration(315360000000));
}

// ---------------------------------------------------------------- 15. taskStatusIcon / taskDurationLabel / usageString
section("15. status-icon-duration-usage");

{
	// taskStatusIcon: EVERY status TaskStatus (types.ts) allows —
	// "running" | "done" | "failed" | "cancelled" | "interrupted".
	const ICONS = [
		["done", "\u2713"],
		["failed", "\u2717"],
		["running", "\u23f3"],
		["cancelled", "\u21b7"],
		["interrupted", "\u2300"],
	];
	for (const [status, icon] of ICONS) check(`icon-${status}`, taskStatusIcon(status) === icon, JSON.stringify(taskStatusIcon(status)));
	check(
		"icon-covers-every-TaskStatus",
		ICONS.map(([s]) => s)
			.sort()
			.join(",") === ["running", "done", "failed", "cancelled", "interrupted"].sort().join(","),
		"types.ts union",
	);
	// Characterization, NOT a production path: an out-of-union string reaches this
	// function only through a cast — loadPlan normalizes unknown statuses to
	// "interrupted", and adding a new TaskStatus without a case is a tsc error
	// (declared return `string`, non-exhaustive switch). Today it returns
	// undefined → renders as the literal text "undefined" (not blank) in
	// template-interpolated lines. If this check ever flips, update the comment too.
	check("icon-unknown-status-undefined-characterization", taskStatusIcon("skipped") === undefined, String(taskStatusIcon("skipped")));

	// taskDurationLabel: null is the absent form (no startedAt; a non-running
	// task with no endedAt; a negative or unparseable window)
	check("tdl-no-startedAt-null", taskDurationLabel({ status: "pending" }) === null, String(taskDurationLabel({ status: "pending" })));
	check(
		"tdl-running-counts-to-now",
		taskDurationLabel({ status: "running", startedAt: new Date(0).toISOString() }, 90000) === "1m30s",
		taskDurationLabel({ status: "running", startedAt: new Date(0).toISOString() }, 90000),
	);
	check("tdl-done-uses-endedAt", taskDurationLabel({ status: "done", startedAt: new Date(0).toISOString(), endedAt: new Date(90000).toISOString() }) === "1m30s", "");
	check(
		"tdl-done-no-endedAt-null",
		taskDurationLabel({ status: "done", startedAt: new Date(0).toISOString() }) === null,
		"null expected: a finished task without an end is not measured",
	);
	check("tdl-negative-window-null", taskDurationLabel({ status: "done", startedAt: new Date(90000).toISOString(), endedAt: new Date(0).toISOString() }) === null, "");
	check("tdl-garbage-dates-null", taskDurationLabel({ status: "done", startedAt: "not-a-date", endedAt: "nope" }) === null, "");
	check("tdl-running-negative-elapsed-null", taskDurationLabel({ status: "running", startedAt: new Date(90000).toISOString() }, 0) === null, "");

	// usageString: only takes a Usage — the ctx-peak/turns rendering is
	// ctxPct/turnPct inside widgetLines (covered in section 17). Fields missing
	// render as 0, not blank.
	check("usage-none", usageString() === "tokens -", usageString());
	check(
		"usage-zeros",
		usageString({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }) === "tokens 0\u2191 0\u2193 R0 W0",
		usageString({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
	);
	check("usage-partial-input-only", usageString({ input: 1234 }) === "tokens 1k\u2191 0\u2193 R0 W0", usageString({ input: 1234 }));
	check(
		"usage-full",
		usageString({ input: 100000, output: 5000, cacheRead: 1200000, cacheWrite: 100 }) === "tokens 100k\u2191 5k\u2193 R1200k W100",
		usageString({ input: 100000, output: 5000, cacheRead: 1200000, cacheWrite: 100 }),
	);
}

// ---------------------------------------------------------------- 16. planSlug
section("16. plan-slug");

{
	// planSlug strips ONLY the leading <YYYYMMDD-HHMMSS>- prefix; everything else
	// passes through verbatim — this is what lands in widget lines, and the plan
	// id (prefix + this) is the on-disk plan dir name.
	check("slug-strips-timestamp-prefix", planSlug({ id: "20260825-000000-test" }) === "test", planSlug({ id: "20260825-000000-test" }));
	check("slug-keeps-collision-suffix", planSlug({ id: "20260825-000000-test-2" }) === "test-2", planSlug({ id: "20260825-000000-test-2" }));
	check("slug-no-prefix-unchanged", planSlug({ id: "my plan (v2)!" }) === "my plan (v2)!", planSlug({ id: "my plan (v2)!" }));
	check("slug-empty-id", planSlug({ id: "" }) === "", "");
	check("slug-prefix-only-empty", planSlug({ id: "20260825-000000-" }) === "", "");
	// unicode / emoji / combining marks pass through UN-normalized (NFC vs NFD
	// distinctions survive); no length cap — a long title stays long.
	check(
		"slug-unicode-verbatim",
		planSlug({ id: "20260825-000000-\u00fcber-\u00fcnïcode \u{1F389}" }) === "\u00fcber-\u00fcnïcode \u{1F389}",
		planSlug({ id: "20260825-000000-\u00fcber-\u00fcnïcode \u{1F389}" }),
	);
	check(
		"slug-combining-char-not-normalized",
		planSlug({ id: "20260825-000000-e\u0301x" }) === "e\u0301x" && planSlug({ id: "20260825-000000-e\u0301x" }) !== "\u00e9x",
		"decomposed e+acute stays decomposed",
	);
	const longSlug = "a".repeat(300);
	check("slug-long-title-uncapped", planSlug({ id: `20260825-000000-${longSlug}` }) === longSlug, `len=${planSlug({ id: `20260825-000000-${longSlug}` }).length}`);
	// near-miss prefixes are NOT stripped (the regex is exact)
	check("slug-near-miss-prefix-kept", planSlug({ id: "202608250-000000-x" }) === "202608250-000000-x", planSlug({ id: "202608250-000000-x" }));
}

// ---------------------------------------------------------------- 17. scoutWidgetLines + widget composite line
section("17. scout-widget-lines");

{
	const ago = (ms) => new Date(Date.now() - ms).toISOString();
	// The builder takes exactly ONE RunningInfo — there is no multi-scout / mixed
	// status form in the API, so "no scouts / several / mixed" are not testable shapes.
	const full = scoutWidgetLines("api-scan", { taskId: "t1", startedAt: ago(12000), peakContextTokens: 4000, budgetTokens: 131000, turns: 3, turnsBudget: 60 });
	check("scoutWidgetLines-returns-one-line", Array.isArray(full) && full.length === 1, JSON.stringify(full));
	check("scoutWidgetLines-names-itself-not-a-plan", full[0].startsWith("\u23f3 scout api-scan \u2014 running "), full[0]);
	check("scoutWidgetLines-full-form", /running \d+s · ctx 4k\/131k \(3%\) · turns 3\/60 \(5%\)$/.test(full[0]), full[0]);
	const bare = scoutWidgetLines("x", { taskId: "t1", startedAt: ago(500), peakContextTokens: 0 });
	check("scoutWidgetLines-zero-peak-omits-ctx", bare.length === 1 && !bare[0].includes("ctx") && !bare[0].includes("turns"), bare[0]);
	const noTurns = scoutWidgetLines("y", { taskId: "t1", startedAt: ago(1000), peakContextTokens: 1000 });
	check("scoutWidgetLines-null-turns-omitted", noTurns.length === 1 && !noTurns[0].includes("turns") && noTurns[0].includes("ctx 1k"), noTurns[0]);
	// Characterization of the width contract: the builder has NO width parameter
	// and does not truncate or wrap — a 200-char slug yields one 221-char line.
	// The hard invariant held here is line COUNT = 1 (the widget stays a single
	// row); column truncation belongs to the widget host, not the builder
	// (widgetLines behaves identically for long task ids/profiles).
	const long = scoutWidgetLines("s".repeat(200), { taskId: "t1", startedAt: ago(1000), peakContextTokens: 0 });
	check("scoutWidgetLines-long-slug-stays-one-line", long.length === 1 && long[0].length > 200, `len=${long[0]?.length}`);

	// widgetLines composite (ctx-peak / turns forms): the running row carries
	// ctx via ctxPct and turns via turnPct plus the resolved profile tag
	const w = widgetLines(
		{ id: "20261201-000000-comp", status: "active", goal: "g", repo: "/r", outlook: ["A"], tasks: [] },
		{
			taskId: "t4",
			startedAt: ago(133000),
			peakContextTokens: 41000,
			budgetTokens: 131000,
			turns: 45,
			turnsBudget: 60,
			profile: "balanced",
		},
	)[0];
	check("widget-ctx-peak-and-turns-form", w.includes("t4 running 2m13s") && w.includes("ctx 41k/131k (31%)") && w.includes("turns 45/60 (75%)") && w.includes("· balanced"), w);
}

// ---------------------------------------------------------------- 18. guarded UI wrappers (print/RPC posture)
section("18. guarded-ui-wrappers");

{
	// A recording fake ctx: captures setWidget/notify calls; can be told to throw
	// (the wrappers must swallow — the UI must never break a run).
	function mkUiCtx({ hasUI = true, withUi = true, throwOnSet = false, throwOnNotify = false } = {}) {
		const calls = { setWidget: [], notify: [] };
		const ctx = { hasUI };
		if (withUi) {
			ctx.ui = {
				setWidget(id, content) {
					if (throwOnSet) throw new Error("boom");
					calls.setWidget.push([id, content]);
				},
				notify(text, level) {
					if (throwOnNotify) throw new Error("boom");
					calls.notify.push([text, level]);
				},
			};
		}
		return { ctx, calls };
	}
	// capture the console.log fallback (print/json mode has no ctx.ui)
	function captureLog(fn) {
		const orig = console.log;
		const lines = [];
		console.log = (...a) => lines.push(a.join(" "));
		try {
			fn();
		} finally {
			console.log = orig;
		}
		return lines;
	}
	const wrapPlan = { id: "20261201-000000-wrap", status: "active", goal: "g", repo: "/r", outlook: ["A"], tasks: [] };
	const wrapRun = { taskId: "t1", startedAt: new Date().toISOString(), peakContextTokens: 41000, budgetTokens: 131000, turns: 45, turnsBudget: 60, profile: "balanced" };

	// -- setPlanWidget -------------------------------------------------------
	{
		const { ctx, calls } = mkUiCtx();
		setPlanWidget(ctx, wrapPlan, null);
		setPlanWidget(ctx, wrapPlan, wrapRun);
		check("setPlanWidget-two-setWidget-calls", calls.setWidget.length === 2, `n=${calls.setWidget.length}`);
		check(
			"setPlanWidget-id-is-delegation",
			calls.setWidget.every(([id]) => id === "delegation"),
			JSON.stringify(calls.setWidget.map(([id]) => id)),
		);
		check(
			"setPlanWidget-idle-line",
			Array.isArray(calls.setWidget[0]?.[1]) && calls.setWidget[0][1].length === 1 && calls.setWidget[0][1][0] === "\u23f3 wrap · 0 done · 1 planned · idle",
			JSON.stringify(calls.setWidget[0]?.[1]),
		);
		const runLine = calls.setWidget[1]?.[1]?.[0] ?? "";
		check(
			"setPlanWidget-running-line",
			runLine.includes("t1 running") && runLine.includes("ctx 41k/131k (31%)") && runLine.includes("turns 45/60 (75%)") && runLine.endsWith("· balanced"),
			runLine,
		);
		// a plan with an empty task list and a task with no report: renders fine
		const reportless = { ...wrapPlan, tasks: [{ id: "t1", title: "nr", status: "done", startedAt: new Date(0).toISOString(), endedAt: new Date(90000).toISOString() }] };
		let threw = false;
		try {
			setPlanWidget(ctx, reportless, null);
			setPlanWidget(ctx, { ...wrapPlan, tasks: [] }, { taskId: "t1", startedAt: new Date().toISOString(), peakContextTokens: 0 });
		} catch {
			threw = true;
		}
		check(
			"setPlanWidget-empty-plan-and-reportless-task-safe",
			!threw && calls.setWidget[2]?.[1]?.[0]?.includes("1 done") === true,
			`threw=${threw} line=${JSON.stringify(calls.setWidget[2]?.[1])}`,
		);
		// print/RPC posture: hasUI false or ui absent → no-op, no call, no throw
		const off = mkUiCtx({ hasUI: false });
		setPlanWidget(off.ctx, wrapPlan, null); // would throw if it dereferenced ctx.ui... it must not
		check("setPlanWidget-noop-hasUI-false", off.calls.setWidget.length === 0, `n=${off.calls.setWidget.length}`);
		const absent = mkUiCtx({ withUi: false });
		let threw2 = false;
		try {
			setPlanWidget(absent.ctx, wrapPlan, null);
		} catch {
			threw2 = true;
		}
		check("setPlanWidget-noop-ui-absent", !threw2 && absent.calls.setWidget.length === 0, `threw=${threw2}`);
		// a throwing UI must not break the run
		const boom = mkUiCtx({ throwOnSet: true });
		let threw3 = false;
		try {
			setPlanWidget(boom.ctx, wrapPlan, null);
		} catch {
			threw3 = true;
		}
		check("setPlanWidget-swallows-ui-throw", !threw3, "threw");
	}

	// -- setScoutWidget ------------------------------------------------------
	{
		const { ctx, calls } = mkUiCtx();
		setScoutWidget(ctx, "api-scan", { taskId: "t1", startedAt: new Date().toISOString(), peakContextTokens: 0 });
		const rec = calls.setWidget[0];
		check("setScoutWidget-sets-delegation-id", rec?.[0] === "delegation", JSON.stringify(rec?.[0]));
		check(
			"setScoutWidget-one-line-of-scout-form",
			Array.isArray(rec?.[1]) && rec[1].length === 1 && rec[1][0].startsWith("\u23f3 scout api-scan \u2014 running "),
			JSON.stringify(rec?.[1]),
		);
		const off = mkUiCtx({ hasUI: false });
		setScoutWidget(off.ctx, "s", { taskId: "t1", startedAt: new Date().toISOString(), peakContextTokens: 0 });
		check("setScoutWidget-noop-hasUI-false", off.calls.setWidget.length === 0, "");
		const absent = mkUiCtx({ withUi: false });
		let threw = false;
		try {
			setScoutWidget(absent.ctx, "s", { taskId: "t1", startedAt: new Date().toISOString(), peakContextTokens: 0 });
		} catch {
			threw = true;
		}
		check("setScoutWidget-noop-ui-absent", !threw && absent.calls.setWidget.length === 0, `threw=${threw}`);
		const boom = mkUiCtx({ throwOnSet: true });
		let threw2 = false;
		try {
			setScoutWidget(boom.ctx, "s", { taskId: "t1", startedAt: new Date().toISOString(), peakContextTokens: 0 });
		} catch {
			threw2 = true;
		}
		check("setScoutWidget-swallows-ui-throw", !threw2, "threw");
	}

	// -- clearPlanWidget -----------------------------------------------------
	{
		const { ctx, calls } = mkUiCtx();
		clearPlanWidget(ctx);
		const rec = calls.setWidget[0];
		check("clearPlanWidget-calls-with-undefined", calls.setWidget.length === 1 && rec?.[0] === "delegation" && rec[1] === undefined, JSON.stringify(rec));
		const off = mkUiCtx({ hasUI: false });
		clearPlanWidget(off.ctx);
		check("clearPlanWidget-noop-hasUI-false", off.calls.setWidget.length === 0, "");
		const absent = mkUiCtx({ withUi: false });
		let threw = false;
		try {
			clearPlanWidget(absent.ctx);
		} catch {
			threw = true;
		}
		check("clearPlanWidget-noop-ui-absent", !threw && absent.calls.setWidget.length === 0, `threw=${threw}`);
		const boom = mkUiCtx({ throwOnSet: true });
		let threw2 = false;
		try {
			clearPlanWidget(boom.ctx);
		} catch {
			threw2 = true;
		}
		check("clearPlanWidget-swallows-ui-throw", !threw2, "threw");
	}

	// -- notifyUser ----------------------------------------------------------
	{
		const { ctx, calls } = mkUiCtx();
		notifyUser(ctx, "hello");
		notifyUser(ctx, "careful", "warning");
		notifyUser(ctx, "bad", "error");
		check("notifyUser-default-level-info", calls.notify[0]?.[1] === "info", JSON.stringify(calls.notify[0]));
		check("notifyUser-level-passthrough", calls.notify[1]?.[1] === "warning" && calls.notify[2]?.[1] === "error", JSON.stringify(calls.notify));
		check("notifyUser-text-passthrough", calls.notify[0]?.[0] === "hello", JSON.stringify(calls.notify[0]));
		// print/json posture: no ui → console.log, never notify, never throw
		const off = mkUiCtx({ hasUI: false });
		const logged1 = captureLog(() => notifyUser(off.ctx, "print mode"));
		check("notifyUser-console-fallback-hasUI-false", off.calls.notify.length === 0 && logged1.length === 1 && logged1[0] === "print mode", JSON.stringify(logged1));
		const absent = mkUiCtx({ withUi: false });
		let threw = false;
		const logged2 = captureLog(() => {
			try {
				notifyUser(absent.ctx, "no ui object");
			} catch {
				threw = true;
			}
		});
		check("notifyUser-console-fallback-ui-absent", !threw && logged2.length === 1 && logged2[0] === "no ui object", `threw=${threw} logged=${JSON.stringify(logged2)}`);
		// a throwing notify falls back to console.log (still no throw)
		const boom = mkUiCtx({ throwOnNotify: true });
		let threw2 = false;
		const logged3 = captureLog(() => {
			try {
				notifyUser(boom.ctx, "rescued");
			} catch {
				threw2 = true;
			}
		});
		check("notifyUser-notify-throw-falls-back-to-console", !threw2 && logged3.length === 1 && logged3[0] === "rescued", `threw=${threw2} logged=${JSON.stringify(logged3)}`);
	}
}

fs.rmSync(dir, { recursive: true, force: true });
fs.rmSync(tmpHome, { recursive: true, force: true });
const failures = check.failures;
console.log(failures === 0 ? "ALL OVERLAY TESTS PASSED" : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
