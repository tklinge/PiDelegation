# RELEASING.md — publish runbook for `pi-delegation`

Linear, copy-pasteable: from "working tree" to "published, smoke-tested,
tag mapped". Written for someone (including future-you) running this at
23:00 without asking questions. Every step: the command, what the output
should look like, and what to do if it isn't.

All commands run from the repo root unless stated otherwise. Output
captures below are real, from the pre-release tree (pnpm-less; npm 9.x on
node 22) — the pi in them is whatever was installed then, since the repo
pins no pi version: record the version *your* run used. Items marked
**(documented, not captured)** could not be verified without registry
credentials or a live model server.

**Rules that never bend:** never `pi install` against your real `$HOME`
(§5, §9); never `git checkout`/`restore` to force cleanliness; the first
`npm publish` happens only *after* the tag is pushed (§7); if any "expect"
line doesn't match, **stop and fix before continuing** — every later step
inherits an earlier silent failure.

---

## 1. Preconditions

```bash
node --version      # expect: v22.19.0 or newer (engines.node >=22.19.0 mirrors pi's own engines)
pi --version        # expect: a version like `1.x.y` — record it in your release notes
npm --version       # expect: 9.x or 10.x (anything current ships with node 22)
which pi            # expect: e.g. /home/<you>/.local/bin/pi
```

If `node --version` is older than 22.19.0: install node 22 LTS first
(`nvm install 22` or your distro equivalent). `package.json` declares
`engines.node >=22.19.0`; npm only warns, but the extension is only ever
tested on 22+.

**pi install:** typecheck and tests import pi's own packages; the locator
(AGENTS.md "Code conventions") tries `$PI_JITI`, then `which pi`, then
`~/.local/lib/node_modules/@earendil-works/pi-coding-agent`. If none
exists, `npm run typecheck` fails with
`cannot locate the pi install (set PI_JITI to pi's bundled jiti, e.g.
…/pi-coding-agent/node_modules/jiti/lib/jiti.mjs)` → install pi globally
(`npm i -g @earendil-works/pi-coding-agent`) or export `PI_JITI`. There is
**no pin** to a specific pi version — DESIGN.md §12.1: this battery run
against the *installed* pi **is** the compatibility test.

**npm account (only needed at §7, but fix it now so you're not blocked
later):**

```bash
npm whoami
```

- Logged in → prints your username.
- Not logged in → `npm ERR! code ENEEDAUTH … You need to authorize this
  machine using \`npm adduser\``. Run `npm adduser` (interactive; if the
  account has 2FA it will ask for an OTP — use an **automation or
  publish-capable** token, `npm profile` / the web UI → Access Tokens;
  `--require-2-pfa` "from automation or web only" blocks `npm publish`
  from a plain token).
- First publish of this name: `npm view pi-delegation version` must still
  be a 404 (it was at the time of writing — see §6). If it's **not**
  404, someone published under this name: STOP, this runbook assumes the
  name is yours.
- Adding a second maintainer later: `npm owner add <user> pi-delegation`.

**Model server:** only needed for §3's crash drills. Everything else
works offline against the registry only.

## 2. The battery: `npm ci` + `npm run check`

```bash
npm ci          # expect: "added 2 packages" (typescript, @biomejs/biome — both pinned EXACT in package.json)
npm run check   # runs, in order: typecheck → lint → format → test (5 suites) → test:load
```

`npm run check` chains with `&&` — it stops at the first failure. Expect
these landmarks (in this order):

```
[typecheck] pi: /home/<you>/.local/lib/node_modules/@earendil-works/pi-coding-agent (v<the pi you ran>)
[typecheck] OK — no type errors
> biome lint --error-on-warnings
Checked 18 files in NNms. No fixes applied.          ← exit 0, zero diagnostics
> biome format
Checked 18 files in NNms. No fixes applied.          ← exit 0, tree already formatted
ALL GUARD TESTS PASSED
ALL TOOLS TESTS PASSED
ALL REVIEW FOUNDATION TESTS PASSED
ALL TRANSCRIPT TESTS PASSED
ALL OVERLAY TESTS PASSED
Usage: /delegation-test <mission> | /delegation-test --resume <planId>[:tN]
```

(Exact PASS counts grow as suites grow — what must hold is one
`ALL … PASSED` line per suite and **zero** `FAIL` lines. Read the counts
in your own run; do not compare them against a number copied from here.)
Any `FAIL` line or non-zero exit → fix before releasing; do not publish
over a red suite.

**What a pi-drift failure looks like.** pi releases often and moves
internals. Two signatures:

