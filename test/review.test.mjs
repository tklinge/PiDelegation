/**
 * PiDelegation — plan review cycle foundation tests (no LLM, no network).
 *
 * Run from anywhere:  node test/review.test.mjs
 *
 * Uses pi's bundled jiti to load the extension's TS directly. Locate jiti via
 * PI_JITI env var, or auto-derive from `which pi`. Follows the guards/tools
 * suite pattern: fake HOME set BEFORE import, stub alias for
 * @earendil-works/pi-coding-agent, check() counter, watchdog.
 */
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------- watchdog
// Hard per-suite wall-clock cap + section tracking (see guards.test.mjs).
const WATCHDOG_CAP_MS = 120000;
let wdSection = "(startup)";
let wdLastCheck = "(none)";
const section = (name) => { wdSection = name; };
setTimeout(() => {
	console.error(`[watchdog] TIMEOUT after ${WATCHDOG_CAP_MS}ms — section="${wdSection}" lastCheck="${wdLastCheck}"`);
	process.exit(1);
}, WATCHDOG_CAP_MS);
process.on("uncaughtException", (e) => {
	const msg = e && e.message ? e.message : String(e);
	console.error(`[watchdog] UNCAUGHT EXCEPTION — section="${wdSection}" lastCheck="${wdLastCheck}" :: ${msg}`);
	process.exit(1);
});

let failures = 0;
const check = (name, cond, extra = "") => {
	console.log(`${cond ? "PASS" : "FAIL"} ${name} ${extra}`.trimEnd());
	if (!cond) failures++;
	wdLastCheck = name;
};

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

const { createJiti } = await import(pathToFileURL(findJiti()).href);

// Fake HOME BEFORE importing any module that touches ~/.pi (isolation).
const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pi-delegation-review-"));
process.env.HOME = tmpHome;
fs.mkdirSync(path.join(tmpHome, ".pi", "agent"), { recursive: true });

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
	alias: { "@earendil-works/pi-coding-agent": stubFile },
});

const types = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/types.ts"));
const configMod = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/config.ts"));
const store = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/plan-store.ts"));
const review = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/review.ts"));
const prompts = await jiti.import(path.join(repoRoot, ".pi/extensions/delegation/prompts.ts"));

