/**
 * Typecheck the delegation extension against the *installed* pi's own types.
 *
 * There is no build step and no runtime dependency: the three packages the
 * extension imports (`@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui`,
 * `typebox`) plus `@types/node` are provided by the pi install, so we link them
 * into the gitignored ./node_modules as symlinks (same locator the test suites
 * use: PI_JITI → `which pi` → standard global install path) and then run
 * `tsc --noEmit -p tsconfig.json`. Linking pi's own copies — rather than
 * installing our own — is what keeps the checked types identical to the types
 * pi ships.
 *
 * TOOLING POLICY (the why for the whole dev-tooling scaffold; biome.json is JSON
 * with no room for this, so it lives here and in AGENTS.md "Tooling"):
 *
 * - devDependencies are pinned EXACTLY (`typescript` 5.9.3, `@biomejs/biome`
 *   2.6.9, no `^`): both tools report findings that depend on their version, so a
 *   silent minor bump must not show up as new errors in someone else's diff.
 * - the `lint` scope comes from biome.json `files.includes` (the extension's .ts
 *   files plus `test` .mjs files) and `npm run lint` is a bare `biome lint`, so
 *   the config — not a hand-picked path argument — defines what is checked. Rules
 *   stay at biome's `recommended` preset and every override must be justified by a
 *   finding it silences; there are none yet (e.g. `noConsole` fires zero times
 *   under 2.6.9 recommended, so it gets no `off` entry). `local/` and
 *   `node_modules/` drop out via `vcs.useIgnoreFile`.
 * - the FORMATTER IS OFF, deliberately and permanently: adopting one churns
 *   ~8.3k of the repo's ~6.5k lines (measured with house-style settings — tabs,
 *   double quotes, 180 cols), which would bury every real change and destroy
 *   blame. House style is tabs, double quotes, long lines fine; keep diffs
 *   minimal. If a formatter is ever adopted it must be its own isolated commit.
 * - `typecheck` links the INSTALLED pi's types on purpose (see above): that is how
 *   the no-pin compatibility policy (DESIGN.md §13.1) is enforced — pi releases
 *   often and there is no version pin, so this run plus the five suites ARE the
 *   compatibility test after a pi upgrade.
 *
 * Run:  npm run typecheck
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const nm = path.join(repoRoot, "node_modules");

// ---------------------------------------------------------------- pi locator
// Mirrors findJiti() in test/*.test.mjs: PI_JITI env var, `which pi`, then the
// standard global install path.
function findPiPackageDir() {
	const candidates = [];
	if (process.env.PI_JITI) {
		// …/pi-coding-agent/node_modules/jiti/lib/jiti.mjs → package root
		candidates.push(path.resolve(path.dirname(process.env.PI_JITI), "..", ".."));
	}
	try {
		const piBin = execFileSync("which", ["pi"], { encoding: "utf8" }).trim();
		// …/pi-coding-agent/dist/bundle/cli.js → package root
		candidates.push(path.resolve(path.dirname(fs.realpathSync(piBin)), "..", ".."));
	} catch {
		/* no pi on PATH */
	}
	candidates.push(path.join(os.homedir(), ".local", "lib", "node_modules", "@earendil-works", "pi-coding-agent"));
	for (const c of candidates) {
		if (c && fs.existsSync(path.join(c, "package.json")) && fs.existsSync(path.join(c, "dist", "index.d.ts"))) return c;
	}
	throw new Error("cannot locate the pi install (set PI_JITI to pi's bundled jiti, e.g. …/pi-coding-agent/node_modules/jiti/lib/jiti.mjs)");
}

const piPkg = findPiPackageDir();
const piNm = path.join(piPkg, "node_modules");

// ------------------------------------------------------------- node_modules
function linkAbs(target, relLinkPath) {
	const linkPath = path.join(nm, relLinkPath);
	if (!fs.existsSync(target)) {
		console.warn(`[typecheck] note: missing ${target} — skipped ${relLinkPath}`);
		return;
	}
	fs.mkdirSync(path.dirname(linkPath), { recursive: true });
	let existing;
	try {
		existing = fs.readlinkSync(linkPath);
	} catch {
		existing = undefined;
	}
	if (existing !== undefined) {
		if (path.resolve(path.dirname(linkPath), existing) === target) return;
		fs.rmSync(linkPath, { recursive: true, force: true });
	} else if (fs.existsSync(linkPath)) {
		// A real (npm-installed) directory we do not own: leave it alone.
		console.warn(`[typecheck] note: ${relLinkPath} is a real directory — left as-is`);
		return;
	}
	fs.symlinkSync(target, linkPath, "junction");
}

function link(relTargetPath, relLinkPath) {
	linkAbs(path.join(piNm, relTargetPath), relLinkPath);
}

fs.mkdirSync(nm, { recursive: true });
// pi itself first: its .d.ts files re-export the extension API types.
linkAbs(piPkg, path.join("@earendil-works", "pi-coding-agent"));
link(path.join("@earendil-works", "pi-tui"), path.join("@earendil-works", "pi-tui"));
link("typebox", "typebox");
link(path.join("@types", "node"), path.join("@types", "node"));

console.log(`[typecheck] pi: ${piPkg} (v${JSON.parse(fs.readFileSync(path.join(piPkg, "package.json"), "utf8")).version})`);

// ---------------------------------------------------------------------- tsc
const tsc = path.join(nm, ".bin", "tsc");
if (!fs.existsSync(tsc)) {
	console.error("[typecheck] typescript is not installed — run `npm install` first");
	process.exit(1);
}
try {
	execFileSync(tsc, ["--noEmit", "-p", path.join(repoRoot, "tsconfig.json")], { cwd: repoRoot, stdio: "inherit" });
	console.log("[typecheck] OK — no type errors");
} catch (e) {
	console.error(`[typecheck] FAILED (tsc exit ${e.status})`);
	process.exit(e.status ?? 1);
}
