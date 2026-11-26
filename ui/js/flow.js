/* FLOW: the heat flow, drawn in characters.
   Heat sources (busy processes) run as pipes through their valves into two
   manifolds, efficiency (E) and performance (P), which drain into the CHIP;
   a ═ trunk carries the whole Mac's heat into the BATTERY tank. The GUARD box
   sits above the chip, and its control line (┊) runs down through the valves
   it can drive. Colour says what the guard thinks of each line: watched
   green, slowed cyan, paused red and still, everything it leaves alone a
   quiet olive; heat colour (green → amber → red) lives on the trunk, the tank
   and the readouts. The » and › glyphs march along the pipes (one loop,
   HG.anim, ≤ 10 fps, only while focused), a step at a time. */
(function () {
  "use strict";
  var HG = window.HG, fmt = HG.fmt, h = HG.h, num = HG.num, G = HG.grid;

  /* at most 8 sources; at least 6 when there are that many processes, so a
     quiet Mac still reads as a working system (idle ones in the quiet colour) */
  var MAX_SRC = 8, MIN_SRC = 6;
  var ENTER_W = 0.05, LEAVE_W = 0.03, HOLD_S = 3;

  function lim(snap, k, d) { var v = num(snap.limits[k]); return v === null ? d : v; }

  /* heat colour: green → amber → red as the battery climbs from calm through
     slow to pause (chip if there's no battery) */
  function heatScale(snap) {
    var b = num(snap.sensors.battery);
    if (b !== null) return { t: b, calm: lim(snap, "batteryCalm", 35), ease: lim(snap, "batteryEase", 37), pause: lim(snap, "batteryPause", 40) };
    var c = num(snap.sensors.chip);
    if (c === null) return null;
    var ease = lim(snap, "chipEase", 105);
    return { t: c, calm: lim(snap, "chipCalm", 95), ease: ease, pause: ease + 6 };
  }
  /* the band the heat colour is in: calm, warming toward slow, toward pause,
     past pause. The tank and trunk fade their colour only when this changes. */
  function heatTone(snap) {
    var k = heatScale(snap);
    if (!k) return "none";
    return k.t <= k.calm ? "calm" : k.t <= k.ease ? "warm" : k.t <= k.pause ? "hot" : "over";
  }
  var LIQ = { calm: "#5cf08c", warm: "#c6dc6c", hot: "#ffb547", over: "#ff4a68", none: "#6a7862" };

  function isHeld(p) { return p.status === "paused" || p.status === "slowed"; }
  function isActuated(p) { return p.status === "watched" || isHeld(p); }
  function keyOf(p) { return p.pid + ":" + Math.round(p.started || 0); }
  function title(str) { str = String(str || ""); return str.charAt(0).toUpperCase() + str.slice(1); }
  function toneFor(v, warm, hot) {
    if (v === null) return "tone-dim";
    return v >= hot ? "tone-red" : v >= warm ? "tone-amber" : "tone-green";
  }

  /* "this window": Heat and the WebKit helpers that draw this page (the app
     lists their pids in self.pids, its own first) shown as one source with
     their summed watts, instead of three or four rows of helpers. FLOW only;
     PROCESSES keeps every process. */
  function groupSelf(snap) {
    var list = snap.processes, pids = snap.self.pids;
    if (!Array.isArray(pids)) return list;
    var want = new Set();
    pids.forEach(function (x) { if (typeof x === "number" && x > 1 && x === Math.floor(x)) want.add(x); });
    if (!want.size) return list;
    var members = [], rest = [];
    list.forEach(function (p) { (want.has(p.pid) ? members : rest).push(p); });
    if (!members.length) return list;
    var lead = null;
    members.forEach(function (p) { if (p.pid === pids[0]) lead = p; });
    var first = lead || members[0];
    var g = {
      pid: first.pid, ppid: first.ppid, name: "this window", folder: first.folder, project: null,
      started: first.started, cpu: 0, pcore: 0, watts: 0, mem: null,
      status: "protected", manual: false, exempt: false, canPause: false, members: members
    };
    var pc = 0, mem = 0;
    members.forEach(function (p) { g.watts += p.watts; g.cpu += p.cpu; pc += p.cpu * p.pcore; mem += p.mem || 0; });
    g.pcore = g.cpu > 0 ? pc / g.cpu : 0;
    g.mem = mem || null;
    var helpers = members.length - (lead ? 1 : 0);
    /* short enough for the project column even in a narrow window ("Heat + 3");
       the tooltip and the inspector name every process */
    g.groupLabel = !lead ? members.length + (members.length === 1 ? " process" : " processes") :
      !helpers ? lead.name : lead.name + " + " + helpers;
    g.cmd = members.map(function (p) { return p.name + " (pid " + p.pid + ")"; }).join(", ");
    g.why = "this window itself: " + (lead ? lead.name + " and " + helpers + (helpers === 1 ? " helper" : " helpers") :
      members.length + " processes") + " that run and draw this page. The guard never touches them";
    rest.push(g);
    return rest;
  }

  /* ---------- moving glyphs ---------- */
  /* pipe patterns: a mark every `p` cells, stepping one cell at a time toward
     the end of the pipe. The pattern is laid on absolute columns, so a pipe
     broken by a valve keeps one rhythm. */
  var PAT = {
    flow: { base: "─", mark: "»", p: 3 },
    quiet: { base: "·", mark: "›", p: 4 },
    rest: { base: "·", mark: "›", p: 6 },
    trunk: { base: "═", mark: "»", p: 3 }
  };
  function pipeText(kind, x0, len, step) {
    var out = "";
    if (kind === "surf") {
      for (var i = 0; i < len; i++) out += ((x0 + i + step) % 5 + 5) % 5 === 0 ? "~" : "≈";
      return out;
    }
    var P = PAT[kind] || PAT.flow;
    for (var j = 0; j < len; j++) out += (((x0 + j - step) % P.p) + P.p) % P.p === 0 ? P.mark : P.base;
    return out;
  }
  /* glyph steps per second for a flow of `w` watts: 0.6 to 3 (never faster,
     so no cell changes more than three times a second) */
  function speedFor(w) { return HG.clamp(0.8 + 1.0 * Math.log10(1 + Math.max(0, w || 0) / 0.05), 0.6, 3); }
  function clock(name, v) {
    var c = V.clocks[name] || (V.clocks[name] = { s: Math.floor(Math.random() * 12), v: 0 });
    c.v = v;
    c.live = true;
    return c;
  }
  /* a pipe run in the buffer: drawn now at its clock's step, then moved by the loop */
  function pipe(b, x, y, len, kind, cls, ck, o) {
    if (len <= 0) return;
    var id = "a" + (V.aseq++);
    var step = ck ? Math.floor(ck.s) : 0;
    b.put(x, y, pipeText(kind, x, len, step), cls, { g: o && o.g || null, a: id });
    V.adefs[id] = { kind: kind, x: x, len: len, ck: ck, last: step };
  }

  /* ---------- the view ---------- */
  var V = null;

  function mount(el) {
    G.ready();
    V = {
      el: el, srcs: new Map(), challengers: {}, rankBad: 0, first: true, sel: null, snap: null,
      st: {}, inspSt: {}, clocks: {}, adefs: {}, aseq: 0, C: 0, R: 0
    };
    V.root = h("section", { "class": "flow-view gview" });
    V.host = h("div", { "class": "ghost" });
    V.insp = h("div", { "class": "insp", hidden: true });
    V.root.appendChild(V.host);
    V.root.appendChild(V.insp);
    el.appendChild(V.root);

    V.offSnap = HG.on("snapshot", function (s) { render(s); });
    V.offSeries = HG.on("series", function () { if (V.snap) render(V.snap); });
    V.offAnim = HG.anim.add(tick);
    V.offStale = HG.on("stale", function () { if (V && V.snap) render(V.snap); });
    V.onKey = function (e) {
      if (e.key === "Escape") { select(null); return; }
      var n = e.target && e.target.closest && e.target.closest("[data-node='proc']");
      if (n && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); select(n.getAttribute("data-key")); }
    };
    document.addEventListener("keydown", V.onKey);
    V.host.addEventListener("click", function (e) {
      var chip = e.target.closest("[data-status].fchip");
      if (chip) {
        HG.emit("filter", chip.getAttribute("data-status"));
        if (HG.tabs.get("processes")) HG.tabs.show("processes");
        return;
      }
      var n = e.target.closest("[data-node='proc']");
      if (n) { select(n.getAttribute("data-key")); return; }
      select(null);
    });
    V.insp.addEventListener("click", onInspClick);

    if (window.ResizeObserver) {
      V.ro = new ResizeObserver(function () { size(); });
      V.ro.observe(V.root);
    } else {
      V.onResize = function () { size(); };
      window.addEventListener("resize", V.onResize);
    }
    size();
    var s = HG.store.get();
    if (s) render(s);
  }

  function unmount() {
    if (!V) return;
    V.offSnap(); V.offSeries(); V.offAnim(); V.offStale();
    document.removeEventListener("keydown", V.onKey);
    if (V.ro) V.ro.disconnect();
    if (V.onResize) window.removeEventListener("resize", V.onResize);
    V.root.remove();
    V = null;
  }

  /* the grid fills the view; the spare fraction of a cell is split between the margins */
  function size() {
    if (!V) return;
    var fit = G.place(V.root, V.host), C = fit.C, R = fit.R;
    if (C < 60 || R < 20) return;
    if (C === V.C && R === V.R) return;
    V.C = C; V.R = R;
    if (V.snap) render(V.snap);
  }

  /* ---------- sources: who gets a slot ---------- */
  function makeSrc(p, slot) {
    var src = { key: keyOf(p), proc: p, slot: slot };
    V.srcs.set(src.key, src);
    return src;
  }
  function leaveSrc(src) { V.srcs.delete(src.key); }

  /* membership + slot assignment with hysteresis: stable slots, re-rank only
     when the order is off by > 15% for 3 s; held sources keep their slots.
     A source counts on its own at ≥ 0.05 W (kept down to 0.03 W) or when held;
     below six of those, the biggest of the rest fill in ("fillers"). A filler
     keeps its slot while it's needed, and gives it up to a bigger process only
     after being beaten by 15% for 3 s, so tiny idle numbers don't reshuffle. */
  function reconcile(snap) {
    var now = num(snap.t) || Date.now() / 1000, procs = V.procs || snap.processes;
    var byKey = new Map();
    procs.forEach(function (p) { byKey.set(keyOf(p), p); });
    var reset = V.lastT != null && (now < V.lastT - 5 || now > V.lastT + 120);
    V.lastT = now;
    if (reset) { V.srcs.forEach(leaveSrc); V.first = true; }

    V.srcs.forEach(function (src) {
      var p = byKey.get(src.key);
      if (!p) { leaveSrc(src); return; }
      src.proc = p;
      src.filler = !(p.watts >= LEAVE_W || isHeld(p));
    });
    /* fillers beyond what it takes to make six leave, the smallest first */
    function trimFillers() {
      var fillers = [];
      V.srcs.forEach(function (s) { if (s.filler) fillers.push(s); });
      var extra = V.srcs.size - Math.max(MIN_SRC, V.srcs.size - fillers.length);
      fillers.sort(function (a, b) { return a.proc.watts - b.proc.watts; });
      for (var f = 0; f < extra && f < fillers.length; f++) leaveSrc(fillers[f]);
    }
    trimFillers();

    function freeSlot() {
      var used = {};
      V.srcs.forEach(function (s) { used[s.slot] = 1; });
      for (var i = 0; i < MAX_SRC; i++) if (!used[i]) return i;
      return -1;
    }
    var cands = procs.filter(function (p) {
      return !V.srcs.has(keyOf(p)) && (p.watts >= ENTER_W || isHeld(p));
    });
    cands.sort(function (a, b) { return (isHeld(b) - isHeld(a)) || (b.watts - a.watts); });
    var seen = {};
    for (var i = 0; i < cands.length; i++) {
      var p = cands[i], k = keyOf(p), slot = freeSlot();
      seen[k] = 1;
      if (slot < 0) {
        var weakest = null;
        V.srcs.forEach(function (s) {
          if (isHeld(s.proc)) return;
          if (!weakest || s.proc.watts < weakest.proc.watts) weakest = s;
        });
        if (!weakest) break;
        if (isHeld(p)) { slot = weakest.slot; leaveSrc(weakest); }
        else if (V.first) break;
        else if (p.watts > weakest.proc.watts * 1.15 + 0.01) {
          V.challengers[k] = V.challengers[k] || now;
          if (now - V.challengers[k] < HOLD_S) continue;
          slot = weakest.slot; leaveSrc(weakest);
          delete V.challengers[k];
        } else { delete V.challengers[k]; break; }
      }
      makeSrc(p, slot);
    }
    trimFillers();

    /* below six: the biggest of the rest fill in; a bigger one takes the
       smallest filler's slot after beating it for 3 s */
    var anyFiller = false;
    V.srcs.forEach(function (s) { if (s.filler) anyFiller = true; });
    if (V.srcs.size < MIN_SRC || anyFiller) {
      var rest = procs.filter(function (q) { return !V.srcs.has(keyOf(q)); });
      rest.sort(function (a, b) { return (b.watts - a.watts) || (a.pid - b.pid); });
      for (var r = 0; r < rest.length; r++) {
        var q = rest[r], qk = keyOf(q);
        if (V.srcs.size < MIN_SRC) {
          var fs = freeSlot();
          if (fs < 0) break;
          makeSrc(q, fs).filler = true;
          continue;
        }
        var smallest = null;
        V.srcs.forEach(function (s) { if (s.filler && (!smallest || s.proc.watts < smallest.proc.watts)) smallest = s; });
        if (!smallest || !(q.watts > smallest.proc.watts * 1.15 + 0.01)) { delete V.challengers[qk]; break; }
        seen[qk] = 1;
        V.challengers[qk] = V.challengers[qk] || now;
        if (now - V.challengers[qk] < HOLD_S) continue;
        var at = smallest.slot;
        leaveSrc(smallest);
        delete V.challengers[qk];
        makeSrc(q, at).filler = true;
      }
    }
    for (var ck in V.challengers) if (!seen[ck]) delete V.challengers[ck];

    var free = [], movable = [], heldSlots = {};
    V.srcs.forEach(function (s) { if (isHeld(s.proc)) heldSlots[s.slot] = 1; else movable.push(s); });
    var bySlot = movable.slice().sort(function (a, b) { return a.slot - b.slot; });
    var bad = false;
    for (var a = 0; a < bySlot.length && !bad; a++)
      for (var b = a + 1; b < bySlot.length; b++)
        if (bySlot[b].proc.watts > bySlot[a].proc.watts * 1.15 + 0.01) { bad = true; break; }
    var count = V.srcs.size;
    if (!bad) V.srcs.forEach(function (s) { if (s.slot >= count && !isHeld(s.proc)) bad = true; });
    if (bad) {
      if (!V.rankBad) V.rankBad = now;
      if (V.first || now - V.rankBad >= HOLD_S) {
        for (var sl = 0; sl < MAX_SRC; sl++) if (!heldSlots[sl]) free.push(sl);
        movable.sort(function (x, y) { return y.proc.watts - x.proc.watts; });
        movable.forEach(function (s, idx) { s.slot = free[idx]; });
        V.rankBad = 0;
      }
    } else V.rankBad = 0;
    V.first = false;
  }

  /* one failing part must not freeze the rest of the view */
  function safe(fn) {
    try { return fn.apply(null, Array.prototype.slice.call(arguments, 1)); }
    catch (e) { if (window.console) console.error(e); }
  }

  /* ---------- layout ---------- */
  function layout(C, R) {
    var L = { C: C, R: R };
    /* rows: the FLOW box, then sensors and the guard log */
    L.s = R >= 46 ? 3 : 2;                          /* rows from one source to the next */
    var need = 7 * L.s + 9;
    L.B = HG.clamp(R - (L.s === 3 ? 16 : 14), need, need + 8);
    L.y0 = 2 + Math.floor((L.B - need) / 2);
    L.slotY = function (k) { return L.y0 + L.s * k; };
    L.last = L.slotY(MAX_SRC - 1);
    L.pY = L.last - 1; L.eY = L.last + 1; L.tY = L.last;
    L.restY = L.eY + 4;
    L.chipTop = L.pY - 3; L.chipBot = L.eY + 3;
    /* columns */
    var wide = C >= 160;
    L.nameW = wide ? 16 : C >= 145 ? 14 : 12;
    L.projW = wide ? 13 : C >= 145 ? 11 : 10;
    L.xName = 2;
    L.xProj = L.xName + L.nameW + 1;
    L.xW = L.xProj + L.projW + 1;
    L.xSt = L.xW + 7 + 2;
    L.xPipe = L.xSt + 10 + 1;
    L.labW = wide ? 10 : 9;
    L.tankW = wide ? 16 : 13;
    L.xTr = C - 2 - L.labW - 1;
    L.xT = L.xTr - L.tankW + 1;
    L.gapJ = wide ? 11 : 9;
    L.xCr = L.xT - L.gapJ - 1;
    L.chipW = wide ? 30 : 26;
    L.xC = L.xCr - L.chipW + 1;
    L.xJ = L.xCr + Math.floor(L.gapJ / 2) + 1;
    L.xP = L.xC - 5;
    L.xE = L.xP - 3;
    L.xV = L.xPipe + Math.max(3, Math.floor((L.xE - L.xPipe - 3) * 0.38));
    L.guardTop = 1; L.guardBot = Math.min(L.chipTop - 2, 17);
    return L;
  }

  /* ---------- per-snapshot rendering ---------- */
  function render(snap) {
    if (!V) return;
    V.snap = snap;
    if (!V.C) size();
    if (!V.C) return;
    V.procs = safe(groupSelf, snap) || snap.processes;
    safe(reconcile, snap);
    var L = layout(V.C, V.R), b = new G.Buf(V.C, V.R);
    V.L = L;
    V.adefs = {}; V.aseq = 0;
    for (var ck in V.clocks) V.clocks[ck].live = false;
    var ctx = { snap: snap, running: !!snap.guard.running, still: !!(HG.anim.reducedMotion || HG.feed.stale) };
    safe(sumUp, ctx);
    safe(drawFrame, b, L, ctx);
    safe(drawSources, b, L, ctx);
    safe(drawManifolds, b, L, ctx);
    safe(drawRest, b, L, ctx);
    safe(drawTrunk, b, L, ctx);
    safe(drawChip, b, L, ctx);
    safe(drawTank, b, L, ctx);
    safe(drawGuard, b, L, ctx);
    safe(drawBus, b, L, ctx);
    /* each source is one element, from its name to the P manifold */
    V.srcs.forEach(function (src) { if (src.g) b.group(L.xName - 1, src.y, L.xP - L.xName + 1, src.g); });
    if (V.restG) b.group(L.xName - 1, L.restY, L.xJ - L.xName + 1, V.restG);
    safe(drawSensors, b, L, ctx);
    safe(drawLog, b, L, ctx);
    for (var k in V.clocks) if (!V.clocks[k].live) delete V.clocks[k];
    G.paint(V.host, b, V.st);
    setTone(snap);
    animate(true);
    if (V.sel) safe(renderInspector);
  }

  /* the heat tone: one colour for the trunk and the tank, faded (0.45 s)
     only when the band changes, so readings don't start a fade each second */
  function setTone(snap) {
    var tone = heatTone(snap), st = V.root.style;
    if (tone === V.tone) return;
    if (V.tone != null) {
      V.root.classList.add("is-tone-fade");
      clearTimeout(V.toneTimer);
      V.toneTimer = setTimeout(function () { if (V) V.root.classList.remove("is-tone-fade"); }, 520);
    }
    V.tone = tone;
    st.setProperty("--liq", LIQ[tone]);
    HG.attr(V.root, "data-heat", tone);
  }

  /* what the shown sources add up to (the chip's P and E rows and the rest of Mac) */
  function sumUp(ctx) {
    var snap = ctx.snap, shownW = 0, pW = 0, eW = 0, pLoad = 0, eLoad = 0, shown = 0;
    V.srcs.forEach(function (src) {
      var p = src.proc;
      shown += p.members ? p.members.length : 1;
      shownW += p.watts;
      var share = p.status === "slowed" ? 0 : HG.clamp(p.pcore / 100, 0, 1);
      src.pw = 0; src.ew = 0;
      if (p.status !== "paused") {
        pW += p.watts * share; eW += p.watts * (1 - share);
        pLoad += p.cpu / 100 * share; eLoad += p.cpu / 100 * (1 - share);
        src.pw = p.watts * share; src.ew = p.watts * (1 - share);
      }
    });
    var system = num(snap.power.system), restW = 0;
    if (system !== null) restW = Math.max(0, system - shownW);
    else V.procs.forEach(function (p) { if (!V.srcs.has(keyOf(p))) restW += p.watts; });
    ctx.shownW = shownW; ctx.pW = pW; ctx.eW = eW; ctx.pLoad = pLoad; ctx.eLoad = eLoad;
    ctx.shown = shown; ctx.system = system; ctx.restW = restW;
    ctx.total = system !== null ? system : shownW + restW;
  }

  /* the box around the diagram: title, verdict counts (each opens PROCESSES), a legend */
  function drawFrame(b, L, ctx) {
    var snap = ctx.snap;
    b.box(0, 0, L.C, L.B, "tone-line");
    var x = b.put(2, 0, " HEAT FLOW ", "tone-bright sec-title");
    var counts = {};
    snap.processes.forEach(function (p) { counts[p.status] = (counts[p.status] || 0) + 1; });
    var list = ["paused", "slowed", "watched", "protected", "outside", "idle"];
    var chips = list.map(function (st) { return { st: st, n: counts[st] || 0, info: HG.STATUS[st] }; });
    var w = chips.reduce(function (a, c) { return a + G.width(c.info.label) + 1 + String(c.n).length + 3; }, 0);
    var cx = Math.max(x + 2, L.C - 3 - w);
    chips.forEach(function (c) {
      var g = G.group("button", "fchip" + (c.n ? "" : " is-zero"), { "data-status": c.st, title: title(c.info.say) });
      var tone = c.n ? "tone-" + (c.info.tone === "dim" ? "olive" : c.info.tone) : "tone-dim";
      cx = b.put(cx, 0, " ", "", { g: g });
      cx = b.put(cx, 0, c.info.label, tone, { g: g });
      cx = b.put(cx, 0, " ", "", { g: g });
      cx = b.put(cx, 0, String(c.n), (c.n ? "tone-bright" : "tone-dim") + " badge", { g: g });
      cx = b.put(cx, 0, " ", "", { g: g });
      cx = b.put(cx, 0, "─", "tone-line");
    });
    /* legend in the bottom edge */
    var y = L.B - 1, lx = 2;
    [[" ─»─ watched ", "tone-green"], [" ─»─ slowed, on E cores ", "tone-cyan"], [" ·›· left alone ", "tone-olive"],
     [" ┤╳├ paused ", "tone-red"], [" ┊ guard control ", "tone-orange"]].forEach(function (it) {
      if (lx + G.width(it[0]) + 2 > L.xT) return;
      lx = b.put(lx, y, it[0], it[1] + " legend") + 1;
    });
  }

  function statusWord(p) { return (HG.STATUS[p.status] || HG.STATUS.idle).label; }
  function lineTone(st) {
    return st === "watched" ? "tone-green" : st === "slowed" ? "tone-cyan" : st === "paused" ? "tone-red" : "tone-olive";
  }

  function drawSources(b, L, ctx) {
    var snap = ctx.snap, running = ctx.running;
    if (!V.srcs.size) {
      var roots = snap.limits.roots.length ? snap.limits.roots.join(" and ") : "your project folders";
      b.put(L.xName, L.slotY(0), "Nothing busy right now", "tone-bright fe-title");
      G.wrap("The guard watches project work in " + roots + " that uses more than " + lim(snap, "minCPUPercent", 25) +
        "% of a core. Everything else is in rest of Mac below.", Math.max(20, L.xE - L.xName - 4), 4).forEach(function (line, i) {
        b.put(L.xName, L.slotY(0) + 1 + i, line, "tone-dim fe-text");
      });
    }
    V.srcs.forEach(function (src) {
      var p = src.proc, y = L.slotY(src.slot), st = p.status, info = HG.STATUS[st] || HG.STATUS.idle;
      var paused = st === "paused", slowed = st === "slowed", act = isActuated(p);
      src.y = y;
      var where = p.groupLabel || p.project || (p.folder && p.folder !== "/" ? p.folder : "") || "app";
      var g = G.group("span", "src-row" + (src.key === V.sel ? " is-sel" : ""), {
        "data-node": "proc", "data-key": src.key, "data-pid": p.pid, "data-status": st, tabindex: "0",
        title: p.name + " (pid " + p.pid + ")\n" + p.cmd + "\n\n" + title(p.why || info.say)
      });
      var o = { g: g };
      src.g = g;
      b.put(L.xName - 1, y, " ", "", o);
      b.put(L.xName, y, G.clip(p.name, L.nameW), "tone-bright src-name", o);
      b.put(L.xName + G.width(G.clip(p.name, L.nameW)), y, G.rep(" ", L.xProj - L.xName - G.width(G.clip(p.name, L.nameW))), "", o);
      var pj = G.clip(where, L.projW);
      b.put(L.xProj, y, pj, "tone-dim src-proj", o);
      b.put(L.xProj + G.width(pj), y, G.rep(" ", L.xW - L.xProj - G.width(pj)), "", o);
      var wt = paused ? "frozen" : fmt.watts(p.watts);
      b.put(L.xW, y, G.rep(" ", 7 - G.width(wt)), "", o);
      b.put(L.xW + 7 - G.width(wt), y, wt, (paused ? "tone-red" : p.watts < 0.05 ? "tone-dim" : "tone-text") + " src-w", o);
      b.put(L.xW + 7, y, "  ", "", o);
      var word = statusWord(p);
      b.put(L.xSt, y, word, "pill tone-" + (info.tone === "dim" ? "olive" : info.tone), o);
      b.put(L.xSt + G.width(word), y, G.rep(" ", L.xPipe - L.xSt - G.width(word)), "", o);

      /* the pipe: upstream, valve, downstream to the E manifold, on to P */
      var tone = lineTone(st), kind = act ? "flow" : "quiet";
      var ck = clock("src:" + src.key, paused || ctx.still ? 0 : speedFor(p.watts));
      var hasValve = act;
      var vEnd = L.xV + 3;
      pipe(b, L.xPipe, y, L.xV - L.xPipe, kind, tone + " pipe up", ck, o);
      if (hasValve) {
        var vs = paused ? "closed" : slowed ? "half" : "open";
        var vt = G.tag({ "data-valve": vs, "data-actuated": running && act ? "yes" : "no", "data-manual": p.manual ? "yes" : "no" });
        var vTone = !running ? "tone-dim" : paused ? "tone-red" : slowed ? "tone-amber" : "tone-green";
        b.put(L.xV, y, paused ? "┤╳├" : slowed ? "┤»├" : "┤▶├", vTone + " valve", { g: g, t: vt });
      } else {
        pipe(b, L.xV, y, 3, kind, tone + " pipe", ck, o);
      }
      var dx = vEnd;
      if (p.manual && hasValve) dx = b.put(vEnd, y, " by you ", "tone-orange by-you", o);
      if (paused) {
        b.hline(dx, y, L.xE - dx, "─", "tone-faint pipe down", o);
      } else {
        pipe(b, dx, y, L.xE - dx, kind, tone + " pipe down", ck, o);
        if (src.pw > 0.004) pipe(b, L.xE + 1, y, L.xP - L.xE - 1, kind, (st === "watched" ? "tone-green" : "tone-olive") + " pipe to-p", ck, o);
      }
    });
  }

  /* the E and P manifolds and their exits into the chip */
  function drawManifolds(b, L, ctx) {
    var eTaps = [], pTaps = [];
    V.srcs.forEach(function (src) {
      if (src.proc.status === "paused") return;
      if (src.ew > 0.004) eTaps.push(src);
      if (src.pw > 0.004) pTaps.push(src);
    });
    var cE = ctx.eW > 0.004 ? "tone-cyan" : "tone-faint", cP = ctx.pW > 0.004 ? "tone-proute" : "tone-faint";
    /* E: from its top tap down to its exit row, below every source */
    var eTop = eTaps.reduce(function (m, s) { return Math.min(m, s.y); }, L.eY);
    b.vline(L.xE, eTop, L.eY - eTop, "│", cE + " hdr-e");
    eTaps.forEach(function (s) {
      var through = s.pw > 0.004;
      b.set(L.xE, s.y, s.y === eTop ? (through ? "┬" : "┐") : (through ? "┼" : "┤"), cE + " hdr-e");
    });
    /* a source that sends nothing to E passes over it */
    V.srcs.forEach(function (s) {
      if (s.y > eTop && s.y < L.eY && eTaps.indexOf(s) < 0) {
        var keep = b.get(L.xE - 1, s.y);
        if (s.proc.status === "paused" || !(s.pw > 0.004)) b.set(L.xE, s.y, "│", cE + " hdr-e");
        else b.set(L.xE, s.y, keep === "·" || keep === "›" ? "·" : "─", b.cls(L.xE - 1, s.y));
      }
    });
    b.set(L.xE, L.eY, eTop < L.eY ? "└" : "─", cE + " hdr-e");
    pipe(b, L.xE + 1, L.eY, L.xC - L.xE - 1, "flow", cE + " pipe exit-e", clock("exit:e", ctx.still ? 0 : speedFor(ctx.eW)));
    if (!(ctx.eW > 0.004)) b.hline(L.xE + 1, L.eY, L.xC - L.xE - 1, "─", "tone-faint exit-e");
    b.put(L.xE + 2, L.eY + 1, "E", "tone-cyan hdr-tag");
    /* P: its taps and the exit row */
    var ys = pTaps.map(function (s) { return s.y; }).concat([L.pY]);
    var pTop = Math.min.apply(null, ys), pBot = Math.max.apply(null, ys);
    b.vline(L.xP, pTop, pBot - pTop + 1, "│", cP + " hdr-p");
    pTaps.forEach(function (s) { b.set(L.xP, s.y, s.y === pTop ? "┐" : s.y === pBot ? "┘" : "┤", cP + " hdr-p"); });
    b.set(L.xP, L.pY, L.pY === pTop ? (pBot > pTop ? "┌" : "─") : L.pY === pBot ? "└" : "├", cP + " hdr-p");
    pipe(b, L.xP + 1, L.pY, L.xC - L.xP - 1, "flow", cP + " pipe exit-p", clock("exit:p", ctx.still ? 0 : speedFor(ctx.pW)));
    if (!(ctx.pW > 0.004)) b.hline(L.xP + 1, L.pY, L.xC - L.xP - 1, "─", "tone-faint exit-p");
    b.put(L.xP + 2, L.pY - 1, "P", "tone-proute hdr-tag");
  }

  /* rest of Mac: everything not shown, straight to the trunk (no valve) */
  function drawRest(b, L, ctx) {
    var snap = ctx.snap, y = L.restY;
    var others = snap.processes.length - ctx.shown;
    var minCPU = lim(snap, "minCPUPercent", 25);
    var busyOthers = 0, heldOthers = 0;
    V.procs.forEach(function (p) {
      if (V.srcs.has(keyOf(p))) return;
      if (isHeld(p)) heldOthers++;
      else if (p.cpu >= minCPU) busyOthers++;
    });
    var g = G.group("span", "src-rest", { "data-node": "rest", title:
      (heldOthers ? heldOthers + " more slowed or paused processes don't fit here; see PROCESSES for all of them.\n" : "") +
      "Everything not shown above: " + others + " other processes of yours" +
      (ctx.system !== null ? ", plus the screen, radios and macOS itself (whole Mac " + fmt.watts(ctx.system) + " minus the sources above)" : "") +
      ". The guard has no valve here; it only acts on project work." });
    var o = { g: g };
    V.restG = g;
    b.put(L.xName, y, "rest of Mac", "tone-muted src-name", o);
    var wt = fmt.watts(ctx.restW);
    b.put(L.xW + 7 - G.width(wt), y, wt, "tone-muted src-w", o);
    var tag = heldOthers ? "+" + heldOthers + " held" : busyOthers ? "+" + busyOthers + " busy" : "";
    if (tag) b.put(L.xSt, y, tag, "pill " + (heldOthers ? "tone-red" : "tone-amber"), o);
    var note = (heldOthers ? heldOthers + " more held · " : "") + (busyOthers ? busyOthers + " more busy · " : "") +
      others + " other processes" + (ctx.system !== null ? " · screen, radios" : "");
    var ck = clock("rest", ctx.still ? 0 : 0.7);
    var x0 = L.xPipe, nx = x0 + 3;
    pipe(b, x0, y, 2, "rest", "tone-olive dimmed pipe rest", ck, o);
    nx = b.put(x0 + 2, y, " " + G.clip(note, Math.max(8, L.xJ - x0 - 10)) + " ", "tone-dim src-proj", o);
    pipe(b, nx, y, L.xJ - nx, "rest", "tone-olive dimmed pipe rest", ck, o);
    b.set(L.xJ, y, "┘", "tone-olive dimmed rest");
    b.vline(L.xJ, L.tY + 1, y - L.tY - 1, "┊", "tone-olive dimmed rest");
  }

  /* the trunk: the whole Mac's heat, chip to battery, in the heat colour;
     rest of Mac joins it from below */
  function drawTrunk(b, L, ctx) {
    var y = L.tY, ck = clock("trunk", ctx.still ? 0 : speedFor(ctx.total));
    b.set(L.xCr, y, "╞", "liq");
    pipe(b, L.xCr + 1, y, L.xJ - L.xCr - 1, "trunk", "liq trunk", ck);
    b.set(L.xJ, y, "╤", "liq junction");
    pipe(b, L.xJ + 1, y, L.xT - L.xJ - 1, "trunk", "liq trunk", ck);
    var mid = L.xCr + 1 + Math.floor((L.xT - L.xCr - 1) / 2);
    var wt = fmt.watts(ctx.total), sub = ctx.system !== null ? "whole Mac" : "processes";
    b.put(mid - Math.floor(G.width(wt) / 2), y - 1, wt, "tone-bright trunk-label");
    b.put(mid - Math.floor(G.width(sub) / 2), y - 2, sub, "tone-dim trunk-sub");
  }

  function bar(n, frac) {
    var k = Math.round(HG.clamp(frac, 0, 1) * n);
    return [G.rep("▓", k), G.rep("░", n - k)];
  }

  function drawChip(b, L, ctx) {
    var snap = ctx.snap, chip = num(snap.sensors.chip), x = L.xC, w = L.chipW, top = L.chipTop, bot = L.chipBot;
    var calm = lim(snap, "chipCalm", 95), ease = lim(snap, "chipEase", 105);
    b.clear(x, top, w, bot - top + 1);
    b.box(x, top, w, bot - top + 1, "tone-line");
    var tx = b.put(x + 2, top, " CHIP ", "tone-bright");
    b.put(tx, top, fmt.temp(chip) + " ", toneFor(chip, calm, ease) + " c-temp");
    /* the temperature against its own scale (30 to 110 °C) */
    var gw = w - 12, frac = chip === null ? 0 : (chip - 30) / 80;
    var gb = bar(gw, frac);
    var gy = top + 1, gx = b.put(x + 2, gy, "▕", "tone-line");
    gx = b.put(gx, gy, gb[0], toneFor(chip, calm, ease) + " c-gauge");
    gx = b.put(gx, gy, gb[1], "tone-faint");
    gx = b.put(gx, gy, "▏", "tone-line");
    b.put(gx + 1, gy, "~" + ease, "tone-dim");
    function row(y, port, tone, load, watts) {
      b.set(x, y, "┤", tone === "tone-cyan" ? "tone-cyan" : "tone-proute");
      var bw = w - 15, br = bar(bw, load / 4);
      var cx = b.put(x + 2, y, port + " ", tone);
      cx = b.put(cx, y, br[0], tone + " c-bar");
      cx = b.put(cx, y, br[1], "tone-faint");
      b.put(x + w - 2 - 7, y, G.padL(fmt.watts(watts), 7), "tone-bright c-w");
      b.put(x + 4, y + 1, load.toFixed(1) + " of 4 cores busy", "tone-dim c-load");
    }
    row(L.pY, "P", "tone-proute", ctx.pLoad, ctx.pW);
    row(L.eY, "E", "tone-cyan", ctx.eLoad, ctx.eW);
    var pr = num(snap.sensors.pressure), pp = lim(snap, "pressurePause", 3);
    var py = L.eY + 2, px = b.put(x + 2, py, "macOS ", "tone-dim");
    var word = snap.sensors.pressureName || (pr === null ? "unknown" : "level " + pr);
    px = b.put(px, py, G.clip(word, 10), pr === null ? "tone-dim" : pr >= pp ? "tone-red" : pr >= 2 ? "tone-amber" : "tone-text");
    var mx = x + w - 2 - 5;
    for (var i = 0; i < 5; i++) {
      var on = pr !== null && i <= pr;
      b.set(mx + i, py, on ? "■" : "□", on ? (i >= pp ? "tone-red" : i >= 2 ? "tone-amber" : "tone-green") : "tone-faint");
    }
  }

  /* the battery: a tall tank on a 25–45 °C scale, the guard's marks beside it */
  function drawTank(b, L, ctx) {
    var snap = ctx.snap, bt = num(snap.sensors.battery), x = L.xT, w = L.tankW, top = 1, bot = L.B - 2;
    var calm = lim(snap, "batteryCalm", 35), ease = lim(snap, "batteryEase", 37), pause = lim(snap, "batteryPause", 40);
    b.box(x, top, w, bot - top + 1, "tone-line");
    b.put(x + 1, top, " BATTERY ", "tone-bright", null, w - 2);
    var n = bot - top - 1, y0 = top + 1;
    function rowOf(c) { return y0 + HG.clamp(Math.floor((45 - c) / 20 * n), 0, n - 1); }
    /* the trunk comes in on the left wall */
    b.set(x, L.tY, "╡", "liq");
    var lx = x + w + 1;
    var marks = [[pause, "pause", "tone-red"], [ease, "slow", "tone-amber"], [calm, "calm", "tone-green"]];
    var used = {};
    [[45, ""], [25, ""]].forEach(function (m) { var y = m[0] === 45 ? y0 : y0 + n - 1; b.put(lx, y, String(m[0]), "tone-dim"); used[y] = 1; });
    if (bt === null) {
      G.wrap("no battery: the guard goes by the chip and macOS", w - 4, 5).forEach(function (line, i) {
        b.put(x + 2, y0 + Math.floor(n / 2) - 2 + i, line, "tone-dim tank-note");
      });
      b.put(x + 2, top, " BATTERY none ", "tone-dim", null, w - 3);
      return;
    }
    var level = rowOf(bt);
    used[level] = 1;
    marks.forEach(function (m) {
      var y = rowOf(m[0]), ly = y;
      while (used[ly] && ly > y0) ly--;
      used[ly] = 1;
      if (y < level) b.hline(x + 1, y, w - 2, "┄", m[2] + " dimmed tk-in");
      b.put(lx, ly, m[0] + " " + m[1], m[2] + " tk-t");
    });
    /* the liquid: a rippling surface, then denser toward the bottom */
    var ck = clock("surf", ctx.still ? 0 : 1.6);
    pipe(b, x + 1, level, w - 2, "surf", "liq tank-surf", ck);
    for (var y = level + 1; y <= y0 + n - 1; y++) b.hline(x + 1, y, w - 2, y <= level + 1 ? "▓" : "█", "liq tank-fill" + (y <= level + 1 ? "" : " deep"));
    /* the pointer and the reading */
    b.put(lx - 1, level, "◀ " + fmt.temp(bt), "liq tank-ptr");
  }

  function drawGuard(b, L, ctx) {
    var snap = ctx.snap, gd = snap.guard, running = !!gd.running;
    var x = L.xC, w = L.xT - 2 - L.xC + 1, top = L.guardTop, bot = L.guardBot, hgt = bot - top + 1;
    if (hgt < 6 || w < 24) return;
    var level = running ? (num(gd.level) || 0) : -1;
    var g = G.group("span", "guard", { "data-level": String(level) });
    var o = { g: g };
    b.clear(x, top, w, hgt);
    b.box(x, top, w, hgt, level === 2 ? "tone-red" : level === 1 ? "tone-amber" : "tone-line");
    b.put(x + 2, top, " GUARD ", "tone-bright");
    var word = !running ? "OFF" : (gd.levelName && BLOCK[gd.levelName] ? gd.levelName : HG.LEVELS[level] || "OK");
    var tone = !running ? "tone-dim" : level === 2 ? "tone-red" : level === 1 ? "tone-amber" : "tone-green";
    var art = BLOCK[word] || BLOCK.OK;
    var ix = x + 2, iy = top + 1, inner = w - 4;
    art.forEach(function (line, i) { b.put(ix, iy + i, line, tone + " g-level", o); });
    var sx = ix + G.width(art[0]) + 3, sw = x + w - 2 - sx;
    if (!running) {
      b.put(sx, iy, G.clip("off", sw), "tone-amber g-state", o);
      b.put(sx, iy + 1, G.clip("last seen " + (num(gd.lastCheck) !== null ? fmt.ago(gd.lastCheck) : "never"), sw), "tone-dim", o);
      b.put(ix, iy + 3, G.clip("The guard isn't running", inner), "tone-bright g-reason", o);
      var lines = G.wrap("Nothing will be slowed or paused. Run heat install to start it.", inner, 2);
      lines.forEach(function (ln, i) { b.put(ix, iy + 4 + i, ln, "tone-dim g-sub", o); });
      b.put(ix, Math.min(bot - 1, iy + 7), G.clip("trend  " + trendText(snap), inner), "tone-dim g-trend", o);
      return;
    }
    b.put(sx, iy, G.clip("on · pid " + (gd.pid != null ? gd.pid : "?"), sw), "tone-green g-state", o);
    b.put(sx, iy + 1, G.clip((sw >= 17 ? "checks every " : "every ") + (num(gd.interval) || 20) + " s", sw), "tone-dim", o);
    var reason = title(gd.reason || "all clear");
    var ry = iy + 3;
    b.put(ix, ry, G.clip(reason, inner), (level ? tone : "tone-bright") + " g-reason", o);
    var paused = 0, slowed = 0, sub;
    snap.processes.forEach(function (p) { if (p.status === "paused") paused++; else if (p.status === "slowed") slowed++; });
    var warn = gd.warnings.length > 0;
    if (warn) sub = gd.warnings[0];
    else {
      sub = (paused || slowed) ? [paused ? paused + " paused" : "", slowed ? slowed + " slowed" : ""].filter(Boolean).join(", ")
        : "nothing slowed or paused";
      var since = num(gd.levelSince) !== null ? " · " + (level ? "since " : "for ") + fmt.duration(HG.store.now() - gd.levelSince) : "";
      if (G.width(sub + since) <= inner) sub += since;
    }
    b.put(ix, ry + 1, G.clip(sub, inner), (warn ? "tone-amber" : "tone-dim") + " g-sub", o);
    var room = bot - 1 - (ry + 2);       /* rows left for the ladder and the timing lines */
    if (room >= 8) {
      /* the three levels and where this Mac is: the current one marked */
      var bt = num(snap.sensors.battery), ease = lim(snap, "batteryEase", 37), pz = lim(snap, "batteryPause", 40);
      [["OK", "under " + ease + " °C: all runs", "tone-green"],
       ["EASE", ease + " °C: slow busy work", "tone-amber"],
       ["PAUSE", pz + " °C: pause project work", "tone-red"]].forEach(function (lv, i) {
        var on = i === level, ly = ry + 3 + i;
        var lx = b.put(ix, ly, on ? "▸ " : "  ", on ? lv[2] : "tone-faint", o);
        lx = b.put(lx, ly, G.pad(lv[0], 6), (on ? lv[2] : "tone-dim") + " g-rung", o);
        b.put(lx, ly, G.clip(lv[1], inner - 8), on ? "tone-text" : "tone-dim", o);
      });
    }
    var ny = bot - 4;
    /* next check: a bar that fills over the interval */
    var now = HG.store.now(), next = num(gd.nextCheck), iv = num(gd.interval) || 20;
    var left = next === null ? null : next - now;
    var nv = left === null ? "—" : left <= 0 ? "now" : Math.ceil(left) + " s";
    var nb = bar(Math.max(6, inner - 18), left === null ? 0 : 1 - left / iv);
    var nx = b.put(ix, ny, "next  ", "tone-dim", o);
    nx = b.put(nx, ny, "▕", "tone-line", o);
    nx = b.put(nx, ny, nb[0].replace(/▓/g, "█"), "tone-orange g-bar", o);
    nx = b.put(nx, ny, nb[1], "tone-faint", o);
    nx = b.put(nx, ny, "▏ ", "tone-line", o);
    b.put(nx, ny, nv, "tone-text g-next", o);
    b.put(ix, ny + 1, G.clip("trend " + trendText(snap), inner), "tone-dim g-trend", o);
    var snoozed = num(gd.snoozedUntil);
    var sn = snoozed !== null && snoozed > now;
    b.put(ix, ny + 2, G.clip("snooze " + (sn ? fmt.duration(snoozed - now) + " left" : "off"), inner), (sn ? "tone-orange" : "tone-dim") + " g-snooze", o);
  }
  /* small block letters, two rows tall */
  var BLOCK = {
    OK: ["█▀█ █▄▀", "█▄█ █ █"],
    EASE: ["█▀▀ ▄▀█ █▀▀ █▀▀", "██▄ █▀█ ▄▄█ ██▄"],
    PAUSE: ["█▀█ ▄▀█ █ █ █▀▀ █▀▀", "█▀▀ █▀█ █▄█ ▄▄█ ██▄"],
    OFF: ["█▀█ █▀▀ █▀▀", "█▄█ █▀  █▀ "]
  };
  function trendText(snap) {
    var tr = num(snap.sensors.trend), eta = num(snap.sensors.etaMinutes);
    if (tr === null) return num(snap.sensors.battery) === null ? "no battery" : "—";
    var word = tr >= 0.3 ? "warming" : tr <= -0.3 ? "cooling" : "steady";
    var s = (tr >= 0 ? "+" : "−") + Math.abs(tr).toFixed(1) + " °C/10 min";
    if (eta !== null) return s + " · " + lim(snap, "batteryEase", 37) + " °C in ~" + Math.round(eta) + " min";
    return s + ", " + word;
  }

  /* the guard's control line: from the GUARD box along the top, then down
     through every valve it can drive (none while it isn't running) */
  function drawBus(b, L, ctx) {
    if (!ctx.running) return;
    var ys = [], acting = (num(ctx.snap.guard.level) || 0) > 0;
    V.srcs.forEach(function (s) { if (isActuated(s.proc)) { ys.push(s.y); if (isHeld(s.proc)) acting = true; } });
    if (!ys.length) return;
    var bx = L.xV + 1, y1 = Math.max.apply(null, ys), cls = "tone-orange sig-bus" + (acting ? "" : " dimmed");
    b.set(bx, 1, "┌", cls);
    b.hline(bx + 1, 1, L.xC - bx - 1, "┄", cls);
    for (var y = 2; y < y1; y++) {
      var c = b.get(bx, y);
      if (c === " ") b.set(bx, y, "┊", cls);
    }
  }

  /* ---------- below the box: sensors with sparklines, then the guard log ---------- */
  var SPARK = "▁▂▃▄▅▆▇█";
  function drawSensors(b, L, ctx) {
    var snap = ctx.snap, sn = snap.sensors, y = L.B + 1;
    if (y + 1 >= L.R) return;
    var series = HG.store.series();
    var bt = num(sn.battery), c = num(sn.chip), d = num(sn.ssd), pr = num(sn.pressure), w = num(snap.power.system);
    var ease = lim(snap, "batteryEase", 37), pause = lim(snap, "batteryPause", 40);
    var cCalm = lim(snap, "chipCalm", 95), cEase = lim(snap, "chipEase", 105), pp = lim(snap, "pressurePause", 3);
    var cells = [
      { key: "battery", label: "battery", val: fmt.temp(bt), tone: toneFor(bt, ease, pause), sub: bt === null ? "no battery" : ease + " slow · " + pause + " pause", warm: ease, hot: pause, min: 2 },
      { key: "chip", label: "chip", val: fmt.temp(c), tone: toneFor(c, cCalm, cEase), sub: "normal up to ~" + cEase, warm: cCalm, hot: cEase, min: 12 },
      { key: "ssd", label: "ssd", val: fmt.temp(d), tone: d !== null && d >= 60 ? "tone-amber" : "tone-green", sub: d === null ? "no reading" : d >= 60 ? "warm" : "fine", min: 4 },
      { key: "pressure", label: "macOS", val: sn.pressureName || (pr === null ? "—" : "level " + pr), tone: pr === null ? "tone-dim" : pr >= pp ? "tone-red" : pr >= 2 ? "tone-amber" : "tone-green",
        sub: pr === null ? "no reading" : pr >= pp ? "throttling hard" : pr >= 2 ? "trimming speed" : "no throttling", lo: 0, hi: 4, min: 4 },
      { key: "system", label: "mac", val: fmt.watts(w), tone: "tone-bright", sub: w === null ? "no power reading" : "processes " + fmt.watts(snap.power.processes), min: 8 }
    ];
    var cw = Math.floor((L.C - 2) / cells.length);
    cells.forEach(function (cell, i) {
      var x = 2 + i * cw, head = cell.label + " ";
      var vx = b.put(x, y, head, "tone-dim s-lbl");
      vx = b.put(vx, y, cell.val, cell.tone + " s-val");
      var sw = cw - (vx - x) - 3;
      if (sw >= 4) spark(b, vx + 1, y, sw, series, cell);
      b.put(x, y + 1, G.clip(cell.sub, cw - 3), "tone-dim s-sub");
    });
  }
  function spark(b, x, y, n, series, cell) {
    var pts = [];
    for (var i = 0; i < series.length; i++) { var v = series[i][cell.key]; if (v !== null && v !== undefined) pts.push([series[i].t, v]); }
    if (pts.length < 2) { b.put(x, y, G.rep("·", n), "tone-faint"); return; }
    var t0 = pts[0][0], span = Math.max(1, pts[pts.length - 1][0] - t0), bk = new Array(n);
    if (pts.length <= n) {
      /* fewer readings than cells: one cell each, newest at the right */
      pts.forEach(function (p, i) { bk[n - pts.length + i] = p[1]; });
    } else {
      pts.forEach(function (p) {
        var j = Math.min(n - 1, Math.floor((p[0] - t0) / span * (n - 1) + 0.5));
        if (bk[j] === undefined || p[1] > bk[j]) bk[j] = p[1];
      });
      /* a slice with no reading in it repeats the one before (no holes in the line) */
      for (var q = 1; q < n; q++) if (bk[q] === undefined) bk[q] = bk[q - 1];
    }
    var lo = Infinity, hi = -Infinity;
    bk.forEach(function (v) { if (v !== undefined) { lo = Math.min(lo, v); hi = Math.max(hi, v); } });
    if (cell.lo != null) { lo = cell.lo; hi = cell.hi; }
    if (hi - lo < cell.min) { var mid = (hi + lo) / 2; lo = mid - cell.min / 2; hi = mid + cell.min / 2; }
    for (var k = 0; k < n; k++) {
      var v2 = bk[k];
      if (v2 === undefined) { b.set(x + k, y, "·", "tone-faint"); continue; }
      var gi = HG.clamp(Math.round((v2 - lo) / (hi - lo) * 7), 0, 7);
      var tone = cell.hot != null && v2 >= cell.hot ? "tone-red" : cell.warm != null && v2 >= cell.warm ? "tone-amber" :
        cell.key === "system" || cell.key === "pressure" ? "tone-muted" : "tone-green";
      b.set(x + k, y, SPARK[gi], tone + " dimmed s-spark");
    }
  }

  var KIND = HG.dict({
    pause: ["paused", "tone-red"], slow: ["slowed", "tone-amber"], resume: ["resumed", "tone-green"], manual: ["you", "tone-orange"],
    guard: ["guard", "tone-orange"], warn: ["warning", "tone-amber"], error: ["error", "tone-red"], info: ["note", "tone-dim"]
  });
  function drawLog(b, L, ctx) {
    var snap = ctx.snap, y = L.B + 4;
    if (y >= L.R - 1) return;
    var evs = snap.events;
    var rule = "── guard log ";
    var x = b.put(1, y, rule, "tone-line");
    x = b.put(x, y, evs.length + " events, newest first ", "tone-dim");
    b.hline(x, y, L.C - 1 - x, "─", "tone-line");
    var rows = L.R - y - 1;
    var list = evs.slice().sort(function (a, c) { return c.t - a.t; }).slice(0, rows);
    var now = HG.store.now();
    if (!list.length) b.put(2, y + 1, "Nothing logged yet.", "tone-dim");
    list.forEach(function (e, i) {
      var k = KIND[e.kind] || KIND.info, ly = y + 1 + i;
      var t = now - e.t > 72000 ? fmt.duration(now - e.t) + " ago" : fmt.clock(e.t);
      var g = G.group("span", "glog-row k-" + (HG.has(KIND, e.kind) ? e.kind : "info"), { title: e.text });
      var lx = b.put(2, ly, G.pad(t, 14), "tone-dim l-t", { g: g });
      lx = b.put(lx + 1, ly, G.pad(k[0], 8), k[1] + " l-k", { g: g });
      b.put(lx + 1, ly, G.clip(e.text, L.C - lx - 4), (e.drill ? "tone-amber" : "tone-text") + " l-x", { g: g });
    });
  }

  /* ---------- per frame: step the moving glyphs ---------- */
  function tick(dt) {
    if (!V || !V.snap) return;
    if (HG.anim.reducedMotion || HG.feed.stale) return;
    for (var k in V.clocks) { var c = V.clocks[k]; if (c.v > 0) c.s += c.v * dt; }
    animate(false);
  }
  function animate(force) {
    for (var id in V.adefs) {
      var d = V.adefs[id], step = d.ck ? Math.floor(d.ck.s) : 0;
      if (!force && step === d.last) continue;
      d.last = step;
      G.animate(V.st, id, pipeText(d.kind, d.x, d.len, step));
    }
  }

  /* ---------- inspector (click a source) ---------- */
  function select(key) {
    if (!V) return;
    V.sel = key;
    V.confirm = null;
    if (!key) { V.insp.hidden = true; G.reset(V.insp, V.inspSt); if (V.snap) render(V.snap); return; }
    V.insp.hidden = false;
    if (V.snap) render(V.snap);
  }
  function usingText(p) {
    return (p.status === "paused" ? "nothing while paused" : fmt.watts(p.watts) + " · " + fmt.pct(p.cpu) + " cpu · " +
      fmt.pct(p.pcore) + " on P cores") + " · " + fmt.bytes(p.mem);
  }
  function renderInspector() {
    var src = V.srcs.get(V.sel), snap = V.snap, L = V.L;
    var p = src ? src.proc : null;
    var drill = !!(snap && snap.drill);
    var running = !!(snap && snap.guard.running) && !drill;
    if (V.confirm && performance.now() - V.confirmAt > 4000) V.confirm = null;
    var W = Math.min(68, L.C - L.xPipe - 4), inner = W - 4, lines = [];
    var x0 = Math.max(2, Math.min(L.xPipe + 2, L.C - W - 2));
    function line(parts) { lines.push(parts); }
    if (!p) line([["This process has exited.", "tone-dim i-gone"]]);
    else {
      var info = HG.STATUS[p.status] || HG.STATUS.idle;
      G.wrap(p.cmd, inner, 2).forEach(function (ln) { line([[ln, "tone-muted i-cmd"]]); });
      line([]);
      function kv(k, v, cls) { G.wrap(v, inner - 9, 1).forEach(function (ln) { line([[G.pad(k, 9), "tone-dim"], [ln, cls || "tone-text"]]); }); }
      kv("folder", p.folder || "—");
      kv("using", usingText(p), "tone-text i-using");
      kv("running", num(p.started) !== null ? "for " + fmt.duration(HG.store.now() - p.started) : "—");
      var word = p.manual ? "you " + info.label : info.label;
      G.wrap(title(p.why || info.say), inner - 9 - G.width(word) - 2, 3).forEach(function (ln, i) {
        line(i ? [[G.rep(" ", 9 + G.width(word) + 2)], [ln, "tone-text i-why"]] :
          [[G.pad("guard", 9), "tone-dim"], [word, "pill tone-" + (info.tone === "dim" ? "olive" : info.tone)], ["  "], [ln, "tone-text i-why"]]);
      });
      line([]);
      var protectedP = p.status === "protected", held = isHeld(p);
      var canPause = running && !protectedP && p.canPause !== false && p.status !== "paused";
      var acts = [
        ["resume", "▶ resume", "tone-green", running && held, held ? "" : "it isn't slowed or paused"],
        ["slow", "» slow", "tone-amber", running && !protectedP && p.status !== "slowed" && p.status !== "paused", ""],
        ["pause", V.confirm === "pause" ? "╳ yes, pause it" : "╳ pause", "tone-red", canPause,
          p.canPause === false ? "it was typed into a terminal, so it can only be slowed" : ""],
        ["exclude", "never touch", "tone-dim", running && !protectedP, ""]
      ];
      var parts = [];
      acts.forEach(function (a, i) {
        var g = G.group("button", "act", { "data-cmd": a[0], disabled: !a[3], title: a[4] || null });
        var t = a[3] ? a[2] : "tone-faint";
        if (i) parts.push([" "]);
        parts.push(["[", "tone-line", g], [a[1], t, g], ["]", "tone-line", g]);
      });
      line(parts);
      var note = drill ? "This is a drill: nothing here is really slowed or paused. Exit the drill to act for real." :
        !running ? "Start the guard to slow or pause anything." :
        protectedP ? "The guard never touches this process." :
        V.confirm === "pause" ? "Pausing freezes it in place; it keeps its memory and resumes where it left off." : "";
      if (note) G.wrap(note, inner, 2).forEach(function (ln) { line([[ln, "tone-dim i-note"]]); });
    }
    var hgt = lines.length + 2;
    var srcY = src ? src.y : 2;
    var y0 = HG.clamp(srcY + 1, 1, Math.max(1, L.B - hgt - 1));
    /* the box with a one-cell margin of blank cells around it, so it covers whole cells */
    var bf = new G.Buf(W + 2, hgt + 2);
    var bc = p && p.status === "paused" ? "tone-red" : p && p.status === "slowed" ? "tone-amber" : "tone-muted";
    bf.box(1, 1, W, hgt, bc);
    if (p) {
      var tx = bf.put(3, 1, " ", bc);
      tx = bf.put(tx, 1, G.clip(p.name, W - 26), "tone-bright i-name");
      tx = bf.put(tx, 1, "  pid " + p.pid + " ", "tone-dim i-pid");
    }
    var xg = G.group("button", "i-x", { title: "Close (Esc)" });
    bf.put(W - 5, 1, "[×]", "tone-muted", { g: xg });
    lines.forEach(function (parts, i) {
      var x = 3;
      parts.forEach(function (pt) { x = bf.put(x, i + 2, pt[0], pt[1] || "", { g: pt[2] || null }); });
    });
    G.paint(V.insp, bf, V.inspSt);
    V.insp.style.left = (parseFloat(V.host.style.left) || 0) + (x0 - 1) * G.cw + "px";
    V.insp.style.top = (parseFloat(V.host.style.top) || 0) + (y0 - 1) * G.ch + "px";
    V.insp.setAttribute("data-status", p ? p.status : "gone");
  }
  function onInspClick(e) {
    e.stopPropagation();
    var b = e.target.closest("button");
    if (!b) return;
    if (b.classList.contains("i-x")) { select(null); return; }
    var cmd = b.getAttribute("data-cmd");
    var src = V.srcs.get(V.sel), p = src && src.proc;
    if (!cmd || !p) return;
    var cur = HG.store.get();
    if (b.disabled || (cur && cur.drill)) return;   /* the drill never acts for real */
    if (cmd === "pause" && V.confirm !== "pause") {
      V.confirm = "pause";
      V.confirmAt = performance.now();
      renderInspector();
      return;
    }
    V.confirm = null;
    if (cmd === "exclude") HG.send({ cmd: "exclude", name: p.name });
    else HG.send({ cmd: cmd, pid: p.pid, started: p.started });   /* the app checks it is still this process */
    renderInspector();
  }

  HG.flow = { mount: mount, unmount: unmount, pipeText: pipeText,
    /* for the browser test: the glyph clocks and the grid size */
    debug: function () { return V ? { clocks: V.clocks, C: V.C, R: V.R, tick: tick } : null; } };
  HG.tabs.register("flow", { label: "Flow", order: 0, count: null, mount: mount, unmount: unmount });
})();
