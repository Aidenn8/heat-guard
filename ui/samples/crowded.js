/* Sample: a big parallel build plus training and encodes: 40+ busy
   processes, warm but not yet over any limit. */
(function () {
  "use strict";
  var HG = window.HG, kit = HG.sampleKit, T = kit.T;
  var s = HG.clone(HG.SAMPLE);
  var r = kit.rng(42);
  var pid = 91000;
  function add(name, cmd, folder, project, cpu, pcore, wattsPerCpu) {
    pid += 3 + Math.floor(r() * 40);
    var c = Math.round(Math.max(26, cpu * (0.8 + r() * 0.4)) * 10) / 10;
    s.processes.push({
      pid: pid, ppid: pid - 2, name: name, cmd: cmd, folder: folder, project: project,
      cpu: c, pcore: Math.round(pcore + (r() - 0.5) * 20),
      watts: Math.round(c * wattsPerCpu * (0.85 + r() * 0.3) * 100) / 100,
      mem: Math.round((80 + r() * 600) * 1048576), started: T - 30 - r() * 600,
      status: "watched", manual: false, exempt: false, canPause: true,
      why: "working in " + folder + " and using " + Math.round(c) + "% CPU"
    });
  }
  var crates = ["serde_derive", "syn", "tokio", "wgpu", "naga", "image", "rayon", "winit", "glam",
    "bytemuck", "png", "half", "regex", "clap", "anyhow", "smallvec", "log", "raycaster"];
  crates.forEach(function (c) {
    add("rustc", "rustc --crate-name " + c + " --edition=2021 --crate-type lib -C opt-level=3 -C embed-bitcode=no",
      "~/Desktop/code/raycaster", "raycaster", 34, 58, 0.0125);
  });
  for (var i = 0; i < 8; i++) {
    add("clang", "clang -c -O2 -Iinclude src/kernel_" + i + ".c -o build/kernel_" + i + ".o",
      "~/Desktop/code/fluid-sim", "fluid-sim", 32, 62, 0.012);
  }
  for (var j = 0; j < 6; j++) {
    add("python3.11", "python3.11 -m multiprocessing.spawn --worker " + j + " embed_frames.py",
      "~/Desktop/code/tidepool", "tidepool", 36, 60, 0.0125);
  }
  for (var k = 0; k < 4; k++) {
    add("node", "node node_modules/.bin/tsc -b packages/app" + k,
      "~/Desktop/code/field-notes", "field-notes", 34, 40, 0.011);
  }
  add("ffmpeg", "ffmpeg -i ~/Documents/renders/b-roll.mov -c:v libx264 -preset medium ~/Documents/renders/out/b-roll.mp4",
    "~/Documents/renders", "renders", 64, 52, 0.013);
  s.sensors.battery = 34.1;
  s.sensors.chip = 96.7;
  s.sensors.ssd = 44.2;
  s.sensors.pressure = 2;
  s.sensors.pressureName = "heavy";
  s.sensors.trend = 0.6;
  s.sensors.etaMinutes = 29;
  s.guard.warnings = ["battery warming 0.6 °C per 10 min, 37 °C in about 29 min"];
  s.power.system = 24.6;
  s.power.onAC = true;
  s.power.adapterWatts = 35;
  s.power.charging = true;
  s.power.charge = 71;
  s.events = s.events.concat([
    { t: T - 420, text: "new project work: 16 rustc processes in ~/Desktop/code/raycaster", kind: "info" },
    { t: T - 180, text: "battery warming 0.6 °C per 10 min, 37 °C in about 29 min", kind: "warn" }
  ]);
  HG.SAMPLES.crowded = kit.recalc(s);
})();
