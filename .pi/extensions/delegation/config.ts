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
import type { DelegationConfig } from "./types.ts";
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

	// sanity: warn/abort thresholds must be ordered
	if (cfg.loopThresholdAbort <= cfg.loopThresholdWarn) cfg.loopThresholdAbort = cfg.loopThresholdWarn + 2;
	return cfg;
}
