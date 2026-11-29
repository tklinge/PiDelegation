#!/usr/bin/env bash
# Conductor-only crash ("power failure") drill — what this drill does:
#   session 1 (conductor, plain backgrounded pi, NO setsid/timeout so $! is the
#     conductor's own pid) -> dispatch a multi-step task -> kill -9 the
#     CONDUCTOR only -> wait for the dead heartbeat to cross the 30s grace
#     window ->
#   session 2 (fresh pi process, SAME session file) -> startup recovery scan
#     marks t1 interrupted, backfills a partial report from the worker's own
#     transcript plus the git state, notifies, and the conductor resumes t1 with
#     resumeTaskId (after sanitizing the worker's session file) and completes the
#     plan.
#
# Which drill is which: this one kills the conductor ONLY, so the worker starts out
# ORPHANED and the executor's orphan-kill path is what runs; the sibling drill kills
# the whole process group, so there is no orphan to reap.
#
# Modeled on test/scripts/crash-drill-process-group.sh (same BASE/EXT/find_plan_dir
# scaffolding).
#
# Platform realities this drill must respect (observed empirically; they are properties
# of node and of pi's RPC mode, not of a particular release):
#   * a node child whose stdout is a pipe to its parent DIES of
#     EPIPE on its next stdout write once the parent is gone — an orphaned
#     worker survived only while stdout-silent (inside a paced sleep).
#   * RPC mode additionally exits on stdin EOF
#     (process.stdin.on("end", shutdown) in pi's rpc entry) — so the worker
#     now dies within ~1s of the conductor kill. A real power failure kills
#     both processes anyway, so a dead worker is the faithful simulation.
#     The live-orphan kill path (SIGTERM→5s→SIGKILL of a worker that is still
#     running when the conductor comes back) is therefore no longer exercisable in
#     this drill; what IS still verified is the rest of the recovery chain: stale-running
#     detection past the 30s grace window, interruption marking, the partial-report and
#     git-state backfills, and the resume. A2 asserts the current reality (worker dead)
#     instead of survival.
#   * pi sets process.title="pi", so /proc/<pid>/cmdline of a worker is just
#     "pi" — cmdline matching cannot identify the worker. It is identified by
#     its recorded pid (t1.pid) + comm + cwd(== repo). The /proc fd scan
#     for "tasks/t1/session.jsonl" is kept as the mission-specified evidence
#     (the worker holds that fd only transiently, between appends).
#
# Kill-window gate (why only the FIRST ~5s of a paced step): the conductor is
# killed ONLY while the worker is inside the fresh sleep of a paced step (sleep
# age <= SLEEP_FRESH_MAX_AGE, see sleep_fresh), so the crash lands mid-step
# (the partial report that gets backfilled is the last assistant text before the
# kill) and drill.txt has real history (>= 50 lines). A stale sleep or a
# raced-ahead worker means the crash shape is wrong, so the drill NEVER kills
# outside this window (it FATALs and tells you to re-run).
#
# Concurrency: DO NOT run two drills against the same BASE — a flock on
# $BASE/.lock plus a pgrep preflight (below) enforce single-instance per BASE.
set -u
set -o pipefail
BASE=/tmp/crash-drill-conductor-only
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
# How the extension is loaded here, and why it is NOT `-e <path>`: the drills run from a
# scratch repo, which sits INSIDE this checkout, so pi's upward project scan finds the
# project-scope extension too. `-e <dir>` AND `-e <dir>/index.ts` both collide with it —
# `Tool "start_plan" conflicts with …` (pi dedupes auto-discovered extensions by realpath
# but keys an `-e` entry differently from the scanned dir, so the two never collapse into
# one load; a user-scope global symlink collides the same way).
# So the drill loads it by DISCOVERY only — from the project scope that the upward scan
# guarantees — which is also the closest thing to how the extension really runs.
REPO=$BASE/repo
S1=$BASE/s1.jsonl
PLANS="$HOME/.pi/plans"
PACE=45   # seconds of pacing sleep inside each paced append step
t() { date '+%H:%M:%S'; }
log() { echo "[$(t)] $*"; }

