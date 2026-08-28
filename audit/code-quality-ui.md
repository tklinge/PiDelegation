# Audit t3 — Code quality: UI, transcript, prompts

**Scope.** `.pi/extensions/delegation/ui.ts` (1056 lines), `transcript.ts` (113),
`prompts.ts` (116), and the LLM-facing text in `index.ts` (tool descriptions,
parameter descriptions, `promptSnippet`/`promptGuidelines`, slash-command help,
LLM-facing result strings). Module structure and core executor/plan-store/worker
internals are t1/t2 territory and not re-judged; `conductor.ts` protocol text was
used only as a cross-check surface for prompt consistency.

**Methodology.** Read all four surfaces in full plus DESIGN.md §9/§13/§16 and
AGENTS.md gotchas G2/G3/G8/G18 as the intentional-behavior bar; verified pi-tui
API semantics against the pinned install (`keys.js` key vocabulary incl.
`matchesKey("ctrl+a")` for raw `\x01`, `stdin-buffer.js` split-escape handling,
`layout.js`/`tui.js` render-path width clamping, no try/catch around
`component.render`, per-frame render cache so the overlay really re-renders each
tick; `interactive-mode.js` `showExtensionCustom` — `/plan` runs in
non-overlay "replacement" mode, editor restore on close). Ran all four no-LLM
suites (green) and cross-checked every tool description against the actual
`execute` guards. All file:line citations verified against the working tree.

**Verdict.** Above bar. Rendering math is width-aware and consistent with
pi-tui's own width model, the overlay's state machine and timer hygiene are
solid, and the transcript reader is defensively done and test-proven. No
critical issues. The gaps are: one real Unicode off-by-class bug in the
hard-split wrap path (content loss for CJK over-width tokens), inconsistent
pager `end` semantics plus a documented-but-unimplemented Ctrl+A/Ctrl+E
convention, an input-mode that drops non-ASCII and swallows Ctrl+C, O(file)
sync transcript re-reads on the UI thread, and a set of prompt/behavior
contradictions around `resumeTaskId` resumability.

## Findings

### U1 — minor — `wrapText` hard-split is code-unit-based, not visible-width-based — CJK over-width tokens are silently clipped
- **Location:** `ui.ts:661-675` (hard-split loop at `ui.ts:672`: `while (word.length > max) push(word.slice(0, max))`), final clip at `ui.ts:717`.
- **Description:** For a whitespace-free token containing wide (CJK) characters,
  `word.length` counts code units (1 per CJK char) while the terminal needs 2
  cells each. A 100-CJK-char token at width 80: `slice(0, 80)` pushes a 160-cell
  line; `render()`'s final `truncateToWidth(l, width)` then hard-clips it to 80
  cells, dropping the remainder of the token that `wrapText` claims to have
  wrapped. This violates the "wraps, never clips" contract (`ui.ts:650-651`
  docblock, DESIGN §9.2 "long lines are wrapped, never clipped") and can also
  split a surrogate pair at the cut. The ASCII path is correct and test-verified
  (`overlay.test.mjs` report-long-run-reassembled, 300-char token splits
  80/80/80/60). Constructed by math, not speculative.
- **Recommendation:** make the hard-split width-aware: accumulate visible width
  per grapheme (the codebase already uses `visibleWidth`; `fitTitle`
  `ui.ts:838-851` shows the correct per-char loop) and cut at `max` visible
  cells; add a CJK-token test case to `overlay.test.mjs`.

### U2 — minor — Inconsistent pager `end`/PgDown semantics, and AGENTS.md-documented Ctrl+A/Ctrl+E is not implemented
- **Location:** `ui.ts:639-650` (`scrollPager` clamps to `total - 1` at `ui.ts:641`), vs live view `ui.ts:600-616` and `ui.ts:1034-1037` (tail = `total - page`, full last page); footer hints `ui.ts:869, 889, 953, 973`; key parser `ui.ts:621-631`.
- **Description:** In the report/mission/plan/goal pagers `end` (and PgDown to
  the end) yields a one-line "final page" (`lines 30–30 of 30`), while the live
  view's `end`/stick-to-tail shows the full last page (`overlay.test.mjs`
  live-end-resticks: top=alpha 20 of 41). Two pagers, two `end` meanings.
  Additionally, the AGENTS.md manual `/plan` regression procedure promises
  "j/k, PgUp/PgDown, **Ctrl+A/Ctrl+E**" for the report pager, but `parseKey`
  never maps them: Ctrl+A arrives as raw `\x01` → `data.length === 1` → key
  `"a"` → no-op (pi's `keys.js` *does* support `matchesKey(data, "ctrl+a")`, so
  the alias is trivially available). Conversely, the implemented `home`/`end`
  keys are absent from the pager footer hint.
