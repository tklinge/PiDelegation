/**
 * PiDelegation — worker session transcript reader unit tests (no LLM, no network).
 *
 * Run from anywhere:  node test/transcript.test.mjs
 *
 * Uses pi's bundled jiti to load the extension's TS directly. Locate jiti via
 * PI_JITI env var, or auto-derive from `which pi`.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------- watchdog (T13b)
// Hard per-suite wall-clock cap + section tracking. Catches async hangs
// (spawn-smoke child that never exits, kill-ladder awaits, jiti-load stalls)
// and turns uncaught exceptions into a labeled, non-stack-only failure.
const WATCHDOG_CAP_MS = 180000;
let wdSection = "(startup)";
let wdLastCheck = "(none)";
let wdChecks = 0;
let wdFailed = 0;
const section = (name) => { wdSection = name; };
const _watchdogTimer = setTimeout(() => {
	console.error(`[watchdog] TIMEOUT after ${WATCHDOG_CAP_MS}ms — section="${wdSection}" lastCheck="${wdLastCheck}" checks=${wdChecks} failed=${wdFailed}`);
	process.exit(1);
}, WATCHDOG_CAP_MS);
process.on("uncaughtException", (e) => {
	const msg = e && e.message ? e.message : String(e);
	console.error(`[watchdog] UNCAUGHT EXCEPTION — section="${wdSection}" lastCheck="${wdLastCheck}" checks=${wdChecks} failed=${wdFailed} :: ${msg}`);
	process.exit(1);
});

function findJiti() {
	const candidates = [];
	if (process.env.PI_JITI) candidates.push(process.env.PI_JITI);
	try {
		const piBin = execFileSync("which", ["pi"], { encoding: "utf8" }).trim();
		const real = fs.realpathSync(piBin); // → …/node_modules/@earendil-works/pi-coding-agent/dist/cli.js
		candidates.push(
			path.join(path.dirname(real), "..", "node_modules", "jiti", "lib", "jiti.mjs"),
		);
	} catch {
		/* no pi on PATH */
	}
	candidates.push(
		path.join(os.homedir(), ".local", "lib", "node_modules", "@earendil-works", "pi-coding-agent", "node_modules", "jiti", "lib", "jiti.mjs"),
	);
	for (const c of candidates) {
		if (c && fs.existsSync(c)) return c;
	}
	throw new Error("cannot locate pi's bundled jiti (set PI_JITI)");
}

function pathToFileSafe(p) {
	return new URL(`file://${p}`).href;
}

const { createJiti } = await import(pathToFileSafe(findJiti()));
const jiti = createJiti(import.meta.url);
const { transcriptLines } = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/transcript.ts"));

let failures = 0;
const check = (name, cond, extra = "") => {
	console.log(`${cond ? "PASS" : "FAIL"} ${name} ${extra}`);
	if (!cond) failures++;
	wdLastCheck = name; wdChecks++; if (!cond) wdFailed++;
};

// ---------------------------------------------------------------- fixture
section("fixture");

const LONG_PATH = "/very/deep/repository/path/" + "x".repeat(90) + "/worker.ts"; // 100+ chars → 80-char cap
const LONG_BODY_LINE = "B".repeat(300); // must be truncated to maxResultChars

