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
	"contextWarnTokens",
	"contextBudgetTokens",
	"reportCapBytes",
	"digestCapBytes",
	"maxAttachedReportBytes",
	"maxTurns",
	"loopThresholdWarn",
	"loopThresholdAbort",
	"model",
	"thinking",
	"gitRecord",
];

function coerceNumber(v: unknown, fallback: number): number {
	return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback;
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
		out[name] = entry;
	}
	return out;
}

/**
 * Render the live profile table shown to the conductor (RESEARCH.md §4.2).
 * Empty string when there are no profiles.
 */
export function renderProfileTable(profiles: Record<string, Profile>, defaultProfile?: string): string {
	const names = Object.keys(profiles ?? {});
	if (names.length === 0) return "";
	const lines = ["Available model profiles:"];
	for (const name of names) {
		const p = profiles[name];
		let line = ` - ${name} (${p.model}, ${p.thinking ? `thinking ${p.thinking}` : "no thinking"})`;
		if (p.description) line += `: ${p.description}`;
		lines.push(line);
	}
	lines.push(`Choose the profile per task by nature of the work; default: ${defaultProfile ?? names[0] ?? "none"}.`);
	return lines.join("\n");
}

/** Sanity: the soft warn tier must fire below the hard ceiling. Exported so
 *  per-dispatch ceiling overrides (index.ts) re-apply the same rule. */
export function enforceThresholdSanity(cfg: DelegationConfig): void {
	if (cfg.contextWarnTokens >= cfg.contextBudgetTokens)
		cfg.contextWarnTokens = Math.max(1, cfg.contextBudgetTokens - 32_000);
}

/**
 * Load effective config: defaults ← global ← repo (when repo path given).
 * Never throws.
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
					(cfg as Record<string, unknown>)[key] = value === null ? null : String(value).trim();
				}
			} else if (key === "gitRecord") {
				if (typeof value === "boolean") cfg.gitRecord = value;
			} else {
				(cfg as Record<string, number>)[key] = coerceNumber(value, cfg[key] as number);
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

	// sanity: warn/abort thresholds must be ordered
	if (cfg.loopThresholdAbort <= cfg.loopThresholdWarn) cfg.loopThresholdAbort = cfg.loopThresholdWarn + 2;
	// sanity: warn/ceiling thresholds must be ordered (warn fires below the hard ceiling)
	enforceThresholdSanity(cfg);
	return cfg;
}
