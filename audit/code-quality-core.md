# Code quality audit — core logic (task t2)

**Scope.** Line-level code quality of the six core modules: `index.ts` (1207), `worker.ts` (890), `plan-store.ts` (482), `config.ts` (151), `types.ts` (156), `conductor.ts` (65), under `.pi/extensions/delegation/`. `prompts.ts` was read as imported context (it supplies `capToBytes` used by the budget/report caps). Architecture, module boundaries, dependency direction, and the tool contract were audited in t1 (`audit/architecture.md`) and are **not** re-judged here; t1 overlaps are tagged, not re-reported.

**Methodology.** All six files read in full; DESIGN.md (incl. §5.4, §7, §13, §16, Appendix A) and AGENTS.md (gotchas G1–G18) as the bar for intentional behavior. Every file:line citation below was verified against the working tree with grep/sed. The four no-LLM suites (`guards`, `tools`, `transcript`, `overlay`) were run and are green, as is the no-write load check (`pi -p --no-extensions -e … "/delegation-test"`). Pi's own docs (`docs/extensions.md:766`) were consulted to confirm that sibling tool calls in one assistant message execute **concurrently** (relevant to C1). Findings are sorted by severity; entries matching a DESIGN §13 known issue or an AGENTS gotcha are tagged `known (…)` and kept in the inventory.

