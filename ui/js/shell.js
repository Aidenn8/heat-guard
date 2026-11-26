/* The app chrome, drawn on the grid: one header line (name, tabs, live
   readouts, snooze, drill), the view area and a one-line status bar. Boots
   the page: inside the native app it waits for window.heat.update(); opened
   from disk it starts the simulator. */
(function () {
  "use strict";
  var HG = window.HG, fmt = HG.fmt, h = HG.h, num = HG.num, G = HG.grid;
  var S = null;
  var SNOOZE = [[15, "for 15 min"], [60, "for 1 hour"], [180, "for 3 hours"], [0, "turn snooze off"]];

  function start(opts) {
    opts = opts || {};
    var root = opts.root || document.getElementById("app");
    if (S) return S;
    G.ready();
    S = { root: root, current: null, mode: opts.sim === false ? (HG.bridge() ? "live" : "test") : "demo",
      top: {}, status: {}, menuSt: {}, pulse: 0 };
    if (HG.bridge()) S.mode = "live";
    root.classList.add("hg-app");
    root.innerHTML = "";

    S.header = h("header", { "class": "top" }, [S.topLine = h("div", { "class": "top-line" })]);
    S.menu = h("div", { "class": "menu", role: "menu", hidden: true });
    S.menuWrap = h("div", { "class": "snooze-wrap" }, S.menu);
    S.header.appendChild(S.menuWrap);
    S.banner = h("div", { "class": "drill-banner", hidden: true, role: "status" });
    S.view = h("main", { "class": "view" });
    S.status = h("footer", { "class": "statusbar" }, [S.statusLine = h("div", { "class": "status-line" })]);
    S.waiting = h("div", { "class": "waiting", text: "Waiting for the first reading…" });
    root.appendChild(S.header);
    root.appendChild(S.banner);
    root.appendChild(S.view);
    root.appendChild(S.status);
    S.view.appendChild(S.waiting);
    drawMenu();

    S.header.addEventListener("click", onHeaderClick);
    S.menu.addEventListener("click", function (e) {
      var b = e.target.closest("button[data-min]");
      if (!b) return;
      e.stopPropagation();
      S.menu.hidden = true;
      if (drillOn()) return;            /* the drill promises nothing real changes */
      HG.send({ cmd: "snooze", minutes: +b.getAttribute("data-min") });
    });
    document.addEventListener("click", function (e) {
      if (!S.menu.hidden && !e.target.closest(".snooze, .menu")) S.menu.hidden = true;
    });
    document.addEventListener("keydown", function (e) { if (e.key === "Escape") S.menu.hidden = true; });

    HG.on("visibility", function (v) {
      document.documentElement.classList.toggle("is-hidden", !v);
      clearInterval(S.tickTimer);
      S.tickTimer = v ? setInterval(tick, 1000) : 0;
      if (v) tick();
    });
    HG.on("drill", drillChanged);
    S.tickTimer = HG.visible() ? setInterval(tick, 1000) : 0;
    HG.on("tabs", function () { drawTop(); });
    HG.on("tab:show", show);
    HG.on("snapshot", onSnapshot);
    /* the live dot breathes once a second while frames run */
    S.offAnim = HG.anim.add(pulse);
    if (window.ResizeObserver) new ResizeObserver(function () { drawTop(); drawStatus(); }).observe(root);
    else window.addEventListener("resize", function () { drawTop(); drawStatus(); });

    var want = HG.params.tab && HG.tabs.get(HG.params.tab) ? HG.params.tab : "flow";
    show(want);

    if (opts.sim !== false && !HG.bridge() && HG.sim) {
      HG.sim.start({ sample: opts.sample || null });
    }
    /* a reading that arrived before the shell existed still belongs in the header */
    var cur = HG.store.get();
    if (cur) onSnapshot(cur);
    drillChanged();
    drawTop();
    drawStatus();
    return S;
  }

  function drillOn() { return !!(HG.drill && HG.drill.active()); }
  function drillChanged() {
    if (!S) return;
    var on = drillOn();
    document.documentElement.classList.toggle("is-drill", on);
    if (on) S.menu.hidden = true;
    drawTop();
    drawStatus();
  }

  /* ---------- the header line ---------- */
  function cellsFor(px) { return G.cols(px); }
  function pillState(snap) {
    if (S.stale) return { mode: "stale", dot: "○", text: "stale " + fmt.duration(S.staleAge), tone: "tone-amber",
      title: "No new reading for " + fmt.duration(S.staleAge) + ". Everything shown is from " + fmt.clock(snap && snap.t) + "." };
    var mode = snap && snap.drill ? "drill" : S.mode === "live" ? "live" : "demo";
    return {
      mode: mode, dot: "●", text: mode === "drill" ? "drill" : mode === "live" ? "live" : "demo data",
      tone: mode === "drill" ? "tone-amber" : mode === "live" ? "tone-green" : "tone-cyan",
      title: mode === "drill" ? "A pretend hot spell. Nothing is really slowed or paused." :
        mode === "live" ? "Live readings from this Mac, once per second." : "Simulated readings. Open the app to see this Mac."
    };
  }
  function drawTop() {
    if (!S) return;
    var C = cellsFor(S.topLine.clientWidth);
    if (C < 20) return;
    var snap = HG.store.get(), b = new G.Buf(C, 1), on = drillOn();
    var sys = snap ? num(snap.power.system) : null, bat = snap ? num(snap.sensors.battery) : null;
    var L = snap ? snap.limits : {};
    var batTone = bat === null ? "tone-dim" : bat >= (L.batteryPause || 40) ? "tone-red" : bat >= (L.batteryEase || 37) ? "tone-amber" : "tone-bright";
    var running = !!(snap && snap.guard.running);
    var until = snap ? num(snap.guard.snoozedUntil) : null, now = HG.store.now();
    var snoozed = until !== null && until > now;
    var aw = snap ? num(snap.self.appWatts) : null;

    var tabs = HG.tabs.list(), tabW = 0;
    var tabParts = tabs.map(function (t) {
      var n = null;
      if (snap && typeof t.count === "function") { try { n = t.count(snap); } catch (e) { n = null; } }
      var active = t.id === S.current;
      var label = (t.label || t.id).toLowerCase();
      tabW += G.width(label) + 2 + (n != null ? G.width(String(n)) + 1 : 0) + 1;
      return { t: t, n: n, active: active, label: active ? label.toUpperCase() : label };
    });
    var pill = pillState(snap);
    S.pillLive = pill.mode === "live" || pill.mode === "demo";
    /* the right side, as items of [text, cls, group?, anim?] pieces; `tight` uses the short labels */
    function rightItems(tight, self) {
      var parts = [];
      if (snap) {
        parts.push(keyed("mac", [["mac ", "tone-dim"], [fmt.watts(sys !== null ? sys : snap.power.processes), "tone-bright ro-val"]]));
        parts.push(keyed("battery", [[tight ? "bat " : "battery ", "tone-dim"], [bat === null ? "none" : fmt.temp(bat), batTone + " ro-val"]]));
      }
      var pg = G.group("span", "live-pill is-" + pill.mode, { title: pill.title });
      parts.push([[pill.dot, pill.tone, pg, S.pillLive ? "live-dot" : null], [" " + pill.text, pill.tone, pg]]);
      var sg = G.group("button", "snooze" + (snoozed ? " is-on" : ""), {
        "aria-haspopup": "menu", disabled: on || !running,
        title: on ? "Not during the drill: it's pretend, so the real guard isn't snoozed or changed" :
          !running ? "The guard isn't running" :
          snoozed ? "The guard won't slow or pause anything until the snooze ends" : "Pause the guard for a while"
      });
      var sText = snoozed ? "snoozed " + fmt.duration(until - now) : tight ? "snooze" : "snooze ▾";
      var sTone = !running || on ? "tone-dim" : snoozed ? "tone-orange" : "tone-text";
      var dg = G.group("button", "drill-btn" + (on ? " is-on" : ""), {
        disabled: !on && (!running || !HG.drill),
        title: on ? "Stop the drill and go back to the real readings (Esc)" :
          running ? "Play a 75-second pretend hot spell to see what the guard does. Nothing is really slowed or paused." :
          "The guard isn't running, so there's nothing to show in a drill"
      });
      var dTone = on ? "tone-amber" : running ? "tone-text" : "tone-dim";
      parts.push([["[", "tone-dim", sg], [sText, sTone, sg], ["]", "tone-dim", sg], [" "], ["[", "tone-dim", dg], [on ? "drill on" : "drill", dTone, dg], ["]", "tone-dim", dg]]);
      if (self && aw !== null) parts.push([["window ", "tone-dim self"], [fmt.watts(aw), "tone-muted self"]]);
      function openBtn(what, label, title) {
        var g = G.group("button", "icon-btn", { "data-open": what, disabled: on,
          title: on ? "Not during the drill: it's pretend, so nothing real is opened or changed" : title });
        return [["[", "tone-dim", g], [label, on ? "tone-dim" : "tone-muted", g], ["]", "tone-dim", g]];
      }
      parts.push(keyed("opens", openBtn("config", tight ? "cfg" : "settings", "Open the settings file").concat([[" "]]).concat(openBtn("logs", "logs", "Open the log folder"))));
      return parts;
    }
    function keyed(k, item) { item.key = k; return item; }
    function width(list) { return list.reduce(function (a, it) { return a + it.reduce(function (s, p) { return s + G.width(p[0]); }, 0); }, 0) + Math.max(0, list.length - 1) * 2; }
    /* fit, keeping at least 2 empty cells between the tabs and the right-hand
       items: drop the subtitle, then "this window" (it moves to the status
       bar), then use the short labels, then leave out the open buttons, the
       whole-Mac watts and the battery (they are on FLOW and in the status bar) */
    var sub = " · guard console", gapL = 3, right = null, GAP = 2;
    /* the tab block ends after the last tab (tabW counts one cell after each tab) */
    function fits() { return 4 + G.width(sub) + gapL + tabW - 1 + GAP <= C - width(right); }
    [[" · guard console", false, true], ["", false, true], ["", false, false], ["", true, false]].some(function (o) {
      sub = o[0];
      right = rightItems(o[1], o[2]);
      S.selfInStatus = !o[2] || aw === null;
      return fits();
    });
    ["opens", "mac", "battery"].forEach(function (k) {
      if (!fits()) right = right.filter(function (it) { return it.key !== k; });
    });

    var x = 0;
    x = b.put(x, 0, "heat", "tone-bright brand-name");
    if (sub) x = b.put(x, 0, sub, "tone-dim brand-sub");
    x += gapL;
    tabParts.forEach(function (tp) {
      var g = G.group("button", "tab" + (tp.active ? " is-active" : ""), { "data-tab": tp.t.id, "aria-current": tp.active ? "page" : "false" });
      var tone = tp.active ? "tone-green" : "tone-dim";
      x = b.put(x, 0, tp.active ? "[" : " ", tp.active ? "tone-green" : "", { g: g });
      x = b.put(x, 0, tp.label, tone + " tab-l", { g: g });
      if (tp.n != null) { x = b.put(x, 0, " ", "", { g: g }); x = b.put(x, 0, String(tp.n), (tp.active ? "tone-green" : "tone-muted") + " badge", { g: g }); }
      x = b.put(x, 0, tp.active ? "]" : " ", tp.active ? "tone-green" : "", { g: g });
      x += 1;
    });
    var rx = C - width(right);
    right.forEach(function (it, i) {
      if (i) rx += 2;
      it.forEach(function (p) { rx = b.put(rx, 0, p[0], p[1] || "", { g: p[2] || null, a: p[3] || null }); });
    });
    G.paint(S.topLine, b, S.top);
    S.selfText = aw === null ? "" : "this window " + fmt.watts(aw);
    S.snoozeBtn = S.topLine.querySelector(".snooze");
    pulse(0, performance.now(), true);
  }
  function pulse(dt, now, force) {
    if (!S || !S.pillLive) return;
    var on = HG.anim.running && !HG.anim.reducedMotion ? Math.floor((now || performance.now()) / 500) % 2 === 0 : true;
    G.animate(S.top, "live-dot", on ? "●" : "•");
  }

  function onHeaderClick(e) {
    var b = e.target.closest("button");
    if (!b || b.disabled) return;
    if (b.hasAttribute("data-tab")) { show(b.getAttribute("data-tab")); return; }
    if (b.classList.contains("snooze")) {
      e.stopPropagation();
      if (drillOn()) { S.menu.hidden = true; return; }
      S.menu.hidden = !S.menu.hidden;
      if (!S.menu.hidden) {
        var hr = S.header.getBoundingClientRect(), br = b.getBoundingClientRect();
        S.menuWrap.style.left = Math.round(Math.min(br.left - hr.left - G.cw, hr.width - S.menu.offsetWidth - 8)) + "px";
      }
      return;
    }
    if (b.classList.contains("drill-btn")) {
      if (!HG.drill) return;
      if (HG.drill.active()) HG.drill.stop(); else HG.drill.start({ at: 0 });
      return;
    }
    if (b.hasAttribute("data-open")) { if (!drillOn()) HG.send({ cmd: "open", what: b.getAttribute("data-open") }); }
  }
  function drawMenu() {
    var w = 20, buf = new G.Buf(w, SNOOZE.length + 2);
    buf.box(0, 0, w, SNOOZE.length + 2, "tone-line");
    SNOOZE.forEach(function (m, i) {
      var g = G.group("button", "", { role: "menuitem", "data-min": m[0] });
      buf.put(1, i + 1, " " + G.pad(m[1], w - 3), "tone-text", { g: g });
    });
    G.paint(S.menu, buf, S.menuSt);
    S.menu.style.width = (w * G.cw) + "px";
  }

  /* once a second: is the feed still fresh? */
  var STALE_S = 5;
  function tick() {
    if (!S) return;
    var age = HG.store.age();
    var stale = HG.store.get() !== null && age > STALE_S;
    HG.feed.stale = stale;
    document.documentElement.classList.toggle("is-stale", stale);
    var was = S.stale;
    S.stale = stale;
    S.staleAge = age;
    if (stale || was) { drawTop(); drawStatus(); }
    if (stale !== S.wasStale) { S.wasStale = stale; HG.emit("stale", stale); }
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
    drawTop();
    HG.emit("tab", id);
  }

  function onSnapshot(snap) {
    if (S.waiting) { S.waiting.remove(); S.waiting = null; }
    if (S.wasStale) tick();
    drawTop();
    drawStatus();
  }

  /* ---------- the status line ---------- */
  function drawStatus() {
    if (!S) return;
    var C = G.cols(S.statusLine.clientWidth);
    if (C < 20) return;
    var snap = HG.store.get(), b = new G.Buf(C, 1);
    if (!snap) { G.paint(S.statusLine, b, S.status); return; }
    var gd = snap.guard, L = snap.limits;
    /* the guard's state, its details most important first (dropped from the end when room is short) */
    var head, tone, details = [];
    if (snap.drill) {
      head = ["■ ", "tone-amber"];
      details = ["drill · pretend readings · the real guard" + (num(gd.pid) !== null ? " (pid " + gd.pid + ")" : "") + " is untouched"];
      tone = "tone-amber st-guard";
    } else if (gd.running) {
      head = ["● ", "tone-green"];
      details = ["guard on"];
      if (num(gd.pid) !== null) details.push(" · pid " + gd.pid);
      if (num(gd.lastCheck) !== null) details.push(" · checked " + fmt.ago(gd.lastCheck));
      if (num(snap.self.guardWatts) !== null) details.push(" · uses " + (snap.self.guardWatts < 0.01 ? "under 0.01 W" : fmt.watts(snap.self.guardWatts)));
      tone = "tone-muted st-guard";
    } else {
      head = ["○ ", "tone-amber"];
      details = ["guard isn't running · nothing will be slowed or paused"];
      tone = "tone-amber st-guard";
    }
    var pw = snap.power, power = [];
    if (num(pw.charge) === null && num(snap.sensors.battery) === null) power.push("no battery");
    else {
      power.push(pw.onAC ? (pw.charging ? "charging" : "plugged in") + (num(pw.adapterWatts) !== null ? " (" + pw.adapterWatts + " W adapter)" : "") : "on battery");
      if (num(pw.charge) !== null) power.push(Math.round(pw.charge) + "%");
      if (num(pw.health) !== null) power.push("health " + Math.round(pw.health) + "%");
      if (num(pw.cycles) !== null) power.push(pw.cycles + " cycles");
    }
    var right = power.join(" · ");
    var self = S.selfInStatus && S.selfText ? S.selfText + "   " : "";
    var stale = S.stale ? "   no new reading for " + fmt.duration(S.staleAge) : "";
    var roots = "   watching " + (L.roots.length ? L.roots.join(", ") : "no folders");
    function w(list) { return list.reduce(function (a, t) { return a + G.width(t); }, 0); }
    /* make room: folders, then this window, then the guard's details, then the adapter */
    if (2 + w(details) + w([stale, roots, self, right]) + 3 > C) roots = "";
    if (2 + w(details) + w([stale, self, right]) + 3 > C) self = "";
    while (details.length > 1 && 2 + w(details) + w([stale, right]) + 3 > C) details.pop();
    if (2 + w(details) + w([stale, right]) + 3 > C) right = right.replace(/ \(\d+ W adapter\)/, "");
    var x = b.put(0, 0, head[0], head[1]);
    x = b.put(x, 0, details.join(""), tone, null, Math.max(0, C - w([self, right]) - 3 - x));
    if (stale) x = b.put(x, 0, stale, "tone-amber st-stale", null, Math.max(0, C - w([self, right]) - 3 - x));
    if (roots) b.put(x, 0, roots, "tone-dim st-roots", null, Math.max(0, C - w([self, right]) - 3 - x));
    var rx = C - w([self, right]);
    if (self) rx = b.put(rx, 0, self, "tone-dim st-self");
    b.put(rx, 0, right, "tone-dim st-power");
    G.paint(S.statusLine, b, S.status);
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
