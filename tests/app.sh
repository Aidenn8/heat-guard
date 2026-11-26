#!/bin/bash
# End-to-end check of Heat.app. It renders off-screen (no window ever appears) and never touches the
# real ~/.heat-guard: it uses its own HEAT_HOME, its own throwaway guard and a busy loop (`yes`) in a
# scratch project folder, and drives each command through the page's own path (HG.send -> the app).
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP="$ROOT/build/Heat.app/Contents/MacOS/Heat"
HEAT="$ROOT/build/heat"
T="$(mktemp -d "${TMPDIR:-/tmp}/heat-app.XXXXXX")"
export HEAT_HOME="$T/home"
mkdir -p "$HEAT_HOME" "$T/proj"
DAEMON=""
BUSY=""
fails=0

cleanup() {
  [ -n "$BUSY" ] && { kill -CONT "$BUSY" 2>/dev/null; kill -9 "$BUSY" 2>/dev/null; wait "$BUSY" 2>/dev/null; }
  [ -n "$DAEMON" ] && { kill -TERM "$DAEMON" 2>/dev/null; sleep 1; kill -9 "$DAEMON" 2>/dev/null; }
  rm -rf "$T"
}
trap cleanup EXIT

check() { if eval "$2"; then echo "ok    $1"; else echo "FAIL  $1"; fails=$((fails + 1)); fi; }
# eventually NAME COND: like check, giving the guard up to 5 s (it rewrites state.json at its next check).
eventually() {
  local i
  for i in $(seq 25); do eval "$2" && { echo "ok    $1"; return; }; sleep 0.2; done
  echo "FAIL  $1"; fails=$((fails + 1))
}
# shot NAME [ARGS...]: one off-screen snapshot; its page text, log and exit code are kept in $T.
shot() {
  local name=$1; shift
  "$APP" --snapshot "$T/$name.png" --wait "${WAIT:-3}" --dump-text "$@" > "$T/$name.txt" 2> "$T/$name.err"
  echo $? > "$T/$name.rc"
}
rc0() { [ "$(cat "$T/$1.rc")" = 0 ]; }
# measure NAME SECONDS [ARGS...]: the app's own cost off-screen; prints its total watts (or 99 if none).
measure() {
  local name=$1 secs=$2; shift 2
  "$APP" --measure "$secs" "$@" > "$T/$name.txt" 2> "$T/$name.err"
  awk '/^  total /{ for (i = 1; i <= NF; i++) if ($i == "W") { print $(i - 1); f = 1; exit } } END { if (!f) print 99 }' "$T/$name.txt"
}
# within_budget NAME LIMIT_W SECONDS [ARGS...]: one measurement, and one retry if this Mac was busy.
within_budget() {
  local name=$1 limit=$2 secs=$3 w; shift 3
  w=$(measure "$name" "$secs" "$@")
  if ! awk -v w="$w" -v l="$limit" 'BEGIN { exit !(w <= l) }'; then
    echo "      ($name: $w W over $limit W at load $(sysctl -n vm.loadavg | awk '{print $2}'); measuring again)"
    w=$(measure "$name" "$secs" "$@")
  fi
  sed -n 's/^  /      /p' "$T/$name.txt"
  awk -v w="$w" -v l="$limit" 'BEGIN { exit !(w <= l) }'
}
# pushes NAME: how many readings reached the page while measuring.
pushes() { sed -n 's/.*mean of \([0-9]*\):.*/\1/p' "$T/$1.txt"; }
# A value from state.json, or nothing (plutil prints its "no value" error on stdout).
state() { local v; v=$(plutil -extract "$1" raw -o - "$HEAT_HOME/state.json" 2>/dev/null) && printf %s "$v"; }
pstat() { ps -o stat= -p "$BUSY" | tr -d ' '; }

