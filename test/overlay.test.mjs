/**
 * PiDelegation — /plan overlay pager unit tests (no LLM, no network).
 *
 * Run from anywhere:  node test/overlay.test.mjs
 *
 * Covers: mission wrapping, report wrapping, transcript-backed live view
 * (stick-to-tail, hold position across growth, end re-sticks, partial tail
 * line) and the liveLines fallback.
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
const { PlanOverlayComponent, turnBar, turnFill, turnPct, turnWarningTier, widgetLines } = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/ui.ts"));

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

fs.rmSync(dir, { recursive: true, force: true });
fs.rmSync(tmpHome, { recursive: true, force: true });
const failures = check.failures;
console.log(failures === 0 ? "ALL OVERLAY TESTS PASSED" : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
