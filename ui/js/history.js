/* HISTORY: battery, chip and whole-Mac power over 1 h / 6 h / 24 h / 7 d, as
   a text chart: one column of block characters per slice of time (▁▂▃▄▅▆▇█
   for the top of each), the guard's limits drawn as ┄ lines, and a guard lane
   under the charts showing when it slowed or paused work. Each chart has its
   own scale; they share the time axis. The data comes from the app's log:
   {cmd:"history", hours} → window.heat.history({hours, rows, events}).
   Hovering puts a │ cursor on the nearest reading with its values beside it. */
(function () {
  "use strict";
  var HG = window.HG, fmt = HG.fmt, h = HG.h, num = HG.num, G = HG.grid;
  var RANGES = [[1, "1 h"], [6, "6 h"], [24, "24 h"], [168, "7 d"]];
  var BLOCKS = "▁▂▃▄▅▆▇█";

  var state = { hours: 1, table: false };
  var cache = null;   /* the last answer, shown at once when the tab opens again */
  var V = null;

  function mount(el) {
    G.ready();
    V = { el: el, data: null, hover: null, want: state.hours, headSt: {}, sumSt: {}, chartSt: {}, tipSt: {}, tableSt: {}, C: 0, R: 0 };
    V.root = h("section", { "class": "hist-view gview" });
    V.host = h("div", { "class": "ghost" });
    V.head = h("div", { "class": "hist-head" });
    V.sum = h("div", { "class": "hist-sum" });
    V.chart = h("div", { "class": "hist-chart", tabindex: "0", role: "img", "data-rows": "0", "data-markers": "0", "aria-label": "Battery, chip and whole-Mac power over time" });
    V.tip = h("div", { "class": "hist-tip", hidden: true });
    V.chart.appendChild(V.tip);
    V.chartLines = h("div", { "class": "hist-lines" });
    V.chart.insertBefore(V.chartLines, V.tip);
    V.tableWrap = h("div", { "class": "hist-table-wrap", hidden: true });
    [V.head, V.sum, V.chart, V.tableWrap].forEach(function (n) { V.host.appendChild(n); });
    V.root.appendChild(V.host);
    el.appendChild(V.root);

    V.head.addEventListener("click", function (e) {
      var b = e.target.closest("button");
      if (!b) return;
      if (b.hasAttribute("data-hours")) request(+b.getAttribute("data-hours"));
      else if (b.classList.contains("hist-tablebtn")) { state.table = !state.table; layoutMode(); }
    });
    V.chart.addEventListener("pointermove", function (e) { pointAt(e.clientX); });
    V.chart.addEventListener("pointerleave", function () { setHover(null); });
    V.chart.addEventListener("keydown", function (e) {
      if (!V.plot || !V.plot.rows.length) return;
      var n = V.plot.rows.length, i = V.hover == null ? n - 1 : V.hover;
      if (e.key === "ArrowLeft") { e.preventDefault(); setHover(Math.max(0, i - 1)); }
      else if (e.key === "ArrowRight") { e.preventDefault(); setHover(Math.min(n - 1, i + 1)); }
      else if (e.key === "Escape") setHover(null);
    });
    V.chart.addEventListener("blur", function () { setHover(null); });
    V.offHist = HG.on("history", onHistory);
    V.offSnap = HG.on("snapshot", function () {
      /* asked before the feed existed (the app may not have been listening yet) */
      if (V && !V.data && !V.asked2) { V.asked2 = true; request(state.hours, true); }
    });
    V.offVis = HG.on("visibility", function (v) { if (v && V.stale) request(state.hours, true); });
    V.refresh = setInterval(function () {
      /* short ranges move; ask again every minute while you're looking */
      if (V && HG.visible() && state.hours <= 6) request(state.hours, true);
      else if (V) V.stale = true;
    }, 60000);
    if (window.ResizeObserver) { V.ro = new ResizeObserver(function () { size(); }); V.ro.observe(V.root); }
    else { V.onResize = size; window.addEventListener("resize", V.onResize); }
    size();
    if (cache && cache.hours === state.hours) {
      V.data = cache;
      redraw();
      request(state.hours, true);
    } else request(state.hours);
  }

  function unmount() {
    if (!V) return;
    V.offHist(); V.offVis(); V.offSnap();
    clearInterval(V.refresh);
    clearTimeout(V.timeout);
    if (V.ro) V.ro.disconnect();
    if (V.onResize) window.removeEventListener("resize", V.onResize);
    V.root.remove();
    V = null;
  }

  function size() {
    if (!V) return;
    var fit = G.place(V.root, V.host, true), C = fit.C, R = fit.R;
    if (C < 60 || R < 16) return;
    if (C === V.C && R === V.R) return;
    V.C = C; V.R = R;
    V.tableWrap.style.height = (R - 3) * G.ch + "px";
    redraw();
  }
  function redraw() {
    if (!V || !V.C) return;
    drawHead();
    drawSummary();
    if (state.table) renderTable(); else drawChart();
  }

  function layoutMode() {
    V.chart.hidden = state.table;
    V.tableWrap.hidden = !state.table;
    redraw();
  }

  function request(hours, quiet) {
    state.hours = hours;
    V.want = hours;
    V.stale = false;
    if (!quiet) {
      V.chart.classList.add("is-loading");
      V.status = "loading…";
    }
    drawHead();
    clearTimeout(V.timeout);
    V.timeout = setTimeout(function () {
      if (!V || V.want !== hours || (V.data && V.data.hours === hours)) return;
      V.status = "no answer from the app";
      V.chart.classList.remove("is-loading");
      drawHead();
    }, 5000);
    HG.send({ cmd: "history", hours: hours });
  }

  function onHistory(d) {
    if (!V || !d || typeof d !== "object") return;
    var hours = num(d.hours);
    if (hours !== null && Math.abs(hours - V.want) > 0.01) return; /* an answer to an older question */
    var rows = (Array.isArray(d.rows) ? d.rows : []).filter(function (r) {
      return r && typeof r === "object" && num(r.t) !== null;
    }).map(function (r) {
      return {
        t: r.t, level: num(r.level), pressure: num(r.pressure), chip: num(r.chip), battery: num(r.battery),
        systemW: num(r.systemW), topName: typeof r.topName === "string" ? r.topName : null, topW: num(r.topW),
        eased: Math.max(0, num(r.eased) || 0), paused: Math.max(0, num(r.paused) || 0)
      };
    }).sort(function (a, b) { return a.t - b.t; });
    var events = (Array.isArray(d.events) ? d.events : []).filter(function (e) {
      return e && typeof e === "object" && num(e.t) !== null;
    }).map(function (e) { return { t: e.t, text: typeof e.text === "string" ? e.text : "", kind: typeof e.kind === "string" ? e.kind : "info" }; });
    V.data = cache = { hours: V.want, rows: rows, events: events, at: HG.store.now() };
    V.chart.classList.remove("is-loading");
    V.status = rows.length ? rows.length + " readings from the guard's log" : "";
    V.hover = null;
    if (HG.log && HG.log.merge) HG.log.merge(events);
    redraw();
  }

  /* ---------- the head line: title, ranges, status, table ---------- */
  function drawHead() {
    if (!V.C) return;
    var b = new G.Buf(V.C, 1), x = b.put(0, 0, "HISTORY", "tone-bright sec-title") + 2;
    RANGES.forEach(function (r) {
      var on = r[0] === state.hours;
      var g = G.group("button", "fchip" + (on ? " is-active" : ""), { "data-hours": String(r[0]), "aria-pressed": on ? "true" : "false" });
      x = b.put(x, 0, "[", on ? "tone-green" : "tone-dim", { g: g });
      x = b.put(x, 0, r[1], on ? "tone-bright" : "tone-muted", { g: g });
      x = b.put(x, 0, "]", on ? "tone-green" : "tone-dim", { g: g }) + 1;
    });
    var tb = G.group("button", "chipbtn hist-tablebtn" + (state.table ? " is-on" : ""), { "aria-pressed": state.table ? "true" : "false", title: "Show the same readings as a table" });
    var label = state.table ? "chart" : "table", tx = V.C - label.length - 2;
    b.put(tx, 0, "[", "tone-dim", { g: tb }); b.put(tx + 1, 0, label, "tone-muted", { g: tb }); b.put(tx + 1 + label.length, 0, "]", "tone-dim", { g: tb });
    var st = V.status || "";
    b.put(tx - 3 - G.width(st), 0, st, "tone-dim hist-status");
    G.paint(V.head, b, V.headSt);
  }

  /* ---------- summary: plain facts about the range ---------- */
  function lim(k, d) { var s = HG.store.get(); var v = s && num(s.limits[k]); return v === null || v === undefined ? d : v; }
  function spacing(rows) {
    if (rows.length < 2) return 60;
    var ds = [];
    for (var i = 1; i < rows.length; i++) ds.push(rows[i].t - rows[i - 1].t);
    ds.sort(function (a, b) { return a - b; });
    return Math.max(1, ds[Math.floor(ds.length / 2)]);
  }
  function drawSummary() {
    var d = V.data, b = new G.Buf(V.C, 2);
    if (!d) { G.paint(V.sum, b, V.sumSt); return; }
    var rows = d.rows, label = RANGES.filter(function (r) { return r[0] === d.hours; })[0];
    var span = label ? label[1] : fmt.duration(d.hours * 3600);
    if (!rows.length) {
      b.put(0, 0, "Nothing in the guard's log for the last " + span + ".", "tone-dim hs-empty");
      G.paint(V.sum, b, V.sumSt);
      return;
    }
    function peak(k) { var m = null; rows.forEach(function (r) { if (r[k] !== null && (m === null || r[k] > m)) m = r[k]; }); return m; }
    function avg(k) { var s = 0, n = 0; rows.forEach(function (r) { if (r[k] !== null) { s += r[k]; n++; } }); return n ? s / n : null; }
    var calm = lim("batteryCalm", 35), ease = lim("batteryEase", 37), pause = lim("batteryPause", 40);
    var bp = peak("battery"), cp = peak("chip"), wa = avg("systemW"), wp = peak("systemW");
    var step = spacing(rows), slowS = 0, pauseS = 0, acts = 0, prevAct = false;
    rows.forEach(function (r) {
      if (r.level === 1) slowS += step; else if (r.level === 2) pauseS += step;
      var a = r.eased > 0 || r.paused > 0;
      if (a && !prevAct) acts++;
      prevAct = a;
    });
    var bsub = bp === null ? "no battery reading" : bp >= pause ? "reached the " + pause + " °C pause mark" :
      bp >= ease ? "reached the " + ease + " °C slow mark" : bp >= calm ? "over the " + calm + " °C calm mark" :
      "never reached " + calm + " °C";
    var tops = {}, best = null;
    rows.forEach(function (r) { if (r.topName) { tops[r.topName] = (tops[r.topName] || 0) + 1; if (!best || tops[r.topName] > tops[best]) best = r.topName; } });
    var cells = [
      ["battery peak", bp === null ? "none" : fmt.temp(bp), bsub, bp !== null && bp >= pause ? "tone-red" : bp !== null && bp >= ease ? "tone-amber" : "tone-green"],
      ["chip peak", fmt.temp(cp), cp === null ? "no reading" : "average " + fmt.temp(avg("chip")), "tone-text"],
      ["whole Mac", wa === null ? "—" : fmt.watts(wa) + " avg", wp === null ? "no power reading" : "peak " + fmt.watts(wp), "tone-text"],
      ["guard", slowS || pauseS ? [slowS ? fmt.duration(slowS) + " easing" : "", pauseS ? fmt.duration(pauseS) + " pausing" : ""].filter(Boolean).join(", ") : "never stepped in",
        acts ? "acted " + acts + (acts === 1 ? " time" : " times") : "nothing slowed or paused", slowS || pauseS ? "tone-amber" : "tone-green"],
      ["busiest most often", best || "—", best ? "top process " + Math.round(tops[best] / rows.length * 100) + "% of the time" : "", "tone-text"]
    ];
    var cw = Math.floor(V.C / cells.length);
    cells.forEach(function (c, i) {
      var x = i * cw;
      var vx = b.put(x, 0, c[0] + " ", "tone-dim");
      b.put(vx, 0, G.clip(c[1], cw - (vx - x) - 2), c[3] + " hs-val");
      b.put(x, 1, G.clip(c[2], cw - 2), "tone-dim hs-sub");
    });
    var first = rows[0].t, from = HG.store.now() - d.hours * 3600;
    if (first > from + step * 3) {
      var note = "the log starts at " + fmt.clock(first) + (d.hours > 24 ? " on " + day(first) : "") + "; there's nothing earlier";
      b.put(V.C - G.width(note), 1, note, "tone-amber hs-note");
    }
    G.paint(V.sum, b, V.sumSt);
  }
  function day(t) {
    var d = new Date(t * 1000);
    return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()] + " " + d.getDate();
  }

  /* ---------- the chart ---------- */
  function niceStep(span, target) {
    var raw = span / target, mag = Math.pow(10, Math.floor(Math.log10(raw))), n = raw / mag;
    return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * mag;
  }
  function geometry(d) {
    var C = V.C, Hc = V.R - 3, g = {};
    g.x0 = 7; g.x1 = C - 12;                 /* plot columns [x0, x1) */
    g.n = g.x1 - g.x0;
    var avail = Hc - 7;
    var hb = Math.round(avail * 0.42), hc = Math.round(avail * 0.29), hs = avail - hb - hc;
    var rows = d.rows;
    function ext(k) { var lo = Infinity, hi = -Infinity; rows.forEach(function (r) { if (r[k] !== null) { lo = Math.min(lo, r[k]); hi = Math.max(hi, r[k]); } }); return lo <= hi ? [lo, hi] : null; }
    var calm = lim("batteryCalm", 35), ease = lim("batteryEase", 37), pause = lim("batteryPause", 40);
    var cCalm = lim("chipCalm", 95), cEase = lim("chipEase", 105);
    var eb = ext("battery"), ec = ext("chip"), es = ext("systemW");
    var y = 1;
    g.panels = [];
    g.panels.push({ key: "battery", title: "battery · °C", y: y, h: hb,
      lo: Math.min(eb ? Math.floor(eb[0] - 1) : 25, calm - 6), hi: Math.max(pause + 2, eb ? Math.ceil(eb[1] + 0.5) : 0),
      marks: [[calm, "calm", "tone-green"], [ease, "slow", "tone-amber"], [pause, "pause", "tone-red"]], warm: ease, hot: pause, fmt: fmt.temp });
    y += hb + 1;
    g.panels.push({ key: "chip", title: "chip · °C", y: y, h: hc,
      lo: Math.min(ec ? Math.floor(ec[0] / 10) * 10 : 30, 30), hi: Math.max(cEase + 5, ec ? Math.ceil(ec[1] / 10) * 10 : 0),
      marks: [[cCalm, "calm", "tone-green"], [cEase, "slow", "tone-amber"]], warm: cCalm, hot: cEase, fmt: fmt.temp });
    y += hc + 1;
    var top = es ? es[1] * 1.15 : 10, st = niceStep(Math.max(10, top), 3);
    g.panels.push({ key: "systemW", title: "whole Mac · W", y: y, h: hs, lo: 0, hi: Math.ceil(Math.max(10, top) / st) * st, marks: [], fmt: fmt.watts });
    y += hs + 1;
    g.laneY = y; g.axisY = y + 1; g.H = y + 3;
    g.t1 = Math.max(HG.store.now(), rows.length ? rows[rows.length - 1].t : 0);
    g.t0 = g.t1 - d.hours * 3600;
    g.col = function (t) { return Math.floor((t - g.t0) / (g.t1 - g.t0) * g.n); };
    g.step = spacing(rows);
    return g;
  }

  function drawChart() {
    var d = V.data;
    if (!V.C) return;
    if (!d) { G.paint(V.chartLines, new G.Buf(V.C, 1), V.chartSt); V.plot = null; return; }
    var g = geometry(d), rows = d.rows.filter(function (r) { return r.t >= g.t0 - g.step; });
    V.plot = { g: g, rows: rows };
    V.chart.setAttribute("data-rows", String(rows.length));
    var b = new G.Buf(V.C, g.H);
    b.box(0, 0, V.C, g.H, "tone-line");
    /* one bucket per column: the highest reading in it, and what the guard did */
    var buckets = [];
    for (var i = 0; i < g.n; i++) buckets.push(null);
    var gapS = g.step * 3.5, markers = 0, prev = false;
    rows.forEach(function (r, k) {
      var c = g.col(r.t);
      var a = r.eased > 0 || r.paused > 0;
      if (a && !prev) markers++;
      prev = a;
      if (c < 0 || c >= g.n) return;
      var bk = buckets[c] || (buckets[c] = { battery: null, chip: null, systemW: null, level: 0, act: 0, idx: k });
      ["battery", "chip", "systemW"].forEach(function (key) { if (r[key] !== null && (bk[key] === null || r[key] > bk[key])) bk[key] = r[key]; });
      bk.level = Math.max(bk.level, r.level || 0);
      if (r.paused > 0) bk.act = 2; else if (r.eased > 0) bk.act = Math.max(bk.act, 1);
    });
    /* fill short gaps between readings (a slice of time narrower than one reading) */
    for (var j = 1; j < g.n; j++) if (!buckets[j] && buckets[j - 1]) {
      var nxt = null;
      for (var k2 = j + 1; k2 < g.n && k2 <= j + Math.ceil(gapS / ((g.t1 - g.t0) / g.n)); k2++) if (buckets[k2]) { nxt = k2; break; }
      if (nxt !== null && (nxt - j) * (g.t1 - g.t0) / g.n < gapS) buckets[j] = buckets[j - 1];
    }
    V.chart.setAttribute("data-markers", String(markers));
    var cur = V.hover != null && rows[V.hover] ? g.col(rows[V.hover].t) : null;
    g.panels.forEach(function (p, pi) {
      if (pi) { b.set(0, p.y - 1, "├", "tone-line"); b.hline(1, p.y - 1, V.C - 2, "─", "tone-line"); b.set(V.C - 1, p.y - 1, "┤", "tone-line"); }
      b.put(2, p.y - 1, " " + p.title + " ", "tone-muted hl-title");
      drawPanel(b, g, p, buckets, cur);
    });
    /* the guard lane */
    var ly = g.laneY;
    b.set(0, ly - 1, "├", "tone-line"); b.hline(1, ly - 1, V.C - 2, "─", "tone-line"); b.set(V.C - 1, ly - 1, "┤", "tone-line");
    b.put(1, ly, " guard", "tone-muted hl-lane");
    var any = false;
    for (var c = 0; c < g.n; c++) {
      var bk = buckets[c], lv = bk ? Math.max(bk.level, bk.act) : 0;
      if (lv > 0) any = true;
      b.set(g.x0 + c, ly, lv >= 2 ? "█" : lv === 1 ? "▓" : bk ? "─" : " ", lv >= 2 ? "tone-red lane-pause" : lv === 1 ? "tone-amber lane-ease" : "tone-faint");
    }
    var kinds = HG.dict({ pause: "tone-red", slow: "tone-amber", resume: "tone-green", manual: "tone-orange", warn: "tone-amber", guard: "tone-orange", error: "tone-red" });
    d.events.forEach(function (e) {
      if (e.t < g.t0 || e.t > g.t1 || !kinds[e.kind]) return;
      var c = g.col(e.t);
      if (c >= 0 && c < g.n && b.get(g.x0 + c, ly) !== "█" && b.get(g.x0 + c, ly) !== "▓") b.set(g.x0 + c, ly, "•", kinds[e.kind] + " lane-ev");
    });
    if (!any) {
      var q = " didn't slow or pause anything in this range ";
      b.put(g.x0 + Math.floor((g.n - q.length) / 2), ly, q, "tone-dim hl-quiet");
    }
    if (cur !== null && cur >= 0 && cur < g.n) b.set(g.x0 + cur, ly, "│", "tone-bright h-cur");
    /* the time axis */
    var ay = g.axisY, span = g.t1 - g.t0;
    var steps = [300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400];
    var stp = steps.filter(function (s) { return g.n / (span / s) >= 12; })[0] || 86400;
    var tz = new Date().getTimezoneOffset() * 60;
    var first = Math.ceil((g.t0 - tz) / stp) * stp + tz;
    for (var t = first; t <= g.t1; t += stp) {
      var cx = g.col(t);
      if (cx < 3 || cx > g.n - 8) continue;
      b.set(g.x0 + cx, ay + 1, "┴", "tone-line");
      var lab = stp >= 86400 ? day(t) : fmt.clock(t).slice(0, 5);
      b.put(g.x0 + cx - Math.floor(lab.length / 2), ay, lab, "tone-dim");
    }
    b.put(g.x1 - 3, ay, "now", "tone-dim");
    if (!rows.length && !V.chart.classList.contains("is-loading")) {
      var msg = " Nothing in the guard's log for this range yet. ";
      b.put(Math.floor((V.C - msg.length) / 2), Math.floor(g.H / 2), msg, "tone-dim hist-note");
    }
    G.paint(V.chartLines, b, V.chartSt);
    drawTip(cur, g, rows);
  }

  function drawPanel(b, g, p, buckets, cur) {
    var hgt = p.h;
    function rowOf(v) { return p.y + hgt - 1 - HG.clamp(Math.floor((v - p.lo) / (p.hi - p.lo) * hgt), 0, hgt - 1); }
    /* y labels: top and bottom of the scale */
    b.put(1, p.y, G.padL(String(Math.round(p.hi)), 4), "tone-dim");
    b.put(1, p.y + hgt - 1, G.padL(String(Math.round(p.lo)), 4), "tone-dim");
    for (var yy = p.y; yy < p.y + hgt; yy++) b.set(g.x0 - 1, yy, "┤", "tone-faint");
    /* the limits, as dotted lines with their names at the right */
    var used = {};
    p.marks.forEach(function (m) {
      if (m[0] < p.lo || m[0] > p.hi) return;
      var y = rowOf(m[0]);
      if (used[y]) return;
      used[y] = 1;
      b.hline(g.x0, y, g.n, "┄", m[2] + " dimmed hl-mark");
      b.put(g.x1 + 1, y, G.clip(m[0] + " " + m[1], V.C - g.x1 - 3), m[2] + " hl-mark");
    });
    /* the columns: full blocks up to the reading, the top one in eighths */
    var peak = null;
    for (var c = 0; c < g.n; c++) {
      var bk = buckets[c], v = bk ? bk[p.key] : null;
      if (v === null || v === undefined) continue;
      if (!peak || v > peak.v) peak = { v: v, c: c };
      var e = Math.max(1, Math.round(HG.clamp((v - p.lo) / (p.hi - p.lo), 0, 1) * hgt * 8));
      var full = Math.floor(e / 8), part = e % 8;
      var tone = p.hot != null && v >= p.hot ? "tone-red" : p.warm != null && v >= p.warm ? "tone-amber" :
        p.key === "systemW" ? "tone-muted" : "tone-green";
      for (var k = 0; k < full; k++) b.set(g.x0 + c, p.y + hgt - 1 - k, "█", tone + (k === full - 1 && !part ? " h-top" : " dimmed h-fill"));
      if (part && full < hgt) b.set(g.x0 + c, p.y + hgt - 1 - full, BLOCKS[part - 1], tone + " h-top");
    }
    /* the peak, labelled once */
    if (peak && (p.key !== "systemW" || peak.v > 0)) {
      var py = Math.max(p.y, rowOf(peak.v) - 1), lab = "peak " + p.fmt(peak.v);
      var lx = g.x0 + peak.c + 2 + lab.length < g.x1 ? g.x0 + peak.c + 2 : g.x0 + peak.c - lab.length - 1;
      if (py > p.y || lx > g.x0 + 16) b.put(lx, py, lab, "tone-text hl-peak");
    }
    if (cur !== null && cur >= 0 && cur < g.n) {
      for (var y2 = p.y; y2 < p.y + hgt; y2++) {
        var ch = b.get(g.x0 + cur, y2);
        if (ch === " " || ch === "┄") b.set(g.x0 + cur, y2, "│", "tone-bright h-cur");
        else b.set(g.x0 + cur, y2, ch, "tone-bright h-cur");
      }
    }
  }

  /* ---------- hover ---------- */
  function pointAt(clientX) {
    if (!V.plot || !V.plot.rows.length) return;
    var r = V.chartLines.getBoundingClientRect(), g = V.plot.g, rows = V.plot.rows;
    var col = Math.floor((clientX - r.left) / G.cw) - g.x0;
    if (col < -1 || col > g.n) { setHover(null); return; }
    var t = g.t0 + (col + 0.5) / g.n * (g.t1 - g.t0);
    var lo = 0, hi = rows.length - 1;
    while (hi - lo > 1) { var m = (lo + hi) >> 1; if (rows[m].t < t) lo = m; else hi = m; }
    setHover(Math.abs(rows[lo].t - t) <= Math.abs(rows[hi].t - t) ? lo : hi);
  }
  /* redrawn only when the hovered reading lands in another column */
  function setHover(i) {
    if (!V || i === V.hover) return;
    var g = V.plot && V.plot.g, rows = V.plot && V.plot.rows;
    var was = V.hover != null && rows && rows[V.hover] ? g.col(rows[V.hover].t) : null;
    V.hover = i;
    var now = i != null && rows && rows[i] ? g.col(rows[i].t) : null;
    if (was === now && i != null) { drawTip(now, g, rows); return; }
    drawChart();
  }
  function drawTip(cur, g, rows) {
    var r = V.hover != null && rows ? rows[V.hover] : null;
    if (!r || cur === null) { V.tip.hidden = true; return; }
    var lines = [];
    function line(val, lab, tone) { lines.push([[G.pad(val, 9), tone || "tone-bright"], [lab, "tone-dim"]]); }
    line(r.battery === null ? "—" : fmt.temp(r.battery), "battery");
    line(fmt.temp(r.chip), "chip");
    line(fmt.watts(r.systemW), "whole Mac");
    if (r.topName) line(fmt.watts(r.topW), "busiest: " + r.topName);
    var lvl = r.level == null ? null : HG.LEVELS[r.level] || null;
    var acts = [r.eased ? r.eased + " slowed" : "", r.paused ? r.paused + " paused" : ""].filter(Boolean).join(", ");
    line(lvl || "—", "guard" + (acts ? " · " + acts : ""), lvl === "PAUSE" ? "tone-red" : lvl === "EASE" ? "tone-amber" : "tone-green");
    var near = null;
    V.data.events.forEach(function (e) { if (Math.abs(e.t - r.t) <= g.step && (!near || Math.abs(e.t - r.t) < Math.abs(near.t - r.t))) near = e; });
    var W = 36;
    if (near) G.wrap(near.text, W - 4, 2).forEach(function (ln) { lines.push([[ln, "tone-text tt-ev"]]); });
    var bf = new G.Buf(W, lines.length + 2);
    bf.box(0, 0, W, lines.length + 2, "tone-muted");
    bf.put(2, 0, " " + fmt.clock(r.t).slice(0, 5) + (V.data.hours > 24 ? " · " + day(r.t) : "") + " ", "tone-bright tt-time");
    lines.forEach(function (parts, i) {
      var x = 2;
      parts.forEach(function (pt) { x = bf.put(x, i + 1, G.clip(pt[0], W - 2 - x), pt[1]); });
    });
    G.paint(V.tip, bf, V.tipSt);
    V.tip.hidden = false;
    var cx = g.x0 + cur, left = cx + 2;
    if (left + W > V.C - 1) left = cx - 1 - W;
    V.tip.style.left = Math.max(0, left) * G.cw + "px";
    V.tip.style.top = G.ch + "px";
  }

  /* ---------- the same data as a table (≤ 60 rows, bucketed) ---------- */
  function renderTable() {
    var wrap = V.tableWrap, d = V.data;
    if (!d || !d.rows.length) {
      var e = new G.Buf(V.C, 1);
      e.put(0, 0, "Nothing to show yet.", "tone-dim hs-empty");
      G.paint(wrap, e, V.tableSt);
      return;
    }
    var rows = d.rows, n = Math.min(60, rows.length), per = Math.ceil(rows.length / n), out = [];
    for (var i = 0; i < rows.length; i += per) {
      var bk = rows.slice(i, i + per), o = { t: bk[0].t, t2: bk[bk.length - 1].t, battery: null, chip: null, w: 0, wn: 0, level: 0, eased: 0, paused: 0, top: {} };
      bk.forEach(function (r) {
        if (r.battery !== null) o.battery = o.battery === null ? r.battery : Math.max(o.battery, r.battery);
        if (r.chip !== null) o.chip = o.chip === null ? r.chip : Math.max(o.chip, r.chip);
        if (r.systemW !== null) { o.w += r.systemW; o.wn++; }
        o.level = Math.max(o.level, r.level || 0);
        o.eased = Math.max(o.eased, r.eased); o.paused = Math.max(o.paused, r.paused);
        if (r.topName) o.top[r.topName] = (o.top[r.topName] || 0) + 1;
      });
      out.push(o);
    }
    var cols = [["time", 13 + (d.hours > 24 ? 7 : 0)], ["battery max", 12], ["chip max", 10], ["whole Mac avg", 14], ["busiest", 30], ["guard", 30]];
    var b = new G.Buf(V.C, out.length + 3), x = 0;
    cols.forEach(function (c, i) { b.put(x, 0, i > 0 && i < 4 ? G.padL(c[0], c[1]) : G.pad(c[0], c[1]), "tone-muted"); x += c[1] + 3; });
    b.hline(0, 1, Math.min(V.C, x), "─", "tone-line");
    out.reverse().forEach(function (o, k) {
      var top = Object.keys(o.top).sort(function (a, c) { return o.top[c] - o.top[a]; })[0] || "—";
      var vals = [
        fmt.clock(o.t).slice(0, 5) + "–" + fmt.clock(o.t2).slice(0, 5) + (d.hours > 24 ? " " + day(o.t) : ""),
        fmt.temp(o.battery), fmt.temp(o.chip), o.wn ? fmt.watts(o.w / o.wn) : "—", top,
        (HG.LEVELS[o.level] || "OK") + (o.eased || o.paused ? " · " + [o.eased ? o.eased + " slowed" : "", o.paused ? o.paused + " paused" : ""].filter(Boolean).join(", ") : "")
      ];
      var xx = 0;
      vals.forEach(function (v, i) {
        var w = cols[i][1];
        b.put(xx, k + 2, i > 0 && i < 4 ? G.padL(v, w) : G.pad(v, w), i === 5 && o.level ? (o.level >= 2 ? "tone-red" : "tone-amber") : i ? "tone-text" : "tone-dim");
        xx += w + 3;
      });
    });
    G.paint(wrap, b, V.tableSt);
  }

  HG.history = { state: state };
  HG.tabs.register("history", { label: "History", order: 20, count: null, mount: mount, unmount: unmount });
})();
