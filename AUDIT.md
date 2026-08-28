# Consolidated Audit — PiDelegation

**What was audited.** The `pi -e` extension under `.pi/extensions/delegation/` (9 TS modules, ~3,300 LOC, no build step), its 4 no-LLM test suites + 2 LLM crash drills, and the four docs (DESIGN.md, README.md, AGENTS.md, RESEARCH.md).

**Date.** 2026-08-28.

**Method.** Six read-only review tasks, one per domain: `audit/architecture.md` (t1, A1–A13), `audit/code-quality-core.md` (t2, C1–C18), `audit/code-quality-ui.md` (t3, U1–U16), `audit/testing-and-resilience.md` (t4, T1–T14), `audit/docs-security-practices.md` (t7, D1–D19 + 70-row doc-vs-code accuracy table). In this consolidation (t8) every major finding was independently re-verified against the working tree (file:line opened, not trusted from the reports), at least one minor/nit citation per report was spot-checked, cross-report clusters were cross-checked for reference and severity consistency, and all four no-LLM suites + the no-write load check were re-run (green). Discrepancies found during verification are in §5.

**Overall verdict.** For an unpackaged, single-user, in-house extension this codebase is clearly **above bar**: zero critical findings; the classic worker-lifecycle traps (torn plan.json, PID reuse, EPIPE, double-free on abort/settle) are explicitly handled and test-proven without an LLM; the docs are unusually honest. The 11 majors concentrate in three places: plan-state integrity (a reachable lost-update race + unvalidated stored paths + an unguarded timer that can kill the whole conductor process), the fact that **the exact paths flagged as majors have no tests** (the no-LLM suites are excellent where they reach and silent exactly where it hurts), and two doc/contract drifts (pi pin, "live" profile table) that make the repo's own re-verification gates less reliable than they look. None of this blocks continued use; all of it is fixable in S–M effort without architectural change.

---

## 1. Scorecard

| Domain | Verdict | Crit | Major | Minor | Nit | Report |
|---|---|---|---|---|---|---|
| Architecture | above bar; structural debt in `index.ts`, LLM contract less "live" than spec'd | 0 | 2 | 7 | 4 | [audit/architecture.md](audit/architecture.md) |
| Core code | above bar; defensive; lost-update race + unguarded timer | 0 | 2 | 9 | 7 | [audit/code-quality-core.md](audit/code-quality-core.md) |
| UI + prompts | above bar; one Unicode bug class, prompt/behavior drift | 0 | 0 | 8 | 8 | [audit/code-quality-ui.md](audit/code-quality-ui.md) |
| Testing & resilience | above bar where it reaches; systematic holes at the integrity/kill paths | 0 | 5 | 6 | 3 | [audit/testing-and-resilience.md](audit/testing-and-resilience.md) |
| Docs & security | above bar; 55/70 claims verified, 9 stale, 6 wrong; security posture solid for single-user | 0 | 2 | 10 | 7 | [audit/docs-security-practices.md](audit/docs-security-practices.md) |
| **Total** | | **0** | **11** | **40** | **29** | |

Severity conflicts between reports were adjudicated in §3 (clusters) and §5.

---

## 2. Top 10 to fix first

Ranked by (severity, blast radius, effort). "Risk of not fixing" is what breaks if you skip it.

