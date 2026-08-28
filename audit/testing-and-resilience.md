# Task t4 — Testing & Resilience audit

**Scope.** The test assets only: `test/guards.test.mjs` (614), `test/tools.test.mjs` (1792), `test/transcript.test.mjs` (135), `test/overlay.test.mjs` (280), `test/scripts/m4-crash-drill.sh` (219), `test/scripts/m6-crash-drill.sh` (451). Judged against: (a) a coverage map of every module and every DESIGN §13 known issue / t1–t3 audit finding; (b) top-of-the-line test quality (determinism, isolation, over-mocking, assertion strength, diagnostics); (c) speed/DX and hang risk; (d) crash-drill script quality (safety, preflight, flakiness per G9/G18, assertion honesty, back-to-back runnability); (e) prioritized gaps.

**Methodology.** Read all six files in full; read DESIGN.md §5.4 (R1–R5), §13 (Known Issues), §15, §16 (test layout note) and AGENTS.md gotchas G3/G9/G17/G18 as the intentional-behavior bar. Ran each no-LLM suite ≥2× in different orders (all green, identical PASS counts, 0.14–6.3 s). Read the five load-bearing code seams *only to judge what the tests exercise*: `plan-store.ts` `loadPlan`/`savePlan`/`recoverStalePlans` (89–145, 203–266), `worker.ts` `RpcTransport.abort` (258–274) and `killProcessLadder` (751–772), `index.ts` heartbeat (325–326). Drills reviewed statically only (no LLM server, no mutation). Note: the mission brief cites "DESIGN.md §10/§11 (test strategy)"; in this revision §10/§11 are Git policy/Configuration — the test strategy actually lives in AGENTS.md + §5.4-R5 + §16.

**Verdict.** The no-LLM suites are above bar where they reach: exact-match assertions, real git repos, complete fake-HOME isolation, deterministic, fast, order-independent (all verified by repeated runs). The systematic hole is that the exact data-integrity and process-kill paths t2 flagged as majors — concurrent plan.json saves, the unguarded heartbeat timer, corrupt plan.json, kill-ladder SIGKILL escalation — have **no** tests, and the one end-to-end orphan-kill drill (m6) has an unenforced kill window that makes its strongest assertion (A4) structurally flaky. 14 findings: 5 major, 6 minor, 3 nit.

## Coverage map

Legend: COVERED / PARTIALLY / NOT COVERED (gap). Test names verified against the suites.

### Per module

