/**
 * PiDelegation — shared test harness (not a test itself; run via the suites).
 *
 * Extracted verbatim from the five test/*.test.mjs suites (finding F5): the
 * pi/jiti locator, the per-suite watchdog, and the check() assertion counter.
 * Plain node, no deps — import from a suite, never run directly.
 *
 *   findJiti() / importCreateJiti() — locate pi's bundled jiti
 *       (PI_JITI env var → `which pi` → standard global install path), then
 *       import its createJiti. Pass { wantPiPkgRoot: true } to also resolve
 *       pi's package root (the directory hosting node_modules/@earendil-works/
 *       pi-tui) and get { jiti, piPkgRoot } instead of a path.
 *   createWatchdog({ capMs, counters }) — hard wall-clock cap + section
 *       tracking; turns uncaught exceptions into a labeled, non-stack-only
 *       failure. counters:false reproduces the review suite's leaner message
 *       (no checks=/failed= part, no counter updates).
 *   createCheck(wd, { dashExtra, trimEnd }) — PASS/FAIL logger wired to the
 *       watchdog's lastCheck/checks/failed tracking; the running failure
 *       count lives on check.failures. Variants reproduce the exact output
 *       shape each suite printed before extraction.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/**
 * Locate pi's bundled jiti (lib/jiti.mjs). Order: PI_JITI env var, then
 * `which pi` walked to pi's install, then the standard global install path.
 * Throws "cannot locate pi's bundled jiti (set PI_JITI)" when nothing hits.
 */
export function findJiti({ wantPiPkgRoot = false } = {}) {
	const candidates = [];
	if (process.env.PI_JITI) candidates.push(process.env.PI_JITI);
	let piPkgRoot = null;
	try {
		const piBin = execFileSync("which", ["pi"], { encoding: "utf8" }).trim();
		const real = fs.realpathSync(piBin); // → …/node_modules/@earendil-works/pi-coding-agent/dist/cli.js
		if (wantPiPkgRoot) {
			// walk up until the directory hosting node_modules/@earendil-works/pi-tui
			for (let d = path.dirname(real); d !== path.dirname(d); d = path.dirname(d)) {
				if (fs.existsSync(path.join(d, "node_modules", "@earendil-works", "pi-tui"))) {
					piPkgRoot = d;
					break;
				}
			}
			if (piPkgRoot) candidates.push(path.join(piPkgRoot, "node_modules", "jiti", "lib", "jiti.mjs"));
		} else {
			candidates.push(
				path.join(path.dirname(real), "..", "node_modules", "jiti", "lib", "jiti.mjs"),
			);
		}
	} catch {
		/* no pi on PATH */
	}
	const homePkgRoot = path.join(os.homedir(), ".local", "lib", "node_modules", "@earendil-works", "pi-coding-agent");
	if (wantPiPkgRoot) {
		if (fs.existsSync(path.join(homePkgRoot, "node_modules", "@earendil-works", "pi-tui"))) {
			candidates.push(path.join(homePkgRoot, "node_modules", "jiti", "lib", "jiti.mjs"));
			piPkgRoot ??= homePkgRoot;
		}
	} else {
		candidates.push(
			path.join(homePkgRoot, "node_modules", "jiti", "lib", "jiti.mjs"),
		);
	}
	for (const c of candidates) {
		if (c && fs.existsSync(c)) return wantPiPkgRoot ? { jiti: c, piPkgRoot } : c;
	}
	throw new Error("cannot locate pi's bundled jiti (set PI_JITI)");
}

function pathToFileSafe(p) {
	return new URL(`file://${p}`).href;
}

/** findJiti() (unless a path is given) + import its createJiti. Call this
 * while the REAL HOME is still in effect (the locator falls back to paths
 * under os.homedir()); suites fake process.env.HOME afterwards. */
export async function importCreateJiti(jitiPath = findJiti()) {
	const { createJiti } = await import(pathToFileSafe(jitiPath));
	return { createJiti };
}

/**
 * Hard per-suite wall-clock cap + section tracking. Catches async hangs
 * (spawn-smoke child that never exits, kill-ladder awaits, jiti-load stalls)
 * and turns uncaught exceptions into a labeled, non-stack-only failure.
 * Returns { section(name), noteCheck(name, cond), state } — pass the object
 * to createCheck() to wire check() into the tracking.
 */
export function createWatchdog({ capMs, counters = true }) {
	const state = { section: "(startup)", lastCheck: "(none)", checks: 0, failed: 0 };
	const describe = () => {
		let s = `section="${state.section}" lastCheck="${state.lastCheck}"`;
		if (counters) s += ` checks=${state.checks} failed=${state.failed}`;
		return s;
	};
	setTimeout(() => {
		console.error(`[watchdog] TIMEOUT after ${capMs}ms — ${describe()}`);
		process.exit(1);
	}, capMs); // ref'd on purpose: a ref'd timer keeps a promise-hung process alive so the cap actually fires
	process.on("uncaughtException", (e) => {
		const msg = e?.message ? e.message : String(e);
		console.error(`[watchdog] UNCAUGHT EXCEPTION — ${describe()} :: ${msg}`);
		process.exit(1);
	});
	return {
		state,
		section: (name) => { state.section = name; },
		noteCheck: (name, cond) => {
			state.lastCheck = name;
			if (counters) {
				state.checks++;
				if (!cond) state.failed++;
			}
		},
	};
}

/**
 * PASS/FAIL logger + failure counter (check.failures), wired to a watchdog.
 * Output shapes (kept byte-identical to the pre-extraction suites):
 *   default         `PASS name extra`        (extra default "" → trailing space)
 *   dashExtra       `PASS name — extra`      (omitted entirely when empty)
 *   trimEnd         default, trailing whitespace trimmed
 */
export function createCheck(wd, { dashExtra = false, trimEnd = false } = {}) {
	const check = (name, cond, extra = "") => {
		let line = dashExtra
			? `${cond ? "PASS" : "FAIL"} ${name}${extra ? ` — ${extra}` : ""}`
			: `${cond ? "PASS" : "FAIL"} ${name} ${extra}`;
		if (trimEnd) line = line.trimEnd();
		console.log(line);
		if (!cond) check.failures++;
		wd.noteCheck(name, cond);
	};
	check.failures = 0;
	return check;
}
