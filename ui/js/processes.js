/* PROCESSES: every one of your processes, what the guard thinks of it, and
   why, in plain words. Searchable, filterable by verdict, sortable. The DOM is
   capped at 120 rows (search or filter narrows the rest), rows are reused
   between readings, and the order holds still while the pointer is on the
   list so nothing jumps out from under a click. */
(function () {
  "use strict";
  var HG = window.HG, fmt = HG.fmt, h = HG.h, num = HG.num;
  var MAX_ROWS = 120, CONFIRM_MS = 4000, RESORT_MS = 5000;
  var ORDER = ["paused", "slowed", "watched", "protected", "outside", "idle"];
  var COLS = [
    { id: "name", label: "Name", sort: "name" },
    { id: "project", label: "Project", sort: "project" },
    { id: "status", label: "Guard", sort: "status" },
    { id: "watts", label: "Watts", sort: "watts", num: true },
    { id: "cpu", label: "CPU", sort: "cpu", num: true, title: "Percent of one core" },
    { id: "pcore", label: "P-core", sort: "pcore", num: true, title: "Share of its CPU time on the performance cores" },
    { id: "mem", label: "Memory", sort: "mem", num: true },
    { id: "pid", label: "PID", sort: "pid", num: true },
    { id: "why", label: "Why" },
    { id: "act", label: "" }
  ];
  var GLYPH = { resume: "▶", slow: "◐", pause: "‖", exclude: "⊘", include: "↺" };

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

  var V = null;

  function mount(el) {
    V = { el: el, rows: new Map(), order: null, hold: false, sigHead: null };
    V.chips = h("span", { "class": "sec-chips" });
    V.search = h("input", {
      "class": "proc-search", type: "search", spellcheck: "false", autocomplete: "off",
      placeholder: "Search name, command, folder or pid", "aria-label": "Search processes"
    });
    V.search.value = state.query;
    var sIco = HG.s("svg", { viewBox: "0 0 14 14", width: 12, height: 12, "aria-hidden": "true" });
    HG.s("circle", { cx: 6, cy: 6, r: 4.2 }, sIco);
    HG.s("path", { d: "M9.2 9.2 12.5 12.5" }, sIco);
    V.count = h("span", { "class": "micro proc-count" });
    var head = h("div", { "class": "sec-head" }, [
      h("span", { "class": "sec-title", text: "Processes" }),
      V.chips,
      h("span", { "class": "sec-fill" }),
      V.count,
      h("label", { "class": "proc-searchwrap" }, [sIco, V.search])
    ]);

    V.heatText = h("div", { "class": "ph-text" });
    V.heatBar = h("div", { "class": "ph-bar", role: "img" });
    V.heatKey = h("div", { "class": "ph-key" });
    var heat = h("div", { "class": "proc-heat" }, [V.heatText, h("div", { "class": "ph-right" }, [V.heatBar, V.heatKey])]);

    var colgroup = h("colgroup", null, COLS.map(function (c) { return h("col", { "class": "col-" + c.id }); }));
    V.ths = {};
    var tr = h("tr", null, COLS.map(function (c) {
      var th = h("th", { "class": "h-" + c.id + (c.num ? " num" : ""), scope: "col", title: c.title || null }, [
        h("span", { text: c.label }), c.sort ? h("i", { "class": "sort-ind", "aria-hidden": "true" }) : null
      ]);
      if (c.sort) {
        th.setAttribute("data-sort", c.sort);
        th.setAttribute("tabindex", "0");
        V.ths[c.sort] = th;
      }
      return th;
    }));
    V.tbody = h("tbody", { "class": "prows" });
    V.table = h("table", { "class": "ptable" }, [colgroup, h("thead", null, tr), V.tbody]);
    V.wrap = h("div", { "class": "proc-table-wrap" }, V.table);
    V.empty = h("div", { "class": "proc-empty", hidden: true });
    V.foot = h("div", { "class": "proc-foot" }, [
      V.footText = h("span"),
      V.holdNote = h("span", { "class": "hold-note", hidden: true, text: "order held while you point at the list" })
    ]);
    V.root = h("section", { "class": "proc-view" }, [head, heat, h("div", { "class": "proc-body" }, [V.wrap, V.empty]), V.foot]);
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
    tr.addEventListener("click", function (e) {
      var th = e.target.closest("[data-sort]");
      if (th) sortBy(th.getAttribute("data-sort"));
    });
    tr.addEventListener("keydown", function (e) {
      var th = e.target.closest("[data-sort]");
      if (th && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); sortBy(th.getAttribute("data-sort")); }
    });
    V.tbody.addEventListener("click", onRowClick);
    V.tbody.addEventListener("keydown", function (e) {
      var r = e.target.closest("tr.prow");
      if (r && e.target === r && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); toggleOpen(r.getAttribute("data-key")); }
    });
    V.wrap.addEventListener("mouseenter", function () { V.hold = true; HG.attr(V.holdNote, "data-on", "1"); V.holdNote.hidden = false; });
    V.wrap.addEventListener("mouseleave", function () { V.hold = false; V.holdNote.hidden = true; V.order = null; render(); });
    V.onKey = function (e) {
      if (e.key === "/" && document.activeElement !== V.search && !/input|textarea/i.test(e.target.tagName)) {
        e.preventDefault(); V.search.focus(); return;
      }
      if (e.key === "Escape" && (state.open || state.confirm)) { state.open = null; state.confirm = null; render(); }
    };
    document.addEventListener("keydown", V.onKey);
    V.off = HG.on("snapshot", function () { render(); });
    render();
  }

  function unmount() {
    if (!V) return;
    V.off();
    document.removeEventListener("keydown", V.onKey);
    clearTimeout(V.confirmTimer);
    V.root.remove();
    V = null;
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
    if (!V) return;
    var snap = HG.store.get();
    if (!snap) return;
    if (state.confirm && performance.now() - state.confirmAt > CONFIRM_MS) state.confirm = null;
    var procs = snap.processes;
    var counts = { all: procs.length };
    ORDER.forEach(function (s) { counts[s] = 0; });
    procs.forEach(function (p) { counts[p.status]++; });
    renderChips(counts);
    renderHeat(snap);

    var q = state.query.toLowerCase();
    var list = procs.filter(function (p) { return matches(p, q); });
    var total = list.length;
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

    var ctx = {
      drill: !!snap.drill,
      running: !!snap.guard.running && !snap.drill,
      guardOn: !!snap.guard.running,
      maxW: 0
    };
    reconcile(shown, ctx);

    /* header sort marks */
    for (var k in V.ths) {
      var on = k === state.sort;
      V.ths[k].classList.toggle("is-sorted", on);
      V.ths[k].setAttribute("aria-sort", on ? (state.dir > 0 ? "ascending" : "descending") : "none");
      HG.text(V.ths[k].lastChild, on ? (state.dir > 0 ? "▴" : "▾") : "");
    }

    V.empty.hidden = total > 0;
    if (!total) {
      HG.text(V.empty, state.query ? "Nothing matches “" + state.query + "”." :
        state.filter === "all" ? "No processes in this reading." :
        "Nothing is " + HG.STATUS[state.filter].label + " right now.");
    }
    var sortName = { name: "by name", project: "by project", status: "by guard verdict", watts: "by watts", cpu: "by CPU", pcore: "by P-core share", mem: "by memory", pid: "by pid" }[state.sort];
    var what = state.filter === "all" ? "" : " " + HG.STATUS[state.filter].label;
    HG.text(V.count, (q || state.filter !== "all" ? total + " of " + procs.length : procs.length) + " processes");
    HG.text(V.footText, total > shown.length
      ? "Showing " + shown.length + " of " + total + what + " processes, " + sortName + ". Search or filter to see the rest."
      : total ? "All " + total + what + " processes, " + sortName + "." : "");
  }

  function renderChips(counts) {
    var key = JSON.stringify(counts) + state.filter;
    if (key === V.sigHead) return;
    V.sigHead = key;
    V.chips.textContent = "";
    ["all"].concat(ORDER).forEach(function (st) {
      var n = counts[st] || 0, info = HG.STATUS[st];
      V.chips.appendChild(h("button", {
        "class": "fchip tone-" + (info ? info.tone : "muted") + (n || st === "all" ? "" : " is-zero") + (state.filter === st ? " is-active" : ""),
        type: "button", "data-status": st, "aria-pressed": state.filter === st ? "true" : "false",
        title: info ? cap(info.say) : "Every process of yours"
      }, [st === "all" ? null : h("i", { "class": "dot" }), info ? info.label : "all", h("span", { "class": "badge", text: String(n) })]));
    });
  }

  /* where your processes' heat goes, by the guard's verdict */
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
    HG.text(V.heatText, text);
    var segs = ["slowed", "watched", "outside", "protected", "idle"].filter(function (s) { return by[s] > 0.0005; });
    var key = segs.map(function (s) { return s + (total ? Math.round(by[s] / total * 400) : 0) + fmt.watts(by[s]); }).join();
    if (key === V.heatKey.__k) return;
    V.heatKey.__k = key;
    V.heatBar.textContent = "";
    V.heatKey.textContent = "";
    V.heatBar.setAttribute("aria-label", segs.map(function (s) { return s + " " + fmt.watts(by[s]); }).join(", "));
    segs.forEach(function (s) {
      var tone = HG.STATUS[s].tone;
      V.heatBar.appendChild(h("i", { "class": "seg tone-" + tone, style: "flex-grow:" + (by[s] / total).toFixed(4), title: cap(HG.STATUS[s].label) + ": " + fmt.watts(by[s]) }));
      V.heatKey.appendChild(h("span", { "class": "k" }, [h("i", { "class": "sw tone-" + tone }), HG.STATUS[s].label + " ", h("b", { text: fmt.watts(by[s]) })]));
    });
  }

  /* ---------- rows ---------- */
  function buildRow(key) {
    var r = { key: key };
    r.tr = h("tr", { "class": "prow", "data-key": key, tabindex: "0" }, [
      h("td", { "class": "c-name" }, [h("div", { "class": "nm" }, [r.name = h("span", { "class": "n-name" }), r.args = h("span", { "class": "n-args" })])]),
      r.proj = h("td", { "class": "c-proj" }),
      h("td", { "class": "c-status" }, [r.pill = h("span", { "class": "pill" }), r.tag = h("span", { "class": "tag", hidden: true })]),
      h("td", { "class": "c-w num" }, [h("i", { "class": "wbar" }, r.wb = h("b")), r.w = h("span")]),
      r.cpu = h("td", { "class": "c-cpu num" }),
      r.pcore = h("td", { "class": "c-pcore num" }),
      r.mem = h("td", { "class": "c-mem num" }),
      r.pid = h("td", { "class": "c-pid num" }),
      r.why = h("td", { "class": "c-why" }),
      r.act = h("td", { "class": "c-act" })
    ]);
    return r;
  }

  function reconcile(shown, ctx) {
    var want = new Set();
    var tb = V.tbody, at = tb.firstChild;
    shown.forEach(function (p) {
      var key = keyOf(p);
      want.add(key);
      var r = V.rows.get(key);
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
    if (protectedP) return excluded ? { list: [["include", "touch again", "dim", true, "Let the guard slow or pause " + p.name + " again"]] } : { note: "never touched" };
    if (p.status === "outside") return { note: "reported only" };
    if (!p.project && !held) return { note: "" };
    var en = ctx.running, list = [];
    var drillWhy = ctx.drill ? "Not during the drill" : "";
    if (held) list.push(["resume", "resume", "green", en, drillWhy || (p.manual ? "Resume it now" : "Resume it; the guard then leaves it alone until it exits")]);
    else list.push(["slow", "slow", "amber", en, drillWhy || "Move it to the efficiency cores until you resume it"]);
    if (p.status !== "paused") {
      var confirming = state.confirm === keyOf(p);
      list.push(["pause", confirming ? "yes, pause" : "pause", "red", en && p.canPause !== false,
        drillWhy || (p.canPause === false ? "It was typed into a terminal, so it can only be slowed" : "Freeze it in place until you resume it"), confirming]);
    }
    list.push(["exclude", "never touch", "dim", en, drillWhy || "Tell the guard never to slow or pause " + p.name]);
    return { list: list };
  }

  function fillRow(r, p, ctx) {
    var info = HG.STATUS[p.status];
    var a = actionsFor(p, ctx);
    var confirming = state.confirm === keyOf(p);
    var aKey = a.note != null ? "n:" + a.note : a.list.map(function (x) { return x.join("~"); }).join("|");
    var sig = [p.status, p.manual, p.exempt, p.watts, p.cpu, p.pcore, p.mem, p.why, p.name, p.cmd, p.project, p.folder, aKey, confirming].join("\u0001");
    if (sig === r.sig) return;
    r.sig = sig;
    var tr = r.tr;
    HG.attr(tr, "data-pid", p.pid);
    HG.attr(tr, "data-status", p.status);
    HG.text(r.name, p.name);
    HG.text(r.args, args(p));
    tr.title = p.cmd;
    HG.text(r.proj, p.project || "—");
    r.proj.classList.toggle("is-none", !p.project);
    r.proj.title = p.folder || "";
    HG.text(r.pill, info.label);
    r.pill.className = "pill tone-" + info.tone;
    var tag = p.manual ? "by you" : p.exempt ? "resumed by you" : "";
    r.tag.hidden = !tag;
    HG.text(r.tag, tag);
    r.tag.className = "tag" + (p.manual ? " byyou" : "");
    var paused = p.status === "paused";
    HG.text(r.w, paused ? "frozen" : fmt.watts(p.watts));
    r.w.className = paused ? "is-frozen" : p.watts < 0.05 ? "is-low" : "";
    r.wb.style.width = (paused ? 0 : wfrac(p.watts) * 100).toFixed(1) + "%";
    HG.text(r.cpu, paused ? "—" : fmt.pct(p.cpu));
    r.cpu.classList.toggle("is-low", p.cpu < 25);
    HG.text(r.pcore, paused || p.cpu < 0.5 ? "—" : fmt.pct(p.pcore));
    HG.text(r.mem, fmt.bytes(p.mem));
    HG.text(r.pid, p.pid);
    if (confirming) {
      HG.text(r.why, "Click again to pause. It freezes in place and keeps its memory.");
      r.why.className = "c-why is-confirm";
    } else {
      HG.text(r.why, cap(p.why || info.say));
      r.why.className = "c-why";
    }
    r.why.title = cap(p.why || info.say);
    if (aKey !== r.aKey) {
      r.aKey = aKey;
      r.act.textContent = "";
      if (a.note != null) r.act.appendChild(h("span", { "class": "act-note", text: a.note }));
      else a.list.forEach(function (x) {
        r.act.appendChild(h("button", {
          "class": "ract tone-" + x[2] + (x[5] ? " is-confirm" : ""), type: "button", "data-cmd": x[0],
          disabled: !x[3], title: x[4] || null, "aria-label": x[1]
        }, [h("span", { "class": "ri", "aria-hidden": "true", text: GLYPH[x[0]] || "" }), h("span", { "class": "rl", text: x[1] })]));
      });
      r.act.classList.toggle("is-confirming", confirming);
    }
  }

  function buildDetail() {
    var d = {};
    d.box = h("div", { "class": "pd" });
    d.tr = h("tr", { "class": "pdetail" }, h("td", { colspan: String(COLS.length) }, d.box));
    return d;
  }
  function fillDetail(r, p, ctx) {
    var d = r.detail, info = HG.STATUS[p.status];
    var key = [p.status, p.manual, p.exempt, p.why, p.cmd, p.folder, p.canPause, ctx.running].join("|");
    var now = HG.store.now();
    if (key !== d.key) {
      d.key = key;
      d.box.textContent = "";
      d.box.appendChild(h("div", { "class": "pd-cmd" }, [h("span", { "class": "lbl", text: "Command" }), h("code", { text: p.cmd })]));
      var dl = h("dl", { "class": "pd-dl" });
      function row(k, v) { dl.appendChild(h("dt", { text: k })); var dd = h("dd", { text: v }); dl.appendChild(dd); return dd; }
      row("Folder", p.folder || "—");
      d.running = row("Running", "");
      row("Parent", num(p.ppid) !== null ? "pid " + p.ppid : "—");
      d.using = row("Using", "");
      dl.appendChild(h("dt", { text: "Guard" }));
      dl.appendChild(h("dd", { "class": "pd-why" }, [
        h("span", { "class": "pill tone-" + info.tone, text: info.label }),
        " " + cap(p.why || info.say)
      ]));
      var means = p.manual ? (p.status === "paused" ? "You paused it. It stays paused until you resume it." : "You slowed it. It stays on the efficiency cores until you resume it.")
        : p.exempt ? "You resumed it, so the guard leaves it alone until it exits."
        : p.status === "watched" ? (p.canPause === false ? "If the battery gets hot, the guard will slow it. It won't pause it: it was typed into a terminal." : "If the battery gets hot, the guard will slow it first, then pause it.")
        : p.status === "slowed" ? "It keeps running on the efficiency cores, slower and cooler, until the battery is back under the calm mark."
        : p.status === "paused" ? "It's frozen in place and keeps its memory. It picks up where it left off when the battery cools."
        : p.status === "protected" ? "The guard never touches it."
        : p.status === "outside" ? "It isn't working in one of your project folders, so the guard only reports it."
        : "It's quiet, so the guard leaves it be.";
      row("Means", means);
      d.box.appendChild(dl);
    }
    HG.text(d.running, num(p.started) !== null ? "for " + fmt.duration(now - p.started) + " (since " + fmt.clock(p.started) + ")" : "—");
    HG.text(d.using, p.status === "paused" ? "nothing while paused · " + fmt.bytes(p.mem) + " of memory" :
      fmt.watts(p.watts) + " · " + fmt.pct(p.cpu) + " of a core · " + fmt.pct(p.pcore) + " of that on performance cores · " + fmt.bytes(p.mem) + " of memory");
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
