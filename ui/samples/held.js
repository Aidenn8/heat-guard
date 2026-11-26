/* Sample: a hot spell. The battery crossed 40 °C, so the guard paused the
   training job, kept a terminal build slowed (pausing would take the terminal
   away), and an encode was paused by hand earlier. */
(function () {
  "use strict";
  var HG = window.HG, kit = HG.sampleKit, T = kit.T;
  var s = HG.clone(HG.SAMPLE);
  function find(pid) { return s.processes.filter(function (p) { return p.pid === pid; })[0]; }

  s.guard.level = 2;
  s.guard.levelName = "PAUSE";
  s.guard.reason = "battery 40.3 °C, at or above 40 °C";
  s.guard.levelSince = T - 95;
  s.guard.warnings = ["battery warming 0.9 °C per 10 min"];
  s.sensors.battery = 40.3;
  s.sensors.batteryVirtual = 48.1;
  s.sensors.chip = 86.4;
  s.sensors.ssd = 41.5;
  s.sensors.pressure = 2;
  s.sensors.pressureName = "heavy";
  s.sensors.trend = 0.9;
  s.sensors.etaMinutes = null;
  s.power.system = 9.8;
  s.power.charge = 64;

  var py = find(76107);
  py.status = "paused"; py.cpu = 0; py.watts = 0; py.pcore = 0;
  py.why = "paused because the battery is at 40.3 °C (the guard pauses at 40 °C); it resumes once the battery is under 35 °C";

  var ff = find(80312);
  ff.status = "paused"; ff.manual = true; ff.cpu = 0; ff.watts = 0; ff.pcore = 0;
  ff.why = "paused by you; it stays paused until you resume it";

  var node = find(81544);
  node.cpu = 11.2; node.watts = 0.14; node.pcore = 18;
  node.status = "idle";
  node.why = "using under 25% CPU, so the guard leaves it be";

  var chrome = find(4102);
  chrome.cpu = 41.0; chrome.watts = 0.95; chrome.pcore = 44;
  chrome.why = "busy, but not working in ~/Desktop or ~/Documents, so the guard only reports it";

  s.processes.push({
    pid: 90412, ppid: 90398, name: "rustc",
    cmd: "rustc --crate-name raycaster --edition=2021 src/main.rs --crate-type bin -C opt-level=3 -C codegen-units=16",
    folder: "~/Desktop/code/raycaster", project: "raycaster",
    cpu: 84.0, pcore: 4.0, watts: 0.62, mem: 702000000, started: T - 410,
    status: "slowed", manual: false, exempt: false, canPause: false,
    why: "slowed, not paused: it was typed into a terminal, and pausing it would take the terminal away from you"
  });
  s.processes.push({
    pid: 90398, ppid: 2251, name: "cargo",
    cmd: "cargo build --release",
    folder: "~/Desktop/code/raycaster", project: "raycaster",
    cpu: 0.4, pcore: 20.0, watts: 0.004, mem: 61000000, started: T - 412,
    status: "idle", manual: false, exempt: false, canPause: false,
    why: "using under 25% CPU, so the guard leaves it be"
  });

  s.events = s.events.slice(0, 4).concat([
    { t: T - 1420, text: "paused ffmpeg (pid 80312) because you asked", kind: "manual" },
    { t: T - 1150, text: "battery warming 0.9 °C per 10 min, 37 °C in about 8 min", kind: "warn" },
    { t: T - 640, text: "EASE: battery 37.1 °C, moved python3.11 and rustc to the efficiency cores", kind: "slow" },
    { t: T - 95, text: "PAUSE: battery 40.1 °C, paused python3.11 in ~/Desktop/code/tidepool", kind: "pause" },
    { t: T - 95, text: "rustc was typed into a terminal, so it stays slowed instead of paused", kind: "info" }
  ]);
  HG.SAMPLES.held = kit.recalc(s);
})();
