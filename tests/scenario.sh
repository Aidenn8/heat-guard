#!/bin/bash
# End-to-end check of the guard with throwaway busy loops (`yes`). It never touches real
# projects: it uses its own HEAT_HOME and a scratch project folder, and cleans up after itself.
# Levels are forced by moving the battery limits around the Mac's real battery temperature.
set -u
HEAT="$(cd "$(dirname "$0")/.." && pwd)/build/heat"
T="$(mktemp -d "${TMPDIR:-/tmp}/heat-test.XXXXXX")"
export HEAT_HOME="$T/home"
PROJ="$T/proj"
OUT="$T/outside"
AGENTBIN="$T/agentbin"
mkdir -p "$HEAT_HOME" "$PROJ" "$OUT" "$AGENTBIN"
touch "$T/started"
PIDS=()
DAEMON=""
D2=""
fails=0

descendants() { local c; for c in $(pgrep -P "$1"); do echo "$c"; descendants "$c"; done; }

# Crash reports macOS writes for processes this script ran (pids in CRASH_PIDS), newer than its start.
CRASH_PIDS=()
REPORTS="$HOME/Library/Logs/DiagnosticReports"
reports_of() { local f p; for f in $(find "$REPORTS" -maxdepth 1 -name '*.ips' -newer "$T/started" 2>/dev/null); do
  for p in "$@"; do grep -qs "\"pid\" : $p," "$f" && echo "$f"; done; done; }