- *Types broke*: `[typecheck] FAILED (tsc exit 2)` with errors pointing at
  imports from `@earendil-works/pi-coding-agent`. Fix the code against the
  new pi types (they're the ones linked — `scripts/typecheck.mjs` symlinks
  the **installed** pi's copies of `@earendil-works/pi-coding-agent`,
  `@earendil-works/pi-tui`, `typebox`, `@types/node` into `./node_modules`;
  never `npm install` those). If pi **moved a package** out of
  `pi-coding-agent/node_modules`, the linker prints
  `[typecheck] note: missing /…/node_modules/<pkg> — skipped <pkg>` and
  tsc then fails to resolve it → update the `link(...)` calls in
  `scripts/typecheck.mjs` to pi's new layout.
- *Load check broke*: `npm run test:load` prints no `Usage:` line (pi's
  extension loading or print-mode command dispatch changed) → fix before
  anything else; nothing downstream is trustworthy.

**No CI.** There is deliberately no hosted CI (owner decision, 2026-11-27):
this battery is the entire automated gate, and it
runs *here*, right now. Do not "just add a workflow" mid-release.

## 3. Crash drills (optional, strongly recommended before a release)

```bash
bash test/scripts/crash-drill-process-group.sh   # kill -9 the WHOLE process group mid-task → recovery resumes it
bash test/scripts/crash-drill-conductor-only.sh  # kill -9 the CONDUCTOR only → orphan-kill path
```

These are the **only end-to-end proof** that crash recovery and the
orphan-kill path work; the no-LLM suites cannot cover them. They need a
**live local model server** (each self-preflights in ≤30s and exits
`FATAL: model server unreachable — start it before running the drill`).
They are **single-instance** (`flock` on `$BASE/.lock` + pgrep preflight —
`FATAL: another drill instance holds …` / `another drill conductor is
already running` → kill the other run). **The conductor-only drill's kill is gated to a fresh
pacing-sleep window**: if the worker raced ahead of the pacing sleeps you
get a `FATAL` telling you to re-run — just re-run; the drills write to
`/tmp/crash-drill-process-group` and `/tmp/crash-drill-conductor-only` and clean up their scratch repo state themselves.
Both drills finish unattended; expect minutes, not seconds. Pass = script
exits 0 with its final success line; anything else = not releasable
without investigation. (Documented, not captured here — no model server
in the pre-release environment.)

## 4. Pack audit

```bash
npm pack --dry-run
```

Expect `total files: 20` (~160 kB packed / ~485 kB unpacked — sizes drift
with doc edits, the
count and the list do not), and exactly:

```
.pi/delegation.example.json
.pi/extensions/delegation/{conductor,config,index,plan-store,prompts,review,transcript,types,ui,worker}.ts   (10 files)
AGENTS.md  CHANGELOG.md  CONDUCTING.md  DESIGN.md  LICENSE  README.md  RELEASING.md  SECURITY.md  package.json
```

Must **not** appear: `local/`, `test/`, `scripts/`, `biome.json`,
`tsconfig.json`, `package-lock.json`, `.pi/plan-review/`,
`node_modules/`. (`RELEASING.md` is in the list — the
tarball documents itself; if you count 19 without it, `files` in
`package.json` lost the entry.) Wrong count or a stray path → fix the
`files` allowlist in `package.json` and re-run. (The `pi` manifest key
points at `./.pi/extensions/delegation/index.ts`; that file must be in
the list — it is.)

Then prove the *packed artifact* loads, in a scratch HOME. **Never run
`pi install` against your real `$HOME`** — it would edit
`~/.pi/agent/settings.json` and leave the package installed. Snapshot the
real settings hash first so you can prove it stayed untouched:

```bash
sha256sum ~/.pi/agent/settings.json > /tmp/rel-settings.sha
BASE=$(mktemp -d /tmp/rel-XXXX) && npm pack >/dev/null && mkdir -p "$BASE/extract" && tar -xzf pi-delegation-0.1.0.tgz -C "$BASE/extract"
HOME=$(mktemp -d) pi install "$BASE/extract/package"
# expect: "Installed ..." and exit 0
HOME=$(mktemp -d) pi list
# expect a "User packages:" line ending in ".../extract/package"
```

⚠ Note each `HOME=$(mktemp -d)` above is a *different* HOME; for a real
check capture it once: `H=$(mktemp -d)` then `HOME=$H pi install …`,
`HOME=$H pi list`, `HOME=$H pi -p --thinking off "/delegation-test"`.
The load check from a scratch cwd:

```bash
cd /tmp && HOME=$H pi -p --thinking off "/delegation-test"
# expect: Usage: /delegation-test <mission> | /delegation-test --resume <planId>[:tN]
# (plus a harmless "Warning: No models available" — the scratch HOME has no model auth)
```

