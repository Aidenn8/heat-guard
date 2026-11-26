/* PROCESSES: every one of your processes, what the guard thinks of it, and
   why, in plain words, as a box-drawn table on the grid. Searchable,
   filterable by verdict, sortable. The DOM is capped at 120 rows (search or
   filter narrows the rest), rows are reused between readings, and the order
   holds still while the pointer is on the list so nothing jumps out from
   under a click. Every cell is padded to its column, so the │ line up. */
(function () {
  "use strict";
  var HG = window.HG, fmt = HG.fmt, h = HG.h, num = HG.num, G = HG.grid;
  var MAX_ROWS = 120, CONFIRM_MS = 4000, RESORT_MS = 5000;
  var ORDER = ["paused", "slowed", "watched", "protected", "outside", "idle"];
  /* columns: id, header, sort key, width (cells) at a wide / narrow window, right-aligned */
  var COLS = [
    { id: "name", label: "name", sort: "name", w: [24, 17] },
    { id: "project", label: "project", sort: "project", w: [13, 11] },
    { id: "status", label: "guard", sort: "status", w: [14, 14] },
    { id: "watts", label: "watts", sort: "watts", w: [13, 13], num: true },
    { id: "cpu", label: "cpu", sort: "cpu", w: [5, 5], num: true, title: "Percent of one core" },
    { id: "pcore", label: "P-core", sort: "pcore", w: [6, 0], num: true, title: "Share of its CPU time on the performance cores" },
    { id: "mem", label: "memory", sort: "mem", w: [7, 0], num: true },
    { id: "pid", label: "pid", sort: "pid", w: [6, 6], num: true },
    { id: "why", label: "why", w: [0, 0] },
    { id: "act", label: "", w: [33, 33] }
  ];

  /* survives tab switches; the FLOW chips set the filter before we mount */
  var state = { filter: "all", query: "", sort: "watts", dir: -1, open: null, confirm: null, confirmAt: 0, excluded: {} };
  HG.on("filter", function (st) {
    if (st !== "all" && !HG.has(HG.STATUS, st)) return;
    state.filter = st;
    if (V) { V.order = null; render(); }
  });

  function keyOf(p) { return p.pid + ":" + Math.round(p.started || 0); }
  function isHeld(p) { return p.status === "paused" || p.status === "slowed"; }
  function cap(s) { s = String(s || ""); return s.charAt(0).toUpperCase() + s.slice(1); }
  /* bar length for watts: log scale up to 10 W, like the pipes */
  function wfrac(w) { return HG.clamp(Math.log10(1 + Math.max(0, w) / 0.02) / Math.log10(1 + 10 / 0.02), 0, 1); }
  function args(p) {
    var c = p.cmd || "";
    if (c.indexOf(p.name) === 0) c = c.slice(p.name.length);
    else { var sp = c.indexOf(" "); c = sp > 0 ? c.slice(sp) : ""; }
    return c.trim();
  }
  function toneOf(st) { var t = (HG.STATUS[st] || HG.STATUS.idle).tone; return "tone-" + (t === "dim" ? "olive" : t); }

  /* ---------- text cells ---------- */
  /* parts [[text, cls]] → nodes filling exactly n cells (cut with …, padded) */
  function fit(parts, n, right) {
    var out = [], used = 0;
    parts = parts.filter(function (p) { return p && p[0] != null && p[0] !== ""; });
    var total = parts.reduce(function (a, p) { return a + G.width(p[0]); }, 0);
    if (right && total < n) { out.push(document.createTextNode(G.rep(" ", n - total))); used = n - total; }
    for (var i = 0; i < parts.length && used < n; i++) {
      var t = String(parts[i][0]), w = G.width(t);
      if (used + w > n) t = G.clip(t, n - used);
      used += G.width(t);
      out.push(span(t, parts[i][1]));
    }
    if (used < n) out.push(document.createTextNode(G.rep(" ", n - used)));
    return out;
  }
  function span(text, cls) { return G.nodes(text, cls); }
  function fill(el, nodes) { el.textContent = ""; nodes.forEach(function (n) { el.appendChild(n); }); }

  var V = null;

  function mount(el) {
    G.ready();
    V = { el: el, rows: new Map(), order: null, hold: false, sigHead: null, C: 0, R: 0, lineSt: {} };
    V.root = h("section", { "class": "proc-view gview" });
    V.host = h("div", { "class": "ghost proc-host" });
    /* the head line: title, verdict chips, the search prompt, the count */
    V.title = h("span", { "class": "tone-bright sec-title", text: "PROCESSES" });
    V.chips = h("span", { "class": "sec-chips" });
    V.gap = h("span");
    V.search = h("input", {
      "class": "proc-search", type: "search", spellcheck: "false", autocomplete: "off",
      placeholder: "search name, command, folder or pid", "aria-label": "Search processes"
    });
    V.search.value = state.query;
    V.count = h("span", { "class": "tone-dim proc-count" });
    V.head = h("div", { "class": "gl p-head" }, [V.title, h("span", { text: "  " }), V.chips, V.gap,
      h("span", { "class": "tone-green", text: "› " }), V.search, V.count]);
    V.heatLine = h("div", { "class": "gl proc-heat" });
    V.top = h("div", { "class": "gl tone-line p-top" });
    V.ths = {};
    V.headRow = h("tr", { "class": "gl p-cols" });
    V.sepRow = h("tr", { "class": "gl tone-line p-sep" });
    V.tbody = h("tbody", { "class": "prows" });
    V.headTable = h("table", { "class": "ptable ptable-head" }, h("thead", null, [V.headRow, V.sepRow]));
    V.table = h("table", { "class": "ptable" }, V.tbody);
    V.wrap = h("div", { "class": "proc-table-wrap" }, V.table);
    V.empty = h("div", { "class": "gl proc-empty tone-dim", hidden: true });
    V.bottom = h("div", { "class": "gl tone-line p-bot" });
    V.foot = h("div", { "class": "gl proc-foot" }, [
      V.footText = h("span", { "class": "tone-dim" }),
      V.holdNote = h("span", { "class": "tone-amber hold-note", hidden: true, text: "   order held while you point at the list" })
    ]);
    [V.head, V.heatLine, h("div", { "class": "gl" }), V.top, V.headTable, V.wrap, V.empty, V.bottom, V.foot].forEach(function (n) { V.host.appendChild(n); });
    V.root.appendChild(V.host);
    el.appendChild(V.root);

    /* events */
    V.chips.addEventListener("click", function (e) {
      var b = e.target.closest("[data-status]");
      if (!b) return;
      state.filter = b.getAttribute("data-status");
      V.order = null;
      render();
    });
    var qTimer = 0;
    V.search.addEventListener("input", function () {
      clearTimeout(qTimer);
      qTimer = setTimeout(function () {
        if (!V) return;
        state.query = V.search.value.trim();
        V.order = null;
        render();
      }, 120);
    });
    V.search.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && V.search.value) { e.stopPropagation(); V.search.value = ""; state.query = ""; V.order = null; render(); }
    });
    V.headRow.addEventListener("click", function (e) {
      var th = e.target.closest("[data-sort]");
      if (th) sortBy(th.getAttribute("data-sort"));
    });
    V.headRow.addEventListener("keydown", function (e) {
      var th = e.target.closest("[data-sort]");
      if (th && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); sortBy(th.getAttribute("data-sort")); }
    });
    V.tbody.addEventListener("click", onRowClick);
    V.tbody.addEventListener("keydown", function (e) {
      var r = e.target.closest("tr.prow");
      if (r && e.target === r && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); toggleOpen(r.getAttribute("data-key")); }
    });
    V.tbody.addEventListener("mouseenter", function () { V.hold = true; V.holdNote.hidden = false; });
    V.tbody.addEventListener("mouseleave", function () { V.hold = false; V.holdNote.hidden = true; V.order = null; render(); });
    V.onKey = function (e) {
      if (e.key === "/" && document.activeElement !== V.search && !/input|textarea/i.test(e.target.tagName)) {
        e.preventDefault(); V.search.focus(); return;
      }
      if (e.key === "Escape" && (state.open || state.confirm)) { state.open = null; state.confirm = null; render(); }
    };
    document.addEventListener("keydown", V.onKey);
    V.off = HG.on("snapshot", function () { render(); });
    if (window.ResizeObserver) { V.ro = new ResizeObserver(function () { size(); }); V.ro.observe(V.root); }
    else { V.onResize = size; window.addEventListener("resize", V.onResize); }
    size();
    render();
  }

  function unmount() {
    if (!V) return;
    V.off();
    document.removeEventListener("keydown", V.onKey);
    clearTimeout(V.confirmTimer);
    if (V.ro) V.ro.disconnect();
    if (V.onResize) window.removeEventListener("resize", V.onResize);
    V.root.remove();
    V = null;
  }

  /* the columns for this width; the why column takes what is left */
  function size() {
    if (!V) return;
    var fit = G.place(V.root, V.host, true), C = fit.C, R = fit.R;
    if (C < 60) return;
    if (C === V.C && R === V.R) return;
    V.C = C; V.R = R;
    var wide = C >= 165 ? 0 : 1;
    V.cols = COLS.map(function (c) { return { c: c, w: c.w[wide] }; }).filter(function (x) { return x.w > 0 || x.c.id === "why"; });
    var why = V.cols.filter(function (x) { return x.c.id === "why"; })[0];
    function whyRoom() {
      var used = 2;
      V.cols.forEach(function (x, i) { used += (x === why ? 0 : x.w) + (i ? 3 : 1); });
      return C - used - 2;
    }
    /* the why column keeps at least 28 cells: pid goes first, then cpu, then
       the P-core and memory columns, then the name column narrows */
    ["pid", "cpu", "pcore", "mem"].forEach(function (id) {
      if (whyRoom() < 28) V.cols = V.cols.filter(function (x) { return x.c.id !== id; });
    });
    var nm = V.cols[0];
    if (whyRoom() < 28) nm.w = Math.max(12, nm.w - (28 - whyRoom()));
    why.w = Math.max(10, whyRoom());
    V.inputW = null;
    V.wrap.style.height = Math.max(3, R - 9) * G.ch + "px";
    V.layoutKey = C + "x" + R;
    drawFrame();
    V.rows.forEach(function (r) { r.sig = null; r.aKey = null; if (r.detail) r.detail.key = null; });
    if (HG.store.get()) render();
  }
  /* the table's ruled lines: ┌─┬─┐, ├─┼─┤, └─┴─┘ */
  function rule(l, m, r) {
    var s = l;
    V.cols.forEach(function (x, i) { s += (i ? m : "") + G.rep("─", x.w + 2); });
    return s.slice(0, 1) + s.slice(1) + r;
  }
  function drawFrame() {
    V.top.textContent = G.fix(rule("┌", "┬", "┐"));
    V.sepRow.textContent = G.fix(rule("├", "┼", "┤"));
    V.bottom.textContent = G.fix(rule("└", "┴", "┘"));
    V.headRow.textContent = "";
    V.ths = {};
    V.cols.forEach(function (x, i) {
      var c = x.c;
      var th = h("th", { "class": "h-" + c.id + (c.num ? " num" : ""), scope: "col", title: c.title || null });
      th.appendChild(span(i ? " │ " : "│ ", "tone-line"));
      var lab = h("span", { "class": "tone-dim h-l" }), ind = h("i", { "class": "sort-ind tone-green", "aria-hidden": "true" });
      th.appendChild(lab); th.appendChild(ind);
      th.__w = x.w; th.__lab = lab; th.__ind = ind; th.__label = c.label; th.__num = c.num;
      if (c.sort) {
        th.setAttribute("data-sort", c.sort);
        th.setAttribute("tabindex", "0");
        V.ths[c.sort] = th;
      }
      setHead(th, false, 0);
      V.headRow.appendChild(th);
    });
    V.headRow.appendChild(span(" │", "tone-line"));
  }
  function setHead(th, on, dir) {
    var label = th.__label, mark = on ? (dir > 0 ? " ▴" : " ▾") : "";
    var w = th.__w, text = G.clip(label, w - G.width(mark));
    var padN = w - G.width(text) - G.width(mark);
    th.__lab.textContent = th.__num ? G.rep(" ", padN) + text : text;
    th.__lab.className = on ? "tone-bright h-l" : "tone-dim h-l";
    th.__ind.textContent = G.fix(mark) + (th.__num ? "" : G.rep(" ", padN));
  }

  function sortBy(key) {
    if (state.sort === key) state.dir = -state.dir;
    else { state.sort = key; state.dir = (key === "name" || key === "project" || key === "status") ? 1 : -1; }
    V.order = null;
    render();
  }

  function cmp(key) {
    var d = state.dir;
    function txt(v) { return v == null ? null : String(v).toLowerCase(); }
    return function (a, b) {
      var x, y, r = 0;
      if (key === "name" || key === "project") {
        x = txt(a[key]); y = txt(b[key]);
        if (x === null || y === null) r = x === y ? 0 : x === null ? 1 : -1; /* empty last, either way */
        else r = d * x.localeCompare(y);
      } else if (key === "status") {
        r = d * (HG.STATUS[a.status].order - HG.STATUS[b.status].order);
      } else if (key === "watts" && (a.status === "paused") !== (b.status === "paused")) {
        /* a paused process shows "frozen", not a number: keep it in sight */
        r = d * (a.status === "paused" ? -1 : 1) * -1;
      } else {
        x = num(a[key]); y = num(b[key]);
        if (x === null || y === null) r = x === y ? 0 : x === null ? 1 : -1;
        else r = d * (x - y);
      }
      return r || (b.watts - a.watts) || (a.pid - b.pid);
    };
  }

  function matches(p, q) {
    if (state.filter !== "all" && p.status !== state.filter) return false;
    if (!q) return true;
    if (String(p.pid) === q) return true;
    return (p.name + "\n" + p.cmd + "\n" + (p.folder || "") + "\n" + (p.project || "")).toLowerCase().indexOf(q) >= 0;
  }

  /* ---------- rendering ---------- */
  function render() {
    if (!V || !V.cols) return;
    var snap = HG.store.get();
    if (!snap) return;
    if (state.confirm && performance.now() - state.confirmAt > CONFIRM_MS) state.confirm = null;
    var procs = snap.processes;
    var counts = { all: procs.length };
    ORDER.forEach(function (s) { counts[s] = 0; });
    procs.forEach(function (p) { counts[p.status]++; });

    var q = state.query.toLowerCase();
    var list = procs.filter(function (p) { return matches(p, q); });
    var total = list.length;
    renderHead(counts, q, total, procs.length);
    renderHeat(snap);
    var byKey = new Map();
    list.forEach(function (p) { byKey.set(keyOf(p), p); });
    /* re-sort at most every 5 s (values still update every second), and
       never while you're pointing at the list or have a row open */
    var due = !V.sortedAt || performance.now() - V.sortedAt >= RESORT_MS;
    var frozen = V.order && (V.hold || state.open || state.confirm || !due);
    var shown;
    if (frozen) {
      /* keep the order the reader is looking at; newcomers go to the end */
      shown = [];
      var seen = {};
      V.order.forEach(function (k) { var p = byKey.get(k); if (p) { shown.push(p); seen[k] = 1; } });
      if (shown.length < MAX_ROWS) {
        list.sort(cmp(state.sort));
        for (var i = 0; i < list.length && shown.length < MAX_ROWS; i++) if (!seen[keyOf(list[i])]) shown.push(list[i]);
      }
    } else {
      list.sort(cmp(state.sort));
      shown = list.slice(0, MAX_ROWS);
      V.sortedAt = performance.now();
    }
    V.order = shown.map(keyOf);
    if (state.open && !byKey.has(state.open)) state.open = null;

    var ctx = { drill: !!snap.drill, running: !!snap.guard.running && !snap.drill, guardOn: !!snap.guard.running };
    reconcile(shown, ctx);

    /* header sort marks */
    for (var k in V.ths) {
      var on = k === state.sort;
      V.ths[k].classList.toggle("is-sorted", on);
      V.ths[k].setAttribute("aria-sort", on ? (state.dir > 0 ? "ascending" : "descending") : "none");
      setHead(V.ths[k], on, state.dir);
    }

    V.empty.hidden = total > 0;
    if (!total) {
      HG.text(V.empty, "│ " + (state.query ? "Nothing matches “" + state.query + "”." :
        state.filter === "all" ? "No processes in this reading." :
        "Nothing is " + HG.STATUS[state.filter].label + " right now."));
    }
    var sortName = { name: "by name", project: "by project", status: "by guard verdict", watts: "by watts", cpu: "by CPU", pcore: "by P-core share", mem: "by memory", pid: "by pid" }[state.sort];
    var what = state.filter === "all" ? "" : " " + HG.STATUS[state.filter].label;
    HG.text(V.footText, " " + (total > shown.length
      ? "Showing " + shown.length + " of " + total + what + " processes, " + sortName + ". Search or filter to see the rest."
      : total ? "All " + total + what + " processes, " + sortName + "." : ""));
  }

  function renderHead(counts, q, total, all) {
    var countText = "  " + (q || state.filter !== "all" ? total + " of " + all : all) + " processes";
    var key = JSON.stringify(counts) + state.filter + countText + V.layoutKey;
    if (key === V.sigHead) return;
    V.sigHead = key;
    V.chips.textContent = "";
    var used = G.width("PROCESSES") + 2;
    ["all"].concat(ORDER).forEach(function (st, i) {
      var n = counts[st] || 0, info = HG.STATUS[st], active = state.filter === st;
      var label = info ? info.label : "all";
      var b = h("button", {
        "class": "fchip " + (info ? toneOf(st) : "tone-text") + (n || st === "all" ? "" : " is-zero") + (active ? " is-active" : ""),
        type: "button", "data-status": st, "aria-pressed": active ? "true" : "false",
        title: info ? cap(info.say) : "Every process of yours"
      }, [span("[", active ? "tone-green" : "tone-dim"), span(label, active ? "tone-bright" : n || st === "all" ? (info ? toneOf(st) : "tone-text") : "tone-dim"),
        span(" "), span(String(n), (active ? "tone-green" : "tone-muted") + " badge"), span("]", active ? "tone-green" : "tone-dim")]);
      if (i) { V.chips.appendChild(span(" ")); used += 1; }
      V.chips.appendChild(b);
      used += G.width(label) + String(n).length + 3;
    });
    HG.text(V.count, countText);
    /* the search prompt takes what the chips leave, up to 40 cells */
    var room = V.C - used - 2 - 2 - G.width(countText);
    var inp = HG.clamp(room, 8, 40);
    if (inp !== V.inputW) {
      V.inputW = inp;
      V.search.style.width = inp * G.cw + "px";
      /* the longest wording that fits whole: a placeholder is never cut mid-word */
      V.search.placeholder = ["search name, command, folder or pid", "search name, folder or pid", "search name or pid", "search"].filter(function (t) { return t.length <= inp; })[0] || "";
    }
    HG.text(V.gap, G.rep(" ", Math.max(2, room - inp)));
  }

  /* where your processes' heat goes, by the guard's verdict: a sentence and a bar */
  function renderHeat(snap) {
    var by = {}, total = 0, held = { paused: 0, slowed: 0 };
    ORDER.forEach(function (s) { by[s] = 0; });
    snap.processes.forEach(function (p) {
      by[p.status] += p.watts; total += p.watts;
      if (held[p.status] !== undefined) held[p.status]++;
    });
    var act = by.watched + by.slowed;
    var pct = total > 0 ? Math.round(act / total * 100) : 0;
    var text;
    if (!snap.guard.running) text = "The guard isn't running, so nothing here will be slowed or paused.";
    else if (total <= 0) text = "Your processes aren't using any measurable power right now.";
    else text = "Of the " + fmt.watts(total) + " your processes make, " + fmt.watts(act) + " (" + pct + "%) is project work the guard can slow or pause.";
    if (snap.guard.running && (held.paused || held.slowed)) {
      text += " It has " + [held.slowed ? held.slowed + " slowed" : "", held.paused ? held.paused + " paused" : ""].filter(Boolean).join(" and ") + " right now.";
    }
    var segs = ["slowed", "watched", "outside", "protected", "idle"].filter(function (s) { return by[s] > 0.0005; });
    var bw = Math.max(16, Math.min(40, Math.floor(V.C * 0.18)));
    var key = text + segs.map(function (s) { return s + Math.round(by[s] / (total || 1) * bw) + fmt.watts(by[s]); }).join() + V.layoutKey;
    if (key === V.heatKey) return;
    V.heatKey = key;
    var b = new G.Buf(V.C, 1), x = b.put(0, 0, G.clip(text, V.C - bw - 4), "tone-text ph-text");
    /* the bar: one run per verdict, sized by its share (at least one cell) */
    var bx = Math.max(x + 3, V.C - bw - 2);
    if (segs.length && total > 0) {
      b.put(bx, 0, "▕", "tone-dim");
      var cells = segs.map(function (s) { return Math.max(1, Math.round(by[s] / total * bw)); });
      var over = cells.reduce(function (a, c) { return a + c; }, 0) - bw;
      while (over > 0) { var mi = cells.indexOf(Math.max.apply(null, cells)); cells[mi]--; over--; }
      while (over < 0) { cells[cells.indexOf(Math.max.apply(null, cells))]++; over++; }
      var cx = bx + 1;
      segs.forEach(function (s, i) {
        var g = G.group("span", "seg " + toneOf(s), { title: cap(HG.STATUS[s].label) + ": " + fmt.watts(by[s]) });
        b.hline(cx, 0, cells[i], s === "idle" ? "░" : s === "protected" || s === "outside" ? "▒" : "▓", toneOf(s), { g: g });
        cx += cells[i];
      });
      b.put(cx, 0, "▏", "tone-dim");
    }
    G.paint(V.heatLine, b, V.lineSt);
  }

  /* ---------- rows ---------- */
  function buildRow(key) {
    var r = { key: key, td: {} };
    r.tr = h("tr", { "class": "prow gl", "data-key": key, tabindex: "0" });
    V.cols.forEach(function (x, i) {
      var td = h("td", { "class": "c-" + x.c.id + (x.c.num ? " num" : "") });
      r.td[x.c.id] = td;
      r.tr.appendChild(span(i ? " │ " : "│ ", "tone-line"));
      r.tr.appendChild(td);
    });
    r.tr.appendChild(span(" │", "tone-line"));
    r.cols = V.layoutKey;
    return r;
  }

  function reconcile(shown, ctx) {
    var want = new Set();
    var tb = V.tbody, at = tb.firstChild;
    shown.forEach(function (p) {
      var key = keyOf(p);
      want.add(key);
      var r = V.rows.get(key);
      if (r && r.cols !== V.layoutKey) { r.tr.remove(); if (r.detail) r.detail.tr.remove(); V.rows.delete(key); r = null; }
      if (!r) { r = buildRow(key); V.rows.set(key, r); }
      r.p = p;
      fillRow(r, p, ctx);
      if (at !== r.tr) tb.insertBefore(r.tr, at);
      at = r.tr.nextSibling;
      /* the detail row lives right under its row */
      var open = state.open === key;
      if (open) {
        if (!r.detail) r.detail = buildDetail();
        fillDetail(r, p, ctx);
        if (at !== r.detail.tr) tb.insertBefore(r.detail.tr, at);
        at = r.detail.tr.nextSibling;
      } else if (r.detail) { r.detail.tr.remove(); r.detail = null; }
      r.tr.classList.toggle("is-open", open);
      r.tr.setAttribute("aria-expanded", open ? "true" : "false");
    });
    V.rows.forEach(function (r, key) {
      if (want.has(key)) return;
      r.tr.remove();
      if (r.detail) r.detail.tr.remove();
      V.rows.delete(key);
    });
    while (at) { var nx = at.nextSibling; at.remove(); at = nx; }
  }

  function actionsFor(p, ctx) {
    var protectedP = p.status === "protected", held = isHeld(p);
    var excluded = !!state.excluded[p.name];
    if (!ctx.guardOn) return { note: "guard is off" };
    if (protectedP) return excluded ? { list: [["include", "touch again", "tone-muted", true, "Let the guard slow or pause " + p.name + " again"]] } : { note: "never touched" };
    if (p.status === "outside") return { note: "reported only" };
    if (!p.project && !held) return { note: "" };
    var en = ctx.running, list = [];
    var drillWhy = ctx.drill ? "Not during the drill" : "";
    if (held) list.push(["resume", "resume", "tone-green", en, drillWhy || (p.manual ? "Resume it now" : "Resume it; the guard then leaves it alone until it exits")]);
    else list.push(["slow", "slow", "tone-amber", en, drillWhy || "Move it to the efficiency cores until you resume it"]);
    if (p.status !== "paused") {
      var confirming = state.confirm === keyOf(p);
      list.push(["pause", confirming ? "yes, pause" : "pause", "tone-red", en && p.canPause !== false,
        drillWhy || (p.canPause === false ? "It was typed into a terminal, so it can only be slowed" : "Freeze it in place until you resume it"), confirming]);
    }
    list.push(["exclude", "never touch", "tone-muted", en, drillWhy || "Tell the guard never to slow or pause " + p.name]);
    return { list: list };
  }

  function wOf(id) { var x = V.cols.filter(function (c) { return c.c.id === id; })[0]; return x ? x.w : 0; }
  function fillRow(r, p, ctx) {
    var info = HG.STATUS[p.status];
    var a = actionsFor(p, ctx);
    var confirming = state.confirm === keyOf(p);
    var aKey = a.note != null ? "n:" + a.note : a.list.map(function (x) { return x.join("~"); }).join("|");
    var sig = [p.status, p.manual, p.exempt, p.watts, p.cpu, p.pcore, p.mem, p.why, p.name, p.cmd, p.project, p.folder, aKey, confirming].join("\u0001");
    if (sig === r.sig) return;
    r.sig = sig;
    var tr = r.tr, td = r.td;
    HG.attr(tr, "data-pid", p.pid);
    HG.attr(tr, "data-status", p.status);
    tr.title = p.cmd;
    var paused = p.status === "paused";
    fill(td.name, fit([[p.name, "tone-bright n-name"], [" " + args(p), "tone-dim n-args"]], wOf("name")));
    fill(td.project, fit([[p.project || "—", p.project ? "tone-text" : "tone-faint"]], wOf("project")));
    td.project.title = p.folder || "";
    var tag = p.manual ? "by you" : p.exempt ? "resumed by you" : "";
    fill(td.status, fit([[info.label, "pill " + toneOf(p.status)], [tag ? " " + tag : "", "tone-orange tag" + (p.manual ? " byyou" : "")]], wOf("status")));
    var bw = 5, k = paused ? 0 : Math.round(wfrac(p.watts) * bw);
    fill(td.watts, fit([[G.rep("▓", k), toneOf(p.status) + " wbar"], [G.rep("░", bw - k), "tone-faint"],
      [" " + G.padL(paused ? "frozen" : fmt.watts(p.watts), wOf("watts") - bw - 1), paused ? "tone-red" : p.watts < 0.05 ? "tone-dim" : "tone-text"]], wOf("watts")));
    if (td.cpu) fill(td.cpu, fit([[paused ? "—" : fmt.pct(p.cpu), p.cpu < 25 ? "tone-dim" : "tone-text"]], wOf("cpu"), true));
    if (td.pcore) fill(td.pcore, fit([[paused || p.cpu < 0.5 ? "—" : fmt.pct(p.pcore), "tone-dim"]], wOf("pcore"), true));
    if (td.mem) fill(td.mem, fit([[fmt.bytes(p.mem), "tone-dim"]], wOf("mem"), true));
    if (td.pid) fill(td.pid, fit([[String(p.pid), "tone-dim"]], wOf("pid"), true));
    if (confirming) fill(td.why, fit([["Click again to pause. It freezes in place and keeps its memory.", "tone-amber"]], wOf("why")));
    else fill(td.why, fit([[cap(p.why || info.say), "tone-muted"]], wOf("why")));
    td.why.className = "c-why" + (confirming ? " is-confirm" : "");
    td.why.title = cap(p.why || info.say);
    if (aKey !== r.aKey) {
      r.aKey = aKey;
      var n = wOf("act"), used = 0;
      td.act.textContent = "";
      if (a.note != null) { fill(td.act, fit([[a.note, "tone-faint act-note"]], n)); }
      else {
        a.list.forEach(function (x, i) {
          if (i) { td.act.appendChild(span(" ")); used++; }
          var b = h("button", { "class": "ract " + (x[3] ? x[2] : "tone-faint") + (x[5] ? " is-confirm" : ""), type: "button", "data-cmd": x[0],
            disabled: !x[3], title: x[4] || null, "aria-label": x[1] }, [span("[", "tone-dim"), span(x[1], "rl"), span("]", "tone-dim")]);
          td.act.appendChild(b);
          used += G.width(x[1]) + 2;
        });
        if (used < n) td.act.appendChild(span(G.rep(" ", n - used)));
      }
      td.act.classList.toggle("is-confirming", confirming);
    }
  }

  function buildDetail() {
    var d = { st: {} };
    d.box = h("div", { "class": "pd" });
    d.tr = h("tr", { "class": "pdetail" }, h("td", { colspan: String(COLS.length) }, d.box));
    return d;
  }
  function fillDetail(r, p, ctx) {
    var d = r.detail, info = HG.STATUS[p.status];
    var now = HG.store.now();
    var means = p.manual ? (p.status === "paused" ? "You paused it. It stays paused until you resume it." : "You slowed it. It stays on the efficiency cores until you resume it.")
      : p.exempt ? "You resumed it, so the guard leaves it alone until it exits."
      : p.status === "watched" ? (p.canPause === false ? "If the battery gets hot, the guard will slow it. It won't pause it: it was typed into a terminal." : "If the battery gets hot, the guard will slow it first, then pause it.")
      : p.status === "slowed" ? "It keeps running on the efficiency cores, slower and cooler, until the battery is back under the calm mark."
      : p.status === "paused" ? "It's frozen in place and keeps its memory. It picks up where it left off when the battery cools."
      : p.status === "protected" ? "The guard never touches it."
      : p.status === "outside" ? "It isn't working in one of your project folders, so the guard only reports it."
      : "It's quiet, so the guard leaves it be.";
    var W = V.C, inner = W - 8, lines = [];
    G.wrap(p.cmd, inner - 9, 3).forEach(function (ln, i) { lines.push([[i ? "" : "command", "tone-dim", 9], [ln, "tone-text pd-cmd"]]); });
    function kv(k, v, cls) { G.wrap(v, inner - 9, 2).forEach(function (ln, i) { lines.push([[i ? "" : k, "tone-dim", 9], [ln, cls || "tone-text"]]); }); }
    kv("folder", p.folder || "—");
    kv("running", num(p.started) !== null ? "for " + fmt.duration(now - p.started) + " (since " + fmt.clock(p.started) + ")" : "—");
    kv("pid", p.pid + (num(p.ppid) !== null ? " · parent pid " + p.ppid : ""));
    kv("using", p.status === "paused" ? "nothing while paused · " + fmt.bytes(p.mem) + " of memory" :
      fmt.watts(p.watts) + " · " + fmt.pct(p.cpu) + " of a core · " + fmt.pct(p.pcore) + " of that on performance cores · " + fmt.bytes(p.mem) + " of memory");
    G.wrap(cap(p.why || info.say), inner - 9 - info.label.length - 2, 2).forEach(function (ln, i) {
      lines.push(i ? [["", "", 9 + info.label.length + 2], [ln, "tone-text pd-why"]] : [["guard", "tone-dim", 9], [info.label, "pill " + toneOf(p.status), info.label.length + 2], [ln, "tone-text pd-why"]]);
    });
    kv("means", means, "tone-muted");
    var b = new G.Buf(W, lines.length + 2);
    b.set(0, 0, "│", "tone-line"); b.set(W - 1, 0, "│", "tone-line");
    b.box(2, 0, W - 4, lines.length + 2, "tone-dim");
    for (var y = 0; y < lines.length + 2; y++) { b.set(0, y, "│", "tone-line"); b.set(W - 1, y, "│", "tone-line"); }
    lines.forEach(function (parts, i) {
      var x = 4;
      parts.forEach(function (pt) { var nx = b.put(x, i + 1, pt[0], pt[1]); x = pt[2] != null ? x + pt[2] : nx; });
    });
    G.paint(d.box, b, d.st);
  }

  function toggleOpen(key) {
    state.open = state.open === key ? null : key;
    render();
  }

  function onRowClick(e) {
    var btn = e.target.closest("button[data-cmd]");
    var tr = e.target.closest("tr.prow");
    if (!btn) {
      if (tr && !e.target.closest(".pdetail")) toggleOpen(tr.getAttribute("data-key"));
      return;
    }
    e.stopPropagation();
    if (!tr || btn.disabled) return;
    var r = V.rows.get(tr.getAttribute("data-key"));
    if (!r) return;
    var p = r.p, cmd = btn.getAttribute("data-cmd"), key = r.key;
    var snap = HG.store.get();
    if (snap && snap.drill) return;                      /* the drill never acts for real */
    if (cmd === "pause" && state.confirm !== key) {
      state.confirm = key;
      state.confirmAt = performance.now();
      clearTimeout(V.confirmTimer);
      V.confirmTimer = setTimeout(function () { if (V && state.confirm === key) { state.confirm = null; render(); } }, CONFIRM_MS + 50);
      render();
      return;
    }
    state.confirm = null;
    if (cmd === "exclude") { HG.send({ cmd: "exclude", name: p.name }); state.excluded[p.name] = 1; }
    else if (cmd === "include") { HG.send({ cmd: "include", name: p.name }); delete state.excluded[p.name]; }
    else HG.send({ cmd: cmd, pid: p.pid, started: p.started });   /* the app checks it is still this process */
    render();
  }

  HG.processes = { state: state, MAX_ROWS: MAX_ROWS };
  HG.tabs.register("processes", {
    label: "Processes", order: 10,
    count: function (s) { return s.processes.length; },
    mount: mount, unmount: unmount
  });
})();