MISSION_COMMON="Create drill.txt in the repo root by appending lines 1..300 using SIX bash commands of 50 lines each via seq: ranges 1-50, 51-100, 101-150, 151-200, 201-250, 251-300. CRITICAL pacing requirement (do not deviate): each of the six append commands must be a single bash command that begins with a pacing sleep, i.e. run exactly: sleep ${PACE}; seq 1 50 >> drill.txt  |  sleep ${PACE}; seq 51 100 >> drill.txt  |  sleep ${PACE}; seq 101 150 >> drill.txt  |  sleep ${PACE}; seq 151 200 >> drill.txt  |  sleep ${PACE}; seq 201 250 >> drill.txt  |  sleep ${PACE}; seq 251 300 >> drill.txt  (the sleep is part of the same command, simulating slow work). After EACH append, run \"wc -l drill.txt\" as a SEPARATE bash command and write a one-line progress note. If some appends were already completed before an interruption, do NOT redo them — continue with the missing ranges only. Acceptance: drill.txt contains exactly lines 1..300 in order, no duplicates."

PROMPT1='Use the delegation tools now. First call start_plan with goal "Conductor-only crash drill", repo "/tmp/crash-drill-conductor-only/repo" and outlook ["Long append drill"]. Then immediately call dispatch_task with title "Long append drill" and this exact mission: '"$MISSION_COMMON"' Do nothing else until the dispatched task finishes.'

PROMPT2='Your session was interrupted mid-plan (the harness crashed). First re-brief with plan_status. Then resume the interrupted task: call dispatch_task with resumeTaskId pointing at it and the SAME mission text: '"$MISSION_COMMON"' After it finishes, call complete_plan with a one-sentence summary.'

find_plan_dir() {
  python3 - <<'EOF'
import json, glob, os
cands = []
for d in glob.glob(os.path.expanduser('~/.pi/plans/*/')):
    pf = d + 'plan.json'
    if os.path.exists(pf):
        try:
            p = json.load(open(pf))
        except Exception:
            continue
        if p.get('goal') == 'Conductor-only crash drill':
            cands.append((p.get('updatedAt', 0), d))
if cands:
    cands.sort()
    print(cands[-1][1].rstrip('/'))
EOF
}

# Pids holding an fd whose readlink ends in "tasks/t1/session.jsonl"
# (mission-specified scan; transient, the worker opens/closes per append).
fd_holders() {
  python3 - <<'EOF'
import os, glob
want = "tasks/t1/session.jsonl"
skip = {str(os.getpid()), str(os.getppid()), os.environ.get("DRILL_PID", "")}
for f in glob.glob("/proc/[0-9]*/fd/*"):
    pid = f.split("/")[2]
    if pid in skip:
        continue
    try:
        if os.readlink(f).endswith(want):
            print(pid)
    except OSError:
        pass
EOF
}

# True when pid $1 is alive, is a pi process, and its cwd is the drill repo
# (the worker's identity: pid from t1.pid + comm + cwd; cmdline is
# useless because pi sets process.title="pi").
worker_pid_is_live() {
  python3 -c '
import os, sys
pid = sys.argv[1]; repo = sys.argv[2]
try:
    os.kill(int(pid), 0)
except Exception:
    sys.exit(1)
try:
    comm = open(f"/proc/{pid}/comm").read().strip()
    cwd = os.readlink(f"/proc/{pid}/cwd")
except OSError:
    sys.exit(1)
sys.exit(0 if (comm == "pi" and cwd == repo) else 1)
' "$1" "$REPO"
}