**Overall verdict.** The core logic is at a high bar of defensive implementation: the classic worker-lifecycle traps (EPIPE, torn `plan.json`, PID reuse, double-free on abort/settle interleavings, defensive JSONL parsing) are explicitly handled and unit-tested without an LLM. There are **two major findings**: a reachable lost-update race caused by the executor re-serializing a long-lived in-memory plan snapshot (a concrete, escalatable instance of t1 A9), and one unwrapped timer callback that can take down the whole conductor process on a disk I/O error. The remainder is minor/nit polish plus a complete tagged inventory of documented known issues (one of which — DESIGN §13.9's ARG_MAX footgun — is now stale and should be corrected).

---

## Findings

### MAJOR

**C1 — lost update: the executor re-saves a stale in-memory plan over concurrent writers (heartbeat + final update)**
`index.ts:325-327` (heartbeat), `index.ts:404-429` (final `updateTask`), `plan-store.ts:193-199, 111-115` (`updateTask`/`savePlan` serialize the whole in-memory object).
`dispatch_task` loads the plan once (index.ts:749 via `getActivePlan()`) and `executeTask` holds that instance for the whole task; every 10 s the heartbeat tick and the final `updateTask` call `savePlan()` on that snapshot. Any concurrent write to `plan.json` made from a *fresh* read — `set_outlook` (index.ts:970-999) or `complete_plan` (index.ts:1002-1038) — is reverted by the next heartbeat (≤10 s) or by the task-end save. This is reachable, not theoretical: pi executes sibling tool calls from the same assistant message concurrently (pinned pi `docs/extensions.md:766`: "sibling tool calls … are preflighted sequentially, then executed concurrently"), so a single `dispatch_task` + `set_outlook` turn loses the outlook write when the dispatch's snapshot read lands first; the same mechanism can resurrect a `complete`d plan back to `active` mid-task. Local models emitting sibling calls is a documented observed failure mode (DESIGN §13.6).
**Recommendation:** make executor-side writes read-fresh: before each `updateTask` from `executeTask` (heartbeat + final), reload `loadPlan(plan.id)` from disk and apply the task patch by id (task record is keyed, so a merge is trivial). This closes the in-session race; cross-process cases then only need the documented single-writer invariant.
**Tag:** concrete reachable instance of t1 **A9** (t1 rated A9 minor and parked the fix strategy in Needs Decision — this instance should change that weighting).

**C2 — heartbeat timer callback is unguarded: a disk I/O error crashes the conductor process**
`index.ts:325-327`.
The `setInterval` callback calls `updateTask(…)` directly. `updateTask → savePlan → atomicWrite` (plan-store.ts:89-94) performs `mkdirSync`/`writeFileSync`/`renameSync`, which throw on ENOSPC/EACCES/EIO. A throw inside a timer callback is an uncaught exception in the pi host process — default Node behavior is a hard crash of the whole session (or, if the host traps it, the interval is *not* cleared by a throwing callback, so it re-throws every 10 s for the rest of the task). This is the only async callback in the codebase that is **not** wrapped; everywhere else the convention is explicit ("UI must never kill the run", worker.ts:496-517), and the guard latches are wrapped the same way (worker.ts:519-552). The failure scenario it causes — disk full mid-task — is exactly the one the recovery machinery is built to survive gracefully.
**Recommendation:** wrap the tick in try/catch (log at most once); on persistent failure the task degrades to the documented §13.4 grace-window semantics, which is acceptable.

### MINOR

**C3 — "custom" bookkeeping silently drops the named profile's budget**
`index.ts:215-216` (deviation → `bookProfile = "custom"`), `index.ts:846` and `index.ts:305-308` (budget looked up via `cfg.profiles[resolved.profile]`).
When a dispatch deviates via explicit `model`/`thinking`, the recorded profile becomes `"custom"`, and the budget lookup `cfg.profiles["custom"]` misses → global budget applies, even though the conductor named a profile whose table line advertises its own budget. Failure path: profile `deep` with `contextBudgetTokens: 163840`, global 131072; `dispatch_task(profile="deep", thinking="high")` runs with the 131072 ceiling (nudge at 98304) instead of 163840.
**Recommendation:** resolve the budget from the *selected* profile name (`profileName`), not the bookkeeping label.

**C4 — dangling `defaultProfile` hard-fails every default dispatch; no load-time validation**
`config.ts:140-146` (any non-empty string accepted), `config.ts:149` (contrast: loop thresholds *are* sanity-checked), `index.ts:191-197` (`resolveWorkerModel` throws `Unknown profile '…'`).
A typo'd `defaultProfile` (or one whose profile entry was silently dropped by `parseProfiles`, config.ts:44-69) makes *every* dispatch that omits `profile` — the protocol's default path — throw. The error is actionable, but the plan is undrivable until the config is fixed, and nothing at load time flags it.
**Recommendation:** in `loadConfig`, if `defaultProfile` is not a key of the merged `profiles`, warn and drop it to `undefined` (same spirit as line 149).

**C5 — profile table's "default:" line misreports the effective default when `defaultProfile` is unset**
`config.ts:92` vs `index.ts:191, 205-210`.
With profiles configured but no `defaultProfile`, the LLM-facing table prints `default: <first profile name>`, while resolution actually selects *no* profile (falls through to `config.model`/conductor model). The conductor is told a default exists that does not.
**Recommendation:** print the default line only when `defaultProfile` is set (or print "none (inherit session model)").

**C6 — orphan kill targets the pid only; the worker's own child processes survive**
`worker.ts:200-204` (spawn without `detached`), `plan-store.ts:251-256` + `worker.ts:751-775` (`killProcessLadder` signals the recorded pid only).
The worker's tool children (e.g. a `sleep 3600` or long build inside a worker `bash` call) are not in the kill path: after the recovery scan kills the worker pid, such a child is reparented to init and runs to natural completion. A `sleep`-style command that never writes to its (now closed) stdout pipe is not even bounded by the EPIPE mechanism, so the m6-style residue is real. The scan's "killed N orphan worker process(es)" notification also under-reports what remains.
**Recommendation:** spawn the worker with `detached: true` (its own process group = its pid) and kill `-pid` in the ladder (with the plain-pid fallback); or document the residual as accepted. **Tag:** related context is `known (DESIGN §13.3)` (EPIPE-bounded orphan life) — the grandchild gap itself is new.

**C7 — `runWorker` can reject, breaking `executeTask`'s "never throws" contract and leaving a phantom "running" task**
`worker.ts:124-133` (synchronous `mkdtempSync`/`writeFileSync` inside `transport.start`), `index.ts:298-299` (contract), `index.ts:335` (unwrapped `await runWorker` inside a try/**finally** with no catch).
If tmp-dir I/O fails (ENOSPC, unwritable `TMPDIR`), `start()` throws synchronously → the promise executor rejects → the rejection propagates out of the tool's `execute`. The LLM sees a tool error, but the task — already stamped `running` at index.ts:313-321 — stays `running` in `plan.json` with no status update, no partial report, and no failure reason; the busy flag is cleared (index.ts:958-963) so re-dispatch is possible, while the record shows a phantom running task until a recovery scan >30 s later (and only then, §13.4).
**Recommendation:** wrap `await runWorker` in try/catch and record the failure (`status: "failed"`, `failureReason: "error"`, partial report) so the documented contract holds for spawn-time I/O errors.

**C8 — unbounded worker-stderr accumulation**
`worker.ts:220-221`.
`this.stderr += data.toString()` grows for the worker's whole lifetime; consumers read only tails (`slice(-4000)` at worker.ts:145,162; `slice(-2000)` at runWorker finalize). A worker whose local server spams errors over a 60-turn run accumulates without bound.
**Recommendation:** cap the buffer (keep last ~8–16 KB, e.g. `this.stderr = (this.stderr + chunk).slice(-16_384)`).

**C9 — floating `void sendPlanFeedback(…)` in the overlay: unhandled rejection can crash the session**
`index.ts:549-552`, `index.ts:240-244`.
The `/plan` overlay's `f`-key path fires `sendPlanFeedback` without awaiting or catching. `sendUserMessage` throws while streaming (AGENTS G7); `deliverAs` is chosen from `isIdle()` read microseconds earlier, so a conductor that starts a turn in that window (or any pi-internal rejection) yields an unhandled promise rejection — Node's default is fatal for the host process, i.e. the whole session dies mid-plan.
**Recommendation:** `void sendPlanFeedback(ctx, text).catch((e) => console.warn(...))` (or notify via the overlay's `done`/status path).

**C10 — plan.json path fields are trusted as filesystem paths; a corrupt plan.json can make resume truncate an arbitrary file**
`plan-store.ts:97-106` (`loadPlan` returns `parsed as Plan`, validating only `id` + `tasks`), `index.ts:798` (`sanitizeSessionFile(resumedTask.sessionPath)`), `index.ts:402` (`writeFileSync(task.reportPath!)`), `plan-store.ts:339-341` (sanitize rewrites the file atomically when it drops lines).
`sanitizeSessionFile` keeps only empty/JSON lines — for a non-JSON victim file (e.g. `~/.ssh/authorized_keys`, a repo source file) every line is dropped and the file is rewritten as `"\n"`. `task.sessionPath` is disk-controlled content: the worker runs with the same user permissions (cwd = repo), so a buggy worker, a prompt-injected repo file, or a hand-crafted `plan.json` can point a resumable task's `sessionPath` at a victim path; the protocol then *encourages* `dispatch_task(resumeTaskId=…)` after failure, which triggers the sanitize. Single-user home limits the threat model, but the failure class (self-inflicted data loss via corrupt state) is real, and the stored value is redundant — it is re-derivable from `(plan.id, task.id)`.
**Recommendation:** re-derive `sessionPath(plan.id, task.id)` on resume instead of trusting the stored value (and do the same for `reportPath`), or assert stored paths resolve inside `planDir(plan.id)`.

**C11 — synchronous git on the `plan_status` path can block the event loop up to ~30 s**
`index.ts:1058`, `worker.ts:797-810` (3× `runGit`), `worker.ts:784-794` (10 s timeout each).
`plan_status` (and `executeTask`'s pre/post snapshots at index.ts:312, 371, plus a diffstat run on failure) runs synchronous `execFileSync` git; with a locked index or a slow/network-mounted repo the TUI freezes for up to ~30 s per call. Bounded by the timeout, but a read-only status tool forcing that worst case is a poor fit for the TUI loop.
**Recommendation:** acceptable to document for v1; otherwise make the `plan_status` git call async (or skip it when a fresh snapshot <5 s exists). The `session_start` variant of this (synchronous orphan kill) is t1 A5, not re-reported here.

### NIT

**C12 — every stream line is JSON-parsed twice.** `worker.ts:182-198` (`processLine` parses, then calls `mapEventLine`) and `worker.ts:282-296` (`mapEventLine` re-parses the same line). Hot path, pure waste. Pass the parsed object through.

**C13 — temp protocol directory leaks on hard crash.** `worker.ts:124-133` (create), cleanup only in `finish`/`settle` (`worker.ts:145, 161`); a `kill -9` of the conductor leaves `/tmp/pideleg-*/worker-protocol.md` (a few KB per crashed task). A startup sweep of stale `pideleg-*` dirs would close it.

**C14 — dead persisted state / dead status.** `postSha` is written (index.ts:420, plan-store.ts:298) but never read anywhere (grep-verified; only comments reference it). `PlanStatus` includes `"aborted"` (types.ts:5) which no code ever assigns (only `active`/`complete`); `IS_TERMINAL_PLAN` (types.ts:152) references it. Drop or use; document or remove. (The test-only `NUDGE_MESSAGE` export is t1 A13, not re-reported.)

**C15 — `sanitizeSessionFile` drops *any* unparseable line, docs say "trailing".** `plan-store.ts:308-313` (doc) vs `plan-store.ts:324-337` (code). A power cut only corrupts the last line, so behavior ≈ intent in practice, but a mid-file malformed line is silently dropped, which can change resumed-session semantics. Fix the doc, or implement true trailing-only scanning (walk from the end until a parseable line).

**C16 — digest-section matcher is code-fence blind and first-occurrence-wins.** `worker.ts:682-697`. A worker final message that quotes the mandated template (plausible with local models) inside a ``` fence, or mentions a line-start `### Digest` in prose, yields a garbage digest from the wrong section. Strip fenced blocks (or require the heading to be outside fences) before searching.

**C17 — unbounded `Type.String` params: `""` values flow through.** `index.ts:731-732` (`mission: Type.String` with no minLength → empty mission creates a task with empty title at index.ts:817 and a near-empty mission prompt — a wasted worker run); `thinking: ""` is a third state distinct from `null`/inherit (`index.ts:207-210`, spawn at `worker.ts:123`). Reject an empty mission with an actionable error; normalize `""` → `null` for thinking.

**C18 — thin `loadPlan` validation: a plan.json missing `outlook` throws in tool result formatting.** `plan-store.ts:97-106` (validates only `id` + `tasks`), `index.ts:442` (`plan.outlook.length` in `nextStepNudge`), `index.ts:1068` (`plan.outlook.map(…)` in `plan_status`). A hand-edited/torn future-schema file turns into an ugly tool error rather than a graceful "corrupt plan" message. Normalize a minimum shape on load (`outlook ??= []`, `status ??= "active"`) or mark the plan corrupt.

### Known-issue inventory (tagged; retained per audit completeness)

**K1 — `known (DESIGN §13.4 / G17)`.** Recovery-scan grace window: only tasks whose heartbeat is >30 s stale are interrupted (plan-store.ts:205, 236-244); a crash inside the window is picked up at the next session start. Behaves as documented.

**K2 — `known (DESIGN §13.9)` — STALE.** §13.9's "mission + attached reports passed via argv (visible in `ps`, ARG_MAX-bounded)" footgun no longer applies to the current transport: the mission is delivered as a stdin `prompt` command (`worker.ts:208`) and the worker protocol via a 0600 temp file (`worker.ts:127-131`); only a short `--name` rides in argv (`worker.ts:118-119`). The DESIGN text should be corrected, not the code.

**K3 — `known (DESIGN §13.9)`.** `createPlan` TOCTOU (plan-store.ts:145-172), plus a redundant second `existsSync` after `mkdirSync` (line 168). Deferred as documented.

**K4 — `known (DESIGN §13.3)`.** Orphaned workers die of EPIPE on their next stdout write — the bounded-life assumption behind R1's kill path (context for C6's grandchild gap).

**K5 — `known (DESIGN §13.2)`.** Provider `totalTokens` underreporting: the watchdog and all budget math operate on the server's scale (worker.ts:562-576); `peakContextTokens` is trend data by design. Code is written for it; no action.

**K6 — t1 overlaps (not re-reported).** A2: frozen, registration-time, global-config-only profile table in the `dispatch_task` description (index.ts:723). A3: hard-coded "131k" in the conductor protocol text (conductor.ts:25). A5: synchronous orphan kill freezes `session_start` up to ~5 s/orphan (worker.ts:751-775). A8: effective-budget precedence computed in two places (index.ts:305-308 and 846 — currently agreeing; drift risk, and the common expression is where C3's "custom" miss lives). A10: `/delegation-test` scratch plans are unowned and linger in the recoverable list (index.ts:1164). A13: `NUDGE_MESSAGE` consumed only by tests (worker.ts:80-82).

---

## What's done well

1. **Atomic `plan.json` writes** — same-directory tmp + rename with per-call random suffix (`plan-store.ts:89-94`); a crash mid-write cannot leave a torn file, and the additive-only schema keeps old plans loadable.
2. **Exactly-once termination** — `finish`/`settle` interleave-proofing (`worker.ts:141-178`): single `onExit`, temp-file cleanup on *both* paths, `exited`/`settled` latches, and unref'd reap-backstop timers that re-check `exitCode` — no double-free on settled-then-crash or crash-then-settle.
3. **Abort ladder** — graceful RPC `abort` first, then 10 s SIGTERM / 15 s SIGKILL, every `kill` in try/catch, every timer `unref`'d (`worker.ts:250-277`); guard latches make double-abort impossible (`worker.ts:519-552`).
4. **PID-reuse-defeating liveness** — `/proc/<pid>/stat` field-22 parsing that splits on the *last* `)` (comm may contain spaces/parens) and digit-validates (`worker.ts:727-739`), plus the starttime-match precondition on the orphan kill (`plan-store.ts:246-256`).
5. **Recovery scan that never touches a live worker** — heartbeat grace + kill-notify contract (`plan-store.ts:226-266`); every kill is surfaced to the user, never silent.
6. **Defensive stream parsing throughout** — every JSONL line in try/catch, unknown event types ignored by design (`worker.ts:182-198, 282-330`), and the same posture for session reads (`plan-store.ts:457-482`); pin-drift tolerant as §13.1 requires.
7. **EPIPE-proof pipes** — stdin `error` swallowed, `send()` try/catch returning false (`worker.ts:210-212, 233-243`); the worker dying can never throw into the event loop.
8. **Byte-precise caps** — `capDiffstat` never truncates mid-line or mid-code-point (`worker.ts:856-876`); `capToBytes` same (`prompts.ts:107-115`).
9. **Hardened git invocations** — no shell, arg arrays, 10 s timeout, `stdio: ["ignore","pipe","ignore"]` per G14 (`worker.ts:784-794`).
10. **Graceful-finish rule done right** — `done` + `overBudget` with the over-budget report marker and resumability (`index.ts:360-367`, types.ts:154-156), and an honest resume preamble that only claims session restoration when the file exists (`index.ts:807`).
11. **Testable seams** — pure exported functions (`resolveWorkerModel`, `pickFeedbackDeliverAs`, `nudgeMessage`, `extractReport`, `taskGitDelta`, `capDiffstat`, `recoverStalePlans`) with a fake-transport injection point; all four no-LLM suites green.
12. **Config that never throws** — malformed layers/entries dropped with a stated rationale, loop thresholds sanity-checked (`config.ts:16-27, 50-70, 149`).

---

## Needs Decision

1. **C1 (escalates t1 A9) — plan.json read-modify-write strategy.** The concrete interleaving (pi runs sibling tool calls concurrently, `docs/extensions.md:766`) means this is not "document the invariant" territory: a `dispatch_task` + `set_outlook` turn silently loses the outlook, and `complete_plan` can be resurrected to `active` by the executor's next save. Choose: (a) executor-side re-read-merge before each save (small, fixes the in-session race — my recommendation), (b) lockfile for cross-process writers, (c) sidecar heartbeat file (additive-only per §5.4) to stop the whole-plan rewrite. (a)+(documented invariant) is the minimal correct fix; (c) additionally removes the 10 s write amplification.
2. **C6 — orphan-kill semantics.** Accept pid-only kills and document the grandchild residue (e.g. a worker's long `sleep` survives the scan), or spawn workers `detached: true` and kill the process group in `killProcessLadder` (behavior change touching the m4/m6 drills — would need re-drilling).
