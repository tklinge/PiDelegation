/**
 * PiDelegation — plan review cycle foundation tests (no LLM, no network).
 *
 * Run from anywhere:  node test/review.test.mjs
 *
 * Uses pi's bundled jiti to load the extension's TS directly. Locate jiti via
 * PI_JITI env var, or auto-derive from `which pi`. Follows the guards/tools
 * suite pattern (shared harness: test/helpers/harness.mjs — jiti locator,
 * watchdog, check() counter): fake HOME set BEFORE import, stub alias for
 * @earendil-works/pi-coding-agent.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createCheck, createWatchdog, importCreateJiti } from "./helpers/harness.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// ---------------------------------------------------------------- watchdog
// Hard per-suite wall-clock cap + section tracking (see helpers/harness.mjs;
// counters:false keeps this suite's leaner watchdog message + check tracking).
const wd = createWatchdog({ capMs: 120000, counters: false });
const section = wd.section;

const check = createCheck(wd, { trimEnd: true });

const { createJiti } = await importCreateJiti();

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
		outlook: ["String task one", { title: "Item two", profile: "deep", detail: "Does the thing. Why: reasons." }],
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

	// THE notes invariant (verifier t12-J): standing rules must NEVER reach the review doc —
	// the doc's hash is the review gate, so any notes text in the render would turn
	// `set_plan_notes` (conductor-only, unreviewed) into an intent channel next to the
	// human-approved plan of record. Byte-identity is the strongest form: it pins that
	// adding notes changes NOTHING, and it holds for every hash computed over the render.
	const NOTES = "SMUGGLED STANDING RULE — must never appear in the plan of record.";
	const docWithNotes = review.renderPlanReviewMarkdown({ ...plan, notes: NOTES }, { now: "2026-09-07T12:00:00.000Z" });
	check("render-ignores-standing-rules-bytewise", docWithNotes === doc, `Δ${docWithNotes.length - doc.length} chars`);
	check("render-stands-rules-out-of-doc", !docWithNotes.includes(NOTES) && !docWithNotes.includes("SMUGGLED"), docWithNotes.slice(0, 80));
}

// ---------------------------------------------------------------- 2. parser
section("2. parsePlanFile");
{
	const doc = review.renderPlanReviewMarkdown(
		{
			id: "p1",
			version: 1,
			goal: "Goal X",
			repo: "/r",
			createdAt: "",
			updatedAt: "",
			status: "active",
			outlook: ["Alpha", { title: "Beta", profile: "fast", detail: "D1" }],
			tasks: [],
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

// ------------------------------------------------- 2b. outlook intent fields
section("2b. outlook-intent-fields");
{
	const mission = "Read test/guards.test.mjs, then append a section that asserts X.\nRun the suite. Acceptance: ALL GUARD TESTS PASSED.";
	const plan = {
		id: "p6",
		version: 1,
		goal: "Goal 6",
		repo: "/r",
		createdAt: "",
		updatedAt: "",
		status: "active",
		tasks: [],
		outlook: [{ title: "With intent", profile: "balanced", detail: "Why this exists.", mission }, { title: "Title only" }],
	};
	const doc = review.renderPlanReviewMarkdown(plan, { now: "t" });
	check(
		"render-item-mission",
		doc.includes("  - mission: Read test/guards.test.mjs, then append a section that asserts X. Run the suite. Acceptance: ALL GUARD TESTS PASSED."),
		doc
			.split("\n")
			.filter((l) => l.includes("mission"))
			.join(" | ")
			.slice(0, 120),
	);
	check("render-mission-one-line", doc.split("\n").filter((l) => l.includes("mission")).length === 1, "mission must not re-flow the doc");
	check("render-mission-absent-when-none", !doc.includes("mission", doc.indexOf("Title only")), doc.split("\n").slice(-6).join(" | "));

	// the doc is the plan of record: what the reviewer reads must include the intent
	const parsed = review.parsePlanFile(doc);
	check(
		"parse-mission",
		parsed.outlook[0]?.mission === "Read test/guards.test.mjs, then append a section that asserts X. Run the suite. Acceptance: ALL GUARD TESTS PASSED.",
		JSON.stringify(parsed.outlook[0]),
	);
	check("parse-mission-not-detail", parsed.outlook[0]?.detail === "Why this exists.", JSON.stringify(parsed.outlook[0]?.detail));
	check("parse-mission-absent", parsed.outlook[1]?.mission === undefined, JSON.stringify(parsed.outlook[1]));

	// a mission longer than the doc's cap is truncated MIDDLE-OUT, not cut at the end
	const huge = review.renderPlanReviewMarkdown({ ...plan, outlook: [{ title: "Long", mission: `HEAD ${"MID ".repeat(700)} END-MARKER-ACCEPTS` }] }, { now: "t" });
	const mline = huge.split("\n").find((l) => l.trim().startsWith("- mission:")) ?? "";
	check(
		"render-mission-capped-middle-out",
		mline.startsWith("  - mission: HEAD") && mline.includes("END-MARKER-ACCEPTS") && mline.includes("middle truncated") && Buffer.byteLength(mline, "utf8") < 2300,
		`${Buffer.byteLength(mline, "utf8")} bytes, tail kept: ${mline.includes("END-MARKER-ACCEPTS")}`,
	);
	// the mission stays ONE doc line — a cap marker must never inject a newline into the checklist
	check("render-mission-no-newline", huge.split("\n").filter((l) => l.includes("MID")).length <= 1, huge.split("\n").filter((l) => l.includes("MID")).length + " lines");

	// normalizeOutlook: the schema advertises objects; bare strings still work, and
	// nothing blank is stored
	const N = store.normalizeOutlook;
	check(
		"normalize-strings-become-objects",
		JSON.stringify(N(["  Alpha  ", "", "   ", "Beta"])) === JSON.stringify([{ title: "Alpha" }, { title: "Beta" }]),
		JSON.stringify(N(["  Alpha  ", "", "   ", "Beta"])),
	);
	check(
		"normalize-trims-and-drops-blank-fields",
		JSON.stringify(N([{ title: " T ", profile: "  ", detail: " d ", mission: "", extra: "x" }])) === JSON.stringify([{ title: "T", detail: "d" }]),
		JSON.stringify(N([{ title: " T ", profile: "  ", detail: " d ", mission: "", extra: "x" }])),
	);
	check(
		"normalize-drops-junk",
		JSON.stringify(N([{ profile: "deep" }, null, 7, "ok", { title: "  " }])) === JSON.stringify([{ title: "ok" }]),
		JSON.stringify(N([{ profile: "deep" }, null, 7, "ok", { title: "  " }])),
	);
	check("normalize-non-array", JSON.stringify(N(undefined)) === "[]" && JSON.stringify(N("x")) === "[]", JSON.stringify(N("x")));

	// what createPlan/setOutlook persist is always the object form (index.ts passes raw args)
	const p6 = store.createPlan("Goal 6", "/r", ["Alpha", { title: "Beta", mission }]);
	check(
		"createplan-normalizes",
		p6.outlook.every((o) => o && typeof o === "object" && typeof o.title === "string"),
		JSON.stringify(p6.outlook),
	);
	check("createplan-keeps-mission", store.loadPlan(p6.id).outlook[1].mission === mission, "mission lost between tool and disk");
	store.setOutlook(p6, ["gamma"]);
	check("setoutlook-normalizes", JSON.stringify(store.loadPlan(p6.id).outlook) === JSON.stringify([{ title: "gamma" }]), JSON.stringify(store.loadPlan(p6.id).outlook));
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
	es.record({ planId: "p1", event: "approved", source: "manual", contentHash: "abc", at: "t2" });
	es.record({ planId: "p2", event: "pending", at: "t3" });
	check("evidence-latest", es.latest("p1") && es.latest("p1").event === "approved");
	check("evidence-all", es.all("p1").length === 2 && es.all("p2").length === 1);
	check("evidence-none", es.latest("nope") === undefined);
	check("evidence-append", appends.length === 3 && appends[1][0] === "delegation-review-evidence" && appends[1][1].event === "approved", JSON.stringify(appends));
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
		re?.review && re.review.status === "pending" && re.review.file === ".pi/plan-review/x.md" && re.review.reviewedVersion === 1,
		JSON.stringify(re?.review),
	);
	re.review = {
		status: "approved",
		source: "manual",
		file: ".pi/plan-review/x.md",
		contentHash: "ab".repeat(32),
		approvedAt: "t",
		feedback: "lgtm",
		reviewedVersion: 2,
	};
	store.savePlan(re);
	re = store.loadPlan(p.id);
	check(
		"store-approved-roundtrip",
		re?.review && re.review.status === "approved" && re.review.source === "manual" && re.review.contentHash === "ab".repeat(32) && re.review.reviewedVersion === 2,
		JSON.stringify(re?.review),
	);
	store.updatePlan(re, { status: "superseded" });
	re = store.loadPlan(p.id);
	check("store-superseded-roundtrip", re && re.status === "superseded", re?.status);
	check("store-terminal-superseded", re ? types.IS_TERMINAL_PLAN(re) === true : false);
	// Malformed review → dropped entirely (defensive)
	const jsonPath = store.planJsonPath(re.id);
	const raw = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
	raw.review = { status: "weird", file: "x" };
	fs.writeFileSync(jsonPath, JSON.stringify(raw));
	const bad = store.loadPlan(re.id);
	check("store-malformed-review-dropped", bad && bad.review === undefined, JSON.stringify(bad?.review));
	// Valid minimal review → kept, unknown fields ignored
	raw.review = { status: "approved", file: "f.md", reviewedVersion: 1, extra: "ignored" };
	fs.writeFileSync(jsonPath, JSON.stringify(raw));
	const ok = store.loadPlan(re.id);
	check("store-valid-review-keeps-known", ok?.review && ok.review.file === "f.md" && ok.review.reviewedVersion === 1 && ok.review.extra === undefined, JSON.stringify(ok?.review));
	// The drift-classification baseline (types.ts `approvedBytesPath`) is a KNOWN field: it must
	// survive a reload, or classification would work until the first restart and then degrade.
	// Its ABSENCE is the back-compat case — an older plan.json still loads with a review block.
	{
		const raw2 = JSON.parse(fs.readFileSync(store.planJsonPath(re.id), "utf8"));
		raw2.review = { status: "approved", file: "f.md", reviewedVersion: 1, contentHash: "cd".repeat(32), approvedBytesPath: store.approvedDocPath(re.id) };
		fs.writeFileSync(store.planJsonPath(re.id), JSON.stringify(raw2));
		const withBaseline = store.loadPlan(re.id);
		check("store-approved-bytes-path-roundtrips", withBaseline?.review?.approvedBytesPath === store.approvedDocPath(re.id), JSON.stringify(withBaseline?.review ?? null));
		raw2.review = { status: "approved", file: "f.md", reviewedVersion: 1, approvedBytesPath: 42 };
		fs.writeFileSync(store.planJsonPath(re.id), JSON.stringify(raw2));
		const badBaseline = store.loadPlan(re.id);
		check(
			"store-malformed-approved-bytes-dropped-not-review",
			badBaseline?.review?.status === "approved" && badBaseline?.review?.approvedBytesPath === undefined,
			JSON.stringify(badBaseline?.review ?? null),
		);
		delete raw2.review.approvedBytesPath;
		fs.writeFileSync(store.planJsonPath(re.id), JSON.stringify(raw2));
		check("store-plan-without-baseline-still-loads", store.loadPlan(re.id)?.review?.status === "approved", "a review block from before the baseline field must still load");
	}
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
	check("mission-pc-reports", withPc.includes("Prior task reports: /p/t1.md, /p/t2.md — attach-reports content was inlined above; read further detail from these files."));
	const docOnly = prompts.buildMissionPrompt({ ...base, planContext: { planDocPath: "/p/plan.md" } });
	check("mission-pc-doc-only", docOnly.includes("Plan of record: /p/plan.md") && !docOnly.includes("Prior task reports:"));
	check("mission-pc-empty-omitted", !prompts.buildMissionPrompt({ ...base, planContext: {} }).includes("PLAN OF RECORD"));
}

// ---------------------------------------------------------------- 8. approval policy
section("8. applyApprovalEvidence (approval binds the doc as it stands)");
{
	const doc = "# Gate\n\n## Steps\n\n- [ ] A\n";
	const hash = (s) => review.sha256Hex(s);
	const mkPlan = (reviewBlock) => ({
		id: "p-approval",
		version: 3,
		goal: "Gate",
		repo: "/r",
		createdAt: "",
		updatedAt: "",
		status: "active",
		outlook: [],
		tasks: [],
		review: reviewBlock,
	});
	const pending = { status: "pending", file: ".pi/plan-review/p.md", contentHash: hash("# OLD\n"), reviewedVersion: 1 };

	// a plain approval binds the bytes handed in, not the stored hash
	{
		const plan = mkPlan({ ...pending });
		const out = review.applyApprovalEvidence(plan, doc, "2026-09-07T12:00:00.000Z");
		check("approve-kind-approved", out.kind === "approved", out.kind);
		check("approve-binds-doc-hash", out.review?.contentHash === hash(doc), String(out.review?.contentHash).slice(0, 12));
		check("approve-not-stored-hash", out.review?.contentHash !== pending.contentHash);
		check("approve-fields", out.review?.status === "approved" && out.review?.source === "manual" && out.review?.approvedAt === "2026-09-07T12:00:00.000Z");
		check("approve-syncs-reviewed-version", out.review?.reviewedVersion === 3, String(out.review?.reviewedVersion));
		check("approve-keeps-file", out.review?.file === ".pi/plan-review/p.md");
		check("approve-evidence-hash-is-doc", out.evidence?.contentHash === hash(doc) && out.evidence?.event === "approved" && out.evidence?.source === "manual");
		check("approve-evidence-at", out.evidence?.at === "2026-09-07T12:00:00.000Z" && out.evidence?.planId === "p-approval");
		check("approve-pure-input", plan.review.status === "pending" && plan.review.contentHash === pending.contentHash, JSON.stringify(plan.review));
		check("approve-carried-hash-flag", out.rehashed === true, String(out.rehashed)); // stored hash was the pre-edit one
		// the ordinary case: the gate was armed against these very bytes
		const inSync = review.applyApprovalEvidence(mkPlan({ ...pending, contentHash: hash(doc) }), doc, "t7");
		check("approve-in-sync-not-rehashed", inSync.kind === "approved" && inSync.rehashed === false, `kind=${inSync.kind} rehashed=${inSync.rehashed}`);
	}

	// drift-re-armed / edited-while-approved: re-approving closes on the NEW bytes
	{
		const approvedStale = { status: "approved", source: "manual", file: "f.md", contentHash: hash("# OLD\n"), approvedAt: "earlier", reviewedVersion: 2 };
		const out = review.applyApprovalEvidence(mkPlan(approvedStale), doc, "t2");
		check("approve-after-edit-is-fresh", out.kind === "approved" && out.rehashed === true, `${out.kind} rehashed=${out.rehashed}`);
		check("approve-after-edit-new-at", out.review?.approvedAt === "t2" && out.review?.contentHash === hash(doc));
		check("approve-after-edit-evidence", out.evidence?.event === "approved" && out.evidence?.contentHash === hash(doc));
	}

	// re-approving the SAME bytes = no-op (no new evidence, original approvedAt)
	{
		const approvedFresh = { status: "approved", source: "manual", file: "f.md", contentHash: hash(doc), approvedAt: "first", reviewedVersion: 2 };
		const out = review.applyApprovalEvidence(mkPlan(approvedFresh), doc, "t3");
		check("approve-unchanged-noop", out.kind === "unchanged" && out.evidence === null && out.rehashed === false, out.kind);
		check("approve-unchanged-keeps-approvedAt", out.review?.approvedAt === "first", String(out.review?.approvedAt));
	}

	// an absent doc never satisfies the gate
	{
		const armedStates = [
			["pending", pending],
			["approved", { status: "approved", file: "f.md", contentHash: hash(doc), reviewedVersion: 1 }],
		];
		for (const [label, block] of armedStates) {
			const out = review.applyApprovalEvidence(mkPlan(block), null, "t4");
			check(`approve-missing-doc-refused-${label}`, out.kind === "refused" && out.review === null && out.evidence === null, out.kind);
		}
		// a plan with no review block is refused for the same reason (nothing to bind);
		// index.ts has its own "no review state" message and never reaches this branch
		check("approve-no-review-state-refused", review.applyApprovalEvidence(mkPlan(undefined), doc, "t5").kind === "refused");
	}

	// the gate's own comparison: doc-of-record vs the APPROVED-AT hash still bites
	{
		const out = review.applyApprovalEvidence(mkPlan({ ...pending }), doc, "t6");
		const approvedHash = out.review?.contentHash;
		check("teeth-edit-after-approval-drifts", hash(doc + "\nlate edit\n") !== approvedHash);
		check("teeth-unchanged-doc-matches", hash(doc) === approvedHash);
	}
}

// ---------------------------------------------------------------- 9. drift CLASSIFICATION (pure)
//
// Classification is COMMENTARY: it says what changed, it never decides whether the gate
// blocks (DESIGN.md §5.5). The decision-identity proof lives in test/tools.test.mjs
// (`drift-decision-identical-with-and-without-baseline`); everything here is about the shape
// and the wording that message is built from.
section("9. classifyDocDrift / describeDocDrift");
{
	const doc = review.renderPlanReviewMarkdown(
		{
			id: "p9",
			version: 1,
			goal: "Classify the drift",
			repo: "/r",
			createdAt: "",
			updatedAt: "",
			status: "active",
			outlook: ["Step one", "Step two"],
			tasks: [],
		},
		{ now: "t" },
	);
	const cap = review.APPROVED_BYTES_MAX_BYTES;

	// appendix-only append: a NEW heading, nothing touched above it
	{
		const cur = `${doc}\n## Appendix\n\nAdjudication table: t3 landed clean.\nMore evidence rows.\n`;
		const addedLines = cur.split(/\r?\n/).length - doc.split(/\r?\n/).length;
		const s = review.classifyDocDrift(doc, cur);
		check("classify-appendix-added-lines", s && s.added === addedLines && s.removed === 0, `${JSON.stringify(s)} expected +${addedLines}/−0`);
		check("classify-appendix-touched", s && JSON.stringify(s.headingsTouched) === JSON.stringify(["## Appendix"]), JSON.stringify(s?.headingsTouched));
		check("classify-appendix-only-additions", s?.headingsOnlyAdditions === true, String(s?.headingsOnlyAdditions));
		check(
			"classify-appendix-goal-untouched",
			s?.headingsUnchanged.includes("# Classify the drift") && s?.headingsUnchanged.includes("## Steps"),
			JSON.stringify(s?.headingsUnchanged),
		);
		const line = review.describeDocDrift(s);
		check(
			"classify-appendix-message",
			line.includes(`+${addedLines}/\u22120 lines`) && line.includes('new "## Appendix" only') && line.includes('no change under "# Classify the drift", "## Steps"'),
			line,
		);
	}

	// the goal rewritten: the binding part of the doc changed — no "new section" softening
	{
		const cur = doc.replace("# Classify the drift", "# Abandon the plan, rewrite the approach");
		const s = review.classifyDocDrift(doc, cur);
		check("classify-goal-touched", s?.headingsTouched.includes("# Abandon the plan, rewrite the approach"), JSON.stringify(s?.headingsTouched));
		check("classify-goal-not-additions-only", s?.headingsOnlyAdditions === false, String(s?.headingsOnlyAdditions));
		check("classify-goal-steps-untouched", s?.headingsUnchanged.includes("## Steps"), JSON.stringify(s?.headingsUnchanged));
	}

	// an edit INSIDE an approved section (a step added): touched, and NOT "new section"
	{
		const cur = doc.replace("- [ ] Step two", "- [ ] Step two\n- [ ] Step two-and-a-half");
		const s = review.classifyDocDrift(doc, cur);
		check("classify-steps-edit-touched", s?.headingsTouched.includes("## Steps") && s.added === 1 && s.removed === 0, JSON.stringify(s));
		check("classify-steps-edit-not-new-section", s?.headingsOnlyAdditions === false, String(s?.headingsOnlyAdditions));
		check("classify-steps-edit-goal-unchanged", s?.headingsUnchanged.includes("# Classify the drift"), JSON.stringify(s?.headingsUnchanged));
	}

	// removals are counted, and a removed heading counts as touched
	{
		const cur = doc.replace(/## Ground rules[\s\S]*$/, "");
		const s = review.classifyDocDrift(doc, cur);
		check("classify-removal-counted", s && s.removed > 0 && s.headingsTouched.includes("## Ground rules"), JSON.stringify(s));
		check("classify-removal-not-additions-only", s?.headingsOnlyAdditions === false, String(s?.headingsOnlyAdditions));
	}

	// whitespace-only: the hash differs, the text does not — say exactly that
	{
		const cur =
			doc
				.split("\n")
				.map((l) => `${l}  `)
				.join("\n") + "\n\n";
		const s = review.classifyDocDrift(doc, cur);
		check("classify-whitespace-flagged", s?.identicalExceptWhitespace === true, JSON.stringify(s));
		check("classify-whitespace-zero-counts", s?.added === 0 && s?.removed === 0 && s?.headingsTouched.length === 0, JSON.stringify(s));
		check("classify-whitespace-message", review.describeDocDrift(s).includes("whitespace/newline-only edit"), review.describeDocDrift(s));
		// CRLF vs LF is the same trap in disguise: split the same way parsePlanFile does
		check(
			"classify-crlf-not-phantom-drift",
			review.classifyDocDrift(doc, doc.replace(/\n/g, "\r\n"))?.identicalExceptWhitespace === true,
			"CRLF reflow must not read as a content change",
		);
		check("classify-identical-input", review.classifyDocDrift(doc, doc)?.identicalExceptWhitespace === true, "byte-identical input is not a content change");
	}

	// binary-ish noise: must classify without throwing, and honestly report a rewrite
	{
		const noisy = `# Classify the drift\n\n${"\u0000\u0001\fffé˿\u{1f4a9}".repeat(40)}\n`;
		let s = null;
		let threw = null;
		try {
			s = review.classifyDocDrift(doc, noisy);
		} catch (e) {
			threw = String(e);
		}
		check("classify-noise-does-not-throw", threw === null && s != null, threw ?? "ok");
		check("classify-noise-counts-lines", s != null && Number.isFinite(s.added) && Number.isFinite(s.removed) && s.removed > 0 && s.added > 0, JSON.stringify(s));
		check("classify-noise-no-phantom-unchanged", s != null && s.headingsUnchanged.includes("## Steps") === false, JSON.stringify(s?.headingsUnchanged));
	}

	// no baseline → null (never "no drift", never "unreadable")
	check("classify-null-baseline", review.classifyDocDrift(null, doc) === null && review.classifyDocDrift(doc, null) === null && review.classifyDocDrift(null, null) === null);
	check("classify-null-says-no-detail", review.describeDocDrift(null) === "no detail available (approved bytes not recorded)", review.describeDocDrift(null));
	const shapeOnce = JSON.stringify(review.classifyDocDrift(doc, `${doc}\n## X\n`));
	const shapeTwice = JSON.stringify(review.classifyDocDrift(doc, `${doc}\n## X\n`));
	check("classify-pure-repeatable", shapeOnce === shapeTwice, "a read-only check must be byte-stable across calls");
	check("classify-input-not-mutated", doc.includes("## Ground rules"), "the classifier must not touch its inputs");

	// size guard: store up to the cap, nothing above it (detail degrades, verdict does not)
	check("classify-bytes-under-cap", review.approvedBytesForStorage("x".repeat(1024))?.length === 1024);
	check("classify-bytes-at-cap-stored", review.approvedBytesForStorage("x".repeat(cap))?.length === cap, `cap=${cap}`);
	check("classify-bytes-over-cap-dropped", review.approvedBytesForStorage("x".repeat(cap + 1)) === null, "over-cap docs are classified without detail");
	check("classify-cap-is-256kib", cap === 262144, String(cap));
	check("classify-cap-not-wasting-utf8-bytes", review.approvedBytesForStorage("\u00e9".repeat(cap)) === null, "the cap is bytes, not UTF-16 code units");
}

// ---------------------------------------------------------------- 10. approval baseline (classification data only)
section("10. approval baseline (approvedBytesPath)");
{
	const doc = "# Gate\n\n## Steps\n\n- [ ] A\n";
	const hash = (s) => review.sha256Hex(s);
	const mkPlan = (reviewBlock) => ({
		id: "p-baseline",
		version: 1,
		goal: "Gate",
		repo: "/r",
		createdAt: "",
		updatedAt: "",
		status: "active",
		outlook: [],
		tasks: [],
		review: reviewBlock,
	});
	const armed = { status: "pending", file: ".pi/plan-review/p.md", contentHash: review.sha256Hex("# OLD\n"), reviewedVersion: 1 };

	const withBaseline = review.applyApprovalEvidence(mkPlan({ ...armed }), doc, "t1", { approvedBytesPath: "/home/u/.pi/plans/p-baseline/approved-doc.md" });
	check("baseline-recorded-on-approval", withBaseline.review?.approvedBytesPath === "/home/u/.pi/plans/p-baseline/approved-doc.md", JSON.stringify(withBaseline.review ?? null));
	check(
		"baseline-not-in-evidence",
		Object.keys(withBaseline.evidence ?? {})
			.sort()
			.join(",") === "at,contentHash,event,planId,source",
		JSON.stringify(withBaseline.evidence ?? null),
	);

	// a re-approval after drift must not keep the PRE-drift baseline
	const stale = {
		status: "approved",
		source: "manual",
		file: "f.md",
		contentHash: review.sha256Hex("# OLD\n"),
		approvedAt: "e",
		reviewedVersion: 1,
		approvedBytesPath: "/old/baseline.md",
	};
	const reApproved = review.applyApprovalEvidence(mkPlan(stale), doc, "t2");
	check("baseline-replaced-not-inherited", reApproved.kind === "approved" && reApproved.review?.approvedBytesPath === undefined, JSON.stringify(reApproved.review ?? null));
	const reApprovedNew = review.applyApprovalEvidence(mkPlan(stale), doc, "t2", { approvedBytesPath: "/new/baseline.md" });
	check("baseline-new-on-reapproval", reApprovedNew.review?.approvedBytesPath === "/new/baseline.md", JSON.stringify(reApprovedNew.review ?? null));

	// the no-op branch keeps the baseline that already matches these bytes, and mutates nothing
	const inSync = { status: "approved", source: "manual", file: "f.md", contentHash: hash(doc), approvedAt: "first", reviewedVersion: 1, approvedBytesPath: "/keep/baseline.md" };
	const unchanged = review.applyApprovalEvidence(mkPlan(inSync), doc, "t3", { approvedBytesPath: "/should-not-be-used.md" });
	check("baseline-kept-on-unchanged", unchanged.kind === "unchanged" && unchanged.review?.approvedBytesPath === "/keep/baseline.md", JSON.stringify(unchanged.review ?? null));
	check("baseline-pure-input", inSync.approvedBytesPath === "/keep/baseline.md", JSON.stringify(inSync));

	// refused stays refused — no review block, so no baseline either
	const refused = review.applyApprovalEvidence(mkPlan({ ...armed }), null, "t4", { approvedBytesPath: "/nope.md" });
	check("baseline-refused-stays-refused", refused.kind === "refused" && refused.review === null && refused.evidence === null, refused.kind);
}

const failures = check.failures;
console.log(failures === 0 ? "ALL REVIEW FOUNDATION TESTS PASSED" : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