| Area | Test(s) | Status |
|---|---|---|
| worker.ts — loop detector | guards `loop-detector` (:119), `loop-reset` | COVERED |
| worker.ts — turn cap (with/without usage) | guards `turn-cap`, `turn-cap-no-usage` (:238) | COVERED |
| worker.ts — two-tier context watchdog (75% nudge + graceful ceiling) | guards `context-watchdog-*` 12a–12g (:429, :446, :482, :506, :535) | COVERED |
| worker.ts — RPC stream parsing | guards `parse-message-end-*`, `map-event-line-*` | COVERED |
| worker.ts — user/Esc abort | guards `user-abort` (:173) | PARTIALLY — FakeTransport settles instantly; real RPC-abort→SIGTERM(+10s)→SIGKILL(+15s) ladder (worker.ts:258–274) never exercised (T4) |
| worker.ts — real RpcTransport spawn/stdin-stdout | — (drills only) | NOT COVERED (structural; see gap G8) |
| worker.ts — orphan-kill ladder | tools `r1-orphan-killed` (:1284) | PARTIALLY — kills a plain `sleep` (dies on SIGTERM); SIGKILL escalation branch (worker.ts:765) untested (T4) |
| worker.ts — git state recording/delta | guards `gitstate-*` (:298), `gitdelta-*`, `gitstatusblock-*` | COVERED |
| worker.ts — thinking stream (throttle, `◆ ` prefix, segments) | guards `thinking-stream-*` (:385) | COVERED |
| worker.ts — diffstat/report caps | guards `capdiffstat-*` (:251); tools `mission-prompt-cap-*` | COVERED |
| index.ts — plan lifecycle, ownership, no-plan guards, KV-stable tools | tools `start-plan*` (:210), `m8-*` (:1407, :1433), `plan-tools-still-active*` | COVERED |
| index.ts — dispatch validation (unknown attach/resume, byte overflow) | tools `dispatch-*` (:272) | COVERED |
| index.ts — resume continuity (session reuse, restore-vs-rerun prompt) | tools `resume-session-path-reused` (:594), `resume-prompt-*` | COVERED |
| index.ts — graceful-finish reclassification (done+overBudget / failed) | tools `graceful-finish-*` (:687) | COVERED |
| index.ts — resolveWorkerModel (11-case matrix) | tools `resolve-*` (:985 ff.) | COVERED |
| index.ts — /planfb + deliverAs (all 3 modes, empty input) | tools `planfb-*` (:1050) | COVERED |
| index.ts — protocol (re)injection, no duplication | tools `protocol-injected-when-missing`, `protocol-not-duplicated` (:288) | COVERED |
| index.ts — heartbeat timer failure | — | NOT COVERED (T3) |
| plan-store.ts — concurrent saves (C1 / A9 lost update) | — | NOT COVERED (T1) |
| plan-store.ts — corrupt/truncated plan.json recovery | — | NOT COVERED (T2) |
| plan-store.ts — 30s recovery-scan grace | tools `recovery-grace-exported` (:867), `scan-*` (:898, :901); m4 negative live-window case (m4:104–120) | COVERED |
| plan-store.ts — R1 orphan kill (pid + starttime) | tools `r1-*` (:1284 ff.) | PARTIALLY — live-pid-with-mismatched-starttime branch (plan-store.ts:244–255) untested (T6) |
| plan-store.ts — R2 session-file sanitization | tools `r2-*` (:1321 ff.) | PARTIALLY — trailing truncation only; mid-file corruption untested (T11) |
| plan-store.ts — R3 partial-report + R4 git backfill | tools `r3-partial-report-written` (:1365), `r4-postsha-populated` (:1367) | COVERED |
| plan-store.ts — report parsing / final report | tools `open-issues-*` (5 heading variants), `final-report-*` | COVERED |
| transcript.ts — display lines | transcript `exact-line-sequence` (:109), `malformed-and-unknown-ignored` (:118), `missing-file-empty-array` (:126) | COVERED (strongest assertions in the repo) |
| ui.ts — overlay pagers, wrapping, live view | overlay `mission-full-text-recoverable` (:177), `report-full-text-recoverable` (:203), `live-*` | COVERED for ASCII; wide/CJK untested (T8) |
| ui.ts — tool-row renderers, widget | tools `render-row-*`, `widget-*` | COVERED |
| prompts.ts / conductor.ts — protocol + mission text | tools `t2-protocol-*`, `mission-prompt-cap-*`, `preamble-git-state-dirty` | COVERED |
| config.ts — profile budgets, legacy key, profile table | guards `legacy-warn-key-ignored-harmless` (:606); tools `profile-budget-*`, `t2-table-*` | COVERED |

### DESIGN §13 known issues → tests

| Issue | Test | Status |
|---|---|---|
| §13.1 pi version pin | — | NOT COVERED (T7) |
| §13.2 `totalTokens` underreport | — | explicit gap (by design: trend data, documented) |
| §13.3 orphan EPIPE death | m6 paced kill window + self-exit WARN (m6:14–22, :294) | COVERED (drill) |
| §13.4 recovery-scan grace window | tools `scan-live-heartbeat-stays-running`; m4:104–120 | COVERED |
| §13.5 KV re-prefill | — | explicit gap (operational, not testable no-LLM) |
| §13.6 local-model outlook mangle | mitigation (result echo) tested: tools `t8-*` (:1700); failure mode itself LLM-only | PARTIALLY |
| §13.7 `plan_status` after complete | tools `plan-status-stale-listing` (:834), `m8-no-plan-guard-*` (:1433) | COVERED |
| §13.8 true thinking-off profiles | rejection paths in `resolve-*`; off-profile itself needs dedicated model entries | PARTIALLY (by design) |
| §13.9 deferred footguns (createPlan TOCTOU, layering, console fallback) | — | NOT COVERED (accepted deferral, documented) |

### t1–t3 finding checklist (explicitly requested)