# True when $1 has a descendant process whose comm is "sleep" (the worker is
# inside a paced append step and therefore stdout-silent).
worker_sleeping() {
  python3 -c '
import os, sys
worker = sys.argv[1]
def ppid_of(pid):
    try:
        raw = open(f"/proc/{pid}/stat").read()
        return raw[raw.rfind(")") + 2:].split()[1]
    except Exception:
        return None
for pid in os.listdir("/proc"):
    if not pid.isdigit():
        continue
    try:
        if open(f"/proc/{pid}/comm").read().strip() != "sleep":
            continue
    except OSError:
        continue
    # walk ancestors up to 12 levels
    cur = pid
    for _ in range(12):
        if cur == worker:
            sys.exit(0)
        cur = ppid_of(cur)
        if not cur:
            break
sys.exit(1)
' "$1"
}

# True when $1 has a FRESH "sleep" descendant: a descendant whose comm is
# "sleep" (the worker is stdout-silent inside a paced step) whose age is <=
# $2 seconds (default 5). A fresh sleep guarantees enough stdout-silence
# remains that the orphan survives until session 2's recovery scan (A4).
sleep_fresh() {
  python3 -c '
import os, sys
worker = sys.argv[1]
try:
    threshold = float(sys.argv[2])
except Exception:
    threshold = 5.0
def ppid_of(pid):
    try:
        raw = open(f"/proc/{pid}/stat").read()
        return raw[raw.rfind(")") + 2:].split()[1]
    except Exception:
        return None
def age_sec(pid):
    # /proc/<pid>/stat field 22 = starttime (clock ticks since boot); after
    # stripping "pid (comm) " the remaining fields start at field 3, so
    # starttime is index 19.
    try:
        raw = open(f"/proc/{pid}/stat").read()
        starttime = int(raw[raw.rfind(")") + 2:].split()[19])
        uptime = float(open("/proc/uptime").read().split()[0])
    except Exception:
        return None
    clk = os.sysconf("SC_CLK_TCK")
    a = (uptime * clk - starttime) / clk
    return a if a >= 0 else None
best = None
for pid in os.listdir("/proc"):
    if not pid.isdigit():
        continue
    try:
        if open(f"/proc/{pid}/comm").read().strip() != "sleep":
            continue
    except OSError:
        continue
    # is $1 an ancestor of this sleep? walk up to 12 levels
    cur = pid
    is_desc = False
    for _ in range(12):
        if cur == worker:
            is_desc = True
            break
        cur = ppid_of(cur)
        if not cur:
            break
    if not is_desc:
        continue
    a = age_sec(pid)
    if a is not None and (best is None or a < best):
        best = a
if best is not None and best <= threshold:
    sys.exit(0)
sys.exit(1)
' "$1" "${2:-5}"
}

echo "=== conductor-only crash drill: $(date '+%F %T') ==="
export DRILL_PID=$$

# --- Concurrency guard: exactly one drill per BASE.
# The lock file lives at $BASE/.lock (NOT under $BASE/repo), so the Phase-0
# `rm -rf "$REPO"` below can never remove it out from under a live instance;
# we acquire the lock BEFORE any rm. mkdir -p is required because the lock file
# cannot be created in a directory that does not yet exist.
mkdir -p "$BASE"
exec 9>"$BASE/.lock"
flock -n 9 || { log "FATAL: another drill instance holds $BASE/.lock"; exit 1; }
# pgrep preflight: catch a live drill conductor (session-1 pi carries the
# --session $S1 = $BASE/s1.jsonl argument) even across a flock edge case.
STALE=$(pgrep -f "$BASE" 2>/dev/null | grep -vx "$$" || true)
if [ -n "$STALE" ]; then
  log "FATAL: another drill conductor is already running against $BASE (pid(s): $(echo $STALE | tr '\n' ' ')); kill it or point BASE elsewhere"
  exit 1
fi

