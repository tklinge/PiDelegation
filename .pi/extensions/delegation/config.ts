/**
 * PiDelegation — configuration (DESIGN.md §11).
 *
 * Global:  ~/.pi/agent/delegation.json
 * Repo:    <repo>/.pi/delegation.json   (overrides global, key by key)
 *
 * All values are optional in both files; unknown keys are ignored.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { getAgentDir, CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import type { DelegationConfig, Profile } from "./types.ts";
import { DEFAULT_CONFIG } from "./types.ts";

function readJsonFile(file: string): Record<string, unknown> | null {
	try {
		const raw = fs.readFileSync(file, "utf8");
		const parsed = JSON.parse(raw);
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
	} catch {
		// missing or malformed → ignore (defensive; config must never break the session)
	}
	return null;
}

const KNOWN_KEYS: (keyof DelegationConfig)[] = [
	"contextBudgetTokens",
	"reportCapBytes",
	"digestCapBytes",
	"maxAttachedReportBytes",
	"cumulativeDiffCapBytes",
	"maxTurns",
	"handoffGraceMs",
	"loopThresholdWarn",
	"loopThresholdAbort",
	"model",
	"thinking",
	"gitRecord",
	"reviewGate",
	"reviewDocDir",
	"reviewReReview",
	"planDocPointer",
];

function coerceNumber(v: unknown, fallback: number): number {
	return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback;
}

/**
 * The numeric keys of DelegationConfig — exactly the keys the merge loop below
 * handles in its fallback branch (KNOWN_KEYS minus model/thinking and the five
 * explicitly-branched keys). Named so the branch can narrow the key and assign
 * through it without a stringly-keyed cast.
 */
type NumericConfigKey =
	| "contextBudgetTokens"
	| "reportCapBytes"
	| "digestCapBytes"
	| "maxAttachedReportBytes"
	| "cumulativeDiffCapBytes"
	| "maxTurns"
	| "handoffGraceMs"
	| "loopThresholdWarn"
	| "loopThresholdAbort";

const NUMERIC_CONFIG_KEYS = new Set<string>([
	"contextBudgetTokens",
	"reportCapBytes",
	"digestCapBytes",
	"maxAttachedReportBytes",
	"cumulativeDiffCapBytes",
	"maxTurns",
	"handoffGraceMs",
	"loopThresholdWarn",
	"loopThresholdAbort",
]);

function isNumericConfigKey(key: keyof DelegationConfig): key is NumericConfigKey {
	return NUMERIC_CONFIG_KEYS.has(key);
}

/** Coerce a config value to a positive finite number and assign it to `key` (fallback = current value). */
function assignNumber(cfg: DelegationConfig, key: NumericConfigKey, value: unknown): void {
	cfg[key] = coerceNumber(value, cfg[key]);
}

/**
 * Defensively parse a `profiles` map: name → { model, thinking, description }.
 * Keeps only entries with a non-empty string `model`; `thinking` must be a
 * non-empty string or null. Unknown/malformed entries are dropped silently
 * (config must never break the session). Returns null when `v` is not an object.
 */
function parseProfiles(v: unknown): Record<string, Profile> | null {
	if (!v || typeof v !== "object" || Array.isArray(v)) return null;
	const out: Record<string, Profile> = {};
	for (const [name, raw] of Object.entries(v as Record<string, unknown>)) {
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
		const p = raw as Record<string, unknown>;
		if (typeof p.model !== "string" || !p.model.trim()) continue;
		let thinking: string | null;
		if (p.thinking == null) thinking = null;
		else if (typeof p.thinking === "string" && p.thinking.trim()) thinking = p.thinking.trim();
		else continue; // invalid thinking → drop the entry
		const entry: Profile = { model: p.model.trim(), thinking };
		if (typeof p.description === "string" && p.description.trim()) entry.description = p.description.trim();
		if (typeof p.contextBudgetTokens === "number" && Number.isFinite(p.contextBudgetTokens) && p.contextBudgetTokens > 0)
			entry.contextBudgetTokens = p.contextBudgetTokens;
		out[name] = entry;
	}
	return out;
}

/** k-notation for token budgets: 131_072 → "131k" (≥10k → whole k, else 1 decimal). */
export function kNotation(n: number): string {
	const k = n / 1000;
	return `${k >= 10 ? Math.round(k) : (Math.round(k * 10) / 10)}k`;
}

/**
 * SINGLE budget resolver (DESIGN §11): one exported function for
 * every place a task budget is computed (dispatch booking, executor, echo
 * rows, conductor protocol). Precedence: dispatch param > selected profile's
 * own budget > global (merged) default. The profile NAME is the one selected
 * for the dispatch (params.profile ?? defaultProfile) — never the "custom"
 * bookkeeping label, which would silently drop a named profile's advertised
 * budget. A deviated dispatch without a selected profile ("custom")
 * correctly falls back to the global default.
 */
export function resolveEffectiveBudget(cfg: DelegationConfig, profileName: string | null | undefined, paramOverride?: number): number {
	if (typeof paramOverride === "number" && Number.isFinite(paramOverride) && paramOverride > 0) return paramOverride;
	const own = profileName ? cfg.profiles?.[profileName]?.contextBudgetTokens : undefined;
	if (typeof own === "number" && Number.isFinite(own) && own > 0) return own;
	const global = cfg?.contextBudgetTokens;
	return typeof global === "number" && Number.isFinite(global) && global > 0 ? global : DEFAULT_CONFIG.contextBudgetTokens;
}