| Danger | Test | Status |
|---|---|---|
| t2 C1 / t1 A9 — plan.json concurrent-save race | — (no two-writer test exists; no `Promise.all` in any suite) | NOT COVERED (T1) |
| t2 C2 — heartbeat timer crash on disk error | — | NOT COVERED (T3) |
| t2 — corrupt plan.json → resume truncates arbitrary file via `sanitizeSessionFile` | — | NOT COVERED (T2) |
| Torn JSONL | tools `r2-*` (trailing only); m6 A7 (last line is JSON) | PARTIALLY (T11) |
| PID-reuse guard (starttime mismatch → no kill) | `r1-nopid-*`, `r1-deadpid-*` cover absents only | PARTIALLY (T6) |
| 30s recovery-scan grace | tools `recovery-grace-exported` + `scan-*`; m4 negative case | COVERED |
| 75% nudge + over-budget graceful stop | guards 12a–12g + tools `graceful-finish-*` | COVERED |
| Esc-abort → SIGTERM→SIGKILL ordering | guards `user-abort` (fake transport) | PARTIALLY (T4) |
| t3 U1 — CJK wrapping clips | — (overlay fixtures are ASCII/Latin only) | NOT COVERED (T8) |
| t3 U2/U3 — pager key gaps, feedback-input non-ASCII | — | NOT COVERED (T14) |

## Findings

**T1 — major — no two-writer test for plan.json (t2 C1 / t1 A9 lost-update race).**
Location: `test/tools.test.mjs` (gap); surface `plan-store.ts:112` (`savePlan`), `index.ts:325–326` (heartbeat `setInterval` → `updateTask` → `savePlan`).
No test in any suite performs concurrent writes to one plan; grep for `Promise.all`/`concurrent` across `test/*.mjs` is empty. The executor re-saves a stale in-memory plan from the 10 s heartbeat and final update while pi may run sibling tool calls (`set_outlook`/`complete_plan`) concurrently — t2 proved this reachable. Any fix (re-read-merge, lockfile, sidecar heartbeat) and any regression of it would pass all four suites green.
Recommendation: no-LLM tools.test.mjs test — stub `runWorker`, dispatch a task, and concurrently drive `set_outlook` (or a forced heartbeat save) against the same plan; assert the final plan.json contains both writers' changes. ⚠ Writing this *before* C1/A9 is resolved would encode today's racy behavior as a fixture — see Needs Decision.

**T2 — major — no corrupt/truncated plan.json recovery test.**
Location: gap in `test/tools.test.mjs`; `loadPlan` is defensive (returns `null` on malformed, `plan-store.ts:97–107`) but never exercised by a test.
m4/m6's `find_plan_dir` skips unparseable plan.json — that's drill-script tolerance, not the extension's. No test writes garbage/truncated/field-missing plan.json. Unrelated t2 catch: a corrupt plan.json carrying a bogus `task.sessionPath` can make `resumeTaskId` spawn truncate an *arbitrary* file via `sanitizeSessionFile`; also untested.
Recommendation: no-LLM tools test — (a) garbage + truncated plan.json → `loadPlan` null, `listPlans` skips, recovery scan no-throw; (b) fake plan whose `sessionPath` points at an unrelated existing file → dispatch resume must leave that file byte-identical.

**T3 — major — heartbeat timer disk-error path untested (t2 C2).**
Location: `index.ts:325–326`; `plan-store.ts:110–114` documents `savePlan` as "never throws for I/O on a *healthy* disk" — the unhealthy path (ENOSPC/read-only) is the untested one.
The heartbeat callback is the only unguarded async callback in the executor (t2); a save failure throws uncaught and kills the *conductor process* mid-task. No test simulates a failed save.
Recommendation: no-LLM tools test — stub `runWorker` with a ≥10 s run (or inject a short heartbeat period), `chmod 555` the plan dir (or `chattr +i`) just before the first beat; assert the run completes and the failure is surfaced, not fatal. Keep the suite fast by not waiting real 10 s (inject the timer interval or fake the clock seam).