cleanup() {
  [ ${#CRASH_PIDS[@]} -gt 0 ] && for f in $(reports_of "${CRASH_PIDS[@]}"); do rm -f "$f"; done
  [ -n "$DAEMON" ] && { kill -CONT "$DAEMON" 2>/dev/null; kill -9 "$DAEMON" 2>/dev/null; }
  # The second guard of the lock test: only while it hasn't reported its exit (its pid could be reused after).
  [ -n "$D2" ] && [ ! -s "$T/lock.rc" ] && PIDS+=("$D2")
  # Collect the whole tree first (e.g. the `sleep` feeding the terminal job): once a parent dies,
  # its children move to launchd and can no longer be found this way.
  local all=() p
  for p in ${PIDS[@]+"${PIDS[@]}"}; do [ -n "$p" ] && all+=("$p" $(descendants "$p")); done
  for p in ${all[@]+"${all[@]}"}; do kill -CONT "$p" 2>/dev/null; kill -9 "$p" 2>/dev/null; done
  chmod -R u+w "$T" 2>/dev/null
  rm -rf "$T"
}
trap cleanup EXIT

# config EASE PAUSE CALM [INTERVAL]: battery limits in °C (the battery sits near 31 °C).
# The test's own protected program lives in $AGENTBIN.
config() {
  printf '{"roots":["%s"],"intervalSeconds":%s,"notify":false,"batteryEase":%s,"batteryPause":%s,"batteryCalm":%s,"protectPaths":["%s"]}\n' \
    "$PROJ" "${4:-2}" "$1" "$2" "$3" "$AGENTBIN" > "$HEAT_HOME/config.json"
}
level() { plutil -extract level raw -o - "$HEAT_HOME/state.json" 2>/dev/null; }
updated() { plutil -extract updated raw -o - "$HEAT_HOME/state.json" 2>/dev/null | cut -d. -f1; }
stat_of() { ps -o stat= -p "$1" 2>/dev/null | cut -c1; }
pri_of() { ps -o pri= -p "$1" 2>/dev/null | tr -d ' '; }
now_ms() { perl -MTime::HiRes=time -e 'printf "%d", time * 1000'; }
is_level() { [ "$(level)" = "$1" ]; }
is_frozen() { [ "$(stat_of "$1")" = "T" ]; }
is_running() { local s; s="$(stat_of "$1")"; [ -n "$s" ] && [ "$s" != "T" ]; }
is_eased() { [ "$(pri_of "$1")" = "4" ]; }
not_eased() { [ "$(pri_of "$1")" != "4" ]; }
alive() { ps -p "$1" >/dev/null 2>&1; }
held_has() { grep -q "\"pid\":$1," "$HEAT_HOME/held.json" 2>/dev/null; }
held_manual() { grep -q "\"manual\":true,\"name\":\"[^\"]*\",\"pid\":$1," "$HEAT_HOME/state.json" 2>/dev/null; }
old_format_holds() { ! grep -q '"manual"\|"wasBackground"' "$HEAT_HOME/held.json" && held_has "$1"; }
held_all_alive() { local p; for p in $(grep -o '"pid":[0-9]*' "$HEAT_HOME/held.json" | cut -d: -f2); do alive "$p" || return 1; done; }
stale_for() { local u; u="$(updated)"; [ -n "$u" ] && [ $(( $(date +%s) - u )) -gt "$1" ]; }
fresh() { local u; u="$(updated)"; [ -n "$u" ] && [ $(( $(date +%s) - u )) -le 3 ]; }
check() { # description, command...  (retries for up to 15 s)
  local d="$1"; shift
  for _ in $(seq 1 30); do if "$@"; then echo "  ok    $d"; return 0; fi; sleep 0.5; done
  echo "  FAIL  $d"; fails=$((fails + 1))
}
within() { # T0_MS SECONDS description command...  (must hold within SECONDS of T0)
  local t0="$1" limit="$2" d="$3"; shift 3
  while :; do
    if "$@"; then echo "  ok    $d"; return 0; fi
    [ $(( $(now_ms) - t0 )) -gt $(( limit * 1000 )) ] && break
    sleep 0.1
  done
  echo "  FAIL  $d"; fails=$((fails + 1))
}
never() { # SECONDS description command...  (the command must stay false the whole time)
  local n=$(( $1 * 4 )) d="$2"; shift 2
  for _ in $(seq 1 "$n"); do if "$@"; then echo "  FAIL  $d"; fails=$((fails + 1)); return 1; fi; sleep 0.25; done
  echo "  ok    $d"
}
start_daemon() { "$HEAT" daemon 2>>"$T/daemon.err" & DAEMON=$!; }
stop_daemon() { kill -TERM "$DAEMON"; wait "$DAEMON" 2>/dev/null; DAEMON=""; }
exited() { local s; s="$(stat_of "$1")"; [ -z "$s" ] || [ "$s" = "Z" ]; }   # gone, or a zombie not yet collected
exempt_has() { grep -q "\"$1:" "$HEAT_HOME/exempt.json" 2>/dev/null; }
held_any() { local p; for p in "$@"; do held_has "$p" && return 0; done; return 1; }
# Drop processes this script has collected (waited for) from PIDS: their pids may belong to someone else now.
reaped() {
  local keep=() p q
  for p in ${PIDS[@]+"${PIDS[@]}"}; do for q in "$@"; do [ "$p" = "$q" ] && continue 2; done; keep+=("$p"); done
  PIDS=(${keep[@]+"${keep[@]}"})
}
# Collect a child that has exited and set RC to its exit code ("running" if it hasn't exited). Not in $(...):
# a subshell can't wait for this script's children.
collect() { RC=running; if exited "$1"; then wait "$1" 2>/dev/null; RC=$?; reaped "$@"; fi; }
# Like a job started from an interactive shell: its own process group, Ctrl-C and Ctrl-\ handled normally.
# (A script's background jobs otherwise share its group and ignore both.)
OWN_GROUP='$SIG{INT} = $SIG{QUIT} = "DEFAULT"; setpgrp(0, 0); exec @ARGV or die "exec: $!\n"'
# Every state.json the guard writes must show each held process it lists as busy with the status its hold
# means (paused or slowed), not last check's. One line per held+busy process: "match PID" or "mismatch ...".
watch_states() {
  local last="" cur
  while :; do
    cur="$(cat "$HEAT_HOME/state.json" 2>/dev/null)"
    if [ -n "$cur" ] && [ "$cur" != "$last" ]; then
      last="$cur"
      printf '%s' "$cur" | perl -MJSON::PP -0777 -ne '
        my $s = eval { decode_json($_) } or exit;
        my %h = map { ($_->{pid} => $_) } @{ $s->{held} || [] };
        for my $b (@{ $s->{busy} || [] }) {
          my $h = $h{$b->{pid}} or next;
          my $want = $h->{frozen} ? "paused" : $h->{eased} ? "slowed" : "";
          next if $want eq "";
          my $got = $b->{status} // "none";
          print $got eq $want ? "match $b->{pid}\n" : "mismatch $b->{pid}: $got, held as $want\n";
        }' >> "$T/states.txt"
    fi
    sleep 0.1
  done
}

# The test's protected program: a busy loop built here, because copies of macOS's own programs
# are killed when run from another folder.
printf 'int main(void) { for (;;) {} }\n' > "$T/agent.c"
cc -O0 -o "$AGENTBIN/agent" "$T/agent.c" || { echo "could not build the test program"; exit 1; }

echo "Starting test processes"
(cd "$PROJ" && exec yes >/dev/null) & A=$!; PIDS+=("$A")          # project work
(cd "$OUT" && exec yes >/dev/null) & B=$!; PIDS+=("$B")           # outside the project folders
# C: a job typed into an interactive shell (zsh on a pseudo-terminal via `script`)
(cd "$PROJ" && { echo 'yes > /dev/null'; sleep 300; } | exec script -q /dev/null /bin/zsh -fi >/dev/null 2>&1) & S=$!
PIDS+=("$S")
# C2: the same, typed into bash started with an option that takes a file (as VS Code's terminal runs it)
printf 'PS1=\n' > "$T/init.sh"
(cd "$PROJ" && { echo 'yes > /dev/null'; sleep 300; } | exec script -q /dev/null /bin/bash --init-file "$T/init.sh" >/dev/null 2>&1) & S2=$!
PIDS+=("$S2")
# C3: bash reading its commands from a pipe (`... | bash -s`) in a terminal: not a shell anyone types into
(cd "$PROJ" && sleep 300 | exec script -q /dev/null /bin/sh -c 'printf "yes > /dev/null\ntrue\n" | exec /bin/bash -s' >/dev/null 2>&1) & S3=$!
PIDS+=("$S3")
# D: a job started with `heat run`, from outside the project folders
(cd "$OUT" && exec "$HEAT" run sh -c 'yes > /dev/null; true') 2>/dev/null & SUP=$!; PIDS+=("$SUP")
# P: a protected program (path listed in protectPaths), busy, started with `heat run`
(cd "$PROJ" && exec "$HEAT" run "$AGENTBIN/agent" >/dev/null 2>&1) & SUP2=$!; PIDS+=("$SUP2")
# F: a busy job started with `heat run` that ignores Ctrl-C, in its own process group
(cd "$OUT" && exec perl -e "$OWN_GROUP" "$HEAT" run perl -e '$SIG{INT} = "IGNORE"; 1 while 1' 2>/dev/null) & SUPF=$!
PIDS+=("$SUPF")
sleep 2
SCRIPT=$(pgrep -P "$S" script); ZSH=$(pgrep -P "$SCRIPT" zsh); C=$(pgrep -P "$ZSH" yes)
SCRIPT2=$(pgrep -P "$S2" script); BASH2=$(pgrep -P "$SCRIPT2" bash); C2=$(pgrep -P "$BASH2" yes)
SCRIPT3=$(pgrep -P "$S3" script); SH3=$(pgrep -P "$SCRIPT3" sh); BASH3=$(pgrep -P "$SH3" bash); C3=$(pgrep -P "$BASH3" yes)
SH=$(pgrep -P "$SUP"); D=$(pgrep -P "$SH" yes); P=$(pgrep -P "$SUP2"); F=$(pgrep -P "$SUPF")
PIDS+=("$SCRIPT" "$ZSH" "$C" "$SCRIPT2" "$BASH2" "$C2" "$SCRIPT3" "$SH3" "$BASH3" "$C3" "$SH" "$D" "$P" "$F")
if [ -z "$C" ] || [ -z "$C2" ] || [ -z "$C3" ] || [ -z "$D" ] || [ -z "$P" ] || [ -z "$F" ]; then echo "  could not find every test process; aborting"; exit 1; fi
echo "  A=$A (project)  B=$B (outside)  C=$C (terminal job)  D=$D (heat run, under $SUP)  P=$P (protected, heat run)"
echo "  F=$F (heat run, ignores Ctrl-C, under $SUPF)  C2=$C2 (terminal job in bash --init-file)  C3=$C3 (run by bash -s from a pipe)"

echo "Level 0: cool"
config 37 40 35
start_daemon
check "guard reports level 0" is_level 0
check "project loop A untouched" not_eased "$A"

echo "Manual control"
t0=$(now_ms); "$HEAT" pause "$A" >/dev/null
within "$t0" 2 "heat pause: A paused within 2 s" is_frozen "$A"
check "shown as paused by you" held_manual "$A"
sleep 2
check "a manual pause outlasts level 0 checks" is_frozen "$A"
t0=$(now_ms); "$HEAT" resume "$A" >/dev/null
within "$t0" 2 "heat resume: A running within 2 s" is_running "$A"
check "level stayed 0" is_level 0
t0=$(now_ms); "$HEAT" slow "$A" >/dev/null
within "$t0" 2 "heat slow: A on the low-power cores within 2 s" is_eased "$A"
check "shown as slowed by you" held_manual "$A"
sleep 2
check "a manual slow outlasts level 0 checks" is_eased "$A"
check "and A keeps running" is_running "$A"
t0=$(now_ms); "$HEAT" resume "$A" >/dev/null
within "$t0" 2 "heat resume: A back on all cores within 2 s" not_eased "$A"

watch_states & WATCH=$!; PIDS+=("$WATCH")

echo "Level 1: warm -> ease"
config 21 60 20
check "guard reports level 1" is_level 1
check "A moved to low-power cores" is_eased "$A"
check "C (terminal job) moved to low-power cores" is_eased "$C"
check "C2 (terminal job, bash --init-file) moved to low-power cores" is_eased "$C2"
check "D (heat run job) moved to low-power cores" is_eased "$D"
check "B (outside project folders) untouched" not_eased "$B"
check "A still running" is_running "$A"
# A pause the guard can't record (its folder is read-only for a moment) is refused, and must not turn
# A's automatic slow into a hold "by you" that would outlast the heat.
chmod a-w "$HEAT_HOME"
"$HEAT" pause "$A" >/dev/null 2>"$T/refused.err"; rc=$?
chmod u+w "$HEAT_HOME"
check "a pause that can't be recorded is refused" test "$rc" -ne 0
check "A keeps running" is_running "$A"
sleep 3
never 2 "A's automatic slow is not turned into a hold by you" held_manual "$A"
check "A still slowed" is_eased "$A"

echo "Level 2: hot -> pause"
config 21 25 20
check "guard reports level 2" is_level 2
check "A paused" is_frozen "$A"
check "D paused" is_frozen "$D"
check "heat run supervisor still running" is_running "$SUP"
check "C only slowed, not paused (would hijack the terminal)" is_running "$C"
never 3 "C2 (bash --init-file terminal) never paused either" is_frozen "$C2"
check "C3 (run by bash -s reading a pipe, in a terminal) paused like other project work" is_frozen "$C3"
kill -9 "$C2" "$C3" 2>/dev/null   # done with them: busy loops fewer
check "B still running" is_running "$B"
never 5 "protected program run with heat run never paused" is_frozen "$P"
check "and never slowed" not_eased "$P"
check "F (heat run job) paused" is_frozen "$F"
kill "$WATCH" 2>/dev/null; wait "$WATCH" 2>/dev/null; reaped "$WATCH"
check "state.json showed each held busy process as paused or slowed at once ($(grep -c '^match' "$T/states.txt" 2>/dev/null) seen)" \
  sh -c "grep -q '^match' '$T/states.txt' && ! grep -q '^mismatch' '$T/states.txt'"
grep '^mismatch' "$T/states.txt" 2>/dev/null | head -3 | sed 's/^/        /'

echo "A paused job whose supervisor just passed a signal on is woken by the guard too"
# As if a pause had crossed the supervisor's wake: its file says it passed a signal on just now, but the job
# is still paused. Within the 3 s that follow, the guard must wake it (and record it as running).
set_forward() { perl -MJSON::PP -MTime::HiRes=time -e '
  my ($f) = @ARGV; open my $h, "<", $f or exit 1; my $j = decode_json(do { local $/; <$h> }); close $h;
  $j->{lastForward} = time; (my $t = $f) =~ s{([^/]+)$}{.$1.tmp};
  open my $o, ">", $t or exit 1; print $o encode_json($j); close $o; rename $t, $f or exit 1' "$HEAT_HOME/jobs/$1.json"; }
check "F paused before the test" is_frozen "$F"
t0=$(now_ms); set_forward "$SUPF"
within "$t0" 3 "the guard wakes it within the 3 s window" is_running "$F"
check "F paused again once the 3 s are up" is_frozen "$F"

echo "heat run passes signals on, and the guard lets the job act on them"
t0=$(now_ms); kill -INT "$SUPF"
within "$t0" 1 "a paused job is woken when its supervisor gets Ctrl-C" is_running "$F"
never 2 "and not paused again within 3 s, so it can act on it" is_frozen "$F"
check "paused again once the 3 s are up (it ignored Ctrl-C)" is_frozen "$F"
t0=$(now_ms); kill -TERM "$SUPF"
within "$t0" 2 "TERM to the supervisor stops the paused job within 2 s" exited "$SUPF"
collect "$SUPF"; rc=$RC; exited "$F" && reaped "$F"
check "the supervisor exits with 143 (terminated)" test "$rc" = 143

echo "Resuming an automatic pause leaves the job alone, even after a restart"
(cd "$PROJ" && exec yes >/dev/null) & E=$!; PIDS+=("$E")
check "E (new project loop) paused by the guard" is_frozen "$E"
"$HEAT" resume "$E" >/dev/null
check "heat resume: E running" is_running "$E"
check "E is in exempt.json" exempt_has "$E"
never 4 "E stays running at level 2" is_frozen "$E"
check "A still paused" is_frozen "$A"
stop_daemon
start_daemon
check "restarted guard reports level 2" is_level 2
check "A paused again" is_frozen "$A"
never 4 "E still left alone after the restart" is_frozen "$E"
kill -9 "$E"; wait "$E" 2>/dev/null; reaped "$E"
check "exempt.json forgets E once it has exited" sh -c "! grep -qs '\"$E:' '$HEAT_HOME/exempt.json'"

echo "Churn: short busy jobs come and go in the project folder"
CHURN=()
# Each lives 4-6 s: long enough for two checks 2 s apart (a rate needs two samples) even when the Mac is
# busy, and still running while "some of them were held" is checked.
for i in $(seq 1 16); do
  (cd "$PROJ" && exec perl -e 'my $end = time + $ARGV[0]; 1 while time < $end' $(( i % 3 + 4 ))) & CHURN+=("$!")
  sleep 0.25
done
PIDS+=("${CHURN[@]}")
check "some of them were held" held_any "${CHURN[@]}"
sleep 2
for p in "${CHURN[@]}"; do kill -9 "$p" 2>/dev/null; wait "$p" 2>/dev/null; done
reaped "${CHURN[@]}"
check "guard still running" alive "$DAEMON"
check "held.json lists only live processes" held_all_alive
check "A still paused" is_frozen "$A"

echo "Excluding a name releases it"
"$HEAT" exclude yes >/dev/null
check "A resumed once 'yes' is excluded" is_running "$A"
check "A back on all cores" not_eased "$A"
check "D resumed too" is_running "$D"
"$HEAT" include yes >/dev/null
check "A paused again once included" is_frozen "$A"

echo "Snooze"
"$HEAT" snooze 99999999 >/dev/null
check "snooze is capped at 24 h" sh -c "[ \$(cut -d. -f1 '$HEAT_HOME/snooze-until') -le \$(( \$(date +%s) + 86405 )) ]"
check "snooze drops to level 0" is_level 0
check "A resumed" is_running "$A"
check "A back on all cores" not_eased "$A"
"$HEAT" snooze off >/dev/null
check "snooze off: back to level 2" is_level 2
check "A paused again" is_frozen "$A"
check "the end of the snooze is announced" grep -q "snooze ended" "$HEAT_HOME/events.log"

echo "Bad config while paused"
printf '{"roots":["%s"],"intervalSeconds":1e30,"notify":false,"batteryEase":21,"batteryPause":25,"batteryCalm":20,"protectPaths":["%s"]}\n' \
  "$PROJ" "$AGENTBIN" > "$HEAT_HOME/config.json"
sleep 5
check "guard still running after a 1e30 s interval" alive "$DAEMON"
check "A still paused" is_frozen "$A"
check "A still recorded in held.json" held_has "$A"
config 37 40 35
check "fixed config takes effect at once: level 0" is_level 0
check "A running" is_running "$A"

echo "Crash while paused"
config 21 25 20
check "level 2 again" is_level 2
check "A paused" is_frozen "$A"
kill -9 "$DAEMON"; wait "$DAEMON" 2>/dev/null
check "A stays paused while no guard runs" is_frozen "$A"
# Make the record look like one an older version wrote (no manual or wasBackground fields).
sed -i '' 's/,"manual":[a-z]*//g; s/,"wasBackground":[a-z]*//g' "$HEAT_HOME/held.json"
check "held.json now in the older format" old_format_holds "$A"
config 37 40 35
start_daemon
check "restarted guard releases A (from the older-format record)" is_running "$A"
check "restarted guard restores A's priority" not_eased "$A"
check "and reports level 0" is_level 0

echo "Cooling down step by step"
config 21 25 20
check "level 2 again" is_level 2
check "A paused" is_frozen "$A"
config 37 40 35
check "back to level 0 once cool" is_level 0
check "A running" is_running "$A"
check "A priority restored" not_eased "$A"
check "C priority restored" not_eased "$C"
check "D running" is_running "$D"

echo "heat status shows warnings, watts and P-core share"
printf '{"roots":["%s"],"intervalSeconds":2,"notify":false,"batteryEase":30,"batteryPause":25,"batteryCalm":35,"protectPaths":["%s"]}\n' \
  "$PROJ" "$AGENTBIN" > "$HEAT_HOME/config.json"
check "a config warning is printed" sh -c "'$HEAT' status | grep -q 'battery limits must satisfy'"
check "the busy list shows watts and P-core share" sh -c "'$HEAT' status | grep -q 'WATTS.*P-CORE'"
config 37 40 35

echo "Stale state but live guard (as after the Mac sleeps), and a second guard"
( "$HEAT" daemon 2>"$T/lock.err"; echo "$? $(now_ms)" > "$T/lock.rc" ) & D2=$!; d2t0=$(now_ms)
kill -STOP "$DAEMON"
check "state.json goes stale (older than 3 checks + 5 s)" stale_for 11
check "heat status does not say NOT RUNNING" sh -c "! '$HEAT' status | grep -q 'NOT RUNNING'"
kill -CONT "$DAEMON"
check "guard checks in again" fresh
check "second guard gave up" test -s "$T/lock.rc"
read -r d2rc d2end < "$T/lock.rc" 2>/dev/null || { d2rc=0; d2end=0; }
check "second guard exited with an error" test "$d2rc" -ne 0
check "within 15 s (took $(( (d2end - d2t0) / 1000 )) s)" test $(( d2end - d2t0 )) -le 15000

echo "Clean stop while paused"
config 21 25 20
check "level 2 again" is_level 2
check "D paused" is_frozen "$D"
kill -TERM "$DAEMON"; wait "$DAEMON" 2>/dev/null; DAEMON=""
check "stopping the guard releases D" is_running "$D"
check "and restores D's priority" not_eased "$D"
check "state file removed" test ! -e "$HEAT_HOME/state.json"

echo "A killed guard's holds are released by heat uninstall's release pass"
# `heat release-held` is that pass alone (heat uninstall runs it after launchd stops the guard); it never
# touches launchd, so it can run against this private HEAT_HOME.
config 21 25 20
start_daemon
check "level 2 again" is_level 2
check "A paused" is_frozen "$A"
check "D paused" is_frozen "$D"
check "C slowed" is_eased "$C"
"$HEAT" release-held 1 > "$T/release-live.out" 2>&1; rc=$?
check "while a guard runs it changes nothing and says why" \
  sh -c "[ $rc -ne 0 ] && grep -q 'still running' '$T/release-live.out'"
check "A still paused by the running guard" is_frozen "$A"
kill -9 "$DAEMON"; wait "$DAEMON" 2>/dev/null; DAEMON=""
check "A stays paused once the guard is killed (nothing released it)" is_frozen "$A"
check "held.json still lists A" held_has "$A"
"$HEAT" release-held > "$T/release.out" 2>&1; rc=$?
check "the release pass exits 0" test "$rc" = 0
check "A runs again" is_running "$A"
check "A's priority restored" not_eased "$A"
check "D runs again" is_running "$D"
check "C's priority restored" not_eased "$C"
check "held.json is empty" sh -c "[ \"\$(cat '$HEAT_HOME/held.json')\" = '[]' ]"
check "it says it released everything" grep -q "Released everything" "$T/release.out"
check "and logs what it released" grep -Eq "released [1-9][0-9]* process\(es\) a stopped guard had left held" "$HEAT_HOME/events.log"

echo "heat status without the guard still shows a config warning"
printf '{"roots":["%s"],"intervalSeconds":2,"notify":false,"batteryEase":30,"batteryPause":25,"batteryCalm":35}\n' \
  "$PROJ" > "$HEAT_HOME/config.json"
check "a config warning is printed when the guard isn't running" sh -c "'$HEAT' status | grep -q 'battery limits must satisfy'"

echo "A held.json that isn't a list of holds is kept, never overwritten"
printf '{"pid":%s}\n' "$A" > "$HEAT_HOME/held.json"
config 37 40 35
start_daemon
check "guard starts" is_level 0
unreadable_count() { ls "$HEAT_HOME" | grep -c '^held\.json\.unreadable-[0-9][0-9]*'; }
check "the file is kept as held.json.unreadable-<time>" sh -c "grep -qs '{\"pid\":$A}' '$HEAT_HOME'/held.json.unreadable-*"
check "and a warning is logged" grep -qs "warning: held.json from a previous run could not be read" "$HEAT_HOME/events.log"
stop_daemon
printf '[{"pid":%s,"start":"x"}]\n' "$A" > "$HEAT_HOME/held.json"
start_daemon
check "guard starts again" is_level 0
check "a second unreadable held.json is kept beside the first, not over it" test "$(unreadable_count)" = 2
check "the first is still there" sh -c "grep -qs '{\"pid\":$A}' '$HEAT_HOME'/held.json.unreadable-*"
stop_daemon

echo "heat run passes the exit code through"
(cd "$OUT" && "$HEAT" run sh -c 'exit 7' 2>/dev/null); rc=$?
check "exit code 7 came back" test "$rc" = 7
got=$(cd "$OUT" && python3 -c 'import subprocess,sys; r=subprocess.run(sys.argv[1:]); print(r.returncode)' \
  "$HEAT" run sh -c 'kill -TERM $$' 2>/dev/null)
check "a job killed by TERM: heat run dies by TERM too (a calling script sees $got, wants -15)" test "$got" = "-15"
# A job killed by a core-dumping signal (Ctrl-\, here): heat run exits 131 rather than dying the same way,
# so macOS files no crash report against heat. (Shells always ignore QUIT, so the job is perl.)
read -r QSUP got < <(cd "$OUT" && QPID="$T/quit.pid" python3 -c 'import subprocess,sys; p=subprocess.Popen(sys.argv[1:]); print(p.pid, p.wait())' \
  "$HEAT" run perl -MPOSIX -e 'open my $f, ">", $ENV{QPID}; print $f $$; close $f;
    sigprocmask(SIG_UNBLOCK, POSIX::SigSet->new(SIGQUIT)); $SIG{QUIT} = "DEFAULT"; kill "QUIT", $$; sleep 2' 2>/dev/null)
CRASH_PIDS+=("$QSUP" "$(cat "$T/quit.pid" 2>/dev/null)")
check "a job killed by QUIT: heat run exits 131 (a calling script sees $got)" test "$got" = 131
never 5 "and macOS files no crash report for heat" sh -c "find '$REPORTS' -maxdepth 1 -name 'heat-*.ips' -newer '$T/started' 2>/dev/null | xargs grep -ls '\"pid\" : $QSUP,' | grep -q ."
# A TERM sent the moment heat run starts (before or while it starts the job) must still reach the job, at once.
MARK="31.$$"
late=0
for d in 0 0.003 0.006 0.01 0.02 0.04; do
  (cd "$OUT" && exec "$HEAT" run sleep "$MARK" 2>/dev/null) & SUPE=$!; PIDS+=("$SUPE")
  perl -e "select(undef, undef, undef, $d)"; kill -TERM "$SUPE" 2>/dev/null; t0=$(now_ms)
  while ! exited "$SUPE" && [ $(( $(now_ms) - t0 )) -le 2000 ]; do sleep 0.05; done
  exited "$SUPE" || late=$((late + 1))
  collect "$SUPE"
done
check "TERM sent right after starting a job stops it within 2 s ($late of 6 late)" test "$late" = 0
check "and leaves no job behind" sh -c "! pgrep -f '^sleep $MARK\$' >/dev/null"
for p in $(pgrep -f "^sleep $MARK\$"); do kill -9 "$p" 2>/dev/null; done   # only if that failed
# A Ctrl-C that reached heat run before its job existed is passed on, also in a terminal (where heat run
# otherwise leaves Ctrl-C to the terminal, which can't have sent it to a job that didn't exist yet). Here
# the Ctrl-C is made to wait, pending, from before heat run started.
sleep 2 | script -q /dev/null perl -MPOSIX -e '$SIG{INT} = "DEFAULT"; sigprocmask(SIG_BLOCK, POSIX::SigSet->new(SIGINT));
    kill "INT", $$; exec @ARGV or die' "$HEAT" run perl -MPOSIX -e '$SIG{INT} = sub { print "got INT\n"; exit 3 };
    sigprocmask(SIG_UNBLOCK, POSIX::SigSet->new(SIGINT)); select(undef, undef, undef, 2); print "no INT\n"' > "$T/early.out" 2>&1
check "a Ctrl-C pending before the job started reaches it, in a terminal too" grep -qs "got INT" "$T/early.out"
(exec perl -e "$OWN_GROUP" "$HEAT" run sleep 30 2>/dev/null) & SUPS=$!; PIDS+=("$SUPS")
sleep 0.5
K=$(pgrep -P "$SUPS")
t0=$(now_ms); kill -INT "$SUPS"
within "$t0" 2 "kill -INT to the supervisor stops the job within 2 s" sh -c "[ -n '$K' ] && ! ps -p '$K' >/dev/null"
within "$t0" 2 "and the supervisor exits" exited "$SUPS"
collect "$SUPS"; rc=$RC
check "with 130 (interrupted)" test "$rc" = 130
# Ctrl-C at a terminal reaches the whole foreground job already: the job must get it once, not twice.
( sleep 1.5; printf '\003'; sleep 4 ) | script -q /dev/null "$HEAT" run perl -e \
  '$n = 0; $SIG{INT} = sub { $n++ }; my $end = time + 3; select(undef, undef, undef, 0.1) while time < $end; print "got $n\n"' \
  > "$T/ctrlc.out" 2>&1
check "Ctrl-C at a terminal reaches the job once" grep -qs "got 1" "$T/ctrlc.out"
(exec perl -e '$SIG{HUP} = "IGNORE"; setpgrp(0, 0); exec @ARGV' "$HEAT" run sleep 30 2>/dev/null) & SUPH=$!; PIDS+=("$SUPH")
sleep 0.5
kill -HUP "$SUPH" 2>/dev/null
never 1 "a job started with hang-ups ignored (nohup) ignores them" exited "$SUPH"
t0=$(now_ms); kill -TERM "$SUPH" 2>/dev/null
within "$t0" 2 "and still stops on TERM" exited "$SUPH"
collect "$SUPH"

echo "Report reads the log"
check "report runs" sh -c "'$HEAT' report 1 | grep -q 'guard watched'"
check "report counts paused jobs from the log" sh -c "'$HEAT' report 1 | grep -Eq 'paused [1-9][0-9]* jobs?,'"
check "log uses the new columns" sh -c "head -1 '$HEAT_HOME/log.csv' | grep -q ',system_w,top_w,top_pcore_pct,trend_c_per_10min\$'"

if [ -s "$T/daemon.err" ]; then echo "daemon stderr:"; cat "$T/daemon.err"; fails=$((fails + 1)); fi
echo
if [ "$fails" -eq 0 ]; then echo "All checks passed."; else echo "$fails check(s) failed."; fi
exit "$fails"