# --- Preflight (<=30s): fail fast if a required tool is missing or the model
# server is down, so a server outage is diagnosed in ~30s instead of ~4 min
# mid-drill. --no-extensions keeps this a pure, side-effect-free server check
# (and avoids the -e <path> double-registration conflict described in AGENTS.md);
# the heavy phases below load it by project discovery (see the EXT note above).
log "preflight: checking tools (python3, git, pi) and a model-server round-trip"
for tool in python3 git pi; do
  command -v "$tool" >/dev/null 2>&1 || { log "FATAL: required tool '$tool' is not on PATH"; exit 1; }
done
timeout 25 pi -p --no-extensions --thinking off "Reply with exactly: ok" >/dev/null 2>&1 \
  || { log "FATAL: model server unreachable — start it before running the drill (see AGENTS.md 'Running the tests')"; exit 1; }
log "preflight: ok (tools present, model server round-trip succeeded)"

# --- Phase 0: fresh state so re-runs are clean (idempotent)
log "Phase 0: cleanup (prior 'Conductor-only crash drill' plans, session file, repo)"
python3 - <<'EOF'
import json, glob, os, shutil
for d in glob.glob(os.path.expanduser('~/.pi/plans/*/')):
    pf = d + 'plan.json'
    if os.path.exists(pf):
        try: p = json.load(open(pf))
        except Exception: continue
        if p.get('goal') == 'Conductor-only crash drill':
            shutil.rmtree(d); print('removed prior drill plan:', d)
EOF
rm -rf "$REPO"
rm -f "$S1" "$BASE"/s1.log "$BASE"/s2.log "$BASE"/worker-alive-after-kill.txt \
      "$BASE"/plan-after-kill.txt "$BASE"/plan-final.json \
      "$BASE"/procs-before-kill.txt "$BASE"/procs-after-s2.txt
mkdir -p "$REPO"
echo "# crash drill repo" > "$REPO/README.md"
# automated drill: no human to approve the plan review — disable the gate
mkdir -p "$REPO/.pi"
echo '{"reviewGate":"off"}' > "$REPO/.pi/delegation.json"
git -C "$REPO" init -q -b main
git -C "$REPO" -c user.name=drill -c user.email=drill@local add README.md
git -C "$REPO" -c user.name=drill -c user.email=drill@local commit -qm init
log "repo ready (git $(git -C "$REPO" rev-parse --short HEAD))"

# --- Phase 1: session 1 = plain backgrounded pi (NO setsid, NO timeout).
# $CPID is the conductor's own pid; the worker is its CHILD, so killing only
# $CPID orphans the worker. Never kill the process group.
log "Phase 1: launching session 1 (conductor, plain backgrounded pi)"
cd "$REPO"
# --thinking medium: the local model used for these drills (Qwen3.8-27B, temp 1.0) is
# unreliable at
# --thinking off for multi-step tool orchestration — it responds with generic chat
# instead of calling start_plan. The thinking
# level is not the variable under test — crash recovery is.
pi -p --thinking medium --session "$S1" "$PROMPT1" > "$BASE/s1.log" 2>&1 < /dev/null &
CPID=$!
log "conductor pid=$CPID"

PLAN_DIR=""
RUNNING_AT=""
deadline=$((SECONDS + 240))
while [ $SECONDS -lt $deadline ]; do
  PLAN_DIR=$(find_plan_dir)
  if [ -n "$PLAN_DIR" ] && python3 - "$PLAN_DIR" <<'EOF'
import json,sys
p=json.load(open(sys.argv[1]+'/plan.json'))
sys.exit(0 if any(t['status']=='running' for t in p['tasks']) else 1)
EOF
  then
    RUNNING_AT=$(t)
    break
  fi
  sleep 2
done
[ -n "$PLAN_DIR" ] && [ -n "$RUNNING_AT" ] || { log "FATAL: task never reached running"; cat "$BASE/s1.log" 2>/dev/null; exit 1; }
log "t1 running since $RUNNING_AT"