# 0. The app's small parts that guard its edges, checked directly: a pid from the page, the script
#    text a snapshot becomes, which files the page may navigate to, the reload back-off, the cadence.
mkdir -p "$T/checks.src"
cat > "$T/checks.src/main.swift" <<'SWIFT'
import Foundation
// `checks started PID`: the start time the snapshot gives that process (whole seconds), for the tests below.
if CommandLine.arguments.count == 3, CommandLine.arguments[1] == "started" {
  guard let pid = pid_t(CommandLine.arguments[2]), let p = Procs.get(pid) else { exit(1) }
  print(p.start / 1_000_000)
  exit(0)
}
var bad = 0
func expect(_ ok: Bool, _ what: String) { print((ok ? "ok    " : "FAIL  ") + what); if !ok { bad += 1 } }
expect(WebBridge.pid(NSNumber(value: 4242)) == 4242, "pid: a whole number is taken")
expect(WebBridge.pid(NSNumber(value: Int32.max)) == Int32.max, "pid: the largest pid_t is taken")
for (v, why) in [("4242", "a string"), (NSNumber(value: true), "a boolean"), (NSNumber(value: 1), "pid 1"),
                 (NSNumber(value: 0), "zero"), (NSNumber(value: -7), "a negative number"), (NSNumber(value: 12.5), "a fraction"),
                 (NSNumber(value: Double(Int32.max) + 1), "a number past pid_t"), (NSNumber(value: Double.nan), "NaN"),
                 (NSNumber(value: Double.infinity), "infinity"), (NSNull(), "null"), ([4242], "a list")] as [(Any, String)] {
  expect(WebBridge.pid(v) == nil, "pid: \(why) is refused")
}
expect(WebBridge.pid(nil) == nil, "pid: nothing is refused")
let ls = "{\"text\":\"a\u{2028}b\u{2029}c\"}"
let safe = WebBridge.scriptSafe(ls)
expect(!safe.contains("\u{2028}") && !safe.contains("\u{2029}") && safe.contains("\\u2028") && safe.contains("\\u2029"),
       "scriptSafe: the two line separators are escaped")
expect((try? JSONSerialization.jsonObject(with: Data(safe.utf8)) as? [String: String])?["text"] == "a\u{2028}b\u{2029}c",
       "scriptSafe: the escaped text still reads back as the same string")
expect(WebBridge.scriptSafe("{\"a\":\"</script>\"}") == "{\"a\":\"</script>\"}", "scriptSafe: other text is left alone")
let ui = URL(fileURLWithPath: "/Apps/Heat.app/Contents/Resources/ui")
expect(WebBridge.isInside(URL(string: "file:///Apps/Heat.app/Contents/Resources/ui/index.html?tab=log"), ui), "navigation: the bundled page is allowed")
expect(!WebBridge.isInside(URL(string: "file:///Apps/Heat.app/Contents/Resources/ui-other/index.html"), ui), "navigation: a sibling folder with the same prefix is blocked")
expect(!WebBridge.isInside(URL(string: "file:///Apps/Heat.app/Contents/Resources/ui/../secret.html"), ui), "navigation: a path that climbs out is blocked")
expect(!WebBridge.isInside(URL(string: "https://example.com/ui/index.html"), ui), "navigation: the network is blocked")
expect(!WebBridge.isInside(nil, ui), "navigation: no URL is blocked")
expect((0...7).map { WebBridge.reloadDelay(after: $0) } == [1, 2, 4, 8, 16, 30, 30, 30], "reload back-off: 1, 2, 4, 8, 16, then 30 s")
expect(WebBridge.due(now: 100, last: 0, focused: false, fastUntil: 0), "cadence: the first reading comes at once")
expect(WebBridge.due(now: 101, last: 100, focused: true, fastUntil: 0), "cadence: focused, once a second")
expect(!WebBridge.due(now: 101, last: 100, focused: false, fastUntil: 0) && !WebBridge.due(now: 102, last: 100, focused: false, fastUntil: 0),
       "cadence: behind other windows, not every second")
