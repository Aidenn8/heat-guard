/* heat console: shared core.
   One global namespace (HG), a tiny event bus, the snapshot store, the single
   animation loop, formatting helpers and the bridge to the native app. */
(function () {
  "use strict";

  var HG = (window.HG = window.HG || {});
  HG.SAMPLES = HG.SAMPLES || {};

  /* ---------- events ---------- */
  var handlers = {};
  HG.on = function (name, fn) {
    (handlers[name] = handlers[name] || []).push(fn);
    return function off() { HG.off(name, fn); };
  };
  HG.off = function (name, fn) {
    var list = handlers[name];
    if (!list) return;
    var i = list.indexOf(fn);
    if (i >= 0) list.splice(i, 1);
  };
  HG.emit = function (name, data) {
    var list = handlers[name];
    if (!list) return;
    list.slice().forEach(function (fn) {
      try { fn(data); } catch (e) { if (window.console) console.error(e); }
    });
  };

  /* ---------- small utilities ---------- */
  HG.clamp = function (v, lo, hi) { return v < lo ? lo : v > hi ? hi : v; };
  HG.num = function (v) { return typeof v === "number" && isFinite(v) ? v : null; };
  HG.clone = function (o) { return JSON.parse(JSON.stringify(o)); };
  HG.esc = function (s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  };
  /* element builder: HG.h("div", {class: "x", "data-a": 1}, [children or text]) */
  HG.h = function (tag, attrs, kids) {
    var el = document.createElement(tag);
    if (attrs) for (var k in attrs) {
      if (attrs[k] == null || attrs[k] === false) continue;
      if (k === "text") el.textContent = attrs[k];
      else el.setAttribute(k, attrs[k] === true ? "" : attrs[k]);
    }
    if (kids != null) (Array.isArray(kids) ? kids : [kids]).forEach(function (c) {
      if (c == null) return;
      el.appendChild(typeof c === "string" ? document.createTextNode(c) : c);
    });
    return el;
  };
  var SVGNS = "http://www.w3.org/2000/svg";
  HG.s = function (tag, attrs, parent) {
    var el = document.createElementNS(SVGNS, tag);
    if (attrs) for (var k in attrs) if (attrs[k] != null) el.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(el);
    return el;
  };
  /* set text only when it changed (keeps style/layout work down) */
  HG.text = function (el, value) {
    value = String(value);
    if (el.__t !== value) { el.textContent = value; el.__t = value; }
  };
  HG.attr = function (el, name, value) {
    value = String(value);
    var key = "__a_" + name;
    if (el[key] !== value) { el.setAttribute(name, value); el[key] = value; }
  };

  /* ---------- formatting (plain language, one decimal for °C) ---------- */
  var fmt = (HG.fmt = {});
  fmt.watts = function (w) {
    w = HG.num(w);
    if (w === null) return "—";
    if (Math.abs(w) < 1) return w.toFixed(2) + " W";
    return w.toFixed(1) + " W";
  };
  fmt.temp = function (c) {
    c = HG.num(c);
    return c === null ? "—" : c.toFixed(1) + " °C";
  };
  fmt.pct = function (p) {
    p = HG.num(p);
    return p === null ? "—" : Math.round(p) + "%";
  };
  fmt.bytes = function (b) {
    b = HG.num(b);
    if (b === null) return "—";
    var units = ["B", "KB", "MB", "GB", "TB"], i = 0;
    while (Math.abs(b) >= 1024 && i < units.length - 1) { b /= 1024; i++; }
    return (i === 0 || b >= 100 ? Math.round(b) : b.toFixed(1)) + " " + units[i];
  };
  /* duration in seconds → "45 s", "12 min", "1 h 13 min", "2 d 4 h" */
  fmt.duration = function (sec) {
    sec = HG.num(sec);
    if (sec === null) return "—";
    sec = Math.max(0, Math.round(sec));
    if (sec < 60) return sec + " s";
    var m = Math.floor(sec / 60);
    if (m < 60) return m + " min";
    var h = Math.floor(m / 60), mm = m % 60;
    if (h < 24) return h + " h" + (mm ? " " + mm + " min" : "");
    var d = Math.floor(h / 24), hh = h % 24;
    return d + " d" + (hh ? " " + hh + " h" : "");
  };
  /* a unix time → "4 s ago" (relative to the snapshot clock) */
  fmt.ago = function (t, now) {
    t = HG.num(t);
    if (t === null) return "—";
    var d = (now == null ? HG.store.now() : now) - t;
    if (d < 2) return "just now";
    return fmt.duration(d) + " ago";
  };
  fmt.clock = function (t) {
    t = HG.num(t);
    if (t === null) return "--:--:--";
    var d = new Date(t * 1000);
    function p(n) { return n < 10 ? "0" + n : "" + n; }
    return p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
  };

  /* a lookup table with no prototype: untrusted keys like "constructor"
     or "__proto__" find nothing */
  HG.dict = function (o) {
    var d = Object.create(null);
    for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) d[k] = o[k];
    return d;
  };
  HG.has = function (o, k) { return typeof k === "string" && Object.prototype.hasOwnProperty.call(o, k); };

  /* shared vocabulary for process statuses */
  HG.STATUS = HG.dict({
    paused:    { label: "paused",    tone: "red",    order: 0, say: "frozen in place, keeps its memory" },
    slowed:    { label: "slowed",    tone: "amber",  order: 1, say: "moved to the efficiency cores" },
    watched:   { label: "watched",   tone: "green",  order: 2, say: "project work the guard can slow or pause" },
    protected: { label: "protected", tone: "pink",   order: 3, say: "the guard never touches it" },
    outside:   { label: "outside",   tone: "cyan",   order: 4, say: "busy, but outside your project folders" },
    idle:      { label: "idle",      tone: "dim",    order: 5, say: "using under the CPU threshold" }
  });
  HG.LEVELS = ["OK", "EASE", "PAUSE"];

  /* ---------- snapshot store ---------- */
  var current = null, receivedAt = 0;
  var SERIES_MAX = 600; // ten minutes at one snapshot per second
  var series = [];
  /* make any snapshot safe to render without touching the caller's object:
     missing sections become empty objects, list entries that aren't objects
     are dropped, and every process field a view reads has the right type (a
     bad entry must never freeze the page). Returns a fresh copy. */
  function obj(v) { return v && typeof v === "object" && !Array.isArray(v) ? v : {}; }
  function copy(v) { var o = {}, src = obj(v); for (var k in src) o[k] = src[k]; return o; }
  function str(v, d) { return typeof v === "string" ? v : v == null ? d : String(v); }
  function proc(src) {
    var p = copy(src);
    p.pid = HG.num(p.pid);
    p.name = str(p.name, "?");
    p.cmd = str(p.cmd, p.name);
    p.folder = str(p.folder, null);
    p.project = str(p.project, null);
    p.why = str(p.why, "");
    ["cpu", "pcore", "watts"].forEach(function (k) { var v = HG.num(p[k]); p[k] = v === null ? 0 : Math.max(0, v); });
    p.mem = HG.num(p.mem);
    p.started = HG.num(p.started);
    if (!HG.has(HG.STATUS, p.status)) p.status = "idle";
    p.manual = p.manual === true;
    p.exempt = p.exempt === true;
    p.canPause = p.canPause !== false;
    return p;
  }
  function strings(list) {
    return (Array.isArray(list) ? list : []).filter(function (w) { return typeof w === "string"; });
  }
  function normalize(src) {
    var s = copy(src);
    s.guard = copy(s.guard);
    s.sensors = copy(s.sensors);
    s.power = copy(s.power);
    s.limits = copy(s.limits);
    s.self = copy(s.self);
    s.processes = (Array.isArray(s.processes) ? s.processes : []).filter(function (p) {
      return p && typeof p === "object" && !Array.isArray(p) && HG.num(p.pid) !== null;
    }).map(proc);
    s.events = (Array.isArray(s.events) ? s.events : []).filter(function (e) {
      return e && typeof e === "object" && HG.num(e.t) !== null;
    }).map(function (e) {
      var o = { t: e.t, text: str(e.text, ""), kind: str(e.kind, "info") };
      if (e.drill === true) o.drill = true;
      return o;
    });
    s.guard.warnings = strings(s.guard.warnings);
    s.limits.roots = strings(s.limits.roots);
    if (s.guard.reason != null) s.guard.reason = str(s.guard.reason, "");
    if (s.guard.levelName != null) s.guard.levelName = str(s.guard.levelName, "");
    if (HG.num(s.guard.pid) === null) s.guard.pid = null;
    /* the app sends -1 for "no reading" (pressure) and for "guard off" (level) */
    var pr = HG.num(s.sensors.pressure);
    s.sensors.pressure = pr === null || pr < 0 ? null : pr;
    if (s.sensors.pressure === null) s.sensors.pressureName = null;
    else if (s.sensors.pressureName != null) s.sensors.pressureName = str(s.sensors.pressureName, "");
    var lv = HG.num(s.guard.level);
    s.guard.level = lv === null || lv < 0 ? (s.guard.running ? 0 : null) : lv;
    s.drill = s.drill === true;
    return s;
  }
  function point(s) {
    return {
      t: s.t,
      battery: HG.num(s.sensors.battery),
      chip: HG.num(s.sensors.chip),
      ssd: HG.num(s.sensors.ssd),
      pressure: HG.num(s.sensors.pressure),
      system: HG.num(s.power.system),
      level: HG.num(s.guard.level)
    };
  }
  HG.store = {
    get: function () { return current; },
    /* the snapshot's clock, advanced by local time since it arrived */
    now: function () {
      if (!current || !HG.num(current.t)) return Date.now() / 1000;
      return current.t + (performance.now() - receivedAt) / 1000;
    },
    age: function () { return current ? (performance.now() - receivedAt) / 1000 : Infinity; },
    series: function () { return series; },
    /* rows: [{t, battery, chip, ssd, pressure, system, level}] oldest first */
    backfill: function (rows) {
      if (!Array.isArray(rows)) return;
      series = rows.slice(-SERIES_MAX).concat(series).slice(-SERIES_MAX);
      HG.emit("series", series);
    },
    /* put back the real readings wherever a filter changed them */
    unfilterSeries: function () {
      series = series.map(function (p) { return p.raw || p; });
      HG.emit("series", series);
    },
    /* run the filters again over the last real snapshot (the drill starting
       or stopping shouldn't wait for the next reading) */
    reapply: function () {
      if (raw) heat.update(raw, true);
    }
  };

  /* ---------- entry points for the native app ---------- */
  /* filters see every incoming snapshot before the views do (the drill layers
     its pretend hot spell this way); HG.store.raw() keeps the untouched one */
  var filters = [], raw = null;
  HG.addSnapshotFilter = function (fn) {
    filters.push(fn);
    return function () { var i = filters.indexOf(fn); if (i >= 0) filters.splice(i, 1); };
  };
  HG.store.raw = function () { return raw; };
  HG.snapshotFilters = function () { return filters.length; };

  var heat = (window.heat = window.heat || {});
  heat.update = function (snap, again) {
    var t0 = HG.perfProbe ? performance.now() : 0;
    if (typeof snap === "string") {
      try { snap = JSON.parse(snap); } catch (e) { return; }
    }
    if (!snap || typeof snap !== "object") return;
    raw = again === true && snap === raw ? raw : normalize(snap);
    snap = raw;
    for (var i = 0; i < filters.length; i++) {
      try { snap = normalize(filters[i](snap) || snap); } catch (e) { if (window.console) console.error(e); }
    }
    var keepClock = again === true && current && current.t === snap.t;
    current = snap;
    if (!keepClock) receivedAt = performance.now();
    var p = point(current);
    /* a filtered (drill) reading keeps the real one beside it, so the
       sparklines can be put back when the drill ends */
    if (current !== raw) p.raw = point(raw);
    var last = series[series.length - 1];
    if (last && last.t === p.t) series[series.length - 1] = p;
    else {
      if (last && p.t < last.t - 60) series = []; // clock went back: a different feed
      series.push(p);
      if (series.length > SERIES_MAX) series.splice(0, series.length - SERIES_MAX);
    }
    HG.emit("snapshot", current);
    if (t0) HG.perfProbe("update", performance.now() - t0);
  };
  heat.history = function (data) { HG.emit("history", data || {}); };
  heat.visibility = function (visible) { setAppVisible(!!visible); };
  /* the app's window gained or lost focus: animate only while focused */
  heat.focus = function (focused) { HG.setFocus(!!focused); };

  /* is the feed fresh? (the shell checks once a second) */
  HG.feed = { stale: false };

  /* page → app commands */
  HG.bridge = function () {
    return !!(window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.heat);
  };
  HG.send = function (obj) {
    if (HG.bridge()) { window.webkit.messageHandlers.heat.postMessage(obj); return true; }
    if (HG.sim && HG.sim.handle) { HG.sim.handle(obj); return true; }
    return false;
  };

  /* ---------- visibility ---------- */
  var appVisible = true;
  HG.visible = function () { return appVisible && !document.hidden; };
  var lastVisible = null;
  function visibilityChanged() {
    var v = HG.visible();
    if (v === lastVisible) return;
    lastVisible = v;
    HG.emit("visibility", v);
    HG.anim.sync();
  }
  function setAppVisible(v) { appVisible = v; visibilityChanged(); }
  document.addEventListener("visibilitychange", visibilityChanged);

  /* ---------- the one animation loop ----------
     Runs at 20 fps, and only while the window is visible AND focused. When the
     window sits visible in the background, or is hidden, the loop stops and
     the last frame stays on screen (the stills read as flow on their own).
     It wakes about once per frame it draws, not on every display refresh: a
     timer until just before the next frame is due, then one animation frame. */
  var subs = [];
  var rafId = 0, timerId = 0, lastFrame = 0;
  var reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)");
  var anim = (HG.anim = {
    fps: 20,
    focused: true,
    running: false,
    reducedMotion: !!(reduced && reduced.matches),
    /* fn(dt seconds, now ms); returns a remover */
    add: function (fn) {
      subs.push(fn);
      anim.sync();
      return function () {
        var i = subs.indexOf(fn);
        if (i >= 0) subs.splice(i, 1);
        anim.sync();
      };
    },
    sync: function () {
      var want = subs.length > 0 && HG.visible() && anim.focused;
      if (want && !anim.running) {
        anim.running = true;
        lastFrame = 0;
        rafId = requestAnimationFrame(frame);
      } else if (!want && anim.running) {
        anim.running = false;
        cancelAnimationFrame(rafId);
        clearTimeout(timerId);
        rafId = 0; timerId = 0;
      }
    }
  });
  if (reduced && reduced.addEventListener) reduced.addEventListener("change", function (e) { anim.reducedMotion = e.matches; });
  /* focus: the native app says so through window.heat.focus(bool); in a
     plain browser the window's own focus decides */
  var appFocus = null;
  function focusChanged() {
    var f = appFocus !== null ? appFocus : (!document.hasFocus || document.hasFocus());
    if (f === anim.focused && anim.focusKnown) return;
    anim.focusKnown = true;
    anim.focused = f;
    document.documentElement.classList.toggle("is-unfocused", !f);
    HG.emit("focus", f);
    anim.sync();
  }
  HG.setFocus = function (f) { appFocus = f === null ? null : !!f; focusChanged(); };
  window.addEventListener("focus", focusChanged);
  window.addEventListener("blur", focusChanged);
  focusChanged();
  function next() {
    var wait = lastFrame + 1000 / anim.fps - performance.now() - 3;
    if (wait > 2) timerId = setTimeout(function () { timerId = 0; if (anim.running) rafId = requestAnimationFrame(frame); }, wait);
    else rafId = requestAnimationFrame(frame);
  }
  function frame() {
    rafId = 0;
    if (!anim.running) return;
    if (HG.perfFrame) HG.perfFrame();
    /* the callback's own clock, not the frame timestamp (which can sit just
       before the timer's target and cause a wasted extra wake-up) */
    var now = performance.now(), minGap = 1000 / anim.fps;
    if (lastFrame && now - lastFrame < minGap - 4) { next(); return; }
    var dt = lastFrame ? Math.min(0.1, (now - lastFrame) / 1000) : 1 / anim.fps;
    lastFrame = now;
    var t0 = HG.perfProbe ? performance.now() : 0;
    for (var i = 0; i < subs.length; i++) {
      try { subs[i](dt, now); } catch (e) { if (window.console) console.error(e); }
    }
    if (t0) HG.perfProbe("frame", performance.now() - t0);
    if (anim.running) next();
  }

  /* ---------- tabs registry (views register; the shell renders) ---------- */
  var tabs = [];
  HG.tabs = {
    /* def: {label, count(snapshot) → number|null, mount(el), unmount(), order?} */
    register: function (id, def) {
      def = def || {};
      def.id = id;
      if (def.order == null) def.order = tabs.length * 10;
      tabs = tabs.filter(function (t) { return t.id !== id; });
      tabs.push(def);
      tabs.sort(function (a, b) { return a.order - b.order; });
      HG.emit("tabs", tabs);
    },
    list: function () { return tabs.slice(); },
    get: function (id) { return tabs.filter(function (t) { return t.id === id; })[0] || null; },
    show: function (id) { HG.emit("tab:show", id); },
    current: function () { return HG.tabs._current || null; }
  };

  HG.params = (function () {
    var out = {};
    (location.search || "").replace(/^\?/, "").split("&").forEach(function (kv) {
      if (!kv) return;
      var i = kv.indexOf("=");
      var k = decodeURIComponent(i < 0 ? kv : kv.slice(0, i));
      out[k] = i < 0 ? "" : decodeURIComponent(kv.slice(i + 1).replace(/\+/g, " "));
    });
    return out;
  })();
})();