# --- A1 (early): the pid capture worked
python3 - "$PLAN_DIR" <<'EOF'
import json,sys
p=json.load(open(sys.argv[1]+'/plan.json'))
t1=[t for t in p['tasks'] if t['status']=='running'][0]
pid=t1.get('pid')
print(("PASS" if isinstance(pid,int) else "FAIL"), "A1 early: t1.pid =", pid,
      ("(int, starttime="+str(t1.get('pidStartTime'))+")" if isinstance(pid,int) else "(not an int)"))
EOF

WORKER_PID=$(python3 -c "import json,sys;p=json.load(open('$PLAN_DIR/plan.json'));print([t for t in p['tasks'] if t['status']=='running'][0].get('pid') or '')")
[ -n "$WORKER_PID" ] || { log "FATAL: no pid recorded on t1"; exit 1; }

# --- Wait for the kill window. The kill is allowed ONLY when ALL of:
#   (i)   step 1 is done (drill.txt >= 50 lines, so the worker has real
#         session history), AND
#   (ii)  a sleep descendant exists (the worker is stdout-silent inside a
#         paced step), AND
#   (iii) that sleep is FRESH (age <= SLEEP_FRESH_MAX_AGE, see sleep_fresh).
# A fresh sleep leaves ~40s of stdout-silence before the worker's next stdout
# write hits the dead pipe (EPIPE) and terminates it — which would flake A4
# (orphan-notify). We NEVER kill outside this window: on the deadline (or a
# raced-ahead worker) we FATAL and tell you to re-run the drill.
SLEEP_FRESH_MAX_AGE=5
KILL_WINDOW_DEADLINE=240
log "waiting for the kill window (step 1 done + fresh paced sleep <=${SLEEP_FRESH_MAX_AGE}s)..."
KILLED_IN_PACE=""
LINES=0
deadline=$((SECONDS + KILL_WINDOW_DEADLINE))
while [ $SECONDS -lt $deadline ]; do
  LINES=0
  [ -f "$REPO/drill.txt" ] && LINES=$(wc -l < "$REPO/drill.txt")
  if [ "$LINES" -ge 50 ] && sleep_fresh "$WORKER_PID" "$SLEEP_FRESH_MAX_AGE"; then
    KILLED_IN_PACE=1
    break
  fi
  if [ "$LINES" -ge 250 ]; then
    log "FATAL: worker raced ahead (drill.txt already $LINES lines) — no safe kill window; re-run the drill"
    exit 1
  fi
  sleep 2
done
if [ -z "$KILLED_IN_PACE" ]; then
  if worker_sleeping "$WORKER_PID"; then
    log "FATAL: a sleep descendant existed but was >${SLEEP_FRESH_MAX_AGE}s old (stale) — no safe kill window; re-run the drill"
  else
    log "FATAL: worker never entered a fresh paced step (drill.txt=$LINES lines) — no safe kill window; re-run the drill"
  fi
  exit 1
fi

# Evidence: process tree + worker + fd holders BEFORE the kill
{ echo "--- ps -eo pid,ppid,pgid,comm (conductor=$CPID worker=$WORKER_PID) ---"
  ps -eo pid,ppid,pgid,comm | awk -v c="$CPID" -v w="$WORKER_PID" '$1==c || $2==c || $1==w || $2==w'
  echo "--- procs holding tasks/t1/session.jsonl open (fd scan) ---"
  H=$(fd_holders)
  if [ -n "$H" ]; then echo "$H"; else echo "(none at this instant)"; fi
  echo "--- worker liveness (pid+comm+cwd) ---"
  worker_pid_is_live "$WORKER_PID" && echo "worker $WORKER_PID live (pi, cwd=$REPO)" || echo "worker $WORKER_PID NOT live"
} > "$BASE/procs-before-kill.txt" 2>&1
cat "$BASE/procs-before-kill.txt"

