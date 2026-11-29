#!/usr/bin/env bash
# Whole-process-group crash-recovery drill (DESIGN.md §5.4) — what this drill does:
#   session 1 (conductor, pinned session file) -> kill -9 the WHOLE process group mid-task
#   -> session 2 (fresh pi process, SAME session file) -> recovery scan + plan_status
#      -> dispatch_task resumeTaskId=t1 -> complete_plan
# Second half — NEGATIVE case: a FRESH second pi window starting while t1 is live must NOT
# stamp it interrupted (heartbeat liveness).
# Session 2 starts only after the dead heartbeat crosses the 30s grace window.
#
# Which drill is which: this one kills the conductor AND its worker (whole group), so
# recovery starts from an interrupted worker; the sibling drill kills the conductor only
# and exercises the orphaned-worker path.
#
# Concurrency: DO NOT run two drills against the same BASE — a flock on
# $BASE/.lock plus a pgrep preflight (below) enforce single-instance per BASE.
set -u
set -o pipefail
BASE=/tmp/crash-drill-process-group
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
t() { date '+%H:%M:%S'; }
log() { echo "[$(t)] $*"; }

PROMPT1='Use the delegation tools now. First call start_plan with goal "Process-group crash drill", repo "/tmp/crash-drill-process-group/repo" and outlook ["Long append drill"]. Then immediately call dispatch_task with title "Long append drill" and mission: Create drill.txt in the repo root by appending lines 1..400 using EIGHT bash commands of 50 lines each (seq). After EACH append run "wc -l drill.txt" as a separate bash command. Report when done. Do nothing else until the dispatched task finishes.'

PROMPT2='Your session was interrupted mid-plan. Re-brief with plan_status first. Then resume the interrupted task: call dispatch_task with resumeTaskId pointing at it and the same mission text (Create drill.txt in the repo root by appending lines 1..400 using EIGHT bash commands of 50 lines each (seq), with a separate wc -l check after each append). After it finishes, call complete_plan with a one-sentence summary.'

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
        if p.get('goal') == 'Process-group crash drill':
            cands.append((p.get('updatedAt', 0), d))
if cands:
    cands.sort()
    print(cands[-1][1].rstrip('/'))
EOF
}

echo "=== whole-process-group crash-recovery drill: $(date '+%F %T') ==="

# --- Concurrency guard: exactly one drill per BASE.
# The lock file lives at $BASE/.lock (NOT under $BASE/repo), so the Phase-0
# `rm -f "$REPO/drill.txt"` below can never remove it out from under a live
# instance; we acquire the lock BEFORE any rm. mkdir -p is required because the
# lock file cannot be created in a directory that does not yet exist.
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

# --- Phase 0: remove prior drill plans (goal 'Process-group crash drill') so id is unambiguous
python3 - <<'EOF'
import json, glob, os, shutil
for d in glob.glob(os.path.expanduser('~/.pi/plans/*/')):
    pf = d + 'plan.json'
    if os.path.exists(pf):
        try: p = json.load(open(pf))
        except Exception: continue
        if p.get('goal') == 'Process-group crash drill':
            shutil.rmtree(d); print('removed prior drill plan:', d)
EOF
rm -f "$S1"
rm -f "$REPO/drill.txt"
mkdir -p "$BASE" "$REPO"
# automated drill: no human to approve the plan review — disable the gate
mkdir -p "$REPO/.pi"
echo '{"reviewGate":"off"}' > "$REPO/.pi/delegation.json"

# --- Phase 1: session 1, conductor in its own process group
log "Phase 1: launching session 1 (conductor)"
cd "$REPO"
setsid timeout 600 pi -p --thinking medium --session "$S1" "$PROMPT1" \
    > "$BASE/s1.log" 2>&1 < /dev/null &
CPID=$!
sleep 2
PGID=$(ps -o pgid= -p "$CPID" 2>/dev/null | tr -d ' ')
log "conductor pid=$CPID pgid=$PGID"

PLAN_DIR=""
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
[ -n "$PLAN_DIR" ] && [ -n "${RUNNING_AT:-}" ] || { log "FATAL: task never reached running"; cat "$BASE/s1.log"; exit 1; }
log "t1 running since $RUNNING_AT; letting worker accrue ~15s of session history"
sleep 15

