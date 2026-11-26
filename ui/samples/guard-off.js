/* Sample: the guard isn't running (not installed, or stopped). The app can
   still show the processes, but nothing will be slowed or paused. */
(function () {
  "use strict";
  var HG = window.HG, kit = HG.sampleKit, T = kit.T;
  var s = HG.clone(HG.SAMPLE);
  s.guard = {
    running: false, pid: null, level: 0, levelName: "OFF", reason: "guard isn't running",
    levelSince: null, interval: 20, lastCheck: T - 7260, nextCheck: null,
    snoozedUntil: null, warnings: []
  };
  s.self.guardWatts = null;
  s.self.guardCPU = null;
  s.events = s.events.slice(0, 5).concat([
    { t: T - 7260, text: "guard stopped and released everything it was holding", kind: "guard" }
  ]);
  HG.SAMPLES["guard-off"] = kit.recalc(s);
})();
