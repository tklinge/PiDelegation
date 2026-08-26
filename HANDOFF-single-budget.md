# HANDOFF — single-budget context system (redo)

**Date:** 2026-08-26 · **Repo state:** pure `HEAD` (`0663e37`), working tree clean, all 4 test suites pass.
**Why this exists:** the previous plan (`20260825-223415-replace-pidelegation-s`) implemented this work but
was destroyed by its own workers (see Post-mortem below). The state was fully restored to `HEAD`.
This document is the complete brief for a fresh plan that redoes the work.

## Goal

Replace the two-tier context watchdog (`contextWarnTokens` 96k soft nudge + `contextBudgetTokens` 128k
hard ceiling) with a **single per-task budget**:

- built-in default **131_072** (≈ half the 262k windows of the local models),
- **one-shot wrap-up nudge at 75%** of the *effective* budget, with the real usage and budget numbers
  in the nudge message,
- **hard graceful-abort above the effective budget** (Option C semantics unchanged: done+overBudget
  when a final report exists),
- **per-profile** `contextBudgetTokens` (optional on `Profile`),
- **per-dispatch** `contextBudgetTokens` param (already exists in `dispatch_task`),
- precedence: **dispatch param > profile > global default**,
- `contextWarnTokens` marked **DEPRECATED** (removed from the config surface; old config files
  containing it are ignored harmlessly — keep a test proving that).

Make it **visible to the conductor** (it must be able to see the budgets and know exactly how to
override), and **visible to the user** in the `/plan` UI as fill (bar + percent).

## Starting state (what exists at HEAD)

- Two-tier watchdog in `worker.ts` (~line 560): `cfg.contextWarnTokens` one-shot nudge,
  `cfg.contextBudgetTokens` graceful abort; `nudgeMessage(warnTokens)` takes one number.
- `renderProfileTable(profiles, defaultProfile?)` in `config.ts` — no budget info.
- `dispatch_task` has a `contextBudgetTokens` param, but the runWorker invocation passes
  `warnTokens: cfg.contextWarnTokens` separately (the nudge does NOT respect the override — this is
  the flaw to fix).
- `RunningInfo` / live tool-row details in `ui.ts` have no budget denominator; live row shows
  `ctx NNk` only. `peakContextTokens` is already tracked per task.
- Conductor protocol in `conductor.ts` says nothing about budgets.
- `DEFAULT_CONFIG` in `types.ts`: `contextWarnTokens: 96_000`, `contextBudgetTokens: 128_000`.
- Config layering: `~/.pi/agent/delegation.json` ← `<repo>/.pi/delegation.json`, unknown keys ignored.

## Deliverables (suggested 4-task breakdown)

### T1 — core: single budget + 75% nudge + per-profile budgets (profile: balanced)
- `types.ts`: `Profile.contextBudgetTokens?: number`; remove `contextWarnTokens` from
  `DelegationConfig` + `DEFAULT_CONFIG`; default budget `131_072`.
- `config.ts`: drop `contextWarnTokens` from KNOWN_KEYS; parse optional positive-numeric
  `contextBudgetTokens` in `parseProfiles`; delete `enforceThresholdSanity` (warn/budget ordering
  no longer exists) + all callers.