# Evidence: full process group before the kill — the worker is a child of the
# conductor within this group, so a plain kill -9 of the conductor's pid would
# ORPHAN the worker; hence we kill the whole group.
{ echo "--- ps -eo pid,ppid,pgid,comm (pgid=$PGID) ---"
  ps -eo pid,ppid,pgid,comm | awk -v g="$PGID" '$3==g' || true
  echo "--- procs holding the worker session file open ---"
  for f in /proc/[0-9]*/fd/*; do
    d=$(readlink "$f" 2>/dev/null) || continue
    case "$d" in *"tasks/t1/session.jsonl"*)
      wpid=$(echo "$f" | cut -d/ -f3)
      ps -o pid,ppid,pgid,comm -p "$wpid";;
    esac
  done
} > "$BASE/procs-before-kill.txt" 2>&1
cat "$BASE/procs-before-kill.txt"

# --- Phase 1b (NEGATIVE case): a FRESH second pi window starting
# while t1 is live must NOT stamp it interrupted (heartbeat liveness)
log "Phase 1b: negative case — quick load check from a fresh pi window while t1 is live"
LC_LOG="$BASE/loadcheck-neg.log"
cd "$REPO"
timeout 180 pi -p --thinking off "/delegation-test" > "$LC_LOG" 2>&1
grep -q "Usage: /delegation-test" "$LC_LOG" || { log "FATAL: load check did not print usage"; cat "$LC_LOG"; exit 1; }
grep -q "Recovery: marked stale" "$LC_LOG" && { log "FATAL: live window fired a Recovery line"; cat "$LC_LOG"; exit 1; }
python3 - "$PLAN_DIR" <<'EOF'
import json, sys
p = json.load(open(sys.argv[1] + '/plan.json'))
t = p['tasks'][0]
assert t['status'] == 'running', f"FATAL: t1 false-stamped {t['status']} by live load check"
print("PASS negative: t1 still 'running' after live load check (heartbeat", t.get('heartbeatAt'), ")")
EOF
[ $? -eq 0 ] || { log "FATAL: negative case failed"; exit 1; }

log "killing process group -$PGID with SIGKILL (conductor + worker)"
KILL_AT=$(t)
kill -9 -- "-$PGID" 2>/dev/null
sleep 2

# Assert: no process of that group remains; no pi process holds a drill session file open.
# (The drill script's own fds on its log files are excluded via $$ / $PPID and the
# specific session-file patterns.)
LEFT=$(ps -eo pgid=,pid= -ax | awk -v g="$PGID" '$1==g && $2!=1 && $2!=0 {c++} END{print c+0}')
HOLDERS=$(for f in /proc/[0-9]*/fd/*; do
  d=$(readlink "$f" 2>/dev/null) || continue
  case "$d" in *"crash-drill-process-group/s1.jsonl"*|*"crash-drill-process-group/repo"*|*"tasks/t1/session.jsonl"*)
    pid=$(echo "$f" | cut -d/ -f3)
    [ "$pid" = "$$" ] && continue
    [ "$pid" = "$PPID" ] && continue
    echo "$f -> $d";;
  esac
done)
log "processes left in pgid $PGID: $LEFT ; foreign fds on drill session files: $(echo -n "$HOLDERS" | grep -c .)"
[ "$LEFT" = "0" ] && [ -z "$HOLDERS" ] || { log "FATAL: survivors after kill"; echo "$HOLDERS"; ps -eo pid,pgid,comm | awk '$2=="'$PGID""; exit 1; }

# --- Phase 2: disk state immediately after the crash
log "Phase 2: disk state after kill"
python3 - "$PLAN_DIR" > "$BASE/plan-after-kill.txt" <<'EOF'
import json,sys
p=json.load(open(sys.argv[1]+'/plan.json'))
print('plan status:', p['status'])
for t in p['tasks']:
    print(t['id'], t['status'], t.get('sessionPath',''))
EOF
cat "$BASE/plan-after-kill.txt"
grep -q "t1 running" "$BASE/plan-after-kill.txt" || { log "FATAL: t1 not 'running' on disk after kill"; exit 1; }
WSESS=$(python3 -c "import json,sys;p=json.load(open('$PLAN_DIR/plan.json'));print(p['tasks'][0]['sessionPath'])")
log "worker session file: $WSESS ($(wc -l < "$WSESS") entries)"

# --- Phase 3: session 2 = fresh pi process, SAME session file
log "Phase 3: launching session 2 (fresh pi process, same session file)"
# The dead executor's heartbeat must cross the 30s grace window before session 2
# starts (last beat is <=10s old at kill time); session 2 comes up as a user
# "coming back" ~35s after the crash
HB=$(python3 -c "import json;p=json.load(open('$PLAN_DIR/plan.json'));print(p['tasks'][0].get('heartbeatAt',''))")
if [ -n "$HB" ]; then
  HBS=$(date -d "$HB" +%s)
  WAIT=$(( 35 + HBS - $(date +%s) ))
  [ "$WAIT" -lt 0 ] && WAIT=0
  [ "$WAIT" -gt 60 ] && WAIT=60
  log "waiting ${WAIT}s for the dead heartbeat to cross the 30s grace window"
  sleep "$WAIT"
fi
cd "$REPO"
timeout 600 pi -p --thinking medium --session "$S1" "$PROMPT2" \
    > "$BASE/s2.log" 2>&1 < /dev/null
S2_RC=$?
log "session 2 exited rc=$S2_RC"

# Wait for completion (pi -p may still exit before final flush; poll a bit)
deadline=$((SECONDS + 120))
until python3 -c "import json,sys;sys.exit(0 if json.load(open('$PLAN_DIR/plan.json'))['status']=='complete' else 1)" 2>/dev/null; do
  [ $SECONDS -lt $deadline ] || break
  sleep 3
done

# --- Phase 4: assertions
log "Phase 4: assertions"
python3 - "$PLAN_DIR" "$REPO/drill.txt" "$BASE/s2.log" <<'EOF'
import json, os, re, sys
plan_dir, drill, s2log = sys.argv[1], sys.argv[2], sys.argv[3]
p = json.load(open(plan_dir + '/plan.json'))
tasks = {t['id']: t for t in p['tasks']}

def check(name, ok, detail=""):
    print(("PASS" if ok else "FAIL"), name, ("— " + detail if detail else ""))

check("a. plan.json final status == complete", p['status'] == 'complete', p['status'])
t1, t2 = tasks.get('t1'), tasks.get('t2')
check("b. t1 interrupted / t2 done",
      t1 and t2 and t1['status'] == 'interrupted' and t2['status'] == 'done',
      f"t1={t1['status'] if t1 else 'MISSING'} t2={t2['status'] if t2 else 'MISSING'}")
check("c. session continuity (t2.sessionPath == t1.sessionPath)",
      t1 and t2 and t1.get('sessionPath') == t2.get('sessionPath'),
      f"t1={t1.get('sessionPath') if t1 else None}\nt2={t2.get('sessionPath') if t2 else None}")
ok, detail = False, "drill.txt missing"
if os.path.exists(drill):
    lines = open(drill).read().split()
    ok = (len(lines) == 400 and lines == [str(i) for i in range(1, 401)])
    detail = f"lines={len(lines)}, exact 1..400 seq: {lines == [str(i) for i in range(1,401)] if len(lines) else 'n/a'}"
check("d. drill.txt == exactly 1..400, no duplicates, no redo", ok, detail)
check("e. final-report.md exists", os.path.exists(plan_dir + '/final-report.md'))
try:
    out = open(s2log).read()
except Exception:
    out = ""
m = [l for l in out.splitlines() if 'Recovery: marked stale running tasks interrupted' in l]
print(("PASS" if m else "FAIL"), "f. recovery-scan notify line in session 2 stdout", "—", (m[0] if m else "NOT FOUND"))
EOF

log "drill finished: $(date '+%F %T')"
cp "$PLAN_DIR/plan.json" "$BASE/plan-final.json"
echo "plan dir: $PLAN_DIR"