// ---------------------------------------------------------------- 1. renderer
section("1. renderPlanReviewMarkdown");
{
	const plan = {
		id: "20260907-120000-review-cycle",
		version: 1,
		goal: "Add review gate",
		repo: "/tmp/repo",
		createdAt: "x",
		updatedAt: "x",
		status: "active",
		outlook: [
			"String task one",
			{ title: "Item two", profile: "deep", detail: "Does the thing. Why: reasons." },
		],
		tasks: [],
	};
	const doc = review.renderPlanReviewMarkdown(plan, { now: "2026-09-07T12:00:00.000Z" });
	check("render-goal-heading", /^# Add review gate\n/.test(doc));
	check("render-steps", doc.includes("## Steps"));
	check("render-string-item", doc.includes("- [ ] String task one"));
	check("render-item-title", doc.includes("- [ ] Item two"));
	check("render-item-profile", doc.includes("  - profile: deep"));
	check("render-item-detail", doc.includes("  - Does the thing. Why: reasons."));
	check("render-deterministic", review.renderPlanReviewMarkdown(plan, { now: "2026-09-07T12:00:00.000Z" }) === doc);
	const empty = review.renderPlanReviewMarkdown({ ...plan, outlook: [] }, { now: "t" });
	check("render-empty-outlook", empty.includes("- (no outlook yet)"));
}

// ---------------------------------------------------------------- 2. parser
section("2. parsePlanFile");
{
	const doc = review.renderPlanReviewMarkdown(
		{
			id: "p1", version: 1, goal: "Goal X", repo: "/r", createdAt: "", updatedAt: "", status: "active",
			outlook: ["Alpha", { title: "Beta", profile: "fast", detail: "D1" }], tasks: [],
		},
		{ now: "t" },
	);
	const parsed = review.parsePlanFile(doc);
	check("parse-goal", parsed.goal === "Goal X", parsed.goal);
	check("parse-outlook-count", parsed.outlook.length === 2, JSON.stringify(parsed.outlook));
	check("parse-outlook-0", parsed.outlook[0] && parsed.outlook[0].title === "Alpha");
	check("parse-outlook-1-title", parsed.outlook[1] && parsed.outlook[1].title === "Beta");
	check("parse-outlook-1-profile", parsed.outlook[1] && parsed.outlook[1].profile === "fast");
	check("parse-outlook-1-detail", parsed.outlook[1] && parsed.outlook[1].detail === "D1");
	check("parse-hash-stable", parsed.contentHash === review.parsePlanFile(doc).contentHash);
	check("parse-hash-sensitive", review.parsePlanFile(doc + "x").contentHash !== parsed.contentHash);
	check("parse-sha256-format", /^[0-9a-f]{64}$/.test(parsed.contentHash));
	const noSteps = "# Solo goal\n\nSome prose, no checklist.\n";
	check("parse-no-checklist", review.parsePlanFile(noSteps).outlook.length === 0);
	const ctx = "## Context\n\nShip the gate.\n\n## Steps\n\n- [ ] a\n";
	check("parse-context-fallback", review.parsePlanFile(ctx).goal === "Ship the gate.", review.parsePlanFile(ctx).goal);
}

// ---------------------------------------------------------------- 3. doc write
section("3. writePlanDoc");
{
	const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-review-doc-"));
	const abs = review.writePlanDoc(repoDir, ".pi/plan-review", "p1.md", "# hi\n");
	check("write-doc-path", abs === path.join(repoDir, ".pi", "plan-review", "p1.md"), abs);
	check("write-doc-content", fs.readFileSync(abs, "utf8") === "# hi\n");
	check("write-doc-mode", (fs.statSync(abs).mode & 0o777) === 0o600, `mode=${(fs.statSync(abs).mode & 0o777).toString(8)}`);
}

// ---------------------------------------------------------------- 4. evidence store
section("4. evidence store");
{
	const appends = [];
	const es = review.createEvidenceStore((t, d) => appends.push([t, d]));
	es.record({ planId: "p1", event: "pending", at: "t1" });
	es.record({ planId: "p1", event: "approved", source: "plannotator", contentHash: "abc", at: "t2" });
	es.record({ planId: "p2", event: "pending", at: "t3" });
	check("evidence-latest", es.latest("p1") && es.latest("p1").event === "approved");
	check("evidence-all", es.all("p1").length === 2 && es.all("p2").length === 1);
	check("evidence-none", es.latest("nope") === undefined);
	check(
		"evidence-append",
		appends.length === 3 && appends[1][0] === "delegation-review-evidence" && appends[1][1].event === "approved",
		JSON.stringify(appends),
	);
	const quiet = review.createEvidenceStore(); // no appendEntry → must not throw
	quiet.record({ planId: "p1", event: "pending", at: "t" });
	check("evidence-no-append-ok", quiet.latest("p1").event === "pending");
}

// ---------------------------------------------------------------- 5. config keys
section("5. config keys");
{
	const cfg = configMod.loadConfig();
	check("cfg-default-gate", cfg.reviewGate === "hard", cfg.reviewGate);
	check("cfg-default-docdir", cfg.reviewDocDir === ".pi/plan-review", cfg.reviewDocDir);
	check("cfg-default-rereview", cfg.reviewReReview === "explicit", cfg.reviewReReview);
	check("cfg-default-pointer", cfg.planDocPointer === true, String(cfg.planDocPointer));
	const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-review-cfg-"));
	fs.mkdirSync(path.join(repoDir, ".pi"), { recursive: true });
	fs.writeFileSync(
		path.join(repoDir, ".pi", "delegation.json"),
		JSON.stringify({
			reviewGate: "advisory",
			reviewDocDir: "local/reviews",
			reviewReReview: "always",
			planDocPointer: false,
		}),
	);
	const r1 = configMod.loadConfig(repoDir);
	check("cfg-repo-gate", r1.reviewGate === "advisory", r1.reviewGate);
	check("cfg-repo-docdir", r1.reviewDocDir === "local/reviews", r1.reviewDocDir);
	check("cfg-repo-rereview", r1.reviewReReview === "always", r1.reviewReReview);
	check("cfg-repo-pointer", r1.planDocPointer === false, String(r1.planDocPointer));
	fs.writeFileSync(
		path.join(repoDir, ".pi", "delegation.json"),
		JSON.stringify({
			reviewGate: "banana",
			reviewDocDir: "../../etc",
			reviewReReview: 42,
			planDocPointer: "yes",
		}),
	);
	const r2 = configMod.loadConfig(repoDir);
	check("cfg-bad-gate-falls-back", r2.reviewGate === "hard", r2.reviewGate);
	check("cfg-escape-docdir-falls-back", r2.reviewDocDir === ".pi/plan-review", r2.reviewDocDir);
	check("cfg-bad-rereview-falls-back", r2.reviewReReview === "explicit", r2.reviewReReview);
	check("cfg-bad-pointer-falls-back", r2.planDocPointer === true, String(r2.planDocPointer));
}

// ---------------------------------------------------------------- 6. plan-store round-trip
section("6. plan-store review round-trip");
{
	const p = store.createPlan("Store review", "/tmp/repo", ["t1"]);
	check("store-fresh-no-review", p.review === undefined, JSON.stringify(p.review));
	p.review = { status: "pending", file: ".pi/plan-review/x.md", reviewedVersion: 1 };
	store.savePlan(p);
	let re = store.loadPlan(p.id);
	check(
		"store-pending-roundtrip",
		re && re.review && re.review.status === "pending" && re.review.file === ".pi/plan-review/x.md" && re.review.reviewedVersion === 1,
		JSON.stringify(re && re.review),
	);
	re.review = {
		status: "approved", source: "plannotator", file: ".pi/plan-review/x.md",
		contentHash: "ab".repeat(32), approvedAt: "t", feedback: "lgtm", reviewId: "r1", reviewedVersion: 2,
	};
	store.savePlan(re);
	re = store.loadPlan(p.id);
	check(
		"store-approved-roundtrip",
		re && re.review && re.review.status === "approved" && re.review.source === "plannotator" &&
			re.review.contentHash === "ab".repeat(32) && re.review.reviewedVersion === 2,
		JSON.stringify(re && re.review),
	);
	store.updatePlan(re, { status: "superseded" });
	re = store.loadPlan(p.id);
	check("store-superseded-roundtrip", re && re.status === "superseded", re && re.status);
	check("store-terminal-superseded", re ? types.IS_TERMINAL_PLAN(re) === true : false);
	// Malformed review → dropped entirely (defensive)
	const jsonPath = store.planJsonPath(re.id);
	const raw = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
	raw.review = { status: "weird", file: "x" };
	fs.writeFileSync(jsonPath, JSON.stringify(raw));
	const bad = store.loadPlan(re.id);
	check("store-malformed-review-dropped", bad && bad.review === undefined, JSON.stringify(bad && bad.review));
	// Valid minimal review → kept, unknown fields ignored
	raw.review = { status: "approved", file: "f.md", reviewedVersion: 1, extra: "ignored" };
	fs.writeFileSync(jsonPath, JSON.stringify(raw));
	const ok = store.loadPlan(re.id);
	check(
		"store-valid-review-keeps-known",
		ok && ok.review && ok.review.file === "f.md" && ok.review.reviewedVersion === 1 && ok.review.extra === undefined,
		JSON.stringify(ok && ok.review),
	);
}

// ---------------------------------------------------------------- 7. mission planContext
section("7. buildMissionPrompt planContext");
{
	const base = { taskId: "t1", title: "T", mission: "Do the thing" };
	const plain = prompts.buildMissionPrompt(base);
	check("mission-no-pc", !plain.includes("PLAN OF RECORD") && !plain.includes("Plan of record:"));
	const withPc = prompts.buildMissionPrompt({
		...base,
		planContext: { planDocPath: "/p/plan.md", priorReportPaths: ["/p/t1.md", "/p/t2.md"] },
	});
	check("mission-pc-heading", withPc.includes("PLAN OF RECORD"));
	check("mission-pc-doc", withPc.includes("Plan of record: /p/plan.md — read for context."));
	check(
		"mission-pc-reports",
		withPc.includes("Prior task reports: /p/t1.md, /p/t2.md — attach-reports content was inlined above; read further detail from these files."),
	);
	const docOnly = prompts.buildMissionPrompt({ ...base, planContext: { planDocPath: "/p/plan.md" } });
	check("mission-pc-doc-only", docOnly.includes("Plan of record: /p/plan.md") && !docOnly.includes("Prior task reports:"));
	check("mission-pc-empty-omitted", !prompts.buildMissionPrompt({ ...base, planContext: {} }).includes("PLAN OF RECORD"));
}

console.log(failures === 0 ? "ALL REVIEW FOUNDATION TESTS PASSED" : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