| # | Id (cluster) | Problem (one line) | Fix (one line) | Effort | Risk of not fixing |
|---|---|---|---|---|---|
| 1 | C1 / A9 (CL1) | Executor re-saves a stale in-memory plan (10s heartbeat + final save), clobbering concurrent `set_outlook`/`complete_plan` writes — reachable: pi runs sibling tool calls concurrently | Re-read plan from disk and merge the task patch by id before every executor-side `savePlan`; document single-writer invariant | S–M | Silent loss of outlook/plan-completion writes; resurrected "active" plan; no test would catch a regression |
| 2 | C2 (CL2) | Heartbeat `setInterval` callback is the only unguarded async callback — a disk I/O error (ENOSPC) mid-task throws and crashes the conductor process | Wrap the tick in try/catch (log once); task then degrades to documented grace-window semantics | S | Whole session dies on a full/read-only disk — exactly the scenario recovery is built to survive |
| 3 | D2 / C10 (CL3) | `task.sessionPath`/`reportPath` from disk are trusted as filesystem paths; a corrupt plan.json can make resume truncate an arbitrary same-user file via `sanitizeSessionFile` | Re-derive paths from `(planId, taskId)` (or assert prefix under the plan dir) at use time; add corrupt-plan.json tests | M | Self-inflicted data-loss class in the recovery path; untested today |
| 4 | T5 (CL5) | m6's kill window is unbounded within a 45s paced sleep → its strongest assertion (A4) is structurally flaky (up to ~⅔ of runs by timing model) | Gate the kill on the sleep *child's* `/proc` starttime (first ~5s of the paced step) | S–M | The only end-to-end proof of R1's orphan-kill path fails at random — erodes trust in the whole resilience story |
| 5 | T4 (CL6) | SIGKILL escalation in the kill ladder and real Esc-abort ordering are never exercised (tests kill plain `sleep` / use an instant fake) | No-LLM test with a `trap "" TERM` orphan; assert death within ~6s of the scan | S | The last-resort kill step silently breaks → unkillable orphans; today nothing would notice |
| 6 | A2 (CL7) | `dispatch_task` description's profile table is frozen at registration and global-config-only; repo-level profiles (a documented feature) are invisible to the LLM | Echo the effective per-repo table in `start_plan`/`dispatch_task` results (pattern exists for outlook); downgrade the description to "global profiles"; fix DESIGN §8.1 wording | S–M | Documented per-repo profiles unusable without an "Unknown profile" round-trip; contract contradicts spec |
| 7 | D1 (CL4) | Docs pin pi 0.84.2; the environment runs 0.84.3 — every green run happened on 0.84.3, the pin gate is void | Re-verify on 0.84.3 (suites already pass) and bump all three prose pins; add a pin-check test with one machine-readable pin | S | Future pi upgrades turn into a battery of confusing stream-parse FAILs instead of one "pin mismatch" |
| 8 | T1 (CL1) | No two-writer test for plan.json exists — any fix or regression of #1 passes all four suites green | Write the two-writer test **after** the CL1 strategy decision (it encodes whichever semantics win) | S | #1 has no regression guard |
| 9 | C9 (CL9) | Overlay `f`-key fires `void sendPlanFeedback(…)` with no catch — an unhandled rejection (e.g. `sendUserMessage` throwing while streaming, race on `isIdle()`) is fatal to the host process | `.catch()` with a warn/notify fallback | S | One unlucky timing window kills the whole session from the overlay |
| 10 | C7 (CL9) | Spawn-time I/O failure makes `runWorker` reject outside `executeTask`'s try/finally — task stays phantom "running" with no status, report, or reason | Wrap `await runWorker` in try/catch and record `failed` + partial report, preserving the "never throws" contract | S | Task record stuck "running" until the next session-start scan; LLM sees a tool error that matches no recorded state |