# --- Phase 1b: induce the crash: kill -9 the CONDUCTOR only
KILL_AT=$(t)
log "killing conductor pid=$CPID with SIGKILL"
kill -9 "$CPID" 2>/dev/null
sleep 1

# --- A2: worker liveness right after the conductor kill.
# Observed on the pi in use (there is no version pin): the worker exits on stdin EOF,
# so it died with the conductor. PASS = dead (a real power failure kills both
# processes anyway).
# This is an observation, not a contract — re-verify after a pi upgrade; a pi
# that keeps the worker alive lands in the WARN branch and the drill still
# proceeds (the recovery scan is what must reap it).
WORKER_ALIVE=0
if [ -n "$(fd_holders)" ]; then
  WORKER_ALIVE=1
elif worker_pid_is_live "$WORKER_PID"; then
  WORKER_ALIVE=1
fi
echo "$WORKER_ALIVE" > "$BASE/worker-alive-after-kill.txt"
if [ "$WORKER_ALIVE" = "0" ]; then
  log "PASS A2: worker $WORKER_PID exited with the conductor (stdin-EOF shutdown)"
else
  log "WARN A2: worker $WORKER_PID still live after kill -9 (the pi in use exits it on stdin EOF — re-verify this expectation after a pi upgrade)"
fi

# --- Phase 2: disk state immediately after the crash
log "Phase 2: disk state after kill"
python3 - "$PLAN_DIR" > "$BASE/plan-after-kill.txt" <<'EOF'
import json,sys
p=json.load(open(sys.argv[1]+'/plan.json'))
print('plan status:', p['status'])
for t in p['tasks']:
    print(t['id'], t['status'], 'pid=', t.get('pid'), t.get('sessionPath',''))
EOF
cat "$BASE/plan-after-kill.txt"
grep -q "t1 running" "$BASE/plan-after-kill.txt" || { log "FATAL: t1 not 'running' on disk after kill"; exit 1; }
WSESS=$(python3 -c "import json,sys;p=json.load(open('$PLAN_DIR/plan.json'));print([t for t in p['tasks'] if t['id']=='t1'][0]['sessionPath'])")
log "worker session file: $WSESS ($(wc -l < "$WSESS") entries)"

# --- Phase 3: wait for the dead conductor's heartbeat to cross the 30s grace
# window (spec: ~35s + its age, clamped 0..60), then launch session 2 (fresh
# pi, SAME session file) whose session_start recovery scan must KILL the
# orphan. The orphan stays alive this long only while its paced sleep runs —
# hence the kill window above.
HB=$(python3 -c "import json;p=json.load(open('$PLAN_DIR/plan.json'));print([t for t in p['tasks'] if t['id']=='t1'][0].get('heartbeatAt',''))")
if [ -n "$HB" ]; then
  HBS=$(date -d "$HB" +%s)
  WAIT=$(( 35 + HBS - $(date +%s) ))
  [ "$WAIT" -lt 0 ] && WAIT=0
  [ "$WAIT" -gt 60 ] && WAIT=60
  log "waiting for the dead heartbeat to cross the 30s grace window (spec wait ${WAIT}s; polling, early exit at 31s age)"
  wdeadline=$((SECONDS + WAIT + 15))
  WORKER_GONE_NOTED=0
  while [ $SECONDS -lt $wdeadline ]; do
    AGE=$(( $(date +%s) - HBS ))
    [ "$AGE" -ge 31 ] && break
    # The worker already exited with the conductor (stdin-EOF shutdown,
    # observed on the pi in use — re-verify after a pi upgrade) — EXPECTED there.
    # The scan still only marks t1
    # once the heartbeat crosses the 30s grace window, so keep waiting
    # regardless; never break early (early launch = fresh heartbeat = scan
    # skips the task = every downstream assertion fails).
    if [ "$WORKER_GONE_NOTED" = "0" ] && [ -n "${WORKER_PID:-}" ] && ! kill -0 "$WORKER_PID" 2>/dev/null; then
      log "note: worker $WORKER_PID exited with the conductor (expected where stdin EOF stops it) — still waiting for the 30s grace window"
      WORKER_GONE_NOTED=1
    fi
    sleep 2
  done
  log "heartbeat age at session-2 launch: $(( $(date +%s) - HBS ))s"