**T4 — major — kill-ladder escalation (SIGKILL step) and real abort ordering untested.**
Location: `worker.ts:751–772` (`killProcessLadder`: SIGTERM → poll ≤5 s → SIGKILL at :765), `worker.ts:258–274` (`RpcTransport.abort`: graceful RPC abort → SIGTERM +10 s → SIGKILL +15 s); tests: tools `r1-orphan-killed` (:1284), guards `user-abort` (:173).
The r1 test kills a plain `sleep 300`, which dies on SIGTERM — the escalation branch (worker.ts:765) never executes. `user-abort` uses `FakeTransport` (guards :62) whose `abort()` settles instantly, so neither the ordering nor the timing of the real Esc-abort ladder (AGENTS.md G3, DESIGN §5.4 R1) is asserted anywhere; only the LLM drills touch it indirectly.
Recommendation: no-LLM test — record a `bash -c 'trap "" TERM; exec sleep 300'` pid on a stale plan; `recoverStalePlans` must return the kill callback *and* the process must be gone within ~6 s (proves the SIGKILL step fires). Optionally extract the ladder for an exact timing assertion.

**T5 — major — m6's orphan-survival window is not enforced → structurally flaky A4.**
Location: `m6-crash-drill.sh:36` (`PACE=45`), kill window :208–227, grace wait :275–305, A4 assertion :399.
The kill-window gate only requires the worker to be *somewhere* inside a paced sleep; it does not bound how far into the 45 s sleep the kill lands. The orphan lives until its next stdout write ≈ (45 − elapsed-in-sleep) s (EPIPE note, m6:14–22), while the recovery scan fires ≈ (35 − heartbeat-age) ∈ [25, 35] s after the kill. When elapsed > 10 + heartbeat-age, the orphan EPIPE-dies *before* the scan, and A4 ("killed 1 orphan worker process(es)") fails even though the extension behaved correctly. The script anticipates this (WARN at :294) but cannot prevent it; under a uniform kill-time model up to ~⅔ of runs fail. This is the only end-to-end proof of R1's kill path — a flaky R5 erodes trust in the whole resilience story.
Recommendation: gate the kill on the sleep *child's* `/proc/<pid>/stat` starttime (the scan already knows how to read it) — kill only when the paced sleep has elapsed < ~5 s, guaranteeing ≥40 s of orphan survival > the 35 s worst-case scan delay. The drill becomes deterministic.

**T6 — minor — PID-reuse mismatch branch untested.**
Location: `plan-store.ts:244–255` (kill requires pid alive **and** starttime match); tools r1 covers no-pid (`r1-nopid-backcompat-interrupted`) and dead-pid (`r1-deadpid-interrupted`) but not *live pid + different starttime* — the exact case the guard exists for.
Recommendation: no-LLM test — spawn a `sleep`, record a fake `pidStartTime`, stale plan → scan marks interrupted, **no** kill callback, and (the point) the sleep is still alive afterwards; clean up.

**T7 — minor — pi version pin is not asserted anywhere.**
Location: README.md:40 (pin 0.84.2), DESIGN §13.1; no test.
The stream-parsing suites (guards 12g, transcript) validate against whichever pi happens to be installed; a version bump turns into a battery of confusing FAILs instead of one clear "pin mismatch".
Recommendation: no-LLM test that resolves pi's `package.json` (the jiti locator already finds the install) and compares the version to the pin, failing with the re-verify instruction. Needs a single source of truth for the pin string (currently README prose).

**T8 — minor — CJK / wide-character wrapping untested (t3 U1).**
Location: `test/overlay.test.mjs` (fixtures are ASCII words + a 300-char Latin run, :190–203); `ui.ts` `wrapText` is code-unit-based.
The "wraps, never clips" contract can break for CJK/emoji while every suite stays green.
Recommendation: add CJK + emoji mission/report fixtures using the existing `collectPages` full-text-recovery pattern; until U1 is fixed, assert current behavior explicitly so the clip is documented, not invisible.

