/* LOG: everything the guard has said, newest first, filterable by kind,
   as plain lines on the grid (time, how long ago, a coloured kind, the text).
   Each snapshot carries the last 200 events; this keeps up to 500 across
   readings (and merges older ones that come with HISTORY), de-duplicated.
   Drill events are shown while the drill runs and never kept. */
(function () {
  "use strict";
  var HG = window.HG, fmt = HG.fmt, h = HG.h, G = HG.grid;
  var MAX = 500;
  var KINDS = [
    ["pause", "paused", "red"], ["slow", "slowed", "amber"], ["resume", "resumed", "green"], ["manual", "you", "orange"],
    ["guard", "guard", "orange"], ["warn", "warning", "amber"], ["error", "error", "red"], ["info", "note", "muted"]
  ];
  var KIND = Object.create(null);
  KINDS.forEach(function (k) { KIND[k[0]] = { label: k[1], tone: k[2] }; });
  function kindOf(e) { return HG.has(KIND, e.kind) ? e.kind : "info"; }

  /* ---------- the store (lives as long as the page) ---------- */
  var byKey = new Map(), list = [], version = 0;
  function keyOf(e) { return e.t.toFixed(3) + "|" + e.kind + "|" + e.text; }
  function merge(events) {
    if (!Array.isArray(events)) return;
    var added = false;
    for (var i = 0; i < events.length; i++) {
      var e = events[i];
      if (!e || e.drill || typeof e.t !== "number" || !isFinite(e.t)) continue;
      var k = keyOf(e);
      if (byKey.has(k)) continue;
      var o = { t: e.t, kind: String(e.kind || "info"), text: String(e.text == null ? "" : e.text), key: k };
      byKey.set(k, o);
      list.push(o);
      added = true;
    }
    if (!added) return;
    list.sort(function (a, b) { return b.t - a.t; });
    if (list.length > MAX) {
      list.slice(MAX).forEach(function (o) { byKey.delete(o.key); });
      list.length = MAX;
    }
    version++;
  }
  HG.on("snapshot", function () {
    var raw = HG.store.raw();
    var before = version;
    if (raw) merge(raw.events);
    if (!V) return;
    /* re-render when something changed; otherwise just keep "12 min ago"
       true, at most every 10 s (no animation loop on this tab) */
    var now = performance.now();
    var snap = HG.store.get(), drill = !!(snap && snap.drill);
    if (version !== before || V.drawnVersion !== version || drill || drill !== V.drill) render();
    else if (now - (V.relAt || 0) >= 10000) relTimes();
    V.drill = drill;
  });
  HG.log = {
    merge: function (evs) { merge(evs); if (V) render(); },
    size: function () { return list.length; },
    list: function () { return list.slice(); }
  };

  /* ---------- the view ---------- */
  var filter = "all";
  var V = null;

  function mount(el) {
    G.ready();
    V = { el: el, rows: new Map(), days: new Map(), C: 0, headSt: {} };
    V.root = h("section", { "class": "log-view gview" });
    V.host = h("div", { "class": "ghost" });
    V.head = h("div", { "class": "log-head" });
    V.list = h("ol", { "class": "loglist" });
    V.empty = h("div", { "class": "gl log-empty tone-dim", hidden: true });
    V.scroll = h("div", { "class": "log-scroll" }, [V.list, V.empty]);
    V.host.appendChild(V.head);
    V.host.appendChild(h("div", { "class": "gl" }));
    V.host.appendChild(V.scroll);
    V.root.appendChild(V.host);
    el.appendChild(V.root);
    V.head.addEventListener("click", function (e) {
      var b = e.target.closest("[data-kind]");
      if (!b) return;
      filter = b.getAttribute("data-kind");
      V.chipKey = null;
      render();
    });
    if (window.ResizeObserver) { V.ro = new ResizeObserver(function () { size(); }); V.ro.observe(V.root); }
    else { V.onResize = size; window.addEventListener("resize", V.onResize); }
    size();
    render();
  }
  function unmount() {
    if (!V) return;
    if (V.ro) V.ro.disconnect();
    if (V.onResize) window.removeEventListener("resize", V.onResize);
    V.root.remove();
    V = null;
  }
  function size() {
    if (!V) return;
    var fit = G.place(V.root, V.host, true), C = fit.C, R = fit.R;
    if (C < 60 || R < 6) return;
    V.scroll.style.height = (R - 2) * G.ch + "px";
    if (C === V.C) return;
    V.C = C;
    /* the lines are cut to the width: build them again */
    V.list.textContent = "";
    V.rows = new Map(); V.days = new Map(); V.chipKey = null;
    render();
  }

  function dayLabel(t, now) {
    var d = new Date(t * 1000), n = new Date(now * 1000);
    var a = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    var b = new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime();
    var diff = Math.round((b - a) / 86400000);
    if (diff === 0) return "Today";
    if (diff === 1) return "Yesterday";
    return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getDay()] + " " + d.getDate() + " " +
      ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()];
  }

  function render() {
    if (!V) return;
    V.drawnVersion = version;
    V.relAt = performance.now();
    var snap = HG.store.get();
    var drillEvents = snap && snap.drill ? snap.events.filter(function (e) { return e.drill; }).map(function (e) {
      return { t: e.t, kind: e.kind, text: e.text, key: "d|" + e.t.toFixed(3) + "|" + e.text, drill: true };
    }) : [];
    var all = drillEvents.length ? drillEvents.concat(list).sort(function (a, b) { return b.t - a.t; }) : list;
    var counts = { all: all.length };
    all.forEach(function (e) { var k = kindOf(e); counts[k] = (counts[k] || 0) + 1; });

    var shown = filter === "all" ? all : all.filter(function (e) { return kindOf(e) === filter; });
    var now = HG.store.now();

    /* keyed: day headers and rows in order, reusing nodes */
    var want = new Set(), at = V.list.firstChild, lastDay = null;
    function place(node) { if (at !== node) V.list.insertBefore(node, at); at = node.nextSibling; }
    shown.forEach(function (e) {
      var dl = dayLabel(e.t, now);
      if (dl !== lastDay) {
        lastDay = dl;
        var dk = "day|" + dl;
        var dn = V.days.get(dk);
        if (!dn) {
          dn = h("li", { "class": "lday" }, [h("span", { "class": "tone-line", text: G.fix("── ") }), h("span", { "class": "tone-muted", text: dl + " " }),
            h("span", { "class": "tone-line", text: G.fix(G.rep("─", Math.max(0, V.C - G.width(dl) - 5))) })]);
          V.days.set(dk, dn);
        }
        want.add(dk);
        place(dn);
      }
      want.add(e.key);
      var r = V.rows.get(e.key);
      if (!r) { r = buildRow(e); V.rows.set(e.key, r); }
      place(r.li);
      HG.text(r.rel, G.pad(rel(e.t, now), 17));
    });
    while (at) { var nx = at.nextSibling; at.remove(); at = nx; }
    V.rows.forEach(function (r, k) { if (!want.has(k)) V.rows.delete(k); });
    V.days.forEach(function (n, k) { if (!want.has(k)) V.days.delete(k); });
    V.empty.hidden = shown.length > 0;
    if (!shown.length) HG.text(V.empty, filter === "all" ? "Nothing logged yet." : "No “" + KIND[filter].label + "” events kept.");
    V.statText = list.length + " events kept" + (list.length >= MAX ? " (the newest " + MAX + ")" : "") + ", newest first";
    drawHead(counts);
  }

  function rel(t, now) {
    var d = now - t;
    return d < 2 ? "just now" : fmt.duration(d) + " ago";
  }
  function relTimes() {
    if (!V) return;
    V.relAt = performance.now();
    var now = HG.store.now();
    V.rows.forEach(function (r) { HG.text(r.rel, G.pad(rel(r.t, now), 17)); });
  }

  function buildRow(e) {
    var k = kindOf(e), info = KIND[k];
    var r = { t: e.t };
    var room = Math.max(10, V.C - 41 - (e.drill ? 9 : 0));
    r.li = h("li", { "class": "lrow k-" + k + (e.drill ? " is-drill" : ""), "data-kind": k, "data-t": String(e.t), title: e.text }, [
      h("span", { "class": "lr-time tone-dim", text: "  " + fmt.clock(e.t) + "  " }),
      r.rel = h("span", { "class": "lr-rel tone-dim" }),
      h("span", { "class": "lr-kind tone-" + info.tone, text: G.pad(info.label, 9) }),
      h("span", { "class": "lr-text " + (e.drill ? "tone-amber" : "tone-text"), text: G.clip(e.text, room) }),
      e.drill ? h("span", { "class": "tone-amber lr-drill", text: "  [drill]" }) : null
    ]);
    return r;
  }

  /* the head line: title, a chip per kind that has events, the count */
  function drawHead(counts) {
    var key = JSON.stringify(counts) + filter + V.statText + V.C;
    if (key === V.chipKey) return;
    V.chipKey = key;
    var b = new G.Buf(V.C, 1), x = b.put(0, 0, "LOG", "tone-bright sec-title") + 2;
    [["all", "all", "text"]].concat(KINDS).forEach(function (k) {
      var n = counts[k[0]] || 0, on = filter === k[0];
      if (!n && k[0] !== "all" && !on) return;
      var g = G.group("button", "fchip tone-" + k[2] + (on ? " is-active" : ""), { "data-kind": k[0], "aria-pressed": on ? "true" : "false" });
      x = b.put(x, 0, "[", on ? "tone-green" : "tone-dim", { g: g });
      x = b.put(x, 0, k[1], on ? "tone-bright" : "tone-" + k[2], { g: g });
      x = b.put(x, 0, " ", "", { g: g });
      x = b.put(x, 0, String(n), (on ? "tone-green" : "tone-muted") + " badge", { g: g });
      x = b.put(x, 0, "]", on ? "tone-green" : "tone-dim", { g: g }) + 1;
    });
    b.put(V.C - G.width(V.statText), 0, V.statText, "tone-dim");
    G.paint(V.head, b, V.headSt);
  }

  HG.tabs.register("log", { label: "Log", order: 40, count: function () { return list.length; }, mount: mount, unmount: unmount });
})();
