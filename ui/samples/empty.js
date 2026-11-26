/* Sample: nothing busy. Only the quiet tail of background processes. */
(function () {
  "use strict";
  var HG = window.HG, kit = HG.sampleKit, T = kit.T;
  var s = HG.clone(HG.SAMPLE);
  s.processes = kit.tail(11, 312, 9000);
  s.sensors.battery = 28.9;
  s.sensors.chip = 41.2;
  s.sensors.ssd = 30.5;
  s.sensors.pressure = 0;
  s.sensors.pressureName = "nominal";
  s.sensors.trend = -0.2;
  s.power.system = 4.1;
  s.power.charge = 91;
  s.events = s.events.slice(0, 2).concat([
    { t: T - 900, text: "no project work running", kind: "info" }
  ]);
  HG.SAMPLES.empty = kit.recalc(s);
})();
