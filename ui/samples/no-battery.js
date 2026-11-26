/* Sample: a desktop Mac with no battery. No battery temperature and no
   whole-Mac power reading; the guard goes by the chip and macOS. */
(function () {
  "use strict";
  var HG = window.HG, kit = HG.sampleKit;
  var s = HG.clone(HG.SAMPLE);
  s.sensors.battery = null;
  s.sensors.batteryVirtual = null;
  s.sensors.trend = null;
  s.sensors.etaMinutes = null;
  s.power = {
    system: null, processes: 0, adapterWatts: null, onAC: true, charging: false,
    charge: null, health: null, cycles: null
  };
  HG.SAMPLES["no-battery"] = kit.recalc(s);
})();