fi

log "Phase 3: launching session 2 (fresh pi process, same session file)"
cd "$REPO"
pi -p --thinking medium --session "$S1" "$PROMPT2" > "$BASE/s2.log" 2>&1 < /dev/null
S2_RC=$?
log "session 2 exited rc=$S2_RC"

deadline=$((SECONDS + 180))
until python3 -c "import json,sys;sys.exit(0 if json.load(open('$PLAN_DIR/plan.json'))['status']=='complete' else 1)" 2>/dev/null; do
  [ $SECONDS -lt $deadline ] || break
  sleep 3
done

# Evidence: process snapshot AFTER session 2 (worker must be gone)
{ echo "--- procs holding tasks/t1/session.jsonl open (fd scan) ---"
  H=$(fd_holders)
  if [ -n "$H" ]; then echo "$H"; echo "SURVIVOR FOUND"; else echo "(none)"; fi
  echo "--- pi processes with cwd=$REPO ---"
  python3 - "$REPO" <<'EOF'
import os, sys
repo, me, pp = sys.argv[1], str(os.getpid()), str(os.getppid())
for pid in os.listdir("/proc"):
    if not pid.isdigit() or pid in (me, pp, os.environ.get("DRILL_PID", "")):
        continue
    try:
        if open(f"/proc/{pid}/comm").read().strip() == "pi" and os.readlink(f"/proc/{pid}/cwd") == repo:
            print(pid)
    except OSError:
        pass
EOF
  echo "(none) [if empty]"
  echo "--- tail of s2.log ---"
  tail -5 "$BASE/s2.log" 2>/dev/null
} > "$BASE/procs-after-s2.txt" 2>&1
cat "$BASE/procs-after-s2.txt"

# --- Phase 4: final assertions A1–A7
log "Phase 4: assertions"
cp "$PLAN_DIR/plan.json" "$BASE/plan-final.json"
python3 - "$PLAN_DIR" "$REPO/drill.txt" "$BASE/s2.log" "$WSESS" "$BASE/worker-alive-after-kill.txt" <<'EOF'
import json, os, sys, glob
plan_dir, drill, s2log, wsess, alive_file = sys.argv[1:6]
p = json.load(open(plan_dir + '/plan.json'))
tasks = {t['id']: t for t in p['tasks']}
t1, t2 = tasks.get('t1'), tasks.get('t2')
fails = 0

def check(name, ok, detail=""):
    global fails
    print(("PASS" if ok else "FAIL"), name, ("— " + detail if detail else ""))
    if not ok:
        fails += 1

# A1: the recorded pid matches a live worker process
pid = t1.get('pid') if t1 else None
check("A1 pid-captured", isinstance(pid, int), f"t1.pid={pid!r} pidStartTime={t1.get('pidStartTime') if t1 else None!r}")

# A2: worker exited WITH the conductor kill (stdin-EOF shutdown — the platform
# reality this drill assumes; a real power failure kills both processes anyway)
try:
    alive = open(alive_file).read().strip() == "1"
except Exception:
    alive = None
check("A2 worker-dead-with-conductor", alive is False, f"worker-alive-after-kill.txt={alive!r} (None = file missing)")