**Close misses** (ranked 11–16, all cheap): C3 (named profile's budget silently dropped when a dispatch "deviates" → wrong ceiling), U1 (CJK over-width tokens clipped, violating "wraps, never clips"), D7 (plan dirs world-readable, 775/664 under umask 0002 — transcripts included), D3 (kill-ladder constants quoted wrong in DESIGN §4 / AGENTS G3 / §5.4 R1), C6 (orphan kill is pid-only; worker grandchild `sleep`s survive), A5 (synchronous orphan kill freezes `session_start` ~5s/orphan). T2 (corrupt-plan.json tests) is folded into #3.

---

## 3. Finding clusters

Canonical description + member ids (t1 A# / t2 C# / t3 U# / t4 T# / t7 D#) + unified severity (max of members; justification if raised) + fix direction. Full finding text stays in the per-domain reports.

**CL1 — plan.json read-modify-write race & write strategy — major** (A9, C1, T1; test-ordering note from T2/T3)
Executor holds one in-memory plan instance for the whole task; heartbeat (10s) and final `updateTask` re-serialize it, clobbering concurrent writers from fresh reads (`set_outlook` has no busy guard; pi executes sibling tool calls concurrently — pinned pi `docs/extensions.md:766`). A9 framed it as cross-process/minor; **raised to major on t2's evidence that the in-session race is reachable**, not theoretical. Cross-process safety additionally rests on an undocumented single-writer invariant; a liveness tick rewrites the entire plan every 10s per running task (write amplification).
*Fix:* executor-side re-read-merge before each save (minimal correct default — fixes the in-session race without new state layout) + documented single-writer invariant in DESIGN §6.1. Sidecar heartbeat file (additive-only per §5.4) is the follow-up if write amplification matters; see Needs Decision. T1 test after the decision.

**CL2 — unguarded heartbeat timer — major** (C2, T3)
The tick calls `updateTask → savePlan → atomicWrite` (sync `mkdirSync`/`writeFileSync`/`renameSync`, which throw on ENOSPC/EACCES/EIO) with no try/catch — the only unwrapped async callback in the codebase. No test simulates a failed save.
*Fix:* try/catch the tick (log at most once); add a no-LLM disk-error test with an injected short interval.

**CL3 — plan-state trust model & permissions — major** (D2, C10, T2, D19)
`plan.json` is trusted state: `task.sessionPath` (recorded, not re-derived) reaches `--session` **and** `sanitizeSessionFile`, which atomically rewrites whatever file it is given — a corrupt/tampered plan.json can truncate an arbitrary same-user file on resume; `plan.repo` flows into worker `cwd` and every git call. No code validates stored paths live under the plan dir; no doc states the trust invariant. Plan dirs are world-readable (775/664, umask 0002) including full worker transcripts, while the codebase already demonstrates 0o600 for the temp protocol file. `loadPlan` validates only `id`+`tasks` (a hand-torn file throws in result formatting instead of degrading).
*Fix:* re-derive `sessionPath`/`reportPath` from `(planId, taskId)` (or assert prefix) at use time; `0o700`/`0o600` on plan dirs/files (or explicit chmod, umask-masking); normalize a minimum shape on load; add corrupt-plan.json tests (T2) incl. the bogus-`sessionPath` must-not-truncate case.

**CL4 — pi pin drift — major** (D1, T7)
README:40 / DESIGN:604 / RESEARCH:288 pin 0.84.2; the installed pi (against which all green runs happened) is 0.84.3. The pin is the repo's own re-verification gate for the stream-shape parsers; it is currently void. No test asserts the pin.
*Fix:* re-verify on 0.84.3 (all four suites + load check already pass on it), bump all three prose pins, add a pin-check test failing with the re-verify instruction; pin string in one machine-readable place (see Needs Decision).

**CL5 — m6 orphan-survival window unenforced — major** (T5)
The kill gate only requires the worker to be *somewhere* inside a 45s paced sleep; the orphan EPIPE-dies after ≈(45−elapsed)s while the recovery scan fires ≈25–35s after the kill — when the kill lands late in the sleep, the orphan is gone before the scan and A4 fails although the extension behaved correctly (the script's own WARN anticipates this).
*Fix:* gate the kill on the sleep child's `/proc` starttime (kill only within the first ~5s of the paced step) → ≥40s guaranteed survival > worst-case scan delay. Deterministic; behavior change to an acceptance drill, needs confirmation (Needs Decision).

**CL6 — kill-ladder escalation & abort ordering untested — major** (T4, T6)
`killProcessLadder` SIGKILLs only after 5s of liveness polling (worker.ts:751-772), but the R1 test kills a plain `sleep` that dies on SIGTERM; the user-abort test uses an instant-settling fake. Neither the escalation branch nor the real Esc-abort ordering (RPC abort → SIGTERM@10s → SIGKILL@15s, worker.ts:250-277) is asserted anywhere. The PID-reuse guard (live pid + *different* starttime → no kill, plan-store.ts:244-256) is likewise untested — the exact case it exists for.
*Fix:* SIGTERM-trap orphan test asserting death within ~6s; live-pid/mismatched-starttime no-kill test.

**CL7 — profile/budget LLM contract — major** (A2, A3, A8, C3, C5; t7 accuracy rows 30/31/33/34, D5)
The `dispatch_task` description's profile table is evaluated once, at registration, from **global** config only (index.ts:723) while dispatch resolves against `loadConfig(plan.repo)` (index.ts:754) — repo profiles are invisible to the LLM except via the protocol message; DESIGN §8.1's "live profile table" wording is wrong (t7 row 30). Related staleness in the same contract: hard-coded "131k" in the conductor protocol (conductor.ts:25) instead of the configured budget; the "default:" table line names a default that doesn't exist when `defaultProfile` is unset; a "deviated" dispatch books profile `"custom"` so a named profile's advertised budget is silently replaced by the global one; effective-budget precedence is computed in three places.
*Fix:* decide the channel (Needs Decision; recommend per-result echo + global-only description + doc correction); resolve budget from the *selected* profile name; print the default line only when set; one exported `resolveEffectiveBudget`; parameterize the 131k.

**CL8 — module structure: `index.ts` over-role & layering — major** (A1, A6, A7, A10, A12, A13, C14, C15)
`index.ts` (1,207 LOC) owns session state, the whole executor, five tool registrations, commands, and a ~115-line dev command whose resume branch re-implements `dispatch_task`'s resume path (already diverged). `worker.ts` is a kitchen sink (transport + parsing + guards + git + process liveness) which is why the lowest-trust module (plan-store, runs every session start) imports the runner — acknowledged as a deferred footgun (DESIGN §13.9). Session-JSONL schema knowledge is duplicated in three parsers; two `sessionManager` APIs are undocumented pi internals. Dead state: `postSha` written but never read; `PlanStatus "aborted"` declared but unreachable (D6).
*Fix:* pure refactors — extract `executor.ts`/`tools.ts`, share the resume preamble, split `worker.ts` into transport/worker/proc/git, consolidate session parsing, drop or wire the dead state. No behavior change; schedule separately.

**CL9 — worker/executor robustness gaps — minor** (C4, C7, C8, C9, C11, C12, C13, C16, C17, C18)
Typos'd `defaultProfile` hard-fails every default dispatch with no load-time check; spawn I/O failure breaks the "never throws" contract (see #10); unbounded stderr accumulation; uncaught overlay-feedback rejection (see #9); sync git on `plan_status` can block the event loop ~30s; every stream line JSON-parsed twice; temp protocol dir leaks on `kill -9`; digest-section matcher is code-fence blind; empty `mission`/`thinking:""` flow through; thin `loadPlan` validation (with CL3).
*Fix:* each is S; do the two session-killers (C7, C9) now with #9/#10, batch the rest.

**CL10 — resume/over-budget prompt-contract drift — minor** (U5, U6, U8, U15, U16, A11)
`resumeTaskId`'s description omits done-over-budget resumability that the guard implements; the result text offers a resume hint for tasks the guard will reject; `capToBytes` truncates with no in-text marker and the digest path discards the truncation count; resume preamble grammar breaks for "done" ("continues done task t2"); `nextStepNudge` hard-codes "0 running" (wrong under concurrent siblings); LLM-facing errors cite DESIGN.md sections the LLM can't see.
*Fix:* align description + hint with `IS_RESUMABLE_TASK`; marker in `capToBytes`; grammar fix; count running tasks; drop doc citations from LLM strings.

**CL11 — worker prompt duplication (protocol vs mission) — minor, decision item** (U7)
Full report format + most requirements appear in both `--append-system-prompt` and the mission; the two copies have already drifted in wording.
*Fix (recommended default):* keep the format in both (recency helps local models — DESIGN §13.6) and dedupe the requirement bullets to one wording; full single-source split is the strategic alternative (Needs Decision).

**CL12 — UI rendering & input gaps — minor** (U1, U2, U3, U4, U9–U14, T8, T14)
Code-unit hard-split clips CJK over-width tokens (violates "wraps, never clips"); pager `end` means one line in four pagers but a full last page in the live view, and AGENTS.md-promised Ctrl+A/Ctrl+E don't exist (raw `\x01` → no-op) while the implemented `home`/`end` are missing from the footer hint; feedback input drops non-ASCII and the overlay swallows Ctrl+C; live view re-reads/re-parses the whole session.jsonl synchronously on every 500ms size change (MB-scale → TUI jank); plus a pile of nits (continuation-line logic, goal-pager footer, code-unit slicing, theme assumptions, mutation in render). None of it is test-covered (T8, T14).
*Fix:* width-aware hard-split (a `fitTitle`-style loop already exists); decide pager semantics (Needs Decision; recommend implementing the documented keys + unified full-page `end`); grapheme input + explicit Ctrl+C handling; incremental tail read; add CJK + key-table tests.

**CL13 — test-infrastructure DX — minor** (T9, T10, T11, T12, T13)
`tools.test.mjs` hard-codes the `~/.local/lib` alias base while its own locator is robust (other suites walk up from `which pi`); drills have no preflight (server-down takes ~4 min to diagnose, only `set -u`); `sanitizeSessionFile` tested for trailing truncation only (mid-file path untested — adjacent to CL3); drills aren't guarded against back-to-back runs; no suite watchdog/section labels (an uncaught throw silently skips the rest).
*Fix:* shared locator module; 30s preflight; mid-corruption fixture; flock/pgrep guard; per-section try/catch + process timeout.

**CL14 — doc drift & packaging blockers — minor** (D3, D4, D6, D9, D10, D13–D18, K2-stale-§13.9)
Three kill ladders coexist (abort 10s/15s, settle-reap 5s/10s, orphan ≤5s) and DESIGN §4 / AGENTS G3 / §5.4 R1 quote the wrong one for Esc; §13.9's "mission via argv, ARG_MAX-bounded" footgun is **stale** (mission rides stdin, only a short `--name` is in argv); the widget example shows a second line that doesn't exist; §5.3 misdescribes the resume preamble (it carries the *new* mission, not the original); AGENTS manual step 4 promises non-existent keys (adjudicated WRONG by t7 row 65); quoted nudge/footer/status strings have drifted; "aborted" plan status promised but unreachable. Packaging: no LICENSE, no package.json, pin in prose, no CI — all gated on the repo's "no package.json without a packaging decision" rule.
*Fix:* one small "kill ladders" table in DESIGN §7.2 + correct §4/G3/R1; rewrite §13.9 ARG_MAX line; sync the quoted strings (mechanical); packaging decision first (Needs Decision), everything else mechanical after.

**CL15 — prompt-injection posture — minor, decision item** (D8)
Worker reports/digests are LLM-generated text derived from repo content and re-enter the conductor via digests, attached reports (≤32KB), open-issues, and the final report; repo `git status`/diffstat is embedded in missions. No doc (incl. DESIGN §15 risks) acknowledges the channel; nothing frames attached content as untrusted. Low risk at the stated local single-user scope.
*Fix (recommended default):* accept-and-document in DESIGN §15 + one line of untrusted-content framing in the mission preamble; the stronger quarantine is the strategic alternative (Needs Decision).

---

## 4. Known issues that are documented and acceptable

The reports tagged these as intentional/documented (DESIGN §13 + AGENTS gotchas) — retained, not defects:

- **§13.2** provider `totalTokens` underreport — budget math operates on the server's scale; `peakContextTokens` is trend data by design (worker.ts:562-576). No action.
- **§13.3** orphaned workers die of EPIPE on next stdout write — the bounded-life assumption behind R1. (The *grandchild* gap it leaves is new: C6, not covered by this entry.)
- **§13.4 / G17** recovery-scan 30s grace — a crash inside the window is picked up at the next session start; tested (tools `scan-*`, m4 negative live-window case m4:104-120).
- **§13.5** KV re-prefill on conductor session switches — operational, not testable no-LLM; motivates the §14 lean-context idea.
- **§13.6** local models drop/mangle outlook fields — mitigated by the result echo, which is tested (tools `t8-*`); failure mode is expected of small models, not a product defect.
- **§13.7** `plan_status` says "No active plan" after `complete_plan` — intended; durable record is `final-report.md` + `plan.json`.
- **§13.8** true thinking-`off` needs dedicated model entries — by design; no code change needed when adopted.
- **§13.9 (partial)** `createPlan` TOCTOU — accepted, deferred; plan-store→worker import layering — pragmatic, deferred (CL8); notification console-log fallback in TUI mode — documented.
- **G7 / G14 / G15** `sendUserMessage` deliverAs discipline, git `stdio` silencing, workers running `--no-extensions` — all verified intentional and correct in code.
- **Not acceptable as documented:** §13.1 (pi pin — drifted, see D1/CL4) and the §13.9 ARG_MAX entry (stale — code moved to stdin; doc must be corrected, see CL14).

---

## 5. Disputed / corrected items

Items where consolidation verification could not confirm a report's citation exactly, or where cross-report ratings conflicted. No finding was refuted or removed; t7's accuracy-table adjudications of t1/t2/t3 were independently re-confirmed.

1. **t7 line citations (descriptions correct, anchors shifted).** In `docs-security-practices.md`, the kill-ladder code facts are cited at `worker.ts:614-634` (D3; accuracy rows 3, 14), `worker.ts:595-611` (row 52, `readProcStartTime`), `worker.ts:283-300` (D3; rows 12, 14, 21, abort ladder), and `worker.ts:186-199` (D3, settle-reap); D13 cites the m4 survivor check at `m4:155-157`. Working tree: `killProcessLadder` is at **worker.ts:751-772** (SIGKILL at :765-769 — matching t2/t4), `readProcStartTime` at **:727-739**, `RpcTransport.abort` at **:250-277** (t2's :258-274 is close; method spans 250-277), settle-reap at **:163-176** (t1's :164-175 matches), m4 survivor check at **m4:129**. Every *description* was re-verified true at the actual locations; only the line numbers need correcting in the t7 report.
2. **C1 nuance (not a dispute).** t2's "resurrect a `complete`d plan back to `active`" is reachable only through a narrow preflight race: `complete_plan` *does* check the busy flag (index.ts:1018), so it normally cannot run mid-dispatch; the robust instance is `set_outlook` (no busy guard) losing its write to the heartbeat/final save. The major rating stands on the outlook-loss path alone.
3. **Severity conflict A9 (minor, t1) vs C1 (major, t2).** Sided with t2: pi's documented concurrent sibling-tool execution (pinned `docs/extensions.md:766`) makes the lost update reachable in-session, which is outside A9's cross-process framing. A9's cross-process and write-amplification points remain valid members of CL1.
4. **Minor line-drift (within tolerance, not disputed):** t1 A10 cites :1162 (dev `createPlan` is at :1163-1164); t2 C7/A8 cite :846/:305-308 (actual :847; :304-308); t3 U16 cites :442 (function spans :440-443); t2 A13-overlap cites worker.ts:80-82 (constant at :78-83). All descriptions confirmed.

---

## 6. Needs Decision (aggregated)

De-duplicated from all five reports' Needs Decision sections, grouped by theme. These are the items a human acts on next; recommended default stated for each.

**P1. plan-state write strategy (CL1; from A9, C1, T1)**
Options: (a) document the single-writer/same-user invariant only; (b) executor-side re-read-merge before each save; (c) lockfile around `savePlan`; (d) sidecar heartbeat file (stops the 10s whole-plan rewrite; must stay additive-only per §5.4).
*Recommended default:* **(b) now + (a) documented** — minimal correct, fixes the reachable in-session race, no new state layout. **(d)** only if the §12 pilot shows write amplification matters. The two-writer test (T1) is written *after* this decision so it encodes the chosen invariant, not today's racy behavior.

**P2. pi pin (CL4; from D1, T7)**
Options: bump the pin to 0.84.3 (after re-verification) vs pin the environment back to 0.84.2. Sub-decision: machine-readable pin location (constant in a test / `test/pi-pin` file / README front-matter line).
*Recommended default:* **bump to 0.84.3** — the re-verification is effectively done (all four suites + load check re-run green on 0.84.3 in this audit); pin string as a constant in the pin-check test (T7).

**P3. trust model & security posture (CL3/CL15; from D2, D7, D8, C10)**
Options: (i) document the invariant only; (ii) re-derive `sessionPath`/`reportPath` from `(planId, taskId)` (+ prefix assert); (iii) tighten perms to 0700/0600. Prompt-injection: accept-and-document vs add untrusted-content framing vs stronger quarantine.
*Recommended default:* **(ii) + (iii)** — both are small and eliminate a data-loss class and the world-readable transcripts; document the invariant in DESIGN §6.1 regardless. Injection: **accept-and-document + one preamble framing line** (near-zero cost); quarantine is the escalation path if the extension ever leaves single-user use.

**P4. packaging (CL14; from D12)**
Options: stay path-loaded single-user vs publish (LICENSE + package.json with version/machine-readable pin/exports + CI running the 4 suites + load check).
*Recommended default:* no code-level default — this is the repo's explicit gate ("no package.json without a packaging decision"). If publishing: everything after the decision is mechanical (see D12's list).

**P5. orphan-kill semantics (CL5/CL6 + C6, A5)**
Options: (a) keep pid-only kills and document grandchild residue; (b) spawn workers `detached: true` and kill the process group in the ladder (behavior change; m4/m6 need re-drilling). Plus: confirm the T5 kill-window gate (behavior change to an acceptance drill), and whether to async-ify the `session_start` orphan kill (currently freezes the TUI up to ~5s/orphan) or just document the freeze.
*Recommended default:* **do the T5 gate now** (makes the resilience story deterministic, no extension behavior change); **(a) for v1** with the residue documented; reconsider (b) in v1.1 alongside steering; document the A5 freeze in DESIGN §5.4 R1 (or async the kill — S effort).

**P6. profile-table channel (CL7; from A2)**
Options: static description table (global-only, lean prefix — contradicts DESIGN §8.1) vs echo the effective per-repo table in `start_plan`/`dispatch_task` results (always correct, ~hundreds of tokens per result).
*Recommended default:* **per-result echo** (the outlook-echo pattern already exists at index.ts:648-656), keep the description table as a global-only summary, and correct §8.1's "live" wording. Token cost is paid only on the two tools that can dispatch.

**P7. pager key/scroll semantics (CL12; from U2, D9)**
Options: implement `ctrl+a`/`ctrl+e` → home/end aliases and unify `end` to a full last page across all pagers (matches the AGENTS.md manual procedure and less convention) vs keep the one-line `end` and update AGENTS.md + footer hints.
*Recommended default:* **implement the documented behavior** — AGENTS.md already promises it, the alias is one `matchesKey` line (pi's keys.js supports `ctrl+a`↔`\x01`), and `home`/`end` belong in the footer hint either way.

**P8. protocol/mission prompt dedup depth (CL11; from U7)**
Options: keep the report format in both copies (local-model recency, DESIGN §13.6) and dedupe only the requirement bullets vs a full single-source split (protocol points at the mission).
*Recommended default:* **keep format in both, dedupe the requirement bullets to one wording** — drift is the actual hazard, recency is load-bearing for the reference local models.

**P9. no-LLM suite policy (from T7, G8, T13)**
Options: where the pin lives (see P2); whether a no-LLM suite may spawn a real `pi --mode rpc` child with a bogus model (the only way to get any `RpcTransport` spawn coverage short of LLM drills); whether to add suite watchdogs/section labels.
*Recommended default:* **yes to the spawn smoke** (no model is involved; it exercises spawn/stdin/exit-code propagation), **yes to watchdogs** (cheap, prevents silent partial suites).

---

## 7. What's done well

Distilled from the five reports' strengths lists; every anchor verified in this consolidation.

- **Genuinely injectable transport seam** — `WorkerTransport` + options injection (worker.ts:57-66, :434) let the entire guard state machine (watchdog, turn cap, loop detector, abort priority) be unit-tested with no process and no LLM (test/guards.test.mjs:117-531).
- **Atomic plan.json writes** — same-directory temp + rename with per-call random suffix (plan-store.ts:89-96): a crash mid-write can never leave a torn file.
- **PID-reuse-defeating liveness** — `/proc/<pid>/stat` field-22 parsed with the last-`)` split and digit validation (worker.ts:727-739), plus the starttime-match precondition on every orphan kill (plan-store.ts:244-256).
- **Exactly-once termination** — `finish`/`settle` interleave-proofing with latches, cleanup on both paths, and unref'd reap-backstop timers that re-check `exitCode` (worker.ts:141-178); abort ladder graceful-first with every kill in try/catch (worker.ts:250-277).
- **Test rigor as the bar for the repo** — exact-match assertions (transcript.test.mjs:109), real git repos (guards.test.mjs:246-310), complete fake-HOME isolation before import (tools.test.mjs:53), the KV-cache invariant encoded as `setActiveTools calls: 0` across a full lifecycle (tools.test.mjs:1407 ff.), the m4 negative live-window case proving a fresh session never false-stamps a live task (m4:104-120), and exact-content drill assertions (m4:207 "1..400, no duplicates, no redo").
- **Width-aware UI math consistent with pi-tui's own width model** — drop-order overflow budget that provably keeps task lines ≤ width (ui.ts:764-791), stick-to-tail semantics test-proven at the edge (ui.ts:598-617 + overlay.test.mjs live-*), per-frame re-render with a size-cached transcript (ui.ts:1001-1014).
- **Defensive stream/JSONL parsing throughout** — every line in try/catch, unknown event types ignored by design (worker.ts:183-199, :288+), session reads equally tolerant (plan-store.ts:457-482) — exactly what §13.1's pin-drift tolerance requires.
- **Honest LLM-facing contract** — actionable errors that enumerate recovery (unknown profile lists the available ones, index.ts:194-199), a next-step nudge in every tool result, outlook echo for self-correction (index.ts:648-656), and a resume preamble that claims session restoration only when the file actually exists (prompts.ts:86-91).
- **Quietly solid security defaults in code** — no shell anywhere (arg-array git with 10s timeout + silenced stdio, worker.ts:784-794), internally generated + slug-sanitized ids, whitelist-checked resume/attach ids, 0o600 temp protocol file (worker.ts:127-131), and drills that kill by exact identity (PGID / recorded pid + comm + cwd), never by pattern (m6:96-135).
- **Doc honesty as a feature** — DESIGN §13 Known Issues labels what is "accepted, not fixed" with the one exception (ARG_MAX) now corrected in this audit's findings; the 70-row accuracy table (t7) shows 55/70 claims verified verbatim, including character-identical report format and nudge quotes.
