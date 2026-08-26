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
		if (typeof p.contextBudgetTokens === "number" && Number.isFinite(p.contextBudgetTokens) && p.contextBudgetTokens > 0)
			entry.contextBudgetTokens = p.contextBudgetTokens;
		out[name] = entry;
	}
	return out;
}

/** k-notation for token budgets: 131_072 → "131k" (≥10k → whole k, else 1 decimal). */
function kNotation(n: number): string {
	const k = n / 1000;
	return `${k >= 10 ? Math.round(k) : (Math.round(k * 10) / 10)}k`;
}

/**
 * Render the live profile table shown to the conductor (RESEARCH.md §4.2).
 * Empty string when there are no profiles. `globalBudget` is the effective
 * global budget in tokens; profiles without their own budget show it.
 */
export function renderProfileTable(profiles: Record<string, Profile>, defaultProfile?: string, globalBudget?: number): string {
	const names = Object.keys(profiles ?? {});
	if (names.length === 0) return "";
	const lines = ["Available model profiles:"];
	for (const name of names) {
		const p = profiles[name];
		const budget = p.contextBudgetTokens ?? (Number.isFinite(globalBudget) && (globalBudget as number) > 0 ? globalBudget : DEFAULT_CONFIG.contextBudgetTokens);
		let line = ` - ${name} (${p.model}, ${p.thinking ? `thinking ${p.thinking}` : "no thinking"}, · ${kNotation(budget)} budget)`;
		if (p.description) line += `: ${p.description}`;
		lines.push(line);
	}
	lines.push(`Choose the profile per task by nature of the work; default: ${defaultProfile ?? names[0] ?? "none"}.`);
	lines.push("Workers get a wrap-up nudge at 75% of the budget and a graceful stop above it; raise it per task with dispatch_task's contextBudgetTokens when a job is large.");
	return lines.join("\n");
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

	// sanity: loop thresholds must be ordered
	if (cfg.loopThresholdAbort <= cfg.loopThresholdWarn) cfg.loopThresholdAbort = cfg.loopThresholdWarn + 2;
	return cfg;
}