# A3: the orphan is gone after session 2 (no fd holder, no pi in the repo)
def leftovers():
    want = "tasks/t1/session.jsonl"
    repo = os.path.dirname(sys.argv[2])  # drill repo = dir of drill.txt
    me, pp = str(os.getpid()), str(os.getppid())
    skip = {me, pp, os.environ.get("DRILL_PID", "")}
    out = []
    for f in glob.glob("/proc/[0-9]*/fd/*"):
        pid = f.split("/")[2]
        if pid in skip:
            continue
        try:
            if os.readlink(f).endswith(want):
                out.append(("fd", pid))
        except OSError:
            pass
    for pid in os.listdir("/proc"):
        if not pid.isdigit() or pid in skip:
            continue
        try:
            if open(f"/proc/{pid}/comm").read().strip() == "pi" and os.readlink(f"/proc/{pid}/cwd") == repo:
                out.append(("pi-in-repo", pid))
        except OSError:
            pass
    return out
left = leftovers()
check("A3 no-worker-leftovers", not left, f"leftovers={left}" if left else "no process references the worker (fd or pi-in-repo)")

# A4: recovery-scan notification in session 2 (interrupted marking; on pi
# 0.85.x no live orphan survives the conductor, so no "killed ..." clause is
# expected there — a newer pi that keeps the worker alive SHOULD produce one,
# which is a finding about pi, not a drill bug)
try:
    s2 = open(s2log).read()
except Exception:
    s2 = ""
m = [l for l in s2.splitlines() if "Recovery: marked stale running tasks interrupted" in l and "1 interrupted task(s)" in l]
check("A4 recovery-notify", bool(m), (m[0].strip() if m else f"NOT FOUND in s2.log ({len(s2)} bytes)"))

# A5: partial-report backfill from the worker's own transcript
rp = (t1.get('reportPath') if t1 else None) or os.path.join(plan_dir, "tasks/t1/report.md")
r5, r5d = False, "t1 missing"
if t1:
    rep_ok = os.path.exists(rp) and "recovered on restart" in open(rp).read()
    dig = (t1.get('digest') or "").strip()
    r5 = t1['status'] == "interrupted" and rep_ok and bool(dig)
    r5d = f"status={t1['status']!r} report={rp} exists={os.path.exists(rp)} digest_empty={not dig}"
check("A5 partial-report-backfill", r5, r5d)

# A6: git-state backfill
post_sha = t1.get('postSha') if t1 else None
dirty = t1.get('dirtyAfter') if t1 else None
changed = t1.get('changedFiles') if t1 else None
r6 = isinstance(post_sha, str) and bool(post_sha) and (dirty is True or (isinstance(changed, list) and len(changed) > 0))
check("A6 git-backfill", r6, f"postSha={post_sha!r} dirtyAfter={dirty!r} changedFiles={changed!r}")

# A7: resume without redo, clean files
lines = []
if os.path.exists(drill):
    lines = open(drill).read().splitlines()
drill_ok = lines == [str(i) for i in range(1, 301)]
sess_same = bool(t1 and t2 and t1.get('sessionPath') == t2.get('sessionPath'))
last_ok, last_d = False, "session file missing"
if os.path.exists(wsess):
    nonempty = [l for l in open(wsess).read().splitlines() if l.strip()]
    if nonempty:
        try:
            json.loads(nonempty[-1])
            last_ok = True
            last_d = f"{len(nonempty)} entries, last line is JSON"
        except Exception as e:
            last_d = f"last line not JSON: {e}: {nonempty[-1][:120]!r}"
    else:
        last_d = "session file empty"
check("A7 resume-no-redo-and-clean",
      p['status'] == "complete" and sess_same and drill_ok and last_ok,
      f"plan={p['status']!r} t2_session==t1_session={sess_same} drill_lines={len(lines)} exact_1..300={drill_ok} {last_d}")

sys.exit(1 if fails else 0)
EOF
ASSERT_RC=$?

if [ $ASSERT_RC -eq 0 ]; then
  echo "=== conductor-only crash drill: ALL PASS ==="
else
  echo "=== conductor-only crash drill FAILED ==="
  echo "plan dir: $PLAN_DIR ; artifacts under $BASE/"
  exit 1
fi
log "drill finished: $(date '+%F %T') (plan dir: $PLAN_DIR)"