const fixtureLines = [
	// skipped: header / bookkeeping
	JSON.stringify({ type: "session", version: 3, id: "abc12345-0000-0000-0000-000000000000", timestamp: "2026-08-25T00:00:00.000Z", cwd: "/tmp" }),
	JSON.stringify({ type: "session_info", id: "aaaa1111", parentId: null, timestamp: "2026-08-25T00:00:00.001Z", name: "task t1: fixture" }),
	JSON.stringify({ type: "model_change", id: "bbbb2222", parentId: "aaaa1111", timestamp: "2026-08-25T00:00:00.002Z", provider: "P", modelId: "m" }),
	JSON.stringify({ type: "thinking_level_change", id: "cccc3333", parentId: "bbbb2222", timestamp: "2026-08-25T00:00:00.003Z", thinkingLevel: "high" }),
	// skipped: user message (mission is shown elsewhere)
	JSON.stringify({ type: "message", id: "00000001", parentId: "cccc3333", timestamp: "2026-08-25T00:00:00.004Z", message: { role: "user", content: [{ type: "text", text: "TASK: do the thing\n(full mission body here)" }], timestamp: 1787000000004 } }),
	// assistant: multi-line thinking, multi-line text, one toolCall with long path
	JSON.stringify({ type: "message", id: "00000002", parentId: "00000001", timestamp: "2026-08-25T00:00:01.000Z", message: { role: "assistant", content: [
		{ type: "thinking", thinking: "Plan A: check the file\nThen run the test", thinkingSignature: "s" },
		{ type: "text", text: "Here is the answer.\nSecond paragraph line." },
		{ type: "toolCall", id: "call_1", name: "read", arguments: { path: LONG_PATH } },
	], api: "openai-completions", provider: "P", model: "m", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse", timestamp: 1787000001000 } }),
	// toolResult ok: very long multi-line body → ONE line, truncated
	JSON.stringify({ type: "message", id: "00000003", parentId: "00000002", timestamp: "2026-08-25T00:00:02.000Z", message: { role: "toolResult", toolCallId: "call_1", toolName: "read", content: [
		{ type: "text", text: LONG_BODY_LINE + "\n" + "C".repeat(500) + "\nthird line" },
	], isError: false, timestamp: 1787000002000 } }),
	// toolResult error: short body kept verbatim
	JSON.stringify({ type: "message", id: "00000004", parentId: "00000003", timestamp: "2026-08-25T00:00:03.000Z", message: { role: "toolResult", toolCallId: "call_2", toolName: "bash", content: [{ type: "text", text: "command not found" }], isError: true, timestamp: 1787000003000 } }),
	// bashExecution (exit code set)
	JSON.stringify({ type: "message", id: "00000005", parentId: "00000004", timestamp: "2026-08-25T00:00:04.000Z", message: { role: "bashExecution", command: "echo hello", output: "hello", exitCode: 0, cancelled: false, truncated: false, timestamp: 1787000004000 } }),
	// custom display:true → included as plain lines
	JSON.stringify({ type: "message", id: "00000006", parentId: "00000005", timestamp: "2026-08-25T00:00:05.000Z", message: { role: "custom", customType: "delegation-protocol", content: "custom visible line", display: true, timestamp: 1787000005000 } }),
	// custom display:false → skipped
	JSON.stringify({ type: "message", id: "00000007", parentId: "00000006", timestamp: "2026-08-25T00:00:06.000Z", message: { role: "custom", customType: "delegation-protocol", content: "custom hidden line", display: false, timestamp: 1787000006000 } }),
	// malformed line → ignored
	'{"type":"message","id":"00000008","parentId":"00000007","timestamp":"2026-08-25T00:00:07.000Z","message":{',
	// unknown entry type → ignored
	JSON.stringify({ type: "frobnicate", id: "00000009", parentId: "00000007", timestamp: "2026-08-25T00:00:08.000Z" }),
];

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pideleg-transcript-"));
const sessionPath = path.join(dir, "session.jsonl");
fs.writeFileSync(sessionPath, fixtureLines.join("\n") + "\n", "utf8");

// ---------------------------------------------------------------- assertions
section("assertions");

const MAX = 120;
const expected = [
	"◆ Plan A: check the file",
	"◆ Then run the test",
	"Here is the answer.",
	"Second paragraph line.",
	`→ read ${LONG_PATH.slice(0, 80)}`,
	`  ✓ read: ${"B".repeat(MAX)}…`,
	"  ✗ bash: command not found",
	"→ $ echo hello (exit 0)",
	"custom visible line",
];

const got = transcriptLines(sessionPath);
check("exact-line-sequence", JSON.stringify(got) === JSON.stringify(expected), `got=${JSON.stringify(got)}`);
check("thinking-prefix", got[0]?.startsWith("◆ ") === true && got[1]?.startsWith("◆ ") === true, JSON.stringify(got.slice(0, 2)));
check("text-no-prefix", got[2] === "Here is the answer." && !got[2].startsWith("◆ ") && !got[2].startsWith("→ "), JSON.stringify(got.slice(2, 4)));
check("toolcall-reuses-summarize", got[4] === `→ read ${LONG_PATH.slice(0, 80)}`, JSON.stringify(got[4]));
check("toolresult-one-line", got[5]?.startsWith("  ✓ read: ") === true && got[5].length === 2 + 1 + 1 + 4 + 2 + MAX + 1, `len=${got[5]?.length}`);
check("toolresult-truncation-bound", got.every((l) => l.length <= MAX + 30), `longest=${Math.max(...got.map((l) => l.length))}`);
check("toolresult-error-mark", got[6] === "  ✗ bash: command not found", JSON.stringify(got[6]));
check("no-mission-leak", !got.some((l) => l.includes("full mission body here")), "");
check("no-hidden-custom", !got.some((l) => l.includes("custom hidden line")), "");
check("malformed-and-unknown-ignored", got.length === expected.length, `len=${got.length}`);

// truncation honors a custom maxResultChars
const got50 = transcriptLines(sessionPath, { maxResultChars: 50 });
check("custom-maxresultchars", got50[5] === `  ✓ read: ${"B".repeat(50)}…`, JSON.stringify(got50[5]));
check("custom-maxresultchars-leaves-short-alone", got50[6] === "  ✗ bash: command not found", JSON.stringify(got50[6]));

// collapseThinking: each thinking block → one marker line; everything else identical
const collapsed = transcriptLines(sessionPath, { collapseThinking: true });
const expectedCollapsed = [
	"◆ thinking (2 lines)",
	"Here is the answer.",
	"Second paragraph line.",
	`→ read ${LONG_PATH.slice(0, 80)}`,
	`  ✓ read: ${"B".repeat(MAX)}…`,
	"  ✗ bash: command not found",
	"→ $ echo hello (exit 0)",
	"custom visible line",
];
check("collapse-thinking-marker", JSON.stringify(collapsed) === JSON.stringify(expectedCollapsed), `got=${JSON.stringify(collapsed)}`);
check("collapse-leaves-nonthinking-untouched", JSON.stringify(collapsed.slice(1)) === JSON.stringify(expected.slice(2)), `got=${JSON.stringify(collapsed.slice(1))}`);
// empty thinking block → no marker at all
const emptyThinkPath = path.join(dir, "emptythink.jsonl");
fs.writeFileSync(emptyThinkPath, JSON.stringify({ type: "message", id: "00000001", parentId: null, timestamp: "2026-08-25T00:00:00.000Z", message: { role: "assistant", content: [ { type: "thinking", thinking: "   \n\n" }, { type: "text", text: "only text" } ] } }) + "\n", "utf8");
check("collapse-empty-thinking-no-marker", JSON.stringify(transcriptLines(emptyThinkPath, { collapseThinking: true })) === JSON.stringify(["only text"]), JSON.stringify(transcriptLines(emptyThinkPath, { collapseThinking: true })));
check("uncompressed-empty-thinking-no-lines", JSON.stringify(transcriptLines(emptyThinkPath)) === JSON.stringify(["only text"]), JSON.stringify(transcriptLines(emptyThinkPath)));

// missing file → []
check("missing-file-empty-array", JSON.stringify(transcriptLines("/nonexistent")) === "[]", JSON.stringify(transcriptLines("/nonexistent")));
// empty file → []
const emptyPath = path.join(dir, "empty.jsonl");
fs.writeFileSync(emptyPath, "", "utf8");
check("empty-file-empty-array", JSON.stringify(transcriptLines(emptyPath)) === "[]", "");

fs.rmSync(dir, { recursive: true, force: true });

console.log(failures === 0 ? "ALL TRANSCRIPT TESTS PASSED" : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
