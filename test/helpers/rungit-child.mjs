/**
 * Child-process fixture for the runGit fd-2 checks in test/guards.test.mjs.
 * NOT a suite — never run directly; the guards suite spawns this.
 *
 * Why a child at all: AGENTS.md → "Git noise in non-repo dirs" requires
 * `stdio: ["ignore","pipe","ignore"]` on runGit's execFileSync so git's
 * `fatal: not a git repository` never reaches the user's TERMINAL — i.e. never
 * reaches fd 2. That is a property of the fd, and it cannot be observed from
 * inside the same process: a `process.stderr.write` spy hooks the JS stream,
 * while an inherited child writes straight to descriptor 2, bypassing the spy
 * entirely. Spying in-process therefore certifies nothing (an earlier revision
 * of these checks did exactly that and stayed green with the guard removed).
 * Running runGit HERE and letting the parent read THIS process's captured
 * fd 2 is the arrangement where an `stdio: "inherit"` regression must show up.
 *
 * argv: <cwd> <mode>  where mode is
 *   guarded    — call the real runGit() from worker.ts (the code under test)
 *   unguarded  — call execFileSync with stdio ["ignore","pipe","inherit"],
 *                i.e. exactly what a regression would look like, as a control
 *                on the observation channel
 * One JSON line on fd 1: {"mode","ran","threw","result"}. Exit 0 once the JSON
 * line is out; non-zero if the module never loaded (so the parent can tell a
 * clean fd 2 from a dead child, instead of passing vacuously).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { importCreateJiti } from "./harness.mjs";

const cwd = process.argv[2];
const mode = process.argv[3] ?? "guarded";
const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..", "..");

// fake HOME before importing the extension (plan rule: tests never touch the
// real ~/.pi/plans); the jiti locator already ran against the real home. The
// child removes it again — no fixture litter left behind per guards run.
const { createJiti } = await importCreateJiti();
const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "pideleg-runGit-child-home-"));
process.env.HOME = fakeHome;
const jiti = createJiti(import.meta.url);
const { runGit } = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/worker.ts"));

let threw = "none";
let result;
if (mode === "unguarded") {
	const { execFileSync } = await import("node:child_process");
	try {
		// no stdio guard: git's stderr goes to OUR fd 2, which the parent captured
		result = execFileSync("git", ["status", "--porcelain"], { cwd, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "inherit"] });
	} catch (e) {
		threw = e?.code ?? e?.message ?? String(e);
	}
} else {
	try {
		result = runGit(cwd, ["status", "--porcelain"]);
	} catch (e) {
		threw = e?.message ?? String(e);
	}
}

process.stdout.write(`${JSON.stringify({ mode, ran: true, threw, result })}\n`);
try {
	fs.rmSync(fakeHome, { recursive: true, force: true });
} catch {
	/* litter is not a test failure — and never a non-zero exit, which the
	 * parent reads as "the child died", i.e. as a FAILED check */
}
