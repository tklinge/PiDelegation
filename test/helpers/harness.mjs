/**
 * PiDelegation — shared test harness (not a test itself; run via the suites).
 *
 * One home for the three pieces of plumbing every suite in test/ needs — the
 * pi/jiti locator, the per-suite watchdog, and the check() assertion counter — so a fix
 * lands once: a new pi install layout or jiti path only has to be taught to
 * findPiInstalls() below, and all five suites plus scripts/typecheck.mjs (which imports
 * this rather than mirroring it) get it together.
 * Plain node, no deps — import from a suite, never run directly.
 *
 *   findJiti() / importCreateJiti() — locate pi's bundled jiti
 *       (PI_JITI env var → `which pi` → managed install → standard global
 *       install path), then import its createJiti. Pass { wantPiPkgRoot: true }
 *       to also resolve pi's install root (the directory hosting
 *       node_modules/@earendil-works/pi-tui) and get { jiti, piPkgRoot }
 *       instead of a path.
 *   findPiInstalls() — the ordered candidate list both locators walk; exported
 *       so scripts/typecheck.mjs shares ONE locator instead of mirroring it.
 *   createWatchdog({ capMs, counters }) — hard wall-clock cap + section
 *       tracking; turns uncaught exceptions into a labeled, non-stack-only
 *       failure. A hung await otherwise exits 0 with no final tally, which is
 *       indistinguishable from green. counters:false reproduces the review
 *       suite's leaner message (no checks=/failed= part, no counter updates).
 *   createCheck(wd, { dashExtra, trimEnd }) — PASS/FAIL logger wired to the
 *       watchdog's lastCheck/checks/failed tracking; the running failure
 *       count lives on check.failures. The variants exist so each suite keeps
 *       printing exactly its own output shape.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const PI_PKG_REL = path.join("@earendil-works", "pi-coding-agent");
const PI_TUI_REL = path.join("node_modules", "@earendil-works", "pi-tui");

function ancestors(from) {
	const out = [];
	for (let d = from; d && d !== path.dirname(d); d = path.dirname(d)) out.push(d);
	return out;
}

/** Nearest ancestor of `from` (inclusive) holding `probeRel`. */
function holderOf(from, probeRel) {
	for (const d of ancestors(from)) if (fs.existsSync(path.join(d, probeRel))) return d;
	return null;
}

/** `<install>/install/{current-version,releases/<v>}` entries of a pi managed
 * install (`~/.pi/agent/install`), most-specific first. */
function managedInstalls(instDir) {
	const out = [];
	let version = "";
	try {
		version = fs.readFileSync(path.join(instDir, "current-version"), "utf8").trim();
	} catch {
		/* no version file */
	}
	if (version) out.push(path.join(instDir, "releases", version));
	try {
		for (const v of fs.readdirSync(path.join(instDir, "releases")).sort().reverse()) out.push(path.join(instDir, "releases", v));
	} catch {
		/* no releases dir */
	}
	return out;
}

/** true when `dir`'s package.json is the pi-coding-agent package itself. */
function piPackageName(dir) {
	try {
		return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")).name === "@earendil-works/pi-coding-agent";
	} catch {
		return false;
	}
}

/**
 * Ordered candidate pi installs: `[{ nodeModulesDir, pkgDir }]`, best first,
 * where nodeModulesDir is the directory holding pi's bundled deps (jiti,
 * @earendil-works/pi-tui, typebox, @types/node) and pkgDir is the
 * @earendil-works/pi-coding-agent package dir (null when not identifiable).
 * Covers both install layouts seen in the wild: a plain global npm install
 * (`<prefix>/lib/node_modules/@earendil-works/pi-coding-agent`, deps nested in
 * the package) and the managed installer (`<agentDir>/bin/pi` launcher reading
 * `<agentDir>/install/current-version`, deps hoisted into
 * `<agentDir>/install/releases/<version>/node_modules`). This is the ONE
 * locator: test/helpers consumers and scripts/typecheck.mjs both walk it.
 */
export function findPiInstalls() {
	const roots = [];
	const add = (d) => {
		if (d && !roots.includes(d)) roots.push(d);
	};
	// PI_JITI: …/node_modules/jiti/lib/jiti.mjs → the install dir holding that node_modules
	if (process.env.PI_JITI) add(path.resolve(path.dirname(process.env.PI_JITI), "..", "..", ".."));
	// `which pi`: npm shim → realpath lands inside the package; managed launcher
	// is a real script at <agentDir>/bin/pi and names its release dir instead
	try {
		const real = fs.realpathSync(execFileSync("which", ["pi"], { encoding: "utf8" }).trim());
		const binDir = path.dirname(real);
		add(holderOf(binDir, PI_TUI_REL));
		if (path.basename(binDir) === "bin") {
			const agentDir = path.dirname(binDir);
			if (path.basename(agentDir) === "agent") for (const r of managedInstalls(path.join(agentDir, "install"))) add(r);
		}
	} catch {
		/* no pi on PATH */
	}
	// exported by the managed launcher, so pi child processes carry it
	if (process.env.PI_MANAGED_INSTALL_ROOT) for (const r of managedInstalls(process.env.PI_MANAGED_INSTALL_ROOT)) add(r);
	// standard global install path
	add(path.join(os.homedir(), ".local", "lib", "node_modules", "@earendil-works", "pi-coding-agent"));
	return roots
		.map((r) => {
			const nodeModulesDir = path.join(r, "node_modules");
			// the pi package dir: nested in the install's node_modules (managed
			// installer, whose release dir has its own lockfile-root package.json),
			// or the root itself when the root IS the package (npm global install)
			const nested = path.join(nodeModulesDir, PI_PKG_REL);
			let pkgDir = null;
			if (fs.existsSync(path.join(nested, "package.json"))) pkgDir = nested;
			else if (piPackageName(r)) pkgDir = r;
			return { nodeModulesDir, pkgDir };
		})
		.filter((i) => fs.existsSync(i.nodeModulesDir));
}

/**
 * Locate pi's bundled jiti (lib/jiti.mjs). Order: PI_JITI env var, then
 * findPiInstalls(). Throws "cannot locate pi's bundled jiti (set PI_JITI)"
 * when nothing hits.
 */
export function findJiti({ wantPiPkgRoot = false } = {}) {
	if (!wantPiPkgRoot && process.env.PI_JITI && fs.existsSync(process.env.PI_JITI)) return process.env.PI_JITI;
	for (const { nodeModulesDir } of findPiInstalls()) {
		const jiti = path.join(nodeModulesDir, "jiti", "lib", "jiti.mjs");
		if (!fs.existsSync(jiti)) continue;
		if (!wantPiPkgRoot) return jiti;
		if (fs.existsSync(path.join(nodeModulesDir, "@earendil-works", "pi-tui"))) {
			return { jiti, piPkgRoot: path.dirname(nodeModulesDir) };
		}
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
