/* Sample: extreme content. A 60-character process name, a 300-character
   command and very long folders, to prove the layout holds. */
(function () {
  "use strict";
  var HG = window.HG, kit = HG.sampleKit, T = kit.T;
  var s = HG.clone(HG.SAMPLE);
  var folder = "~/Documents/client-work/2026/q4-very-long-engagement-name/experiments/ablation-study-number-seventeen";
  var p = s.processes.filter(function (x) { return x.pid === 76107; })[0];
  p.name = "python3.11-ablation-runner-with-an-unusually-long-wrapper-nm";
  p.folder = folder;
  p.project = "ablation-study-number-seventeen-with-a-long-name";
  p.cmd = "python3.11 -X importtime -m experiments.ablation.run --config configs/ablation/seventeen/" +
    "very-long-config-name-that-keeps-going-and-going.yaml --override trainer.max_epochs=400 " +
    "--override data.root=" + folder + "/data --override logging.dir=" + folder + "/logs " +
    "--seed 1234 --workers 4 --resume-from-checkpoint latest --no-progress-bar";
  p.why = "working in " + folder + " and using 176% CPU";
  var q = s.processes.filter(function (x) { return x.pid === 4102; })[0];
  q.name = "Google Chrome Helper (Renderer) Google Chrome Helper (Renderer)";
  var w = s.processes.filter(function (x) { return x.pid === 81544; })[0];
  w.project = "field-notes-but-the-folder-name-is-also-very-long-indeed";
  w.folder = "~/Desktop/code/" + w.project;
  s.guard.reason = "all clear, though the battery sensor read a little high on the last two checks in a row";
  s.guard.warnings = ["battery warming 0.4 °C per 10 min while charging from a 96 W adapter that reports a very long name"];
  HG.SAMPLES["long-names"] = kit.recalc(s);
})();