No Usage line → the `pi` manifest / `files` list is broken in the tarball;
do not publish. (This recipe has been run green: `pi install` →
`Installed`, `pi list` shows it, Usage line prints, double-load even
conflicts with `Tool "start_plan" conflicts with …` which proves the eight
tools registered.) Cleanup + proof your real HOME survived:

```bash
rm -rf "$BASE" /tmp/rel-*.tmp pi-delegation-0.1.0.tgz   # keep the tgz only if publishing from it at §7
sha256sum -c /tmp/rel-settings.sha
# expect: /home/<you>/.pi/agent/settings.json: OK
```

## 5. Version + CHANGELOG

Version is already `0.1.0` in `package.json` (first release). For any
release, set the digit per §11.

CHANGELOG: open `CHANGELOG.md`, change the heading

```
## 0.1.0 - Unreleased      →      ## 0.1.0 - 2026-11-XX     (today, ISO)
```

Keep the version digits byte-identical to `package.json` `version`: pi's
changelog parser (`dist/utils/changelog.js`) matches
`/##\s+\[?(\d+)\.(\d+)\.(\d+)\]?/` and looks up that exact version — the
trailing date is free text, a mismatched number silently hides the entry.
`pi.changelogPath` stays **unset** in `package.json` (pi's default is
root `CHANGELOG.md`, which is shipped).

## 6. Name check immediately before publish

```bash
npm view pi-delegation version
```

- `npm ERR! code E404 … 'pi-delegation@*' is not in this registry.` →
  still yours, proceed. (This was the state at runbook-writing time.)
- Prints a version → name taken/squatting since §1 → **STOP**; renaming is
  a `package.json`-only change (no code references the name), but it also
  invalidates this doc's README instructions — that's a decision, not a
  fix-forward.

## 7. Commit, tag, push — THEN publish

The working tree may be entirely uncommitted (dev-run convention:
workers never commit; AGENTS.md). The **human doing the release** makes
the release commit — you are authorized for exactly this one:

```bash
git status --short        # review every path; NOTHING here may be a runtime-behavior surprise vs. what the battery tested
git add -A && git commit -m "release v0.1.0"
git tag -a v0.1.0 -m "pi-delegation 0.1.0: first packaged release"   # -s to sign if you have a key
git push && git push --follow-tags    # or: git push --follow-tags (needs an upstream)
```

Expect: commit created, `v0.1.0` pushed (verify on the remote's tags
page). **Ordering is deliberate:** `git push --follow-tags` *before*
`npm publish` so the published artifact maps to an existing commit the
moment it exists in the registry. A publish whose tag doesn't exist is
untraceable and you can't retro-fix it cleanly (unpublish is a 24 h
window, then it's only a deprecate — §10).

Optionally pin what you publish: publish from the tarball you audited —
`npm publish ./pi-delegation-0.1.0.tgz` — instead of letting npm pack
again (same `files` list, same result; the tarball form just guarantees
byte-identity with §4).

**`npm publish` is irreversible-ish. Read §10 first. Last chance.**

```bash
npm publish
# expect: "npm notice … + pi-delegation@0.1.0" and exit 0
npm view pi-delegation@0.1.0 version
# expect: 0.1.0
npm view pi-delegation versions
# expect: [ '0.1.0' ]
```

`--provenance` is **not available today**: it needs a CI attestation
environment (OIDC identity from GitHub Actions), and this repo has no CI
(§2). If CI is ever added, switch to `npm publish --provenance` there
(the plan doc notes the tooling was built so the workflow is a thin
wrapper).

If publish fails: `ENEEDAUTH`/`E401` → §1 auth; `E409 Conflict` → that
version exists, bump per §11 (never republish a version); `EPACKAGE
INVALID`/tarball surprises → §4.

## 8. Post-publish smoke, clean HOME (needs a model server)

Never on your daily HOME; use a fresh one (or a fresh user):

```bash
H=$(mktemp -d); mkdir -p "$H/.pi/agent"
# copy ONLY your model config (models.json / auth) into "$H/.pi/agent/" —
# do NOT copy settings.json (that could re-install your dev paths).
HOME=$H pi install npm:pi-delegation
HOME=$H pi list                        # expect: "User packages:" line naming npm:pi-delegation
cd /tmp && mkdir rel-smoke && cd rel-smoke && git init -q -b main && git config user.email s@s && git config user.name s && echo x > README.md && git add -A && git commit -qm init
HOME=$H pi                             # from the scratch repo, NO "-e" flag
```