/**
 * Render the profile table shown to the conductor (profiles are §11 config;
 * the table is what makes them choosable — `description` is the only
 * signal the conductor gets).
 * Empty string when there are no profiles. Each row shows the profile's
 * EFFECTIVE budget via resolveEffectiveBudget (own budget if configured, else
 * the global default). The "default:" line is printed ONLY when a
 * defaultProfile is configured (Note: with no defaultProfile, resolution
 * selects no profile — the table must not claim one exists). `header` lets
 * callers re-label the same table (description summary vs per-result echo).
 */
export function renderProfileTable(cfg: DelegationConfig, header = "Available model profiles:"): string {
	const profiles = cfg?.profiles ?? {};
	const names = Object.keys(profiles);
	if (names.length === 0) return "";
	const lines = [header];
	for (const name of names) {
		const p = profiles[name];
		const budget = resolveEffectiveBudget(cfg, name);
		let line = ` - ${name} (${p.model}, ${p.thinking ? `thinking ${p.thinking}` : "no thinking"}, · ${kNotation(budget)} budget)`;
		if (p.description) line += `: ${p.description}`;
		lines.push(line);
	}
	if (cfg.defaultProfile) lines.push(`Choose the profile per task by nature of the work; default: ${cfg.defaultProfile}.`);
	lines.push("Workers get a wrap-up nudge at 75% of the budget and a graceful stop above it; raise it per task with dispatch_task's contextBudgetTokens when a job is large. Workers also get a turn nudge at 75% of the turn cap and a graceful handoff checkpoint at the cap.");
	return lines.join("\n");
}

/**
 * Load effective config: defaults ← global ← repo (when repo path given).
 *
 * Throws when `defaultProfile` names a profile that does not exist — the
 * intended fail-loud dispatch-time error. Startup- and event-time callers
 * (tool registration, `before_agent_start`, recovery) MUST guard this with
 * try/catch: a bad GLOBAL `defaultProfile` must never crash pi at startup or
 * break agent start — it should warn and skip the dependent behavior, deferring
 * the C4 error to the first dispatch.
 */
export function loadConfig(repoPath?: string): DelegationConfig {
	const cfg: DelegationConfig = { ...DEFAULT_CONFIG };
	const layers: Record<string, unknown>[] = [];

	const globalFile = path.join(getAgentDir(), "delegation.json");
	const g = readJsonFile(globalFile);
	if (g) layers.push(g);

	if (repoPath) {
		const repoFile = path.join(repoPath, CONFIG_DIR_NAME, "delegation.json");
		const r = readJsonFile(repoFile);
		if (r) layers.push(r);
	}

	for (const layer of layers) {
		for (const key of KNOWN_KEYS) {
			if (!(key in layer)) continue;
			const value = layer[key];
			if (key === "model" || key === "thinking") {
				if (value === null || (typeof value === "string" && value.trim())) {
					cfg[key] = value === null ? null : String(value).trim();
				}
			} else if (key === "gitRecord") {
				if (typeof value === "boolean") cfg.gitRecord = value;
			} else if (key === "reviewGate") {
				if (value === "hard" || value === "advisory" || value === "off") cfg.reviewGate = value;
			} else if (key === "reviewDocDir") {
				if (typeof value === "string" && value.trim() && !path.isAbsolute(value) && !value.split("/").includes(".."))
					cfg.reviewDocDir = value.trim();
			} else if (key === "reviewReReview") {
				if (value === "never" || value === "explicit" || value === "always") cfg.reviewReReview = value;
			} else if (key === "planDocPointer") {
				if (typeof value === "boolean") cfg.planDocPointer = value;
			} else if (isNumericConfigKey(key)) {
				assignNumber(cfg, key, value);
			}
		}
	}

	// profiles: layer repo over global (same-named repo entries REPLACE global
	// wholesale); defaultProfile: repo wins when set, else global.
	let profiles: Record<string, Profile> = {};
	let defaultProfile: string | undefined;
	for (const layer of layers) {
		if ("profiles" in layer) {
			const parsed = parseProfiles(layer.profiles);
			if (parsed) profiles = { ...profiles, ...parsed };
		}
		if ("defaultProfile" in layer) {
			const v = layer.defaultProfile;
			if (typeof v === "string" && v.trim()) defaultProfile = v.trim();
		}
	}
	cfg.profiles = profiles;
	cfg.defaultProfile = defaultProfile;

	// fail early if defaultProfile names a nonexistent profile
	if (defaultProfile && !profiles[defaultProfile]) {
		throw new Error(
			`Config error: defaultProfile '${defaultProfile}' does not name a known profile. ` +
				`Available profiles: ${Object.keys(profiles).join(", ") || "(none)"}. ` +
				`Fix the config or remove the defaultProfile key.`,
			);
	}

	// sanity: loop thresholds must be ordered
	if (cfg.loopThresholdAbort <= cfg.loopThresholdWarn) cfg.loopThresholdAbort = cfg.loopThresholdWarn + 2;
	return cfg;
}
