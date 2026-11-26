/* DRILL: a 75-second pretend hot spell, layered over the live snapshot with a
   snapshot filter, so every view shows what the guard would do: the battery
   climbs past 37 °C (the two busiest project jobs are slowed), past 40 °C
   (they are paused), cools, and everything resumes. The guard's decisions
   come from the simulator's copy of its rules (HG.sim.applyGuard). Nothing
   real is touched: the drill never sends pause, slow or resume, and all of
   its readings and events disappear when it ends. */
(function () {
  "use strict";
  var HG = window.HG, fmt = HG.fmt, h = HG.h, num = HG.num;
  var LENGTH = 75;
  /* the guard steps down only a minute after its last change; its clock runs
     4× faster in the drill so the whole story fits in 75 seconds */
  var SPEED = 4;
  var TARGETS = 2;
  var PRESSURE = ["nominal", "moderate", "heavy", "trapping", "sleeping"];

  /* the script: [seconds, value]; smooth, monotone between the keys */
  var SCRIPT = {
    battery: [[0, 31.0], [6, 32.1], [12, 33.9], [17, 35.9], [20, 37.15], [24, 37.9], [30, 38.7], [36, 39.45], [40, 40.1],
      [44, 40.5], [48, 40.35], [52, 39.2], [56, 37.8], [60, 36.3], [62.5, 35.4], [65, 34.85], [69, 34.3], [75, 33.9]],
    chip: [[0, 72], [8, 84], [15, 90], [20, 91], [22, 81], [38, 79], [40, 75], [43, 61], [60, 55], [65, 57], [68, 70], [75, 74]],
    ssd: [[0, 33], [20, 37], [40, 39], [60, 36.5], [75, 35]],
    load: [[0, 1], [15, 1.45], [75, 1.45]]
  };
  /* pressure is a level, so it steps */
  var PRESS = [[0, 1], [10, 2], [21, 1], [41, 0], [66, 1]];
  var TREND = [[0, 1.4], [20, 0.8], [44, 0.2], [48, -1.6], [66, -0.4]];

  function curve(keys) {
    /* Fritsch–Carlson monotone cubic */
    var n = keys.length, xs = keys.map(function (k) { return k[0]; }), ys = keys.map(function (k) { return k[1]; });
    var d = [], m = [];
    for (var i = 0; i < n - 1; i++) d.push((ys[i + 1] - ys[i]) / (xs[i + 1] - xs[i]));
    m[0] = d[0]; m[n - 1] = d[n - 2];
    for (i = 1; i < n - 1; i++) m[i] = d[i - 1] * d[i] <= 0 ? 0 : (d[i - 1] + d[i]) / 2;
    for (i = 0; i < n - 1; i++) {
      if (d[i] === 0) { m[i] = 0; m[i + 1] = 0; continue; }
      var a = m[i] / d[i], b = m[i + 1] / d[i], s = a * a + b * b;
      if (s > 9) { var t = 3 / Math.sqrt(s); m[i] = t * a * d[i]; m[i + 1] = t * b * d[i]; }
    }
    return function (x) {
      if (x <= xs[0]) return ys[0];
      if (x >= xs[n - 1]) return ys[n - 1];
      var k = 0;
      while (xs[k + 1] < x) k++;
      var hh = xs[k + 1] - xs[k], t = (x - xs[k]) / hh, t2 = t * t, t3 = t2 * t;
      return (2 * t3 - 3 * t2 + 1) * ys[k] + (t3 - 2 * t2 + t) * hh * m[k] + (-2 * t3 + 3 * t2) * ys[k + 1] + (t3 - t2) * hh * m[k + 1];
    };
  }
  function steps(keys) { return function (x) { var v = keys[0][1]; keys.forEach(function (k) { if (x >= k[0]) v = k[1]; }); return v; }; }
  var F = {};
  for (var k in SCRIPT) F[k] = curve(SCRIPT[k]);
  F.pressure = steps(PRESS);
  F.trend = steps(TREND);
  function r1(v) { return Math.round(v * 10) / 10; }
  function r2(v) { return Math.round(v * 100) / 100; }

  /* the pretend readings at drill second τ */
  function readings(tau) {
    return { battery: r2(F.battery(tau)), chip: r1(F.chip(tau)), ssd: r1(F.ssd(tau)), pressure: F.pressure(tau), trend: F.trend(tau), load: F.load(tau) };
  }

  var D = null;  /* the running drill */

  function fresh() {
    return { level: 0, levelSinceV: -1000, levelSinceTau: 0, targets: [], events: [], everPaused: false, lastTau: -1 };
  }

  /* one step of the story over a real snapshot; returns the pretend copy */
  function apply(raw, tau, mem, evT) {
    var L = raw.limits, R = readings(tau);
    var lim = function (k, d) { var v = num(L[k]); return v === null ? d : v; };
    var calm = lim("batteryCalm", 35), ease = lim("batteryEase", 37), pause = lim("batteryPause", 40);
    var d = {};
    for (var key in raw) d[key] = raw[key];
    d.drill = true;
    d.guard = Object.assign({}, raw.guard);
    d.sensors = Object.assign({}, raw.sensors, {
      battery: R.battery, chip: R.chip, ssd: R.ssd, pressure: R.pressure, pressureName: PRESSURE[R.pressure], trend: R.trend
    });
    if (num(raw.sensors.batteryVirtual) !== null) d.sensors.batteryVirtual = r1(R.battery + 8.2);
    var eta = R.trend >= 0.3 && R.battery < ease ? Math.round((ease - R.battery) / R.trend * 10) : null;
    d.sensors.etaMinutes = eta !== null && eta <= 60 ? eta : null;
    d.power = Object.assign({}, raw.power);

    /* the two busiest project jobs (kept once chosen) */
    var byPid = {};
    raw.processes.forEach(function (p) { byPid[p.pid] = p; });
    function eligible(p) { return p && p.project && !p.manual && !p.exempt && (p.status === "watched" || p.status === "slowed" || p.status === "paused"); }
    mem.targets = mem.targets.filter(function (pid) { return eligible(byPid[pid]); });
    if (mem.targets.length < TARGETS) {
      raw.processes.filter(function (p) { return eligible(p) && p.status === "watched" && mem.targets.indexOf(p.pid) < 0; })
        .sort(function (a, b) { return b.watts - a.watts; })
        .slice(0, TARGETS - mem.targets.length)
        .forEach(function (p) { mem.targets.push(p.pid); });
    }
    var tset = {}, copies = [];
    mem.targets.forEach(function (pid) { tset[pid] = 1; });
    d.processes = raw.processes.map(function (p) {
      if (!tset[p.pid]) return p;
      var c = Object.assign({}, p, { status: "watched", cpu: p.cpu * R.load, watts: p.watts * R.load });
      c.rawCpu = c.cpu;
      copies.push(c);
      return c;
    });

    /* the guard's decision, on its own (sped-up) clock */
    var vt = tau * SPEED;
    var g = { running: raw.guard.running, level: mem.level, levelName: HG.LEVELS[mem.level], levelSince: mem.levelSinceV, snoozedUntil: null };
    var evs = [];
    HG.sim.applyGuard({ t: vt, guard: g, limits: L, sensors: d.sensors, processes: copies }, { events: evs });
    if (g.level !== mem.level) {
      mem.level = g.level; mem.levelSinceV = vt; mem.levelSinceTau = tau;
      if (g.level === 2) mem.everPaused = true;
    }
    var names = copies.map(function (p) { return p.name; });
    var who = names.length ? names.join(" and ") : "project work";
    evs.forEach(function (e) {
      var text = e.kind === "pause" ? "PAUSE: battery " + fmt.temp(R.battery) + ", paused " + who :
        e.kind === "slow" ? "EASE: battery " + fmt.temp(R.battery) + ", moved " + who + " to the efficiency cores" :
        "all clear: battery " + fmt.temp(R.battery) + ", resumed " + who;
      mem.events.push({ t: evT, kind: e.kind, text: "drill · " + text, drill: true });
    });

    /* what holding them does to their power, and to the whole Mac's */
    var delta = 0;
    copies.forEach(function (c) {
      var p = byPid[c.pid];
      delete c.rawCpu;
      if (c.status === "paused") {
        c.cpu = 0; c.watts = 0; c.pcore = 0;
        c.why = "drill: paused because the pretend battery passed " + pause + " °C; it resumes once it's under " + calm + " °C";
      } else if (c.status === "slowed") {
        c.cpu = r1(c.cpu * 0.55); c.watts = Math.round(c.watts * 0.28 * 1000) / 1000; c.pcore = 3;
        c.why = "drill: moved to the efficiency cores because the pretend battery passed " + ease + " °C";
      } else {
        c.cpu = r1(c.cpu); c.watts = Math.round(c.watts * 1000) / 1000;
      }
      delta += c.watts - p.watts;
    });
    if (num(d.power.system) !== null) d.power.system = r1(Math.max(0, d.power.system + delta));
    if (num(d.power.processes) !== null) d.power.processes = r2(Math.max(0, d.power.processes + delta));
    d.processes = d.processes.slice().sort(function (a, b) { return b.watts - a.watts; });

    d.guard.level = mem.level;
    d.guard.levelName = HG.LEVELS[mem.level];
    d.guard.reason = g.reason;
    d.guard.levelSince = num(raw.t) !== null ? raw.t - (tau - mem.levelSinceTau) : null;
    d.guard.warnings = mem.level === 0 && d.sensors.etaMinutes !== null && d.sensors.etaMinutes <= 15
      ? ["battery warming " + R.trend.toFixed(1) + " °C per 10 min, " + ease + " °C in about " + d.sensors.etaMinutes + " min"] : [];
    d.events = raw.events.concat(mem.events).slice(-200);
    mem.lastTau = tau;
    mem.who = who;
    mem.reading = R;
    mem.limits = { calm: calm, ease: ease, pause: pause };
    return d;
  }

  /* ---------- the five stages, told from what the guard actually did ---------- */
  function stage(mem, tau) {
    var L = mem.limits || { calm: 35, ease: 37, pause: 40 }, R = mem.reading || readings(tau), who = mem.who || "project work";
    var b = fmt.temp(R.battery);
    if (mem.level === 0 && !mem.everPaused && tau < 45) return [1, "Warming", "A heavy job is heating the battery: " + b + " and climbing. The guard is watching."];
    if (mem.level === 1) return [2, "Slow", "Past " + L.ease + " °C: the guard moved " + who + " to the efficiency cores. They keep running, slower and cooler."];
    if (mem.level === 2 && R.battery >= L.pause - 0.3 && tau < 50) return [3, "Pause", "Past " + L.pause + " °C: the guard paused " + who + ". Frozen in place, memory kept."];
    if (mem.level === 2) return [4, "Cool down", "With the work paused the battery cools: " + b + ". The guard waits for " + L.calm + " °C."];
    return [5, "Resume", "Under " + L.calm + " °C: " + who + " resumed where they left off. Nothing was really paused."];
  }

  /* ---------- clock: drill seconds, counted only while you can see the page ---------- */
  function elapsed() {
    if (!D) return 0;
    if (D.clock) return D.clock();
    return D.acc + (D.since ? (performance.now() - D.since) / 1000 : 0);
  }

  function filter(snap) {
    if (!D) return snap;
    var tau = elapsed();
    if (tau >= LENGTH) { end(true); return snap; }
    if (!snap.guard.running) return snap;
    var d = apply(snap, tau, D.mem, num(snap.t) !== null ? snap.t : Date.now() / 1000);
    D.stage = stage(D.mem, tau);
    return d;
  }

  /* start at second `at` (0–74): the story up to there is replayed so the
     guard's state, the log and the sparklines all agree */
  function start(opts) {
    opts = opts || {};
    if (D) end(false);
    var raw = HG.store.raw();
    var at = HG.clamp(num(opts.at) || 0, 0, LENGTH - 1);
    D = { acc: at, since: HG.visible() ? performance.now() : 0, clock: opts.clock || null, mem: fresh(), stage: null };
    if (raw && at > 0) {
      var now = num(raw.t) !== null ? raw.t : Date.now() / 1000;
      for (var s = 0; s < at; s += 1) apply(raw, s, D.mem, now - (at - s));
      rewriteSeries(raw, at);
    }
    D.offFilter = HG.addSnapshotFilter(filter);
    D.offVis = HG.on("visibility", function (v) {
      if (!D) return;
      if (v) D.since = performance.now();
      else { D.acc += D.since ? (performance.now() - D.since) / 1000 : 0; D.since = 0; }
    });
    /* the banner moves once per reading (the drill's own clock keeps time),
       so a tab that doesn't animate keeps no animation loop running */
    D.offSnap = HG.on("snapshot", banner);
    document.addEventListener("keydown", onKey);
    buildBanner();
    HG.store.reapply();
    banner();
    HG.emit("drill", true);
    setTimeout(function () { if (D) HG.send({ cmd: "drill", on: true }); }, 0);
  }

  /* the last `at` seconds of the sparklines become the pretend ones */
  function rewriteSeries(raw, at) {
    var series = HG.store.series(), t1 = raw.t, m = fresh();
    var pts = series.filter(function (p) { return p.t > t1 - at && p.t <= t1; });
    pts.forEach(function (p) {
      var tau = at - (t1 - p.t);
      var R = readings(tau);
      apply(raw, tau, m, p.t);
      if (!p.raw) p.raw = { t: p.t, battery: p.battery, chip: p.chip, ssd: p.ssd, pressure: p.pressure, system: p.system, level: p.level };
      p.battery = R.battery; p.chip = R.chip; p.ssd = R.ssd; p.pressure = R.pressure; p.level = m.level;
    });
  }

  function end(inUpdate) {
    if (!D) return;
    var d = D;
    D = null;
    d.offFilter(); d.offVis(); d.offSnap();
    document.removeEventListener("keydown", onKey);
    HG.store.unfilterSeries();
    var b = HG.shell && HG.shell.banner && HG.shell.banner();
    if (b) { b.hidden = true; b.textContent = ""; }
    if (!inUpdate) HG.store.reapply();
    HG.emit("drill", false);
    setTimeout(function () { HG.send({ cmd: "drill", on: false }); }, 0);
  }

  function onKey(e) {
    if (e.key === "Escape" && D) end(false);
  }

  /* ---------- the banner: unmistakably pretend, always on screen ----------
     One line on the grid (tag, stage, a track of the 75 seconds coloured by
     what the guard does there, the clock, exit), and the stage's caption. */
  var B = null;
  function buildBanner() {
    var el = HG.shell && HG.shell.banner && HG.shell.banner();
    if (!el) { B = null; return; }
    el.textContent = "";
    B = { el: el, st: {} };
    el.appendChild(B.line = h("div", { "class": "banner-line" }));
    el.appendChild(B.cap = h("div", { "class": "db-cap gl tone-text" }));
    B.line.addEventListener("click", function (e) { if (e.target.closest(".db-exit")) end(false); });
    el.hidden = false;
  }
  function mmss(s) { s = Math.max(0, Math.floor(s)); return Math.floor(s / 60) + ":" + (s % 60 < 10 ? "0" : "") + (s % 60); }
  var ZONES = [[20, "tone-amber dimmed"], [40, "tone-amber"], [65, "tone-red"], [LENGTH, "tone-green"]];
  function banner() {
    if (!D || !B) return;
    var G = HG.grid, tau = Math.min(LENGTH, elapsed());
    var st = D.stage || stage(D.mem, tau);
    HG.attr(B.el, "data-stage", String(st[0]));
    var C = G.cols(B.line.clientWidth);
    if (C >= 40) {
      var b = new G.Buf(C, 1), x = 0;
      x = b.put(x, 0, " DRILL ", "rv-amber db-word");
      x = b.put(x + 2, 0, "pretend · nothing is really paused", "tone-amber db-sub");
      var stepTone = st[0] === 2 ? "tone-amber" : st[0] === 3 || st[0] === 4 ? "tone-red" : st[0] === 5 ? "tone-green" : "tone-amber";
      x = b.put(x + 4, 0, st[0] + "/5 ", "tone-dim db-step");
      x = b.put(x, 0, st[1].toUpperCase(), stepTone + " db-step");
      var exit = G.group("button", "db-exit", { title: "Back to the real readings (Esc)" });
      var ex = "[exit drill · esc]", clock = mmss(tau) + " / " + mmss(LENGTH);
      var right = C - G.width(ex);
      b.put(right, 0, "[", "tone-dim", { g: exit });
      b.put(right + 1, 0, "exit drill · esc", "tone-amber", { g: exit });
      b.put(C - 1, 0, "]", "tone-dim", { g: exit });
      var cx = right - 3 - G.width(clock);
      b.put(cx, 0, clock, "tone-text db-clock");
      var tw = Math.min(40, cx - 3 - (x + 4));
      if (tw >= 10) {
        var tx = cx - 2 - tw - 2;
        b.put(tx, 0, "▕", "tone-dim");
        for (var i = 0; i < tw; i++) {
          var t = (i + 0.5) / tw * LENGTH, z = ZONES.filter(function (zz) { return t < zz[0]; })[0] || ZONES[3];
          b.set(tx + 1 + i, 0, t <= tau ? "█" : "░", z[1] + (t <= tau ? " db-done" : " db-todo"));
        }
        b.put(tx + 1 + tw, 0, "▏", "tone-dim");
      }
      G.paint(B.line, b, B.st);
    }
    if (B.capText !== st[2]) {
      var first = B.capText == null;
      B.capText = st[2];
      B.cap.textContent = " " + st[2];
      if (first) { B.cap.style.transition = "none"; B.cap.classList.add("is-in"); void B.cap.offsetWidth; B.cap.style.transition = ""; }
      else {
        B.cap.classList.remove("is-in");
        void B.cap.offsetWidth;        /* fade the new caption in (300 ms) */
        B.cap.classList.add("is-in");
      }
    }
  }

  HG.drill = {
    start: start,
    stop: function () { end(false); },
    active: function () { return !!D; },
    elapsed: elapsed,
    LENGTH: LENGTH,
    readings: readings
  };
})();
