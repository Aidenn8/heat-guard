/* Simulator: when the page runs without the native app it makes its own
   snapshots, once per second, from HG.SAMPLE (or a frozen ?sample= variant).
   Watts jitter, builds come and go, the encode finishes and starts again, and
   the guard's rules are emulated so manual pause / slow / resume, snooze and
   "never touch" all behave. It stops whenever the page is hidden. */
(function () {
  "use strict";
  var HG = window.HG, num = HG.num;
  var sim = (HG.sim = {});
  var st = null;

  var PRESSURE = ["nominal", "moderate", "heavy", "trapping", "sleeping"];

  function nowS() { return Date.now() / 1000; }
  function gauss(r) { return (r() + r() + r() - 1.5) / 1.5; }

  /* shift every timestamp so the snapshot reads as "now" */
  function rebase(s, now) {
    var off = now - s.t;
    function sh(v) { return num(v) === null ? v : v + off; }
    s.t = now;
    var g = s.guard;
    g.levelSince = sh(g.levelSince); g.lastCheck = sh(g.lastCheck); g.nextCheck = sh(g.nextCheck);
    g.snoozedUntil = sh(g.snoozedUntil);
    s.processes.forEach(function (p) { p.started = sh(p.started); });
    s.events.forEach(function (e) { e.t = sh(e.t); });
    return s;
  }

  function copySnap(s) {
    var o = {};
    for (var k in s) o[k] = s[k];
    o.guard = Object.assign({}, s.guard, { warnings: s.guard.warnings.slice() });
    o.sensors = Object.assign({}, s.sensors);
    o.power = Object.assign({}, s.power);
    o.limits = Object.assign({}, s.limits, { roots: s.limits.roots.slice() });
    o.self = Object.assign({}, s.self);
    o.processes = s.processes.map(function (p) { return Object.assign({}, p); });
    o.events = s.events.slice(-200);
    return o;
  }

  /* ---------- the guard's rules, emulated ---------- */
  function why(p, s) {
    var L = s.limits, b = num(s.sensors.battery);
    if (p.excluded) return "you asked the guard never to touch " + p.name;
    if (p.manual && p.status === "paused") return "paused by you; it stays paused until you resume it";
    if (p.manual && p.status === "slowed") return "slowed by you; it stays on the efficiency cores until you resume it";
    if (p.status === "paused")
      return "paused because the battery is at " + HG.fmt.temp(b) + " (the guard pauses at " + L.batteryPause +
        " °C); it resumes once the battery is under " + L.batteryCalm + " °C";
    if (p.status === "slowed") {
      if ((s.guard.level || 0) >= 2 && p.canPause === false)
        return "slowed, not paused: it was typed into a terminal, and pausing it would take the terminal away from you";
      return "moved to the efficiency cores because the battery is at " + HG.fmt.temp(b) + " (the guard slows at " + L.batteryEase + " °C)";
    }
    if (p.exempt) return "you resumed it, so the guard leaves it alone until it exits";
    if (p.status === "watched") return "working in " + p.folder + " and using " + Math.round(p.cpu) + "% CPU";
    if (p.status === "idle") return "using under " + L.minCPUPercent + "% CPU, so the guard leaves it be";
    return p.why;
  }

  /* level from the sensors, with the real guard's hysteresis: step up at once,
     step down only when clearly cooler and at least a minute after a change */
  sim.applyGuard = function (s, mem) {
    var g = s.guard, L = s.limits, se = s.sensors, t = s.t;
    if (!g.running) return s;
    var b = num(se.battery), chip = num(se.chip), pr = num(se.pressure);
    var want = 0;
    if ((b !== null && b >= L.batteryPause) || (pr !== null && pr >= L.pressurePause)) want = 2;
    else if ((b !== null && b >= L.batteryEase) || (chip !== null && chip >= L.chipEase)) want = 1;
    var level = num(g.level) || 0, prev = level;
    if (want > level) level = want;
    else if (want < level) {
      var calm = (b === null || b < L.batteryCalm) && (chip === null || chip < L.chipCalm);
      if (calm && t - (g.levelSince || 0) >= 60) level = want;
    }
    var snoozed = num(g.snoozedUntil) !== null && g.snoozedUntil > t;
    if (level !== prev) {
      g.level = level;
      g.levelName = HG.LEVELS[level];
      g.levelSince = t;
      mem.events.push({ t: t, kind: level > prev ? (level === 2 ? "pause" : "slow") : "resume",
        text: level > prev ? g.levelName + ": battery " + HG.fmt.temp(b) + (level === 2 ? ", pausing project work" : ", moving project work to the efficiency cores")
          : (level ? "EASE again: battery " + HG.fmt.temp(b) : "all clear: battery " + HG.fmt.temp(b) + ", resuming project work") });
    }
    g.reason = level === 2 ? "battery " + HG.fmt.temp(b) + ", at or above " + L.batteryPause + " °C"
      : level === 1 ? "battery " + HG.fmt.temp(b) + ", at or above " + L.batteryEase + " °C"
      : snoozed ? "snoozed, so nothing is slowed or paused" : "all clear";
    s.processes.forEach(function (p) {
      if (p.manual || p.excluded) return;
      var busy = (p.rawCpu != null ? p.rawCpu : p.cpu) >= L.minCPUPercent;
      var eligible = p.project && !p.exempt && (p.status === "watched" || p.status === "slowed" || p.status === "paused");
      if (!eligible) return;
      if (level === 0 || snoozed) { p.status = busy ? "watched" : "idle"; return; }
      if (p.status === "watched" && !busy) return;
      p.status = level === 2 && p.canPause !== false ? "paused" : "slowed";
    });
    return s;
  };

  /* ---------- live dynamics ---------- */
  function setup(base, frozen) {
    var r = HG.sampleKit.rng(Math.floor(Math.random() * 1e9));
    var s = rebase(HG.clone(base), nowS());
    var mem = {
      r: r, frozen: frozen, events: [], excluded: {}, nextPid: 93000,
      restBase: Math.max(2.5, (num(s.power.system) || 9) - (num(s.power.processes) || 0)),
      nextBurst: s.t + 25 + r() * 30, ffmpegEnds: s.t + 140 + r() * 80, ffmpegBack: null
    };
    s.processes.forEach(function (p) {
      p.base = { watts: p.watts, cpu: p.cpu, pcore: p.pcore };
      p.m = 1;
      if (p.status === "watched" || p.status === "slowed" || p.status === "paused") p.rawCpu = p.cpu;
    });
    return { snap: s, mem: mem };
  }

  function spawn(s, mem, def) {
    var p = Object.assign({
      pid: mem.nextPid += 3 + Math.floor(mem.r() * 30), ppid: 1, manual: false, exempt: false, canPause: true,
      started: s.t, mem: Math.round((120 + mem.r() * 500) * 1048576), status: "watched"
    }, def);
    p.base = { watts: def.watts, cpu: def.cpu, pcore: def.pcore };
    p.m = 1;
    p.rawCpu = def.cpu;
    s.processes.push(p);
    return p;
  }

  function step(S) {
    var s = S.snap, mem = S.mem, r = mem.r, t = nowS();
    var dt = HG.clamp(t - s.t, 0.2, 5);
    s.t = t;
    if (!mem.frozen) {
      /* builds come and go */
      if (t >= mem.nextBurst) {
        var n = 2 + Math.floor(r() * 2), life = 16 + r() * 22;
        var crates = ["glam", "wgpu", "naga", "image", "raycaster"];
        for (var i = 0; i < n; i++) {
          var cpu = 70 + r() * 28;
          spawn(s, mem, {
            name: "rustc", ppid: 90398, canPause: false,
            cmd: "rustc --crate-name " + crates[Math.floor(r() * crates.length)] + " --edition=2021 -C opt-level=3",
            folder: "~/Desktop/code/raycaster", project: "raycaster",
            cpu: cpu, pcore: 58 + r() * 14, watts: cpu * 0.0135, ends: t + life * (0.7 + r() * 0.5)
          });
        }
        mem.events.push({ t: t, kind: "info", text: "new project work: " + n + " rustc processes in ~/Desktop/code/raycaster" });
        mem.nextBurst = t + 70 + r() * 50;
      }
      /* the encode finishes, then a new one starts a minute later */
      var ff = s.processes.filter(function (p) { return p.name === "ffmpeg"; })[0];
      if (ff && t >= mem.ffmpegEnds && !ff.manual && ff.status !== "paused") {
        ff.ends = t;
        mem.ffmpegBack = t + 50 + r() * 30;
        mem.events.push({ t: t, kind: "info", text: "ffmpeg in ~/Documents/renders finished" });
      }
      if (!ff && mem.ffmpegBack && t >= mem.ffmpegBack) {
        var take = 1124 + Math.floor(r() * 50);
        spawn(s, mem, {
          name: "ffmpeg", ppid: 80301,
          cmd: "ffmpeg -i ~/Documents/renders/dailies-" + take + ".mov -c:v libx265 -crf 22 -preset slow ~/Documents/renders/out/dailies-" + take + ".mp4",
          folder: "~/Documents/renders", project: "renders", cpu: 92, pcore: 55, watts: 1.42
        });
        mem.ffmpegBack = null;
        mem.ffmpegEnds = t + 160 + r() * 90;
        mem.events.push({ t: t, kind: "info", text: "new project work: ffmpeg in ~/Documents/renders" });
      }
      s.processes = s.processes.filter(function (p) { return !(p.ends && t >= p.ends); });

      /* jitter: each busy process wanders around its own level */
      s.processes.forEach(function (p) {
        if (!p.base) return;
        if (p.base.watts < 0.04) {
          if (r() < 0.04) { p.watts = Math.round(p.base.watts * (0.6 + r() * 0.8) * 1000) / 1000; }
          return;
        }
        p.m += (1 - p.m) * 0.18 * dt + gauss(r) * 0.07;
        if (p.name === "node" && p.project && r() < 0.015) p.m = 2.4; /* a rebuild */
        if (p.name.indexOf("Chrome Helper") === 0 && r() < 0.02) p.m = 1.9;
        p.m = HG.clamp(p.m, 0.35, 2.8);
        var cpu = p.base.cpu * p.m, watts = p.base.watts * Math.pow(p.m, 1.15);
        var pcore = HG.clamp(p.base.pcore + gauss(r) * 4, 0, 100);
        p.rawCpu = cpu;
        if (p.status === "paused") { cpu = 0; watts = 0; pcore = 0; }
        else if (p.status === "slowed") { cpu *= 0.55; watts *= 0.28; pcore = 2 + r() * 3; }
        p.cpu = Math.round(cpu * 10) / 10;
        p.watts = Math.round(watts * 1000) / 1000;
        p.pcore = Math.round(pcore);
        if (p.status === "watched" || p.status === "idle") {
          if (p.project && !p.exempt && !p.excluded && p.canPause !== undefined) {
            p.status = p.cpu >= s.limits.minCPUPercent ? "watched" : "idle";
          }
        }
      });

      /* sensors follow the load */
      var sum = 0;
      s.processes.forEach(function (p) { sum += p.watts; });
      var system = mem.restBase + gauss(r) * 0.25 + sum;
      s.power.system = Math.round(system * 10) / 10;
      var se = s.sensors;
      if (num(se.chip) !== null) se.chip = Math.round((se.chip + ((38 + 2.5 * system) - se.chip) * 0.12 + gauss(r) * 0.3) * 10) / 10;
      if (num(se.battery) !== null) {
        var target = 28.1 + 0.17 * system;
        se.battery = Math.round((se.battery + (target - se.battery) * 0.004 * dt + gauss(r) * 0.012) * 100) / 100;
      }
      if (num(se.ssd) !== null) se.ssd = Math.round((se.ssd + ((29 + 0.3 * system) - se.ssd) * 0.02 + gauss(r) * 0.08) * 10) / 10;
      if (num(se.chip) !== null) {
        var pr = se.chip < 62 ? 0 : se.chip < 84 ? 1 : se.chip < 100 ? 2 : 3;
        if (pr !== se.pressure && r() < 0.5) { se.pressure = pr; se.pressureName = PRESSURE[pr]; }
      }
      var tr = trend();
      if (tr !== null && num(se.battery) !== null) {
        se.trend = Math.round(tr * 10) / 10;
        var ease = s.limits.batteryEase;
        se.etaMinutes = tr >= 0.3 && se.battery < ease ? Math.round((ease - se.battery) / tr * 10) : null;
        if (se.etaMinutes !== null && se.etaMinutes > 60) se.etaMinutes = null;
      }
      if (num(se.batteryVirtual) !== null && num(se.battery) !== null) se.batteryVirtual = Math.round((se.battery + 8.2) * 10) / 10;
      s.self.appWatts = Math.round((0.05 + Math.abs(gauss(r)) * 0.02) * 100) / 100;
      s.self.appCPU = Math.round((2.0 + Math.abs(gauss(r)) * 0.8) * 10) / 10;
    }

    /* the guard checks on its own schedule */
    var g = s.guard;
    if (g.running && num(g.nextCheck) !== null && t >= g.nextCheck) {
      g.lastCheck = t;
      g.nextCheck = t + (num(g.interval) || 20);
      if (!mem.frozen) sim.applyGuard(s, mem);
    }
    if (num(g.snoozedUntil) !== null && t >= g.snoozedUntil) {
      g.snoozedUntil = null;
      mem.events.push({ t: t, kind: "guard", text: "snooze ended, watching again" });
      if (!mem.frozen) sim.applyGuard(s, mem);
    }
    if (!mem.frozen) {
      s.processes.forEach(function (p) { p.why = why(p, s); });
      HG.sampleKit.recalc(s);
    }
    if (mem.events.length) { s.events = s.events.concat(mem.events).slice(-200); mem.events = []; }
  }

  /* least-squares slope of the battery over the last 10 minutes, °C per 10 min */
  function trend() {
    var pts = HG.store.series().filter(function (p) { return p.battery !== null; });
    if (pts.length < 30) return null;
    var t0 = pts[pts.length - 1].t - 600;
    pts = pts.filter(function (p) { return p.t >= t0; });
    var n = pts.length, sx = 0, sy = 0, sxx = 0, sxy = 0;
    pts.forEach(function (p) { var x = p.t - t0; sx += x; sy += p.battery; sxx += x * x; sxy += x * p.battery; });
    var den = n * sxx - sx * sx;
    return den ? (n * sxy - sx * sy) / den * 600 : null;
  }

  function publish() {
    if (!st) return;
    var out = copySnap(st.snap);
    out.processes.forEach(function (p) { delete p.base; delete p.m; delete p.rawCpu; delete p.ends; delete p.excluded; });
    window.heat.update(out);
  }

  /* ten minutes of plausible history for the sparklines, ending at "now" */
  function backfill(s) {
    var r = HG.sampleKit.rng(99), rows = [], se = s.sensors;
    var tr = num(se.trend) || 0;
    var b = num(se.battery), c = num(se.chip), d = num(se.ssd), pr = num(se.pressure), w = num(s.power.system);
    var cw = 0, cb = 0;
    for (var i = 600; i >= 1; i--) {
      cw += gauss(r) * 0.18; cw *= 0.96;
      cb += gauss(r) * 0.006; cb *= 0.995;
      var k = i / 600;
      rows.push({
        t: s.t - i,
        battery: b === null ? null : Math.round((b - tr * k + cb) * 100) / 100,
        chip: c === null ? null : Math.round((c + cw * 1.6) * 10) / 10,
        ssd: d === null ? null : Math.round((d - k * 0.4 + cw * 0.2) * 10) / 10,
        pressure: pr === null ? null : HG.clamp(pr + (r() < 0.05 ? -1 : 0), 0, 4),
        system: w === null ? null : Math.round(Math.max(1, w + cw * 1.6) * 10) / 10,
        level: num(s.guard.level)
      });
    }
    HG.store.backfill(rows);
  }

  /* ---------- commands from the page ---------- */
  sim.handle = function (cmd) {
    if (!st || !cmd) return;
    var s = st.snap, mem = st.mem, t = nowS();
    function find(pid) { return s.processes.filter(function (p) { return p.pid === pid; })[0]; }
    var p;
    switch (cmd.cmd) {
      case "pause":
      case "slow":
        p = find(cmd.pid);
        if (!p || !s.guard.running) return;
        if (cmd.cmd === "pause" && p.canPause === false) return;
        p.status = cmd.cmd === "pause" ? "paused" : "slowed";
        p.manual = true;
        mem.events.push({ t: t, kind: "manual", text: (cmd.cmd === "pause" ? "paused " : "slowed ") + p.name + " (pid " + p.pid + ") because you asked" });
        applyHoldNow(p);
        break;
      case "resume":
        p = find(cmd.pid);
        if (!p) return;
        if (!p.manual) p.exempt = true;
        p.manual = false;
        p.status = (p.rawCpu || p.cpu) >= s.limits.minCPUPercent ? "watched" : "idle";
        if (p.base) { p.cpu = p.base.cpu; p.watts = p.base.watts; p.pcore = p.base.pcore; }
        mem.events.push({ t: t, kind: "resume", text: "resumed " + p.name + " (pid " + p.pid + ") because you asked" });
        break;
      case "snooze":
        var m = num(cmd.minutes) || 0;
        s.guard.snoozedUntil = m > 0 ? t + Math.min(m, 1440) * 60 : null;
        mem.events.push({ t: t, kind: "guard", text: m > 0 ? "snoozed for " + HG.fmt.duration(m * 60) + ": nothing will be slowed or paused" : "snooze turned off, watching again" });
        sim.applyGuard(s, mem);
        break;
      case "exclude":
      case "include":
        var on = cmd.cmd === "exclude";
        if (on) mem.excluded[cmd.name] = 1; else delete mem.excluded[cmd.name];
        s.processes.forEach(function (q) {
          if (q.name !== cmd.name) return;
          if (on) { q.excluded = true; q.status = "protected"; q.manual = false; if (q.base) { q.cpu = q.base.cpu; q.watts = q.base.watts; } }
          else { q.excluded = false; q.status = (q.rawCpu || q.cpu) >= s.limits.minCPUPercent && q.project ? "watched" : "idle"; }
        });
        mem.events.push({ t: t, kind: "guard", text: on ? "you asked the guard never to touch " + cmd.name : cmd.name + " can be slowed or paused again" });
        break;
      case "history":
        var hours = HG.clamp(num(cmd.hours) || 1, 0.1, 24 * 7);
        setTimeout(function () { window.heat.history(history(hours)); }, 30);
        return;
      case "open":
        mem.events.push({ t: t, kind: "info", text: "would open the " + (cmd.what === "logs" ? "log folder" : "settings file") + " (demo data: nothing to open)" });
        break;
      case "drill":
        s.drill = !!cmd.on;
        break;
      default:
        return;
    }
    s.processes.forEach(function (q) { q.why = why(q, s); });
    HG.sampleKit.recalc(s);
    if (mem.events.length) { s.events = s.events.concat(mem.events).slice(-200); mem.events = []; }
    publish();
  };
  function applyHoldNow(p) {
    if (p.status === "paused") { p.cpu = 0; p.watts = 0; p.pcore = 0; }
    else if (p.status === "slowed") { p.cpu = Math.round(p.cpu * 0.55 * 10) / 10; p.watts = Math.round(p.watts * 0.28 * 1000) / 1000; p.pcore = 3; }
  }

  /* calm history: this Mac has never been hot, so neither is the demo's past */
  function history(hours) {
    var n = Math.min(720, Math.max(60, Math.round(hours * 60))), span = hours * 3600, t1 = nowS();
    var r = HG.sampleKit.rng(Math.round(hours * 1000)), rows = [];
    var b = 29.6, c = 55, w = 9;
    for (var i = 0; i < n; i++) {
      var t = t1 - span + (i / (n - 1)) * span;
      var day = Math.sin((t / 86400) * Math.PI * 2 - 1.2);
      w = HG.clamp(w + gauss(r) * 1.2 + (9 + day * 4 - w) * 0.08, 3, 24);
      c = HG.clamp(36 + 2.5 * w + gauss(r) * 3, 35, 104);
      b = HG.clamp(b + ((28 + 0.17 * w) - b) * 0.05 + gauss(r) * 0.05, 26, 31.4);
      rows.push({
        t: t, level: 0, pressure: c < 62 ? 0 : c < 84 ? 1 : 2, chip: Math.round(c * 10) / 10,
        battery: Math.round(b * 100) / 100, systemW: Math.round(w * 10) / 10,
        topName: w > 11 ? "python3.11" : "Google Chrome Helper (Renderer)", topW: Math.round(Math.max(0.2, w - 7) * 100) / 100,
        eased: 0, paused: 0
      });
    }
    return { hours: hours, rows: rows, events: st ? st.snap.events.filter(function (e) { return e.t >= t1 - span; }) : [] };
  }

  /* ---------- lifecycle ---------- */
  var timer = 0, offVis = null;
  function run() {
    if (timer || !st) return;
    timer = setInterval(function () { step(st); publish(); }, 1000);
  }
  function halt() { clearInterval(timer); timer = 0; }

  sim.start = function (opts) {
    opts = opts || {};
    sim.stop();
    var base = (opts.sample && HG.SAMPLES[opts.sample]) || HG.SAMPLE;
    st = setup(base, !!opts.sample);
    st.name = opts.sample || null;
    backfill(st.snap);
    publish();
    offVis = HG.on("visibility", function (v) {
      if (v) { step(st); publish(); run(); } else halt();
    });
    if (HG.visible()) run();
  };
  sim.stop = function () {
    halt();
    if (offVis) { offVis(); offVis = null; }
    st = null;
  };
  sim.running = function () { return !!timer; };
  sim.snapshot = function () { return st ? copySnap(st.snap) : null; };
})();