expect(WebBridge.due(now: 103, last: 100, focused: false, fastUntil: 0), "cadence: behind other windows, every 3 s")
expect(WebBridge.due(now: 101, last: 100, focused: false, fastUntil: 104), "cadence: once a second just after a command")
let st: UInt64 = 1_795_000_000_750_000
expect(WebBridge.sameStart(st, NSNumber(value: 1_795_000_000)), "start check: the snapshot's whole seconds match")
expect(!WebBridge.sameStart(st, NSNumber(value: 1_795_000_005)) && !WebBridge.sameStart(st, NSNumber(value: 1_794_999_990)),
       "start check: another start time (a reused pid) doesn't match")
for (v, why) in [(nil, "none"), (NSNumber(value: true), "a boolean"), ("1795000000", "a string"), (NSNumber(value: Double.nan), "NaN"),
                 (NSNumber(value: 0), "zero")] as [(Any?, String)] {
  expect(!WebBridge.sameStart(st, v), "start check: \(why) never matches")
}
// The window's sampling and --measure both ask which processes are the app's, from two threads at once.
let su = SelfUsage()
let procs = Procs.scan()
var sizes = [0, 0]
let sizesLock = NSLock()
DispatchQueue.concurrentPerform(iterations: 2) { i in
  var n = 0
  for _ in 0..<300 { n = su.pids(in: procs).count }
  sizesLock.lock(); sizes[i] = n; sizesLock.unlock()
}
expect(sizes[0] >= 1 && sizes[0] == sizes[1], "this app's processes can be asked for from two threads at once")
exit(bad == 0 ? 0 : 1)
SWIFT
if swiftc -o "$T/checks" "$ROOT"/Sources/Core/*.swift "$ROOT/App/WebBridge.swift" "$ROOT/App/SelfUsage.swift" "$T/checks.src/main.swift" 2> "$T/checks.build"; then
  "$T/checks" | tee "$T/checks.out"
  fails=$((fails + $(grep -c '^FAIL' "$T/checks.out")))
else
  echo "FAIL  the app's checks didn't build"; cat "$T/checks.build"; fails=$((fails + 1))
fi

# A small reader for the recordings, independent of the app: "WIDTH HEIGHT FRAMES SECONDS LOOP" for an
# MP4 (every video sample counted) or a GIF (LOOP 0 = loops forever; SECONDS = the frame delays added up).
mkdir -p "$T/media.src"
cat > "$T/media.src/main.swift" <<'SWIFT'
import AVFoundation
import ImageIO
let url = URL(fileURLWithPath: CommandLine.arguments[1])
if url.pathExtension.lowercased() == "gif" {
  guard let src = CGImageSourceCreateWithURL(url as CFURL, nil), CGImageSourceGetCount(src) > 0 else { print("0 0 0 0 -1"); exit(1) }
  let n = CGImageSourceGetCount(src)
  let first = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any] ?? [:]
  var secs = 0.0
  for i in 0..<n {
    let g = (CGImageSourceCopyPropertiesAtIndex(src, i, nil) as? [CFString: Any])?[kCGImagePropertyGIFDictionary] as? [CFString: Any]
    secs += (g?[kCGImagePropertyGIFUnclampedDelayTime] as? Double) ?? (g?[kCGImagePropertyGIFDelayTime] as? Double) ?? 0
  }
  let file = CGImageSourceCopyProperties(src, nil) as? [CFString: Any] ?? [:]
  let loop = (file[kCGImagePropertyGIFDictionary] as? [CFString: Any])?[kCGImagePropertyGIFLoopCount] as? Int ?? -1
  print(first[kCGImagePropertyPixelWidth] as? Int ?? 0, first[kCGImagePropertyPixelHeight] as? Int ?? 0, n, String(format: "%.2f", secs), loop)
} else {
  let asset = AVURLAsset(url: url)
  guard let track = asset.tracks(withMediaType: .video).first, let reader = try? AVAssetReader(asset: asset) else { print("0 0 0 0 -1"); exit(1) }
  let out = AVAssetReaderTrackOutput(track: track, outputSettings: nil)
  reader.add(out)
  reader.startReading()
  var n = 0
  while let s = out.copyNextSampleBuffer() { n += CMSampleBufferGetNumSamples(s) }
  print(Int(track.naturalSize.width), Int(track.naturalSize.height), n, String(format: "%.2f", asset.duration.seconds), 0)
}
SWIFT
swiftc -o "$T/media" "$T/media.src/main.swift" 2> "$T/media.build" || { echo "FAIL  the recording reader didn't build"; cat "$T/media.build"; fails=$((fails + 1)); }
# media FILE FIELD: one field of the reader's answer (1 width, 2 height, 3 frames, 4 seconds, 5 loop).
media() { "$T/media" "$1" 2>/dev/null | awk -v f="$2" '{ print $f }'; }
between() { awk -v v="$1" -v lo="$2" -v hi="$3" 'BEGIN { exit !(v != "" && v >= lo && v <= hi) }'; }

# 1. What the window itself costs (budgets: 0.15 W focused and animating, 0.1 W visible behind other
#    windows, about nothing hidden), measured with the same energy counters it shows as "this window".
check "focused and animating: at most 0.15 W" 'within_budget focused 0.15 20 --focused'
check "visible but not focused: at most 0.1 W" 'within_budget unfocused 0.1 20'
check "hidden (minimised or covered): at most 0.01 W" 'within_budget hidden 0.01 20 --hidden'
check "focused: a reading every second (got $(pushes focused) in 20 s)" '[ "$(pushes focused)" -ge 16 ]'
check "behind other windows: a reading every 3 s (got $(pushes unfocused) in 20 s)" \
  'n=$(pushes unfocused); [ "$n" -ge 5 ] && [ "$n" -le 9 ]'

# 2. No guard at all.
shot off
check "no guard: snapshot exits 0 with a PNG over 50 KB" 'rc0 off && [ "$(stat -f %z "$T/off.png" 2>/dev/null || echo 0)" -gt 51200 ]'
check "the page is told which processes are this window (the app and its WebKit helpers)" \
  'grep -Eq "this window: [3-9] processes \(Heat, .*com\.apple\.WebKit\." "$T/off.err"'
check "off-screen the page is told it is visible and not focused" 'grep -q "visible: true" "$T/off.err" && ! grep -q "focused: true" "$T/off.err"'
shot offfocus --focused
check "--focused tells the page it has focus" 'rc0 offfocus && grep -q "focused: true" "$T/offfocus.err"'
check "no guard: the page says the guard isn't running" 'grep -q "guard isn.t running" "$T/off.txt"'
# started PID: the start time the page shows for a process (as the snapshot gives it).
started() { "$T/checks" started "$1"; }
shot offpause --send "{\"cmd\":\"pause\",\"pid\":$$,\"started\":$(started $$)}"
check "no guard: a pause request says why it couldn't be done" 'grep -q "couldn.t pause .*the guard isn.t running" "$T/offpause.txt"'

# 2b. Demo mode (for public pictures): the page plays its own simulator inside the real window. Nothing
#     of this Mac is read or shown, and the page's commands go to the simulator, never to the guard.
shot demo --demo --send '{"cmd":"snooze","minutes":15}'
check "demo: snapshot exits 0 with a PNG over 50 KB" 'rc0 demo && [ "$(stat -f %z "$T/demo.png" 2>/dev/null || echo 0)" -gt 51200 ]'
check "demo: the page shows the simulator's sample, labelled as demo data" 'grep -qi "demo data" "$T/demo.txt" && grep -q "tidepool" "$T/demo.txt"'
check "demo: no process of this Mac is read" '! grep -q "this window: " "$T/demo.err"'
shot demodrill --demo --drill 41
check "demo: --drill plays the drill over the simulator (stage 3, pause)" 'rc0 demodrill && grep -qi "3 / 5 · pause" "$T/demodrill.txt"'
check "no guard: nothing is written to HEAT_HOME (demo commands included)" '[ -z "$(ls -A "$HEAT_HOME")" ]'

# 2c. Recordings, off-screen like the snapshots: frames are taken on a timer and placed by the time they
#     were taken, so a 2 s clip holds about 2 s × fps frames.
"$APP" --record "$T/rec.mp4" --seconds 2 --demo --wait 1 > "$T/rec.txt" 2> "$T/rec.err"; echo $? > "$T/rec.rc"
check "record: exits 0 and writes an MP4" 'rc0 rec && [ -s "$T/rec.mp4" ]'
check "record: 1440×900 by default (got $(media "$T/rec.mp4" 1)×$(media "$T/rec.mp4" 2))" \
  '[ "$(media "$T/rec.mp4" 1)" = 1440 ] && [ "$(media "$T/rec.mp4" 2)" = 900 ]'
check "record: about 60 frames at 30 fps (got $(media "$T/rec.mp4" 3))" 'between "$(media "$T/rec.mp4" 3)" 48 72'
check "record: about 2 s long (got $(media "$T/rec.mp4" 4) s)" 'between "$(media "$T/rec.mp4" 4)" 1.6 2.4'
"$APP" --gif "$T/rec.gif" --seconds 2 --demo --drill 19 --wait 1 > "$T/gif.txt" 2> "$T/gif.err"; echo $? > "$T/gif.rc"
check "gif: exits 0 and writes a GIF (with the drill playing)" 'rc0 gif && [ -s "$T/rec.gif" ]'
check "gif: 960 px wide by default, same shape as the window (got $(media "$T/rec.gif" 1)×$(media "$T/rec.gif" 2))" \
  '[ "$(media "$T/rec.gif" 1)" = 960 ] && [ "$(media "$T/rec.gif" 2)" = 600 ]'
check "gif: about 24 frames at 12 fps (got $(media "$T/rec.gif" 3))" 'between "$(media "$T/rec.gif" 3)" 19 29'
check "gif: about 2 s long (got $(media "$T/rec.gif" 4) s)" 'between "$(media "$T/rec.gif" 4)" 1.6 2.4'
check "gif: loops forever" '[ "$(media "$T/rec.gif" 5)" = 0 ]'
"$APP" --record "$T/small.mp4" --seconds 1 --fps 10 --size 800x500 --demo --wait 0 > "$T/small.txt" 2> "$T/small.err"; echo $? > "$T/small.rc"
check "record: --fps and --size are kept (got $(media "$T/small.mp4" 1)×$(media "$T/small.mp4" 2), $(media "$T/small.mp4" 3) frames)" \
  'rc0 small && [ "$(media "$T/small.mp4" 1)" = 800 ] && [ "$(media "$T/small.mp4" 2)" = 500 ] && between "$(media "$T/small.mp4" 3)" 8 12'
check "recordings read nothing of this Mac and write nothing to HEAT_HOME" \
  '! grep -q "this window: " "$T/rec.err" "$T/gif.err" "$T/small.err" && [ -z "$(ls -A "$HEAT_HOME")" ]'

# 3. A throwaway guard (checks every 2 s; limits far above the battery, so it stays at OK) and a busy
#    loop in its project folder.
printf '{"roots":["%s"],"intervalSeconds":2,"notify":false,"batteryEase":58,"batteryPause":60,"batteryCalm":55}\n' \
  "$T/proj" > "$HEAT_HOME/config.json"
"$HEAT" daemon 2> "$T/daemon.err" &
DAEMON=$!
for _ in $(seq 100); do [ -n "$(state daemonStart)" ] && break; sleep 0.2; done
(cd "$T/proj" && exec yes > /dev/null) &
BUSY=$!
sleep 3

BUSYSTART=$(started "$BUSY")
# A pid whose process changed since the page showed it (a reused number) is never acted on.
shot reused --send "{\"cmd\":\"pause\",\"pid\":$BUSY,\"started\":$((BUSYSTART - 100))}"
check "a request for a process that has changed since the page showed it is refused, and the page says so" \
  'rc0 reused && grep -q "couldn.t pause pid $BUSY: the process you saw there has ended" "$T/reused.txt" && [[ "$(pstat)" != T* ]]'
shot nostart --send "{\"cmd\":\"slow\",\"pid\":$BUSY}"
check "so is one that doesn't say which process it meant" \
  'rc0 nostart && grep -q "couldn.t slow pid $BUSY" "$T/nostart.txt" && [ -z "$(state held.0.pid)" ]'

shot pause --send "{\"cmd\":\"pause\",\"pid\":$BUSY,\"started\":$BUSYSTART}"
check "pause from the page freezes the process" 'rc0 pause && [[ "$(pstat)" == T* ]]'
eventually "the guard holds it as paused by you" '[ "$(state held.0.manual)" = true ] && [ "$(state held.0.frozen)" = true ]'
check "the page shows it paused" 'grep -qi "paused" "$T/pause.txt"'

shot resume --send "{\"cmd\":\"resume\",\"pid\":$BUSY,\"started\":$BUSYSTART}"
eventually "resume from the page thaws it" 'rc0 resume && [[ "$(pstat)" != T* ]] && [ -z "$(state held.0.pid)" ]'

shot slow --send "{\"cmd\":\"slow\",\"pid\":$BUSY,\"started\":$BUSYSTART}"
eventually "slow from the page moves it to the efficiency cores" '[ "$(state held.0.eased)" = true ] && [[ "$(pstat)" != T* ]]'
shot resume2 --send "{\"cmd\":\"resume\",\"pid\":$BUSY,\"started\":$BUSYSTART}"
eventually "resume undoes slow" '[ -z "$(state held.0.pid)" ]'

shot snooze --send '{"cmd":"snooze","minutes":15}'
check "snooze writes the snooze file, 15 minutes ahead" \
  'awk -v now="$(date +%s)" "{ exit !(\$1 > now + 800 && \$1 <= now + 901) }" "$HEAT_HOME/snooze-until" 2>/dev/null'
shot unsnooze --send '{"cmd":"snooze","minutes":0}'
check "snooze 0 ends it" '[ ! -e "$HEAT_HOME/snooze-until" ]'

shot exclude --send '{"cmd":"exclude","name":"yes"}'
check "exclude adds the name to ignoreNames" 'plutil -extract ignoreNames json -o - "$HEAT_HOME/config.json" | grep -q "\"yes\""'
shot include --send '{"cmd":"include","name":"yes"}'
check "include takes it out again" '! plutil -extract ignoreNames json -o - "$HEAT_HOME/config.json" | grep -q "\"yes\""'

shot history --send '{"cmd":"history","hours":1}'
check "history is answered from the guard's log" 'grep -Eq "history 1(\.0)? h: [1-9][0-9]* rows" "$T/history.err"'
shot histories --send '{"cmd":"history","hours":1}' --send '{"cmd":"history","hours":6}' --send '{"cmd":"history","hours":24}' \
  --send '{"cmd":"history","hours":168}' --send '{"cmd":"history","hours":24}'
check "a burst of history requests is answered once or twice, ending with the last range asked" \
  'n=$(grep -c "^\[.*\] history " "$T/histories.err"); [ "$n" -ge 1 ] && [ "$n" -le 3 ] && grep "\] history " "$T/histories.err" | tail -1 | grep -Eq "history 24(\.0)? h:"'

shot bad --send '{"cmd":"pause","pid":"'"$BUSY"'"}' --send '{"cmd":"pause","pid":1}' --send '{"cmd":"pause","pid":true}' \
  --send "{\"cmd\":\"pause\",\"pid\":$BUSY.5}" --send '{"cmd":"open","what":"config"}' --send '{"cmd":"rm","pid":2}'
check "malformed commands are ignored; nothing opens from an off-screen run" \
  'rc0 bad && [[ "$(pstat)" != T* ]] && grep -q "skipped off-screen" "$T/bad.err"'

check "no script errors in the page" '! grep -q "script error" "$T"/*.err'
check "the throwaway guard is still running and wrote nothing to stderr" 'kill -0 "$DAEMON" && [ ! -s "$T/daemon.err" ]'

echo
[ "$fails" -eq 0 ] && echo "All app checks passed." || echo "$fails app check(s) failed."
exit $((fails > 0))