- **Recommendation:** map `ctrl+a`/`ctrl+e` → `home`/`end` in `parseKey`
  (less convention, matches the documented procedure); either clamp
  report/mission/plan/goal offsets to `max(0, total - page)` to match the live
  view, or document the one-line end; add `home/end` to the footer hint.
  (Tag: known (AGENTS.md manual procedure drift — doc/code mismatch, pick one
  side to update).)

### U3 — minor — Feedback input (`f`) drops non-ASCII characters and the overlay swallows Ctrl+C
- **Location:** `ui.ts:482-510` (input mode), `ui.ts:621-631` (`parseKey`).
- **Description:** In feedback-input mode only `data.length === 1` characters
  are appended; multi-byte UTF-8 (CJK, emoji — JS length 1–2) and bracketed
  paste sequences are silently dropped, so non-ASCII feedback can't be typed.
  Outside input mode, `parseKey` turns Ctrl+C (`\x03`) into key `"c"` which no
  view handles — pi deliberately routes Ctrl+C to the focused component
  (pi-tui `tui.js:614-622`), so while `/plan` is open the user's
  quit/interrupt key is eaten with no feedback (must Esc first; can't abort a
  streaming turn from the overlay).
- **Recommendation:** append printable multi-char input (or at least graphemes)
  in input mode; handle `ctrl+c` explicitly (cancel input in input mode, close
  the overlay otherwise, or flash "esc to close").

### U4 — minor — Live view re-reads and re-parses the entire session.jsonl synchronously on every size change, every 500 ms render frame
- **Location:** `ui.ts:990-993` (`liveBody`), `ui.ts:1001-1013` (`readLiveTranscript`), refresh timer `ui.ts:461-468`, `render()` `ui.ts:708-717`.
- **Description:** The size cache skips re-parsing only when the byte length is
  unchanged; a streaming worker appends frequently, and each size change
  triggers `statSync` + full `readFileSync` + JSONL parse + full `wrapText` on
  the main TUI thread (render re-runs every 500 ms tick and every keypress —
  pi's per-frame render cache confirmed in `layout.js:265-271`). Worker
  sessions store full tool results, so several MB is realistic on long tasks →
  periodic main-thread stalls (TUI jank), worse the longer the task runs.
- **Recommendation:** incremental read (remember byte offset, read only the
  appended tail, re-parse only new lines) and/or throttle re-parsing to a
  1–2 s minimum interval. This is the main unbounded-ish cost in the UI layer.

### U5 — minor — `resumeTaskId` parameter description contradicts actual tool behavior (omits done-over-budget)
- **Location:** `index.ts:738` (description), vs `types.ts:155-156`
  (`IS_RESUMABLE_TASK` includes `done && overBudget`) and the runtime guard
  error `index.ts:790-792`.
- **Description:** The description says "Resume a failed/interrupted/cancelled
  task", but the tool also resumes done-over-budget tasks (the runtime error
  message itself says so, and the conductor protocol's over-budget recovery
  relies on it). An LLM reading the description may conclude an over-budget
  done task can't be resumed.
- **Recommendation:** align the description: "Resume a failed/interrupted/cancelled
  task, or a done task that finished over budget (e.g. 't2'), with its worker session."

### U6 — minor — `formatDispatchResult` offers a resume hint for tasks that cannot be resumed
- **Location:** `index.ts:454` (LLM-facing result text), vs `types.ts:155-156`.
- **Description:** `worker session: … (resume with resumeTaskId="tN")` is
  appended for every task with a sessionPath, including plain `done` tasks
  (not over-budget) which the resume guard rejects with an error. The LLM may
  attempt an invalid resume and burn a turn on the error.
- **Recommendation:** emit the hint only when `IS_RESUMABLE_TASK(t)` is true.

