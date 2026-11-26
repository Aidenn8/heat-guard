/* HISTORY: battery, chip and whole-Mac power over 1 h / 6 h / 24 h / 7 d.
   Three small charts on one time axis (each with its own scale; never two
   scales on one chart), the limits drawn as bands, and a guard lane under
   them showing when it slowed or paused work. The data comes from the app's
   log: {cmd:"history", hours} → window.heat.history({hours, rows, events}).
   Drawn on two canvases: the base redraws only when data or size changes,
   the overlay (crosshair) on hover. */
(function () {
  "use strict";
  var HG = window.HG, fmt = HG.fmt, h = HG.h, num = HG.num;
  var RANGES = [[1, "1 h"], [6, "6 h"], [24, "24 h"], [168, "7 d"]];
  var C = {
    surface: "#0b100c", grid: "#18221b", axis: "#26332a", text: "#6a7862", textHi: "#98a691", bright: "#e6f0e1",
    battery: "#7fd39a", chip: "#7fd39a", system: "#b9c7b4",
    green: [92, 240, 140], amber: [255, 181, 71], red: [255, 74, 104], cyan: [70, 212, 228], orange: [255, 136, 64]
  };
  function rgba(c, a) { return "rgba(" + c[0] + "," + c[1] + "," + c[2] + "," + a + ")"; }
  var FONT = '10px ui-monospace, "SF Mono", SFMono-Regular, Menlo, monospace';

  var state = { hours: 1, table: false };
  var cache = null;   /* the last answer, shown at once when the tab opens again */
  var V = null;

  function mount(el) {
    V = { el: el, data: null, hover: null, want: state.hours };
    V.range = h("span", { "class": "hist-range", role: "group", "aria-label": "Time range" }, RANGES.map(function (r) {
      return h("button", { "class": "fchip", type: "button", "data-hours": String(r[0]) }, r[1]);
    }));
    V.status = h("span", { "class": "micro hist-status" });
    V.tableBtn = h("button", { "class": "chipbtn hist-tablebtn", type: "button", "aria-pressed": "false", title: "Show the same readings as a table" }, "Table");
    var head = h("div", { "class": "sec-head" }, [
      h("span", { "class": "sec-title", text: "History" }), V.range, h("span", { "class": "sec-fill" }), V.status, V.tableBtn
    ]);
    V.sum = h("div", { "class": "hist-sum panel" });
    V.base = h("canvas", { "class": "hist-base", "aria-hidden": "true" });
    V.over = h("canvas", { "class": "hist-over", "aria-hidden": "true" });
    V.tip = h("div", { "class": "hist-tip", hidden: true });
    V.labels = h("div", { "class": "hist-labels", "aria-hidden": "true" });
    V.note = h("div", { "class": "hist-note", hidden: true });
    V.chart = h("div", { "class": "hist-chart", tabindex: "0", role: "img", "data-rows": "0", "data-markers": "0" },
      [V.base, V.labels, V.over, V.tip, V.note]);
    V.tableWrap = h("div", { "class": "hist-table-wrap", hidden: true });
    V.root = h("section", { "class": "hist-view" }, [head, V.sum, h("div", { "class": "hist-body panel" }, [V.chart, V.tableWrap])]);
    el.appendChild(V.root);

    V.range.addEventListener("click", function (e) {
      var b = e.target.closest("[data-hours]");
      if (b) request(+b.getAttribute("data-hours"));
    });
    V.tableBtn.addEventListener("click", function () { state.table = !state.table; layoutMode(); });
    V.over.addEventListener("pointermove", function (e) { pointAt(e.clientX); });
    V.over.addEventListener("pointerleave", function () { setHover(null); });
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
    if (window.ResizeObserver) { V.ro = new ResizeObserver(function () { sizeAndDraw(); }); V.ro.observe(V.chart); }
    else { V.onResize = sizeAndDraw; window.addEventListener("resize", V.onResize); }
    markRange();
    layoutMode();
    if (cache && cache.hours === state.hours) {
      V.data = cache;
      renderSummary();
      if (state.table) renderTable(); else sizeAndDraw();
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

  function markRange() {
    Array.prototype.forEach.call(V.range.children, function (b) {
      var on = +b.getAttribute("data-hours") === state.hours;
      b.classList.toggle("is-active", on);
      b.setAttribute("aria-pressed", on ? "true" : "false");
    });
  }
  function layoutMode() {
    V.tableBtn.classList.toggle("is-on", state.table);
    V.tableBtn.setAttribute("aria-pressed", state.table ? "true" : "false");
    V.chart.hidden = state.table;
    V.tableWrap.hidden = !state.table;
    if (state.table) renderTable(); else sizeAndDraw();
  }

  function request(hours, quiet) {
    state.hours = hours;
    V.want = hours;
    V.stale = false;
    markRange();
    if (!quiet) {
      V.chart.classList.add("is-loading");
      HG.text(V.status, "loading…");
    }
    clearTimeout(V.timeout);
    V.timeout = setTimeout(function () {
      if (!V || V.want !== hours || (V.data && V.data.hours === hours)) return;
      HG.text(V.status, "no answer from the app");
      V.chart.classList.remove("is-loading");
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
    HG.text(V.status, rows.length ? rows.length + " readings from the guard's log" : "");
    if (HG.log && HG.log.merge) HG.log.merge(events);
    renderSummary();
    if (state.table) renderTable(); else sizeAndDraw();
  }

  /* ---------- summary: plain facts about the range ---------- */
  function cell(label, value, sub, tone) {
    return h("div", { "class": "hs-cell" + (tone ? " " + tone : "") }, [
      h("span", { "class": "lbl", text: label }), h("span", { "class": "hs-val", text: value }), h("span", { "class": "hs-sub", text: sub })
    ]);
  }
  function lim(k, d) { var s = HG.store.get(); var v = s && num(s.limits[k]); return v === null || v === undefined ? d : v; }
  function spacing(rows) {
    if (rows.length < 2) return 60;
    var ds = [];
    for (var i = 1; i < rows.length; i++) ds.push(rows[i].t - rows[i - 1].t);
    ds.sort(function (a, b) { return a - b; });
    return Math.max(1, ds[Math.floor(ds.length / 2)]);
  }
  function renderSummary() {
    var d = V.data;
    V.sum.textContent = "";
    if (!d) return;
    var rows = d.rows, label = RANGES.filter(function (r) { return r[0] === d.hours; })[0];
    var span = label ? label[1] : fmt.duration(d.hours * 3600);
    if (!rows.length) {
      V.sum.appendChild(h("div", { "class": "hs-empty", text: "Nothing in the guard's log for the last " + span + "." }));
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
    V.sum.appendChild(cell("Battery peak", bp === null ? "none" : fmt.temp(bp), bsub, bp !== null && bp >= pause ? "tone-red" : bp !== null && bp >= ease ? "tone-amber" : ""));
    V.sum.appendChild(cell("Chip peak", fmt.temp(cp), cp === null ? "no reading" : "average " + fmt.temp(avg("chip"))));
    V.sum.appendChild(cell("Whole Mac", wa === null ? "—" : fmt.watts(wa) + " avg", wp === null ? "no power reading" : "peak " + fmt.watts(wp)));
    V.sum.appendChild(cell("Guard", slowS || pauseS ? [slowS ? fmt.duration(slowS) + " easing" : "", pauseS ? fmt.duration(pauseS) + " pausing" : ""].filter(Boolean).join(", ") : "never stepped in",
      acts ? "acted " + acts + (acts === 1 ? " time" : " times") : "nothing slowed or paused", slowS || pauseS ? "tone-amber" : ""));
    var tops = {}, best = null;
    rows.forEach(function (r) { if (r.topName) { tops[r.topName] = (tops[r.topName] || 0) + 1; if (!best || tops[r.topName] > tops[best]) best = r.topName; } });
    V.sum.appendChild(cell("Busiest most often", best || "—", best ? "top process " + Math.round(tops[best] / rows.length * 100) + "% of the time" : ""));
    var first = rows[0].t, from = HG.store.now() - d.hours * 3600;
    if (first > from + step * 3) V.sum.appendChild(h("div", { "class": "hs-note", text: "The log starts at " + fmt.clock(first) + (d.hours > 24 ? " on " + day(first) : "") + "; there's nothing earlier." }));
  }
  function day(t) {
    var d = new Date(t * 1000);
    return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()] + " " + d.getDate();
  }

  /* ---------- the chart ---------- */
  function sizeAndDraw() {
    if (!V || state.table) return;
    var W = V.chart.clientWidth, H = V.chart.clientHeight;
    if (W < 50 || H < 50) return;
    var dpr = Math.min(2, window.devicePixelRatio || 1);
    [V.base, V.over].forEach(function (c) {
      if (c.width !== Math.round(W * dpr) || c.height !== Math.round(H * dpr)) {
        c.width = Math.round(W * dpr); c.height = Math.round(H * dpr);
        c.style.width = W + "px"; c.style.height = H + "px";
      }
    });
    V.W = W; V.H = H; V.dpr = dpr;
    drawBase();
    drawOver();
  }

  function niceStep(span, target) {
    var raw = span / target, mag = Math.pow(10, Math.floor(Math.log10(raw))), n = raw / mag;
    return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * mag;
  }

  function geometry(d) {
    var W = V.W, H = V.H;
    var g = { padL: 44, padR: 78, padT: 8, axisH: 24, laneH: 30, gap: 12 };
    g.x0 = g.padL; g.x1 = W - g.padR;
    var avail = H - g.padT - g.axisH - g.laneH - g.gap * 3;
    var hb = Math.round(avail * 0.42), hc = Math.round(avail * 0.29), hs = avail - hb - hc;
    var y = g.padT;
    g.panels = [];
    var rows = d.rows;
    function ext(k) { var lo = Infinity, hi = -Infinity; rows.forEach(function (r) { if (r[k] !== null) { lo = Math.min(lo, r[k]); hi = Math.max(hi, r[k]); } }); return lo <= hi ? [lo, hi] : null; }
    var calm = lim("batteryCalm", 35), ease = lim("batteryEase", 37), pause = lim("batteryPause", 40);
    var cCalm = lim("chipCalm", 95), cEase = lim("chipEase", 105);
    var eb = ext("battery"), ec = ext("chip"), es = ext("systemW");
    g.panels.push({ key: "battery", title: "Battery", unit: "°C", y: y, h: hb, color: C.battery,
      lo: Math.min(eb ? Math.floor(eb[0] - 1) : 25, calm - 6), hi: Math.max(pause + 2, eb ? Math.ceil(eb[1] + 0.5) : 0),
      marks: [[calm, "calm", C.green], [ease, "slow", C.amber], [pause, "pause", C.red]],
      zones: [[ease, pause, C.amber, 0.07], [pause, Infinity, C.red, 0.08]], warm: ease, hot: pause, fmt: fmt.temp });
    y += hb + g.gap;
    g.panels.push({ key: "chip", title: "Chip", unit: "°C", y: y, h: hc, color: C.chip,
      lo: Math.min(ec ? Math.floor(ec[0] / 10) * 10 : 30, 30), hi: Math.max(cEase + 5, ec ? Math.ceil(ec[1] / 10) * 10 : 0),
      marks: [[cCalm, "calm", C.green], [cEase, "slow", C.amber]],
      zones: [[cCalm, cEase, C.amber, 0.05], [cEase, Infinity, C.red, 0.07]], warm: cCalm, hot: cEase, fmt: fmt.temp });
    y += hc + g.gap;
    var top = es ? es[1] * 1.15 : 10;
    var st = niceStep(Math.max(10, top), 3);
    g.panels.push({ key: "systemW", title: "Whole Mac", unit: "W", y: y, h: hs, color: C.system,
      lo: 0, hi: Math.ceil(Math.max(10, top) / st) * st, marks: [], zones: [], fmt: fmt.watts });
    y += hs + g.gap;
    g.lane = { y: y, h: g.laneH };
    g.axisY = y + g.laneH + 4;
    g.t1 = Math.max(HG.store.now(), rows.length ? rows[rows.length - 1].t : 0);
    g.t0 = g.t1 - d.hours * 3600;
    g.X = function (t) { return g.x0 + (t - g.t0) / (g.t1 - g.t0) * (g.x1 - g.x0); };
    g.panels.forEach(function (p) {
      p.Y = function (v) { return p.y + p.h - (HG.clamp(v, p.lo, p.hi) - p.lo) / (p.hi - p.lo) * p.h; };
    });
    g.step = spacing(rows);
    return g;
  }

  function drawBase() {
    var ctx = V.base.getContext("2d"), W = V.W, H = V.H, d = V.data;
    ctx.setTransform(V.dpr, 0, 0, V.dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    V.labels.textContent = "";
    V.note.hidden = true;
    if (!d) { V.plot = null; return; }
    var g = geometry(d), rows = d.rows.filter(function (r) { return r.t >= g.t0 - g.step; });
    V.plot = { g: g, rows: rows };
    V.chart.setAttribute("data-rows", String(rows.length));
    ctx.font = FONT;
    ctx.textBaseline = "middle";

    /* guard actions: faint columns through every chart, solid blocks in the lane */
    var markers = 0, prev = false;
    rows.forEach(function (r, i) {
      var a = r.eased > 0 || r.paused > 0;
      if (a && !prev) markers++;
      prev = a;
      var lvl = r.level || 0;
      if (!a && lvl <= 0) return;
      var xa = g.X(r.t), xb = i + 1 < rows.length && rows[i + 1].t - r.t < g.step * 3 ? g.X(rows[i + 1].t) : xa + Math.max(2, (g.x1 - g.x0) * g.step / (g.t1 - g.t0));
      var c = r.paused > 0 || lvl >= 2 ? C.red : C.amber;
      ctx.fillStyle = rgba(c, 0.07);
      ctx.fillRect(xa, g.padT, Math.max(1, xb - xa), g.lane.y - g.padT - g.gap / 2);
      ctx.fillStyle = rgba(c, lvl >= 1 ? 0.75 : 0.45);
      ctx.fillRect(xa, g.lane.y + 7, Math.max(1.5, xb - xa), 10);
    });
    V.chart.setAttribute("data-markers", String(markers));

    g.panels.forEach(function (p) { drawPanel(ctx, g, p, rows); });

    /* lane: baseline, label, events */
    var ly = g.lane.y + 12;
    ctx.strokeStyle = C.axis; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(g.x0, ly + 0.5); ctx.lineTo(g.x1, ly + 0.5); ctx.stroke();
    label("Guard", g.x0 + 8, g.lane.y + 1, "hl-title hl-lane");
    if (!markers && !rows.some(function (r) { return (r.level || 0) > 0; })) label("didn't slow or pause anything in this range", g.x0 + (g.x1 - g.x0) / 2, ly, "hl-quiet");
    var kinds = HG.dict({ pause: C.red, slow: C.amber, resume: C.green, manual: C.orange, warn: C.amber, guard: C.orange, error: C.red });
    d.events.forEach(function (e) {
      if (e.t < g.t0 || e.t > g.t1 || !kinds[e.kind]) return;
      var x = g.X(e.t);
      ctx.fillStyle = C.surface;
      ctx.beginPath(); ctx.arc(x, g.lane.y + 25, 4.5, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = rgba(kinds[e.kind], 0.9);
      ctx.beginPath(); ctx.arc(x, g.lane.y + 25, 2.5, 0, Math.PI * 2); ctx.fill();
    });

    /* time axis */
    var span = g.t1 - g.t0, px = g.x1 - g.x0;
    var steps = [300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400];
    var stp = steps.filter(function (s) { return px / (span / s) >= 92; })[0] || 86400;
    var tz = new Date().getTimezoneOffset() * 60;
    var first = Math.ceil((g.t0 - tz) / stp) * stp + tz;
    ctx.fillStyle = C.text;
    ctx.textAlign = "center";
    for (var t = first; t <= g.t1; t += stp) {
      var x = g.X(t);
      if (x < g.x0 + 18 || x > g.x1 - 48) continue;
      ctx.strokeStyle = C.grid;
      ctx.beginPath(); ctx.moveTo(Math.round(x) + 0.5, g.padT); ctx.lineTo(Math.round(x) + 0.5, g.lane.y + g.laneH); ctx.stroke();
      ctx.fillText(stp >= 86400 ? day(t) : fmt.clock(t).slice(0, 5), x, g.axisY + 8);
    }
    ctx.textAlign = "right";
    ctx.fillText("now", g.x1, g.axisY + 8);

    if (!rows.length) {
      V.note.hidden = false;
      HG.text(V.note, V.chart.classList.contains("is-loading") ? "" : "Nothing in the guard's log for this range yet.");
    }
  }

  function label(text, x, y, cls) {
    var el = h("span", { "class": "hl " + (cls || ""), text: text, style: "left:" + Math.round(x) + "px;top:" + Math.round(y) + "px" });
    V.labels.appendChild(el);
    return el;
  }

  function drawPanel(ctx, g, p, rows) {
    var x0 = g.x0, x1 = g.x1, yt = p.y, yb = p.y + p.h;
    /* zones (the guard's limits) */
    p.zones.forEach(function (z) {
      if (z[0] >= p.hi) return;
      var ya = p.Y(Math.min(z[1], p.hi)), yb2 = p.Y(Math.max(z[0], p.lo));
      ctx.fillStyle = rgba(z[2], z[3]);
      ctx.fillRect(x0, ya, x1 - x0, yb2 - ya);
    });
    /* grid + y ticks */
    var stp = niceStep(p.hi - p.lo, p.h > 140 ? 4 : 3);
    ctx.lineWidth = 1;
    ctx.textAlign = "right";
    for (var v = Math.ceil(p.lo / stp) * stp; v <= p.hi + 1e-9; v += stp) {
      var y = Math.round(p.Y(v)) + 0.5;
      ctx.strokeStyle = C.grid;
      ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1, y); ctx.stroke();
      ctx.fillStyle = C.text;
      if (y > yt + 14) ctx.fillText(String(Math.round(v * 10) / 10), x0 - 8, y);
    }
    ctx.strokeStyle = C.axis;
    ctx.beginPath(); ctx.moveTo(x0, yb + 0.5); ctx.lineTo(x1, yb + 0.5); ctx.stroke();
    /* limit marks, labelled at the right */
    p.marks.forEach(function (m) {
      if (m[0] < p.lo || m[0] > p.hi) return;
      var y = Math.round(p.Y(m[0])) + 0.5;
      ctx.strokeStyle = rgba(m[2], 0.55);
      ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1 + 6, y); ctx.stroke();
      label(m[0] + " " + m[1], x1 + 10, y, "hl-mark tone-" + (m[2] === C.red ? "red" : m[2] === C.amber ? "amber" : "green"));
    });
    label(p.title + " · " + p.unit, x0 + 8, yt + 9, "hl-title");

    /* the line, broken where the log has a gap (asleep, guard off) */
    var gapS = g.step * 3.5, segs = [], cur = null;
    rows.forEach(function (r, i) {
      var v = r[p.key];
      if (v === null || (cur && r.t - rows[i - 1].t > gapS)) { if (cur && cur.length) segs.push(cur); cur = null; }
      if (v === null) return;
      (cur = cur || []).push([g.X(r.t), p.Y(v), v]);
    });
    if (cur && cur.length) segs.push(cur);
    function path(seg) {
      ctx.beginPath();
      seg.forEach(function (q, k) { if (k) ctx.lineTo(q[0], q[1]); else ctx.moveTo(q[0], q[1]); });
    }
    ctx.save();
    ctx.beginPath(); ctx.rect(x0, yt, x1 - x0, p.h + 1); ctx.clip();
    segs.forEach(function (seg) {
      path(seg);
      ctx.lineTo(seg[seg.length - 1][0], yb); ctx.lineTo(seg[0][0], yb); ctx.closePath();
      ctx.fillStyle = "rgba(127, 211, 154, 0.07)";
      if (p.key === "systemW") ctx.fillStyle = "rgba(185, 199, 180, 0.06)";
      ctx.fill();
    });
    ctx.lineWidth = 1.6; ctx.lineJoin = "round"; ctx.lineCap = "round";
    /* colour by zone: series colour below the warm mark, amber, then red */
    var bands = p.warm != null ? [[p.lo - 1e3, p.warm, p.color], [p.warm, p.hot, rgba(C.amber, 1)], [p.hot, p.hi + 1e3, rgba(C.red, 1)]] : [[-1e9, 1e9, p.color]];
    bands.forEach(function (b) {
      if (b[0] > p.hi || b[1] < p.lo) return;
      ctx.save();
      var ya = p.Y(Math.min(b[1], p.hi)), yb2 = p.Y(Math.max(b[0], p.lo));
      ctx.beginPath(); ctx.rect(x0 - 2, b[1] >= p.hi ? yt - 4 : ya, x1 - x0 + 4, (b[0] <= p.lo ? yb + 4 : yb2) - (b[1] >= p.hi ? yt - 4 : ya)); ctx.clip();
      ctx.strokeStyle = b[2];
      segs.forEach(function (seg) {
        if (seg.length === 1) { ctx.fillStyle = b[2]; ctx.fillRect(seg[0][0] - 1, seg[0][1] - 1, 2, 2); return; }
        path(seg); ctx.stroke();
      });
      ctx.restore();
    });
    ctx.restore();
    /* the peak, labelled once */
    var pk = null;
    segs.forEach(function (seg) { seg.forEach(function (q) { if (!pk || q[2] > pk[2]) pk = q; }); });
    if (pk && p.key !== "systemW" || pk && pk[2] > 0) {
      ctx.fillStyle = C.surface;
      ctx.beginPath(); ctx.arc(pk[0], pk[1], 5, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = p.hot != null && pk[2] >= p.hot ? rgba(C.red, 1) : p.warm != null && pk[2] >= p.warm ? rgba(C.amber, 1) : p.color;
      ctx.beginPath(); ctx.arc(pk[0], pk[1], 3.2, 0, Math.PI * 2); ctx.fill();
      var right = pk[0] < x1 - 110;
      var el = label("peak " + p.fmt(pk[2]), pk[0] + (right ? 9 : -9), pk[1] - (pk[1] - yt < 16 ? -12 : 12), "hl-peak" + (right ? "" : " is-left"));
      el.title = "Highest reading in this range";
    }
  }

  /* ---------- hover ---------- */
  function pointAt(clientX) {
    if (!V.plot || !V.plot.rows.length) return;
    var r = V.over.getBoundingClientRect(), x = clientX - r.left, g = V.plot.g, rows = V.plot.rows;
    if (x < g.x0 - 10 || x > g.x1 + 10) { setHover(null); return; }
    var t = g.t0 + (x - g.x0) / (g.x1 - g.x0) * (g.t1 - g.t0);
    var lo = 0, hi = rows.length - 1;
    while (hi - lo > 1) { var m = (lo + hi) >> 1; if (rows[m].t < t) lo = m; else hi = m; }
    setHover(Math.abs(rows[lo].t - t) <= Math.abs(rows[hi].t - t) ? lo : hi);
  }
  /* redrawn only when the hovered reading changes, so at most once per
     reading crossed: cheap enough to do right away */
  function setHover(i) {
    if (!V || i === V.hover) return;
    V.hover = i;
    drawOver();
  }
  function drawOver() {
    if (!V || !V.W) return;
    var ctx = V.over.getContext("2d");
    ctx.setTransform(V.dpr, 0, 0, V.dpr, 0, 0);
    ctx.clearRect(0, 0, V.W, V.H);
    if (V.hover == null || !V.plot || !V.plot.rows[V.hover]) { V.tip.hidden = true; return; }
    var g = V.plot.g, r = V.plot.rows[V.hover], x = Math.round(g.X(r.t)) + 0.5;
    ctx.strokeStyle = "rgba(230, 240, 225, 0.35)";
    ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x, g.padT); ctx.lineTo(x, g.lane.y + g.laneH); ctx.stroke();
    g.panels.forEach(function (p) {
      var v = r[p.key];
      if (v === null) return;
      var y = p.Y(v);
      ctx.fillStyle = C.surface;
      ctx.beginPath(); ctx.arc(x, y, 6, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = p.hot != null && v >= p.hot ? rgba(C.red, 1) : p.warm != null && v >= p.warm ? rgba(C.amber, 1) : p.color;
      ctx.beginPath(); ctx.arc(x, y, 4, 0, Math.PI * 2); ctx.fill();
    });
    renderTip(r, x, g);
  }
  function renderTip(r, x, g) {
    var tip = V.tip;
    tip.textContent = "";
    var when = fmt.clock(r.t).slice(0, 5) + (V.data.hours > 24 ? " · " + day(r.t) : "");
    tip.appendChild(h("div", { "class": "tt-time", text: when }));
    function line(val, lab, key) {
      tip.appendChild(h("div", { "class": "tt-row" }, [h("i", { "class": "tt-key k-" + key }), h("b", { text: val }), h("span", { text: lab })]));
    }
    line(r.battery === null ? "—" : fmt.temp(r.battery), "battery", "battery");
    line(fmt.temp(r.chip), "chip", "chip");
    line(fmt.watts(r.systemW), "whole Mac", "system");
    if (r.topName) line(fmt.watts(r.topW), "busiest: " + r.topName, "top");
    var lvl = r.level == null ? null : HG.LEVELS[r.level] || null;
    var acts = [r.eased ? r.eased + " slowed" : "", r.paused ? r.paused + " paused" : ""].filter(Boolean).join(", ");
    line(lvl || "—", "guard" + (acts ? " · " + acts : ""), lvl === "PAUSE" ? "pause" : lvl === "EASE" ? "ease" : "ok");
    /* the nearest logged event, if one falls in this reading */
    var near = null;
    V.data.events.forEach(function (e) { if (Math.abs(e.t - r.t) <= g.step && (!near || Math.abs(e.t - r.t) < Math.abs(near.t - r.t))) near = e; });
    if (near) tip.appendChild(h("div", { "class": "tt-ev", text: near.text }));
    tip.hidden = false;
    var w = tip.offsetWidth, left = x + 14;
    if (left + w > V.W - 6) left = x - 14 - w;
    tip.style.left = Math.max(4, left) + "px";
    tip.style.top = (g.padT + 4) + "px";
  }

  /* ---------- the same data as a table (≤ 60 rows, bucketed) ---------- */
  function renderTable() {
    var wrap = V.tableWrap, d = V.data;
    wrap.textContent = "";
    if (!d || !d.rows.length) { wrap.appendChild(h("div", { "class": "hs-empty", text: "Nothing to show yet." })); return; }
    var rows = d.rows, n = Math.min(60, rows.length), per = Math.ceil(rows.length / n), out = [];
    for (var i = 0; i < rows.length; i += per) {
      var b = rows.slice(i, i + per), o = { t: b[0].t, t2: b[b.length - 1].t, battery: null, chip: null, w: 0, wn: 0, level: 0, eased: 0, paused: 0, top: {} };
      b.forEach(function (r) {
        if (r.battery !== null) o.battery = o.battery === null ? r.battery : Math.max(o.battery, r.battery);
        if (r.chip !== null) o.chip = o.chip === null ? r.chip : Math.max(o.chip, r.chip);
        if (r.systemW !== null) { o.w += r.systemW; o.wn++; }
        o.level = Math.max(o.level, r.level || 0);
        o.eased = Math.max(o.eased, r.eased); o.paused = Math.max(o.paused, r.paused);
        if (r.topName) o.top[r.topName] = (o.top[r.topName] || 0) + 1;
      });
      out.push(o);
    }
    var tb = h("tbody");
    out.reverse().forEach(function (o) {
      var top = Object.keys(o.top).sort(function (a, b) { return o.top[b] - o.top[a]; })[0] || "—";
      tb.appendChild(h("tr", null, [
        h("td", { text: fmt.clock(o.t).slice(0, 5) + "–" + fmt.clock(o.t2).slice(0, 5) + (d.hours > 24 ? " " + day(o.t) : "") }),
        h("td", { "class": "num", text: fmt.temp(o.battery) }),
        h("td", { "class": "num", text: fmt.temp(o.chip) }),
        h("td", { "class": "num", text: o.wn ? fmt.watts(o.w / o.wn) : "—" }),
        h("td", { text: top }),
        h("td", { text: (HG.LEVELS[o.level] || "OK") + (o.eased || o.paused ? " · " + [o.eased ? o.eased + " slowed" : "", o.paused ? o.paused + " paused" : ""].filter(Boolean).join(", ") : "") })
      ]));
    });
    wrap.appendChild(h("table", { "class": "htable" }, [
      h("thead", null, h("tr", null, ["Time", "Battery max", "Chip max", "Whole Mac avg", "Busiest", "Guard"].map(function (x, i) {
        return h("th", { "class": i > 0 && i < 4 ? "num" : null, scope: "col", text: x });
      }))),
      tb
    ]));
  }

  HG.history = { state: state };
  HG.tabs.register("history", { label: "History", order: 20, count: null, mount: mount, unmount: unmount });
})();