Inside pi, end-to-end, no flags: `start_plan(goal "Smoke", repo the
scratch dir, outlook ["smoke task"])` → expect the review-doc write and
widget `⏸ review pending`; **approve** via `/plan` key `a` (press twice)
or `/planreview approve` (headless); `dispatch_task` with a trivial
multi-step mission; watch the widget `⏳ … t1 running`, open `/plan` (the
overlay must render — review line, task pane, live view `l`); after `✓`,
`complete_plan` with a one-sentence summary → expect notification
`Plan … completed — ~/.pi/plans/<id>/final-report.md` (here: under the
scratch `$H`). Then:

```bash
ls "$H/.pi/plans/"*/        # expect: plan.json, plan.md, review doc, approved-doc.md,
#                                  tasks/…, artifacts/<tN>/, final-report.md
rm -rf "$H" /tmp/rel-smoke
```

Failure modes: no delegation tools → auto-discovery broke (pi packaging
regression; compare §4's `pi list`). `Tool "start_plan" conflicts with …`
→ you are inside *this checkout*: an installed package is a **copy** — a
different realpath than the project-local `.pi/extensions/delegation`, so
both load (AGENTS.md → "Extension loading is realpath-deduped"). That is
expected and harmless **outside** this
repo; in-repo, maintainers keep the **symlink** install
(`ln -s "$PWD/.pi/extensions/delegation" ~/.pi/agent/extensions/delegation`),
which realpath-dedupes. Package smokes belong in a scratch cwd + scratch
HOME, exactly as above.

## 9. Post-publish doc flip

Commit the docs (they were written pre-publish; now make them true):

- `README.md` Quickstart: replace the "not published yet / will be
  `pi install npm:pi-delegation`" wording with the real line:
  `pi install npm:pi-delegation` (try-once: `pi -e npm:pi-delegation`),
  keeping the symlink instructions as the *dev/in-repo* path and the
  package copy as the *user* path (the "Extension loading is realpath-deduped"
  note in `AGENTS.md`).
- `DESIGN.md` §13 first bullet ("Packaging / sharing"): update its status
  wording — it currently says the package is packaged but **nothing is
  published yet**, which is true until this step runs and false after it.
  It already points at `RELEASING.md` as the runbook of record; keep that
  pointer, do not re-expand it into a checklist here. (Do *not* pre-apply
  this: before a real publish the sentence is accurate and must stay.)
- `CHANGELOG.md` for the *next* release starts fresh with its own
  `## 0.2.0 - Unreleased`-style heading at the first entry after it.
- `AGENTS.md` "Install" section gains the one line: published users run
  `pi install npm:pi-delegation`; maintainers keep the symlink (already
  stated).

## 10. Rollback / yank

npm cannot truly delete a version after 24 h. Your tools:

```bash
npm unpublish pi-delegation@0.1.0              # ONLY within 24h of publish; removes it
npm deprecate pi-delegation@0.1.0 "broken: <why> — use <new>"   # after that: a warning on install
npm deprecate 'pi-delegation@<=0.1.0' "…"      # range form
git tag -d v0.1.0 && git push origin :refs/tags/v0.1.0          # move the tag ONLY if the artifact is gone
```

`deprecate` does **not** remove anything or break existing installs —
`npm i pi-delegation@0.1.0` still works, with a printed warning; the
`latest` tag is unaffected (bump + republish fixes forward, §11).
Deleting a pushed tag is a rewrite others may have fetched: only for the
yank-and-replace-with-no-installers case. Prefer deprecate + patch bump.

## 11. Next-release hygiene

- **Every release**: new CHANGELOG heading (`## x.y.z - YYYY-MM-DD`, §5),
  fresh `npm run check` (§2), pack audit (§4), tag **before** publish (§7),
  clean-HOME smoke (§8).
- **After every pi upgrade**: re-run `npm run check` — it *is* the
  compatibility test (§2); a pi version bump with a green battery may ship
  as a patch with a CHANGELOG note, red battery must be fixed first.
- **Semver digits** (0.x still — be conservative): **patch** `0.1.z` =
  bugfixes + anything that doesn't change tool names/args or `~/.pi/plans`
  state shapes. **Minor** `0.y.0` = new tools/params/config keys, or any
  change to the plan/task JSON on disk or the review-gate contract
  (existing plans must still load, else it's breaking). **Major** `1.0.0`
  = a breaking change to the tool surface or on-disk state. Rationale: we
  depend on pi's event/session shapes without a pin, so *we* break users
  through *their* pi upgrades — say so in the CHANGELOG.
- Lockfile: `package-lock.json` is intentionally **not** shipped (dev-only
  tooling; `npm ci` regenerates from it locally — contributors keep it in
  git, the tarball stays small).