### U7 — minor — Worker prompt redundancy: the full report format and most requirements appear in both the protocol (system append) and the mission (user message)
- **Location:** `prompts.ts:22-30` (`workerProtocol`), `prompts.ts:99-107` (REQUIREMENTS block), shared `REPORT_FORMAT` `prompts.ts:8-16`.
- **Description:** The worker receives the protocol via `--append-system-prompt`
  **and** the mission as its user message; both carry the complete
  `REPORT_FORMAT` (~10 lines) and near-verbatim autonomy/scope/no-commit/stop-
  cleanly requirements. The two copies have already drifted in wording ("temp
  files go in /tmp" `prompts.ts:26` vs "temp files: /tmp" `prompts.ts:101`),
  which is the classic signature of duplicated prompt text. Cost is ~15–20
  lines per dispatch; drift is a correctness hazard.
- **Recommendation:** keep the format in the user message (recency helps local
  models) and reduce the protocol's copy to a pointer ("final message = the
  report format in your mission"), or vice versa; keep only one wording of each
  requirement.

### U8 — minor — `capToBytes` truncates with no in-text marker; the digest path discards the truncation count
- **Location:** `prompts.ts:110-115` (`capToBytes` returns `[content, truncatedBytes]`), consumers `worker.ts:678-682` (report: tracks `reportTruncated`) and `worker.ts:699-703` (digest: `const [capped] = …` — count discarded).
- **Description:** Capped text ends mid-line with no "… (truncated)" marker, so
  an LLM reader can treat a partial digest as complete. The report path at
  least tracks a flag; the digest path doesn't (cross-scope note: the consumer
  is t2's surface — flagging the prompt-side root, the marker-less API).
- **Recommendation:** append a marker inside `capToBytes` (or in both call
  sites) when `truncatedBytes > 0`.

### U9 — nit — `fitTitle` indentation scar implies a block that isn't there
- **Location:** `ui.ts:846-847` (`out += ch; vw += cw;` over-indented after `if (…) break;`).
- **Description:** Functionally correct (the two statements always execute when
  not breaking) but the 3-tab indent reads as if they were inside the `if`.
- **Recommendation:** dedent to the loop body.

### U10 — nit — Full-title continuation line fires on whitespace normalization and is itself clipped
- **Location:** `ui.ts:791`.
- **Description:** `title.length < t.title.length` is true whenever `fitTitle`
  collapsed internal whitespace, even when nothing was truncated — producing a
  spurious dim continuation line. And for genuinely long (or CJK) titles the
  continuation line itself exceeds the width and is clipped by the final
  `truncateToWidth` (`ui.ts:717`), defeating its purpose.
- **Recommendation:** compare against the normalized title
  (`t.title.replace(/\s+/g, " ")`) and accept that the continuation is a
  best-effort hint, or wrap it.

### U11 — nit — Goal-pager footer lacks position; dead `total || 0` guards
- **Location:** `ui.ts:975` vs `ui.ts:869, 889, 953`.
- **Description:** Report/mission/plan footers show `lines A–B of N`; the goal
  pager shows only `N line(s)` — no idea where you scrolled. `total || 0` is
  dead: `wrapText` always returns ≥ 1 line (`ui.ts:652-679`).
- **Recommendation:** use the same `lines A–B of N` footer for the goal pager.

### U12 — nit — Code-unit slicing in tool-row renderers can split surrogate pairs
- **Location:** `ui.ts:250` (`title.slice(0, 60)`), `ui.ts:254` (`mission.slice(0, 80)`), `ui.ts:312` (`tail.slice(-140)`), `ui.ts:325` (`tail.slice(-120)`), `ui.ts:331` (`text.slice(0, 2000)`).
- **Description:** A boundary landing between a surrogate pair renders a lone
  surrogate (terminal replacement char). Cosmetic, but inconsistent with the
  width-aware care elsewhere in the file.
- **Recommendation:** slice on code points (e.g. `[...str].slice(…)`) or
  `Array.from`.

### U13 — nit — Overlay assumes `theme.fg`/`bold` exist; tool rows guard, overlay doesn't
- **Location:** `ui.ts:392-394` (`PlanOverlayTheme` — both required), unguarded `theme.bold`/`fg` calls throughout (e.g. `ui.ts:749-751`), vs defensive `paint()` `ui.ts:244-245`.
- **Description:** A render throw propagates uncaught through pi-tui's render
  path (no try/catch around `component.render` — `tui.js:817`, `layout.js:23`).
  Low risk in practice: the theme is captured at open time from pi's
  interactive theme, and pi supports user theme files (`setTheme`), so a
  minimal custom theme is the plausible trigger. Also note the captured theme
  stays stale if the user switches themes while the overlay is open (cosmetic).
- **Recommendation:** reuse the `paint()` fallback pattern for the overlay, or
  validate once in the constructor.

### U14 — nit — `renderMain` mutates `this.selected` during render
- **Location:** `ui.ts:747`.
- **Description:** Clamping selection inside a render pass is a side effect in
  an impure function; harmless today (pi re-invokes `render` directly each
  frame, no memoization — verified) but fragile if pi ever memoizes component
  output.
- **Recommendation:** move the clamp to the input handlers / snapshot refresh.

### U15 — nit — Resume preamble grammar: "This continues done task t2"
- **Location:** `prompts.ts:83`.
- **Description:** `resumedTaskStatus` is interpolated as an adjective;
  "failed/interrupted/cancelled" read fine, "done" (over-budget resume) reads
  odd to the worker.
- **Recommendation:** "This continues task ${id} (previous status: ${status})."

### U16 — nit — `nextStepNudge` hard-codes "0 running"
- **Location:** `index.ts:442` (LLM-facing nudge in dispatch/set_outlook/plan_status results).
- **Description:** Correct in the normal serial flow, but pi can execute
  sibling tool calls concurrently in one assistant message (established in
  t2/C1), so `plan_status` can legitimately run while a dispatch is in flight —
  then the nudge misreports state.
- **Recommendation:** count `plan.tasks.filter(t => t.status === "running")`
  instead of the literal `0`.

## What's done well

- **Width-aware layout math, consistent with pi-tui's own width model.**
  `fitTitle`/`metaLen`/drop-order overflow budget (`ui.ts:764-791`) are computed
  in visible cells using the same `visibleWidth`/`truncateToWidth` the terminal
  uses (verified grapheme/emoji/CJK handling in pi-tui `utils.js`); the
  drop-order loop provably keeps task lines ≤ width, retaining the profile tag
  per DESIGN §9.2. Zero/negative width is double-guarded: pi clamps render
  width ≥ 1 (`layout.js:265`), `wrapText` floors at 4 (`ui.ts:654`), final
  `truncateToWidth` safety net (`ui.ts:717`).
- **Stick-to-tail semantics are exactly right and test-proven.** `ui.ts:598-617`
  + `ui.ts:1022-1052`; `overlay.test.mjs` verifies stuck-at-tail page, ↑/k
  release, position held across transcript growth, in-flight partial counted
  while scrolled back, and `end` re-stick with partial line at bottom.
- **Transcript reader is defensively done and test-proven.** Malformed lines,
  unknown entry types, missing/empty files all tolerated (`transcript.ts:52-60`
  et al.); `transcript.test.mjs` proves exact line sequence, one-line
  tool-result truncation bound, `◆ ` thinking prefix, no mission leak, no
  hidden custom messages — matching DESIGN §13's JSONL-tolerance intent.
- **Timer/lifecycle hygiene.** One 500 ms interval, `unref`'d so it never holds
  the process, cleared in idempotent `dispose()`, and the wrapped `done()`
  (`ui.ts:456-474`) makes close-time cleanup deterministic regardless of pi's
  own dispose call (verified against `interactive-mode.js:2163-2222` — pi also
  disposes on close; non-overlay mode restores the editor).
- **Bounded per-session UI state.** `overlayState.liveTail` capped at 400 lines
  (`index.ts:82, 872-874`); `liveCache` is a single replaced entry
  (`ui.ts:1001-1013`); no unbounded growth in a long conductor session.
- **Corrupt-state degradation is graceful.** `loadPlan` validates
  `Array.isArray(parsed.tasks)` → null on corruption (`plan-store.ts:97-104`),
  and `safeSnapshot` (`ui.ts:700-707`) turns any snapshot failure into the
  "no plan" UI — the overlay never throws on a broken disk.
- **Every DESIGN §9.2-documented key is handled**, and split escape sequences
  are safe (pi-tui `stdin-buffer.js` explicitly buffers partial sequences
  across chunks before emitting, so a lone-ESC misparse can't happen).
- **`ctx.hasUI` discipline.** Every UI entry point is guarded with console
  fallbacks (`ui.ts:138-165`); the non-TUI `/plan` path prints a real text
  summary (`index.ts:566-583`); print-mode dispatch output stays quiet except
  →/✗/⚠ lines per DESIGN §9.3.
- **Prompt hygiene on the budget.** All budget/cap numbers in `prompts.ts` and
  the tool descriptions are dynamic from config (no stale hard-coded budget in
  my surface — the one hard-coded "131k" is t1's A3 in `conductor.ts`);
  single-budget wording is consistent across the five tool descriptions
  (`index.ts:662, 722-723, 741, 972, 1004`), and `complete_plan`'s description
  matches what `final-report.md` actually contains (`plan-store.ts:425`).
- **Honest resume preamble.** `sessionRestored` is only claimed when the
  session file actually exists, with an explicit "treat this as a fresh re-run"
  branch otherwise (`prompts.ts:86-91`, wired at `index.ts:800-806`).

## Needs Decision

- **U2 — pager key/scroll semantics:** implement `ctrl+a`/`ctrl+e` as
  home/end aliases (matches the AGENTS.md manual procedure and less convention)
  *and* unify `end` to a full last page across all pagers — or keep the
  one-line end and update the AGENTS.md procedure + footer hints. Needs a
  deliberate pick because it changes documented manual-test behavior.
- **U7 — protocol/mission dedup depth:** how much duplication to keep for
  local-model recency (keep format in both, dedupe only the requirement
  bullets) vs. a leaner single-source split. Token cost vs. observed
  small-model compliance (DESIGN §13.6) — author's call.
