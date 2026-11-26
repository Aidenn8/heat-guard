/* The app chrome: header (brand, tabs, live readouts, snooze), the view area
   and the status bar. Boots the page: inside the native app it waits for
   window.heat.update(); opened from disk it starts the simulator. */
(function () {
  "use strict";
  var HG = window.HG, fmt = HG.fmt, h = HG.h, num = HG.num;
  var S = null;

  /* a tiny pixel flame, drawn on an 8×10 grid */
  var FLAME = [
    "...o....",
    "...oo...",
    "..ooo...",
    "..oooo..",
    ".ooyoo..",
    ".oyyoo.o",
    "ooyyyooo",
    "ooyyyyoo",
    ".oyyyyo.",
    "..oooo.."
  ];
  function brandIcon() {
    var svg = HG.s("svg", { viewBox: "0 0 8 10", width: 16, height: 20, "class": "brand-ico", "shape-rendering": "crispEdges" });
    FLAME.forEach(function (row, y) {
      for (var x = 0; x < row.length; x++) {
        if (row[x] === ".") continue;
        HG.s("rect", { x: x, y: y, width: 1, height: 1, "class": row[x] === "y" ? "px-core" : "px-edge" }, svg);
      }
    });
    return svg;
  }
  function icon(paths) {
    var svg = HG.s("svg", { viewBox: "0 0 16 16", width: 14, height: 14, "aria-hidden": "true" });
    paths.forEach(function (d) { HG.s("path", { d: d }, svg); });
    return svg;
  }

  function start(opts) {
    opts = opts || {};
    var root = opts.root || document.getElementById("app");
    if (S) return S;
    S = { root: root, views: {}, current: null, mode: opts.sim === false ? (HG.bridge() ? "live" : "test") : "demo" };
    if (HG.bridge()) S.mode = "live";
    root.classList.add("hg-app");
    root.innerHTML = "";

    /* header */
    S.tabs = h("nav", { "class": "tabs", "aria-label": "Views" });
    S.sysVal = h("span", { "class": "ro-val" });
    S.batVal = h("span", { "class": "ro-val" });
    S.pill = h("span", { "class": "live-pill" });
    S.snoozeBtn = h("button", { "class": "chipbtn snooze", type: "button", "aria-haspopup": "menu" });
    S.snoozeMenu = h("div", { "class": "menu", role: "menu", hidden: true });
    [[15, "for 15 min"], [60, "for 1 hour"], [180, "for 3 hours"], [0, "turn snooze off"]].forEach(function (m) {
      var b = h("button", { type: "button", role: "menuitem", "data-min": m[0], text: m[1] });
      b.addEventListener("click", function () {
        S.snoozeMenu.hidden = true;
        if (drillOn()) return;            /* the drill promises nothing real changes */
        HG.send({ cmd: "snooze", minutes: m[0] });
      });
      S.snoozeMenu.appendChild(b);
    });
    S.snoozeBtn.addEventListener("click", function (e) {
      e.stopPropagation();
      if (drillOn()) { S.snoozeMenu.hidden = true; return; }
      S.snoozeMenu.hidden = !S.snoozeMenu.hidden;
    });
    document.addEventListener("click", function () { S.snoozeMenu.hidden = true; });
    S.drillBtn = h("button", { "class": "chipbtn drill-btn", type: "button" }, [
      drillIcon(), S.drillTxt = h("span", { text: "Drill" })
    ]);
    S.drillBtn.addEventListener("click", function () {
      if (!HG.drill) return;
      if (HG.drill.active()) HG.drill.stop(); else HG.drill.start({ at: 0 });
    });
    S.selfVal = h("span", { "class": "self" });
    var cfg = h("button", { "class": "icon-btn", type: "button", title: "Open the settings file" },
      icon(["M2 4h7M12 4h2M2 12h2M7 12h7", "M9 2.5v3h3v-3z", "M4 10.5v3h3v-3z"]));
    var logs = h("button", { "class": "icon-btn", type: "button", title: "Open the log folder" },
      icon(["M3 2h7l3 3v9H3z", "M10 2v3h3", "M5.5 8h5M5.5 10.5h5"]));
    cfg.addEventListener("click", function () { if (!drillOn()) HG.send({ cmd: "open", what: "config" }); });
    logs.addEventListener("click", function () { if (!drillOn()) HG.send({ cmd: "open", what: "logs" }); });
    S.openBtns = [[cfg, "Open the settings file"], [logs, "Open the log folder"]];

    S.header = h("header", { "class": "top" }, [
      h("div", { "class": "brand" }, [brandIcon(), h("span", { "class": "brand-name", text: "heat" }),
        h("span", { "class": "brand-sub", text: "guard console" })]),
      S.tabs,
      h("div", { "class": "top-right" }, [
        h("div", { "class": "ro" }, [h("span", { "class": "lbl", text: "Whole Mac" }), S.sysVal]),
        h("div", { "class": "ro" }, [h("span", { "class": "lbl", text: "Battery" }), S.batVal]),
        S.pill,
        h("div", { "class": "snooze-wrap" }, [S.snoozeBtn, S.snoozeMenu]),
        S.drillBtn,
        S.selfVal,
        cfg, logs
      ])
    ]);
    S.banner = h("div", { "class": "drill-banner", hidden: true, role: "status" });
    S.view = h("main", { "class": "view" });
    S.status = h("footer", { "class": "statusbar" }, [
      S.stGuard = h("span", { "class": "st-guard" }),
      S.stStale = h("span", { "class": "st-stale" }),
      S.stRoots = h("span", { "class": "st-roots" }),
      h("span", { "class": "st-fill" }),
      S.stSelf = h("span", { "class": "st-self" }),
      S.stPower = h("span", { "class": "st-power" })
    ]);
    S.waiting = h("div", { "class": "waiting", text: "Waiting for the first reading…" });
    root.appendChild(S.header);
    root.appendChild(S.banner);
    root.appendChild(S.view);
    root.appendChild(S.status);
    S.view.appendChild(S.waiting);

    HG.on("visibility", function (v) {
      document.documentElement.classList.toggle("is-hidden", !v);
      clearInterval(S.tickTimer);
      S.tickTimer = v ? setInterval(tick, 1000) : 0;
      if (v) tick();
    });
    HG.on("drill", drillChanged);
    S.tickTimer = HG.visible() ? setInterval(tick, 1000) : 0;
    HG.on("tabs", renderTabs);
    HG.on("tab:show", show);
    HG.on("snapshot", onSnapshot);
    renderTabs();
    var want = HG.params.tab && HG.tabs.get(HG.params.tab) ? HG.params.tab : "flow";
    show(want);

    if (opts.sim !== false && !HG.bridge() && HG.sim) {
      HG.sim.start({ sample: opts.sample || null });
    }
    /* a reading that arrived before the shell existed still belongs in the header */
    var cur = HG.store.get();
    if (cur) onSnapshot(cur);
    drillChanged();
    return S;
  }

  function drillIcon() {
    /* a small thermometer with a dashed outline: "pretend heat" */
    var svg = HG.s("svg", { viewBox: "0 0 12 14", width: 11, height: 13, "aria-hidden": "true", "class": "drill-ico" });
    HG.s("path", { d: "M4.5 9.2V2.6a1.5 1.5 0 0 1 3 0v6.6a2.6 2.6 0 1 1-3 0z" }, svg);
    HG.s("circle", { cx: 6, cy: 11, r: 1.2, "class": "bulb" }, svg);
    HG.s("path", { d: "M6 10V5.5", "class": "stem" }, svg);
    return svg;
  }
  function drillChanged() {
    if (!S) return;
    var on = !!(HG.drill && HG.drill.active());
    S.drillBtn.classList.toggle("is-on", on);
    HG.text(S.drillTxt, on ? "Drill on" : "Drill");
    document.documentElement.classList.toggle("is-drill", on);
    drillButtonState(HG.store.get());
  }
  function drillOn() { return !!(HG.drill && HG.drill.active()); }
  function drillButtonState(snap) {
    var on = drillOn();
    S.openBtns.forEach(function (x) {
      x[0].disabled = on;
      x[0].title = on ? "Not during the drill: it's pretend, so nothing real is opened or changed" : x[1];
    });
    if (on) {
      S.snoozeMenu.hidden = true;
      S.snoozeBtn.disabled = true;
      S.snoozeBtn.title = "Not during the drill: it's pretend, so the real guard isn't snoozed or changed";
    }
    var running = !!(snap && snap.guard && snap.guard.running);
    S.drillBtn.disabled = !on && (!running || !HG.drill);
    S.drillBtn.title = on ? "Stop the drill and go back to the real readings (Esc)" :
      running ? "Play a 75-second pretend hot spell to see what the guard does. Nothing is really slowed or paused." :
      "The guard isn't running, so there's nothing to show in a drill";
  }

  /* once a second: is the feed still fresh? */
  var STALE_S = 5;
  function tick() {
    if (!S) return;
    var age = HG.store.age();
    var stale = HG.store.get() !== null && age > STALE_S;
    HG.feed.stale = stale;
    document.documentElement.classList.toggle("is-stale", stale);
    if (stale) {
      var txt = "Stale " + fmt.duration(age);
      if (S.pillMode !== "stale" || S.pillText !== txt) {
        S.pillMode = "stale";
        S.pillText = txt;
        S.pill.className = "live-pill is-stale";
        S.pill.textContent = "";
        S.pill.appendChild(h("i", { "class": "dot" }));
        S.pill.appendChild(document.createTextNode(txt));
        var snap = HG.store.get();
        S.pill.title = "No new reading for " + fmt.duration(age) + ". Everything shown is from " + fmt.clock(snap && snap.t) + ".";
      }
      HG.text(S.stStale, "no new reading for " + fmt.duration(age));
    } else if (S.pillMode === "stale") {
      S.pillMode = null;
      HG.text(S.stStale, "");
      var cur = HG.store.get();
      if (cur) setPill(cur);
    }
    if (stale !== S.wasStale) { S.wasStale = stale; HG.emit("stale", stale); }
  }

  function renderTabs() {
    if (!S) return;
    S.tabs.innerHTML = "";
    S.tabBtns = {};
    HG.tabs.list().forEach(function (t) {
      var badge = h("span", { "class": "badge" });
      var b = h("button", { "class": "tab", type: "button", "data-tab": t.id }, [h("span", { text: t.label || t.id }), badge]);
      b.addEventListener("click", function () { show(t.id); });
      S.tabBtns[t.id] = { btn: b, badge: badge, def: t };
      S.tabs.appendChild(b);
    });
    markTabs();
    updateCounts(HG.store.get());
  }
  function markTabs() {
    for (var id in S.tabBtns) {
      var on = id === S.current;
      S.tabBtns[id].btn.classList.toggle("is-active", on);
      S.tabBtns[id].btn.setAttribute("aria-current", on ? "page" : "false");
    }
  }
  function show(id) {
    if (!S) return;
    var def = HG.tabs.get(id);
    if (!def || id === S.current) return;
    var prev = S.current && HG.tabs.get(S.current);
    if (prev && prev.unmount) prev.unmount();
    S.view.querySelectorAll(".view-slot").forEach(function (n) { n.remove(); });
    var slot = h("div", { "class": "view-slot", "data-view": id });
    S.view.appendChild(slot);
    S.current = id;
    HG.tabs._current = id;
    if (def.mount) def.mount(slot);
    markTabs();
    HG.emit("tab", id);
  }
  function updateCounts(snap) {
    if (!S || !snap) return;
    for (var id in S.tabBtns) {
      var t = S.tabBtns[id], n = null;
      if (typeof t.def.count === "function") { try { n = t.def.count(snap); } catch (e) { n = null; } }
      t.badge.hidden = n === null || n === undefined;
      if (!t.badge.hidden) HG.text(t.badge, String(n));
    }
  }

  function onSnapshot(snap) {
    if (S.waiting) { S.waiting.remove(); S.waiting = null; }
    updateCounts(snap);
    var sys = num(snap.power.system), bat = num(snap.sensors.battery);
    HG.text(S.sysVal, fmt.watts(sys !== null ? sys : snap.power.processes));
    HG.text(S.batVal, bat === null ? "none" : fmt.temp(bat));
    var L = snap.limits;
    S.batVal.className = "ro-val " + (bat === null ? "tone-dim" : bat >= (L.batteryPause || 40) ? "tone-red" : bat >= (L.batteryEase || 37) ? "tone-amber" : "");

    /* where the numbers come from */
    if (S.wasStale) tick();
    else setPill(snap);

    /* snooze */
    var gd = snap.guard, until = num(gd.snoozedUntil), now = HG.store.now();
    var snoozed = until !== null && until > now;
    S.snoozeBtn.disabled = !gd.running;
    S.snoozeBtn.classList.toggle("is-on", snoozed);
    HG.text(S.snoozeBtn, snoozed ? "Snoozed · " + fmt.duration(until - now) : "Snooze ▾");
    S.snoozeBtn.title = !gd.running ? "The guard isn't running" :
      snoozed ? "The guard won't slow or pause anything until the snooze ends" : "Pause the guard for a while";
    drillButtonState(snap);

    var aw = num(snap.self.appWatts);
    HG.text(S.selfVal, aw === null ? "" : "this window " + fmt.watts(aw));
    HG.text(S.stSelf, aw === null ? "" : "this window " + fmt.watts(aw));
    S.selfVal.title = "What this window itself costs: " + fmt.watts(aw) + ", " + fmt.pct(snap.self.appCPU) + " of one core";

    /* status bar */
    if (snap.drill) {
      HG.text(S.stGuard, "drill · pretend readings · the real guard" + (num(gd.pid) !== null ? " (pid " + gd.pid + ")" : "") + " is untouched");
      S.stGuard.className = "st-guard is-drill";
    } else if (gd.running) {
      HG.text(S.stGuard, "guard on" + (num(gd.pid) !== null ? " · pid " + gd.pid : "") +
        (num(gd.lastCheck) !== null ? " · checked " + fmt.ago(gd.lastCheck) : "") +
        (num(snap.self.guardWatts) !== null ? " · uses " + (snap.self.guardWatts < 0.01 ? "under 0.01 W" : fmt.watts(snap.self.guardWatts)) : ""));
      S.stGuard.className = "st-guard is-on";
    } else {
      HG.text(S.stGuard, "guard isn't running · nothing will be slowed or paused");
      S.stGuard.className = "st-guard is-off";
    }
    HG.text(S.stRoots, "watching " + (L.roots.length ? L.roots.join(", ") : "no folders"));
    var pw = snap.power, parts = [];
    if (num(pw.charge) === null && num(snap.sensors.battery) === null) parts.push("no battery");
    else {
      parts.push(pw.onAC ? (pw.charging ? "charging" : "plugged in") + (num(pw.adapterWatts) !== null ? " (" + pw.adapterWatts + " W adapter)" : "") : "on battery");
      if (num(pw.charge) !== null) parts.push(Math.round(pw.charge) + "%");
      if (num(pw.health) !== null) parts.push("health " + Math.round(pw.health) + "%");
      if (num(pw.cycles) !== null) parts.push(pw.cycles + " cycles");
    }
    HG.text(S.stPower, parts.join(" · "));
  }

  function setPill(snap) {
    var mode = snap.drill ? "drill" : S.mode === "live" ? "live" : "demo";
    if (mode === S.pillMode) return;
    S.pillMode = mode;
    S.pill.className = "live-pill is-" + mode;
    S.pill.textContent = "";
    S.pill.appendChild(h("i", { "class": "dot" }));
    S.pill.appendChild(document.createTextNode(mode === "drill" ? "Drill" : mode === "live" ? "Live" : "Demo data"));
    S.pill.title = mode === "drill" ? "A pretend hot spell. Nothing is really slowed or paused." :
      mode === "live" ? "Live readings from this Mac, once per second." :
      "Simulated readings. Open the app to see this Mac.";
  }

  /* load samples/<name>.js (classic script, works from file://) */
  function loadSample(name, cb) {
    if (!/^[a-z0-9-]+$/.test(name)) return cb(null);
    if (HG.SAMPLES[name]) return cb(HG.SAMPLES[name]);
    var sc = document.createElement("script");
    sc.src = "samples/" + name + ".js";
    sc.onload = function () { cb(HG.SAMPLES[name] || null); };
    sc.onerror = function () { cb(null); };
    document.head.appendChild(sc);
  }

  function boot() {
    var cfg = window.HG_CONFIG || {};
    if (cfg.autostart === false) return;
    var sample = HG.params.sample;
    function after() {
      if (HG.params.drill != null && HG.drill) HG.drill.start({ at: Math.max(0, parseFloat(HG.params.drill) || 0) });
      if (HG.params.perf != null && HG.perf) HG.perf.start({ seconds: parseFloat(HG.params.perf) > 1 ? parseFloat(HG.params.perf) : 60 });
    }
    if (HG.bridge()) {
      /* the app echoes the last drill state it was told; a fresh page has no drill running */
      if (HG.params.drill == null) HG.send({ cmd: "drill", on: false });
      start({ sim: false }); after(); return;
    }
    if (sample) loadSample(sample, function (s) { start({ sample: s ? sample : null }); after(); });
    else { start({}); after(); }
  }

  HG.shell = { start: start, show: show, loadSample: loadSample, tick: tick, banner: function () { return S && S.banner; } };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