**T9 — minor — tools.test.mjs alias base is hard-coded to `~/.local/lib`.**
Location: `tools.test.mjs:67` (`piBase`) vs its own locator at :27–43 (`which pi`).
On any machine where pi is installed elsewhere (nvm/bun//opt), the `typebox` / `@earendil-works/pi-tui` alias targets don't exist and the suite dies at import with a confusing jiti error. `overlay.test.mjs:24–50` already has the robust walk-up-from-`which pi` locator.
Recommendation: share the overlay locator across all four suites (extract `test/jiti-locator.mjs`).

**T10 — minor — drills have no preflight; server-down takes ~4 min to diagnose.**
Location: m4 `set -u` (:9) + running-poll deadline (:86–101); m6 `set -u` (:29) + deadline (:173–190).
With the local model server down, `pi -p` fails fast, but both scripts then poll for a plan/task for the full 240 s before the (good) `FATAL: task never reached running`. A missing `python3`/`git` degrades silently into the same slow path; only `set -u` is in force (no `-e`/`pipefail`).
Recommendation: 30 s preflight (tooling presence + one trivial `pi -p` round-trip or provider-port probe) failing fast with a clear message; add `set -o pipefail` where pipelines are used.

**T11 — minor — `sanitizeSessionFile` only tested for *trailing* truncation.**
Location: tools `r2-*` (:1321 ff.; fixture = 3 valid lines + truncated final line, :1308–1318).
A torn write mid-file (invalid JSON mid-stream) exercises a different drop-suffix path; the kept/dropped split is unasserted there. (m6 A7's "last line is JSON" is the only other torn-JSONL check.)
Recommendation: add a mid-corruption fixture; assert exact surviving lines and `droppedBytes`.

**T12 — nit — drills are not guarded against concurrent/back-to-back runs.**
Location: m4 phase 0 (:55–57, only `rm -f`s session file + `drill.txt`), m6 phase 0 (`rm -rf "$REPO"`).
No `flock`/pidfile, no `pgrep` for a live drill `pi`. A prior run interrupted mid-kill can leave an orphan whose cwd is the repo m6 then deletes out from under it — `worker_pid_is_live`'s cwd check silently stops matching.
Recommendation: `flock` on `$BASE/.lock` + `pgrep -f` preflight; document "do not run two drills against the same repo".

**T13 — nit — no suite watchdog / labeled section boundaries.**
Location: all four `.mjs` suites (hand-rolled `check()` + `process.exit`).
An uncaught exception mid-file prints a raw stack with no test name and silently skips the rest; a code deadlock hangs the suite forever (no per-suite timeout).
Recommendation: wrap top-level sections in try/catch that reports the section label; add a process-level timeout (e.g. 120 s) exiting non-zero with "suite hung after <section>".

**T14 — nit — overlay input edges untested (t3 U2/U3).**
Location: tools overlay-feedback tests (:1113–1140 type ASCII "hi" only); no pager `ctrl+a`/`ctrl+e` tests, no non-ASCII/Ctrl+C feedback tests.
The known behavior gaps (non-ASCII dropped, Ctrl+C swallowed, raw `\x01` no-op) are undocumented by tests — a "fix" or further regression would both be invisible.
Recommendation: small input→expected-behavior table for feedback input and pager keys, asserting *current* behavior where the decision (U2) hasn't been made.

## Priority gap list (highest value first)

| # | Test | Protects | Asserts | No-LLM? |
|---|---|---|---|---|
| G1 | two-writer plan.json (T1) | plan-store/index (C1/A9) | no lost update across heartbeat + tool save | yes (after C1/A9 decision) |
| G2 | corrupt plan.json (T2) | plan-store, resume path | `loadPlan` null; bogus `sessionPath` not truncated | yes |
| G3 | heartbeat disk error (T3) | index executor | save failure non-fatal | yes |
| G4 | SIGTERM-resistant orphan (T4) | worker ladder, R1 | SIGKILL escalation kills within ~6 s | yes |
| G5 | m6 kill-window gate (T5) | m6 drill determinism | orphan alive at scan time, every run | n/a (drill change) |
| G6 | pid-reuse mismatch (T6) | R1 guard | no kill on live pid w/ different starttime | yes |
| G7 | pi version pin (T7) | all stream tests | installed version == pin, actionable failure | yes |
| G8 | RpcTransport spawn smoke | worker transport | real `pi --mode rpc` child: spawn, stdin mission, exit-code/stderr propagation (use a bogus model so no LLM needed) | yes (spawns real pi, no model) |

## What's done well

1. **Exact-match assertions as the default** — transcript `exact-line-sequence` (transcript.test.mjs:109, `JSON.stringify` equality of the whole line list); overlay full-text recovery via `collectPages` (overlay.test.mjs:102, :177, :203) proves "wraps, never clips" rather than sampling lines.
2. **Real git repos, no git mocks** — guards git-state section (guards.test.mjs:246–310) and tools R3/R4 backfill (tools.test.mjs:1365, :1367) run porcelain/rev-parse against real `/tmp` repos.
3. **Watchdog boundary precision** — `context-watchdog-no-nudge-below-75` (guards.test.mjs:429) tests 95999/96000 against a 128000 budget; `nudge-once` (:446) asserts the steer fired exactly once across three over-warn events *and* the message content.
4. **Graceful-finish semantics end-to-end at both layers** — worker layer (guards `context-watchdog-graceful-abort-at-ceiling` :482, two-steer sequence + final report + `exitCode 0`) and executor layer (tools `graceful-finish-done-overbudget` :687, report marker, `plan_status` ⚠ line, resume-allowed-for-overbudget + resume-rejected-for-plain-done).
5. **Recovery-scan matrix with exact changed-list** — four fake plans (no heartbeat / stale / live / terminal) and `scan-changed-list-exact` (tools.test.mjs:901) asserting *only* the two expected plans changed; plus the 30 s constant pinned (`recovery-grace-exported`, :867).
6. **R1 tested with a real process** — a live `sleep 300` as the orphan, zombie-reap polling, and exact kill-callback contents (tools.test.mjs:1284 ff.).
7. **The m4 negative live-window case** (m4-crash-drill.sh:104–120) — a *fresh concurrent* pi session must not false-stamp a live task; asserts both the absence of a Recovery line and `t1.status == "running"` afterwards. The hardest grace behavior, tested end-to-end.
8. **Strongest possible end-to-end content assertions** — m4 `d. drill.txt == exactly 1..400, no duplicates, no redo` (m4:207); m6 A7 (`drill.txt` exactly 1..300 + session-path equality + last session line is JSON).
9. **Complete fake-HOME isolation** — `process.env.HOME = tmpHome` *before* import (tools.test.mjs:53) + stub `getAgentDir`; plans/config never touch the real `~/.pi`; read-only alias into the global install for module code only (tools.test.mjs:67).
10. **KV-stable lifecycle assertion** — `setActiveCalls.length === 0` checked at every stage of a full start→dispatch→complete cycle (tools.test.mjs:1407 ff.), encoding the KV-cache invariant as a test.
11. **Echo no-bloat test** (tools.test.mjs:1700) — asserts the *full* detail/mission bodies must NOT appear in tool results, protecting conductor context.
12. **Back-compat discipline everywhere** — legacy config key built at runtime to keep a repo-wide grep clean (guards.test.mjs:606), string-only old outlooks load byte-identical and never rewrite the file (tools `t4-old-plan-file-untouched` :1485), no-pid/dead-pid plans recover un-killed (r1 back-compat).
13. **Drill craft** — m6 documents the platform realities it must respect (EPIPE-bounded orphan life, `process.title="pi"` making cmdline matching useless) in its header (m6:14–28) and identifies the worker by pid+comm+cwd (:96–135); A1–A7 assertion block with explicit fail count and non-zero exit (m6:355–410); both drills are idempotent in phase 0.
14. **Determinism & independence verified** — all four suites green on repeated runs in different orders with identical PASS counts (guards 43 PASS; suites 0.14–6.3 s).

## Needs Decision

1. **T1 ordering vs C1/A9 (t2).** The two-writer test encodes whichever semantics win: re-read-merge (fixes in-session lost update) vs lockfile (cross-process) vs sidecar heartbeat file. Decide the plan.json strategy first, then write G1 against the chosen invariant — a test written now would pin the racy behavior.
2. **T5 m6 kill-window gate.** Gating the kill on the sleep child's starttime changes the drill's timing behavior (kills only in the first ~5 s of a paced step). Recommend doing it, but it's a behavior change to an acceptance drill — confirm.
3. **T7 pin source of truth.** A pin-check test needs the version in exactly one machine-readable place (README prose today). Pick: README front-matter-style line, a `test/pi-pin` file, or read from the installed package and compare to a constant in the test.
4. **G8 (RpcTransport spawn smoke).** Spawning a real `pi --mode rpc` child with a bogus model is no-LLM but does exec pi; confirm that's acceptable inside the no-LLM suites (it is how the transport gets any coverage short of the LLM drills).