- `worker.ts`: compute `nudgeAt = floor(effectiveBudget * 0.75)`; one-shot nudge above it;
  `nudgeMessage(usage, budget)` carries both numbers + percent
  ("Your context is now {usage} tokens — {pct}% of your {budget}-token budget. Start converging:
  finish what is essential, stop starting new work, and produce your final report now…");
  keep/derive the exported `NUDGE_MESSAGE`; hard abort above budget unchanged.
- `index.ts`: effective-budget precedence (dispatch param > profile > global) at the override merge;
  remove the separate `warnTokens` passthrough; carry the effective `budgetTokens` on the
  running-task info (`RunningInfo` / live details) so the UI can render a denominator.
- Tests: `test/guards.test.mjs` — nudge fires exactly once above 75% and not below; message
  contains both numbers; abort above budget; legacy `contextWarnTokens` config key loads harmlessly
  (construct the key at runtime, e.g. `["context","Warn","Tokens"].join("")`, so a repo-wide grep
  stays clean). All 4 suites must pass.

### T2 — conductor visibility (profile: balanced; NOT coder — see Worker rules)
- `config.ts renderProfileTable`: add `globalBudget?` param; each line shows the effective budget
  (`p.contextBudgetTokens ?? globalBudget`), k-notation (e.g. `131k`); final line:
  "Workers get a wrap-up nudge at 75% of the budget and a graceful stop above it; raise it per task
  with dispatch_task's contextBudgetTokens when a job is large." Update all call sites in `index.ts`.
- `conductor.ts`: budget bullet near "Pick a profile per task" (default 131k, nudge at 75%,
  overridable per dispatch) + extend the failure item with retry doctrine: a task that fails with
  `context_budget_exceeded` (or finished over-budget) is re-run with a LARGER `contextBudgetTokens`
  (+50–100k) and a sharpened mission — never the same budget unchanged. Keep additions < ~100 tokens.
- `index.ts`: `dispatch_task.contextBudgetTokens` description → per-task HARD ceiling override,
  default 131k, nudge at 75%, precedence param > profile > global.
- Tests: table renders own-budget AND inherited-global; semantics line present; protocol contains
  the retry doctrine. All 4 suites pass.

### T3 — /plan fill bar + widget percent (profile: balanced)
- `ui.ts`: live row (overlay `l` view + live tool row) `ctx 98k/131k ▓▓▓▓▓▓░░ 75%` — 8-char bar
  (▓/░), rounded percent, k-notation denominator; widget status line and overlay task-list running
  row: `ctx 41k/131k (31%)`; bare `ctx NNk` fallback when budget unknown (no NaN/crash); warning
  color (existing theme convention) at/over the 75% tier.
- Confirm the dispatch path in `index.ts` actually populates `budgetTokens` in `RunningInfo`/live
  details (T1 adds it; verify end-to-end).
- Tests: mid-value, warning-tier (incl. color via recording theme), unknown-budget fallback.
  All 4 suites pass.

### T4 — docs (profile: quick is fine)
- `DESIGN.md`: rewrite the watchdog/config sections to the shipped single-budget system (numbers,
  75%, precedence, per-profile/per-dispatch override, `contextWarnTokens` DEPRECATED, retry
  doctrine); update any config-key table.
- `README.md` + `HANDOFF.md` (repo root): align any current-behavior claims. Leave RESEARCH.md's
  historical research text alone.
- Acceptance: no doc presents `contextWarnTokens` as an active key; docs match code exactly.

## Worker rules (MUST be in every mission — these lost a previous plan)

1. **Use the `edit`/`write` tools for ALL file modifications.** Never rewrite or patch files via
   bash heredocs, `sed -i`, `perl -i`, or python scripts. (The previous plan's worker did exactly
   this, and the result was partially unrecoverable.)
2. **Never run `git checkout`, `git restore`, or any git command that discards working-tree
   changes.** "git status must be clean of code changes" in an acceptance criterion means "I did
   not modify code", NOT "force the tree back to HEAD". The previous plan's docs worker ran
   `git checkout --` on all 10 changed files to satisfy a misread criterion and destroyed six
   tasks of work.
3. If an `edit` fails (oldText not found), re-read the file and retry with the actual current text —
   do not switch to shell-based patching.
4. After your changes: run ALL FOUR suites
   `node test/guards.test.mjs && node test/tools.test.mjs && node test/transcript.test.mjs && node test/overlay.test.mjs`
   — green is part of acceptance, not optional.
5. Commit nothing. End with a report containing a "Needs Decision" section.

## Post-mortem (previous plan, brief)

- t1 (core) succeeded on the first try (profile `balanced`).
- t2–t4 (conductor visibility, profile `coder`) failed: the worker used python/sed file surgery,
  introduced an unescaped-backtick-in-template-literal parse error, and burned ~150 turns without
  fixing it. A focused fix task (t5) resolved it; t6 (fill bar, `balanced`) succeeded.
- t7 (docs, `coder`) then ran `git checkout --` on all code/test files, reverting t1–t6.
- Edit-log replay recovered most but not the bash-scripted changes. State was restored to `HEAD`.
- The `coder` profile was removed from `~/.pi/agent/delegation.json` by the user on this evidence.

## Already done (NOT part of the new plan)

- `~/.pi/agent/delegation.json` (user's global config): profiles `balanced` (default, 27B medium),
  `deep` (27B xhigh, with `contextBudgetTokens: 196608` — exercises the new per-profile budget),
  `quick` (35B-A3B low). `coder` removed. `deep`'s 192k profile budget is the first real consumer
  of T1's feature — make sure it parses and wins over the global default (add a test).
- This HANDOFF file itself.

## Verification checklist (conductor, before complete_plan)

- [ ] `git status` clean or expected-dirty; diff reviewed file-by-file
- [ ] all 4 test suites pass
- [ ] `grep -rn "contextWarnTokens" .pi test` → only the runtime-assembled legacy-key test
- [ ] rendered profile table shows budgets (verify via a sandboxed `loadConfig()`/
      `renderProfileTable()` run, e.g. with a stubbed pi import)
- [ ] commit per-task: `plan <id> t<n>: <title>`
